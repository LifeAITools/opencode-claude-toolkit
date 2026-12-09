import { describe, test, expect } from 'bun:test'
import { pinnedTtlIntervalMs } from '../src/keepalive-config'

// 09.12.2026, слово фаундера (TG 104132): растянуть шаг прогрева Anthropic до 45 минут.
// Доля 0.75 стоит в keepalive.json с 04.09, но живой шаг был 30 минут (KA_HEARTBEAT intervalSec=1800):
// живой прокси ЗАКРЕПЛЯЕТ срок кэша при создании движка, и правило «срок пополам» срезало шаг.
const MIN = 60_000
describe('pinnedTtlIntervalMs: шаг при закреплённом сроке кэша', () => {
  test('час, доля 0.75, SSOT-шаг 45 мин → 45 мин (а не 30, как «срок пополам»)', () => {
    expect(pinnedTtlIntervalMs(60 * MIN, 0.75, 45 * MIN, MIN)).toBe(45 * MIN)
  })
  test('явный меньший шаг из файла настроек главнее доли', () => {
    expect(pinnedTtlIntervalMs(60 * MIN, 0.75, 20 * MIN, MIN)).toBe(20 * MIN)
  })
  test('пять минут: шаг по доле 3:45 (потолок вызывающий срежет до срок − запас − минута)', () => {
    expect(pinnedTtlIntervalMs(5 * MIN, 0.75, 45 * MIN, MIN)).toBe(225_000)
  })
  test('не опускается ниже нижней границы', () => {
    expect(pinnedTtlIntervalMs(2 * MIN, 0.1, 45 * MIN, MIN)).toBe(MIN)
  })
})
