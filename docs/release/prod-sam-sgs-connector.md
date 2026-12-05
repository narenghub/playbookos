# Controlled release item — the missing production `sam_sgs` connector

**Status: PREPARED, NOT APPLIED.** Nothing in this document has been run against production.
Applying it changes production behaviour and needs the owner's authorization.

Prepared 2026-12-02 for owner directive item 8: *"Prepare the missing production sam_sgs connector
remediation as a controlled release item. Do not modify production without authorization."*

---

## 1. What is actually wrong

Production harvests SAM.gov successfully and records **no quota accounting for it at all**.

Verified read-only against production on 2026-12-02:

| Fact | Value |
|---|---|
| `source_connectors` rows | **6** |
| `sam_sgs` among them | **ABSENT** |
| `opportunity_import_batches` | **193** |
| `source_sync_runs` where `source_key = 'sam_sgs'` | **0** |
| `obj-abiozen-federal-contracts` | **EXISTS and ACTIVE** |

193 import batches and zero sync runs is not a reporting gap. It is the whole quota ledger for this
source being absent while the source is in use.

## 2. Why it happens, exactly

Two facts in the schema explain it completely, and neither is a bug:

1. `source_sync_runs.source_key` has a foreign key to `source_connectors(source_key)`. A sync
   record cannot exist without a connector row — by design, so a sync cannot be attributed to a
   source nobody registered.

2. `beginSync` looks the connector up first and throws
   `beginSync: unknown source_key "sam_sgs" — seed it in schema.js first` when it is missing.

The job then does the correct thing. `openSyncRecord` catches that failure, logs
`sync record: NOT OPENED`, and **continues the harvest**, because the record carries *visibility*
while the `agent_run` carries *control* — the STOP switch, the cost ledger and the audit trail all
hang off the run, not off the sync row. Losing visibility is not a reason to stop collecting data.

So production harvesting is **governed** (it runs inside an `agent_run` and a STOP halts it) and
**unaccounted** (no `source_sync_runs` row, no `calls_made`, no ceiling comparison). That is the
precise answer to the owner's question about "potentially ungoverned harvesting": the governance is
intact; the accounting is missing.

`sam_sgs` is present in `CONNECTOR_SEED` in `src/lib/connectors/schema.js` and has been for some
time. Production simply predates its addition, and the seed has not been re-run there.

### How old the production code is, and why that matters here

Re-verified read-only on 2026-12-02 at 21:59 UTC, over the public health endpoint:

```
production  commit fda00b43  uptime ~1,718,000s (≈20 days)   {"status":"ok","db":"connected"}
staging     commit c0e2e0bb  uptime ~4,800s                   {"status":"ok","db":"connected","schema":"ready"}
```

**Production's response carries no `schema` field.** That field is emitted by the schema-readiness
gate, which production's code predates — so production has been running the same build for about
three weeks, and the connector gap has been live for at least that long. 193 import batches against
0 sync runs is consistent with it.

It also means the readiness gate is NOT in production. On a deploy it would arrive with this
release, and it is worth knowing before authorizing one: if production's schema is missing anything
in `REQUIRED_TABLES`, the new `/health` answers **503** and Railway's healthcheck fails the deploy.
That is the gate working as intended — it refuses to serve on a schema the code does not match — but
it is a louder first deploy than the current build's unconditional 200, and the honest thing is to
expect it rather than discover it.

`node scripts/migrate.js --check` is read-only and answers the question before a deploy is started.

## 3. What applying it does — read this before authorizing

The designed path is the connector migration, which is idempotent:

```sql
INSERT INTO source_connectors (...) VALUES (...)
ON CONFLICT (source_key) DO UPDATE SET
  display_name = EXCLUDED.display_name, base_url = EXCLUDED.base_url, kind = EXCLUDED.kind,
  auth_mode = EXCLUDED.auth_mode, access_mode = EXCLUDED.access_mode,
  daily_call_ceiling = EXCLUDED.daily_call_ceiling, notes = EXCLUDED.notes
```

**`activated` is deliberately absent from that update list.** Re-running the seed cannot
re-activate a connector somebody deliberately switched off. That matters here because the seed
would otherwise flip `sam_gov`, `fedconnect` and `hhs_sbcx` — all seeded `activated: false` — and
on an INSERT it does apply:

| source_key | seeded `activated` | effect of this release on production |
|---|---|---|
| `usaspending` | true | already present — metadata refresh only |
| `grants_gov` | true | already present — metadata refresh only |
| `sam_gov` | false | already present — `activated` untouched |
| **`sam_sgs`** | **true** | **INSERTED, activated, ceiling 900/day** |
| `fedconnect` | false | INSERT if absent, inactive |
| `hhs_sbcx` | false | INSERT if absent, inactive |

So the behaviour change is exactly one thing: **the harvest that already runs starts being
metered against a 900/day ceiling, and starts being refused when it exceeds it.**

