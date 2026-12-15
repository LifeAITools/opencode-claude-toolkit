/**
 * Автономный стенд переоценки остановленного назначения после истечения решения — 15.12.2026, задача 1a10fb50,
 * договор стенда c0a94d7d (вход 0d6e0570/0d5910bd). Только синтетика: рабочий путь codex-decisions.ts, карточки,
 * лимиты и решения НЕ МЕНЯЮТСЯ; стенд проверяет контракт, а не реализует его.
 *
 * 🔴 ЧТО РАЗРЕШАЕТ ПОВТОРНУЮ ОЦЕНКУ (и только это вместе):
 *   1. оператор — подтверждённый владелец отправки (не «любой с доступом»);
 *   2. та же связка: назначение, сессия, попытка, истёкшее решение, рука — все пять полей совпадают;
 *   3. решение действительно истекло (состояние expired и срок в прошлом), а не «кажется остановленным»;
 *   4. попытка доказанно завершена ДО отправки и больше не может уйти — положительная запись владельца отправки;
 *   5. состояния попытки не менялись позже, чем истекло решение (поздняя смена — запрет).
 *
 * 🔴 ЧТО ДОКАЗАТЕЛЬСТВОМ НЕ ЯВЛЯЕТСЯ: отсутствие квитанции, молчание, один requestSent=false на старой карточке,
 * сама карточка как источник и «давно не было» — по c0a94d7d этого мало, и в стенде каждое даёт отдельный отказ.
 *
 * 🔴 ОЦЕНКА — ПОЛНЫЙ ВХОД БЕЗ СКИДКИ ЗА КЭШ: предложенная скидка не применяется (cacheDiscount всегда 0),
 * и это НЕ разрешение и НЕ карточка (permission=false, cardCreated=false).
 *
 * Повтор той же связки идемпотентен (новой оценки не создаёт); расхождение любого поля связки — конфликт.
 */
export interface AssignmentBinding {
  assignmentId: string
  sessionId: string
  attemptId: string
  decisionId: string
  arm: 'shared' | 'control' | 'off'
}

export interface Operator {
  memberId: string
  /** Кому принадлежит отправка этого назначения (по подтверждённой карточке). */
  ownerOf: string | null
  verified: boolean
}

export interface ExpiredDecision {
  binding: AssignmentBinding
  at: number
  expiresAt: number
  state: 'armed' | 'sending' | 'expired' | 'uncertain' | 'done'
}

export type SendEvidence = 'owner' | 'card' | 'receipt-absent' | 'silence' | 'request-sent-false'

export interface OwnerSendRecord {
  by: string
  at: number
  /** К какому назначению и попытке относится запись: совпадения по владельцу недостаточно. */
  assignmentId: string
  attemptId: string
  evidence: SendEvidence
  /** Попытка завершена ДО отправки. */
  attemptFinishedBeforeSend: boolean
  /** Больше уйти не может. */
  cannotSendAgain: boolean
}

export interface AttemptState {
  /** Та же попытка, что в связке: состояние не переносится с чужой попытки. */
  attemptId: string
  state: 'finished-before-send' | 'sent' | 'unknown'
  receiptId: string | null
  /** Когда состояние попытки сменилось в последний раз. */
  changedAt: number
}

export interface PreviousReevaluation {
  request: AssignmentBinding
  /** Прежний результат, который повтор обязан вернуть неизменным. */
  verdict: 're-evaluate' | 'refused'
  estimate: { inputTokens: number; cacheDiscount: 0; fingerprint: string } | null
  /** Подтверждён ли прежний результат; неотклонённый отказ повтором не становится. */
  confirmed: boolean
  at: number
}

export interface ReevalInput {
  now: number
  operator: Operator
  request: AssignmentBinding
  decision: ExpiredDecision
  ownerRecord: OwnerSendRecord | null
  attempt: AttemptState
  /** Уже принятая переоценка этого назначения — для повтора и конфликта. */
  previous: PreviousReevaluation | null
  input: {
    /** Полный вход, как он уйдёт поставщику. */
    inputTokens: number
    /** Отпечаток входа: повтор сверяется по нему, а не по равенству числа токенов. */
    fingerprint: string
    /** Предложенная кем-то скидка за кэш: стенд её НЕ применяет. */
    offeredCacheDiscount?: number
  }
}

