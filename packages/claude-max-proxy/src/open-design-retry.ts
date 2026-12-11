/**
 * Повтор запроса к OpenDesign при ошибке ДО начала ответа (12.12.2026, слово фаундера TG 106385).
 *
 * ЗАЧЕМ. Замер 11.12.2026: через дверь OpenDesign прошло 96 серверных отказов (520: 75, 524: 19, 525: 2). После них 27 сессий
 * больше не вызывали модель до конца дня, 13 из них были в разгаре работы. Прокси повторял только путь Anthropic, а эту дверь
 * отдавал отказ клиенту как есть: сессия зависела от того, повторит ли клиент.
 *
 * ПОЧЕМУ ЭТО БЕЗОПАСНО. 520/524/525 и 502/503/504 приходят ДО первого байта тела ответа: клиенту ничего не отдано, повтор того
 * же тела идемпотентен. Ступени те же, что у пути Anthropic (1–2–4 с, измерены на 298 запросах 24.08.2026), потолок 10 с.
 *
 * ЧТО НЕ ПОВТОРЯЕМ (и почему):
 *   • 429 — это квота; повтор её ухудшает (то же правило, что у Anthropic-пути).
 *   • 4xx клиента — тот же запрос даст тот же отказ.
 *   • нашу собственную тишину поставщика (таймаут заголовков): запрос мог уже исполняться, повтор мог бы задвоить расход.
 */
export const OD_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000]
export const OD_RETRY_CEILING_MS = 10_000
const TRANSIENT = new Set([502, 503, 504, 520, 524, 525])

/** Сетевой обрыв повторяем ОДИН раз: постоянно недоступный поставщик не должен держать клиента ~7 с перед честным 502
 *  (медианное терпение клиента ~1,8 с, замер 24.08.2026); кратковременный сбой сети одной паузы обычно хватает. */
export const OD_NETWORK_RETRIES = 1

export function shouldRetryOd(a: { status: number | null; attempt: number; networkError?: boolean; silence?: boolean }): boolean {
  if (a.attempt >= OD_RETRY_DELAYS_MS.length) return false
  if (a.silence) return false
  if (a.networkError) return a.attempt < OD_NETWORK_RETRIES
  return a.status !== null && TRANSIENT.has(a.status)
}

/** Пауза перед повтором: ступень, retry-after только удлиняет (при `0` Cloudflare иначе бил бы без пауз), ±20% разброс, потолок. */
export function odRetryDelayMs(attempt: number, o: { retryAfterSec: number | null; random?: () => number }): number {
  const rnd = o.random ?? Math.random
  const base = OD_RETRY_DELAYS_MS[Math.min(attempt, OD_RETRY_DELAYS_MS.length - 1)]!
  const honored = typeof o.retryAfterSec === 'number' && Number.isFinite(o.retryAfterSec) ? Math.max(o.retryAfterSec * 1000, base) : base
  const jittered = honored * (1 + (rnd() - 0.5) * 0.4)
  return Math.round(Math.min(jittered, OD_RETRY_CEILING_MS))
}
