/**
 * Quota guard — end-to-end integration test.
 *
 * Drives ProxyClient.handleRequest() with a mocked upstream that answers the
 * way Anthropic does near the ceiling: an `anthropic-organization-id` naming
 * the serving account and an `anthropic-ratelimit-unified-5h-utilisation`
 * reading. The guard is enabled by the shared fixture at 0.95.
 *
 * What these pin down — the behaviour the 2026-09-03 incident asked for:
 *   * a real turn is refused only once the ACCOUNT it would spend from is at
 *     or past the stop line, and only after a reading exists to judge;
 *   * the account is read PER ORG, so a full account never stops a session
 *     working on an empty one (that mistake already cost us once: 2026-06-24,
 *     one session emitting another org's utilisation under its own label);
 *   * both consent channels release the turn;
 *   * the refusal opens with the marker downstream watchers key on.
 */

import { describe, test, expect } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ProxyClient, type ProxyClientOptions } from '../src/proxy-client.js'
import { grantConsent } from '../src/rewrite-consent.js'

const GRANT_PATH = '/tmp/__test_quota_guard_grants.json'
const TMP = mkdtempSync(join(tmpdir(), 'quota-guard-'))
let seq = 0

/** Upstream that answers like Anthropic near (or far from) the 5h ceiling. */
function quotaUpstream(util5h: number, org = 'org-full', resetInSec = 1800) {
  return {
    fetch: async () => new Response(
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'anthropic-organization-id': org,
          'anthropic-ratelimit-unified-5h-utilization': String(util5h),
          'anthropic-ratelimit-unified-5h-reset': String(Math.floor(Date.now() / 1000) + resetInSec),
          'anthropic-ratelimit-unified-status': util5h >= 0.9 ? 'allowed_warning' : 'allowed',
        },
      },
    ),
  }
}

function mkClient(util5h: number, org = 'org-full', extra: Partial<ProxyClientOptions> = {}) {
  return new ProxyClient({
    config: { kaCacheTtlSec: 3600 },
    credentialsProvider: { getAccessToken: async () => 'fake-token', invalidate() {} },
    upstreamFetcher: quotaUpstream(util5h, org),
    prefixHistoryPath: join(TMP, `ph-${seq++}.json`),
    orgIdResolver: { current: () => org, invalidate() {} },
    rewriteBlockDumpDir: join(TMP, 'dumps'),
    proxyStartedAt: 0,
    ...extra,
  })
}

const body = (extra = '') => JSON.stringify({
  model: 'claude-opus-4-7',
  system: [{ type: 'text', text: 'system prompt', cache_control: { type: 'ephemeral' } }],
  tools: [],
  messages: [{ role: 'user', content: 'do the work ' + extra }],
})

/** Drive one turn so the client learns this account's utilisation. */
async function prime(c: ProxyClient, sessionId: string) {
  const r = await c.handleRequest(body('prime'), {}, { sessionId })
  // The reading is recorded while the response streams — drain it first.
  await r.text()
  return r
}

