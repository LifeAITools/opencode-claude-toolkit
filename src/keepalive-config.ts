/**
 * keepalive-config.ts — SSOT for cache TTL + keepalive parameters.
 *
 * Hot-reloads from `~/.claude/keepalive.json` on every read (mtime-cached).
 * Falls back to safe defaults if file missing or malformed.
 *
 * Why a single file:
 *   The 5m vs 1h cache TTL story is encoded in NINE different places in
 *   keepalive-engine.ts plus three consumer defaults (proxy-client,
 *   claude-max-proxy/config, opencode-claude/provider). Without this SSOT,
 *   bumping TTL means hunting hardcodes across 4 packages.
 *
 * Discovered evidence (2026-04-30):
 *   * Anthropic's `prompt-caching-scope-2026-01-05` beta now honors
 *     `cache_control: { type: 'ephemeral', ttl: '1h' }` on the OAuth
 *     subscription endpoint. Empirically validated: WRITE @ T+0 →
 *     READ @ T+5m30s and T+10m both return cache_read=39220 tokens.
 *   * 56.2% of MESSAGE_START events in claude-max-headers.log report
 *     ephemeral_1h_input_tokens > 0 — the SDK was writing 1h cache all
 *     along, but engine was tearing it down at 5m boundary.
 *
 * Backward-compat:
 *   If keepalive.json is absent or `cacheTtlSec` is unset, defaults to
 *   the legacy 5m TTL so existing deployments keep their proven behavior.
 *   Activate 1h by writing { "cacheTtlSec": 3600, ... } to keepalive.json.
 *   Hot-reload picks it up on the next mtime-check (next request or KA tick).
 */

import { statSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { DEFAULT_ROLE_WEIGHTS, type RoleWeights } from './lineage.js'

// ──────────────────────────────────────────────────────────────
// Public types
// ──────────────────────────────────────────────────────────────

export interface DumpConfig {
  /** Master switch — disable all body dumps. Default: true. */
  readonly enabled: boolean
  /** Always dump first N calls of each PID (initial baseline). Default: 3. */
  readonly initialCalls: number
  /**
   * Tier-1 rolling ring: keep recent body dumps for post-hoc analysis.
   * After ringRetentionMs, oldest dumps are deleted. 0 = disabled.
   * Default: 2*60*60*1000 (2 hours).
   */
  readonly ringRetentionMs: number
  /**
   * Tier-1 rolling ring: max disk size in MB. If reached, oldest dumps removed.
   * Default: 300 MB. 0 = no cap (only retentionMs matters).
   */
  readonly ringMaxMb: number
  /**
   * Tier-2 suspicious archive: when a "suspicious" event happens (cold,
   * sysHash drift, tool drift, large cw without proportional cr), preserve
   * THIS dump + the previous N dumps from ring into a separate archive
   * directory that survives ring rotation. Default: 5 (this + 4 previous).
   */
  readonly suspiciousContextSize: number
  /**
   * Tier-2 archive retention. Default: 24*60*60*1000 (24 hours).
   */
  readonly suspiciousRetentionMs: number
  /**
   * Tier-2 archive max disk size in MB. Default: 100 MB.
   */
  readonly suspiciousMaxMb: number
  /**
   * Detect cold-start events: cw > coldCwThreshold AND cr == 0 AND
   * callNum > initialCalls (not the first few). Default: 10000 tokens.
   */
  readonly coldCwThreshold: number
  /**
   * Tier-3 metadata retention. Default: 7 days. (Was 24h via env;
   * we extend it because metadata is tiny — ~440 B per call.)
   */
  readonly metadataRetentionMs: number
}

export interface ResolvedKeepaliveConfig {
  /** Cache TTL in milliseconds. Default: 5*60*1000 (legacy). Recommend: 60*60*1000 (1h). */
  readonly cacheTtlMs: number

  /** Safety margin subtracted from TTL when scheduling fires/retries. Default: 60_000. */
  readonly safetyMarginMs: number

  /** Keepalive interval — how often KA fires when idle. Default: 1800_000 (30min) when 1h TTL active, else 120_000. */
  readonly intervalMs: number

  /** Доля срока жизни кэша, через которую уходит служебный запрос. По умолчанию
   *  0.75. Из неё считается intervalMs, когда он не задан явно — так промежуток
   *  следует за пометкой в запросе, а не за числом, вбитым руками. */
  readonly intervalFraction: number

  /** Lower clamp for intervalMs. Default: 60_000. */
  readonly intervalClampMin: number

  /** Upper clamp for intervalMs. Computed: cacheTtlMs - safetyMarginMs - 60_000. */
  readonly intervalClampMax: number

  /** Retry delays for transient KA failures, in ms. Cumulative budget should fit in (cacheTtlMs - safetyMarginMs). */
  readonly retryDelaysMs: readonly number[]

  /** Idle threshold to emit a rewrite-warning event. Default: 300_000 (5min, unchanged). */
  readonly rewriteWarnIdleMs: number

  /** Token threshold for rewrite-warning. Default: 50_000 (unchanged). */
  readonly rewriteWarnTokens: number

  /** Network probe escalating intervals after a network-related disarm. */
  readonly healthProbeIntervalsMs: readonly number[]

  /** TCP probe per-attempt timeout. Default: 3_000. */
  readonly healthProbeTimeoutMs: number

  /** Whether keepalive is enabled at all. */
  readonly enabled: boolean

  /** Idle timeout — stop KA if no real request for this long.
   *
   *  🔴 УМОЛЧАНИЕ ЗДЕСЬ Infinity, НО ЭТО НЕ ЗНАЧИТ «ГРЕТЬ ВЕЧНО»: при Infinity
   *  движок подставляет предел окупаемости (KA_PAYOFF_FIRES × интервал, см.
   *  keepalive-engine). Явное число — уважается как есть; явный null тоже
   *  доходит до движка как Infinity и там превращается в тот же предел.
   *  Чтобы греть ДЕЙСТВИТЕЛЬНО вечно, задайте заведомо большое число секунд. */
  readonly idleTimeoutMs: number

  /** Minimum input tokens for a request to register a snapshot. Default: 2000. */
  readonly minTokens: number

  /** Max cache lineages warmed per KA tick (multi-lineage keepalive cap).
   *  Default: 8. Overflow is warmed on subsequent ticks (≤30s apart). */
  readonly maxFiresPerTick: number

  /** Max cache lineages KEPT WARM per session (registry bound). A session can
   *  accumulate many lineages (model/tool churn + delegated sub-agents that may
   *  be re-delegated). We keep the most-recently-warmed K and LRU-evict the
   *  oldest NON-main lineage beyond K (main is never evicted). Default: 4
   *  (main + ~3 recent workers). Reads are ~free for the Max quota window, so
   *  this is registry/fire hygiene, not direct cost. */
  readonly maxWarmLineagesPerSession: number

  /** Block real requests with too-aggressive cache rewrites (rare safety net). Default: false. */
  readonly rewriteBlockEnabled: boolean

  /** Body-dump policy with rotation. See DumpConfig docs. */
  readonly dump: DumpConfig

  /** Agent-role detector weights + thresholds. Fully SSOT-tunable and
   *  hot-reloaded — tune `~/.claude/keepalive.json` → `roleDetector` without
   *  a rebuild. See RoleWeights (lineage.ts) for field semantics. */
  readonly roleDetector: RoleWeights

  /** Rewrite-guard policy — opt-in block-until-confirmed for uncontrolled
   *  rewrites. SSOT-tunable + hot-reloaded via `~/.claude/keepalive.json`
   *  → `rewriteGuard`. See RewriteGuardConfig. */
  readonly rewriteGuard: RewriteGuardConfig

  /** Quota-guard policy — refuse real turns near the 5h ceiling so keepalive
   *  can keep the fleet's caches alive until the window resets. SSOT-tunable
   *  + hot-reloaded via `~/.claude/keepalive.json` → `quotaGuard`.
   *  See QuotaGuardConfig. */
  readonly quotaGuard: QuotaGuardConfig

  /** Строка фаундеру на каждую запись кэша прогревом выше порога — `keepalive.json` →
   *  `kaPurchaseNotice`. См. KaPurchaseNoticeConfig. */
  readonly kaPurchaseNotice: KaPurchaseNoticeConfig

  /** Context tokens above which rotation enters deferred mode (REQ-06). Default 150000. */
  readonly tokenRotationContextThreshold: number

  /** Fallback mtime poll interval if fs.watch misses an event (REQ-02). Default 30000. */
  readonly tokenRotationPollIntervalMs: number

  /** How long an extracted org-id is cached to avoid per-request JWT decode overhead (REQ-14). Default 300000. */
  readonly orgIdCacheTtlMs: number

  /** Audit log rotation threshold (~10MB) (US-03 AC-3.4). Default 10485760. */
  readonly tokenRotationLogMaxBytes: number

  /** Audit log retention before cleanup (US-03 AC-3.4). Default 7. */
  readonly tokenRotationLogRetentionDays: number

  /** Source of truth — where we read this config from (for diagnostics). */
  readonly _source: 'defaults' | 'file' | 'mixed'
}

// ──────────────────────────────────────────────────────────────
// Hardcoded fallback (legacy 5m TTL — what production has been running)
// ──────────────────────────────────────────────────────────────

const DEFAULT_DUMP: DumpConfig = {
  enabled:               true,
  initialCalls:          3,
  // Tier-1 ring: 2 hours OR 300 MB, whichever hits first.
  // Sized so that ~1000 requests/h × 270 KB avg = 270 MB ≈ 300 cap.
  ringRetentionMs:       2 * 60 * 60 * 1000,
  ringMaxMb:             300,
  // Tier-2 archive: when something looks suspicious, keep it + N preceding
  // dumps for forensic comparison. 5 dumps gives N-1, N-2, N-3, N-4 + the
  // event itself — enough to spot a structural change.
  suspiciousContextSize: 5,
  suspiciousRetentionMs: 24 * 60 * 60 * 1000,
  suspiciousMaxMb:       100,
  // Cold-start trigger: cache_creation_input_tokens > this AND cache_read=0
  // (and not first N calls). 10k matches the cw=116k mid-session cold seen
  // 2026-04-30 14:46:55 — well above the threshold.
  coldCwThreshold:       10_000,
  metadataRetentionMs:   7 * 24 * 60 * 60 * 1000,
}

/**
 * Rewrite-guard policy — opt-in protection against spontaneous, uncontrolled
 * cache rewrites. When `enabled`, a request predicted to incur an
 * avoidable/anomalous cache_creation above `minRewriteTokens` — and NOT the
 * first request of the session — is rejected with HTTP 400 until the user's
 * latest message contains `overrideMarker`.
 *
 * IMPORTANT — what this does and does NOT do:
 *   - It does NOT save the rewrite cost. The user still needs an answer, so
 *     they re-send (with the marker) and the SAME re-cache happens.
 *   - It DOES turn a silent quota spend into an explicit, consented one — a
 *     "confirm large spend" checkpoint. Cost: one rejected round-trip per block.
 *   - `expected:*` rewrites (compact / tools-changed) are never blocked.
 *     `expected:cold-start` is the one exception: a HUGE first write
 *     (≥ minColdStartTokens) blocks too — founder directive 2026-06-12, after a
 *     model switch on a 342k-context session re-cached ~272k with no consent
 *     step (the switch changed the system hash → new lineage → "cold start").
 * Default: disabled (opt-in).
 */
export interface RewriteGuardConfig {
  /** Master switch. Default false — must be explicitly opted into. */
  readonly enabled: boolean
  /** Only block when predicted cache_creation exceeds this many tokens. Default 50000. */
  readonly minRewriteTokens: number
  /** Block an `expected:cold-start` (first-request) write when its predicted
   *  cache_creation exceeds this many tokens — a huge primary write is an
   *  unconfirmed quota spend even when "expected" (e.g. a model switch maps the
   *  session to a fresh lineage and re-caches the whole context). Higher than
   *  minRewriteTokens so routine session starts and compacted resumes never
   *  prompt. Same consent flow (marker / `context cache-rewrite-ok`). Default 200000.
   *
   *  RAISED 150000 -> 200000 on 2026-08-21 (founder directive): the "routine
   *  starts sit far below" premise had quietly expired. A routine start now
   *  costs 151931-163783 tokens (tool schemas alone are ~317k chars / 80% of
   *  the head), so EVERY ordinary session start tripped the guard. Measured
   *  over 37 cold-start blocks (19.08-21.08): 10 were routine starts in the
   *  151931-163783 band; the 27 real ones start at 259756. The band between
   *  163783 and 259756 is EMPTY, so 200000 sits mid-gap: it clears all 10
   *  false prompts and keeps all 27 genuine ones. Re-measure this band before
   *  changing it -- the right threshold is a property of the head size, and
   *  ENABLE_TOOL_SEARCH=true (deferred tool schemas) would cut ~57k off every
   *  start and move the whole distribution down. */
  readonly minColdStartTokens: number
  /** Substring in the LATEST user message that overrides the block (fresh-consent:
   *  only the current turn's message is scanned, not history). Default below. */
  readonly overrideMarker: string
  /** Substring in the LATEST user message that switches THIS session to the
   *  current org+token (per-session rebind). Distinct from overrideMarker: this
   *  ends an org HOLD, overrideMarker only consents to a non-org rewrite.
   *  Default below. */
  readonly reloadMarker: string
  /** On a block, write the rejected request + prefix diff to a JSON artifact
   *  (rewrite-guard-blocks/) so it can be analysed offline. Default true. */
  readonly dumpBlocked: boolean
  /**
   * @deprecated NO LONGER GATES BLOCKING. The guard now blocks an unconsented
   * avoidable/anomalous rewrite for EVERY consumer (interactive human, automated
   * agent, programmatic endpoint, tool-loop continuation) — silent expensive
   * re-caches are never allowed through. Non-interactive consumers that cannot
   * add the in-message `overrideMarker` consent via the session-scoped grant
   * channel instead (see `consentGrantPath` + `context cache-rewrite-ok`).
   * Field retained for back-compat config parsing only; its value is ignored.
   */
  readonly interactiveOnly: boolean
  /** TTL (seconds) of a session-scoped consent grant written to
   *  `consentGrantPath`. A grant is single-use (consumed on the next proceeding
   *  rewrite) AND expires after this window. Default 180. */
  readonly consentGrantTtlSec: number
  /** Where session-scoped consent grants live — the actionable consent channel
   *  for consumers that cannot carry `overrideMarker` in a message (agents,
   *  continuations, programmatic clients). Default ~/.claude-local/cache-rewrite-grants.json. */
  readonly consentGrantPath: string
}

/**
 * Quota-guard policy — stop the fleet BEFORE Anthropic does.
 *
 * The cache guard answers "is this turn worth a re-cache". This one answers a
 * question that comes earlier and kills more: "is there any quota left to
 * spend at all". They are separate because their failure modes are opposite —
 * a cache rewrite costs quota, while running out of quota costs every cache
 * the fleet holds.
 *
 * MEASURED 2026-09-03 (the incident this exists for). Anthropic marked every
 * response `allowed_warning` from util5h=0.91 at 11:33 local, the fleet kept
 * pushing, util5h reached 0.98, and at 12:19 the account started refusing
 * EVERYTHING with 429 — keepalive fires included. With warming impossible,
 * every session's cache died on its own clock ~30 min later, and when quota
 * returned at 13:10 the survivors each faced a 330k-550k cold rewrite: eight
 * live sessions, ~3.4M tokens of re-cache, none of it wanted by anyone.
 *
 * The founder's directive that day, verbatim: «чтобы нам не гробить вообще
 * все сессии... мы можем отправлять Keepalive, но не отправлять реальные
 * запросы». So this guard refuses REAL turns while letting keepalive through:
 * the caches stay warm behind the wall, and after the reset every session
 * resumes on a live cache instead of buying its context back.
 *
 * WHY IT LIVES IN THE REQUEST PATH AND NOT IN THE ENGINE: a keepalive fire
 * never travels through `handleRequest`, so "keepalive is exempt" is a
 * structural property here, not a flag anyone can get wrong later.
 *
 * Default: disabled (opt-in), same as the cache guard — a wall that stops the
 * whole fleet is turned on deliberately, in `~/.claude/keepalive.json`.
 */
export interface QuotaGuardConfig {
  /** Master switch. Default false — must be explicitly opted into. */
  readonly enabled: boolean
  /** Refuse real turns once the account's 5h utilisation reaches this.
   *
   *  Default 0.95. NOT 0.99, and the difference is the whole point: the
   *  utilisation we hold is what the LAST answer reported, so it is always
   *  behind by one in-flight turn, and under a working fleet it moves ~0.01
   *  every couple of minutes (measured 0.91 -> 0.98 in 29 minutes on
   *  2026-09-03). A threshold set at the refusal line is a threshold the
   *  fleet jumps over between two reads. Five points of headroom is what
   *  buys the caches their survival. */
  readonly blockAtUtil5h: number
  /** Upper bound of the stop line (default 0.98). Between `blockAtUtil5h`
   *  (the floor) and this, the line follows the time left to the reset: it sits
   *  where the rest of the window still covers keepalive until the reset plus
   *  `lagMarginUtil` (src/quota-stop-line.ts). Equal to the floor = the old
   *  fixed line. */
  readonly maxBlockAtUtil5h: number
  /** Headroom for the counter lagging one in-flight turn (default 0.01). */
  readonly lagMarginUtil: number
  /** Measured rates, tokens per ONE point (0.01) of the 5h window — moved
   *  by the subscription counter itself, never API prices. Read: ~44M
   *  (30.09, keepalive-only hour at the wall); write 493 672 and output
   *  75 278 (regression over 209 counter steps, 11.09). */
  readonly readTokensPerPoint: number
  readonly writeTokensPerPoint: number
  readonly outputTokensPerPoint: number
  /** Substring in the LATEST user message that overrides the block for that
   *  turn — the same fresh-consent shape the cache guard uses. Default below. */
  readonly overrideMarker: string
  /** Where session-scoped consent grants live for consumers that cannot carry
   *  a message marker (agents, continuations, programmatic clients).
   *  Default ~/.claude-local/quota-guard-grants.json. */
  readonly consentGrantPath: string
}

/**
 * Строка о покупке кэша прогревом. Прогрев по смыслу кэш ЧИТАЕТ; запись значит, что он купил
 * префикс заново, и это надо видеть сразу, а не находить в журнале. Решение фаундера 30.09.2026:
 * «Да, присылать» на каждую запись больше 50 тысяч — «сначала логика по веткам, потом уведомления,
 * и уведомления через сурфейс». За 40 часов до того таких было четыре, все после выкаток.
 */
export interface KaPurchaseNoticeConfig {
  readonly enabled: boolean
  /** Запись кэша одним выстрелом прогрева, от которой шлётся строка. Default 50 000. */
  readonly minWriteTokens: number
  /** Форум и тема — комната проекта claude-code-sdk (-1004351473367 / 9090). */
  readonly chatId: string
  readonly threadId: string
  /** Не больше стольких строк в час: после перезапуска их может прийти пачка. Default 10. */
  readonly maxPerHour: number
}

const DEFAULT_KA_PURCHASE_NOTICE: KaPurchaseNoticeConfig = {
  enabled: true,
  minWriteTokens: 50_000,
  chatId: '-1004351473367',
  threadId: '9090',
  maxPerHour: 10,
}

const DEFAULT_QUOTA_GUARD: QuotaGuardConfig = {
  enabled: false,
  blockAtUtil5h: 0.95,
  maxBlockAtUtil5h: 0.98,
  lagMarginUtil: 0.01,
  readTokensPerPoint: 44_000_000,
  writeTokensPerPoint: 493_672,
  outputTokensPerPoint: 75_278,
  overrideMarker: '[%quota-ok%]',
  consentGrantPath: join(homedir(), '.claude-local', 'quota-guard-grants.json'),
}

const DEFAULT_REWRITE_GUARD: RewriteGuardConfig = {
  enabled: false,
  minRewriteTokens: 50_000,
  minColdStartTokens: 200_000,
  overrideMarker: '[%cache-rewrite-ok%]',
  reloadMarker: '[%reload-ok%]',
  dumpBlocked: true,
  interactiveOnly: true,
  consentGrantTtlSec: 180,
  consentGrantPath: join(homedir(), '.claude-local', 'cache-rewrite-grants.json'),
}

/** Какую долю срока жизни кэша ждать до служебного запроса.
 *  0.75 — ровно нынешние 45 минут при часовом кэше, то есть переход на долю
 *  ничего не меняет сегодня и всё меняет в тот день, когда придёт пометка с
 *  другим сроком. Решение фаундера 04.09.2026. */
const DEFAULT_INTERVAL_FRACTION = 0.75

const LEGACY_DEFAULTS: Omit<ResolvedKeepaliveConfig, '_source' | 'intervalClampMax'> = {
  cacheTtlMs:                5 * 60 * 1000,        // 5 min — legacy Anthropic behavior
  safetyMarginMs:            15 * 1000,            // 15 s — legacy
  intervalMs:                120 * 1000,           // 2 min — legacy KA cadence
  intervalFraction:          DEFAULT_INTERVAL_FRACTION,
  intervalClampMin:          60 * 1000,
  retryDelaysMs:             [2,3,5,7,10,12,15,17,20,20,20,20,20].map(s => s * 1000),
  rewriteWarnIdleMs:         300 * 1000,
  rewriteWarnTokens:         50_000,
  healthProbeIntervalsMs:    [3_000, 5_000, 7_000, 10_000, 10_000, 10_000, 10_000, 10_000, 10_000, 10_000, 10_000, 10_000],
  healthProbeTimeoutMs:      3_000,
  enabled:                   true,
  idleTimeoutMs:             Infinity,
  minTokens:                 2000,
  maxFiresPerTick:           8,
  maxWarmLineagesPerSession: 4,
  rewriteBlockEnabled:       false,
  dump:                      DEFAULT_DUMP,
  roleDetector:              DEFAULT_ROLE_WEIGHTS,
  rewriteGuard:              DEFAULT_REWRITE_GUARD,
  quotaGuard:                DEFAULT_QUOTA_GUARD,
  kaPurchaseNotice:          DEFAULT_KA_PURCHASE_NOTICE,
  // Token-rotation defaults (REQ-13). Hot-reloadable via ~/.claude/keepalive.json.
  tokenRotationContextThreshold: 150_000,
  tokenRotationPollIntervalMs:   30_000,
  orgIdCacheTtlMs:               300_000,
  tokenRotationLogMaxBytes:      10_485_760,
  tokenRotationLogRetentionDays: 7,
}

/**
 * Recommended values when 1h cache is active.
 *
 * Activate by writing this to ~/.claude/keepalive.json:
 *   { "cacheTtlSec": 3600, "safetyMarginSec": 60, "intervalSec": 1800,
 *     "retryDelaysSec": [2,3,5,10,15,20,30,60,120,300] }
 */
export const RECOMMENDED_1H_CONFIG = {
  cacheTtlSec:        3600,
  safetyMarginSec:    60,
  intervalSec:        1800,
  retryDelaysSec:     [2, 3, 5, 10, 15, 20, 30, 60, 120, 300],
} as const

// ──────────────────────────────────────────────────────────────
// File location + hot-reload cache
// ──────────────────────────────────────────────────────────────

const DEFAULT_CONFIG_PATH = join(homedir(), '.claude', 'keepalive.json')
// Env override — tests/CI can point to a fixture without touching real ~/.claude
const CONFIG_PATH = process.env.CLAUDE_KEEPALIVE_CONFIG_PATH || DEFAULT_CONFIG_PATH
let _cachedMtimeMs = 0
let _cachedConfig: ResolvedKeepaliveConfig | null = null
let _warnedKeys = new Set<string>()

function readRawConfig(): Record<string, unknown> | null {
  try {
    const st = statSync(CONFIG_PATH)
    if (st.mtimeMs === _cachedMtimeMs && _cachedConfig) {
      return null  // unchanged — caller will reuse _cachedConfig
    }
    _cachedMtimeMs = st.mtimeMs
    _warnedKeys.clear()  // reset on file change
    return JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))
  } catch {
    return null
  }
}

