import { expect, test } from 'bun:test'
import { modelFactsFor, listModelFacts, withInputLimit } from './model-facts.js'
import { MAX_MODELS } from './models.js'

test('same upstream model, different providers, different cache lifetimes', () => {
  const name = 'deepseek-v4.1-flash'
  expect(modelFactsFor('open-design', name)?.cacheLifetime?.minutes).toBe(30)
  expect(modelFactsFor('opencode-go', name)?.cacheLifetime?.minutes).toBe(35)
  expect(modelFactsFor('open-design', name + '-go')).toBeNull()
  expect(modelFactsFor('opencode-go', name + '-eco-od')).toBeNull()
  expect(modelFactsFor('deepseek-official', name)).toBeNull()
})
test('unknowns stay unknown and registry lookups are exact', () => {
  expect(modelFactsFor('opencode-go', 'muse-spark-1.3-contributor')?.cacheLifetime?.minutes).toBe(30)
  expect(modelFactsFor('opencode-go', 'kimi-k3.1-pro-go')?.cacheLifetime).toBeNull()
  expect(modelFactsFor('zai', 'glm-5.3')?.cacheLifetime?.source).toEqual(['founder-word'])
  expect(modelFactsFor('zai', 'glm-5.3-flash')).toBeNull()
  expect(modelFactsFor('anthropic', 'claude-opus')).toBeNull()
  expect(modelFactsFor('codex', 'gpt-6-luna')?.contextWindow).toBeNull()
  expect(modelFactsFor('codex', 'toString')).toBeNull()
})
test('every SDK model is represented once and responses cannot corrupt the registry', () => {
  const rows = listModelFacts()
  for (const [model, meta] of Object.entries(MAX_MODELS)) {
    const matches = rows.filter(r => r.model === model && r.provider === (meta.provider ?? 'anthropic'))
    expect(matches).toHaveLength(1)
    expect(matches[0]?.contextWindow).toBe(meta.context)
  }
  rows.find(r => r.provider === 'codex')!.cacheLifetime!.minutes = 1
  expect(modelFactsFor('codex', 'gpt-6.3-astra')?.cacheLifetime?.minutes).toBe(30)
})
test('route ceilings and handover reserves never conflate total context with input', () => {
  const astra = modelFactsFor('codex','gpt-6.3-astra')!
  expect(astra.context).toMatchObject({totalTokens:1050000,maxInputTokens:922000,maxOutputTokens:128000,measuredMaxInput:920281})
  expect(withInputLimit(astra,920000)).toMatchObject({contextWindow:920000,handoverAt:900000})
  expect(withInputLimit(astra,1000000)).toMatchObject({contextWindow:922000,handoverAt:902000})
  expect(withInputLimit(modelFactsFor('codex','gpt-6.2-sol')!,800000)).toMatchObject({contextWindow:800000,handoverAt:780000})
  expect(withInputLimit(modelFactsFor('anthropic','claude-opus-5-5')!,1000000).handoverAt).toBeUndefined()
})
