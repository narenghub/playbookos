# Staging commissioning — the controlled sequence, ready to run

**Owner directive 2026-12-05 item 5.** Seven stages: environment identity, backup, isolated
migration, restricted runtime role, exact release clearance, deployment, authenticated acceptance.

**NOT YET RUN.** `railway whoami` → `Unauthorized`, so stages 1–7 cannot start. This composes
scripts that already exist and are already green rather than introducing a parallel path; the two
stages with no script are named as owner actions rather than left implied.

---

## Before anything: why a push alone would take staging down

Staging auto-deploys from `feat/federal-intelligence`, so pushing there *is* the deploy. The
candidate removed `railway.json`'s `preDeployCommand`, so **a deploy runs no migration**, and the
boot gate fails closed on a build whose migration never ran. Reproduced against a database in
staging's exact state:

```
RAILWAY_ENVIRONMENT_NAME=staging  RAILWAY_GIT_COMMIT_SHA=<rc>  node server.js

[boot] SCHEMA NOT READY — refusing to start.
[boot]   release UNVERIFIABLE: the release ledger could not be read:
         relation "release_migrations" does not exist
exit 1
```

**That is why the order below is the order.** The migration and its clearance come before the
deploy, not after.

---

## Stage 1 — environment identity

**Assert which environment you are about to act on, before acting.**

```sh
railway status
railway variables --service playbookos --environment staging | head -5   # names only
```

Expect the staging environment and the staging service. `release.sh` already detects production by
hostname (`one.playnexa.ai`, `playbookos-production`) and sets `RELEASE_IS_PROD`, so a production
URL passed by mistake changes its behaviour rather than sliding through.

⚠️ **The gap: it detects production, it does not positively confirm staging.** A target that is
neither — a typo'd hostname, a stale URL — is treated as non-production and proceeds. Read the
`railway status` output yourself; do not infer the environment from the absence of a warning.

---

## Stage 2 — backup ⚠️ OWNER ACTION, NO SCRIPT

**Nothing in this repository backs up staging, and `release.sh` does not either.** Taking a dump
needs the staging database credential, which is exactly the access that is missing.

In Railway → staging → Postgres → either take a volume backup, or from the Postgres service
container (**not** the playbookos container — `pg_dump` lives only in the database container, at
`/usr/lib/postgresql/18/bin`):

```sh
railway ssh --service Postgres --environment staging \
  '/usr/lib/postgresql/18/bin/pg_dump -Fc "$DATABASE_URL" > /tmp/staging-pre-rc.dump'
```

**`--service` is not optional.** A bare `railway ssh` opens a shell in whichever service is linked,
and in this project that is Postgres — which is right here by accident and wrong everywhere else.

**Do not skip this stage because the migration is additive.** "It is additive" is a property of the
migration, not of the run: 60 steps against a database nobody has a copy of is a decision with no
undo.

---

## Stage 3 — isolated migration execution

```sh
scripts/release.sh <rc-sha>            # stages 0-3: identity, preflight, migration, clearance
echo $?                                 # 0 = every gate passed. READ IT.
```

Without `--deploy` it runs every gate and **stops before deploying**, printing the command. That
stop is deliberate: on 2026-09-30 a suite and a `git push` were one `&&` chain and nine failing
tests shipped.

The migration runs as the **migrator** identity, separately from the application — the ENG-003
split. Already proven on a disposable cluster: the merged 60-step chain applies to a clean database,
exit 0, idempotent on a second run, and the server's own readiness check then passes.

---

## Stage 4 — restricted runtime role ⚠️ OWNER ACTION, CREDENTIAL CHANGE

**Designed, implemented, proven on a disposable cluster — and not in force anywhere.** On production
`MIGRATION_DATABASE_URL` is identical to `DATABASE_URL` and both run as `postgres`, the superuser, so
the application holds DDL rights at all times. Staging has not been measured.

`docs/deploy/prod-roles.sql` has the exact statements. The evidence that the model works:

```
scripts/check-db-role-separation.js   50 assertions, 0 failed, exit 0
  all 11 federal tables granted exactly what their routes use — no DELETE on any
  app TRUNCATE on opportunity_audit_events        -> REFUSED (permission denied)
  app ALTER TABLE … DISABLE TRIGGER               -> REFUSED (not the owner)
  app UPDATE / DELETE on the audit table          -> PERMISSION DENIED
  the app role CANNOT INSERT/UPDATE/DELETE/TRUNCATE release_migrations
```

