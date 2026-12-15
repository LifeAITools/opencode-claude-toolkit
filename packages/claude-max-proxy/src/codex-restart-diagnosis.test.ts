/**
 * Автономный стенд диагностики 06ee63ca: три ссылки (предшественник, эталон упаковщика, победитель), связка
 * самоперезапуска формы v1, учёт прогноза и фактического чтения. Только искусственные данные и существующий
 * механизм: SharedNameLoad, matchCapture, forecastBirth/reconcile, chooseCacheSessionHeader. Рабочий путь не меняется.
 */
import { describe, expect, test } from 'bun:test'
import type { BucketAudit } from './codex-cache-header.js'
import { chooseCacheSessionHeader } from './codex-cache-header.js'
import { COLD_IDLE_MS } from './codex-cold-guard.js'
import {
  accountAttempt, forecastFromSynthetic, runCodexSelection, sessionRef, verifyRestartLink,
  type RestartLinkInput, type SelectionSession, type SyntheticBody,
} from './codex-restart-diagnosis.js'

const NOW = 1_800_000_000_000
const PREFIX = 'shared:codex-mini:tools1'
const INSTR = 'instructions-' + 'i'.repeat(1800)
const TOOLS = [{ type: 'function', name: 'read_file', parameters: { p: 1 } }]
const SHARED = 'S'.repeat(4000)
const content = (texts: string[]): SyntheticBody => ({
  input: texts.map((t) => ({ role: 'user', content: t })), tools: TOOLS, instructions: INSTR, tool_choice: { type: 'auto' },
})
const session = (id: string, bucket: number, ageMs: number, o: Partial<SelectionSession> = {}): SelectionSession => ({
  sessionId: id, bucket, ageMs, accountHash: 'acc', trunk: 't1', ...o,
})
const select = (sessions: SelectionSession[], o: Partial<Parameters<typeof runCodexSelection>[0]> = {}) =>
  runCodexSelection({
    buckets: 2, cap: 5, namePrefix: PREFIX, current: content([SHARED, 'tail-current']), instructions: INSTR,
    accountHash: 'acc', now: NOW, sessions, ...o,
  })
const winnerBucket = (r: ReturnType<typeof runCodexSelection>) => r.references.winner.bucket

const link = (o: Partial<RestartLinkInput> = {}): RestartLinkInput => ({
  kind: 'fresh', choiceAt: NOW, confirmedAt: NOW - 10_000, source: 'synqtask+dsh', requestId: 'req-1',
  envelopeId: 'req-1', envelopeKind: 'request', memberId: 'm-1', binding: 'b-1', linkTiming: 'before-first-step',
  origin: { version: 1, requestedVia: 'self_restart', actorId: 'm-1', targetId: 'm-1', finishedSessionId: 'old-1' },
  currentSessionId: 'new-1', newSessionId: 'new-1', previous: null, ...o,
})

