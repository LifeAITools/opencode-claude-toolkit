import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { COLD_IDLE_MS } from './codex-cold-guard.js'

// One confirmed body per active session. Independent of rotating diagnostics.
// Reading it never renews its lease. The timestamp is the completion time.
export class ActiveBytes {
  constructor(private dir: string, private now = Date.now) {}

  confirm(session: string, raw: Buffer) {
    const id = createHash('sha256').update(session).digest('hex')
    mkdirSync(this.dir, { mode: 0o700, recursive: true })
    const tmp = join(this.dir, id + '.' + randomUUID() + '.tmp')
    try {
      writeFileSync(tmp, raw, { mode: 0o600, flag: 'wx' })
      const at = this.now() / 1000
      utimesSync(tmp, at, at)
      renameSync(tmp, join(this.dir, id))
      return id
    } catch (e) {
      try { unlinkSync(tmp) } catch {}
      throw e
    }
  }

  read(id: string) {
    if (!/^[a-f0-9]{64}$/.test(id)) return
    const file = join(this.dir, id)
    try {
      if (this.now() - Math.round(statSync(file).mtimeMs) >= COLD_IDLE_MS) return
      return readFileSync(file)
    } catch { return }
  }

  sweep() {
    let names: string[]
    try { names = readdirSync(this.dir) } catch { return }
    for (const name of names) {
      if (!/^[a-f0-9]{64}(?:\.[a-f0-9-]{36}\.tmp)?$/.test(name)) continue
      const file = join(this.dir, name)
      try {
        if (this.now() - Math.round(statSync(file).mtimeMs) >= COLD_IDLE_MS) unlinkSync(file)
      } catch { /* Retry at next sweep. */ }
    }
  }
}
