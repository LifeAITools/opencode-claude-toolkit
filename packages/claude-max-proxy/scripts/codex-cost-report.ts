#!/usr/bin/env bun
/**
 * Cost report — what each model spends of a subscription meter, from REAL traffic only, any provider.
 * Read-only: sends nothing to a provider.
 *
 *   bun scripts/codex-cost-report.ts                       # codex week meter + anthropic 5h and week meters
 *   bun scripts/codex-cost-report.ts --provider codex
 *   bun scripts/codex-cost-report.ts --provider anthropic --window 5h --hours 48
 *
 * (File keeps its first name; the logic lives in src/usage-normalize.ts and covers every provider.)
 * Output is in the common unit: percent of the window per million BILLABLE input tokens
 * (fresh + cache write). Cache reads are shown beside, never mixed into the price.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { readCodexUsage } from '../src/codex-usage-ledger'
import { cutSpans, fitTwoModels, fromAnthropicStats, fromCodexLedger, markBirths, priceSpans, type UnifiedTurn } from '../src/usage-normalize'

const arg = (n: string, d: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : d }
const LOCAL = join(homedir(), '.claude-local')
const hours = Number(arg('hours', '72'))
const only = arg('provider', 'all')
const cutoff = new Date(Date.now() - hours * 3_600_000).toISOString()

const turns: UnifiedTurn[] = []

if (only === 'all' || only === 'codex') {
  const dir = join(LOCAL, 'codex-usage')
  let account = 'codex'
  try { account = JSON.parse(readFileSync(join(LOCAL, 'codex-quota.json'), 'utf8')).account?.email ?? 'codex' } catch { /* unknown account stays "codex" */ }
  if (existsSync(dir)) for (const f of readdirSync(dir).filter(f => /^codex-usage-.*\.jsonl$/.test(f)).sort())
    for (const r of readCodexUsage(join(dir, f))) { const t = fromCodexLedger(r, account); if (t && t.at >= cutoff) turns.push(t) }
}
if (only === 'all' || only === 'anthropic') {
  for (const f of ['claude-max-stats.jsonl.1', 'claude-max-stats.jsonl']) {
    const p = join(LOCAL, f)
    if (!existsSync(p)) continue
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      if (!line) continue
      try { const t = fromAnthropicStats(JSON.parse(line)); if (t && t.at >= cutoff) turns.push(t) } catch { /* torn line */ }
    }
  }
}
turns.sort((a, b) => a.at.localeCompare(b.at))
markBirths(turns)

const windows = arg('window', 'all') === 'all' ? ['week', '5h'] : [arg('window', 'week')]
console.log(`turns ${turns.length} in the last ${hours} h   (unit: % of window per 1M billable input = fresh + cache write)\n`)
const fmt = (n: number | null) => (n === null ? '    n/a' : n.toFixed(3).padStart(7))
for (const w of windows) {
  const spans = cutSpans(turns, w)
  if (!spans.length) continue
  const rows = priceSpans(spans).sort((a, b) => a.group.localeCompare(b.group) || a.model.localeCompare(b.model))
  console.log(`── window ${w}: ${spans.length} meter steps`)
  console.log('provider|account|window'.padEnd(52) + 'model'.padEnd(22) + '%/1M bill'.padStart(10) + '  read/bill  clean mixed birth-heavy')
  for (const r of rows) {
    console.log(r.group.padEnd(52) + r.model.padEnd(22) + fmt(r.pctPerMillionBillable).padStart(10) +
      (r.cacheReadPerBillable === null ? '        n/a' : r.cacheReadPerBillable.toFixed(0).padStart(10)) +
      String(r.cleanSpans).padStart(7) + String(r.mixedSpans).padStart(6) + String(r.birthHeavySpans).padStart(12))
  }
  // Mixed spans: price the two busiest models together when neither worked alone often enough.
  for (const g of new Set(spans.map(x => x.group))) {
    const fr = fitTwoModels(spans.filter(x => x.group === g))
    if (fr.rows.length === 2 && fr.ratioToFirst !== null) {
      console.log(`   mixed-span fit [${g}]: ${fr.rows.map(r => `${r.model} ${r.pctPerMillionBillable.toFixed(3)}%/1M`).join('  vs  ')}  → ${fr.rows[1]!.model} costs ${fr.ratioToFirst.toFixed(2)}× ${fr.rows[0]!.model} (10–90% band ${fr.ratioP10?.toFixed(2)}–${fr.ratioP90?.toFixed(2)}, ${fr.spans} steps)`)
    }
  }
  console.log()
}
console.log('n/a = no clean meter step yet for that model (it never worked alone, or only in birth-heavy spans). Not zero.')