describe('связка самоперезапуска v1: подтверждение до выбора, а не объект в теле', () => {
  test('полная связка до выбора — confirmed, пара сессий возвращается целиком', () => {
    const e = verifyRestartLink(link())
    expect(e.status).toBe('confirmed')
    expect(e.pair).toEqual({ requestId: 'req-1', memberId: 'm-1', binding: 'b-1', finishedSessionId: 'old-1', newSessionId: 'new-1' })
  })

  test('обычный fresh без restartOrigin и resume — преемство не заявляется', () => {
    expect(verifyRestartLink(link({ origin: null })).status).toBe('absent')
    expect(verifyRestartLink(link({ kind: 'resume' })).status).toBe('not-applicable')
  })

  test('время связки NaN или дробное — недостоверно, а не подтверждено', () => {
    expect(verifyRestartLink(link({ confirmedAt: Number.NaN })).status).toBe('refused')
    expect(verifyRestartLink(link({ confirmedAt: 1.5 })).status).toBe('refused')
    expect(verifyRestartLink(link({ confirmedAt: -1 })).status).toBe('refused')
    expect(verifyRestartLink(link({ choiceAt: Number.NaN })).status).toBe('refused')
  })

  test('своевременность: только фиксация до первого шага и подтверждение до выбора', () => {
    expect(verifyRestartLink(link()).timeliness).toBe('timely')
    expect(verifyRestartLink(link({ linkTiming: 'after-first-step' })).status).toBe('late')
    expect(verifyRestartLink(link({ linkTiming: null })).status).toBe('unknown')
    expect(verifyRestartLink(link({ linkTiming: 'unknown' })).status).toBe('unknown')
    // Равные миллисекунды: DSH свидетельствует только свой порядок, момента выбора прокси у него нет.
    expect(verifyRestartLink(link({ confirmedAt: NOW, linkTiming: 'before-first-step' })).status).toBe('unknown')
    expect(verifyRestartLink(link({ confirmedAt: NOW, linkTiming: null })).status).toBe('unknown')
    expect(verifyRestartLink(link({ confirmedAt: NOW + 1, linkTiming: 'before-first-step' })).status).toBe('late')
  })

  test('повтор сохраняет исходный порядок и не улучшает его новыми часами', () => {
    const base = { requestId: 'req-1', memberId: 'm-1', binding: 'b-1', finishedSessionId: 'old-1', newSessionId: 'new-1' }
    const lateFirst = verifyRestartLink(link({ previous: { ...base, order: 'late' }, linkTiming: 'before-first-step' }))
    expect(lateFirst.status).toBe('repeat')
    expect(lateFirst.timeliness).toBe('late')
    const unknownFirst = verifyRestartLink(link({ previous: { ...base, order: 'unknown' }, linkTiming: 'before-first-step' }))
    expect(unknownFirst.timeliness).toBe('unknown')
    const timelyFirst = verifyRestartLink(link({ previous: { ...base, order: 'timely' }, linkTiming: 'after-first-step' }))
    expect(timelyFirst.timeliness).toBe('timely')
  })

  test('пустой или пробельный binding при прочих совпадениях — отказ без пары', () => {
    expect(verifyRestartLink(link({ binding: ' ' })).status).toBe('refused')
    expect(verifyRestartLink(link({ binding: ' ' })).pair).toBeNull()
    expect(verifyRestartLink(link({ binding: '' })).status).toBe('refused')
  })

  test('eventId при совпавшем ID — отказ, а не подтверждение', () => {
    const e = verifyRestartLink(link({ envelopeKind: 'event', envelopeId: 'req-1' }))
    expect(e.status).toBe('refused')
    expect(e.pair).toBeNull()
  })

  test('времена — только неотрицательные безопасные целые мс', () => {
    expect(verifyRestartLink(link({ confirmedAt: Number.MAX_SAFE_INTEGER + 1 })).status).toBe('refused')
    expect(verifyRestartLink(link({ choiceAt: Number.MAX_SAFE_INTEGER + 1 })).status).toBe('refused')
    expect(verifyRestartLink(link({ confirmedAt: -1 })).status).toBe('refused')
    expect(verifyRestartLink(link({ confirmedAt: 4.5 })).status).toBe('refused')
  })

  test('вид конверта обязателен и только request', () => {
    expect(verifyRestartLink(link({ envelopeKind: null as never })).status).toBe('refused')
    expect(verifyRestartLink(link({ envelopeKind: 'other' as never })).status).toBe('refused')
  })

  test('restartOrigin строго по v1: лишние поля, включая linkTiming, отвергаются', () => {
    const withTiming = { ...link().origin, linkTiming: 'before-first-step' } as never
    expect(verifyRestartLink(link({ origin: withTiming })).status).toBe('refused')
    const extra = { ...link().origin, note: 'x' } as never
    expect(verifyRestartLink(link({ origin: extra })).status).toBe('refused')
  })

  test('выданный результат заморожен: пара и вердикт не переписываются после проверки', () => {
    const e = verifyRestartLink(link())
    expect(Object.isFrozen(e)).toBe(true)
    expect(Object.isFrozen(e.pair)).toBe(true)
    expect(Reflect.set(e.pair as object, 'binding', 'other')).toBe(false)
    expect(e.pair?.binding).toBe('b-1')
  })

  test('объект в теле без удостоверенного источника — отказ, а не доказательство', () => {
    const e = verifyRestartLink(link({ source: 'body' }))
    expect(e.status).toBe('refused')
    expect(e.pair).toBeNull()
  })

  test('конверт: requestId как id конверта — норма, а eventId и чужой id — отказ', () => {
    // Контроллер передаёт requestId КАК id конверта (1e012d0f): это норма, не подмена.
    expect(verifyRestartLink(link({ envelopeId: 'req-1' })).status).toBe('confirmed')
    expect(verifyRestartLink(link({ envelopeKind: 'event' })).status).toBe('refused')
    expect(verifyRestartLink(link({ envelopeId: 'env-1' })).status).toBe('refused')
  })

  test('неполная, чужая и несменённая пара не понижается до обычного fresh', () => {
    expect(verifyRestartLink(link({ binding: null })).status).toBe('refused')
    expect(verifyRestartLink(link({ origin: { version: 1, requestedVia: 'self_restart', actorId: 'm-2', targetId: 'm-2', finishedSessionId: 'old-1' } })).status).toBe('refused')
    expect(verifyRestartLink(link({ origin: { version: 1, requestedVia: 'self_restart', actorId: 'm-1', targetId: 'm-1', finishedSessionId: 'new-1' } })).status).toBe('refused')
    expect(verifyRestartLink(link({ currentSessionId: 'other-1' })).status).toBe('refused')
  })

  test('позднее подтверждение не переписывает исходный выбор; повтор и конфликт различаются', () => {
    const late = verifyRestartLink(link({ confirmedAt: NOW + 10_000 }))
    expect(late.status).toBe('late')
    expect(late.pair).toBeNull()
    // Границы времени: ровно в момент выбора — равенство без свидетельства порядка, не подтверждаем.
    expect(verifyRestartLink(link({ confirmedAt: NOW })).status).toBe('unknown')
    expect(verifyRestartLink(link({ confirmedAt: NOW + 1 })).status).toBe('late')
    expect(verifyRestartLink(link({ confirmedAt: NOW - 1 })).status).toBe('confirmed')
    const prev = { requestId: 'req-1', memberId: 'm-1', binding: 'b-1', finishedSessionId: 'old-1', newSessionId: 'new-1', order: 'timely' as const }
    expect(verifyRestartLink(link({ previous: prev })).status).toBe('repeat')
    expect(verifyRestartLink(link({ previous: { ...prev, newSessionId: 'new-2' } })).status).toBe('conflict')
    expect(verifyRestartLink(link({ previous: { ...prev, binding: 'b-2' } })).status).toBe('conflict')
    expect(verifyRestartLink(link({ previous: { ...prev, memberId: 'm-2' } })).status).toBe('conflict')
    expect(verifyRestartLink(link({ previous: { ...prev, requestId: 'req-2' } })).status).toBe('confirmed')
  })
})

