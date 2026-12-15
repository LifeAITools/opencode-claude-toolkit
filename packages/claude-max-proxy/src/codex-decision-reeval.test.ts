/**
 * Автономный стенд переоценки остановленного назначения (1a10fb50/c0a94d7d). Только синтетика; рабочий путь
 * codex-decisions.ts не меняется. Проверяется контракт: кто, при какой связке, с каким доказательством и с какой
 * оценкой может получить повторную оценку — и что каждая подмена, неизвестность и поздняя смена запрещают её.
 */
import { describe, expect, test } from 'bun:test'
import {
  reevaluateDecision,
  type AttemptState, type AssignmentBinding, type ExpiredDecision, type Operator,
  type OwnerSendRecord, type ReevalInput,
} from './codex-decision-reeval.js'

const NOW = 1_800_000_000_000
const binding = (o: Partial<AssignmentBinding> = {}): AssignmentBinding =>
  ({ assignmentId: 'a-1', sessionId: 's-1', attemptId: 't-1', decisionId: 'd-1', arm: 'shared', ...o })
const decision = (o: Partial<ExpiredDecision> = {}): ExpiredDecision =>
  ({ binding: binding(), at: NOW - 600_000, expiresAt: NOW - 300_000, state: 'expired', ...o })
const operator = (o: Partial<Operator> = {}): Operator => ({ memberId: 'm-1', ownerOf: 'm-1', verified: true, ...o })
const ownerRecord = (o: Partial<OwnerSendRecord> = {}): OwnerSendRecord =>
  ({ by: 'm-1', at: NOW - 200_000, assignmentId: 'a-1', attemptId: 't-1', evidence: 'owner',
    attemptFinishedBeforeSend: true, cannotSendAgain: true, ...o })
const attempt = (o: Partial<AttemptState> = {}): AttemptState =>
  ({ attemptId: 't-1', state: 'finished-before-send', receiptId: null, changedAt: NOW - 400_000, ...o })
const run = (o: Partial<ReevalInput> = {}): ReevalInput => ({
  now: NOW, operator: operator(), request: binding(), decision: decision(), ownerRecord: ownerRecord(),
  attempt: attempt(), previous: null, input: { inputTokens: 50_000, fingerprint: 'fp-a', offeredCacheDiscount: 0.9 }, ...o,
})

