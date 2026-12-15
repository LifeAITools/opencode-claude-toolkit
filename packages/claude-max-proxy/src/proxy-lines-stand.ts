/**
 * Стенд независимого счёта линий на входе (A), отчёта отправителя (B) и квитанций приёмника (C) — 15.12.2026.
 *
 * 🔴 ЗАЧЕМ: перед переходом на «греем только по флагу реестра» надо доказать, что полноту линий МОЖНО проверить,
 * а не поверить отчёту. Договор: SynqTask bcfa4533/1c6c7fea, принят владельцем реестра в bcfa4533/2149a0f9; работа —
 * 4ed17629. Модель C уточнена владельцем реестра в bcfa4533/336499d3: C — отдельная КВИТАНЦИЯ приёмника НА КАЖДЫЙ
 * ОТЧЁТ ДО ОБЪЕДИНЕНИЯ, включая пустой; ключ (cutId, sourceId, author, reportId), где sourceId — заранее согласованный
 * узел и вход, author — удостоверенный приёмником отправитель (не поле из тела).
 *
 * ТРИ СЧЁТА, ТРИ РАЗНЫЕ ТОЧКИ:
 *   A — независимый счёт на ВХОДЕ, до фильтров регистрации и `listPrefixLines`, НЕ из отправленного отчёта.
 *       Настоящие ходы отдельно от технического прогрева; отказы до отправки, незавершённые попытки, входы без
 *       номера сессии, без линии и без происхождения — отдельными числами. Повторный запрос одной линии — не дубль
 *       строки, а повторное обращение.
 *   B — фактические строки отчёта, КАК его формирует отправитель на той же границе: тот же фильтр держимых
 *       сессий, тот же `buildLines` (переиспользуется, а не переписывается).
 *   C — квитанции приёмника до объединения: время ИЗМЕРЕНИЯ отдельно от времени ПУБЛИКАЦИИ и ПРИЁМА, кратности
 *       submitted/accepted/dropped с причинами, строки до объединения. Пустой отчёт подтверждается ТОЛЬКО явной
 *       полной квитанцией `lines: []` с тремя нулями и подтверждённой чтением доступностью — не именем в списке.
 *
 *   🔴 ОДИН ПОЛНЫЙ СНИМОК НА УДОСТОВЕРЕННОГО АВТОРА за срез — действующий смысл `replace` (ключ — автор). Снимок
 *       автора заменяется только когда ВСЕ его согласованные входы подтверждены в срок и нет конфликта, отбраковки
 *       или неизвестной свежести; иначе прежний снимок остаётся и свежим не выдаётся (его возраст читается из него).
 *       Сверка после объединения идёт по ФАКТИЧЕСКОМУ ЧТЕНИЮ зеркала и по автору, а не по обещанию отправителя;
 *       оба порядка замен дают одно и то же чтение. Пустая замена адресуется только своему автору. Опоздавший
 *       ПРЕДЫДУЩИЙ срез нового снимка не заменяет; идентичный повтор возраст не двигает. Атрибуты объединённых
 *       строк (владелец, решение, путь) проверяются отдельным входом `mergedRows`, если реестр их отдаёт.
 *
 * РАЗНОСТИ (§3): A−B (потеря до отчёта), B−C (доставка/приём), A−C (сквозная), C без A (вне счёта), повторы,
 * пересечения, конфликты. Процент — только при известном ненулевом знаменателе и только когда срез признан
 * известным; при неизвестном — `null`, а не 0 и не «100 из того, что видно».
 *
 * 🔴 РАЗНОСТИ И КРАТНОСТИ ПО КАЖДОМУ ВХОДУ, А НЕ ТОЛЬКО СУММОЙ (627f319f/84de1b44): равенство общих сумм скрывает
 * подмену пути, поэтому каждая разность считается по источнику отдельно; подмена (пара под РАЗНЫМИ путями до/после
 * объединения) — блокирующий довод, а чистая потеря (пары нет ни под каким путём) подменой не считается.
 * 🔴 НЕИЗВЕСТНОЕ — `null`, А НЕ НОЛЬ: без фактического чтения после объединения `mergedRows` и `mismatch` = null;
 * строка чтения без пути делает разбивку по путям неизвестной (null) и блокирует приёмку; ноль допустим только
 * после подтверждённого чтения с доказанным путём каждой строки. Путь строки ОТЧЁТА подтверждает САМ ОТЧЁТ
 * (`reportSources`), а не то, с чем его сравнивают: иначе одна пара с A=x и C=y засчитывалась бы в B дважды
 * (2e817886). Строка отчёта без объявленного пути делает B по входам неизвестным (`bRows`/A−B/B−C = null)
 * и блокирует приёмку; перестановка A или C при неизменном B не меняет ни путь, ни кратность строк B.
 *
 * 🔴 ОБЯЗАТЕЛЬНЫЕ СВИДЕТЕЛЬСТВА (без них приёмки нет, и это `unknown`, а не «сойдёт»): согласованные до среза
 * границы окна, список источников, предельный возраст отчёта, допуск часов, срок доставки и журнал фронта по
 * номерам попыток. Согласованные параметры принимаются только КОНЕЧНЫМИ и НЕОТРИЦАТЕЛЬНЫМИ: `NaN`, `Infinity` и
 * минус — негодное свидетельство, а не «огромный допуск». Возраст считается по времени ИЗМЕРЕНИЯ в миллисекундах,
 * без округления: ровно в пределе свежо, на миллисекунд больше — просрочка; отчёт «из будущего» дальше допуска
 * часов — недостоверный возраст, а не нулевой. Время приёма время измерения НЕ заменяет.
 *
 * 🔴 ПРОПУСК ИДЕНТИЧНОСТИ И ПРОИСХОЖДЕНИЯ — тоже `unknown`: обращение без номера сессии или без линии нельзя
 * приписать паре, квитанцию без пути нельзя сверять по пути. Смешение путей у входа и два входа одного автора
 * проверяются по отдельности: два входа одного автора — не повод слить квитанции молча, а линия, пришедшая двумя
 * путями, не даёт приёмки. Опоздавшая квитанция закрытый срез не переписывает: она отделяется ДО всех проверок и
 * идёт только в учёт опозданий — её собственные конфликт, просрочка и нарушение срока доставки вердикт, кратности и
 * подтверждения закрытого среза не меняют. Идентичный повтор возраст не обновляет и строки не умножает; противоречивый
 * повтор (тот же ключ, другое содержимое) блокирует приёмку — пока срез не закрыт. Ключ квитанции кодируется
 * однозначным кортежем, а пустой компонент ключа (в том числе пустой reportId) ключом не является.
 *
 * 🔴 ГРАНИЦА: это стенд на ИСКУССТВЕННЫХ данных в памяти. Ни сети, ни файлов, ни часов, ни вызовов поставщика,
 * ни прогрева, ни правки политики, ни рабочего приёмника: время, данные и ключ сверки приходят параметрами.
 * Рабочая интеграция, приём C в SynqTask и переход — отдельные задачи; здесь их нет намеренно.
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
  /** Путь каждой линии: источник передаётся отдельно, чтобы видеть смешение путей, а не только метку. */
  labelSources: Record<string, string[]>
  /** Метки, пришедшие разными путями: считать их одной линией молча нельзя. */
  pathMixed: string[]
  /** Пары по путям входа — только кратности для агрегатов, без сравнения с квитанциями (§ не тот же ключ). */
  sourcePairs: Record<string, string[]>
}

