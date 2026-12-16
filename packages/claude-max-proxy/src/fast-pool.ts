/**
 * Пул провайдеров для быстрой роли lat-fast (12.12.2026, слово фаундера TG 106357/106361: «можно в пул для lat-fast
 * добавить несколько моделей от нескольких поставщиков, чтобы балансировщик сам решал»).
 *
 * ЗАЧЕМ. Роль была привязана к одной двери (OpenDesign), а внутри неё выбиралась только организация. Когда квота
 * OpenDesign кончалась, сессии роли получали отказ, хотя у ZAI почти всё было свободно. Здесь выбирается ПРОВАЙДЕР
 * для НОВОЙ сессии по запасу и скорости расхода из общей картины квоты (`quota-status-unified.json`).
 *
 * 🔴 ЖИВУЮ СЕССИЮ НЕ ПЕРЕСЕЛЯЕМ (слово фаундера: смена модели рвёт кэш). Выбор делается один раз на сессию, дальше
 * держит закрепление (src/modules/fast-pool-door.ts). Этот файл — только ЧИСТЫЙ выбор, без сети и без файлов.
 *
 * 🔴 ТОТ ЖЕ planPlacement, что у Anthropic и OpenDesign: один смысл «запаса и скорости», а не второй свой. Участник
 * пула для него — «организация» с окнами 5ч/неделя; блокировки те же: exhausted/absent/unreadable — не кандидат
 * («не измерено» не равно «свободно»), окно у стены — не кандидат.
 */
import { planPlacement, type PlacementOrg } from '../../../src/placement.js'

/** Окно у стены: дальше провайдер сам отказывает (замер 14.11: поставщик отказывает около 0.99). */
export const POOL_WALL_UTIL = 0.99

export interface PoolWindow { name: string; util: number | null; resetAt: number | null }
export interface PoolMember {
  /**
   * Доля новых сессий, которую участник вправе принять (0..1). Нужна, пока скорость его расхода неизвестна: у ZAI квота
   * отдаётся в процентах без абсолютного размера окна, и поток роли целиком мог бы упереться в предел за минуты. Решение по
   * номеру сессии (детерминированно): сессия «в доле» идёт участнику, остальные — другим годным. Единственный годный участник
   * доли не знает (иначе новая сессия осталась бы без места).
   */
  maxShare?: number
  provider: string
  /** Модель, на которую ведёт участник (имя в посреднике). */
  model: string
  status: string
  windows: PoolWindow[]
}
export interface PoolPick { provider: string; model: string; why: string }

export function chooseProvider(
  members: PoolMember[],
  opts: {
    nowMs?: number
    seed?: string
    /** Скорость расхода окон по провайдеру (доля/час). */
    ratesByProvider?: Map<string, Record<string, number>>
    /** Сколько агентов уже сидит на провайдере (для равного выбора). */
    activeAgentsByProvider?: Map<string, number>
  } = {},
): PoolPick | null {
  const now = opts.nowMs ?? Date.now()
  const live = members.filter(m => {
    const s = String(m.status ?? 'unreadable').toLowerCase()
    if (s === 'exhausted' || s === 'absent' || s === 'unreadable') return false
    if (!m.windows.length) return false
    // Окно у стены, сброс которого ещё не прошёл, — не кандидат.
    return !m.windows.some(w => typeof w.util === 'number' && w.util >= POOL_WALL_UTIL && !(typeof w.resetAt === 'number' && w.resetAt <= now))
  })
  if (live.length === 0) return null
  const orgs: PlacementOrg[] = live.map(m => ({
    name: m.provider,
    windows: m.windows.map(w => ({ name: w.name, util: w.util, resetAt: w.resetAt })),
    activeAgents: opts.activeAgentsByProvider?.get(m.provider) ?? 0,
    weekGoal: true,
    recentRates: opts.ratesByProvider?.get(m.provider) ?? null,
  }))
  // Ограничитель доли: участник с `maxShare` принимает сессию, только если её хеш попал в его долю; иначе он на этот выбор
  // не кандидат. Если из-за этого годных не остаётся (он единственный), доля не действует.
  const fnv = (str: string) => { let h = 0x811c9dc5; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0 } return (h >>> 0) / 2 ** 32 }
  const inShare = (m: PoolMember) => typeof m.maxShare !== 'number' || fnv(`${opts.seed ?? ''}|share|${m.provider}`) < m.maxShare
  const admitted = live.filter(inShare)
  const pool = admitted.length > 0 ? admitted : live
  const poolOrgs = orgs.filter(o => pool.some(m => m.provider === o.name))
  const plan = planPlacement(poolOrgs, now, opts.seed ?? '')
  if (!plan.org) return null
  const picked = pool.find(m => m.provider === plan.org!.name)
  if (!picked) return null
  return { provider: picked.provider, model: picked.model, why: plan.reason }
}

