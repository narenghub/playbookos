# Track B — inspection of existing capabilities before any new module

**Date:** 2026-12-06 · **Company:** ABIOZEN LLC (exclusive federal contracting entity)
**Directive:** *"Before creating new modules or tables, inspect the existing Revenue & Orders,
Procurement Agent, inventory, financial, office outcomes, audit and business-memory capabilities.
Reuse existing functionality wherever appropriate."*

This is the inspection, measured against the code — not a plan. Every column list below was read
from the live schema definitions, not recalled.

---

## 1. Revenue & Orders — `orders` (`src/lib/db.js:162`)

```
id, order_date, amount, buyer_type, product_category, status, notes, payment_confirmed
```

**Not reusable for government award records.** Three measured reasons:

1. **No `company_id`.** Every federal table in this codebase is company-scoped, and the kernel
   enforces it with a composite `FOREIGN KEY (run_id, company_id) … MATCH FULL`. An `orders` row
   cannot carry an ABIOZEN-only award without defeating the isolation rule that
   `cross-company work is refused by the database` exists to protect.
2. **No line items.** `amount REAL` is a single scalar. A federal award has CLINs with per-line
   quantity, unit of issue, unit price and delivery obligation — the exact structure whose absence
   produced the quantity error on 2026-12-05 (4/2 instead of 32/250).
3. **No contract reference.** No solicitation id, no award number, no modification lineage.

`payment_confirmed INTEGER DEFAULT 0` is a boolean. Track B item 5 requires partial payments and
outstanding receivables, which a boolean cannot express.

**Verdict: new award/line-item tables are required.** Not reuse.

## 2. Procurement Agent — `src/lib/agents/procurement-agent.js`, `src/lib/office/procurement-rfq.js`

**Reusable, and it is the correct foundation for Track B item 2 (supplier purchase orders).**

What already exists and should be reused verbatim rather than reimplemented:

- `resolveAuthorizedPrincipal(companyId)` — resolves the explicitly authorized company principal
  from `company_signatories`, and **refuses** on `not_configured`, `ambiguous`, `user_missing`,
  `user_inactive`, `domain_mismatch`, `incomplete_authorization`, `config_unavailable`.
- The approval gate and the recipient policy that already govern outbound supplier RFQs.
- `a supplier RFQ cannot be sent twice` (gate check) — the idempotency a PO also needs.

A purchase order is a governed outbound commitment with a signatory and an approval, which is
precisely what this module already is. **Extend it; do not create a parallel send path.**

## 3. RFQ tables — `rfq_requests` / `rfq_responses` (`src/lib/db.js:790`, `:806`)

```
rfq_requests:  molecule_name, cas_number, target_quantity, target_purity, gmp_required,
               week_start, status CHECK IN (pending,sent,responded,compared,approved,ordered),
               assigned_to_user_id, approval_id, UNIQUE(week_start, molecule_name)
rfq_responses: rfq_id, supplier_id, supplier_name, price_per_kg, lead_time_days,
               available_quantity, purity_offered, gmp_status, coa_available, min_order_qty
```

**Partly reusable.** `status='ordered'` is the exact hinge where a purchase order attaches, and
`rfq_responses` already carries supplier price, lead time and COA availability — the inputs to a
procurement commitment and to realized-cost calculation.

**But it cannot hold a federal line item as-is:** `UNIQUE(week_start, molecule_name)` models one
molecule per week. A solicitation line is identified by solicitation + CLIN, and two CLINs of the
same material in one week are legitimate. There is also no `company_id`.

**Verdict: reuse the response shape and the supplier-quote semantics; do not force federal CLINs
into `rfq_requests`.**

## 4. Inventory — `skus` (`src/lib/db.js:139`)

```
units_in_stock, units_sold, cost_price, sale_price, gross_margin, lead_time_days,
supplier, is_gmp, is_active
```

**Nothing to reuse for Track B item 3.** Measured gaps: no reservation primitive (a reservation is
a hold against uncommitted stock, which `units_in_stock` cannot represent), no lot or batch
identity, no COA/SDS document record, no shipment or delivery-acceptance record, no `company_id`.

`units_in_stock INTEGER` decremented on commitment would silently conflate *reserved* with
*shipped* — a measurement standing in for the property, the defect class this project has been
correcting all week.

## 5. Financial — `inquiry_quotes` (`src/lib/db.js:1060`), `molecule_pricing`

```
inquiry_quotes: quantity_kg, unit_price_usd, total_price_usd, lead_time_days,
                valid_until_date, status CHECK IN (draft,sent,accepted,expired)
```

**Quote side only.** Reusable as the pricing precedent (bounded validity, explicit status
lifecycle). No invoice record, no receivable, no payment application, no PIEE/WAWF reference.
Track B items 4 and 5 have no existing implementation.

## 6. Office outcomes — `office_outcomes` (`src/lib/office/intake-schema.js:375`)

```
company_id REFERENCES companies(id), run_id UUID, objective_id, outcome CHECK IN
(achieved,partial,no_effect,refused,failed), business_effect, effect_ref, at
FOREIGN KEY (run_id, company_id) REFERENCES agent_runs (run_id, company_id) MATCH FULL
```

