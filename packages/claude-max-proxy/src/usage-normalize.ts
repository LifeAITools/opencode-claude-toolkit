/**
 * Usage normalisation — one common shape for what a turn spent, whatever the provider reports,
 * and one way of pricing it against the subscription meter.
 *
 * WHY. Providers count differently: Anthropic reports FRESH input apart from cache reads and cache writes;
 * OpenAI reports TOTAL input with the cached part inside it, and cache writes are free (the prefix is simply
 * billed as fresh input on the first turn). Comparing raw numbers across providers is comparing different things.
 * Every adapter below converts a source line to `UnifiedTurn`; nothing past this file knows a provider's dialect.
 *
 * UNITS (the common denominator):
 *   billableIn = fresh + cacheWrite   — input the provider had to process or store (what moves a subscription meter)
 *   cacheRead                         — input served from cache (reported beside, priced separately; on Anthropic
 *                                       it is ~90× weaker per token than a write — measured 30.09.2026)
 *   out                               — output
 *
 * METER GROUPS. A meter belongs to ONE account and ONE window, so turns are grouped by `provider|account|window`
 * and spans are cut inside a group only — two accounts moving at the same moment never mix.
 *
 * BIRTH TURNS. A session's first turn writes the whole prefix, so it moves the meter far more than a steady turn.
 * A turn is `birth` when it is the first one the data holds for its session. A span in which birth turns carry
 * more than `maxBirthShare` of billable input is reported but NOT used to price steady work.
 */

export type Provider = 'anthropic' | 'codex'

export interface UnifiedTurn {
  at: string
  provider: Provider
  /** Whose meter this is: an Anthropic organisation id, a ChatGPT account email. */
  account: string
  model: string
  session: string | null
  fresh: number
  cacheRead: number
  cacheWrite: number
  out: number
  /** Meter windows read right after this turn: name → percent 0..100 (whole numbers). */
  meters: Record<string, number>
  /** Set by `markBirths`. */
  birth?: boolean
}

export const billableIn = (t: Pick<UnifiedTurn, 'fresh' | 'cacheWrite'>): number => t.fresh + t.cacheWrite

// ─── Adapters ──────────────────────────────────────────────────────────────────────────────────────

/** Anthropic: `claude-max-stats.jsonl` line. `in` is already fresh-only; the meter is a 0..1 fraction. */
export function fromAnthropicStats(line: any): UnifiedTurn | null {
  if (!line || line.type !== 'stream' || !line.usage || !line.org) return null
  const meters: Record<string, number> = {}
  const rl = line.rateLimit
  if (rl && typeof rl.util5h === 'number') meters['5h'] = Math.round(rl.util5h * 100)
  if (rl && typeof rl.util7d === 'number') meters['week'] = Math.round(rl.util7d * 100)
  return {
    at: line.ts, provider: 'anthropic', account: String(line.org), model: String(line.model), session: line.ses ?? null,
    fresh: line.usage.in ?? 0, cacheRead: line.usage.cacheRead ?? 0, cacheWrite: line.usage.cacheWrite ?? 0, out: line.usage.out ?? 0,
    meters,
  }
}

/** Codex (OpenAI): our ledger row. Its input is TOTAL with the cache inside; `freshIn` was already split off at write time. */
export function fromCodexLedger(row: any, account: string): UnifiedTurn | null {
  if (!row || !row.at || !row.model) return null
  const meters: Record<string, number> = {}
  if (typeof row.weekPct === 'number') meters['week'] = row.weekPct
  return {
    at: row.at, provider: 'codex', account, model: row.model, session: row.sessionId ?? null,
    fresh: row.freshIn ?? 0, cacheRead: row.cachedIn ?? 0, cacheWrite: 0, out: row.out ?? 0, meters,
  }
}

/** Marks the first turn of every session found in the data. Input must be time-ordered. */
export function markBirths(turns: UnifiedTurn[]): UnifiedTurn[] {
  const seen = new Set<string>()
  for (const t of turns) {
    const key = `${t.provider}|${t.session ?? ''}`
    if (t.session && !seen.has(key)) { t.birth = true; seen.add(key) } else t.birth = false
  }
  return turns
}

// ─── Meter spans ───────────────────────────────────────────────────────────────────────────────────

export interface Span {
  group: string
  fromPct: number
  toPct: number
  movedPct: number
  perModel: Record<string, { calls: number; billableIn: number; cacheRead: number; out: number }>
  dominantModel: string
  dominantShare: number
  birthShare: number
}

export const groupKey = (t: UnifiedTurn, window: string): string => `${t.provider}|${t.account}|${window}`

/**
 * Cuts turns into spans between meter steps, per (provider, account, window). Only the first time each level is
 * reached counts as a step: neighbouring turns can carry the older reading a moment late, and a lower reading
 * after a higher one is that flicker, not a decrease. A reading that DROPS by more than 3 points is a window reset —
 * the group restarts there instead of producing a negative span.
 */