// ──────────────────────────────────────────────────────────────
// Validation helpers
// ──────────────────────────────────────────────────────────────

function num(raw: unknown, key: string, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === null) return fallback
  const n = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(n)) {
    if (!_warnedKeys.has(key)) {
      console.error(`[keepalive-config] ${key}=${JSON.stringify(raw)} is not a number — using fallback ${fallback}`)
      _warnedKeys.add(key)
    }
    return fallback
  }
  if (n < min || n > max) {
    if (!_warnedKeys.has(key)) {
      console.error(`[keepalive-config] ${key}=${n} out of range [${min}, ${max}] — clamping`)
      _warnedKeys.add(key)
    }
    return Math.max(min, Math.min(max, n))
  }
  return n
}

function numArray(raw: unknown, key: string, fallback: number[], minLen = 1, maxLen = 30): number[] {
  if (raw === undefined || raw === null) return fallback
  if (!Array.isArray(raw)) {
    if (!_warnedKeys.has(key)) {
      console.error(`[keepalive-config] ${key} is not an array — using fallback`)
      _warnedKeys.add(key)
    }
    return fallback
  }
  const arr = raw.map(v => typeof v === 'number' ? v : Number(v)).filter(n => Number.isFinite(n) && n > 0)
  if (arr.length < minLen || arr.length > maxLen) {
    if (!_warnedKeys.has(key)) {
      console.error(`[keepalive-config] ${key} length ${arr.length} out of [${minLen}, ${maxLen}] — using fallback`)
      _warnedKeys.add(key)
    }
    return fallback
  }
  return arr
}

