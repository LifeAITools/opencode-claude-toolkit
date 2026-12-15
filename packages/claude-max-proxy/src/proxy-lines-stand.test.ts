/**
 * Автономный стенд сверки A/B/C на искусственных данных (15.12.2026).
 *
 * Договор: SynqTask bcfa4533/1c6c7fea, принят в bcfa4533/2149a0f9. Модель C по bcfa4533/336499d3 и работе
 * 4ed17629/6d5caabc: C — отдельная квитанция приёмника на КАЖДЫЙ отчёт до объединения, включая пустой;
 * ключ (cutId, sourceId, author, reportId), удостоверенный приёмником автор, время ИЗМЕРЕНИЯ отдельно от
 * времени ПРИЁМА, кратности submitted/accepted/dropped с причинами, строки до объединения и контроль после.
 *
 * Критерии: два входа одного автора проверяются по отдельности; снятие только пустой квитанции делает полноту
 * неизвестной; идентичный повтор не обновляет возраст и не множит строки, противоречивый блокирует; опоздавшая
 * квитанция закрытый срез не переписывает; явно пустой трафик при нулевом входе путь под нагрузкой не доказывает.
 *
 * Ни сети, ни файлов, ни часов, ни вызовов моделей: номера сессий выдуманы, время задано числами,
 * ключ сверки — искусственный. Всё, что видно в проверках, — метки HMAC, а не номера.
 */
import { describe, expect, test } from 'bun:test'
import type { HeldLine } from './proxy-lines-report.js'
import {
  aggregateStand, applyMirrorSnapshot, buildSnapshotProposal, countEntries, coveredPercent, formReport, pairLabel,
  readMirror, readReceipts, readRegistry, runStand,
  type EntryEvent, type MirrorEntry, type Receipt, type RegistryRow, type StandInput,
} from './proxy-lines-stand.js'

const CUT = { cutId: 'c1', t0: 1_000, t1: 4_000 }
const KEY = 'stand-key'
const label = (s: string, l: string) => pairLabel(CUT.cutId, s, l, KEY)
/** Свидетельства, согласованные до среза: допуск часов, предельный возраст отчёта, срок доставки. */
const EVIDENCE = { clockSkewSec: 5, maxReportAgeSec: 120, deliveryDeadlineSec: 60 }
const LIMITS = { clockSkewSec: 5, maxReportAgeSec: 120, deliveryDeadlineSec: 60 }

const ev = (o: Partial<EntryEvent> = {}): EntryEvent => ({
  attemptId: 'a1', at: 2_000, kind: 'request', outcome: 'served', sessionId: 's1', lineage: 'l1', source: 'node-a/entry-1', ...o,
})
const line = (s: string, l: string, lastReqAt = 2_000): HeldLine => ({ key: `${s}:${l}`, agentId: null, lastReqAt })
/** Журнал фронта по тем же попыткам, что видит вход: без него счёт не доказан. */
const journalOf = (events: EntryEvent[]) => events.map((e) => e.attemptId).filter(Boolean)

/** Квитанция приёмника на непустой отчёт: удостоверенный автор, три времени, кратности и строки до объединения. */
const receipt = (o: Partial<Receipt> = {}): Receipt => ({
  cutId: 'c1', sourceId: 'node-a/entry-1', reportId: 'r1', author: 'proxy', claimedAuthor: 'proxy',
  measuredAt: 3_900, publishedAt: 3_950, receivedAt: 3_990, readable: true, complete: true,
  submitted: 1, accepted: 1, dropped: 0, dropReasons: [], lines: [{ sessionId: 's1', lineage: 'l1' }], ...o,
})
/** Явная полная пустая квитанция: три нуля, пустой список, подтверждённая чтением доступность. */
const emptyReceipt = (o: Partial<Receipt> = {}): Receipt =>
  receipt({ reportId: 'r-empty', submitted: 0, accepted: 0, dropped: 0, dropReasons: [], lines: [], ...o })

/** Строка ПОСЛЕ объединения: с владельцем, решением и путём. */
const merged = (s: string, l: string, o: Partial<RegistryRow> = {}): RegistryRow => ({
  author: 'proxy', cutId: 'c1', sessionId: s, lineage: l, source: 'node-a/entry-1', owner: 'm-1', warm: 'on', ...o,
})

/** Согласованный стенд: одна линия, одна квитанция, контроль после объединения, остаток на T0. */
const stand = (o: Partial<StandInput> = {}) => runStand({
  cut: CUT, labelKey: KEY, ...EVIDENCE, frontJournalAttempts: ['a1'],
  events: [ev()], lines: [line('s1', 'l1')], heldSessions: new Set(['s1']), cacheTtlSec: 3_600,
  receipts: [receipt()], expectedSources: ['node-a/entry-1'], mirror: [], mergedRows: [merged('s1', 'l1')],
  reportSources: { 's1:l1': 'node-a/entry-1' },
  initialRemainder: [label('s1', 'l1')],
  ...o,
})

describe('метка пары — HMAC по [версия, cutId, sessionId, lineage]', () => {
  test('одна нормализация на обеих сторонах: пробелы вокруг полей метку не меняют', () => {
    expect(pairLabel(' c1 ', ' s1 ', ' l1 ', KEY)).toBe(label('s1', 'l1'))
  })

  test('метка короткая и непрозрачная: 16 знаков шестнадцатеричных, номеров внутри нет', () => {
    const m = label('s1', 'l1')
    expect(m).toMatch(/^[0-9a-f]{16}$/)
    expect(m).not.toContain('s1')
  })

  test('другой срез или другой ключ — другая метка; пустое поле — ошибка, а не пустая метка', () => {
    expect(pairLabel('c2', 's1', 'l1', KEY)).not.toBe(label('s1', 'l1'))
    expect(pairLabel('c1', 's1', 'l1', 'other-key')).not.toBe(label('s1', 'l1'))
    expect(() => pairLabel('c1', 's1', '   ', KEY)).toThrow()
  })
})

describe('A — независимый счёт на входе', () => {
  test('повтор одного хода — одно обращение к линии плюс число повторов, а не вторая линия', () => {
    const a = countEntries([ev({ at: 2_000 }), ev({ at: 3_000 })], CUT, label)
    expect(a.served).toEqual([label('s1', 'l1')])
    expect(a.realEntries).toBe(2)
    expect(a.occurrences[label('s1', 'l1')]).toBe(2)
  })

  test('пропуски идентификаторов считаются отдельно, а не пропадают молча', () => {
    const a = countEntries([
      ev({ sessionId: null }),
      ev({ lineage: '' }),
      ev({ source: null }),
      ev({ at: 5_000 }),
      ev({ at: Number.NaN }),
    ], CUT, label)
    // Вход без происхождения — всё ещё настоящий ход: происхождение считается отдельно, линию не снимает.
    expect(a.served).toEqual([label('s1', 'l1')])
    expect(a.realEntries).toBe(1)
    expect(a.missingSession).toBe(1)
    expect(a.missingLineage).toBe(1)
    expect(a.missingSource).toBe(1)
    expect(a.outsideWindow).toBe(1)
    expect(a.unknownClock).toBe(1)
  })

  test('технический прогрев, отказ до отправки и незавершённая попытка — отдельные числа', () => {
    const a = countEntries([
      ev({ attemptId: 'w1', kind: 'technical' }),
      ev({ attemptId: 'r1', outcome: 'refused-before-send', sessionId: 's2', lineage: 'l2' }),
      ev({ attemptId: 'u1', outcome: 'unfinished', sessionId: 's3', lineage: 'l3' }),
      ev({ attemptId: 'a1' }),
    ], CUT, label)
    expect(a.technicalEntries).toBe(1)
    expect(a.refusedBeforeSend).toBe(1)
    expect(a.unfinished).toBe(1)
    expect(a.realEntries).toBe(1)
    expect(a.served).toEqual([label('s1', 'l1')])
  })

  test('линия с одной лишь технической активностью названа отдельно: прогрев не выдаёт себя за ход', () => {
    const a = countEntries([ev({ kind: 'technical', sessionId: 's9', lineage: 'l9' })], CUT, label)
    expect(a.served).toEqual([])
    expect(a.technicalOnly).toEqual([label('s9', 'l9')])
  })

  test('одна линия разными путями — названа смешением, а не одной строкой', () => {
    const a = countEntries([ev({ at: 2_000, source: 'node-a/entry-1' }), ev({ at: 3_000, source: 'node-a/entry-2' })], CUT, label)
    expect(a.labelSources[label('s1', 'l1')]).toEqual(['node-a/entry-1', 'node-a/entry-2'])
    expect(a.pathMixed).toEqual([label('s1', 'l1')])
  })
})

