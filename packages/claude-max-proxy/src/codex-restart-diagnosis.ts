/**
 * Автономная диагностика различения трёх ссылок в выборе Codex: реального предшественника, эталона упаковщика и
 * победителя сравнения — 15.12.2026, задача 06ee63ca (часть прокси плана ee20fcf7, согласована в 878835e0,
 * форма связи v1 — 1e012d0f/b3a30918, граница стенда — aa522e6c).
 *
 * 🔴 ЧТО ЗДЕСЬ ПРОВЕРЯЕТСЯ, А ЧТО НЕТ:
 *   - Проверяется СУЩЕСТВУЮЩИЙ механизм выбора (`SharedNameLoad.pickBucket` из codex-cache-header.ts) и действующие
 *     правила сравнения байтов (`matchCapture`/`compareBytes`), учёт прогноза и чтения (`forecastBirth`/`reconcile`).
 *     Ничего не меняется: ни порог, ни лимит, ни выбор, ни маршрут.
 *   - НЕ проверяется рабочий путь codex-door.ts: он остаётся как есть. Дверь получает три ссылки из разных мест
 *     (parent — подсказка упаковщика, winner — аудит по хэшу, прежняя сессия — только из подтверждённой связи
 *     SynqTask+DSH), и стенд показывает, что прокси сегодня НЕ может доказать преемство по parent или по аудиту.
 *
 * 🔴 ТРИ ССЫЛКИ — ТРИ РАЗНЫХ ПРЕДМЕТА (их нельзя склеивать):
 *   predecessor — РЕАЛЬНАЯ прежняя сессия: приходит ТОЛЬКО из подтверждённой до выбора связи
 *                 {requestId, binding, memberId, finishedSessionId, newSessionId} (форма v1). Поле parent ею не является.
 *   packagerHint — эталон упаковщика: `lineage.parent`, хэш сессии, из которой упаковщик взял начало. На равенстве
 *                 байтов он решает исход (affinity=2) — это подсказка, а не доказательство преемства.
 *   winner — победитель сравнения: `audit.winner = {id, at, sha256}`, где id — хэш сессии. Номера сессии в квитанции
 *                 нет (D4), поэтому «победил именно предшественник» по одной квитанции не прочесть.
 *
 * 🔴 ЧИСТЫЙ СТЕНД: время, тела, снимки и ключ учёта приходят параметрами; ни сети, ни файлов, ни БД, ни поставщика.
 * Снимки сравниваются в памяти через подставной `ActiveBytes`, поэтому чтение с диска не нужно.
 */
import { createHash } from 'node:crypto'
import { SharedNameLoad, type BucketAudit } from './codex-cache-header.js'
import { COLD_IDLE_MS } from './codex-cold-guard.js'
import { matchCapture, sha256Bytes, type ByteRef } from './codex-bytes.js'
import { forecastBirth, reconcile, type Forecast, type Sample } from './codex-forecast.js'
import type { ActiveBytes } from './codex-active-bytes.js'
import type { ResponsesRequest } from './spark-translate.js'

/** Идентификатор сессии так, как его видит механизм выбора: sha256(session), 32 знака. */
export const sessionRef = (session: string): string =>
  createHash('sha256').update(session).digest('hex').slice(0, 32)

// ─── Связка самоперезапуска: форма v1 и что ею НЕ является ──────────

/** `restartOrigin` из заявки `io.synqtask.agent.fresh.requested` (форма v1, 1e012d0f). */
export interface RestartOrigin {
  version: 1
  requestedVia: 'self_restart'
  actorId: string
  targetId: string
  finishedSessionId: string
}

