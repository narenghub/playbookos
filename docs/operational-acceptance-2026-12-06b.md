# Operational acceptance — 2026-12-06 (second pass)

**Company:** ABIOZEN LLC · **Branch:** `release/rc-2026-12-06-reconciled`

You rejected the first set of screenshots as evidence of a functioning autonomous office. That was
the right call, and this pass went after the contradiction you pointed at rather than taking more
pictures.

---

## The Microset contradiction — item 5. SOLVED, and it was the big one.

You asked whether it was stale data, extraction failure or missing integration.

**It is missing integration, and the proof is that the extractor already gets it right.**

Run today against the captured notice, `src/lib/office/requirement-extraction.js` returns:

```
quantity_value: 32,  quantity_unit: "each"   (confidence 0.6, with source span)
quantity_value: 250, quantity_unit: "each"
```

It has been correct all along. **Its only non-test caller was `scripts/federal-pipeline-demo.js`.**
Nothing in the product ever called it — which is why `solicitation_requirements` holds zero rows,
and why `fulfillment-feasibility.js` was running its own narrower regex over prose instead: a
second, worse implementation of something that already worked.

That regex looked for a `minimum (order|quantity|purchase)` **clause**. The Microset notice has no
such clause, so it missed — correctly. The else-branch then turned a missed match into a claim
about the document: *"no quantities stated in the notice."*

**This is also the mechanism behind the 2026-12-05 incident.** With no structured quantity any
consumer could read, the supplier RFQ had nothing authoritative to quote, and a demo fixture's 4
and 2 filled the vacuum. Two reviews passed over them because there was nothing to compare against.

### What changed

| | |
|---|---|
| **before** | `no quantities stated in the notice, and no supplier MOQ on record` |
| **after** | `the notice states quantities (32 each, 250 each, 265 mL, 50 mL) but no minimum-order clause, and no supplier MOQ is on record — so the comparison has a government side and no supplier side` |
| **INTEK** | `the notice states quantities (427 box) …` |

The verdict stays `unknown`, because it was always right — supplier MOQ genuinely is not on record.
What changed is what is **said**, not what is concluded. Half a comparison is still not a
comparison.

### A second gap found on the way

The extractor read the **DIBBS format as nothing**. INTEK's entire requirement is one line —
`Line 0001 Qty 427    UI BX` — and two independent causes made it invisible: `BX` is a DLA
unit-of-issue code absent from a vocabulary that is entirely laboratory (mg, mL, vial, each), and
the quantity pattern requires the unit adjacent to the number while `UI ` sits between them. Adding
`BX` alone would still have matched nothing.

The UI codes are a **separate map**, not a widened one, because `GL` (gallon) and `LB` (pound)
collide with `g`/`L` in the lab vocabulary. An unrecognised code now yields **no quantity rather
than a defaulted one** — 427 of an unknown unit is not 427 each, and a defaulted unit is the same
class of error as the 4 and 2.

DIBBS gets confidence **0.85** against the flattened table's **0.6**, deliberately: a flattened
SF-1449 puts quantities and line numbers in separate column runs so their pairing is inferred from
order, while DIBBS states line, quantity and unit on one line. Those are not the same kind of fact.

### Why it survived two reviews

**There was no test file for `fulfillment-feasibility.js` at all** — the module that produces the
verdicts you read. There is one now, 9 tests, locking the property rather than the wording: a
notice that states quantities must never produce an assessment claiming it states none. Negative
control run — restoring the old message turns 2 of them red.

**Still open on this item:** persisting extracted requirements to `solicitation_requirements`, and
having the RFQ renderer read structured quantities instead of prose. The feasibility path is
corrected; the write path and the RFQ path are the remaining half of the same integration. Until
the RFQ renderer reads a structured quantity, the 2026-12-05 vector is narrowed but not closed.

---

## Item 7 — discovery budgets, pause and accounting. VERIFIED, including manual refresh.

You specifically named manual refresh, which is where a hole would be. There is a manual route
(`POST /prpa/tracker/refresh`, admin-only) and it is governed:

- **Pause** — it calls `checkStopped(...)` first and returns **409 with the reason**, not a silent
  no-op. Its own comment is explicit that a manual refresh must not be the way around a stop.
- **Budget** — it calls the same `runHarvestAndImport` the cron calls, which goes through
  `openSyncRecord`, where the ceiling check lives. A **NULL ceiling now refuses outright**:
  metering records spend, it does not bound it. There is no separate manual code path to drift.
- **Accounting** — it returns the full disposal funnel with an `unaccounted` bucket, non-zero only
  when a record left by a door nothing counts.

