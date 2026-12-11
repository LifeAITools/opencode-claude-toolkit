/**
 * Сборщик квоты ZAI (GLM Coding Plan), 12.12.2026, слово фаундера TG 106330: «на ZAI есть сбросы недельной квоты,
 * можем расходовать, нужно чтобы балансировщик мог предсказывать». Раньше ZAI в общей картине квоты не было вовсе:
 * балансировщик не знал ни расхода, ни срока сброса.
 */
import { describe, test, expect } from 'bun:test'
import { windowsFromLimits, buildSnapshot, mapLevel } from './zai-quota.js'

const NOW = new Date('2026-12-12T00:00:00Z')

// Живой ответ GET api.z.ai/api/monitor/usage/quota/limit (12.12.2026): unit 3/number 5 — окно 5 часов, unit 6/number 1 — неделя.
const LIVE = {
  limits: [
    { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 1, nextResetTime: 1797045722590 },
    { type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: 1, nextResetTime: 1797411922982 },
    { type: 'TIME_LIMIT', unit: 5, number: 1, usage: 1000, currentValue: 13, remaining: 987, percentage: 1, nextResetTime: 1798794322984 },
  ],
  level: 'pro',
}

describe('windowsFromLimits: окна ZAI по полям unit/number, не по порядку', () => {
  test('5 часов и неделя опознаются, процент → доля 0..1, срок сброса в мс', () => {
    const w = windowsFromLimits(LIVE.limits as any)
    expect(w.map(x => x.window)).toEqual(['5h', 'week'])
    expect(w[0]!.util).toBeCloseTo(0.01, 5)
    expect(w[0]!.resetAt).toBe(1797045722590)
    expect(w[1]!.resetAt).toBe(1797411922982)
  })
  test('порядок в ответе не важен: окна опознаются по unit/number', () => {
    const w = windowsFromLimits([LIVE.limits[1], LIVE.limits[0]] as any)
    expect(w.map(x => x.window)).toEqual(['5h', 'week'])
  })
  test('лимит инструментов (TIME_LIMIT) окном квоты НЕ считается — это счётчик поиска, не токены', () => {
    expect(windowsFromLimits([LIVE.limits[2]] as any)).toEqual([])
  })
  test('нет percentage — util null, а не 0 (отсутствие цифры ≠ ноль)', () => {
    const w = windowsFromLimits([{ type: 'TOKENS_LIMIT', unit: 3, number: 5, nextResetTime: 1 }] as any)
    expect(w[0]!.util).toBeNull()
  })
  test('неизвестная пара unit/number не выдумывается', () => {
    expect(windowsFromLimits([{ type: 'TOKENS_LIMIT', unit: 9, number: 9, percentage: 50 }] as any)).toEqual([])
  })
})

describe('buildSnapshot: файл для общей картины квоты', () => {
  test('форма как у Open Design: accounts с windows, util5h/util7d, статус и уровень', () => {
    const s = buildSnapshot({ limits: LIVE.limits as any, level: 'pro' }, NOW)
    expect(s.provider).toBe('zai')
    const a = Object.values(s.accounts)[0]!
    expect(a.util5h).toBeCloseTo(0.01, 5)
    expect(a.util7d).toBeCloseTo(0.01, 5)
    expect(a.windows).toHaveLength(2)
    expect(a.plan).toBe('pro')
  })
  test('пустой ответ — аккаунт «нет окон», а не «свободно»: не измерено ≠ свободно', () => {
    const s = buildSnapshot({ limits: [], level: 'pro' }, NOW)
    const a = Object.values(s.accounts)[0]!
    expect(a.windows).toEqual([])
    expect(a.util5h).toBeNull()
    expect(a.absent).toBeDefined()
  })
  test('окно исчерпано (доля ≥ 1) — уровень critical', () => {
    expect(mapLevel(1)).toBe('critical')
    expect(mapLevel(0.9)).toBe('warning')
    expect(mapLevel(0.2)).toBe('ok')
    expect(mapLevel(null)).toBeNull()
  })
})
