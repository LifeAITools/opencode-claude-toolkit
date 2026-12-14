import { createHash } from 'node:crypto'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CLAUDE_LOCAL } from './quota-paths.js'

// Exact serialized overlap and provider-reported cached tokens are separate
// measurements. No neighbour identity, account hashes or prompt slices here.
export interface PrefixReceipt {
  attempt?: string
  requestedAt: number
  arm: 'shared' | 'off' | 'control'
  bucket?: string
  trunk?: string
  source: 'previous' | 'neighbour' | 'none'
  bytes: number
  wire?: number
  instructions?: number
  input?: number
  sameInstructions?: boolean
  sameTools?: boolean
}

// Local facts for the harness. No credentials, request headers, or prompt content.
export function recordRoute(session: string | null | undefined, provider: string, model: string | null,
  account?: string | null, organization?: string | null, root = CLAUDE_LOCAL, prefix?: PrefixReceipt) {
  if (!session || !model || session.startsWith('anon-')) return
  try {
    const dir = join(root, 'served-routes')
    const file = join(dir, createHash('sha256').update(session).digest('hex') + '.json')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = file + '.' + process.pid + '.tmp'
    writeFileSync(tmp, JSON.stringify({ at: Date.now(), provider, model, account, organization, prefix }), { mode: 0o600 })
    renameSync(tmp, file)
  } catch { /* diagnostic failure must not interrupt a response */ }
}
