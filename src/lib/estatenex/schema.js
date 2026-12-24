// ── ESTATENEX — PHASE 1 DATA FOUNDATION (Founder Directive 001 §6) ────────────
//
// The canonical property and source model. Applied by src/lib/migrate-all.js through applyVersioned;
// scripts/migrate-estatenex.js gives operators --check and an acknowledged --rollback.
//
// THE RULES THIS SCHEMA ENFORCES IN THE DATABASE, not in application code that can be bypassed:
//
//   1. PROVENANCE. Every fact, ownership row, lien, event, auction and listing names its source, and
//      where it came from a collected record, that record. Facts are APPEND-ONLY in their values:
//      a correction is a new fact that supersedes the old one, so conflicting evidence is never lost.
//   2. PROVISIONAL IDENTITY. A property is 'provisional' until a parcel identifier is verified. A
//      'verified' row MUST carry a parcel id, and only one verified row may hold a given
//      (state, county, parcel id). Provisional duplicates are allowed — that is what dedup resolves.
//   3. PRICE KINDS ARE NOT INTERCHANGEABLE. Opening bid, asking price, judgment amount, assessed value,
//      estimated market value and actual transaction price are separate vocabulary values; a monetary
//      fact must use one of them. A recorded mortgage amount is not a balance (liens keep both apart).
//   4. AN AUTOMATED VALUATION CAN NEVER BE 'VERIFIED' (Directive §10). Enforced by CHECK.
//   5. APPROVAL GATES. A deal cannot ENTER outreach_approved, offer_approved or closing_approved
//      without an approved approval reference for that gate.
//   6. JURISDICTION GATES (Directive §11). A deal cannot enter 'contacted' unless seller outreach is
//      allowed in its jurisdiction, and a wholesale deal cannot enter 'under_contract' unless
//      assignment is allowed. Illinois is seeded with both DISABLED. Changing that is a recorded,
//      audited decision by a person, never a default.
//   7. NO HARDCODED OWNER (Directive §12). Ownership of acquired property is a reference to a
//      configurable legal entity. Nothing names PlayNexa or any technology company.
//   8. HISTORY. Collected records keep a snapshot of every distinct payload; property events, deal
//      stage history, access reviews and the audit log are append-only.
//
// ACCESS ISOLATION. Every table is prefixed estatenex_ and is read and written only by the EstateNex
// router, which is mounted behind the product boundary and its own grant check.
// src/lib/estatenex/isolation.test.js fails if any other file references an estatenex_ table.
'use strict';

const VERSION = '2026-12-07.estatenex.v1';

const q = (list) => list.map((v) => `'${v}'`).join(', ');

// ── vocabularies (exported so the application and the tests use the same lists) ──────────────
const SOURCE_KINDS = ['government', 'court_officer', 'financial_institution', 'commercial',
  'rental', 'manual_import', 'external_report'];
const ACCESS_METHODS = ['api', 'bulk_download', 'html', 'manual', 'none'];
// authorized      a person recorded that automated collection is permitted
// pending_review  not yet reviewed — collection disabled
// manual_only     automated collection is not permitted (robots, terms); staff may import by hand
// prohibited      may not be used at all
// suspended       was authorised; stopped
const ACCESS_STATUSES = ['authorized', 'pending_review', 'manual_only', 'prohibited', 'suspended'];
const COST_CLASSES = ['free', 'paid'];
const JURISDICTION_LEVELS = ['federal', 'state', 'county', 'municipal', 'private'];
const OPERATIONAL_STATUSES = ['not_started', 'active', 'paused', 'degraded', 'retired'];
const RUN_STATUSES = ['running', 'succeeded', 'partial', 'failed', 'skipped'];
const RECORD_KINDS = ['auction', 'listing', 'parcel', 'sale', 'assessment', 'land_bank',
  'tax_delinquency', 'manual', 'external_report'];
const IDENTITY_STATUSES = ['provisional', 'verified', 'merged', 'rejected'];
const VERIFICATION_STATUSES = ['unverified', 'verified', 'disputed', 'superseded'];
const FACT_CLASSES = ['identity', 'characteristic', 'monetary', 'status', 'date', 'distress'];
const MONETARY_FIELDS = ['asking_price', 'opening_bid', 'minimum_bid', 'judgment_amount',
  'assessed_value', 'estimated_market_value', 'transaction_price', 'recorded_mortgage_amount',
  'delinquent_tax_amount', 'land_bank_price'];
const LIEN_TYPES = ['mortgage', 'tax', 'judgment', 'mechanics', 'hoa', 'municipal', 'federal_tax', 'other'];
const EVENT_TYPES = ['first_seen', 'listed', 'delisted', 'price_changed', 'auction_scheduled',
  'auction_postponed', 'auction_cancelled', 'auction_sold', 'status_changed', 'removed_at_source',
  'code_violation', 'tax_delinquency', 'probate_filing', 'land_bank_acquired', 'identity_verified',
  'merged', 'external_report_imported', 'relisted', 'parcel_matched', 'parcel_match_conflict',
  'opening_bid_published', 'judgment_amount_changed'];
// Parcel matching outcomes (Directive 002 §4B). 'verified' means the parcel identity was confirmed — it
// says nothing about ownership, title or investment readiness.
const MATCH_OUTCOMES = ['verified', 'candidate', 'unresolved', 'conflict'];
const MATCH_METHODS = ['pin', 'address'];
const SALE_AUTHORITIES = ['sheriff', 'judicial_sales_corporation', 'intercounty_judicial_sales',
  'county_treasurer_tax_sale', 'land_bank', 'federal', 'other'];
const AUCTION_STATUSES = ['scheduled', 'postponed', 'cancelled', 'sold', 'sold_to_plaintiff', 'unknown'];
const LISTING_TYPES = ['reo', 'hud', 'gse', 'land_bank', 'government', 'mls', 'other'];
const LISTING_STATUSES = ['active', 'pending', 'sold', 'withdrawn', 'expired', 'unknown'];
const VALUATION_TYPES = ['as_is', 'arv', 'assessed', 'automated_estimate', 'broker_opinion', 'appraisal'];
const CONFIDENCE = ['low', 'medium', 'high'];
const STRATEGIES = ['wholesale', 'direct_resale', 'fix_and_flip', 'rental', 'brrrr', 'joint_venture'];
const OPPORTUNITY_STATUSES = ['open', 'researching', 'promoted', 'rejected', 'archived'];
const RECOMMENDATIONS = ['research_further', 'contact_seller', 'negotiate_assignment',
  'acquire_direct_resale', 'acquire_renovation', 'acquire_rental', 'refer_joint_venture', 'reject'];
// Mirrors src/lib/estatenex/plan.js LIFECYCLE + TERMINAL; estatenex.test.js pins that they agree.
// The seller acquisition workflow of Founder Directive 004 §10.
const LIFE_STAGES = ['discovered', 'ownership_research', 'owner_verified', 'contact_verification',
  'underwriting', 'compliance_review', 'outreach_approved', 'contacted', 'interested_seller',
  'offer_prepared', 'offer_approved', 'negotiation', 'under_contract', 'title_payoff_verification',
  'financing_or_buyer', 'closing_approved', 'closed'];
// 'declined' = the seller said no; 'rejected' = we decided against it; 'postponed' is the one
// resumable exit (back to an earlier active stage, as an approved exception).
const TERMINAL_STAGES = ['rejected', 'declined', 'expired', 'cancelled', 'withdrawn', 'postponed'];
const DEAL_STAGES = [...LIFE_STAGES, ...TERMINAL_STAGES, 'archived'];
const APPROVAL_GATED_STAGES = ['outreach_approved', 'offer_approved', 'closing_approved'];
const TRANSITION_KINDS = ['normal', 'terminal', 'archive', 'exception'];
const ACTIVE_STAGES = LIFE_STAGES.slice(0, -1);            // discovered … closing_approved
// Once an offer is approved, the transaction's material terms are what was approved; changing them
// needs its own approval, and bumps the version so nothing approved earlier carries over.
const AMEND_REQUIRES_APPROVAL = LIFE_STAGES.slice(LIFE_STAGES.indexOf('offer_approved'), -1);
function buildTransitions() {
  const out = [];
  for (let i = 0; i < LIFE_STAGES.length - 1; i++) out.push([LIFE_STAGES[i], LIFE_STAGES[i + 1], 'normal']);
  for (const a of ACTIVE_STAGES) for (const t of TERMINAL_STAGES) out.push([a, t, 'terminal']);
  for (const t of ['closed', ...TERMINAL_STAGES]) out.push([t, 'archived', 'archive']);
  for (let i = 1; i < ACTIVE_STAGES.length; i++) {
    for (let j = 0; j < i; j++) out.push([ACTIVE_STAGES[i], ACTIVE_STAGES[j], 'exception']);
  }
  for (const t of TERMINAL_STAGES) if (t !== 'postponed') out.push([t, 'ownership_research', 'exception']);
  for (const a of ACTIVE_STAGES) out.push(['postponed', a, 'exception']);   // resume where it stopped
  return out;
}
const DEAL_TRANSITIONS = Object.freeze(buildTransitions());
const APPROVAL_STATUSES = ['requested', 'approved', 'rejected', 'expired', 'withdrawn'];
// Activities a jurisdiction gate governs (Directive §11).
const GATE_ACTIVITIES = ['discovery', 'research', 'modeling', 'drafting', 'seller_outreach',
  'assignment', 'purchase_contract', 'auction_bid'];
