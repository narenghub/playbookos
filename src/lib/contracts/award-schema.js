'use strict';

//
// TRACK B — ABIOZEN'S OWN GOVERNMENT CONTRACTS
//
// Owner directive 2026-12-06 item 5, previously authorized: award records, purchase orders,
// fulfilment, invoicing, payment reconciliation and business memory, reusing existing
// infrastructure, on a separate branch, not merged into the commissioning release.
//
// ⚠️ THE FIRST RULE: *"Do not confuse third-party federal award intelligence with ABIOZEN's own
// contracts."*
//
// `federal_awards` already exists and is NOT this. It is ingested USAspending data about OTHER
// companies' awards — `source_key` is a NOT NULL FK to `source_connectors`, `recipient_name` is
// the awardee, and `raw_json` holds the upstream payload. Every row arrived from a sync. An award
// ABIOZEN receives does not arrive through a connector.
//
// So these tables take different names and nothing joins the two. What IS reused from it: the
// natural-key unique index (an application-side existence check races itself under concurrency),
// and the `-NONE-` sentinel CHECK — PR-1 measured 3 of 10 awards carrying that literal, and stored
// as-is every later join on a parent id matches unrelated standalone awards, which is a wrong
// answer rather than an empty one.
//
// ── WHAT IS REUSED RATHER THAN REBUILT ──────────────────────────────────────
//
//   opportunity_audit_events   the audit spine. Append-only by trigger, company-scoped, with an
//                              enumerated action list. Award, PO, shipment, invoice and payment
//                              events EXTEND that list rather than needing a second audit table.
//   fulfillment_authorizations already bounded (`valid_until`) and revocable-not-deletable. A
//                              purchase order is authorised through it, not through a new flag.
//   office_outcomes            per-run outcome, with `refused` already a first-class result.
//   procurement-agent          the signatory resolution and the approval-gated send path. A
//                              purchase order is a governed outbound commitment with a signatory
//                              and an approval, which is precisely what that module already is.
//   psc_award_benchmarks       p25/median/p75 by PSC and NAICS, for realized-margin comparison.
//
// ── TEXT UNIONS, NOT pgEnum ─────────────────────────────────────────────────
//
// This repo runs 79 text unions against 31 enums, and the reason is in the `interviews` table's
// own comment: `ALTER TYPE ADD VALUE` is IRREVERSIBLE. A status set that will certainly grow —
// and a contract lifecycle is the definition of one — does not belong in an enum. Validity is
// enforced by CHECK, which can be altered.
//

const VERSION = '2026-12-06.government-contracts.v1';

const AWARD_STATUSES = Object.freeze([
  'awarded', 'in_performance', 'delivered', 'invoiced', 'paid', 'closed', 'terminated', 'disputed',
]);

const PO_STATUSES = Object.freeze([
  'draft', 'pending_approval', 'approved', 'issued', 'acknowledged', 'shipped', 'received',
  'cancelled', 'refused',
]);

