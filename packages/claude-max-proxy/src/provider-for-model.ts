/**
 * «ИМЯ ВО ФЛОТЕ → РЕАЛЬНЫЙ ПОСТАВЩИК + СРОК КЭША» (слово фаундера 12.12.2026, TG 107213; задача a4368cdb).
 *
 * ЗАЧЕМ. Агенты ходят под именами `lat-standard`, `lat-fast`, а за ними стоит поставщик, которого выбирает прокси:
 * в таблице маршрутов посредника `lat-standard` значится как Claude Sonnet (якорь), отвечает же GPT. Выводить поставщика
 * из имени НЕЛЬЗЯ. Кто шлёт письма-прогрев (реестр присутствия), должен спросить прокси: «чей это агент и сколько у него
 * живёт кэш».
 *
 * ПОРЯДОК ОТВЕТА (первый подходящий): (1) роль из пула — решение прокси на эту сессию (закреплено на 12 ч);
 * (2) имя, которое само называет поставщика — по префиксу и суффиксу; (3) не знаем — `provider: null`, а НЕ догадка.
 * СРОК — из `cacheLifetimeFor(provider)`: нет данных → null.
 *
 * ПОДМЕНА В ХОДЕ СЕССИИ: нет. Закрепление «роль:сессия» держится POOL_PIN_TTL_MS (12 ч), живую сессию прокси не
 * переселяет; поэтому ответ верен для сессии на смену, а `pinned` в ответе говорит, закреплено ли оно уже.
 */
import { cacheLifetimeFor, type CacheLifetime } from '../../../src/cache-lifetime.js'

export type ProviderVia = 'pool' | 'name' | 'unknown'

export interface ProviderForModel {
  name: string
  provider: string | null
  model: string | null
  via: ProviderVia
  /** Закреплена ли пара за этой сессией (только для роли из пула). */
  pinned: boolean | null
  cacheLifetime: CacheLifetime | null
}

export interface PoolAnswer { provider: string | null; model?: string; pinned?: boolean }

/** Имя само называет поставщика только в этих формах. Всё остальное — `null`, не догадка. */
export function providerFromName(name: string): { provider: string; model: string } | null {
  const n = name.trim()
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
export function resolveProviderForModel(name: string, ask: (role: string) => PoolAnswer | null | undefined): ProviderForModel {
  const pooled = ask(name)
  if (pooled && typeof pooled.provider === 'string' && pooled.provider) {
    return { name, provider: pooled.provider, model: pooled.model ?? null, via: 'pool', pinned: pooled.pinned ?? null, cacheLifetime: cacheLifetimeFor(pooled.provider) }
  }
  const named = providerFromName(name)
  if (named) return { name, provider: named.provider, model: named.model, via: 'name', pinned: null, cacheLifetime: cacheLifetimeFor(named.provider) }
  return { name, provider: null, model: null, via: 'unknown', pinned: null, cacheLifetime: null }
}
