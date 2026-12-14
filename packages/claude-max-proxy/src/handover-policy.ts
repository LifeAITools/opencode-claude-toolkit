import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { HANDOVER_POLICY, type HandoverPolicy, type ModelFacts, withInputLimit } from '../../../src/model-facts.js'
import { CLAUDE_LOCAL } from './quota-paths.js'

export function policyReader(path: string) {
  let last: HandoverPolicy = HANDOVER_POLICY
  let previous: string | undefined
  let invalid = false
  return () => {
    try {
      // Tiny file. Check contents so even same-size atomic replacements on
      // coarse timestamp filesystems become visible on the next lookup.
      const raw = readFileSync(path, 'utf8')
      if (raw !== previous) {
        const value = JSON.parse(raw)
        const { percent, minimumReserve, reminderPercent } = value
        if (Object.keys(value).length !== 3 ||
            !Number.isInteger(percent) || percent <= 0 || percent > 95 ||
            !Number.isSafeInteger(minimumReserve) || minimumReserve < 1 ||
            !Number.isInteger(reminderPercent) || reminderPercent <= 0 || reminderPercent >= percent)
          throw Error('invalid handover policy')
        last = Object.freeze({ percent, minimumReserve, reminderPercent })
        previous = raw
      }
      invalid = false
    } catch (e: any) {
      if (previous !== undefined || e?.code !== 'ENOENT') {
        if (!invalid) console.warn('Invalid or missing model-handover.json, retaining last valid policy')
        invalid = true
      }
    }
    return { policy: last, stale: invalid }
  }
}

export const handoverPolicy = policyReader(join(CLAUDE_LOCAL, 'model-handover.json'))
export function applyPolicy<T extends {modelFacts?: ModelFacts | null}>(facts: T) {
  const { policy, stale } = handoverPolicy()
  const model = facts.modelFacts
  return { ...facts, ...(model ? { modelFacts: withInputLimit(model, model.routeMaxInput ?? null, policy) } : {}),
    handoverPolicy: policy, policyStale: stale }
}
