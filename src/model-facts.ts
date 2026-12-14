import { MAX_MODELS } from './models.js'
import { cacheLifetimeFor, type CacheLifetime } from './cache-lifetime.js'

export const DEFAULT_CODEX_MODELS = ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'] as const

export interface ModelFacts {
  provider: string
  model: string
  /** Effective input ceiling. A provider's total context also includes output. */
  contextWindow: number | null
  context?: {
    totalTokens: number
    maxInputTokens: number
    maxOutputTokens: number
    source: string
    measuredMaxInput: number
    measuredAt: string
  }
  routeMaxInput?: number | null
  checkpointAt?: number
  handoverAt?: number
  handoverReserve?: number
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
// Published API envelope and our subscription ledger are distinct evidence.
// Observed successes are lower bounds, never a ceiling. The route may be smaller.
const observed = new Map([['gpt-6.3-astra', 920_281], ['gpt-6.2-sol', 808_402]])
for (const model of DEFAULT_CODEX_MODELS) {
  const measuredMaxInput = observed.get(model)
  const context = measuredMaxInput ? {
    totalTokens: 1_050_000, maxInputTokens: 922_000, maxOutputTokens: 128_000,
    source: 'https://developers.openai.com/api/docs/models/' + model,
    measuredMaxInput, measuredAt: '2026-12-14',
  } : undefined
  register('codex', model, { cacheLifetime: cacheLifetimeFor('codex'), lifetimeScope: 'provider',
    ...(context ? { context, contextWindow: context.maxInputTokens } : {}) })
}

// One input budget for all routed models. Leave at least 5% or the
// checkpoint + handover allowance, whichever is larger. Zero signals
// that even an empty session cannot offer the requested allowance.
export interface HandoverPolicy { percent: number; minimumReserve: number; reminderPercent: number }
export const HANDOVER_POLICY: Readonly<HandoverPolicy> = Object.freeze({ percent: 95, minimumReserve: 20_000, reminderPercent: 2 })

export function withInputLimit(facts: ModelFacts, routeMaxInput: number | null, policy: HandoverPolicy = HANDOVER_POLICY): ModelFacts {
  const limits = [facts.contextWindow, facts.context?.maxInputTokens, routeMaxInput]
    .filter((n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0)
  const contextWindow = limits.length ? Math.min(...limits) : null
  return { ...facts, contextWindow, routeMaxInput, ...handoverThresholds(contextWindow, policy) }
}

export function handoverThresholds(contextWindow: number | null, policy: HandoverPolicy) {
  const handoverAt = contextWindow === null ? undefined : Math.max(0, Math.min(
    Math.floor(contextWindow * policy.percent / 100),
    contextWindow - policy.minimumReserve))
  const handoverReserve = contextWindow !== null && handoverAt !== undefined ? contextWindow - handoverAt : undefined
  const checkpointAt = contextWindow && handoverAt !== undefined ? Math.max(0, handoverAt -
    Math.ceil(contextWindow * policy.reminderPercent / 100)) : undefined
  return { checkpointAt, handoverAt, handoverReserve }
}

// Input windows from the DSH route catalog. Keep the eco variant distinct.
for (const model of ['deepseek-v4.1-flash-od', 'deepseek-v4.1-flash-eco-od'])
  register('open-design', model, { contextWindow: 1_048_576,
    cacheLifetime: cacheLifetimeFor('open-design'), lifetimeScope: 'provider' }, [model.slice(0, -3)])
register('zai', 'glm-5.3', { contextWindow: 204_800, lifetimeScope: 'model',
  cacheLifetime: { minutes: 30, source: ['founder-word'], note: 'DSH 107683, 13.12.2026. Оценка без замера.' } })

export function modelFactsFor(provider: string, model: string): ModelFacts | null {
  const facts = catalog.get(provider.trim().toLowerCase())?.get(model.trim().toLowerCase())
  return facts ? withInputLimit(structuredClone(facts), null) : null
}

export function listModelFacts(): ModelFacts[] {
  return structuredClone([...catalog.values()].flatMap(index => [...new Set(index.values())])).map(f => withInputLimit(f, null))
}
