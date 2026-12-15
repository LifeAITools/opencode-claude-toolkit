/**
 * Автономный стенд сверки A/B/C на искусственных данных (15.12.2026).
 *
 * Договор: SynqTask bcfa4533/1c6c7fea, принят в bcfa4533/2149a0f9; работа 4ed17629/8183b739.
 * Критерии приёмки стенда: потерянная ДО отправки линия видна при совпадающих B и C; отдельно пропуски
 * идентификаторов; повторы; технические вызовы; несогласованный срез; пустой трафик. Доработка по 4ed17629/bffcd93d:
 * отсутствие обязательных свидетельств и пропуски идентичности/происхождения не дают приёмки, а неизвестная
 * полнота не сопровождается числом покрытия; отдельно проверены границы времени и смешение путей.
 *
 * Ни сети, ни файлов, ни часов, ни вызовов моделей: номера сессий выдуманы, время задано числами,
 * ключ сверки — искусственный. Всё, что видно в проверках, — метки HMAC, а не номера.
 */
import { describe, expect, test } from 'bun:test'
import type { HeldLine } from './proxy-lines-report.js'
import {
  countEntries, coveredPercent, formReport, pairLabel, readRegistry, runStand,
  type EntryEvent, type RegistryRow,
} from './proxy-lines-stand.js'

const CUT = { cutId: 'c1', t0: 1_000, t1: 4_000 }
const KEY = 'stand-key'
const label = (s: string, l: string) => pairLabel(CUT.cutId, s, l, KEY)
/** Свидетельства, согласованные до среза: допуск часов и предельный возраст отчёта. */
const EVIDENCE = { clockSkewSec: 5, maxReportAgeSec: 120 }

