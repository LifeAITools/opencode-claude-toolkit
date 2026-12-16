/**
 * Tests: role pool door (/pool/role) — assignment of ANY model to a lat role, per machine (12.12.2026).
 *
 * Covers: the roles file shape, pins keyed by role+session (one session can hold two role models),
 * grandfather seeding of live sessions of the OLD model (founder TG 106828: no cold rewrite on a switch),
 * and the refuse-to-guess cases (unknown role / pool off).
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { createFastPoolDoorModule, importLegacyPins, parsePoolConfig, parseRoleConfig, pinKey, _setPoolPathsForTest, _setRolesAuditPathForTest } from '../src/modules/fast-pool-door.js'
import { FastPoolPins } from '../src/fast-pool.js'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'pool-door-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const cfgFile = (obj: unknown) => { const p = join(dir, 'pool.json'); writeFileSync(p, JSON.stringify(obj)); return p }
const get = async (pins: string, query: string) => {
  const mod = createFastPoolDoorModule()
  const route = mod.routes.find(r => r.path === '/pool/role')!
  const res = await route.handler(new Request('http://x/pool/role?' + query), { requestIP: () => null } as any)
  return res.json() as Promise<any>
}

describe('roles config', () => {
  test('enabled requires the flag AND at least one usable role', () => {
    expect(parsePoolConfig({ roles: { 'lat-fast': { fixed: { provider: 'a', model: 'm' } } } }).enabled).toBe(false)
    expect(parsePoolConfig({ enabled: true, roles: {} }).enabled).toBe(false)
    expect(parsePoolConfig({ enabled: true, roles: { 'lat-fast': {} } }).enabled).toBe(false)
    const ok = parsePoolConfig({ enabled: true, roles: { 'lat-standard': { fixed: { provider: 'codex', model: 'gpt-6.2-sol' } } } })
    expect(ok.enabled).toBe(true)
    expect(ok.roles['lat-standard'].fixed).toEqual({ provider: 'codex', model: 'gpt-6.2-sol' })
  })
  test('members/grandfather/ttl parse as before (one role at a time)', () => {
    const rc = parseRoleConfig({ members: [{ provider: 'open-design', model: 'deepseek-v4.1-flash-eco-od', maxShare: 0.5 }, { provider: 'zai' }], grandfather: { provider: 'anthropic', model: 'claude-haiku-5-5', sessions: ['s1', '', 3] }, pinTtlDays: 7 })
    expect(rc.members).toEqual([{ provider: 'open-design', model: 'deepseek-v4.1-flash-eco-od', maxShare: 0.5 }])
    expect(rc.grandfather).toEqual({ provider: 'anthropic', model: 'claude-haiku-5-5', sessions: ['s1'] })
    expect(rc.pinTtlMs).toBe(7 * 24 * 3_600_000)
    expect(parseRoleConfig({ pinTtlDays: 40 }).pinTtlMs).toBeUndefined()
  })
})

describe('pins keyed by role + session', () => {
  test('pinKey separates roles of one session', () => { expect(pinKey('lat-fast', 's')).toBe('lat-fast:s') })
  test('legacy single-role store migrates once, keeping its timestamps', () => {
    const legacy = join(dir, 'fast-pool-pins.json')
    writeFileSync(legacy, JSON.stringify({ version: 1, pins: { s1: { provider: 'anthropic', model: 'claude-haiku-5-5', why: 'grandfathered', at: 1000 } } }))
    const pins = new FastPoolPins(join(dir, 'role-pool-pins.json'))
    expect(importLegacyPins(pins, join(dir, 'role-pool-pins.json'), legacy)).toBe(1)
    const doc = JSON.parse(readFileSync(join(dir, 'role-pool-pins.json'), 'utf8'))
    expect(doc.pins['lat-fast:s1']).toMatchObject({ model: 'claude-haiku-5-5', at: 1000 })
    expect(importLegacyPins(pins, join(dir, 'role-pool-pins.json'), legacy)).toBe(0)
  })
})

describe('door answer', () => {
  test('new session of a role gets the assigned model once and then stays pinned to it', async () => {
    const cfg = cfgFile({ enabled: true, roles: { 'lat-standard': { fixed: { provider: 'codex', model: 'gpt-6.2-sol' } } } })
    _setPoolPathsForTest(cfg, join(dir, 'pins.json'))
    expect(await get(join(dir, 'pins.json'), 'role=lat-standard&session=new1')).toMatchObject({ enabled: true, role: 'lat-standard', model: 'gpt-6.2-sol', pinned: false })
    _setPoolPathsForTest(cfg, join(dir, 'pins.json'))
    expect(await get(join(dir, 'pins.json'), 'role=lat-standard&session=new1')).toMatchObject({ model: 'gpt-6.2-sol', pinned: true, why: 'pin' })
  })

  test('a live session of the OLD model is grandfathered: it keeps its model, a newborn gets the new one', async () => {
    const cfg = cfgFile({ enabled: true, roles: { 'lat-standard': {
      fixed: { provider: 'codex', model: 'gpt-6.2-sol' },
      grandfather: { provider: 'anthropic', model: 'claude-sonnet-5-5', sessions: ['old1'] },
    } } })
    _setPoolPathsForTest(cfg, join(dir, 'pins2.json'))
    expect(await get(join(dir, 'pins2.json'), 'role=lat-standard&session=old1')).toMatchObject({ model: 'claude-sonnet-5-5', pinned: true, why: 'pin' })
    expect(await get(join(dir, 'pins2.json'), 'role=lat-standard&session=new2')).toMatchObject({ model: 'gpt-6.2-sol' })
  })

  test('one session under two roles keeps two different models', async () => {
    const cfg = cfgFile({ enabled: true, roles: {
      'lat-standard': { fixed: { provider: 'codex', model: 'gpt-6.2-sol' } },
      'lat-ultra': { fixed: { provider: 'codex', model: 'gpt-6.3-astra' } },
    } })
    _setPoolPathsForTest(cfg, join(dir, 'pins3.json'))
    expect((await get(join(dir, 'pins3.json'), 'role=lat-standard&session=same')).model).toBe('gpt-6.2-sol')
    expect((await get(join(dir, 'pins3.json'), 'role=lat-ultra&session=same')).model).toBe('gpt-6.3-astra')
    expect((await get(join(dir, 'pins3.json'), 'role=lat-ultra&session=same')).model).toBe('gpt-6.3-astra')
  })

  test('unknown role and a disabled pool say so instead of guessing', async () => {
    const cfg = cfgFile({ enabled: true, roles: { 'lat-fast': { fixed: { provider: 'anthropic', model: 'claude-sonnet-5-5' } } } })
    _setPoolPathsForTest(cfg, join(dir, 'pins4.json'))
    expect(await get(join(dir, 'pins4.json'), 'role=lat-guru&session=s')).toMatchObject({ enabled: false, role: 'lat-guru' })
    _setPoolPathsForTest(cfgFile({ enabled: false, roles: {} }), join(dir, 'pins5.json'))
    expect(await get(join(dir, 'pins5.json'), 'role=lat-fast&session=s')).toMatchObject({ enabled: false })
  })
})

test('read-only model facts never seed or create a pin and respect old sessions', async () => {
  const path = join(dir, 'facts-pins.json')
  const cfg = cfgFile({ enabled: true, roles: { 'lat-fast': {
    fixed: { provider: 'open-design', model: 'deepseek-v4.1-flash-eco-od' },
    grandfather: { sessions: ['old'], provider: 'anthropic', model: 'claude-haiku-5-5' },
  } } })
  writeFileSync(path, '{"pins":{}}')
  _setPoolPathsForTest(cfg, path)
  const route = createFastPoolDoorModule().routes.find(r => r.path === '/model-facts')!
  const read = async (q: string) => (await route.handler(new Request('http://x/model-facts?' + q), {} as any)).json() as Promise<any>
  expect(await read('inputLimit=920000')).toMatchObject({ checkpointAt: 855600, handoverAt: 874000 })
  expect((await read('')).models.length).toBeGreaterThan(20)
  expect(await read('name=lat-fast&session=old')).toMatchObject({ provider: 'anthropic', pinned: false })
  expect(await read('name=lat-fast&session=new')).toMatchObject({ provider: 'open-design', pinned: false })
  expect(readFileSync(path, 'utf8')).toBe('{"pins":{}}')
  await get(path, 'role=lat-fast&session=new')
  const original = readFileSync(path, 'utf8')
  expect(await read('name=lat-fast&session=old')).toMatchObject({ provider: 'anthropic', pinned: true })
  expect(await read('name=lat-fast&session=new')).toMatchObject({ provider: 'open-design', pinned: true })
  expect(readFileSync(path, 'utf8')).toBe(original)
  expect(await read('name=kiberos-go-spark/muse-spark-1.3-contributor')).toMatchObject({ cacheLifetime: { minutes: 30 } })
  expect(await read('name=kiberos-go-kimi/kimi-k3.1-pro-go')).toMatchObject({ cacheLifetime: null })
})

test('role effort follows the chosen Codex backend, including retries, never the previous pin', async () => {
  const pins = join(dir, 'effort.json')
  const cfg = cfgFile({enabled:true, roles:{'lat-guru':{
    fixed:{provider:'codex',model:'gpt-6.3-astra',effort:'high'},
    grandfather:{provider:'anthropic',model:'previous',sessions:['old']}
  }}})
  _setPoolPathsForTest(cfg, pins)
  expect((await get(pins, 'role=lat-guru&session=old')).effort).toBeUndefined()
  for (let i=0;i<2;i++) expect((await get(pins, 'role=lat-guru&session=new')).effort).toBe('high')
})

// ── /admin/roles: удалённый просмотр и правка «роль → модель» (слово фаундера 16.12.2026, TG 109093) ──
describe('/admin/roles', () => {
  const route = (method: string) => createFastPoolDoorModule().routes.find(r => r.path === '/admin/roles' && r.method === method)!
  const call = async (method: string, body?: unknown, query = '') => {
    const res = await route(method).handler(new Request('http://x/admin/roles' + query, {
      method, headers: { 'content-type': 'application/json', 'x-changed-by': 'test-agent' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), {} as any)
    return { status: res.status, body: await res.json() as any }
  }
  const setup = () => {
    const cfg = cfgFile({ enabled: true, roles: {
      'lat-standard': { fixed: { provider: 'codex', model: 'gpt-6.3-astra', effort: 'medium' }, grandfather: { provider: 'anthropic', model: 'claude-sonnet-5-5', sessions: ['g1'] }, pinTtlDays: 7 },
      'lat-fast': { fixed: { provider: 'open-design', model: 'deepseek-v4.1-flash-eco-od' } },
    } })
    const pins = join(dir, 'roles-pins.json')
    _setPoolPathsForTest(cfg, pins)
    _setRolesAuditPathForTest(join(dir, 'roles-audit.jsonl'))
    return { cfg, pins }
  }

  test('GET lists every role with its model for NEW sessions and counts live pins, read-only', async () => {
    const { cfg, pins } = setup()
    await get(pins, 'role=lat-standard&session=live1')
    const before = readFileSync(cfg, 'utf8')
    const r = await call('GET')
    expect(r.status).toBe(200)
    expect(r.body.enabled).toBe(true)
    expect(r.body.roles['lat-standard']).toMatchObject({ forNewSessions: { provider: 'codex', model: 'gpt-6.3-astra', effort: 'medium' }, livePins: 2, grandfathered: 1 }) // live1 + grandfathered g1, seeded on the first decision
    expect(r.body.roles['lat-fast'].forNewSessions).toEqual({ provider: 'open-design', model: 'deepseek-v4.1-flash-eco-od' })
    expect(readFileSync(cfg, 'utf8')).toBe(before)
  })

  test('POST switches NEW sessions only: a pinned live session keeps its old model', async () => {
    const { cfg, pins } = setup()
    expect((await get(pins, 'role=lat-standard&session=live1')).model).toBe('gpt-6.3-astra')
    const r = await call('POST', { role: 'lat-standard', provider: 'anthropic', model: 'claude-sonnet-5-5', reason: 'codex week out' })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ ok: true, role: 'lat-standard', before: { provider: 'codex', model: 'gpt-6.3-astra' }, after: { provider: 'anthropic', model: 'claude-sonnet-5-5' } })
    expect((await get(pins, 'role=lat-standard&session=live1')).model).toBe('gpt-6.3-astra')
    expect((await get(pins, 'role=lat-standard&session=brand-new')).model).toBe('claude-sonnet-5-5')
    const saved = JSON.parse(readFileSync(cfg, 'utf8'))
    // the rest of the role (grandfather, ttl) and other roles are untouched
    expect(saved.roles['lat-standard'].grandfather.sessions).toEqual(['g1'])
    expect(saved.roles['lat-standard'].pinTtlDays).toBe(7)
    expect(saved.roles['lat-standard'].fixed).toEqual({ provider: 'anthropic', model: 'claude-sonnet-5-5' })
    expect(saved.roles['lat-fast'].fixed.model).toBe('deepseek-v4.1-flash-eco-od')
  })

  test('every change is journalled with who, why, before and after', async () => {
    setup()
    await call('POST', { role: 'lat-fast', provider: 'anthropic', model: 'claude-haiku-5-5', reason: 'od out' })
    const lines = readFileSync(join(dir, 'roles-audit.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ role: 'lat-fast', by: 'test-agent', reason: 'od out', before: { model: 'deepseek-v4.1-flash-eco-od' }, after: { model: 'claude-haiku-5-5' } })
    expect(typeof lines[0].at).toBe('string')
  })

  test('refuses a model the proxy does not know, an unknown role, a missing reason and a bad effort — file untouched', async () => {
    const { cfg } = setup()
    const before = readFileSync(cfg, 'utf8')
    expect((await call('POST', { role: 'lat-standard', provider: 'anthropic', model: 'claude-nonexistent-9', reason: 'x' })).status).toBe(400)
    expect((await call('POST', { role: 'lat-nobody', provider: 'anthropic', model: 'claude-sonnet-5-5', reason: 'x' })).status).toBe(404)
    expect((await call('POST', { role: 'lat-standard', provider: 'anthropic', model: 'claude-sonnet-5-5' })).status).toBe(400)
    expect((await call('POST', { role: 'lat-standard', provider: 'codex', model: 'gpt-6.3-astra', effort: 'turbo', reason: 'x' })).status).toBe(400)
    expect(readFileSync(cfg, 'utf8')).toBe(before)
  })

  test('GET ?audit=N returns the latest changes', async () => {
    setup()
    await call('POST', { role: 'lat-fast', provider: 'anthropic', model: 'claude-haiku-5-5', reason: 'a' })
    await call('POST', { role: 'lat-fast', provider: 'open-design', model: 'deepseek-v4.1-flash-eco-od', reason: 'b' })
    const r = await call('GET', undefined, '?audit=1')
    expect(r.body.audit).toHaveLength(1)
    expect(r.body.audit[0].reason).toBe('b')
  })
})
