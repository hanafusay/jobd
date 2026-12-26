#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="${JOBD_LAUNCHD_OUT:-$HOME/Library/LaunchAgents}"
NODE_BIN="${JOBD_NODE_BIN:-/opt/homebrew/bin/node}"
if [[ ! -x "$NODE_BIN" ]]; then NODE_BIN="$(command -v node)"; fi
STATE_DIR="${JOBD_STATE_DIR:-$HOME/.local/state/jobd}"
CONFIG_DIR="${JOBD_CONFIG_DIR:-$HOME/.config/jobd}"
LABEL_PREFIX="${JOBD_LAUNCHD_LABEL_PREFIX:-local.jobd}"
PATH_VALUE="${JOBD_PATH:-$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin}"

usage() {
  echo "Usage: $0 [--out-dir DIR] [--register]"
}

REGISTER=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --register) REGISTER=true; shift ;;
    --out-dir) OUT_DIR="$2"; shift 2 ;;
    --help|-h) usage; exit 0 ;;
    *) echo "unknown arg: $1"; usage; exit 1 ;;
  esac
done

write_plist() {
  local label="$1" program="$2" keep_alive="$3" interval="$4" stdout="$5" stderr="$6" run_at_load="$7"
  local out="$OUT_DIR/${label}.plist"
  mkdir -p "$(dirname "$stdout")" "$(dirname "$stderr")"
  cat > "$out" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${program}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${PATH_VALUE}</string>
    <key>HOME</key><string>${HOME}</string>
    <key>LANG</key><string>ja_JP.UTF-8</string>
    <key>TZ</key><string>Asia/Tokyo</string>
    <key>JOBD_STATE_DIR</key><string>${STATE_DIR}</string>
    <key>JOBD_CONFIG_DIR</key><string>${CONFIG_DIR}</string>
  </dict>
  <key>StandardOutPath</key><string>${stdout}</string>
  <key>StandardErrorPath</key><string>${stderr}</string>
  <key>KeepAlive</key><${keep_alive}/>
  <key>RunAtLoad</key><${run_at_load}/>
  ${interval}
</dict>
</plist>
EOF
  echo "wrote $out"
}

mkdir -p "$OUT_DIR" "$STATE_DIR/logs/daemon" "$CONFIG_DIR/jobs.d"
JOB_STDOUT="$STATE_DIR/logs/daemon/jobd.log"
JOB_STDERR="$STATE_DIR/logs/daemon/jobd.err"
WD_STDOUT="$STATE_DIR/logs/daemon/watchdog.log"
WD_STDERR="$STATE_DIR/logs/daemon/watchdog.err"

write_plist "${LABEL_PREFIX}" "$REPO_ROOT/bin/jobd.mjs" "true" "" "$JOB_STDOUT" "$JOB_STDERR" "true"
# 監視を読み込み直後に動かすと daemon が heartbeat を書く前に通知するため、最初の間隔を待つ
write_plist "${LABEL_PREFIX}-watchdog" "$REPO_ROOT/bin/jobd-watchdog.mjs" "false" "<key>StartInterval</key><integer>60</integer>" "$WD_STDOUT" "$WD_STDERR" "false"

if [[ "$REGISTER" == true ]]; then
  UID_NUM="$(id -u)"
  launchctl bootout "gui/${UID_NUM}" "$OUT_DIR/${LABEL_PREFIX}.plist" 2>/dev/null || true
  launchctl bootout "gui/${UID_NUM}" "$OUT_DIR/${LABEL_PREFIX}-watchdog.plist" 2>/dev/null || true
  launchctl bootstrap "gui/${UID_NUM}" "$OUT_DIR/${LABEL_PREFIX}.plist"
  launchctl bootstrap "gui/${UID_NUM}" "$OUT_DIR/${LABEL_PREFIX}-watchdog.plist"
  echo "registered launch agents in $OUT_DIR"
else
  echo "generated plists in $OUT_DIR (pass --register to load)"
fi