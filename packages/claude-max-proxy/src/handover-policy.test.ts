import { test, expect } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { policyReader } from './handover-policy.js'
import { modelFactsFor, withInputLimit } from '../../../src/model-facts.js'
test('live settings change the same session without restarting and survive invalid updates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'handover-'))
  const path = join(dir,'policy.json')
  const read = policyReader(path)
  const model = modelFactsFor('codex','gpt-6.3-astra')!
  const thresholds = () => withInputLimit(model, 920000, read().policy)
  try {
    expect(thresholds()).toMatchObject({checkpointAt:855600,handoverAt:874000})
    const update = (reminderPercent: number, percent = 95) => {
      writeFileSync(path+'.tmp',JSON.stringify({percent,minimumReserve:20000,reminderPercent}))
      renameSync(path+'.tmp',path)
    }
    update(3)
    expect(thresholds().checkpointAt).toBe(846400)
    update(2, 96)
    expect(read().stale).toBe(true)
    update(96)
    expect(read().stale).toBe(true)
    expect(thresholds().checkpointAt).toBe(846400)
    writeFileSync(path,'{')
    expect(thresholds().checkpointAt).toBe(846400)
    update(2)
    expect(read().stale).toBe(false)
    expect(thresholds().checkpointAt).toBe(855600)
  } finally { rmSync(dir,{recursive:true,force:true}) }
})
