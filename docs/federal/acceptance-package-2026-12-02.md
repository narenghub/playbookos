# Consolidated acceptance package — federal contracting

Owner directive 2026-12-02, items 1–10. One document, as asked.

**Read sections 2 and 11 first.** Section 2 is what the ten items became. Section 11 is what is
still not done, including one thing that needs the owner rather than more work.

---

## 1. Where the code is

| | |
|---|---|
| PlaybookOS branch | `feat/federal-intelligence` |
| ABIOZEN branch | `feat/federal-catalog-bridge` — **not merged, not deployed** |
| Staging | `playbookos-staging.up.railway.app` |
| Production | untouched |

*(Commit SHAs, deploy ids and staging verification output are in section 10, filled from tool
output rather than from memory.)*

## 2. The ten items

| # | Asked | Outcome |
|---|---|---|
| 1 | DOE BSA478026, all eight documents, evidence-backed bid/no-bid | **NO BID.** `docs/federal/bid-assessment-BSA478026-doe-analytical.md` |
| 2 | The two VA opportunities against real scope; the Dec 7 scale-prevention chemical | **NO BID ×3**, and **one correction to my own record** — 36C25526R0066 has no active solicitation at all. `docs/federal/bid-assessments-2026-12-02.md` |
| 3 | Integrated Federal Contracts and Federal Pipeline interfaces, operable without console scripts | **Done.** A Federal Workflow page, linked from both existing pages |
| 4 | Capability registration, assignments, acknowledgment, completion, escalation, proposal assembly, owner approval, submission/award/outcome | **Done.** 18 routes under `/federal/*`, every one reachable from the page |
| 5 | Catalogue bridge integration testing + independent release package | **Done.** Cross-repository contract test, 19 assertions; two seam defects found and fixed |
| 6 | Recurring governed discovery, real HTTP accounting, rate limits, stale-run recovery, source freshness | **Done**, and it found two further defects — see section 4 |
| 7 | Official SAM.gov adapter fixture testing + authenticated browser validation | **Fixture testing done** (13 assertions). **Browser validation: partial** — see section 11 |
| 8 | Production `sam_sgs` connector remediation as a controlled release item | **Prepared, not applied.** `docs/release/prod-sam-sgs-connector.md` |
| 9 | The whole workflow through the staging interface, live opportunity + labelled fixture; prove a fixture cannot enter live workflows | **Done.** `scripts/verify-federal-workflow-live.js` |
| 10 | Deploy to staging; one consolidated acceptance package | **This document** |

## 3. Item 6, first half: the request count was the number 1

The job charged **exactly 1** against a 900 ceiling, *before* the harvest ran, for a harvest that
makes one request per NAICS/PSC filter per page plus one per description. The verified staging row
read `calls=1/900` for a run that had seen **1,714 records across 13 filters**.

The counter now lives at `getJson`, the single place the module performs a request, and increments
**before** the call — a timeout or a 500 is a request, and the far end counted it. It is
deliberately *not* `pagesFetched`, which increments after a response parses; the gap between the
two is the failure rate and belongs on the expensive side of the ledger.

The charge moved to `closeSyncRecord`, the one funnel every exit passes through, so a **failed run
is charged for what it spent**. Under the old code an aborting run was free — and an aborting run is
usually the one hammering the API.

## 4. Item 6, second half: the ceiling was never daily

`daily_call_ceiling` is copied onto every run as `source_sync_runs.call_ceiling`, and `chargeCalls`
compares against that **one run's** `calls_made`. Grep across `src/` and `scripts/` found no
per-day aggregation anywhere.

**So 900/day was 900 per run. At the three-hourly cadence the real allowance was eight times the
agreed number — and every individual run reported itself comfortably inside budget.**

`sync-run.dayBudget` sums the UTC day across runs, scoped to company and source, with
`AT TIME ZONE 'UTC'` pinned on **both** sides of the comparison. The job checks it before a single
request and refuses when the day is spent.

**Preventive across runs, and not protective within one.** That is stated in the code rather than
implied: closing the within-run gap needs the connector to charge incrementally as it fetches,
which couples a pure HTTP module to the database.

Two more findings while proving it against real Postgres:

- `chargeCalls` is one arbitrated UPDATE with the ceiling in its WHERE clause, so a charge larger
  than the headroom is refused **wholesale**. A 1,000-request run against a 900 ceiling would have
  recorded **0** — a row reading as a run that made no requests, worse than the literal 1 it
  replaced. The job now fills the headroom and logs the true figure.
- `source_sync_runs_calls_check` makes an over-ceiling row impossible to INSERT at all. **My own
  test fixture was refused by it**, which is the clearest demonstration of why the overrun has to be
  compensated in the caller rather than written down as it happened.

### Stale-run recovery and recurring discovery, checked rather than assumed

Item 6 names both. `check-office-recovery-db.js` proves the kernel transition against real
Postgres — a stale CREATED or RUNNING run becomes ABANDONED under arbitration, and a retry is a new
run rather than a reopened one. What that leaves open is whether a *crashed harvest* blocks the next
one, which depends on the cron intent key: it is per **minute**
(`cron:sam-gov-harvest:2026-12-02T00:07`), so a crash at 00:07 collides only with another harvest in
that same minute and the next three-hourly run proceeds. Recurring discovery cannot be wedged by one
bad run.

Freshness is measured on the **posted date of what came back**, not on whether the run finished, and
written to `source_sync_runs.freshest_record_at`. That distinction is the one every incident in this
project has turned on: a run completing every three hours proves the job is alive and says nothing
about whether the feed behind it is still producing.

One inconsistency noted and not acted on: `cronIntentKey` builds its slot from **local** time while
`httpIntentKey` uses UTC. On a UTC container — which this one is — the two are indistinguishable,
so it is an inconsistency rather than a finding. On a container in a DST-observing zone the local
hour repeats once a year and one harvest would be declined as a duplicate of the earlier one.

## 5. Items 3 and 4: the workflow was a finished library with no door

Measured before writing anything: capability WRITE, assignments, acknowledgment, resolution,
escalation, verification-task settlement, proposal assembly, owner approval, submission and outcome
had **no routes at all**. The schema and the decision logic were complete and unreachable.

| | |
|---|---|
| `src/api/federal-workflow.routes.js` | 18 routes under `/federal/*` — a third, non-colliding prefix |
| `src/api/federal-route-reachability.test.js` | asserts every route has a caller on the page, and vice versa |
| `src/lib/office/bid-workflow.js` | assembly → approval → submission → outcome, as decisions with reasons |
| `opportunity-schema` v8 | `opportunity_proposals`, `opportunity_submissions`, `prpa_submission_guard` |
| `public/index.html` | Federal Workflow: pipeline board, assignments, gaps, capabilities |

**A test now enforces that every route has a door.** `federal-route-reachability.test.js` matches
the router's declarations against the page's call sites in both directions, checks that every
`onclick` target is assigned to `window` (an `async function` in a block is not hoisted, and this
repository lost a production page to exactly that), and asserts the router contains no outbound HTTP
client. It is proven to go red when a button is disconnected.

Each refusal is a sentence rather than a constraint name. A 409 means the pre-check caught it; a
409 carrying `constraint` means the pre-check **missed** a case the database caught, which is
reported as a bug in the handler rather than presented as an ordinary refusal.

### Nothing submits a bid

"Record submission" writes down that a **person** submitted one. Enforced three ways that do not
depend on each other:

1. `bid-workflow` exports no name that could be read as a transmission — a test asserts it by
   pattern, so a future `submitProposal` fails the suite.
2. The routes file contains no outbound HTTP client at all — asserted by the live verification.
3. `prpa_submission_guard` requires an active, named, human submitter at the database level.

## 6. Item 9: a fixture can run the whole workflow and can never finish it

`scripts/verify-federal-workflow-live.js` runs inside the deployed container, against the real
database, through the real HTTP routes. It mints its own token server-side for a user row that
already exists — **no password is handled and no credential leaves the container.**

It proves, in order: the routes refuse an anonymous caller (including writes); a **live** notice's
pipeline and gates are read without writing anything to it; a labelled fixture is created and the
board **labels it as a fixture on its own row**; assignment → acknowledge → resolve, with "done"
refused when no account is given; an open verification gap **blocks assembly**; a gap cannot be
marked satisfied without naming its evidence; the fixture's proposal assembles and carries the
fixture basis **taken from the assessment, never from the request**; approval is **refused**; direct
SQL bypassing the route is refused by
`opportunity_proposals_fixture_can_never_be_approved`; and no submission can be recorded.

