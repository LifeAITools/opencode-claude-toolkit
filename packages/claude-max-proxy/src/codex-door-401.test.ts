/**
 * Дверь Codex, когда поставщик отзывает ключ раньше календарного срока (12.12.2026, смена плана ChatGPT: 103 отказа
 * за полчаса). Проверяется САМА ДВЕРЬ с поддельным поставщиком, без сети: сколько раз она обновила ключ и сколько
 * раз повторила запрос. Главное — не тратить одноразовый ключ обновления зря.
 */
import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodexDecisions } from './codex-decisions'
import { CodexAuthError } from './codex-token'
import { CodexBirthRegistry, serveCodexRequest, providerReceipt, type CodexDeps } from './modules/codex-door'

const auth = (token: string) => ({ accessToken: token, refreshToken: 'r', idToken: 'i', expiresAt: 9e9, accountId: 'acc-1', email: 'a@x' }) as any
const SSE_OK = [
  'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","status":"in_progress"}}\n\n',
  'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"type":"message","id":"m1","role":"assistant","content":[]},"output_index":0}\n\n',
  'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"ok","output_index":0,"content_index":0,"item_id":"m1"}\n\n',
  'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[{"type":"message","id":"m1","role":"assistant","content":[{"type":"output_text","text":"ok"}]}],"usage":{"input_tokens":10,"output_tokens":1,"input_tokens_details":{"cached_tokens":0}}}}\n\n',
].join('')
const expired = () => new Response(JSON.stringify({ error: { message: 'Your authentication token has expired. Please try refreshing it.', code: 'token_expired' }, status: 401 }), { status: 401 })
const ok = () => new Response(SSE_OK, { status: 200, headers: { 'content-type': 'text/event-stream' } })

function setup(responses: Array<() => Response>, forceRefresh: (failed: string) => Promise<any>) {
  const events: any[] = []; const seenAuth: string[] = []; const seenAccount: string[] = []
  let call = 0
  const deps: CodexDeps = {
    config: { codexUpstreamUrl: 'https://up.test', codexOauthTokenUrl: 'x', codexOauthClientId: 'c', codexOriginator: 'o', codexUserAgent: 'u', codexDefaultEffort: 'medium' as any, codexMaxConcurrent: 8, goRewriteGuardMarker: '[%x%]' },
    models: ['gpt-6.2-sol'],
    emit: (e) => events.push(e),
    tokens: { get: async () => auth('old-token'), forceRefresh } as any,
    births: { has: () => true, add: () => {}, armOf: () => 'off' as const, setArm: () => {}, nameOf: () => undefined },
    quotaPath: join(mkdtempSync(join(tmpdir(), 'cq-')), 'q.json'),
    usageLedgerDir: mkdtempSync(join(tmpdir(), 'cu-')),
    fetchImpl: (async (_u: any, init: any) => { seenAuth.push(init.headers.authorization); seenAccount.push(init.headers['chatgpt-account-id']); return responses[Math.min(call++, responses.length - 1)]!() }) as any,
  }
  return { deps, events, seenAuth, seenAccount }
}
const body = { model: 'gpt-6.2-sol', max_tokens: 50, stream: true, messages: [{ role: 'user', content: 'hi' }] } as any

