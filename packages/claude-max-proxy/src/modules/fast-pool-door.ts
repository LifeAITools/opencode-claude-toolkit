/**
 * Дверь ролей: GET /pool/role?role=<имя>&session=<id> (путь вне /admin: контрольная плоскость закрыта для контейнера; здесь только чтение выбора) (12.12.2026, слово фаундера TG 106357/106361, обобщено на все роли TG 106824/106828).
 *
 * Хук посредника (LiteLLM, до вызова) видит имя роли (lat-fast, lat-standard, lat-ultra) и спрашивает здесь: «на какую
 * модель посадить эту сессию». Решение принимает ПРОКСИ — у него общая картина квоты, скорость расхода и записи ролей;
 * хук только подставляет имя модели. Выбор один раз на сессию и закрепляется (живую сессию не переселяем: смена модели
 * рвёт кэш). Записи ролей ЛОКАЛЬНЫ ДЛЯ МАШИНЫ (файл ниже), поэтому один общий config.yaml посредника развозит нейтральные
 * имена ролей на все машины, а за какой моделью стоит роль — решает прокси каждой машины свой.
 *
 * ВЫКЛЮЧЕНО ПО УМОЛЧАНИЯ: без файла ~/.claude/fast-pool.json с "enabled": true дверь отвечает `{enabled:false}`, и хук
 * оставляет роль на той модели, что стоит у неё в config.yaml. Файл перечитывается при изменении, без перезапуска.
 *   { "enabled": true, "roles": {
 *       "lat-fast": { "fixed": { "provider": "anthropic", "model": "claude-sonnet-5-5" },
 *                     "grandfather": { "provider": "anthropic", "model": "claude-haiku-5-5", "sessions": ["…"] } },
 *       "lat-standard": { "members": [ { "provider": "open-design", "model": "deepseek-v4.1-flash-eco-od" } ] } } }
 *
 * 🔴 ПРИ СМЕНЕ МОДЕЛИ РОЛИ: `grandfather` перечисляет живые сессии прежней модели — им закрепление записывается при
 * чтении, и они остаются на прежней (слово фаундера 12.12, TG 106732/106828). Сессии, которых нет ни в закреплениях, ни
 * в списке, считаются новыми; от холодной перезаписи при переходе на Codex их держит отдельный стоп той двери
 * (codex-door.ts: разговор с историей, родившийся в другом месте, отклоняется «Cache guard»).
 */
