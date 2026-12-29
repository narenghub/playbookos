#!/usr/bin/env node
// ── THE ESTATENEX ACQUISITION LIFECYCLE, END TO END, ON A REAL SERVER ─────────
//   node scripts/check-estatenex-lifecycle-db.js   exit 0 = every rule holds · 1 = one does not · 3 = not executed
//
// Product Completion Directive (14 Dec 2026). Drives the REAL server.js against a REAL, fully migrated,
// THROWAWAY database (started here, deleted at the end) through the whole acquisition lifecycle that the
// software implements, using only the HTTP API the screens use:
//
//   discovery (CSV import, dedup, failed import) → parcel verification → ownership (deed + second-person
//   verification) → comparable review → underwriting → qualification (readiness) → deal → compliance review
//   → founder approvals → offer within the ceiling → contract milestones with evidence → title / payoff →
//   inspection → closing approval → closed, with the holding recorded.
//
// And the failures: a rejected investment, insufficient capital, missing and wrong evidence, unauthorised
// roles, failed and duplicate imports, invalid and unapproved transitions, approval reuse, amendment after
// approval, self-approval, and the append-only records.
//
// Nothing here touches anything but the cluster it starts. The two jurisdiction gates that are DISABLED in
// production (seller outreach, purchase contract) are opened ONLY inside this throwaway database, and the
// parcel connector (a live county service) is replaced by a recorded match — both are stated in the output.
'use strict';

const path = require('path');
const http = require('http');
const { execFileSync, spawn } = require('child_process');
const { notExecuted } = require('./lib/pg-cluster');
const { startTlsCluster, stopTlsCluster } = require('./lib/pg-tls-cluster');

const ROOT = path.join(__dirname, '..');
const PG_PORT = 55994;
const APP_PORT = 39994;
const JWT_SECRET = 'lifecycle-check-only';

let fail = 0; let passed = 0;
const ok = (m) => { passed++; console.log(`  ok    ${m}`); };
const bad = (m) => { fail++; console.log(`  FAIL  ${m}`); };

function request(method, pathname, token, body, { raw = null, contentType = null } = {}) {
  return new Promise((resolve) => {
    const data = raw || (body !== undefined ? Buffer.from(JSON.stringify(body)) : null);
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (data) { headers['Content-Type'] = contentType || 'application/json'; headers['Content-Length'] = data.length; }
    const req = http.request({ host: '127.0.0.1', port: APP_PORT, path: pathname, method, headers }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch (_) {} resolve({ status: res.statusCode, json, body: b }); });
    });
    req.on('error', () => resolve({ status: 0, json: null, body: '' }));
    req.setTimeout(20000, () => { req.destroy(); resolve({ status: 0, json: null, body: 'timeout' }); });
    if (data) req.write(data);
    req.end();
  });
}
async function startApp(env, extra) {
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...env, ...extra, PORT: String(APP_PORT) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if ((await request('GET', '/health')).status === 200) return { child, log: () => log };
  }
  child.kill('SIGKILL');
  throw new Error(`server did not come up:\n${log.slice(-1500)}`);
}
function stopApp(app) {
  return new Promise((resolve) => { app.child.once('exit', resolve); app.child.kill('SIGTERM');
    setTimeout(() => { try { app.child.kill('SIGKILL'); } catch (_) {} resolve(); }, 4000); });
}
function expect(label, r, want) {
  const set = Array.isArray(want) ? want : [want];
  if (set.includes(r.status)) ok(`${label} → ${r.status}`);
  else bad(`${label} → ${r.status}, expected ${set.join(' or ')} ${r.body ? `(${String(r.body).slice(0, 220)})` : ''}`);
  return r;
}
const refused = (r) => r.status === 401 || r.status === 403;
const D = (d) => d * 100;

async function fixtures(query, jwt) {
  const u = {};
  for (const [k, role, products] of [['founder', 'super_admin', []], ['admin', 'admin', ['estatenex']], ['admin2', 'admin', ['estatenex']],
    ['assoc', 'estatenex_team', ['estatenex']], ['nogrant', 'estatenex_team', []], ['sales', 'sales_team', ['abiozen', 'internal']]]) {
    const id = `fx-life-${k}`;
    await query(`INSERT INTO users (id, email, name, role, is_active) VALUES ($1,$2,$3,$4,1)`, [id, `${id}@example.invalid`, `FX ${k}`, role]);
    for (const p of products) await query(`INSERT INTO user_products (user_id, product) VALUES ($1,$2)`, [id, p]);
    u[k] = { id, token: jwt.sign({ id, email: `${id}@example.invalid`, role }, JWT_SECRET, { expiresIn: '30m' }) };
  }
  u.forged = { id: u.assoc.id, token: jwt.sign({ id: u.assoc.id, email: 'x@example.invalid', role: 'super_admin' }, JWT_SECRET, { expiresIn: '30m' }) };
  await query(`INSERT INTO estatenex_sources (key,name,kind,state,county,access_method,access_status,base_url)
               VALUES ('fx_sheriff','FX Sheriff list','court_officer','IL','Lake','manual','manual_only','https://sales.example.invalid/'),
                      ('fx_recorder','FX Recorder','government','IL','Lake','manual','manual_only','https://recorder.example.invalid/')`);
  return u;
}