const GATE_STATUSES = ['allowed', 'disabled'];
const ENTITY_TYPES = ['llc', 'corporation', 'partnership', 'trust', 'individual', 'other'];
const TASK_STATUSES = ['open', 'in_progress', 'blocked', 'done', 'cancelled'];
const IMPORT_STATUSES = ['received', 'parsed', 'rejected'];

const CREATED_TABLES = Object.freeze([
  'estatenex_legal_entities',
  'estatenex_jurisdiction_gates',
  'estatenex_sources',
  'estatenex_source_access_reviews',
  'estatenex_collection_runs',
  'estatenex_properties',
  'estatenex_external_reports',
  'estatenex_source_records',
  'estatenex_source_record_snapshots',
  'estatenex_property_facts',
  'estatenex_ownership_records',
  'estatenex_liens',
  'estatenex_property_events',
  'estatenex_auctions',
  'estatenex_listings',
  'estatenex_comparable_sales',
  'estatenex_valuations',
  'estatenex_opportunities',
  'estatenex_deals',
  'estatenex_deal_transitions',
  'estatenex_approval_refs',
  'estatenex_deal_stage_history',
  'estatenex_research_tasks',
  'estatenex_property_holdings',
  'estatenex_parcel_matches',
  'estatenex_audit_log',
]);
// Children before parents.
const ROLLBACK_ORDER = Object.freeze([...CREATED_TABLES].reverse());

const PRECONDITIONS = Object.freeze([
  { name: 'users exists', table: 'users', what: 'core tables (initDB) must be applied first' },
]);

// Provenance columns shared by every evidence table.
const PROVENANCE = `
     source_id         BIGINT NOT NULL REFERENCES estatenex_sources(id) ON DELETE RESTRICT,
     source_record_id  BIGINT REFERENCES estatenex_source_records(id) ON DELETE RESTRICT,
     observed_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     verification_status TEXT NOT NULL DEFAULT 'unverified'
       CHECK (verification_status IN (${q(VERIFICATION_STATUSES)})),
     verified_by       TEXT,
     verified_at       TIMESTAMPTZ,
     CHECK (verification_status <> 'verified' OR (verified_by IS NOT NULL AND verified_at IS NOT NULL))`;

const appendOnly = (table) => [
  `CREATE OR REPLACE FUNCTION ${table}_append_only() RETURNS trigger AS $fn$
     BEGIN
       RAISE EXCEPTION '${table} is append-only' USING ERRCODE = 'check_violation';
     END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_${table}_append_only ON ${table}`,
  `CREATE TRIGGER trg_${table}_append_only BEFORE UPDATE OR DELETE ON ${table}
     FOR EACH ROW EXECUTE FUNCTION ${table}_append_only()`,
];

const AUDITED = ['estatenex_legal_entities', 'estatenex_jurisdiction_gates', 'estatenex_sources',
  'estatenex_properties', 'estatenex_opportunities', 'estatenex_deals', 'estatenex_approval_refs',
  'estatenex_property_holdings', 'estatenex_valuations', 'estatenex_deal_transitions'];

