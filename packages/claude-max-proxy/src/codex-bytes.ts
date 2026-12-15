import { createHash } from 'node:crypto'
import { readCodexCapture } from './body-capture.js'
import type { ResponsesRequest } from './spark-translate.js'

import type { ActiveBytes } from './codex-active-bytes.js'
export interface ByteRef { active?: string; file: string; sha256: string }
export interface ByteMatch {
  // Ends at the last fully identical user message, never mid-text.
  sharedMessageBytes?: number; sameReasoning?: boolean
  wirePrefixBytes: number; oldWireBytes: number; wireBytes: number
  inputPrefixBytes: number; oldInputBytes: number; inputBytes: number
  toolPrefixBytes?: number; instructionPrefixBytes: number; sameInstructions: boolean; sameTools: boolean
  sameChoice: boolean; sameKey: boolean
}

export const sha256Bytes = (raw: Buffer) => createHash('sha256').update(raw).digest('hex')

export function commonBytes(a: Buffer, b: Buffer) {
  const end = Math.min(a.length, b.length)
  let i = 0
  if (end && a.subarray(0, end).equals(b.subarray(0, end))) return end
  while (i + 4096 <= end && a.subarray(i, i + 4096).equals(b.subarray(i, i + 4096))) i += 4096
  while (i < end && a[i] === b[i]) i++
  return i
}

// Compare the literal JSON and the history separately. The closing ] moves on
// every append. Tools and instructions follow input on the Responses wire.
export function compareBytes(old: Buffer, raw: Buffer, body: ResponsesRequest): ByteMatch {
  const prior = JSON.parse(old.toString('utf8')) as ResponsesRequest
  const a = Buffer.from(JSON.stringify(prior.input).slice(0, -1))
  const b = Buffer.from(JSON.stringify(body.input).slice(0, -1))
  const inputPrefixBytes = commonBytes(a, b)
  let sharedMessageBytes = 0, offset = 1
  for (const item of body.input) {
    offset += Buffer.byteLength(JSON.stringify(item))
    if (offset > inputPrefixBytes) break
    if ((item as {role?:string} | null)?.role === 'user') sharedMessageBytes = offset
    offset++
  }
  const oldTools = Buffer.from(JSON.stringify(prior.tools ?? []))
  const newTools = Buffer.from(JSON.stringify(body.tools ?? []))
  const before = Buffer.from(prior.instructions ?? '')
  const after = Buffer.from(body.instructions ?? '')
  return {
    wirePrefixBytes: commonBytes(old, raw), oldWireBytes: old.length, wireBytes: raw.length,
    inputPrefixBytes, oldInputBytes: a.length, inputBytes: b.length,
    instructionPrefixBytes: commonBytes(before, after), sameInstructions: before.equals(after),
    toolPrefixBytes: commonBytes(oldTools, newTools),
    sameTools: (prior.tools === undefined) === (body.tools === undefined) && oldTools.equals(newTools),
    sameChoice: JSON.stringify(prior.tool_choice) === JSON.stringify(body.tool_choice),
    sharedMessageBytes, sameReasoning: JSON.stringify(prior.reasoning) === JSON.stringify(body.reasoning),
    sameKey: prior.prompt_cache_key === body.prompt_cache_key,
  }
}

export function matchCapture(ref: ByteRef | undefined, raw: Buffer, body: ResponsesRequest, active?: ActiveBytes): ByteMatch | undefined {
  if (!ref) return
  let old: Buffer | undefined = ref.active ? active?.read(ref.active) : undefined
  if (!old || sha256Bytes(old) !== ref.sha256) old = readCodexCapture(ref.file)
  if (!old || sha256Bytes(old) !== ref.sha256) return
  try { return compareBytes(old, raw, body) } catch { return }
}
