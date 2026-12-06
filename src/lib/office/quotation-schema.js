'use strict';

//
// SUPPLIER QUOTATIONS FOR A FEDERAL OPPORTUNITY — STAGE 8 OF THE CHAIN
//
// Owner directive 2026-12-06 item 1 lists the workflow stage by stage, and stage 8 is "Supplier
// quotation recording". It did not exist. This is it.
//
// ── WHAT WAS ACTUALLY BROKEN, STATED PRECISELY ─────────────────────────────
//
// `opportunity_proposals` already carries `supplier_quote_ref` and `supplier_quote_verified_at`,
// and `POST /federal/proposals/:id/commercial-terms` already REFUSES terms without them. Its own
// refusal text reads:
//
//     "a landed cost with no supplier quotation behind it is a number somebody typed. WHICH
//      quotation and WHEN it was verified are what make it evidence."
//
// That is exactly right, and the route then accepted a non-empty STRING. `commercial-terms.js`
// does `String(t.supplier_quote_ref).trim()` and nothing else: there was no quotation table, so
// the reference pointed at nothing, nobody could check that the referenced quotation existed, and
// `supplier_quote_ref: 'Q-2026-001'` satisfied the gate whether or not any such quotation had ever
// been received.
//
// A REQUIRED FIELD STANDING IN FOR THE EVIDENCE IT NAMES. The same substitution this project keeps
// finding: `pgrep -c` standing in for a live process, an import batch standing in for a live feed,
// a timestamp standing in for a verification having happened. Here the cost is a bid price and a
// Director's approval resting on a number with no document behind it.
//
// ── WHY A NEW TABLE RATHER THAN REUSING `rfq_responses` ────────────────────
//
// `rfq_responses` is a real quotation table with real columns and a real write path, and it is NOT
// this. It hangs off `rfq_requests`, which is keyed on `molecule_name` + `week_start` with a
// `UNIQUE(week_start, molecule_name)` — the weekly molecule-sourcing cycle. Its price column is
// `price_per_kg`. A federal line item is quantity 427, unit of issue BX, where one BX is six
// eight-pound containers; `price_per_kg` cannot express that, and bolting an opportunity_id onto a
// live table whose uniqueness is weekly would mix two cycles with different keys.
//
// So federal quotations get their own table, and the join that was missing is made explicit.
// `opportunity-schema.js` made the same call for the same reason and wrote down the cost: "two
// tables describe solicitations ... when the tracker is proven, the right move is to merge them
// deliberately, not to have pre-merged them on a guess."
//
// ── ISOLATED TEST EVIDENCE IS A FIRST-CLASS, LABELLED STATE ───────────────
//
// Owner directive 2026-12-06 item 1: "Where external quotations or government responses are
// unavailable, use explicitly labelled isolated test evidence to validate the receiving workflow.
// Never fabricate live business evidence."
//
// So `is_test` exists, and `fsq_test_evidence_labelled` makes the label and the kind agree in BOTH
// directions: a row with `evidence_kind = 'isolated_test'` MUST have `is_test = true`, and a row
// with `is_test = true` MUST have that kind. Test evidence cannot be laundered into real evidence
// by editing one column, and real evidence cannot be quietly demoted to a test either.
//
// A test quotation can travel the whole workflow and can never reach an approval — enforced in
// `quotation-evidence.js` and in `bid-workflow.canApprove`, mirroring the existing FIXTURE bar on
// `opportunity_proposals`, which the schema already enforces with
// `opportunity_proposals_fixture_can_never_be_approved`.
//
// ── TEXT UNIONS, NOT pgEnum ───────────────────────────────────────────────
//
// 79 text unions against 31 enums in this repo, and the reason is in the `interviews` table's own
// comment: `ALTER TYPE ADD VALUE` is IRREVERSIBLE. Evidence kinds will grow.
//

const VERSION = '2026-12-06.federal-supplier-quotations.v1';

// How a quotation reached us. This is the provenance of the number, and it is not decoration: a
// verbal price somebody remembers and a PDF on file are not the same evidence.
const EVIDENCE_KINDS = Object.freeze([
  'written_quotation',   // a document from the supplier
  'supplier_email',      // a priced reply in email
  'supplier_portal',     // a price read from the supplier's own portal
  'published_price',     // a public price list or published schedule price
  'isolated_test',       // NOT REAL. Labelled test evidence, barred from approval.
]);

// The reference prefix. A `supplier_quote_ref` beginning with this MUST resolve to a row; anything
// else is free text and is allowed for drafting but barred from approval. The prefix is what lets
// the route tell "this names a record" from "this describes a document", which is the distinction
// that makes a refusal possible at all.
const REF_PREFIX = 'fsq-';

const list = (a) => a.map((s) => `'${s}'`).join(',');

