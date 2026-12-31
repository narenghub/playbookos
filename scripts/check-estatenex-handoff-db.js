#!/usr/bin/env node
// ── ESTATENEX → PLAYNEXA ONE HANDOFF, OVER HTTP, ON A REAL DATABASE ──────────
//
//   node scripts/check-estatenex-handoff-db.js   exit 0 = every claim holds · 1 = one does not · 3 = not executed
//
// A fresh, credible manual import must become exactly ONE assigned EstateNex task and exactly ONE
// pending item in the shared PlayNexa One approval queue, carrying the evidence, the approved contact
// channel and an information-only draft. Approving it creates a task for a person and sends NOTHING.
//
//   H1  a fresh import opens one task and queues one draft-only inquiry, through the real route
//   H2  the queued item cites its evidence, names only the record's contact role, and passes the wording rules
//   H3  replays (identical file, changed file, direct re-run) never queue a second item
//   H4  stale, cancelled and past sales queue nothing
//   H5  an associate and a sales user can neither list nor decide approvals
//   H6  approval creates one daily task for the assignee; no email, no outreach record, no deal
//   H7  rejection creates nothing
//   H8  negative controls: each guard is what stops its case
//
// ALL DATA IS SYNTHETIC FIXTURE DATA ("Fixture …"). NOTHING HERE IS A REAL OPPORTUNITY.
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync, spawn } = require('child_process');
const { notExecuted } = require('./lib/pg-cluster');
const { startTlsCluster, stopTlsCluster } = require('./lib/pg-tls-cluster');

const ROOT = path.join(__dirname, '..');
const APP_PORT = 39984;
const JWT_SECRET = 'handoff-check-only';
let fail = 0; let pass = 0;
const ok = (m) => { pass++; console.log(`  ok    ${m}`); };
const bad = (m) => { fail++; console.log(`  FAIL  ${m}`); };
const check = (c, m, d) => (c ? ok(m) : bad(`${m}${d !== undefined ? ` — ${JSON.stringify(d).slice(0, 500)}` : ''}`));
const addDays = (d, k) => new Date(Date.parse(`${d}T00:00:00Z`) + k * 86400000).toISOString().slice(0, 10);
const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const SALE_DAY = addDays(TODAY, 4);

function request(method, pathname, token, body) {
  return new Promise((resolve) => {
    const data = body !== undefined ? Buffer.from(JSON.stringify(body)) : null;
    const headers = {}; if (token) headers.Authorization = `Bearer ${token}`;
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = data.length; }
    const req = http.request({ host: '127.0.0.1', port: APP_PORT, path: pathname, method, headers }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch (_) {} resolve({ status: res.statusCode, json, body: b }); });
    });
    req.on('error', () => resolve({ status: 0, json: null, body: '' }));
    req.setTimeout(20000, () => { req.destroy(); resolve({ status: 0, json: null, body: 'timeout' }); });
    if (data) req.write(data); req.end();
  });
}

