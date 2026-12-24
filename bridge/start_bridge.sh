#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PID_FILE="/tmp/neon-reader-bridge.pid"
LOG_FILE="/tmp/neon-reader-bridge.log"
PORT="${NEON_BRIDGE_PORT:-18765}"

cmd="${1:-start}"

is_running() {
  if [[ -f "$PID_FILE" ]]; then
    local pid
    pid="$(cat "$PID_FILE")"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
  fi
  return 1
}

case "$cmd" in
  start)
    if is_running; then
      echo "Neon Reader Bridge is already running (PID $(cat "$PID_FILE"), port $PORT)."
      exit 0
    fi
    setsid python3 "$DIR/server.py" >>"$LOG_FILE" 2>&1 </dev/null &
    echo $! > "$PID_FILE"
    sleep 0.5
    if is_running; then
      echo "Neon Reader Bridge started (PID $(cat "$PID_FILE"), http://127.0.0.1:$PORT)."
      echo "Logs: $LOG_FILE"
    else
      echo "Failed to start bridge. Check logs: $LOG_FILE" >&2
      exit 1
    fi
    ;;
  stop)
    if is_running; then
      pid="$(cat "$PID_FILE")"
      kill "$pid" 2>/dev/null || true
      rm -f "$PID_FILE"
      echo "Neon Reader Bridge stopped (PID $pid)."
    else
      rm -f "$PID_FILE"
      echo "Neon Reader Bridge is not running."
    fi
    ;;
  restart)
    "$0" stop
    "$0" start
    ;;
  status)
    if is_running; then
      echo "Running (PID $(cat "$PID_FILE"))"
      curl -fsS "http://127.0.0.1:$PORT/health" && echo ""
    else
      echo "Stopped"
      exit 1
    fi
    ;;
  foreground)
    exec python3 "$DIR/server.py"
    ;;
  *)
    echo "Usage: $0 {start|stop|restart|status|foreground}" >&2
    exit 2
    ;;
esac