export interface RestartLinkInput {
  /** Вид запуска: обычный fresh, resume или заявка самоперезапуска. */
  kind: 'fresh' | 'resume'
  /** Момент выбора прокси (до первого запроса). */
  choiceAt: number
  /** Когда связка стала подтверждённой; null — не подтверждена вовсе. */
  confirmedAt: number | null
  /** Источник подтверждения: SynqTask+DSH или только тело запроса. */
  source: 'synqtask+dsh' | 'body' | null
  requestId: string | null
  /**
   * id конверта и его вид: контроллер передаёт requestId КАК id конверта, подстановка eventId запрещена.
   * Поэтому requestId === envelopeId — норма, а kind='event' или чужой envelopeId — отказ.
   */
  envelopeId: string | null
  envelopeKind: 'request' | 'event'
  memberId: string | null
  binding: string | null
  origin: RestartOrigin | null
  /** Сессия, которая была текущей в момент подтверждения (со слов DSH). */
  currentSessionId: string | null
  /** Новый номер сессии из квитанции DSH. */
  newSessionId: string | null
  /**
   * Момент фиксации пары по квитанции DSH: только 'before-first-step' от удостоверенного источника делает
   * связку своевременной. Отсутствует/неизвестно — unknown; 'after-first-step' — поздно.
   */
  linkTiming: 'before-first-step' | 'after-first-step' | 'unknown' | null
  /** Ранее подтверждённая заявка с тем же requestId — для различения повтора и конфликта по ЛЮБОМУ полю связки. */
  previous: {
    requestId: string; memberId: string; binding: string; finishedSessionId: string; newSessionId: string
    /** Исходный порядок первой фиксации: повтор его сохраняет и НЕ улучшает. */
    order: 'timely' | 'late' | 'unknown'
  } | null
}

export type LinkStatus = 'confirmed' | 'absent' | 'late' | 'unknown' | 'repeat' | 'conflict' | 'refused' | 'not-applicable'

export interface LinkEvidence {
  status: LinkStatus
  /** Своевременность: timely — фиксация до первого шага и подтверждение до выбора; late; unknown — нет свидетельства. */
  timeliness: 'timely' | 'late' | 'unknown' | null
  /** Почему так: это и есть «проверенная причина», а не догадка по parent/времени/профессии. */
  reason: string
  at: number | null
  pair: { requestId: string; memberId: string; binding: string; finishedSessionId: string; newSessionId: string } | null
}

/**
 * Подтверждение преемства по форме v1. До выбора (confirmedAt ≤ choiceAt) связка либо подтверждена целиком,
 * либо её нет; поздняя не переписывает исходный выбор; наличие объекта в теле — не доказательство.
 *
 * Форма конверта (1e012d0f): контроллер передаёт requestId КАК id конверта, поэтому `requestId === envelopeId`
 * — норма; запрещена подстановка eventId (`envelopeKind='event'`) и чужой envelopeId. Времена — целые мс Unix:
 * NaN/дробное/отрицательное — недостоверно; ровно в момент выбора ещё «до выбора», на миллисекунду позже — поздно.
 * Повтор — та же заявка с той же связкой по ВСЕМ полям; расхождение любого поля связки — конфликт.
 */
