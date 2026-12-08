#!/usr/bin/env bun
/**
 * claude-max-proxy server — Bun HTTP with byte-level Anthropic passthrough.
 *
 * ──────────────────────────────────────────────────────────────
 *  TWO RUNTIME MODES
 * ──────────────────────────────────────────────────────────────
 *
 *  1. GLOBAL mode (default, systemd/launchd managed)
 *       • Singleton per host
 *       • Binds port 5050 (or scans 5050-5099)
 *       • Publishes discovery file (~/.claude/claude-max-proxy.json)
 *       • Refuses to start if another healthy global proxy exists
 *       • Serves ALL consumers: native claude CLI, opencode, Cursor, raw SDK
 *       • Dies only by explicit shutdown (systemctl stop, SIGTERM)
 *
 *  2. EMBEDDED mode (spawned as child by a consumer process)
 *       • Per-consumer instance (e.g. each opencode spawns its own)
 *       • Ignores discovery file, auto-picks free port (5100-5199 range)
 *       • Monitors PROXY_PARENT_PID env — self-terminates when parent dies
 *       • Does NOT write discovery file (wouldn't clash with global)
 *       • Prints {"mode":"embedded","port":N,"pid":M} to stdout on ready
 *
 *  ENV VARS controlling mode:
 *    PROXY_MODE=global|embedded  (default: global)
 *    PROXY_PARENT_PID=<pid>       (required in embedded; proxy dies when PID dies)
 *    PROXY_PORT=<port>            (preferred port; 0 = auto-pick)
 *
 * ──────────────────────────────────────────────────────────────
 *  Routes (same in both modes)
 * ──────────────────────────────────────────────────────────────
 *
 *   POST /v1/messages    — real request passthrough
 *   GET  /health         — quick health check
 *   GET  /stats          — full proxy state (JSON)
 *   GET  /admin/sessions — list all tracked sessions
 *   POST /admin/shutdown — graceful shutdown
 *
 *  Keepalive lifecycle (same in both modes, per X-Claude-Code-Session-Id):
 *   1. Real request arrives → snapshot rawBody+headers+usage
 *   2. engine.notifyRealRequestStart(...)
 *   3. Pipe SSE stream back to client byte-for-byte
 *   4. engine.notifyRealRequestComplete(usage) — starts KA timer
 *   5. Every ~120s: engine fires a KA replay with max_tokens=1
 *   6. On consumer PID death (global: per-session PID; embedded: parent PID):
 *      engine.stop() + in embedded mode, entire process exits.
 */

import { loadConfig } from './config.js'
import { emit, BusEventEmitterAdapter } from './event-bus.js'
import { startLogger } from './logger.js'
import { startGoProactiveRefresh } from './go-proactive-refresh.js'
import { readCatalogAvailabilityConfig, startCatalogAvailability } from './catalog-availability.js'
import { processAlive } from './session-tracker.js'
import { ProxyConfigCredentialsAdapter } from './upstream.js'
import { startHeartbeat } from './heartbeat.js'
import { startStormWatch } from './storm-watch.js'
import { startIdentityWatch } from './identity-watch.js'
import { startDoorWatch } from './door-watch.js'
import { startLocalAlert } from './local-alert.js'
import { startKaPurchaseNotice } from './ka-purchase-notice.js'
import { readLaunchIdentity } from './launch-identity.js'
import { acquireStartSlot, publishDiscoveryState, clearDiscoveryState, getStateFilePath, findFreePort } from './discovery.js'
import { ProxyClient, loadKeepaliveConfig, startRewriteDumpCleanup, readOwnerPassport } from '@life-ai-tools/claude-code-sdk'
import { captureBody, startCaptureCleanup, captureInfo } from './body-capture.js'
import { startStatsEmitter } from './stats-emitter.js'
import { checkDeployDrift, resolveInstallDir } from './deploy-drift.js'
// OpenAI translate imports moved to modules/openai-compat.ts and modules/anthropic.ts

import { readFileSync as _readPkgFs } from 'fs'
import { join as _joinPkg } from 'path'
const PROXY_VERSION: string = (() => {
  // Compiled binaries can't read package.json next to import.meta.dir — the
  // build inlines the version via `--define process.env.CLAUDE_MAX_PROXY_BUILD_VERSION`.
  if (process.env.CLAUDE_MAX_PROXY_BUILD_VERSION) return process.env.CLAUDE_MAX_PROXY_BUILD_VERSION
  try { return JSON.parse(_readPkgFs(_joinPkg(import.meta.dir, '..', 'package.json'), 'utf8')).version ?? '0.0.0' }
  catch { return '0.0.0' }
})()

// ═══ Mode detection ═══════════════════════════════════════════════

/**
 * PROXY_MODE determines which runtime rules apply.
 *   'embedded' — consumer spawned us. We die with the consumer.
 *   'global'   — long-running singleton, systemd-managed.
 */
const PROXY_MODE: 'global' | 'embedded' =
  process.env.PROXY_MODE === 'embedded' ? 'embedded' : 'global'

const PARENT_PID = PROXY_MODE === 'embedded'
  ? parseInt(process.env.PROXY_PARENT_PID ?? '0', 10)
  : 0

if (PROXY_MODE === 'embedded' && (!PARENT_PID || PARENT_PID < 2)) {
  console.error('[claude-max-proxy] EMBEDDED mode requires PROXY_PARENT_PID env var (PID > 1)')
  process.exit(2)
}