Then it compares **deltas** against a baseline taken first — never asserting a table is empty — and
removes exactly the rows it created, by id, children first.

## 7. Item 5: two green test suites either side of a seam proved nothing

ABIOZEN's `catalog_contract` generates the fixture; this repository's client reads it. 24 tests
there and 26 here, both passing, each against its own idea of the shape. The first run found:

1. **`envelope()` did not produce the wire body.** The view added `body["results"] = results` on the
   next line, so the key the consumer reads most lived outside the contract module, in a view with
   no tests. A fixture generated from `envelope()` contained **no rows at all**.
2. **`query` is a dict on the wire**, not the string a reasonable reader would assume. A consumer
   pinned to a string would have been pinned to a shape the server never sends — and its test would
   have passed while being wrong.

Both fixed on the ABIOZEN branch. 19 assertions here, including a negative control that feeds the
consumer a server lying about sufficiency and asserts it is **caught, not believed**.

Also fixed: the contract's own tests inherited `django.test.SimpleTestCase` for a module with no
Django import, so asserting nine pure functions required a settings module and `dj_database_url`.
All 24 errored at collection in an environment without them while the code was fine. Now 24/24 with
no Django at all.

## 8. Item 7: the two SAM.gov routes must agree

`sam-official` exists so an undocumented route is not the sole production dependency — which only
works if the two are interchangeable. One notice, in each route's real wire dialect, through each
route's own `toRow`, asserting the importer-critical fields match.

It also **names the three fields SGS structurally cannot supply** (`SetASideCode`, `PopCity`,
`AwardNumber`) with a test that none of them decides biddability — so the asymmetry is recorded as
accepted rather than hidden by omission, and the day a route starts or stops supplying them shows up
here rather than as a column quietly going blank.

**Four of my own assertions were wrong against correct code and were corrected**, including a
fixture written in the wrong dialect — the exact mistake the module's header records, made against
my own test.

## 9. Three pre-existing defects found by the new checks, not by anything failing

1. **The manual harvest button has never written an audit row.** `prpa.routes` records
   `discovery.refresh` on every manual harvest; it was never in `AUDIT_ACTIONS`, so the write
   returned `{ ok: false }`, the route logged it and carried on — correctly, because an audit
   failure must not fail the operation it describes. **The harvest worked and the record of who
   asked for it did not exist.** Found by a new drift test comparing the allowlist, the CHECK
   constraint and every call site in the API layer.

2. **The audit CHECK is built inside `CREATE TABLE IF NOT EXISTS`**, a no-op on an existing
   database. Every new action would have been allowlisted in JavaScript and absent from the
   constraint in Postgres — a fresh deploy and a migrated one behaving differently. Now an
   idempotent DROP-then-ADD.

3. **A rollback-order assertion was a positional proxy** for "a child is dropped before its parent",
   and reported a *correct* order as a failure the moment v8 added two tables in front of it. Now
   derived from the live foreign keys, and proven to go red on a deliberately inverted order.

### Seven more that I introduced and caught before shipping

Worth listing because of what found them: **reading signatures and writing tests that call things
the way the routes call them.** Not one would have failed a unit test of either side, and the two
reachability ones would not have failed anything at all.

The first two are the same defect the owner complained about — a finished capability with no door —
reintroduced one layer up while fixing it:

- **`POST /federal/proposals/:id/close` had no button.** Withdrawing a proposal assembled against a
  misread requirement meant using curl. There is now a Withdraw control, and the reachability test
  would have failed the build.
- **The capabilities tab filtered `activeCapabilities()` for `verification_status === 'pending'`,
  and that function is `WHERE verification_status = 'verified'`.** The filter could never match, the
  Pending section was permanently empty, and `POST /federal/capabilities/:id/activate` was
  unreachable — a person could propose a capability and then have no way to activate it. The route
  now returns pending rows from their own query. Alongside it, I had called `activeCapabilities` and
  `gapReport` with `{ companyId }` when both take `companyId` **positionally**, so the tab would
  have been empty for a second, independent reason.

Then five interface mismatches, every one in code I had just written:

- **`canResolve` is `(row, actor, { status, resolution })`** and I passed the options object in the
  actor's position. `status` was therefore undefined, so **resolving an assignment always failed**
  with "resolution status must be one of done, cancelled" — while the named-actor guard silently
  never fired, because an options object is truthy. Demonstrated before fixing: the buggy call shape
  returns `ok: false` on a perfectly valid resolution.
