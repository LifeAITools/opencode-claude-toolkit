/**
 * Сторож зависших слотов OpenDesign (05.12.2026).
 *
 * Случай: с ~23:19Z все 48 слотов были заняты без живых вызовов под ними — вызов взял слот и
 * не отдал (ни ответа, ни обрыва), а каждый новый ждал 30 с и получал 503 «Slot guard».
 * Слот, который никто не вернул, не освободит никто, кроме сторожа.
 */
import { describe, test, expect, beforeEach } from 'bun:test'
import {
  tryAcquireOdSlot, type ReleaseFn, acquireOdSlot, sweepStuckOdSlots, resetOdSlotsForTest, odSlotSnapshot, odSlotCap,
} from '../src/modules/open-design-door.js'

beforeEach(() => resetOdSlotsForTest())

describe('sweepStuckOdSlots', () => {
  test('слот, занятый дольше предела, освобождается принудительно и называет сессию и срок', () => {
    const t0 = Date.now()
    const rel = tryAcquireOdSlot('a@x', 'session-stuck')
    expect(rel).not.toBeNull()
    // моложе предела — не трогаем
    expect(sweepStuckOdSlots(t0 + 5 * 60_000, 20 * 60_000)).toEqual([])
    expect(odSlotSnapshot().accounts['a@x']?.inFlight).toBe(1)
    // старше предела — освобождён, назван
    const freed = sweepStuckOdSlots(t0 + 21 * 60_000, 20 * 60_000)
    expect(freed.length).toBe(1)
    expect(freed[0]).toMatchObject({ account: 'a@x', sessionId: 'session-stuck' })
    expect(freed[0]!.heldMs).toBeGreaterThan(20 * 60_000)
    expect(odSlotSnapshot().accounts['a@x']).toBeUndefined()
  })

  test('освобождённый принудительно слот не освобождается второй раз, когда запоздалый вызов вернёт его сам', () => {
    const t0 = Date.now()
    const rel = tryAcquireOdSlot('a@x', 's1')!
    const other = tryAcquireOdSlot('a@x', 's2')!
    sweepStuckOdSlots(t0 + 25 * 60_000, 20 * 60_000)   // оба старше предела
    expect(odSlotSnapshot().accounts['a@x']).toBeUndefined()
    const again = tryAcquireOdSlot('a@x', 's3')!       // слот занят заново чужим вызовом
    rel(); other()                                     // запоздавшие release не должны отнять чужой слот
    expect(odSlotSnapshot().accounts['a@x']?.inFlight).toBe(1)
    again()
  })

  test('освобождение отдаёт слот ждущему в очереди (не теряет его)', async () => {
    const t0 = Date.now()
    for (let i = 0; i < odSlotCap(); i++) tryAcquireOdSlot('a@x', `s${i}`)
    expect(tryAcquireOdSlot('a@x', 'late')).toBeNull()
    const waiting = acquireOdSlot('a@x', { sessionId: 'waiter', model: 'm' })
    sweepStuckOdSlots(t0 + 30 * 60_000, 20 * 60_000)
    const rel = await waiting
    expect(typeof rel).toBe('function')
    expect(odSlotSnapshot().accounts['a@x']?.inFlight).toBe(1)   // ждущий занял освободившийся слот
    rel()
  })

  test('живые слоты моложе предела не трогаются', () => {
    const t0 = Date.now()
    tryAcquireOdSlot('a@x', 'live')
    tryAcquireOdSlot('b@x', 'live2')
    expect(sweepStuckOdSlots(t0 + 19 * 60_000, 20 * 60_000)).toEqual([])
    expect(odSlotSnapshot().accounts['a@x']?.inFlight).toBe(1)
    expect(odSlotSnapshot().accounts['b@x']?.inFlight).toBe(1)
  })

  // Замечание владельца dsh (05.12, tg 101221): «20 минут» должно быть про ТИШИНУ, а не про возраст слота.
  test('живой поток, который идёт дольше предела и присылает куски, слот не теряет', () => {
    const t0 = Date.now()
    const rel = tryAcquireOdSlot('a@x', 'long-live')! as ReleaseFn
    // куски идут каждые 5 минут; между отметкой и сторожем меньше предела
    const realNow = Date.now
    for (const m of [5, 10, 15, 20, 25]) {
      Date.now = () => t0 + m * 60_000
      rel.touch?.()
    }
    Date.now = realNow
    // 26 минут от взятия, но 1 минута от последнего куска
    expect(sweepStuckOdSlots(t0 + 26 * 60_000, 20 * 60_000)).toEqual([])
    expect(odSlotSnapshot().accounts['a@x']?.inFlight).toBe(1)
    // замолчал на 21 минуту после последнего куска — тогда забирается
    const freed = sweepStuckOdSlots(t0 + 25 * 60_000 + 21 * 60_000, 20 * 60_000)
    expect(freed.length).toBe(1)
    expect(freed[0]!.sessionId).toBe('long-live')
  })
})
