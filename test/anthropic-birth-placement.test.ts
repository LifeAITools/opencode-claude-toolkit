/**
 * Выбор организации Anthropic при РОЖДЕНИИ сессии (слово фаундера 12.11.2026).
 *
 * Держит четыре обещания плана PRPs/anthropic-birth-placement/plan.md:
 *  (а) решает худшее окно с учётом скорости: при большом 5ч и почти исчерпанной неделе
 *      выигрывает организация, у которой неделя свободна;
 *  (б) живая сессия НЕ меняет организацию никогда (пин в памяти или в хранилище);
 *  (в) запретившие вход / без живого токена / неизмеренные — не кандидаты;
 *  (г) решать нечем — прежнее поведение (активная организация), и это названо.
 */
import { describe, test, expect } from 'bun:test'
import { mkdtempSync, writeFileSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { chooseBirthOrg, chooseNonWalledFallback, usageToWindows } from '../src/anthropic-birth-placement.js'
import { PlacementController, parsePlacementControl, CALIBRATED } from '../src/placement-control.js'
import { planPlacement } from '../src/placement.js'
import { OrgWallState } from '../src/org-wall-state'
import { ProxyClient, type ProxyClientOptions } from '../src/proxy-client.js'
import { OrgVault } from '../src/org-vault.js'

const H = 3_600_000
const NOW = Date.UTC(2026, 10, 12, 10, 0, 0)

describe('usageToWindows — ответ /api/oauth/usage в окна', () => {
  test('проценты → доля, ISO → мс; пустое окно — не ноль, а отсутствие', () => {
    const w = usageToWindows({
      five_hour: { utilization: 30, resets_at: '2026-11-12T13:30:00.203958+00:00' },
      seven_day: { utilization: null, resets_at: null },
    })
    expect(w).toEqual([{ name: '5h', util: 0.3, resetAt: Date.parse('2026-11-12T13:30:00.203958+00:00') }])
    expect(usageToWindows(null)).toEqual([])
  })
})

const alive = (orgId: string) => ({ orgId, needsRelogin: false, tokenAlive: true })
const reading = (orgId: string, u5: number, uWeek: number, at = NOW) => ({
  orgId, measuredAt: at,
  windows: [
    // 5ч: прошло 4ч из 5 → сброс через 1ч; неделя: прошло 6 суток → сброс через сутки
    { name: '5h', util: u5, resetAt: NOW + 1 * H },
    { name: 'week', util: uWeek, resetAt: NOW + 24 * H },
  ],
})

describe('chooseBirthOrg — тот же planPlacement, что у дверей OD/Go', () => {
  test('(а) неделя почти исчерпана при большом 5ч — выигрывает другая организация', () => {
    const r = chooseBirthOrg({
      candidates: [alive('org-weekly-hot'), alive('org-calm')],
      readings: new Map([
        // 5ч почти пуст, но неделя 95% и горит: до стены меньше суток до сброса — связывает
        ['org-weekly-hot', reading('org-weekly-hot', 0.05, 0.95)],
        // 5ч занят сильнее, но неделя свободна
        ['org-calm', reading('org-calm', 0.40, 0.10)],
      ]),
      pinsByOrg: new Map(), nowMs: NOW, maxReadingAgeMs: 15 * 60_000, seed: 's1',
    })
    expect(r.orgId).toBe('org-calm')
  })

  test('(в) запретившая вход и без живого токена — не кандидаты; осталась одна — не выбираем', () => {
    const r = chooseBirthOrg({
      candidates: [alive('org-a'), { orgId: 'org-denied', needsRelogin: true, tokenAlive: true }, { orgId: 'org-dead', needsRelogin: false, tokenAlive: false }],
      readings: new Map([['org-a', reading('org-a', 0.1, 0.1)], ['org-denied', reading('org-denied', 0, 0)], ['org-dead', reading('org-dead', 0, 0)]]),
      pinsByOrg: new Map(), nowMs: NOW, maxReadingAgeMs: 15 * 60_000, seed: 's',
    })
    expect(r.orgId).toBeNull()
    expect(r.skipped).toContain('живых организаций 1')
  })

  test('(г) свежо измерена одна из двух — сравнивать не с чем, прежнее поведение', () => {
    const r = chooseBirthOrg({
      candidates: [alive('org-a'), alive('org-b')],
      readings: new Map([['org-a', reading('org-a', 0.1, 0.1)], ['org-b', reading('org-b', 0.1, 0.1, NOW - 60 * 60_000)]]),
      pinsByOrg: new Map(), nowMs: NOW, maxReadingAgeMs: 15 * 60_000, seed: 's',
    })
    expect(r.orgId).toBeNull()
    expect(r.skipped).toContain('свежо измерено 1 из 2')
  })
})

// ── Сквозной путь через ProxyClient ───────────────────────────────────────────

const TMP = mkdtempSync(join(tmpdir(), 'birth-'))
/** Не читать настоящий вход Claude Code на машине: иначе снимок текущей учётки кладёт в
 *  тестовое хранилище живую организацию, и опрос/выбор видят лишнего кандидата. */
const ISOLATED = { credentialsPath: join(TMP, 'credentials.json'), claudeConfigDir: join(TMP, 'no-config'), accountConfigPath: join(TMP, 'no-claude.json') }
/** Ключ АКТИВНОЙ организации читается с диска (orgTokenMeta) — кладём его туда, как делает
 *  родной Claude Code; иначе активная выглядит «без живого ключа» и выбор не из чего. */
function writeActiveCreds(token: string, expiresAt: number) {
  writeFileSync(ISOLATED.credentialsPath, JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: null, expiresAt } }))
}
let seq = 0
const SSE = 'event: message_stop\ndata: {"type":"message_stop"}\n\n'
const body = (t = 'hi') => JSON.stringify({ model: 'claude-opus-4-8', messages: [{ role: 'user', content: t }] })

function setup(opts: { activeOrg?: string } = {}) {
  const vault = new OrgVault(join(TMP, `vault-${seq++}.json`))
  const exp = Date.now() + 3 * H
  vault.upsert({ orgId: 'org-a', accessToken: 'tok-a', refreshToken: null, expiresAt: exp, capturedAt: Date.now() })
  vault.upsert({ orgId: 'org-b', accessToken: 'tok-b', refreshToken: null, expiresAt: exp, capturedAt: Date.now() })
  const auth: string[] = []
  const active = { org: opts.activeOrg ?? 'org-a' }
  writeActiveCreds(active.org === 'org-a' ? 'tok-a' : 'tok-b', exp)
  const c = new ProxyClient({
    config: { kaCacheTtlSec: 1 },
    credentialsProvider: { getAccessToken: async () => (active.org === 'org-a' ? 'tok-a' : 'tok-b'), invalidate() {}, currentExpiresAt: () => exp },
    upstreamFetcher: { fetch: async (_u: string, init: any) => { auth.push(init.headers.authorization ?? init.headers.Authorization); return new Response(SSE, { status: 200, headers: { 'content-type': 'text/event-stream' } }) } },
    orgUsageReader: { read: async () => null },
    prefixHistoryPath: join(TMP, `ph-${seq++}.json`),
    orgIdResolver: { current: () => active.org, invalidate() {} },
    rewriteBlockDumpDir: join(TMP, 'dumps'),
    proxyStartedAt: 0,
    orgVault: vault,
    ...ISOLATED,
  } as ProxyClientOptions)
  const now = Date.now()
  const r5 = now + 1 * H, rW = now + 24 * H
  // org-a (активная) — неделя почти исчерпана и горит; org-b — свободна
  c._setOrgUsage({ orgId: 'org-a', measuredAt: now, windows: [{ name: '5h', util: 0.05, resetAt: r5 }, { name: 'week', util: 0.95, resetAt: rW }] })
  c._setOrgUsage({ orgId: 'org-b', measuredAt: now, windows: [{ name: '5h', util: 0.40, resetAt: r5 }, { name: 'week', util: 0.10, resetAt: rW }] })
  return { c, auth, vault, active }
}

describe('ProxyClient — выбор только при рождении', () => {
  test('новая сессия уходит на свободную организацию, а не на активную', async () => {
    const { c, auth, vault } = setup()
    const r = await c.handleRequest(body(), {}, { sessionId: 'born-1' })
    expect(r.status).toBe(200)
    expect(auth.at(-1)).toBe('Bearer tok-b')
    expect(vault.getPin('born-1')).toEqual({ orgId: 'org-b' })
    c.stop()
  })

  test('(б) живая сессия НЕ переезжает, даже когда запас перевернулся', async () => {
    const { c, auth } = setup()
    await c.handleRequest(body(), {}, { sessionId: 'live-1' })          // родилась на org-b
    const now = Date.now()
    c._setOrgUsage({ orgId: 'org-b', measuredAt: now, windows: [{ name: '5h', util: 0.99, resetAt: now + H }, { name: 'week', util: 0.99, resetAt: now + 24 * H }] })
    c._setOrgUsage({ orgId: 'org-a', measuredAt: now, windows: [{ name: '5h', util: 0.0, resetAt: now + H }, { name: 'week', util: 0.0, resetAt: now + 24 * H }] })
    await c.handleRequest(body('again'), {}, { sessionId: 'live-1' })
    expect(auth.at(-1)).toBe('Bearer tok-b')
    c.stop()
  })

  test('(б) пин из хранилища (после перезапуска прокси) не перебивается выбором', async () => {
    const { c, auth, vault } = setup()
    vault.setPin('restored-1', 'org-a')                       // сессия жила на org-a до перезапуска
    await c.handleRequest(body(), {}, { sessionId: 'restored-1' })
    expect(auth.at(-1)).toBe('Bearer tok-a')
    c.stop()
  })

  test('явная перезагрузка [%reload-ok%] остаётся выбором человека — текущий вход', async () => {
    const { c, auth } = setup()
    await c.handleRequest(body('go [%reload-ok%]'), {}, { sessionId: 'reload-1' })
    expect(auth.at(-1)).toBe('Bearer tok-a')
    c.stop()
  })
})