const ev = (o: Partial<EntryEvent> = {}): EntryEvent => ({
  attemptId: 'a1', at: 2_000, kind: 'request', outcome: 'served', sessionId: 's1', lineage: 'l1', source: 'direct', ...o,
})
const line = (s: string, l: string, lastReqAt = 2_000): HeldLine => ({ key: `${s}:${l}`, agentId: null, lastReqAt })
/** Журнал фронта по тем же попыткам, что видит вход: без него счёт не доказан. */
const journalOf = (events: EntryEvent[]) => events.map((e) => e.attemptId).filter(Boolean)
/** Строка реестра с владельцем, решением и путём: без них приёмка блокируется отдельными доводами. */
const reg = (s: string, l: string, o: Partial<RegistryRow> = {}): RegistryRow => ({
  author: 'proxy', cutId: 'c1', sessionId: s, lineage: l,
  source: 'direct', owner: 'm-1', warm: 'on', reportedAt: 3_800, ...o,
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
    const a = countEntries([ev({ at: 2_000, source: 'direct' }), ev({ at: 3_000, source: 'litellm' })], CUT, label)
    expect(a.labelSources[label('s1', 'l1')]).toEqual(['direct', 'litellm'])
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

describe('C — принятые строки реестра до объединения', () => {
  test('повтор внутри автора, пересечение авторов и конфликт владельца не сваливаются в одну кучу', () => {
    const c = readRegistry([
      reg('s1', 'l1', { multiplicity: 2 }),
      reg('s1', 'l1', { author: 'litellm', owner: 'm-2' }),
    ], CUT, label)
    expect(c.repeatsWithinAuthor).toBe(1)
    expect(c.authorIntersections).toEqual([label('s1', 'l1')])
    expect(c.conflicts).toEqual([label('s1', 'l1')])
    expect(c.cutIds).toEqual(['c1'])
  })

  test('возраст отчёта — по самому старому автору; строка без возраста и без пути считается отдельно', () => {
    const c = readRegistry([
      reg('s1', 'l1', { author: 'proxy', reportedAt: 3_800 }),
      reg('s2', 'l2', { author: 'litellm', reportedAt: 3_000 }),
      reg('s3', 'l3', { author: 'litellm', reportedAt: undefined, source: undefined }),
    ], CUT, label)
    expect(c.oldestReportAgeSec).toBe(1)
    expect(c.oldestReportAgeMs).toBe(1_000)
    expect(c.rowsWithoutAge).toBe(1)
    expect(c.rowsWithoutSource).toBe(1)
  })
})

describe('сверка — границы согласованных параметров: только конечные и неотрицательные', () => {
  /** Готовый стенд с одной согласованной парой: меняем только свидетельство, всё остальное в порядке. */
  const make = (o: { clockSkewSec?: number; maxReportAgeSec?: number; reportedAt?: number }) => {
    const events = [ev()]
    const row = o.reportedAt === undefined ? reg('s1', 'l1') : reg('s1', 'l1', { reportedAt: o.reportedAt })
    return runStand({
      cut: CUT, labelKey: KEY, frontJournalAttempts: journalOf(events),
      clockSkewSec: 5, maxReportAgeSec: 120, ...o,
      events, lines: [line('s1', 'l1')], heldSessions: new Set(['s1']), cacheTtlSec: 3_600,
      registry: [row], expectedAuthors: ['proxy'],
      initialRemainder: [label('s1', 'l1')],
    })
  }

  test('допуск часов NaN, Infinity и минус — негодное свидетельство, а не огромный допуск', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      const stand = make({ clockSkewSec: bad })
      expect(stand.unknownReasons).toContain('clock-invalid')
      expect(stand.verdict).toBe('unknown')
      expect(stand.acceptance).toBe('blocked')
      expect(stand.coveredPercent).toBeNull()
    }
  })

  test('предельный возраст отчёта NaN, Infinity и минус — негодное свидетельство', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      const stand = make({ maxReportAgeSec: bad })
      expect(stand.unknownReasons).toContain('report-age-invalid')
      expect(stand.verdict).toBe('unknown')
      expect(stand.coveredPercent).toBeNull()
    }
  })

  test('ровно в пределе возраста — свежо; на millisecond больше — просрочка', () => {
    const atLimit = make({ maxReportAgeSec: 1, reportedAt: CUT.t1 - 1_000 })
    expect(atLimit.unknownReasons).toEqual([])
    expect(atLimit.verdict).toBe('complete')
    expect(atLimit.acceptance).toBe('pass')
    const overByOneMs = make({ maxReportAgeSec: 1, reportedAt: CUT.t1 - 1_001 })
    expect(overByOneMs.unknownReasons).toContain('stale-report')
    expect(overByOneMs.acceptance).toBe('blocked')
  })

  test('отчёт из будущего: дальше допуска часов — недостоверный возраст; ровно на допуске — ещё годится', () => {
    const beyond = make({ clockSkewSec: 5, maxReportAgeSec: 120, reportedAt: CUT.t1 + 5_001 })
    expect(beyond.unknownReasons).toContain('report-time-future')
    expect(beyond.verdict).toBe('unknown')
    expect(beyond.coveredPercent).toBeNull()
    const atTolerance = make({ clockSkewSec: 5, maxReportAgeSec: 120, reportedAt: CUT.t1 + 5_000 })
    expect(atTolerance.unknownReasons).toEqual([])
    expect(atTolerance.acceptance).toBe('pass')
    // Случай проверяющего: отчёт 99999999 при t1=4000 и допуске 1 с.
    const validatorCase = make({ clockSkewSec: 1, maxReportAgeSec: 1, reportedAt: 99_999_999 })
    expect(validatorCase.unknownReasons).toContain('report-time-future')
    expect(validatorCase.verdict).toBe('unknown')
    expect(validatorCase.acceptance).toBe('blocked')
    expect(validatorCase.coveredPercent).toBeNull()
  })

  test('положительный контроль: все свидетельства конечны и в границах — приёмка возможна', () => {
    const stand = make({ clockSkewSec: 5, maxReportAgeSec: 120, reportedAt: CUT.t1 - 200 })
    expect(stand.known).toBe(true)
    expect(stand.verdict).toBe('complete')
    expect(stand.acceptance).toBe('pass')
    expect(stand.coveredPercent).toBe(100)
  })
})

