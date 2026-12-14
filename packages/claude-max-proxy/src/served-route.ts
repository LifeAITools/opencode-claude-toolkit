import { createHash } from 'node:crypto'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CLAUDE_LOCAL } from './quota-paths.js'

// Local facts for the harness. No credentials, request headers, or prompt content.
export function recordRoute(session: string | null | undefined, provider: string, model: string | null,
  account?: string | null, organization?: string | null, root = CLAUDE_LOCAL) {
  if (!session || !model || session.startsWith('anon-')) return
  try {
    const dir = join(root, 'served-routes')
    const file = join(dir, createHash('sha256').update(session).digest('hex') + '.json')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = file + '.' + process.pid + '.tmp'
    writeFileSync(tmp, JSON.stringify({ at: Date.now(), provider, model, account, organization }), { mode: 0o600 })
    renameSync(tmp, file)
  } catch { /* diagnostic failure must not interrupt a response */ }
}
