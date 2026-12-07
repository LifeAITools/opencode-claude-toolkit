/**
 * stats-emitter — Stage 1 of the quota pipeline (the EMITTER).
 *
 * Subscribes to the proxy event-bus and appends a NARROW, VERSIONED, STABLE
 * stats line to `claude-max-stats.jsonl` for every upstream response that
 * carries rate-limit utilisation. This file is the *only* writer of that
 * stream and the single coupling point to the downstream processor.
 *
 * ─── Why a dedicated stream (not the verbose proxy log) ───────────────
 *
 * logger.ts already writes EVERY bus event to the verbose JSONL log. We do
 * NOT make the processor tail that, because its shape changes whenever proxy
 * logging evolves — and a shape change must never break a running quota
 * processor. Instead this emitter projects only the fields the processor's
 * contract needs, stamped with `v: STATS_SCHEMA_VERSION`. The verbose log can
 * change freely; this contract does not.
 *
 * ─── Contract (one line per qualifying response) ─────────────────────
 *
 *   { v, ts, pid, type:"stream", model,
 *     usage:    { in, out, cacheRead, cacheWrite },
 *     rateLimit:{ status, util5h, util7d, resetAt?, resetAt7d? } }
 *
 *   - pid       : the proxy process pid (single writer).
 *   - type      : always "stream" — the processor filters on this.
 *   - resetAt   : the FIVE-HOUR window's reset, unix-SECONDS, present only when
 *                 upstream gave the hint.
 *   - resetAt7d : the SEVEN-DAY window's own reset, unix-SECONDS. A SEPARATE
 *                 clock, not a copy: measured 2026-08-17, at one and the same
 *                 moment the 5h window reset in 13 minutes and the 7d window in
 *                 142 hours. One number cannot stand for both, and a consumer
 *                 that shows «quota resets at …» must say WHICH window.
 *
 * ─── Failure policy ──────────────────────────────────────────────────
 *
 * A write failure must never propagate into the event bus (which would
 * cascade into request handling). Every append is wrapped: on error we emit a
 * single throttled bus warning and drop the line. The pipeline degrades to
 * "stale quota-status" — which the injector already tolerates — rather than
 * destabilising the proxy.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'fs'
import { homedir } from 'os'
import { dirname, join } from 'path'
import type {
  ProxyEvent,
  RealRequestCompleteEvent,
  KaFireCompleteEvent,
  UsageEventPayload,
} from './event-bus.js'
import { bus, emit } from './event-bus.js'
import { STATS_JSONL, STATS_SCHEMA_VERSION, orgKeyFromOauth } from './quota-paths.js'

const PROXY_PID = process.pid

// Throttle write-failure warnings so a persistent fs problem (e.g. disk full)
// can't itself firehose the log. One warning per WRITE_WARN_THROTTLE_MS.
const WRITE_WARN_THROTTLE_MS = 30_000
let lastWriteWarnAt = 0

interface StatsLineUsage {
  in: number
  out: number
  cacheRead: number
  cacheWrite: number
  /** Сколько раз модель сама ходила в интернет за этот ход.
   *
   *  🔴 ПОЛЕ ПОЯВЛЯЕТСЯ, ТОЛЬКО ЕСЛИ ПОИСК БЫЛ. Отсутствие — это отсутствие, а
   *  не измеренный ноль: ход без поиска и ход, про который мы не знаем, должны
   *  различаться, иначе потребитель прочитает нашу неосведомлённость как
   *  доказательство. Заведено 05.09.2026, когда владелец чат-сервиса спросил,
   *  во что обойдётся открыть поиск людям, и ответить оказалось нечем. */
  webSearch?: number
  webFetch?: number
}

interface StatsLine {
  v: number
  ts: string
  pid: number
  type: 'stream' | 'keepalive'
  model: string
  /** Proxy session id of the request — lets quota consumers attribute a
   *  CLAUDE SESSION to its org (multi-org hosts). */
  ses?: string
  /** Stable per-ORGANIZATION key (additive, multi-org hosts). Today derived
   *  from the credentials this proxy instance serves — when several proxy
   *  instances with different org tokens share one stats.jsonl, each stamps
   *  its own org and the processor attributes quota to the right one.
   *  FUTURE multi-token-in-one-proxy: the org of the token ACTUALLY used per
   *  request must ride on RealRequestCompleteEvent and be used here instead. */
  org?: string
  usage: StatsLineUsage
  rateLimit: {
    status: string | null
    util5h: number | null
    util7d: number | null
    resetAt?: number   // 5h window, unix-seconds; omitted when unknown
    resetAt7d?: number // 7d window, unix-seconds; a different clock, see header
  }
}

// ─── Org identity of the credentials THIS proxy serves ────────────────
// The credentials file has no organization uuid, so the stable basis is the
// refreshToken (outlives access-token rotation; rotations are migrated by the
// processor's creds watcher). Cached by file mtime, re-stat'ed ≤ once / 5s.
const CREDS_PATH = join(homedir(), '.claude', '.credentials.json')
let orgCache = { key: null as string | null, mtimeMs: 0, checkedAt: 0 }

