'use strict';
// ── ESTATENEX OPERATIONS SCHEMA (Final End-to-End Development Authorization, 14 Dec 2026) ─────────
//
// Additive, EstateNex-only, applied after the readiness module. It completes the lifecycle after the
// purchase and adds the judicial-sale route. What the DATABASE refuses (not the application):
//
//   B1.1 SHERIFF SALE   an auction acquisition moves only along its own graph; a bid is approved by someone
//                       other than the person who prepared it; nothing is SUBMITTED while the Illinois
//                       auction-bid gate is disabled; a winning bid above the approved maximum, a deposit,
//                       confirmation or deed without its document, and a changed maximum after approval are
//                       refused. A deal reaches 'closed' straight from 'compliance_review' ONLY with a deed
//                       received at a judicial sale.
//   B2  PARTNERS        an engagement on a deal is approved by someone other than the proposer.
//   B3  RESEARCH OPS    a submission is reviewed by someone other than the submitter.
//   B5  RENOVATION      a budget is approved by someone other than the preparer; a line's budget cannot change
//                       after approval (a change order does that); a change order is decided by someone other
//                       than the requester, once; renovation events are append-only.
//   B6  LEDGER          append-only; every entry carries its evidence document; a category has one direction;
//                       a correction is a reversal of one entry, once.
//   B7  RESALE          a list price and an accepted buyer offer are approved by someone other than the person who
//                       recorded them; one accepted offer at a time; closing needs the closing statement.
//
// Every table is audited (estatenex_audit_log, with the actor) or append-only.

const VERSION = '2026-12-14.estatenex-operations.v1';
const q = (list) => list.map((v) => `'${v}'`).join(', ');
const R = require('./readiness-schema');

const DOC_KINDS = [...R.DOC_KINDS, 'purchase_agreement', 'closing_statement', 'invoice', 'receipt', 'photo', 'permit', 'lien_waiver',
  'listing_agreement', 'court_order', 'bid_receipt', 'sale_certificate', 'escrow_receipt'];
const PARTNER_CATEGORIES = [...R.PARTNER_CATEGORIES, 'investor_buyer'];

const AUCTION_STATUSES = ['planned', 'bid_approved', 'bid_submitted', 'won', 'lost', 'cancelled', 'deposit_paid', 'confirmed', 'deed_received'];
const AUCTION_GRAPH = Object.freeze({
  planned: ['bid_approved', 'cancelled'],
  bid_approved: ['bid_submitted', 'cancelled'],
  bid_submitted: ['won', 'lost', 'cancelled'],
  won: ['deposit_paid', 'cancelled'],
  deposit_paid: ['confirmed', 'cancelled'],
  confirmed: ['deed_received'],
  lost: [], cancelled: [], deed_received: [],
});
const ASSIGNMENT_STATUSES = ['proposed', 'approved', 'engaged', 'released', 'rejected'];
const REVIEW_STATUSES = ['submitted', 'approved', 'returned'];
const PROJECT_STATUSES = ['planning', 'budget_approved', 'active', 'complete', 'cancelled'];
const LINE_STATUSES = ['planned', 'in_progress', 'done', 'cancelled'];
const CHANGE_ORDER_STATUSES = ['requested', 'approved', 'rejected'];
const RENOVATION_EVENT_KINDS = ['milestone', 'inspection', 'progress', 'before_photo', 'after_photo', 'material', 'note'];
// Ledger: one direction per category, so a sign can never be chosen by hand.
const LEDGER_CATEGORIES = Object.freeze({
  acquisition_price: 'outflow', acquisition_cost: 'outflow', auction_deposit: 'outflow', renovation: 'outflow',
  financing_cost: 'outflow', loan_repayment: 'outflow', holding_cost: 'outflow', selling_cost: 'outflow',
  financing_proceeds: 'inflow', resale_proceeds: 'inflow', refund: 'inflow',
});
const DISPOSITION_STATUSES = ['preparing', 'list_price_approved', 'listed', 'under_contract', 'closed', 'withdrawn'];
const BUYER_OFFER_STATUSES = ['received', 'countered', 'accepted', 'rejected', 'withdrawn', 'fell_through'];
const BUYER_FINANCING = ['cash', 'conventional', 'fha', 'va', 'other'];

const CREATED_TABLES = Object.freeze(['estatenex_auction_acquisitions', 'estatenex_deal_partner_assignments', 'estatenex_renovation_projects',
  'estatenex_renovation_lines', 'estatenex_change_orders', 'estatenex_renovation_events', 'estatenex_ledger_entries',
  'estatenex_dispositions', 'estatenex_buyer_offers']);
