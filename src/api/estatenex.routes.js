// ── ESTATENEX — API ───────────────────────────────────────────────────────────
//
// EstateNex is the real estate investment operating system: INTERNAL ONLY, never a SaaS product.
// Mounted in server.js after the permissions enforce layer and the product boundary, so every route
// here passes independent checks:
//   1. authMiddleware          a valid session
//   2. productBoundary          'estatenex' held in user_products (route-map.js wildcard)
//   3. requireTier('estatenex') reads: estatenex_team 'r', admin/super 'rw'; WRITES infer write from the
//                               method, so only 'rw' holders (admin, super admin) can import or run
//   4. requireEstateNexGrant   the grant itself, enforced HERE in every boundary mode (see below)
//
// Nothing here contacts a property owner, submits a bid, signs, buys or moves money. The only outbound
// requests are the two Lake County connectors, each refused unless its source has a recorded,
// authorised access review (and the database refuses collection_enabled otherwise).
//
// Every path below MUST begin with /estatenex — route-map.js classifies by that prefix, and a path
// outside it would be unclassified, which the route-sweep test fails on.
'use strict';

const express = require('express');
const { query, withTransaction } = require('../lib/db');
const { authMiddleware, requireTier, requireTierRead } = require('../lib/core');
const { getRoleTier } = require('../lib/roles');
const { overview } = require('../lib/estatenex/plan');
const { effectiveProducts } = require('../lib/products/held');
const ingest = require('../lib/estatenex/ingest');
const imports = require('../lib/estatenex/imports');
const comps = require('../lib/estatenex/comps');
const { politeClient } = require('../lib/estatenex/http');
const lakeSheriff = require('../lib/estatenex/connectors/lake-sheriff');
const discovery = require('../lib/estatenex/discovery');
const handoff = require('../lib/estatenex/handoff');
const lakeParcels = require('../lib/estatenex/connectors/lake-parcels');
const schema = require('../lib/estatenex/schema');
const early = require('../lib/estatenex/early-acquisition');
const { analyzeOffer, OfferInputError } = require('../lib/estatenex/offer');
const compliance = require('../lib/estatenex/compliance');
const acq = require('../lib/estatenex/acquisition-schema');
const pilot = require('../lib/estatenex/pilot');

const { missingCharacteristics } = require('../lib/estatenex/missing-info');
const router = express.Router();

// ── THE GRANT IS CHECKED HERE TOO, WHATEVER PRODUCT_BOUNDARY_MODE SAYS ─────────
// Founder Directive 001 §3: EstateNex is restricted to the founder and explicitly authorised people.
// The global boundary defaults to SHADOW (log, never block); EstateNex does not depend on it.
// super_admin holds every product by role (effectiveProducts), the same rule the boundary applies.
// Fails CLOSED: an error reading the grant is a 403, not a pass.
async function requireEstateNexGrant(req, res, next) {
  try {
    const held = await effectiveProducts(req.user);
    if (held.includes('estatenex')) return next();
    return res.status(403).json({ error: 'EstateNex access has not been granted to this account', reason: 'not_held' });
  } catch (e) {
    console.error('[estatenex] grant check failed:', e.message);
    return res.status(403).json({ error: 'EstateNex access could not be verified', reason: 'grant_check_error' });
  }
}
const gate = [authMiddleware, requireTier('estatenex'), requireEstateNexGrant];

// ── THE ASSOCIATE'S SIX OPERATIONAL WRITES (founder approval, 9 Dec 2026) ──────
// The EstateNex Team role holds EstateNex READ-only, so `gate` refuses every write it makes. Exactly seven
// routes use `opGate` instead (the seventh, 14 Dec 2026: submitting their own assigned task for review): research tasks (create, update), evidence upload, ownership verification,
// comparable review, correspondence drafting, and recording an APPROVED letter as sent. Every other write
// keeps `gate`, so it stays with admin and super admin.
//
// Admin and super admin (tier 'rw') keep full scope. The team role gets 'assigned' scope: it writes only on
// a property where it holds an open research task assigned to it, and updates only its own tasks. The
// boundary is still the server's: authMiddleware, the EstateNex grant (refused without 'estatenex' in
// user_products, whatever PRODUCT_BOUNDARY_MODE says), then this. Revoking the grant or deactivating the
// account closes all six. Approval, founder decisions, contact grants, sources, imports and settings are
// not reachable from here.
const OPERATIONAL_WRITER_ROLES = new Set(['estatenex_team']);
function operationalWriter(req, res, next) {
  const access = getRoleTier(req.user.role, 'estatenex');
  if (access === 'rw') { req.estatenexScope = 'full'; return next(); }
  if (access === 'r' && OPERATIONAL_WRITER_ROLES.has(req.user.role)) { req.estatenexScope = 'assigned'; return next(); }
  return res.status(403).json({ error: `Role "${req.user.role}" lacks write access to estatenex` });
}
const opGate = [authMiddleware, requireTierRead('estatenex'), requireEstateNexGrant, operationalWriter];
// Full scope, or an open task on this property assigned to the caller.
async function assignedOnProperty(q, req, propertyId) {
  if (req.estatenexScope === 'full') return true;
  return (await q(`SELECT 1 FROM estatenex_research_tasks WHERE property_id = $1 AND assigned_to = $2 AND status NOT IN ('done','cancelled') LIMIT 1`,
    [propertyId, String(req.user.id)])).rows.length > 0;
}
const NOT_ASSIGNED = Object.assign(new Error('refused: this property has no open research task assigned to you'), { status: 403 });
// Reads that stay with admin and super admin: the founder's decisions and the scoring policy.
function fullScopeRead(req, res, next) {
  return getRoleTier(req.user.role, 'estatenex') === 'rw' ? next() : res.status(403).json({ error: 'restricted to EstateNex administrators' });
}
const fail = (res, e, what) => { console.error(`[estatenex] ${what}:`, e.message); res.status(500).json({ error: `could not ${what}` }); };
// Every write runs in one transaction carrying the actor, which the audit triggers record.
const asActor = (req, fn) => withTransaction(async (c) => {
  await c.query(`SELECT set_config('estatenex.actor', $1, true)`, [String(req.user.id)]);
  return fn((sql, p) => c.query(sql, p));
});

// The operating plan plus WHO WORKS ON ESTATENEX: names and roles only, no emails.
router.get('/estatenex/overview', ...gate, async (req, res) => {
  try {
    const team = (await query(
      `SELECT u.name, u.role, p.granted_at
         FROM user_products p JOIN users u ON u.id = p.user_id
        WHERE p.product = 'estatenex' AND COALESCE(u.is_active, 1) = 1
        ORDER BY u.name`)).rows;
    res.json({ ...overview(), team });
  } catch (e) { fail(res, e, 'build the EstateNex overview'); }
});

// Measured operating counts. Every number is a count of stored records — nothing projected.
router.get('/estatenex/stats', ...gate, async (req, res) => {
  try {
    const n = async (sql) => (await query(sql)).rows[0].n;
    res.json({
      basis: 'counts of collected and imported records — no projections',
      source_records: await n(`SELECT COUNT(*)::int n FROM estatenex_source_records WHERE record_kind NOT IN ('external_report','parcel')`),
      properties: await n(`SELECT COUNT(*)::int n FROM estatenex_properties WHERE identity_status IN ('provisional','verified')`),
      verified_parcels: await n(`SELECT COUNT(*)::int n FROM estatenex_properties WHERE identity_status='verified'`),
      match_outcomes: Object.fromEntries((await query(`SELECT outcome, COUNT(*)::int n FROM (
          SELECT DISTINCT ON (property_id) outcome FROM estatenex_parcel_matches ORDER BY property_id, matched_at DESC, id DESC) m GROUP BY 1`)).rows.map((r) => [r.outcome, r.n])),
      never_matched: await n(`SELECT COUNT(*)::int n FROM estatenex_properties p WHERE identity_status='provisional'
          AND NOT EXISTS (SELECT 1 FROM estatenex_parcel_matches m WHERE m.property_id=p.id)`),
      with_opening_bid: await n(`SELECT COUNT(DISTINCT property_id)::int n FROM estatenex_auctions WHERE opening_bid IS NOT NULL`),
      upcoming_auctions: await n(`SELECT COUNT(*)::int n FROM estatenex_auctions a JOIN estatenex_source_records r ON r.id=a.source_record_id
          WHERE a.auction_status IN ('scheduled','postponed') AND a.scheduled_for >= NOW() AND r.removed_at_source_at IS NULL`),
      changed_or_cancelled: await n(`SELECT COUNT(DISTINCT property_id)::int n FROM estatenex_property_events
          WHERE event_type IN ('auction_postponed','auction_cancelled','auction_sold','price_changed','removed_at_source','status_changed','judgment_amount_changed')`),
      missing_ownership: await n(`SELECT COUNT(*)::int n FROM estatenex_properties p WHERE identity_status IN ('provisional','verified')
          AND NOT EXISTS (SELECT 1 FROM estatenex_ownership_records o WHERE o.property_id=p.id)`),
      collection_errors: await n(`SELECT COALESCE(SUM(error_count),0)::int n FROM estatenex_collection_runs`),
      duplicate_properties_prevented: await n(`SELECT COALESCE(SUM(c - 1),0)::int n FROM (SELECT property_id, COUNT(*) c FROM estatenex_source_records
          WHERE property_id IS NOT NULL AND record_kind NOT IN ('parcel','external_report') GROUP BY 1) x`),
      external_claims_unverified: await n(`SELECT COUNT(*)::int n FROM estatenex_source_records WHERE record_kind='external_report'`),
    });
  } catch (e) { fail(res, e, 'compute EstateNex stats'); }
});

// ── inventory search: only filters the data can support ─────────────────────
const INVENTORY_SQL = `
  SELECT p.id, p.state, p.county, p.municipality, p.zip, p.normalized_address, p.parcel_id_display, p.identity_status,
         p.latitude, p.longitude,
         a.id AS auction_id, a.sale_authority, a.auction_status, a.scheduled_for, a.opening_bid, a.opening_bid_observed_at, a.judgment_amount, a.plaintiff,
         l.id AS listing_id, l.listing_type, l.listing_status, l.asking_price,
         m.outcome AS match_outcome,
         src.keys AS source_keys, src.last_seen, COALESCE(src.removed, FALSE) AS removed, src.urls,
         (SELECT COUNT(*)::int FROM estatenex_research_tasks t WHERE t.property_id=p.id AND t.status IN ('open','in_progress','blocked')) AS open_tasks,
         fx.beds, fx.full_baths, fx.half_baths, fx.living_sqft, fx.year_built, fx.property_class, src.first_seen,
         (SELECT v.amount FROM estatenex_valuations v WHERE v.property_id=p.id ORDER BY v.as_of DESC LIMIT 1) AS est_value,
         -- Three separate statuses for the card (never merged): foreclosure stage, market status, qualification.
         fc.case_number AS fc_case_number, fc.filed_on AS fc_filed_on, fc.lis_pendens_recorded_on AS fc_lis_pendens_on, fc.status AS fc_status,
         (SELECT MAX(ds.signal_date) FROM estatenex_distress_signals ds WHERE ds.property_id=p.id AND ds.signal='lis_pendens') AS lis_pendens_signal_on,
         op.recommendation AS opp_recommendation, op.score AS opp_score, op.status AS opp_status, dl.stage AS deal_stage
    FROM estatenex_properties p
    LEFT JOIN LATERAL (SELECT x.case_number, x.filed_on, x.lis_pendens_recorded_on, x.status FROM estatenex_foreclosure_cases x
                        WHERE x.property_id=p.id ORDER BY x.filed_on DESC NULLS LAST, x.id DESC LIMIT 1) fc ON TRUE
    LEFT JOIN LATERAL (SELECT x.recommendation, x.score, x.status FROM estatenex_opportunities x
                        WHERE x.property_id=p.id ORDER BY x.updated_at DESC, x.id DESC LIMIT 1) op ON TRUE
    LEFT JOIN LATERAL (SELECT x.stage FROM estatenex_deals x WHERE x.property_id=p.id ORDER BY x.stage_changed_at DESC, x.id DESC LIMIT 1) dl ON TRUE
    LEFT JOIN LATERAL (SELECT * FROM estatenex_auctions x WHERE x.property_id=p.id ORDER BY x.scheduled_for DESC NULLS LAST, x.id DESC LIMIT 1) a ON TRUE
    LEFT JOIN LATERAL (SELECT * FROM estatenex_listings x WHERE x.property_id=p.id ORDER BY x.updated_at DESC LIMIT 1) l ON TRUE
    LEFT JOIN LATERAL (SELECT outcome FROM estatenex_parcel_matches x WHERE x.property_id=p.id ORDER BY matched_at DESC, id DESC LIMIT 1) m ON TRUE
    LEFT JOIN LATERAL (SELECT MAX(f.value_numeric) FILTER (WHERE f.field='bedrooms') beds,
                              MAX(f.value_numeric) FILTER (WHERE f.field='full_baths') full_baths,
                              MAX(f.value_numeric) FILTER (WHERE f.field='half_baths') half_baths,
                              MAX(f.value_numeric) FILTER (WHERE f.field='living_sqft') living_sqft,
                              MAX(f.value_numeric) FILTER (WHERE f.field='year_built') year_built,
                              MAX(COALESCE(f.value_text, f.value_numeric::text)) FILTER (WHERE f.field='property_class') property_class
                         FROM estatenex_property_current_facts f WHERE f.property_id=p.id) fx ON TRUE
    LEFT JOIN LATERAL (SELECT array_agg(DISTINCT s.key) keys, MAX(r.last_seen_at) last_seen, MIN(r.first_seen_at) first_seen,
                              bool_and(r.removed_at_source_at IS NOT NULL) removed,
                              array_agg(DISTINCT r.source_url) FILTER (WHERE r.source_url IS NOT NULL) urls
                         FROM estatenex_source_records r JOIN estatenex_sources s ON s.id=r.source_id
                        WHERE r.property_id=p.id AND r.record_kind NOT IN ('parcel','external_report')) src ON TRUE
   WHERE p.identity_status IN ('provisional','verified')`;

// Home type from the county property class. Cook County Assessor classes; a county whose class codes are not
// mapped here simply does not match a home-type filter (it is never guessed).
const HOME_TYPES = {
  house: ['202', '203', '204', '205', '206', '207', '208', '209', '210', '234', '278'],
  multi_unit: ['211', '212'],
  townhouse: ['295'],
  condo: ['299'],
};

