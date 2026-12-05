# Metered federal discovery — what exists, measured

**Owner directive 2026-12-05 item 9.** *"Prepare the authorized metered discovery workflow and
continue qualification of genuinely relevant opportunities. Do not bypass accounting controls."*

**No SAM.gov call was made in producing this.** The accounting controls were read, not exercised.

---

## ⚠️ The handoff's description of this is STALE, and the correction matters

The project description says of the SAM.gov harvest:

> *"RUNNING in production every 3h, UNMETERED. Writes import batches but **no `source_sync_runs`, no
> ceiling, no budget**."*

**That was true and is no longer.** Measured in `src/lib/connectors/sam-sgs-job.js`:

| Control | State | Where |
|---|---|---|
| Run accounting | **present** — writes `source_sync_runs` | the module's own header records that SAM "had no row in `source_sync_runs` at all — only grants_gov did", in the past tense, as the defect it fixed |
| Daily ceiling | **present** — `conn.daily_call_ceiling` from `source_connectors` | `sam-sgs-job.js:144` |
| Budget enforcement | **present, and concurrency-safe** | `:118` — "dayBudget SUMs `source_sync_runs`, and a SUM cannot be gated: both see room, both proceed. `reserveCalls` contends for one row in `source_call_budget`, so the second blocks" |
| Refusal when spent | **present** | `:146` — *"REFUSING TO HARVEST — today's budget … is spent"*, logged as *"the rate limit doing its job, not an outage"* |
| Tests | **24 passing** | `sam-sgs-accounting.test.js` + `day-budget.test.js`, exit 0 |

**So "prepare the authorized metered discovery workflow" is largely already done.** What is left is
a value and a decision, both yours — below.

**The reservation-versus-sum distinction is the part worth keeping.** A budget check that SUMs past
usage cannot gate concurrent runs: two harvests both read "there is room" and both proceed. A
reservation contends for a single row, so the second waits. That is why the ceiling is enforced
through `source_call_budget` rather than by counting `source_sync_runs` — and it is the same shape
as every other defect in this release, a measurement standing in for the property.

---

## What is still TRUE from the handoff

**`source_connectors.activated` does not gate this job.** The job reads `getConnector(SOURCE_KEY)`
and uses `daily_call_ceiling` from it; it never reads `activated`. So that flag is not the switch.
The switch is:

```
SAM_HARVEST_PAUSED=1   →  the schedule is not registered at all
```

`scripts/check-sam-pause-guard.js` runs in the gate and proves it removes **exactly one** schedule
and leaves every other cron alone — not "a schedule was removed", which `0 == 0` also satisfies.

⚠️ **The pause cannot protect against its own absence**, and the guard says so in its own comment:
*"Deploying a commit that predates this guard removes the pause with it and the harvest resumes
unmetered, with nothing in the log to say so. A rollback past this commit is a decision about
harvesting, not only about code."* That belongs in the rollback discussion in
`docs/release-baseline-coordination.md`, not only here.

---

## What needs you

| # | Item | Why it is yours |
|---|---|---|
| 1 | **The ceiling VALUE on the production `source_connectors` row for SAM** | A ceiling of NULL means unlimited: `:145` reads `if (ceiling != null && …)`. The mechanism is present either way; whether it binds depends on a row I cannot read. **Confirm it is a number.** |
| 2 | **Whether the 3-hourly harvest stays on** | Still open from the 12-03 record. It is metered now, so the answer may reasonably be "leave it running", which it was not before. |
| 3 | **SAM.gov official API** | Recorded as unreachable — zero-byte 404 from three independent networks, *including with no key at all*. The credential is not implicated; **do not regenerate it.** Nothing here depends on it. |

---

## Qualification status — unchanged, and stated precisely

**INTEK — the priority conditional opportunity.** `SPE4A627T226M`, NSN 6850-01-574-8506. Engine
verdict **NOT_FEASIBLE**, `approved_source_restriction: BLOCKED`.

The solicitation's own words are what make this conditional rather than closed:

> *"Approved sources are 1UHZ1 CHTC-CA-6; 1UHZ1 INTEK CHTC (CHEMICAL); 1WAH6 CHTC-CA-6. … **All
> responsible sources may submit a quote which, if timely received, shall be considered.**"*

The approved-source list constrains the **item's manufacturer**, not the offeror. ABIOZEN does not
need to become an approved source; it needs a **distribution position** for an approved-source item.
That is the question the RFQ asks, and it is why the enquiry asks for a distribution position before
it asks for a price.

**Still blocked on:** the complete solicitation text (DIBBS consent banner — your decision, not to
be bypassed), and the response deadline, which is **not** the 334-day ADO delivery term. Those two
have been conflated before, which is why `confirm_deadline` is a prepared assignment.

**Microset — conditional on documented shelf-life compliance at destination.** `SPMYM227Q0262`,
MSMC265101TH ×32 and MSMC50101THG ×250. Verified: quantities, a 14-work-day delivery window, PSNS
Bremerton WA with hazmat receiving, MIL-STD-129 marking, DBIDS credentialing, US-citizen drivers.

**The condition is the manufacturer's, not ours.** The requirement is remaining shelf life **at
delivery**, and distributor stock can fail it while being perfectly good product. So the enquiry asks
for shelf life at destination in writing, and the opportunity stays conditional until Socomore
answers — *"retain Microset only if the manufacturer can demonstrate shelf-life compliance at
delivery"*, as instructed.

**No margin exists for either, and none will be invented.** There is no supplier quotation, so there
is no verified unit cost, no freight, and therefore no landed cost and no projected profitability.
As of today a submission would be **refused by the code** for exactly that reason — `canSubmit`
returns `NO_PROJECTED_PROFIT` without a complete cost and a positive projection, and now also
`COMMERCIAL_TERMS_NOT_BOUND` unless the terms were the ones approved.