describe('опрос запаса — уважает 429 этого справочного вызова', () => {
  test('после 429 организация не опрашивается до retry-after', async () => {
    const vault = new OrgVault(join(TMP, `vault-${seq++}.json`))
    vault.upsert({ orgId: 'org-a', accessToken: 'tok-a', refreshToken: null, expiresAt: Date.now() + H, capturedAt: Date.now() })
    let calls = 0
    writeActiveCreds('tok-a', Date.now() + H)
    const c = new ProxyClient({
      config: { kaCacheTtlSec: 1, orgProactiveRefreshSec: 0 },
      credentialsProvider: { getAccessToken: async () => 'tok-a', invalidate() {} },
      upstreamFetcher: { fetch: async () => new Response(SSE, { status: 200 }) },
      orgUsageReader: { read: async () => { calls++; return { retryAfterSec: 96 } } },
      prefixHistoryPath: join(TMP, `ph-${seq++}.json`),
      orgIdResolver: { current: () => 'org-a', invalidate() {} },
      rewriteBlockDumpDir: join(TMP, 'dumps'), proxyStartedAt: 0, orgVault: vault, ...ISOLATED,
    } as ProxyClientOptions)
    await c._refreshOrgUsage()
    expect(calls).toBe(1)                 // о ней ничего не известно — один вызов сразу
    c._ageOrgUsageStart(2 * H)
    await c._refreshOrgUsage()
    await c._refreshOrgUsage()
    expect(calls).toBe(1)                 // дальше пауза 429 — повтора нет
    c.stop()
  })

  test('ПЕРЕЗАПУСК: запрет звонить от поставщика переживает рестарт — новый процесс не звонит (09.12.2026, TG 104418)', async () => {
    // Поставщик ответил 429 с retry-after; прокси перезапустили. Раньше он забывал просьбу и звонил сразу,
    // расходуя общий на машину лимит частоты этого вызова (12.11: retry-after вырос до 3300 с).
    const wallPath = join(TMP, `wall-${seq++}.json`)
    const mk = (reader: any, vaultName: string) => {
      const vault = new OrgVault(join(TMP, vaultName))
      vault.upsert({ orgId: 'org-a', accessToken: 'tok-a', refreshToken: null, expiresAt: Date.now() + H, capturedAt: Date.now() })
      writeActiveCreds('tok-a', Date.now() + H)
      return new ProxyClient({
        config: { kaCacheTtlSec: 1, orgProactiveRefreshSec: 0 },
        credentialsProvider: { getAccessToken: async () => 'tok-a', invalidate() {} },
        upstreamFetcher: { fetch: async () => new Response(SSE, { status: 200 }) },
        orgUsageReader: reader,
        prefixHistoryPath: join(TMP, `ph-${seq++}.json`),
        orgIdResolver: { current: () => 'org-a', invalidate() {} },
        rewriteBlockDumpDir: join(TMP, 'dumps'), proxyStartedAt: 0, orgVault: vault, orgWallStatePath: wallPath, ...ISOLATED,
      } as ProxyClientOptions)
    }
    let calls1 = 0
    // Просьба поставщика длиннее часового интервала между звонками (7200 с): иначе звонок остановил бы сам интервал
    // (его тоже хранит файл), а пауза осталась бы непроверенной.
    const c1 = mk({ read: async () => { calls1++; return { retryAfterSec: 7200 } } }, `vault-${seq++}.json`)
    await c1._refreshOrgUsage()
    expect(calls1).toBe(1)
    c1.stop()
    // «перезапуск»: новый ProxyClient, память пуста, файл стен общий
    let calls2 = 0
    const c2 = mk({ read: async () => { calls2++; return { data: {} } } }, `vault-${seq++}.json`)
    c2._ageOrgUsageStart(2 * H)
    // Час ПРОШЁЛ с последнего звонка (интервал не мешает) — но просьба поставщика ещё действует.
    ;(c2 as any).orgWalls.noteUsageCall('org-a', Date.now() - 90 * 60_000)
    await c2._refreshOrgUsage()
    expect(calls2).toBe(0)                // пауза пережила перезапуск — звонка нет
    c2.stop()
  })

  test('СТЕНА «ПОВТОРИТЬ ПОЗЖЕ» СНИМАЕТСЯ СВЕЖИМ ЗАМЕРОМ, а стена по сроку окна остаётся (11.12.2026, TG 105853: elisevruslan после ручного сброса Fable)', async () => {
    // Поставщик отказал по недельному счётчику одной модели (Fable), назвал только retry-after (~6 суток), общие окна ниже 100%.
    const wallPath = join(TMP, `wall-${seq++}.json`)
    const mk = (reader: any) => {
      const vault = new OrgVault(join(TMP, `vault-${seq++}.json`))
      vault.upsert({ orgId: 'org-a', accessToken: 'tok-a', refreshToken: null, expiresAt: Date.now() + H, capturedAt: Date.now() })
      writeActiveCreds('tok-a', Date.now() + H)
      return new ProxyClient({
        config: { kaCacheTtlSec: 1, orgProactiveRefreshSec: 0 },
        credentialsProvider: { getAccessToken: async () => 'tok-a', invalidate() {} },
        upstreamFetcher: { fetch: async () => new Response(SSE, { status: 200 }) },
        orgUsageReader: reader,
        prefixHistoryPath: join(TMP, `ph-${seq++}.json`),
        orgIdResolver: { current: () => 'org-a', invalidate() {} },
        rewriteBlockDumpDir: join(TMP, 'dumps'), proxyStartedAt: 0, orgVault: vault, orgWallStatePath: wallPath, ...ISOLATED,
      } as ProxyClientOptions)
    }
    const fresh = { data: { five_hour: { utilization: 0, resets_at: new Date(Date.now() + 3 * H).toISOString() }, seven_day: { utilization: 51, resets_at: new Date(Date.now() + 100 * H).toISOString() } } }
    const c = mk({ read: async () => fresh })
    c._ageOrgUsageStart(2 * H)
    ;(c as any).orgWalls.noteWall('org-a', { retry: Date.now() + 140 * H }, Date.now())
    expect((c as any).orgWalls.isWalled('org-a', Date.now())).toBe(true)
    await c._refreshOrgUsage()
    expect((c as any).orgWalls.isWalled('org-a', Date.now())).toBe(false)     // снята
    c.stop()
    // Стена по названному сроку окна тем же замером НЕ снимается.
    const wallPath2 = join(TMP, `wall-${seq++}.json`)
    const c2 = mk({ read: async () => fresh })
    ;(c2 as any).orgWalls = new OrgWallState(wallPath2)
    c2._ageOrgUsageStart(2 * H)
    ;(c2 as any).orgWalls.noteWall('org-a', { week: Date.now() + 50 * H }, Date.now())
    await c2._refreshOrgUsage()
    expect((c2 as any).orgWalls.isWalled('org-a', Date.now())).toBe(true)
    c2.stop()
  })

  test('истёкшая организация без refresh-токена не опрашивается вовсе', async () => {
    const vault = new OrgVault(join(TMP, `vault-${seq++}.json`))
    vault.upsert({ orgId: 'org-dead', accessToken: 'tok-d', refreshToken: null, expiresAt: Date.now() - H, capturedAt: Date.now() - 2 * H })
    let calls = 0
    const c = new ProxyClient({
      config: { kaCacheTtlSec: 1, orgProactiveRefreshSec: 0 },
      credentialsProvider: { getAccessToken: async () => 'x', invalidate() {} },
      upstreamFetcher: { fetch: async () => new Response(SSE, { status: 200 }) },
      orgUsageReader: { read: async () => { calls++; return { data: {} } } },
      prefixHistoryPath: join(TMP, `ph-${seq++}.json`),
      orgIdResolver: { current: () => null, invalidate() {} },
      rewriteBlockDumpDir: join(TMP, 'dumps'), proxyStartedAt: 0, orgVault: vault, ...ISOLATED,
    } as ProxyClientOptions)
    c._ageOrgUsageStart(2 * H)
    await c._refreshOrgUsage()
    expect(calls).toBe(0)
    c.stop()
  })
})

describe('запас из заголовков настоящего ответа — основной источник', () => {
  test('ответ с anthropic-ratelimit-unified-* наполняет запас; справочный вызов не нужен', async () => {
    const vault = new OrgVault(join(TMP, `vault-${seq++}.json`))
    vault.upsert({ orgId: 'org-a', accessToken: 'tok-a', refreshToken: null, expiresAt: Date.now() + H, capturedAt: Date.now() })
    let reads = 0
    writeActiveCreds('tok-a', Date.now() + H)
    const reset = Math.floor(Date.now() / 1000) + 3600
    const c = new ProxyClient({
      config: { kaCacheTtlSec: 1, orgProactiveRefreshSec: 0 },
      credentialsProvider: { getAccessToken: async () => 'tok-a', invalidate() {}, currentExpiresAt: () => Date.now() + H },
      upstreamFetcher: { fetch: async () => new Response(SSE, { status: 200, headers: {
        'content-type': 'text/event-stream',
        'anthropic-organization-id': 'org-a',
        'anthropic-ratelimit-unified-5h-utilization': '0.3', 'anthropic-ratelimit-unified-5h-reset': String(reset),
        'anthropic-ratelimit-unified-7d-utilization': '0.04', 'anthropic-ratelimit-unified-7d-reset': String(reset + 86400),
      } }) },
      orgUsageReader: { read: async () => { reads++; return { data: {} } } },
      prefixHistoryPath: join(TMP, `ph-${seq++}.json`),
      orgIdResolver: { current: () => 'org-a', invalidate() {} },
      rewriteBlockDumpDir: join(TMP, 'dumps'), proxyStartedAt: 0, orgVault: vault, ...ISOLATED,
    } as ProxyClientOptions)
    const r = await c.handleRequest(body(), {}, { sessionId: 'hdr-1' })
    await r.text()                                   // дочитать поток — ответ обработан целиком
    c._ageOrgUsageStart(2 * H)
    await c._refreshOrgUsage()
    expect(reads).toBe(0)
    c.stop()
  })
})

describe('после перезапуска измеренная организация не опрашивается первый час', () => {
  test('показание из ходов есть → справочный вызов ждёт часа после старта', async () => {
    const vault = new OrgVault(join(TMP, `vault-${seq++}.json`))
    vault.upsert({ orgId: 'org-a', accessToken: 'tok-a', refreshToken: null, expiresAt: Date.now() + H, capturedAt: Date.now() })
    writeActiveCreds('tok-a', Date.now() + H)
    let calls = 0
    const c = new ProxyClient({
      config: { kaCacheTtlSec: 1, orgProactiveRefreshSec: 0 },
      credentialsProvider: { getAccessToken: async () => 'tok-a', invalidate() {} },
      upstreamFetcher: { fetch: async () => new Response(SSE, { status: 200 }) },
      orgUsageReader: { read: async () => { calls++; return { data: {} } } },
      prefixHistoryPath: join(TMP, `ph-${seq++}.json`),
      orgIdResolver: { current: () => 'org-a', invalidate() {} },
      rewriteBlockDumpDir: join(TMP, 'dumps'), proxyStartedAt: 0, orgVault: vault, ...ISOLATED,
    } as ProxyClientOptions)
    c._setOrgUsage({ orgId: 'org-a', measuredAt: Date.now() - 2 * H, windows: [{ name: '5h', util: 0.1, resetAt: Date.now() + H }] })
    await c._refreshOrgUsage()
    expect(calls).toBe(0)
    c.stop()
  })
})

