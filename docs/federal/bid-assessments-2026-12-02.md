# Bid/no-bid determinations, 2026-12-02

Four opportunities, four NO BIDs, **three distinct reasons**. The reasons matter more than the
verdicts: one is a capability gap, one is a scope boundary, one is an eligibility wall, and the
fourth was never readable at all.

DOE BSA478026 has its own document: `bid-assessment-BSA478026-doe-analytical.md`.

---

## 1. DOE BSA478026 — Analytical Services · **NO BID** · capability gap

Closes 2026-12-14 12:00 ET. Full assessment in its own file. In one line: the right line of
business, and the solicitation requires the contractor to **be** an accredited laboratory with two
years of proficiency-test results, which cannot be compressed. **Target for the next cycle** — the
action with the longest lead time is enrolling in the proficiency programmes, which can start
before the laboratory is finished.

---

## 2. SPE4A627T188G — DLA · **NO BID** · two independent reasons

Closes **2026-12-07**. Investigated per the owner's instruction to look at *"the scale prevention
chemical opportunity closing December 7."* Verified live on 2026-12-02:

```
SPE4A627T188G   68--SCALE PREVENTION CO   Combined Synopsis/Solicitation   2026-12-07   active
```

PSC group 68 is chemicals, which is why it reached the board at all — and reaching the board on a
PSC code is not the same as being in scope, which is the second reason below.

**Reason one: approved sources only.** The solicitation names them:

| CAGE | Part |
|---|---|
| 1UHZ1 | CHTC-CA-6 |
| 1UHZ1 | INTEK CHTC |
| 1WAH6 | CHTC-CA-6 |

Abiozen is not among them. An approved-source requirement is not a preference or an evaluation
factor — an offer from an unapproved source is ineligible, and becoming an approved source is a
qualification process with its own timeline, not something done inside a bid.

**Reason two, which stands on its own: it is outside the named business scope.** This is an
industrial water-treatment scale-prevention compound. The owner's standing instruction is to
prioritise *research molecules, chemicals, APIs, custom synthesis, analytical services and qualified
CRO partnerships.* A boiler-water treatment chemical is a commodity industrial product; it is
chemicals in the dictionary sense and not in the sense that instruction means.

Worth separating the two, because they fail differently: the approved-source list could in principle
change, and the scope boundary is a decision the owner has already made. **Even if Abiozen became an
approved source, this would still be a no-bid on scope.**

---

## 3. 36C24227R0003 — VA · **NO BID** · outside current priority

Verified live on 2026-12-02:

```
36C24227R0003   Q301--Reference and Esoteric Laboratory Testing   Solicitation      2026-12-14 15:00 ET   active
36C24227R0003   Q301--Reference Laboratory Testing               Presolicitation   2026-11-30 10:00 ET   active
```

A live solicitation closing **14 December**, with its presolicitation deadline already past. PSC
Q301 is laboratory testing.

## 4. 36C25526R0066 — VA VISN 15 · **NO BID**, and a correction to my own record

**I recorded this as a live opportunity to decide on. It is not one.** Verified live:

```
36C25526R0066   Q301--New Reference Lab Testing | Legacy VISN 15        Presolicitation   2026-10-14 15:00   INACTIVE
36C25526R0066   Q301--VISN 15 New Reference Laboratory Testing          Sources Sought    2026-02-06 15:00   INACTIVE
```

There is **no active solicitation** under this number — only a presolicitation that closed on 14
October and a sources-sought notice from February, both inactive. So there was nothing to bid on
regardless of scope, and describing it as an opportunity under consideration overstated it.

The scope verdict below still stands and is still worth recording, because this requirement will
return as a solicitation and the decision should not have to be re-derived then. But the honest
status today is **not biddable**, not *declined*.

### Both are clinical diagnostic testing

The owner's instruction is direct: *"Clinical diagnostic testing is not our current priority."*

This is a scope decision, not a capability finding, and the distinction is worth keeping. Clinical
diagnostic testing would additionally require CLIA certification and CAP accreditation, neither of
which Abiozen holds — but that is not the reason recorded here. **The owner drew the boundary, and
these two sit outside it.** If that boundary ever moves, the capability question is a separate
investigation with its own evidence.

Both are recorded as no-bid on scope so that a future reader can tell a *decision* from a
*limitation* — and so that a later change of priority does not require re-deriving why these were
passed over.

---

## 5. W911S227U0219 — Propylene Glycol · **NOT ASSESSABLE** · and this is the useful finding

**Closed 06:00 CST on 2026-12-02** — hours before this assessment. Verified live:

```
W911S227U0219   Propylene Glycol   Combined Synopsis/Solicitation   2026-12-02 06:00 CST   active flag still set
```

But the deadline is not the interesting part.

**All four SAM.gov attachments are links into PIEE**, an authenticated DoD portal. The requirement
itself — quantities, specification, delivery terms — was never readable from any source available
without credentials.

So no bid/no-bid determination was possible, and the honest output is that one could not be made
rather than a verdict derived from a title and a NAICS code.

**What this changes about the pipeline.** A notice whose documents live behind a portal looks
identical on a board to one whose documents are attached. It has a title, an agency, a NAICS code
and a deadline, and it reads as workable right up to the moment somebody tries to open the
requirement. The attachment posture is a property of the notice and should be visible on the board:
`attachmentPosture()` in `scripts/report-live-commercial.js` already detects PIEE, FedConnect, GSA
eBuy and HHS SBCX hosts, and that signal belongs on the opportunity row.

---

## 5b. Every determination above is now verified against the live index

The four were assessed from their documents. Each has since been re-queried against SAM.gov's own
index, and the deadlines, notice types and titles quoted above are what the index returns today
rather than what I remembered reading. One of the four did not survive that check — section 4 — and
the correction is in the section rather than quietly applied.

**Two of the four also carry a presolicitation or sources-sought predecessor**, and both of those
windows closed before the solicitation was ever assessed. That is the same pattern as DOE
BSA478026, which makes it three of four, and it is the argument for ingesting presolicitations as a
watch list: the stage at which a qualification gap can still be raised with a contracting officer
is the stage this pipeline does not show.

## 6. What these four have in common

**None of them failed on price, fit, or capacity.** They failed on eligibility, scope boundaries and
document access — three things that are knowable *before* any effort is spent on a response, and two
of which the pipeline can surface automatically.

Three concrete pipeline changes fall out, and all three are cheaper than one wasted bid:

1. **Track the questions deadline as a first-class date.** DOE's passed two weeks before its closing
   date. A board sorted by closing date cannot show this.
2. **Surface approved-source restrictions.** SPE4A627T188G names three CAGE codes. A notice
   restricted to named sources is ineligible for everyone else, and that is a filter, not a finding.
3. **Surface the attachment posture.** A notice whose documents are behind PIEE is not assessable
   without credentials, and should say so rather than looking workable.

## 7. What is NOT claimed here

- No certification, accreditation or approved-source status Abiozen does not hold is claimed or
  implied anywhere above.
- No supplier or subcontractor has been approached about any of these four.
- No price has been estimated for any of them.
- Nothing has been submitted, and no contracting officer has been contacted.
- The three "pipeline changes" in section 6 are recommendations. Only the attachment-posture
  detection exists in code today, and it is not yet on the board.
