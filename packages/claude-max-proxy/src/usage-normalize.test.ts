import { describe, expect, test } from 'bun:test'
import { billableIn, cutSpans, fromAnthropicStats, fromCodexLedger, markBirths, priceSpans, type UnifiedTurn } from './usage-normalize'

const T = (sec: number, o: Partial<UnifiedTurn>): UnifiedTurn => ({
  at: new Date(Date.UTC(2026, 11, 12, 12, 0, sec)).toISOString(), provider: 'codex', account: 'a@x', model: 'sol', session: 's1',
  fresh: 0, cacheRead: 0, cacheWrite: 0, out: 0, meters: { week: 0 }, ...o,
})

describe('adapters bring both dialects to one shape', () => {
  test('anthropic: fresh stays fresh, cache write and read stay apart, meter fraction becomes percent', () => {
    const t = fromAnthropicStats({ type: 'stream', ts: '2026-12-12T12:00:00Z', org: 'o1', ses: 's', model: 'm',
      usage: { in: 2, out: 384, cacheRead: 226519, cacheWrite: 1802 }, rateLimit: { util5h: 0.05, util7d: 0.55 } })!
    expect([t.fresh, t.cacheWrite, t.cacheRead, t.out]).toEqual([2, 1802, 226519, 384])
    expect(t.meters).toEqual({ '5h': 5, week: 55 })
    expect(billableIn(t)).toBe(1804)
  })
  test('codex: no cache write exists; the whole first prefix is fresh input', () => {
    const t = fromCodexLedger({ at: 'x', model: 'sol', sessionId: 's', freshIn: 50000, cachedIn: 0, out: 10, weekPct: 6 }, 'a@x')!
    expect(t.cacheWrite).toBe(0)
    expect(billableIn(t)).toBe(50000)
    expect(t.meters).toEqual({ week: 6 })
  })
  test('lines that are not a stream turn, or have no account, are dropped', () => {
    expect(fromAnthropicStats({ type: 'other' })).toBeNull()
    expect(fromAnthropicStats({ type: 'stream', usage: {}, ts: 'x' })).toBeNull()
  })
})

describe('births', () => {
  test('only the first turn of each session is a birth', () => {
    const ts = markBirths([T(0, { session: 'a' }), T(1, { session: 'a' }), T(2, { session: 'b' })])
    expect(ts.map(t => t.birth)).toEqual([true, false, true])
  })
})

describe('spans', () => {
  test('two accounts moving at the same time never mix', () => {
    const turns = markBirths([
      T(0, { account: 'A', session: 'x', fresh: 1000, meters: { week: 0 } }), T(1, { account: 'A', session: 'x', fresh: 1000, meters: { week: 1 } }),
      T(0, { account: 'B', session: 'y', fresh: 9000, meters: { week: 0 } }), T(2, { account: 'B', session: 'y', fresh: 9000, meters: { week: 2 } }),
    ])
    const spans = cutSpans(turns, 'week')
    expect(spans.map(s => [s.group, s.movedPct]).sort()).toEqual([['codex|A|week', 1], ['codex|B|week', 2]])
  })
  test('a flicker back is ignored; a real drop is a window reset, not a negative span', () => {
    const turns = [T(0, { meters: { week: 5 } }), T(1, { meters: { week: 6 } }), T(2, { meters: { week: 5 } }), T(3, { meters: { week: 7 } }),
      T(4, { meters: { week: 0 } }), T(5, { meters: { week: 1 } })]
    const spans = cutSpans(markBirths(turns), 'week')
    expect(spans.every(s => s.movedPct > 0)).toBe(true)
    expect(spans.map(s => [s.fromPct, s.toPct])).toEqual([[5, 6], [6, 7], [0, 1]])
  })
  test('a turn with no reading for the asked window is skipped', () => {
    expect(cutSpans([T(0, { meters: {} })], 'week')).toEqual([])
  })
})

describe('pricing', () => {
  const clean = (model: string, session: string, bill: number, from: number, to: number, base: number) => [
    T(base, { model, session, fresh: bill, meters: { week: from } }), T(base + 1, { model, session, fresh: 0, meters: { week: to } }),
  ]
  test('a model is priced only from clean spans; mixed and birth-heavy spans are counted, not used', () => {
    const turns = markBirths([
      T(0, { model: 'sol', session: 'warm', fresh: 1, meters: { week: 0 } }),   // birth of 'warm' (tiny)
      T(1, { model: 'sol', session: 'warm', fresh: 2_000_000, meters: { week: 1 } }), // clean sol span: 1% / 2M
      T(2, { model: 'sol', session: 'warm', fresh: 1_000_000, meters: { week: 1 } }),
      T(3, { model: 'astra', session: 'warm', fresh: 1_000_000, meters: { week: 2 } }), // mixed 50/50
      T(4, { model: 'sol', session: 'new', fresh: 900_000, meters: { week: 2 } }),    // birth carries 90%
      T(5, { model: 'sol', session: 'warm', fresh: 100_000, meters: { week: 3 } }),
    ])
    const rows = priceSpans(cutSpans(turns, 'week'))
    const sol = rows.find(r => r.model === 'sol')!
    expect(sol.cleanSpans).toBe(1)
    expect(sol.pctPerMillionBillable).toBeCloseTo(0.5, 3)
    expect(sol.mixedSpans + sol.birthHeavySpans).toBeGreaterThanOrEqual(1)
  })
  test('anthropic cache write counts as billable input, cache read does not', () => {
    const t = T(0, { provider: 'anthropic', fresh: 2, cacheWrite: 1800, cacheRead: 226000 })
    expect(billableIn(t)).toBe(1802)
  })
  test('no clean span → no number, not zero', () => {
    const rows = priceSpans(cutSpans(markBirths([T(0, { fresh: 10, meters: { week: 0 } }), T(1, { fresh: 10, meters: { week: 1 } })]), 'week'))
    expect(rows[0]!.pctPerMillionBillable).toBeNull()
  })
})

describe('fitTwoModels', () => {
  test('recovers two prices from mixed spans, and says so when the spans cannot separate them', async () => {
    const { fitTwoModels } = await import('./usage-normalize')
    // true prices: sol 1 %/1M, astra 2.5 %/1M; every span mixed differently
    const mk = (sol: number, astra: number): any => ({ group: 'g', fromPct: 0, toPct: 0, movedPct: sol * 1 + astra * 2.5,
      perModel: { sol: { calls: 1, billableIn: sol * 1e6, cacheRead: 0, out: 0 }, astra: { calls: 1, billableIn: astra * 1e6, cacheRead: 0, out: 0 } },
      dominantModel: 'sol', dominantShare: 0.5, birthShare: 0 })
    const r = fitTwoModels([mk(4, 1), mk(1, 3), mk(3, 3), mk(5, 0.5), mk(0.5, 2)])
    expect(r.rows.find(x => x.model === 'sol')!.pctPerMillionBillable).toBeCloseTo(1, 3)
    expect(r.rows.find(x => x.model === 'astra')!.pctPerMillionBillable).toBeCloseTo(2.5, 3)
    expect(r.ratioToFirst).toBeCloseTo(2.5, 2)
    // same mix in every span → models cannot be told apart → no number, not a made-up one
    const same = fitTwoModels([mk(2, 1), mk(4, 2), mk(6, 3)])
    expect(same.ratioToFirst).toBeNull()
  })
})