export interface ReevalVerdict {
  verdict: 're-evaluate' | 'repeat' | 'refused'
  reasons: string[]
  /** Полный вход без скидки; null — оценки не было. */
  estimate: { inputTokens: number; cacheDiscount: 0; fingerprint: string } | null
  /** Это не разрешение и не карточка. */
  permission: false
  cardCreated: false
}

const int = (v: number): boolean => Number.isInteger(v) && v >= 0

const bindingEqual = (a: AssignmentBinding, b: AssignmentBinding): boolean =>
  a.assignmentId === b.assignmentId && a.sessionId === b.sessionId && a.attemptId === b.attemptId
  && a.decisionId === b.decisionId && a.arm === b.arm

const refuse = (reason: string): ReevalVerdict => ({ verdict: 'refused', reasons: [reason], estimate: null, permission: false, cardCreated: false })

const EVIDENCE_REASONS: Record<string, string> = {
  'receipt-absent': 'нет квитанции — не доказательство того, что уйти не может',
  silence: 'молчание — не доказательство',
  'request-sent-false': 'один requestSent=false на старой карточке — недостаточно',
  card: 'карточка как источник не является записью владельца',
}

const named = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0
const bindingNamed = (b: AssignmentBinding | undefined): boolean =>
  !!b && named(b.assignmentId) && named(b.sessionId) && named(b.attemptId) && named(b.decisionId)
  && (b.arm === 'shared' || b.arm === 'control' || b.arm === 'off')

