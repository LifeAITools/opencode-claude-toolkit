/**
 * 11.12.2026, слово фаундера (TG 105963): «надо смотреть, насколько действительно его предсказания верны».
 * Журнал прогноза регулятора и итога окна. Раньше прогноз жил только в памяти шага и пропадал: сверить его с тем,
 * чем окно закончилось, было нечем.
 */
import { describe, test, expect } from 'bun:test'
import { mkdtempSync, readFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ForecastLog, summarizeForecasts } from '../src/placement-forecast-log'

const H = 3_600_000
const T0 = Date.parse('2026-12-11T11:00:00Z')
const RESET = T0 + 5 * H
const tmp = () => join(mkdtempSync(join(tmpdir(), '__test_fc_')), 'placement-forecast.jsonl')

describe('ForecastLog: прогноз на конец окна и его итог', () => {
  test('прогноз записывается раз в интервал на организацию, не на каждый шаг', () => {
    const p = tmp(); const log = new ForecastLog(p, { minIntervalMs: 10 * 60_000 })
    log.noteForecast('rel', { nowMs: T0, util: 0.1, forecast: 0.9, resetAt: RESET, braked: true })
    log.noteForecast('rel', { nowMs: T0 + 60_000, util: 0.11, forecast: 0.91, resetAt: RESET, braked: true })   // слишком рано
    log.noteForecast('rel', { nowMs: T0 + 11 * 60_000, util: 0.14, forecast: 0.92, resetAt: RESET, braked: true })
    expect(readFileSync(p, 'utf8').trim().split('\n')).toHaveLength(2)
  })
  test('итог окна: последнее показание окна ДО сброса записывается один раз, с границей окна', () => {
    const p = tmp(); const log = new ForecastLog(p, { minIntervalMs: 0 })
    log.noteForecast('rel', { nowMs: T0, util: 0.1, forecast: 0.9, resetAt: RESET, braked: true })
    log.noteForecast('rel', { nowMs: RESET - 5 * 60_000, util: 0.85, forecast: 0.9, resetAt: RESET, braked: false })
    // новое окно: прежнюю границу сбросило — итог прежнего закрывается последним показанием
    log.noteForecast('rel', { nowMs: RESET + 60_000, util: 0.02, forecast: 0.3, resetAt: RESET + 5 * H, braked: false })
    log.noteForecast('rel', { nowMs: RESET + 120_000, util: 0.03, forecast: 0.3, resetAt: RESET + 5 * H, braked: false })
    const rows = readFileSync(p, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    const outcomes = rows.filter(r => r.kind === 'outcome')
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0].windowResetAt).toBe(RESET)
    expect(outcomes[0].finalUtil).toBe(0.85)
  })
  test('нет границы окна (resetAt нет) — итог не придумывается', () => {
    const p = tmp(); const log = new ForecastLog(p, { minIntervalMs: 0 })
    log.noteForecast('rel', { nowMs: T0, util: 0.1, forecast: 0.9, resetAt: null, braked: false })
    log.noteForecast('rel', { nowMs: T0 + H, util: 0.2, forecast: 0.9, resetAt: null, braked: false })
    expect(readFileSync(p, 'utf8').split('\n').filter(l => l.includes('"outcome"'))).toHaveLength(0)
  })
  test('перезапуск: открытое окно подхватывается из файла, итог не теряется', () => {
    const p = tmp()
    new ForecastLog(p, { minIntervalMs: 0 }).noteForecast('rel', { nowMs: T0, util: 0.7, forecast: 0.9, resetAt: RESET, braked: false })
    const b = new ForecastLog(p, { minIntervalMs: 0 })        // «новый процесс»
    b.noteForecast('rel', { nowMs: RESET + 60_000, util: 0.01, forecast: 0.2, resetAt: RESET + 5 * H, braked: false })
    const rows = readFileSync(p, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    expect(rows.filter(r => r.kind === 'outcome').map(r => r.finalUtil)).toEqual([0.7])
  })
  test('битый файл не роняет службу', () => {
    const p = tmp(); require('fs').writeFileSync(p, '{не json\n')
    expect(() => new ForecastLog(p).noteForecast('x', { nowMs: T0, util: 0, forecast: 0, resetAt: RESET, braked: false })).not.toThrow()
  })
})

describe('summarizeForecasts: прогноз против итога', () => {
  test('ошибка = прогноз за ~час до сброса минус итог; считаем по каждому окну', () => {
    const rows = [
      { kind: 'forecast', org: 'rel', at: RESET - 1 * H, windowResetAt: RESET, forecast: 0.92, util: 0.8, braked: true },
      { kind: 'outcome',  org: 'rel', windowResetAt: RESET, finalUtil: 0.88 },
      { kind: 'forecast', org: 'rel', at: RESET + 4 * H, windowResetAt: RESET + 5 * H, forecast: 0.70, util: 0.5, braked: false },
      { kind: 'outcome',  org: 'rel', windowResetAt: RESET + 5 * H, finalUtil: 0.99 },
    ]
    const s = summarizeForecasts(rows as any, { horizonMs: 1 * H })
    expect(s.windows).toBe(2)
    expect(s.errors.map(e => Math.round(e * 100) / 100)).toEqual([0.04, -0.29])
    expect(s.meanError).toBeCloseTo(-0.125, 3)
    expect(s.hitWall).toBe(0)       // итог < 1 в обоих
  })
  test('окно без прогноза за горизонт — не считается, а не нулевая ошибка', () => {
    const s = summarizeForecasts([{ kind: 'outcome', org: 'rel', windowResetAt: RESET, finalUtil: 0.9 }] as any, { horizonMs: H })
    expect(s.windows).toBe(0)
  })
})