// Port scan ranges differ per mode so global and embedded instances can coexist
// on the same host without stealing each other's ports.
//   global:   5050-5099 (reserved, systemd port)
//   embedded: 5100-5199 (per-process scratch)
const PORT_RANGE_MIN = PROXY_MODE === 'embedded' ? 5100 : 5050
const PORT_RANGE_MAX = PROXY_MODE === 'embedded' ? 5199 : 5099

const cfg = loadConfig()

// Start logger FIRST so all subsequent events are captured
const stopLogger = startLogger(cfg)

// Deploy-drift check (Rule #15): warn loudly if live src was hand-edited since
// the last deploy-from-source.sh. installDir = parent of this file's dir
// ($INSTALLED/src/server.ts -> $INSTALLED). Catches the silent-drift failure
// mode that once killed the quota pipeline for 27h.
{
  const installDir = resolveInstallDir(_joinPkg(import.meta.dir, '..'))
  const drift = checkDeployDrift(installDir)
  if (drift.manifestMissing) {
    // A compiled binary sitting next to no manifest is NOT the benign
    // "deployed by hand" case — it means the drift check cannot run at all, and
    // saying so quietly is how it stayed blind for months. Name the directory
    // it looked in, so the next reader can tell "hand-deployed" from "looking
    // in the wrong place".
    const compiled = !!process.env.CLAUDE_MAX_PROXY_BUILD_VERSION
    emit({
      level: compiled ? 'error' : 'info',
      kind: 'DEPLOY_DRIFT_CHECK',
      installDir,
      msg: compiled
        ? `drift check CANNOT RUN: no .deploy-manifest.json in ${installDir} — a compiled binary should always sit beside one; re-deploy via deploy-from-source.sh`
        : `no deploy manifest in ${installDir} — deployed by hand? use deploy-from-source.sh so drift is detectable`,
    })
  } else if (drift.drifted.length > 0) {
    emit({ level: 'error', kind: 'DEPLOY_DRIFT', msg: `${drift.drifted.length} live src file(s) hand-edited since deploy (source ${drift.sourceCommit}, ${drift.deployedAt}): ${drift.drifted.join(', ')} — re-deploy from source`, drifted: drift.drifted })
  } else {
    emit({ level: 'info', kind: 'DEPLOY_CLEAN', msg: `live src matches deploy manifest (source ${drift.sourceCommit}, deployed ${drift.deployedAt})` })
  }
}

emit({
  level: 'info',
  kind: 'PROXY_MODE_START',
  mode: PROXY_MODE,
  parentPid: PARENT_PID || null,
  portRange: `${PORT_RANGE_MIN}-${PORT_RANGE_MAX}`,
})

// ═══ Port selection + discovery gate ═══════════════════════════════

let RUNTIME_PORT: number
let RUNTIME_HOST: string
let publishedDiscovery = false

if (PROXY_MODE === 'global') {
  // Global mode: use discovery to refuse double-start, publish state file.
  const slot = await acquireStartSlot(cfg.proxyHost, cfg.proxyPort)

  if (!slot.shouldStart && slot.reason === 'healthy') {
    const ex = slot.existing
    console.error(`[claude-max-proxy] Healthy GLOBAL proxy already running: pid=${ex.pid} port=${ex.port} since=${ex.startedAt}`)
    console.error(`[claude-max-proxy] State file: ${getStateFilePath()}`)
    console.error(`[claude-max-proxy] Refusing to start second GLOBAL instance. Exiting.`)
    stopLogger()
    process.exit(0)
  }

  if (!slot.shouldStart && slot.reason === 'no_free_port') {
    console.error(`[claude-max-proxy] No free port available in range ${PORT_RANGE_MIN}-${PORT_RANGE_MAX}. Cannot start.`)
    stopLogger()
    process.exit(1)
  }

  RUNTIME_PORT = slot.shouldStart ? slot.port : cfg.proxyPort
  RUNTIME_HOST = slot.shouldStart ? slot.host : cfg.proxyHost
  publishedDiscovery = true  // will publish after bind

  if (RUNTIME_PORT !== cfg.proxyPort) {
    emit({
      level: 'info',
      kind: 'PROXY_CONFIG',
      msg: `Preferred port ${cfg.proxyPort} was occupied — auto-selected free port ${RUNTIME_PORT}`,
    })
  }
} else {
  // Embedded mode: pick free port from embedded range, don't touch discovery.
  // Multiple embedded proxies from different parents coexist on 5100-5199.
  RUNTIME_HOST = cfg.proxyHost
  const preferredPort = cfg.proxyPort >= PORT_RANGE_MIN && cfg.proxyPort <= PORT_RANGE_MAX
    ? cfg.proxyPort : PORT_RANGE_MIN
  // Inline port scan in embedded range (reuses same logic via findFreePort
  // which accepts a preferred hint; fall back to manual scan if needed).
  const port = await findFreePort(RUNTIME_HOST, preferredPort, PORT_RANGE_MIN, PORT_RANGE_MAX)
  if (port === null) {
    console.error(`[claude-max-proxy] EMBEDDED: no free port in ${PORT_RANGE_MIN}-${PORT_RANGE_MAX}`)
    stopLogger()
    process.exit(1)
  }
  RUNTIME_PORT = port
}

