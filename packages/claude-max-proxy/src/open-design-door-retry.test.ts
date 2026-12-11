/**
 * Сквозное: дверь OpenDesign повторяет 520/524/525 ДО начала ответа сама (12.12.2026, слово фаундера TG 106385).
 * Настоящая дверь, поддельный поставщик на локальном порту. Замер 11.12: 96 таких отказов за день, 13 активных сессий замолчали.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOpenDesignDoorModule, odSlotSnapshot } from './modules/open-design-door.js'

const dir = mkdtempSync(join(tmpdir(), 'od-retry-'))
const saved: Record<string, string | undefined> = {}
const setEnv = (k: string, v: string) => { saved[k] = process.env[k]; process.env[k] = v }

const counts = new Map<string, number>()
const OK = JSON.stringify({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } })

// Путь определяет сценарий: /flaky2-520 — две 520, потом 200; /always-520 — всегда 520; /e429 — 429; /e400 — 400.
const server = Bun.serve({
  port: 0,
  fetch(req) {
    const p = new URL(req.url).pathname.split('/')[1]!
    const n = (counts.get(p) ?? 0) + 1; counts.set(p, n)
    if (p === 'flaky2-520') return n <= 2 ? new Response('<html>520</html>', { status: 520 }) : new Response(OK, { status: 200, headers: { 'content-type': 'application/json' } })
    if (p === 'flaky1-524') return n <= 1 ? new Response('timeout', { status: 524 }) : new Response(OK, { status: 200, headers: { 'content-type': 'application/json' } })
    if (p === 'always-520') return new Response('<html>520</html>', { status: 520 })
    if (p === 'e429') return new Response('{"error":{"message":"rate"}}', { status: 429, headers: { 'content-type': 'application/json' } })
    if (p === 'e400') return new Response('{"error":{"message":"bad"}}', { status: 400, headers: { 'content-type': 'application/json' } })
    return new Response(OK, { status: 200, headers: { 'content-type': 'application/json' } })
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
  process.env.OPEN_DESIGN_UPSTREAM_URL = `http://127.0.0.1:${server.port}/${upstreamPath}`
  const mod = createOpenDesignDoorModule()
  const events: Array<{ level: string; kind: string; msg?: string }> = []
  ;(mod as any).init({ config: {}, emit: (e: any) => events.push(e), proxyClient: { listSessions: () => [] } })
  const route = (mod.routes as any[]).find(r => r.path === '/od/chat/completions')
  return { route, events }
}
const call = (route: any) => route.handler(new Request('http://x/od/chat/completions', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'deepseek-v4.1-flash-eco-od', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
}), {})
const inFlightTotal = () => Object.values(odSlotSnapshot().accounts).reduce((n, a) => n + a.inFlight, 0)

describe('дверь OpenDesign: повтор до начала ответа', () => {
  test('две 520, потом 200: клиент получает 200, вверх ушло ровно 3 запроса, слот свободен', async () => {
    const { route, events } = door('flaky2-520')
    const res: Response = await call(route)
    expect(res.status).toBe(200)
    expect(counts.get('flaky2-520')).toBe(3)
    expect(events.filter(e => e.kind === 'OD_RETRY')).toHaveLength(2)
    expect(inFlightTotal()).toBe(0)
  }, 20_000)

  test('одна 524, потом 200: клиент получает 200', async () => {
    const { route } = door('flaky1-524')
    expect((await call(route) as Response).status).toBe(200)
    expect(counts.get('flaky1-524')).toBe(2)
  }, 20_000)

  test('520 всегда: после трёх повторов отказ уходит клиенту (4 запроса вверх), слот свободен', async () => {
    const { route, events } = door('always-520')
    const res: Response = await call(route)
    expect(res.status).toBe(520)
    expect(counts.get('always-520')).toBe(4)
    expect(events.filter(e => e.kind === 'OD_RETRY')).toHaveLength(3)
    expect(inFlightTotal()).toBe(0)
  }, 30_000)

  test('429 НЕ повторяется: один запрос вверх, ответ клиенту как есть', async () => {
    const { route } = door('e429')
    expect((await call(route) as Response).status).toBe(429)
    expect(counts.get('e429')).toBe(1)
  }, 10_000)

  test('400 НЕ повторяется: один запрос вверх', async () => {
    const { route } = door('e400')
    expect((await call(route) as Response).status).toBe(400)
    expect(counts.get('e400')).toBe(1)
  }, 10_000)
})
