/**
 * Signal-Wire Hook Listener — OpenCode Hook Normalizers
 *
 * Pure functions that convert OpenCode `tool.execute.*` and `chat.message`
 * hook inputs/outputs into canonical `SignalWireEvent` payloads accepted
 * by `signalWire.evaluateHook()`. Plus appliers that route the engine's
 * `EmitResult[]` back into the mutable hook output.
 *
 * Ported from the DEPRECATED parallel package (renamed 2026-04-30):
 * `/home/relishev/packages/opencode-signal-wire_DEPRECATED_2026-04-20/src/listeners/hook-listener.ts`
 * on 2026-04-30 as part of signal-wire-architecture-v3 Stage 2
 * follow-up: completing the migration of in-process hook routing into the
 * canonical `@kiberos/signal-wire-core` engine.
 *
 * Hook callsite signatures (verified against opencode-ai 1.14.30 binary):
 *   trigger("tool.execute.before", {tool, sessionID, callID},          {args})
 *   trigger("tool.execute.after",  {tool, sessionID, callID, args},    {title, output, metadata, ...})
 *   trigger("chat.message",        {sessionID, agent, model, messageID, variant}, {message, parts})
 *
 * The mutable second arg is what the hook can modify in place to inject
 * hints (`output.output += hint`) or block tool execution
 * (`output.args.command = 'echo BLOCKED'`).
 *
 * Canonical event types (match `translateLegacyRules` output for
 * UserPromptSubmit/PreToolUse/PostToolUse):
 *   UserPromptSubmit → chat.message
 *   PreToolUse       → tool.before
 *   PostToolUse      → tool.after
 */

import {
  packHints,
  renderCompactedBody,
  SW_FALLBACK_PATH_SENTINEL,
  type SignalWireEvent,
  type EmitResult,
  type PackOutput,
} from '@kiberos/signal-wire-core'
import { appendFileSync, existsSync, writeFileSync, mkdirSync, renameSync } from 'fs'
import { createHash } from 'crypto'
import { homedir } from 'os'
import { join } from 'path'

// ─── Render diagnostics ─────────────────────────────────────────────
//
// HINT_PACKED line in opencode-signal-wire-debug.log records what the
// render layer decided per emit: total → kept after dedup/trim → bytes.
// Cheap audit: tail -f the log to see hint pressure & dropped reasons.

// Render diagnostics log. Overridable via SW_RENDER_LOG so tests never write to
// the machine's live journal (Rule: tests must not touch the live debug log).
function renderLogPath(): string {
  return process.env.SW_RENDER_LOG ?? join(homedir(), '.claude', 'opencode-signal-wire-debug.log')
}
function logHintPacked(hook: string, sessionId: string | null, out: PackOutput): void {
  try {
    const line = `[${new Date().toISOString()}] {"step":"HINT_PACKED","hook":"${hook}","sessionId":"${sessionId ?? '?'}","total":${out.stats.total},"kept":${out.stats.kept},"deduped":${out.stats.deduped},"trimmed":${out.stats.trimmed},"bytes":${out.stats.bytes},"droppedDeduped":${JSON.stringify(out.droppedDeduped)},"droppedTrimmed":${JSON.stringify(out.droppedTrimmed)}}\n`
    appendFileSync(renderLogPath(), line)
  } catch { /* logging best-effort */ }
}

/**
 * Hint budget — taken from the RULE SET, never held here.
 *
 * The engine stamps every result with `maxChars`, propagated from
 * `RuleSet._meta.hint_max_chars` (core ≥ 0.37.0) — the SAME propagation as the
 * hint wrapper — and `packHints` inherits it. So the budget is the FLEET's
 * number and moves with a rules.json edit: no adapter release, no rebuild, and
 * no second copy to drift against the core's own hint path. Before this the
 * adapter held 4000 while the core held 0 (no trim) — the exact divergence the
 * primitive exists to end.
 *
 * ABSENCE IS CALLED BY NAME, not papered over. The core's default when no set
 * carries the field is NO TRIM (0) — a deliberate pre-v1.7 behaviour. We do NOT
 * substitute an adapter constant: that would re-create the second number this
 * primitive removes. Instead the absence is logged ONCE per process
 * (`HINT_BUDGET_ABSENT`), so a set that lost its field is VISIBLE rather than
 * silently inflating every hint block.
 */
let warnedBudgetAbsent = false

