/**
 * СУММА ХОДА ИЗ СОБЫТИЙ opencode — для записи хода через ядро (задача 2d1b3688, контракт ядра:
 * signal-wire-core/docs/harness-adapter-contract.md § «Запись хода»).
 *
 * ЗАЧЕМ. Ход агента — это несколько шагов (каждый ответ ассистента с вызовами инструментов — отдельное
 * сообщение `message.updated`). Запись «по последнему шагу» занижает расход на порядок и выглядит верной
 * (замер владельца dsh 12.12: ход из 13 шагов, последний шаг дал 6% от суммы). Поэтому адаптер копит
 * числа каждого шага хода и объявляет сумму ТОЛЬКО когда она полная.
 *
 * ИСТОЧНИК — события, а не база: `message.updated` роли assistant несёт `info.id`, `info.tokens`
 * {input, output, reasoning, cache:{read, write}} и `info.time.completed`. Ключ — id сообщения: повтор
 * обновления того же сообщения ЗАМЕНЯЕТ его запись, а не прибавляется (иначе число удвоилось бы).
 *
 * СУММА ПОЛНАЯ, ТОЛЬКО ЕСЛИ (иначе — причина, а не нули):
 *   • в ходе есть хотя бы одно сообщение ассистента;
 *   • у КАЖДОГО есть `time.completed` (шаг закончен; оборванный шаг его не имеет);
 *   • у КАЖДОГО есть объект `tokens` с числовыми input/output (отсутствие — не ноль).
 * Время конца хода — наибольшее `time.completed` среди шагов: НАБЛЮДАЕМОЕ время, не момент прихода
 * `session.idle` в адаптер.
 *
 * ГРАНИЦА ХОДА — сообщение человека (`chat.message`): `begin(sessionId)` обнуляет копилку этой сессии.
 */

export interface StepUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** time.completed, мс от эпохи; null — шаг не закончен. */
  completedAt: number | null
  /** Есть ли у сообщения измеренные токены (объект tokens с числовыми input и output). */
  measured: boolean
}

export type TurnSum =
  | { ok: true; input: number; output: number; cacheRead: number; cacheWrite: number; endedAt: number; steps: number }
  | { ok: false; why: 'no_steps' | 'step_unfinished' | 'step_without_usage' }

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

/** Шаг из `message.updated` ассистента; всё прочее — null. Чистая функция. */
export function stepFromMessageEvent(event: any): { sessionId: string; messageId: string; step: StepUsage } | null {
  if (event?.type !== 'message.updated') return null
  const info = event?.properties?.info
  if (!info || info.role !== 'assistant') return null
  if (typeof info.sessionID !== 'string' || !info.sessionID) return null
  if (typeof info.id !== 'string' || !info.id) return null
  const t = info.tokens
  const measured = !!t && typeof t === 'object' && isNum(t.input) && isNum(t.output)
  return {
    sessionId: info.sessionID,
    messageId: info.id,
    step: {
      input: measured ? t.input : 0,
      output: measured ? t.output : 0,
      cacheRead: measured && isNum(t.cache?.read) ? t.cache.read : 0,
      cacheWrite: measured && isNum(t.cache?.write) ? t.cache.write : 0,
      completedAt: isNum(info.time?.completed) ? info.time.completed : null,
      measured,
    },
  }
}

export class TurnUsageTracker {
  /** сессия → (id сообщения → шаг), в порядке прихода. */
  private readonly turns = new Map<string, Map<string, StepUsage>>()

  /** Граница хода: сообщение человека. Копилка сессии начинается заново. */
  begin(sessionId: string): void {
    if (sessionId) this.turns.set(sessionId, new Map())
  }

  /** Отдать шаг (повтор того же сообщения заменяет прежнюю запись). */
  observe(sessionId: string, messageId: string, step: StepUsage): void {
    let m = this.turns.get(sessionId)
    if (!m) { m = new Map(); this.turns.set(sessionId, m) }
    const prev = m.get(messageId)
    // Позднее обновление не должно ОТКАТИТЬ уже законченный шаг к незаконченному (события могут прийти не по порядку).
    if (prev && prev.completedAt !== null && step.completedAt === null) return
    m.set(messageId, step)
  }

  /** Сумма хода или причина, по которой её объявлять нельзя. Ничего не обнуляет. */
  sum(sessionId: string): TurnSum {
    const m = this.turns.get(sessionId)
    if (!m || m.size === 0) return { ok: false, why: 'no_steps' }
    let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, endedAt = 0
    for (const s of m.values()) {
      if (s.completedAt === null) return { ok: false, why: 'step_unfinished' }
      if (!s.measured) return { ok: false, why: 'step_without_usage' }
      input += s.input; output += s.output; cacheRead += s.cacheRead; cacheWrite += s.cacheWrite
      if (s.completedAt > endedAt) endedAt = s.completedAt
    }
    return { ok: true, input, output, cacheRead, cacheWrite, endedAt, steps: m.size }
  }

  /** Забыть сессию (она удалена). */
  forget(sessionId: string): void { this.turns.delete(sessionId) }
}
