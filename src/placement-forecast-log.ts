/**
 * Журнал прогноза регулятора и итога пятичасового окна (11.12.2026, слово фаундера TG 105963: «надо смотреть,
 * насколько действительно его предсказания верны»).
 *
 * ЗАЧЕМ. Регулятор тормозит организацию, когда считает, что посаженные дотянут до цели к концу окна. Прогноз жил только
 * в памяти шага: окно кончалось, и сверить «обещал 93%, вышло 81%» было нечем. Без сверки нельзя ни доверять тормозу,
 * ни ослаблять его. Запись двух видов: `forecast` (раз в интервал на организацию) и `outcome` (когда граница окна
 * сменилась: последнее показание старого окна и есть итог).
 *
 * Только наблюдение: ничего не решает и не влияет на выбор. Сбой записи молчит (рельса: прибор не роняет службу).
 * Открытое окно восстанавливается из файла при старте, чтобы перезапуск не терял итог (restart-is-seamless).
 * Файл ограничен: при превышении потолка отбрасывается старая половина.
 */
import { appendFileSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs'

export interface ForecastNote {
  nowMs: number
  util: number
  forecast: number
  /** Граница окна (сброс), к которой относится прогноз; `null` — границы нет, итог не выводим. */
  resetAt: number | null
  braked: boolean
}

export interface ForecastRow {
  kind: 'forecast' | 'outcome'
  org: string
  at?: number
  windowResetAt: number
  util?: number
  forecast?: number
  braked?: boolean
  finalUtil?: number
}

const MAX_BYTES = 4 * 1024 * 1024

export class ForecastLog {
  private lastWritten = new Map<string, number>()
  /** Последнее показание открытого окна на организацию: из него при смене границы получается итог. */
  private open = new Map<string, { windowResetAt: number; util: number }>()

  constructor(private readonly path: string, private readonly opts: { minIntervalMs?: number } = {}) {
    try {
      if (!existsSync(path)) return
      for (const line of readFileSync(path, 'utf8').split('\n')) {
        if (!line.trim()) continue
        let r: ForecastRow
        try { r = JSON.parse(line) } catch { continue }
        if (r?.kind === 'forecast' && typeof r.windowResetAt === 'number' && typeof r.util === 'number') {
          this.open.set(r.org, { windowResetAt: r.windowResetAt, util: r.util })
          if (typeof r.at === 'number') this.lastWritten.set(r.org, r.at)
        } else if (r?.kind === 'outcome') {
          const o = this.open.get(r.org)
          if (o && o.windowResetAt === r.windowResetAt) this.open.delete(r.org)
        }
      }
    } catch { /* битый или нечитаемый файл — начинаем пустыми */ }
  }

  noteForecast(org: string, n: ForecastNote): void {
    try {
      const min = this.opts.minIntervalMs ?? 10 * 60_000
      const prev = this.open.get(org)
      // Граница сменилась — окно закрыто, его итог — последнее показание старого окна. Пишем один раз.
      if (prev && n.resetAt !== null && n.resetAt !== prev.windowResetAt && n.nowMs >= prev.windowResetAt) {
        this.append({ kind: 'outcome', org, windowResetAt: prev.windowResetAt, finalUtil: prev.util })
        this.open.delete(org)
      }
      // Показание открытого окна запоминаем на КАЖДОМ шаге (итог нужен самый поздний), в файл пишем раз в интервал.
      if (n.resetAt !== null) this.open.set(org, { windowResetAt: n.resetAt, util: n.util })
      const last = this.lastWritten.get(org) ?? -Infinity
      if (n.nowMs - last < min) return
      this.lastWritten.set(org, n.nowMs)
      if (n.resetAt === null) {
        this.append({ kind: 'forecast', org, at: n.nowMs, windowResetAt: 0, util: n.util, forecast: n.forecast, braked: n.braked })
        return
      }
      this.append({ kind: 'forecast', org, at: n.nowMs, windowResetAt: n.resetAt, util: n.util, forecast: n.forecast, braked: n.braked })
    } catch { /* прибор не роняет службу */ }
  }

  private append(r: ForecastRow): void {
    try {
      if (existsSync(this.path) && statSync(this.path).size > MAX_BYTES) {
        const lines = readFileSync(this.path, 'utf8').split('\n').filter(Boolean)
        writeFileSync(this.path, lines.slice(Math.floor(lines.length / 2)).join('\n') + '\n')
      }
      appendFileSync(this.path, JSON.stringify(r) + '\n')
    } catch { /* нет места или прав — молчим */ }
  }
}

/** Ошибка прогноза по окнам: прогноз, снятый не раньше чем за `horizonMs` до сброса, минус итог. Окно без такого прогноза не считается. */
export function summarizeForecasts(rows: ForecastRow[], opts: { horizonMs: number }): {
  windows: number; errors: number[]; meanError: number | null; hitWall: number
} {
  const outcomes = rows.filter(r => r.kind === 'outcome' && typeof r.finalUtil === 'number')
  const errors: number[] = []
  let hitWall = 0
  for (const o of outcomes) {
    const cands = rows.filter(r => r.kind === 'forecast' && r.org === o.org && r.windowResetAt === o.windowResetAt
      && typeof r.forecast === 'number' && typeof r.at === 'number' && r.at <= o.windowResetAt - 0 && o.windowResetAt - r.at >= 0)
    // самый поздний прогноз, снятый не позже чем за горизонт до сброса (то есть «за час до конца обещал X»)
    const within = cands.filter(r => o.windowResetAt - (r.at as number) <= opts.horizonMs)
    const pick = within.sort((a, b) => (b.at as number) - (a.at as number))[0]
    if (!pick) continue
    errors.push((pick.forecast as number) - (o.finalUtil as number))
    if ((o.finalUtil as number) >= 1) hitWall++
  }
  const meanError = errors.length ? errors.reduce((s, e) => s + e, 0) / errors.length : null
  return { windows: errors.length, errors, meanError, hitWall }
}
