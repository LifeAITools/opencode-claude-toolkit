import { describe, expect, test } from 'bun:test'
import {
  verdictsFromRows, createSessionLivenessPoller, combineLiveness, SESSION_LIVENESS_MAX_AGE_MS, warmOffFromRows,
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

// 09.12.2026, слово фаундера TG 104511: «прокси ничего не решает: читает флаг из реестра и исполняет».
// Дверь /api/presence/sessions с 318c77a5 отдаёт у каждой строки warm:{decision:on|off, basis}.
describe('флаг «греть» из реестра присутствия', () => {
  test('только decision=off гасит выстрел; on, нет поля, known:false и мусор — греем', () => {
    const off = warmOffFromRows([
      { sessionId: 'a', known: true, warm: { decision: 'off', basis: 'helper_closed_over_8h' } },
      { sessionId: 'b', known: true, warm: { decision: 'on', basis: 'main_alive_or_unproven_dead' } },
      { sessionId: 'c', known: true },
      { sessionId: 'd', known: false, warm: { decision: 'on' } },        // нет записи, реестр сказал on — греем
      { sessionId: 'e', known: true, warm: { decision: 'выкл' } },       // незнакомое значение — не «off»
      { sessionId: '', known: true, warm: { decision: 'off' } },
    ] as any)
    expect([...off]).toEqual(['a'])
  })
  test('слепок: isWarmOff по номеру из опроса; нет слепка и старый слепок — греем', async () => {
    let t = 1_000
    const p = createSessionLivenessPoller({
      config: cfg, listSessionIds: () => ['a', 'b'], now: () => t,
      readCreds: () => ({ id: 'i', secret: 's' }),
      fetchImpl: (async () => new Response(JSON.stringify({ sessions: [
        { sessionId: 'a', alive: 'unknown', known: true, warm: { decision: 'off', basis: 'helper_closed_over_8h' } },
        { sessionId: 'b', alive: 'alive', known: true, warm: { decision: 'on', basis: 'main_alive_or_unproven_dead' } },
      ] }), { status: 200 })) as any,
    })
    expect(p.isWarmOff('a')).toBe(false)                       // слепка ещё нет
    await p.refresh()
    expect(p.isWarmOff('a')).toBe(true)
    expect(p.isWarmOff('b')).toBe(false)
    expect(p.isWarmOff('нет такой')).toBe(false)
    t += SESSION_LIVENESS_MAX_AGE_MS + 1
    expect(p.isWarmOff('a')).toBe(false)                       // слепок протух — решение могло смениться
  })
  test('ошибка сети не стирает и не выдумывает флаг: прежний слепок живёт до срока', async () => {
    let t = 1_000, fail = false
    const p = createSessionLivenessPoller({
      config: cfg, listSessionIds: () => ['a'], now: () => t,
      readCreds: () => ({ id: 'i', secret: 's' }),
      fetchImpl: (async () => fail ? new Response('x', { status: 500 })
        : new Response(JSON.stringify({ sessions: [{ sessionId: 'a', known: true, warm: { decision: 'off' } }] }), { status: 200 })) as any,
    })
    await p.refresh(); fail = true; t += 60_000; await p.refresh()
    expect(p.isWarmOff('a')).toBe(true)
  })
})

// 10.12.2026, слово фаундера TG 105307 через владельца реестра: на сессию, которой реестр не знает, он отдаёт
// warm.decision=off с основанием no_report_for_this_session (alive остаётся unknown). Решение о расходе — его;
// прокси исполняет флаг, а не перепроверяет «знаю ли я сессию».
describe('флаг off на сессию, которой реестр не знает', () => {
  test('known:false + decision=off (no_report_for_this_session) → выстрел гасится', () => {
    const off = warmOffFromRows([
      { sessionId: 'u1', known: false, alive: 'unknown', warm: { decision: 'off', basis: 'no_report_for_this_session' } },
      { sessionId: 'u2', known: false, alive: 'unknown', warm: { decision: 'on', basis: 'mirror_has_no_reports_yet' } },
      { sessionId: 'u3', known: false, alive: 'unknown' },
    ] as any)
    expect([...off]).toEqual(['u1'])
  })
  test('основание не читается: любое значение при точном off гасит, любое при on греет', () => {
    const off = warmOffFromRows([
      { sessionId: 'a', known: true, warm: { decision: 'off', basis: 'любое_новое_основание' } },
      { sessionId: 'b', known: true, warm: { decision: 'on', basis: 'no_report_for_this_session' } },
    ] as any)
    expect([...off]).toEqual(['a'])
  })
})
