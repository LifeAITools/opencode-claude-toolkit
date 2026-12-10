/**
 * Жива ли сессия — по реестру присутствия (слово фаундера 01.12.2026, TG 98347/98349):
 * «прокси опирается на реестр присутствия; каждый харнесс сам репортит о себе и помощниках;
 * мы не гадаем по тишине». Читаем `GET /api/presence/sessions?sessions=a,b,c` — дверь владельца
 * SynqTask, которую наполняет сборщик lat-context (выкачено 01.12, SynqTask 57c80884).
 *
 * 🔴 ЧТО ИЗ ОТВЕТА ЧИТАЕТСЯ И КАК (форма закрыта словом владельцев, не нашим выводом):
 *   alive: 'dead'    → `false`  (единственное, что снимает сессию: положительное свидетельство смерти)
 *   alive: 'alive'   → `true`
 *   alive: 'unknown' → `undefined` («не знаю»: греем как раньше)
 *   нет строки / known: false / слепок старый / ошибка сети → `undefined`
 *   `current: false` (вытеснена новой сессией того же агента) НЕ читается как «мертва»:
 *   вытеснением занимается presence-supersede.ts, у которого свой, названный факт.
 *
 * Рельса no-idle-reap-anthropic-sessions: по тишине не снимаем. Здесь тишине места нет:
 * `unknown` значит «греть», а `dead` приходит только от сборщика по номеру процесса.
 *
 * Порт `isSessionAlive` синхронный, а сеть нет: опрос идёт в фоне и кладёт слепок в память.
 * Спрашиваем ОДНИМ запросом по списку номеров, которые прокси держит сейчас.
 */
import { readFileSync } from 'node:fs'

export const SESSION_LIVENESS_POLL_MS = 180_000
/** Слепок старше этого — не опора: вердикт мог смениться. */
export const SESSION_LIVENESS_MAX_AGE_MS = 10 * 60_000

export interface SessionLivenessConfig {
  /** Адрес двери, например http://127.0.0.1:3747/api/presence/sessions. Пусто — выключено. */
  url: string | undefined
  secretFile: string | undefined
  idKey: string
  secretKey: string
}

export function sessionLivenessConfig(env: NodeJS.ProcessEnv = process.env): SessionLivenessConfig {
  return {
    url: env.SESSION_LIVENESS_URL || undefined,
    secretFile: env.SESSION_LIVENESS_SECRET_FILE || env.WARM_DECISION_SECRET_FILE || undefined,
    idKey: env.SESSION_LIVENESS_SECRET_ID_KEY ?? env.WARM_DECISION_SECRET_ID_KEY ?? 'SYNQTASK_REPORTER_ID',
    secretKey: env.SESSION_LIVENESS_SECRET_KEY ?? env.WARM_DECISION_SECRET_KEY ?? 'SYNQTASK_REPORTER_SECRET',
  }
}

interface Row { sessionId?: unknown; alive?: unknown; known?: unknown; lastSeenAgeSec?: unknown; ownerMemberId?: unknown; warm?: { decision?: unknown } | null }

/**
 * Номера сессий, которым реестр поставил `warm.decision === 'off'` (дверь с сервера 318c77a5, 09.12.2026).
 * Политику «кого греть» ведёт владелец реестра, прокси её только исполняет (слово фаундера TG 104511).
 * Гасит ТОЛЬКО точное `off`: `on`, нет поля и незнакомое значение — греем
 * (рельса no-cache-cooling: охлаждать только по положительному указанию).
 */
export function warmOffFromRows(rows: Row[]): Set<string> {
  const out = new Set<string>()
  for (const r of rows) {
    if (typeof r.sessionId !== 'string' || r.sessionId === '') continue
    // 🔴 `known:false` НЕ отменяет явный off (10.12.2026, слово фаундера TG 105307): на сессию, которой реестр не знает,
    // он сам отдаёт off с основанием no_report_for_this_session — это его решение о расходе, а не «мертва».
    // Прокси исполняет флаг и не перепроверяет, «знает ли реестр сессию»; основание не читается вовсе.
    if (r.warm && r.warm.decision === 'off') out.add(r.sessionId)
  }
  return out
}

