import { recordRoute } from '../served-route.js'
/**
 * open-design-door — POST /od/chat/completions: OpenAI-совместимая дверь к OpenDesign.
 *
 * 🔴 ЗАЧЕМ ОНА (слово фаундера 05.11.2026): «балансировщик должен зажать на ту
 * организацию, где есть запас». До этой двери выбор делал LiteLLM — по привязке к
 * сессии, не глядя на окна, — и половина трафика уходила на аккаунт, чью квоту мы
 * вообще не измеряли. Здесь выбор идёт по ИЗМЕРЕННОМУ запасу из единого файла квоты.
 *
 * 🔴 ПОЧЕМУ ОТДЕЛЬНЫЙ МОДУЛЬ, А НЕ ОБОБЩЕНИЕ `go-door`. У двери Go 1700 строк политики,
 * привязанной к её провайдеру: пин организации, сторож холодной переписи, полосы
 * префикса, прогрев. Обобщать это «на ходу» — самый дорогой способ сломать флот; в
 * плане это отдельный шаг S7 и он ждёт замеров. Здесь — узкая дверь, которая делает
 * ровно две вещи: выбирает аккаунт по запасу и честно называет, кто обслужил.
 *
 * 🔴 ЖИВАЯ СЕССИЯ НЕ ПЕРЕЕЗЖАЕТ (рельс no-live-account-migration). Аккаунт выбирается
 * ОДИН раз на сессию и держится за номером сессии; отказ закреплённого аккаунта
 * возвращается клиенту как отказ, а не уезжает молча на соседний. Смена — только
 * новым разговором.
 *
 * Ключи НЕ в коде и НЕ здесь: `config/providers.yaml` объявляет, какая переменная
 * окружения отвечает за какой аккаунт (`account_keys`), значения живут в litellm/.env.
 */
import { readFileSync, existsSync, writeFileSync, mkdirSync, renameSync, statSync } from 'fs'
import { join, dirname } from 'path'
import { homedir } from 'os'
import type { ProxyModule, ModuleContext, RouteDefinition } from '../module.js'
import { EVENT } from '../event-bus.js'
import { readCallerSession, resolveSessionIdentity } from '../session-identity.js'
import { loadProviderRegistry, keyEnvFor, canReseatSession, type ProviderRegistry } from '../provider-registry.js'
import { UNIFIED_QUOTA_JSON } from '../quota-unified.js'
import { planPlacement, type PlacementOrg } from '../placement.js'
import { recentRatesFromSamples } from '../placement-rates.js'
import { shouldRetryOd, odRetryDelayMs, OD_RETRY_DELAYS_MS } from '../open-design-retry.js'
import { chunkTiming } from '../stream-timing.js'
import {
  compactSpend, fractionPerToken, realtimeFractionPerHour, spendTokensOfUsage,
  tokensPerHour, tokensRateInRange, type SpendEntry,
} from '../spend-ledger.js'
import {
  newRecord, writeDump, redactHeaders, pickQuotaSeen, sha256, classifyError,
  extractUsageChat, usageFromSseText, finishReasonFromSseText, bodyField,
} from '../provider-dump.js'

const PROVIDER = 'open-design'
const DEFAULT_UPSTREAM = 'https://amr-link.open-design.ai/v1'
const CALL_KIND_HEADER = 'x-kiberos-call-kind'
/** Хвост потока, который держим для usage: строка `usage` короткая, остальное не нужно. */
const STREAM_CAP_BYTES = 1_000_000
/** Сколько живёт выбор аккаунта за сессией. 12 ч — как у пинов двери Go. */
const PIN_TTL_MS = 12 * 60 * 60 * 1000

/**
 * ПОТОЛОК ОДНОВРЕМЕННОСТИ НА АККАУНТ (11.11.2026).
 *
 * 🔴 ЗАЧЕМ. У поставщика потолок одновременности на ЧЛЕНСТВО — замер 11.11.2026, живой
 * вызов: `400 [code=tier_limit_exceeded] membership concurrency limit exceeded: 11/10`.
 * Дверь это не проверяла вовсе: она выбирала аккаунт по ЗАПАСУ, а запас у одновременных
 * вызовов разный не бывает — двенадцать запросов флота разом уходили на ОДИН аккаунт
 * (в журнале двери видно 09:16:56–09:16:59Z, все на hello@uniclowd.com), и одиннадцатый
 * получал отказ поставщика. Свой потолок ниже поставщиковского (8 из 10) — это запас
 * человеку и всем путям, которые идут мимо этой двери.
 *
 * `OD_MAX_CONCURRENT_PER_ACCOUNT` — настройка, а не константа: у другой организации тот
 * же поставщик может разрешать больше или меньше. Значение выше 10 бессмысленно — это его
 * потолок, и мы только воспроизведём его отказ своими руками.
 */
export function odSlotCap(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.OD_MAX_CONCURRENT_PER_ACCOUNT ?? 8)
  if (!Number.isFinite(raw) || raw <= 0) return 8
  return Math.min(10, Math.max(1, Math.floor(raw)))
}
/** Сколько ждём свободный слот, прежде чем назвать отказ. Простой слот освобождает ответ модели. */
export function odQueueMaxWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.OD_QUEUE_MAX_WAIT_MS ?? 30_000)
  if (!Number.isFinite(raw) || raw <= 0) return 30_000
  return Math.floor(raw)
}

/**
 * 🔴 ПРЕДЕЛЫ ОЖИДАНИЯ ПОСТАВЩИКА (12.11.2026). Без них молчащий поставщик держал слот ВЕЧНО:
 * в 14:20–14:21Z семь вызовов на relishev@gmail.com ушли и не вернулись (ни ответа, ни обрыва),
 * и два часа каждый вызов на аккаунт получал «все 8 слотов заняты» — 79 отказов за час при
 * четырёх повторяющих сессиях. Предел — не про скорость модели, а про «жив ли разговор».
 *
 * Заголовки: замер 12.11 по журналу двери (n=1273 ответов 200 на relishev) — первый байт
 * p50 4.8с, p99 54с, максимум 118с; 180с не режет ни один живой ответ.
 * Тишина внутри потока: медиана паузы 2мс, максимум ~0.8с (замер 11.11) — 120с значит
 * «поток умер», а не «модель думает».
 */
export function odUpstreamHeadersTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.OD_UPSTREAM_HEADERS_TIMEOUT_MS ?? 180_000)
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 180_000
}
export function odUpstreamIdleTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.OD_UPSTREAM_IDLE_TIMEOUT_MS ?? 120_000)
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 120_000
}

class OdUpstreamSilence extends Error {
  constructor(readonly phase: 'headers' | 'stream', readonly limitMs: number) {
    super(phase === 'headers'
      ? `поставщик не ответил за ${Math.round(limitMs / 1000)}с`
      : `поток молчит дольше ${Math.round(limitMs / 1000)}с`)
    this.name = 'OdUpstreamSilence'
  }
}

