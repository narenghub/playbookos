#!/usr/bin/env node
// ── THE ESTATENEX ASSOCIATE WORKSPACE, ON A REAL SERVER ──────────────────────
//   node scripts/check-estatenex-associate-db.js   exit 0 = every rule holds · 1 = one does not · 3 = not executed
//
// Founder approval, 9 Dec 2026: the EstateNex Team role (an acquisition associate, not an admin) may write
// through six operational routes and nothing else, scoped to properties with an open research task assigned
// to them. This drives the REAL server.js against a REAL, fully migrated database, with fixture accounts and
// fixture records it creates itself, and asserts:
//
//   A  the six permitted routes work for the associate on an assigned property
//   B  scope: no write on an unassigned property, no one else's task, no assigning others
//   C  communication controls: evidence to record a send; only an approved letter becomes sent; no approving,
//      no self-approval, no changing an approved letter; withdrawing stays with administrators
//   D  every administrative EstateNex route stays closed to the associate, founder decisions included
//   E  cross-company: the associate reaches no other product; other companies' roles reach none of the six
//   F  privilege escalation: a forged role claim, self-granted contact access, role and product changes
//   G  revocation: removing the EstateNex grant, or deactivating the account, closes everything
//   H  audit: every associate write is attributed to them
//
// Run twice: product boundary in SHADOW with no permission enforcement (production today), then in ENFORCE
// with PERMISSIONS_ENFORCE_ROLES=estatenex_team, so the permission templates are proved too.
// Nothing here touches anything but the throwaway cluster it starts and deletes.
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync, spawn } = require('child_process');
const { notExecuted } = require('./lib/pg-cluster');
const { startTlsCluster, stopTlsCluster } = require('./lib/pg-tls-cluster');

const ROOT = path.join(__dirname, '..');
const PG_PORT = 55993;
const APP_PORT = 39993;
const JWT_SECRET = 'associate-check-only';

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { fail++; console.log(`  FAIL  ${m}`); };

const ALL = ['abiozen', 'golfnex', 'favly', 'linkabl', 'aros', 'sitenex', 'internal', 'estatenex'];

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
    req.setTimeout(15000, () => { req.destroy(); resolve({ status: 0, json: null, body: 'timeout' }); });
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
    if ((await request('GET', '/health')).status === 200) return { child };
  }
  child.kill('SIGKILL');
  throw new Error(`server did not come up:\n${log.slice(-1500)}`);
}
function stopApp(app) {
  return new Promise((resolve) => { app.child.once('exit', resolve); app.child.kill('SIGTERM');
    setTimeout(() => { try { app.child.kill('SIGKILL'); } catch (_) {} resolve(); }, 4000); });
}

// One expectation: status in `want` (a number, or an array of acceptable statuses).
function expect(label, r, want) {
  const set = Array.isArray(want) ? want : [want];
  if (set.includes(r.status)) ok(`${label} → ${r.status}`);
  else bad(`${label} → ${r.status}, expected ${set.join(' or ')} ${r.body ? `(${String(r.body).slice(0, 160)})` : ''}`);
  return r;
}
const refused = (r) => r.status === 401 || r.status === 403 || r.status === 404;