const ROLLBACK_ORDER = Object.freeze([...CREATED_TABLES].reverse());
const PRECONDITIONS = Object.freeze([
  { name: 'EstateNex readiness applied', table: 'estatenex_founder_decisions', what: `the readiness module (${R.VERSION}) must be applied first` },
]);
const appendOnly = (table) => [
  `CREATE OR REPLACE FUNCTION ${table}_append_only() RETURNS trigger AS $fn$
     BEGIN RAISE EXCEPTION '${table} is append-only' USING ERRCODE = 'check_violation'; END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_${table}_append_only ON ${table}`,
  `CREATE TRIGGER trg_${table}_append_only BEFORE UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${table}_append_only()`,
];
const audited = (t) => [`DROP TRIGGER IF EXISTS trg_${t}_audit ON ${t}`,
  `CREATE TRIGGER trg_${t}_audit AFTER INSERT OR UPDATE OR DELETE ON ${t} FOR EACH ROW EXECUTE FUNCTION estatenex_audit()`];
const noDelete = (t) => [
  `CREATE OR REPLACE FUNCTION ${t}_no_delete() RETURNS trigger AS $fn$
     BEGIN RAISE EXCEPTION '${t}: records are never deleted' USING ERRCODE = 'check_violation'; END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_${t}_no_delete ON ${t}`,
  `CREATE TRIGGER trg_${t}_no_delete BEFORE DELETE ON ${t} FOR EACH ROW EXECUTE FUNCTION ${t}_no_delete()`,
];
// Replace a CHECK constraint idempotently (re-running the module drops and re-adds it with the same rule).
const recheck = (table, name, expr) => [
  `ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${name}`,
  `ALTER TABLE ${table} ADD CONSTRAINT ${name} CHECK (${expr})`,
];
const graphCase = Object.entries(AUCTION_GRAPH).map(([f, to]) => `WHEN '${f}' THEN ${to.length ? `NEW.status IN (${q(to)})` : 'FALSE'}`).join(' ');
const outflows = Object.keys(LEDGER_CATEGORIES).filter((k) => LEDGER_CATEGORIES[k] === 'outflow');

