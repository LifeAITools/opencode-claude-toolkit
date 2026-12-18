import { CodexDecisions } from '../codex-decisions'
import { recordRoute } from '../served-route.js'
/**
 * Codex door — POST /codex/v1/messages (Anthropic in, Responses out) for the ChatGPT subscription
 * (12.12.2026, founder's word TG 106809/106813/106824/106828).
 *
 * Sits behind the mediator like every other door: the mediator's route is `anthropic/<gpt-slug>` with
 * `api_base` pointing here, so all three harnesses reach GPT exactly the way they reach Claude today.
 * The door only translates (spark-translate, already in production for Spark), signs the request with
 * the subscription login (codex-token.ts — the proxy is the token's single writer) and meters the answer.
 *
 * WHY NOT LiteLLM's OWN `chatgpt/` PROVIDER: measured 12.12.2026 — without an auth file its authenticator
 * polls the device-code flow for up to 15 minutes inside the only worker and the whole front stops
 * answering. Behind this door a bad token fails ONE request with a named error and nothing else moves.
 *
 * TWO RULES THE DOOR ENFORCES (founder, TG 106828):
 *   • effort is chosen by the caller and travels to the backend; when nobody chose, the role default applies;
 *   • a conversation that started on ANOTHER model may not continue here with its whole context — that
 *     would be a cold cache write. Such a turn is refused the way the cache guard refuses ("Cache guard"),
 *     and the session is meant to be RESTARTED, not migrated. A newborn conversation arrives with its
 *     first message only and is let through.
 */

import { createHash } from 'crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ModuleContext, ProxyModule, RouteDefinition } from '../module.js'
import type { ProxyConfig } from '../config.js'
import { EVENT } from '../event-bus.js'
import { ActiveBytes } from '../codex-active-bytes.js'
import { matchCapture, sha256Bytes } from '../codex-bytes.js'
import { captureBody } from '../body-capture.js'
import { CLAUDE_LOCAL } from '../quota-paths.js'
import { readCallerSession, resolveSessionIdentity } from '../session-identity.js'
import { hasMarkerInLastUserMessage } from './go-door.js'
import { CodexAuthError, CodexTokenStore, type CodexAuth } from '../codex-token.js'
import { consumeConsent, loadKeepaliveConfig } from '@life-ai-tools/claude-code-sdk'
import { assessCodexInput, COLD_LIMIT, recentCodexTurns } from '../codex-cold-guard.js'
import { appendCodexUsage, roleFromInstructions, type CodexUsageRow } from '../codex-usage-ledger.js'
import { forecastBirth, reconcile, compareLive } from '../codex-forecast'
import { catalogDigest, CatalogVotes, pinnedCatalog } from '../catalog-layout.js'
import { layoutForBucket, splitFamily, splitBucket } from '../codex-dsh-layout.js'
import { commonBucket, commonFamily, chooseCacheSessionHeader, SharedNameLoad, type Lineage, type CacheArm } from '../codex-cache-header.js'
import { isCodexEffort, resolveCodexEffort, type CodexEffort } from '../codex-effort.js'
import {
  translateToResponsesBody,
  translateFromResponsesObject,
  transformResponsesSSEToAnthropic,
  sparkErrorResponse,
  sparkCorsPreflight,
  type MessagesRequest,
  type ResponsesObject,
} from '../spark-translate.js'

/** Closed list on purpose: only the newest of each line (founder, TG 106828). CODEX_MODELS overrides it. */
import { DEFAULT_CODEX_MODELS } from '../../../../src/model-facts.js'
export { DEFAULT_CODEX_MODELS }

export function codexModels(override: string | undefined): string[] {
  const list = (override ?? '').split(',').map(s => s.trim()).filter(Boolean)
  return list.length > 0 ? list : [...DEFAULT_CODEX_MODELS]
}

export function codexDoorReadiness(cfg: ProxyConfig): { configured: boolean; missing: string[] | undefined } {
  const missing: string[] = []
  if (!existsSync(cfg.codexAuthPath)) missing.push(`CODEX_AUTH_PATH (${cfg.codexAuthPath})`)
  return { configured: missing.length === 0, missing: missing.length === 0 ? undefined : missing }
}

/** Newborn = nobody has answered yet: no assistant turn, no tool result. */
export function isFirstTurn(body: MessagesRequest): boolean {
  return (body.messages ?? []).every(m =>
    m.role !== 'assistant'
    && !(Array.isArray(m.content) && m.content.some((b: any) => b?.type === 'tool_result')))
}

function shortHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 8)
}

function approxTokens(body: unknown): number {
  return Math.round(JSON.stringify(body ?? '').length / 4)
}

// ─── Birth registry ────────────────────────────────────────────────────────────────────────────────

type PinnedHead = { catalog?: string; digest: string; trunk?: string }

export function readLineage(dir: string | undefined, session: string): Lineage | undefined {
  if (!dir) return
  const id = createHash('sha256').update(session).digest('hex').slice(0, 32)
  try {
    const { trunk, parent, order } = JSON.parse(readFileSync(join(dir, id + '.json'), 'utf8'))
    const valid = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v)
    if (valid(trunk) && (parent === null || valid(parent))) return { trunk, parent, ...(order?.prefixLayout === 'common-v2' && {commonLayout:true as const}) }
  } catch { /* Older or non-DSH client. Select using the translated prefix alone. */ }
}

// A cold cache does not end a session. Retain its identity across long pauses.