export function verifyRestartLink(i: RestartLinkInput): LinkEvidence {
  const base = (status: LinkStatus, reason: string, at: number | null, pair: LinkEvidence['pair'] = null,
    timeliness: LinkEvidence['timeliness'] = null): LinkEvidence =>
    // Выданный результат замораживаем: вызывающий не может переписать пару или вердикт после проверки.
    Object.freeze({ status, reason, at, pair: pair ? Object.freeze({ ...pair }) : null, timeliness })
  if (i.kind === 'resume') return base('not-applicable', 'resume: признак самоперезапуска не ставится', null)
  if (!i.origin) return base('absent', 'нет restartOrigin: обычный fresh, преемство не заявляется', null)
  if (i.source !== 'synqtask+dsh') return base('refused', 'источник не SynqTask+DSH: наличие объекта в теле не доказательство', i.confirmedAt)
  const o = i.origin
  if (o.version !== 1 || o.requestedVia !== 'self_restart') return base('refused', 'неизвестная версия/вид restartOrigin', i.confirmedAt)
  // Форма v1 закрыта: linkTiming и любые лишние поля живут в lastCommand, а не в restartOrigin.
  const allowedOrigin = ['version', 'requestedVia', 'actorId', 'targetId', 'finishedSessionId']
  const extra = Object.keys(o as unknown as Record<string, unknown>).filter((k) => !allowedOrigin.includes(k))
  if (extra.length) return base('refused', `restartOrigin содержит лишние поля (${extra.join(', ')}): форма v1 закрыта`, i.confirmedAt)
  const safeInt = (t: number | null): boolean => t === null || (Number.isSafeInteger(t) && t >= 0)
  if (!safeInt(i.confirmedAt) || !Number.isSafeInteger(i.choiceAt) || i.choiceAt < 0)
    return base('refused', 'время связки недостоверно: ждём неотрицательные безопасные целые мс Unix', null)
  const filled = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0
  if (!filled(i.requestId) || !filled(o.finishedSessionId) || !filled(i.memberId) || !filled(i.binding) || !filled(i.newSessionId))
    return base('refused', 'неполная связка: нужны requestId, binding, memberId, finishedSessionId и newSessionId (пустые и пробельные не считаются)', i.confirmedAt)
  // Вид конверта обязателен и только request: отсутствие вида не доказывает, что это заявка.
  if (i.envelopeKind !== 'request')
    return base('refused', i.envelopeKind === 'event'
      ? 'id конверта — eventId: подстановка вместо requestId запрещена'
      : 'вид конверта не назван: отсутствие вида не доказывает, что это заявка', i.confirmedAt)
  if (i.envelopeId !== i.requestId)
    return base('refused', 'id конверта не совпадает с requestId: это не заявка этой связки', i.confirmedAt)
  if (o.actorId !== o.targetId || o.targetId !== i.memberId)
    return base('refused', 'actorId ≠ targetId ≠ memberId: заявка не про этого участника', i.confirmedAt)
  if (i.newSessionId === o.finishedSessionId) return base('refused', 'новый и прежний номер совпали: смены сессии не было', i.confirmedAt)
  if (i.currentSessionId !== i.newSessionId) return base('refused', 'newSessionId не равен текущей сессии в момент подтверждения', i.confirmedAt)
  if (i.previous && i.previous.requestId === i.requestId) {
    const samePair = i.previous.memberId === i.memberId && i.previous.binding === i.binding
      && i.previous.finishedSessionId === o.finishedSessionId && i.previous.newSessionId === i.newSessionId
    if (!samePair) return base('conflict', 'та же заявка с другой связкой (участник, binding, прежняя или новая сессия)', i.confirmedAt)
    // Повтор сохраняет ИСХОДНЫЙ порядок и не улучшает его по новым часам.
    return base('repeat', `повтор той же заявки: сохранённый результат, порядок прежний (${i.previous.order})`, i.confirmedAt,
      { requestId: i.requestId, memberId: i.memberId, binding: i.binding, finishedSessionId: o.finishedSessionId, newSessionId: i.newSessionId },
      i.previous.order)
  }
  if (i.confirmedAt === null) return base('absent', 'связка не подтверждена к моменту выбора', null)
  // Только фиксация до первого шага В DSH: linkTiming без краевых пробелов и строго из словаря.
  if (i.linkTiming !== 'before-first-step' && i.linkTiming !== 'after-first-step')
    return base('unknown', 'момент фиксации пары неизвестен: нужен lastCommand.linkTiming из словаря, а не догадка', i.confirmedAt)
  if (i.linkTiming === 'after-first-step')
    return base('late', 'фиксация после первого шага: своевременной не считается', i.confirmedAt)
  if (i.confirmedAt > i.choiceAt) return base('late', 'подтверждение позже выбора: исходный выбор не переписывается', i.confirmedAt)
  // Равные миллисекунды: DSH свидетельствует только порядок у себя и не может удостоверить момент выбора прокси.
  // Такого достоверного свидетельства сейчас нет — не подтверждаем равенство.
  if (i.confirmedAt === i.choiceAt)
    return base('unknown', 'равные миллисекунды: порядка «до выбора прокси» нет ни у DSH, ни у прокси', i.confirmedAt)
  return base('confirmed', 'связка подтверждена до выбора, фиксация до первого шага, пара полная', i.confirmedAt, {
    requestId: i.requestId, memberId: i.memberId, binding: i.binding, finishedSessionId: o.finishedSessionId, newSessionId: i.newSessionId,
  }, 'timely')
}

// ─── Выбор: снимки в памяти и квитанция по кандидатам ───────────────

/** Тело запроса (кодексное), каким оно уходит поставщику. */
export type SyntheticBody = Pick<ResponsesRequest, 'input'> & Partial<Pick<ResponsesRequest, 'tools' | 'instructions' | 'tool_choice' | 'reasoning' | 'prompt_cache_key'>>

export interface SelectionSession {
  sessionId: string
  bucket: number
  /** Возраст завершения: сколько прошло с последнего хода. */
  ageMs: number
  accountHash?: string
  trunk?: string
  /** Снимок тела на проводе; undefined — пригодного снимка НЕТ (это не «не сравнивали»). */
  body?: SyntheticBody
  /** Прежняя сессия по подтверждённой связи — только для сверки ссылок, выбору не передаётся. */
  predecessor?: boolean
}