emit({
  level: 'info',
  kind: 'PROXY_CONFIG',
  logLevel: cfg.logLevel,
  port: cfg.proxyPort,
  host: cfg.proxyHost,
  kaIntervalSec: cfg.kaIntervalSec,
  credentialsPath: cfg.credentialsPath,
})

// ═══ Body-capture boot — rolling 48h TTL of native CC + opencode bodies ══
// Default ON; disable via CLAUDE_MAX_PROXY_CAPTURE_BODIES=0.
// Files land in captureInfo().dir (default ~/.claude-local/proxy-body-dumps/).
// Sweep timer runs in background; safe to ignore the returned stop fn here.
startCaptureCleanup()

// ═══ Rewrite-guard dump rotation ════════════════════════════════════
// Guard-block/let-through dumps (~660KB each) accumulated unbounded before
// this. TTL 7d + 200MB cap (env: CLAUDE_MAX_PROXY_REWRITE_DUMP_TTL_HOURS /
// _MAX_MB). Sweep every 30min + once on boot.
startRewriteDumpCleanup()

// ═══ Quota pipeline Stage 1: stats emitter ══════════════════════════
// Subscribes to the bus (REAL_REQUEST_COMPLETE / KA_FIRE_COMPLETE) and writes
// the narrow versioned contract to ~/.claude-local/claude-max-stats.jsonl, which
// claude-max-quota-watcher.service (Stage 2) tails. MUST be started here — a
// prior server.ts dropped this call, silently killing the quota pipeline.
const stopStatsEmitter = startStatsEmitter()

emit({
  level: 'info',
  kind: 'BODY_CAPTURE',
  ...captureInfo(),
})

// ═══ ProxyClient (from SDK) — our core orchestrator ════════════════
//
// All cache-keepalive, session tracking, OAuth injection, SSE teeing,
// network-error handling lives in the SDK's ProxyClient. server.ts is
// now a thin HTTP wrapper: it translates Bun Requests to handleRequest()
// calls and serves /health, /stats, /admin routes.
//
// Adapters are lightweight bridges from proxy-package infrastructure
// (event bus, credentials reader) to SDK port interfaces.

const credentialsAdapter = new ProxyConfigCredentialsAdapter(cfg)

// Managed sessions — early init so ProxyClient liveness checker can reference it
import { ManagedSessionService } from './managed-sessions.js'
const managedSessionsSvc = new ManagedSessionService()
managedSessionsSvc.start((e) => emit(e as any))

// Сетевой слепок жизни сессий флота DeepSeek Harness (guard GET /status, токен только на чтение).
// Выключен, пока не задан DSH_FLEET_STATUS_URL; тогда работает один локальный файл, как прежде.
const fleetStatusPoller = createFleetStatusPoller({
  config: fleetStatusConfig(),
  onError: (msg) => console.error(`[claude-max-proxy] слепок флота не получен — «жива» берётся из локального файла: ${msg}`),
})
fleetStatusPoller.start()

// Вытеснение по общему реестру присутствия (29.11.2026): сессию, у хозяина которой текущая уже
// другая, не греем. Только «вытеснена» (false); незнакомое — «не знаю», греется как раньше.
const presenceSupersede = createPresenceSupersede({
  readPresence: contextPresenceReader(),
  onError: (msg) => console.error(`[claude-max-proxy] реестр присутствия не прочитан — вытеснение не применяется: ${msg}`),
})
presenceSupersede.start()

// Решение «греть ли» из SynqTask (member.warm): off — выстрел прогрева пропускаем, сессию не снимаем.
const warmDecision = createWarmDecisionPoller({
  config: warmDecisionConfig(),
  onError: (msg) => console.error(`[claude-max-proxy] решения «греть ли» не прочитаны — греем по своему правилу: ${msg}`),
})
warmDecision.start()

// Жива ли сессия — по реестру присутствия (01.12.2026, слово фаундера TG 98347/98349): «мертва» приходит
// только от сборщика по положительному свидетельству; «не знаю» и нет строки — греем как раньше.
// Выключен, пока не задан SESSION_LIVENESS_URL. Номера сессий берём у самого прокси (замыкание: клиент создаётся ниже).
let listHeldSessionIds: () => string[] = () => []
const sessionLiveness = createSessionLivenessPoller({
  config: sessionLivenessConfig(),
  listSessionIds: () => listHeldSessionIds(),
  lastRequestAt: (sid) => proxyClient.listSessions().find((x) => x.sessionId === sid)?.lastRequestAt,
  onError: (msg) => console.error(`[claude-max-proxy] реестр жизни сессий не прочитан — «мертва» не применяется: ${msg}`),
})
sessionLiveness.start()

