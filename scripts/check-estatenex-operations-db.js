#!/usr/bin/env node
// ── ESTATENEX OPERATIONS, END TO END: ACQUISITION → RENOVATION → RESALE → ACTUAL PROFIT ─────────────
//   node scripts/check-estatenex-operations-db.js   exit 0 = every rule holds · 1 = one does not · 3 = not executed
//
// Final End-to-End Development Authorization (14 Dec 2026). The REAL server.js against a REAL, fully migrated,
// THROWAWAY database, through the HTTP API only:
//
//   A  research operations: associate submits own assigned milestone with evidence; independent review
//   B  a negotiated purchase closed (the route check-estatenex-lifecycle-db.js proves stage by stage)
//   C  partners: vetting, engagement proposed by an administrator and approved by the founder
//   D  renovation: founder-approved budget, spending inside it, overrun refused, change orders rejected and
//      approved, inspections and photographs, completion only with a passed inspection and after photos
//   E  ledger: evidence on every entry, wrong property refused, reversal once, append-only
//   F  resale: list price and accepted offer approved by the founder, broker engagement, contract falls through,
//      closing only on the closing statement
//   G  actual profit reconciliation: every figure recomputed here from the entries and compared
//   H  the judicial-sale route: bid within the sheriff-sale underwriting, founder approval, the auction-bid gate,
//      won bid within the maximum, deposit, confirmation, deed, close; a lost auction re-planned
//   I  duplicate handling: a misspelled city no longer creates a duplicate; a duplicate is merged
//   J  roles: associate, other products and no grant reach none of the new writes
//
// Nothing here touches anything but the cluster it starts. Jurisdiction gates disabled in production are opened
// ONLY in this throwaway database, and only where the scenario needs them; each opening is stated.
'use strict';

const path = require('path');
const http = require('http');
const { execFileSync, spawn } = require('child_process');
const { notExecuted } = require('./lib/pg-cluster');
const { startTlsCluster, stopTlsCluster } = require('./lib/pg-tls-cluster');

const ROOT = path.join(__dirname, '..');
const PG_PORT = 55997;
const APP_PORT = 39997;
const JWT_SECRET = 'operations-check-only';
let fail = 0; let passed = 0;
const ok = (m) => { passed++; console.log(`  ok    ${m}`); };
const bad = (m) => { fail++; console.log(`  FAIL  ${m}`); };
const D = (d) => Math.round(d * 100);

function request(method, pathname, token, body, { raw = null, contentType = null } = {}) {
  return new Promise((resolve) => {
    const data = raw || (body !== undefined ? Buffer.from(JSON.stringify(body)) : null);
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (data) { headers['Content-Type'] = contentType || 'application/json'; headers['Content-Length'] = data.length; }
    const req = http.request({ host: '127.0.0.1', port: APP_PORT, path: pathname, method, headers }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch (_) {} resolve({ status: res.statusCode, json, body: b }); });
    });
    req.on('error', () => resolve({ status: 0, json: null, body: '' }));
    req.setTimeout(20000, () => { req.destroy(); resolve({ status: 0, json: null, body: 'timeout' }); });
    if (data) req.write(data);
    req.end();
  });
}
async function startApp(env) {
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...env, PORT: String(APP_PORT), PRODUCT_BOUNDARY_MODE: 'shadow', PERMISSIONS_ENFORCE_ROLES: 'estatenex_team' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 60; i++) { await new Promise((r) => setTimeout(r, 500)); if ((await request('GET', '/health')).status === 200) return { child }; }
  child.kill('SIGKILL'); throw new Error(`server did not come up:\n${log.slice(-1500)}`);
}
function expect(label, r, want) {
  const set = Array.isArray(want) ? want : [want];
  if (set.includes(r.status)) ok(`${label} → ${r.status}`);
  else bad(`${label} → ${r.status}, expected ${set.join(' or ')} ${r.body ? `(${String(r.body).slice(0, 240)})` : ''}`);
  return r;
}
const refused = (r) => r.status === 401 || r.status === 403 || r.status === 404;
const eq = (label, got, want) => (got === want ? ok(`${label} = ${want}`) : bad(`${label}: got ${got}, expected ${want}`));

