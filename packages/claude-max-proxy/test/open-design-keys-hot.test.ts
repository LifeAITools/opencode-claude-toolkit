/**
 * Горячее добавление ключа аккаунта Open Design (слово фаундера 07.12.2026): новая организация
 * не должна требовать перезапуска прокси. Ключ читается из файла `open-design-keys.env` заново,
 * когда файл изменился; окружение процесса — запасной путь.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let dir: string
let file: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'od-keys-'))
  file = join(dir, 'open-design-keys.env')
  process.env.OPEN_DESIGN_KEYS_FILE = file
})
afterEach(() => {
  delete process.env.OPEN_DESIGN_KEYS_FILE
  delete process.env.OD_TEST_ENV_ONLY
  rmSync(dir, { recursive: true, force: true })
})

async function door() {
  const m = await import(`../src/modules/open-design-door.ts?${Math.random()}`)
  return m as typeof import('../src/modules/open-design-door.js')
}

describe('open-design keys — горячее добавление', () => {
  test('ключ, дописанный в файл ПОСЛЕ старта, виден без перезапуска', async () => {
    writeFileSync(file, 'OD_KEY_A=aaa\n')
    const { keyOf } = await door()
    expect(keyOf('OD_KEY_A')).toBe('aaa')
    expect(keyOf('OD_KEY_7')).toBeNull()
    writeFileSync(file, 'OD_KEY_A=aaa\nOD_KEY_7=seven\n')
    utimesSync(file, new Date(), new Date(Date.now() + 5000))   // другая метка правки
    expect(keyOf('OD_KEY_7')).toBe('seven')
  })

  test('нет файла — берётся окружение процесса', async () => {
    process.env.OD_TEST_ENV_ONLY = 'from-env'
    const { keyOf } = await door()
    expect(keyOf('OD_TEST_ENV_ONLY')).toBe('from-env')
  })

  test('файл главнее окружения: заменённый ключ подхватывается без перезапуска', async () => {
    process.env.OD_TEST_ENV_ONLY = 'old'
    writeFileSync(file, 'OD_TEST_ENV_ONLY=new\n')
    const { keyOf } = await door()
    expect(keyOf('OD_TEST_ENV_ONLY')).toBe('new')
  })

  test('разбор: комментарии, пустые строки, кавычки и export', async () => {
    const { parseKeysEnv } = await door()
    const m = parseKeysEnv('# c\n\nA=1\nexport B="two"\nC=\'three\'\nBAD\n=x\nD=\n')
    expect([...m.entries()]).toEqual([['A', '1'], ['B', 'two'], ['C', 'three']])
  })

  test('пустое значение в файле — ключа нет (не пустая строка)', async () => {
    writeFileSync(file, 'OD_KEY_E=\n')
    const { keyOf } = await door()
    expect(keyOf('OD_KEY_E')).toBeNull()
  })
})