const proxyClient = new ProxyClient({
  config: {
    anthropicBaseUrl: cfg.anthropicBaseUrl,
    kaCacheTtlSec: cfg.kaCacheTtlSec,
    kaIntervalSec: cfg.kaIntervalSec,
    kaIdleTimeoutSec: cfg.kaIdleTimeoutSec,
    kaMinTokens: cfg.kaMinTokens,
    kaRewriteWarnIdleSec: cfg.kaRewriteWarnIdleSec,
    kaRewriteWarnTokens: cfg.kaRewriteWarnTokens,
    kaRewriteBlockIdleSec: cfg.kaRewriteBlockIdleSec,
    kaRewriteBlockEnabled: cfg.kaRewriteBlockEnabled,
  },
  credentialsProvider: credentialsAdapter,
  eventEmitter: new BusEventEmitterAdapter(),
  // Модели организаций Anthropic — из реестра провайдеров (слово фаундера 13.11, TG 85158).
  orgModelRules: anthropicOrgModelRules(providerRegistryPath(), msg =>
    console.error(`[claude-max-proxy] реестр провайдеров не разобран — правило моделей Anthropic держит прежнее: ${msg}`)),
  // Custom liveness: PID check + Worker managed session override.
  livenessChecker: {
    isAlive(pid: number): boolean {
      try { process.kill(pid, 0); return true } catch {}
      return managedSessionsSvc.isAliveByPid(pid)
    },
    // Сессии без опознанного процесса (клиент за LiteLLM): флот DeepSeek Harness сам знает,
    // какие из них текущие (14.11.2026, session-f933b5aa снята живой). Не знает — часы.
    // Сначала сетевой слепок сторожа флота (прокси может стоять на другой машине), потом локальный файл.
    // «Жива» от любого источника сильнее «вытеснена»; вытеснение — только когда никто не поручился.
    isWarmOff: (sid: string) => warmDecision.isWarmOff(sid),
    isSessionAlive: (sid: string) => {
      const alive = firstAlive(fleetStatusPoller.isSessionAlive, fleetSessionLiveness(fleetSessionsPath()))(sid)
      if (alive === true) return true
      // «Мертва» от реестра присутствия (положительное свидетельство) сильнее вытеснения; «жива» от него
      // тоже считаем, но вытеснение всё равно может снять: у хозяина текущая уже другая.
      const mirror = combineLiveness(() => undefined, sessionLiveness.isSessionAlive)(sid)
      if (mirror === false) return false
      return presenceSupersede.isSuperseded(sid)
    },
  },
})
listHeldSessionIds = () => proxyClient.listSessions().map((x) => x.sessionId)

// ═══ Credentials watcher ═══════════════════════════════════════════
//
// Token cache in upstream.ts only invalidates on 401. But quota-exhaustion
// returns 429 (NOT 401), so after `claude login` to a new org the proxy
// would keep using the stale cached token for up to ~5min. The watcher makes
// the proxy react immediately to login/refresh.
// 200ms debounce coalesces the read+write storm of credential file rotation.
//
// Watch the DIRECTORY, not the file: `claude login` replaces the file via
// atomic rename, and an inotify watch on the file itself follows the OLD
// inode — it fires once for the first rotation and then silently dies
// (2026-06-11: dead watcher let a stale cross-org token serve for hours).
// A directory watch survives any number of rename-overs. Bun's dir watch
// reports a rename with the SOURCE (temp) filename only, so filtering by
// name misses the rotation — instead accept every event and let the
// debounced handler stat the credentials file: only an actual mtime change
// triggers invalidation. Unrelated dir traffic (log appends) costs one
// statSync per quiet 200ms window — nothing.
import { watch as fsWatch, statSync as fsStatSync } from 'node:fs'
import { dirname as pathDirname } from 'node:path'
let _credsDebounce: ReturnType<typeof setTimeout> | null = null
const credsMtime = (): number | null => {
  try { return fsStatSync(cfg.credentialsPath).mtimeMs } catch { return null }
}
let _lastSeenCredsMtime: number | null = credsMtime()
try {
  fsWatch(pathDirname(cfg.credentialsPath), { persistent: false }, () => {
    if (_credsDebounce) clearTimeout(_credsDebounce)
    _credsDebounce = setTimeout(() => {
      const m = credsMtime()
      if (m === _lastSeenCredsMtime) return   // unrelated dir event — file untouched
      _lastSeenCredsMtime = m
      // Invalidate the token cache AND the org-id cache in lock-step (Layer 1):
      // a cross-org `claude login` flips both files, and resolving them on two
      // independent clocks let real traffic slip onto a new org silently for up
      // to ~5min (the 2026-06-02 incident). notifyCredentialsChanged re-syncs
      // both; pins are untouched so each session HOLDS its old org until an
      // explicit reload.
      proxyClient.notifyCredentialsChanged('fs.watch')
      emit({
        level: 'info',
        kind: 'TOKEN_FILE_CHANGED',
        msg: `Credentials file changed at ${cfg.credentialsPath} — token + org-id caches invalidated`,
      })
    }, 200)
  })
  emit({ level: 'info', kind: 'INFO', msg: `Credentials fs.watch armed on ${pathDirname(cfg.credentialsPath)} (dir mode, mtime-gated)` })
} catch (e: any) {
  // fs.watch can fail if the file doesn't exist yet (fresh install) —
  // not fatal; first `claude login` will create it and next invalidation
  // can only be triggered manually via /admin/disarm or by 401.
  emit({ level: 'error', kind: 'ERROR', msg: `Credentials watch failed: ${e?.message}` })
}

// Backward-compatible alias — heartbeat.ts and admin routes used to reach
// into `tracker`. They now query proxyClient instead.
const tracker = {
  size: () => proxyClient.sessionCount(),
  list: () => proxyClient.listSessions(),
}

// Stale managed session cleanup now handled by ManagedSessionService.start()

// ═══ Heartbeat ═══════════════════════════════════════════════════════
// Still uses its own timer; reads rate limit from proxyClient.

const stopHeartbeat = startHeartbeat(
  cfg, tracker, () => proxyClient.rateLimitSnapshot,
  // T4.1: per-org token health from the SDK OrgVault → HEALTH_HEARTBEAT.
  () => proxyClient.orgTokenHealth(),
)