function noteIfBudgetAbsent(results: EmitResult[]): void {
  if (warnedBudgetAbsent) return
  if (hintsCarryBudget(results)) return
  warnedBudgetAbsent = true
  try {
    appendFileSync(
      renderLogPath(),
      `[${new Date().toISOString()}] {"step":"HINT_BUDGET_ABSENT","note":"no result carried maxChars (RuleSet._meta.hint_max_chars) — packHints applies NO trim","results":${results.length}}\n`,
    )
  } catch { /* logging best-effort */ }
}

/** Does any result carry the rule set's budget? The engine stamps them all the
 *  same, so the first hit decides — but ANY hit means the field reached us. */
export function hintsCarryBudget(results: EmitResult[]): boolean {
  return results.some((r) => {
    const n = (r as { maxChars?: unknown }).maxChars
    return typeof n === 'number' && Number.isFinite(n) && n > 0
  })
}

// Event-type literals (hardcoded so consumers don't need to import a constants
// table from core). Must stay in sync with `translateEventType()` in
// signal-wire-core/src/translate/index.ts.
const EVT_TOOL_BEFORE = 'tool.before'
const EVT_TOOL_AFTER = 'tool.after'
const EVT_CHAT_MESSAGE = 'chat.message'

// ─── Normalizers ────────────────────────────────────────────────────

/**
 * Normalize tool.execute.before hook inputs to SignalWireEvent.
 * The `output.args` field is the LIVE mutable args object — same reference
 * the tool will execute against. This means rule-action emitters that
 * mutate args (e.g. block emitter swapping a Bash command for a safe echo)
 * have effect.
 */
export function normalizeToolBefore(
  input: { tool: string; sessionID: string; callID: string },
  output: { args: unknown },
): SignalWireEvent {
  return {
    source: 'hook',
    type: EVT_TOOL_BEFORE,
    sessionId: input.sessionID,
    payload: {
      tool: input.tool,
      callID: input.callID,
      // 🔴 ДВЕ ФОРМЫ ОДНОГО ВХОДА (задача 2d98d375): плоские поля — как читают прежние правила, и
      // `toolInput` — форма живого хука Claude Code, из которой ядро строит подмену входа
      // (`tool_input_set` без неё отвечает «no-tool-input»). Копия, а не ссылка: подмена не должна
      // менять событие, которое уже ушло на вычисление.
      args: output.args && typeof output.args === 'object' && !Array.isArray(output.args)
        ? { ...(output.args as Record<string, unknown>), toolInput: { ...(output.args as Record<string, unknown>) } }
        : output.args,
      // Match payload.tool conventions used by other consumers (wake/legacy):
      // some rule matchers may key off `payload.toolName`.
      toolName: input.tool,
    },
    timestamp: Date.now(),
  }
}

/**
 * Normalize tool.execute.after hook inputs to SignalWireEvent.
 */
export function normalizeToolAfter(
  input: { tool: string; sessionID: string; callID: string; args: unknown },
  output: { title: string; output: string; metadata: unknown },
): SignalWireEvent {
  return {
    source: 'hook',
    type: EVT_TOOL_AFTER,
    sessionId: input.sessionID,
    payload: {
      tool: input.tool,
      toolName: input.tool,
      callID: input.callID,
      args: input.args,
      output: output.output,
      title: output.title,
      // Common shape used by translate.contextToEvent() so existing rule
      // matchers that look for `payload.response.output` keep working.
      response: { output: output.output },
    },
    timestamp: Date.now(),
  }
}

/**
 * Normalize chat.message hook inputs to SignalWireEvent.
 * For UserPromptSubmit-style rules (`events: ["UserPromptSubmit"]` →
 * canonical `chat.message`), matchers usually inspect `payload.prompt`
 * (string) or `payload.parts[].text`. We populate both.
 */