const SQL = [
  // ── 1. THE AWARD ──────────────────────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS government_contract_awards (
     id                   TEXT PRIMARY KEY,
     company_id           TEXT NOT NULL REFERENCES companies(id),
     -- The solicitation this award came from, when we tracked it. NULLABLE on purpose: an award
     -- can arrive for a solicitation nobody recorded, and refusing to store it would lose the
     -- contract to protect a foreign key.
     opportunity_id       TEXT REFERENCES federal_opportunities(id),
     contract_number      TEXT NOT NULL,
     delivery_order_number TEXT,
     -- Modification lineage. A modification is a ROW, not an edit: the history of what was agreed
     -- when is the thing a dispute turns on.
     parent_award_id      TEXT REFERENCES government_contract_awards(id),
     modification_number  TEXT,
     awarding_agency      TEXT,
     award_date           DATE NOT NULL,
     -- Total as awarded. Line items carry the detail; this is what the contract says.
     total_value_usd      NUMERIC(18,2),
     currency             TEXT NOT NULL DEFAULT 'USD',
     status               TEXT NOT NULL DEFAULT 'awarded',
     -- Who recorded it, and from what. An award is entered by a person from a document; it is not
     -- harvested, and the evidence of that entry belongs beside it.
     recorded_by          TEXT NOT NULL,
     recorded_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     source_document      TEXT,
     notes                TEXT,
     created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CONSTRAINT gca_status_check CHECK (status IN (${AWARD_STATUSES.map((s) => `'${s}'`).join(',')})),
     -- Borrowed from federal_awards, and for the same measured reason: a stored '-NONE-' makes
     -- every later parent join match unrelated standalone awards.
     CONSTRAINT gca_parent_sentinel_check
       CHECK (parent_award_id IS NULL OR parent_award_id NOT IN ('-NONE-','NONE','')),
     -- A modification must name what it modifies, and an original must not claim to be one.
     CONSTRAINT gca_modification_consistent
       CHECK ((modification_number IS NULL AND parent_award_id IS NULL)
           OR (modification_number IS NOT NULL AND parent_award_id IS NOT NULL)),
     CONSTRAINT gca_currency_shape CHECK (currency ~ '^[A-Z]{3}$')
   )`,
  // One contract number per company, including its delivery order. The unique index rather than an
  // application check, because two operators entering the same award at once is ordinary.
  `CREATE UNIQUE INDEX IF NOT EXISTS gca_natural_key
     ON government_contract_awards (company_id, contract_number, COALESCE(delivery_order_number, ''),
                                    COALESCE(modification_number, ''))`,
  `CREATE INDEX IF NOT EXISTS gca_by_company_status
     ON government_contract_awards (company_id, status, award_date DESC)`,

  // ── 2. LINE ITEMS (CLINs) ────────────────────────────────────────────────
  //
  // The absence of this table is the whole reason a supplier RFQ once carried quantities of 4 and
  // 2 for a requirement whose notice stated 32 and 250: there was nowhere for an authoritative
  // quantity to live, so a demo fixture's numbers filled the vacuum.
  `CREATE TABLE IF NOT EXISTS government_contract_line_items (
     id                   TEXT PRIMARY KEY,
     company_id           TEXT NOT NULL REFERENCES companies(id),
     award_id             TEXT NOT NULL REFERENCES government_contract_awards(id) ON DELETE CASCADE,
     clin                 TEXT NOT NULL,
     description          TEXT,
     part_number          TEXT,
     nsn                  TEXT,
     quantity             NUMERIC(18,4) NOT NULL,
     unit_of_issue        TEXT NOT NULL,
     unit_price_usd       NUMERIC(18,4),
     -- Where the quantity CAME FROM, carried with it. An explicitly stated quantity and one
     -- inferred from a flattened PDF table are not the same kind of fact, and a commercial
     -- commitment may only be generated from the former without a human confirming.
     quantity_source      TEXT NOT NULL DEFAULT 'stated',
     quantity_confirmed_by TEXT,
     quantity_confirmed_at TIMESTAMPTZ,
     -- Delivery obligation. RELATIVE terms stay relative: 334 DAYS ADO is measured from an order,
     -- and resolving it to a date before the order exists invents one.
     delivery_days        INTEGER,
     delivery_basis       TEXT,
     delivery_required_by DATE,
     created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CONSTRAINT gcli_quantity_positive CHECK (quantity > 0),
     CONSTRAINT gcli_quantity_source_check
       CHECK (quantity_source IN ('stated','positional','manual')),
     -- A quantity that was inferred rather than stated must be confirmed before anything
     -- commercial is generated from it. The constraint records the confirmation; the application
     -- refuses the commitment.
     CONSTRAINT gcli_confirmation_consistent
       CHECK ((quantity_confirmed_by IS NULL) = (quantity_confirmed_at IS NULL)),
     CONSTRAINT gcli_delivery_basis_check
       CHECK (delivery_basis IS NULL OR delivery_basis IN ('ADO','ARO','absolute'))
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS gcli_award_clin
     ON government_contract_line_items (award_id, clin)`,

  // ── 3. SUPPLIER PURCHASE ORDERS ──────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS supplier_purchase_orders (
     id                   TEXT PRIMARY KEY,
     company_id           TEXT NOT NULL REFERENCES companies(id),
     award_id             TEXT REFERENCES government_contract_awards(id),
     line_item_id         TEXT REFERENCES government_contract_line_items(id),
     supplier_id          TEXT,
     supplier_name        TEXT NOT NULL,
     po_number            TEXT NOT NULL,
     quantity             NUMERIC(18,4) NOT NULL,
     unit_of_issue        TEXT NOT NULL,
     unit_cost_usd        NUMERIC(18,4),
     currency             TEXT NOT NULL DEFAULT 'USD',
     status               TEXT NOT NULL DEFAULT 'draft',
     -- A purchase order is a FINANCIAL COMMITMENT. It is issued only against an approval and by a
     -- named signatory — the same two controls the supplier RFQ path already enforces, reused
     -- rather than reinvented.
     approval_id          TEXT,
     signatory_user_id    TEXT,
     issued_at            TIMESTAMPTZ,
     acknowledged_at      TIMESTAMPTZ,
     expected_delivery    DATE,
     notes                TEXT,
     created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CONSTRAINT spo_status_check CHECK (status IN (${PO_STATUSES.map((s) => `'${s}'`).join(',')})),
     CONSTRAINT spo_quantity_positive CHECK (quantity > 0),
     CONSTRAINT spo_currency_shape CHECK (currency ~ '^[A-Z]{3}$'),
     -- An issued PO must carry its approval and its signatory. The database refuses an
     -- unauthorised commitment rather than trusting every call site to check.
     CONSTRAINT spo_issued_requires_authority
       CHECK (status NOT IN ('issued','acknowledged','shipped','received')
              OR (approval_id IS NOT NULL AND signatory_user_id IS NOT NULL AND issued_at IS NOT NULL))
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS spo_natural_key
     ON supplier_purchase_orders (company_id, po_number)`,
  `CREATE INDEX IF NOT EXISTS spo_by_award ON supplier_purchase_orders (award_id, status)`,
];

module.exports = { VERSION, SQL, AWARD_STATUSES, PO_STATUSES };