describe('B — отчёт, каким его формирует отправитель', () => {
  test('фильтр держимых сессий и ключ без разделителя отброшены и сосчитаны, остальные — с метками', () => {
    const b = formReport(
      [line('s1', 'l1'), line('s2', 'l2'), { key: 'broken', agentId: null, lastReqAt: 2_000 }],
      { cutId: 'c1', heldSessions: new Set(['s1']), nowMs: CUT.t1, cacheTtlSec: 3_600, labelOf: label },
    )
    expect(b.rows).toHaveLength(1)
    expect(b.labels).toEqual([label('s1', 'l1')])
    expect(b.droppedUnheld).toBe(1)
    expect(b.droppedMalformed).toBe(1)
  })

  test('повтор строки в самом отчёте виден числом дублей', () => {
    const b = formReport([line('s1', 'l1'), line('s1', 'l1')],
      { cutId: 'c1', heldSessions: new Set(['s1']), nowMs: CUT.t1, cacheTtlSec: 3_600, labelOf: label })
    expect(b.rows).toHaveLength(2)
    expect(b.duplicates).toBe(1)
  })
})

describe('C — квитанции приёмника до объединения', () => {
  test('явная пустая квитанция подтверждает источник; имя в списке этого не делает', () => {
    const c = readReceipts(
      [receipt(), emptyReceipt({ sourceId: 'node-a/entry-2' })], CUT, label, LIMITS,
    )
    expect(c.confirmedSources).toEqual(['node-a/entry-1', 'node-a/entry-2'])
    expect(c.emptyConfirmed).toHaveLength(1)
    expect(c.labels).toEqual([label('s1', 'l1')])
    expect(c.findings).toEqual([])
  })

  test('кратности до объединения: отданные, принятые, отброшенные и причины — раздельно', () => {
    const c = readReceipts(
      [receipt({ submitted: 3, accepted: 2, dropped: 1, dropReasons: ['too-old'],
        lines: [{ sessionId: 's1', lineage: 'l1' }, { sessionId: 's2', lineage: 'l2' }, { sessionId: 's3', lineage: 'l3' }] })],
      CUT, label, LIMITS,
    )
    expect(c.rowsSubmitted).toBe(3)
    expect(c.rowsAccepted).toBe(2)
    expect(c.rowsDropped).toBe(1)
    expect(c.dropReasons).toEqual({ 'too-old': 1 })
    // Частично отбракованный отчёт в счёт не идёт: полнота неизвестна.
    expect(c.findings.map((f) => f.code)).toContain('rows-dropped')
    expect(c.labels).toEqual([])
  })

  test('идентичный повтор не обновляет возраст и не множит строки; противоречивый — блокирует', () => {
    // Первый приём опоздал за срок доставки, повтор свежий — но возраст берётся по ПЕРВОМУ приёму.
    const lateFirst = readReceipts([
      receipt({ receivedAt: 3_950 + 61_000 }),
      receipt({ receivedAt: 3_950 + 61_001 }),
    ], CUT, label, LIMITS)
    expect(lateFirst.duplicatesIdentical).toBe(1)
    expect(lateFirst.keys).toHaveLength(0)
    expect(lateFirst.findings.map((f) => f.code)).toContain('delivery-late')

    const same = readReceipts([receipt(), receipt({ receivedAt: 3_999 })], CUT, label, LIMITS)
    expect(same.duplicatesIdentical).toBe(1)
    expect(same.keys).toHaveLength(1)
    expect(same.labels).toEqual([label('s1', 'l1')])

    const conflicting = readReceipts(
      [receipt(), receipt({ lines: [{ sessionId: 's2', lineage: 'l2' }] })], CUT, label, LIMITS,
    )
    expect(conflicting.conflicts).toHaveLength(1)
    expect(conflicting.findings.map((f) => f.code)).toContain('receipt-conflict')
  })

  test('удостоверение автора, читаемость и полнота проверяются, а не берутся на слово', () => {
    expect(readReceipts([receipt({ claimedAuthor: 'other' })], CUT, label, LIMITS)
      .findings.map((f) => f.code)).toContain('author-unauthenticated')
    expect(readReceipts([receipt({ readable: false })], CUT, label, LIMITS)
      .findings.map((f) => f.code)).toContain('receipt-unreadable')
    expect(readReceipts([receipt({ complete: false })], CUT, label, LIMITS)
      .findings.map((f) => f.code)).toContain('report-incomplete')
  })

  test('времена — целые миллисекунды в порядке измерение → публикация → приём', () => {
    expect(readReceipts([receipt({ measuredAt: 3_900.5 })], CUT, label, LIMITS)
      .findings.map((f) => f.code)).toContain('receipt-time-invalid')
    expect(readReceipts([receipt({ publishedAt: 3_800 })], CUT, label, LIMITS)
      .findings.map((f) => f.code)).toContain('receipt-time-order')
  })

  test('возраст — по времени ИЗМЕРЕНИЯ, а не по времени приёма', () => {
    const c = readReceipts([receipt({ measuredAt: CUT.t1 - 121_000, receivedAt: 3_990 })], CUT, label, LIMITS)
    expect(c.findings.map((f) => f.code)).toContain('stale-report')
    // Измерение свежее, а приём опоздал за срок доставки — это другой довод, не «возраст».
    const lateDelivery = readReceipts([receipt({ publishedAt: 3_950, receivedAt: 3_950 + 61_000 })], CUT, label, LIMITS)
    expect(lateDelivery.findings.map((f) => f.code)).toContain('delivery-late')
  })

  test('два входа одного автора проверяются по отдельности, а не сливаются в одну квитанцию', () => {
    const c = readReceipts([
      receipt({ sourceId: 'node-a/entry-1', lines: [{ sessionId: 's1', lineage: 'l1' }] }),
      receipt({ sourceId: 'node-a/entry-2', lines: [{ sessionId: 's2', lineage: 'l2' }] }),
    ], CUT, label, LIMITS)
    expect(c.confirmedSources).toEqual(['node-a/entry-1', 'node-a/entry-2'])
    expect(c.authorMultiEntry).toEqual(['proxy'])
    expect(c.labels).toEqual([label('s1', 'l1'), label('s2', 'l2')])
  })

  test('пустой компонент ключа (в том числе пустой reportId) источник не подтверждает', () => {
    const noPath = readReceipts([receipt({ sourceId: '  ' })], CUT, label, LIMITS)
    expect(noPath.findings.map((f) => f.code)).toContain('receipt-key-invalid')
    expect(noPath.confirmedSources).toEqual([])
    const noReportId = readReceipts([receipt({ reportId: '' })], CUT, label, LIMITS)
    expect(noReportId.findings.map((f) => f.code)).toContain('receipt-key-invalid')
    expect(noReportId.confirmedSources).toEqual([])
    expect(noReportId.keys).toEqual([])
  })

  test('разные кортежи с разделителями не сливаются в один ключ', () => {
    const c = readReceipts([
      receipt({ sourceId: 'a|b', author: 'c', claimedAuthor: 'c', lines: [{ sessionId: 's1', lineage: 'l1' }] }),
      receipt({ sourceId: 'a', author: 'b|c', claimedAuthor: 'b|c', lines: [{ sessionId: 's2', lineage: 'l2' }] }),
    ], CUT, label, LIMITS)
    expect(c.keys).toHaveLength(2)
    expect(c.confirmedSources).toEqual(['a', 'a|b'])
    expect(c.labels).toEqual([label('s1', 'l1'), label('s2', 'l2')])
  })
})