function currentOrgKey(): string | null {
  const now = Date.now()
  if (now - orgCache.checkedAt < 5_000) return orgCache.key
  orgCache.checkedAt = now
  try {
    const st = statSync(CREDS_PATH)
    if (st.mtimeMs === orgCache.mtimeMs) return orgCache.key
    const oauth = JSON.parse(readFileSync(CREDS_PATH, 'utf8'))?.claudeAiOauth
    orgCache = { key: orgKeyFromOauth(oauth), mtimeMs: st.mtimeMs, checkedAt: now }
  } catch {
    orgCache = { key: null, mtimeMs: 0, checkedAt: now }
  }
  return orgCache.key
}

function projectUsage(u: UsageEventPayload | undefined): StatsLineUsage {
  return {
    in: u?.inputTokens ?? 0,
    out: u?.outputTokens ?? 0,
    cacheRead: u?.cacheReadInputTokens ?? 0,
    cacheWrite: u?.cacheCreationInputTokens ?? 0,
    ...(typeof u?.webSearchRequests === 'number' ? { webSearch: u.webSearchRequests } : {}),
    ...(typeof u?.webFetchRequests === 'number' ? { webFetch: u.webFetchRequests } : {}),
  }
}

/**
 * 🔴 РОТАЦИЯ ПО РАЗМЕРУ (слово фаундера 07.12.2026: «прокси за собой должен чистить»). Файл был
 * единственным потоком прокси без предела: 525 МБ за неделю, растёт без границы. Остальные
 * потоки (логи, журнал) ротирует logger.ts; здесь свой писатель, и правило то же: активный →
 * .1 → … → .<keep>, самая старая удаляется. Читатель `quota-watcher.ts` уже умеет ротацию
 * (файл короче смещения — читает с нуля), так что сторож квоты не слепнет. Переименование
 * атомарно; если рядом пишет другой процесс, он дописывает в уже новый файл. Потолок
 * ~(keep+1)×maxMb: по умолчанию 200 МБ × 5 ≈ 1,2 ГБ. STATS_MAX_MB=0 — не ротировать.
 */
const STATS_MAX_BYTES = (() => {
  const mb = Number(process.env.CLAUDE_MAX_STATS_MAX_MB ?? '200')
  return Number.isFinite(mb) && mb > 0 ? mb * 1024 * 1024 : 0
})()
const STATS_KEEP = (() => {
  const k = Number(process.env.CLAUDE_MAX_STATS_KEEP ?? '4')
  return Number.isFinite(k) && k >= 1 ? Math.floor(k) : 4
})()
let statsBytes = -1   // -1 = ещё не измерено; измеряем один раз и дальше считаем в памяти

export function rotateStatsIfNeeded(path: string, incomingBytes: number, maxBytes = STATS_MAX_BYTES, keep = STATS_KEEP): boolean {
  if (maxBytes <= 0) return false
  if (statsBytes < 0) { try { statsBytes = statSync(path).size } catch { statsBytes = 0 } }
  // Никогда не ротируем пустой файл: одна строка больше порога всё равно должна лечь.
  if (statsBytes <= 0 || statsBytes + incomingBytes <= maxBytes) { statsBytes += incomingBytes; return false }
  try {
    try { unlinkSync(`${path}.${keep}`) } catch { /* самой старой может не быть */ }
    for (let i = keep - 1; i >= 1; i--) {
      if (existsSync(`${path}.${i}`)) renameSync(`${path}.${i}`, `${path}.${i + 1}`)
    }
    renameSync(path, `${path}.1`)
    statsBytes = incomingBytes
    return true
  } catch {
    // Ротация не смеет ломать запись строки: при сбое просто продолжаем писать в тот же файл.
    statsBytes += incomingBytes
    return false
  }
}

/** Тест-шов: сбросить счётчик, чтобы он перемерил файл. */
export function _resetStatsRotation(): void { statsBytes = -1 }

function appendStatsLine(line: StatsLine): void {
  try {
    const text = JSON.stringify(line) + '\n'
    rotateStatsIfNeeded(STATS_JSONL, Buffer.byteLength(text))
    appendFileSync(STATS_JSONL, text)
  } catch (e: any) {
    const now = Date.now()
    if (now - lastWriteWarnAt >= WRITE_WARN_THROTTLE_MS) {
      lastWriteWarnAt = now
      // Best-effort warning; if the bus itself throws we still don't crash.
      try {
        emit({
          level: 'error',
          kind: 'ERROR',
          msg: `stats-emitter: append to ${STATS_JSONL} failed: ${e?.message ?? String(e)}`,
        })
      } catch {}
    }
  }
}

function ensureDir(path: string): void {
  try { mkdirSync(dirname(path), { recursive: true }) } catch {}
}

/**
 * Строка статистики из события ответа (обычный ход или прогрев) — чистая функция, чтобы
 * испытания не писали в настоящий файл машины. `null` — квоты нет ни по одному окну.
 */
