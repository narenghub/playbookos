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

# ── WHICH ENVIRONMENT IS THIS SEQUENCE ACTING ON? ────────────────────────────
#
# Every `railway` call below named --service and NOT --environment, so the environment came from
# whatever the CLI happened to be linked to. Invisible local state decided which environment got
# migrated and deployed, and the same command did different things on two machines. `railway link`
# is one keystroke away from making this sequence migrate staging and redeploy production.
#
# It is also why STAGING HAD NO ORDERED PATH AT ALL. Staging auto-deploys on push, so on
# 2026-12-08 a push put the new commit into staging before any ledger row existed for it; the boot
# gate refused — correctly, fail-closed, old container still serving — but the deploy was futile
# and knowable as futile in advance. The sequence that prevents exactly that could not be aimed at
# staging, because it could not name an environment.
#
# Explicit, defaulted to production, and PRINTED in step 0 so the operator reads which environment
# they are acting on before any gate runs.
#
# This does not turn staging's auto-deploy off — that is Railway configuration, not a repository
# setting. It makes the ordered path available for staging; production already deploys this way.
ENVIRONMENT="${RELEASE_ENVIRONMENT:-production}"
RW_TARGET=(--service "$SERVICE" --environment "$ENVIRONMENT")

# Step 2's output is kept so step 2b can assert WHICH credential the migration used. It holds the
# migrator's log, which names the connection SOURCE and the role but never the URL — migrate.js
# prints `connection: MIGRATION_DATABASE_URL`, not its value. Removed on exit either way.
MIGLOG="$(mktemp -t release-migrate.XXXXXX)"
trap 'rm -f "$MIGLOG"' EXIT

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
echo "  target      : service=$SERVICE  environment=$ENVIRONMENT"
echo "  health base : $BASE"
case "$ENVIRONMENT" in
  production) : ;;
  *) echo "  NOTE: this is NOT production. RELEASE_BASE_URL must point at $ENVIRONMENT or step 5" \
          "will read the wrong /health and pass against the wrong environment." ;;
esac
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

# ── 1b. THE MIGRATOR CREDENTIAL COMES FROM THE OPERATOR, NOT THE SERVICE ─────
#
# Owner directive 2026-12-04, option B: MIGRATION_DATABASE_URL is removed from the playbookos
# application environment, so the web process cannot hold the migrator credential in process.env.
# *"The release runner must not depend on injecting privileged credentials from the playbookos
# application service. Correct that dependency."*
#
# `railway run` injects the SERVICE's variables into this local process. That was the whole source
# of the dependency: step 2 was relying on the application service to supply the credential that
# owns the schema. With the variable gone from that service, relying on the injection would leave
# the migration running as the application role — no DDL — and it would fail, correctly but for a
# reason nobody would trace to this line.
#
# So the operator exports it for the length of the release and nothing else does. Read it the way
# docs/deploy/prod-roles.sql reads a password — prompted, never typed onto a command line:
#
#     read -rs MIGRATION_DATABASE_URL && export MIGRATION_DATABASE_URL
#
# The VALUE is never echoed, never passed as an argument (arguments are world-readable in `ps`),
# and never written to a file. It is exported, and `env` below forwards it into the child by NAME.
if [ -z "${MIGRATION_DATABASE_URL:-}" ]; then
  die "MIGRATION_DATABASE_URL is not set in this shell.

  The migrator credential is deliberately NOT on the playbookos service any more, so it cannot be
  injected. Export it here for this release only, without putting it on a command line:

      read -rs MIGRATION_DATABASE_URL && export MIGRATION_DATABASE_URL

  Then re-run. Unset it when you are done." 2
fi
echo "  ok    the migrator credential is present in this shell (value not read, not printed)"

