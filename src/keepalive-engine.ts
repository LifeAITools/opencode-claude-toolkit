/**
 * KeepaliveEngine — 7-layer cache-keepalive defense stack.
 *
 * Extracted from sdk.ts (previously 2342-line monocode) to make the KA
 * mechanism reusable across:
 *   - ClaudeCodeSDK (internal SDK consumer, via delegation)
 *   - claude-max-proxy (Anthropic-native passthrough proxy for Claude Code CLI)
 *   - Any future consumer needing warm-cache keepalive with the same guarantees
 *
 * ## Dependencies are injected (zero coupling to SDK internals):
 *   - getToken:          returns a fresh access_token (handles refresh)
 *   - doFetch:           performs the actual HTTPS request, yields SSE events
 *   - getRateLimitInfo:  returns current rate limit snapshot (from last response)
 *
 * ## Usage contract:
 *   1. Call `notifyRealRequestStart()` at the top of every real request —
 *      aborts any in-flight KA, primes pending snapshot slot.
 *   2. After a real request succeeds, call `notifyRealRequestComplete(usage, model, body, headers)`
 *      — registers snapshot (heaviest-wins), starts KA timer.
 *   3. Call `checkRewriteGuard(model)` BEFORE real requests — throws
 *      CacheRewriteBlockedError if guard enabled and cache presumed dead.
 *   4. Call `stop()` on shutdown.
 *
 * ## Invariants (pinned by test/keepalive-regression.test.ts):
 *   - KA fire NEVER writes cache (max_tokens=1, replay identical prefix)
 *   - Heaviest snapshot wins (subagent calls cannot steal main chat's slot)
 *   - Disarm does not kill timer — auto-resumes on next real request
 *   - Retry chain tracks exact TTL from cacheWrittenAt — never overshoots
 *   - intervalMs clamped to [intervalClampMin, intervalClampMax] derived from
 *     current cacheTtlMs at construction (legacy: [60s, 240s] for 5m TTL)
 */

import { debugLogPath } from './debug-log-path.js'
import { appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { createHash } from 'crypto'
import { homedir } from 'os'
import { join } from 'path'
import { ANTHROPIC_API_HOST } from './anthropic-endpoints.js'
import type {
  KeepaliveConfig,
  KeepaliveStats,
  KeepaliveTick,
  RateLimitInfo,
  StreamEvent,
  TokenUsage,
} from './types.js'

// ============================================================
// DI contract
// ============================================================

export interface KeepaliveEngineOptions {
  /** Keepalive config (see KeepaliveConfig for all options). Defaults applied internally. */
  config?: KeepaliveConfig

  /** Returns a fresh access_token. Implementation handles refresh/triple-check/etc. */
  getToken: () => Promise<string>

  /**
   * Optional force-on-401 backstop. Called when a KA fire is rejected with an
   * auth error (401/403), BEFORE the retry chain rebuilds Authorization from
   * `getToken()`. Receives the access token that was just rejected so the owner
   * can mirror the native CLI's `handleOAuth401Error`: re-read the org token —
   * if a peer already rotated it, adopt that; else force ONE refresh (gated by
   * a per-org failure cooldown so a genuine revoke doesn't hammer the OAuth
   * endpoint across the REARM ladder). The engine ignores the result and simply
   * re-fires with a fresh `getToken()` afterward. Omit for single-session SDK
   * use — then auth errors fall through to the existing retry-with-getToken
   * behavior unchanged (architect-review H3).
   */
  onAuthError?: (failedAccessToken: string) => Promise<void>

  /**
   * Performs the actual Anthropic API request and yields SSE events.
   * Engine uses this for KA fires; consumer uses whatever transport it wants.
   * Must throw APIError/RateLimitError with .status for error classification.
   */
  doFetch: (
    body: Record<string, unknown>,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ) => AsyncGenerator<StreamEvent>

  /** Returns current rate limit snapshot (used by onHeartbeat callback). */
  getRateLimitInfo: () => RateLimitInfo

  /**
   * Optional just-in-time liveness check. Called BEFORE every KA fire.
   * If returns false → engine stops (registry cleared, timer dead).
   * Use case: proxy-side PID-of-owner check — don't burn quota firing
   * KA into a cache whose consumer process already exited.
   *
   * If omitted → engine assumes owner is always alive (current behavior).
   */
  isOwnerAlive?: () => boolean

  /**
   * Решение «греть ли кэш этого агента» живёт в SynqTask (слово фаундера 98132/98137: решает
   * SynqTask, флот исполняет). true — решено `off`: выстрел прогрева не делаем. Это НЕ снятие:
   * сессия остаётся на месте, и когда решение сменится на `on`/`auto`, прогрев продолжится
   * (если кэш ещё жив). Не ответил или бросил — греем как прежде (`auto` = «действуй по своему правилу»).
   */
  isWarmSuppressed?: () => boolean

  /**
   * Optional SHARED cross-engine eviction circuit breaker. When this engine's
   * Layer 5 detects a server-side cold-write eviction it trips the breaker;
   * before firing, every engine consults it and HOLDS (skips the fire) while it
   * is tripped — turning an N-session eviction-rewrite cascade into one rewrite
   * plus a brief fleet-wide hold. Pass the SAME instance to every engine in the
   * process (the proxy does this via SessionTracker). Omit for single-session
   * SDK use — then the engine behaves exactly as before.
   */
  evictionBreaker?: EvictionCircuitBreaker
}

// Live-reload config is now centralized in src/keepalive-config.ts (SSOT).
// We call loadKeepaliveConfig() inside tick() — it returns the cached
// resolved config (cheap mtime check) and we apply changes to this.config.

// ============================================================
// Errors
// ============================================================

// Re-exported from types.ts — engine throws this on guard block
import { CacheRewriteBlockedError } from './types.js'
import { loadKeepaliveConfig, pinnedTtlIntervalMs } from './keepalive-config.js'
import { lineageKey, classifyRole, type AgentRole, type RoleHints } from './lineage.js'
import type { PersistedEngineState } from './ka-snapshot-store.js'
import type { EvictionCircuitBreaker } from './eviction-breaker.js'
import { isServerSideEviction, decideBreakerAction, decidePostEvictionFate } from './eviction-breaker.js'
import { SubscriptionCountersPolicy, type WarmPolicy, type WarmContext } from './warm-policy.js'

/**
 * WHO is running this engine — stamped into every diagnostic line beside the pid.
 *
 * A pid alone answers nothing after the process is gone, and on 2026-08-19 that
 * cost a whole investigation: six short-lived processes had been firing
 * keepalives against dead prefixes all day, and the only thing the log said
 * about them was a number that no longer existed. Their identity had to be
 * inferred, argued about, and was still not settled. So the line now carries the
 * program that is running, its parent, and whether it pinned its own cache
 * lifetime — the three facts that would have named them in one read.
 *
 * Computed once: it cannot change within a process, and a diagnostic must never
 * cost more than the thing it describes.
 */
export const RUNTIME_IDENTITY: string = (() => {
  const base = (p: string) => p.split('/').pop() || p
  try {
    const argv1 = process.argv[1] ?? ''
    const prog = argv1 ? base(argv1) : 'unknown'
    // A process started WITHOUT a script — `bun -e`, a compiled binary, a
    // worker — has no argv[1], and `prog=unknown` is exactly the uselessness
    // this stamp exists to end (caught 2026-08-20 by the watch armed for it,
    // on the first line it printed). The runtime's own name still says which
    // family of process this was, so it rides alongside.
    const exec = process.execPath ? base(process.execPath) : 'na'
    return `prog=${prog} exec=${exec} ppid=${process.ppid ?? 'na'}`
  } catch {
    return 'prog=unknown exec=na ppid=na'
  }
})()


// ============================================================
// Per-lineage KA state shapes
// ============================================================

/** One KA registry entry — keyed by cache lineage, not by model. */
interface RegistryEntry {
  /** Тело запроса СТРОКОЙ — неизменяемое по устройству, см. notifyRealRequestStart. */
  body: string
  headers: Record<string, string>
  model: string
  lineageKey: string
  role: AgentRole
  inputTokens: number
  hasCacheControl: boolean
  /**
   * Has anything PROVEN this lineage's prefix is really alive upstream?
   *
   * It decides whether a cold write here is evidence about the SERVER. Two
   * things can prove it, and only these two:
   *   - a REAL request in this process handed us the snapshot, so it is current;
   *   - a keepalive fire READ the cache back, which is direct proof the prefix
   *     exists — arguably the stronger of the two.
   *
   * A snapshot merely resurrected from the shared file has neither: the process
   * that wrote it may still be warming it elsewhere, its TTL may have been
   * lowered since, its prefix may be long dead. A cold write there says only
   * that WE fired at a corpse, and must never be reported to the fleet as an
   * upstream storm (2026-08-19: exactly that mistake disarmed 26 healthy
   * sessions).
   *
   * The read clause was added 2026-08-20 after the opposite failure: three idle
   * sessions, revived hours earlier and warmed by keepalive alone, read their
   * caches five times each and then all cold-wrote inside four minutes — a
   * textbook server-side eviction that the fleet was never told about, because
   * "revived" had been treated as unproven for ever, however much evidence the
   * lineage had produced since.
   */
  provenAlive: boolean
  /**
   * Did this lineage's PREVIOUS fire come back as a cold write?
   *
   * It is what separates "we just lost a cache" from "buying is being wasted".
   * Losing one is normal and the answer is to buy: measured 2026-08-20, nine
   * lineages cold-wrote during the day and all nine had their purchase READ
   * back on the very next fire — buying during an eviction paid off every
   * single time. Only a lineage that writes AGAIN, having bought moments
   * earlier, shows a provider that is throwing purchases away.
   */
  lastFireColdWrote: boolean
  /**
   * КОГДА КЭШ ИМЕННО ЭТОЙ ВЕТКИ БЫЛ ЗАПИСАН ИЛИ ПОДТВЕРЖДЁН ЖИВЫМ — абсолютная
   * метка, а не отсчёт.
   *
   * До 11.09.2026 возраст кэша мерили ОДНИМ полем на весь движок
   * (`cacheWrittenAt`), а веток у сессии 5–7, у каждой свой кэш и свой срок.
   * Любой настоящий ход по ЛЮБОЙ ветке молодил общие часы, и ворота
   * `cache_dead_at_fire_gate` открывались для ВСЕХ веток разом — включая те,
   * чей префикс умер час назад. Выстрел по такой ветке ничего не освежает: он
   * ПОКУПАЕТ префикс заново, полной ценой контекста.
   *
   * Замер того дня: 29 покупок за утро, 3 347 852 токена записи, все 29 —
   * первый выстрел по ветке, и по 25 из них купленное больше никто не прочитал.
   *
   * Ставится в двух местах и только в них: настоящий ход, отдавший снимок
   * (кэш записан им), и выстрел, ПРОЧИТАВШИЙ кэш обратно (чтение продлевает
   * жизнь префикса — на этом стоит весь прогрев). Покупка НЕ продлевает
   * ничего: ветка, за которую заплатили, получает метку только если её потом
   * прочитали.
   */
  cacheWrittenAt: number
  /** Provider-reported cache usage, separate from request scheduling. */
  confirmedWarmAt?: number | null
  /**
   * СРОК ЖИЗНИ КЭША ИМЕННО ЭТОЙ ВЕТКИ — из её собственных меток cache_control, а не общий на сессию.
   *
   * Требование фаундера 30.09.2026 голосом: «писать себе отметки времени, когда в последний раз мы
   * её грели, и сколько у нас по каждой ветке с этими маркерами — 5 минут или 1 час… чтобы если
   * перезагрузка была, мы не теряли таймеры… чтобы не промахнуться и не записать случайно кэш,
   * который уже не нужен, и наоборот, случайно не профукать». До того срок был ОДИН на сессию —
   * самый короткий из всех когда-либо виденных меток: одна пятиминутная ветка делала «мёртвыми»
   * через пять минут и все часовые, а ветку со сроком короче шага прогрева никто не успевал греть.
   * null — меток не было, берётся срок движка.
   */
  cacheTtlMs: number | null
}

/** A snapshot primed by notifyRealRequestStart, awaiting its completion. */
interface PendingSnapshot {
  model: string
  /** Тело запроса СТРОКОЙ — см. notifyRealRequestStart. */
  body: string
  headers: Record<string, string>
  role: AgentRole
  /**
   * Два признака, снятые с ДЕРЕВА в момент приёма — там оно ещё в руках у
   * вызывающего и разбирать ничего не надо. Раньше оба вычислялись при
   * завершении из клона; хранить ради них целое дерево — это и была плата,
   * от которой мы уходим.
   */
  hasAnyCacheControl: boolean
  /** Срок жизни кэша ЭТОЙ ветки — самый короткий из её собственных меток (5 мин без ttl, 1 ч при
   *  ttl:'1h'); null — меток нет. См. RegistryEntry.cacheTtlMs. */
  cacheTtlMs: number | null
  debugMeta: Record<string, unknown>
}

/** Observed per-lineage history — feeds the main-agent detector. */
interface LineageStat {
  firstSeenAt: number
  /** Last REAL request for this lineage. Drives the role detector's
   *  `resumedAfterIdle` signal — must NOT be touched by KA fires. */
  lastSeenAt: number
  /** Last time this lineage's cache was WARMED — by a real request OR a KA
   *  fire. This is the PER-LINEAGE idle clock the tick uses to decide when to
   *  fire: it lets the engine see that the main agent's lineage is idle even
   *  while sub-agent lineages are busy (the global `lastActivityAt` could
   *  not — sub-agent traffic masked it). */
  lastWarmedAt: number
  maxToolCount: number
  /** Set once a lineage has gone idle past TTL and then resumed — the
   *  definitionally-correct "this is the main agent" behavioural signal. */
  resumedAfterIdle: boolean
}

/**
 * Classify an error thrown during doFetch into actionable categories.
 *
 *   'network' — transport-level failure (can't reach api.anthropic.com).
 *               Caused by: offline, DNS fail, TCP refused/reset, TLS handshake fail.
 *               Action: TCP probe + retry when network returns.
 *
 *   'server_transient' — Anthropic returned 5xx/429/529/503. Server is up
 *               but overloaded. Action: retryChain with backoff.
 *
 *   'auth' — 401/403. Token rotating (transient) or revoked. Almost always
 *               transient on a KA ping (a fresh getToken() per retry picks up
 *               the rotated token). Action: retryChain with TTL-aware backoff,
 *               same as a 5xx; a genuine revoke exhausts the budget → disarm.
 *
 *   'permanent' — 400, other 4xx. Something wrong with the request itself.
 *               Action: disarm, surface to user.
 */
type ErrorCategory = 'network' | 'server_transient' | 'auth' | 'permanent'

/**
 * Max KA retry attempts for an AUTH (401/403) fault — intentionally shorter than
 * the full transient (5xx/network) retry budget. An OAuth token rotation clears
 * within a few seconds, so a handful of fresh-getToken() retries recovers it; a
 * genuine revoke keeps 401ing and should give up fast (retry_exhausted) rather
 * than burn the whole 13-step budget on doomed pings.
 */
const KA_AUTH_MAX_RETRIES = 5

/**
 * Escalating post-exhaust re-arm slots (founder directive 2026-06-12): when a
 * retry chain exhausts but the cache still has TTL headroom, the registry is
 * KEPT and the next fire attempt is scheduled on this ladder instead of being
 * abandoned (auth) or hammered in a tight probe→fire→exhaust loop (5xx storm).
 * Bounded by the cache TTL — a slot that would land after cacheDiesAt clears
 * the registry instead. The attempt counter resets on any successful fire or
 * real request.
 *
 * Why it exists: 2026-06-12 14:09Z a ~20-min upstream 401 wave exhausted the
 * auth chains of ~7 idle sessions; the old exhaust path cleared each registry
 * (probeOnExhaust=false), so the TCP probe's re-fire gate (registry.size > 0)
 * found nothing to revive — every warm cache (31 min TTL left each) died and
 * the next real turns all hit avoidable:ttl-expiry rewrite-guard blocks.
 */
const REARM_DELAYS_MS: readonly number[] = [30_000, 60_000, 120_000, 240_000, 480_000, 600_000]

/** Endgame cadence (founder directive 2026-06-12): inside the last
 *  REARM_ENDGAME_WINDOW_MS of cache life the escalating ladder is replaced by
 *  DENSE retries — every REARM_ENDGAME_INTERVAL_MS, tightening to every
 *  REARM_FINAL_INTERVAL_MS inside the last REARM_FINAL_WINDOW_MS — so a fault
 *  that clears late still saves the cache. */
const REARM_ENDGAME_WINDOW_MS = 5 * 60_000
const REARM_ENDGAME_INTERVAL_MS = 30_000
const REARM_FINAL_WINDOW_MS = 60_000
const REARM_FINAL_INTERVAL_MS = 5_000
/** Hard floor before cacheDiesAt past which NO re-arm fire may start. This is
 *  an EXTRA buffer on top of safetyMarginMs (already subtracted into
 *  cacheDiesAt): local and server clocks never align perfectly, and a fire
 *  that lands past the true TTL silently COLD-WRITES the whole prefix — the
 *  exact spend the engine exists to prevent. Better to lose the cache than to
 *  gamble a rewrite on clock skew. */
const REARM_SAFE_EDGE_MS = 10_000
/** Minimum schedulable re-arm delay — below this even a squeezed final attempt
 *  cannot meaningfully run; the cache is retired instead. */
const REARM_MIN_DELAY_MS = 1_000

function classifyError(err: unknown): ErrorCategory {
  const e = err as {
    status?: number
    code?: string
    name?: string
    cause?: { code?: string; name?: string; message?: string }
    message?: string
  } | undefined
  if (!e) return 'permanent'

  // HTTP status always wins if present (we saw a real response)
  const status = e.status
  if (status === 401 || status === 403) return 'auth'
  if (status === 429 || status === 503 || status === 529 || (status && status >= 500)) return 'server_transient'
  if (status && status >= 400 && status < 500) return 'permanent'

  // No status → transport-level. Walk the full error chain (the SDK wraps
  // fetch errors in `ClaudeCodeSDKError('Network error', err)`, so the real
  // info lives in .cause). Aggregate every observable field.
  const code = e.code ?? e.cause?.code ?? ''
  const name = e.name ?? e.cause?.name ?? ''
  const msg = (e.message ?? '').toLowerCase()
  const causeMsg = (e.cause?.message ?? '').toLowerCase()
  const allMsg = `${msg} ${causeMsg}`.trim()

  // Aborts due to our own timeoutId firing show up as DOMException AbortError.
  // This is the dominant real-world failure mode — request_timeout (default
  // 10 min in sdk.ts:234) → controller.abort() → fetch rejects with AbortError.
  // Without this branch, classify falls through to 'server_transient' →
  // retryChain → cache_ttl_exhausted (the lying reason that misled diagnosis
  // in the 18:44Z incident).
  if (name === 'AbortError' || name === 'TimeoutError') return 'network'
  if (allMsg.includes('aborted') || allMsg.includes('the operation timed out') ||
      allMsg.includes('request timed out')) return 'network'

  const networkCodes = new Set([
    'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENETUNREACH',
    'ENETDOWN', 'EHOSTUNREACH', 'EHOSTDOWN', 'ENOTFOUND',
    'EAI_AGAIN', 'EPIPE', 'ERR_SOCKET_CONNECTION_TIMEOUT',
    'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_ABORTED',
    'ABORT_ERR', 'ERR_NETWORK',
    'ConnectionRefused', 'FailedToOpenSocket', // Bun-style
  ])
  if (code && networkCodes.has(code)) return 'network'
  // Heuristic on message for Bun/Undici variants. Includes 'network error'
  // because that's exactly what the SDK wraps any fetch failure as.
  if (allMsg.includes('unable to connect') || allMsg.includes('failed to open socket') ||
      allMsg.includes('connection refused') || allMsg.includes('network is unreachable') ||
      allMsg.includes('network error') || allMsg.includes('fetch failed') ||
      allMsg.includes('timeout') || allMsg.includes('dns') ||
      allMsg.includes('socket hang up') || allMsg.includes('terminated')) return 'network'

  // Unknown → treat as transient (safer than permanent — we'd prefer to
  // attempt recovery than disarm on an unrecognized error).
  return 'server_transient'
}

// ============================================================
// Wire-format autoscan: detect cache_control TTL from request body
// ============================================================
//
// Anthropic API encodes per-block cache lifetime via:
//   "cache_control": { "type": "ephemeral" }              ← 5 min default
//   "cache_control": { "type": "ephemeral", "ttl": "5m" } ← 5 min explicit
//   "cache_control": { "type": "ephemeral", "ttl": "1h" } ← 1 hour
//
// Markers may appear inside: body.system[*].cache_control,
// body.messages[*].content[*].cache_control, body.tools[*].cache_control.
//
// Defensive principle: take the MINIMUM TTL observed across all markers.
// Reason: KA must refresh BEFORE the shortest-lived block dies. Longer-lived
// blocks survive incidentally. Choosing max would let short blocks expire and
// force cache_creation rewrite on next real request.

/** All known cache_control TTL string → milliseconds. Extend if Anthropic adds new tiers. */
const TTL_STRING_MS: Readonly<Record<string, number>> = {
  '5m': 5 * 60 * 1000,
  '1h': 60 * 60 * 1000,
}

const EPHEMERAL_DEFAULT_TTL_MS = 5 * 60 * 1000  // anthropic default when no ttl: field

/**
 * Extract one cache_control marker's effective TTL in ms, or null if not a recognized
 * ephemeral marker. Never throws — bad shapes return null.
 */
function ttlFromCacheControl(cc: unknown): number | null {
  if (!cc || typeof cc !== 'object') return null
  const o = cc as { type?: unknown; ttl?: unknown }
  if (o.type !== 'ephemeral') return null
  if (typeof o.ttl === 'string') {
    const mapped = TTL_STRING_MS[o.ttl]
    if (mapped !== undefined) return mapped
    // Unknown ttl string → safest: treat as default 5min, not as "honor unknown".
    return EPHEMERAL_DEFAULT_TTL_MS
  }
  return EPHEMERAL_DEFAULT_TTL_MS
}

/**
 * Scan an Anthropic request body for ALL cache_control markers and return
 * shape info needed for KA decisions:
 *   - `minTtlMs`: shortest observed marker TTL, or null if no markers found.
 *     A non-null value is the conservative TTL the engine should use.
 *   - `hasAnyCacheControl`: true if at least one valid ephemeral marker was found.
 *     Used by Layer 3 ("no cache_control → don't fire KA, nothing to keep alive").
 *
 * Never throws on malformed body. Unknown fields silently skipped.
 *
 * @public for testing; used by KeepaliveEngine.notifyRealRequestStart.
 */
/**
 * Drop anything that authenticates from a header set about to be written down.
 *
 * A keepalive snapshot needs the SHAPE of the request, never the credential:
 * every fire rebuilds Authorization from getToken(). Named and exported so the
 * rule is testable on its own rather than buried in a serializer.
 */
export function stripCredentials(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers ?? {})) {
    const lower = k.toLowerCase()
    if (lower === 'authorization' || lower === 'x-api-key' || lower === 'cookie') continue
    out[k] = v
  }
  return out
}

