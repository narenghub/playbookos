# Supplier RFQs — final texts, contact routes and sender identities, for your approval

**2026-12-05 · NOTHING HAS BEEN SENT · no supplier has been contacted**

Answers owner directive 2026-12-05 items 8 and 9. Two enquiries, presented complete so one decision
covers text, route and signature rather than three.

---

## What you are approving, in one table

| | Microset / Socomore | INTEK Marine Technology LLC |
|---|---|---|
| **Item** | Microset 101TH replication compound | MIL-PRF-32217 scale prevention compound |
| **Requirement** | SPMYM227Q0262 | SPE4A627T226M, NSN 6850-01-574-8506 |
| **Engine verdict today** | conditional — turns on shelf life | **NOT_FEASIBLE** — `approved_source_restriction: BLOCKED` |
| **What the enquiry asks for** | shelf life at destination, unit of issue, price | a **distribution position** first; price only if one exists |
| **Route** | **socomore.com** own contact form | **SAM.gov public entity search, CAGE 1UHZ1** |
| **Sender** | Uraj (Raj) Janapurkar, Procurement | Uraj (Raj) Janapurkar, Procurement |
| **Reply-to** | raj@abiozen.com, cc naren@abiozen.com | the same pair |

**Neither is a commitment.** Both ask for written answers to facts we do not have, and both are
silent on the solicitation, its closing date and whether we intend to bid.

---

## Sender identity — SET BY YOU, 2026-12-05

> *"Uraj should be the operational procurement contact, with me copied, subject to final approval."*

This reverses what I proposed. I had Naresh Boda signing with raj@ on cc; you have put Uraj on the
operational line with naren@ copied. Recorded as your decision, and the texts below are signed
accordingly.

| | |
|---|---|
| **Name** | Uraj (Raj) Janapurkar |
| **Title** | Procurement, ABIOZEN LLC |
| **Entity** | ABIOZEN LLC, Illinois, United States |
| **From / reply-to** | raj@abiozen.com |
| **Cc** | naren@abiozen.com — so a supplier reply reaches both of you and nothing stalls when one is unavailable |

**Why one named person on the operational line is the right shape:** a supplier answering a
quotation request wants a counterpart who can speak to quantity, shelf life and lead time. Copying
you keeps visibility without making every quotation thread wait on the Director.

⚠️ **It is also the better match for how the software resolves a signatory.** `renderGovernedRFQ`
resolves the signing identity from the `users` table in order — `procurement_director`, then
`procurement_team`, then `admin`/`super_admin`, then **refuses** with `no_active_signatory`. No
literal-person fallback, by design: the first two governed RFQs were prepared signed by **Palash
Das**, who had already left, and that was caught by you reading a prepared RFQ before approving it.
Putting procurement on the operational line makes the human signature and the one the system would
resolve the same person.

⚠️ **AND IT DEPENDS ON THE RECONCILIATION BELOW.** He is currently **two rows** in `users`, both on
`raj@abiozen.com`. Which row survives decides which identity the signatory resolution finds — so
**reconcile first, then approve these texts**, in that order.

⚠️ **Not proposed, deliberately:** Palash Das, who has left the organization, and Navya Reddy, whose
remit is compliance rather than supplier commercial contact. Neither should appear on outbound
supplier mail.

---

## 1 · Microset / Socomore — the exact text

**Route: Socomore's own website contact form at socomore.com.** The domain is verified from
Socomore's own acquisition announcement. **No published email address could be verified**, and the
remaining search results were lead-broker aggregators (ZoomInfo, LeadIQ, Prospeo) selling *inferred*
address patterns. An inferred address is a fabricated contact and will not be used.