# ── 1c. THE MIGRATIONS WERE REHEARSED AGAINST A RESTORE OF THIS DATABASE ─────
#
# Owner directive 2026-12-04 item 2: *"Authorize integration of the ledger gate suite, independent
# clearance verification and migration delta checks into the mandatory release workflow."* Item 3:
# *"Repeat the rehearsal against an actual restored production database, not only the 224-row seed
# fixture."*
#
# The gate suite and the credential isolation are in preflight (step 1), which makes them mandatory
# for every release. The delta rehearsal cannot live there: it needs a dump of the database being
# released to, and preflight has to pass on a laptop with no production data on it.
#
# So it lives here, and for PRODUCTION it is required rather than suggested. A rehearsal that is
# only performed when somebody remembers it is a rehearsal whose absence nothing reports — the same
# reason the three controls above moved into preflight.
#
# WHY A DUMP AND NOT A FIXTURE. The 224-row seed fixture shows the migrations are idempotent and
# additive against a shape this repository built. It cannot show them against seven years of
# production's own constraints, indexes, column types and row values, and the differences between
# those two are exactly where a migration fails at 2am. The harness refuses a dump that restores
# to fewer than DELTA_EXPECT_MIN_TABLES tables for the same reason: a restore that silently produced
# an empty database once let it report "0 tables, no table lost" as a pass.
#
# --compatibility-only runs NO migration, so there is no delta to rehearse. Skipped with a reason
# printed, not silently.
case "$BASE" in
  *one.playnexa.ai*|*playbookos-production*) RELEASE_IS_PROD="yes" ;;
  *)                                         RELEASE_IS_PROD="" ;;
esac

if [ -n "$COMPAT" ]; then
  echo "  --    delta rehearsal not applicable: --compatibility-only runs no migration"
elif [ -z "${RELEASE_DELTA_DUMP:-}" ]; then
  if [ -n "$RELEASE_IS_PROD" ]; then
    die "RELEASE_DELTA_DUMP is not set, and this release targets PRODUCTION ($BASE).

  The migrations this release adds have to be rehearsed against a restore of the database they
  will run on — not against the seed fixture, which cannot carry production's own constraints,
  indexes, column types or row values.

      pg_dump -Fc \"\$MIGRATION_DATABASE_URL\" -f /var/tmp/prod.dump
      export RELEASE_DELTA_DUMP=/var/tmp/prod.dump

  Then re-run. Delete the dump afterwards: scripts/check-no-database-dumps.js refuses a tree with
  one in it, and three full production dumps once sat untracked in a checkout of this public repo."
  else
    echo "  --    delta rehearsal skipped: target is $BASE, not production, and no RELEASE_DELTA_DUMP given"
  fi
else
  [ -f "$RELEASE_DELTA_DUMP" ] || die "RELEASE_DELTA_DUMP points at $RELEASE_DELTA_DUMP, which is not a file." 2
  echo "  ..    rehearsing this release's migrations against $RELEASE_DELTA_DUMP"
  # Its own command, its own status. Not piped, not chained to anything that follows: the exit code
  # is the verdict, and `node … | tee` would hand us tee's status instead — which is how a migrator
  # reporting FAIL was once read as MIGRATE_EXIT=0.
  node scripts/verify-release-delta-on-restore.js "$RELEASE_DELTA_DUMP"
  rc=$?
  [ "$rc" -eq 0 ] || die "the delta rehearsal exited $rc (3 means it did not execute, which is not a
  pass). The migrations this release adds have not been shown to be safe against a restore of the
  target database, so nothing has been migrated or deployed."
  echo "  ok    the delta rehearsal exited 0 against a restore of the target database"
fi

# ── 2. THE MIGRATION JOB ─────────────────────────────────────────────────────
#
# MIGRATION_DATABASE_URL is EXPORTED by the operator, so the child inherits it. It is deliberately
# NOT written as `env MIGRATION_DATABASE_URL=...` here: an argument is world-readable in `ps`, and
# a release that leaks the schema owner's credential to every process on the machine for the length
# of a migration would be a worse exposure than the one option B removes.
#
# RELEASE_COMMIT_SHA is named explicitly because it is not a secret and must not be inherited by
# accident from an earlier release in the same shell.
#
# Which credential actually got used is then PROVEN rather than forced: release-migrate.js prints
# its connection source and role, and step 2b below asserts it. Forcing precedence with an argument
# would hide the value's origin behind a leak; asserting the outcome reveals it without one.
step "2. release migration${COMPAT:+ (compatibility only)}"
railway run "${RW_TARGET[@]}" -- \
  env RELEASE_COMMIT_SHA="$SHA" node scripts/release-migrate.js --apply $COMPAT 2>&1 | tee "$MIGLOG"
