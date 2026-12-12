import { describe, expect, test } from 'bun:test'
import { toUnifiedCodexDoc } from './modules/codex-door'
import { unifyProviderFile } from './quota-unified'

const auth = { accessToken: 'x', refreshToken: null, idToken: null, expiresAt: null, accountId: 'ddc66cf2', email: 'a@x' } as any
const rate = { planType: 'prolite', activeLimit: 'premium', credits: { has: false, balance: 0, unlimited: false },
  windows: [{ name: 'week', windowMinutes: 10080, usedFraction: 0.07, resetAt: '2026-12-19T09:56:37.000Z' }] }
const now = Date.parse('2026-12-12T13:40:00Z')

describe('codex quota in the common picture', () => {
  test('the collector reads the Codex file as one active account with a week window', () => {
    const out = unifyProviderFile('codex', toUnifiedCodexDoc(auth, rate, now), new Date(now))
    expect(out).toHaveLength(1)
    const a = out[0]!
    expect(a.provider).toBe('codex')
    expect(a.account).toBe('a@x')
    expect(a.status).toBe('active')
    expect(a.windows.map(w => w.name)).toEqual(['week'])
    expect(a.windows[0]!.usedFraction).toBeCloseTo(0.07, 5)
    expect(a.windows[0]!.resetsAt).toBe('2026-12-19T09:56:37.000Z')
    expect(a.headroomFraction).toBeCloseTo(0.93, 5)
    expect(a.measuredAt).toBe('2026-12-12T13:40:00.000Z')   // the number carries its age
    expect(a.stale).toBe(false)
  })
  test('a spent week reads as exhausted until its reset', () => {
    const full = { ...rate, windows: [{ ...rate.windows[0]!, usedFraction: 1 }] }
    const a = unifyProviderFile('codex', toUnifiedCodexDoc(auth, full, now), new Date(now))[0]!
    expect(a.status).toBe('exhausted')
    expect(a.reason).toContain('week_exhausted')
  })
  test('an account with no id and no email still gets a name, not an empty key', () => {
    const doc: any = toUnifiedCodexDoc({ ...auth, accountId: null, email: null }, rate, now)
    expect(Object.keys(doc.accounts)).toEqual(['codex-account'])
  })
})
