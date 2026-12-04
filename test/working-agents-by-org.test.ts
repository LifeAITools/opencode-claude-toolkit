import { describe, test, expect } from 'bun:test'
import { workingAgentsByOrg } from '../src/placement-control.js'

// Слово фаундера 04.12.2026 (TG 100618): число агентов на организации — только работающие,
// не все закреплённые. Замер: relishev 152 закреплено, ходили за 30 минут 11.
const NOW = 1_000_000_000
const WIN = 15 * 60_000

describe('число агентов для выбора организации — только работающие', () => {
  test('мёртвые закрепления не считаются', () => {
    const pins: Array<[string, { orgId: string }]> = [
      ['live-1', { orgId: 'A' }], ['live-2', { orgId: 'A' }],
      ['dead-1', { orgId: 'A' }], ['dead-2', { orgId: 'A' }], ['dead-3', { orgId: 'B' }],
    ]
    const last = new Map<string, number>([
      ['live-1', NOW - 60_000], ['live-2', NOW - WIN + 1000],
      ['dead-1', NOW - WIN - 1000],               // последний ход старше окна
      // dead-2 и dead-3 — отметки хода нет вовсе
    ])
    const m = workingAgentsByOrg(pins, last, NOW, WIN)
    expect(m.get('A')).toBe(2)
    expect(m.get('B')).toBeUndefined()
  })
  test('закрепление без организации не считается, пустой вход — пустая карта', () => {
    expect(workingAgentsByOrg([['x', { orgId: null }]], new Map([['x', NOW]]), NOW, WIN).size).toBe(0)
    expect(workingAgentsByOrg([], new Map(), NOW, WIN).size).toBe(0)
  })
  test('граница окна: ход ровно на краю окна ещё работающий', () => {
    const m = workingAgentsByOrg([['s', { orgId: 'A' }]], new Map([['s', NOW - WIN]]), NOW, WIN)
    expect(m.get('A')).toBe(1)
  })
})

// Поведение выбора: мёртвые закрепления раздувают «число агентов», а модель делит на него скорость
// расхода (`rate × (n+1)/n`). Мёртвые закреплённые в расход окна НИЧЕГО не вносят, поэтому делить
// на них нельзя: организация со 150 мёртвыми выглядела безопаснее для посадки, чем есть.
// Проверяем сам эффект: оценка «времени до стены» при n по закреплённым и n по работающим РАЗНАЯ.
import { assessOrg } from '../src/placement.js'

describe('оценка организации: число агентов — работающие, а не закреплённые', () => {
  const H = 3_600_000
  const org = (activeAgents: number) => ({
    name: 'A',
    windows: [{ name: '5h', util: 0.6, resetAt: NOW + 4 * H }],
    activeAgents,
  })
  test('150 закреплённых и 2 работающих дают РАЗНУЮ оценку времени до стены', () => {
    const byPins = assessOrg(org(150), NOW)
    const byWorking = assessOrg(org(2), NOW)
    expect(byPins.pressureHours).toBeGreaterThan(byWorking.pressureHours)   // лишние мёртвые «успокаивают»
    expect(byPins.pressureHours - byWorking.pressureHours).toBeGreaterThan(0.05)
  })
})
