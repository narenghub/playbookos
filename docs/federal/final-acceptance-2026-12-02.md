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
| **2** — deployed workflow verification against the actual staging commit | **done** — section 11. |
| **3** — authenticated browser validation | **done** — section 12. |
| **4** — recording the live dispositions in the application | **done** — section 13. |
| **10** — staging smoke verification, and a naturally scheduled governed harvest after the final build | **smoke done; the governed harvest is NOT yet observed** — section 14. |

The one genuinely open item is the second half of 10, and it is open for a reason that cannot be
hurried. The reservation control deployed at **00:53Z**; the last scheduled harvest ran at
**00:20Z**, thirty-three minutes earlier. The next natural fire is **03:20Z**. Running one by hand
would prove the code path and would **not** prove what item 10 asks — that the harvest the
*schedule* starts is governed. Section 14 states the measurement to take when it fires.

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

---

## 11. Item 2 — the deployed workflow verification. **DONE, exit 0.**

`scripts/verify-federal-workflow-live.js` against the deployed staging build `d42a3ae`.
**`WORKFLOW_EXIT=0`.** Every stage the directive names was exercised: assignment, acknowledgment,
verification settlement, proposal assembly, and the approval controls.

The controls, in the order they refused:

| | |
|---|---|
| `ok` | **APPROVAL IS REFUSED BECAUSE THE BASIS IS A FIXTURE** |
| `ok` | direct SQL is refused by `opportunity_proposals_fixture_can_never_be_approved` |
| `ok` | **NO submission was created anywhere** |
| `ok` | the fixture rows are retained with their audit trail |
| `ok` | the audit trail refuses deletion — append-only holds |

The second line is the one worth keeping. The refusal is not the route declining to call the
engine; it is the **database** refusing a write that reaches it, which is why bypassing the UI
does not bypass the control.

### 11a. ⚠️ A correction to my own earlier wording about fixtures and `is_biddable`

An earlier note of mine said no fixture is biddable. That is **not** the invariant, and stating it
as one would have set up the next person to treat a normal state as a defect.

Two fixtures are on staging. They differ because the verification script changed between runs:

| fixture | `deadline_confirmed_at` | `is_biddable` |
|---|---|---|
| `FIXTURE-mx6umn2t` (01:01Z) | set | **true** |
| `FIXTURE-mx6v4rpm` (01:15Z) | null | false |

`is_biddable` is a generated column, so the first is biddable because a human-confirmation column
is populated — nothing more. **The design permits this, and says so on the screen:**

> *2 FIXTURE record(s) are on this board and are labelled on every row. A fixture can be assembled
> into a proposal and can never be approved or submitted — the database refuses it, not the screen.*

So assembly is allowed and approval is refused, deliberately. I verified both fixtures render with
a `FIXTURE` badge, the title *"NOT A REAL SOLICITATION"*, and the agency *"FIXTURE AGENCY (not a
real buyer)"*; the operator-facing Federal Contracts board shows **0 fixtures in 21 rows**. I
considered mutating the older row to match the newer one and did not: it would have made the data
agree with a sentence I wrote rather than with the design.

---

## 12. Item 3 — authenticated browser validation. **DONE.**

**Your password was never requested, typed, displayed or involved.** The directive allowed a
temporary scoped account, and the safest version of one turned out to be an account that **cannot
be logged into at all**:

- created with `password_hash = NULL`, which the login path rejects as `no_password_set` — so no
  credential for it exists anywhere, for me or for anyone else;
- authenticated instead by a **25-minute server-minted token**;
- **deleted afterwards**, verified by read-back: `users` 0, `user_products` 0, and the one
  pre-existing admin account untouched.

### 12a. Least privilege first — and it refused, which is the point

The account was created `procurement_team`. From the real browser session, against the deployed
build, every federal endpoint refused it:

```
GET  /api/federal/pipeline                     -> 403
GET  /api/federal/watch-list                   -> 403
POST /api/federal/proposals/<nil>/approve      -> 403  Forbidden by product boundary
POST /api/federal/opportunities/<nil>/submissions -> 403  Forbidden by product boundary
```

That exposed a **two-gate design I had not appreciated**: role and product are separate, and
`admin` does **not** bypass the product boundary — only `super_admin` does. Role answers *what
kind of thing may you do*; product answers *whose data*. A tier granted by mistake therefore
cannot become a cross-product exposure.

So the surface was reached with the **minimum that reaches it**: role `admin`, and the single
product `abiozen` — not `super_admin`, not every product.