export function detectCacheTtlFromBody(body: unknown): { minTtlMs: number | null; hasAnyCacheControl: boolean } {
  if (!body || typeof body !== 'object') return { minTtlMs: null, hasAnyCacheControl: false }
  const observed: number[] = []
  const collect = (cc: unknown) => {
    const t = ttlFromCacheControl(cc)
    if (t !== null) observed.push(t)
  }

  const b = body as Record<string, unknown>

  // system can be a string (no cache_control) or array of blocks
  const sys = b.system
  if (Array.isArray(sys)) {
    for (const block of sys) {
      if (block && typeof block === 'object') collect((block as Record<string, unknown>).cache_control)
    }
  }

  // messages[].content[].cache_control — content can be string or array of blocks
  const msgs = b.messages
  if (Array.isArray(msgs)) {
    for (const m of msgs) {
      if (!m || typeof m !== 'object') continue
      const content = (m as Record<string, unknown>).content
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block && typeof block === 'object') collect((block as Record<string, unknown>).cache_control)
        }
      }
    }
  }

  // tools[].cache_control
  const tools = b.tools
  if (Array.isArray(tools)) {
    for (const t of tools) {
      if (t && typeof t === 'object') collect((t as Record<string, unknown>).cache_control)
    }
  }

  if (observed.length === 0) return { minTtlMs: null, hasAnyCacheControl: false }
  return { minTtlMs: Math.min(...observed), hasAnyCacheControl: true }
}

/**
 * Upgrade every EXISTING ephemeral cache_control marker on an Anthropic
 * request body to `ttl: '1h'`. The inverse of detectCacheTtlFromBody: that
 * OBSERVES the wire cache TTL, this CONTROLS it.
 *
 * Native Claude Code marks its cacheable prefix (system / last tool / last
 * message) with `cache_control: { type: 'ephemeral' }` — a 5-minute
 * Anthropic-side TTL. A coding turn routinely runs longer than 5 minutes,
 * so that prefix dies mid-turn and the next turn must re-create the whole
 * ~140K-token cache (cache_creation ≈ 111× a cache_read). Lifting the
 * markers to `ttl: '1h'` lets the (immutable) system+tools+history prefix
 * outlive any realistic turn; keepalive reads then hold it warm for an hour.
 *
 * Only EXISTING markers are upgraded — a marker is never ADDED where the
 * client placed none (adding one would move a cache breakpoint and fork the
 * lineage). Markers already at `ttl: '1h'`, and non-ephemeral cache_control,
 * are left untouched. Sibling fields (e.g. `scope`) are preserved. Mutates
 * `body` in place. Never throws on a malformed body.
 *
 * Anthropic honors `ttl: '1h'` only with the `prompt-caching-scope-2026-01-05`
 * beta on the request — the caller gates on that header's presence.
 *
 * @returns count of markers upgraded.
 */
export function upgradeCacheControlTtl(body: unknown): { upgraded: number } {
  if (!body || typeof body !== 'object') return { upgraded: 0 }
  let upgraded = 0
  const lift = (holder: Record<string, unknown>) => {
    // NEVER touch thinking/redacted_thinking blocks: Anthropic rejects ANY
    // modification of thinking blocks in the latest assistant message (400
    // "thinking blocks ... cannot be modified"). A client may carry a
    // cache_control marker on a thinking block; bumping its ttl = modification.
    const t = (holder as { type?: unknown }).type
    if (t === 'thinking' || t === 'redacted_thinking') return
    const cc = holder.cache_control
    if (!cc || typeof cc !== 'object') return
    const o = cc as { type?: unknown; ttl?: unknown }
    if (o.type !== 'ephemeral') return
    if (o.ttl === '1h') return
    o.ttl = '1h'
    upgraded++
  }
  const b = body as Record<string, unknown>

  // system can be a string (no cache_control) or an array of blocks
  const sys = b.system
  if (Array.isArray(sys)) {
    for (const block of sys) {
      if (block && typeof block === 'object') lift(block as Record<string, unknown>)
    }
  }

  // messages[].content[].cache_control — content can be string or block array
  const msgs = b.messages
  if (Array.isArray(msgs)) {
    for (const m of msgs) {
      if (!m || typeof m !== 'object') continue
      const content = (m as Record<string, unknown>).content
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block && typeof block === 'object') lift(block as Record<string, unknown>)
        }
      }
    }
  }

  // tools[].cache_control
  const tools = b.tools
  if (Array.isArray(tools)) {
    for (const t of tools) {
      if (t && typeof t === 'object') lift(t as Record<string, unknown>)
    }
  }

  return { upgraded }
}

// ============================================================
// KeepaliveEngine
// ============================================================

export class KeepaliveEngine {
  // ── Cache + KA parameters — read from SSOT (~/.claude/keepalive.json) ──
  //
  // Defaults to legacy 5m TTL for backward compatibility. To enable 1h cache,
  // write { "cacheTtlSec": 3600, "intervalSec": 1800, ... } to keepalive.json.
  // See: src/keepalive-config.ts for full schema and recommended values.
  //
  // Resolved values are cached per-instance at construction time and
  // **selectively** refreshed in tick() when keepalive.json mtime changes.
  // Specifically `cacheTtlMs`, `safetyMarginMs`, `intervalMs`,
  // `idleTimeoutMs`, `minTokens` are live-reloadable. Other params are
  // fixed at construction.
  //
  // Bug fixed 2026-04-30: `cacheTtlMs` was previously `readonly` and only
  // set in constructor. Long-lived pids that started with the legacy
  // 5-minute default never saw the SSOT update to 1h, causing
  // `cache_expired_during_sleep` disarms every 5 minutes despite the
  // file being correct. Removed `readonly` and added live-reload below.
  private cacheTtlMs: number
  /**
   * When the consumer passes `config.cacheTtlMs` to the constructor, we LOCK
   * the TTL to that value and stop honoring SSOT live-reload AND wire-autoscan
   * for it. This is the "admin pinned" escape hatch — explicit caller wins.
   * See KeepaliveConfig.cacheTtlMs (types.ts) for full rationale.
   */
  private readonly cacheTtlOverridden: boolean
  /** Срок, заданный потребителем при создании (не сниженный подсмотренными метками) — по нему
   *  режется общий шаг прогрева; null — не задан. */
  private readonly pinnedTtlMs: number | null
  /**
   * Set to true when wire-autoscan (detectCacheTtlFromBody, called in
   * notifyRealRequestStart) observes a `cache_control` marker shorter than
   * the current cacheTtlMs and locks the engine down to that shorter value.
   *
   * Monotonic-down only: subsequent observations may reduce TTL further but
   * NEVER raise it (defensive — if we ever saw a 5min block, assume server
   * still has 5min blocks alive until session ends; over-fire is fine, under-
   * fire wastes tokens). Also blocks SSOT live-reload from raising TTL.
   */
  private cacheTtlObservedLocked: boolean = false
  private safetyMarginMs: number
  private readonly retryDelaysMs: readonly number[]
  private readonly healthProbeIntervalsMs: readonly number[]
  private readonly healthProbeTimeoutMs: number

  // Snapshot TTL — set via CLAUDE_SDK_SNAPSHOT_TTL_MIN env var. Default: 1440 (24h).
  private static readonly SNAPSHOT_TTL_MS = (parseInt(process.env.CLAUDE_SDK_SNAPSHOT_TTL_MIN ?? '1440', 10) || 1440) * 60 * 1000

  // Full body dump for debugging. Set CLAUDE_SDK_DUMP_BODY=1 to enable.
  private static readonly DUMP_BODY = process.env.CLAUDE_SDK_DUMP_BODY === '1'

  // ── Config ──────────────────────────────────────────────────
  private config: Required<Pick<KeepaliveConfig, 'enabled' | 'intervalMs' | 'idleTimeoutMs' | 'minTokens' | 'maxFiresPerTick' | 'rewriteWarnIdleMs' | 'rewriteWarnTokens' | 'rewriteBlockIdleMs' | 'rewriteBlockEnabled'>> & {
    onHeartbeat?: (stats: KeepaliveStats) => void
    onTick?: (tick: KeepaliveTick) => void
    /** `detail` carries the numbers the decision rested on — see the private
     *  `onDisarmed` helper for why they belong on the event and not only in a
     *  debug file that rotates away in two days. */
    onDisarmed?: (info: {
      reason: string; at: number; errStatus?: number | null; errMessage?: string | null
      detail?: Record<string, number>
    }) => void
    /** A fleet-wide hold began: fires are suspended but the snapshot is KEPT
     *  and a timer will resume them. Distinct from onDisarmed on purpose — a
     *  hold that reported itself as a disarm would read as lost warmth, and a
     *  hold that reported nothing at all would read as a healthy engine. */
    onHeld?: (info: { reason: string; at: number; holdMs: number; regSize: number }) => void
    /** A fire kept the shared head of its prefix and paid for the tail again —
     *  invisible to the eviction test, and 57% of the spend it exists to catch. */
    onPartialRewrite?: (info: { lineageKey: string; role?: AgentRole; cacheRead: number; cacheWrite: number; msSinceLastRealRequest: number; at: number; /** Тело, которое прогрев отправил (снимок реестра) — чтобы потом можно было ответить «наша сторона или Anthropic». */ sentBody?: string; /** Сколько токенов контекста снимок считал (inputTokens реестра). */ snapshotTokens?: number }) => void
    /** Прогрев по этой сессии НЕ вооружился — и вот почему.
     *
     *  🔴 ПРОСЬБА ФАУНДЕРА 04.09.2026: «если вдруг мы по какой-то причине не
     *  смогли что-то опознать — надо логировать вообще все случаи, чтобы сразу
     *  было понятно, что пошло не так». До этого молчание было полным: сессия
     *  просто не грелась, и снаружи это неотличимо от исправной работы, а цена
     *  ошибки — полная перепокупка разговора на следующем ходу.
     *
     *  Зовётся ОДИН РАЗ на сессию для каждой причины: у мелких служебных сессий
     *  ходов бывают сотни, и запись на каждый превратила бы журнал в шум. */
    onNotArmed?: (info: { reason: string; detail: string; lineageKey: string | null; at: number }) => void
    onRewriteWarning?: (info: { idleMs: number; estimatedTokens: number; blocked: boolean; model: string }) => void
    /**
     * A keepalive fire BEGAN / FAILED.
     *
     * 🔴 Until 2026-08-19 only a SUCCESSFUL fire was ever announced
     * (`onHeartbeat` → KA_FIRE_COMPLETE). A fire that failed was handled in
     * full — classified, retried, quota-paused, disarmed — and left NOTHING in
     * the event stream, so from outside it was indistinguishable from a fire
     * that never happened. Measured that day: 363 KA_FIRE_COMPLETE in the log
     * and not one record of an attempt that did not complete.
     *
     * That hole is not academic. The open dispute about what the 529 storms
     * ARE turns on exactly this: whether the traffic at a quota reset is the
     * fleet's keepalive or the fleet resuming. Counting only successful fires
     * answers "keepalive was quiet" even in the world where every fire was
     * failing — the same failures-only blindness that made the request_id
     * question unanswerable (fixed the same day in the real-request path).
     */
    onFireStart?: (info: { lineageKey: string; idleMs: number; at: number; role?: AgentRole }) => void
    onFireError?: (info: {
      lineageKey: string
      idleMs: number
      status: number | null
      category: string
      message: string
      durationMs: number
    }) => void
    onNetworkStateChange?: (info: { from: string; to: string; at: number }) => void
    onTtlScan?: (info: { minTtlMs: number | null; previousTtlMs: number | null; hasAnyCacheControl: boolean; at: number }) => void
    onRegistryChange?: () => void
  }

  /** Last observed wire cache_control min-TTL (ms). null = none seen yet / no markers. */
  private lastObservedTtlMs: number | null = null
  /** True once the first TTL scan has run — distinguishes "never seen" from "seen null". */
  private ttlEverObserved = false

  // ── Injected deps ──────────────────────────────────────────
  private readonly getToken: () => Promise<string>
  private readonly onAuthError?: (failedAccessToken: string) => Promise<void>
  private readonly doFetch: KeepaliveEngineOptions['doFetch']
  private readonly getRateLimitInfo: () => RateLimitInfo
  private readonly isOwnerAlive: () => boolean
  private readonly isWarmSuppressed: () => boolean
  private warmOffLogged = false
  /** Shared cross-engine eviction breaker (null in single-session SDK use). */
  private readonly evictionBreaker: EvictionCircuitBreaker | null

  // ── State ──────────────────────────────────────────────────
  // Largest observed cache size per model (used for rewrite cost estimation)
  private lastKnownCacheTokensByModel = new Map<string, number>()

  // Layer 2: network health probe state
  private networkState: 'healthy' | 'degraded' = 'healthy'
  private healthProbeTimer: ReturnType<typeof setTimeout> | null = null
  private healthProbeAttempt = 0

  // KA registry — one entry per cache LINEAGE (hash of system⊕tools), not per
  // model. main agent + sub-agents share a model (claude-opus-4-7) but have
  // distinct lineages; keying by lineage stops a heavy sub-agent from clobbering
  // the main agent's slot (the model-keyed `heaviest-wins` failure). Only
  // main/unknown-role lineages are registered — sub-agents self-warm via their
  // own continuous traffic and an idle sub-agent is finished, not parked.
  // hasCacheControl: Layer 3 — when false, a fire refreshes nothing; skip it.
  private registry = new Map<string, RegistryEntry>()

  // Last-known committed snapshot per lineage — retained even after clearRegistry
  // so the engine can SELF-HEAL: re-prime a live idle session whose snapshot was
  // dropped (reload / restart-no-revive) instead of waiting for a real request
  // that may never come (a main agent idle while sub-agents work other lineages).
  private lastSnapshots = new Map<string, RegistryEntry>()
  // Only re-prime after a re-primeable clear (reload). Terminal clears
  // (owner_dead, cache_expired, eviction, auth/permanent error) set this false
  // so a dead/evicted session is never resurrected into a cold-rewrite loop.
  private selfHealEligible = false

  // Pending snapshots — keyed by lineageKey so concurrent requests of DIFFERENT
  // lineages (main + sub-agent in flight together) cannot clobber each other.
  // The single-slot version silently dropped registrations under sub-agent
  // fan-out, which left the KA unable to re-arm after a disarm.
  private pendingSnapshots = new Map<string, PendingSnapshot>()

  // Per-lineage observed history — feeds classifyRole's hints.
  private lineageStats = new Map<string, LineageStat>()

  // Lineages whose cache was last written under a DIFFERENT org than the one
  // now billing real requests. While pending, the KA fire replays the snapshot's
  // OWN (old-org) Authorization to keep the OLD org's cache warm until the user
  // decides (sends the override marker → re-registers under the new org) or the
  // old token expires (401 → auth-disarm). Set by ProxyClient on an org-switch
  // block; cleared on re-registration (notifyRealRequestComplete) and clearRegistry.
  private orgSwitchPending = new Set<string>()
  /** Test accessor. */
  get _orgSwitchPending(): Set<string> { return this.orgSwitchPending }

  // Legacy fallback: notifyRealRequestComplete(usage) called WITHOUT a
  // lineageKey (SDK direct use / tests — all sequential) commits the most
  // recently primed lineage. Concurrency-safe callers pass the key explicitly.
  private _legacyPendingLineage = ''

  // Timestamps
  private lastActivityAt = 0
  private lastRealActivityAt = 0
  private cacheWrittenAt = 0

  // Post-exhaust escalating re-arm state (see REARM_DELAYS_MS). The hold
  // window gates interval ticks AND probe re-fires, so a persistent fault can
  // never hammer upstream in a tight fire→exhaust loop; the rearm timer is the
  // scheduled attempt that ends the hold. Instance fields (not the module
  // consts) so tests can shrink the ladder / cadence windows.
  private rearmDelaysMs: readonly number[] = REARM_DELAYS_MS
  private rearmEndgameWindowMs = REARM_ENDGAME_WINDOW_MS
  private rearmEndgameIntervalMs = REARM_ENDGAME_INTERVAL_MS
  private rearmFinalWindowMs = REARM_FINAL_WINDOW_MS
  private rearmFinalIntervalMs = REARM_FINAL_INTERVAL_MS
  private rearmSafeEdgeMs = REARM_SAFE_EDGE_MS
  private rearmAttempt = 0
  private rearmHoldUntil = 0
  private rearmTimer: ReturnType<typeof setTimeout> | null = null

  // Last upstream error seen by a KA fire / retry attempt — surfaced in the
  // exhaust diag and the onDisarmed payload so a disarm names its actual
  // error instead of leaving the class to be inferred from retry-budget
  // arithmetic (the 2026-06-12 post-mortem had to prove "401" via budget=5).
  private lastKaError: { status: number | null; message: string; at: number } | null = null

  // Timers & abort
  private timer: ReturnType<typeof setInterval> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private abortController: AbortController | null = null
  private inFlight = false
  /** Lineage of the KA fire currently in flight — so a real request of a
   *  DIFFERENT lineage does not abort it (master-warm-while-sub-agents-run). */
  private inFlightLineageKey: string | null = null
  // -1 = uninitialized (will be seeded on first fire-eligible tick).
  // 0 = explicit "no jitter" (honored — used by tests to make timing deterministic).
  // >0 = current jitter offset added to fire threshold to spread multi-session bursts.
  private jitterMs = -1
  /** О какой причине «не вооружились» уже сказали — чтобы не повторяться на
   *  каждом ходу: у служебных сессий их сотни. */
  private readonly notArmedSaid = new Set<string>()

  // Quota-pause state (set when 429 arrives with resetAt header; engine
  // suspends fires until resetAt because retrying before quota window
  // resets would consume cache TTL + tokens for no benefit).
  // Wake triggers: scheduled timer (resetAt + jitter) OR notifyRealRequestStart
  // (consumer-side request implies upstream is usable from their side).
  private quotaPauseTimer: ReturnType<typeof setTimeout> | null = null
  private quotaPauseUntil: number | null = null

  // Eviction-hold state (set when the SHARED fleet breaker is tripped by a
  // sibling's genuine server-side eviction). Same shape as the quota pause and
  // for the same reason: the condition clears on its own, so the snapshot is
  // kept and a timer brings the engine back. Wake triggers: scheduled timer
  // (cooldown + jitter) OR notifyRealRequestStart.
  private evictionHoldTimer: ReturnType<typeof setTimeout> | null = null
  private evictionHoldUntil: number | null = null

  // Debug counter
  private snapshotCallCount = 0

  /** The bearer token used by the most recent fire — fed to onAuthError on 401. */
  private lastFireToken: string | null = null

  constructor(opts: KeepaliveEngineOptions) {
    this.getToken = opts.getToken
    this.onAuthError = opts.onAuthError
    this.doFetch = opts.doFetch
    this.getRateLimitInfo = opts.getRateLimitInfo
    // Default: always-alive (preserve existing behavior when caller omits).
    this.isOwnerAlive = opts.isOwnerAlive ?? (() => true)
    this.isWarmSuppressed = opts.isWarmSuppressed ?? (() => false)
    this.evictionBreaker = opts.evictionBreaker ?? null

    const ka = opts.config ?? {}

    // SSOT: read cache+KA parameters from ~/.claude/keepalive.json (with safe defaults).
    const ssot = loadKeepaliveConfig()
    // Per-consumer override: if caller provides cacheTtlMs (e.g. proxy adapter
    // pins 5min for native CC), use it and lock — SSOT live-reload won't touch it.
    // Otherwise honor SSOT (opencode-style consumers get 1h cache as configured).
    if (typeof ka.cacheTtlMs === 'number' && Number.isFinite(ka.cacheTtlMs) && ka.cacheTtlMs > 0) {
      this.cacheTtlMs = ka.cacheTtlMs
      this.cacheTtlOverridden = true
      this.pinnedTtlMs = ka.cacheTtlMs
    } else {
      this.cacheTtlMs = ssot.cacheTtlMs
      this.cacheTtlOverridden = false
      this.pinnedTtlMs = null
    }
    this.safetyMarginMs = ssot.safetyMarginMs
    this.retryDelaysMs = ssot.retryDelaysMs
    this.healthProbeIntervalsMs = ssot.healthProbeIntervalsMs
    this.healthProbeTimeoutMs = ssot.healthProbeTimeoutMs

    // Layer 4: Clamp interval to safe bounds derived from EFFECTIVE cache TTL.
    // When cacheTtlMs was overridden, ssot.intervalClampMax (derived from
    // SSOT.cacheTtlMs) is wrong — recompute against this.cacheTtlMs so that
    // intervalMs never exceeds our actual cache lifetime.
    const effectiveClampMin = ssot.intervalClampMin
    const effectiveClampMax = this.cacheTtlOverridden
      ? Math.max(effectiveClampMin + 1, this.cacheTtlMs - this.safetyMarginMs - 60_000)
      : ssot.intervalClampMax
    // When override is active and SSOT's default interval is sized for a longer
    // TTL (e.g. 1800s for 1h), fall back to half the override TTL.
    const effectiveDefaultInterval = this.cacheTtlOverridden
      ? pinnedTtlIntervalMs(this.cacheTtlMs, ssot.intervalFraction, ssot.intervalMs, effectiveClampMin)
      : ssot.intervalMs
    let intervalMs = ka.intervalMs ?? effectiveDefaultInterval
    if (intervalMs < effectiveClampMin) {
      console.error(`[claude-sdk] keepalive intervalMs=${intervalMs} below safe min (${effectiveClampMin}); clamped`)
      intervalMs = effectiveClampMin
    }
    if (intervalMs > effectiveClampMax) {
      console.error(`[claude-sdk] keepalive intervalMs=${intervalMs} above safe max (${effectiveClampMax}, cacheTTL ${this.cacheTtlMs}ms - margin ${this.safetyMarginMs}ms - 60s${this.cacheTtlOverridden ? ', override active' : ''}); clamped`)
      intervalMs = effectiveClampMax
    }

    this.config = {
      enabled: ka.enabled ?? ssot.enabled,
      intervalMs,
      idleTimeoutMs: ka.idleTimeoutMs ?? ssot.idleTimeoutMs,
      minTokens: ka.minTokens ?? ssot.minTokens,
      maxFiresPerTick: ka.maxFiresPerTick ?? ssot.maxFiresPerTick,
      rewriteWarnIdleMs: ka.rewriteWarnIdleMs ?? ssot.rewriteWarnIdleMs,
      rewriteWarnTokens: ka.rewriteWarnTokens ?? ssot.rewriteWarnTokens,
      rewriteBlockIdleMs: ka.rewriteBlockIdleMs ?? Infinity,
      rewriteBlockEnabled: ka.rewriteBlockEnabled ?? ssot.rewriteBlockEnabled,
      onHeartbeat: ka.onHeartbeat,
      onFireStart: ka.onFireStart,
      onFireError: ka.onFireError,
      onTick: ka.onTick,
      onDisarmed: ka.onDisarmed,
      onHeld: ka.onHeld,
      onPartialRewrite: ka.onPartialRewrite,
      onNotArmed: ka.onNotArmed,
      onRewriteWarning: ka.onRewriteWarning,
      onNetworkStateChange: ka.onNetworkStateChange,
      onTtlScan: ka.onTtlScan,
      onRegistryChange: ka.onRegistryChange,
    }
  }

