import { describe, expect, test } from 'bun:test'
import { CACHE_LIFETIME_BY_PROVIDER, cacheLifetimeFor } from './cache-lifetime'
import { MAX_MODELS } from './models'

describe('срок жизни кэша по поставщику', () => {
  test('значения совпадают со словом фаундера 12.12 и с реестром Go', () => {
    expect(cacheLifetimeFor('codex')).toMatchObject({ minutes: 30 })
    expect(cacheLifetimeFor('anthropic')).toMatchObject({ minutes: 45, minMinutes: 40 })
    expect(cacheLifetimeFor('open-design')).toMatchObject({ minutes: 30, minMinutes: 25 })
    // Go берётся из реестра моделей — не расходится с тем, что читает дверь Go.
    const goSec = MAX_MODELS['deepseek-v4.1-flash-go']!.cacheTtlSec!
    expect(cacheLifetimeFor('opencode-go')!.minutes * 60).toBe(goSec)
  })
  test('нет данных — это null, а не соседнее число', () => {
    expect(cacheLifetimeFor('zai')).toBeNull()
    expect(cacheLifetimeFor('alibaba')).toBeNull()
    expect(cacheLifetimeFor('какой-то-новый')).toBeNull()
    expect(cacheLifetimeFor('toString')).toBeNull()             // свойство прототипа не провайдер
  })
  test('у каждого числа назван источник, а у вилки нижняя граница не выше верхней', () => {
    for (const [p, v] of Object.entries(CACHE_LIFETIME_BY_PROVIDER)) {
      if (!v) continue
      expect(v.source.length, p).toBeGreaterThan(0)
      expect(v.note.length, p).toBeGreaterThan(10)
      if (v.minMinutes !== undefined) expect(v.minMinutes, p).toBeLessThanOrEqual(v.minutes)
    }
  })
})
