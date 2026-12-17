'use strict';
// ── ESTATENEX EARLY ACQUISITION SCHEMA (Founder Directive 004) ────────────────
//
// Builds on the EstateNex data foundation (schema.js). Applied as its own versioned migration step.
// What the database itself refuses, so no route, agent or script can do it:
//
//   1. OUTREACH ONLY THROUGH THE GATES. An outbound contact can be logged only for a deal at
//      Outreach Approved or later, in a jurisdiction where seller outreach is allowed, to a verified
//      contact of the right party, with consent where consent is required, and never to a suppressed
//      party or contact. (No outbound sending exists in this codebase; the log is where a person
//      records what they did, and it is refused when they should not have.)
//   2. OPT-OUTS ARE PERMANENT. A logged opt-out writes a suppression in the same transaction.
//      Suppressions are append-only: nothing in the application can lift one.
//   3. NO INFERRED CONTACT DETAILS. Every contact carries where it came from. A commercial
//      enrichment provider needs a recorded founder approval reference (Directive 004 §4).
//   4. A LEGAL OWNER IS VERIFIED ONLY AGAINST A RECORDED DEED. A taxpayer, occupant or borrower is
//      recorded in its own role and never stands in for the owner (Directive 004 §3).
//   5. COMPLIANCE REVIEW BEFORE OUTREACH APPROVAL. Entering Outreach Approved needs a passing
//      compliance review of the deal's current version; for a property with any foreclosure or
//      tax-sale signal that review must carry counsel's reference.
//   6. NO DISTRESSED PROPERTY CONVEYANCES IN ILLINOIS. A deal whose terms describe a lease-back,
//      repurchase option or reconveyance is refused (765 ILCS 940/5).
//   7. OFFER ANALYSES AND COMPLIANCE REVIEWS ARE RECORDS. Append-only.

const VERSION = '2026-12-07.estatenex-acquisition.v1';
const q = (list) => list.map((v) => `'${v}'`).join(', ');
const S = require('./schema');

const PARTY_KINDS = ['individual', 'llc', 'corporation', 'partnership', 'trust', 'estate', 'government',
  'bank', 'servicer', 'law_firm', 'other'];
const OWNERSHIP_ROLES = ['recorded_owner', 'taxpayer_of_record', 'executor', 'trustee', 'government_disposition_authority',
  'reo_asset_manager', 'authorized_representative', 'occupant', 'borrower', 'lienholder', 'estate_representative'];
const CONTACT_CHANNELS = ['phone', 'email', 'mail', 'portal'];
const CONTACT_SOURCE_KINDS = ['owner_provided', 'representative_provided', 'public_record', 'official_directory',
  'court_record', 'commercial_provider'];
const CONSENT_STATUSES = ['not_required', 'required_not_obtained', 'obtained', 'withdrawn'];
const SUPPRESSION_REASONS = ['opt_out', 'do_not_call_registry', 'attorney_represented', 'bankruptcy_stay',
  'deceased', 'litigation', 'wrong_party', 'other'];
const OUTREACH_OUTCOMES = ['no_answer', 'left_message', 'spoke', 'interested', 'not_interested', 'opt_out',
  'wrong_party', 'undeliverable', 'other'];
const CASE_STATUSES = ['filed', 'judgment_entered', 'sale_scheduled', 'sold', 'dismissed', 'reinstated', 'redeemed', 'unknown'];
const SIGNAL_TYPES = ['foreclosure_filed', 'lis_pendens', 'notice_of_sale', 'judgment_entered', 'auction_scheduled',
  'tax_delinquent', 'tax_sale', 'lien_recorded', 'probate_opened', 'code_violation', 'vacant_registration',
  'bank_owned', 'government_owned', 'court_disposition'];
// Signals that make the property possibly "distressed property" (765 ILCS 940/5) for the review rule.
const FORECLOSURE_SIGNALS = ['foreclosure_filed', 'lis_pendens', 'notice_of_sale', 'judgment_entered', 'auction_scheduled', 'tax_sale'];
const ANALYSIS_STATUSES = ['blocked', 'preliminary', 'approvable'];
const REVIEW_RESULTS = ['pass', 'fail'];
const BLOCKED_STRUCTURES = ['leaseback', 'repurchase_option', 'reconveyance'];
// Stages from which an outbound contact may be logged.
const OUTREACH_STAGES = S.ACTIVE_STAGES.slice(S.ACTIVE_STAGES.indexOf('outreach_approved'));