/**
 * Номер сессии → участник-хозяин по строкам реестра. Только у известных сессий и только непустая строка:
 * «нет записи» и «хозяин не назван» в карту не попадают (это «не знаю», а не пустой хозяин).
 */
export function ownersFromRows(rows: Row[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const r of rows) {
    if (typeof r.sessionId !== 'string' || r.sessionId === '' || r.known === false) continue
    if (typeof r.ownerMemberId === 'string' && r.ownerMemberId !== '') out.set(r.sessionId, r.ownerMemberId)
  }
  return out
}

/** Допуск между часами реестра и прокси: ход, свежее наблюдения реестра меньше чем на это, жизнью не считается. */
export const LIFE_EVIDENCE_SLACK_MS = 60_000

/**
 * Чистая выжимка: номер сессии → вердикт (true/false). `unknown` и неизвестные в карту не попадают.
 *
 * 🔴 СВИДЕТЕЛЬСТВО ЖИЗНИ СИЛЬНЕЕ «МЕРТВА» (02.12.2026, живой случай a42fa9f1: роль lat-guru, помощник без
 * записи хозяина; настоящий ход в 16:12, а в 16:13:51 прокси снял её по «мертва» и в 16:32 сторожу переписи
 * пришлось просить согласие на 246 тысяч токенов, хотя кэш жил). Если у прокси есть НАСТОЯЩИЙ запрос от
 * сессии позже, чем её видел реестр (`now − lastSeenAgeSec`), то «мертва» устарело или ошибочно: молчим
 * как «не знаю», сессия греется. `lastRequestAt` отдаёт прокси; нет его — прежнее поведение.
 */
export function verdictsFromRows(
  rows: Row[],
  opts: { nowMs?: number; lastRequestAt?: (sessionId: string) => number | undefined } = {},
): Map<string, boolean> {
  const out = new Map<string, boolean>()
  for (const r of rows) {
    if (typeof r.sessionId !== 'string' || r.sessionId === '') continue
    if (r.known === false) continue
    if (r.alive === 'dead') {
      const age = typeof r.lastSeenAgeSec === 'number' && Number.isFinite(r.lastSeenAgeSec) ? r.lastSeenAgeSec : null
      const lastReq = opts.lastRequestAt?.(r.sessionId)
      if (opts.nowMs !== undefined && age !== null && lastReq !== undefined
          && lastReq > opts.nowMs - age * 1000 + LIFE_EVIDENCE_SLACK_MS) continue
      out.set(r.sessionId, false)
    } else if (r.alive === 'alive') out.set(r.sessionId, true)
  }
  return out
}

