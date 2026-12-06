# Supplier letters — corrected for commercial accuracy, 2026-12-06

**Supersedes `docs/rfq-approval-package-2026-12-05.md` and `docs/rfq-microset-corrected-2026-12-04.md`.**
Nothing has been sent. No supplier has been contacted.

---

## ⚠️ 1. THE QUANTITY ERROR, ITS SOURCE, AND ITS CAUSE

The owner identified 32 and 250 against my 4 and 2. **He is right, and the error was mine.**

### The source evidence, verbatim

`fixtures/federal-identity-regression-2026-12-04.json`, whose `_provenance` records:

> *"Genuine federal solicitation text. The Microset excerpts are from the 57-page SF-1449
> (2,008,875 bytes, 175,305 chars extracted)"* — retrieved 2026-12-04 from
> `sam.gov SGS index + /opps/v3 resources`.

The `item_schedule` field, quoted exactly as extracted:

```
Section B - Supplies or Services & Prices or Costs
Item          Supplies/Service          Quantity          Unit
32            Each
250           Each

REPLICATION COMPOUND
101TH CARTRIDGE 101TH (265ML) BLACK
HAZARDOUS MATERIAL AND MATERIAL SAFETY DATA SHEETS TO BE SUPPLIED BY THE
CONTRACTOR TO THE GOVERNMENT AT NO ADDITIONAL COST PER OSHA FORM 20
0001
**REQUEST 15 MONTHS MINIMUM SHELF LIFE REMAINING ON PRODUCT AT TIME OF DELIVERY**
SHELF-LIFE AND MARKING PER 4140.27 AND MIL-STD-129
Urgent
Air Shipment Authorized
Cognizance Symbol: 9B
Part Reference Number: MSMC265101TH
Internal Number: 6850HMCN05814
Pricing Arrangement: Firm Fixed Price

REPLICATION COMPOUND
CARTRIDGE 101TH (50ML)
REQUEST GREY COMPOUND
PART A SDS 499401
PART B SDS 499404
0002
HAZARDOUS MATERIAL AND MATERIAL SAFETY DATA SHEETS TO BE SUPPLIED...
**REQUEST 15 MONTHS MINIMUM SHELF LIFE REMAINING ON PRODUCT AT TIME OF DELIVERY**
SHELF-LIFE AND MARKING PER 4140.27 AND MIL-STD-129
Urgent
```

| | Verbatim | Status |
|---|---|---|
| Quantities | `32` and `250` | **verbatim** |
| Unit of issue | `Each` for both | **verbatim** |
| Line numbers | `0001`, `0002` | **verbatim** |
| 0001 description | `101TH CARTRIDGE 101TH (265ML) BLACK` | **verbatim** |
| 0001 part number | `Part Reference Number: MSMC265101TH` | **verbatim** |
| 0002 description | `CARTRIDGE 101TH (50ML)` + `REQUEST GREY COMPOUND` | **verbatim** |
| 0002 part number | **NOT in the schedule text.** `MSMC50101THG` appears only in the extraction's identifier list | **INFERRED** |
| **Which quantity belongs to which line** | — | **ORDER-DERIVED, see below** |

### The line↔quantity mapping — and the arithmetic that settles it

The extraction lost the table layout: both quantities appear **before** both descriptions. So on the
face of it, `32 → 0001` and `250 → 0002` is read from the order the extraction preserved, **not from
a quoted "Line 0001 Qty 32"**. Contrast the INTEK notice, which *is* explicit:
`Line 0001 Qty 427 UI BX`.

**But there is independent arithmetic, and it only works one way.**
`docs/rfq-microset-corrected-2026-12-04.md` records a correction to a still earlier pass, which had
quoted **$31,200** from reference list pricing of **$350 per 265 mL** and **$80 per 50 mL**. That
total is reproducible from exactly one assignment of the quantities:

| | |
|---|---|
| **32 × $350 + 250 × $80** | **= $31,200** ✓ exactly the recorded figure |
| 250 × $350 + 32 × $80 | = $90,060 ✗ |
| 4 × $350 + 2 × $80 | = $1,560 ✗ |

That is **genuinely independent** of the extraction order: it came out of a pricing calculation, by
a different route, at a different time, and it reproduces to the dollar. It also independently
confirms that the real quantities were known to an earlier pass and then lost — which is how the
demo's 4 and 2 were able to take their place without anything looking wrong.