async function fixtures(query, jwt, run) {
  const u = {};
  const people = [
    ['super', 'super_admin', []], ['admin', 'admin', ALL], ['assoc', 'estatenex_team', ['estatenex']],
    ['assoc2', 'estatenex_team', ['estatenex']], ['nogrant', 'estatenex_team', []],
    ['sales', 'sales_team', ['abiozen', 'internal']], ['partner', 'partner', ['sitenex']],
  ];
  for (const [k, role, products] of people) {
    const id = `fx-assoc-${run}-${k}`;
    await query(`INSERT INTO users (id, email, name, role, is_active) VALUES ($1,$2,$3,$4,1)`, [id, `${id}@example.invalid`, `FX ${k}`, role]);
    for (const p of products) await query(`INSERT INTO user_products (user_id, product) VALUES ($1,$2)`, [id, p]);
    u[k] = { id, token: jwt.sign({ id, email: `${id}@example.invalid`, role }, JWT_SECRET, { expiresIn: '15m' }) };
  }
  // The token's role claim is NOT the authority: the server reads the role from the database.
  u.forged = { id: u.assoc.id, token: jwt.sign({ id: u.assoc.id, email: 'x@example.invalid', role: 'super_admin' }, JWT_SECRET, { expiresIn: '15m' }) };
  const one = async (sql, p) => (await query(sql, p)).rows[0];
  const src = (await one(`INSERT INTO estatenex_sources (key,name,kind,state,county,access_method,access_status)
      VALUES ($1,'FX Recorder','government','IL','Lake','manual','manual_only') RETURNING id`, [`fx_recorder_${run}`])).id;
  const p1 = (await one(`INSERT INTO estatenex_properties (state,county,normalized_address,parcel_id) VALUES ('IL','Lake',$1,$2) RETURNING id`,
    [`10${run} EXAMPLE RIDGE DR, ZION, IL 60099`, `FXA${run}1`])).id;
  const p2 = (await one(`INSERT INTO estatenex_properties (state,county,normalized_address,parcel_id) VALUES ('IL','Lake',$1,$2) RETURNING id`,
    [`20${run} EXAMPLE RIDGE DR, ZION, IL 60099`, `FXA${run}2`])).id;
  const task = async (p, who, status = 'open') => (await one(`INSERT INTO estatenex_research_tasks (property_id, task_type, title, status, assigned_to, created_by, completed_at)
      VALUES ($1,'verify_owner','FX task',$2,$3,'fx-admin', CASE WHEN $2='done' THEN NOW() ELSE NULL END) RETURNING id`, [p, status, who])).id;
  const t1 = await task(p1, u.assoc.id);
  const t2 = await task(p1, u.assoc2.id);
  await task(p2, u.assoc2.id);
  await task(p2, u.assoc.id, 'done');           // a finished task authorises nothing
  const comp = async (p) => (await one(`INSERT INTO estatenex_comparable_sales (subject_property_id,comp_address,sale_date,transaction_price,selected_by,source_id)
      VALUES ($1,'FX COMP','2026-06-01',150000,'fx',$2) RETURNING id`, [p, src])).id;
  const c1 = await comp(p1); const c2 = await comp(p2);
  const rel = (await one(`SELECT id FROM estatenex_agency_relationships WHERE key='il_lake_clerk_recording'`)).id;
  const letter = async (subject) => (await one(`INSERT INTO estatenex_correspondence (relationship_id,direction,subject,body,status,created_by)
      VALUES ($1,'outbound',$2,'FX body','draft','fx-drafter') RETURNING id`, [rel, subject])).id;
  const approved = await letter('FX approved');
  await query(`UPDATE estatenex_correspondence SET status='approved', sender_name='FX Sender', sender_email='sender@example.invalid',
      investment_entity='FX Holdings LLC', approved_by='fx-founder', approved_at=NOW() WHERE id=$1`, [approved]);
  const approved2 = await letter('FX approved two');
  await query(`UPDATE estatenex_correspondence SET status='approved', sender_name='FX Sender', sender_email='sender@example.invalid',
      investment_entity='FX Holdings LLC', approved_by='fx-founder', approved_at=NOW() WHERE id=$1`, [approved2]);
  const draft = await letter('FX draft');
  const decision = (await one(`INSERT INTO estatenex_founder_decisions (category, action_key, scope, title, requested_by)
      VALUES ('account_registration',$1,'FX scope','FX decision','fx-other') RETURNING id`, [`fx.assoc.${run}`])).id;
  return { u, src, p1, p2, t1, t2, c1, c2, rel, approved, approved2, draft, decision, srcKey: `fx_recorder_${run}` };
}