describe('новый вход снимает «нужен повторный вход»', () => {
  test('после нового ключа организация снова кандидат (ORG_RELOGIN_CLEARED)', async () => {
    const vault = new OrgVault(join(TMP, `vault-${seq++}.json`))
    vault.upsert({ orgId: 'org-n', accessToken: 'old-tok', refreshToken: null, expiresAt: Date.now() - H, capturedAt: Date.now() - 2 * H })
    const cfg = join(TMP, `claude-${seq++}.json`)
    writeFileSync(cfg, JSON.stringify({ oauthAccount: { organizationUuid: 'org-n', emailAddress: 'n@x' } }))
    const ev: any[] = []
    const c = new ProxyClient({
      config: { kaCacheTtlSec: 1, orgProactiveRefreshSec: 0 },
      credentialsProvider: { getAccessToken: async () => 'new-tok', invalidate() {}, currentExpiresAt: () => Date.now() + H },
      upstreamFetcher: { fetch: async () => new Response(SSE, { status: 200 }) },
      orgUsageReader: { read: async () => null },
      eventEmitter: { emit: (e: any) => ev.push(e) },
      prefixHistoryPath: join(TMP, `ph-${seq++}.json`),
      orgIdResolver: { current: () => 'org-n', invalidate() {} },
      rewriteBlockDumpDir: join(TMP, 'dumps'), proxyStartedAt: 0, orgVault: vault,
      ...ISOLATED, accountConfigPath: cfg,
    } as ProxyClientOptions)
    ;(c as any).orgRefreshCooldown.set('org-n', { until: Date.now() + 30 * 60_000, attempts: 3, needsRelogin: true })
    await c.snapshotCurrentAccount('credentials-changed')
    expect((c as any).orgRefreshCooldown.has('org-n')).toBe(false)
    expect(ev.some(e => e.kind === 'ORG_RELOGIN_CLEARED')).toBe(true)
    c.stop()
  })
})

describe('remeasureOrgUsage — «сбросили, перемерь» (фаундер 12.11.2026)', () => {
  function mk(reader: any) {
    const vault = new OrgVault(join(TMP, `vault-${seq++}.json`))
    vault.upsert({ orgId: 'org-r', accountEmail: 'r@x', accessToken: 'tok-r', refreshToken: null, expiresAt: Date.now() + H, capturedAt: Date.now() })
    writeActiveCreds('tok-x', Date.now() + H)
    return new ProxyClient({
      config: { kaCacheTtlSec: 1, orgProactiveRefreshSec: 0 },
      credentialsProvider: { getAccessToken: async () => 'tok-x', invalidate() {} },
      upstreamFetcher: { fetch: async () => new Response(SSE, { status: 200 }) },
      orgUsageReader: reader,
      prefixHistoryPath: join(TMP, `ph-${seq++}.json`),
      orgIdResolver: { current: () => 'org-other', invalidate() {} },
      rewriteBlockDumpDir: join(TMP, 'dumps'), proxyStartedAt: 0, orgVault: vault, ...ISOLATED,
    } as ProxyClientOptions)
  }
  test('старое 99% стирается, новое показание сразу (минуя часовой интервал)', async () => {
    const c = mk({ read: async () => ({ data: { five_hour: { utilization: 0, resets_at: '2026-11-12T18:00:00Z' } } }) })
    c._setOrgUsage({ orgId: 'org-r', measuredAt: Date.now(), windows: [{ name: '5h', util: 0.99, resetAt: Date.now() + H }] })
    const r = await c.remeasureOrgUsage('r@x')
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.windows[0]!.util).toBe(0)
    c.stop()
  })
  test('пауза 429 от Anthropic соблюдается и называется', async () => {
    const c = mk({ read: async () => ({ retryAfterSec: 300 }) })
    const a = await c.remeasureOrgUsage('org-r')
    expect(a.ok).toBe(false)
    const b = await c.remeasureOrgUsage('org-r')
    expect(b.ok).toBe(false)
    if (!b.ok) expect(b.retryAfterSec).toBeGreaterThan(0)
    c.stop()
  })
})

describe('регулятор поверх выбора при рождении (src/placement-control.ts)', () => {
  function client(cfg: object | null) {
    const vault = new OrgVault(join(TMP, `vault-${seq++}.json`))
    const exp = Date.now() + 3 * H
    vault.upsert({ orgId: 'org-a', accessToken: 'tok-a', refreshToken: null, expiresAt: exp, capturedAt: Date.now() })
    vault.upsert({ orgId: 'org-b', accessToken: 'tok-b', refreshToken: null, expiresAt: exp, capturedAt: Date.now() })
    writeActiveCreds('tok-a', exp)
    const cfgPath = join(TMP, `placement-${seq++}.json`)
    if (cfg) writeFileSync(cfgPath, JSON.stringify(cfg))
    const auth: string[] = []
    const c = new ProxyClient({
      config: { kaCacheTtlSec: 1, orgProactiveRefreshSec: 0 },
      credentialsProvider: { getAccessToken: async () => 'tok-a', invalidate() {}, currentExpiresAt: () => exp },
      upstreamFetcher: { fetch: async (_u: string, init: any) => { auth.push(init.headers.authorization ?? init.headers.Authorization); return new Response(SSE, { status: 200, headers: { 'content-type': 'text/event-stream' } }) } },
      orgUsageReader: { read: async () => null },
      prefixHistoryPath: join(TMP, `ph-${seq++}.json`),
      orgIdResolver: { current: () => 'org-a', invalidate() {} },
      rewriteBlockDumpDir: join(TMP, 'dumps'), proxyStartedAt: 0, orgVault: vault, ...ISOLATED,
      placementConfigPath: cfgPath,
    } as ProxyClientOptions)
    return { c, auth }
  }
  const now = () => Date.now()
  const both = (c: ProxyClient, a5: number, b5: number) => {
    c._setOrgUsage({ orgId: 'org-a', measuredAt: now(), windows: [{ name: '5h', util: a5, resetAt: now() + 4 * H }, { name: 'week', util: 0.1, resetAt: now() + 100 * H }] })
    c._setOrgUsage({ orgId: 'org-b', measuredAt: now(), windows: [{ name: '5h', util: b5, resetAt: now() + 4 * H }, { name: 'week', util: 0.1, resetAt: now() + 100 * H }] })
  }

  test('нет файла ручки — выбор прежний (свободнее — org-b)', async () => {
    const { c, auth } = client(null)
    both(c, 0.5, 0.1)
    await c.handleRequest(body(), {}, { sessionId: 'ctl-off' })
    expect(auth.at(-1)).toBe('Bearer tok-b')
    c.stop()
  })

  test('drain на org-a: вес растёт со временем отставания (slew), приток на неё растёт', async () => {
    // Регулятор шагает по ЧАСАМ ВЫБОРА (Date.now): двигаем часы, а не ждём их.
    const realNow = Date.now
    let clock = realNow()
    Date.now = () => clock
    try {
      const { c, auth } = client({ enabled: true, drain: [{ org: 'org-a', targetUtil: 0.99, deadline: new Date(clock + 4 * H).toISOString() }] })
      let early = 0, late = 0
      for (let step = 0; step < 12; step++) {
        both(c, 0.5, 0.1)                  // org-a не двигается — отставание от траектории растёт
        for (let i = 0; i < 10; i++) {
          await c.handleRequest(body(`s${step}-${i}`), {}, { sessionId: `ctl-d-${step}-${i}` })
          if (auth.at(-1) === 'Bearer tok-a') step < 2 ? early++ : step >= 9 ? late++ : 0
        }
        clock += 10 * 60_000
      }
      expect(late).toBeGreaterThan(early)
      expect(late).toBeGreaterThan(15)     // к концу — большинство новых на org-a
      c.stop()
    } finally {
      Date.now = realNow
    }
  }, 30_000)

  test('тормоз: прогноз уже посаженных ≥ цели — на org-a новых не шлём, даже под drain', async () => {
    const { c, auth } = client({ enabled: true, drain: [{ org: 'org-a', targetUtil: 0.9, deadline: new Date(now() + 4 * H).toISOString() }] })
    both(c, 0.89, 0.1)
    await c.handleRequest(body(), {}, { sessionId: 'ctl-brake' })
    expect(auth.at(-1)).toBe('Bearer tok-b')
    c.stop()
  })

  test('живая сессия под drain другой организации не переезжает', async () => {
    const { c, auth } = client(null)
    both(c, 0.5, 0.1)
    await c.handleRequest(body(), {}, { sessionId: 'ctl-live' })      // родилась на org-b
    writeFileSync(join(TMP, 'unused.json'), '{}')
    await c.handleRequest(body('again'), {}, { sessionId: 'ctl-live' })
    expect(auth.at(-1)).toBe('Bearer tok-b')
    c.stop()
  })
})

describe('перезапуск прокси не переселяет сессию, родившуюся на АКТИВНОЙ организации (12.11.2026)', () => {
  test('выбор совпал с активной → пин в хранилище; новый процесс на том же хранилище не переселяет', async () => {
    const vaultPath = join(TMP, `vault-${seq++}.json`)
    const exp = Date.now() + 3 * H
    const mkVault = () => {
      const v = new OrgVault(vaultPath)
      v.upsert({ orgId: 'org-a', accessToken: 'tok-a', refreshToken: null, expiresAt: exp, capturedAt: Date.now() })
      v.upsert({ orgId: 'org-b', accessToken: 'tok-b', refreshToken: null, expiresAt: exp, capturedAt: Date.now() })
      return v
    }
    writeActiveCreds('tok-a', exp)
    const mk = (auth: string[]) => new ProxyClient({
      config: { kaCacheTtlSec: 1, orgProactiveRefreshSec: 0 },
      credentialsProvider: { getAccessToken: async () => 'tok-a', invalidate() {}, currentExpiresAt: () => exp },
      upstreamFetcher: { fetch: async (_u: string, init: any) => { auth.push(init.headers.authorization ?? init.headers.Authorization); return new Response(SSE, { status: 200, headers: { 'content-type': 'text/event-stream' } }) } },
      orgUsageReader: { read: async () => null },
      prefixHistoryPath: join(TMP, `ph-${seq++}.json`),
      orgIdResolver: { current: () => 'org-a', invalidate() {} },
      rewriteBlockDumpDir: join(TMP, 'dumps'), proxyStartedAt: 0, orgVault: mkVault(), ...ISOLATED,
    } as ProxyClientOptions)
    const now = Date.now()
    const usage = (c: ProxyClient, a: number, b: number) => {
      c._setOrgUsage({ orgId: 'org-a', measuredAt: now, windows: [{ name: '5h', util: a, resetAt: now + 4 * H }, { name: 'week', util: 0.1, resetAt: now + 100 * H }] })
      c._setOrgUsage({ orgId: 'org-b', measuredAt: now, windows: [{ name: '5h', util: b, resetAt: now + 4 * H }, { name: 'week', util: 0.1, resetAt: now + 100 * H }] })
    }
    // Процесс 1: org-a (активная) свободнее → выбор совпал с активной.
    const auth1: string[] = []
    const c1 = mk(auth1)
    usage(c1, 0.1, 0.5)
    await c1.handleRequest(body(), {}, { sessionId: 'born-active' })
    expect(auth1.at(-1)).toBe('Bearer tok-a')
    c1.stop()
    expect(new OrgVault(vaultPath).getPin('born-active')).toEqual({ orgId: 'org-a' })
    // Процесс 2 (перезапуск): теперь свободнее org-b — живая сессия всё равно остаётся на org-a.
    const auth2: string[] = []
    const c2 = mk(auth2)
    usage(c2, 0.9, 0.1)
    await c2.handleRequest(body('again'), {}, { sessionId: 'born-active' })
    expect(auth2.at(-1)).toBe('Bearer tok-a')
    c2.stop()
  })
})