export function cutSpans(turns: UnifiedTurn[], window: string): Span[] {
  const by = new Map<string, UnifiedTurn[]>()
  for (const t of turns) {
    if (t.meters[window] === undefined) continue
    const k = groupKey(t, window)
    const a = by.get(k)
    if (a) a.push(t); else by.set(k, [t])
  }
  const spans: Span[] = []
  for (const [group, list] of by) {
    list.sort((a, b) => a.at.localeCompare(b.at))
    let level: number | null = null
    let acc: Span['perModel'] = {}
    let birthIn = 0
    let totalIn = 0
    for (const t of list) {
      const pct = t.meters[window]!
      if (level !== null && pct < level - 3) { level = pct; acc = {}; birthIn = 0; totalIn = 0 } // window reset
      if (level === null) level = pct
      const b = billableIn(t)
      const m = (acc[t.model] ??= { calls: 0, billableIn: 0, cacheRead: 0, out: 0 })
      m.calls++; m.billableIn += b; m.cacheRead += t.cacheRead; m.out += t.out
      totalIn += b
      if (t.birth) birthIn += b
      if (pct > level) {
        const [dom, domV] = Object.entries(acc).sort((x, y) => y[1].billableIn - x[1].billableIn)[0]!
        spans.push({
          group, fromPct: level, toPct: pct, movedPct: pct - level, perModel: acc,
          dominantModel: dom, dominantShare: totalIn > 0 ? domV.billableIn / totalIn : 1,
          birthShare: totalIn > 0 ? birthIn / totalIn : 0,
        })
        level = pct; acc = {}; birthIn = 0; totalIn = 0
      }
    }
  }
  return spans
}

export interface PriceRow {
  group: string
  model: string
  /** Spans that were clean enough to price from. */
  cleanSpans: number
  /** Spans that were discarded, and why. */
  mixedSpans: number
  birthHeavySpans: number
  /** Percent of the window per million billable input tokens, over the clean spans. */
  pctPerMillionBillable: number | null
  /** Cache reads that rode along per million billable (context for the reader, not a price). */
  cacheReadPerBillable: number | null
}

export function priceSpans(spans: Span[], opts: { minShare?: number; maxBirthShare?: number } = {}): PriceRow[] {
  const minShare = opts.minShare ?? 0.85
  const maxBirth = opts.maxBirthShare ?? 0.15
  const acc = new Map<string, { row: PriceRow; pct: number; bill: number; read: number }>()
  const slot = (group: string, model: string) => {
    const k = `${group}#${model}`
    let a = acc.get(k)
    if (!a) {
      a = { row: { group, model, cleanSpans: 0, mixedSpans: 0, birthHeavySpans: 0, pctPerMillionBillable: null, cacheReadPerBillable: null }, pct: 0, bill: 0, read: 0 }
      acc.set(k, a)
    }
    return a
  }
  for (const s of spans) {
    const a = slot(s.group, s.dominantModel)
    if (s.dominantShare < minShare) { a.row.mixedSpans++; continue }
    if (s.birthShare > maxBirth) { a.row.birthHeavySpans++; continue }
    const m = s.perModel[s.dominantModel]!
    a.row.cleanSpans++; a.pct += s.movedPct; a.bill += m.billableIn; a.read += m.cacheRead
  }
  return [...acc.values()].map(({ row, pct, bill, read }) => ({
    ...row,
    pctPerMillionBillable: bill > 0 ? (pct / bill) * 1e6 : null,
    cacheReadPerBillable: bill > 0 ? read / bill : null,
  }))
}

export interface FitRow { model: string; pctPerMillionBillable: number }
export interface FitResult { rows: FitRow[]; spans: number; ratioToFirst: number | null; ratioP10: number | null; ratioP90: number | null }

/**
 * Prices TWO models at once from spans where they were mixed: percent moved = Σ price_m × billable_m (least squares,
 * through the origin). The honest answer when no model ever worked alone — the clean-span price (`priceSpans`) is
 * `n/a` there. Only the two most used models of the group are fitted; a bootstrap over spans (fixed seed, so the
 * report is reproducible) gives the 10–90 percent band of the price ratio, because whole-percent meters make one
 * fit point-estimate look surer than it is. Returns nulls when the spans cannot tell the two models apart.
 */
export function fitTwoModels(spans: Span[], boot = 2000): FitResult {
  const totals: Record<string, number> = {}
  for (const s of spans) for (const [m, v] of Object.entries(s.perModel)) totals[m] = (totals[m] ?? 0) + v.billableIn
  const top = Object.entries(totals).sort((a, b) => b[1] - a[1]).slice(0, 2).map(e => e[0])
  const empty: FitResult = { rows: [], spans: spans.length, ratioToFirst: null, ratioP10: null, ratioP90: null }
  if (top.length < 2) return empty
  const [m1, m2] = top as [string, string]
  const pts = spans.map(s => ({ a: (s.perModel[m1]?.billableIn ?? 0) / 1e6, b: (s.perModel[m2]?.billableIn ?? 0) / 1e6, p: s.movedPct }))
  const fit = (d: typeof pts): [number, number] | null => {
    let aa = 0, ab = 0, bb = 0, ap = 0, bp = 0
    for (const x of d) { aa += x.a * x.a; ab += x.a * x.b; bb += x.b * x.b; ap += x.a * x.p; bp += x.b * x.p }
    const det = aa * bb - ab * ab
    if (Math.abs(det) < 1e-9) return null
    return [(ap * bb - bp * ab) / det, (bp * aa - ap * ab) / det]
  }
  const f = fit(pts)
  if (!f || f[0] <= 0 || f[1] <= 0) return { ...empty }
  let seed = 7
  const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296 }
  const ratios: number[] = []
  for (let i = 0; i < boot; i++) {
    const g = fit(Array.from({ length: pts.length }, () => pts[Math.floor(rnd() * pts.length)]!))
    if (g && g[0] > 0 && g[1] > 0) ratios.push(g[1] / g[0])
  }
  ratios.sort((x, y) => x - y)
  const q = (p: number) => (ratios.length ? ratios[Math.min(ratios.length - 1, Math.floor(ratios.length * p))]! : null)
  return {
    rows: [{ model: m1, pctPerMillionBillable: f[0] }, { model: m2, pctPerMillionBillable: f[1] }],
    spans: spans.length, ratioToFirst: f[1] / f[0], ratioP10: q(0.1), ratioP90: q(0.9),
  }
}