rc="${PIPESTATUS[0]}"   # NOT $? — that is tee's status. CLAUDE.md names this exact substitution.
[ "$rc" -eq 0 ] || die "the migration job exited $rc. Nothing was recorded, so this commit is not cleared."
echo "  ok    the migration job exited 0"

# ── 2b. IT RAN AS THE MIGRATOR, AND THE EVIDENCE SAYS SO ─────────────────────
#
# scripts/migrate.js prints `connection: MIGRATION_DATABASE_URL` or `connection: DATABASE_URL`, and
# the role it connected as. Under option B those are different credentials with different
# privileges, so which one ran is a fact worth asserting rather than assuming — and the assertion
# is what replaces forcing precedence with a leaky argument.
#
# Note the asymmetry: a migration that ran as the APPLICATION role would have failed on the first
# DDL, so this cannot pass while the wrong credential was used. What it catches is the case where
# the two are still the same credential — the nominal separation measured on production today —
# which exits 0 and proves nothing about isolation.
if grep -q 'connection: MIGRATION_DATABASE_URL' "$MIGLOG"; then
  echo "  ok    the migration connected via MIGRATION_DATABASE_URL, not the application's URL"
else
  die "the migration did not report connecting via MIGRATION_DATABASE_URL.

  It either fell back to DATABASE_URL, or the service's environment shadowed the credential you
  exported. Under option B the application's URL has no DDL rights, so a release migrated through
  it is not the release you verified. Nothing is deployed."
fi
if grep -qE 'migrator and the application share a role' "$MIGLOG"; then
  die "the migrator and the application are the SAME role.

  scripts/migrate.js says so itself. ENG-003 is not in force on this database, so there is no
  privilege separation to rely on and the ledger's protection is decorative: a role that can
  INSERT into release_migrations can clear its own build. Apply docs/deploy/prod-roles.sql first."
fi

# ── 3. INDEPENDENT CLEARANCE ─────────────────────────────────────────────────
#
# A separate process, a separate connection, reading as the application role. Step 2 saying so is
# not what clears this release; this is.
step "3. independent ledger verification"
railway run "${RW_TARGET[@]}" -- node scripts/check-release-cleared.js "$SHA"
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
  echo "      git push                       # or: railway redeploy --service $SERVICE --environment $ENVIRONMENT"
  echo "      scripts/wait-for-deploy.sh $SHA $BASE ; echo \$?"
  echo "      scripts/smoke-deployed.sh $SHA ; echo \$?"
  bar
  exit 0
fi

# ── 4. DEPLOY THE EXACT ARTIFACT, NOT "THE LATEST ONE" ──────────────────────
#
# Owner directive 2026-12-04 item 4: *"Ensure deployment uses the exact approved immutable
# artifact, rather than assuming railway redeploy selects the intended commit."*
#
# He was right, and this was a real defect. From the CLI's own help:
#
#   "Redeploy the latest deployment of a service. By default the existing build or image is
#    redeployed as-is. Pass --from-source to pull the latest commit or image from the configured
#    source instead, or --commit <SHA> to deploy one specific commit once, without pinning it in
#    the environment config."
#
# (Those three lines were briefly written with // comment markers and backticks around the flag
#  names. bash -n passes that — it is valid syntax — but // would be executed as a command and the
#  backticks would be command substitution. A comment that runs is not a comment, and a syntax
#  check is not an execution check.)
#
# So the previous line — `railway redeploy --service "$SERVICE" --yes` — redeployed whatever the
# LATEST deployment happened to be. Every gate above would pass for the commit the operator
# verified, and then a different artifact could go out: anything pushed in between, or simply an
# older image if the last deployment was not this commit's build. The gates would be telling the
# truth about a release that never shipped.
#
# `--commit "$SHA"` deploys this commit and does not pin it in the environment config, which is
# exactly right for a release: the artifact is explicit, and the environment's own source
# configuration is left alone.
#
# Step 5 remains the verdict regardless — it reads the commit /health actually reports — so this
# makes the right outcome likely rather than merely detectable after the fact.
step "4. deploy ${SHA:0:12}"
railway redeploy "${RW_TARGET[@]}" --commit "$SHA" --yes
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
