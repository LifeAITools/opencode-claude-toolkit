/**
 * SignalWire adapter over @kiberos/signal-wire-core.
 *
 * Drop-in replacement for the internal SignalWire class in signal-wire.ts.
 * Same public API (provider.ts call sites unchanged), same constructor shape,
 * but internally delegates rule evaluation to the canonical Core engine.
 *
 * Translation helpers live in signal-wire-translate.ts (ADR-0007 LOC budget).
 */

import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync, renameSync } from 'fs'
import { homedir } from 'os'
import { join, dirname } from 'path'
import {
  Pipeline,
  FileBackend,
  EmitterRegistry,
  validateRuleSet,
  getBundledRulesPath,
  CORE_VERSION,
  CORE_SOURCE_HASH,
  coreIdentityTag,
  contextToEvent,
  translateLegacyRules,
  HARNESS,
  lifeTraceFromEnv,
  DaemonEvaluator,
  defaultStateDir,
  DaemonUnavailableError,
  rpcSocketPath,
  type LifeTraceConfig,
  type Rule as CoreRule,
  type SignalWireEvent,
  type EmitResult,
  type SignalWireContext,
  type HookEvent,
} from '@kiberos/signal-wire-core'

import type { WakeEvent } from './wake-types'
import type { SessionSpend } from './session-spend'
import type { ProviderQuota } from './provider-quota'
import { readGoActiveAccountOrg, readGoQuotaPool, readGoQuotaStatusWindows } from './provider-go-usage'
import { readUnifiedQuota } from './provider-unified-quota'

/**
 * Model context window SSOT (mirrors @life-ai-tools/claude-code-sdk/src/models.ts).
 *
 * Inlined here (not imported) because @kiberos signal-wire adapter has no
 * runtime dep on claude-code-sdk — adding one would create a circular
 * dependency (claude-code-sdk → opencode-claude → opencode-signal-wire).
 *
 * KEEP IN SYNC with claude-code-sdk/src/models.ts when models change. Drift
 * here causes contextPercent miscalculation → premature session wrap-up
 * (bug 2026-05-13: every Claude model was assumed 200K → 1M-window models
 * computed 5× inflated contextPercent → agents winding up at ~15% real use).
 */
const MODEL_CONTEXT_WINDOW: Record<string, number> = {
  // Opus 4.x — 1M context (beta)
  'claude-opus-4-8': 1_000_000,
  'claude-opus-4-7': 1_000_000,
  'claude-opus-4-6': 1_000_000,
  // Sonnet 4.6 — 1M context
  'claude-sonnet-4-6': 1_000_000,
  // Haiku 4.5 — 200K context
  'claude-haiku-4-5-20251001': 200_000,
}

/** Resolve the context window for a model id. Returns undefined if unknown. */
function resolveContextWindow(modelId: string): number | undefined {
  if (MODEL_CONTEXT_WINDOW[modelId]) return MODEL_CONTEXT_WINDOW[modelId]
  const lower = modelId.toLowerCase()
  // Substring match — handles dated suffixes like "claude-opus-4-7-20251115"
  for (const [id, window] of Object.entries(MODEL_CONTEXT_WINDOW)) {
    if (lower.includes(id) || id.includes(lower)) return window
  }
  // Family-level fallback for models not in table — be optimistic about
  // window size (1M for Opus/Sonnet families) to avoid false-positive
  // premature-wrap-up. Only Haiku gets the smaller window.
  if (/haiku/i.test(modelId)) return 200_000
  if (/(opus-4|sonnet-4|opus-5|sonnet-5)/i.test(modelId)) return 1_000_000
  if (/(opus|sonnet)/i.test(modelId)) return 200_000 // older opus/sonnet (3.x)
  return undefined
}

// ─── Adapter identity SSOT ────────────────────────────────
// Bumped when this file's behavior changes, independent of Core version.
const ADAPTER_VERSION = '1.0.0' as const
const ADAPTER_MTIME: string = new Date().toISOString()
const ADAPTER_ID = `sw-adapter-opencode-claude v${ADAPTER_VERSION}@${ADAPTER_MTIME.slice(11, 19)}`

const LOG_FILE = join(homedir(), '.claude', 'signal-wire-debug.log')

function swLog(msg: string): void {
  const line = `[${new Date().toISOString()}] ${coreIdentityTag()} [${ADAPTER_ID}] ${msg}\n`
  try { appendFileSync(LOG_FILE, line) } catch {}
}

/** Emit adapter identity line ONCE per process on first construction. */
let adapterBannerEmitted = false
function emitAdapterBanner(rulesLoaded: number, rulesPath: string | undefined, decidedBy: 'server' | 'local'): void {
  if (adapterBannerEmitted) return
  adapterBannerEmitted = true
  // Include process-identification info so multiple opencode instances can be
  // distinguished in the shared log file:
  //   pid                  — OS process
  //   ppid                 — parent (helps spot Task-tool sub-agents)
  //   argv0                — what binary is running
  //   cwd                  — working dir (often differentiates instances)
  //   OPENCODE_*           — opencode-supplied env (instance id, session id)
  // Grep recipe: `grep ADAPTER_BANNER ~/.claude/signal-wire-debug.log`
  const env = process.env
  const sessionEnv = env.OPENCODE_SESSION_ID || env.OPENCODE_SESSION_SLUG || '?'
  const instanceEnv = env.OPENCODE_AGENT_INSTANCE_ID || '?'
  swLog(`ADAPTER_BANNER pid=${process.pid} ppid=${process.ppid ?? '?'} cwd=${process.cwd()} session_env=${sessionEnv} instance_env=${instanceEnv} core=${CORE_SOURCE_HASH} decided_by=${decidedBy} ${decidedBy === 'server' ? 'fallback_copy_rules' : 'rules_loaded'}=${rulesLoaded} rules_path=${rulesPath ?? '(unset)'}`)
}

// ─── Hot-reload rules store ────────────────────────────────
//
// Architecturally: pull-based lazy check. Each public evaluate/emit call first
// calls maybeReload(); it's a cheap no-op when less than HOT_RELOAD_INTERVAL_MS
// has passed. Fingerprint = (mtimeMs, size) catches both normal edits and
// `git checkout` restoring same mtime with different content.
//
// Validate-before-swap: new rules parsed + validated into a separate array
// then atomically re-assigned. If validation fails, keep the old array and
// log. Bump fingerprint anyway so we don't retry a broken file every 2s.

const HOT_RELOAD_INTERVAL_MS = 2000

interface Fingerprint { mtimeMs: number; size: number }

class RulesStore {
  private rules: CoreRule[]
  private translatedLegacy: CoreRule[] = []
  private readonly path: string
  private readonly platform: string
  private readonly registry: EmitterRegistry
  private lastFingerprint: Fingerprint | null = null
  private lastCheckMs: number = 0
  private readonly onSwap: (newRules: CoreRule[]) => void
  /**
   * Set of disabled rule IDs that are CURRENTLY accepted by validateRuleSet
   * (i.e. _minCoreVersion either absent or ≤ this engine's version) and would
   * therefore become live the moment operator flips enabled=true.
   *
   * We log RULES_ELIGIBLE_FOR_ENABLE only when this set CHANGES (rule moves
   * from "rejected by gate" → "would-be-loaded if enabled"). Without the
   * transition check we'd spam the log on every 2s hot-reload tick.
   */
  private eligibleForEnable: Set<string> = new Set()

  constructor(opts: {
    path: string
    platform: string
    registry: EmitterRegistry
    onSwap: (newRules: CoreRule[]) => void
  }) {
    this.path = opts.path
    this.platform = opts.platform
    this.registry = opts.registry
    this.onSwap = opts.onSwap
    this.rules = this.loadFromDisk().rules
  }

  getRules(): CoreRule[] { return this.rules }
  getPath(): string { return this.path }

