import { describe, test, expect } from 'bun:test'
import { WindowRateTracker } from '../src/placement-rate'

const MIN = 60_000
const T0 = Date.parse('2026-12-09T08:00:00Z')

describe('WindowRateTracker: текущая скорость окна', () => {
  test('наклон за последние минуты: 0.20 → 0.26 за 30 минут = 0.12 доли в час', () => {
    const t = new WindowRateTracker()
    t.note('o', '5h', 0.20, T0)
    t.note('o', '5h', 0.23, T0 + 10 * MIN)
    t.note('o', '5h', 0.26, T0 + 30 * MIN)
    expect(t.rate('o', '5h', T0 + 30 * MIN)).toBeCloseTo(0.12, 5)
  })
  test('мало данных — «не знаю», а не ноль', () => {
    const t = new WindowRateTracker()
    expect(t.rate('o', '5h', T0)).toBeNull()
    t.note('o', '5h', 0.2, T0)
    expect(t.rate('o', '5h', T0)).toBeNull()
    t.note('o', '5h', 0.21, T0 + 3 * MIN)            // короче minSpanMs: ступенька 0.01 — шум
    expect(t.rate('o', '5h', T0 + 3 * MIN)).toBeNull()
  })
  test('сброс окна обрывает ряд: падение util не читается как остывание', () => {
    const t = new WindowRateTracker()
    t.note('o', '5h', 0.95, T0)
    t.note('o', '5h', 0.97, T0 + 10 * MIN)
    t.note('o', '5h', 0.02, T0 + 15 * MIN)           // сброс
    expect(t.rate('o', '5h', T0 + 15 * MIN)).toBeNull()
    t.note('o', '5h', 0.08, T0 + 27 * MIN)
    // только точки после сброса: (0.08 − 0.02) за 12 минут = 0.30 в час
    expect(t.rate('o', '5h', T0 + 27 * MIN)).toBeCloseTo(0.30, 5)
  })
  test('старые точки за горизонтом не считаются', () => {
    const t = new WindowRateTracker()
    t.note('o', '5h', 0.10, T0)
    t.note('o', '5h', 0.40, T0 + 10 * MIN)           // бурный разгон час назад
    t.note('o', '5h', 0.41, T0 + 70 * MIN)
    t.note('o', '5h', 0.42, T0 + 90 * MIN)
    // горизонт 30 минут: остались точки 70 и 90 → 0.01 за 20 минут = 0.03 в час
    expect(t.rate('o', '5h', T0 + 90 * MIN)).toBeCloseTo(0.03, 5)
  })
  test('организации не смешиваются; ratesFor отдаёт только известные окна', () => {
    const t = new WindowRateTracker()
    t.note('a', '5h', 0.1, T0); t.note('a', '5h', 0.2, T0 + 20 * MIN)
    t.note('b', '5h', 0.1, T0); t.note('b', '5h', 0.1, T0 + 20 * MIN)
    expect(t.rate('a', '5h', T0 + 20 * MIN)).toBeCloseTo(0.3, 5)
    expect(t.rate('b', '5h', T0 + 20 * MIN)).toBe(0)
    expect(t.ratesFor('a', ['5h', 'week'], T0 + 20 * MIN)).toEqual({ '5h': expect.closeTo(0.3, 5) })
    expect(t.ratesFor('zzz', ['5h'], T0)).toBeNull()
  })
})
