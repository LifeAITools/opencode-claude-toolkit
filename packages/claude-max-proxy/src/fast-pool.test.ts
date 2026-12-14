/**
 * Пул для роли lat-fast (12.12.2026, слово фаундера TG 106357/106361): роль садится не на одного провайдера, а на того,
 * у кого по общей картине квоты больше запаса и медленнее расход. Раньше lat-fast была привязана к OpenDesign, и когда
 * его квота кончалась, сессии получали отказ, хотя у ZAI почти всё свободно.
 */
import { describe, test, expect } from 'bun:test'
import { chooseProvider, type PoolMember } from './fast-pool.js'

const NOW = Date.parse('2026-12-12T00:00:00Z')
const H = 3_600_000

const od = (week: number, five = 0.03, over: Partial<PoolMember> = {}): PoolMember => ({
  provider: 'open-design', model: 'deepseek-v4.1-flash-eco', status: 'active',
  windows: [{ name: '5h', util: five, resetAt: NOW + 3 * H }, { name: 'week', util: week, resetAt: NOW + 80 * H }], ...over,
})
const zai = (week: number, five = 0.01, over: Partial<PoolMember> = {}): PoolMember => ({
  provider: 'zai', model: 'glm-5.3-flash', status: 'active',
  windows: [{ name: '5h', util: five, resetAt: NOW + 3 * H }, { name: 'week', util: week, resetAt: NOW + 100 * H }], ...over,
})

describe('chooseProvider: выбор провайдера для новой сессии быстрой роли', () => {
  test('у OpenDesign неделя почти кончилась, у ZAI свободно — выбирается ZAI', () => {
    const r = chooseProvider([od(0.98), zai(0.01)], { nowMs: NOW, seed: 's1' })
    expect(r?.provider).toBe('zai')
  })
  test('у OpenDesign запаса больше — выбирается OpenDesign', () => {
    const r = chooseProvider([od(0.20), zai(0.90)], { nowMs: NOW, seed: 's1' })
    expect(r?.provider).toBe('open-design')
  })
  test('провайдер исчерпан (exhausted) — не кандидат, даже если запас по числам «хороший»', () => {
    const r = chooseProvider([od(0.10, 0.03, { status: 'exhausted' }), zai(0.60)], { nowMs: NOW, seed: 's1' })
    expect(r?.provider).toBe('zai')
  })
  test('провайдер без измерений (unreadable/absent) не кандидат: «не измерено» ≠ «свободно»', () => {
    const r = chooseProvider([od(0.10, 0.03, { status: 'unreadable', windows: [] }), zai(0.60)], { nowMs: NOW, seed: 's1' })
    expect(r?.provider).toBe('zai')
  })
  test('окно в стене (≥ 0.99) — провайдер не кандидат', () => {
    const r = chooseProvider([zai(0.995), od(0.70)], { nowMs: NOW, seed: 's1' })
    expect(r?.provider).toBe('open-design')
  })
  test('никто не годен — null, без выдумки: вызывающий отдаёт честный отказ', () => {
    expect(chooseProvider([od(0.99, 0.03, { status: 'exhausted' }), zai(0.1, 0.01, { status: 'absent', windows: [] })], { nowMs: NOW, seed: 's' })).toBeNull()
    expect(chooseProvider([], { nowMs: NOW, seed: 's' })).toBeNull()
  })
  test('быстрый расход пятичасового окна учитывается: «упрётся до сброса» хуже «не упрётся»', () => {
    const hot = od(0.30, 0.50)   // 5ч уже 50%
    const r = chooseProvider([hot, zai(0.30, 0.05)], { nowMs: NOW, seed: 's', ratesByProvider: new Map([['open-design', { '5h': 0.40 }], ['zai', { '5h': 0.05 }]]) })
    expect(r?.provider).toBe('zai')
  })
  test('равные — решение детерминированно по номеру сессии (одна сессия не прыгает)', () => {
    const a = chooseProvider([od(0.30), zai(0.30)], { nowMs: NOW, seed: 'one' })
    const b = chooseProvider([od(0.30), zai(0.30)], { nowMs: NOW, seed: 'one' })
    expect(a?.provider).toBe(b?.provider)
  })
  test('результат называет причину и модель — для журнала и для отчёта о распределении', () => {
    const r = chooseProvider([od(0.98), zai(0.01)], { nowMs: NOW, seed: 's1' })
    expect(r?.model).toBe('glm-5.3-flash')
    expect(typeof r?.why).toBe('string')
  })
})