  private loadFromDisk(): { rules: CoreRule[]; fingerprint: Fingerprint | null } {
    if (!existsSync(this.path)) {
      return { rules: [], fingerprint: null }
    }
    let stat: ReturnType<typeof statSync>
    try { stat = statSync(this.path) } catch { return { rules: [], fingerprint: null } }
    const fp: Fingerprint = { mtimeMs: stat.mtimeMs, size: stat.size }
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8'))
      const legacy = (raw.rules ?? []) as unknown[]
      const canonical = translateLegacyRules(legacy)
      // CRITICAL (v1.2): pass _minCoreVersion through to validateRuleSet so
      // the engine version gate fires. Without this, an updated rules.json
      // requiring a newer core would silently load in older engines and
      // unknown predicates would be ignored → unconditional fires with
      // empty templates (the v0.2.0 bug we're fixing).
      const minCoreVersion = typeof raw._minCoreVersion === 'string' ? raw._minCoreVersion : undefined
      const result = validateRuleSet({ rules: canonical, _minCoreVersion: minCoreVersion }, this.registry)
      if (result.rejectedCount > 0) {
        // Surface rejection reasons in adapter log — operators tail this to
        // diagnose "why aren't my rules firing".
        const sampled = result.rejected.slice(0, 5).map(r => `${r.id ?? '?'}: ${r.reason}`).join('; ')
        swLog(`RULES_LOAD_REJECTED count=${result.rejectedCount}/${canonical.length} samples="${sampled}"`)
      }
      this.translatedLegacy = canonical
      this.lastFingerprint = fp
      // Seed initial eligibility snapshot so first hot-reload diff is correct
      // (otherwise everything-disabled would log as a transition on first
      // post-startup reload).
      this.detectEligibilityTransitions(legacy, raw._minCoreVersion)
      return { rules: result.rules, fingerprint: fp }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      swLog(`RULES_LOAD_FAIL path=${this.path} error="${msg}"`)
      this.lastFingerprint = fp
      return { rules: [], fingerprint: fp }
    }
  }

  /** Call before every evaluate. Cheap no-op when interval hasn't elapsed. */
  maybeReload(): { reloaded: boolean; error?: string } {
    const now = Date.now()
    if (now - this.lastCheckMs < HOT_RELOAD_INTERVAL_MS) return { reloaded: false }
    this.lastCheckMs = now

    if (!existsSync(this.path)) return { reloaded: false, error: 'rules file missing' }
    let stat: ReturnType<typeof statSync>
    try { stat = statSync(this.path) } catch (e) {
      return { reloaded: false, error: e instanceof Error ? e.message : String(e) }
    }
    const fp: Fingerprint = { mtimeMs: stat.mtimeMs, size: stat.size }
    if (this.lastFingerprint &&
        fp.mtimeMs === this.lastFingerprint.mtimeMs &&
        fp.size === this.lastFingerprint.size) {
      return { reloaded: false }
    }

    // Changed — try to load + validate
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8'))
      const legacy = (raw.rules ?? []) as unknown[]
      const canonical = translateLegacyRules(legacy)
      const minCoreVersion = typeof raw._minCoreVersion === 'string' ? raw._minCoreVersion : undefined
      const result = validateRuleSet({ rules: canonical, _minCoreVersion: minCoreVersion }, this.registry)
      const oldCount = this.rules.length
      // ATOMIC SWAP — but only when validation actually returned rules.
      // If version gate or unknown predicates rejected EVERY rule, we do
      // NOT clear the existing in-memory ruleset (better to keep the
      // older effective set than fall back to empty/unsafe state).
      if (result.rules.length > 0 || result.rejectedCount === 0) {
        this.rules = result.rules
      }
      if (result.rejectedCount > 0) {
        const sampled = result.rejected.slice(0, 5).map(r => `${r.id ?? '?'}: ${r.reason}`).join('; ')
        swLog(`RULES_RELOAD_REJECTED count=${result.rejectedCount}/${canonical.length} samples="${sampled}" keeping-old-rules=${result.rules.length === 0 ? oldCount : 0}`)
      }
      this.translatedLegacy = canonical
      this.lastFingerprint = fp
      this.onSwap(this.rules)
      swLog(`RULES_RELOADED old=${oldCount} new=${this.rules.length} rejected=${result.rejectedCount} mtime=${new Date(fp.mtimeMs).toISOString()}`)

      // ─── Eligibility transition tracking (Step 2 of stabilization plan) ───
      // For each disabled rule in the source file: would it pass validation
      // if we set enabled=true RIGHT NOW on this engine? If yes and it wasn't
      // before, this is a state transition worth surfacing to the operator.
      // No auto-enable — just a single nudge line per transition.
      this.detectEligibilityTransitions(legacy, raw._minCoreVersion)

      return { reloaded: true }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      this.lastFingerprint = fp  // don't retry every 2s
      swLog(`RULES_RELOAD_FAIL error="${msg}" keeping-old-rules=${this.rules.length}`)
      return { reloaded: false, error: msg }
    }
  }

  /**
   * For each disabled rule in source: check whether THIS engine would now
   * accept it if enabled. Emit a single log line per transition (was-blocked
   * → now-eligible). Operators tail signal-wire-debug.log and see when their
   * fleet has rotated enough to safely flip enabled=true.
   *
   * Pure side effect via swLog. Does NOT mutate any rule state. Cheap:
   * only runs on actual rule-file changes (not every tick).
   *
   * Logic:
   *   1. From source rules, take only those with enabled === false
   *   2. For each, ask: would `validateRuleSet` accept it if it were enabled?
   *      (i.e. is _minCoreVersion ≤ CORE_VERSION on this engine?)
   *   3. Compare to last-seen eligibility set; log transitions only.
   */
  private detectEligibilityTransitions(rawRules: unknown[], fileMinCore: unknown): void {
    try {
      const newEligible = new Set<string>()
      // Build a "what would be accepted" probe by enabling every disabled rule
      // and feeding through validateRuleSet on a one-rule-at-a-time basis.
      // Single-rule probes isolate per-rule rejections from file-level gate
      // (which is global). For the file-level gate to be relevant, we still
      // pass it through to validateRuleSet (engine ANDs both gates).
      for (const r of rawRules) {
        if (!r || typeof r !== 'object') continue
        const rule = r as Record<string, unknown>
        if (typeof rule.id !== 'string') continue
        if (rule.enabled !== false) continue // only check currently-disabled rules

        const probe = { ...rule, enabled: true } as unknown as Record<string, unknown>
        const probeCanonical = translateLegacyRules([probe])
        const probeResult = validateRuleSet(
          {
            rules: probeCanonical,
            _minCoreVersion: typeof fileMinCore === 'string' ? fileMinCore : undefined,
          },
          this.registry,
        )
        if (probeResult.rules.length > 0) {
          newEligible.add(rule.id)
        }
      }

      // Diff old vs new — log only transitions
      const becameEligible: string[] = []
      const becameIneligible: string[] = []
      for (const id of newEligible) {
        if (!this.eligibleForEnable.has(id)) becameEligible.push(id)
      }
      for (const id of this.eligibleForEnable) {
        if (!newEligible.has(id)) becameIneligible.push(id)
      }

      for (const id of becameEligible) {
        swLog(
          `RULES_ELIGIBLE_FOR_ENABLE rule=${id} reason=engine_now_satisfies_minCoreVersion ` +
          `hint="rule is currently enabled=false but its _minCoreVersion gate now passes; ` +
          `consider flipping enabled=true after running 'sw-fleet activation' to confirm fleet quorum"`,
        )
      }
      for (const id of becameIneligible) {
        swLog(
          `RULES_NO_LONGER_ELIGIBLE rule=${id} reason=engine_no_longer_satisfies_minCoreVersion ` +
          `hint="probably _minCoreVersion was bumped above this engine's version; rule cannot be enabled here"`,
        )
      }

      this.eligibleForEnable = newEligible
    } catch (e) {
      // Best-effort: never let eligibility tracking break rules reload.
      const msg = e instanceof Error ? e.message : String(e)
      swLog(`ELIGIBILITY_PROBE_FAIL error="${msg}"`)
    }
  }

  /**
   * Atomically persist an updated ruleset to the JSON file. Next hot-reload
   * picks it up within HOT_RELOAD_INTERVAL_MS. Uses tmp + rename for atomicity.
   */
  writeRulesFile(updatedRawRules: unknown[]): void {
    const tmp = `${this.path}.tmp.${process.pid}`
    // Preserve ALL file-level siblings (_meta.hint_wrapper, _minCoreVersion, …)
    // — only the `rules` array is being updated here. Serializing just
    // `{ rules }` was the RECURRING-LOSS bug: every toggleRule() persist dropped
    // the _meta SSOT block (see rules-ssot-integrity.test.ts + schema-gate-ssot
    // .test.ts and the _meta.hint_wrapper_doc warning in the rules file). Read
    // the current envelope and swap only `rules`, keeping key order intact.
    let envelope: Record<string, unknown> = {}
    try {
      const existing = JSON.parse(readFileSync(this.path, 'utf8'))
      if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
        envelope = existing as Record<string, unknown>
      }
    } catch {
      // file missing/corrupt — fall back to a rules-only envelope
    }
    envelope.rules = updatedRawRules
    const payload = JSON.stringify(envelope, null, 2) + '\n'
    writeFileSync(tmp, payload, 'utf8')
    renameSync(tmp, this.path)
    swLog(`RULES_FILE_REWRITTEN rules=${updatedRawRules.length} path=${this.path}`)
  }

  getRawLegacyRules(): unknown[] {
    // Re-read from disk so we have the exact original shape (with 'action',
    // 'events', 'cooldown_minutes', etc.) rather than translated canonical.
    if (!existsSync(this.path)) return []
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8'))
      return (raw.rules ?? []) as unknown[]
    } catch {
      return []
    }
  }
}

