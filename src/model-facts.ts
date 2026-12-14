import { MAX_MODELS } from './models.js'
import { cacheLifetimeFor, type CacheLifetime } from './cache-lifetime.js'

export const DEFAULT_CODEX_MODELS = ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'] as const

export interface ModelFacts {
  provider: string
  model: string
  contextWindow: number | null
  cacheLifetime: CacheLifetime | null
  lifetimeScope: 'model' | 'provider' | null
  rewriteMinTokens: number | null
  coldRewriteAfterSec: number | null
}

// Exact keys only. A routing alias is local to its provider. Never use fuzzy
// getModelMetadata here: a different route may serve the same upstream name.
const catalog = new Map<string, Map<string, ModelFacts>>()
function register(provider: string, model: string, data: Partial<ModelFacts>, aliases: string[] = []) {
  let index = catalog.get(provider)
  if (!index) catalog.set(provider, index = new Map())
  const facts: ModelFacts = { provider, model, contextWindow: null, cacheLifetime: null,
    lifetimeScope: null, rewriteMinTokens: null, coldRewriteAfterSec: null, ...data }
  for (const id of [model, ...aliases]) {
    if (index.has(id)) throw new Error('Duplicate model alias ' + provider + '/' + id)
    index.set(id, facts)
  }
}

for (const [model, meta] of Object.entries(MAX_MODELS)) {
  const provider = meta.provider ?? 'anthropic'
  const lifetime: CacheLifetime | null = meta.cacheTtlSec
    ? { minutes: meta.cacheTtlSec / 60, source: ['registry'], note: 'SDK MAX_MODELS / ' + model }
    : provider === 'anthropic' ? cacheLifetimeFor(provider) : null
  register(provider, model, {
    contextWindow: meta.context, cacheLifetime: lifetime,
    lifetimeScope: meta.cacheTtlSec ? 'model' : lifetime ? 'provider' : null,
    rewriteMinTokens: meta.rewriteMinTokens ?? null, coldRewriteAfterSec: meta.coldRewriteAfterSec ?? null,
  }, provider === 'opencode-go' && model.endsWith('-go') ? [model.slice(0, -3)] : [])
}
// The CLI's local window is account-dependent, not a limit for this subscription.
for (const model of DEFAULT_CODEX_MODELS)
  register('codex', model, { cacheLifetime: cacheLifetimeFor('codex'), lifetimeScope: 'provider' })

// Input windows from the DSH route catalog. Keep the eco variant distinct.
for (const model of ['deepseek-v4.1-flash-od', 'deepseek-v4.1-flash-eco-od'])
  register('open-design', model, { contextWindow: 1_048_576,
    cacheLifetime: cacheLifetimeFor('open-design'), lifetimeScope: 'provider' }, [model.slice(0, -3)])
register('zai', 'glm-5.3', { contextWindow: 204_800, lifetimeScope: 'model',
  cacheLifetime: { minutes: 30, source: ['founder-word'], note: 'DSH 107683, 13.12.2026. Оценка без замера.' } })

export function modelFactsFor(provider: string, model: string): ModelFacts | null {
  const facts = catalog.get(provider.trim().toLowerCase())?.get(model.trim().toLowerCase())
  return facts ? structuredClone(facts) : null
}

export function listModelFacts(): ModelFacts[] {
  return structuredClone([...catalog.values()].flatMap(index => [...new Set(index.values())]))
}