### 12b. What rendered

| surface | result |
|---|---|
| Session identity | *Federal Acceptance Test · federal-acceptance@abiozen.test* |
| **Federal Contracts** | live board — *last harvest 2026-12-03 00:20Z, 14 harvests on record*; 202 harvested, 21 shown |
| **Federal Workflow** | 5 Discovered · 1 Verifying · 197 Ready to assemble · 0 Assembling · **0 Awaiting approval · 0 Approved · 0 Submitted · 0 Decided** |
| **Watch list** tab | *"Early opportunities — not biddable"*, with an empty state that explains itself |
| `GET /api/federal/pipeline` | **200** — the defect section 8a records as a deployed 500 is fixed, confirmed in a browser |
| `GET /api/federal/watch-list` | 200 |

**0 Approved and 0 Submitted** is the line that answers the directive: nothing was approved and
nothing was submitted, by me or by anything else.

The registry banner states the truth plainly rather than hiding it:

> *THE CAPABILITY REGISTRY IS EMPTY. Abiozen holds zero verified capabilities, so nothing on this
> board can be QUALIFIED and every feasibility verdict is UNPROVEN at best. That is the truthful
> state of the registry, not a loading error.*

That is item 9 visible in the product: the ISO certificates exist, and until you record them with
an approval id the board refuses to claim them.

---

## 13. Item 4 — the reviewed dispositions, recorded in the application. **DONE, exit 0.**

Through the deployed review route, read back **from the database** rather than from what the route
reported:

| decision | solicitation | rationale |
|---|---|---|
| `undecided` | W911S227U0219 | 641 chars |
| `no_bid` | 36C24227R0003 | 540 chars |
| `no_bid` | SPE4A627T188G | 685 chars |
| `no_bid` | BSA478026-Solicitation | 710 chars |

```
ok   no 'bid' decision exists on this board — only no_bid and undecided
ok   no submission exists anywhere — nothing was sent
```

Your authorisation covered assessment records only, so the script contains **no `bid` decision and
no outbound client**. The route enforces the same boundary independently.

`36C25526R0066` is **absent from the board**, which is the earlier correction agreeing with itself:
it has no active solicitation, so there is nothing to record against.

---

## 14. Item 10 — smoke **done**; the governed harvest is **not yet observed**

The staging-specific smoke passed 5/5 against the deployed build: health reports the expected
commit with `schema: ready`, the deployed SPA parses, and `/api/auth/me`, `/api/federal/pipeline`
and `/api/federal/watch-list` all 401 anonymously.

The second half is not done, and the reason is a clock, not a defect:

| time (UTC) | event |
|---|---|
| **00:20:03** | scheduled `sam_sgs` harvest — `completed`, `calls=25/900`, `seen=0` |
| **00:53** | deploy: *reserve request allowance before each attempt* |
| 01:00 | deploy: *fix the 500 the deployed verification found* |
| 01:14 | deploy: *the audit trail wins, so the fixture is made unbiddable* |
| **01:28** | deploy: *record the four reviewed dispositions* — `ab9279f`, **ACTIVE** |
| **03:20** | **next natural fire — the first governed one** |

`source_call_budget` is empty, and for thirty minutes that looked like the session's recurring
defect — a control that exists but is not connected to what it governs. It is not. The deployed
`sam-sgs-job.js` **does** wire the reservation, the deployed schema knows the table, and the
harvest that ran simply predates both by thirty-three minutes.

⚠️ **I nearly reported the wrong answer here.** I first tried to date the running build from
`/proc/uptime`, which returned ninety days — the host's uptime, not the deployment's. `CLAUDE.md`
warns against exactly that, and the deploy history is the authoritative source.

### ⚠️ 03:20Z arrived, and I could not read the result

At **03:29Z** the browser bridge to the Railway console stopped responding — the extension reports
Chrome unreachable, consistent with the machine having gone to sleep at ~21:30 local. The staging
database is only reachable through that console: the `railway` CLI in my environment is
unauthenticated and I will not ask for credentials to change that, and `postgres.railway.internal`
does not resolve from outside Railway.

What I can still read, from the public endpoint, is that the app was **up across 03:20Z**:

```
/health  commit 1aa6477b…  schema ready  uptime 3908s  (container started ~02:24Z)
```

So the cron should have fired. **"Should have" is not "did", so item 10 remains unproven**, and I
am not going to write it up as satisfied on the strength of an uptime figure — which is precisely
the kind of substitution that put a ninety-day host uptime in front of me an hour earlier.

