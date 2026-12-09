#!/usr/bin/env node
// ── RENTCAST FREE-TIER PILOT: seven Gurnee properties (evaluation only) ────────
//
// Runs on the founder's Mac, never in production. Reads the API key from the environment
// (RENTCAST_API_KEY), never from a file or argument, and never prints it.
//
//   read -s RENTCAST_API_KEY && export RENTCAST_API_KEY
//   node rentcast-pilot.js            # 28 requests: 4 per property
//   node rentcast-pilot.js --recheck  # 7 requests: active listings again, for freshness
//
// Raw responses are saved to ~/estatenex-rentcast-pilot/ for review; nothing is written to EstateNex.
// The report compares RentCast's characteristics with the Lake County tax-parcel record (looked up
// 9 Dec 2026) and states, per property, what RentCast actually returned — no field is assumed.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const KEY = process.env.RENTCAST_API_KEY;
if (!KEY) { console.error('Set RENTCAST_API_KEY first (read -s RENTCAST_API_KEY && export RENTCAST_API_KEY)'); process.exit(2); }
const BASE = 'https://api.rentcast.io/v1';
const OUT = path.join(os.homedir(), 'estatenex-rentcast-pilot');
const BUDGET = 50; // free Developer plan, per month
fs.mkdirSync(OUT, { recursive: true });

// County record, Lake County tax-parcel layer, 9 Dec 2026 (unverified source data).
const PROPS = [
  { address: '41 S Oplaine Rd, Gurnee, IL 60031', pin: '0723409031', sqft: 1444, built: 1941, sale: [200000, '2008-03-26'] },
  { address: '450 Tanglewood Dr, Gurnee, IL 60031', pin: '0726205062', sqft: 1896, built: 1983, sale: [275000, '2018-05-18'] },
  { address: '4421 Country Trl, Gurnee, IL 60031', pin: '0726207008', sqft: 1779, built: 1979, sale: [262000, '2017-07-19'] },
  { address: '6253 Crossland Blvd, Gurnee, IL 60031', pin: '0728308006', sqft: 1529, built: 1992, sale: [null, null] },
  { address: '4385 W Lawn Ave, Gurnee, IL 60031', pin: '0726412002', sqft: 1696, built: 1977, sale: [null, null] },
  { address: '1896 Windsor Ct, Gurnee, IL 60031', pin: '0709405049', sqft: 1432, built: 1989, sale: [190800, '2022-09-21'] },
  { address: '34261 N Homestead Rd, Gurnee, IL 60031', pin: '0720301137', sqft: 1642, built: 1994, sale: [201500, '2020-01-30'] },
];

let used = 0;
async function call(endpoint, params, tag) {
  if (used >= BUDGET) throw new Error('request budget reached — stopping');
  used += 1;
  const url = `${BASE}${endpoint}?${new URLSearchParams(params)}`;
  const t0 = Date.now();
  const r = await fetch(url, { headers: { Accept: 'application/json', 'X-Api-Key': KEY } });
  const body = await r.json().catch(() => null);
  if (r.status === 401 || r.status === 403) {
    fs.writeFileSync(path.join(OUT, `${tag}.json`), JSON.stringify({ status: r.status, at: new Date().toISOString(), body }, null, 2));
    throw new Error(`RentCast refused the key (HTTP ${r.status}): ${body && (body.message || body.error) || 'no message'} — check the key and that an API plan is selected`);
  }
  fs.writeFileSync(path.join(OUT, `${tag}.json`), JSON.stringify({ status: r.status, ms: Date.now() - t0, at: new Date().toISOString(), body }, null, 2));
  await new Promise((z) => setTimeout(z, 300));
  // Only a 2xx response is data; an error body must never be read as a record.
  return { status: r.status, body: r.ok ? body : null };
}
const first = (b) => (Array.isArray(b) ? b[0] : b) || null;
const has = (v) => v !== undefined && v !== null && v !== '';

(async () => {
  const recheck = process.argv.includes('--recheck');
  const rows = [];
  for (const [i, p] of PROPS.entries()) {
    const tag = `p${i + 1}`;
    const active = await call('/listings/sale', { address: p.address, status: 'Active', limit: 5 }, `${tag}-listing-active${recheck ? '-recheck' : ''}`);
    if (recheck) { const l = first(active.body); rows.push({ address: p.address, status: l ? l.status : 'no active listing', price: l && l.price, lastSeen: l && l.lastSeenDate }); continue; }
    const inactive = await call('/listings/sale', { address: p.address, status: 'Inactive', limit: 5 }, `${tag}-listing-inactive`);
    const rec = await call('/properties', { address: p.address }, `${tag}-property`);
    const avm = await call('/avm/value', { address: p.address, compCount: 10 }, `${tag}-avm`);
    const l = first(active.body) || first(inactive.body); const pr = first(rec.body); const v = avm.body || {};
    rows.push({
      address: p.address,
      listing_found: !!l, listing_status: l ? l.status : null, listing_type: l ? l.listingType : null, price: l ? l.price : null,
      listed: l ? l.listedDate : null, removed: l ? l.removedDate : null, dom: l ? l.daysOnMarket : null, last_seen: l ? l.lastSeenDate : null,
      history_events: l && l.history ? Object.keys(l.history).length : 0, broker: l && l.listingOffice ? l.listingOffice.name : null,
      record_found: !!pr, sqft_match: pr && has(pr.squareFootage) ? Math.abs(pr.squareFootage - p.sqft) <= p.sqft * 0.05 : null,
      built_match: pr && has(pr.yearBuilt) ? pr.yearBuilt === p.built : null,
      sale_history: pr && pr.history ? Object.keys(pr.history).length : 0,
      avm: has(v.price) ? v.price : null, avm_range: has(v.priceRangeLow) ? `${v.priceRangeLow}-${v.priceRangeHigh}` : null,
      avm_comps: Array.isArray(v.comparables) ? v.comparables.length : 0,
      statuses: [active.status, inactive.status, rec.status, avm.status].join('/'),
    });
  }
  const report = { run_at: new Date().toISOString(), requests_used: used, budget: BUDGET, rows,
    notes: ['RentCast statuses are Active/Inactive only; there is no contingent or pending value (per its listing schema).',
      'listingType values are Standard, New Construction, Foreclosure, Short Sale; there is no REO value or remarks/condition field.'] };
  fs.writeFileSync(path.join(OUT, recheck ? 'report-recheck.json' : 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  console.log(`\nrequests used: ${used} of ${BUDGET}; raw responses in ${OUT}`);
  process.exit(0);
})().catch((e) => { console.error(`pilot stopped: ${e.message} (requests used: ${used})`); process.exit(1); });