const DDL = [
  // ── vocabulary widened (existing rows all satisfy the wider rule) ──
  ...recheck('estatenex_evidence_documents', 'estatenex_evidence_documents_kind_check', `kind IN (${q(DOC_KINDS)})`),
  ...recheck('estatenex_partners', 'estatenex_partners_category_check', `category IN (${q(PARTNER_CATEGORIES)})`),

  // ── B1.1 judicial sale acquisition ──
  `CREATE TABLE IF NOT EXISTS estatenex_auction_acquisitions (
     id                  BIGSERIAL PRIMARY KEY,
     deal_id             BIGINT NOT NULL REFERENCES estatenex_deals(id) ON DELETE RESTRICT,
     property_id         BIGINT NOT NULL REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     auction_id          BIGINT REFERENCES estatenex_auctions(id) ON DELETE RESTRICT,
     sale_date           DATE,
     status              TEXT NOT NULL DEFAULT 'planned' CHECK (status IN (${q(AUCTION_STATUSES)})),
     underwriting_id     BIGINT NOT NULL REFERENCES estatenex_offer_analyses(id) ON DELETE RESTRICT,
     max_bid_cents       BIGINT NOT NULL CHECK (max_bid_cents > 0),
     deposit_required_cents BIGINT CHECK (deposit_required_cents IS NULL OR deposit_required_cents >= 0),
     prepared_by         TEXT NOT NULL,
     bid_approved_by     TEXT,
     bid_approved_at     TIMESTAMPTZ,
     submitted_bid_cents BIGINT CHECK (submitted_bid_cents IS NULL OR submitted_bid_cents > 0),
     submitted_by        TEXT,
     submitted_at        TIMESTAMPTZ,
     winning_bid_cents   BIGINT CHECK (winning_bid_cents IS NULL OR winning_bid_cents > 0),
     deposit_document_id BIGINT REFERENCES estatenex_evidence_documents(id) ON DELETE RESTRICT,
     confirmation_document_id BIGINT REFERENCES estatenex_evidence_documents(id) ON DELETE RESTRICT,
     confirmed_on        DATE,
     deed_document_id    BIGINT REFERENCES estatenex_evidence_documents(id) ON DELETE RESTRICT,
     outcome_note        TEXT,
     created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK (bid_approved_by IS NULL OR bid_approved_by <> prepared_by),
     CHECK (status = 'planned' OR status = 'cancelled' OR bid_approved_by IS NOT NULL),
     CHECK (submitted_bid_cents IS NULL OR submitted_bid_cents <= max_bid_cents),
     CHECK (winning_bid_cents IS NULL OR winning_bid_cents <= max_bid_cents),
     CHECK (status NOT IN ('won','deposit_paid','confirmed','deed_received') OR winning_bid_cents IS NOT NULL),
     CHECK (status NOT IN ('deposit_paid','confirmed','deed_received') OR deposit_document_id IS NOT NULL),
     CHECK (status NOT IN ('confirmed','deed_received') OR (confirmation_document_id IS NOT NULL AND confirmed_on IS NOT NULL)),
     CHECK (status <> 'deed_received' OR deed_document_id IS NOT NULL)
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS estatenex_auction_acq_one_live ON estatenex_auction_acquisitions (deal_id)
     WHERE status NOT IN ('lost','cancelled')`,
  `CREATE OR REPLACE FUNCTION estatenex_auction_acquisitions_gate() RETURNS trigger AS $fn$
     DECLARE gate_status TEXT; jur TEXT;
     BEGIN
       IF TG_OP = 'INSERT' THEN
         IF NEW.status <> 'planned' THEN RAISE EXCEPTION 'auction acquisition: created as planned, not %', NEW.status USING ERRCODE = 'check_violation'; END IF;
         RETURN NEW;
       END IF;
       IF NEW.deal_id IS DISTINCT FROM OLD.deal_id OR NEW.property_id IS DISTINCT FROM OLD.property_id OR NEW.prepared_by IS DISTINCT FROM OLD.prepared_by
          OR NEW.underwriting_id IS DISTINCT FROM OLD.underwriting_id THEN
         RAISE EXCEPTION 'auction acquisition %: its subject cannot change', NEW.id USING ERRCODE = 'check_violation';
       END IF;
       IF OLD.status <> 'planned' AND NEW.max_bid_cents IS DISTINCT FROM OLD.max_bid_cents THEN
         RAISE EXCEPTION 'auction acquisition %: the approved maximum bid cannot change; cancel and plan again', NEW.id USING ERRCODE = 'check_violation';
       END IF;
       IF OLD.bid_approved_by IS NOT NULL AND NEW.bid_approved_by IS DISTINCT FROM OLD.bid_approved_by THEN
         RAISE EXCEPTION 'auction acquisition %: the bid approval cannot be rewritten', NEW.id USING ERRCODE = 'check_violation';
       END IF;
       IF NEW.status IS DISTINCT FROM OLD.status THEN
         IF NOT (CASE OLD.status ${graphCase} ELSE FALSE END) THEN
           RAISE EXCEPTION 'auction acquisition %: % → % is not permitted', NEW.id, OLD.status, NEW.status USING ERRCODE = 'check_violation';
         END IF;
         IF NEW.status = 'bid_submitted' THEN
           SELECT d.jurisdiction INTO jur FROM estatenex_deals d WHERE d.id = NEW.deal_id;
           SELECT status INTO gate_status FROM estatenex_jurisdiction_gates WHERE jurisdiction = jur AND activity = 'auction_bid';
           IF gate_status IS DISTINCT FROM 'allowed' THEN
             RAISE EXCEPTION 'auction acquisition %: auction bidding is disabled in % until counsel approves (gate: %)', NEW.id, jur, COALESCE(gate_status, 'not configured')
               USING ERRCODE = 'check_violation';
           END IF;
         END IF;
       END IF;
       NEW.updated_at := NOW();
       RETURN NEW;
     END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_estatenex_auction_acquisitions_gate ON estatenex_auction_acquisitions`,
  `CREATE TRIGGER trg_estatenex_auction_acquisitions_gate BEFORE INSERT OR UPDATE ON estatenex_auction_acquisitions
     FOR EACH ROW EXECUTE FUNCTION estatenex_auction_acquisitions_gate()`,
  ...noDelete('estatenex_auction_acquisitions'),
  // The judicial route closes a deal from compliance review — and only with a deed received at a judicial sale.
  `INSERT INTO estatenex_deal_transitions (from_stage, to_stage, kind) VALUES ('compliance_review', 'closed', 'normal')
     ON CONFLICT (from_stage, to_stage) DO NOTHING`,
  `CREATE OR REPLACE FUNCTION estatenex_deals_judicial_close() RETURNS trigger AS $fn$
     BEGIN
       IF TG_OP = 'UPDATE' AND OLD.stage = 'compliance_review' AND NEW.stage = 'closed'
          AND NOT EXISTS (SELECT 1 FROM estatenex_auction_acquisitions a WHERE a.deal_id = NEW.id AND a.status = 'deed_received') THEN
         RAISE EXCEPTION 'estatenex deal %: only a judicial-sale acquisition with the deed received closes from compliance review', NEW.id
           USING ERRCODE = 'check_violation';
       END IF;
       RETURN NEW;
     END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_estatenex_deals_judicial_close ON estatenex_deals`,
  `CREATE TRIGGER trg_estatenex_deals_judicial_close BEFORE UPDATE ON estatenex_deals FOR EACH ROW EXECUTE FUNCTION estatenex_deals_judicial_close()`,

  // ── B2 partner engagement on a deal or a holding ──
  `CREATE TABLE IF NOT EXISTS estatenex_deal_partner_assignments (
     id            BIGSERIAL PRIMARY KEY,
     partner_id    BIGINT NOT NULL REFERENCES estatenex_partners(id) ON DELETE RESTRICT,
     deal_id       BIGINT REFERENCES estatenex_deals(id) ON DELETE RESTRICT,
     holding_id    BIGINT REFERENCES estatenex_property_holdings(id) ON DELETE RESTRICT,
     role          TEXT NOT NULL CHECK (length(btrim(role)) > 0),
     scope         TEXT NOT NULL CHECK (length(btrim(scope)) > 0),
     fee_terms     TEXT,
     status        TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN (${q(ASSIGNMENT_STATUSES)})),
     proposed_by   TEXT NOT NULL,
     approved_by   TEXT,
     approved_at   TIMESTAMPTZ,
     note          TEXT,
     created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK (deal_id IS NOT NULL OR holding_id IS NOT NULL),
     CHECK (approved_by IS NULL OR approved_by <> proposed_by),
     CHECK (status NOT IN ('approved','engaged','released') OR approved_by IS NOT NULL)
   )`,
  ...noDelete('estatenex_deal_partner_assignments'),

  // ── B3 research operations: submission and independent review on the existing task table ──
  `ALTER TABLE estatenex_research_tasks ADD COLUMN IF NOT EXISTS submitted_by TEXT`,
  `ALTER TABLE estatenex_research_tasks ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ`,
  `ALTER TABLE estatenex_research_tasks ADD COLUMN IF NOT EXISTS submission_note TEXT`,
  `ALTER TABLE estatenex_research_tasks ADD COLUMN IF NOT EXISTS evidence_document_id BIGINT REFERENCES estatenex_evidence_documents(id) ON DELETE RESTRICT`,
  `ALTER TABLE estatenex_research_tasks ADD COLUMN IF NOT EXISTS review_status TEXT`,
  `ALTER TABLE estatenex_research_tasks ADD COLUMN IF NOT EXISTS reviewed_by TEXT`,
  `ALTER TABLE estatenex_research_tasks ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ`,
  `ALTER TABLE estatenex_research_tasks ADD COLUMN IF NOT EXISTS review_note TEXT`,
  ...recheck('estatenex_research_tasks', 'estatenex_task_review_status', `review_status IS NULL OR review_status IN (${q(REVIEW_STATUSES)})`),
  ...recheck('estatenex_research_tasks', 'estatenex_task_review_independent', `reviewed_by IS NULL OR submitted_by IS NULL OR reviewed_by <> submitted_by`),
  ...recheck('estatenex_research_tasks', 'estatenex_task_review_complete',
    `review_status IS NULL OR review_status = 'submitted' OR (reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL)`),
  ...recheck('estatenex_research_tasks', 'estatenex_task_submission_complete',
    `review_status IS NULL OR (submitted_by IS NOT NULL AND submitted_at IS NOT NULL)`),

  // ── B5 renovation ──
  `CREATE TABLE IF NOT EXISTS estatenex_renovation_projects (
     id                 BIGSERIAL PRIMARY KEY,
     holding_id         BIGINT NOT NULL REFERENCES estatenex_property_holdings(id) ON DELETE RESTRICT,
     property_id        BIGINT NOT NULL REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     scope_id           BIGINT REFERENCES estatenex_renovation_scopes(id) ON DELETE RESTRICT,
     status             TEXT NOT NULL DEFAULT 'planning' CHECK (status IN (${q(PROJECT_STATUSES)})),
     approved_budget_cents BIGINT CHECK (approved_budget_cents IS NULL OR approved_budget_cents >= 0),
     prepared_by        TEXT NOT NULL,
     budget_approved_by TEXT,
     budget_approved_at TIMESTAMPTZ,
     started_on         DATE,
     completed_on       DATE,
     created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK (budget_approved_by IS NULL OR budget_approved_by <> prepared_by),
     CHECK (status IN ('planning','cancelled') OR (budget_approved_by IS NOT NULL AND approved_budget_cents IS NOT NULL)),
     CHECK (status <> 'complete' OR completed_on IS NOT NULL)
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS estatenex_renovation_one_live ON estatenex_renovation_projects (holding_id) WHERE status <> 'cancelled'`,
  `CREATE TABLE IF NOT EXISTS estatenex_renovation_lines (
     id           BIGSERIAL PRIMARY KEY,
     project_id   BIGINT NOT NULL REFERENCES estatenex_renovation_projects(id) ON DELETE RESTRICT,
     category     TEXT NOT NULL CHECK (category ~ '^[a-z][a-z0-9_]*$'),
     description  TEXT NOT NULL CHECK (length(btrim(description)) > 0),
     budget_cents BIGINT NOT NULL CHECK (budget_cents >= 0),
     partner_id   BIGINT REFERENCES estatenex_partners(id) ON DELETE RESTRICT,
     status       TEXT NOT NULL DEFAULT 'planned' CHECK (status IN (${q(LINE_STATUSES)})),
     created_by   TEXT NOT NULL,
     created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  // After the budget is approved a line's money changes only through a change order; no line is added outside one.
  `CREATE OR REPLACE FUNCTION estatenex_renovation_lines_guard() RETURNS trigger AS $fn$
     DECLARE st TEXT;
     BEGIN
       SELECT status INTO st FROM estatenex_renovation_projects WHERE id = COALESCE(NEW.project_id, OLD.project_id);
       IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'renovation lines are never deleted' USING ERRCODE = 'check_violation'; END IF;
       IF TG_OP = 'INSERT' AND st <> 'planning' AND current_setting('estatenex.change_order', true) IS DISTINCT FROM 'on' THEN
         RAISE EXCEPTION 'renovation project %: after budget approval a new line comes only from an approved change order', NEW.project_id USING ERRCODE = 'check_violation';
       END IF;
       IF TG_OP = 'UPDATE' THEN
         IF NEW.project_id IS DISTINCT FROM OLD.project_id THEN RAISE EXCEPTION 'a line cannot move between projects' USING ERRCODE = 'check_violation'; END IF;
         IF st <> 'planning' AND NEW.budget_cents IS DISTINCT FROM OLD.budget_cents AND current_setting('estatenex.change_order', true) IS DISTINCT FROM 'on' THEN
           RAISE EXCEPTION 'renovation line %: the approved budget changes only through an approved change order', NEW.id USING ERRCODE = 'check_violation';
         END IF;
       END IF;
       RETURN NEW;
     END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_estatenex_renovation_lines_guard ON estatenex_renovation_lines`,
  `CREATE TRIGGER trg_estatenex_renovation_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON estatenex_renovation_lines
     FOR EACH ROW EXECUTE FUNCTION estatenex_renovation_lines_guard()`,
  `CREATE TABLE IF NOT EXISTS estatenex_change_orders (
     id            BIGSERIAL PRIMARY KEY,
     project_id    BIGINT NOT NULL REFERENCES estatenex_renovation_projects(id) ON DELETE RESTRICT,
     line_id       BIGINT REFERENCES estatenex_renovation_lines(id) ON DELETE RESTRICT,
     new_line_category TEXT,
     description   TEXT NOT NULL CHECK (length(btrim(description)) > 0),
     reason        TEXT NOT NULL CHECK (length(btrim(reason)) >= 10),
     amount_cents  BIGINT NOT NULL CHECK (amount_cents <> 0),
     status        TEXT NOT NULL DEFAULT 'requested' CHECK (status IN (${q(CHANGE_ORDER_STATUSES)})),
     requested_by  TEXT NOT NULL,
     requested_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     decided_by    TEXT,
     decided_at    TIMESTAMPTZ,
     decision_note TEXT,
     evidence_document_id BIGINT REFERENCES estatenex_evidence_documents(id) ON DELETE RESTRICT,
     CHECK (line_id IS NOT NULL OR (new_line_category IS NOT NULL AND amount_cents > 0)),
     CHECK (decided_by IS NULL OR decided_by <> requested_by),
     CHECK ((status = 'requested') = (decided_by IS NULL))
   )`,
  `CREATE OR REPLACE FUNCTION estatenex_change_orders_guard() RETURNS trigger AS $fn$
     BEGIN
       IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'change orders are never deleted' USING ERRCODE = 'check_violation'; END IF;
       IF TG_OP = 'INSERT' AND NEW.status <> 'requested' THEN RAISE EXCEPTION 'a change order starts as requested' USING ERRCODE = 'check_violation'; END IF;
       IF TG_OP = 'UPDATE' THEN
         IF OLD.status <> 'requested' THEN RAISE EXCEPTION 'change order %: a decided change order cannot change', OLD.id USING ERRCODE = 'check_violation'; END IF;
         IF NEW.amount_cents IS DISTINCT FROM OLD.amount_cents OR NEW.line_id IS DISTINCT FROM OLD.line_id OR NEW.project_id IS DISTINCT FROM OLD.project_id
            OR NEW.requested_by IS DISTINCT FROM OLD.requested_by THEN
           RAISE EXCEPTION 'change order %: its subject cannot change', OLD.id USING ERRCODE = 'check_violation';
         END IF;
       END IF;
       RETURN NEW;
     END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_estatenex_change_orders_guard ON estatenex_change_orders`,
  `CREATE TRIGGER trg_estatenex_change_orders_guard BEFORE INSERT OR UPDATE OR DELETE ON estatenex_change_orders
     FOR EACH ROW EXECUTE FUNCTION estatenex_change_orders_guard()`,
  `CREATE TABLE IF NOT EXISTS estatenex_renovation_events (
     id            BIGSERIAL PRIMARY KEY,
     project_id    BIGINT NOT NULL REFERENCES estatenex_renovation_projects(id) ON DELETE RESTRICT,
     line_id       BIGINT REFERENCES estatenex_renovation_lines(id) ON DELETE RESTRICT,
     kind          TEXT NOT NULL CHECK (kind IN (${q(RENOVATION_EVENT_KINDS)})),
     title         TEXT NOT NULL CHECK (length(btrim(title)) > 0),
     result        TEXT CHECK (result IS NULL OR result IN ('pass','fail')),
     evidence_document_id BIGINT REFERENCES estatenex_evidence_documents(id) ON DELETE RESTRICT,
     recorded_by   TEXT NOT NULL,
     recorded_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK (kind NOT IN ('inspection','before_photo','after_photo') OR evidence_document_id IS NOT NULL),
     CHECK ((kind = 'inspection') = (result IS NOT NULL))
   )`,
  ...appendOnly('estatenex_renovation_events'),

  // ── B6 the investment ledger ──
  `CREATE TABLE IF NOT EXISTS estatenex_ledger_entries (
     id              BIGSERIAL PRIMARY KEY,
     property_id     BIGINT NOT NULL REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     deal_id         BIGINT REFERENCES estatenex_deals(id) ON DELETE RESTRICT,
     holding_id      BIGINT REFERENCES estatenex_property_holdings(id) ON DELETE RESTRICT,
     category        TEXT NOT NULL CHECK (category IN (${q(Object.keys(LEDGER_CATEGORIES))})),
     direction       TEXT NOT NULL CHECK (direction IN ('outflow','inflow')),
     amount_cents    BIGINT NOT NULL CHECK (amount_cents > 0),
     occurred_on     DATE NOT NULL,
     description     TEXT NOT NULL CHECK (length(btrim(description)) > 0),
     renovation_line_id BIGINT REFERENCES estatenex_renovation_lines(id) ON DELETE RESTRICT,
     evidence_document_id BIGINT NOT NULL REFERENCES estatenex_evidence_documents(id) ON DELETE RESTRICT,
     reverses_id     BIGINT UNIQUE REFERENCES estatenex_ledger_entries(id) ON DELETE RESTRICT,
     recorded_by     TEXT NOT NULL,
     recorded_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK (deal_id IS NOT NULL OR holding_id IS NOT NULL),
     -- the category fixes the direction; a reversal runs the other way
     CHECK ((reverses_id IS NULL) = ((category IN (${q(outflows)})) = (direction = 'outflow'))),
     CHECK (category <> 'renovation' OR reverses_id IS NOT NULL OR renovation_line_id IS NOT NULL)
   )`,
  `CREATE OR REPLACE FUNCTION estatenex_ledger_reversal_check() RETURNS trigger AS $fn$
     DECLARE o RECORD;
     BEGIN
       IF NEW.reverses_id IS NOT NULL THEN
         SELECT * INTO o FROM estatenex_ledger_entries WHERE id = NEW.reverses_id;
         IF o.reverses_id IS NOT NULL THEN RAISE EXCEPTION 'a reversal cannot itself be reversed; record a new entry' USING ERRCODE = 'check_violation'; END IF;
         IF o.category <> NEW.category OR o.amount_cents <> NEW.amount_cents OR o.property_id <> NEW.property_id
            OR o.deal_id IS DISTINCT FROM NEW.deal_id OR o.holding_id IS DISTINCT FROM NEW.holding_id
            OR o.renovation_line_id IS DISTINCT FROM NEW.renovation_line_id THEN
           RAISE EXCEPTION 'a reversal mirrors exactly one entry (same category, amount, property, deal, holding and line)' USING ERRCODE = 'check_violation';
         END IF;
       END IF;
       RETURN NEW;
     END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_estatenex_ledger_reversal_check ON estatenex_ledger_entries`,
  `CREATE TRIGGER trg_estatenex_ledger_reversal_check BEFORE INSERT ON estatenex_ledger_entries FOR EACH ROW EXECUTE FUNCTION estatenex_ledger_reversal_check()`,
  ...appendOnly('estatenex_ledger_entries'),
  `CREATE INDEX IF NOT EXISTS estatenex_ledger_by_holding ON estatenex_ledger_entries (holding_id, occurred_on)`,
  `CREATE INDEX IF NOT EXISTS estatenex_ledger_by_deal ON estatenex_ledger_entries (deal_id, occurred_on)`,

  // ── B7 resale ──
  `CREATE TABLE IF NOT EXISTS estatenex_dispositions (
     id                     BIGSERIAL PRIMARY KEY,
     holding_id             BIGINT NOT NULL REFERENCES estatenex_property_holdings(id) ON DELETE RESTRICT,
     property_id            BIGINT NOT NULL REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     status                 TEXT NOT NULL DEFAULT 'preparing' CHECK (status IN (${q(DISPOSITION_STATUSES)})),
     broker_partner_id      BIGINT REFERENCES estatenex_partners(id) ON DELETE RESTRICT,
     list_price_cents       BIGINT CHECK (list_price_cents IS NULL OR list_price_cents > 0),
     list_price_prepared_by TEXT,
     list_price_approved_by TEXT,
     list_price_approved_at TIMESTAMPTZ,
     listed_on              DATE,
     listing_document_id    BIGINT REFERENCES estatenex_evidence_documents(id) ON DELETE RESTRICT,
     closed_on              DATE,
     closing_document_id    BIGINT REFERENCES estatenex_evidence_documents(id) ON DELETE RESTRICT,
     gross_sale_cents       BIGINT CHECK (gross_sale_cents IS NULL OR gross_sale_cents > 0),
     created_by             TEXT NOT NULL,
     created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK (list_price_approved_by IS NULL OR list_price_approved_by <> list_price_prepared_by),
     CHECK (status IN ('preparing','withdrawn') OR (list_price_cents IS NOT NULL AND list_price_approved_by IS NOT NULL)),
     CHECK (status NOT IN ('listed','under_contract','closed') OR (listed_on IS NOT NULL AND listing_document_id IS NOT NULL AND broker_partner_id IS NOT NULL)),
     CHECK (status <> 'closed' OR (closed_on IS NOT NULL AND closing_document_id IS NOT NULL AND gross_sale_cents IS NOT NULL))
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS estatenex_disposition_one_live ON estatenex_dispositions (holding_id) WHERE status <> 'withdrawn'`,
  ...noDelete('estatenex_dispositions'),
  `CREATE TABLE IF NOT EXISTS estatenex_buyer_offers (
     id               BIGSERIAL PRIMARY KEY,
     disposition_id   BIGINT NOT NULL REFERENCES estatenex_dispositions(id) ON DELETE RESTRICT,
     buyer_label      TEXT NOT NULL CHECK (length(btrim(buyer_label)) > 0),
     amount_cents     BIGINT NOT NULL CHECK (amount_cents > 0),
     earnest_money_cents BIGINT CHECK (earnest_money_cents IS NULL OR earnest_money_cents >= 0),
     financing        TEXT NOT NULL CHECK (financing IN (${q(BUYER_FINANCING)})),
     contingencies    TEXT,
     received_on      DATE NOT NULL,
     status           TEXT NOT NULL DEFAULT 'received' CHECK (status IN (${q(BUYER_OFFER_STATUSES)})),
     recorded_by      TEXT NOT NULL,
     accepted_by      TEXT,
     accepted_at      TIMESTAMPTZ,
     note             TEXT,
     created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK (accepted_by IS NULL OR accepted_by <> recorded_by),
     CHECK (status <> 'accepted' OR accepted_by IS NOT NULL)
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS estatenex_buyer_offer_one_accepted ON estatenex_buyer_offers (disposition_id) WHERE status = 'accepted'`,
  ...noDelete('estatenex_buyer_offers'),
  `ALTER TABLE estatenex_property_holdings ADD COLUMN IF NOT EXISTS disposition_id BIGINT`,
  // Where the company's own transaction documents come from: what counterparties hand us (agreements,
  // receipts, invoices, closing statements, inspection reports, photos). Manual only — nothing is collected.
  `INSERT INTO estatenex_sources (key, name, kind, jurisdiction_level, state, access_method, access_status, coverage, terms_summary)
   VALUES ('company_transaction_records', 'Company transaction records (documents received by the company)', 'manual_import', 'private', 'IL',
           'manual', 'manual_only', 'Purchase agreements, receipts, invoices, closing statements, inspection reports and photographs for company transactions',
           'Documents the company receives from its counterparties in its own transactions. Uploaded by hand; never collected.')
   ON CONFLICT (key) DO NOTHING`,

  ...['estatenex_auction_acquisitions', 'estatenex_deal_partner_assignments', 'estatenex_renovation_projects', 'estatenex_renovation_lines',
    'estatenex_change_orders', 'estatenex_dispositions', 'estatenex_buyer_offers'].flatMap(audited),
];

const EXTRA_TRANSITIONS = Object.freeze([['compliance_review', 'closed', 'normal']]);
const SEED_SOURCE_KEYS = Object.freeze(['company_transaction_records']);
// Run AFTER this module's tables are dropped and BEFORE the older modules' tables: its columns on research tasks
// reference evidence documents, and its rules sit on older tables.
const ROLLBACK_EXTRA_DDL = Object.freeze([
  `DELETE FROM estatenex_deal_transitions WHERE from_stage = 'compliance_review' AND to_stage = 'closed'`,
  `DELETE FROM estatenex_sources WHERE key = 'company_transaction_records'
     AND NOT EXISTS (SELECT 1 FROM estatenex_evidence_documents d JOIN estatenex_sources s ON s.id = d.source_id WHERE s.key = 'company_transaction_records')`,
  ...['estatenex_task_review_status', 'estatenex_task_review_independent', 'estatenex_task_review_complete', 'estatenex_task_submission_complete']
    .map((c) => `ALTER TABLE estatenex_research_tasks DROP CONSTRAINT IF EXISTS ${c}`),
  ...['submitted_by', 'submitted_at', 'submission_note', 'evidence_document_id', 'review_status', 'reviewed_by', 'reviewed_at', 'review_note']
    .map((c) => `ALTER TABLE estatenex_research_tasks DROP COLUMN IF EXISTS ${c}`),
  'ALTER TABLE estatenex_property_holdings DROP COLUMN IF EXISTS disposition_id',
  'DROP FUNCTION IF EXISTS estatenex_deals_judicial_close() CASCADE',
  'DROP FUNCTION IF EXISTS estatenex_auction_acquisitions_gate() CASCADE',
  'DROP FUNCTION IF EXISTS estatenex_renovation_lines_guard() CASCADE',
  'DROP FUNCTION IF EXISTS estatenex_change_orders_guard() CASCADE',
  'DROP FUNCTION IF EXISTS estatenex_ledger_reversal_check() CASCADE',
  ...['estatenex_renovation_events', 'estatenex_ledger_entries'].map((t) => `DROP FUNCTION IF EXISTS ${t}_append_only() CASCADE`),
  ...['estatenex_auction_acquisitions', 'estatenex_deal_partner_assignments', 'estatenex_dispositions', 'estatenex_buyer_offers'].map((t) => `DROP FUNCTION IF EXISTS ${t}_no_delete() CASCADE`),
]);
const REQUIRED_OBJECTS = Object.freeze([
  { kind: 'column', table: 'estatenex_research_tasks', name: 'review_status' },
  { kind: 'constraint', table: 'estatenex_research_tasks', name: 'estatenex_task_review_independent' },
  { kind: 'trigger', table: 'estatenex_deals', name: 'trg_estatenex_deals_judicial_close' },
  { kind: 'trigger', table: 'estatenex_ledger_entries', name: 'trg_estatenex_ledger_entries_append_only' },
]);

module.exports = {
  VERSION, CREATED_TABLES, ROLLBACK_ORDER, PRECONDITIONS, ROLLBACK_EXTRA_DDL, REQUIRED_OBJECTS, DDL, EXTRA_TRANSITIONS, SEED_SOURCE_KEYS,
  DOC_KINDS, PARTNER_CATEGORIES, AUCTION_STATUSES, AUCTION_GRAPH, ASSIGNMENT_STATUSES, REVIEW_STATUSES, PROJECT_STATUSES, LINE_STATUSES,
  CHANGE_ORDER_STATUSES, RENOVATION_EVENT_KINDS, LEDGER_CATEGORIES, DISPOSITION_STATUSES, BUYER_OFFER_STATUSES, BUYER_FINANCING,
};
