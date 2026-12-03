# Final operational acceptance — 2026-12-02

Against the owner's final-acceptance directive of 2026-12-02 16:11 local. The previous package
(`acceptance-package-2026-12-02.md`) answered the directive before it; this one answers the ten
items of the final-acceptance directive and supersedes nothing in it.

**The standing rule for this document: nothing is marked complete because its code exists, its
routes are mounted, or its tests pass.** Where a thing was verified, the verification and its exit
code are named. Where it was not, it says so.

---

## 1. Environment identity, confirmed before anything was written

| | |
|---|---|
| Staging URL | `https://playbookos-staging.up.railway.app` |
| Railway project / environment / service | Playbook OS · **staging** · **playbookos** |
| Container | `187598566aa5`, `/app`, node v22.23.5 |
| Focus check, run immediately before each write | `FOCUS_OK_staging SERVICE_playbookos` |
| Deployed commit before this work | `ae530ab49592…` |
| Production | **untouched** — `fda00b43`, ~20 days old, and its `/health` carries no `schema` field, so it predates the readiness gate |

The focus protocol exists because typing into this console after a page re-render previously
created two stray services. Every substantive command in this session was preceded by a screenshot,
a click into the console body, and that echo.

---

## 2. Item 1 — the v8 migrations. **DONE, exit 0.**

Applied with the narrow versioned runner, as asked, rather than the whole migration chain.

```
APPLY — 2026-12-02.opportunities.v8
missing before: opportunity_proposals, opportunity_submissions
49 statements ran
prpa_assignment_guard_trg attached exactly once
PASS  Created: opportunity_proposals, opportunity_submissions.      EXIT=0
```

The audit module is **not** applied by that runner, so it was applied separately and narrowly
through the same `applyVersioned` migrator — not by hand-written SQL:

```
APPLIED 2026-12-02.opportunity-audit.v6 — 9 statements        APPLY_EXIT=0
```

Before applying the audit module's CHECK, the existing rows were read: **0 distinct action values**,
so the new constraint validated trivially and could not fail on legacy data.

### 2a. Verification — against what the modules DECLARE, not against a list

`scripts/verify-opportunity-schema.js` parses the expectations out of the schema modules' own DDL,
so adding a column or a constraint automatically adds it to what is demanded. A hand-written list
is a second copy of the schema that drifts, and then the verifier agrees with itself while the
database disagrees with both.

```
VERSION 2026-12-02.opportunities.v8
VERSION 2026-12-02.opportunity-audit.v6
PARSED tables=11 constraints=69 indexes=16 triggers=4 functions=4
checked 11 table(s), 151 declared column(s)
checked 69 named constraint(s)
checked 16 index(es)
checked 4 trigger(s), each must be attached exactly once
checked 4 function(s)
PASS 0 declared object(s) missing                              VERIFY_EXIT=0
```

Triggers are **counted**, not merely found: a guard attached twice is a different guard.

⚠️ **The parser was itself verified before being trusted.** Its first version read the continuation
lines of multi-line CHECK clauses as columns — demanding columns named `AND` and `REFERENCES` — and
read `DROP CONSTRAINT IF EXISTS` as a constraint named `IF`. A verifier that fails against a correct
database is worse than none, so it was fixed to split on top-level commas and run with `--dry` to
prove it finds real objects.

### 2b. ⚠️ The recovery procedure is NOT the runner's `--rollback`

`migrate-opportunities.js --rollback` iterates `ROLLBACK_ORDER` doing `DROP TABLE … CASCADE` across
all ten tables in the family, **including `federal_opportunities` and the 201 real harvested
notices.** That is a correct rollback of the whole schema and a catastrophic one for an additive
migration. The recovery recorded and offered instead drops only what v8 creates:

```sql
DROP TABLE IF EXISTS opportunity_submissions;   -- its trigger goes with it
DROP TABLE IF EXISTS opportunity_proposals;
DROP FUNCTION IF EXISTS prpa_submission_guard();
```

### 2c. Data census after the migration — nothing lost

| table | rows |
|---|---|
| federal_opportunities | **201** |
| opportunity_assessments | 592 |
| opportunity_import_batches | 13 |
| opportunity_assignments / verification_tasks | 1 / 1 |
| opportunity_proposals / submissions | 0 / 0 (new) |
| opportunity_audit_events | 0 |
| verified_capabilities | 0 |
| source_sync_runs / agent_runs | 4 / 68 |

---

## 3. Two findings from that census, and neither is a defect

### 3a. `is_biddable = false` on all 201 — a human gate, working

