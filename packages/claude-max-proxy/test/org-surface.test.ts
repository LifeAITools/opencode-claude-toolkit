/**
 * org-surface — overlay the quota roster (windows + status) onto the live org
 * surface, so /admin/orgs answers "all orgs, with windows and status" (S1/D1)
 * instead of identity + token expiry only.
 *
 * The roster is injected, so the merge is asserted as a rule — no disk, no
 * dependence on which orgs this machine happens to hold.
 */

import { describe, test, expect } from 'bun:test'
import { enrichOrgSurface, indexRoster } from '../src/org-surface.js'

const ORG_A = 'aaaa1111-0000'
const ORG_B = 'bbbb2222-0000'

function surface() {
  return {
    orgs: [
      { orgId: ORG_A, orgName: 'A Org', expiresAt: 123, hasRefreshToken: true },
      { orgId: ORG_B, orgName: 'B Org', expiresAt: 456, hasRefreshToken: true },
    ],
    sessions: [{ sessionId: 's1', pinnedOrg: ORG_A, servedOrg: ORG_A }],
  }
}

describe('enrichOrgSurface — roster overlay (S1/D1)', () => {
  test('every vault org gains windows + status from the roster', () => {
    const roster = indexRoster([
      { orgId: ORG_A, status: 'exhausted', windowsKnown: true, util5h: 0.13, util7d: 0.99, level: 'critical' },
      { orgId: ORG_B, status: 'active', windowsKnown: false, util5h: null, util7d: null, level: null },
    ])
    const out = enrichOrgSurface(surface(), roster)

    expect(out.orgs).toHaveLength(2)
    const a = out.orgs.find((o) => o.orgId === ORG_A)!
    expect(a.status).toBe('exhausted')
    expect(a.util7d).toBe(0.99)
    expect(a.level).toBe('critical')
    // Vault identity is preserved (roster supplies windows, not identity).
    expect(a.orgName).toBe('A Org')

    const b = out.orgs.find((o) => o.orgId === ORG_B)!
    expect(b.status).toBe('active')
    expect(b.windowsKnown).toBe(false)
    expect(b.util5h).toBeNull()
  })

  test('an org the roster knows but the vault does not is appended, not lost', () => {
    const roster = indexRoster([{ orgId: 'cccc3333-0000', status: 'token_expired' }])
    const out = enrichOrgSurface(surface(), roster)
    expect(out.orgs.map((o) => o.orgId)).toContain('cccc3333-0000')
  })

  test('an empty roster leaves the surface unchanged', () => {
    const s = surface()
    expect(enrichOrgSurface(s, new Map())).toBe(s)
  })

  // 🔴 Число без возраста неотличимо от правды (рельса number-carries-subject-and-age).
  // Замер 03.12: oeliseva показывала неделю 59% по окну двухдневной давности (carried),
  // а поставщик уже отказывал при 100%. Витрина обязана нести возраст и признак «устарело».
  test('every row with windows carries its age; a carried or old reading is marked stale', () => {
    const NOW = Date.parse('2026-12-05T09:00:00Z')
    const roster = indexRoster([
      { orgId: ORG_A, status: 'active', windowsSource: 'carried', windowsAt: '2026-12-03T09:00:00Z', util7d: 0.59 },
      { orgId: ORG_B, status: 'active', windowsSource: 'measured', windowsAt: '2026-12-05T08:55:00Z', util7d: 0.5 },
    ])
    const out = enrichOrgSurface(surface(), roster, NOW)
    const a = out.orgs.find((o) => o.orgId === ORG_A)!
    const b = out.orgs.find((o) => o.orgId === ORG_B)!
    expect(a.windowsAgeSec).toBe(2 * 24 * 3600)
    expect(a.windowsStale).toBe(true)
    expect(b.windowsAgeSec).toBe(300)
    expect(b.windowsStale).toBe(false)
  })

  test('a measured reading older than the freshness limit is stale too', () => {
    const NOW = Date.parse('2026-12-05T09:00:00Z')
    const roster = indexRoster([
      { orgId: ORG_A, windowsSource: 'measured', windowsAt: '2026-12-05T07:00:00Z', util7d: 0.3 },
    ])
    const a = enrichOrgSurface(surface(), roster, NOW).orgs.find((o) => o.orgId === ORG_A)!
    expect(a.windowsStale).toBe(true)
  })

  test('no windows or no date: age is null (unknown), never zero', () => {
    const roster = indexRoster([{ orgId: ORG_A, windowsSource: 'unknown', windowsAt: null, util7d: null }])
    const a = enrichOrgSurface(surface(), roster, Date.now()).orgs.find((o) => o.orgId === ORG_A)!
    expect(a.windowsAgeSec).toBeNull()
    expect(a.windowsStale).toBeNull()
  })

  test('sessions pass through untouched', () => {
    const roster = indexRoster([{ orgId: ORG_A, status: 'active' }])
    expect(enrichOrgSurface(surface(), roster).sessions).toEqual(surface().sessions)
  })
})

