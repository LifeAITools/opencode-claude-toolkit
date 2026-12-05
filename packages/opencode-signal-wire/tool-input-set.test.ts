/**
 * Подмена входа инструмента по слову сервера (05.12.2026, задача 2d98d375 владельца ядра).
 *
 * Ядро возвращает результат type:'tool_input_set' с `updatedInput` — входом вызова ЦЕЛИКОМ с
 * дописанными полями (подвал и меню — два правила). Адаптер НЕ решает, что писать: кладёт ровно
 * то, что вернул сервер, и ничего, если сервер не вернул (рельса adapter-never-decides).
 */
import { describe, test, expect } from 'bun:test'
import { applyToolInputResults, applyBlockResults } from './hook-listener'

const ok = (updatedInput: unknown, ruleId = 'r') => ({ type: 'tool_input_set', success: true, ruleId, updatedInput }) as any

describe('applyToolInputResults', () => {
  test('два правила (подвал, меню) склеиваются объединением, исходные поля остаются', () => {
    const out: { args: unknown } = { args: { text: 'привет', threadId: 1 } }
    const n = applyToolInputResults([
      ok({ text: 'привет', threadId: 1, footer: 'ctx 31%' }, 'tg-footer-from-sender'),
      ok({ text: 'привет', threadId: 1, menu: { doors: [] } }, 'tg-menu-from-sender'),
    ], out)
    expect(n).toBe(2)
    expect(out.args).toEqual({ text: 'привет', threadId: 1, footer: 'ctx 31%', menu: { doors: [] } })
  })

  test('нет updatedInput — вход не трогается, тот же объект', () => {
    const args = { text: 'x' }
    const out = { args }
    const n = applyToolInputResults([
      { type: 'tool_input_set', success: true, ruleId: 'r', toolInputSkipped: 'footer:unresolved(model)' } as any,
      { type: 'hint', success: true, ruleId: 'h' } as any,
    ], out)
    expect(n).toBe(0)
    expect(out.args).toBe(args)
  })

  test('неуспешный результат и не-объект не применяются', () => {
    const out = { args: { text: 'x' } }
    const n = applyToolInputResults([
      { type: 'tool_input_set', success: false, ruleId: 'r', updatedInput: { text: 'x', footer: 'f' } } as any,
      ok('строка'), ok(['массив']), ok(null),
    ], out)
    expect(n).toBe(0)
    expect(out.args).toEqual({ text: 'x' })
  })

  test('блокировка сильнее подмены: после блока вход подменять нельзя', () => {
    const out: { args: unknown } = { args: { text: 'x' } }
    const results = [
      { type: 'block', blocked: true, reason: 'нельзя', success: true, ruleId: 'b' } as any,
      ok({ text: 'x', footer: 'f' }),
    ]
    expect(applyBlockResults(results, out, 'telegram-surface_tg_send')).toBe('нельзя')
    expect(applyToolInputResults(results, out)).toBe(0)
    expect(out.args).toEqual({})
  })

  test('результат применяется один раз: повтор тех же результатов ничего не меняет', () => {
    const out: { args: unknown } = { args: { text: 'x' } }
    const r = [ok({ text: 'x', footer: 'f' })]
    applyToolInputResults(r, out)
    const after = JSON.stringify(out.args)
    applyToolInputResults(r, out)
    expect(JSON.stringify(out.args)).toBe(after)
  })
})

describe('normalizeToolBefore — вход в двух формах', () => {
  test('плоские поля остаются, рядом toolInput: копия; исходный вход не затронут', async () => {
    const { normalizeToolBefore } = await import('./hook-listener')
    const out = { args: { text: 'x', threadId: 1 } }
    const ev = normalizeToolBefore({ tool: 'telegram-surface_tg_send', sessionID: 's', callID: 'c' }, out) as any
    expect(ev.payload.args.text).toBe('x')
    expect(ev.payload.args.toolInput).toEqual({ text: 'x', threadId: 1 })
    expect(ev.payload.args.toolInput).not.toBe(out.args)
    expect(out.args).toEqual({ text: 'x', threadId: 1 })
  })
})

describe('runtimeMeta на tool.execute.before — то, чего ждёт правило подвала', () => {
  // Правило подвала (ядро) молчит намеренно без измеренного contextPercent и названной model.
  // Контракт адаптера: на событии tool.before эти поля ЕСТЬ, когда состояние уже измерено, и их
  // НЕТ (а не 0 и не «unknown»), пока оно не измерено.
  const { mkdtempSync, writeFileSync } = require('node:fs') as typeof import('node:fs')
  const { tmpdir } = require('node:os') as typeof import('node:os')
  const { join } = require('node:path') as typeof import('node:path')
  process.env.SW_EXEC_OFF = '1'
  const dir = mkdtempSync(join(tmpdir(), 'oc-tool-meta-'))
  const rulesPath = join(dir, 'rules.json')
  writeFileSync(rulesPath, JSON.stringify({ rules: [] }))

  test('измерено: model и contextPercent попадают в событие tool.before', async () => {
    const { SignalWire } = await import('./signal-wire')
    const { normalizeToolBefore } = await import('./hook-listener')
    const sw = new SignalWire({ serverUrl: 'http://127.0.0.1:0', sessionId: 'ses_meta', rulesPath, platform: 'opencode' })
    sw.trackModel('claude-opus-5-5')
    ;(sw as any).lastContextWindow = 1_000_000
    sw.trackTokens({ inputTokens: 310_000 })
    const ev = normalizeToolBefore({ tool: 'telegram-surface_tg_send', sessionID: 'ses_meta', callID: 'c' }, { args: { text: 'x' } })
    await sw.evaluateHook(ev)
    expect((ev.runtimeMeta as any).model).toBe('claude-opus-5-5')
    expect((ev.runtimeMeta as any).contextPercent).toBe(31)
  })

  test('не измерено: полей contextPercent и model нет вовсе, а не 0', async () => {
    const { SignalWire } = await import('./signal-wire')
    const { normalizeToolBefore } = await import('./hook-listener')
    const sw = new SignalWire({ serverUrl: 'http://127.0.0.1:0', sessionId: 'ses_meta2', rulesPath, platform: 'opencode' })
    const ev = normalizeToolBefore({ tool: 'telegram-surface_tg_send', sessionID: 'ses_meta2', callID: 'c' }, { args: { text: 'x' } })
    await sw.evaluateHook(ev)
    expect('contextPercent' in (ev.runtimeMeta as any)).toBe(false)
    expect('model' in (ev.runtimeMeta as any)).toBe(false)
  })
})