### The measurement, as one command

`scripts/verify-governed-harvest.js` now exists so this is not a pasted query at 3am:

```sh
railway ssh --service playbookos 'node /app/scripts/verify-governed-harvest.js'
# in the Railway WEB console, node is not on PATH:
#   /mise/installs/node/22.23.5/bin/node /app/scripts/verify-governed-harvest.js
```

It is **read-only and starts nothing**. A manual harvest would prove the code path and would
**not** prove item 10's actual claim — that the harvest *the schedule starts* is governed. Nothing
was run by hand.

It pairs each number with the one that interprets it, because every mistake tonight came from
reading one alone: a budget row is required only for runs after 00:53Z; `reserved` must equal or
lead `calls_made`; `records_seen` is printed beside its import batch; a missing watch type is a
note rather than a failure.

⚠️ **The preflight caught a real bug in its first draft.** I matched a budget row to a run with
`String(b.utc_day).slice(0, 10)`, which on a Postgres `Date` yields `"Wed Dec 03"` and can never
equal an ISO day — so the script would have reported *"no budget row, the control failed to
engage"* **every time, including when the control worked**. `iso-day.js` opens by documenting two
earlier defects from that same coercion; mine was the third, and the only one that would have
accused a working control of being broken.

1. a `source_sync_runs` row at ~03:20Z;
2. a **`source_call_budget` row for that UTC day** whose `reserved` is in the tens and agrees with
   that run's `calls_made` — the reservation is taken *before* each attempt, so it should equal or
   lead the count, never trail it;
3. whether any `presolicitation` / `sources_sought` rows arrive. The watch list is empty today
   because every harvest so far predates `WATCH_TYPES`. Current holdings are
   `solicitation 147`, `combined_synopsis 55` — no watch types at all.

### ⚠️ A separate finding: `source_sync_runs.records_seen` is never written

The 00:20Z run reads `calls_made=25, records_seen=0`. I began writing that up as *"twenty-five
requests returning nothing, which is not obviously healthy"*. **That was wrong, and the import
batches say so:**

```
00:20:05Z  url  rows=191  accepted=0      automated harvest
21:20:03Z  url  rows=193  accepted=0
18:20:04Z  url  rows=194  accepted=3
```

The harvest **fetched 191 notices** and accepted none because all 191 were already held. That is
correct, healthy behaviour. The run row simply does not say so.

**The cause is the defect class this whole session keeps meeting — a capability that exists and is
not connected to what it governs.** `closeSyncRecord(rec, { ok, error, log, deps, watermark,
route, freshest, q })` takes **no `stats`** and writes neither `records_seen` nor
`records_upserted`; both stay at their column DEFAULT of 0. `sync-run.js` *has* the statement that
would populate them — `SET records_seen = records_seen + $3` — and nothing on this path calls it.

Two things make this worth recording rather than shrugging at:

1. **The module contains a loud guard that reads the right number.** *"ZERO RECORDS SEEN IS A
   FAILURE, NOT AN EMPTY DAY"* closes the run `ok:false` when `stats.recordsSeen === 0`. The run
   closed `completed`, so the in-memory figure was 191 and correct. The guard is fine; **the stored
   row misreports**, and the row is what a human reads later.
2. **It produced a wrong conclusion in the only trial it has had — mine.** I nearly published
   "the harvester is spending allowance for nothing."

**Scope and severity, stated honestly.** This does **not** touch the ceiling: budgeting is
calls-based, and `calls_made=25` is correct and preserved. Item 6's "usage evidence" is request
accounting, which is intact. This is an adjacent reporting inaccuracy.

**Not fixed, deliberately.** You said not to open another development phase, and this is neither a
safety nor an accounting fault. The narrow repair is to pass `stats` into `closeSyncRecord` and
persist the two counters on every exit path, with the interrupted case covered — your call.

### Also open: one run stuck in `running`

`4c6b50dc-9314-48ea-94cb-676889b096fc`, started 2026-12-02T19:36:46Z, `finished_at` null. An
interrupted run leaves exactly the row the design intends — *"a harvest that dies mid-flight leaves
a 'running' row somebody can find"* — but nothing ever closes it, and `dayBudget` sums
`source_sync_runs`, so its single charged call counts against the day forever. One call, so the
effect is negligible today; a sweep that closes abandoned runs would stop it accumulating.
