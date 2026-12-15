/**
 * Стенд независимого счёта линий на входе (A) и сверки с отчётом прокси (B) и реестром (C) — 15.12.2026.
 *
 * 🔴 ЗАЧЕМ: перед переходом на «греем только по флагу реестра» надо доказать, что полноту линий МОЖНО проверить,
 * а не просто поверить отчёту. Договор: SynqTask bcfa4533/1c6c7fea, принят в bcfa4533/2149a0f9 (владелец реестра);
 * работа — 4ed17629, комментарий 8183b739. Требование договора дословно: «Показать, что контроль может заметить
 * линию, не дошедшую до реестра, а не сопоставляет отчёт с его копией».
 *
 * ТРИ СЧЁТА, ТРИ РАЗНЫЕ ТОЧКИ (договор §2):
 *   A — независимый счёт на ВХОДЕ, до фильтров регистрации и `listPrefixLines`, НЕ из отправленного отчёта.
 *       Настоящие ходы отдельно от технического прогрева; отказы до отправки, незавершённые попытки, входы без
 *       номера сессии, без линии и без происхождения — отдельными числами. Повторный запрос одной линии — не дубль
 *       строки, а повторное обращение.
 *   B — фактические строки отчёта, КАК его формирует отправитель на той же границе: тот же фильтр держимых
 *       сессий, тот же `buildLines` (переиспользуется, а не переписывается).
 *   C — принятые и читаемые строки реестра по автору и cutId ДО объединения: кратности, повторы внутри автора,
 *       пересечения авторов, конфликт владельца или флага, возраст отчёта.
 *
 * РАЗНОСТИ (§3): A−B (потеря до отчёта), B−C (доставка/приём), A−C (сквозная), C без A (вне счёта), повторы,
 * пересечения, конфликты. Процент — только при известном ненулевом знаменателе и только когда срез признан
 * известным; при неизвестном — `null`, а не 0 и не «100 из того, что видно».
 *
 * 🔴 ОБЯЗАТЕЛЬНЫЕ СВИДЕТЕЛЬСТВА (без них приёмки нет, и это `unknown`, а не «сойдёт»): согласованные до среза
 * границы окна, список обязанных отчитаться источников, предельный возраст отчёта, допуск часов и журнал фронта
 * по номерам попыток. Предельный возраст или журнал не названы — полнота не доказана. Согласованные параметры
 * принимаются только КОНЕЧНЫМИ и НЕОТРИЦАТЕЛЬНЫМИ: `NaN`, `Infinity` и минус — негодное свидетельство, а не «огромный
 * допуск». Возраст отчёта сверяется в миллисекундах, без округления: на границе 0 с лишний миллисекунд уже просрочка.
 * Отчёт «из будущего» дальше допуска часов — недостоверный возраст, а не нулевой.
 *
 * 🔴 ПРОПУСК ИДЕНТИЧНОСТИ И ПРОИСХОЖДЕНИЯ — тоже `unknown`, а не «считать отдельно и идти дальше»: обращение без
 * номера сессии или без линии нельзя приписать паре, строку без источника нельзя сверять по пути (§1: «пропущенный
 * источник, разрыв … неопределённые часы → неизвестно, не ноль»). Строки, ушедшие в реестр разными путями или
 * пришедшие не тем путём, каким их видит вход, не дают приёмки: смешение путей и расхождение пути — блокирующие
 * доводы, даже когда сама пара на месте.
 *
 * Неизвестное (разный cutId, негодные границы времени, неотчитавшийся источник, неогласованный допуск часов,
 * устаревший или безвозрастный отчёт, расхождение с журналом фронта по номеру попытки) — `unknown`, а не ноль.
 * Тишина не списывает жизнь: линия убирается из ожидаемых только подтверждённым завершением, не отсутствием трафика.
 *
 * 🔴 ГРАНИЦА: это стенд на ИСКУССТВЕННЫХ данных в памяти. Ни сети, ни файлов, ни часов, ни вызовов поставщика,
 * ни прогрева, ни правки политики: время, данные и ключ сверки приходят параметрами. Рабочая интеграция —
 * отдельная задача; здесь её нет намеренно.
 */