Every one of the 201 is a `solicitation` (147) or `combined_synopsis` (54), which are the biddable
types, and 196 have a deadline in the future. Yet none is biddable. The generated column says why:

```
COALESCE((is_current AND status = 'open'
          AND notice_type = ANY (ARRAY['solicitation','combined_synopsis'])
          AND response_deadline IS NOT NULL
          AND deadline_confirmed_at IS NOT NULL), false)
```

**`deadline_confirmed_at` is set only by a person confirming the deadline against the official
notice.** That is deliberate — the deadline is the one field you cannot afford to be wrong about,
and SAM's own is ambiguous enough to carry `deadline_has_time` and `deadline_source_text` beside it.

So the honest reading is **196 live opportunities awaiting deadline confirmation**, not an empty
pipeline. The route (`POST /prpa/tracker/opportunities/:id/confirm-deadline`) and its button
(`public/index.html:3306`) both exist, so this gate has a door.

### 3b. The empty audit table corroborates a defect already found

`opportunity_audit_events` holding 0 rows across 13 import batches and 201 notices is consistent
with the `discovery.refresh` defect recorded in the previous package: the manual harvest button
wrote an audit row whose action was not in the allowlist, the write returned `{ ok: false }`, and
the route correctly carried on — because an audit failure must not fail the operation it describes.
The harvest worked; the record of who asked for it did not exist. v6 adds the action.

---

## 4. Item 6 — preventive request accounting. **DONE.**

The directive has four distinct requirements and the previous implementation satisfied one.

| requirement | before | after |
|---|---|---|
| reserve/charge **before** each attempt | counted before, **charged at close** | reserved before each attempt |
| including **retries** | a failed request was free | a retry costs allowance — the far end counted it |
| including **document retrieval** | charged with the rest, at the end | reserved per description request |
| across **concurrent** harvests | `SUM` over runs — unenforceable | one row, arbitrated by a row lock |
| missing accounting | **harvest continued unmetered** | **harvest refuses** |
| evidence for **interrupted runs** | lost — the charge never landed | kept — allowance is drawn before the attempt |

### 4a. Why a table, and not a better query

A ceiling enforced by `SUM`ming `source_sync_runs` cannot be enforced at all: the operator's manual
harvest and the three-hourly scheduled one both compute the same total, both find room, and both
proceed. `source_call_budget` holds one row per company, source and UTC day, and the ceiling is
applied by `ON CONFLICT DO UPDATE … WHERE`, which takes a row lock — so the second reservation waits
and is judged against the committed number. **One row is the only thing a database can arbitrate.**

### 4b. Proved against real Postgres, because a stub cannot show this

`scripts/check-call-budget-concurrency.js`, wired into preflight:

```
ok   50 concurrent reservations against a ceiling of 20 granted 20
ok   the other 30 were refused, not errored
ok   the ledger stores 20, matching what was granted
ok   allowance drawn by a run that never finished is still spent — no silent refund
ok   an unregistered source is refused rather than run unmetered
ok   a NULL ceiling grants — an unknown limit is not a zero limit
ok   and all 30 were still RECORDED (30) — uncapped is not unmetered
ok   negative control: a ceiling of 1 admits exactly one of two concurrent callers
ok   a first-of-the-day reservation larger than the ceiling is refused, not inserted
PASS  the daily ceiling holds across concurrent reservations           EXIT=0
```

Two stubbed callers do not contend for a row lock, so a stub test of the same function would have
passed against the broken version. **And the check was proved to go red**: with the arbitrating
`WHERE` removed it exits **1**.

⚠️ *While proving that, I read `$?` after piping the check through `tail` and briefly saw `EXIT=0`
on a failing check — the exact trap CLAUDE.md names. Re-run bare, the real exit was 1.*

### 4c. Missing accounting now refuses

`requireAccounting` makes refusal the default and forces the exemption to be written at the call
site as `allowUnmetered: true` — greppable, visible in a diff, and impossible to reach by
forgetting something. This reverses the posture that produced **193 import batches against 0 sync
runs** in production.

A NULL ceiling is treated differently and deliberately: the limit is unknown, not the accounting.
Every request is still recorded, so usage is **metered but uncapped**, and the real number can be
read off the table later.

---

## 5. Item 5 — the early-opportunity watch list. **DONE, and it costs nothing.**

### 5a. The measurement that made this cheap

`types` is **not a query parameter**. `FILTER_PARAMS` is `['naics','psc']`, and the notice-type
test happens in the loop over records **already fetched**, counted as `wrongNoticeType` and
discarded. Presolicitations and sources-sought notices have been coming down the wire all along and
being thrown away.

