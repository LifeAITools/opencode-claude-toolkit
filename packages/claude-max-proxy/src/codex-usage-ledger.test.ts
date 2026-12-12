import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendCodexUsage, attributeWeekSteps, ledgerPathFor, priceModels, readCodexUsage, type CodexUsageRow } from './codex-usage-ledger'

const row = (at: number, model: string, freshIn: number, weekPct: number | null, out = 100): CodexUsageRow => ({
  at: new Date(Date.UTC(2026, 11, 12, 12, 0, at)).toISOString(), model, sessionId: 's', freshIn, cachedIn: 1000, out, reasoning: null,
  weekPct, weekResetAt: '2026-12-19T09:56:37.000Z',
})

describe('codex usage ledger', () => {
  test('one file per weekly window, named by the reset day', () => {
    expect(ledgerPathFor('/d', '2026-12-19T09:56:37.000Z')).toBe('/d/codex-usage-2026-12-19.jsonl')
    expect(ledgerPathFor('/d', null)).toBe('/d/codex-usage-unknown.jsonl')
  })

  test('append then read round-trips; a torn last line is skipped', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cu-'))
    appendCodexUsage(dir, row(0, 'gpt-6.2-sol', 10, 1))
    appendCodexUsage(dir, row(1, 'gpt-6.3-astra', 20, 1))
    const path = ledgerPathFor(dir, '2026-12-19T09:56:37.000Z')
    require('node:fs').appendFileSync(path, '{"broken')
    expect(readCodexUsage(path).map(r => r.model)).toEqual(['gpt-6.2-sol', 'gpt-6.3-astra'])
    expect(readFileSync(path, 'utf8').split('\n').length).toBeGreaterThan(2)
  })

  test('a write into an impossible directory never throws', () => {
    expect(() => appendCodexUsage('/proc/definitely/not/here', row(0, 'm', 1, 1))).not.toThrow()
  })

  test('spans are cut at the first time each level is reached; a flicker back is ignored', () => {
    const spans = attributeWeekSteps([
      row(0, 'sol', 1000, 0), row(1, 'sol', 1000, 0), row(2, 'sol', 1000, 1), // 0→1
      row(3, 'sol', 500, 0),                                                  // flicker, same span
      row(4, 'sol', 500, 1), row(5, 'sol', 500, 2),                           // 1→2
    ])
    expect(spans.map(s => [s.fromPct, s.toPct])).toEqual([[0, 1], [1, 2]])
    expect(spans[0]!.perModel['sol']!.freshIn).toBe(3000)
  })

  test('a model is priced only from spans where it dominates', () => {
    const spans = attributeWeekSteps([
      row(0, 'sol', 2_000_000, 0), row(1, 'sol', 0, 1),       // pure sol span: 1% per 2M
      row(2, 'astra', 500_000, 1), row(3, 'astra', 0, 2),      // pure astra span: 1% per 0.5M
      row(4, 'sol', 500_000, 2), row(5, 'astra', 500_000, 3),  // mixed 50/50 span: excluded
    ])
    const prices = Object.fromEntries(priceModels(spans).map(p => [p.model, p]))
    expect(prices['sol']!.pctPerMillionFresh).toBeCloseTo(0.5, 5)
    expect(prices['astra']!.pctPerMillionFresh).toBeCloseTo(2, 5)
    expect(prices['sol']!.spans).toBe(1)
  })

  test('turns without a meter reading are not attributed', () => {
    expect(attributeWeekSteps([row(0, 'sol', 100, null), row(1, 'sol', 100, null)])).toEqual([])
  })
})

describe('roleFromInstructions', () => {
  const { roleFromInstructions } = require('./codex-usage-ledger')
  test('takes the profession line, skipping the generic first line', () => {
    expect(roleFromInstructions('You are an AI agent powered by DeepSeek Harness.\n\nYou are a coding agent.\n\nYou are an agent of an organization.')).toBe('coding agent')
    expect(roleFromInstructions('You are an AI agent powered by DeepSeek Harness.\n\nYou are the validator. Your question is one.')).toBe('validator')
    expect(roleFromInstructions('You are an AI agent powered by DeepSeek Harness.\n\nYou are the project lead of a project in this organization.')).toBe('project lead')
  })
  test('says null when there is nothing to recognise, never guesses', () => {
    expect(roleFromInstructions(undefined)).toBeNull()
    expect(roleFromInstructions('')).toBeNull()
    expect(roleFromInstructions('Plain text with no role at all.')).toBeNull()
    expect(roleFromInstructions('You are an AI agent powered by DeepSeek Harness.')).toBeNull()
  })
})
