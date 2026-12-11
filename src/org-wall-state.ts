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

/** Показание запаса организации из заголовков ответа (то, что читает сторож запаса). `at` — когда записано. */
export interface ReadingEntry { at: number; snapshot: Record<string, unknown> }
/** Точки ряда скорости расхода окна: ключ `org|окно`. */
export type RateSeries = Record<string, Array<{ at: number; util: number }>>

/** Решения и охлаждения, от которых зависит поведение прокси (задача 18d547e4). Форма простая и плоская. */
export interface DecisionsState {
  humanModes: Record<string, { mode: 'away-until' | 'off'; until: number | null }>
  rotateConsent: string[]
  refreshCooldown: Record<string, { until: number; attempts: number; needsRelogin: boolean }>
  lastRefreshAt: Record<string, number>
  lastQuotaRefusalAt: Record<string, number>
  /** Момент последнего НАСТОЯЩЕГО хода сессии (не прогрева): без него после перезапуска «когда сессия работала» неизвестно. */
  lastRealTurnAt: Record<string, number>
}
export const emptyDecisions = (): DecisionsState => ({ humanModes: {}, rotateConsent: [], refreshCooldown: {}, lastRefreshAt: {}, lastQuotaRefusalAt: {}, lastRealTurnAt: {} })

interface FileShape {
  version: 1; orgs: Record<string, WallEntry>; usage?: Record<string, UsageEntry>
  readings?: Record<string, ReadingEntry>; rates?: RateSeries; decisions?: DecisionsState
}

