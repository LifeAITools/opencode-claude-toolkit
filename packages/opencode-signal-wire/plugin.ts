/**
 * OpenCode plugin entrypoint for @life-ai-tools/opencode-signal-wire.
 *
 * This package owns wake/signal runtime integration independently from any
 * model/provider plugin. Provider packages may coexist, but must not bootstrap
 * the wake listener by default.
 */

import { appendFileSync, existsSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { spawn } from 'child_process'
import { SignalWire, refreshServedAccount } from './signal-wire'
import { execSuppressionReason } from '@kiberos/signal-wire-core'
import {
  // Note: legacy local spawn-check helpers (checkSpawnAllowed, getAgentIdentity,
  // getSpawnActive, getSpawnTotal) intentionally NOT imported here — all spawn
  // decisions go through wake-router decision-engine (Phase 4.2 routeTaskThroughEngine).
  // The local helpers remain exported from wake-listener.ts only for any
  // external consumers and for the helperStarted/active counter (in-process
  // metric, not a policy decision).
  helperStarted,
  resolveCurrentDepth,
  bindWakeListenerSession,
  startWakeListener,
  stopWakeListener,
} from './wake-listener'
import type { WakeListenerHandle } from './wake-listener'
import { computeSubscribe, loadPreferences } from './wake-preferences'
import { bootstrapIdentity, applyIdentityToEnv, type ResolvedIdentity } from './identity-bootstrap'
import {
  normalizeChatMessage,
  normalizeToolBefore,
  normalizeToolAfter,
  applyHintResults,
  applyCompactResults,
  applyChatHintResults,
  applyBlockResults,
  applyToolInputResults,
  writeThoughtFile,
} from './hook-listener'
import { startQuotaWatcher, type QuotaWatcherHandle } from './quota-watcher'
import { getBoundSdk, setCurrentSignalWire } from './token-rotation-bridge'
import { WAKE_ROOT, AGENT_IDENTITY_DIR } from './domain-constants'
import { sessionFromArgv } from './session-argv'
import { isOneShotRun } from './launch-kind'
import { stepFromMessageEvent, TurnUsageTracker } from './turn-usage'
import { createModelWindowResolver, modelFromMessageEvent, usageFromMessageEvent } from './context-usage'
import { answeredFromPermissionReplied, askedFromPermissionUpdated, appendAgentProse, createPermissionKindMemory, createSessionStartTracker, endFromSessionDeleted, errorFromSessionError, extractSessionId, failureFromPartUpdated, messageEndFromMessageUpdated, peekAgentProse, retryFromSessionStatus, streamDeltaFromPartUpdated, takeAgentProse, textDeltaFromPartDelta, textPartFromPartUpdated } from './session-lifecycle'
import { StreamTracer } from '@kiberos/signal-wire-core'
import { defaultOpencodeDbPath, readModelWindowSpend, readSessionSpend } from './session-spend'
import { computeGoWindows, GO_MODEL_MONTHLY_LIMIT_USD } from './provider-go-usage'
import { readUnifiedQuota } from './provider-unified-quota'
import { stampSessionLaunch } from './session-stamp'
import { describeProviderQuota, PROVIDER_QUOTA_ENDPOINTS, queryProviderQuota, type ProviderQuota } from './provider-quota'
import { emitAgentBeat, type AgentBeatEvent } from './agent-beat'

const DEBUG = process.env.OPENCODE_SIGNAL_WIRE_DEBUG !== '0'
const LOG_FILE = join(homedir(), '.claude', 'opencode-signal-wire-debug.log')

let startupSeq = 0

// Расход сессии из базы opencode обновляется не чаще раза в минуту на процесс.
let lastSpendRefreshMs = 0
// Старт сессии — один раз на процесс (session-lifecycle.ts): повторы
// session.created — переподключения, не новые процессы.
const isFirstSessionStart = createSessionStartTracker()
// Вид запроса человеку по id (PRP 08): в replied вида нет, помним из asked.
const permissionKinds = createPermissionKindMemory()
// След потока «греюсь» (PRP 09): живые дельты → файл на сессию. Только своя.
const streamTracer = new StreamTracer({ harness: 'opencode' })
// ПРОЗА АГЕНТА (канал `agent_text`): последний текст ассистента, накопленный из дельт
// `message.part.updated`. Каналы — единственная поверхность, которую читают правила по тексту
// агента (`agent_text_regex`: agent-claims-continue, anti-silent-defer и семейство), и без неё
// они слепы. Взять её из `chat.message` по роли НЕЛЬЗЯ: opencode зовёт этот хук ТОЛЬКО на
// сообщение человека (бинарь 1.19.0: `trigger("chat.message")` — одно вхождение, внутри
// `createUserMessage`, и несёт `role:"user"`). Берём так же, как хук Claude Code: прикладываем
// последнюю прозу ассистента к событию — `chat.message` несёт прозу ПРЕДЫДУЩЕГО хода,
// `tool.after` текущего. Ключ — сессия; чтение на `chat.message` обнуляет (граница хода).
const assistantProseBySession = new Map<string, string>()
// Шаги текущего хода по сессиям — для суммы хода на session.idle (turn-usage.ts).
const turnUsage = new TurnUsageTracker()
// Реестр ТЕКСТОВЫХ частей по сессии: `message.part.updated` сообщает тип части (текстовая
// она или рассуждение), `message.part.delta` — только partID. Дельту принимаем, лишь если
// partID зарегистрирован как текстовая часть, иначе проза агента засорится рассуждениями.
const textPartIdsBySession = new Map<string, Set<string>>()
// Гейт продолжения хода: одна continue-досылка на ход (аналог stop_hook_active в Claude Code),
// чтобы не выстроить лестницу в потолок. Обнуляется на границе хода (chat.message).
const idleContinuationSessions = new Set<string>()

// ПРИСУТСТВИЕ В РЕЕСТРЕ lat-context (паритет с хуком Claude Code). Хук зовёт
// `context agent status <binding> busy|idle` на границах хода (signal-wire-hook.sh: UserPromptSubmit
// → busy, Stop/StopFailure → idle), fire-and-forget с `timeout 5`. У opencode этого не было, поэтому
// `turn.last_turn_at` в реестре всегда null, а лаунчер читает его как якорь границы хода (задача 886fd7be).
// Гейт по KIBEROS_BINDING_ID: у plain opencode привязки нет — no-op. Fail-open, никогда не блокирует ход.
let _ctxBinResolved: string | null | undefined
function resolveCtxBin(): string | null {
  if (_ctxBinResolved !== undefined) return _ctxBinResolved
  const home = process.env.HOME ?? homedir()
  const dirs = [...(process.env.PATH ?? '').split(':').filter(Boolean), join(home, '.local/bin')]
  for (const d of dirs) {
    const cand = join(d, 'context')
    try { if (existsSync(cand)) { _ctxBinResolved = cand; return cand } } catch { /* ignore */ }
  }
  _ctxBinResolved = null
  return null
}
function writePresence(state: 'busy' | 'idle'): void {
  try {
    const binding = process.env.KIBEROS_BINDING_ID
    if (!binding) return
    const bin = resolveCtxBin()
    if (!bin) return
    const args = ['agent', 'status', binding, state]
    const project = process.env.KIBEROS_PROJECT_SLUG
    if (project) args.push('--project', project)
    const child = spawn('timeout', ['5', bin, ...args], { detached: true, stdio: 'ignore' })
    // `timeout` не найден — зовём бинарь напрямую (fail-open).
    child.on('error', () => { try { spawn(bin, args, { detached: true, stdio: 'ignore' }).unref() } catch { /* ignore */ } })
    child.unref()
  } catch { /* fail-open */ }
}
// Переходы хода в журнал двери `context agent beat` (решение фаундера 13.11: присутствие наружу —
// через представителя машины; см. agent-beat.ts). Рядом с writePresence: те же границы, та же
// схема «фоном и без ожидания», но провал назван строкой AGENT_BEAT_FAILED.
function beat(event: AgentBeatEvent): void {
  emitAgentBeat(event, { resolveBin: resolveCtxBin, cwd: process.cwd(), log: logStep })
}
// Клеймо запуска — один раз на процесс (реестр однократен, повтор безопасен).
const stampGuard: { done?: boolean } = {}
// Лимиты поставщиков — не чаще раза в 10 минут: это внешняя сеть за деньги чужих дверей.
let lastProviderQuotaRefreshMs = 0

/**
 * Опрос дверей лимитов Zhipu/Z.ai своим ключом (provider-quota.ts). Ключи читаются
 * из auth.json в момент запроса и никуда не едут, кроме самих дверей: в журнал —
 * только имена поставщиков и счёт лимитов, никогда ключи и их обрезки. Пусто = null.
 */
async function refreshProviderQuota(signalWire: { trackProviderQuota: (q: ProviderQuota[] | null) => void }): Promise<void> {
  try {
    const authPath = join(homedir(), '.local', 'share', 'opencode', 'auth.json')
    if (!existsSync(authPath)) { signalWire.trackProviderQuota(null); return }
    const auth = JSON.parse(readFileSync(authPath, 'utf-8')) as Record<string, { type?: unknown; key?: unknown }>
    // Связка измерена живьём 06.10 (обе 200): ключ `zai` → bigmodel.cn, ключ `zai-coding-plan` → api.z.ai.
    const pairs = [
      { provider: 'zhipu' as const, key: auth['zai']?.key },
      { provider: 'zai' as const, key: auth['zai-coding-plan']?.key },
    ] as const
    const out: ProviderQuota[] = []
    await Promise.all(pairs.map(async ({ provider, key }) => {
      if (typeof key !== 'string' || !key) return
      const q = await queryProviderQuota(fetch as any, provider, key)
      if (q) out.push(q)
    }))
    // 🔴 ОДИН СЧЁТЧИК GO, А НЕ ДВА ПОД ОДНИМ ИМЕНЕМ (замер владельца signal-wire, 22.10.2026:
    // журнал показывал `providers=["go:0","go:0"]`). Контракт свода: личность окна = (provider, kind),
    // побеждает поздний `measuredAt`. Две записи с одним `provider: 'go'` схлопывались в ОДНУ — и
    // оставалась не та: живой замер дал 5ч=0 / 7д=0.0005 по ОЦЕНКЕ РАСХОДА против 5ч=0.17 / 7д=0.06
    // по ПОДПИСКЕ. Правдоподобное число не про то — худший класс ошибки.
    //
    // Поэтому подписка (первоисточник — её отдаёт дверь провайдера) вытесняет оценку, а оценка
    // остаётся РЕЗЕРВОМ на случай, когда файла нет или он старее ценза. В один проход идёт ровно
    // один из двух, никогда оба.
    // 🔴 ТОТ ЖЕ ПЕРВОИСТОЧНИК, ЧТО И У ПОДВАЛА: единый файл, а не провайдерный.
    // Два пути чтения одного факта — это ровно то, из-за чего появились фолбэки.
    const uq = readUnifiedQuota('opencode-go', { account: process.env.KIBEROS_GO_ORG?.trim() || undefined })
    const goStatus = uq && uq.windows.length
      ? {
          measuredAt: uq.measuredAt ?? new Date().toISOString(),
          basis: 'org' as const,
          expired: [] as string[],
          windows: uq.windows.map((w) => ({
            kind: w.kind,
            util: w.util,
            ...(w.resetAt ? { resetAt: w.resetAt } : {}),
            measuredAt: uq.measuredAt ?? new Date().toISOString(),
          })),
        }
      : null
    // 🔴 ИСТЁКШИЕ ОКНА НАЗВАНЫ, а не вычтены тихо: иначе снаружи не отличить «окно сброшено» от
    // «данных нет» — и первый случай читается как второй, то есть как поломка сборщика.
    if (goStatus?.expired?.length) {
      logStep('GO_WINDOWS_EXPIRED', {
        org: process.env.KIBEROS_GO_ORG?.trim() || null,
        expired: goStatus.expired,
        measuredAt: goStatus.measuredAt,
        kept: goStatus.windows.length,
      })
    }
    if (goStatus) {
      out.push({
        provider: 'go' as const,
        source: 'subscription' as const,
        measuredAt: goStatus.measuredAt,
        limits: [],
        windows: goStatus.windows.map((w) => ({
          kind: w.kind,
          util: w.util,
          ...(w.resetAt ? { resetAt: w.resetAt } : {}),
          measuredAt: w.measuredAt,
        })),
      })
      logStep('GO_WINDOWS_SOURCE', { source: 'subscription', basis: goStatus.basis })
    } else try {
      // РЕЗЕРВ: файла подписки нет или он нечитаем — тогда и только тогда считаем по расходу.
      logStep('GO_WINDOWS_SOURCE', { source: 'spend-estimate', why: 'subscription file absent or unreadable' })
      const { Database } = await import('bun:sqlite')
      const openDb = (path: string) => new Database(path, { readonly: true }) as any
      const dbPath = process.env.OPENCODE_DB_PATH ?? defaultOpencodeDbPath()
      const nowMs = Date.now()
      for (const modelId of Object.keys(GO_MODEL_MONTHLY_LIMIT_USD)) {
        const s = readModelWindowSpend(openDb, dbPath, modelId, nowMs)
        if (!s || (s.spend5h == null && s.spendWeek == null && s.spendMonth == null)) continue
        const windows = computeGoWindows(modelId, s.spend5h, s.spendWeek, s.spendMonth, new Date(nowMs))
        if (!windows) continue
        out.push({
          provider: 'go' as const,
          source: 'spend-estimate' as const,
          measuredAt: new Date(nowMs).toISOString(),
          limits: [],
          windows: windows.map((w) => ({ kind: w.kind, util: w.util, measuredAt: w.measuredAt })),
        })
      }
    } catch (e: any) {
      logStep('GO_WINDOWS_FAILED', { error: e?.message ?? String(e) })
    }
    signalWire.trackProviderQuota(out.length > 0 ? out : null)
    logStep('PROVIDER_QUOTA_REFRESH', { providers: describeProviderQuota(out) })
  } catch (e: any) {
    logStep('PROVIDER_QUOTA_REFRESH_FAILED', { error: e?.message ?? String(e) })
  }
}

function dbg(...args: any[]) {
  if (!DEBUG) return
  try {
    appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')}\n`)
  } catch {}
}

function logStep(step: string, details: Record<string, unknown> = {}) {
  startupSeq++
  dbg({ seq: startupSeq, step, ...details })
}

function maskPresence(value: unknown): 'present' | 'absent' {
  return value === undefined || value === null || value === '' ? 'absent' : 'present'
}

function readOwnPackage(): { name: string; version: string; path: string } {
  const path = join(import.meta.dir, 'package.json')
  try {
    const pkg = JSON.parse(readFileSync(path, 'utf-8'))
    return { name: pkg.name ?? 'unknown', version: pkg.version ?? 'unknown', path }
  } catch {
    return { name: 'unknown', version: 'unknown', path }
  }
}

function getServerUrl(input: any): string {
  if (typeof input?.serverUrl === 'object' && input.serverUrl?.href) return input.serverUrl.href.replace(/\/$/, '')
  if (typeof input?.serverUrl === 'string') return input.serverUrl.replace(/\/$/, '')
  return ''
}

function readProjectConfig(cwd: string): any {
  try {
    const configPath = join(cwd, 'opencode.json')
    if (!existsSync(configPath)) return null
    return JSON.parse(readFileSync(configPath, 'utf-8'))
  } catch (e: any) {
    dbg(`config read failed: ${e?.message}`)
    return null
  }
}

function resolveMemberHints(cwd: string): {
  memberId?: string
  memberType: 'human' | 'agent' | 'unknown'
  agentRegistration: any
  projectConfigFound: boolean
  agentIdSource: 'opencode.json' | 'env' | 'none'
} {
  const config = readProjectConfig(cwd)
  const synqHeaders = config?.mcp?.synqtask?.headers
  const agentRegistration = config?.wake?.agentRegistration ?? config?.synqtask?.agentRegistration ?? null
  const memberId = synqHeaders?.['X-Agent-Id'] ?? process.env.SYNQTASK_MEMBER_ID
  return {
    memberId,
    memberType: synqHeaders?.['X-Agent-Id'] ? 'agent' : (memberId ? 'unknown' : 'unknown'),
    agentRegistration,
    projectConfigFound: Boolean(config),
    agentIdSource: synqHeaders?.['X-Agent-Id'] ? 'opencode.json' : (process.env.SYNQTASK_MEMBER_ID ? 'env' : 'none'),
  }
}

/**
 * 🔴 Suppression that leaks into a LIVE session looks exactly like a quiet day.
 *
 * If a test-runner marker (NODE_ENV/BUN_ENV=test) reaches a real opencode
 * process, every `exec` action in the fleet's rules goes silent — memory
 * writes, session reconciliation, mirror syncs — and nothing in the visible
 * output says so.
 *
 * The core announces this too, on stderr, since its commit 9310c35 — so why
 * keep ours? Because the two say DIFFERENT things. Theirs fires at the first
 * suppressed ACTION, so a session where no exec rule ever matched hears
 * nothing at all; ours fires at engine construction, unconditionally, before
 * a single event. Earlier and always — that is what an operator needs from
 * the process they are actually sitting in front of.
 *
 * ONCE PER PROCESS, not per engine. `server:` is invoked per SESSION (see
 * `input.sessionID`), so the first version of this line — shipped 2026-08-18
 * without a guard — would have repeated for every session an opencode process
 * served. That is precisely the noise that gets a warning muted. Same idiom as
 * `adapterBannerEmitted` in signal-wire.ts, which exists for the same reason.
 *
 * `SW_EXEC_OFF` is deliberately NOT reported: it is set knowingly, by our own
 * test suite. Only the default nobody asked for is worth shouting about.
 */
/**
 * The DECISION, split out from the guard so both halves can be tested with a
 * real red path: what (if anything) this process should say about exec
 * suppression right now. Returns null when there is nothing to say.
 *
 * Exported for its test. Keeping it fused with the once-per-process guard made
 * the "explicit switch stays silent" case untestable — the guard, already
 * tripped by the previous test, would have swallowed the call and the test
 * would have passed no matter what this function decided. A test that cannot
 * fail is worse than no test; that is the same principle this whole file exists
 * to defend.
 */
export function execSuppressionAnnouncement(): string | null {
  const reason = execSuppressionReason()
  if (reason === null || reason.startsWith('SW_EXEC_OFF')) return null
  return `[SW] ⚠️ exec actions are SUPPRESSED in this process — ${reason}. `
    + `Rule scripts (memory writes, session sync, mirrors) will NOT run for any `
    + `session it serves. In a real session this is an environment error, not a mode.`
}

let execSuppressionAnnounced = false
/** Exported for its test only — the once-per-process guard is the whole point,
 *  and a guard nobody can observe is the class of defect this file is closing. */
export function warnIfExecSuppressedInLiveSession(): void {
  if (execSuppressionAnnounced) return
  const line = execSuppressionAnnouncement()
  if (line === null) return
  execSuppressionAnnounced = true
  console.error(line)
}

function createSignalWire(serverUrl: string, sessionId: string, sdkClient: any, oneShot: boolean, projectRoot: string): SignalWire {
  warnIfExecSuppressedInLiveSession()
  // Разовый `opencode run` не место агента: без отметки жизни и без привязки сессии к агенту — иначе
  // прогон, запущенный из сессии агента, перепишет в реестре его настоящую сессию своей.
  // Корень проекта — каталог этого окна: по нему сервер находит правила папки (.sw).
  const signalWire = new SignalWire({ serverUrl, sessionId, projectRoot, ...(oneShot ? { lifeTrace: false as const } : {}) })
  signalWire.setSdkClient(sdkClient)
  return signalWire
}

function eventTypeOf(event: any): string {
  return event?.type ?? event?.name ?? event?.event ?? 'unknown'
}

function eventPayloadOf(event: any): any {
  return event?.properties ?? event?.payload ?? event?.data ?? event
}

function sessionFromEvent(event: any): { id?: string; directory?: string; parentID?: string | null } {
  const payload = eventPayloadOf(event)
  const session = payload?.session ?? payload
  return {
    id: session?.id ?? payload?.sessionID ?? payload?.sessionId,
    directory: session?.directory ?? payload?.directory,
    // parentID — чтобы отличить СОБСТВЕННУЮ сессию процесса от дитя-под-агента: дитя не должно
    // перехватывать привязку у родителя (opencode отдаёт parentID в session.list/get).
    parentID: session?.parentID ?? session?.parent_id ?? session?.parentId ?? payload?.parentID ?? null,
  }
}

async function findNewSessionByDirectory(client: any, directory: string, notBeforeMs: number): Promise<{ id?: string; directory?: string; count: number }> {
  if (!client?.session?.list) return { count: 0 }
  const { data } = await client.session.list()
  if (!Array.isArray(data)) return { count: 0 }
  const candidates = data.filter((session: any) => {
    const created = Number(session?.time?.created ?? session?.createdAt ?? 0)
    return session?.directory === directory && created >= notBeforeMs
  })
  if (candidates.length !== 1) return { count: candidates.length }
  return { id: candidates[0].id, directory: candidates[0].directory, count: 1 }
}

// 🔴 ВЕТКА ДЕЛЕГИРОВАНИЯ УДАЛЕНА (02.10.2026, опись адаптера, задача signal-wire-core 9d18128d).
// Здесь жили routeTaskThroughEngine / handlePreToolUseSpawnCheck / карта «тип под-агента → роль»:
// порог «описание ≥200 знаков», блокировки «роутер недоступен», регистрация брифов. Всё это висело на
// перехватчике `pre_tool_use`, которого у opencode НЕТ (бинарь: `tool.execute.before` — 5 вхождений,
// `pre_tool_use` — 0), то есть ни разу не исполнялось. Решения о делегировании — правилам и роутеру.

/**
 * ОДИН ПРИЁМНИК ПОБУДОК И ОДИН НАБЛЮДАТЕЛЬ КВОТЫ НА ПРОЦЕСС, сколько бы раз opencode ни поднял плагин.
 *
 * opencode заводит отдельный экземпляр на каждую папку проекта и в каждом заново зовёт `server()`.
 * 30.09 пилот SynqTalk, поднятый `--session` на разговор, начатый в старой папке проекта, получил два
 * экземпляра (/mnt/d/Vibe_coding_projects/synqtalk и ~/projects/vibe/synqtalk) — и два приёмника на
 * портах 34841 и 38139. Второй перезаписал запись присутствия, первый остался слушать без адреса.
 * Агент в процессе один — значит, и дверь к нему одна. Держим в globalThis, а не в переменной модуля:
 * модуль может быть загружен дважды, если путь к плагину записан в настройках двумя написаниями.
 */
type ProcessSingletons = {
  wake?: Promise<WakeListenerHandle | null>
  /**
   * 🔴 ДВЕРЬ НА СЕССИЮ, А НЕ НА ПРОЦЕСС (29.10.2026, задача 47412dc3).
   * Прежде дверь была одна на процесс: вторая живая сессия получала её же, и побудки для неё
   * вставлялись в ПЕРВЫЙ разговор (`bindWakeListenerSession` отказывал с
   * `SESSION_BIND_AMBIGUOUS`). Теперь каждая сессия получает свою дверь со своим портом и
   * слотом; два экземпляра с ОДНОЙ сессией по-прежнему делят одну дверь — это чинит инцидент
   * 30.09 (два приёмника на портах 34841/38139 для одного агента), а не отменяет его.
   */
  wakeBySession?: Map<string, Promise<WakeListenerHandle | null>>
  quota?: QuotaWatcherHandle | null
  /** Сколько экземпляров opencode держат общие двери; закрывает их последний уходящий. */
  users?: number
}
const PROCESS_SINGLETONS_KEY = '__opencodeSignalWireProcessSingletons'
function processSingletons(): ProcessSingletons {
  const g = globalThis as Record<string, unknown>
  return (g[PROCESS_SINGLETONS_KEY] ??= {}) as ProcessSingletons
}
/**
 * Приёмник побудок процесса: первый вызов запускает `start`, остальные получают тот же. Сбой запуска
 * отдаётся всем как null — следующий экземпляр не пытается открыть вторую дверь поверх упавшей.
 */
export function processWakeListener(
  sessionId: string,
  start: () => Promise<WakeListenerHandle>,
): { handle: Promise<WakeListenerHandle | null>; shared: boolean } {
  const s = processSingletons()
  s.users = (s.users ?? 0) + 1
  s.wakeBySession ??= new Map()
  const key = sessionId || 'unknown'
  const existing = s.wakeBySession.get(key)
  if (existing) return { handle: existing, shared: true }
  const started = start().catch(() => null)
  s.wakeBySession.set(key, started)
  // `wake` остаётся указателем на ПЕРВУЮ дверь: по нему процесс закрывает себя на выходе и
  // по нему же отвечают читатели, которым нужен «приёмник процесса», а не конкретной сессии.
  s.wake ??= started
  return { handle: started, shared: false }
}

/** Все живые двери процесса — для закрытия на выходе. */
export function processWakeListeners(): Array<Promise<WakeListenerHandle | null>> {
  return [...(processSingletons().wakeBySession?.values() ?? [])]
}

/** Экземпляр уходит. true — он был последним, и общие двери пора закрыть. */
export function releaseProcessWakeListener(): boolean {
  const s = processSingletons()
  s.users = Math.max(0, (s.users ?? 0) - 1)
  return s.users === 0
}

/** Закрыть общие двери процесса: на выходе процесса и в тестах. */
export function resetProcessSingletons(): void {
  delete (globalThis as Record<string, unknown>)[PROCESS_SINGLETONS_KEY]
}

export default {
  id: 'opencode-signal-wire',
  server: async (input: any) => {
    startupSeq = 0
    const startupMs = Date.now()
    const pkg = readOwnPackage()
    const cwd = input.directory ?? process.cwd()
    const serverUrl = getServerUrl(input)
    // Номер сессии: от opencode, иначе из командной строки пускателя (`--session <id>`) — по папке
    // продолженную сессию не найти, если она начата в другом месте проекта (session-argv.ts).
    const argvSessionId = sessionFromArgv(process.argv)
    // Разовый прогон (`opencode run`) — правила signal-wire работают, но двери агента не открываются:
    // ни приёмника побудок, ни файловой двери, ни наблюдателя квоты, ни следа, ни привязки (launch-kind.ts).
    const oneShot = isOneShotRun(process.argv)
    const sessionId = input.sessionID ?? argvSessionId ?? 'unknown'
    // Номер экземпляра: при неизвестной сессии — от места агента (KIBEROS_BINDING_ID), а не
    // 'opencode:unknown:<pid>' — живая проба 2026-09-24 видела ровно это в записи приёмника.
    const instanceAnchor = sessionId !== 'unknown' ? sessionId : (process.env.KIBEROS_BINDING_ID || sessionId)
    let agentInstanceId = process.env.OPENCODE_AGENT_INSTANCE_ID ?? `opencode:${instanceAnchor}:${process.pid}`
    // Phase 2.4: Identity bootstrap (read router.json + provision or cache hit).
    //
    // Sets SYNQTASK_MEMBER_ID/SECRET in process.env when provisioning succeeds.
    // When it fails (router down, no router.json, provision rejected):
    //   - We do NOT silently fall back to whatever happened to be in env before.
    //   - Plugin continues to boot (signal-wire engine, wake-listener, etc. still load
    //     because they're decoupled from identity), but downstream identity-dependent
    //     operations (task tool through router, SynqTask MCP calls as agent) will
    //     hit explicit failure paths with actionable recovery instructions.
    //   - Operator must fix the root cause (start stack, run install).
    let provisionedIdentity: ResolvedIdentity | null = null
    try {
      provisionedIdentity = await bootstrapIdentity({ cwd })
      if (provisionedIdentity) {
        applyIdentityToEnv(provisionedIdentity)
        logStep('IDENTITY_PROVISIONED', {
          memberId: provisionedIdentity.memberId,
          role: provisionedIdentity.role,
          deterministicKey: provisionedIdentity.deterministicKey,
          isNew: provisionedIdentity.isNewlyProvisioned,
          orgRoleSlug: provisionedIdentity.orgRole?.slug ?? 'unknown',
        })
      } else {
        // No router.json AND no cache → plugin runs without provisioned identity.
        // This is degraded mode; identity-dependent operations will explicitly fail
        // (not silently use whatever env had).
        logStep('IDENTITY_NOT_PROVISIONED', {
          reason: 'no_router_json_and_no_cache',
          impact: 'task_tool_will_block_until_router_reachable',
          recovery: 'run `wake-status install` then restart opencode',
        })
        // Clear any inherited stale identity env so downstream sees the truth:
        // we don't have an identity. Tells task tool "block with clear message"
        // rather than "use stale memberId that backend will reject anyway".
        if (process.env.SYNQTASK_MEMBER_ID && !process.env.OPENCODE_AGENT_INSTANCE_ID) {
          // Only clear when the env doesn't look like opencode.json-driven config.
          // OPENCODE_AGENT_INSTANCE_ID presence means an external launcher pre-set
          // identity intentionally — respect that path.
          delete (process.env as any).SYNQTASK_MEMBER_ID
          delete (process.env as any).SYNQTASK_MEMBER_SECRET
        }
      }
    } catch (e: any) {
      // Bootstrap threw (network, parse error, etc.). Surface explicitly.
      logStep('IDENTITY_BOOTSTRAP_ERROR', {
        error: e?.message ?? String(e),
        impact: 'task_tool_will_block_until_router_reachable',
        recovery: 'check journalctl --user -u synqtask-stack and wake-status',
      })
    }

    const { memberId, memberType, agentRegistration, projectConfigFound, agentIdSource } = resolveMemberHints(cwd)

    logStep('PLUGIN_BANNER', {
      package: pkg.name,
      version: pkg.version,
      packageJson: pkg.path,
      entrypoint: import.meta.url,
      pid: process.pid,
      cwd,
      node: process.version,
    })
    logStep('RUNTIME_INPUT', {
      serverUrl: maskPresence(serverUrl),
      directory: cwd,
      sessionID: maskPresence(input.sessionID),
      client: maskPresence(input.client),
    })
    logStep('ENV_SUMMARY', {
      OPENCODE_AGENT_INSTANCE_ID: maskPresence(process.env.OPENCODE_AGENT_INSTANCE_ID),
      SYNQTASK_API_URL: maskPresence(process.env.SYNQTASK_API_URL),
      SYNQTASK_MEMBER_ID: maskPresence(process.env.SYNQTASK_MEMBER_ID),
      SYNQTASK_AGENT_REGISTRATION: process.env.SYNQTASK_AGENT_REGISTRATION === '1' ? 'enabled' : 'disabled',
      SYNQTASK_REGISTER_AGENT: process.env.SYNQTASK_REGISTER_AGENT === '1' ? 'enabled' : 'disabled',
      SYNQTASK_AGENT_NAME: maskPresence(process.env.SYNQTASK_AGENT_NAME),
      SYNQTASK_SPACE_ID: maskPresence(process.env.SYNQTASK_SPACE_ID),
      WAKE_LISTENER_DEBUG: process.env.WAKE_LISTENER_DEBUG ?? 'unset',
      OPENCODE_SIGNAL_WIRE_DEBUG: process.env.OPENCODE_SIGNAL_WIRE_DEBUG ?? 'unset',
    })
    logStep('IDENTITY_HINTS', {
      sessionId,
      agentInstanceId,
      agentInstanceIdSource: process.env.OPENCODE_AGENT_INSTANCE_ID ? 'env' : 'generated',
      memberId: maskPresence(memberId),
      memberType,
      agentIdSource,
      projectConfigFound,
      agentRegistrationConfig: agentRegistration ? 'present' : 'absent',
    })

    const prefs = loadPreferences(cwd)
    const { subscribe, preset } = computeSubscribe(prefs, memberType)
    logStep('WAKE_PREFERENCES', {
      preset: preset ?? 'default',
      subscribe: subscribe ?? 'default',
    })

    const signalWire = serverUrl ? createSignalWire(serverUrl, sessionId, input.client, oneShot, cwd) : null
    logStep('SIGNAL_WIRE_ENGINE', {
      created: Boolean(signalWire),
      reason: signalWire ? 'serverUrl_present' : 'serverUrl_absent',
    })

    // ─── Expose signalWire to token-rotation-bridge consumers ─────────
    // PRP token-rotation-deferred-apply: provider.ts in opencode-claude
    // creates ClaudeCodeSDK with a contextTokensProvider that lazily
    // looks up signalWire.getContextPosition() via the bridge registry.
    // Per-session lifecycle: overwritten on each session's createSignalWire
    // call. Mirrors the setBoundSdk/_boundSdk pattern in
    // token-rotation-bridge.ts (cross-package handoff without adding a
    // direct dep). Best-effort; never block plugin init.
    if (signalWire) {
      try { setCurrentSignalWire(signalWire as any) } catch { /* */ }
    }

    const resolveModelWindow = createModelWindowResolver(() => input.client?.config?.providers?.())
    const signalWireEngine = signalWire
      ? {
          evaluateExternal: async (event: any) => {
            const result = await signalWire.evaluateExternal(event)
            // Extract hint texts from emitter results so wake-listener can
            // route them through injectHintText (the canonical context-
            // injection path). Patch (systematic fix): without this, hint
            // actions emitted by matched rules were swallowed at the
            // evaluator boundary, which is why the 18 loaded rules fired
            // into the void since signal-wire-architecture-v3.
            const hintTexts: string[] = []
            for (const r of result.results) {
              const ar = r as { type?: string; success?: boolean; hintText?: string; inject?: boolean }
              // v1.6 exec-inject twin gate (core ≥0.3.4): an exec result
              // flagged inject:true carries its stdout in hintText and must
              // ride the same injection path as hint/respond — without this
              // the memory-recall inject leg is silently dropped in opencode.
              const carriesHint =
                ar.type === 'hint' || ar.type === 'respond' || (ar.type === 'exec' && ar.inject === true)
              if (carriesHint && ar.success && ar.hintText) {
                hintTexts.push(ar.hintText)
              }
            }
            return {
              matched: result.matched.length > 0,
              matchedCount: result.matched.length,
              actionsExecuted: result.results.map(r => ({ type: r.type, wakeTriggered: Boolean((r as any).wakeTriggered) })),
              wakeTriggered: result.results.some(r => Boolean((r as any).wakeTriggered)),
              hintTexts,
            }
          },
          // Direct in-process pipeline access for hook normalizers
          // (chat.message, tool.execute.before/after). Returns raw
          // EmitResult[] so the hook caller can apply hint/block results
          // with full fidelity.
          evaluateHook: (event: any) => signalWire.evaluateHook(event),
          declareTurnSum: (sum: { input: number; output: number; cacheRead: number; cacheWrite: number } | null) => signalWire.declareTurnSum(sum),
        }
      : null
    let wakeHandle: WakeListenerHandle | null = null
    let boundSessionId = sessionId !== 'unknown' ? sessionId : null
    /**
     * Открыть дверь для КОНКРЕТНОЙ сессии. Вынесено наверх: ею пользуется и рождение
     * процесса, и вторая сессия под ним (см. `openDoorForSession`).
     */
    const startDoor = (doorSessionId: string) => {
      let startError: unknown = null
        logStep('WAKE_LISTENER_STARTING', { sessionId: doorSessionId, agentInstanceId })
        return startWakeListener({
          serverUrl,
          sessionId: doorSessionId,
          agentInstanceId,
          memberId,
          synqtaskUrl: process.env.SYNQTASK_API_URL,
          signalWire: signalWireEngine,
          sdkClient: input.client,
          subscribe,
          subscribePreset: preset ?? undefined,
          memberType,
          // След пути побудки в прод-логе (жалоба 06.10): получение, дубль,
          // очередь, drain и исход вставки — с eventId, без тел и секретов.
          onWakeTrace: (step, details) => logStep(step, details),
          agentRegistration: {
            enabled: Boolean(agentRegistration?.enabled)
              || process.env.SYNQTASK_AGENT_REGISTRATION === '1'
              || process.env.SYNQTASK_REGISTER_AGENT === '1',
            name: agentRegistration?.name ?? process.env.SYNQTASK_AGENT_NAME,
            displayName: agentRegistration?.displayName ?? process.env.SYNQTASK_AGENT_DISPLAY_NAME,
            description: agentRegistration?.description ?? process.env.SYNQTASK_AGENT_DESCRIPTION,
            spaceId: agentRegistration?.spaceId ?? process.env.SYNQTASK_SPACE_ID,
          },
        }).catch((e) => { startError = e; throw e })
      }
    /** Двери, уже открытые этим процессом: сессия → дверь (см. `processWakeListener`). */
    const doorsBySession = new Map<string, WakeListenerHandle>()

    /**
     * 🔴 У ВТОРОЙ СЕССИИ — СВОЯ ДВЕРЬ (задача 47412dc3, 29.10.2026).
     * Дверь процесса открывается для той сессии, с которой он родился. Когда под тем же
     * процессом появляется ДРУГАЯ живая сессия, ей нужна собственная дверь: иначе её побудки
     * вставлялись бы в чужой разговор. Открытие асинхронное (порт, слот), поэтому привязка
     * делается по готовности, а вызывающий в этот раз получает `false` — следующее событие
     * этой сессии застанет дверь уже открытой и привяжется обычно.
     */
    const openDoorForSession = (candidate: string, reason: string, instanceId: string): void => {
      if (doorsBySession.has(candidate)) return
      void (async () => {
        const { handle } = processWakeListener(candidate, () => startDoor(candidate))
        const door = await handle
        if (!door) {
          logStep('WAKE_LISTENER_FAILED_OPEN', { reason: 'second_session_door', sessionId: candidate })
          return
        }
        doorsBySession.set(candidate, door)
        const bound = bindWakeListenerSession(door, candidate, { agentInstanceId: instanceId, reason })
        if (bound) {
          boundSessionId = candidate
          logStep('SESSION_BOUND_OWN_DOOR', { sessionId: candidate, port: door.port, reason })
        } else {
          logStep('SESSION_BIND_FAILED_OWN_DOOR', { sessionId: candidate, port: door.port })
        }
      })()
    }

    const bindSession = (candidateSessionId: string, reason: string, directory?: string, parentID?: string | null) => {
      if (!candidateSessionId) return false
      // 🔴 ДИТЯ НЕ СТАНОВИТСЯ ЛИЦОМ ПРОЦЕССА НИКОГДА — и когда привязки ещё нет (10.11.2026).
      // Прежний отказ стоял ТОЛЬКО в ветке «уже привязан к другой сессии», поэтому при
      // `boundSessionId = null` (процесс стартовал с 'unknown') первое событие `session.created`
      // от под-агента привязывало ДИТЯ и открывало ему свою дверь + слот `-ses_<child>.json`.
      // Замер packages-lat-context-owner: у связки mermaid-ink так появились ДВА слота на
      // одного члена, роутер слиянием `seat-merged` предпочёл `transport: http` от дитя, и
      // побудки фаундера/SynqTask приезжали в под-сессию (в панели — мёртвый экран).
      // Родитель привязывается своим стартом/событием; дитя — никогда.
      if (parentID) {
        logStep('SESSION_BIND_SKIPPED', { reason: 'candidate_is_child', existing: boundSessionId, candidate: candidateSessionId, parentID })
        return false
      }
      if (boundSessionId && boundSessionId !== candidateSessionId) {
        // 🔴 ПЕРЕПРИВЯЗКА, А НЕ ОТКАЗ (замер 13.10, инцидент открыл packages-signal-wire-core-owner).
        // Процесс opencode ПЕРЕЖИВАЕТ сессию: под ним поднимается НОВАЯ, а прежний bind-once отвергал её
        // — в журнале `SESSION_BIND_SKIPPED already_bound` (8 раз против 1277 привязок за сутки) — и
        // события новой сессии клались на СТАРУЮ. Следствие: реестр видел не больную сессию, и красный
        // у vibe-telegram-mcp-service-owner не зажигался. Теперь следуем ЗА АКТИВНОЙ сессией процесса.
        logStep('SESSION_REBOUND', { reason, existing: boundSessionId, candidate: candidateSessionId })
      }
      if (!process.env.OPENCODE_AGENT_INSTANCE_ID && agentInstanceId.includes(':unknown:')) {
        agentInstanceId = `opencode:${candidateSessionId}:${process.pid}`
      }
      // Дверь принадлежит ДРУГОЙ сессии — этой нужна своя (см. `openDoorForSession`).
      const doorSession = wakeHandle?.sessionId
      if (wakeHandle && doorSession && doorSession !== candidateSessionId) {
        openDoorForSession(candidateSessionId, reason, agentInstanceId)
        return false
      }
      const bound = bindWakeListenerSession(wakeHandle, candidateSessionId, { agentInstanceId, reason })
      if (bound) boundSessionId = candidateSessionId
      // Propagate the resolved sessionId to the SignalWire adapter so its
      // runtimeMeta.sessionId stops emitting the boot-time placeholder
      // `'unknown'`. Without this, hint templates like
      // `<ctx session="{sessionId}" />` show `session="unknown"` for the
      // whole process lifetime even after the real session is bound.
      if (bound && signalWire) {
        try { signalWire.setSessionId(candidateSessionId) } catch { /* best-effort */ }
      }
      // Клеймо запуска для семейства сборщика (session-stamp.ts): один раз на
      // процесс, не блокирует привязку, исход — в журнал строкой.
      if (bound) {
        void (async () => {
          try {
            const { execFile } = await import('node:child_process')
            const { promisify } = await import('node:util')
            const run = async (cmd: string, args: string[], opts: { timeoutMs: number }) => {
              try {
                const out = await (promisify(execFile))(cmd, args, { timeout: opts.timeoutMs, maxBuffer: 64 * 1024 })
                return { code: 0, stdout: String(out.stdout ?? ''), stderr: String(out.stderr ?? '') }
              } catch (e: any) {
                return { code: typeof e?.code === 'number' ? e.code : 1, stdout: String(e?.stdout ?? ''), stderr: String(e?.stderr ?? e?.message ?? '') }
              }
            }
            const r = await stampSessionLaunch(run, candidateSessionId, cwd, stampGuard)
            logStep(r.ok ? 'STAMP_LAUNCH_OK' : 'STAMP_LAUNCH_SKIPPED', { sessionId: candidateSessionId, detail: r.detail })
          } catch (e: any) {
            logStep('STAMP_LAUNCH_FAILED', { sessionId: candidateSessionId, error: e?.message ?? String(e) })
          }
        })()
      }
      logStep(bound ? 'SESSION_BOUND' : 'SESSION_BIND_SKIPPED', {
        reason,
        sessionId: candidateSessionId,
        directory: directory ?? 'absent',
        agentInstanceId,
      })
      return bound
    }

    const scheduleSessionBindRetries = () => {
      const delays = [250, 1000, 3000]
      for (const delay of delays) {
        setTimeout(() => {
          void (async () => {
            if (boundSessionId) return
            try {
              const candidate = await findNewSessionByDirectory(input.client, cwd, startupMs)
              if (candidate.count === 1 && candidate.id) {
                bindSession(candidate.id, `sdk_session_list_after_${delay}ms`, candidate.directory)
              } else {
                logStep(candidate.count > 1 ? 'SESSION_BIND_AMBIGUOUS' : 'SESSION_BIND_WAITING', {
                  reason: `sdk_session_list_after_${delay}ms`,
                  directory: cwd,
                  candidates: candidate.count,
                })
              }
            } catch (e: any) {
              logStep('SESSION_BIND_WAITING', { reason: `sdk_session_list_failed_after_${delay}ms`, error: e?.message ?? String(e) })
            }
          })()
        }, delay)
      }
    }

    let quotaHandle: QuotaWatcherHandle | null = null

    const singletons = processSingletons()
    if (oneShot) {
      logStep('WAKE_LISTENER_SKIPPED', { reason: 'one_shot_run', sessionId })
    } else if (serverUrl) {
      const { handle, shared } = processWakeListener(sessionId, () => startDoor(sessionId))
      wakeHandle = await handle
      if (shared) {
        // Второй экземпляр opencode в том же процессе: дверь к агенту уже открыта.
        logStep('WAKE_LISTENER_SHARED', { port: wakeHandle?.port ?? null, directory: cwd, sessionId })
      } else if (wakeHandle) {
        logStep('WAKE_LISTENER_STARTED', {
          port: wakeHandle.port,
          sessionId,
          agentInstanceId,
          token: wakeHandle.token ? `${wakeHandle.token.slice(0, 8)}...` : 'absent',
        })
      } else {
        logStep('WAKE_LISTENER_FAILED_OPEN', { error: 'door did not open' })
      }
      if (wakeHandle) scheduleSessionBindRetries()
    } else {
      logStep('WAKE_LISTENER_SKIPPED', { reason: 'serverUrl_absent', sessionId })
    }

    // ─── Quota Watcher ─────────────────────────────────────────────
    // Independent of wake-listener (file-watcher, not HTTP). Starts even
    // when serverUrl is absent — quota-status.json is local and only needs
    // signalWire engine for routing. Will degrade gracefully (direct-
    // inject via injectContextEvent) if signalWire is null.
    if (oneShot) {
      logStep('QUOTA_WATCHER_SKIPPED', { reason: 'one_shot_run' })
    } else if (singletons.quota !== undefined) {
      quotaHandle = singletons.quota
      logStep('QUOTA_WATCHER_SHARED', { pid: process.pid })
    } else try {
      quotaHandle = startQuotaWatcher({
        signalWire: signalWireEngine,
        resolveSessionId: () => boundSessionId ?? (sessionId !== 'unknown' ? sessionId : null),
        log: (msg) => dbg(msg),
      })
      singletons.quota = quotaHandle
      logStep('QUOTA_WATCHER_STARTED', { pid: process.pid })
    } catch (e: any) {
      singletons.quota = null
      logStep('QUOTA_WATCHER_FAILED_OPEN', { error: e?.message ?? String(e) })
    }

    // Двери лимитов поставщиков — один опрос на старте, дальше не чаще раза в 10 минут.
    if (signalWire) {
      lastProviderQuotaRefreshMs = Date.now()
      void refreshProviderQuota(signalWire).catch(() => { /* залогировано внутри */ })
    }

    return {
      event: async ({ event }: { event: any }) => {
        const eventType = eventTypeOf(event)
        logStep('OPENCODE_EVENT', {
          eventType,
          keys: event && typeof event === 'object' ? Object.keys(event).slice(0, 10) : [],
        })
        // Модель — из ЛЮБОГО ответа ассистента, БЕЗ требования токенов: у хода, оборванного
        // ошибкой, токенов нет, и раньше модель не узнавалась никогда (замер 09.10: процесс
        // со всеми отбитыми ходами — context_model null, хотя в базе modelID у каждого сообщения).
        // Источники модели — запрос (chat.message, ниже) и вот этот; число токенов к модели не относится.
        const model = modelFromMessageEvent(event)
        if (model && signalWire && (!boundSessionId || model.sessionId === boundSessionId)) {
          try {
            signalWire.trackModel(model.modelId, model.providerId)
            const window = await resolveModelWindow(model.providerId, model.modelId)
            if (window) signalWire.trackContextWindow(model.modelId, window)
          } catch (e: any) {
            logStep('MODEL_TRACK_FAILED', { error: e?.message ?? String(e) })
          }
        }
        {
          // Копилка шагов хода: ключ — id сообщения, поэтому повтор обновления не удваивает число.
          const step = stepFromMessageEvent(event)
          if (step && (!boundSessionId || step.sessionId === boundSessionId)) turnUsage.observe(step.sessionId, step.messageId, step.step)
        }
        const usage = usageFromMessageEvent(event)
        if (usage && signalWire && (!boundSessionId || usage.sessionId === boundSessionId)) {
          // Только своя сессия: помощники в том же процессе шлют свои ответы, и их заполнение — не наше.
          try {
            signalWire.trackTokens({ inputTokens: usage.promptTokens })
          } catch (e: any) {
            logStep('CONTEXT_USAGE_TRACK_FAILED', { error: e?.message ?? String(e) })
          }
          // Расход сессии из базы opencode (session-spend.ts): индексированный SUM
          // ~2 мс на базе 3.8 ГБ, но чаще раза в минуту ему меняться не с чего.
          try {
            const now = Date.now()
            if (now - lastSpendRefreshMs >= 60_000) {
              lastSpendRefreshMs = now
              const { Database } = await import('bun:sqlite')
              const spend = readSessionSpend(
                (path: string) => new Database(path, { readonly: true }) as any,
                process.env.OPENCODE_DB_PATH ?? defaultOpencodeDbPath(),
                usage.sessionId,
              )
              signalWire.trackSpend(spend)
              if (spend) logStep('SPEND_REFRESH', { sessionId: usage.sessionId, cost: spend.cost, input: spend.inputTokens })
            }
          } catch (e: any) {
            logStep('SPEND_REFRESH_FAILED', { error: e?.message ?? String(e) })
          }
          // Лимиты поставщиков — не чаще раза в 10 минут (внешняя сеть).
          try {
            const now = Date.now()
            if (now - lastProviderQuotaRefreshMs >= 600_000) {
              lastProviderQuotaRefreshMs = now
              void refreshProviderQuota(signalWire).catch(() => { /* залогировано внутри */ })
            }
          } catch (e: any) {
            logStep('PROVIDER_QUOTA_REFRESH_FAILED', { error: e?.message ?? String(e) })
          }
        }
        if (eventType === 'session.created' || eventType === 'session.updated') {
          const session = sessionFromEvent(event)
          if (session.id && (!session.directory || session.directory === cwd)) {
            bindSession(session.id, eventType, session.directory, session.parentID)
          } else {
            logStep('SESSION_BIND_SKIPPED', {
              eventType,
              reason: session.id ? 'directory_mismatch_or_absent' : 'missing_session_id',
              sessionId: session.id ?? 'absent',
              directory: session.directory ?? 'absent',
            })
          }
        }
        // ─── session.idle → в правила (договор стыка, часть 2: signal-wire-core/docs/harness-adapter-contract.md) ───
        // До 2026-09-25 общий поток `event` в правила не отдавался вовсе, и четыре правила флота на конце
        // хода у агентов opencode не срабатывали: сохранение памяти (memory-session-autostore), сверка
        // реестра сессий (session-reconcile-on-event), зеркало памяти (memory-mirror-on-stop) и подсказка
        // session-stop-review. Побочные действия выполняет ядро; ПОДСКАЗКИ здесь НЕ вставляются, и это
        // сказано в журнале: у session-stop-review нет перезарядки, и тихая вставка на каждом конце хода
        // дописывала бы в разговор по сообщению на ход. Номера сессии нет — события нет (REQ-LOOP-14).
        if (eventType === 'session.idle' && signalWireEngine) {
          const idleSession = sessionFromEvent(event).id ?? boundSessionId ?? undefined
          if (idleSession) {
            // Присутствие: конец хода (паритет с Stop → idle у claude).
            writePresence('idle')
            beat('session.idle')
            try {
              // Канал `agent_text` на конце хода: проза ТОГО ЖЕ хода (та же, что копится из
              // `message.part.delta`). Читаем через `peek`, НЕ `take`: границу хода обнуляет
              // `chat.message`, и если обнулить здесь, следующий ход останется без прозы
              // предыдущего — а она нужна правилу на `chat.message` (agent-claims-continue).
              const idleProse = peekAgentProse(assistantProseBySession, idleSession)
              // Сумма хода: объявляется ТОЛЬКО полной (все шаги закончены и измерены). Время события —
              // наблюдаемый конец хода (наибольший time.completed), а не момент прихода idle в адаптер.
              // Нет полной суммы — ничего не объявляем (ядро запись не пишет), причина идёт в журнал.
              const turnSum = turnUsage.sum(idleSession)
              if (turnSum.ok) signalWireEngine.declareTurnSum(turnSum)
              else logStep('TURN_SUM_NOT_DECLARED', { sessionId: idleSession, why: turnSum.why })
              const results = await signalWireEngine.evaluateHook({
                source: 'plugin',
                type: 'session.idle',
                sessionId: idleSession,
                timestamp: turnSum.ok ? turnSum.endedAt : Date.now(),
                payload: idleProse ? { channels: { agent_text: idleProse } } : {},
              })
              if (turnSum.ok) logStep('TURN_SUM_DECLARED', { sessionId: idleSession, steps: turnSum.steps, in: turnSum.input, out: turnSum.output, cacheRead: turnSum.cacheRead, cacheWrite: turnSum.cacheWrite, endedAt: turnSum.endedAt })
              const hintResults = results.filter((r: any) =>
                r?.success && r?.hintText && (r.type === 'hint' || r.type === 'respond' || (r.type === 'exec' && r.inject === true)),
              )
              logStep('SESSION_IDLE_EVALUATED', { sessionId: idleSession, results: results.length, hintsNotDelivered: hintResults.length })
              // Доставка continue-подобно (аналог `Stop` + `continue:true` в Claude Code): досылаем
              // подсказку БЕЗ `noReply`, чтобы агент начал ход и ДОДЕЛАЛ СЕЙЧАС, а не прочитал её на
              // следующем ходу (ровно та поздняя поимка, от которой уходим). Узость с двух сторон:
              // доставляем ТОЛЬКО при непустых hint-результатах (перезарядку движок применил до выдачи
              // results) и не чаще одной досылки на ход — иначе лестница в потолок.
              if (hintResults.length > 0 && !idleContinuationSessions.has(idleSession)) {
                // 🔴 THE DELIVERY SURFACE IS THE OPENCODE SDK CLIENT — `input.client`, the plugin's
                // own server client — NOT `getBoundSdk()`. That registry is bound by
                // opencode-claude and is NULL in this process (measured 2026-10-13:
                // SESSION_IDLE_EVALUATED 197, CONTINUATION_SENT 0, FAILED 0 — the `if (sdk)` branch
                // never ran, so delivery was dead from the start). The call below uses the OPENCODE
                // shape (`session.prompt({path, body:{parts}})`) anyway, which is this client's API.
                const sdk = (input as any)?.client
                if (sdk?.session?.prompt) {
                  idleContinuationSessions.add(idleSession)
                  const text = hintResults.map((r: any) => r.hintText).join('\n')
                  // 🔴 THE `await` WAS THE SILENT KILLER. The branch was ENTERED (the ENTER log says
                  // hints=1, has=false → the `if` is true), yet no SENT/FAILED/NO_CLIENT ever
                  // appeared — because the code awaited `session.prompt(...)` and that promise never
                  // settled, so neither the line after it nor the catch ran, and the process ended
                  // with the continuation pending. Log the INVOKE (proves the call is made) and fire
                  // it WITHOUT blocking the idle handler — the handler must not hang on delivery.
                  logStep('SESSION_IDLE_CONTINUATION_INVOKE', { sessionId: idleSession, hints: hintResults.length, chars: text.length })
                  void sdk.session.prompt({
                    path: { id: idleSession },
                    body: { parts: [{ type: 'text', text }] },
                  })
                    .then(() => logStep('SESSION_IDLE_CONTINUATION_SENT', { sessionId: idleSession, hints: hintResults.length, chars: text.length }))
                    .catch((e: any) => logStep('SESSION_IDLE_CONTINUATION_FAILED', { sessionId: idleSession, error: e?.message ?? String(e) }))
                } else {
                  // Silence was the worst part of this bug: a missing/incapable client must be NAMED,
                  // not swallowed — 197 evaluations produced not a single line about it.
                  logStep('SESSION_IDLE_CONTINUATION_NO_CLIENT', {
                    sessionId: idleSession, hasInput: !!input, hasClient: !!sdk, hasPrompt: !!sdk?.session?.prompt,
                  })
                }
              }
            } catch (e: any) {
              logStep('SESSION_IDLE_EVAL_FAILED', { sessionId: idleSession, error: e?.message ?? String(e) })
            }
          } else {
            logStep('SESSION_IDLE_SKIPPED', { reason: 'no_session_id' })
          }
        }
        // ─── session.compacted → серверу (договор адаптеров v2, часть 4) ───
        // Сжатие у opencode заменяет историю; перезарядку и кольцо петли этой сессии обнуляет ядро
        // само по событию. Своего счёта у адаптера нет — только передать.
        if (eventType === 'session.compacted' && signalWireEngine) {
          const compactedSession = sessionFromEvent(event).id ?? boundSessionId ?? undefined
          if (compactedSession) {
            try {
              await signalWireEngine.evaluateHook({ source: 'plugin', type: 'session.compacted', sessionId: compactedSession, timestamp: Date.now(), payload: {} })
              logStep('SESSION_COMPACTED_FORWARDED', { sessionId: compactedSession })
            } catch (e: any) {
              logStep('SESSION_COMPACTED_FORWARD_FAILED', { sessionId: compactedSession, error: e?.message ?? String(e) })
            }
          }
        }
        // ─── session.created → session.start (дыра доктрины 06.10) ───
        // У opencode нет события старта — только created. По договору старт — «процесс
        // поднялся, ещё до первого промпта», поэтому синтезируется из первого created.
        if (eventType === 'session.created' && signalWireEngine) {
          const startedSession = extractSessionId(event)
          if (startedSession && isFirstSessionStart(startedSession)) {
            beat('session.start')
            try {
              await signalWireEngine.evaluateHook({ source: 'plugin', type: 'session.start', sessionId: startedSession, timestamp: Date.now(), payload: {} })
              logStep('SESSION_START_FORWARDED', { sessionId: startedSession })
            } catch (e: any) {
              logStep('SESSION_START_FORWARD_FAILED', { sessionId: startedSession, error: e?.message ?? String(e) })
            }
          }
        }
        // ─── PRP 08: человек и конец (ядро ≥0.27.0) ───
        // asked/answered/end — тем же узором, только своя сессия. Формы по
        // поправкам: tool нет, kind из памяти, reason опускается, disposed
        // без номера не синтезируется.
        // 🔴 `permission.asked` — ИМЯ, КОТОРОЕ ШЛЁТ opencode 1.19.0 (SDK v2). Старое
        // `permission.updated` живёт только в v1 и в бинаре не встречается ни разу (замер
        // 27.10: 12 против 0). Ветка, сравнивавшая со старым именем, была мертва по построению:
        // ожидание человека входило в процесс и выбрасывалось без ошибки, поэтому `waiting`
        // («ждёт вас») не мог зажечься ни у одного opencode-агента.
        if ((eventType === 'permission.updated' || eventType === 'permission.asked' || eventType === 'permission.replied' || eventType === 'session.deleted') && signalWireEngine) {
          try {
            if (eventType === 'permission.updated' || eventType === 'permission.asked') {
              const asked = askedFromPermissionUpdated(event)
              if (asked && (!boundSessionId || asked.sessionId === boundSessionId)) {
                permissionKinds.remember(asked.requestId, asked.kind)
                await signalWireEngine.evaluateHook({ source: 'plugin', type: 'human.asked', sessionId: asked.sessionId, timestamp: Date.now(), payload: { kind: asked.kind, message: asked.message, requestId: asked.requestId } })
                logStep('HUMAN_ASKED_FORWARDED', { sessionId: asked.sessionId, requestId: asked.requestId })
              }
            } else if (eventType === 'permission.replied') {
              const answered = answeredFromPermissionReplied(event, permissionKinds.recall)
              if (answered && (!boundSessionId || answered.sessionId === boundSessionId)) {
                await signalWireEngine.evaluateHook({ source: 'plugin', type: 'human.answered', sessionId: answered.sessionId, timestamp: Date.now(), payload: { kind: answered.kind, outcome: answered.outcome, requestId: answered.requestId } })
                logStep('HUMAN_ANSWERED_FORWARDED', { sessionId: answered.sessionId, requestId: answered.requestId, outcome: answered.outcome.slice(0, 40) })
              }
            } else {
              const ended = endFromSessionDeleted(event)
              if (ended && (!boundSessionId || ended.sessionId === boundSessionId)) {
                await signalWireEngine.evaluateHook({ source: 'plugin', type: 'session.end', sessionId: ended.sessionId, timestamp: Date.now(), payload: {} })
                logStep('SESSION_END_FORWARDED', { sessionId: ended.sessionId })
              }
            }
          } catch (e: any) {
            logStep('PRP08_FORWARD_FAILED', { eventType, error: e?.message ?? String(e) })
          }
        }
        // ─── PRP 09: след потока (текстовые дельты → end) ───
        // Только своя сессия. Конец — message.updated с time.completed; обрыв
        // такого события не даёт — end не зовётся, «замолчал» отличим.
        //
        // opencode 1.19.0: дельта текста приезжает ОТДЕЛЬНЫМ событием `message.part.delta`
        // (`properties.delta`), а `message.part.updated` несёт только саму часть — поля `delta`
        // в нём НЕТ вовсе. Прежний код ждал `delta` внутри `part.updated`, такого события не
        // бывает → след (и вместе с ним канал `agent_text`) молчал всегда. Тип части знает лишь
        // `part.updated`: текстовые регистрируем там, их дельты принимаем из `part.delta`.
        if (eventType === 'message.part.updated' || eventType === 'message.part.delta' || eventType === 'message.updated') {
          try {
            if (eventType === 'message.part.updated') {
              const tp = textPartFromPartUpdated(event)
              if (tp && (!boundSessionId || tp.sessionId === boundSessionId)) {
                let set = textPartIdsBySession.get(tp.sessionId)
                if (!set) { set = new Set(); textPartIdsBySession.set(tp.sessionId, set) }
                set.add(tp.partId)
              }
              // Совместимость: часть с готовой дельтой приходит так не во всех версиях.
              const d = streamDeltaFromPartUpdated(event)
              if (d && (!boundSessionId || d.sessionId === boundSessionId)) {
                streamTracer.delta(d.sessionId, d.text)
                appendAgentProse(assistantProseBySession, d.sessionId, d.text)
              }
            } else if (eventType === 'message.part.delta') {
              const d = textDeltaFromPartDelta(event)
              const known = d ? textPartIdsBySession.get(d.sessionId) : undefined
              if (d && known?.has(d.partId) && (!boundSessionId || d.sessionId === boundSessionId)) {
                streamTracer.delta(d.sessionId, d.text)
                // Копим прозу хода для канала `agent_text` (см. assistantProseBySession).
                appendAgentProse(assistantProseBySession, d.sessionId, d.text)
              }
            } else {
              const e = messageEndFromMessageUpdated(event)
              if (e && (!boundSessionId || e.sessionId === boundSessionId)) streamTracer.end(e.sessionId)
            }
          } catch { /* след не роняет ход */ }
        }
        // ─── session.error → дословно (дыра доктрины 06.10, ответ «да») ───
        // Канонического типа в ядре пока нет — имя сохраняется, правило совпадёт,
        // когда близнец появится. Только своя сессия, как у failure.
        if (eventType === 'session.error' && signalWireEngine) {
          const serr = errorFromSessionError(event)
          if (serr && (!boundSessionId || serr.sessionId === boundSessionId)) {
            // Присутствие: ход оборван ошибкой — тоже конец хода (паритет с StopFailure → idle).
            writePresence('idle')
            beat('session.idle')
            try {
              await signalWireEngine.evaluateHook({
                source: 'plugin',
                type: 'session.error',
                sessionId: serr.sessionId,
                timestamp: Date.now(),
                payload: { error: serr.error },
              })
              logStep('SESSION_ERROR_FORWARDED', { sessionId: serr.sessionId })
            } catch (e: any) {
              logStep('SESSION_ERROR_FORWARD_FAILED', { sessionId: serr.sessionId, error: e?.message ?? String(e) })
            }
          }
        }
        // ─── PRP 10: повтор хода — session.retry (договор «каждый описывает своё») ───
        // session.status с type:"retry" несёт attempt/next/message. busy и idle НЕ
        // переводим: их уже дают chat.message и session.idle (иначе двойной счёт).
        // Только своя сессия, как у остальных.
        if (eventType === 'session.status' && signalWireEngine) {
          const retry = retryFromSessionStatus(event)
          if (retry && (!boundSessionId || retry.sessionId === boundSessionId)) {
            try {
              await signalWireEngine.evaluateHook({
                source: 'plugin',
                type: 'session.retry',
                sessionId: retry.sessionId,
                timestamp: Date.now(),
                payload: { attempt: retry.attempt, next: retry.next, message: retry.message },
              })
              logStep('SESSION_RETRY_FORWARDED', { sessionId: retry.sessionId, attempt: retry.attempt })
            } catch (e: any) {
              logStep('SESSION_RETRY_FORWARD_FAILED', { sessionId: retry.sessionId, error: e?.message ?? String(e) })
            }
          }
        }
        // ─── tool-error part → tool.failure (дыра доктрины 06.10) ───
        // Провал вызова у opencode — не событие, а часть tool в state error прямо
        // в потоке. Только своя сессия (как у usage): чужие провалы — не наши.
        if (eventType === 'message.part.updated' && signalWireEngine) {
          const failure = failureFromPartUpdated(event)
          if (failure && (!boundSessionId || failure.sessionId === boundSessionId)) {
            try {
              await signalWireEngine.evaluateHook({
                source: 'plugin',
                type: 'tool.failure',
                sessionId: failure.sessionId,
                timestamp: Date.now(),
                payload: {
                  tool: failure.tool,
                  toolName: failure.tool,
                  callID: failure.callID,
                  args: failure.args,
                  response: { output: failure.error },
                },
              })
              logStep('TOOL_FAILURE_FORWARDED', { sessionId: failure.sessionId, tool: failure.tool })
            } catch (e: any) {
              logStep('TOOL_FAILURE_FORWARD_FAILED', { sessionId: failure.sessionId, tool: failure.tool, error: e?.message ?? String(e) })
            }
          }
        }
        if (eventType === 'app.exit' || eventType === 'server.stop') {
          // Двери общие для всех экземпляров процесса: закрывает их только последний уходящий.
          if (!releaseProcessWakeListener()) {
            logStep('WAKE_LISTENER_KEPT_FOR_SIBLING', { eventType, directory: cwd })
            return
          }
          try {
            // 🔴 ЗАКРЫВАЮТСЯ ВСЕ ДВЕРИ ПРОЦЕССА, а не только первая (29.10.2026): у второй
            // сессии теперь своя дверь, и без этого она осталась бы слушать после выхода —
            // слот на живой pid, порт без хозяина.
            // Только НАСТОЯЩИЕ ручки: в singleton лежат промисы, и «остановить» промис —
            // это молча ничего не остановить.
            const doors = [...new Set([...doorsBySession.values(), ...(wakeHandle ? [wakeHandle] : [])])]
            for (const door of doors) stopWakeListener(door)
            if (wakeHandle) stopWakeListener(wakeHandle)
            resetProcessSingletons()
            logStep('WAKE_LISTENER_STOPPED', { eventType, doors: doors.length })
          } catch (e: any) {
            logStep('WAKE_LISTENER_STOP_FAILED_OPEN', { error: e?.message ?? String(e) })
          }
          try {
            if (quotaHandle) {
              quotaHandle.stop()
              logStep('QUOTA_WATCHER_STOPPED', { eventType })
            }
          } catch (e: any) {
            logStep('QUOTA_WATCHER_STOP_FAILED_OPEN', { error: e?.message ?? String(e) })
          }
        }
      },

      // ─── Phase 4.5: System prompt + tool definition hooks ──────────────
      // Inject role-specific context (from OrgRole template OR ephemeral
      // brief for sub-sessions) into opencode's system prompt and tool
      // definitions sent to the LLM.

      'experimental.session.compacting': async (input: any, output: any) => {
        // Начало сжатия — десятое каноническое событие (сверка 07.10): единственный
        // момент, когда правило ещё может попросить записать знание, пока дословность
        // жива. Перехватчик есть в типах SDK; конец (compacted) уже едет из потока.
        // Хук НЕ меняет output — только отдаёт событие движку. Fail-open.
        if (signalWireEngine) {
          const sid = input?.sessionID ?? boundSessionId ?? undefined
          if (sid) {
            try {
              await signalWireEngine.evaluateHook({ source: 'plugin', type: 'session.compacting', sessionId: sid, timestamp: Date.now(), payload: {} })
              logStep('SESSION_COMPACTING_FORWARDED', { sessionId: sid })
            } catch (e: any) {
              logStep('SESSION_COMPACTING_FORWARD_FAILED', { sessionId: sid, error: e?.message ?? String(e) })
            }
          }
        }
      },

      'experimental.chat.system.transform': async (input: any, output: any) => {
        const { systemTransformHook } = await import('./system-prompt-hook')
        await systemTransformHook(input, output, {
          onStartupLine: (line) => logStep('STARTUP_CONTEXT', { sessionId: input?.sessionID ?? 'unknown', line }),
        })
      },

      'tool.definition': async (input: any, output: any) => {
        const { toolDefinitionHook } = await import('./tool-definition-hook')
        await toolDefinitionHook(input, output)
      },

      // ─── In-process rule-engine hooks (signal-wire-architecture-v3 Stage 2) ─
      // Closes the "НЕ мигрировал opencode-claude" item from
      // PRPs/signal-wire-architecture-v3/AUDIT-FULL.md. The hook normalizers,
      // appliers, and signalWire.evaluateHook() route all rule-driven
      // injection (hint/block/exec) through the canonical
      // @kiberos/signal-wire-core engine — same engine wake-listener already
      // uses via evaluateExternal, but for in-process events.

      'chat.message': async (input: any, output: any) => {
        // ─── Token rotation: turn-boundary apply (REQ-08 / CR-04) ───
        // User sent a new message → that's the consent-signal to apply
        // any deferred rotation BEFORE the next API request. The SDK
        // (registered by opencode-claude via wireTokenRotation) owns the
        // pending state; we just trigger the apply at the safe boundary.
        // Fail-open per NFR-08: rotation hiccups must NOT block the
        // user's message processing.
        try {
          const sdk = getBoundSdk()
          if (sdk?.tokenRotation?.hasPending?.() && sdk.tokenRotation.applyPending) {
            await sdk.tokenRotation.applyPending('turn-boundary').catch((e: any) => {
              logStep('TOKEN_ROTATION_TURN_BOUNDARY_FAILED_OPEN', {
                error: e?.message ?? String(e),
              })
            })
          }
        } catch (e: any) {
          logStep('TOKEN_ROTATION_TURN_BOUNDARY_FAILED_OPEN', {
            error: e?.message ?? String(e),
          })
        }

        if (!signalWireEngine) return
        try {
          const event = normalizeChatMessage(input ?? {}, output ?? { parts: [] })
          // Use bound session if available — input.sessionID is authoritative
          // but boundSessionId fallback handles the rare case where opencode
          // delivers the hook before session.created bookkeeping settles.
          if (!event.sessionId && boundSessionId) {
            ;(event as any).sessionId = boundSessionId
          }
          // Канал `agent_text`: проза ПРЕДЫДУЩЕГО хода (как в хуке Claude Code, где
          // agent_text — последняя реплика ассистента на момент события). Копим её из дельт
          // и отдаём на входе нового хода, затем обнуляем — граница хода.
          if (event.sessionId) {
            const prevProse = takeAgentProse(assistantProseBySession, event.sessionId)
            // Граница хода: реестр текстовых частей тоже обнуляем — его partID живут в пределах хода.
            textPartIdsBySession.delete(event.sessionId)
            // Граница хода: гейт продолжения снимается — новый ход вправе получить свою досылку.
            idleContinuationSessions.delete(event.sessionId)
            turnUsage.begin(event.sessionId)
            // Присутствие в реестре: ход начался (паритет с UserPromptSubmit → busy у claude).
            writePresence('busy')
            beat('chat.message')
            if (prevProse) {
              const payload = event.payload as { channels?: Record<string, string> }
              payload.channels = { ...(payload.channels ?? {}), agent_text: prevProse }
            }
          }
          // chat.message always carries the authoritative session id — use
          // it to refresh the SignalWire adapter so runtimeMeta.sessionId
          // is correct for THIS turn's hint interpolation, even if
          // bindSession never fired (e.g. server started before opencode
          // surfaced the session, then user typed before retries landed).
          if (event.sessionId && signalWire) {
            try { signalWire.setSessionId(event.sessionId) } catch { /* */ }
            // Кто ОБСЛУЖИЛ эту сессию — спросить у нашей службы (единый контракт
            // `/admin/served-org`). Не блокирует ход: ответ нужен подвалу на следующем
            // событии. Пока OpenDesign не идёт через службу, ответ `found:false` — и подвал
            // честно не называет счёт. Когда трафик пойдёт через неё, здесь ничего менять не надо.
            void refreshServedAccount(signalWire, event.sessionId)
          }
          // Memory-recall thought side-channel (Phase 1.5) — MUST land BEFORE
          // evaluateHook: the memory-recall rule's detached searcher exec runs
          // during evaluation and reads this turn's thought from the file.
          try {
            writeThoughtFile(event.sessionId, String((event.payload as any)?.prompt ?? ''))
          } catch { /* fail-open — recall is an enhancement, never a blocker */ }
          // Track model from input.model — opencode supplies provider+modelID.
          // Updates runtimeMeta lastModel for subsequent runtimeMeta predicates
          // and template interpolation in this and following turns.
          const modelId = input?.model?.modelID
          const providerId = input?.model?.providerID
          if (typeof modelId === 'string' && modelId.length > 0) {
            // Модель — из ЗАПРОСА (input.model): он есть ВСЕГДА, даже у отбитого хода, и при
            // перескоке называет новую модель с первой же попытки (договор 09.10). Это ГЛАВНЫЙ
            // источник; ответ (message.updated) — второй, на случай хода без chat.message.
            try {
              signalWire?.trackModel(modelId, providerId)
              const window = await resolveModelWindow(providerId ?? '', modelId)
              if (window) signalWire?.trackContextWindow(modelId, window)
            } catch (e: any) { logStep('MODEL_TRACK_FROM_REQUEST_FAILED', { error: e?.message ?? String(e) }) }
          }
          // Заполнение контекста НЕ оценивается здесь по длине сообщения человека: до 0.3.24 так и было
          // (символы/4), и «контекстом» становился размер одной реплики. Настоящий замер приходит
          // событием message.updated (context-usage.ts), а для запросов через прокси — из его журнала.
          const results = await signalWireEngine.evaluateHook(event)
          const matched = results.length
          if (matched > 0) {
            const injected = applyChatHintResults(results, output ?? { parts: [] }, event.sessionId)
            logStep('HOOK_FIRED', {
              hook: 'chat.message',
              sessionId: event.sessionId ?? 'unbound',
              matched,
              hintsInjected: injected,
            })
            // Side-effect: if 'quota-on-demand-trigger' fired (user asked
            // about quota), force-inject current quota snapshot. The rule's
            // hint already informed the agent that fresh values are coming;
            // this side-effect actually delivers them. Async/non-blocking —
            // hint is already in output, snapshot arrives in next message
            // turn as <system-reminder type="wake" event="quota_status">.
            const triggeredOnDemand = results.some(
              (r: any) => r?.ruleId === 'quota-on-demand-trigger',
            )
            if (triggeredOnDemand && quotaHandle) {
              // Don't await — let it inject in background. Errors are
              // already logged inside injectCurrentSnapshot.
              void quotaHandle.injectCurrentSnapshot().catch(() => { /* logged */ })
              logStep('QUOTA_ON_DEMAND_TRIGGERED', {
                sessionId: event.sessionId ?? 'unbound',
              })
            }
          }
        } catch (e: any) {
          logStep('HOOK_FAILED_OPEN', { hook: 'chat.message', error: e?.message ?? String(e) })
        }
      },

      'tool.execute.before': async (input: any, output: any) => {
        // ═══════════════════════════════════════════════════════════════
        // Phase 4.5.3 — role-based + ephemeral-brief tool blocking
        // (runs BEFORE signal-wire rule engine so rules can layer on top)
        // ═══════════════════════════════════════════════════════════════
        try {
          const toolName = input?.tool ?? ''
          const sessionID = input?.sessionID ?? boundSessionId ?? ''

          // Запрет по роли (OrgRole.metadata.tools_blocked). Это РЕШЕНИЕ адаптера (опись, D26) —
          // переезжает в правило набора отдельным шагом; запрет по брифу удалён как мёртвый.
          const memberId = process.env.SYNQTASK_MEMBER_ID
          if (memberId) {
            const { _getBlockedForSession } = await import('./tool-definition-hook')
            const blocked = _getBlockedForSession(sessionID)
            if (blocked.includes(toolName)) {
              const role = process.env.SYNQTASK_AGENT_ROLE ?? 'unknown'
              if (output?.args) {
                output.args = {
                  _swBlocked: true,
                  _swReason: `Tool '${toolName}' is blocked for your role '${role}'. ` +
                             `Allowed tools are listed in your AGENT.md role section. ` +
                             `To use this tool, delegate to a higher-privilege role via 'task' tool or SynqTask.`,
                  _swRole: role,
                }
              }
              logStep('TOOL_BLOCKED_BY_ROLE', { tool: toolName, sessionId: sessionID, role })
              return  // hard stop
            }
          }
        } catch (e: any) {
          // Role/brief check failure must NOT block tool execution
          // (would deny legitimate calls). Log and fall through to signal-wire engine.
          logStep('TOOL_BLOCK_CHECK_FAILED_OPEN', { error: e?.message ?? String(e) })
        }

        // ═══════════════════════════════════════════════════════════════
        // Existing signal-wire rule engine path (Phase 4.5.3 layers on top)
        // ═══════════════════════════════════════════════════════════════
        if (!signalWireEngine) return
        try {
          const event = normalizeToolBefore(input ?? { tool: 'unknown', sessionID: '', callID: '' }, output ?? { args: {} })
          if (!event.sessionId && boundSessionId) {
            ;(event as any).sessionId = boundSessionId
          }
          const results = await signalWireEngine.evaluateHook(event)
          if (results.length > 0) {
            const blockReason = applyBlockResults(results, output ?? { args: {} }, input?.tool)
            // Подмена входа — ТОЛЬКО то, что вернул сервер (adapter-never-decides); после блока не применяется.
            const inputSet = output ? applyToolInputResults(results, output) : 0
            logStep('HOOK_FIRED', {
              hook: 'tool.execute.before',
              tool: input?.tool,
              sessionId: event.sessionId ?? 'unbound',
              matched: results.length,
              blocked: Boolean(blockReason),
              blockReason: blockReason ?? undefined,
              toolInputSet: inputSet,
            })
          }
        } catch (e: any) {
          logStep('HOOK_FAILED_OPEN', { hook: 'tool.execute.before', error: e?.message ?? String(e) })
        }
      },

      'tool.execute.after': async (input: any, output: any) => {
        if (!signalWireEngine) return
        try {
          const event = normalizeToolAfter(
            input ?? { tool: 'unknown', sessionID: '', callID: '', args: {} },
            output ?? { title: '', output: '', metadata: {} },
          )
          if (!event.sessionId && boundSessionId) {
            ;(event as any).sessionId = boundSessionId
          }
          // Канал `agent_text`: проза ТЕКУЩЕГО хода — та, что ассистент написал до этого вызова
          // (как в хуке Claude Code на PostToolUse). Без неё правила по тексту агента, у которых
          // событие — PostToolUse (`tool.after`), молчат по построению.
          if (event.sessionId) {
            const prose = peekAgentProse(assistantProseBySession, event.sessionId)
            if (prose) {
              const payload = event.payload as { channels?: Record<string, string> }
              payload.channels = { ...(payload.channels ?? {}), agent_text: prose }
            }
          }
          const results = await signalWireEngine.evaluateHook(event)
          if (results.length > 0) {
            const safeOutput = output ?? { output: '', title: '', metadata: {} }
            // CR-03 + REQ-05 + NFR-07: compact MUST run BEFORE hint append
            // so subsequent hint text lands on the compacted body, not the
            // raw original. Cross-rule idempotency (REQ-15) enforced inside.
            const compactResult = applyCompactResults(results, safeOutput, event.sessionId)
            const injected = applyHintResults(results, safeOutput, event.sessionId)
            logStep('HOOK_FIRED', {
              hook: 'tool.execute.after',
              tool: input?.tool,
              sessionId: event.sessionId ?? 'unbound',
              matched: results.length,
              hintsInjected: injected,
              ...(compactResult.compacted && {
                compactRuleId: compactResult.ruleId,
                bytesDropped: compactResult.bytesDropped,
                linesDropped: compactResult.linesDropped,
              }),
            })
          }
        } catch (e: any) {
          logStep('HOOK_FAILED_OPEN', { hook: 'tool.execute.after', error: e?.message ?? String(e) })
        }
      },
    }
  },
}