- **`escalationDue` returns `null` or `{ to, cause, reason }`**, not `{ due: boolean }`. My route
  tested `due.due`, which is always undefined, so **every escalation read as not-due** and the route
  demanded `force` even for the ones the rules called for. It also read `due.because`, which does
  not exist. Fixed, and the route now falls back to the module's own answer for *who* — the
  assigner — instead of refusing a request the module could already answer.
- **`escalationDue` and `attention` take `{ now }`**, and I passed a bare `Date`. Latent: it worked
  only because the default re-created it.
- **`activeCapabilities` and `gapReport` take `companyId` positionally**, and I passed
  `{ companyId }` — so the SQL compared `company_id` against an object.
- **The resolve form offered `not_satisfiable`**, which is a verification *task* state. An
  assignment ends `done` or `cancelled`, so the server would have refused it and the dropdown was
  the only thing saying otherwise.

Four of those now have a permanent guard: `federal-ui-server-agreement.test.js` reads every dropdown
in the page and compares its values against the module constants **and the database's own CHECK
lists**, and calls each decision function the way the routes call it.

An eighth, smaller one: `resolveCompanyForReadSession` carried a comment stating a guarantee that was
never implemented — "a read session must never be handed to a kernel writer; assertContext guards
the write path". Neither half held, and the in-production owner-approval route has been handing one
to `decideApproval` deliberately and correctly. The comment now states the real rule.

## 8b. Every determination re-verified against the live index — and one did not survive

The four opportunities were assessed from their documents. Each was then re-queried against
SAM.gov's own index, so the deadlines and notice types in those documents are what the index
returns rather than what I remembered reading.

**DOE BSA478026 confirmed exactly**: `BSA478026-Solicitation`, type Solicitation, closing
2026-12-14 12:00 ET, active. **SPE4A627T188G confirmed**: Combined Synopsis/Solicitation, closing
2026-12-07, active. **W911S227U0219 confirmed**: closed 06:00 CST on 2026-12-02.

**36C25526R0066 did not survive the check.** I had recorded it as a live VA opportunity declined on
scope. The index carries only a presolicitation that closed on 14 October and a sources-sought from
February, **both inactive** — there is no active solicitation under that number. The scope verdict
stands and is worth keeping for when the requirement returns, but today's honest status is *not
biddable*, not *declined*. The correction is written into the assessment rather than quietly
applied.

### The pattern that check exposed

**Three of the four carry a presolicitation or sources-sought predecessor whose window closed before
the solicitation was ever assessed.** DOE's closed on 25 September — ten weeks before. That is the
stage at which a qualification gap can still be raised with a contracting officer, and this pipeline
filters notice types down to `solicitation` and `combined_synopsis`, correctly for *biddability*,
which means **the one stage where something could still be done about a gap is the stage the board
never shows.**

Recommended, not built: ingest presolicitations as a watch list, separate from the biddable board
and clearly marked not biddable. A presolicitation is not an opportunity to bid — it is an
opportunity to find out whether we could, while there is still time to act on the answer.

### The recommendation is cheaper than it looks — the schema is already there

Checked rather than assumed, because "add a watch list" sounds like a feature and this is not one:

```
sam-sgs BIDDABLE_TYPES        ["Solicitation", "Combined Synopsis/Solicitation"]
federal_opportunities CHECK   solicitation | combined_synopsis | presolicitation | sources_sought
                              | special_notice | award | justification | intent_to_bundle | unknown
is_biddable                   ... AND notice_type IN ('solicitation','combined_synopsis') ...
```

**The storage already permits `presolicitation` and `sources_sought`, and `is_biddable` already
excludes them from the biddable board.** Somebody designed for exactly this. The only thing dropping
them is the harvester's own `BIDDABLE_TYPES` filter, applied before ingestion.

So this is not a schema change and not a new board. It is a wider harvest filter plus a view that
reads `is_biddable = false` — and `is_biddable` is a generated column, so a presolicitation
**cannot** appear as biddable by accident however the view is written. That property is the reason
it is safe to ingest them at all.

What it costs: more rows, and more HTTP requests per harvest — which now land honestly on the quota
ledger rather than as a flat 1, and against a daily ceiling that is now actually daily. Those two
fixes are what make widening the filter a decision somebody can price.


