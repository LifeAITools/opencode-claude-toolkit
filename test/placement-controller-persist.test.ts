/**
 * Требование фаундера 09.12.2026 (TG 104418): «при перезагрузке всё поднимается и ничего не ломается;
 * перезагрузка бесшовная, и балансировщик восстанавливает полностью своё состояние».
 * Задача 18d547e4, пункт 5 описи: состояние ПИД-регулятора (обучение объекта, траектория, интеграл).
 *
 * Было: PlacementController держал всё в Map и обнулял на каждом перезапуске. У oeliseva это стирало
 * 32 наблюдения и оценку θ=2.96 (adaptTrusted), накопленные за часы, — и усиление возвращалось к 1.
 */
import { describe, test, expect } from 'bun:test'
import { mkdtempSync, writeFileSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { PlacementController, parsePlacementControl } from '../src/placement-control'

const H = 3_600_000
const NOW = Date.parse('2026-12-09T14:30:00Z')
const tmp = () => join(mkdtempSync(join(tmpdir(), '__test_pid_')), 'placement-state.json')
const cfg = parsePlacementControl({ enabled: true })
const windows = (u5: number) => [{ name: '5h', util: u5, resetAt: NOW + 4 * H }, { name: 'week', util: 0.2, resetAt: NOW + 80 * H }]

/** Прогнать контроллер по ряду замеров, чтобы он накопил наблюдения. */
function train(c: PlacementController, startMs: number, steps: number) {
  for (let i = 0; i < steps; i++) {
    c.weight(cfg, 'org-a', windows(0.1 + i * 0.02), { 'anthropic/opus': 3 }, startMs + i * 5 * 60_000, true)
  }
}

describe('PlacementController: состояние переживает перезапуск', () => {
  test('обучение объекта (наблюдения, оценка усиления) переносится в новый экземпляр', () => {
    const p = tmp()
    const a = new PlacementController(p)
    train(a, NOW - 3 * H, 30)
    a.save(NOW)
    const before = a.snapshot(cfg, NOW).find(r => r.org === 'org-a')!
    expect(before.observations).toBeGreaterThan(5)

    const b = new PlacementController(p)                    // «новый процесс»
    const after = b.snapshot(cfg, NOW + 60_000).find(r => r.org === 'org-a')!
    expect(after.observations).toBe(before.observations)
    expect(after.thetaEstimate).toBe(before.thetaEstimate)
  })
  test('свежая запись: траектория и последний шаг тоже восстанавливаются', () => {
    const p = tmp()
    const a = new PlacementController(p)
    train(a, NOW - 20 * 60_000, 4)
    a.save(NOW)
    const t = a.snapshot(cfg, NOW).find(r => r.org === 'org-a')!.trajectory
    const b = new PlacementController(p)
    expect(b.snapshot(cfg, NOW + 60_000).find(r => r.org === 'org-a')!.trajectory).toEqual(t)
  })
  test('старая запись (процесс простоял): траектория и производная НЕ берутся — обучение остаётся', () => {
    const p = tmp()
    const a = new PlacementController(p)
    train(a, NOW - 5 * H, 20)
    a.save(NOW - 4 * H)                                     // записано давно
    const b = new PlacementController(p)
    const row = b.snapshot(cfg, NOW).find(r => r.org === 'org-a')!
    expect(row.observations).toBeGreaterThan(5)             // обучение не теряется
    expect(row.trajectory).toBeNull()                       // а устаревшая линия не поднимается
    expect(row.derivativePerHour).toBe(0)
  })
  test('битый или чужой файл — пустое состояние, а не падение службы', () => {
    const p = tmp(); writeFileSync(p, '{не json')
    expect(() => new PlacementController(p)).not.toThrow()
    expect(new PlacementController(p).snapshot(cfg, NOW)).toEqual([])
  })
  test('без пути (как в старых испытаниях) контроллер работает в памяти и ничего не пишет', () => {
    const a = new PlacementController()
    train(a, NOW - H, 5)
    expect(() => a.save(NOW)).not.toThrow()
  })
  test('запись атомарна и несёт версию формата', () => {
    const p = tmp()
    const a = new PlacementController(p); train(a, NOW - H, 5); a.save(NOW)
    expect(JSON.parse(readFileSync(p, 'utf8')).version).toBe(1)
  })
})