// ── Закрепление: один выбор на сессию ───────────────────────────────────────────────────────────────

import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'

/** Срок закрепления — как у пинов Open Design и Go: сессия не живёт дольше смены. */
export const POOL_PIN_TTL_MS = 12 * 3_600_000

export interface ResolvedPick extends PoolPick { pinned: boolean }

/**
 * 🔴 ЖИВАЯ СЕССИЯ НЕ ПЕРЕЕЗЖАЕТ (слово фаундера): первый выбор держится, пока сессия жива. Сохраняется на диск, чтобы
 * перезапуск прокси не пересаживал разговор и не рвал кэш (рельса restart-is-seamless-all-decision-state-persists).
 * Нет номера сессии — закрепить нечего, выбор каждый раз свежий.
 */
export class FastPoolPins {
  private pins = new Map<string, { provider: string; model: string; why: string; at: number }>()
  constructor(private readonly path?: string) {
    if (!path) return
    try {
      if (!existsSync(path)) return
      const raw = JSON.parse(readFileSync(path, 'utf8'))
      for (const [k, v] of Object.entries<any>(raw?.pins ?? {})) {
        if (v && typeof v.provider === 'string' && typeof v.model === 'string' && typeof v.at === 'number') this.pins.set(k, v)
      }
    } catch { /* битый файл — начинаем пустыми, служба не падает */ }
  }

  /**
   * Записать закрепление ЖИВЫМ сессиям, у которых его нет (слово фаундера 12.12, TG 106732: имя роли одно, а при смене
   * модели живые остаются на прежней и не платят холодную запись; новые рождаются уже на новой). Чужое не перетирает.
   * Возвращает, сколько закреплений добавлено.
   */
  seed(sessionIds: string[], pick: PoolPick, nowMs: number): number {
    let added = 0
    for (const id of new Set(sessionIds)) {
      if (!id || this.pins.has(id)) continue
      this.pins.set(id, { provider: pick.provider, model: pick.model, why: pick.why, at: nowMs })
      added++
    }
    if (added > 0) this.persist()
    return added
  }

  /** Принять готовые закрепления с их исходным временем (перенос из прежнего хранилища); чужое не перетирает. */
  adopt(entries: Record<string, { provider: string; model: string; why?: string; at: number }>): number {
    let added = 0
    for (const [k, v] of Object.entries(entries)) {
      if (!k || !v || typeof v.provider !== 'string' || typeof v.model !== 'string' || typeof v.at !== 'number' || this.pins.has(k)) continue
      this.pins.set(k, { provider: v.provider, model: v.model, why: v.why ?? 'pin', at: v.at })
      added++
    }
    if (added > 0) this.persist()
    return added
  }

  peek(sessionId: string, nowMs: number, ttlMs: number = POOL_PIN_TTL_MS): ResolvedPick | null {
    const p = this.pins.get(sessionId)
    return p && nowMs - p.at < ttlMs ? { provider: p.provider, model: p.model, why: 'pin', pinned: true } : null
  }

  resolve(sessionId: string | null, choose: () => PoolPick | null, nowMs: number, ttlMs: number = POOL_PIN_TTL_MS): ResolvedPick | null {
    if (sessionId) {
      const p = this.peek(sessionId, nowMs, ttlMs)
      if (p) return p
      this.pins.delete(sessionId)
    }
    const picked = choose()
    if (!picked) return null
    if (sessionId) { this.pins.set(sessionId, { ...picked, at: nowMs }); this.persist() }
    return { ...picked, pinned: false }
  }

  size(): number { return this.pins.size }