// ── 14.11.2026, TG 85936/85941: регулятор смотрел только на 5ч и затормозил relishev
// (5ч 0.77, неделя 0.56), а все новые сессии ушли на oeliseva с НЕДЕЛЕЙ 0.99. Тормоз не смеет
// отдать сессию аккаунту, который выбор по запасу ставит НИЖЕ затормаживаемого: отступать
// можно только на равный или лучший. Иначе «не упереться всем разом» само загоняет в стену.
describe('тормоз регулятора не гонит на аккаунт с почти пустой неделей', () => {
  const t = NOW
  const readings = new Map([
    ['rel', { orgId: 'rel', measuredAt: t, windows: [{ name: '5h', util: 0.77, resetAt: t + 2 * H }, { name: 'week', util: 0.56, resetAt: t + 5 * 24 * H }] }],
    ['oel', { orgId: 'oel', measuredAt: t, windows: [{ name: '5h', util: 0.42, resetAt: t + 3 * H }, { name: 'week', util: 0.99, resetAt: t + 31 * H }] }],
  ])
  const candidates = [
    { orgId: 'rel', needsRelogin: false, tokenAlive: true },
    { orgId: 'oel', needsRelogin: false, tokenAlive: true },
  ]
  test('rel заторможен по 5ч, но oel хуже по неделе — сессия идёт на rel', () => {
    const r = chooseBirthOrg({
      candidates, readings, pinsByOrg: new Map([['rel', 10], ['oel', 10]]), nowMs: t,
      maxReadingAgeMs: H, seed: 's1',
      weights: new Map([['rel', { weight: 0, mode: 'balance', reason: 'тормоз' }], ['oel', { weight: 1, mode: 'balance', reason: '' }]]),
    })
    expect(r.orgId).toBe('rel')
  })
  test('тормоз по-прежнему работает, когда запасной аккаунт не хуже', () => {
    const fine = new Map([
      ['rel', readings.get('rel')!],
      ['oel', { orgId: 'oel', measuredAt: t, windows: [{ name: '5h', util: 0.10, resetAt: t + 3 * H }, { name: 'week', util: 0.20, resetAt: t + 5 * 24 * H }] }],
    ])
    const r = chooseBirthOrg({
      candidates, readings: fine, pinsByOrg: new Map([['rel', 10], ['oel', 10]]), nowMs: t,
      maxReadingAgeMs: H, seed: 's1',
      weights: new Map([['rel', { weight: 0, mode: 'balance', reason: 'тормоз' }], ['oel', { weight: 1, mode: 'balance', reason: '' }]]),
    })
    expect(r.orgId).toBe('oel')
  })
})


// ── 17.11.2026, TG 89252: критерий фаундера — «агент отработал полную сессию и не упёрся в 97%
// пятичасового окна». Жёсткий тормоз: заторможенная не получает новых, пока есть другая, у которой
// недельная стена не у порога. Порядок по неделе решает только среди пропущенных тормозом.
describe('жёсткий тормоз пятичасового окна', () => {
  const t = NOW
  const mk = (a5: number, aw: number, b5: number, bw: number) => new Map([
    ['A', { orgId: 'A', measuredAt: t, windows: [{ name: '5h', util: a5, resetAt: t + 2 * H }, { name: 'week', util: aw, resetAt: t + 2 * 24 * H }] }],
    ['B', { orgId: 'B', measuredAt: t, windows: [{ name: '5h', util: b5, resetAt: t + 3 * H }, { name: 'week', util: bw, resetAt: t + 5 * 24 * H }] }],
  ])
  const cands = [{ orgId: 'A', needsRelogin: false, tokenAlive: true }, { orgId: 'B', needsRelogin: false, tokenAlive: true }]
  const braked = (org: string) => new Map([['A', { weight: org === 'A' ? 0 : 1, mode: 'balance', reason: '' }], ['B', { weight: org === 'B' ? 0 : 1, mode: 'balance', reason: '' }]])
  const run = (readings: Map<string, any>, weights: Map<string, any>, hardBrake: boolean) => chooseBirthOrg({
    candidates: cands, readings, pinsByOrg: new Map([['A', 5], ['B', 5]]), nowMs: t, maxReadingAgeMs: H, seed: 's', weights, hardBrake,
  })

  test('A лучше по порядку (неделя голоднее), но заторможена: жёстко — уходим на B', () => {
    const r = mk(0.5, 0.3, 0.5, 0.6)
    const w = new Map([['A', { weight: 1, mode: 'balance', reason: '' }], ['B', { weight: 1, mode: 'balance', reason: '' }]])
    expect(run(r, w, false).orgId).toBe('A')             // без тормоза порядок выбирает A — сценарий настоящий
    expect(run(r, braked('A'), false).orgId).toBe('A')   // мягко: тормоз отступает на лучшую по порядку
    expect(run(r, braked('A'), true).orgId).toBe('B')    // жёстко: не сажаем на заторможенную
  })
  test('жёсткий тормоз не загоняет в недельную стену: у единственной незаторможенной неделя 0.99 — остаёмся по-старому', () => {
    const r = mk(0.5, 0.3, 0.5, 0.99)
    expect(run(r, braked('A'), true).orgId).toBe('A')    // B у недельной стены: путь прежний, мягкий
  })
  test('никто не заторможен — жёсткий режим ничего не меняет', () => {
    const r = mk(0.5, 0.3, 0.5, 0.6)
    const w = new Map([['A', { weight: 1, mode: 'balance', reason: '' }], ['B', { weight: 1, mode: 'balance', reason: '' }]])
    expect(run(r, w, true).orgId).toBe(run(r, w, false).orgId)
  })
  test('затормозили обеих — регулятор уступает прежнему выбору (не оставляем без организации)', () => {
    const r = mk(0.95, 0.4, 0.95, 0.5)
    const w = new Map([['A', { weight: 0, mode: 'balance', reason: '' }], ['B', { weight: 0, mode: 'balance', reason: '' }]])
    const x = run(r, w, true)
    expect(x.orgId).toBeNull()
    expect(x.skipped).toContain('затормозил все')
  })
})

// ── 14.11.2026, TG 85965/85966/85967: «сравнивать не с чем» оставляло новую сессию на активной
// организации, а та была в стене. Возраст замера обязан работать ТОЛЬКО в сторону запрета.
describe('запасной выбор: сравнивать не с чем — не значит оставить в стене', () => {
  const stale = NOW - 2 * H                        // старше границы свежести (90 мин)
  const cand = [alive('org-active'), alive('org-free')]
  const mk = (activeWeek: number, freeWeek: number, at = stale) => new Map([
    ['org-active', { orgId: 'org-active', measuredAt: at, windows: [{ name: '5h', util: 0.4, resetAt: at + H }, { name: 'week', util: activeWeek, resetAt: at + 31 * H }] }],
    ['org-free', { orgId: 'org-free', measuredAt: at, windows: [{ name: '5h', util: 0.2, resetAt: at + H }, { name: 'week', util: freeWeek, resetAt: at + 6 * 24 * H }] }],
  ])

  // 12.12.2026: активная организация отключила вход по подписке (needsRelogin) — это отказ поставщика,
  // то есть стена: первая же сессия получала 403, и Sonnet становился недоступен всему прокси.
  test('активная не принимает вход по подписке — новая сессия уходит на живую', () => {
    const candRelogin = [ { orgId: 'org-active', needsRelogin: true, tokenAlive: true }, alive('org-free') ]
    const r = chooseNonWalledFallback({ candidates: candRelogin, readings: mk(0.1, 0.1), activeOrg: 'org-active', nowMs: NOW, seed: 's1' })
    expect(r.orgId).toBe('org-free')
  })

  test('активная в стене (неделя 100%) — уходим на живую, хотя замер старый', () => {
    const r = chooseNonWalledFallback({ candidates: cand, readings: mk(1.0, 0.1), activeOrg: 'org-active', nowMs: NOW, seed: 's1' })
    expect(r.orgId).toBe('org-free')
    expect(r.reason).toContain('в стене')
  })

  test('активная НЕ в стене — прежнее поведение, даже если замер старый', () => {
    const r = chooseNonWalledFallback({ candidates: cand, readings: mk(0.9, 0.1), activeOrg: 'org-active', nowMs: NOW, seed: 's1' })
    expect(r.orgId).toBeNull()
    expect(r.reason).toContain('не в стене')
  })

  test('сброс стены уже прошёл — старое «исчерпано» не запрет', () => {
    const readings = mk(1.0, 0.1)
    readings.set('org-active', { orgId: 'org-active', measuredAt: stale, windows: [{ name: '5h', util: 0.2, resetAt: NOW - H }, { name: 'week', util: 1.0, resetAt: NOW - H }] })
    const r = chooseNonWalledFallback({ candidates: cand, readings, activeOrg: 'org-active', nowMs: NOW, seed: 's1' })
    expect(r.orgId).toBeNull()
  })

  test('все живые в стене — остаёмся на активной (названная причина, не тишина)', () => {
    const r = chooseNonWalledFallback({ candidates: cand, readings: mk(1.0, 1.0), activeOrg: 'org-active', nowMs: NOW, seed: 's1' })
    expect(r.orgId).toBeNull()
    expect(r.reason).toContain('все живые')
  })

  test('неизмеренная живая — не «лучшая»: при известном запасе выбирается измеренная', () => {
    const readings = new Map([
      ['org-active', { orgId: 'org-active', measuredAt: stale, windows: [{ name: 'week', util: 1.0, resetAt: NOW + 31 * H }] }],
      ['org-free', { orgId: 'org-free', measuredAt: stale, windows: [{ name: 'week', util: 0.5, resetAt: NOW + 6 * 24 * H }] }],
    ])
    const r = chooseNonWalledFallback({ candidates: [...cand, alive('org-unknown')], readings, activeOrg: 'org-active', nowMs: NOW, seed: 's1' })
    expect(r.orgId).toBe('org-free')
  })

  test('одновременные рождения расходятся по seed, а не в одну организацию', () => {
    const readings = mk(1.0, 0.1)
    readings.set('org-free2', { orgId: 'org-free2', measuredAt: stale, windows: [{ name: '5h', util: 0.2, resetAt: stale + H }, { name: 'week', util: 0.1, resetAt: stale + 6 * 24 * H }] })
    const seen = new Set<string>()
    for (let i = 0; i < 24; i++) {
      const r = chooseNonWalledFallback({ candidates: [...cand, alive('org-free2')], readings, activeOrg: 'org-active', nowMs: NOW, seed: `s${i}` })
      if (r.orgId) seen.add(r.orgId)
    }
    expect(seen.size).toBeGreaterThan(1)
  })
})