describe('сверка — опоздавшие квитанции закрытый срез не меняют', () => {
  // Пример проверяющего: t1=1500, cutClosedAt=2000, срок доставки 3 с.
  const CUT2 = { cutId: 'c1', t0: 1_000, t1: 1_500 }
  const LIMITS2 = { clockSkewSec: 5, maxReportAgeSec: 120, deliveryDeadlineSec: 3, cutClosedAt: 2_000 }
  const empty = (o: Partial<Receipt> = {}): Receipt => receipt({
    reportId: 'r-empty', submitted: 0, accepted: 0, dropped: 0, dropReasons: [], lines: [],
    measuredAt: 1_000, publishedAt: 1_001, receivedAt: 1_002, ...o,
  })

  test('опоздавший противоречивый повтор того же ключа не снимает подтверждение и не даёт конфликт', () => {
    const closed = readReceipts([empty()], CUT2, label, LIMITS2)
    expect(closed.confirmedSources).toEqual(['node-a/entry-1'])
    expect(closed.conflicts).toEqual([])
    const withLateConflict = readReceipts([empty(), empty({ receivedAt: 3_000, measuredAt: 1_000,
      lines: [{ sessionId: 's9', lineage: 'l9' }], submitted: 1, accepted: 1 })], CUT2, label, LIMITS2)
    expect(withLateConflict.confirmedSources).toEqual(['node-a/entry-1'])
    expect(withLateConflict.conflicts).toEqual([])
    expect(withLateConflict.findings).toEqual([])
    expect(withLateConflict.late).toHaveLength(1)
  })

  test('опоздавшая квитанция с другим reportId и нарушением срока доставки — только учёт опозданий', () => {
    const c = readReceipts([empty(), empty({ reportId: 'r-late', receivedAt: 9_000 })], CUT2, label, LIMITS2)
    expect(c.late).toHaveLength(1)
    expect(c.findings).toEqual([])
    expect(c.confirmedSources).toEqual(['node-a/entry-1'])
    expect(c.rowsAccepted).toBe(0)
  })

  test('до закрытия противоречивый повтор по-прежнему блокирует', () => {
    const c = readReceipts([empty(), empty({ receivedAt: 1_500, lines: [{ sessionId: 's9', lineage: 'l9' }],
      submitted: 1, accepted: 1 })], CUT2, label, LIMITS2)
    expect(c.conflicts).toHaveLength(1)
    expect(c.findings.map((f) => f.code)).toContain('receipt-conflict')
  })
})

describe('сверка — потеря до отправки видна, когда B и квитанции совпадают', () => {
  test('линия отброшена фильтром держимых сессий: A−B=1 при B−C=0, вердикт «потеря до отчёта»', () => {
    const events = [ev({ attemptId: 'a1' }), ev({ attemptId: 'a2', sessionId: 's2', lineage: 'l2' })]
    const s = stand({
      events, frontJournalAttempts: journalOf(events),
      lines: [line('s1', 'l1'), line('s2', 'l2')], heldSessions: new Set(['s1']),
      receipts: [receipt()], mergedRows: [merged('s1', 'l1')],
    })
    expect(s.a.served).toEqual([label('s1', 'l1'), label('s2', 'l2')])
    expect(s.b.labels).toEqual(s.c.labels)
    expect(s.diff.aMinusB).toEqual([label('s2', 'l2')])
    expect(s.diff.bMinusC).toEqual([])
    expect(s.verdict).toBe('gap-before-report')
    expect(s.acceptance).toBe('blocked')
    expect(s.blockers).toContain('gap-before-report')
    expect(s.coveredPercent).toBe(50)
  })

  test('потеря после отправки: A−B=0 и B−C=1 — другой вердикт при той же цифре', () => {
    const events = [ev({ attemptId: 'a1' }), ev({ attemptId: 'a2', sessionId: 's2', lineage: 'l2' })]
    const s = stand({
      events, frontJournalAttempts: journalOf(events),
      lines: [line('s1', 'l1'), line('s2', 'l2')], heldSessions: new Set(['s1', 's2']),
      receipts: [receipt()], mergedRows: [merged('s1', 'l1')],
    })
    expect(s.diff.aMinusB).toEqual([])
    expect(s.diff.bMinusC).toEqual([label('s2', 'l2')])
    expect(s.verdict).toBe('gap-in-delivery')
    expect(s.coveredPercent).toBe(50)
  })
})

describe('сверка — обязательные свидетельства: без них приёмки нет', () => {
  test('не назван предельный возраст отчёта — полнота не доказана, числа покрытия нет', () => {
    const s = stand({ maxReportAgeSec: undefined })
    expect(s.known).toBe(false)
    expect(s.unknownReasons).toContain('report-age-not-agreed')
    expect(s.verdict).toBe('unknown')
    expect(s.coveredPercent).toBeNull()
    expect(s.acceptance).toBe('blocked')
  })

  test('не назван срок доставки — не с чем сверять опоздание', () => {
    const s = stand({ deliveryDeadlineSec: undefined })
    expect(s.unknownReasons).toContain('delivery-deadline-not-agreed')
    expect(s.coveredPercent).toBeNull()
  })

  test('не назван журнал фронта — счёт входов не доказан, даже если пары на месте', () => {
    const s = stand({ frontJournalAttempts: undefined })
    expect(s.unknownReasons).toContain('attempts-unverified')
    expect(s.diff.aMinusC).toEqual([])
    expect(s.acceptance).toBe('blocked')
    expect(s.coveredPercent).toBeNull()
  })

  test('обслуженное обращение без номера сессии рядом с учтённой парой — пропуск идентичности', () => {
    const events = [ev({ attemptId: 'a1' }), ev({ attemptId: 'a2', sessionId: null })]
    const s = stand({ events, frontJournalAttempts: journalOf(events), mergedRows: [merged('s1', 'l1')] })
    expect(s.a.missingSession).toBe(1)
    expect(s.unknownReasons).toContain('identity-gap')
    expect(s.verdict).toBe('unknown')
    expect(s.coveredPercent).toBeNull()
  })

  test('обращение без линии и вход без происхождения — такие же пропуски, не «нет поля»', () => {
    const noLineage = stand({ events: [ev({ lineage: '' })], frontJournalAttempts: ['a1'] })
    expect(noLineage.unknownReasons).toContain('identity-gap')
    const noSource = stand({ events: [ev({ source: null })], frontJournalAttempts: ['a1'] })
    expect(noSource.unknownReasons).toContain('provenance-gap')
    const receiptNoSource = stand({ receipts: [receipt({ sourceId: '' })] })
    expect(receiptNoSource.unknownReasons).toContain('receipt-key-invalid')
  })
})

