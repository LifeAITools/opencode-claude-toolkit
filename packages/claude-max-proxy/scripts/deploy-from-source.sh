#!/bin/bash
# deploy-from-source — the ONE repeatable way to deploy claude-max-proxy.
#
# WHY THIS EXISTS (Rule #15 deploy-and-verify-live):
# The live install at $INSTALLED was historically hand-edited in place, so it
# silently drifted from source — which once dropped the stats-emitter startup and
# killed the quota pipeline for 27h unnoticed. This script makes deploy a pure,
# repeatable function of source.
#
# RUNTIME = COMPILED BINARIES (since 2026-06-10). The systemd units run
# self-contained binaries from $INSTALLED/bin/ — the service has ZERO runtime
# dependency on $INSTALLED/node_modules. (On 2026-06-10 a partial dependency
# sync import-crashed the src-mode proxy 129 times until systemd StartLimit.)
# src/ + node_modules are still synced for the TUI (`claude-max watch`),
# debugging, and as a documented fallback — but the service never reads them.
#
# NEVER hand-edit $INSTALLED again. Edit source, run this.
#
# Usage:
#   bash deploy-from-source.sh --dry-run   # show what would change, no writes
#   bash deploy-from-source.sh --wait-codex  # wait for outstanding Codex streams before restart
#   bash deploy-from-source.sh             # backup -> build -> deploy -> restart -> verify
set -euo pipefail

SRC_REPO=/home/relishev/projects/vibe/claude-code-sdk
PROXY_PKG_DIR=$SRC_REPO/packages/claude-max-proxy
PROXY_SRC=$PROXY_PKG_DIR/src
PROXY_PKG=$PROXY_PKG_DIR/package.json
SDK_DIST=$SRC_REPO/dist
SDK_PKG=$SRC_REPO/package.json
INSTALLED=/home/relishev/.local/share/claude-max-proxy
SDK_DST=$INSTALLED/node_modules/@life-ai-tools/claude-code-sdk
MANIFEST=$INSTALLED/.deploy-manifest.json
BACKUP_ROOT=/home/relishev/.claude-local/proxy-backups
UNIT_DIR=$HOME/.config/systemd/user
BUN=$HOME/.bun/bin/bun

PLATFORM_SUFFIX=linux-x64
PROXY_BIN_NAME=claude-max-proxy-$PLATFORM_SUFFIX
WATCHER_BIN_NAME=claude-max-quota-watcher-$PLATFORM_SUFFIX

DRY=0; [ "${1:-}" = "--dry-run" ] && DRY=1
log(){ echo "[$(date +%H:%M:%S)] $*"; }

# Preview drift before doing anything
log "diff: live src vs source src"
diff -rq "$INSTALLED/src" "$PROXY_SRC" 2>/dev/null | grep -vE '\.bak|\.broken|node_modules' || log "  (in sync)"

if [ "$DRY" = 1 ]; then log "DRY-RUN — no changes"; exit 0; fi

# 1. Backup
BK="$BACKUP_ROOT/deploy-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BK"
cp -a "$INSTALLED/src" "$BK/src"
[ -d "$INSTALLED/config" ] && cp -a "$INSTALLED/config" "$BK/config"
cp -a "$INSTALLED/package.json" "$BK/package.json"
[ -d "$SDK_DST/dist" ] && cp -a "$SDK_DST/dist" "$BK/sdk-dist"
[ -d "$INSTALLED/bin" ] && cp -a "$INSTALLED/bin" "$BK/bin"
log "backup -> $BK"

# 1b. Keep only the newest deploy backups. Each one is ~274 MB (two compiled
#     binaries), and until 2026-09-25 NOTHING pruned them: 160 deploys = 34 GB,
#     with the system disk at 99% (measured by vibe-kibctl-owner). Rollback needs
#     the last few; anything older is a rebuild from git.
KEEP_DEPLOY_BACKUPS=${KEEP_DEPLOY_BACKUPS:-10}
pruned=0
while IFS= read -r old; do
  rm -rf -- "$BACKUP_ROOT/$old"; pruned=$((pruned + 1))
done < <(ls -1 "$BACKUP_ROOT" | grep -E '^deploy-[0-9]{8}-[0-9]{6}$' | sort -r | tail -n +$((KEEP_DEPLOY_BACKUPS + 1)))
[ "$pruned" -gt 0 ] && log "pruned $pruned old deploy backup(s), keeping newest $KEEP_DEPLOY_BACKUPS"

# 2. Sync src (recursive, incl. modules/). Additive — NOT --delete: the live
#    tree holds non-source state that must survive (.claude/ hook state, *.bak
#    manual backups). Stale source-removed files are surfaced by the dry-run diff
#    above for manual review instead of being auto-nuked.
rsync -a --exclude='.claude' --exclude='*.bak*' --exclude='*.broken' "$PROXY_SRC/" "$INSTALLED/src/"
cp "$PROXY_PKG" "$INSTALLED/package.json"
# config/ is RUNTIME for the timer scripts, not just source: quota-unified.ts reads
# `config/providers.yaml` (via import.meta.dir/../config) to name a provider's models
# when the provider does not return them itself. Until 2026-11-05 this directory was
# never synced, so on the installed copy the registry was absent and `models` came out
# empty for every provider — the presence reader then could not map model -> provider
# and every OpenDesign/Go row degraded to `quota_absent: no_choice_yet`.
if [ -d "$PROXY_PKG_DIR/config" ]; then
  # 🔴 ВОРОТА: битый реестр не выкладывается. 15.11.2026 кривой отступ в providers.yaml
  # доехал до боя и уронил дверь OpenDesign (503 «provider registry is not readable»).
  "$BUN" run "$PROXY_PKG_DIR/scripts/validate-registry.ts" "$PROXY_PKG_DIR/config/providers.yaml" \
    || { log "REGISTRY INVALID — aborting deploy, live config untouched"; exit 1; }
  mkdir -p "$INSTALLED/config"
  rsync -a --exclude='*.bak*' --exclude='*.broken' "$PROXY_PKG_DIR/config/" "$INSTALLED/config/"
  log "config synced (provider registry for quota-unified)"
