#!/usr/bin/env bash
# ASCII-only. Replaces a portable Linux SubToAPI install and restarts it.
set -eu

FILES=(
  sub-to-api
  updater.sh
  start.sh
  sub-to-api.service
  README.txt
  THIRD_PARTY_NOTICES.md
)

log() {
  if [[ -n "${LOG_PATH:-}" ]]; then
    printf '%s %s\n' "$(date -Iseconds 2>/dev/null || date '+%Y-%m-%dT%H:%M:%S')" "$*" >>"$LOG_PATH" || true
  fi
}

die() {
  log "$*"
  exit 1
}

wait_pid_exit() {
  local pid="$1" ms="$2" waited=0
  while kill -0 "$pid" 2>/dev/null; do
    if (( waited >= ms )); then return 1; fi
    sleep 0.2
    waited=$((waited + 200))
  done
  return 0
}

copy_with_retry() {
  local src="$1" dst="$2" attempt=0
  while (( attempt < 20 )); do
    if cp -f "$src" "$dst"; then
      return 0
    fi
    attempt=$((attempt + 1))
    sleep 0.5
  done
  return 1
}

backup_files() {
  local target="$1" backup="$2"
  rm -rf "$backup"
  mkdir -p "$backup"
  local name
  for name in "${FILES[@]}"; do
    if [[ -f "$target/$name" ]]; then
      printf '1\n' >"$backup/$name.existed"
      copy_with_retry "$target/$name" "$backup/$name" || return 1
    else
      printf '0\n' >"$backup/$name.existed"
    fi
  done
}

copy_release() {
  local source="$1" target="$2"
  mkdir -p "$target"
  local name
  for name in "${FILES[@]}"; do
    if [[ -f "$source/$name" ]]; then
      copy_with_retry "$source/$name" "$target/$name" || return 1
      if [[ "$name" == "sub-to-api" || "$name" == "updater.sh" || "$name" == "start.sh" ]]; then
        chmod 755 "$target/$name" || true
      fi
    fi
  done
}

restore_files() {
  local target="$1" backup="$2"
  local name existed
  for name in "${FILES[@]}"; do
    existed=0
    if [[ -f "$backup/$name.existed" ]]; then
      existed="$(cat "$backup/$name.existed")"
    fi
    if [[ "$existed" == "1" ]]; then
      copy_with_retry "$backup/$name" "$target/$name" || return 1
      if [[ "$name" == "sub-to-api" || "$name" == "updater.sh" || "$name" == "start.sh" ]]; then
        chmod 755 "$target/$name" || true
      fi
    else
      rm -f "$target/$name"
    fi
  done
}

use_systemd() {
  local target="$1"
  [[ -n "${INVOCATION_ID:-}" || -f "$target/.systemd" || "${SUB_TO_API_SYSTEMD:-}" == "1" ]] || return 1
  command -v systemctl >/dev/null 2>&1
}

start_app() {
  local target="$1"
  shift
  if use_systemd "$target"; then
    log "restarting via systemctl"
    systemctl restart sub-to-api.service
    return 0
  fi
  nohup "$target/sub-to-api" "$@" >/dev/null 2>&1 &
  echo $! >"$target/settings/runtime-update.pid" 2>/dev/null || true
  disown || true
}

stop_started_app() {
  local target="$1"
  if use_systemd "$target"; then
    systemctl stop sub-to-api.service 2>/dev/null || true
    return 0
  fi
  if [[ -f "$target/settings/runtime-update.pid" ]]; then
    local child
    child="$(cat "$target/settings/runtime-update.pid" 2>/dev/null || true)"
    if [[ -n "$child" ]]; then
      kill "$child" 2>/dev/null || true
      sleep 1
      kill -9 "$child" 2>/dev/null || true
    fi
    rm -f "$target/settings/runtime-update.pid"
  fi
}

wait_server() {
  local port="$1" ms="$2" waited=0
  while (( waited < ms )); do
    if command -v curl >/dev/null 2>&1; then
      if curl -fsS --max-time 2 "http://127.0.0.1:${port}/" >/dev/null 2>&1; then
        return 0
      fi
    elif command -v wget >/dev/null 2>&1; then
      if wget -q -O /dev/null --timeout=2 "http://127.0.0.1:${port}/" >/dev/null 2>&1; then
        return 0
      fi
    else
      if bash -c "echo >/dev/tcp/127.0.0.1/${port}" 2>/dev/null; then
        return 0
      fi
    fi
    sleep 0.7
    waited=$((waited + 700))
  done
  return 1
}

SERVER_PID=""
SOURCE=""
TARGET=""
PORT=""
SETTINGS=""
APP_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --server-pid) SERVER_PID="${2:-}"; shift 2 ;;
    --source) SOURCE="${2:-}"; shift 2 ;;
    --target) TARGET="${2:-}"; shift 2 ;;
    --port) PORT="${2:-}"; shift 2 ;;
    --settings) SETTINGS="${2:-}"; shift 2 ;;
    --app-arg) APP_ARGS+=("${2:-}"); shift 2 ;;
    *) shift ;;
  esac
done

[[ -n "$SERVER_PID" && -n "$SOURCE" && -n "$TARGET" && -n "$PORT" && -n "$SETTINGS" ]] || {
  echo "missing required arguments" >&2
  exit 1
}

mkdir -p "$SETTINGS"
LOG_PATH="$SETTINGS/update.log"
SOURCE="$(cd "$SOURCE" && pwd)"
mkdir -p "$TARGET"
TARGET="$(cd "$TARGET" && pwd)"
WORK="$(cd "$(dirname "$SOURCE")/.." && pwd)"
BACKUP="$WORK/backup"

log "update start pid=$SERVER_PID source=$SOURCE target=$TARGET"

if ! wait_pid_exit "$SERVER_PID" 30000; then
  log "server $SERVER_PID did not exit, stopping it"
  kill "$SERVER_PID" 2>/dev/null || true
  sleep 1
  kill -9 "$SERVER_PID" 2>/dev/null || true
  if ! wait_pid_exit "$SERVER_PID" 10000; then
    die "server is still running"
  fi
fi

if ! backup_files "$TARGET" "$BACKUP"; then
  log "backup failed; starting previous binary"
  start_app "$TARGET" "${APP_ARGS[@]}" || true
  exit 1
fi

if ! copy_release "$SOURCE" "$TARGET"; then
  log "copy failed; restoring"
  restore_files "$TARGET" "$BACKUP" || true
  start_app "$TARGET" "${APP_ARGS[@]}" || true
  exit 1
fi
log "files replaced"

start_app "$TARGET" "${APP_ARGS[@]}" || true

if wait_server "$PORT" 25000; then
  log "new version is running"
  rm -rf "$BACKUP" || true
  exit 0
fi

log "new version did not answer, rolling back"
stop_started_app "$TARGET"
restore_files "$TARGET" "$BACKUP" || true
start_app "$TARGET" "${APP_ARGS[@]}" || true
log "previous version restored"
exit 1