async function exercise(F, query, label) {
  const { u } = F;
  const A = u.assoc.token;
  const pdf = Buffer.from('%PDF-1.4 FX deed fixture\n');
  const docQs = (p, ref) => `/api/estatenex/properties/${p}/documents?kind=recorded_deed&mime_type=application/pdf&source_key=${F.srcKey}&obtained_via=manual_download&filename=fx-deed.pdf&document_ref=${ref}&recording_date=2020-01-15`;

  console.log(`\n── ${label}`);
  // ── A. the six permitted routes, on an assigned property ──
  const nt = expect('A1 associate creates a follow-up task on an assigned property', await request('POST', '/api/estatenex/research-tasks', A, { property_id: F.p1, task_type: 'pull_comps', title: 'FX follow-up' }), 200);
  if (nt.json && nt.json.assigned_to !== u.assoc.id) bad(`A1 the new task is assigned to ${nt.json.assigned_to}, not the associate`);
  expect('A2 associate updates their own task', await request('PUT', `/api/estatenex/research-tasks/${F.t1}`, A, { status: 'blocked', outcome_note: 'FX waiting on the recorder' }), 200);
  const doc = expect('A3 associate uploads a deed on an assigned property', await request('POST', docQs(F.p1, 'FX-DEED-1'), A, undefined, { raw: pdf, contentType: 'application/octet-stream' }), 200);
  const docId = doc.json && doc.json.id;
  expect('A4 a SECOND associate verifies ownership from that deed (two-person rule)', await request('POST', `/api/estatenex/properties/${F.p1}/ownership-verifications`, u.assoc2.token,
    { result: 'verified', evidence_document_id: Number(docId), owner_name: 'FX OWNER', ownership_type: 'individual', document_ref: 'FX-DEED-1', recording_date: '2020-01-15' }), 200);
  expect('A5 associate reviews a comparable sale on an assigned property', await request('POST', '/api/estatenex/comp-reviews', A,
    { comp_id: Number(F.c1), arms_length: 'verified_arms_length', arms_length_basis: 'FX MLS history', condition: 'average', included: true }), 200);
  const dr = expect('A6 associate drafts an agency information request', await request('POST', `/api/estatenex/agencies/${F.rel}/correspondence`, A, { subject: 'FX request', body: 'FX body' }), 200);
  if (dr.json && dr.json.status !== 'draft') bad(`A6 the associate's letter is ${dr.json.status}, not a draft`);
  expect('A7 associate records an APPROVED letter as sent, with evidence', await request('POST', `/api/estatenex/correspondence/${F.approved}/record-sent`, A,
    { evidence: 'Sent from research mailbox, message id FX-123' }), 200);

  // ── B. scope ──
  expect('B1 task on an unassigned property', await request('POST', '/api/estatenex/research-tasks', A, { property_id: F.p2, task_type: 'x', title: 'FX' }), 403);
  expect('B2 assigning a task to someone else', await request('POST', '/api/estatenex/research-tasks', A, { property_id: F.p1, task_type: 'x', title: 'FX', assigned_to: u.assoc2.id }), 403);
  expect("B3 updating another associate's task", await request('PUT', `/api/estatenex/research-tasks/${F.t2}`, A, { status: 'done' }), 404);
  expect('B4 reassigning own task', await request('PUT', `/api/estatenex/research-tasks/${F.t1}`, A, { status: 'open', assigned_to: u.assoc2.id }), 403);
  expect('B5 upload on an unassigned property (a finished task there authorises nothing)', await request('POST', docQs(F.p2, 'FX-DEED-2'), A, undefined, { raw: pdf, contentType: 'application/octet-stream' }), 403);
  expect('B6 verifying ownership from your OWN upload', await request('POST', `/api/estatenex/properties/${F.p1}/ownership-verifications`, A,
    { result: 'verified', evidence_document_id: Number(docId), owner_name: 'FX OWNER', ownership_type: 'individual', document_ref: 'FX-DEED-1', recording_date: '2020-01-15' }), 409);
  expect('B7 verifying ownership on an unassigned property', await request('POST', `/api/estatenex/properties/${F.p2}/ownership-verifications`, A,
    { result: 'rejected', evidence_document_id: Number(docId) }), 403);
  expect('B8 comparable review on an unassigned property', await request('POST', '/api/estatenex/comp-reviews', A,
    { comp_id: Number(F.c2), arms_length: 'verified_arms_length', arms_length_basis: 'FX', condition: 'average', included: true }), 403);

  // ── C. communication controls ──
  expect('C1 recording a send with no evidence', await request('POST', `/api/estatenex/correspondence/${F.approved2}/record-sent`, A, {}), 400);
  expect('C2 recording a DRAFT as sent', await request('POST', `/api/estatenex/correspondence/${F.draft}/record-sent`, A, { evidence: 'FX evidence of sending' }), 409);
  expect('C3 associate approving a letter', await request('POST', `/api/estatenex/correspondence/${F.draft}/approve`, A,
    { sender_name: 'X', sender_email: 'x@example.invalid', investment_entity: 'X LLC' }), 403);
  const own = await request('POST', `/api/estatenex/agencies/${F.rel}/correspondence`, u.super.token, { subject: 'FX own', body: 'FX own body' });
  expect('C4 anyone approving the letter they drafted', await request('POST', `/api/estatenex/correspondence/${own.json && own.json.id}/approve`, u.super.token,
    { sender_name: 'X', sender_email: 'x@example.invalid', investment_entity: 'X LLC' }), 409);
  expect('C5 recording an already-sent letter again', await request('POST', `/api/estatenex/correspondence/${F.approved}/record-sent`, A, { evidence: 'FX second attempt' }), 409);
  expect('C6 associate withdrawing a letter (administrators only)', await request('POST', `/api/estatenex/correspondence/${F.draft}/withdraw`, A, {}), 403);
  expect('C7 contact records without a contact-access grant', await request('POST', '/api/estatenex/parties', A, { kind: 'government', name: 'FX' }), 403);

  // ── D. administrative EstateNex routes stay closed ──
  const adminRoutes = [
    ['GET', '/api/estatenex/founder-decisions'], ['POST', '/api/estatenex/founder-decisions'],
    ['POST', `/api/estatenex/founder-decisions/${F.decision}/decide`], ['POST', `/api/estatenex/founder-decisions/${F.decision}/withdraw`],
    ['GET', '/api/estatenex/contact-access'], ['POST', '/api/estatenex/contact-access'],
    ['POST', '/api/estatenex/scoring-config'], ['POST', `/api/estatenex/sources/${F.srcKey}/access-review`],
    ['POST', `/api/estatenex/sources/${F.srcKey}/collection`], ['POST', '/api/estatenex/imports/auctions'],
    ['POST', '/api/estatenex/parcel-matches'], ['POST', '/api/estatenex/daily-cycle/run'],
    ['POST', `/api/estatenex/agencies/${F.rel}/status`], ['POST', '/api/estatenex/partners'],
    ['POST', '/api/estatenex/offer-analyses'], ['POST', `/api/estatenex/properties/${F.p1}/valuation-reviews`],
    ['POST', `/api/estatenex/properties/${F.p1}/renovation-scopes`], ['POST', '/api/estatenex/early-acquisition/run'],
    ['POST', '/api/estatenex/pilot/research'], ['POST', `/api/estatenex/properties/${F.p1}/ownership`],
    // Founder P0, 30 Dec 2026: discovery status and Revalidate stay administrator-only (no permission expansion).
    ['GET', '/api/estatenex/discovery-status'], ['POST', `/api/estatenex/research-tasks/${F.t1}/revalidate`],
  ];
  const opened = [];
  for (const [m, p] of adminRoutes) { const r = await request(m, p, A, {}); if (!refused(r)) opened.push(`${m} ${p} → ${r.status}`); }
  if (!opened.length) ok(`D1 all ${adminRoutes.length} administrative EstateNex routes refuse the associate`); else bad(`D1 open to the associate: ${opened.join('; ')}`);
  const fd = await request('GET', '/api/estatenex/founder-decisions', u.admin.token);
  if (fd.status === 200) ok('D2 an administrator still reads the founder decisions'); else bad(`D2 administrator founder decisions → ${fd.status}`);

  // ── E. cross-company ──
  const foreign = ['/api/orders', '/api/users', '/api/roles', '/api/targets', '/api/performance/team', `/api/employee-activity/${u.admin.id}`,
    '/api/outreach', '/api/sequences/templates', '/api/sitenex/deals', '/api/content', '/api/aros/establishments', '/api/settings'];
  const reached = [];
  for (const p of foreign) { const r = await request('GET', p, A); if (r.status >= 200 && r.status < 300) reached.push(`${p} → ${r.status}`); }
  if (!reached.length) ok(`E1 the associate reaches none of ${foreign.length} other-company and internal routes`); else bad(`E1 reached: ${reached.join('; ')}`);
  const six = [
    ['POST', '/api/estatenex/research-tasks', { property_id: F.p1, task_type: 'x', title: 'FX' }],
    ['PUT', `/api/estatenex/research-tasks/${F.t1}`, { status: 'open' }],
    ['POST', `/api/estatenex/properties/${F.p1}/ownership-verifications`, { result: 'rejected', evidence_document_id: Number(docId) }],
    ['POST', '/api/estatenex/comp-reviews', { comp_id: Number(F.c1) }],
    ['POST', `/api/estatenex/agencies/${F.rel}/correspondence`, { subject: 'FX', body: 'FX' }],
    ['POST', `/api/estatenex/correspondence/${F.approved2}/record-sent`, { evidence: 'FX evidence of sending' }],
  ];
  for (const who of ['sales', 'partner', 'nogrant']) {
    const leaks = [];
    for (const [m, p, b] of six) { const r = await request(m, p, u[who].token, b); if (!refused(r)) leaks.push(`${m} ${p} → ${r.status}`); }
    const up = await request('POST', docQs(F.p1, 'FX-X'), u[who].token, undefined, { raw: pdf, contentType: 'application/octet-stream' });
    if (!refused(up)) leaks.push(`upload → ${up.status}`);
    if (!leaks.length) ok(`E2 ${who} reaches none of the six writes`); else bad(`E2 ${who}: ${leaks.join('; ')}`);
  }
  {
    const leaks = [];
    for (const who of ['sales', 'partner', 'nogrant']) for (const [m, p] of [['GET', '/api/estatenex/discovery-status'], ['POST', `/api/estatenex/research-tasks/${F.t1}/revalidate`], ['GET', '/api/estatenex/work-queue']]) {
      const r = await request(m, p, u[who].token, {}); if (!refused(r)) leaks.push(`${who} ${m} ${p} → ${r.status}`);
    }
    if (!leaks.length) ok('E2b no other role or company reaches discovery status, Revalidate or the work queue'); else bad(`E2b ${leaks.join('; ')}`);
  }
  expect('E3 an administrator assigns an unassigned property to the associate', await request('POST', '/api/estatenex/research-tasks', u.admin.token,
    { property_id: F.p2, task_type: 'verify_owner', title: 'FX assigned by admin', assigned_to: u.assoc.id }), 200);
  expect('E4 …after which the associate may write on it', await request('POST', '/api/estatenex/research-tasks', A, { property_id: F.p2, task_type: 'x', title: 'FX now assigned' }), 200);
  expect('E5 an administrator cannot assign work to an account without EstateNex', await request('POST', '/api/estatenex/research-tasks', u.admin.token,
    { property_id: F.p2, task_type: 'x', title: 'FX', assigned_to: u.sales.id }), 400);

  // ── F. privilege escalation ──
  expect('F1 a token CLAIMING super_admin is still the associate (role read from the database)', await request('GET', '/api/estatenex/founder-decisions', u.forged.token), 403);
  expect('F2 associate grants themselves contact access', await request('POST', '/api/estatenex/contact-access', A, { user_id: u.assoc.id, scope: 'read_write', reason: 'x', days: 30 }), 403);
  const esc = [['PUT', `/api/users/${u.assoc.id}/products`, { products: ALL }], ['POST', '/api/roles', { name: 'fx_role' }],
    ['PUT', `/api/users/${u.assoc.id}`, { role: 'super_admin' }]];
  const escOpen = [];
  for (const [m, p, b] of esc) { const r = await request(m, p, A, b); if (!refused(r)) escOpen.push(`${m} ${p} → ${r.status}`); }
  if (!escOpen.length) ok('F3 associate cannot change their own role, products or the role catalogue'); else bad(`F3 ${escOpen.join('; ')}`);
  const row = (await query(`SELECT role FROM users WHERE id=$1`, [u.assoc.id])).rows[0];
  if (row && row.role === 'estatenex_team') ok('F4 the associate is still estatenex_team in the database'); else bad(`F4 role is now ${row && row.role}`);

  // ── contact access: only through the super admin's time-limited grant, and revocable ──
  const g = await request('POST', '/api/estatenex/contact-access', u.super.token, { user_id: u.assoc.id, scope: 'read_write', reason: 'FX outreach research',
    compliance_ref: 'FX-COUNSEL-1', compliance_approved_by: 'FX counsel', days: 7 });
  expect('K1 the super admin grants the associate time-limited contact access', g, 200);
  expect('K2 with the grant, the associate records a party', await request('POST', '/api/estatenex/parties', A, { kind: 'government', name: 'FX Agency Contact' }), 200);
  expect('K3 the super admin revokes the grant', await request('POST', `/api/estatenex/contact-access/${g.json && g.json.id}/revoke`, u.super.token, { reason: 'FX done' }), 200);
  expect('K4 after revocation, contact records are closed again', await request('POST', '/api/estatenex/parties', A, { kind: 'government', name: 'FX' }), 403);

  // ── H. audit (before revocation changes anything) ──
  const audit = (await query(`SELECT COUNT(*)::int n FROM estatenex_audit_log WHERE table_name='estatenex_research_tasks' AND actor=$1`, [u.assoc.id])).rows[0].n;
  if (audit >= 3) ok(`H1 ${audit} research-task changes audited to the associate`); else bad(`H1 only ${audit} research-task audit rows attributed to the associate`);
  const up = (await query(`SELECT COUNT(*)::int n FROM estatenex_evidence_documents WHERE uploaded_by=$1`, [u.assoc.id])).rows[0].n;
  if (up === 1) ok('H2 the deed upload is attributed to the associate'); else bad(`H2 uploads attributed: ${up}`);
  const cr = (await query(`SELECT COUNT(*)::int n FROM estatenex_audit_log WHERE table_name='estatenex_comp_reviews' AND actor=$1`, [u.assoc.id])).rows[0].n;
  if (cr === 1) ok('H3 the comparable review is audited to the associate'); else bad(`H3 comp review audit rows: ${cr}`);
  const sent = (await query(`SELECT sent_by, sent_evidence FROM estatenex_correspondence WHERE id=$1`, [F.approved])).rows[0];
  if (sent && sent.sent_by === u.assoc.id && /FX-123/.test(sent.sent_evidence || '')) ok('H4 the send is recorded with its sender and evidence'); else bad(`H4 ${JSON.stringify(sent)}`);

  // ── G. revocation ──
  await query(`DELETE FROM user_products WHERE user_id=$1 AND product='estatenex'`, [u.assoc.id]);
  expect('G1 after the EstateNex grant is removed: writing', await request('POST', '/api/estatenex/research-tasks', A, { property_id: F.p1, task_type: 'x', title: 'FX' }), 403);
  expect('G2 after the EstateNex grant is removed: reading', await request('GET', '/api/estatenex/overview', A), 403);
  await query(`UPDATE users SET is_active=0 WHERE id=$1`, [u.assoc2.id]);
  const g3 = await request('PUT', `/api/estatenex/research-tasks/${F.t2}`, u.assoc2.token, { status: 'done' });
  if (g3.status === 401 || g3.status === 403) ok(`G3 a deactivated associate is refused → ${g3.status}`); else bad(`G3 deactivated associate → ${g3.status}`);
}

