# Operational evidence — the eleven surfaces, against genuine federal solicitations

**Date:** 2026-12-06 · **Company:** ABIOZEN LLC · **Branch:** `release/rc-2026-12-06-reconciled`
**Run:** `scripts/capture-operational-evidence.js` — **34 assertions, 34 passed, 0 failed, 16
distinct surfaces, exit 0**

This is a record of the application running, not a test count. Every screenshot is a real browser
against a real server with a real login, and every one is required to differ from every other by
sha256 — because the first version of this run produced seven byte-identical screenshots and
reported them as seven surfaces.

---

## 1. What was seeded, and what is genuine about it

Two solicitations, both real, retrieved 2026-12-04 from the sam.gov SGS index and `/opps/v3`
resources through `src/lib/office/solicitation-documents-job.js`:

| | solicitation | notice id | NAICS / PSC | deadline |
|---|---|---|---|---|
| Microset | `SPMYM227Q0262` REPLICATION COMPOUND | `c283fbb4…267de` | 325998 / 6850 | 2026-12-07 |
| INTEK | `SPE4A627T226M` 68--SCALE PREVENTION COMPO | `d6fc77e4…ab89` | 325998 / 6810 | 2026-12-11 |

**The data is genuine. Its route into this database is a fixture file, not a live harvest.** Those
are different claims, so the import batch says so in its own data — the
`opportunity_import_batches_fixture_is_labelled` constraint requires the `FIXTURE:` prefix, which
puts the label in the row a reader will query rather than only in a report read once.

`content_hash` is a real sha256 of the captured source text, not a placeholder shaped to satisfy
the `^[0-9a-f]{64}$` CHECK.

**Both rows are `is_biddable = true`**, which is a generated column requiring `is_current AND
status='open' AND notice_type IN (solicitation, combined_synopsis) AND response_deadline IS NOT
NULL AND deadline_confirmed_at IS NOT NULL`. The deadline confirmation is a human control; it was
exercised through the application rather than bypassed.

## 2. The eleven surfaces

All eleven named in the directive, plus five more that carry the evidence better:

| # | directive surface | file |
|---|---|---|
| 1 | Federal Contracts | `01-prpa-tracker.png`, `09-tracker-all.png` |
| 2 | Federal Pipeline | `02-prpa-command.png` |
| 3 | Federal Workflow | `03-federal-workflow.png` |
| 4 | Opportunity detail and source evidence | `14`, `15-opportunity-detail-tracker.png`, `16-source-evidence.png` |
| 5 | Eligibility and verification gaps | `10-tracker-barred.png`, `12-workflow-gaps.png`, `13-workflow-capabilities.png` |
| 6 | Employee assignments | `07-employee-activity.png`, `11-workflow-assignments.png` |
| 7 | Supplier RFQ preparation | `06-procurement-agent.png` |
| 8 | Decision Queue | `04-decisions.png` |
| 9 | Approvals | `05-approvals.png` |
| 10 | Proposal and profitability assessment | `14-opportunity-detail-proposal.png` |
| 11 | Management briefing | `08-command-center.png` — ⚠️ **renders, but EMPTY. See §2.1.** |

16 files, 16 distinct sha256. Every request behind every surface returned < 400. No console errors.

### 2.1 ⚠️ Surface 11 is captured but NOT populated

The directive asked for screenshots demonstrating *populated* workflows. Ten of the eleven are
populated. **The management briefing is not**, and counting it as satisfied would be the kind of
claim this whole exercise exists to prevent.

What it actually shows:

> Today's briefing (7am Command Center) — *No briefing generated yet — fires daily at 7am UTC.*
> Top warm leads — *No warm leads — buyer_engagement empty.*
> Latest metrics snapshot — *No snapshot yet — midnight UTC cron writes the first row.*
> Current week team KPIs — *No KPIs assigned for this week — Monday 8am cron creates these.*

These are good empty states: each names **why** it is empty and **what** would fill it, rather than
rendering a blank panel. An honest empty state is still not a populated workflow.

**Why it is empty:** the cluster is seconds old and every one of those panels is filled by a
scheduled job — 7am briefing, midnight metrics snapshot, Monday 8am KPI cascade. None has fired in
it.

**Why it was NOT forced:** `generateDailyBriefing()` takes a `dryRun` flag, but `dryRun: true` also
skips the `ai_analyses` insert, so a dry run leaves the surface exactly as empty. A real run
inserts the row **and emails the Director**:

```js
const recipient = admin?.email || 'naren@abiozen.com';
const sent = await sendEmail({ to: recipient, subject: `Daily Briefing — …` });
```

That is an external communication and it is not authorized. `RESEND_API_KEY` is absent here so the
send would probably fail — but **"it will be refused anyway" is a prediction, not a safeguard**,
and the one run where the guard does not fire is the run nobody is expecting. The function was not
called.

**What would populate it honestly:** an instance that has been up across a 7am CST boundary, or a
run on an environment where the briefing email is authorized. Both are owner actions.