describe('quota guard (e2e via handleRequest, guard enabled by fixture at 0.95)', () => {
  test('the FIRST turn is never blocked — there is no reading to judge yet', async () => {
    const c = mkClient(0.99)
    const r = await c.handleRequest(body(), {}, { sessionId: 'qg-first' })
    expect(r.status).not.toBe(400)
    await c.stop()
  })

  test('a turn on an account at 0.97 is refused once the reading exists', async () => {
    const c = mkClient(0.97)
    await prime(c, 'qg-block')
    const r = await c.handleRequest(body('second'), {}, { sessionId: 'qg-block' })
    expect(r.status).toBe(400)
    const j: any = await r.json()
    expect(j.error.type).toBe('quota_guard')
    expect(j.error.util5h).toBeCloseTo(0.97, 5)
    expect(j.error.threshold).toBeCloseTo(0.95, 5)
    await c.stop()
  })

  // Справка для карточки человеку: «аккаунт у линии» (прогноз) и «этот ход отбит» (факт) — разные
  // ответы, и различает их lastRefusedAt (запрос vibe-telegram-mcp-service-owner, 06.12.2026).
  test('lastRefusedAt is null until the guard actually refuses a turn of THIS session, then holds the time', async () => {
    const c = mkClient(0.97)
    await prime(c, 'qg-refused-at')
    expect(c.quotaHoldFor('qg-refused-at').holding).toBe(true)
    expect(c.quotaHoldFor('qg-refused-at').lastRefusedAt).toBeNull()
    const before = Date.now()
    const r = await c.handleRequest(body('second'), {}, { sessionId: 'qg-refused-at' })
    expect(r.status).toBe(400)
    const at = c.quotaHoldFor('qg-refused-at').lastRefusedAt
    expect(at).not.toBeNull()
    expect(at as number).toBeGreaterThanOrEqual(before)
    expect(c.quotaHoldFor('qg-other-session').lastRefusedAt).toBeNull()
    await c.stop()
  })

  // 🔴 Замер 26.09.2026 (b86b8146): отказ «95%, сброс в 21:10» пришёл через
  // минуту ПОСЛЕ сброса — сторож верил числу окна, которого уже не было.
  test('after the window reset time the old reading no longer holds turns', async () => {
    const c = new ProxyClient({
      config: { kaCacheTtlSec: 3600 },
      credentialsProvider: { getAccessToken: async () => 'fake-token', invalidate() {} },
      upstreamFetcher: quotaUpstream(0.97, 'org-full', -60),   // сброс был минуту назад
      prefixHistoryPath: join(TMP, `ph-${seq++}.json`),
      orgIdResolver: { current: () => 'org-full', invalidate() {} },
      rewriteBlockDumpDir: join(TMP, 'dumps'),
      proxyStartedAt: 0,
    })
    await prime(c, 'qg-reset-passed')
    const r = await c.handleRequest(body(), {}, { sessionId: 'qg-reset-passed' })
    expect(r.status).not.toBe(400)
    const hold = c.quotaHoldFor('qg-reset-passed')
    expect(hold.holding).toBe(false)
    expect(hold.util5h).toBeNull()
    await c.stop()
  })

  test('before the reset time the same reading still holds', async () => {
    const c = mkClient(0.97)
    await prime(c, 'qg-reset-ahead')
    expect(c.quotaHoldFor('qg-reset-ahead').holding).toBe(true)
    await c.stop()
  })

  test('the refusal opens with the marker downstream watchers key on', async () => {
    const c = mkClient(0.97)
    await prime(c, 'qg-marker')
    const r = await c.handleRequest(body('second'), {}, { sessionId: 'qg-marker' })
    const j: any = await r.json()
    // 🔴 CONTRACT: the CLI files an unknown-typed 400 as class `unknown`, so
    // this opening string is the only way a watcher can tell it is ours.
    expect(j.error.message.startsWith('Quota guard')).toBe(true)
    await c.stop()
  })

  test('the refusal names the account, the stop line and the way out', async () => {
    const c = mkClient(0.96)
    await prime(c, 'qg-fields')
    const r = await c.handleRequest(body('second'), {}, { sessionId: 'qg-fields' })
    const j: any = await r.json()
    expect(j.error.orgId).toBe('org-full')
    expect(j.error.resetAt).toBeGreaterThan(Math.floor(Date.now() / 1000))
    expect(j.error.consent.marker).toBe('[quota-ok]')
    expect(j.error.consent.http).toContain('qg-fields')
    expect(j.error.consent.http).toContain('/admin/quota-ok')
    // Что сказано про кэш, зависит от настоящего тепла сессии — см. describe ниже.
    await c.stop()
  })

  test('an account BELOW the stop line is not touched', async () => {
    const c = mkClient(0.80)
    await prime(c, 'qg-low')
    const r = await c.handleRequest(body('second'), {}, { sessionId: 'qg-low' })
    expect(r.status).not.toBe(400)
    await c.stop()
  })

  test('the reading is PER ACCOUNT — a full account does not stop an empty one', async () => {
    // Two clients, two accounts, one shared process in production. The full
    // one must not speak for the empty one.
    const full = mkClient(0.99, 'org-full')
    await prime(full, 'qg-on-full')
    const blocked = await full.handleRequest(body('x'), {}, { sessionId: 'qg-on-full' })
    expect(blocked.status).toBe(400)

    const empty = mkClient(0.10, 'org-empty')
    await prime(empty, 'qg-on-empty')
    const allowed = await empty.handleRequest(body('x'), {}, { sessionId: 'qg-on-empty' })
    expect(allowed.status).not.toBe(400)
    await full.stop(); await empty.stop()
  })

  test('the in-message marker releases the turn', async () => {
    const c = mkClient(0.97)
    await prime(c, 'qg-consent-marker')
    const r = await c.handleRequest(body('[quota-ok] go on'), {}, { sessionId: 'qg-consent-marker' })
    expect(r.status).not.toBe(400)
    await c.stop()
  })

  // Live 12.11.2026 20:14Z (dsh, session-8c0a4688): a harness assembles ONE turn
  // from several user messages in the same second — an injected hint, the
  // person's own "[%quota-ok%]", then a time-context note. Only the LAST user
  // message was scanned, so the founder's consent was invisible and the turn
  // looped on the same refusal. The current turn is EVERY user message after
  // the last assistant reply; consent anywhere in it counts.
  const multiUserTurn = (marker: string, priorTurnMarker = false) => JSON.stringify({
    model: 'claude-opus-4-7',
    system: [{ type: 'text', text: 'system prompt', cache_control: { type: 'ephemeral' } }],
    tools: [],
    messages: [
      { role: 'user', content: 'earlier ' + (priorTurnMarker ? marker : '') },
      { role: 'assistant', content: 'earlier answer' },
      { role: 'user', content: '<injected hint>' },
      { role: 'user', content: marker + ' go on' },
      { role: 'user', content: 'Time sampled while preparing turn 24' },
    ],
  })

  test('the marker counts in ANY user message of the current turn, not only the last one', async () => {
    const c = mkClient(0.97)
    await prime(c, 'qg-multi-user')
    const r = await c.handleRequest(multiUserTurn('[quota-ok]'), {}, { sessionId: 'qg-multi-user' })
    expect(r.status).not.toBe(400)
    await c.stop()
  })

  test('a marker from a PREVIOUS turn (before the last assistant reply) does not count', async () => {
    const c = mkClient(0.97)
    await prime(c, 'qg-old-marker')
    const stale = JSON.parse(multiUserTurn('[quota-ok]', true))
    stale.messages[3].content = 'go on'
    const r = await c.handleRequest(JSON.stringify(stale), {}, { sessionId: 'qg-old-marker' })
    expect(r.status).toBe(400)
    await c.stop()
  })

  test('an out-of-band grant releases the turn — the channel a sub-agent has', async () => {
    const c = mkClient(0.97)
    await prime(c, 'qg-consent-grant')
    grantConsent(GRANT_PATH, 'qg-consent-grant', 180)
    const r = await c.handleRequest(body('second'), {}, { sessionId: 'qg-consent-grant' })
    expect(r.status).not.toBe(400)
    await c.stop()
  })

  test('the grant is single-use — the next turn is refused again', async () => {
    const c = mkClient(0.97)
    await prime(c, 'qg-grant-once')
    grantConsent(GRANT_PATH, 'qg-grant-once', 180)
    const first = await c.handleRequest(body('a'), {}, { sessionId: 'qg-grant-once' })
    await first.text()
    const second = await c.handleRequest(body('b'), {}, { sessionId: 'qg-grant-once' })
    expect(second.status).toBe(400)
    await c.stop()
  })
})