import { readFileSync, existsSync, statSync, writeFileSync, renameSync, appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { emit } from '../event-bus.js'
import type { ProxyModule, RouteDefinition } from '../module.js'
import { firstInputGuard } from '../codex-cold-guard.js'
import { applyPolicy, handoverPolicy } from '../handover-policy.js'
import { handoverThresholds, withInputLimit } from '../../../../src/model-facts.js'
import { isCodexEffort, type CodexEffort } from '../codex-effort.js'
import { combinedCatalog, mediatorRoutes } from '../mediator-facts.js'
import { resolveProviderForModel } from '../provider-for-model.js'
import { chooseProvider, FastPoolPins, membersFromUnified, ratesByProviderFromSamples, type PoolConfigEntry } from '../fast-pool.js'
import { UNIFIED_QUOTA_JSON } from '../quota-unified.js'
import { CLAUDE_LOCAL } from '../quota-paths.js'

let CONFIG_PATH = process.env.FAST_POOL_CONFIG ?? join(homedir(), '.claude', 'fast-pool.json')
/** Ключ закрепления — «роль:сессия»: одна сессия в разных ролях держит разные модели. */
let PINS_PATH = process.env.ROLE_POOL_PINS ?? join(CLAUDE_LOCAL, 'role-pool-pins.json')
/** Прежнее хранилище (ключ = сессия, единственная роль lat-fast) — читается один раз для переноса. */
const LEGACY_PINS_PATH = process.env.FAST_POOL_PINS ?? join(CLAUDE_LOCAL, 'fast-pool-pins.json')
/** Журнал правок ролей через /admin/roles: кто, когда, зачем, было → стало. Только дописывается. */
let ROLES_AUDIT_PATH = process.env.ROLE_POOL_AUDIT ?? join(CLAUDE_LOCAL, 'role-pool-audit.jsonl')

interface FixedModel { provider: string; model: string; effort?: CodexEffort }
interface Grandfather extends FixedModel { sessions: string[] }
export interface RolePoolConfig {
  members: PoolConfigEntry[]
  /** Одна заданная модель для НОВЫХ сессий без проверки квоты (имя роли одно, модель за ним меняется здесь). */
  fixed?: FixedModel
  /** Живые сессии, которые остаются на прежней модели: им при чтении записывается закрепление (без холодной записи). */
  grandfather?: Grandfather
  /** Срок закрепления, мс (из pinTtlDays). Не задан — 12 часов. */
  pinTtlMs?: number
}
export interface PoolConfig {
  enabled: boolean
  roles: Record<string, RolePoolConfig>
}

export function parseRoleConfig(raw: any): RolePoolConfig {
  const members = Array.isArray(raw?.members)
    ? raw.members.filter((m: any) => m && typeof m.provider === 'string' && m.provider && typeof m.model === 'string' && m.model)
        .map((m: any) => ({ provider: m.provider, model: m.model, ...(typeof m.maxShare === 'number' && m.maxShare > 0 && m.maxShare <= 1 ? { maxShare: m.maxShare } : {}) }))
    : []
  const model = (o: any): FixedModel | undefined =>
    o && typeof o.provider === 'string' && o.provider && typeof o.model === 'string' && o.model ? { provider: o.provider, model: o.model } : undefined
  const fixed = model(raw?.fixed)
  if (fixed?.provider === 'codex' && isCodexEffort(raw.fixed.effort)) fixed.effort = raw.fixed.effort
  const gf = model(raw?.grandfather)
  const grandfather = gf && Array.isArray(raw.grandfather.sessions)
    ? { ...gf, sessions: raw.grandfather.sessions.filter((x: any) => typeof x === 'string' && x) } : undefined
  const pinTtlMs = typeof raw?.pinTtlDays === 'number' && raw.pinTtlDays > 0 && raw.pinTtlDays <= 30 ? raw.pinTtlDays * 24 * 3_600_000 : undefined
  return {
    members,
    ...(fixed ? { fixed } : {}), ...(grandfather ? { grandfather } : {}), ...(pinTtlMs ? { pinTtlMs } : {}),
  }
}

export function parsePoolConfig(raw: any): PoolConfig {
  const roles: Record<string, RolePoolConfig> = {}
  const src = raw?.roles
  if (src && typeof src === 'object') {
    for (const [name, cfg] of Object.entries<any>(src)) {
      if (!name || !cfg || typeof cfg !== 'object') continue
      const parsed = parseRoleConfig(cfg)
      // Session ids are not leases. Re-selecting lat-fast after a long pause
      // breaks the prefix even when the previous pin survived a restart.
      if (name === 'lat-fast') parsed.pinTtlMs = Infinity
      if (parsed.members.length > 0 || parsed.fixed) roles[name] = parsed
    }
  }
  return { enabled: raw?.enabled === true && Object.keys(roles).length > 0, roles }
}

function loadConfig(): PoolConfig {
  try {
    if (!existsSync(CONFIG_PATH)) return { enabled: false, roles: {} }
    const m = statSync(CONFIG_PATH).mtimeMs
    if (cfgCache && cfgCache.mtimeMs === m) return cfgCache.cfg
    const cfg = parsePoolConfig(JSON.parse(readFileSync(CONFIG_PATH, 'utf8')))
    cfgCache = { mtimeMs: m, cfg }
    return cfg
  } catch { return { enabled: false, roles: {} } }
}

const SAMPLES_PATH = process.env.QUOTA_SAMPLES_PATH ?? join(homedir(), '.claude-local', 'quota-samples.jsonl')
/** Ряд читается не чаще раза в минуту: производная за минуту не меняется, а читать файл на каждый запрос незачем. */
const RATES_TTL_MS = 60_000
let ratesMemo: { at: number; key: string; rates: Map<string, Record<string, number>> } | null = null
let cfgCache: { mtimeMs: number; cfg: PoolConfig } | null = null
function poolRates(providers: string[], now: number): Map<string, Record<string, number>> {
  const key = providers.join(',')
  if (ratesMemo && ratesMemo.key === key && now - ratesMemo.at < RATES_TTL_MS) return ratesMemo.rates
  let rates = new Map<string, Record<string, number>>()
  try { rates = ratesByProviderFromSamples(readFileSync(SAMPLES_PATH, 'utf8'), providers, now) } catch { /* нет ряда — нет производной */ }
  ratesMemo = { at: now, key, rates }
  return rates
}

/** Закрепления: «роль:сессия» → модель. */
export const pinKey = (role: string, sessionId: string): string => `${role}:${sessionId}`

/**
 * Разовый перенос закреплений прежнего хранения (ключ = сессия, единственная роль lat-fast) в «роль:сессия»,
 * с исходным временем. Выполняется, только когда нового файла ещё нет: повторный запуск — пустая операция.
 */
export function importLegacyPins(pins: FastPoolPins, newPath: string, legacyPath: string, role = 'lat-fast'): number {
  if (existsSync(newPath) || !existsSync(legacyPath)) return 0
  try {
    const raw = JSON.parse(readFileSync(legacyPath, 'utf8'))
    const entries: Record<string, { provider: string; model: string; why: string; at: number }> = {}
    for (const [id, v] of Object.entries<any>(raw?.pins ?? {})) {
      if (id && typeof v?.provider === 'string' && typeof v?.model === 'string' && typeof v?.at === 'number') entries[pinKey(role, id)] = { provider: v.provider, model: v.model, why: v.why ?? 'pin', at: v.at }
    }
    return pins.adopt(entries)
  } catch { return 0 }
}

let pins = new FastPoolPins(PINS_PATH)
importLegacyPins(pins, PINS_PATH, LEGACY_PINS_PATH)

/** Test seam: point the door at a temp config/pins file and forget the read cache (no other writer exists). */
export function _setPoolPathsForTest(cfgPath: string, pinsPath: string): void {
  CONFIG_PATH = cfgPath
  PINS_PATH = pinsPath
  pins = new FastPoolPins(pinsPath)
  cfgCache = null
}
/** Test seam: где лежит журнал правок ролей. */
export function _setRolesAuditPathForTest(path: string): void { ROLES_AUDIT_PATH = path }

// ── /admin/roles: удалённый просмотр и правка «роль → модель для НОВЫХ сессий» ─────────────────────────────
// Слово фаундера 16.12.2026 (TG 109071, 109093): «единая точка истины, удалённо посмотреть и поменять, со всеми практиками
// безопасности». Файл ролей остаётся ЕДИНСТВЕННЫМ местом, а эта дверь — его единственный удалённый писатель:
// (1) путь под /admin — сервер пускает только loopback или Bearer ADMIN_TOKEN, без токена удалённо закрыто (server.ts);
// (2) правится ТОЛЬКО `fixed` одной роли; закрепления, grandfather и срок не трогаются — живые сессии остаются на
//     своей модели по тому же механизму, что и при ручной правке (рельсы no-live-account-migration, live-vs-abandoned);
// (3) модель обязана быть в каталоге прокси (combinedCatalog) — опечатка не уводит новые сессии в 400;
// (4) запись атомарная (tmp + rename), каждое изменение дописывается в журнал с автором и причиной, плюс событие на шине.
// Новые роли и пул участников (members) этой дверью не создаются — это правка файла по решению владельца прокси.

interface RoleChange { role: string; provider: string; model: string; effort?: CodexEffort; reason: string }

function readRolesFileRaw(): any {
  try { return existsSync(CONFIG_PATH) ? JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) : null } catch { return null }
}