> **Subject:** Commercial enquiry — Microset 101TH replication compound, US supply
>
> Dear Microset / Socomore commercial team,
>
> ABIOZEN LLC is a United States supplier of research chemicals, reference standards and related
> consumables. We have a requirement from a US federal customer for your 101TH replication compound
> and would like to establish whether you are able to supply it to us, or to direct us to your
> authorised US distribution channel.
>
> The items as specified to us are:
>
> | Part number | Description | Quantity as specified |
> |---|---|---|
> | MSMC265101TH | Microset 101TH, 265 mL | 4 |
> | MSMC50101THG | Microset 101TH grey, 50 mL | 2 |
>
> Could you please confirm, in writing:
>
> 1. **Unit of issue.** Is your unit of sale the individual tube/cartridge, or a case or box? If a
>    case quantity applies, what is it, and can the quantities above be supplied exactly as listed?
> 2. **Shelf life at destination.** Our customer requires **not less than 15 months of remaining
>    shelf life on arrival at the destination in the United States** — not at dispatch from your
>    works. Please confirm the shelf life you can guarantee **on arrival**, and whether that requires
>    manufacture to order rather than supply from existing stock.
> 3. **Lead time.** Your production and delivery lead time from receipt of a purchase order, stated
>    in calendar days, to a US destination.
> 4. **Price.** Your price to ABIOZEN LLC for the quantities above, with Incoterms stated, and
>    separately: freight to the United States, any duties or customs charges, and any special
>    packaging cost.
> 5. **Shipping classification.** The actual transport classification of these goods — UN number,
>    class and packing group under IATA and IMDG — or written confirmation that they are not
>    regulated for transport. We do not wish to assume a hazardous classification that does not
>    apply, nor to miss one that does.
> 6. **Country of manufacture**, and whether any US-manufactured or US-finished equivalent source
>    exists for these part numbers.
> 7. **Distribution position.** Whether you are able to sell to us directly, and if not, the name of
>    your authorised distributor for the United States.
>
> We would be grateful for a written response, as our customer requires documentary evidence rather
> than verbal assurance.
>
> With thanks,
>
> **Uraj (Raj) Janapurkar**
> Procurement, ABIOZEN LLC
> raj@abiozen.com · cc naren@abiozen.com
> Chicago, Illinois, United States

### ⚠️ This one may already be a NO-BID, and question 2 is why it is being asked

Microset 101TH's published shelf life is **15 months**. The requirement is **15 months remaining at
delivery**. Those are the same number — so supply from existing stock cannot satisfy it, and only
material manufactured to order can, and only if it reaches the destination promptly.

**Per your standing direction: if the manufacturer cannot demonstrate the required remaining shelf
life at delivery, this is recorded NO-BID.** Item 8 of today's directive says to retain Microset
*only* on that demonstration, so question 2 is the single question the bid turns on. Everything else
in the enquiry is there so that one reply settles the whole requirement rather than opening a second
round.

### An entity question that bears on country-of-origin

The UK register shows **MICROSET PRODUCTS LIMITED (03261557)** active, but with a registered office
in **Dorchester, Dorset** — around 200 km from the **Hinckley** site Socomore named — under SIC
**46180, "Agents specialised in the sale of other particular products"**: a sales agency, not a
manufacturer. That is **not proof of a mismatch** (registered offices are often accountants'
addresses, and SIC codes are self-declared) and **not confirmation either**, and there are four
further similarly-named registrations. Since the country-of-manufacture and nonmanufacturer
questions are only worth answering by the entity that actually manufactures, the enquiry is
addressed to **Socomore**.

---

## 2 · INTEK — the exact text

**Route: INTEK's SAM.gov entity record.** No public company website exists — every search result is
an unrelated water-treatment firm. Every registered federal contractor publishes a point of contact
in its SAM.gov entity registration, readable from the **public entity search with no API key**:
search **CAGE 1UHZ1**. `api.sam.gov/entity-information` is unusable — zero-byte 404s from three
independent networks, including with no key at all, so the credential is not implicated and must not
be regenerated.

**This is not a quotation request, and that is the point.** The notice restricts award to approved
sources 1UHZ1 and 1WAH6, and ABIOZEN is neither. A price is not the missing information; a
*distribution position* is.

