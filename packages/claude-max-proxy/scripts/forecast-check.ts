#!/usr/bin/env bun
/**
 * Сверка прогноза регулятора с итогом пятичасового окна (11.12.2026, слово фаундера TG 105963).
 * Читает ~/.claude-local/placement-forecast.jsonl, только чтение. Для каждого закрытого окна берёт самый поздний
 * прогноз, снятый не раньше чем за --horizon-min (по умолчанию 60) до сброса, и сравнивает с итогом.
 * Ошибка > 0 — регулятор ПЕРЕоценивал (тормозил зря); < 0 — НЕДОоценивал (риск упора). hitWall — окон, закончившихся у стены.
 *   bun packages/claude-max-proxy/scripts/forecast-check.ts [--org b3219c9b] [--horizon-min 60]
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { summarizeForecasts, type ForecastRow } from '../../../src/placement-forecast-log.ts'

const arg = (n: string, d: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1]! : d }
const org = arg('org', ''); const horizonMin = Number(arg('horizon-min', '60'))
const path = join(homedir(), '.claude-local', 'placement-forecast.jsonl')
let rows: ForecastRow[] = []
try { rows = readFileSync(path, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) } catch { console.log(`нет данных: ${path}`); process.exit(0) }
if (org) rows = rows.filter(r => r.org.startsWith(org))
const orgs = [...new Set(rows.map(r => r.org))]
for (const o of orgs) {
  const s = summarizeForecasts(rows.filter(r => r.org === o), { horizonMs: horizonMin * 60_000 })
  const f = (x: number) => (x * 100).toFixed(1) + ' п.п.'
  console.log(`${o.slice(0, 8)}: окон со сверкой ${s.windows}, у стены закончилось ${s.hitWall}, средняя ошибка ${s.meanError === null ? 'нет данных' : f(s.meanError)}`
    + (s.errors.length ? ` · по окнам: ${s.errors.map(f).join(', ')}` : ''))
}