import { FastPoolPins, membersFromUnified } from './fast-pool.js'

describe('FastPoolPins: один выбор на сессию, живая сессия не переезжает', () => {
  test('первый выбор запоминается, второй вызов отдаёт тот же провайдер даже если расклад изменился', () => {
    const pins = new FastPoolPins()
    const first = pins.resolve('sess-1', () => ({ provider: 'open-design', model: 'deepseek-v4.1-flash-eco', why: 'a' }), NOW)
    const second = pins.resolve('sess-1', () => ({ provider: 'zai', model: 'glm-5.3-flash', why: 'b' }), NOW + H)
    expect(first?.provider).toBe('open-design')
    expect(second?.provider).toBe('open-design')
    expect(second?.pinned).toBe(true)
  })
  test('другая сессия выбирает заново', () => {
    const pins = new FastPoolPins()
    pins.resolve('sess-1', () => ({ provider: 'open-design', model: 'm', why: 'a' }), NOW)
    const r = pins.resolve('sess-2', () => ({ provider: 'zai', model: 'glm-5.3-flash', why: 'b' }), NOW)
    expect(r?.provider).toBe('zai')
    expect(r?.pinned).toBe(false)
  })
  test('выбор не нашёл провайдера — закрепления нет, следующий вызов пробует заново', () => {
    const pins = new FastPoolPins()
    expect(pins.resolve('s', () => null, NOW)).toBeNull()
    expect(pins.resolve('s', () => ({ provider: 'zai', model: 'm', why: 'x' }), NOW)?.provider).toBe('zai')
  })
  test('закрепление старше срока (12 ч) забывается: сессия, пришедшая через сутки, выбирает заново', () => {
    const pins = new FastPoolPins()
    pins.resolve('s', () => ({ provider: 'open-design', model: 'm', why: 'a' }), NOW)
    const r = pins.resolve('s', () => ({ provider: 'zai', model: 'm2', why: 'b' }), NOW + 13 * H)
    expect(r?.provider).toBe('zai')
  })
  test('без номера сессии закрепить нечего — выбор каждый раз свежий, без падения', () => {
    const pins = new FastPoolPins()
    expect(pins.resolve(null, () => ({ provider: 'zai', model: 'm', why: 'x' }), NOW)?.pinned).toBe(false)
  })
  test('закрепления переживают перезапуск (файл), рельса restart-is-seamless', () => {
    const { mkdtempSync } = require('fs'); const { tmpdir } = require('os'); const { join } = require('path')
    const path = join(mkdtempSync(join(tmpdir(), '__fp_')), 'fast-pool-pins.json')
    new FastPoolPins(path).resolve('s', () => ({ provider: 'zai', model: 'glm-5.3-flash', why: 'x' }), NOW)
    expect(new FastPoolPins(path).resolve('s', () => null, NOW + 1000)?.provider).toBe('zai')
  })
})

describe('membersFromUnified: участники пула из общей картины квоты', () => {
  const doc = { accounts: [
    { provider: 'open-design', account: 'a', status: 'active', windows: [{ name: '5h', usedFraction: 0.1, resetsAt: '2026-12-12T03:00:00Z' }, { name: 'week', usedFraction: 0.5, resetsAt: '2026-12-15T00:00:00Z' }] },
    { provider: 'open-design', account: 'b', status: 'exhausted', windows: [{ name: 'week', usedFraction: 1, resetsAt: '2026-12-14T00:00:00Z' }] },
    { provider: 'zai', account: 'zai-coding-plan', status: 'active', windows: [{ name: '5h', usedFraction: 0.01, resetsAt: '2026-12-12T03:22:00Z' }, { name: 'week', usedFraction: 0.01, resetsAt: '2026-12-16T09:00:00Z' }] },
    { provider: 'anthropic-x', account: 'z', status: 'active', windows: [] },
  ] }
  const cfg = [{ provider: 'open-design', model: 'deepseek-v4.1-flash-eco' }, { provider: 'zai', model: 'glm-5.3-flash' }]
  test('по одному участнику на провайдера из списка пула; чужие провайдеры не попадают', () => {
    const m = membersFromUnified(doc as any, cfg)
    expect(m.map(x => x.provider).sort()).toEqual(['open-design', 'zai'])
  })
  test('у провайдера с несколькими организациями берётся ЛУЧШАЯ живая: исчерпанная не прячет рабочую', () => {
    const od = membersFromUnified(doc as any, cfg).find(x => x.provider === 'open-design')!
    expect(od.status).toBe('active')
    expect(od.windows.find(w => w.name === 'week')!.util).toBe(0.5)
  })
  test('все организации провайдера исчерпаны — участник exhausted', () => {
    const d = { accounts: [{ provider: 'open-design', account: 'b', status: 'exhausted', windows: [{ name: 'week', usedFraction: 1, resetsAt: '2026-12-14T00:00:00Z' }] }] }
    expect(membersFromUnified(d as any, [cfg[0]!])[0]!.status).toBe('exhausted')
  })
  test('провайдера нет в картине вовсе — участник absent, не «свободен»', () => {
    expect(membersFromUnified({ accounts: [] } as any, [cfg[1]!])[0]!.status).toBe('absent')
  })
})

