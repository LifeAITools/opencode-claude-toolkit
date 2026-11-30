import { describe, expect, test } from 'bun:test'
import { createWarmDecisionPoller, sessionsDecidedOff, WARM_DECISION_MAX_AGE_MS } from './warm-decision.js'

const cfg = { presenceUrl: 'http://synq.test/api/presence?fields=memberId,sessionId,warm', secretFile: '/x', idKey: 'I', secretKey: 'S' }
const rows = [
  { sessionId: 's-off', warm: { mode: 'off', expired: false } },
  { sessionId: 's-off-expired', warm: { mode: 'off', expired: true } },
  { sessionId: 's-auto', warm: { mode: 'auto', expired: false } },
  { sessionId: 's-on', warm: { mode: 'on', expired: false } },
  { session_id: 's-snake-off', warm: { mode: 'off' } },
  { sessionId: 's-nowarm' },
  { warm: { mode: 'off' } },
]

describe('решение «греть ли» из SynqTask', () => {
  test('выключенным считается только off с живым сроком; auto, on, просроченное off и строки без сессии — греем', () => {
    expect([...sessionsDecidedOff(rows)].sort()).toEqual(['s-off', 's-snake-off'])
  })

  function make(over: { fetchImpl?: typeof fetch; clock?: { t: number }; onChange?: (s: ReadonlySet<string>) => void } = {}) {
    const clock = over.clock ?? { t: 1_000_000 }
    const seen: Array<Record<string, string>> = []
    const p = createWarmDecisionPoller({
      config: cfg, now: () => clock.t, readCreds: () => ({ id: 'rep', secret: 'sec' }),
      fetchImpl: over.fetchImpl ?? (((_u: string, init: RequestInit) => {
        seen.push(Object.fromEntries(new Headers(init.headers).entries()))
        return Promise.resolve(new Response(JSON.stringify({ agents: rows }), { status: 200 }))
      }) as unknown as typeof fetch),
      onChange: over.onChange,
    })
    return { p, clock, seen }
  }

  test('до первого чтения — греем; после — только off; учётка уходит в заголовках', async () => {
    const { p, seen } = make()
    expect(p.isWarmOff('s-off')).toBe(false)
    expect(await p.refresh()).toBeNull()
    expect(p.isWarmOff('s-off')).toBe(true)
    expect(p.isWarmOff('s-auto')).toBe(false)
    expect(p.isWarmOff('неизвестная')).toBe(false)
    expect(seen[0]['x-agent-id']).toBe('rep')
  })

  test('старый слепок — не опора: греем', async () => {
    const { p, clock } = make()
    await p.refresh()
    clock.t += WARM_DECISION_MAX_AGE_MS + 1
    expect(p.isWarmOff('s-off')).toBe(false)
  })

  test('сбой чтения не бросает и не стирает слепок; он сам состарится', async () => {
    const errs: string[] = []
    const clock = { t: 1 }
    let fail = false
    const p = createWarmDecisionPoller({
      config: cfg, now: () => clock.t, readCreds: () => ({ id: 'a', secret: 'b' }), onError: m => errs.push(m),
      fetchImpl: (async () => fail ? new Response('', { status: 503 }) : new Response(JSON.stringify({ agents: rows }), { status: 200 })) as unknown as typeof fetch,
    })
    await p.refresh()
    fail = true
    expect(await p.refresh()).toBe('HTTP 503')
    expect(errs).toEqual(['HTTP 503'])
    expect(p.isWarmOff('s-off')).toBe(true)
  })

  test('нет учётки или адреса — выключено, греем как прежде', async () => {
    const p = createWarmDecisionPoller({ config: { ...cfg, presenceUrl: undefined } })
    expect(await p.refresh()).toBe('disabled')
    expect(p.isWarmOff('s-off')).toBe(false)
    const q = createWarmDecisionPoller({ config: cfg, readCreds: () => null, fetchImpl: (async () => { throw new Error('не должно дойти') }) as unknown as typeof fetch })
    expect(await q.refresh()).toContain('нет учётки')
  })

  test('onChange зовётся только при смене набора', async () => {
    const calls: number[] = []
    const { p } = make({ onChange: s => calls.push(s.size) })
    await p.refresh(); await p.refresh()
    expect(calls).toEqual([2])
  })
})