**Reusable for recording the outcome of each autonomous post-award cycle.** It is already
company-scoped with the composite MATCH FULL FK, and `refused` is already a first-class outcome —
which matters, because a refused purchase order is a correct outcome, not a failure.

It is a **per-run** outcome log, not a cross-stage memory. It answers "what did this run achieve",
not "what did we learn about this supplier across four awards".

## 7. Audit — `opportunity_audit_events` (`src/lib/office/intake-schema.js:100`)

```
company_id REFERENCES companies(id), opportunity_id, action CHECK IN (…AUDIT_ACTIONS…),
actor, actor_role, at, detail jsonb
+ a constraint that a named opportunity must belong to the same company
```

**Reusable, and it is the right spine for the whole post-award lifecycle.** The `action` CHECK is
generated from an `AUDIT_ACTIONS` list, so award, modification, purchase-order, shipment, invoice
and payment events extend that list rather than needing a second audit table. `detail jsonb` is
documented in-schema as *"Read, never executed"*.

## 8. Business memory — **does not exist**

`grep -rln "business_memory\|lessons_learned\|institutional_memory" src/` returns **nothing**.

Track B item 6 — *"business memory connecting solicitation requirements, supplier performance, bid
decisions, awards, fulfillment, payment and lessons learned"* — has **no existing implementation to
reuse.** The nearest relations are `office_outcomes` (per run) and `opportunity_audit_events` (per
event). Neither joins a supplier's quoted lead time to its actual delivery performance across
awards, which is what the item asks for.

## 9. Fulfillment authorization — `fulfillment_authorizations` (`src/lib/office/intake-schema.js:357`)

```
company_id, solicitation_id, scope (the authoriser's words, not generated), authorized_by,
authorized_at, approval_id, valid_until, revoked_at …
```

**Reusable as-is.** It already has the two properties Track B's approval controls require: an
authorization is **bounded** (`valid_until`, with the in-schema note that an open-ended commitment
is how a stale decision becomes a current one) and a revocation is **recorded, never deleted**.

---

## Consequence for the Track B build

**Reuse (do not reimplement):** the procurement-agent signatory resolution and approval-gated send
path · `rfq_responses` supplier-quote semantics · `office_outcomes` for per-cycle outcomes ·
`opportunity_audit_events` as the single audit spine, extended through `AUDIT_ACTIONS` ·
`fulfillment_authorizations` for bounded, revocable authorization.

**Must be built (nothing exists):** government award + CLIN records with modification lineage ·
inventory reservation distinct from stock on hand · COA/SDS document evidence · shipment and
government delivery acceptance · invoice with contract and line-item references · payment
application supporting partial payments and outstanding receivables · business memory joining
solicitation → supplier performance → decision → award → fulfillment → payment → lesson.

**Every new table carries `company_id` and, where it belongs to an autonomous run, the composite
`(run_id, company_id) MATCH FULL` FK** — because that FK is what makes
`cross-company work is refused by the database` true rather than merely intended.

**Branch discipline:** this work lands on a separate feature branch and is validated separately.
It is not merged into the commissioning release.
---

# Addendum — completing the inspection

The first nine sections were grepped from `src/lib/db.js` and `src/lib/office/`. That was too narrow
and it missed a table. The inventory below is the complete one: **124 `CREATE TABLE` statements
across `src/`**, filtered for anything post-award.

## 10. `federal_awards` — exists, and is NOT ABIOZEN's own awards

`src/lib/connectors/schema.js`:

```
company_id, source_key TEXT NOT NULL REFERENCES source_connectors(source_key),
award_key, piid, parent_piid, awarding_agency_code, awarding_agency, awarding_sub_agency,
recipient_name, recipient_profile_id, naics_code, naics_description, psc_code, psc_description,
obligated_amount NUMERIC(18,2), pop_start_date, pop_end_date, source_url,
raw_json JSONB NOT NULL, ingested_at, last_seen_at, first_seen_sync_id, last_seen_sync_id
CONSTRAINT federal_awards_parent_sentinel_check
  CHECK (parent_piid IS NULL OR parent_piid NOT IN ('-NONE-','NONE',''))
UNIQUE INDEX idx_fa_natural_key ON federal_awards (company_id, source_key, award_key)
```

**This is ingested USAspending data about other companies' awards — market intelligence.** Four
measured reasons it is not an own-award record:

1. `source_key` is a NOT NULL FK to `source_connectors`. Every row arrived from an external sync by
   definition. An award ABIOZEN receives does not arrive through a connector.
2. `recipient_name` / `recipient_profile_id` identify the **awardee**. Were these ABIOZEN's own
   awards, the recipient would be constant and the columns pointless.
3. `raw_json JSONB NOT NULL` stores the upstream payload — an ingestion record, not a contract
   ABIOZEN must perform against.
4. No line items, no modification lineage, no delivery obligations, no invoice or payment linkage —
   none of Track B items 1, 4 or 5.

