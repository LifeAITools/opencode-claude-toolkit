/**
 * Стык «событие v2 → перевод в v1 → копилка суммы хода» (задача 2d1b3688; найден владельцем ядра 12.12.2026).
 *
 * 🔴 ЧЕМ КУПЛЕНО. `session.step.ended` переводился в `message.updated` БЕЗ `info.id`, а разбор шага
 * (`stepFromMessageEvent`) молча отбрасывает сообщение без id. Итог: под v2 ни один шаг не попадал в копилку,
 * сумма хода не объявлялась НИКОГДА, и ничего об этом не сообщало (TURN_SUM_NOT_DECLARED с причиной no_steps
 * читался как «ход без шагов»). Тест гоняет настоящий путь: v2-событие → translateV2Event → stepFromMessageEvent
 * → TurnUsageTracker, и требует полную сумму из ВСЕХ шагов хода.
 */
import { describe, test, expect } from 'bun:test'
import { createV2TranslateState, translateV2Event } from './plugin-v2'
import { stepFromMessageEvent, TurnUsageTracker } from './turn-usage'

const SID = 'ses_abc'
const started = (model = 'lat-standard') => ({ type: 'session.step.started', data: { sessionID: SID, model: { id: model, providerID: 'kiberos-go' } } })
const ended = (id: string | undefined, tokens: any, created: number) => ({
  type: 'session.step.ended', created,
  data: { sessionID: SID, ...(id ? { assistantMessageID: id } : {}), tokens },
})

function feed(tracker: TurnUsageTracker, state: ReturnType<typeof createV2TranslateState>, ev: any) {
  for (const v1 of translateV2Event(ev, state)) {
    const s = stepFromMessageEvent(v1)
    if (s) tracker.observe(s.sessionId, s.messageId, s.step)
  }
}

describe('v2 session.step.ended → сумма хода', () => {
  test('три шага хода дают ПОЛНУЮ сумму с наибольшим временем конца', () => {
    const state = createV2TranslateState(); const t = new TurnUsageTracker(); t.begin(SID)
    feed(t, state, started())
    feed(t, state, ended('msg_1', { input: 100, output: 10, reasoning: 0, cache: { read: 1000, write: 5 } }, 1000))
    feed(t, state, started())
    feed(t, state, ended('msg_2', { input: 200, output: 20, reasoning: 0, cache: { read: 2000, write: 0 } }, 2000))
    feed(t, state, started())
    feed(t, state, ended('msg_3', { input: 50, output: 5, reasoning: 0, cache: { read: 3000, write: 1 } }, 3000))
    expect(t.sum(SID)).toEqual({ ok: true, input: 350, output: 35, cacheRead: 6000, cacheWrite: 6, endedAt: 3000, steps: 3 })
  })

  test('повтор того же шага ЗАМЕНЯЕТ запись, число не удваивается', () => {
    const state = createV2TranslateState(); const t = new TurnUsageTracker(); t.begin(SID)
    feed(t, state, started())
    const ev = ended('msg_1', { input: 100, output: 10, cache: { read: 0, write: 0 } }, 1000)
    feed(t, state, ev); feed(t, state, ev)
    expect(t.sum(SID)).toMatchObject({ ok: true, input: 100, steps: 1 })
  })

  test('нет assistantMessageID → шаг НЕ принимается (ключ не выдумываем), сумма не объявляется', () => {
    const state = createV2TranslateState(); const t = new TurnUsageTracker(); t.begin(SID)
    feed(t, state, started())
    feed(t, state, ended(undefined, { input: 100, output: 10, cache: { read: 0, write: 0 } }, 1000))
    expect(t.sum(SID)).toEqual({ ok: false, why: 'no_steps' })
  })

  test('шаг без токенов делает сумму неполной, а не нулевой', () => {
    const state = createV2TranslateState(); const t = new TurnUsageTracker(); t.begin(SID)
    feed(t, state, started())
    feed(t, state, ended('msg_1', { input: 100, output: 10, cache: { read: 0, write: 0 } }, 1000))
    feed(t, state, ended('msg_2', undefined, 2000))
    expect(t.sum(SID)).toEqual({ ok: false, why: 'step_without_usage' })
  })
})