describe('три ссылки различаются: прежняя сессия, эталон упаковщика, победитель', () => {
  test('предшественник выиграл: ссылки совпали по сессии, но пришли из разных мест', () => {
    const pred = session('old-1', 1, 60_000, { body: content([SHARED, 'tail-current', 'q']), predecessor: true })
    const other = session('old-2', 0, 20_000, { body: content([SHARED]) })
    const r = select([pred, other], { lineage: { trunk: 't1', parent: sessionRef('old-1') } })
    expect(winnerBucket(r)).toBe(1)
    expect(r.references.predecessor).toEqual({ source: 'confirmed-link', sessionRef: sessionRef('old-1'), bucket: 1 })
    expect(r.references.packagerHint.parentRef).toBe(sessionRef('old-1'))
    expect(r.references.winner.sessionRef).toBe(sessionRef('old-1'))
    expect(r.references.winner.evidence).toBe('hash-only')
  })

  test('другой кандидат длиннее: победил не предшественник — и это видно по ссылкам', () => {
    const pred = session('old-1', 1, 60_000, { body: content([SHARED]), predecessor: true })
    const other = session('old-2', 0, 20_000, { body: content([SHARED, 'tail-current', 'q']) })
    const r = select([pred, other])
    expect(winnerBucket(r)).toBe(0)
    expect(r.references.predecessor.sessionRef).toBe(sessionRef('old-1'))
    expect(r.references.winner.sessionRef).toBe(sessionRef('old-2'))
  })

  test('равенство: подсказка parent решает в пользу прежней, без подсказки — свежесть', () => {
    const older = session('old-1', 1, 120_000, { body: content([SHARED, 'tail-current']), predecessor: true })
    const newer = session('old-2', 0, 20_000, { body: content([SHARED, 'tail-current']) })
    const withHint = select([older, newer], { lineage: { trunk: 't1', parent: sessionRef('old-1') } })
    expect(winnerBucket(withHint)).toBe(1)
    const withoutHint = select([older, newer])
    expect(winnerBucket(withoutHint)).toBe(0)
    // Связь с прежней сессией подтверждена, но подсказки упаковщика нет: победила свежесть, не преемство.
    expect(withoutHint.references.predecessor.source).toBe('confirmed-link')
    expect(withoutHint.references.packagerHint.parentRef).toBeNull()
  })

  test('поздняя связка: победитель есть, преемство не подтверждено', () => {
    const pred = session('old-1', 1, 60_000, { body: content([SHARED, 'tail-current', 'q']) })
    const late = verifyRestartLink(link({ confirmedAt: NOW + 10_000 }))
    const r = select([pred])
    expect(late.status).toBe('late')
    expect(r.references.winner.sessionRef).toBe(sessionRef('old-1'))
    expect(r.references.predecessor.source).toBe('unknown')
  })
})