That is a real change, not a cosmetic one. Today the harvest cannot be refused by quota because
there is no quota. After this, it can be.

## 4. The prerequisite that makes the number mean anything

**This release should land together with the request-accounting fix, not before it.**

Until 2026-12-02 the job charged a literal `1` per logical harvest while making one HTTP request
per NAICS/PSC filter per page plus one per description — so a verified staging run read
`calls=1/900` after spending dozens. Inserting the connector row without that fix would create a
ceiling that under-counts by more than an order of magnitude, which is worse than no ceiling: it
reads green while the real spend approaches the real limit.

The fix meters at the single `getJson` call site and **reserves allowance before each attempt**
rather than charging after the run. It is in the same change set as this document.

### 4a. ⚠️ This release now REQUIRES a schema change. It did not before.

Correcting what section 6 used to say. The accounting fix introduced
**`source_call_budget`** — one row per company, source and UTC day — because a daily ceiling
enforced by `SUM`ming `source_sync_runs` cannot be enforced at all: two overlapping harvests read
the same total, both find room, and both proceed. The ceiling is now arbitrated by
`ON CONFLICT DO UPDATE … WHERE`, which takes a row lock, and that needs a row to lock.

So the ordering below is not optional:

1. `node scripts/migrate.js --check` — read-only, answers whether prod's schema matches the code.
2. Deploy. `migrateConnectors` creates `source_call_budget` and seeds `sam_sgs` in the same step.
3. Verify both, per section 7.

**Deploying the code without the table does not fail quietly.** `reserveCalls` throws, the job
treats an unavailable ledger as a refusal, and the harvest **stops**. That is the designed
direction — no accounting, no requests — but it means a half-applied release is a stopped harvest
rather than a silently unmetered one. Know which you are looking at before concluding there is an
outage.

### 4b. The behaviour change, stated plainly

| | before | after |
|---|---|---|
| requests counted per harvest | literal `1` | every request, at the one call site that makes them |
| when allowance is taken | charged at close | **reserved before each attempt** |
| a failed or timed-out request | free | **costs allowance** — the far end counted it |
| a run killed mid-harvest | cost nothing | **keeps what it drew**, so it cannot be spent twice |
| two overlapping harvests | both proceed | the second is refused once the day is spent |
| connector row missing | harvest continues **unmetered** | **harvest refuses** |
| ceiling NULL (unpublished) | unmetered | **metered, uncapped** — every request recorded |

The last two rows are the ones to read before authorising. Production's harvest **will stop** if
the connector row is absent after this release, where today it runs on.

## 5. Preconditions to check before applying

```sh
# 1. The connector really is absent (and this is not a different fault wearing its clothes).
railway ssh --service playbookos 'node -e "
  const {Pool}=require(\"/app/node_modules/pg\");
  const p=new Pool({connectionString:process.env.DATABASE_URL});
  p.query(\"SELECT source_key, activated, daily_call_ceiling FROM source_connectors ORDER BY source_key\")
   .then(r=>{console.table(r.rows);return p.end();});"'

# 2. The objective is still ACTIVE, so the harvest has an envelope to run in.
railway ssh --service playbookos 'node -e "
  const {Pool}=require(\"/app/node_modules/pg\");
  const p=new Pool({connectionString:process.env.DATABASE_URL});
  p.query(\"SELECT id,status FROM objectives WHERE id=\$1\",[\"obj-abiozen-federal-contracts\"])
   .then(r=>{console.log(r.rows);return p.end();});"'
```

`--service playbookos` IS NOT OPTIONAL. The CLI's linked service in this project is **Postgres**, so
a bare `railway ssh` opens a shell in the database container — no `node`, no `/app`, and the error
reads as a broken deploy. That cost a round of debugging on 2026-11-10.

## 6. Applying it

The connector migration runs as part of the normal deploy, so **the release is a deploy, not a
manual statement.** Do not hand-apply this with `psql`: the project's rule is that a migration ships
by being committed and letting the deploy apply it, and a hand-applied change the ledger does not
see collides on the next deploy.

⚠️ **Reconciled with the migration policy, 2026-12-02.** This section used to offer the seed as a
standalone alternative "if a deploy is not wanted", which contradicted that rule in the paragraph
directly above it. It is no longer an alternative. `migrateConnectors` now also creates
`source_call_budget` (section 4a), so running the seed alone would insert the connector row while
leaving the table the new code requires absent — and the code would then refuse to harvest,
correctly, for a reason nobody would connect to having skipped a deploy.

The one-line form below is therefore kept **for recovery only** — a deploy that applied the code
but not the schema — and it is the same idempotent function the deploy runs, not a second path:

```sh
railway ssh --service playbookos 'node -e "
  const {migrateConnectors}=require(\"/app/src/lib/connectors/schema\");
  const {Pool}=require(\"/app/node_modules/pg\");
  const p=new Pool({connectionString:process.env.DATABASE_URL});
  migrateConnectors((t,v)=>p.query(t,v)).then(r=>{console.log(r);return p.end();});"'
```