// ═══ Storm watch ═════════════════════════════════════════════════════
// Notices for itself when refusals start clustering and says so once, with the
// keepalive-vs-resume split. Lives here rather than in an agent's session
// because a watcher that dies with its session is worse than none — twice it
// did exactly that on 2026-08-19 while everyone believed something was
// watching. See storm-watch.ts.

const stopStormWatch = startStormWatch()
const stopIdentityWatch = startIdentityWatch()
// Двери поставщиков: «стоит и отвечает» ≠ «по ней можно ходить» (S5/D5, 17.10.2026).
// Сторож считает по КАЖДОЙ двери долю ПРОШЕДШИХ вызовов за час и говорит один раз, если
// не проходит почти ничего — с причиной (квота / поставщик / вызывающий). Молчит, пока
// дверь Go не настроена: это выбранное нами состояние, оно названо при запуске. Живёт
// здесь по той же причине, что и остальные сторожа: подписчик, умирающий вместе с сессией,
// хуже отсутствующего.
const stopDoorWatch = startDoorWatch(cfg)
// Продление пропусков Go по расписанию — по ВСЕМ организациям реестра, а не только по тем,
// которые позвали. За выключателем GO_TOKEN_REFRESH_ENABLED: пока он не задан, таймера нет
// вовсе. См. go-proactive-refresh.ts — там записано, почему ленивой проверки недостаточно.
const stopGoRefresh = startGoProactiveRefresh(
  {
    registryPath: cfg.goRegistryPath,
    tokensPath: cfg.goTokensPath,
    environ: process.env,
    userAgent: cfg.goUserAgent,
  },
  { log: (line) => console.info(line) },
)
// Донесения доступности в КАТАЛОГ ЗАПУСКА (PUT /availability) — снимок того, что эта машина
// объявляет запускаемым. За выключателем CATALOG_AVAILABILITY_ENABLED: пока он не задан, таймера
// нет вовсе. Почему пустой снимок не отправляется никогда и что именно значит `ok` — записано
// в catalog-availability.ts, потому что там же и соблюдается.
const stopCatalogAvailability = startCatalogAvailability(readCatalogAvailabilityConfig(process.env), {
  log: (line) => console.info(line),
})
// And the alerts leave the log file: detecting a storm and writing it to disk
// is what let a 52-minute outage reach the founder by feel instead of by
// notification on 2026-08-24. See local-alert.ts.
// Распознаватель владельца: тревога записывает его рядом со стоящей сессией и
// потому переживает перезапуск службы — трекер-то начинает с чистой памяти.
// Каталог читается по номеру процесса ЖИВЬЁМ, а не берётся из трекера: трекер
// читает паспорт владельца один раз, при первом запросе сессии, и на диске его
// не держит. Стоящей сессии каталог нужен позже и в другом процессе.
const identityFor = (sid: string, pid: number | null): ReturnType<typeof readLaunchIdentity> => {
  const fromProc = pid !== null ? readLaunchIdentity(pid) : null
  if (fromProc) return fromProc
  const owner = sessionLiveness.ownerOf(sid)
  return owner ? { memberId: owner } : null
}
const stopLocalAlert = startLocalAlert((sid) => {
  const pid = proxyClient.listSessions().find(s => s.sessionId === sid)?.pid ?? null
  return {
    pid,
    cwd: pid !== null ? (readOwnerPassport(pid)?.cwd ?? null) : null,
    // Клеймо из окружения процесса; нет процесса (запрос через litellm: порт источника не наш) — хозяин из
    // реестра присутствия. Это знание, а не догадка: реестр сам называет участника (08.12.2026, сессия 615356d3).
    identity: identityFor(sid, pid),
  }
})

// Строка фаундеру, когда прогрев купил кэш (ka-purchase-notice.ts; «да» фаундера 30.09.2026).
const stopKaPurchaseNotice = startKaPurchaseNotice(
  (sid) => {
    const pid = proxyClient.listSessions().find(s => s.sessionId === sid)?.pid ?? null
    return identityFor(sid, pid)
  },
  (line) => console.error(`[claude-max-proxy] ${line}`),
)

// ═══ Module System ═══════════════════════════════════════════════
//
// Each endpoint family is a self-contained module with its own routes.
// server.ts is a thin router that loads modules and dispatches.

import { loadModules, matchRoute, type ModuleContext } from './module.js'
import { requireControlAuth } from './control-auth.js'
import { setCompatVersion } from './openai-translate.js'
import { detectInstalledCcVersion, resolveCompatVersion } from './cc-version.js'
import { createHealthModule } from './modules/health.js'
import { createAdminModule } from './modules/admin.js'
import { createMcpControlModule } from './modules/mcp-control.js'
import { createAnthropicModule } from './modules/anthropic.js'
import { createOpenAICompatModule } from './modules/openai-compat.js'
import { createSparkResponsesModule } from './modules/spark-responses.js'
import { createGoDoorModule, goDoorReadiness } from './modules/go-door.js'
import { createOpenDesignDoorModule } from './modules/open-design-door.js'
import { anthropicOrgModelRules, providerRegistryPath } from './anthropic-org-models.js'
import { fleetSessionLiveness, fleetSessionsPath } from './fleet-session-liveness.js'
import { createWarmDecisionPoller, warmDecisionConfig } from './warm-decision.js'
import { createSessionLivenessPoller, sessionLivenessConfig, combineLiveness } from './session-liveness-mirror.js'
import { createPresenceSupersede, contextPresenceReader } from './presence-supersede.js'
import { createFleetStatusPoller, fleetStatusConfig, firstAlive } from './fleet-status-liveness.js'