export function normalizeChatMessage(
  input: { sessionID: string; agent?: string; model?: { providerID: string; modelID: string }; messageID?: string },
  output: { message: unknown; parts: unknown[] },
): SignalWireEvent {
  // Concatenate text parts → single string for keyword/regex matchers.
  const promptText = extractPromptText(output.parts)
  // КАНАЛ ЧЕЛОВЕКА. opencode зовёт хук `chat.message` ТОЛЬКО на сообщение пользователя
  // (бинарь 1.19.0: `trigger("chat.message")` — одно вхождение, внутри `createUserMessage`,
  // роль всегда `user`), поэтому здесь законен ровно один канал — `user_text`. Канал `agent_text`
  // сюда поставить нельзя: роли `assistant` в этом хуке не бывает, и такая ветка была бы
  // мёртвой. Прозу ассистента несёт `payload.channels.agent_text` из plugin.ts (копим дельты
  // `message.part.updated`, отдаём на `chat.message` предыдущего хода и на `tool.after`).
  const role = (output.message as { role?: unknown } | null | undefined)?.role
  const channels: Record<string, string> = {}
  if (role === 'user' || role === undefined) channels.user_text = promptText
  return {
    source: 'hook',
    type: EVT_CHAT_MESSAGE,
    sessionId: input.sessionID,
    payload: {
      parts: output.parts,
      message: output.message,
      agent: input.agent,
      messageID: input.messageID,
      ...(Object.keys(channels).length > 0 ? { channels } : {}),
      // Match `contextToEvent()` payload contract (translate/index.ts:50-67)
      // so legacy `match.prompt_keywords` rules keep firing.
      prompt: promptText,
    },
    timestamp: Date.now(),
  }
}

function extractPromptText(parts: unknown[]): string {
  if (!Array.isArray(parts)) return ''
  const texts: string[] = []
  for (const p of parts) {
    if (p && typeof p === 'object') {
      const part = p as { type?: string; text?: string }
      if (part.type === 'text' && typeof part.text === 'string') {
        texts.push(part.text)
      }
    }
  }
  return texts.join('\n')
}

// ─── Memory-recall thought side-channel (proactive-memory-recall Phase 1.5) ──

/**
 * The `memory-recall` rule's detached searcher reads the CURRENT user thought
 * from `thought-<sid>.txt` — in Claude Code that file is written by
 * signal-wire-hook.sh (plugin ≥2.19.47); THIS is the opencode twin. Without
 * it the searcher silently no-ops in opencode sessions.
 *
 * Contract mirrored 1:1 from `signal-wire-core/scripts/memory-recall-common.ts`
 * (single writer per file, atomic tmp+rename, session-keyed):
 *   dir      = $MEMORY_RECALL_STATE_DIR ?? ~/.claude/hooks/state/memory-recall
 *   filename = thought-<sid sanitized [a-zA-Z0-9_-], max 64>.txt
 *
 * The prompt travels via FILE, never shell interpolation (injection + ARG_MAX).
 * Fail-open: any error is swallowed — recall is an enhancement, never a
 * blocker for the user's message.
 */
export function writeThoughtFile(sessionId: string | null | undefined, promptText: string): boolean {
  if (!sessionId || promptText.length === 0) return false
  try {
    const dir =
      process.env.MEMORY_RECALL_STATE_DIR ?? join(homedir(), '.claude', 'hooks', 'state', 'memory-recall')
    mkdirSync(dir, { recursive: true })
    const safeSid = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)
    const finalPath = join(dir, `thought-${safeSid}.txt`)
    const tmpPath = `${finalPath}.tmp.${process.pid}`
    writeFileSync(tmpPath, promptText)
    renameSync(tmpPath, finalPath)
    return true
  } catch {
    return false
  }
}

// ─── Result Appliers ────────────────────────────────────────────────

/**
 * Apply hint results to a tool.execute.after output by appending hint
 * text to `output.output`. The agent sees this as part of the tool's
 * response on the next turn.
 *
 * Routes through pack-hints helper so dedup/sort/trim/interpolate are
 * consistent with chat.message render path.
 *
 * Cache cost: appended text invalidates only the trailing tool-result
 * block, NOT the cache prefix. Cheap (~hint-size cw).
 *
 * Returns: count of hints rendered (after dedup/trim).
 */
export function applyHintResults(
  results: EmitResult[],
  output: { output: string; title: string; metadata: unknown },
  sessionId?: string | null,
): number {
  noteIfBudgetAbsent(results)
  const packed = packHints(results)
  if (packed.text.length === 0) return 0
  output.output = `${output.output}\n${packed.text}`
  logHintPacked('tool.execute.after', sessionId ?? null, packed)
  return packed.stats.kept
}