export interface SelectionInput {
  buckets: number
  cap: number
  maxBuckets?: number
  /** Уже одобренное ведро: повтор не должен заменять исходный выбор. */
  approved?: number
  namePrefix: string
  /** Текущее обращение: его байты сравниваются со снимками кандидатов. */
  current: SyntheticBody
  instructions: string
  accountHash: string
  now: number
  /** Подсказка упаковщика: parent — хэш сессии эталона, не номер. */
  lineage?: { trunk: string; parent: string | null }
  sessions: SelectionSession[]
  /** Завершённые обращения в ведрах — для нагрузки. */
  hits?: Array<{ bucket: number; at: number }>
  /** Наблюдения прогноза: в выбор входить не должны. */
  observations?: Array<{ group: string; read: number; at?: number }>
}

export interface CandidateEvidence {
  sessionRef: string
  bucket: number
  ageMs: number
  load: number
  prefixBytes: number
  wirePrefixBytes?: number
  inputPrefixBytes?: number
  exact: boolean
  affinity: number
  excluded: boolean
  /** Сравнение фактических байтов состоялось. false — снимка нет либо кандидат не рассматривался. */
  compared: boolean
  reason: string
  isPredecessor: boolean
  isHint: boolean
}

export interface SelectionReceipt {
  at: number
  selected: number
  /** Ссылки независимо друг от друга; склеивать их нельзя. */
  references: {
    predecessor: { source: 'confirmed-link' | 'unknown'; sessionRef: string | null; bucket: number | null }
    packagerHint: { parentRef: string | null; note: 'hint-not-proof' }
    winner: { sessionRef: string | null; bucket: number | null; sha256: string | null; evidence: 'hash-only' }
  }
  candidates: CandidateEvidence[]
  /** Сессии, которые механизм вообще не рассматривал, и почему. */
  unconsidered: Array<{ sessionRef: string; reason: string }>
  /** Прогноз — отдельное поле, в выбор и в допуск он не входит. */
  forecast: Forecast | undefined
}

const wire = (b: SyntheticBody): ResponsesRequest => ({
  model: 'codex-mini', instructions: b.instructions, input: b.input, tools: b.tools, tool_choice: b.tool_choice,
  max_output_tokens: 4096, stream: true, store: false,
})