describe('тормоз по НЕДЕЛЕ (слово фаундера 14.11.2026, TG 85965)', () => {
  const cfg = parsePlacementControl({ enabled: true })
  const win = (u5: number, u7: number, reset7InH: number) => [
    { name: '5h', util: u5, resetAt: NOW + 2 * H },
    { name: 'week', util: u7, resetAt: NOW + reset7InH * H },
  ]

  test('5ч свободно, неделя 99% со сбросом через сутки — приток выключен', () => {
    const out = new PlacementController().weight(cfg, 'oel', win(0.48, 0.99, 31), {}, NOW, true)
    expect(out?.braked).toBe(true)
    expect(out?.weight).toBe(0)
    expect(out?.reason).toContain('неделя')
  })

  test('неделя 99%, но сброс через 10 минут — не тормозим: стена снимается сама', () => {
    const out = new PlacementController().weight(cfg, 'oel', win(0.48, 0.99, 10 / 60), {}, NOW, true)
    expect(out?.braked).toBe(false)
  })

  test('неделя свободна — поведение прежнее (решает 5ч-ПИД)', () => {
    const out = new PlacementController().weight(cfg, 'rel', win(0.5, 0.5, 120), {}, NOW, true)
    expect(out?.braked).toBe(false)
    expect(out?.weight).toBe(1)
  })
})

describe('прокси: новая сессия при старых замерах не садится в стену (11:13Z 14.11)', () => {
  test('активная неделя 100%, замеры старше 90 мин → уходим на свободную', async () => {
    const { c, auth } = setup()
    const old = Date.now() - 2 * H
    c._setOrgUsage({ orgId: 'org-a', measuredAt: old, windows: [{ name: '5h', util: 0.4, resetAt: old + H }, { name: 'week', util: 1.0, resetAt: Date.now() + 31 * H }] })
    c._setOrgUsage({ orgId: 'org-b', measuredAt: old, windows: [{ name: '5h', util: 0.2, resetAt: old + H }, { name: 'week', util: 0.1, resetAt: Date.now() + 6 * 24 * H }] })
    await c.handleRequest(body(), {}, { sessionId: 'stale-wall-1' })
    expect(auth.at(-1)).toBe('Bearer tok-b')
    c.stop()
  })

  test('активная не в стене, замеры старые → остаёмся на активной', async () => {
    const { c, auth } = setup()
    const old = Date.now() - 2 * H
    c._setOrgUsage({ orgId: 'org-a', measuredAt: old, windows: [{ name: '5h', util: 0.4, resetAt: old + H }, { name: 'week', util: 0.9, resetAt: Date.now() + 31 * H }] })
    c._setOrgUsage({ orgId: 'org-b', measuredAt: old, windows: [{ name: '5h', util: 0.2, resetAt: old + H }, { name: 'week', util: 0.1, resetAt: Date.now() + 6 * 24 * H }] })
    await c.handleRequest(body(), {}, { sessionId: 'stale-free-1' })
    expect(auth.at(-1)).toBe('Bearer tok-a')
    c.stop()
  })
})

// ── Молчание о несостоявшемся выборе и было единственной уликой инцидента 11:13Z: запись о
// рождении отсутствовала, и это читалось как «всё хорошо». Причина обязана быть в журнале.
describe('выбор не состоялся — это записано, а не пропущено', () => {
  function clientWithEvents(events: any[]) {
    const vault = new OrgVault(join(TMP, `vault-${seq++}.json`))
    const exp = Date.now() + 3 * H
    vault.upsert({ orgId: 'org-a', accessToken: 'tok-a', refreshToken: null, expiresAt: exp, capturedAt: Date.now() })
    vault.upsert({ orgId: 'org-b', accessToken: 'tok-b', refreshToken: null, expiresAt: exp, capturedAt: Date.now() })
    writeActiveCreds('tok-a', exp)
    return new ProxyClient({
      config: { kaCacheTtlSec: 1 },
      credentialsProvider: { getAccessToken: async () => 'tok-a', invalidate() {}, currentExpiresAt: () => exp },
      upstreamFetcher: { fetch: async () => new Response(SSE, { status: 200, headers: { 'content-type': 'text/event-stream' } }) },
      orgUsageReader: { read: async () => null },
      prefixHistoryPath: join(TMP, `ph-${seq++}.json`),
      orgIdResolver: { current: () => 'org-a', invalidate() {} },
      rewriteBlockDumpDir: join(TMP, 'dumps'), proxyStartedAt: 0, orgVault: vault, ...ISOLATED,
      eventEmitter: { emit: (e: any) => events.push(e) },
    } as ProxyClientOptions)
  }

  test('активная не в стене, замеры устарели → ORG_PLACEMENT_SKIPPED с причиной', async () => {
    const events: any[] = []
    const c = clientWithEvents(events)
    const old = Date.now() - 2 * H
    c._setOrgUsage({ orgId: 'org-a', measuredAt: old, windows: [{ name: 'week', util: 0.9, resetAt: Date.now() + 31 * H }] })
    c._setOrgUsage({ orgId: 'org-b', measuredAt: old, windows: [{ name: 'week', util: 0.1, resetAt: Date.now() + 6 * 24 * H }] })
    await c.handleRequest(body(), {}, { sessionId: 'skip-logged' })
    const ev = events.find(e => e.kind === 'ORG_PLACEMENT_SKIPPED')
    expect(ev).toBeTruthy()
    expect(ev.msg).toContain('свежо измерено 0 из 2')
    expect(ev.msg).toContain('остаётся на активной')
    c.stop()
  })

  test('активная в стене → ORG_PLACED by safety, а не молчание', async () => {
    const events: any[] = []
    const c = clientWithEvents(events)
    const old = Date.now() - 2 * H
    c._setOrgUsage({ orgId: 'org-a', measuredAt: old, windows: [{ name: 'week', util: 1.0, resetAt: Date.now() + 31 * H }] })
    c._setOrgUsage({ orgId: 'org-b', measuredAt: old, windows: [{ name: 'week', util: 0.1, resetAt: Date.now() + 6 * 24 * H }] })
    await c.handleRequest(body(), {}, { sessionId: 'safety-logged' })
    const ev = events.find(e => e.kind === 'ORG_PLACED')
    expect(ev).toBeTruthy()
    expect(ev.msg).toContain('placed by safety')
    c.stop()
  })
})

// ── 14.11.2026: после перезапуска прокси карта запасов ПУСТА, и первое рождение честно
// получает «сравнивать не с чем». Снимок сторожа квоты поднимается при старте; NULL в нём —
// не ноль (правило null-is-not-zero-in-measurements).
describe('снимок запаса при старте: пустая память не роняет новую сессию в стену', () => {
  function seededClient(quotaFile: object, events: any[] = []) {
    const vaultPath = join(TMP, `vault-${seq++}.json`)
    const exp = Date.now() + 3 * H
    const vault = new OrgVault(vaultPath)
    vault.upsert({ orgId: 'org-a', accessToken: 'tok-a', refreshToken: null, expiresAt: exp, capturedAt: Date.now() })
    vault.upsert({ orgId: 'org-b', accessToken: 'tok-b', refreshToken: null, expiresAt: exp, capturedAt: Date.now() })
    writeActiveCreds('tok-a', exp)
    const qp = join(TMP, `quota-${seq++}.json`)
    writeFileSync(qp, JSON.stringify(quotaFile))
    const auth: string[] = []
    const c = new ProxyClient({
      config: { kaCacheTtlSec: 1 },
      credentialsProvider: { getAccessToken: async () => 'tok-a', invalidate() {}, currentExpiresAt: () => exp },
      upstreamFetcher: { fetch: async (_u: string, init: any) => { auth.push(init.headers.authorization ?? init.headers.Authorization); return new Response(SSE, { status: 200, headers: { 'content-type': 'text/event-stream' } }) } },
      orgUsageReader: { read: async () => null },
      prefixHistoryPath: join(TMP, `ph-${seq++}.json`),
      orgIdResolver: { current: () => 'org-a', invalidate() {} },
      rewriteBlockDumpDir: join(TMP, 'dumps'), proxyStartedAt: 0, orgVault: vault, ...ISOLATED,
      quotaStatusPath: qp,
      eventEmitter: { emit: (e: any) => events.push(e) },
    } as ProxyClientOptions)
    return { c, auth }
  }
  const iso = (d: number) => new Date(d).toISOString()

  test('активная (org-a) в стене по снимку, org-b жива → сессия уходит на org-b', async () => {
    const now = Date.now()
    const { c, auth } = seededClient({
      updatedAt: iso(now),
      accounts: {
        'org-a': { issuedAt: iso(now), util5h: 0.4, util7d: 1.0, resetAt: now + H, resetAt7d: now + 31 * H },
        'org-b': { issuedAt: iso(now), util5h: 0.2, util7d: 0.1, resetAt: now + H, resetAt7d: now + 6 * 24 * H },
      },
    })
    await c.handleRequest(body(), {}, { sessionId: 'seed-1' })
    expect(auth.at(-1)).toBe('Bearer tok-b')
    c.stop()
  })

  test('неделя в снимке NULL — окно НЕ добавляется (null не становится нулём)', async () => {
    const now = Date.now()
    const { c } = seededClient({
      updatedAt: iso(now),
      accounts: {
        'org-a': { issuedAt: iso(now), util5h: 0.9, util7d: null, resetAt: now + H, resetAt7d: null },
        'org-b': { issuedAt: iso(now), util5h: 0.2, util7d: 0.1, resetAt: now + H, resetAt7d: now + 6 * 24 * H },
      },
    })
    const a = c._getOrgUsage('org-a')
    expect(a?.windows.map(w => w.name)).toEqual(['5h'])      // недели нет вовсе
    expect(c._getOrgUsage('org-b')?.windows.map(w => w.name)).toEqual(['5h', 'week'])
    c.stop()
  })

  test('снимка нет — прежнее поведение (активная), и это не ошибка', async () => {
    const { c, auth } = seededClient({ accounts: {} })
    await c.handleRequest(body(), {}, { sessionId: 'seed-missing' })
    expect(auth.at(-1)).toBe('Bearer tok-a')
    c.stop()
  })
})

