/**
 * placement-rate — ТЕКУЩАЯ скорость расхода окна организации (доля окна в час).
 *
 * 🔴 ЗАЧЕМ (слово фаундера 09.12.2026, TG 104107: «нужны умные алгоритмы, исходя из логов»).
 * Расчёт посадки (`assessOrg`) давно умеет брать «текущую скорость» вместо средней с начала окна,
 * но поле `recentRates` не заполнял НИКТО: средняя сглаживала разгон новой волны агентов, и
 * организация, которая прямо сейчас горит вдвое быстрее соседки, всё равно выглядела спокойной.
 * Замер 09.12 07:30–08:54Z: у oeliseva окно росло 3.9 п.п. за 10 минут, у berezovskaya 2.0, а
 * расчёт видел только среднюю.
 *
 * КАК СЧИТАЕТСЯ. Окно хранит точки (время, util) по каждой организации и окну. Скорость — наклон
 * от самой старой точки внутри `spanMs` до самой новой. Нужно не меньше двух точек, разнесённых не
 * менее `minSpanMs` (util приходит ступеньками по 0.01, на коротком отрезке наклон — шум).
 * Падение util (сброс окна) ОБРЫВАЕТ ряд: точки до сброса выбрасываются, скорость через сброс
 * не считается — иначе минус на сбросе читался бы как «организация остывает».
 * Чистый класс: время приходит параметром, ни часов, ни I/O.
 */

export interface RateSample { at: number; util: number }

export interface RateOptions {
  /** Горизонт, за который смотрим наклон. */
  spanMs: number
  /** Минимальный разнос первой и последней точки: короче — «не знаю». */
  minSpanMs: number
  /** Сколько точек держать на окно (защита памяти). */
  maxSamples: number
}

export const DEFAULT_RATE_OPTIONS: RateOptions = {
  spanMs: 30 * 60_000,
  minSpanMs: 10 * 60_000,
  maxSamples: 240,
}

const HOUR_MS = 3_600_000

export class WindowRateTracker {
  private readonly series = new Map<string, RateSample[]>()
  constructor(private readonly opts: RateOptions = DEFAULT_RATE_OPTIONS) {}

  private key(orgId: string, window: string): string { return `${orgId}|${window}` }

  /** Записать замер. Повтор того же util в ту же секунду и нечисловое значение отбрасываются. */
  note(orgId: string, window: string, util: number | null | undefined, at: number): void {
    if (typeof util !== 'number' || !Number.isFinite(util)) return
    const k = this.key(orgId, window)
    const s = this.series.get(k) ?? []
    const last = s[s.length - 1]
    if (last && at < last.at) return                 // замер из прошлого — порядок не ломаем
    if (last && util < last.util - 1e-9) s.length = 0 // сброс окна: ряд начинается заново
    if (last && at === last.at && util === last.util) return
    s.push({ at, util })
    if (s.length > this.opts.maxSamples) s.splice(0, s.length - this.opts.maxSamples)
    this.series.set(k, s)
  }

  /** Доля окна в час по последним `spanMs`, либо `null` — данных мало (и это честное «не знаю»). */
  rate(orgId: string, window: string, now: number): number | null {
    const s = this.series.get(this.key(orgId, window))
    if (!s || s.length < 2) return null
    const since = now - this.opts.spanMs
    const inSpan = s.filter(p => p.at >= since)
    if (inSpan.length < 2) return null
    const first = inSpan[0]!, last = inSpan[inSpan.length - 1]!
    const dt = last.at - first.at
    if (dt < this.opts.minSpanMs) return null
    return Math.max(0, (last.util - first.util) / (dt / HOUR_MS))
  }

  /** Все ряды как есть — для записи на диск (перезапуск не должен обнулять «текущую скорость»). */
  export(): Record<string, RateSample[]> {
    const out: Record<string, RateSample[]> = {}
    for (const [k, s] of this.series) out[k] = s.map(p => ({ ...p }))
    return out
  }

  /** Поднять ряды с диска. Точки старше горизонта не нужны: по ним скорость всё равно не считается. */
  restore(saved: Record<string, RateSample[]>, now: number): void {
    for (const [k, pts] of Object.entries(saved)) {
      const keep = pts.filter(p => now - p.at <= this.opts.spanMs).sort((a, b) => a.at - b.at)
      if (keep.length) this.series.set(k, keep.slice(-this.opts.maxSamples))
    }
  }

  /** Скорости по всем окнам организации в форме, которую ждёт `PlacementOrg.recentRates`. */
  ratesFor(orgId: string, windows: string[], now: number): Record<string, number> | null {
    const out: Record<string, number> = {}
    for (const w of windows) {
      const r = this.rate(orgId, w, now)
      if (r !== null) out[w] = r
    }
    return Object.keys(out).length ? out : null
  }
}