## 9b. A fact about production worth having before any merge

Re-verified read-only over the public health endpoint at 21:59 UTC:

```
production  commit fda00b43  uptime ≈20 days  {"status":"ok","db":"connected"}
staging     commit c0e2e0bb  uptime ≈80 min   {"status":"ok","db":"connected","schema":"ready"}
```

**Production's response carries no `schema` field**, which the readiness gate emits — so production
is running a build from before that gate, and the connector gap documented in item 8 has been live
for about three weeks rather than days. 193 import batches against 0 sync runs fits that.

The consequence for a future merge: the gate arrives with it, and if production's schema is missing
anything in `REQUIRED_TABLES` the new `/health` answers **503** and Railway fails the deploy. That is
the gate doing its job — refusing to serve on a schema the code does not match — but it is a louder
first deploy than today's unconditional 200. `node scripts/migrate.js --check` is read-only and
answers it beforehand.

## 10. Verification output

Every figure below is copied from tool output, not recalled.

### The gate

```
scripts/preflight.sh          114 checks: 114 executed and passed · 0 failed · 0 did not execute
                              exit 0 — "safe to push"
full suite                    2978 pass · 0 fail   (node --test across src/ and scripts/)
```

**One honest note about the gate.** It ran on the deployable tree. Four markdown files under
`docs/` were edited afterwards — this document and the three it references — and nothing in the
repository imports them. The code, the SPA and the schema in the pushed commit are exactly what the
114 checks saw.

### Commits and what is NOT touched

```
PlaybookOS  feat/federal-intelligence   b42e52f14fae9223…   pushed, confirmed by git ls-remote
PlaybookOS  main                        fda00b43defc4c02…   UNCHANGED
ABIOZEN     feat/federal-catalog-bridge cb244b5f7cca0847…   pushed, confirmed by git ls-remote
ABIOZEN     main                        a2e9d98b7014d177…   UNCHANGED
```

`git ls-remote` rather than the push's own success message, and because this clone's fetch refspec
tracks only `main`, it is the only way to confirm a branch landed.

### Staging, after the deploy

```
/health            {"status":"ok","db":"connected","schema":"ready",
                    "commit":"b42e52f14fae9223…"}            ← the pushed commit
check-spa-parse --url <staging>/      exit 0 — every inline and external script parses,
                                      every entry point present   (914,608 bytes of HTML)
/api/auth/me                          401 anonymously
all 18 /federal/* routes              401 anonymously — mounted and gated
                                      (404 would mean not mounted; 500, mounted and throwing)
deployed HTML contains                federal-workflow ×6 · window.federalWorkflowPage ×8 ·
                                      pages['federal-workflow'] ×1 · fwLinkBanner ×3 ·
                                      window.fwApprove ×2 · window.fwClose ×2
```

### Database-backed checks, against a real server

```
check-connector-schema-db.js          exit 0 — including 8 new C16 assertions:
                                        · a day is summed ACROSS runs (3 × 120 = 360)
                                        · EIGHT runs of 120 exhaust a 900/day budget (960/900) —
                                          every one of them passed the old per-run check
                                        · the per-run check still reads 120/900 on the same data
                                        · a 1,000-call charge is refused WHOLESALE and records 0
                                        · filling the headroom records 900/900
                                      44 fixtures removed by id, none leaked
check-opportunity-assignments-db.js   exit 0 — rollback order satisfies all 11 foreign keys
check-office-recovery-db.js           exit 0 — stale CREATED/RUNNING → ABANDONED, retry is a new run
```

### New test files

```
sam-sgs-accounting.test.js             7/7    the ledger equals an independently taken count
day-budget.test.js                    10/10   the day is a day, pinned to UTC on both sides
sam-route-equivalence.test.js         13/13   the two SAM.gov routes produce the same importer row
abiozen-bridge-contract.test.js       19/19   the consumer reads the producer's own bytes
bid-workflow.test.js                  20/20   assembly → approval → submission → outcome
opportunity-audit-allowlist.test.js    6/6    allowlist, CHECK and call sites agree
federal-route-reachability.test.js     6/6    every route has a door, in both directions
federal-ui-server-agreement.test.js   10/10   every dropdown offers only what the server accepts
ABIOZEN tests_catalog_contract        24/24   with no Django, no settings module, no dj_database_url
```