// 🔴 Слово фаундера 07.12.2026: витрина показывала неделю 58%/75% по замеру двухдневной давности,
// пока собственный замер прокси (справочный вызов) час как говорил 100%. Витрина берёт свежее.
describe('enrichOrgSurface — собственный замер прокси новее файла сторожа', () => {
  const at = (iso: string) => Date.parse(iso)
  const windows = (u5: number, u7: number) => [
    { name: '5h', util: u5, resetAt: null },
    { name: 'week', util: u7, resetAt: at('2026-12-10T20:00:00Z') },
  ]

  test('замер прокси новее окон строки — окна и источник берутся из него', () => {
    const s = surface()
    ;(s.orgs[0] as any).usage = { measuredAt: at('2026-12-07T08:00:00Z'), exhausted: false, windows: windows(0, 1) }
    const roster = indexRoster([
      { orgId: ORG_A, status: 'active', windowsSource: 'carried', windowsAt: '2026-12-05T09:55:15Z', util5h: 0, util7d: 0.58 },
    ])
    const a = enrichOrgSurface(s, roster, at('2026-12-07T08:30:00Z')).orgs.find((o) => o.orgId === ORG_A)!
    expect(a.util7d).toBe(1)
    expect(a.windowsSource).toBe('measured')
    expect(a.windowsAt).toBe('2026-12-07T08:00:00.000Z')
    expect(a.windowsAgeSec).toBe(1800)
    expect(a.windowsStale).toBe(false)
    expect(a.reset7dAt).toBe('2026-12-10T20:00:00.000Z')
  })

  test('замер прокси СТАРШЕ окон строки — строка не тронута', () => {
    const s = surface()
    ;(s.orgs[0] as any).usage = { measuredAt: at('2026-12-05T01:00:00Z'), exhausted: false, windows: windows(0, 0.1) }
    const roster = indexRoster([
      { orgId: ORG_A, status: 'active', windowsSource: 'measured', windowsAt: '2026-12-07T08:00:00Z', util5h: 0.4, util7d: 0.6 },
    ])
    const a = enrichOrgSurface(s, roster, at('2026-12-07T08:30:00Z')).orgs.find((o) => o.orgId === ORG_A)!
    expect(a.util7d).toBe(0.6)
  })

  test('поставщик уже отказал (exhausted) — витрина говорит «исчерпана», а не «active»', () => {
    const s = surface()
    ;(s.orgs[0] as any).usage = { measuredAt: at('2026-12-07T08:00:00Z'), exhausted: true, windows: windows(0.1, 0.99) }
    const roster = indexRoster([{ orgId: ORG_A, status: 'active', windowsAt: '2026-12-05T09:55:15Z', util7d: 0.58 }])
    const a = enrichOrgSurface(s, roster, at('2026-12-07T08:30:00Z')).orgs.find((o) => o.orgId === ORG_A)!
    expect(a.status).toBe('exhausted')
    expect(a.level).toBe('critical')
  })

  test('своего замера нет — строка не тронута', () => {
    const roster = indexRoster([{ orgId: ORG_A, status: 'active', windowsAt: '2026-12-05T09:55:15Z', util7d: 0.58 }])
    const a = enrichOrgSurface(surface(), roster, at('2026-12-07T08:30:00Z')).orgs.find((o) => o.orgId === ORG_A)!
    expect(a.util7d).toBe(0.58)
  })
})
