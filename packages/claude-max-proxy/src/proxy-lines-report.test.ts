import { describe, expect, test } from 'bun:test'
import { buildLines, createProxyLinesReporter } from './proxy-lines-report.js'

const NOW = 1_800_000_000_000

describe('buildLines — отчёт линий кэша для реестра присутствия', () => {
  test('главная линия: kind=main, возрасты в секундах от «сейчас», не часы события', () => {
    const rows = buildLines(
      [{ key: 'sess-1:abc123', agentId: null, lastReqAt: NOW - 90_000, lastKaAt: NOW - 30_000 }],
      NOW, 3600,
    )
    expect(rows).toEqual([{
      sessionId: 'sess-1', lineage: 'abc123', kind: 'main', agent_id: null,
      last_request_age_sec: 90, last_warm_age_sec: 30, cache_ttl_sec: 3600,
    }])
  })

  test('помощник — по имени из заголовка; тот же номер сессии, своя линия', () => {
    const rows = buildLines([
      { key: 'sess-1:aaa', agentId: null, lastReqAt: NOW - 10_000 },
      { key: 'sess-1:bbb', agentId: 'a42fa9f1', lastReqAt: NOW - 20_000 },
    ], NOW, 3600)
    expect(rows.map(r => [r.sessionId, r.lineage, r.kind, r.agent_id])).toEqual([
      ['sess-1', 'aaa', 'main', null],
      ['sess-1', 'bbb', 'helper', 'a42fa9f1'],
    ])
  })

  test('нет прогрева — last_warm_age_sec = ровно последний настоящий ход (ход тоже греет), а не null и не 0', () => {
    const [r] = buildLines([{ key: 's:l', agentId: null, lastReqAt: NOW - 120_000 }], NOW, 3600)
    expect(r!.last_warm_age_sec).toBe(120)
  })

  test('прогрев свежее хода — берётся прогрев', () => {
    const [r] = buildLines([{ key: 's:l', agentId: null, lastReqAt: NOW - 600_000, lastKaAt: NOW - 5_000 }], NOW, 3600)
    expect(r!.last_warm_age_sec).toBe(5)
    expect(r!.last_request_age_sec).toBe(600)
  })

  test('часы ушли назад (время события в будущем) — возраст 0, не отрицательный', () => {
    const [r] = buildLines([{ key: 's:l', agentId: null, lastReqAt: NOW + 5_000 }], NOW, 3600)
    expect(r!.last_request_age_sec).toBe(0)
  })

  test('ключ без разделителя пропускается, остальные идут', () => {
    const rows = buildLines([
      { key: 'broken', agentId: null, lastReqAt: NOW },
      { key: 's:l', agentId: null, lastReqAt: NOW },
    ], NOW, 3600)
    expect(rows).toHaveLength(1)
  })
})

describe('createProxyLinesReporter', () => {
  const creds = () => ({ id: 'rep', secret: 'sec' })
  const cfg = { url: 'http://x/api/presence/proxy-lines', secretFile: 'f', idKey: 'I', secretKey: 'S' }

  test('шлёт пачку POST с учёткой и телом {lines}', async () => {
    let seen: { url: string; headers: Record<string, string>; body: any } | null = null
    const rep = createProxyLinesReporter({
      config: cfg, readCreds: creds, now: () => NOW, cacheTtlSec: 3600,
      listLines: () => [{ key: 's:l', agentId: null, lastReqAt: NOW - 1000 }],
      fetchImpl: (async (url: string, init: any) => {
        seen = { url, headers: init.headers, body: JSON.parse(init.body) }
        return new Response(JSON.stringify({ accepted: 1 }), { status: 200 })
      }) as any,
    })
    expect(await rep.report()).toBeNull()
    expect(seen!.url).toBe(cfg.url)
    expect(seen!.headers['X-Agent-Id']).toBe('rep')
    expect(seen!.body.lines).toHaveLength(1)
  })

  test('пустой список всё равно уходит: отчёт ЗАМЕНЯЕТ линии автора, без него умершие линии висели бы в реестре', async () => {
    let body: any = null
    const rep = createProxyLinesReporter({
      config: cfg, readCreds: creds, now: () => NOW, cacheTtlSec: 3600, listLines: () => [],
      fetchImpl: (async (_u: string, init: any) => { body = JSON.parse(init.body); return new Response('{}', { status: 200 }) }) as any,
    })
    await rep.report()
    expect(body).toEqual({ lines: [] })
  })

  test('адрес не задан — выключено, в сеть не ходит', async () => {
    let called = false
    const rep = createProxyLinesReporter({
      config: { ...cfg, url: undefined }, readCreds: creds, cacheTtlSec: 3600, listLines: () => [],
      fetchImpl: (async () => { called = true; return new Response('{}') }) as any,
    })
    expect(await rep.report()).toBe('disabled')
    expect(called).toBe(false)
  })

  test('отказ двери (HTTP 403) возвращается ошибкой и не бросает — путь запросов не страдает', async () => {
    const rep = createProxyLinesReporter({
      config: cfg, readCreds: creds, cacheTtlSec: 3600, listLines: () => [],
      fetchImpl: (async () => new Response('no', { status: 403 })) as any,
    })
    expect(await rep.report()).toBe('HTTP 403')
  })
})