describe('дверь Codex: 401 token_expired', () => {
  test('обновляет ключ ОДИН раз и повторяет запрос с НОВЫМ ключом и новым аккаунтом', async () => {
    let refreshed = 0
    const s = setup([expired, ok], async (failed) => { refreshed++; expect(failed).toBe('old-token'); return { ...auth('new-token'), accountId: 'acc-NEW' } })
    const r = await serveCodexRequest(body, { sessionId: 's1' }, s.deps)
    expect(r.status).toBe(200)
    expect(refreshed).toBe(1)
    expect(s.seenAuth).toEqual(['Bearer old-token', 'Bearer new-token'])
    expect(s.seenAccount).toEqual(['acc-1', 'acc-NEW'])
    expect(s.events.some(e => e.kind === 'CODEX_TOKEN_REFRESHED')).toBe(true)
  })

  test('обычный 401 с другим текстом ключ НЕ обновляет (иначе чужая ошибка сожжёт одноразовый ключ)', async () => {
    let refreshed = 0
    const s = setup([() => new Response(JSON.stringify({ error: { message: 'Unauthorized: bad account header' } }), { status: 401 })], async () => { refreshed++; return auth('x') })
    const r = await serveCodexRequest(body, { sessionId: 's1' }, s.deps)
    expect(r.status).toBe(401)
    expect(refreshed).toBe(0)
    expect(s.seenAuth).toHaveLength(1)
  })

  test('обновить не вышло: вызывающий получает ОТКАЗ поставщика как есть, один запрос, понятное событие', async () => {
    const s = setup([expired], async () => { throw new CodexAuthError('refresh failed', 'refresh_failed', 400) })
    const r = await serveCodexRequest(body, { sessionId: 's1' }, s.deps)
    expect(r.status).toBe(401)
    expect(s.seenAuth).toHaveLength(1)                         // повторять запрос с тем же ключом нет смысла
    expect(s.events.some(e => e.kind === 'CODEX_TOKEN_FAILED')).toBe(true)
  })

  test('после обновления поставщик всё равно отказал: повтор ОДИН, не цикл', async () => {
    let refreshed = 0
    const s = setup([expired, expired, expired], async () => { refreshed++; return auth('new-token') })
    const r = await serveCodexRequest(body, { sessionId: 's1' }, s.deps)
    expect(r.status).toBe(401)
    expect(refreshed).toBe(1)
    expect(s.seenAuth).toHaveLength(2)
  })

  test('исправный поставщик: ключ не трогается', async () => {
    let refreshed = 0
    const s = setup([ok], async () => { refreshed++; return auth('x') })
    expect((await serveCodexRequest(body, { sessionId: 's1' }, s.deps)).status).toBe(200)
    expect(refreshed).toBe(0)
  })
})

test('DSH lineage, session header and translated head survive concurrent birth and restart', async () => {
  const { deps, events } = setup([ok], async () => auth('unused'))
  const dir = mkdtempSync(join(tmpdir(), 'lineage-'))
  const registry = join(dir, 'registry.json')
  const sessionId = 'session-alpha'
  const id = createHash('sha256').update(sessionId).digest('hex').slice(0, 32)
  const file = join(dir, id + '.json')
  const trunk = 'a'.repeat(32)
  writeFileSync(file, JSON.stringify({ trunk, parent: null }))
  deps.lineageDir = dir
  deps.births = new CodexBirthRegistry(registry)
  deps.config.codexSharedSessionPercent = 100
  deps.config.codexSharedBuckets = 3
  const headers: string[] = []
  deps.fetchImpl = (async (_url, init) => {
    headers.push(new Headers(init?.headers).get('session_id')!)
    return ok()
  }) as typeof fetch
  const send = async (system = 'stable') => {
    const response = await serveCodexRequest({ ...body, system }, { sessionId }, deps)
    expect(response.status).toBe(200)
    await response.text()
  }
  await Promise.all([send(), send()])
  deps.births = new CodexBirthRegistry(registry)
  deps.sharedLoad = undefined
  deps.config.codexSharedSessionPercent = 0
  writeFileSync(file, JSON.stringify({ trunk: 'b'.repeat(32), parent: null }))
  await send()
  await send('changed')
  expect(headers[0]).toMatch(/^shared:gpt-6\.2-sol:[a-f0-9]{8}:0$/)
  expect(new Set(headers).size).toBe(1)
  expect(deps.births.headOf?.(sessionId)?.trunk).toBe(trunk)
  expect(events.filter(e => e.kind === 'CODEX_REQUEST').map(e => e.headChanged)).toEqual([false, false, false, true])
})