export function countEntries(events: EntryEvent[], cut: Cut, labelOf: LabelOf): EntryAccounting {
  const served = new Map<string, number>()
  const technical = new Set<string>()
  const sources = new Set<string>()
  const attempts = new Set<string>()
  const labelSources = new Map<string, Set<string>>()
  const sourcePairs = new Map<string, Set<string>>()
  const out: EntryAccounting = {
    cutId: cut.cutId, served: [], occurrences: {}, realEntries: 0, technicalEntries: 0, technicalOnly: [],
    missingSession: 0, missingLineage: 0, missingSource: 0, unknownClock: 0,
    refusedBeforeSend: 0, unfinished: 0, outsideWindow: 0, sources: [], attempts: [], labelSources: {}, pathMixed: [],
    sourcePairs: {},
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
      const ps = sourcePairs.get(src) ?? new Set<string>()
      ps.add(label)
      sourcePairs.set(src, ps)
    }
  }
  out.served = [...served.keys()].sort()
  out.occurrences = Object.fromEntries([...served.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  out.technicalOnly = [...technical].filter((l) => !served.has(l)).sort()
  out.sources = [...sources].sort()
  out.attempts = [...attempts].sort()
  out.labelSources = Object.fromEntries([...labelSources.entries()].map(([l, s]) => [l, [...s].sort()]))
  out.pathMixed = [...labelSources.entries()].filter(([, s]) => s.size > 1).map(([l]) => l).sort()
  out.sourcePairs = Object.fromEntries([...sourcePairs.entries()].map(([src, ls]) => [src, [...ls].sort()]))
  return out
}

// ─── B: отчёт, каким его формирует отправитель ───────────────────────

export interface ReportForming {
  cutId: string
  rows: LineRow[]
  /** Сколько строк в отчёте: отдельное число, чтобы его не путали с самим списком. */
  rowCount: number
  labels: string[]
  /** Линия держимого счёта отброшена фильтром «сессия не держится» — это и есть потеря до отчёта. */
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

// ─── C: квитанции приёмника ДО объединения (искусственный вход стенда) ─

/** Строка отчёта как её отдал отправитель: до объединения. */
export interface ReceiptLine { sessionId: string; lineage: string }

/**
 * Квитанция приёмника на один отчёт. Ключ — (cutId, sourceId, author, reportId):
 * sourceId — заранее согласованный узел и вход; author — удостоверенный приёмником отправитель
 * (не поле из тела — поле `claimedAuthor` только сверяется с ним).
 */
export interface Receipt {
  cutId: string
  sourceId: string
  reportId: string
  author: string
  /** Как назвался отправитель в теле. Не подменяет author: расхождение — пропуск удостоверения. */
  claimedAuthor: string
  /** Время ИЗМЕРЕНИЯ отправителя, мс Unix. Возраст считается по нему, а не по приёму. */
  measuredAt: number
  /** Время ПУБЛИКАЦИИ отправителем, мс Unix. */
  publishedAt: number
  /** Время ПЕРВОГО получения приёмником, мс Unix. Повтор его не обновляет. */
  receivedAt: number
  /** Доступность строк подтверждена чтением на приёмнике. */
  readable: boolean
  /** Полнота отчёта: false — отчёт явно неполный. */
  complete: boolean
  /** Кратности до объединения: сколько строк отдано, принято, отброшено и почему. */
  submitted: number
  accepted: number
  dropped: number
  dropReasons: string[]
  /** Строки отчёта. Пустой список допустим только у явной полной квитанции с нулевыми кратностями. */
  lines: ReceiptLine[]
}

/** Согласованные до среза пределы. `null` — свидетельство не согласовано, проверка не выдумывается. */
export interface ReceiptLimits {
  clockSkewSec: number | null
  maxReportAgeSec: number | null
  deliveryDeadlineSec: number | null
  /** Момент закрытия среза: квитанции позже него срез не переписывают. */
  cutClosedAt?: number
}

export interface ReceiptFinding { code: string; receipt: string }

export interface ReceiptsReading {
  cutId: string
  receipts: number
  /** Ключи sourceId|author|reportId, принятые в счёт (без опоздавших и отбракованных). */
  keys: string[]
  sources: string[]
  authors: string[]
  /** Авторы, у которых больше одного входа: проверять каждый вход по отдельности. */
  authorMultiEntry: string[]
  /** Строки принятых квитанций до объединения. */
  labels: string[]
  /** Те же строки по авторам: сверка после объединения идёт по автору, а не по общему списку. */
  labelsByAuthor: Record<string, string[]>
  rowsSubmitted: number
  rowsAccepted: number
  rowsDropped: number
  dropReasons: Record<string, number>
  /** Ключи явных полных пустых квитанций: этим подтверждается источник, а не именем в списке. */
  emptyConfirmed: string[]
  /** Источники, подтверждённые в срок: явной пустой квитанцией или принятыми строками. */
  confirmedSources: string[]
  duplicatesIdentical: number
  /** Ключи с противоречивым повтором: тот же ключ, другое содержимое. */
  conflicts: string[]
  /** Ключи квитанций, полученных после закрытия среза: срез ими не переписывается. */
  late: string[]
  /** Строки квитанций по источникам — «до объединения» по каждому пути отдельно. */
  labelsBySource: Record<string, string[]>
  /** Кратности квитанций по источникам: отдано, принято, отброшено. */
  countsBySource: Record<string, { submitted: number; accepted: number; dropped: number }>
  /**
   * Действующие времена принятых квитанций — по одной записи на ключ, ровно как их решил счёт:
   * идентичный повтор берёт ПЕРВЫЙ приём (min), опоздавшая и противоречивая сюда не входят. Читатель
   * не перебирает квитанции по ключам заново: это и был дефект «повтор двигает время снимка».
   */
  effective: Array<{ key: string; author: string; measuredAt: number; receivedAt: number }>
  findings: ReceiptFinding[]
}

/**
 * Ключ квитанции: (cutId, sourceId, author, reportId). Кодировка однозначная (JSON-кортеж): разделитель внутри
 * поля не склеивает разные кортежи в один.
 */
const receiptKey = (r: Receipt): string =>
  JSON.stringify([r.cutId.trim(), r.sourceId.trim(), r.author.trim(), r.reportId.trim()])

/** Все компоненты ключа названы: пустой компонент ключом не является и источник не подтверждает. */
const keyNamed = (r: Receipt): boolean =>
  [r.cutId, r.sourceId, r.author, r.reportId].every((p) => typeof p === 'string' && p.trim().length > 0)

/** Подпись содержимого квитанции без времени приёма: по ней видно, повтор это или противоречие. */
const receiptSignature = (r: Receipt): string => JSON.stringify([
  r.cutId, r.sourceId.trim(), r.author.trim(), r.reportId.trim(), r.claimedAuthor.trim(),
  r.measuredAt, r.publishedAt, r.readable, r.complete, r.submitted, r.accepted, r.dropped,
  r.dropReasons, r.lines.map((l) => [l.sessionId, l.lineage]),
])

export function readReceipts(
  receipts: Receipt[], cut: Cut, labelOf: LabelOf, limits: ReceiptLimits,
): ReceiptsReading {
  // Опоздавшие отделяются ПЕРВЫМИ: они идут только в учёт опозданий и не меняют ни вердикт, ни кратности,
  // ни подтверждения, ни конфликты уже закрытого среза — в том числе своим собственным содержимым.
  const timely: Receipt[] = []
  const lateKeys: string[] = []
  for (const r of receipts) {
    if (limits.cutClosedAt !== undefined && Number.isInteger(r.receivedAt) && r.receivedAt > limits.cutClosedAt) {
      lateKeys.push(receiptKey(r))
      continue
    }
    timely.push(r)
  }
  const groups = new Map<string, Receipt[]>()
  for (const r of timely) {
    const k = receiptKey(r)
    const g = groups.get(k) ?? []
    g.push(r)
    groups.set(k, g)
  }
  const out: ReceiptsReading = {
    cutId: cut.cutId, receipts: receipts.length, keys: [], sources: [], authors: [], authorMultiEntry: [],
    labels: [], labelsByAuthor: {}, rowsSubmitted: 0, rowsAccepted: 0, rowsDropped: 0, dropReasons: {}, emptyConfirmed: [],
    confirmedSources: [], duplicatesIdentical: 0, conflicts: [], late: [], effective: [], findings: [],
    labelsBySource: {}, countsBySource: {},
  }
  const effective: ReceiptsReading['effective'] = []
  const labels = new Set<string>()
  const labelsByAuthor = new Map<string, Set<string>>()
  const labelsBySource = new Map<string, Set<string>>()
  const countsBySource = new Map<string, { submitted: number; accepted: number; dropped: number }>()
  const sources = new Set<string>()
  const authors = new Set<string>()
  const confirmedSources = new Set<string>()
  const sourcesByAuthor = new Map<string, Set<string>>()
  const keyOrder: string[] = []

  const finding = (code: string, key: string) => out.findings.push({ code, receipt: key })

  for (const [key, group] of groups) {
    // Идентичный повтор не обновляет ни возраст, ни строки; противоречивый — блокирует приёмку.
    let r = group[0]
    if (group.length > 1) {
      if (new Set(group.map(receiptSignature)).size > 1) {
        out.conflicts.push(key)
        finding('receipt-conflict', key)
        continue
      }
      out.duplicatesIdentical += group.length - 1
      r = { ...group[0], receivedAt: Math.min(...group.map((x) => x.receivedAt)) }
    }

    const sourceId = r.sourceId.trim()
    const author = r.author.trim()
    // Пустой компонент ключа (в том числе пустой reportId) источник не подтверждает: это не ключ, а дыра.
    if (!keyNamed(r)) { finding('receipt-key-invalid', key); continue }
    if (r.cutId.trim() !== cut.cutId) { finding('cut-mismatch', key); continue }

    out.rowsSubmitted += Number.isFinite(r.submitted) ? r.submitted : 0
    out.rowsAccepted += Number.isFinite(r.accepted) ? r.accepted : 0
    out.rowsDropped += Number.isFinite(r.dropped) ? r.dropped : 0
    const cs = countsBySource.get(sourceId) ?? { submitted: 0, accepted: 0, dropped: 0 }
    cs.submitted += Number.isFinite(r.submitted) ? r.submitted : 0
    cs.accepted += Number.isFinite(r.accepted) ? r.accepted : 0
    cs.dropped += Number.isFinite(r.dropped) ? r.dropped : 0
    countsBySource.set(sourceId, cs)
    for (const reason of r.dropReasons) out.dropReasons[reason] = (out.dropReasons[reason] ?? 0) + 1

    // Времена — целые миллисекунды Unix; измерение раньше публикации, публикация раньше приёма.
    if (!Number.isInteger(r.measuredAt) || !Number.isInteger(r.publishedAt) || !Number.isInteger(r.receivedAt)) {
      finding('receipt-time-invalid', key); continue
    }
    if (r.measuredAt > r.publishedAt || r.publishedAt > r.receivedAt) { finding('receipt-time-order', key); continue }
    if (!author || r.claimedAuthor.trim() !== author) { finding('author-unauthenticated', key); continue }
    if (!r.readable) { finding('receipt-unreadable', key); continue }
    if (!r.complete) { finding('report-incomplete', key); continue }
    if (!Number.isInteger(r.submitted) || !Number.isInteger(r.accepted) || !Number.isInteger(r.dropped)
      || r.submitted < 0 || r.accepted < 0 || r.dropped < 0
      || r.accepted + r.dropped !== r.submitted || r.lines.length !== r.submitted) {
      finding('receipt-counts-inconsistent', key); continue
    }
    if (r.dropped > 0) { finding('rows-dropped', key); continue }

    // Возраст — по времени ИЗМЕРЕНИЯ, в миллисекундах, без округления и обрезки: будущее видно как минус.
    if (limits.maxReportAgeSec !== null && cut.t1 - r.measuredAt > limits.maxReportAgeSec * 1000) {
      finding('stale-report', key); continue
    }
    if (limits.clockSkewSec !== null && r.measuredAt > cut.t1 + limits.clockSkewSec * 1000) {
      finding('report-time-future', key); continue
    }
    if (limits.deliveryDeadlineSec !== null && r.receivedAt - r.publishedAt > limits.deliveryDeadlineSec * 1000) {
      finding('delivery-late', key); continue
    }

    keyOrder.push(key)
    effective.push({ key, author, measuredAt: r.measuredAt, receivedAt: r.receivedAt })
    sources.add(sourceId)
    authors.add(author)
    confirmedSources.add(sourceId)
    const sba = sourcesByAuthor.get(author) ?? new Set<string>()
    sba.add(sourceId)
    sourcesByAuthor.set(author, sba)
    if (r.submitted === 0) {
      out.emptyConfirmed.push(key)
    } else {
      for (const line of r.lines) {
        const label = labelOf(line.sessionId, line.lineage)
        labels.add(label)
        const lba = labelsByAuthor.get(author) ?? new Set<string>()
        lba.add(label)
        labelsByAuthor.set(author, lba)
        const lbs = labelsBySource.get(sourceId) ?? new Set<string>()
        lbs.add(label)
        labelsBySource.set(sourceId, lbs)
      }
    }
  }

  out.keys = keyOrder.sort()
  out.sources = [...sources].sort()
  out.authors = [...authors].sort()
  out.authorMultiEntry = [...sourcesByAuthor.entries()].filter(([, s]) => s.size > 1).map(([a]) => a).sort()
  out.labels = [...labels].sort()
  out.labelsByAuthor = Object.fromEntries([...labelsByAuthor.entries()].map(([a, s]) => [a, [...s].sort()]))
  out.labelsBySource = Object.fromEntries([...labelsBySource.entries()].map(([src, s]) => [src, [...s].sort()]))
  out.countsBySource = Object.fromEntries([...countsBySource.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  out.confirmedSources = [...confirmedSources].sort()
  out.conflicts = out.conflicts.sort()
  out.late = lateKeys.sort()
  out.effective = effective.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  return out
}

// ─── Один полный снимок на удостоверенного автора и его замена ───────

/**
 * Снимок зеркала. Действующий приёмник хранит ОДИН снимок на автора (ключ — автор), поэтому стенд моделирует
 * ровно это: полный снимок автора за срез ЗАМЕНЯЕТ прежний целиком, а частичный или недостоверный не заменяет.
 */
export interface MirrorEntry {
  author: string
  cutId: string
  /** Граница среза: запоздалый ПРЕДЫДУЩИЙ срез нового снимка не заменяет. */
  cutT1: number
  labels: string[]
  /** Самая старая измеренная точка снимка: по ней читается его возраст. */
  measuredAt: number
  /** Когда снимок стал полным. Идентичный повтор этот момент не двигает. */
  receivedAt: number
  /** Какие входы автора подтверждены снимком до объединения. */
  sources: string[]
}

export type MirrorState = MirrorEntry[]

export interface MirrorDecision { author: string; applied: boolean; reason: string }

/** Фактическое чтение: автор → строки. Порядок авторов один и тот же независимо от порядка замен. */
export const readMirror = (state: MirrorState): Record<string, string[]> =>
  Object.fromEntries([...state]
    .sort((a, b) => (a.author < b.author ? -1 : a.author > b.author ? 1 : 0))
    .map((e) => [e.author, [...e.labels]]))

/**
 * Снимок автора из квитанций: он предлагается к замене только когда ВСЕ согласованные входы этого автора
 * подтверждены в срок, конфликтов и отбраковки нет, а свежесть известна. Иначе снимок не предлагается:
 * прежний остаётся и свежим не выдаётся.
 */
export function buildSnapshotProposal(opts: {
  cut: Cut
  author: string
  receipts: Receipt[]
  expectedSources: string[]
}, labelOf: LabelOf, limits: ReceiptLimits): { proposal: MirrorEntry | null; refused: string | null } {
  const author = opts.author.trim()
  const mine = opts.receipts.filter((r) => keyNamed(r) && r.author.trim() === author)
  if (mine.length === 0) return { proposal: null, refused: 'no-receipts' }
  const c = readReceipts(mine, opts.cut, labelOf, limits)
  if (c.conflicts.length) return { proposal: null, refused: 'conflict' }
  if (c.findings.length) return { proposal: null, refused: c.findings[0].code }
  if (c.keys.length === 0) return { proposal: null, refused: 'no-timely-receipt' }
  const missing = opts.expectedSources.filter((s) => !c.confirmedSources.includes(s.trim()))
  if (missing.length) return { proposal: null, refused: 'source-unconfirmed' }
  // Времена берутся из ДЕЙСТВУЮЩИХ времён счёта (`effective`), а не повторным перебором квитанций по ключам:
  // иначе повтор или опоздавшая копия с тем же ключом двигала бы время уже собранного снимка.
  const effective = c.effective.filter((e) => e.author === author)
  if (effective.length === 0) return { proposal: null, refused: 'no-timely-receipt' }
  const measuredAt = Math.min(...effective.map((e) => e.measuredAt))
  const receivedAt = Math.max(...effective.map((e) => e.receivedAt))
  return {
    proposal: {
      author,
      cutId: opts.cut.cutId,
      cutT1: opts.cut.t1,
      labels: c.labelsByAuthor[author] ?? [],
      measuredAt,
      receivedAt,
      sources: c.confirmedSources,
    },
    refused: null,
  }
}

/**
 * Замена снимка автора: новый снимок принимается, только если он не старее прежнего и не повторяет его.
 * Повтор возвращает тот же снимок с прежним возрастом; запоздалый предыдущий срез и противоречивый снимок
 * на той же измеренной точке не заменяют прежний.
 */
export function applyMirrorSnapshot(state: MirrorState, next: MirrorEntry): { state: MirrorState; applied: boolean; reason: string } {
  const idx = state.findIndex((e) => e.author === next.author)
  if (idx < 0) return { state: [...state, next], applied: true, reason: 'first' }
  const cur = state[idx]
  if (next.cutT1 < cur.cutT1) return { state, applied: false, reason: 'older-cut' }
  if (next.cutT1 === cur.cutT1 && next.measuredAt < cur.measuredAt) {
    return { state, applied: false, reason: 'older-measurement' }
  }
  const sameLabels = next.labels.length === cur.labels.length && next.labels.every((l, i) => l === cur.labels[i])
  if (sameLabels && next.measuredAt === cur.measuredAt) return { state, applied: false, reason: 'repeat' }
  if (next.cutT1 === cur.cutT1 && next.measuredAt === cur.measuredAt) return { state, applied: false, reason: 'conflict' }
  const out = [...state]
  out[idx] = next
  return { state: out, applied: true, reason: 'replaced' }
}

// ─── Контроль ПОСЛЕ объединения (отдельно от квитанций) ──────────────

export interface RegistryRow {
  author: string
  cutId: string
  sessionId: string
  lineage: string
  source?: string | null
  owner?: string | null
  warm?: 'on' | 'off' | 'auto' | null
  /** Кратность строки после объединения: 2 значит, что строка записана дважды. */
  multiplicity?: number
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
  rowsWithoutOwner: number
  rowsWithoutDecision: number
  /** Строки без пути: сверять их по пути нечем — пропуск происхождения, а не «просто нет поля». */
  rowsWithoutSource: number
  /** Строки объединённого снимка по источникам — «после объединения» по каждому пути отдельно. */
  labelsBySource: Record<string, string[]>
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
  const conflicts = new Set<string>()
  const labelsBySource = new Map<string, Set<string>>()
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
      const lbs = labelsBySource.get(src) ?? new Set<string>()
      lbs.add(label)
      labelsBySource.set(src, lbs)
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
    rowsWithoutOwner,
    rowsWithoutDecision,
    rowsWithoutSource,
    labelsBySource: Object.fromEntries([...labelsBySource.entries()].map(([src, ls]) => [src, [...ls].sort()])),
  }
}

// ─── Сверка A / B / C ────────────────────────────────────────────────

export interface StandDiff {
  /** A−B: линия была на входе, до отчёта не дошла. */
  aMinusB: string[]
  /** B−C: отчёт сформирован, в квитанциях не подтверждён. */
  bMinusC: string[]
  /** A−C: сквозная потеря. */
  aMinusC: string[]
  /** C без A: строки, которых счёт не видал (вне окна, тишина, чужой источник). */
  cBeyondA: string[]
  /** Линии, чья единственная активность — технический прогрев, а в квитанциях они есть. */
  technicalOnlyInReport: string[]
  /** Одна и та же линия пришла из нескольких путей у входа: считать её одной молча нельзя. */
  pathMixed: string[]
  /** Авторы с двумя входами: каждый вход проверяется по отдельности. */
  authorMultiEntry: string[]
  /** Ключи квитанций с противоречивым повтором. */
  receiptConflicts: string[]
  /** Метки, где объединённые строки расходятся с принятыми квитанциями. */
  mergeMismatch: string[]
  /** Метки, где путь до объединения и путь после объединения не совпадают (подмена источника). */
  sourceMismatch: string[]
  /** Конфликт владельца или флага в объединённых строках. */
  mergedConflicts: string[]
  authorIntersections: string[]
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
  /**
   * Путь КАЖДОЙ строки отчёта — по свидетельству самого отчёта (ключ `sessionId:lineage`). Без записи
   * строку нельзя отнести к входу: разности по входам по ней неизвестны, приёмка блокируется.
   */
  reportSources?: Record<string, string>
  heldSessions: ReadonlySet<string>
  cacheTtlSec: number
  /** Квитанции приёмника до объединения: по одной на отчёт, включая пустой. */
  receipts: Receipt[]
  /** Заранее согласованные источники (узел и вход): каждый обязан подтвердиться в срок. */
  expectedSources: string[]
  /**
   * Состояние зеркала ДО этого среза: один полный снимок на удостоверенного автора. Обязателен —
   * без него «прежнее не переписано и свежим не выдано» не проверить.
   */
  mirror?: MirrorEntry[]
  /** Контроль атрибутов объединённых строк (владелец, решение, путь) — если реестр их отдаёт. */
  mergedRows?: RegistryRow[]
  /** Метки живых линий на T0 (уже под тем же ключом). Без них — только покрытие наблюдавшегося трафика. */
  initialRemainder?: string[]
  /** Подтверждённые завершения: единственное, что убирает линию из ожидаемых. Тишина — не основание. */
  confirmedEnded?: string[]
  /** Допуск часов: конечное неотрицательное число. Не задан или негодный — числа неизвестны. */
  clockSkewSec?: number
  /** Предельный возраст отчёта: конечное неотрицательное число. Не задан — возраст не с чем сверять. */
  maxReportAgeSec?: number
  /** Срок доставки: конечное неотрицательное число. Не задан — срок не с чем сверять. */
  deliveryDeadlineSec?: number
  /** Номера попыток из журнала фронта — обязательное свидетельство (договор §2). */
  frontJournalAttempts?: string[]
  /** Момент закрытия среза: опоздавшие квитанции закрытый срез не переписывают. */
  cutClosedAt?: number
}

export interface SourceAggregate {
  source: string
  /** Независимый счёт на входе: пары этого пути. */
  aPairs: number
  /** Строки отчёта (B), привязанные к этому пути по свидетельству входа; null — привязка недоказуема. */
  bRows: number | null
  /** Строки квитанций до объединения по этому пути. */
  cRows: number
  submitted: number
  accepted: number
  dropped: number
  /** Строки фактического чтения после объединения по этому пути; null — чтения нет либо путь строки не доказан. */
  mergedRows: number | null
  /** Пары, где путь до и после объединения не совпал; null — сравнивать нечем. */
  mismatch: number | null
  /** Четыре разности по этому пути; null — соответствующий край недоказуем. */
  aMinusB: number | null
  bMinusC: number | null
  aMinusC: number
  cMinusA: number
}

/** Агрегаты сверки: только кратности, без метк и номеров — то, что можно выводить наружу. */
export interface StandAggregates {
  cutId: string
  aPairs: number
  bRows: number
  cRows: number
  /** null — фактического чтения не было; ноль допустим только после подтверждённого чтения. */
  mergedRows: number | null
  /** Проба привязки строк к путям после объединения: per-row — доказана, unknown — нет. */
  mergedBinding: 'per-row' | 'unknown'
  /** Строки отчёта, которым путь на входе не сопоставлен: разбивка по путям недоказуема. */
  bUnattributed: number
  /** Разность общих наборов C и чтения; null без чтения. */
  mismatch: number | null
  expectedPairs: number
  lostBeforeReport: number
  lostInDelivery: number
  lostEndToEnd: number
  beyondA: number
  receiptDuplicates: number
  lateReceipts: number
  emptyConfirmations: number
  perSource: SourceAggregate[]
  /** Кратности на входе по путям: только числа. */
  aPathPairs: Record<string, number>
  coveredPercent: number | null
  verdict: StandVerdict
  acceptance: 'pass' | 'blocked'
  blockers: string[]
}

export interface StandReport {
  cut: Cut
  scope: 'active-lines' | 'observed-traffic'
  known: boolean
  unknownReasons: string[]
  a: EntryAccounting
  b: ReportForming
  c: ReceiptsReading
  /** Снимки после замены: по одному полному на автора, с их собственными возрастом и подтверждёнными входами. */
  mirrorState: MirrorState | null
  /** Что решено по каждому автору: принят, повтор, запоздалый предыдущий срез, конфликт. */
  mirrorDecisions: MirrorDecision[]
  /** Фактическое чтение зеркала: автор → строки, которые он хранит ПОСЛЕ замены. */
  mirrorRead: Record<string, string[]>
  merged?: RegistryReading
  /** Ожидаемые на t1 метки: остаток на T0 плюс появившиеся минус подтверждённые завершения. */
  expected: string[]
  diff: StandDiff
  /**
   * Доля ожидаемых меток, дошедших до квитанций. Считается только когда срез признан известным (`known`);
   * при неизвестном — `null`, даже если часть строк видна: число читалось бы как «покрыто столько-то».
   * Считается по меткам и отвечает только на вопрос «сколько линий дошло», а не на вопрос приёмки:
   * блокирующие доводы (пути, объединение) число не отменяют, но `acceptance` остаётся `blocked`.
   */
  coveredPercent: number | null
  verdict: StandVerdict
  acceptance: 'pass' | 'blocked'
  blockers: string[]
  /** То же самое числами — то, что выводится наружу. */
  aggregates: StandAggregates
}

/** Агрегаты сверки: берутся из отчёта и содержат только кратности. */
export const aggregateStand = (s: StandReport): StandAggregates => s.aggregates

/** Процент только при известном ненулевом знаменателе. */
export function coveredPercent(expected: string[], present: ReadonlySet<string>): number | null {
  if (expected.length === 0) return null
  let n = 0
  for (const l of expected) if (present.has(l)) n++
  return Math.round((1000 * n) / expected.length) / 10
}

const finiteNonNegative = (v: number | undefined): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0

export function runStand(input: StandInput): StandReport {
  const cut = input.cut
  const labelOf: LabelOf = (s, l) => pairLabel(cut.cutId, s, l, input.labelKey)
  const a = countEntries(input.events, cut, labelOf)
  const b = formReport(input.lines, {
    cutId: cut.cutId, heldSessions: input.heldSessions, nowMs: cut.t1, cacheTtlSec: input.cacheTtlSec, labelOf,
  })

  // Согласованные числа принимаются только конечными и неотрицательными: NaN/Infinity/минус — негодное свидетельство.
  const clock = input.clockSkewSec
  const age = input.maxReportAgeSec
  const delivery = input.deliveryDeadlineSec
  const clockSkewSec = finiteNonNegative(clock) ? clock : null
  const maxReportAgeSec = finiteNonNegative(age) ? age : null
  const deliveryDeadlineSec = finiteNonNegative(delivery) ? delivery : null
  const c = readReceipts(input.receipts, cut, labelOf, {
    clockSkewSec,
    maxReportAgeSec,
    deliveryDeadlineSec,
    cutClosedAt: input.cutClosedAt,
  })
  const merged = input.mergedRows === undefined ? undefined : readRegistry(input.mergedRows, cut, labelOf)
  const agreedSources = new Set(input.expectedSources.map((x) => x.trim()))
  const mergedBySource = merged?.labelsBySource ?? {}
  // Путь строки отчёта подтверждается САМИМ отчётом (reportSources), а не тем, с чем его сравниваем.
  const bSet = new Set(b.labels)
  const bSources = new Map<string, string>()
  for (const row of b.rows) {
    const src = input.reportSources?.[`${row.sessionId}:${row.lineage}`]?.trim()
    if (src) bSources.set(labelOf(row.sessionId, row.lineage), src)
  }
  const sourceNames = [...new Set([
    ...Object.keys(a.sourcePairs), ...Object.keys(c.labelsBySource), ...Object.keys(c.countsBySource), ...Object.keys(mergedBySource),
    // Путь, объявленный ТОЛЬКО отчётом (B), тоже обязан быть согласованным: иначе это неизвестный путь.
    ...new Set([...bSources.values()]),
  ])]
  const unexpectedSources = sourceNames.filter((src) => !agreedSources.has(src))
  // Путь строки отчёта подтверждается САМИМ отчётом (reportSources), а не тем, с чем его сравниваем:
  // иначе одна пара с A=x и C=y засчитывалась бы в B дважды (замечание 2e817886).
  const bBySource = (src: string): string[] => [...bSet].filter((l) => bSources.get(l) === src)
  const bUnattributed = [...bSet].filter((l) => !bSources.has(l)).length
  const bAttributable = bUnattributed === 0
  const mergedBinding: StandAggregates['mergedBinding'] = merged !== undefined && merged.rowsWithoutSource === 0 ? 'per-row' : 'unknown'
  // Подмена пути: одна и та же пара у входа и в квитанциях (или в квитанциях и в чтении) под РАЗНЫМИ путями.
  // Равенство ОБЩИХ сумм это скрывает; чистая потеря (пары нет ни под каким путём) подменой не считается.
  const srcSets = (bySrc: Record<string, string[]>) => {
    const m = new Map<string, Set<string>>()
    for (const [src, ls] of Object.entries(bySrc)) for (const l of ls) {
      const set = m.get(l) ?? new Set<string>()
      set.add(src)
      m.set(l, set)
    }
    return m
  }
  const aSrc = srcSets(a.sourcePairs), cSrc = srcSets(c.labelsBySource), mSrc = srcSets(mergedBySource)
  // Путь отчёта — отдельный набор: B сравнивается и с входом, и с квитанциями, и не растворяется в них.
  const bSrc = new Map<string, Set<string>>([...bSources].map(([l, src]) => [l, new Set([src])]))
  const sameSources = (x: Set<string>, y: Set<string>) => x.size === y.size && [...x].every((v) => y.has(v))
  const sourceMismatch = [...new Set([...cSrc.keys(), ...bSrc.keys()])].filter((l) => {
    const a = aSrc.get(l), b = bSrc.get(l), c = cSrc.get(l), m = mSrc.get(l)
    const differs = (x?: Set<string>, y?: Set<string>) => !!x && !!y && !sameSources(x, y)
    // B против входа и против квитанций: перестановка ТОЛЬКО отчёта тоже обязана блокировать.
    const aVsB = differs(a, b)
    const bVsC = differs(b, c)
    const aVsC = differs(a, c)
    const cVsM = differs(c, m) && merged !== undefined && mergedBinding === 'per-row'
    return aVsB || bVsC || aVsC || cVsM
  }).sort()

  // Замена снимка: по одному полному снимку на удостоверенного автора; авторы не мешают друг другу.
  const mirrorBefore: MirrorState = input.mirror ?? []
  const receiptAuthors = [...new Set(input.receipts.filter((r) => keyNamed(r)).map((r) => r.author.trim()))].sort()
  const mirrorDecisions: MirrorDecision[] = []
  let mirrorState: MirrorState = mirrorBefore
  for (const author of receiptAuthors) {
    const { proposal, refused } = buildSnapshotProposal(
      { cut, author, receipts: input.receipts, expectedSources: input.expectedSources }, labelOf,
      { clockSkewSec, maxReportAgeSec, deliveryDeadlineSec, cutClosedAt: input.cutClosedAt },
    )
    if (!proposal) { mirrorDecisions.push({ author, applied: false, reason: refused ?? 'no-proposal' }); continue }
    const res = applyMirrorSnapshot(mirrorState, proposal)
    mirrorState = res.state
    mirrorDecisions.push({ author, applied: res.applied, reason: res.reason })
  }
  const mirrorRead = readMirror(mirrorState)

  const scope: StandReport['scope'] = input.initialRemainder ? 'active-lines' : 'observed-traffic'
  const ended = new Set((input.confirmedEnded ?? []).map((l) => l.trim()).filter(Boolean))
  const expected = (input.initialRemainder
    ? [...new Set([...input.initialRemainder, ...a.served])]
    : [...a.served]
  ).filter((l) => !ended.has(l)).sort()

  const expectedSet = new Set(expected)
  const cSet = new Set(c.labels)
  const technical = new Set(a.technicalOnly)
  // Сверка ПО АВТОРУ и по фактическому чтению зеркала: что квитанции обещали против того, что зеркало хранит.
  const mergeMismatch = [...new Set(receiptAuthors.flatMap((author) => {
    const want = c.labelsByAuthor[author] ?? []
    const got = mirrorRead[author] ?? []
    const ws = new Set(want)
    const gs = new Set(got)
    return [...want.filter((l) => !gs.has(l)), ...got.filter((l) => !ws.has(l))]
  }))].sort()
  const diff: StandDiff = {
    aMinusB: expected.filter((l) => !bSet.has(l)),
    bMinusC: b.labels.filter((l) => !cSet.has(l)),
    aMinusC: expected.filter((l) => !cSet.has(l)),
    cBeyondA: c.labels.filter((l) => !expectedSet.has(l) && !technical.has(l)),
    // Подмена — когда прогрев ЕДИНСТВЕННОЕ основание видеть линию; линия из остатка на T0 оправдана остатком, не прогревом.
    technicalOnlyInReport: c.labels.filter((l) => technical.has(l) && !expectedSet.has(l)),
    pathMixed: a.pathMixed,
    authorMultiEntry: c.authorMultiEntry,
    receiptConflicts: c.conflicts,
    mergeMismatch,
    sourceMismatch,
    mergedConflicts: merged?.conflicts ?? [],
    authorIntersections: merged?.authorIntersections ?? [],
  }

  const unknownReasons: string[] = []
  const addReason = (code: string) => { if (!unknownReasons.includes(code)) unknownReasons.push(code) }
  if (!Number.isFinite(cut.t0) || !Number.isFinite(cut.t1) || cut.t0 >= cut.t1) addReason('cut-bounds')
  if (input.clockSkewSec === undefined) addReason('clock-undefined')
  else if (clockSkewSec === null) addReason('clock-invalid')
  if (input.maxReportAgeSec === undefined) addReason('report-age-not-agreed')
  else if (maxReportAgeSec === null) addReason('report-age-invalid')
  if (input.deliveryDeadlineSec === undefined) addReason('delivery-deadline-not-agreed')
  else if (deliveryDeadlineSec === null) addReason('delivery-deadline-invalid')
  if (a.unknownClock > 0) addReason('entry-clock-undefined')
  if (!input.frontJournalAttempts) addReason('attempts-unverified')
  else {
    const journal = new Set(input.frontJournalAttempts)
    const seen = new Set(a.attempts)
    if (journal.size !== seen.size || [...journal].some((x) => !seen.has(x))) addReason('attempt-mismatch')
  }
  // Каждая находка приёмника — отдельный довод «неизвестно», а не «мелочь, пропустим».
  for (const f of c.findings) addReason(f.code)
  if (c.conflicts.length) addReason('receipt-conflict')
  if (input.expectedSources.length === 0) addReason('sources-unagreed')
  else if (input.expectedSources.some((s) => !c.confirmedSources.includes(s.trim()))) addReason('source-unconfirmed')
  // Пропуск идентичности: обращение без номера сессии или без линии нельзя приписать паре — полнота неизвестна.
  if (a.missingSession > 0 || a.missingLineage > 0) addReason('identity-gap')
  // Пропуск происхождения: линию не сверять по пути — §1 прямо называет это неизвестностью, а не нулём.
  if (a.missingSource > 0) addReason('provenance-gap')
  if (merged !== undefined && merged.cutIds.some((id) => id !== cut.cutId)) addReason('cut-mismatch')
  // Неизвестный путь: источник не назван до среза — сверять его не с чем.
  if (unexpectedSources.length) addReason('source-unexpected')
  const known = unknownReasons.length === 0

  let verdict: StandVerdict
  if (!known) verdict = 'unknown'
  else if (expected.length === 0) verdict = b.rowCount === 0 && c.labels.length === 0 ? 'empty-confirmed' : 'insufficient-scope'
  else if (diff.aMinusB.length) verdict = 'gap-before-report'
  else if (diff.bMinusC.length || diff.aMinusC.length) verdict = 'gap-in-delivery'
  else if ((scope === 'active-lines' && diff.cBeyondA.length) || diff.mergeMismatch.length
    || diff.mergedConflicts.length || diff.authorIntersections.length) verdict = 'unexplained'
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
  if (merged === undefined) blockers.push('read-unconfirmed')
  if (merged !== undefined && mergedBinding !== 'per-row') blockers.push('source-binding-unknown')
  if (!bAttributable) blockers.push('b-unattributed')
  if (sourceMismatch.length) blockers.push('source-mismatch')
  if (input.mirror === undefined) blockers.push('mirror-absent')
  else {
    if (diff.mergeMismatch.length) blockers.push('merge-mismatch')
    // Замена отказана не «ни за что»: конфликт, недосвежая точка, частичный набор — прежний снимок остаётся.
    if (mirrorDecisions.some((d) => !d.applied && !['repeat', 'older-cut'].includes(d.reason))) blockers.push('merge-refused')
  }
  if (merged !== undefined) {
    if (merged.rows > merged.labels.length) blockers.push('merge-duplicates')
    if (merged.rowsWithoutOwner > 0 || merged.rowsWithoutDecision > 0) blockers.push('owner-or-decision-missing')
    if (merged.rowsWithoutSource > 0) blockers.push('merge-provenance-gap')
    if (diff.mergedConflicts.length) blockers.push('owner-or-flag-conflict')
    if (diff.authorIntersections.length) blockers.push('author-intersection')
  }

  const perSourceNames = [...new Set([
    ...c.confirmedSources, ...Object.keys(c.labelsBySource), ...Object.keys(c.countsBySource),
    ...Object.keys(mergedBySource), ...Object.keys(a.sourcePairs),
  ])].sort()
  const perSource: SourceAggregate[] = perSourceNames.map((source) => {
    const counts = c.countsBySource[source] ?? { submitted: 0, accepted: 0, dropped: 0 }
    const as = new Set(a.sourcePairs[source] ?? [])
    const bs = new Set(bBySource(source))
    const cs = new Set(c.labelsBySource[source] ?? [])
    const after = new Set(mergedBySource[source] ?? [])
    const binding = mergedBinding === 'per-row'
    return {
      source,
      aPairs: as.size,
      bRows: bAttributable ? bs.size : null,
      cRows: cs.size,
      submitted: counts.submitted,
      accepted: counts.accepted,
      dropped: counts.dropped,
      mergedRows: binding && merged !== undefined ? after.size : null,
      mismatch: binding && merged !== undefined ? [...cs].filter((l) => !after.has(l)).length + [...after].filter((l) => !cs.has(l)).length : null,
      aMinusB: bAttributable ? [...as].filter((l) => !bs.has(l)).length : null,
      bMinusC: bAttributable ? [...bs].filter((l) => !cs.has(l)).length : null,
      aMinusC: [...as].filter((l) => !cs.has(l)).length,
      cMinusA: [...cs].filter((l) => !as.has(l)).length,
    }
  })
  // Неизвестная полнота не сопровождается числом: число здесь читалось бы как «покрыто столько-то».
  const covered = known ? coveredPercent(expected, cSet) : null
  const acceptance: StandReport['acceptance'] = blockers.length ? 'blocked' : 'pass'
  const aggregates: StandAggregates = {
    cutId: cut.cutId,
    aPairs: a.served.length,
    bRows: b.rowCount,
    cRows: c.labels.length,
    mergedRows: merged === undefined ? null : merged.rows,
    mergedBinding,
    bUnattributed,
    mismatch: merged === undefined || mergedBinding !== 'per-row' ? null : diff.mergeMismatch.length,
    expectedPairs: expected.length,
    lostBeforeReport: diff.aMinusB.length,
    lostInDelivery: diff.bMinusC.length,
    lostEndToEnd: diff.aMinusC.length,
    beyondA: diff.cBeyondA.length,
    receiptDuplicates: c.duplicatesIdentical,
    lateReceipts: c.late.length,
    emptyConfirmations: c.emptyConfirmed.length,
    perSource,
    aPathPairs: Object.fromEntries([...Object.keys(a.sourcePairs)].sort().map((src) => [src, (a.sourcePairs[src] ?? []).length])),
    coveredPercent: covered,
    verdict,
    acceptance,
    blockers: [...blockers],
  }

  return {
    cut,
    scope,
    known,
    unknownReasons,
    a,
    b,
    c,
    mirrorState: input.mirror === undefined ? null : mirrorState,
    mirrorDecisions,
    mirrorRead,
    merged,
    expected,
    diff,
    coveredPercent: covered,
    verdict,
    acceptance,
    blockers,
    aggregates,
  }
}