function bool(raw: unknown, fallback: boolean): boolean {
  if (raw === undefined || raw === null) return fallback
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'string') return raw === 'true' || raw === '1' || raw === 'yes'
  return Boolean(raw)
}

// ──────────────────────────────────────────────────────────────
// Public API
// ──────────────────────────────────────────────────────────────

/**
 * Resolve current keepalive config. Hot-reloads from ~/.claude/keepalive.json on every call.
 *
 * Behaviour:
 *   1. If file unchanged since last read → return cached config (cheap).
 *   2. If file missing → return LEGACY_DEFAULTS (5m TTL).
 *   3. If file present → merge with defaults, validate ranges, log warnings on bad values.
 *   4. NEVER throws. Bad config → falls back per-key.
 */
export function loadKeepaliveConfig(): ResolvedKeepaliveConfig {
  const raw = readRawConfig()
  if (raw === null && _cachedConfig) {
    return _cachedConfig
  }
  // BUG FIX 2026-05-18: `_cachedConfig` was declared but never assigned in
  // the success path. `readRawConfig()` always returns the parsed raw on a
  // fresh process and our cache hit-condition (`raw === null && _cachedConfig`)
  // was therefore never reached — we re-parsed and re-resolved on every call.
  // Worse, in test runs across multiple engine instances the re-resolve
  // produced slightly drifted values (depending on whether SSOT fixture was
  // present), leaking into the engine's live-reload code in `tick()` and
  // overwriting test-pinned intervalMs/cacheTtlMs — exact mechanism of the
  // Layer 5 flake. Caching the resolved config closes the loop the comment
  // on line 4 promised ("mtime-cached").
  const resolved = _resolve(raw ?? null)
  _cachedConfig = resolved
  return resolved
}

