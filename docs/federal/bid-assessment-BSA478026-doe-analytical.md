# Bid/no-bid: DOE BSA478026 — Analytical Services

**Recommendation: NO BID.**

**Not because the work is wrong for us. Because the solicitation requires us to BE something we
are not yet, and says so as a pass/fail gate.**

Prepared 2026-12-02 for owner directive item 1. All eight solicitation documents read.

| | |
|---|---|
| Solicitation | BSA478026 |
| Buyer | Brookhaven Science Associates, LLC (operating Brookhaven National Laboratory for DOE) |
| Closes | **2026-12-14, 12:00 ET** |
| Questions deadline | **2026-11-30 — already passed** |
| Scale | ~7,446 samples/year, 199 priced line items |
| Term | Base through 2028-01-31, plus four option years to 2032 |
| Basis of award | **Lowest price among offerors meeting ALL qualification requirements** |

**Verified live against SAM.gov on 2026-12-02 21:5x UTC**, rather than left as a reading of the
documents:

```
BSA478026-Solicitation   Analytical Services   Solicitation      2026-12-14T12:00:00-05:00   active
BSA478026                Analytical Services   Presolicitation   2026-09-25T16:00:00-04:00   inactive
```

Two things fall out of that second row, and both matter more than the first.

**There was a presolicitation, and it closed on 25 September.** A presolicitation is the stage at
which a prospective offeror raises qualification questions, asks to be added to a bidders list, or
finds out that a requirement is written in a way it cannot meet. That window shut **ten weeks**
before this assessment was made.

**So the opportunity was visible for over two months and was met two weeks after its questions
deadline.** The eligibility verdict below would be the same either way — two years of proficiency
results cannot be produced in ten weeks — but on a solicitation where the gap were closable, the
cost of finding it late is the whole opportunity. That is the process finding in section 7, and the
presolicitation is the reason it is worth acting on rather than noting.

---

## 1. This is the right line of business

Worth saying first, because the recommendation is not "this is not for us":

Environmental analytical chemistry and radiochemistry — the actual scope — sits squarely in the
business the owner has asked to prioritise: *"research molecules, chemicals, APIs, custom synthesis,
analytical services and qualified CRO partnerships."* **Analytical services is named.** A
multi-year, 199-line-item analytical contract with a national laboratory is the kind of anchor
customer that justifies the Buffalo Grove laboratory build.

So this is a NO BID on *eligibility now*, and a **target** for later. Section 6 says what would
have to be true.

## 2. Why it is a no-bid: the contractor must BE a laboratory

The statement of work does not ask for analytical results sourced however the contractor chooses.
It requires that **"the Contractor shall be a laboratory"** — a single clause that decides this,
because Abiozen is a distributor and sourcing business. Subcontracting the testing does not satisfy
a requirement about what the offeror *is*.

Everything in section 3 follows from that. They are not scoring criteria to be strong on; they are
qualification requirements, and the award goes to the lowest price **among those who meet all of
them**. An offer missing any one of them is not a weak offer. It is ineligible.

## 3. The qualification requirements, against what Abiozen actually holds

| Required | Abiozen status | Evidence |
|---|---|---|
| NYSDOH ELAP certification | **NOT HELD** | no certificate on file |
| NELAP accreditation | **NOT HELD** | no certificate on file |
| ISO/IEC 17025 (implied by the above) | **NOT HELD** | a strategic accreditation TARGET for the planned laboratory — not held, not applied for |
| NIST WP/WS proficiency participation | **NOT HELD** | no enrolment |
| DOE MAPEP proficiency participation | **NOT HELD** | no enrolment |
| DOECAP-AP audit status | **NOT HELD** | never audited |
| ERA proficiency participation | **NOT HELD** | no enrolment |
| NPDES QA PE study participation | **NOT HELD** | no enrolment |
| **Two years of proficiency-test results** | **NOT POSSIBLE BY THE DEADLINE** | the first year cannot be compressed |
| Quality assurance / quality control manual | **NOT HELD for a testing laboratory** | ISO 9001 and ISO/IEC 27001 are held, and neither is a laboratory QA/QC manual |

What Abiozen does hold, **with the certificate evidence named rather than the certification merely
asserted**:

| Held | Certificate | Issued by | Valid to |
|---|---|---|---|
| ISO 9001:2015 | 300626010114 | ARS Assessment Private Limited (UAF CB-MS-3923) | 2029-06-29 |
| ISO/IEC 27001:2022 | 300626050115 | ARS Assessment Private Limited | 2029-06-29 |

Both are real and neither is relevant to laboratory testing competence. A reader skimming a
capability statement could mistake "ISO certified" for "ISO 17025 accredited"; they are different
standards for different things, and this solicitation asks for the one we do not have.

⚠️ **Neither is recorded as `verified` in the capability registry**, and that is not an oversight.
`verified_capabilities` carries a CHECK that makes `verification_status = 'verified'` unreachable
without an evidence source, a verifier, a verified_at date, an approval id and a valid_from. The
certificates above supply the evidence; the **approval id is the owner's act**, and inventing one
would defeat the only control that makes a row in that registry mean anything. The exact command is
in the acceptance package under owner actions.

**ISO 17025 is a strategic accreditation target for the planned laboratory, not a currently held
accreditation.** The Buffalo Grove QC and analytical laboratory is **planned / in development**.
Nothing in this assessment claims it is operational or accredited.

