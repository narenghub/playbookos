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

const CREATED_TABLES = Object.freeze(['estatenex_evidence_documents', 'estatenex_ownership_verifications', 'estatenex_comp_reviews',
  'estatenex_valuation_reviews', 'estatenex_renovation_scopes', 'estatenex_scoring_configs', 'estatenex_jurisdictions', 'estatenex_daily_runs']);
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
  ...['estatenex_ownership_verifications', 'estatenex_comp_reviews', 'estatenex_valuation_reviews',
    'estatenex_renovation_scopes', 'estatenex_scoring_configs'].flatMap(audited),
];

const SEED_ACTOR = `migration:${VERSION}`;
const lit = (v) => (v === null || v === undefined ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
// Research as of 7 December 2026. Every row is 'research' — nothing here activates a market.
const JURISDICTION_SEED = require('./jurisdictions-seed');
const SEED = [
  `INSERT INTO estatenex_scoring_configs (weights, note, set_by)
   SELECT '${JSON.stringify(DEFAULT_WEIGHTS)}'::jsonb, 'Founder Directive 006 §6 initial weights', '${SEED_ACTOR}'
   WHERE NOT EXISTS (SELECT 1 FROM estatenex_scoring_configs)`,
  `INSERT INTO estatenex_jurisdictions (state, name, status, foreclosure_process, data_sources, transaction_rules, licensing,
       acquisition_partners, operating_costs, open_questions, researched_at, updated_by)
   VALUES ${JURISDICTION_SEED.map((j) => `(${[j.state, j.name, 'research', j.foreclosure_process, j.data_sources, j.transaction_rules, j.licensing,
    j.acquisition_partners, j.operating_costs, j.open_questions, j.researched_at].map(lit).join(', ')}, '${SEED_ACTOR}')`).join(',\n          ')}
   ON CONFLICT (state) DO NOTHING`,
];

// Run BEFORE this module's tables are dropped: the column on a foundation table references them.
const ROLLBACK_EXTRA_DDL = Object.freeze([
  'ALTER TABLE estatenex_ownership_records DROP CONSTRAINT IF EXISTS estatenex_owner_verified_needs_review',
  'ALTER TABLE estatenex_ownership_records DROP COLUMN IF EXISTS verification_id',
  'DROP VIEW IF EXISTS estatenex_comp_reviews_current',
  'DROP FUNCTION IF EXISTS estatenex_ownership_verification_gate() CASCADE',
  'DROP FUNCTION IF EXISTS estatenex_ownership_verification_apply() CASCADE',
  ...CREATED_TABLES.filter((t) => t !== 'estatenex_jurisdictions').map((t) => `DROP FUNCTION IF EXISTS ${t}_append_only() CASCADE`),
]);

module.exports = {
  VERSION, CREATED_TABLES, ROLLBACK_ORDER, PRECONDITIONS, ROLLBACK_EXTRA_DDL, SEED, SEED_ACTOR, DDL: [...DDL, ...SEED],
  DOC_KINDS, OWNERSHIP_DOC_KINDS, OWNERSHIP_TYPES, VERIFY_RESULTS, JURISDICTION_STATUSES, MAX_DOC_BYTES, JURISDICTION_SEED,
};