const DDL = [
  // ── legal entities and jurisdiction gates ────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS estatenex_legal_entities (
     id            BIGSERIAL PRIMARY KEY,
     legal_name    TEXT NOT NULL CHECK (length(btrim(legal_name)) > 0),
     entity_type   TEXT NOT NULL CHECK (entity_type IN (${q(ENTITY_TYPES)})),
     formation_state CHAR(2),
     status        TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'active', 'dissolved')),
     notes         TEXT,
     created_by    TEXT NOT NULL,
     created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     UNIQUE (legal_name, formation_state)
   )`,
  `CREATE TABLE IF NOT EXISTS estatenex_jurisdiction_gates (
     id            BIGSERIAL PRIMARY KEY,
     jurisdiction  TEXT NOT NULL CHECK (jurisdiction ~ '^[A-Z]{2}(-[A-Za-z_]+)?$'),
     activity      TEXT NOT NULL CHECK (activity IN (${q(GATE_ACTIVITIES)})),
     status        TEXT NOT NULL CHECK (status IN (${q(GATE_STATUSES)})),
     basis         TEXT NOT NULL CHECK (length(btrim(basis)) > 0),
     decided_by    TEXT NOT NULL,
     decided_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     counsel_ref   TEXT,
     UNIQUE (jurisdiction, activity),
     -- Enabling a restricted activity needs a named counsel reference, not just a click.
     CHECK (status = 'disabled' OR activity IN ('discovery','research','modeling','drafting') OR counsel_ref IS NOT NULL)
   )`,

  // ── sources, access reviews, runs ────────────────────────────────────────────
  // THE SOURCE REGISTRY — every US jurisdiction without a schema change (Directive 002 §9): a source
  // is placed by level + state + county/municipality + FIPS, all optional below the level it serves.
  `CREATE TABLE IF NOT EXISTS estatenex_sources (
     id              BIGSERIAL PRIMARY KEY,
     key             TEXT NOT NULL UNIQUE CHECK (key ~ '^[a-z0-9_]+$'),
     name            TEXT NOT NULL,
     kind            TEXT NOT NULL CHECK (kind IN (${q(SOURCE_KINDS)})),
     jurisdiction_level TEXT NOT NULL DEFAULT 'county' CHECK (jurisdiction_level IN (${q(JURISDICTION_LEVELS)})),
     state           CHAR(2) CHECK (state IS NULL OR state ~ '^[A-Z]{2}$'),
     county          TEXT,
     municipality    TEXT,
     fips            TEXT CHECK (fips IS NULL OR fips ~ '^[0-9]{2}([0-9]{3})?$'),
     agency          TEXT,
     base_url        TEXT,
     coverage        TEXT,
     access_method   TEXT NOT NULL CHECK (access_method IN (${q(ACCESS_METHODS)})),
     access_status   TEXT NOT NULL DEFAULT 'pending_review' CHECK (access_status IN (${q(ACCESS_STATUSES)})),
     permitted_usage TEXT,
     cost_class      TEXT NOT NULL DEFAULT 'free' CHECK (cost_class IN (${q(COST_CLASSES)})),
     cost_note       TEXT,
     terms_url       TEXT,
     terms_summary   TEXT,
     terms_reviewed_at TIMESTAMPTZ,
     robots_note     TEXT,
     refresh_expected TEXT,
     collection_schedule TEXT,
     rate_limit_ms   INTEGER NOT NULL DEFAULT 3000 CHECK (rate_limit_ms >= 1000),
     max_requests_per_run INTEGER NOT NULL DEFAULT 200 CHECK (max_requests_per_run BETWEEN 1 AND 5000),
     official_contact TEXT,
     reliability     TEXT NOT NULL DEFAULT 'unknown' CHECK (reliability IN ('unknown','low','medium','high')),
     reliability_note TEXT,
     operational_status TEXT NOT NULL DEFAULT 'not_started' CHECK (operational_status IN (${q(OPERATIONAL_STATUSES)})),
     last_attempt_at TIMESTAMPTZ,
     last_success_at TIMESTAMPTZ,
     collection_enabled BOOLEAN NOT NULL DEFAULT FALSE,
     created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK (jurisdiction_level = 'federal' OR state IS NOT NULL),
     CHECK (jurisdiction_level NOT IN ('county','municipal') OR county IS NOT NULL OR municipality IS NOT NULL),
     -- Automated collection only from an authorised, free source (Directive §4: no paid data), with a
     -- recorded statement of what use is permitted.
     CONSTRAINT estatenex_sources_enabled_requires_authorization
       CHECK (NOT collection_enabled OR (access_status = 'authorized' AND cost_class = 'free'
                                         AND access_method IN ('api','bulk_download','html')
                                         AND permitted_usage IS NOT NULL AND terms_reviewed_at IS NOT NULL))
   )`,
  `CREATE TABLE IF NOT EXISTS estatenex_source_access_reviews (
     id            BIGSERIAL PRIMARY KEY,
     source_id     BIGINT NOT NULL REFERENCES estatenex_sources(id) ON DELETE RESTRICT,
     decision      TEXT NOT NULL CHECK (decision IN (${q(ACCESS_STATUSES)})),
     basis         TEXT NOT NULL CHECK (length(btrim(basis)) > 0),
     evidence_url  TEXT,
     reviewed_by   TEXT NOT NULL,
     reviewed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE TABLE IF NOT EXISTS estatenex_collection_runs (
     id              BIGSERIAL PRIMARY KEY,
     source_id       BIGINT NOT NULL REFERENCES estatenex_sources(id) ON DELETE RESTRICT,
     idempotency_key TEXT NOT NULL UNIQUE,
     trigger         TEXT NOT NULL CHECK (trigger IN ('schedule','manual','import')),
     started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     finished_at     TIMESTAMPTZ,
     status          TEXT NOT NULL DEFAULT 'running' CHECK (status IN (${q(RUN_STATUSES)})),
     http_requests   INTEGER NOT NULL DEFAULT 0 CHECK (http_requests >= 0),
     records_seen    INTEGER NOT NULL DEFAULT 0 CHECK (records_seen >= 0),
     records_new     INTEGER NOT NULL DEFAULT 0 CHECK (records_new >= 0),
     records_changed INTEGER NOT NULL DEFAULT 0 CHECK (records_changed >= 0),
     records_removed INTEGER NOT NULL DEFAULT 0 CHECK (records_removed >= 0),
     missing_fields  JSONB NOT NULL DEFAULT '{}'::jsonb,
     error_count     INTEGER NOT NULL DEFAULT 0 CHECK (error_count >= 0),
     error_summary   TEXT,
     started_by      TEXT,
     CHECK (status = 'running' OR finished_at IS NOT NULL)
   )`,

  // ── canonical property identity ──────────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS estatenex_properties (
     id                 BIGSERIAL PRIMARY KEY,
     state              CHAR(2) NOT NULL CHECK (state ~ '^[A-Z]{2}$'),
     county             TEXT NOT NULL CHECK (length(btrim(county)) > 0),
     municipality       TEXT,
     zip                TEXT CHECK (zip IS NULL OR zip ~ '^[0-9]{5}(-[0-9]{4})?$'),
     normalized_address TEXT,
     parcel_id          TEXT CHECK (parcel_id IS NULL OR parcel_id ~ '^[0-9A-Z]+$'),
     parcel_id_display  TEXT,
     latitude           NUMERIC(9,6) CHECK (latitude IS NULL OR latitude BETWEEN -90 AND 90),
     longitude          NUMERIC(9,6) CHECK (longitude IS NULL OR longitude BETWEEN -180 AND 180),
     property_type      TEXT,
     identity_status    TEXT NOT NULL DEFAULT 'provisional' CHECK (identity_status IN (${q(IDENTITY_STATUSES)})),
     identity_source_id BIGINT REFERENCES estatenex_sources(id) ON DELETE RESTRICT,
     identity_verified_by TEXT,
     identity_verified_at TIMESTAMPTZ,
     merged_into_id     BIGINT REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CONSTRAINT estatenex_properties_verified_needs_parcel
       CHECK (identity_status <> 'verified' OR (parcel_id IS NOT NULL AND identity_source_id IS NOT NULL
                                                AND identity_verified_by IS NOT NULL AND identity_verified_at IS NOT NULL)),
     CONSTRAINT estatenex_properties_merged_needs_target
       CHECK ((identity_status = 'merged') = (merged_into_id IS NOT NULL)),
     CHECK (merged_into_id IS NULL OR merged_into_id <> id),
     CHECK (normalized_address IS NOT NULL OR parcel_id IS NOT NULL)
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS estatenex_properties_one_verified_parcel
     ON estatenex_properties (state, county, parcel_id) WHERE identity_status = 'verified'`,
  `CREATE INDEX IF NOT EXISTS estatenex_properties_by_parcel ON estatenex_properties (state, county, parcel_id)`,
  `CREATE INDEX IF NOT EXISTS estatenex_properties_by_address ON estatenex_properties (state, county, normalized_address)`,
  `CREATE INDEX IF NOT EXISTS estatenex_properties_by_zip ON estatenex_properties (zip)`,

  // ── external report imports (County Property Watch and the like, Directive §5) ──
  `CREATE TABLE IF NOT EXISTS estatenex_external_reports (
     id              BIGSERIAL PRIMARY KEY,
     source_id       BIGINT NOT NULL REFERENCES estatenex_sources(id) ON DELETE RESTRICT,
     run_id          BIGINT REFERENCES estatenex_collection_runs(id) ON DELETE RESTRICT,
     original_filename TEXT,
     content_sha256  TEXT NOT NULL UNIQUE CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
     report_date     DATE,
     imported_by     TEXT NOT NULL,
     imported_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     status          TEXT NOT NULL DEFAULT 'received' CHECK (status IN (${q(IMPORT_STATUSES)})),
     row_count       INTEGER CHECK (row_count IS NULL OR row_count >= 0),
     raw_content     TEXT NOT NULL,
     rejection_reason TEXT
   )`,

  // ── collected records and their history ──────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS estatenex_source_records (
     id               BIGSERIAL PRIMARY KEY,
     source_id        BIGINT NOT NULL REFERENCES estatenex_sources(id) ON DELETE RESTRICT,
     external_id      TEXT NOT NULL CHECK (length(btrim(external_id)) > 0),
     record_kind      TEXT NOT NULL CHECK (record_kind IN (${q(RECORD_KINDS)})),
     source_url       TEXT,
     property_id      BIGINT REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     external_report_id BIGINT REFERENCES estatenex_external_reports(id) ON DELETE RESTRICT,
     first_seen_run_id BIGINT REFERENCES estatenex_collection_runs(id) ON DELETE RESTRICT,
     last_seen_run_id BIGINT REFERENCES estatenex_collection_runs(id) ON DELETE RESTRICT,
     first_seen_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     last_seen_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     last_changed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     removed_at_source_at TIMESTAMPTZ,
     content_sha256   TEXT NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
     current_payload  JSONB NOT NULL,
     status_at_source TEXT,
     UNIQUE (source_id, external_id),
     CHECK (last_seen_at >= first_seen_at)
   )`,
  `CREATE INDEX IF NOT EXISTS estatenex_source_records_by_property ON estatenex_source_records (property_id)`,
  `CREATE TABLE IF NOT EXISTS estatenex_source_record_snapshots (
     id               BIGSERIAL PRIMARY KEY,
     source_record_id BIGINT NOT NULL REFERENCES estatenex_source_records(id) ON DELETE RESTRICT,
     run_id           BIGINT REFERENCES estatenex_collection_runs(id) ON DELETE RESTRICT,
     captured_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     content_sha256   TEXT NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
     payload          JSONB NOT NULL
   )`,
  // A snapshot per CHANGE, not per distinct payload: A → B → A must show three states, so there is no
  // uniqueness on the hash. The ingest code writes one only when the hash differs from the current one.
  `CREATE INDEX IF NOT EXISTS estatenex_snapshots_by_record ON estatenex_source_record_snapshots (source_record_id, captured_at)`,
  ...appendOnly('estatenex_source_record_snapshots'),

  // ── facts, with provenance; values are append-only ───────────────────────────
  `CREATE TABLE IF NOT EXISTS estatenex_property_facts (
     id               BIGSERIAL PRIMARY KEY,
     property_id      BIGINT NOT NULL REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     fact_class       TEXT NOT NULL CHECK (fact_class IN (${q(FACT_CLASSES)})),
     field            TEXT NOT NULL CHECK (field ~ '^[a-z][a-z0-9_]*$'),
     value_text       TEXT,
     value_numeric    NUMERIC(16,2),
     value_date       DATE,
     currency         CHAR(3),
     as_of            DATE,
     superseded_by_id BIGINT REFERENCES estatenex_property_facts(id) ON DELETE RESTRICT,
     note             TEXT,
     ${PROVENANCE},
     CHECK (num_nonnulls(value_text, value_numeric, value_date) >= 1),
     -- A monetary fact must say WHICH kind of money it is, in a closed vocabulary, with a currency.
     CONSTRAINT estatenex_property_facts_money_kind
       CHECK (fact_class <> 'monetary' OR (field IN (${q(MONETARY_FIELDS)}) AND value_numeric IS NOT NULL
                                           AND value_numeric >= 0 AND currency IS NOT NULL)),
     CONSTRAINT estatenex_property_facts_money_only_monetary
       CHECK (fact_class = 'monetary' OR field NOT IN (${q(MONETARY_FIELDS)})),
     CHECK ((verification_status = 'superseded') = (superseded_by_id IS NOT NULL))
   )`,
  `CREATE INDEX IF NOT EXISTS estatenex_property_facts_by_property ON estatenex_property_facts (property_id, field, observed_at DESC)`,
  // Values never change. Only verification and supersession may be recorded on an existing fact.
  `CREATE OR REPLACE FUNCTION estatenex_property_facts_values_frozen() RETURNS trigger AS $fn$
     BEGIN
       IF TG_OP = 'DELETE' THEN
         RAISE EXCEPTION 'estatenex_property_facts: a fact may not be deleted; supersede it' USING ERRCODE = 'check_violation';
       END IF;
       IF NEW.property_id IS DISTINCT FROM OLD.property_id OR NEW.fact_class IS DISTINCT FROM OLD.fact_class
          OR NEW.field IS DISTINCT FROM OLD.field OR NEW.value_text IS DISTINCT FROM OLD.value_text
          OR NEW.value_numeric IS DISTINCT FROM OLD.value_numeric OR NEW.value_date IS DISTINCT FROM OLD.value_date
          OR NEW.currency IS DISTINCT FROM OLD.currency OR NEW.as_of IS DISTINCT FROM OLD.as_of
          OR NEW.source_id IS DISTINCT FROM OLD.source_id OR NEW.source_record_id IS DISTINCT FROM OLD.source_record_id
          OR NEW.observed_at IS DISTINCT FROM OLD.observed_at THEN
         RAISE EXCEPTION 'estatenex_property_facts: values and provenance are immutable; record a new fact' USING ERRCODE = 'check_violation';
       END IF;
       RETURN NEW;
     END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_estatenex_property_facts_frozen ON estatenex_property_facts`,
  `CREATE TRIGGER trg_estatenex_property_facts_frozen BEFORE UPDATE OR DELETE ON estatenex_property_facts
     FOR EACH ROW EXECUTE FUNCTION estatenex_property_facts_values_frozen()`,

  `CREATE TABLE IF NOT EXISTS estatenex_ownership_records (
     id               BIGSERIAL PRIMARY KEY,
     property_id      BIGINT NOT NULL REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     owner_name       TEXT NOT NULL,
     owner_type       TEXT CHECK (owner_type IS NULL OR owner_type IN ('individual','entity','trust','estate','government','lender','unknown')),
     role             TEXT NOT NULL DEFAULT 'recorded_owner'
       CHECK (role IN ('recorded_owner','taxpayer_of_record','executor','trustee','government_disposition_authority','reo_asset_manager','authorized_representative')),
     mailing_address  TEXT,
     interest_from    DATE,
     interest_to      DATE,
     instrument_ref   TEXT,
     ${PROVENANCE}
   )`,
  `CREATE TABLE IF NOT EXISTS estatenex_liens (
     id               BIGSERIAL PRIMARY KEY,
     property_id      BIGINT NOT NULL REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     lien_type        TEXT NOT NULL CHECK (lien_type IN (${q(LIEN_TYPES)})),
     holder_name      TEXT,
     -- What the instrument SAYS. Never a balance (Master Plan §7).
     recorded_amount  NUMERIC(16,2) CHECK (recorded_amount IS NULL OR recorded_amount >= 0),
     recorded_on      DATE,
     document_number  TEXT,
     lien_status      TEXT NOT NULL DEFAULT 'unknown' CHECK (lien_status IN ('recorded','released','unknown')),
     -- A payoff figure only from a payoff statement, with its date and the document that says so.
     verified_payoff_amount NUMERIC(16,2) CHECK (verified_payoff_amount IS NULL OR verified_payoff_amount >= 0),
     verified_payoff_as_of  DATE,
     verified_payoff_document TEXT,
     ${PROVENANCE},
     CHECK ((verified_payoff_amount IS NULL) = (verified_payoff_as_of IS NULL)),
     CHECK (verified_payoff_amount IS NULL OR verified_payoff_document IS NOT NULL)
   )`,
  `CREATE TABLE IF NOT EXISTS estatenex_property_events (
     id               BIGSERIAL PRIMARY KEY,
     property_id      BIGINT NOT NULL REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     event_type       TEXT NOT NULL CHECK (event_type IN (${q(EVENT_TYPES)})),
     occurred_at      TIMESTAMPTZ,
     observed_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     source_id        BIGINT REFERENCES estatenex_sources(id) ON DELETE RESTRICT,
     source_record_id BIGINT REFERENCES estatenex_source_records(id) ON DELETE RESTRICT,
     run_id           BIGINT REFERENCES estatenex_collection_runs(id) ON DELETE RESTRICT,
     detail           JSONB NOT NULL DEFAULT '{}'::jsonb,
     recorded_by      TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS estatenex_property_events_by_property ON estatenex_property_events (property_id, observed_at DESC)`,
  ...appendOnly('estatenex_property_events'),

  // ── auctions and listings: the current state per source record ───────────────
  `CREATE TABLE IF NOT EXISTS estatenex_auctions (
     id               BIGSERIAL PRIMARY KEY,
     property_id      BIGINT NOT NULL REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     source_id        BIGINT NOT NULL REFERENCES estatenex_sources(id) ON DELETE RESTRICT,
     source_record_id BIGINT NOT NULL UNIQUE REFERENCES estatenex_source_records(id) ON DELETE RESTRICT,
     sale_authority   TEXT NOT NULL CHECK (sale_authority IN (${q(SALE_AUTHORITIES)})),
     case_number      TEXT,
     sale_reference   TEXT,
     scheduled_for    TIMESTAMPTZ,
     auction_status   TEXT NOT NULL DEFAULT 'unknown' CHECK (auction_status IN (${q(AUCTION_STATUSES)})),
     -- An opening bid is what bidding starts at. It is not a price anyone has agreed to pay.
     opening_bid      NUMERIC(16,2) CHECK (opening_bid IS NULL OR opening_bid >= 0),
     opening_bid_observed_at TIMESTAMPTZ,
     judgment_amount  NUMERIC(16,2) CHECK (judgment_amount IS NULL OR judgment_amount >= 0),
     winning_bid      NUMERIC(16,2) CHECK (winning_bid IS NULL OR winning_bid >= 0),
     plaintiff        TEXT,
     defendant        TEXT,
     plaintiff_attorney TEXT,
     attorney_phone   TEXT,
     sale_location    TEXT,
     updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK ((opening_bid IS NULL) = (opening_bid_observed_at IS NULL)),
     CHECK (winning_bid IS NULL OR auction_status IN ('sold','sold_to_plaintiff'))
   )`,
  `CREATE INDEX IF NOT EXISTS estatenex_auctions_upcoming ON estatenex_auctions (scheduled_for) WHERE auction_status IN ('scheduled','postponed')`,
  `CREATE TABLE IF NOT EXISTS estatenex_listings (
     id               BIGSERIAL PRIMARY KEY,
     property_id      BIGINT NOT NULL REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     source_id        BIGINT NOT NULL REFERENCES estatenex_sources(id) ON DELETE RESTRICT,
     source_record_id BIGINT NOT NULL UNIQUE REFERENCES estatenex_source_records(id) ON DELETE RESTRICT,
     listing_type     TEXT NOT NULL CHECK (listing_type IN (${q(LISTING_TYPES)})),
     listing_status   TEXT NOT NULL DEFAULT 'unknown' CHECK (listing_status IN (${q(LISTING_STATUSES)})),
     -- What the seller asks. Not a value, not a sale price.
     asking_price     NUMERIC(16,2) CHECK (asking_price IS NULL OR asking_price >= 0),
     listed_on        DATE,
     delisted_on      DATE,
     listing_url      TEXT,
     contact_name     TEXT,
     contact_phone    TEXT,
     updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,

  // ── comparables and valuations ───────────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS estatenex_comparable_sales (
     id                 BIGSERIAL PRIMARY KEY,
     subject_property_id BIGINT NOT NULL REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     comp_property_id   BIGINT REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     comp_address       TEXT NOT NULL,
     sale_date          DATE NOT NULL,
     -- An actual recorded transaction price, from a sale record. Never a list price or an estimate.
     transaction_price  NUMERIC(16,2) NOT NULL CHECK (transaction_price > 0),
     distance_miles     NUMERIC(6,2) CHECK (distance_miles IS NULL OR distance_miles >= 0),
     living_sqft        INTEGER CHECK (living_sqft IS NULL OR living_sqft > 0),
     bedrooms           NUMERIC(4,1),
     bathrooms          NUMERIC(4,1),
     condition_note     TEXT,
     arms_length        BOOLEAN,
     included           BOOLEAN NOT NULL DEFAULT TRUE,
     exclusion_reason   TEXT,
     adjustments        JSONB NOT NULL DEFAULT '{}'::jsonb,
     selected_by        TEXT NOT NULL,
     ${PROVENANCE},
     CHECK (comp_property_id IS NULL OR comp_property_id <> subject_property_id),
     CHECK (included OR exclusion_reason IS NOT NULL)
   )`,
  `CREATE TABLE IF NOT EXISTS estatenex_valuations (
     id               BIGSERIAL PRIMARY KEY,
     property_id      BIGINT NOT NULL REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     valuation_type   TEXT NOT NULL CHECK (valuation_type IN (${q(VALUATION_TYPES)})),
     amount           NUMERIC(16,2) NOT NULL CHECK (amount > 0),
     as_of            DATE NOT NULL,
     method           TEXT NOT NULL,
     confidence       TEXT NOT NULL CHECK (confidence IN (${q(CONFIDENCE)})),
     comparable_ids   BIGINT[] NOT NULL DEFAULT '{}',
     prepared_by      TEXT NOT NULL,
     source_id        BIGINT REFERENCES estatenex_sources(id) ON DELETE RESTRICT,
     verified         BOOLEAN NOT NULL DEFAULT FALSE,
     verified_by      TEXT,
     verified_at      TIMESTAMPTZ,
     created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     -- Directive §10: an automated valuation is never a verified value.
     CONSTRAINT estatenex_valuations_avm_never_verified
       CHECK (valuation_type <> 'automated_estimate' OR verified = FALSE),
     -- A verified ARV rests on comparables.
     CONSTRAINT estatenex_valuations_verified_arv_needs_comps
       CHECK (valuation_type <> 'arv' OR verified = FALSE OR cardinality(comparable_ids) >= 3),
     CHECK (NOT verified OR (verified_by IS NOT NULL AND verified_at IS NOT NULL))
   )`,

  // ── opportunities, deals, approvals ──────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS estatenex_opportunities (
     id               BIGSERIAL PRIMARY KEY,
     property_id      BIGINT NOT NULL REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     strategy         TEXT NOT NULL CHECK (strategy IN (${q(STRATEGIES)})),
     status           TEXT NOT NULL DEFAULT 'open' CHECK (status IN (${q(OPPORTUNITY_STATUSES)})),
     score            NUMERIC(5,2) CHECK (score IS NULL OR score BETWEEN 0 AND 100),
     score_breakdown  JSONB NOT NULL DEFAULT '{}'::jsonb,
     recommendation   TEXT CHECK (recommendation IS NULL OR recommendation IN (${q(RECOMMENDATIONS)})),
     missing_data     JSONB NOT NULL DEFAULT '[]'::jsonb,
     basis            TEXT NOT NULL DEFAULT 'projection' CHECK (basis IN ('projection','actual')),
     created_by       TEXT NOT NULL,
     created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE TABLE IF NOT EXISTS estatenex_deals (
     id               BIGSERIAL PRIMARY KEY,
     opportunity_id   BIGINT REFERENCES estatenex_opportunities(id) ON DELETE RESTRICT,
     property_id      BIGINT NOT NULL REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     strategy         TEXT NOT NULL CHECK (strategy IN (${q(STRATEGIES)})),
     jurisdiction     TEXT NOT NULL CHECK (jurisdiction ~ '^[A-Z]{2}(-[A-Za-z_]+)?$'),
     acquiring_entity_id BIGINT REFERENCES estatenex_legal_entities(id) ON DELETE RESTRICT,
     -- The material terms of the transaction (price, assignment fee, contingencies …). Any change to
     -- these or to the columns above bumps VERSION, which is what an approval is bound to.
     terms            JSONB NOT NULL DEFAULT '{}'::jsonb,
     version          INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
     stage            TEXT NOT NULL DEFAULT 'discovered' CHECK (stage IN (${q(DEAL_STAGES)})),
     stage_changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     -- Set together with a stage change; required for terminal and exception moves.
     transition_reason TEXT,
     -- The approval the last gated move or amendment consumed (set by the trigger, not by callers).
     last_approval_id BIGINT,
     responsible_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
     created_by       TEXT NOT NULL,
     created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     -- Nothing is closed without a named acquiring entity (Directive §12).
     CHECK (stage NOT IN ('closing_approved','closed') OR acquiring_entity_id IS NOT NULL)
   )`,
  // THE PERMITTED LIFECYCLE GRAPH (Directive 002 §3). A move not in this table is refused.
  //   normal     the next step forward
  //   terminal   any active stage → rejected / expired / cancelled / withdrawn   (reason required)
  //   archive    closed or a terminal stage → archived                           (final)
  //   exception  backward to an earlier active stage, or reopening a terminal deal (reason AND approval)
  `CREATE TABLE IF NOT EXISTS estatenex_deal_transitions (
     id          BIGSERIAL PRIMARY KEY,
     from_stage  TEXT NOT NULL CHECK (from_stage IN (${q(DEAL_STAGES)})),
     to_stage    TEXT NOT NULL CHECK (to_stage IN (${q(DEAL_STAGES)})),
     kind        TEXT NOT NULL CHECK (kind IN (${q(TRANSITION_KINDS)})),
     UNIQUE (from_stage, to_stage),
     CHECK (from_stage <> to_stage)
   )`,
  `CREATE TABLE IF NOT EXISTS estatenex_approval_refs (
     id               BIGSERIAL PRIMARY KEY,
     deal_id          BIGINT NOT NULL REFERENCES estatenex_deals(id) ON DELETE RESTRICT,
     -- WHAT is approved: entering a gated stage, a specific exception move, or amending material terms.
     action           TEXT NOT NULL CHECK (action ~ '^(enter:(${APPROVAL_GATED_STAGES.join('|')})|exception:[a-z_]+>[a-z_]+|amend)$'),
     -- WHICH version of the transaction it was approved against. A material change bumps the deal's
     -- version, so an approval for an earlier version can never authorise anything afterwards.
     deal_version     INTEGER NOT NULL CHECK (deal_version >= 1),
     office_approval_id TEXT,
     status           TEXT NOT NULL DEFAULT 'requested' CHECK (status IN (${q(APPROVAL_STATUSES)})),
     requested_by     TEXT NOT NULL,
     requested_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     decided_by       TEXT,
     decided_at       TIMESTAMPTZ,
     decision_note    TEXT,
     expires_at       TIMESTAMPTZ,
     -- Single use: set by the deal trigger when the approval is relied on.
     consumed_at      TIMESTAMPTZ,
     CHECK (status IN ('requested','withdrawn') OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)),
     -- Nobody approves their own request.
     CHECK (decided_by IS NULL OR decided_by <> requested_by),
     CHECK (consumed_at IS NULL OR status = 'approved')
   )`,
  `CREATE INDEX IF NOT EXISTS estatenex_approval_refs_lookup ON estatenex_approval_refs (deal_id, action, deal_version) WHERE status = 'approved' AND consumed_at IS NULL`,
  // An approval's subject never changes, and once decided only its consumption may be recorded.
  `CREATE OR REPLACE FUNCTION estatenex_approval_refs_guard() RETURNS trigger AS $fn$
     BEGIN
       IF TG_OP = 'DELETE' THEN
         RAISE EXCEPTION 'estatenex_approval_refs: approvals are never deleted' USING ERRCODE = 'check_violation';
       END IF;
       IF NEW.deal_id IS DISTINCT FROM OLD.deal_id OR NEW.action IS DISTINCT FROM OLD.action
          OR NEW.deal_version IS DISTINCT FROM OLD.deal_version OR NEW.requested_by IS DISTINCT FROM OLD.requested_by THEN
         RAISE EXCEPTION 'estatenex_approval_refs: the subject of an approval cannot change' USING ERRCODE = 'check_violation';
       END IF;
       IF OLD.status <> 'requested' AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.decided_by IS DISTINCT FROM OLD.decided_by
          OR NEW.decided_at IS DISTINCT FROM OLD.decided_at OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
          OR (OLD.consumed_at IS NOT NULL AND NEW.consumed_at IS DISTINCT FROM OLD.consumed_at)) THEN
         RAISE EXCEPTION 'estatenex_approval_refs: a decided approval cannot be altered' USING ERRCODE = 'check_violation';
       END IF;
       RETURN NEW;
     END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_estatenex_approval_refs_guard ON estatenex_approval_refs`,
  `CREATE TRIGGER trg_estatenex_approval_refs_guard BEFORE UPDATE OR DELETE ON estatenex_approval_refs
     FOR EACH ROW EXECUTE FUNCTION estatenex_approval_refs_guard()`,
  `CREATE TABLE IF NOT EXISTS estatenex_deal_stage_history (
     id               BIGSERIAL PRIMARY KEY,
     deal_id          BIGINT NOT NULL REFERENCES estatenex_deals(id) ON DELETE RESTRICT,
     from_stage       TEXT,
     to_stage         TEXT NOT NULL,
     kind             TEXT NOT NULL,
     reason           TEXT,
     deal_version     INTEGER NOT NULL,
     changed_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     changed_by       TEXT,
     approval_ref_id  BIGINT REFERENCES estatenex_approval_refs(id) ON DELETE RESTRICT
   )`,
  ...appendOnly('estatenex_deal_stage_history'),

  // THE DEAL GATE. BEFORE INSERT OR UPDATE, every column: a deal is created only at 'discovered';
  // a material change bumps the version (and, once an offer is approved, needs an 'amend' approval);
  // a stage change must be an edge in the graph, carry a reason where required, use an unexpired,
  // unconsumed approval for THIS deal, THIS action and THIS version, and pass the jurisdiction gates.
  `CREATE OR REPLACE FUNCTION estatenex_deals_gate() RETURNS trigger AS $fn$
     DECLARE
       kind_found TEXT;
       want_action TEXT;
       appr BIGINT;
       gate_status TEXT;
       material BOOLEAN;
       paused_from TEXT;
     BEGIN
       IF TG_OP = 'INSERT' THEN
         IF NEW.stage <> 'discovered' THEN
           RAISE EXCEPTION 'estatenex deal: a deal is created at discovered, not %', NEW.stage USING ERRCODE = 'check_violation';
         END IF;
         NEW.version := 1;
         NEW.last_approval_id := NULL;
         RETURN NEW;
       END IF;

       NEW.last_approval_id := OLD.last_approval_id;
       material := NEW.property_id IS DISTINCT FROM OLD.property_id OR NEW.strategy IS DISTINCT FROM OLD.strategy
                OR NEW.jurisdiction IS DISTINCT FROM OLD.jurisdiction OR NEW.acquiring_entity_id IS DISTINCT FROM OLD.acquiring_entity_id
                OR NEW.terms IS DISTINCT FROM OLD.terms;
       NEW.version := OLD.version + CASE WHEN material THEN 1 ELSE 0 END;

       IF material AND NEW.stage IS DISTINCT FROM OLD.stage THEN
         RAISE EXCEPTION 'estatenex deal %: change the terms and the stage in separate operations', NEW.id USING ERRCODE = 'check_violation';
       END IF;

       IF material AND OLD.stage IN (${q(AMEND_REQUIRES_APPROVAL)}) THEN
         SELECT id INTO appr FROM estatenex_approval_refs
          WHERE deal_id = NEW.id AND action = 'amend' AND deal_version = OLD.version AND status = 'approved'
            AND consumed_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())
          ORDER BY decided_at DESC, id DESC LIMIT 1;
         IF appr IS NULL THEN
           RAISE EXCEPTION 'estatenex deal %: amending a deal at % requires an approved amendment of version %', NEW.id, OLD.stage, OLD.version
             USING ERRCODE = 'check_violation';
         END IF;
         NEW.last_approval_id := appr;
       END IF;

       IF NEW.stage IS NOT DISTINCT FROM OLD.stage THEN
         NEW.updated_at := NOW();
         RETURN NEW;
       END IF;

       SELECT kind INTO kind_found FROM estatenex_deal_transitions WHERE from_stage = OLD.stage AND to_stage = NEW.stage;
       IF kind_found IS NULL THEN
         RAISE EXCEPTION 'estatenex deal %: % → % is not a permitted transition', NEW.id, OLD.stage, NEW.stage USING ERRCODE = 'check_violation';
       END IF;
       IF kind_found IN ('terminal','exception')
          AND (NEW.transition_reason IS NULL OR length(btrim(NEW.transition_reason)) = 0
               OR NEW.transition_reason IS NOT DISTINCT FROM OLD.transition_reason) THEN
         RAISE EXCEPTION 'estatenex deal %: a % move needs a new reason', NEW.id, kind_found USING ERRCODE = 'check_violation';
       END IF;

       -- A postponed deal resumes where it stopped or earlier, never further on: the graph allows
       -- postponed → any active stage, so the stage it was postponed FROM is the ceiling.
       IF OLD.stage = 'postponed' THEN
         SELECT h.from_stage INTO paused_from FROM estatenex_deal_stage_history h
          WHERE h.deal_id = NEW.id AND h.to_stage = 'postponed' ORDER BY h.id DESC LIMIT 1;
         IF paused_from IS NULL
            OR array_position(ARRAY[${q(ACTIVE_STAGES)}]::text[], NEW.stage)
             > array_position(ARRAY[${q(ACTIVE_STAGES)}]::text[], paused_from) THEN
           RAISE EXCEPTION 'estatenex deal %: a postponed deal resumes at % or earlier, not %', NEW.id, coalesce(paused_from, '(unknown)'), NEW.stage
             USING ERRCODE = 'check_violation';
         END IF;
       END IF;

       want_action := CASE WHEN kind_found = 'exception' THEN 'exception:' || OLD.stage || '>' || NEW.stage
                           WHEN NEW.stage IN (${q(APPROVAL_GATED_STAGES)}) THEN 'enter:' || NEW.stage END;
       IF want_action IS NOT NULL THEN
         SELECT id INTO appr FROM estatenex_approval_refs
          WHERE deal_id = NEW.id AND action = want_action AND deal_version = NEW.version AND status = 'approved'
            AND consumed_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())
          ORDER BY decided_at DESC, id DESC LIMIT 1;
         IF appr IS NULL THEN
           RAISE EXCEPTION 'estatenex deal %: % needs an unused approval of "%" for version %', NEW.id, NEW.stage, want_action, NEW.version
             USING ERRCODE = 'check_violation';
         END IF;
         NEW.last_approval_id := appr;
       END IF;

       IF NEW.stage = 'contacted' THEN
         SELECT status INTO gate_status FROM estatenex_jurisdiction_gates
          WHERE jurisdiction = NEW.jurisdiction AND activity = 'seller_outreach';
         IF gate_status IS DISTINCT FROM 'allowed' THEN
           RAISE EXCEPTION 'estatenex deal %: seller outreach is not allowed in % (gate: %)', NEW.id, NEW.jurisdiction, COALESCE(gate_status, 'not configured')
             USING ERRCODE = 'check_violation';
         END IF;
       END IF;
       IF NEW.stage = 'under_contract' THEN
         SELECT status INTO gate_status FROM estatenex_jurisdiction_gates
          WHERE jurisdiction = NEW.jurisdiction
            AND activity = CASE WHEN NEW.strategy = 'wholesale' THEN 'assignment' ELSE 'purchase_contract' END;
         IF gate_status IS DISTINCT FROM 'allowed' THEN
           RAISE EXCEPTION 'estatenex deal %: % contracts are not allowed in % (gate: %)', NEW.id,
             CASE WHEN NEW.strategy = 'wholesale' THEN 'assignment' ELSE 'purchase' END, NEW.jurisdiction, COALESCE(gate_status, 'not configured')
             USING ERRCODE = 'check_violation';
         END IF;
       END IF;
       NEW.stage_changed_at := NOW();
       NEW.updated_at := NOW();
       RETURN NEW;
     END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_estatenex_deals_gate ON estatenex_deals`,
  `CREATE TRIGGER trg_estatenex_deals_gate BEFORE INSERT OR UPDATE ON estatenex_deals
     FOR EACH ROW EXECUTE FUNCTION estatenex_deals_gate()`,
  // History, and consumption of the approval that was relied on — in the same statement as the change.
  `CREATE OR REPLACE FUNCTION estatenex_deals_history() RETURNS trigger AS $fn$
     BEGIN
       IF TG_OP = 'INSERT' OR NEW.stage IS DISTINCT FROM OLD.stage THEN
         INSERT INTO estatenex_deal_stage_history (deal_id, from_stage, to_stage, kind, reason, deal_version, changed_by, approval_ref_id)
         VALUES (NEW.id, CASE WHEN TG_OP = 'UPDATE' THEN OLD.stage END, NEW.stage,
                 CASE WHEN TG_OP = 'INSERT' THEN 'created'
                      ELSE (SELECT kind FROM estatenex_deal_transitions WHERE from_stage = OLD.stage AND to_stage = NEW.stage) END,
                 CASE WHEN TG_OP = 'UPDATE' THEN NEW.transition_reason END, NEW.version,
                 NULLIF(current_setting('estatenex.actor', true), ''),
                 CASE WHEN TG_OP = 'UPDATE' AND NEW.last_approval_id IS DISTINCT FROM OLD.last_approval_id THEN NEW.last_approval_id END);
       END IF;
       IF TG_OP = 'UPDATE' AND NEW.last_approval_id IS DISTINCT FROM OLD.last_approval_id AND NEW.last_approval_id IS NOT NULL THEN
         UPDATE estatenex_approval_refs SET consumed_at = NOW() WHERE id = NEW.last_approval_id AND consumed_at IS NULL;
       END IF;
       RETURN NULL;
     END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_estatenex_deals_history ON estatenex_deals`,
  `CREATE TRIGGER trg_estatenex_deals_history AFTER INSERT OR UPDATE ON estatenex_deals
     FOR EACH ROW EXECUTE FUNCTION estatenex_deals_history()`,

  // ── research tasks, holdings ─────────────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS estatenex_research_tasks (
     id               BIGSERIAL PRIMARY KEY,
     property_id      BIGINT NOT NULL REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     deal_id          BIGINT REFERENCES estatenex_deals(id) ON DELETE RESTRICT,
     task_type        TEXT NOT NULL CHECK (task_type ~ '^[a-z][a-z0-9_]*$'),
     title            TEXT NOT NULL,
     status           TEXT NOT NULL DEFAULT 'open' CHECK (status IN (${q(TASK_STATUSES)})),
     assigned_to      TEXT REFERENCES users(id) ON DELETE RESTRICT,
     due_on           DATE,
     created_by       TEXT NOT NULL,
     created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     completed_at     TIMESTAMPTZ,
     outcome_note     TEXT,
     CHECK ((status = 'done') = (completed_at IS NOT NULL))
   )`,
  // Which legal entity holds which property, and for how long. Configurable; never assumed.
  `CREATE TABLE IF NOT EXISTS estatenex_property_holdings (
     id               BIGSERIAL PRIMARY KEY,
     property_id      BIGINT NOT NULL REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     entity_id        BIGINT NOT NULL REFERENCES estatenex_legal_entities(id) ON DELETE RESTRICT,
     deal_id          BIGINT REFERENCES estatenex_deals(id) ON DELETE RESTRICT,
     acquired_on      DATE NOT NULL,
     disposed_on      DATE,
     acquisition_price NUMERIC(16,2) CHECK (acquisition_price IS NULL OR acquisition_price >= 0),
     deed_document    TEXT,
     CHECK (disposed_on IS NULL OR disposed_on >= acquired_on)
   )`,

  // ── parcel matching: every attempt, with its outcome and evidence (append-only) ──
  `CREATE TABLE IF NOT EXISTS estatenex_parcel_matches (
     id               BIGSERIAL PRIMARY KEY,
     property_id      BIGINT NOT NULL REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     source_id        BIGINT NOT NULL REFERENCES estatenex_sources(id) ON DELETE RESTRICT,
     method           TEXT NOT NULL CHECK (method IN (${q(MATCH_METHODS)})),
     outcome          TEXT NOT NULL CHECK (outcome IN (${q(MATCH_OUTCOMES)})),
     queried_value    TEXT NOT NULL,
     candidate_pins   TEXT[] NOT NULL DEFAULT '{}',
     dataset_published_at TIMESTAMPTZ,
     detail           JSONB NOT NULL DEFAULT '{}'::jsonb,
     matched_by       TEXT,
     matched_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK (outcome <> 'verified' OR (method = 'pin' AND cardinality(candidate_pins) = 1)),
     CHECK (outcome <> 'candidate' OR cardinality(candidate_pins) = 1),
     CHECK (outcome <> 'unresolved' OR cardinality(candidate_pins) = 0)
   )`,
  `CREATE INDEX IF NOT EXISTS estatenex_parcel_matches_by_property ON estatenex_parcel_matches (property_id, matched_at DESC)`,
  ...appendOnly('estatenex_parcel_matches'),

  // ── audit ────────────────────────────────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS estatenex_audit_log (
     id          BIGSERIAL PRIMARY KEY,
     table_name  TEXT NOT NULL,
     row_id      BIGINT,
     action      TEXT NOT NULL CHECK (action IN ('INSERT','UPDATE','DELETE')),
     actor       TEXT,
     at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     old_row     JSONB,
     new_row     JSONB
   )`,
  `CREATE INDEX IF NOT EXISTS estatenex_audit_log_by_row ON estatenex_audit_log (table_name, row_id, at DESC)`,
  ...appendOnly('estatenex_audit_log'),
  // The actor comes from SET LOCAL estatenex.actor = '<user id>' in the application's transaction.
  `CREATE OR REPLACE FUNCTION estatenex_audit() RETURNS trigger AS $fn$
     BEGIN
       INSERT INTO estatenex_audit_log (table_name, row_id, action, actor, old_row, new_row)
       VALUES (TG_TABLE_NAME,
               CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END,
               TG_OP,
               NULLIF(current_setting('estatenex.actor', true), ''),
               CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END,
               CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END);
       RETURN NULL;
     END; $fn$ LANGUAGE plpgsql`,
  ...AUDITED.flatMap((t) => [
    `DROP TRIGGER IF EXISTS trg_${t}_audit ON ${t}`,
    `CREATE TRIGGER trg_${t}_audit AFTER INSERT OR UPDATE OR DELETE ON ${t}
       FOR EACH ROW EXECUTE FUNCTION estatenex_audit()`,
  ]),
  // Fact verification changes are audited too (values themselves cannot change).
  `DROP TRIGGER IF EXISTS trg_estatenex_property_facts_audit ON estatenex_property_facts`,
  `CREATE TRIGGER trg_estatenex_property_facts_audit AFTER UPDATE ON estatenex_property_facts
     FOR EACH ROW EXECUTE FUNCTION estatenex_audit()`,

  // ── a current-facts view: newest non-superseded fact per property, field and source ──
  `CREATE OR REPLACE VIEW estatenex_property_current_facts AS
     SELECT DISTINCT ON (property_id, field, source_id) *
       FROM estatenex_property_facts
      WHERE verification_status <> 'superseded'
      ORDER BY property_id, field, source_id, observed_at DESC, id DESC`,
];

