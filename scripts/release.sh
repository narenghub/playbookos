#!/usr/bin/env bash
# ── THE RELEASE SEQUENCE ─────────────────────────────────────────────────────
#
#   scripts/release.sh <commit-sha> [--compatibility-only] [--deploy]
#   echo $?
#
# Exit: 0 every gate passed · non-zero a gate refused · 2 not executed
#
# Without --deploy it runs every gate and STOPS before deploying, printing the command. The push
# is a separate decision, made after reading the result — CLAUDE.md, and the reason it says so is
# that on 2026-09-30 a suite and a `git push` were one `&&` chain and nine failing tests shipped.
#
# ── WHAT THIS EXISTS TO PREVENT ──────────────────────────────────────────────
#
# Deploying application code whose migration did not run. The gate that stops it at boot
# (src/lib/schema-ready.js) fails CLOSED, which is correct but late: by then the candidate
# container is starting and the operator is reading logs in production. This refuses earlier.
#
# ── THE THREE RULES IT OBEYS ─────────────────────────────────────────────────
#
#   1  A checker's verdict is its exit status. Every step below is run bare, its status read into
#      $rc, and compared. Nothing is piped. Nothing is parsed out of stdout.
#
#   2  `railway up` IS NOT A VERDICT. Read the CLI's own up.rs: COMPLETED is never matched, and
#      DEPLOY_STATUS_UNKNOWN returns Ok(()). It exits 0 for "it worked" and for "I have no idea",
#      which is why step 5 asks /health which commit is LIVE instead of believing the deploy
#      command. The same distinction killed a 20-minute watcher on 2026-12-04 whose real verdict
#      (exit 1) was masked by writing `script; echo $?`.
#
#   3  The migration job's self-report is not accepted as the clearance. Step 3 is a SEPARATE
#      process on a SEPARATE connection asking the database, after step 2 has exited. See the
#      header of scripts/check-release-cleared.js.
#
# ── WHY HEAD MUST EQUAL THE SHA ──────────────────────────────────────────────
#
# `railway run` executes LOCALLY with the service's variables injected, so step 2 migrates
# production using THIS checkout's code. If the working tree were a different commit from the one
# being released, the ledger would record a clearance for a build that was never migrated — the
# precise forgery the ledger exists to make impossible. So the tree is asserted first, and a dirty
# tree is refused outright: uncommitted changes are, by definition, not the immutable commit.

set -uo pipefail

SHA="${1:-}"
COMPAT=""
DEPLOY=""
BASE="${RELEASE_BASE_URL:-https://one.playnexa.ai}"
SERVICE="${RELEASE_SERVICE:-playbookos}"

shift || true
for arg in "$@"; do
  case "$arg" in
    --compatibility-only) COMPAT="--compatibility-only" ;;
    --deploy)             DEPLOY="yes" ;;
    *) echo "release: unknown argument '$arg'" >&2; exit 2 ;;
  esac
done

bar() { printf '─%.0s' $(seq 1 78); echo; }
step() { bar; echo "$1"; bar; }
die() { echo; echo "  REFUSED — $1" >&2; echo "  Nothing was deployed." >&2; exit "${2:-1}"; }

if [ -z "$SHA" ]; then
  echo "release: a commit sha is required" >&2
  echo "" >&2
  echo "  scripts/release.sh <commit-sha> [--compatibility-only] [--deploy]" >&2
  echo "" >&2
  echo "  --compatibility-only  no migration runs; the EXISTING schema is verified against this" >&2
  echo "                        build and recorded. For a release that changes no schema." >&2
  echo "  --deploy              actually deploy once every gate has passed. Without it the" >&2
  echo "                        sequence stops and prints the command." >&2
  exit 2
fi
printf '%s' "$SHA" | grep -qE '^[0-9a-fA-F]{7,40}$' || die "'$SHA' is not a commit sha" 2
SHA=$(printf '%s' "$SHA" | tr 'A-F' 'a-f')