> **Subject:** Distribution enquiry — MIL-PRF-32217 scale prevention compound, NSN 6850-01-574-8506
>
> Dear INTEK Marine Technology commercial team,
>
> ABIOZEN LLC is a United States supplier of research chemicals, reference standards and related
> consumables, supporting US federal customers.
>
> We are seeking to understand your distribution arrangements for your product **CHTC-CA-6**,
> supplied against **MIL-PRF-32217** and **NSN 6850-01-574-8506**.
>
> Could you please confirm, in writing:
>
> 1. **Distribution position.** Do you sell this item directly only, or do you appoint authorised
>    distributors? If you appoint distributors, what are your requirements, and are you open to
>    appointing an additional US distributor?
> 2. **Traceability.** If ABIOZEN were to supply this item, would you provide documentation traceable
>    to your CAGE code 1UHZ1 and to MIL-PRF-32217 conformance?
> 3. **Unit of issue.** What is your standard unit of sale and your case/box quantity? We are working
>    to a requirement expressed in boxes rather than individual units.
> 4. **Lead time.** Your production and delivery lead time from receipt of a purchase order, in
>    calendar days, to a US destination.
> 5. **Shipping classification.** The actual transport classification — UN number, class and packing
>    group — or written confirmation that the material is not regulated for transport.
> 6. **Country of manufacture**, and whether the item is manufactured or finished in the United
>    States.
> 7. **Price**, *if and only if* a distribution route exists, with Incoterms stated, and separately
>    freight, duties and any special packaging cost.
>
> We would be grateful for a written response.
>
> With thanks,
>
> **Uraj (Raj) Janapurkar**
> Procurement, ABIOZEN LLC
> raj@abiozen.com · cc naren@abiozen.com
> Chicago, Illinois, United States

### Why ABIOZEN does not need to become an approved manufacturer

The Government's own words: *"Approved sources are 1UHZ1 CHTC-CA-6; 1UHZ1 INTEK CHTC (CHEMICAL);
1WAH6 CHTC-CA-6.* ***All responsible sources may submit a quote which, if timely received, shall be
considered.***"

**The approved-source list constrains the item's manufacturer, not the offeror's identity.** Verified
three ways against the engine:

| context | restriction | verdict |
|---|---|---|
| no supply evidence | `blocked` | `NOT_FEASIBLE` |
| **traceable supply of 1UHZ1's part on record** | **`ok`** | **`UNPROVEN`** |
| ABIOZEN itself an approved source | `ok` | `UNPROVEN` |

So question 2 — traceability to CAGE 1UHZ1 — is the one that moves this requirement, and question 1
is what makes question 2 possible.

### Five conditions, all of which must hold before this is a qualified bid

1. **Complete solicitation review.** Not obtainable from SAM: its single attachment is a DIBBS link
   record, recorded as `{"attachments":1,"readable":0,"unreadable":1,"complete":false}` — with its
   reason, because an absent row would read as "no attachment", which is a different and wrong fact.
   **Needs your DIBBS access. The consent requirement has not been bypassed and will not be.**
2. **Approved-source traceability** — documentation traceable to CAGE 1UHZ1 (or 1WAH6) and
   MIL-PRF-32217. This is question 2.
3. **Eligibility** — a responsible source, and note **SAM registration expires 2026-12-30**, which
   gates any award regardless of everything else here.
4. **Written supplier pricing** — none exists. Nothing has been sent.
5. **Landed cost, and now a projected margin.** As of today `canSubmit` refuses with
   `NO_PROJECTED_PROFIT` unless a complete landed cost and a proposed bid price produce a positive
   projected gross profit. **List pricing is never an award value**, and a projection is never
   reported as realized profit.

**Also worth your time:** the authoritative approved-source data for MIL-PRF-32217 is **QPL-32217**
in DLA's Qualified Products Database, which needs a **DLA ASSIST registration** — a registration, not
a purchase.