test('cold risk is denied before fetch, no birth or bucket charge, one grant, honest buffered meter', async () => {
  const { deps, seenAuth, events } = setup([() => new Response(SSE_OK.replace('"input_tokens":10', '"input_tokens":117318').replace('"cached_tokens":0', '"cached_tokens":114506'))], async () => auth('unused'))
  const dir = deps.usageLedgerDir
  const sessionId = 'validator'
  const path = join(dir, 'births.json')
  deps.births = new CodexBirthRegistry(path)
  deps.consentPath = join(dir, 'grant.json')
  deps.decisionPath = join(dir, 'decisions.jsonl')
  let now = Date.now()
  deps.now = () => now
  const send = (text: string, system = 'stable') => serveCodexRequest({
    ...body, system, stream: false, messages: [{ role: 'user', content: text }],
  }, { sessionId }, deps)
  const large = 'word '.repeat(74000)
  const deny = await send(large)
  expect(deny.status).toBe(400)
  expect((await deny.json() as any).error.message).toMatch(/^Cache guard:/)
  expect(deps.births.has(sessionId)).toBe(false)
  expect(seenAuth).toHaveLength(0)
  expect(deps.sharedLoad?.snapshot().hits).toEqual([])
  writeFileSync(deps.consentPath, JSON.stringify({ validator: { grantedAt: now, ttlMs: 3600000 } }))
  expect((await send(large)).status).toBe(200)
  expect(deps.recent?.get(sessionId)?.freshIn).toBe(2812)
  expect(deps.recent?.get(sessionId)?.cachedIn).toBe(114506)
  expect(deps.recent?.get(sessionId)?.provider).toMatchObject({http:200,input:117318,cached:114506,responseId:'resp_1'})
  expect(deps.births.headOf?.(sessionId)).toBeDefined()
  expect((await send(large)).status).toBe(200)
  expect((await send(large, 'different')).status).toBe(400)
  expect((await send('x' + large)).status).toBe(400)
  expect((await send(large + 'x'.repeat(200000))).status).toBe(400)
  // 14 Dec, validator: same head and a 36m28s gap, including a proxy restart.
  now += 2188_000
  deps.recent = undefined
  deps.births = new CodexBirthRegistry(path)
  expect((await send(large)).status).toBe(400)
  expect(events.at(-1)).toMatchObject({ kind: 'CODEX_COLD_BLOCKED', reason: 'idle', idleMs: 2188_000 })
  expect(seenAuth).toHaveLength(2)
  const decisions = readFileSync(deps.decisionPath, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  expect(decisions.map(d => d.decision)).toEqual(['blocked', 'approved', 'blocked', 'blocked', 'blocked', 'blocked'])
  expect(decisions.at(-1).reason).toBe('idle')
})

test('streamed turn with continuing history and small append passes, model switch is stopped', async () => {
  const { deps, seenAuth } = setup([ok], async () => auth('unused'))
  const sessionId = 'root'
  deps.births = new CodexBirthRegistry(join(deps.usageLedgerDir, 'births.json'))
  deps.models.push('second')
  const history = [{ role: 'user', content: 'a'.repeat(160000) }]
  const first = await serveCodexRequest({ ...body, messages: history }, { sessionId }, deps)
  await first.text()
  const messages = [...history, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'x'.repeat(20000) }]
  const next = await serveCodexRequest({ ...body, messages }, { sessionId }, deps)
  await next.text()
  expect(next.status).toBe(200)
  expect((await serveCodexRequest({ ...body, model: 'second', messages }, { sessionId }, deps)).status).toBe(400)
  expect(seenAuth).toHaveLength(2)
})

test('legacy warm turn compares only new tail, but still guards large tool output and idle', async () => {
  const { assessCodexInput } = await import('./codex-cold-guard')
  const now = Date.now()
  const previous = { model: 'sol', at: new Date(now - 970).toISOString(), freshIn: 21746,
    cachedIn: 120873, toolsHash: 'tools', instrHash: 'head', sessionId: 'legacy',
    out: 127, reasoning: null, weekPct: null, weekResetAt: null }
  const input = [{ role: 'user', content: 'a'.repeat(698000) }, { type: 'function_call' },
    { type: 'function_call_output', output: 'ok' }]
  const current = { ...previous, input, account: 'a', name: 'legacy', headDigest: 'digest', now, known: true, headBytes: 2400 }
  expect(assessCodexInput(current, previous).predictedFresh).toBeLessThan(100)
  expect(assessCodexInput({ ...current, now: now + 2188000 }, previous).predictedFresh).toBeGreaterThan(50000)
  input[2]!.output = 'x'.repeat(200000)
  expect(assessCodexInput(current, previous).risk).toEqual(['large_append'])
})

test('first input preview uses final Codex guard units and inclusive limit', async () => {
  const { firstInputGuard } = await import('./codex-cold-guard')
  expect(firstInputGuard(175000)).toEqual({ version: 1, bytes: 175000, estimatedTokens: 50000, limitInclusive: 50000 })
  expect(firstInputGuard(621119)?.estimatedTokens).toBe(177463)
  for (const n of [0, -1, NaN, Infinity, 4.5]) expect(firstInputGuard(n)).toBeUndefined()
})