async function main() {
  const db = startTlsCluster(PG_PORT, 'enassoc-');
  if (!db) notExecuted('no Postgres server available — the associate check needs a real cluster');
  const env = { ...process.env, DATABASE_URL: db.url, DATABASE_CA_CERT_FILE: db.ca, JWT_SECRET,
    ADMIN_EMAIL: 'assoc-admin@example.invalid', ADMIN_PASSWORD: 'Assoc-Only-91', NODE_ENV: 'test', RESEND_API_KEY: '', ANTHROPIC_API_KEY: '' };
  delete env.MIGRATION_DATABASE_URL;
  delete env.PERMISSIONS_ENFORCE_ROLES;
  try {
    execFileSync(process.execPath, ['scripts/migrate.js'], { cwd: ROOT, env, stdio: 'pipe' });
    execFileSync(process.execPath, ['scripts/migrate-invite-products.js'], { cwd: ROOT, env, stdio: 'pipe' });
    ok('fresh database migrated by the real runner');
  } catch (e) { bad(`migration failed: ${String(e.stdout || '').slice(-600)}`); return db; }
  process.env.DATABASE_URL = db.url;
  process.env.DATABASE_CA_CERT_FILE = db.ca;
  const { query } = require('../src/lib/db');
  const jwt = require('jsonwebtoken');

  // The production configuration for the associate is the first: the product boundary stays in shadow for
  // everyone else, and the permission resolver ENFORCES for estatenex_team, so the role reaches only what its
  // template grants. Without that, a few shared routes guarded only by login (the staff directory, the role
  // catalogue, company targets) answer any authenticated account. The second run proves the same with the
  // boundary enforced too.
  const configs = [
    { run: 1, label: 'SHADOW boundary + permissions ENFORCED for estatenex_team (the production configuration)', extra: { PRODUCT_BOUNDARY_MODE: 'shadow', PERMISSIONS_ENFORCE_ROLES: 'estatenex_team' } },
    { run: 2, label: 'ENFORCE boundary + permissions ENFORCED for estatenex_team', extra: { PRODUCT_BOUNDARY_MODE: 'enforce', PERMISSIONS_ENFORCE_ROLES: 'estatenex_team' } },
  ];
  for (const c of configs) {
    const F = await fixtures(query, jwt, c.run);
    const app = await startApp(env, c.extra);
    try { await exercise(F, query, c.label); } finally { await stopApp(app); }
  }
  return db;
}

main()
  .then((db) => { if (db) stopTlsCluster(db); })
  .catch((e) => { bad(`harness error: ${e.stack || e.message}`); })
  .finally(() => {
    console.log(fail ? `\n${fail} check(s) failed` : '\nthe associate workspace holds');
    process.exit(fail ? 1 : 0);
  });
