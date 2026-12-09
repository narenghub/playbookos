'use strict';
// ── ESTATENEX ACQUISITION READINESS SCHEMA (Founder Directive 006) ─────────────
//
// Applied as its own versioned migration step after the pilot module. What the database refuses:
//
//   1. OWNERSHIP IS VERIFIED ONLY FROM A DOCUMENT (§5). A verification of a legal owner must point to
//      an uploaded ORIGINAL recorded deed or title commitment for the same property (bytes stored,
//      SHA-256 recorded), carry the document reference and recording date, and be reviewed by a
//      person other than the one who prepared it. A recorded transfer number alone verifies nothing.
//      A verified result writes the verified recorded-owner record; a newer verified deed closes the
//      older owner's interest (ownership history), and an older deed can never displace a newer one.
//   2. EVIDENCE AND REVIEWS ARE RECORDS. Documents, verifications, comparable reviews, valuation
//      reviews, renovation scopes and daily runs are append-only.
//   3. A COMPARABLE REVIEW IS COHERENT. A non-arm's-length sale is never included; an exclusion has a
//      reason; an arm's-length verification states its basis; a named reviewer.
//   4. SCORING WEIGHTS TOTAL 100 (§6). Weight sets are versioned rows; the latest is current.
//   5. NO JURISDICTION IS ACTIVE WITHOUT LEGAL APPROVAL (§11).

const VERSION = '2026-12-07.estatenex-readiness.v1';
const q = (list) => list.map((v) => `'${v}'`).join(', ');
const P = require('./pilot-schema');
const { DEFAULT_WEIGHTS } = require('./scoring');
const { CONDITIONS, ARMS } = require('./valuation');

const DOC_KINDS = ['recorded_deed', 'title_commitment', 'payoff_statement', 'court_record', 'inspection_report', 'contractor_quote',
  'broker_opinion', 'appraisal', 'tax_bill', 'other'];
const OWNERSHIP_DOC_KINDS = ['recorded_deed', 'title_commitment'];
const OWNERSHIP_TYPES = ['individual', 'joint_tenancy', 'tenancy_by_entirety', 'tenancy_in_common', 'land_trust', 'trust', 'llc',
  'corporation', 'partnership', 'estate', 'government', 'bank', 'other'];
const VERIFY_RESULTS = ['verified', 'rejected', 'conflict'];
const JURISDICTION_STATUSES = ['research', 'approved_for_research', 'active'];
const MAX_DOC_BYTES = 10 * 1024 * 1024;
// Founder Directive 007 §3 and §9 — the county relationship registry, its correspondence approval queue,
// and the professional partner registry.
const RELATIONSHIP_STATUSES = ['not_contacted', 'draft_ready', 'approved_to_send', 'sent', 'responded', 'terms_confirmed', 'declined', 'on_hold'];
const CORRESPONDENCE_STATUSES = ['draft', 'approved', 'sent', 'received', 'withdrawn'];
const PARTNER_CATEGORIES = ['attorney', 'title_escrow', 'broker', 'appraiser', 'general_contractor', 'inspector', 'lender', 'property_manager'];
const PARTNER_STATUSES = ['identified', 'under_evaluation', 'approved', 'engaged', 'rejected', 'inactive'];
// Founder Directive 010 §8 — the founder action center. The kinds of decision, in the directive's words.
const DECISION_CATEGORIES = ['information_request', 'account_registration', 'paid_subscription', 'professional_engagement',
  'production_deployment', 'financial_commitment', 'property_acquisition'];
const DECISION_STATUSES = ['requested', 'approved', 'declined', 'withdrawn'];

const CREATED_TABLES = Object.freeze(['estatenex_evidence_documents', 'estatenex_ownership_verifications', 'estatenex_comp_reviews',
  'estatenex_valuation_reviews', 'estatenex_renovation_scopes', 'estatenex_scoring_configs', 'estatenex_jurisdictions', 'estatenex_daily_runs',
  'estatenex_agency_relationships', 'estatenex_correspondence', 'estatenex_partners', 'estatenex_founder_decisions']);
const ROLLBACK_ORDER = Object.freeze([...CREATED_TABLES].reverse());
const PRECONDITIONS = Object.freeze([
  { name: 'EstateNex pilot applied', table: 'estatenex_contact_access_grants', what: `the pilot module (${P.VERSION}) must be applied first` },
]);
const appendOnly = (table) => [
  `CREATE OR REPLACE FUNCTION ${table}_append_only() RETURNS trigger AS $fn$
     BEGIN RAISE EXCEPTION '${table} is append-only' USING ERRCODE = 'check_violation'; END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_${table}_append_only ON ${table}`,
  `CREATE TRIGGER trg_${table}_append_only BEFORE UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${table}_append_only()`,
];
const audited = (t) => [`DROP TRIGGER IF EXISTS trg_${t}_audit ON ${t}`,
  `CREATE TRIGGER trg_${t}_audit AFTER INSERT ON ${t} FOR EACH ROW EXECUTE FUNCTION estatenex_audit()`];