// ─── Legacy-surface types (unchanged contract) ─────────────

export type { HookEvent, SignalWireContext } from '@kiberos/signal-wire-core'

export interface SignalWireResult {
  ruleId: string
  hint: string
  execCmd?: string
}

/**
 * Ключ личных правил агента для демона: номер участника SynqTask.
 * `undefined`, если переменной нет или она пустая — «неизвестный» не превращается в ключ.
 */
export function agentKeyFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const v = env.SYNQTASK_AGENT_UUID?.trim()
  return v ? v : undefined
}

export interface SignalWireConfig {
  serverUrl: string
  sessionId: string
  rulesPath?: string
  platform?: string
  maxRulesPerFire?: number
  /**
   * След жизни и привязка сессии к агенту — их ставит конвейер ядра на каждом событии с настоящим
   * номером сессии (договор стыка, часть 5; ядро ≥ 0.16.0). По умолчанию — из окружения пускателя
   * kiberos; тесты передают `attach: false`, чтобы не писать в живой реестр lat-context.
   * `false` — ни следа, ни привязки: разовый `opencode run` не место агента (launch-kind.ts).
   */
  lifeTrace?: LifeTraceConfig | false
  /**
   * Кто решает. По умолчанию (`'auto'`) — СЕРВЕР правил машины, если его сокет есть, а свой набор
   * (`rulesPath`) не задан: слово фаундера 2026-10-02, договор адаптеров v2. `false` — только
   * встроенный конвейер (тесты; переменная OPENCODE_SW_LOCAL=1 делает то же для всего процесса).
   */
  daemon?: 'auto' | false
  /** Подмена сокета для испытаний; по умолчанию — rpcSocketPath() ядра, тот же, что у хука. */
  daemonSocketPath?: string
  /**
   * Корень проекта этого окна opencode (его каталог) — как `CLAUDE_PROJECT_DIR` у хука. По нему
   * сервер находит правила ПАПКИ (`.sw`): без корня клиент не ставит меток папки, и папочные
   * правила у opencode молчат (ядро 0.21.2).
   */
  projectRoot?: string
}

// ─── Adapter ───────────────────────────────────────────────

export class SignalWire {
  private readonly pipeline: Pipeline
  /**
   * 🔴 РЕШАЕТ СЕРВЕР, А НЕ АДАПТЕР (слово фаундера 2026-10-02; договор адаптеров v2). Событие уходит
   * демону signal-wire тем же `sw.evaluate`, что у хука Claude Code: живой набор флота, общее
   * состояние, новое правило действует через секунды без выпуска и перезапуска окна. Замер до
   * перевода: в opencode rules_loaded=95 при 100 в наборе. Встроенный `pipeline` остаётся
   * ОБЪЯВЛЕННЫМ запасным путём: нет сокета вовсе, свой rulesPath, или сервер не ответил на событие.
   */
  private readonly daemon: DaemonEvaluator | null
  private readonly daemonSocket: string
  private readonly registry: EmitterRegistry
  private sessionId: string
  private readonly platform: string
  private readonly maxRulesPerFire: number
  private readonly rulesStore: RulesStore
  private readonly disabledRuleIds = new Set<string>()
  private contextPosition = 0
  /** Cache of last async evaluate result — supports legacy sync `evaluate()`. */
  private lastAsyncResult: SignalWireResult | null = null

  // ─── runtimeMeta state (v1.2) ────────────────────────────
  // Track latest known runtime values to attach to outgoing events. These
  // are updated opportunistically as the adapter sees real activity:
  //   - trackTokens() updates contextPosition (already existed)
  //   - trackModel() updates last seen model id (called from provider.ts on API_REQ)
  //   - trackRateLimit() updates quota util (called from provider.ts on API_RESPONSE)
  // Adapter merges all into runtimeMeta inside getRuntimeMeta() at emit time.
  private lastModel: string | undefined
  private lastQuotaUtil5h: number | undefined
  private lastQuotaUtil7d: number | undefined
  private lastContextWindow: number | undefined
  /** Провайдер текущей модели (`zai-coding-plan`, `anthropic`…) — из ответа opencode. */
  private lastProvider: string | undefined
  /** Окна моделей из каталога opencode, по id модели. */
  private readonly catalogWindows = new Map<string, number>()

  // ─── Diagnostic logging state (added 2026-05-13) ─────────
  // Track last-logged context snapshot to rate-limit CTX_SNAPSHOT lines:
  // only log when something CHANGES (model, window, or contextPercent diff > 1%).
  // Without this, logs would flood — every chat.message event triggers an emit.
  // With it, you get one log line per real state transition + a periodic
  // heartbeat every 60s so silent processes still show up.
  private lastLoggedSnapshot: {
    model?: string
    window?: number
    contextTokens?: number
    contextPercent?: number
    tsMs?: number
  } = {}