// 🔴 Замер 06.12.2026: 19 сессий berezovskaya сняты с прогрева (quota_outlives_cache), а отказ сторожа
// продолжал писать «прогрев держит кэш тёплым» — читатель слал «продолжай» в мёртвый кэш.
// Ответ с настоящим числом токенов: без него прогрев «не вооружается» (ход меньше порога).
const BIG_SSE = 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":2,"output_tokens":1,"cache_read_input_tokens":150000,"cache_creation_input_tokens":0}}}\n\n'
  + 'event: message_stop\ndata: {"type":"message_stop"}\n\n'
function warmClient(util5h: number) {
  return mkClient(util5h, 'org-full', {
    upstreamFetcher: {
      fetch: async () => new Response(BIG_SSE, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'anthropic-organization-id': 'org-full',
          'anthropic-ratelimit-unified-5h-utilization': String(util5h),
          'anthropic-ratelimit-unified-5h-reset': String(Math.floor(Date.now() / 1000) + 1800),
          'anthropic-ratelimit-unified-status': 'allowed_warning',
        },
      }),
    } as any,
  })
}

describe('quota guard refusal text follows the real warmth of the session', () => {
  test('armed and freshly warmed session: the refusal promises a warm cache', async () => {
    const c = warmClient(0.97)
    await prime(c, 'qg-warm-text')
    const r = await c.handleRequest(body('second'), {}, { sessionId: 'qg-warm-text' })
    const j: any = await r.json()
    expect(j.error.message).toContain('Your cache stays warm')
    expect(j.error.message).not.toContain('NEW session')
    await c.stop()
  })

  test('session the keepalive has disarmed: the refusal says the cache is dead and asks for a new session', async () => {
    const c = warmClient(0.97)
    await prime(c, 'qg-dead-text')
    c.disarmSessions('test: quota_outlives_cache', 'qg-dead-text')
    const r = await c.handleRequest(body('second'), {}, { sessionId: 'qg-dead-text' })
    const j: any = await r.json()
    expect(j.error.type).toBe('quota_guard')
    expect(j.error.message.startsWith('Quota guard')).toBe(true)
    expect(j.error.message).toContain('NEW session')
    expect(j.error.message).not.toContain('Your cache stays warm')
    await c.stop()
  })
})