async function main() {
  const db = startTlsCluster(55984, 'enhand-');
  if (!db) notExecuted('no Postgres server available — the handoff check needs a real cluster');
  const env = { ...process.env, DATABASE_URL: db.url, DATABASE_CA_CERT_FILE: db.ca, JWT_SECRET, ADMIN_EMAIL: 'enhand@example.invalid', ADMIN_PASSWORD: 'EnHand-Only-77',
    NODE_ENV: 'test', RESEND_API_KEY: '', ESTATENEX_DAILY_CYCLE_ENABLED: '0' };
  delete env.MIGRATION_DATABASE_URL;
  try { execFileSync(process.execPath, ['scripts/migrate.js'], { cwd: ROOT, env, stdio: 'pipe' }); ok('fresh database migrated'); }
  catch (e) { bad(`migrate failed: ${String(e.stdout || '').slice(-400)}`); stopTlsCluster(db); return; }
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: db.url, ssl: { ca: fs.readFileSync(db.ca, 'utf8'), rejectUnauthorized: true } });
  const raw = (s, p) => pool.query(s, p);
  const n = async (s, p) => (await raw(s, p)).rows[0].n;
  const jwt = require('jsonwebtoken');
  let child = null;
  try {
    const users = {};
    for (const [k, role, products] of [['admin', 'admin', ['estatenex', 'internal']], ['assoc', 'estatenex_team', ['estatenex']], ['sales', 'sales_team', ['abiozen', 'internal']]]) {
      const id = `fx-hand-${k}`;
      await raw(`INSERT INTO users (id, email, name, role, is_active) VALUES ($1,$2,$3,$4,1)`, [id, `${id}@example.invalid`, `FX ${k}`, role]);
      for (const p of products) await raw(`INSERT INTO user_products (user_id, product) VALUES ($1,$2)`, [id, p]);
      users[k] = { id, token: jwt.sign({ id, email: `${id}@example.invalid`, role }, JWT_SECRET, { expiresIn: '20m' }) };
    }
    child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...env, PORT: String(APP_PORT) }, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = ''; child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });
    let up = false; for (let i = 0; i < 80 && !up; i++) { await new Promise((r) => setTimeout(r, 500)); up = (await request('GET', '/health')).status === 200; }
    if (!up) { bad(`server did not come up: ${log.slice(-800)}`); return; }
    ok('server up on the fixture database');

    const base = (await raw(`SELECT base_url FROM estatenex_sources WHERE key='il_lake_sheriff_sales'`)).rows[0].base_url;
    const S = (id) => `${new URL(base).origin}/Sales/SaleDetails?PropertyId=${id}`;
    const head = 'source_url,observed_on,address,city,zip,sheriff_number,sale_date,opening_bid,status,plaintiff_attorney,attorney_phone\n';
    const csv1 = head
      + `${S(501)},${TODAY},501 Fixture Lane,Zion,60099,FX000501,${SALE_DAY},,scheduled,Fixture Law LLC,(000) 555-0199\n`
      + `${S(502)},${addDays(TODAY, -20)},502 Fixture Lane,Zion,60099,FX000502,${SALE_DAY},,scheduled,Fixture Law LLC,(000) 555-0199\n`
      + `${S(503)},${TODAY},503 Fixture Lane,Zion,60099,FX000503,${SALE_DAY},,cancelled,Fixture Law LLC,(000) 555-0199\n`
      + `${S(504)},${TODAY},504 Fixture Lane,Zion,60099,FX000504,${addDays(TODAY, -3)},,scheduled,Fixture Law LLC,(000) 555-0199\n`;
    const mail0 = await n(`SELECT COUNT(*)::int n FROM email_log`); const out0 = await n(`SELECT COUNT(*)::int n FROM estatenex_outreach_log`);
    const deals0 = await n(`SELECT COUNT(*)::int n FROM estatenex_deals`);

    // ── H1 ──
    console.log('\n── H1 fresh import → one task, one queued draft');
    const r1 = await request('POST', '/api/estatenex/imports/auctions', users.admin.token, { source_key: 'il_lake_sheriff_sales', csv: csv1, filename: 'fixture-handoff-1.csv' });
    check(r1.status === 200 && r1.json.tasks.created.length === 1 && r1.json.handoff && r1.json.handoff.queued.length === 1,
      'H1 the import route opens exactly one task and queues exactly one inquiry', { status: r1.status, tasks: r1.json && r1.json.tasks && r1.json.tasks.created, handoff: r1.json && r1.json.handoff });
    const taskId = r1.json.tasks.created[0].task_id;
    const appr = (await raw(`SELECT * FROM approval_queue WHERE agent_name='estatenex-acquisition'`)).rows;
    const p = appr[0] ? JSON.parse(appr[0].action_payload) : {};

    // ── H2 ──
    console.log('\n── H2 evidence, contact channel, wording');
    check(appr.length === 1 && appr[0].id === `estatenex-inquiry-${taskId}` && appr[0].status === 'pending' && appr[0].action_type === 'estatenex_inquiry_draft' && appr[0].requested_for_user_id === users.admin.id,
      'H2a one pending item, id derived from the task, assigned to the importer', appr.map((a) => [a.id, a.status, a.requested_for_user_id]));
    check(p.evidence && p.evidence.source_url === S(501) && p.evidence.observed_on === TODAY && p.evidence.sale_date === SALE_DAY && Number.isInteger(p.evidence.run_id) && p.evidence.opening_bid_note === 'not posted',
      'H2b it cites the source URL, observation date, sale date and import run; a missing bid is "not posted"', p.evidence);
    check(p.contact && p.contact.role === 'sale officer / plaintiff attorney' && p.contact.name === 'Fixture Law LLC' && !/defendant|owner|homeowner/i.test(JSON.stringify(p.contact)),
      'H2c the addressee is the role the record names; never a homeowner or defendant', p.contact);
    check(p.never_auto_send === true && p.draft_lint.ok && /request for information only/.test(p.draft) && !/\b(offer|we will pay|purchase price|deposit)\b/i.test(p.draft) && p.gates.some((g) => /founder/.test(g)),
      'H2d draft-only, information request, passes the wording rules, gates stated', { draft: p.draft, gates: p.gates });

    // ── H3 ──
    console.log('\n── H3 replays');
    const r2 = await request('POST', '/api/estatenex/imports/auctions', users.admin.token, { source_key: 'il_lake_sheriff_sales', csv: csv1, filename: 'fixture-handoff-1.csv' });
    const csvChanged = head + `${S(501)},${TODAY},501 Fixture Lane,Zion,60099,FX000501,${SALE_DAY},"91,000.00",scheduled,Fixture Law LLC,(000) 555-0199\n`;
    const r3 = await request('POST', '/api/estatenex/imports/auctions', users.admin.token, { source_key: 'il_lake_sheriff_sales', csv: csvChanged, filename: 'fixture-handoff-2.csv' });
    const H = require('../src/lib/estatenex/handoff');
    const direct = await H.queueInquiryHandoffs(raw, { today: TODAY, tasks: [{ task_id: taskId, property_id: r1.json.tasks.created[0].property_id, assigned_to: users.admin.id }] });
    check(r2.json && r2.json.duplicate === true && r3.status === 200 && r3.json.tasks.created.length === 0 && direct.already_queued.length === 1
      && await n(`SELECT COUNT(*)::int n FROM approval_queue WHERE agent_name='estatenex-acquisition'`) === 1,
    'H3 identical file refused, changed file opens no task, direct re-run reports already queued: still one item', { r2: r2.json && r2.json.duplicate, r3: r3.json && r3.json.tasks, direct });

    // ── H4 ──
    const nc = (r1.json.tasks.not_credible || []).map((x) => x.reasons.join(' ')).join(' | ');
    check(r1.json.tasks.not_credible.length === 3 && /20 days ago/.test(nc) && /cancelled/.test(nc) && /has passed/.test(nc),
      'H4 the stale, cancelled and past sales get no task and therefore nothing queued', r1.json.tasks.not_credible);

    // ── H5 ──
    console.log('\n── H5 who can see and decide');
    const leaks = [];
    for (const who of ['assoc', 'sales']) {
      const l = await request('GET', '/api/agent/approvals', users[who].token); if (![401, 403, 404].includes(l.status)) leaks.push(`${who} list ${l.status}`);
      const d = await request('PUT', `/api/agent/approvals/estatenex-inquiry-${taskId}`, users[who].token, { decision: 'approved' }); if (![401, 403, 404].includes(d.status)) leaks.push(`${who} decide ${d.status}`);
    }
    check(!leaks.length && (await raw(`SELECT status FROM approval_queue WHERE id=$1`, [`estatenex-inquiry-${taskId}`])).rows[0].status === 'pending',
      'H5 an associate and a sales user can neither list nor decide; the item is still pending', leaks);

    // ── H6 ──
    console.log('\n── H6 approval');
    const list = await request('GET', '/api/agent/approvals', users.admin.token);
    const listed = JSON.stringify(list.json || '').includes(`estatenex-inquiry-${taskId}`);
    const dt0 = await n(`SELECT COUNT(*)::int n FROM daily_tasks`);
    const dec = await request('PUT', `/api/agent/approvals/estatenex-inquiry-${taskId}`, users.admin.token, { decision: 'approved', notes: 'fixture approval' });
    const dt = (await raw(`SELECT * FROM daily_tasks WHERE source_kpi='estatenex_inquiry_draft'`)).rows;
    check(list.status === 200 && listed && dec.status === 200 && dt.length === 1 && dt[0].user_id === users.admin.id && /information only/.test(dt[0].task_title) && await n(`SELECT COUNT(*)::int n FROM daily_tasks`) === dt0 + 1,
      'H6a the administrator sees it; approval creates exactly one daily task for the assignee', { list: list.status, listed, dec: dec.status, dt: dt.map((t) => [t.user_id, t.task_title]) });
    check(await n(`SELECT COUNT(*)::int n FROM email_log`) === mail0 && await n(`SELECT COUNT(*)::int n FROM estatenex_outreach_log`) === out0 && await n(`SELECT COUNT(*)::int n FROM estatenex_deals`) === deals0,
      'H6b approval sent no email, wrote no outreach record and created no deal');

    // ── H7 ──
    console.log('\n── H7 rejection');
    const csv3 = head + `${S(511)},${TODAY},511 Fixture Lane,Zion,60099,FX000511,${SALE_DAY},,postponed,Fixture Law LLC,(000) 555-0199\n`;
    const r4 = await request('POST', '/api/estatenex/imports/auctions', users.admin.token, { source_key: 'il_lake_sheriff_sales', csv: csv3, filename: 'fixture-handoff-3.csv' });
    const id2 = r4.json && r4.json.handoff && r4.json.handoff.queued[0] && r4.json.handoff.queued[0].approval_id;
    const dtBefore = await n(`SELECT COUNT(*)::int n FROM daily_tasks`);
    const rej = await request('PUT', `/api/agent/approvals/${id2}`, users.admin.token, { decision: 'rejected' });
    check(!!id2 && rej.status === 200 && await n(`SELECT COUNT(*)::int n FROM daily_tasks`) === dtBefore && (await raw(`SELECT status FROM approval_queue WHERE id=$1`, [id2])).rows[0].status === 'rejected',
      'H7 a postponed sale is queued too; rejecting it creates no task', { id2, rej: rej.status });

    // ── H8 negative controls ──
    console.log('\n── H8 negative controls');
    const pid = r1.json.tasks.created[0].property_id;
    await raw(`UPDATE estatenex_auctions SET auction_status='cancelled' WHERE property_id=$1`, [pid]);
    const nowNot = await H.queueInquiryHandoffs(raw, { today: TODAY, tasks: [{ task_id: 999001, property_id: pid, assigned_to: users.admin.id }] });
    check(nowNot.queued.length === 0 && nowNot.skipped.length === 1 && /cancelled/.test(nowNot.skipped[0].reasons.join(' ')), 'H8a a sale cancelled after the import is re-checked at hand-off and not queued', nowNot);
    await raw(`UPDATE estatenex_auctions SET auction_status='scheduled' WHERE property_id=$1`, [pid]);
    const back = await H.queueInquiryHandoffs(raw, { today: TODAY, tasks: [{ task_id: 999001, property_id: pid, assigned_to: users.admin.id }] });
    check(back.queued.length === 1, 'H8b restored to scheduled, the same property queues: the credibility re-check is what stopped it');
    const compliance = require('../src/lib/estatenex/compliance');
    const badDraft = compliance.lintDraft('We guarantee a fast cash closing and will pay any price.', { kind: 'other' });
    check(!badDraft.ok, 'H8c the wording rules this draft passes do reject promissory language', badDraft.issues);
    const blocked = await H.queueInquiryHandoffs(raw, { today: TODAY, tasks: [{ task_id: 999002, property_id: pid, assigned_to: users.admin.id }], draftFn: () => 'We guarantee a fast cash closing and will pay any price.' });
    check(blocked.queued.length === 0 && /PROHIBITED_LANGUAGE/.test(JSON.stringify(blocked.skipped)) && await n(`SELECT COUNT(*)::int n FROM approval_queue WHERE id='estatenex-inquiry-999002'`) === 0,
      'H8d a draft that fails the wording rules is never queued', blocked);
  } finally {
    if (child) { child.kill('SIGTERM'); await new Promise((r) => setTimeout(r, 1500)); try { child.kill('SIGKILL'); } catch (_) {} }
    await pool.end().catch(() => {});
    stopTlsCluster(db);
  }
  console.log(`\n${fail ? 'FAIL' : 'PASS'} — ${pass} passed, ${fail} failed. All data above is synthetic fixture data; none of it is a real opportunity.`);
}

main().then(() => process.exit(fail ? 1 : 0), (e) => { console.error(e); process.exit(1); });