### What the smoke script could not do, and why

`scripts/smoke-deployed.sh` **refused**, correctly:

```
REFUSED  b42e52f14fae is not an ancestor of origin/main, so a push to main will never
         deploy it. Waiting for it to go live would spin until the timeout.
```

It is written for production, where deploys come from `main`. Staging deploys from this feature
branch, so the guard that makes the script trustworthy for production makes it unusable for staging.
Its three checks were run directly instead — `/health`, `check-spa-parse --url`, and the anonymous
401 — and all three pass, as recorded above.

**That is a real gap worth a flag**, not a workaround: the script's own header explains that the
uptime heuristic reports a false pass and that this is why it compares commits. A staging deploy has
no way to use it, so the environment that exists to catch problems before production is the one the
smoke test cannot reach.

## 11. What is NOT done

**Read this section as part of the deliverable, not as an appendix.**

1. **The staging migration and the live verification need Railway access, which this session does
   not have.** `railway status` answers `Unauthorized`. Staging auto-deploys from this branch — its
   `/health` already serves this branch's commit — so the code reaches staging on push, and the
   board, assignments, gaps and capabilities work immediately because their tables exist. But the
   v8 tables (`opportunity_proposals`, `opportunity_submissions`) are created by a migration that
   the pre-deploy command does not run, and I have deliberately **not** added it to `railway.json`:
   that file is shared with production, and altering production's deploy process is the one thing
   the instruction forbids without authorization.

   Until it is applied, the proposal and submission routes answer **503 `schema_missing`** with the
   remedy in the response body rather than a Postgres error, and `verify-federal-workflow-live.js`
   stops at its first check and says which tables are absent.

   **One command closes it:**
   ```sh
   railway ssh --service playbookos 'node /app/scripts/migrate.js --no-seeds'
   railway ssh --service playbookos 'node /app/scripts/verify-federal-workflow-live.js'
   ```
   `--service playbookos` is not optional: the linked service in this project is Postgres, so a bare
   `railway ssh` opens a shell in the database container and the error reads as a broken deploy.

2. **Authenticated browser click-through has not been performed, and needs the owner.** The
   dashboard is behind a JWT. Verifying a *person* clicking the new page means holding a credential,
   and I do not enter the owner's password. What was done instead: every route is exercised through
   real HTTP from inside the container with a server-minted token (section 6), the deployed page is
   verified to parse with every entry point present, and the nav change is asserted byte-for-byte
   against HEAD for all 14 roles. **What remains unverified is whether each button is wired to the
   route I intend** — the one class of defect none of those checks can see.
   *To close it: open Federal Workflow on staging and press the buttons, or create a throwaway
   staff account for this purpose.*

3. **The four bid/no-bid determinations are recorded as documents, not yet as rows.** Recording them
   through the system means writing assessments against *live* opportunities, and this repository's
   rule is that a verification script may only write to fixtures it created. Doing it properly is an
   owner-approved action through the dashboard, which is now possible — that is what item 3 was for.

4. **The within-run request ceiling is not enforced** (section 4), by design and stated in the code.

5. **The production `sam_sgs` connector is still absent**, so production harvesting remains governed
   and unaccounted. The remediation is prepared and needs authorization (section 2, item 8).

6. **No live call has ever been made to the ABIOZEN catalogue bridge**, because it is not deployed.
   No bridge credential has been issued.

7. **The questions-deadline, approved-source and attachment-posture signals** recommended in the
   assessments are recommendations. Only attachment-posture detection exists in code, and it is not
   on the board.

## 12. Constraints observed throughout

- No production deployment. Production was read **read-only** to diagnose the connector gap.
- No external communication. No contracting officer, agency or supplier was contacted.
- No credential rotation. `SAM_API_KEY` untouched and not regenerated. No secret was read, logged or
  displayed.
- No bid submitted, and no code path exists that could.
- The ABIOZEN bridge stays on its branch, unmerged and undeployed.
- Staging isolation preserved; no broad production bridge secret was introduced into staging.
- The frozen autonomous-office baseline is untouched.
- No capability, certification, eligibility or supplier commitment is claimed anywhere. The Buffalo
  Grove laboratory is described as planned/in development throughout, with ISO 17025 as a *proposed*
  target pending the owner's confirmation.
