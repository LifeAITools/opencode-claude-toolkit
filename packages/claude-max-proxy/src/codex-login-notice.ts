/**
 * ПИСЬМО ЧЕЛОВЕКУ, КОГДА ВХОД CHATGPT У ДВЕРИ CODEX НЕ УДАЛОСЬ ВОССТАНОВИТЬ САМОЙ (задача 9a6aa88c, хвост 1.4.5).
 *
 * 12.12.2026 поставщик отозвал ключ при смене плана аккаунта; принудительное обновление (codex-token.ts) сработало
 * само. Но если отозван и ключ обновления — или файла входа нет вовсе — починить может только человек (вход по коду
 * на странице входа), а дверь до этого лишь писала событие CODEX_TOKEN_FAILED: человек узнавал из жалоб агентов.
 *
 * КУДА: тот же системный голос сурфейса и та же комната, что у строки о купленном прогревом кэше
 * (`keepalive.json` → `kaPurchaseNotice.chatId/threadId`): комната «события прокси» одна, второго источника адреса нет.
 * КАК ЧАСТО: не чаще раза в `minGapMs` (30 мин) — иначе сто отказов в минуту дали бы сто писем. Если письмо не
 * ушло, порог НЕ включается: следующий отказ повторит попытку.
 * ЧТО ПИШЕМ: итог в первой строке, что не работает, одно действие человека. Секретов в тексте нет никогда.
 */
import { loadKeepaliveConfig } from '@life-ai-tools/claude-code-sdk'
import { bus } from './event-bus.js'
import { postSystemNotice } from './surface-card.js'

export interface LoginFailure { code?: string | null; msg?: string | null; httpStatus?: number | null }

/**
 * Нужен ли человек. `missing` — файла входа нет вовсе. `refresh_failed` БЕЗ http-статуса — это сбой связи с поставщиком
 * («refresh unreachable») либо пауза после недавней неудачи, и они проходят сами: письмо «войдите заново» тут было бы
 * ложной тревогой. С http-статусом (400/401/403…) поставщик ответил отказом — ключ обновления мёртв, нужен вход.
 * Отдельно: «нет ключа обновления в файле» приходит без статуса, но помочь тоже может только вход — различаем по тексту.
 */
export function needsHuman(f: LoginFailure): boolean {
  if (f.code === 'missing') return true
  if (f.code !== 'refresh_failed') return false
  if (typeof f.httpStatus === 'number' && f.httpStatus >= 400 && f.httpStatus < 500) return true
  return /carries no refresh_token|sign the door in again/i.test(String(f.msg ?? ''))
}

export function loginNoticeText(f: LoginFailure): string {
  const why = f.code === 'missing'
    ? 'Нет файла входа, дверь не может ни войти, ни обновить его.'
    : f.code === 'refresh_failed'
      ? 'Поставщик отозвал ключ входа и отказал в его обновлении.'
      : 'Не удалось восстановить вход, причина не определена.'
  return [
    '**ChatGPT недоступен всем агентам: нужен вход заново**',
    '',
    why,
    '',
    '- что не работает: все агенты на `lat-standard` и `lat-ultra` получают отказ «ключ недействителен»',
    '- что делать вам: войти заново по коду на странице входа ChatGPT (device code), под аккаунтом berezovskaya.life@gmail.com',
    '- после входа дверь подхватит новый ключ сама, перезапускать агентов не нужно, их контекст не сбросится',
    '',
    `причина для поиска: \`${f.code ?? '-'}\`${f.msg ? ` · ${String(f.msg).slice(0, 120)}` : ''}`,
  ].join('\n')
}

export function startCodexLoginNotice(opts: { now?: () => number; minGapMs?: number; chatId?: string; threadId?: string; log?: (l: string) => void } = {}): () => void {
  const now = opts.now ?? (() => Date.now())
  const minGapMs = opts.minGapMs ?? 30 * 60_000
  let lastSentAt = -Infinity
  let inFlight = false
  const log = opts.log ?? (() => {})
  return bus.onKind('CODEX_TOKEN_FAILED' as never, (ev: unknown) => {
    const e = ev as LoginFailure
    if (!needsHuman(e ?? {})) return
    if (inFlight || now() - lastSentAt < minGapMs) return
    const cfg = loadKeepaliveConfig().kaPurchaseNotice
    inFlight = true
    void postSystemNotice({ chatId: opts.chatId ?? cfg.chatId, threadId: opts.threadId ?? cfg.threadId, text: loginNoticeText(e) })
      .then((r) => {
        if (r.sent) { lastSentAt = now(); log(`CODEX_LOGIN_NOTICE_SENT code=${e.code} message=${r.messageId ?? '-'}`) }
        else log(`CODEX_LOGIN_NOTICE_FAILED code=${e.code} reason="${r.reason ?? '-'}"`)
      })
      .catch((err) => log(`CODEX_LOGIN_NOTICE_FAILED code=${e.code} err=${String(err)}`))
      .finally(() => { inFlight = false })
  })
}