/** Чтение с пределом тишины: молчание дольше предела = ошибка, а не вечное ожидание. */
async function readWithin<T>(p: Promise<T>, limitMs: number, onTimeout: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        // Сначала отказ, ПОТОМ обрыв: обрыв читателя тут же завершает ждущее чтение как
        // `done`, и гонку выиграл бы ложный «поток закрыт» — обрыв посередине выглядел бы
        // как законченный ответ (поймано испытанием 12.11).
        timer = setTimeout(() => { reject(new OdUpstreamSilence('stream', limitMs)); onTimeout() }, limitMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

interface OdWaiter {
  email: string
  sessionId: string | null
  model: string | null
  enqueuedAt: number
  handoff: (release: () => void) => void
  refuse: (why: string) => void
  timer: ReturnType<typeof setTimeout> | null
}

interface OdHolder { id: number; takenAt: number; lastActivityAt: number; sessionId: string | null; release: () => void }
interface OdSlotState { inFlight: number; queue: OdWaiter[]; holders: OdHolder[] }
const slots = new Map<string, OdSlotState>()

function slotState(email: string): OdSlotState {
  let s = slots.get(email)
  if (!s) { s = { inFlight: 0, queue: [], holders: [] }; slots.set(email, s) }
  return s
}

/** Занятые слоты — карта «аккаунт → сколько в полёте». Для анализатора размещения. */
export function odInFlightByEmail(): Map<string, number> {
  const out = new Map<string, number>()
  for (const [email, s] of slots) if (s.inFlight > 0) out.set(email, s.inFlight)
  return out
}

/** Свободен ли слот прямо сейчас (без ожидания и без побочных эффектов). */
export function odSlotFree(email: string): boolean {
  return slotState(email).inFlight < odSlotCap()
}

/**
 * Занять слот немедленно. `null` — все слоты заняты; ждать нужно через `acquireOdSlot`.
 * Возвращённая функция освобождает слот ровно один раз (повторные вызовы — no-op).
 */
export function tryAcquireOdSlot(email: string, sessionId: string | null = null): (() => void) | null {
  const st = slotState(email)
  if (st.inFlight >= odSlotCap()) return null
  st.inFlight++
  return makeRelease(email, sessionId)
}

let holderSeq = 0
function makeRelease(email: string, sessionId: string | null = null): () => void {
  let released = false
  const now0 = Date.now()
  const holder: OdHolder = { id: ++holderSeq, takenAt: now0, lastActivityAt: now0, sessionId, release: () => {} }
  slotState(email).holders.push(holder)
  const release = () => {
    if (released) return
    released = true
    const st = slotState(email)
    st.holders = st.holders.filter(h => h.id !== holder.id)
    st.inFlight = Math.max(0, st.inFlight - 1)
    // Слот уходит ПРЯМО следующему в очереди, а не «в общий пул»: иначе проснувшиеся
    // разом увидят свободный слот и снова переполнят аккаунт.
    const next = st.queue.shift()
    if (next) {
      if (next.timer) clearTimeout(next.timer)
      st.inFlight++
      next.handoff(makeRelease(email, next.sessionId))
    }
  }
  holder.release = release
  // Живой поток отмечает активность: «20 минут» — это тишина, а не возраст слота (замечание владельца
  // dsh, 05.12): длинный вывод или долгое рассуждение с кусками не должны терять слот посреди выдачи.
  ;(release as ReleaseFn).touch = () => { holder.lastActivityAt = Date.now() }
  return release
}
export type ReleaseFn = (() => void) & { touch?: () => void }

/**
 * 🔴 СТОРОЖ ЗАВИСШИХ СЛОТОВ (05.12.2026). С ~23:19Z все 48 слотов (6 аккаунтов по 8) оказались заняты
 * без единого живого вызова под ними: соединений к поставщику у прокси ноль, завершений ноль, а каждый
 * новый вызов ждал 30 с и получал 503. Слот, взятый и не отпущенный, не освободит никто, кроме нас,
 * поэтому по таймеру слот старше `maxHoldMs` освобождается ПРИНУДИТЕЛЬНО, а в журнал пишется, чей он
 * был и сколько держался — по этим записям видно, какой путь не отдаёт слот. Предел заведомо выше
 * любого живого ответа: тишина в потоке режется на 120 с, заголовки на 180 с (замер 12.11).
 * Возвращает освобождённые слоты. Чистая функция от времени: «сейчас» приходит параметром.
 */
export function sweepStuckOdSlots(
  nowMs: number,
  maxHoldMs: number,
): Array<{ account: string; sessionId: string | null; heldMs: number }> {
  const freed: Array<{ account: string; sessionId: string | null; heldMs: number }> = []
  for (const [email, st] of slots) {
    for (const h of [...st.holders]) {
      const held = nowMs - h.takenAt
      const quiet = nowMs - h.lastActivityAt
      if (quiet > maxHoldMs) {
        freed.push({ account: email, sessionId: h.sessionId, heldMs: held })
        h.release()
      }
    }
  }
  return freed
}
export function odSlotMaxHoldMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.OD_SLOT_MAX_HOLD_MS ?? 20 * 60_000)
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 20 * 60_000
}

/**
 * Занять слот, при необходимости — в ОГРАНИЧЕННОЙ ОЧЕРЕДИ. Отказ — не 400 и не «нет места»:
 * причина названа, сколько ждали и когда повторить.
 */
export async function acquireOdSlot(
  email: string,
  meta: { sessionId: string | null; model: string | null },
): Promise<() => void> {
  const st = slotState(email)
  if (st.inFlight < odSlotCap()) {
    st.inFlight++
    return makeRelease(email, meta.sessionId)
  }
  const maxWait = odQueueMaxWaitMs()
  return await new Promise<() => void>((resolve, reject) => {
    const waiter: OdWaiter = {
      email,
      sessionId: meta.sessionId,
      model: meta.model,
      enqueuedAt: Date.now(),
      handoff: (release) => { if (waiter.timer) clearTimeout(waiter.timer); resolve(release) },
      refuse: (why) => reject(new Error(why)),
      timer: null,
    }
    waiter.timer = setTimeout(() => {
      const i = st.queue.indexOf(waiter)
      if (i >= 0) st.queue.splice(i, 1)
      reject(new OdSlotQueueTimeout(email, Date.now() - waiter.enqueuedAt))
    }, maxWait)
    st.queue.push(waiter)
  })
}

export class OdSlotQueueTimeout extends Error {
  constructor(readonly email: string, readonly waitedMs: number) {
    super(`Slot guard: all ${odSlotCap()} slots on ${email} are busy; waited ${Math.round(waitedMs / 1000)}s`)
    this.name = 'OdSlotQueueTimeout'
  }
}

/** Снимок для диагностики: кто занял, сколько ждёт, каков потолок. */
export function odSlotSnapshot(): {
  cap: number
  queueMaxWaitMs: number
  accounts: Record<string, { inFlight: number; queued: number }>
  waiters: Array<{ account: string; sessionId: string | null; model: string | null; waitedMs: number }>
  measuredAt: string
} {
  const now = Date.now()
  const accounts: Record<string, { inFlight: number; queued: number }> = {}
  const waiters: Array<{ account: string; sessionId: string | null; model: string | null; waitedMs: number }> = []
  for (const [email, st] of slots) {
    if (st.inFlight === 0 && st.queue.length === 0) continue
    accounts[email] = { inFlight: st.inFlight, queued: st.queue.length }
    for (const w of st.queue) {
      waiters.push({ account: email, sessionId: w.sessionId, model: w.model, waitedMs: now - w.enqueuedAt })
    }
  }
  return { cap: odSlotCap(), queueMaxWaitMs: odQueueMaxWaitMs(), accounts, waiters, measuredAt: new Date(now).toISOString() }
}