const DDL = [
  `CREATE TABLE IF NOT EXISTS federal_supplier_quotations (
     id                 TEXT PRIMARY KEY,
     company_id         TEXT NOT NULL REFERENCES companies(id),
     opportunity_id     TEXT NOT NULL,

     supplier_name      TEXT NOT NULL,
     supplier_contact   TEXT,

     -- WHEN THE SUPPLIER QUOTED, and when we wrote it down. Two different facts: a quotation
     -- received today may have been priced last week, and the price's age is what decides whether
     -- it still stands.
     quoted_at          DATE NOT NULL,
     recorded_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     recorded_by        TEXT NOT NULL,

     currency           TEXT NOT NULL DEFAULT 'USD',
     unit_price         NUMERIC(18,4) NOT NULL,
     -- NOT NULLABLE, and this is the day's lesson made structural: 427 of an unstated unit is not
     -- a quantity. BX and EA differ by a whole packaging factor — one BX of CHTC-CA-6 is six
     -- eight-pound containers — and a defaulted unit makes that error silently.
     unit_of_issue      TEXT NOT NULL,
     quantity_quoted    NUMERIC(18,4),

     -- Landed-cost components as the SUPPLIER stated them. Nullable because a supplier commonly
     -- quotes ex-works and leaves freight to us; a NULL here means "not quoted", which is a
     -- different fact from zero.
     freight            NUMERIC(18,4),
     duties             NUMERIC(18,4),
     packaging          NUMERIC(18,4),
     incoterms          TEXT,
     lead_time_days     INTEGER,

     evidence_kind      TEXT NOT NULL,
     -- WHERE the document is. A message id, a file key, a portal URL.
     evidence_ref       TEXT,
     is_test            BOOLEAN NOT NULL DEFAULT false,

     -- A human says "I have read this quotation and it says what this row says". Distinct from
     -- recorded_at: recording is transcription, verification is a person vouching.
     verified_by        TEXT,
     verified_at        TIMESTAMPTZ,

     notes              TEXT,

     CONSTRAINT fsq_opp_fk
       FOREIGN KEY (opportunity_id, company_id)
       REFERENCES federal_opportunities(id, company_id) MATCH FULL ON DELETE RESTRICT,
     CONSTRAINT fsq_evidence_kind CHECK (evidence_kind IN (${list(EVIDENCE_KINDS)})),
     CONSTRAINT fsq_supplier_present CHECK (length(btrim(supplier_name)) > 0),
     CONSTRAINT fsq_unit_present CHECK (length(btrim(unit_of_issue)) > 0),
     CONSTRAINT fsq_price_positive CHECK (unit_price > 0),
     CONSTRAINT fsq_quantity_positive CHECK (quantity_quoted IS NULL OR quantity_quoted > 0),
     CONSTRAINT fsq_components_nonnegative CHECK (
       (freight   IS NULL OR freight   >= 0)
       AND (duties    IS NULL OR duties    >= 0)
       AND (packaging IS NULL OR packaging >= 0)),
     CONSTRAINT fsq_lead_time_sane CHECK (lead_time_days IS NULL OR lead_time_days >= 0),
     CONSTRAINT fsq_currency_shape CHECK (currency ~ '^[A-Z]{3}$'),

     -- A quotation cannot have been given in the future. Falsifiable, so it is checked — the same
     -- hole that was closed on supplier_quote_verified_at, in the place the date originates.
     CONSTRAINT fsq_quoted_not_future CHECK (quoted_at <= CURRENT_DATE),
     CONSTRAINT fsq_verification_paired CHECK ((verified_by IS NULL) = (verified_at IS NULL)),

     -- Test evidence is labelled in both directions, so neither column can launder the other.
     CONSTRAINT fsq_test_evidence_labelled
       CHECK ((evidence_kind = 'isolated_test') = (is_test = true)),
     -- Real evidence must say where the document is. A real quotation nobody can produce is the
     -- thing this table exists to stop being acceptable.
     CONSTRAINT fsq_real_needs_evidence_ref
       CHECK (is_test = true OR (evidence_ref IS NOT NULL AND length(btrim(evidence_ref)) > 0)),

     UNIQUE (id, company_id)
   )`,
  `CREATE INDEX IF NOT EXISTS fsq_by_opportunity
     ON federal_supplier_quotations (company_id, opportunity_id, quoted_at DESC)`,
  `CREATE INDEX IF NOT EXISTS fsq_by_supplier
     ON federal_supplier_quotations (company_id, supplier_name)`,
];

const CREATED_TABLES = Object.freeze(['federal_supplier_quotations']);
const ROLLBACK_ORDER = Object.freeze(['federal_supplier_quotations']);

// Declared, because the tenant FK is MATCH FULL against a composite key on a table this module
// does not create. Without the precondition the failure surfaces as a bare Postgres error about a
// missing relation, which says nothing about migration ORDER — this must run after the v4
// opportunity schema, and the precondition is what says so out loud.
const PRECONDITIONS = Object.freeze([
  { name: 'P1', what: 'companies exists (migrateOffice has run)', table: 'companies' },
  { name: 'P2', what: 'federal_opportunities exists (opportunity schema v4 has run)', table: 'federal_opportunities' },
]);

module.exports = {
  VERSION, DDL, CREATED_TABLES, ROLLBACK_ORDER, PRECONDITIONS, EVIDENCE_KINDS, REF_PREFIX,
};
