#!/usr/bin/env bash
# ASCII-only. Start portable Linux SubToAPI.
set -eu
cd "$(dirname "$0")"
ROOT="$(pwd)"
BIN="$ROOT/sub-to-api"

if [[ ! -f "$BIN" ]]; then
  echo "sub-to-api not found" >&2
  exit 1
fi
chmod 755 "$BIN" 2>/dev/null || true
if [[ ! -x "$BIN" ]]; then
  echo "sub-to-api is not executable" >&2
  exit 1
fi

PORT=8787
STATE="$ROOT/settings/state.json"
if [[ -f "$STATE" ]] && command -v python3 >/dev/null 2>&1; then
  PORT="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("settings",{}).get("port",8787))' "$STATE" 2>/dev/null || echo 8787)"
fi

alive() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/" >/dev/null 2>&1
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O /dev/null --timeout=2 "http://127.0.0.1:${PORT}/" >/dev/null 2>&1
  else
    bash -c "echo >/dev/tcp/127.0.0.1/${PORT}" 2>/dev/null
  fi
}

if alive; then
  echo "Already running: http://127.0.0.1:${PORT}"
  exit 0
fi

nohup "$BIN" "$@" >/dev/null 2>&1 &
disown || true
echo "Starting SubToAPI..."
for _ in $(seq 1 20); do
  sleep 1
  if alive; then
    echo "SubToAPI: http://127.0.0.1:${PORT}"
    exit 0
  fi
done
echo "Server did not respond. Run: ./sub-to-api --console" >&2
exit 1