async function exercise(query) {
  const jwt = require('jsonwebtoken');
  const u = {};
  for (const [k, role, products] of [['founder', 'super_admin', []], ['admin', 'admin', ['estatenex']], ['admin2', 'admin', ['estatenex']],
    ['assoc', 'estatenex_team', ['estatenex']], ['assoc2', 'estatenex_team', ['estatenex']], ['nogrant', 'estatenex_team', []], ['sales', 'sales_team', ['abiozen', 'internal']]]) {
    const id = `fx-ops-${k}`;
    await query(`INSERT INTO users (id, email, name, role, is_active) VALUES ($1,$2,$3,$4,1)`, [id, `${id}@example.invalid`, `FX ${k}`, role]);
    for (const p of products) await query(`INSERT INTO user_products (user_id, product) VALUES ($1,$2)`, [id, p]);
    u[k] = { id, token: jwt.sign({ id, email: `${id}@example.invalid`, role }, JWT_SECRET, { expiresIn: '30m' }) };
  }
  const A = u.admin.token; const A2 = u.admin2.token; const F = u.founder.token; const T = u.assoc.token;
  const one = async (sql, p) => (await query(sql, p)).rows[0];
  await query(`INSERT INTO estatenex_sources (key,name,kind,state,county,access_method,access_status,base_url)
               VALUES ('fx_sheriff','FX Sheriff list','court_officer','IL','Lake','manual','manual_only','https://sales.example.invalid/')`);
  const csv = 'source_url,observed_on,address,city,zip,pin,case_number,sheriff_number,sale_date,status\n'
    + 'https://sales.example.invalid/1,2026-12-14,101 FIXTURE LN,WAUKEGAN,60085,08-20-408-901,26FC901,FX1,2027-03-23,scheduled\n'
    + 'https://sales.example.invalid/2,2026-12-14,202 FIXTURE LN,WAUKEGAN,60085,08-20-408-902,26FC902,FX2,2027-03-23,scheduled\n'
    + 'https://sales.example.invalid/3,2026-12-14,303 FIXTURE LN,WAUKEGAN,60085,08-20-408-903,26FC903,FX3,2027-03-23,scheduled\n';
  expect('setup: import three properties', await request('POST', '/api/estatenex/imports/auctions', A, { source_key: 'fx_sheriff', csv, filename: 'fx.csv' }), 200);
  const pidOf = async (n) => Number((await one(`SELECT id FROM estatenex_properties WHERE normalized_address LIKE $1`, [`${n} FIXTURE LN%`])).id);
  const P1 = await pidOf(101); const P2 = await pidOf(202); const P3 = await pidOf(303);
  const pdf = (t) => Buffer.from(`%PDF-1.4 FX ${t}\n`);
  let docSeq = 0;
  const up = async (pid, kind, who = A, extra = kind === 'recorded_deed' ? '&recording_date=2027-01-15' : '') => {
    const r = await request('POST', `/api/estatenex/properties/${pid}/documents?kind=${kind}&mime_type=application/pdf&source_key=company_transaction_records&obtained_via=received_from_counterparty&filename=fx-${kind}-${++docSeq}.pdf&document_ref=FX-${docSeq}${extra}`,
      who, undefined, { raw: pdf(`${kind}-${docSeq}`), contentType: 'application/octet-stream' });
    if (r.status !== 200) bad(`upload ${kind} on ${pid} → ${r.status} ${r.body.slice(0, 160)}`);
    return r.json && r.json.id;
  };
  const post = (p, body, who = A) => request('POST', `/api/estatenex${p}`, who, body);
  await query(`UPDATE estatenex_jurisdiction_gates SET status='allowed', basis='FX: throwaway database only', decided_by='fx', counsel_ref='FX-COUNSEL' WHERE jurisdiction='IL' AND activity IN ('seller_outreach','purchase_contract')`);
  ok('setup: (throwaway database only) Illinois outreach and purchase-contract gates opened; the auction-bid gate stays disabled until section H');
  const ent = (await post('/legal-entities', { legal_name: 'FX Holdings LLC', entity_type: 'llc', formation_state: 'IL' })).json;
  await post(`/legal-entities/${ent.id}/activate`, {}, F);

  const approve = async (dealId, action) => {
    const r = await post(`/deals/${dealId}/approvals`, { action });
    if (r.status !== 200) { bad(`approval request ${action} → ${r.status} ${r.body.slice(0, 160)}`); return; }
    const d = await post(`/approvals/${r.json.id}/decide`, { decision: 'approved' }, F);
    if (d.status !== 200) bad(`approval decide ${action} → ${d.status} ${d.body.slice(0, 160)}`);
  };
  const mv = async (dealId, to, want = 200, reason) => { const r = await post(`/deals/${dealId}/transition`, { to, reason }); if (r.status !== want) bad(`move ${dealId} → ${to}: ${r.status} ${r.body.slice(0, 200)}`); return r; };
  const toCompliance = async (pid) => {
    const deal = (await post('/deals', { property_id: pid, strategy: 'fix_and_flip' })).json;
    for (const s of ['ownership_research', 'owner_verified', 'contact_verification', 'underwriting']) await mv(deal.id, s);
    return deal.id;
  };
  const underwriteListed = (pid) => post(`/properties/${pid}/underwriting`, { inputs: { arv: { conservative_cents: D(215000), base_cents: D(230000), optimistic_cents: D(245000) },
    renovation: { tier: 'light' }, capital: { available_cents: D(200000), protected_reserve_cents: D(40000), confirmed: true } } });

  // ── A. research operations ─────────────────────────────────────────────────────────────
  console.log('\n── A. research operations: associate submission, independent review');
  await underwriteListed(P1);
  const d1 = await toCompliance(P1);
  await mv(d1, 'compliance_review');
  const insp = expect('A1 administrator assigns the inspection milestone to the associate', await post(`/deals/${d1}/milestones`, { kind: 'inspection', assigned_to: u.assoc.id }), 200).json;
  const otherTask = (await post('/research-tasks', { property_id: P1, task_type: 'title_search', title: 'FX title search', assigned_to: u.assoc2.id })).json;
  const wrongDoc = await up(P1, 'tax_bill', T);
  if (wrongDoc) ok('A2 the associate uploads evidence on the assigned property');
  expect('A3 submitting a milestone with the wrong kind of document is refused', await post(`/research-tasks/${insp.id}/submit`, { evidence_document_id: wrongDoc }, T), 409);
  expect('A4 submitting a milestone without a document is refused', await post(`/research-tasks/${insp.id}/submit`, { note: 'inspection done, report to follow' }, T), 400);
  const reportDoc = await up(P1, 'inspection_report', T);
  expect('A5 the associate submits the inspection with its report', await post(`/research-tasks/${insp.id}/submit`, { evidence_document_id: reportDoc, note: 'FX roof and HVAC fine' }, T), 200);
  expect('A6 …and cannot submit it twice', await post(`/research-tasks/${insp.id}/submit`, { evidence_document_id: reportDoc }, T), 409);
  expect('A7 the associate cannot submit someone else\'s task', await post(`/research-tasks/${otherTask.id}/submit`, { note: 'FX not my task at all here' }, T), 404);
  expect('A8 the associate cannot review a submission', await post(`/research-tasks/${insp.id}/review`, { decision: 'approve' }, T), 403);
  expect('A9 the associate cannot complete or waive a milestone directly', await post(`/deals/${d1}/milestones/${insp.id}/complete`, { waive_reason: 'FX the associate tries to waive this' }, T), 403);
  expect('A10 returning a submission without saying what to fix is refused', await post(`/research-tasks/${insp.id}/review`, { decision: 'return' }, A2), 400);
  expect('A11 a supervisor returns it with a note', await post(`/research-tasks/${insp.id}/review`, { decision: 'return', note: 'FX add the HVAC page' }, A2), 200);
  const report2 = await up(P1, 'inspection_report', T);
  expect('A12 the associate resubmits', await post(`/research-tasks/${insp.id}/submit`, { evidence_document_id: report2 }, T), 200);
  expect('A13 a supervisor approves', await post(`/research-tasks/${insp.id}/review`, { decision: 'approve', note: 'FX ok' }, A2), 200);
  const it = await one(`SELECT status, review_status, submitted_by, reviewed_by FROM estatenex_research_tasks WHERE id=$1`, [insp.id]);
  if (it.status === 'done' && it.review_status === 'approved' && it.submitted_by === u.assoc.id && it.reviewed_by === u.admin2.id) ok('A14 the milestone is done, submitted by the associate and approved by another person');
  else bad(`A14 ${JSON.stringify(it)}`);
  const own = (await post('/research-tasks', { property_id: P1, task_type: 'site_visit', title: 'FX admin own task' })).json;
  await post(`/research-tasks/${own.id}/submit`, { note: 'FX visited, vacant and secured' });
  expect('A15 an administrator cannot approve their own submission', await post(`/research-tasks/${own.id}/review`, { decision: 'approve' }), 403);
  const selfDb = await query(`UPDATE estatenex_research_tasks SET review_status='approved', reviewed_by=submitted_by, reviewed_at=NOW() WHERE id=$1`, [own.id]).then(() => 'changed', (e) => e.code);
  eq('A16 the database refuses a self-review too (code)', selfDb, '23514');
  const m = expect('A17 research metrics', await request('GET', '/api/estatenex/research-ops/metrics', A), 200).json;
  if (m && m.people.some((p) => p.user_id === u.assoc.id)) ok('A18 metrics count the associate\'s work'); else bad('A18 metrics');
  expect('A19 the associate cannot read the metrics', await request('GET', '/api/estatenex/research-ops/metrics', T), 403);
  const q1 = expect('A20 the associate\'s work queue', await request('GET', '/api/estatenex/work-queue', T), 200).json;
  if (q1 && Array.isArray(q1.review) && q1.review.length === 0) ok('A21 the associate sees no review queue'); else bad('A21 review queue leaked');

  // ── B. close the negotiated purchase of P1 ─────────────────────────────────────────────
  console.log('\n── B. negotiated purchase of property 1 (stage rules proved in the lifecycle check)');
  await post(`/deals/${d1}/compliance-reviews`, { counsel_ref: 'FX-COUNSEL-1' }, F);
  await approve(d1, 'enter:outreach_approved'); await mv(d1, 'outreach_approved'); await mv(d1, 'contacted'); await mv(d1, 'interested_seller');
  const uw1 = (await one(`SELECT result FROM estatenex_offer_analyses WHERE property_id=$1 ORDER BY id DESC LIMIT 1`, [P1])).result;
  const price1 = Math.min(uw1.ceilings.recommended_ceiling_cents, D(90000));
  await request('PUT', `/api/estatenex/deals/${d1}/terms`, A, { offer: { amount_cents: price1, earnest_money_cents: D(2000), closing_days: 30 } });
  await mv(d1, 'offer_prepared'); await approve(d1, 'enter:offer_approved'); await mv(d1, 'offer_approved'); await mv(d1, 'negotiation');
  const ms = async (deal, kind) => (await post(`/deals/${deal}/milestones`, { kind })).json;
  const done = async (deal, tid, kind) => { const r = await post(`/deals/${deal}/milestones/${tid}/complete`, { evidence_document_id: await up(P1, kind) }); if (r.status !== 200) bad(`complete ${kind} → ${r.status} ${r.body.slice(0, 160)}`); };
  await done(d1, (await ms(d1, 'purchase_agreement')).id, 'purchase_agreement');
  await done(d1, (await ms(d1, 'earnest_money')).id, 'escrow_receipt');
  await mv(d1, 'under_contract');
  { // committed capital: an approved offer under contract is counted once, whatever the shortlist filter
    const R = require('../src/lib/estatenex/readiness'); const qq = (sql, p) => require('../src/lib/db').query(sql, p);
    const c0 = await R.committedCapital(qq);
    if (c0.open_deals >= 1 && c0.open_offer_cents >= price1 && c0.total_cents === c0.deployed_cents + c0.renovation_remaining_cents + c0.open_offer_cents) ok('P0a the offer on a deal under contract is committed capital, and the total is the sum of its parts');
    else bad(`P0a committed ${JSON.stringify(c0)}`);
    const cap = { capital_cents: D(400000), reserve_cents: D(40000), confirmed_by: 'FX founder', confirmed_on: '2026-12-29' };
    const fr = [];
    for (const f of [{}, { county: 'Cook' }, { county: 'Lake' }, { channel: 'judicial_sale' }, { city: 'Nowhere' }]) fr.push((await R.inquiryCandidates(qq, { today: '2026-12-29', capital: cap, ...f })).portfolio.free_cash_cents);
    if (fr.every((x) => x === D(400000) - D(40000) - c0.total_cents)) ok('P0b free capital = capital − reserve − all committed cash, identical under every filter');
    else bad(`P0b free cash by filter ${JSON.stringify(fr)} vs ${D(400000) - D(40000) - c0.total_cents}`);
  }
  await mv(d1, 'title_payoff_verification');
  await done(d1, (await ms(d1, 'title_commitment')).id, 'title_commitment');
  await done(d1, (await ms(d1, 'payoff_verification')).id, 'payoff_statement');
  await mv(d1, 'financing_or_buyer');
  await post(`/deals/${d1}/milestones/${(await ms(d1, 'financing_commitment')).id}/complete`, { waive_reason: 'FX all-cash purchase from confirmed capital' });
  const amend = (await post(`/deals/${d1}/approvals`, { action: 'amend' })).json; await post(`/approvals/${amend.id}/decide`, { decision: 'approved' }, F);
  await request('PUT', `/api/estatenex/deals/${d1}/terms`, A, { acquiring_entity_id: ent.id });
  await approve(d1, 'enter:closing_approved'); await mv(d1, 'closing_approved');
  await done(d1, (await ms(d1, 'closing_statement')).id, 'closing_statement');
  await done(d1, (await ms(d1, 'deed_recorded')).id, 'recorded_deed');
  expect('B1 property 1 closed', await mv(d1, 'closed'), 200);
  const H1 = Number((await one(`SELECT id FROM estatenex_property_holdings WHERE deal_id=$1`, [d1])).id);

  // ── C. partners ────────────────────────────────────────────────────────────────────────
  console.log('\n── C. partners: vetting and founder-approved engagement');
  const mk = async (category, name) => (await post('/partners', { category, name, organization: 'FX Org', service_area: 'Lake County' })).json.id;
  const gc = await mk('general_contractor', 'FX Builders'); const broker = await mk('broker', 'FX Realty'); const buyerP = await mk('investor_buyer', 'FX Investor');
  ok('C1 contractor, broker and investor-buyer partners recorded (investor_buyer is a new category)');
  expect('C2 an unvetted partner cannot be proposed for work', await post('/partner-assignments', { partner_id: gc, holding_id: H1, role: 'general contractor', scope: 'FX rehab' }), 409);
  expect('C3 vetting the contractor with its licence check', await post(`/partners/${gc}/status`, { status: 'approved', evaluation: { experience: 'FX 40 flips', references: 'FX two checked' }, license_type: 'IL contractor', license_number: 'FX-1', license_verified_on: '2026-12-14', license_verification_source: 'FX licence lookup' }), 200);
  await post(`/partners/${broker}/status`, { status: 'approved', evaluation: { experience: 'FX investor listings' }, license_type: 'IL broker', license_number: 'FX-2', license_verified_on: '2026-12-14', license_verification_source: 'FX IDFPR' });
  const ga = expect('C4 administrator proposes the contractor on the holding', await post('/partner-assignments', { partner_id: gc, holding_id: H1, role: 'general contractor', scope: 'FX kitchen, floors, paint', fee_terms: 'fixed price per line' }), 200).json;
  expect('C5 an administrator cannot approve an engagement', await post(`/partner-assignments/${ga.id}/decide`, { decision: 'approved' }, A2), 403);
  expect('C6 the founder approves it', await post(`/partner-assignments/${ga.id}/decide`, { decision: 'approved' }, F), 200);
  const own2 = (await post('/partner-assignments', { partner_id: broker, holding_id: H1, role: 'listing broker', scope: 'FX listing' }, F)).json;
  expect('C7 the founder cannot approve an engagement he proposed', await post(`/partner-assignments/${own2.id}/decide`, { decision: 'approved' }, F), 409);
  const ba = (await post('/partner-assignments', { partner_id: broker, holding_id: H1, role: 'listing broker', scope: 'FX listing and sale' })).json;
  await post(`/partner-assignments/${ba.id}/decide`, { decision: 'approved' }, F);
  expect('C8 engaged after approval', await post(`/partner-assignments/${ga.id}/status`, { status: 'engaged' }), 200);

  // ── D. renovation ─────────────────────────────────────────────────────────────────────
  console.log('\n── D. renovation: budget, overrun, change orders, inspection, completion');
  expect('D1 a project needs budget lines', await post(`/holdings/${H1}/renovation`, { lines: [] }), 400);
  const pr = expect('D2 project with three lines', await post(`/holdings/${H1}/renovation`, { lines: [
    { category: 'kitchen', description: 'cabinets and counters', budget_cents: D(12000), partner_id: gc },
    { category: 'flooring', description: 'LVP throughout', budget_cents: D(8000), partner_id: gc },
    { category: 'paint', description: 'interior paint', budget_cents: D(4000) }] }), 200).json;
  expect('D3 a second live project on the same holding is refused', await post(`/holdings/${H1}/renovation`, { lines: [{ category: 'roof', description: 'x', budget_cents: 1 }] }), 409);
  const pv = async () => (await request('GET', `/api/estatenex/holdings/${H1}`, A)).json;
  const lineId = async (cat) => (await pv()).renovation.lines.find((l) => l.category === cat).id;
  const kitchen = await lineId('kitchen'); const flooring = await lineId('flooring');
  const inv = async () => up(P1, 'invoice');
  const spend = (line, dollars, date = '2027-02-01') => inv().then((doc) => post('/ledger', { property_id: P1, holding_id: H1, category: 'renovation', renovation_line_id: line, amount_cents: D(dollars), occurred_on: date, description: 'FX contractor invoice', evidence_document_id: doc }));
  expect('D4 spending before the budget is approved is refused', await spend(kitchen, 1000), 409);
  expect('D5 an administrator cannot approve the budget', await post(`/renovation/${pr.id}/approve-budget`, {}, A2), 403);
  expect('D6 the founder approves the $24,000 budget', await post(`/renovation/${pr.id}/approve-budget`, {}, F), 200);
  expect('D7 a line added outside a change order after approval is refused', await post(`/renovation/${pr.id}/lines`, { category: 'roof', description: 'FX', budget_cents: D(5000) }), 409);
  const dbLine = await query(`UPDATE estatenex_renovation_lines SET budget_cents = budget_cents + 500000 WHERE id=$1`, [kitchen]).then(() => 'changed', (e) => e.code);
  eq('D8 raising an approved line directly in the database is refused (code)', dbLine, '23514');
  expect('D9 kitchen invoice $7,000 within budget', await spend(kitchen, 7000), 200);
  const over = expect('D10 a further $6,000 would overrun the $12,000 kitchen line — refused', await spend(kitchen, 6000), 409);
  if (/over budget/.test(over.body)) ok('D11 the refusal says the line is over budget and needs a change order'); else bad(`D11 ${over.body.slice(0, 200)}`);
  expect('D12 a change order needs a real reason', await post(`/renovation/${pr.id}/change-orders`, { line_id: kitchen, amount_cents: D(3000), description: 'FX', reason: 'short' }), [400, 409]);
  const co1 = expect('D13 change order +$3,000 on the kitchen requested', await post(`/renovation/${pr.id}/change-orders`, { line_id: kitchen, amount_cents: D(3000), description: 'FX rotten subfloor under sink', reason: 'FX found water damage behind the cabinets' }), 200).json;
  expect('D14 the requester cannot decide it (and an administrator cannot at all)', await post(`/change-orders/${co1.id}/decide`, { decision: 'approved' }, A), 403);
  expect('D15 the founder rejects it', await post(`/change-orders/${co1.id}/decide`, { decision: 'rejected', note: 'FX get a second quote' }, F), 200);
  expect('D16 a decided change order cannot be decided again', await post(`/change-orders/${co1.id}/decide`, { decision: 'approved' }, F), 409);
  expect('D17 the overrun is still refused after the rejection', await spend(kitchen, 6000), 409);
  const co2 = (await post(`/renovation/${pr.id}/change-orders`, { line_id: kitchen, amount_cents: D(2500), description: 'FX subfloor repair (second quote)', reason: 'FX water damage, second quote lower', evidence_document_id: await up(P1, 'contractor_quote') })).json;
  expect('D18 the founder approves the second change order (+$2,500)', await post(`/change-orders/${co2.id}/decide`, { decision: 'approved' }, F), 200);
  expect('D19 kitchen $5,000 more now fits (7,000 + 5,000 ≤ 14,500)', await spend(kitchen, 5000, '2027-02-15'), 200);
  const co3 = (await post(`/renovation/${pr.id}/change-orders`, { new_line_category: 'electrical', amount_cents: D(1500), description: 'FX GFCI outlets', reason: 'FX inspector required GFCI in kitchen' })).json;
  await post(`/change-orders/${co3.id}/decide`, { decision: 'approved' }, F);
  const elec = await lineId('electrical');
  expect('D20 a change order adds a new line, and spending on it works', await spend(elec, 1500, '2027-02-20'), 200);
  const Rr = require('../src/lib/estatenex/readiness'); const qr = (sql, p) => require('../src/lib/db').query(sql, p);
  const cb = await Rr.committedCapital(qr);
  expect('D21 flooring $8,000 exactly at budget', await spend(flooring, 8000, '2027-02-20'), 200);
  { const ca = await Rr.committedCapital(qr);
    if (ca.deployed_cents - cb.deployed_cents === D(8000) && cb.renovation_remaining_cents - ca.renovation_remaining_cents === D(8000) && ca.total_cents === cb.total_cents && cb.renovation_remaining_cents > 0)
      ok('P0c spending $8,000 within an approved budget moves it from "renovation remaining" to "deployed"; total committed unchanged (no double count)');
    else bad(`P0c before ${JSON.stringify(cb)} after ${JSON.stringify(ca)}`); }
  expect('D22 an inspection without its report is refused', await post(`/renovation/${pr.id}/events`, { kind: 'inspection', title: 'FX final', result: 'pass' }), 400);
  expect('D23 a before photo with the photo', await post(`/renovation/${pr.id}/events`, { kind: 'before_photo', title: 'FX kitchen before', evidence_document_id: await up(P1, 'photo') }), 200);
  expect('D24 start work', await post(`/renovation/${pr.id}/status`, { status: 'active' }), 200);
  expect('D25 completing without inspection or after photos is refused', await post(`/renovation/${pr.id}/status`, { status: 'complete' }), 409);
  expect('D26 the sale cannot be prepared while the renovation is open', await post(`/holdings/${H1}/disposition`, {}), 409);
  await post(`/renovation/${pr.id}/events`, { kind: 'inspection', title: 'FX final inspection', result: 'fail', evidence_document_id: await up(P1, 'inspection_report') });
  await post(`/renovation/${pr.id}/events`, { kind: 'after_photo', title: 'FX kitchen after', evidence_document_id: await up(P1, 'photo') });
  expect('D27 a failed final inspection does not complete it', await post(`/renovation/${pr.id}/status`, { status: 'complete' }), 409);
  await post(`/renovation/${pr.id}/events`, { kind: 'inspection', title: 'FX re-inspection', result: 'pass', evidence_document_id: await up(P1, 'inspection_report') });
  expect('D27b a reduction below what was spent on a line is refused', await post(`/renovation/${pr.id}/change-orders`, { line_id: flooring, amount_cents: D(-500), description: 'FX credit', reason: 'FX contractor credit for delay' }), 409);
  const paint = await lineId('paint');
  const pending = (await post(`/renovation/${pr.id}/change-orders`, { line_id: paint, amount_cents: D(-500), description: 'FX paint credit', reason: 'FX fewer rooms painted than scoped' })).json;
  expect('D28 completion waits for a pending change order', await post(`/renovation/${pr.id}/status`, { status: 'complete' }), 409);
  await post(`/change-orders/${pending.id}/decide`, { decision: 'approved' }, F);
  expect('D29 complete', await post(`/renovation/${pr.id}/status`, { status: 'complete' }), 200);
  const evDel = await query(`DELETE FROM estatenex_renovation_events WHERE project_id=$1`, [pr.id]).then(() => 'deleted', (e) => e.code);
  eq('D30 renovation events are append-only (code)', evDel, '23514');
  const rv = (await pv()).renovation;
  eq('D31 current budget (24,000 + 2,500 + 1,500 − 500)', rv.totals.current_budget_cents, D(27500));
  eq('D32 renovation spent', rv.totals.actual_cents, D(21500));
  eq('D33 original approved budget', rv.totals.original_budget_cents, D(24000));

  // ── E. ledger ──────────────────────────────────────────────────────────────────────────
  console.log('\n── E. ledger: evidence, property, reversal, append-only');
  const cs = await up(P1, 'closing_statement');
  expect('E1 an entry without evidence is refused', await post('/ledger', { property_id: P1, holding_id: H1, category: 'acquisition_price', amount_cents: price1, occurred_on: '2027-01-10', description: 'FX price' }), 400);
  const otherDoc = await up(P2, 'closing_statement');
  expect('E2 evidence from another property is refused', await post('/ledger', { property_id: P1, holding_id: H1, category: 'acquisition_price', amount_cents: price1, occurred_on: '2027-01-10', description: 'FX price', evidence_document_id: otherDoc }), 409);
  expect('E3 an unknown category is refused', await post('/ledger', { property_id: P1, holding_id: H1, category: 'bonus', amount_cents: 100, occurred_on: '2027-01-10', description: 'FX', evidence_document_id: cs }), 400);
  expect('E4 acquisition price on the closing statement', await post('/ledger', { property_id: P1, holding_id: H1, category: 'acquisition_price', amount_cents: price1, occurred_on: '2027-01-10', description: 'FX purchase price', evidence_document_id: cs }), 200);
  expect('E5 acquisition costs', await post('/ledger', { property_id: P1, holding_id: H1, category: 'acquisition_cost', amount_cents: D(3200), occurred_on: '2027-01-10', description: 'FX title, recording, attorney', evidence_document_id: cs }), 200);
  const wrong = expect('E6 a holding cost recorded wrongly ($9,999)', await post('/ledger', { property_id: P1, holding_id: H1, category: 'holding_cost', amount_cents: D(9999), occurred_on: '2027-03-01', description: 'FX utilities (typo)', evidence_document_id: await inv() }), 200).json;
  expect('E7 a reversal needs a reason', await post(`/ledger/${wrong.id}/reverse`, { reason: 'typo' }), 400);
  const rev = expect('E8 reversed with a reason', await post(`/ledger/${wrong.id}/reverse`, { reason: 'FX typo: amount should have been $999' }), 200).json;
  expect('E9 the same entry cannot be reversed twice', await post(`/ledger/${wrong.id}/reverse`, { reason: 'FX second reversal attempt' }), 409);
  expect('E10 a reversal cannot itself be reversed', await post(`/ledger/${rev.id}/reverse`, { reason: 'FX reversing the reversal' }), 409);
  await post('/ledger', { property_id: P1, holding_id: H1, category: 'holding_cost', amount_cents: D(999), occurred_on: '2027-03-01', description: 'FX utilities', evidence_document_id: await inv() });
  await post('/ledger', { property_id: P1, holding_id: H1, category: 'holding_cost', amount_cents: D(2400), occurred_on: '2027-04-01', description: 'FX taxes and insurance', evidence_document_id: await up(P1, 'tax_bill') });
  const upd = await query(`UPDATE estatenex_ledger_entries SET amount_cents = 1 WHERE id=$1`, [wrong.id]).then(() => 'changed', (e) => e.code);
  eq('E11 the ledger is append-only (code)', upd, '23514');
  const sign = await query(`INSERT INTO estatenex_ledger_entries (property_id, holding_id, category, direction, amount_cents, occurred_on, description, evidence_document_id, recorded_by)
                            VALUES ($1,$2,'resale_proceeds','outflow',100,'2027-01-01','FX wrong sign',$3,'fx')`, [P1, H1, cs]).then(() => 'inserted', (e) => e.code);
  eq('E12 a category recorded in the wrong direction is refused by the database (code)', sign, '23514');
  expect('E13 an associate cannot record a ledger entry', await post('/ledger', { property_id: P1, holding_id: H1, category: 'holding_cost', amount_cents: 100, occurred_on: '2027-03-01', description: 'FX', evidence_document_id: cs }, T), 403);

  // ── F. resale ─────────────────────────────────────────────────────────────────────────
  console.log('\n── F. resale: list price, listing, offers, a failed contract, closing');
  const ds = expect('F1 prepare the sale after the renovation', await post(`/holdings/${H1}/disposition`, {}), 200).json;
  expect('F2 approving a list price nobody proposed is refused', await post(`/dispositions/${ds.id}/approve-list-price`, {}, F), 409);
  expect('F3 propose a $239,900 list price', await post(`/dispositions/${ds.id}/list-price`, { list_price_cents: D(239900) }), 200);
  expect('F4 an administrator cannot approve it', await post(`/dispositions/${ds.id}/approve-list-price`, {}, A2), 403);
  expect('F5 the founder approves it', await post(`/dispositions/${ds.id}/approve-list-price`, {}, F), 200);
  const la = await up(P1, 'listing_agreement');
  expect('F6 listing with a broker that has no engagement on this property is refused', await post(`/dispositions/${ds.id}/listed`, { broker_partner_id: gc, listed_on: '2027-04-05', listing_document_id: la }), 409);
  expect('F7 listing without the listing agreement is refused', await post(`/dispositions/${ds.id}/listed`, { broker_partner_id: broker, listed_on: '2027-04-05', listing_document_id: await inv() }), 409);
  expect('F8 listed with the engaged broker and the listing agreement', await post(`/dispositions/${ds.id}/listed`, { broker_partner_id: broker, listed_on: '2027-04-05', listing_document_id: la }), 200);
  const o1 = (await post(`/dispositions/${ds.id}/offers`, { buyer_label: 'FX Buyer One', amount_cents: D(236000), financing: 'conventional', received_on: '2027-04-12' })).json;
  const o2 = (await post(`/dispositions/${ds.id}/offers`, { buyer_label: 'FX Buyer Two', amount_cents: D(231000), financing: 'cash', received_on: '2027-04-13' })).json;
  expect('F9 an administrator cannot accept a buyer offer', await post(`/buyer-offers/${o1.id}/decide`, { decision: 'accepted' }, A2), 403);
  expect('F10 the founder accepts offer one', await post(`/buyer-offers/${o1.id}/decide`, { decision: 'accepted' }, F), 200);
  expect('F11 a second offer cannot be accepted while one is under contract', await post(`/buyer-offers/${o2.id}/decide`, { decision: 'accepted' }, F), 409);
  expect('F12 closing on an invoice instead of the closing statement is refused', await post(`/dispositions/${ds.id}/close`, { closing_document_id: await inv(), closed_on: '2027-05-20', gross_sale_cents: D(236000), selling_costs_cents: D(15000) }), 409);
  expect('F13 the contract falls through (buyer financing) — back to listed', await post(`/buyer-offers/${o1.id}/fell-through`, { note: 'FX buyer lost financing approval' }), 200);
  expect('F14 the founder accepts offer two', await post(`/buyer-offers/${o2.id}/decide`, { decision: 'accepted' }, F), 200);
  const scs = await up(P1, 'closing_statement');
  const cl = expect('F15 closed on the closing statement: $231,000 gross, $14,800 selling costs', await post(`/dispositions/${ds.id}/close`, { closing_document_id: scs, closed_on: '2027-05-28', gross_sale_cents: D(231000), selling_costs_cents: D(14800) }), 200).json;
  if (cl && cl.gross_differs_from_offer === false) ok('F16 the gross price matches the accepted offer'); else bad(`F16 ${JSON.stringify(cl)}`);
  expect('F17 a closed sale cannot be closed again', await post(`/dispositions/${ds.id}/close`, { closing_document_id: scs, closed_on: '2027-05-28', gross_sale_cents: D(231000), selling_costs_cents: 0 }), 409);

  // ── G. actual profit reconciliation, recomputed here ───────────────────────────────────
  console.log('\n── G. actual profit reconciliation');
  const g = (await request('GET', `/api/estatenex/holdings/${H1}`, A)).json;
  const f = g.financials;
  const renovation = 7000 + 5000 + 1500 + 8000;
  const cost = price1 / 100 + 3200 + renovation + 999 + 2400 + 14800;
  eq('G1 total cost', f.total_cost_cents, D(cost));
  eq('G2 actual profit (231,000 − cost)', f.actual_profit_cents, D(231000 - cost));
  // peak capital: everything spent before the sale day (the reversed typo nets out the same day it was corrected? no — on its own date)
  const before = price1 / 100 + 3200 + 7000 + 5000 + 1500 + 8000 + 999 + 2400; // the $9,999 typo and its reversal net to 0 by the reversal's date
  if (f.peak_capital_cents >= D(before)) ok(`G3 peak capital ${f.peak_capital_cents / 100} ≥ the pre-sale spend ${before}`); else bad(`G3 peak ${f.peak_capital_cents} < ${D(before)}`);
  eq('G4 net cash equals profit (no loan)', f.net_cash_cents, f.actual_profit_cents);
  eq('G5 renovation in the ledger', f.renovation_cents, D(renovation));
  if (g.projection && g.projection.projected && g.variance && g.variance.vs_base_cents === f.actual_profit_cents - g.projection.projected.base_profit_cents) ok(`G6 variance vs projected base profit: ${g.variance.vs_base_cents / 100}`); else bad(`G6 ${JSON.stringify(g.variance)}`);
  if (g.reconciliation_checks.length === 0) ok('G7 reconciliation checks pass (ledger price = approved price; no loan outstanding)'); else bad(`G7 ${JSON.stringify(g.reconciliation_checks)}`);
  const h1 = await one(`SELECT disposed_on, disposition_id FROM estatenex_property_holdings WHERE id=$1`, [H1]);
  if (h1.disposed_on && Number(h1.disposition_id) === Number(ds.id)) ok('G8 the holding is marked sold'); else bad(`G8 ${JSON.stringify(h1)}`);
  const pf = expect('G9 the portfolio', await request('GET', '/api/estatenex/portfolio', A), 200).json;
  if (pf && pf.totals.realized_profit_cents === f.actual_profit_cents) ok('G10 portfolio realized profit matches'); else bad(`G10 ${JSON.stringify(pf && pf.totals)}`);
  expect('G11 an associate cannot read the portfolio', await request('GET', '/api/estatenex/portfolio', T), 403);

  // ── H. judicial-sale route ────────────────────────────────────────────────────────────
  console.log('\n── H. judicial-sale acquisition');
  await underwriteListed(P2);
  const d2 = await toCompliance(P2); await mv(d2, 'compliance_review');
  expect('H1 a bid without a counsel-referenced compliance review is refused', await post(`/deals/${d2}/auction`, { max_bid_cents: D(50000) }), 409);
  await post(`/deals/${d2}/compliance-reviews`, { counsel_ref: 'FX-COUNSEL-2' }, F);
  expect('H2 a bid on a listed-basis underwriting is refused', await post(`/deals/${d2}/auction`, { max_bid_cents: D(50000) }), 409);
  const ju = (await post(`/properties/${P2}/underwriting`, { inputs: { acquisition: 'judicial', arv: { conservative_cents: D(215000), base_cents: D(230000), optimistic_cents: D(245000) },
    renovation: { tier: 'light' }, capital: { available_cents: D(200000), protected_reserve_cents: D(40000), confirmed: true } } })).json;
  const jceil = ju.ceilings.recommended_ceiling_cents;
  if (jceil > 0) ok(`H3 sheriff-sale underwriting ceiling $${jceil / 100}`); else bad(`H3 ${JSON.stringify(ju.ceilings)}`);
  expect('H4 a maximum bid above the ceiling is refused', await post(`/deals/${d2}/auction`, { max_bid_cents: jceil + D(1000) }), 409);
  const maxBid = jceil - D(2000);
  const au = expect('H5 maximum bid planned within the ceiling', await post(`/deals/${d2}/auction`, { max_bid_cents: maxBid, deposit_required_cents: D(10000) }), 200).json;
  expect('H6 a second live plan is refused', await post(`/deals/${d2}/auction`, { max_bid_cents: maxBid }), 409);
  expect('H7 recording a bid before approval is refused', await post(`/auction-acquisitions/${au.id}/submitted`, { bid_cents: maxBid }), 409);
  expect('H8 an administrator cannot approve the bid', await post(`/auction-acquisitions/${au.id}/approve`, {}, A2), 403);
  expect('H9 the founder approves the maximum bid', await post(`/auction-acquisitions/${au.id}/approve`, {}, F), 200);
  const chg = await query(`UPDATE estatenex_auction_acquisitions SET max_bid_cents = max_bid_cents + 100000 WHERE id=$1`, [au.id]).then(() => 'changed', (e) => e.code);
  eq('H10 the approved maximum cannot be raised in the database (code)', chg, '23514');
  const gated = expect('H11 recording a bid is refused while the Illinois auction-bid gate is disabled (production state)', await post(`/auction-acquisitions/${au.id}/submitted`, { bid_cents: maxBid }), 409);
  if (/auction bidding is disabled/.test(gated.body)) ok('H12 the refusal names the disabled gate'); else bad(`H12 ${gated.body.slice(0, 200)}`);
  await query(`UPDATE estatenex_jurisdiction_gates SET status='allowed', basis='FX: throwaway database only', decided_by='fx', counsel_ref='FX-COUNSEL-BID' WHERE jurisdiction='IL' AND activity='auction_bid'`);
  ok('H13 (throwaway database only) the auction-bid gate is opened to continue the test');
  expect('H14 a bid above the approved maximum is refused', await post(`/auction-acquisitions/${au.id}/submitted`, { bid_cents: maxBid + 100 }), 409);
  expect('H15 the bid placed is recorded', await post(`/auction-acquisitions/${au.id}/submitted`, { bid_cents: maxBid }), 200);
  expect('H16 a winning price above the maximum is refused', await post(`/auction-acquisitions/${au.id}/outcome`, { outcome: 'won', winning_bid_cents: maxBid + 100 }), 409);
  const win = maxBid - D(3000);
  expect('H17 won', await post(`/auction-acquisitions/${au.id}/outcome`, { outcome: 'won', winning_bid_cents: win }), 200);
  expect('H18 a deposit with the wrong document is refused', await post(`/auction-acquisitions/${au.id}/deposit`, { evidence_document_id: await up(P2, 'invoice'), amount_cents: D(10000), occurred_on: '2027-03-23' }), 409);
  expect('H19 deposit with the sheriff\'s receipt (into the ledger)', await post(`/auction-acquisitions/${au.id}/deposit`, { evidence_document_id: await up(P2, 'bid_receipt'), amount_cents: D(10000), occurred_on: '2027-03-23' }), 200);
  expect('H20 recording the deed before confirmation is refused', await post(`/auction-acquisitions/${au.id}/deed`, { evidence_document_id: await up(P2, 'recorded_deed') }), 409);
  expect('H21 court confirmation of sale', await post(`/auction-acquisitions/${au.id}/confirmation`, { evidence_document_id: await up(P2, 'court_order'), confirmed_on: '2027-04-20' }), 200);
  expect('H22 sheriff\'s deed received', await post(`/auction-acquisitions/${au.id}/deed`, { evidence_document_id: await up(P2, 'recorded_deed') }), 200);
  expect('H23 closing without an acquiring entity is refused', await mv(d2, 'closed', 409), 409);
  const am2 = (await post(`/deals/${d2}/approvals`, { action: 'amend' })).json;
  // the deal is before offer approval, so terms change without an amendment
  await request('PUT', `/api/estatenex/deals/${d2}/terms`, A, { acquiring_entity_id: ent.id });
  expect('H24 the judicial deal closes from compliance review on the deed', await mv(d2, 'closed'), 200);
  const h2 = await one(`SELECT id, acquisition_price FROM estatenex_property_holdings WHERE deal_id=$1`, [d2]);
  eq('H25 the holding is recorded at the winning bid', Math.round(Number(h2.acquisition_price) * 100), win);
  await post('/ledger', { property_id: P2, holding_id: Number(h2.id), category: 'acquisition_price', amount_cents: win - D(10000), occurred_on: '2027-03-25', description: 'FX balance of the bid', evidence_document_id: await up(P2, 'receipt') });
  const g2 = (await request('GET', `/api/estatenex/holdings/${h2.id}`, A)).json;
  eq('H26 deposit + balance = the winning bid in the ledger', g2.financials.acquisition_cents, win);
  if (!g2.reconciliation_checks.some((c) => /differs/.test(c))) ok('H27 the ledger price reconciles to the approved price'); else bad(`H27 ${JSON.stringify(g2.reconciliation_checks)}`);
  void am2;
  // a negotiated deal cannot take the judicial shortcut
  await underwriteListed(P3);
  const d3 = await toCompliance(P3); await mv(d3, 'compliance_review');
  await request('PUT', `/api/estatenex/deals/${d3}/terms`, A, { acquiring_entity_id: ent.id });
  expect('H28 a negotiated deal cannot close from compliance review', await mv(d3, 'closed', 409), 409);
  const direct = await query(`UPDATE estatenex_deals SET stage='closed' WHERE id=$1`, [d3]).then(() => 'changed', (e) => e.code);
  eq('H29 …and the database refuses it directly (code)', direct, '23514');
  // recovery: a lost auction is re-planned
  await post(`/deals/${d3}/compliance-reviews`, { counsel_ref: 'FX-COUNSEL-3' }, F);
  await post(`/properties/${P3}/underwriting`, { inputs: { acquisition: 'judicial', arv: { conservative_cents: D(215000) }, renovation: { tier: 'light' }, capital: { available_cents: D(200000), protected_reserve_cents: D(40000) } } });
  const a3 = (await post(`/deals/${d3}/auction`, { max_bid_cents: D(40000) })).json;
  await post(`/auction-acquisitions/${a3.id}/approve`, {}, F);
  await post(`/auction-acquisitions/${a3.id}/submitted`, { bid_cents: D(40000) });
  expect('H30 outbid: recorded as lost', await post(`/auction-acquisitions/${a3.id}/outcome`, { outcome: 'lost', note: 'FX outbid by a third party' }), 200);
  expect('H31 a lost auction can be re-planned (postponed sale)', await post(`/deals/${d3}/auction`, { max_bid_cents: D(40000) }), 200);
  expect('H32 a lost auction cannot be reopened', await post(`/auction-acquisitions/${a3.id}/outcome`, { outcome: 'won', winning_bid_cents: D(1000) }), 409);

  // ── I. duplicates ─────────────────────────────────────────────────────────────────────
  console.log('\n── I. duplicate handling');
  const before2 = (await one(`SELECT COUNT(*)::int n FROM estatenex_properties`)).n;
  const typo = 'source_url,observed_on,address,city,zip,pin,case_number,sheriff_number,sale_date,status\n'
    + 'https://sales.example.invalid/9,2026-12-14,303 FIXTURE LN,WAUKEEGAN,60085,08-20-408-903,26FC903,FX3,2027-03-23,scheduled\n';
  await post('/imports/auctions', { source_key: 'fx_sheriff', csv: typo, filename: 'typo.csv' });
  const nopin = 'source_url,observed_on,address,city,zip,case_number,sheriff_number,sale_date,status\n'
    + 'https://sales.example.invalid/10,2026-12-14,101 FIXTURE LN,WAUKEEGAN,60085,26FC901,FX1,2027-03-23,scheduled\n';
  await post('/imports/auctions', { source_key: 'fx_sheriff', csv: nopin, filename: 'typo-nopin.csv' });
  eq('I1 a misspelled city (same street, same ZIP) creates no duplicate', (await one(`SELECT COUNT(*)::int n FROM estatenex_properties`)).n, before2);
  const dup = Number((await one(`INSERT INTO estatenex_properties (state, county, normalized_address, zip, parcel_id, parcel_id_display) VALUES ('IL','Lake','404 FIXTURE LN, WAUKEGAN, IL 60085','60085','0820408904','08-20-408-904') RETURNING id`)).id);
  const orig = Number((await one(`INSERT INTO estatenex_properties (state, county, normalized_address, zip) VALUES ('IL','Lake','404 FIXTURE LANE, WAUKEGAN, IL 60085','60085') RETURNING id`)).id);
  expect('I2 merging needs a reason', await post(`/properties/${dup}/merge-into`, { into_id: orig, reason: 'same' }), 400);
  expect('I3 an associate cannot merge', await post(`/properties/${dup}/merge-into`, { into_id: orig, reason: 'FX same parcel, different spelling' }, T), 403);
  expect('I4 merged into the original', await post(`/properties/${dup}/merge-into`, { into_id: orig, reason: 'FX same parcel, street suffix spelled differently' }), 200);
  const mg = await one(`SELECT (SELECT identity_status FROM estatenex_properties WHERE id=$1) s, (SELECT merged_into_id FROM estatenex_properties WHERE id=$1) m, (SELECT parcel_id FROM estatenex_properties WHERE id=$2) pin`, [dup, orig]);
  if (mg.s === 'merged' && Number(mg.m) === orig && mg.pin === '0820408904') ok('I5 the duplicate is merged and its parcel number moved to the original'); else bad(`I5 ${JSON.stringify(mg)}`);
  const list = (await request('GET', '/api/estatenex/properties?page_size=200', A)).json;
  if (list && !list.items.some((x) => Number(x.id) === dup)) ok('I6 the merged record no longer appears in Find Properties'); else bad('I6 merged record still listed');
  expect('I7 a property with a deal cannot be merged away', await post(`/properties/${P1}/merge-into`, { into_id: orig, reason: 'FX this must be refused because of the deal' }), 409);

  // ── J. roles across the new writes ────────────────────────────────────────────────────
  console.log('\n── J. roles');
  const writes = [['POST', `/api/estatenex/deals/${d3}/auction`, { max_bid_cents: 1 }], ['POST', `/api/estatenex/auction-acquisitions/${au.id}/approve`, {}],
    ['POST', '/api/estatenex/partner-assignments', { partner_id: gc, holding_id: H1, role: 'x', scope: 'x' }], ['POST', `/api/estatenex/holdings/${H1}/renovation`, { lines: [] }],
    ['POST', `/api/estatenex/change-orders/${co1.id}/decide`, { decision: 'approved' }], ['POST', '/api/estatenex/ledger', {}], ['POST', `/api/estatenex/holdings/${H1}/disposition`, {}],
    ['POST', `/api/estatenex/buyer-offers/${o2.id}/decide`, { decision: 'rejected' }], ['GET', '/api/estatenex/portfolio'], ['GET', `/api/estatenex/holdings/${H1}`],
    ['POST', `/api/estatenex/research-tasks/${insp.id}/review`, { decision: 'approve' }], ['POST', `/api/estatenex/properties/${P3}/merge-into`, { into_id: P2, reason: 'x' }]];
  for (const who of ['assoc', 'sales', 'nogrant']) {
    const open = [];
    for (const [m, p, b] of writes) { const r = await request(m, p, u[who].token, b); if (!refused(r)) open.push(`${m} ${p} → ${r.status}`); }
    if (!open.length) ok(`J1 ${who} reaches none of ${writes.length} operations routes`); else bad(`J1 ${who}: ${open.join('; ')}`);
  }
  for (const who of ['sales', 'nogrant']) {
    const r = await request('POST', `/api/estatenex/research-tasks/${otherTask.id}/submit`, u[who].token, { note: 'FX outsider submission attempt' });
    if (refused(r)) ok(`J2 ${who} cannot submit a task → ${r.status}`); else bad(`J2 ${who} submit → ${r.status}`);
  }
  const audited = (await one(`SELECT COUNT(DISTINCT table_name)::int n FROM estatenex_audit_log WHERE table_name IN ('estatenex_auction_acquisitions','estatenex_deal_partner_assignments','estatenex_renovation_projects','estatenex_change_orders','estatenex_dispositions','estatenex_buyer_offers')`)).n;
  eq('J3 approvals and status changes on six operations tables are in the audit log', audited, 6);
}