describe('переоценка разрешена только при полном доказательстве', () => {
  test('владелец, та же связка, истёкшее решение и положительная запись — оценка полного входа', () => {
    const v = reevaluateDecision(run())
    expect(v.verdict).toBe('re-evaluate')
    expect(v.estimate).toEqual({ inputTokens: 50_000, cacheDiscount: 0, fingerprint: 'fp-a' })
    expect(v.estimate?.cacheDiscount).toBe(0)          // предложенная скидка 0.9 НЕ применена
    expect(v.permission).toBe(false)                   // это не разрешение
    expect(v.cardCreated).toBe(false)                  // и не карточка
    expect(v.reasons.length).toBeGreaterThan(0)
  })

  test('повтор той же связки: возвращает ТОЛЬКО прежний подтверждённый результат', () => {
    const prev = { request: binding(), verdict: 're-evaluate' as const,
      estimate: { inputTokens: 123, cacheDiscount: 0 as const, fingerprint: 'fp-a' }, confirmed: true, at: NOW - 200_000 }
    const v = reevaluateDecision(run({ previous: prev, input: { inputTokens: 123, fingerprint: 'fp-a' } }))
    expect(v.verdict).toBe('repeat')
    expect(v.estimate).toEqual({ inputTokens: 123, cacheDiscount: 0, fingerprint: 'fp-a' })
    expect(v.permission).toBe(false)
    expect(v.cardCreated).toBe(false)
  })

  test('повтор НЕ обходит обязательные проверки: нет записи владельца или поздний sent с квитанцией — отказ', () => {
    const prev = { request: binding(), verdict: 're-evaluate' as const,
      estimate: { inputTokens: 123, cacheDiscount: 0 as const, fingerprint: 'fp-a' }, confirmed: true, at: NOW - 200_000 }
    const noOwner = reevaluateDecision(run({ previous: prev, ownerRecord: null, input: { inputTokens: 123, fingerprint: 'fp-a' } }))
    expect(noOwner.verdict).toBe('refused')
    expect(noOwner.estimate).toBeNull()
    const lateSent = reevaluateDecision(run({ previous: prev, attempt: attempt({ state: 'sent', receiptId: 'rcpt-1' }), input: { inputTokens: 123, fingerprint: 'fp-a' } }))
    expect(lateSent.verdict).toBe('refused')
    expect(lateSent.estimate).toBeNull()
    const unknown = reevaluateDecision(run({ previous: prev, attempt: attempt({ state: 'unknown', receiptId: null }), input: { inputTokens: 123, fingerprint: 'fp-a' } }))
    expect(unknown.verdict).toBe('refused')
    expect(unknown.estimate).toBeNull()
  })

  test('изменившийся вход не повторяется прежней оценкой', () => {
    const prev = { request: binding(), verdict: 're-evaluate' as const,
      estimate: { inputTokens: 123, cacheDiscount: 0 as const, fingerprint: 'fp-a' }, confirmed: true, at: NOW - 200_000 }
    const v = reevaluateDecision(run({ previous: prev, input: { inputTokens: 1, fingerprint: 'fp-a' } }))
    expect(v.verdict).toBe('refused')
    expect(v.estimate).toBeNull()
    expect(v.reasons.join(' ')).toContain('вход изменился')
  })

  test('неподтверждённый или отклонённый прежний результат повтором не становится', () => {
    const refusedPrev = { request: binding(), verdict: 'refused' as const, estimate: null, confirmed: true, at: NOW - 200_000 }
    const unconfirmed = { request: binding(), verdict: 're-evaluate' as const,
      estimate: { inputTokens: 123, cacheDiscount: 0 as const, fingerprint: 'fp-a' }, confirmed: false, at: NOW - 200_000 }
    expect(reevaluateDecision(run({ previous: refusedPrev, input: { inputTokens: 123, fingerprint: 'fp-a' } })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ previous: unconfirmed, input: { inputTokens: 123, fingerprint: 'fp-a' } })).verdict).toBe('refused')
  })

  test('та же заявка с другой связкой — конфликт, а не повтор', () => {
    const prev = { request: binding({ attemptId: 't-2' }), verdict: 're-evaluate' as const,
      estimate: { inputTokens: 123, cacheDiscount: 0 as const, fingerprint: 'fp-a' }, confirmed: true, at: NOW - 200_000 }
    expect(reevaluateDecision(run({ previous: prev, input: { inputTokens: 123, fingerprint: 'fp-a' } })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ previous: prev, input: { inputTokens: 123, fingerprint: 'fp-a' } })).reasons.join(' ')).toContain('конфликт')
  })

  test('запись владельца и состояние попытки обязаны относиться к ТОЙ ЖЕ попытке и назначению', () => {
    expect(reevaluateDecision(run({ attempt: attempt({ attemptId: 't-2' }) })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ ownerRecord: ownerRecord({ attemptId: 't-2' }) })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ ownerRecord: ownerRecord({ assignmentId: 'a-2' }) })).verdict).toBe('refused')
  })

  test('оператор — не подтверждённый владелец отправки', () => {
    expect(reevaluateDecision(run({ operator: operator({ ownerOf: 'm-2' }) })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ operator: operator({ verified: false }) })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ operator: operator({ ownerOf: null }) })).verdict).toBe('refused')
  })

  test('связка не та: любое поле назначения, сессии, попытки, решения или руки', () => {
    for (const b of [binding({ sessionId: 's-2' }), binding({ attemptId: 't-2' }), binding({ decisionId: 'd-2' }), binding({ arm: 'control' })])
      expect(reevaluateDecision(run({ request: b })).verdict).toBe('refused')
  })

  test('решение не истекло или ещё не в состоянии expired', () => {
    expect(reevaluateDecision(run({ decision: decision({ expiresAt: NOW + 1 }) })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ decision: decision({ state: 'armed' }) })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ decision: decision({ state: 'sending' }) })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ decision: decision({ state: 'uncertain' }) })).verdict).toBe('refused')
  })

  test('попытка могла уйти или её состояние неизвестно', () => {
    expect(reevaluateDecision(run({ attempt: attempt({ state: 'sent' }) })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ attempt: attempt({ receiptId: 'rcpt-1' }) })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ attempt: attempt({ state: 'unknown' }) })).verdict).toBe('refused')
  })

  test('поздняя смена состояния попытки после истечения решения запрещает продолжение', () => {
    const v = reevaluateDecision(run({ attempt: attempt({ changedAt: NOW - 300_000 + 1 }) }))
    expect(v.verdict).toBe('refused')
    expect(v.reasons.join(' ')).toContain('поздняя смена')
  })

  test('нет записи владельца: ни отсутствие квитанции, ни молчание, ни флаг карточки не доказательство', () => {
    expect(reevaluateDecision(run({ ownerRecord: null })).verdict).toBe('refused')
    for (const evidence of ['receipt-absent', 'silence', 'request-sent-false', 'card'] as const) {
      const v = reevaluateDecision(run({ ownerRecord: ownerRecord({ evidence }) }))
      expect(v.verdict).toBe('refused')
      expect(v.reasons.length).toBe(1)
    }
  })

  test('запись сделана не владельцем или вне окна решения', () => {
    expect(reevaluateDecision(run({ ownerRecord: ownerRecord({ by: 'm-2' }) })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ ownerRecord: ownerRecord({ at: NOW - 700_000 }) })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ ownerRecord: ownerRecord({ at: NOW + 1 }) })).verdict).toBe('refused')
  })

  test('владелец обязан подтвердить ОБА условия: завершено до отправки и больше не уйдёт', () => {
    expect(reevaluateDecision(run({ ownerRecord: ownerRecord({ attemptFinishedBeforeSend: false }) })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ ownerRecord: ownerRecord({ cannotSendAgain: false }) })).verdict).toBe('refused')
  })

  test('неизвестный вид свидетельства или строгие признаки не подтверждены — отказ, а не оценка', () => {
    const unknown = reevaluateDecision(run({ ownerRecord: ownerRecord({ evidence: 'unknown' as never }) }))
    expect(unknown.verdict).toBe('refused')
    expect(unknown.estimate).toBeNull()
    expect(unknown.reasons.join(' ')).toContain('неизвестный вид свидетельства')
    // Строгое подтверждение: не булево — не подтверждение.
    expect(reevaluateDecision(run({ ownerRecord: ownerRecord({ attemptFinishedBeforeSend: 'true' as never }) })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ ownerRecord: ownerRecord({ cannotSendAgain: 1 as never }) })).verdict).toBe('refused')
  })

  test('пустые идентификаторы и неверные типы не дают оценки', () => {
    expect(reevaluateDecision(run({ request: binding({ assignmentId: '  ' }) })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ attempt: attempt({ attemptId: '' }) })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ ownerRecord: ownerRecord({ attemptId: '' }) })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ attempt: attempt({ state: 'bogus' as never }) })).verdict).toBe('refused')
  })

  test('противоречивые времена не дают оценки', () => {
    expect(reevaluateDecision(run({ decision: decision({ at: NOW - 100_000, expiresAt: NOW - 300_000 }) })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ decision: decision({ at: NOW + 1 }) })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ attempt: attempt({ changedAt: NOW + 1 }) })).verdict).toBe('refused')
  })

  test('повтор сверяется по отпечатку входа, а не только по числу токенов', () => {
    const prev = { request: binding(), verdict: 're-evaluate' as const,
      estimate: { inputTokens: 123, cacheDiscount: 0 as const, fingerprint: 'fp-a' }, confirmed: true, at: NOW - 200_000 }
    const sameLengthOtherInput = reevaluateDecision(run({ previous: prev, input: { inputTokens: 123, fingerprint: 'fp-b' } }))
    expect(sameLengthOtherInput.verdict).toBe('refused')
    expect(sameLengthOtherInput.estimate).toBeNull()
    expect(reevaluateDecision(run({ input: { inputTokens: 50_000, fingerprint: '' } })).verdict).toBe('refused')
  })

  test('строгое логическое подтверждение: operator.verified и previous.confirmed строками не считаются', () => {
    const v = reevaluateDecision(run({ operator: operator({ verified: 'false' as never }) }))
    expect(v.verdict).toBe('refused')
    expect(v.estimate).toBeNull()
    expect(reevaluateDecision(run({ operator: operator({ verified: 1 as never }) })).verdict).toBe('refused')
    const prev = { request: binding(), verdict: 're-evaluate' as const,
      estimate: { inputTokens: 123, cacheDiscount: 0 as const, fingerprint: 'fp-a' }, confirmed: 'false' as never, at: NOW - 200_000 }
    const r = reevaluateDecision(run({ previous: prev, input: { inputTokens: 123, fingerprint: 'fp-a' } }))
    expect(r.verdict).toBe('refused')
    expect(r.estimate).toBeNull()
  })

  test('недостоверное время и неполная прежняя оценка не дают повтора', () => {
    const prev = { request: binding(), verdict: 're-evaluate' as const,
      estimate: { inputTokens: 123, cacheDiscount: 0 as const, fingerprint: 'fp-a' }, confirmed: true, at: NOW - 200_000 }
    for (const at of [Number.NaN, 1.5, NOW + 1, NOW - 700_000])
      expect(reevaluateDecision(run({ previous: { ...prev, at }, input: { inputTokens: 123, fingerprint: 'fp-a' } })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ previous: { ...prev, estimate: { inputTokens: 123, cacheDiscount: 0 as const, fingerprint: '' } }, input: { inputTokens: 123, fingerprint: 'fp-a' } })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ previous: { ...prev, estimate: { inputTokens: Number.NaN, cacheDiscount: 0 as const, fingerprint: 'fp-a' } }, input: { inputTokens: 123, fingerprint: 'fp-a' } })).verdict).toBe('refused')
  })

  test('недостоверные числа не дают ни оценки, ни разрешения', () => {
    expect(reevaluateDecision(run({ now: Number.NaN })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ decision: decision({ expiresAt: Number.NaN }) })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ attempt: attempt({ changedAt: 1.5 }) })).verdict).toBe('refused')
    expect(reevaluateDecision(run({ input: { inputTokens: Number.NaN, fingerprint: 'fp-a' } })).verdict).toBe('refused')
  })
})