// ── 14.11.2026, 12:06Z: у недельного окна 0.99 поставщик отвечает 429 задолго до 1.00
// (oeliseva: retry-after 110 787 с, сброс 15.11 18:00Z). «0.99» — это стена, а не запас.
describe('почти исчерпанная неделя — это стена, а не «лучше соседа»', () => {
  const stale = NOW - 2 * H
  const cand = [alive('org-active'), alive('org-free')]
  const mk = (activeWeek: number, resetInH: number) => new Map([
    ['org-active', { orgId: 'org-active', measuredAt: stale, windows: [{ name: '5h', util: 0.4, resetAt: NOW + resetInH * H }, { name: 'week', util: activeWeek, resetAt: NOW + resetInH * H }] }],
    ['org-free', { orgId: 'org-free', measuredAt: stale, windows: [{ name: 'week', util: 0.1, resetAt: NOW + 6 * 24 * H }] }],
  ])

  test('неделя 0.99 со сбросом через 31 ч — активная запрещена, уходим', () => {
    const r = chooseNonWalledFallback({ candidates: cand, readings: mk(0.99, 31), activeOrg: 'org-active', nowMs: NOW, seed: 's1' })
    expect(r.orgId).toBe('org-free')
  })

  test('неделя 0.99, но сброс через 20 минут — ДЛЯ РОЖДЕНИЯ всё равно стена (замер 15.11.2026)', () => {
    // Повод — живой случай: сессия 3359b8b0 родилась за 12 минут до сброса недели oeliseva
    // (util7d 1.00) и получила 429 на первом же ходе. «Снимается сама» верно для того, кто
    // ждёт; новорождённый эти 12 минут не работает.
    const readings = new Map([
      ['org-active', { orgId: 'org-active', measuredAt: stale, windows: [{ name: 'week', util: 0.99, resetAt: NOW + 20 / 60 * H }] }],
    ])
    const r = chooseNonWalledFallback({ candidates: cand, readings, activeOrg: 'org-active', nowMs: NOW, seed: 's1' })
    expect(r.orgId).toBe('org-free')
  })

  test('сброс уже прошёл — запрета нет: устарело показание, а не стена', () => {
    const readings = new Map([
      ['org-active', { orgId: 'org-active', measuredAt: stale, windows: [{ name: 'week', util: 1.0, resetAt: NOW - 5 * 60_000 }] }],
    ])
    const r = chooseNonWalledFallback({ candidates: cand, readings, activeOrg: 'org-active', nowMs: NOW, seed: 's1' })
    expect(r.orgId).toBeNull()
    expect(r.reason).toContain('не в стене')
  })

  test('флаг «поставщик отказал» запрещает даже при util 0.5', () => {
    const readings = new Map([
      ['org-active', { orgId: 'org-active', measuredAt: stale, exhausted: true, windows: [{ name: '5h', util: 0.5, resetAt: NOW + 3 * H }] }],
    ])
    const r = chooseNonWalledFallback({ candidates: cand, readings, activeOrg: 'org-active', nowMs: NOW, seed: 's1' })
    expect(r.orgId).toBe('org-free')
  })
})

describe('снимок читает И `orgs`: знание об отказе не исчезает вместе с замером', () => {
  function clientFromQuota(quotaFile: object) {
    const vault = new OrgVault(join(TMP, `vault-${seq++}.json`))
    const exp = Date.now() + 3 * H
    vault.upsert({ orgId: 'org-a', accessToken: 'tok-a', refreshToken: null, expiresAt: exp, capturedAt: Date.now() })
    vault.upsert({ orgId: 'org-b', accessToken: 'tok-b', refreshToken: null, expiresAt: exp, capturedAt: Date.now() })
    writeActiveCreds('tok-a', exp)
    const qp = join(TMP, `quota-${seq++}.json`)
    writeFileSync(qp, JSON.stringify(quotaFile))
    const auth: string[] = []
    const c = new ProxyClient({
      config: { kaCacheTtlSec: 1 },
      credentialsProvider: { getAccessToken: async () => 'tok-a', invalidate() {}, currentExpiresAt: () => exp },
      upstreamFetcher: { fetch: async (_u: string, init: any) => { auth.push(init.headers.authorization ?? init.headers.Authorization); return new Response(SSE, { status: 200, headers: { 'content-type': 'text/event-stream' } }) } },
      orgUsageReader: { read: async () => null },
      prefixHistoryPath: join(TMP, `ph-${seq++}.json`),
      orgIdResolver: { current: () => 'org-a', invalidate() {} },
      rewriteBlockDumpDir: join(TMP, 'dumps'), proxyStartedAt: 0, orgVault: vault, ...ISOLATED,
      quotaStatusPath: qp,
    } as ProxyClientOptions)
    return { c, auth }
  }

  test('в `accounts` организации нет, а в `orgs` она exhausted — новая сессия её не берёт', async () => {
    const now = Date.now()
    const { c, auth } = clientFromQuota({
      updatedAt: new Date(now).toISOString(),
      accounts: {},                                        // свежего замера нет вовсе
      orgs: [
        { orgId: 'org-a', status: 'exhausted', windowsSource: 'carried', windowsAt: new Date(now - H).toISOString(), util5h: 0, util7d: 0.99, reset5hAt: null, reset7dAt: new Date(now + 30 * H).toISOString() },
        { orgId: 'org-b', status: 'active', windowsSource: 'measured', windowsAt: new Date(now).toISOString(), util5h: 0.2, util7d: 0.1, reset5hAt: new Date(now + 3 * H).toISOString(), reset7dAt: new Date(now + 6 * 24 * H).toISOString() },
      ],
    })
    await c.handleRequest(body(), {}, { sessionId: 'orgs-only-1' })
    expect(auth.at(-1)).toBe('Bearer tok-b')
    expect(c._getOrgUsage('org-a')?.exhausted).toBe(true)
    c.stop()
  })
})

// ── 15.11.2026, 17:48:42Z: организация с неделей 1.00 осталась «не в стене», и новая сессия
//    получила 429 на первом ходе. Две причины, обе закрыты здесь.
describe('«поставщик отказал» — это знание, которое не теряется', () => {
  function client(reader: () => Promise<any>, fetchImpl: () => Response) {
    const vault = new OrgVault(join(TMP, `vault-${seq++}.json`))
    const exp = Date.now() + 3 * H
    vault.upsert({ orgId: 'org-a', accessToken: 'tok-a', refreshToken: null, expiresAt: exp, capturedAt: Date.now() })
    writeActiveCreds('tok-a', exp)
    return new ProxyClient({
      config: { kaCacheTtlSec: 1, orgProactiveRefreshSec: 0 },
      credentialsProvider: { getAccessToken: async () => 'tok-a', invalidate() {}, currentExpiresAt: () => exp },
      upstreamFetcher: { fetch: async () => fetchImpl() },
      orgUsageReader: { read: reader as any },
      prefixHistoryPath: join(TMP, `ph-${seq++}.json`),
      orgIdResolver: { current: () => 'org-a', invalidate() {} },
      rewriteBlockDumpDir: join(TMP, 'dumps'), proxyStartedAt: 0, orgVault: vault, ...ISOLATED,
    } as ProxyClientOptions)
  }

  test('справочный замер окна НЕ снимает флаг отказа', async () => {
    const c = client(async () => ({ data: { five_hour: { utilization: 0, resets_at: null }, seven_day: { utilization: 90, resets_at: null } } }), () => new Response(SSE, { status: 200 }))
    c._setOrgUsage({ orgId: 'org-a', measuredAt: Date.now() - 2 * H, exhausted: true, windows: [{ name: 'week', util: 1.0, resetAt: Date.now() + 12 * 60_000 }] })
    await c._refreshOrgUsage()
    expect(c._getOrgUsage('org-a')?.exhausted).toBe(true)
    c.stop()
  })

  test('429 с именем организации записывает отказ под её именем и с окнами ответа', async () => {
    const reset7d = Math.floor(Date.now() / 1000) + 600
    const c = client(async () => null, () => new Response(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'exceeded' } }), {
      status: 429,
      headers: {
        'content-type': 'application/json',
        'anthropic-organization-id': 'org-a',
        'anthropic-ratelimit-unified-5h-utilization': '0',
        'anthropic-ratelimit-unified-7d-utilization': '1',
        'anthropic-ratelimit-unified-7d-reset': String(reset7d),
        'retry-after': '600',
      },
    }))
    await c.handleRequest(body(), {}, { sessionId: 'r429-1' }).then(r => r.text()).catch(() => null)
    const reading = c._getOrgUsage('org-a')
    expect(reading?.exhausted).toBe(true)
    expect(reading?.windows.find(w => w.name === 'week')?.util).toBe(1)
    c.stop()
  })
})

// ── 15.11.2026 (задача 415127b2): безымянный запрос — это НЕ сессия.
// Замер фаундера 14.11: 42 «рождения» проб dsh-availability-report (ping max_tokens 1,
// idSource=none) сделали из одного распределителя «агентов 47». Метка `anon-*` выдаётся на
// ОДИН запрос, поэтому пин под ней защищать нечего, а сам пин живёт вечно и считается агентом.
describe('безымянный запрос не закрепляется за организацией', () => {
  function client() {
    const vault = new OrgVault(join(TMP, `vault-${seq++}.json`))
    const exp = Date.now() + 3 * H
    vault.upsert({ orgId: 'org-a', accessToken: 'tok-a', refreshToken: null, expiresAt: exp, capturedAt: Date.now() })
    writeActiveCreds('tok-a', exp)
    const c = new ProxyClient({
      config: { kaCacheTtlSec: 1, orgProactiveRefreshSec: 0 },
      credentialsProvider: { getAccessToken: async () => 'tok-a', invalidate() {}, currentExpiresAt: () => exp },
      upstreamFetcher: { fetch: async () => new Response(SSE, { status: 200, headers: { 'content-type': 'text/event-stream', 'anthropic-organization-id': 'org-a' } }) },
      orgUsageReader: { read: async () => null },
      prefixHistoryPath: join(TMP, `ph-${seq++}.json`),
      orgIdResolver: { current: () => 'org-a', invalidate() {} },
      rewriteBlockDumpDir: join(TMP, 'dumps'), proxyStartedAt: 0, orgVault: vault, ...ISOLATED,
    } as ProxyClientOptions)
    return { c, vault }
  }

  test('idSource=none → ни пина в памяти, ни записи в хранилище', async () => {
    const { c, vault } = client()
    const sid = 'anon-' + Date.now().toString(36)
    await c.handleRequest(body(), {}, { sessionId: sid, idSource: 'none' }).then(r => r.text())
    expect(c.orgSurface().sessions.find(s => s.sessionId === sid)?.pinnedOrg ?? null).toBeNull()
    expect(vault.getPin(sid)).toBeNull()
    c.stop()
  })

  test('именованная сессия закрепляется как раньше', async () => {
    const { c } = client()
    await c.handleRequest(body(), {}, { sessionId: 'named-1' }).then(r => r.text())
    expect(c.orgSurface().sessions.find(s => s.sessionId === 'named-1')?.pinnedOrg).toBe('org-a')
    c.stop()
  })
})

// ── 15.11.2026 (TG 87399): «5ч на 97% но не упереться; недельную на 100%, упереться минимальным
//    количеством; максимизировать использование лимита при минимуме жёстких отказов».
describe('цели окон разведены: 5ч к 0.97, недельный тормоз 0.98', () => {
  test('умолчания калибровки: 0.97 для 5ч и 0.98 для недели (не одно число на оба окна)', () => {
    expect(CALIBRATED.balanceTargetUtil).toBe(0.97)
    expect(CALIBRATED.weekBrakeUtil).toBe(0.98)
    const cfg = parsePlacementControl(null)
    expect(cfg.balanceTargetUtil).toBe(0.97)
    expect(cfg.weekBrakeUtil).toBe(0.98)
  })

  test('неделя 0.97 — ещё кормим (цель «до 100%»), 0.985 — тормозим (поставщик отказывает уже при 0.99)', () => {
    const cfg = parsePlacementControl({ enabled: true })
    const win = (u5: number, u7: number, reset7InH: number) => [
      { name: '5h', util: u5, resetAt: NOW + 2 * H },
      { name: 'week', util: u7, resetAt: NOW + reset7InH * H },
    ]
    const under = new PlacementController().weight(cfg, 'oel', win(0.2, 0.97, 31), {}, NOW, true)
    expect(under?.braked).toBe(false)
    const over = new PlacementController().weight(cfg, 'oel', win(0.2, 0.985, 31), {}, NOW, true)
    expect(over?.braked).toBe(true)
    expect(over?.weight).toBe(0)
  })

  test('ни одна стена не грозит — приток идёт туда, чей остаток умрёт раньше', () => {
    const now = NOW
    const mk = (name: string, reset7H: number) => ({
      name,
      windows: [
        { name: '5h', util: 0.2, resetAt: now + 3 * H },
        { name: 'week', util: 0.2, resetAt: now + reset7H * H },
      ],
      activeAgents: 0,
    })
    const plan = planPlacement([mk('soon', 24), mk('far', 144)], now, 'seed')
    expect(plan.org?.name).toBe('soon')
  })
})