fi
log "src synced (TUI/debug/fallback only — service runs the binary)"

# 3a. Install registry deps with the FULL transitive closure (TUI deps).
#     Hand-syncing individual packages is FORBIDDEN here: on 2026-06-10 a
#     partial sync (ucm-schema+zod+ajv without ajv's fast-deep-equal)
#     import-crashed the proxy 129 times until systemd StartLimit.
log "bun install (full dependency closure, TUI/fallback)"
( cd "$INSTALLED" && "$BUN" install --no-save >/dev/null 2>&1 ) \
  || { log "BUN INSTALL FAILED in $INSTALLED — aborting deploy"; exit 1; }

# 3b. Rebuild SDK from source — the compiled binary bundles the SDK via the
#     monorepo symlink (node_modules/@life-ai-tools/claude-code-sdk -> repo root,
#     entry = dist/index.js), so a stale dist = stale code INSIDE the binary.
#     (2026-05-28 thinking-block flood: fix in source, stale bundle deployed.)
log "building SDK bundle from source"
( cd "$SRC_REPO" && "$BUN" run build >/dev/null 2>&1 ) || { log "SDK BUILD FAILED — aborting deploy"; exit 1; }
rm -rf "$SDK_DST/dist"; cp -a "$SDK_DIST" "$SDK_DST/dist"
cp "$SDK_PKG" "$SDK_DST/package.json"
log "SDK synced ($(grep -o '"version": "[^"]*"' "$SDK_DST/package.json" | head -1))"

# 3b-bis. Build proxy-core (the dump SCHEMA, FR-21/D6, lives there) and keep the
#     proxy's resolution of it a MONOREPO SYMLINK — exactly like the SDK.
#     🔴 NOT a `file:` dep: bun would COPY it into node_modules AND `bun install`
#     in $INSTALLED would then FAIL (its ../proxy-core does not exist there),
#     aborting every deploy (measured 2026-10-17). The link is the only form that
#     survives BOTH trees, so it is created here rather than declared.
log "building proxy-core from source"
( cd "$SRC_REPO/packages/proxy-core" && "$BUN" run build >/dev/null 2>&1 ) \
  || { log "PROXY-CORE BUILD FAILED — aborting deploy"; exit 1; }
mkdir -p "$PROXY_PKG_DIR/node_modules/@kiberos"
rm -rf "$PROXY_PKG_DIR/node_modules/@kiberos/proxy-core"
ln -sfn ../../../proxy-core "$PROXY_PKG_DIR/node_modules/@kiberos/proxy-core"
log "proxy-core built + linked from monorepo"

# 3c. Compile the runtime binaries (server + quota-watcher) and install them.
#     Version is inlined at build time (--define) so /version reports truth.
log "compiling binaries ($PLATFORM_SUFFIX)"
( cd "$PROXY_PKG_DIR" && "$BUN" run scripts/build-proxy.ts --target=bun-$PLATFORM_SUFFIX >/dev/null 2>&1 ) \
  || { log "BINARY BUILD FAILED — aborting deploy"; exit 1; }
mkdir -p "$INSTALLED/bin"
# Stage with a temp name then mv: replacing a running binary in place corrupts
# the mapped executable; mv is atomic on the same fs (and preserves the exec bit
# — `cat > file` does NOT, see kibctl deploy gotcha).
install -m 755 "$PROXY_PKG_DIR/dist/$PROXY_BIN_NAME" "$INSTALLED/bin/.claude-max-proxy.new"
install -m 755 "$PROXY_PKG_DIR/dist/$WATCHER_BIN_NAME" "$INSTALLED/bin/.claude-max-quota-watcher.new"
mv "$INSTALLED/bin/.claude-max-proxy.new" "$INSTALLED/bin/claude-max-proxy"
mv "$INSTALLED/bin/.claude-max-quota-watcher.new" "$INSTALLED/bin/claude-max-quota-watcher"
log "binaries -> $INSTALLED/bin/ ($(du -h "$INSTALLED/bin/claude-max-proxy" | cut -f1) + $(du -h "$INSTALLED/bin/claude-max-quota-watcher" | cut -f1))"

# 3d. Failure-alert hook (OnFailure= target). Fires when a unit exhausts its
#     restart budget and lands in 'failed' — the exact 2026-06-10 silent-crash-loop
#     scenario (129 restarts, zero alerts).
cat > "$INSTALLED/bin/.proxy-failure-alert.sh.new" <<'ALERT'
#!/bin/bash
# Invoked by systemd OnFailure= with the failed unit name as $1.
UNIT="${1:-claude-max-proxy.service}"
MSG="$UNIT FAILED (restart budget exhausted) — proxy down for all Claude sessions. journalctl --user -u $UNIT"
logger -p user.crit -t claude-max-alert "$MSG"
# Desktop notification (user systemd units have XDG_RUNTIME_DIR; point at the session bus)
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/bus}"
notify-send -u critical "claude-max-proxy DOWN" "$MSG" 2>/dev/null || true
# kibctl notify (no-op until alert_email is configured on this machine)
/opt/kiberos/kibctl notify --subject "claude-max-proxy DOWN on $(hostname)" --body "$MSG" >/dev/null 2>&1 || true
exit 0
ALERT
chmod 755 "$INSTALLED/bin/.proxy-failure-alert.sh.new"
mv "$INSTALLED/bin/.proxy-failure-alert.sh.new" "$INSTALLED/bin/proxy-failure-alert.sh"