export function runCodexSelection(input: SelectionInput): SelectionReceipt {
  const buffers = new Map<string, Buffer>()
  const active = {
    read: (key: string) => buffers.get(key),
    confirm: () => '',
    sweep: () => {},
  } as unknown as ActiveBytes
  // Часы подставные: завершение каждой сессии ставится на её собственный возраст, иначе «срок» не проверить.
  let clock = input.now
  const load = new SharedNameLoad(() => clock)
  for (const h of input.hits ?? []) load.record(`${input.namePrefix}:${h.bucket}`, undefined, undefined, input.instructions)
  for (const o of input.observations ?? []) load.observe(o.group, o.read)
  for (const s of input.sessions) {
    let ref: ByteRef | undefined
    if (s.body) {
      const raw = Buffer.from(JSON.stringify(wire(s.body)))
      const key = `snap-${sessionRef(s.sessionId)}`
      buffers.set(key, raw)
      ref = { active: key, file: '', sha256: sha256Bytes(raw) }
    }
    clock = input.now - s.ageMs
    load.complete(s.sessionId, `${input.namePrefix}:${s.bucket}`, input.instructions, s.trunk, ref, s.accountHash ?? input.accountHash)
  }
  clock = input.now
  const current = wire(input.current)
  const raw = Buffer.from(JSON.stringify(current))
  let audit: BucketAudit | undefined
  const selected = load.pickBucket(
    input.namePrefix, input.buckets, input.cap, input.instructions, input.lineage,
    (view) => { audit = view },
    (ref) => matchCapture(ref, raw, current, active),
    input.accountHash, input.approved, input.maxBuckets ?? input.buckets,
  )
  const now = input.now
  const candidates: CandidateEvidence[] = []
  const unconsidered: SelectionReceipt['unconsidered'] = []
  const seen = new Set<string>()
  const predecessorSession = input.sessions.find((s) => s.predecessor)
  const predecessorId = predecessorSession ? sessionRef(predecessorSession.sessionId) : null
  for (const c of audit?.candidates ?? []) {
    seen.add(c.id)
    candidates.push({
      sessionRef: c.id, bucket: c.bucket, ageMs: now - c.at, load: audit!.loads[c.bucket] ?? 0,
      prefixBytes: c.prefixBytes, ...(c.wirePrefixBytes !== undefined && { wirePrefixBytes: c.wirePrefixBytes }),
      ...(c.inputPrefixBytes !== undefined && { inputPrefixBytes: c.inputPrefixBytes }),
      exact: c.exact, affinity: c.affinity, excluded: !!c.excluded,
      compared: c.wirePrefixBytes !== undefined,
      reason: c.excluded ? (input.approved !== undefined ? 'pinned: already approved' : 'over-cap') : 'considered',
      isPredecessor: predecessorId === c.id, isHint: input.lineage?.parent === c.id,
    })
  }
  for (const s of input.sessions) {
    const id = sessionRef(s.sessionId)
    if (seen.has(id)) continue
    if (s.ageMs >= COLD_IDLE_MS) { unconsidered.push({ sessionRef: id, reason: 'expired: старше горизонта выбора' }); continue }
    if (s.accountHash !== undefined && s.accountHash !== input.accountHash) { unconsidered.push({ sessionRef: id, reason: 'other-account: другая учётная запись' }); continue }
    if (!s.body) unconsidered.push({ sessionRef: id, reason: 'no-snapshot: сравнивать нечем' })
    else unconsidered.push({ sessionRef: id, reason: 'not-considered' })
  }
  const winnerId = audit?.winner?.id ?? null
  const predecessorRef = predecessorSession ? sessionRef(predecessorSession.sessionId) : null
  return {
    at: now,
    selected,
    references: {
      predecessor: {
        source: predecessorSession ? 'confirmed-link' : 'unknown',
        sessionRef: predecessorRef,
        bucket: predecessorSession?.bucket ?? null,
      },
      packagerHint: { parentRef: input.lineage?.parent ?? null, note: 'hint-not-proof' },
      winner: {
        sessionRef: winnerId,
        bucket: winnerId && audit ? (audit.candidates.find((c) => c.id === winnerId)?.bucket ?? null) : null,
        sha256: audit?.winner?.sha256 ?? null,
        evidence: 'hash-only',
      },
    },
    candidates,
    unconsidered,
    forecast: undefined,
  }
}

// ─── После ответа: прогноз отдельно от чтения, ноль отдельно от отсутствия ──

export interface AttemptAccount {
  /** Номер попытки, к которой относится прогноз. */
  forecastAttemptId: string | null
  /** Номер попытки, к которой пришёл ответ поставщика. */
  reportedAttemptId: string | null
  counter: 'reported' | 'missing'
  /** Фактическое чтение из ответа; null — ответ его не принёс. */
  actual: number | null
}

export interface AttemptAccounting {
  outcome: string
  /** Ноль — это измеренный ноль; отсутствие счётчика — «неизвестно». */
  zeroOrUnknown: 'zero' | 'nonzero' | 'unknown'
  delta: number | null
  sameAttempt: boolean
  /** Сверка по ID попытки: ответ без совпадающего ID не доказывает ничего. */
  trustworthy: boolean
}

/** Прогноз для стенда: тот же forecastBirth, но на синтетической квитанции размещения. */
export function forecastFromSynthetic(
  name: string, placement: BucketAudit, input: unknown[], bytes: number, total: number, samples: Sample[],
): Forecast | undefined {
  return forecastBirth(name, placement, input, bytes, total, samples)
}

export function accountAttempt(forecast: Forecast | undefined, a: AttemptAccount): AttemptAccounting {
  const sameAttempt = a.forecastAttemptId !== null && a.forecastAttemptId === a.reportedAttemptId
  const accounting = reconcile(forecast, a.counter, a.actual ?? 0)
  return {
    outcome: accounting?.outcome ?? 'unknown',
    zeroOrUnknown: a.counter === 'missing' || a.actual === null ? 'unknown' : a.actual === 0 ? 'zero' : 'nonzero',
    delta: accounting?.delta ?? null,
    sameAttempt,
    trustworthy: sameAttempt && a.counter === 'reported' && a.actual !== null,
  }
}
