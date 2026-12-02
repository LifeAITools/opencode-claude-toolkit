import { describe, expect, test } from 'bun:test'
import {
  verdictsFromRows, createSessionLivenessPoller, combineLiveness, SESSION_LIVENESS_MAX_AGE_MS,
} from './session-liveness-mirror.js'

const cfg = { url: 'http://x/api/presence/sessions', secretFile: undefined, idKey: 'I', secretKey: 'S' }

describe('verdictsFromRows — только положительное свидетельство', () => {
  test('dead → false, alive → true, unknown и known:false не попадают в карту', () => {
    const m = verdictsFromRows([
      { sessionId: 'a', alive: 'dead', known: true },
      { sessionId: 'b', alive: 'alive', known: true },
      { sessionId: 'c', alive: 'unknown', known: true },
      { sessionId: 'd', alive: 'dead', known: false },   // «не знаю» важнее, чем dead без записи
      { sessionId: '', alive: 'dead', known: true },
      { alive: 'dead' } as any,
    ])
    expect(m.get('a')).toBe(false)
    expect(m.get('b')).toBe(true)
    expect(m.has('c')).toBe(false)
    expect(m.has('d')).toBe(false)
    expect(m.size).toBe(2)
  })

  test('current:false (вытеснена) не читается как «мертва»', () => {
    const m = verdictsFromRows([{ sessionId: 'x', alive: 'alive', known: true, current: false } as any])
    expect(m.get('x')).toBe(true)
  })
})

describe('свидетельство жизни сильнее «мертва»', () => {
  const now = 1_000_000_000
  test('настоящий ход позже, чем реестр видел сессию → «мертва» не применяется', () => {
    const rows = [{ sessionId: 'a', alive: 'dead', known: true, lastSeenAgeSec: 1500 }]
    const m = verdictsFromRows(rows, { nowMs: now, lastRequestAt: () => now - 600_000 })   // ход 10 мин назад, реестр видел 25 мин назад
    expect(m.has('a')).toBe(false)
  })
  test('ход старше наблюдения реестра → «мертва» остаётся', () => {
    const rows = [{ sessionId: 'a', alive: 'dead', known: true, lastSeenAgeSec: 600 }]
    expect(verdictsFromRows(rows, { nowMs: now, lastRequestAt: () => now - 3_000_000 }).get('a')).toBe(false)
  })
  test('нет данных о ходе у прокси → прежнее поведение', () => {
    const rows = [{ sessionId: 'a', alive: 'dead', known: true, lastSeenAgeSec: 600 }]
    expect(verdictsFromRows(rows, { nowMs: now, lastRequestAt: () => undefined }).get('a')).toBe(false)
  })
})

describe('createSessionLivenessPoller', () => {
  const doc = (sessions: any[]) => async () =>
    new Response(JSON.stringify({ sessions }), { status: 200, headers: { 'content-type': 'application/json' } })

  test('слепок отдаёт false только на dead; остальное undefined', async () => {
    let t = 1_000
    const p = createSessionLivenessPoller({
      config: cfg, listSessionIds: () => ['a', 'b', 'c'], now: () => t,
      readCreds: () => ({ id: 'i', secret: 's' }),
      fetchImpl: doc([
        { sessionId: 'a', alive: 'dead', known: true },
        { sessionId: 'b', alive: 'alive', known: true },
        { sessionId: 'c', alive: 'unknown', known: false },
      ]) as any,
    })
    expect(p.isSessionAlive('a')).toBeUndefined()   // слепка ещё нет — «не знаю»
    expect(await p.refresh()).toBeNull()
    expect(p.isSessionAlive('a')).toBe(false)
    expect(p.isSessionAlive('b')).toBe(true)
    expect(p.isSessionAlive('c')).toBeUndefined()
    expect(p.isSessionAlive('нет такой')).toBeUndefined()
  })

  test('слепок старше срока — «не знаю», а не прежний вердикт', async () => {
    let t = 1_000
    const p = createSessionLivenessPoller({
      config: cfg, listSessionIds: () => ['a'], now: () => t,
      readCreds: () => ({ id: 'i', secret: 's' }),
      fetchImpl: doc([{ sessionId: 'a', alive: 'dead', known: true }]) as any,
    })
    await p.refresh()
    expect(p.isSessionAlive('a')).toBe(false)
    t += SESSION_LIVENESS_MAX_AGE_MS + 1
    expect(p.isSessionAlive('a')).toBeUndefined()
  })

  test('сеть упала / HTTP 500 / нет учётки — прежний слепок не ломает, ошибка называется один раз', async () => {
    const errs: string[] = []
    let ok = true
    const p = createSessionLivenessPoller({
      config: cfg, listSessionIds: () => ['a'], now: () => 5_000,
      readCreds: () => ({ id: 'i', secret: 's' }),
      onError: (m) => errs.push(m),
      fetchImpl: (async () => (ok
        ? new Response(JSON.stringify({ sessions: [{ sessionId: 'a', alive: 'dead', known: true }] }))
        : new Response('boom', { status: 500 }))) as any,
    })
    await p.refresh()
    ok = false
    expect(await p.refresh()).toBe('HTTP 500')
    expect(await p.refresh()).toBe('HTTP 500')
    expect(errs).toEqual(['HTTP 500'])
    expect(p.isSessionAlive('a')).toBe(false)   // слепок свеж, прежний вердикт держится до срока
  })

  test('адрес не задан — опрос выключен, всё «не знаю»', async () => {
    const p = createSessionLivenessPoller({ config: { ...cfg, url: undefined }, listSessionIds: () => ['a'] })
    expect(await p.refresh()).toBe('disabled')
    expect(p.isSessionAlive('a')).toBeUndefined()
  })

  test('нет номеров сессий — запрос не уходит', async () => {
    let calls = 0
    const p = createSessionLivenessPoller({
      config: cfg, listSessionIds: () => [], now: () => 1,
      readCreds: () => ({ id: 'i', secret: 's' }),
      fetchImpl: (async () => { calls++; return new Response('{}') }) as any,
    })
    expect(await p.refresh()).toBeNull()
    expect(calls).toBe(0)
  })
})

describe('combineLiveness', () => {
  test('«жива» от первого источника сильнее «мертва» от реестра', () => {
    expect(combineLiveness(() => true, () => false)('s')).toBe(true)
  })
  test('«мертва» только если сказал реестр и никто не поручился', () => {
    expect(combineLiveness(() => undefined, () => false)('s')).toBe(false)
    expect(combineLiveness(() => undefined, () => undefined)('s')).toBeUndefined()
  })
})
