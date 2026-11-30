/**
 * Решение «греть ли кэш агента» из SynqTask (member.warm, 01.12.2026; слово фаундера 98132/98137).
 *
 * `off` — выстрел прогрева пропускается, но сессия и регистр остаются: решение обратимо, и когда оно
 * сменится, прогрев продолжится на том же кэше. `auto`/ошибка источника/нет источника — греем.
 */
import { describe, test, expect } from 'bun:test'
import { KeepaliveEngine } from '../src/keepalive-engine.js'
import type { RateLimitInfo, StreamEvent } from '../src/types.js'

const body = () => ({ system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral', ttl: '1h' } }] })
const rl: RateLimitInfo = { status: 'allowed', resetAt: null, claim: null, retryAfter: null, utilization5h: 0, utilization7d: 0 }

function mk(n: { fires: number }, isWarmSuppressed?: () => boolean) {
  return new KeepaliveEngine({
    config: { cacheTtlMs: 3_600_000, intervalMs: 1_800_000 },
    getToken: async () => 'tok',
    doFetch: async function* (): AsyncGenerator<StreamEvent> {
      n.fires++
      yield { type: 'message_stop', usage: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 200_000 }, stopReason: 'end_turn' } as any
    },
    getRateLimitInfo: () => rl,
    isWarmSuppressed,
  })
}

function armAndAge(e: KeepaliveEngine, ageMs: number): void {
  const key = e.notifyRealRequestStart('claude-opus-5', body() as any, {})
  e.notifyRealRequestComplete({ inputTokens: 200_000, outputTokens: 10, cacheReadInputTokens: 0 } as any, key)
  e._setLineageRole(key, 'main')
  e._setCacheWrittenAt(Date.now() - ageMs)
  e._ageLineages(ageMs)
}

describe('решение «не греть» (off)', () => {
  test('off — выстрела нет, регистр цел; решение сменилось — выстрел идёт', async () => {
    const n = { fires: 0 }
    let off = true
    const e = mk(n, () => off)
    armAndAge(e, 1_800_000)
    await e._tick()
    expect(n.fires).toBe(0)
    expect(e._registry.size).toBe(1)
    off = false
    await e._tick()
    expect(n.fires).toBe(1)
    e.stop()
  })

  test('источник решения не задан или упал — греем по своему правилу', async () => {
    for (const src of [undefined, () => { throw new Error('нет связи') }] as const) {
      const n = { fires: 0 }
      const e = mk(n, src as any)
      armAndAge(e, 1_800_000)
      await e._tick()
      expect(n.fires).toBe(1)
      e.stop()
    }
  })
})
