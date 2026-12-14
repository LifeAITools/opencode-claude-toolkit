import { cacheLifetimeFor } from '../../../src/cache-lifetime.js'
import { createHash } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { readCodexUsage, type CodexUsageRow } from './codex-usage-ledger'

import type { ByteRef, ByteMatch } from './codex-bytes.js'

export const REWRITE_LIMIT = 30_000
export const COLD_LIMIT = 50_000
// DSH supplies only the byte count before translation. Never credit another
// session's tools as a guaranteed hit. The final gate measures the translated body.
const estimatedTokens = (bytes: number) => Math.ceil(bytes / 3.5)
export function firstInputGuard(bytes: number) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return undefined
  return { version: 1, bytes, estimatedTokens: estimatedTokens(bytes), limitInclusive: COLD_LIMIT }
}
export const COLD_IDLE_MS = cacheLifetimeFor('codex')!.minutes * 60_000
const hash = (x: string) => createHash('sha256').update(x).digest('hex')

export interface CacheFacts {
  snapshot?: ByteRef
  match?: ByteMatch
  choiceHash?: string
  limit?: number
  phase?: 'first' | 'append' | 'rewrite'

  accountHash: string
  bindingHash: string
  headDigest: string
  inputDigest: string
  inputChars: number
  inputBytes: number
  estimatedTotal: number
  predictedFresh: number
  idleMs: number | null
  risk: string[]
}

// History grows at the tail. Compare exactly the previous serialized input, excluding
// the closing bracket so a normal append preserves the fingerprint.
export function assessCodexInput(current: {
  match?: ByteMatch; choiceHash?: string
  model: string; account: string; name: string; toolsHash: string; instrHash: string
  headDigest: string; input: unknown[]; headBytes: number; now: number; known: boolean
}, previous?: CodexUsageRow): CacheFacts {
  const serialized = JSON.stringify(current.input).slice(0, -1)
  const inputBytes = Buffer.byteLength(serialized)
  const accountHash = hash(current.account)
  const bindingHash = hash(current.name)
  const last = previous?.cache
  const idleMs = previous ? Math.max(0, current.now - Date.parse(previous.at)) : null
  const risk: string[] = []
  if (!previous) risk.push(current.known ? 'unknown_history' : 'first_turn')
  else {
    if (!current.known) risk.push('binding_lost')
    if (previous.model !== current.model) risk.push('model_changed')
    if (last && last.accountHash !== accountHash) risk.push('account_changed')
    if (last && last.bindingHash !== bindingHash) risk.push('binding_changed')
    if (previous.toolsHash && previous.toolsHash !== current.toolsHash) risk.push('tools_changed')
    if (previous.instrHash && previous.instrHash !== current.instrHash) risk.push('instructions_changed')
    if (last && last.headDigest !== current.headDigest && !risk.length) risk.push('head_changed')
    if (!last && (!previous.toolsHash || !previous.instrHash)) risk.push('unknown_head')
    const match = current.match
    if (match && !match.sameKey) risk.push('cache_key_changed')
    if (match && !match.sameTools && !risk.includes('tools_changed')) risk.push('tools_changed')
    if (match && !match.sameInstructions && !risk.includes('instructions_changed')) risk.push('instructions_changed')
    if ((match && !match.sameChoice) || (last?.choiceHash && current.choiceHash !== last.choiceHash)) risk.push('tool_choice_changed')
    if (match ? match.inputPrefixBytes !== match.oldInputBytes :
        last && hash(serialized.slice(0, last.inputChars)) !== last.inputDigest) risk.push('history_changed')
    if (idleMs !== null && idleMs >= COLD_IDLE_MS) risk.push('idle')
  }
  const bytes = current.headBytes + inputBytes
  const priorTokens = previous ? previous.freshIn + previous.cachedIn : 0
  const estimatedTotal = Math.max(estimatedTokens(bytes),
    last && inputBytes >= last.inputBytes ? priorTokens : 0)
  // Pre-1.4.16 rows lack serialized byte counts. Estimated bytes/3.5 minus actual
  // token usage is NOT growth (especially for tool-heavy and multilingual sessions).
  // For that one transition, estimate only input following the latest assistant output.
  let appendedBytes = 0
  if (last) appendedBytes = Math.max(0, inputBytes - last.inputBytes)
  else if (previous && !risk.length) {
    for (let i = current.input.length - 1; i >= 0; i--) {
      const part = current.input[i] as { role?: string; type?: string }
      if (part?.role === 'assistant' || part?.type === 'function_call') break
      appendedBytes += Buffer.byteLength(JSON.stringify(part))
    }
  }
  const growth = estimatedTokens(appendedBytes)
  // The tighter budget applies to rewriting an existing context. A verified
  // append only pays for the tail, even in a very long conversation.
  const phase = risk.includes('first_turn') ? 'first' : risk.length ? 'rewrite' : 'append'
  const limit = phase === 'rewrite' ? REWRITE_LIMIT : COLD_LIMIT
  if (!risk.length && growth >= COLD_LIMIT) risk.push('large_append')
  return { phase, limit, match: current.match, choiceHash: current.choiceHash, accountHash, bindingHash, headDigest: current.headDigest, inputDigest: hash(serialized),
    inputChars: serialized.length, inputBytes, estimatedTotal,
    predictedFresh: risk.some(r => r !== 'large_append') ? estimatedTotal : growth, idleMs, risk }
}

export function recentCodexTurns(dir: string, now: number) {
  const rows = new Map<string, CodexUsageRow>()
  for (const file of readdirSync(dir).filter(f => /^codex-usage-.*\.jsonl$/.test(f))) {
    for (const row of readCodexUsage(join(dir, file))) {
      const t = Date.parse(row.at)
      if (!row.sessionId || !Number.isFinite(t) || now - t > 30 * 86400_000 || t > now ||
          !(row.freshIn + row.cachedIn > 0)) continue
      const old = rows.get(row.sessionId)
      if (!old || Date.parse(old.at) < t) rows.set(row.sessionId, row)
    }
  }
  return rows
}
