/**
 * Codex usage ledger — what each real turn spent, next to where the subscription's weekly meter stood.
 *
 * The provider reports the meter in WHOLE percent only, so one turn can never be priced alone. The ledger keeps
 * every turn (model, fresh input, cache reads, output) with the meter reading, one file per weekly window
 * (the file name carries the window's reset day, so a week's file is bounded and a new week starts clean).
 * `attributeWeekSteps` then prices a model by the span between two meter steps: tokens that flowed in the span,
 * divided by the percent the meter moved. Mixed spans are reported as mixed — never split by guesswork.
 */
import { appendFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

export interface CodexUsageRow {
  provider?: ReturnType<typeof import('./modules/codex-door').providerReceipt>
  inventory?: ReturnType<typeof import('./codex-forecast').compareLive>
  forecast?: import('./codex-forecast').Forecast
  reconciliation?: {outcome:string;delta?:number|null}
  requestSha256?: string
  cache?: import('./codex-cold-guard').CacheFacts
  placement?: import('./codex-cache-header').BucketAudit
  headChanged?: boolean
  approved?: boolean
  trunk?: string
  at: string
  model: string
  sessionId: string | null
  /** Input the provider had to read fresh (total input minus cache reads). */
  freshIn: number
  cachedIn: number
  /** Absent on legacy rows. Only reported + zero proves an explicit upstream miss. */
  cacheWriteTokens?: number
  instructionBytes?: number
  developerBytes?: number
  cacheCounter?: 'reported' | 'missing' | 'invalid'
  out: number
  reasoning: number | null
  /** Weekly meter reading right after this turn, percent 0..100 (whole numbers as the provider sends them). */
  weekPct: number | null
  weekResetAt: string | null
  /** Профессия агента из первых абзацев инструкций («coder», «architect»…). null — не распознана; поле необязательно у старых строк. */
  role?: string | null
  /** Группа сравнения общего session_id (codex-cache-header.ts): shared | control | off; у старых строк поля нет. */
  cacheArm?: string | null
  /** 8 знаков sha256 от инструментов и от инструкций, уходящих поставщику; нужны, чтобы увидеть, какие пары голов бывают и что из них читает кэш. У старых строк поля нет. */
  toolsHash?: string | null
  instrHash?: string | null
}

/** One file per weekly window: `codex-usage-2026-12-19.jsonl`. No reset known → `codex-usage-unknown.jsonl`. */
export function ledgerPathFor(dir: string, weekResetAt: string | null): string {
  const day = weekResetAt && /^\d{4}-\d{2}-\d{2}/.test(weekResetAt) ? weekResetAt.slice(0, 10) : 'unknown'
  return join(dir, `codex-usage-${day}.jsonl`)
}

/** Metering never breaks a turn: a failed write is swallowed. */
export function appendCodexUsage(dir: string, row: CodexUsageRow): void {
  try {
    const path = ledgerPathFor(dir, row.weekResetAt)
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, JSON.stringify(row) + '\n')
  } catch { /* see above */ }
}

export function readCodexUsage(path: string): CodexUsageRow[] {
  if (!existsSync(path)) return []
  const rows: CodexUsageRow[] = []
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try { rows.push(JSON.parse(line) as CodexUsageRow) } catch { /* a torn last line is skipped */ }
  }
  return rows
}

export interface StepSpan {
  fromPct: number
  toPct: number
  /** Percent the meter moved over the span (always >0: spans without movement are merged into the next one). */
  movedPct: number
  perModel: Record<string, { calls: number; freshIn: number; cachedIn: number; out: number }>
  /** Share of the span's fresh input that belongs to the single biggest model, 0..1. 1 = a pure span. */
  dominantShare: number
  dominantModel: string
}

/**
 * Cuts the turns into spans between meter steps. The meter flickers by one step on neighbouring turns (a turn that
 * was answered a moment before another can carry the older reading), so only the first time each level is
 * reached counts as a step; later lower readings are ignored.
 */
export function attributeWeekSteps(rows: CodexUsageRow[]): StepSpan[] {
  const ordered = rows.filter(r => r.weekPct !== null).sort((a, b) => a.at.localeCompare(b.at))
  const spans: StepSpan[] = []
  let level: number | null = null
  let acc: StepSpan['perModel'] = {}
  for (const r of ordered) {
    const pct = r.weekPct as number
    if (level === null) level = pct
    const m = (acc[r.model] ??= { calls: 0, freshIn: 0, cachedIn: 0, out: 0 })
    m.calls++; m.freshIn += r.freshIn; m.cachedIn += r.cachedIn; m.out += r.out
    if (pct > level) {
      const total = Object.values(acc).reduce((s, v) => s + v.freshIn, 0)
      const [dom, domV] = Object.entries(acc).sort((a, b) => b[1].freshIn - a[1].freshIn)[0]!
      spans.push({ fromPct: level, toPct: pct, movedPct: pct - level, perModel: acc, dominantShare: total > 0 ? domV.freshIn / total : 1, dominantModel: dom })
      level = pct
      acc = {}
    }
  }
  return spans
}

export interface ModelCost {
  model: string
  spans: number
  /** Percent of the week per million fresh input tokens, over spans where this model was ≥ minShare of the input. */
  pctPerMillionFresh: number | null
  /** Same per million output tokens, for the same spans. */
  pctPerMillionOut: number | null
}

/** Prices a model only from spans where it dominated (default ≥ 85% of fresh input) — mixed spans give no honest number. */
export function priceModels(spans: StepSpan[], minShare = 0.85): ModelCost[] {
  const by: Record<string, { n: number; pct: number; fresh: number; out: number }> = {}
  for (const s of spans) {
    if (s.dominantShare < minShare) continue
    const m = s.perModel[s.dominantModel]!
    const a = (by[s.dominantModel] ??= { n: 0, pct: 0, fresh: 0, out: 0 })
    a.n++; a.pct += s.movedPct; a.fresh += m.freshIn; a.out += m.out
  }
  return Object.entries(by).map(([model, a]) => ({
    model,
    spans: a.n,
    pctPerMillionFresh: a.fresh > 0 ? (a.pct / a.fresh) * 1e6 : null,
    pctPerMillionOut: a.out > 0 ? (a.pct / a.out) * 1e6 : null,
  }))
}

/**
 * Профессия агента из инструкций запроса: первая строка вида «You are the <профессия>…» после общей строки
 * «You are an AI agent powered by …». Нужна, чтобы расход по профессиям считался СРАЗУ, а не по телу запроса,
 * которое диск стирает за 1–2 часа (потолок 500 МБ при 360 КБ на запрос; замер 12.12.2026: у 78% расхода тела уже нет).
 * Возвращает короткую метку (до 40 знаков) или null; ничего не угадывает.
 */
export function roleFromInstructions(instructions: string | undefined | null): string | null {
  if (!instructions) return null
  for (const para of instructions.split(/\n\s*\n/).slice(0, 4)) {
    const m = para.trim().match(/^You are (?:the |a |an )?([A-Za-z][A-Za-z \-]{2,60}?)(?:[.,—:]|\s+of\s+|\s+in\s+|$)/)
    if (m && !/^AI agent/i.test(m[1]) && !/^an? agent of/i.test(para.trim()) && !/^interacting/i.test(m[1])) return m[1].trim().slice(0, 40).toLowerCase()
  }
  return null
}