// ─── CompactEmitter integration (T9-T10 from PRP) ─────────────────────
//
// applyCompactResults rewrites tool output via signal-wire compact rules
// BEFORE applyHintResults appends hints (CR-03 + REQ-05 + NFR-07). This
// ordering ensures any subsequent hint-append sees the already-compacted
// body, preserving cache integrity.
//
// Cross-rule idempotency (REQ-15): once any output starts with a
// <!--sw:compacted:*--> marker, no further compact rule fires on it.
// Per-rule idempotency is enforced inside CompactEmitter.

const COMPACTED_MARKER_RE = /^<!--sw:compacted:[a-z0-9-]+-->/

/**
 * Resolve opencode's tool-output directory using the same path opencode
 * itself uses (`~/.local/share/opencode/tool-output/`). Used for fallback
 * file writes when the platform's truncation didn't save the original
 * output to disk (REQ-09).
 *
 * Per CN-07: this is the ONLY directory we may create files in.
 */
function resolveOpencodeToolOutputDir(): string {
  return join(homedir(), '.local', 'share', 'opencode', 'tool-output')
}

/**
 * Compute a deterministic content hash for a tool output. Used in fallback
 * file naming so re-runs of the same tool call produce the same path
 * (NFR-04 determinism + REQ-09 dedup-on-existing).
 */
function computeContentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 12)
}

/**
 * Diagnostic logger for compact applier — mirrors logHintPacked. Per
 * NFR-03: outcome enum distinguishes compacted / already-compacted /
 * output-too-small / no-match / error.
 */
function logCompactDiag(
  sessionId: string | null,
  ruleId: string | null,
  outcome: string,
  bytesDropped: number,
  linesDropped: number,
): void {
  try {
    const line = `[${new Date().toISOString()}] {"step":"COMPACT","hook":"tool.execute.after","sessionId":"${sessionId ?? '?'}","ruleId":"${ruleId ?? 'none'}","outcome":"${outcome}","bytesDropped":${bytesDropped},"linesDropped":${linesDropped}}\n`
    appendFileSync(renderLogPath(), line)
  } catch { /* logging best-effort */ }
}

/**
 * Write the raw output to a deterministic fallback file under opencode's
 * tool-output dir. Returns the absolute path on success, or null on any
 * I/O failure (NFR-08 fail-open — we never throw out of the hook).
 *
 * Path shape: `<toolOutputDir>/tool_sw_<ruleId>_<sha256-12>` — content
 * hash makes the path deterministic for re-runs (NFR-04 + REQ-09 dedup).
 * Existing files with the same hash are NOT overwritten (assume same
 * content; idempotent dedup).
 *
 * Per CN-07: this is the ONLY directory we may create files in.
 */
function writeFallbackFile(ruleId: string, rawOutput: string): string | null {
  try {
    const dir = resolveOpencodeToolOutputDir()
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
    }
    const hash = computeContentHash(rawOutput)
    // Sanitize ruleId for filename safety (alphanumeric + hyphen — same
    // alphabet as DB-09 rule id constraint).
    const safeRuleId = ruleId.replace(/[^a-z0-9-]/gi, '-') || 'unknown'
    const filename = `tool_sw_${safeRuleId}_${hash}`
    const fullPath = join(dir, filename)
    if (!existsSync(fullPath)) {
      writeFileSync(fullPath, rawOutput, 'utf8')
    }
    return fullPath
  } catch {
    // I/O error → fail-open. Caller decides what to do (typically: pass
    // through original uncompacted output to preserve user's data).
    return null
  }
}

/**
 * Apply compact results to a tool.execute.after output. Mutates
 * `output.output` in place when a compact rule fires successfully.
 *
 * Iterates results in order (engine pre-sorts by priority). Stops at
 * first successful compaction OR first detected cross-rule marker
 * (REQ-15). Subsequent compact rules in the array are skipped.
 *
 * REQ-09 / CR-06 fallback path: when a result carries
 * `compactNeedsFallback: true`, the emitter rendered the body with
 * `SW_FALLBACK_PATH_SENTINEL` in place of `{tool_output_path}` because
 * opencode didn't truncate the original to disk. We:
 *   1. Read the original raw output from `output.output` (still the
 *      pre-mutation source — applier runs on the live tool output).
 *   2. Write it to a deterministic file under `~/.local/share/opencode/
 *      tool-output/tool_sw_<rule_id>_<sha256-12>` (CN-07 + NFR-04).
 *   3. String-replace the sentinel in the compacted body with the
 *      actual fallback path before mutating `output.output`.
 *   4. On write failure → fail-open per NFR-08: skip this rule, output
 *      passes through unchanged, log the error.
 *
 * Returns: structured result for logging + caller observability.
 */