describe('сверка — неизвестное и границы согласованных чисел', () => {
  test('чужой срез в квитанции — unknown и без числа покрытия', () => {
    const s = stand({ receipts: [receipt({ cutId: 'c2' })] })
    expect(s.unknownReasons).toContain('cut-mismatch')
    expect(s.known).toBe(false)
    expect(s.coveredPercent).toBeNull()
    expect(s.acceptance).toBe('blocked')
  })

  test('негодные границы времени — срез не существует, а не «пусто»', () => {
    expect(stand({ cut: { cutId: 'c1', t0: 5_000, t1: 4_000 } }).unknownReasons).toContain('cut-bounds')
    expect(stand({ cut: { cutId: 'c1', t0: 4_000, t1: 4_000 } }).unknownReasons).toContain('cut-bounds')
  })

  test('допуск часов NaN, Infinity и минус — негодное свидетельство, а не огромный допуск', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      const s = stand({ clockSkewSec: bad })
      expect(s.unknownReasons).toContain('clock-invalid')
      expect(s.verdict).toBe('unknown')
      expect(s.coveredPercent).toBeNull()
    }
  })

  test('предельный возраст и срок доставки: NaN, Infinity и минус — негодные свидетельства', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(stand({ maxReportAgeSec: bad }).unknownReasons).toContain('report-age-invalid')
      expect(stand({ deliveryDeadlineSec: bad }).unknownReasons).toContain('delivery-deadline-invalid')
    }
  })

  test('ровно в пределе возраста — свежо; на миллисекунду больше — просрочка', () => {
    const atLimit = stand({
      maxReportAgeSec: 1, receipts: [receipt({ measuredAt: 3_000, publishedAt: 3_000, receivedAt: 3_000 })],
    })
    expect(atLimit.unknownReasons).toEqual([])
    expect(atLimit.acceptance).toBe('pass')
    const overByOneMs = stand({
      maxReportAgeSec: 1, receipts: [receipt({ measuredAt: 2_999, publishedAt: 3_000, receivedAt: 3_000 })],
    })
    expect(overByOneMs.unknownReasons).toContain('stale-report')
    expect(overByOneMs.acceptance).toBe('blocked')
  })

  test('измерение из будущего: дальше допуска часов — недостоверно; ровно на допуске — годится', () => {
    const beyond = stand({ clockSkewSec: 5, receipts: [receipt({ measuredAt: 9_001, publishedAt: 9_001, receivedAt: 9_001 })] })
    expect(beyond.unknownReasons).toContain('report-time-future')
    expect(beyond.coveredPercent).toBeNull()
    const atTolerance = stand({ clockSkewSec: 5, receipts: [receipt({ measuredAt: 9_000, publishedAt: 9_000, receivedAt: 9_000 })] })
    expect(atTolerance.unknownReasons).toEqual([])
    expect(atTolerance.acceptance).toBe('pass')
    // Случай проверяющего: отчёт 99999999 при t1=4000 и допуске 1 с.
    const validatorCase = stand({ clockSkewSec: 1, maxReportAgeSec: 1,
      receipts: [receipt({ measuredAt: 99_999_999, publishedAt: 99_999_999, receivedAt: 99_999_999 })] })
    expect(validatorCase.unknownReasons).toContain('report-time-future')
    expect(validatorCase.coveredPercent).toBeNull()
  })
})

describe('сверка — пустой трафик, тишина и техническая подмена', () => {
  test('явно пустой срез при подтверждённых источниках: это пусто, но не доказательство пути под нагрузкой', () => {
    const s = stand({
      events: [], lines: [], heldSessions: new Set(), receipts: [emptyReceipt(), emptyReceipt({ sourceId: 'node-a/entry-2' })],
      expectedSources: ['node-a/entry-1', 'node-a/entry-2'], mergedRows: [], initialRemainder: undefined,
      frontJournalAttempts: [],
    })
    expect(s.verdict).toBe('empty-confirmed')
    expect(s.known).toBe(true)
    expect(s.coveredPercent).toBeNull()
    expect(s.blockers).toContain('empty-slice-proves-nothing')
  })

  test('снять ТОЛЬКО пустую квитанцию — и полнота становится неизвестной', () => {
    const twoSources = stand({
      receipts: [receipt(), emptyReceipt({ sourceId: 'node-a/entry-2' })],
      expectedSources: ['node-a/entry-1', 'node-a/entry-2'],
    })
    expect(twoSources.acceptance).toBe('pass')
    const withoutEmpty = stand({
      receipts: [receipt()],
      expectedSources: ['node-a/entry-1', 'node-a/entry-2'],
    })
    expect(withoutEmpty.unknownReasons).toContain('source-unconfirmed')
    expect(withoutEmpty.verdict).toBe('unknown')
    expect(withoutEmpty.coveredPercent).toBeNull()
    expect(withoutEmpty.acceptance).toBe('blocked')
  })

  test('тишина не списывает жизнь: линия из остатка на T0 остаётся ожидаемой без трафика в окне', () => {
    const rem = [label('s9', 'l9')]
    const base = {
      events: [] as EntryEvent[], lines: [line('s9', 'l9', CUT.t0 - 500)], heldSessions: new Set(['s9']),
      receipts: [receipt({ lines: [{ sessionId: 's9', lineage: 'l9' }] })], mergedRows: [merged('s9', 'l9')],
      reportSources: { 's9:l9': 'node-a/entry-1' },
      frontJournalAttempts: [] as string[], confirmedEnded: [] as string[],
    }
    const withRemainder = stand({ ...base, initialRemainder: rem })
    expect(withRemainder.expected).toEqual(rem)
    expect(withRemainder.verdict).toBe('complete')
    expect(withRemainder.acceptance).toBe('pass')
    expect(withRemainder.coveredPercent).toBe(100)

    const without = stand({ ...base, initialRemainder: undefined })
    expect(without.scope).toBe('observed-traffic')
    expect(without.verdict).toBe('insufficient-scope')
    expect(without.blockers).toContain('no-initial-remainder')

    const ended = stand({ ...base, initialRemainder: rem, confirmedEnded: rem })
    expect(ended.expected).toEqual([])
  })

  test('технический прогрев не подменяет настоящую линию: подмена названа и блокирует приёмку', () => {
    const s = stand({
      events: [ev({ kind: 'technical', sessionId: 's9', lineage: 'l9' })], frontJournalAttempts: ['a1'],
      lines: [line('s9', 'l9')], heldSessions: new Set(['s9']),
      receipts: [receipt({ lines: [{ sessionId: 's9', lineage: 'l9' }] })], mergedRows: [merged('s9', 'l9')],
      initialRemainder: undefined,
    })
    expect(s.a.served).toEqual([])
    expect(s.a.technicalOnly).toEqual([label('s9', 'l9')])
    expect(s.diff.technicalOnlyInReport).toEqual([label('s9', 'l9')])
    expect(s.blockers).toContain('technical-substitution')
  })

  test('линия из остатка с одним прогревом — не подмена: её видно по остатку, а не по прогреву', () => {
    const s = stand({
      events: [ev({ kind: 'technical', sessionId: 's9', lineage: 'l9' })], frontJournalAttempts: ['a1'],
      lines: [line('s9', 'l9', CUT.t0 - 500)], heldSessions: new Set(['s9']),
      reportSources: { 's9:l9': 'node-a/entry-1' },
      receipts: [receipt({ lines: [{ sessionId: 's9', lineage: 'l9' }] })], mergedRows: [merged('s9', 'l9')],
      initialRemainder: [label('s9', 'l9')],
    })
    expect(s.diff.technicalOnlyInReport).toEqual([])
    expect(s.verdict).toBe('complete')
    expect(s.acceptance).toBe('pass')
  })

  test('строки квитанций, которых вход не видал, названы «вне счёта A», а не пропуском', () => {
    const s = stand({
      lines: [line('s1', 'l1'), line('s7', 'l7', CUT.t0 - 900)], heldSessions: new Set(['s1', 's7']),
      receipts: [receipt(), receipt({ reportId: 'r7', lines: [{ sessionId: 's7', lineage: 'l7' }] })],
      mergedRows: [merged('s1', 'l1'), merged('s7', 'l7')],
      initialRemainder: undefined,
    })
    expect(s.diff.aMinusC).toEqual([])
    expect(s.diff.cBeyondA).toEqual([label('s7', 'l7')])
    expect(s.verdict).toBe('complete')
  })
})

