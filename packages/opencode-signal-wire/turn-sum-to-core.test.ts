/**
 * Сумма хода opencode доходит до ЯДРА так, как ядро её читает (задача 2d1b3688).
 *
 * Проверяется стык, а не копилка (она — в turn-usage.test.ts): какое событие `session.idle` адаптер отдаёт ядру.
 * Имена полей и объявление `turnUsageScope:'turn'` взяты из договора ядра (harness-adapter-contract.md § «Запись
 * хода») и повторены здесь буквально: ядро читает их по этим именам и без объявления записи не пишет.
 * `turnRecordOf` ядра не входит в его публичный интерфейс (в установленной 0.50.65 его и нет), поэтому здесь
 * сверяется ровно то, что отдаёт адаптер. Совместная проверка с настоящей записью — отдельным шагом с владельцем ядра.
 */
import { describe, expect, test } from 'bun:test'
import { SignalWire } from './signal-wire'
import { stepFromMessageEvent, TurnUsageTracker } from './turn-usage'

process.env.SW_EXEC_OFF = '1'

const msg = (id: string, tokens: any, completed: number | null): any => ({
  type: 'message.updated',
  properties: { info: { id, role: 'assistant', sessionID: 'ses_t', tokens, time: { created: 1, ...(completed == null ? {} : { completed }) } } },
})
const tok = (i: number, o: number, r: number, w: number) => ({ input: i, output: o, reasoning: 0, cache: { read: r, write: w } })

const FIELDS = ['turnSumInputTokens', 'turnSumOutputTokens', 'turnSumCacheReadTokens', 'turnSumCacheWriteTokens'] as const
/** То, что ядро требует от события, чтобы записать ход (turn-record.ts: turnRecordOf), без его кода. */
const coreWouldRecord = (e: any): { ok: true; turn: { at: string; in: number; out: number; cacheRead: number; cacheWrite: number } } | { ok: false } => {
  const rm = e.runtimeMeta ?? {}
  if (e.type !== 'session.idle' || rm.turnUsageScope !== 'turn') return { ok: false }
  if (!FIELDS.every(f => typeof rm[f] === 'number' && rm[f] >= 0)) return { ok: false }
  return { ok: true, turn: { at: new Date(e.timestamp).toISOString(), in: rm.turnSumInputTokens, out: rm.turnSumOutputTokens, cacheRead: rm.turnSumCacheReadTokens, cacheWrite: rm.turnSumCacheWriteTokens } }
}

/** Ровно то, что делает plugin.ts на session.idle. */
async function idleAsAdapterBuildsIt(sw: SignalWire, tr: TurnUsageTracker): Promise<any> {
  const sum = tr.sum('ses_t')
  if (sum.ok) sw.declareTurnSum(sum)
  const event: any = { source: 'plugin', type: 'session.idle', sessionId: 'ses_t', timestamp: sum.ok ? sum.endedAt : Date.now(), payload: {} }
  await sw.evaluateHook(event)
  return event
}
const track = (tr: TurnUsageTracker, e: any) => { const s = stepFromMessageEvent(e); if (s) tr.observe(s.sessionId, s.messageId, s.step) }

describe('opencode → ядро: запись хода', () => {
  test('многошаговый ход: ядро читает ОДНУ полную запись с наблюдаемым временем конца', async () => {
    const sw = new SignalWire({ serverUrl: 'http://127.0.0.1:0', sessionId: 'ses_t', rulesPath: undefined as any, platform: 'opencode' } as any)
    const tr = new TurnUsageTracker(); tr.begin('ses_t')
    track(tr, msg('m1', tok(1000, 100, 50_000, 10), 1_797_077_000_000))
    track(tr, msg('m2', tok(500, 700, 60_000, 0), 1_797_077_030_000))
    track(tr, msg('m2', tok(500, 700, 60_000, 0), 1_797_077_030_000))   // повтор того же обновления
    const r = coreWouldRecord(await idleAsAdapterBuildsIt(sw, tr))
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.turn).toEqual({ at: new Date(1_797_077_030_000).toISOString(), in: 1500, out: 800, cacheRead: 110_000, cacheWrite: 10 })
  })

  test('нет полной суммы (шаг не закончен): ядро запись НЕ пишет и называет причину', async () => {
    const sw = new SignalWire({ serverUrl: 'http://127.0.0.1:0', sessionId: 'ses_t', rulesPath: undefined as any, platform: 'opencode' } as any)
    const tr = new TurnUsageTracker(); tr.begin('ses_t')
    track(tr, msg('m1', tok(1000, 100, 0, 0), 5))
    track(tr, msg('m2', tok(0, 0, 0, 0), null))
    const r = coreWouldRecord(await idleAsAdapterBuildsIt(sw, tr))
    expect(r.ok).toBe(false)
  })

  test('сумма живёт на ОДНО событие: следующий idle без новой суммы запись не даёт (нет удвоения)', async () => {
    const sw = new SignalWire({ serverUrl: 'http://127.0.0.1:0', sessionId: 'ses_t', rulesPath: undefined as any, platform: 'opencode' } as any)
    const tr = new TurnUsageTracker(); tr.begin('ses_t')
    track(tr, msg('m1', tok(10, 1, 0, 0), 7))
    expect(coreWouldRecord(await idleAsAdapterBuildsIt(sw, tr)).ok).toBe(true)
    const again: any = { source: 'plugin', type: 'session.idle', sessionId: 'ses_t', timestamp: Date.now(), payload: {} }
    await sw.evaluateHook(again)
    expect(coreWouldRecord(again).ok).toBe(false)
  })
})