// ── seeds: policy, not data. INSERT … ON CONFLICT DO NOTHING, so a re-run never undoes a decision ──
const SEED_ACTOR = 'migration:2026-12-07.estatenex.v1';
const IL_GATES = [
  ['discovery', 'allowed', 'Founder Directive 001 §11: property discovery is permitted.'],
  ['research', 'allowed', 'Founder Directive 001 §11: internal research is permitted.'],
  ['modeling', 'allowed', 'Founder Directive 001 §11: financial modeling is permitted.'],
  ['drafting', 'allowed', 'Founder Directive 001 §11: draft preparation is permitted.'],
  ['seller_outreach', 'disabled', 'Founder Directive 001 §11: unauthorised seller outreach is disabled until counsel approves the operating structure.'],
  ['assignment', 'disabled', 'Founder Directive 001 §11: binding assignment transactions are disabled until counsel approves the operating structure (225 ILCS 454/1-10).'],
  ['purchase_contract', 'disabled', 'Founder Directive 001 §14: no transaction execution yet.'],
  ['auction_bid', 'disabled', 'Founder Directive 001 §13: no agent or person may submit a binding auction bid through EstateNex yet.'],
];

// Feasibility findings, 7 Dec 2026. Every source starts NOT enabled; authorising one is a recorded access
// review by a named person (estatenex_source_access_reviews), never a seed value.
const IL = { state: 'IL' };
const SOURCE_REGISTRY_SEED = [
  { ...IL, key: 'il_lake_sheriff_sales', name: 'Lake County Sheriff — Foreclosure Sales Listing',
    kind: 'court_officer', jurisdiction_level: 'county', county: 'Lake', fips: '17097',
    agency: 'Lake County Sheriff’s Office, Judicial Sales Division (hosted on Tyler Technologies CivilView)',
    base_url: 'https://salesweb.civilview.com/Sales/SalesSearch?countyId=58', access_method: 'html',
    access_status: 'pending_review', coverage: 'Mortgage foreclosure sheriff sales, Lake County IL',
    terms_summary: 'Public-service page; the Sheriff does not warrant accuracy, completeness or timeliness. No terms of use and no robots.txt published (checked 2026-12-07). No login or CAPTCHA. Public accessibility is NOT treated as permission for automated collection (Directive 002 §4).',
    robots_note: 'salesweb.civilview.com/robots.txt returns 404 (none published).',
    refresh_expected: 'Last-updated stamp on the page; observed 2026-11-28 and 2026-12-06. Opening bids posted about the day before sale.',
    collection_schedule: 'Disabled — manual import until the access basis is documented',
    official_contact: 'Lake County Sheriff Judicial Sales Division, 847-377-4401' },
  { ...IL, key: 'il_lake_parcels', name: 'Lake County GIS — Open Data Tax Parcels (ArcGIS feature service)',
    kind: 'government', jurisdiction_level: 'county', county: 'Lake', fips: '17097',
    agency: 'Lake County GIS Division, Department of Information Technology',
    base_url: 'https://services3.arcgis.com/HESxeTbDliKKvec2/arcgis/rest/services/OpenData_ParcelPolygons/FeatureServer/0',
    access_method: 'api', access_status: 'pending_review',
    coverage: 'All tax parcels in Lake County IL: PIN, situs address, taxpayer of record and mailing address, centroid. No assessed values or building characteristics in this layer.',
    terms_url: 'https://www.arcgis.com/sharing/rest/content/items/89679671cfa64832ac2399a0ef52e414/data',
    terms_summary: 'Lake County, Illinois Data Terms of Use: the County grants any person the right to the data for personal or business use, free of charge; provided as-is; intended for general reference, not as a basis for financial decisions.',
    collection_schedule: 'On demand: targeted PIN/address lookups for properties under research',
    official_contact: 'gis@lakecountyil.gov, (847) 377-2388' },
  { ...IL, key: 'il_dupage_sheriff_sales', name: 'DuPage County Sheriff — Foreclosure Listings',
    kind: 'court_officer', jurisdiction_level: 'county', county: 'DuPage', fips: '17043',
    agency: 'DuPage County Sheriff’s Office', base_url: 'https://www.dupagesheriff.org/foreclosureListings',
    access_method: 'manual', access_status: 'manual_only', coverage: 'Mortgage foreclosure sheriff sales, DuPage County IL',
    terms_summary: 'Automated retrieval refused: robots policy disallows the foreclosure listing pages (checked 2026-12-07).',
    robots_note: 'Disallowed. Do not automate. Staff import by hand with the source link.',
    collection_schedule: 'Manual import only' },
  { ...IL, key: 'il_cook_assessor_open_data', name: 'Cook County Assessor — Open Data (Socrata SODA)',
    kind: 'government', jurisdiction_level: 'county', county: 'Cook', fips: '17031', agency: 'Cook County Assessor’s Office',
    base_url: 'https://datacatalog.cookcountyil.gov/', access_method: 'api', access_status: 'pending_review',
    coverage: 'Parcel universe, characteristics, recorded parcel sales, assessed values (Cook County IL)',
    terms_summary: 'Public open-data portal with a documented API; provided as-is. Terms to be recorded before enabling.' },
  { ...IL, key: 'il_cook_land_bank', name: 'Cook County Land Bank Authority — inventory', kind: 'government',
    jurisdiction_level: 'county', county: 'Cook', fips: '17031', agency: 'Cook County Land Bank Authority',
    access_method: 'none', access_status: 'pending_review', terms_summary: 'Not yet reviewed.' },
  { ...IL, key: 'il_cook_treasurer', name: 'Cook County Treasurer', kind: 'government', jurisdiction_level: 'county',
    county: 'Cook', fips: '17031', agency: 'Cook County Treasurer’s Office',
    access_method: 'none', access_status: 'pending_review', terms_summary: 'Not yet reviewed.' },
  { ...IL, key: 'il_lake_greenbook', name: 'Lake County Greenbook', kind: 'government', jurisdiction_level: 'county',
    county: 'Lake', fips: '17097', access_method: 'none', access_status: 'pending_review',
    terms_summary: 'Not yet reviewed — exact publication to be identified.' },
  { ...IL, key: 'il_will_sheriff_sales', name: 'Will County Sheriff — foreclosure sales', kind: 'court_officer',
    jurisdiction_level: 'county', county: 'Will', fips: '17197', agency: 'Will County Sheriff’s Office',
    access_method: 'none', access_status: 'pending_review', terms_summary: 'Not yet reviewed.' },
  { ...IL, key: 'il_intercounty_judicial_sales', name: 'Intercounty Judicial Sales Corporation', kind: 'court_officer',
    jurisdiction_level: 'private', agency: 'Intercounty Judicial Sales Corporation',
    access_method: 'none', access_status: 'pending_review', terms_summary: 'Private judicial sale officer — terms to be reviewed.' },
  { ...IL, key: 'il_judicial_sales_corporation', name: 'The Judicial Sales Corporation', kind: 'court_officer',
    jurisdiction_level: 'private', agency: 'The Judicial Sales Corporation', access_method: 'none', access_status: 'pending_review',
    terms_summary: 'Private judicial sale officer — terms to be reviewed. Makes no title guarantee.' },
  { key: 'us_hud_home_store', name: 'HUD Home Store', kind: 'financial_institution', jurisdiction_level: 'federal',
    agency: 'U.S. Department of Housing and Urban Development', coverage: 'HUD-owned single-family homes, nationwide',
    access_method: 'none', access_status: 'pending_review', terms_summary: 'Federal site — terms to be reviewed before any automated access.' },
  { key: 'us_fannie_homepath', name: 'Fannie Mae HomePath', kind: 'financial_institution', jurisdiction_level: 'federal',
    agency: 'Fannie Mae', coverage: 'Fannie Mae-owned REO, nationwide (agent-listed)',
    access_method: 'none', access_status: 'pending_review', terms_summary: 'Terms to be reviewed.' },
  { ...IL, key: 'il_broker_mls_listings', name: 'Broker-provided MLS listings (MRED), Chicago suburbs', kind: 'commercial',
    jurisdiction_level: 'private', agency: 'A licensed Illinois broker (to be approved)', coverage: 'Active MLS listings in Cook, Lake, DuPage and Will from a broker saved search',
    access_method: 'manual', access_status: 'pending_review',
    terms_summary: 'Rows come from a licensed broker under that broker\'s MLS rules, or are read by a person and confirmed with the listing broker. No scraping of portals or IDX sites. Becomes manual_only only once a broker relationship is approved.' },
  { key: 'us_freddie_homesteps', name: 'Freddie Mac HomeSteps', kind: 'financial_institution', jurisdiction_level: 'federal',
    agency: 'Freddie Mac', access_method: 'none', access_status: 'pending_review',
    terms_summary: 'Current status of the HomeSteps site to be confirmed.' },
  { ...IL, key: 'ext_county_property_watch', name: 'County Property Watch (external ChatGPT automation)', kind: 'external_report',
    jurisdiction_level: 'private', access_method: 'manual', access_status: 'manual_only',
    coverage: 'AI-generated daily summaries; NOT an authoritative property record',
    terms_summary: 'External report produced outside PlayNexa One. Imported by hand only; every claim starts unverified.',
    collection_schedule: 'Optional manual paste or upload' },
];
const SOURCE_SEED_COLUMNS = ['key', 'name', 'kind', 'jurisdiction_level', 'state', 'county', 'fips', 'agency', 'base_url',
  'access_method', 'access_status', 'coverage', 'terms_url', 'terms_summary', 'robots_note', 'refresh_expected',
  'collection_schedule', 'official_contact'];

