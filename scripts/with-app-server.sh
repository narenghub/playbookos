#!/usr/bin/env bash
# ── RUN A CHECK AGAINST A REAL LISTENING SERVER ─────────────────────────
#
#   scripts/with-app-server.sh node scripts/federal-lifecycle-demo.js ; echo $?
#   scripts/with-app-server.sh node scripts/check-auth-boundary-db.js ; echo $?
#
# Exit: the WRAPPED COMMAND'S status, unchanged · 1 the server never came up · 3 not executed
#
# Two checks drive the REAL HTTP routes and neither starts a server. That is why both sat in no
# automation: they passed whenever somebody booted a server by hand first, which is not a gate. This
# boots one, runs the command against it, and tears it down on every path.
#
# ── WHY A WRAPPER AND NOT A CHANGE TO THE CHECKS ────────────────────────
#
# Their value is that they talk to the same routes a browser does, over HTTP, with a real token.
# Teaching each to spawn its own server would put the thing under test and the thing running the
# test in one process, where an in-process shortcut is one careless require away — and would do it
# twice, in two places that would then drift.
#
# ── THE RULES IT OBEYS ──────────────────────────────────────────────────────
#
#   1  The WRAPPED COMMAND'S exit status IS the verdict. Captured bare into $rc, never piped, never
#      parsed out of stdout, and returned unchanged — this wrapper has no opinion of its own.
#   2  Teardown happens on every path, including failure and interrupt, via trap — a leaked server
#      holding port 3000 would make the NEXT run fail for a reason that has nothing to do with it.
#   3  A missing DATABASE_URL is NOT EXECUTED (3), not a pass. The wrapped checks say so themselves;
#      this checks first so the reason is one line rather than a stack.

set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [[ $# -eq 0 ]]; then
  echo "NOT EXECUTED  usage: scripts/with-app-server.sh <command...>"
  exit 3
fi

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "NOT EXECUTED  DATABASE_URL is not set, so there is no database to run the check against."
  exit 3
fi

# A port of its own. 3000 is the checks' default and the likeliest thing to already be in use on a
# developer's machine; colliding would read as a failure of the check rather than of the port.
PORT="${WITH_APP_SERVER_PORT:-3399}"
LOG="$(mktemp -t lifecycle-server-XXXXXX.log)"
SRV_PID=""

cleanup() {
  if [[ -n "$SRV_PID" ]] && kill -0 "$SRV_PID" 2>/dev/null; then
    kill "$SRV_PID" 2>/dev/null || true
    # Give it a moment to release the port, then insist.
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "$SRV_PID" 2>/dev/null || break
      sleep 0.3
    done
    kill -9 "$SRV_PID" 2>/dev/null || true
  fi
  rm -f "$LOG"
}
trap cleanup EXIT INT TERM

# JWT_SECRET: the checks mint their own tokens, so the server must agree on the secret — and it is
# EXPORTED below so the wrapped command sees the same value. An ADMIN_PASSWORD is required by the
# seeding path; it is generated per run and never printed.
export JWT_SECRET="${JWT_SECRET:-with-app-server-gate}"
JWT_SECRET="$JWT_SECRET" \
ADMIN_EMAIL="${ADMIN_EMAIL:-lifecycle-actor@abiozen.test}" \
ADMIN_PASSWORD="$(head -c 24 /dev/urandom | base64)" \
PORT="$PORT" \
node server.js >"$LOG" 2>&1 &
SRV_PID=$!

# Wait for the server to ANSWER, not merely to have been started. A sleep is a guess; /health is the
# fact. If the process dies first, say so with its own log rather than timing out silently.
ready=0
for _ in $(seq 1 60); do
  if ! kill -0 "$SRV_PID" 2>/dev/null; then
    echo "FAIL  the server exited before it answered /health. Its output:"
    sed 's/^/      /' "$LOG" | tail -20
    exit 1
  fi
  if curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then ready=1; break; fi
  sleep 0.5
done

if [[ "$ready" -ne 1 ]]; then
  echo "FAIL  the server never answered /health on port ${PORT} within 30s. Its output:"
  sed 's/^/      /' "$LOG" | tail -20
  exit 1
fi

# The verdict. Bare, unpiped, status captured, returned unchanged.
APP_PORT="$PORT" "$@"
rc=$?

if [[ "$rc" -ne 0 ]]; then
  echo
  echo "      (server log, in case the failure was the server rather than the check)"
  sed 's/^/      /' "$LOG" | tail -12
fi

exit "$rc"