describe('modelScopedWeekly — недельный счётчик по модели (Fable)', () => {
  test('берёт weekly_scoped с моделью, общую неделю и сессию не трогает', async () => {
    const { modelScopedWeekly } = await import('../src/anthropic-birth-placement.js')
    const r = modelScopedWeekly({ limits: [
      { kind: 'session', percent: 46, resets_at: 'a', scope: null },
      { kind: 'weekly_all', percent: 43, resets_at: 'b', scope: null },
      { kind: 'weekly_scoped', percent: 86, resets_at: '2026-12-02T13:59:59Z', scope: { model: { id: null, display_name: 'Fable' }, surface: null } },
    ] } as any)
    expect(r).toEqual([{ model: 'Fable', util: 0.86, resetAt: '2026-12-02T13:59:59Z' }])
  })
  test('нет поля, кривые записи, нет имени модели — пустой список, не исключение', async () => {
    const { modelScopedWeekly } = await import('../src/anthropic-birth-placement.js')
    expect(modelScopedWeekly(null)).toEqual([])
    expect(modelScopedWeekly({} as any)).toEqual([])
    expect(modelScopedWeekly({ limits: [{ kind: 'weekly_scoped', percent: 'x', scope: { model: { display_name: 'Fable' } } }, { kind: 'weekly_scoped', percent: 5, scope: null }] } as any)).toEqual([])
  })
})

// ── Число агентов для выбора — работающие, а не закреплённые (слово фаундера 04.12.2026, TG 100618) ──
// Замер того дня: на relishev закреплено 152, по реестру присутствия живы 22, ходили за 30 минут 11.
// Мёртвые закрепления раздували число агентов, а модель делит на него скорость расхода окна.
describe('ProxyClient — агентов на организации считаем по работающим', () => {
  test('закреплённая сессия с давним ходом (или без хода) не считается агентом организации', () => {
    const { c } = setup()
    const now = Date.now()
    c._seedSessionForTest('live-a', 'org-a', now - 60_000)
    c._seedSessionForTest('live-b', 'org-a', now - 14 * 60_000)
    c._seedSessionForTest('stale', 'org-a', now - 40 * 60_000)    // ход старше окна 15 мин
    c._seedSessionForTest('never', 'org-a', null)                 // отметки хода нет вовсе
    c._seedSessionForTest('other', 'org-b', now - 30_000)
    const m = c._workingAgentsNow(now)
    expect(m.get('org-a')).toBe(2)
    expect(m.get('org-b')).toBe(1)
    c.stop()
  })
})

// ── Прогрев переписал кэш: рядом с событием остаётся дамп отправленного тела (04.12.2026, TG 101087) ──
// Вопрос фаундера «наша сторона или Anthropic» упёрся в то, что тело запроса прокси хранит минуты.
describe('ProxyClient — прогрев переписал кэш: событие несёт путь к дампу тела', () => {
  test('KA_PARTIAL_REWRITE содержит dumpPath, файл существует и в нём тело, отправленное прогревом', () => {
    const events: any[] = []
    const c = (() => {
      const vault = new OrgVault(join(TMP, `vault-${seq++}.json`))
      const exp = Date.now() + 3 * H
      vault.upsert({ orgId: 'org-a', accessToken: 'tok-a', refreshToken: null, expiresAt: exp, capturedAt: Date.now() })
      writeActiveCreds('tok-a', exp)
      return new ProxyClient({
        config: { kaCacheTtlSec: 1 },
        credentialsProvider: { getAccessToken: async () => 'tok-a', invalidate() {}, currentExpiresAt: () => exp },
        upstreamFetcher: { fetch: async () => new Response(SSE, { status: 200, headers: { 'content-type': 'text/event-stream' } }) },
        orgUsageReader: { read: async () => null },
        prefixHistoryPath: join(TMP, `ph-${seq++}.json`),
        orgIdResolver: { current: () => 'org-a', invalidate() {} },
        rewriteBlockDumpDir: join(TMP, 'dumps-ka'), proxyStartedAt: 0, orgVault: vault, ...ISOLATED,
        eventEmitter: { emit: (e: any) => events.push(e) },
      } as ProxyClientOptions)
    })()
    const sent = JSON.stringify({ model: 'claude-sonnet-5-5', system: [{ type: 'text', text: 'SYS' }], tools: [{ name: 't1' }], messages: [{ role: 'user', content: 'hello' }] })
    c._onKaPartialRewriteForTest('session-xyz', {
      lineageKey: 'L1', role: 'main', cacheRead: 44708, cacheWrite: 265728,
      msSinceLastRealRequest: 1_637_000, at: Date.now(), sentBody: sent, snapshotTokens: 310440,
    })
    const ev = events.find(e => e.kind === 'KA_PARTIAL_REWRITE')
    expect(ev).toBeDefined()
    expect(ev.cacheWrite).toBe(265728)
    expect(typeof ev.dumpPath).toBe('string')
    const dump = JSON.parse(readFileSync(ev.dumpPath, 'utf8'))
    expect(dump.sessionId).toBe('session-xyz')
    expect(dump.verdict.rewriteClass).toBe('ka-partial-rewrite')
    expect(dump.blockedRequest.messages[0].content).toBe('hello')       // тело, которое ушло от прогрева
    c.stop()
  })
})

// ── 07.12.2026, слово фаундера: «почему он дал старую организацию, на которой нет квоты, она
// упирается в 97%». Регулятор затормозил все, выбор вернул «не знаю», а «активная не в стене»
// (по `windowIsWalled`: окно 0.97 < 1.0) оставило новую сессию там, где сторож запаса отобьёт её
// на ПЕРВОМ же ходе. Сторож запаса — второе определение стены, и запасной выбор обязан его знать.
describe('запасной выбор: линия сторожа запаса тоже стена', () => {
  const cand = [alive('org-active'), alive('org-free')]
  const readings = new Map([
    ['org-active', { orgId: 'org-active', measuredAt: NOW, windows: [{ name: '5h', util: 0.97, resetAt: NOW + 2 * H }, { name: 'week', util: 0.6, resetAt: NOW + 30 * H }] }],
    ['org-free', { orgId: 'org-free', measuredAt: NOW, windows: [{ name: '5h', util: 0.7, resetAt: NOW + 2 * H }, { name: 'week', util: 0.2, resetAt: NOW + 6 * 24 * H }] }],
  ])

  test('без знания о сторожe — прежнее поведение: окно 0.97 не стена, остаёмся (ТО, что и было дефектом)', () => {
    const r = chooseNonWalledFallback({ candidates: cand, readings, activeOrg: 'org-active', nowMs: NOW, seed: 's1' })
    expect(r.orgId).toBeNull()
  })

  test('сторож держит новые ходы на активной — уходим на живую', () => {
    const r = chooseNonWalledFallback({
      candidates: cand, readings, activeOrg: 'org-active', nowMs: NOW, seed: 's1',
      holdsNewTurns: (o) => o === 'org-active',
    })
    expect(r.orgId).toBe('org-free')
    expect(r.reason).toContain('в стене')
  })

  test('сторож держит и соседа — уйти некуда, остаёмся на активной', () => {
    const r = chooseNonWalledFallback({
      candidates: cand, readings, activeOrg: 'org-active', nowMs: NOW, seed: 's1',
      holdsNewTurns: () => true,
    })
    expect(r.orgId).toBeNull()
  })

  test('сторож не держит активную — прежнее поведение', () => {
    const r = chooseNonWalledFallback({
      candidates: cand, readings, activeOrg: 'org-active', nowMs: NOW, seed: 's1',
      holdsNewTurns: () => false,
    })
    expect(r.orgId).toBeNull()
  })
})

// ── 07.12.2026, TG 102816: «слишком сажает на берёзовскую». Регулятор ставит вес 0 (тормоз по
// прогнозу) заметно РАНЬШЕ, чем сторож запаса режет ходы (0.97). Запасной выбор знал только вторую
// причину и оставлял новую сессию на затормозившейся организации: 16 из 22 решений за час.
describe('запасной выбор: тормоз регулятора тоже «не принимает новых»', () => {
  const cand = [alive('org-active'), alive('org-free')]
  const readings = new Map([
    ['org-active', { orgId: 'org-active', measuredAt: NOW, windows: [{ name: '5h', util: 0.5, resetAt: NOW + 3 * H }, { name: 'week', util: 0.6, resetAt: NOW + 30 * H }] }],
    ['org-free', { orgId: 'org-free', measuredAt: NOW, windows: [{ name: '5h', util: 0.2, resetAt: NOW + 3 * H }, { name: 'week', util: 0.2, resetAt: NOW + 6 * 24 * H }] }],
  ])
  const braked = (o: string) => o === 'org-active'   // регулятор: вес 0 у активной, окно ещё 0.5 — сторож молчит

  test('активная затормозена регулятором, окно ниже линии сторожа — уходим на свободную', () => {
    const r = chooseNonWalledFallback({ candidates: cand, readings, activeOrg: 'org-active', nowMs: NOW, seed: 's1', holdsNewTurns: braked })
    expect(r.orgId).toBe('org-free')
  })
  test('затормозены обе — остаёмся (уйти некуда)', () => {
    const r = chooseNonWalledFallback({ candidates: cand, readings, activeOrg: 'org-active', nowMs: NOW, seed: 's1', holdsNewTurns: () => true })
    expect(r.orgId).toBeNull()
  })
  test('без знания о тормозе — прежнее поведение (оставались: это и был дефект)', () => {
    const r = chooseNonWalledFallback({ candidates: cand, readings, activeOrg: 'org-active', nowMs: NOW, seed: 's1' })
    expect(r.orgId).toBeNull()
  })
})

