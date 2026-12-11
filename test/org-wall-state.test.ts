/**
 * 09.12.2026, слово фаундера (TG 104418): «все внутренние состояния и решения персистентны, перезагрузка
 * бесшовная: после неё прокси восстанавливает своё состояние и едет дальше, как будто ничего не было».
 * Задача 18d547e4, рельса restart-is-seamless-all-decision-state-persists.
 *
 * Повод: отказ relishev (неделя 100% до 10.12 20:00Z) жил только в памяти ProxyClient и пропал на выкате
 * 1.3.74 (13:55Z). С диска поднялось старое «0.58» от 5 декабря. За сутки прокси перезапускали шесть раз.
 */
import { describe, test, expect } from 'bun:test'
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { OrgWallState } from '../src/org-wall-state'
import { chooseBirthOrg, chooseNonWalledFallback } from '../src/anthropic-birth-placement'

const H = 3_600_000
const NOW = Date.parse('2026-12-09T14:30:00Z')
const tmp = () => join(mkdtempSync(join(tmpdir(), '__test_wall_')), 'org-wall-state.json')

describe('OrgWallState: отказ поставщика переживает перезапуск', () => {
  test('записанная стена читается новым экземпляром (перезапуск), с моментом сброса', () => {
    const p = tmp()
    const a = new OrgWallState(p)
    a.noteWall('relishev', { week: NOW + 29.5 * H }, NOW)
    const b = new OrgWallState(p)                           // «новый процесс»
    expect(b.isWalled('relishev', NOW + 1 * H)).toBe(true)
    expect(b.wallUntil('relishev', NOW + 1 * H)).toBe(NOW + 29.5 * H)
  })
  test('стена кончается в момент сброса: после него организация снова не в стене', () => {
    const p = tmp()
    new OrgWallState(p).noteWall('relishev', { week: NOW + 2 * H }, NOW)
    const b = new OrgWallState(p)
    expect(b.isWalled('relishev', NOW + 2 * H - 1)).toBe(true)
    expect(b.isWalled('relishev', NOW + 2 * H + 1)).toBe(false)
  })
  test('стена без названного срока не придумывает его: «не знаю» ≠ навсегда и ≠ ноль', () => {
    const p = tmp()
    new OrgWallState(p).noteWall('x', {}, NOW)
    const b = new OrgWallState(p)
    expect(b.wallUntil('x', NOW)).toBeNull()
    expect(b.isWalled('x', NOW)).toBe(false)
  })
  test('битый или чужой файл — пустое состояние, а не падение прокси', () => {
    const p = tmp(); writeFileSync(p, '{не json')
    expect(() => new OrgWallState(p)).not.toThrow()
    expect(new OrgWallState(p).isWalled('x', NOW)).toBe(false)
  })
  test('просроченные записи при загрузке не копятся', () => {
    const p = tmp()
    const a = new OrgWallState(p)
    a.noteWall('old', { week: NOW - 5 * H }, NOW - 10 * H)
    a.noteWall('live', { week: NOW + 5 * H }, NOW)
    const raw = JSON.parse(readFileSync(p, 'utf8'))
    const b = new OrgWallState(p); b.prune(NOW)
    expect(Object.keys(JSON.parse(readFileSync(p, 'utf8')).orgs ?? raw.orgs)).toEqual(['live'])
  })
  test('запись атомарна: рядом не остаётся временного файла', () => {
    const p = tmp()
    new OrgWallState(p).noteWall('x', { week: NOW + H }, NOW)
    expect(existsSync(p)).toBe(true)
    expect(existsSync(p + '.tmp')).toBe(false)
  })
})