/**
 * Force re-read (for tests or admin ops). Bypasses mtime cache.
 */
export function reloadKeepaliveConfig(): ResolvedKeepaliveConfig {
  _cachedMtimeMs = 0
  _cachedConfig = null
  return loadKeepaliveConfig()
}

/**
 * Internal resolver — exported only for tests.
 */
export function _resolve(raw: Record<string, unknown> | null): ResolvedKeepaliveConfig {
  const source: 'defaults' | 'file' | 'mixed' = raw === null ? 'defaults'
    : Object.keys(raw).length > 0 ? 'mixed' : 'defaults'

  // Cache TTL: accept cacheTtlSec (preferred) or cacheTtlMs (escape hatch)
  const cacheTtlMs = num(
    (raw?.cacheTtlMs ?? (typeof raw?.cacheTtlSec === 'number' ? raw.cacheTtlSec * 1000 : undefined)),
    'cacheTtlMs',
    LEGACY_DEFAULTS.cacheTtlMs,
    60_000,            // min 1 min — anything less is meaningless
    7_200_000,         // max 2 h — Anthropic doesn't support beyond
  )

  const safetyMarginMs = num(
    (raw?.safetyMarginMs ?? (typeof raw?.safetyMarginSec === 'number' ? raw.safetyMarginSec * 1000 : undefined)),
    'safetyMarginMs',
    LEGACY_DEFAULTS.safetyMarginMs,
    1_000,
    300_000,
  )

  // ── Промежуток между служебными запросами — ДОЛЯ срока, а не минуты ──
  //
  // 🔴 ЭТО РЕШЕНИЕ ФАУНДЕРА 04.09.2026, И ПРИЧИНА В ЕГО ЖЕ СЛОВАХ: «30 или 45 —
  // это всего лишь влияет на то, как быстро мы постараемся отправить... это
  // может быть 75%, 50% или 80%». Абсолютное число живёт правильно ровно до
  // первой смены срока: пометки в запросах бывают и часовые, и пятиминутные, а
  // сорок пять минут остаются сорока пятью минутами и превращаются в опоздание
  // на сорок минут.
  //
  // Прежняя формула — половина срока, но не больше получаса — вела себя так же
  // непослушно: при часовом кэше она давала тридцать минут, при двухчасовом
  // тоже тридцать, потому что упиралась в свой же потолок.
  //
  // Доля 0.75 выбрана так, чтобы поведение НЕ ИЗМЕНИЛОСЬ ни на секунду: при
  // часовом кэше это ровно нынешние сорок пять минут. Разница в том, что теперь
  // число следует за пометкой само — увидели пятиминутную, и промежуток стал
  // 3 мин 45 с без единой правки настроек.
  //
  // Потолок ниже (срок − запас − минута) остаётся и продолжает срезать долю,
  // когда срок совсем короткий: при пяти минутах он даст 3 минуты, и это
  // правильнее доли — последний выстрел обязан успеть завершиться.
  const intervalFraction = num(raw?.intervalFraction, 'intervalFraction',
    DEFAULT_INTERVAL_FRACTION, 0.1, 0.95)
  const defaultInterval = Math.max(60_000, Math.round(cacheTtlMs * intervalFraction))

  let intervalMs = num(
    (raw?.intervalMs ?? (typeof raw?.intervalSec === 'number' ? raw.intervalSec * 1000 : undefined)),
    'intervalMs',
    defaultInterval,
    60_000,
    cacheTtlMs - safetyMarginMs - 1_000,  // must complete before TTL
  )

  const intervalClampMin = LEGACY_DEFAULTS.intervalClampMin
  const intervalClampMax = Math.max(intervalClampMin + 1, cacheTtlMs - safetyMarginMs - 60_000)
  if (intervalMs < intervalClampMin) intervalMs = intervalClampMin
  if (intervalMs > intervalClampMax) intervalMs = intervalClampMax

  const retryDelaysMsRaw = raw?.retryDelaysMs ?? (
    Array.isArray(raw?.retryDelaysSec)
      ? (raw.retryDelaysSec as unknown[]).map(v => typeof v === 'number' ? v * 1000 : NaN)
      : undefined
  )
  const retryDelaysMs = numArray(
    retryDelaysMsRaw,
    'retryDelaysMs',
    LEGACY_DEFAULTS.retryDelaysMs as number[],
  )

  // Role-detector weights/thresholds — every field validated, hot-reloadable.
  const rd = (raw?.roleDetector && typeof raw.roleDetector === 'object')
    ? raw.roleDetector as Record<string, unknown> : {}
  const D = DEFAULT_ROLE_WEIGHTS
  const roleDetector: RoleWeights = {
    mainThreshold:    num(rd.mainThreshold,    'roleDetector.mainThreshold',    D.mainThreshold,    0, 100),
    baseline:         num(rd.baseline,         'roleDetector.baseline',         D.baseline,         0, 100),
    spawnTool:        num(rd.spawnTool,        'roleDetector.spawnTool',        D.spawnTool,        0, 100),
    resumedAfterIdle: num(rd.resumedAfterIdle, 'roleDetector.resumedAfterIdle', D.resumedAfterIdle, 0, 100),
    oldest:           num(rd.oldest,           'roleDetector.oldest',           D.oldest,           0, 100),
    richest:          num(rd.richest,          'roleDetector.richest',          D.richest,          0, 100),
    auxToolCountMax:  num(rd.auxToolCountMax,  'roleDetector.auxToolCountMax',  D.auxToolCountMax,  0, 10_000),
    spawnToolPatterns:
      Array.isArray(rd.spawnToolPatterns)
        && rd.spawnToolPatterns.length > 0
        && rd.spawnToolPatterns.every((p) => typeof p === 'string')
        ? rd.spawnToolPatterns as string[]
        : D.spawnToolPatterns,
  }

  // Rewrite-guard policy — validated, hot-reloadable. Default off (opt-in).
  const rg = (raw?.rewriteGuard && typeof raw.rewriteGuard === 'object')
    ? raw.rewriteGuard as Record<string, unknown> : {}
  const rewriteGuard: RewriteGuardConfig = {
    enabled: bool(rg.enabled, DEFAULT_REWRITE_GUARD.enabled),
    minRewriteTokens: num(rg.minRewriteTokens, 'rewriteGuard.minRewriteTokens',
      DEFAULT_REWRITE_GUARD.minRewriteTokens, 1_000, 10_000_000),
    minColdStartTokens: num(rg.minColdStartTokens, 'rewriteGuard.minColdStartTokens',
      DEFAULT_REWRITE_GUARD.minColdStartTokens, 1_000, 10_000_000),
    overrideMarker: (typeof rg.overrideMarker === 'string' && rg.overrideMarker.length > 0)
      ? rg.overrideMarker
      : DEFAULT_REWRITE_GUARD.overrideMarker,
    reloadMarker: (typeof rg.reloadMarker === 'string' && rg.reloadMarker.length > 0)
      ? rg.reloadMarker
      : DEFAULT_REWRITE_GUARD.reloadMarker,
    dumpBlocked: bool(rg.dumpBlocked, DEFAULT_REWRITE_GUARD.dumpBlocked),
    interactiveOnly: bool(rg.interactiveOnly, DEFAULT_REWRITE_GUARD.interactiveOnly),
    consentGrantTtlSec: num(rg.consentGrantTtlSec, 'rewriteGuard.consentGrantTtlSec',
      DEFAULT_REWRITE_GUARD.consentGrantTtlSec, 5, 3_600),
    consentGrantPath: (typeof rg.consentGrantPath === 'string' && rg.consentGrantPath.length > 0)
      ? rg.consentGrantPath
      : DEFAULT_REWRITE_GUARD.consentGrantPath,
  }

  // Quota-guard policy — validated, hot-reloadable. Default off (opt-in): a
  // wall that stops every real turn on an account is switched on deliberately.
  const qg = (raw?.quotaGuard && typeof raw.quotaGuard === 'object')
    ? raw.quotaGuard as Record<string, unknown> : {}
  const quotaGuard: QuotaGuardConfig = {
    enabled: bool(qg.enabled, DEFAULT_QUOTA_GUARD.enabled),
    // Floor 0.50 is not politeness — below it the guard would refuse a fleet
    // that has half its window left, which is a worse outage than the one it
    // prevents. Ceiling 0.99 because 1.0 is where Anthropic already refuses:
    // a guard that fires there has no work left to do.
    blockAtUtil5h: num(qg.blockAtUtil5h, 'quotaGuard.blockAtUtil5h',
      DEFAULT_QUOTA_GUARD.blockAtUtil5h, 0.50, 0.99),
    // Never below the floor: a ceiling under it would silently turn the
    // time-aware line into a STRICTER wall than the one configured.
    maxBlockAtUtil5h: Math.max(
      num(qg.blockAtUtil5h, 'quotaGuard.blockAtUtil5h', DEFAULT_QUOTA_GUARD.blockAtUtil5h, 0.50, 0.99),
      num(qg.maxBlockAtUtil5h, 'quotaGuard.maxBlockAtUtil5h', DEFAULT_QUOTA_GUARD.maxBlockAtUtil5h, 0.50, 0.99),
    ),
    lagMarginUtil: num(qg.lagMarginUtil, 'quotaGuard.lagMarginUtil', DEFAULT_QUOTA_GUARD.lagMarginUtil, 0, 0.10),
    readTokensPerPoint: num(qg.readTokensPerPoint, 'quotaGuard.readTokensPerPoint',
      DEFAULT_QUOTA_GUARD.readTokensPerPoint, 1_000_000, 1_000_000_000),
    writeTokensPerPoint: num(qg.writeTokensPerPoint, 'quotaGuard.writeTokensPerPoint',
      DEFAULT_QUOTA_GUARD.writeTokensPerPoint, 10_000, 100_000_000),
    outputTokensPerPoint: num(qg.outputTokensPerPoint, 'quotaGuard.outputTokensPerPoint',
      DEFAULT_QUOTA_GUARD.outputTokensPerPoint, 1_000, 100_000_000),
    overrideMarker: (typeof qg.overrideMarker === 'string' && qg.overrideMarker.length > 0)
      ? qg.overrideMarker
      : DEFAULT_QUOTA_GUARD.overrideMarker,
    consentGrantPath: (typeof qg.consentGrantPath === 'string' && qg.consentGrantPath.length > 0)
      ? qg.consentGrantPath
      : DEFAULT_QUOTA_GUARD.consentGrantPath,
  }

  const kn = (raw?.kaPurchaseNotice && typeof raw.kaPurchaseNotice === 'object')
    ? raw.kaPurchaseNotice as Record<string, unknown> : {}
  const kaPurchaseNotice: KaPurchaseNoticeConfig = {
    enabled: bool(kn.enabled, DEFAULT_KA_PURCHASE_NOTICE.enabled),
    minWriteTokens: num(kn.minWriteTokens, 'kaPurchaseNotice.minWriteTokens',
      DEFAULT_KA_PURCHASE_NOTICE.minWriteTokens, 1_000, 10_000_000),
    chatId: typeof kn.chatId === 'string' && kn.chatId ? kn.chatId : DEFAULT_KA_PURCHASE_NOTICE.chatId,
    threadId: typeof kn.threadId === 'string' && kn.threadId ? kn.threadId : DEFAULT_KA_PURCHASE_NOTICE.threadId,
    maxPerHour: num(kn.maxPerHour, 'kaPurchaseNotice.maxPerHour', DEFAULT_KA_PURCHASE_NOTICE.maxPerHour, 1, 1_000),
  }

  const config: ResolvedKeepaliveConfig = {
    cacheTtlMs,
    safetyMarginMs,
    intervalMs,
    intervalFraction,
    intervalClampMin,
    intervalClampMax,
    retryDelaysMs,
    // Rewrite-warn threshold: when idle since last cache touch exceeds this,
    // the next real request is presumed to incur cache_write cost (cache TTL
    // expired). Auto-scales with cacheTtlMs: only warn when idle is close to
    // or beyond the actual TTL boundary (TTL - safetyMargin), otherwise the
    // banner fires while cache is still warm — false alarm.
    //
    // Examples:
    //   5m  TTL → warn at 240s idle (5m - 60s margin → close to expiry)
    //   1h  TTL → warn at 3540s idle (~59min — actually about to expire)
    //   2h  TTL → warn at 7140s idle
    // Override via rewriteWarnIdleSec/rewriteWarnIdleMs in keepalive.json.
    rewriteWarnIdleMs: num(
      raw?.rewriteWarnIdleMs ?? (typeof raw?.rewriteWarnIdleSec === 'number' ? raw.rewriteWarnIdleSec * 1000 : undefined),
      'rewriteWarnIdleMs',
      Math.max(60_000, cacheTtlMs - safetyMarginMs),
      1_000, 86_400_000),
    rewriteWarnTokens: num(raw?.rewriteWarnTokens, 'rewriteWarnTokens',
      LEGACY_DEFAULTS.rewriteWarnTokens, 100, 1_000_000),
    healthProbeIntervalsMs: numArray(raw?.healthProbeIntervalsMs, 'healthProbeIntervalsMs',
      LEGACY_DEFAULTS.healthProbeIntervalsMs as number[]),
    healthProbeTimeoutMs: num(raw?.healthProbeTimeoutMs, 'healthProbeTimeoutMs',
      LEGACY_DEFAULTS.healthProbeTimeoutMs, 500, 60_000),
    enabled: bool(raw?.enabled, LEGACY_DEFAULTS.enabled),
    idleTimeoutMs: (raw?.idleTimeoutMs === null || raw?.idleTimeoutSec === null)
      ? Infinity
      : num(
          raw?.idleTimeoutMs ?? (typeof raw?.idleTimeoutSec === 'number' ? raw.idleTimeoutSec * 1000 : undefined),
          'idleTimeoutMs', LEGACY_DEFAULTS.idleTimeoutMs === Infinity ? 86_400_000 : LEGACY_DEFAULTS.idleTimeoutMs,
          0, 86_400_000),
    minTokens: num(raw?.minTokens, 'minTokens', LEGACY_DEFAULTS.minTokens, 1, 1_000_000),
    maxFiresPerTick: num(raw?.maxFiresPerTick, 'maxFiresPerTick', LEGACY_DEFAULTS.maxFiresPerTick, 1, 1_000),
    maxWarmLineagesPerSession: num(raw?.maxWarmLineagesPerSession, 'maxWarmLineagesPerSession', LEGACY_DEFAULTS.maxWarmLineagesPerSession, 1, 64),
    rewriteBlockEnabled: bool(raw?.rewriteBlockEnabled, LEGACY_DEFAULTS.rewriteBlockEnabled),
    // Body-dump policy. NOTE: parsing of raw?.dump.* fields not yet implemented;
    // for now we emit DEFAULT_DUMP. Full parsing is the in-flight work that
    // accompanies this scaffolding (see DumpConfig interface above).
    dump: DEFAULT_DUMP,
    roleDetector,
    rewriteGuard,
    quotaGuard,
    kaPurchaseNotice,
    // Token-rotation knobs (REQ-13, CR-08). Hot-reloaded via mtime cache.
    tokenRotationContextThreshold: num(
      raw?.tokenRotationContextThreshold,
      'tokenRotationContextThreshold',
      LEGACY_DEFAULTS.tokenRotationContextThreshold,
      1_000,           // sanity floor — anything less is meaningless
      10_000_000,
    ),
    tokenRotationPollIntervalMs: num(
      raw?.tokenRotationPollIntervalMs,
      'tokenRotationPollIntervalMs',
      LEGACY_DEFAULTS.tokenRotationPollIntervalMs,
      5_000,           // sanity floor — don't hammer the FS
      3_600_000,
    ),
    orgIdCacheTtlMs: num(
      raw?.orgIdCacheTtlMs,
      'orgIdCacheTtlMs',
      LEGACY_DEFAULTS.orgIdCacheTtlMs,
      10_000,          // sanity floor
      86_400_000,
    ),
    tokenRotationLogMaxBytes: num(
      raw?.tokenRotationLogMaxBytes,
      'tokenRotationLogMaxBytes',
      LEGACY_DEFAULTS.tokenRotationLogMaxBytes,
      1_024,           // sanity floor — at least 1KB
      1_073_741_824,   // ceiling 1GB
    ),
    tokenRotationLogRetentionDays: num(
      raw?.tokenRotationLogRetentionDays,
      'tokenRotationLogRetentionDays',
      LEGACY_DEFAULTS.tokenRotationLogRetentionDays,
      1,               // sanity floor — at least 1 day
      3650,            // ceiling 10 years
    ),
    _source: source,
  }

  // 🔴 NO `_cachedConfig = config` here. _resolve is a pure parser — tests call it with
  // arbitrary raw objects, and this assignment let them overwrite the live cache while
  // the file's mtime stayed the same, so the next loadKeepaliveConfig() served THEIR
  // numbers (found 2026-10-01: a later suite got intervalMs 225000 against a fixture
  // saying 60s, depending only on test-file order). loadKeepaliveConfig owns the cache.
  return config
}