Measured rather than reasoned, in `sam-sgs.test.js`: the same fixture harvested narrow and wide
makes **the same number of HTTP requests** and returns 1 row versus 3.

### 5b. They cannot reach the bid board

`is_biddable` is a **generated column** whose definition excludes these notice types. The watch-list
query filters on `is_biddable = FALSE`; promoting a presolicitation would mean writing a column
Postgres computes. This is why ingesting them is safe regardless of how the view is later edited.

Spellings (`Presolicitation`, `Sources Sought`) were read out of the real fixtures, not recalled —
this module's own header records a fixture written in the wrong dialect.

### 5c. The three signals, each carrying its evidence

`src/lib/office/early-signals.js` derives them from stored text. No new column, no migration.

- **Questions deadline** — the sentence must be about questions *and* about a due date. A notice
  saying "direct questions to the CO" and then giving the closing date must not report the closing
  date as the questions deadline; there is a test for exactly that.
- **Document access** — PIEE, FedConnect, GSA eBuy, HHS SBCX. **No attachment index is `unknown`,
  never `open`**: reporting the absence of a signal as a positive signal is how W911S227U0219 read
  as workable until somebody tried to open the requirement.
- **Approved sources** — CAGE codes near an approved-source cue, requiring a digit so that five
  letter words are not read as suppliers. Evidence prefers the sentence that *names* the sources
  over the one that merely says the restriction exists.

Every one returns the text it matched. A derived date with no sentence behind it is a number
somebody has to take on trust.

Surfaced as a **Watch list** tab on the Federal Workflow page, stating once at the top that these
are not biddable.

---

## 6. Item 8 — the production release package, corrected

`docs/release/prod-sam-sgs-connector.md`. Three corrections, all of which the directive named.

1. **It now requires a schema change and says so.** `source_call_budget` ships with the accounting
   fix. A half-applied release (code without table) **stops** the harvest rather than running it
   unmetered — the designed direction, but you must know which you are looking at.
2. **The migration policy is reconciled.** The old section 6 offered the seed as a standalone
   alternative "if a deploy is not wanted", contradicting the project rule stated in the paragraph
   above it. It is now recovery-only, and it is the same idempotent function the deploy runs.
3. **The rollback no longer restores unmetered harvesting.** The old rollback deactivated the
   connector — which, under the old code, meant no sync row and a harvest that carried on. It
   read like a safe undo and was the exact state the release exists to end. The rollback is now to
   **pause the objective** (stops discovery, keeps every ledger) or **lower the ceiling** (limits
   it, by tightening the gate rather than removing it), with a table of four tempting statements
   and why each is worse than the problem.

---

## 7. Item 9 — capability registry and assessment documentation

### 7a. The rule is already enforced by the database

`verified_capabilities` carries a CHECK making `verification_status = 'verified'` unreachable
without `evidence_source`, `verified_at`, `verified_by`, `approval_id` **and** `valid_from`. That is
asserted rather than trusted, in `src/lib/procurement/capability-claims.test.js`.

### 7b. ISO 9001 and ISO/IEC 27001 — evidence named, status honest

Both are genuinely held, and the certificates are on file:

| Held | Certificate | Issuer | Valid to |
|---|---|---|---|
| ISO 9001:2015 | 300626010114 | ARS Assessment Private Limited (UAF CB-MS-3923) | 2029-06-29 |
| ISO/IEC 27001:2022 | 300626050115 | ARS Assessment Private Limited | 2029-06-29 |

The assessment documentation now cites that evidence rather than asserting the certifications bare.

⚠️ **Neither is recorded as `verified` in the registry, and I did not record them.** The evidence
exists; the **approval id does not**, and it is the owner's act. Inventing one would defeat the only
control that makes a row in that registry mean anything. See owner actions.

### 7c. ISO 17025 is a target, not an accreditation

Corrected throughout from "proposed target pending owner confirmation" to **strategic accreditation
target — not held, not applied for**. A scanner now refuses any line asserting Abiozen holds it.

⚠️ **That scanner's first version flagged five lines and all five were false positives** — comments
quoting `"We hold ISO 17025"` to explain why that sentence answers nothing, a general remark about
labs, and a fixture reading "Abiozen holds **no** ISO/IEC 17025". A scanner that cries wolf is
deleted by the first person it obstructs. It now strips quoted text, clears on negation, and
requires the subject to be us — and all six real false positives are locked in as regression cases.

### 7d. Environmental radiochemistry and proficiency programmes

