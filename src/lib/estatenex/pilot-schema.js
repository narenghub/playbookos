'use strict';
// ── ESTATENEX PILOT SCHEMA (Founder Directive 005) ────────────────────────────
//
// Applied as its own versioned migration step after the early-acquisition module.
//
//   1. DELEGATED CONTACT ACCESS (§8). The founder no longer has to handle every contact record.
//      A named person can be granted contact access — narrowly (read, or read and record), with a
//      stated reason, a compliance approval reference and an expiry — by a super admin. A grant can
//      be revoked and never edited otherwise; the granter cannot approve their own grant for
//      compliance; every contact read or write is logged, append-only, with the user and the party.
//   2. SOURCE REGISTRY ADDITIONS (§3). Every source found for Directive 005 is registered with what
//      was established about its terms. None is enabled by this migration.

const VERSION = '2026-12-07.estatenex-pilot.v1';
const q = (list) => list.map((v) => `'${v}'`).join(', ');
const A = require('./acquisition-schema');

const GRANT_SCOPES = ['read', 'read_write'];
const ACCESS_ACTIONS = ['list_contacts', 'create_party', 'create_contact', 'create_suppression', 'log_outreach', 'denied'];
const MAX_GRANT_DAYS = 180;

const CREATED_TABLES = Object.freeze(['estatenex_contact_access_grants', 'estatenex_contact_access_log']);
const ROLLBACK_ORDER = Object.freeze([...CREATED_TABLES].reverse());
const PRECONDITIONS = Object.freeze([
  { name: 'EstateNex early acquisition applied', table: 'estatenex_contacts', what: `the early acquisition module (${A.VERSION}) must be applied first` },
]);

const appendOnly = (table) => [
  `CREATE OR REPLACE FUNCTION ${table}_append_only() RETURNS trigger AS $fn$
     BEGIN RAISE EXCEPTION '${table} is append-only' USING ERRCODE = 'check_violation'; END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_${table}_append_only ON ${table}`,
  `CREATE TRIGGER trg_${table}_append_only BEFORE UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${table}_append_only()`,
];

const DDL = [
  `CREATE TABLE IF NOT EXISTS estatenex_contact_access_grants (
     id               BIGSERIAL PRIMARY KEY,
     user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
     scope            TEXT NOT NULL CHECK (scope IN (${q(GRANT_SCOPES)})),
     reason           TEXT NOT NULL CHECK (length(btrim(reason)) >= 20),
     compliance_ref   TEXT NOT NULL CHECK (length(btrim(compliance_ref)) > 0),
     compliance_approved_by TEXT NOT NULL,
     granted_by       TEXT NOT NULL,
     granted_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     expires_at       TIMESTAMPTZ NOT NULL,
     revoked_at       TIMESTAMPTZ,
     revoked_by       TEXT,
     revoke_reason    TEXT,
     -- The person granting is not the person approving it for compliance, and nobody grants themselves.
     CHECK (compliance_approved_by <> granted_by),
     CHECK (user_id <> granted_by),
     CHECK (expires_at > granted_at AND expires_at <= granted_at + INTERVAL '${MAX_GRANT_DAYS} days'),
     CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
     CHECK (revoked_at IS NULL OR length(btrim(coalesce(revoke_reason, ''))) > 0)
   )`,
  `CREATE INDEX IF NOT EXISTS estatenex_contact_access_grants_by_user ON estatenex_contact_access_grants (user_id)`,
  // A grant is revoked — once — and never otherwise changed or deleted.
  `CREATE OR REPLACE FUNCTION estatenex_contact_access_grants_guard() RETURNS trigger AS $fn$
     BEGIN
       IF TG_OP = 'DELETE' THEN
         RAISE EXCEPTION 'estatenex contact access grants are never deleted; revoke instead' USING ERRCODE = 'check_violation';
       END IF;
       IF OLD.revoked_at IS NOT NULL THEN
         RAISE EXCEPTION 'estatenex contact access grant % is already revoked', OLD.id USING ERRCODE = 'check_violation';
       END IF;
       IF (to_jsonb(NEW) - 'revoked_at' - 'revoked_by' - 'revoke_reason') <> (to_jsonb(OLD) - 'revoked_at' - 'revoked_by' - 'revoke_reason')
          OR NEW.revoked_at IS NULL THEN
         RAISE EXCEPTION 'estatenex contact access grant %: only revocation is allowed', OLD.id USING ERRCODE = 'check_violation';
       END IF;
       RETURN NEW;
     END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_estatenex_contact_access_grants_guard ON estatenex_contact_access_grants`,
  `CREATE TRIGGER trg_estatenex_contact_access_grants_guard BEFORE UPDATE OR DELETE ON estatenex_contact_access_grants
     FOR EACH ROW EXECUTE FUNCTION estatenex_contact_access_grants_guard()`,
  `DROP TRIGGER IF EXISTS trg_estatenex_contact_access_grants_audit ON estatenex_contact_access_grants`,
  `CREATE TRIGGER trg_estatenex_contact_access_grants_audit AFTER INSERT OR UPDATE ON estatenex_contact_access_grants
     FOR EACH ROW EXECUTE FUNCTION estatenex_audit()`,
  // Every contact read or write, and every refusal. Ids only, never the contact values.
  `CREATE TABLE IF NOT EXISTS estatenex_contact_access_log (
     id         BIGSERIAL PRIMARY KEY,
     user_id    TEXT NOT NULL,
     role       TEXT,
     grant_id   BIGINT REFERENCES estatenex_contact_access_grants(id) ON DELETE RESTRICT,
     action     TEXT NOT NULL CHECK (action IN (${q(ACCESS_ACTIONS)})),
     party_id   BIGINT,
     route      TEXT NOT NULL,
     at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS estatenex_contact_access_log_by_user ON estatenex_contact_access_log (user_id, at DESC)`,
  ...appendOnly('estatenex_contact_access_log'),
];

