import { describe, expect, test } from 'bun:test'
import { createPresenceSupersede, projectOfBinding, PRESENCE_MAX_SNAPSHOT_AGE_MS, type PresenceRecord } from './presence-supersede.js'

const SPAWN = Date.parse('2026-11-29T06:54:22Z')
const rec = (binding: string, session: string, over: Partial<PresenceRecord> = {}): PresenceRecord =>
  ({ binding_id: binding, session_id: session, alive: true, spawned_at: '2026-11-29T06:54:22Z', ...over })
const DIR = '-home-relishev-projects-vibe-deepseek-harness'

function make(records: PresenceRecord[], tr: Record<string, { projectDir: string; mtimeMs: number }>) {
  const clock = { t: 1_000_000 }
  const s = createPresenceSupersede({
    readPresence: async () => records, transcript: id => tr[id] ?? null, now: () => clock.t,
  })
  return { s, clock }
}

describe('вытеснение сессии по реестру присутствия', () => {
  test('привязка → проект', () => {
    expect(projectOfBinding('vibe_deepseek-harness_owner_01')).toBe('vibe-deepseek-harness')
    expect(projectOfBinding('dsh-kibctl-01')).toBeNull()
  })

  test('у хозяина текущая другая, живая, старая молчит с её рождения — вытеснена', async () => {
    const { s } = make([rec('vibe_deepseek-harness_owner_01', 'e1590540')], { c1fd8db0: { projectDir: DIR, mtimeMs: SPAWN - 60_000 } })
    await s.refresh()
    expect(s.isSuperseded('c1fd8db0')).toBe(false)
  })

  test('сама текущая — не вытеснена', async () => {
    const { s } = make([rec('vibe_deepseek-harness_owner_01', 'e1590540')], { e1590540: { projectDir: DIR, mtimeMs: SPAWN + 5 } })
    await s.refresh()
    expect(s.isSuperseded('e1590540')).toBeUndefined()
  })

  test('старую вернули в работу (запись свежее рождения новой) — «не знаю»', async () => {
    const { s } = make([rec('vibe_deepseek-harness_owner_01', 'e1590540')], { c1fd8db0: { projectDir: DIR, mtimeMs: SPAWN + 1000 } })
    await s.refresh()
    expect(s.isSuperseded('c1fd8db0')).toBeUndefined()
  })

  test('новая не жива или без времени рождения — «не знаю»', async () => {
    for (const over of [{ alive: false }, { spawned_at: null }]) {
      const { s } = make([rec('vibe_deepseek-harness_owner_01', 'e1590540', over)], { c1fd8db0: { projectDir: DIR, mtimeMs: SPAWN - 1 } })
      await s.refresh()
      expect(s.isSuperseded('c1fd8db0')).toBeUndefined()
    }
  })

  test('в проекте два места — неоднозначно, не трогаем', async () => {
    const { s } = make([rec('vibe_deepseek-harness_owner_01', 'e1590540'), rec('vibe_deepseek-harness_dev_01', 'zzz')],
      { c1fd8db0: { projectDir: DIR, mtimeMs: SPAWN - 1 } })
    await s.refresh()
    expect(s.isSuperseded('c1fd8db0')).toBeUndefined()
  })

  test('чужой проект и сессия без записи — «не знаю»', async () => {
    const { s } = make([rec('vibe_deepseek-harness_owner_01', 'e1590540')], { x: { projectDir: '-home-relishev-projects-vibe-kibctl', mtimeMs: 1 } })
    await s.refresh()
    expect(s.isSuperseded('x')).toBeUndefined()
    expect(s.isSuperseded('session-без-записи')).toBeUndefined()
  })

  test('до первого чтения и по старому слепку — «не знаю»; ошибка чтения слепок не стирает, он стареет', async () => {
    const records = [rec('vibe_deepseek-harness_owner_01', 'e1590540')]
    const tr = { c1fd8db0: { projectDir: DIR, mtimeMs: SPAWN - 1 } }
    const { s, clock } = make(records, tr)
    expect(s.isSuperseded('c1fd8db0')).toBeUndefined()
    await s.refresh()
    expect(s.isSuperseded('c1fd8db0')).toBe(false)
    clock.t += PRESENCE_MAX_SNAPSHOT_AGE_MS + 1
    expect(s.isSuperseded('c1fd8db0')).toBeUndefined()
  })

  test('падение чтения реестра не бросает', async () => {
    const errs: string[] = []
    const s = createPresenceSupersede({ readPresence: async () => { throw new Error('нет реестра') }, onError: m => errs.push(m) })
    expect(await s.refresh()).toBe('нет реестра')
    expect(errs).toEqual(['нет реестра'])
    expect(s.isSuperseded('любая')).toBeUndefined()
  })

  test('контракт рельсы no-idle-reap: ответ только false или undefined — никогда true, и без записи разговора не снимает', async () => {
    const records = [rec('vibe_deepseek-harness_owner_01', 'e1590540')]
    const tr = { a: { projectDir: DIR, mtimeMs: SPAWN - 1 }, b: { projectDir: DIR, mtimeMs: SPAWN + 1 } }
    const { s } = make(records, tr)
    await s.refresh()
    for (const id of ['a', 'b', 'e1590540', 'нет-записи', '']) {
      expect([false, undefined]).toContain(s.isSuperseded(id))
    }
    expect(s.isSuperseded('нет-записи')).toBeUndefined()
  })
})