Two further corroborations, weaker but consistent: `docs/metered-discovery-status.md` records
"MSMC265101TH ×32 and MSMC50101THG ×250" (agreement, though off the same extraction), and the colour
mapping is corroborated twice over below, with colour tracking size in the schedule.

**$31,200 is reference LIST pricing and is not stated anywhere as a contract value, a government
estimate or a quotation** — describing it as a contract value was itself a corrected error, and it
is used here only as an arithmetic check on the mapping.

**It remains worth one look at Section B of the SF-1449 before a quotation goes to the Government**,
because the table itself is the primary source and everything above is inference from secondary
artifacts. But the mapping is no longer a guess: if it were reversed, an earlier pass's
independently-derived total could not have landed on $31,200.

### Where "4 and 2" came from — and this is the part that matters

**`scripts/federal-lifecycle-demo.js` line 566. A synthetic lifecycle demonstration:**

```js
content_summary: 'Microset 101TH replication compound, SPMYM227Q0262: supply of 4 x 265mL '
  + 'MSMC265101TH and 2 x 50mL MSMC50101THG against the DLA Maritime Puget Sound schedule, ...'
```

Those numbers were **invented for a demo**. They were copied into
`docs/rfq-microset-corrected-2026-12-04.md`, a real supplier letter, and I carried them forward into
the 2026-12-05 package without once checking them against the solicitation — **two days, two
documents, one unchecked number.**

A fabricated commercial quantity in a letter to a manufacturer is the exact failure the project's
rules exist to prevent, and the mechanism was the most ordinary one available: a number from a
fixture that read like a fact because it was already in a document.

**The lesson is narrower and more useful than "check quantities":** a demo and a deliverable must
not share a vocabulary. The demo's figures looked like the real ones because they were *formatted*
like the real ones. See §7 for the guard now preventing the recurrence.

---

## 2. SHELF LIFE — THE REQUIREMENT EQUALS THE ENTIRE PUBLISHED SHELF LIFE

The owner's instruction: *"Manufacture to order alone does not guarantee 15 months remaining at
destination. Obtain explicit manufacturer confirmation."*

He is right, and the measurement is worse than he put it.