describe('сверка — потеря до отправки видна, когда B и C совпадают', () => {
  test('линия отброшена фильтром держимых сессий: A−B=1 при B−C=0, вердикт «потеря до отчёта»', () => {
    const events = [ev({ attemptId: 'a1' }), ev({ attemptId: 'a2', sessionId: 's2', lineage: 'l2' })]
    const stand = runStand({
      cut: CUT, labelKey: KEY, ...EVIDENCE, frontJournalAttempts: journalOf(events),
      events,
      lines: [line('s1', 'l1'), line('s2', 'l2')],
      heldSessions: new Set(['s1']),
      cacheTtlSec: 3_600,
      registry: [reg('s1', 'l1')],
      expectedAuthors: ['proxy'],
    })
    expect(stand.a.served).toEqual([label('s1', 'l1'), label('s2', 'l2')])
    expect(stand.b.labels).toEqual(stand.c.labels)           // B и C совпадают — и это не спасает
    expect(stand.diff.aMinusB).toEqual([label('s2', 'l2')])
    expect(stand.diff.bMinusC).toEqual([])
    expect(stand.diff.aMinusC).toEqual([label('s2', 'l2')])
    expect(stand.verdict).toBe('gap-before-report')
    expect(stand.acceptance).toBe('blocked')
    expect(stand.blockers).toContain('gap-before-report')
    expect(stand.coveredPercent).toBe(50)
  })

  test('потеря после отправки: A−B=0 и B−C=1 — это другой вердикт, а не та же цифра', () => {
    const events = [ev({ attemptId: 'a1' }), ev({ attemptId: 'a2', sessionId: 's2', lineage: 'l2' })]
    const stand = runStand({
      cut: CUT, labelKey: KEY, ...EVIDENCE, frontJournalAttempts: journalOf(events),
      events,
      lines: [line('s1', 'l1'), line('s2', 'l2')],
      heldSessions: new Set(['s1', 's2']),
      cacheTtlSec: 3_600,
      registry: [reg('s1', 'l1')],
      expectedAuthors: ['proxy'],
    })
    expect(stand.diff.aMinusB).toEqual([])
    expect(stand.diff.bMinusC).toEqual([label('s2', 'l2')])
    expect(stand.verdict).toBe('gap-in-delivery')
    expect(stand.coveredPercent).toBe(50)
  })
})