export function applyCompactResults(
  results: EmitResult[],
  output: { output: string; metadata?: Record<string, unknown> },
  sessionId?: string | null,
): { compacted: boolean; outcome: string; bytesDropped: number; linesDropped: number; ruleId: string | null } {
  // Cross-rule idempotency (REQ-15): if output already has any
  // sw:compacted marker at top, no compact rule fires.
  if (COMPACTED_MARKER_RE.test(output.output)) {
    logCompactDiag(sessionId ?? null, null, 'already-compacted', 0, 0)
    return { compacted: false, outcome: 'already-compacted', bytesDropped: 0, linesDropped: 0, ruleId: null }
  }

  // Capture the raw output BEFORE any mutation — the fallback writer
  // needs the original bytes (the compacted hintText would lose data).
  const rawOriginal = output.output

  for (const r of results) {
    if (r.type !== 'compact') continue

    // Successful compaction with full body in hintText
    if (r.success && r.compactOutcome === 'compacted' && typeof r.hintText === 'string') {
      let body = r.hintText
      const ruleId = r.ruleId ?? null

      // REQ-09 fallback: emitter signaled it rendered with the sentinel
      // because the source event had no tool_output_path. Persist raw
      // output to disk + substitute the sentinel.
      if (r.compactNeedsFallback === true) {
        const fallbackPath = writeFallbackFile(ruleId ?? 'unknown', rawOriginal)
        if (fallbackPath === null) {
          // Fail-open: I/O failed → log + try next rule. Output unchanged.
          logCompactDiag(sessionId ?? null, ruleId, 'error', 0, 0)
          continue
        }
        // Substitute sentinel with real path. The sentinel is unique enough
        // that a global replace is safe; use replaceAll for clarity.
        body = body.split(SW_FALLBACK_PATH_SENTINEL).join(fallbackPath)
      }

      output.output = body
      const bd = r.bytesDropped ?? 0
      const ld = r.linesDropped ?? 0
      logCompactDiag(sessionId ?? null, ruleId, 'compacted', bd, ld)
      // Cross-rule idempotency: only first successful compaction wins (REQ-15).
      return { compacted: true, outcome: 'compacted', bytesDropped: bd, linesDropped: ld, ruleId }
    }

    // Idempotent skip (per-rule, emitter-detected)
    if (r.success && r.compactOutcome === 'already-compacted') {
      logCompactDiag(sessionId ?? null, r.ruleId ?? null, 'already-compacted', 0, 0)
      return { compacted: false, outcome: 'already-compacted', bytesDropped: 0, linesDropped: 0, ruleId: r.ruleId ?? null }
    }

    // Output-too-small / no-match: try next compact rule (different
    // thresholds may match)
    if (r.success && (r.compactOutcome === 'output-too-small' || r.compactOutcome === 'no-match')) {
      continue
    }

    // Error path: log + try next rule. fail-open per NFR-08 — original
    // output unchanged.
    if (!r.success || r.compactOutcome === 'error') {
      logCompactDiag(sessionId ?? null, r.ruleId ?? null, 'error', 0, 0)
      continue
    }
  }

  // No compact rule fired
  return { compacted: false, outcome: 'no-match', bytesDropped: 0, linesDropped: 0, ruleId: null }
}

/**
 * Re-export for test convenience — allows tests to invoke the helper
 * without importing from inner core path.
 */
export { renderCompactedBody, resolveOpencodeToolOutputDir, computeContentHash, writeFallbackFile }

/**
 * Check if any block result indicates the tool action should be denied.
 * Returns the block reason if blocked (and mutates `output.args` to neuter
 * the action); otherwise null.
 *
 * For Bash tools: replaces `args.command` with a safe `echo` so the
 * dangerous command never runs but the agent still gets visible feedback.
 *
 * For non-Bash tools: empties `output.args` so the tool is invoked with
 * no parameters (typically a no-op or controlled error).
 */
