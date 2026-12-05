# Discovery budget and backup controls — what was verified, what was fixed, what is a gap

Owner directive 2026-12-05, items 7 and 8. Code-side findings are measured; environment-side facts
are named as unread, not guessed.

---

## Item 7 — the SAM call budget

> *"Verify the live SAM budget configuration before enabling discovery. Require a finite ceiling and
> preserve the harvest pause until activation is authorized."*

### Two fail-opens on the same control, both now closed

**1. A NULL ceiling permitted uncapped harvesting.** `sam-sgs-job.js` read:

```js
const ceiling = conn.daily_call_ceiling;
if (ceiling != null && today.reserved >= ceiling) { /* refuse */ }
…
log(ceiling == null ? 'no published ceiling — metered, uncapped' : …);
```

That log line was **accurate**, which is what made it a defect. Everything below it — per-request
reservation before each attempt, cross-harvest contention on one `source_call_budget` row,
fail-closed accounting — arbitrated every call against a limit **that did not exist**. Production
reached 193 import batches with 0 sync runs under exactly that arrangement.

The project's recurring defect once more: **a measurement standing in for the property.** A budget
that is *counted* stood in for a budget that is *bounded*.

**Fixed.** `daily_call_ceiling` is now required. NULL refuses:

```
REFUSING TO HARVEST — sam-sgs has no daily call ceiling, so there is no limit to enforce.
Metering records spend; it does not bound it.
```

So do `0`, a negative, a non-integer, `NaN`, `Infinity`, and the **string** `'900'`. The string
matters: pg returns `NUMERIC` as text, and `today.reserved >= '900'` would coerce and keep working,
so the refusal would silently stop firing if the column type ever changed. Refusing it makes that a
visible failure.

**No default is supplied, deliberately.** SAM.gov's documentation publishes no numeric limit for any
role, so a ceiling cannot be derived — and an invented number is indistinguishable from a measured
one the moment it lands in the column. The value is yours to choose.

**2. The pause was opt-in.** `server.js` read `if (SAM_HARVEST_PAUSED) {…} else { schedule() }` —
so "paused" was a property of a variable being *present*, not of a decision having been taken.
Every way of losing that variable resumed harvesting silently: a new environment created from a
template (Railway's variable Generator copies values by default — this is how staging came to hold
every production credential), a rollback past the guard, a tidy-up, a fresh service.

**The absence of a pause is not an authorization.** Reversed: `SAM_HARVEST_ACTIVATED=1` is now
required to schedule, and `SAM_HARVEST_PAUSED=1` still overrides it so a running harvest can be
stopped without first finding the other variable.

⚠️ **This is not me disabling a scheduled operation.** The directive states the harvest should be
paused now and its activation pending. If `SAM_HARVEST_PAUSED=1` is set on production, this changes
nothing operationally. **If it is not set — which I cannot read from here — the harvest has been
running against your stated intent, and this is the line that would have said so at boot.**

### Exercised, and negative-controlled

`src/lib/connectors/sam-ceiling-required.test.js` — 12 assertions, all passing. Reverting the
ceiling check fails **7**; reverting the activation branch fails **1**. A refusal nobody runs is an
assumption about control flow: that is precisely how the `core.js` fail-open survived 83 passing
assertions.

### What I could NOT verify, and why

**The live value of `source_connectors.daily_call_ceiling` on production.** It is a row in the
production database. I have no access. The code now refuses without it, so the failure mode is a
refusal rather than an overspend — but **"a finite ceiling is configured" remains unverified**.

To verify it yourself, read-only:

```sh
railway ssh --service playbookos \
  "/mise/installs/node/22.23.5/bin/node -e \"require('/app/src/lib/db').query('select source_key, daily_call_ceiling from source_connectors').then(r=>console.log(r.rows))\""
```

### Activation order, when you authorize it

1. Set `source_connectors.daily_call_ceiling` to a finite number you chose.
2. Confirm at boot: the log must show the budget line with both figures, not a refusal.
3. Only then `SAM_HARVEST_ACTIVATED=1`.
4. Verify by the **log at the next scheduled slot and a new import batch** — never by the presence
   of the variable.

The harvest stays paused until you do step 3. No manual harvesting around the budget in the
meantime.

---

## Item 8 — backups, and which database is which

> *"Verify backup encryption configuration and freshness monitoring. Distinguish PlayNexa and
> ABIOZEN database credentials, backup identities and recovery procedures."*

### The distinction first, because it is the part that gets conflated

**Four variable names point at databases, and they are not all the same database.** My own count of
`ABIOZEN_DATABASE_URL` consumers was wrong twice — eleven, then five — before item 5 corrected the
method. Measured answer: **four names across two repositories**.