## 7. Verifying it worked — and what to watch on the first harvest

```sql
-- The row exists, activated, with the ceiling.
SELECT source_key, activated, daily_call_ceiling
  FROM source_connectors WHERE source_key = 'sam_sgs';

-- After the next harvest: a sync run, with a REAL call count.
SELECT id, status, calls_made, call_ceiling, route, freshest_record_at, started_at
  FROM source_sync_runs
 WHERE source_key = 'sam_sgs'
 ORDER BY started_at DESC LIMIT 3;
```

```sql
-- The gate itself. This is the row the ceiling is enforced against; without it, nothing harvests.
SELECT utc_day, reserved, ceiling, first_reserved_at, last_reserved_at
  FROM source_call_budget
 WHERE source_key = 'sam_sgs'
 ORDER BY utc_day DESC LIMIT 3;
```

**What to look at, and what it means:**

- `source_call_budget` must have a row for today after the first harvest. **No row and no harvest
  means the table is missing** — not that nothing ran.
- `reserved` ≥ `calls_made` always. Reservation is taken before the attempt and is never refunded,
  so a killed run shows up as the difference. `reserved` BELOW `calls_made` would mean requests
  were made without allowance, which should be impossible and is worth stopping for.
- `calls_made` should be in the **tens**, not 1. A 1 means the accounting fix did not ship with
  this; a 0 means the charge failed and the log will carry `[QUOTA FAIL]`.
- `calls_made` close to 900 on a single run means the filter set is wider than the ceiling allows,
  and the ceiling is doing its job by telling you before SAM.gov does.
- `status = 'refused'` with a quota reason is the ceiling working, not an outage.

## 8. Rollback

**CORRECTED 2026-12-02.** What this section used to say was wrong in the one way that matters.

It said deactivating the connector was "the right rollback", because it "stops the metering from
refusing work". That sentence describes the ceiling as the thing to be rolled back — and under the
old code it was approximately true, because a deactivated connector meant no sync row and the
harvest carried on regardless. **So the rollback restored unmetered harvesting**, which is the
precise state this release exists to end, and it did it while reading like a safe undo.

Owner directive 2026-12-02 item 8: *"provide a rollback that stops or safely limits discovery
rather than restoring unmetered harvesting."*

### 8a. The rollback is to STOP, not to loosen

The objective is the switch. Deactivating it halts discovery entirely and leaves every ledger,
every sync row and every harvested notice in place:

```sql
UPDATE objectives SET status = 'paused' WHERE id = 'obj-abiozen-federal-contracts';
```

Nothing is deleted and nothing is unmetered. The harvest simply does not run, and the reason is
visible in a column rather than inferable from an absence.

### 8b. To slow it rather than stop it

Lower the ceiling. This is the "safely limits" half, and it limits by making the gate tighter —
never by removing it:

```sql
UPDATE source_connectors SET daily_call_ceiling = 100 WHERE source_key = 'sam_sgs';
```

Takes effect on the next reservation. Already-reserved allowance for the current UTC day is not
refunded, and should not be: it was spent.

### 8c. ⚠️ What NOT to do, and why each one is worse than the problem

| Tempting | What actually happens |
|---|---|
| `UPDATE source_connectors SET activated = false` | Under the new code `beginSync` refuses, so the sync record is lost — but `reserveCalls` still meters, because the budget is keyed on company, source and day rather than on a run. You lose the per-run evidence and keep the gate. It no longer restores the old behaviour, so it is not a rollback of anything; it is just a blind spot. |
| `UPDATE source_connectors SET daily_call_ceiling = NULL` | Reads like "remove the limit", and it is the single most dangerous statement on this page. It uncaps discovery against a public API with no published limit. Requests are still RECORDED, so it is not unmetered — but nothing refuses, and the first sign of trouble is SAM.gov's. |
| `DROP TABLE source_call_budget` | Discovery stops dead: `reserveCalls` throws, the job reads that as "accounting unavailable" and refuses. Then the next deploy recreates the table with the day's count at zero, which silently restores a full day's allowance that was already spent. |
| `DELETE FROM source_connectors WHERE source_key = 'sam_sgs'` | Fails on the foreign keys from `source_sync_runs` and `source_call_budget`, or, if forced, takes the entire accounting history with it. |

**The through-line: every one of these rolls back the ACCOUNTING. The thing to roll back is the
DISCOVERY.** Pausing the objective does that and costs nothing to reverse.

## 9. What this release does NOT do

- It does not change what is harvested, how often, or from where.
- It does not grant any new credential. `sam_sgs` is `auth_mode: none`.
- It does not touch `SAM_API_KEY`, which stays as configured and is not regenerated.
- It does not activate `sam_gov`, `fedconnect` or `hhs_sbcx`.
- It does not submit, send or publish anything.