  constructor(config: SignalWireConfig) {
    this.sessionId = config.sessionId
    this.platform = config.platform ?? 'opencode'
    this.maxRulesPerFire = config.maxRulesPerFire ?? 3
    this.registry = new EmitterRegistry()

    // Default rules path → canonical SSOT inside @kiberos/signal-wire-core.
    // Consumer (provider.ts) can still override via config.rulesPath for tests.
    const resolvedPath = config.rulesPath ?? getBundledRulesPath()

    this.rulesStore = new RulesStore({
      path: resolvedPath,
      platform: this.platform,
      registry: this.registry,
      onSwap: (newRules) => this.applyRulesToPipeline(newRules),
    })


    const lifeTrace: LifeTraceConfig | undefined = config.lifeTrace === false ? undefined : config.lifeTrace ?? {
      ...lifeTraceFromEnv(HARNESS.OPENCODE),
      onAttach: (r, sid) => swLog(`SESSION_ATTACH status=${r.status} session=${sid} detail="${r.detail}"`),
    }

    this.daemonSocket = config.daemonSocketPath ?? rpcSocketPath()
    const localForced = process.env.OPENCODE_SW_LOCAL === '1'
    const useDaemon = config.daemon !== false && !config.rulesPath && !localForced && existsSync(this.daemonSocket)
    this.daemon = useDaemon
      ? new DaemonEvaluator({
          platform: this.platform,
          socketPath: this.daemonSocket,
          agentName: () => process.env.SYNQTASK_AGENT_ID?.trim() || undefined,
          agentBinding: () => process.env.KIBEROS_BINDING_ID?.trim() || undefined,
          // 🔴 КЛЮЧ ЛИЧНЫХ ПРАВИЛ (07.11.2026). Без него сервер не подмешивает правила ЭТОГО
          // агента: правило, созданное через `signal-wire_rules`, существовало и не вычислялось
          // никогда (класс «правило есть, вычислитель его не видит»). Ключ — номер участника
          // SynqTask, ТОТ ЖЕ, что читает identity-bootstrap.ts. Нет его — нет поля (не пустая строка).
          agentKey: () => agentKeyFromEnv(),
          defaultSessionId: () => (this.sessionId && this.sessionId !== 'unknown' ? this.sessionId : undefined),
          ...(config.projectRoot ? { ownRoot: () => config.projectRoot, cwd: () => config.projectRoot as string } : {}),
          // След жизни — сведение о процессе, пишется на месте; ровно в одном месте, чтобы не двоить.
          lifeTrace,
        })
      : null

    this.pipeline = new Pipeline({
      rules: this.rulesStore.getRules(),
      registry: this.registry,
      // 🔴 СОСТОЯНИЕ КУЛДАУНОВ ПЕРЕЖИВАЕТ ПРОЦЕСС И ЖИВЁТ В ТОМ ЖЕ КОРНЕ, ЧТО У ДЕМОНА (07.11.2026).
      // Было `MemoryBackend`: без демона «раз в час» превращалось в «раз за жизнь процесса».
      // 🔴 КОРЕНЬ БЕРЁТСЯ У ЯДРА, а не свой: два корня — две истории пауз, и при подъёме демона
      // кулдаун сбрасывается (правило сработает сразу после того, как только что сработало).
      // `defaultStateDir()` учитывает `SW_STATE_DIR` — где переопределение есть, пути сходятся сами.
      stateBackend: new FileBackend({ root: defaultStateDir() }),
      sessionId: this.sessionId || 'opencode-claude',
      serverUrl: config.serverUrl,
      lifeTrace: this.daemon ? undefined : lifeTrace,
    })

    // Стартовая строка — после выбора, КТО решает: в режиме сервера число правил относится к
    // запасной копии (на случай, если сервер не ответит), а не к тому, по чему считается ход.
    emitAdapterBanner(this.rulesStore.getRules().length, resolvedPath, this.daemon ? 'server' : 'local')

    // Журнал называет, КТО решает: в режиме сервера локальная копия набора не участвует.
    swLog(this.daemon
      ? `RULES_DECIDED_BY server socket=${this.daemonSocket} — live fleet set, not the installed copy`
      : `SW_DAEMON_ABSENT rules decided LOCALLY by the installed copy (${config.rulesPath ? 'explicit rulesPath' : localForced ? 'OPENCODE_SW_LOCAL=1' : config.daemon === false ? 'daemon:false' : 'no socket at ' + this.daemonSocket}) — new rules arrive only with a release`)
  }

  /** Кто сейчас решает — для журнала, TUI и испытаний. */
  get decidedBy(): 'server' | 'local' { return this.daemon ? 'server' : 'local' }

  /**
   * Одна дверь решения для всех путей (sync/async/hook/external). Сервер не ответил — событие
   * считает встроенный конвейер по установленной копии набора, и это сказано в журнале. Не
   * открываемся вслепую (защитные правила работают и в копии) и не замораживаем агента целиком:
   * отказ каждому вызову на всё время перезапуска демона остановил бы всех агентов opencode разом.
   */
  private async decide(event: SignalWireEvent): Promise<EmitResult[]> {
    if (this.daemon) {
      try {
        return await this.daemon.process(event)
      } catch (e) {
        if (!(e instanceof DaemonUnavailableError)) throw e
        swLog(`SW_DAEMON_UNAVAILABLE type=${event.type} session=${event.sessionId ?? '?'} socket=${this.daemonSocket} reason="${e.message}" — this event decided by the installed copy`)
      }
    }
    return this.pipeline.process(event)
  }

  /** Static identity — exported for introspection/TUI. */
  static readonly identity = {
    adapterVersion: ADAPTER_VERSION,
    adapterId: ADAPTER_ID,
    coreVersion: CORE_VERSION,
    coreHash: CORE_SOURCE_HASH,
  }

  /**
   * Apply a ruleset to the underlying pipeline, respecting the current
   * disabled-rule override set. Called on initial load AND after every
   * hot-reload swap.
   */
  private applyRulesToPipeline(rules: CoreRule[]): void {
    const effective = rules.map(r => ({
      ...r,
      enabled: r.enabled !== false && !this.disabledRuleIds.has(r.id),
    }))
    this.pipeline._setRules(effective)
  }

  // ─── Legacy public API ─────────────────────────────────

  setSdkClient(_client: unknown): void { /* no-op in Core-adapter */ }

  /**
   * Update the bound sessionId after construction.
   *
   * Why this exists: at `server` boot, opencode often delivers
   * `input.sessionID === undefined`, which we floor to `'unknown'` in
   * plugin.ts. That stale value gets baked into the adapter and then
   * leaks into runtimeMeta.sessionId → into hint templates like
   * `<ctx session="{sessionId}" />`, producing `session="unknown"` even
   * after the real session has been bound.
   *
   * Call sites:
   *   - plugin.ts `bindSession()` once the real session id is discovered
   *     (from `session.created`, `findNewSessionByDirectory`, or any
   *     subsequent hook that surfaces `input.sessionID`).
   *   - plugin.ts `chat.message` hook on every fire — chat hooks ALWAYS
   *     carry the authoritative session id, so each turn refreshes any
   *     stale state.
   *
   * Idempotent: no-op when the candidate is empty / `'unknown'` /
   * unchanged. Logs the transition for audit.
   */
  setSessionId(candidate: string | null | undefined): void {
    if (!candidate) return
    if (candidate === 'unknown') return
    if (this.sessionId === candidate) return
    const prev = this.sessionId
    this.sessionId = candidate
    swLog(`SET_SESSION_ID pid=${process.pid} prev=${prev || '?'} new=${candidate}`)
  }

  trackTokens(u: { inputTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number }): void {
    const promptSize = (u.inputTokens ?? 0) + (u.cacheReadInputTokens ?? 0) + (u.cacheCreationInputTokens ?? 0)
    // Угадывание сжатия по падению токенов (<60 %) с локальным сбросом перезарядок удалено
    // 02.10.2026: договор адаптеров v2, часть 4 — «своего счёта у адаптера нет». Сжатие opencode
    // приходит событием `session.compacted` (plugin.ts), и сбрасывает состояние сессии ядро.
    if (promptSize > 0) {
      this.contextPosition = promptSize
      this.pipeline.updateTokens(promptSize)
    }
  }

  getContextPosition(): number { return this.contextPosition }

  /**
   * Update last-seen model id. Called by provider.ts on API_REQ. Used in
   * runtimeMeta for both match predicates ({"match":{"model":"..."}}) and
   * template interpolation ({model} in hint text).
   *
   * Also captures the implicit context window for the model (200k for
   * Claude Opus/Sonnet, 128k for Haiku) — used to compute contextPercent.
   */
  trackModel(modelId: string, providerId?: string): void {
    if (typeof modelId !== 'string' || modelId.length === 0) return
    if (typeof providerId === 'string' && providerId.length > 0) this.lastProvider = providerId
    const prevModel = this.lastModel
    const prevWindow = this.lastContextWindow
    this.lastModel = modelId
    // Use MODEL_CONTEXT_WINDOW (mirror of claude-code-sdk MAX_MODELS) for
    // accurate per-model window size. The old code hardcoded 200K for every
    // model — for 1M-window models (Opus 4.x, Sonnet 4.6) this meant
    // contextPercent was 5× inflated. At 142K real tokens, agents saw "71%
    // full" instead of "14% full", causing premature session wrap-up.
    // Bug fix 2026-05-13.
    // Каталог opencode (trackContextWindow) — первым: он знает любую модель провайдера, а таблица
    // ниже — только модели Claude.
    const window = this.catalogWindows.get(modelId) ?? resolveContextWindow(modelId)
    if (window) this.lastContextWindow = window
    // else: leave previous value — don't overwrite with stale data

    // Log model→window resolution on EVERY model change so we can audit
    // mismatches between processes. One line per pid per unique model.
    if (prevModel !== modelId || prevWindow !== this.lastContextWindow) {
      swLog(`TRACK_MODEL pid=${process.pid} session=${this.sessionId || '?'} model=${modelId} window=${this.lastContextWindow ?? 'unknown'} resolved_from=${window ? 'table' : 'fallback'}`)
    }
  }