import { parsePoolConfig, parseRoleConfig } from './modules/fast-pool-door.js'
describe('parsePoolConfig: файл ~/.claude/fast-pool.json', () => {
  test('выключено по умолчанию: пустое, без enabled:true или без участников', () => {
    expect(parsePoolConfig({}).enabled).toBe(false)
    expect(parsePoolConfig({ enabled: true, roles: {} }).enabled).toBe(false)
    expect(parsePoolConfig({ enabled: false, roles: { 'lat-fast': { members: [{ provider: 'zai', model: 'm' }] } } }).enabled).toBe(false)
  })
  test('включено только при enabled:true и хотя бы одном валидном участнике; мусор отбрасывается', () => {
    const c = parsePoolConfig({ enabled: true, roles: { 'lat-fast': { members: [{ provider: 'zai', model: 'glm-5.3-flash' }, { provider: '', model: 'x' }, null, { provider: 'a' }] } } })
    expect(c.enabled).toBe(true)
    expect(c.roles['lat-fast'].members).toEqual([{ provider: 'zai', model: 'glm-5.3-flash' }])
  })
})

import { ratesByProviderFromSamples } from './fast-pool.js'
describe('ratesByProviderFromSamples: скорость расхода каждого провайдера пула из общего ряда замеров', () => {
  const t0 = Date.parse('2026-12-12T00:00:00Z')
  const line = (provider: string, ms: number, orgs: any[]) => JSON.stringify({ ts: new Date(ms).toISOString(), ms, provider, orgs })
  const text = [
    line('zai', t0, [{ name: 'zai-coding-plan', windows: [{ window: '5h', util: 0.10 }, { window: 'week', util: 0.10 }] }]),
    line('zai', t0 + 20 * 60_000, [{ name: 'zai-coding-plan', windows: [{ window: '5h', util: 0.30 }, { window: 'week', util: 0.11 }] }]),
    line('open-design', t0, [{ name: 'a', windows: [{ window: '5h', util: 0.10 }, { window: 'week', util: 0.50 }] }]),
    line('open-design', t0 + 20 * 60_000, [{ name: 'a', windows: [{ window: '5h', util: 0.12 }, { window: 'week', util: 0.50 }] }]),
  ].join('\n')
  test('доля окна в час по провайдеру: ZAI жжёт 5ч в 10 раз быстрее OpenDesign', () => {
    const r = ratesByProviderFromSamples(text, ['zai', 'open-design'], t0 + 20 * 60_000)
    expect(r.get('zai')!['5h']).toBeCloseTo(0.6, 2)          // +0.20 за 20 мин = 0.6 в час
    expect(r.get('open-design')!['5h']).toBeCloseTo(0.06, 2)  // +0.02 за 20 мин = 0.06 в час
  })
  test('у провайдера несколько организаций — берётся САМАЯ БЫСТРАЯ (осторожно), а не среднее', () => {
    const t = [
      line('open-design', t0, [{ name: 'a', windows: [{ window: '5h', util: 0.10 }] }, { name: 'b', windows: [{ window: '5h', util: 0.10 }] }]),
      line('open-design', t0 + 20 * 60_000, [{ name: 'a', windows: [{ window: '5h', util: 0.11 }] }, { name: 'b', windows: [{ window: '5h', util: 0.40 }] }]),
    ].join('\n')
    expect(ratesByProviderFromSamples(t, ['open-design'], t0 + 20 * 60_000).get('open-design')!['5h']).toBeCloseTo(0.9, 2)
  })
  test('нет ряда у провайдера — его нет в карте (честно «не знаю», а не «расхода нет»)', () => {
    expect(ratesByProviderFromSamples('', ['zai'], t0).has('zai')).toBe(false)
  })
})

