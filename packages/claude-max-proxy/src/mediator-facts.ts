import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { listModelFacts, modelFactsFor, withInputLimit, type ModelFacts } from '../../../src/model-facts.js'

// Read only routing metadata. Never expose the config, provider credentials,
// URLs, or parser exceptions (which may contain entire config lines).
type Route = { provider: string, model: string, contextWindow: number | null }
type Routes = Map<string, Route | null>
function target(params: any): string | null {
  const base = params?.api_base
  if (base === 'os.environ/GO_DOOR_API_BASE') return 'anthropic'
  if (base === 'os.environ/GO_DOOR_GO_API_BASE') return 'opencode-go'
  if (base === 'os.environ/CODEX_DOOR_API_BASE') return 'codex'
  if (typeof base === 'string') {
    try {
      const u = new URL(base)
      if (u.hostname === 'api.z.ai') return 'zai'
      if (u.hostname === 'dashscope-intl.aliyuncs.com') return 'alibaba'
      if (u.hostname === 'host.docker.internal' && u.pathname === '/od') return 'open-design'
    } catch { /* unknown transport */ }
    return null
  }
  if (params?.model?.startsWith('openrouter/')) return 'openrouter'
  if (params?.model?.startsWith('groq/')) return 'groq'
  return null
}

export function parseRoutes(doc: any): Routes {
  if (!Array.isArray(doc?.model_list)) throw Error('missing model_list')
  const rows: Routes = new Map()
  for (const entry of doc.model_list) {
    const name = entry?.model_name
    // Role anchors are placeholders, never facts about a session.
    if (typeof name !== 'string' || name.startsWith('lat-')) continue
    const params = entry.litellm_params
    const provider = target(params)
    const raw = typeof params?.model === 'string' ? params.model.replace(/^[^/]+\//, '') : ''
    const window = entry.model_info?.max_input_tokens
    const row = provider && raw ? { provider, model: raw,
      contextWindow: Number.isSafeInteger(window) && window > 0 ? window : null } : null
    // Multiple non-equivalent backends cannot be predicted by the alias.
    rows.set(name, rows.has(name) && JSON.stringify(rows.get(name)) !== JSON.stringify(row) ? null : row)
  }
  return rows
}

let memo: { version: string, rows: Routes } | undefined
export function mediatorRoutes(): Routes {
  const path = process.env.LITELLM_CONFIG_PATH ?? join(homedir(), 'projects/vibe/kiberos-app/litellm/config.yaml')
  try {
    const st = statSync(path)
    const version = JSON.stringify([path, st.ino, st.mtimeMs, st.size])
    if (memo?.version !== version) memo = { version, rows: parseRoutes(Bun.YAML.parse(readFileSync(path, 'utf8'))) }
    return memo.rows
  } catch { return new Map() }
}

export function factsForRoute(r: Route): ModelFacts {
  const known = modelFactsFor(r.provider, r.model)
  return known ? withInputLimit(known, r.contextWindow)
    : withInputLimit({ ...r, cacheLifetime: null, lifetimeScope: null, rewriteMinTokens: null, coldRewriteAfterSec: null }, r.contextWindow)
}

export function combinedCatalog(routes: Routes): ModelFacts[] {
  const pairs = new Map<string, ModelFacts>()
  for (const facts of listModelFacts()) pairs.set(JSON.stringify([facts.provider, facts.model]), facts)
  for (const route of routes.values()) {
    if (!route) continue
    const facts = factsForRoute(route)
    pairs.set(JSON.stringify([facts.provider, facts.model]), facts)
  }
  return [...pairs.values()]
}