describe('сверка — закрытый срез не переписывается опоздавшей квитанцией', () => {
  test('опоздавшая квитанция названа отдельно и числа закрытого среза не меняет', () => {
    const closedAt = 3_995
    const before = stand({ cutClosedAt: closedAt })
    expect(before.verdict).toBe('complete')
    expect(before.acceptance).toBe('pass')
    expect(before.coveredPercent).toBe(100)
    expect(before.c.late).toEqual([])

    const after = stand({
      cutClosedAt: closedAt,
      receipts: [receipt(), receipt({ reportId: 'r-late', receivedAt: 4_010, lines: [{ sessionId: 's2', lineage: 'l2' }] })],
    })
    expect(after.c.late).toHaveLength(1)
    expect(after.c.labels).toEqual([label('s1', 'l1')])       // опоздавшая строка в счёт не пошла
    expect(after.verdict).toBe(before.verdict)
    expect(after.coveredPercent).toBe(before.coveredPercent)
    expect(after.acceptance).toBe(before.acceptance)
  })

  test('опоздавшая квитанция не закрывает дыру доставки: пропуск остаётся пропуском', () => {
    const events = [ev({ attemptId: 'a1' }), ev({ attemptId: 'a2', sessionId: 's2', lineage: 'l2' })]
    const base = {
      events, frontJournalAttempts: journalOf(events),
      lines: [line('s1', 'l1'), line('s2', 'l2')], heldSessions: new Set(['s1', 's2']),
      mergedRows: [merged('s1', 'l1')], cutClosedAt: 3_995,
    }
    const fresh = stand({ ...base, receipts: [receipt()] })
    expect(fresh.diff.bMinusC).toEqual([label('s2', 'l2')])
    expect(fresh.verdict).toBe('gap-in-delivery')
    const late = stand({ ...base, receipts: [receipt(), receipt({ reportId: 'r-late', receivedAt: 4_010, lines: [{ sessionId: 's2', lineage: 'l2' }] })] })
    expect(late.diff.bMinusC).toEqual(fresh.diff.bMinusC)
    expect(late.verdict).toBe(fresh.verdict)
    expect(late.coveredPercent).toBe(fresh.coveredPercent)
  })
})

describe('сверка — повторы и конфликты квитанций', () => {
  test('идентичный повтор квитанции — не потеря и не вторая строка', () => {
    const s = stand({ receipts: [receipt(), receipt({ receivedAt: 3_999 })] })
    expect(s.c.duplicatesIdentical).toBe(1)
    expect(s.diff.aMinusC).toEqual([])
    expect(s.verdict).toBe('complete')
    expect(s.acceptance).toBe('pass')
  })

  test('противоречивый повтор — приёмка заблокирована, числа покрытия нет', () => {
    const s = stand({ receipts: [receipt(), receipt({ lines: [{ sessionId: 's2', lineage: 'l2' }] })] })
    expect(s.diff.receiptConflicts).toHaveLength(1)
    expect(s.unknownReasons).toContain('receipt-conflict')
    expect(s.verdict).toBe('unknown')
    expect(s.coveredPercent).toBeNull()
    expect(s.acceptance).toBe('blocked')
  })
})

describe('сверка — контроль после объединения по фактическому чтению зеркала', () => {
  test('зеркала не было в проверке — приёмки нет, даже когда квитанции совпали', () => {
    const s = stand({ mirror: undefined })
    expect(s.verdict).toBe('complete')
    expect(s.acceptance).toBe('blocked')
    expect(s.blockers).toContain('mirror-absent')
    expect(s.mirrorState).toBeNull()
  })

  test('прежний снимок не заменён более старой точкой измерения — чтение не выдаёт его за свежий', () => {
    const old = { author: 'proxy', cutId: 'c1', cutT1: CUT.t1, labels: [label('s2', 'l2')],
      measuredAt: 3_999, receivedAt: 3_000, sources: ['node-a/entry-1'] }
    const s = stand({ mirror: [old] })
    expect(s.mirrorRead['proxy']).toEqual([label('s2', 'l2')])          // зеркало хранит прежнее
    expect(s.mirrorState?.[0]?.measuredAt).toBe(3_999)                  // и его возраст не обновился
    expect(s.diff.mergeMismatch).toEqual([label('s1', 'l1'), label('s2', 'l2')])
    expect(s.verdict).toBe('unexplained')
    expect(s.blockers).toContain('merge-mismatch')
    expect(s.blockers).toContain('merge-refused')
  })

  test('дубль строки после объединения, строка без владельца, без решения и без пути', () => {
    expect(stand({ mergedRows: [merged('s1', 'l1'), merged('s1', 'l1')] }).blockers).toContain('merge-duplicates')
    expect(stand({ mergedRows: [merged('s1', 'l1', { owner: null })] }).blockers).toContain('owner-or-decision-missing')
    expect(stand({ mergedRows: [merged('s1', 'l1', { warm: null })] }).blockers).toContain('owner-or-decision-missing')
    expect(stand({ mergedRows: [merged('s1', 'l1', { source: null })] }).blockers).toContain('merge-provenance-gap')
  })

  test('конфликт владельца у двух авторов — не выбираем строку, приёмка заблокирована', () => {
    const s = stand({
      receipts: [receipt(), receipt({ author: 'other', claimedAuthor: 'other' })],
      mergedRows: [merged('s1', 'l1'), merged('s1', 'l1', { author: 'other', owner: 'm-2' })],
    })
    expect(s.diff.mergedConflicts).toEqual([label('s1', 'l1')])
    expect(s.diff.authorIntersections).toEqual([label('s1', 'l1')])
    expect(s.verdict).toBe('unexplained')
    expect(s.blockers).toContain('owner-or-flag-conflict')
  })
})

