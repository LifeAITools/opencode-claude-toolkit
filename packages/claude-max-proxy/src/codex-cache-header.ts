/**
 * Какой `session_id` дверь Codex отдаёт поставщику (слово фаундера 14.12.2026, TG 108035/108040).
 *
 * Чужие замеры (openclaw#192318, openai/codex#44716) и наш опыт говорят: кэш ChatGPT привязан к ЗАГОЛОВКУ session_id,
 * а не к prompt_cache_key. Пока заголовок равен номеру сессии, новая сессия читает общую голову (~13k токенов) соседа
 * только случайно: 472 из 797 новых сессий (59%) на первом ходе не прочитали из кэша ничего.
 * Опыт 14.12 (research/codex-session-id-two-heads-probe.py): под ОДНИМ номером две разные головы друг друга не затирают.
 *
 * Сравнение на настоящем трафике: доля `percent` НОВЫХ сессий получает общий заголовок «модель», остальные как раньше.
 *   - Доля решается ХЭШЕМ номера сессии: без состояния, одна сессия всегда в одной группе, перезапуск прокси ничего не меняет.
 *   - Общее имя ТОЛЬКО по модели, без роли (слово фаундера 14.12, TG 108052): у всех профессий на одной модели общая голова
 *     ~13k токенов (замер 797 новых сессий: coding agent / reviewer / без метки читают одно и то же 13 056), поэтому делить их
 *     по ролям значило бы отнять у профессий шанс читать общее. Две разные головы под одним именем друг друга не затирают (опыт 14.12).
 *   - Внутренний номер сессии (сторож рождений, журнал, учёт) НЕ меняется: подменяется только строка, уходящая поставщику.
 *   - ТОЛЬКО новая сессия (рождена после включения) и только пока запрос мал (≤ SHARED_MAX_INPUT_TOKENS): живые и большие не трогаем.
 *     Размер смотрим ТОЛЬКО при рождении: группа решается один раз (реестр рождений хранит её на диске) и до конца жизни сессии
 *     не меняется — смена заголовка посреди разговора стоила бы холодной записи всего контекста.
 *   - ВЁДРА (слово фаундера 14.12 «добавляй», договорено с владельцем dsh): общее имя = `shared:<модель>:<хэш ВСЕГО тела tools>:<ведро>`.
 *     Предел поставщика ~15 запросов в минуту на одно имя (документация обычного API; для подписки не проверен), поэтому поток модели
 *     делится на `buckets` постоянных частей по хэшу номера сессии. Ведро решается один раз при рождении вместе с группой и не меняется.
 *     Хэш инструментов (а не длина и не список известных наборов) — чтобы третий набор сам получил своё ведро и не делил имя с чужой головой.
 *     buckets = 1 (по умолчанию) — одно ведро на набор инструментов, поведение как раньше, но с хэшем инструментов в имени.
 *   - percent = 0 (по умолчанию) — выключено, поведение прежнее. Откат — одна настройка CODEX_SHARED_SESSION_PERCENT.
 * Чистый модуль: ни сети, ни файлов.
 */
import { createHash } from 'node:crypto'

export type CacheArm = 'shared' | 'control' | 'off'

export interface CacheHeaderChoice {
  /** Что уходит поставщику заголовком `session_id`. */
  value: string
  /** Группа сравнения: shared — общий заголовок; control — как раньше, но в сравнении; off — сравнение выключено или не применимо. */
  arm: CacheArm
}

/** 0..99 из хэша номера сессии: одинаково при каждом вызове и после перезапуска. */
export function bucketOf(sessionId: string): number {
  const h = createHash('sha256').update(sessionId).digest()
  return ((h[0]! << 8) | h[1]!) % 100
}

/** Номер ведра 0..buckets-1 из ДРУГИХ байт хэша, чем группа (bucketOf берёт байты 0–1): ведро и группа не должны определяться одними и теми же битами. */
export function cacheBucketOf(sessionId: string, buckets: number): number {
  const n = Number.isFinite(buckets) ? Math.max(1, Math.min(64, Math.floor(buckets))) : 1
  if (n <= 1) return 0
  const h = createHash('sha256').update(sessionId).digest()
  return ((h[2]! << 8) | h[3]!) % n
}

/** Выше этого размера запроса сессию в общую группу не берём: ради опыта нельзя рисковать большим кэшем (слово фаундера 14.12, TG 108080). */
export const SHARED_MAX_INPUT_TOKENS = 30_000

export function chooseCacheSessionHeader(opts: {
  sessionId: string
  model: string
  /** Рождена ли сессия ПОСЛЕ включения сравнения (по реестру рождений). Старая живая сессия никогда не получает общее имя. */
  bornAfterEnable: boolean
  /** Грубый размер ТЕКУЩЕГО запроса в токенах; null — неизвестен (тогда в общую группу не берём). */
  approxTokens: number | null
  /** Не влияет на выбор (оставлено, чтобы вызов не менялся); общее имя только по модели. */
  role?: string | null
  percent: number
  /** Хэш (8 знаков) всего тела tools, уходящего поставщику; null — неизвестен (тогда общее имя без него и без вёдер: одно на модель). */
  toolsHash?: string | null
  /** Число вёдер на модель и набор инструментов; 1 — одно ведро. */
  buckets?: number
}): CacheHeaderChoice {
  const { sessionId, model } = opts
  const percent = Number.isFinite(opts.percent) ? Math.max(0, Math.min(100, Math.floor(opts.percent))) : 0
  if (!sessionId || percent <= 0) return { value: sessionId, arm: 'off' }
  // Старая живая сессия и большой запрос: заголовок не трогаем и в сравнение не берём (ни shared, ни control).
  if (!opts.bornAfterEnable) return { value: sessionId, arm: 'off' }
  if (opts.approxTokens === null || opts.approxTokens > SHARED_MAX_INPUT_TOKENS) return { value: sessionId, arm: 'off' }
  if (bucketOf(sessionId) < percent) {
    const th = opts.toolsHash ? `:${opts.toolsHash}` : ''
    const b = opts.toolsHash ? `:${cacheBucketOf(sessionId, opts.buckets ?? 1)}` : ''
    return { value: `shared:${model}${th}${b}`, arm: 'shared' }
  }
  return { value: sessionId, arm: 'control' }
}
