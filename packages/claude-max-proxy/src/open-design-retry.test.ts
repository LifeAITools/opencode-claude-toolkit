/**
 * Повтор запроса к OpenDesign при ошибке Cloudflare ДО начала ответа (12.12.2026, слово фаундера TG 106385: «делай»).
 * Замер 11.12: 96 отказов 520/524/525 за день, 27 сессий (13 активных) после них замолчали. Прокси повторял только Anthropic.
 * Ответ 520/524/525 приходит до первого байта тела, поэтому повтор того же тела безопасен и идемпотентен.
 */
import { describe, test, expect } from 'bun:test'
import { shouldRetryOd, odRetryDelayMs, OD_RETRY_DELAYS_MS } from './open-design-retry.js'

describe('shouldRetryOd: что повторяем', () => {
  test('520, 524, 525 и 502/503/504 до начала тела — повторяем', () => {
    for (const s of [520, 524, 525, 502, 503, 504]) expect(shouldRetryOd({ status: s, attempt: 0 })).toBe(true)
  })
  test('429 НЕ повторяем: это квота, повтор её ухудшает (как у Anthropic-пути)', () => {
    expect(shouldRetryOd({ status: 429, attempt: 0 })).toBe(false)
  })
  test('4xx клиента (400, 401, 403, 404, 422) не повторяем: повтор того же тела даст то же', () => {
    for (const s of [400, 401, 403, 404, 422]) expect(shouldRetryOd({ status: s, attempt: 0 })).toBe(false)
  })
  test('успех не повторяем', () => {
    expect(shouldRetryOd({ status: 200, attempt: 0 })).toBe(false)
  })
  test('попытки кончились — стоп', () => {
    expect(shouldRetryOd({ status: 520, attempt: OD_RETRY_DELAYS_MS.length })).toBe(false)
  })
  test('сетевой обрыв до ответа (нет статуса) — повторяем ОДИН раз, не три: постоянный отказ не должен держать клиента ~7 с', () => {
    expect(shouldRetryOd({ status: null, attempt: 0, networkError: true })).toBe(true)
    expect(shouldRetryOd({ status: null, attempt: 1, networkError: true })).toBe(false)
  })
  test('тишина поставщика (наш собственный таймаут заголовков) НЕ повторяем: запрос мог уже исполняться', () => {
    expect(shouldRetryOd({ status: null, attempt: 0, networkError: true, silence: true })).toBe(false)
  })
})

describe('odRetryDelayMs: пауза растёт, с разбросом, потолок', () => {
  test('ступени растут: каждая следующая не короче предыдущей (без разброса)', () => {
    const d = [0, 1, 2].map(i => odRetryDelayMs(i, { retryAfterSec: null, random: () => 0.5 }))
    expect(d[1]!).toBeGreaterThanOrEqual(d[0]!)
    expect(d[2]!).toBeGreaterThanOrEqual(d[1]!)
  })
  test('retry-after поставщика только УДЛИНЯЕТ паузу, никогда не сокращает ниже ступени', () => {
    const base = odRetryDelayMs(0, { retryAfterSec: null, random: () => 0.5 })
    expect(odRetryDelayMs(0, { retryAfterSec: 0, random: () => 0.5 })).toBe(base)
    expect(odRetryDelayMs(0, { retryAfterSec: 3, random: () => 0.5 })).toBeGreaterThanOrEqual(base)
  })
  test('потолок: огромный retry-after не растягивает ожидание дольше предела', () => {
    expect(odRetryDelayMs(0, { retryAfterSec: 600, random: () => 0.5 })).toBeLessThanOrEqual(10_000)
  })
  test('разброс ±20%: одновременные сессии не бьют в поставщика синхронно', () => {
    const lo = odRetryDelayMs(1, { retryAfterSec: null, random: () => 0 })
    const hi = odRetryDelayMs(1, { retryAfterSec: null, random: () => 1 })
    expect(hi).toBeGreaterThan(lo)
  })
})