describe('сверка — один полный снимок на удостоверенного автора', () => {
  const snap = (author: string, labels: string[], o: Partial<MirrorEntry> = {}): MirrorEntry => ({
    author, cutId: 'c1', cutT1: CUT.t1, labels, measuredAt: 3_900, receivedAt: 3_990, sources: ['node-a/entry-1'], ...o,
  })

  test('оба порядка замены дают одинаковое фактическое чтение и одинаковое время снимка', () => {
    const a = snap('proxy', [label('s1', 'l1')], { measuredAt: 1_000, receivedAt: 1_003 })
    const b = snap('second', [label('s2', 'l2')], { sources: ['node-a/entry-2'], measuredAt: 1_000, receivedAt: 1_004 })
    const first = applyMirrorSnapshot(applyMirrorSnapshot([], a).state, b).state
    const second = applyMirrorSnapshot(applyMirrorSnapshot([], b).state, a).state
    expect(readMirror(first)).toEqual(readMirror(second))
    expect(readMirror(first)).toEqual({ proxy: [label('s1', 'l1')], second: [label('s2', 'l2')] })
    const times = (s: MirrorEntry[]) => [...s].sort((x, y) => (x.author < y.author ? -1 : 1)).map((e) => [e.author, e.measuredAt, e.receivedAt])
    expect(times(first)).toEqual(times(second))
  })

  test('повтор и опоздавшая копия не меняют ни одного поля предложения — оба времени тоже', () => {
    const CUT2 = { cutId: 'c1', t0: 1_000, t1: 1_500 }
    const LIM2 = { clockSkewSec: 5, maxReportAgeSec: 120, deliveryDeadlineSec: 3, cutClosedAt: 2_000 }
    const empty = receipt({ reportId: 'r-e', sourceId: 'node-a/entry-1', measuredAt: 1_000, publishedAt: 1_001,
      receivedAt: 1_002, submitted: 0, accepted: 0, dropped: 0, dropReasons: [], lines: [] })
    const nonEmpty = receipt({ reportId: 'r-n', sourceId: 'node-a/entry-2', measuredAt: 1_000, publishedAt: 1_001, receivedAt: 1_003 })
    const sources = ['node-a/entry-1', 'node-a/entry-2']
    const first = buildSnapshotProposal({ cut: CUT2, author: 'proxy', receipts: [empty, nonEmpty], expectedSources: sources }, label, LIM2)
    expect(first.proposal?.measuredAt).toBe(1_000)
    expect(first.proposal?.receivedAt).toBe(1_003)

    const withRepeat = buildSnapshotProposal({
      cut: CUT2, author: 'proxy', receipts: [empty, nonEmpty, { ...empty, receivedAt: 1_900 }], expectedSources: sources,
    }, label, LIM2)
    expect(withRepeat.proposal).toEqual(first.proposal)

    const withLate = buildSnapshotProposal({
      cut: CUT2, author: 'proxy', receipts: [empty, nonEmpty, { ...empty, receivedAt: 9_000 }], expectedSources: sources,
    }, label, LIM2)
    expect(withLate.proposal).toEqual(first.proposal)

    // Поздний конфликт того же ключа тоже не трогает собранный снимок.
    const withLateConflict = buildSnapshotProposal({
      cut: CUT2, author: 'proxy',
      receipts: [empty, nonEmpty, { ...empty, receivedAt: 9_000, submitted: 1, accepted: 1, lines: [{ sessionId: 's9', lineage: 'l9' }] }],
      expectedSources: sources,
    }, label, LIM2)
    expect(withLateConflict.proposal).toEqual(first.proposal)
  })

  test('пустая замена очищает только своего автора, чужой снимок остаётся', () => {
    const before = [snap('proxy', [label('s1', 'l1')]), snap('second', [label('s2', 'l2')], { sources: ['node-a/entry-2'] })]
    const res = applyMirrorSnapshot(before, snap('proxy', [], { measuredAt: 3_901, receivedAt: 3_995 }))
    expect(res.applied).toBe(true)
    expect(readMirror(res.state)).toEqual({ proxy: [], second: [label('s2', 'l2')] })
  })

  test('идентичный повтор не двигает возраст и не меняет снимок', () => {
    const before = [snap('proxy', [label('s1', 'l1')])]
    const res = applyMirrorSnapshot(before, snap('proxy', [label('s1', 'l1')]))
    expect(res.applied).toBe(false)
    expect(res.reason).toBe('repeat')
    expect(res.state[0].receivedAt).toBe(3_990)
  })

  test('запоздалый предыдущий срез после нового не заменяет новый', () => {
    const before = [snap('proxy', [label('s1', 'l1')], { cutT1: 5_000 })]
    const res = applyMirrorSnapshot(before, snap('proxy', [label('s2', 'l2')], { cutT1: 4_000 }))
    expect(res.applied).toBe(false)
    expect(res.reason).toBe('older-cut')
    expect(readMirror(res.state)).toEqual({ proxy: [label('s1', 'l1')] })
  })

  test('противоречивые входы одного автора не дают частичной замены', () => {
    const refused = buildSnapshotProposal({
      cut: CUT, author: 'proxy', expectedSources: ['node-a/entry-1'],
      receipts: [receipt(), receipt({ lines: [{ sessionId: 's2', lineage: 'l2' }] })],
    }, label, LIMITS)
    expect(refused.proposal).toBeNull()
    expect(refused.refused).toBe('conflict')
  })

  test('все входы автора явно пусты — пустая замена разрешена, покрытие под нагрузкой не доказано', () => {
    const s = stand({
      lines: [line('s1', 'l1')], heldSessions: new Set(['s1']),
      receipts: [emptyReceipt()],
      mirror: [snap('proxy', [label('s9', 'l9')], { measuredAt: 3_800, receivedAt: 3_850 })],
    })
    expect(s.mirrorRead['proxy']).toEqual([])
    expect(s.verdict).toBe('gap-in-delivery')
    expect(s.acceptance).toBe('blocked')
  })

  test('нет даже пустой квитанции автора — прежний снимок остаётся, полнота неизвестна', () => {
    const s = stand({
      expectedSources: ['node-a/entry-1', 'node-a/entry-2'],
      receipts: [receipt()],
      mirror: [snap('proxy', [label('s1', 'l1')])],
    })
    expect(s.unknownReasons).toContain('source-unconfirmed')
    expect(s.mirrorRead['proxy']).toEqual([label('s1', 'l1')])
    expect(s.acceptance).toBe('blocked')
  })
})

describe('сверка — пути', () => {
  test('одна линия пришла двумя путями — приёмки нет, хотя пара на месте', () => {
    const events = [ev({ attemptId: 'a1', source: 'node-a/entry-1' }), ev({ attemptId: 'a2', source: 'node-a/entry-2', at: 3_000 })]
    const s = stand({
      events, frontJournalAttempts: journalOf(events),
      receipts: [receipt(), emptyReceipt({ sourceId: 'node-a/entry-2' })],
      expectedSources: ['node-a/entry-1', 'node-a/entry-2'],
      mergedRows: [merged('s1', 'l1')],
    })
    expect(s.diff.pathMixed).toEqual([label('s1', 'l1')])
    expect(s.verdict).toBe('complete')
    expect(s.acceptance).toBe('blocked')
    expect(s.blockers).toContain('path-mixed')
  })

  test('два входа одного автора — обе квитанции в счёте, входы проверены по отдельности', () => {
    const events = [ev({ attemptId: 'a1' }), ev({ attemptId: 'a2', sessionId: 's2', lineage: 'l2', source: 'node-a/entry-2' })]
    const s = stand({
      events, frontJournalAttempts: journalOf(events),
      lines: [line('s1', 'l1'), line('s2', 'l2')], heldSessions: new Set(['s1', 's2']),
      reportSources: { 's1:l1': 'node-a/entry-1', 's2:l2': 'node-a/entry-2' },
      receipts: [receipt({ sourceId: 'node-a/entry-1' }), receipt({ sourceId: 'node-a/entry-2', reportId: 'r2', lines: [{ sessionId: 's2', lineage: 'l2' }] })],
      expectedSources: ['node-a/entry-1', 'node-a/entry-2'],
      mergedRows: [merged('s1', 'l1'), merged('s2', 'l2', { source: 'node-a/entry-2' })],
    })
    expect(s.c.sources).toEqual(['node-a/entry-1', 'node-a/entry-2'])
    expect(s.diff.authorMultiEntry).toEqual(['proxy'])
    expect(s.c.labels).toEqual([label('s1', 'l1'), label('s2', 'l2')])
    expect(s.verdict).toBe('complete')
    expect(s.acceptance).toBe('pass')
    expect(s.coveredPercent).toBe(100)
  })
})