/** Sessions whose first turn the door has seen. On disk: the rule must survive a proxy restart. */
export class CodexBirthRegistry {
  private readonly seen = new Map<string, number>()
  /** Группа сравнения общего session_id, решённая ОДИН РАЗ при рождении сессии и больше не меняющаяся (смена доли не должна перебрасывать живую сессию). */
  private readonly arms = new Map<string, CacheArm>()
  /** Готовое имя заголовка, выданное при рождении (для shared — с хэшем инструментов и ведром): смена числа вёдер или набора не переселяет живую сессию. */
  private readonly heads = new Map<string, PinnedHead>()
  private readonly names = new Map<string, string>()
  constructor(private readonly path: string, private readonly now: () => number = () => Date.now()) {
    try {
      if (existsSync(path)) {
        const raw = JSON.parse(readFileSync(path, 'utf8'))
        for (const [id, at] of Object.entries<any>(raw?.sessions ?? {})) {
          if (id && typeof at === 'number' && Number.isFinite(at)) this.seen.set(id, at)
        }
        for (const [id, arm] of Object.entries<any>(raw?.arms ?? {})) {
          if (this.seen.has(id) && (arm === 'shared' || arm === 'control' || arm === 'off')) this.arms.set(id, arm)
        }
        for (const [id, head] of Object.entries<any>(raw?.heads ?? {})) {
          if (this.seen.has(id) && typeof head?.digest === 'string') this.heads.set(id, head)
        }
        for (const [id, name] of Object.entries<any>(raw?.names ?? {})) {
          if (this.seen.has(id) && typeof name === 'string' && name.length > 0 && name.length < 200) this.names.set(id, name)
        }
      }
    } catch { /* unreadable registry starts empty: the guard then refuses old conversations, which is the safe side */ }
  }
  has(id: string): boolean { return this.seen.has(id) }
  /** Группа, решённая при рождении; undefined — сессия родилась ДО этого механизма (общего имени ей не давать). */
  armOf(id: string): CacheArm | undefined { return this.arms.get(id) }
  /** Готовое имя заголовка, решённое при рождении; undefined — не решалось (или родилась до механизма). */
  nameOf(id: string): string | undefined { return this.names.get(id) }
  headOf(id: string): PinnedHead | undefined { return this.heads.get(id) }
  pinExisting(id: string, head: PinnedHead): void {
    if (!this.seen.has(id) || this.heads.has(id)) return
    this.heads.set(id, head)
    this.persist()
  }
  setArm(id: string, arm: CacheArm, name?: string, head?: PinnedHead): void {
    if (!id || this.arms.has(id)) return
    if (!this.seen.has(id)) this.seen.set(id, this.now())
    this.arms.set(id, arm)
    if (name) this.names.set(id, name)
    if (head) this.heads.set(id, head)
    this.persist()
  }
  add(id: string): void {
    if (!id || this.seen.has(id)) return
    this.seen.set(id, this.now())
    this.persist()
  }
  private persist(): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      const tmp = `${this.path}.tmp-${process.pid}`
      const sessions = Object.fromEntries(this.seen)
      const arms = Object.fromEntries([...this.arms].filter(([id]) => id in sessions))
      const names = Object.fromEntries([...this.names].filter(([id]) => id in sessions))
      const heads = Object.fromEntries([...this.heads].filter(([id]) => id in sessions))
      writeFileSync(tmp, JSON.stringify({ version: 1, sessions, arms, names, heads }))
      renameSync(tmp, this.path)
    } catch { /* the registry lives in memory for this run; nothing else may break on it */ }
  }
}

// ─── Metering ─────────────────────────────────────────────────────────────────────────────────────

export interface CodexRateWindow { name: string; windowMinutes: number; usedFraction: number | null; resetAt: string | null }
export interface CodexRate {
  planType: string | null
  activeLimit: string | null
  windows: CodexRateWindow[]
  credits: { has: boolean; balance: number; unlimited: boolean }
}

const num = (v: string | null): number | null => {
  if (v === null || v.trim() === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}
const iso = (epochSec: string | null): string | null => {
  const n = num(epochSec)
  return n === null ? null : new Date(n * 1000).toISOString()
}

/**
 * Usage and quota of the subscription as the backend reports them on EVERY answer
 * (measured 12.12.2026): primary window = weekly (10080 min), secondary = the short window
 * (absent on the "prolite" plan: 0 minutes, empty reset). Percent, not tokens: the plan is not billed per token.
 */
export function parseCodexRateHeaders(h: Headers): CodexRate | null {
  const used = h.get('x-codex-primary-used-percent')
  if (used === null) return null
  const windows: CodexRateWindow[] = []
  const push = (name: string, usedRaw: string | null, minutesRaw: string | null, resetRaw: string | null) => {
    const minutes = num(minutesRaw) ?? 0
    // A window of 0 minutes is the provider's way of saying "no such window on this plan" — not a number to show.
    if (minutes <= 0) return
    windows.push({ name, windowMinutes: minutes, usedFraction: num(usedRaw) === null ? null : num(usedRaw)! / 100, resetAt: iso(resetRaw) })
  }
  push('week', used, h.get('x-codex-primary-window-minutes'), h.get('x-codex-primary-reset-at'))
  push('5h', h.get('x-codex-secondary-used-percent'), h.get('x-codex-secondary-window-minutes'), h.get('x-codex-secondary-reset-at'))
  return {
    planType: h.get('x-codex-plan-type'),
    activeLimit: h.get('x-codex-active-limit'),
    windows,
    credits: {
      has: h.get('x-codex-credits-has-credits') === 'True',
      balance: num(h.get('x-codex-credits-balance')) ?? 0,
      unlimited: h.get('x-codex-credits-unlimited') === 'True',
    },
  }
}

/** The number carries its subject and its age (rail): account, plan, measurement time and where the figure came from. */
export function writeCodexQuota(path: string, auth: CodexAuth, rate: CodexRate, nowMs: number): void {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify({
      version: 1,
      provider: 'codex',
      account: { id: auth.accountId, email: auth.email },
      planType: rate.planType,
      activeLimit: rate.activeLimit,
      credits: rate.credits,
      windows: rate.windows.map(w => ({ ...w, source: 'response-header' })),
      measuredAt: new Date(nowMs).toISOString(),
      source: 'response-header',
    }))
    renameSync(tmp, path)
    // The same reading in the shape the common quota collector reads (`quota-status-<provider>.json`), so the
    // subscription sits beside Anthropic / GLM / OpenDesign in the unified picture and the agent footer.
    const unifiedPath = join(dirname(path), 'quota-status-codex.json')
    const utmp = `${unifiedPath}.tmp-${process.pid}`
    writeFileSync(utmp, JSON.stringify(toUnifiedCodexDoc(auth, rate, nowMs)))
    renameSync(utmp, unifiedPath)
  } catch { /* metering never breaks a turn */ }
}

/**
 * The collector's per-account shape. Percent-only meter: the plan is not billed per token, so there is no wallet.
 * A window of 0 minutes (no short window on this plan) was already dropped when parsing the headers.
 */
export function toUnifiedCodexDoc(auth: CodexAuth, rate: CodexRate, nowMs: number): Record<string, unknown> {
  const at = new Date(nowMs).toISOString()
  const windows = rate.windows.map(w => ({
    window: w.name === 'week' ? 'week' : w.name,
    util: w.usedFraction,
    resetIso: w.resetAt,
    resetAt: w.resetAt ? Date.parse(w.resetAt) : null,
  }))
  const util = (n: string) => rate.windows.find(w => w.name === n)?.usedFraction ?? null
  const reset = (n: string) => rate.windows.find(w => w.name === n)?.resetAt ?? null
  const account = auth.email ?? auth.accountId ?? 'codex-account'
  return {
    version: 1, provider: 'codex', updatedAt: at, measured_at: at, org: null, plan: rate.planType,
    accounts: {
      [account]: {
        accountHint: account, org: account, uid: auth.accountId, plan: rate.planType, billingMode: 'subscription',
        activeLimit: rate.activeLimit, windows,
        util5h: util('5h'), reset5hAt: reset('5h'), util7d: util('week'), reset7dAt: reset('week'),
      },
    },
  }
}