  /**
   * Окно модели из каталога opencode (`limit.context`) — источник важнее встроенной таблицы, которая
   * знает только модели Claude. Применяется сразу, если модель уже текущая.
   */
  trackContextWindow(modelId: string, window: number): void {
    if (typeof modelId !== 'string' || !modelId || !(window > 0)) return
    this.catalogWindows.set(modelId, window)
    if (this.lastModel === modelId && this.lastContextWindow !== window) {
      this.lastContextWindow = window
      swLog(`TRACK_MODEL pid=${process.pid} session=${this.sessionId || '?'} model=${modelId} window=${window} resolved_from=opencode_catalog`)
    }
  }

  /**
   * Update quota utilization. Called by provider.ts on API_RESPONSE when
   * rateLimit headers were observed. util5h/util7d in 0..1 range.
   */
  trackRateLimit(rl: { util5h?: number | null; util7d?: number | null }): void {
    if (typeof rl.util5h === 'number') this.lastQuotaUtil5h = rl.util5h
    if (typeof rl.util7d === 'number') this.lastQuotaUtil7d = rl.util7d
  }

  /**
   * Расход сессии из базы opencode (session-spend.ts). Хранится как есть и
   * отдаётся в runtimeMeta; в отметку жизни ляжет полем spend, когда конвейер
   * ядра начнёт подавать его своему писателю (ядро 6d07353 добавило поле, но
   * подачи spend в touchHeartbeat нет ни в pipeline.ts, ни в daemon-client.ts).
   * Пусто = null.
   */
  private lastSpend: SessionSpend | null = null

  trackSpend(s: SessionSpend | null): void {
    this.lastSpend = s
  }

  /**
   * Сумма ХОДА (turn-usage.ts) для записи хода через ядро. Живёт ровно на ОДНО следующее событие и
   * снимается при его отправке: общее состояние утекло бы в чужие события (число ушло бы дважды).
   * Ядро пишет запись только при `turnUsageScope:'turn'` и четырёх числах — поэтому без полной суммы
   * это поле НЕ ставится вовсе, а не ставится нулями.
   */
  private pendingTurnSum: { input: number; output: number; cacheRead: number; cacheWrite: number } | null = null

  declareTurnSum(sum: { input: number; output: number; cacheRead: number; cacheWrite: number } | null): void {
    this.pendingTurnSum = sum
  }

  getSpend(): SessionSpend | null {
    return this.lastSpend
  }

  /**
   * Лимиты поставщиков (provider-quota.ts). Хранятся как есть, отдаются в
   * runtimeMeta для правил; на общий провод лягут, когда реестр назовёт
   * отображение unit/number в виды окон. Пусто = null.
   */
  private lastProviderQuota: ProviderQuota[] | null = null

  /**
   * Счёт, который РЕАЛЬНО обслужил эту сессию — ответ нашей службы `/admin/served-org`.
   * null = не сообщено (служба не ответила или ещё не обслуживала эту сессию).
   *
   * 🔴 Зачем отдельное поле (05.11.2026): у OpenDesign ДВА живых счёта, и закрепление идёт
   * ПО СЕССИИ. Без этого подвал выбирал «самый свободный» и показывал чужой счёт (замер:
   * hello@kiberos.app для сессии, проверенной на relishev@gmail.com). Источник — тот же
   * контракт, что читает реестр присутствия; здесь он лишь используется как подсказка.
   */
  private servedAccount: string | null = null

  setServedAccount(account: string | null): void {
    const next = (account ?? '').trim() || null
    if (next === this.servedAccount) return
    this.servedAccount = next
    swLog(`SERVED_ACCOUNT session=${this.sessionId || '?'} account=${next ?? 'unknown'}`)
  }

  getServedAccount(): string | null {
    return this.servedAccount
  }

  trackProviderQuota(q: ProviderQuota[] | null): void {
    this.lastProviderQuota = q
  }

  getProviderQuota(): ProviderQuota[] | null {
    return this.lastProviderQuota
  }