  /** Сколько ЖИВЫХ (не истёкших) закреплений начинается с префикса — только чтение, для витрины ролей. */
  countLive(prefix: string, nowMs: number, ttlMs: number = POOL_PIN_TTL_MS): number {
    let n = 0
    for (const [k, p] of this.pins) if (k.startsWith(prefix) && nowMs - p.at < ttlMs) n++
    return n
  }

  private persist(): void {
    if (!this.path) return
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      const tmp = `${this.path}.tmp-${process.pid}`
      writeFileSync(tmp, JSON.stringify({ version: 1, pins: Object.fromEntries(this.pins) }))
      renameSync(tmp, this.path)
    } catch { /* запись не удалась — закрепление живёт в памяти */ }
  }
}

// ── Участники пула из общей картины квоты ───────────────────────────────────────────────────────────

export interface PoolConfigEntry { provider: string; model: string; maxShare?: number }
const STATUS_RANK: Record<string, number> = { active: 0, exhausted: 1, unreadable: 2, absent: 3 }

/**
 * Один участник на провайдера из списка пула. У провайдера несколько организаций (у Open Design их пять) — берём
 * ЛУЧШУЮ живую по недельному запасу: исчерпанная организация не должна прятать рабочую соседку, а выбор самой организации
 * внутри провайдера делает его собственная дверь. Провайдера нет в картине вовсе — `absent` («нет данных» не равно «свободно»).
 */
export function membersFromUnified(doc: { accounts?: any[] }, cfg: PoolConfigEntry[]): PoolMember[] {
  const out: PoolMember[] = []
  for (const c of cfg) {
    const accs = (Array.isArray(doc?.accounts) ? doc.accounts : []).filter(a => a?.provider === c.provider)
    if (accs.length === 0) { out.push({ provider: c.provider, model: c.model, status: 'absent', windows: [], ...(typeof c.maxShare === 'number' ? { maxShare: c.maxShare } : {}) }); continue }
    const weekUtil = (a: any) => {
      const w = (a.windows ?? []).find((x: any) => x?.name === 'week')
      return typeof w?.usedFraction === 'number' ? w.usedFraction : 1
    }
    const best = [...accs].sort((a, b) =>
      (STATUS_RANK[String(a.status)] ?? 9) - (STATUS_RANK[String(b.status)] ?? 9) || weekUtil(a) - weekUtil(b))[0]
    out.push({
      provider: c.provider, model: c.model, status: String(best.status ?? 'unreadable'),
      ...(typeof c.maxShare === 'number' ? { maxShare: c.maxShare } : {}),
      windows: (best.windows ?? []).map((w: any) => ({
        name: String(w.name), util: typeof w.usedFraction === 'number' ? w.usedFraction : null,
        resetAt: w.resetsAt ? Date.parse(w.resetsAt) : null,
      })),
    })
  }
  return out
}

// ── Скорость расхода провайдеров из общего ряда замеров ─────────────────────────────────────────────

import { recentRatesFromSamples } from './placement-rates.js'

/**
 * Доля окна в час по КАЖДОМУ провайдеру пула (слово фаундера TG 106357: «балансировщик должен оценивать скорость
 * исчерпания, чтобы не сажать больше, чем надо»). Источник — тот же ряд `quota-samples.jsonl`, что у дверей Open Design и Go.
 * 🔴 У провайдера несколько организаций — берётся САМАЯ БЫСТРАЯ: пул решает «куда сажать», и худший случай честнее среднего.
 * Нет ряда у провайдера — его нет в карте: это «не знаю», а не «расхода нет» (анализатор тогда берёт среднюю с начала окна).
 */
export function ratesByProviderFromSamples(text: string, providers: string[], nowMs: number): Map<string, Record<string, number>> {
  const out = new Map<string, Record<string, number>>()
  for (const provider of providers) {
    const perOrg = recentRatesFromSamples(text, { provider, nowMs })
    const fastest: Record<string, number> = {}
    for (const rates of perOrg.values()) {
      for (const [win, r] of Object.entries(rates)) {
        if (typeof r === 'number' && Number.isFinite(r) && (fastest[win] === undefined || r > fastest[win]!)) fastest[win] = r
      }
    }
    if (Object.keys(fastest).length > 0) out.set(provider, fastest)
  }
  return out
}
