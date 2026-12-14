#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
units="$HOME/.config/systemd/user"
mkdir -p "$units"
for ext in service timer; do
  install -m 644 "$here/codex-cold-watch.$ext" "$units/codex-cold-watch.$ext"
done
systemctl --user daemon-reload
systemctl --user enable --now codex-cold-watch.timer
systemctl --user start codex-cold-watch.service
systemctl --user list-timers codex-cold-watch.timer --no-pager
