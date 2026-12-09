/**
 * Слово фаундера 09.12.2026 (TG 104469, 104496): единый реестр присутствия для всех харнессов, прокси берёт всё
 * оттуда, без параллельных путей. Переходный путь, согласованный с packages-lat-context-owner (задача 8ccb25a2):
 * прокси отдаёт сборщику файл «сессии, которые я ВИДЕЛ на проводе» — без хозяина и без вывода о жизни.
 * Условия владельца сборщика: tmp+rename, schemaVersion, generatedAt, originalUserAgent, строка без хозяина.
 */
import { describe, test, expect } from 'bun:test'
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { buildSeenSessions, writeSeenSessions, SEEN_SCHEMA_VERSION } from '../src/proxy-seen-sessions'

const NOW = Date.parse('2026-12-09T15:30:00Z')
const tmp = () => join(mkdtempSync(join(tmpdir(), '__test_seen_')), 'proxy-seen-sessions.json')
const sess = (sessionId: string, over: Record<string, unknown> = {}) => ({
  sessionId, model: 'claude-sonnet-5-5', orgId: '35140078-874b-4300-9609-ae1b0e048f40',
  firstSeenAt: NOW - 3_600_000, lastRealTurnAt: NOW - 60_000,
  headers: { 'x-original-user-agent': 'deepseek-harness/0.2.2-alpha.2', 'user-agent': 'litellm/1.104.0' }, ...over,
})

describe('buildSeenSessions: что прокси видел на проводе, без выводов о хозяине и жизни', () => {
  test('строка несёт номер, модель, организацию, времена и НАСТОЯЩИЙ клиент до посредника', () => {
    const f = buildSeenSessions([sess('abc')], NOW)
    expect(f.schemaVersion).toBe(SEEN_SCHEMA_VERSION)
    expect(f.generatedAt).toBe(new Date(NOW).toISOString())
    expect(f.sessions).toHaveLength(1)
    const r = f.sessions[0]!
    expect(r.sessionId).toBe('abc')
    expect(r.model).toBe('claude-sonnet-5-5')
    expect(r.org).toBe('35140078')
    expect(r.originalUserAgent).toBe('deepseek-harness/0.2.2-alpha.2')
    expect(r.clientUserAgent).toBe('litellm/1.104.0')
    expect(r.lastRealTurnUtc).toBe(new Date(NOW - 60_000).toISOString())
  })
  test('хозяина и жизни в файле НЕТ: это не наше знание (владелец сборщика: «угаданный хозяин»)', () => {
    const r = buildSeenSessions([sess('abc')], NOW).sessions[0]! as any
    expect('ownerMemberId' in r).toBe(false)
    expect('alive' in r).toBe(false)
    expect('owner' in r).toBe(false)
  })
  test('нет настоящего клиента — поле null, а не подмена посредником', () => {
    const r = buildSeenSessions([sess('abc', { headers: { 'user-agent': 'litellm/1.104.0' } })], NOW).sessions[0]!
    expect(r.originalUserAgent).toBeNull()
    expect(r.clientUserAgent).toBe('litellm/1.104.0')
  })
  test('нет времени хода — null, не ноль и не «сейчас» (null ≠ 0)', () => {
    const r = buildSeenSessions([sess('abc', { lastRealTurnAt: null })], NOW).sessions[0]!
    expect(r.lastRealTurnUtc).toBeNull()
  })
  test('без номера строка не пишется; повтор номера не дублируется', () => {
    const f = buildSeenSessions([sess(''), sess('a'), sess('a')], NOW)
    expect(f.sessions.map(s => s.sessionId)).toEqual(['a'])
  })
})

describe('writeSeenSessions: атомарная запись', () => {
  test('файл читается как JSON, рядом не остаётся временного', () => {
    const p = tmp()
    writeSeenSessions(p, buildSeenSessions([sess('abc')], NOW))
    expect(JSON.parse(readFileSync(p, 'utf8')).sessions).toHaveLength(1)
    expect(existsSync(p + '.tmp')).toBe(false)
  })
  test('недоступный путь не роняет прокси', () => {
    expect(() => writeSeenSessions('/proc/__no/such/dir/x.json', buildSeenSessions([], NOW))).not.toThrow()
  })
  test('пустой список пишется как пустой массив, а не пропускается: читатель отличает «нет сессий» от «файл устарел»', () => {
    const p = tmp(); writeSeenSessions(p, buildSeenSessions([], NOW))
    expect(JSON.parse(readFileSync(p, 'utf8')).sessions).toEqual([])
  })
})
