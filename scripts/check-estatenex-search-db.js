#!/usr/bin/env node
// ── ESTATENEX SIMPLE SEARCH — ON A REAL DATABASE ──────────────────────────────
//
//   node scripts/check-estatenex-search-db.js   exit 0 = every rule holds · 1 = one does not · 3 = not executed
//
// The Find Properties page (10 Dec 2026) filters by price, bedrooms, bathrooms and home type, and sorts by
// newest and lowest price. This runs the REAL inventory query and filter builder, lifted verbatim from
// src/api/estatenex.routes.js, against a migrated database with synthetic properties, and checks each filter
// returns exactly the properties it should — including that an unknown value never matches (a property with
// no bedroom count is not "3+ bedrooms"). Synthetic data only.
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');
const { notExecuted } = require('./lib/pg-cluster');
const { startTlsCluster, stopTlsCluster } = require('./lib/pg-tls-cluster');

const ROOT = path.join(__dirname, '..');
let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { fail++; console.log(`  FAIL  ${m}`); };

function lift() {
  const src = fs.readFileSync(path.join(ROOT, 'src/api/estatenex.routes.js'), 'utf8');
  const grab = (re, what) => { const m = src.match(re); if (!m) throw new Error(`could not locate ${what} in estatenex.routes.js`); return m[0]; };
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext([
    grab(/const INVENTORY_SQL = `[\s\S]*?`;/, 'INVENTORY_SQL'),
    grab(/const HOME_TYPES = \{[\s\S]*?\n\};/, 'HOME_TYPES'),
    grab(/function inventoryFilters\(qs\) \{[\s\S]*?\n\}/, 'inventoryFilters'),
    'globalThis.SQL = INVENTORY_SQL; globalThis.filters = inventoryFilters;',
    // The route's sort map, verbatim, so the table's sort order is the one production runs.
    'globalThis.SORTS = ' + grab(/const sort = (\{[\s\S]*?\})\[req\.query\.sort\]/, 'the sort map').replace(/^const sort = /, '').replace(/\[req\.query\.sort\]$/, '') + ';',
  ].join('\n'), ctx);
  return ctx;
}

