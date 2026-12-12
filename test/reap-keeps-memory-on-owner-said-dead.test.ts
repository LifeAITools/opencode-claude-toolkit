/**
 * Снятие сессии по «мёртва» от ВНЕШНЕГО источника не стирает память о её линии.
 *
 * 🔴 ЧЕМ КУПЛЕНО (02.12.2026, живой случай a42fa9f1, роль lat-guru). Реестр присутствия назвал сессию
 * мёртвой в 16:13, хотя она ходила в 16:12; прокси её снял и ЗАОДНО стёр историю префиксов и закрепление
 * за организацией. В 16:32 сессия вернулась (кэш у Anthropic был тёплым, простой 20 минут при сроке 60), и
 * сторож переписи принял живой разговор за ПЕРВУЮ запись (`expected:cold-start`, ~246k токенов) и
 * заблокировал ход, потребовав согласия на трату, которой не было.
 *
 * Правило: `owner_said_dead` — чужое слово, не доказательство, что вернуться нельзя. Двигатель прогрева
 * снимается (греть некому), а память о линии и закрепление остаются до возрастной уборки.
 * `pid_gone` (процесса нет) — прежнее поведение: под тем же pid сессия не вернётся.
 */
import { describe, test, expect } from 'bun:test'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ProxyClient, type ProxyClientOptions } from '../src/proxy-client.js'

const TMP = mkdtempSync(join(tmpdir(), 'reap-keep-'))

function makeClient(reapReason: 'owner_said_dead' | 'pid_gone') {
  const sid = 'ses-reap-1'
  const fakeStore: any = {
    reapDead: () => [sid],
    lastReapReasons: () => new Map([[sid, reapReason]]),
    list: () => [],
    getOrCreate: () => ({}),
    get: () => undefined,
    delete: () => {},
    stopAll: () => {},
    isOwnerAlive: () => true,
  }
  const c = new ProxyClient({
    config: { kaCacheTtlSec: 60 },
    credentialsProvider: { getAccessToken: async () => 't', invalidate() {} },
    upstreamFetcher: { fetch: async () => new Response('{}') } as ProxyClientOptions['upstreamFetcher'],
    prefixHistoryPath: join(TMP, `ph-${reapReason}.json`),
    orgIdResolver: { current: () => 'org-x', invalidate() {} },
    rewriteBlockDumpDir: join(TMP, 'dumps'),
    proxyStartedAt: 0,
    eventEmitter: { emit: () => {} },
    sessionStore: fakeStore,
  } as never)
  const priv = c as unknown as { prefixHistory: Map<string, any>; sessionPins: Map<string, any>; lastRealTurnAt: Map<string, number> }
  priv.prefixHistory.set(`${sid}:lineageA`, { hashes: {}, lastReqAt: Date.now(), orgId: 'org-x' })
  priv.sessionPins.set(sid, { orgId: 'org-x' })
  return { c, priv, sid }
}

describe('снятие сессии: что стирается', () => {
  test('owner_said_dead: память о линии и закрепление ОСТАЮТСЯ', () => {
    const { c, priv, sid } = makeClient('owner_said_dead')
    expect(c.reapSessions()).toEqual([sid])
    expect(priv.prefixHistory.has(`${sid}:lineageA`)).toBe(true)
    expect(priv.sessionPins.has(sid)).toBe(true)
    c.stop()
  })

  test('pid_gone: память и закрепление стираются, как прежде', () => {
    const { c, priv, sid } = makeClient('pid_gone')
    expect(c.reapSessions()).toEqual([sid])
    expect(priv.prefixHistory.has(`${sid}:lineageA`)).toBe(false)
    expect(priv.sessionPins.has(sid)).toBe(false)
    c.stop()
  })

  // 12.12.2026, e21eaf20: номер процесса — обёртка, ходы идут через посредника; обёртка ушла, а сессия ходила секунды назад.
  test('pid_gone, но настоящий ход был минуту назад: память и закрепление ОСТАЮТСЯ', () => {
    const { c, priv, sid } = makeClient('pid_gone')
    priv.lastRealTurnAt.set(sid, Date.now() - 60_000)
    expect(c.reapSessions()).toEqual([sid])
    expect(priv.prefixHistory.has(`${sid}:lineageA`)).toBe(true)
    expect(priv.sessionPins.has(sid)).toBe(true)
    c.stop()
  })

  test('pid_gone и последний ход старше срока кэша: стирается, как прежде', () => {
    const { c, priv, sid } = makeClient('pid_gone')
    priv.lastRealTurnAt.set(sid, Date.now() - 2 * 3_600_000)
    expect(c.reapSessions()).toEqual([sid])
    expect(priv.prefixHistory.has(`${sid}:lineageA`)).toBe(false)
    expect(priv.sessionPins.has(sid)).toBe(false)
    c.stop()
  })
})