describe('решение о посадке после перезапуска то же (требование фаундера дословно)', () => {
  // Две организации: A в недельной стене до завтра (замер в памяти), B свободна. Перезапуск стирает
  // память; с диска остаётся только старый «0.58» у A — и выбор не должен посадить сессию в стену.
  const cands = ['A', 'B'].map(orgId => ({ orgId, tokenAlive: true, needsRelogin: false }))
  const reading = (orgId: string, u5: number, u7: number, ageMs: number) => ({
    orgId, measuredAt: NOW - ageMs,
    windows: [{ name: '5h', util: u5, resetAt: NOW + 4 * H }, { name: 'week', util: u7, resetAt: NOW + 29 * H }],
  })
  // Как боевой путь (proxy-client chooseOrgForNewSession): сначала выбор по запасу; если сравнивать не с чем
  // (после отсева стены остался один кандидат) — запасной выбор, который тоже знает про стену.
  const choose = (readings: Map<string, any>, walls?: OrgWallState, active = 'A') => {
    const isWalled = walls ? (o: string) => walls.isWalled(o, NOW) : undefined
    const r = chooseBirthOrg({ candidates: cands, readings, pinsByOrg: new Map(), nowMs: NOW, maxReadingAgeMs: 90 * 60_000, seed: 's', ...(isWalled ? { isWalled } : {}) } as any)
    if (r.orgId) return r.orgId
    const f = chooseNonWalledFallback({ candidates: cands, readings, activeOrg: active, nowMs: NOW, seed: 's', ...(isWalled ? { isWalled } : {}) } as any)
    return f.orgId ?? active
  }

  test('до перезапуска: A в стене, садим на B', () => {
    const r = new Map([['A', reading('A', 0, 1.0, 60_000)], ['B', reading('B', 0.2, 0.3, 60_000)]])
    expect(choose(r)).toBe('B')
  })
  test('после перезапуска БЕЗ хранилища стены: у A свежий по возрасту, но ложный «пустой» замер — выбор ошибается', () => {
    // Замер «A пуста» только что подан (например, справочный вызов вернул старые окна): без памяти о стене
    // выбор верит ему и садит в стену. Этот тест фиксирует саму беду.
    const r = new Map([['A', reading('A', 0, 0.0, 60_000)], ['B', reading('B', 0.2, 0.3, 60_000)]])
    expect(choose(r)).toBe('A')
  })
  test('после перезапуска С хранилищем стены: A всё ещё в стене до сброса — садим на B', () => {
    const p = tmp()
    new OrgWallState(p).noteWall('A', { week: NOW + 29 * H }, NOW - 40 * 60_000)
    const walls = new OrgWallState(p)                       // «перезапуск»
    const r = new Map([['A', reading('A', 0, 0.0, 60_000)], ['B', reading('B', 0.2, 0.3, 60_000)]])
    expect(choose(r, walls)).toBe('B')
  })
})

describe('OrgWallState: пауза справочного опроса квоты переживает перезапуск (09.12.2026)', () => {
  // Поставщик сказал «не звони 55 минут» (retry-after у /api/oauth/usage, лимит частоты общий на машину;
  // 12.11 он вырос до 3300 с). После перезапуска прокси забывал это и звонил снова, расходуя тот же лимит.
  test('запрет звонить, записанный одним экземпляром, действует у нового до своего срока', () => {
    const p = tmp()
    new OrgWallState(p).noteUsagePause('relishev', NOW + 55 * 60_000, NOW)
    const b = new OrgWallState(p)
    expect(b.usagePauseUntil('relishev', NOW + 10 * 60_000)).toBe(NOW + 55 * 60_000)
    expect(b.usagePauseUntil('relishev', NOW + 56 * 60_000)).toBeNull()
  })
  test('момент последнего звонка тоже переживает перезапуск: частота не сбрасывается рестартом', () => {
    const p = tmp()
    new OrgWallState(p).noteUsageCall('relishev', NOW)
    expect(new OrgWallState(p).lastUsageCall('relishev')).toBe(NOW)
  })
  test('стена и пауза одной организации не мешают друг другу', () => {
    const p = tmp()
    const a = new OrgWallState(p)
    a.noteWall('x', { week: NOW + 5 * H }, NOW); a.noteUsagePause('x', NOW + H, NOW)
    a.clear('x')                                           // успешный ход снимает СТЕНУ, но не просьбу не звонить
    const b = new OrgWallState(p)
    expect(b.isWalled('x', NOW)).toBe(false)
    expect(b.usagePauseUntil('x', NOW)).toBe(NOW + H)
  })
  test('старый файл без полей паузы читается, а не отбрасывается (новый код читает старый формат)', () => {
    const p = tmp(); writeFileSync(p, JSON.stringify({ version: 1, orgs: { x: { resetAt: { week: NOW + H }, notedAt: NOW } } }))
    const b = new OrgWallState(p)
    expect(b.isWalled('x', NOW)).toBe(true)
    expect(b.usagePauseUntil('x', NOW)).toBeNull()
  })
})