  // ────────────────────────────────────────────────────────────
  // Public API
  // ────────────────────────────────────────────────────────────

  /**
   * Call at the top of every real request. Primes the pending snapshot slot
   * with the body/headers about to be sent, and aborts any in-flight KA.
   */
  notifyRealRequestStart(model: string, body: Record<string, unknown>, headers: Record<string, string>): string {
    // If engine is paused on 429, a real user request implies upstream is
    // reachable from the consumer's perspective — wake immediately. If their
    // request also gets 429'd we'll re-enter pause on the next KA attempt.
    this.wakeFromQuotaPause()

    // Same for an eviction hold: a real request hands us a current snapshot and
    // proves this session is live, so there is nothing left to wait for.
    this.wakeFromEvictionHold()

    // ── Lineage identity + per-lineage history ──────────────────────
    // Pure, never-throws. The lineageKey identifies a distinct cache prefix
    // regardless of whether the consumer runs sub-agents as threads (Claude
    // Code) or processes (opencode).
    const key = lineageKey(body)
    const now = Date.now()
    const toolCount = Array.isArray(body.tools) ? body.tools.length : 0
    const stat = this.lineageStats.get(key)
    if (!stat) {
      this.lineageStats.set(key, {
        firstSeenAt: now, lastSeenAt: now, lastWarmedAt: now,
        maxToolCount: toolCount, resumedAfterIdle: false,
      })
    } else {
      // Resumed-after-idle: this lineage went quiet past the cache TTL and is
      // back — the definitionally-correct proof that it is the MAIN agent
      // (sub-agents never resume; they burst once and vanish).
      if (now - stat.lastSeenAt > this.cacheTtlMs) stat.resumedAfterIdle = true
      stat.lastSeenAt = now
      stat.lastWarmedAt = now            // a real request warms this lineage
      if (toolCount > stat.maxToolCount) stat.maxToolCount = toolCount
    }

    // ── Role classification (layered, advisory, never throws) ───────
    const maxToolsSeen = Math.max(
      0, ...Array.from(this.lineageStats.values()).map((s) => s.maxToolCount),
    )
    const oldestSeen = Math.min(
      now, ...Array.from(this.lineageStats.values()).map((s) => s.firstSeenAt),
    )
    const hints: RoleHints = {
      resumedAfterIdle: this.lineageStats.get(key)?.resumedAfterIdle,
      oldestInGroup: (this.lineageStats.get(key)?.firstSeenAt ?? now) <= oldestSeen,
      richestToolsInGroup: toolCount >= maxToolsSeen && toolCount > 0,
    }
    // roleDetector weights/thresholds come from the SSOT (keepalive.json),
    // mtime-cached + hot-reloaded — tunable on the fly, never hardcoded.
    const role = classifyRole(body, headers, hints, loadKeepaliveConfig().roleDetector).role

    // Snapshot for keepalive registry — keyed by lineage so a concurrent
    // sub-agent request cannot clobber the main agent's pending slot.
    // 🔴 СНИМОК ХРАНИТСЯ СТРОКОЙ, А НЕ ДЕРЕВОМ — НЕИЗМЕНЯЕМОСТЬ ПО УСТРОЙСТВУ,
    // А НЕ ПО КОПИРОВАНИЮ (замер 29.08.2026).
    //
    // Здесь стоял глубокий клон `JSON.parse(JSON.stringify(body))`, и он был
    // нужен ровно затем, чтобы снимок не поехал следом за телом, которое
    // вызывающий может изменить. Цена: на настоящем теле 3.4 МБ клон стоит
    // 8.4 мс и всплеск в 3.7 МБ на КАЖДОМ реальном запросе, а разобранное
    // дерево потом ещё и ДЕРЖИТСЯ в памяти — по 3.7 МБ на родословную.
    //
    // Строка неизменяема сама по себе: защищать её копированием не от чего.
    // Разбор нужен только там, где снимок отправляют (там всё равно менялся
    // max_tokens, то есть клон делался и без нас), и это раз в полчаса на
    // родословную вместо каждого хода.
    //
    // Повод: у соседа из tixi-cold экземпляр убило ядро за память при потолке
    // в гигабайт; их профиль — единицы сессий с огромными телами, то есть
    // ровно тот случай, где эта работа стоила больше всего.
    const ownScan = detectCacheTtlFromBody(body)
    this.pendingSnapshots.set(key, {
      model,
      body: JSON.stringify(body),
      headers: { ...headers },
      role,
      hasAnyCacheControl: ownScan.hasAnyCacheControl,
      cacheTtlMs: ownScan.minTtlMs,
      debugMeta: this.buildSnapshotMeta(model, body),
    })
    this._legacyPendingLineage = key

    // ── Observability: scan EVERY real request for wire cache_control TTL ──
    // Runs unconditionally (even when TTL is pinned via constructor override),
    // so operators always see the actual wire TTL and any change. Decoupled
    // from the downlock decision below, which stays gated on !cacheTtlOverridden.
    let scannedMinTtlMs: number | null = null
    try {
      const scan = detectCacheTtlFromBody(body)
      scannedMinTtlMs = scan.minTtlMs
      // Observability tracks ONLY requests that actually carry cache_control.
      // Lightweight requests (count_tokens, title-gen, quota checks) ship no
      // cache_control at all — that is NOT a signal that the session's cache
      // TTL policy dropped to "none". Treating a no-cache_control request as a
      // TTL observation caused misleading "5m → none → 5m" flapping in the
      // CACHE_TTL_CHANGED event. A no-cache_control request is a NON-observation:
      // skip it entirely and hold the strictest TTL already observed. This keeps
      // the event aligned with the keepalive decision below, which likewise
      // ignores null observations (monotonic downlock).
      if (scan.hasAnyCacheControl) {
        const changed = !this.ttlEverObserved || scan.minTtlMs !== this.lastObservedTtlMs
        if (changed) {
          const previousTtlMs = this.ttlEverObserved ? this.lastObservedTtlMs : null
          try {
            this.config.onTtlScan?.({
              minTtlMs: scan.minTtlMs,
              previousTtlMs,
              hasAnyCacheControl: scan.hasAnyCacheControl,
              at: Date.now(),
            })
          } catch { /* observer best-effort */ }
          try {
            appendFileSync(debugLogPath(),
              `[${new Date().toISOString()}] KA_TTL_SCAN pid=${process.pid} ${RUNTIME_IDENTITY} minMs=${scan.minTtlMs} prevMs=${previousTtlMs} hasCC=${scan.hasAnyCacheControl} minMin=${scan.minTtlMs === null ? 'na' : Math.round(scan.minTtlMs / 60000)} source=request_scan\n`)
          } catch { /* logging best-effort */ }
        }
        this.lastObservedTtlMs = scan.minTtlMs
        this.ttlEverObserved = true
      }
    } catch { /* scan failure → keep prior observation state, defensive */ }

    // ── Layer 1+2: wire-format TTL autoscan + monotonic lock-down ──
    // Lowering applies EVEN WHEN the consumer pinned a TTL at construction.
    //
    // A pin says "this consumer's cache lives N" — a useful override while the
    // wire agrees. It must never be allowed to claim a LONGER life than the
    // wire proves, because the wire is the ground truth: if the request carries
    // 5-minute markers, the cache dies in 5 minutes no matter what we pinned,
    // and a 30-minute cadence then buys the whole prefix again on every single
    // fire. Asked for by the founder 2026-08-20 in exactly those words — "what
    // if the session switches its marker to 5 minutes and we keep waiting an
    // hour". Measured the same day: every one of 260 wire observations said an
    // hour and no session ever changed, so this is a guard, not a live wound.
    //
    // The cost of being wrong in each direction is what settles it: firing too
    // often on a still-warm cache costs a handful of cheap READS, while firing
    // too late costs a full cold WRITE of the whole prefix every time. Roughly
    // a hundred to one, in favour of the shorter cadence.
    //
    // RAISING is still refused (the inner comparison only ever lowers): once a
    // short-TTL block has been seen it may still be alive upstream, so we keep
    // the faster cadence until the engine is rebuilt. Reuses the scan above.
    {
      try {
        const minTtlMs = scannedMinTtlMs
        if (minTtlMs !== null && minTtlMs < this.cacheTtlMs) {
          const oldTtl = this.cacheTtlMs
          this.cacheTtlMs = minTtlMs
          this.cacheTtlObservedLocked = true
          // Visible audit — operator can see exactly when wire-observed TTL
          // overrode SSOT (e.g. proxy intercepts native CC traffic, sees
          // 5min markers, locks down from 1h SSOT default).
          try {
            appendFileSync(debugLogPath(),
              `[${new Date().toISOString()}] KA_TTL_OBSERVED_DOWNLOCK pid=${process.pid} ${RUNTIME_IDENTITY} oldMs=${oldTtl} newMs=${minTtlMs} oldMin=${Math.round(oldTtl / 60000)} newMin=${Math.round(minTtlMs / 60000)} source=request_scan\n`)
          } catch { /* logging best-effort */ }
        }
      } catch { /* scan failure → keep current TTL, defensive default */ }
    }

    // Abort the in-flight KA fire ONLY if it is for THIS SAME lineage — a
    // real request of the same lineage makes its KA redundant. A real request
    // for a DIFFERENT lineage (e.g. a sub-agent firing while the main agent's
    // KA is in flight) must NOT interrupt it: that is the whole point of
    // keeping the delegating master agent warm independently of sub-agents.
    if (this.inFlight && this.inFlightLineageKey === key) {
      this.abortController?.abort()
      this.inFlight = false
      this.inFlightLineageKey = null
    }

    // Return the lineageKey so the consumer can hand it back to
    // notifyRealRequestComplete — the concurrency-safe completion path.
    return key
  }

  /** Сказать ОДИН раз, почему прогрев не вооружился. Второй такой же случай по
   *  этой же сессии молчит: смысл записи — объяснить, а не считать. */
  private sayNotArmed(reason: string, detail: string, lineageKey: string | null): void {
    if (this.notArmedSaid.has(reason)) return
    this.notArmedSaid.add(reason)
    try { this.config.onNotArmed?.({ reason, detail, lineageKey, at: Date.now() }) } catch { /* наблюдатель не роняет путь */ }
  }

  /**
   * Call after a real request completes successfully. Registers the pending
   * snapshot for KA — but ONLY for the main agent's lineage. Sub-agent and aux
   * lineages are never registered (sub-agents self-warm via their own traffic;
   * aux calls carry no reusable context).
   *
   * `lineageKey` should be the value returned by the matching
   * notifyRealRequestStart — required for concurrency-safety under sub-agent
   * fan-out. When omitted, falls back to the most recently primed lineage
   * (safe only for sequential callers: SDK direct use, tests).
   */
  notifyRealRequestComplete(usage: TokenUsage, lineageKeyArg?: string): void {
    const now = Date.now()
    this.lastActivityAt = now
    this.lastRealActivityAt = now  // only REAL requests set this
    this.cacheWrittenAt = now      // cache is fresh right now
    // A real request ends any post-exhaust back-off episode: fresh snapshot,
    // fresh creds — resume normal cadence immediately.
    this.resetRearmState()

    // Layer 2: real stream succeeded → network is definitively healthy.
    if (this.healthProbeTimer || this.networkState !== 'healthy') {
      this.stopHealthProbe()
      if (this.networkState !== 'healthy') {
        const prev = this.networkState
        this.networkState = 'healthy'
        try { this.config.onNetworkStateChange?.({ from: prev, to: 'healthy', at: now }) } catch {}
      }
    }

    if (!this.config.enabled) return

    // Commit the pending snapshot for this lineage. Keyed by lineageKey so a
    // concurrent sub-agent completion cannot consume the main agent's slot.
    const key = lineageKeyArg ?? this._legacyPendingLineage
    // org-switch-pending is NOT cleared here. In the per-session pin model a
    // real request can COMPLETE while the session is still HOLDING its old org
    // (held traffic runs on the old token), so a completion must not end the
    // warm-old window. The pin owner (ProxyClient.handleRequest) sets/clears the
    // flag every request from the hold state (mark while held, clear on rebind /
    // same-org), which is the single source of truth.
    const pending = key ? this.pendingSnapshots.get(key) : undefined
    if (pending) {
      const { model, body, headers, role, hasAnyCacheControl, cacheTtlMs: ownTtlMs, debugMeta } = pending
      const totalTokens = (usage.inputTokens ?? 0) + (usage.cacheReadInputTokens ?? 0) + (usage.cacheCreationInputTokens ?? 0)
      // Layer 3 input: does the snapshot carry any cache_control markers? If
      // not, a KA fire refreshes nothing on Anthropic's side — skipped in tick().
      // hasAnyCacheControl снят при приёме с живого дерева — см. PendingSnapshot.

      // Register for KA — ALL roles, including sub-agents. Design evolution
      // (2026-06-13): the prior "an idle sub-agent is finished, not parked"
      // assumption is false for an orchestration layer that RE-DELEGATES
      // (resumes) workers — a delegated worker that goes idle may be re-tasked,
      // so its cache must stay warm while its owning process lives, else the
      // resume pays a full cold rewrite (the 48254e2e/2008a618e269 421k
      // ttl-expiry block). The registry is keyed by lineage, so a sub-agent
      // registering CANNOT clobber the main agent's slot (different key) — the
      // old "don't register sub" protection is obsolete now that single-slot is
      // gone. Liveness is the qualitative gate: a truly-ephemeral sub whose
      // owning process exits is dropped by the owner_dead path; a resumable
      // worker whose process lives stays warm. (Bounded by maxWarmSubLineages —
      // see the LRU eviction below.) (`unknown` registers as the over-KA-safe
      // default — under-KA is expensive, over-KA is cheap.)
      const existing = this.registry.get(key)
      // 🔴 ДВА ТИХИХ ОТКАЗА, КОТОРЫЕ ТЕПЕРЬ ГОВОРЯТ. Ход, не дотянувший до
      // порога, и ход меньше уже сохранённого снимка оба просто не регистрируют
      // ничего — снаружи это неотличимо от исправной работы, а цена ошибки
      // полная: следующий настоящий ход платит за весь разговор заново.
      // Просьба фаундера 04.09: «надо логировать вообще все случаи, чтобы сразу
      // было понятно, что пошло не так».
      if (totalTokens < this.config.minTokens) {
        this.sayNotArmed('too_small',
          `ход весит ${totalTokens} токенов при пороге ${this.config.minTokens} — снимок не берём,`
          + ' греть нечего; для одноразового запроса это норма, для рабочей сессии — беда',
          key)
      } else if (existing && totalTokens < existing.inputTokens) {
        this.sayNotArmed('smaller_than_kept',
          `ход весит ${totalTokens} токенов, а сохранённый снимок ${existing.inputTokens} —`
          + ' держим прежний, он полнее', key)
      }
      if (totalTokens >= this.config.minTokens
          && (!existing || totalTokens >= existing.inputTokens)) {
        const entry = {
          body, headers, model, lineageKey: key, role,
          inputTokens: totalTokens, hasCacheControl: hasAnyCacheControl,
          // A real request just handed us this snapshot — from here on a cold
          // write on it IS evidence the server dropped the prefix.
          provenAlive: true,
          lastFireColdWrote: false,
          // Этот ход и записал кэш ветки — её собственные часы стартуют здесь,
          // независимо от того, что происходит у соседних веток.
          cacheWrittenAt: now,
          confirmedWarmAt: (usage.cacheReadInputTokens ?? 0) + (usage.cacheCreationInputTokens ?? 0) > 0 ? now : null,
          // И её собственный срок — из её меток, а не общий на сессию.
          cacheTtlMs: ownTtlMs,
        }
        this.registry.set(key, entry)
        this.lastSnapshots.set(key, entry) // retain for self-heal re-prime
        this.notifyRegistryChanged()

        // Bound the warm-set per session. A session can accumulate many lineages
        // (model/tool churn + delegated sub-agents that may be re-delegated). Keep
        // the most-recently-warmed K; LRU-evict the oldest NON-main lineage beyond
        // K — a re-delegation to a RECENT worker stays warm, an ancient one falls
        // cold (acceptable). Cost is ~free reads, so this is registry/fire
        // hygiene, not a quota lever. Cap read from the hot-reloadable SSOT
        // (same as roleDetector).
        //
        // 🔴 ЗАЩИЩЁН ОДИН ГЛАВНЫЙ — ТЕКУЩИЙ, И ДАВНОСТЬ СЧИТАЕТСЯ ПО НАСТОЯЩЕМУ
        // ХОДУ, А НЕ ПО ПРОГРЕВУ. Замер 27.09.2026 (myfamily-quest, 4a635bf3):
        // у сессии шесть веток с ролью main — прежние головы разговора после
        // смены набора инструментов, — и прежнее «главный неприкосновенен»
        // держало их ВСЕ. Лимит 4 был занят ими насовсем, и каждая ветка
        // помощника вытеснялась сразу после записи: 713 вытеснений за день,
        // ноль выстрелов прогрева по помощникам, помощник после 1 ч 48 мин
        // простоя упёрся в сторожа. А мерить по lastWarmedAt нельзя: прогрев
        // сам его обновляет, и ветку, которую держит только прогрев, правило
        // принимало за свежую. Поэтому неприкосновенна одна ветка main с самым
        // свежим настоящим ходом, остальные — прежние головы и помощники —
        // соревнуются по lastSeenAt.
        const warmCap = loadKeepaliveConfig().maxWarmLineagesPerSession
        const seenAt = (k: string) => this.lineageStats.get(k)?.lastSeenAt ?? 0
        while (this.registry.size > warmCap) {
          let head: string | null = null
          for (const [k, e2] of this.registry) {
            if (e2.role === 'main' && (head === null || seenAt(k) > seenAt(head))) head = k
          }
          let victim: string | null = null
          let oldestSeenAt = Infinity
          for (const k of this.registry.keys()) {
            if (k === head) continue                    // the current main head is never evicted
            if (seenAt(k) < oldestSeenAt) { oldestSeenAt = seenAt(k); victim = k }
          }
          if (victim === null) break                    // only the head remains
          this.registry.delete(victim)
          this.lastSnapshots.delete(victim)
          this.notifyRegistryChanged()
          // No silent truncation — record which warm lineage the bound dropped.
          try {
            appendFileSync(debugLogPath(),
              `[${new Date().toISOString()}] KA_WARMSET_EVICTED pid=${process.pid} ${RUNTIME_IDENTITY} cap=${warmCap} evicted=${victim} regSize=${this.registry.size}\n`)
          } catch { /* logging best-effort */ }
        }
      }

      // Track largest observed cache size per model — feeds the rewrite-guard
      // cost estimate (model-scoped); updated for every role.
      const prevMax = this.lastKnownCacheTokensByModel.get(model) ?? 0
      if (totalTokens > prevMax) this.lastKnownCacheTokensByModel.set(model, totalTokens)

      // Snapshot metadata for debugging (rotate: keep last 24h). Всё, что
      // требовало дерева, снято при приёме; сюда доезжают готовые поля плюс
      // расход, известный только теперь.
      this.writeSnapshotDebug(debugMeta, usage, body)

      this.pendingSnapshots.delete(key)
    } else {
      // Отложенного снимка нет — значит начало хода до нас не дошло (тело не
      // разобралось, ход другой родословной, или клиент шлёт завершение без
      // начала). Греть по этой сессии будет нечего, и молчать об этом нельзя.
      this.sayNotArmed('no_pending_snapshot',
        'завершение хода пришло без отложенного снимка — начало хода не дошло до движка,'
        + ' поэтому греть по этой сессии нечего', lineageKeyArg ?? null)
    }

    if (this.registry.size > 0) this.startTimer()
  }

