#!/usr/bin/env bun
/**
 * Codex cost report — what each model spends of the weekly subscription meter, from real traffic only.
 * Read-only: it sends nothing to the provider. Usage: bun scripts/codex-cost-report.ts [path-to-week-ledger]
 * Default: the newest ledger under ~/.claude-local/codex-usage/.
 */
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { attributeWeekSteps, priceModels, readCodexUsage } from '../src/codex-usage-ledger'

const dir = join(homedir(), '.claude-local', 'codex-usage')
const arg = process.argv[2]
const path = arg ?? (() => {
  const files = readdirSync(dir).filter(f => /^codex-usage-.*\.jsonl$/.test(f)).sort()
  if (!files.length) { console.error(`no ledger in ${dir} yet`); process.exit(1) }
  return join(dir, files[files.length - 1]!)
})()

const rows = readCodexUsage(path)
const spans = attributeWeekSteps(rows)
const prices = priceModels(spans)
const perModel: Record<string, { calls: number; fresh: number; cached: number; out: number }> = {}
for (const r of rows) {
  const m = (perModel[r.model] ??= { calls: 0, fresh: 0, cached: 0, out: 0 })
  m.calls++; m.fresh += r.freshIn; m.cached += r.cachedIn; m.out += r.out
}
console.log(`ledger ${path}\nturns ${rows.length}, meter spans ${spans.length}`)
const pure = spans.filter(s => s.dominantShare >= 0.85).length
console.log(`clean spans (one model ≥85% of fresh input): ${pure} of ${spans.length}\n`)
console.log('model            turns   fresh-in M   cached M   out M   %week per M fresh   clean spans')
for (const [model, m] of Object.entries(perModel)) {
  const p = prices.find(x => x.model === model)
  const f = (n: number | null | undefined) => (n == null ? '   n/a' : n.toFixed(3).padStart(6))
  console.log(`${model.padEnd(16)} ${String(m.calls).padStart(5)}   ${(m.fresh / 1e6).toFixed(2).padStart(9)}   ${(m.cached / 1e6).toFixed(1).padStart(8)}   ${(m.out / 1e6).toFixed(3).padStart(5)}   ${f(p?.pctPerMillionFresh).padStart(17)}   ${String(p?.spans ?? 0).padStart(11)}`)
}
if (prices.length < 2) console.log('\nOnly one model has clean spans so far — no honest Sol-vs-Astra comparison yet.')

console.log('\nNote: output tokens are NOT priced on their own — they move together with fresh input and cache reads, so the meter cannot separate them. Price = fresh input only, as a working yardstick.')