# 4. Write deploy manifest (sha256 of every live src file + the binaries).
#    Startup compares src hashes against this to detect post-deploy hand-edits.
COMMIT=$(git -C "$SRC_REPO" rev-parse --short HEAD 2>/dev/null || echo unknown)
{
  echo "{"
  echo "  \"deployedAt\": \"$(date -u +%Y-%m-%dT%H:%M:%SZ)\","
  echo "  \"sourceCommit\": \"$COMMIT\","
  echo "  \"runtime\": \"binary\","
  echo "  \"binaries\": {"
  echo "    \"bin/claude-max-proxy\": \"$(sha256sum "$INSTALLED/bin/claude-max-proxy" | cut -d' ' -f1)\","
  echo "    \"bin/claude-max-quota-watcher\": \"$(sha256sum "$INSTALLED/bin/claude-max-quota-watcher" | cut -d' ' -f1)\""
  echo "  },"
  echo "  \"files\": {"
  first=1
  while IFS= read -r f; do
    rel=${f#"$INSTALLED/"}
    h=$(sha256sum "$f" | cut -d' ' -f1)
    [ $first = 1 ] && first=0 || echo ","
    printf '    "%s": "%s"' "$rel" "$h"
  done < <(find "$INSTALLED/src" -name '*.ts' ! -name '*bak*' ! -name '*.broken' | sort)
  echo ""
  echo "  }"
  echo "}"
} > "$MANIFEST"
log "manifest -> $MANIFEST ($(find "$INSTALLED/src" -name '*.ts' ! -name '*bak*' | wc -l) files, commit $COMMIT)"

# 4a. OpenDesign model keys for the door — DERIVED from the vault, never a second copy
#     someone edits. The door forwards to amr-link itself, so it needs the two model keys
#     in its own environment; litellm/.env is the other process's file and loading it whole
#     would drag the mediator's master key and DB password into the proxy.
#     Absent vault files (e.g. another machine) are fine: the unit reads the file optionally.
OD_ENV=$HOME/.claude-local/open-design-keys.env
# 🔴 ЦИКЛ, А НЕ ПЕРЕЧЕНЬ СТРОК (09.11.2026). Пока аккаунтов было четыре, здесь стояли
# четыре явных `printf`, и каждый новый ключ требовал правки скрипта — ровно та работа,
# которую деплой должен делать сам. Теперь имя переменной выводится из номера файла:
# open-design.key → OPEN_DESIGN_API_KEY, open-design-N.key → OPEN_DESIGN_API_KEY_N.
# Файла нет — строки нет; появился — поедет следующим деплоем без правки кода.
if [ -f "$HOME/.secrets/open-design.key" ]; then
  ( umask 077
    {
      printf 'OPEN_DESIGN_API_KEY=%s\n' "$(tr -d '\n' < "$HOME/.secrets/open-design.key")"
      for n in 2 3 4 5 6 7 8 9; do
        f="$HOME/.secrets/open-design-$n.key"
        if [ -f "$f" ]; then
          printf 'OPEN_DESIGN_API_KEY_%s=%s\n' "$n" "$(tr -d '\n' < "$f")"
        fi
      done
    } > "$OD_ENV.tmp"
    mv "$OD_ENV.tmp" "$OD_ENV" )
  chmod 600 "$OD_ENV"
  log "open-design keys -> $OD_ENV ($(grep -c '^OPEN_DESIGN_API_KEY' "$OD_ENV") keys from vault)"
else
  log "open-design keys: vault files absent — door will answer 503 for OD until provided"
fi

# 4a-bis. СТАБИЛЬНАЯ ДВЕРЬ ПРОВЕРКИ ДЕНЕГ (07.11.2026). Писатель не должен знать, где лежит
# исходник внутри установки: путь к src — внутренняя деталь и меняется выпуском. Один адрес,
# который переживает деплой: bin/quota-unified-check <spend-файл> (exit 0 всё принято / 2 отказ).
cat > "$INSTALLED/bin/quota-unified-check" <<CHECKSH
#!/bin/sh
exec "$BUN" "$INSTALLED/src/quota-unified.ts" --check "\$@"
CHECKSH
chmod +x "$INSTALLED/bin/quota-unified-check"

# 4b. systemd units — regenerated every deploy so unit drift is impossible.
#     ExecStart = the compiled binary; OnFailure = alert hook.
cat > "$UNIT_DIR/claude-max-proxy.service" <<UNIT
[Unit]
Description=claude-max-proxy — cache keepalive proxy for Claude Code CLI
After=network-online.target
Wants=network-online.target
OnFailure=claude-max-proxy-alert@%n.service

[Service]
Type=simple
ExecStart=$INSTALLED/bin/claude-max-proxy
# Restart=always, not on-failure (2026-09-23): on 20.09 the proxy went silent at 07:34 UTC
# and stayed DOWN for 4h14m — every agent on the machine got "Connection refused". Its log
# ends mid-stream with no shutdown line, and on-failure does NOT restart a clean exit (code
# 0). An explicit \`systemctl stop\` still stops it; only an unasked-for exit is restarted.
Restart=always
RestartSec=2
# Why it died must outlive the systemd journal, which on this machine keeps only hours
# (the 20.09 cause was already unrecoverable three days later). systemd hands the verdict
# to ExecStopPost; we append it to OUR log, where the reader of the outage will look.
ExecStopPost=/bin/sh -c 'echo "\$(date -u +%%H:%%M:%%S) INFO  PROXY_EXITED           result=\$SERVICE_RESULT code=\$EXIT_CODE status=\$EXIT_STATUS" >> $HOME/.claude/claude-max-proxy.log'
# stdout/stderr -> journal, NOT the log file: the in-process rotator (logger.ts) renames and gzips that file,
# and an append: stream from systemd keeps the OLD inode open forever (06.12.2026: 500 MB deleted-but-held,
# 4 fds). One owner per file: the proxy writes claude-max-proxy.log itself; ExecStopPost appends by path.
StandardOutput=journal
StandardError=journal
Environment=LOG_LEVEL=info
Environment=LOG_FORMAT=both
# Dump retention = 24h (proxy body-capture + SDK body-dumps).
Environment=CLAUDE_MAX_PROXY_CAPTURE_TTL_HOURS=24
Environment=CLAUDE_BODY_DUMP_RETENTION_MS=86400000
# OpenDesign model keys (derived from ~/.secrets by step 4a; optional file).
EnvironmentFile=-$HOME/.claude-local/open-design-keys.env
# Очередь за место на аккаунте Open Design ждёт 90 с, а не 30 (слово фаундера 12.12.2026, TG 107344/107352: «могут ждать дольше без отказа»).
# Потолок сверху — stream_timeout 120 с посредника LiteLLM на маршруте deepseek-v4.1-flash-eco-od: выше 120 ждать бессмысленно, отказ даст он.
Environment=OD_QUEUE_MAX_WAIT_MS=90000
# Сравнение на настоящем трафике (слово фаундера 14.12.2026, TG 108035/108040): половина НОВЫХ сессий Codex отдаёт поставщику общий
# session_id по МОДЕЛИ (без роли, TG 108052) (кэш ChatGPT привязан к этому заголовку), половина как раньше. Доля решается хэшем номера сессии.
# 14.12 08:05: снижено с 50 до 10 по слову фаундера (TG 108056: осторожно, чтобы не было много записей туда-сюда); поднимать после опыта «общее начало + короткие хвосты». Откат: 0 здесь и перезапуск. Разбор через сутки: поле cacheArm в журнале расхода ~/.claude-local/codex-usage/.
Environment=CODEX_SHARED_SESSION_PERCENT=10
# Вёдра общего имени (слово фаундера 14.12 «добавляй»; договорено с владельцем dsh): имя = shared:<модель>:<хэш всего tools>:<ведро>.
# Предел поставщика ~15 запросов в минуту на имя (документация обычного API; для подписки не проверен). Замер нагрузки с 13.12 вечера:
# Sol 24 запроса в плохую минуту (пик 37), Astra 11 (пик 17) — для ≤10–12 на ведро нужно Sol 3, Astra 2. Настройка одна на обе модели.
# Ведро решается при рождении сессии и не меняется. 1 = одно ведро (как до вёдер).
Environment=CODEX_SHARED_BUCKETS=3
# 🔴 Registry path is EXPLICIT: the compiled binary resolves import.meta.dir to bin/, so a
# relative ../../config lands outside the install (measured 06.11: door answered 503
# "provider registry is not readable" while the file was present and parsed).
# Без обратных кавычек НАРОЧНО: heredoc ниже не в кавычках, поэтому текст в них
# выполнялся бы как подстановка команды (ошибки "command not found" в выводе деплоя
# 08.11 и 11.11 — именно отсюда; юнит при этом собирался правильно).
Environment=PROVIDER_REGISTRY_PATH=$INSTALLED/config/providers.yaml
# Сетевой слепок жизни сессий флота DeepSeek Harness (токен только на чтение — файл ~/.dsh/keys/control-token-read).
# Нет адреса — источник выключен, работает локальный fleet-sessions.json (26.11.2026).
Environment=DSH_FLEET_STATUS_URL=http://100.64.0.8:3107/status
Environment=WARM_DECISION_PRESENCE_URL=http://127.0.0.1:3747/api/presence?fields=memberId,sessionId,warm
Environment=WARM_DECISION_SECRET_FILE=%h/.synqtask-launch-reporter.env
# Жива ли сессия — по реестру присутствия SynqTask (01.12.2026, слово фаундера TG 98347/98349): «мертва»
# приходит только от сборщика по положительному свидетельству; «не знаю» и нет строки — греем как раньше.
# Нет адреса — источник выключен. Учётка та же, что у «греть ли» (читает присутствие, запись ей не нужна).
Environment=SESSION_LIVENESS_URL=http://127.0.0.1:3747/api/presence/sessions
Environment=PROXY_LINES_URL=http://127.0.0.1:3747/api/presence/proxy-lines

[Install]
WantedBy=default.target
UNIT

cat > "$UNIT_DIR/claude-max-quota-watcher.service" <<UNIT
[Unit]
Description=claude-max-quota-watcher — Stage 2 (PROCESSOR) of the quota pipeline
Documentation=file://$INSTALLED/src/quota-watcher.ts
# Stats stream is produced by the proxy's emitter; start after it when present.
After=network-online.target claude-max-proxy.service
Wants=network-online.target
OnFailure=claude-max-proxy-alert@%n.service

[Service]
Type=simple
ExecStart=$INSTALLED/bin/claude-max-quota-watcher
Restart=on-failure
RestartSec=2
StandardOutput=append:$HOME/.claude/claude-max-quota-watcher.log
StandardError=append:$HOME/.claude/claude-max-quota-watcher.log
Environment=CLAUDE_CREDENTIALS_PATH=$HOME/.claude/.credentials.json

[Install]
WantedBy=default.target
UNIT

cat > "$UNIT_DIR/claude-max-proxy-alert@.service" <<UNIT
[Unit]
Description=Alert hook — fires when %i exhausts its restart budget

[Service]
Type=oneshot
ExecStart=$INSTALLED/bin/proxy-failure-alert.sh %i
UNIT

# Alibaba Token Plan quota collector (2026-10-02) — writes ~/.claude-local/quota-status-alibaba.json
# for lat-context (footer of OpenCode agents on Alibaba models). A 200-line oneshot runs from the
# synced src under bun on purpose: a third compiled binary would cost ~90 MB in every one of the
# 10 kept deploy backups, and a failed run here costs one missed sample, not a dead service.
cat > "$UNIT_DIR/claude-max-alibaba-quota.service" <<UNIT
[Unit]
Description=claude-max-alibaba-quota — Alibaba Token Plan remaining quota -> quota-status-alibaba.json
Documentation=file://$INSTALLED/src/alibaba-quota.ts
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$BUN $INSTALLED/src/alibaba-quota.ts
StandardOutput=append:$HOME/.claude/claude-max-alibaba-quota.log
StandardError=append:$HOME/.claude/claude-max-alibaba-quota.log
UNIT

cat > "$UNIT_DIR/claude-max-alibaba-quota.timer" <<UNIT
[Unit]
Description=Refresh Alibaba Token Plan quota every 5 minutes

[Timer]
OnBootSec=1min
OnUnitActiveSec=5min
Unit=claude-max-alibaba-quota.service

[Install]
WantedBy=timers.target
UNIT

# OpenDesign Go quota collector (2026-11-05) — writes ~/.claude-local/quota-status-open-design.json.
# Second provider behind the same footer as OpenCode Go. Quota is read from the CONTROL plane with a
# Control Key (vela_ctrl_…), never from the inference key: amr-api refuses sk-amr-… by design
# (nexu-io/open-design#8674). Credentials live in ~/.secrets/open-design-control.json, obtained by
# scripts/provider/open-design-login.mjs — no desktop app and no Linux build required.
cat > "$UNIT_DIR/claude-max-open-design-quota.service" <<UNIT
[Unit]
Description=claude-max-open-design-quota — OpenDesign Go remaining quota -> quota-status-open-design.json
Documentation=file://$INSTALLED/src/open-design-quota.ts
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$BUN $INSTALLED/src/open-design-quota.ts
StandardOutput=append:$HOME/.claude/claude-max-open-design-quota.log
StandardError=append:$HOME/.claude/claude-max-open-design-quota.log
UNIT

# Z.ai GLM Coding Plan (12.12.2026, слово фаундера TG 106330): расход пятичасового и недельного окна в общую картину
# квоты. Только чтение (GET api.z.ai/api/monitor/usage/quota/limit), ключ ZAI_API_KEY берётся из окружения или из
# kiberos-app/litellm/.env, в юнит секрет не кладётся. Сбросы недели, о которых говорит фаундер, API не отдаёт.
cat > "$UNIT_DIR/claude-max-zai-quota.service" <<UNIT
[Unit]
Description=claude-max-zai-quota — Z.ai GLM Coding Plan remaining quota -> quota-status-zai.json
Documentation=file://$INSTALLED/src/zai-quota.ts
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$BUN $INSTALLED/src/zai-quota.ts
StandardOutput=append:$HOME/.claude/claude-max-zai-quota.log
StandardError=append:$HOME/.claude/claude-max-zai-quota.log
UNIT

cat > "$UNIT_DIR/claude-max-zai-quota.timer" <<UNIT
[Unit]
Description=Refresh Z.ai GLM Coding Plan quota every 5 minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
Unit=claude-max-zai-quota.service

[Install]
WantedBy=timers.target
UNIT

# Одноразовый переключатель «после ручного сброса Fable» (слово фаундера 27.11.2026): следит за
# недельным счётчиком Fable на названной организации; при резком падении (кнопка сброса в панели)
# один раз переписывает orgModels в placement.json и сам снимает взвод. Нет ~/.claude-local/fable-switch.json
# или armed=false — ничего не делает. Опрос редкий: ручка квоты Anthropic делит лимит частоты на машину.
cat > "$UNIT_DIR/claude-max-fable-switch.service" <<UNIT
[Unit]
Description=claude-max-fable-switch — after a manual Fable reset, swap the org model rules once
Documentation=file://$INSTALLED/src/fable-switch-watch.ts
After=claude-max-proxy.service

[Service]
Type=oneshot
ExecStart=$BUN $INSTALLED/src/fable-switch-watch.ts
StandardOutput=append:$HOME/.claude/claude-max-fable-switch.log
StandardError=append:$HOME/.claude/claude-max-fable-switch.log
UNIT

cat > "$UNIT_DIR/claude-max-fable-switch.timer" <<UNIT
[Unit]
Description=Check the Fable weekly counter every 10 minutes (one-shot switch)

[Timer]
OnBootSec=3min
OnUnitActiveSec=10min
Unit=claude-max-fable-switch.service

[Install]
WantedBy=timers.target
UNIT

cat > "$UNIT_DIR/claude-max-open-design-quota.timer" <<UNIT
[Unit]
Description=Refresh OpenDesign Go quota every 5 minutes

[Timer]
OnBootSec=1min
OnUnitActiveSec=5min
Unit=claude-max-open-design-quota.service

[Install]
WantedBy=timers.target
UNIT

# 🔴 ДОНЕСЕНИЕ ДОСТУПНОСТИ В КАТАЛОГ ЗАПУСКА (26.10.2026; в скрипт выката перенесено 02.12.2026 —
# до этого юнит лежал только в домашней папке systemd, и правка переключателя была бы рукой по
# рабочей машине). Описывает МАШИНУ, ЧЕЙ :4000 dial'ят агенты (эта). Дверь — домашний SynqTask :3747.
# 🔴 CATALOG_AVAILABILITY_FLEET_READ=true включён 02.12.2026: владелец каталога (vibe-yjs-todo-sync-owner)
# сообщил, что сервер с кодом «снятие моделей только по явному ответу» выкачен (сборка 96ca3136),
# и без `fleetRead:'live'` снятие ушедших моделей у отчётчика стоит. Шлётся только при живом непустом
# ответе фронта. Откат — убрать строку и пересоздать юнит скриптом выката.
cat > "$UNIT_DIR/catalog-availability.service" <<UNIT
[Unit]
Description=catalog-availability — донесение в каталог: что эта машина объявляет запускаемым
After=network-online.target claude-max-proxy.service
Wants=claude-max-proxy.service

[Service]
Type=oneshot
Environment=CATALOG_AVAILABILITY_ENABLED=true
Environment=CATALOG_AVAILABILITY_URL=http://127.0.0.1:3747/api/launch/availability
Environment=CATALOG_AVAILABILITY_SECRET_FILE=%h/.synqtask-launch-reporter.env
Environment=CATALOG_AVAILABILITY_MACHINE=pop-os
Environment=CATALOG_AVAILABILITY_MODELS_URL=http://127.0.0.1:4000/v1/models
Environment=CATALOG_AVAILABILITY_MODELS_KEY_FILE=%h/.local/share/claude-max-proxy/secrets/catalog-sync-read.local.key
Environment=CATALOG_AVAILABILITY_HARNESS=opencode
Environment=CATALOG_AVAILABILITY_MODEL_PREFIX=deepseek-v4.1-flash-go,muse-spark,deepseek-v4.1-flash-od,deepseek-v4.1-flash-eco-od,glm-5.4,glm-5.3,gpt-6.3-astra,gpt-6.2-sol,gpt-6.1-terra,gpt-6-luna,lat-fast,lat-standard,lat-ultra,lat-guru,lat-fast-luna,lat-fast-haiku,lat-standard-sonnet
Environment=CATALOG_AVAILABILITY_MODEL_NAMESPACE=kiberos-go/
Environment=CATALOG_AVAILABILITY_FLEET_READ=true
Environment=LITELLM_MASTER_KEY_FILE=%h/projects/vibe/kiberos-app/litellm/.env
# Ключ чтения сначала догоняет список посредника (только добавляет), потом уходит отчёт. Сбой догонялки
# отчёт не блокирует: приставка «-» — его провал не отменяет донесение.
ExecStartPre=-$HOME/.bun/bin/bun $INSTALLED/src/catalog-read-key-sync.ts
ExecStart=$HOME/.bun/bin/bun $INSTALLED/src/catalog-availability-cli.ts
StandardOutput=append:$HOME/.claude/catalog-availability.log
StandardError=append:$HOME/.claude/catalog-availability.log
UNIT

cat > "$UNIT_DIR/catalog-availability.timer" <<UNIT
[Unit]
Description=Донесение доступности в каталог каждые 5 минут

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
Unit=catalog-availability.service

[Install]
WantedBy=timers.target
UNIT

# Ship the Go STATE to muid (2026-11-05, founder's word): tokens + registry stay authored on
# THIS machine (go-refresher.timer) and are pushed to the server copy of the door. One writer,
# one reader-copy; the server door has GO_TOKEN_REFRESH_ENABLED=false.
cat > "$UNIT_DIR/claude-max-go-state-ship-muid.service" <<UNIT
[Unit]
Description=claude-max-go-state-ship-muid — Go tokens + registry to the server door copy
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$SRC_REPO/packages/claude-max-proxy/scripts/provider/ship-go-state-muid.sh
StandardOutput=append:$HOME/.claude/claude-max-go-state-ship-muid.log
StandardError=append:$HOME/.claude/claude-max-go-state-ship-muid.log
UNIT

cat > "$UNIT_DIR/claude-max-go-state-ship-muid.timer" <<UNIT
[Unit]
Description=Ship Go tokens and registry to muid every 5 minutes

[Timer]
OnBootSec=4min
OnUnitActiveSec=5min
Unit=claude-max-go-state-ship-muid.service

[Install]
WantedBy=timers.target
UNIT

# Ship the Go quota report to muid (2026-11-05) — the server copy of the door picks
# an organization by headroom ONLY when this file sits next to the token store.
# Without it the choice silently degrades to the registry's `active:`.
cat > "$UNIT_DIR/claude-max-quota-ship-muid.service" <<UNIT
[Unit]
Description=claude-max-quota-ship-muid — Go quota report to the server door copy
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$SRC_REPO/packages/claude-max-proxy/scripts/provider/ship-quota-muid.sh
StandardOutput=append:$HOME/.claude/claude-max-quota-ship-muid.log
StandardError=append:$HOME/.claude/claude-max-quota-ship-muid.log
UNIT

cat > "$UNIT_DIR/claude-max-quota-ship-muid.timer" <<UNIT
[Unit]
Description=Ship Go quota report to muid every 5 minutes

[Timer]
OnBootSec=3min
OnUnitActiveSec=5min
Unit=claude-max-quota-ship-muid.service

[Install]
WantedBy=timers.target
UNIT

# Placement samples (2026-11-05) — ряд (время, организация, окна) для ТЕКУЩЕЙ скорости.
# Без ряда анализатор размещения видит только среднюю с начала окна и сглаживает разгон.
cat > "$UNIT_DIR/claude-max-placement-sample.service" <<UNIT
[Unit]
Description=claude-max-placement-sample — quota samples for placement dynamics
Documentation=file://$SRC_REPO/packages/claude-max-proxy/scripts/placement-sample.ts
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$BUN $SRC_REPO/packages/claude-max-proxy/scripts/placement-sample.ts --provider opencode-go
ExecStart=$BUN $SRC_REPO/packages/claude-max-proxy/scripts/placement-sample.ts --provider open-design
ExecStart=$BUN $SRC_REPO/packages/claude-max-proxy/scripts/placement-sample.ts --provider zai
StandardOutput=append:$HOME/.claude/claude-max-placement-sample.log
StandardError=append:$HOME/.claude/claude-max-placement-sample.log
UNIT

cat > "$UNIT_DIR/claude-max-placement-sample.timer" <<UNIT
[Unit]
Description=Sample quota for placement dynamics every 5 minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
Unit=claude-max-placement-sample.service

[Install]
WantedBy=timers.target
UNIT

# Unified quota (2026-11-05) — folds every provider file into ONE schema at
# ~/.claude-local/quota-status.json (and the proxy serves the same shape at GET /quota).
# Consumers stop adapting per provider: one contract, absent numbers stay null, every
# number carries measuredAt + source, a broken provider shows up as 'unreadable'.
cat > "$UNIT_DIR/claude-max-quota-unified.service" <<UNIT
[Unit]
Description=claude-max-quota-unified — all providers -> one quota-status.json
Documentation=file://$INSTALLED/src/quota-unified.ts
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$BUN $INSTALLED/src/quota-unified.ts
StandardOutput=append:$HOME/.claude/claude-max-quota-unified.log
StandardError=append:$HOME/.claude/claude-max-quota-unified.log
UNIT

cat > "$UNIT_DIR/claude-max-quota-unified.timer" <<UNIT
[Unit]
Description=Refresh unified quota every 5 minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
Unit=claude-max-quota-unified.service

[Install]
WantedBy=timers.target
UNIT

systemctl --user daemon-reload
systemctl --user enable --now claude-max-alibaba-quota.timer >/dev/null 2>&1 || log "WARN: could not enable claude-max-alibaba-quota.timer"
systemctl --user enable --now claude-max-open-design-quota.timer >/dev/null 2>&1 || log "WARN: could not enable claude-max-open-design-quota.timer"
systemctl --user enable --now claude-max-zai-quota.timer >/dev/null 2>&1 || log "WARN: could not enable claude-max-zai-quota.timer"
systemctl --user enable --now catalog-availability.timer >/dev/null 2>&1 || log "WARN: could not enable catalog-availability.timer"
systemctl --user enable --now claude-max-fable-switch.timer >/dev/null 2>&1 || log "WARN: could not enable claude-max-fable-switch.timer"
systemctl --user enable --now claude-max-quota-unified.timer >/dev/null 2>&1 || log "WARN: could not enable claude-max-quota-unified.timer"
systemctl --user enable --now claude-max-placement-sample.timer >/dev/null 2>&1 || log "WARN: could not enable claude-max-placement-sample.timer"
systemctl --user enable --now claude-max-quota-ship-muid.timer >/dev/null 2>&1 || log "WARN: could not enable claude-max-quota-ship-muid.timer"
systemctl --user enable --now claude-max-go-state-ship-muid.timer >/dev/null 2>&1 || log "WARN: could not enable claude-max-go-state-ship-muid.timer"
log "systemd units regenerated (binary ExecStart + OnFailure alert + alibaba/open-design quota timers)"

# 4c. Hourly dump/backup rotation backstop — installed from source, never hand-edited
#     (it lived only in ~/.local/bin until 2026-09-25, invisible to review).
install -m 0755 "$PROXY_PKG_DIR/scripts/prune-claude-body-dumps.sh" "$HOME/.local/bin/prune-claude-body-dumps.sh"
log "prune backstop installed -> ~/.local/bin/prune-claude-body-dumps.sh"

# 5a. Guard: port 5050 must belong to the systemd unit. A stray manual
#     instance survives `systemctl restart` and EADDRINUSE-crash-loops
#     the unit until StartLimit (129 crashes on 2026-06-10). Fail loudly instead.
PORT_PID=$(ss -tlnp 2>/dev/null | grep -o ':5050 .*pid=[0-9]*' | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2 || true)
UNIT_PID=$(systemctl --user show claude-max-proxy.service -p MainPID --value 2>/dev/null || echo 0)
if [ -n "${PORT_PID:-}" ] && [ "$PORT_PID" != "$UNIT_PID" ]; then
  log "ABORT: port 5050 held by stray pid $PORT_PID (unit MainPID=$UNIT_PID)."
  log "A non-systemd proxy instance is running. Verify and stop it first: kill $PORT_PID"
  exit 1
fi

# Streaming calls return a Response before the client finishes reading. When requested,
# wait for the running process to finish Codex streams immediately before the restart.
if [[ "${1:-}" == "--wait-codex" && "${UNIT_PID:-0}" != 0 ]]; then
  python3 - "$UNIT_PID" <<'PYWAIT'
import collections, re, subprocess, sys, time
deadline = time.monotonic() + 300
while True:
    rows = subprocess.check_output(['journalctl', '--user', '-u', 'claude-max-proxy.service',
        '_PID=' + sys.argv[1], '--since', '-1 hour', '--no-pager', '-o', 'cat'], text=True)
    opened = collections.Counter()
    for line in rows.splitlines():
        line = re.sub(r'\x1b\[[0-9;]*m', '', line)
        event = re.search(r'\bCODEX_(REQUEST|COMPLETE|ABORTED|ERROR)\s+sessionId=(\S+)', line)
        if event:
            kind, sid = event.groups()
            opened[sid] = max(0, opened[sid] + (1 if kind == 'REQUEST' else -1))
    if not sum(opened.values()):
        print('Codex streams pending in journal: 0')
        break
    if time.monotonic() > deadline:
        sys.exit('Codex requests still pending. Service was not restarted.')
    time.sleep(0.5)
PYWAIT
fi

# 5. Restart both services
systemctl --user restart claude-max-proxy.service
systemctl --user restart claude-max-quota-watcher.service 2>/dev/null || true
log "restarted"

# 6. Verify: health + the running binary reports the SOURCE version (the
#    build-time stamp proves the new binary is actually the one serving).
for i in $(seq 1 20); do curl -s -m2 http://127.0.0.1:5050/health >/dev/null 2>&1 && break; sleep 0.5; done
H=$(curl -s -m3 http://127.0.0.1:5050/health 2>/dev/null || echo '{}')
log "health: $H"
# 🔴 АВТООТКАТ: служба не поднялась здоровой — бинарь и реестр возвращаются из бэкапа сами.
if ! echo "$H" | grep -q '"ok":true'; then
  log "UNHEALTHY — automatic rollback from $BK"
  [ -d "$BK/bin" ] && cp -a "$BK/bin/." "$INSTALLED/bin/"
  [ -d "$BK/config" ] && rsync -a "$BK/config/" "$INSTALLED/config/"
  systemctl --user restart claude-max-proxy.service
  exit 1
fi
SRC_VER=$(grep -o '"version": "[^"]*"' "$PROXY_PKG" | head -1 | cut -d'"' -f4)
LIVE_VER=$(curl -s -m3 http://127.0.0.1:5050/version 2>/dev/null | grep -o '"version":"[^"]*"' | head -1 | cut -d'"' -f4 || true)
log "version: live=$LIVE_VER source=$SRC_VER"
[ "$LIVE_VER" = "$SRC_VER" ] || { log "VERSION MISMATCH — live binary is not the one just built. rollback: cp -a $BK/bin/. $INSTALLED/bin/ && systemctl --user restart claude-max-proxy"; exit 1; }

# 7. Smoke the thinking-block regression against the DEPLOYED artifacts (no upstream
#    traffic, no impact on the running proxy — pure transform probe). Guards against
#    the 2026-05-28 flood ever silently shipping again.
log "smoke: thinking-block survives enrich + ttl-upgrade"
bun "$PROXY_PKG_DIR/scripts/smoke-thinking-block.ts" \
  || { log "SMOKE FAILED — deployed code mutates thinking blocks. rollback: cp -a $BK/bin/. $INSTALLED/bin/ && systemctl --user restart claude-max-proxy"; exit 1; }

log "deploy OK (rollback if needed: cp -a $BK/bin/. $INSTALLED/bin/ && systemctl --user restart claude-max-proxy)"