export class OrgWallState {
  private orgs: Record<string, WallEntry> = {}
  private usage: Record<string, UsageEntry> = {}
  private readings: Record<string, ReadingEntry> = {}
  private rates: RateSeries = {}
  private decisionsState: DecisionsState = emptyDecisions()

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
      // Разделы `readings` и `rates` (задача 18d547e4): старый файл без них читается как есть, мусор в них — пропуск.
      if (raw && typeof raw === 'object' && raw.readings && typeof raw.readings === 'object') {
        for (const [org, r] of Object.entries(raw.readings)) {
          if (!r || typeof r !== 'object' || typeof r.at !== 'number' || !Number.isFinite(r.at)) continue
          if (!r.snapshot || typeof r.snapshot !== 'object') continue
          this.readings[org] = { at: r.at, snapshot: r.snapshot }
        }
      }
      if (raw && typeof raw === 'object' && raw.rates && typeof raw.rates === 'object') {
        for (const [k, pts] of Object.entries(raw.rates)) {
          if (!Array.isArray(pts)) continue
          const clean = pts.filter(p => p && typeof p.at === 'number' && Number.isFinite(p.at) && typeof p.util === 'number' && Number.isFinite(p.util))
          if (clean.length) this.rates[k] = clean.map(p => ({ at: p.at, util: p.util }))
        }
      }
      if (raw && typeof raw === 'object' && raw.decisions && typeof raw.decisions === 'object') {
        const d = raw.decisions as Partial<DecisionsState>
        const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
        const rec = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
        if (rec(d.humanModes)) for (const [k, m] of Object.entries(d.humanModes)) {
          if (m && (m.mode === 'off' || (m.mode === 'away-until' && num(m.until)))) this.decisionsState.humanModes[k] = { mode: m.mode, until: m.mode === 'away-until' ? m.until : null }
        }
        if (Array.isArray(d.rotateConsent)) this.decisionsState.rotateConsent = d.rotateConsent.filter((x): x is string => typeof x === 'string')
        if (rec(d.refreshCooldown)) for (const [k, c] of Object.entries(d.refreshCooldown)) {
          if (c && num(c.until) && num(c.attempts)) this.decisionsState.refreshCooldown[k] = { until: c.until, attempts: c.attempts, needsRelogin: c.needsRelogin === true }
        }
        if (rec(d.lastRefreshAt)) for (const [k, t] of Object.entries(d.lastRefreshAt)) if (num(t)) this.decisionsState.lastRefreshAt[k] = t
        if (rec(d.lastQuotaRefusalAt)) for (const [k, t] of Object.entries(d.lastQuotaRefusalAt)) if (num(t)) this.decisionsState.lastQuotaRefusalAt[k] = t
        if (rec(d.lastRealTurnAt)) for (const [k, t] of Object.entries(d.lastRealTurnAt)) if (num(t)) this.decisionsState.lastRealTurnAt[k] = t
      }
    } catch { /* нет файла или битый — пустое состояние: подсказка, а не источник истины */ }
  }

  /** Решения как они лежат на диске (читает старт). Просроченное отсекает вызывающий: у него часы и смысл. */
  decisions(): DecisionsState { return this.decisionsState }

  /** Записать решения; на диск — только если что-то изменилось. */
  syncDecisions(next: DecisionsState): void {
    if (JSON.stringify(next) === JSON.stringify(this.decisionsState)) return
    this.decisionsState = next
    this.persist()
  }

  /**
   * Записать показания запаса и ряды скорости одним проходом (вызывает минутный тик, а не каждый ход:
   * показание приходит с каждым ответом, и писать диск на каждый ответ значило бы бить по нему сотни раз в минуту).
   * Пишет на диск, только если что-то изменилось.
   */
  syncReadings(readings: Record<string, ReadingEntry>, rates: RateSeries): void {
    const next = JSON.stringify({ readings, rates })
    if (next === JSON.stringify({ readings: this.readings, rates: this.rates })) return
    this.readings = readings
    this.rates = rates
    this.persist()
  }

  /** Показания, которым ещё можно верить в момент `now` (старше `maxAgeMs` — воспоминание, не поднимаем). */
  freshReadings(now: number, maxAgeMs: number): Record<string, ReadingEntry> {
    const out: Record<string, ReadingEntry> = {}
    for (const [org, r] of Object.entries(this.readings)) if (now - r.at <= maxAgeMs) out[org] = r
    return out
  }

  savedRates(): RateSeries { return this.rates }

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

  /**
   * 🔴 СТЕНА «ПОВТОРИТЬ ПОЗЖЕ» СНИМАЕТСЯ СВЕЖИМ ЗАМЕРОМ (11.12.2026, слово фаундера TG 105853: после ручного
   * сброса Fable на elisevruslan новые сессии на неё не садились). 01:59Z поставщик отказал по недельному
   * счётчику ОДНОЙ модели (Fable) и назвал только `retry-after` на ~6 суток; общие окна были ниже 100%, поэтому
   * срок окна записать было нечем и легла стена типа `retry`. Снимается она «первым успешным ходом через
   * организацию», а организацию в стене не выбирают для посадки, — замкнутый круг: сброс человеком её не рвал.
   *
   * Снимаем ТОЛЬКО когда выполнено всё: в стене нет ни одного названного окна (`5h`/`week` — поставщик назвал
   * срок сам, и он верен), а свежий замер самого поставщика показывает КАЖДОЕ окно измеренным и ниже полного.
   * «Не измерено» (нет окон, окно без числа) не равно «свободно» — стену не трогаем.
   * Возвращает true, если стена снята.
   */
  releaseRetryWall(orgId: string, windows: Array<{ name: string; util: number | null }>): boolean {
    const e = this.orgs[orgId]
    if (!e) return false
    const keys = Object.keys(e.resetAt)
    if (keys.length === 0 || keys.some(k => k !== 'retry')) return false
    if (windows.length === 0) return false
    if (windows.some(w => typeof w.util !== 'number' || !Number.isFinite(w.util) || w.util >= 1)) return false
    delete this.orgs[orgId]
    this.persist()
    return true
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
      const body: FileShape = { version: 1, orgs: this.orgs, usage: this.usage, readings: this.readings, rates: this.rates, decisions: this.decisionsState }
      writeFileSync(tmp, JSON.stringify(body))
      renameSync(tmp, this.path)
    } catch { /* запись — наилучшее усилие: путь запроса она ломать не вправе */ }
  }
}
