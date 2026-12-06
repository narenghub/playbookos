# Operational commissioning — consolidated report

**2026-12-06 · candidate `f209c7d` · gate 133/133 · ABIOZEN LLC**

Answering the six-phase directive. **The headline is in §3: four of the twenty lifecycle stages do
not exist, so Phase 3 cannot be demonstrated end to end and no quantity of simulated input would
change that.** Everything else is either verified, blocked on Railway access, or stated as unknown.

---

## PHASE 1 — LIVE ENVIRONMENT VERIFICATION

### Verified, from tool output

| | Measured |
|---|---|
| **Release candidate** | `f209c7d` on `release/rc-2026-12-05` |
| **`origin/main`** | `b0cfb93` |
| **Production deployed** | `b0cfb93f4b1e14a2b4f2f18453bb73ddda7c9c2d` — `status ok`, `db connected`, uptime 22,686 s (≈6.3 h) |
| **Staging branch** | `0aa8f61` (`feat/federal-intelligence`) |
| **Staging deployed** | `0aa8f6124700bf74128afd4b167d8768fd2dfa4e` — `status ok`, `db connected`, **`schema ready`**, uptime 87,916 s (≈24.4 h) |

**Production and staging each match their own branch**, so there is no deploy drift on either.
**Neither is on the candidate.** Staging runs the old staging branch, so the Phase 2 *"exact-candidate
deployment"* has not happened.

⚠️ **Production's `/health` has no `schema` field; staging's does.** The field postdates `b0cfb93`.
Harmless, and worth knowing before anyone treats its absence as a fault.