describe('OrgWallState.releaseRetryWall: стена «повторить позже» снимается свежим замером, стена по сроку окна — нет', () => {
  test('retry-стена и ВСЕ окна по свежему замеру ниже полного → стена снята и на диске', () => {
    const p = tmp()
    const a = new OrgWallState(p)
    // 11.12 01:59Z elisevruslan: поставщик отказал по недельному счётчику Fable (retry-after ~6 суток), общие окна были ниже 100%.
    a.noteWall('elis', { retry: NOW + 140 * H }, NOW)
    expect(a.isWalled('elis', NOW)).toBe(true)
    const released = a.releaseRetryWall('elis', [{ name: '5h', util: 0 }, { name: 'week', util: 0.51 }])
    expect(released).toBe(true)
    expect(a.isWalled('elis', NOW)).toBe(false)
    expect(new OrgWallState(p).isWalled('elis', NOW)).toBe(false)   // и после перезапуска
  })
  test('окно названо в стене (week) — свежий замер её НЕ снимает: поставщик назвал срок сам', () => {
    const a = new OrgWallState(tmp())
    a.noteWall('x', { week: NOW + 50 * H }, NOW)
    expect(a.releaseRetryWall('x', [{ name: '5h', util: 0 }, { name: 'week', util: 0.2 }])).toBe(false)
    expect(a.isWalled('x', NOW)).toBe(true)
  })
  test('retry вместе с названным окном — стена остаётся целиком', () => {
    const a = new OrgWallState(tmp())
    a.noteWall('x', { retry: NOW + 5 * H, '5h': NOW + 2 * H }, NOW)
    expect(a.releaseRetryWall('x', [{ name: '5h', util: 0.1 }, { name: 'week', util: 0.1 }])).toBe(false)
    expect(a.isWalled('x', NOW)).toBe(true)
  })
  test('окно у полного (≥ 1) — retry-стена остаётся: замер не доказывает, что пускать можно', () => {
    const a = new OrgWallState(tmp())
    a.noteWall('x', { retry: NOW + 5 * H }, NOW)
    expect(a.releaseRetryWall('x', [{ name: '5h', util: 1 }, { name: 'week', util: 0.2 }])).toBe(false)
    expect(a.isWalled('x', NOW)).toBe(true)
  })
  test('нет окон в замере или окно без числа — не снимаем: «не измерено» ≠ «свободно»', () => {
    const a = new OrgWallState(tmp())
    a.noteWall('x', { retry: NOW + 5 * H }, NOW)
    expect(a.releaseRetryWall('x', [])).toBe(false)
    expect(a.releaseRetryWall('x', [{ name: '5h', util: null }, { name: 'week', util: 0.2 }])).toBe(false)
    expect(a.isWalled('x', NOW)).toBe(true)
  })
  test('нет записи об организации — ничего не меняет', () => {
    const a = new OrgWallState(tmp())
    expect(a.releaseRetryWall('нет', [{ name: '5h', util: 0 }, { name: 'week', util: 0 }])).toBe(false)
  })
})
