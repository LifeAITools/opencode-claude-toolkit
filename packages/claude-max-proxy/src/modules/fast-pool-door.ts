/**
 * Дверь пула быстрой роли: GET /pool/fast?session=<id> (путь вне /admin: контрольная плоскость закрыта для контейнера; здесь только чтение выбора) (12.12.2026, слово фаундера TG 106357/106361).
 *
 * Хук посредника (LiteLLM, до вызова) видит роль lat-fast и спрашивает здесь: «на какого провайдера сажать эту сессию».
 * Решение принимает ПРОКСИ — у него общая картина квоты и скорость расхода; хук только подставляет имя модели.
 * Выбор один раз на сессию и закрепляется (живую сессию не переселяем: смена модели рвёт кэш).
 *
 * ВЫКЛЮЧЕНО ПО УМОЛЧАНИЮ: без файла ~/.claude/fast-pool.json с "enabled": true дверь отвечает `{enabled:false}`, и хук
 * оставляет роль на прежней модели. Включает человек, словом. Файл перечитывается при изменении, без перезапуска.
 *   { "enabled": true, "members": [
 *       { "provider": "open-design", "model": "deepseek-v4.1-flash-eco-od" },
 *       { "provider": "zai",         "model": "glm-5.3-flash" } ] }
 */
import { readFileSync, existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ProxyModule, RouteDefinition } from '../module.js'
import { chooseProvider, FastPoolPins, membersFromUnified, ratesByProviderFromSamples, type PoolConfigEntry } from '../fast-pool.js'
import { UNIFIED_QUOTA_JSON } from '../quota-unified.js'
import { CLAUDE_LOCAL } from '../quota-paths.js'

const CONFIG_PATH = process.env.FAST_POOL_CONFIG ?? join(homedir(), '.claude', 'fast-pool.json')
const PINS_PATH = process.env.FAST_POOL_PINS ?? join(CLAUDE_LOCAL, 'fast-pool-pins.json')

interface FixedModel { provider: string; model: string }
interface Grandfather extends FixedModel { sessions: string[] }
export interface PoolConfig {
  enabled: boolean
  members: PoolConfigEntry[]
  /** Одна заданная модель для НОВЫХ сессий без проверки квоты (имя роли одно, модель за ним меняется здесь). */
  fixed?: FixedModel
  /** Живые сессии, которые остаются на прежней модели: им при чтении записывается закрепление (без холодной записи). */
  grandfather?: Grandfather
  /** Срок закрепления, мс (из pinTtlDays). Не задан — 12 часов. */
  pinTtlMs?: number
}
let cfgCache: { mtimeMs: number; cfg: PoolConfig } | null = null

export function parsePoolConfig(raw: any): PoolConfig {
  const members = Array.isArray(raw?.members)
    ? raw.members.filter((m: any) => m && typeof m.provider === 'string' && m.provider && typeof m.model === 'string' && m.model)
        .map((m: any) => ({ provider: m.provider, model: m.model, ...(typeof m.maxShare === 'number' && m.maxShare > 0 && m.maxShare <= 1 ? { maxShare: m.maxShare } : {}) }))
    : []
  const model = (o: any): FixedModel | undefined =>
    o && typeof o.provider === 'string' && o.provider && typeof o.model === 'string' && o.model ? { provider: o.provider, model: o.model } : undefined
  const fixed = model(raw?.fixed)
  const gf = model(raw?.grandfather)
  const grandfather = gf && Array.isArray(raw.grandfather.sessions)
    ? { ...gf, sessions: raw.grandfather.sessions.filter((x: any) => typeof x === 'string' && x) } : undefined
  const pinTtlMs = typeof raw?.pinTtlDays === 'number' && raw.pinTtlDays > 0 && raw.pinTtlDays <= 30 ? raw.pinTtlDays * 24 * 3_600_000 : undefined
  return {
    enabled: raw?.enabled === true && (members.length > 0 || !!fixed),
    members,
    ...(fixed ? { fixed } : {}), ...(grandfather ? { grandfather } : {}), ...(pinTtlMs ? { pinTtlMs } : {}),
  }
}

function loadConfig(): PoolConfig {
  try {
    if (!existsSync(CONFIG_PATH)) return { enabled: false, members: [] }
    const m = statSync(CONFIG_PATH).mtimeMs
    if (cfgCache && cfgCache.mtimeMs === m) return cfgCache.cfg
    const cfg = parsePoolConfig(JSON.parse(readFileSync(CONFIG_PATH, 'utf8')))
    cfgCache = { mtimeMs: m, cfg }
    return cfg
  } catch { return { enabled: false, members: [] } }
}

const SAMPLES_PATH = process.env.QUOTA_SAMPLES_PATH ?? join(homedir(), '.claude-local', 'quota-samples.jsonl')
/** Ряд читается не чаще раза в минуту: производная за минуту не меняется, а читать файл на каждый запрос незачем. */
const RATES_TTL_MS = 60_000
let ratesMemo: { at: number; key: string; rates: Map<string, Record<string, number>> } | null = null
function poolRates(providers: string[], now: number): Map<string, Record<string, number>> {
  const key = providers.join(',')
  if (ratesMemo && ratesMemo.key === key && now - ratesMemo.at < RATES_TTL_MS) return ratesMemo.rates
  let rates = new Map<string, Record<string, number>>()
  try { rates = ratesByProviderFromSamples(readFileSync(SAMPLES_PATH, 'utf8'), providers, now) } catch { /* нет ряда — нет производной */ }
  ratesMemo = { at: now, key, rates }
  return rates
}

const pins = new FastPoolPins(PINS_PATH)

export function createFastPoolDoorModule(): ProxyModule {
  const routes: RouteDefinition[] = [{
    method: 'GET',
    path: '/pool/fast',
    handler: async (req) => {
      const cfg = loadConfig()
      if (!cfg.enabled) return Response.json({ enabled: false })
      const session = new URL(req.url).searchParams.get('session')
      let doc: any = null
      try { doc = JSON.parse(readFileSync(UNIFIED_QUOTA_JSON, 'utf8')) } catch { /* картины нет — выбор вернёт null */ }
      const now = Date.now()
      // Живые сессии прежней модели получают закрепление ДО выбора: так они не станут «новыми» (идемпотентно, чужое не перетирается).
      if (cfg.grandfather) pins.seed(cfg.grandfather.sessions, { provider: cfg.grandfather.provider, model: cfg.grandfather.model, why: 'grandfathered' }, now)
      const choose = () => cfg.fixed
        ? { provider: cfg.fixed.provider, model: cfg.fixed.model, why: 'fixed' }
        : chooseProvider(membersFromUnified(doc ?? {}, cfg.members), { nowMs: now, seed: session ?? '', ratesByProvider: poolRates(cfg.members.map(m => m.provider), now) })
      const r = pins.resolve(session, choose, now, cfg.pinTtlMs)
      if (!r) return Response.json({ enabled: true, provider: null, reason: 'ни один провайдер пула не годен (исчерпан, не измерен или у стены)' })
      return Response.json({ enabled: true, provider: r.provider, model: r.model, pinned: r.pinned, why: r.why })
    },
  }]
  return { name: 'fast-pool-door', routes, init() { /* без состояния, кроме закреплений на диске */ } }
}
