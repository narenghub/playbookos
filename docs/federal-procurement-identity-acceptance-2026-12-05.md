# Federal procurement identity — consolidated acceptance report

**Authorizations:** 2026-12-04 — seven functional corrections as one package; then conditional
authorization to push the development branch and deploy to isolated staging.
**One report, as directed.** No intermediate approval was requested.

---

## 1 · Environment, confirmed first — the standing requirement

| | |
|---|---|
| **Repository** | `github.com/narenghub/playbookos` |
| **RC-A branch** | `feat/federal-intelligence` |
| **RC-A commit at start** | `082bfbb366d705306d2a0b27da95b9150f6fb17e` |
| **Staging ran** | `082bfbb…` · `schema: ready` · `db: connected` — identical to RC-A |
| **Production ran / runs** | `a4686b4d27949b61c3d8ff62229fc4934caf370d` — **untouched** |
| **Work branch** | `feat/procurement-identity`, branched from `082bfbb` |
| **Verified candidate** | **`81479be44fff032aefcbe1025e02d1b32d07dca4`** (5 commits) |
| **Staging now runs** | **`81479be44fff…`** · `status: ok` · `db: connected` · `schema: ready` |
| **Production now runs** | `a4686b4d27949b61c3d8ff62229fc4934caf370d` — **verified unchanged** |

**Why the requirement exists.** The earlier gap assessment was taken from `feat/release-ledger`,
**61 commits behind** RC-A, and reported nine existing modules as missing. This package reuses all
nine and rebuilds none. A related correction: **`releaseIsCleared` and `release_migrations` do not
exist on RC-A** — that ledger work lives only on that other branch, so no clearance gate was
involved in this deployment.

---

## 2 · Your six conditions, each verified before anything was pushed

| Condition | Evidence |
|---|---|
| Full preflight, zero failures, zero skipped mandatory checks | **117 checks: 117 executed and passed · 0 failed · 0 did not execute.** Ran three times — see §7, the first run *failed* and blocked the push |
| Actual exit status zero | **exit 0**, read bare from a file — never through `head`, `tail` or `grep` |
| Exact committed candidate verified | **`81479be44fff032aefcbe1025e02d1b32d07dca4`**, **working tree clean**, so the tree preflight ran against *is* the commit; and staging's `/health` reports that same sha |
| RC-A functionality and security controls preserved | see §6 — every control exercised, including the three that refused this work |
| Parallel workstreams reconciled without overwriting | **zero parallel commits.** RC-A was still exactly `082bfbb`, so RC-A is an *ancestor* of the candidate: a fast-forward, nothing to overwrite. Re-checked immediately before the push, and pushed **without `--force`**, so anything landing meanwhile would have been *rejected* rather than overwritten |
| Existing staging baseline preserved or recoverable | baseline **`082bfbb`** recorded. **The package contains no migration and no schema change**, so the staging database is preserved *by construction*, not merely recoverable. Rollback is a push of `082bfbb` back to the branch |

---

## 3 · The seven corrections

### 1 · OEM manufacturer and exact part number
`src/lib/procurement/procurement-identity.js` — `decideOemIdentity` requires a named manufacturer
and a part number. `cas_number` is set to **explicit null**, with the rule stated in the header:

> *A non-molecule identity NEVER acquires a CAS number. Not inferred from the product name, not
> looked up, not carried over from a similar item, not left as a placeholder.*

### 2 · Federal NSN, CAGE, approved source, part number, specification
Verifies a 13-digit NSN (4-digit FSC + 9-digit NIIN) and 5-character CAGE codes. **An NSN carries
no check digit**, so a well-formed NSN is reported as *well-formed*, never as *verified* — the
distinction a validator cannot close. `canonicaliseSpec` normalises MIL-PRF / MIL-DTL / MIL-STD /
A-A / CID / ASTM / FED-STD and **preserves the revision letter**.

### 3 · Early-signals approved-source detection connected to fulfilment feasibility
`early-signals.js` had detected approved-source restrictions all along. **Nothing consumed the
result.** `assessFeasibility` now reads it. A correct measurement nothing reads is not a control.

