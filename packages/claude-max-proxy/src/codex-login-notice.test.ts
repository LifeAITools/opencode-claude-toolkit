/**
 * Письмо человеку, когда вход ChatGPT у двери Codex не удалось восстановить САМОЙ (задача 9a6aa88c).
 *
 * 12.12.2026 поставщик отозвал ключ при смене плана; обновление сработало само. Но если отозван и ключ обновления,
 * дверь только пишет событие, а человек узнаёт из жалоб агентов. Здесь проверяется, что письмо уходит ОДНО,
 * понятное, с одним действием, и не чаще порога, сколько бы отказов ни пришло. Сеть подменена.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { bus } from './event-bus'
import { _setNoticeSender } from './surface-card'
import { loginNoticeText, needsHuman, startCodexLoginNotice } from './codex-login-notice'

afterEach(() => _setNoticeSender(null as never))

describe('текст письма', () => {
  test('первая строка — короткий итог; есть что случилось, что не работает и одно действие человека', () => {
    const t = loginNoticeText({ code: 'refresh_failed', msg: 'Codex token refresh failed (HTTP 400)' })
    const lines = t.split('\n')
    expect(lines[0]).toMatch(/ChatGPT/)
    expect(lines[0].length).toBeLessThan(80)
    expect(t).toMatch(/войти заново|вход заново|device/i)
    expect(t).toMatch(/агент/i)
    expect(t).not.toMatch(/Bearer|access_token|refresh_token=/)         // секреты в письмо не идут никогда
  })
  test('разные причины названы по-разному, а неизвестная не выдумывается', () => {
    expect(loginNoticeText({ code: 'missing', msg: '' })).toMatch(/нет файла входа|файл входа/i)
    expect(loginNoticeText({ code: 'weird', msg: 'x' })).toMatch(/не удалось|ошибк/i)
  })
})

describe('подписка на события двери', () => {
  const emitFail = (code: string, n = 1, httpStatus: number | null = 400) => { for (let i = 0; i < n; i++) bus.emitEvent({ level: 'error', kind: 'CODEX_TOKEN_FAILED', code, msg: 'x', httpStatus } as never) }

  test('провал обновления → ОДНО письмо, остальные за порогом подавлены', async () => {
    const sent: any[] = []
    _setNoticeSender((async (n: any) => { sent.push(n); return { sent: true, messageId: 'm1' } }) as never)
    let t = 1_000_000
    const stop = startCodexLoginNotice({ now: () => t, minGapMs: 30 * 60_000, chatId: '-100', threadId: '9090' })
    emitFail('refresh_failed', 50)
    await new Promise(r => setTimeout(r, 10))
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ chatId: '-100', threadId: '9090' })
    t += 31 * 60_000                                                     // порог прошёл — можно напомнить
    emitFail('refresh_failed')
    await new Promise(r => setTimeout(r, 10))
    expect(sent).toHaveLength(2)
    stop()
  })

  test('успешное обновление и посторонние события писем не рождают', async () => {
    const sent: any[] = []
    _setNoticeSender((async (n: any) => { sent.push(n); return { sent: true } }) as never)
    const stop = startCodexLoginNotice({ now: () => 1, minGapMs: 1, chatId: '-100', threadId: '1' })
    bus.emitEvent({ level: 'info', kind: 'CODEX_TOKEN_REFRESHED', msg: 'ok' } as never)
    bus.emitEvent({ level: 'error', kind: 'CODEX_ERROR', status: 401, msg: 'x' } as never)
    emitFail('refresh_failed', 0)
    await new Promise(r => setTimeout(r, 10))
    expect(sent).toHaveLength(0)
    stop()
  })

  test('сбой отправки письма не роняет дверь и не считается «отправлено» (следующая попытка возможна)', async () => {
    let calls = 0
    _setNoticeSender((async () => { calls++; return { sent: false, reason: 'дверь отказала' } }) as never)
    let t = 5
    const stop = startCodexLoginNotice({ now: () => t, minGapMs: 30 * 60_000, chatId: '-100', threadId: '1' })
    emitFail('refresh_failed')
    await new Promise(r => setTimeout(r, 10))
    t += 60_000                                                          // минута, не порог
    emitFail('refresh_failed')
    await new Promise(r => setTimeout(r, 10))
    expect(calls).toBe(2)                                               // раз письмо не ушло — порог не включился
    stop()
  })
})

describe('когда нужен человек, а когда нет', () => {
  test('отказ поставщика (4xx) и «нет ключа обновления» — нужен; сбой сети и пауза после неудачи — нет', () => {
    expect(needsHuman({ code: 'refresh_failed', httpStatus: 400 })).toBe(true)
    expect(needsHuman({ code: 'refresh_failed', httpStatus: 401 })).toBe(true)
    expect(needsHuman({ code: 'missing' })).toBe(true)
    expect(needsHuman({ code: 'refresh_failed', httpStatus: null, msg: 'Codex access token expired and the auth file carries no refresh_token — sign the door in again' })).toBe(true)
    expect(needsHuman({ code: 'refresh_failed', httpStatus: null, msg: 'Codex token refresh unreachable: fetch failed' })).toBe(false)
    expect(needsHuman({ code: 'refresh_failed', httpStatus: null, msg: 'forced refresh failed moments ago — cooldown, sign the door in again if it persists' })).toBe(true)
    expect(needsHuman({ code: 'refresh_failed', httpStatus: 503 })).toBe(false)           // сбой у поставщика, не отзыв
    expect(needsHuman({ code: null })).toBe(false)
  })
  test('сбой сети при обновлении писем не рождает', async () => {
    const sent: any[] = []
    _setNoticeSender((async (n: any) => { sent.push(n); return { sent: true } }) as never)
    const stop = startCodexLoginNotice({ now: () => 1, minGapMs: 1, chatId: '-100', threadId: '1' })
    bus.emitEvent({ level: 'error', kind: 'CODEX_TOKEN_FAILED', code: 'refresh_failed', msg: 'Codex token refresh unreachable: fetch failed', httpStatus: null } as never)
    await new Promise(r => setTimeout(r, 10))
    expect(sent).toHaveLength(0)
    stop()
  })
})