// Compat version: configured value is the FLOOR; the installed Claude Code wins when
// newer (the API gates new models on client version — see cc-version.ts).
{
  const installed = detectInstalledCcVersion()
  const { version, source } = resolveCompatVersion(cfg.ccCompatVersion, installed)
  setCompatVersion(version)
  emit({ level: 'info', kind: 'CC_COMPAT_VERSION', msg: `presenting non-native clients as claude-cli/${version} (from ${source}; configured ${cfg.ccCompatVersion}, installed ${installed ?? 'none'})`, version, source })
}

// Module context — shared across all modules
const moduleCtx: ModuleContext = {
  emit: (e) => emit(e as any),
  config: cfg,
  proxyClient,
  managedSessions: managedSessionsSvc,
  version: PROXY_VERSION,
}

// Instantiate modules
const healthModuleOpts = {
  mode: PROXY_MODE,
  parentPid: PARENT_PID,
  port: RUNTIME_PORT,
  host: RUNTIME_HOST,
  discoveryFile: PROXY_MODE === 'global' ? getStateFilePath() : null,
  moduleStatus: { loaded: [] as string[], failed: [] as { name: string; error: string }[] },
}

const modules = [
  createHealthModule(healthModuleOpts),
  createAdminModule(() => shutdown()),
  createMcpControlModule(),
  createAnthropicModule(),
  createOpenAICompatModule(),
  createSparkResponsesModule(),
  createGoDoorModule(),
  createOpenDesignDoorModule(),
]

// Load all modules (init + collect routes; failed modules' routes skipped)
const { allRoutes, loaded, failed } = loadModules(modules, moduleCtx, (e) => emit(e as any))
healthModuleOpts.moduleStatus = { loaded, failed }

emit({
  level: 'info', kind: 'INFO',
  msg: `Modules loaded: ${loaded.join(', ')}${failed.length ? ` | FAILED: ${failed.map(f => f.name).join(', ')}` : ''}`,
  modulesLoaded: loaded.length,
  modulesFailed: failed.length,
  totalRoutes: allRoutes.length,
})

// 🔴 ДВЕРЬ, КОТОРУЮ НЕЛЬЗЯ ИСПОЛЬЗОВАТЬ, НАЗЫВАЕТСЯ ПРИ ЗАПУСКЕ (S5/D5, 17.10.2026).
// Модуль go-door загружается ВСЕГДА — маршруты /go/* есть в любом случае, — но без
// заданных путей реестра и пропусков каждый вызов получает 503. Снаружи это
// неотличимо от «дверь выкачена и работает»: ровно так сервер kiberos.ai читался
// как готовый, пока проба не показала обратное. Поэтому факт «дверь есть, а ходить
// по ней нечем» говорится вслух здесь, а не выясняется пробой — и он же виден в
// /health (поле doors).
{
  const go = goDoorReadiness(cfg)
  if (!go.configured) {
    emit({
      level: 'info', kind: 'GO_DOOR_UNCONFIGURED',
      msg: `дверь Go загружена, но НЕ настроена: не задано ${go.missing.join(', ')} — `
        + 'маршруты /go/* отвечают 503, пока пути не выставлены',
      missing: go.missing,
    })
  }
}

// ═══ Bun.serve — thin router ═══════════════════════════════════

/**
 * Идёт ли сейчас остановка. Пока идёт, НОВЫЕ запросы получают внятный отказ, а
 * не пустоту.
 *
 * 🔴 ЗАЧЕМ, ЗАМЕР 05.09.2026. Слив при остановке (ниже) сделан, чтобы не рвать
 * уже идущие ходы, и он свою работу делает. Но пока он ждёт — до двадцати
 * секунд, потому что стримы бывают длинными, — служба уже не принимает НОВЫЕ
 * соединения, и они просто обрываются на уровне сокета.
 *
 * Раньше это было терпимо: за дверью стояли агенты, которые молча повторяют.
 * В этот день туда пришёл ЧЕЛОВЕК — фаундер задал вопрос с телефона через
 * чат-сервис, запрос ушёл через пять секунд после начала остановки и остался
 * без ответа вовсе. Владелец чат-сервиса принёс это словами: «раньше в вашу
 * дверь ходили только агенты, а теперь за ней сидит человек и видит пустоту».
 *
 * Поэтому во время слива дверь ОТВЕЧАЕТ: 503 с Retry-After и понятным текстом.
 * Клиент может повторить сам, а человек видит причину вместо тишины.
 */
let isDraining = false
/** Сколько ходов сейчас в полёте — по ним и решается, когда можно уходить. */
let inFlightRequests = 0

/**
 * Токен управляющей плоскости. Отсутствие в окружении — это НЕ «всё разрешено»:
 * `requireControlAuth` при пустом токене закрывает удалённый доступ вовсе, а локальный
 * (loopback) оставляет рабочим. Так служба ведёт себя на этой машине: в systemd-юните
 * ADMIN_TOKEN нет, поэтому правят дверь только свои процессы.
 */
const ADMIN_TOKEN = process.env.ADMIN_TOKEN?.trim() || null

