/**
 * proxy-seen-sessions — файл «сессии, которые прокси ВИДЕЛ на проводе» для сборщика присутствия.
 *
 * 🔴 ЗАЧЕМ (слово фаундера 09.12.2026, TG 104469 и 104496): единый реестр присутствия для ВСЕХ харнессов, прокси
 * берёт живость и флаг «греть» оттуда, параллельных путей не строим. Сегодня реестр не знает 57 из 88 греющихся
 * сессий (замер 09.12), и пока харнесс не начнёт отмечать их сам, нужен переходный путь. Он согласован с
 * packages-lat-context-owner (задача 8ccb25a2): прокси отдаёт файл, сборщик показывает его отдельной проекцией
 * `source=proxy_seen` с `ownerMemberId=null`, `alive=unknown` и в свой реестр НЕ пишет (факт «сессия существует»
 * один — у харнесса, вторая копия разошлась бы).
 *
 * 🔴 ЧЕГО В ФАЙЛЕ НЕТ, И ЭТО ОСОЗНАННО. Ни хозяина, ни признака жизни. Владелец сборщика прямо назвал это «угаданным
 * хозяином»: 09.12 мы втроём (я, владелец dsh, сборщик) согласились, что 57 голых uuid «не dsh», потому что у dsh
 * номера вида session-<uuid>, и ошиблись — по заголовку x-original-user-agent 55 из них deepseek-harness. Форма
 * номера ничего не доказывает. Поэтому здесь только то, что прокси измерил на проводе: номер, клиент до посредника,
 * модель, организация и времена. Кто хозяин и жива ли сессия — скажет харнесс пульсом.
 *
 * Условия владельца сборщика: запись tmp + rename, `schemaVersion`, `generatedAt`, `originalUserAgent`; пустой
 * список пишется пустым массивом (читатель отличает «нет сессий» от «файл устарел»). Чистый модуль: время и данные
 * приходят параметрами.
 */
import { writeFileSync, renameSync, mkdirSync } from 'fs'
import { dirname } from 'path'

export const SEEN_SCHEMA_VERSION = 1

/** Что ProxyClient знает о сессии — вход сборки, без обращений к диску. */
export interface SeenSessionInput {
  sessionId: string
  model: string | null
  orgId: string | null
  firstSeenAt: number | null
  lastRealTurnAt: number | null
  /** Заголовки линии запроса: `x-original-user-agent` — настоящий клиент ДО посредника. */
  headers?: Record<string, string> | null
}

export interface SeenSessionRow {
  sessionId: string
  model: string | null
  /** Первые 8 знаков организации (так её называют везде в этом проекте). */
  org: string | null
  firstSeen: string | null
  lastRealTurnUtc: string | null
  /** Клиент, который прислал запрос ПРОКСИ (у нас это посредник LiteLLM) — различать им нельзя. */
  clientUserAgent: string | null
  /** Настоящий клиент до посредника; `null`, если заголовка нет. */
  originalUserAgent: string | null
}

export interface SeenSessionsFile {
  schemaVersion: number
  generatedAt: string
  source: 'claude-max-proxy'
  sessions: SeenSessionRow[]
}

const iso = (ms: number | null | undefined): string | null =>
  typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null

export function buildSeenSessions(input: SeenSessionInput[], nowMs: number): SeenSessionsFile {
  const seen = new Set<string>()
  const sessions: SeenSessionRow[] = []
  for (const s of input) {
    if (!s.sessionId || seen.has(s.sessionId)) continue
    seen.add(s.sessionId)
    const h = s.headers ?? {}
    sessions.push({
      sessionId: s.sessionId,
      model: s.model ?? null,
      org: s.orgId ? s.orgId.slice(0, 8) : null,
      firstSeen: iso(s.firstSeenAt),
      lastRealTurnUtc: iso(s.lastRealTurnAt),
      clientUserAgent: h['user-agent'] ?? null,
      originalUserAgent: h['x-original-user-agent'] ?? null,
    })
  }
  return { schemaVersion: SEEN_SCHEMA_VERSION, generatedAt: new Date(nowMs).toISOString(), source: 'claude-max-proxy', sessions }
}

/** Атомарная запись. Не бросает: путь запроса ломать не вправе. */
export function writeSeenSessions(path: string, file: SeenSessionsFile): void {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = path + '.tmp'
    writeFileSync(tmp, JSON.stringify(file))
    renameSync(tmp, path)
  } catch { /* наилучшее усилие */ }
}