test('full rollout keeps control/off and long-lived bindings, including after a restart', async () => {
  const { deps } = setup([ok], async () => auth('unused'))
  const registry = join(deps.usageLedgerDir, 'registry.json')
  const old = new CodexBirthRegistry(registry, () => Date.now() - 60 * 86400_000)
  old.setArm('control', 'control')
  old.setArm('off', 'off')
  old.setArm('existing', 'shared', 'shared:gpt-6.2-sol:12345678:2')
  deps.births = new CodexBirthRegistry(registry)
  deps.config.codexSharedSessionPercent = 100
  const headers: string[] = []
  deps.fetchImpl = (async (_url, init) => {
    headers.push(new Headers(init?.headers).get('session_id')!)
    return ok()
  }) as typeof fetch
  for (const sessionId of ['control','off','existing','root','child','large']) {
    const req = sessionId === 'large' ? {...body, messages: [{role:'user', content:'w'.repeat(125000)}]} : body
    const response = await serveCodexRequest(req, { sessionId }, deps)
    expect(response.status).toBe(200)
    await response.text()
  }
  expect(headers.slice(0, 3)).toEqual(['control','off','shared:gpt-6.2-sol:12345678:2'])
  expect(headers[3]).toMatch(/^shared:gpt-6\.2-sol:/)
  expect(headers[4]).toBe(headers[3])
  expect(headers[5]).toBe(headers[3])
  expect(deps.recent?.get('child')?.placement?.candidates[0].exact).toBe(true)
})

test('unexpected provider write stops only the affected session across restart until one grant', async () => {
  const surprise = () => new Response(SSE_OK.replace('"input_tokens":10', '"input_tokens":50000'))
  const { deps, seenAuth } = setup([surprise, ok], async () => auth('unused'))
  deps.config.codexSharedSessionPercent = 100
  deps.consentPath = join(deps.usageLedgerDir,'consent.json')
  const registry = join(deps.usageLedgerDir,'registry.json')
  deps.births = new CodexBirthRegistry(registry)
  const send = async (sessionId: string) => {
    const res = await serveCodexRequest({...body, stream:false}, {sessionId}, deps)
    return { status:res.status, text:await res.text() }
  }
  expect((await send('affected')).status).toBe(200)
  deps.recent = undefined
  deps.births = new CodexBirthRegistry(registry)
  expect((await send('affected')).text).toContain('previous_unexpected_large_fresh')
  expect((await send('sibling')).status).toBe(200)
  expect((await send('affected')).status).toBe(400)
  expect(seenAuth).toHaveLength(2)
  writeFileSync(deps.consentPath, JSON.stringify({affected:{grantedAt:Date.now(),ttlMs:3600000}}))
  expect((await send('affected')).status).toBe(200)
  expect((await send('affected')).status).toBe(200)
  expect(seenAuth).toHaveLength(4)
})

test('lost bucket or changed model cannot consume a cache rewrite grant', async () => {
  const { deps, seenAuth } = setup([ok], async () => auth('unused'))
  deps.config.codexSharedSessionPercent = 100
  deps.consentPath = join(deps.usageLedgerDir, 'consent.json')
  deps.births = new CodexBirthRegistry(join(deps.usageLedgerDir,'registry.json'))
  const send = (model: string) => serveCodexRequest({...body, model, stream:false}, {sessionId:'fixed'}, deps)
  expect((await send(body.model)).status).toBe(200)
  writeFileSync(deps.consentPath, JSON.stringify({fixed:{grantedAt:Date.now(),ttlMs:3600000}}))
  deps.models.push('second')
  expect((await send('second')).status).toBe(400)
  deps.births = new CodexBirthRegistry(join(deps.usageLedgerDir,'empty.json'))
  expect((await send(body.model)).status).toBe(400)
  expect(seenAuth).toHaveLength(1)
  expect(JSON.parse(readFileSync(deps.consentPath, 'utf8')).fixed).toBeDefined()
})