  /**
   * Build the RuntimeMeta snapshot for the current moment. Adapter-side
   * single source of truth — engine never builds this directly.
   *
   * Returned object is a snapshot (cloned each call); safe to attach to
   * events without aliasing concerns.
   */
  private getRuntimeMeta(): Record<string, unknown> {
    // Treat the boot-time placeholder 'unknown' as missing — otherwise it
    // leaks into hint templates as `session="unknown"` and confuses
    // downstream consumers (operators, log analysis). Real sessions are
    // opencode UUIDs (`ses_…`) — never literal "unknown".
    const sid = this.sessionId && this.sessionId !== 'unknown' ? this.sessionId : undefined
    const meta: Record<string, unknown> = {
      pid: process.pid,
      sessionId: sid,
      contextTokens: this.contextPosition || undefined,
    }
    // 🔴 ГОТОВАЯ СТРОКА «ПОКАЗАТЬ ВЕЛИЧИНУ» — одна на обе программы. Хук Claude Code строит её так же
    // (`signal-wire-hook.sh`: `CONTEXT_FILL="${PERCENT}% · ${TOKENS} из ${WINDOW}"`), а текст правила
    // подставляет её дословно и ветвиться не умеет — поэтому неизмеренный случай называет себя прямо,
    // а НЕ печатает «0%»: пустота не должна выглядеть нулём. Зеркалит contextPercent/Tokens/Window.
    let contextFill = 'НЕ ИЗМЕРЕНО (это не «пусто»)'
    if (this.lastContextWindow != null) {
      meta.contextWindow = this.lastContextWindow
      if (this.contextPosition > 0) {
        const pct = Math.min(100, Math.round((this.contextPosition / this.lastContextWindow) * 100))
        meta.contextPercent = pct
        meta.contextRemaining = Math.max(0, this.lastContextWindow - this.contextPosition)
        contextFill = `${pct}% · ${this.contextPosition} из ${this.lastContextWindow}`
      }
    }
    meta.contextFill = contextFill
    if (this.lastModel) meta.model = this.lastModel
    // Провайдер модели отдельно (`bailian-cli`, `zai-coding-plan`…). Из него ЯДРО (≥0.22.2,
    // qualifiedModel) само собирает `context_model` = «провайдер/модель» в обеих ветках отметки
    // жизни — и в полном замере, и в window-unknown. Так её набирает пускатель (`opencode -m
    // zai-coding-plan/glm-5.3`), и по этому же имени lat-context находит квоту поставщика
    // (quota-status-alibaba.json). Само `model` голое: по нему сверяются правила.
    if (this.lastProvider) meta.provider = this.lastProvider
    // ─── runtime: объявленное состояние (договор «каждый описывает своё», ядро ≥0.33.0) ───
    // Ядро переносит runtimeMeta.runtime в отметку жизни блоком `runtime`; пустые поля
    // отбрасываются, объявить нечего — ключа нет. `declared_by:"harness"` помечает, что
    // данные дала сама opencode (providerID/modelID/limit.context), а не наша настройка.
    // `account` появится, когда шлюз назовёт счёт, обслуживший запрос (две организации Go).
    {
      const runtime: Record<string, unknown> = {}
      if (this.lastModel) runtime.model = this.lastModel
      if (this.lastProvider) runtime.provider = this.lastProvider
      if (this.lastContextWindow != null) runtime.window = this.lastContextWindow
      if (Object.keys(runtime).length > 0) meta.runtime = { ...runtime, declared_by: 'harness' }
    }
    // Имя агента в SynqTask — по нему правило адресуется одному агенту (`runtime_meta_is: {agentName}`,
    // договор стыка, часть 2). Под kiberos `SYNQTASK_AGENT_ID` — ИМЯ агента (identity-bootstrap.ts), и
    // живёт оно в окружении ЭТОГО процесса opencode, а не чужого демона. Нет имени — поля нет.
    const agentName = process.env.SYNQTASK_AGENT_ID?.trim()
    if (agentName) meta.agentName = agentName
    // 🔴 КТО ПИШЕТ — В КАЖДОМ СОБЫТИИ (просьба home-relishev-general 03.12.2026): за сутки три отказа ядра
    // (no-agent-id, no-caller-identity, aid-not-in-seed-list) упёрлись в «кто писатель — неизвестно» и
    // угадывались по формату номера сессии (`ses_…` писателя не доказывает). Имя адаптера и его версия —
    // публичные, без значений окружения и без секретов. Ядро кладёт поле в журнал отказов у себя.
    meta.adapter = 'opencode-signal-wire'
    meta.adapterVersion = ADAPTER_VERSION
    if (this.lastQuotaUtil5h != null) meta.quotaUtil5h = this.lastQuotaUtil5h
    // 🔴 ОДИН ПЕРВОИСТОЧНИК, ОДИН ПУТЬ (слово фаундера 05.11.2026: «данные должны идти
    // только через первоисточник, иначе начинаются фолбэки и непонятные ошибки»).
    // Было ДВА прямых чтения (файл Go и файл OpenDesign) плюс привязка из окружения — и у агента
    // на `-od` в подвал попадали окна Go: число без своего предмета.
    // Теперь: провайдер берётся из МОДЕЛИ, которая работает; числа — только из единого файла;
    // привязка пускателя (`KIBEROS_GO_ORG`) — лишь подсказка, КОГО спросить внутри Go.
    {
      const onOpenDesign = this.lastModel?.includes('flash-od') === true || this.lastProvider === 'open-design'
      const provider = onOpenDesign ? 'open-design' : 'opencode-go'
      const askedOrg = onOpenDesign
        ? (this.servedAccount ?? undefined)
        : process.env.KIBEROS_GO_ORG?.trim()
      // 🔴 На OpenDesign счёт НЕ угадываем: у провайдера два живых счёта, закрепление идёт
      // по сессии, и «лучший по запасу» к обслужившему отношения не имеет (замер 05.11.2026:
      // так в подвал попадал hello@kiberos.app для сессии, проверенной на relishev@gmail.com).
      const q = readUnifiedQuota(provider, { account: askedOrg, refuseAmbiguous: onOpenDesign })
      if (q && q.status !== 'unreadable') {
        const w5 = q.windows.find((w) => w.kind === '5h')
        const w7 = q.windows.find((w) => w.kind === '7d')
        if (w5) {
          meta.quotaUtil5h = w5.util
          if (w5.resetAt) meta.quotaResetAt = w5.resetAt
        }
        if (w7) meta.quotaUtil7d = w7.util
        if (q.account) meta.quotaAccountHint = q.account
        else delete (meta as any).quotaAccountHint
        meta.quotaSource = 'subscription'
        // Пул — минимум по ЖИВЫМ аккаунтам провайдера: это запас флота, по которому видно,
        // есть ли куда переезжать. У OpenDesign в подписи один workspace — пул не показываем.
        if (q.pool) {
          if (q.pool.util5h !== null) meta.quotaPoolUtil5h = q.pool.util5h
          if (q.pool.util7d !== null) meta.quotaPoolUtil7d = q.pool.util7d
          meta.quotaPoolAccounts = q.pool.accounts
          if (q.pool.level) meta.quotaLevel = q.pool.level
        } else {
          delete (meta as any).quotaPoolUtil5h
          delete (meta as any).quotaPoolUtil7d
          delete (meta as any).quotaPoolAccounts
          delete (meta as any).quotaLevel
        }
        const at = Date.parse(q.measuredAt ?? '')
        if (Number.isFinite(at)) meta.quotaSnapshotAgeSeconds = Math.max(0, Math.floor((Date.now() - at) / 1000))
      } else if (q) {
        // Счёт не назван (несколько живых у провайдера) — это НЕ «нет квоты»: провайдер и его
        // пул известны, а личный счёт сессии — нет. Поэтому убираем чужие плоские числа и
        // называем причину; пул остаётся, потому что он честно про весь провайдер.
        delete (meta as any).quotaUtil5h
        delete (meta as any).quotaUtil7d
        delete (meta as any).quotaResetAt
        delete (meta as any).quotaAccountHint
        meta.quotaSource = 'subscription'
        meta.quotaReason = q.reason ?? 'unreadable'
        if (q.pool) {
          if (q.pool.util5h !== null) meta.quotaPoolUtil5h = q.pool.util5h
          if (q.pool.util7d !== null) meta.quotaPoolUtil7d = q.pool.util7d
          meta.quotaPoolAccounts = q.pool.accounts
        }
      }
    }
    // Расход сессии из базы opencode — для правил и как половина договора spend.
    if (this.lastSpend) meta.spend = { ...this.lastSpend }
    // Лимиты поставщиков — для правил; виды окон толкует потребитель.
    // 🔴 ТО ЖЕ ПРАВИЛО ПРО ПРЕДМЕТ, ЧТО И У ПЛОСКИХ ПОЛЕЙ: на OpenDesign запись `go`
    // в providerQuota — это число ДРУГОГО счёта. Правила и подвал читают эту сущность
    // как «квота провайдера, в котором сессия живёт», и чужой записи там быть не должно.
    if (this.lastProviderQuota) {
      const onOpenDesign = this.lastModel?.includes('flash-od') === true || this.lastProvider === 'open-design'
      meta.providerQuota = this.lastProviderQuota
        .filter((q) => !(onOpenDesign && q.provider === 'go'))
        .map((q) => ({ ...q }))
    }
    // Плоский ключ окон для конвейера ядра (heartbeat.windows читает его, как у хука):
    // тот же массив окон всех поставщиков одним списком.
    if (this.lastProviderQuota) {
      const flat = this.lastProviderQuota.flatMap((q) =>
        q.windows.map((w) => ({ ...w, provider: q.provider })),
      )
      if (flat.length > 0) meta.quotaWindows = flat
    }

    // ─── Diagnostic CTX_SNAPSHOT (added 2026-05-13) ──────────
    // Log a snapshot when state CHANGED meaningfully OR every 60s heartbeat.
    // This file is THE audit trail: grep CTX_SNAPSHOT to see what each pid
    // believed about its own context size — catches future regressions where
    // a process computes the wrong contextPercent without you noticing.
    const now = Date.now()
    const prev = this.lastLoggedSnapshot
    const curTokens = (typeof meta.contextTokens === 'number' ? meta.contextTokens : undefined)
    const curPct = (typeof meta.contextPercent === 'number' ? meta.contextPercent : undefined)
    const pctChanged = (curPct ?? -1) !== (prev.contextPercent ?? -1) && Math.abs((curPct ?? 0) - (prev.contextPercent ?? 0)) >= 1
    const modelChanged = this.lastModel !== prev.model
    const windowChanged = this.lastContextWindow !== prev.window
    const heartbeatDue = !prev.tsMs || (now - prev.tsMs) >= 60_000
    if (pctChanged || modelChanged || windowChanged || heartbeatDue) {
      const reason = modelChanged ? 'model_change'
        : windowChanged ? 'window_change'
        : pctChanged ? 'pct_change'
        : 'heartbeat'
      swLog(`CTX_SNAPSHOT pid=${process.pid} session=${this.sessionId || '?'} model=${this.lastModel ?? '?'} tokens=${curTokens ?? 'null'} window=${this.lastContextWindow ?? 'null'} pct=${curPct ?? 'null'}% remaining=${typeof meta.contextRemaining === 'number' ? meta.contextRemaining : 'null'} util5h=${this.lastQuotaUtil5h ?? 'null'} util7d=${this.lastQuotaUtil7d ?? 'null'} reason=${reason}`)
      this.lastLoggedSnapshot = { model: this.lastModel, window: this.lastContextWindow, contextTokens: curTokens, contextPercent: curPct, tsMs: now }
    }
    return meta
  }