// ── 07.12.2026 22:19–22:34Z, задача 3c0687fa: тормоз прогноза НЕ РАВЕН стене. Активная berezovskaya
// стояла на неделе 100% (настоящая стена), единственная свободная oeliseva была лишь затормозена
// регулятором (вес 0 по прогнозу). Запасной выбор сложил оба понятия в «стена», сказал «уйти некуда»
// и оставил пять новых сессий на мёртвой: «мёртвая хуже перегруженной».
describe('запасной выбор: затормозенная свободная лучше настоящей стены', () => {
  const cand = [alive('org-active'), alive('org-free')]
  const readings = new Map([
    ['org-active', { orgId: 'org-active', measuredAt: NOW, windows: [{ name: '5h', util: 0.35, resetAt: NOW + 3 * H }, { name: 'week', util: 1.0, resetAt: NOW + 23 * H }] }],
    ['org-free', { orgId: 'org-free', measuredAt: NOW, windows: [{ name: '5h', util: 0.72, resetAt: NOW + 3 * H }, { name: 'week', util: 0.51, resetAt: NOW + 6 * 24 * H }] }],
  ])
  const base = { candidates: cand, readings, activeOrg: 'org-active', nowMs: NOW, seed: 's1' }

  test('активная на неделе 100%, свободная только затормозена — уходим на свободную', () => {
    const r = chooseNonWalledFallback({ ...base, brakedNow: (o) => o === 'org-free' })
    expect(r.orgId).toBe('org-free')
    expect(r.reason).toContain('затормоз')
  })
  test('активная лишь затормозена (не стена), свободная тоже — остаёмся, перегруженная на перегруженную не лучше', () => {
    const ok = new Map(readings); ok.set('org-active', { orgId: 'org-active', measuredAt: NOW, windows: [{ name: '5h', util: 0.5, resetAt: NOW + 3 * H }, { name: 'week', util: 0.6, resetAt: NOW + 30 * H }] })
    const r = chooseNonWalledFallback({ ...base, readings: ok, brakedNow: () => true })
    expect(r.orgId).toBeNull()
  })
  test('свободная в настоящей стене — уходить некуда, и причина называет, чем отвергнута', () => {
    const wall = new Map(readings); wall.set('org-free', { orgId: 'org-free', measuredAt: NOW, windows: [{ name: '5h', util: 0.2, resetAt: NOW + 3 * H }, { name: 'week', util: 1.0, resetAt: NOW + 20 * H }] })
    const r = chooseNonWalledFallback({ ...base, readings: wall, brakedNow: () => true })
    expect(r.orgId).toBeNull()
    expect(r.reason).toContain('org-free'.slice(0, 8))
    expect(r.reason).toContain('стена')
  })
  test('есть незатормозенная свободная — берём её, а не затормозенную', () => {
    const three = [alive('org-active'), alive('org-braked'), alive('org-open')]
    const rd = new Map(readings)
    rd.set('org-braked', rd.get('org-free')!)
    rd.set('org-open', rd.get('org-free')!)
    const r = chooseNonWalledFallback({ ...base, candidates: three, readings: rd, brakedNow: (o) => o === 'org-braked' })
    expect(r.orgId).toBe('org-open')
  })
})

// ── 09.12.2026 12:00–12:40Z, слово фаундера (TG 104302): «если все не очень хорошо — сажать туда,
// куда теоретически лучше, кто менее заторможен; вообще не сажать нельзя». Обе живые затормозены,
// активная berezovskaya с прогнозом 181% к сроку, свободная oeliseva с прогнозом 84%: десять новых
// сессий за час остались на худшей.
describe('запасной выбор: все затормозены — уходим на менее затормозенную (09.12.2026)', () => {
  const cand = [alive('org-active'), alive('org-free')]
  const rd = new Map([
    ['org-active', { orgId: 'org-active', measuredAt: NOW, windows: [{ name: '5h', util: 0.23, resetAt: NOW + 3 * H }, { name: 'week', util: 0.19, resetAt: NOW + 100 * H }] }],
    ['org-free', { orgId: 'org-free', measuredAt: NOW, windows: [{ name: '5h', util: 0.09, resetAt: NOW + 3 * H }, { name: 'week', util: 0.25, resetAt: NOW + 90 * H }] }],
  ])
  const base = { candidates: cand, readings: rd, activeOrg: 'org-active', nowMs: NOW, seed: 's1', brakedNow: () => true }
  const severity = (o: string) => (o === 'org-active' ? 1.81 : 0.84)

  test('активная хуже (прогноз 181% против 84%) — уходим на свободную', () => {
    const r = chooseNonWalledFallback({ ...base, brakeSeverity: severity })
    expect(r.orgId).toBe('org-free')
    expect(r.reason).toMatch(/менее затормозена/)
  })
  test('активная лучше — остаёмся на ней, причина называет сравнение', () => {
    const r = chooseNonWalledFallback({ ...base, brakeSeverity: (o: string) => (o === 'org-active' ? 0.84 : 1.81) })
    expect(r.orgId).toBeNull()
    expect(r.reason).toMatch(/менее затормозена/)
  })
  test('прогнозов нет — прежнее поведение (обе затормозены — остаёмся)', () => {
    expect(chooseNonWalledFallback(base).orgId).toBeNull()
  })
  test('незатормозенная свободная по-прежнему главнее любой степени торможения', () => {
    const r = chooseNonWalledFallback({ ...base, brakedNow: (o: string) => o !== 'org-free', brakeSeverity: () => 0.5 })
    expect(r.orgId).toBe('org-free')
  })
})

describe('chooseBirthOrg: текущая скорость расхода (09.12.2026)', () => {
  // Форма живого случая 08:18–08:26Z: у oeliseva неделя нужнее (нужда заметно больше допуска), поэтому
  // без скорости её окно «успеет сброситься» и все новые уходят ей; но прямо сейчас её пятичасовое окно
  // горит вчетверо быстрее, чем у соседки, и со скоростью оно упирается в стену до сброса.
  const NOW = Date.parse('2026-12-09T08:20:00Z')
  const H = 3_600_000
  const reading = (orgId: string, u5: number, u7: number, r7h: number) => ({
    orgId, measuredAt: NOW,
    windows: [{ name: '5h', util: u5, resetAt: NOW + 4 * H }, { name: 'week', util: u7, resetAt: NOW + r7h * H }],
  })
  const cands = ['oel', 'ber'].map(orgId => ({ orgId, tokenAlive: true, needsRelogin: false }))
  const base = () => ({
    candidates: cands, nowMs: NOW, maxReadingAgeMs: 9e9, seed: 's',
    readings: new Map([['oel', reading('oel', 0.15, 0.14, 82)], ['ber', reading('ber', 0.10, 0.45, 82)]]) as any,
    pinsByOrg: new Map([['oel', 10], ['ber', 7]]),
  })
  test('без скорости решает недельная нужда: приток идёт на oeliseva (прежнее поведение)', () => {
    expect(chooseBirthOrg(base()).orgId).toBe('oel')
  })
  test('с текущей скоростью выигрывает та, чьё окно горит медленнее', () => {
    const r = chooseBirthOrg({ ...base(), recentRates: (o: string) => ({ '5h': o === 'oel' ? 0.45 : 0.10 }) })
    expect(r.orgId).toBe('ber')
  })
  test('скорость неизвестна (null) — считается как без неё, а не как ноль', () => {
    expect(chooseBirthOrg({ ...base(), recentRates: () => null }).orgId).toBe('oel')
  })
})

describe('chooseBirthOrg — preferOrgs: «сначала эта организация, пока её не заторможено» (11.12.2026, слово фаундера TG 105937)', () => {
  // Живая картина 11:20Z: relishev (окно 6%, неделя 22%, сброс через 156 ч) против elisevruslan (окно 15%, неделя 2%,
  // сброс через 123 ч). Ранжир по недельной нужде отдавал новых elisevruslan: «нужнее» — у неё меньше выбрано недели.
  const rd = (orgId: string, u5: number, uWeek: number, weekResetH: number) => ({
    orgId, measuredAt: NOW,
    windows: [
      { name: '5h', util: u5, resetAt: NOW + 3 * H },
      { name: 'week', util: uWeek, resetAt: NOW + weekResetH * H },
    ],
  })
  const W1 = { weight: 1, mode: 'balance', reason: '' }
  const base = (over: Partial<Parameters<typeof chooseBirthOrg>[0]> = {}) => ({
    candidates: [alive('relishev'), alive('elis')],
    readings: new Map([['relishev', rd('relishev', 0.06, 0.22, 156)], ['elis', rd('elis', 0.15, 0.02, 123)]]),
    pinsByOrg: new Map([['relishev', 10], ['elis', 4]]),
    nowMs: NOW, maxReadingAgeMs: 15 * 60_000, seed: 's1',
    weights: new Map([['relishev', W1], ['elis', W1]]),
    ...over,
  } as Parameters<typeof chooseBirthOrg>[0])

  test('КОНТРОЛЬ: без списка предпочтения выигрывает elisevruslan — ровно то, на что пожаловался фаундер', () => {
    expect(chooseBirthOrg(base()).orgId).toBe('elis')
  })
  test('предпочитаемая relishev не заторможена — новая сессия идёт на неё', () => {
    expect(chooseBirthOrg(base({ preferOrgs: ['relishev'] })).orgId).toBe('relishev')
  })
  test('предпочитаемая заторможена (вес 0) — тормоз сильнее предпочтения, идём на другую', () => {
    const r = chooseBirthOrg(base({
      preferOrgs: ['relishev'],
      weights: new Map([['relishev', { weight: 0, mode: 'balance', reason: 'тормоз' }], ['elis', W1]]),
    }))
    expect(r.orgId).toBe('elis')
  })
  test('предпочитаемая упёрлась в недельную стену — предпочтение стену не обходит', () => {
    const r = chooseBirthOrg(base({
      preferOrgs: ['relishev'],
      readings: new Map([['relishev', rd('relishev', 0.06, 1.0, 156)], ['elis', rd('elis', 0.15, 0.02, 123)]]),
    }))
    expect(r.orgId).toBe('elis')
  })
  test('предпочитаемой нет среди живых кандидатов — выбор как обычно, без падения', () => {
    expect(chooseBirthOrg(base({ preferOrgs: ['нет-такой'] })).orgId).toBe('elis')
  })
  test('две в списке — первая из незаторможенных по порядку списка', () => {
    const r = chooseBirthOrg(base({
      candidates: [alive('a'), alive('b'), alive('c')],
      readings: new Map([['a', rd('a', 0.1, 0.2, 100)], ['b', rd('b', 0.1, 0.2, 100)], ['c', rd('c', 0.05, 0.01, 50)]]),
      pinsByOrg: new Map(),
      weights: new Map([['a', { weight: 0, mode: 'balance', reason: '' }], ['b', W1], ['c', W1]]),
      preferOrgs: ['a', 'b'],
    }))
    expect(r.orgId).toBe('b')
  })

  test('в файле можно назвать организацию префиксом orgId, как в orgModels', () => {
    expect(chooseBirthOrg(base({ preferOrgs: ['relish'] })).orgId).toBe('relishev')
  })
  test('разбор placement.json: preferOrgs читается, мусор отбрасывается, нет поля — пусто', () => {
    expect(parsePlacementControl({ preferOrgs: ['b3219c9b', '', 5, null, '  '] }).preferOrgs).toEqual(['b3219c9b'])
    expect(parsePlacementControl({}).preferOrgs).toEqual([])
    expect(parsePlacementControl({ preferOrgs: 'b3219c9b' }).preferOrgs).toEqual([])
  })
})
