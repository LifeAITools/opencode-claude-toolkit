import { test, expect } from 'bun:test'
import { mkdtempSync, realpathSync, readdirSync, unlinkSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fixture } from './synthetic-sender'

test('synthetic sender preserves exactly one prepared payload over crashes and conflict', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'litellm-fixture-'))
  const run = (action: string, status = 0) => {
    const child = spawnSync(process.execPath, ['--no-env-file',join(import.meta.dir,'synthetic-sender.ts'),dir,action],
      { encoding:'utf8', timeout:3000, env:{ TMPDIR:realpathSync(tmpdir()) } })
    if (child.status !== status) throw Error(`${action}: ${child.status} ${child.stderr}`)
    return child.stdout.trim()
  }
  const expected = fixture()
  expect(expected.manifest).toEqual({version:1,runId:'test-run-002',archiveId:'test-archive-002',bytes:328,
    sha256:'e74949e8672fd8541ad24e4123b6b603541fa4b73d8d0d3d595ed9b7db104618',snapshotId:'test-snapshot-002',
    schemaHash:'ae066d7e96d892be61abb193d874be8ccc83705ddd852dc5aee5959216cda22d',
    constraintsHash:'99a14e6bee38efd78e164ebb2a36d1eb80585d1ccdcae46a36eefe944e7d049c',
    verificationTokenCount:2,spendLogsCount:3,maxStartTime:'2026-12-15T15:00:00+02:00'})
  expect(fixture(true).manifest.bytes).toBe(expected.manifest.bytes)
  expect(fixture(true).manifest.sha256).not.toBe(expected.manifest.sha256)
  expect(run('conflict')).toBe('conflict')
  run('before',41)
  expect(run('inspect')).toBe('null')
  run('after',42)
  expect(run('inspect')).toBe(JSON.stringify(expected))
  expect(run('repeat')).toBe('repeat')
  expect(run('conflict')).toBe('conflict')
  expect(run('inspect')).toBe(JSON.stringify(expected))
  // Only the verified, reproducible test fixture is disposable.
  const db = join(dir,'sender.sqlite')
  expect(realpathSync(dir)).toBe(dir)
  expect(realpathSync(db)).toBe(db)
  expect(readdirSync(dir)).toEqual(['sender.sqlite'])
  unlinkSync(db)
  rmdirSync(dir)
})