  /**
   * Public read-only accessor for adapter consumers (provider.ts logging,
   * tests). Returns the same snapshot used internally for event attachment.
   */
  getCurrentRuntimeMeta(): Record<string, unknown> {
    return this.getRuntimeMeta()
  }

  /**
   * Refresh runtime token / quota state from the canonical source of truth:
   * `~/.claude/claude-max-stats.jsonl`. Each line is a per-API-response record
   * written by opencode-claude provider with REAL usage numbers (cacheRead +
   * cacheCreate + input + rateLimit util). Tailing the file gives us accurate
   * data without coupling to opencode-claude internals — file is the natural
   * integration boundary between the two plugins.
   *
   * Strategy: read last ~256KB of file, scan lines from end, find LAST line
   * matching this pid. Parse usage; update contextPosition, model, quota.
   *
   * Cheap (small tail read) and idempotent — caller can invoke as often as
   * desired. Best-effort: any IO/parse error leaves state unchanged.
   *
   * Why tail-read not full read: file grows unbounded (we observed 40MB).
   * Last 256KB at typical 200-byte lines = ~1300 most recent records, more
   * than enough for the latest line per pid.
   *
   * Returns true iff state was updated, false if no matching record found.
   */
  refreshTokensFromStatsFile(): boolean {
    const STATS_FILE = join(homedir(), '.claude', 'claude-max-stats.jsonl')
    const TAIL_BYTES = 256 * 1024
    try {
      const fs = require('fs') as typeof import('fs')
      if (!fs.existsSync(STATS_FILE)) return false
      const stat = fs.statSync(STATS_FILE)
      const start = Math.max(0, stat.size - TAIL_BYTES)
      const fd = fs.openSync(STATS_FILE, 'r')
      const buf = Buffer.alloc(stat.size - start)
      fs.readSync(fd, buf, 0, buf.length, start)
      fs.closeSync(fd)
      const tail = buf.toString('utf-8')
      const lines = tail.split('\n')

      // Walk from the END to find the LATEST line for this pid.
      const myPid = process.pid
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]?.trim()
        if (!line || !line.startsWith('{')) continue
        // Cheap pre-filter — skip lines that don't mention this pid at all.
        if (!line.includes(`"pid":${myPid}`)) continue
        try {
          const rec = JSON.parse(line) as {
            pid?: number
            type?: string
            model?: string
            usage?: { in?: number; out?: number; cacheRead?: number; cacheWrite?: number }
            rateLimit?: { util5h?: number; util7d?: number }
          }
          if (rec.pid !== myPid) continue
          // Only stream records carry full prompt-cache numbers; keepalive
          // records are a tiny refresh and would understate contextPosition.
          if (rec.type !== 'stream') continue
          const u = rec.usage ?? {}
          const totalIn = (u.in ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0)
          if (totalIn > 0) {
            this.trackTokens({
              inputTokens: u.in ?? 0,
              cacheReadInputTokens: u.cacheRead ?? 0,
              cacheCreationInputTokens: u.cacheWrite ?? 0,
            })
          }
          if (rec.model) this.trackModel(rec.model)
          if (rec.rateLimit) {
            this.trackRateLimit({
              util5h: typeof rec.rateLimit.util5h === 'number' ? rec.rateLimit.util5h : null,
              util7d: typeof rec.rateLimit.util7d === 'number' ? rec.rateLimit.util7d : null,
            })
          }
          // Log STATS_REFRESH only when the consumed record changes (by line
          // identity heuristic = totalIn + model). Most refresh() calls see
          // the same most-recent record and shouldn't spam logs.
          const lineKey = `${rec.model ?? '?'}:${totalIn}`
          if (lineKey !== this.lastStatsRefreshKey) {
            swLog(`STATS_REFRESH pid=${process.pid} session=${this.sessionId || '?'} matched_pid=${rec.pid} rec_type=${rec.type} rec_model=${rec.model ?? '?'} in=${u.in ?? 0} cacheRead=${u.cacheRead ?? 0} cacheWrite=${u.cacheWrite ?? 0} totalIn=${totalIn} util5h=${rec.rateLimit?.util5h ?? 'null'} util7d=${rec.rateLimit?.util7d ?? 'null'}`)
            this.lastStatsRefreshKey = lineKey
          }
          return true
        } catch {
          // Malformed line — keep walking.
          continue
        }
      }
      return false
    } catch (e) {
      // Log read failures so silent-no-context-data isn't invisible.
      const msg = e instanceof Error ? e.message : String(e)
      if (msg !== this.lastStatsRefreshError) {
        swLog(`STATS_REFRESH_FAIL pid=${process.pid} session=${this.sessionId || '?'} error="${msg}"`)
        this.lastStatsRefreshError = msg
      }
      return false
    }
  }
  private lastStatsRefreshKey: string | undefined
  private lastStatsRefreshError: string | undefined

  /**
   * Toggle a rule on/off. Persists to the rules JSON file (atomic rewrite),
   * and the next hot-reload (within HOT_RELOAD_INTERVAL_MS) will pick it up.
   *
   * For immediate effect inside the current process we also update the
   * in-memory disabled set and re-apply rules to the pipeline.
   */
  toggleRule(ruleId: string, enabled: boolean): boolean {
    this.rulesStore.maybeReload()
    const rules = this.rulesStore.getRules()
    if (!rules.some(r => r.id === ruleId)) return false

    if (enabled) this.disabledRuleIds.delete(ruleId)
    else this.disabledRuleIds.add(ruleId)

    // Immediate in-process apply
    this.applyRulesToPipeline(rules)

    // Persist to SSOT so other consumers (and next restart) see the change.
    // We patch the raw legacy JSON, preserving its original structure.
    try {
      const rawRules = this.rulesStore.getRawLegacyRules()
      const patched = rawRules.map((r: unknown) => {
        if (typeof r !== 'object' || r === null) return r
        const rec = r as Record<string, unknown>
        if (rec.id === ruleId) return { ...rec, enabled }
        return rec
      })
      this.rulesStore.writeRulesFile(patched)
    } catch (e) {
      swLog(`TOGGLE_PERSIST_FAIL rule=${ruleId} enabled=${enabled} error="${e instanceof Error ? e.message : String(e)}"`)
    }

    return true
  }

  listRules(): Array<{ id: string; description: string; enabled: boolean; events: string[] }> {
    this.rulesStore.maybeReload()
    return this.rulesStore.getRules().map(r => ({
      id: r.id,
      description: '',
      enabled: r.enabled !== false && !this.disabledRuleIds.has(r.id),
      events: r.events,
    }))
  }

  isRuleEnabled(ruleId: string): boolean {
    this.rulesStore.maybeReload()
    return !this.disabledRuleIds.has(ruleId)
  }

  /**
   * Legacy sync evaluate. Kicks off async pipeline, returns last cached value.
   * Current invocation's result is cached for the NEXT call (tick-delayed).
   * Production call pattern in provider.ts is idempotent under this model.
   *
   * NEW callers should use evaluateAsync() for immediate results.
   */
  /**
   * Structured consumer-invoke log — one line per evaluate entry.
   * Complements the engine-side EVENT_RECEIVED/RULE_FIRED/EVENT_COMPLETE
   * lines so operators can trace: plugin-invoke → engine-receive →
   * rule-fire → engine-complete → (hook-complete if consumer-2).
   */
  private logInvoke(mode: string, event: SignalWireEvent): void {
    swLog(`CONSUMER_INVOKE consumer=opencode-plugin mode=${mode} type=${event.type} session=${this.sessionId || '?'}`)
  }

  /**
   * Mutate event in place to attach the current runtimeMeta snapshot.
   * Centralized so every emit path (sync/async/hook/external) gets the
   * same enrichment without duplicating logic at call sites.
   *
   * Refreshes tokens from claude-max-stats.jsonl tail FIRST, so the
   * snapshot reflects the latest API response for this pid. Without
   * this refresh, runtimeMeta would only get coarse chat.message-text
   * estimates (chars/4 fallback in plugin.ts), making contextPercent
   * predicates unreliable for warning/critical thresholds.
   *
   * Refresh is cheap (~256KB tail read + line scan) and gracefully
   * degrades to no-op when stats file unavailable.
   */
  private attachRuntimeMeta(event: SignalWireEvent): void {
    this.refreshTokensFromStatsFile()
    event.runtimeMeta = this.getRuntimeMeta() as SignalWireEvent['runtimeMeta']
    if (this.pendingTurnSum && event.type === 'session.idle') {
      const t = this.pendingTurnSum
      Object.assign(event.runtimeMeta as Record<string, unknown>, {
        turnUsageScope: 'turn',
        turnSumInputTokens: t.input, turnSumOutputTokens: t.output,
        turnSumCacheReadTokens: t.cacheRead, turnSumCacheWriteTokens: t.cacheWrite,
      })
    }
    this.pendingTurnSum = null
    // Заглушка загрузки 'unknown' — не номер сессии. Ядро не считает сессией только пустое и
    // `__no-session__`, поэтому без этой замены след жизни лёг бы в session-heartbeat-unknown.json.
    if (event.sessionId === 'unknown') event.sessionId = null
  }

  evaluate(ctx: SignalWireContext): SignalWireResult | null {
    this.rulesStore.maybeReload()
    const event = contextToEvent(ctx, this.sessionId)
    this.attachRuntimeMeta(event)
    this.logInvoke('evaluate-sync', event)
    this.decide(event)
      .then(rs => { this.lastAsyncResult = this.toLegacy(rs) })
      .catch(() => { /* CN-09 */ })
    return this.lastAsyncResult
  }

  /** Preferred async API. */
  async evaluateAsync(ctx: SignalWireContext): Promise<SignalWireResult | null> {
    this.rulesStore.maybeReload()
    const event = contextToEvent(ctx, this.sessionId)
    this.attachRuntimeMeta(event)
    this.logInvoke('evaluate-async', event)
    const results = await this.decide(event)
    const legacy = this.toLegacy(results)
    this.lastAsyncResult = legacy
    return legacy
  }

  /**
   * Hook-event evaluation for in-process opencode plugin hooks
   * (chat.message, tool.execute.before/after, …).
   *
   * Returns raw EmitResult[] so the caller can apply hint/block/exec
   * results with full fidelity (multiple hints, block reasons, etc.).
   * Unlike `evaluate()`/`evaluateAsync()` which collapse to a single
   * legacy SignalWireResult, this preserves the full pipeline output.
   *
   * The caller is responsible for constructing `SignalWireEvent`
   * (typically via the `normalize*` helpers in `hook-listener.ts`).
   */
  async evaluateHook(event: SignalWireEvent): Promise<EmitResult[]> {
    this.rulesStore.maybeReload()
    this.attachRuntimeMeta(event)
    this.logInvoke('evaluate-hook', event)
    const results = await this.decide(event)
    // Cache so legacy sync evaluate() (if anyone still calls it) sees something
    this.lastAsyncResult = this.toLegacy(results)
    return results
  }

  /** External wake-event evaluation (wake-listener.ts consumer). */
  async evaluateExternal(wakeEvent: WakeEvent): Promise<{ matched: CoreRule[]; results: EmitResult[] }> {
    this.rulesStore.maybeReload()

    // Opportunistic quota tracking — wake events from quota-watcher carry
    // util5h/util7d in payload. Capture them so subsequent chat.message
    // events have fresh quota data in runtimeMeta for match predicates and
    // template interpolation. Cheap, idempotent.
    const wp = wakeEvent.payload as Record<string, unknown> | undefined
    if (wp && (typeof wp.util5h === 'number' || typeof wp.util7d === 'number')) {
      this.trackRateLimit({
        util5h: typeof wp.util5h === 'number' ? wp.util5h : null,
        util7d: typeof wp.util7d === 'number' ? wp.util7d : null,
      })
    }

    const event: SignalWireEvent = {
      source: 'wake',
      type: `wake.${wakeEvent.type}`,
      sessionId: this.sessionId || null,
      payload: {
        wakeEventId: wakeEvent.eventId,
        wakeSource: wakeEvent.source,
        wakeType: wakeEvent.type,
        priority: wakeEvent.priority,
        targetMemberId: wakeEvent.targetMemberId,
        ...(wakeEvent.payload as Record<string, unknown>),
      },
      timestamp: Date.now(),
    }
    this.attachRuntimeMeta(event)
    this.logInvoke('evaluate-external', event)
    const results = await this.decide(event)
    const firedIds = new Set(results.map(r => r.ruleId))
    const currentRules = this.rulesStore.getRules()
    return { matched: currentRules.filter(r => firedIds.has(r.id)), results }
  }

  // ─── Internal ──────────────────────────────────────────

  private toLegacy(results: EmitResult[]): SignalWireResult | null {
    // v1.6 exec-inject twin gate (core ≥0.3.4): exec results flagged
    // inject:true carry stdout in hintText — same injection contract as
    // hint/respond (pack-hints.ts in core is the primary gate; this is the
    // legacy-path twin so the memory-recall inject leg is not dropped).
    const hintBearing = results.filter(r =>
      (r.type === 'hint' || r.type === 'respond' || (r.type === 'exec' && (r as { inject?: boolean }).inject === true)) &&
      r.success && r.hintText,
    )
    if (hintBearing.length === 0) return null
    const picked = hintBearing.slice(0, this.maxRulesPerFire)
    return {
      ruleId: picked[0].ruleId,
      hint: picked.map(h => h.hintText as string).join('\n\n'),
    }
  }
}

