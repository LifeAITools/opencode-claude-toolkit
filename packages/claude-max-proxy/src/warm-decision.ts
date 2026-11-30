/**
 * Решение «греть ли кэш агента» живёт в SynqTask (слово фаундера 98132/98137: решает SynqTask,
 * флот исполняет; поле `member.warm`, сервер e4c8e4c7, задача 42ec9726).
 *
 * Читаем `GET /api/presence?fields=memberId,sessionId,warm` и связываем сессию с агентом по
 * `sessionId` строки присутствия. Применяем ТОЛЬКО `mode === 'off'` и ТОЛЬКО пока решение не
 * просрочено: `auto` — «никто не решал, действуй по своему правилу», НЕ «выключено»; срок
 * вышел — это `auto` + `expired: true`, то есть греем. Любое «не знаю» (нет слепка, слепок
 * старый, сессии нет в реестре, сеть упала) — греем как раньше: рельса
 * no-idle-reap-anthropic-sessions велит не терять кэш по неизвестности.
 *
 * `off` НЕ снимает сессию: прогрев пропускает выстрел (`isWarmOff` → движок), сессия остаётся,
 * и когда решение сменится, прогрев продолжится, если кэш ещё жив.
 *
 * Опрос редкий (раз в 3 минуты): сервер уже держал сталлы от частых опросов присутствия.
 * Учётка — та же машинная, что у отчётчика каталога (читает присутствие, запись ей не нужна).
 */
import { readFileSync } from 'node:fs'

export const WARM_DECISION_POLL_MS = 180_000
/** Слепок старше этого — не опора: решение «off» могло смениться. */
export const WARM_DECISION_MAX_AGE_MS = 10 * 60_000

export interface WarmDecisionConfig {
  presenceUrl: string | undefined
  secretFile: string | undefined
  idKey: string
  secretKey: string
}

export function warmDecisionConfig(env: NodeJS.ProcessEnv = process.env): WarmDecisionConfig {
  return {
    presenceUrl: env.WARM_DECISION_PRESENCE_URL || undefined,
    secretFile: env.WARM_DECISION_SECRET_FILE || undefined,
    idKey: env.WARM_DECISION_SECRET_ID_KEY ?? 'SYNQTASK_REPORTER_ID',
    secretKey: env.WARM_DECISION_SECRET_KEY ?? 'SYNQTASK_REPORTER_SECRET',
  }
}

interface Warm { mode?: unknown; expired?: unknown }
interface Row { sessionId?: unknown; session_id?: unknown; warm?: Warm | null }

/** Чистая выжимка: какие номера сессий сейчас решено НЕ греть. */
export function sessionsDecidedOff(rows: Row[]): Set<string> {
  const off = new Set<string>()
  for (const r of rows) {
    const sid = typeof r.sessionId === 'string' ? r.sessionId : typeof r.session_id === 'string' ? r.session_id : null
    if (!sid || !r.warm) continue
    if (r.warm.mode === 'off' && r.warm.expired !== true) off.add(sid)
  }
  return off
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

export function createWarmDecisionPoller(opts: {
  config: WarmDecisionConfig
  now?: () => number
  fetchImpl?: typeof fetch
  readCreds?: (cfg: WarmDecisionConfig) => { id: string; secret: string } | null
  pollMs?: number
  onError?: (msg: string) => void
  onChange?: (off: ReadonlySet<string>) => void
}) {
  const now = opts.now ?? Date.now
  const doFetch = opts.fetchImpl ?? fetch
  const readCreds = opts.readCreds ?? ((c: WarmDecisionConfig) => (c.secretFile ? readEnvFile(c.secretFile, c.idKey, c.secretKey) : null))
  let snap: { at: number; off: Set<string> } | null = null
  let timer: ReturnType<typeof setInterval> | null = null
  let lastErr: string | null = null

  async function refresh(): Promise<string | null> {
    const { presenceUrl } = opts.config
    if (!presenceUrl) return 'disabled'
    try {
      const creds = readCreds(opts.config)
      if (!creds) throw new Error('нет учётки для чтения присутствия')
      const res = await doFetch(presenceUrl, {
        headers: { 'X-Agent-Id': creds.id, 'X-Agent-Secret': creds.secret },
        signal: AbortSignal.timeout(10_000),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const doc = (await res.json()) as { agents?: Row[] }
      if (!Array.isArray(doc.agents)) throw new Error('нет agents в ответе')
      const off = sessionsDecidedOff(doc.agents)
      const changed = !snap || off.size !== snap.off.size || [...off].some(s => !snap!.off.has(s))
      snap = { at: now(), off }
      lastErr = null
      if (changed) opts.onChange?.(off)
      return null
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (msg !== lastErr) opts.onError?.(msg)
      lastErr = msg
      return msg
    }
  }

  return {
    /** true — решено НЕ греть и слепок свежий; иначе false (греем как прежде). */
    isWarmOff(sessionId: string): boolean {
      if (!snap || now() - snap.at > WARM_DECISION_MAX_AGE_MS) return false
      return snap.off.has(sessionId)
    },
    refresh,
    start() {
      if (timer || !opts.config.presenceUrl) return
      void refresh()
      timer = setInterval(() => { void refresh() }, opts.pollMs ?? WARM_DECISION_POLL_MS)
      timer.unref?.()
    },
    stop() { if (timer) { clearInterval(timer); timer = null } },
  }
}