⚠️ **Production has moved six times** during this candidate's assembly, most recently to `b0cfb93`
(PR #14, *"the clean-up client can never send mail"*). **4 commits in `main` are not in the
candidate; 104 the other way.** They have diverged, so **the release must be a merge, never a
push** — pushing `f209c7d` would silently revert three live Gmail-credential and send-safety
commits while looking like a successful release.

### NOT verified — and I am not assuming any of it was done

The directive says *"Do not assume previously reported security actions have been completed."*
Correct, and I cannot check them. Each needs a read inside Railway:

| | Why it is unknown |
|---|---|
| Database credential rotation | A rotation is observable only against the live variables |
| Public network containment | Whether `DATABASE_PUBLIC_URL` is still reachable is a platform fact |
| Backup availability | Railway's managed backups; nothing in the repo can see them |
| Restricted runtime permissions | A property of the role the app connects as |
| **Migration-credential isolation** | The **code** half is asserted and negative-controlled: `server.js`, `src/lib/db.js` and `src/lib/core.js` do not *read* `MIGRATION_DATABASE_URL`. Whether the **runtime is handed** one is an environment fact, and production holds `DATABASE_URL` and `MIGRATION_DATABASE_URL` as literals that were **identical** when last recorded — so the separation is nominal |

**Owner action #1, and it gates Phases 2 and 5 entirely:** invite to Railway project `Playbook OS`
as **Member**, environment `staging`, services `playbookos` + Postgres. Do **not** grant the ABIOZEN
storefront project — different database, different backup identity. Full text, including the
four read-only commands that avoid granting production at all, is in
`docs/railway-access-request.md`.

---

## PHASE 2 — INTEGRATED STAGING COMMISSIONING

**BLOCKED. Nothing in this phase was executed, and none of it is reported as done.**

The seven-stage procedure is written (`docs/staging-commissioning-sequence.md`) and the candidate
passes its gate, but backup, isolated migration, exact-candidate deployment and authenticated
verification all require the access above.

**One part was done, in plan mode, as instructed.** The Director signatory authorization:

```
AUTHORIZE COMPANY PRINCIPAL  (plan only — writes nothing)
  ok    company_signatories exists
  ok    company abiozen → co-abiozen (Abiozen LLC)
  FAIL  no user row with email naren@abiozen.com (case-insensitive)
  1 failure(s) — nothing authorized.
```

Exit 1, and that refusal **is the script working**: a disposable cluster has no employee rows and it
declines to create one. On staging the plan will resolve the real row and print what it *would*
write, still writing nothing. `--apply` remains a separate decision.

---

## PHASE 3 — ⚠️ FOUR OF TWENTY STAGES DO NOT EXIST

The directive lists twenty stages. I measured each against dedicated modules and tables rather than
counting substring matches — a grep for "payment" hits 22 files and means nothing.

### What exists, and is exercised against real code

**Stages 1–15** have dedicated implementations and are exercised by
`scripts/federal-lifecycle-demo.js` against a real Postgres: **43 assertions, 0 failed, exit 0.**

Discovery (`source-sync`, `sam-sgs-job`) · document ingestion (`solicitation-documents`) ·
matching (`requirement-matching`, `opportunity-rank`) · eligibility (`opportunity-qualify`,
`business-scope`) · bid/no-bid (`bid-workflow`, `opportunity_bid_reviews`) · assignment
(`assignment-workflow`, `opportunity_assignments`) · supplier sourcing (`supplier-evidence`) ·
RFQ generation (`procurement-rfq`) · owner approval (`approval`, `office_approvals`) · supplier
response (`rfq_responses`) · landed cost + profitability (`landed-cost`) · proposal
(`opportunity_proposals`) · submission readiness (`opportunity_submissions`, `canSubmit`).

### What does not exist

| Stage | Finding |
|---|---|
| **Award tracking** | `award-comparables.js` compares **historical third-party awards for pricing**. There is no table and no module tracking *an award to ABIOZEN*. The nearest artifact, `office_outcomes`, is a run-outcome ledger (`achieved`/`partial`/`refused`/`failed`) |
| **Invoice** | **Nothing.** The word appears once in the whole `office/` tree — inside a sentence in `capability-registry.js` describing what counts as evidence. No table, no module |
| **Payment** | **Nothing.** `landed-cost.js` has an `amount_received` input to `realizedProfit()`; there is no payment record, table or processing |
| **Business memory** | **Nothing by that name.** The nearest real faculties are `office_outcomes`, the append-only `opportunity_audit_events`, and `agent_runs` |

**The UI says the same thing.** The Federal Workflow board's own stages are
*Discovered → Verifying → Ready to assemble → Assembling → Awaiting approval → Approved → Submitted
→ Decided.* It ends at **Decided**. There is no award, fulfilment, invoice or payment column, and
the board states plainly: *"Nothing here transmits a bid: 'Record submission' writes down that a
person submitted one."*

### Why labelled simulation cannot close this gap

The directive permits *"clearly labelled isolated simulation evidence"* where genuine external
responses, awards or payments do not exist. **That is the right rule and it does not apply here.**

Simulating an external *input* — a supplier's reply, an award notice — is legitimate: real code
receives it. But for these four stages **there is no receiving code.** A simulated payment would be
a row I invent in a table I invent, demonstrated by a script I write. That is not evidence of
platform capability; it is a drawing of one. It would also directly contradict *"Never manufacture
live business outcomes or represent synthetic evidence as genuine."*

**So: the conditional-positive path (INTEK) and the refusal path (Microset) can both be
demonstrated through stage 15.** Beyond that there is nothing to demonstrate until it is built —
and building it contradicts *"Stop general feature development."* **That is a decision for you, not
something to paper over.**

### The two opportunities, as the Government states them

**Verified before proceeding, per the directive.** Source: `fixtures/federal-identity-regression-2026-12-04.json`,
genuine SF-1449 and notice text with recorded provenance.

| | INTEK | Microset |
|---|---|---|
| Solicitation | `SPE4A627T226M` | `SPMYM227Q0262` |
| Quantity | **`Line 0001 Qty 427 UI BX`** — verbatim | **`32 Each`** (0001, 265 ml BLACK) · **`250 Each`** (0002, 50 ml GREY) |
| Deadline | **2026-12-11** | **2026-12-07 — ≈1 day away** |
| Delivery | 334 days ADO, DLA San Joaquin | 14 working days, PSNS Bremerton |
| Path | conditional positive | **no-bid / compliance refusal** |

**Microset line-item verification, as you required.** The quantities and units are verbatim; *which
quantity belongs to which line* is order-derived from a PDF extraction that lost the table layout.
It is corroborated by arithmetic that works one way only: an earlier pass computed **$31,200** from
list prices of $350/265 ml and $80/50 ml, and `32 × 350 + 250 × 80 = 31,200` exactly, against
$90,060 reversed. **Primary-source confirmation against Section B of the SF-1449 is still owed
before any quotation goes to the Government.**

⚠️ **Amendments are UNVERIFIED for both.** `api.sam.gov` returns zero-byte 404s from three
independent networks *including with no key at all*, and the SGS harvest is paused pending your
authorization. With Microset closing in about a day, an amendment is exactly what would invalidate
a quotation.

**Microset is NO-BID on two independent grounds**, and the second is the stronger: the solicitation
requires 15 months' shelf life *remaining at delivery*, and the published shelf life of 101TH is
**15 months total**. The requirement equals the entire shelf life, so no unit can satisfy it unless
the clock starts at delivery or the manufacturer certifies beyond 15 months.

---

## PHASE 4 — AUTONOMOUS OFFICE

**Partially verified. The scheduling substrate is real; the end-to-end autonomous business cycle is
not demonstrated, because it would run through the stages that do not exist.**

### Verified

- **Scheduled registration without a developer triggering each step** — measured directly: a guard
  boots the application three times and counts cron registrations, **44 → 45 → 44**, so activation
  adds exactly one schedule and the pause removes exactly one. The scheduling substrate is real and
  the SAM harvest's place in it is proven.

  ⚠️ **But whether a schedule has FIRED unattended in production is UNVERIFIED, and I nearly
  reported otherwise.** My first draft of this line cited "four unattended `trigger='cron'` runs
  recorded in `scrape_runs`". **`scrape_runs` does not exist in this repository** — it belongs to
  `adifice-platform`, whose instructions sit in my context, and I imported one of its verified
  measurements into a PlayNexa report. This repo's accounting table is **`source_sync_runs`**, and
  reading it needs the database access of Phase 1.

  This is the second cross-project import today; the first invented a "migration 0063" for a repo
  that has no numbered migrations. Both were caught by checking the artifact rather than trusting
  the recollection, and both are recorded rather than quietly fixed, because a plausible fact from
  the wrong project is harder to spot than an obviously wrong one.
- **Finite approved budgets** — now enforced rather than merely recorded. A NULL
  `daily_call_ceiling` **refuses**, as do 0, negatives, non-integers, `NaN`, `Infinity` and the
  string `'900'`. 12 assertions, negative-controlled: reverting the check fails 7.
- **Duplicate prevention, restart recovery, audit integrity** — `recovery.js`, `reconcile.js`,
  lease fencing, crash reconciliation and heartbeats are in the candidate and gated. The
  append-only audit trail is **proven, not assumed**: the lifecycle run tried to delete two events
  and could not.
- **Approval boundaries** — an RFQ cannot be sent without the Director's approval; the lifecycle
  run stops there by design and says so.
- **Signatory authorization revocation** — exercised: superseding deactivates with `revoked_at` and
  `revoked_by`, the database refuses a revocation that records neither, and an inactive authorized
  principal refuses with `user_inactive`.

### NOT verified

Employee acknowledgment and completion tracking, missed-deadline escalation, management briefing
quality, and evidence recall across executions — all exist as code paths but have not been run as a
**business cycle with real people acknowledging real assignments**. That needs staging and real test
identities, i.e. Phase 2.

⚠️ **The harvest is PAUSED and stays paused.** Activation now requires `SAM_HARVEST_ACTIVATED=1`
explicitly; the absence of a pause variable is no longer an authorization. A guard boots three times
and measures 44 → 45 → 44 cron registrations, so activation moves exactly one schedule.

---

## PHASE 5 — PRODUCTION RELEASE READINESS

**The restore rehearsal was NOT performed and no recovery duration was measured.**

`scripts/verify-prod-dump.sh` exists and is safe — it restores into a disposable local cluster on a
unix socket with no TCP port, destroyed afterwards, and *"cannot reach the server the dump came
from."* **You run it, not me**: a production dump contains every row, including password hashes,
buyer and supplier records and the `integrations` table, and uploading one into a chat session puts
all of that somewhere it does not need to be. The output is a few dozen lines with no secrets.

```sh
scripts/verify-prod-dump.sh ~/Downloads/prod-<date>.dump ; echo $?
```

### Deployment and rollback procedure, for your approval — NOT executed

1. **Re-measure the baseline at the moment of use.** It has moved six times; a figure in a document
   is stale by the time it is read.
2. **Merge, never push.** `git merge origin/main` into the candidate, resolve, re-run the full gate
   on the merge result — not on what was tested before it.
3. Gate must report **`exit 0`, N executed and passed, 0 failed, 0 did not execute.** Exit 3 means
   *not executed* and is not a pass.
4. Push as a separate command. Never chain a verification and a push.
5. `scripts/wait-for-deploy.sh <sha>` — exact, because `/health` returns the deployed commit.
   **Never use uptime as a readiness signal**: the previous deploy's container also has low uptime.
6. `scripts/smoke-deployed.sh <sha>` as its own command; read `$?`.
7. **Rollback** is a merge of the previous commit, not a force-push. A revert of the migration step
   is additive-only and the new tables are unread by old code, so a code rollback needs no schema
   rollback.

**Preconditions still unmet:** staging commissioning, restore rehearsal, and the Phase 1 security
reads.

---

## PHASE 6 — OPERATIONAL EVIDENCE AND RECOMMENDATION

### Screenshots — real browser, real server, and what they are not

`scripts/capture-operational-evidence.js` drives the actual SPA in Chromium against a running
server: **15 assertions, 0 failed**, seven distinct page renders, **no console or page errors**.

⚠️ **DISPOSABLE CLUSTER — NOT STAGING, NOT PRODUCTION.** The identity is a throwaway test user whose
password is generated per run and never recorded. Your production administrator password was not
used and is not needed. Counters read zero because the cluster is empty; that is correct, not a
finding about the business.

**The capture caught a defect in itself, and this is the part worth your attention.** The first run
produced **seven byte-identical screenshots**. The SPA has no `hashchange` listener, so navigating by
URL fragment changed nothing — and my own "more than 200 characters of content" check passed on every
one, because the unchanged page had plenty. Every page reported *exactly* 1276 characters; that
identical number is what gave it away. **I would have delivered "six screenshots of the procurement
lifecycle" that were one screenshot of one page.** The script now calls the navigation function the
UI itself calls and **requires each capture to differ from the last** — a screenshot identical to the
previous one is not evidence of a second page.

What the UI demonstrably does: renders a working operational console with 28 navigation entries;
shows the Federal Workflow lifecycle board; shows Federal Pipeline with *"Every figure traces to a
stored row; anything not known reads unknown, never zero"*; and correctly reports **"UNKNOWN — no SAM
registration record is stored"**, with the consequence stated — an absent registration returns
NEEDS_REVIEW and keeps every opportunity out of QUALIFIED.

### Live vs simulated

| | |
|---|---|
| **Live-verified** | deployed commits, service health, branch divergence, UI render and navigation, scheduled cron execution, SAM budget refusals, signatory authorization and every refusal, append-only audit, release gate 133/133 |
| **Disposable-cluster** (real code, synthetic data, labelled) | the 15-stage lifecycle (43 assertions), the screenshots, the authorization plan |
| **Simulated** | **none.** Nothing was simulated, because the stages that would have needed it have no receiving code |
| **Blocked** | staging commissioning, restore rehearsal, security reads, employee-acknowledgment cycle |

### Blockers and the exact owner action

| # | Blocker | Action |
|---|---|---|
| 1 | No Railway access | Invite to `Playbook OS`, **Member**, `staging` (+ production read-only variables, or run the four read-only commands yourself) |
| 2 | Restore rehearsal not done | Run `scripts/verify-prod-dump.sh <dump>`; send the output, not the dump |
| 3 | **4 of 20 lifecycle stages do not exist** | **Your decision**: accept a platform that ends at *Decided*, or authorize building award/invoice/payment/memory — which contradicts the feature freeze |
| 4 | Candidate diverged from production | Approve a **merge**; a push reverts three live commits |
| 5 | SAM amendments unverified | One look at each notice; `api.sam.gov` is unreachable from here |
| 6 | Microset closes ≈1 day out | Decide no-bid, or email `uk@socomore.com` tonight with the shelf-life question alone |
| 7 | SAM registration expires **2026-12-30** | Renew; it gates any award regardless of everything above |

### RECOMMENDATION — **NO-GO for production launch today**

Not because the engineering is unsound. The candidate is clean at 133/133, the security corrections
are real and negative-controlled, and the UI works. **NO-GO because three of the preconditions you
set have not been met and cannot be met from here**: staging has never run the candidate, no restore
rehearsal has been performed, and no security action has been independently verified. Releasing
without those would be releasing on the assumption they are fine — which is the one thing your
directive explicitly rules out.

**Conditional GO** when: Railway access is granted and the Phase 1 reads come back clean; the
candidate is **merged** with `main` and re-gated on the merge result; staging runs that exact commit
and the authenticated workflows are verified; and the restore rehearsal completes with a measured
duration. On current evidence that is a short path — hours of work, not days — and it is gated on
one access grant.

**Separately, and more consequentially than the release:** decide what *"complete"* means for the
lifecycle. The platform acquires, qualifies, decides, assigns, sources, prepares and records
submission. **It does not yet track an award, invoice, or take payment.** For *"acquiring and
executing profitable federal contracts"*, acquisition is built and execution stops at the award.

---

**Nothing sent. No production deployment, migration, credential change, employee-record change,
government submission or financial commitment. No automatic CC; the Director remains the sole
signatory.**
