#!/usr/bin/env bun
/**
 * zai-quota — остаток подписки Z.ai GLM Coding Plan в файл квоты (12.12.2026, слово фаундера TG 106330:
 * «на ZAI есть сбросы недельной квоты, можем расходовать, нужно чтобы балансировщик мог предсказывать»).
 *
 * ЗАЧЕМ. Раньше ZAI в общей картине квоты (`quota-status-unified.json`) не было вовсе: расход и срок сброса не
 * видел ни балансировщик, ни подвал агентов. Читатель тот же, что у Open Design и OpenCode Go: общий сборщик сам
 * подбирает любой `quota-status-<провайдер>.json`, поэтому правки сборщика не нужны.
 *
 * ЧТО ЧИТАЕМ (только чтение, квоту не тратит): GET https://api.z.ai/api/monitor/usage/quota/limit с ключом ZAI_API_KEY.
 * Окно опознаётся парой `unit`/`number`, а НЕ порядком в массиве (замер 12.12.2026): unit 3 / number 5 — окно 5 часов,
 * unit 6 / number 1 — неделя. `TIME_LIMIT` — счётчик инструментов (поиск, чтение страниц), а не токенов, окном квоты не считается.
 *
 * 🔴 СБРОСЫ НЕДЕЛИ, ПРО КОТОРЫЕ ГОВОРИТ ФАУНДЕР (три до 22.12, один до 03.01), API НЕ ОТДАЁТ: ни в записи подписки
 * (`/api/biz/subscription/list`), ни в квоте их нет, и адреса для вызова сброса из кода нет. Они в кабинете. Сборщик
 * их не выдумывает; сброс жмёт человек.
 * 🔴 ОТСУТСТВУЮЩАЯ ЦИФРА — null, А НЕ 0 (рельса null-is-not-zero-in-measurements).
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'fs'
import { homedir } from 'os'
import { join, dirname } from 'path'
import { CLAUDE_LOCAL, classifyLevelOrNull } from './quota-paths.js'

export const QUOTA_STATUS_ZAI_JSON = join(CLAUDE_LOCAL, 'quota-status-zai.json')
const ENV_FILE = process.env.ZAI_ENV_FILE ?? join(homedir(), 'projects/vibe/kiberos-app/litellm/.env')
const ENDPOINT = 'https://api.z.ai/api/monitor/usage/quota/limit'

export interface ZaiLimit { type?: string; unit?: number; number?: number; percentage?: number; nextResetTime?: number }
export interface ZaiWindow { window: '5h' | 'week'; util: number | null; resetAt: number | null; resetIso: string | null }

/** `percentage` у Z.ai — целые проценты 0..100. */
const fraction = (p: unknown): number | null => (typeof p === 'number' && Number.isFinite(p) ? Math.max(0, p) / 100 : null)

/** Окна токенов по паре unit/number. Прочее (TIME_LIMIT, неизвестные пары) не выдумываем. */
export function windowsFromLimits(limits: ZaiLimit[]): ZaiWindow[] {
  const out: ZaiWindow[] = []
  for (const l of Array.isArray(limits) ? limits : []) {
    if (l?.type !== 'TOKENS_LIMIT') continue
    const label: '5h' | 'week' | null = l.unit === 3 && l.number === 5 ? '5h' : l.unit === 6 && l.number === 1 ? 'week' : null
    if (label === null) continue
    const resetAt = typeof l.nextResetTime === 'number' && Number.isFinite(l.nextResetTime) ? l.nextResetTime : null
    out.push({ window: label, util: fraction(l.percentage), resetAt, resetIso: resetAt !== null ? new Date(resetAt).toISOString() : null })
  }
  return out.sort((a, b) => (a.window === '5h' ? -1 : 1) - (b.window === '5h' ? -1 : 1))
}

/** 1.0 и выше — окно исчерпано (critical); 0.85+ — warning. Остальное — ok; нет цифры — нет уровня. */
export function mapLevel(util: number | null): 'ok' | 'warning' | 'critical' | null {
  if (util === null) return null
  return util >= 1 ? 'critical' : util >= 0.85 ? 'warning' : 'ok'
}

export interface ZaiSnapshot {
  version: 1
  provider: 'zai'
  updatedAt: string
  measured_at: string
  org: string | null
  orgSource: 'monitor_api'
  plan: string | null
  accounts: Record<string, any>
  orgs: any[]
}

export function buildSnapshot(doc: { limits?: ZaiLimit[]; level?: string | null }, now: Date): ZaiSnapshot {
  const windows = windowsFromLimits(doc?.limits ?? [])
  const w5 = windows.find(w => w.window === '5h') ?? null
  const w7 = windows.find(w => w.window === 'week') ?? null
  const absent = windows.length === 0 ? 'provider_reported_no_windows' : undefined
  const acc = {
    accountHint: 'zai-coding-plan',
    org: 'zai-coding-plan',
    plan: doc?.level ?? null,
    util5h: w5?.util ?? null,
    util7d: w7?.util ?? null,
    reset5hAt: w5?.resetIso ?? null,
    reset7dAt: w7?.resetIso ?? null,
    windows,
    ...(absent ? { absent } : {}),
  }
  const iso = now.toISOString()
  return {
    version: 1, provider: 'zai', updatedAt: iso, measured_at: iso, org: 'zai-coding-plan', orgSource: 'monitor_api',
    plan: acc.plan, accounts: { 'zai-coding-plan': acc },
    orgs: [{
      name: acc.org, util5h: acc.util5h, util7d: acc.util7d,
      level: classifyLevelOrNull(acc.util5h ?? null, acc.util7d ?? null),
      status: absent ? 'absent' : 'active', windows, ...(absent ? { absent } : {}),
    }],
  }
}

function readKey(): string {
  const env = process.env.ZAI_API_KEY
  if (env) return env
  for (const line of readFileSync(ENV_FILE, 'utf8').split('\n')) {
    const m = /^\s*(?:export\s+)?ZAI_API_KEY=(.*)$/.exec(line)
    if (m) return m[1]!.trim().replace(/^['"]|['"]$/g, '')
  }
  throw new Error('ZAI_API_KEY не найден ни в окружении, ни в ' + ENV_FILE)
}

export async function collect(): Promise<ZaiSnapshot> {
  const res = await fetch(ENDPOINT, { headers: { authorization: `Bearer ${readKey()}`, accept: 'application/json' }, signal: AbortSignal.timeout(20_000) })
  if (!res.ok) throw new Error(`${ENDPOINT} → ${res.status}`)
  const body: any = await res.json()
  if (!body?.success || !body?.data) throw new Error(`ответ без data: ${JSON.stringify(body).slice(0, 160)}`)
  return buildSnapshot(body.data, new Date())
}

export function write(snap: ZaiSnapshot, path = QUOTA_STATUS_ZAI_JSON): string {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(snap, null, 2) + '\n')
  renameSync(tmp, path)
  return path
}

if (import.meta.main) {
  try {
    const snap = await collect()
    const p = write(snap)
    const a = Object.values(snap.accounts)[0]!
    console.log(`[zai-quota] ${p}: 5ч ${a.util5h === null ? '?' : (100 * a.util5h).toFixed(1) + '%'} неделя ${a.util7d === null ? '?' : (100 * a.util7d).toFixed(1) + '%'} план ${a.plan}`)
  } catch (e: any) {
    console.error(`[zai-quota] ОТКАЗ: ${e?.message ?? e}`)
    process.exit(1)
  }
}