/** Для испытаний: обнулить занятость и очередь между проверками. */
export function resetOdSlotsForTest(): void {
  for (const st of slots.values()) {
    for (const w of st.queue) if (w.timer) clearTimeout(w.timer)
  }
  slots.clear()
}

export interface OdAccountView {
  account: string | null
  status: string
  headroomFraction: number | null
  windows: Array<{ name: string; usedFraction: number | null; resetsAt: string | null }>
}

/**
 * Отчёт квоты → вход анализатора размещения.
 *
 * 🔴 ЗДЕСЬ РЕШАЕТ `planPlacement`, А НЕ ГОЛЫЙ ЗАПАС (слово фаундера 05.11.2026).
 * Простой «у кого больше запас» сгоняет всех на одну организацию, они разгоняют её и
 * упираются в стену. Анализатор считает темп окна, время до стены и то, сколько агентов
 * уже посажено (маргинальная нагрузка посадки ещё одного).
 *
 * Аккаунт без измеренных окон даёт вердикт `unknown` и НЕ выходит вперёд измеренных.
 */
export function odPlacementInputs(
  accounts: OdAccountView[],
  activeAgentsByEmail: Map<string, number> = new Map(),
  opts: {
    inFlightByEmail?: Map<string, number>
    slotCap?: number
    /** Скорость расхода (доля окна/час) по аккаунту — производная из ряда замеров. */
    recentRatesByEmail?: Map<string, Record<string, number>>
  } = {},
): PlacementOrg[] {
  return accounts.map(a => {
    const status = String(a.status ?? 'unreadable').toLowerCase()
    const blockedReason = status === 'exhausted' ? 'организация исчерпана'
      : status === 'absent' ? 'организация без подписки'
        : status === 'unreadable' ? 'квоту измерить не удалось'
          : null
    const name = String(a.account ?? '')
    return {
      name,
      windows: (a.windows ?? []).map(w => ({
        name: w.name,
        util: typeof w.usedFraction === 'number' ? w.usedFraction : null,
        resetAt: w.resetsAt ? Date.parse(w.resetsAt) : null,
      })),
      activeAgents: activeAgentsByEmail.get(name) ?? 0,
      blockedReason,
      // Недельная цель (слово фаундера 23.11.2026): среди аккаунтов, которым стена не грозит,
      // первым кормим того, чей недельный остаток сгорит раньше и больше — как у Anthropic.
      weekGoal: true,
      // Скорость расхода: если ряд есть, анализатор берёт БОЛЬШУЮ из средней и текущей —
      // «сейчас жжём быстрее среднего» и есть всплеск, ради которого ряд копится.
      ...(opts.recentRatesByEmail?.has(name) ? { recentRates: opts.recentRatesByEmail.get(name) } : {}),
      // Слоты считаем ВСЕГДА, когда включён потолок: занятый аккаунт — не кандидат,
      // даже если его запас лучше всех.
      ...(opts.slotCap !== undefined
        ? { inFlight: opts.inFlightByEmail?.get(name) ?? 0, slotCap: opts.slotCap }
        : {}),
    }
  })
}

export interface OdPick {
  email: string
  keyEnv: string
  why: string
}

/** Выбор аккаунта для НОВОГО разговора — через анализатор размещения. */
export function pickOpenDesignAccount(
  accounts: OdAccountView[],
  keyByEmail: (email: string | null) => string | null,
  opts: {
    nowMs?: number
    activeAgentsByEmail?: Map<string, number>
    seed?: string
    /** Сколько вызовов уже в полёте на каждый аккаунт — занятые аккаунты не выбираются. */
    inFlightByEmail?: Map<string, number>
    /** Потолок слотов; `undefined` — слоты в выборе не учитываются. */
    slotCap?: number
    /** Производная расхода квоты по аккаунтам (из ряда сэмплов). */
    recentRatesByEmail?: Map<string, Record<string, number>>
  } = {},
): OdPick | null {
  const now = opts.nowMs ?? Date.now()
  // Аккаунт без объявленного ключа — НЕ кандидат, и отсекается ДО анализатора: иначе он
  // выиграл бы по запасу и превратил бы выбор в отказ, хотя рядом есть годный.
  const usable = accounts.filter(a => keyByEmail(a.account))
  const plan = planPlacement(
    odPlacementInputs(usable, opts.activeAgentsByEmail, {
      inFlightByEmail: opts.inFlightByEmail,
      slotCap: opts.slotCap,
      recentRatesByEmail: opts.recentRatesByEmail,
    }),
    now,
    opts.seed ?? '',
  )
  if (!plan.org) return null
  const keyEnv = keyByEmail(plan.org.name)
  if (!keyEnv) return null
  return { email: plan.org.name, keyEnv, why: plan.reason }
}

/**
 * 🔴 ДЕРЖАТЬ ЛИ СЕССИЮ НА ЗАКРЕПЛЁННОМ АККАУНТЕ (слово фаундера 07.12.2026). Закрепление нужно ради
 * кэша, а у Open Design кэш не привязан к организации (575 смен за 4 дня, кэш 100% до и после),
 * значит держать сессию на кончившемся аккаунте незачем: она тратит его «в минус» (relishev −24
 * кредита), хотя рядом свободные. Пересаживаем ТОЛЬКО когда одновременно: провайдеру разрешена
 * пересадка (`session_reseat` в реестре), аккаунт назван в отчёте квоты и в нём `exhausted` или
 * `absent`. Аккаунт, которого в отчёте нет вовсе, или со статусом «не прочитан», НЕ трогаем: нет
 * знания — нет пересадки. Возвращает причину пересадки или `null` (держим).
 */
export function reseatReason(
  pinnedEmail: string,
  accounts: OdAccountView[],
  reseatAllowed: boolean,
): string | null {
  if (!reseatAllowed) return null
  const a = accounts.find(x => x.account === pinnedEmail)
  if (!a) return null
  const st = String(a.status ?? '').toLowerCase()
  if (st === 'exhausted') return `аккаунт ${pinnedEmail} исчерпан`
  if (st === 'absent') return `у аккаунта ${pinnedEmail} нет подписки`
  return null
}

/** `deepseek-v4.1-flash-od` → `deepseek-v4.1-flash` (суффикс — наш, у поставщика его нет). */
export function upstreamModel(model: string): string {
  return model.endsWith('-od') ? model.slice(0, -3) : model
}

/** Источник выбора аккаунта — КОД для заголовка и журнала, не человеческая фраза. */
export function odAccountSource(pinned: boolean): 'pin' | 'quota' {
  return pinned ? 'pin' : 'quota'
}