let CLUSTER = null;
async function main() {
  const db = startTlsCluster(PG_PORT, 'enops-'); CLUSTER = db;
  if (!db) notExecuted('no Postgres server available — the operations check needs a real cluster');
  const env = { ...process.env, DATABASE_URL: db.url, DATABASE_CA_CERT_FILE: db.ca, JWT_SECRET,
    ADMIN_EMAIL: 'ops-admin@example.invalid', ADMIN_PASSWORD: 'Ops-Only-91', NODE_ENV: 'test', RESEND_API_KEY: '', ANTHROPIC_API_KEY: '' };
  delete env.MIGRATION_DATABASE_URL; delete env.ESTATENEX_DAILY_CYCLE_ENABLED;
  try {
    execFileSync(process.execPath, ['scripts/migrate.js'], { cwd: ROOT, env, stdio: 'pipe' });
    execFileSync(process.execPath, ['scripts/migrate-invite-products.js'], { cwd: ROOT, env, stdio: 'pipe' });
    ok('fresh database migrated by the real runner');
  } catch (e) { bad(`migration failed: ${String(e.stdout || '').slice(-900)}`); return; }
  process.env.DATABASE_URL = db.url; process.env.DATABASE_CA_CERT_FILE = db.ca;
  const { query } = require('../src/lib/db');
  const app = await startApp(env);
  try { await exercise(query); } finally { app.child.kill('SIGTERM'); }
}
main()
  .catch((e) => bad(`harness error: ${e.stack || e.message}`))
  .finally(() => {
    if (CLUSTER) { try { stopTlsCluster(CLUSTER); } catch (_) {} }
    console.log(fail ? `\n${fail} check(s) failed, ${passed} passed` : `\nacquisition to actual profit holds: ${passed} checks`);
    process.exit(fail ? 1 : 0);
  });