test('actual wire bytes survive restart; changing a single UTF-8 byte in a 34k history is blocked before fetch', async () => {
  const { deps, seenAuth } = setup([ok], async () => auth('unused'))
  const registry = join(deps.usageLedgerDir,'registry.json')
  deps.births = new CodexBirthRegistry(registry)
  deps.decisionPath = join(deps.usageLedgerDir,'decisions.jsonl')
  const sid = 'compare-byte'
  const send = (text: string, choice: any = 'auto') => serveCodexRequest({
    ...body, stream:false, tool_choice: choice, messages:[{role:'user', content:text}],
  }, {sessionId:sid}, deps)
  const text = 'я'.repeat(60000)
  const initial = await send(text)
  expect(initial.status).toBe(200)
  const first = deps.recent?.get(sid)?.cache
  expect(first?.phase).toBe('first')
  expect(first?.snapshot).toBeDefined()
  deps.recent = undefined
  deps.births = new CodexBirthRegistry(registry)
  const changed = await send(text.slice(0,-1)+'ю')
  expect(changed.status).toBe(400)
  const error = (await changed.json() as any).error
  expect(error).toMatchObject({ minTokens:30000, phase:'rewrite', reason:'history_changed' })
  const record = JSON.parse(readFileSync(deps.decisionPath,'utf8').trim())
  expect(record.match.inputPrefixBytes).toBeGreaterThan(119998)
  expect(record.match.inputPrefixBytes).toBeLessThan(record.match.oldInputBytes)
  expect(record.match.wirePrefixBytes).toBeGreaterThan(record.match.inputPrefixBytes)
  expect((await send(text, 'any')).status).toBe(400)
  expect(seenAuth).toHaveLength(1)
  expect((await send(text)).status).toBe(200)
  const after = (deps as CodexDeps).recent?.get(sid)?.cache
  expect(after?.match?.wirePrefixBytes).toBe(after?.match?.wireBytes)
  expect(after?.phase).toBe('append')
  expect(seenAuth).toHaveLength(2)
})

test('decision is operator-only, single-use and unresolved delivery survives restart', async () => {
  const { deps, seenAuth } = setup([() => { throw Error('lost response') }], async () => auth('unused'))
  const dir = join(deps.usageLedgerDir, 'control')
  deps.births = new CodexBirthRegistry(join(deps.usageLedgerDir, 'births.json'))
  deps.decisions = new CodexDecisions(dir)
  const sessionId = 'single-use'
  const send = () => serveCodexRequest({
    ...body, stream: false, messages: [{ role: 'user', content: 'я'.repeat(140000) }],
  }, { sessionId }, deps)
  const decisionId = /cache-decision-v1=([a-f0-9-]{36})/.exec(await (await send()).text())?.[1]
  expect(decisionId).toBeDefined()
  const approve = (role: string) => deps.decisions!.control(new Request('http://localhost/v1/cache/control', {
    method: 'POST', headers: { authorization: 'Bearer ' + readFileSync(join(dir, role), 'utf8'), 'content-type': 'application/json' },
    body: JSON.stringify({ version: 1, sessionId, decisionId, op: 'approve' }),
  }))
  expect((await approve('reader')).status).toBe(403)
  expect((await approve('operator')).status).toBe(200)
  expect((await approve('operator')).status).toBe(410)
  expect(seenAuth).toHaveLength(0)
  expect((await send()).status).toBe(502)
  deps.decisions.close()
  deps.decisions = new CodexDecisions(dir)
  expect(await (await send()).text()).toContain('Previous delivery unresolved')
  expect(seenAuth).toHaveLength(1)
  expect((await deps.decisions.control(new Request('http://localhost/v1/cache/control', {
    method:'POST', headers:{authorization:'Bearer '+readFileSync(join(dir,'operator'),'utf8'),'content-type':'application/json'},
    body:JSON.stringify({ version:1, sessionId, decisionId, op:'close-uncertain', ownerId:'unverified' }),
  }))).status).toBe(403)
  deps.decisions.close()
})