const W = Object.keys(DEFAULT_WEIGHTS);

const DDL = [
  `CREATE TABLE IF NOT EXISTS estatenex_evidence_documents (
     id              BIGSERIAL PRIMARY KEY,
     property_id     BIGINT NOT NULL REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     kind            TEXT NOT NULL CHECK (kind IN (${q(DOC_KINDS)})),
     document_ref    TEXT,
     recording_date  DATE,
     source_id       BIGINT NOT NULL REFERENCES estatenex_sources(id) ON DELETE RESTRICT,
     obtained_via    TEXT NOT NULL CHECK (length(btrim(obtained_via)) > 0),
     filename        TEXT NOT NULL,
     mime_type       TEXT NOT NULL,
     size_bytes      INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= ${MAX_DOC_BYTES}),
     sha256          TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
     content         BYTEA NOT NULL,
     uploaded_by     TEXT NOT NULL,
     uploaded_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK (octet_length(content) = size_bytes),
     CHECK (encode(sha256(content), 'hex') = sha256),
     CHECK (kind <> 'recorded_deed' OR (document_ref IS NOT NULL AND recording_date IS NOT NULL)),
     UNIQUE (property_id, sha256)
   )`,
  ...appendOnly('estatenex_evidence_documents'),

  `CREATE TABLE IF NOT EXISTS estatenex_ownership_verifications (
     id               BIGSERIAL PRIMARY KEY,
     property_id      BIGINT NOT NULL REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     parcel_id        TEXT NOT NULL CHECK (length(btrim(parcel_id)) > 0),
     result           TEXT NOT NULL CHECK (result IN (${q(VERIFY_RESULTS)})),
     owner_name       TEXT,
     ownership_type   TEXT CHECK (ownership_type IS NULL OR ownership_type IN (${q(OWNERSHIP_TYPES)})),
     evidence_document_id BIGINT REFERENCES estatenex_evidence_documents(id) ON DELETE RESTRICT,
     document_ref     TEXT,
     recording_date   DATE,
     representatives  JSONB NOT NULL DEFAULT '[]'::jsonb,
     history          JSONB NOT NULL DEFAULT '[]'::jsonb,
     conflict_note    TEXT,
     notes            TEXT,
     prepared_by      TEXT NOT NULL,
     reviewer         TEXT NOT NULL CHECK (length(btrim(reviewer)) > 0),
     reviewed_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK (reviewer <> prepared_by),
     CHECK (result <> 'verified' OR (owner_name IS NOT NULL AND ownership_type IS NOT NULL AND evidence_document_id IS NOT NULL
                                     AND document_ref IS NOT NULL AND recording_date IS NOT NULL)),
     CHECK (result <> 'conflict' OR length(btrim(coalesce(conflict_note, ''))) > 0),
     CHECK (jsonb_typeof(representatives) = 'array' AND jsonb_typeof(history) = 'array')
   )`,
  // §5: from this module on, a VERIFIED recorded owner exists only as the product of a reviewed
  // verification. The earlier rule (a deed reference is enough) is kept and tightened, not replaced.
  // NOT VALID: enforced for every new or changed row; rows written before it are reported, not rewritten.
  `ALTER TABLE estatenex_ownership_records ADD COLUMN IF NOT EXISTS verification_id BIGINT REFERENCES estatenex_ownership_verifications(id) ON DELETE RESTRICT`,
  `ALTER TABLE estatenex_ownership_records DROP CONSTRAINT IF EXISTS estatenex_owner_verified_needs_review`,
  `ALTER TABLE estatenex_ownership_records ADD CONSTRAINT estatenex_owner_verified_needs_review
     CHECK (role <> 'recorded_owner' OR verification_status <> 'verified' OR verification_id IS NOT NULL) NOT VALID`,
  `CREATE OR REPLACE FUNCTION estatenex_ownership_verification_gate() RETURNS trigger AS $fn$
     DECLARE d RECORD; newer RECORD; src BIGINT;
     BEGIN
       IF NEW.evidence_document_id IS NOT NULL THEN
         SELECT * INTO d FROM estatenex_evidence_documents WHERE id = NEW.evidence_document_id;
         IF d.property_id <> NEW.property_id THEN
           RAISE EXCEPTION 'estatenex ownership: evidence document % belongs to another property', d.id USING ERRCODE = 'check_violation';
         END IF;
         IF NEW.result = 'verified' AND d.kind NOT IN (${q(OWNERSHIP_DOC_KINDS)}) THEN
           RAISE EXCEPTION 'estatenex ownership: a % does not verify ownership; a recorded deed or title commitment does', d.kind USING ERRCODE = 'check_violation';
         END IF;
         IF NEW.result = 'verified' AND d.kind = 'recorded_deed' AND (d.document_ref IS DISTINCT FROM NEW.document_ref OR d.recording_date IS DISTINCT FROM NEW.recording_date) THEN
           RAISE EXCEPTION 'estatenex ownership: the verification does not match the deed it cites (document % recorded %)', d.document_ref, d.recording_date USING ERRCODE = 'check_violation';
         END IF;
       END IF;
       IF NEW.result = 'verified' THEN
         SELECT o.id, o.owner_name, o.interest_from INTO newer FROM estatenex_ownership_records o
          WHERE o.property_id = NEW.property_id AND o.role = 'recorded_owner' AND o.verification_status = 'verified'
            AND o.interest_from IS NOT NULL AND o.interest_from >= NEW.recording_date
            AND upper(btrim(o.owner_name)) <> upper(btrim(NEW.owner_name))
          ORDER BY o.interest_from DESC LIMIT 1;
         IF newer.id IS NOT NULL THEN
           RAISE EXCEPTION 'estatenex ownership: a deed recorded % already verifies % — an older deed cannot displace it; record a conflict instead', newer.interest_from, newer.owner_name
             USING ERRCODE = 'check_violation';
         END IF;
       END IF;
       RETURN NEW;
     END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_estatenex_ownership_verification_gate ON estatenex_ownership_verifications`,
  `CREATE TRIGGER trg_estatenex_ownership_verification_gate BEFORE INSERT ON estatenex_ownership_verifications FOR EACH ROW EXECUTE FUNCTION estatenex_ownership_verification_gate()`,
  // A verified result becomes the verified recorded-owner record; an earlier verified owner's interest ends.
  `CREATE OR REPLACE FUNCTION estatenex_ownership_verification_apply() RETURNS trigger AS $fn$
     DECLARE src BIGINT;
     BEGIN
       IF NEW.result <> 'verified' THEN RETURN NULL; END IF;
       SELECT source_id INTO src FROM estatenex_evidence_documents WHERE id = NEW.evidence_document_id;
       UPDATE estatenex_ownership_records SET interest_to = NEW.recording_date
        WHERE property_id = NEW.property_id AND role = 'recorded_owner' AND verification_status = 'verified'
          AND interest_to IS NULL AND (interest_from IS NULL OR interest_from < NEW.recording_date);
       INSERT INTO estatenex_ownership_records (property_id, owner_name, owner_type, role, instrument_ref, interest_from,
           source_id, verification_status, verified_by, verified_at, verification_id)
       VALUES (NEW.property_id, NEW.owner_name,
           CASE WHEN NEW.ownership_type IN ('individual','joint_tenancy','tenancy_by_entirety','tenancy_in_common') THEN 'individual'
                WHEN NEW.ownership_type IN ('trust','land_trust') THEN 'trust' WHEN NEW.ownership_type = 'estate' THEN 'estate'
                WHEN NEW.ownership_type = 'government' THEN 'government' WHEN NEW.ownership_type = 'bank' THEN 'lender' ELSE 'entity' END,
           'recorded_owner', NEW.document_ref, NEW.recording_date, src, 'verified', NEW.reviewer, NEW.reviewed_at, NEW.id);
       RETURN NULL;
     END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_estatenex_ownership_verification_apply ON estatenex_ownership_verifications`,
  `CREATE TRIGGER trg_estatenex_ownership_verification_apply AFTER INSERT ON estatenex_ownership_verifications FOR EACH ROW EXECUTE FUNCTION estatenex_ownership_verification_apply()`,
  ...appendOnly('estatenex_ownership_verifications'),

  `CREATE TABLE IF NOT EXISTS estatenex_comp_reviews (
     id               BIGSERIAL PRIMARY KEY,
     comp_id          BIGINT NOT NULL REFERENCES estatenex_comparable_sales(id) ON DELETE RESTRICT,
     arms_length      TEXT NOT NULL CHECK (arms_length IN (${q(ARMS)})),
     arms_length_basis TEXT,
     condition        TEXT CHECK (condition IS NULL OR condition IN (${q(CONDITIONS)})),
     included         BOOLEAN NOT NULL,
     exclusion_reason TEXT,
     reviewer         TEXT NOT NULL CHECK (length(btrim(reviewer)) > 0),
     reviewed_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK (arms_length <> 'verified_arms_length' OR length(btrim(coalesce(arms_length_basis, ''))) > 0),
     CHECK (NOT (included AND arms_length = 'not_arms_length')),
     CHECK (included OR length(btrim(coalesce(exclusion_reason, ''))) > 0)
   )`,
  `CREATE OR REPLACE VIEW estatenex_comp_reviews_current AS
     SELECT DISTINCT ON (comp_id) * FROM estatenex_comp_reviews ORDER BY comp_id, id DESC`,
  ...appendOnly('estatenex_comp_reviews'),

  `CREATE TABLE IF NOT EXISTS estatenex_valuation_reviews (
     id             BIGSERIAL PRIMARY KEY,
     property_id    BIGINT NOT NULL REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     target         TEXT NOT NULL CHECK (target IN ('as_is','after_repair')),
     engine_version TEXT NOT NULL,
     inputs         JSONB NOT NULL,
     result         JSONB NOT NULL,
     status         TEXT NOT NULL CHECK (status IN ('reviewed','preliminary')),
     reviewer       TEXT,
     created_by     TEXT NOT NULL,
     created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK (status <> 'reviewed' OR length(btrim(coalesce(reviewer, ''))) > 0)
   )`,
  ...appendOnly('estatenex_valuation_reviews'),

  `CREATE TABLE IF NOT EXISTS estatenex_renovation_scopes (
     id             BIGSERIAL PRIMARY KEY,
     property_id    BIGINT NOT NULL REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     basis          TEXT NOT NULL CHECK (basis IN ('screening','inspected')),
     engine_version TEXT NOT NULL,
     items          JSONB NOT NULL,
     result         JSONB NOT NULL,
     status         TEXT NOT NULL CHECK (status IN ('incomplete','complete','invalid')),
     inspection_document_id BIGINT REFERENCES estatenex_evidence_documents(id) ON DELETE RESTRICT,
     prepared_by    TEXT NOT NULL,
     created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK (NOT (basis = 'inspected' AND status = 'complete') OR inspection_document_id IS NOT NULL)
   )`,
  ...appendOnly('estatenex_renovation_scopes'),

  `CREATE TABLE IF NOT EXISTS estatenex_scoring_configs (
     id         BIGSERIAL PRIMARY KEY,
     weights    JSONB NOT NULL,
     note       TEXT,
     set_by     TEXT NOT NULL,
     set_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK (${W.map((k) => `(weights ? '${k}')`).join(' AND ')}),
     CHECK (${W.map((k) => `coalesce((weights->>'${k}')::numeric, -1) >= 0`).join(' AND ')}),
     CHECK ((${W.map((k) => `(weights->>'${k}')::numeric`).join(' + ')}) = 100)
   )`,
  ...appendOnly('estatenex_scoring_configs'),

  `CREATE TABLE IF NOT EXISTS estatenex_jurisdictions (
     id                BIGSERIAL PRIMARY KEY,
     state             TEXT NOT NULL UNIQUE CHECK (state ~ '^[A-Z]{2}$'),
     name              TEXT NOT NULL,
     status            TEXT NOT NULL DEFAULT 'research' CHECK (status IN (${q(JURISDICTION_STATUSES)})),
     foreclosure_process TEXT,
     data_sources      TEXT,
     transaction_rules TEXT,
     licensing         TEXT,
     acquisition_partners TEXT,
     operating_costs   TEXT,
     open_questions    TEXT,
     legal_approval_ref TEXT,
     researched_at     DATE,
     updated_by        TEXT NOT NULL,
     updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK (status <> 'active' OR length(btrim(coalesce(legal_approval_ref, ''))) > 0)
   )`,
  `DROP TRIGGER IF EXISTS trg_estatenex_jurisdictions_audit ON estatenex_jurisdictions`,
  `CREATE TRIGGER trg_estatenex_jurisdictions_audit AFTER INSERT OR UPDATE ON estatenex_jurisdictions FOR EACH ROW EXECUTE FUNCTION estatenex_audit()`,

  `CREATE TABLE IF NOT EXISTS estatenex_daily_runs (
     id          BIGSERIAL PRIMARY KEY,
     run_date    DATE NOT NULL,
     trigger     TEXT NOT NULL CHECK (trigger IN ('scheduled','manual')),
     status      TEXT NOT NULL CHECK (status IN ('succeeded','partial','failed')),
     summary     JSONB NOT NULL,
     started_by  TEXT NOT NULL,
     created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS estatenex_daily_runs_by_date ON estatenex_daily_runs (run_date DESC)`,
  ...appendOnly('estatenex_daily_runs'),
  // Evidence documents are not copied into the audit log (it would duplicate the file bytes); the
  // table is append-only and records who uploaded what, when, with its hash.
  // ── county relationships (Directive 007 §3) ──
  `CREATE TABLE IF NOT EXISTS estatenex_agency_relationships (
     id                 BIGSERIAL PRIMARY KEY,
     key                TEXT NOT NULL UNIQUE CHECK (key ~ '^[a-z0-9_]+$'),
     state              TEXT NOT NULL CHECK (state ~ '^[A-Z]{2}$'),
     county             TEXT NOT NULL,
     department         TEXT NOT NULL,
     official_contact   TEXT,
     contact_basis      TEXT NOT NULL CHECK (contact_basis IN ('official_site','directory_to_confirm','unknown')),
     data_available     TEXT,
     permitted_usage    TEXT,
     subscription_options TEXT,
     api_bulk           TEXT,
     freshness          TEXT,
     source_keys        TEXT[] NOT NULL DEFAULT '{}',
     approval_status    TEXT NOT NULL DEFAULT 'not_contacted' CHECK (approval_status IN (${q(RELATIONSHIP_STATUSES)})),
     next_follow_up     DATE,
     updated_by         TEXT NOT NULL,
     updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK (approval_status <> 'terms_confirmed' OR length(btrim(coalesce(permitted_usage, ''))) > 0)
   )`,
  `DROP TRIGGER IF EXISTS trg_estatenex_agency_relationships_audit ON estatenex_agency_relationships`,
  `CREATE TRIGGER trg_estatenex_agency_relationships_audit AFTER INSERT OR UPDATE ON estatenex_agency_relationships FOR EACH ROW EXECUTE FUNCTION estatenex_audit()`,

  // Correspondence: EstateNex never sends anything. 'sent' records that a PERSON sent an approved letter.
  // Approval needs the confirmed sender identity and investment entity (Directive 007 §3) and a different
  // person from the drafter; once approved the wording and the sender are frozen.
  `CREATE TABLE IF NOT EXISTS estatenex_correspondence (
     id               BIGSERIAL PRIMARY KEY,
     relationship_id  BIGINT NOT NULL REFERENCES estatenex_agency_relationships(id) ON DELETE RESTRICT,
     direction        TEXT NOT NULL CHECK (direction IN ('outbound','inbound')),
     subject          TEXT NOT NULL CHECK (length(btrim(subject)) > 0),
     body             TEXT NOT NULL CHECK (length(btrim(body)) > 0),
     status           TEXT NOT NULL CHECK (status IN (${q(CORRESPONDENCE_STATUSES)})),
     sender_name      TEXT,
     sender_email     TEXT CHECK (sender_email IS NULL OR sender_email ~ '^[^@[:space:]]+@[^@[:space:]]+\\.[^@[:space:]]+$'),
     investment_entity TEXT,
     approved_by      TEXT,
     approved_at      TIMESTAMPTZ,
     sent_by          TEXT,
     sent_at          TIMESTAMPTZ,
     received_at      TIMESTAMPTZ,
     follow_up_on     DATE,
     created_by       TEXT NOT NULL,
     created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK (direction = 'outbound' OR (status = 'received' AND received_at IS NOT NULL)),
     CHECK (direction = 'inbound' OR status IN ('draft','approved','sent','withdrawn')),
     CHECK (status NOT IN ('approved','sent') OR (length(btrim(coalesce(sender_name,''))) > 0 AND sender_email IS NOT NULL
            AND length(btrim(coalesce(investment_entity,''))) > 0 AND approved_by IS NOT NULL AND approved_at IS NOT NULL)),
     CHECK (approved_by IS NULL OR approved_by <> created_by),
     -- an approved letter carries no unfilled placeholder such as [name] or [investment entity]
     CHECK (status NOT IN ('approved','sent') OR body !~ '\\[(name|investment entity|phone|email)\\]'),
     CHECK (status <> 'sent' OR (sent_by IS NOT NULL AND sent_at IS NOT NULL))
   )`,
  `CREATE OR REPLACE FUNCTION estatenex_correspondence_guard() RETURNS trigger AS $fn$
     BEGIN
       IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'estatenex correspondence: records are kept; withdraw a draft instead' USING ERRCODE = 'check_violation'; END IF;
       IF OLD.status IN ('sent','received','withdrawn') THEN
         RAISE EXCEPTION 'estatenex correspondence: a % letter is final', OLD.status USING ERRCODE = 'check_violation';
       END IF;
       IF NOT ((OLD.status = 'draft' AND NEW.status IN ('draft','approved','withdrawn')) OR (OLD.status = 'approved' AND NEW.status IN ('sent','withdrawn'))) THEN
         RAISE EXCEPTION 'estatenex correspondence: % → % is not allowed', OLD.status, NEW.status USING ERRCODE = 'check_violation';
       END IF;
       IF OLD.status = 'approved' AND (NEW.subject, NEW.body, NEW.sender_name, NEW.sender_email, NEW.investment_entity, NEW.approved_by, NEW.approved_at)
            IS DISTINCT FROM (OLD.subject, OLD.body, OLD.sender_name, OLD.sender_email, OLD.investment_entity, OLD.approved_by, OLD.approved_at) THEN
         RAISE EXCEPTION 'estatenex correspondence: an approved letter cannot be changed; withdraw it and draft a new one' USING ERRCODE = 'check_violation';
       END IF;
       IF NEW.relationship_id <> OLD.relationship_id OR NEW.direction <> OLD.direction OR NEW.created_by <> OLD.created_by THEN
         RAISE EXCEPTION 'estatenex correspondence: recipient, direction and drafter are fixed' USING ERRCODE = 'check_violation';
       END IF;
       RETURN NEW;
     END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_estatenex_correspondence_guard ON estatenex_correspondence`,
  `CREATE TRIGGER trg_estatenex_correspondence_guard BEFORE UPDATE OR DELETE ON estatenex_correspondence FOR EACH ROW EXECUTE FUNCTION estatenex_correspondence_guard()`,
  `DROP TRIGGER IF EXISTS trg_estatenex_correspondence_audit ON estatenex_correspondence`,
  `CREATE TRIGGER trg_estatenex_correspondence_audit AFTER INSERT OR UPDATE ON estatenex_correspondence FOR EACH ROW EXECUTE FUNCTION estatenex_audit()`,

  // ── professional partners (Directive 007 §9) ── business contacts only; nobody is engaged without approval
  `CREATE TABLE IF NOT EXISTS estatenex_partners (
     id                 BIGSERIAL PRIMARY KEY,
     category           TEXT NOT NULL CHECK (category IN (${q(PARTNER_CATEGORIES)})),
     name               TEXT NOT NULL CHECK (length(btrim(name)) > 0),
     organization       TEXT,
     business_contact   TEXT,
     service_area       TEXT,
     license_type       TEXT,
     license_number     TEXT,
     license_verified_on DATE,
     license_verification_source TEXT,
     evaluation         JSONB NOT NULL DEFAULT '{}'::jsonb,
     evaluated_by       TEXT,
     status             TEXT NOT NULL DEFAULT 'identified' CHECK (status IN (${q(PARTNER_STATUSES)})),
     engagement_scope   TEXT,
     engagement_approved_by TEXT,
     engagement_approval_ref TEXT,
     notes              TEXT,
     updated_by         TEXT NOT NULL,
     updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK (jsonb_typeof(evaluation) = 'object'),
     CHECK (license_verified_on IS NULL OR length(btrim(coalesce(license_verification_source,''))) > 0),
     -- Approved means evaluated, and licensed where Illinois licenses the trade (contractors are licensed
     -- by municipality, so a general contractor needs the license reference it holds there).
     CHECK (status NOT IN ('approved','engaged') OR (evaluation <> '{}'::jsonb AND evaluated_by IS NOT NULL
            AND license_verified_on IS NOT NULL AND length(btrim(coalesce(license_number,''))) > 0)),
     CHECK (status <> 'engaged' OR (length(btrim(coalesce(engagement_scope,''))) > 0 AND engagement_approved_by IS NOT NULL
            AND length(btrim(coalesce(engagement_approval_ref,''))) > 0))
   )`,
  `DROP TRIGGER IF EXISTS trg_estatenex_partners_audit ON estatenex_partners`,
  `CREATE TRIGGER trg_estatenex_partners_audit AFTER INSERT OR UPDATE ON estatenex_partners FOR EACH ROW EXECUTE FUNCTION estatenex_audit()`,

  // Founder decisions (Directive 010 §8). One row per decision the founder is asked to make that no other
  // EstateNex store already holds (letters, partners and deal approvals keep their own). What it refuses:
  //   • ASKING TWICE. One live row per category + action + scope: once requested, approved or declined, the
  //     same request returns the recorded row instead of a new one. A different scope is a different decision.
  //   • SELF-APPROVAL. The decider is never the requester.
  //   • REWRITING. What was asked never changes; a decided row never changes; nothing is deleted.
  `CREATE TABLE IF NOT EXISTS estatenex_founder_decisions (
     id             BIGSERIAL PRIMARY KEY,
     category       TEXT NOT NULL CHECK (category IN (${q(DECISION_CATEGORIES)})),
     action_key     TEXT NOT NULL CHECK (action_key ~ '^[a-z0-9_.:-]+$'),
     scope          TEXT NOT NULL CHECK (length(btrim(scope)) > 0),
     title          TEXT NOT NULL CHECK (length(btrim(title)) > 0),
     detail         TEXT,
     priority       SMALLINT NOT NULL DEFAULT 5 CHECK (priority BETWEEN 1 AND 9),
     status         TEXT NOT NULL DEFAULT 'requested' CHECK (status IN (${q(DECISION_STATUSES)})),
     requested_by   TEXT NOT NULL,
     requested_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     decided_by     TEXT,
     decided_at     TIMESTAMPTZ,
     decision_note  TEXT,
     CHECK (status IN ('requested','withdrawn') OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)),
     CHECK (decided_by IS NULL OR decided_by <> requested_by)
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS estatenex_founder_decisions_once ON estatenex_founder_decisions (category, action_key, scope) WHERE status <> 'withdrawn'`,
  `CREATE OR REPLACE FUNCTION estatenex_founder_decisions_guard() RETURNS trigger AS $fn$
     BEGIN
       IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'estatenex founder decisions are kept; withdraw a request instead' USING ERRCODE = 'check_violation'; END IF;
       IF OLD.status <> 'requested' THEN
         RAISE EXCEPTION 'estatenex founder decisions: a % decision is final', OLD.status USING ERRCODE = 'check_violation';
       END IF;
       IF (NEW.category, NEW.action_key, NEW.scope, NEW.title, NEW.detail, NEW.requested_by, NEW.requested_at)
          IS DISTINCT FROM (OLD.category, OLD.action_key, OLD.scope, OLD.title, OLD.detail, OLD.requested_by, OLD.requested_at) THEN
         RAISE EXCEPTION 'estatenex founder decisions: what was asked cannot change; withdraw and ask again' USING ERRCODE = 'check_violation';
       END IF;
       RETURN NEW;
     END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_estatenex_founder_decisions_guard ON estatenex_founder_decisions`,
  `CREATE TRIGGER trg_estatenex_founder_decisions_guard BEFORE UPDATE OR DELETE ON estatenex_founder_decisions FOR EACH ROW EXECUTE FUNCTION estatenex_founder_decisions_guard()`,
  `DROP TRIGGER IF EXISTS trg_estatenex_founder_decisions_audit ON estatenex_founder_decisions`,
  `CREATE TRIGGER trg_estatenex_founder_decisions_audit AFTER INSERT OR UPDATE ON estatenex_founder_decisions FOR EACH ROW EXECUTE FUNCTION estatenex_audit()`,

  ...['estatenex_ownership_verifications', 'estatenex_comp_reviews', 'estatenex_valuation_reviews',
    'estatenex_renovation_scopes', 'estatenex_scoring_configs'].flatMap(audited),

  // ── the associate workspace (founder approval, 9 Dec 2026) ──
  // Recording a letter as sent needs evidence of how and where it went. NOT VALID: letters already sent
  // keep their record (they are final and cannot be updated); every new transition to 'sent' is checked.
  `ALTER TABLE estatenex_correspondence ADD COLUMN IF NOT EXISTS sent_evidence TEXT`,
  `DO $do$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'estatenex_correspondence_sent_evidence') THEN
       ALTER TABLE estatenex_correspondence ADD CONSTRAINT estatenex_correspondence_sent_evidence
         CHECK (status <> 'sent' OR length(btrim(coalesce(sent_evidence, ''))) >= 10) NOT VALID;
     END IF; END $do$`,
  // Research tasks are now written by associates: every create, status change and reassignment is audited.
  `DROP TRIGGER IF EXISTS trg_estatenex_research_tasks_audit ON estatenex_research_tasks`,
  `CREATE TRIGGER trg_estatenex_research_tasks_audit AFTER INSERT OR UPDATE ON estatenex_research_tasks FOR EACH ROW EXECUTE FUNCTION estatenex_audit()`,
];