/** Вид вызова — тем же заголовком, что и у двери Go: один контракт на все двери. */
export function odCallKind(headerValue: string | null): 'real' | 'warm' | 'probe' | 'refresh' | 'title' {
  return headerValue === 'warm' || headerValue === 'probe' || headerValue === 'refresh' || headerValue === 'title'
    ? headerValue
    : 'real'
}

let ctx: ModuleContext
const pins = new Map<string, { email: string; at: number }>()

/**
 * 🔴 ПРИВЯЗКИ ПЕРЕЖИВАЮТ ПЕРЕЗАПУСК (07.11.2026). Полюс измерен на живой сессии:
 * выкатка двери обнуляла память, и первый же ход ЖИВОЙ сессии выбирал счёт заново —
 * mermaid-ink сам «переехал» на новую организацию, хотя его никто не переселял.
 * Ровно та же ошибка была у двери Go и исправлена ею 26.10; здесь механизм тот же:
 * файл на диске, атомарная запись, срок как у выдачи — 12 ч.
 */
function pinsPath(): string {
  return process.env.OD_ORG_PINS_PATH ?? join(homedir(), '.claude-local', 'od-org-pins.json')
}
let pinsLoaded = false
export function loadOpenDesignPins(path = pinsPath()): void {
  if (pinsLoaded) return
  pinsLoaded = true
  try {
    const doc = JSON.parse(readFileSync(path, 'utf8')) as { pins?: Record<string, { email?: unknown; at?: unknown }> }
    const now = Date.now()
    for (const [k, v] of Object.entries(doc.pins ?? {})) {
      if (typeof v?.email === 'string' && typeof v?.at === 'number' && now - v.at <= PIN_TTL_MS) {
        pins.set(k, { email: v.email, at: v.at })
      }
    }
  } catch { /* файла нет или он битый — начинаем с пустого */ }
}
export function saveOpenDesignPins(path = pinsPath()): void {
  try {
    const now = Date.now()
    const out: Record<string, { email: string; at: number }> = {}
    for (const [k, v] of pins) if (now - v.at <= PIN_TTL_MS) out[k] = v
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.tmp`
    writeFileSync(tmp, JSON.stringify({ version: 1, pins: out }), { mode: 0o600 })
    renameSync(tmp, path)
  } catch { /* запись не смеет ломать вызов */ }
}

function registryPath(): string {
  return process.env.PROVIDER_REGISTRY_PATH ?? join(import.meta.dir, '..', '..', 'config', 'providers.yaml')
}

function registry(): ProviderRegistry | null {
  try {
    const path = registryPath()
    if (!existsSync(path)) return null
    return loadProviderRegistry(path)
  } catch { return null }
}

function accountsFromQuota(): OdAccountView[] {
  try {
    const doc = JSON.parse(readFileSync(UNIFIED_QUOTA_JSON, 'utf8'))
    return (Array.isArray(doc?.accounts) ? doc.accounts : [])
      .filter((a: any) => a?.provider === PROVIDER)
      .map((a: any) => ({
        account: a?.account ?? null,
        status: String(a?.status ?? 'unreadable'),
        headroomFraction: typeof a?.headroomFraction === 'number' ? a.headroomFraction : null,
        windows: Array.isArray(a?.windows) ? a.windows : [],
      }))
  } catch { return [] }
}

/**
 * РЯД СКОРОСТИ РАСХОДА — читается не чаще раза в минуту.
 * Замер 11.11: сэмплер пишет строку на провайдера каждые 5 минут, файл ~360 КБ на сутки;
 * читать его на КАЖДЫЙ запрос незачем — производная за минуту не меняется.
 */
const RATES_TTL_MS = 60_000
interface SampleRates {
  rates: Map<string, Record<string, number>>
  /** За какой промежуток считалась доля — по нему же считаются токены для проставки. */
  spans: Map<string, Record<string, { fromMs: number; toMs: number }>>
}
let ratesCache: (SampleRates & { at: number }) | null = null

function odSampleRates(nowMs: number = Date.now()): SampleRates {
  if (ratesCache && nowMs - ratesCache.at < RATES_TTL_MS) {
    return { rates: ratesCache.rates, spans: ratesCache.spans }
  }
  try {
    const path = process.env.QUOTA_SAMPLES_PATH ?? join(homedir(), '.claude-local', 'quota-samples.jsonl')
    const spans = new Map<string, Record<string, { fromMs: number; toMs: number }>>()
    const rates = recentRatesFromSamples(readFileSync(path, 'utf8'), {
      provider: PROVIDER, nowMs, spansOut: spans,
    })
    ratesCache = { at: nowMs, rates, spans }
    return { rates, spans }
  } catch {
    // Нет ряда — нет производной. Это НЕ ноль и НЕ «расхода нет»: анализатор честно
    // вернётся к средней с начала окна.
    ratesCache = { at: nowMs, rates: new Map(), spans: new Map() }
    return { rates: ratesCache.rates, spans: ratesCache.spans }
  }
}

export function odRatesFromSamples(nowMs: number = Date.now()): Map<string, Record<string, number>> {
  return odSampleRates(nowMs).rates
}
/** Для испытаний: сбросить кэш производной. */
export function resetOdRatesCacheForTest(): void { ratesCache = null }

/**
 * РАСХОД В РЕАЛЬНОМ ВРЕМЕНИ — собственные записи двери, а не опрос поставщика.
 * Ключ — аккаунт; значение — завершённые вызовы с токенами и временем за последний час.
 */
const spendByEmail = new Map<string, SpendEntry[]>()
const REALTIME_RATE_WINDOW_MS = 10 * 60 * 1000
const CALIBRATION_WINDOW_MS = 30 * 60 * 1000

function recordSpend(email: string, usage: { input?: number | null; output?: number | null }): void {
  const tokens = spendTokensOfUsage(usage)
  if (tokens === null || tokens <= 0) return
  const now = Date.now()
  const list = compactSpend(spendByEmail.get(email) ?? [], now)
  list.push({ at: now, tokens })
  spendByEmail.set(email, list)
}

export function odRealSpendSnapshot(nowMs: number = Date.now()): Record<string, { calls: number; tokensIn10m: number }> {
  const out: Record<string, { calls: number; tokensIn10m: number }> = {}
  for (const [email, entries] of spendByEmail) {
    const kept = compactSpend(entries, nowMs)
    out[email] = {
      calls: kept.filter(e => e.at >= nowMs - REALTIME_RATE_WINDOW_MS).length,
      tokensIn10m: kept.filter(e => e.at >= nowMs - REALTIME_RATE_WINDOW_MS).reduce((a, e) => a + e.tokens, 0),
    }
  }
  return out
}

/**
 * Слить две скорости в одну карту «доля окна в час»: опрос (доля, 5 мин) и наши записи
 * (токены, мгновенно). Проставка «доля на токен» берётся из пары за ОДИН промежуток
 * (30 минут), иначе множить нельзя. Нет проставки — остаётся опрос, без выдумки.
 */
export function odMergedRates(nowMs: number = Date.now()): Map<string, Record<string, number>> {
  const sample = odSampleRates(nowMs)
  const merged = new Map<string, Record<string, number>>()
  for (const [email, windows] of sample.rates) merged.set(email, { ...windows })
  for (const [email, entries] of spendByEmail) {
    const kept = compactSpend(entries, nowMs)
    if (kept.length === 0) continue
    const recentTokens = tokensPerHour(kept, nowMs, REALTIME_RATE_WINDOW_MS)
    for (const [win, sampledFrac] of Object.entries(sample.rates.get(email) ?? {})) {
      // 🔴 ТОКЕНЫ СЧИТАЮТСЯ ЗА ТОТ ЖЕ ПРОМЕЖУТОК, за который взята доля: иначе проставка
      // сравнивает разные интервалы и врёт (замер 11.11 сразу после перезапуска).
      const span = sample.spans.get(email)?.[win]
      if (!span) continue
      const sampledTokens = tokensRateInRange(kept, span.fromMs, span.toMs)
      const ratio = fractionPerToken(sampledFrac, sampledTokens)
      const realtime = realtimeFractionPerHour(recentTokens, ratio)
      if (realtime === null) continue
      const current = merged.get(email) ?? {}
      // Берём БОЛЬШУЮ: всплеск важнее сглаженного опроса — ради него всё и считается.
      current[win] = Math.max(sampledFrac ?? 0, realtime)
      merged.set(email, current)
    }
  }
  return merged
}

/** Для испытаний: обнулить скользящее окно расхода. */
export function resetOdSpendForTest(): void { spendByEmail.clear() }

/** Для испытаний: записать расход с ЯВНЫМ временем (проверка проставки и окна). */
export function odRecordSpendForTest(
  email: string, usage: { input?: number | null; output?: number | null }, atMs: number,
): void {
  const tokens = spendTokensOfUsage(usage)
  if (tokens === null || tokens <= 0) return
  const list = compactSpend(spendByEmail.get(email) ?? [], atMs)
  list.push({ at: atMs, tokens })
  spendByEmail.set(email, list)
}

/**
 * 🔴 КЛЮЧ АККАУНТА — ИЗ ФАЙЛА НА КАЖДЫЙ ЗАПРОС, А НЕ ИЗ ОКРУЖЕНИЯ ПРОЦЕССА (слово фаундера
 * 07.12.2026: «почему мы должны перезагружать прокси? почему у нас горячее добавление не
 * работает?»). Реестр `providers.yaml` дверь уже читала с диска на каждый запрос, поэтому новый
 * аккаунт в нём появлялся сразу, а ключ к нему systemd клал в окружение ОДИН раз при запуске
 * (`EnvironmentFile=`), и седьмая организация стояла в реестре и отвечала «не задана ключ» до
 * перезапуска всего прокси — то есть до обрыва связи у всего флота. Теперь файл ключей
 * читается заново, когда по нему изменилось время правки; окружение остаётся запасным путём
 * (тесты и запуск без файла).
 */
const KEYS_ENV_FILE = process.env.OPEN_DESIGN_KEYS_FILE ?? join(homedir(), '.claude-local', 'open-design-keys.env')
let keysCache: { mtimeMs: number; path: string; map: Map<string, string> } | null = null

export function parseKeysEnv(text: string): Map<string, string> {
  const m = new Map<string, string>()
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const name = line.slice(0, eq).trim().replace(/^export\s+/, '')
    let val = line.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1)
    if (name && val) m.set(name, val)
  }
  return m
}

function keysFromFile(): Map<string, string> | null {
  try {
    const path = KEYS_ENV_FILE
    if (!existsSync(path)) return null
    const mtimeMs = statSync(path).mtimeMs
    if (keysCache && keysCache.path === path && keysCache.mtimeMs === mtimeMs) return keysCache.map
    const map = parseKeysEnv(readFileSync(path, 'utf8'))
    keysCache = { mtimeMs, path, map }
    return map
  } catch { return null }
}

export function keyOf(envName: string): string | null {
  const fromFile = keysFromFile()?.get(envName)
  if (fromFile && fromFile.trim()) return fromFile.trim()
  const v = process.env[envName]
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

/** Тест-шов: сбросить память о файле ключей. */
export function _resetKeysCache(): void { keysCache = null }

function errorResponse(status: number, message: string, type = 'api_error'): Response {
  return new Response(JSON.stringify({ error: { type, message } }), {
    status, headers: { 'content-type': 'application/json' },
  })
}

async function serve(req: Request): Promise<Response> {
  const t0 = Date.now()
  loadOpenDesignPins()
  const cfg = ctx.config as any
  const upstreamBase = (cfg.openDesignUpstreamUrl ?? process.env.OPEN_DESIGN_UPSTREAM_URL ?? DEFAULT_UPSTREAM).replace(/\/$/, '')

  const rawText = await req.text()
  let parsed: any
  let model: string | null = null
  try {
    parsed = JSON.parse(rawText)
    model = typeof parsed?.model === 'string' ? parsed.model : null
  } catch {
    return errorResponse(400, 'Invalid JSON body', 'invalid_request_error')
  }
  if (!model) return errorResponse(400, 'model is required', 'invalid_request_error')

  const reg = registry()
  if (!reg) return errorResponse(503, 'provider registry is not readable (config/providers.yaml)', 'configuration_error')
  const keyByEmail = (email: string | null) => keyEnvFor(reg, PROVIDER, email)

  const caller = readCallerSession(req.headers)
  const identity = resolveSessionIdentity({ headerValue: caller.sessionId })
  const sessionId = identity.sessionId

  /**
   * 🔴 СЛЕД О ТОМ, КТО ОБСЛУЖИЛ, — В ЖУРНАЛ ДВЕРИ (06.11.2026).
   *
   * `GET /admin/served-org` читает именно этот файл, а `org_id` писала только дверь Go.
   * Маршрут OpenDesign идёт мимо неё, поэтому такие сессии навсегда оставались
   * `found:false`, и сборщик присутствия не мог назвать ни provider, ни account.
   * Пишем ТОТ ЖЕ вид записи, что и Go: `org_id` — аккаунт (`relishev@gmail.com`), а не
   * id развёртывания, `org_source` — КОД (pin|quota), а не человеческая фраза.
   */
  const rec = newRecord({
    door: 'proxy:open-design',
    provider: PROVIDER,
    call_kind: odCallKind(req.headers.get(CALL_KIND_HEADER)),
  })
  rec.model = model
  rec.session_id = sessionId
  rec.caller = {
    session_header: caller.header,
    user_agent: (req.headers.get('user-agent') ?? '').slice(0, 120) || null,
  }
  rec.request.body_bytes = new TextEncoder().encode(rawText).byteLength
  rec.request.body_sha256 = sha256(rawText)

  // 🔴 ВЫБОР ОДИН РАЗ НА СЕССИЮ. Живая сессия не переезжает — даже если сосед стал свободнее.
  // Объявлен ДО `finish`: счётчик расхода пишется из `finish`, а тот зовётся и на путях отказа.
  let chosen: OdPick | null = null
  // 🔴 ОБЪЯВЛЕНА ДО `finish`: `finish` читает её на ВСЕХ путях, включая ранние отказы
  // (апстрим недоступен, все слоты заняты, нет ключа). Объявленная ниже (как было в 1.3.9),
  // она давала TDZ-ReferenceError на этих путях — и вместо названного 502 клиент получал
  // 500 с HTML-страницей Bun (живой случай 11.11: вся eco-od у флота).
  const arrivals: number[] = []

  let finished = false
  const finish = (text: string | null, streamed = false) => {
    if (finished) return
    finished = true
    rec.timing.total_ms = Date.now() - t0
    let usage: unknown | null = null
    if (text) {
      if (streamed) { usage = usageFromSseText(text); rec.response.finish_reason = finishReasonFromSseText(text) }
      else {
        try {
          const j = JSON.parse(text)
          usage = j?.usage ?? null
          rec.response.body = bodyField(text)
        } catch { /* не-JSON — отдаём как есть */ }
      }
    }
    rec.usage_raw = usage
    rec.usage_norm = extractUsageChat(usage)
    if (arrivals.length > 0) {
      const t = chunkTiming(arrivals)
      rec.timing.chunks = t.chunks
      rec.timing.chunk_median_gap_ms = t.medianGapMs
      rec.timing.chunk_max_gap_ms = t.maxGapMs
      rec.timing.chunk_zero_gaps = t.zeroGaps
      rec.timing.chunk_span_ms = t.spanMs
    }
    // 🔴 РЕАЛЬНОЕ ВРЕМЯ: токены этого вызова попадают в скользящее окно сразу, а не через
    // пять минут опроса. Это и есть производная, по которой принимается решение.
    if (chosen?.email && rec.usage_norm) recordSpend(chosen.email, rec.usage_norm)
    writeDump(rec)
  }
  let pinned = false
  if (sessionId) {
    const p = pins.get(sessionId)
    if (p && Date.now() - p.at < PIN_TTL_MS) {
      const envName = keyByEmail(p.email)
      const why = reseatReason(p.email, accountsFromQuota(), canReseatSession(reg, PROVIDER))
      if (why) {
        // Кэш у Open Design не привязан к организации — пересаживаем бесплатно; выбор ниже возьмёт
        // аккаунт по запасу и сроку сброса, а привязка перепишется на него.
        ctx.emit({
          level: 'info', kind: EVENT.OD_ORG_MOVED, sessionId, model,
          msg: `дверь OpenDesign: сессия переселяется с ${p.email} — ${why} (кэш у Open Design не привязан к организации)`,
        })
        rec.org_moved_from = p.email
        rec.org_moved_reason = why
        pins.delete(sessionId)
      } else if (envName) { chosen = { email: p.email, keyEnv: envName, why: 'pin' }; pinned = true }
    }
  }
  if (!chosen) {
    // Сколько агентов уже посажено на каждый аккаунт — по пинам этой же двери.
    const counts = new Map<string, number>()
    for (const p of pins.values()) counts.set(p.email, (counts.get(p.email) ?? 0) + 1)
    const quota = accountsFromQuota()
    // 🔴 СНАЧАЛА — САМ ПО СЕБЕ СВОБОДНЫЙ СЛОТ. Занятый аккаунт не кандидат, даже если у него
    // лучший запас: посадка туда не «следующий агент», а его 400 от поставщика.
    const rates = odMergedRates()
    chosen = pickOpenDesignAccount(quota, keyByEmail, {
      activeAgentsByEmail: counts,
      inFlightByEmail: odInFlightByEmail(),
      slotCap: odSlotCap(),
      recentRatesByEmail: rates,
      seed: sessionId ?? '',
    })
    if (!chosen) {
      // Все слоты заняты. Это НЕ «нет места»: выбираем по запасу и скорости, а ждать
      // будем слот — очередь ограничена и отказ называет причину.
      chosen = pickOpenDesignAccount(quota, keyByEmail, {
        activeAgentsByEmail: counts, recentRatesByEmail: rates, seed: sessionId ?? '',
      })
    }
    if (!chosen) {
      ctx.emit({
        level: 'error', kind: EVENT.OD_ERROR, sessionId, model,
        msg: `дверь OpenDesign: нет ни одного годного аккаунта с ключом (квота: ${UNIFIED_QUOTA_JSON})`,
      })
      rec.response.status = 503
      rec.error = classifyError(503, false)
      finish(null)
      return errorResponse(503, 'no usable OpenDesign account: none active with a declared key env', 'configuration_error')
    }
  }

  rec.org_id = chosen.email
  // 🔴 КОД, а не фраза: `why` — русское предложение, и в заголовке оно недопустимо
  // (замер 06.11: `new Response` с таким header падал TypeError → 500 уже после ответа
  // апстрима). Человеческая причина остаётся в журнале и в событии, наружу едет код.
  const accountSource = odAccountSource(pinned)
  rec.org_source = accountSource

  const key = keyOf(chosen.keyEnv)
  if (!key) {
    ctx.emit({
      level: 'error', kind: EVENT.OD_ERROR, sessionId, model,
      msg: `дверь OpenDesign: у аккаунта ${chosen.email} не задана ${chosen.keyEnv}`,
    })
    rec.response.status = 503
    rec.error = { kind: 'auth', provider_type: null }
    finish(null)
    return errorResponse(503, `key env ${chosen.keyEnv} for ${chosen.email} is not set`, 'configuration_error')
  }

  /**
   * 🔴 СЛОТ БЕРЁТСЯ ДО ОТПРАВКИ И ДЕРЖИТСЯ ДО КОНЦА ОТВЕТА (включая поток). Потолок у
   * поставщика считает ЖИВЫЕ вызовы, поэтому отпускать раньше конца потока значило бы
   * снова выпустить одиннадцатого в ту же секунду.
   */
  let releaseSlot: (() => void) | null = tryAcquireOdSlot(chosen.email, sessionId)
  if (!releaseSlot) {
    const waitStarted = Date.now()
    try {
      releaseSlot = await acquireOdSlot(chosen.email, { sessionId, model })
      const waitedMs = Date.now() - waitStarted
      ctx.emit({
        level: 'info', kind: EVENT.OD_SLOT_WAIT, sessionId, model,
        msg: `дверь OpenDesign: слот на ${chosen.email} ждал ${(waitedMs / 1000).toFixed(1)}с (потолок ${odSlotCap()})`,
      })
    } catch (err) {
      const timeout = err instanceof OdSlotQueueTimeout ? err : null
      const waitedSec = Math.round((timeout?.waitedMs ?? Date.now() - waitStarted) / 1000)
      ctx.emit({
        level: 'error', kind: EVENT.OD_SLOT_TIMEOUT, sessionId, model,
        msg: timeout
          ? `дверь OpenDesign: ${timeout.message} — ждать дольше не имеем права`
          : `дверь OpenDesign: слот не получен — ${String((err as any)?.message ?? err).slice(0, 160)}`,
      })
      rec.response.status = 503
      rec.error = classifyError(503, false)
      finish(null)
      const retryAfter = Math.ceil(odQueueMaxWaitMs() / 1000)
      return new Response(JSON.stringify({
        error: {
          type: 'slot_guard',
          message: `Slot guard: все ${odSlotCap()} слотов на ${chosen.email} заняты; `
            + `ждали ${waitedSec}с. Это НЕ отказ поставщика — свой потолок держим ниже его `
            + `(10 на членство), чтобы не получить его 400. Повторите через ${retryAfter}с.`,
        },
      }), {
        status: 503,
        headers: { 'content-type': 'application/json', 'retry-after': String(retryAfter) },
      })
    }
  }

  // Привязка пишется ТОЛЬКО когда слот добыт: иначе отказ в очереди оставил бы сессию
  // привязанной к аккаунту, который её ни разу не обслужил.
  if (!pinned && sessionId) {
    pins.set(sessionId, { email: chosen.email, at: Date.now() })
    saveOpenDesignPins()
  }

  const body = { ...parsed, model: upstreamModel(model) }
  const url = `${upstreamBase}/chat/completions`
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    authorization: `Bearer ${key}`,
    accept: parsed?.stream === true ? 'text/event-stream' : 'application/json',
  }
  rec.request.url = url
  rec.request.headers = redactHeaders(headers)

  ctx.emit({
    level: 'info', kind: EVENT.OD_REQUEST, sessionId, model,
    msg: `дверь OpenDesign: аккаунт ${chosen.email} (${pinned ? 'pin' : chosen.why}), вверх ${body.model}`,
  })

  let upstream: Response
  const headersLimitMs = odUpstreamHeadersTimeoutMs()
  let upstreamCtl = new AbortController()
  let headersTimer = setTimeout(() => upstreamCtl.abort(new OdUpstreamSilence('headers', headersLimitMs)), headersLimitMs)
  try {
    // 🔴 ПОВТОР ДО НАЧАЛА ОТВЕТА (12.12.2026, слово фаундера TG 106385). 520/524/525 и сетевой обрыв приходят до первого
    // байта тела: клиенту ничего не отдано, повтор того же тела безопасен. Слот держим на всё время (он взят выше, один раз),
    // поэтому повтор не задваивает занятость. Тишину поставщика (свой таймаут заголовков) НЕ повторяем: запрос мог исполняться.
    // См. open-design-retry.ts: что повторяем, а что нет, и почему.
    let attempt = 0
    for (;;) {
      let res: Response | null = null
      let netErr: unknown = null
      try {
        res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: upstreamCtl.signal })
      } catch (e) { netErr = e }
      const silent = netErr !== null && upstreamCtl.signal.aborted && upstreamCtl.signal.reason instanceof OdUpstreamSilence
      const retry = shouldRetryOd({ status: res ? res.status : null, attempt, networkError: netErr !== null, silence: silent })
      if (!retry) {
        if (netErr !== null) throw netErr
        upstream = res!
        break
      }
      const delayMs = odRetryDelayMs(attempt, { retryAfterSec: res ? parseFloat(res.headers.get('retry-after') ?? '') : null })
      ctx.emit({
        level: 'info', kind: EVENT.OD_RETRY, sessionId, model,
        msg: `дверь OpenDesign: ${chosen.email} → ${res ? res.status : 'обрыв'} до начала ответа, повтор ${attempt + 1}/${OD_RETRY_DELAYS_MS.length} через ${delayMs} мс`,
      })
      try { await res?.body?.cancel() } catch { /* освободить соединение */ }
      clearTimeout(headersTimer)
      await new Promise(r => setTimeout(r, delayMs))
      attempt++
      upstreamCtl = new AbortController()
      headersTimer = setTimeout(() => upstreamCtl.abort(new OdUpstreamSilence('headers', headersLimitMs)), headersLimitMs)
    }
  } catch (err: any) {
    clearTimeout(headersTimer)
    const silence = upstreamCtl.signal.aborted ? upstreamCtl.signal.reason : null
    if (silence instanceof OdUpstreamSilence) {
      ctx.emit({
        level: 'error', kind: EVENT.OD_ERROR, sessionId, model,
        msg: `дверь OpenDesign: ${chosen.email} не ответил за ${Math.round(headersLimitMs / 1000)}с — вызов снят, слот возвращён`,
      })
      rec.response.status = 504
      rec.error = classifyError(504, false)
      finish(null)
      releaseSlot?.()
      return errorResponse(504, `OpenDesign upstream sent no response headers within ${Math.round(headersLimitMs / 1000)}s`, 'upstream_timeout')
    }
    ctx.emit({
      level: 'error', kind: EVENT.OD_ERROR, sessionId, model,
      msg: `дверь OpenDesign: апстрим недоступен — ${String(err?.message ?? err).slice(0, 200)}`,
    })
    rec.response.status = 502
    rec.error = classifyError(null, true)
    finish(null)
    releaseSlot?.()
    return errorResponse(502, `OpenDesign upstream unreachable: ${String(err?.message ?? err).slice(0, 200)}`, 'upstream_error')
  }

  clearTimeout(headersTimer)
  ;(releaseSlot as ReleaseFn | null)?.touch?.()
  rec.timing.ttfb_ms = Date.now() - t0
  rec.response.status = upstream.status
  const respHeaders = redactHeaders(upstream.headers)
  rec.response.headers = respHeaders
  rec.quota_seen = pickQuotaSeen(respHeaders)
  rec.error = classifyError(upstream.status, false)

  if (upstream.ok && rec.call_kind === 'real') recordRoute(sessionId, PROVIDER, body.model, chosen.email)
  const passHeaders: Record<string, string> = {
    'content-type': upstream.headers.get('content-type') ?? (parsed?.stream === true ? 'text/event-stream' : 'application/json'),
    'x-open-design-account': chosen.email,
    'x-open-design-account-source': accountSource,
    // Тот же след выбора, что у двери Go: потребителю не нужно знать, какая дверь отвечала.
    'x-kiberos-served-org': chosen.email,
  }

  /**
   * 🔴 403 «нет права на модель» — ВРЕМЕННЫЙ сбой права, а не отказ по существу (05.12.2026:
   * аккаунт hello@kiberos.app дважды получил `tier_request_kind_not_entitled` в 10:16:53Z,
   * а через минуты снова обслуживал; адаптер клиента не повторяет 403 и подагент падал
   * целиком). Отдаём ТОЛЬКО этот код как повторяемую 503 с паузой. На другой аккаунт НЕ
   * перекидываем: живую сессию между организациями не переключаем (кэш принадлежит
   * организации). Любой другой 403 уходит клиенту как есть. Тело отказа пишем в дамп всегда:
   * оно короткое и без данных пользователя, а без него причину не установить.
   */
  if (upstream.status === 403) {
    const text = await readWithin(upstream.text(), odUpstreamIdleTimeoutMs(), () => upstreamCtl.abort())
      .catch(() => '')
    const entitlement = text.includes('tier_request_kind_not_entitled')
    try { rec.response.body = JSON.parse(text) } catch { rec.response.body = text.slice(0, 2_000) }
    ctx.emit({
      level: 'error', kind: EVENT.GO_ERROR, sessionId, model, status: 403, durationMs: Date.now() - t0,
      msg: `дверь OpenDesign: ${chosen.email} → 403${entitlement ? ' tier_request_kind_not_entitled (временный сбой права, отдаём повторяемую 503)' : ''}`,
    })
    finish(null)
    releaseSlot?.()
    if (!entitlement) return new Response(text, { status: 403, headers: passHeaders })
    const retryAfter = 5
    return new Response(JSON.stringify({
      error: {
        type: 'entitlement_flap',
        message: `OpenDesign временно отказал аккаунту ${chosen.email} в праве на модель (403). `
          + `Это не конец: тот же аккаунт обычно возвращается за минуты. Повторите через ${retryAfter}с.`,
      },
    }), { status: 503, headers: { 'content-type': 'application/json', 'retry-after': String(retryAfter) } })
  }

  if (parsed?.stream !== true || !upstream.body) {
    const text = await readWithin(upstream.text(), odUpstreamIdleTimeoutMs(), () => upstreamCtl.abort())
      .catch(() => '')
    let outTokens: number | null = null
    try {
      const j = JSON.parse(text)
      outTokens = j?.usage?.completion_tokens ?? null
    } catch { /* не-JSON — отдаём как есть */ }
    ctx.emit({
      level: upstream.ok ? 'info' : 'error',
      kind: upstream.ok ? EVENT.GO_COMPLETE : EVENT.GO_ERROR,
      sessionId, model, status: upstream.status, durationMs: Date.now() - t0, outTokens,
      msg: `дверь OpenDesign: ${chosen.email} → ${upstream.status}`,
    })
    finish(text, false)
    releaseSlot?.()
    return new Response(text, { status: upstream.status, headers: passHeaders })
  }

  // Поток отдаём как приходит: одно чтение → один кусок, без ожидания целых строк.
  // Именно на ожидании «полной SSE-строки» дверь Go и вставала (6faa7ac) — здесь это
  // правило соблюдено с рождения.
  const reader = upstream.body.getReader()
  // Копию держим только для usage в журнале: сам поток не задерживается ни на байт.
  let kept = ''
  let keptBytes = 0
  // Время КАЖДОГО чтения: по нему видно, пачкует ли поставщик (см. stream-timing.ts).
  const decoder = new TextDecoder()
  /**
   * 🔴 ОБРЫВ КЛИЕНТА — НОРМА, А НЕ ОШИБКА ДВЕРИ (замер 11.11.2026: после выкатки журнал
   * заполнился `OD_ABORTED ERROR ... Invalid state: Controller is already closed`).
   * `cancel()` закрывает контроллер, а `pull()`, уже ждавший `reader.read()`, возвращается
   * позже и пытается `enqueue`/`error` в закрытый контроллер — исключение превращалось
   * в ERROR-строку на каждый обычный обрыв. Держим один флаг и пишем в контроллер ТОЛЬКО
   * пока клиент жив; поздний выход гасим молча.
   */
  let clientGone = false
  const closeQuietly = (c: ReadableStreamDefaultController<Uint8Array>) => {
    try { c.close() } catch { /* контроллер уже закрыт клиентом или ошибкой */ }
  }
  const errorQuietly = (c: ReadableStreamDefaultController<Uint8Array>, e: unknown) => {
    try { c.error(e) } catch { /* контроллер уже закрыт клиентом */ }
  }
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (clientGone) return
      try {
        const idleLimitMs = odUpstreamIdleTimeoutMs()
        const { done, value } = await readWithin(reader.read(), idleLimitMs, () => {
          reader.cancel().catch(() => {})
          upstreamCtl.abort()
        })
        // Клиент ушёл, пока мы ждали чужой ответ: читать больше некому.
        if (clientGone) { reader.cancel().catch(() => {}); return }
        if (done) {
          ctx.emit({
            level: upstream.ok ? 'info' : 'error',
            kind: upstream.ok ? EVENT.GO_COMPLETE : EVENT.GO_ERROR,
            sessionId, model, status: upstream.status, durationMs: Date.now() - t0,
            msg: `дверь OpenDesign: ${chosen!.email} → ${upstream.status} (поток закрыт)`,
          })
          finish(kept, true)
          releaseSlot?.()
          closeQuietly(controller)
          return
        }
        if (value) {
          if (arrivals.length < 2000) arrivals.push(Date.now())
          ;(releaseSlot as ReleaseFn | null)?.touch?.()
          if (keptBytes < STREAM_CAP_BYTES) {
            kept += decoder.decode(value, { stream: true })
            keptBytes += value.byteLength
          }
        }
        controller.enqueue(value)
      } catch (err) {
        // Уже ушли — это не отказ двери: закрываем счёт и молчим.
        if (clientGone) { finish(kept, true); releaseSlot?.(); return }
        ctx.emit({
          level: 'error', kind: EVENT.OD_ABORTED, sessionId, model, status: upstream.status,
          durationMs: Date.now() - t0,
          msg: `дверь OpenDesign: поток оборвался — ${String((err as any)?.message ?? err).slice(0, 160)}`,
        })
        finish(kept, true)
        releaseSlot?.()
        errorQuietly(controller, err)
      }
    },
    cancel() {
      clientGone = true
      finish(kept, true)
      releaseSlot?.()
      reader.cancel().catch(() => {})
      ctx.emit({
        level: 'info', kind: EVENT.OD_ABORTED, sessionId, model, status: upstream.status,
        durationMs: Date.now() - t0,
        msg: 'дверь OpenDesign: клиент оборвал чтение — исход отдельный, не отказ двери',
      })
    },
  })

  return new Response(stream, { status: upstream.status, headers: passHeaders })
}

export function createOpenDesignDoorModule(): ProxyModule {
  const routes: RouteDefinition[] = [
    { method: 'POST', path: '/od/chat/completions', handler: (req) => serve(req) },
  ]
  let sweeper: ReturnType<typeof setInterval> | null = null
  return {
    name: 'open-design-door', routes,
    init(c) {
      ctx = c
      // Раз в минуту: слот, занятый дольше предела, освобождается принудительно и называется в журнале.
      sweeper = setInterval(() => {
        try {
          for (const f of sweepStuckOdSlots(Date.now(), odSlotMaxHoldMs())) {
            ctx.emit({
              level: 'error', kind: EVENT.OD_SLOT_FORCED, sessionId: f.sessionId ?? undefined,
              msg: `дверь OpenDesign: слот на ${f.account} держался ${Math.round(f.heldMs / 60000)} мин и освобождён принудительно (сессия ${f.sessionId ?? 'неизвестна'}) — вызов под ним не завершался`,
            })
          }
        } catch { /* сторож — не условие работы двери */ }
      }, 60_000)
      ;(sweeper as any)?.unref?.()
    },
    cleanup() { if (sweeper) clearInterval(sweeper); sweeper = null },
  }
}

/** Для испытаний: сброс пинов между проверками. */
export function resetOpenDesignPins(): void { pins.clear(); pinsLoaded = false }
/** Для испытаний: подменить память привязок без файла. */
export function restoreOpenDesignPinsForTest(entries: Array<[string, { email: string; at: number }]>): void {
  pins.clear(); pinsLoaded = true
  for (const [k, v] of entries) pins.set(k, v)
}
/** Для испытаний: снимок привязок. */
export function odPinsSnapshot(): Record<string, { email: string; at: number }> {
  return Object.fromEntries(pins)
}