describe('сверка — обязательные свидетельства: без них приёмки нет', () => {
  test('не назван предельный возраст отчёта — полнота не доказана, числа покрытия нет', () => {
    const events = [ev()]
    const stand = runStand({
      cut: CUT, labelKey: KEY, clockSkewSec: 5, frontJournalAttempts: journalOf(events),
      events, lines: [line('s1', 'l1')], heldSessions: new Set(['s1']), cacheTtlSec: 3_600,
      registry: [reg('s1', 'l1')], expectedAuthors: ['proxy'],
    })
    expect(stand.known).toBe(false)
    expect(stand.unknownReasons).toContain('report-age-not-agreed')
    expect(stand.verdict).toBe('unknown')
    expect(stand.coveredPercent).toBeNull()
    expect(stand.acceptance).toBe('blocked')
  })

  test('не назван журнал фронта — счёт входов не доказан, даже если пары на месте', () => {
    const events = [ev()]
    const stand = runStand({
      cut: CUT, labelKey: KEY, ...EVIDENCE,
      events, lines: [line('s1', 'l1')], heldSessions: new Set(['s1']), cacheTtlSec: 3_600,
      registry: [reg('s1', 'l1')], expectedAuthors: ['proxy'],
    })
    expect(stand.known).toBe(false)
    expect(stand.unknownReasons).toContain('attempts-unverified')
    expect(stand.diff.aMinusC).toEqual([])                   // пары совпадают…
    expect(stand.acceptance).toBe('blocked')                // …и приёмки всё равно нет
    expect(stand.coveredPercent).toBeNull()
  })

  test('обслуженное обращение без номера сессии рядом с учтённой парой — пропуск идентичности', () => {
    const events = [ev({ attemptId: 'a1' }), ev({ attemptId: 'a2', sessionId: null })]
    const stand = runStand({
      cut: CUT, labelKey: KEY, ...EVIDENCE, frontJournalAttempts: journalOf(events),
      events, lines: [line('s1', 'l1')], heldSessions: new Set(['s1']), cacheTtlSec: 3_600,
      registry: [reg('s1', 'l1')], expectedAuthors: ['proxy'],
    })
    expect(stand.a.missingSession).toBe(1)
    expect(stand.unknownReasons).toContain('identity-gap')
    expect(stand.verdict).toBe('unknown')
    expect(stand.acceptance).toBe('blocked')
    expect(stand.coveredPercent).toBeNull()
  })

  test('обращение без линии — такой же пропуск, а не «просто нет поля»', () => {
    const events = [ev({ lineage: '' })]
    const stand = runStand({
      cut: CUT, labelKey: KEY, ...EVIDENCE, frontJournalAttempts: journalOf(events),
      events, lines: [], heldSessions: new Set(), cacheTtlSec: 3_600,
      registry: [], expectedAuthors: ['proxy'], reportedAuthors: ['proxy'],
    })
    expect(stand.a.missingLineage).toBe(1)
    expect(stand.unknownReasons).toContain('identity-gap')
    expect(stand.acceptance).toBe('blocked')
  })

  test('вход без происхождения и строка реестра без пути — пропуск происхождения, а не нулевая потеря', () => {
    const events = [ev({ source: null })]
    const viaEntry = runStand({
      cut: CUT, labelKey: KEY, ...EVIDENCE, frontJournalAttempts: journalOf(events),
      events, lines: [line('s1', 'l1')], heldSessions: new Set(['s1']), cacheTtlSec: 3_600,
      registry: [reg('s1', 'l1')], expectedAuthors: ['proxy'],
    })
    expect(viaEntry.a.missingSource).toBe(1)
    expect(viaEntry.unknownReasons).toContain('provenance-gap')
    const viaRegistry = runStand({
      cut: CUT, labelKey: KEY, ...EVIDENCE, frontJournalAttempts: ['a1'],
      events: [ev()], lines: [line('s1', 'l1')], heldSessions: new Set(['s1']), cacheTtlSec: 3_600,
      registry: [reg('s1', 'l1', { source: null })], expectedAuthors: ['proxy'],
    })
    expect(viaRegistry.c.rowsWithoutSource).toBe(1)
    expect(viaRegistry.unknownReasons).toContain('provenance-gap')
  })
})