describe('кандидаты: байты, нагрузка и причина исключения', () => {
  test('срок: старая сессия вообще не рассматривается', () => {
    const expired = session('old-1', 1, COLD_IDLE_MS + 1_000, { predecessor: true })
    const other = session('old-2', 0, 20_000, { body: content([SHARED, 'tail-current', 'q']) })
    const r = select([expired, other])
    expect(r.unconsidered.find((u) => u.sessionRef === sessionRef('old-1'))?.reason).toContain('expired')
    expect(winnerBucket(r)).toBe(0)
  })

  test('нет снимка: не «не сравнивали», а именно отсутствие свидетельства', () => {
    const noSnap = session('old-1', 1, 60_000, { predecessor: true })
    const r = select([noSnap])
    const c = r.candidates.find((x) => x.sessionRef === sessionRef('old-1'))
    expect(c?.compared).toBe(false)
    expect(c?.wirePrefixBytes).toBeUndefined()
    // Инструкции при этом сравниваются по отпечатку: свидетельства мало, и это видно.
    expect(c?.exact).toBe(true)
  })

  test('другая учётная запись — кандидат не рассматривается вовсе', () => {
    const foreign = session('old-1', 1, 20_000, { accountHash: 'other', body: content([SHARED, 'x']) })
    const own = session('old-2', 0, 20_000, { body: content([SHARED, 'tail-current', 'q']) })
    const r = select([foreign, own])
    expect(r.unconsidered.find((u) => u.sessionRef === sessionRef('old-1'))?.reason).toContain('other-account')
    expect(winnerBucket(r)).toBe(0)
  })

  test('нагрузка: перегруженное ведро исключено, а одобренное не перебивается повтором', () => {
    const heavy = Array.from({ length: 6 }, (_, i) => ({ bucket: 1, at: NOW - i * 5_000 }))
    const pred = session('old-1', 1, 60_000, { body: content([SHARED, 'tail-current', 'q']), predecessor: true })
    const light = session('old-2', 0, 60_000, { body: content([SHARED]) })
    const fresh = select([pred, light], { hits: heavy, cap: 2 })
    expect(fresh.selected).toBe(0)
    expect(fresh.candidates.find((c) => c.bucket === 1)?.reason).toContain('over-cap')
    const repeated = select([pred, light], { hits: heavy, cap: 2, approved: 1 })
    expect(repeated.selected).toBe(1)
    expect(repeated.candidates.find((c) => c.bucket === 0)?.reason).toContain('pinned')
  })

  test('пустой список кандидатов — обычный fresh: первое допустимое ведро, ссылки пусты', () => {
    const r = select([])
    expect(r.selected).toBe(0)
    expect(r.candidates).toEqual([])
    expect(r.references.predecessor.source).toBe('unknown')
    expect(r.references.winner.sessionRef).toBeNull()
  })

  test('прогноз отдельно от фактического чтения и ноль отдельно от отсутствия счётчика', () => {
    const placement: BucketAudit = {
      at: NOW, cap: 10, loads: [1], selected: 0, candidates: [],
      winner: { id: 'w', at: NOW - 30_000, sha256: 'x' },
      neighbour: { wirePrefixBytes: 4096, inputPrefixBytes: 2048, instructionPrefixBytes: 1800, sameInstructions: true },
    }
    const f = forecastFromSynthetic(
      'shared:gpt-6.3-astra:v3-0123456789abcdef01234567:0', placement, [{ role: 'user', content: 'x' }], 4096, 30_000, [],
    )
    expect(f?.read).toBe(15_000)
    const zero = accountAttempt(f, { forecastAttemptId: 'att-1', reportedAttemptId: 'att-1', counter: 'reported', actual: 0 })
    expect(zero.outcome).toBe('miss_with_overlap')
    expect(zero.zeroOrUnknown).toBe('zero')
    expect(zero.trustworthy).toBe(true)
    const missing = accountAttempt(f, { forecastAttemptId: 'att-1', reportedAttemptId: 'att-1', counter: 'missing', actual: null })
    expect(missing.outcome).toBe('unknown')
    expect(missing.zeroOrUnknown).toBe('unknown')
    expect(missing.trustworthy).toBe(false)
    const otherAttempt = accountAttempt(f, { forecastAttemptId: 'att-1', reportedAttemptId: 'att-2', counter: 'reported', actual: 0 })
    expect(otherAttempt.sameAttempt).toBe(false)
    expect(otherAttempt.trustworthy).toBe(false)
  })

  test('включённый прогноз не двигает выбор: наблюдения не вход выбора', () => {
    const pred = session('old-1', 1, 60_000, { body: content([SHARED, 'tail-current', 'q']) })
    const plain = select([pred])
    const withForecast = select([pred], { observations: [{ group: 'g', read: 0 }, { group: 'g', read: 500 }] })
    expect(withForecast.selected).toBe(plain.selected)
    expect(winnerBucket(withForecast)).toBe(winnerBucket(plain))
  })
})

describe('обычный старт и resume не получают признак самоперезапуска', () => {
  test('chooseCacheSessionHeader: рождённая после включения получает общее имя, resume — свой номер', () => {
    const shared = chooseCacheSessionHeader({ sessionId: 's-1', model: 'codex-mini', bornAfterEnable: true, approxTokens: 1000, percent: 100, toolsHash: 't' })
    expect(shared.arm).toBe('shared')
    expect(shared.value.startsWith('shared:codex-mini:t')).toBe(true)
    const resume = chooseCacheSessionHeader({ sessionId: 's-1', model: 'codex-mini', bornAfterEnable: false, approxTokens: 1000, percent: 100, toolsHash: 't' })
    expect(resume).toEqual({ value: 's-1', arm: 'off' })
  })
})
