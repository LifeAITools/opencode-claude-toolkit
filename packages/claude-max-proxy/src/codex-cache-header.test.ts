import { describe, test, expect } from 'bun:test'
import { bucketOf, chooseCacheSessionHeader } from './codex-cache-header'

const base = { sessionId: 'ses_1', model: 'gpt-6.2-sol', role: 'coding agent', bornAfterEnable: true, approxTokens: 5000 as number | null }

describe('chooseCacheSessionHeader', () => {
  test('percent 0 (default) → the session number, comparison off', () => {
    expect(chooseCacheSessionHeader({ ...base, percent: 0 })).toEqual({ value: 'ses_1', arm: 'off' })
  })
  test('percent 100 → every session shares one header per MODEL, whatever the profession', () => {
    expect(chooseCacheSessionHeader({ ...base, percent: 100 })).toEqual({ value: 'shared:gpt-6.2-sol', arm: 'shared' })
    expect(chooseCacheSessionHeader({ ...base, role: 'reviewer', percent: 100 }).value).toBe('shared:gpt-6.2-sol')
    expect(chooseCacheSessionHeader({ ...base, sessionId: 'ses_2', model: 'gpt-6.3-astra', percent: 100 }).value).toBe('shared:gpt-6.3-astra')
  })
  test('an unknown role shares too: the name depends on the model only', () => {
    expect(chooseCacheSessionHeader({ ...base, role: null, percent: 100 })).toEqual({ value: 'shared:gpt-6.2-sol', arm: 'shared' })
  })
  test('no session number → nothing to choose', () => {
    expect(chooseCacheSessionHeader({ ...base, sessionId: '', percent: 100 }).arm).toBe('off')
  })
  test('the bucket is stable, in 0..99, and splits sessions both ways at 50%', () => {
    expect(bucketOf('ses_1')).toBe(bucketOf('ses_1'))
    let shared = 0
    for (let i = 0; i < 1000; i++) {
      const b = bucketOf('session-' + i)
      expect(b).toBeGreaterThanOrEqual(0); expect(b).toBeLessThan(100)
      if (chooseCacheSessionHeader({ ...base, sessionId: 'session-' + i, percent: 50 }).arm === 'shared') shared++
    }
    expect(shared).toBeGreaterThan(400); expect(shared).toBeLessThan(600)
  })
  test('a control session keeps its own number; the same session never changes group', () => {
    for (let i = 0; i < 200; i++) {
      const id = 'session-' + i
      const a = chooseCacheSessionHeader({ ...base, sessionId: id, percent: 30 })
      const b = chooseCacheSessionHeader({ ...base, sessionId: id, percent: 30 })
      expect(a).toEqual(b)
      if (a.arm === 'control') expect(a.value).toBe(id)
    }
  })
  test('a session born before the comparison is never touched, whatever its bucket', () => {
    expect(chooseCacheSessionHeader({ ...base, bornAfterEnable: false, percent: 100 })).toEqual({ value: 'ses_1', arm: 'off' })
  })
  test('a big request never joins the shared group (founder: no experiment on big sessions)', () => {
    expect(chooseCacheSessionHeader({ ...base, approxTokens: 30_001, percent: 100 })).toEqual({ value: 'ses_1', arm: 'off' })
    expect(chooseCacheSessionHeader({ ...base, approxTokens: 30_000, percent: 100 }).arm).toBe('shared')
    expect(chooseCacheSessionHeader({ ...base, approxTokens: null, percent: 100 }).arm).toBe('off')
  })
  test('out-of-range percent is clamped, garbage means off', () => {
    expect(chooseCacheSessionHeader({ ...base, percent: 250 }).arm).toBe('shared')
    expect(chooseCacheSessionHeader({ ...base, percent: -5 }).arm).toBe('off')
    expect(chooseCacheSessionHeader({ ...base, percent: NaN }).arm).toBe('off')
  })
})