⚠️ One detail not glossed: this capture reported **exactly 1276 characters** — the same number every
page reported during the byte-identical-screenshot bug. It is a coincidence here (its sha256 differs
from all fifteen others, and the image plainly shows the Command Center), but it was checked rather
than assumed, because that number is what gave the earlier bug away.

## 3. Counters reconcile with their underlying records

Measured at three layers, which is the point — a counter that agrees with itself proves nothing:

- **SQL** `count(*) WHERE company_id AND is_current AND status='open'` = **2**
- **API** `/prpa/tracker/opportunities` returned **2**
- **UI** the board's own tabs: **Worth working 1 · Barred 1 · All 2**, and `1 + 1 = 2` asserted as a
  partition, so a row counted twice or not at all fails

The board also states its own arithmetic on screen: *"Harvested 2 · shown 2 · filtered out 0 ·
horizon 90 days."*

### A correction to my own check, worth recording

My first version required **both** solicitations on the tracker's default tab and reported a FAIL.
The application was right and the assertion was wrong: the default tab is `work` — "Worth working"
— defined as `rows.filter(r => !r.ranking.bars.length)`, so a barred opportunity is *deliberately*
absent. I had encoded an expectation the product never made. The capture now takes the `all` tab
(both present) and the `barred` tab (the bar stated), which is better evidence than the original
assertion could ever have been, because it shows the filter working instead of assuming it is not
there.

## 4. What the application refuses to claim

This is the part worth reading. On screen, unprompted:

- **"DEVELOPMENT DATASET — real SAM.gov records, harvested once, NOT a live feed."** With the
  freshness attached: *"harvested 30 day(s) ago and have NOT been refreshed since. Deadlines shown
  may already have passed."* And the coverage limitation: *"refresh: manual only — there is no
  scheduled or background harvest, by design."*
- **"THE CAPABILITY REGISTRY IS EMPTY — Abiozen holds zero verified capabilities, so nothing on
  this board can be QUALIFIED and every feasibility verdict is UNPROVEN at best. That is the
  truthful state of the registry, not a loading error."**
- On the Microset detail, **nine fulfilment checks**, each `UNKNOWN` or `OK` *with its reason*:
  - *distributor authorization* — "no authorised-distribution clause was found in the notice text.
    **That is the absence of a clause, not permission.**"
  - *minimum order quantity* — "no quantities stated in the notice, and no supplier MOQ on record —
    **neither side of the comparison exists**"
  - *fulfilment lead time* — "**This is NOT urgency** — an unstated delivery window is unread, not
    immediate"
  - *estimated gross margin* — "the landed cost is incomplete — missing: unit_cost, quantity,
    freight … A margin from a partial cost overstates profitability, because every omitted
    component is a cost that was not subtracted — **so no number is returned**"

That last one is the profitability assessment declining to produce a figure it cannot support.

### The quantities are on screen, from the source

The Microset detail renders **"FROM THE NOTICE"** verbatim:

> Section B - Supplies or Services & Prices or Costs … Quantity Unit **32 Each 250 Each**
> REPLICATION COMPOUND 101TH CARTRIDGE 101TH (265ML) BLACK HAZARDOUS MATERIAL AND MATERIAL SAFETY
> DATA SHEETS TO BE SUPPLIED BY THE CONTRACTOR … **REQUEST 15 MONTHS MINIMUM SHELF LIFE REMAINING**

**32 and 250** — the exact quantities whose fabricated replacements (4 and 2) were caught on
2026-12-05. The figures now come from the notice text and are visible beside the record.

And the INTEK bar, derived from its genuine notice text rather than asserted:

> approved_source_restriction: award is restricted to approved sources (1UHZ1, 1WAH6). Abiozen is
> not a listed source and no traceable supply of a listed source's part is on record

## 5. Source liveness — and an important limit on this evidence

The run reports, per connector: last successful synchronisation, freshness, and the five run
statuses **counted separately** — `completed`, `failed`, `ceiling_reached`, `refused`, `running`.
They are not the same event: `ceiling_reached` is the call budget working, `refused` is a guard
working, and only `failed` is a fault. Collapsing them into one "failures" number would report two
correct behaviours as faults, which is how a working control ends up removed.

The rule the directive states is enforced: **a connector with zero completed runs is reported
CONFIGURED, NOT LIVE regardless of its `activated` flag.** In this run all seven read that way —
`fedconnect`, `grants_gov`, `hhs_sbcx`, `manual`, `sam_gov`, `sam_sgs`, `usaspending`.

⚠️ **That says nothing about production.** This is a throwaway cluster built from empty seconds
earlier, so it has no run history by construction. The evidence here is that *the rule works*, not
that production's sources are dead. **Running the same report against production is a Railway task
and is on the owner checklist.** Reporting these seven as production's state would be the error
this whole exercise exists to avoid.