function sourceSeedSql() {
  const lit = (v) => (v === null || v === undefined ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
  const rows = SOURCE_REGISTRY_SEED.map((s) => `(${SOURCE_SEED_COLUMNS.map((c) => lit(s[c])).join(', ')})`);
  return `INSERT INTO estatenex_sources (${SOURCE_SEED_COLUMNS.join(', ')})
          VALUES ${rows.join(',\n                 ')}
          ON CONFLICT (key) DO NOTHING`;
}

const SEED = [
  `INSERT INTO estatenex_deal_transitions (from_stage, to_stage, kind)
   VALUES ${DEAL_TRANSITIONS.map(([f, t, k]) => `('${f}', '${t}', '${k}')`).join(', ')}
   ON CONFLICT (from_stage, to_stage) DO NOTHING`,
  `INSERT INTO estatenex_jurisdiction_gates (jurisdiction, activity, status, basis, decided_by)
   VALUES ${IL_GATES.map(([a, s, b]) => `('IL', '${a}', '${s}', '${b.replace(/'/g, "''")}', '${SEED_ACTOR}')`).join(', ')}
   ON CONFLICT (jurisdiction, activity) DO NOTHING`,
  sourceSeedSql(),
];

const ROLLBACK_EXTRA_DDL = Object.freeze([
  'DROP VIEW IF EXISTS estatenex_property_current_facts',
  'DROP FUNCTION IF EXISTS estatenex_audit() CASCADE',
  'DROP FUNCTION IF EXISTS estatenex_deals_gate() CASCADE',
  'DROP FUNCTION IF EXISTS estatenex_deals_history() CASCADE',
  'DROP FUNCTION IF EXISTS estatenex_property_facts_values_frozen() CASCADE',
  'DROP FUNCTION IF EXISTS estatenex_approval_refs_guard() CASCADE',
  ...['estatenex_property_events', 'estatenex_deal_stage_history', 'estatenex_audit_log',
    'estatenex_source_record_snapshots', 'estatenex_parcel_matches']
    .map((t) => `DROP FUNCTION IF EXISTS ${t}_append_only() CASCADE`),
]);

module.exports = {
  VERSION, CREATED_TABLES, ROLLBACK_ORDER, PRECONDITIONS, ROLLBACK_EXTRA_DDL, SEED, SEED_ACTOR,
  DDL: [...DDL, ...SEED],
  SOURCE_REGISTRY_SEED, IL_GATES,
  SOURCE_KINDS, ACCESS_METHODS, ACCESS_STATUSES, COST_CLASSES, RUN_STATUSES, RECORD_KINDS,
  IDENTITY_STATUSES, VERIFICATION_STATUSES, FACT_CLASSES, MONETARY_FIELDS, LIEN_TYPES, EVENT_TYPES,
  SALE_AUTHORITIES, AUCTION_STATUSES, LISTING_TYPES, LISTING_STATUSES, VALUATION_TYPES, CONFIDENCE,
  STRATEGIES, OPPORTUNITY_STATUSES, RECOMMENDATIONS, DEAL_STAGES, APPROVAL_GATED_STAGES,
  TRANSITION_KINDS, DEAL_TRANSITIONS, ACTIVE_STAGES, TERMINAL_STAGES, AMEND_REQUIRES_APPROVAL,
  JURISDICTION_LEVELS, OPERATIONAL_STATUSES, MATCH_OUTCOMES, MATCH_METHODS,
  APPROVAL_STATUSES, GATE_ACTIVITIES, GATE_STATUSES, ENTITY_TYPES, TASK_STATUSES,
};