describe('сверка — неизвестное не превращается в ноль', () => {
  test('разный cutId у реестра — срез несогласован, число покрытия не выдаётся', () => {
    const events = [ev()]
    const stand = runStand({
      cut: CUT, labelKey: KEY, ...EVIDENCE, frontJournalAttempts: journalOf(events),
      events, lines: [line('s1', 'l1')], heldSessions: new Set(['s1']), cacheTtlSec: 3_600,
      registry: [reg('s1', 'l1', { cutId: 'c2' })],
      expectedAuthors: ['proxy'],
    })
    expect(stand.known).toBe(false)
    expect(stand.unknownReasons).toContain('cut-mismatch')
    expect(stand.verdict).toBe('unknown')
    expect(stand.coveredPercent).toBeNull()
    expect(stand.acceptance).toBe('blocked')
  })

  test('недопустимые границы времени — срез не существует, а не «пусто»', () => {
    const events = [ev()]
    const inverted = runStand({
      cut: { cutId: 'c1', t0: 5_000, t1: 4_000 }, labelKey: KEY, ...EVIDENCE, frontJournalAttempts: journalOf(events),
      events, lines: [line('s1', 'l1')], heldSessions: new Set(['s1']), cacheTtlSec: 3_600,
      registry: [reg('s1', 'l1')], expectedAuthors: ['proxy'],
    })
    expect(inverted.unknownReasons).toContain('cut-bounds')
    expect(inverted.verdict).toBe('unknown')
    const emptyWindow = runStand({
      cut: { cutId: 'c1', t0: 4_000, t1: 4_000 }, labelKey: KEY, ...EVIDENCE, frontJournalAttempts: journalOf(events),
      events, lines: [line('s1', 'l1')], heldSessions: new Set(['s1']), cacheTtlSec: 3_600,
      registry: [reg('s1', 'l1')], expectedAuthors: ['proxy'],
    })
    expect(emptyWindow.unknownReasons).toContain('cut-bounds')
  })

  test('неогласованный допуск часов — неизвестно, а не «сойдёт»', () => {
    const events = [ev()]
    const stand = runStand({
      cut: CUT, labelKey: KEY, maxReportAgeSec: 120, frontJournalAttempts: journalOf(events),
      events, lines: [line('s1', 'l1')], heldSessions: new Set(['s1']), cacheTtlSec: 3_600,
      registry: [reg('s1', 'l1')], expectedAuthors: ['proxy'],
    })
    expect(stand.unknownReasons).toContain('clock-undefined')
    expect(stand.known).toBe(false)
  })

  test('источник не отчитался — срез пуст не по правде, а по незнанию', () => {
    const events = [ev()]
    const stand = runStand({
      cut: CUT, labelKey: KEY, ...EVIDENCE, frontJournalAttempts: journalOf(events),
      events, lines: [line('s1', 'l1')], heldSessions: new Set(['s1']), cacheTtlSec: 3_600,
      registry: [reg('s1', 'l1')], expectedAuthors: ['proxy', 'litellm'],
    })
    expect(stand.unknownReasons).toContain('source-missing')
    expect(stand.known).toBe(false)
  })

  test('счёт входов расходится с журналом фронта по номеру попытки — счёт не доказан', () => {
    const events = [ev({ attemptId: 'a1' }), ev({ attemptId: 'a2', sessionId: 's2', lineage: 'l2' })]
    const stand = runStand({
      cut: CUT, labelKey: KEY, ...EVIDENCE,
      events, lines: [line('s1', 'l1')], heldSessions: new Set(['s1']), cacheTtlSec: 3_600,
      registry: [reg('s1', 'l1')], expectedAuthors: ['proxy'],
      frontJournalAttempts: ['a1'],
    })
    expect(stand.unknownReasons).toContain('attempt-mismatch')
  })

  test('отчёт старше предела и отчёт без возраста — два разных «неизвестно»', () => {
    const events = [ev()]
    const stale = runStand({
      cut: CUT, labelKey: KEY, clockSkewSec: 5, maxReportAgeSec: 60, frontJournalAttempts: journalOf(events),
      events, lines: [line('s1', 'l1')], heldSessions: new Set(['s1']), cacheTtlSec: 3_600,
      registry: [reg('s1', 'l1', { reportedAt: CUT.t1 - 120_000 })],
      expectedAuthors: ['proxy'],
    })
    expect(stale.unknownReasons).toContain('stale-report')
    const noAge = runStand({
      cut: CUT, labelKey: KEY, clockSkewSec: 5, maxReportAgeSec: 60, frontJournalAttempts: journalOf(events),
      events, lines: [line('s1', 'l1')], heldSessions: new Set(['s1']), cacheTtlSec: 3_600,
      registry: [reg('s1', 'l1', { reportedAt: undefined })],
      expectedAuthors: ['proxy'],
    })
    expect(noAge.unknownReasons).toContain('report-age-unknown')
  })
})

