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

The fix meters at the single `getJson` call site and charges the true total at close, on every exit
path including failure. It is in the same change set as this document.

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

If a deploy is not wanted, the same seed can be run alone:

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

**What to look at, and what it means:**

- `calls_made` should be in the **tens**, not 1. A 1 means the accounting fix did not ship with
  this; a 0 means the charge failed and the log will carry `[QUOTA FAIL]`.
- `calls_made` close to 900 on a single run means the filter set is wider than the ceiling allows,
  and the ceiling is doing its job by telling you before SAM.gov does.
- `status = 'refused'` with a quota reason is the ceiling working, not an outage.

## 8. Rollback

Deactivating is enough and is the right rollback: it stops the metering from refusing work without
deleting the accounting history.

```sql
UPDATE source_connectors SET activated = false WHERE source_key = 'sam_sgs';
```

The harvest then returns to today's behaviour — it runs inside its `agent_run` and writes no sync
record. Do **not** delete the row: `source_sync_runs` references it, so deleting it would either
fail on the foreign key or, if forced, take the accounting history with it.

## 9. What this release does NOT do

- It does not change what is harvested, how often, or from where.
- It does not grant any new credential. `sam_sgs` is `auth_mode: none`.
- It does not touch `SAM_API_KEY`, which stays as configured and is not regenerated.
- It does not activate `sam_gov`, `fedconnect` or `hhs_sbcx`.
- It does not submit, send or publish anything.