function inventoryFilters(qs) {
  const where = []; const params = [];
  const p = (v) => { params.push(v); return `$${params.length}`; };
  if (qs.state) where.push(`state = ${p(String(qs.state).toUpperCase())}`);
  if (qs.county) where.push(`county = ${p(String(qs.county))}`);
  if (qs.municipality) where.push(`municipality = ${p(String(qs.municipality).toUpperCase())}`);
  if (qs.zip) where.push(`zip = ${p(String(qs.zip))}`);
  if (qs.identity) where.push(`identity_status = ${p(String(qs.identity))}`);
  if (qs.match) where.push(`match_outcome = ${p(String(qs.match))}`);
  if (qs.acquisition === 'auction') where.push('auction_id IS NOT NULL');
  if (qs.acquisition === 'listing') where.push('listing_id IS NOT NULL');
  // Early stage: a foreclosure filing or lis pendens is known and no sheriff sale is listed yet.
  if (qs.acquisition === 'early') where.push('auction_id IS NULL AND (fc_case_number IS NOT NULL OR fc_filed_on IS NOT NULL OR fc_lis_pendens_on IS NOT NULL OR lis_pendens_signal_on IS NOT NULL)');
  if (qs.auction_status) where.push(`auction_status = ${p(String(qs.auction_status))}`);
  if (qs.price_type === 'opening_bid') where.push('opening_bid IS NOT NULL');
  if (qs.price_type === 'asking_price') where.push('asking_price IS NOT NULL');
  if (qs.price_type === 'none') where.push('opening_bid IS NULL AND asking_price IS NULL');
  const numf = (k, sql) => { if (qs[k] !== undefined && qs[k] !== '' && Number.isFinite(Number(qs[k]))) where.push(sql.replace('?', p(Number(qs[k])))); };
  numf('min_opening_bid', 'opening_bid >= ?'); numf('max_opening_bid', 'opening_bid <= ?');
  numf('min_asking', 'asking_price >= ?'); numf('max_asking', 'asking_price <= ?');
  const date = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
  if (date(qs.auction_from)) where.push(`scheduled_for >= ${p(qs.auction_from)}::date`);
  if (date(qs.auction_to)) where.push(`scheduled_for < (${p(qs.auction_to)}::date + INTERVAL '1 day')`);
  if (qs.source) where.push(`${p(String(qs.source))} = ANY(source_keys)`);
  if (qs.listed === 'current') where.push('NOT removed');
  if (qs.listed === 'removed') where.push('removed');
  // Search-page filters (the simple, Redfin-style flow): price, beds, baths, home type.
  numf('max_price', 'COALESCE(asking_price, opening_bid) <= ?');
  numf('min_beds', 'beds >= ?');
  numf('min_baths', '(COALESCE(full_baths,0) + 0.5 * COALESCE(half_baths,0)) >= ?');
  if (HOME_TYPES[qs.home_type]) where.push(`property_class = ANY(${p(HOME_TYPES[qs.home_type])})`);
  if (qs.q) {
    const raw = String(qs.q).trim().slice(0, 100);
    const t = p(raw);
    // "Lake County", "lake county, il" or just "Cook" match the county as well as the address.
    const county = p(raw.replace(/,?\s*(il|illinois)$/i, '').replace(/\s+county$/i, '').trim());
    where.push(`(normalized_address ILIKE '%' || ${t} || '%' OR parcel_id_display ILIKE '%' || ${t} || '%' OR municipality ILIKE ${t} || '%' OR zip = ${t} OR county ILIKE ${county})`);
  }
  return { where, params };
}

