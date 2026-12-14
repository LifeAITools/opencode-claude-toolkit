import { expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ActiveBytes } from './codex-active-bytes.js'
import { COLD_IDLE_MS } from './codex-cold-guard.js'
import { matchCapture, sha256Bytes } from './codex-bytes.js'

test('latest active bytes survive restart and dump rotation, renewed only by confirmation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'active-'))
  let now = Date.now()
  const clock = () => now
  const body = { model:'sol', input:[{text:'пример'}], max_output_tokens:1, stream:true }
  const raw = Buffer.from(JSON.stringify(body))
  const id = new ActiveBytes(dir,clock).confirm('a',raw)
  const ref = { file:'rotated',active:id,sha256:sha256Bytes(raw) }
  const restored = new ActiveBytes(dir,clock)
  expect(statSync(join(dir,id)).mode & 0o777).toBe(0o600)
  now += COLD_IDLE_MS - 1
  expect(matchCapture(ref,raw,body,restored)?.wirePrefixBytes).toBe(raw.length)
  expect(restored.confirm('a',raw)).toBe(id)
  now += COLD_IDLE_MS - 1
  restored.sweep()
  expect(restored.read(id)?.equals(raw)).toBe(true)
  now += 1
  expect(restored.read(id)).toBeUndefined()
  restored.sweep()
  expect(readdirSync(dir)).toHaveLength(0)
})
