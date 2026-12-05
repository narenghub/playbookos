#!/usr/bin/env bash
# ── IS THE STAGING APPLICATION ALIVE? ─────────────────────────────────────────
#
#   scripts/smoke-staging.sh <sha> [base-url]
#
# THE VERDICT IS THE EXIT CODE. 0 = this commit is live at that URL and the application renders.
#
# ── WHY THIS IS A SEPARATE FILE AND NOT A FLAG ON smoke-deployed.sh ──────────
#
# On 2026-12-02 `smoke-deployed.sh <staging-sha> <staging-url>` exited 2 without running a single
# substantive check. Its refusal was correct for its own logic and answered the wrong question:
#
#    "is this commit an ancestor of origin/main, so a push to main will deploy it?"
#
# That is exactly right for production, which deploys from main and only from main. Staging deploys
# from a FEATURE BRANCH, so the answer is permanently "no" and the guard permanently refuses.
#
# The tempting fix was to make the ancestor check conditional on the base URL inside
# smoke-deployed.sh. That was rejected. The production guard exists because on 2026-11-06 somebody
# ran it from a feature branch with no sha and waited twenty minutes to discover a typo in their own
# argument; every condition added to it is another way for it to not fire on the day it matters, and
# a release guard that is sometimes inert is worse than one that is sometimes inconvenient.
#
# So: production's guard is untouched, and the ancestor check simply does not appear here, because
# here it is not a safety property. What replaces it is the thing that IS a safety property for a
# staging run — a REFUSAL TO POINT AT PRODUCTION. This script will not smoke-test the production
# host, by name, at all. Its whole purpose is to exercise a non-production deploy, and letting it
# accept a production URL would give someone a release check with no release guard in it.
#
# What this and smoke-deployed.sh share is the substance: wait for the commit, /health, the deployed
# SPA parse, and an anonymous 401. Those four are the actual test. The difference between the two
# files is only which deploys each will agree to look at.
set -uo pipefail

WANT="${1:-}"
BASE="${2:-https://playbookos-staging.up.railway.app}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ -z "$WANT" ]; then
  echo "usage: scripts/smoke-staging.sh <sha> [base-url]" >&2
  echo "       the sha is required — a staging deploy has no single 'expected' commit to default to" >&2
  exit 2
fi

# ── THE ONE GUARD THIS SCRIPT DOES HAVE ──────────────────────────────────────
case "$BASE" in
  *playbookos-production*|*playbook.abiozen.com*|*app.playnexa.ai*)
    echo "" >&2
    echo "REFUSED  $BASE is a PRODUCTION host." >&2
    echo "         This script deliberately omits the origin/main ancestor check, so it must never" >&2
    echo "         be the thing that signs off a production deploy." >&2
    echo "" >&2
    echo "         For production:  scripts/smoke-deployed.sh \$(git rev-parse --short origin/main)" >&2
    exit 2
    ;;
esac

echo "── smoke (staging): ${WANT:0:12} at $BASE"

# 1. the right build has to be live first, or everything after this is about the wrong code
if ! "$HERE/wait-for-deploy.sh" "$WANT" "$BASE"; then
  echo "FAIL  the deploy never reached $WANT" >&2
  exit 1
fi

# 2. the server
HEALTH=$(curl -fsS -m 20 "$BASE/health" 2>/dev/null || true)
if [ -z "$HEALTH" ]; then echo "FAIL  /health did not answer" >&2; exit 1; fi
echo "  ok    /health: $(printf '%s' "$HEALTH" | python3 -c 'import sys,json;d=json.load(sys.stdin);print(f"{d[\"status\"]}, db {d[\"db\"]}, up {int(d[\"uptime\"])}s")' 2>/dev/null || echo "$HEALTH")"

# 3. THE APPLICATION — the part /health cannot speak for
if ! node "$HERE/check-spa-parse.js" --url "$BASE/"; then
  echo "FAIL  the server is alive but the APPLICATION is not — the page will render nothing" >&2
  exit 1
fi

# 4. AN ANONYMOUS REFUSAL. Not an authenticated read — read the next paragraph.
#
# This block used to be headed "one authenticated read, so 'renders' is backed by 'and can fetch'".
# The code below it has never performed an authenticated read: it sends NO token and asserts a 401.
# The comment promised the stronger thing and the assertion delivered the weaker one, which is how a
# smoke test ends up quoted as evidence of something it never checked.
#
# WHAT A 401 HERE PROVES: the route is mounted and the auth middleware is wired, so the API stack
# exists rather than 404ing. That is worth asserting and it is all this asserts.
#
# WHAT IT DOES NOT PROVE, and must never be reported as: that an authenticated caller can read, that
# roles are enforced, or anything whatsoever about tenant isolation — whether a signed-in user of one
# company can see another's data. An anonymous refusal is the same for a correctly scoped app and for
# one with no scoping at all. Authenticated acceptance needs a real identity on the target, and the
# checks for it are scripts/check-auth-boundary-db.js (revocation, role-from-database, expiry) and
# scripts/check-office-isolation-db.js (cross-company, each mechanism proved load-bearing).
CODE=$(curl -s -o /dev/null -m 20 -w '%{http_code}' "$BASE/api/auth/me" || true)
if [ "$CODE" != "401" ]; then
  echo "FAIL  /api/auth/me returned $CODE without a token; expected 401" >&2
  exit 1
fi
echo "  ok    /api/auth/me refuses an ANONYMOUS caller (401), so the API stack is wired"
echo "  --    this is NOT authenticated acceptance and proves nothing about tenant isolation"

echo "PASS  ${WANT:0:12} is deployed to staging and the application is alive"