# ── 0. THE TREE IS THE COMMIT ────────────────────────────────────────────────
step "0. release identity"
HEAD=$(git rev-parse HEAD) || die "not a git repository" 2
case "$HEAD" in
  "$SHA"*) : ;;
  *) case "$SHA" in "$HEAD"*) : ;; *) die "HEAD is ${HEAD:0:12}, you asked to release ${SHA:0:12}. Check out the commit you intend to release." ;; esac ;;
esac
if [ -n "$(git status --porcelain)" ]; then
  git status --short
  die "the working tree is dirty. A release is an immutable commit; uncommitted changes are not in it."
fi
echo "  ok    HEAD is ${HEAD:0:12}, tree is clean"
SHA="$HEAD"   # always record the full sha, never the abbreviation

# ── 1. PREFLIGHT ─────────────────────────────────────────────────────────────
step "1. preflight"
scripts/preflight.sh
rc=$?
[ "$rc" -eq 0 ] || die "preflight exited $rc (3 means a step did not execute, which is not a pass)"
echo "  ok    preflight exited 0"

# ── 2. THE MIGRATION JOB ─────────────────────────────────────────────────────
#
# Run through `railway run` so the production credential is injected from Railway's secret store
# and never appears on a command line, in shell history, or in this file.
step "2. release migration${COMPAT:+ (compatibility only)}"
RELEASE_COMMIT_SHA="$SHA" railway run --service "$SERVICE" -- \
  env RELEASE_COMMIT_SHA="$SHA" node scripts/release-migrate.js --apply $COMPAT
rc=$?
[ "$rc" -eq 0 ] || die "the migration job exited $rc. Nothing was recorded, so this commit is not cleared."
echo "  ok    the migration job exited 0"

# ── 3. INDEPENDENT CLEARANCE ─────────────────────────────────────────────────
#
# A separate process, a separate connection, reading as the application role. Step 2 saying so is
# not what clears this release; this is.
step "3. independent ledger verification"
railway run --service "$SERVICE" -- node scripts/check-release-cleared.js "$SHA"
rc=$?
[ "$rc" -eq 0 ] || die "the ledger does NOT clear ${SHA:0:12} (exit $rc). Deployment refused."
echo "  ok    the database confirms ${SHA:0:12} is cleared"

# ── 4. DEPLOY — A SEPARATE DECISION ──────────────────────────────────────────
if [ -z "$DEPLOY" ]; then
  bar
  echo "  Every gate passed. ${SHA:0:12} is cleared to deploy."
  echo
  echo "  Deploy is deliberately NOT automatic. When you are ready:"
  echo
  echo "      git push                       # or: railway redeploy --service $SERVICE"
  echo "      scripts/wait-for-deploy.sh $SHA $BASE ; echo \$?"
  echo "      scripts/smoke-deployed.sh $SHA ; echo \$?"
  bar
  exit 0
fi

step "4. deploy"
railway redeploy --service "$SERVICE" --yes
rc=$?
# Deliberately NOT a gate. This command exits 0 on DEPLOY_STATUS_UNKNOWN, so a non-zero is worth
# reporting but a zero proves nothing. The verdict is step 5.
[ "$rc" -eq 0 ] || echo "  note  the deploy command exited $rc — step 5 is what decides"

# ── 5. WHAT IS ACTUALLY LIVE ─────────────────────────────────────────────────
step "5. the deployed commit"
scripts/wait-for-deploy.sh "$SHA" "$BASE"
rc=$?
[ "$rc" -eq 0 ] || die "${SHA:0:12} did not become the live commit (exit $rc). The previous deployment is still serving."
echo "  ok    ${SHA:0:12} is live"

# ── 6. IS THE APPLICATION ALIVE, NOT JUST THE SERVER ─────────────────────────
step "6. deployed smoke"
scripts/smoke-deployed.sh "$SHA"
rc=$?
[ "$rc" -eq 0 ] || die "the deployed smoke test exited $rc"
echo "  ok    the application is alive"

bar
echo "  RELEASED ${SHA:0:12}"
bar
