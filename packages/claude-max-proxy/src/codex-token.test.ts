/**
 * Вход ChatGPT у двери Codex (12.12.2026: поставщик отозвал ключ при смене плана, а дверь про это не знала).
 *
 * Ключ обновления — ОДНОРАЗОВЫЙ и единственный на весь флот: ошибка здесь стоит нового входа человеком.
 * Поэтому проверяется не только «обновляется при 401», но и «не обновляется лишний раз».
 * Сеть подменена: ни одного запроса к поставщику.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodexAuthError, CodexTokenStore } from './codex-token'

const b64u = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
const jwt = (claims: Record<string, unknown>) => `${b64u({ alg: 'none' })}.${b64u(claims)}.sig`
const NOW = 1_800_000_000_000
const farFuture = Math.floor(NOW / 1000) + 10 * 86400

let dir: string
let path: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'codex-token-')); path = join(dir, 'auth.json') })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const writeAuth = (access: string, refresh = 'refresh-1') => writeFileSync(path, JSON.stringify({
  access_token: access, refresh_token: refresh, id_token: jwt({ email: 'a@x', 'https://api.openai.com/auth': { chatgpt_account_id: 'acc-1' } }),
  expires_at: farFuture, account_id: 'acc-1',
}))

function store(fetchImpl: typeof fetch) {
  return new CodexTokenStore({ authPath: path, tokenUrl: 'https://auth.test/oauth/token', clientId: 'cid', fetchImpl, now: () => NOW })
}
const okRefresh = (access: string, refresh: string): typeof fetch => (async () => new Response(JSON.stringify({
  access_token: access, refresh_token: refresh, id_token: jwt({ email: 'a@x', 'https://api.openai.com/auth': { chatgpt_account_id: 'acc-1' } }),
}), { status: 200 })) as any

describe('forceRefresh: поставщик отозвал ключ, который по календарю ещё живой', () => {
  test('обновляет ОДИН раз, записывает новый ключ и возвращает его', async () => {
    writeAuth(jwt({ exp: farFuture, n: 'old' }))
    let calls = 0
    const s = store((async (...a: any[]) => { calls++; return (okRefresh(jwt({ exp: farFuture, n: 'new' }), 'refresh-2') as any)(...a) }) as any)
    const failed = s.read().accessToken
    const next = await s.forceRefresh(failed)
    expect(calls).toBe(1)
    expect(next.accessToken).not.toBe(failed)
    expect(JSON.parse(readFileSync(path, 'utf8')).refresh_token).toBe('refresh-2')   // одноразовый ключ заменён тем, что выдал поставщик
  })

  test('если на диске уже другой ключ (его обновил кто-то ещё) — берёт его и НЕ тратит ключ обновления', async () => {
    writeAuth(jwt({ exp: farFuture, n: 'peer-already-rotated' }))
    let calls = 0
    const s = store((async () => { calls++; throw new Error('не должно вызываться') }) as any)
    const next = await s.forceRefresh(jwt({ exp: farFuture, n: 'the-one-that-failed' }))
    expect(calls).toBe(0)
    expect(next.accessToken).toBe(JSON.parse(readFileSync(path, 'utf8')).access_token)
  })

  test('параллельные отказы делят ОДНО обновление (ключ одноразовый)', async () => {
    writeAuth(jwt({ exp: farFuture, n: 'old' }))
    let calls = 0
    const s = store((async (...a: any[]) => { calls++; await new Promise(r => setTimeout(r, 20)); return (okRefresh(jwt({ exp: farFuture, n: 'new' }), 'refresh-2') as any)(...a) }) as any)
    const failed = s.read().accessToken
    await Promise.all([s.forceRefresh(failed), s.forceRefresh(failed), s.forceRefresh(failed)])
    expect(calls).toBe(1)
  })

  test('после неудачи следующая попытка НЕ идёт сразу (пауза), иначе одноразовый ключ долбится впустую', async () => {
    writeAuth(jwt({ exp: farFuture, n: 'old' }))
    let calls = 0
    let t = NOW
    const s = new CodexTokenStore({ authPath: path, tokenUrl: 'https://auth.test/t', clientId: 'cid', now: () => t,
      fetchImpl: (async () => { calls++; return new Response('{}', { status: 400 }) }) as any })
    const failed = s.read().accessToken
    await expect(s.forceRefresh(failed)).rejects.toBeInstanceOf(CodexAuthError)
    await expect(s.forceRefresh(failed)).rejects.toThrow(/cooldown|pause|пауз/i)
    expect(calls).toBe(1)
    t += 10 * 60_000                                                        // через время пауза снимается
    await expect(s.forceRefresh(failed)).rejects.toBeInstanceOf(CodexAuthError)
    expect(calls).toBe(2)
  })

  test('нет ключа обновления — понятный отказ, а не молчание', async () => {
    writeFileSync(path, JSON.stringify({ access_token: jwt({ exp: farFuture }), id_token: jwt({}), expires_at: farFuture, account_id: 'acc-1' }))
    const s = store((async () => { throw new Error('не должно вызываться') }) as any)
    await expect(s.forceRefresh(s.read().accessToken)).rejects.toThrow(/refresh_token|sign the door in again/)
  })
})