**Consequence: the own-award table must take a different name** (`government_contract_awards`, or
similar) and must never be conflated with this one in a query or a report. Reuse two things from it:
the natural-key unique index (the comment on it is right — an application-side existence check races
itself under concurrency), and the `parent_piid` sentinel CHECK. PR-1 measured **3 of 10** awards
carrying `-NONE-` verbatim; stored as-is, every later join on `parent_piid` matches unrelated
standalone awards — a wrong answer, not an empty one.

## 11. `psc_award_benchmarks` — reusable, and the right input for profitability

```
psc_code, naics_code, window_years, award_count, p25_usd, median_usd, p75_usd,
source_key DEFAULT 'usaspending', computed_at
PRIMARY KEY (psc_code, naics_code, window_years)
```

Award-value percentiles per PSC/NAICS computed from USAspending. **This is the market comparator a
proposal's profitability assessment needs** (Track B item 5, and the pricing sanity check in item
4): a quoted price can be placed against p25/median/p75 for the same PSC rather than judged in
isolation. `award_count` is carried alongside, so a benchmark computed from four awards can be
distinguished from one computed from four hundred — a percentile without its sample size is the
kind of figure that gets quoted as if it were authoritative.

## 12. `suppliers` — the performance fields exist, but as defaulted scalars

```
reliability_score INTEGER DEFAULT 50 CHECK (reliability_score BETWEEN 0 AND 100),
avg_response_days REAL DEFAULT 3,
total_orders INTEGER DEFAULT 0,
gmp_certified INTEGER DEFAULT 0
```

Track B item 6 asks for supplier performance. These columns look like the answer and are not.

**A supplier nobody has ever transacted with reads as 50/100 reliable with a 3-day response time.**
Those are not measurements; they are placeholders shaped like measurements — the same defect class
this project has been correcting all week (a budget that is counted standing in for one that is
bounded; a timestamp standing in for a verification having happened). A score of 50 is
indistinguishable from a genuinely middling supplier, and `avg_response_days = 3` will be read as
observed behaviour by anyone who did not read the DDL.

**For item 6, supplier performance must be DERIVED** — quoted lead time against actual delivery
date, quoted price against invoiced price, confirmations against commitments — from the
purchase-order and delivery records that do not yet exist. The derived value may be written back
here, but only where a row records that it was computed and from how many observations. Nothing
should read `reliability_score` as evidence until then.

Also: no `company_id`. Suppliers are shared reference data in this schema.

## 13. `supplier_outreach_log` — reusable for supplier confirmations

```
rfq_id, supplier_id, email_sent_to, email_subject, email_body,
sent_at, replied_at, reply_text,
status CHECK (status IN ('sent','replied','no_response'))
```

**Reusable for Track B item 2's confirmation half.** It already records the outbound body verbatim,
the reply, and a three-state outcome in which `no_response` is explicit rather than inferred from a
NULL — which is the correct shape, because "we have not heard back" and "we never asked" are
different facts. No `company_id`.

## 14. The complete negative finding

**124 tables, and not one of them is:** an own-award or CLIN record · a purchase order · an
inventory reservation distinct from stock on hand · a lot or batch identity · a COA/SDS document
record · a shipment or government delivery acceptance · an invoice · a payment application · a
receivable · a business memory joining solicitation to supplier performance to decision to award to
fulfilment to payment to lesson.

The only tables matching an award/invoice/payment/order/inventory keyword at all are
`federal_awards` (external intelligence, §10), `orders` (marketplace revenue, §1),
`psc_award_benchmarks` (percentiles, §11), `reorder_campaigns`, `alert_deliveries` (notifications,
not shipments) and `gmail_draft_inventory` (mailbox drafts, not stock). **None is a post-award
capability.** Track B is a build, not a wiring-up, and the earlier sections' verdict stands — with
the correction that it must be built *beside* `federal_awards`, not on top of it.

## 15. Correction to the liveness query in `scripts/capture-operational-evidence.js`

Measured from `src/lib/connectors/schema.test.js`:

```
status IN ('running','completed','failed','ceiling_reached','refused')
calls_made >= 0 AND (call_ceiling IS NULL OR calls_made <= call_ceiling)
daily_call_ceiling IS NULL OR daily_call_ceiling > 0
```

There is **no `outcome` column** on `source_sync_runs`; the successful-run predicate is
`status = 'completed'`. And the three non-success statuses must be counted **separately**:
`ceiling_reached` is the budget working, `refused` is a guard working, and only `failed` is a fault.
Collapsing them into one "failures" figure would report two correct behaviours as faults.

`daily_call_ceiling` NULL means **unmetered** — the DDL comment is explicit that a ceiling of 0
"would read as 'no quota' to a careless caller and 'never sync' to a careful one". That is exactly
consistent with making the SAM harvest REFUSE on a NULL ceiling: unmetered is the condition that
must not run unattended.

`source_connectors` deliberately carries no `company_id` — "that USAspending needs no key is a fact
about the world, not tenant data" — so a liveness report is correctly company-agnostic.