function readEnvFile(path: string, idKey: string, secretKey: string): { id: string; secret: string } | null {
  const kv = new Map<string, string>()
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
    if (m) kv.set(m[1], m[2].trim().replace(/^['"]|['"]$/g, ''))
  }
  const id = kv.get(idKey), secret = kv.get(secretKey)
  return id && secret ? { id, secret } : null
}

export function createSessionLivenessPoller(opts: {
  config: SessionLivenessConfig
  /** Какие номера сессий прокси держит прямо сейчас — их и спрашиваем. */
  listSessionIds: () => string[]
  /** Когда у прокси был последний настоящий запрос этой сессии (мс); нет — undefined. */
  lastRequestAt?: (sessionId: string) => number | undefined
  now?: () => number
  fetchImpl?: typeof fetch
  readCreds?: (cfg: SessionLivenessConfig) => { id: string; secret: string } | null
  pollMs?: number
  onError?: (msg: string) => void
  onChange?: (dead: number, alive: number) => void
}) {
  const now = opts.now ?? Date.now
  const doFetch = opts.fetchImpl ?? fetch
  const readCreds = opts.readCreds ?? ((c: SessionLivenessConfig) => (c.secretFile ? readEnvFile(c.secretFile, c.idKey, c.secretKey) : null))
  let snap: { at: number; verdicts: Map<string, boolean>; owners: Map<string, string>; warmOff: Set<string> } | null = null
  let timer: ReturnType<typeof setInterval> | null = null
  let lastErr: string | null = null

  async function refresh(): Promise<string | null> {
    const { url } = opts.config
    if (!url) return 'disabled'
    try {
      const ids = opts.listSessionIds().filter((s) => s && !s.includes(','))
      if (ids.length === 0) { snap = { at: now(), verdicts: new Map(), owners: new Map(), warmOff: new Set() }; return null }
      const creds = readCreds(opts.config)
      if (!creds) throw new Error('нет учётки для чтения присутствия')
      const res = await doFetch(`${url}?sessions=${encodeURIComponent(ids.join(','))}`, {
        headers: { 'X-Agent-Id': creds.id, 'X-Agent-Secret': creds.secret },
        signal: AbortSignal.timeout(10_000),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const doc = (await res.json()) as { sessions?: Row[] }
      if (!Array.isArray(doc.sessions)) throw new Error('нет sessions в ответе')
      const verdicts = verdictsFromRows(doc.sessions, { nowMs: now(), lastRequestAt: opts.lastRequestAt })
      const dead = [...verdicts.values()].filter((v) => v === false).length
      const alive = verdicts.size - dead
      const prevDead = snap ? [...snap.verdicts.values()].filter((v) => v === false).length : -1
      snap = { at: now(), verdicts, owners: ownersFromRows(doc.sessions), warmOff: warmOffFromRows(doc.sessions) }
      lastErr = null
      if (dead !== prevDead) opts.onChange?.(dead, alive)
      return null
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (msg !== lastErr) opts.onError?.(msg)
      lastErr = msg
      return msg
    }
  }

  return {
    /** Синхронно, по слепку: true — жива, false — мертва, undefined — не знаю (в том числе слепок старый). */
    isSessionAlive(sessionId: string): boolean | undefined {
      if (!snap || now() - snap.at > SESSION_LIVENESS_MAX_AGE_MS) return undefined
      return snap.verdicts.get(sessionId)
    },
    /**
     * Хозяин сессии по реестру присутствия (участник SynqTask) или undefined. Запасной источник клейма
     * запуска: когда процесс по порту не найден (запрос пришёл через litellm), клеймо из окружения прочесть
     * нечем, а реестр хозяина знает. Слепок старше срока — «не знаю».
     */
    ownerOf(sessionId: string): string | undefined {
      if (!snap || now() - snap.at > SESSION_LIVENESS_MAX_AGE_MS) return undefined
      return snap.owners.get(sessionId)
    },
    /** Реестр решил «не греть» — по слепку; нет слепка, слепок старый, нет строки — false (греем). */
    isWarmOff(sessionId: string): boolean {
      if (!snap || now() - snap.at > SESSION_LIVENESS_MAX_AGE_MS) return false
      return snap.warmOff.has(sessionId)
    },
    refresh,
    start() {
      if (timer || !opts.config.url) return
      void refresh()
      timer = setInterval(() => { void refresh() }, opts.pollMs ?? SESSION_LIVENESS_POLL_MS)
      timer.unref?.()
    },
    stop() { if (timer) { clearInterval(timer); timer = null } },
  }
}

/**
 * Склейка источников жизни: «жива» от любого сильнее; «мертва» — ТОЛЬКО если сказал реестр
 * и никто не поручился за жизнь. Иначе «не знаю».
 */
export function combineLiveness(
  alive: (sessionId: string) => boolean | undefined,
  mirror: (sessionId: string) => boolean | undefined,
): (sessionId: string) => boolean | undefined {
  return (sessionId) => {
    if (alive(sessionId) === true) return true
    return mirror(sessionId)
  }
}
