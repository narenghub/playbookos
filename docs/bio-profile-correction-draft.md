# BIO profile — analytical QC claims, correction draft for founder review

Owner directive 2026-12-13 item 6: "Prepare correction of the outdated public BIO profile claims
regarding analytical QC capabilities for founder review."

**Nothing here has been sent, submitted or published.** This is a draft for you to approve, edit or
discard. I have no credential for the BIO directory and would not use one.

---

## The claim, and why it has to change

The public BIO profile presents analytical QC testing as a capability Abiozen offers today. The
Buffalo Grove laboratory is **in development**, and ISO/IEC 17025 is an **approved accreditation
target**, not a held accreditation.

That gap matters more than an ordinary marketing imprecision, for two reasons.

**It contradicts what we now say in writing.** Every outbound draft in the first-20 campaign was
rewritten to claim nothing about validated analytical testing, because the capability registry
(`src/lib/office/capability-kinds.js`) treats a capability as something we state and an
accreditation as something a third party attests — and a supplier quotation satisfies neither. A
prospect who reads a first-20 email and then opens the BIO profile finds two different companies.

**It is the kind of claim a buyer checks.** A life-sciences procurement contact evaluating an
analytical supplier asks for the accreditation certificate and its scope. "Planned" answers that
question honestly. "Offered" invites a request we cannot satisfy, and the discovery that we could
not is considerably more expensive than never having claimed it.

---

## What is true, as of today

| | |
|---|---|
| Buffalo Grove QC / analytical laboratory | **In development.** Not operational. |
| ISO/IEC 17025 | **Approved target.** Not held. |
| ISO 9001 | Held — certificate 300626010114, ARS Assessment, valid 2026-06-30 → 2029-06-29. Owner-attested; certificate PDF not yet attached to the record. |
| ISO/IEC 27001 | Certificate 300626050115 cited; **pending documentary verification.** |
| GLP / GCP | Not held. |
| FDA establishment registration | Not held. |
| DEA registration | Not held. |
| State wholesale drug distributor licence | Not held. |

Analytical testing we can arrange today is arranged **through qualified partner laboratories**, and
that is a real and saleable thing — it is simply a different sentence from "our analytical QC
laboratory."

---

## Suggested replacement copy

Written to be defensible line by line, and deliberately not smaller than the truth — the partner
route is a genuine capability and should be sold as one.

> **Analytical and QC testing**
>
> Abiozen arranges analytical and QC testing through qualified partner laboratories, and manages
> the specification, scheduling and documentation on the customer's behalf.
>
> Our own QC and analytical laboratory in Buffalo Grove, Illinois is in development, with ISO/IEC
> 17025 accreditation as its target. We will state the date it becomes operational, and the scope of
> that accreditation, when each is a fact rather than a plan.

And for the capability list, if the directory uses one:

- ~~Analytical QC testing~~ → **Analytical and QC testing, through qualified partner laboratories**
- ~~ISO 17025 laboratory~~ → **remove.** It is a target, and a directory field has no way to say so.
- **ISO 9001:2015 certified** — keep. It is held and documented.

---

## What I would not write

**"ISO 17025 (in progress)".** A directory field is read as a credential, and a parenthetical does
not survive being copied into a buyer's vendor sheet. The sentence above says the same thing in a
place where the qualification travels with it.

**Any turnaround commitment.** The campaign drafts were rewritten to remove a 48-hour price-and-lead-time
promise and a "we can source it" for unsourced molecules; putting either back on a public profile
would reopen exactly what that correction closed.

---

## Two things for you to decide

1. **Whether the partner-laboratory route is described publicly at all.** It is accurate and it is
   saleable, but it also tells a competitor how the work is structured. I have drafted it as
   included; removing the first paragraph leaves the profile silent on analytical testing, which is
   also honest.

2. **Whether the ISO 9001 certificate PDF is attached to the record.** It is currently owner-attested
   with a certificate number. A directory that permits an upload makes the strongest claim on this
   page the easiest one to verify, and the asymmetry with the two accreditations we do not hold is
   the point.

---

## Where this sits relative to the rest

The outbound side is already corrected: the ten first-20 drafts claim no domestic manufacturing, no
available inventory, no validated analytical testing and no guaranteed turnaround, and
`first20-dataset.test.js` fails if one of those claims reappears. The BIO profile is the remaining
public surface where the old claim still stands, and it is the one I cannot change — which is why it
has been carried as an open item in every report since 2026-12-13 rather than quietly closed.
