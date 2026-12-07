/**
 * Пересадка живой сессии Open Design с исчерпанного аккаунта (слово фаундера 07.12.2026).
 * Разрешена только когда провайдеру это объявлено в реестре; у Anthropic и Go — нет.
 */
import { describe, test, expect } from 'bun:test'
import { reseatReason, type OdAccountView } from '../src/modules/open-design-door.js'
import { parseProviderRegistry, canReseatSession } from '../src/provider-registry.js'

const acc = (account: string, status: string): OdAccountView => ({ account, status, headroomFraction: null, windows: [] })

describe('reseatReason — когда пересаживаем', () => {
  const accounts = [acc('a@x', 'exhausted'), acc('b@x', 'absent'), acc('c@x', 'active'), acc('d@x', 'unreadable')]

  test('исчерпанный аккаунт и пересадка разрешена — пересаживаем', () => {
    expect(reseatReason('a@x', accounts, true)).toContain('исчерпан')
  })
  test('аккаунт без подписки — пересаживаем', () => {
    expect(reseatReason('b@x', accounts, true)).toContain('нет подписки')
  })
  test('аккаунт годен — держим на нём (закрепление остаётся)', () => {
    expect(reseatReason('c@x', accounts, true)).toBeNull()
  })
  test('«не прочитан» — нет знания, нет пересадки', () => {
    expect(reseatReason('d@x', accounts, true)).toBeNull()
  })
  test('аккаунта нет в отчёте вовсе — держим', () => {
    expect(reseatReason('zzz@x', accounts, true)).toBeNull()
  })
  test('пересадка НЕ разрешена провайдеру — не пересаживаем даже исчерпанный', () => {
    expect(reseatReason('a@x', accounts, false)).toBeNull()
  })
})

describe('реестр: разрешение только у объявившего', () => {
  const reg = parseProviderRegistry(`
version: 1
providers:
  - id: open-design
    kind: static-key
    session_reseat: true
    models: [m-od]
  - id: opencode-go
    kind: static-key
    models: [m-go]
  - id: anthropic
    kind: oauth-cli
    models: [claude-opus-5-5]
`)
  test('Open Design — да', () => expect(canReseatSession(reg, 'open-design')).toBe(true))
  test('OpenCode Go без поля — нет', () => expect(canReseatSession(reg, 'opencode-go')).toBe(false))
  test('Anthropic без поля — нет', () => expect(canReseatSession(reg, 'anthropic')).toBe(false))
  test('провайдер, которого нет, — нет', () => expect(canReseatSession(reg, 'nobody')).toBe(false))
  test('значение не true (строка) — нет', () => {
    const r = parseProviderRegistry(`version: 1\nproviders:\n  - id: x\n    kind: static-key\n    session_reseat: "yes"\n    models: [m]\n`)
    expect(canReseatSession(r, 'x')).toBe(false)
  })
  test('боевой реестр: разрешён ровно один провайдер — open-design', async () => {
    const live = (await import('../src/provider-registry.js')).loadProviderRegistry(new URL('../config/providers.yaml', import.meta.url).pathname)
    const allowed = live.providers.filter(p => canReseatSession(live, p.id)).map(p => p.id)
    expect(allowed).toEqual(['open-design'])
  })
})