| Name | Database | Role | Backup owner |
|---|---|---|---|
| `DATABASE_URL` | PlayNexa One Postgres | application runtime | Railway managed backups, `Playbook OS` project |
| `MIGRATION_DATABASE_URL` | the same PlayNexa database | DDL / maintenance | same |
| `DATABASE_PUBLIC_URL` | the same PlayNexa database | Railway's **public proxy** — auto-injected on the *database* service | same |
| `ABIOZEN_DATABASE_URL` | the **ABIOZEN storefront** Django production database | cross-project read | a **different Railway project** |
| `PROD_PGURL` | whichever is passed | explicit connection string in ops tooling | n/a |

⚠️ **`DATABASE_URL` and `MIGRATION_DATABASE_URL` are held on production as literals and are
currently IDENTICAL.** The migrator/application separation is nominal: the runtime holds DDL rights.
The repository now asserts the code-side half of this — `server.js`, `src/lib/db.js` and
`src/lib/core.js` do not read `MIGRATION_DATABASE_URL` (`check-deploy-ordering.js`, comments
stripped, negative-controlled). Whether the **environment** still hands the runtime a DDL credential
is a fact about Railway's variables, and is unread.

⚠️ **`ABIOZEN_DATABASE_URL` has at least seven consumers across three services, including the
storefront's own `settings.py`.** It is not single-consumer and must not be rotated as though it
were. Full inventory: `docs/abiozen-database-dependency-inventory.md`.

### Recovery procedure — PlayNexa

It exists and it is safe to run. `scripts/verify-prod-dump.sh` restores a dump into a **disposable
local cluster** on a unix socket with no TCP port, destroyed at the end:

> *"There is no connection string in this file and it reads none from the environment. … Point it at
> a dump; it cannot reach the server the dump came from."*

**You run it, not me.** A production dump contains every row — password hashes, buyer and supplier
records, and the `integrations` table. Uploading one into a chat session puts all of that somewhere
it does not need to be. The **output** is a few dozen lines with no secrets, and that is all I need.

```sh
scripts/verify-prod-dump.sh ~/Downloads/prod-<date>.dump ; echo $?
```

Guarded: `scripts/check-no-database-dumps.js` fails the gate if any dump file sits in the working
tree, tracked or not. On 2026-11-06 three production dumps were sitting untracked in a checkout of
this **public** repository with no `*.dump` in `.gitignore`. One `git add -A` would have published
the users table. It stayed a near miss by luck, not by care.

### Recovery procedure — ABIOZEN

**A separate database in a separate Railway project with a separate backup identity.** Restoring
PlayNexa does not restore it, and a PlayNexa dump does not contain it. There is no shared recovery
procedure, and treating one as covering both is the error this item exists to prevent.

### ⚠️ Backup encryption: NOT VERIFIABLE FROM HERE, and not claimed

Backups are **Railway's managed backups**, created from the Postgres service's Backups tab.
Encryption at rest is a property of Railway's platform and its storage, configured by Railway, not
by anything in this repository. I can read no part of it.

**So I am not reporting it as verified.** What this repository can and does guarantee is the
handling of a dump **once it leaves Railway**: it may not sit in the working tree, and the rehearsal
restores it to a disposable local cluster that cannot reach production.

To establish the platform-side fact, read Railway's own documentation for the Postgres service's
backup encryption, or ask Railway support directly. A statement in this document would be me
repeating a claim I have not measured.

### ⚠️ Backup freshness monitoring: DOES NOT EXIST

Measured, not assumed. Searched `src/`, `scripts/`, `server.js`, `CRON_SCOPES` and the workflow
cadence registry: **there is no backup freshness monitor of any kind.** No scheduled job reads the
age of the most recent backup; nothing alerts on a missing one. The nearest things are
`feed-freshness` (source data, not backups) and `heartbeat-watchdog` (scheduled jobs, not backups).

**A stale or absent backup would be discovered during a restore.** That is the worst time to find
out, and it is the same shape as the 2026-09-09 outage in the sibling repository — every monitor
green, the failure found because a person could not log in.

**Not built here, deliberately.** It is a new scheduled job, the freeze says *"No additional general
features"*, and adding a cron during a release freeze is the wrong moment. It is recorded as a gap
with a known shape: one daily scope reading the backup list's newest timestamp and alerting past a
threshold you choose. **Until it exists, backup freshness is a manual check** — Railway → `Playbook
OS` → the Postgres service → Backups, and confirm today's.

---

## Summary

| | Status |
|---|---|
| Finite SAM ceiling **required** in code | **fixed**, 12 assertions, negative-controlled |
| Harvest activation **explicit** | **fixed**, pause preserved, override retained |
| Live ceiling **value** on production | **unread** — needs the read in §7 |
| `SAM_HARVEST_PAUSED` actually set | **unread** — the boot log is the evidence |
| PlayNexa vs ABIOZEN credentials and backup identities | **distinguished** above |
| PlayNexa recovery procedure | **exists**, disposable-cluster rehearsal, owner-run |
| Runtime does not *read* the migration credential | **asserted in code**, negative-controlled |
| Runtime is not *handed* one | **unread** — environment fact |
| Backup encryption at rest | **not verifiable here. Not claimed.** |
| Backup freshness monitoring | **does not exist.** Manual until built. |
