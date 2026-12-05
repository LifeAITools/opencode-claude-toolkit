/**
 * Форма ответа `GET /admin/sessions` — ДОГОВОР с потребителем (05.12.2026).
 *
 * dsh-keepalive (vibe-deepseek-harness-owner, коммит 07c811d) раз в 5 минут читает этот ответ ОДНИМ
 * запросом и считает сессию «греет прокси» только при `kaState === 'armed'`; чужая форма у него читается
 * как «не знаю», то есть сессию греют сами, а это двойной прогрев. Поэтому несущая форма —
 * `{ sessions: [{ sessionId, kaState }] }`; остальные поля можно добавлять, нельзя убирать и переименовывать
 * эти два, и нельзя заменять объект массивом на верхнем уровне.
 */
import { describe, expect, test } from 'bun:test'
import { sessionRowOf } from './modules/admin.js'

const base = { sessionId: 'ses_x', pid: null, model: 'claude-sonnet-5-5', firstSeenAt: 1000, lastRequestAt: 2000 }

describe('договор формы /admin/sessions: sessionId и kaState у каждой строки', () => {
  test('строка несёт sessionId строкой и kaState одним из трёх значений', () => {
    for (const engine of [
      { _warmth: { lastWarmedAt: 1, ttlMs: 3_600_000, armed: true } },    // греется
      { _warmth: { lastWarmedAt: 1, ttlMs: 3_600_000, armed: false } },   // снят
      undefined,                                                           // реестра прогрева нет
    ]) {
      const r = sessionRowOf({ ...base, engine } as any)
      expect(typeof r.sessionId).toBe('string')
      expect(['armed', 'disarmed', 'none']).toContain(r.kaState)
    }
  })

  test('kaState === "armed" только когда прогрев вооружён; иначе не "armed"', () => {
    expect(sessionRowOf({ ...base, engine: { _warmth: { lastWarmedAt: 1, ttlMs: 3_600_000, armed: true } } } as any).kaState).toBe('armed')
    expect(sessionRowOf({ ...base, engine: { _warmth: { lastWarmedAt: 1, ttlMs: 3_600_000, armed: false } } } as any).kaState).not.toBe('armed')
    expect(sessionRowOf({ ...base } as any).kaState).not.toBe('armed')
  })
})
