/**
 * 09.12.2026, слово фаундера (TG 104386): «эти уведомления заспамили — кто и когда шлёт, как снизить
 * интенсивность и дедуплицировать». Задача e6748300.
 *
 * Корень: `fire()` слал `notify-send -u critical` БЕЗ замены (-r) и БЕЗ срока жизни (-t), а critical в
 * GNOME сам не исчезает. Каждая новая всплывашка ложилась поверх прежних и висела, пока человек не
 * смахнёт; на скриншоте — сессия «9 days ago». Плюс заголовок «Агент стоит мёртвым» говорился и про
 * 429 по квоте, когда сессия не умерла, а упёрлась.
 */
import { describe, test, expect } from 'bun:test'
import { buildNotifyArgs, stuckHeadline } from '../src/local-alert.js'

describe('buildNotifyArgs: одна всплывашка на ключ, и у неё есть срок жизни', () => {
  test('critical несёт срок жизни (-t) — иначе GNOME держит его бессрочно', () => {
    const a = buildNotifyArgs('Тема', 'тело', { key: 'stuck:4ccc36fc', lastId: null })
    const i = a.indexOf('-t')
    expect(i).toBeGreaterThanOrEqual(0)
    expect(Number(a[i + 1])).toBeGreaterThan(0)
    expect(Number(a[i + 1])).toBeLessThanOrEqual(30 * 60_000)
  })
  test('повтор того же ключа заменяет прежнюю всплывашку (-r <id>), а не кладёт новую', () => {
    const a = buildNotifyArgs('Тема', 'тело', { key: 'stuck:4ccc36fc', lastId: 77 })
    const i = a.indexOf('-r')
    expect(i).toBeGreaterThanOrEqual(0)
    expect(a[i + 1]).toBe('77')
  })
  test('первое уведомление по ключу: замены нет, но id просят вернуть (--print-id) — иначе заменять будет нечего', () => {
    const a = buildNotifyArgs('Тема', 'тело', { key: 'stuck:new', lastId: null })
    expect(a).not.toContain('-r')
    expect(a).toContain('--print-id')
  })
  test('тема и тело остаются последними позиционными аргументами', () => {
    const a = buildNotifyArgs('Тема', 'тело', { key: 'k', lastId: 5 })
    expect(a.slice(-2)).toEqual(['Тема', 'тело'])
  })
})

describe('stuckHeadline: «мёртв» только когда это правда', () => {
  test('все отказы 429 — сессия упёрлась в квоту, а не умерла', () => {
    const h = stuckHeadline({ byStatus: { '429': 19 }, lastStatus: 429 })
    expect(h).not.toMatch(/мёртв/i)
    expect(h).toMatch(/квот/i)
  })
  test('529 (перегрузка поставщика) — тоже не «мёртв»', () => {
    expect(stuckHeadline({ byStatus: { '529': 4 }, lastStatus: 529 })).not.toMatch(/мёртв/i)
  })
  test('403/503 без единого успеха — по-прежнему «стоит», а смешанные 429+403 не называют квотой целиком', () => {
    expect(stuckHeadline({ byStatus: { '403': 5 }, lastStatus: 403 })).toMatch(/стоит/i)
    expect(stuckHeadline({ byStatus: { '429': 2, '403': 3 }, lastStatus: 403 })).not.toMatch(/только.*квот/i)
  })
  test('нет разбивки по статусам — прежний осторожный заголовок, не падаем', () => {
    expect(() => stuckHeadline({})).not.toThrow()
  })
})

import { emit } from '../src/event-bus.js'
import { startLocalAlert, _setAlertDelivery } from '../src/local-alert.js'

describe('SESSION_STUCK: всплывашка только там, где это не квота (09.12.2026)', () => {
  let stop: (() => void) | null = null
  const got: Array<{ subject: string; journalOnly: boolean }> = []
  const arm = () => {
    got.length = 0
    _setAlertDelivery((subject, _body, journalOnly) => { got.push({ subject, journalOnly: journalOnly === true }) })
    stop = startLocalAlert(undefined, { statePath: '/tmp/__test_blocked_spam.json' })
  }
  const disarm = () => { stop?.(); stop = null; _setAlertDelivery(null) }
  const stuck = (byStatus: Record<string, number>, last: number) =>
    emit({ level: 'error', kind: 'SESSION_STUCK', sessionId: 'aaaaaaaa-1111', consecutiveFailures: 5, stuckForSec: 200, lastStatus: last, byStatus } as never)

  test('все отказы 429 — только журнал, всплывашки нет: квотой занимаются сторожа квоты', () => {
    arm(); stuck({ '429': 19 }, 429); disarm()
    expect(got.length).toBe(1)
    expect(got[0]!.journalOnly).toBe(true)
    expect(got[0]!.subject).not.toMatch(/мёртв/i)
  })
  test('403 без единого успеха — всплывашка остаётся', () => {
    arm(); stuck({ '403': 5 }, 403); disarm()
    expect(got.length).toBe(1)
    expect(got[0]!.journalOnly).toBe(false)
  })
})
