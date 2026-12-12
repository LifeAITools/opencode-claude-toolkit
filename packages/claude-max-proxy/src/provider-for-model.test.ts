import { describe, expect, test } from 'bun:test'
import { providerFromName, resolveProviderForModel } from './provider-for-model'

const noPool = () => null

describe('имя, которое само называет поставщика', () => {
  test.each([
    ['gpt-6.2-sol', 'codex'], ['gpt-6.3-astra', 'codex'], ['gpt-6-luna', 'codex'],
    ['deepseek-v4.1-flash-od', 'open-design'], ['deepseek-v4.1-flash-eco-od', 'open-design'],
    ['deepseek-v4.1-flash-go', 'opencode-go'], ['muse-spark-1.3-contributor', 'opencode-go'],
    ['claude-sonnet-5-5', 'anthropic'], ['glm-5.4', 'zai'],
  ])('%s → %s', (name, provider) => expect(providerFromName(name)?.provider).toBe(provider))
  test('имена ролей поставщика НЕ называют: по имени lat-* не угадываем', () => {
    for (const n of ['lat-standard', 'lat-fast', 'lat-ultra', 'lat-guru', 'lat-standard-sonnet', 'что-то-новое']) expect(providerFromName(n)).toBeNull()
  })
})

describe('порядок ответа', () => {
  test('роль из пула отвечает решением прокси, а не именем: lat-standard → codex, срок 30 мин', () => {
    const r = resolveProviderForModel('lat-standard', () => ({ provider: 'codex', model: 'gpt-6.2-sol', pinned: true }))
    expect(r).toMatchObject({ provider: 'codex', model: 'gpt-6.2-sol', via: 'pool', pinned: true })
    expect(r.cacheLifetime).toMatchObject({ minutes: 30 })
  })
  test('lat-fast в пуле на Open Design → срок 30 (нижняя 25)', () => {
    const r = resolveProviderForModel('lat-fast', () => ({ provider: 'open-design', model: 'deepseek-v4.1-flash-eco-od', pinned: false }))
    expect(r.cacheLifetime).toMatchObject({ minutes: 30, minMinutes: 25 })
  })
  test('роль не в пуле, но имя называет поставщика → по имени', () => {
    const r = resolveProviderForModel('gpt-6.2-sol', noPool)
    expect(r).toMatchObject({ provider: 'codex', via: 'name', pinned: null })
    expect(r.cacheLifetime?.minutes).toBe(30)
  })
  test('роль не в пуле и имя молчит → provider null и срока нет, никакой догадки', () => {
    const r = resolveProviderForModel('lat-guru', noPool)
    expect(r).toEqual({ name: 'lat-guru', provider: null, model: null, via: 'unknown', pinned: null, cacheLifetime: null })
  })
  test('поставщик известен, а срока нет (ZAI): ответ с поставщиком и cacheLifetime null — «нет данных»', () => {
    const r = resolveProviderForModel('glm-5.4', noPool)
    expect(r.provider).toBe('zai')
    expect(r.cacheLifetime).toBeNull()
  })
  test('пул ответил «провайдера нет» (все исчерпаны) → падаем на имя, а не отвечаем пустым', () => {
    expect(resolveProviderForModel('lat-standard', () => ({ provider: null })).via).toBe('unknown')
    expect(resolveProviderForModel('gpt-6.2-sol', () => ({ provider: null })).via).toBe('name')
  })
})