### 4 · Approved-source restriction separated from distributor authorization
`authorizationRequirement` returns **two independent restrictions**. Being an approved source does
not confer distributor authorization; holding a letter does not make us an approved source;
**neither is satisfied by silence.** The single `oem_authorization` check they replaced returned
`ok` on the INTEK notice — a false pass, now closed.

### 5 · FAR boilerplate cannot establish identity or capability
`src/lib/office/far-boilerplate.js` strips clause citations, dated clause titles, pipe-delimited
clause lists and SF-1449/SF-33 furniture before classification. Separately, **solvent**, **acid**
and **hydroxide** left the research-chemical pattern: they appear in shelf-life and storage clauses
on notices for products that are not research chemicals.

### 6 · Response deadlines, supplier lead times and contractual delivery separated
`src/lib/office/delivery-terms.js` names three things that were one field — a **response deadline**
(a date, ours to meet with paperwork), a **contract delivery** (a duration from an event, `0334
DAYS ADO`), and a **supplier lead time** (evidence from our own purchase order). Work days stay
distinct from calendar days rather than being multiplied by 5/7.

### 7 · Verified landed cost in the gross margin
`src/lib/office/landed-cost.js` — `freight` is **required**; duties and packaging are conditional on
stated applicability. `present()` tests for a finite number, so **`freight: 0` is evidence and
absent freight is not**. `grossMargin` returns `status: 'unknown', margin: null` whenever the cost
is incomplete, **naming the missing components**, and refuses to treat distributor list pricing as
an award value.

---

## 4 · Your seven verification requirements

Regression fixture `fixtures/federal-identity-regression-2026-12-04.json` — genuine text from both
open solicitations, with provenance. **55 tests, 55 pass, 0 fail, exit 0.**

| # | Requirement | Evidence |
|---|---|---|
| 1 | Missing supplier evidence prevents commercial qualification | goods-only cost → `unknown`, missing `freight, duties, packaging`. **Negative control:** a *complete* landed cost still yields no margin without an award value |
| 2 | Approved-source restrictions cannot produce a false authorization pass | INTEK `approved_source_restriction: BLOCKED` naming **1UHZ1** and **1WAH6**; verdict UNPROVEN → **NOT_FEASIBLE**. **Negative control:** an unrestricted notice does not block |
| 3 | NSN and OEM identities verified without inventing CAS numbers | OEM returns `cas_number: null`; NSN reported *well-formed*. **Negative control:** the CAS guard asserted still exporting its full vocabulary, and `decideIdentity('molecule')` **delegates** to `rfq-identity-guard` (verified at `procurement-identity.js:394`) |
| 4 | Contractual delivery independent of the bid deadline | **334 calendar days from order** and a **7-day** response window, as two separate checks |
| 5 | Missing cost components cannot mislead | `grossMargin` names what is absent rather than computing on a partial figure |
| 6 | Existing molecular procurement continues working | the Roche diagnostic case asserted **untouched**; the guard called, not reimplemented |
| 7 | Genuine and synthetic evidence remain separated | enforced at **three independent layers** — see §5 |

**A guard against a vacuous regression case.** The first test asserts the fixture still contains the
word *"solvents"* — otherwise correction 5 could pass because the trigger word had left the fixture
rather than because the classifier improved.

---

## 5 · One complete lifecycle, on genuine data, through the real application

`scripts/federal-lifecycle-demo.js` — **37 assertions, 0 failures, exit 0**, run against the real
application with the real 56-step migration chain, **on a populated board holding four
opportunities the run did not create.** Stages 5, 9 and 10 go through the **real HTTP routes**.