function readAudit(limit: number): unknown[] {
  try {
    const lines = readFileSync(ROLES_AUDIT_PATH, 'utf8').trim().split('\n').filter(Boolean)
    return lines.slice(-limit).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  } catch { return [] }
}

function rolesView(auditLimit: number): Record<string, unknown> {
  const cfg = loadConfig()
  const now = Date.now()
  const roles: Record<string, unknown> = {}
  for (const [name, rc] of Object.entries(cfg.roles)) {
    roles[name] = {
      forNewSessions: rc.fixed ? { ...rc.fixed } : null,
      pool: rc.fixed ? undefined : rc.members,
      livePins: pins.countLive(`${name}:`, now, rc.pinTtlMs),
      grandfathered: rc.grandfather?.sessions.length ?? 0,
    }
  }
  return { enabled: cfg.enabled, roles, ...(auditLimit > 0 ? { audit: readAudit(auditLimit) } : {}),
    note: 'Change affects NEW sessions only; live sessions keep their pinned model.' }
}

function validateChange(body: any): { change?: RoleChange; status?: number; error?: string } {
  const role = typeof body?.role === 'string' ? body.role.trim() : ''
  const provider = typeof body?.provider === 'string' ? body.provider.trim() : ''
  const model = typeof body?.model === 'string' ? body.model.trim() : ''
  const reason = typeof body?.reason === 'string' ? body.reason.trim() : ''
  if (!role || !provider || !model) return { status: 400, error: 'role, provider and model are required' }
  if (!reason) return { status: 400, error: 'reason is required: every change is journalled with why it was made' }
  if (body.effort !== undefined && !isCodexEffort(body.effort)) return { status: 400, error: `effort must be one of the Codex efforts, got ${JSON.stringify(body.effort)}` }
  const raw = readRolesFileRaw()
  if (!raw?.roles || !Object.hasOwn(raw.roles, role)) {
    return { status: 404, error: `role ${role} is not in the roles file; known: ${Object.keys(raw?.roles ?? {}).join(', ') || 'none'}` }
  }
  const known = combinedCatalog(mediatorRoutes()).some(f => f.provider === provider && f.model === model)
  if (!known) return { status: 400, error: `${provider}/${model} is not in the proxy model catalog; a new model is added via docs/adding-a-model.md first` }
  return { change: { role, provider, model, ...(body.effort ? { effort: body.effort } : {}), reason } }
}

