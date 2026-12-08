/**
 * Хозяин сессии из реестра присутствия — запасной источник клейма, когда по номеру процесса клеймо
 * не прочиталось. 08.12.2026: помощник-проверяющий агента kiberos-app ходит через litellm, порт источника
 * принадлежит litellm, процесс не находится, `launchIdentity` пуст — и карточка сторожа ложится в
 * управляющую комнату вместо темы хозяина. Реестр хозяина знает (ownerMemberId), прокси его уже опрашивает.
 */
import { describe, test, expect } from 'bun:test'
import { ownersFromRows, createSessionLivenessPoller, sessionLivenessConfig } from '../src/session-liveness-mirror.js'

describe('хозяева из строк реестра', () => {
  test('берёт ownerMemberId только у известных сессий', () => {
    const m = ownersFromRows([
      { sessionId: 'a', known: true, ownerMemberId: 'm-1' },
      { sessionId: 'b', known: false, ownerMemberId: 'm-2' },
      { sessionId: 'c', known: true, ownerMemberId: null },
      { sessionId: 'd', known: true },
      { sessionId: '', known: true, ownerMemberId: 'm-3' },
    ])
    expect([...m]).toEqual([['a', 'm-1']])
  })
})

describe('опрос реестра запоминает хозяев', () => {
  const mk = (rows: unknown[], now: () => number) => createSessionLivenessPoller({
    config: { ...sessionLivenessConfig({}), url: 'http://x/presence' },
    listSessionIds: () => ['a'],
    now,
    readCreds: () => ({ id: 'i', secret: 's' }),
    fetchImpl: (async () => new Response(JSON.stringify({ sessions: rows }), { status: 200 })) as typeof fetch,
  })

  test('ownerOf отдаёт хозяина после опроса', async () => {
    const p = mk([{ sessionId: 'a', known: true, alive: 'unknown', ownerMemberId: 'm-1' }], () => 1000)
    expect(p.ownerOf('a')).toBeUndefined()
    await p.refresh()
    expect(p.ownerOf('a')).toBe('m-1')
    expect(p.ownerOf('zzz')).toBeUndefined()
  })

  test('слепок старше срока — «не знаю», а не вчерашний хозяин', async () => {
    let t = 1000
    const p = mk([{ sessionId: 'a', known: true, alive: 'unknown', ownerMemberId: 'm-1' }], () => t)
    await p.refresh()
    t += 11 * 60_000
    expect(p.ownerOf('a')).toBeUndefined()
  })
})
