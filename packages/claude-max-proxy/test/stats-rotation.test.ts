/**
 * Ротация claude-max-stats.jsonl по размеру (слово фаундера 07.12.2026: прокси сам чистит за собой).
 * Читатель quota-watcher уже переживает «файл стал короче смещения», поэтому ротация безопасна.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rotateStatsIfNeeded, _resetStatsRotation } from '../src/stats-emitter.js'

let dir: string
let f: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'stats-rot-')); f = join(dir, 's.jsonl'); _resetStatsRotation() })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('rotateStatsIfNeeded', () => {
  test('ниже порога — не ротирует', () => {
    writeFileSync(f, 'a'.repeat(100))
    expect(rotateStatsIfNeeded(f, 10, 1000, 3)).toBe(false)
    expect(existsSync(`${f}.1`)).toBe(false)
  })
  test('выше порога — активный уходит в .1, а счётчик начинается заново', () => {
    writeFileSync(f, 'a'.repeat(100))
    expect(rotateStatsIfNeeded(f, 50, 120, 3)).toBe(true)
    expect(existsSync(f)).toBe(false)
    expect(readFileSync(`${f}.1`, 'utf8')).toBe('a'.repeat(100))
  })
  test('копии сдвигаются, самая старая за пределом keep удаляется', () => {
    writeFileSync(`${f}.1`, 'one'); writeFileSync(`${f}.2`, 'two'); writeFileSync(`${f}.3`, 'three')
    writeFileSync(f, 'z'.repeat(100))
    expect(rotateStatsIfNeeded(f, 50, 120, 3)).toBe(true)
    expect(readFileSync(`${f}.1`, 'utf8')).toBe('z'.repeat(100))
    expect(readFileSync(`${f}.2`, 'utf8')).toBe('one')
    expect(readFileSync(`${f}.3`, 'utf8')).toBe('two')
    expect(existsSync(`${f}.4`)).toBe(false)   // «three» удалена
  })
  test('пустой файл не ротируется, даже если одна строка больше порога', () => {
    writeFileSync(f, '')
    expect(rotateStatsIfNeeded(f, 500, 120, 3)).toBe(false)
    expect(existsSync(`${f}.1`)).toBe(false)
  })
  test('нет файла вовсе — не падает', () => {
    expect(rotateStatsIfNeeded(f, 10, 120, 3)).toBe(false)
  })
  test('порог 0 — ротация выключена', () => {
    writeFileSync(f, 'a'.repeat(5000))
    expect(rotateStatsIfNeeded(f, 10, 0, 3)).toBe(false)
    expect(existsSync(`${f}.1`)).toBe(false)
  })
})
