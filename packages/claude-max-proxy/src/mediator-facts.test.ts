import { test, expect } from 'bun:test'
import { parseRoutes, combinedCatalog } from './mediator-facts.js'
import { resolveProviderForModel } from './provider-for-model.js'
const row = (model_name: string, model: string, door: string, max_input_tokens = 800000) =>
  ({ model_name, litellm_params: { model, api_base: 'os.environ/' + door, api_key: 'never-output' },
     model_info: { max_input_tokens } })
const route = 'deepseek-v4.1-flash-go'
const haiku = row(route, 'anthropic/claude-haiku-5-5', 'GO_DOOR_API_BASE')
const go = row(route, 'openai/deepseek-v4.1-flash', 'GO_DOOR_GO_API_BASE')
const lookup = (...model_list: any[]) => resolveProviderForModel('kiberos-go/' + route, () => null, parseRoutes({model_list}))
test('exact routing beats suffixes and conflicting deployments give no warm credit', () => {
  expect(lookup(haiku)).toMatchObject({ via: 'mediator', provider: 'anthropic', model: 'claude-haiku-5-5', cacheLifetime: { minutes: 45 } })
  expect(lookup(go,go)).toMatchObject({ provider: 'opencode-go', cacheLifetime: { minutes: 35 } })
  expect(lookup(haiku,go)).toMatchObject({ provider: null, cacheLifetime: null })
  expect(lookup(row(route,'openai/unknown','UNKNOWN'))).toMatchObject({ provider: null, cacheLifetime: null })
})
test('pins outrank static role anchors and windows follow the resolved model', () => {
  const routes = parseRoutes({ model_list: [row('lat-standard','anthropic/claude-sonnet-5','GO_DOOR_API_BASE'),
    row('gpt-6.2-sol','anthropic/gpt-6.2-sol','CODEX_DOOR_API_BASE'),
    row('qwen3.8-flash','openai/qwen3.8-flash','GO_DOOR_GO_API_BASE')] })
  expect(resolveProviderForModel('lat-standard', () => ({provider:'codex', model:'gpt-6.2-sol', pinned:true}),routes))
    .toMatchObject({ provider:'codex', modelFacts:{contextWindow:800000} })
  expect(resolveProviderForModel('lat-standard', () => null,routes).provider).toBeNull()
  expect(resolveProviderForModel('kiberos-go-qwen/qwen3.8-flash', () => null,routes))
    .toMatchObject({ provider:'opencode-go', cacheLifetime:null })
  expect(JSON.stringify(combinedCatalog(routes))).not.toContain('never-output')
})