// ─── Responses SSE helpers ────────────────────────────────────────────────────────────────────────

function completedFromSseText(text: string): ResponsesObject | null {
  let found: ResponsesObject | null = null
  for (const block of text.split('\n\n')) {
    for (const line of block.split('\n')) {
      if (!line.startsWith('data:')) continue
      const payload = line.slice(line.indexOf(':') + 1).trim()
      if (!payload || payload === '[DONE]') continue
      try {
        const ev = JSON.parse(payload)
        if (ev?.type === 'response.completed' && ev.response) found = ev.response
      } catch { /* not a JSON event */ }
    }
  }
  return found
}

/** The backend is streamed-only: a non-stream caller gets the finished `response.completed` object. */
export async function accumulateResponsesSSE(upstream: Response): Promise<ResponsesObject> {
  const text = await upstream.text()
  const fromSse = completedFromSseText(text)
  if (fromSse) return fromSse
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.output)) return parsed as ResponsesObject
  } catch { /* fall through to the named error */ }
  throw new Error(`upstream gave no completed response: ${text.slice(0, 200)}`)
}

/** Passes bytes through untouched and hands the final `response.completed` to the meter. */
function tapCompleted(upstream: Response, onCompleted: (res: ResponsesObject) => void): Response {
  if (!upstream.body) return upstream
  const decoder = new TextDecoder()
  let buf = ''
  const body = upstream.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buf += decoder.decode(chunk, { stream: true })
      let idx: number
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const res = completedFromSseText(buf.slice(0, idx))
        buf = buf.slice(idx + 2)
        if (res) onCompleted(res)
      }
      controller.enqueue(chunk)
    },
  }))
  return new Response(body, { status: upstream.status, headers: upstream.headers })
}

// ─── Core ────────────────────────────────────────────────────────────────────────────────────────

export interface CodexDoorConfig {
  codexUpstreamUrl: string
  codexOauthTokenUrl: string
  codexOauthClientId: string
  codexOriginator: string
  codexUserAgent: string
  codexDefaultEffort: CodexEffort
  codexMaxConcurrent: number
  /** Доля НОВЫХ сессий (0..100), которым поставщику отдаётся общий session_id по модели; 0 — выключено (codex-cache-header.ts). */
  codexSharedSessionPercent?: number
  /** Число вёдер общего имени на модель и набор инструментов (1 — одно ведро); предел поставщика ~15 запросов в минуту на имя. */
  codexSharedBuckets?: number
  codexSharedBucketMax?: number
  /** Сколько запросов в минуту на ведро считается «полным» (предел поставщика ~15 на имя; запас на рост уже выданных сессий). */
  codexSharedBucketRpmCap?: number
  goRewriteGuardMarker: string
}

export interface CodexDeps {
  config: CodexDoorConfig
  models: string[]
  emit: (event: Record<string, unknown>) => void
  tokens: Pick<CodexTokenStore, 'get' | 'forceRefresh'>
  births: Pick<CodexBirthRegistry, 'has' | 'add' | 'armOf' | 'setArm' | 'nameOf'> & Partial<Pick<CodexBirthRegistry, 'headOf' | 'pinExisting'>>
  quotaPath: string
  /** Directory of the per-week usage ledgers (one file per weekly window). */
  usageLedgerDir: string
  /** Нагрузка на общие имена (в памяти); нет — создаётся на дверь. */
  sharedLoad?: SharedNameLoad
  lineageDir?: string
  recent?: Map<string, CodexUsageRow>
  decisions?: CodexDecisions
  decisionPath?: string
  consentPath?: string
  activeBytes?: ActiveBytes
  bucketPath?: string
  fetchImpl?: typeof fetch
  now?: () => number
}

export interface CodexWire {
  roleEffort?: string | null
  attempt?: string | null
  sessionId: string
  signal?: AbortSignal | null
}

/** One in-flight-call counter for the whole door: the plan's concurrency limit is not published. */
/** Профессия сессии из её инструкций: определяется один раз и помнится, пока дверь жива (тело запроса диск стирает за часы). */
const roleBySession = new Map<string, string | null>()
function sessionRole(sessionId: string | undefined, body: MessagesRequest): string | null {
  if (!sessionId) return null
  if (roleBySession.has(sessionId)) return roleBySession.get(sessionId) ?? null
  const sys = (body as { system?: unknown }).system
  const text = typeof sys === 'string' ? sys : Array.isArray(sys) ? sys.map((b: any) => (typeof b === 'string' ? b : b?.text ?? '')).join('\n\n') : ''
  const role = roleFromInstructions(text)
  if (roleBySession.size > 5000) roleBySession.clear()
  roleBySession.set(sessionId, role)
  return role
}

let inflightCalls = 0
export function codexInflight(): number { return inflightCalls }

/** Это 401 «ключ недействителен» (поставщик назвал `token_expired`)? Читает КОПИЮ тела: исходный ответ остаётся читаемым. */
async function isTokenExpiredBody(res: Response): Promise<boolean> {
  try {
    const text = await res.clone().text()
    return /token_expired|authentication token (has )?expired|token is expired/i.test(text)
  } catch { return false }
}

