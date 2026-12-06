/**
 * Tests: claude-max-proxy/src/body-capture.ts — the size cap is only as hard as the sweep is frequent.
 * 06.12.2026: dumps grew ~20 MB/min, a 30-min pass let the dir reach 1.3 GB against a 500 MB cap.
 */
import { describe, test, expect } from 'bun:test'
import { SWEEP_INTERVAL_MS } from '../src/body-capture.js'

describe('body-capture sweep interval', () => {
  test('sweep runs at least once a minute, so the cap overshoots by at most ~a minute of dumps', () => {
    expect(SWEEP_INTERVAL_MS).toBeLessThanOrEqual(60_000)
  })
})