// Sources found for Directive 005 (checked 7 December 2026). Terms text is in terms_summary.
const SEED_ACTOR = `migration:${VERSION}`;
const PILOT_SOURCE_SEED = [
  { key: 'il_lake_tax_parcel_info', name: 'Lake County GIS — Tax Parcel Information (characteristics, assessments, last two sales)', kind: 'government',
    jurisdiction_level: 'county', state: 'IL', county: 'Lake', fips: '17097', agency: 'Lake County GIS Division / Chief County Assessment Office',
    base_url: 'https://maps.lakecountyil.gov/arcgis/rest/services/GISMapping/WABParcels/MapServer/12', access_method: 'api', access_status: 'pending_review', cost_class: 'free',
    coverage: 'All 279,261 Lake County parcels: class, bedrooms, baths, living area, year built, condition, assessed values, last two recorded sales with document numbers',
    terms_url: 'https://www.arcgis.com/sharing/rest/content/items/89679671cfa64832ac2399a0ef52e414/data',
    notes: 'Lake County Data Terms of Use: business use free of charge; general reference only, not a basis for financial decisions. Same publisher as the open-data parcel layer. Confirm with gis@lakecountyil.gov that the map service is covered.' },
  { key: 'il_cook_assessor_parcel_universe', name: 'Cook County Assessor — Parcel Universe (open data)', kind: 'government',
    jurisdiction_level: 'county', state: 'IL', county: 'Cook', fips: '17031', agency: "Cook County Assessor's Office, Data Department",
    base_url: 'https://datacatalog.cookcountyil.gov/d/nj4t-kc8j', access_method: 'api', access_status: 'pending_review', cost_class: 'free',
    coverage: 'Every Cook County PIN with location and classification',
    notes: 'Dataset metadata names no licence. The 2013 GIS Open Data Ordinance allows commercial use of GIS data when compiled with other data. Written confirmation of permitted business use requested before collection.' },
  { key: 'il_cook_assessor_assessed_values', name: 'Cook County Assessor — Assessed Values (open data)', kind: 'government',
    jurisdiction_level: 'county', state: 'IL', county: 'Cook', fips: '17031', agency: "Cook County Assessor's Office, Data Department",
    base_url: 'https://datacatalog.cookcountyil.gov/d/uzyt-m557', access_method: 'api', access_status: 'pending_review', cost_class: 'free',
    coverage: 'Land, building and total assessed values, 1999–present, refreshed bi-weekly',
    notes: 'No licence in metadata; values are assessed, not market. Pending the same written confirmation.' },
  { key: 'il_cook_assessor_characteristics', name: 'Cook County Assessor — Residential Improvement Characteristics (open data)', kind: 'government',
    jurisdiction_level: 'county', state: 'IL', county: 'Cook', fips: '17031', agency: "Cook County Assessor's Office, Data Department",
    base_url: 'https://datacatalog.cookcountyil.gov/d/x54s-btds', access_method: 'api', access_status: 'pending_review', cost_class: 'free',
    coverage: 'Single and multi-family building characteristics', notes: 'Pending the same written confirmation.' },
  { key: 'il_cook_assessor_parcel_sales', name: 'Cook County Assessor — Parcel Sales (open data)', kind: 'government',
    jurisdiction_level: 'county', state: 'IL', county: 'Cook', fips: '17031', agency: "Cook County Assessor's Office, Data Department",
    base_url: 'https://datacatalog.cookcountyil.gov/d/wvhk-k5uv', access_method: 'api', access_status: 'pending_review', cost_class: 'free',
    coverage: 'Recorded parcel sales usable as comparables', notes: 'Pending the same written confirmation.' },
  { key: 'il_lake_clerk_green_book', name: 'Lake County Clerk — County-owned ("green book") properties', kind: 'government',
    jurisdiction_level: 'county', state: 'IL', county: 'Lake', fips: '17097', agency: 'Lake County Clerk (tax redemption / County of Lake, Trustee)',
    base_url: 'https://lakecountyil.gov/292/Tax-Redemption-Process', access_method: 'manual', access_status: 'pending_review', cost_class: 'free',
    coverage: 'Properties taken by the County as trustee after tax deeds, sold as-is', notes: 'Government-owned inventory. Purchase procedure and list access to be confirmed with the Clerk.' },
  { key: 'il_lake_treasurer_delinquent_list', name: 'Lake County Treasurer — delinquent tax list (tax sale)', kind: 'government',
    jurisdiction_level: 'county', state: 'IL', county: 'Lake', fips: '17097', agency: 'Lake County Treasurer',
    base_url: 'https://www.lakecountyil.gov/552/Tax-Sale-Information', access_method: 'none', access_status: 'prohibited', cost_class: 'paid',
    coverage: 'Parcels with delinquent taxes offered at the annual tax sale',
    notes: 'The list ($100) is for the sole purpose of the delinquent tax sale; any other use is prohibited. Not usable for acquisition research.' },
  { key: 'il_cook_land_bank_inventory', name: 'Cook County Land Bank Authority — property inventory', kind: 'government',
    jurisdiction_level: 'county', state: 'IL', county: 'Cook', fips: '17031', agency: 'Cook County Land Bank Authority',
    base_url: 'https://www.cookcountyil.gov/service/buy-land-bank-property', access_method: 'manual', access_status: 'pending_review', cost_class: 'free',
    coverage: 'Land bank homes and lots offered for sale; some programs limited to owner-occupants', notes: 'Program eligibility and application terms to be reviewed; inventory read manually.' },
  { key: 'us_hud_homestore', name: 'HUD Home Store — HUD-owned single-family homes', kind: 'government',
    jurisdiction_level: 'federal', state: null, county: null, fips: null, agency: 'U.S. Department of Housing and Urban Development',
    base_url: 'https://www.hudhomestore.gov/', access_method: 'manual', access_status: 'pending_review', cost_class: 'free',
    coverage: 'HUD REO nationwide; bids through a registered broker',
    notes: 'Owner-occupants have an exclusive initial bidding period; investors bid only after it. No automated access reviewed.' },
];
const SOURCE_COLUMNS = ['key', 'name', 'kind', 'jurisdiction_level', 'state', 'county', 'fips', 'agency', 'base_url',
  'access_method', 'access_status', 'cost_class', 'coverage', 'terms_url', 'terms_summary'];
const lit = (v) => (v === null || v === undefined ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
const SEED = [
  `INSERT INTO estatenex_sources (${SOURCE_COLUMNS.join(', ')})
   VALUES ${PILOT_SOURCE_SEED.map((s) => `(${SOURCE_COLUMNS.map((c) => lit(c === 'terms_summary' ? s.notes : s[c])).join(', ')})`).join(',\n          ')}
   ON CONFLICT (key) DO NOTHING`,
];

const ROLLBACK_EXTRA_DDL = Object.freeze([
  'DROP FUNCTION IF EXISTS estatenex_contact_access_grants_guard() CASCADE',
  'DROP FUNCTION IF EXISTS estatenex_contact_access_log_append_only() CASCADE',
]);

module.exports = {
  VERSION, CREATED_TABLES, ROLLBACK_ORDER, PRECONDITIONS, ROLLBACK_EXTRA_DDL, SEED, SEED_ACTOR,
  DDL: [...DDL, ...SEED], PILOT_SOURCE_SEED, GRANT_SCOPES, ACCESS_ACTIONS, MAX_GRANT_DAYS,
};