  /** Flag a lineage as awaiting the user's org-switch decision. While set, the
   *  KA fire replays the snapshot's own (old-org) Authorization to keep the OLD
   *  cache warm. Called by ProxyClient when an org-switch rewrite is blocked. */
  markOrgSwitchPending(lineageKeyArg: string): void { this.orgSwitchPending.add(lineageKeyArg) }
  /** Clear the org-switch-pending flag for a lineage. */
  clearOrgSwitchPending(lineageKeyArg: string): void { this.orgSwitchPending.delete(lineageKeyArg) }

  /**
   * Clear ALL org-switch-pending freezes on this engine, returning the count
   * cleared. Used by ProxyClient's credentials-change reconcile to PROACTIVELY
   * thaw a session frozen on a now-rotated snapshot token, so its KA re-arms with
   * the served org's CURRENT token on the next tick instead of discovering the
   * rotation reactively via a 401 (which an idle frozen session may never issue —
   * the re-login-revoke incident, 2026-07-23). Pairs with the KA-401
   * fall-through (`thawOrgSwitchPendingOnAuth`), which is the guaranteed backstop.
   */
  clearAllOrgSwitchPending(): number {
    const n = this.orgSwitchPending.size
    if (n > 0) this.orgSwitchPending.clear()
    return n
  }

  /** Test seam — is this lineage currently frozen on its snapshot token? */
  get _hasOrgSwitchPending(): (lineageKey: string) => boolean {
    return (k: string) => this.orgSwitchPending.has(k)
  }

  /**
   * Frozen-replay fall-through (re-login-revoke incident, 2026-07-23). A lineage
   * flagged org-switch-pending replays its FROZEN snapshot Authorization to keep
   * the OLD org's cache warm during a cross-org HOLD. If that frozen token is
   * REVOKED (a native re-login to the held org) or simply expires, every replay
   * and every retry 401s on the same dead token — and an IDLE held session issues
   * no real request to clear the flag, so its KA can never re-resolve: it exhausts
   * the auth budget, disarms, and the warm cache ages out and dies (session
   * ab787846, 2026-07-23T05:24Z). Dropping the freeze on a 401 lets the retry
   * chain + all later fires rebuild Authorization from getToken() →
   * withFreshOrgToken(servedOrg), adopting the pinned org's CURRENT valid token.
   * A revoked token warms NO cache, so the "hold the old cache warm" rationale is
   * already moot; this is NOT a cross-org migration (the pin / served org is
   * unchanged — only the dead snapshot token is abandoned for the org's fresh one).
   */
  private thawOrgSwitchPendingOnAuth(lineageKey: string): void {
    if (this.orgSwitchPending.delete(lineageKey)) {
      this.logClearDiag('org_switch_pending_thawed_on_auth', { lineageKey })
    }
  }

  /**
   * Layer 3 — Cache rewrite burst protection.
   * Call at the top of every real request BEFORE sending.
   *
   * Measures idle time against `cacheWrittenAt` — the timestamp of the last
   * cache-touching event (real request OR successful KA fire). This correctly
   * accounts for KA keeping the prompt cache warm: even if the user has been
   * idle for hours, KA fires every ~2min refresh the cache (cache_read_input_tokens
   * keeps growing in RAW_USAGE), so cacheWrittenAt stays recent.
   *
   * Previous version compared against `lastRealActivityAt` (only updated by real
   * user requests) — this fired false warnings every 5min of user idleness even
   * when KA was healthily firing. Symptom: TUI banner "Cache likely dead — idle=350s,
   * next request will cost ~150k cache_write tokens" while RAW_USAGE simultaneously
   * showed cache_creation_input_tokens < 2k (cache was actually warm).
   *
   *   - If gap since cacheWrittenAt > warnIdleMs AND cache size > warnTokens → warning
   *   - If gap > blockIdleMs AND blockEnabled → throws CacheRewriteBlockedError
   */
  checkRewriteGuard(model: string): void {
    const lastCacheTouch = this.cacheWrittenAt
    if (lastCacheTouch === 0) return  // First-ever request; no baseline yet.
    const idleMs = Date.now() - lastCacheTouch
    const warnIdle = this.config.rewriteWarnIdleMs
    const blockIdle = this.config.rewriteBlockIdleMs
    if (idleMs < warnIdle) return  // Normal working cadence.

    const estimatedTokens = this.lastKnownCacheTokensByModel.get(model) ?? 0
    const blocked = this.config.rewriteBlockEnabled && idleMs >= blockIdle

    if (estimatedTokens >= this.config.rewriteWarnTokens || blocked) {
      try { this.config.onRewriteWarning?.({ idleMs, estimatedTokens, blocked, model }) } catch {}
    }

    if (blocked) {
      throw new CacheRewriteBlockedError(idleMs, estimatedTokens, model)
    }
  }

  /**
   * True when this engine holds a LIVE registry snapshot for the lineage AND
   * the cache it protects is still warm (within TTL − safety margin). The
   * proxy's rewrite-guard consults this as a SECOND source of truth: its own
   * prefix-history can be lost (restart prune, session reap), but a warm KA
   * snapshot proves the Anthropic-side prefix is hot — the next real request
   * of this lineage is a cache READ, not a rewrite, and must not be blocked.
   */
  hasWarmLineage(lineageKeyArg: string): boolean {
    if (!this.registry.has(lineageKeyArg)) return false
    if (this.cacheWrittenAt <= 0) return false
    return Date.now() - this.cacheWrittenAt < this.cacheTtlMs - this.safetyMarginMs
  }

  /** Full shutdown — clears all timers, aborts in-flight. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    if (this.quotaPauseTimer) {
      clearTimeout(this.quotaPauseTimer)
      this.quotaPauseTimer = null
    }
    this.quotaPauseUntil = null
    if (this.evictionHoldTimer) {
      clearTimeout(this.evictionHoldTimer)
      this.evictionHoldTimer = null
    }
    this.evictionHoldUntil = null
    this.abortController?.abort()
    this.clearRegistry()
    this.inFlight = false
    this.stopHealthProbe()
    this.resetRearmState()
  }

  /**
   * Externally-triggered disarm — clears registry, fires onDisarmed, stops timers.
   *
   * Used by admin endpoints (e.g. `claude-max disarm` for safe org-swap) when the
   * caller wants the engine to drop its current snapshot and stop firing KAs
   * regardless of TTL/quota state. The next real request from the consumer will
   * re-prime a fresh snapshot.
   *
   * Distinct from `stop()` (which is silent shutdown) because this notifies
   * `onDisarmed` so observers (TUI, logs) record the cause.
   */
  disarm(reason: string): void {
    this.logClearDiag('external_disarm', { reason })
    this.clearRegistry()
    try { this.config.onDisarmed?.({ reason, at: Date.now() }) } catch {}
    this.stop()
  }