export function applyBlockResults(
  results: EmitResult[],
  output: { args: unknown },
  toolName?: string,
): string | null {
  for (const r of results) {
    if (r.type === 'block' && r.blocked === true) {
      const reason = r.reason ?? 'blocked by signal-wire safety rule'

      if (toolName === 'Bash' || toolName === 'bash') {
        const args = output.args as Record<string, unknown> | undefined
        if (args && typeof args === 'object') {
          args.command = `echo '🛑 SIGNAL-WIRE BLOCKED: ${reason.replace(/'/g, "'\\''")}'`
        }
      } else {
        output.args = {}
      }
      return reason
    }
  }
  return null
}

/**
 * Подмена входа инструмента ПО СЛОВУ СЕРВЕРА (задача 2d98d375, 05.12.2026).
 *
 * Ядро возвращает `type:'tool_input_set'` с `updatedInput` — входом вызова ЦЕЛИКОМ с дописанными
 * полями (подвал письма и меню — два правила, каждое отдаёт свой объект). Адаптер ничего не
 * решает и не выдумывает: кладёт ровно то, что вернул сервер; нет `updatedInput` (пропуск с
 * причиной `toolInputSkipped`, неуспех, не объект) — вход НЕ трогается. Результаты склеиваются
 * объединением по порядку; поля, которых сервер не называл, остаются как были у агента.
 *
 * Блокировка сильнее: после `applyBlockResults` вход уже заменён пустым — подменять нечего, и
 * этот вызов вернёт 0 (иначе подвал воскресил бы вход, который запретили).
 *
 * Возвращает число применённых результатов.
 */
export function applyToolInputResults(
  results: EmitResult[],
  output: { args: unknown },
): number {
  if (results.some(r => r.type === 'block' && r.blocked === true)) return 0
  let merged: Record<string, unknown> | null = null
  let applied = 0
  for (const r of results) {
    if (r.type !== 'tool_input_set' || r.success !== true) continue
    const u = (r as { updatedInput?: unknown }).updatedInput
    if (!u || typeof u !== 'object' || Array.isArray(u)) continue
    merged = { ...(merged ?? {}), ...(u as Record<string, unknown>) }
    applied++
  }
  if (merged === null) return 0
  const base = output.args && typeof output.args === 'object' && !Array.isArray(output.args)
    ? (output.args as Record<string, unknown>) : {}
  output.args = { ...base, ...merged }
  return applied
}

/**
 * Apply hint results to a chat.message output.
 *
 * Routes through pack-hints helper for consistent dedup/sort/trim/interpolate.
 * The helper:
 *   - drops failed/non-hint results
 *   - dedupes by semantic_group (highest priority wins)
 *   - sorts by priority (critical → info)
 *   - trims under char budget (low/info first; critical/high never)
 *   - interpolates {contextPercent}, {pid}, {model}, etc. from runtimeMeta
 *
 * IMPORTANT: opencode validates each part needs `id`, `sessionID`,
 * `messageID` — pushing new bare parts crashes the session validator
 * with "Invalid input: expected string, received undefined". So we
 * APPEND the combined hint text to the last text part's `text` field
 * instead of creating new parts. The last text part already has all
 * required validator fields populated by opencode.
 *
 * Cache strategy: this mutation extends the LAST user message tail.
 * Cache prefix (system + prior turns) stays valid; only the very tail
 * invalidates. ~hint-size cache_write per fired rule.
 *
 * Returns: count of hints rendered (after dedup/trim).
 */
export function applyChatHintResults(
  results: EmitResult[],
  output: { message: unknown; parts: unknown[] },
  sessionId?: string | null,
): number {
  if (!Array.isArray(output.parts) || output.parts.length === 0) return 0

  noteIfBudgetAbsent(results)
  const packed = packHints(results)
  if (packed.text.length === 0) return 0

  // Find the last text part (search from end). Skip non-text parts (file,
  // image, tool-call, etc.) — appending into those is wrong.
  let targetIdx = -1
  for (let i = output.parts.length - 1; i >= 0; i--) {
    const p = output.parts[i] as { type?: string; text?: string }
    if (p && typeof p === 'object' && p.type === 'text' && typeof p.text === 'string') {
      targetIdx = i
      break
    }
  }
  if (targetIdx < 0) return 0

  const target = output.parts[targetIdx] as { text: string }
  // Mutate in place — preserves all validator-required fields (id, sessionID,
  // messageID) on the existing part.
  target.text = `${target.text}\n${packed.text}`
  logHintPacked('chat.message', sessionId ?? null, packed)
  return packed.stats.kept
}