/**
 * Спросить у НАШЕЙ службы, какой счёт обслужил эту сессию, и запомнить ответ.
 *
 * Контракт — `/admin/served-org?session=<id>` → `{found, session, org?, source?, at?, ageSec?}`.
 * Тот же самый, что читает реестр присутствия: один контракт, два потребителя.
 *
 * 🔴 Почему не «взять самый свободный»: у OpenDesign закрепление идёт ПО СЕССИИ, и самый
 * свободный счёт — не тот, кто обслужил (замер 05.11.2026: подвал показывал hello@kiberos.app
 * для сессии, проверенной на relishev@gmail.com).
 *
 * Fail-open и дёшево: локальный вызов с таймаутом 400 мс, ошибка = «не сообщено», подвал
 * остаётся без счёта (лучше молчать, чем назвать не того). Пока OD не идёт через службу,
 * ответ будет `found:false` — и это правильное состояние, а не поломка.
 */
export async function refreshServedAccount(
  sw: Pick<SignalWire, 'setServedAccount'>,
  sessionId: string,
  doorUrl?: string,
): Promise<void> {
  if (!sessionId) return
  const base = (doorUrl ?? process.env.CLAUDE_MAX_PROXY_URL ?? 'http://127.0.0.1:5050').replace(/\/+$/, '')
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 400)
  try {
    const res = await fetch(`${base}/admin/served-org?session=${encodeURIComponent(sessionId)}`, {
      signal: ctrl.signal,
    })
    if (!res.ok) return
    const body = (await res.json()) as { found?: boolean; org?: string | null; name?: string | null }
    const name = body?.found ? (body.org ?? body.name ?? null) : null
    sw.setServedAccount(typeof name === 'string' && name.trim() ? name.trim() : null)
  } catch {
    /* служба недоступна — молчим, это «не сообщено», а не «счёт пуст» */
  } finally {
    clearTimeout(timer)
  }
}