async function exercise(u, query) {
  const A = u.admin.token; const F = u.founder.token; const T = u.assoc.token;
  const one = async (sql, p) => (await query(sql, p)).rows[0];

  console.log('\n── 1. discovery: import, duplicate detection, failed import');
  const csv = 'source_url,observed_on,address,city,zip,pin,case_number,sheriff_number,sale_date,status\n'
    + 'https://sales.example.invalid/1,2026-12-14,101 FIXTURE LN,WAUKEGAN,60085,08-20-408-901,26FC901,FX1,2027-03-23,scheduled\n'
    + 'https://sales.example.invalid/2,2026-12-14,202 FIXTURE LN,WAUKEGAN,60085,08-20-408-902,26FC902,FX2,2027-03-23,scheduled\n';
  const imp = expect('1.1 import a two-row auction file', await request('POST', '/api/estatenex/imports/auctions', A, { source_key: 'fx_sheriff', csv, filename: 'fx.csv' }), 200);
  const nProps = async () => (await one(`SELECT COUNT(*)::int n FROM estatenex_properties WHERE normalized_address LIKE '%FIXTURE LN%'`)).n;
  if (await nProps() === 2) ok('1.2 two properties discovered'); else bad(`1.2 properties after import: ${await nProps()} (${imp.body.slice(0, 200)})`);
  await request('POST', '/api/estatenex/imports/auctions', A, { source_key: 'fx_sheriff', csv, filename: 'fx-again.csv' });
  if (await nProps() === 2) ok('1.3 re-importing the same file creates no duplicate property'); else bad(`1.3 duplicates: ${await nProps()}`);
  const badCsv = 'source_url,observed_on,address,city\nnot-a-url,2099-01-01,,\n';
  const bi = await request('POST', '/api/estatenex/imports/auctions', A, { source_key: 'fx_sheriff', csv: badCsv, filename: 'bad.csv' });
  const errs = bi.json && (bi.json.errors || (bi.json.report && bi.json.report.errors));
  if (bi.status >= 400 || (Array.isArray(errs) && errs.length)) ok(`1.4 a malformed file is reported, not imported → ${bi.status}`); else bad(`1.4 malformed import → ${bi.status} ${bi.body.slice(0, 200)}`);
  if (await nProps() === 2) ok('1.5 the failed import added nothing'); else bad('1.5 the failed import changed the property count');
  expect('1.6 an associate cannot import', await request('POST', '/api/estatenex/imports/auctions', T, { source_key: 'fx_sheriff', csv, filename: 'x.csv' }), [403]);

  const P = (await one(`SELECT id FROM estatenex_properties WHERE normalized_address LIKE '101 FIXTURE LN%'`)).id;
  const P2 = (await one(`SELECT id FROM estatenex_properties WHERE normalized_address LIKE '202 FIXTURE LN%'`)).id;

  console.log('\n── 2. parcel verification (the county connector is replaced by a recorded match in this throwaway database)');
  await query(`INSERT INTO estatenex_parcel_matches (property_id, source_id, method, queried_value, outcome, candidate_pins, matched_by)
               SELECT $1, id, 'pin', '0820408901', 'verified', ARRAY['0820408901'], 'fx-connector-stub' FROM estatenex_sources WHERE key='fx_recorder'`, [P]).catch((e) => bad(`2.0 recording the match: ${e.message}`));
  await query(`UPDATE estatenex_properties SET parcel_id='0820408901', identity_status='verified',
      identity_source_id=(SELECT id FROM estatenex_sources WHERE key='fx_recorder'), identity_verified_by='fx-connector-stub', identity_verified_at=NOW() WHERE id=$1`, [P]).catch((e) => bad(`2.0 identity: ${e.message}`));
  const prop = expect('2.1 the property record reads back', await request('GET', `/api/estatenex/properties/${P}`, A), 200);
  if (prop.json && prop.json.property && prop.json.property.identity_status === 'verified') ok('2.2 parcel identity is verified'); else bad(`2.2 identity: ${prop.json && prop.json.property && prop.json.property.identity_status}`);

  console.log('\n── 3. ownership research: deed upload, second-person verification');
  const pdf = (t) => Buffer.from(`%PDF-1.4 FX ${t}\n`);
  const up = async (pid, kind, ref, who = A, extra = '') => request('POST', `/api/estatenex/properties/${pid}/documents?kind=${kind}&mime_type=application/pdf&source_key=fx_recorder&obtained_via=manual_download&filename=fx-${kind}-${ref}.pdf&document_ref=${ref}${extra}`,
    who, undefined, { raw: pdf(`${kind}-${ref}`), contentType: 'application/octet-stream' });
  const deed = expect('3.1 administrator uploads the recorded deed', await up(P, 'recorded_deed', 'FX-DEED-1', A, '&recording_date=2019-05-01'), 200);
  expect('3.2 the uploader cannot verify their own evidence', await request('POST', `/api/estatenex/properties/${P}/ownership-verifications`, A,
    { result: 'verified', evidence_document_id: Number(deed.json && deed.json.id), owner_name: 'FX OWNER', ownership_type: 'individual', document_ref: 'FX-DEED-1', recording_date: '2019-05-01' }), 409);
  expect('3.3 a second person verifies the owner from the deed', await request('POST', `/api/estatenex/properties/${P}/ownership-verifications`, F,
    { result: 'verified', evidence_document_id: Number(deed.json && deed.json.id), owner_name: 'FX OWNER', ownership_type: 'individual', document_ref: 'FX-DEED-1', recording_date: '2019-05-01' }), 200);

  console.log('\n── 4. comparable sales and valuation');
  const src = (await one(`SELECT id FROM estatenex_sources WHERE key='fx_recorder'`)).id;
  const comps = [];
  for (const [i, price] of [[1, 205000], [2, 215000], [3, 225000], [4, 232000], [5, 240000]]) {
    comps.push((await one(`INSERT INTO estatenex_comparable_sales (subject_property_id, comp_address, sale_date, transaction_price, selected_by, source_id)
                           VALUES ($1,$2,'2026-09-0${i}',$3,'fx',$4) RETURNING id`, [P, `${i}0 COMP ST, WAUKEGAN`, price, src])).id);
  }
  let reviewed = 0;
  for (const c of comps) {
    const r = await request('POST', '/api/estatenex/comp-reviews', A, { comp_id: Number(c), arms_length: 'verified_arms_length', arms_length_basis: 'FX MLS history', condition: 'renovated', included: true });
    if (r.status === 200) reviewed++; else bad(`4.x comp review → ${r.status} ${r.body.slice(0, 160)}`);
  }
  if (reviewed === comps.length) ok(`4.1 ${reviewed} comparable sales reviewed`);
  const vr = await request('POST', `/api/estatenex/properties/${P}/valuation-reviews`, A, { target: 'after_repair', rates: {} });
  if (vr.status === 200) ok(`4.2 after-repair valuation review recorded (${vr.json.status})`); else bad(`4.2 valuation review → ${vr.status} ${vr.body.slice(0, 200)}`);
  const sc = vr.json && vr.json.scenarios;
  const arv = sc ? { conservative_cents: sc.conservative * 100, base_cents: sc.base * 100, optimistic_cents: sc.optimistic * 100, basis: vr.json.status === 'reviewed' ? 'verified' : 'preliminary' }
    : { conservative_cents: D(212000), base_cents: D(225000), optimistic_cents: D(236000), basis: 'preliminary' };

  console.log('\n── 5. underwriting');
  const inputs = { arv, renovation: { tier: 'light', basis: 'estimate' }, capital: { available_cents: D(200000), protected_reserve_cents: D(40000), confirmed: true } };
  expect('5.1 an associate may preview', await request('POST', '/api/estatenex/underwriting/preview', T, { inputs }), [200, 403]);
  expect('5.2 an associate cannot save an underwriting', await request('POST', `/api/estatenex/properties/${P}/underwriting`, T, { inputs }), 403);
  expect('5.3 an owner-circumstance input is refused', await request('POST', `/api/estatenex/properties/${P}/underwriting`, A, { inputs: { ...inputs, days_to_auction: 9 } }), 400);
  const uw = expect('5.4 administrator saves the underwriting', await request('POST', `/api/estatenex/properties/${P}/underwriting`, A, { inputs }), 200);
  const ceiling = uw.json && uw.json.ceilings && uw.json.ceilings.recommended_ceiling_cents;
  if (Number.isSafeInteger(ceiling) && ceiling > 0) ok(`5.5 recommended ceiling $${(ceiling / 100).toLocaleString()} (${uw.json.ceilings.ceiling_limited_by}; ${uw.json.status})`); else bad(`5.5 no ceiling: ${uw.body.slice(0, 300)}`);
  const upd = await query(`UPDATE estatenex_offer_analyses SET status='approvable' WHERE property_id=$1`, [P]).then(() => 'changed', (e) => e.code);
  if (upd === '23514') ok('5.6 a saved underwriting is append-only'); else bad(`5.6 updating an underwriting → ${upd}`);

  console.log('\n── 6. qualification');
  const rd = expect('6.1 the readiness dossier builds', await request('GET', `/api/estatenex/properties/${P}/readiness`, A), 200);
  if (rd.json && rd.json.ownership && rd.json.ownership.verified_owner) ok('6.2 readiness sees the verified owner'); else bad('6.2 readiness has no verified owner');

  console.log('\n── 7. the deal: creation, roles, invalid moves');
  expect('7.1 an associate cannot open a deal', await request('POST', '/api/estatenex/deals', T, { property_id: P, strategy: 'fix_and_flip' }), 403);
  expect('7.2 a forged super-admin token cannot open a deal', await request('POST', '/api/estatenex/deals', u.forged.token, { property_id: P, strategy: 'fix_and_flip' }), 403);
  for (const who of ['sales', 'nogrant']) {
    const r = await request('GET', '/api/estatenex/deals', u[who].token);
    if (refused(r)) ok(`7.3 ${who} cannot read the pipeline → ${r.status}`); else bad(`7.3 ${who} read the pipeline → ${r.status}`);
  }
  expect('7.4 an unknown strategy is refused', await request('POST', '/api/estatenex/deals', A, { property_id: P, strategy: 'flip_it' }), 400);
  const deal = expect('7.5 administrator opens a fix-and-flip deal', await request('POST', '/api/estatenex/deals', A, { property_id: P, strategy: 'fix_and_flip' }), 200);
  const id = deal.json && deal.json.id;
  expect('7.6 a second open deal on the same property is refused', await request('POST', '/api/estatenex/deals', A, { property_id: P, strategy: 'wholesale' }), 409);
  const mv = (to, reason, who = A) => request('POST', `/api/estatenex/deals/${id}/transition`, who, { to, reason });
  expect('7.7 discovered → closed is not a permitted transition', await mv('closed'), 409);
  expect('7.8 rejecting without a reason is refused', await mv('rejected'), 409);
  for (const s of ['ownership_research', 'owner_verified', 'contact_verification', 'underwriting']) expect(`7.9 → ${s}`, await mv(s), 200);
  expect('7.10 → compliance review (a saved underwriting exists)', await mv('compliance_review'), 200);

  console.log('\n── 8. legal gate and founder approvals');
  expect('8.1 outreach approval without a compliance review is refused', await mv('outreach_approved'), 409);
  expect('8.2 an administrator cannot record the compliance review', await request('POST', `/api/estatenex/deals/${id}/compliance-reviews`, A, { counsel_ref: 'FX-COUNSEL-1' }), 403);
  const cr0 = expect('8.3 a review without counsel\'s reference fails (the property has an auction)', await request('POST', `/api/estatenex/deals/${id}/compliance-reviews`, F, {}), 200);
  if (cr0.json && cr0.json.result === 'fail') ok('8.4 recorded as a failing review'); else bad(`8.4 ${cr0.body.slice(0, 200)}`);
  const cr = expect('8.5 the founder records counsel\'s reference', await request('POST', `/api/estatenex/deals/${id}/compliance-reviews`, F, { counsel_ref: 'FX-COUNSEL-2026-001' }), 200);
  if (cr.json && cr.json.result === 'pass') ok('8.6 the review passes'); else bad(`8.6 ${cr.body.slice(0, 200)}`);
  expect('8.7 outreach approval still needs a founder approval', await mv('outreach_approved'), 409);
  const req1 = expect('8.8 administrator requests "enter outreach approved"', await request('POST', `/api/estatenex/deals/${id}/approvals`, A, { action: 'enter:outreach_approved', note: 'FX' }), 200);
  expect('8.9 a duplicate request is refused', await request('POST', `/api/estatenex/deals/${id}/approvals`, A, { action: 'enter:outreach_approved' }), 409);
  expect('8.10 an administrator cannot decide it', await request('POST', `/api/estatenex/approvals/${req1.json.id}/decide`, u.admin2.token, { decision: 'approved' }), 403);
  const own = expect('8.11 the founder requests one himself', await request('POST', `/api/estatenex/deals/${id}/approvals`, F, { action: 'enter:offer_approved' }), 200);
  expect('8.12 …and cannot approve his own request', await request('POST', `/api/estatenex/approvals/${own.json.id}/decide`, F, { decision: 'approved' }), 403);
  expect('8.13 the founder approves the administrator\'s request', await request('POST', `/api/estatenex/approvals/${req1.json.id}/decide`, F, { decision: 'approved', note: 'FX approved' }), 200);
  expect('8.14 → outreach approved', await mv('outreach_approved'), 200);
  expect('8.15 contacting the seller is refused while the Illinois outreach gate is disabled (production state)', await mv('contacted'), 409);
  await query(`UPDATE estatenex_jurisdiction_gates SET status='allowed', basis='FX: opened only in this throwaway database', decided_by='fx-harness', counsel_ref='FX-COUNSEL-GATE' WHERE jurisdiction='IL' AND activity IN ('seller_outreach','purchase_contract')`);
  ok('8.16 (throwaway database only) the outreach and purchase-contract gates are opened to continue the test');
  expect('8.17 → contacted', await mv('contacted'), 200);
  expect('8.18 → interested seller', await mv('interested_seller'), 200);

  console.log('\n── 9. offer: ceiling, approval, version binding, amendment');
  const terms = (offer, who = A) => request('PUT', `/api/estatenex/deals/${id}/terms`, who, { offer });
  expect('9.1 offer terms above the ceiling are recorded…', await terms({ amount_cents: ceiling + D(5000), earnest_money_cents: D(2000), closing_days: 30 }), 200);
  expect('9.2 …but the offer cannot be prepared above the ceiling', await mv('offer_prepared'), 409);
  expect('9.3 an unknown offer term is refused', await terms({ amount_cents: ceiling, motivation: 'high' }), 400);
  const offerCents = ceiling - D(1000);
  expect('9.4 offer at the ceiling less $1,000', await terms({ amount_cents: offerCents, earnest_money_cents: D(2000), closing_days: 30, contingencies: ['inspection', 'title'] }), 200);
  expect('9.5 → offer prepared', await mv('offer_prepared'), 200);
  const old = await request('POST', `/api/estatenex/deals/${id}/approvals`, A, { action: 'enter:offer_approved' });
  await terms({ amount_cents: offerCents - D(500), earnest_money_cents: D(2000), closing_days: 30 });
  expect('9.6 an approval requested before the terms changed cannot be decided (version changed)', await request('POST', `/api/estatenex/approvals/${old.json.id}/decide`, F, { decision: 'approved' }), 409);
  const req2 = await request('POST', `/api/estatenex/deals/${id}/approvals`, A, { action: 'enter:offer_approved' });
  expect('9.7 founder approves the offer of the current version', await request('POST', `/api/estatenex/approvals/${req2.json.id}/decide`, F, { decision: 'approved' }), 200);
  expect('9.8 → offer approved', await mv('offer_approved'), 200);
  expect('9.9 changing the approved offer without an approved amendment is refused', await terms({ amount_cents: offerCents - D(2000) }), 409);
  expect('9.10 → negotiation', await mv('negotiation'), 200);
  expect('9.11 a seller response is recorded as information', await request('POST', `/api/estatenex/deals/${id}/seller-responses`, A, { amount_cents: offerCents + D(4000), summary: 'FX: seller countered by email' }), 200);
  expect('9.12 going back to offer prepared needs an approved exception', await mv('offer_prepared', 'FX revise'), 409);

  console.log('\n── 10. contract and diligence milestones need evidence');
  expect('10.1 under contract without the signed agreement and earnest money is refused', await mv('under_contract'), 409);
  const ms = async (kind) => (await request('POST', `/api/estatenex/deals/${id}/milestones`, A, { kind })).json;
  const done = (tid, body, who = A) => request('POST', `/api/estatenex/deals/${id}/milestones/${tid}/complete`, who, body);
  const pa = await ms('purchase_agreement'); const em = await ms('earnest_money');
  expect('10.2 an unknown milestone is refused', await request('POST', `/api/estatenex/deals/${id}/milestones`, A, { kind: 'handshake' }), 400);
  expect('10.3 completing without evidence is refused', await done(pa.id, {}), 400);
  const deed2 = await up(P2, 'other', 'FX-OTHER-PROP');
  expect('10.4 evidence from another property is refused', await done(pa.id, { evidence_document_id: deed2.json.id }), 409);
  const wrongKind = await up(P, 'tax_bill', 'FX-TAX');
  expect('10.5 evidence of the wrong kind is refused', await done(pa.id, { evidence_document_id: wrongKind.json.id }), 409);
  expect('10.6 the signed purchase agreement cannot be waived', await done(pa.id, { waive_reason: 'FX: we do not need one for this test case' }), 409);
  expect('10.7 the generic task route cannot close a milestone', await request('PUT', `/api/estatenex/research-tasks/${pa.id}`, A, { status: 'done' }), 409);
  expect('10.8 an associate cannot complete a milestone', await done(pa.id, { evidence_document_id: 1 }, T), 403);
  const agr = await up(P, 'other', 'FX-AGREEMENT');
  expect('10.9 purchase agreement completed with its document', await done(pa.id, { evidence_document_id: agr.json.id, note: 'FX signed' }), 200);
  const emDoc = await up(P, 'other', 'FX-EM-RECEIPT');
  expect('10.10 earnest money completed with the escrow receipt', await done(em.id, { evidence_document_id: emDoc.json.id }), 200);
  expect('10.11 → under contract', await mv('under_contract'), 200);
  expect('10.12 → title and payoff verification', await mv('title_payoff_verification'), 200);
  expect('10.13 financing/buyer stage without title and payoff evidence is refused', await mv('financing_or_buyer'), 409);
  const tc = await ms('title_commitment'); const po = await ms('payoff_verification');
  expect('10.14 a short waiver reason is refused', await done(po.id, { waive_reason: 'no' }), 400);
  expect('10.15 title commitment completed', await done(tc.id, { evidence_document_id: (await up(P, 'title_commitment', 'FX-TC')).json.id }), 200);
  expect('10.16 payoff statement completed', await done(po.id, { evidence_document_id: (await up(P, 'payoff_statement', 'FX-PAYOFF')).json.id }), 200);
  expect('10.17 → financing or buyer', await mv('financing_or_buyer'), 200);

  console.log('\n── 11. closing: inspection, entity, approval, deed, holding');
  expect('11.1 closing approval without inspection, financing and an active entity is refused', await mv('closing_approved'), 409);
  const ins = await ms('inspection'); const fin = await ms('financing_commitment');
  expect('11.2 inspection completed with the report', await done(ins.id, { evidence_document_id: (await up(P, 'inspection_report', 'FX-INSPECT')).json.id }), 200);
  expect('11.3 financing waived — a cash purchase, reason stated', await done(fin.id, { waive_reason: 'FX: all-cash purchase from confirmed capital, no lender' }), 200);
  const ent = expect('11.4 administrator proposes the acquiring entity', await request('POST', '/api/estatenex/legal-entities', A, { legal_name: 'FX Holdings LLC', entity_type: 'llc', formation_state: 'IL' }), 200);
  expect('11.5 an administrator cannot activate it', await request('POST', `/api/estatenex/legal-entities/${ent.json.id}/activate`, A), 403);
  const amend = await request('POST', `/api/estatenex/deals/${id}/approvals`, A, { action: 'amend', note: 'FX set entity' });
  await request('POST', `/api/estatenex/approvals/${amend.json.id}/decide`, F, { decision: 'approved' });
  expect('11.6 setting the entity after offer approval uses the approved amendment', await request('PUT', `/api/estatenex/deals/${id}/terms`, A, { acquiring_entity_id: ent.json.id }), 200);
  expect('11.7 closing approval needs the founder\'s approval', await mv('closing_approved'), 409);
  const ca = await request('POST', `/api/estatenex/deals/${id}/approvals`, A, { action: 'enter:closing_approved' });
  await request('POST', `/api/estatenex/approvals/${ca.json.id}/decide`, F, { decision: 'approved' });
  const inactive = expect('11.8 even approved, closing with a proposed (inactive) entity is refused', await mv('closing_approved'), 409);
  if (/entity must be active/.test(inactive.body)) ok('11.8b the refusal names the inactive entity'); else bad(`11.8b ${inactive.body.slice(0, 200)}`);
  expect('11.9 the founder activates the entity', await request('POST', `/api/estatenex/legal-entities/${ent.json.id}/activate`, F), 200);
  expect('11.10 → closing approved', await mv('closing_approved'), 200);
  expect('11.11 closing without the closing statement and recorded deed is refused', await mv('closed'), 409);
  const cs = await ms('closing_statement'); const dr = await ms('deed_recorded');
  await done(cs.id, { evidence_document_id: (await up(P, 'other', 'FX-ALTA')).json.id });
  expect('11.12 recorded deed to the entity', await done(dr.id, { evidence_document_id: (await up(P, 'recorded_deed', 'FX-DEED-2', A, '&recording_date=2026-12-14')).json.id }), 200);
  expect('11.13 → closed', await mv('closed'), 200);
  const h = await one(`SELECT acquisition_price::numeric AS price, entity_id FROM estatenex_property_holdings WHERE deal_id=$1`, [id]);
  if (h && Math.round(Number(h.price) * 100) === offerCents - D(500) && Number(h.entity_id) === Number(ent.json.id)) ok(`11.14 the holding is recorded at the approved price ($${Number(h.price).toLocaleString()}) to the entity`);
  else bad(`11.14 holding: ${JSON.stringify(h)}`);

  console.log('\n── 12. history and audit');
  const g = expect('12.1 the deal reads back with its history', await request('GET', `/api/estatenex/deals/${id}`, A), 200);
  const hist = g.json ? g.json.history : [];
  if (hist.length >= 17 && hist[hist.length - 1].to_stage === 'closed') ok(`12.2 ${hist.length} stage changes recorded, ending at closed`); else bad(`12.2 history: ${hist.length}`);
  if (hist.filter((x) => x.approval_ref_id).length === 3) ok('12.3 three founder approvals are linked to the gated moves'); else bad(`12.3 approval links: ${hist.filter((x) => x.approval_ref_id).length}`);
  const consumed = (await one(`SELECT COUNT(*)::int n FROM estatenex_approval_refs WHERE deal_id=$1 AND consumed_at IS NOT NULL`, [id])).n;
  if (consumed === 4) ok('12.4 every approval relied on is consumed (three stages + one amendment)'); else bad(`12.4 consumed approvals: ${consumed}`);
  const audit = (await one(`SELECT COUNT(*)::int n FROM estatenex_audit_log WHERE table_name='estatenex_deals' AND row_id=$1 AND actor=$2`, [id, u.admin.id])).n;
  if (audit >= 15) ok(`12.5 ${audit} deal changes audited to the administrator`); else bad(`12.5 audited deal changes: ${audit}`);
  const del = await query(`DELETE FROM estatenex_deal_stage_history WHERE deal_id=$1`, [id]).then(() => 'deleted', (e) => e.code);
  if (del === '23514') ok('12.6 stage history cannot be deleted'); else bad(`12.6 deleting history → ${del}`);
  if (g.json && g.json.terms_history.length >= 4) ok(`12.7 ${g.json.terms_history.length} offer versions visible from the audit log`); else bad('12.7 terms history missing');
  expect('12.8 a closed deal cannot be moved back', await mv('closing_approved', 'FX'), 409);

  console.log('\n── 13. a rejected investment and insufficient capital (second property)');
  const d2 = (await request('POST', '/api/estatenex/deals', A, { property_id: P2, strategy: 'fix_and_flip' })).json.id;
  const mv2 = (to, reason) => request('POST', `/api/estatenex/deals/${d2}/transition`, A, { to, reason });
  for (const s of ['ownership_research', 'owner_verified', 'contact_verification', 'underwriting']) await mv2(s);
  expect('13.1 compliance review stage needs a saved underwriting', await mv2('compliance_review'), 409);
  const poor = expect('13.2 underwriting a property that cannot meet the policy', await request('POST', `/api/estatenex/properties/${P2}/underwriting`, A,
    { inputs: { arv: { conservative_cents: D(90000) }, renovation: { tier: 'medium' }, capital: { available_cents: D(200000), protected_reserve_cents: D(40000) } } }), 200);
  if (poor.json && poor.json.ceilings.recommended_ceiling_cents === null) ok('13.3 no profitable offer exists'); else bad(`13.3 ${poor.body.slice(0, 200)}`);
  const thin = expect('13.4 underwriting with insufficient capital', await request('POST', `/api/estatenex/properties/${P2}/underwriting`, A,
    { inputs: { arv: { conservative_cents: D(230000) }, renovation: { tier: 'light' }, capital: { available_cents: D(50000), protected_reserve_cents: D(40000) } } }), 200);
  if (thin.json && thin.json.findings.some((f) => /insufficient capital/.test(f)) && thin.json.ceilings.recommended_ceiling_cents === null) ok('13.5 reported as insufficient capital, with no ceiling'); else bad(`13.5 ${thin.body.slice(0, 300)}`);
  await mv2('compliance_review');
  await request('PUT', `/api/estatenex/deals/${d2}/terms`, A, { offer: { amount_cents: D(50000) } });
  // The offer stage is several approvals away for this deal; ask the same rule the transition applies.
  const dealRow = await one(`SELECT * FROM estatenex_deals WHERE id=$1`, [d2]);
  const why = await require('../src/lib/estatenex/deals').unmet(query, dealRow, 'offer_prepared');
  if (why.some((w) => /recommended ceiling/.test(w))) ok(`13.6 no offer can be prepared: "${why.join('; ')}"`); else bad(`13.6 unmet for offer_prepared: ${JSON.stringify(why)}`);
  expect('13.8 the deal is rejected with a reason', await mv2('rejected', 'FX: does not meet the investment policy or capital'), 200);
  expect('13.9 a rejected deal takes no new milestones', await request('POST', `/api/estatenex/deals/${d2}/milestones`, A, { kind: 'inspection' }), 409);
  // Investor disposition (assignment): the route exists, but in Illinois it is blocked until counsel reviews it,
  // and bad economics never reach an offer through it either (synthetic fixture property only).
  expect('13.10 an associate cannot open an assignment deal', await request('POST', '/api/estatenex/deals', T, { property_id: P2, strategy: 'wholesale' }), 403);
  const dw = expect('13.11 administrator opens a wholesale (assignment) deal on the rejected property', await request('POST', '/api/estatenex/deals', A, { property_id: P2, strategy: 'wholesale' }), 200).json.id;
  const mvw = (to, reason) => request('POST', `/api/estatenex/deals/${dw}/transition`, A, { to, reason });
  for (const s of ['ownership_research', 'owner_verified', 'contact_verification', 'underwriting', 'compliance_review']) await mvw(s);
  const crw = expect('13.12 founder records the compliance review without counsel', await request('POST', `/api/estatenex/deals/${dw}/compliance-reviews`, F, {}), 200).json;
  const fw = JSON.stringify((crw && crw.findings) || []);
  if (crw && crw.result === 'fail' && /RELA_ASSIGNMENT_REVIEW/.test(fw)) ok('13.13 Illinois assignment review fails without counsel (RELA_ASSIGNMENT_REVIEW)'); else bad(`13.13 ${JSON.stringify(crw).slice(0, 300)}`);
  expect('13.14 no outreach on an assignment deal without a passing review', await mvw('outreach_approved'), 409);
  await request('PUT', `/api/estatenex/deals/${dw}/terms`, A, { offer: { amount_cents: D(50000) } });
  const dwRow = await one(`SELECT * FROM estatenex_deals WHERE id=$1`, [dw]);
  const whyW = await require('../src/lib/estatenex/deals').unmet(query, dwRow, 'offer_prepared');
  if (whyW.some((w) => /recommended ceiling/.test(w))) ok('13.15 bad economics block the assignment offer too: not passed to another investor'); else bad(`13.15 ${JSON.stringify(whyW)}`);
  expect('13.16 the assignment deal is rejected with a reason', await mvw('rejected', 'FX: economics fail; assignment not counsel-approved'), 200);

  console.log('\n── 14. source controls (module B0)');
  expect('14.1 enabling collection without an authorised review is refused by the database', await request('POST', '/api/estatenex/sources/fx_recorder/collection', A, { enabled: true }), 409);
  expect('14.2 a review with too short a basis is refused', await request('POST', '/api/estatenex/sources/fx_recorder/access-review', A, { decision: 'authorized', basis: 'ok' }), 400);
  expect('14.3 an associate cannot record an access review', await request('POST', '/api/estatenex/sources/fx_recorder/access-review', T, { decision: 'prohibited', basis: 'FX basis long enough to pass the length rule' }), 403);
  expect('14.4 administrator records a manual-only review', await request('POST', '/api/estatenex/sources/fx_recorder/access-review', A, { decision: 'manual_only', basis: 'FX: recorder confirmed manual lookups only, no automation' }), 200);
  const s = await one(`SELECT access_status, collection_enabled FROM estatenex_sources WHERE key='fx_recorder'`);
  if (s.access_status === 'manual_only' && s.collection_enabled === false) ok('14.5 recorded, and collection stays off'); else bad(`14.5 ${JSON.stringify(s)}`);
}