Claimed at **no status at all** — not even "planned", because planned would assert a decision
nobody has made. Their feasibility is a separate question about instruments, licensing and waste
handling that has not been asked. A guard refuses any line claiming participation.

---

## 8. What my own guards caught in my work

Recorded because it is the argument for having them, and because three of the four were found by
machinery rather than by me re-reading my own diff.

| caught by | what |
|---|---|
| `schema.test.js` tenancy guard | my new table declared `company_id TEXT NOT NULL` without `REFERENCES companies(id)` — reopening the MATCH FULL evasion the kernel exists to close |
| `check-connector-schema-db.js` | `ROLLBACK_ORDER` in `migrate-connectors.js` is a **third copy** of the drop order; my table was in the other two, and the rollback failed partway on the foreign key |
| `federal-route-reachability.test.js` | my new watch-list route had **no UI call site** — a finished capability with no door, the defect class this whole week has been about |
| `route-map` completeness test | the same route was not classified in `ROUTE_PRODUCT` |
| me, reading a pipe | `$?` after `tail` reported 0 for a check that exited 1 |

For the third copy of the rollback order I added a unit-speed guard, because the only thing that
noticed was Postgres, in a check that has to start a cluster to find out. It is proved in both
directions.

---

## 8a. ⚠️ The deployed verification found a defect that 115 checks and 3,013 tests did not

Recorded in full because it is the most useful thing in this document.

`/api/federal/pipeline` returned **HTTP 500** from the deployed build. The query selected
`source_detail` from `federal_opportunities`; that column is on `opportunity_import_batches`.
Postgres answered `column "source_detail" does not exist` and the route's catch made it a 500.

**What did not catch it, and why none of them could:**

| | |
|---|---|
| `tsc` | has no opinion about the contents of a SQL string |
| `eslint` | the same |
| `federal-route-reachability.test.js` | proves the page CALLS the route, not that the route works |
| `federal-ui-server-agreement.test.js` | proves the dropdowns match the module constants |
| the full suite — 3,013 subtests | none of them executes this query |
| preflight — 115 checks | the same |

**The first thing that disagreed was a database, on a deployed build.** That is the defining
property of the class: it is RUNTIME-ONLY. For a query, compiling is not verification — the only
check that means anything is whether the columns named exist on the table named.

**Fixed** by LEFT JOINing the batch (an opportunity need not have come from one, and a row with no
batch is a live notice rather than a hidden one), and the fixture marker now reads
`opportunity_import_batches.source`, which the database constrains, rather than a string prefix.
The prefix check is kept as a second reading: on that flag a false positive is harmless and a false
negative is the whole problem.

**Guarded** by `src/api/federal-sql-columns.test.js`, which parses the SELECTs out of the federal
route files and checks every column against the schema modules' own DDL. It is conservative on
purpose — it judges qualified columns, and bare columns only in single-table queries, because a
scanner that guesses produces false positives and a scanner with false positives gets deleted by
whoever it obstructs. **Proved red against the exact defect** and green once fixed.

### 8b. And the second failure was also mine

The verification script's fixture passed `psc_code = 'A'`; the CHECK requires `^[0-9A-Z]{4}$`, so
the database refused the whole fixture. The constraint was right and the fixture was wrong —
**the third time a hand-written fixture in this repo has been corrected by a CHECK rather than by a
reader.** Corrected to `6505` (Drugs and Biologicals), a real code of the right shape.

The cleanup still worked while the harness was aborting: *"all 1 fixture row(s) removed by id, none
leaked."* That is the self-cleaning rule doing its job on the failure path, which is the path that
matters.

### 8c. A design conflict the verification exposed, and how it resolves

The second deployed run got further and hit something more interesting than a typo.

`opportunity_audit_events` is append-only — a trigger added in v6 refuses any UPDATE or DELETE —
and its foreign key to the opportunity is `ON DELETE RESTRICT`. Put together:
**once a demonstration has been audited, its fixture opportunity is permanently resident.** The
audit rows cannot be removed, and the opportunity cannot be removed while they reference it.

The cleanup tried to delete the audit rows so the opportunity could follow, and the database
refused: *"opportunity_audit_events is append-only: an audit event may not be altered or
deleted."* **The trigger was right and the cleanup was wrong.** An audit trail that can be erased
to tidy up is not an audit trail.

So two properties were in tension and only one could be kept. The resolution is not to delete the
fixture but to **make it harmless by construction**: it is now created with `deadline_confirmed_at`
NULL, so the generated column `is_biddable` is **false** and the database keeps it off the biddable
board — the same mechanism that keeps presolicitations off it. `canAssemble` needs an unexpired
deadline, not a confirmed one, so the whole workflow still runs.

