/**
 * Test bootstrap — runs BEFORE any test module imports anything.
 * Sets CLAUDE_KEEPALIVE_CONFIG_PATH to a fixture so SSOT-reading code
 * sees a stable test config instead of host's ~/.claude/keepalive.json.
 *
 * Wired via bunfig.toml: [test] preload = ["./test/_setup-keepalive-fixture.ts"]
 */
import { writeFileSync, mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// Хранилище токенов организаций — своё на прогон, не боевое (~/.claude-local/org-vault.json).
// Ставится ДО загрузки любого модуля: путь по умолчанию читается при импорте.
process.env.CLAUDE_ORG_VAULT_PATH ??= join(mkdtempSync(join(tmpdir(), '__test_org_vault_')), 'org-vault.json')
// Стены организаций (src/org-wall-state.ts) — тоже своё на прогон: 46 испытаний создают ProxyClient, и без этого каждое писало бы в боевой файл.
// Состояние регулятора — тоже своё на прогон (иначе ProxyClient испытаний писал бы в боевой placement-state.json).
process.env.CLAUDE_PLACEMENT_STATE_PATH ??= join(mkdtempSync(join(tmpdir(), '__test_placement_')), 'placement-state.json')
// Файл увиденных сессий — тоже своё на прогон (ProxyClient испытаний писал бы в боевой proxy-seen-sessions.json).
process.env.CLAUDE_PROXY_SEEN_PATH ??= join(mkdtempSync(join(tmpdir(), '__test_seen_path_')), 'proxy-seen-sessions.json')
process.env.CLAUDE_ORG_WALL_STATE_PATH ??= join(mkdtempSync(join(tmpdir(), '__test_org_wall_')), 'org-wall-state.json')

const FIXTURE_PATH = '/tmp/__test_keepalive_fixture_global.json'
writeFileSync(FIXTURE_PATH, JSON.stringify({
  enabled: true,
  cacheTtlSec: 300,         // legacy 5m TTL — most tests assume this
  safetyMarginSec: 15,
  intervalSec: 60,
  idleTimeoutSec: null,
  // Rewrite guard ON for test/rewrite-guard.test.ts. Harmless to other tests:
  // the guard only blocks idle>ttl non-first requests, which fast unit tests
  // never produce (they use the default 300s proxy TTL, not this).
  rewriteGuard: {
    enabled: true,
    minRewriteTokens: 1000,
    // Cold-start blocking threshold (founder 2026-06-12). Test bodies are ~6KB
    // (~1.5k tok) so ordinary first requests stay far below; the dedicated
    // cold-start tests send ~240KB (~60k tok) to cross it.
    minColdStartTokens: 50000,
    overrideMarker: '[cache-rewrite-ok]',
    // Hermetic consent-grant store — never touch the host's
    // ~/.claude-local/cache-rewrite-grants.json from a test.
    consentGrantPath: '/tmp/__test_cache_rewrite_grants.json',
    consentGrantTtlSec: 180,
  },
  // Quota guard ON for test/quota-guard.test.ts. Harmless to every other test
  // BY CONSTRUCTION, not by luck: the guard needs a per-account 5h utilisation
  // reading, and that only exists once a mocked upstream answers with
  // `anthropic-ratelimit-unified-5h-utilization` + `anthropic-organization-id`.
  // Suites whose mock answers without those headers have util5h === null and
  // are never judged.
  quotaGuard: {
    enabled: true,
    blockAtUtil5h: 0.95,
    overrideMarker: '[quota-ok]',
    // Hermetic grant store — never the host's ~/.claude-local/ file.
    consentGrantPath: '/tmp/__test_quota_guard_grants.json',
  },
}))
process.env.CLAUDE_KEEPALIVE_CONFIG_PATH = FIXTURE_PATH

// KA snapshot store — point every test at a throwaway file. A ProxyClient that
// falls back to the default path reads the LIVE daemon's snapshot file (~70 MB,
// the whole fleet), revives all of it inside the test process, and writes it
// back on stop(). Measured 2026-08-18: a fresh test suite revived 30+ live
// sessions before the first assertion ran.
process.env.CLAUDE_KA_SNAPSHOT_PATH = '/tmp/__test_ka_snapshots_global.json'

// Debug log — the LIVE ~/.claude/claude-max-debug.log is what incident analysis reads.
// Measured 2026-10-01: a single suite run appended hundreds of fake KA_* / TOKEN_ROTATION
// lines there, labelled only by `prog=<test file>`. See src/debug-log-path.ts.
process.env.CLAUDE_MAX_DEBUG_LOG = '/tmp/__test_claude_max_debug.log'