⚠️ **One distinction you should know about:** manual refresh is **not** gated by
`SAM_HARVEST_ACTIVATED`. That flag gates the *scheduler registration* — whether this environment
fires the job unattended on a timer. A person pressing Refresh while looking at the board is a
different act, and the code says so in its own comment. The budget still bounds it. If you want
manual refresh gated too, that is a one-line change and a decision for you, not for me.

---

## Item 8 — six source states. BUILT, not yet wired.

Every ingredient already existed in four places and nothing joined them: `source_connectors`,
`source_sync_runs.status`, `connectors/feed-freshness.js` (fresh/stale/never_seen/unknown), and the
policy-stop table. A reader had to do that join in their head, and the shortcut everyone takes is
the one you named — a row exists, therefore LIVE.

`src/lib/connectors/source-state.js` returns exactly one of your six states with its evidence, and
**`operational` is earned, never inherited**: it requires a completed run inside the feed's own
cadence. `displayable` is true for that state alone, so "may this be shown as live" became a
property of the evidence instead of a judgement at each call site.

Precedence, and why: **paused** first (a stop means nothing will run — a staleness warning beneath
it would only describe the consequence of a decision already taken) → **never_executed** (told us
nothing about itself; different from failed) → **failed** above **stale** (stale is what failure
*causes*; reporting the symptom sends you to the wrong question) → **operational** → **configured**
as the floor, explicitly not a synonym for healthy.

**`ceiling_reached` and `refused` are never reported as failures.** The first is the budget
working, the second is a guard working. A system that paints its own controls red teaches its
operator to remove them.

**Not wired.** It classifies; nothing calls it yet. Deliberately separate, so the rule can be
argued with before it changes what anybody sees.

---

## Item 12 — deadlines. Partially verified, with a real gap.

The schema **does** keep the two apart: `response_deadline TIMESTAMPTZ` (with a `deadline_has_time`
flag, so a date-only deadline is not silently given a midnight time) is the government's response
deadline, and `first_delivery_required` is a separate, human-verified field.

⚠️ **But the delivery requirement is never extracted.** `DAYS ADO` appears nowhere in the codebase.
INTEK's `By: 0334 DAYS ADO` — 334 days after date of order — is not captured at all, and the
extractor has `required_by` and `delivery_terms` slots sitting null. So the distinction exists
structurally and is empty operationally. That is a small, well-scoped addition to the DIBBS pattern
and it is next.

---

## Items 3, 4, 9, 10, 11 — blocked, and all on the same thing

Staging access, database security verification, restore rehearsal, isolated migrations, staging
deployment, authorized ingestion, the Command Center on genuine data, authorized test identities,
and a naturally scheduled cycle in staging. **Every one needs Railway.** The checklist is separate
and inline, as you asked.

Two notes on item 11 specifically, so the shape is clear before we get there: the procurement job
is `0 9 * * 2` (Tuesday 09:00 America/Chicago), so demonstrating it unattended means an instance
being up across that boundary — not a clock change and not a manual trigger, exactly as you said.
And item 10's acknowledgment is a **real employee action**; the lifecycle demo already refuses to
perform it, with its own comment saying acknowledging on an employee's behalf would be fabricated.
Authorized test identities in staging are what unblocks it honestly.

---

## Baseline and release

| | |
|---|---|
| Production | `89f7f0e` — verified live via `/health`, db connected |
| `origin/main` | `89f7f0e` — identical, so production is current |
| Staging | `0aa8f61`, db connected, `schema: ready` |
| Reconciled candidate | `495b55b` |

`origin/main` moved during the pause (`b0cfb93` → `89f7f0e`, adding
`scripts/repair-migration-ledger.js`). Re-merged clean.

Gate: **134/134 executed and passed, 0 failed, 0 did not execute** on frozen `b14d81c`; re-run on
`495b55b`.

---

## Corrections to my own work this pass

- **I nearly built a second extraction module.** I had diagnosed "no structured extraction exists"
  and was writing one when the file-write was blocked by an existing 359-line
  `requirement-extraction.js`. My grep had been too narrow. The module existed, worked, and was
  simply unwired — which is a *better* finding and a much smaller fix than what I was about to do.
- **A real bug my own test caught:** `const { runs = {} } = input` does not default on an explicit
  `null`, only on `undefined`, so `{ runs: null }` threw. Not hypothetical — a LEFT JOIN matching
  no rows produces exactly that shape.
- **A self-contradicting test of mine**, asserting both `match(/held, not broken/)` and
  `doesNotMatch(/broken/)` on one string. The code was right; the assertion could never pass.
- **I was running a linter that does not exist here.** `npx eslint` exits 2 with "couldn't find an
  eslint.config.*" — this project has no linter, by design, and uses AST checks in the gate
  instead. My earlier "eslint exit=0" readings were `tail`'s exit code, not eslint's. Same class as
  everything else: a command's exit status standing in for a property it never measured.