That is a stronger guarantee than deleting it would have been. "The fixture was removed" depends on
the cleanup having worked; "the database will not let a fixture count as biddable" does not depend
on anything going right afterwards.

The run now asserts both: that the retained fixtures are **not biddable**, and that the audit trail
**refuses deletion** — proving the append-only guarantee rather than assuming the guarantee this
run depends on.

⚠️ **Consequence to know:** each full run leaves one labelled, non-biddable fixture opportunity and
its audit trail on staging, permanently. That is the designed cost of an append-only audit.

---

## 9. ⚠️ Not done. Stated plainly rather than softened.

Item 7 moved out of this table when it was finished; it is section 10a.

| item | state |
|---|---|
| **2** — deployed workflow verification against the actual staging commit | **not done.** Requires the deploy below to land first. |
| **3** — authenticated browser validation | **not done.** |
| **4** — recording the live dispositions in the application | **not done.** |
| **10** — staging smoke verification and a naturally scheduled governed harvest after the final build | **not done.** |

---

## 10. Owner actions — only the genuinely unavoidable

1. **Record ISO 9001 and ISO/IEC 27001 as verified capabilities.** The evidence is on file; the
   approval id is yours. The tool refuses to invent either:

   ```sh
   node scripts/record-capability.js --area cro_services --code ISO9001 \
     --name "ISO 9001:2015 quality management" --entity "Abiozen LLC" \
     --evidence-class certification \
     --evidence-source "certificate 300626010114, ARS Assessment Private Limited, UAF CB-MS-3923" \
     --valid-from 2026-06-30 --valid-to 2029-06-29 \
     --verified-by "<your name>" --approval "<your approval reference>"
   ```

   and the same for `ISO27001` / certificate `300626050115`.

2. **Confirm ISO 17025 as the accreditation target**, or name a different one. Everything in the
   DOE re-bid path depends on which, and enrolling in the proficiency programmes is the single
   action with a two-year lead time that can start before the laboratory is finished.

3. **Authorise the production connector release**, or decline it. It is prepared and not applied;
   production harvests governed and unaccounted until one or the other.

---

## 10a. Item 7 — the ABIOZEN catalogue bridge, over HTTP, under a read-only credential. **DONE.**

In `narenghub/AROS`, branch `feat/federal-catalog-bridge`, commit `07ca2e6`. **Nothing merged,
nothing deployed, the ABIOZEN production store untouched.**

The bridge was covered by a contract test that uses plain objects and no database. That is what
makes the allowlist and the evidence rules assertable — and it reaches nothing between the HTTP
request and that module: the secret check, the method check, the argument validation, the two
aggregate queries, and the mapping from Django models onto the shape `serialise` expects.

| | |
|---|---|
| Database | PostgreSQL 16.15, a **local cluster** created for the run |
| Isolation | `ABIOZEN_DATABASE_URL` — the production store — **explicitly unset on every command** |
| Records | category, product (CAS 50-78-2, status 1), warehouse, inventory row of 25 |
| Credential | generated per run, never hardcoded, never printed |

⚠️ **SQLite cannot be used.** A migration in that project contains `DO $$ … $$`, which SQLite
rejects. Anyone reaching for `USE_LOCAL_DB=true` will hit it and must not read it as a broken bridge.

**13 tests, all passing** — authentication, method, argument validation, the read itself, and the
one that matters: **a catalogue listing alone is never `evidence_sufficient`**.

**The scoped read-only credential, 11 assertions, all passing.** A dedicated role with CONNECT,
USAGE and SELECT, and deliberately no default privileges on future tables. The endpoint serves its
whole contract through it — stock and warehouse JOINs included — and **read-only is demonstrated by
attempting writes**, not inferred from the GRANTs: UPDATE, DELETE and CREATE TABLE each refused.

### ⚠️ And it found a real asymmetry across the seam

`normalise_cas` validates the CAS **format**, not the check digit. So `50-78-9` — aspirin's
`50-78-2` with one digit wrong — is well formed, matches nothing, and returns **200 with
`count: 0`**. That reads as *"we do not carry that molecule"*; the truth is *"that is not a
molecule"*. PlaybookOS validates check digits; this endpoint does not.

**Not fixed.** Changing it alters the behaviour of a bridge awaiting an independent release
decision, and this work exists to inform that decision rather than pre-empt it. It is asserted as
current behaviour so it is known rather than rediscovered, with the recommendation recorded in the
release document.

*My own first version of that test asserted a 400 and was wrong about the code. The test now says
what the endpoint actually does.*
