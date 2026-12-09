/**
 * org-wall-state — стена организации (поставщик ОТКАЗАЛ), которая переживает перезапуск прокси.
 *
 * 🔴 ЗАЧЕМ (слово фаундера 09.12.2026, TG 104418, задача 18d547e4): «все внутренние состояния и решения
 * персистентны; перезагрузка бесшовная». Повод: отказ relishev (неделя 100% до 10.12 20:00Z) жил только в
 * памяти ProxyClient (`orgUsage.exhausted`) и пропал на выкате 1.3.74. С диска поднялся файл квоты со
 * старым «0.58» от 5 декабря. За сутки прокси перезапускали шесть раз.
 *
 * ЧТО ХРАНИТСЯ: на организацию — момент СБРОСА каждого окна, в которое упёрлись (поставщик сам называет его
 * в заголовках ответа и в retry-after). Организация в стене, пока не наступил ближайший названный сброс
 * из тех, что остановили ходы. Срок не назван — стена НЕ придумывается: «не знаю» не равно «навсегда» и
 * не равно «нет стены» (рельса number-carries-subject-and-age).
 *
 * ПОЧЕМУ ОТДЕЛЬНЫЙ ФАЙЛ, а не org-vault.json: тот хранит токены (0600), и класть в него состояние решений
 * значило бы смешать учётные данные с оперативным состоянием. Приём тот же, что у хранилища: запись
 * tmp + rename, падение чтения — пустое состояние, а не падение службы. Чистый класс: время приходит
 * параметром, ни часов, ни глобального состояния.
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'fs'
import { dirname } from 'path'

export interface WallEntry {
  /** Момент сброса каждого окна, в которое упёрлись (эпоха, мс). Ключ — имя окна ('5h' | 'week'). */
  resetAt: Record<string, number>
  /** Когда мы это узнали — для разбора, не для решения. */
  notedAt: number
}

/** Что поставщик попросил про справочный опрос квоты (`/api/oauth/usage`): лимит частоты у него общий на машину. */
export interface UsageEntry {
  /** До какого момента НЕ звонить (retry-after поставщика), эпоха мс. */
  pauseUntil?: number
  /** Когда звонили в последний раз — чтобы рестарт не сбрасывал частоту и не звал сразу заново. */
  lastCallAt?: number
}

interface FileShape { version: 1; orgs: Record<string, WallEntry>; usage?: Record<string, UsageEntry> }

export class OrgWallState {
  private orgs: Record<string, WallEntry> = {}
  private usage: Record<string, UsageEntry> = {}

  constructor(private readonly path: string) {
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<FileShape>
      if (raw && typeof raw === 'object' && raw.orgs && typeof raw.orgs === 'object') {
        for (const [org, e] of Object.entries(raw.orgs)) {
          if (!e || typeof e !== 'object' || typeof e.resetAt !== 'object' || e.resetAt === null) continue
          const reset: Record<string, number> = {}
          for (const [w, t] of Object.entries(e.resetAt)) if (typeof t === 'number' && Number.isFinite(t)) reset[w] = t
          this.orgs[org] = { resetAt: reset, notedAt: typeof e.notedAt === 'number' ? e.notedAt : 0 }
        }
      }
      // Старый файл без раздела `usage` читается как есть (новый код читает старый формат, не отбрасывает).
      if (raw && typeof raw === 'object' && raw.usage && typeof raw.usage === 'object') {
        for (const [org, u] of Object.entries(raw.usage)) {
          if (!u || typeof u !== 'object') continue
          const e: UsageEntry = {}
          if (typeof u.pauseUntil === 'number' && Number.isFinite(u.pauseUntil)) e.pauseUntil = u.pauseUntil
          if (typeof u.lastCallAt === 'number' && Number.isFinite(u.lastCallAt)) e.lastCallAt = u.lastCallAt
          this.usage[org] = e
        }
      }
    } catch { /* нет файла или битый — пустое состояние: подсказка, а не источник истины */ }
  }

  /** Поставщик попросил не звонить до `until` (retry-after у справочного опроса). */
  noteUsagePause(orgId: string, until: number, _now: number): void {
    if (!Number.isFinite(until)) return
    this.usage[orgId] = { ...this.usage[orgId], pauseUntil: until }
    this.persist()
  }

  /** До какого момента не звонить, либо `null`, если запрета нет или он прошёл. */
  usagePauseUntil(orgId: string, now: number): number | null {
    const t = this.usage[orgId]?.pauseUntil
    return typeof t === 'number' && t > now ? t : null
  }

  /** Отметить звонок (эпоха мс). */
  noteUsageCall(orgId: string, at: number): void {
    if (!Number.isFinite(at)) return
    this.usage[orgId] = { ...this.usage[orgId], lastCallAt: at }
    this.persist()
  }

  lastUsageCall(orgId: string): number | null {
    const t = this.usage[orgId]?.lastCallAt
    return typeof t === 'number' ? t : null
  }

  /** Записать стену. Пустой набор сроков — ничего не придумываем, но запись об ограничении остаётся. */
  noteWall(orgId: string, resetAt: Record<string, number>, now: number): void {
    const clean: Record<string, number> = {}
    for (const [w, t] of Object.entries(resetAt)) if (Number.isFinite(t)) clean[w] = t
    this.orgs[orgId] = { resetAt: clean, notedAt: now }
    this.persist()
  }

  /** Когда кончится стена (позднейший названный сброс), либо `null`, если срок не назван или он прошёл. */
  wallUntil(orgId: string, now: number): number | null {
    const e = this.orgs[orgId]
    if (!e) return null
    const future = Object.values(e.resetAt).filter(t => t > now)
    return future.length ? Math.max(...future) : null
  }

  isWalled(orgId: string, now: number): boolean {
    return this.wallUntil(orgId, now) !== null
  }

  /** Снять организацию (первый успешный ход: поставщик снова принимает). */
  clear(orgId: string): void {
    if (!(orgId in this.orgs)) return
    delete this.orgs[orgId]
    this.persist()
  }

  /** Выбросить записи, у которых все сроки прошли: файл не растёт. */
  prune(now: number): void {
    let changed = false
    for (const [org, e] of Object.entries(this.orgs)) {
      const times = Object.values(e.resetAt)
      if (times.length > 0 && times.every(t => t <= now)) { delete this.orgs[org]; changed = true }
    }
    for (const u of Object.values(this.usage)) {
      if (typeof u.pauseUntil === 'number' && u.pauseUntil <= now) { delete u.pauseUntil; changed = true }
    }
    if (changed) this.persist()
  }

  private persist(): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      const tmp = this.path + '.tmp'
      const body: FileShape = { version: 1, orgs: this.orgs, usage: this.usage }
      writeFileSync(tmp, JSON.stringify(body))
      renameSync(tmp, this.path)
    } catch { /* запись — наилучшее усилие: путь запроса она ломать не вправе */ }
  }
}