// Objects added to existing tables after first release. `scripts/migrate-estatenex.js --check` asserts each,
// because a table that exists can still be missing a column the routes write (the shared boot check
// deliberately names no EstateNex table — isolation.test.js).
const REQUIRED_OBJECTS = Object.freeze([
  { kind: 'column', table: 'estatenex_correspondence', name: 'sent_evidence' },
  { kind: 'constraint', table: 'estatenex_correspondence', name: 'estatenex_correspondence_sent_evidence' },
  { kind: 'trigger', table: 'estatenex_research_tasks', name: 'trg_estatenex_research_tasks_audit' },
]);
const SEED_ACTOR = `migration:${VERSION}`;
const lit = (v) => (v === null || v === undefined ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
// Research as of 7 December 2026. Every row is 'research' — nothing here activates a market.
const JURISDICTION_SEED = require('./jurisdictions-seed');
// Public agency contact details only (official sites, 7 Dec 2026). No correspondence text lives in the repo.
const AGENCY_SEED = require('./agencies-seed');
const SEED = [
  `INSERT INTO estatenex_scoring_configs (weights, note, set_by)
   SELECT '${JSON.stringify(DEFAULT_WEIGHTS)}'::jsonb, 'Founder Directive 006 §6 initial weights', '${SEED_ACTOR}'
   WHERE NOT EXISTS (SELECT 1 FROM estatenex_scoring_configs)`,
  `INSERT INTO estatenex_jurisdictions (state, name, status, foreclosure_process, data_sources, transaction_rules, licensing,
       acquisition_partners, operating_costs, open_questions, researched_at, updated_by)
   VALUES ${JURISDICTION_SEED.map((j) => `(${[j.state, j.name, 'research', j.foreclosure_process, j.data_sources, j.transaction_rules, j.licensing,
    j.acquisition_partners, j.operating_costs, j.open_questions, j.researched_at].map(lit).join(', ')}, '${SEED_ACTOR}')`).join(',\n          ')}
   ON CONFLICT (state) DO NOTHING`,
  `INSERT INTO estatenex_agency_relationships (key, state, county, department, official_contact, contact_basis, data_available, permitted_usage,
       subscription_options, api_bulk, freshness, source_keys, approval_status, updated_by)
   VALUES ${AGENCY_SEED.map((a) => `(${[a.key, a.state, a.county, a.department, a.official_contact, a.contact_basis, a.data_available, a.permitted_usage,
    a.subscription_options, a.api_bulk, a.freshness].map(lit).join(', ')}, ARRAY[${(a.source_keys || []).map(lit).join(',')}]::text[], 'not_contacted', '${SEED_ACTOR}')`).join(',\n          ')}
   ON CONFLICT (key) DO NOTHING`,
];

// Run BEFORE this module's tables are dropped: the column on a foundation table references them.
const ROLLBACK_EXTRA_DDL = Object.freeze([
  'ALTER TABLE estatenex_ownership_records DROP CONSTRAINT IF EXISTS estatenex_owner_verified_needs_review',
  'ALTER TABLE estatenex_ownership_records DROP COLUMN IF EXISTS verification_id',
  'DROP VIEW IF EXISTS estatenex_comp_reviews_current',
  'DROP FUNCTION IF EXISTS estatenex_ownership_verification_gate() CASCADE',
  'DROP FUNCTION IF EXISTS estatenex_ownership_verification_apply() CASCADE',
  'DROP FUNCTION IF EXISTS estatenex_correspondence_guard() CASCADE',
  'DROP FUNCTION IF EXISTS estatenex_founder_decisions_guard() CASCADE',
  ...CREATED_TABLES.filter((t) => !['estatenex_jurisdictions', 'estatenex_agency_relationships', 'estatenex_correspondence', 'estatenex_partners', 'estatenex_founder_decisions'].includes(t)).map((t) => `DROP FUNCTION IF EXISTS ${t}_append_only() CASCADE`),
]);

module.exports = {
  VERSION, CREATED_TABLES, ROLLBACK_ORDER, REQUIRED_OBJECTS, PRECONDITIONS, ROLLBACK_EXTRA_DDL, SEED, SEED_ACTOR, DDL: [...DDL, ...SEED],
  RELATIONSHIP_STATUSES, CORRESPONDENCE_STATUSES, DECISION_CATEGORIES, DECISION_STATUSES, PARTNER_CATEGORIES, PARTNER_STATUSES, AGENCY_SEED,
  DOC_KINDS, OWNERSHIP_DOC_KINDS, OWNERSHIP_TYPES, VERIFY_RESULTS, JURISDICTION_STATUSES, MAX_DOC_BYTES, JURISDICTION_SEED,
};
