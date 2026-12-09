/**
 * Требование фаундера 09.12.2026 (TG 104418): перезапуск бесшовный. Здесь — сам ProxyClient, а не модуль:
 * стена, записанная одним экземпляром, обязана быть видна новому (путь к файлу общий, как после рестарта).
 */
import { describe, test, expect } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ProxyClient } from '../src/proxy-client'
import { OrgWallState } from '../src/org-wall-state'

describe('ProxyClient: стена организации переживает «перезапуск»', () => {
  test('новый экземпляр на том же файле видит стену, записанную прежним', () => {
    const path = join(mkdtempSync(join(tmpdir(), '__test_pc_wall_')), 'org-wall-state.json')
    const until = Date.now() + 29 * 3_600_000
    new OrgWallState(path).noteWall('b3219c9b', { week: until }, Date.now())          // то, что запишет отказ 429
    const pc: any = new ProxyClient({ orgWallStatePath: path, quotaStatusPath: join(tmpdir(), '__no_such_quota.json') } as any)
    expect(pc.orgWalls.isWalled('b3219c9b', Date.now())).toBe(true)
    expect(pc.orgWalls.wallUntil('b3219c9b', Date.now())).toBe(until)
  })
  test('просроченная стена при старте не поднимается призраком', () => {
    const path = join(mkdtempSync(join(tmpdir(), '__test_pc_wall_')), 'org-wall-state.json')
    new OrgWallState(path).noteWall('old', { week: Date.now() - 3_600_000 }, Date.now() - 7_200_000)
    const pc: any = new ProxyClient({ orgWallStatePath: path, quotaStatusPath: join(tmpdir(), '__no_such_quota.json') } as any)
    expect(pc.orgWalls.isWalled('old', Date.now())).toBe(false)
  })
})

import { parseRateLimitHeaders, wallResetsFromRefusal } from '../src/proxy-client'

describe('wallResetsFromRefusal: срок стены берётся из заголовков отказа, в миллисекундах', () => {
  const NOW = Date.parse('2026-12-09T13:32:10Z')
  // Живой отказ relishev 13:32:10Z (журнал): util5h=0 util7d=1 resetAt7d=1796932800 retryAfterSec=109670
  const headers = (h: Record<string, string>) => new Headers(h)
  test('неделя 100%: сброс недели в миллисекундах (секунды × 1000), пятичасовое окно не названо', () => {
    const rl = parseRateLimitHeaders(headers({
      'anthropic-ratelimit-unified-status': 'rejected',
      'anthropic-ratelimit-unified-5h-utilization': '0',
      'anthropic-ratelimit-unified-7d-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': '1796841000',
      'anthropic-ratelimit-unified-7d-reset': '1796932800',
      'retry-after': '109670',
    }))
    expect(wallResetsFromRefusal(rl, NOW)).toEqual({ week: 1796932800 * 1000 })
  })
  test('пятичасовое окно в стене: берётся его сброс', () => {
    const rl = parseRateLimitHeaders(headers({
      'anthropic-ratelimit-unified-5h-utilization': '1', 'anthropic-ratelimit-unified-7d-utilization': '0.4',
      'anthropic-ratelimit-unified-5h-reset': '1796841000', 'anthropic-ratelimit-unified-7d-reset': '1796932800',
    }))
    expect(wallResetsFromRefusal(rl, NOW)).toEqual({ '5h': 1796841000 * 1000 })
  })
  test('ни одно окно не назвало срок — берётся retry-after поставщика', () => {
    const rl = parseRateLimitHeaders(headers({ 'retry-after': '120' }))
    expect(wallResetsFromRefusal(rl, NOW)).toEqual({ retry: NOW + 120_000 })
  })
  test('ничего не названо — пусто, срок не выдумывается', () => {
    expect(wallResetsFromRefusal(parseRateLimitHeaders(headers({})), NOW)).toEqual({})
  })
})

// Задача 18d547e4, пункты описи: показание запаса по организации (читает сторож запаса) и ряд скорости расхода
// окна (читает посадка) жили только в памяти. После перезапуска сторож не видел занятости до первого хода по
// каждой организации, а скорость «не знаю» держалась минимум 10 минут.
describe('ProxyClient: показания запаса и скорость окон переживают «перезапуск»', () => {
  const mk = (path: string) => new ProxyClient({ orgWallStatePath: path, quotaStatusPath: join(tmpdir(), '__no_such_quota.json') } as any) as any
  const tmpPath = () => join(mkdtempSync(join(tmpdir(), '__test_pc_read_')), 'org-wall-state.json')

  test('показание организации, записанное прежним экземпляром, видно новому', () => {
    const path = tmpPath()
    const a = mk(path)
    const resetAt = Math.floor(Date.now() / 1000) + 3600
    a.rateLimitByOrg.set('org-a', { status: 'allowed', resetAt, resetAt7d: null, claim: 'five_hour', retryAfter: null, utilization5h: 0.91, utilization7d: 0.4 })
    a.sampleWindowRates()                                   // минутный тик: сюда же пишется состояние
    const b = mk(path)
    expect(b.rateLimitByOrg.get('org-a')?.utilization5h).toBe(0.91)
    expect(b.rateLimitByOrg.get('org-a')?.resetAt).toBe(resetAt)
  })
  test('показание старше срока жизни не поднимается: «не знаю», а не воспоминание', () => {
    const path = tmpPath()
    const a = mk(path)
    a.rateLimitByOrg.set('old', { status: 'allowed', resetAt: null, claim: null, retryAfter: null, utilization5h: 0.95, utilization7d: null })
    a.sampleWindowRates()
    const raw = JSON.parse(readFileSync(path, 'utf8')); raw.readings.old.at = Date.now() - 3 * 3_600_000
    writeFileSync(path, JSON.stringify(raw))
    expect(mk(path).rateLimitByOrg.has('old')).toBe(false)
  })
  test('ряд скорости переживает перезапуск: скорость считается сразу, а не после 10 минут', () => {
    const path = tmpPath()
    const a = mk(path)
    const now = Date.now()
    a.windowRates.note('org-a', '5h', 0.30, now - 20 * 60_000)
    a.windowRates.note('org-a', '5h', 0.36, now - 1_000)
    a.sampleWindowRates()
    const b = mk(path)
    expect(b._windowRateForTest('org-a', '5h', now)).toBeGreaterThan(0.1)
  })
  test('битый раздел показаний не роняет старт', () => {
    const path = tmpPath()
    writeFileSync(path, JSON.stringify({ version: 1, orgs: {}, readings: 'мусор', rates: { x: 'мусор' } }))
    expect(() => mk(path)).not.toThrow()
  })
})
