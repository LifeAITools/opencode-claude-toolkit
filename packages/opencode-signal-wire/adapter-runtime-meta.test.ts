/**
 * Имя писателя доезжает до ядра в каждом событии (просьба home-relishev-general 03.12.2026).
 *
 * За сутки три отказа ядра (no-agent-id, no-caller-identity, aid-not-in-seed-list) упёрлись в «кто писатель —
 * неизвестно» и угадывались по формату номера сессии (`ses_…` писателя не доказывает). Адаптер называет себя
 * полем `runtimeMeta.adapter`: правило может сверить его условием `runtime_meta_is: {adapter}`, а ядро
 * положит его в журнал отказов у себя.
 *
 * Только имя и версия: без значений окружения и без секретов.
 */
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SignalWire } from './signal-wire'

process.env.SW_EXEC_OFF = '1'

const dir = mkdtempSync(join(tmpdir(), 'oc-adapter-'))
const rulesPath = join(dir, 'rules.json')
writeFileSync(rulesPath, JSON.stringify({
  rules: [{
    id: 'только-для-opencode-адаптера',
    events: ['chat.message'],
    match: { runtime_meta_is: { adapter: 'opencode-signal-wire' } },
    actions: [{ type: 'hint', text: 'ПИСАТЕЛЬ {adapter} v{adapterVersion}' }],
  }],
}))

function make(): SignalWire {
  return new SignalWire({ serverUrl: 'http://127.0.0.1:0', sessionId: 'ses_adapter', rulesPath, platform: 'opencode' })
}
function event() {
  return { source: 'plugin', type: 'chat.message', sessionId: 'ses_adapter', timestamp: Date.now(), payload: { message: { role: 'user' }, channels: [] } } as any
}

describe('runtimeMeta.adapter — кто пишет', () => {
  test('событие несёт имя адаптера и версию', () => {
    const meta = make().getCurrentRuntimeMeta() as any
    expect(meta.adapter).toBe('opencode-signal-wire')
    expect(typeof meta.adapterVersion).toBe('string')
    expect(meta.adapterVersion.length).toBeGreaterThan(0)
  })

  test('правило, адресованное писателю, срабатывает и называет его', async () => {
    const results: any[] = await make().evaluateHook(event())
    const text = results.filter((r) => r?.type === 'hint').map((r) => r.hintText ?? '').join('\n')
    expect(text).toContain('ПИСАТЕЛЬ opencode-signal-wire')
  })

  test('в поле нет значений окружения и секретов', () => {
    process.env.SYNQTASK_AGENT_SECRET = 'должно-не-попасть-в-поле'
    try {
      const meta = make().getCurrentRuntimeMeta() as any
      const blob = JSON.stringify({ adapter: meta.adapter, adapterVersion: meta.adapterVersion })
      expect(blob).not.toContain('должно-не-попасть-в-поле')
      expect(blob).not.toContain('SECRET')
    } finally {
      delete process.env.SYNQTASK_AGENT_SECRET
    }
  })
})