export function buildStatsLine(e: ProxyEvent): StatsLine | null {
  const ev = e as RealRequestCompleteEvent | KaFireCompleteEvent
  // 🔴 ПРОГРЕВ НЕ ДОЕЗЖАЛ СЮДА НИ РАЗУ (research/quota-billable-actions-2026-11.md: 0 из 6 739).
  // Событие прогрева несёт в `rateLimit` СЫРОЙ снимок SDK — `utilization5h/7d`, — а читалось
  // `util5h/7d`; оба null → строка молча отбрасывалась. А прогрев ПЛАТНЫЙ (тот же отчёт: по цене
  // чтения кэша), так что всякая модель квоты на этом файле недосчитывала расход. Читаем оба имени.
  const rl = (ev.rateLimit ?? {}) as Record<string, unknown>
  const pick = (...keys: string[]) => {
    for (const k of keys) { const v = rl[k]; if (typeof v === 'number' && Number.isFinite(v)) return v }
    return null
  }
  const util5h = pick('util5h', 'utilization5h') ?? (typeof (ev as any).util5h === 'number' ? (ev as any).util5h : null)
  const util7d = pick('util7d', 'utilization7d') ?? (typeof (ev as any).util7d === 'number' ? (ev as any).util7d : null)
  const isKa = (e as any).kind === 'KA_FIRE_COMPLETE'
  // The processor skips lines with no util on both axes — don't bother writing them.
  if (util5h === null && util7d === null) return null

  // Org precedence: the EVENT's per-request org (multi-org proxy — the org
  // whose token actually served this request) wins; the credentials-file
  // fallback covers pre-multi-org SDK builds / unpinned sessions.
  const org = ev.org ?? currentOrgKey()
  const line: StatsLine = {
    v: STATS_SCHEMA_VERSION,
    ts: ev.ts,
    pid: PROXY_PID,
    // Прогрев — свой тип: потребители, которым нужны ходы (quota-watcher, разбор сессий),
    // фильтруют `stream`; модель квоты обязана видеть и `keepalive`.
    type: isKa ? 'keepalive' : 'stream',
    model: ev.model ?? '?',
    ...(org ? { org } : {}),
    ...(ev.sessionId ? { ses: ev.sessionId } : {}),
    usage: projectUsage(ev.usage),
    rateLimit: {
      status: (ev.rateLimit as any)?.status ?? null,
      util5h,
      util7d,
      // 🔴 ВРЕМЯ СБРОСА ТЕРЯЛОСЬ ИМЕННО ЗДЕСЬ, И ЭТОТ ЖЕ ФАЙЛ ОБЕЩАЛ ЕГО ДВАЖДЫ.
      //
      // Тип строки выше объявляет `resetAt?`, шапка модуля описывает его словами («present only
      // when upstream gave a reset hint»), потребитель (quota-watcher) ждёт его в той же форме —
      // а сборка события клала три поля из четырёх. Заголовок при этом приходит на КАЖДОМ ответе
      // (замерено 2026-08-17: `anthropic-ratelimit-unified-reset: 1787016000` вместе с
      // `unified-5h-reset` того же значения, 12054 раза в собственном логе заголовков), и SDK
      // читал его верно.
      //
      // Цена молчания видна была всем: `resetAt: null` во всех аккаунтах и предупреждение прокси
      // «Reset in nullmin. STOP NEW WORK» — механизм пытался назвать время и печатал пустоту.
      // Фаундер спросил прямо: «показывает ли 5h квота, во сколько она будет сброшена».
      ...((ev.rateLimit as any)?.resetAt != null ? { resetAt: (ev.rateLimit as any).resetAt } : {}),
      // И ВТОРОЕ ОКНО — ровно тем же способом. Вчерашняя починка довезла пятичасовое и оставила
      // недельное лежать в SDK: `resetAt7d` читается в proxy-client.ts:2801 из собственного
      // заголовка `anthropic-ratelimit-unified-7d-reset`, но во всём claude-max-proxy/src/ не
      // встречался ни разу. Потребитель (реестр присутствия, подвал сообщений фаундера) ждёт оба.
      ...((ev.rateLimit as any)?.resetAt7d != null ? { resetAt7d: (ev.rateLimit as any).resetAt7d } : {}),
    },
  }
  return line
}

/**
 * Start the stats emitter. Returns an unsubscribe fn (for hot-stop / tests).
 * Mirrors startLogger(cfg)'s lifecycle so server.ts wires it the same way.
 */
export function startStatsEmitter(): () => void {
  ensureDir(STATS_JSONL)

  const unsub = bus.onEvent((e: ProxyEvent) => {
    // Only responses carrying rate-limit utilisation feed the quota processor.
    if (e.kind !== 'REAL_REQUEST_COMPLETE' && e.kind !== 'KA_FIRE_COMPLETE') return

    const line = buildStatsLine(e)
    if (!line) return
    appendStatsLine(line)
  })

  emit({
    level: 'info',
    kind: 'INFO',
    msg: `stats-emitter armed → ${STATS_JSONL} (schema v${STATS_SCHEMA_VERSION}, pid ${PROXY_PID})`,
  })

  return unsub
}