let CLUSTER = null;   // stopped in finally, whatever happens
async function main() {
  const db = startTlsCluster(PG_PORT, 'enlife-');
  CLUSTER = db;
  if (!db) notExecuted('no Postgres server available — the lifecycle check needs a real cluster');
  const env = { ...process.env, DATABASE_URL: db.url, DATABASE_CA_CERT_FILE: db.ca, JWT_SECRET,
    ADMIN_EMAIL: 'life-admin@example.invalid', ADMIN_PASSWORD: 'Life-Only-91', NODE_ENV: 'test', RESEND_API_KEY: '', ANTHROPIC_API_KEY: '' };
  delete env.MIGRATION_DATABASE_URL;
  delete env.ESTATENEX_DAILY_CYCLE_ENABLED;
  try {
    execFileSync(process.execPath, ['scripts/migrate.js'], { cwd: ROOT, env, stdio: 'pipe' });
    execFileSync(process.execPath, ['scripts/migrate-invite-products.js'], { cwd: ROOT, env, stdio: 'pipe' });
    ok('fresh database migrated by the real runner');
  } catch (e) { bad(`migration failed: ${String(e.stdout || '').slice(-600)}`); return db; }
  process.env.DATABASE_URL = db.url;
  process.env.DATABASE_CA_CERT_FILE = db.ca;
  const { query } = require('../src/lib/db');
  const jwt = require('jsonwebtoken');
  const u = await fixtures(query, jwt);
  // The production configuration: product boundary in shadow, permissions enforced for the EstateNex team.
  const app = await startApp(env, { PRODUCT_BOUNDARY_MODE: 'shadow', PERMISSIONS_ENFORCE_ROLES: 'estatenex_team' });
  try { await exercise(u, query); } finally { await stopApp(app); }
  return db;
}

main()
  .catch((e) => { bad(`harness error: ${e.stack || e.message}`); })
  .finally(() => {
    if (CLUSTER) { try { stopTlsCluster(CLUSTER); } catch (_) {} }
    console.log(fail ? `\n${fail} check(s) failed, ${passed} passed` : `\nthe acquisition lifecycle holds: ${passed} checks`);
    process.exit(fail ? 1 : 0);
  });