That last line is the one that makes the clearance gate mean anything: the application cannot
manufacture its own release clearance.

**This is a credential change and needs your explicit authorization.** It is also the stage that
makes the audit trail genuinely append-only — a row trigger does **not** fire on `TRUNCATE`, so until
the grant exists, the trigger protecting the audit trail is no protection against truncation at all.

---

## Stage 5 — exact release clearance

Step 3 of `release.sh`, run as a **separate** verification rather than trusting the migration job's
own report:

```sh
node scripts/check-release-cleared.js <rc-sha> ; echo $?
node scripts/check-release-gate.js ; echo $?      # 23/23 by hand; now in preflight
```

The gate answers one exact question: has a migration job recorded success for **this** commit? It
fails closed on a missing table, a missing row, or an unreadable ledger — and "UNVERIFIABLE" is
distinct from "NOT CLEARED", because an unreadable ledger and an absent row are different facts.

---

## Stage 6 — deployment

```sh
scripts/release.sh <rc-sha> --deploy ; echo $?
scripts/wait-for-deploy.sh <rc-sha> ; echo $?
```

`/health` returns the deployed commit, so readiness is exact. **Never use uptime** — the container
from the *previous* deploy also has a low uptime, which is how a rollback once read as a success.

And `railway up` is not a verdict: its own source never matches COMPLETED and returns `Ok(())` on
`DEPLOY_STATUS_UNKNOWN`. It exits 0 for "it worked" and for "I have no idea", which is why stage 6
asks `/health` which commit is live instead of believing the deploy command.

---

## Stage 7 — authenticated acceptance

```sh
scripts/smoke-staging.sh <rc-sha> ; echo $?
```

⚠️ **That is NOT authenticated acceptance, and the script now says so itself.** It checks the
deployed commit, `/health`, the deployed-page parse, and an **anonymous** 401. Its section comment
used to read *"one authenticated read"* while the code sent no token — corrected today, because a
smoke test gets quoted as evidence of whatever its comment claimed.

**An anonymous 401 proves the route is mounted and the middleware is wired. It is identical for a
correctly scoped application and for one with no scoping at all.**

Real authenticated acceptance needs an identity on the target, and then:

```sh
DATABASE_URL=<staging> scripts/with-app-server.sh node scripts/check-auth-boundary-db.js
#   11 assertions: anonymous refused · active accepted · is_active=0 refuses the SAME token ·
#   re-activation restores it · a forged super_admin claim refused 403 · a PROMOTED row with a
#   low-claim token accepted 200 · expired refused · wrong-secret refused · ghost user refused
DATABASE_URL=<staging> node scripts/check-office-isolation-db.js
#   cross-company, with each mechanism proved load-bearing by removal and restored by content hash
```

Both are green today on a disposable cluster. Against staging they need stage 4's identity, or the
restricted user described in the owner-actions section of the commissioning report.

⚠️ **Both scripts WRITE fixtures.** They refuse a production host by name and clean up by explicit
id, and they must still never be aimed at a database holding business data you cannot replace —
which is what stage 2 is for.

---

## The one thing that unblocks stages 1–7

`railway login`, or a Railway **project token** scoped to Playbook OS. Everything above is composed
from scripts that already pass; what is missing is the ability to reach staging at all.

| Stage | Script | State |
|---|---|---|
| 1 environment identity | `railway status` | needs access |
| 2 backup | **none — owner action** | needs access |
| 3 isolated migration | `release.sh <sha>` | green on a disposable cluster |
| 4 restricted runtime role | `docs/deploy/prod-roles.sql` + `check-db-role-separation.js` | **proven, not activated — needs authorization** |
| 5 release clearance | `check-release-cleared.js`, `check-release-gate.js` | green, now in preflight |
| 6 deployment | `release.sh --deploy`, `wait-for-deploy.sh` | needs access |
| 7 authenticated acceptance | `check-auth-boundary-db.js`, `check-office-isolation-db.js` | green on a disposable cluster; needs a staging identity |