describe('chooseProvider: ограничитель разгона нового участника (доля), пока скорость расхода неизвестна', () => {
  const t0 = Date.parse('2026-12-12T00:00:00Z')
  test('участник с maxShare 0.2 получает не больше ~20% новых сессий, остальное идёт на другого', () => {
    const members = [
      { provider: 'open-design', model: 'm1', status: 'active', windows: [{ name: '5h', util: 0.1, resetAt: t0 + 3 * H }, { name: 'week', util: 0.20, resetAt: t0 + 80 * H }] },
      { provider: 'zai', model: 'm2', status: 'active', maxShare: 0.2, windows: [{ name: '5h', util: 0.01, resetAt: t0 + 3 * H }, { name: 'week', util: 0.01, resetAt: t0 + 100 * H }] },
    ] as any
    const got = { 'open-design': 0, zai: 0 } as Record<string, number>
    for (let i = 0; i < 1000; i++) { const r = chooseProvider(members, { nowMs: t0, seed: 'sess-' + i }); if (r) got[r.provider]!++ }
    expect(got.zai! / 1000).toBeGreaterThan(0.12)
    expect(got.zai! / 1000).toBeLessThan(0.28)
  })
  test('если другой участник исчерпан, ограничитель не оставляет без места: берём единственного годного', () => {
    const members = [
      { provider: 'open-design', model: 'm1', status: 'exhausted', windows: [{ name: 'week', util: 1, resetAt: t0 + 80 * H }] },
      { provider: 'zai', model: 'm2', status: 'active', maxShare: 0.2, windows: [{ name: '5h', util: 0.01, resetAt: t0 + 3 * H }, { name: 'week', util: 0.01, resetAt: t0 + 100 * H }] },
    ] as any
    for (let i = 0; i < 50; i++) expect(chooseProvider(members, { nowMs: t0, seed: 's' + i })?.provider).toBe('zai')
  })
  test('без maxShare поведение прежнее (никаких долей)', () => {
    const members = [
      { provider: 'open-design', model: 'm1', status: 'active', windows: [{ name: '5h', util: 0.1, resetAt: t0 + 3 * H }, { name: 'week', util: 0.98, resetAt: t0 + 80 * H }] },
      { provider: 'zai', model: 'm2', status: 'active', windows: [{ name: '5h', util: 0.01, resetAt: t0 + 3 * H }, { name: 'week', util: 0.01, resetAt: t0 + 100 * H }] },
    ] as any
    expect(chooseProvider(members, { nowMs: t0, seed: 'x' })?.provider).toBe('zai')
  })
})