**Environmental radiochemistry and proficiency-programme participation are not claimed at any
status.** They are not capabilities Abiozen has assessed itself for; whether they are feasible at
all is a separate question about instruments, licensing and waste handling that has not been asked.
They are recorded as verification tasks, not as planned capabilities, because "planned" would
assert a decision nobody has made.

## 4. The two-year proficiency record is the hard stop

Every other gap is, in principle, closable with money and time. This one is closable only with
time.

Proficiency testing works on study rounds. NIST WP/WS, MAPEP, ERA and NPDES PE studies are issued
on their own schedules, results are returned per round, and **two years of results requires two
years of rounds.** There is no expedited path, no equivalence credit for another programme, and no
amount of preparation that produces a 2024 result in 2026.

So even granting every optimistic assumption — the laboratory operational tomorrow, ELAP and NELAP
granted immediately, DOECAP-AP audit passed first time — the proficiency record alone puts the
earliest eligible bid **two years out**.

## 5. Commercial assessment, as far as it can honestly go

**It cannot go far, and the reason is itself part of the finding.**

The basis of award is lowest price among qualified offerors. Pricing this requires a per-analysis
cost basis: instrument time, consumables, labour, QA overhead, disposal of radioactive and mixed
waste, and the cost of maintaining the accreditations above. **Abiozen has none of those figures,
because it has never run an analytical laboratory.** Any number produced for a 199-line-item
schedule would be invention, and a lowest-price award is the single worst place to discover a
pricing model was guessed: the mistake is rewarded with a five-year contract.

What can be said about the shape:

- **7,446 samples/year across 199 line items** is a continuous production workload, not project
  work. It implies dedicated instrument capacity and staff whose time is committed for the term.
- **Four option years to 2032** make it attractive revenue and a long obligation. A contract this
  size entered on a guessed cost basis is a loss carried for five years.
- **Lowest-price award among qualified bidders** means the competition is established DOE-network
  laboratories with amortised instruments and existing accreditations. A first-year laboratory
  competing on price against them would have to be the cheapest in a field whose costs it does not
  yet understand.

A commercial recommendation is therefore **withheld rather than estimated**, and that is the honest
output: the owner's instruction is that missing evidence generates a verification task rather than
an invented result, and a fabricated price schedule is exactly the invented result that rule exists
to prevent.

## 6. What would have to become true — the target version of this

Recorded as a verification task list rather than prose, because this contract recurs and the next
cycle is the real opportunity. Roughly ordered by lead time:

1. **Buffalo Grove laboratory operational** — instruments, staff, methods validated.
2. **Owner confirms ISO 17025 as the accreditation target.** It is a strategic target, not a
   currently held accreditation and not one applied for. The rest of this list depends on it.
3. **Enrol in the proficiency programmes now** — NIST WP/WS, MAPEP, ERA, NPDES PE. The two-year
   clock starts at enrolment, not at bid time, so enrolment is the single highest-value action on
   this list and the cheapest.
4. **NYSDOH ELAP and NELAP accreditation**, which require the laboratory to exist and have method
   validation data.
5. **A laboratory QA/QC manual**, which is a different document from the ISO 9001 quality manual.
6. **DOECAP-AP audit.**
7. **A costed per-analysis model**, built from real instrument and labour costs once running.

Steps 1–2 are owner decisions. Step 3 can begin before the laboratory is complete and should, since
it is the item that cannot be accelerated later.

## 7. A process finding worth more than this one bid

**The questions deadline (2026-11-30) passed before this solicitation was assessed.** Even had
eligibility been arguable, the window for clarifying it with the contracting officer was gone.

The closing date is 2026-12-14 and the questions deadline was two weeks earlier. That gap is normal
and it means a solicitation discovered after the questions deadline is already partly un-biddable,
whatever its merits. A board sorted by closing date does not show this.

**And the presolicitation is the stage before that.** SAM.gov carries it as its own notice, with
its own deadline (25 September here) and its own notice type — and this pipeline filters notice
types down to `solicitation` and `combined_synopsis`, which is correct for *biddability* and means a
presolicitation never reaches the board at all. So the stage at which a qualification gap can still
be raised with the contracting officer is the one stage the board does not show.

**Two concrete changes, in order of value:**

1. **Ingest presolicitations as a watch list**, separate from the biddable board and clearly not
   biddable. A presolicitation is not an opportunity to bid; it is an opportunity to find out
   whether we could, while there is still time to do something about it.
2. **Track the questions deadline as a first-class date.** An opportunity whose questions window has
   closed should say so on its row, because a board sorted by closing date cannot show it.

Neither is built. Both are cheaper than one wasted response.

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


## 8. What is NOT claimed in this assessment

Written out because the owner's instruction is that capabilities, certifications and eligibility are
never to be fabricated:

- No accreditation Abiozen does not hold is claimed, implied, or described as "in progress" where it
  has not been applied for.
- The Buffalo Grove laboratory is described as planned/in development throughout. ISO 17025 is
  described as a strategic accreditation TARGET, never as held or in progress.
- ISO 9001 and ISO/IEC 27001 are stated with their certificate numbers, issuing body and expiry,
  and are explicitly NOT recorded as `verified` in the capability registry, because the approval
  that would make them so is the owner's to give.
- Environmental radiochemistry and proficiency-programme participation are claimed at no status at
  all. Their feasibility is an open verification task.
- No supplier or subcontractor commitment is asserted. No laboratory has been approached about this
  solicitation.
- No price has been estimated.
- Nothing has been submitted to Brookhaven Science Associates or to DOE, and no contact has been
  made.