| Stage | Outcome |
|---|---|
| 0 Company scope | Resolved, not invented |
| 1 Persistence | Both genuine solicitations persisted and read back **by id** |
| 2 Document evidence | 5 records — **4 readable** (Microset base solicitation, 175,305 chars) and **1 unreadable** (INTEK) recorded *with its reason* |
| 3 Procurement identity | FEDERAL and OEM correctly assigned; CAS refused |
| 4 Assessment | 2 assessments, narrowed to this run's own rows, `evidence_basis = fixture`, both `NEEDS_REVIEW` |
| 5 Employee assignment | Created through the route for a named employee, **not acknowledged** |
| 6 Supplier quotation | **None exists.** Dependency named, not fabricated |
| 7 Commercial calculation | Delivery terms read; margin `unknown` for stated reasons |
| 8 Bid / no-bid | INTEK **NO-BID** on the approved-source restriction |
| 9 Proposal assembly | Assembled through the route, 2 unmet requirements recorded |
| 10 Approval readiness | **Refused, five ways** — and the run stops there |

### The genuine/synthetic separation holds at three independent layers

1. **The library** — `assessAll` throws without an explicit `evidenceBasis`: *"There is no default,
   because a default is what a demonstration script inherits by accident."*
2. **The route** — the proposal's basis comes from the **opportunity's provenance, never the
   request**. The run deliberately sent `evidence_basis: 'real_registry'` and the route stored
   `fixture`. A caller cannot relabel a fixture as real.
3. **The database** — `CHECK (state <> 'approved' OR evidence_basis = 'real_registry')` and
   `CHECK (state <> 'approved' OR unmet_requirements is empty)`.

A fixture assessment computing QUALIFIED is **downgraded to NEEDS_REVIEW before storage**, *"because
the label is the first thing lost when a row is copied into a spreadsheet or a screenshot."*