export function reevaluateDecision(i: ReevalInput): ReevalVerdict {
  const { operator, request, decision, attempt, ownerRecord, previous } = i

  // Времена: целые, неотрицательные и НЕ противоречивые (начало не позже истечения и не в будущем).
  if (!int(i.now) || !int(decision.at) || !int(decision.expiresAt))
    return refuse('время недостоверно: ждём целые неотрицательные мс Unix')
  if (decision.at > decision.expiresAt) return refuse('времена решения противоречивы: начало позже истечения')
  if (decision.at > i.now) return refuse('решение ещё не началось: время начала в будущем')
  if (!int(attempt.changedAt) || attempt.changedAt > i.now) return refuse('время смены состояния попытки недостоверно')
  if (ownerRecord !== null && (!int(ownerRecord.at) || ownerRecord.at > i.now)) return refuse('время записи владельца недостоверно')
  if (!int(i.input.inputTokens) || !named(i.input.fingerprint)) return refuse('вход недостоверен: нужны число токенов и отпечаток')
  if (!bindingNamed(request)) return refuse('связка недостоверна: пустые или неверные поля')

  // Только СТРОГОЕ логическое true из доверенного источника; строка 'false', 1 и прочее — ошибка типа.
  if (operator.verified !== true || !named(operator.ownerOf) || operator.ownerOf !== operator.memberId)
    return refuse('оператор не подтверждённый владелец отправки этого назначения (нужно verified === true)')
  if (!named(attempt.attemptId) || !['finished-before-send', 'sent', 'unknown'].includes(attempt.state))
    return refuse('состояние попытки недостоверно: нет номера попытки или неизвестный вид состояния')
  if (!(attempt.receiptId === null || typeof attempt.receiptId === 'string'))
    return refuse('квитанция попытки недостоверна: не строка и не null')
  if (ownerRecord !== null && (!named(ownerRecord.by) || !named(ownerRecord.assignmentId) || !named(ownerRecord.attemptId)))
    return refuse('запись владельца недостоверна: пустые идентификаторы')

  // Обязательные проверки — ОДНИ И ТЕ ЖЕ и для первой оценки, и для повтора: повтор их не обходит.
  const mandatory = (): string | null => {
    if (!bindingEqual(request, decision.binding))
      return 'связка не та: назначение, сессия, попытка, решение или рука не совпадают с истёкшим решением'
    if (decision.state !== 'expired' || decision.expiresAt > i.now)
      return 'решение не истекло: повторная оценка запрещена'
    if (attempt.attemptId !== request.attemptId) return 'состояние попытки относится к другой попытке'
    if (attempt.changedAt > decision.expiresAt)
      return 'поздняя смена состояния попытки после истечения решения — продолжение запрещено'
    if (attempt.state === 'sent' || (attempt.receiptId !== null && attempt.receiptId !== ''))
      return 'попытка могла уйти: есть признак отправки или квитанции'
    if (attempt.state !== 'finished-before-send')
      return 'состояние попытки неизвестно: отсутствие доказательства отправки — не доказательство её запрета'
    if (!ownerRecord) return 'нет положительной записи владельца отправки: отсутствие квитанции и молчание не доказательство'
    if (ownerRecord.by !== operator.ownerOf) return 'запись сделана не владельцем отправки'
    if (ownerRecord.assignmentId !== request.assignmentId || ownerRecord.attemptId !== request.attemptId)
      return 'запись владельца о другом назначении или попытке: к этой попытке не относится'
    if (ownerRecord.at < decision.at) return 'запись владельца раньше решения: к этому решению не относится'
    if (ownerRecord.evidence !== 'owner')
      return EVIDENCE_REASONS[ownerRecord.evidence as string]
        ?? `неизвестный вид свидетельства «${String(ownerRecord.evidence)}»: оценка не положена`
    if (ownerRecord.attemptFinishedBeforeSend !== true) return 'владелец не подтвердил (строго), что попытка завершена ДО отправки'
    if (ownerRecord.cannotSendAgain !== true) return 'владелец не подтвердил (строго), что попытка больше не может уйти'
    return null
  }

  if (previous) {
    if (!bindingNamed(previous.request)) return refuse('прежняя связка недостоверна: пустые или неверные поля')
    // Время прежнего результата: целое, не раньше решения и не в будущем.
    if (!int(previous.at) || previous.at < decision.at || previous.at > i.now)
      return refuse('время прежнего результата недостоверно: ждём целое в окне решения')
    // Признак подтверждения — только строгое логическое значение.
    if (typeof previous.confirmed !== 'boolean') return refuse('признак подтверждения прежнего результата не строгий: ждём === true')
    if (previous.estimate !== null && (
      !int(previous.estimate.inputTokens) || !named(previous.estimate.fingerprint) || previous.estimate.cacheDiscount !== 0))
      return refuse('прежняя оценка недостоверна: нужны целые токены, отпечаток и cacheDiscount=0')
    if (previous.request.assignmentId === request.assignmentId) {
      if (!bindingEqual(previous.request, request))
        return refuse('конфликт: та же заявка с другой связкой (сессия, попытка, решение или рука)')
      const problem = mandatory()
      if (problem) return refuse(problem)
      if (previous.confirmed !== true || previous.verdict !== 're-evaluate' || !previous.estimate)
        return refuse('прежний результат не подтверждён или был отказом: повтор не годится, нужна новая оценка')
      if (previous.estimate.fingerprint !== i.input.fingerprint || previous.estimate.inputTokens !== i.input.inputTokens)
        return refuse('вход изменился (отпечаток или число токенов): повтор вернул бы прежнюю оценку на другой вход')
      return {
        verdict: 'repeat',
        reasons: ['повтор той же связки: прежний подтверждённый результат возвращён без изменений'],
        estimate: { inputTokens: previous.estimate.inputTokens, cacheDiscount: 0, fingerprint: previous.estimate.fingerprint },
        permission: false,
        cardCreated: false,
      }
    }
  }

  const problem = mandatory()
  if (problem) return refuse(problem)

  // Оценка — полный вход без скидки за кэш; предложенная скидка НЕ применяется.
  return {
    verdict: 're-evaluate',
    reasons: ['связка та, решение истекло, владелец подтвердил окончательный запрет отправки'],
    estimate: { inputTokens: i.input.inputTokens, cacheDiscount: 0, fingerprint: i.input.fingerprint },
    permission: false,
    cardCreated: false,
  }
}
