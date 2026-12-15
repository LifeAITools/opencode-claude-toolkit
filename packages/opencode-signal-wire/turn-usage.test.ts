import { describe, expect, test } from 'bun:test'
import { stepFromMessageEvent, TurnUsageTracker } from './turn-usage'

const ev = (id: string, o: { tokens?: any; completed?: number | null; role?: string; session?: string } = {}): any => ({
  type: 'message.updated',
  properties: { info: {
    id, role: o.role ?? 'assistant', sessionID: o.session ?? 'ses_a',
    ...(o.tokens === undefined ? {} : { tokens: o.tokens }),
    time: { created: 1, ...(o.completed == null ? {} : { completed: o.completed }) },
  } },
})
const tok = (input: number, output: number, read = 0, write = 0) => ({ input, output, reasoning: 0, cache: { read, write } })
const feed = (t: TurnUsageTracker, e: any) => { const s = stepFromMessageEvent(e); if (s) t.observe(s.sessionId, s.messageId, s.step) }

describe('turn sum from message events', () => {
  test('a multi-step turn gives ONE sum of all steps and the latest observed end time', () => {
    const t = new TurnUsageTracker(); t.begin('ses_a')
    feed(t, ev('m1', { tokens: tok(1000, 100, 50_000, 10), completed: 1000 }))
    feed(t, ev('m2', { tokens: tok(500, 700, 60_000, 0), completed: 3000 }))
    feed(t, ev('m3', { tokens: tok(200, 50, 61_000, 5), completed: 2000 }))   // out-of-order completion time
    expect(t.sum('ses_a')).toEqual({ ok: true, input: 1700, output: 850, cacheRead: 171_000, cacheWrite: 15, endedAt: 3000, steps: 3 })
  })

  test('a repeated update of the same message replaces it — numbers are not doubled', () => {
    const t = new TurnUsageTracker(); t.begin('ses_a')
    feed(t, ev('m1', { tokens: tok(0, 0), completed: null }))                 // step started, nothing measured yet
    feed(t, ev('m1', { tokens: tok(1000, 100), completed: 500 }))
    feed(t, ev('m1', { tokens: tok(1000, 100), completed: 500 }))             // same event again
    const s = t.sum('ses_a')
    expect(s.ok && s.input).toBe(1000)
    expect(s.ok && s.steps).toBe(1)
  })

  test('an unfinished step (no time.completed) blocks the sum — no number, no zeros', () => {
    const t = new TurnUsageTracker(); t.begin('ses_a')
    feed(t, ev('m1', { tokens: tok(1000, 100), completed: 500 }))
    feed(t, ev('m2', { tokens: tok(0, 0), completed: null }))
    expect(t.sum('ses_a')).toEqual({ ok: false, why: 'step_unfinished' })
  })

  test('a late stale update never rolls a finished step back to unfinished', () => {
    const t = new TurnUsageTracker(); t.begin('ses_a')
    feed(t, ev('m1', { tokens: tok(1000, 100), completed: 500 }))
    feed(t, ev('m1', { tokens: tok(0, 0), completed: null }))
    expect(t.sum('ses_a').ok).toBe(true)
  })

  test('a finished step with no tokens object is "without usage", not a zero', () => {
    const t = new TurnUsageTracker(); t.begin('ses_a')
    feed(t, ev('m1', { completed: 500 }))
    expect(t.sum('ses_a')).toEqual({ ok: false, why: 'step_without_usage' })
    const t2 = new TurnUsageTracker(); t2.begin('ses_a')
    feed(t2, ev('m1', { tokens: { input: 5 }, completed: 500 }))              // output missing
    expect(t2.sum('ses_a')).toEqual({ ok: false, why: 'step_without_usage' })
  })

  test('missing or invalid cache counters suppress the entire turn', () => {
    for (const cache of [undefined, { read: 1 }, { write: 0 }, { read: null, write: 0 }, { read: 1, write: -1 }]) {
      const t = new TurnUsageTracker(); t.begin('ses_a')
      feed(t, ev('m1', { tokens: tok(1, 2, 3, 4), completed: 100 }))
      feed(t, ev('m2', { tokens: { input: 5, output: 6, cache }, completed: 500 }))
      expect(t.sum('ses_a')).toEqual({ ok: false, why: 'step_without_usage' })
    }
  })

  test('a genuine zero is a zero: measured tokens of 0 with a completed step count', () => {
    const t = new TurnUsageTracker(); t.begin('ses_a')
    feed(t, ev('m1', { tokens: tok(0, 0), completed: 500 }))
    expect(t.sum('ses_a')).toMatchObject({ ok: true, input: 0, output: 0, endedAt: 500 })
  })

  test('begin() starts a new turn; the previous turn does not leak in', () => {
    const t = new TurnUsageTracker(); t.begin('ses_a')
    feed(t, ev('m1', { tokens: tok(1000, 100), completed: 500 }))
    t.begin('ses_a')
    expect(t.sum('ses_a')).toEqual({ ok: false, why: 'no_steps' })
    feed(t, ev('m2', { tokens: tok(7, 3), completed: 900 }))
    expect(t.sum('ses_a')).toMatchObject({ ok: true, input: 7, output: 3, endedAt: 900, steps: 1 })
  })

  test('sessions are kept apart; user messages and foreign events are ignored', () => {
    const t = new TurnUsageTracker(); t.begin('ses_a'); t.begin('ses_b')
    feed(t, ev('m1', { tokens: tok(1, 1), completed: 5, session: 'ses_a' }))
    feed(t, ev('m2', { tokens: tok(9, 9), completed: 6, session: 'ses_b' }))
    feed(t, ev('u1', { role: 'user', tokens: tok(99, 99), completed: 7 }))
    feed(t, { type: 'session.idle', properties: {} })
    expect(t.sum('ses_a')).toMatchObject({ input: 1 })
    expect(t.sum('ses_b')).toMatchObject({ input: 9 })
  })
})
