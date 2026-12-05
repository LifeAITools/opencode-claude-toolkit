/**
 * 05.12.2026: аккаунт OpenDesign на секунду потерял право на модель — поставщик ответил 403
 * `tier_request_kind_not_entitled`, а через минуты тот же аккаунт снова обслуживал. Клиент
 * (адаптер) не повторяет 403 как неповторяемую ошибку доступа, и подагент падал целиком.
 *
 * Правило двери: этот ОДИН код — временный сбой права, а не отказ по существу. Отдаём его как
 * повторяемую 503 с паузой, НЕ перекидывая запрос на другой аккаунт (слово фаундера: живую
 * сессию между организациями не переключать — на чужом аккаунте префикс мог бы писаться заново).
 * Любой другой 403 уходит клиенту как есть. Тело отказа сохраняется в дампе всегда.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOpenDesignDoorModule, odSlotSnapshot, resetOdSlotsForTest } from './modules/open-design-door.js'

const dir = mkdtempSync(join(tmpdir(), 'od-entitle-'))
const saved: Record<string, string | undefined> = {}
const setEnv = (k: string, v: string) => { saved[k] = process.env[k]; process.env[k] = v }

const NOT_ENTITLED = '{"error":{"message":"[code=tier_request_kind_not_entitled] Your current plan is not entitled to use this model","type":"forbidden"}}'
const OTHER_403 = '{"error":{"message":"organization banned","type":"forbidden"}}'

const server = Bun.serve({
  port: 0,
  fetch(req) {
    const p = new URL(req.url).pathname
    const body = p.startsWith('/entitle') ? NOT_ENTITLED : OTHER_403
    return new Response(body, { status: 403, headers: { 'content-type': 'application/json' } })
  },
})

setEnv('PROVIDER_DUMP_DIR', dir)
for (let i = 1; i <= 9; i++) setEnv(`OPEN_DESIGN_API_KEY_${i}`, 'test-key')
setEnv('OPEN_DESIGN_API_KEY', 'test-key')

afterAll(() => {
  server.stop(true)
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  rmSync(dir, { recursive: true, force: true })
})

function door(upstreamPath: string) {
  process.env.OPEN_DESIGN_UPSTREAM_URL = `http://127.0.0.1:${server.port}${upstreamPath}`
  const mod = createOpenDesignDoorModule()
  const events: Array<{ level: string; kind: string; msg?: string }> = []
  ;(mod as any).init({ config: {}, emit: (e: any) => events.push(e), proxyClient: { listSessions: () => [] } })
  const route = (mod.routes as any[]).find(r => r.path === '/od/chat/completions')
  return { route, events }
}
const call = (route: any, stream: boolean) => route.handler(new Request('http://x/od/chat/completions', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'deepseek-v4.1-flash-eco-od', stream, messages: [{ role: 'user', content: 'hi' }] }),
}), {})
const inFlightTotal = () => Object.values(odSlotSnapshot().accounts).reduce((n, a) => n + a.inFlight, 0)
const dumps = () => readdirSync(dir).flatMap(f => readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)))

describe('403 «нет права на модель» — временный сбой, а не отказ по существу', () => {
  for (const stream of [true, false]) {
    test(`stream=${stream}: отдаётся повторяемая 503 с паузой, слот свободен, тело отказа в дампе`, async () => {
      resetOdSlotsForTest()
      const { route, events } = door('/entitle')
      const res = await call(route, stream)
      expect(res.status).toBe(503)
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0)
      const body = await res.json() as any
      expect(body?.error?.type).toBe('entitlement_flap')
      expect(inFlightTotal()).toBe(0)
      expect(events.some(e => e.kind === 'GO_ERROR' && /tier_request_kind_not_entitled/.test(e.msg ?? ''))).toBe(true)
      expect(dumps().some(d => d.response?.status === 403 && JSON.stringify(d.response?.body).includes('tier_request_kind_not_entitled'))).toBe(true)
    })
  }

  test('любой другой 403 уходит клиенту как есть', async () => {
    resetOdSlotsForTest()
    const { route } = door('/other')
    const res = await call(route, true)
    expect(res.status).toBe(403)
    expect(await res.text()).toBe(OTHER_403)
    expect(inFlightTotal()).toBe(0)
  })
})
