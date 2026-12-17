# Production GO/NO-GO — release candidate `rc-2026-12-06-final` (annotated tag)

**Date:** 2026-12-06 · **Decision requested of:** Naren B, Director, ABIOZEN LLC
**Verdict: NO-GO for production today.** No deployment authorization is requested.

**The candidate is named by the annotated tag `rc-2026-12-06-final`, not by a hash.** A document
cannot contain the hash of the commit that carries it — writing the hash in changes the hash — and
that circularity is what produced the earlier `e6408ee` / `f73f1c6` discrepancy: the gate ran on
one commit and a documentation commit then sat on top of it, so "the gate passed" and "the gate
passed on the tree you are about to deploy" were two different claims. The tag is placed on the
exact commit the gate ran against, and `git rev-parse rc-2026-12-06-final^{commit}` is the hash.

The `^{commit}` is load-bearing. An annotated tag is its own object, so bare
`git rev-parse rc-2026-12-06-final` returns the **tag** hash, not the commit hash. Feeding the tag
hash to `release-migrate.js` as `RELEASE_COMMIT_SHA` would stamp the migration ledger with an
object that is not a commit — a value no later `git log` or `/health` commit field can ever match,
which is precisely the "which tree is deployed?" question the tag exists to answer. Every command
below dereferences.

I am not asking you to authorize a deploy, because you set the condition yourself — "request one
consolidated production deployment authorization **when all mandatory conditions are satisfied**"
and "do not deploy an unsafe release simply to meet today's deadline." Three of the five
conditions are unsatisfied, and every one of them needs your Railway action rather than more
code.

---

## The six mandatory conditions

| # | Condition | State | Blocked on |
|---|---|---|---|
| 1 | The mandatory gate passes on the exact release commit | **SATISFIED** — 136/136, exit 0 | — |
| 2 | `release-migrate.js --apply` run for this commit | **NOT DONE** | production access |
| 3 | Authenticated staging acceptance | **NOT DONE** | Railway Member grant on `staging` |
| 4 | Database security verification | **NOT DONE** | Railway Member grant |
| 5 | Rollback readiness — a restore rehearsal with a measured duration | **NOT DONE** | Railway Member grant |
| 6 | `check-release-blockers.js --releasing` exits 0 | **NOT DONE** — exits 1, ENG-003 open | production role creation |

Conditions 3, 4 and 5 are one blocker wearing three hats: the Railway grant in
`docs/owner-checklist-2026-12-06-final.md` §1.

### Condition 1 — the gate, exactly

```
scripts/preflight.sh ; echo $?
→ ── 136 checks: 136 executed and passed · 0 failed · 0 did not execute
→ PASS  every check executed and passed — safe to push.
→ 0
```

Run on commit `rc-2026-12-06-final` (annotated tag) with a clean working tree (`git status --porcelain` empty). Nothing was
skipped — 0 did not execute, which matters because a skip is not a pass and this gate counts them
separately. The suite inside it: 3,280 tests, 3,262 passed, 0 failed, 18 skipped.

**An earlier run of this gate, on `79ad59a`, FAILED with five test failures and two credential
findings.** Every one was mine. Three were the repo's own anti-orphan discipline catching that I
had added API routes the dashboard could not call, audit actions that were being refused by a
CHECK and written silently nowhere, and routes unclassified in `ROUTE_PRODUCT` where "absence must
never mean neutral". They are fixed in `rc-2026-12-06-final` (annotated tag), and the audit fix is proven rather than asserted:
the chain run's audit trail went from 4 events to 5 once the values existed.

`RELEASE_COMMIT_SHA` for condition 2 is therefore **`rc-2026-12-06-final` (annotated tag)**, not the earlier candidate.

---

## Condition 6 — the repository's own release gate refuses this release

Found while verifying the credential state, not by a failure. `scripts/check-release-blockers.js`
run bare REPORTS and exits 0 — it is part of preflight, which is a push gate. Run `--releasing`,
which is the release gate, **it exits 1**, because one blocker is open:

**ENG-003 — the application retains PostgreSQL superuser privileges for ordinary operations.**
Raised by ruling 19 item 5, opened 2026-11-06, still open.

The CODE side is done and verified: boot applies no DDL, migrations run as their own process, and
`scripts/check-db-role-separation.js` (31 assertions) and `scripts/check-startup-without-ddl.js`
(28 assertions) both exit 0 on a disposable cluster, with the application running as a role that
has NOSUPERUSER, no CREATE on schema public and no RLS bypass. What remains is operational: that
role has to exist on production and the application has to connect as it.

**Why it blocks rather than warns.** A superuser bypasses GRANT and row-level security, so every
control in the PRPA schema is a CHECK or a BEFORE trigger — and a superuser connection can DROP
those too. Every "the database refuses this" claim in the GO/NO-GO above is, on production today,
a claim about a database the application could disable.

This is condition 6, it belongs to the Railway/production work, and the repository will keep
refusing the release until it is closed.

---

## Condition 2 is the one that would bite

This release adds a table. **Migrations are not run at boot** (ENG-003) and the Railway pre-deploy
command no-ops on a database that already has a `companies` table — which production's does. So
pushing to `main` would deploy code whose table does not exist, and the new endpoints would answer
500.

The sequence is: migrate for this commit, read the exit code, then deploy.

```sh
RELEASE_COMMIT_SHA=$(git rev-parse --short 'rc-2026-12-06-final^{commit}') node scripts/release-migrate.js --apply ; echo $?
```

---

## What a NO-GO does NOT block

**Tomorrow's contracting work does not depend on this deploy.** Production is running and
unchanged. The things that earn money tomorrow are:

- the INTEK letter, which awaits your approval and not a release;
- the opportunities already identified, which are on sam.gov and not in our database;
- the Command Center briefing, which fires on the **current** production build at 7:00 AM CST
  tomorrow (`0 7 * * 1-5`).

The release improves how the system records and refuses. It is not on the critical path for
pursuing a contract tomorrow, and holding it costs nothing today.

---

## What the release contains, and why it is worth deploying once the conditions are met

The chain had a break at stage 8. `POST /federal/proposals/:id/commercial-terms` demanded a
`supplier_quote_ref` and then accepted any non-empty string, with no quotation table behind it —
so a bid price and a Director's approval could rest on a reference that named nothing. That is now
a record, the reference resolves or is refused, and labelled test evidence can travel the whole
workflow without ever producing an authorization.

Proven by `scripts/acceptance-federal-chain.js`: all fifteen stages against a real server on a
real database, 11 of 11 stages, with two real sam.gov solicitations and a genuine 8(a) sole source
carried because it must be refused.

---

## Rollback

The release is additive: one `CREATE TABLE`, three new routes, one new bar inside `canApprove`
that fires only when a proposal names a quotation. Rolling the code back leaves an unused table,
which is inert. No column was dropped, no type altered, no existing row rewritten.