function applyChange(c: RoleChange, by: string): { before: unknown; after: unknown } {
  const raw = readRolesFileRaw()
  const before = raw.roles[c.role].fixed ?? null
  const after = { provider: c.provider, model: c.model, ...(c.effort ? { effort: c.effort } : {}) }
  raw.roles[c.role] = { ...raw.roles[c.role], fixed: after }
  mkdirSync(dirname(CONFIG_PATH), { recursive: true })
  const tmp = `${CONFIG_PATH}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(raw, null, 1))
  renameSync(tmp, CONFIG_PATH)
  cfgCache = null
  const entry = { at: new Date().toISOString(), role: c.role, by, reason: c.reason, before, after }
  try {
    mkdirSync(dirname(ROLES_AUDIT_PATH), { recursive: true })
    appendFileSync(ROLES_AUDIT_PATH, JSON.stringify(entry) + '\n')
  } catch { /* журнал не записался — событие на шине ниже остаётся */ }
  emit({ level: 'info', kind: 'ROLE_MODEL_CHANGED', role: c.role, by, reason: c.reason,
    before: before ? `${(before as any).provider}/${(before as any).model}` : null, after: `${c.provider}/${c.model}` })
  return { before, after }
}

/**
 * Решение роли для сессии (одна функция на ДВЕ двери: `/pool/role` и `/provider-for-model`).
 * Возвращает то же тело, что раньше отдавал `/pool/role`; побочное — закрепление записывается в `pins`, как и прежде.
 */
function decideRole(role: string, session: string | null): Record<string, unknown> {
  const cfg = loadConfig()
  const rc = cfg.enabled ? cfg.roles[role] : undefined
  if (!rc) return ({ enabled: false, role, reason: cfg.enabled ? 'роль не в пуле' : 'пул выключен' })
  let doc: any = null
  try { doc = JSON.parse(readFileSync(UNIFIED_QUOTA_JSON, 'utf8')) } catch { /* картины нет — выбор вернёт null */ }
  const now = Date.now()
  // Живые сессии прежней модели получают закрепление ДО выбора: так они не станут «новыми» (идемпотентно, чужое не перетирается).
  if (rc.grandfather) pins.seed(rc.grandfather.sessions.map(id => pinKey(role, id)), { provider: rc.grandfather.provider, model: rc.grandfather.model, why: 'grandfathered' }, now)
  const choose = () => rc.fixed
    ? { provider: rc.fixed.provider, model: rc.fixed.model, why: 'fixed' }
    : chooseProvider(membersFromUnified(doc ?? {}, rc.members), { nowMs: now, seed: session ?? '', ratesByProvider: poolRates(rc.members.map(m => m.provider), now) })
  const r = pins.resolve(session ? pinKey(role, session) : null, choose, now, rc.pinTtlMs)
  if (!r) return ({ enabled: true, role, provider: null, reason: 'ни один провайдер пула не годен (исчерпан, не измерен или у стены)' })
  // The LiteLLM hook must not pass a new role's reasoning settings to an older pinned backend.
  const effort = rc.fixed?.provider === r.provider && rc.fixed?.model === r.model ? rc.fixed?.effort : undefined
  return ({ enabled: true, role, provider: r.provider, model: r.model, ...(effort ? { effort } : {}), pinned: r.pinned, why: r.why })
}

export function createFastPoolDoorModule(): ProxyModule {
  const routes: RouteDefinition[] = [{
    method: 'GET',
    path: '/model-facts',
    // Read-only even on first use. Never run decideRole or seed grandfather pins here.
    handler: async (req) => {
      const url = new URL(req.url)
      const name = url.searchParams.get('name')?.trim()
      if (!name) {
        const { policy, stale } = handoverPolicy()
        // Direct API accounts supply only their locally declared input budget.
        if (url.searchParams.has('inputLimit')) {
          const limit = Number(url.searchParams.get('inputLimit'))
          if (!Number.isSafeInteger(limit) || limit <= 0) return new Response(null, { status: 400 })
          return Response.json({ version: 1, inputLimit: limit, ...handoverThresholds(limit, policy),
            handoverPolicy: policy, policyStale: stale }, { headers: { 'cache-control': 'no-store' } })
        }
        const models = combinedCatalog(mediatorRoutes()).map(m => withInputLimit(m, m.routeMaxInput ?? null, policy))
        return Response.json({ version: 1, models, handoverPolicy: policy, policyStale: stale }, { headers: { 'cache-control': 'no-store' } })
      }
      const session = url.searchParams.get('session')
      const cfg = loadConfig()
      const facts = resolveProviderForModel(name, role => {
        const rc = cfg.enabled && Object.hasOwn(cfg.roles, role) ? cfg.roles[role] : undefined
        if (!rc) return null
        if (session) {
          const pin = pins.peek(pinKey(role, session), Date.now(), rc.pinTtlMs)
          if (pin) return pin
          const old = rc.grandfather
          if (old?.sessions.includes(session)) return { provider: old.provider, model: old.model, pinned: false }
        }
        // A quota-dependent choice is unknown until assigned.
        return rc.fixed ? { ...rc.fixed, pinned: false } : null
      }, mediatorRoutes())
      return Response.json({ version: 1, ...applyPolicy(facts) }, { headers: { 'cache-control': 'no-store' } })
    },
  }, {
    method: 'GET',
    path: '/pool/role',
    handler: async (req) => {
      const url = new URL(req.url)
      const role = url.searchParams.get('role') ?? ''
      const session = url.searchParams.get('session')
      return Response.json(decideRole(role, session))
    },
  }, {
    method: 'GET',
    path: '/provider-for-model',
    // 🔴 ЕДИНЫЙ ОТВЕТ «ИМЯ ВО ФЛОТЕ → ПОСТАВЩИК + СРОК КЭША» (слово фаундера 12.12.2026, TG 107213). Читает реестр присутствия
    // (SynqTask) и любой, кто шлёт письма-прогрев. Путь вне /admin: контейнеры и соседние службы читают его без ключа
    // управления. Решение роли — ТО ЖЕ, что у /pool/role (одна функция), срок — src/cache-lifetime.ts; своей копии нет.
    handler: async (req) => {
      const url = new URL(req.url)
      const name = (url.searchParams.get('name') ?? '').trim()
      const session = url.searchParams.get('session')
      if (!name) return Response.json({ error: 'name is required' }, { status: 400 })
      const facts = resolveProviderForModel(name, (role) => {
        const d: any = decideRole(role, session)
        return d && d.enabled === true ? { provider: d.provider ?? null, model: d.model, pinned: d.pinned } : null
      }, mediatorRoutes())
      const bytes = Number(url.searchParams.get('firstInputBytes'))
      const firstGuard = facts.provider === 'codex' ? firstInputGuard(bytes) : undefined
      return Response.json({ ...applyPolicy(facts), firstGuard })
    },
  }, {
    method: 'GET',
    path: '/admin/roles',
    handler: async (req) => {
      const n = Number(new URL(req.url).searchParams.get('audit') ?? 0)
      return Response.json(rolesView(Number.isSafeInteger(n) && n > 0 ? Math.min(n, 200) : 0), { headers: { 'cache-control': 'no-store' } })
    },
  }, {
    method: 'POST',
    path: '/admin/roles',
    handler: async (req) => {
      let body: unknown = null
      try { body = await req.json() } catch { /* разбор ниже назовёт, чего нет */ }
      const v = validateChange(body)
      if (!v.change) return Response.json({ error: v.error }, { status: v.status ?? 400 })
      const by = (req.headers.get('x-changed-by') ?? '').trim().slice(0, 120) || 'unknown'
      const { before, after } = applyChange(v.change, by)
      return Response.json({ ok: true, role: v.change.role, before, after, by,
        note: 'NEW sessions of this role get the new model; live pinned sessions keep theirs.' })
    },
  }]
  return { name: 'fast-pool-door', routes, init() { /* без состояния, кроме закреплений на диске */ } }
}