describe('сверка — пустой трафик, тишина и техническая подмена', () => {
  test('пустой срез при всех отчитавшихся источниках: это пусто, но не доказательство пути под нагрузкой', () => {
    const stand = runStand({
      cut: CUT, labelKey: KEY, ...EVIDENCE, frontJournalAttempts: [],
      events: [], lines: [], heldSessions: new Set(), cacheTtlSec: 3_600,
      registry: [], expectedAuthors: ['proxy'], reportedAuthors: ['proxy'],
    })
    expect(stand.verdict).toBe('empty-confirmed')
    expect(stand.known).toBe(true)
    expect(stand.coveredPercent).toBeNull()          // ненулевого знаменателя нет — не 0%
    expect(stand.blockers).toContain('empty-slice-proves-nothing')
  })

  test('тишина не списывает жизнь: линия из остатка на T0 остаётся ожидаемой без трафика в окне', () => {
    const rem = [label('s9', 'l9')]
    const base = {
      cut: CUT, labelKey: KEY, ...EVIDENCE, frontJournalAttempts: [] as string[],
      events: [] as EntryEvent[], lines: [line('s9', 'l9', CUT.t0 - 500)], heldSessions: new Set(['s9']),
      cacheTtlSec: 3_600, registry: [reg('s9', 'l9')], expectedAuthors: ['proxy'],
      confirmedEnded: [] as string[],
    }
    const withRemainder = runStand({ ...base, initialRemainder: rem })
    expect(withRemainder.scope).toBe('active-lines')
    expect(withRemainder.expected).toEqual(rem)
    expect(withRemainder.diff.aMinusB).toEqual([])
    expect(withRemainder.diff.bMinusC).toEqual([])
    expect(withRemainder.verdict).toBe('complete')
    expect(withRemainder.acceptance).toBe('pass')
    expect(withRemainder.coveredPercent).toBe(100)

    const without = runStand(base)
    expect(without.scope).toBe('observed-traffic')
    expect(without.verdict).toBe('insufficient-scope')
    expect(without.blockers).toContain('no-initial-remainder')

    const ended = runStand({ ...base, initialRemainder: rem, confirmedEnded: rem })
    expect(ended.expected).toEqual([])
  })

  test('технический прогрев не подменяет настоящую линию: подмена названа и блокирует приёмку', () => {
    const events = [ev({ kind: 'technical', sessionId: 's9', lineage: 'l9' })]
    const stand = runStand({
      cut: CUT, labelKey: KEY, ...EVIDENCE, frontJournalAttempts: journalOf(events),
      events,
      lines: [line('s9', 'l9')], heldSessions: new Set(['s9']), cacheTtlSec: 3_600,
      registry: [reg('s9', 'l9')], expectedAuthors: ['proxy'],
    })
    expect(stand.a.served).toEqual([])
    expect(stand.a.technicalOnly).toEqual([label('s9', 'l9')])
    expect(stand.diff.technicalOnlyInReport).toEqual([label('s9', 'l9')])
    expect(stand.blockers).toContain('technical-substitution')
  })

  test('линия из остатка с одним прогревом — не подмена: её видно по остатку, а не по прогреву', () => {
    const rem = [label('s9', 'l9')]
    const events = [ev({ kind: 'technical', sessionId: 's9', lineage: 'l9' })]
    const stand = runStand({
      cut: CUT, labelKey: KEY, ...EVIDENCE, frontJournalAttempts: journalOf(events),
      events,
      lines: [line('s9', 'l9', CUT.t0 - 500)], heldSessions: new Set(['s9']), cacheTtlSec: 3_600,
      registry: [reg('s9', 'l9')], expectedAuthors: ['proxy'],
      initialRemainder: rem,
    })
    expect(stand.diff.technicalOnlyInReport).toEqual([])
    expect(stand.verdict).toBe('complete')
    expect(stand.acceptance).toBe('pass')
  })

  test('строки реестра, которых вход не видал, названы «вне счёта A», а не пропуском', () => {
    const events = [ev()]
    const stand = runStand({
      cut: CUT, labelKey: KEY, ...EVIDENCE, frontJournalAttempts: journalOf(events),
      events, lines: [line('s1', 'l1'), line('s7', 'l7', CUT.t0 - 900)],
      heldSessions: new Set(['s1', 's7']), cacheTtlSec: 3_600,
      registry: [reg('s1', 'l1'), reg('s7', 'l7')], expectedAuthors: ['proxy'],
    })
    expect(stand.diff.aMinusC).toEqual([])
    expect(stand.diff.cBeyondA).toEqual([label('s7', 'l7')])
    expect(stand.verdict).toBe('complete')
  })
})