  /**
   * Non-destructive reload — the org-swap / credential-refresh path.
   *
   * Unlike disarm()/stop(), this does NOT kill the tick timer. It drops the
   * stale snapshot (an old org's cached prefix is useless against a new org —
   * replaying it would cold-write the new org's quota) and aborts any in-flight
   * KA fire, but leaves the timer running so the engine **auto-resumes** the
   * moment the next real request re-registers a snapshot.
   *
   * This fixes the failure where one `claude-max disarm` killed KA for the rest
   * of the session: disarm()→stop() nulled the timer, and re-arming then
   * depended on a fragile path that sub-agent request concurrency could starve.
   *
   * Token freshness is the caller's concern: ProxyClient.reloadSessions()
   * invalidates the credential cache; each KA fire rebuilds Authorization from
   * a fresh getToken(). disarm() (full stop) is reserved for shutdown.
   */
  reload(reason: string): void {
    this.logClearDiag('external_reload', { reason })
    this.abortController?.abort()
    this.abortController = null
    this.inFlight = false
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null }
    this.resetRearmState()
    // Drop committed (stale-org) snapshots. Pending in-flight snapshots are
    // kept — their real request goes to the NEW org, so their completion is a
    // valid fresh registration.
    this.clearRegistry()
    // Re-primeable clear: reload (org/token swap) is NOT terminal — the cache
    // prefix is usually still valid for the live session. Mark eligible so the
    // next tick SELF-HEALS (re-primes from lastSnapshots) for a live idle
    // session, instead of silently staying cold until a real request arrives.
    this.selfHealEligible = true
    // Timer intentionally left running — tick() self-heals or no-ops against the
    // empty registry, and re-arms on the next notifyRealRequestComplete.
    try { this.config.onDisarmed?.({ reason, at: Date.now() }) } catch {}
  }

  // ────────────────────────────────────────────────────────────
  // Internal: timer & tick
  // ────────────────────────────────────────────────────────────

  /** Политика «греть ли ветку»: подписка Anthropic (S0.6). Платное чтение — отдельная политика позже. */
  private warmPolicy: WarmPolicy = new SubscriptionCountersPolicy()

  /** Данные для решения политики по одной ветке; всё, что она знает о мире, приходит отсюда. */
  private warmContext(e: RegistryEntry, idleMs: number, fireThresholdMs = 0): WarmContext {
    return {
      provider: 'anthropic',
      orgId: null,
      sessionId: null,
      idleMs,
      cacheAgeMs: e.cacheWrittenAt > 0 ? Date.now() - e.cacheWrittenAt : 0,
      realIdleMs: Date.now() - this.lastRealActivityAt,
      ttlMs: this.ttlOfLineage(e),
      cadence: {
        fireThresholdMs,
        safetyMarginMs: this.safetyMarginMs,
        tickMs: this.tickMs,
        idleTimeoutMs: this.config.idleTimeoutMs,
      },
    }
  }

  /** Срок жизни кэша ветки: её собственный из меток, иначе срок движка. */
  private ttlOfLineage(e: RegistryEntry): number {
    return typeof e.cacheTtlMs === 'number' && e.cacheTtlMs > 0 ? e.cacheTtlMs : this.cacheTtlMs
  }

  /** Шаг, с которым движок просыпается проверить ветки. */
  private get tickMs(): number {
    return Math.min(30_000, Math.max(5_000, Math.floor(this.config.intervalMs / 6)))
  }

  private startTimer(): void {
    if (this.timer) return
    const TICK_MS = this.tickMs
    // tick() is async; the interval callback drops its promise, so a reject
    // (e.g. an upstream throw or transient null-deref during a KA fire) would
    // surface as a global unhandledRejection. Contain it via logAsyncReject.
    this.timer = setInterval(() => { void this.tick().catch((e) => this.logAsyncReject('tick@interval', e)) }, TICK_MS)
    if (this.timer && typeof this.timer === 'object' && 'unref' in this.timer) {
      (this.timer as any).unref()
    }
  }

  private async tick(): Promise<void> {
    // ── KA_HEARTBEAT: visible proof engine is alive on EVERY tick ─────
    // Writes a single low-cost line every TICK_MS (≤30s) to debug log so
    // operators can confirm the engine is running even on totally idle pids.
    // Independent of `onTick` callback (which is gated by jitter window).
    // Format is grep-friendly: `KA_HEARTBEAT pid=X regSize=N idleSec=... ...`
    try {
      const cacheAge = this.cacheWrittenAt > 0 ? Date.now() - this.cacheWrittenAt : -1
      const idleSec = Math.round((Date.now() - this.lastActivityAt) / 1000)
      const nextFireSec = Math.max(0, Math.round((this.config.intervalMs - (Date.now() - this.lastActivityAt)) / 1000))
      const state = this.inFlight ? 'firing' : (this.registry.size === 0 ? 'empty_registry' : 'armed')
      // Warm-set composition — always visible: how many MAIN vs delegated/SUB
      // lineages are kept warm (the latter being the 2026-06-13 re-delegation fix).
      let warmMain = 0, warmSub = 0
      for (const e2 of this.registry.values()) { if (e2.role === 'main') warmMain++; else warmSub++ }
      appendFileSync(debugLogPath(),
        `[${new Date().toISOString()}] KA_HEARTBEAT pid=${process.pid} ${RUNTIME_IDENTITY} state=${state} regSize=${this.registry.size} warmMain=${warmMain} warmSub=${warmSub} idleSec=${idleSec} nextFireSec=${nextFireSec} cacheAgeSec=${cacheAge < 0 ? 'na' : Math.round(cacheAge / 1000)} cacheTtlSec=${Math.round(this.cacheTtlMs / 1000)} ttlSrc=${this.cacheTtlObservedLocked ? 'wire' : (this.cacheTtlOverridden ? 'pin' : 'ssot')} intervalSec=${Math.round(this.config.intervalMs / 1000)}\n`)
    } catch { /* logging best-effort */ }

    if (this.inFlight) return
    // A retry chain owns the fire path — an interval tick starting a SECOND
    // fire/chain in parallel is pure waste and confuses diagnosis (the
    // 2026-06-12 incident's "regSize=0 exhaust" was exactly such a parallel
    // chain outliving the first chain's registry clear).
    if (this.retryTimer) return
    // Post-exhaust escalating back-off: while the hold is active, neither the
    // interval tick nor a probe-triggered re-fire may fire — the scheduled
    // rearm timer ends the hold and retries on the REARM_DELAYS_MS ladder.
    if (Date.now() < this.rearmHoldUntil) return
    // Empty registry: try self-heal (re-prime a live idle session whose snapshot
    // was dropped by reload). If not eligible/possible, nothing to fire.
    if (this.registry.size === 0 && !this.trySelfHeal()) return

    // ── Layer 0a: owner-alive check (JIT PID-death gate) ───────────
    // Call BEFORE anything else — if consumer process is gone, instantly
    // disarm. Saves wasted KA fires into a dead owner's cache.
    try {
      if (!this.isOwnerAlive()) {
        this.logClearDiag('owner_dead', { ownerCheck: 'tick' })
        this.clearRegistry()
        this.stop()
        this.onDisarmed('owner_dead')
        return
      }
    } catch {
      // isOwnerAlive callback errored — assume alive, do not stop.
    }

    // ── Layer 0a2: решение «не греть» из SynqTask ──────────────────
    // Стоит ПЕРЕД выстрелом и ничего не гасит: ни регистр, ни таймер. Решение обратимо.
    try {
      if (this.isWarmSuppressed()) {
        // Одна строка на смену решения, не на каждый тик: тик идёт раз в 30 с, а `off` может
        // стоять часами (замер 01.12.2026: 3 строки за 90 с у одной сессии).
        if (!this.warmOffLogged) { this.warmOffLogged = true; this.logClearDiag('warm_decided_off', { ownerCheck: 'tick' }) }
        return
      }
      this.warmOffLogged = false
    } catch { /* источник решения упал — греем по своему правилу */ }

    // ── Layer 0b: wake-from-sleep detection ────────────────────────
    // On laptop wake: if cacheWrittenAt + CACHE_TTL < now, the cache we
    // were protecting is 100% dead at Anthropic (TTL expired during sleep).
    // Firing a KA would cache_create a NEW cache the user didn't ask for,
    // wasting large prompt-cache-write tokens. Disarm and wait for a real
    // user request to prime a fresh snapshot.
    if (this.cacheWrittenAt > 0) {
      const cacheAge = Date.now() - this.cacheWrittenAt
      if (cacheAge > this.cacheTtlMs) {
        // Visible audit trail — log the EXACT values that triggered disarm
        // so operators can distinguish:
        //   - Genuine cache-TTL expiry (cacheAge slightly > cacheTtlMs)
        //   - Stale-config bug (cacheAge tiny, cacheTtlMs is from old default)
        //   - Sleep/wake edge case (cacheAge huge from machine sleep)
        try {
          appendFileSync(debugLogPath(),
            `[${new Date().toISOString()}] KA_DISARM_CACHE_EXPIRED pid=${process.pid} ${RUNTIME_IDENTITY} cacheAgeSec=${Math.round(cacheAge / 1000)} cacheTtlSec=${Math.round(this.cacheTtlMs / 1000)} overSec=${Math.round((cacheAge - this.cacheTtlMs) / 1000)}\n`)
        } catch { /* logging best-effort */ }
        this.logClearDiag('cache_expired_during_sleep', { overSec: Math.round((cacheAge - this.cacheTtlMs) / 1000) })
        this.clearRegistry()
        this.onDisarmed('cache_expired_during_sleep')
        return
      }
    }

    // ── Layer 0c: cross-engine eviction-storm disarm ───────────────
    // A sibling engine detected a GENUINE server-side cold-write eviction (no
    // local cause) and tripped the SHARED breaker. The server is evicting
    // prefixes unpredictably right now, so firing INTO that would risk paying a
    // cold rewrite — we stop firing for the cooldown. But we do NOT throw the
    // snapshot away: nothing was observed about THIS session's prefix, and an
    // idle session has no "next real request" to re-arm it, so a disarm here is
    // permanent in practice (measured 2026-08-19: 14 of 26 disarmed sessions
    // never came back, each later paying the ~450k cold rewrite this breaker
    // exists to prevent). HOLD instead — keep the snapshot, stop the timer, wake
    // on a timer when the cooldown expires. Disarm only when the cache cannot
    // survive the wait. See decideBreakerAction in eviction-breaker.ts.
    if (this.evictionBreaker?.isTripped(Date.now())) {
      this.handleEvictionBreakerTripped()
      return
    }

    // Live-reload config from SSOT (~/.claude/keepalive.json via keepalive-config.ts).
    // Cheap: mtime cache inside loadKeepaliveConfig(). Reflects intervalSec /
    // idleTimeoutSec / cacheTtlSec changes without restart.
    const liveConfig = loadKeepaliveConfig()
    if (!liveConfig.enabled) {
      this.logClearDiag('config_disabled', { liveConfigEnabled: liveConfig.enabled })
      this.clearRegistry()
      this.stop()
      return
    }

    // ── Critical: cache TTL live-reload ─────────────────────────────
    // Without this, long-lived pids that started before the SSOT update
    // keep using the construction-time TTL. Symptom (observed 2026-04-30):
    // `cache_expired_during_sleep` disarms every 5min despite SSOT now
    // declaring 3600s, because `this.cacheTtlMs` was `readonly` and frozen.
    //
    // Override exception: when the consumer pinned cacheTtlMs at construction
    // (proxy-mode forcing 5min for native CC), SSOT's value reflects a DIFFERENT
    // consumer's contract (opencode's 1h) — honoring it here is exactly the bug
    // that burned 906K tokens in the 2026-05-17 SDK-0.15 incident. Skip.
    //
    // Observed-lock exception: wire-autoscan has locked us down to a shorter
    // TTL than SSOT (proxy saw 5min `cache_control` markers in real traffic).
    // Don't let SSOT raise it back — once we've seen a short-TTL block, we
    // must keep firing on that cadence until the session ends, even if newer
    // requests carry only long-TTL markers (the short block may still be alive
    // on Anthropic side). Reset only happens on engine reconstruction.
    if (!this.cacheTtlOverridden && !this.cacheTtlObservedLocked
        && liveConfig.cacheTtlMs !== this.cacheTtlMs) {
      const oldTtl = this.cacheTtlMs
      this.cacheTtlMs = liveConfig.cacheTtlMs
      // Visible audit trail — operators tail claude-max-debug.log to see
      // long-lived pids picking up SSOT changes mid-flight without restart.
      // Critical for verifying that the live-reload mechanism actually
      // works (was previously silent on the readonly field — bug visible
      // only via observed disarm pattern).
      try {
        appendFileSync(debugLogPath(),
          `[${new Date().toISOString()}] CACHE_TTL_RELOADED pid=${process.pid} ${RUNTIME_IDENTITY} oldMs=${oldTtl} newMs=${liveConfig.cacheTtlMs} oldMin=${Math.round(oldTtl / 60000)} newMin=${Math.round(liveConfig.cacheTtlMs / 60000)}\n`)
      } catch { /* logging best-effort */ }
    }
    if (liveConfig.safetyMarginMs !== this.safetyMarginMs) {
      const oldMargin = this.safetyMarginMs
      this.safetyMarginMs = liveConfig.safetyMarginMs
      try {
        appendFileSync(debugLogPath(),
          `[${new Date().toISOString()}] SAFETY_MARGIN_RELOADED pid=${process.pid} ${RUNTIME_IDENTITY} oldMs=${oldMargin} newMs=${liveConfig.safetyMarginMs}\n`)
      } catch { /* logging best-effort */ }
    }

    // Only apply if values actually differ — keeps behavior identical when
    // file unchanged. Clamp to EFFECTIVE intervalClamp range — when our TTL
    // is locked (override or wire-observed) to a shorter value than SSOT,
    // SSOT's intervalClampMax reflects SSOT's longer TTL and would let the
    // KA interval exceed our actual cache lifetime. That's the exact wire
    // mismatch from the 2026-05-17 incident — fire after cache is long dead.
    // Подсмотренный в запросах короткий срок (cacheTtlObservedLocked) шаг БОЛЬШЕ не режет: с 30.09.2026
    // момент выстрела считается у каждой ветки от ЕЁ срока (dueAfterMs в tick), и одна пятиминутная
    // ветка не должна заставлять часовые греться каждые две с половиной минуты. Режет только срок,
    // заданный самим потребителем при создании движка.
    // И при заданном сроке шаг режется по ЗАДАННОМУ сроку, а не по сниженному подсмотренными метками:
    // живой прокси задаёт час, и одна пятиминутная ветка иначе снижала бы шаг всех часовых.
    const ttlLocked = this.cacheTtlOverridden
    const lockTtlMs = this.pinnedTtlMs ?? this.cacheTtlMs
    const effectiveClampMax = ttlLocked
      ? Math.max(liveConfig.intervalClampMin + 1, lockTtlMs - this.safetyMarginMs - 60_000)
      : liveConfig.intervalClampMax
    // When SSOT intervalMs is too large for our effective TTL (e.g. SSOT=1800s
    // but TTL=300s), use TTL/2 as the default instead of accepting SSOT.intervalMs.
    const effectiveTargetInterval = ttlLocked
      ? pinnedTtlIntervalMs(lockTtlMs, liveConfig.intervalFraction, liveConfig.intervalMs, liveConfig.intervalClampMin)
      : liveConfig.intervalMs
    const newInterval = Math.max(liveConfig.intervalClampMin,
      Math.min(effectiveTargetInterval, effectiveClampMax))
    if (newInterval !== this.config.intervalMs) {
      this.config.intervalMs = newInterval
    }
    if (liveConfig.idleTimeoutMs !== this.config.idleTimeoutMs) {
      this.config.idleTimeoutMs = liveConfig.idleTimeoutMs
    }
    if (liveConfig.minTokens !== this.config.minTokens) {
      this.config.minTokens = liveConfig.minTokens
    }
    if (liveConfig.maxFiresPerTick !== this.config.maxFiresPerTick) {
      this.config.maxFiresPerTick = liveConfig.maxFiresPerTick
    }

    // Idle timeout
    //
    // 🔴 УМОЛЧАНИЕ ЗДЕСЬ «НИКОГДА», И ЭТО НЕ НЕДОСМОТР — ОТКАЧЕНО 29.08.2026.
    // В тот день я выкатил сюда умолчание «отпускать разговор после
    // 12.5 × интервал простоя», выведя число из ОТНОШЕНИЯ ЦЕН API
    // (запись 1.25 / чтение 0.1). Фаундер поправил в тот же час: у нас
    // ПОДПИСКА, а не API, и чтение кэша по ней НЕ ТАРИФИЦИРУЕТСЯ. Значит
    // основание порога было ложным целиком, и порог снят вместе с ним.
    // Правило записано рельсом проекта, см. ka-subscription-not-api.
    // Механизм остаётся рабочим для того, кто ЗАДАЛ своё число явно.
    const realIdle = Date.now() - this.lastRealActivityAt
    if (this.config.idleTimeoutMs !== Infinity && realIdle > this.config.idleTimeoutMs) {
      this.logClearDiag('idle_timeout', { realIdleMs: realIdle, idleTimeoutMs: this.config.idleTimeoutMs })
      this.clearRegistry()
      this.stop()
      try { this.config.onDisarmed?.({ reason: 'idle_timeout', at: Date.now() }) } catch {}
      return
    }

    // ── Layer 6: warm EVERY due cache lineage, not just the heaviest ──────
    // Each registered (main/unknown) lineage is an independent Anthropic cache
    // that TTL-expires on its own clock. Firing only the single heaviest `best`
    // let every other registered lineage die silently → the next real request
    // paid an avoidable cache rewrite (the `avoidable:ttl-expiry` rewrite-guard
    // blocks; 2026-06-03 incident — sessions dc01c882 ~534k / b775cbc5 ~82k,
    // observed across 5 sessions in one day). Pinned by test/keepalive-engine.test.ts.

    // Jitter: prevents multi-session burst. Sentinel -1 = uninitialized; seed a
    // random offset on first eligible tick. Explicit 0 = "no jitter" (honored;
    // tests rely on it to make the fire threshold deterministic).
    if (this.jitterMs < 0) {
      this.jitterMs = Math.floor(Math.random() * 30_000)
    }
    const fireThresholdMs = this.config.intervalMs * 0.9 + this.jitterMs

    // PER-LINEAGE idle: time since a lineage's cache was last warmed (real
    // request OR KA fire) — NOT the global `lastActivityAt`. The global clock is
    // reset by EVERY real request of EVERY lineage, so busy sub-agent traffic
    // masks an idle main lineage; the per-lineage clock sees it go idle, and an
    // active lineage self-warmed by real traffic is correctly skipped.
    const lineageIdle = (e: RegistryEntry): number => {
      const st = this.lineageStats.get(e.lineageKey)
      return Date.now() - (st ? st.lastWarmedAt : this.lastActivityAt)
    }

    // ── Мёртвые ветки снимаем по ВСЕМУ реестру, ДО любых ранних возвратов ──
    // Раньше снятие стояло ещё ниже (`if (eligible.length===0) return`) и судило только `eligible` —
    // ветки, которым уже пора стрелять. Ветка, потерявшая hasCacheControl (в `eligible` не попадает)
    // или ещё не доросшая до порога, мёртвой не считалась, и её префикс лежал в реестре часами, а
    // ka-diag считал ветку живой. Замер 01.10.2026: lineage 67305d327462:485fc8627741, cacheAgeSec 32811.
    // Здесь судим ВЕСЬ реестр по cacheWrittenAt — ДО того, как что-либо раннее вернётся (в т.ч. до
    // `if (!primary) return` ниже, куда упирается реестр из веток без cache_control). Живые не трогаем:
    // полная остановка — ТОЛЬКО если после снятия в реестре не осталось ни одной ветки.
    const deadAll: string[] = []
    for (const e of this.registry.values()) {
      if (e.cacheWrittenAt <= 0) continue          // возраст неизвестен — не нам решать
      const verdict = this.warmPolicy.decide(this.warmContext(e, 0))
      if (!verdict.fire && verdict.reason === 'cache_dead') deadAll.push(e.lineageKey)
    }
    if (deadAll.length > 0) {
      for (const key of deadAll) {
        const e = this.registry.get(key)
        try {
          appendFileSync(debugLogPath(),
            `[${new Date().toISOString()}] KA_LINEAGE_DROPPED_CACHE_DEAD pid=${process.pid} ${RUNTIME_IDENTITY}`
            + ` lineage=${key} cacheAgeSec=${e ? Math.round((Date.now() - e.cacheWrittenAt) / 1000) : -1}`
            + ` cacheTtlSec=${Math.round((e ? this.ttlOfLineage(e) : this.cacheTtlMs) / 1000)} regSize=${this.registry.size}`
            + ' — снята: её префикс мёртв, выстрел был бы покупкой, а не прогревом\n')
        } catch { /* logging best-effort */ }
        this.registry.delete(key)
      }
      this.notifyRegistryChanged()
      if (this.registry.size === 0) {
        // Живых веток не осталось вовсе — движку больше нечего греть.
        this.logClearDiag('cache_dead_at_fire_gate', {
          cacheAgeMs: this.cacheWrittenAt > 0 ? Date.now() - this.cacheWrittenAt : -1,
          cacheTtlMs: this.cacheTtlMs,
          droppedLineages: deadAll.length,
        })
        this.clearRegistry()
        this.stop()
        try { this.config.onDisarmed?.({ reason: 'cache_dead_at_fire_gate', at: Date.now() }) } catch {}
        return
      }
    }

    // Primary = heaviest cache_control entry (confirmed `main` beats `unknown`;
    // within a tier, heaviest context wins). Drives the per-tick onTick
    // countdown and the Layer 3 "nothing fireable" audit — semantics unchanged.
    let primary: RegistryEntry | null = null
    let skippedNoCacheControl = 0
    for (const entry of this.registry.values()) {
      if (!entry.hasCacheControl) { skippedNoCacheControl++; continue }
      if (!primary) { primary = entry; continue }
      const entryMain = entry.role === 'main'
      const primaryMain = primary.role === 'main'
      if (entryMain && !primaryMain) { primary = entry; continue }
      if (entryMain === primaryMain && entry.inputTokens > primary.inputTokens) primary = entry
    }
    if (!primary) {
      if (skippedNoCacheControl > 0) {
        // Layer 3 audit — visible reason we didn't fire. Operator sees "engine
        // had snapshots but none had cache_control" instead of silent no-op.
        try {
          appendFileSync(debugLogPath(),
            `[${new Date().toISOString()}] KA_FIRE_SKIPPED pid=${process.pid} ${RUNTIME_IDENTITY} reason=no_cache_control_in_any_snapshot skippedEntries=${skippedNoCacheControl}\n`)
        } catch { /* logging best-effort */ }
      }
      return
    }

    // Always emit onTick — per-tick visibility/countdown for the PRIMARY
    // lineage. The "fire now?" decision is made AFTER this hook.
    const primaryIdle = lineageIdle(primary)
    this.config.onTick?.({
      idleMs: primaryIdle,
      nextFireMs: Math.max(0, this.config.intervalMs - primaryIdle),
      model: primary.model,
      tokens: primary.inputTokens,
    })

    // Eligible = every cache_control lineage whose per-lineage idle crossed the
    // fire threshold. Ordered main→heaviest→most-stale so the most valuable
    // caches are warmed first when the per-tick cap bites.
    // Когда ветке пора: по общему шагу прогрева — но НЕ ПОЗЖЕ, чем за запас до конца ЕЁ
    // собственного срока (плюс один шаг пробуждения, чтобы тик не проскочил момент). Часовые ветки
    // греются в прежнем ритме; ветка со сроком короче шага успевает получить выстрел, пока жива.
    let eligible = Array.from(this.registry.values())
      .filter((e) => e.hasCacheControl)
      .map((e) => ({ entry: e, idle: lineageIdle(e) }))
      .filter((x) => this.warmPolicy.decide(this.warmContext(x.entry, x.idle, fireThresholdMs)).fire === true)
      .sort((a, b) => {
        const am = a.entry.role === 'main' ? 1 : 0
        const bm = b.entry.role === 'main' ? 1 : 0
        if (am !== bm) return bm - am
        if (a.entry.inputTokens !== b.entry.inputTokens) return b.entry.inputTokens - a.entry.inputTokens
        return b.idle - a.idle
      })
    if (eligible.length === 0) return  // nothing due yet — onTick already emitted

    // ── Last gate before spending: is the cache we are about to refresh still
    // alive AT ALL? ──────────────────────────────────────────────────────
    // The tick's earlier expiry branch (Layer 0b) runs before this, but it only
    // sees the state it was handed; a snapshot restored by another process, or
    // a TTL that was down-locked to a shorter value after the snapshot was
    // taken, arrives here already dead. Firing then is not a refresh — it is a
    // guaranteed full cold WRITE of a prefix nobody will ever read, and it
    // looks exactly like a server-side eviction to the fleet breaker.
    //
    // MEASURED 2026-08-19: the same body was replayed by six different
    // processes across the day, each burning ~1.65M cache-write tokens
    // (915579 + 4x182781, byte-identical every time), and only AFTER the fires
    // did the engine announce cacheAgeSec=10800 against cacheTtlSec=300. The
    // check has to stand in front of the spend, not behind it.
    // Общие часы движка — время самой свежей записи среди всех веток; сравниваются они с САМЫМ
    // ДЛИННЫМ сроком среди готовых к выстрелу веток: если даже он истёк, мертвы все. Общий
    // короткий срок здесь убивал бы часовые ветки через пять минут из-за одной пятиминутной.
    const longestDueTtlMs = eligible.reduce((m, x) => Math.max(m, this.ttlOfLineage(x.entry)), 0) || this.cacheTtlMs
    if (this.cacheWrittenAt > 0) {
      const ageAtFire = Date.now() - this.cacheWrittenAt
      if (ageAtFire >= longestDueTtlMs - this.safetyMarginMs) {
        try {
          appendFileSync(debugLogPath(),
            `[${new Date().toISOString()}] KA_FIRE_SKIPPED_CACHE_DEAD pid=${process.pid} ${RUNTIME_IDENTITY} cacheAgeSec=${Math.round(ageAtFire / 1000)} cacheTtlSec=${Math.round(this.cacheTtlMs / 1000)} regSize=${this.registry.size} — refusing to cold-write a dead prefix\n`)
        } catch { /* logging best-effort */ }
        this.logClearDiag('cache_dead_at_fire_gate', {
          cacheAgeMs: ageAtFire,
          cacheTtlMs: this.cacheTtlMs,
          overMs: ageAtFire - (this.cacheTtlMs - this.safetyMarginMs),
        })
        this.clearRegistry()
        this.stop()
        try { this.config.onDisarmed?.({ reason: 'cache_dead_at_fire_gate', at: Date.now() }) } catch {}
        return
      }
    }

    // Cap fires per tick — protects quota on fat multi-lineage sessions. Ticks
    // run every ≤30s while the threshold is ~interval*0.9 (~27m for a 30m
    // interval), so any overflow is warmed on the next few ticks, long before
    // TTL. Log the deferral so a silent cap never reads as "covered everything".
    const cap = Math.max(1, this.config.maxFiresPerTick)
    const toFire = eligible.slice(0, cap)
    if (eligible.length > toFire.length) {
      try {
        appendFileSync(debugLogPath(),
          `[${new Date().toISOString()}] KA_FIRE_CAPPED pid=${process.pid} ${RUNTIME_IDENTITY} eligible=${eligible.length} fired=${toFire.length} deferred=${eligible.length - toFire.length} cap=${cap}\n`)
      } catch { /* logging best-effort */ }
    }

    // Fire each eligible lineage sequentially (NOT a burst). A disarm or any
    // engine-wide error (eviction, 429/quota, 5xx/overload, network, auth,
    // permanent) stops the tick — the next real request re-arms.
    for (const { entry, idle } of toFire) {
      const outcome = await this.fireLineage(entry, idle)
      if (outcome === 'stop') break
    }
  }

  /**
   * Fire ONE keepalive for a single registered lineage. Returns 'ok' on a
   * healthy refresh (the tick loop may proceed to the next lineage) or 'stop'
   * when the engine disarmed or hit an engine-wide error (eviction, 429/quota,
   * 5xx/overload, network, auth, permanent) — the caller stops the tick.
   *
   * Invariant: KA fire NEVER writes cache (max_tokens=1, identical prefix
   * replay) — pinned by test/keepalive-regression.test.ts.
   */
  /**
   * Run the force-on-401 backstop with the token that was just rejected.
   * Fail-soft: a backstop error must never break the retry chain — the chain's
   * fresh-getToken() retries + bounded budget remain the ultimate guard.
   */
  private async runAuthErrorBackstop(): Promise<void> {
    const failed = this.lastFireToken
    if (!failed || !this.onAuthError) return
    try {
      await this.onAuthError(failed)
    } catch { /* best-effort — retry chain still runs */ }
  }

  private async fireLineage(best: RegistryEntry, idle: number): Promise<'ok' | 'stop'> {
    this.inFlight = true
    this.inFlightLineageKey = best.lineageKey

    // Outcome invariant for keepalive, mirroring the real-request path: every
    // fire that STARTS emits exactly one of COMPLETE / ERROR. Observability must
    // never break the fire path, hence the swallow (same rule as the callbacks
    // around it).
    const fireStartedAt = Date.now()
    // 🔴 РОЛЬ РОДОСЛОВНОЙ ЕДЕТ НА СОБЫТИИ, А НЕ ОСТАЁТСЯ В ДВИЖКЕ.
    // Одна сессия греет до четырёх кэшей: свой главный и кэши недавних
    // субагентов. Замер за ночь 03→04.09: прогрев перекупил контекст 49 раз на
    // 7,1 млн токенов, и ответить «чьи это были кэши — главные или уже
    // отработавших субагентов» оказалось НЕЧЕМ: роль знает движок, а в журнал
    // она никогда не попадала. Без неё вопрос «стоит ли вообще греть кэш
    // субагента, который закончил» решается на глаз, а он стоит миллионы.
    try { this.config.onFireStart?.({ lineageKey: best.lineageKey, idleMs: idle, at: fireStartedAt, role: best.role }) } catch {}

    try {
      const body = JSON.parse(best.body) as Record<string, unknown>
      const budgetTokens = (body.thinking as any)?.budget_tokens ?? 0
      body.max_tokens = budgetTokens > 0 ? budgetTokens + 1 : 1

      // While this lineage is org-switch-pending, replay the snapshot's OWN
      // (old-org) Authorization so the OLD cache stays warm until the user
      // decides. Otherwise rebuild auth from a fresh getToken() (refresh-safe).
      //
      // M3 (per-org-token-rotation): the org-switch-pending replay is
      // INTENTIONALLY frozen on the snapshot token — it is a deliberate hold of
      // the OLD org's exact credential until an explicit reload, bounded by the
      // cache TTL (the ladder falls out when the TTL runs dry). It does NOT
      // route through the refresh choke-point on purpose: refreshing here would
      // defeat the hold. All NON-pending fires DO go through getToken() →
      // withFreshOrgToken (the served-org fast path).
      const usePendingAuth = this.orgSwitchPending.has(best.lineageKey) && !!best.headers.Authorization
      const authValue = usePendingAuth
        ? best.headers.Authorization!
        : `Bearer ${await this.getToken()}`
      const headers = { ...best.headers, Authorization: authValue }
      // Remember the exact bearer we sent so a 401 can drive the force-on-401
      // backstop with the token that was actually rejected (mirror CC's
      // handleOAuth401Error(failedAccessToken)).
      this.lastFireToken = authValue.startsWith('Bearer ') ? authValue.slice(7) : authValue

      const controller = new AbortController()
      this.abortController = controller

      const t0 = Date.now()
      let usage: TokenUsage = { inputTokens: 0, outputTokens: 0 }

      let sawStop = false
      for await (const event of this.doFetch(body, headers, controller.signal)) {
        if (event.type === 'message_stop') { usage = event.usage; sawStop = true }
        // Ошибка посреди потока — это НЕУДАЧНЫЙ выстрел, а не удачный с нулями. До 30.09.2026 цикл
        // её пропускал: выстрел без единого числа (вход, выхлоп, чтение и запись — нули, 445 мс)
        // засчитывался прогревом, часы ветки сдвигались на «только что грели», и следующий выстрел
        // ждал полчаса, пока кэш умирал. Замер: 6 таких из 2548 за день, 4 у одной сессии
        // (2bc6fa4e), и её ветка 0ca417102da8 в 18:52:23Z купила 367 046 заново.
        else if (event.type === 'error') throw event.error
      }
      if (!sawStop) throw new Error('keepalive fire ended without message_stop — nothing was warmed')

      const durationMs = Date.now() - t0
      // Update fire timer (for spacing keepalives) but NOT realActivityAt
      this.lastActivityAt = Date.now()
      this.cacheWrittenAt = Date.now()
      this.resetRearmState()  // successful fire ends any back-off episode
      // A successful KA fire warmed THIS lineage — advance its per-lineage
      // idle clock so the next fire is spaced one interval out from here.
      const firedStat = this.lineageStats.get(best.lineageKey)
      if (firedStat) firedStat.lastWarmedAt = Date.now()

      const provenBeforeFire = best.provenAlive
      // A fire that READ its cache back is direct proof this prefix exists
      // upstream — stronger evidence than the real request that first handed us
      // the snapshot. Without this, a lineage revived after a restart stayed
      // "unproven" for its whole life and could never tell the fleet about a
      // genuine eviction, no matter how many successful reads it had behind it.
      {
        const rCr = usage.cacheReadInputTokens ?? 0
        const rCw = usage.cacheCreationInputTokens ?? 0
        if (rCr > 0 && rCr > rCw) {
          best.provenAlive = true; best.lastFireColdWrote = false
          // Чтение префикса продлевает его жизнь у Anthropic — на этом стоит
          // весь прогрев. Значит собственные часы ЭТОЙ ветки идут отсюда.
          // Покупка (rCw больше rCr) их не трогает нарочно: заплатить за
          // префикс и считать его после этого свежим — ровно тот круг, из-за
          // которого одна ветка платила по 300k и уходила в тишину.
          best.cacheWrittenAt = Date.now()
          best.confirmedWarmAt = best.cacheWrittenAt
        }
      }

      const rl = this.getRateLimitInfo()
      this.config.onHeartbeat?.({
        usage,
        durationMs,
        idleMs: idle,
        model: best.model,
        lineageKey: best.lineageKey,
        role: best.role,
        provenBeforeFire,
        lineageTtlMs: this.ttlOfLineage(best),
        lineageTokens: best.inputTokens,
        rateLimit: {
          status: rl.status,
          claim: rl.claim,
          resetAt: rl.resetAt,
          // 🔴 САМИ ПОКАЗАНИЯ — то, ради чего этот отчёт вообще нужен ночью.
          // Раньше здесь стояли только три поля, и 31 506 служебных ударов
          // ушли в журнал без единого показания счётчика (замер 29.08.2026).
          // Ночь — единственное время, когда идут ТОЛЬКО эти удары, поэтому
          // без них нельзя ответить, тратит ли прогрев квоту: на настоящих
          // ходах показание всегда смешано с работой самого хода.
          utilization5h: rl.utilization5h,
          utilization7d: rl.utilization7d,
        },
      })

      // ── Layer 5: post-fire cache-eviction detection ───────────────────
      // If the response shows a large cache_creation paired with tiny
      // cache_read, the snapshot's cache was EVICTED on Anthropic's side
      // (typically because CC slid its cache_control marker forward in
      // subsequent real_requests, leaving our snapshot's hash stale).
      //
      // Continuing to fire on the stale snapshot would burn the same large
      // creation tokens every interval. Disarm immediately — the engine will
      // re-arm and re-snapshot when the next real_request_complete provides
      // a current snapshot matching live cache state.
      //
      // Empirical: 2026-05-18 cf04c946 incident showed identical 915K cw
      // fires 13 min apart, both with cr~46K. Without this guard, ~4M tokens
      // would burn per hour on the stale snapshot until next real_request.
      const cw = usage.cacheCreationInputTokens ?? 0
      const cr = usage.cacheReadInputTokens ?? 0
      const EVICTION_CW_THRESHOLD = 10_000
      const EVICTION_CR_RATIO_MAX = 0.1  // cache_read should be at least 10× cache_write for healthy refresh

      // ── A rewrite the eviction test does NOT catch ────────────────────
      // The test above asks for a LARGE write next to a NEAR-ZERO read, which
      // is a prefix that vanished whole. A prefix can also lose only its TAIL:
      // the shared head still reads back, and everything after it is written
      // again. The ratio test sees a big read and stays quiet.
      //
      // Measured 2026-08-20 across a full day of fleet traffic: keepalive wrote
      // 8.95M cache tokens, of which 3.87M were caught by the test above and
      // 5.08M — FIFTY-SEVEN PER CENT — went through with no event of any kind.
      // Eleven fires, and in each one the snapshot had not changed and the
      // session had sent no request in between: the tail was dropped upstream,
      // not grown by us.
      //
      // This only REPORTS, deliberately. Making the spend visible is what lets
      // the next decision rest on numbers; today it rests on none, because the
      // instrument built to notice this cannot see more than half of it.
      if (cw > EVICTION_CW_THRESHOLD && !(cr < cw * EVICTION_CR_RATIO_MAX)) {
        const msSinceReal = firedStat ? Date.now() - firedStat.lastSeenAt : Infinity
        try {
          appendFileSync(debugLogPath(),
            `[${new Date().toISOString()}] KA_FIRE_PARTIAL_REWRITE pid=${process.pid} ${RUNTIME_IDENTITY} lineage=${best.lineageKey} cr=${cr} cw=${cw} keptHead=${cr} rewroteTail=${cw} msSinceRealRequest=${msSinceReal === Infinity ? 'never' : Math.round(msSinceReal / 1000) + 's'} — head survived, tail paid for again\n`)
        } catch { /* logging best-effort */ }
        try {
          this.config.onPartialRewrite?.({
            lineageKey: best.lineageKey,
            role: best.role,
            cacheRead: cr,
            cacheWrite: cw,
            msSinceLastRealRequest: msSinceReal,
            at: Date.now(),
            sentBody: best.body,
            snapshotTokens: best.inputTokens,
          })
        } catch { /* observer best-effort */ }
      }
      if (cw > EVICTION_CW_THRESHOLD && cr < cw * EVICTION_CR_RATIO_MAX) {
        try {
          appendFileSync(debugLogPath(),
            `[${new Date().toISOString()}] KA_FIRE_EVICTION_DETECTED pid=${process.pid} ${RUNTIME_IDENTITY} cw=${cw} cr=${cr} ratio=${(cr/cw).toFixed(3)} — disarming to prevent cascade\n`)
        } catch { /* logging best-effort */ }
        // Trip the SHARED fleet breaker — but ONLY for a genuine server-side
        // eviction of the PRIMARY lineage. A stale SECONDARY prefix (an old
        // sub-agent / superseded prefix) cold-writing is routine per-session
        // cleanup, NOT a fleet signal — and it ALWAYS satisfies the
        // "msSinceLastRealRequest > interval" test (that's what makes it stale),
        // so without the role gate a lone stale lineage would trip the breaker
        // and cascade-disarm healthy sibling sessions (2026-06-04: 56 trips / 16
        // sessions overnight). Also: a recent real request on the primary slides
        // the prefix locally (user-authorized rewrite) → also not a fleet signal.
        try {
          const msSinceLastRealRequest = firedStat ? Date.now() - firedStat.lastSeenAt : Infinity
          // A RE-BUY is the signal, not a single loss. Losing a cache is
          // ordinary and the right answer is to buy it back — measured
          // 2026-08-20: nine lineages cold-wrote across the day and every one
          // of the nine had its purchase read back on the next fire, so buying
          // during an eviction worked every time. Holding the fleet on a single
          // loss therefore bought nothing and only delayed warmth, which is the
          // objection the founder raised the same evening and which the numbers
          // upheld. What WOULD justify a hold is a lineage writing again having
          // just paid — that is a provider throwing purchases away, and it has
          // not been seen once. The backstop stays; its bar is now the evidence
          // that would actually warrant it.
          const isRebuy = best.lastFireColdWrote
          best.lastFireColdWrote = true
          if (isRebuy
              && best.provenAlive
              && best.role === 'main'
              && isServerSideEviction({ cacheWrite: cw, cacheRead: cr, msSinceLastRealRequest, intervalMs: this.config.intervalMs })) {
            this.evictionBreaker?.trip(Date.now(), {
              lineageKey: best.lineageKey,
              cacheWrite: cw,
              cacheRead: cr,
            })
          }
        } catch { /* breaker is best-effort; never let it break a fire path */ }
        // Keep this lineage, or let it go? The answer is not "a cold write
        // happened" but "can this engine's cadence KEEP what it just bought".
        // We have paid for a fresh cache; if the next fire lands inside its
        // life, warming preserves a real asset the session will read when it
        // returns. If the next fire lands after it dies, warming is buying the
        // same cache again every interval — which is what made retiring right
        // in the 5-minute-TTL world of 2026-05-18. See decidePostEvictionFate.
        //
        // Whole-session teardown is NOT on the table either way: a stale
        // secondary prefix going cold must never kill the session's healthy
        // primary (the 2026-06-04 eb9b8fcd incident — a disarm there killed a
        // warm 476k primary, which expired overnight into a morning 400).
        const fate = decidePostEvictionFate({
          intervalMs: this.config.intervalMs,
          cacheTtlMs: this.cacheTtlMs,
          safetyMarginMs: this.safetyMarginMs,
          isMain: best.role === 'main',
        })
        if (fate === 'keep-warm') {
          try {
            appendFileSync(debugLogPath(),
              `[${new Date().toISOString()}] KA_EVICTION_KEEP_WARM pid=${process.pid} ${RUNTIME_IDENTITY} lineage=${best.lineageKey} cw=${cw} intervalSec=${Math.round(this.config.intervalMs / 1000)} cacheTtlSec=${Math.round(this.cacheTtlMs / 1000)} — cache just paid for, next fire lands inside its life\n`)
          } catch { /* logging best-effort */ }
          // No bookkeeping needed here: the fire SUCCEEDED (it wrote), so the
          // warm clocks — engine-wide cacheWrittenAt and this lineage's own
          // lastWarmedAt — were both stamped a few lines above, on the success
          // path every fire takes. An extra assignment here would re-set the
          // same value milliseconds later while implying it does something.
          return 'stop'   // end THIS tick: one eviction episode per tick is enough
        }
        this.registry.delete(best.lineageKey)
        this.lastSnapshots.delete(best.lineageKey)  // don't let self-heal re-prime the stale snapshot
        if (this.registry.size === 0) {
          // No healthy lineages remain → fully disarm; re-arms on next real request.
          this.stop()
          try { this.config.onDisarmed?.({ reason: 'cache_evicted_post_fire', at: Date.now() }) } catch {}
        }
        return 'stop'
      }
      // Healthy refresh — the tick loop may proceed to the next eligible lineage.
      return 'ok'
    } catch (err: unknown) {
      this.noteKaError(err)
      const category = classifyError(err)

      // The other half of the invariant — see onFireStart above. Emitted BEFORE
      // the branch below, so a fire that ends in a disarm, a quota pause or a
      // retry chain is counted the same as one that ends in a plain error.
      try {
        this.config.onFireError?.({
          lineageKey: best.lineageKey,
          idleMs: idle,
          status: (err as any)?.status ?? null,
          category,
          message: String((err as any)?.message ?? err),
          durationMs: Date.now() - fireStartedAt,
        })
      } catch {}

      if (category === 'network') {
        // Network fault: don't bang HTTPS against a dead link — wastes time
        // and doesn't help. Jump straight to aggressive TCP probe (cheap).
        // Probe will auto-fire KA once network returns and cache is still alive.
        const cacheAge = Date.now() - this.cacheWrittenAt
        const ttlRemaining = this.cacheTtlMs - cacheAge
        // If cache effectively dead (< safety margin), go to revive-mode
        // so we know when net is back without attempting KA on dead cache.
        const reviveMode = ttlRemaining <= this.safetyMarginMs
        this.onDisarmed('network_error')
        this.startHealthProbe({ reviveMode })
      } else if (category === 'server_transient') {
        const status = (err as any)?.status
        if (status === 429) {
          // Quota-exhausted (NOT generic 5xx). retryChain with 30/60s backoff
          // is futile — quota doesn't return until resetAt (often minutes-hours
          // away). Use smart-pause: keep snapshot if cache will outlive the
          // wait, disarm if not. See handleQuotaRateLimit for the decision.
          this.handleQuotaRateLimit(best, err as any)
        } else {
          // 5xx / 503 / 529 / etc — Anthropic struggling, retry with backoff.
          this.retryChain(best)
        }
      } else if (category === 'auth') {
        // Token issue (401/403) — almost always TRANSIENT: an OAuth token
        // rotating under us, where a single in-flight KA ping lands mid-rotation
        // and 401s while getToken() rebuilds fresh creds on the very next fire.
        //
        // Terminally disarming on the first 401 (the old behaviour) silently
        // abandoned keepalive for the rest of the session → the cache aged out
        // at TTL → the next real user turn hit the rewrite-guard. Incident
        // 2026-06-04: 104 auth-disarms in one day, clustered at token-rotation
        // windows; each one a session that lost its warm cache.
        //
        // Treat auth exactly like a server_transient 5xx: retry with TTL-aware
        // backoff. retryChain rebuilds Authorization from a fresh getToken() on
        // every attempt (line ~1667), so a rotated token is picked up and the
        // cache is saved. A GENUINE revoke keeps 401ing and exhausts the budget
        // → auth_retry_exhausted disarm that KEEPS the warm snapshot and retries
        // on the escalating REARM ladder until the TTL runs dry (founder
        // directive 2026-06-12 — a 20-min upstream 401 wave must not kill warm
        // caches). Capped at KA_AUTH_MAX_RETRIES per chain: a token rotation
        // recovers within a few attempts; a real revoke costs a handful of
        // token-free 401s per ladder slot, bounded by the TTL.
        //
        // Frozen-replay fall-through (re-login-revoke incident 2026-07-23): if
        // this fire replayed a FROZEN org-switch-pending token, the 401 proves it
        // is dead (expired or, on a native re-login to the held org, REVOKED).
        // Thaw the freeze BEFORE the retry so the chain + all later fires rebuild
        // auth from getToken() → the served org's CURRENT token — instead of
        // replaying the dead frozen token to auth_retry_exhausted → disarm, which
        // an idle held session can never escape (no real request to clear it).
        this.thawOrgSwitchPendingOnAuth(best.lineageKey)
        // Force-on-401 backstop (H3): before the retry chain, ask the owner to
        // force-refresh THIS session's served-org token (per-org cooldown +
        // revoke classification live there). retryChain then rebuilds
        // Authorization from a fresh getToken() and picks up the new token.
        await this.runAuthErrorBackstop()
        this.retryChain(best, 0, KA_AUTH_MAX_RETRIES, /* probeOnExhaust */ false)
      } else {
        // Permanent (400, malformed request, etc). Don't retry.
        this.logClearDiag('permanent_error', { category, errStatus: (err as any)?.status, errMessage: (err as any)?.message?.slice(0, 200) })
        this.clearRegistry()
        this.onDisarmed('permanent_error')
      }
      // Every caught category above is engine-wide (disarm / quota-pause /
      // retry-scheduled) — stop the tick; do not fire further lineages now.
      return 'stop'
    } finally {
      this.inFlight = false
      this.abortController = null
      this.inFlightLineageKey = null
    }
  }

  /**
   * Diagnostic logger — call BEFORE registry.clear() to capture exact
   * state at the moment of disarm. Enables post-mortem analysis without
   * needing to reproduce the incident.
   *
   * Writes to claude-max-debug.log with grep-friendly tag KA_CLEAR_DIAG.
   * Includes every variable that gates a clear() decision.
   */
  private logClearDiag(reason: string, extra?: Record<string, unknown>): void {
    try {
      const cacheAge = this.cacheWrittenAt > 0 ? Date.now() - this.cacheWrittenAt : -1
      const ttlRemaining = this.cacheTtlMs - cacheAge
      const idleMs = Date.now() - this.lastActivityAt
      const realIdleMs = Date.now() - this.lastRealActivityAt
      const fields = {
        reason,
        cacheAgeMs: cacheAge,
        cacheTtlMs: this.cacheTtlMs,
        ttlRemainingMs: ttlRemaining,
        safetyMarginMs: this.safetyMarginMs,
        idleMs,
        realIdleMs,
        regSize: this.registry.size,
        inFlight: this.inFlight,
        cacheWrittenAt: this.cacheWrittenAt,
        lastActivityAt: this.lastActivityAt,
        lastRealActivityAt: this.lastRealActivityAt,
        ...extra,
      }
      const line = Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(' ')
      appendFileSync(debugLogPath(),
        `[${new Date().toISOString()}] KA_CLEAR_DIAG pid=${process.pid} ${RUNTIME_IDENTITY} ${line}\n`)
    } catch { /* logging best-effort */ }
  }

  /**
   * Smart quota-exhaustion handler — invoked when upstream returns 429.
   *
   * The classic retryChain (with 30/60s backoff) is wrong for 429: quota
   * doesn't return until `resetAt` (often minutes to hours away). Retrying
   * before reset burns input tokens AND eats into the cache's remaining
   * TTL with zero chance of success.
   *
   * Decision (foundation: user's "fastest marker" rule):
   *
   *   cacheDiesAt = cacheWrittenAt + cacheTtlMs - safetyMargin
   *   resetAtMs   = err.resetAt × 1000  (Anthropic header is epoch seconds)
   *
   *   if cacheDiesAt >= resetAtMs:
   *     PAUSE — cache will outlive quota wait; replay after reset hits
   *     cache_read (cheap). Stop the tick timer, schedule wake at
   *     resetAt + jitter. Real request (notifyRealRequestStart) also wakes.
   *
   *   if cacheDiesAt < resetAtMs:
   *     DISARM — quota wait > cache lifetime; replay after reset would be
   *     a cold cache_write (~80K-500K tokens, see body-dump analysis).
   *     Better to drop and let the next real request prime a fresh snapshot.
   *
   *   if no resetAt available:
   *     Fall back to retryChain — preserves existing behavior so any future
   *     server-side regression doesn't make things strictly worse.
   */
  private handleQuotaRateLimit(
    entry: { body: string; headers: Record<string, string>; model: string; inputTokens: number; lineageKey: string },
    err: { resetAt?: number | null; retryAfterSec?: number | null; quotaEvidence?: { source: string; util5h: number | null; reset5hAt: number | null; util7d: number | null; reset7dAt: number | null } },
  ): void {
    const now = Date.now()

    // Resolve resetAtMs from either anthropic-ratelimit-unified-reset (epoch sec)
    // or the standard `retry-after` header (delta-seconds from now).
    let resetAtMs: number | null = null
    if (err.resetAt && err.resetAt > 0) {
      resetAtMs = err.resetAt * 1000
    } else if (err.retryAfterSec && err.retryAfterSec > 0) {
      resetAtMs = now + err.retryAfterSec * 1000
    }

    // 🔴 КЭШ НЕ ОХЛАЖДАЕТСЯ БЕЗ ЯВНОГО ПОКАЗАНИЯ (слово фаундера 07.12.2026). Срок, взятый по умолчанию
    // (`fallback_5h_reset`: ни одно окно не у предела, retry-after нет), — догадка, а не слово поставщика;
    // снимать по нему прогрев нельзя. Снятие допустимо только по названному сроку: retry-after или окно
    // у предела. Иначе — как «срока нет»: повтор с оглядкой на жизнь кэша.
    if (err.quotaEvidence?.source === 'fallback_5h_reset') {
      resetAtMs = null
    }

    if (resetAtMs === null) {
      // No reset hint from upstream — fall back to retry-chain (existing
      // behaviour). 429 with no headers should be rare; if it becomes common
      // we'll see retry_exhausted disarms in the wild and revisit.
      this.logClearDiag('quota_429_no_reset_hint', {
        retryAfterSec: err.retryAfterSec ?? null,
        resetAt: err.resetAt ?? null,
      })
      this.retryChain(entry)
      return
    }

    const cacheDiesAt = this.cacheWrittenAt + this.cacheTtlMs - this.safetyMarginMs
    const waitMs = resetAtMs - now

    if (cacheDiesAt < resetAtMs) {
      // Cache won't survive — disarm now, save the cold cache_write that would
      // happen on next fire after reset.
      const ev = err.quotaEvidence
      const decision: Record<string, number> = {
        cacheDiesInMs: cacheDiesAt - now,
        quotaResetsInMs: waitMs,
        gapMs: resetAtMs - cacheDiesAt,
        cacheTtlMs: this.cacheTtlMs,
        // 🔴 ЧЕМ ПОДКРЕПЛЕНО РЕШЕНИЕ (07.12.2026): без показаний окон срок был голым числом, и по
        // нему нельзя было сказать, прав ли прогрев. Числа, не строки: detail — Record<string, number>.
        ...(ev ? {
          sourceCode: ({ retry_after: 1, window_5h: 2, window_7d: 3, fallback_5h_reset: 4, none: 0 } as Record<string, number>)[ev.source] ?? -1,
          ...(ev.util5h !== null ? { util5h: ev.util5h } : {}),
          ...(ev.reset5hAt !== null ? { reset5hInMs: ev.reset5hAt * 1000 - now } : {}),
          ...(ev.util7d !== null ? { util7d: ev.util7d } : {}),
          ...(ev.reset7dAt !== null ? { reset7dInMs: ev.reset7dAt * 1000 - now } : {}),
        } : {}),
        ...(err.retryAfterSec ? { retryAfterSec: err.retryAfterSec } : {}),
      }
      this.logClearDiag('quota_outlives_cache', decision)
      this.clearRegistry()
      // The same numbers ride the durable event, not only the debug file.
      // Measured 2026-09-03 over 67 real disarms: the quota outlived the cache
      // by 1.1h at the closest and 3.3h at the median — not one call was near
      // the line. That result is what makes the morning re-cache arithmetic
      // rather than a bug, and it was only provable because the numbers still
      // existed. One more log rotation and it would not have been.
      this.onDisarmed('quota_outlives_cache', decision)
      return
    }

    // PAUSE — stop tick timer + abort in-flight, schedule wake at resetAt+jitter.
    // Jitter: 0-30s to avoid thundering herd across N parallel sessions all
    // waking at the same resetAt.
    if (this.timer) { clearInterval(this.timer); this.timer = null }
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null }
    this.abortController?.abort()
    this.inFlight = false

    const jitterMs = Math.floor(Math.random() * 30_000)
    const wakeMs = waitMs + jitterMs
    this.quotaPauseUntil = resetAtMs + jitterMs

    this.logClearDiag('quota_paused', {
      cacheDiesInMs: cacheDiesAt - now,
      quotaResetsInMs: waitMs,
      wakeInMs: wakeMs,
      jitterMs,
      regSize: this.registry.size,
    })

    this.quotaPauseTimer = setTimeout(() => {
      this.quotaPauseTimer = null
      this.quotaPauseUntil = null
      // Resume timer — next tick will evaluate normally (cache might be near
      // TTL by now → tick's existing 'cache_expired_during_sleep' branch will
      // disarm cleanly if so; otherwise next idle threshold triggers a fire
      // and a successful 200 confirms quota is back).
      this.logClearDiag('quota_resumed_by_timer', {
        cacheAgeMs: this.cacheWrittenAt > 0 ? Date.now() - this.cacheWrittenAt : -1,
      })
      this.startTimer()
    }, wakeMs)
    if (this.quotaPauseTimer && typeof this.quotaPauseTimer === 'object' && 'unref' in this.quotaPauseTimer) {
      (this.quotaPauseTimer as any).unref()
    }
  }

  /**
   * Meet a tripped fleet breaker: HOLD if this session's cache outlives the
   * cooldown, DISARM if it does not.
   *
   * The hold mirrors the quota pause a few methods below — same problem shape
   * (an upstream condition that clears on its own), so the same answer: keep
   * the snapshot, stop the tick timer, come back on a timer. What it must NOT
   * do is what it used to: drop the snapshot and wait for a real request that
   * an idle session will never make.
   */
  private handleEvictionBreakerTripped(): void {
    const now = Date.now()
    const cooldownRemainingMs = this.evictionBreaker?.cooldownRemainingMs(now) ?? 0
    const cacheAgeMs = this.cacheWrittenAt > 0 ? now - this.cacheWrittenAt : -1
    const action = decideBreakerAction({
      cooldownRemainingMs,
      cacheAgeMs,
      cacheTtlMs: this.cacheTtlMs,
      safetyMarginMs: this.safetyMarginMs,
    })

    if (action === 'disarm') {
      try {
        appendFileSync(debugLogPath(),
          `[${new Date().toISOString()}] KA_DISARM_EVICTION_BREAKER pid=${process.pid} ${RUNTIME_IDENTITY} regSize=${this.registry.size} cooldownRemainingSec=${Math.round(cooldownRemainingMs / 1000)} cacheAgeSec=${Math.round(cacheAgeMs / 1000)} — cache cannot survive the hold; disarming\n`)
      } catch { /* logging best-effort */ }
      this.logClearDiag('eviction_breaker_tripped', {
        cooldownRemainingMs,
        cacheAgeMs,
        cacheTtlMs: this.cacheTtlMs,
      })
      this.clearRegistry()
      this.stop()
      try { this.config.onDisarmed?.({ reason: 'eviction_breaker_tripped', at: now }) } catch {}
      return
    }

    // Already holding — the timer owns the wake; do not restack it every tick.
    if (this.evictionHoldUntil !== null) return

    // Jitter 0-30s so N sessions do not all resume in the same second (same
    // reason the quota pause jitters).
    const jitterMs = Math.floor(Math.random() * 30_000)
    const holdMs = cooldownRemainingMs + jitterMs

    if (this.timer) { clearInterval(this.timer); this.timer = null }
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null }
    this.abortController?.abort()
    this.inFlight = false
    this.evictionHoldUntil = now + holdMs

    try {
      appendFileSync(debugLogPath(),
        `[${new Date().toISOString()}] KA_HOLD_EVICTION_BREAKER pid=${process.pid} ${RUNTIME_IDENTITY} regSize=${this.registry.size} holdSec=${Math.round(holdMs / 1000)} cacheAgeSec=${Math.round(cacheAgeMs / 1000)} — snapshot KEPT, resuming by timer\n`)
    } catch { /* logging best-effort */ }
    this.logClearDiag('eviction_hold_began', { holdMs, cacheAgeMs, jitterMs, regSize: this.registry.size })
    try { this.config.onHeld?.({ reason: 'eviction_breaker_tripped', at: now, holdMs, regSize: this.registry.size }) } catch {}

    this.evictionHoldTimer = setTimeout(() => {
      this.evictionHoldTimer = null
      this.evictionHoldUntil = null
      // Resume normal cadence. The next tick re-evaluates everything: if the
      // breaker is still tripped we hold again, and if the cache aged past TTL
      // meanwhile the tick's own expiry branch disarms cleanly.
      this.logClearDiag('eviction_hold_resumed_by_timer', {
        cacheAgeMs: this.cacheWrittenAt > 0 ? Date.now() - this.cacheWrittenAt : -1,
      })
      this.startTimer()
    }, holdMs)
    if (this.evictionHoldTimer && typeof this.evictionHoldTimer === 'object' && 'unref' in this.evictionHoldTimer) {
      (this.evictionHoldTimer as any).unref()
    }
  }

  /** Wake from an eviction hold early — a real request supersedes the wait. */
  private wakeFromEvictionHold(): void {
    if (!this.evictionHoldTimer && this.evictionHoldUntil === null) return
    if (this.evictionHoldTimer) {
      clearTimeout(this.evictionHoldTimer)
      this.evictionHoldTimer = null
    }
    const heldUntil = this.evictionHoldUntil
    this.evictionHoldUntil = null
    this.logClearDiag('eviction_hold_resumed_by_real_request', {
      holdRemainingMs: heldUntil ? heldUntil - Date.now() : -1,
    })
    this.startTimer()
  }

  /**
   * Wake from quota-pause early. Called from notifyRealRequestStart: if a real
   * user request arrived, upstream is reachable from the consumer side, so
   * either quota has recovered or the consumer will get a fresh 429 themselves
   * (and we'll re-enter pause on next KA attempt). Either way: clear the
   * pause and resume normal cadence.
   */
  private wakeFromQuotaPause(): void {
    if (!this.quotaPauseTimer && this.quotaPauseUntil === null) return
    if (this.quotaPauseTimer) {
      clearTimeout(this.quotaPauseTimer)
      this.quotaPauseTimer = null
    }
    const pausedUntil = this.quotaPauseUntil
    this.quotaPauseUntil = null
    this.logClearDiag('quota_resumed_by_real_request', {
      pauseRemainingMs: pausedUntil ? pausedUntil - Date.now() : -1,
    })
    this.startTimer()
  }

  /**
   * Dedicated retry chain for transient keepalive failures.
   * Uses setTimeout with exact delays from cacheWrittenAt — no drift.
   */
  private retryChain(
    entry: { body: string; headers: Record<string, string>; model: string; inputTokens: number; lineageKey: string },
    attemptIndex = 0,
    // Max attempts for THIS chain. Defaults to the full retry budget (5xx/network
    // transients). Auth (401/403) passes KA_AUTH_MAX_RETRIES — a token rotation
    // clears in <~10s so a handful of retries recovers it, while a genuine revoke
    // gives up fast instead of burning the whole 13-step budget on doomed 401s.
    maxAttempts = this.retryDelaysMs.length,
    // Chain origin marker. Transient (5xx/network) chains pass true; auth
    // (401/403) chains pass false. BOTH keep the snapshot on exhaustion while
    // the TTL has headroom (escalating REARM ladder retries the fire); the flag
    // now only picks the disarm reason — 'retry_exhausted' (network-probed) vs
    // 'auth_retry_exhausted' (no TCP probe: the link is fine, the token isn't).
    probeOnExhaust = true,
  ): void {
    const budget = Math.min(maxAttempts, this.retryDelaysMs.length)
    if (attemptIndex >= budget) {
      // Founder directive 2026-06-12: keep the cache + registry for EVERY
      // failure class as long as the TTL has headroom and recovery has a
      // chance. The old auth path (probeOnExhaust=false) cleared the registry
      // here, so the probe's re-fire gate (registry.size > 0) found nothing to
      // revive after a transient 401 wave — warm caches with 31 min TTL left
      // died for good. Now: auth and transient exhausts both keep the snapshot
      // and retry on the escalating REARM ladder; only a cache that cannot
      // survive to the next slot is cleared. A genuine revoke keeps 401ing
      // through the ladder and falls out when the TTL runs dry — bounded, and
      // each doomed 401 costs no tokens.
      const ttlRemaining = this.cacheTtlMs - (Date.now() - this.cacheWrittenAt)
      const reason = probeOnExhaust ? 'retry_exhausted' : 'auth_retry_exhausted'
      this.logClearDiag(reason, {
        attemptIndex, budget, retryDelaysMsLen: this.retryDelaysMs.length,
        errStatus: this.lastKaError?.status ?? null,
        errMessage: this.lastKaError?.message ?? null,
      })
      if (ttlRemaining <= this.safetyMarginMs) {
        this.clearRegistry()
      } else {
        this.scheduleRearm()
      }
      this.onDisarmed(reason)
      return
    }

    const cacheAge = Date.now() - this.cacheWrittenAt
    const ttlRemaining = this.cacheTtlMs - cacheAge
    const nextDelay = this.retryDelaysMs[attemptIndex]!

    // CACHE SAFETY MARGIN: increased from 5s → 15s (2025-04).
    // Rationale: network latency on KA request can add 1-10s unpredictably.
    // If we fire at TTL-5s and network hiccups by 6s, we'd land AFTER TTL
    // expiry → Anthropic would treat our request as cache-miss and create
    // a fresh one (~70k tokens cache_write = wasted quota).
    // 15s margin gives headroom for slow networks + DNS lookup + handshake.
    if (ttlRemaining < nextDelay + this.safetyMarginMs) {
      // CRITICAL INVARIANT: KA must NEVER cache_write.
      //
      // The reason here is honest *only* when cache truly aged out via TTL.
      // For the common case where retry was scheduled because of a transient
      // server failure (5xx/AbortError fall-through) and we already burned
      // most of the TTL waiting for retries, emit a more accurate reason so
      // diagnosis isn't misled into thinking the cache silently expired.
      //
      // Heuristic: if cacheAge > TTL/2 the user-visible behaviour is the
      // same (KA stops), but the *cause* is the retry budget colliding with
      // the natural TTL boundary, not idle expiry. We tag it distinctly.
      const reason = cacheAge < this.cacheTtlMs / 2
        ? 'retry_budget_exceeds_ttl'  // server failures consumed too much of the window
        : 'cache_ttl_exhausted'        // genuine TTL boundary hit
      // DIAGNOSTIC: capture the EXACT comparison values that triggered this.
      // If reason='retry_budget_exceeds_ttl' fires when ttlRemaining is
      // genuinely large (incident 2026-05-06T23:01:50 had cacheAgeSec=1694
      // ttlSec=3600 yet trigger fired), this log will show whether
      // cacheTtlMs, safetyMarginMs, nextDelay, or cacheWrittenAt held
      // unexpected values at the trigger moment.
      this.logClearDiag(reason, {
        cmpLeft: ttlRemaining,
        cmpRight: nextDelay + this.safetyMarginMs,
        nextDelayMs: nextDelay,
        attemptIndex,
        retryDelaysMsRaw: JSON.stringify(this.retryDelaysMs),
      })
      this.clearRegistry()
      this.onDisarmed(reason)
      return
    }

    this.retryTimer = setTimeout(async () => {
      this.retryTimer = null

      // JIT owner-alive check before retry — consumer PID may have died
      // between scheduled retry and fire time.
      try {
        if (!this.isOwnerAlive()) {
          this.logClearDiag('owner_dead', { ownerCheck: 'retry' })
          this.clearRegistry()
          this.stop()
          this.onDisarmed('owner_dead')
          return
        }
      } catch {}

      // Re-check: if a real request happened since we started retrying, stop.
      if (this.lastRealActivityAt > this.cacheWrittenAt) {
        return
      }

      const ageNow = Date.now() - this.cacheWrittenAt
      if (ageNow > this.cacheTtlMs - this.safetyMarginMs) {
        this.logClearDiag('cache_ttl_expired_mid_retry', { ageNowMs: ageNow })
        this.clearRegistry()
        this.onDisarmed('cache_ttl_expired_mid_retry')
        return
      }

      this.inFlight = true
      try {
        const body = JSON.parse(entry.body) as Record<string, unknown>
        const budgetTokens = (body.thinking as any)?.budget_tokens ?? 0
        body.max_tokens = budgetTokens > 0 ? budgetTokens + 1 : 1
        const usePendingAuth = this.orgSwitchPending.has(entry.lineageKey) && !!entry.headers.Authorization
        const authValue = usePendingAuth
          ? entry.headers.Authorization!
          : `Bearer ${await this.getToken()}`
        const headers = { ...entry.headers, Authorization: authValue }
        this.lastFireToken = authValue.startsWith('Bearer ') ? authValue.slice(7) : authValue

        const controller = new AbortController()
        this.abortController = controller

        // Как и в основном выстреле: ошибка посреди потока или поток без завершения — неудача,
        // а не прогрев (см. tick, «Ошибка посреди потока»).
        let sawStop = false
        for await (const event of this.doFetch(body, headers, controller.signal)) {
          if (event.type === 'message_stop') sawStop = true
          else if (event.type === 'error') throw event.error
        }
        if (!sawStop) throw new Error('keepalive retry ended without message_stop — nothing was warmed')

        this.lastActivityAt = Date.now()
        this.cacheWrittenAt = Date.now()
        this.resetRearmState()  // successful retry-fire ends the fault episode
      } catch (err: unknown) {
        this.noteKaError(err)
        const category = classifyError(err)

        if (category === 'network') {
          // Same logic as tick(): network-level error in retry → go straight
          // to TCP probe, don't waste more HTTPS attempts on a dead link.
          this.inFlight = false
          this.abortController = null
          const ttlRemaining = this.cacheTtlMs - (Date.now() - this.cacheWrittenAt)
          const reviveMode = ttlRemaining <= this.safetyMarginMs
          this.onDisarmed('network_error_mid_retry')
          this.startHealthProbe({ reviveMode })
          return
        }

        if (category === 'server_transient') {
          this.inFlight = false
          this.abortController = null
          const status = (err as any)?.status
          if (status === 429) {
            // 429 arriving mid-retry-chain: same smart-pause as in tick().
            // Don't keep retrying — wait for resetAt or disarm if cache won't survive.
            this.handleQuotaRateLimit(entry, err as any)
            return
          }
          this.retryChain(entry, attemptIndex + 1, maxAttempts, probeOnExhaust)
          return
        } else if (category === 'auth') {
          // A repeat 401/403 mid-retry: the rotation is still settling (or this
          // is a genuine revoke). Keep retrying with a fresh getToken() each
          // attempt; the chain's maxAttempts cap (KA_AUTH_MAX_RETRIES for an
          // auth-originated chain) bounds it — a real revoke never clears and
          // falls out as retry_exhausted (TTL-safe), never an unbounded loop.
          this.inFlight = false
          this.abortController = null
          // Frozen-replay fall-through (2026-07-23): a mid-retry 401 on a still-
          // frozen lineage means the snapshot token is dead — thaw so the next
          // retry rebuilds auth from getToken() (the served org's current token),
          // never looping on a revoked frozen token.
          this.thawOrgSwitchPendingOnAuth(entry.lineageKey)
          // Force-on-401 backstop (H3) — cooldown-gated in the owner, so a
          // sequential retry against a dead refresh_token doesn't re-hammer.
          await this.runAuthErrorBackstop()
          this.retryChain(entry, attemptIndex + 1, maxAttempts, probeOnExhaust)
          return
        } else {
          this.logClearDiag('permanent_error_mid_retry', {
            category,
            attemptIndex,
            errStatus: (err as any)?.status,
            errMessage: (err as any)?.message?.slice(0, 200),
          })
          this.clearRegistry()
          this.onDisarmed('permanent_error_mid_retry')
        }
      } finally {
        this.inFlight = false
        this.abortController = null
      }
    }, nextDelay)
  }

  /**
   * Called when KA fire logic decides to "disarm" (stop firing) without
   * killing the interval timer. Timer remains cheap+unref'd, becomes no-op
   * with empty registry, and auto-resumes on next real request.
   */
  /**
   * @param detail  Numbers the DECISION rested on, carried on the event itself.
   *   🔴 WHY THIS PARAMETER EXISTS, MEASURED 2026-09-03. A disarm is the moment
   *   a session's warm context is written off; the durable journal recorded
   *   THAT it happened and never HOW MUCH or HOW CLOSE the call was. The
   *   numbers went only to `logClearDiag`, i.e. to ~/.claude/claude-max-debug.log
   *   — a file that rotates in about two days. Asked "what did last night's
   *   quota storm cost the fleet", I found 67 disarms in the journal with no
   *   figures, and had to reconstruct them from a rotated debug file that was
   *   one rotation away from being gone. Twice on the way I nearly published a
   *   wrong conclusion from that absence. A decision whose evidence outlives it
   *   by 48 hours is not observable; put the evidence on the decision.
   */
  private onDisarmed(reason: string, detail?: Record<string, number>): void {
    this.abortController?.abort()
    this.abortController = null
    this.inFlight = false
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    // NOTE: intentionally NOT calling clearInterval(timer).
    // Surface the last KA error alongside the reason — only when it is fresh
    // (same fault episode, <10 min) so a stale error from hours ago is never
    // attributed to an unrelated disarm.
    const err = this.lastKaError && Date.now() - this.lastKaError.at < 600_000 ? this.lastKaError : null
    try {
      this.config.onDisarmed?.({
        reason, at: Date.now(),
        errStatus: err?.status ?? null,
        errMessage: err?.message ?? null,
        ...(detail ? { detail } : {}),
      })
    } catch {}

    // Layer 2: start network health probe on any network-related disarm.
    // Escalating intervals [5s, 5s, 10s, 10s, 20s, ...] — fast reaction if
    // network blip is short enough to save the cache; slower as TTL depletes.
    //
    // Two modes:
    //   a) cache-alive (ttlRemaining > safety margin): probe to save cache —
    //      on TCP success fire KA immediately.
    //   b) revive-mode (cache dead but fault is network): probe to detect
    //      when network returns. No KA fire on success (cache is dead) —
    //      engine sits idle waiting for next real request.
    //
    // Note: 'network_error' callers start their own probe explicitly with
    // correct mode, so don't double-start here — we only cover legacy
    // reason codes from retryChain/tick fall-throughs.
    const networkReasons = new Set([
      'retry_exhausted',
      'cache_ttl_exhausted',
      'cache_ttl_expired_mid_retry',
      'retry_budget_exceeds_ttl',
    ])
    if (networkReasons.has(reason) && !this.healthProbeTimer) {
      const cacheAge = Date.now() - this.cacheWrittenAt
      const ttlRemaining = this.cacheTtlMs - cacheAge
      const reviveMode = ttlRemaining <= this.safetyMarginMs
      this.startHealthProbe({ reviveMode })
    }
  }

  /**
   * Schedule the next post-exhaust fire attempt. Called ONLY from the
   * retry-exhaust path with a still-warm cache: keeps the registry, sets the
   * hold window (gating ticks and probe re-fires), and arms a timer that
   * retries via tick().
   *
   * TTL sensitivity (founder directive 2026-06-12): the cadence adapts to how
   * close the cache is to dying —
   *
   *   timeToDeath > endgameWindow (5m): escalating ladder 30s→10m, clamped so
   *     a long slot never leapfrogs the endgame (it lands AT the endgame
   *     boundary instead);
   *   timeToDeath ≤ endgameWindow (5m): every 30s — dense recovery pressure;
   *   timeToDeath ≤ finalWindow (1m):   every 5s — last-minute push;
   *   hard stop at cacheDiesAt − safeEdge (10s): NO fire may start past it.
   *
   * The safe edge is an EXTRA buffer on top of safetyMarginMs (already inside
   * cacheDiesAt): local vs server clock skew must never let a "rescue" fire
   * land past the true TTL and silently cold-write the prefix. Only when even
   * a squeezed final attempt cannot fit before the edge does the registry
   * clear (`rearm_outlives_ttl`) — better a lost cache than a gambled rewrite.
   */
  private scheduleRearm(): void {
    const now = Date.now()
    const cacheDiesAt = this.cacheWrittenAt + this.cacheTtlMs - this.safetyMarginMs
    const hardStopAt = cacheDiesAt - this.rearmSafeEdgeMs
    const timeToDeath = cacheDiesAt - now

    let delay: number
    let mode: 'ladder' | 'endgame' | 'final'
    if (timeToDeath <= this.rearmFinalWindowMs) {
      mode = 'final'
      delay = this.rearmFinalIntervalMs
    } else if (timeToDeath <= this.rearmEndgameWindowMs) {
      mode = 'endgame'
      delay = this.rearmEndgameIntervalMs
    } else {
      mode = 'ladder'
      delay = this.rearmDelaysMs[Math.min(this.rearmAttempt, this.rearmDelaysMs.length - 1)]!
      // Never leapfrog the endgame: a slot longer than the time until the
      // endgame boundary is clamped to land exactly at it.
      const tillEndgame = timeToDeath - this.rearmEndgameWindowMs
      if (delay > tillEndgame) delay = Math.max(tillEndgame, REARM_MIN_DELAY_MS)
    }

    // Hard stop: the fire must START before the safe edge.
    if (now + delay > hardStopAt) {
      delay = hardStopAt - now
      if (delay < REARM_MIN_DELAY_MS) {
        // Even a squeezed final attempt cannot start safely — the cache dies
        // first. Retire it (the only branch that gives up).
        this.logClearDiag('rearm_outlives_ttl', {
          rearmAttempt: this.rearmAttempt, mode, timeToDeathMs: timeToDeath,
        })
        this.clearRegistry()
        return
      }
    }

    this.rearmAttempt++
    this.rearmHoldUntil = now + delay
    if (this.rearmTimer) clearTimeout(this.rearmTimer)
    this.rearmTimer = setTimeout(() => {
      this.rearmTimer = null
      this.rearmHoldUntil = 0
      void this.tick().catch((e) => this.logAsyncReject('tick@rearm', e))
    }, delay)
    if (this.rearmTimer && typeof this.rearmTimer === 'object' && 'unref' in this.rearmTimer) {
      (this.rearmTimer as any).unref()
    }
    try {
      appendFileSync(debugLogPath(),
        `[${new Date().toISOString()}] KA_REARM_SCHEDULED pid=${process.pid} ${RUNTIME_IDENTITY} attempt=${this.rearmAttempt} mode=${mode} delaySec=${Math.round(delay / 1000)} regSize=${this.registry.size} ttlRemainingSec=${Math.round(timeToDeath / 1000)}\n`)
    } catch { /* logging best-effort */ }
  }

  /** A fire succeeded or a real request landed — the fault episode is over. */
  private resetRearmState(): void {
    this.rearmAttempt = 0
    this.rearmHoldUntil = 0
    if (this.rearmTimer) { clearTimeout(this.rearmTimer); this.rearmTimer = null }
    this.lastKaError = null
  }

  /** Record the upstream error a KA fire / retry attempt just hit (status +
   *  truncated message) — feeds the exhaust diag and onDisarmed payload. */
  private noteKaError(err: unknown): void {
    try {
      const e = err as { status?: unknown; message?: unknown } | null
      this.lastKaError = {
        status: typeof e?.status === 'number' ? e.status : null,
        message: String((e?.message as string | undefined) ?? err).slice(0, 200),
        at: Date.now(),
      }
    } catch { /* observability must never break the fire path */ }
  }

  // ────────────────────────────────────────────────────────────
  // Layer 2 — Network health probe (TCP-only, non-billable)
  // ────────────────────────────────────────────────────────────

  /**
   * Aggressive TCP health probe to api.anthropic.com:443.
   * Uses escalating intervals [5s, 5s, 10s, 10s, 20s, 20s, 30s, 30s, ...] —
   * hits fast first (cache is precious, network blip may be short) and
   * ramps down when cache approaches TTL death.
   *
   * TCP-only: no tokens burned. On reconnect detection, triggers KA tick
   * if cache is still alive (>10s TTL remaining).
   *
   * Caller passes `restartRegistry` when network fault happened with cache
   * presumed dead — probe still runs so that on reconnect we can signal
   * `network_revived` → caller may want to try 1 KA fire to see if the
   * cache miraculously survived (very rare but free to check).
   */
  private startHealthProbe(opts: { reviveMode?: boolean } = {}): void {
    if (this.healthProbeTimer) return
    this.healthProbeAttempt = 0
    const prevState = this.networkState
    this.networkState = 'degraded'
    if (prevState !== 'degraded') {
      try { this.config.onNetworkStateChange?.({ from: prevState, to: 'degraded', at: Date.now() }) } catch {}
    }

    const scheduleNext = () => {
      const intervals = this.healthProbeIntervalsMs
      const idx = Math.min(this.healthProbeAttempt, intervals.length - 1)
      const delay = intervals[idx]!
      this.healthProbeTimer = setTimeout(probe, delay)
      if (this.healthProbeTimer && typeof this.healthProbeTimer === 'object' && 'unref' in this.healthProbeTimer) {
        (this.healthProbeTimer as any).unref()
      }
    }

    const probe = async () => {
      this.healthProbeTimer = null
      this.healthProbeAttempt++

      const cacheAge = Date.now() - this.cacheWrittenAt
      // "Dead" = cache is past TTL - safety margin. Even if technically
      // still alive for a few seconds, firing would risk landing AFTER
      // expiry (network latency adds unpredictable 1-10s).
      const cacheDead = cacheAge >= (this.cacheTtlMs - this.safetyMarginMs)

      // Stop probing when cache is dead AND we're not in revive-mode
      // (revive-mode wants to know ASAP when network returns so next real
      // request doesn't hang on ConnectionRefused).
      if (cacheDead && !opts.reviveMode) {
        this.stopHealthProbe()
        return
      }

      // Hard stop: 10+ failed probes even in revive-mode = give up, wait
      // for user-initiated real request to break the silence.
      if (this.healthProbeAttempt > this.healthProbeIntervalsMs.length) {
        this.stopHealthProbe()
        return
      }

      let ok = false
      try {
        const { connect } = await import('node:net')
        await new Promise<void>((resolve, reject) => {
          const sock = connect({ host: ANTHROPIC_API_HOST, port: 443 })
          const t = setTimeout(() => {
            sock.destroy()
            reject(new Error('timeout'))
          }, this.healthProbeTimeoutMs)
          sock.once('connect', () => {
            clearTimeout(t)
            sock.end()
            resolve()
          })
          sock.once('error', (e) => {
            clearTimeout(t)
            reject(e)
          })
        })
        ok = true
      } catch {
        ok = false
      }

      if (!ok) {
        scheduleNext()
        return
      }

      // Network is back.
      this.stopHealthProbe()
      const prev = this.networkState
      this.networkState = 'healthy'
      try { this.config.onNetworkStateChange?.({ from: prev, to: 'healthy', at: Date.now() }) } catch {}

      const ttlLeft = this.cacheTtlMs - (Date.now() - this.cacheWrittenAt)

      if (this.registry.size > 0 && ttlLeft > this.safetyMarginMs) {
        // Cache still alive with safety margin → fire KA immediately.
        // Note: we check SAFETY_MARGIN (not just >0) because fire itself
        // takes time — if we're within margin, tick() would just disarm anyway.
        void this.tick().catch((e) => this.logAsyncReject('tick@network-recovered', e))
      }
      // If cache is dead or registry empty — do nothing. Engine stays in
      // post-disarm state, waiting for next real request from user which
      // will prime a new snapshot.
    }

    // First probe runs immediately (fastest reaction to network blip).
    void probe().catch((e) => this.logAsyncReject('health-probe', e))
  }

  private stopHealthProbe(): void {
    if (this.healthProbeTimer) {
      clearTimeout(this.healthProbeTimer)
      this.healthProbeTimer = null
    }
    this.healthProbeAttempt = 0
  }

  /**
   * Sink for fire-and-forget async rejections. A `void this.tick()` /
   * `void probe()` that rejects (e.g. a transient null-deref or upstream
   * throw during network recovery) would otherwise surface as a global
   * `unhandledRejection` with no stack and no context. Route it here so it
   * is contained + diagnosable instead of polluting the process-level handler.
   */
  private logAsyncReject(tag: string, e: unknown): void {
    try {
      const err = e as { message?: string; stack?: string } | null
      const msg = err?.message ?? String(e)
      const stack = (err?.stack ?? '').split('\n').slice(0, 4).join(' | ')
      appendFileSync(debugLogPath(),
        `[${new Date().toISOString()}] KA_ASYNC_REJECT pid=${process.pid} ${RUNTIME_IDENTITY} tag=${tag} msg=${msg} stack=${stack}\n`)
    } catch { /* logging best-effort */ }
  }

  // ────────────────────────────────────────────────────────────
  // Debug snapshot writer
  // ────────────────────────────────────────────────────────────

  /**
   * Снять с ДЕРЕВА всё, что нужно отладочной записи, в момент приёма запроса.
   *
   * Раньше это делалось при завершении и требовало держать дерево до тех пор.
   * Здесь дерево ещё в руках у вызывающего, поэтому снимок обходится в счёт
   * длин и три коротких хеша, а не в лишнюю копию тела.
   */
  private buildSnapshotMeta(model: string, body: Record<string, unknown>): Record<string, unknown> {
    try {
      const msgs = body.messages as { role: string; content: unknown }[]
      const sys = body.system
      const tools = body.tools as unknown[] | undefined
      const sysStr = typeof sys === 'string' ? sys : JSON.stringify(sys)
      return {
        model,
        messages: msgs?.length ?? 0,
        tools: tools?.length ?? 0,
        sysHash: createHash('md5').update(sysStr ?? '').digest('hex').slice(0, 8),
        sysLen: (sysStr ?? '').length,
        firstMsg: msgs?.[0] ? {
          role: msgs[0].role,
          contentLen: JSON.stringify(msgs[0].content).length,
          contentHash: createHash('md5').update(JSON.stringify(msgs[0].content)).digest('hex').slice(0, 8),
        } : null,
        lastMsg: msgs?.length ? {
          role: msgs[msgs.length - 1].role,
          contentLen: JSON.stringify(msgs[msgs.length - 1].content).length,
        } : null,
        toolsHash: tools?.length ? createHash('md5').update(
          JSON.stringify((tools as { name?: string }[]).map(t => t.name ?? '').join(','))
        ).digest('hex').slice(0, 8) : null,
      }
    } catch {
      // Отладочная запись не смеет ломать приём запроса.
      return { model }
    }
  }

  /**
   * Записать отладочный снимок: готовые поля с приёма + расход, известный
   * только при завершении. Тело пишется СТРОКОЙ как есть — разбирать его
   * ради красивых отступов значило бы вернуть ту самую работу, ради которой
   * всё это и затевалось.
   */
  private writeSnapshotDebug(meta: Record<string, unknown>, usage: TokenUsage, bodyJson: string): void {
    try {
      const snapshotDir = join(homedir(), '.claude', 'snapshots')
      mkdirSync(snapshotDir, { recursive: true })

      // Rotate: delete files older than configured TTL. MUST recurse into the
      // `bodies/` subdir — a non-recursive sweep left full-body dumps there
      // unpruned (they accumulated to hundreds of MB while the top-level meta
      // files rotated correctly). Recurse: prune old files at every level,
      // never unlink the directories themselves.
      try {
        const cutoff = Date.now() - KeepaliveEngine.SNAPSHOT_TTL_MS
        const sweep = (dir: string): void => {
          for (const f of readdirSync(dir)) {
            const fpath = join(dir, f)
            const st = statSync(fpath)
            if (st.isDirectory()) { sweep(fpath); continue }
            if (st.mtimeMs < cutoff) unlinkSync(fpath)
          }
        }
        sweep(snapshotDir)
      } catch { /* rotation best-effort */ }

      this.snapshotCallCount++
      const full: Record<string, unknown> = {
        ts: new Date().toISOString(),
        pid: process.pid,
        callNum: this.snapshotCallCount,
        ...meta,
        usage: {
          input: usage.inputTokens ?? 0,
          cacheRead: usage.cacheReadInputTokens ?? 0,
          cacheWrite: usage.cacheCreationInputTokens ?? 0,
        },
      }

      const filename = `${process.pid}-${Date.now()}.json`
      writeFileSync(join(snapshotDir, filename), JSON.stringify(full, null, 2) + '\n')

      if (KeepaliveEngine.DUMP_BODY || this.snapshotCallCount <= 3) {
        const dumpDir = join(snapshotDir, 'bodies')
        mkdirSync(dumpDir, { recursive: true })
        const dumpFile = `${process.pid}-call${this.snapshotCallCount}-${Date.now()}.json`
        writeFileSync(join(dumpDir, dumpFile), bodyJson + '\n')
      }
    } catch { /* debug logging must never crash */ }
  }

  // ────────────────────────────────────────────────────────────
  // Introspection (for tests / diagnostics)
  // ────────────────────────────────────────────────────────────

  /** @internal — for test inspection */
  get _registry(): ReadonlyMap<string, RegistryEntry> {
    return this.registry
  }

  /** @internal — drive one tick directly (tests only). */
  async _tick(): Promise<void> {
    return this.tick()
  }

  /** @internal — per-lineage idle clocks (for tests). */
  get _lineageStats(): ReadonlyMap<string, { lastSeenAt: number; lastWarmedAt: number }> {
    return this.lineageStats
  }

  /** @internal — for test inspection */
  get _timer(): ReturnType<typeof setInterval> | null { return this.timer }

  /** Готов ли движок греть эту сессию прямо сейчас (есть живые снимки веток). */
  get armed(): boolean { return this.registry.size > 0 }

  /**
   * 🔴 СОСТОЯНИЕ ТЕПЛА ДЛЯ ВНЕШНИХ ЧИТАТЕЛЕЙ (15.11.2026, запрос владельца dsh).
   *
   * Соседняя служба держала письма агенту, потому что видела «6 часов без вызова модели»:
   * её счётчик считал только НАСТОЯЩИЕ ходы, а наши успешные прогревы шли каждые 27.5 мин
   * (замер: 13 выстрелов за 5.5 ч, ни одного пропуска). Два разных явления читались как одно.
   *
   * Здесь — ОДНО число, которое отвечает на их вопрос «до какого момента кэш тёплый»:
   * `lastWarmedAt` ставится и настоящим ходом (кэш доказан), и успешным прогревом
   * (тот же штамп, см. `lastWarmedAt = Date.now()` на успехе выстрела). Срок берётся у САМОЙ
   * СВЕЖЕЙ ветки с метками, а не из настроек: у веток он разный (час в рабочем режиме,
   * пять минут на коротком), и чтение общего срока уже один раз приводило к ошибке.
   *
   * `null` — не ноль: ветки без единого подтверждения не имеют «тёплого до».
   */
  get _warmth(): { model: string | null; lastWarmedAt: number | null; cacheWrittenAt: number | null; ttlMs: number; armed: boolean } {
    // lineageStats advances on request start, even for an eventual 429.
    // The model, successful usage timestamp and TTL must belong to one branch.
    let newest: RegistryEntry | null = null
    for (const e of this.lastSnapshots.values()) {
      const at = typeof e.cacheWrittenAt === 'number' ? e.cacheWrittenAt : 0
      const bestAt = newest && typeof newest.cacheWrittenAt === 'number' ? newest.cacheWrittenAt : 0
      if (!newest || at > bestAt) newest = e
    }
    const branchTtl = newest && typeof newest.cacheTtlMs === 'number' && newest.cacheTtlMs > 0 ? newest.cacheTtlMs : null
    return {
      model: newest?.model ?? null,
      lastWarmedAt: newest?.confirmedWarmAt ?? null,
      cacheWrittenAt: newest && typeof newest.cacheWrittenAt === 'number' ? newest.cacheWrittenAt : null,
      ttlMs: branchTtl ?? this.cacheTtlMs,
      armed: this.registry.size > 0,
    }
  }

  /** @internal — for test inspection */
  get _config() { return this.config }

  /** @internal — for test inspection (per-consumer override audit) */
  get _cacheTtlMs(): number { return this.cacheTtlMs }
  get _cacheTtlOverridden(): boolean { return this.cacheTtlOverridden }
  get _cacheTtlObservedLocked(): boolean { return this.cacheTtlObservedLocked }

  /** @internal — for test inspection */
  get _lastKnownCacheTokensByModel(): ReadonlyMap<string, number> { return this.lastKnownCacheTokensByModel }

  /** @internal — mutable internal state getters/setters for test inspection */
  _setLastRealActivityAt(v: number): void { this.lastRealActivityAt = v }
  _setCacheWrittenAt(v: number): void { this.cacheWrittenAt = v }
  /** @internal — for tests: pin ONE lineage's own cache clock. The engine-wide
   *  `_setCacheWrittenAt` cannot express the case this exists for — one branch
   *  dead while a neighbour is fresh — which is exactly how the spend hid. */
  _setLineageCacheWrittenAt(key: string, v: number): void {
    const e = this.registry.get(key)
    if (e) e.cacheWrittenAt = v
  }
  /** @internal — for tests: pin a registry entry's role. Role classification is
   *  not what a provenance test is about, and letting it decide silently is how
   *  such a test passes for the wrong reason. */
  _setLineageRole(key: string, role: AgentRole): void {
    const e = this.registry.get(key)
    if (e) e.role = role
  }

  /** @internal — for tests: age every lineage's warm clock by `ms`, the only
   *  way to make a lineage fire-eligible without faking wall time. */
  /** @internal — состарить ОДНУ ветку (простой считается по её собственным часам). */
  _ageLineage(key: string, ms: number): void {
    const st = this.lineageStats.get(key)
    if (st) { st.lastWarmedAt -= ms; st.lastSeenAt -= ms }
  }
  _ageLineages(ms: number): void {
    for (const st of this.lineageStats.values()) {
      st.lastWarmedAt -= ms
      st.lastSeenAt -= ms
    }
    this.lastActivityAt -= ms
  }
  get _cacheWrittenAt(): number { return this.cacheWrittenAt }
  get _safetyMarginMs(): number { return this.safetyMarginMs }
  /** @internal — the CLAMPED fire interval actually in force. */
  get _intervalMs(): number { return this.config.intervalMs }
  _setPendingSnapshot(model: string, body: Record<string, unknown>, headers: Record<string, string>): void {
    const key = lineageKey(body)
    const ownScan = detectCacheTtlFromBody(body)
    this.pendingSnapshots.set(key, {
      model,
      body: JSON.stringify(body),
      headers,
      role: 'main',
      hasAnyCacheControl: ownScan.hasAnyCacheControl,
      cacheTtlMs: ownScan.minTtlMs,
      debugMeta: this.buildSnapshotMeta(model, body),
    })
    this._legacyPendingLineage = key
  }

  /** @internal — for test inspection (smart-pause state) */
  get _quotaPauseTimer(): ReturnType<typeof setTimeout> | null { return this.quotaPauseTimer }
  get _quotaPauseUntil(): number | null { return this.quotaPauseUntil }

  /** @internal — post-exhaust re-arm state (for tests). */
  get _rearm(): { attempt: number; holdUntil: number; timerArmed: boolean } {
    return { attempt: this.rearmAttempt, holdUntil: this.rearmHoldUntil, timerArmed: this.rearmTimer !== null }
  }

  /** @internal — for test invocation of the smart-pause handler */
  _testHandleQuotaRateLimit(
    entry: { body: string; headers: Record<string, string>; model: string; inputTokens: number; lineageKey: string },
    err: { resetAt?: number | null; retryAfterSec?: number | null },
  ): void {
    this.handleQuotaRateLimit(entry, err)
  }

  /** Notify the consumer (best-effort) that the KA registry was mutated —
   *  used to trigger cross-restart persistence. Never throws. */
  private notifyRegistryChanged(): void {
    try { this.config.onRegistryChange?.() } catch { /* never break a fire/request */ }
  }

  /** Clear the registry + notify — the disarm/reload/evict mutation path. */
  private clearRegistry(): void {
    this.registry.clear()
    // A cleared registry has no snapshot to warm-old; drop any org-switch window
    // (e.g. the old token 401'd → auth-disarm cleared the registry here).
    this.orgSwitchPending.clear()
    // Every clear defaults to non-self-heal-eligible (terminal). reload() opts
    // back IN afterwards — it is the only re-primeable clear.
    this.selfHealEligible = false
    this.notifyRegistryChanged()
  }

  /**
   * Self-heal: re-prime the registry from the last-known snapshots when a LIVE
   * idle session's snapshot was dropped by a re-primeable clear (reload). Gated
   * so a dead (PID gone) or expired (cache past TTL) session is never
   * resurrected. Returns true if it re-primed. Called from tick() when the
   * registry is empty.
   */
  private trySelfHeal(): boolean {
    if (!this.selfHealEligible || this.lastSnapshots.size === 0) return false
    try { if (!this.isOwnerAlive()) return false } catch { /* assume alive */ }
    if (this.cacheWrittenAt <= 0) return false
    const cacheAge = Date.now() - this.cacheWrittenAt
    if (cacheAge >= this.cacheTtlMs - this.safetyMarginMs) return false // cache too old to keep alive
    for (const [k, entry] of this.lastSnapshots) this.registry.set(k, entry)
    this.notifyRegistryChanged()
    try {
      appendFileSync(debugLogPath(),
        `[${new Date().toISOString()}] KA_SELF_HEAL pid=${process.pid} ${RUNTIME_IDENTITY} reprimed=${this.lastSnapshots.size} cacheAgeSec=${Math.round(cacheAge / 1000)} — live idle session re-warmed without a real request\n`)
    } catch { /* logging best-effort */ }
    return true
  }

  /**
   * Reconstruct armed state from a persisted snapshot (ka-snapshot-store.ts).
   * Called ONCE on a fresh engine, before any real request: repopulates the
   * registry + timing scalars and starts the tick, leaving the engine
   * indistinguishable from one armed by a real request. From the first tick
   * onward every existing layer (owner-alive gate, wake-from-sleep TTL
   * recheck, network/429 handling) runs unmodified. Never throws.
   *
   * The caller (ProxyClient) is responsible for having decided, via
   * `assessRevival`, that this snapshot's cache is still warm enough — revive()
   * trusts that decision and does not re-check liveness here.
   */
  revive(state: PersistedEngineState): void {
    try {
      // Fresh-engine guard — never revive over a live/armed engine.
      if (this.registry.size > 0 || this.timer) return
      if (!state || !Array.isArray(state.registry) || state.registry.length === 0) return

      this.cacheWrittenAt = state.cacheWrittenAt
      // Seed BOTH activity clocks to the warm-up time: a revived engine whose
      // cache is already aging then fires its first KA promptly (idle is
      // measured from cacheWrittenAt) instead of waiting a full interval.
      this.lastActivityAt = state.cacheWrittenAt
      this.lastRealActivityAt = state.cacheWrittenAt
      this.lastObservedTtlMs = state.lastObservedTtlMs ?? null
      this.ttlEverObserved = !!state.ttlEverObserved
      // Keep the (already wire-downlocked) TTL — never let SSOT raise a TTL the
      // wire proved shorter. Take the stricter of the two; over-fire is safe.
      if (Number.isFinite(state.cacheTtlMs) && state.cacheTtlMs > 0) {
        this.cacheTtlMs = Math.min(this.cacheTtlMs, state.cacheTtlMs)
      }
      if (state.cacheTtlObservedLocked) this.cacheTtlObservedLocked = true
      this.lastKnownCacheTokensByModel = new Map(
        Object.entries(state.lastKnownCacheTokensByModel ?? {}),
      )
      for (const e of state.registry) {
        if (!e || typeof e.lineageKey !== 'string') continue
        this.registry.set(e.lineageKey, {
          // Снимки на диске от прежних версий держат тело ДЕРЕВОМ; новые —
          // строкой. Принимаем обе формы: иначе первая же выкатка стёрла бы
          // прогрев у всех живых сессий разом, а это ровно то, ради чего
          // персистентность и существует.
          body: typeof e.body === 'string' ? e.body : JSON.stringify(e.body),
          headers: { ...e.headers },
          model: e.model,
          lineageKey: e.lineageKey,
          role: e.role as AgentRole,
          inputTokens: e.inputTokens,
          hasCacheControl: e.hasCacheControl,
          provenAlive: false,   // resurrected — nothing has proven it yet
          // Воскрешённая ветка берёт СВОЁ сохранённое время записи. Общее
          // время сессии — это время самой свежей ветки: отдать его всем значило
          // омолодить мёртвые и купить их первым же выстрелом после перезапуска
          // (замер 30.09.2026, PersistedRegistryEntry.cacheWrittenAt). Снимки
          // прежних версий своих часов не несут — для них остаётся общее время,
          // иначе ближайшая выкатка оставила бы без прогрева все сессии разом.
          cacheWrittenAt: typeof e.cacheWrittenAt === 'number' && e.cacheWrittenAt > 0
            ? e.cacheWrittenAt
            : state.cacheWrittenAt,
          cacheTtlMs: typeof e.cacheTtlMs === 'number' && e.cacheTtlMs > 0 ? e.cacheTtlMs : null,
          lastFireColdWrote: false,
        })
        if (typeof e.lastWarmedAt === 'number' && e.lastWarmedAt > 0 && !this.lineageStats.has(e.lineageKey)) {
          // Своё время простоя: иначе ветка считается простаивающей от общего
          // lastActivityAt и попадает под выстрел вместе со всеми.
          const seen = typeof e.lastSeenAt === 'number' && e.lastSeenAt > 0 ? e.lastSeenAt : e.lastWarmedAt
          this.lineageStats.set(e.lineageKey, {
            firstSeenAt: typeof e.firstSeenAt === 'number' && e.firstSeenAt > 0 ? e.firstSeenAt : seen,
            lastSeenAt: seen,
            lastWarmedAt: e.lastWarmedAt,
            maxToolCount: 0,
            resumedAfterIdle: false,
          })
        }
      }
      if (this.registry.size > 0) {
        this.notifyRegistryChanged()
        this.startTimer()
      }
    } catch (e) {
      // "No KA until a real request" is not the harmless sentence it looks
      // like: an IDLE session makes no requests — that is what idle means — so
      // for the population keepalive exists to serve, a failure here means no
      // keepalive EVER, and the agent wakes hours later into a full cold
      // rewrite. Measured 2026-08-19, the same shape from a different cause:
      // 14 sessions disarmed at once, none of them ever came back.
      //
      // So a failed revive says so. It still never throws — the caller's other
      // sessions must revive regardless.
      try {
        appendFileSync(debugLogPath(),
          `[${new Date().toISOString()}] KA_REVIVE_FAILED pid=${process.pid} ${RUNTIME_IDENTITY} lineages=${state?.registry?.length ?? 'na'} err=${e instanceof Error ? e.message : String(e)} — this session will NOT be kept warm until a real request arrives\n`)
      } catch { /* logging best-effort */ }
    }
  }

  /**
   * Serialise the armed state for cross-restart persistence (see
   * ka-snapshot-store.ts). Returns `null` when the engine holds no snapshot
   * worth persisting (registry empty — disarmed or never armed). Never throws.
   */
  serializeState(): PersistedEngineState | null {
    try {
      if (this.registry.size === 0) return null
      return {
        cacheWrittenAt: this.cacheWrittenAt,
        cacheTtlMs: this.cacheTtlMs,
        cacheTtlOverridden: this.cacheTtlOverridden,
        cacheTtlObservedLocked: this.cacheTtlObservedLocked,
        lastObservedTtlMs: this.lastObservedTtlMs,
        ttlEverObserved: this.ttlEverObserved,
        lastKnownCacheTokensByModel: Object.fromEntries(this.lastKnownCacheTokensByModel),
        registry: Array.from(this.registry.values()).map((e) => ({
          // Свои часы и свой срок ветки — см. PersistedRegistryEntry.cacheWrittenAt.
          cacheWrittenAt: e.cacheWrittenAt,
          cacheTtlMs: e.cacheTtlMs,
          ...(() => {
            const st = this.lineageStats.get(e.lineageKey)
            return st ? { lastSeenAt: st.lastSeenAt, lastWarmedAt: st.lastWarmedAt, firstSeenAt: st.firstSeenAt } : {}
          })(),
          body: e.body,
          // Credentials are NEVER written to disk. The header is rebuilt from
          // getToken() on every fire anyway, so persisting it bought nothing and
          // cost this: measured 2026-08-20, 31 lineages held a live
          // `Bearer sk-ant-…` in ~/.claude-local/proxy-ka-snapshots.json, a
          // 47 MB file readable by every user on the machine, inside a
          // world-writable directory.
          headers: stripCredentials(e.headers),
          model: e.model,
          lineageKey: e.lineageKey,
          role: e.role,
          inputTokens: e.inputTokens,
          hasCacheControl: e.hasCacheControl,
        })),
      }
    } catch {
      return null
    }
  }
}