---

## 3 · Employee assignments — prepared, NOT applied

**No live employee record has been created, modified or assigned.** Per your directive these are
prepared only. Each would be created through the existing `POST /api/federal/assignments` route,
which already refuses an assignment with no named person, refuses a free-text responsibility outside
the enumeration, and leaves `acknowledged_at` NULL until the assignee themselves acknowledges — a
third party cannot acknowledge on their behalf (409). All four behaviours are exercised in the
lifecycle gate, so this is the mechanism working rather than a plan for one.

| Requirement | Responsibility | Proposed assignee | Why |
|---|---|---|---|
| INTEK SPE4A627T226M | `source_supplier` | Uraj Janapurkar | the distribution-position enquiry and its follow-up |
| INTEK SPE4A627T226M | `verify_capability` | Naresh Boda | DIBBS access and QPL-32217 are yours to obtain |
| INTEK SPE4A627T226M | `confirm_deadline` | Uraj Janapurkar | the response deadline is not the 334-day ADO delivery term, and the two have been conflated before |
| Microset SPMYM227Q0262 | `source_supplier` | Uraj Janapurkar | the shelf-life-at-destination question |
| Microset SPMYM227Q0262 | `price_quote` | Naresh Boda | landed cost and the proposed bid price, which now gate submission |

⚠️ **THE DUPLICATE-ASSIGNMENT RISK IS CONCRETE, AND IT IS THE RECONCILIATION.** Three of these five
name Uraj, and he is currently **two rows** in `users` on the same `raj@abiozen.com`. Creating them
before the reconciliation is how you get either duplicate assignments — the same work on both rows —
or work routed to the row nobody is watching. **Reconcile first; create the assignments against the
surviving id.** `scripts/reconcile-duplicate-employee.js` is already in production, read-only, and
takes `--keep <id> --supersede <id> --apply`; the surviving id is your choice.

It also **does not delete** the superseded row, which is what keeps this compliant with *"do not
alter historical records"*: sixteen actor columns across nine federal tables store who-did-what as
plain text with **no foreign key** to `users`, so deleting the row raises no error, cascades
nothing, and silently makes that history unreadable. It deactivates and annotates instead, and
repoints only assignments still `open` or `blocked` — scoped by status, so settled work is out of
reach by construction rather than by care.

⚠️ **A guard you will meet:** `prpa_assignment_guard()` refuses a `due_on` after the requirement's
response deadline — it refused `2026-12-20` against a `2026-12-07` deadline during testing. So due
dates must sit inside the response window, which for INTEK cannot be set until the complete
solicitation is read. That is a reason to get DIBBS access before creating the assignments, not a
reason to pick a date.

**Not assigned:** Palash Das (left the organization — no new assignments), Navya Reddy (compliance,
not supplier commercial contact), Manohar Inakollu (Adifice technical platform support only, and
**Adifice Technologies is excluded from federal contracting**). Prasanthi may coordinate and
cross-check, which is her stated remit, but is not an assignee on a federal requirement.

---

## What I need from you

| # | Decision | Consequence of not deciding |
|---|---|---|
| 1 | **Approve sending both texts**, or name edits | No supplier has been contacted, so no requirement can be commercially qualified. This is the only blocker on the revenue path |
| 2 | **Confirm the sender** — you as Director, or Uraj | The texts are otherwise final; only the signature block changes |
| 3 | **DIBBS access** and a **DLA ASSIST registration** | INTEK stays NO-BID on an unread solicitation, whatever the supplier answers |
| 4 | **Renew SAM before 2026-12-30** | Gates any award independent of all of the above. Nearest hard deadline |
| 5 | **Authorize creating the five assignments** | They stay prepared and unapplied |

**What has not happened, stated plainly:** nothing sent, no supplier contacted, no government
submission, no financial commitment, no live employee record touched, and no claim made anywhere that
ABIOZEN is an approved source, an authorised distributor, or holds a certification it does not hold.