describe('сверка — агрегаты и источники', () => {
  test('агрегаты содержат только кратности: метк и номеров в них нет', () => {
    const s = stand()
    const agg = aggregateStand(s)
    expect(JSON.stringify(agg)).not.toContain(label('s1', 'l1'))
    expect(agg.aPairs).toBe(1)
    expect(agg.bRows).toBe(1)
    expect(agg.cRows).toBe(1)
    expect(agg.mergedRows).toBe(1)
    expect(agg.coveredPercent).toBe(100)
    expect(agg.verdict).toBe('complete')
    expect(agg.acceptance).toBe('pass')
  })

  test('потеря до отправки при совпадающих B и C видна в агрегатах', () => {
    const events = [ev({ attemptId: 'a1' }), ev({ attemptId: 'a2', sessionId: 's2', lineage: 'l2' })]
    const s = stand({
      events, frontJournalAttempts: journalOf(events),
      lines: [line('s1', 'l1'), line('s2', 'l2')], heldSessions: new Set(['s1']),
    })
    expect(s.aggregates.aPairs).toBe(2)
    expect(s.aggregates.bRows).toBe(1)
    expect(s.aggregates.cRows).toBe(1)
    expect(s.aggregates.lostBeforeReport).toBe(1)
    expect(s.aggregates.lostEndToEnd).toBe(1)
    expect(s.aggregates.lostInDelivery).toBe(0)
    expect(s.verdict).toBe('gap-before-report')
  })

  test('подмена источника не скрывается равенством общих сумм', () => {
    const s = stand({
      receipts: [receipt(), emptyReceipt({ sourceId: 'node-a/entry-2' })],
      expectedSources: ['node-a/entry-1', 'node-a/entry-2'],
      // строка пришла с одного пути, а хранится под другим: всего одна и там, и там
      mergedRows: [merged('s1', 'l1', { source: 'node-a/entry-2' })],
    })
    expect(s.aggregates.cRows).toBe(1)
    expect(s.aggregates.mergedRows).toBe(1)
    const per = Object.fromEntries(s.aggregates.perSource.map((x) => [x.source, x]))
    expect(per['node-a/entry-1']?.mismatch).toBe(1)
    expect(per['node-a/entry-2']?.mismatch).toBe(1)
    expect(s.diff.sourceMismatch).toEqual([label('s1', 'l1')])
    expect(s.verdict).toBe('complete')
    expect(s.blockers).toContain('source-mismatch')
    expect(s.acceptance).toBe('blocked')
  })

  test('неизвестный путь — источник не назван до среза, сверять не с чем', () => {
    const s = stand({
      receipts: [receipt(), receipt({ sourceId: 'node-z', reportId: 'r-z' })],
      mergedRows: [merged('s1', 'l1')],
    })
    expect(s.unknownReasons).toContain('source-unexpected')
    expect(s.verdict).toBe('unknown')
    expect(s.coveredPercent).toBeNull()
  })

  test('неподтверждённое чтение после объединения — не ноль, а неизвестно', () => {
    const s = stand({ mergedRows: undefined })
    expect(s.verdict).toBe('complete')
    expect(s.acceptance).toBe('blocked')
    expect(s.blockers).toContain('read-unconfirmed')
    expect(s.aggregates.mergedRows).toBeNull()
    expect(s.aggregates.mismatch).toBeNull()
    expect(s.aggregates.mergedBinding).toBe('unknown')
    const per = Object.fromEntries(s.aggregates.perSource.map((x) => [x.source, x]))
    expect(per['node-a/entry-1']?.mergedRows).toBeNull()
    expect(per['node-a/entry-1']?.mismatch).toBeNull()
  })

  test('чтение без пути строки: разбивка после объединения неизвестна, приёмка blocked', () => {
    const s = stand({ mergedRows: [merged('s1', 'l1', { source: null })] })
    expect(s.aggregates.mergedRows).toBe(1)          // общее число строк чтением подтверждено
    expect(s.aggregates.mergedBinding).toBe('unknown')
    expect(s.aggregates.mismatch).toBeNull()
    expect(s.blockers).toContain('source-binding-unknown')
    const per = Object.fromEntries(s.aggregates.perSource.map((x) => [x.source, x]))
    expect(per['node-a/entry-1']?.mergedRows).toBeNull()
    expect(per['node-a/entry-1']?.mismatch).toBeNull()
    expect(s.acceptance).toBe('blocked')
  })

  test('разности по каждому входу, а не только суммой', () => {
    const events = [ev({ attemptId: 'a1' }), ev({ attemptId: 'a2', sessionId: 's2', lineage: 'l2' })]
    const s = stand({
      events, frontJournalAttempts: journalOf(events),
      lines: [line('s1', 'l1'), line('s2', 'l2')], heldSessions: new Set(['s1']),
    })
    const per = Object.fromEntries(s.aggregates.perSource.map((x) => [x.source, x]))
    expect(per['node-a/entry-1']).toMatchObject({ aPairs: 2, bRows: 1, cRows: 1, aMinusB: 1, bMinusC: 0, aMinusC: 1, cMinusA: 0 })
    expect(s.aggregates.lostBeforeReport).toBe(1)
    expect(s.verdict).toBe('gap-before-report')
  })

  test('перестановка при равных суммах видна только по входам', () => {
    const events = [ev({ attemptId: 'a1' }), ev({ attemptId: 'a2', sessionId: 's2', lineage: 'l2', source: 'node-a/entry-2' })]
    const s = stand({
      events, frontJournalAttempts: journalOf(events),
      lines: [line('s1', 'l1'), line('s2', 'l2')], heldSessions: new Set(['s1', 's2']),
      // квитанции и чтение перепутали пути: суммы те же, входы разные
      receipts: [receipt({ sourceId: 'node-a/entry-2' }), emptyReceipt({ sourceId: 'node-a/entry-1' })],
      expectedSources: ['node-a/entry-1', 'node-a/entry-2'],
      mergedRows: [merged('s1', 'l1', { source: 'node-a/entry-2' })],
    })
    const per = Object.fromEntries(s.aggregates.perSource.map((x) => [x.source, x]))
    expect(s.aggregates.cRows).toBe(1)
    expect(s.aggregates.mergedRows).toBe(1)
    expect(per['node-a/entry-2']?.cMinusA).toBe(1)     // строка s1 пришла не с того входа, где её видели
    expect(per['node-a/entry-1']?.aMinusC).toBe(1)
    expect(s.aggregates.mergedRows).toBe(1)
    expect(s.blockers).toContain('source-mismatch')
    expect(s.acceptance).toBe('blocked')
  })

  test('известный пустой вход: нули по нему — измеренные, а не «неизвестно»', () => {
    const s = stand({
      receipts: [receipt(), emptyReceipt({ sourceId: 'node-a/entry-2' })],
      expectedSources: ['node-a/entry-1', 'node-a/entry-2'],
    })
    const per = Object.fromEntries(s.aggregates.perSource.map((x) => [x.source, x]))
    expect(per['node-a/entry-2']).toMatchObject({ aPairs: 0, bRows: 0, cRows: 0, mergedRows: 0, mismatch: 0, aMinusB: 0, bMinusC: 0 })
  })

  test('строка отчёта без пути на входе и без пути в квитанции — B по входам неизвестен', () => {
    const events = [ev({ attemptId: 'a1' })]
    const s = stand({
      events, frontJournalAttempts: journalOf(events),
      lines: [line('s1', 'l1'), line('s7', 'l7', CUT.t0 - 900)], heldSessions: new Set(['s1', 's7']),
      receipts: [receipt()], mergedRows: [merged('s1', 'l1')],
    })
    expect(s.aggregates.bUnattributed).toBe(1)
    const per = Object.fromEntries(s.aggregates.perSource.map((x) => [x.source, x]))
    expect(per['node-a/entry-1']?.bRows).toBeNull()
    expect(per['node-a/entry-1']?.aMinusB).toBeNull()
    expect(per['node-a/entry-1']?.bMinusC).toBeNull()
    expect(s.blockers).toContain('b-unattributed')
  })

  test('кратности и строки каждого источника до и после объединения — раздельно', () => {
    const events = [ev({ attemptId: 'a1' }), ev({ attemptId: 'a2', sessionId: 's2', lineage: 'l2', source: 'node-a/entry-2' })]
    const s = stand({
      events, frontJournalAttempts: journalOf(events),
      lines: [line('s1', 'l1'), line('s2', 'l2')], heldSessions: new Set(['s1', 's2']),
      reportSources: { 's1:l1': 'node-a/entry-1', 's2:l2': 'node-a/entry-2' },
      receipts: [
        receipt({ sourceId: 'node-a/entry-1' }),
        receipt({ sourceId: 'node-a/entry-2', reportId: 'r2', lines: [{ sessionId: 's2', lineage: 'l2' }] }),
      ],
      expectedSources: ['node-a/entry-1', 'node-a/entry-2'],
      mergedRows: [merged('s1', 'l1'), merged('s2', 'l2', { source: 'node-a/entry-2' })],
    })
    const per = Object.fromEntries(s.aggregates.perSource.map((x) => [x.source, x]))
    expect(per['node-a/entry-1']).toEqual({ source: 'node-a/entry-1', aPairs: 1, bRows: 1, cRows: 1,
      submitted: 1, accepted: 1, dropped: 0, mergedRows: 1, mismatch: 0,
      aMinusB: 0, bMinusC: 0, aMinusC: 0, cMinusA: 0 })
    expect(per['node-a/entry-2']).toEqual({ source: 'node-a/entry-2', aPairs: 1, bRows: 1, cRows: 1,
      submitted: 1, accepted: 1, dropped: 0, mergedRows: 1, mismatch: 0,
      aMinusB: 0, bMinusC: 0, aMinusC: 0, cMinusA: 0 })
    expect(s.aggregates.aPairs).toBe(2)
    expect(s.aggregates.cRows).toBe(2)
    expect(s.aggregates.mergedRows).toBe(2)
    expect(s.verdict).toBe('complete')
    expect(s.acceptance).toBe('pass')
  })
})