const CREATED_TABLES = Object.freeze([
  'estatenex_parties', 'estatenex_contacts', 'estatenex_contact_suppressions', 'estatenex_outreach_log',
  'estatenex_foreclosure_cases', 'estatenex_distress_signals', 'estatenex_offer_analyses',
  'estatenex_compliance_reviews',
]);
const ROLLBACK_ORDER = Object.freeze([...CREATED_TABLES].reverse());
const PRECONDITIONS = Object.freeze([
  { name: 'EstateNex foundation applied', table: 'estatenex_deals', what: `the EstateNex data foundation (${S.VERSION}) must be applied first` },
]);

const PROVENANCE = `
     source_id         BIGINT NOT NULL REFERENCES estatenex_sources(id) ON DELETE RESTRICT,
     source_record_id  BIGINT REFERENCES estatenex_source_records(id) ON DELETE RESTRICT,
     source_ref        TEXT,
     observed_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     verification_status TEXT NOT NULL DEFAULT 'unverified' CHECK (verification_status IN (${q(S.VERIFICATION_STATUSES)})),
     verified_by       TEXT,
     verified_at       TIMESTAMPTZ,
     CHECK (verification_status <> 'verified' OR (verified_by IS NOT NULL AND verified_at IS NOT NULL))`;

const appendOnly = (table) => [
  `CREATE OR REPLACE FUNCTION ${table}_append_only() RETURNS trigger AS $fn$
     BEGIN RAISE EXCEPTION '${table} is append-only' USING ERRCODE = 'check_violation'; END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_${table}_append_only ON ${table}`,
  `CREATE TRIGGER trg_${table}_append_only BEFORE UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${table}_append_only()`,
];
const audited = (table) => [
  `DROP TRIGGER IF EXISTS trg_${table}_audit ON ${table}`,
  `CREATE TRIGGER trg_${table}_audit AFTER INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION estatenex_audit()`,
];