const server = Bun.serve({
  port: RUNTIME_PORT,
  hostname: RUNTIME_HOST,
  idleTimeout: 255,

  async fetch(req, server) {
    const url = new URL(req.url)
    if (isDraining && url.pathname !== '/health') {
      // Ровно столько, сколько служба обычно поднимается: перезапуск занимает
      // секунды, и просить ждать дольше — врать в другую сторону.
      const retryAfterSec = 5
      return new Response(JSON.stringify({
        error: {
          type: 'proxy_restarting',
          message: 'claude-max-proxy перезапускается и сейчас не принимает новые запросы; '
            + `идущие договаривают. Повторите через ${retryAfterSec} с — это не ошибка запроса.`,
          retry_after_sec: retryAfterSec,
        },
      }), {
        status: 503,
        headers: { 'content-type': 'application/json', 'retry-after': String(retryAfterSec) },
      })
    }
    const route = matchRoute(allRoutes, req.method, url.pathname)
    if (!route) return new Response('Not Found', { status: 404 })
    // 🔴 УПРАВЛЯЮЩАЯ ПЛОСКОСТЬ ЗАКРЫТА ДЛЯ ЧУЖИХ (15.11.2026, находка владельца SynqTask).
    // Дверь слушает 0.0.0.0: попутный /v1 нужен боковым контейнерам, но вместе с ним наружу
    // оказывались и /admin/*, где не только чтение списка сессий: /admin/shutdown,
    // /admin/cache-rewrite-ok (согласие на дорогую запись!), /admin/disarm, /admin/quota-ok.
    // Модуль контроля (control-auth.ts) существовал и был НЕ ПОДКЛЮЧЁН — охрана стояла
    // написанной и не работала. Правило: локальный вызов (loopback) проходит без настройки;
    // удалённый — только с Bearer ADMIN_TOKEN, а без настроенного токена удалённый запрещён
    // вовсе (fail-closed). Данные (/v1, /od, /go) намеренно НЕ задеты.
    if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) {
      const denied = requireControlAuth(req, server, ADMIN_TOKEN)
      if (denied) return denied
    }
    // Считаем ход в полёте: слив при остановке ждёт именно этого числа, а не
    // обещания сокета. Стриминговый ответ считается завершённым, когда вернулся
    // объект ответа — тело дочитывает клиент, и держать ради него остановку
    // вечно нельзя.
    inFlightRequests += 1
    try {
      return await route.handler(req, server)
    } finally {
      inFlightRequests -= 1
    }
  },
})

// ═══ Ready announcement (mode-specific) ═══════════════════════════

const endpoint = `http://${RUNTIME_HOST}:${RUNTIME_PORT}`

if (PROXY_MODE === 'global') {
  // Global: publish discovery so other processes (CC, CLI) can find us
  const discoveryState = publishDiscoveryState({
    port: RUNTIME_PORT,
    host: RUNTIME_HOST,
    version: PROXY_VERSION,
  })

  // Emit a clear STARTUP marker (greppable) — tells you exactly which proxy
  // instance is running and where it logs. Distinct from in-process plugin
  // STARTUP events (those go to ~/.claude/claude-max-debug.log).
  emit({
    level: 'info',
    kind: 'STARTUP',
    component: 'standalone-proxy',
    pkg: `@kiberos/claude-max-proxy@${PROXY_VERSION}`,
    mode: 'global',
    port: RUNTIME_PORT,
    host: RUNTIME_HOST,
    pid: process.pid,
    parentPid: process.ppid,
    node: process.version,
    consumer: 'native-claude-code-cli (NOT opencode-plugin)',
    logFiles: { human: cfg.logFile, jsonl: cfg.logJsonl, jsonlHeartbeat: cfg.logJsonlHeartbeat },
    versionEndpoint: `http://${RUNTIME_HOST}:${RUNTIME_PORT}/version`,
  })

  emit({
    level: 'info',
    kind: 'PROXY_STARTED',
    mode: 'global',
    port: RUNTIME_PORT,
    host: RUNTIME_HOST,
    pid: process.pid,
    discoveryFile: getStateFilePath(),
    endpoint: discoveryState.endpoint,
  })
} else {
  // Embedded: print JSON to stdout so parent can read port assignment.
  // This is the ONLY line the parent should parse from our stdout.
  // Format: single line, unbuffered, JSON object with type='ready'.
  console.log(JSON.stringify({
    type: 'ready',
    mode: 'embedded',
    pid: process.pid,
    parentPid: PARENT_PID,
    host: RUNTIME_HOST,
    port: RUNTIME_PORT,
    endpoint,
    version: PROXY_VERSION,
  }))

  // Same STARTUP marker as global mode — distinguishes embedded instances.
  emit({
    level: 'info',
    kind: 'STARTUP',
    component: 'standalone-proxy',
    pkg: `@kiberos/claude-max-proxy@${PROXY_VERSION}`,
    mode: 'embedded',
    port: RUNTIME_PORT,
    host: RUNTIME_HOST,
    pid: process.pid,
    parentPid: PARENT_PID,
    node: process.version,
    consumer: `parent-pid=${PARENT_PID} (typically native CC CLI spawned us)`,
    logFiles: { human: cfg.logFile, jsonl: cfg.logJsonl, jsonlHeartbeat: cfg.logJsonlHeartbeat },
    versionEndpoint: `http://${RUNTIME_HOST}:${RUNTIME_PORT}/version`,
  })

  emit({
    level: 'info',
    kind: 'PROXY_STARTED',
    mode: 'embedded',
    port: RUNTIME_PORT,
    host: RUNTIME_HOST,
    pid: process.pid,
    parentPid: PARENT_PID,
    endpoint,
  })
}