describe('сверка — путь строки отчёта подтверждает сам отчёт', () => {
  const twoPairs = () => {
    const events = [ev({ attemptId: 'a1' }), ev({ attemptId: 'a2', sessionId: 's2', lineage: 'l2', source: 'node-a/entry-2' })]
    return [line('s1', 'l1'), line('s2', 'l2')].map((l) => l)
  }
  test('перестановка A или C не меняет ни путь, ни кратность неизменного B', () => {
    const eventsA = [ev({ attemptId: 'a1' }), ev({ attemptId: 'a2', sessionId: 's2', lineage: 'l2', source: 'node-a/entry-2' })]
    const eventsSwapped = [ev({ attemptId: 'a1', source: 'node-a/entry-2' }), ev({ attemptId: 'a2', sessionId: 's2', lineage: 'l2', source: 'node-a/entry-1' })]
    const receipts = [receipt({ sourceId: 'node-a/entry-1' }), receipt({ sourceId: 'node-a/entry-2', reportId: 'r2', lines: [{ sessionId: 's2', lineage: 'l2' }] })]
    const receiptsSwapped = [receipt({ sourceId: 'node-a/entry-1', lines: [{ sessionId: 's2', lineage: 'l2' }] }), receipt({ sourceId: 'node-a/entry-2', reportId: 'r2' })]
    const base = {
      lines: twoPairs(), heldSessions: new Set(['s1', 's2']),
      reportSources: { 's1:l1': 'node-a/entry-1', 's2:l2': 'node-a/entry-2' },
      expectedSources: ['node-a/entry-1', 'node-a/entry-2'],
      mergedRows: [merged('s1', 'l1'), merged('s2', 'l2', { source: 'node-a/entry-2' })],
    }
    const plain = stand({ ...base, events: eventsA, frontJournalAttempts: ['a1', 'a2'], receipts })
    const swappedA = stand({ ...base, events: eventsSwapped, frontJournalAttempts: ['a1', 'a2'], receipts })
    const swappedC = stand({ ...base, events: eventsA, frontJournalAttempts: ['a1', 'a2'], receipts: receiptsSwapped })
    const bBy = (x: typeof plain) => Object.fromEntries(x.aggregates.perSource.map((p) => [p.source, p.bRows]))
    expect(bBy(plain)).toEqual({ 'node-a/entry-1': 1, 'node-a/entry-2': 1 })
    expect(bBy(swappedA)).toEqual(bBy(plain))
    expect(bBy(swappedC)).toEqual(bBy(plain))
  })

  test('одна пара с A=x и C=y не засчитывается в B дважды', () => {
    const s = stand({
      receipts: [receipt({ sourceId: 'node-a/entry-1' }), emptyReceipt({ sourceId: 'node-a/entry-2' })],
      expectedSources: ['node-a/entry-1', 'node-a/entry-2'],
      reportSources: { 's1:l1': 'node-a/entry-1' },
    })
    const total = s.aggregates.perSource.reduce((n, p) => n + (p.bRows ?? 0), 0)
    expect(total).toBe(s.b.rowCount)                       // B назван один раз, а не по числу сравнений
    expect(s.aggregates.bUnattributed).toBe(0)
  })

  test('перестановка путей в A ловится подменой, а B при этом не меняется', () => {
    const events = [ev({ attemptId: 'a1', source: 'node-a/entry-2' }), ev({ attemptId: 'a2', sessionId: 's2', lineage: 'l2', source: 'node-a/entry-1' })]
    const s = stand({
      events, frontJournalAttempts: ['a1', 'a2'],
      lines: twoPairs(), heldSessions: new Set(['s1', 's2']),
      reportSources: { 's1:l1': 'node-a/entry-1', 's2:l2': 'node-a/entry-2' },
      receipts: [receipt({ sourceId: 'node-a/entry-1' }), receipt({ sourceId: 'node-a/entry-2', reportId: 'r2', lines: [{ sessionId: 's2', lineage: 'l2' }] })],
      expectedSources: ['node-a/entry-1', 'node-a/entry-2'],
      mergedRows: [merged('s1', 'l1'), merged('s2', 'l2', { source: 'node-a/entry-2' })],
    })
    const bBy = Object.fromEntries(s.aggregates.perSource.map((p) => [p.source, p.bRows]))
    expect(bBy).toEqual({ 'node-a/entry-1': 1, 'node-a/entry-2': 1 })
    expect(s.blockers).toContain('source-mismatch')       // A видит пути наоборот — это подмена, не B
    expect(s.acceptance).toBe('blocked')
  })
})

describe('сверка — путь отчёта: неизвестный и переставленный только у B', () => {
  test('неизвестный путь ТОЛЬКО у B — unknown/blocked/null, а не complete', () => {
    const s = stand({ reportSources: { 's1:l1': 'other' } })
    expect(s.unknownReasons).toContain('source-unexpected')
    expect(s.verdict).toBe('unknown')
    expect(s.coveredPercent).toBeNull()
    expect(s.acceptance).toBe('blocked')
    const per = Object.fromEntries(s.aggregates.perSource.map((x) => [x.source, x]))
    expect(per['node-a/entry-1']?.bRows).toBe(0)
    expect(per['node-a/entry-1']?.aMinusB).toBe(1)
  })

  test('перестановка ТОЛЬКО B на другой согласованный путь при прежних суммах блокирует', () => {
    const s = stand({
      receipts: [receipt({ sourceId: 'node-a/entry-1' }), emptyReceipt({ sourceId: 'node-a/entry-2' })],
      expectedSources: ['node-a/entry-1', 'node-a/entry-2'],
      mergedRows: [merged('s1', 'l1', { source: 'node-a/entry-1' })],
      reportSources: { 's1:l1': 'node-a/entry-2' },
    })
    expect(s.aggregates.aPairs).toBe(1)
    expect(s.aggregates.cRows).toBe(1)
    expect(s.aggregates.mergedRows).toBe(1)
    expect(s.diff.sourceMismatch).toEqual([label('s1', 'l1')])
    expect(s.verdict).toBe('complete')
    expect(s.blockers).toContain('source-mismatch')
    expect(s.acceptance).toBe('blocked')
  })

  test('два пути в отчёте не сливаются в один: слияние B ловится, раздельное — нет', () => {
    const events = [ev({ attemptId: 'a1' }), ev({ attemptId: 'a2', sessionId: 's2', lineage: 'l2', source: 'node-a/entry-2' })]
    const common = {
      events, frontJournalAttempts: ['a1', 'a2'],
      lines: [line('s1', 'l1'), line('s2', 'l2')], heldSessions: new Set(['s1', 's2']),
      receipts: [receipt({ sourceId: 'node-a/entry-1' }), receipt({ sourceId: 'node-a/entry-2', reportId: 'r2', lines: [{ sessionId: 's2', lineage: 'l2' }] })],
      expectedSources: ['node-a/entry-1', 'node-a/entry-2'],
      mergedRows: [merged('s1', 'l1'), merged('s2', 'l2', { source: 'node-a/entry-2' })],
      initialRemainder: undefined as string[] | undefined,
    }
    const separate = stand({ ...common, reportSources: { 's1:l1': 'node-a/entry-1', 's2:l2': 'node-a/entry-2' } })
    expect(separate.blockers).not.toContain('source-mismatch')
    const mergedInB = stand({ ...common, reportSources: { 's1:l1': 'node-a/entry-1', 's2:l2': 'node-a/entry-1' } })
    expect(mergedInB.diff.sourceMismatch).toEqual([label('s2', 'l2')])
    expect(mergedInB.blockers).toContain('source-mismatch')
  })
})

describe('процент — только при известном ненулевом знаменателе', () => {
  test('пусто — null, полное покрытие — 100, половина — 50', () => {
    expect(coveredPercent([], new Set())).toBeNull()
    expect(coveredPercent(['x'], new Set(['x']))).toBe(100)
    expect(coveredPercent(['x', 'y'], new Set(['x']))).toBe(50)
  })
})