router.get('/estatenex/properties', ...gate, async (req, res) => {
  try {
    const { where, params } = inventoryFilters(req.query);
    // 'auction': upcoming sales first (soonest first), then undated, then past sales (most recent first).
    const sort = { auction: 'CASE WHEN scheduled_for >= NOW() THEN 0 WHEN scheduled_for IS NULL THEN 1 ELSE 2 END, CASE WHEN scheduled_for >= NOW() THEN scheduled_for END ASC, scheduled_for DESC', opening_bid: 'opening_bid ASC NULLS LAST', recent: 'last_seen DESC NULLS LAST',
      address: 'normalized_address ASC', newest: 'first_seen DESC NULLS LAST', price: 'COALESCE(asking_price, opening_bid) ASC NULLS LAST' }[req.query.sort] || 'scheduled_for ASC NULLS LAST';
    const pageSize = Math.min(200, Math.max(10, Number(req.query.page_size) || 50));
    const page = Math.max(1, Number(req.query.page) || 1);
    const filtered = `SELECT * FROM (${INVENTORY_SQL}) i${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`;
    const total = (await query(`SELECT COUNT(*)::int n FROM (${filtered}) c`, params)).rows[0].n;
    const rows = (await query(`${filtered} ORDER BY ${sort}, id LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, params)).rows;
    res.json({ total, page, page_size: pageSize, items: rows });
  } catch (e) { fail(res, e, 'search the property inventory'); }
});

// Facets that exist in the data, and the requested filters the data cannot yet support.
router.get('/estatenex/filters', ...gate, async (req, res) => {
  try {
    const col = async (sql) => (await query(sql)).rows;
    const live = `identity_status IN ('provisional','verified')`;
    res.json({
      states: await col(`SELECT state v, COUNT(*)::int n FROM estatenex_properties WHERE ${live} GROUP BY 1 ORDER BY 1`),
      counties: await col(`SELECT county v, COUNT(*)::int n FROM estatenex_properties WHERE ${live} GROUP BY 1 ORDER BY 1`),
      municipalities: await col(`SELECT municipality v, COUNT(*)::int n FROM estatenex_properties WHERE municipality IS NOT NULL AND ${live} GROUP BY 1 ORDER BY 1`),
      zips: await col(`SELECT zip v, COUNT(*)::int n FROM estatenex_properties WHERE zip IS NOT NULL AND ${live} GROUP BY 1 ORDER BY 1`),
      identity: await col(`SELECT identity_status v, COUNT(*)::int n FROM estatenex_properties WHERE ${live} GROUP BY 1 ORDER BY 1`),
      auction_statuses: await col(`SELECT auction_status v, COUNT(*)::int n FROM estatenex_auctions GROUP BY 1 ORDER BY 1`),
      sources: await col(`SELECT s.key v, s.name, COUNT(DISTINCT r.property_id)::int n FROM estatenex_source_records r JOIN estatenex_sources s ON s.id=r.source_id
                           WHERE r.property_id IS NOT NULL AND r.record_kind NOT IN ('parcel','external_report') GROUP BY 1,2 ORDER BY 1`),
      with_opening_bid: (await query(`SELECT COUNT(*)::int n FROM estatenex_auctions WHERE opening_bid IS NOT NULL`)).rows[0].n,
      listings: (await query(`SELECT COUNT(*)::int n FROM estatenex_listings`)).rows[0].n,
      unavailable: [
        { filter: 'property classification', reason: 'no integrated source provides building class or use yet (the Lake parcel layer has none; Cook Assessor is next)' },
        { filter: 'bank-owned / REO', reason: 'no REO source is integrated' },
        { filter: 'government-owned / land bank', reason: 'Cook County Land Bank not yet reviewed' },
        { filter: 'probate', reason: 'no probate source is integrated' },
        { filter: 'tax delinquency', reason: 'no treasurer source is integrated' },
        { filter: 'investment strategy', reason: 'needs underwriting, which is not built yet' },
      ],
    });
  } catch (e) { fail(res, e, 'list filters'); }
});

// ── one property: everything known, where it came from, and everything missing ──
router.get('/estatenex/properties/:id', ...gate, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'bad id' });
    const p = (await query(`SELECT p.*, s.key identity_source_key, s.name identity_source_name FROM estatenex_properties p
                            LEFT JOIN estatenex_sources s ON s.id=p.identity_source_id WHERE p.id=$1`, [id])).rows[0];
    if (!p) return res.status(404).json({ error: 'not found' });
    const rows = async (sql) => (await query(sql, [id])).rows;
    const records = await rows(`SELECT r.id, r.external_id, r.record_kind, r.source_url, r.first_seen_at, r.last_seen_at, r.last_changed_at,
                                       r.removed_at_source_at, r.status_at_source, r.current_payload, s.key source_key, s.name source_name, s.agency,
                                       s.official_contact, s.access_status, s.base_url,
                                       (SELECT COUNT(*)::int FROM estatenex_source_record_snapshots x WHERE x.source_record_id=r.id) snapshots
                                  FROM estatenex_source_records r JOIN estatenex_sources s ON s.id=r.source_id WHERE r.property_id=$1 ORDER BY r.first_seen_at`);
    const auctions = await rows(`SELECT a.*, s.key source_key, s.agency, s.official_contact FROM estatenex_auctions a JOIN estatenex_sources s ON s.id=a.source_id WHERE a.property_id=$1 ORDER BY a.scheduled_for DESC NULLS LAST`);
    const listings = await rows(`SELECT l.*, s.key source_key FROM estatenex_listings l JOIN estatenex_sources s ON s.id=l.source_id WHERE l.property_id=$1`);
    const facts = await rows(`SELECT f.id, f.fact_class, f.field, f.value_text, f.value_numeric, f.value_date, f.currency, f.as_of, f.observed_at,
                                     f.verification_status, f.note, s.key source_key, s.name source_name
                                FROM estatenex_property_current_facts f JOIN estatenex_sources s ON s.id=f.source_id WHERE f.property_id=$1 ORDER BY f.field, f.observed_at DESC`);
    const byField = {};
    for (const f of facts) (byField[f.field] = byField[f.field] || new Set()).add(String(f.value_text ?? f.value_numeric ?? f.value_date));
    const ownership = await rows(`SELECT o.owner_name, o.owner_type, o.role, o.mailing_address, o.verification_status, o.observed_at, s.key source_key, s.name source_name
                                    FROM estatenex_ownership_records o JOIN estatenex_sources s ON s.id=o.source_id WHERE o.property_id=$1`);
    const liens = await rows(`SELECT l.*, s.key source_key FROM estatenex_liens l JOIN estatenex_sources s ON s.id=l.source_id WHERE l.property_id=$1`);
    const events = await rows(`SELECT e.event_type, e.occurred_at, e.observed_at, e.detail, s.key source_key FROM estatenex_property_events e
                                 LEFT JOIN estatenex_sources s ON s.id=e.source_id WHERE e.property_id=$1 ORDER BY e.observed_at DESC, e.id DESC LIMIT 200`);
    const matches = await rows(`SELECT m.method, m.outcome, m.queried_value, m.candidate_pins, m.dataset_published_at, m.matched_at, m.detail, s.key source_key
                                  FROM estatenex_parcel_matches m JOIN estatenex_sources s ON s.id=m.source_id WHERE m.property_id=$1 ORDER BY m.matched_at DESC, m.id DESC`);
    const tasks = await rows(`SELECT t.id, t.task_type, t.deal_id, t.title, t.status, t.due_on, t.created_at, t.completed_at, t.outcome_note, u.name assigned_name
                                FROM estatenex_research_tasks t LEFT JOIN users u ON u.id=t.assigned_to WHERE t.property_id=$1 ORDER BY t.created_at DESC`);
    const comps = await rows(`SELECT * FROM estatenex_comparable_sales WHERE subject_property_id=$1`);
    const valuations = await rows(`SELECT valuation_type, amount, as_of, method, confidence, verified, prepared_by FROM estatenex_valuations WHERE property_id=$1 ORDER BY as_of DESC`);
    // Every recorded sale price the sources gave, newest first. The current-facts view keeps one value per
    // field and source, so a parcel's second recorded sale is only in the fact history.
    const salesHistory = await rows(`SELECT f.value_numeric AS price, f.as_of AS sale_date, f.note, f.observed_at, s.name source_name
                                       FROM estatenex_property_facts f JOIN estatenex_sources s ON s.id=f.source_id
                                      WHERE f.property_id=$1 AND f.field='transaction_price' AND f.verification_status <> 'superseded'
                                      ORDER BY f.as_of DESC NULLS LAST, f.id DESC`);
    const missing = [];
    if (p.identity_status !== 'verified') missing.push({ item: 'verified parcel identity', why: matches.length ? `latest parcel match: ${matches[0].outcome}` : 'not yet matched against the county parcel registry' });
    if (!auctions.some((a) => a.opening_bid != null) && !listings.some((l) => l.asking_price != null)) missing.push({ item: 'opening bid or asking price', why: 'not published by any collected source yet' });
    if (!ownership.length) missing.push({ item: 'ownership', why: 'no ownership record collected' });
    else if (!ownership.some((o) => o.role === 'recorded_owner')) missing.push({ item: 'recorded owner (deed)', why: 'only the taxpayer of record is known — that is not proof of ownership' });
    if (!liens.length) missing.push({ item: 'recorded liens', why: 'no recorder source is integrated' });
    missing.push(...missingCharacteristics(facts));
    if (!comps.length) missing.push({ item: 'comparable sales', why: 'none selected' });
    if (!valuations.length) missing.push({ item: 'valuation', why: 'none prepared — an assessed value, an opening bid or an automated estimate is not a valuation' });
    res.json({
      property: p, records, auctions, listings, facts,
      conflicts: Object.entries(byField).filter(([, v]) => v.size > 1).map(([field, v]) => ({ field, values: [...v] })),
      ownership, liens, events, parcel_matches: matches, research_tasks: tasks, comparable_sales: comps, valuations, sales_history: salesHistory,
      acquisition_authority: auctions.map((a) => ({ type: a.sale_authority, agency: a.agency, contact: a.official_contact,
        note: 'Sold at public auction by the sheriff under a court judgment; confirm sale terms and title independently before any action.' })),
      missing,
    });
  } catch (e) { fail(res, e, 'load the property'); }
});

// ── source registry, collection history, imports ─────────────────────────
router.get('/estatenex/sources', ...gate, async (req, res) => {
  try {
    const sources = (await query(`SELECT s.*, (SELECT row_to_json(r) FROM (SELECT id, status, started_at, finished_at, records_seen, records_new,
                                     records_changed, records_removed, error_count, error_summary, trigger FROM estatenex_collection_runs
                                     WHERE source_id=s.id ORDER BY started_at DESC LIMIT 1) r) last_run,
                                    (SELECT COUNT(*)::int FROM estatenex_source_records r WHERE r.source_id=s.id) records
                                    FROM estatenex_sources s ORDER BY s.state NULLS LAST, s.county NULLS LAST, s.key`)).rows;
    const reviews = (await query(`SELECT a.source_id, a.decision, a.basis, a.evidence_url, a.reviewed_at, u.name reviewer
                                    FROM estatenex_source_access_reviews a LEFT JOIN users u ON u.id=a.reviewed_by ORDER BY a.reviewed_at DESC`)).rows;
    res.json({ sources: sources.map((s) => ({ ...s, access_reviews: reviews.filter((r) => String(r.source_id) === String(s.id)) })) });
  } catch (e) { fail(res, e, 'list sources'); }
});

router.get('/estatenex/runs', ...gate, async (req, res) => {
  try {
    const params = []; let where = '';
    if (req.query.source) { params.push(String(req.query.source)); where = 'WHERE s.key = $1'; }
    res.json({ runs: (await query(`SELECT r.*, s.key source_key, s.name source_name, u.name started_by_name FROM estatenex_collection_runs r
                                     JOIN estatenex_sources s ON s.id=r.source_id LEFT JOIN users u ON u.id=r.started_by
                                     ${where} ORDER BY r.started_at DESC LIMIT 200`, params)).rows });
  } catch (e) { fail(res, e, 'list collection runs'); }
});

// Discovery vs enrichment, per source: how it runs, why it does not, last live observation, stale age. Read-only.
router.get('/estatenex/discovery-status', ...gate, async (req, res) => {
  try { res.json(await discovery.sourceStatus((sql, p) => query(sql, p), { today: chicagoToday() })); }
  catch (e) { fail(res, e, 'discovery status'); }
});

router.get('/estatenex/imports', ...gate, async (req, res) => {
  try {
    res.json({ imports: (await query(`SELECT e.id, e.original_filename, e.report_date, e.imported_at, e.status, e.row_count, e.rejection_reason,
                                        s.key source_key, s.name source_name, u.name imported_by_name, length(e.raw_content) bytes
                                        FROM estatenex_external_reports e JOIN estatenex_sources s ON s.id=e.source_id
                                        LEFT JOIN users u ON u.id=e.imported_by ORDER BY e.imported_at DESC LIMIT 100`)).rows });
  } catch (e) { fail(res, e, 'list imports'); }
});

router.get('/estatenex/imports/:id', ...gate, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'bad id' });
    const rep = (await query(`SELECT e.*, s.key source_key FROM estatenex_external_reports e JOIN estatenex_sources s ON s.id=e.source_id WHERE e.id=$1`, [id])).rows[0];
    if (!rep) return res.status(404).json({ error: 'not found' });
    const records = (await query(`SELECT id, external_id, record_kind, source_url, property_id, current_payload FROM estatenex_source_records WHERE external_report_id=$1 ORDER BY id`, [id])).rows;
    res.json({ report: rep, records });
  } catch (e) { fail(res, e, 'load the import'); }
});

// ── writes (admin / super admin only, via the 'rw' tier) ────────────────
router.post('/estatenex/imports/auctions', ...gate, async (req, res) => {
  try {
    const { source_key: sourceKey, csv, filename } = req.body || {};
    if (!sourceKey || !csv) return res.status(400).json({ error: 'source_key and csv are required' });
    if (String(csv).length > 2000000) return res.status(413).json({ error: 'file too large (2 MB limit)' });
    // Reconcile the observation, then open one actionable task per newly CREDIBLE property (deduplicated).
    res.json(await asActor(req, async (q) => {
      const r = await imports.importAuctionCsv(q, { sourceKey, csvText: String(csv), filename, importedBy: String(req.user.id) });
      if (!r.duplicate && r.run_id) {
        r.tasks = await discovery.openObservationTasks(q, { runId: r.run_id, today: chicagoToday(), by: String(req.user.id), assignTo: String(req.user.id) });
        // Hand each new task to the PlayNexa One approval queue as a draft-only inquiry (nothing is sent).
        r.handoff = await handoff.queueInquiryHandoffs(q, { today: chicagoToday(), tasks: r.tasks.created.map((t) => ({ ...t, assigned_to: String(req.user.id) })) });
      }
      return r;
    }));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.post('/estatenex/imports/case-events', ...gate, async (req, res) => {
  try {
    const { source_key: sourceKey, csv, filename } = req.body || {};
    if (!sourceKey || !csv) return res.status(400).json({ error: 'source_key and csv are required' });
    if (String(csv).length > 2000000) return res.status(413).json({ error: 'file too large (2 MB limit)' });
    res.json(await asActor(req, (q) => imports.importCaseEventsCsv(q, { sourceKey, csvText: String(csv), filename, importedBy: String(req.user.id) })));
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.post('/estatenex/imports/lis-pendens', ...gate, async (req, res) => {
  try {
    const { source_key: sourceKey, csv, filename } = req.body || {};
    if (!sourceKey || !csv) return res.status(400).json({ error: 'source_key and csv are required' });
    if (String(csv).length > 2000000) return res.status(413).json({ error: 'file too large (2 MB limit)' });
    res.json(await asActor(req, (q) => imports.importLisPendensCsv(q, { sourceKey, csvText: String(csv), filename, importedBy: String(req.user.id) })));
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// Listed bank/agency/broker inventory a person recorded from listing pages (agency sites forbid scraping).
router.post('/estatenex/imports/parcel-facts', ...gate, async (req, res) => {
  try {
    const { source_key: sourceKey, csv, filename } = req.body || {};
    if (!sourceKey || !csv) return res.status(400).json({ error: 'source_key and csv are required' });
    if (String(csv).length > 2000000) return res.status(413).json({ error: 'file too large (2 MB limit)' });
    res.json(await asActor(req, (q) => imports.importParcelFactsCsv(q, { sourceKey, csvText: String(csv), filename, importedBy: String(req.user.id) })));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.post('/estatenex/imports/listings', ...gate, async (req, res) => {
  try {
    const { source_key: sourceKey, csv, filename } = req.body || {};
    if (!sourceKey || !csv) return res.status(400).json({ error: 'source_key and csv are required' });
    if (String(csv).length > 2000000) return res.status(413).json({ error: 'file too large (2 MB limit)' });
    res.json(await asActor(req, async (q) => {
      const r = await imports.importListingCsv(q, { sourceKey, csvText: String(csv), filename, importedBy: String(req.user.id) });
      if (!r.duplicate && r.run_id) {
        r.tasks = await discovery.openObservationTasks(q, { runId: r.run_id, today: chicagoToday(), by: String(req.user.id), assignTo: String(req.user.id) });
        // Hand each new task to the PlayNexa One approval queue as a draft-only inquiry (nothing is sent).
        r.handoff = await handoff.queueInquiryHandoffs(q, { today: chicagoToday(), tasks: r.tasks.created.map((t) => ({ ...t, assigned_to: String(req.user.id) })) });
      }
      return r;
    }));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.post('/estatenex/properties/:id/comparable-sales', ...gate, async (req, res) => {
  try {
    const { source_key: sourceKey, comps: rows } = req.body || {};
    if (!sourceKey) return res.status(400).json({ error: 'source_key is required' });
    const out = await asActor(req, (q) => comps.addManualComps(q, { propertyId: Number(req.params.id), sourceKey, comps: rows, selectedBy: String(req.user.id) }));
    res.status(out.errors.length ? 422 : 200).json(out);
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

router.post('/estatenex/imports/report', ...gate, async (req, res) => {
  try {
    const { text, filename, report_date: reportDate } = req.body || {};
    if (String(text || '').length > 2000000) return res.status(413).json({ error: 'report too large (2 MB limit)' });
    res.json(await asActor(req, (q) => imports.importExternalReport(q, { text, filename, reportDate, importedBy: String(req.user.id) })));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// A recorded access review is the ONLY way a source's access status changes.
router.post('/estatenex/sources/:key/access-review', ...gate, async (req, res) => {
  try {
    const { decision, basis, evidence_url: evidenceUrl, permitted_usage: permittedUsage } = req.body || {};
    if (!schema.ACCESS_STATUSES.includes(decision)) return res.status(400).json({ error: `decision must be one of ${schema.ACCESS_STATUSES.join(', ')}` });
    if (!basis || String(basis).trim().length < 20) return res.status(400).json({ error: 'basis must state the access basis (at least 20 characters)' });
    if (decision === 'authorized' && (!permittedUsage || !evidenceUrl)) return res.status(400).json({ error: 'authorising needs the permitted usage and the evidence URL (the terms)' });
    const out = await asActor(req, async (q) => {
      const s = await ingest.getSource(q, req.params.key);
      await q(`INSERT INTO estatenex_source_access_reviews (source_id, decision, basis, evidence_url, reviewed_by) VALUES ($1,$2,$3,$4,$5)`,
        [s.id, decision, String(basis).trim(), evidenceUrl || null, String(req.user.id)]);
      return (await q(`UPDATE estatenex_sources SET access_status=$2, permitted_usage=COALESCE($3, permitted_usage), terms_url=COALESCE($4, terms_url),
                         terms_reviewed_at=NOW(), collection_enabled = CASE WHEN $2 = 'authorized' THEN collection_enabled ELSE FALSE END, updated_at=NOW()
                       WHERE id=$1 RETURNING key, access_status, permitted_usage, collection_enabled`, [s.id, decision, permittedUsage || null, evidenceUrl || null])).rows[0];
    });
    res.json(out);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.post('/estatenex/sources/:key/collection', ...gate, async (req, res) => {
  try {
    const enabled = req.body && req.body.enabled === true;
    const out = await asActor(req, async (q) => (await q(`UPDATE estatenex_sources SET collection_enabled=$2, updated_at=NOW() WHERE key=$1
                                                           RETURNING key, collection_enabled, access_status`, [req.params.key, enabled])).rows[0]);
    if (!out) return res.status(404).json({ error: 'unknown source' });
    res.json(out);
  } catch (e) {
    // The database refuses enabling an unauthorised, paid, manual-only or unreviewed source.
    res.status(409).json({ error: 'this source cannot be enabled: it needs an authorised access review with permitted usage and a terms review', detail: e.message });
  }
});

// Connector A (Lake County Sheriff). Refused unless authorised and enabled.
router.post('/estatenex/sources/il_lake_sheriff_sales/run', ...gate, async (req, res) => {
  let run = null;
  try {
    const source = await ingest.getSource(query, 'il_lake_sheriff_sales');
    if (!source.collection_enabled) return res.status(409).json({ error: 'collection is not enabled for this source (no authorised access review)' });
    const client = politeClient({ accessMethod: source.access_method, minIntervalMs: source.rate_limit_ms, maxRequests: source.max_requests_per_run });
    ({ run } = await ingest.startRun(query, source.id, { trigger: 'manual', idempotencyKey: `il_lake_sheriff_sales:${new Date().toISOString().slice(0, 16)}`, startedBy: String(req.user.id) }));
    const stats = await lakeSheriff.collect(query, { source, client, runId: run.id, by: String(req.user.id) });
    res.json(await ingest.finishRun(query, run.id, { ...stats, http_requests: client.requests(), error_summary: stats.errors.join(' | ') || null }));
  } catch (e) {
    if (run) await ingest.finishRun(query, run.id, { status: 'failed', error_count: 1, error_summary: e.message }).catch(() => {});
    res.status(e.name === 'AccessRefused' ? 409 : 500).json({ error: e.message });
  }
});

// Connector B: match provisional Lake County properties against the county parcel registry.
router.post('/estatenex/parcel-matches', ...gate, async (req, res) => {
  let run = null;
  try {
    const source = await ingest.getSource(query, 'il_lake_parcels');
    if (!source.collection_enabled) return res.status(409).json({ error: 'the Lake County parcel source is not enabled (no authorised access review)' });
    const body = req.body || {};
    const limit = Math.min(source.max_requests_per_run - 2, Math.max(1, Number(body.limit) || 50));
    const ids = Array.isArray(body.property_ids) ? body.property_ids.map(Number).filter(Number.isInteger) : null;
    const props = (await query(`SELECT * FROM estatenex_properties p WHERE p.state='IL' AND p.county='Lake' AND p.identity_status='provisional'
                                  ${ids ? 'AND p.id = ANY($2)' : `AND NOT EXISTS (SELECT 1 FROM estatenex_parcel_matches m WHERE m.property_id=p.id AND m.matched_at > NOW() - INTERVAL '1 day')`}
                                ORDER BY p.id LIMIT $1`, ids ? [limit, ids] : [limit])).rows;
    const client = politeClient({ accessMethod: source.access_method, minIntervalMs: source.rate_limit_ms, maxRequests: source.max_requests_per_run });
    ({ run } = await ingest.startRun(query, source.id, { trigger: 'manual', idempotencyKey: `il_lake_parcels:${Date.now()}`, startedBy: String(req.user.id) }));
    const outcomes = {}; let errors = 0; const errs = [];
    const publishedAt = await lakeParcels.layerPublishedAt(client);
    for (const p of props) {
      try {
        const r = await asActor(req, (q) => lakeParcels.matchProperty(q, { client, source, property: p, runId: run.id, by: String(req.user.id), publishedAt }));
        outcomes[r.outcome] = (outcomes[r.outcome] || 0) + 1;
      } catch (e) {
        errors++; errs.push(`property ${p.id}: ${e.message}`);
        if (e.name === 'AccessRefused' || e.name === 'LimitReached') break;
      }
    }
    const fin = await ingest.finishRun(query, run.id, { records_seen: props.length, http_requests: client.requests(), error_count: errors,
      error_summary: [...errs.slice(0, 10), ...client.notes()].join(' | ') || null, missing_fields: { not_in_source: lakeParcels.NOT_IN_THIS_SOURCE } });
    res.json({ run: fin, outcomes });
  } catch (e) {
    if (run) await ingest.finishRun(query, run.id, { status: 'failed', error_count: 1, error_summary: e.message }).catch(() => {});
    res.status(e.name === 'AccessRefused' ? 409 : 500).json({ error: e.message });
  }
});

router.post('/estatenex/research-tasks', ...opGate, async (req, res) => {
  try {
    const { property_id: propertyId, task_type: taskType, title, due_on: dueOn, assigned_to: assignTo } = req.body || {};
    if (!Number.isInteger(Number(propertyId)) || !taskType || !title) return res.status(400).json({ error: 'property_id, task_type and title are required' });
    if (/^milestone_|^negotiation_seller_response$/.test(String(taskType))) return res.status(400).json({ error: 'deal milestones are created on the deal' });
    // An associate adds follow-up tasks on a property already assigned to them, always to themselves.
    // Only full scope assigns a property to someone, and only to an active account holding EstateNex.
    if (req.estatenexScope !== 'full' && assignTo !== undefined && String(assignTo) !== String(req.user.id)) {
      return res.status(403).json({ error: 'refused: only an EstateNex administrator assigns tasks to someone else' });
    }
    const assignee = req.estatenexScope === 'full' && assignTo !== undefined ? String(assignTo) : String(req.user.id);
    const t = await asActor(req, async (q) => {
      if (!(await assignedOnProperty(q, req, Number(propertyId)))) throw NOT_ASSIGNED;
      if (assignee !== String(req.user.id)) {
        const ok = (await q(`SELECT 1 FROM users u WHERE u.id = $1 AND COALESCE(u.is_active, 1) = 1
            AND (u.role = 'super_admin' OR EXISTS (SELECT 1 FROM user_products p WHERE p.user_id = u.id AND p.product = 'estatenex'))`, [assignee])).rows.length;
        if (!ok) throw Object.assign(new Error('the assignee is not an active account holding EstateNex'), { status: 400 });
      }
      return (await q(`INSERT INTO estatenex_research_tasks (property_id, task_type, title, due_on, created_by, assigned_to)
                       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`, [Number(propertyId), String(taskType), String(title).slice(0, 300), dueOn || null, String(req.user.id), assignee])).rows[0];
    });
    res.json(t);
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

router.put('/estatenex/research-tasks/:id', ...opGate, async (req, res) => {
  try {
    const { status, outcome_note: note, assigned_to: assignTo } = req.body || {};
    if (!schema.TASK_STATUSES.includes(status)) return res.status(400).json({ error: `status must be one of ${schema.TASK_STATUSES.join(', ')}` });
    if (assignTo !== undefined && req.estatenexScope !== 'full') return res.status(403).json({ error: 'refused: only an EstateNex administrator reassigns a task' });
    const t = await asActor(req, async (q) => {
      // A deal milestone closes only with its evidence (POST /deals/:id/milestones/:tid/complete); a seller response is a record.
      const kind = (await q(`SELECT task_type FROM estatenex_research_tasks WHERE id=$1`, [Number(req.params.id)])).rows[0];
      if (kind && (kind.task_type.startsWith('milestone_') || kind.task_type === 'negotiation_seller_response')) {
        throw Object.assign(new Error('a deal milestone is completed or waived through the deal, with its evidence'), { status: 409 });
      }
      if (assignTo !== undefined) {
        const ok = (await q(`SELECT 1 FROM users u WHERE u.id = $1 AND COALESCE(u.is_active, 1) = 1
            AND (u.role = 'super_admin' OR EXISTS (SELECT 1 FROM user_products p WHERE p.user_id = u.id AND p.product = 'estatenex'))`, [String(assignTo)])).rows.length;
        if (!ok) throw Object.assign(new Error('the assignee is not an active account holding EstateNex'), { status: 400 });
      }
      // Assigned scope: only a task assigned to the caller. Someone else's task is "not found", not "forbidden".
      return (await q(`UPDATE estatenex_research_tasks SET status=$2, outcome_note=COALESCE($3, outcome_note),
                         completed_at = CASE WHEN $2='done' THEN NOW() ELSE NULL END, assigned_to = COALESCE($5, assigned_to)
                       WHERE id=$1 AND ($4::text IS NULL OR assigned_to = $4) RETURNING *`,
      [Number(req.params.id), status, note || null, req.estatenexScope === 'full' ? null : String(req.user.id), assignTo !== undefined ? String(assignTo) : null])).rows[0];
    });
    if (!t) return res.status(404).json({ error: 'not found' });
    res.json(t);
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

// Return a parked task to the active queue — only if its property is a credible live opportunity TODAY.
// Never changes status and never marks done; the audit trigger records the due-date change and note.
router.post('/estatenex/research-tasks/:id/revalidate', ...opGate, async (req, res) => {
  try {
    const r = await asActor(req, (q) => discovery.revalidateTask(q, { taskId: Number(req.params.id), today: chicagoToday(), by: String(req.user.id),
      userId: req.estatenexScope === 'full' ? null : String(req.user.id) }));
    res.status(r.status).json(r.restored ? r : { ...r, error: `not restored: ${r.reasons.join('; ')}` });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

// ══ EARLY ACQUISITION (Founder Directive 004) ═══════════════════════════════
// The clock is read HERE, once per request, in Chicago time; the engines below never read it.
const chicagoToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

// Directive 015 — today's top 1–5 live listed homes to ask a listing broker about. Read-only.
router.get('/estatenex/inquiry-candidates', ...gate, async (req, res) => {
  try {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
    const f = req.query || {}; const one = (v) => (Array.isArray(v) ? v[0] : v);
    res.json(await require('../lib/estatenex/readiness').inquiryCandidates((sql, p) => query(sql, p), { today,
      state: one(f.state) || null, county: one(f.county) || null, city: one(f.city) || null, channel: one(f.channel) || null, source: one(f.source) || null, freshDays: one(f.fresh_days) || undefined }));
  } catch (e) { res.status(/channel must be/.test(e.message) ? 400 : 500).json({ error: 'inquiry candidates failed', detail: e.message }); }
});
router.get('/estatenex/early-acquisition/briefing', ...gate, async (req, res) => {
  try { res.json(await early.briefing((sql, p) => query(sql, p), { today: chicagoToday() })); }
  catch (e) { fail(res, e, 'build the briefing'); }
});

// Timeline, distress evidence, ownership roles (no contact details) and a dry compliance evaluation.
router.get('/estatenex/properties/:id/acquisition', ...gate, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'bad property id' });
    const q = (sql, p) => query(sql, p);
    const row = (await q(`${early.TIMELINE_INPUTS_SQL.replace('ORDER BY p.id', '')} AND p.id = $1`, [id])).rows[0];
    const prop = (await q(`SELECT id, state, county, normalized_address FROM estatenex_properties WHERE id=$1`, [id])).rows[0];
    if (!prop) return res.status(404).json({ error: 'not found' });
    const timeline = row ? early.timelineFor(row, chicagoToday()) : null;
    const signals = (await q(`SELECT s.signal, s.signal_date, s.observed_at, s.verification_status, src.name AS source
        FROM estatenex_distress_signals s JOIN estatenex_sources src ON src.id = s.source_id WHERE s.property_id=$1 ORDER BY s.signal_date NULLS LAST, s.id`, [id])).rows;
    const cases = (await q(`SELECT case_number, county, filed_on, served_on, judgment_on, judgment_amount, abandoned_finding, sale_date, status, verification_status
        FROM estatenex_foreclosure_cases WHERE property_id=$1 ORDER BY id`, [id])).rows;
    const ownership = (await q(`SELECT role, owner_name, instrument_ref, verification_status, verified_at, observed_at, conflict_note
        FROM estatenex_ownership_records WHERE property_id=$1 ORDER BY role, id`, [id])).rows;
    const conflict = (await q(`SELECT distinct_owner_names FROM estatenex_ownership_conflicts WHERE property_id=$1`, [id])).rows[0] || null;
    const analyses = (await q(`SELECT id, status, engine_version, created_at, result->'result'->'maximum_allowable_offer_cents' AS mao_cents
        FROM estatenex_offer_analyses WHERE property_id=$1 ORDER BY id DESC LIMIT 10`, [id])).rows;
    const auction = row && (row.sale_date || row.case_sale_date);
    const evaluation = compliance.evaluate({ jurisdiction: prop.state, units: null,
      distress: { in_foreclosure: !!(auction || cases.length || signals.some((s) => acq.FORECLOSURE_SIGNALS.includes(s.signal))) || null,
        tax_sale_risk: signals.some((s) => s.signal === 'tax_sale') || null, loan_30_days_delinquent: null },
      strategy: String(req.query.strategy || 'fix_and_flip'), structure: 'purchase', channels: ['mail'] });
    res.json({ property: prop, timeline, foreclosure_cases: cases, distress_signals: signals, ownership,
      ownership_conflict: conflict, offer_analyses: analyses, compliance: evaluation,
      notes: ['A taxpayer of record, occupant or borrower is not the legal owner.', 'A distress indicator does not establish willingness to sell.'] });
  } catch (e) { fail(res, e, 'load the acquisition view'); }
});

// ── PILOT & PROPERTY INTELLIGENCE 360 (Founder Directive 005) ──
router.get('/estatenex/pilot/queue', ...gate, async (req, res) => {
  try { res.json(await pilot.researchQueue((sql, p) => query(sql, p), { today: chicagoToday() })); }
  catch (e) { fail(res, e, 'build the research queue'); }
});
router.get('/estatenex/properties/:id/intelligence-360', ...gate, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'bad property id' });
    const r = await pilot.intelligence360((sql, p) => query(sql, p), id, { today: chicagoToday() });
    if (!r) return res.status(404).json({ error: 'not found' });
    res.json(r);
  } catch (e) { fail(res, e, 'build Property Intelligence 360'); }
});
// Research the pilot (or named properties) against the Lake County tax-parcel record. Read-only
// requests to a county API through the polite client; contacts no one; records unverified evidence.
router.post('/estatenex/pilot/research', ...gate, async (req, res) => {
  try {
    const today = chicagoToday();
    const q0 = (sql, p) => query(sql, p);
    const queue = await pilot.researchQueue(q0, { today });
    const want = Array.isArray((req.body || {}).property_ids) && req.body.property_ids.length ? req.body.property_ids.map(Number) : queue.pilot_ids;
    const pins = Object.fromEntries(queue.queue.filter((r) => r.candidate_pin).map((r) => [String(r.property_id), r.candidate_pin]));
    // Directive 007 §4: named properties outside the sale window (or with no sale scheduled) are researched
    // too, from their latest parcel match — still only when that match has exactly one candidate parcel.
    const outside = want.filter((id) => !pins[String(id)]);
    if (outside.length) {
      for (const m of (await q0(`SELECT DISTINCT ON (property_id) property_id, candidate_pins FROM estatenex_parcel_matches
          WHERE property_id = ANY($1) ORDER BY property_id, id DESC`, [outside])).rows) {
        if (Array.isArray(m.candidate_pins) && m.candidate_pins.length === 1) pins[String(m.property_id)] = m.candidate_pins[0];
      }
    }
    const source = await ingest.getSource(q0, 'il_lake_tax_parcel_info');
    if (!source.collection_enabled) return res.status(409).json({ error: 'il_lake_tax_parcel_info is not enabled; record its access review first' });
    const client = politeClient({ accessMethod: source.access_method, minIntervalMs: source.rate_limit_ms, maxRequests: source.max_requests_per_run });
    const results = await asActor(req, async (q) => {
      const { run } = await ingest.startRun(q, source.id, { trigger: 'manual', idempotencyKey: `pilot:${today}:${Date.now()}`, startedBy: String(req.user.id) });
      const out = []; let errors = 0;
      for (const id of want) {
        if (!pins[String(id)]) { out.push({ property_id: id, error: 'no single candidate PIN — needs a person to resolve the parcel first' }); continue; }
        try { out.push(await pilot.researchProperty(q, { client, propertyId: id, pin: pins[String(id)], today, by: `agent:pilot/${req.user.id}`, runId: run.id })); }
        catch (e) { errors++; out.push({ property_id: id, error: e.message }); }
      }
      await ingest.finishRun(q, run.id, { records_seen: out.length, http_requests: client.requests(), error_count: errors,
        error_summary: [...out.filter((o) => o.error).map((o) => `${o.property_id}: ${o.error}`).slice(0, 10), ...client.notes()].join(' | ') || null });
      return { run_id: run.id, http_requests: client.requests(), researched: out };
    });
    res.json(results);
  } catch (e) { fail(res, e, 'run pilot research'); }
});

// ── writes (admin / super admin, via the 'rw' tier) ──
router.post('/estatenex/offer-analyses', ...gate, async (req, res) => {
  try {
    const { property_id: propertyId, deal_id: dealId, inputs } = req.body || {};
    if (!Number.isSafeInteger(propertyId)) return res.status(400).json({ error: 'property_id is required' });
    let result;
    try { result = analyzeOffer(inputs); } catch (e) {
      if (e instanceof OfferInputError || e instanceof TypeError) return res.status(400).json({ error: e.message });
      throw e;
    }
    const saved = await asActor(req, async (q) => (await q(`INSERT INTO estatenex_offer_analyses (property_id, deal_id, engine_version, inputs, result, status, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, created_at`,
      [propertyId, dealId || null, result.engine_version, JSON.stringify(inputs), JSON.stringify(result), result.status, String(req.user.id)])).rows[0]);
    res.json({ id: saved.id, created_at: saved.created_at, ...result });
  } catch (e) { fail(res, e, 'record the offer analysis'); }
});

router.post('/estatenex/early-acquisition/run', ...gate, async (req, res) => {
  try { res.json(await asActor(req, (q) => early.run(q, { today: chicagoToday(), by: `agent:early_acquisition/${req.user.id}` }))); }
  catch (e) { fail(res, e, 'run early acquisition research'); }
});

// A drafting aid: checks wording against the compliance rules. Stores nothing.
router.post('/estatenex/drafts/lint', ...gate, (req, res) => {
  const { text, kind } = req.body || {};
  if (typeof text !== 'string' || !text.trim()) return res.status(400).json({ error: 'text is required' });
  res.json({ ...compliance.lintDraft(text, { kind: kind === 'other' ? 'other' : 'seller_proposal' }), alternatives_notice: compliance.ALTERNATIVES_NOTICE });
});

// Ownership research results: recorded by a person, with the document that supports them.
router.post('/estatenex/properties/:id/ownership', ...gate, async (req, res) => {
  try {
    const b = req.body || {};
    const id = Number(req.params.id);
    if (!acq.OWNERSHIP_ROLES.includes(b.role)) return res.status(400).json({ error: `role must be one of ${acq.OWNERSHIP_ROLES.join(', ')}` });
    if (!b.owner_name || !b.source_key) return res.status(400).json({ error: 'owner_name and source_key are required' });
    const verified = b.verification_status === 'verified';
    // Directive 006 §5: a recorded owner is verified only through an ownership verification made from an
    // uploaded deed or title commitment and reviewed by a second person — never from a transfer number here.
    if (verified && b.role === 'recorded_owner') return res.status(409).json({ error: 'refused: verify a recorded owner through POST /estatenex/properties/:id/ownership-verifications, from an uploaded deed' });
    const r = await asActor(req, async (q) => {
      const src = (await q(`SELECT id FROM estatenex_sources WHERE key=$1`, [b.source_key])).rows[0];
      if (!src) throw Object.assign(new Error('unknown source'), { status: 400 });
      return (await q(`INSERT INTO estatenex_ownership_records (property_id, owner_name, owner_type, role, mailing_address, instrument_ref, source_id,
            verification_status, verified_by, verified_at, conflict_note)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id, role, verification_status`,
        [id, b.owner_name, b.owner_type || null, b.role, b.mailing_address || null, b.instrument_ref || null, src.id,
          verified ? 'verified' : 'unverified', verified ? String(req.user.id) : null, verified ? new Date() : null, b.conflict_note || null])).rows[0];
    });
    res.json(r);
  } catch (e) { res.status(e.status || (e.code === '23514' ? 409 : 500)).json({ error: e.code === '23514' ? `refused: ${e.message}` : e.message }); }
});

// ── ACQUISITION READINESS (Founder Directive 006) ──────────────────────────────
// Evidence documents (stored bytes + SHA-256), ownership verification by a second person, comparable
// and valuation reviews, renovation scopes, scoring weights, jurisdictions, the readiness dossier and
// the daily cycle (prepared, off unless ESTATENEX_DAILY_CYCLE_ENABLED=1). Nothing here contacts anyone.
const readinessSchema = require('../lib/estatenex/readiness-schema');
const readiness = require('../lib/estatenex/readiness');
const { reviewValuation, ValuationInputError } = require('../lib/estatenex/valuation');
const { estimateRenovation, RenovationInputError } = require('../lib/estatenex/renovation');
const { validateWeights, ScoringInputError } = require('../lib/estatenex/scoring');
const crypto = require('crypto');
const OPS_DOC_KINDS = require('../lib/estatenex/operations-schema').DOC_KINDS;
const DOC_MIME = ['application/pdf', 'image/png', 'image/jpeg', 'image/tiff'];
const propId = (req) => { const id = Number(req.params.id); return Number.isSafeInteger(id) && id > 0 ? id : null; };
const userLabel = (req) => String(req.user.id);
const rawDoc = express.raw({ type: 'application/octet-stream', limit: readinessSchema.MAX_DOC_BYTES });

router.get('/estatenex/properties/:id/readiness', ...gate, async (req, res) => {
  try {
    const id = propId(req); if (!id) return res.status(400).json({ error: 'bad property id' });
    const r = await readiness.dossier((sql, p) => query(sql, p), id, { today: chicagoToday() });
    if (!r) return res.status(404).json({ error: 'not found' });
    res.json(r);
  } catch (e) { fail(res, e, 'build the readiness dossier'); }
});
router.get('/estatenex/properties/:id/documents', ...gate, async (req, res) => {
  try {
    const id = propId(req); if (!id) return res.status(400).json({ error: 'bad property id' });
    res.json((await query(`SELECT d.id, d.kind, d.document_ref, d.recording_date, d.filename, d.mime_type, d.size_bytes, d.sha256, d.obtained_via, d.uploaded_by, d.uploaded_at, s.key AS source_key
        FROM estatenex_evidence_documents d JOIN estatenex_sources s ON s.id = d.source_id WHERE d.property_id=$1 ORDER BY d.id`, [id])).rows);
  } catch (e) { fail(res, e, 'list evidence documents'); }
});
router.get('/estatenex/documents/:id/content', ...gate, async (req, res) => {
  try {
    const id = propId(req); if (!id) return res.status(400).json({ error: 'bad document id' });
    const d = (await query(`SELECT filename, mime_type, content, sha256 FROM estatenex_evidence_documents WHERE id=$1`, [id])).rows[0];
    if (!d) return res.status(404).json({ error: 'not found' });
    res.set({ 'Content-Type': d.mime_type, 'Content-Disposition': `attachment; filename="${d.filename.replace(/[^\w.\- ]/g, '_')}"`, 'X-Content-SHA256': d.sha256, 'Cache-Control': 'no-store' });
    res.send(d.content);
  } catch (e) { fail(res, e, 'read the document'); }
});
// Upload: the body is the file (application/octet-stream); metadata in the query string.
router.post('/estatenex/properties/:id/documents', ...opGate, rawDoc, async (req, res) => {
  try {
    const id = propId(req); if (!id) return res.status(400).json({ error: 'bad property id' });
    const m = req.query || {};
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'send the file as the request body (application/octet-stream)' });
    if (!OPS_DOC_KINDS.includes(m.kind)) return res.status(400).json({ error: `kind must be one of ${OPS_DOC_KINDS.join(', ')}` });
    if (!DOC_MIME.includes(m.mime_type)) return res.status(400).json({ error: `mime_type must be one of ${DOC_MIME.join(', ')}` });
    if (!m.source_key || !m.obtained_via || !m.filename) return res.status(400).json({ error: 'source_key, obtained_via and filename are required' });
    const sha = crypto.createHash('sha256').update(req.body).digest('hex');
    if (m.sha256 && m.sha256 !== sha) return res.status(400).json({ error: 'the file does not match the sha256 you sent' });
    const r = await asActor(req, async (q) => {
      if (!(await assignedOnProperty(q, req, id))) throw NOT_ASSIGNED;
      const src = (await q(`SELECT id FROM estatenex_sources WHERE key=$1`, [m.source_key])).rows[0];
      if (!src) throw Object.assign(new Error('unknown source'), { status: 400 });
      return (await q(`INSERT INTO estatenex_evidence_documents (property_id, kind, document_ref, recording_date, source_id, obtained_via, filename, mime_type, size_bytes, sha256, content, uploaded_by)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id, sha256, uploaded_at`,
        [id, m.kind, m.document_ref || null, m.recording_date || null, src.id, m.obtained_via, m.filename, m.mime_type, req.body.length, sha, req.body, userLabel(req)])).rows[0];
    });
    res.json(r);
  } catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); pgRefusal(res, e); }
});
// The reviewer is the caller; the preparer is whoever uploaded the evidence. The database refuses a
// person verifying their own upload, a document that is not a deed or title commitment, a mismatch with
// the deed's number or date, and an older deed displacing a newer verified owner.
router.post('/estatenex/properties/:id/ownership-verifications', ...opGate, async (req, res) => {
  try {
    const id = propId(req); if (!id) return res.status(400).json({ error: 'bad property id' });
    const b = req.body || {};
    if (!readinessSchema.VERIFY_RESULTS.includes(b.result)) return res.status(400).json({ error: `result must be one of ${readinessSchema.VERIFY_RESULTS.join(', ')}` });
    if (!Number.isSafeInteger(b.evidence_document_id)) return res.status(400).json({ error: 'evidence_document_id is required: verification is made from an uploaded document' });
    const r = await asActor(req, async (q) => {
      if (!(await assignedOnProperty(q, req, id))) throw NOT_ASSIGNED;
      const d = (await q(`SELECT uploaded_by FROM estatenex_evidence_documents WHERE id=$1 AND property_id=$2`, [b.evidence_document_id, id])).rows[0];
      if (!d) throw Object.assign(new Error('that document is not on this property'), { status: 400 });
      if (d.uploaded_by === userLabel(req)) throw Object.assign(new Error('refused: the person who uploaded the evidence cannot also verify it — a second person reviews'), { status: 409 });
      const pin = (await q(`SELECT parcel_id FROM estatenex_properties WHERE id=$1`, [id])).rows[0];
      return (await q(`INSERT INTO estatenex_ownership_verifications (property_id, parcel_id, result, owner_name, ownership_type, evidence_document_id, document_ref, recording_date,
            representatives, history, conflict_note, notes, prepared_by, reviewer)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id, result, reviewed_at`,
        [id, b.parcel_id || (pin && pin.parcel_id), b.result, b.owner_name || null, b.ownership_type || null, b.evidence_document_id, b.document_ref || null, b.recording_date || null,
          JSON.stringify(Array.isArray(b.representatives) ? b.representatives : []), JSON.stringify(Array.isArray(b.history) ? b.history : []),
          b.conflict_note || null, b.notes || null, d.uploaded_by, userLabel(req)])).rows[0];
    });
    res.json(r);
  } catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); pgRefusal(res, e); }
});
router.post('/estatenex/comp-reviews', ...opGate, async (req, res) => {
  try {
    const b = req.body || {};
    if (!Number.isSafeInteger(b.comp_id)) return res.status(400).json({ error: 'comp_id is required' });
    const r = await asActor(req, async (q) => {
      const c = (await q(`SELECT subject_property_id FROM estatenex_comparable_sales WHERE id=$1`, [b.comp_id])).rows[0];
      if (!c) throw Object.assign(new Error('comparable sale not found'), { status: 404 });
      if (!(await assignedOnProperty(q, req, Number(c.subject_property_id)))) throw NOT_ASSIGNED;
      return (await q(`INSERT INTO estatenex_comp_reviews (comp_id, arms_length, arms_length_basis, condition, included, exclusion_reason, reviewer)
          VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, reviewed_at`,
        [b.comp_id, b.arms_length, b.arms_length_basis || null, b.condition || null, b.included === true, b.exclusion_reason || null, userLabel(req)])).rows[0];
    });
    res.json(r);
  } catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); pgRefusal(res, e); }
});
router.post('/estatenex/properties/:id/valuation-reviews', ...gate, async (req, res) => {
  try {
    const id = propId(req); if (!id) return res.status(400).json({ error: 'bad property id' });
    const b = req.body || {};
    const today = chicagoToday();
    const r = await asActor(req, async (q) => {
      const d = await readiness.load(q, id);
      if (!d) throw Object.assign(new Error('not found'), { status: 404 });
      const inputs = { today, subject: { ...readiness.subjectOf(d), ...(b.subject_condition ? { condition: b.subject_condition } : {}) }, target: b.target,
        reviewer: userLabel(req), rates: b.rates || {}, comps: readiness.compInputs(d) };
      const result = reviewValuation(inputs);
      const row = (await q(`INSERT INTO estatenex_valuation_reviews (property_id, target, engine_version, inputs, result, status, reviewer, created_by)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, created_at`,
        [id, result.target, result.engine_version, JSON.stringify(inputs), JSON.stringify(result), result.status, result.status === 'reviewed' ? userLabel(req) : null, userLabel(req)])).rows[0];
      return { id: row.id, created_at: row.created_at, ...result };
    });
    res.json(r);
  } catch (e) {
    if (e instanceof ValuationInputError) return res.status(400).json({ error: e.message });
    if (e.status) return res.status(e.status).json({ error: e.message });
    pgRefusal(res, e);
  }
});
router.post('/estatenex/properties/:id/renovation-scopes', ...gate, async (req, res) => {
  try {
    const id = propId(req); if (!id) return res.status(400).json({ error: 'bad property id' });
    const b = req.body || {};
    const { inspection_document_id: docId, ...input } = b;
    const result = estimateRenovation(input);
    const r = await asActor(req, async (q) => (await q(`INSERT INTO estatenex_renovation_scopes (property_id, basis, engine_version, items, result, status, inspection_document_id, prepared_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, created_at`,
      [id, result.basis, result.engine_version, JSON.stringify(input.items || []), JSON.stringify(result), result.status, Number.isSafeInteger(docId) ? docId : null, userLabel(req)])).rows[0]);
    res.json({ id: r.id, created_at: r.created_at, ...result });
  } catch (e) {
    if (e instanceof RenovationInputError) return res.status(400).json({ error: e.message });
    pgRefusal(res, e);
  }
});
router.get('/estatenex/scoring-config', ...gate, async (req, res) => {
  try { res.json((await query(`SELECT id, weights, note, set_by, set_at FROM estatenex_scoring_configs ORDER BY id DESC LIMIT 5`)).rows); }
  catch (e) { fail(res, e, 'read the scoring configuration'); }
});
router.post('/estatenex/scoring-config', ...gate, superAdminOnly, async (req, res) => {
  try {
    const b = req.body || {};
    try { validateWeights({ ...(b.weights || {}) }); } catch (e) { if (e instanceof ScoringInputError) return res.status(400).json({ error: e.message }); throw e; }
    const r = await asActor(req, async (q) => (await q(`INSERT INTO estatenex_scoring_configs (weights, note, set_by) VALUES ($1,$2,$3) RETURNING id, set_at`,
      [JSON.stringify(b.weights), b.note || null, userLabel(req)])).rows[0]);
    res.json(r);
  } catch (e) { pgRefusal(res, e); }
});
router.get('/estatenex/jurisdictions', ...gate, async (req, res) => {
  try { res.json((await query(`SELECT * FROM estatenex_jurisdictions ORDER BY state`)).rows); }
  catch (e) { fail(res, e, 'list jurisdictions'); }
});
router.get('/estatenex/daily-cycle/preview', ...gate, async (req, res) => {
  try { res.json({ activated: readiness.cycleEnabled(), ...(await readiness.dailySummary((sql, p) => query(sql, p), { today: chicagoToday() })) }); }
  catch (e) { fail(res, e, 'preview the daily cycle'); }
});
router.post('/estatenex/daily-cycle/run', ...gate, async (req, res) => {
  try { res.json(await asActor(req, (q) => readiness.runDailyCycle(q, { today: chicagoToday(), by: userLabel(req), trigger: 'manual' }))); }
  catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); fail(res, e, 'run the daily cycle'); }
});

// ── COUNTY RELATIONSHIPS, CORRESPONDENCE APPROVAL QUEUE, PARTNERS (Founder Directive 007 §3, §9) ──
// EstateNex never sends correspondence. A letter is drafted, approved by the super admin with the
// confirmed sender and investment entity, sent by a PERSON outside the system, and then recorded here.
router.get('/estatenex/agencies', ...gate, async (req, res) => {
  try {
    const agencies = (await query(`SELECT * FROM estatenex_agency_relationships ORDER BY state, county, department`)).rows;
    const letters = (await query(`SELECT id, relationship_id, direction, subject, body, status, sender_name, investment_entity, approved_by, approved_at,
        sent_by, sent_at, received_at, follow_up_on, created_by, created_at FROM estatenex_correspondence ORDER BY id`)).rows;
    res.json(agencies.map((a) => ({ ...a, correspondence: letters.filter((l) => String(l.relationship_id) === String(a.id)) })));
  } catch (e) { fail(res, e, 'list county relationships'); }
});
router.post('/estatenex/agencies/:id/status', ...gate, async (req, res) => {
  try {
    const id = propId(req); if (!id) return res.status(400).json({ error: 'bad id' });
    const b = req.body || {};
    const r = await asActor(req, async (q) => (await q(`UPDATE estatenex_agency_relationships SET approval_status = COALESCE($2, approval_status), next_follow_up = COALESCE($3::date, next_follow_up),
        permitted_usage = COALESCE($4, permitted_usage), subscription_options = COALESCE($5, subscription_options), freshness = COALESCE($6, freshness),
        updated_by = $7, updated_at = NOW() WHERE id = $1 RETURNING id, approval_status, next_follow_up`,
      [id, b.approval_status || null, b.next_follow_up || null, b.permitted_usage || null, b.subscription_options || null, b.freshness || null, userLabel(req)])).rows[0]);
    if (!r) return res.status(404).json({ error: 'not found' });
    res.json(r);
  } catch (e) { pgRefusal(res, e); }
});
router.post('/estatenex/agencies/:id/correspondence', ...opGate, async (req, res) => {
  try {
    const id = propId(req); if (!id) return res.status(400).json({ error: 'bad id' });
    const b = req.body || {};
    const inbound = b.direction === 'inbound';
    const r = await asActor(req, async (q) => (await q(`INSERT INTO estatenex_correspondence (relationship_id, direction, subject, body, status, received_at, follow_up_on, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, status`,
      [id, inbound ? 'inbound' : 'outbound', b.subject, b.body, inbound ? 'received' : 'draft', inbound ? (b.received_at || new Date()) : null, b.follow_up_on || null, userLabel(req)])).rows[0]);
    res.json(r);
  } catch (e) { pgRefusal(res, e); }
});
router.post('/estatenex/correspondence/:id/approve', ...gate, superAdminOnly, async (req, res) => {
  try {
    const id = propId(req); if (!id) return res.status(400).json({ error: 'bad id' });
    const b = req.body || {};
    const r = await asActor(req, async (q) => {
      const cur = (await q(`SELECT body, created_by FROM estatenex_correspondence WHERE id=$1 AND direction='outbound'`, [id])).rows[0];
      if (!cur) return null;
      if (cur.created_by === userLabel(req)) throw Object.assign(new Error('refused: the person who drafted a letter cannot approve it'), { status: 409 });
      // The signature placeholders are filled from the confirmed sender details; the database refuses any left over.
      const fill = { '[name]': b.sender_name, '[investment entity]': b.investment_entity, '[email]': b.sender_email, '[phone]': b.sender_phone };
      let body = cur.body;
      for (const [k, v] of Object.entries(fill)) if (v) body = body.split(k).join(String(v));
      const left = (body.match(/\[(name|investment entity|phone|email)\]/g) || []);
      if (left.length) throw Object.assign(new Error(`refused: the letter still has ${[...new Set(left)].join(', ')} — supply sender_name, investment_entity, sender_email and sender_phone`), { status: 409 });
      return (await q(`UPDATE estatenex_correspondence SET status='approved', body=$6, sender_name=$2, sender_email=$3, investment_entity=$4,
          approved_by=$5, approved_at=NOW() WHERE id=$1 RETURNING id, status, approved_at`,
        [id, b.sender_name || null, b.sender_email || null, b.investment_entity || null, userLabel(req), body])).rows[0];
    });
    if (!r) return res.status(404).json({ error: 'not found' });
    res.json(r);
  } catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); pgRefusal(res, e); }
});
router.post('/estatenex/correspondence/:id/record-sent', ...opGate, async (req, res) => {
  try {
    const id = propId(req); if (!id) return res.status(400).json({ error: 'bad id' });
    const b = req.body || {};
    // Evidence of sending is required of everyone (the database enforces it too): the sent message's
    // reference, e.g. "Sent from research@… 9 Dec 14:02, Gmail message id …". Only an APPROVED letter can
    // become sent, and its content cannot change on the way (the correspondence guard trigger).
    const evidence = typeof b.evidence === 'string' ? b.evidence.trim() : '';
    if (evidence.length < 10) return res.status(400).json({ error: 'evidence is required: how and where the approved letter was sent (at least 10 characters)' });
    const r = await asActor(req, async (q) => (await q(`UPDATE estatenex_correspondence SET status='sent', sent_by=$2, sent_at=COALESCE($3::timestamptz, NOW()), follow_up_on=COALESCE($4::date, follow_up_on),
        sent_evidence=$5 WHERE id=$1 AND direction='outbound' RETURNING id, status, sent_at`, [id, userLabel(req), b.sent_at || null, b.follow_up_on || null, evidence.slice(0, 2000)])).rows[0]);
    if (!r) return res.status(404).json({ error: 'not found' });
    res.json(r);
  } catch (e) { pgRefusal(res, e); }
});
router.post('/estatenex/correspondence/:id/withdraw', ...gate, async (req, res) => {
  try {
    const id = propId(req); if (!id) return res.status(400).json({ error: 'bad id' });
    const r = await asActor(req, async (q) => (await q(`UPDATE estatenex_correspondence SET status='withdrawn' WHERE id=$1 RETURNING id, status`, [id])).rows[0]);
    if (!r) return res.status(404).json({ error: 'not found' });
    res.json(r);
  } catch (e) { pgRefusal(res, e); }
});
router.get('/estatenex/partners', ...gate, async (req, res) => {
  try { res.json((await query(`SELECT * FROM estatenex_partners ORDER BY category, name`)).rows); }
  catch (e) { fail(res, e, 'list partners'); }
});
router.post('/estatenex/partners', ...gate, async (req, res) => {
  try {
    const b = req.body || {};
    if (['approved', 'engaged'].includes(b.status)) return res.status(409).json({ error: 'refused: add the partner first, then approve or engage through the status route' });
    const r = await asActor(req, async (q) => (await q(`INSERT INTO estatenex_partners (category, name, organization, business_contact, service_area, license_type, license_number,
        license_verified_on, license_verification_source, notes, status, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,COALESCE($11,'identified'),$12) RETURNING id, status`,
      [b.category, b.name, b.organization || null, b.business_contact || null, b.service_area || null, b.license_type || null, b.license_number || null,
        b.license_verified_on || null, b.license_verification_source || null, b.notes || null, b.status || null, userLabel(req)])).rows[0]);
    res.json(r);
  } catch (e) { pgRefusal(res, e); }
});
// Evaluation and approval: admin. Engagement (a paid service): super admin only, with an approval reference.
router.post('/estatenex/partners/:id/status', ...gate, async (req, res) => {
  try {
    const id = propId(req); if (!id) return res.status(400).json({ error: 'bad id' });
    const b = req.body || {};
    if (b.status === 'engaged' && req.user.role !== 'super_admin') return res.status(403).json({ error: 'only the super admin can engage a paid service' });
    const r = await asActor(req, async (q) => (await q(`UPDATE estatenex_partners SET status=$2, evaluation=COALESCE($3::jsonb, evaluation), evaluated_by=CASE WHEN $3::jsonb IS NULL THEN evaluated_by ELSE $6 END,
        license_type=COALESCE($7, license_type), license_number=COALESCE($8, license_number), license_verified_on=COALESCE($9::date, license_verified_on),
        license_verification_source=COALESCE($10, license_verification_source), engagement_scope=COALESCE($4, engagement_scope),
        engagement_approved_by=CASE WHEN $2='engaged' THEN $6 ELSE engagement_approved_by END, engagement_approval_ref=COALESCE($5, engagement_approval_ref),
        updated_by=$6, updated_at=NOW() WHERE id=$1 RETURNING id, status`,
      [id, b.status, b.evaluation ? JSON.stringify(b.evaluation) : null, b.engagement_scope || null, b.engagement_approval_ref || null, userLabel(req),
        b.license_type || null, b.license_number || null, b.license_verified_on || null, b.license_verification_source || null])).rows[0]);
    if (!r) return res.status(404).json({ error: 'not found' });
    res.json(r);
  } catch (e) { pgRefusal(res, e); }
});

// ── FOUNDER ACTION CENTER (Directive 010 §8) ──
// One prioritised queue across the EstateNex approval stores. Requesting is idempotent per category +
// action + scope: an approval already recorded is returned, not asked for again. Deciding is the super
// admin's alone and records a decision only; nothing is sent, opened, signed or paid from here.
const founderDecisions = require('../lib/estatenex/founder-decisions');
router.get('/estatenex/founder-decisions', ...gate, fullScopeRead, async (req, res) => {
  try { res.json(await founderDecisions.actionCenter((sql, p) => query(sql, p))); }
  catch (e) { fail(res, e, 'founder action center'); }
});
router.post('/estatenex/founder-decisions', ...gate, async (req, res) => {
  try {
    const b = req.body || {};
    const r = await asActor(req, (q) => founderDecisions.request(q, { category: b.category, action_key: b.action_key, scope: b.scope,
      title: b.title, detail: b.detail || null, priority: b.priority || 5, by: userLabel(req) }));
    res.status(r.already_recorded ? 200 : 201).json(r);
  } catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); pgRefusal(res, e); }
});
router.post('/estatenex/founder-decisions/:id/decide', ...gate, async (req, res) => {
  try {
    if (!req.user || req.user.role !== 'super_admin') return res.status(403).json({ error: 'only the founder (super admin) decides' });
    const id = propId(req); if (!id) return res.status(400).json({ error: 'bad id' });
    const b = req.body || {};
    const r = await asActor(req, (q) => founderDecisions.decide(q, id, { decision: b.decision, by: userLabel(req), note: b.note || null }));
    if (!r) return res.status(404).json({ error: 'not found' });
    res.json(r);
  } catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); pgRefusal(res, e); }
});
router.post('/estatenex/founder-decisions/:id/withdraw', ...gate, async (req, res) => {
  try {
    const id = propId(req); if (!id) return res.status(400).json({ error: 'bad id' });
    const r = await asActor(req, (q) => founderDecisions.withdraw(q, id));
    if (!r) return res.status(404).json({ error: 'not found' });
    res.json(r);
  } catch (e) { pgRefusal(res, e); }
});

// ── CONTACTS: personal information (Directive 004 §4, Directive 005 §8) ──
// Who may touch contact records is decided by an ACTIVE GRANT in estatenex_contact_access_grants —
// named person, scope, reason, compliance approval reference, expiry, revocable — not by role. The
// super admin holds access implicitly. A read-only role can therefore be delegated contact work
// without being given write access to the rest of EstateNex (these routes use requireTierRead; the
// handler and the grant constrain the outcome). Every access and every refusal is logged, with ids
// only. Fails closed: an error reading the grant is a refusal. Contact values appear nowhere else.
const CONTACT_ACTION = { 'GET /estatenex/parties/:id/contacts': 'list_contacts', 'POST /estatenex/parties': 'create_party',
  'POST /estatenex/contacts': 'create_contact', 'POST /estatenex/suppressions': 'create_suppression', 'POST /estatenex/outreach-log': 'log_outreach' };
function makeContactsGate(q) {
  return async function contactsGate(req, res, next) {
    const routeKey = `${req.method} ${req.route ? req.route.path : req.path}`;
    const action = CONTACT_ACTION[routeKey] || 'denied';
    const partyId = Number(req.params && req.params.id) || Number(req.body && req.body.party_id) || null;
    const log = (act, grantId) => q(`INSERT INTO estatenex_contact_access_log (user_id, role, grant_id, action, party_id, route) VALUES ($1,$2,$3,$4,$5,$6)`,
      [String(req.user.id), req.user.role, grantId, act, partyId, routeKey]).catch((e) => console.error('[estatenex] access log:', e.message));
    try {
      let grant = null;
      if (req.user.role !== 'super_admin') {
        grant = (await q(`SELECT id, scope FROM estatenex_contact_access_grants
            WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > NOW() ORDER BY expires_at DESC LIMIT 1`, [String(req.user.id)])).rows[0] || null;
        const needsWrite = req.method !== 'GET';
        if (!grant || (needsWrite && grant.scope !== 'read_write')) {
          await log('denied', grant ? grant.id : null);
          return res.status(403).json({ error: grant ? 'Your contact access grant is read-only' : 'EstateNex contact records are restricted: no active contact access grant' });
        }
      }
      await log(action, grant ? grant.id : null);
      req.contactGrant = grant;
      return next();
    } catch (e) {
      console.error('[estatenex] contact grant check failed:', e.message);
      return res.status(403).json({ error: 'EstateNex contact access could not be verified' });
    }
  };
}
const contactsGate = makeContactsGate((sql, p) => query(sql, p));
// Contact routes: authenticated, EstateNex granted, read tier, then the contact grant.
const contactGateChain = [authMiddleware, requireTierRead('estatenex'), requireEstateNexGrant, contactsGate];

// Grant management: super admin only.
function superAdminOnly(req, res, next) {
  return req.user && req.user.role === 'super_admin' ? next() : res.status(403).json({ error: 'Only the super admin manages contact access' });
}
router.get('/estatenex/contact-access', ...gate, superAdminOnly, async (req, res) => {
  try {
    const grants = (await query(`SELECT g.id, g.user_id, u.name AS user_name, u.role, g.scope, g.reason, g.compliance_ref, g.compliance_approved_by,
        g.granted_by, g.granted_at, g.expires_at, g.revoked_at, g.revoked_by, g.revoke_reason,
        (g.revoked_at IS NULL AND g.expires_at > NOW()) AS active
        FROM estatenex_contact_access_grants g LEFT JOIN users u ON u.id = g.user_id ORDER BY g.id DESC`)).rows;
    const recent = (await query(`SELECT user_id, role, grant_id, action, party_id, route, at FROM estatenex_contact_access_log ORDER BY id DESC LIMIT 50`)).rows;
    res.json({ grants, recent_access: recent });
  } catch (e) { fail(res, e, 'load contact access'); }
});
router.post('/estatenex/contact-access', ...gate, superAdminOnly, async (req, res) => {
  try {
    const { user_id: userId, scope, reason, compliance_ref: complianceRef, compliance_approved_by: approvedBy, days } = req.body || {};
    const d = Number(days || 30);
    if (!Number.isInteger(d) || d < 1 || d > 180) return res.status(400).json({ error: 'days must be 1–180' });
    const held = (await query(`SELECT 1 FROM users u WHERE u.id = $1 AND (u.role = 'super_admin' OR EXISTS (SELECT 1 FROM user_products p WHERE p.user_id = u.id AND p.product = 'estatenex'))`, [userId])).rows.length;
    if (!held) return res.status(400).json({ error: 'the user does not hold EstateNex' });
    res.json(await asActor(req, async (q) => (await q(`INSERT INTO estatenex_contact_access_grants (user_id, scope, reason, compliance_ref, compliance_approved_by, granted_by, expires_at)
        VALUES ($1,$2,$3,$4,$5,$6, NOW() + make_interval(days => $7)) RETURNING id, user_id, scope, expires_at`,
      [userId, scope, reason, complianceRef, approvedBy, String(req.user.id), d])).rows[0]));
  } catch (e) { pgRefusal(res, e); }
});
router.post('/estatenex/contact-access/:id/revoke', ...gate, superAdminOnly, async (req, res) => {
  try {
    const r = await asActor(req, async (q) => (await q(`UPDATE estatenex_contact_access_grants SET revoked_at = NOW(), revoked_by = $2, revoke_reason = $3
        WHERE id = $1 RETURNING id, revoked_at`, [Number(req.params.id), String(req.user.id), (req.body || {}).reason || null])).rows[0]);
    if (!r) return res.status(404).json({ error: 'not found' });
    res.json(r);
  } catch (e) { pgRefusal(res, e); }
});
// A rule the database enforced is a 409; input it could not accept (missing, malformed, unknown
// reference) is a 400; anything else is ours, and says only that it failed.
const PG_RULE = new Set(['23514', '23505']);
const PG_INPUT = new Set(['23502', '23503', '22P02', '22007', '22008', '22001']);
function pgRefusal(res, e) {
  if (PG_RULE.has(e.code)) return res.status(409).json({ error: `refused: ${e.message}` });
  if (PG_INPUT.has(e.code)) return res.status(400).json({ error: `invalid input: ${e.message}` });
  console.error('[estatenex] contacts:', e.message);
  return res.status(500).json({ error: 'could not save' });
}

router.post('/estatenex/parties', ...contactGateChain, async (req, res) => {
  try {
    const { kind, name } = req.body || {};
    res.json(await asActor(req, async (q) => (await q(`INSERT INTO estatenex_parties (kind, name, created_by) VALUES ($1,$2,$3) RETURNING id, kind, name`,
      [kind, name, String(req.user.id)])).rows[0]));
  } catch (e) { pgRefusal(res, e); }
});
router.get('/estatenex/parties/:id/contacts', ...contactGateChain, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const contacts = (await query(`SELECT c.id, c.channel, c.value, c.source_kind, c.source_ref, c.obtained_at, c.verified_at, c.confidence, c.consent_status,
        EXISTS (SELECT 1 FROM estatenex_contact_suppressions s WHERE s.contact_id = c.id OR (s.party_id = c.party_id AND (s.channel IS NULL OR s.channel = c.channel))) AS suppressed
        FROM estatenex_contacts c WHERE c.party_id = $1 ORDER BY c.id`, [id])).rows;
    const suppressions = (await query(`SELECT id, contact_id, channel, reason, recorded_at FROM estatenex_contact_suppressions WHERE party_id=$1 OR contact_id IN (SELECT id FROM estatenex_contacts WHERE party_id=$1) ORDER BY id`, [id])).rows;
    res.json({ party_id: id, contacts, suppressions });
  } catch (e) { fail(res, e, 'load contacts'); }
});
router.post('/estatenex/contacts', ...contactGateChain, async (req, res) => {
  try {
    const b = req.body || {};
    const cols = ['party_id', 'channel', 'value', 'source_kind', 'source_ref', 'provider_approval_ref', 'obtained_at', 'confidence', 'consent_status', 'consent_ref', 'preference_note'];
    const vals = cols.map((c) => (b[c] === undefined ? null : b[c]));
    res.json(await asActor(req, async (q) => (await q(`INSERT INTO estatenex_contacts (${cols.join(',')}, created_by)
        VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')}, $${cols.length + 1}) RETURNING id, channel, source_kind, consent_status`, [...vals, String(req.user.id)])).rows[0]));
  } catch (e) { pgRefusal(res, e); }
});
router.post('/estatenex/suppressions', ...contactGateChain, async (req, res) => {
  try {
    const { party_id: partyId, contact_id: contactId, channel, reason, note } = req.body || {};
    res.json(await asActor(req, async (q) => (await q(`INSERT INTO estatenex_contact_suppressions (party_id, contact_id, channel, reason, note, recorded_by)
        VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, reason`, [partyId || null, contactId || null, channel || null, reason, note || null, String(req.user.id)])).rows[0]));
  } catch (e) { pgRefusal(res, e); }
});
router.post('/estatenex/outreach-log', ...contactGateChain, async (req, res) => {
  try {
    const b = req.body || {};
    res.json(await asActor(req, async (q) => (await q(`INSERT INTO estatenex_outreach_log (deal_id, party_id, contact_id, channel, direction, occurred_at, outcome, logged_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, direction, outcome`,
      [b.deal_id || null, b.party_id, b.contact_id || null, b.channel, b.direction, b.occurred_at, b.outcome, String(req.user.id)])).rows[0]));
  } catch (e) { pgRefusal(res, e); }
});

// ══ UNDERWRITING AND THE DEAL PIPELINE (Product Completion Directive, 14 Dec 2026 — B4, B1) ══════════
// Reads use the EstateNex read gate; every write is an administrator write through `gate` — the associate's
// approved operational writes are unchanged. Deciding an approval or activating a legal entity is the super
// admin's alone, and never on their own request (the database refuses self-approval too).
const { underwrite, UnderwritingInputError } = require('../lib/estatenex/underwriting');
const deals = require('../lib/estatenex/deals');
const readGate = [authMiddleware, requireTierRead('estatenex'), requireEstateNexGrant];
function founderOnly(req, res, next) {
  return req.user && req.user.role === 'super_admin' ? next() : res.status(403).json({ error: 'only the super admin decides EstateNex approvals and activates legal entities' });
}
const dealFail = (res, e, what) => {
  if (e instanceof deals.DealError) return res.status(e.status).json({ error: e.message, ...(e.details ? { details: e.details } : {}) });
  return fail(res, e, what);
};
const intId = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : null; };

router.post('/estatenex/underwriting/preview', ...readGate, (req, res) => {
  try { res.json(underwrite((req.body || {}).inputs)); }
  catch (e) { if (e instanceof UnderwritingInputError) return res.status(400).json({ error: e.message }); fail(res, e, 'underwrite'); }
});
router.get('/estatenex/properties/:id/underwriting', ...readGate, async (req, res) => {
  try {
    const id = propId(req); if (!id) return res.status(400).json({ error: 'bad property id' });
    const rows = (await query(`SELECT id, status, inputs, result, created_by, created_at FROM estatenex_offer_analyses
                                WHERE property_id=$1 AND engine_version LIKE 'underwriting.%' ORDER BY id DESC LIMIT 10`, [id])).rows;
    res.json({ latest: rows[0] || null, history: rows.map(({ inputs, result, ...r }) => ({ ...r, ceiling_cents: result.ceilings ? result.ceilings.recommended_ceiling_cents : null })) });
  } catch (e) { fail(res, e, 'read the underwriting'); }
});
router.post('/estatenex/properties/:id/underwriting', ...gate, async (req, res) => {
  try {
    const id = propId(req); if (!id) return res.status(400).json({ error: 'bad property id' });
    const inputs = (req.body || {}).inputs;
    let result;
    try { result = underwrite(inputs); } catch (e) { if (e instanceof UnderwritingInputError) return res.status(400).json({ error: e.message }); throw e; }
    const saved = await asActor(req, async (q) => {
      if (!(await q(`SELECT 1 FROM estatenex_properties WHERE id=$1`, [id])).rows.length) throw new deals.DealError('property not found', 404);
      const dealId = intId((req.body || {}).deal_id);
      return (await q(`INSERT INTO estatenex_offer_analyses (property_id, deal_id, engine_version, inputs, result, status, created_by)
                       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, created_at`,
      [id, dealId, result.engine_version, JSON.stringify(inputs), JSON.stringify(result), result.status, String(req.user.id)])).rows[0];
    });
    res.json({ id: saved.id, created_at: saved.created_at, ...result });
  } catch (e) { dealFail(res, e, 'save the underwriting'); }
});

router.get('/estatenex/deals', ...readGate, async (req, res) => {
  try { res.json({ deals: await deals.listDeals((sql, p) => query(sql, p)), milestones: deals.MILESTONES, requirements: deals.STAGE_REQUIREMENTS }); }
  catch (e) { fail(res, e, 'list deals'); }
});
router.get('/estatenex/deals/:id', ...readGate, async (req, res) => {
  try { const id = intId(req.params.id); if (!id) return res.status(400).json({ error: 'bad deal id' }); res.json(await deals.getDeal((sql, p) => query(sql, p), id)); }
  catch (e) { dealFail(res, e, 'read the deal'); }
});
router.post('/estatenex/deals', ...gate, async (req, res) => {
  try {
    const b = req.body || {}; const pid = intId(b.property_id); if (!pid) return res.status(400).json({ error: 'property_id is required' });
    res.json(await asActor(req, (q) => deals.createDeal(q, { propertyId: pid, strategy: b.strategy, jurisdiction: b.jurisdiction || 'IL', by: String(req.user.id) })));
  } catch (e) { dealFail(res, e, 'create the deal'); }
});
router.put('/estatenex/deals/:id/terms', ...gate, async (req, res) => {
  try {
    const id = intId(req.params.id); if (!id) return res.status(400).json({ error: 'bad deal id' });
    const b = req.body || {};
    res.json(await asActor(req, (q) => deals.setTerms(q, id, { offer: b.offer, acquiringEntityId: b.acquiring_entity_id === undefined ? undefined : (b.acquiring_entity_id === null ? null : intId(b.acquiring_entity_id)), by: String(req.user.id) })));
  } catch (e) { dealFail(res, e, 'change the deal terms'); }
});
router.post('/estatenex/deals/:id/transition', ...gate, async (req, res) => {
  try {
    const id = intId(req.params.id); if (!id) return res.status(400).json({ error: 'bad deal id' });
    const b = req.body || {};
    res.json(await asActor(req, (q) => deals.transition(q, id, { to: String(b.to || ''), reason: b.reason, by: String(req.user.id) })));
  } catch (e) { dealFail(res, e, 'move the deal'); }
});
router.post('/estatenex/deals/:id/approvals', ...gate, async (req, res) => {
  try {
    const id = intId(req.params.id); if (!id) return res.status(400).json({ error: 'bad deal id' });
    res.json(await asActor(req, (q) => deals.requestApproval(q, id, { action: (req.body || {}).action, note: (req.body || {}).note, by: String(req.user.id) })));
  } catch (e) { dealFail(res, e, 'request the approval'); }
});
router.post('/estatenex/approvals/:id/decide', ...gate, founderOnly, async (req, res) => {
  try {
    const id = intId(req.params.id); if (!id) return res.status(400).json({ error: 'bad approval id' });
    res.json(await asActor(req, (q) => deals.decideApproval(q, id, { decision: (req.body || {}).decision, note: (req.body || {}).note, by: String(req.user.id) })));
  } catch (e) { dealFail(res, e, 'decide the approval'); }
});
// The legal gate before Outreach Approved: the founder records counsel's reference; the findings are computed.
router.post('/estatenex/deals/:id/compliance-reviews', ...gate, founderOnly, async (req, res) => {
  try {
    const id = intId(req.params.id); if (!id) return res.status(400).json({ error: 'bad deal id' });
    res.json(await asActor(req, (q) => deals.recordComplianceReview(q, id, { counselRef: (req.body || {}).counsel_ref, channels: (req.body || {}).channels, by: String(req.user.id) })));
  } catch (e) { dealFail(res, e, 'record the compliance review'); }
});
router.post('/estatenex/deals/:id/milestones', ...gate, async (req, res) => {
  try {
    const id = intId(req.params.id); if (!id) return res.status(400).json({ error: 'bad deal id' });
    const b = req.body || {};
    res.json(await asActor(req, (q) => deals.addMilestone(q, id, { kind: b.kind, dueOn: b.due_on, assignedTo: b.assigned_to ? String(b.assigned_to) : null, by: String(req.user.id) })));
  } catch (e) { dealFail(res, e, 'add the milestone'); }
});
router.post('/estatenex/deals/:id/milestones/:tid/complete', ...gate, async (req, res) => {
  try {
    const id = intId(req.params.id); const tid = intId(req.params.tid); if (!id || !tid) return res.status(400).json({ error: 'bad id' });
    const b = req.body || {};
    res.json(await asActor(req, async (q) => {
      // Administrators only for now: extending the associate's approved operational writes needs the founder (module B3).
      return deals.completeMilestone(q, id, tid, { evidenceDocumentId: b.evidence_document_id == null ? undefined : Number(b.evidence_document_id),
        waiveReason: b.waive_reason, note: b.note, by: String(req.user.id) });
    }));
  } catch (e) { dealFail(res, e, 'complete the milestone'); }
});
router.post('/estatenex/deals/:id/seller-responses', ...gate, async (req, res) => {
  try {
    const id = intId(req.params.id); if (!id) return res.status(400).json({ error: 'bad deal id' });
    const b = req.body || {};
    res.json(await asActor(req, (q) => deals.logSellerResponse(q, id, { amountCents: b.amount_cents == null ? null : Number(b.amount_cents), summary: b.summary, by: String(req.user.id) })));
  } catch (e) { dealFail(res, e, 'record the seller response'); }
});
router.get('/estatenex/legal-entities', ...readGate, async (req, res) => {
  try { res.json((await query(`SELECT id, legal_name, entity_type, formation_state, status, created_at FROM estatenex_legal_entities ORDER BY id`)).rows); }
  catch (e) { fail(res, e, 'list legal entities'); }
});
router.post('/estatenex/legal-entities', ...gate, async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.legal_name || String(b.legal_name).trim().length < 3) return res.status(400).json({ error: 'legal_name is required' });
    if (!schema.ENTITY_TYPES.includes(b.entity_type)) return res.status(400).json({ error: `entity_type must be one of ${schema.ENTITY_TYPES.join(', ')}` });
    res.json(await asActor(req, async (q) => (await q(`INSERT INTO estatenex_legal_entities (legal_name, entity_type, formation_state, status, notes, created_by)
        VALUES ($1,$2,$3,'proposed',$4,$5) RETURNING *`, [String(b.legal_name).trim(), b.entity_type, b.formation_state || null, b.notes || null, String(req.user.id)])).rows[0]));
  } catch (e) { pgRefusal(res, e); }
});
// Only the founder confirms that an entity exists and may hold property.
router.post('/estatenex/legal-entities/:id/activate', ...gate, founderOnly, async (req, res) => {
  try {
    const id = intId(req.params.id); if (!id) return res.status(400).json({ error: 'bad id' });
    const out = await asActor(req, async (q) => (await q(`UPDATE estatenex_legal_entities SET status='active', updated_at=NOW() WHERE id=$1 AND status='proposed' RETURNING *`, [id])).rows[0]);
    if (!out) return res.status(409).json({ error: 'only a proposed entity can be activated' });
    res.json(out);
  } catch (e) { fail(res, e, 'activate the entity'); }
});

// ══ OPERATIONS (Final End-to-End Development Authorization, 14 Dec 2026) ═══════════════════════════════
// B1.1 judicial sale · B2 partner engagement · B3 research review · B5 renovation · B6 ledger · B7 resale.
// Administrators record; the super admin approves every financial commitment (bid, budget, change order,
// engagement, list price, accepted buyer offer) and never their own proposal (the database refuses that
// too). The associate's only new write is submitting their own assigned task for review (founder approval,
// 14 Dec 2026); they approve nothing, waive nothing and commit nothing.
const ops = require('../lib/estatenex/operations');
const opsFail = (res, e, what) => {
  if (e instanceof ops.OpError || e instanceof deals.DealError) return res.status(e.status).json({ error: e.message });
  return fail(res, e, what);
};
const num = (v) => (v === undefined || v === null || v === '' ? undefined : Number(v));
const me = (req) => String(req.user.id);
const opsRoute = (method, path, chain, what, fn) => router[method](path, ...chain, async (req, res) => {
  try { res.json(await asActor(req, (q) => fn(q, req.body || {}, req))); } catch (e) { opsFail(res, e, what); }
});

// B1.1 — the sheriff-sale route (bidding stays impossible while the Illinois auction-bid gate is disabled)
opsRoute('post', '/estatenex/deals/:id/auction', gate, 'plan the auction bid', (q, b, req) =>
  ops.planAuction(q, intId(req.params.id), { maxBidCents: num(b.max_bid_cents), depositRequiredCents: num(b.deposit_required_cents), by: me(req) }));
opsRoute('post', '/estatenex/auction-acquisitions/:id/approve', [...gate, founderOnly], 'approve the bid', (q, b, req) => ops.approveBid(q, intId(req.params.id), { by: me(req) }));
opsRoute('post', '/estatenex/auction-acquisitions/:id/submitted', gate, 'record the bid', (q, b, req) =>
  ops.recordBidSubmitted(q, intId(req.params.id), { bidCents: num(b.bid_cents), by: me(req) }));
opsRoute('post', '/estatenex/auction-acquisitions/:id/outcome', gate, 'record the outcome', (q, b, req) =>
  ops.recordAuctionOutcome(q, intId(req.params.id), { outcome: b.outcome, winningBidCents: num(b.winning_bid_cents), note: b.note }));
opsRoute('post', '/estatenex/auction-acquisitions/:id/deposit', gate, 'record the deposit', (q, b, req) =>
  ops.recordDeposit(q, intId(req.params.id), { documentId: num(b.evidence_document_id), amountCents: num(b.amount_cents), occurredOn: b.occurred_on, by: me(req) }));
opsRoute('post', '/estatenex/auction-acquisitions/:id/confirmation', gate, 'record the confirmation', (q, b, req) =>
  ops.recordConfirmation(q, intId(req.params.id), { documentId: num(b.evidence_document_id), confirmedOn: b.confirmed_on }));
opsRoute('post', '/estatenex/auction-acquisitions/:id/deed', gate, 'record the deed', (q, b, req) =>
  ops.recordAuctionDeed(q, intId(req.params.id), { documentId: num(b.evidence_document_id) }));

// B2 — partner engagement
opsRoute('post', '/estatenex/partner-assignments', gate, 'propose the engagement', (q, b, req) =>
  ops.proposeAssignment(q, { partnerId: num(b.partner_id), dealId: num(b.deal_id), holdingId: num(b.holding_id), role: b.role, scope: b.scope, feeTerms: b.fee_terms, by: me(req) }));
opsRoute('post', '/estatenex/partner-assignments/:id/decide', [...gate, founderOnly], 'decide the engagement', (q, b, req) =>
  ops.decideAssignment(q, intId(req.params.id), { decision: b.decision, note: b.note, by: me(req) }));
opsRoute('post', '/estatenex/partner-assignments/:id/status', gate, 'update the engagement', (q, b, req) =>
  ops.setAssignmentStatus(q, intId(req.params.id), { status: b.status }));

// B3 — research operations. Submitting: the associate's own assigned task. Reviewing: an administrator who did not submit it.
opsRoute('post', '/estatenex/research-tasks/:id/submit', opGate, 'submit the task', (q, b, req) =>
  ops.submitTask(q, intId(req.params.id), { evidenceDocumentId: num(b.evidence_document_id), note: b.note, by: me(req), assignedOnly: req.estatenexScope !== 'full' }));
opsRoute('post', '/estatenex/research-tasks/:id/review', gate, 'review the submission', (q, b, req) =>
  ops.reviewTask(q, intId(req.params.id), { decision: b.decision, note: b.note, by: me(req) }));
router.get('/estatenex/work-queue', ...readGate, async (req, res) => {
  try { res.json(await ops.workQueue((sql, p) => query(sql, p), { userId: me(req), admin: getRoleTier(req.user.role, 'estatenex') === 'rw', today: chicagoToday() })); }
  catch (e) { opsFail(res, e, 'load the work queue'); }
});
router.get('/estatenex/research-ops/metrics', ...gate, fullScopeRead, async (req, res) => {
  try { res.json(await ops.researchMetrics((sql, p) => query(sql, p))); } catch (e) { opsFail(res, e, 'compute research metrics'); }
});

// B5 — renovation
opsRoute('post', '/estatenex/holdings/:id/renovation', gate, 'create the renovation project', (q, b, req) =>
  ops.createProject(q, { holdingId: intId(req.params.id), scopeId: num(b.scope_id), lines: b.lines, by: me(req) }));
opsRoute('post', '/estatenex/renovation/:id/lines', gate, 'add the line', (q, b, req) => ops.addLine(q, intId(req.params.id), { ...b, by: me(req) }));
opsRoute('post', '/estatenex/renovation/:id/approve-budget', [...gate, founderOnly], 'approve the budget', (q, b, req) => ops.approveBudget(q, intId(req.params.id), { by: me(req) }));
opsRoute('post', '/estatenex/renovation/:id/status', gate, 'change the renovation status', (q, b, req) =>
  ops.setProjectStatus(q, intId(req.params.id), { status: b.status, date: b.date }));
opsRoute('post', '/estatenex/renovation/:id/events', gate, 'record the renovation event', (q, b, req) =>
  ops.recordRenovationEvent(q, intId(req.params.id), { kind: b.kind, title: b.title, result: b.result, evidenceDocumentId: num(b.evidence_document_id), lineId: num(b.line_id), by: me(req) }));
opsRoute('post', '/estatenex/renovation/:id/change-orders', gate, 'request the change order', (q, b, req) =>
  ops.requestChangeOrder(q, intId(req.params.id), { lineId: num(b.line_id), newLineCategory: b.new_line_category, description: b.description, reason: b.reason,
    amountCents: num(b.amount_cents), evidenceDocumentId: num(b.evidence_document_id), by: me(req) }));
opsRoute('post', '/estatenex/change-orders/:id/decide', [...gate, founderOnly], 'decide the change order', (q, b, req) =>
  ops.decideChangeOrder(q, intId(req.params.id), { decision: b.decision, note: b.note, by: me(req) }));

// B6 — ledger and portfolio
opsRoute('post', '/estatenex/ledger', gate, 'record the ledger entry', (q, b, req) =>
  ops.recordEntry(q, { propertyId: num(b.property_id), dealId: num(b.deal_id), holdingId: num(b.holding_id), category: b.category, amountCents: num(b.amount_cents),
    occurredOn: b.occurred_on, description: b.description, renovationLineId: num(b.renovation_line_id), evidenceDocumentId: num(b.evidence_document_id), by: me(req) }));
opsRoute('post', '/estatenex/ledger/:id/reverse', gate, 'reverse the entry', (q, b, req) => ops.reverseEntry(q, intId(req.params.id), { reason: b.reason, by: me(req) }));
router.get('/estatenex/portfolio', ...gate, fullScopeRead, async (req, res) => {
  try { res.json(await ops.portfolio((sql, p) => query(sql, p))); } catch (e) { opsFail(res, e, 'build the portfolio'); }
});
router.get('/estatenex/holdings/:id', ...gate, fullScopeRead, async (req, res) => {
  try { res.json(await ops.holdingView((sql, p) => query(sql, p), intId(req.params.id))); } catch (e) { opsFail(res, e, 'read the holding'); }
});

// B7 — resale and closing
opsRoute('post', '/estatenex/holdings/:id/disposition', gate, 'prepare the sale', (q, b, req) => ops.createDisposition(q, intId(req.params.id), { by: me(req) }));
opsRoute('post', '/estatenex/dispositions/:id/list-price', gate, 'propose the list price', (q, b, req) =>
  ops.proposeListPrice(q, intId(req.params.id), { listPriceCents: num(b.list_price_cents), by: me(req) }));
opsRoute('post', '/estatenex/dispositions/:id/approve-list-price', [...gate, founderOnly], 'approve the list price', (q, b, req) => ops.approveListPrice(q, intId(req.params.id), { by: me(req) }));
opsRoute('post', '/estatenex/dispositions/:id/listed', gate, 'record the listing', (q, b, req) =>
  ops.markListed(q, intId(req.params.id), { brokerPartnerId: num(b.broker_partner_id), listedOn: b.listed_on, listingDocumentId: num(b.listing_document_id) }));
opsRoute('post', '/estatenex/dispositions/:id/offers', gate, 'record the buyer offer', (q, b, req) =>
  ops.recordBuyerOffer(q, intId(req.params.id), { buyerLabel: b.buyer_label, amountCents: num(b.amount_cents), earnestMoneyCents: num(b.earnest_money_cents),
    financing: b.financing, contingencies: b.contingencies, receivedOn: b.received_on, by: me(req) }));
opsRoute('post', '/estatenex/buyer-offers/:id/decide', [...gate, founderOnly], 'decide the buyer offer', (q, b, req) =>
  ops.decideBuyerOffer(q, intId(req.params.id), { decision: b.decision, note: b.note, by: me(req) }));
opsRoute('post', '/estatenex/buyer-offers/:id/fell-through', gate, 'record the failed contract', (q, b, req) =>
  ops.buyerOfferFellThrough(q, intId(req.params.id), { note: b.note }));
opsRoute('post', '/estatenex/dispositions/:id/close', gate, 'close the sale', (q, b, req) =>
  ops.closeSale(q, intId(req.params.id), { closingDocumentId: num(b.closing_document_id), closedOn: b.closed_on, grossSaleCents: num(b.gross_sale_cents),
    sellingCostsCents: num(b.selling_costs_cents), loanPayoffCents: num(b.loan_payoff_cents), by: me(req) }));

// Merge a duplicate property (an import that missed an existing record) into the record it duplicates.
opsRoute('post', '/estatenex/properties/:id/merge-into', gate, 'merge the duplicate', async (q, b, req) => {
  const from = intId(req.params.id); const into = num(b.into_id);
  if (!from || !Number.isSafeInteger(into) || from === into) throw new ops.OpError('name the property this one duplicates', 400);
  if (!b.reason || String(b.reason).trim().length < 15) throw new ops.OpError('state why they are the same property (at least 15 characters)', 400);
  const [a, t] = [(await q(`SELECT * FROM estatenex_properties WHERE id=$1 FOR UPDATE`, [from])).rows[0], (await q(`SELECT * FROM estatenex_properties WHERE id=$1 FOR UPDATE`, [into])).rows[0]];
  if (!a || !t) throw new ops.OpError('property not found', 404);
  if (a.identity_status === 'merged' || t.identity_status === 'merged') throw new ops.OpError('one of them is already merged');
  if (a.parcel_id && t.parcel_id && a.parcel_id !== t.parcel_id) throw new ops.OpError('different parcel numbers: these are different properties');
  if (a.state !== t.state || a.county !== t.county) throw new ops.OpError('different county: these are different properties');
  for (const tbl of ['estatenex_deals', 'estatenex_property_holdings', 'estatenex_evidence_documents']) {
    if ((await q(`SELECT 1 FROM ${tbl} WHERE property_id=$1 LIMIT 1`, [from])).rows.length) throw new ops.OpError(`the duplicate already has ${tbl.replace('estatenex_', '').replace(/_/g, ' ')}; it cannot be merged automatically`);
  }
  await q(`UPDATE estatenex_source_records SET property_id=$2 WHERE property_id=$1`, [from, into]);
  await q(`UPDATE estatenex_auctions SET property_id=$2 WHERE property_id=$1`, [from, into]);
  const pin = a.parcel_id && !t.parcel_id ? a : null;
  await q(`UPDATE estatenex_properties SET identity_status='merged', merged_into_id=$2, parcel_id=NULL, parcel_id_display=NULL, updated_at=NOW() WHERE id=$1`, [from, into]);
  if (pin) await q(`UPDATE estatenex_properties SET parcel_id=$2, parcel_id_display=$3, updated_at=NOW() WHERE id=$1`, [into, pin.parcel_id, pin.parcel_id_display]);
  await q(`INSERT INTO estatenex_property_events (property_id, event_type, detail, recorded_by) VALUES ($1,'merged',$2,$3)`,
    [into, JSON.stringify({ merged_from: from, reason: String(b.reason).slice(0, 500) }), me(req)]);
  return { merged: from, into, parcel_moved: !!pin };
});

module.exports = router;
module.exports.makeContactsGate = makeContactsGate;