async function main() {
  const db = startTlsCluster(55997, 'ensearch-');
  if (!db) notExecuted('no Postgres server available — the search check needs a real cluster');
  const env = { ...process.env, DATABASE_URL: db.url, DATABASE_CA_CERT_FILE: db.ca, JWT_SECRET: 'ensearch-only',
    ADMIN_EMAIL: 'ensearch@example.invalid', ADMIN_PASSWORD: 'EnSearch-Only-91' };
  delete env.MIGRATION_DATABASE_URL;
  try { execFileSync(process.execPath, ['scripts/migrate.js'], { cwd: ROOT, env, encoding: 'utf8', stdio: 'pipe' }); ok('migrated'); }
  catch (e) { bad(`migrate failed: ${String(e.stdout || '').slice(-400)}`); return; }

  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: db.url, ssl: { ca: fs.readFileSync(db.ca, 'utf8'), rejectUnauthorized: true } });
  const one = async (sql, p = []) => (await pool.query(sql, p)).rows[0];
  const { SQL, filters, SORTS } = lift();

  const src = (await one(`INSERT INTO estatenex_sources (key,name,kind,state,county,access_method,access_status)
    VALUES ('fx_search','FX Search','government','IL','Cook','manual','manual_only') RETURNING id`)).id;
  // A: house, 3 bd / 1.5 ba, opening bid $90K, seen first.  B: 2–6 units, 6 bd / 2 ba, asking $150K, seen last.
  // C: no characteristics at all, no price.
  const mk = async (addr, zip, muni, seen) => (await one(`INSERT INTO estatenex_properties (state,county,municipality,zip,normalized_address)
    VALUES ('IL','Cook',$1,$2,$3) RETURNING id`, [muni, zip, addr])).id;
  const A = Number(await mk('1 FX AVE, HOMEWOOD, IL 60430', '60430', 'HOMEWOOD'));
  const B = Number(await mk('2 FX ST, CHICAGO, IL 60632', '60632', 'CHICAGO'));
  const C = Number(await mk('3 FX CT, CHICAGO, IL 60628', '60628', 'CHICAGO'));
  const rec = async (pid, ext, seen) => (await one(`INSERT INTO estatenex_source_records (source_id,property_id,external_id,record_kind,content_sha256,current_payload,first_seen_at)
    VALUES ($1,$2,$3,'auction',repeat('e',64),'{}',$4) RETURNING id`, [src, pid, ext, seen])).id;
  // D: early stage — a recorded foreclosure case, no sheriff sale yet.  E: a sheriff sale already past.
  const D = Number(await mk('4 FX PL, EVANSTON, IL 60201', '60201', 'EVANSTON'));
  const E = Number(await mk('5 FX WAY, EVANSTON, IL 60202', '60202', 'EVANSTON'));
  const rA = await rec(A, 'FX-A', '2026-12-01'); await rec(B, 'FX-B', '2026-12-09'); const rC = await rec(C, 'FX-C', '2026-12-05');
  await rec(D, 'FX-D', '2026-12-07'); const rE = await rec(E, 'FX-E', '2026-11-20');
  await pool.query(`INSERT INTO estatenex_auctions (property_id,source_id,source_record_id,sale_authority,auction_status,scheduled_for)
    VALUES ($1,$2,$3,'sheriff','scheduled','2026-11-01')`, [E, src, rE]);
  await pool.query(`INSERT INTO estatenex_auctions (property_id,source_id,source_record_id,sale_authority,auction_status,scheduled_for,opening_bid,opening_bid_observed_at)
    VALUES ($1,$2,$3,'sheriff','scheduled','2027-01-12',90000,NOW())`, [A, src, rA]);
  await pool.query(`UPDATE estatenex_auctions SET plaintiff='FX MORTGAGE BANK' WHERE property_id=$1`, [A]);
  await pool.query(`INSERT INTO estatenex_auctions (property_id,source_id,source_record_id,sale_authority,auction_status,scheduled_for)
    VALUES ($1,$2,$3,'sheriff','scheduled','2027-02-02')`, [C, src, rC]);
  const fact = (pid, field, num, text) => pool.query(`INSERT INTO estatenex_property_facts (property_id,fact_class,field,value_numeric,value_text,source_id)
    VALUES ($1,'characteristic',$2,$3,$4,$5)`, [pid, field, num, text, src]);
  await fact(A, 'bedrooms', 3); await fact(A, 'full_baths', 1); await fact(A, 'half_baths', 1); await fact(A, 'living_sqft', 1752); await fact(A, 'property_class', null, '203');
  await fact(B, 'bedrooms', 6); await fact(B, 'full_baths', 2); await fact(B, 'living_sqft', 2288); await fact(B, 'property_class', null, '211');
  // B is a listing with an asking price.
  const rB2 = (await one(`INSERT INTO estatenex_source_records (source_id,property_id,external_id,record_kind,content_sha256,current_payload,first_seen_at)
    VALUES ($1,$2,'FX-B-L','listing',repeat('f',64),'{}','2026-12-09') RETURNING id`, [src, B])).id;
  try {
    await pool.query(`INSERT INTO estatenex_listings (property_id,source_id,source_record_id,listing_type,listing_status,asking_price)
      VALUES ($1,$2,$3,'mls','active',150000)`, [B, src, rB2]);
  } catch (e) { bad(`listing fixture: ${e.message}`); return; }

  // C has a recorded lis pendens (a foreclosure case), A has been screened; B has neither.
  await pool.query(`INSERT INTO estatenex_foreclosure_cases (property_id,state,county,case_number,filed_on,lis_pendens_recorded_on,source_id)
    VALUES ($1,'IL','Cook','2026CH99999','2026-11-17','2026-11-30',$2)`, [C, src]);
  await pool.query(`INSERT INTO estatenex_foreclosure_cases (property_id,state,county,case_number,filed_on,source_id)
    VALUES ($1,'IL','Cook','2026CH99998','2026-12-02',$2)`, [D, src]);
  await pool.query(`INSERT INTO estatenex_opportunities (property_id,strategy,score,recommendation,created_by) VALUES ($1,'fix_and_flip',42,'research_further','fx')`, [A]);

  const search = async (qs, sort = 'COALESCE(asking_price, opening_bid) ASC NULLS LAST') => {
    const { where, params } = filters(qs);
    const sql = `SELECT * FROM (${SQL}) i${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY ${sort}, id`;
    return (await pool.query(sql, params)).rows;
  };
  const ids = (rows) => rows.map((r) => Number(r.id));
  const same = (got, want, label) => (JSON.stringify(got) === JSON.stringify(want) ? ok(label) : bad(`${label}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`));

  const all = await search({});
  const a = all.find((r) => Number(r.id) === A);
  same([Number(a.beds), Number(a.full_baths), Number(a.half_baths), Number(a.living_sqft), a.property_class], [3, 1, 1, 1752, '203'], 'characteristics come through on the search row');
  const byId = Object.fromEntries(all.map((r) => [Number(r.id), r]));
  const day = (v) => (v ? new Date(v).toISOString().slice(0, 10) : null);
  same([byId[C].fc_case_number, day(byId[C].fc_lis_pendens_on)], ['2026CH99999', '2026-11-30'], 'foreclosure stage: the case and lis pendens date reach the card');
  same([byId[A].opp_recommendation, Number(byId[A].opp_score)], ['research_further', 42], 'qualification: the screening result reaches the card');
  same([byId[B].opp_recommendation, byId[B].opp_score, byId[B].deal_stage, byId[B].fc_case_number], [null, null, null, null], 'an unscreened property with no case stays unknown — null, never 0');
  same([byId[B].listing_status, byId[A].listing_status], ['active', null], 'market status: a listing is reported, no listing stays unknown');
  same(ids(await search({ max_price: '100000' })), [A], 'max price $100K: only the $90K opening bid (no price never matches)');
  same(ids(await search({ max_price: '200000' })), [A, B], 'max price $200K: opening bid and asking price both count');
  same(ids(await search({ min_beds: '3' })), [A, B], '3+ bedrooms excludes the property with no bedroom count');
  same(ids(await search({ min_beds: '4' })), [B], '4+ bedrooms');
  same(ids(await search({ min_baths: '1.5' })), [A, B], '1.5+ baths counts a half bath as 0.5');
  same(ids(await search({ min_baths: '2' })), [B], '2+ baths');
  same(ids(await search({ home_type: 'house' })), [A], 'home type house = Cook class 203');
  same(ids(await search({ home_type: 'multi_unit' })), [B], 'home type 2–6 units = Cook class 211');
  same(ids(await search({ home_type: 'invented' })), [A, B, C, D, E], 'an unknown home type is ignored, not a filter that empties the page');
  same(ids(await search({ q: 'homewood' })), [A], 'search by city');
  same(ids(await search({ q: '60632' })), [B], 'search by ZIP');
  same(ids(await search({}, SORTS.newest)), [B, D, C, A, E], 'newest discovery first (the route\'s own sort)');
  same(ids(await search({ acquisition: 'early' })), [D], 'early stage: a filing with no sheriff sale listed yet (C has a sale, so it is an auction)');
  same(ids(await search({ acquisition: 'auction' }, SORTS.auction)), [A, C, E], 'auctions: upcoming soonest first, a past sale last');
  same(ids(await search({}, SORTS.auction)), [A, C, B, D, E], 'upcoming, then undated, then past');
  same([byId[A].plaintiff, byId[B].plaintiff], ['FX MORTGAGE BANK', null], 'plaintiff reaches the table; none stays blank');
  // Location: E is moved to Lake County so a county search has something to tell apart.
  await pool.query(`UPDATE estatenex_properties SET county='Lake' WHERE id=$1`, [E]);
  same(ids(await search({ q: 'lake county' })), [E], 'search "lake county" finds the Lake County property');
  same(ids(await search({ q: 'Cook County, IL' })), [A, B, C, D], 'search "Cook County, IL" finds every Cook property');
  same(ids(await search({ q: 'lake' })), [E], 'a bare county name works too');
  same(ids(await search({ county: 'Lake' })), [E], 'county filter');
  same(ids(await search({ zip: '60632' })), [B], 'ZIP filter');
  same(ids(await search({ municipality: 'evanston' })), [D, E], 'city filter');
  await pool.end();
}

main().finally(() => stopTlsCluster()).then(() => {
  console.log(fail ? `FAIL — ${fail} check(s) failed` : 'PASS — the simple search filters return exactly what they should');
  process.exit(fail ? 1 : 0);
}).catch((e) => { console.error(`FAIL: ${e.stack || e.message}`); process.exit(1); });
