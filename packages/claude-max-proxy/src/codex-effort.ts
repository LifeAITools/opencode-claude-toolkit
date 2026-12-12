/**
 * Codex (ChatGPT subscription) reasoning effort: the closed list and how it is read from a request.
 *
 * Founder's word 12.12.2026 (TG 106828): verify the effort survives the whole pipeline. It passes
 * three translations — harness → mediator → door → Codex backend — so the resolver is one pure
 * function that also reports WHERE the effort came from ("named by the caller" vs "role default").
 * Pure module: no network, no files, no config.
 */

export const CODEX_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type CodexEffort = typeof CODEX_EFFORTS[number]

export function isCodexEffort(v: unknown): v is CodexEffort {
  return typeof v === 'string' && (CODEX_EFFORTS as readonly string[]).includes(v)
}

/**
 * Reasoning budget in tokens → effort. Inverse of the mediator's reasoning_effort → Anthropic budget
 * mapping (low 1024 / medium 2048 / high 4096); boundaries sit halfway between neighbouring steps.
 */
export function budgetTokensToEffort(budget: number): CodexEffort {
  if (budget <= 1536) return 'low'
  if (budget <= 3072) return 'medium'
  if (budget <= 8192) return 'high'
  if (budget <= 20000) return 'xhigh'
  return 'max'
}

export type CodexEffortSource =
  | 'output_config.effort'
  | 'output_config.thinking'
  | 'reasoning_effort'
  | 'effort'
  | 'thinking.budget_tokens'
  | 'thinking.disabled'
  | 'default'

export interface ResolvedCodexEffort {
  effort: CodexEffort
  source: CodexEffortSource
}

/**
 * Carriers checked in order: `output_config.effort` (Claude Code adaptive thinking), `output_config.thinking`
 * ('off' or an effort string), `reasoning_effort` / `effort` (chat dialect passed through by the mediator),
 * `thinking.budget_tokens` (budget the mediator translated the effort into). An unknown value is treated as
 * "not named" — mapping it to the nearest look-alike would silently change a human's choice.
 */
export function resolveCodexEffort(req: unknown, fallback: CodexEffort): ResolvedCodexEffort {
  const r = (req ?? {}) as Record<string, any>
  const oc = (r.output_config ?? {}) as Record<string, any>
  if (isCodexEffort(oc.effort)) return { effort: oc.effort, source: 'output_config.effort' }
  if (oc.thinking === 'off') return { effort: 'none', source: 'output_config.thinking' }
  if (isCodexEffort(oc.thinking)) return { effort: oc.thinking, source: 'output_config.thinking' }
  if (isCodexEffort(r.reasoning_effort)) return { effort: r.reasoning_effort, source: 'reasoning_effort' }
  if (isCodexEffort(r.effort)) return { effort: r.effort, source: 'effort' }
  const thinking = r.thinking
  if (thinking?.type === 'disabled') return { effort: 'none', source: 'thinking.disabled' }
  const budget = thinking?.budget_tokens
  if (typeof budget === 'number' && Number.isFinite(budget) && budget > 0) {
    return { effort: budgetTokensToEffort(budget), source: 'thinking.budget_tokens' }
  }
  return { effort: fallback, source: 'default' }
}