export async function serveCodexRequest(body: MessagesRequest, wire: CodexWire, deps: CodexDeps): Promise<Response> {
  const t0 = Date.now()
  const cfg = deps.config
  const emit = deps.emit
  const requestedAt = Date.now()
  const sessionId = wire.sessionId

  if (!body.model) return sparkErrorResponse(400, 'model is required', 'invalid_request_error')
  if (!deps.models.includes(body.model)) {
    return sparkErrorResponse(400, `model '${body.model}' is not served by the Codex door (served: ${deps.models.join(', ')})`, 'invalid_request_error')
  }
  if (!body.messages?.length) return sparkErrorResponse(400, 'messages is required', 'invalid_request_error')

  let knownBefore = deps.births.has(sessionId)
  if (!knownBefore) {
    const markerOk = hasMarkerInLastUserMessage(body, cfg.goRewriteGuardMarker)
    if (!markerOk && !isFirstTurn(body)) {
      const tokens = approxTokens(body)
      emit({ level: 'error', kind: EVENT.CODEX_MIGRATION_BLOCKED, sessionId, model: body.model, approxTokens: tokens, turns: body.messages.length })
      return sparkErrorResponse(400,
        `Cache guard: this conversation did not start on ${body.model}, and continuing it here would rewrite ~${tokens} tokens of context cold. ` +
        'Start a NEW session for this model: an old session is restarted, not migrated.',
        'invalid_request_error')
    }
  }

  let auth: CodexAuth
  try {
    auth = await deps.tokens.get()
  } catch (err: any) {
    const msg = String(err?.message ?? err).slice(0, 300)
    emit({ level: 'error', kind: EVENT.CODEX_TOKEN_FAILED, sessionId, msg, code: err?.code ?? null, httpStatus: err?.status ?? null })
    return sparkErrorResponse(503, `Codex login unavailable: ${msg}`, 'api_error')
  }
  if (!auth.accountId) {
    emit({ level: 'error', kind: EVENT.CODEX_TOKEN_FAILED, sessionId, msg: 'auth file carries no account_id', code: 'missing' })
    return sparkErrorResponse(503, 'Codex login carries no account id — sign the door in again', 'api_error')
  }

  if (inflightCalls >= cfg.codexMaxConcurrent) {
    const resp = sparkErrorResponse(429, `Codex door is at its concurrency cap (${cfg.codexMaxConcurrent}) — retry shortly`, 'rate_limit_error')
    resp.headers.set('retry-after', '2')
    return resp
  }

  // LiteLLM fast_pool supplies a default outside prompt bytes. An explicit
  // choice in the request, including disabled thinking, still wins.
  const effort = resolveCodexEffort(body, isCodexEffort(wire.roleEffort) ? wire.roleEffort : cfg.codexDefaultEffort)
  let translation
  try {
    translation = translateToResponsesBody(body, {
      reasoningEffort: effort.effort,
      extra: {
        // Streamed upstream regardless of the caller's wish; a non-stream caller gets the buffered object below.
        stream: true,
        store: false,
        include: ['reasoning.encrypted_content'],
        ...(sessionId ? { prompt_cache_key: sessionId } : {}),
      },
    })
  } catch (err: any) {
    return sparkErrorResponse(400, `Translation error: ${err?.message}`, 'invalid_request_error')
  }

  // Что уходит поставщику заголовком session_id (кэш ChatGPT привязан к нему): по умолчанию номер сессии, у части новых — общий «роль+модель».
  // Хэши того, что уйдёт поставщику (слово фаундера 14.12 и владельца dsh): по ним в журнале видно, какие пары «одинаковые инструменты,
  // разные инструкции» бывают и что из них читает кэш. 8 знаков sha256, считается один раз на запрос.
  const instructions = String((translation.body as any).instructions ?? '')
  const now = deps.now ?? Date.now
  if (!deps.recent) {
    try { deps.recent = recentCodexTurns(deps.usageLedgerDir, now()) }
    catch {
      deps.recent = new Map()
      if (existsSync(deps.usageLedgerDir)) emit({ level: 'warn', kind: EVENT.CODEX_ERROR, msg: 'cache history unavailable' })
    }
  }
  // A concurrent request may have established the pin during the token lookup.
  knownBefore = deps.births.has(sessionId)
  const previous = deps.recent.get(sessionId)
  if (!deps.sharedLoad) {
    deps.sharedLoad = new SharedNameLoad(now)
    if (deps.bucketPath && existsSync(deps.bucketPath)) {
      try { deps.sharedLoad.restore(JSON.parse(readFileSync(deps.bucketPath, 'utf8'))) }
      catch { emit({ level: 'warn', kind: EVENT.CODEX_ERROR, msg: 'bucket history unreadable' }) }
    }
  }
  const load = deps.sharedLoad
  const saveBuckets = () => {
    if (!deps.bucketPath) return
    try {
      const tmp = deps.bucketPath + '.' + process.pid
      writeFileSync(tmp, JSON.stringify(load.snapshot()), { mode: 0o600 })
      renameSync(tmp, deps.bucketPath)
    } catch { emit({ level: 'warn', kind: EVENT.CODEX_ERROR, msg: 'failed to persist bucket history' }) }
  }
  const buckets = cfg.codexSharedBuckets ?? 1
  const ceiling = Math.max(buckets, cfg.codexSharedBucketMax ?? 0)
  const cap = cfg.codexSharedBucketRpmCap ?? 10
  let wireInstructions = instructions
  const headHashes = {
    toolsHash: shortHash(JSON.stringify((translation.body as any).tools ?? [])),
    instrHash: shortHash(instructions),
  }
  let digest: string | undefined
  const headDigest = () => digest ??= createHash('sha256')
    .update(JSON.stringify([body.model, (translation.body as any).tools ?? [], wireInstructions])).digest('hex')
  const lineage = !knownBefore ? readLineage(deps.lineageDir, sessionId) : undefined
  const family = lineage?.commonLayout ? splitFamily(auth.accountId!, translation.body, translation.body.instructions ? 4 : 3) ?? commonFamily(auth.accountId!, translation.body.tools ?? [],
    instructions, translation.body.tool_choice) : undefined
  // Score the actual bytes for each candidate key. The winner's serialization
  // is then used unchanged for the guard, dump and POST. Never change the
  // durable caller id used by grants, session journals or provider accounting.
  const pinned = deps.births.headOf?.(sessionId)
  const catalog = knownBefore ? pinned?.catalog : family?.startsWith('v4-') && !previous && isFirstTurn(body)
    ? catalogDigest(translation.body.input,pinnedCatalog(join(homedir(),'.dsh-stand','session-pin'),sessionId))
    : undefined
  const votes=new CatalogVotes()
  const variants = new Map<string,{body:typeof translation.body;wireBody:string;raw:Buffer<ArrayBuffer>}>()
  const variant = (name:string,packed=false) => {
    const key = commonBucket(name) ? name : sessionId
    const slot = packed ? 'catalog/'+key : key
    let row = variants.get(slot)
    if (!row) {
      const body = key === sessionId ? translation.body : layoutForBucket(translation.body,key,packed ? catalog : undefined)
      const wireBody = JSON.stringify(body)
      row = {body,wireBody,raw:Buffer.from(wireBody)}
      variants.set(slot,row)
    }
    return row
  }
  let placement: CodexUsageRow['placement']
  const cacheHeader = (() => {
    const fixed = deps.births.armOf(sessionId)
    // Сессия уже имеет группу и имя — они не меняются до конца её жизни, какую бы долю или число вёдер ни выставили потом.
    if (fixed === 'shared') return { value: deps.births.nameOf(sessionId) ?? `shared:${body.model}`, arm: 'shared' as CacheArm }
    if (fixed !== undefined) return { value: sessionId, arm: fixed }
    // Группы нет: решаем ТОЛЬКО для рождающейся сессии; ранее известная (родилась до механизма) остаётся на своём номере.
    const choice = chooseCacheSessionHeader({
      sessionId, model: body.model, role: sessionRole(sessionId, body), percent: cfg.codexSharedSessionPercent ?? 0,
      bornAfterEnable: !knownBefore && !previous && isFirstTurn(body), approxTokens: approxTokens(body),
      toolsHash: family ?? headHashes.toolsHash, buckets: cfg.codexSharedBuckets ?? 1,
      pickBucket: (prefix) => {
        // A recheck after waiting for capacity must discard expired neighbors.
        votes.reset()
        const approved = deps.decisions?.armedBucket(sessionId, prefix, splitBucket(prefix + ":0") ? ceiling : buckets)
        return load.pickBucket(prefix, buckets, cap, instructions, lineage, view => { placement = view },
          (ref,name) => {
            const v = variant(name)
            const normal=matchCapture(ref, v.raw, v.body, deps.activeBytes)
            if (!catalog || !normal || !name.includes(':v4-')) return normal
            const other=variant(name,true)
            const packed=matchCapture(ref, other.raw, other.body, deps.activeBytes)
            if (!packed) return normal
            return votes.sample(name,normal.sharedMessageBytes,packed.sharedMessageBytes) ? packed : normal
          },
          createHash('sha256').update(auth.accountId!).digest('hex'), approved, ceiling)
      },
    })
    return choice
  })()
  const sharedName = cacheHeader.arm === 'shared' ? cacheHeader.value : ''
  const useCatalog = !!catalog && sharedName.includes(':v4-') && votes.use(sharedName)
  if (placement && catalog && sharedName.includes(':v4-'))
    Object.assign(placement,{catalogLayout:votes.report(sharedName)})
  const selected = variant(sharedName,useCatalog)
  // Hash exactly what the guard, receipts, and upstream POST see after v3 ordering.
  if (selected.body.tools !== translation.body.tools)
    headHashes.toolsHash = shortHash(JSON.stringify(selected.body.tools ?? []))
  // The v4 role is covered by the signed input digest. Hash and charge
  // only the remaining top-level directive here. Keep the original role
  // for placement cohorts, rather than grouping every role by the stub.
  wireInstructions = selected.body.instructions ?? ''
  headHashes.instrHash = shortHash(wireInstructions)
  translation.body = selected.body
  const {wireBody,raw} = selected
  variants.clear()
  const match = matchCapture(previous?.cache?.snapshot,raw,translation.body,deps.activeBytes)
  const cache = assessCodexInput({
    model: body.model, name: cacheHeader.value, account: auth.accountId, known: knownBefore,
    match, choiceHash: createHash('sha256').update(JSON.stringify(translation.body.tool_choice ?? null)).digest('hex'),
    ...headHashes, headDigest: headDigest(), input: translation.body.input,
    headBytes: Buffer.byteLength(JSON.stringify([translation.body.tools ?? [], wireInstructions])), now: now(),
  }, previous)
  const forecast = cache.phase==='first' ? forecastBirth(cacheHeader.value,placement,translation.body.input,raw.length,cache.estimatedTotal,load.readings()) : undefined
  // Compare only the actual selected serialization. In particular do not
  // accidentally serialize as v2 when checking an older v2 neighbour.
  const inventory = cache.phase==='first' ? compareLive(deps.recent.values(),body.model,cache.accountHash,now(),
    ref=>matchCapture(ref,raw,translation.body,deps.activeBytes)) : undefined
  const requestSha256 = sha256Bytes(raw)
  const limit = cache.limit ?? COLD_LIMIT

  const headChanged = pinned ? pinned.digest !== headDigest()
    : cache.risk.some(r => ['tools_changed', 'instructions_changed', 'model_changed', 'head_changed'].includes(r))
  const trunk = pinned?.trunk ?? lineage?.trunk
  const logDecision = (decision: 'blocked' | 'approved', reason: string, predictedTokens = cache.predictedFresh) => {
    const event = { sessionId, model: body.model, decision, predictedTokens, idleMs: cache.idleMs,
      reason, forecast, requestSha256, phase: cache.phase, limit, match, cacheArm: cacheHeader.arm, bucket: cacheHeader.value, neighbour: placement?.neighbour, headChanged, trunk, ...headHashes }
    if (decision === 'blocked') emit({ level: 'warn', kind: EVENT.CODEX_COLD_BLOCKED, ...event })
    if (!deps.decisionPath) return
    try {
      appendFileSync(deps.decisionPath, JSON.stringify({ at: new Date(now()).toISOString(), placement, inventory, ...event }) + '\n', { mode: 0o600 })
    } catch { emit({ level: 'error', kind: EVENT.CODEX_ERROR, msg: 'failed to log cache decision' }) }
  }
  let approved = false
  // A changed identity is not a cache rewrite consent. Require restoration.
  const identityLost = cache.risk.some(r => ['account_changed', 'binding_changed', 'binding_lost', 'model_changed', 'cache_key_changed'].includes(r))
  // Eviction at the provider cannot be predicted perfectly. Stop only the affected
  // session when a completed turn unexpectedly exceeded the budget. The ledger
  // survives restart and the next completed, approved turn clears the stop.
  const surprise = previous?.cache && !previous.approved && previous.cache.predictedFresh < COLD_LIMIT &&
    previous.freshIn >= COLD_LIMIT
  if (surprise) cache.risk.push('previous_unexpected_large_fresh')
  const guarded = cache.predictedFresh >= limit || identityLost || !!surprise
  const review: ReturnType<CodexDecisions['check']> = !identityLost && !surprise && deps.decisions
    ? deps.decisions.check({sid:sessionId,account:auth.accountId,bucket:cacheHeader.value,arm:cacheHeader.arm,body:translation.body,cache,limit,guarded,forecast,comparison:inventory?.summary,neighbour:placement?.neighbour})
    : deps.decisions?.requiresReconciliation(sessionId) ? { hold: true } : undefined
  if (review?.fullReview) {
    cache.predictedFresh = cache.estimatedTotal
    cache.risk.push('previous_delivery_unknown')
  }
  if (guarded || review) {
    approved = review?.approved === true || (!review?.hold && !review?.mismatch && !identityLost && !!deps.consentPath && !!sessionId &&
      !Object.hasOwn(Object.prototype, sessionId) && consumeConsent(deps.consentPath, sessionId, now()))
    if (!approved) {
      const reason = cache.risk.join(',')
      const message = 'Cache guard: Codex stopped before upstream. ' +
        (review?.id ? 'cache-decision-v1=' + review.id + ' ' : '') +
        (review?.hold ? 'Previous delivery unresolved. Manual review required. ' : '') +
        (surprise ? 'Previous unexpected fresh input: ' + previous!.freshIn + ' tokens. ' : '') +
        'Estimated fresh input ~' + cache.predictedFresh + ' tokens (' + reason + '). ' +
        (identityLost ? 'Restore the original account, model and session binding or start a new session.'
          : 'Start a smaller new session, or ask the operator for a single-use cache rewrite grant for session ' + sessionId + '.')
      logDecision('blocked', reason)
      return Response.json({ error: { type: 'cache_rewrite_guard', door: 'codex', sessionId, message,
        predictedTokens: cache.predictedFresh, minTokens: limit, phase: cache.phase, idleMs: cache.idleMs, reason } }, { status: 400 })
    }
  }
  if (approved) logDecision('approved', cache.risk.join(','))
  const finishDecision = (ok:boolean) => {
    if(review?.approved && review.id) deps.decisions!.finish(sessionId,review.id,ok)
  }
  if (knownBefore && !pinned) deps.births.pinExisting?.(sessionId, { digest: headDigest(), trunk })
  // Pin only after the guard. No asynchronous work between choosing a bucket and recording it.
  if (!knownBefore && deps.births.armOf(sessionId) === undefined) {
    deps.births.setArm(sessionId, cacheHeader.arm, cacheHeader.arm === 'shared' ? cacheHeader.value : undefined,
      { digest: headDigest(), trunk, ...(useCatalog && {catalog}) })
  }
  if (cacheHeader.arm === 'shared') {
    load.record(cacheHeader.value,sessionId,placement?.startup?.expected,instructions)
    saveBuckets()
  }
  emit({
    level: 'info', kind: EVENT.CODEX_REQUEST, sessionId,
    model: body.model, stream: body.stream === true, hasTools: !!(body.tools?.length),
    effort: effort.effort, effortSource: effort.source, turns: body.messages.length,
    cacheArm: cacheHeader.arm, headChanged, trunk, approved, predictedTokens: cache.predictedFresh,
  })

  const upstreamHeaders: Record<string, string> = {
    'authorization': `Bearer ${auth.accessToken}`,
    'chatgpt-account-id': auth.accountId,
    'content-type': 'application/json',
    'accept': 'text/event-stream',
    'originator': cfg.codexOriginator,
    'user-agent': cfg.codexUserAgent,
    'openai-beta': 'responses=experimental',
    ...(cacheHeader.value ? { 'session_id': cacheHeader.value } : {}),
  }
  try {
    const file = captureBody(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength), upstreamHeaders, { sessionId, sourcePid: null, srcPort: null })
    if (file) cache.snapshot = { file, sha256: requestSha256 }
  } catch { /* the recorder never breaks a turn */ }

  const fetchImpl = deps.fetchImpl ?? fetch
  const callUpstream = () => fetchImpl(`${cfg.codexUpstreamUrl.replace(/\/$/, '')}/responses`, {
    method: 'POST',
    headers: upstreamHeaders,
    body: wireBody,
    signal: wire.signal ?? undefined,
  })
  inflightCalls++
  let upstream: Response
  try {
    upstream = await callUpstream()
    // 🔴 ПОСТАВЩИК ОТОЗВАЛ КЛЮЧ, ПОКА ПО КАЛЕНДАРЮ ОН ЖИВОЙ (12.12.2026, смена плана ChatGPT: prolite → pro, 103 отказа
    // за полчаса, 401 `token_expired` при сроке до 22.12). Только этот код, не любой 401: чужая ошибка не должна
    // тратить одноразовый ключ обновления. Принудительное обновление ОДНО, параллельные отказы делят его, после
    // неудачи пауза (codex-token.ts). Повтор запроса — один, с новым ключом; не вышло — отказ идёт вызывающему как есть.
    if (upstream.status === 401 && await isTokenExpiredBody(upstream)) {
      try {
        const renewed = await deps.tokens.forceRefresh(auth.accessToken)
        emit({ level: 'warn', kind: EVENT.CODEX_TOKEN_REFRESHED, sessionId, model: body.model, msg: 'provider rejected the token as expired before its calendar date; refreshed once and retrying' })
        if (renewed.accountId && renewed.accountId !== auth.accountId && (previous || cache.estimatedTotal >= COLD_LIMIT)) {
          finishDecision(false)
          logDecision('blocked', 'account_changed_on_refresh', cache.estimatedTotal)
          return sparkErrorResponse(400, 'Cache guard: account changed during refresh. Restore the original account or start a new session.', 'invalid_request_error')
        }
        auth = renewed
        upstreamHeaders['authorization'] = `Bearer ${auth.accessToken}`
        if (auth.accountId) upstreamHeaders['chatgpt-account-id'] = auth.accountId     // аккаунт мог смениться вместе с планом
        upstream = await callUpstream()
      } catch (renewErr: any) {
        emit({ level: 'error', kind: EVENT.CODEX_TOKEN_FAILED, sessionId, msg: `forced refresh after 401 failed: ${String(renewErr?.message ?? renewErr).slice(0, 200)}`, code: renewErr?.code ?? null, httpStatus: renewErr?.status ?? null })
      }
    }
  } catch (err: any) {
    finishDecision(false)
    const aborted = err?.name === 'AbortError'
    emit({ level: aborted ? 'info' : 'error', kind: aborted ? EVENT.CODEX_ABORTED : EVENT.CODEX_ERROR, sessionId, model: body.model, msg: (aborted ? 'client aborted' : `codex backend unreachable: ${err?.message}`).slice(0, 200) })
    return aborted
      ? new Response(null, { status: 499 })
      : sparkErrorResponse(502, `Codex backend unreachable: ${err?.message}`, 'api_error')
  } finally {
    inflightCalls--
  }

  if (upstream.ok) {
    // Reuse the guard's exact comparison against the bytes we actually POST.
    // The neighbour selector zeroes input when instructions differ. In that
    // case the length is unknown, not a measured zero-byte history match.
    const ref = match ?? placement?.neighbour
    recordRoute(sessionId, 'codex', body.model, auth.email, undefined, undefined, {
      // Never persist arbitrary headers or forward the nonce upstream.
      attempt: wire.attempt && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(wire.attempt) ? wire.attempt : undefined,
      requestedAt, arm: cacheHeader.arm, trunk,
      bucket: cacheHeader.arm === 'shared' ? cacheHeader.value : undefined,
      bytes: raw.length, source: match ? 'previous' : ref ? 'neighbour' : 'none',
      wire: ref?.wirePrefixBytes, instructions: ref?.instructionPrefixBytes,
      input: match || (ref?.sameInstructions && ref.sameTools !== false) ? ref?.inputPrefixBytes : undefined,
      sameInstructions: ref?.sameInstructions,
      sameTools: ref?.sameTools ?? (ref ? true : undefined),
    })
  }
  const rate = parseCodexRateHeaders(upstream.headers)
  if (rate) writeCodexQuota(deps.quotaPath, auth, rate, (deps.now ?? Date.now)())

  if (!upstream.ok) {
    finishDecision(false)
    const errText = await upstream.text().catch(() => '')
    let errMessage = `Codex upstream error (${upstream.status})`
    try {
      const parsed = JSON.parse(errText)
      errMessage = parsed.error?.message ?? parsed.message ?? errMessage
    } catch { /* keep the generic line */ }
    emit({ level: 'error', kind: EVENT.CODEX_ERROR, sessionId, model: body.model, status: upstream.status, msg: errMessage.slice(0, 200) })
    const retryAfter = upstream.headers.get('retry-after')
    // 🔴 При исчерпанной квоте агенту уходит не голое «лимит исчерпан», а что делать дальше (слово фаундера 16.12.2026):
    // он не видит, какой поставщик за ролью, и повтор того же вызова бессмыслен. Замену НЕ называем — выбор за агентом.
    // Событие CODEX_ERROR несёт исходный текст; подсказка идёт только клиенту и только на настоящую квоту (не на скачок частоты).
    const quotaExhausted = upstream.status === 429 && /usage.?limit|quota/i.test(errMessage)
    const clientMessage = quotaExhausted
      ? `${errMessage}. The provider behind this model is out of quota${retryAfter && Number(retryAfter) > 0 ? ` (it may return in about ${Math.ceil(Number(retryAfter) / 60)} min)` : ''}; `
        + 'repeating the same call will not help. Do not give up on the task: check which other agent roles or models '
        + 'are available to you right now and delegate to one of them, or do the task yourself.'
      : errMessage
    const resp = sparkErrorResponse(upstream.status, clientMessage, upstream.status === 429 ? 'rate_limit_error' : 'api_error')
    if (retryAfter) resp.headers.set('retry-after', retryAfter)
    return resp
  }

  let final: ResponsesObject | null = null
  const meter = (usage: { input_tokens: number; output_tokens: number; cached_tokens: number }, durationMs: number, droppedReasoning = 0) => {
    // toAnthropicUsage deliberately bills a missing cache counter as fresh.
    // Keep that conservative accounting separate from evidence of a zero hit.
    // Fresh input includes uncached instructions. Never infer cache writes
    // from it when the subscription endpoint omits the write counter.
    const writes = final?.usage?.input_tokens_details?.cache_write_tokens
    const rawCached = final?.usage?.input_tokens_details?.cached_tokens
    const cacheCounter: 'reported' | 'missing' | 'invalid' = rawCached === undefined ? 'missing'
      : Number.isSafeInteger(rawCached) && rawCached >= 0 && rawCached <= (final?.usage?.input_tokens ?? -1)
        && rawCached === usage.cached_tokens ? 'reported' : 'invalid'
    emit({
      level: 'info', kind: EVENT.CODEX_COMPLETE, cacheCounter, sessionId, model: body.model,
      stream: body.stream === true, durationMs, effort: effort.effort,
      // The client usage is Anthropic-shaped (fresh input + cache reads apart); the journal keeps the TOTAL input.
      inTokens: usage.input_tokens + usage.cached_tokens, outTokens: usage.output_tokens, cachedTokens: usage.cached_tokens,
      reasoningTokens: final?.usage?.output_tokens_details?.reasoning_tokens ?? null,
      effortEcho: final?.reasoning?.effort ?? null,
      droppedReasoning,
      ...(rate ? { windows: rate.windows.map(w => `${w.name}:${Math.round((w.usedFraction ?? 0) * 1000) / 10}%`) } : {}),
    })
    if (final && sessionId && cache.snapshot && deps.activeBytes && usage.input_tokens + usage.cached_tokens > 0) {
      try { cache.snapshot.active = deps.activeBytes.confirm(sessionId, raw) }
      catch { emit({ level: 'warn', kind: EVENT.CODEX_ERROR, sessionId, msg: 'confirmed snapshot unavailable' }) }
    }
    if (cacheHeader.arm === 'shared' && !headChanged && final && usage.input_tokens + usage.cached_tokens > 0
        && (commonBucket(cacheHeader.value) || cacheHeader.value.startsWith('shared:' + body.model + ':' + headHashes.toolsHash + ':'))) {
      if (forecast?.group && cacheCounter==='reported') load.observe(forecast.group,usage.cached_tokens)
      load.complete(sessionId, cacheHeader.value, instructions, trunk, cache.snapshot, cache.accountHash)
      saveBuckets()
    }
    // The same turn next to the weekly meter reading, so a model can be priced by the span between two meter steps.
    const week = rate?.windows.find(w => w.name === 'week')
    const row: CodexUsageRow = {
      // Pair the final provider fields with the exact request digest. Keep
      // output, private reasoning and arbitrary response headers out of the ledger.
      provider: providerReceipt(upstream, final),
      cache, headChanged, approved, trunk, placement, inventory, requestSha256, forecast, reconciliation:reconcile(forecast,cacheCounter,usage.cached_tokens),
      at: new Date((deps.now ?? Date.now)()).toISOString(), model: body.model, sessionId: sessionId ?? null,
      ...(typeof writes==='number' && Number.isSafeInteger(writes) && writes>=0 && writes<=(final?.usage?.input_tokens??-1)
        ? {cacheWriteTokens:writes} : {}),
      instructionBytes: Buffer.byteLength(wireInstructions),
      developerBytes: Buffer.byteLength(instructions===wireInstructions?'':instructions),
      freshIn: usage.input_tokens, cachedIn: usage.cached_tokens, cacheCounter, out: usage.output_tokens,
      reasoning: final?.usage?.output_tokens_details?.reasoning_tokens ?? null,
      weekPct: week && week.usedFraction !== null ? Math.round(week.usedFraction * 100) : null,
      weekResetAt: week?.resetAt ?? null,
      role: sessionRole(sessionId, body),
      cacheArm: cacheHeader.arm,
      toolsHash: headHashes.toolsHash, instrHash: headHashes.instrHash,
    }
    if (final && usage.input_tokens + usage.cached_tokens > 0) deps.recent!.set(sessionId, row)
    appendCodexUsage(deps.usageLedgerDir, row)
    finishDecision(!!final && usage.input_tokens + usage.cached_tokens > 0)
  }

  if (body.stream !== true) {
    try {
      const tapped = tapCompleted(upstream, (res) => { final = res })
      final = await accumulateResponsesSSE(tapped)
      const { message, droppedReasoning, cachedTokens } = translateFromResponsesObject(final)
      meter({ input_tokens: message.usage.input_tokens, output_tokens: message.usage.output_tokens, cached_tokens: cachedTokens }, Date.now() - t0, droppedReasoning)
      message.id = `msg_codex_${final.id}`
      return new Response(JSON.stringify(message), { status: 200, headers: { 'content-type': 'application/json' } })
    } catch (err: any) {
      finishDecision(false)
      emit({ level: 'error', kind: EVENT.CODEX_ERROR, sessionId, model: body.model, msg: `reverse-translate: ${err?.message}`.slice(0, 200) })
      return sparkErrorResponse(502, `Reverse translation error: ${err?.message}`, 'api_error')
    }
  }

  const messageId = `msg_codex_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
  // Some OpenAI-compatible intermediaries swallow an SSE error before the
  // first message. Preserve immediate context refusals as HTTP 400, while
  // releasing headers on the first output or after a bounded grace period.
  const early = Promise.withResolvers<Response | null>()
  const started = () => early.resolve(null)
  const stream = transformResponsesSSEToAnthropic(tapCompleted(upstream, (res) => { final = res }), {
    messageId, model: body.model, eventNames: true, onStart: started,
    onComplete: (...args) => { started(); meter(...args) },
    onFailure: (f, durationMs) => {
      finishDecision(false)
      if (f.code === 'client_aborted') {
        emit({level:'info',kind:EVENT.CODEX_ABORTED,sessionId,model:body.model,durationMs,msg:'client aborted stream'})
        early.resolve(null)
        return
      }
      emit({ level: 'error', kind: EVENT.CODEX_ERROR, sessionId, model: body.model, durationMs, code: f.code, errorType: f.type, msg: `provider stream failure: ${f.message}`.slice(0, 300) })
      const overflow = f.code === 'context_length_exceeded' || /input exceeds the context window/i.test(f.message)
      early.resolve(overflow ? sparkErrorResponse(400, 'context_length_exceeded: ' + f.message, 'invalid_request_error') : null)
    },
  })
  const timer = setTimeout(started, 1500)
  try {
    const refusal = await early.promise
    if (refusal) await (await stream).body?.cancel().catch(() => {})
    return refusal ?? stream
  } finally { clearTimeout(timer) }
}

// ─── Module ───────────────────────────────────────────────────────────────────────────────────────

let ctx: ModuleContext

export function createCodexDoorModule(): ProxyModule {
  let deps: CodexDeps | null = null
  const activeBytes = new ActiveBytes(join(CLAUDE_LOCAL, 'codex-active-bytes'))

  const ensureDeps = (): CodexDeps => {
    if (deps) return deps
    const cfg = ctx.config
    const store = new CodexTokenStore({
      authPath: cfg.codexAuthPath,
      tokenUrl: cfg.codexOauthTokenUrl,
      clientId: cfg.codexOauthClientId,
      onRefreshed: (a) => ctx.emit({ level: 'info', kind: EVENT.CODEX_TOKEN_REFRESHED, msg: `Codex login refreshed for ${a.email ?? a.accountId ?? '?'}; expires ${a.expiresAt ?? '?'}` }),
    })
    deps = {
      config: {
        codexUpstreamUrl: cfg.codexUpstreamUrl,
        codexOauthTokenUrl: cfg.codexOauthTokenUrl,
        codexOauthClientId: cfg.codexOauthClientId,
        codexOriginator: cfg.codexOriginator,
        codexUserAgent: cfg.codexUserAgent,
        codexDefaultEffort: cfg.codexDefaultEffort,
        codexMaxConcurrent: cfg.codexMaxConcurrent,
        codexSharedSessionPercent: cfg.codexSharedSessionPercent,
        codexSharedBuckets: cfg.codexSharedBuckets,
        codexSharedBucketMax: cfg.codexSharedBucketMax,
        codexSharedBucketRpmCap: cfg.codexSharedBucketRpmCap,
        goRewriteGuardMarker: cfg.goRewriteGuardMarker,
      },
      models: codexModels(process.env['CODEX_MODELS']),
      emit: (e) => ctx.emit(e as any),
      tokens: store,
      births: new CodexBirthRegistry(join(CLAUDE_LOCAL, 'codex-sessions.json')),
      lineageDir: join(homedir(), '.dsh', 'head-prints', 'packer', 'lineage-v1'),
      decisions: new CodexDecisions(join(CLAUDE_LOCAL, 'codex-decisions-v1')),
      decisionPath: join(CLAUDE_LOCAL, 'codex-cold-decisions.jsonl'),
      consentPath: loadKeepaliveConfig().rewriteGuard.consentGrantPath,
      activeBytes,
      bucketPath: join(CLAUDE_LOCAL, 'codex-buckets-v1.json'),
      quotaPath: join(CLAUDE_LOCAL, 'codex-quota.json'),
      usageLedgerDir: join(CLAUDE_LOCAL, 'codex-usage'),
    }
    return deps
  }

  const routes: RouteDefinition[] = [
    { method: 'POST', path: '/v1/cache/control', handler: async req => ensureDeps().decisions!.control(req) },
    { method: 'OPTIONS', path: '/codex/v1/messages', handler: async () => sparkCorsPreflight() },
    {
      method: 'GET',
      path: '/codex/v1/models',
      handler: async () => {
        const list = ensureDeps().models.map(id => ({ id, object: 'model', owned_by: 'codex' }))
        return new Response(JSON.stringify({ object: 'list', data: list }), { status: 200, headers: { 'content-type': 'application/json', 'x-proxy': ctx.version } })
      },
    },
    {
      method: 'POST',
      path: '/codex/v1/messages',
      handler: async (req, server) => {
        let body: MessagesRequest
        try { body = await req.json() as MessagesRequest }
        catch { return sparkErrorResponse(400, 'Invalid JSON body', 'invalid_request_error') }
        const identity = resolveSessionIdentity({
          headerValue: readCallerSession(req.headers).sessionId,
          derive: () => {
            const authHeader = req.headers.get('authorization') ?? ''
            if (authHeader.startsWith('Bearer ') && authHeader.length > 20) return 'codex-' + createHash('sha256').update(authHeader).digest('hex').slice(0, 8)
            return 'codex-' + (server.requestIP(req)?.address ?? 'unknown')
          },
        })
        return serveCodexRequest(body, { sessionId: identity.sessionId ?? '', attempt: req.headers.get('x-dsh-attempt'), roleEffort: req.headers.get('x-codex-role-effort'), signal: req.signal }, ensureDeps())
      },
    },
  ]

  return {
    name: 'codex-door',
    routes,
    init(c) {
      ctx = c
      ensureDeps()
      activeBytes.sweep()
      setInterval(() => activeBytes.sweep(), 60_000).unref()
    },
  }
}

export function providerReceipt(response:Response, final:ResponsesObject|null) {
  const clean=(v:unknown)=>typeof v==='string' && /^[a-zA-Z0-9._:-]{1,160}$/.test(v)?v:undefined
  const count=(v:unknown)=>typeof v==='number' && Number.isSafeInteger(v) && v>=0?v:null
  return {
    http:response.status, requestId:clean(response.headers.get('x-request-id')),
    responseId:clean(final?.id),model:clean(final?.model),status:clean(final?.status),
    input:count(final?.usage?.input_tokens),cached:count(final?.usage?.input_tokens_details?.cached_tokens),
    output:count(final?.usage?.output_tokens),
  }
}
