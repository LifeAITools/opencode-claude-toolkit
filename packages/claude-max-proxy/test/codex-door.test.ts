/**
 * Tests: Codex door (/codex/v1/messages) — the ChatGPT subscription behind the mediator.
 *
 * Covers the two rules the founder set (TG 106828) plus the token store:
 *   1. effort chosen by the caller reaches the backend (and the role default applies when nobody chose);
 *   2. a conversation that started on another model is refused ("Cache guard") — a newborn passes;
 *   3. the token store refreshes once, rotates the file, and NEVER falls into a device-code poll;
 *   4. usage/quota are metered from what the backend really sends (fixture = measured headers 12.12.2026).
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  accumulateResponsesSSE,
  codexDoorReadiness,
  codexInflight,
  codexModels,
  CodexBirthRegistry,
  isFirstTurn,
  parseCodexRateHeaders,
  serveCodexRequest,
  writeCodexQuota,
  type CodexDeps,
} from '../src/modules/codex-door.js'
import { budgetTokensToEffort, resolveCodexEffort } from '../src/codex-effort.js'
import { CodexAuthError, CodexTokenStore, isCodexAuthFresh, parseCodexAuth } from '../src/codex-token.js'
import { DEFAULT_CODEX_MODELS } from '../src/modules/codex-door.js'
import type { ProxyConfig } from '../src/config.js'

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
const jwt = (claims: Record<string, unknown>) => `${b64({ alg: 'none' })}.${b64(claims)}.sig`

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'codex-door-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

// ─── pure pieces ────────────────────────────────────────────────────────────────────────────────

describe('codex door: model list', () => {
  test('defaults to the newest of each line; CODEX_MODELS overrides it', () => {
    expect(codexModels(undefined)).toEqual([...DEFAULT_CODEX_MODELS])
    expect(codexModels(' gpt-6.3-astra, gpt-6-luna ')).toEqual(['gpt-6.3-astra', 'gpt-6-luna'])
    expect(codexModels(' , ')).toEqual([...DEFAULT_CODEX_MODELS])
  })
})

describe('codex door: first turn', () => {
  test('newborn = no assistant turn and no tool result', () => {
    expect(isFirstTurn({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })).toBe(true)
    expect(isFirstTurn({ model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image', source: {} }] }] })).toBe(true)
    expect(isFirstTurn({ model: 'm', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'more' }] })).toBe(false)
    expect(isFirstTurn({ model: 'm', messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'r' }] }] })).toBe(false)
  })
})

describe('codex door: effort resolver', () => {
  test('every carrier the pipeline can use', () => {
    expect(resolveCodexEffort({ output_config: { effort: 'xhigh' } }, 'medium')).toEqual({ effort: 'xhigh', source: 'output_config.effort' })
    expect(resolveCodexEffort({ output_config: { thinking: 'high' } }, 'medium')).toEqual({ effort: 'high', source: 'output_config.thinking' })
    expect(resolveCodexEffort({ output_config: { thinking: 'off' } }, 'medium')).toEqual({ effort: 'none', source: 'output_config.thinking' })
    expect(resolveCodexEffort({ reasoning_effort: 'low' }, 'medium')).toEqual({ effort: 'low', source: 'reasoning_effort' })
    expect(resolveCodexEffort({ effort: 'max' }, 'medium')).toEqual({ effort: 'max', source: 'effort' })
    expect(resolveCodexEffort({ thinking: { type: 'disabled' } }, 'medium')).toEqual({ effort: 'none', source: 'thinking.disabled' })
    expect(resolveCodexEffort({ thinking: { type: 'enabled', budget_tokens: 2048 } }, 'low')).toEqual({ effort: 'medium', source: 'thinking.budget_tokens' })
  })
  test('nobody chose → role default; an unknown value is NOT mapped to a look-alike', () => {
    expect(resolveCodexEffort({ messages: [] }, 'medium')).toEqual({ effort: 'medium', source: 'default' })
    expect(resolveCodexEffort({ reasoning_effort: 'ultra' }, 'medium')).toEqual({ effort: 'medium', source: 'default' })
    expect(resolveCodexEffort({ output_config: { effort: 3 } }, 'low')).toEqual({ effort: 'low', source: 'default' })
  })
  test('budget → effort is the inverse of the mediator mapping', () => {
    expect(budgetTokensToEffort(1024)).toBe('low')
    expect(budgetTokensToEffort(2048)).toBe('medium')
    expect(budgetTokensToEffort(4096)).toBe('high')
    expect(budgetTokensToEffort(16000)).toBe('xhigh')
    expect(budgetTokensToEffort(64000)).toBe('max')
  })
})

describe('codex door: quota headers (fixture = measured 12.12.2026, plan prolite)', () => {
  const measured = new Headers({
    'x-codex-active-limit': 'premium',
    'x-codex-plan-type': 'prolite',
    'x-codex-primary-used-percent': '3',
    'x-codex-primary-window-minutes': '10080',
    'x-codex-primary-reset-at': '1797674197',
    'x-codex-secondary-used-percent': '0',
    'x-codex-secondary-window-minutes': '0',
    'x-codex-secondary-reset-at': '',
    'x-codex-credits-has-credits': 'False',
    'x-codex-credits-balance': '0',
    'x-codex-credits-unlimited': 'False',
  })
  test('weekly window is read with its reset; a 0-minute window is "none on this plan", not a number', () => {
    const rate = parseCodexRateHeaders(measured)!
    expect(rate.planType).toBe('prolite')
    expect(rate.windows).toHaveLength(1)
    expect(rate.windows[0]).toMatchObject({ name: 'week', windowMinutes: 10080, usedFraction: 0.03, resetAt: new Date(1797674197 * 1000).toISOString() })
  })
  test('no quota headers → null (not measured ≠ zero)', () => {
    expect(parseCodexRateHeaders(new Headers())).toBeNull()
  })
  test('quota file names the account, the plan, the time and the source', () => {
    const path = join(dir, 'quota.json')
    writeCodexQuota(path, parseCodexAuth({ access_token: jwt({ email: 'a@b.c' }), account_id: 'acc-1' })!, parseCodexRateHeaders(measured)!, 1797072000000)
    const doc = JSON.parse(readFileSync(path, 'utf8'))
    expect(doc).toMatchObject({ provider: 'codex', account: { id: 'acc-1', email: 'a@b.c' }, planType: 'prolite', source: 'response-header', measuredAt: new Date(1797072000000).toISOString() })
    expect(doc.windows[0].source).toBe('response-header')
  })
})

// ─── token store ────────────────────────────────────────────────────────────────────────────────

const now = 1_797_080_000_000

describe('codex token store', () => {
  test('parses the device-code login file and trusts a dated, unexpired token', () => {
    const auth = parseCodexAuth({ access_token: jwt({ exp: now / 1000 + 3600 }), refresh_token: 'r1', id_token: jwt({ email: 'x@y.z', 'https://api.openai.com/auth': { chatgpt_account_id: 'acc' } }), expires_at: now / 1000 + 3600, account_id: 'acc' })!
    expect(auth).toMatchObject({ refreshToken: 'r1', accountId: 'acc', email: 'x@y.z' })
    expect(isCodexAuthFresh(auth, now)).toBe(true)
    expect(isCodexAuthFresh(auth, now + 3600_000 - 60_000)).toBe(false)
    expect(isCodexAuthFresh({ ...auth, expiresAt: null }, now)).toBe(true)
    expect(isCodexAuthFresh({ ...auth, expiresAt: null, accessToken: 'not-a-jwt' }, now)).toBe(false)
    expect(parseCodexAuth({ refresh_token: 'r' })).toBeNull()
  })

  test('stale token → ONE refresh for concurrent callers, rotated file written, same client_id', async () => {
    const authPath = join(dir, 'auth.json')
    writeFileSync(authPath, JSON.stringify({ access_token: jwt({ exp: now / 1000 - 10 }), refresh_token: 'r-old', expires_at: now / 1000 - 10, account_id: 'acc' }))
    const calls: any[] = []
    const newAccess = jwt({ exp: now / 1000 + 864_000 })
    const newId = jwt({ email: 'e@x.y', 'https://api.openai.com/auth': { chatgpt_account_id: 'acc' } })
    const fetchImpl = (async (url: string, init: any) => {
      calls.push({ url, body: JSON.parse(init.body) })
      await new Promise(r => setTimeout(r, 5))
      return new Response(JSON.stringify({ access_token: newAccess, id_token: newId, refresh_token: 'r-new' }), { status: 200 })
    }) as typeof fetch
    const refreshed: unknown[] = []
    const store = new CodexTokenStore({ authPath, tokenUrl: 'https://auth.example/token', clientId: 'app_X', fetchImpl, now: () => now, onRefreshed: a => refreshed.push(a) })
    const results = await Promise.all([store.get(), store.get(), store.get()])
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ url: 'https://auth.example/token', body: { client_id: 'app_X', grant_type: 'refresh_token', refresh_token: 'r-old' } })
    expect(results.every(r => r.accessToken === newAccess && r.refreshToken === 'r-new' && r.email === 'e@x.y')).toBe(true)
    expect(refreshed).toHaveLength(1)
    expect(JSON.parse(readFileSync(authPath, 'utf8'))).toMatchObject({ refresh_token: 'r-new', account_id: 'acc' })
    expect(existsSync(`${authPath}.tmp-${process.pid}`)).toBe(false)
  })

  test('refresh rejected → named error at once; a second attempt does not retry the used token silently', async () => {
    const authPath = join(dir, 'auth.json')
    writeFileSync(authPath, JSON.stringify({ access_token: jwt({ exp: now / 1000 - 10 }), refresh_token: 'r-old', expires_at: now / 1000 - 10 }))
    let hits = 0
    const fetchImpl = (async () => { hits++; return new Response('{"error":"invalid_grant"}', { status: 400 }) }) as typeof fetch
    const store = new CodexTokenStore({ authPath, tokenUrl: 'https://auth.example/token', clientId: 'app_X', fetchImpl, now: () => now })
    await expect(store.get()).rejects.toMatchObject({ name: 'CodexAuthError', code: 'refresh_failed', status: 400 })
    expect(hits).toBe(1)
  })

  test('no file → named "missing"; no refresh token → named failure without any request', async () => {
    const store = new CodexTokenStore({ authPath: join(dir, 'nope.json'), tokenUrl: 'u', clientId: 'c' })
    await expect(store.get()).rejects.toMatchObject({ code: 'missing' })
    const authPath = join(dir, 'auth.json')
    writeFileSync(authPath, JSON.stringify({ access_token: jwt({ exp: now / 1000 - 10 }), expires_at: now / 1000 - 10 }))
    let hits = 0
    const store2 = new CodexTokenStore({ authPath, tokenUrl: 'u', clientId: 'c', fetchImpl: (async () => { hits++; return new Response('{}') }) as typeof fetch, now: () => now })
    await expect(store2.get()).rejects.toBeInstanceOf(CodexAuthError)
    expect(hits).toBe(0)
  })
})

// ─── the door ───────────────────────────────────────────────────────────────────────────────────

const sse = (effort: string, withTool = false) => {
  const events: any[] = [
    { type: 'response.created', response: { id: 'resp_1' } },
    { type: 'response.output_item.added', item: withTool ? { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'get_weather', arguments: '' } : { type: 'message', id: 'msg_1' } },
  ]
  if (withTool) {
    events.push({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"city":' })
    events.push({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '"Paris"}' })
  } else {
    events.push({ type: 'response.output_text.delta', item_id: 'msg_1', delta: 'PON' })
    events.push({ type: 'response.output_text.delta', item_id: 'msg_1', delta: 'G' })
  }
  events.push({ type: 'response.output_item.done', item: { id: withTool ? 'fc_1' : 'msg_1' } })
  events.push({
    type: 'response.completed',
    response: {
      id: 'resp_1', model: 'gpt-6.2-sol', status: 'completed', reasoning: { effort },
      output: withTool ? [{ type: 'function_call', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}' }] : [{ type: 'message', content: [{ type: 'output_text', text: 'PONG' }] }],
      usage: { input_tokens: 120, input_tokens_details: { cached_tokens: 100 }, output_tokens: 40, output_tokens_details: { reasoning_tokens: 30 } },
    },
  })
  return events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('')
}

const RATE_HEADERS: Record<string, string> = {
  'content-type': 'text/event-stream',
  'x-codex-plan-type': 'prolite',
  'x-codex-primary-used-percent': '3',
  'x-codex-primary-window-minutes': '10080',
  'x-codex-primary-reset-at': '1797674197',
}

function deps(overrides: Partial<CodexDeps> & { upstream?: Response | (() => Response) } = {}) {
  const { upstream, ...rest } = overrides
  const authPath = join(dir, 'auth.json')
  writeFileSync(authPath, JSON.stringify({ access_token: jwt({ exp: now / 1000 + 864_000 }), refresh_token: 'r', expires_at: now / 1000 + 864_000, account_id: 'acc-1' }))
  const seen: Array<{ url: string; headers: Record<string, string>; body: any }> = []
  const events: any[] = []
  const d: CodexDeps = {
    config: {
      codexUpstreamUrl: 'https://codex.example/', codexOauthTokenUrl: 'https://auth.example/token', codexOauthClientId: 'app_X',
      codexOriginator: 'codex_cli_rs', codexUserAgent: 'codex_cli_rs/test', codexDefaultEffort: 'medium', codexMaxConcurrent: 2, goRewriteGuardMarker: '[%cache-rewrite-ok%]',
    },
    models: [...DEFAULT_CODEX_MODELS],
    emit: e => events.push(e),
    tokens: new CodexTokenStore({ authPath, tokenUrl: 'https://auth.example/token', clientId: 'app_X', now: () => now }),
    births: new CodexBirthRegistry(join(dir, 'births.json'), () => now),
    quotaPath: join(dir, 'quota.json'),
    now: () => now,
    fetchImpl: (async (url: string | URL | Request, init: any) => {
      seen.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) })
      return typeof upstream === 'function' ? upstream() : upstream ?? new Response(sse('medium'), { status: 200, headers: RATE_HEADERS })
    }) as typeof fetch,
    ...rest,
  }
  return { d, seen, events, authPath }
}

describe('codex door: request path', () => {
  for (const stream of [true, false]) {
    for (const [value, expected] of [['0','reported'],['100','reported'],['','missing'],['-1','invalid']]) {
      test(`cache evidence ${expected} (${value}) stream=${stream}`, async () => {
        const fixture = sse('medium').replace('"cached_tokens":100', value ? '"cached_tokens":'+value : '')
        const {d,events} = deps({upstream:new Response(fixture,{headers:RATE_HEADERS})})
        const res=await serveCodexRequest({model:'gpt-6.2-sol',messages:[{role:'user',content:'ping'}],max_tokens:64,stream},
          {sessionId:'cache-test'},d)
        await res.text()
        expect(events.find(e=>e.kind==='CODEX_COMPLETE')).toMatchObject({
          cacheCounter:expected,cachedTokens:value==='100'?100:0,inTokens:120,
        })
      })
    }
  }
  test('newborn turn: signed with the subscription login, stateless upstream, effort from the caller, metered answer', async () => {
    const { d, seen, events } = deps()
    const res = await serveCodexRequest(
      { model: 'gpt-6.2-sol', system: 'Be terse.', messages: [{ role: 'user', content: 'ping' }], max_tokens: 64, stream: true, output_config: { effort: 'xhigh' } },
      { sessionId: 'ses_a' }, d)
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).toContain('"type":"message_start"')
    expect(text).toContain('"text":"PON"')
    expect(text).toContain('"stop_reason":"end_turn"')
    expect(seen).toHaveLength(1)
    expect(seen[0].url).toBe('https://codex.example/responses')
    expect(seen[0].headers['authorization']).toMatch(/^Bearer /)
    expect(seen[0].headers['chatgpt-account-id']).toBe('acc-1')
    expect(seen[0].headers['originator']).toBe('codex_cli_rs')
    expect(seen[0].headers['session_id']).toBe('ses_a')
    expect(seen[0].body).toMatchObject({ model: 'gpt-6.2-sol', store: false, stream: true, include: ['reasoning.encrypted_content'], prompt_cache_key: 'ses_a', reasoning: { effort: 'xhigh' }, instructions: 'Be terse.' })
    const complete = events.find(e => e.kind === 'CODEX_COMPLETE')
    expect(complete).toMatchObject({ sessionId: 'ses_a', model: 'gpt-6.2-sol', effort: 'xhigh', effortEcho: 'medium', reasoningTokens: 30, inTokens: 120, outTokens: 40, cachedTokens: 100 })
    expect(events.find(e => e.kind === 'CODEX_REQUEST')).toMatchObject({ effort: 'xhigh', effortSource: 'output_config.effort', turns: 1 })
    expect(codexInflight()).toBe(0)
  })

  test('shared session header: a newborn of a known role sends the shared name upstream, the internal number stays', async () => {
    const { d, seen, events } = deps()
    d.config.codexSharedSessionPercent = 100
    await serveCodexRequest(
      { model: 'gpt-6.2-sol', system: 'You are an AI agent powered by DeepSeek Harness.\n\nYou are a coding agent.\n\nWork.', messages: [{ role: 'user', content: 'ping' }] },
      { sessionId: 'ses_shared' }, d)
    expect(seen[0].headers['session_id']).toMatch(/^shared:gpt-6\.2-sol:[0-9a-f]{8}:0$/)
    expect(seen[0].body.prompt_cache_key).toBe('ses_shared')
    expect(events.find(e => e.kind === 'CODEX_REQUEST')).toMatchObject({ sessionId: 'ses_shared', cacheArm: 'shared' })
  })

  test('shared session header is off by default; with no role it still shares by model', async () => {
    const off = deps()
    await serveCodexRequest({ model: 'gpt-6.2-sol', system: 'You are a coding agent.', messages: [{ role: 'user', content: 'ping' }] }, { sessionId: 'ses_off' }, off.d)
    expect(off.seen[0].headers['session_id']).toBe('ses_off')
    const unknown = deps()
    unknown.d.config.codexSharedSessionPercent = 100
    await serveCodexRequest({ model: 'gpt-6.2-sol', system: 'Be terse.', messages: [{ role: 'user', content: 'ping' }] }, { sessionId: 'ses_unk' }, unknown.d)
    expect(unknown.seen[0].headers['session_id']).toMatch(/^shared:gpt-6\.2-sol:[0-9a-f]{8}:0$/)
  })

  test('the ledger row carries 8-char hashes of the tools and the instructions that go upstream', async () => {
    const { d } = deps()
    d.usageLedgerDir = join(dir, 'usage')
    await serveCodexRequest({ model: 'gpt-6.2-sol', system: 'You are a coding agent.', tools: [{ name: 't1', description: 'd', input_schema: { type: 'object', properties: {} } }], messages: [{ role: 'user', content: 'ping' }] }, { sessionId: 'ses_h1' }, d)
    await serveCodexRequest({ model: 'gpt-6.2-sol', system: 'You are a reviewer.', tools: [{ name: 't1', description: 'd', input_schema: { type: 'object', properties: {} } }], messages: [{ role: 'user', content: 'ping' }] }, { sessionId: 'ses_h2' }, d)
    const { readCodexUsage } = await import('../src/codex-usage-ledger.js')
    const { readdirSync } = await import('fs')
    const f = readdirSync(d.usageLedgerDir).map(n => join(d.usageLedgerDir, n))[0]!
    const rows = readCodexUsage(f)
    expect(rows).toHaveLength(2)
    expect(rows[0]!.toolsHash).toMatch(/^[0-9a-f]{8}$/)
    expect(rows[0]!.instrHash).toMatch(/^[0-9a-f]{8}$/)
    expect(rows[0]!.toolsHash).toBe(rows[1]!.toolsHash)      // те же инструменты — тот же хэш
    expect(rows[0]!.instrHash).not.toBe(rows[1]!.instrHash)  // другая профессия — другой хэш инструкций
  })

  test('the group is decided once at birth: a session known before keeps its own number, a newborn keeps its group after the share changes', async () => {
    const SYS = 'You are an AI agent powered by DeepSeek Harness.\n\nYou are a coding agent.\n\nWork.'
    const old = deps()
    old.d.births.add('ses_old')   // родилась до механизма
    old.d.config.codexSharedSessionPercent = 100
    await serveCodexRequest({ model: 'gpt-6.2-sol', system: SYS, messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }] }, { sessionId: 'ses_old' }, old.d)
    expect(old.seen[0].headers['session_id']).toBe('ses_old')
    expect(old.events.find(e => e.kind === 'CODEX_REQUEST')).toMatchObject({ cacheArm: 'off' })

    const born = deps()
    born.d.config.codexSharedSessionPercent = 100
    await serveCodexRequest({ model: 'gpt-6.2-sol', system: SYS, messages: [{ role: 'user', content: 'ping' }] }, { sessionId: 'ses_new' }, born.d)
    expect(born.seen[0].headers['session_id']).toMatch(/^shared:gpt-6\.2-sol:[0-9a-f]{8}:0$/)
    born.d.config.codexSharedSessionPercent = 0   // долю выключили — живая сессия не переезжает
    await serveCodexRequest({ model: 'gpt-6.2-sol', system: SYS, messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }] }, { sessionId: 'ses_new' }, born.d)
    expect(born.seen[1].headers['session_id']).toMatch(/^shared:gpt-6\.2-sol:[0-9a-f]{8}:0$/)
  })

  test('buckets: the issued name carries the model, the tools hash and a bucket, and a live session keeps it when the bucket count changes', async () => {
    const SYS = 'You are an AI agent powered by DeepSeek Harness.\n\nYou are a coding agent.\n\nWork.'
    const TOOLS = [{ name: 't1', description: 'd', input_schema: { type: 'object', properties: {} } }]
    const a = deps()
    a.d.config.codexSharedSessionPercent = 100
    a.d.config.codexSharedBuckets = 3
    await serveCodexRequest({ model: 'gpt-6.2-sol', system: SYS, tools: TOOLS, messages: [{ role: 'user', content: 'ping' }] }, { sessionId: 'ses_bucket' }, a.d)
    const name = a.seen[0].headers['session_id']
    expect(name).toMatch(/^shared:gpt-6\.2-sol:[0-9a-f]{8}:[0-2]$/)
    a.d.config.codexSharedBuckets = 1                                   // число вёдер сменили — живая сессия не переезжает
    await serveCodexRequest({ model: 'gpt-6.2-sol', system: SYS, tools: TOOLS, messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }] }, { sessionId: 'ses_bucket' }, a.d)
    expect(a.seen[1].headers['session_id']).toBe(name)
    const other = deps()                                                // другой набор инструментов — другое имя
    other.d.config.codexSharedSessionPercent = 100
    await serveCodexRequest({ model: 'gpt-6.2-sol', system: SYS, tools: [...TOOLS, { name: 't2', description: 'd', input_schema: { type: 'object', properties: {} } }], messages: [{ role: 'user', content: 'ping' }] }, { sessionId: 'ses_bucket2' }, other.d)
    expect(other.seen[0].headers['session_id'].split(':')[2]).not.toBe(name.split(':')[2])
  })

  test('the issued name survives a proxy restart', async () => {
    const a = deps()
    a.d.config.codexSharedSessionPercent = 100
    a.d.config.codexSharedBuckets = 3
    await serveCodexRequest({ model: 'gpt-6.2-sol', system: 'You are a coding agent.', tools: [{ name: 't1', description: 'd', input_schema: { type: 'object', properties: {} } }], messages: [{ role: 'user', content: 'ping' }] }, { sessionId: 'ses_name_persist' }, a.d)
    const issued = a.seen[0].headers['session_id']
    const reborn = new CodexBirthRegistry(join(dir, 'births.json'), () => now)
    expect(reborn.nameOf('ses_name_persist')).toBe(issued)
  })

  test('the group survives a proxy restart (registry on disk)', async () => {
    const a = deps()
    a.d.config.codexSharedSessionPercent = 100
    await serveCodexRequest({ model: 'gpt-6.2-sol', system: 'You are a coding agent.', messages: [{ role: 'user', content: 'ping' }] }, { sessionId: 'ses_persist' }, a.d)
    const reborn = new CodexBirthRegistry(join(dir, 'births.json'), () => now)
    expect(reborn.has('ses_persist')).toBe(true)
    expect(reborn.armOf('ses_persist')).toBe('shared')
  })

  test('role defaults stay outside prompt bytes and explicit choices win', async () => {
    for (const [roleEffort, chosen, expected] of [['high', undefined, 'high'], ['bad', undefined, 'medium'], ['high', 'low', 'low']] as const) {
      const { d, seen } = deps()
      await serveCodexRequest({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'ping' }],
        ...(chosen ? { output_config: { effort: chosen } } : {}) }, { sessionId: 'ses_role', roleEffort }, d)
      expect(seen[0].body.reasoning).toEqual({ effort: expected })
      expect(JSON.stringify(seen[0].body.input)).not.toContain('x-codex-role-effort')
    }
  })

  test('nobody chose an effort → the role default goes upstream and says so', async () => {
    const { d, seen, events } = deps()
    await serveCodexRequest({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'ping' }] }, { sessionId: 'ses_b' }, d)
    expect(seen[0].body.reasoning).toEqual({ effort: 'medium' })
    expect(events.find(e => e.kind === 'CODEX_REQUEST')).toMatchObject({ effort: 'medium', effortSource: 'default' })
  })

  test('chat-dialect effort passed through by the mediator is honoured', async () => {
    const { d, seen, events } = deps()
    await serveCodexRequest({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'ping' }], reasoning_effort: 'high' } as any, { sessionId: 'ses_c' }, d)
    expect(seen[0].body.reasoning).toEqual({ effort: 'high' })
    expect(events.find(e => e.kind === 'CODEX_REQUEST')).toMatchObject({ effort: 'high', effortSource: 'reasoning_effort' })
  })

  test('non-stream caller: the streamed upstream is buffered into one Anthropic message; tool calls survive', async () => {
    const { d, events } = deps({ upstream: new Response(sse('low', true), { status: 200, headers: RATE_HEADERS }) })
    const res = await serveCodexRequest(
      { model: 'gpt-6.2-sol', messages: [{ role: 'user', content: 'weather?' }], tools: [{ name: 'get_weather', input_schema: { type: 'object' } }], max_tokens: 100 },
      { sessionId: 'ses_d' }, d)
    expect(res.status).toBe(200)
    const message = await res.json()
    expect(message.content).toEqual([{ type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Paris' } }])
    expect(message.stop_reason).toBe('tool_use')
    // Anthropic semantics: 120 total input minus 100 cache reads = 20 fresh.
    expect(message.usage).toEqual({ input_tokens: 20, output_tokens: 40, cache_read_input_tokens: 100 })
    expect(events.find(e => e.kind === 'CODEX_COMPLETE')).toMatchObject({ stream: false, effortEcho: 'low' })
  })

  test('quota picture is written from the answer headers', async () => {
    const { d } = deps()
    await serveCodexRequest({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'ping' }] }, { sessionId: 'ses_q' }, d)
    const doc = JSON.parse(readFileSync(join(dir, 'quota.json'), 'utf8'))
    expect(doc).toMatchObject({ provider: 'codex', account: { id: 'acc-1' }, planType: 'prolite', source: 'response-header', measuredAt: new Date(now).toISOString() })
    expect(doc.windows).toHaveLength(1)
  })
})

describe('codex door: an old conversation may not migrate with a cold write (founder TG 106828)', () => {
  const old = { model: 'gpt-6.2-sol', system: 'S', messages: [
    { role: 'user', content: 'start the task' }, { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file body' }] },
  ] }

  test('history + unknown to the door → 400 that OPENS WITH "Cache guard", nothing is sent upstream', async () => {
    const { d, seen, events } = deps()
    const res = await serveCodexRequest(old as any, { sessionId: 'ses_old' }, d)
    expect(res.status).toBe(400)
    expect((await res.json()).error.message).toMatch(/^Cache guard: this conversation did not start on gpt-6\.2-sol/)
    expect(seen).toHaveLength(0)
    expect(events.find(e => e.kind === 'CODEX_MIGRATION_BLOCKED')).toMatchObject({ sessionId: 'ses_old', approxTokens: expect.any(Number) })
  })

  test('newborn passes and is remembered; its later turns (with history) pass too', async () => {
    const { d, seen } = deps()
    const first = await serveCodexRequest({ model: 'gpt-6.2-sol', messages: [{ role: 'user', content: 'start' }] }, { sessionId: 'ses_new' }, d)
    expect(first.status).toBe(200)
    const second = await serveCodexRequest({ ...old, messages: [...old.messages.slice(0, 2), { role: 'user', content: 'next' }] } as any, { sessionId: 'ses_new' }, d)
    expect(second.status).toBe(200)
    expect(seen).toHaveLength(2)
  })

  test('the rule survives a proxy restart: the birth registry is on disk', async () => {
    const { d } = deps()
    await serveCodexRequest({ model: 'gpt-6.2-sol', messages: [{ role: 'user', content: 'start' }] }, { sessionId: 'ses_p' }, d)
    const reloaded = new CodexBirthRegistry(join(dir, 'births.json'))
    expect(reloaded.has('ses_p')).toBe(true)
    expect(reloaded.has('ses_other')).toBe(false)
  })

  test("founder's marker in the last user message lets one pass through", async () => {
    const { d, seen } = deps()
    const res = await serveCodexRequest({ ...old, messages: [...old.messages, { role: 'user', content: 'continue [%cache-rewrite-ok%]' }] } as any, { sessionId: 'ses_m' }, d)
    expect(res.status).toBe(200)
    expect(seen).toHaveLength(1)
  })
})

describe('codex door: failures stay inside the door', () => {
  test('a model outside the list is refused loudly', async () => {
    const { d, seen } = deps()
    const res = await serveCodexRequest({ model: 'gpt-5.5', messages: [{ role: 'user', content: 'x' }] }, { sessionId: 's' }, d)
    expect(res.status).toBe(400)
    expect(seen).toHaveLength(0)
  })
  test('no login → 503 with a named reason and a CODEX_TOKEN_FAILED event; the upstream is not touched', async () => {
    const { d, seen, events } = deps()
    rmSync(d.quotaPath, { force: true })
    const store = new CodexTokenStore({ authPath: join(dir, 'absent.json'), tokenUrl: 'u', clientId: 'c' })
    const res = await serveCodexRequest({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'x' }] }, { sessionId: 's' }, { ...d, tokens: store })
    expect(res.status).toBe(503)
    expect(await res.text()).toContain('sign the door in again')
    expect(seen).toHaveLength(0)
    expect(events.find(e => e.kind === 'CODEX_TOKEN_FAILED')).toMatchObject({ code: 'missing' })
  })
  test('upstream 429 → 429 with retry-after and a CODEX_ERROR event', async () => {
    const { d, events } = deps({ upstream: new Response(JSON.stringify({ error: { message: 'usage_limit_reached' } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '300' } }) })
    const res = await serveCodexRequest({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'x' }] }, { sessionId: 's' }, d)
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('300')
    expect(events.find(e => e.kind === 'CODEX_ERROR')).toMatchObject({ status: 429, msg: 'usage_limit_reached' })
    expect(events.some(e => e.kind === 'CODEX_COMPLETE')).toBe(false)
  })
  test('upstream 429 on an exhausted quota → the client gets a hint to pick another role or do it itself; the event keeps the original text', async () => {
    const { d, events } = deps({ upstream: new Response(JSON.stringify({ error: { message: 'The usage limit has been reached' } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '1800' } }) })
    const res = await serveCodexRequest({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'x' }] }, { sessionId: 's' }, d)
    expect(res.status).toBe(429)
    const msg = (await res.json() as any).error.message as string
    expect(msg).toContain('The usage limit has been reached')
    expect(msg).toContain('out of quota')
    expect(msg).toContain('about 30 min')
    expect(msg).toContain('do the task yourself')
    expect(msg).not.toMatch(/sonnet|opus|lat-|gpt|gemini|deepseek/i)
    expect(events.find(e => e.kind === 'CODEX_ERROR')).toMatchObject({ status: 429, msg: 'The usage limit has been reached' })
  })
  test('upstream 429 without quota words (rate spike) → text unchanged, no hint', async () => {
    const { d } = deps({ upstream: new Response(JSON.stringify({ error: { message: 'Too many requests, slow down' } }), { status: 429, headers: { 'content-type': 'application/json' } }) })
    const res = await serveCodexRequest({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'x' }] }, { sessionId: 's' }, d)
    expect(((await res.json()) as any).error.message).toBe('Too many requests, slow down')
  })
  test('concurrency cap → 429 instead of a pile-up', async () => {
    const { d, seen } = deps()
    const slow = () => new Response(new ReadableStream({ async start(c) { await new Promise(r => setTimeout(r, 40)); c.enqueue(new TextEncoder().encode(sse('medium'))); c.close() } }), { status: 200, headers: RATE_HEADERS })
    const jobs = ['s1', 's2', 's3', 's4'].map(id => serveCodexRequest({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'x' }] }, { sessionId: id }, { ...d, fetchImpl: (async (u: any, i: any) => { seen.push({ url: u, headers: i.headers, body: JSON.parse(i.body) }); return slow() }) as typeof fetch }))
    const statuses = (await Promise.all(jobs)).map(r => r.status).sort()
    expect(statuses).toEqual([200, 200, 429, 429])
    expect(seen).toHaveLength(2)
  })
})

test('accumulateResponsesSSE: the completed object is taken from the stream, not the first event', async () => {
  const res = await accumulateResponsesSSE(new Response(sse('high'), { status: 200 }))
  expect(res.id).toBe('resp_1')
  expect(res.reasoning).toEqual({ effort: 'high' })
  await expect(accumulateResponsesSSE(new Response('data: {"type":"response.created"}\n\n', { status: 200 }))).rejects.toThrow(/no completed response/)
})

test('readiness names what is missing instead of answering green', () => {
  const cfg = { codexAuthPath: join(dir, 'nope.json') } as ProxyConfig
  expect(codexDoorReadiness(cfg)).toEqual({ configured: false, missing: [`CODEX_AUTH_PATH (${join(dir, 'nope.json')})`] })
  writeFileSync(join(dir, 'yes.json'), '{}')
  expect(codexDoorReadiness({ codexAuthPath: join(dir, 'yes.json') } as ProxyConfig).configured).toBe(true)
})

test('codex door streams Anthropic SSE with event: names (strict pi-ai adapters key on them — measured 12.12.2026)', async () => {
  const { d } = deps()
  const res = await serveCodexRequest({ model: 'gpt-6.2-sol', messages: [{ role: 'user', content: 'hi' }], stream: true }, { sessionId: 'ses_ev' }, d)
  const text = await res.text()
  expect(text).toContain('event: message_start\ndata: {"type":"message_start"')
  expect(text).toContain('event: message_delta\ndata: {"type":"message_delta"')
  expect(text).toContain('event: message_stop\ndata: {"type":"message_stop"}')
})

test('early context failure reaches intermediaries as HTTP 400 without completion or retry', async () => {
  const err = { code: 'context_length_exceeded', message: 'Your input exceeds the context window of this model.' }
  const data = [{ type: 'response.created' }, { type: 'response.failed', response: { error: err } }]
    .map(x => 'data: ' + JSON.stringify(x) + '\n\n').join('')
  const { d, seen, events } = deps({ upstream: new Response(data) })
  const res = await serveCodexRequest({ model: 'gpt-6-luna', stream: true, messages: [{ role: 'user', content: 'x' }] }, { sessionId: 's' }, d)
  expect(res.status).toBe(400)
  expect(await res.text()).toContain('context_length_exceeded')
  expect(events.some(e => e.kind === 'CODEX_COMPLETE')).toBe(false)
  expect(seen).toHaveLength(1)
})

test('common-v2 birth aligns header and key across two roles and keeps both after restart',async()=>{
  const {createHash}=await import('node:crypto')
  const {d,seen}=deps({lineageDir:dir})
  d.config.codexSharedSessionPercent=100
  const request = (role:string)=>({
    model:'gpt-6.2-sol',system:'common '.repeat(240)+role,
    tools:[{name:'read',description:'x'.repeat(5000),input_schema:{type:'object'}},
      ...(role==='lead'?[{name:'extra',description:'extra',input_schema:{type:'object'}}]:[])],
    messages:[{role:'user' as const,content:'ping'}]
  })
  for(const role of ['lead','reviewer']){
    const id=createHash('sha256').update(role).digest('hex').slice(0,32)
    writeFileSync(join(dir,id+'.json'),JSON.stringify({parent:null,trunk:id,order:{prefixLayout:'common-v2'}}))
    await (await serveCodexRequest(request(role),{sessionId:role},d)).text()
  }
  const header=seen[0].headers.session_id
  expect(header).toMatch(/^shared:gpt-6\.2-sol:v2-[a-f0-9]{24}:0$/)
  d.config.codexSharedSessionPercent=0
  d.births=new CodexBirthRegistry(join(dir,'births.json'),()=>now)
  await (await serveCodexRequest(request('lead'),{sessionId:'lead'},d)).text()
  expect(seen).toHaveLength(3)
  for(const item of seen){
    expect(item.headers.session_id).toBe(header)
    expect(item.body.prompt_cache_key).toBe(header)
  }
  expect(seen[0].body.tools).toHaveLength(2)
  expect(seen[1].body.tools).toHaveLength(1)
})

test('DSH v4 birth and replay preserve the instruction boundary and distinguish real writes',async()=>{
  const {createHash}=await import('node:crypto')
  const {readdirSync}=await import('node:fs')
  const {readCodexUsage}=await import('../src/codex-usage-ledger')
  const id='sdk-v4'
  const hash=createHash('sha256').update(id).digest('hex').slice(0,32)
  writeFileSync(join(dir,hash+'.json'),JSON.stringify({parent:null,trunk:hash,order:{prefixLayout:'common-v2'}}))
  const usageLedgerDir=join(dir,'usage')
  let first=true
  const {d,seen}=deps({lineageDir:dir,usageLedgerDir,upstream:()=>{
    const stream=sse('medium')
    return new Response(first?stream.replace('"cached_tokens":100','"cached_tokens":100,"cache_write_tokens":12'):stream,{headers:RATE_HEADERS})
  }})
  d.config.codexSharedSessionPercent=100
  const system='You are a project lead.'.repeat(200)
  const message='<system-reminder>\nЗнания организации.\n- **org:x** 📌\n- **project:y**\n</system-reminder>'
  const request={model:'gpt-6.3-astra',system,messages:[{role:'user' as const,content:message}]}
  await (await serveCodexRequest(request,{sessionId:id},d)).text()
  first=false
  d.births=new CodexBirthRegistry(join(dir,'births.json'),()=>now)
  d.config.codexSharedSessionPercent=0
  await (await serveCodexRequest({...request,messages:[...request.messages,{role:'assistant',content:'done'},{role:'user',content:'next'}]},{sessionId:id},d)).text()
  expect(seen).toHaveLength(2)
  const wire=seen[0].body
  expect(wire.prompt_cache_key).toContain(':v4-')
  expect(seen[1].headers.session_id).toBe(wire.prompt_cache_key)
  expect(wire.input.map((m:any)=>m.role)).toEqual(['user','developer','user'])
  expect(wire.input[1].content[0].text).toBe(system)
  expect(seen[1].body.input.slice(0,3)).toEqual(wire.input)
  const rows=readCodexUsage(join(usageLedgerDir,readdirSync(usageLedgerDir)[0]!))
  expect(rows[0]).toMatchObject({developerBytes:Buffer.byteLength(system),instructionBytes:Buffer.byteLength(wire.instructions),cacheWriteTokens:12})
  expect(rows[1]?.cacheWriteTokens).toBeUndefined()
  expect(rows[1]?.cache?.risk).not.toContain('history_changed')
})