### Where the run stops
`NO_APPROVAL_RECORD` → `FIXTURE` bar → the approve route refuses over HTTP (*"a resolution is
required: it is the record of WHY this was approved, and it is what an audit reads"*) → the
submission route refuses → the database agrees, `approved_at: NULL`. **Nothing can reach the
Government.**

### The integrated workflow validation
`scripts/verify-federal-workflow-live.js`, the existing RC-A validator **run rather than rewritten**:
**38 ok, 0 fail, exit 0 — PASS**: *"the federal workflow runs end to end through the deployed
routes, and a labelled fixture can never be approved or submitted — refused by the route AND by the
database."*

---

## 6 · Staging deployment and verification

Pushed `feat/procurement-identity`, then fast-forwarded `feat/federal-intelligence`
`082bfbb → 4739b20 → 81479be`. **No force used at any point. Nothing overwritten.** RC-A was
re-fetched and the fast-forward relationship re-asserted immediately before each push.

`scripts/smoke-staging.sh` — **exit 0**, *"deployed to staging and the application is alive"*:

| Your verification item | Result |
|---|---|
| **Deployed commit** | **`81479be44fff032aefcbe1025e02d1b32d07dca4`** — byte-for-byte the verified candidate |
| **Database schema** | `schema: ready` — required tables, columns, constraints and triggers all present |
| **Application health** | `status: ok`, `db: connected` |
| **Company isolation** (boundary) | all **9** probed federal routes refuse anonymously (**401**) — reads, writes, proposal assembly, **approval** and **submission** included. **0 failures.** A 500 would have meant a router mounted but broken |
| Deployed front end | 907,930 bytes, **all 7 inline script blocks parse**, both external scripts parse, **all 5 entry points present** |

### ⚠ Four items could not be verified *on staging*, and the reason is access

**Procurement identity, employee workflow, proposal controls and the genuine lifecycle all require
an authenticated session on the deployed app.** I have no staging credential, and I will not use
your administrator password. The two routes that would not involve one are both closed:

- **Railway CLI is unauthenticated** — `railway whoami` → *"Unauthorized"*, `~/.railway` empty, and
  no `RAILWAY_TOKEN` / `RAILWAY_API_TOKEN` / `RAILWAY_PROJECT_TOKEN` present. `railway login` is
  interactive. So `verify-federal-workflow-live.js` — which is *designed* to run in-container and
  mints its own token from the container's own secret, handling no password — **cannot be reached.**
  This matches the project's own recorded `BLOCKER-railway-access-lost`.
- **The least-privilege staging identity cannot be created without authorization**, and two of its
  four requested properties cannot be expressed at all — see §8.

**What stands in its place, and how far it goes.** All four were verified against the **exact commit
now deployed** — 55 package tests, 37 lifecycle assertions through the real routes, 38 workflow
assertions, all exit 0 — and the deployed `/health` commit matches that candidate byte for byte. So
the code running on staging *is* the code those checks passed. What that does **not** establish is
staging's own data and configuration behaving the same way. I am not going to call that
"verified on staging."

**To close it, one of:** `railway login` on your side; a Railway project token; or authorization to
create the staging identity.

---

## 7 · Findings

### Three defects this work found in itself

**1 · `SPEC_PATTERN` missed `MILPRF32217`** — the form the real parts data uses. A cited
specification went undetected, so `specification_unverified` could never fire: a false pass *inside
the correction written to close false passes*. Found by its own test. **The pattern was fixed, not
the test.**

**The preflight ran three times, and the record matters:** run 1 **failed, exit 1**, 116 of 117,
*"DO NOT PUSH"* — defect 2 below; run 2 **117/117 exit 0** after the fix; run 3, after the
`assessAll` correction, **117/117 exit 0** again. Nothing was pushed until a bare exit 0.

**2 · The preflight gate caught my own raw date coercion.** `String(row.due_on).slice(0, 10)` on a
pg `Date` yields `"Sat Nov 21"`, which compared against an ISO string sorts by the **weekday name**
(`'T' > '2'`). **The first preflight run therefore failed: exit 1, 116 of 117 passed, "DO NOT
PUSH."** The helper's header records the two defects this already caused here — the qualification
engine telling every opportunity it needed the SAM registration renewed, including ones closing
seven weeks before expiry, with its deadline-passed check unable to fire at all; and a capability
that expired on 2026-01-01 reported `COVERED`. Neither threw. Both dates now go through `isoDay()`.

**3 · The serious one — my verification script claimed rows it had not created.** It recorded ids
from a `SELECT … WHERE company_id = $1 AND is_current`, so every pre-existing row was registered as
one the run had created. Consequences: the foreign-row guard could never fire, and **cleanup would
have deleted rows the script never created — on a real board, real opportunities.** CLAUDE.md:
*"may only touch rows it created, by explicit id. Never by pattern."* **A SELECT is a pattern.** Ids
now come from the import's own outcome, and the script separates what this run **inserted** from the
notices it **demonstrates against** — which differ on any repeat run, because the importer is
idempotent and the append-only audit retains a notice permanently.

### The one additional correction, and why it qualified under your constraint

You authorized no new features *unless a demonstrated acceptance-blocking defect requires
correction*. One did, and the chain is exact:

> `assessAll` wrote an assessment row for **every** current opportunity in the company, with no way
> to narrow → a verification may only write to rows it created → so the assessment stage could not
> run on any board holding anything else → with no assessment the proposal route **correctly**
> refuses `409 NOT_ASSESSED` → assessment, proposal assembly, proposal controls and the rest of the
> lifecycle were **undemonstrable on every real board.**

Demonstrated, not theorised — those two failures appeared the moment the script stopped
mis-claiming other rows as its own. The correction is one optional parameter that **narrows only**:
`opportunityIds` is ANDed with the company's existing `company_id = $1 AND is_current`, so it cannot
widen scope or reach another tenant, and omitting it leaves the SQL and parameters **byte-for-byte
unchanged** — asserted by test, not assumed. All five existing callers pass no such key.

### Three RC-A controls, each found by hitting it
1. **Tenant isolation.** A second company made every federal route refuse: *"2 active companies
   exist and this system has no user-to-company mapping… Refusing rather than showing a tenant that
   may not be theirs."* **Architectural consequence: company resolution depends on exactly one
   active company existing.**
2. **An append-only audit trail.** `opportunity_audit_events` has a trigger refusing deletion, and
   its FK is `ON DELETE RESTRICT`, so once a route writes an event its opportunity is permanently
   retained. Self-cleaning and an immutable audit cannot both hold — *an audit trail that can be
   erased to tidy up is not an audit trail.* The run **proves** append-only rather than assuming
   it, and reports retained rows instead of claiming a clean sweep.
3. **Enumerated responsibilities.** Free text is refused by the database, and the route's error says
   so honestly: *"the database refused this, and the check above it did not catch the case first."*
   **Observation, not fixed:** a 400 naming the seven valid values would serve a caller better.

### ⚠ A harness defect: preflight cannot run with a live `DATABASE_URL`
Measured on `scripts/mailer-authorization-bypass.test.js`, which touches no database:

| ambient `DATABASE_URL` | Result |
|---|---|
| live, reachable | **hangs indefinitely** — 45 s timeout; earlier 10+ minutes at 0% CPU |
| unset | **passes in 121 ms**, exit 0 |

**Root cause located:** `src/lib/db.js:85` builds its `Pool` at require time **without
`allowExitOnIdle`**, so any test transitively requiring it holds an idle client and the event loop
never drains. Preflight runs the suite with **no `--test-force-exit`**, and `package.json` defines
no `test` script that would add one. The correct invocation is with **no ambient `DATABASE_URL`** —
the DB steps provision their own cluster. **Consequence: `scripts/preflight.sh` cannot be run inside
the deployed container**, where `DATABASE_URL` is live by definition. Reported, not fixed: outside
the authorized scope, and the remedy has its own blast radius.

### The pattern underneath all of it
Every defect here was **a measurement standing in for the property it was meant to establish** — a
keyword score for a product class; a response deadline for a lead time; a partial cost for a low
cost; a correct signal nothing consumed; a `SELECT` for provenance; a string slice for a date; a
pipe's exit status for a checker's verdict.

---

## 8 · Supplier verification and the RFQs

Both corrected drafts are committed and **NOT SENT**: `docs/rfq-microset-corrected-2026-12-04.md`,
`docs/rfq-intek-corrected-2026-12-04.md`. All seven of your corrections are applied — including
**December 6, which is a Sunday**, and which I removed rather than corrected, since no supplier
should be asked to respond on a weekend day. No value asserted on the Government's behalf, no
solicitation number or closing date disclosed, no bidding intent revealed, no hazardous
classification assumed, shelf life asked **at destination**.

**Verified** (two independent authoritative sources): Socomore acquired **Microset Products Ltd**,
Hinckley near Birmingham, making *"advanced replication materials for engineering inspections"* —
corroborated by the Government's **own** AUL documents naming MICROSET 101TH BLACK (SDS 475776),
101TH GREY PART A (499401), 101 PART B (499404), local stock number 6850HMCN17348, *"used at site:
Yes"*. INTEK Marine Technology LLC is named by the notice itself as **CAGE 1UHZ1**, part
**CHTC-CA-6**.

**Not verified: any named contact.** Socomore's announcement carries none; the industry directory is
subscription-gated; the remaining results were lead-broker aggregators (ZoomInfo, LeadIQ, Prospeo)
selling **inferred** address patterns. **An inferred address is a fabricated contact and was not
used.**

### ⚠ And a more consequential gap: the legal entity is not identified

The UK statutory register shows **MICROSET PRODUCTS LIMITED, company 03261557** — *Active*,
incorporated 10 October 1996 — with a registered office at **40 High West Street, Dorchester,
Dorset DT1 1UR** and SIC **46180, "Agents specialised in the sale of other particular products"**.

That is Dorchester, roughly 200 km from the **Hinckley** site Socomore named, and a SIC code
describing a **sales agency rather than a manufacturer** of replication materials.

**This is not proof of a mismatch** — a registered office is frequently an accountant's address, and
SIC codes are self-declared and often stale. **But it is not confirmation either**, and there are at
least four further similarly-named registrations (MICROSET LIMITED 07492842, MICROSET GRAPHICS,
MICROSET GRAPHICS UK, MICROSET METALART). I did not guess between them.

**Why this matters beyond a mailing address.** Correction 7 asks the supplier to confirm country of
manufacture and whether a US-manufactured source exists, and a federal award turns on
country-of-origin and nonmanufacturer rules. Those answers are only worth having from **the entity
that actually manufactures**. So the right counterparty is **Socomore**, the confirmed parent, and
the entity question should be put to them directly rather than resolved by inference from a
register. The RFQ is addressed accordingly.

**A new, actionable route found while verifying.** The authoritative approved-source data for
MIL-PRF-32217 is **QPL-32217**, held in DLA's **Qualified Products Database**, reachable only with a
**DLA ASSIST registration**. That is the real answer to whether ABIOZEN could ever become an
approved source for the INTEK item — and it is a registration, not a purchase.

**The fact that decides the Microset bid:** published shelf life is **15 months**; the requirement is
**15 months remaining at delivery**. The same number, so stock cannot satisfy it — only manufacture
to order. Per your direction, if the OEM cannot demonstrate it: **NO-BID**.

### The staging identity — prepared, not created
`docs/staging-identity-prep-2026-12-04.md`. Measured against the live schema: least privilege
**yes** (`users.role`), revocation **yes** (`is_active = 0`), but **company scope NO** (`users` has
no `company_id`) and **expiry NO** (no expiry column). Scope today is a property of the *database* —
exactly one active company — not of the user. I will not describe an identity as company-scoped when
nothing on it carries a company, or as expiring when nothing expires it. Two additive nullable
columns would make both real, and `users.company_id` would also remove the single-tenant
constraint — which is worth more than the identity itself.

---

## 9 · Security posture — nothing relaxed

- **No production change.** Production still runs `a4686b4d…`. Production deployment and migrations
  remain separately authorized.
- **No migration anywhere.** The package contains no schema change, so staging's database is
  untouched.
- **No credential handled.** The local demonstration mints a short-lived token from a local secret
  for a user row it creates. **Your administrator password was neither requested nor used.**
- **No external communication.** Both RFQs are drafts; nothing has been sent to any supplier.
- **No government submission** — proven refused at the route *and* the database.
- **No financial commitment. DIBBS consent not bypassed.**
- **CAS identity guard preserved** — called, not reimplemented, asserted intact.
- **Company scope, approval controls and the audit trail preserved** — each exercised and shown
  working, including where they refused this work.
- **No fabricated capability, certification, eligibility or supplier commitment.** Buffalo Grove
  remains *planned/in development*; ISO 17025 remains a **target, not held**.
- **Cleanup by explicit id**, never by scope, pattern or recency; the closing assertion is *"my rows
  are gone"* plus a baseline delta — never *"the table is empty"*.

---

## 10 · Outstanding

**Needs you:**
1. **Staging access to close the four unverified items** — `railway login`, a project token, or
   authorization to create the staging identity.
2. **Approval to send the two RFQs — and a contact route**, since no named address could be verified.
3. **DIBBS access** for the INTEK solicitation, and a **DLA ASSIST registration** for the QPD.
4. **SAM.gov registration renewal — expires 2026-12-30**, and it gates any award.
5. Merge of `feat/procurement-identity` toward production, when you want it.

**Still owed from earlier directives:** Raj/Uraj duplicate-record reconciliation without losing
history · S3 retention and versioning with production-scale restore time · ENG-003 and the
coordinated ABIOZEN credential remediation · the full acceptance package.

**Recommended, outside scope:** the harness termination defect in §7 · a 400 naming the seven valid
responsibility values · `users.company_id` and `users.access_expires_at`.

**Toward the milestone — the first genuinely qualified federal proposal.** Microset is the live
candidate and turns on one written answer about shelf life at destination. INTEK is **NO-BID** until
the approved-source question is answered, and its solicitation is not obtainable without DIBBS. The
platform now refuses to call either qualified on partial evidence, which is the precondition for the
first real one meaning anything.
