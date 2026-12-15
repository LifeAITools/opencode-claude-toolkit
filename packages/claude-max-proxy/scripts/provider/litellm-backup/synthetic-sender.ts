// Offline fixture c203ca75/24203faf. No production paths, archive or network.
import { createHash } from 'node:crypto'
import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'

const digest = (s: string) => createHash('sha256').update(s).digest('hex')
export const expected = { runId: 'test-run-002', archiveId: 'test-archive-002' }
export function fixture(conflict = false) {
  const snapshot = {
    snapshotId: 'test-snapshot-002',
    schema: 'VerificationToken(id:int);SpendLogs(id:int,startTime:timestamptz)',
    constraints: 'VerificationToken:pk(id);SpendLogs:pk(id),notnull(startTime)',
    VerificationToken: [[1], [2]],
    SpendLogs: [[1, '2026-12-15T13:00:00+02:00'], [2, conflict ? '2026-12-15T16:00:00+02:00' : '2026-12-15T15:00:00+02:00'], [3, '2026-12-15T14:00:00+02:00']] as [number,string][],
  }
  const raw = JSON.stringify(snapshot)
  const manifest = {
    version: 1, ...expected, sha256: digest(raw), bytes: Buffer.byteLength(raw),
    snapshotId: snapshot.snapshotId, schemaHash: digest(snapshot.schema), constraintsHash: digest(snapshot.constraints),
    verificationTokenCount: snapshot.VerificationToken.length, spendLogsCount: snapshot.SpendLogs.length,
    maxStartTime: snapshot.SpendLogs.map(([,t]) => t).sort((a,b) => Date.parse(b) - Date.parse(a))[0] ?? null,
  }
  return { raw, manifest }
}

if (import.meta.main) {
  const [dir, action] = process.argv.slice(2)
  if (!dir || !action || !['before','after','repeat','conflict','inspect'].includes(action) ||
      realpathSync(dir) !== dir || !dir.startsWith(join(realpathSync(tmpdir()), 'litellm-fixture-')) ||
      !/^litellm-fixture-[a-zA-Z0-9]+$/.test(dir.split('/').at(-1)!)) throw Error('expected isolated test directory and action')
  const db = new Database(join(dir, 'sender.sqlite'))
  db.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS sent(run TEXT, archive TEXT, payload TEXT NOT NULL, PRIMARY KEY(run,archive))')
  const {runId, archiveId} = expected
  const lookup = () => db.query('SELECT payload FROM sent WHERE run=? AND archive=?').get(runId,archiveId) as {payload:string}|null
  if (action === 'inspect') {
    console.log(lookup()?.payload ?? 'null')
  } else {
    const payload = JSON.stringify(fixture(action === 'conflict'))
    db.exec('BEGIN IMMEDIATE')
    const old = lookup()
    const conflicting = payload !== (old?.payload ?? JSON.stringify(fixture()))
    if (!old && !conflicting) db.run('INSERT INTO sent VALUES (?,?,?)',[runId,archiveId,payload])
    if (action === 'before') process.exit(41)
    db.exec('COMMIT')
    if (action === 'after') process.exit(42)
    console.log(conflicting ? 'conflict' : old ? 'repeat' : 'prepared')
  }
  db.close()
}