// ── 12.12.2026, слово фаундера TG 106732: имя lat-fast ОДНО, а модель за ним запоминается при рождении сессии ──
describe('FastPoolPins.seed + срок закрепления: живые остаются на старой модели, новые рождаются на новой', () => {
  test('seed записывает закрепление только тем, у кого его нет, и не перетирает чужое', () => {
    const pins = new FastPoolPins()
    pins.resolve('has', () => ({ provider: 'zai', model: 'glm', why: 'x' }), NOW)
    const added = pins.seed(['has', 'a', 'b', 'a'], { provider: 'anthropic', model: 'claude-haiku-5-5', why: 'grandfathered' }, NOW)
    expect(added).toBe(2)
    expect(pins.resolve('has', () => null, NOW + 1)?.provider).toBe('zai')
    expect(pins.resolve('a', () => ({ provider: 'anthropic', model: 'claude-sonnet-5-5', why: 'new' }), NOW + 1)?.model).toBe('claude-haiku-5-5')
  })
  test('сессия не из списка рождается на новой модели', () => {
    const pins = new FastPoolPins()
    pins.seed(['old'], { provider: 'anthropic', model: 'claude-haiku-5-5', why: 'grandfathered' }, NOW)
    const r = pins.resolve('fresh', () => ({ provider: 'anthropic', model: 'claude-sonnet-5-5', why: 'fixed' }), NOW)
    expect(r?.model).toBe('claude-sonnet-5-5')
    expect(pins.resolve('fresh', () => null, NOW + H)?.model).toBe('claude-sonnet-5-5')
  })
  test('срок закрепления задаётся: при 7 сутках сессия через 13 ч всё ещё на старой модели', () => {
    const pins = new FastPoolPins()
    pins.seed(['old'], { provider: 'anthropic', model: 'claude-haiku-5-5', why: 'g' }, NOW)
    const week = 7 * 24 * H
    expect(pins.resolve('old', () => ({ provider: 'anthropic', model: 'claude-sonnet-5-5', why: 'n' }), NOW + 13 * H, week)?.model).toBe('claude-haiku-5-5')
    expect(pins.resolve('old', () => ({ provider: 'anthropic', model: 'claude-sonnet-5-5', why: 'n' }), NOW + week + H, week)?.model).toBe('claude-sonnet-5-5')
  })
  test('seed переживает перезапуск (файл)', () => {
    const { mkdtempSync } = require('fs'); const { tmpdir } = require('os'); const { join } = require('path')
    const path = join(mkdtempSync(join(tmpdir(), '__fp_')), 'pins.json')
    new FastPoolPins(path).seed(['old'], { provider: 'anthropic', model: 'claude-haiku-5-5', why: 'g' }, NOW)
    expect(new FastPoolPins(path).resolve('old', () => null, NOW + 1000, 7 * 24 * H)?.model).toBe('claude-haiku-5-5')
  })
})

describe('parsePoolConfig: роли, fixed и grandfather', () => {
  test('fixed включает роль без списка участников и без проверки квоты', () => {
    const c = parsePoolConfig({ enabled: true, roles: { 'lat-standard': { fixed: { provider: 'codex', model: 'gpt-6.2-sol' } } } })
    expect(c.enabled).toBe(true)
    expect(c.roles['lat-standard'].fixed).toEqual({ provider: 'codex', model: 'gpt-6.2-sol' })
  })
  test('fixed без модели — мусор: роль не годится, пул выключен', () => {
    const c = parsePoolConfig({ enabled: true, roles: { 'lat-ultra': { fixed: { provider: 'codex' } } } })
    expect(c.enabled).toBe(false)
  })
  test('grandfather: список сессий и модель, мусор в списке отбрасывается; срок в сутках → мс', () => {
    const rc = parseRoleConfig({ pinTtlDays: 7, fixed: { provider: 'codex', model: 'gpt-6.3-astra' },
      grandfather: { provider: 'anthropic', model: 'claude-opus-5-5', sessions: ['a', '', 5, 'b'] } })
    expect(rc.grandfather).toEqual({ provider: 'anthropic', model: 'claude-opus-5-5', sessions: ['a', 'b'] })
    expect(rc.pinTtlMs).toBe(7 * 24 * 3_600_000)
  })
  test('срок по умолчанию не задан (остаётся 12 ч)', () => {
    expect(parseRoleConfig({ members: [{ provider: 'zai', model: 'm' }] }).pinTtlMs).toBeUndefined()
  })
})

test('lat-fast keeps its original session model beyond the configured pool TTL and restart', () => {
  const { mkdtempSync } = require('fs')
  const path = mkdtempSync(require('path').join(require('os').tmpdir(), 'lat-fast-')) + '/pins.json'
  const role = { pinTtlDays: 7, fixed: { provider: 'open-design', model: 'flash' } }
  const { roles } = parsePoolConfig({ enabled: true, roles: { 'lat-fast': role, other: role } })
  expect(roles.other.pinTtlMs).toBe(7 * 24 * H)
  const old = { provider: 'anthropic', model: 'haiku', why: 'fixed' }
  new FastPoolPins(path).resolve('lat-fast:s', () => old, NOW)
  const pins = new FastPoolPins(path)
  const resolve = (id: string) => pins.resolve(id, () => ({ ...role.fixed, why: 'fixed' }), NOW + 365 * 24 * H, roles['lat-fast'].pinTtlMs)
  expect(resolve('lat-fast:s')?.model).toBe('haiku')
  expect(resolve('lat-fast:new')?.model).toBe('flash')
})