import { createHmac } from 'node:crypto'
import { buildLines, type HeldLine, type LineRow } from './proxy-lines-report.js'

/** Версия кодировки метки: меняется только вместе с обеими сторонами сверки. */
export const LABEL_VERSION = 'v1'

/** Метка пары: HMAC-SHA256 отдельным ключом сверки по [версия, cutId, sessionId, lineage] (договор §3). */
export function pairLabel(cutId: string, sessionId: string, lineage: string, key: string): string {
  if (!key) throw new Error('метка пары: пустой ключ сверки')
  const canon = [LABEL_VERSION, part('cutId', cutId), part('sessionId', sessionId), part('lineage', lineage)].join('\n')
  return createHmac('sha256', key).update(canon).digest('hex').slice(0, 16)
}

function part(name: string, value: string): string {
  const t = value.trim()
  if (!t) throw new Error(`метка пары: пустое поле ${name}`)
  if (/[\n\r]/.test(t)) throw new Error(`метка пары: перевод строки в поле ${name}`)
  return t
}

export type LabelOf = (sessionId: string, lineage: string) => string

/** Срез: границы окна [t0,t1) и его номер. Разные cutId — разные срезы, складывать нельзя. */
export interface Cut { cutId: string; t0: number; t1: number }

// ─── A: счёт на входе ────────────────────────────────────────────────

export type EntryKind = 'request' | 'technical'
export type EntryOutcome = 'served' | 'refused-before-send' | 'unfinished'

/** Одно обращение, каким его видит вход ДО фильтров регистрации. */
export interface EntryEvent {
  /** Непрозрачный номер попытки: по нему счёт сверяется с журналом фронта. */
  attemptId: string
  at: number
  kind: EntryKind
  outcome: EntryOutcome
  sessionId: string | null
  lineage: string | null
  /** Происхождение: прямой вход, посредник, харнесс — то, что названо до среза. */
  source: string | null
}

export interface EntryAccounting {
  cutId: string
  /** Метки линий с настоящим ходом (уникальные; повторы обращения не плодят пары). */
  served: string[]
  /** Сколько обращений у каждой метки: повтор одного хода виден числом, а не второй строкой. */
  occurrences: Record<string, number>
  realEntries: number
  technicalEntries: number
  /** Линии, у которых в окне была ТОЛЬКО техническая активность (не подменять ею настоящий ход). */
  technicalOnly: string[]
  missingSession: number
  missingLineage: number
  missingSource: number
  /** Время события не число: такой вход не относится ни к какому окну. */
  unknownClock: number
  refusedBeforeSend: number
  unfinished: number
  outsideWindow: number
  sources: string[]
  attempts: string[]
  /** Путь каждой линии: источник передаётся отдельно, чтобы сверять по пути, а не только по метке (§3). */
  labelSources: Record<string, string[]>
  /** Метки, пришедшие разными путями: считать их одной линией молча нельзя. */
  pathMixed: string[]
}