const DDL = [
  // ── parties: the people and organisations connected to a property ──
  `CREATE TABLE IF NOT EXISTS estatenex_parties (
     id            BIGSERIAL PRIMARY KEY,
     kind          TEXT NOT NULL CHECK (kind IN (${q(PARTY_KINDS)})),
     name          TEXT NOT NULL CHECK (length(btrim(name)) > 0),
     created_by    TEXT NOT NULL,
     created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,

  // ── ownership: roles widened; a verified recorded owner needs the deed reference ──
  `ALTER TABLE estatenex_ownership_records ADD COLUMN IF NOT EXISTS party_id BIGINT REFERENCES estatenex_parties(id) ON DELETE RESTRICT`,
  `ALTER TABLE estatenex_ownership_records ADD COLUMN IF NOT EXISTS conflict_note TEXT`,
  `ALTER TABLE estatenex_ownership_records DROP CONSTRAINT IF EXISTS estatenex_ownership_records_role_check`,
  `ALTER TABLE estatenex_ownership_records ADD CONSTRAINT estatenex_ownership_records_role_check CHECK (role IN (${q(OWNERSHIP_ROLES)}))`,
  `ALTER TABLE estatenex_ownership_records DROP CONSTRAINT IF EXISTS estatenex_owner_verified_needs_deed`,
  `ALTER TABLE estatenex_ownership_records ADD CONSTRAINT estatenex_owner_verified_needs_deed
     CHECK (role <> 'recorded_owner' OR verification_status <> 'verified' OR length(btrim(coalesce(instrument_ref, ''))) > 0)`,
  // A property with more than one current, non-superseded recorded owner record that disagree.
  `CREATE OR REPLACE VIEW estatenex_ownership_conflicts AS
     SELECT property_id, COUNT(DISTINCT upper(btrim(owner_name)))::int AS distinct_owner_names,
            array_agg(id ORDER BY id) AS record_ids
       FROM estatenex_ownership_records
      WHERE role = 'recorded_owner' AND verification_status <> 'superseded'
        AND (interest_to IS NULL OR interest_to >= CURRENT_DATE)
      GROUP BY property_id
     HAVING COUNT(DISTINCT upper(btrim(owner_name))) > 1`,

  // ── contacts: restricted; provenance required; nothing inferred ──
  `CREATE TABLE IF NOT EXISTS estatenex_contacts (
     id               BIGSERIAL PRIMARY KEY,
     party_id         BIGINT NOT NULL REFERENCES estatenex_parties(id) ON DELETE RESTRICT,
     channel          TEXT NOT NULL CHECK (channel IN (${q(CONTACT_CHANNELS)})),
     value            TEXT NOT NULL CHECK (length(btrim(value)) > 0),
     source_kind      TEXT NOT NULL CHECK (source_kind IN (${q(CONTACT_SOURCE_KINDS)})),
     source_ref       TEXT NOT NULL CHECK (length(btrim(source_ref)) > 0),
     provider_approval_ref TEXT,
     obtained_at      DATE NOT NULL,
     verified_at      DATE,
     verified_by      TEXT,
     confidence       TEXT NOT NULL DEFAULT 'low' CHECK (confidence IN (${q(S.CONFIDENCE)})),
     consent_status   TEXT NOT NULL DEFAULT 'required_not_obtained' CHECK (consent_status IN (${q(CONSENT_STATUSES)})),
     consent_ref      TEXT,
     preference_note  TEXT,
     created_by       TEXT NOT NULL,
     created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK (source_kind <> 'commercial_provider' OR length(btrim(coalesce(provider_approval_ref, ''))) > 0),
     CHECK ((verified_at IS NULL) = (verified_by IS NULL)),
     CHECK (consent_status <> 'obtained' OR length(btrim(coalesce(consent_ref, ''))) > 0),
     CHECK (channel <> 'email' OR value ~ '^[^@[:space:]]+@[^@[:space:]]+\\.[^@[:space:]]+$'),
     CHECK (channel <> 'phone' OR length(regexp_replace(value, '[^0-9]', '', 'g')) BETWEEN 10 AND 15),
     UNIQUE (party_id, channel, value)
   )`,
  `CREATE TABLE IF NOT EXISTS estatenex_contact_suppressions (
     id            BIGSERIAL PRIMARY KEY,
     party_id      BIGINT REFERENCES estatenex_parties(id) ON DELETE RESTRICT,
     contact_id    BIGINT REFERENCES estatenex_contacts(id) ON DELETE RESTRICT,
     channel       TEXT CHECK (channel IS NULL OR channel IN (${q(CONTACT_CHANNELS)})),
     reason        TEXT NOT NULL CHECK (reason IN (${q(SUPPRESSION_REASONS)})),
     note          TEXT,
     recorded_by   TEXT NOT NULL,
     recorded_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK (party_id IS NOT NULL OR contact_id IS NOT NULL)
   )`,
  ...appendOnly('estatenex_contact_suppressions'),

  // ── outreach log: what a person did; outbound refused unless every gate is open ──
  `CREATE TABLE IF NOT EXISTS estatenex_outreach_log (
     id            BIGSERIAL PRIMARY KEY,
     deal_id       BIGINT REFERENCES estatenex_deals(id) ON DELETE RESTRICT,
     party_id      BIGINT NOT NULL REFERENCES estatenex_parties(id) ON DELETE RESTRICT,
     contact_id    BIGINT REFERENCES estatenex_contacts(id) ON DELETE RESTRICT,
     channel       TEXT NOT NULL CHECK (channel IN (${q(CONTACT_CHANNELS)})),
     direction     TEXT NOT NULL CHECK (direction IN ('inbound','outbound')),
     occurred_at   TIMESTAMPTZ NOT NULL,
     outcome       TEXT NOT NULL CHECK (outcome IN (${q(OUTREACH_OUTCOMES)})),
     logged_by     TEXT NOT NULL,
     logged_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK (direction = 'inbound' OR (deal_id IS NOT NULL AND contact_id IS NOT NULL))
   )`,
  `CREATE OR REPLACE FUNCTION estatenex_outreach_gate() RETURNS trigger AS $fn$
     DECLARE d RECORD; c RECORD; g TEXT;
     BEGIN
       IF NEW.contact_id IS NOT NULL THEN
         SELECT * INTO c FROM estatenex_contacts WHERE id = NEW.contact_id;
         IF c.party_id <> NEW.party_id THEN
           RAISE EXCEPTION 'estatenex outreach: contact % does not belong to party %', NEW.contact_id, NEW.party_id USING ERRCODE = 'check_violation';
         END IF;
         IF c.channel <> NEW.channel THEN
           RAISE EXCEPTION 'estatenex outreach: contact % is a % contact, not %', NEW.contact_id, c.channel, NEW.channel USING ERRCODE = 'check_violation';
         END IF;
       END IF;
       IF NEW.direction = 'inbound' THEN RETURN NEW; END IF;
       -- CHECK constraints run after BEFORE triggers; refuse plainly rather than fail on an unset record.
       IF NEW.deal_id IS NULL OR NEW.contact_id IS NULL THEN
         RAISE EXCEPTION 'estatenex outreach: an outbound contact names its deal and the contact used' USING ERRCODE = 'check_violation';
       END IF;

       SELECT id, stage, jurisdiction INTO d FROM estatenex_deals WHERE id = NEW.deal_id;
       IF d.stage NOT IN (${q(OUTREACH_STAGES)}) THEN
         RAISE EXCEPTION 'estatenex outreach: deal % is at %, outbound contact needs Outreach Approved or later', d.id, d.stage USING ERRCODE = 'check_violation';
       END IF;
       SELECT status INTO g FROM estatenex_jurisdiction_gates WHERE jurisdiction = d.jurisdiction AND activity = 'seller_outreach';
       IF g IS DISTINCT FROM 'allowed' THEN
         RAISE EXCEPTION 'estatenex outreach: seller outreach is not allowed in %', d.jurisdiction USING ERRCODE = 'check_violation';
       END IF;
       IF c.verified_at IS NULL THEN
         RAISE EXCEPTION 'estatenex outreach: contact % is not verified', c.id USING ERRCODE = 'check_violation';
       END IF;
       IF c.consent_status IN ('required_not_obtained','withdrawn') THEN
         RAISE EXCEPTION 'estatenex outreach: contact % has consent status %', c.id, c.consent_status USING ERRCODE = 'check_violation';
       END IF;
       IF EXISTS (SELECT 1 FROM estatenex_contact_suppressions s
                   WHERE (s.party_id = NEW.party_id AND (s.channel IS NULL OR s.channel = NEW.channel))
                      OR s.contact_id = NEW.contact_id) THEN
         RAISE EXCEPTION 'estatenex outreach: party % / contact % is suppressed', NEW.party_id, NEW.contact_id USING ERRCODE = 'check_violation';
       END IF;
       RETURN NEW;
     END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_estatenex_outreach_gate ON estatenex_outreach_log`,
  `CREATE TRIGGER trg_estatenex_outreach_gate BEFORE INSERT ON estatenex_outreach_log FOR EACH ROW EXECUTE FUNCTION estatenex_outreach_gate()`,
  // An opt-out, in either direction, suppresses the party on every channel — in the same transaction.
  `CREATE OR REPLACE FUNCTION estatenex_outreach_opt_out() RETURNS trigger AS $fn$
     BEGIN
       IF NEW.outcome = 'opt_out' THEN
         INSERT INTO estatenex_contact_suppressions (party_id, reason, note, recorded_by)
         VALUES (NEW.party_id, 'opt_out', 'recorded from outreach log ' || NEW.id, NEW.logged_by);
       ELSIF NEW.outcome = 'wrong_party' AND NEW.contact_id IS NOT NULL THEN
         INSERT INTO estatenex_contact_suppressions (contact_id, reason, note, recorded_by)
         VALUES (NEW.contact_id, 'wrong_party', 'recorded from outreach log ' || NEW.id, NEW.logged_by);
       END IF;
       RETURN NULL;
     END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_estatenex_outreach_opt_out ON estatenex_outreach_log`,
  `CREATE TRIGGER trg_estatenex_outreach_opt_out AFTER INSERT ON estatenex_outreach_log FOR EACH ROW EXECUTE FUNCTION estatenex_outreach_opt_out()`,
  ...appendOnly('estatenex_outreach_log'),

  // ── foreclosure cases and distress signals (as reported by a source) ──
  `CREATE TABLE IF NOT EXISTS estatenex_foreclosure_cases (
     id               BIGSERIAL PRIMARY KEY,
     property_id      BIGINT NOT NULL REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     state            TEXT NOT NULL CHECK (state ~ '^[A-Z]{2}$'),
     county           TEXT NOT NULL,
     case_number      TEXT NOT NULL CHECK (length(btrim(case_number)) > 0),
     plaintiff_party_id BIGINT REFERENCES estatenex_parties(id) ON DELETE RESTRICT,
     filed_on         DATE,
     served_on        DATE,
     lis_pendens_recorded_on DATE,
     judgment_on      DATE,
     judgment_amount  NUMERIC(16,2) CHECK (judgment_amount IS NULL OR judgment_amount >= 0),
     abandoned_finding BOOLEAN,
     sale_date        DATE,
     status           TEXT NOT NULL DEFAULT 'unknown' CHECK (status IN (${q(CASE_STATUSES)})),
     ${PROVENANCE},
     UNIQUE (state, county, case_number)
   )`,
  `CREATE TABLE IF NOT EXISTS estatenex_distress_signals (
     id               BIGSERIAL PRIMARY KEY,
     property_id      BIGINT REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     signal           TEXT NOT NULL CHECK (signal IN (${q(SIGNAL_TYPES)})),
     signal_date      DATE,
     details          JSONB NOT NULL DEFAULT '{}'::jsonb,
     ${PROVENANCE}
   )`,
  `CREATE INDEX IF NOT EXISTS estatenex_distress_signals_by_property ON estatenex_distress_signals (property_id, signal)`,

  // ── offer analyses and compliance reviews: records, never edited ──
  `CREATE TABLE IF NOT EXISTS estatenex_offer_analyses (
     id              BIGSERIAL PRIMARY KEY,
     property_id     BIGINT NOT NULL REFERENCES estatenex_properties(id) ON DELETE RESTRICT,
     deal_id         BIGINT REFERENCES estatenex_deals(id) ON DELETE RESTRICT,
     engine_version  TEXT NOT NULL,
     inputs          JSONB NOT NULL,
     result          JSONB NOT NULL,
     status          TEXT NOT NULL CHECK (status IN (${q(ANALYSIS_STATUSES)})),
     created_by      TEXT NOT NULL,
     created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CHECK (status <> 'blocked' OR jsonb_array_length(coalesce(result->'missing', '[]'::jsonb)) > 0)
   )`,
  ...appendOnly('estatenex_offer_analyses'),
  `CREATE TABLE IF NOT EXISTS estatenex_compliance_reviews (
     id              BIGSERIAL PRIMARY KEY,
     deal_id         BIGINT NOT NULL REFERENCES estatenex_deals(id) ON DELETE RESTRICT,
     deal_version    INTEGER NOT NULL CHECK (deal_version >= 1),
     rules_version   TEXT NOT NULL,
     findings        JSONB NOT NULL,
     result          TEXT NOT NULL CHECK (result IN (${q(REVIEW_RESULTS)})),
     counsel_ref     TEXT,
     reviewed_by     TEXT NOT NULL,
     reviewed_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     -- a review that passes a 'block' finding is not a pass
     CHECK (result <> 'pass' OR NOT jsonb_path_exists(findings, '$[*] ? (@.severity == "block")'))
   )`,
  ...appendOnly('estatenex_compliance_reviews'),

  // ── the acquisition rules on deals (runs alongside the foundation's gate trigger) ──
  `CREATE OR REPLACE FUNCTION estatenex_deals_acquisition() RETURNS trigger AS $fn$
     DECLARE distressed BOOLEAN; rv RECORD;
     BEGIN
       IF NEW.jurisdiction = 'IL' AND (NEW.terms->>'structure') IN (${q(BLOCKED_STRUCTURES)}) THEN
         RAISE EXCEPTION 'estatenex deal %: % is a distressed property conveyance structure (765 ILCS 940/5); not supported',
           NEW.id, NEW.terms->>'structure' USING ERRCODE = 'check_violation';
       END IF;
       IF TG_OP = 'UPDATE' AND NEW.stage = 'outreach_approved' AND OLD.stage IS DISTINCT FROM 'outreach_approved' THEN
         SELECT * INTO rv FROM estatenex_compliance_reviews
          WHERE deal_id = NEW.id AND deal_version = NEW.version AND result = 'pass'
          ORDER BY id DESC LIMIT 1;
         IF rv IS NULL THEN
           RAISE EXCEPTION 'estatenex deal %: Outreach Approved needs a passing compliance review of version %', NEW.id, NEW.version
             USING ERRCODE = 'check_violation';
         END IF;
         distressed := EXISTS (SELECT 1 FROM estatenex_distress_signals WHERE property_id = NEW.property_id AND signal IN (${q(FORECLOSURE_SIGNALS)}))
                    OR EXISTS (SELECT 1 FROM estatenex_foreclosure_cases WHERE property_id = NEW.property_id
                                AND status NOT IN ('dismissed','reinstated','redeemed'))
                    OR EXISTS (SELECT 1 FROM estatenex_auctions WHERE property_id = NEW.property_id);
         IF distressed AND length(btrim(coalesce(rv.counsel_ref, ''))) = 0 THEN
           RAISE EXCEPTION 'estatenex deal %: the property has foreclosure or tax-sale signals; the compliance review needs counsel''s reference', NEW.id
             USING ERRCODE = 'check_violation';
         END IF;
       END IF;
       RETURN NEW;
     END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_estatenex_deals_acquisition ON estatenex_deals`,
  `CREATE TRIGGER trg_estatenex_deals_acquisition BEFORE INSERT OR UPDATE ON estatenex_deals FOR EACH ROW EXECUTE FUNCTION estatenex_deals_acquisition()`,

  ...['estatenex_parties', 'estatenex_contacts', 'estatenex_contact_suppressions', 'estatenex_outreach_log',
    'estatenex_foreclosure_cases', 'estatenex_compliance_reviews'].flatMap(audited),
];

// Early-distress sources, recorded with what was found about their terms (7 December 2026). None is
// enabled; the database refuses to enable a source without an authorised access review anyway.
const SEED_ACTOR = `migration:${VERSION}`;
const ACQUISITION_SOURCE_SEED = [
  { key: 'il_cook_circuit_clerk_cases', name: 'Cook County Circuit Court Clerk — online case search', kind: 'court_officer',
    jurisdiction_level: 'county', state: 'IL', county: 'Cook', fips: '17031', agency: 'Clerk of the Circuit Court of Cook County',
    base_url: 'https://www.cookcountyclerkofcourt.org/', access_method: 'none', access_status: 'prohibited', cost_class: 'free',
    coverage: 'Foreclosure (Chancery) dockets', permitted_usage: null,
    terms_url: 'https://www.cookcountyclerkofcourt.org/terms-and-conditions',
    notes: 'Terms limit materials to personal use and bar commercial use or transfer to third parties. Not usable for business research under its terms. Bulk court data is available only by written request approved by the Chief Judge (General Administrative Order 2002-03).' },
  { key: 'il_cook_court_bulk_data', name: 'Circuit Court of Cook County — bulk electronic court record data (by request)', kind: 'court_officer',
    jurisdiction_level: 'county', state: 'IL', county: 'Cook', fips: '17031', agency: 'Circuit Court of Cook County / Clerk',
    base_url: 'https://www.cookcountyil.gov/service/circuit-court-public-records-and-data', access_method: 'bulk_download', access_status: 'pending_review', cost_class: 'paid',
    coverage: 'Foreclosure filings (complaint dates, case numbers, parties)', permitted_usage: null,
    notes: 'Written request to the Chief Judge; requesters certify the data will not be used to sell a product or service to individuals. Needs legal review of that certification and any fee before a request.' },
  { key: 'il_lake_circuit_clerk_cases', name: 'Lake County Circuit Clerk — public case portal', kind: 'court_officer',
    jurisdiction_level: 'county', state: 'IL', county: 'Lake', fips: '17097', agency: 'Clerk of the Circuit Court of Lake County',
    base_url: 'https://prod-portal-ecourt-lakecounty-il.journaltech.com/public-portal/', access_method: 'manual', access_status: 'pending_review', cost_class: 'free',
    coverage: 'Case status for foreclosure cases', permitted_usage: null,
    notes: 'Terms: intended for the private use of the public; no reproduction or dissemination; no commercial resale; silent on automated access. Legal review needed before any use, even manual.' },
  { key: 'il_cook_clerk_recordings', name: 'Cook County Clerk — Recordings search (lis pendens, deeds, mortgages)', kind: 'government',
    jurisdiction_level: 'county', state: 'IL', county: 'Cook', fips: '17031', agency: 'Cook County Clerk, Recordings Division',
    base_url: 'https://cookcountyclerkil.gov/recordings', access_method: 'manual', access_status: 'pending_review', cost_class: 'free',
    coverage: 'Recorded lis pendens, deeds, mortgages, releases by PIN', permitted_usage: null,
    notes: 'Public search by PIN for title research. Bulk data is under a separate licence agreement. Terms of the search portal to be reviewed.' },
  { key: 'il_lake_clerk_esearch', name: 'Lake County Clerk — eSearch recorded documents', kind: 'government',
    jurisdiction_level: 'county', state: 'IL', county: 'Lake', fips: '17097', agency: 'Lake County Clerk, Recording Division',
    base_url: 'https://lc38.lakecountyil.gov/eSearch/', access_method: 'manual', access_status: 'pending_review', cost_class: 'paid',
    coverage: 'Recorded lis pendens, deeds, mortgages', permitted_usage: null,
    notes: 'Subscription with user agreement. Paid: needs founder approval before any account.' },
  { key: 'il_chicago_building_violations', name: 'City of Chicago — Building Violations (open data)', kind: 'government',
    jurisdiction_level: 'municipal', state: 'IL', county: 'Cook', fips: '17031', agency: 'City of Chicago, Department of Buildings',
    base_url: 'https://data.cityofchicago.org/d/22u3-xenr', access_method: 'api', access_status: 'pending_review', cost_class: 'free',
    coverage: 'Building code violations by address, refreshed daily', permitted_usage: null,
    notes: 'Open data portal; the dataset lists no licence. The portal Terms of Use were not located on 2026-12-07 and must be read before use.' },
];
const SOURCE_COLUMNS = ['key', 'name', 'kind', 'jurisdiction_level', 'state', 'county', 'fips', 'agency', 'base_url',
  'access_method', 'access_status', 'cost_class', 'coverage', 'permitted_usage', 'terms_url', 'terms_summary'];
const lit = (v) => (v === null || v === undefined ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
const SEED = [
  `INSERT INTO estatenex_sources (${SOURCE_COLUMNS.join(', ')})
   VALUES ${ACQUISITION_SOURCE_SEED.map((s) => `(${SOURCE_COLUMNS.map((c) => lit(c === 'terms_summary' ? s.notes : s[c])).join(', ')})`).join(',\n          ')}
   ON CONFLICT (key) DO NOTHING`,
];

const ROLLBACK_EXTRA_DDL = Object.freeze([
  'DROP TRIGGER IF EXISTS trg_estatenex_deals_acquisition ON estatenex_deals',
  'DROP FUNCTION IF EXISTS estatenex_deals_acquisition() CASCADE',
  'DROP VIEW IF EXISTS estatenex_ownership_conflicts',
  'ALTER TABLE estatenex_ownership_records DROP CONSTRAINT IF EXISTS estatenex_owner_verified_needs_deed',
  'ALTER TABLE estatenex_ownership_records DROP COLUMN IF EXISTS party_id',
  'ALTER TABLE estatenex_ownership_records DROP COLUMN IF EXISTS conflict_note',
  // Dropping a table drops its triggers, not their functions.
  'DROP FUNCTION IF EXISTS estatenex_outreach_gate() CASCADE',
  'DROP FUNCTION IF EXISTS estatenex_outreach_opt_out() CASCADE',
  ...['estatenex_contact_suppressions', 'estatenex_outreach_log', 'estatenex_offer_analyses', 'estatenex_compliance_reviews']
    .map((t) => `DROP FUNCTION IF EXISTS ${t}_append_only() CASCADE`),
]);

module.exports = {
  VERSION, CREATED_TABLES, ROLLBACK_ORDER, PRECONDITIONS, ROLLBACK_EXTRA_DDL, SEED, SEED_ACTOR,
  DDL: [...DDL, ...SEED],
  ACQUISITION_SOURCE_SEED, PARTY_KINDS, OWNERSHIP_ROLES, CONTACT_CHANNELS, CONTACT_SOURCE_KINDS, CONSENT_STATUSES,
  SUPPRESSION_REASONS, OUTREACH_OUTCOMES, CASE_STATUSES, SIGNAL_TYPES, FORECLOSURE_SIGNALS, ANALYSIS_STATUSES,
  REVIEW_RESULTS, BLOCKED_STRUCTURES, OUTREACH_STAGES,
};