// ═══ Embedded mode: watch parent PID, self-terminate on parent death ═══

let parentWatcher: ReturnType<typeof setInterval> | null = null
if (PROXY_MODE === 'embedded' && PARENT_PID > 0) {
  // Poll parent liveness every 2s. When kernel reaps the parent, the child
  // (us) is re-parented to init (PID 1) but kill(PARENT_PID, 0) will fail.
  // Tight 2s interval gives at most ~2s of orphan time before we self-exit.
  parentWatcher = setInterval(() => {
    if (!processAlive(PARENT_PID)) {
      emit({
        level: 'info',
        kind: 'PROXY_PARENT_GONE',
        parentPid: PARENT_PID,
        msg: `Parent PID ${PARENT_PID} died, self-terminating (embedded mode)`,
      })
      // Give logger 100ms to flush, then hard-exit
      setTimeout(() => shutdown(), 100)
    }
  }, 2_000)
  if (parentWatcher && typeof parentWatcher === 'object' && 'unref' in parentWatcher) {
    (parentWatcher as any).unref()
  }
}

// ═══ Shutdown ═══════════════════════════════════════════════════

/** Сколько ждать уже идущие запросы, прежде чем оборвать их. Ноль возвращает прежнее поведение. */
const DRAIN_MS = Number(process.env.PROXY_DRAIN_MS ?? 20_000)

/**
 * 🔴 ПЕРЕЗАПУСК НЕ ДОЛЖЕН РВАТЬ ТЕХ, КТО СЕЙЧАС ГОВОРИТ. Требование фаундера, 2026-08-17:
 * «перезапуск должен подхватить всё, что сейчас активное, и продолжить с них».
 *
 * До этого здесь стояло `server.stop(true)`, а `true` в Bun — это дословно «Immediately terminate
 * in-flight requests» (его собственные типы, serve.d.ts:841). То есть каждый перезапуск обрывал
 * ход любого агента, который в этот момент ждал ответ модели, — а ходы бывают минутами, и
 * оборванный выглядит для агента ошибкой API, неотличимой от настоящей.
 *
 * Теперь: перестаём принимать НОВЫЕ соединения и даём идущим договорить. Потолок нужен, потому что
 * стриминг бывает и очень длинным, а systemd ждать вечно не станет: после него — прежний обрыв,
 * названный в журнале, а не тихий.
 */
async function shutdown(): Promise<void> {
  // Первым делом — сказать новым, что мы уходим. До этой строки они обрывались
  // молча, и человек за дверью видел пустоту (05.09.2026).
  isDraining = true
  if (parentWatcher) clearInterval(parentWatcher)
  stopStatsEmitter()
  stopHeartbeat()
  stopStormWatch()
  stopIdentityWatch()
  stopGoRefresh()
  stopCatalogAvailability()
  stopLocalAlert()
  stopKaPurchaseNotice()
  // ProxyClient owns reaper + engine lifecycle. Stopping it cleans everything.
  proxyClient.stop()
  if (DRAIN_MS > 0) {
    // 🔴 ДВЕРЬ ОСТАЁТСЯ ОТКРЫТОЙ ВЕСЬ СЛИВ, И ЭТО ГЛАВНОЕ ОТЛИЧИЕ ОТ ПРЕЖНЕГО.
    // Раньше здесь стояло `server.stop(false)` — «не принимать новые, дать
    // текущим закончиться». Текущим он давал, а новые обрывались на уровне
    // сокета, молча, и всё то время, пока идёт слив (до двадцати секунд).
    // 05.09.2026 в это окно попал живой вопрос фаундера с телефона: ушёл через
    // пять секунд после начала остановки и не получил ничего.
    //
    // Теперь сокет не закрывается: новые получают 503 с Retry-After (см. fetch),
    // а уходим мы, когда договорят СВОИ ходы — по счётчику в полёте, а не по
    // обещанию сокета.
    const until = Date.now() + DRAIN_MS
    while (inFlightRequests > 0 && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 100))
    }
    if (inFlightRequests > 0) {
      console.error(`[shutdown] ${inFlightRequests} запрос(ов) не закончились за ${DRAIN_MS}ms — обрываю`)
    }
    server.stop(true)
  } else {
    server.stop(true)
  }
  // Only clear discovery if WE wrote it (global mode only)
  if (PROXY_MODE === 'global') clearDiscoveryState()
  stopLogger()
  process.exit(0)
}

process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
process.on('SIGHUP', shutdown)   // also handle SIGHUP for embedded parent-kill scenarios

// Never crash on unhandled errors — proxy must stay alive.
process.on('uncaughtException', (err) => {
  emit({ level: 'error', kind: 'ERROR', msg: `uncaughtException: ${err?.message}`, stack: err?.stack?.split('\n').slice(0, 4) })
})
process.on('unhandledRejection', (reason: any) => {
  // Log the stack (mirrors uncaughtException above) so a recurring rejection is
  // LOCATABLE — without it `null is not an object` floods the log with no origin.
  emit({ level: 'error', kind: 'ERROR', msg: `unhandledRejection: ${reason?.message ?? reason}`, stack: reason?.stack?.split('\n').slice(0, 6) })
})
