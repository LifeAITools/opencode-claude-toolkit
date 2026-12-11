/**
 * Отчёт реестру присутствия: какие линии кэша держит прокси и сколько им лет (10-11.12.2026,
 * слово фаундера, тема 3 · 105586-105588; дверь выкачена владельцем реестра 11.12 07:51Z).
 *
 * Помощник делит номер сессии с родителем и отличается только линией кэша (хэш system+tools) и
 * именем из заголовка. Поэтому ключ строки — пара sessionId+lineage. Слать на общий отчёт
 * машины нельзя: тот держит одну строку на сессию и заменяет строки всей машины.
 *
 * Прокси здесь ТОЛЬКО сообщает факты (возраст, а не час события — не зависим от часов). Решение
 * «греть» принимает реестр и возвращает его в GET /api/presence/sessions (поле lines[].warm).
 * Отчёт ЗАМЕНЯЕТ линии автора целиком, поэтому пустой список тоже уходит: иначе умершие линии
 * висели бы в реестре вечно.
 */
import { readFileSync } from 'node:fs'

export const PROXY_LINES_REPORT_MS = 60_000

export interface ProxyLinesConfig {
  /** Например http://127.0.0.1:3747/api/presence/proxy-lines. Пусто — выключено. */
  url: string | undefined
  secretFile: string | undefined
  idKey: string
  secretKey: string
}

export function proxyLinesConfig(env: NodeJS.ProcessEnv = process.env): ProxyLinesConfig {
  return {
    url: env.PROXY_LINES_URL || undefined,
    secretFile: env.PROXY_LINES_SECRET_FILE || env.SESSION_LIVENESS_SECRET_FILE || env.WARM_DECISION_SECRET_FILE || undefined,
    idKey: env.PROXY_LINES_SECRET_ID_KEY ?? 'SYNQTASK_REPORTER_ID',
    secretKey: env.PROXY_LINES_SECRET_KEY ?? 'SYNQTASK_REPORTER_SECRET',
  }
}

export interface HeldLine { key: string; agentId: string | null; lastReqAt: number; lastKaAt?: number }

export interface LineRow {
  sessionId: string
  lineage: string
  kind: 'main' | 'helper'
  agent_id: string | null
  last_request_age_sec: number
  last_warm_age_sec: number
  cache_ttl_sec: number
}

const ageSec = (nowMs: number, atMs: number): number => Math.max(0, Math.round((nowMs - atMs) / 1000))

/** Чистая функция: линии прокси → строки отчёта. Ход тоже греет кэш, поэтому «возраст прогрева» — по самому свежему из хода и выстрела. */
export function buildLines(lines: HeldLine[], nowMs: number, cacheTtlSec: number): LineRow[] {
  const out: LineRow[] = []
  for (const l of lines) {
    const i = l.key.indexOf(':')
    if (i <= 0 || i === l.key.length - 1) continue
    out.push({
      sessionId: l.key.slice(0, i),
      lineage: l.key.slice(i + 1),
      kind: l.agentId ? 'helper' : 'main',
      agent_id: l.agentId,
      last_request_age_sec: ageSec(nowMs, l.lastReqAt),
      last_warm_age_sec: ageSec(nowMs, Math.max(l.lastReqAt, l.lastKaAt ?? 0)),
      cache_ttl_sec: cacheTtlSec,
    })
  }
  return out
}

function readEnvFile(path: string, idKey: string, secretKey: string): { id: string; secret: string } | null {
  const kv = new Map<string, string>()
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
    if (m) kv.set(m[1]!, m[2]!.trim().replace(/^['"]|['"]$/g, ''))
  }
  const id = kv.get(idKey), secret = kv.get(secretKey)
  return id && secret ? { id, secret } : null
}

export function createProxyLinesReporter(opts: {
  config: ProxyLinesConfig
  listLines: () => HeldLine[]
  cacheTtlSec: number
  now?: () => number
  fetchImpl?: typeof fetch
  readCreds?: (c: ProxyLinesConfig) => { id: string; secret: string } | null
  intervalMs?: number
  onError?: (msg: string) => void
}) {
  const now = opts.now ?? Date.now
  const doFetch = opts.fetchImpl ?? fetch
  const readCreds = opts.readCreds ?? ((c: ProxyLinesConfig) => (c.secretFile ? readEnvFile(c.secretFile, c.idKey, c.secretKey) : null))
  let timer: ReturnType<typeof setInterval> | null = null
  let lastErr: string | null = null

  async function report(): Promise<string | null> {
    const { url } = opts.config
    if (!url) return 'disabled'
    try {
      const creds = readCreds(opts.config)
      if (!creds) throw new Error('нет учётки для отчёта присутствия')
      const lines = buildLines(opts.listLines(), now(), opts.cacheTtlSec)
      const res = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Agent-Id': creds.id, 'X-Agent-Secret': creds.secret },
        body: JSON.stringify({ lines }),
        signal: AbortSignal.timeout(10_000),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      lastErr = null
      return null
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (msg !== lastErr) opts.onError?.(msg)
      lastErr = msg
      return msg
    }
  }

  return {
    report,
    start() {
      if (timer || !opts.config.url) return
      void report()
      timer = setInterval(() => { void report() }, opts.intervalMs ?? PROXY_LINES_REPORT_MS)
      timer.unref?.()
    },
    stop() { if (timer) { clearInterval(timer); timer = null } },
  }
}
