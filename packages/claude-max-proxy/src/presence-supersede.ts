/**
 * Вытеснена ли сессия новой сессией ТОГО ЖЕ агента — по общему реестру присутствия.
 *
 * Зачем (29.11.2026, слово фаундера): после перезапуска агента прокси продолжал греть старую
 * сессию (c1fd8db0, 913 тыс. токенов; 33 подогрева и ~11 млн токенов чтения за 2 часа), хотя
 * у того же агента в реестре текущая уже e1590540. Процесса (pid) у таких сессий нет, а слепок
 * флота говорит только «эта жива», но не «эту сменила другая». Реестр присутствия — общий для
 * всех оболочек (claude-code, opencode, dsh), он и знает, какая сессия у агента текущая.
 *
 * Ответ: false — сессия ВЫТЕСНЕНА (доказательство, снимать можно); undefined — не знаю.
 * НИКОГДА true: «жива» говорят другие источники. Рельса no-idle-reap-anthropic-sessions:
 * по тишине и по часам не снимаем — только по названному факту «у хозяина текущая другая».
 *
 * Все условия обязаны выполниться разом, любое «не знаю» = греть как раньше:
 *  1. хозяин сессии определён однозначно: проект её записи разговора совпал ровно с ОДНОЙ
 *     записью реестра (два места в проекте — неоднозначно, не трогаем);
 *  2. у этого хозяина текущая — другая сессия, и она жива;
 *  3. запись старой сессии молчит с момента рождения новой (иначе её вернули в работу).
 * Слепок реестра старше `maxSnapshotAgeMs` — не опора. Возврат вытесненной сессии в работу
 * сам снимает вердикт (условие 3), а её сессия в прокси пересоздаётся первым же настоящим ходом.
 */
import { execFile } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const PRESENCE_POLL_MS = 90_000
export const PRESENCE_MAX_SNAPSHOT_AGE_MS = 5 * 60_000

export interface PresenceRecord {
  binding_id?: unknown
  session_id?: unknown
  alive?: unknown
  spawned_at?: unknown
}

interface Current { sessionId: string; alive: boolean; spawnedAtMs: number | null }
interface Snapshot { at: number; byProject: Map<string, Current[]> }

/** `vibe_deepseek-harness_owner_01` → `vibe/deepseek-harness`; иначе null. */
export function projectOfBinding(binding: string): string | null {
  const parts = binding.split('_')
  return parts.length >= 3 && parts[0] && parts[1] ? `${parts[0]}-${parts[1]}` : null
}

export interface TranscriptInfo { projectDir: string; mtimeMs: number }

/** Запись разговора claude-code по номеру сессии: папка проекта и время последней записи. */
export function findTranscript(sessionId: string, root = join(homedir(), '.claude', 'projects')): TranscriptInfo | null {
  try {
    for (const d of readdirSync(root)) {
      try {
        const st = statSync(join(root, d, `${sessionId}.jsonl`))
        return { projectDir: d, mtimeMs: st.mtimeMs }
      } catch { /* не в этой папке */ }
    }
  } catch { /* корня нет */ }
  return null
}

export function createPresenceSupersede(opts: {
  /** Читает `context agent presence --format json`; бросает — слепок не обновляется. */
  readPresence: () => Promise<PresenceRecord[]>
  transcript?: (sessionId: string) => TranscriptInfo | null
  now?: () => number
  pollMs?: number
  onError?: (msg: string) => void
}) {
  const now = opts.now ?? Date.now
  const transcript = opts.transcript ?? ((s: string) => findTranscript(s))
  let snap: Snapshot | null = null
  let timer: ReturnType<typeof setInterval> | null = null
  let lastErr: string | null = null

  async function refresh(): Promise<string | null> {
    try {
      const byProject = new Map<string, Current[]>()
      for (const r of await opts.readPresence()) {
        if (typeof r.binding_id !== 'string' || typeof r.session_id !== 'string' || !r.session_id) continue
        const proj = projectOfBinding(r.binding_id)
        if (!proj) continue
        const sp = typeof r.spawned_at === 'string' ? Date.parse(r.spawned_at) : NaN
        const list = byProject.get(proj) ?? []
        list.push({ sessionId: r.session_id, alive: r.alive === true, spawnedAtMs: Number.isFinite(sp) ? sp : null })
        byProject.set(proj, list)
      }
      snap = { at: now(), byProject }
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
    /** false — вытеснена новой сессией того же агента; undefined — не знаю. */
    isSuperseded(sessionId: string): boolean | undefined {
      if (!snap || now() - snap.at > PRESENCE_MAX_SNAPSHOT_AGE_MS) return undefined
      const tr = transcript(sessionId)
      if (!tr) return undefined
      // Папка записи — это путь проекта с «-» вместо «/»: …-projects-vibe-deepseek-harness.
      let owners: Current[] | undefined
      let hits = 0
      for (const [proj, list] of snap.byProject) {
        if (tr.projectDir.endsWith(`-${proj}`)) { owners = list; hits++ }
      }
      if (hits !== 1 || !owners || owners.length !== 1) return undefined
      const cur = owners[0]
      if (cur.sessionId === sessionId) return undefined
      if (!cur.alive || cur.spawnedAtMs === null) return undefined
      if (tr.mtimeMs >= cur.spawnedAtMs) return undefined // старую вернули в работу
      return false
    },
    refresh,
    start() {
      if (timer) return
      void refresh()
      timer = setInterval(() => { void refresh() }, opts.pollMs ?? PRESENCE_POLL_MS)
      timer.unref?.()
    },
    stop() { if (timer) { clearInterval(timer); timer = null } },
  }
}

/** Боевое чтение реестра: `context agent presence --format json` (локально, ~0.2 с). */
export function contextPresenceReader(bin = process.env.CONTEXT_BIN ?? join(homedir(), '.local', 'bin', 'context')) {
  return (): Promise<PresenceRecord[]> => new Promise((resolve, reject) => {
    execFile(bin, ['agent', 'presence', '--format', 'json'], { timeout: 10_000, maxBuffer: 16 * 1024 * 1024 }, (err, out) => {
      if (err) return reject(err)
      try {
        const doc = JSON.parse(out) as { data?: { agents?: unknown } }
        const agents = doc?.data?.agents
        if (!Array.isArray(agents)) return reject(new Error('presence: нет data.agents'))
        resolve(agents.filter((a): a is PresenceRecord => typeof a === 'object' && a !== null))
      } catch (e) { reject(e instanceof Error ? e : new Error(String(e))) }
    })
  })
}
