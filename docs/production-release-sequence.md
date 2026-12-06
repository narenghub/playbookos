# Production release — the controlled sequence

**Owner directive 2026-12-05 item 10.** Prepared, not executed. **No production merge, deployment,
migration or credential change has been made**, and none will be without your explicit
authorization.

Every stage below composes a script that already exists and already passes. The two rules this
sequence exists to enforce are the ones that cost this project real outages:

> **A checker's verdict is its exit status.** Never pipe a verification and read what you see.
> **Never chain a verification and a push.** The push is a separate decision, made after reading.

---

## Stage 0 — recheck the head, because it has moved twice today

```sh
curl -sS https://one.playnexa.ai/health      # the deployed commit, authoritative
git fetch origin && git log --oneline -1 origin/main
```

Production moved **twice** during this work: `696bbcc` (PR #9) and then `0948bd9` (PR #10), the
second about four minutes before I looked. The candidate contains both, verified with
`git merge-base --is-ancestor`.

⚠️ **If it has moved again, the candidate needs that merge folded in before any verdict applies.**
A release candidate's base is a measurable fact; do not inherit it from a document, including this
one.

---

## Stage 1 — the gate, read bare

```sh
scripts/preflight.sh ; echo $?
```

**133 steps.** Three verdicts, not two: `0` passed, `1` a check failed, **`3` NOT EXECUTED**. The
summary line reports `N executed and passed · N failed · N did not execute`, and the third number is
the one that catches a check which quietly stopped running — the defect that cost two acceptance
assertions in this very release.

Do not read the summary line as the verdict. Read `$?`.

---

## Stage 2 — the migration, before the deploy, as the migrator

```sh
scripts/release.sh <sha>            # no --deploy: runs every gate and STOPS
echo $?
```

**The order is not stylistic.** The candidate removed `railway.json`'s `preDeployCommand`, so a
deploy runs no migration, and `src/lib/schema-ready.js` fails closed on a build whose migration never
ran. Measured, against a database in exactly that state:

```
[boot] SCHEMA NOT READY — refusing to start.
[boot]   release UNVERIFIABLE: relation "release_migrations" does not exist
exit 1
```

Deploying first does not degrade gracefully. It does not serve at all — which is correct, and is why
the migration comes first.

⚠️ **`release.sh` refuses to release to production without `RELEASE_DELTA_DUMP`.** That refusal is
load-bearing: it is the rehearsal of the 64-step chain against real production data, which has **not
been done** (item 7, below). Do not set that variable to a convenient fixture to get past the
refusal.

---

## Stage 3 — clearance, verified independently of the job that claims it

```sh
node scripts/check-release-cleared.js <sha> ; echo $?
```

The migration job's own self-report is not accepted as the clearance. This asks the ledger directly:
has a migration recorded success for **this** commit? It distinguishes **UNVERIFIABLE** (the ledger
could not be read) from **NOT CLEARED** (no row) — different facts with different causes, and
collapsing them is how an unreadable ledger reads as a clean refusal.

---

## Stage 4 — deploy, then ask the application what it is

```sh
git push origin HEAD:main           # a SEPARATE command, after reading stage 1-3
scripts/wait-for-deploy.sh <sha> ; echo $?
scripts/smoke-deployed.sh <sha> ; echo $?
```

**`railway up` is not a verdict.** Its own source never matches COMPLETED and returns `Ok(())` on
`DEPLOY_STATUS_UNKNOWN` — it exits 0 for "it worked" and for "I have no idea". `/health` returns the
deployed commit, so `wait-for-deploy.sh` is exact.

**Never use uptime as a readiness signal.** The container from the *previous* deploy also has a low
uptime, which is how a rollback once read as a success.

And `/health` answering 200 is not the application working: on 2026-09-30 it returned 200 with
`db: connected` for hours while the SPA rendered nothing, because a client-side parse error leaves no
server trace. `smoke-deployed.sh` parses the deployed page, which is the check that outage needed.

---

## Stage 5 — rollback, and the two things it is not

If stage 4 goes wrong:

```sh
git revert --no-commit <first-bad>..<last-bad>
git commit -m "revert: <reason>"
git push origin main                 # a fast-forward, no force
```

**Measured, not assumed:** the resulting tree hash is **byte-identical** to the baseline, and the
push is a fast-forward.

⚠️ **Pushing an older ancestor is NOT a rollback.** Measured: `! [rejected] (non-fast-forward)`,
exit 1. It is not a gentler option that happens to be refused; it does not work.

⚠️ **And the absence of new migrations does NOT prove the database is unchanged.** The 64-step chain
is additive, but "additive" is a property of the migration, not of the run. A code revert returns the
code; it does not return the schema. **This is why stage 2's dump refusal matters and why item 7 is
still open.**

---

## Stage 6 — what must be true BEFORE any of this runs

| # | Precondition | State |
|---|---|---|
| 1 | **Rehearsal of the 64-step chain against a real production dump** | ⚠️ **NOT DONE.** No authorized dump is available. The two dumps on this machine are ~0.52 and ~0.54 MiB against production's **29.67 MiB** — about 1/57th the bytes. They carry 155 and 161 tables, which *looks* production-shaped, and that is the trap: **table count is not data.** A fixture with the right schema and almost no rows cannot exercise production's constraints, indexes, column types or row values |
| 2 | **`DATABASE_URL` rotated** | ⚠️ not done. Superuser role, published password. The highest-severity open item |
| 3 | **ENG-003 roles activated in production** | ⚠️ not done. `MIGRATION_DATABASE_URL` is identical to `DATABASE_URL`; both are `postgres`. The application holds DDL rights at all times, so the runtime/migration split is nominal |
| 4 | **Staging commissioned first** | ⚠️ not done — `docs/staging-commissioning-sequence.md`. Production should not be the first environment this candidate's migration runs against |
| 5 | **A current production backup** | the 2026-12-03 record shows a manual volume backup plus a Daily + Weekly schedule. **Confirm freshness before releasing**, and note PITR is deliberately OFF because enabling it redeploys the database service |
| 6 | **Volume headroom** | 351 MB / 500 MB = **70% full**. Postgres stops accepting writes when a volume fills, which is a production outage with no code cause |

**Preconditions 1, 3 and 4 all resolve through the same owner action:** Railway access (`railway
login`, or a project token scoped to Playbook OS). Precondition 2 is a credential change you make.

---

## What this sequence deliberately does not do

- It does not merge to `main` — stage 4's push is shown, not run.
- It does not run a production migration.
- It does not change a credential.
- It does not treat a passing preflight as permission. **133/133 and exit 0 says the candidate is
  internally sound. It says nothing about whether preconditions 1–6 are met**, and five of the six
  are not.
