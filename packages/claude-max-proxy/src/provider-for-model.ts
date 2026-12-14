/**
 * «ИМЯ ВО ФЛОТЕ → РЕАЛЬНЫЙ ПОСТАВЩИК + СРОК КЭША» (слово фаундера 12.12.2026, TG 107213; задача a4368cdb).
 *
 * ЗАЧЕМ. Агенты ходят под именами `lat-standard`, `lat-fast`, а за ними стоит поставщик, которого выбирает прокси:
 * в таблице маршрутов посредника `lat-standard` значится как Claude Sonnet (якорь), отвечает же GPT. Выводить поставщика
 * из имени НЕЛЬЗЯ. Кто шлёт письма-прогрев (реестр присутствия), должен спросить прокси: «чей это агент и сколько у него
 * живёт кэш».
 *
 * ПОРЯДОК ОТВЕТА (первый подходящий): (1) роль из пула — решение прокси на эту сессию (с учётом срока закрепления роли);
 * (2) имя, которое само называет поставщика — по префиксу и суффиксу; (3) не знаем — `provider: null`, а НЕ догадка.
 * СРОК — из `modelFactsFor(provider, model)`: нет данных → null.
 *
 * ПОДМЕНА В ХОДЕ СЕССИИ: нет. Закрепление «роль:сессия» учитывает настройки роли, живую сессию прокси не
 * переселяет; поэтому ответ верен для сессии на смену, а `pinned` в ответе говорит, закреплено ли оно уже.
 */
import { modelFactsFor, type ModelFacts } from '../../../src/model-facts.js'

import { factsForRoute, type mediatorRoutes } from './mediator-facts.js'

export type ProviderVia = 'mediator' | 'pool' | 'name' | 'unknown'

export interface ProviderForModel {
  name: string
  provider: string | null
  model: string | null
  via: ProviderVia
  /** Закреплена ли пара за этой сессией (только для роли из пула). */
  pinned: boolean | null
  cacheLifetime: ModelFacts['cacheLifetime']
  modelFacts?: ModelFacts | null
}

export interface PoolAnswer { provider: string | null; model?: string; pinned?: boolean }

/**
 * Префиксы МАРШРУТА в имени так, как оно лежит у агентов в присутствии (`launch.model`): `kiberos-claude/lat-standard`,
 * `kiberos-go/glm-5.3`, `opencode:kiberos-go/…`. Это не поставщик, а путь, по которому харнесс ходит к посреднику: за
 * `kiberos-claude/` бывают и Claude, и GPT, за `kiberos-go/` — и DeepSeek, и роли. Префикс СНИМАЕТСЯ, и решает то, что
 * осталось. Список закрытый и называется здесь, в одном месте: незнакомый префикс не срезается (имя остаётся как есть и
 * получает `unknown`, а не догадку). Правило разбора принадлежит этой двери, а не тому, кто её читает.
 */
const ROUTE_PREFIXES = ['opencode:', 'dsh:', 'kiberos-claude/', 'kiberos-go/', 'kiberos-go-spark/', 'kiberos-go-gemini/', 'kiberos-go-kimi/', 'kiberos-go-minimax/', 'kiberos-go-beam/', 'kiberos-go-qwen/', 'kiberos-go-mimo/', 'bailian-cli/', 'opencode-go/', 'opencode/'] as const

export function stripRoutePrefix(name: string): string {
  let n = name.trim()
  for (let i = 0; i < 3; i++) {                       // opencode:kiberos-go/x — два слоя; больше трёх не бывает
    const hit = ROUTE_PREFIXES.find(p => n.toLowerCase().startsWith(p))
    if (!hit) break
    n = n.slice(hit.length)
  }
  return n
}

/** Имя само называет поставщика только в этих формах. Всё остальное — `null`, не догадка. */
export function providerFromName(name: string): { provider: string; model: string } | null {
  const n = stripRoutePrefix(name)
  if (/^gpt-6/i.test(n)) return { provider: 'codex', model: n }               // дверь Codex (подписка ChatGPT)
  if (/-eco-od$|-od$/i.test(n)) return { provider: 'open-design', model: n }  // Open Design
  if (/-go$/i.test(n)) return { provider: 'opencode-go', model: n }            // OpenCode Go
  if (/^muse-spark/i.test(n)) return { provider: 'opencode-go', model: n }     // идёт через дверь Go
  if (/^claude-/i.test(n)) return { provider: 'anthropic', model: n }          // Claude по подписке
  if (/^glm-/i.test(n)) return { provider: 'zai', model: n }
  return null
}

/**
 * `ask` — вопрос к пулу про роль (null/undefined = пул выключен или роли в нём нет). Чистая функция: сеть и диск снаружи.
 */
export function resolveProviderForModel(name: string, ask: (role: string) => PoolAnswer | null | undefined, routes?: ReturnType<typeof mediatorRoutes>): ProviderForModel {
  const bare = stripRoutePrefix(name)
  const pooled = ask(bare)
  if (pooled && typeof pooled.provider === 'string' && pooled.provider) {
    const route = pooled.model ? routes?.get(pooled.model) : null
    const modelFacts = route?.provider === pooled.provider && route.model === pooled.model
      ? factsForRoute(route) : pooled.model ? modelFactsFor(pooled.provider, pooled.model) : null
    return { name, provider: pooled.provider, model: pooled.model ?? null, via: 'pool', pinned: pooled.pinned ?? null, modelFacts, cacheLifetime: modelFacts?.cacheLifetime ?? null }
  }
  if (routes?.has(bare)) {
    const route = routes.get(bare)
    if (!route) return { name, provider: null, model: null, via: 'unknown', pinned: null, cacheLifetime: null }
    const modelFacts = factsForRoute(route)
    return { name, provider: route.provider, model: route.model, via: 'mediator', pinned: null,
      modelFacts, cacheLifetime: modelFacts.cacheLifetime }
  }
  const named = providerFromName(name)
  if (named) {
    const modelFacts = modelFactsFor(named.provider, named.model)
    return { name, ...named, via: 'name', pinned: null, modelFacts, cacheLifetime: modelFacts?.cacheLifetime ?? null }
  }
  return { name, provider: null, model: null, via: 'unknown', pinned: null, cacheLifetime: null }
}