test('uncertain recovery requires bound operator, separate full review and new ticket', async () => {
  const { deps, seenAuth } = setup([() => { throw Error('lost') }, ok], async () => auth('unused'))
  const dir = join(deps.usageLedgerDir, 'control')
  let owner = 'owner-A'
  const open = () => new CodexDecisions(dir, Date.now, () => owner)
  deps.decisions = open()
  const sessionId = 'uncertain-test'
  const send = () => serveCodexRequest({ ...body, stream:false, messages:[{role:'user',content:'я'.repeat(140000)}] },{sessionId},deps)
  const blocked = async () => /cache-decision-v1=([a-f0-9-]{36})/.exec(await (await send()).text())?.[1]
  const control = (op:string,decisionId:string,role='operator',sid=sessionId) => deps.decisions!.control(new Request('http://localhost/v1/cache/control',{
    method:'POST',headers:{authorization:'Bearer '+readFileSync(join(dir,role),'utf8'),'content-type':'application/json'},
    body:JSON.stringify({version:1,sessionId:sid,decisionId,op,ownerId:owner}),
  }))
  const first = (await blocked())!
  expect((await control('approve',first)).status).toBe(200)
  expect((await send()).status).toBe(502)
  expect((await control('close-uncertain',first,'reader')).status).toBe(403)
  expect((await control('close-uncertain',first,'operator','other')).status).toBe(410)
  expect((await control('close-uncertain','other')).status).toBe(410)
  owner = 'owner-B'
  expect((await control('close-uncertain',first)).status).toBe(403)
  owner = 'owner-A'
  expect(await (await send()).text()).toContain('Previous delivery unresolved')
  const race = await Promise.all([control('close-uncertain',first),control('close-uncertain',first)])
  expect(race.map(r=>r.status).sort()).toEqual([200,410])
  deps.decisions.finish(sessionId,first,true)
  expect((await control('approve',first)).status).toBe(410)
  deps.decisions.close(); deps.decisions = open()
  const closed = await (await control('read',first,'reader')).json() as any
  expect(closed.state).toBe('closed-unknown')
  const small = await serveCodexRequest({ ...body, stream:false }, {sessionId}, deps)
  expect(small.status).toBe(400)
  expect(await small.text()).toContain('previous_delivery_unknown')
  expect(seenAuth).toHaveLength(1)
  const next = (await blocked())!
  expect(next).toBeDefined(); expect(next).not.toBe(first)
  const {card} = await (await control('read',next,'reader')).json() as any
  expect(card.fresh).toBe(card.total)
  expect(card.previousUncertain).toBe(first)
  expect(seenAuth).toHaveLength(1)
  deps.decisions.finish(sessionId,first,true)
  expect((await control('approve',next)).status).toBe(200)
  owner = 'owner-B'
  expect((await send()).status).toBe(400)
  expect(seenAuth).toHaveLength(1)
  owner = 'owner-A'
  const last = (await blocked())!
  expect((await control('approve',last)).status).toBe(200)
  expect((await send()).status).toBe(200)
  expect(seenAuth).toHaveLength(2)
  deps.decisions.close()
})

test('three siblings filling the reviewed bucket cannot redirect the approved fourth birth', async () => {
  const { deps, seenAuth } = setup([ok], async () => auth('unused'))
  const dir = join(deps.usageLedgerDir, 'control')
  deps.births = new CodexBirthRegistry(join(dir,'births.json'))
  deps.decisions = new CodexDecisions(dir)
  deps.config.codexSharedSessionPercent = 100
  deps.config.codexSharedBuckets = 3
  deps.config.codexSharedBucketRpmCap = 3
  const sessionId = 'fourth'
  const send = () => serveCodexRequest({
    ...body, stream:false, messages:[{role:'user',content:'я'.repeat(140000)}],
  },{sessionId},deps)
  const decisionId = /cache-decision-v1=([a-f0-9-]{36})/.exec(await (await send()).text())?.[1]
  expect(decisionId).toBeDefined()
  const control = (op:string,role:string) => deps.decisions!.control(new Request('http://localhost/v1/cache/control',{
    method:'POST',headers:{authorization:'Bearer '+readFileSync(join(dir,role),'utf8'),'content-type':'application/json'},
    body:JSON.stringify({version:1,sessionId,decisionId,op}),
  }))
  const {card} = await (await control('read','reader')).json() as any
  expect(card.bucket).toMatch(/:0$/)
  const prefix=card.bucket.slice(0,-2)
  expect(deps.decisions.armedBucket(sessionId,prefix,3)).toBeUndefined()
  expect((await control('approve','operator')).status).toBe(200)
  expect(deps.decisions.armedBucket(sessionId,prefix+'changed',3)).toBeUndefined()
  for(let i=0;i<3;i++) deps.sharedLoad!.record(card.bucket)
  expect(deps.sharedLoad!.pickBucket(prefix,3,3)).toBe(1)
  expect((await send()).status).toBe(200)
  expect(deps.births.nameOf(sessionId)).toBe(card.bucket)
  expect(deps.decisions.armedBucket(sessionId,prefix,3)).toBeUndefined()
  expect(seenAuth).toHaveLength(1)
})

test('receipt retains an explicit zero and request identifier, never raw headers or model text',()=>{
  const response=new Response('',{headers:{'x-request-id':'req_123','set-cookie':'private'}})
  const receipt=providerReceipt(response,{id:'resp_1',model:'astra',status:'completed',output:[],
    usage:{input_tokens:52953,output_tokens:34,input_tokens_details:{cached_tokens:0}}})
  expect(receipt).toEqual({http:200,requestId:'req_123',responseId:'resp_1',model:'astra',
    status:'completed',input:52953,cached:0,output:34})
  expect(providerReceipt(response,null).cached).toBeNull()
})