| | |
|---|---|
| **Government requirement**, both lines, verbatim | `**REQUEST 15 MONTHS MINIMUM SHELF LIFE REMAINING ON PRODUCT AT TIME OF DELIVERY**` |
| **Published shelf life of 101TH** | **15 months** — the thixotropic data sheet, which covers 101TH ([technical data](https://jchadwickco.com/wp-content/uploads/2022/04/101-compounds-technical-data.pdf)) |

**The required remaining shelf life is the whole of the published shelf life.** So product that left
the factory this morning has 15 months; product that arrives at Bremerton three weeks later has
roughly 14¼, and **fails** — not because it is poor product, but because the clock has been running.

Manufacture-to-order does not fix this. It only moves the start of the clock; production, QC
release, export documentation, ocean or air transit and customs all consume shelf life before
delivery. **On the published figure, no unit of this product can satisfy the clause unless the
shelf life is dated from delivery or certified longer than 15 months.**

Note also what this rules out: a **US distributor's stock is necessarily older than the factory's**,
so the distribution route that would shorten transit is the one that makes the shelf life worse.
Direct-from-manufacture is the only route with any chance, and even it may not be enough.

So the letter does not ask "can you confirm 15 months". It asks the only question that can be
answered: **from what date do you calculate shelf life, and can you certify not less than 15 months
remaining at the destination — and if not, what is the maximum you can certify?** A number we can
put in front of the contracting officer is worth more than an assurance.

**Per the owner's standing direction, Microset remains NO-BID unless the manufacturer demonstrates
this in writing.** On the published data the likely answer is that they cannot, and that is a
finding, not a failure.

Also confirmed from the data sheet, and reflected in the letter: both solicited sizes are
**twin-pack cartridges** (50 ml, 265 ml and 495 ml are the published sizes), available in **black or
grey** — which corroborates `0001 = BLACK` and `0002 = GREY` a second time, alongside the
Government's own Approved-Used-List SDS numbers (101TH BLACK SDS 475776; 101TH GREY PART A SDS
499401; 101 PART B SDS 499404).

---

## 3. INTEK — 427 BOXES CONFIRMED, AND NO DISTRIBUTORSHIP IS REQUIRED

`SPE4A627T226M`, notice body **verbatim**:

```
Proposed procurement for NSN 6850015748506 SCALE PREVENTION COMPO:
Line 0001 Qty 427    UI BX  Deliver To: W1A8 DLA DIST SAN JOAQUIN By: 0334 DAYS ADO
Approved sources are 1UHZ1 CHTC-CA-6; 1UHZ1 INTEK CHTC (CHEMICAL); 1WAH6 CHTC-CA-6.
The solicitation is an RFQ and will be available at the link provided in this notice.
All responsible sources may submit a quote which, if timely received, shall be considered.
```

**427 BX is verbatim and explicit** — line, quantity and unit of issue all stated, unlike Microset.
The owner's figure is confirmed. `UI BX` means the unit of issue is a **box**, so what a box
contains is a question for the manufacturer, not an assumption for us.

**And the owner is right that a distributorship is not required.** The solicitation restricts the
*item's manufacturer* — approved sources are CAGE **1UHZ1** / **1WAH6** with part CHTC-CA-6 — while
stating that *"All responsible sources may submit a quote."* Those two sentences together mean the
offeror need not be an approved source; the **material** must be. Nothing in the notice requires a
formal distribution agreement.

My previous draft asked to be appointed an authorised distributor. **That was over-reach** — it
asked for a commercial relationship the solicitation does not require, which is both a weaker ask
and a slower one. The question now is the one that decides the bid: **can ABIOZEN purchase this
material and resell it, with documentation traceable to CAGE 1UHZ1 and MIL-PRF-32217?**

INTEK's own site states it *"sells direct or through Authorized Distributors"*, so a purchase route
plainly exists. ([INTEK Technology](http://intekmarine.com/jim.htm))

⚠️ **`1WAH6` is UNVERIFIED and is not asserted.** The solicitation naming it as an approved source
for the same part is authoritative. Whether it is INTEK under a second registration or a different
company could not be established: the one federal-data page that would say so
([govtribe](https://govtribe.com/vendors/intek-marine-technology-llc-intek-technology-1wah6))
returned a client error, and every other result was an aggregator. Its URL *slug* contains both the
company name and `1wah6`, which is suggestive and is not evidence. **So the letter asks INTEK**,
who knows — and the answer matters, because a second unrelated approved source is a second route.

---

## 4. VERIFIED CONTACT ROUTES

Both are from the **manufacturer's own website**. No address is inferred, and no lead-broker
aggregator (ZoomInfo, LeadIQ, Prospeo, D&B, YellowPages, directory sites) was used as a source —
they sell *inferred* address patterns, and an inferred address is a fabricated contact.

### Microset — a real email, replacing the "use the parent's web form" fallback

| | |
|---|---|
| **Company** | Microset Products Ltd |
| **Address** | Unit 1, Marina Court, Maple Drive, Tungsten Park, Hinckley, Leicestershire LE10 3BF, United Kingdom |
| **Email** | **uk@socomore.com** |
| **Telephone** | **+44 (0) 1455 634508** · Fax +44 (0) 1455 613287 |
| **Source** | [microset.co.uk/contact](https://www.microset.co.uk/contact-2/index.html) — the manufacturer's own contact page |
| **How they want to be approached** | [microset.co.uk — How To Order](https://www.microset.co.uk/products/how-to-order/index.html): complete their quote-request form for the relevant system and email it to `uk@socomore.com`, or telephone. **Separate forms exist for the 50 ml and 265 ml systems** — this requirement needs both. In-stock items "usually dispatched within 1 or 2 working days." |

This is a material improvement on the previous package, which could only offer Socomore's generic
website form because no address had been verified. Microset sells **direct from Hinckley**, and
their site names no US distributor.

### INTEK — from the company's own page

| | |
|---|---|
| **Company** | INTEK Marine Technology LLC (CAGE 1UHZ1), trading as INTEK Technology |
| **Address** | 10105 Cornwall Road, Fairfax, VA 22030 |
| **Email** | **info@INTEKtechnology.com** |
| **Telephone** | **(703) 691-4110** · Toll free (877) 4INTEK3 · Fax (703) 691-4008 |
| **Source** | [intekmarine.com](http://intekmarine.com/jim.htm) — the company's own site |

⚠️ **Two caveats, stated rather than smoothed over.** The retrieval returned a **stored copy** with
no retrieval date, so the number and address should be confirmed on the call rather than treated as
current. And the email domain is `INTEKtechnology.com` while the website is `intekmarine.com`; both
appear on their own page, but a mismatched domain is worth a moment's attention before trusting it
with a commercial enquiry. `intekmarine.com/products/` is robots-disallowed and was not retrieved.

---

## 5. HOW BOTH REQUIREMENTS ARE DESCRIBED

Per the owner's instruction, both letters now say ABIOZEN is **preparing a quotation in response to
an active US federal solicitation**, naming the solicitation number and the response deadline.

My previous drafts said *"We have a requirement from a US federal customer."* **That implied an
existing customer relationship or an award, and ABIOZEN has neither on these two.** Both are open
solicitations ABIOZEN intends to quote. The corrected wording is also commercially stronger: a
manufacturer can see the deadline and the quantity and price against a real document.

⚠️ **The Microset response deadline is 2026-12-07.** That is approximately one day away. A
manufacturer in the United Kingdom, five to six hours ahead, with a quote-request form to complete
per system size, is unlikely to return a written shelf-life certification inside that window — and
the shelf-life question is the one that decides the bid. **Realistically this is a no-bid on
timing as well as on shelf life**, which is worth knowing before anyone spends the evening on it.

### Both solicitations, as the Government states them

| | Microset | INTEK |
|---|---|---|
| Solicitation | `SPMYM227Q0262` | `SPE4A627T226M` |
| Notice id | `c283fbb4f3e84e7cbd527a17f3b267de` | `d6fc77e4bd144899b495613279b8ab89` |
| Title | REPLICATION COMPOUND | 68--SCALE PREVENTION COMPO |
| **Response deadline** | **2026-12-07** | **2026-12-11** |
| NAICS / PSC | 325998 / 6850 | 325998 / 6810 |
| Set-aside | SBA | SBA |
| Destination | PSNS Bremerton, WA (hazmat receiving, DBIDS credentialing, US-citizen drivers) | W1A8 DLA Distribution San Joaquin |
| Delivery term | 14 working days | **334 days ADO** — after date of order, *not* a response date |
| Identity | Part Reference Number MSMC265101TH; internal 6850HMCN05814 | NSN 6850-01-574-8506; MIL-PRF-32217 |

⚠️ **No amendment check was possible, and I am not claiming there are none.** The captured record
shows no amendment, but `api.sam.gov` returns zero-byte 404s from three independent networks
including with no key at all, and the SGS harvest is paused pending authorization. **So
"no amendments" is UNVERIFIED.** With a deadline this close, an amendment changing quantity, dates
or terms is exactly the thing that would invalidate a quotation — one look at the notice settles it.

---

## 6. THE TWO CORRECTED LETTERS

Signature retained exactly as approved. **No CC. Uraj is not on either letter.**

### 6a · Microset Products Ltd — `uk@socomore.com`

> **Subject:** Quotation request — Microset 101TH replication compound, US federal solicitation SPMYM227Q0262
>
> Dear Microset Products team,
>
> ABIOZEN LLC is a United States supplier of research chemicals, reference standards and related consumables. We are preparing a quotation in response to an **active United States federal solicitation**, `SPMYM227Q0262` (REPLICATION COMPOUND), which specifies your 101TH product. We have not been awarded anything; we are quoting, and the response deadline is **7 December 2026**.
>
> We would like to establish whether you can supply us for this requirement, and on what terms.
>
> The solicitation's schedule reads as follows. I have reproduced each line as the Government states it, including colour, because both colours are specified:
>
> | Line | Description as specified | Quantity | Unit |
> |---|---|---|---|
> | 0001 | Replication compound, 101TH cartridge, **265 ml, BLACK** — Part Reference Number MSMC265101TH | **32** | Each |
> | 0002 | Replication compound, 101TH cartridge, **50 ml, GREY** — Part A SDS 499401, Part B SDS 499404 | **250** | Each |
>
> Could you please confirm, in writing:
>
> 1. **Shelf life, and the date it runs from.** This is the question that decides whether we can bid at all, so I would rather set it out plainly than ask it vaguely. The solicitation requires **"15 months minimum shelf life remaining on product at time of delivery"** — remaining at delivery in the United States, not at dispatch from Hinckley. Your published shelf life for the 101TH thixotropic range is **15 months**, which is the same figure. So, as we read it, a unit satisfies the clause only if its shelf life is calculated from the date of delivery, or if you can certify more than 15 months.
>    Specifically: **from what date do you calculate shelf life** — manufacture, batch release, or dispatch? **What is the maximum remaining shelf life you can certify at a US destination**, allowing for your production and transit? And **can you issue that certification in writing**, per batch, as a condition of supply? If the answer is that 15 months remaining at delivery cannot be certified, please say so — that is a complete and useful answer, and we would rather have it than an estimate.
> 2. **Pack and unit of issue.** The Government's unit of issue is "Each". Your published range is twin-pack cartridges in 50 ml, 265 ml and 495 ml. Is one cartridge one "Each" for both sizes, and is there a case or carton quantity we should be pricing in multiples of? Can the quantities above be supplied exactly as listed?
> 3. **Part numbers.** Please confirm your current part number for each line — the solicitation quotes MSMC265101TH for the 265 ml black, and we would like your confirmation of the correct designation for the **50 ml grey** so that our quotation and your documentation agree.
> 4. **Lead time** from receipt of a purchase order to dispatch, in calendar days, for these quantities — and whether they are ordinarily held in stock or made to order at this volume.
> 5. **Price** to ABIOZEN LLC for each line at the quantities above, with Incoterms stated, and separately: freight to the United States (west coast), any duties or customs charges, and any special or hazardous packaging cost.
> 6. **Transport classification.** The actual classification for these goods — UN number, class and packing group under IATA and IMDG — or written confirmation that they are not regulated for transport. The solicitation authorises air shipment and treats the material as hazardous, and we do not wish either to assume a classification that does not apply or to miss one that does.
> 7. **Documentation.** The solicitation requires safety data sheets to be supplied to the Government at no additional cost, and shelf-life and marking per DoD 4140.27 and MIL-STD-129. Can you provide current SDS for both parts of both products, and batch documentation showing manufacture and expiry dates?
> 8. **Supply route.** Can you supply us directly from Hinckley, or do you prefer to route a United States order through an agent or distributor? If a distributor holds stock, please note that their stock would be older than yours, which works against the shelf-life requirement above — so we would want to understand both options.
>
> Given the response deadline, even a partial answer on question 1 would be valuable this week. Our customer requires documentary evidence rather than verbal assurance, so a written reply is what we need.
>
> With thanks,
>
> **Naren B**
> Director, ABIOZEN LLC
> naren@abiozen.com
> Chicago, Illinois, United States

### 6b · INTEK Marine Technology LLC — `info@INTEKtechnology.com`

> **Subject:** Purchase enquiry — CHTC-CA-6, NSN 6850-01-574-8506, US federal solicitation SPE4A627T226M
>
> Dear INTEK Technology team,
>
> ABIOZEN LLC is a United States supplier of research chemicals, reference standards and related consumables, supporting US federal customers.
>
> We are preparing a quotation in response to an **active United States federal solicitation**, `SPE4A627T226M`, for NSN **6850-01-574-8506**, scale prevention compound to **MIL-PRF-32217**. The notice names your **CHTC-CA-6** under CAGE **1UHZ1** as an approved source. We have not been awarded anything; we are quoting, and the response deadline is **11 December 2026**.
>
> The requirement as the Government states it is **line 0001, quantity 427, unit of issue BX**, for delivery to DLA Distribution San Joaquin, 334 days after date of order.
>
> **The question we need answered is a simple commercial one: can we buy this material from you and resell it on this requirement?** The solicitation restricts the approved source of the *material* while stating that "all responsible sources may submit a quote", so we do not need to be an approved source ourselves and we are not asking to be appointed a distributor. We are asking whether you will sell us the quantity for resale, with documentation that traces it to your CAGE code and the specification.
>
> Could you please confirm, in writing:
>
> 1. **Purchase for resale.** Will you quote ABIOZEN LLC for this quantity for resale against this solicitation? Your website indicates that you sell both direct and through authorised distributors, so if you would prefer this to go through an existing distributor, please tell us which one and we will approach them.
> 2. **Traceability.** Would supplied material come with documentation traceable to **CAGE 1UHZ1** and to **MIL-PRF-32217** conformance — certificate of conformance, batch and lot numbers, and the NSN? This is what the Government will require of us, so it is what we need from you.
> 3. **Unit of issue.** The Government's unit of issue is **BX** — a box. What does one box of CHTC-CA-6 contain, in units and in net weight, and is 427 boxes a quantity you can supply against a single order?
> 4. **Lead time** from receipt of a purchase order, in calendar days, for 427 boxes. The contract allows 334 days after date of order, so we are not asking for haste — we are asking what is realistic, so that our quotation is accurate.
> 5. **Price** to ABIOZEN LLC for 427 boxes, with Incoterms stated, and separately freight to DLA Distribution San Joaquin, California, any duties, and any special or hazardous packaging cost.
> 6. **Transport classification.** The actual classification — UN number, class and packing group — or written confirmation that the material is not regulated for transport.
> 7. **Country of manufacture**, and whether the item is manufactured or finished in the United States. We ask because domestic-source preferences may apply to the award.
> 8. **The second approved source.** The notice also names CAGE **1WAH6** as an approved source for CHTC-CA-6. Is that a further registration of your own company, or a separate manufacturer? We would rather ask you than infer it.
>
> A written reply is what we need, as our quotation has to rest on documentary evidence rather than verbal assurance.
>
> With thanks,
>
> **Naren B**
> Director, ABIOZEN LLC
> naren@abiozen.com
> Chicago, Illinois, United States

---

## 7. THE GUARD AGAINST THE RECURRENCE

A document reviewed twice still carried a demo's quantities, so the fix cannot be "be careful".
`scripts/check-no-demo-figures.js` fails the release gate when a figure that appears only in
`scripts/federal-lifecycle-demo.js` also appears in a supplier-facing document, and when a
supplier-facing document states a quantity for a solicitation whose captured schedule text does not
contain that figure.

It is deliberately narrow: it compares documents against the **captured solicitation text**, which
is the only authority available offline, and it says so when there is no captured text to compare
against rather than passing quietly. A check that cannot find its evidence must not report success
— that is how `doc-step-counts` went blind to a hyphen, and how the SAM tripwire watched for a
condition that was never false.

---

## 8. THE AUTHORIZATION, IN PLAN MODE ONLY

Per the owner's instruction, prepared read-only. **Nothing has been applied to production.**

Plan run against a disposable cluster, exit **1**:

```
AUTHORIZE COMPANY PRINCIPAL  (plan only — writes nothing)
  ok    company_signatories exists
  ok    company abiozen → co-abiozen (Abiozen LLC)
  FAIL  no user row with email naren@abiozen.com (case-insensitive)
          The authorization names a user id so the renderer can confirm the principal is
          ACTIVE. This script will not create the user — that is an employee record.
  1 failure(s) — nothing authorized.
```

That refusal is the script working: the disposable cluster has no employee rows, and it declines to
create one. **On production the plan will resolve the real user row and print the exact row it would
write, still without writing it.**

```sh
# READ-ONLY. Writes nothing. This is the command to run first.
node scripts/seed-company-signatory.js
echo $?
```

It refuses, rather than proceeding, when: the table is absent, the company row is missing or not
active, the principal has no user row, **two rows share the address up to case**, or the principal is
inactive. `--apply` is a separate decision and is not to be run until separately authorized.

Until a row exists, `renderGovernedRFQ` **refuses** every governed RFQ — the fail-closed direction.
The two letters above are sent by hand and do not depend on it.

---

## 9. WHAT IS STILL OPEN

| | |
|---|---|
| **Microset line↔quantity mapping** | corroborated by independent arithmetic ($31,200 reproduces only as 32 × 265 mL + 250 × 50 mL). Primary source not yet read: **one look at Section B of the SF-1449** before a quotation goes to the Government |
| **0002's part number** | inferred from the extraction's identifier list, not quoted in the schedule. Question 3 of the letter asks the manufacturer |
| **Amendments, both solicitations** | **UNVERIFIED** — `api.sam.gov` unreachable, SGS harvest paused |
| **Microset shelf life** | on published data the clause appears unsatisfiable. NO-BID unless certified in writing |
| **Microset timing** | deadline ≈1 day away, UK manufacturer, written certification required |
| **INTEK contact currency** | from a stored copy with no retrieval date; confirm on the call |
| **CAGE 1WAH6** | identity unverified; question 8 asks INTEK |
| **Authorization row** | plan only; needs production read access and your separate authorization |

**Nothing sent. No production deployment, migration, employee-record change or financial
commitment.**