/**
 * Path of the config file (for diagnostics / endpoints).
 */
/**
 * Шаг прогрева, когда срок кэша ЗАКРЕПЛЁН потребителем (живой прокси закрепляет час).
 * 🔴 До 09.12.2026 здесь стояло «срок пополам»: при часе это 30 минут, и доля `intervalFraction`
 * (0.75 → 45 минут, стоит в keepalive.json с 04.09) до живого движка не доходила — KA_HEARTBEAT
 * показывал intervalSec=1800, медиана реальных выстрелов 25.9 минуты. Слово фаундера 09.12
 * (TG 104132): растянуть до 45 минут. Явный меньший шаг из файла настроек по-прежнему главнее.
 * Потолок «срок − запас − минута» режет потом, у вызывающего.
 */
export function pinnedTtlIntervalMs(pinnedTtlMs: number, fraction: number, ssotIntervalMs: number, clampMinMs: number): number {
  return Math.max(clampMinMs, Math.min(Math.round(pinnedTtlMs * fraction), ssotIntervalMs))
}

export function getConfigPath(): string {
  return CONFIG_PATH
}

/**
 * Fast getter for the most relevant value — used in keepalive-engine 12+ places.
 */
export function getCacheTtlMs(): number {
  return loadKeepaliveConfig().cacheTtlMs
}

export function getSafetyMarginMs(): number {
  return loadKeepaliveConfig().safetyMarginMs
}