export function countEntries(events: EntryEvent[], cut: Cut, labelOf: LabelOf): EntryAccounting {
  const served = new Map<string, number>()
  const technical = new Set<string>()
  const sources = new Set<string>()
  const attempts = new Set<string>()
  const labelSources = new Map<string, Set<string>>()
  const out: EntryAccounting = {
    cutId: cut.cutId, served: [], occurrences: {}, realEntries: 0, technicalEntries: 0, technicalOnly: [],
    missingSession: 0, missingLineage: 0, missingSource: 0, unknownClock: 0,
    refusedBeforeSend: 0, unfinished: 0, outsideWindow: 0, sources: [], attempts: [], labelSources: {}, pathMixed: [],
  }
  for (const e of events) {
    if (e.attemptId) attempts.add(e.attemptId)
    if (!Number.isFinite(e.at)) { out.unknownClock++; continue }
    if (e.at < cut.t0 || e.at >= cut.t1) { out.outsideWindow++; continue }
    const sid = e.sessionId?.trim() ?? ''
    const lin = e.lineage?.trim() ?? ''
    const src = e.source?.trim() ?? ''
    if (src) sources.add(src); else out.missingSource++
    if (!sid) out.missingSession++
    if (!lin) out.missingLineage++
    if (!sid || !lin) continue
    const label = labelOf(sid, lin)
    if (e.kind === 'technical') { out.technicalEntries++; technical.add(label); continue }
    if (e.outcome === 'refused-before-send') { out.refusedBeforeSend++; continue }
    if (e.outcome === 'unfinished') { out.unfinished++; continue }
    out.realEntries++
    served.set(label, (served.get(label) ?? 0) + 1)
    if (src) {
      const ls = labelSources.get(label) ?? new Set<string>()
      ls.add(src)
      labelSources.set(label, ls)
    }
  }
  out.served = [...served.keys()].sort()
  out.occurrences = Object.fromEntries([...served.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  out.technicalOnly = [...technical].filter((l) => !served.has(l)).sort()
  out.sources = [...sources].sort()
  out.attempts = [...attempts].sort()
  out.labelSources = Object.fromEntries([...labelSources.entries()].map(([l, s]) => [l, [...s].sort()]))
  out.pathMixed = [...labelSources.entries()].filter(([, s]) => s.size > 1).map(([l]) => l).sort()
  return out
}

// ─── B: отчёт, каким его формирует отправитель ───────────────────────

export interface ReportForming {
  cutId: string
  rows: LineRow[]
  /** Сколько строк в отчёте: отдельное число, чтобы его не путали с самим списком. */
  rowCount: number
  labels: string[]
  /** Линия живого держимого счёта отброшена фильтром «сессия не держится» — это и есть потеря до отчёта. */
  droppedUnheld: number
  /** Ключ без разделителя: `buildLines` его отбрасывает сам, считаем до вызова. */
  droppedMalformed: number
  duplicates: number
}

export function formReport(lines: HeldLine[], opts: {
  cutId: string
  heldSessions: ReadonlySet<string>
  nowMs: number
  cacheTtlSec: number
  labelOf: LabelOf
}): ReportForming {
  const kept: HeldLine[] = []
  let droppedUnheld = 0
  let droppedMalformed = 0
  for (const l of lines) {
    const i = l.key.indexOf(':')
    if (i <= 0 || i === l.key.length - 1) { droppedMalformed++; continue }
    if (!opts.heldSessions.has(l.key.slice(0, i))) { droppedUnheld++; continue }
    kept.push(l)
  }
  const rows = buildLines(kept, opts.nowMs, opts.cacheTtlSec)
  const labels = rows.map((r) => opts.labelOf(r.sessionId, r.lineage))
  return {
    cutId: opts.cutId,
    rows,
    rowCount: rows.length,
    labels,
    droppedUnheld,
    droppedMalformed,
    duplicates: labels.length - new Set(labels).size,
  }
}

// ─── C: принятые строки реестра (искусственный вход стенда) ──────────

export interface RegistryRow {
  author: string
  cutId: string
  sessionId: string
  lineage: string
  source?: string | null
  owner?: string | null
  warm?: 'on' | 'off' | 'auto' | null
  /** Кратность строки в отчёте автора: 2 значит, что строка записана дважды. */
  multiplicity?: number
  reportedAt?: number
}

export interface RegistryReading {
  cutId: string
  rows: number
  labels: string[]
  authors: string[]
  cutIds: string[]
  sources: string[]
  /** Повторы строк внутри автора: доп. копии сверх первой. */
  repeatsWithinAuthor: number
  repeatsWithinAuthorByAuthor: Record<string, number>
  /** Метки, пришедшие от нескольких авторов: пересечение, а не дубль. */
  authorIntersections: string[]
  /** Метки с расходящимся владельцем или флагом: выбирать строку произвольно нельзя. */
  conflicts: string[]
  /** Самый старый отчёт: возраст по минимальному reportedAt на границе t1. */
  oldestReportAgeSec: number | null
  /** То же в миллисекундах и БЕЗ обрезки снизу: отрицательное значение — отчёт «из будущего», и это видно. */
  oldestReportAgeMs: number | null
  rowsWithoutAge: number
  rowsWithoutOwner: number
  rowsWithoutDecision: number
  /** Строки без пути: сверять их по пути нечем — это пропуск происхождения, а не «просто нет поля». */
  rowsWithoutSource: number
  /** Путь каждой линии по данным реестра: для сверки «та ли линия тем ли путём». */
  labelSources: Record<string, string[]>
}

export function readRegistry(rows: RegistryRow[], cut: Cut, labelOf: LabelOf): RegistryReading {
  const labels = new Set<string>()
  const authors = new Set<string>()
  const cutIds = new Set<string>()
  const sources = new Set<string>()
  const byAuthor = new Map<string, number>()
  const labelAuthors = new Map<string, Set<string>>()
  const labelOwner = new Map<string, string>()
  const labelWarm = new Map<string, string>()
  const labelSources = new Map<string, Set<string>>()
  const conflicts = new Set<string>()
  let oldest: number | null = null
  let rowsWithoutAge = 0
  let rowsWithoutOwner = 0
  let rowsWithoutDecision = 0
  let rowsWithoutSource = 0
  for (const r of rows) {
    const label = labelOf(r.sessionId, r.lineage)
    labels.add(label)
    authors.add(r.author)
    cutIds.add(r.cutId)
    const src = r.source?.trim() ?? ''
    if (src) {
      sources.add(src)
      const ls = labelSources.get(label) ?? new Set<string>()
      ls.add(src)
      labelSources.set(label, ls)
    } else rowsWithoutSource++
    const copies = Math.max(1, Math.trunc(r.multiplicity ?? 1))
    const key = `${r.author}\n${label}`
    byAuthor.set(key, (byAuthor.get(key) ?? 0) + copies)
    const la = labelAuthors.get(label) ?? new Set<string>()
    la.add(r.author)
    labelAuthors.set(label, la)
    if (typeof r.owner === 'string' && r.owner) {
      const prev = labelOwner.get(label)
      if (prev === undefined) labelOwner.set(label, r.owner)
      // Расхождение владельца — не «более новое значение», а конфликт: выбирать строку произвольно нельзя (§3).
      else if (prev !== r.owner) conflicts.add(label)
    } else rowsWithoutOwner++
    if (r.warm) {
      const prev = labelWarm.get(label)
      if (prev === undefined) labelWarm.set(label, r.warm)
      else if (prev !== r.warm) conflicts.add(label)
    } else rowsWithoutDecision++
    if (typeof r.reportedAt === 'number' && Number.isFinite(r.reportedAt)) {
      oldest = oldest === null ? r.reportedAt : Math.min(oldest, r.reportedAt)
    } else rowsWithoutAge++
  }
  const byAuthorOut: Record<string, number> = {}
  let repeatsWithinAuthor = 0
  for (const [key, copies] of byAuthor) {
    const extra = copies - 1
    if (extra <= 0) continue
    repeatsWithinAuthor += extra
    byAuthorOut[key] = extra
  }
  const authorIntersections = [...labelAuthors.entries()].filter(([, a]) => a.size > 1).map(([l]) => l).sort()
  return {
    cutId: cut.cutId,
    rows: rows.length,
    labels: [...labels].sort(),
    authors: [...authors].sort(),
    cutIds: [...cutIds].sort(),
    sources: [...sources].sort(),
    repeatsWithinAuthor,
    repeatsWithinAuthorByAuthor: byAuthorOut,
    authorIntersections,
    conflicts: [...conflicts].sort(),
    oldestReportAgeSec: oldest === null ? null : Math.max(0, Math.round((cut.t1 - oldest) / 1000)),
    // Без Math.max: отчёт «из будущего» должен остаться отрицательным, иначе его не отличить от свежего.
    oldestReportAgeMs: oldest === null ? null : cut.t1 - oldest,
    rowsWithoutAge,
    rowsWithoutOwner,
    rowsWithoutDecision,
    rowsWithoutSource,
    labelSources: Object.fromEntries([...labelSources.entries()].map(([l, s]) => [l, [...s].sort()])),
  }
}

// ─── Сверка A / B / C ────────────────────────────────────────────────

export interface StandDiff {
  /** A−B: линия была на входе, до отчёта не дошла. */
  aMinusB: string[]
  /** B−C: отчёт сформирован, в реестр не дошёл. */
  bMinusC: string[]
  /** A−C: сквозная потеря. */
  aMinusC: string[]
  /** C без A: строки, которых счёт не видал (вне окна, тишина, чужой источник). */
  cBeyondA: string[]
  /** Линии, чья единственная активность — технический прогрев, а в отчёте/реестре они есть. */
  technicalOnlyInReport: string[]
  /** Одна и та же линия пришла из нескольких путей: считать её одной молча нельзя (§3). */
  pathMixed: string[]
  /** Путь линии у входа и в реестре разный: пара на месте, а происхождение расходится. */
  pathMismatch: string[]
  authorIntersections: string[]
  conflicts: string[]
}

export type StandVerdict =
  | 'unknown'
  | 'empty-confirmed'
  | 'complete'
  | 'gap-before-report'
  | 'gap-in-delivery'
  | 'unexplained'
  | 'insufficient-scope'

export interface StandInput {
  cut: Cut
  /** Ключ сверки — отдельный, не ключ учётки. В переписку не идёт (договор §3). */
  labelKey: string
  events: EntryEvent[]
  /** Состояние линий, из которого отправитель строит отчёт на границе t1. */
  lines: HeldLine[]
  heldSessions: ReadonlySet<string>
  cacheTtlSec: number
  registry: RegistryRow[]
  /** Кто обязан отчитаться до среза: список согласуется ДО, иначе пустой срез ничего не подтверждает. */
  expectedAuthors: string[]
  /**
   * Авторы, которые отчитались ПУСТЫМ отчётом: у них нет ни одной строки, и по строкам их не видно.
   * Пустой срез подтверждается этим полем, а не отсутствием строк.
   */
  reportedAuthors?: string[]
  /** Метки живых линий на T0 (уже под тем же ключом). Без них — только покрытие наблюдавшегося трафика. */
  initialRemainder?: string[]
  /** Подтверждённые завершения: единственное, что убирает линию из ожидаемых. Тишина — не основание. */
  confirmedEnded?: string[]
  /** Допуск часов, согласованный до среза: конечное неотрицательное число. Не задан или негодный — числа неизвестны. */
  clockSkewSec?: number
  /**
   * Предельный возраст отчёта — обязательное свидетельство, согласуемое до среза: конечное неотрицательное число.
   * Не задан — возраст не с чем сверять, значит полнота не доказана (`unknown`), а не «возраст не проверяем».
   */
  maxReportAgeSec?: number
  /**
   * Номера попыток из журнала фронта — обязательное свидетельство: по договору §2 счёт входов сверяется с ним.
   * Не задан — счёт не доказан (`unknown`), даже если все пары на месте.
   */
  frontJournalAttempts?: string[]
}

export interface StandReport {
  cut: Cut
  scope: 'active-lines' | 'observed-traffic'
  known: boolean
  unknownReasons: string[]
  a: EntryAccounting
  b: ReportForming
  c: RegistryReading
  /** Ожидаемые на t1 метки: остаток на T0 плюс появившиеся минус подтверждённые завершения. */
  expected: string[]
  diff: StandDiff
  /**
   * Доля ожидаемых меток, дошедших до реестра. Считается только когда срез признан известным (`known`);
   * при неизвестном — `null`, даже если часть строк видна: число читалось бы как «покрыто столько-то».
   * Считается по меткам и отвечает только на вопрос «сколько линий дошло», а не на вопрос приёмки:
   * блокирующие доводы (пути, конфликты) число не отменяют, но `acceptance` остаётся `blocked`.
   */
  coveredPercent: number | null
  verdict: StandVerdict
  acceptance: 'pass' | 'blocked'
  blockers: string[]
}

/** Процент только при известном ненулевом знаменателе. */
export function coveredPercent(expected: string[], present: ReadonlySet<string>): number | null {
  if (expected.length === 0) return null
  let n = 0
  for (const l of expected) if (present.has(l)) n++
  return Math.round((1000 * n) / expected.length) / 10
}

export function runStand(input: StandInput): StandReport {
  const cut = input.cut
  const labelOf: LabelOf = (s, l) => pairLabel(cut.cutId, s, l, input.labelKey)
  const a = countEntries(input.events, cut, labelOf)
  const b = formReport(input.lines, {
    cutId: cut.cutId, heldSessions: input.heldSessions, nowMs: cut.t1, cacheTtlSec: input.cacheTtlSec, labelOf,
  })
  const c = readRegistry(input.registry, cut, labelOf)

  const scope: StandReport['scope'] = input.initialRemainder ? 'active-lines' : 'observed-traffic'
  const ended = new Set((input.confirmedEnded ?? []).map((l) => l.trim()).filter(Boolean))
  const expected = (input.initialRemainder
    ? [...new Set([...input.initialRemainder, ...a.served])]
    : [...a.served]
  ).filter((l) => !ended.has(l)).sort()

  const expectedSet = new Set(expected)
  const bSet = new Set(b.labels)
  const cSet = new Set(c.labels)
  const technical = new Set(a.technicalOnly)
  const pathMismatch = expected.filter((l) => {
    const as = a.labelSources[l]
    const cs = c.labelSources[l]
    if (!as || !cs) return false
    return as.length !== cs.length || as.some((x) => !cs.includes(x))
  })
  const diff: StandDiff = {
    aMinusB: expected.filter((l) => !bSet.has(l)),
    bMinusC: b.labels.filter((l) => !cSet.has(l)),
    aMinusC: expected.filter((l) => !cSet.has(l)),
    cBeyondA: c.labels.filter((l) => !expectedSet.has(l) && !technical.has(l)),
    // Подмена — когда прогрев ЕДИНСТВЕННОЕ основание видеть линию; линия из остатка на T0 оправдана остатком, не прогревом.
    technicalOnlyInReport: c.labels.filter((l) => technical.has(l) && !expectedSet.has(l)),
    pathMixed: a.pathMixed,
    pathMismatch,
    authorIntersections: c.authorIntersections,
    conflicts: c.conflicts,
  }

  const unknownReasons: string[] = []
  if (!Number.isFinite(cut.t0) || !Number.isFinite(cut.t1) || cut.t0 >= cut.t1) unknownReasons.push('cut-bounds')
  if (c.cutIds.some((id) => id !== cut.cutId)) unknownReasons.push('cut-mismatch')
  const reported = new Set([...c.authors, ...(input.reportedAuthors ?? [])])
  if (input.expectedAuthors.length === 0) unknownReasons.push('sources-unagreed')
  else if (input.expectedAuthors.some((x) => !reported.has(x))) unknownReasons.push('source-missing')
  // Согласованные числа принимаются только конечными и неотрицательными: NaN/Infinity/минус — негодное свидетельство.
  const clock = input.clockSkewSec
  const clockOk = typeof clock === 'number' && Number.isFinite(clock) && clock >= 0
  if (clock === undefined) unknownReasons.push('clock-undefined')
  else if (!clockOk) unknownReasons.push('clock-invalid')
  if (a.unknownClock > 0) unknownReasons.push('entry-clock-undefined')
  if (!input.frontJournalAttempts) unknownReasons.push('attempts-unverified')
  else {
    const journal = new Set(input.frontJournalAttempts)
    const seen = new Set(a.attempts)
    if (journal.size !== seen.size || [...journal].some((x) => !seen.has(x))) unknownReasons.push('attempt-mismatch')
  }
  const ageLimit = input.maxReportAgeSec
  const ageLimitOk = typeof ageLimit === 'number' && Number.isFinite(ageLimit) && ageLimit >= 0
  if (ageLimit === undefined) unknownReasons.push('report-age-not-agreed')
  else if (!ageLimitOk) unknownReasons.push('report-age-invalid')
  else if (c.rowsWithoutAge > 0) unknownReasons.push('report-age-unknown')
  else if (c.oldestReportAgeMs !== null) {
    // Граница возраста — миллисекунды: ровно в пределе ещё свежо, на миллисекунд больше — просрочка.
    if (clockOk && c.oldestReportAgeMs < -(clock * 1000)) unknownReasons.push('report-time-future')
    else if (c.oldestReportAgeMs > ageLimit * 1000) unknownReasons.push('stale-report')
  }
  // Пропуск идентичности: обращение без номера сессии или без линии нельзя приписать паре — полнота неизвестна.
  if (a.missingSession > 0 || a.missingLineage > 0) unknownReasons.push('identity-gap')
  // Пропуск происхождения: линию не сверять по пути — §1 прямо называет это неизвестностью, а не нулём.
  if (a.missingSource > 0 || c.rowsWithoutSource > 0) unknownReasons.push('provenance-gap')
  const known = unknownReasons.length === 0

  let verdict: StandVerdict
  if (!known) verdict = 'unknown'
  else if (expected.length === 0) verdict = b.rowCount === 0 && c.labels.length === 0 ? 'empty-confirmed' : 'insufficient-scope'
  else if (diff.aMinusB.length) verdict = 'gap-before-report'
  else if (diff.bMinusC.length || diff.aMinusC.length) verdict = 'gap-in-delivery'
  else if ((scope === 'active-lines' && diff.cBeyondA.length) || diff.authorIntersections.length || diff.conflicts.length) verdict = 'unexplained'
  else verdict = 'complete'

  const blockers: string[] = []
  for (const r of unknownReasons) blockers.push(`unknown:${r}`)
  if (verdict === 'gap-before-report') blockers.push('gap-before-report')
  if (verdict === 'gap-in-delivery') blockers.push('gap-in-delivery')
  if (verdict === 'unexplained') blockers.push('unexplained')
  if (verdict === 'insufficient-scope') blockers.push('insufficient-scope')
  if (verdict === 'empty-confirmed') blockers.push('empty-slice-proves-nothing')
  if (scope === 'observed-traffic') blockers.push('no-initial-remainder')
  if (diff.technicalOnlyInReport.length) blockers.push('technical-substitution')
  if (diff.pathMixed.length) blockers.push('path-mixed')
  if (diff.pathMismatch.length) blockers.push('path-mismatch')
  if (diff.authorIntersections.length) blockers.push('author-intersection')
  if (diff.conflicts.length) blockers.push('owner-or-flag-conflict')
  if (c.rowsWithoutOwner > 0 || c.rowsWithoutDecision > 0) blockers.push('owner-or-decision-missing')

  return {
    cut,
    scope,
    known,
    unknownReasons,
    a,
    b,
    c,
    expected,
    diff,
    // Неизвестная полнота не сопровождается числом: число здесь читалось бы как «покрыто столько-то».
    coveredPercent: known ? coveredPercent(expected, cSet) : null,
    verdict,
    acceptance: blockers.length ? 'blocked' : 'pass',
    blockers,
  }
}