describe('сверка — пути', () => {
  test('одна линия пришла двумя путями — приёмки нет, даже когда пара на месте', () => {
    const events = [ev({ attemptId: 'a1', source: 'direct' }), ev({ attemptId: 'a2', source: 'litellm', at: 3_000 })]
    const stand = runStand({
      cut: CUT, labelKey: KEY, ...EVIDENCE, frontJournalAttempts: journalOf(events),
      events, lines: [line('s1', 'l1')], heldSessions: new Set(['s1']), cacheTtlSec: 3_600,
      registry: [reg('s1', 'l1')], expectedAuthors: ['proxy'],
    })
    expect(stand.diff.pathMixed).toEqual([label('s1', 'l1')])
    expect(stand.verdict).toBe('complete')
    expect(stand.acceptance).toBe('blocked')
    expect(stand.blockers).toContain('path-mixed')
  })

  test('путь у входа и в реестре разный — пара совпала, происхождение нет', () => {
    const events = [ev()]
    const stand = runStand({
      cut: CUT, labelKey: KEY, ...EVIDENCE, frontJournalAttempts: journalOf(events),
      events, lines: [line('s1', 'l1')], heldSessions: new Set(['s1']), cacheTtlSec: 3_600,
      registry: [reg('s1', 'l1', { source: 'litellm' })], expectedAuthors: ['proxy'],
    })
    expect(stand.diff.pathMismatch).toEqual([label('s1', 'l1')])
    expect(stand.acceptance).toBe('blocked')
    expect(stand.blockers).toContain('path-mismatch')
  })
})

describe('сверка — повторы и конфликты', () => {
  test('повтор строки в реестре — не потеря; он виден отдельным числом и вердикт не портит', () => {
    const events = [ev()]
    const stand = runStand({
      cut: CUT, labelKey: KEY, ...EVIDENCE, frontJournalAttempts: journalOf(events),
      events, lines: [line('s1', 'l1')], heldSessions: new Set(['s1']), cacheTtlSec: 3_600,
      registry: [reg('s1', 'l1', { multiplicity: 2 })], expectedAuthors: ['proxy'],
    })
    expect(stand.c.repeatsWithinAuthor).toBe(1)
    expect(stand.diff.aMinusC).toEqual([])
    expect(stand.verdict).toBe('complete')
  })

  test('конфликт владельца у двух авторов — не выбираем строку, приёмка заблокирована', () => {
    const events = [ev()]
    const stand = runStand({
      cut: CUT, labelKey: KEY, ...EVIDENCE, frontJournalAttempts: journalOf(events),
      events, lines: [line('s1', 'l1')], heldSessions: new Set(['s1']), cacheTtlSec: 3_600,
      registry: [reg('s1', 'l1'), reg('s1', 'l1', { author: 'litellm', owner: 'm-2' })],
      expectedAuthors: ['proxy', 'litellm'],
    })
    expect(stand.diff.conflicts).toEqual([label('s1', 'l1')])
    expect(stand.diff.authorIntersections).toEqual([label('s1', 'l1')])
    expect(stand.verdict).toBe('unexplained')
    expect(stand.blockers).toContain('owner-or-flag-conflict')
  })
})

describe('процент — только при известном ненулевом знаменателе', () => {
  test('пусто — null, полное покрытие — 100, половина — 50', () => {
    expect(coveredPercent([], new Set())).toBeNull()
    expect(coveredPercent(['x'], new Set(['x']))).toBe(100)
    expect(coveredPercent(['x', 'y'], new Set(['x']))).toBe(50)
  })
})