One thing the fresh cluster does show truthfully: six of the seven carry **no daily call ceiling**,
and a NULL ceiling now makes the harvest refuse rather than run unmetered. `sam_sgs` carries 900.

## 6. Defects this run found

### 6.1 FIXED — `GET /api/users` 500s on every freshly provisioned database

```
500 GET /api/users — {"error":"column u.invited_products does not exist"}
```

`invited_products` is read at `src/api/routes.js:401` and written by the invite path, and **no DDL
anywhere in `src/lib/` created it.** Production has the column because somebody added it by hand;
this repo has no numbered migration scheme to notice the difference. So production worked and every
new environment did not.

**This is a blocker for Track A item 6 specifically**, because staging commissioning is the one
place a database is built from empty.

Fixed additively and idempotently in `src/lib/db.js` (`ALTER TABLE users ADD COLUMN IF NOT EXISTS
invited_products TEXT[]`) — a no-op on production, where the column already exists.

**And generalised, because one missing column is an incident and a column the application reads
that the schema never creates is a class.** `scripts/check-users-column-drift-db.js` is now a gate
step: it compares every `u.<column>` the API selects against `information_schema` on the built
table. It reads the built schema rather than parsing the DDL, because a parse would agree with the
DDL by construction. Measured result: **`invited_products` was the only genuine drift**; the other
seven columns referenced in unaliased statements (`invited_partner_id`, `partner_id`,
`invite_token`, `joined_at`, `github_username`, `whatsapp_number`, `excluded_from_scoring`) all
exist.

### 6.2 REPORTED, not fixed — `prpaDocuments` has no null guard

`window.prpaDocuments(id)` writes into `document.getElementById('prpa-docs').innerHTML` with no
guard, and `#prpa-docs` exists only inside an opened detail panel. Called before the detail is
open it throws an **uncaught** `Cannot set properties of null (setting 'innerHTML')` rather than
failing gracefully.

Non-fatal — the surface is only reachable from a row that is already open — but an uncaught error
in an inline script is the 2026-09-30 outage class, so it belongs in the record. Not fixed, because
the freeze is for reconciliation and the fix is cosmetic; it is a one-line guard when the freeze
lifts.

### 6.3 REPORTED — a confidence rendered to sixteen digits

The Microset detail shows `Feasibility UNPROVEN (confidence 0.1111111111111116)`. A float artifact
reaching the screen. Cosmetic, and in a surface whose whole purpose is to be careful about what it
claims, so worth a round.

### 6.4 NOT A DEFECT — an audited fixture cannot be fully deleted

Cleanup was refused:

```
opportunity_audit_events is append-only: an audit event may not be altered or deleted
```

A database trigger enforces it, with the schema's own reason attached: *"an audit trail that can be
edited is a record of what somebody wanted the history to look like."* Opening the fixture made the
application write audit rows, so its delete is refused, and the import batch's delete is then
refused in turn. **Two correct refusals.**

The run now handles this without weakening anything: a surviving row is tolerated **only** when an
append-only audit event is verified to reference it, by querying for the event rather than
inferring it from the delete having failed. Anything else surviving still fails. The real isolation
is the disposable cluster, which is destroyed with the process — cleanup inside the run is
belt-and-braces.

## 7. What this run does NOT establish

Stated plainly, because the directive asked for operational evidence and these are the parts that
are not yet evidence:

- **No naturally scheduled autonomous procurement cycle has been demonstrated.** The gate exercises
  the lifecycle to approval readiness with every named control, but that is a *driven* run, not one
  a scheduler started on its own. Assignment, acknowledgment, completion, escalation, management
  reporting and recovery across a naturally fired cycle remain undemonstrated.
- **ABIOZEN's SAM registration is NOT verified here.** `sam.gov/api/prod/entity-information/v3/
  entities` is reachable from this sandbox and returned a structured
  `API_KEY_MISSING` — so the endpoint exists and only the key is absent. `SAM_API_KEY` lives in
  Railway. Copying the UEI, CAGE and expiry from the project notes into this report would be
  *recording* unverified figures as evidence, which is the fabrication the directive prohibits, so
  they are deliberately not restated here. ⚠️ Separately: the registration expiry carried in the
  project notes falls **24 days from today**, which is worth checking on its own merits whatever
  the verification route.
- **Nothing has been deployed to staging**, and the database security verification, restricted
  runtime permissions, backup validation and migration credential isolation all require Railway.
- **This is a disposable cluster, not production.** Every number above describes the release
  candidate's behaviour, not production's state.

## 8. Correction to my own earlier note

An earlier draft of the capture carried a comment asserting that this sandbox could not reach
sam.gov, on the strength of `api.sam.gov` returning zero-byte 404s. **That was wrong and the run
disproved it**: `/prpa/tracker/opportunities/:id/documents` fetched the attachment index **live
from sam.gov** and returned **4 attachments** for notice `c283fbb4…267de`. `api.sam.gov` and
`sam.gov` are different hosts and only the former is unreachable. The comment was removed rather
than left to mislead the next reader.
