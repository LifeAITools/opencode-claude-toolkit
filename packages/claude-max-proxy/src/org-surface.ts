/**
 * org-surface — merge the complete organization roster into the proxy's
 * org surface, so every door that shows "the orgs" answers the same question
 * the same way (S1/D1).
 *
 * BEFORE: `proxyClient.orgSurface()` (the SDK) lists the vault orgs with
 * identity + token expiry — but NO quota windows, and no status. The quota
 * file's `accounts` holds windows only for orgs that just served traffic, so a
 * cold org vanished entirely: the layer saw 1 of 4 orgs.
 *
 * AFTER: the quota file also carries `orgs` — the COMPLETE roster (every vault
 * org, cold ones included, with token state + windows-or-unknown). This helper
 * overlays that roster onto the live vault surface, keyed by orgId. The vault
 * stays authoritative for identity/expiry (it is read live in-process); the
 * quota file supplies the measured windows and the derived status.
 *
 * Fail-soft by design: no file, unreadable file, or an older file with no
 * `orgs` section → the surface is returned unchanged. A quota-pipeline hiccup
 * must never blank out the org list.
 */

import { readFileSync } from 'fs'
import { ORG_USAGE_MAX_AGE_MS } from '@life-ai-tools/claude-code-sdk'
import { QUOTA_STATUS_JSON } from './quota-paths.js'

/** The orgs array shape orgSurface returns (identity + token state). */
export interface OrgSurfaceOrg {
  orgId: string
  orgName?: string
  accountEmail?: string
  expiresAt: number | null
  hasRefreshToken: boolean
  capturedAt?: number
  lastVerifiedAt?: number
  [k: string]: unknown
}

export interface OrgSurface {
  orgs: OrgSurfaceOrg[]
  sessions: Array<{ sessionId: string; pinnedOrg: string | null; servedOrg: string | null }>
}

/** Read the quota file's complete roster, indexed by orgId. Empty on any error. */
function readRoster(): Map<string, Record<string, unknown>> {
  try {
    const raw = JSON.parse(readFileSync(QUOTA_STATUS_JSON, 'utf8')) as {
      orgs?: Array<Record<string, unknown>>
    }
    return indexRoster(raw.orgs)
  } catch {
    return new Map()
  }
}

/** Index a roster array by orgId. Exported (pure) so a test drives the merge
 *  with a fabricated roster instead of this machine's real quota file. */
export function indexRoster(
  orgs: Array<Record<string, unknown>> | undefined,
): Map<string, Record<string, unknown>> {
  const byId = new Map<string, Record<string, unknown>>()
  for (const o of orgs ?? []) {
    if (o && typeof o.orgId === 'string') byId.set(o.orgId, o)
  }
  return byId
}

/**
 * Overlay the quota roster onto a live org surface. Each vault org gains the
 * window/status fields where the roster knows them (`windowsKnown`, `status`,
 * `util5h`, `util7d`, `reset5hAt`, `reset7dAt`, `level`); orgs the roster does
 * not know keep their vault fields only. An org present in the roster but not
 * in the live vault is appended, so nothing the layer knows is lost.
 *
 * `roster` is an injectable seam (defaults to the live quota file) so the merge
 * is unit-testable without touching disk.
 */
export function enrichOrgSurface<T extends OrgSurface>(
  surface: T,
  roster: Map<string, Record<string, unknown>> = readRoster(),
  nowMs: number = Date.now(),
): T {
  if (roster.size === 0) return surface
  const seen = new Set<string>()
  const orgs: OrgSurfaceOrg[] = surface.orgs.map((o) => {
    seen.add(o.orgId)
    const row = roster.get(o.orgId)
    return withAge(applyLiveUsage(row ? { ...o, ...row } : o), nowMs)
  })
  for (const [orgId, row] of roster) {
    if (seen.has(orgId)) continue
    orgs.push(withAge(row as OrgSurfaceOrg, nowMs))
  }
  return { ...surface, orgs }
}

/**
 * 🔴 ДВА ИСТОЧНИКА ОКОН, И ВИТРИНА ОБЯЗАНА БРАТЬ СВЕЖЕЕ (слово фаундера 07.12.2026: «откуда у нас
 * были старые замеры… это надо починить»). Файл замеров сторожа (`roster`) обновляется только
 * заголовками настоящих ходов, поэтому у организации без ходов он замирает на последнем ходе
 * (relishev и elisevruslan показывали 58% и 75% недели с 05.12, когда собственный замер прокси
 * по `/api/oauth/usage` уже час как говорил 100%). Выбор организации читал собственный замер и
 * был прав, а витрина — файл и врала. Теперь, если собственный замер прокси (`usage`) новее
 * окон строки, окна и признак «исчерпана» берутся из него, а источник назван.
 * Своего замера нет или он старее — строка не тронута.
 */
export function applyLiveUsage(o: OrgSurfaceOrg): OrgSurfaceOrg {
  const u = o.usage as
    | { measuredAt: number; exhausted: boolean; windows: Array<{ name: string; util: number | null; resetAt: number | null }> }
    | undefined
  if (!u || !Number.isFinite(u.measuredAt) || !Array.isArray(u.windows) || u.windows.length === 0) return o
  const rowAt = typeof o.windowsAt === 'string' ? Date.parse(o.windowsAt) : NaN
  if (Number.isFinite(rowAt) && rowAt >= u.measuredAt) return o
  const w5 = u.windows.find((w) => w.name === '5h')
  const w7 = u.windows.find((w) => w.name === 'week')
  const iso = (ms: number | null | undefined) => (typeof ms === 'number' ? new Date(ms).toISOString() : null)
  const out: OrgSurfaceOrg = {
    ...o,
    windowsSource: 'measured',
    windowsSourceDetail: 'proxy-usage-poll',
    windowsAt: new Date(u.measuredAt).toISOString(),
    util5h: w5?.util ?? null,
    util7d: w7?.util ?? null,
    reset5hAt: iso(w5?.resetAt),
    reset7dAt: iso(w7?.resetAt),
  }
  if (u.exhausted && o.status !== 'token_expired') {
    out.status = 'exhausted'
    out.level = 'critical'
  }
  return out
}

/**
 * 🔴 Число без возраста неотличимо от правды (рельса number-carries-subject-and-age).
 * Каждой строке с окнами квоты витрина добавляет возраст замера (`windowsAgeSec`) и признак
 * «устарело» (`windowsStale`): перенесённое (carried) окно или замер старше предела свежести
 * выбора организации. Нет даты — возраст `null` («неизвестно»), не ноль. Выбор организации
 * этим полем не пользуется: он берёт собственный замер прокси, это только показ.
 */
function withAge(o: OrgSurfaceOrg, nowMs: number): OrgSurfaceOrg {
  const at = typeof o.windowsAt === 'string' ? Date.parse(o.windowsAt) : NaN
  if (!Number.isFinite(at)) return { ...o, windowsAgeSec: null, windowsStale: null }
  const ageMs = Math.max(0, nowMs - at)
  return {
    ...o,
    windowsAgeSec: Math.round(ageMs / 1000),
    windowsStale: o.windowsSource === 'carried' || ageMs > ORG_USAGE_MAX_AGE_MS,
  }
}
