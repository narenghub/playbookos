#!/usr/bin/env node
// ── SUPERVISED AUTOMATIC REPLIES: WHAT LEAVES, WHAT NEVER DOES, AND WHO IS TOLD ─────────
//
//   node scripts/check-supervised-communications-db.js;  echo $?
//
// Founder, 23 Dec 2026: "Verify the communication controls, notifications, audit trails and human
// takeover functionality before relaxing the existing sending restrictions."
//
// Real migrations, real Postgres, the real scheduler wrapper, kill switch, policy engine, executor,
// email gate and mailer. Only the network is scripted: Gmail, the email provider and the model. Buyers
// are SYNTHETIC. Exit 0 = passed. Exit 3 = could not execute (no Postgres binaries), NOT a pass.

'use strict';

const { pgBinCandidates, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');
const { execFileSync } = require('child_process');
const fs = require('fs');

const PGPORT = 55480;
let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { console.log(`  FAIL  ${m}`); fail += 1; };

let temp = null;
function startCluster() {
  const dir = pgBinCandidates()[0];
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/prpa-supervised-');
  const asPostgres = process.getuid && process.getuid() === 0;
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  const run = (cmd) => execFileSync('sh', ['-c', asPostgres ? `su postgres -c ${JSON.stringify(cmd)}` : cmd],
    { env, encoding: 'utf8', stdio: 'pipe' });
  try {
    if (asPostgres) execFileSync('chown', ['-R', 'postgres', base]);
    run(`PATH=${dir}:$PATH initdb -D ${base}/data ${INITDB_FLAGS}`);
    run(`PATH=${dir}:$PATH pg_ctl -D ${base}/data -l ${base}/pg.log -o '-k ${base} -p ${PGPORT} -c listen_addresses=' start -w`);
  } catch (e) { console.error(`  (cluster start failed: ${e.message})`); return null; }
  temp = { base, dir, asPostgres };
  return base;
}
function stopCluster() {
  if (!temp) return;
  const env = { ...process.env, PATH: `${temp.dir}:${process.env.PATH}` };
  try {
    execFileSync('sh', ['-c', temp.asPostgres
      ? `su postgres -c "PATH=${temp.dir}:\\$PATH pg_ctl -D ${temp.base}/data -m immediate stop"`
      : `PATH=${temp.dir}:$PATH pg_ctl -D ${temp.base}/data -m immediate stop`], { env, stdio: 'pipe' });
  } catch { /* going away anyway */ }
  try { fs.rmSync(temp.base, { recursive: true, force: true }); } catch { /* temp dir */ }
}


const b64 = (s) => Buffer.from(s, 'utf8').toString('base64url');
const PASS = 'mx.google.com; dkim=pass header.i=@x; spf=pass; dmarc=pass (p=NONE) header.from=x';
const mail = (id, from, subject, body, extra = {}) => ({ id, threadId: `t-${id}`, labelIds: ['UNREAD'], snippet: '', internalDate: String(Date.now()),
  payload: { mimeType: 'text/plain', headers: Object.entries({ From: from, Subject: subject, 'Authentication-Results': PASS, ...extra }).map(([name, value]) => ({ name, value })), body: { data: b64(body) } } });

async function main() {
  const base = startCluster();
  if (!base) { console.log('  --    no Postgres binaries here; this check did NOT execute'); process.exit(EXIT_NOT_EXECUTED); }
  const url = `postgresql://postgres@localhost/postgres?host=${base}&port=${PGPORT}&sslmode=disable`;
  Object.assign(process.env, { DATABASE_URL: url, MIGRATION_DATABASE_URL: url, NODE_ENV: 'test', ADMIN_EMAIL: 'founder@abiozen.com',
    ADMIN_PASSWORD: `REPLACE_ME-disposable-${Math.random().toString(36).slice(2)}`, JWT_SECRET: 'REPLACE_ME-check-only',
    BUYER_EMAIL_OBJECTIVE_ID: 'obj-check', RESEND_API_KEY: 'REPLACE_ME-not-a-key' });
  for (const k of ['ANTHROPIC_API_KEY', 'TWILIO_ACCOUNT_SID', 'CRON_MODE', 'ALERT_EMAIL']) delete process.env[k];

  // ── the scripted outside world ──
  const inbox = []; const sentFolder = []; const out = []; const elsewhere = []; let providerDown = false; let reply = {};
  let refuse = () => false; let onSend = null;
  global.fetch = async (u, o = {}) => {
    const s = String(u); const json = (x, status = 200) => ({ ok: status < 300, status, json: async () => x, text: async () => JSON.stringify(x), headers: { get: () => null } });
    if (/gmail\.googleapis\.com/.test(s)) {
      const query = decodeURIComponent((s.match(/[?&]q=([^&]+)/) || [])[1] || '');
      if (/\/messages\?/.test(s) && /in:sent to:/.test(query)) return json({ messages: sentFolder.filter((m) => query.includes(m.to)).map((m) => ({ id: m.id })) });
      if (/\/messages\?/.test(s) && /in:sent/.test(query)) return json({ messages: sentFolder.map((m) => ({ id: m.id, threadId: m.threadId })) });
      if (/\/messages\?/.test(s)) return json({ messages: inbox.map((m) => ({ id: m.id, threadId: m.threadId })) });
      if (/\/modify$/.test(s)) return json({});
      const id = (s.match(/\/messages\/([^/?]+)\?/) || [])[1];
      return json([...inbox, ...sentFolder].find((m) => m.id === id));
    }
    if (/api\.resend\.com\/emails/.test(s)) {
      if (providerDown) return json({ message: 'down' }, 500);
      const m = JSON.parse(o.body); if (refuse(m)) return json({ message: 'mailbox unavailable' }, 500);
      if (onSend) await onSend(m);
      out.push({ to: [].concat(m.to).join(','), subject: m.subject, html: m.html }); return json({ id: `re_${out.length}` });
    }
    elsewhere.push(`${o.method || 'GET'} ${s}`); throw new Error('network refused in this check');
  };
  const stub = (p, exports) => { const f = require.resolve(p); require.cache[f] = { id: f, filename: f, loaded: true, exports }; };
  stub('../src/lib/google-auth', { getGoogleAccessToken: async () => ({ access_token: 'check' }), SCOPES: {} });
  let modelCalls = 0; let alertSays = {}; // what the alert says, when a test needs it to differ
  stub('../src/lib/llm-spend', { ...require('../src/lib/llm-spend'), meteredCall: async ({ prompt }) => {
    modelCalls += 1;
    if (/^Extract structured fields/.test(prompt)) {
      if (alertSays === 'down') throw new Error('model unavailable');
      const from = (prompt.match(/From header: .*?<?([^\s<>]+@[^\s<>]+)>?/) || [])[1];
      const form = (prompt.match(/Email: (\S+@\S+)/) || [])[1]; const name = (prompt.match(/Name: (.+)/) || [])[1];
      return { text: JSON.stringify({ is_inquiry: true, sender_role: 'buyer', buyer_name: name || 'Alex Buyer', buyer_email: form || from, buyer_company: 'Check Lab',
        molecule_name: 'Checkamine', quantity: 5, quantity_unit: 'g', message: 'please quote', ...alertSays }) };
    }
    return { text: JSON.stringify(reply) };
  } });

  const { Client } = require('pg'); const client = new Client({ connectionString: url }); await client.connect();
  const q = (sql, params) => client.query(sql, params); const rows = async (sql, params) => (await q(sql, params)).rows;
  const res = await require('../src/lib/migrate-all').runAll(q, { seeds: false, log: () => {} });
  if (!(res && res.ok)) { bad(`migration chain failed: ${JSON.stringify((res && res.failed) || res)}`); stopCluster(); process.exit(1); }
  const check = (c, good, wrong) => (c ? ok(good) : bad(`${good} :: ${typeof wrong === 'string' ? wrong : JSON.stringify(wrong)}`.slice(0, 700)));

  const IA = require('../src/lib/agents/inquiry-agent'); const C = require('../src/lib/office/conversation-control');
  const TPL = require('../src/lib/agents/message-templates'); const scope = require('../src/lib/office/scope');
  const POLICY = require('../src/lib/office/autonomy-policy'); const EXEC = require('../src/lib/office/execute');
  const HOLD = require('./convert-communication-hold'); const autonomy = require('../src/lib/autonomy');
  const { withAlerts } = require('../src/lib/cron-alerts');
  const co = (await rows(`SELECT id FROM companies WHERE slug='abiozen'`))[0].id; const ctx = Object.freeze({ companyId: co });
  const founder = (await rows(`SELECT id, email FROM users WHERE role IN ('admin','super_admin') LIMIT 1`))[0];
  const person = (id, email, role) => q(`INSERT INTO users (id, name, email, role, password_hash, is_active) VALUES ($1,$1,$2,$3,'x',1)`, [id, email, role]);
  await person('sales-person', 'sales.person@abiozen.com', 'business_dev'); await person('developer', 'dev@abiozen.com', 'dev_team');
  const grant = (uid, product) => q(`INSERT INTO user_products (user_id, product, granted_by) VALUES ($1,$2,'check') ON CONFLICT DO NOTHING`, [uid, product]);
  await grant('sales-person', 'abiozen'); await grant('developer', 'abiozen');
  process.env.PLAYBOOKOS_WEBHOOK_SECRET = 'REPLACE_ME-shared-check-secret'; const REF = require('../src/lib/office/enquiry-reference');
  const stamp = (ref, buyer, over = {}) => ({ [REF.HEADER]: REF.build({ ref, buyer, secret: process.env.PLAYBOOKOS_WEBHOOK_SECRET, ...over }) });
  await scope.createObjective({ id: 'obj-check', companyId: co, objective: 'Answer buyers', priority: 'P1',
    autonomyTier: 'supervised', approvalPolicy: 'all_consequential', createdBy: 'check' }, { query: q });
  await scope.ceoSetObjectiveStatus({ companyId: co, id: 'obj-check', status: 'active', actor: 'check' }, { query: q });
  await require('../src/lib/office/financial-ownership').assignAgentToCompany(ctx, { agentName: 'inquiry-agent', assignedBy: 'check' }, { query: q });
  for (const [t, k] of [...HOLD.LIFT, ['capability', 'whatsapp.send']]) await autonomy.stop({ scope_type: t, scope_key: k, reason: 'External communication on HOLD', actor: 'founder' });

  let n = 0; const id = () => `m${n += 1}`;
  const poll = async () => { let r = null; await withAlerts('hourly-45-inquiry-poll', async () => { r = await IA.pollSalesEmailbox(); })(); inbox.length = 0; return r; };
  const arrives = async (...m) => { inbox.push(mail(id(), ...m)); return poll(); };
  const inq = async (e) => (await rows('SELECT * FROM inquiries WHERE buyer_email=$1 ORDER BY created_at DESC LIMIT 1', [e]))[0];
  const to = (e) => out.filter((m) => m.to === e);
  const letters = async (e) => { const i = await inq(e); return (await scope.approvalsForReview(ctx, { statuses: ['pending', 'approved', 'rejected'] }, { query: q })).filter((a) => a.action_payload.inquiry_id === i.id); };
  const events = async (e, kind) => rows(`SELECT * FROM communication_events WHERE inquiry_id=$1 AND ($2::text IS NULL OR kind=$2) ORDER BY at`, [(await inq(e)).id, kind || null]);

  // 1. FULL HOLD. Work happens, the operator hears about it, and the buyer gets nothing.
  let p = await arrives('A <a@lab-a.example>', 'Quote request', 'Please quote Checkamine 5 g');
  check(p && !p.errors.length && (await inq('a@lab-a.example')), 'HOLD: an enquiry is read and recorded', p);
  check(to('a@lab-a.example').length === 0 && (await letters('a@lab-a.example'))[0].status === 'pending', 'HOLD: the letter waits and nothing reached the buyer');
  const e1 = await events('a@lab-a.example', 'enquiry');
  check(e1.length === 1 && e1[0].notify_status === 'told_operator' && to('founder@abiozen.com').length >= 1, 'HOLD: the operator is told in real time, because ordinary staff mail is held too', e1);

  // 2. ACTIVATION, in the founder's order: stops converted, policy proposed, approved and enacted, objective released.
  const plan = await HOLD.plan();
  check(plan.lift.length === 3 && plan.add.length > 10 && !plan.add.includes('hourly-45-inquiry-poll') && plan.stay.includes('capability:whatsapp.send'), 'the conversion lists what it lifts, what it stops by name and what stays', plan);
  await HOLD.apply('wrong', 'founder').then(() => bad('a wrong digest was accepted'), () => ok('a digest that does not match is refused'));
  await HOLD.apply(plan.digest, 'founder');
  const now = (await autonomy.listStops()).map((s) => `${s.scope_type}:${s.scope_key}`);
  check(plan.add.every((x) => now.includes(`workflow:${x}`)) && !now.includes('company:abiozen') && now.includes('capability:whatsapp.send'), 'every other Abiozen job is still stopped, now by its own name', now);

  await arrives('B <b@lab-b.example>', 'Quote request', 'Please quote Checkamine 5 g');
  check(to('b@lab-b.example').length === 0 && (await letters('b@lab-b.example'))[0].status === 'pending', 'with the hold lifted and NO policy, a letter still waits for a person');
  check(to('sales.person@abiozen.com').some((m) => /New enquiry/.test(m.subject)), 'the responsible employee is now told directly by email');

  const doc = require('../data/supervised-replies-policy.json').policies[0];
  check(JSON.stringify(doc.terms.bounds.templates) === JSON.stringify(TPL.allRefs()), 'the policy file names exactly the templates in the code');
  // The founder's own tool, run exactly as it would be run in production.
  const { spawnSync } = require('child_process');
  const tool = spawnSync(process.execPath, [`${__dirname}/propose-autonomy-policies.js`, '--file', 'supervised-replies-policy.json', '--apply'], { env: process.env, encoding: 'utf8' });
  check(tool.status === 0 && /PROPOSED/.test(tool.stdout), 'the proposal tool proposes the policy and its approval', tool.stdout + tool.stderr);
  const rctx = ctx; const AP = `ap-enact-${doc.id}`;
  const early = await POLICY.enactPolicy(rctx, { policyId: doc.id, approvalId: AP, actorUserId: founder.id }, { query: q });
  check(!early.enacted, 'the policy cannot be enacted before the founder approves it', early);
  await scope.decideApproval(rctx, { id: AP, decision: 'approved', resolvedBy: founder.id, resolution: 'approved wording and limits' }, { query: q });
  const byStaff = await POLICY.enactPolicy(rctx, { policyId: doc.id, approvalId: AP, actorUserId: 'sales-person' }, { query: q });
  check(!byStaff.enacted, 'an employee cannot enact it', byStaff);
  const on = await POLICY.enactPolicy(rctx, { policyId: doc.id, approvalId: AP, actorUserId: founder.id }, { query: q });
  check(on.enacted, 'the founder can', on);

  await arrives('C <c@lab-c.example>', 'Quote request', 'Please quote Checkamine 5 g');
  check(to('c@lab-c.example').length === 0 && (await events('c@lab-c.example', 'held')).length === 1, 'the policy alone sends nothing while the objective needs a manual release; a person is told', await events('c@lab-c.example'));
  await scope.setObjectiveReleaseMode({ companyId: co, id: 'obj-check', releaseMode: 'on_approval', actor: founder.id }, { query: q });

  // 2b. NOBODY TOLD, NOTHING SENT.
  const again2 = () => IA.retryWaitingReplies();
  const route = (id2, action, code) => C.setAlertRoute({ id: id2 }, { action, code });
  const codeOf = () => (out[out.length - 1].html.match(/<strong>(\d{6})<\/strong>/) || [])[1];
  await arrives('Q <q@lab-q.example>', 'Quote request', 'Please quote Checkamine 5 g');
  const q1 = (await letters('q@lab-q.example'))[0];
  check(to('q@lab-q.example').length === 0 && q1.status === 'approved' && !q1.release_claimed_at && (await events('q@lab-q.example', 'waiting_alert')).length === 1,
    'policy approved and hold lifted, but no employee has a confirmed route: the reply waits and nothing is spent', q1);
  check(Number((await inq('q@lab-q.example')).total_emails_sent || 0) === 0, 'and it is not counted as a reply');
  check((await route('developer', 'test')).status === 403, 'an employee whose role does not handle customers cannot become the alert route');
  const tested = await route('sales-person', 'test'); const code = codeOf();
  check(tested.ok && !tested.route.working && (await again2()).sent === 0, 'a test that was sent but not acknowledged is not a working route');
  check((await route('sales-person', 'confirm', '000000')).status === 400 && !(await C.alertRoute('sales-person')).working, 'a wrong number does not confirm it');
  check((await route('sales-person', 'confirm', code)).route.working === true, 'the right number does');
  check((await route('sales-person', 'confirm', code)).status === 409, 'a number works once');
  refuse = (m) => [].concat(m.to).includes('sales.person@abiozen.com');
  const failedOnce = await again2();
  check(failedOnce.sent === 0 && to('q@lab-q.example').length === 0 && !(await letters('q@lab-q.example'))[0].release_claimed_at
    && (await events('q@lab-q.example', 'sending'))[0].notify_status !== 'told_responsible', 'the alert for this message is refused by the provider: the message is not sent', failedOnce);
  refuse = () => false;
  const mark = out.length; const okNow = await again2(); const order = out.slice(mark).map((m) => m.to);
  check(okNow.sent === 1 && to('q@lab-q.example').length === 1 && order[0] === 'sales.person@abiozen.com' && order[1] === 'q@lab-q.example',
    'once the alert is accepted the same letter goes, and the employee was told first', order);
  const both = await Promise.all([again2(), again2()]);
  check(both.every((r) => r.sent === 0) && to('q@lab-q.example').length === 1 && (await events('q@lab-q.example', 'sending')).length === 1, 'trying again sends nothing twice', both);
  // A takeover that lands while the alert is on its way.
  onSend = async (m) => { const i2 = /being sent now/.test(m.subject) && await inq('r@lab-r.example'); if (i2) { onSend = null; await C.setHandling(i2.id, { action: 'take_over', by: 'sales.person@abiozen.com' }); } };
  await arrives('R <r@lab-r.example>', 'Quote request', 'Please quote Checkamine 5 g');
  check(to('r@lab-r.example').length === 0 && (await inq('r@lab-r.example')).handling === 'person', 'an employee who takes over during the alert wins: nothing is sent');
  // The contact writes again while the letter waits.
  refuse = (m) => /being sent now/.test(m.subject);
  await arrives('S <s@lab-s.example>', 'Quote request', 'Please quote Checkamine 5 g');
  reply = { intent: 'still_qualifying', missing: ['timeline'], buyer_asked_something: true, reply_body: 'We will look at your question and answer you soon.' };
  await arrives('S <s@lab-s.example>', 'Re: Your enquiry', 'Here is everything. Can you help with this?');
  refuse = () => false;
  const late = await again2();
  check(late.sent === 0 && late.closed === 1 && to('s@lab-s.example').length === 0, 'a waiting letter is dropped once the contact has written again', late);
  // Away, and a changed address.
  await route('sales-person', 'away');
  await arrives('T <t@lab-t.example>', 'Quote request', 'Please quote Checkamine 5 g');
  check(to('t@lab-t.example').length === 0, 'the only employee is away: automatic replies wait');
  const reroute = async () => { await route('sales-person', 'test'); return route('sales-person', 'confirm', codeOf()); };
  await reroute();
  await q(`UPDATE users SET email='sales.new@abiozen.com' WHERE id='sales-person'`);
  check(!(await C.alertRoute('sales-person')).working && (await again2()).sent === 0, 'a changed address must be confirmed again');
  await q(`UPDATE users SET email='sales.person@abiozen.com', is_active=0 WHERE id='sales-person'`);
  check((await again2()).sent === 0, 'an employee who has left is nobody');
  await q(`UPDATE users SET is_active=1 WHERE id='sales-person'`);
  await q(`UPDATE communication_alert_routes SET confirmed_at=NOW()-INTERVAL '31 days'`);
  check((await again2()).sent === 0, 'a confirmation older than 30 days no longer counts');
  await q(`ALTER TABLE communication_events DISABLE TRIGGER trg_communication_events_append_only`); await q(`UPDATE communication_events SET at=at-INTERVAL '25 hours' WHERE kind='waiting_alert' AND counterparty='t@lab-t.example'`); await q(`ALTER TABLE communication_events ENABLE TRIGGER trg_communication_events_append_only`);
  await reroute(); const old = await again2();
  check(old.closed === 1 && to('t@lab-t.example').length === 0 && (await events('t@lab-t.example', 'held')).length === 1, 'after 24 hours a waiting letter is given to a person, not sent late', old);

  // 2b2. ONLY SOMEBODY OF THE COMPANY THAT OWNS THE ENQUIRY.
  await q(`INSERT INTO companies (id, slug, display_name, status) VALUES ('co-other','golfnex','Other Co','active')`);
  await person('other-sales', 'golf.sales@abiozen.com', 'business_dev'); await grant('other-sales', 'golfnex');
  const confirmed = async (uid) => { await route(uid, 'test'); return route(uid, 'confirm', codeOf()); };
  const oc = await confirmed('other-sales'); check(oc.ok, 'the other company has a confirmed employee too', oc); await route('sales-person', 'away');
  const own1 = (await inq('q@lab-q.example')).id; const who = async (iid) => ((await C.automaticResponsible(iid)) || {}).id || null;
  check((await C.alertRoute('other-sales')).working && (await who(own1)) === null, 'the same sales role in another company, confirmed and present, is not a fallback');
  await arrives('U <u@lab-u.example>', 'Quote request', 'Please quote Checkamine 5 g');
  check(to('u@lab-u.example').length === 0 && !out.some((m) => m.to === 'golf.sales@abiozen.com' && /lab-u/.test(m.html)), 'so the reply waits, and the other company is told nothing about it');
  await q(`UPDATE inquiries SET assigned_to_user_id='other-sales' WHERE id=$1`, [own1]);
  check((await who(own1)) === null && ((await C.responsibleFor(own1, 'received')) || {}).email !== 'golf.sales@abiozen.com', 'not even when the enquiry was assigned to them by mistake');
  await reroute(); check((await who(own1)) === 'sales-person', 'an authorized colleague inside the right company is the fallback');
  await q(`UPDATE inquiries SET assigned_to_user_id=NULL WHERE id=$1`, [own1]); check((await who(own1)) === 'sales-person', 'and is found when nobody is assigned');
  await person('second-sales', 'second@abiozen.com', 'sales_director'); await grant('second-sales', 'abiozen'); await confirmed('second-sales');
  await q(`UPDATE inquiries SET assigned_to_user_id='second-sales' WHERE id=$1`, [own1]); check((await who(own1)) === 'second-sales', 'the assigned employee of the right company comes first');
  await q(`DELETE FROM user_products WHERE user_id='second-sales'`); check((await who(own1)) === 'sales-person', 'a revoked grant counts at once');
  await q(`UPDATE users SET is_active=0 WHERE id='second-sales'`); await q(`UPDATE inquiries SET assigned_to_user_id=NULL WHERE id=$1`, [own1]);
  await q(`DELETE FROM user_products WHERE user_id='sales-person'`); check((await who(own1)) === null, 'a role without a grant is not enough'); await grant('sales-person', 'abiozen');
  await q(`UPDATE inquiries SET company_id='co-other' WHERE id=$1`, [own1]); check((await who(own1)) === 'other-sales', 'an enquiry of the other company goes to its own staff');
  await q(`UPDATE inquiries SET company_id=NULL WHERE id=$1`, [own1]); check((await who(own1)) === null, 'an enquiry whose company is unknown goes to nobody');
  await q(`UPDATE inquiries SET company_id=$2 WHERE id=$1`, [own1, co]);
  await q(`UPDATE companies SET status='inactive' WHERE id=$1`, [co]).then(async () => { check((await who(own1)) === null, 'nor one whose company is not active'); await q(`UPDATE companies SET status='active' WHERE id=$1`, [co]); }, () => ok('a company cannot be made inactive here (constraint)'));
  // The number confirms the address it was sent to, and no other.
  await route('sales-person', 'test'); const oldCode = codeOf(); await q(`UPDATE users SET email='moved@abiozen.com' WHERE id='sales-person'`);
  const moved = await route('sales-person', 'confirm', oldCode);
  check(!moved.ok && moved.status === 409 && (await who(own1)) === null, 'a test sent to the old address cannot confirm the new one', moved);
  await q(`UPDATE users SET email='sales.person@abiozen.com' WHERE id='sales-person'`); await reroute(); await again2();

  // 2c. ONE WEBSITE ENQUIRY, TWO DELIVERIES, ONE REFERENCE.
  const site = (ref, e, extra = {}) => IA.recordInquiry({ molecule_name: 'Checkamine', buyer_name: 'Pat Form', buyer_email: e, quantity: 5, quantity_unit: 'g', message: 'please quote', source: 'abiozen_form', external_ref: ref, ...extra });
  const alertMail = (e, headers = {}) => arrives('Abiozen <noreply@abiozen.com>', 'New Bulk RFQ', `Name: Pat Form\nEmail: ${e}\nInquiry Type: rfq\nCheckamine 5 g`, headers);
  const many = async (e) => rows('SELECT * FROM inquiries WHERE buyer_email=$1 ORDER BY created_at', [e]);
  const queued = async (type, iid) => (await rows(`SELECT * FROM approval_queue WHERE action_type=$1 AND subject_key=$2`, [type, `inquiry:${iid}`])).map((x) => ({ ...x, p: JSON.parse(x.action_payload) }));
  await alertMail('b1@form.example', stamp('abiozen:rfq:1', 'b1@form.example')); const x1 = await site('abiozen:rfq:1', 'b1@form.example'); const x2 = await site('abiozen:rfq:1', 'b1@form.example');
  check(x1.duplicate && x2.duplicate && !x1.conflict.length && (await many('b1@form.example')).length === 1, 'alert first, then the storefront and its retry: one enquiry', { x1, x2 });
  await site('abiozen:rfq:2', 'b2@form.example'); const m0 = modelCalls; await alertMail('b2@form.example', stamp('abiozen:rfq:2', 'b2@form.example')); await alertMail('b2@form.example', stamp('abiozen:rfq:2', 'b2@form.example'));
  check((await many('b2@form.example')).length === 1 && modelCalls === m0 + 2 && (await many('b2@form.example'))[0].handling === 'agent' && (await rows(`SELECT 1 FROM inquiry_messages m JOIN inquiries i ON i.id=m.inquiry_id WHERE i.buyer_email='b2@form.example' AND direction='inbound'`)).length === 1,
    'storefront first, then the alert, twice: one enquiry, each alert read and found to agree, not taken for a reply');
  await site('abiozen:rfq:3', 'b2@form.example'); await alertMail('b2@form.example', stamp('abiozen:rfq:4', 'b2@form.example')); await site('abiozen:rfq:4', 'b2@form.example');
  check((await many('b2@form.example')).length === 3, 'the same buyer, product and quantity with two more references: two more enquiries');
  const sim = await Promise.all([1, 2, 3, 4, 5, 6].map((k) => site('abiozen:rfq:5', 'b5@form.example', k % 2 ? { own_alert: true } : {})));
  check((await many('b5@form.example')).length === 1 && sim.filter((x) => !x.duplicate).length === 1, 'six deliveries at the same moment, alerts and direct ones: one enquiry', sim);
  await site('abiozen:rfq:6', 'b6@form.example', { quantity: null, quantity_unit: null }); await site('abiozen:rfq:7', 'b6@form.example', { quantity: null, quantity_unit: null }); await site('abiozen:rfq:8', 'b6@form.example');
  const b6 = await many('b6@form.example'); check(b6.length === 3 && b6[0].quantity_requested === null && b6[0].quantity_unit === null, 'an unknown quantity matches nothing, and stays unknown', b6.map((x) => [x.quantity_requested, x.quantity_unit]));
  // The alert's reading and the storefront's fields.
  await site('abiozen:rfq:9', 'b9@form.example', { own_alert: true, quantity: null, quantity_unit: null }); await site('abiozen:rfq:9', 'b9@form.example', { cas_number: '64-17-5' });
  const b9 = (await many('b9@form.example'))[0]; check(b9.quantity_requested === 5 && b9.quantity_unit === 'g' && b9.cas_number === '64-17-5' && (await queued('enquiry_details_differ', b9.id)).length === 0, 'what the alert did not say is filled from the storefront', b9);
  await site('abiozen:rfq:10', 'b10@form.example', { own_alert: true }); for (const k of [1, 2]) await site('abiozen:rfq:10', 'b10@form.example', { quantity_unit: 'kg', k });
  const b10 = (await many('b10@form.example'))[0]; const d10 = await queued('enquiry_details_differ', b10.id);
  check(b10.quantity_unit === 'g' && b10.handling === 'person' && d10.length === 1 && /5 g/.test(JSON.stringify(d10[0].p)) && /5 kg/.test(JSON.stringify(d10[0].p)), 'what they say differently is not overwritten: one review item with both, and a person has it', d10.map((x) => x.p));
  // 2c2. THE TWO DELIVERIES CONTRADICT EACH OTHER, IN EITHER ORDER.
  const PP = require('../src/lib/office/procurement-preparation'); await require('../src/lib/office/financial-ownership').assignAgentToCompany(ctx, { agentName: 'procurement-agent', assignedBy: 'check' }, { query: q });
  await q(`INSERT INTO molecule_pricing (id, molecule_name, price_per_kg_usd, lead_time_days, active, created_at, updated_at) VALUES ('px','Otheramine',100,10,1,NOW(),NOW())`);
  const facts = { product: [{ molecule_name: 'Otheramine' }, 'product'], amount: [{ quantity: 50 }, 'quantity'], unit: [{ quantity_unit: 'kg' }, 'quantity'],
    CAS: [{ cas_number: '67-64-1' }, 'cas_number'], company: [{ buyer_company: 'Somebody Else' }, 'buyer_company'] };
  let k13 = 20; for (const [name, [over, key]] of Object.entries(facts)) for (const first of ['storefront', 'alert']) {
    k13 += 1; const ref = `abiozen:rfq:${k13}`; const e = `c${k13}@form.example`; const base13 = { cas_number: '64-17-5', buyer_company: 'Check Lab' };
    alertSays = { cas_number: '64-17-5', ...over, ...(name === 'product' ? { cas_number: null } : {}) };
    const byMail = () => alertMail(e, stamp(ref, e)); const direct = () => site(ref, e, base13);
    if (first === 'storefront') { await direct(); await byMail(); } else { await byMail(); await direct(); }
    const l = await many(e); const d = await queued('enquiry_details_differ', l[0].id);
    check(l.length === 1 && l[0].handling === 'person' && d.length === 1 && Object.keys(d[0].p.recorded_then_second_delivery).join() === key, `${name} differs, ${first} first: one record, one item with both values, a person has it`, { n: l.length, h: l[0].handling, d: d.map((x) => x.p) });
    if (first === 'storefront') check((name === 'product' ? l[0].molecule_name === 'Checkamine' : l[0].quantity_requested === 5 && l[0].quantity_unit === 'g'), '  and the storefront record is not overwritten', l[0]);
    // Repeats add nothing; nothing is quoted or sourced while it is open.
    await byMail(); await direct(); check((await queued('enquiry_details_differ', l[0].id)).length === 1, '  repeats of both add nothing');
    const quote = await IA.generateQuote(l[0].id); const cost = await IA.recordDocumentedCost(l[0].id, { documented_cost_usd: 1, price_per_kg_usd: 9, lead_time_days: 3, cost_basis: 'supplier and freight quotation' }, { by: 'check' });
    await q(`INSERT INTO approval_queue (id, agent_name, action_type, action_payload, status, subject_key, created_at) VALUES ($1,'inquiry-agent','source_for_inquiry','{}','pending',$2,NOW()) ON CONFLICT DO NOTHING`, [`s13-${k13}`, `inquiry:${l[0].id}`]);
    await PP.runPreparation({}); check(quote.blocked_reason === 'enquiry_details_differ' && cost.status === 409 && (await queued('supplier_rfq_draft', l[0].id)).length === 0 && (await rows(`SELECT status FROM inquiries WHERE id=$1`, [l[0].id]))[0].status !== 'quote_blocked', '  no quotation, no recorded cost and no supplier request is prepared from it', { quote, cost });
    // A person decides. The same difference is not raised again, and preparation goes on.
    await q(`UPDATE approval_queue SET status='approved', reviewed_by='check' WHERE id=$1`, [d[0].id]); await byMail(); await PP.runPreparation({});
    check((await queued('enquiry_details_differ', l[0].id)).length === 1 && (await queued('supplier_rfq_draft', l[0].id)).length === 1, '  after a person decided, it is not asked again, and preparation continues');
  }
  alertSays = {};
  // Two references are two enquiries, however alike, and a dispute about one says nothing about the other.
  await site('abiozen:rfq:41', 'tw@form.example'); await site('abiozen:rfq:42', 'tw@form.example', { quantity_unit: 'kg' }); alertSays = { quantity_unit: 'kg' }; await alertMail('tw@form.example', stamp('abiozen:rfq:42', 'tw@form.example'));
  const tw = await many('tw@form.example'); check(tw.length === 2 && tw.every((x) => x.handling === 'agent') && (await queued('enquiry_details_differ', tw[0].id)).length === 0, '5 g and 5 kg under two references are two enquiries, and no contradiction', tw.map((x) => x.handling));
  await alertMail('tw@form.example', stamp('abiozen:rfq:41', 'tw@form.example')); const tw2 = await many('tw@form.example');
  check(tw2[0].handling === 'person' && tw2[1].handling === 'agent', 'a contradiction holds its own reference only', tw2.map((x) => x.handling)); alertSays = {};
  // The signed buyer is not the recorded one.
  await site('abiozen:rfq:43', 'one@form.example'); await alertMail('two@form.example', stamp('abiozen:rfq:43', 'two@form.example')); const o43 = (await many('one@form.example'))[0];
  check(o43.handling === 'person' && (await many('two@form.example')).length === 0 && 'buyer_email' in (await queued('enquiry_details_differ', o43.id))[0].p.recorded_then_second_delivery, 'one reference, two buyers: held, and no second record');
  await alertMail('three@form.example', stamp('abiozen:rfq:44', 'three@form.example')); const c44 = await site('abiozen:rfq:44', 'four@form.example'); const o44 = (await many('three@form.example'))[0];
  check(c44.conflict.includes('buyer_email') && o44.handling === 'person' && (await many('four@form.example')).length === 0, 'the same with the alert first: the storefront is told 409 and a person has it', c44);
  // A repeat from the storefront itself with other facts is refused as before, and now also held.
  await site('abiozen:rfq:45', 'rep@form.example'); const c45 = await site('abiozen:rfq:45', 'rep@form.example', { quantity: 7 }); check(c45.conflict.includes('quantity') && (await many('rep@form.example'))[0].handling === 'person', 'one reference sent twice by the storefront with two amounts: refused and held', c45);
  // A stop is not undone by a dispute, and names that differ only in writing are not one.
  await site('abiozen:rfq:46', 'st@form.example'); const o46 = (await many('st@form.example'))[0]; await C.setHandling(o46.id, { action: 'stop', by: 'check', reason: 'buyer opted out' }); alertSays = { quantity: 9 }; await alertMail('st@form.example', stamp('abiozen:rfq:46', 'st@form.example'));
  check((await many('st@form.example'))[0].handling === 'stopped' && (await queued('enquiry_details_differ', o46.id)).length === 1, 'a stopped conversation stays stopped');
  await site('abiozen:rfq:47', 'wr@form.example', { cas_number: '64-17-5', quantity: 0.005, quantity_unit: 'kg' }); alertSays = { molecule_name: 'CHECK-AMINE', cas_number: '64-17-5' }; await alertMail('wr@form.example', stamp('abiozen:rfq:47', 'wr@form.example'));
  check((await many('wr@form.example'))[0].handling === 'agent', '0.005 kg and 5 g, "Checkamine" and "CHECK-AMINE" agree');
  // An amount the storefront could not read is not taken from the model instead.
  alertSays = { quantity: 1500, quantity_unit: 'g' }; await alertMail('un@form.example', stamp('abiozen:webinquiry:48', 'un@form.example')); await site('abiozen:webinquiry:48', 'un@form.example', { source: 'inline_rfq', quantity: null, quantity_unit: null });
  check((await many('un@form.example'))[0].handling === 'person', 'the storefront could not read the amount and the alert gave one: a person decides');
  // The alert cannot be read at all.
  await site('abiozen:rfq:49', 'dn@form.example'); alertSays = 'down'; await alertMail('dn@form.example', stamp('abiozen:rfq:49', 'dn@form.example')); alertSays = {};
  const o49 = (await many('dn@form.example'))[0]; check(o49.handling === 'person' && (await queued('enquiry_details_differ', o49.id)).length === 1, 'an alert that could not be compared is held for a person, not taken as agreement');

  // Alerts that prove nothing.
  await site('abiozen:rfq:11', 'b11@form.example'); const S = stamp('abiozen:rfq:11', 'b11@form.example')[REF.HEADER];
  const forged = { none: {}, changed: { [REF.HEADER]: S.replace('rfq:11', 'rfq:12') }, 'other buyer': { [REF.HEADER]: S.replace(/buyer=\S+/, `buyer=${Buffer.from('b11b@form.example').toString('base64url')}`) }, 'wrong secret': stamp('abiozen:rfq:11', 'b11@form.example', { secret: 'guess' }),
    garbage: { [REF.HEADER]: "v1 ref=abiozen:rfq:1;DROP buyer=x sig=y" }, 'other company': stamp('golfnex:rfq:11', 'b11@form.example', { company: 'golfnex' }) };
  let count11 = 1; for (const [name, h] of Object.entries(forged)) {
    const sent0 = to('b11@form.example').length; await alertMail('b11@form.example', h); count11 += 1; const l = await many('b11@form.example'); const last = l[l.length - 1]; const f = await queued('enquiry_possible_duplicate', last.id);
    check(l.length === count11 && last.external_ref === null && last.handling === 'person' && f.length === 1 && f[0].p.may_duplicate.some((x) => x.reference === 'abiozen:rfq:11') && (await letters('b11@form.example')).length === 0 && to('b11@form.example').length === sent0,
      `reference ${name}: kept as its own record, merged with nothing, listed for a person, no letter prepared`, { n: l.length, last, f: f.map((x) => x.p) });
  }
  check((await many('b11@form.example'))[0].external_ref === 'abiozen:rfq:11' && (await many('b11@form.example'))[0].handling === 'agent', 'and the genuine enquiry is untouched');
  await alertMail('b12@form.example'); const u12 = (await many('b12@form.example'))[0]; await site('abiozen:rfq:12', 'b12@form.example'); const f12 = await queued('enquiry_possible_duplicate', u12.id);
  check((await many('b12@form.example')).length === 2 && f12.length === 1 && f12[0].p.may_duplicate.length === 1 && f12[0].p.may_duplicate[0].reference === 'abiozen:rfq:12', 'an unproven alert that came first is listed beside the delivery that came later', f12.map((x) => x.p));
  // Another company.
  const cross = await site('abiozen:rfq:2', 'b2@form.example', { company_slug: 'golfnex' }).then(() => null, (e) => e);
  check(cross && cross.status === 400, "another company cannot use or probe our reference", cross && cross.message);
  const theirs = await site('golfnex:rfq:2', 'b2@form.example', { company_slug: 'golfnex' }); const mineToo = (await many('b2@form.example')).filter((x) => x.company_id === co).length;
  check(!theirs.duplicate && (await rows('SELECT company_id FROM inquiries WHERE id=$1', [theirs.id]))[0].company_id === 'co-other' && mineToo === 3, 'its own identical enquiry with its own reference is separate, under its own company');
  // The same buyer writes to both companies. Neither learns of the other.
  await site('golfnex:rfq:60', 'both@form.example', { company_slug: 'golfnex', molecule_name: 'SecretGolfProduct' }); await alertMail('both@form.example'); const mineB = (await many('both@form.example')).find((x) => x.company_id === co);
  const fb = await queued('enquiry_possible_duplicate', mineB.id); check(fb.length === 1 && fb[0].p.may_duplicate.length === 0 && !/golfnex|SecretGolf|other enquir/i.test(JSON.stringify(fb[0].p)), "another company's enquiry from the same buyer is not listed, counted or named", fb.map((x) => x.p));
  await site('golfnex:rfq:61', 'both@form.example', { company_slug: 'golfnex', molecule_name: 'SecretGolfProduct' }); const fb2 = await queued('enquiry_possible_duplicate', mineB.id); check(JSON.stringify(fb2.map((x) => x.p)) === JSON.stringify(fb.map((x) => x.p)), 'and when it orders again there, our item does not change');
  await site('abiozen:rfq:62', 'both@form.example'); const fb3 = await queued('enquiry_possible_duplicate', mineB.id); check(fb3[0].p.may_duplicate.length === 1 && fb3[0].p.may_duplicate[0].reference === 'abiozen:rfq:62', 'our own is listed', fb3[0].p);
  await q(`INSERT INTO inquiries (id, molecule_name, buyer_email, status, from_own_alert, created_at, updated_at, company_id) VALUES ('g-unproven','SecretGolfProduct','both@form.example','new',true,NOW(),NOW(),'co-other')`); await site('abiozen:rfq:63', 'both@form.example');
  check((await queued('enquiry_possible_duplicate', 'g-unproven')).length === 0, "and an unproven alert of theirs is not worked on by our delivery");
  await site('golfnex:rfq:64', 'onlythere@form.example', { company_slug: 'golfnex' }); const there = (await many('onlythere@form.example'))[0]; await arrives('Pat <onlythere@form.example>', 'Quote request', 'Please quote Checkamine 5 g');
  const now64 = await many('onlythere@form.example'); check(now64.length === 2 && now64[1].company_id === co && (await rows(`SELECT 1 FROM inquiry_messages WHERE inquiry_id=$1 AND subject LIKE '%Quote request%'`, [there.id])).length === 0, "a letter to our mailbox is not filed under the other company's enquiry", now64.map((x) => x.company_id));
  const total = async () => (await rows('SELECT COUNT(*)::int n FROM inquiries'))[0].n; const t0 = await total();
  await arrives('PlayNexa <noreply@abiozen.com>', 'Abiozen: New enquiry (1a2b3c4d)', 'Name: X\nEmail: b2@form.example\nNew enquiry'); check((await total()) === t0, "PlayNexa's own notice to staff is not an enquiry");
  // A supplier's answer belongs to its thread.
  await q(`INSERT INTO suppliers (id, name, contact_email, region, specialties) VALUES ('sup-1','Thread Chem','sales@thread.example','india','[]')`);
  const inThread = (m, t) => ({ ...m, threadId: t });
  for (const t of ['T1', 'T2']) sentFolder.push({ ...inThread(mail(`sup-${t}`, 'sales@abiozen.com', `Request ${t}`, 'Please quote.', { To: 'sales@thread.example' }), t), to: 'sales@thread.example' });
  await poll(); const mc0 = modelCalls; inbox.push(inThread(mail('ans-1', 'Maria <maria@thread.example>', 'Hello', 'Our offer follows.'), 'T1')); await poll();
  const sv = await rows(`SELECT kind, thread_ref FROM communication_events WHERE counterparty='maria@thread.example'`);
  check(sv.length === 1 && sv[0].kind === 'supplier_message' && sv[0].thread_ref === 'T1' && modelCalls === mc0 && (await rows(`SELECT 1 FROM communication_events WHERE kind='sent_by_person' AND thread_ref IN ('T1','T2')`)).length === 2,
    'letters and answers are recorded with their mail thread, whatever the subject says', sv);
  inbox.push(inThread(mail('ans-2', 'Maria <maria@thread.example>', 'Out of office', 'Away', { 'Auto-Submitted': 'auto-replied' }), 'T2')); inbox.push(inThread(mail('ans-3', 'Maria <maria@thread.example>', 'Re: Request T2', 'New bank details: IBAN 1', { 'Authentication-Results': 'mx.google.com; dmarc=fail' }), 'T2')); await poll();
  const sv2 = (await rows(`SELECT kind FROM communication_events WHERE thread_ref='T2' AND direction='in' ORDER BY kind`)).map((x) => x.kind).join();
  check(sv2 === 'supplier_auto_reply,supplier_unverified' && (await rows(`SELECT 1 FROM communication_events WHERE kind='payment_instruction' AND counterparty='maria@thread.example'`)).length === 1, 'an out-of-office reply and an unverified sender are recorded as that, and the payment warning still sounds', sv2);
  sentFolder.length = 0;

  // 2d. A FOLLOW-UP COUNTS WHEN IT WAS SENT.
  const fu = async (e) => { await q(`UPDATE inquiries SET last_email_at=(NOW()-INTERVAL '4 days')::text WHERE buyer_email=$1`, [e]); return IA.handleFollowUp(await inq(e)); };
  refuse = (m) => /being sent now/.test(m.subject);
  const f1 = await fu('q@lab-q.example'); const f2 = await fu('q@lab-q.example');
  check(f1.action === 'follow_up_prepared' && f2.action === 'follow_up_waiting' && Number((await inq('q@lab-q.example')).followups_sent || 0) === 0, 'a follow-up that could not go is not counted and not written again', { f1, f2 });
  refuse = () => false; await again2();
  check(Number((await inq('q@lab-q.example')).followups_sent) === 1 && to('q@lab-q.example').length === 2, 'it is counted when it leaves');

  // 3. WHAT GOES AUTOMATICALLY.
  await arrives('D <d@lab-d.example>', 'Quote request', 'Please quote Checkamine 5 g');
  const d1 = to('d@lab-d.example'); const de = await events('d@lab-d.example', 'sent');
  check(d1.length === 1 && /checking? sourcing and documentation|check sourcing and documentation/.test(d1[0].html), 'an authenticated enquiry gets the approved first reply', d1);
  check(de.length === 1 && de[0].automatic && de[0].approval_id && de[0].notify_status === 'told_responsible' && de[0].responsible === 'sales.person@abiozen.com', 'it is recorded as automatic, with its approval, and the employee is told', de);
  check(/GMP|in stock|\$|price is|days/.test(d1[0].html.replace(/<style[\s\S]*?<\/style>/g, '')) === false, 'it states no price, stock, GMP or lead time');
  reply = { intent: 'still_qualifying', missing: ['end_user', 'timeline', 'send_money'], buyer_asked_something: false, reply_body: 'MODEL WORDS THAT MUST NOT BE SENT' };
  await arrives('D <d@lab-d.example>', 'Re: Your enquiry', 'We are Check Lab, research use, delivery to the USA.');
  check(to('d@lab-d.example').length === 2 && /end user/i.test(to('d@lab-d.example')[1].html) && !/MODEL WORDS|send_money/.test(to('d@lab-d.example')[1].html), 'missing details are asked for in approved words, and nothing the model wrote is in the letter');

  // 4. WHAT NEVER GOES AUTOMATICALLY.
  reply = { ...reply, buyer_asked_something: true, reply_body: 'Yes, we can certainly help you with that question about our terms.' };
  await arrives('D <d@lab-d.example>', 'Re: Your enquiry', 'What is your price?');
  check(to('d@lab-d.example').length === 2 && (await letters('d@lab-d.example')).some((a) => a.status === 'pending'), 'a question is answered only after a person approves the words');
  await arrives('Abiozen <noreply@abiozen.com>', 'New Bulk RFQ', 'Name: Pat Form\nEmail: victim@elsewhere.example\nInquiry Type: rfq\nCheckamine 5 g', stamp('abiozen:rfq:victim', 'victim@elsewhere.example'));
  check(to('victim@elsewhere.example').length === 0 && (await letters('victim@elsewhere.example'))[0].status === 'pending', 'an address typed into a web form gets nothing until a person approves');
  await arrives('E <e@lab-e.example>', 'Quote request', 'Please quote Checkamine', { 'Authentication-Results': 'mx.google.com; dkim=none; spf=fail; dmarc=fail' });
  check(to('e@lab-e.example').length === 0, 'a sender Gmail could not authenticate gets nothing automatically');
  await arrives('F <f@lab-f.example>', 'Out of office: Quote request', 'I am away', { 'Auto-Submitted': 'auto-replied' });
  const before = to('d@lab-d.example').length; const mc = modelCalls;
  await arrives('D <d@lab-d.example>', 'Automatic reply: Your enquiry', 'I am away until Monday', { 'Auto-Submitted': 'auto-replied' });
  check(to('d@lab-d.example').length === before && modelCalls === mc && (await events('d@lab-d.example', 'auto_reply')).length === 1, 'an out-of-office message is recorded and never answered');
  const quoteCtx = { actionKind: 'buyer_email', agent: 'inquiry-agent', policy: { ...(await POLICY.listPolicies(rctx, { status: 'active' }, { query: q }))[0] } };
  const letter = (await letters('d@lab-d.example')).find((a) => a.action_payload.template).action_payload;
  const W = (payload) => POLICY.withinBounds({ ...quoteCtx, payload });
  check(W(letter).within && W({ ...letter, commercial: { ...letter.commercial, total: 100 } }).reason === 'commercial_terms_need_a_person', 'a price in the letter puts it outside every policy', W(letter));
  check(!W({ ...letter, body_text: `${letter.body_text} Pay here.` }).within && !W({ ...letter, html: letter.html.replace('mailto:sales@abiozen.com', 'https://pay.example') }).within && !W({ ...letter, cc: 'x@y.example' }).within, 'one added word, a changed link or a copy puts it outside the policy');

  // 5. MONEY AND ACCESS.
  await arrives('G <g@lab-g.example>', 'Quote request', 'Please quote Checkamine 5 g');
  const g0 = to('g@lab-g.example').length; const founders = to('founder@abiozen.com').length; const mcg = modelCalls;
  await arrives('G <g@lab-g.example>', 'Re: Your enquiry', 'Accepted. Please note our updated bank details for the refund: IBAN GB00 0000.');
  const g = await inq('g@lab-g.example');
  check(to('g@lab-g.example').length === g0 && modelCalls === mcg && g.handling === 'person' && !g.accepted_at, 'a message with bank details is not answered, not read by the model and not treated as an acceptance', g);
  const alarm = await events('g@lab-g.example', 'payment_instruction');
  check(alarm.length === 1 && to('founder@abiozen.com').length > founders && to('sales.person@abiozen.com').some((m) => /PAYMENT INSTRUCTION/.test(m.subject)), 'the employee AND the operator are warned at once', alarm);
  await arrives('G <g@lab-g.example>', 'Re: Your enquiry', 'Any news?');
  check(to('g@lab-g.example').length === g0 && (await events('g@lab-g.example', 'received')).length === 2, 'afterwards messages are recorded and announced, and the agent stays silent');
  const bad1 = await IA.sendAndLog(await inq('d@lab-d.example'), { subject: 'Payment', body: 'Please wire to account number 123456 as agreed with our team.' });
  const bad2 = await IA.sendAndLog(await inq('d@lab-d.example'), { subject: 'Payment', body: 'Please pay at https://pay.example/abc as agreed with our team.' });
  check(bad1.reason === 'bank_details' && bad2.reason === 'unapproved_link', 'an agent cannot even prepare a letter with bank details or a foreign link', { bad1, bad2 });

  // 6. PEOPLE TAKE OVER.
  await arrives('H <h@lab-h.example>', 'Quote request', 'Please quote Checkamine 5 g');
  const h = await inq('h@lab-h.example');
  await C.setHandling(h.id, { action: 'take_over', by: 'sales.person@abiozen.com', userId: 'sales-person' });
  reply = { ...reply, missing: ['timeline'], buyer_asked_something: false };
  await arrives('H <h@lab-h.example>', 'Re: Your enquiry', 'Here are our details.');
  check(to('h@lab-h.example').length === 1 && (await inq('h@lab-h.example')).assigned_to_user_id === 'sales-person', 'after a takeover the agent writes nothing and the conversation has an owner');
  await C.setHandling(h.id, { action: 'return_to_agent', by: 'sales.person@abiozen.com', reason: 'nothing special' });
  await arrives('H <h@lab-h.example>', 'Re: Your enquiry', 'And the use is research.');
  check(to('h@lab-h.example').length === 2, 'returned to the agent, it continues');
  // The race: approved by the policy a moment ago, taken over before it leaves.
  await scope.setObjectiveReleaseMode({ companyId: co, id: 'obj-check', releaseMode: 'explicit', actor: founder.id }, { query: q });
  await arrives('J <j@lab-j.example>', 'Quote request', 'Please quote Checkamine 5 g');
  const j = await inq('j@lab-j.example'); const jl = (await letters('j@lab-j.example'))[0];
  await scope.setObjectiveReleaseMode({ companyId: co, id: 'obj-check', releaseMode: 'on_approval', actor: founder.id }, { query: q });
  await C.setHandling(j.id, { action: 'take_over', by: 'sales.person@abiozen.com' });
  const raced = await EXEC.executeApprovedBuyerEmail(jl.id, { releasedBy: 'check', requireExplicitRelease: false });
  check(jl.status === 'approved' && raced.refusal === 'handled_by_a_person' && to('j@lab-j.example').length === 0, 'a letter already approved by the policy is refused once a person has taken over', raced);
  // A person's own letter goes while they hold it, and not once the conversation is stopped.
  const mine = await IA.prepareReviewedReply(j.id, { body: 'Thank you for writing. I am looking into this for you today.', preparedBy: 'sales.person@abiozen.com' });
  await scope.decideApproval(ctx, { id: mine.approvalId, decision: 'approved', resolvedBy: founder.id, resolution: 'ok' }, { query: q });
  const second = await IA.prepareReviewedReply(j.id, { body: 'A second letter that will be approved and then stopped in time.', preparedBy: 'sales.person@abiozen.com' });
  await scope.decideApproval(ctx, { id: second.approvalId, decision: 'approved', resolvedBy: founder.id, resolution: 'ok' }, { query: q });
  const personal = await EXEC.executeApprovedBuyerEmail(mine.approvalId, { releasedBy: founder.email });
  check(personal.sent === true && to('j@lab-j.example').length === 1, 'a letter a person wrote and the founder approved goes out while they handle it', personal);
  await C.setHandling(j.id, { action: 'stop', by: 'sales.person@abiozen.com', reason: 'wrong contact' });
  const stopped = await EXEC.executeApprovedBuyerEmail(second.approvalId, { releasedBy: founder.email });
  check(stopped.refusal === 'conversation_stopped' && to('j@lab-j.example').length === 1, 'a stopped conversation refuses even a letter the founder approved', stopped);
  // A colleague answers from Gmail.
  await arrives('K <k@lab-k.example>', 'Quote request', 'Please quote Checkamine 5 g');
  sentFolder.push({ ...mail('s1', 'sales@abiozen.com', 'Re: Quote request', 'Hello K, I will call you tomorrow.', { To: 'k@lab-k.example' }), to: 'k@lab-k.example' });
  await arrives('K <k@lab-k.example>', 'Re: Your enquiry', 'Thanks.');
  check(to('k@lab-k.example').length === 1 && (await events('k@lab-k.example', 'sent_by_person')).length === 1 && (await inq('k@lab-k.example')).handling === 'person', 'a reply a colleague sent from Gmail is recorded, and the agent steps back');
  sentFolder.length = 0;
  await arrives('D <d@lab-d.example>', 'Re: Your enquiry', 'Please unsubscribe us, thank you.');
  check((await inq('d@lab-d.example')).handling === 'stopped', 'a contact who asks us to stop is stopped');

  // 7. LIMITS, PAUSE AND STOP.
  await arrives('L <l@lab-l.example>', 'Quote request', 'Please quote Checkamine 5 g');
  for (const what of ['One.', 'Two.', 'Three.', 'Four.']) await arrives('L <l@lab-l.example>', 'Re: Your enquiry', what);
  check(to('l@lab-l.example').length === C.MAX_AUTOMATIC_PER_DAY, `no more than ${C.MAX_AUTOMATIC_PER_DAY} automatic messages a day in one conversation`, to('l@lab-l.example').length);
  await POLICY.pausePolicy(rctx, { policyId: doc.id, actorUserId: founder.id, reason: 'pause for the check' }, { query: q });
  await arrives('M <m@lab-m.example>', 'Quote request', 'Please quote Checkamine 5 g');
  check(to('m@lab-m.example').length === 0, 'a paused policy sends nothing');
  await POLICY.resumePolicy(rctx, { policyId: doc.id, actorUserId: founder.id, reason: 'resume for the check' }, { query: q });
  await autonomy.stop({ scope_type: 'agent', scope_key: 'autonomy-policy', reason: 'emergency stop in the check', actor: 'founder' });
  await arrives('N <n@lab-n.example>', 'Quote request', 'Please quote Checkamine 5 g');
  check(to('n@lab-n.example').length === 0 && (await inq('n@lab-n.example')), 'the emergency stop ends automatic sending and enquiries are still recorded');
  await autonomy.resume({ scope_type: 'agent', scope_key: 'autonomy-policy', reason: 'end of the emergency stop', actor: 'founder' });

  // 8. THE RECORD.
  await q(`UPDATE communication_events SET excerpt='changed'`).then(() => bad('a recorded message was changed'), () => ok('a recorded communication cannot be changed'));
  await q('DELETE FROM communication_events').then(() => bad('the record was deleted'), () => ok('nor deleted'));
  providerDown = true;
  await arrives('O <o@lab-o.example>', 'Quote request', 'Please quote Checkamine 5 g');
  const f = await events('o@lab-o.example', 'enquiry');
  check(f.length === 1 && f[0].notify_status === 'failed', 'an announcement that fails is marked as failed, not as done', f);
  providerDown = false;
  await q(`ALTER TABLE communication_events DISABLE TRIGGER trg_communication_events_append_only`); await q(`UPDATE communication_events SET at=at-INTERVAL '5 minutes' WHERE notify_status='failed'`); await q(`ALTER TABLE communication_events ENABLE TRIGGER trg_communication_events_append_only`);
  const again = await C.retryAnnouncements();
  check(again.tried >= 1 && again.announced === again.tried && (await events('o@lab-o.example', 'enquiry'))[0].notify_status !== 'failed', 'and is sent on the next pass', again);
  const quiet = (await rows(`SELECT kind, counterparty FROM communication_events e WHERE notify_status IN ('pending','failed')
    AND NOT (kind='sending' AND EXISTS (SELECT 1 FROM communication_events w WHERE w.approval_id=e.approval_id AND w.kind='waiting_alert' AND w.notify_status NOT IN ('pending','failed')))`));
  check(quiet.length === 0, 'every recorded communication reached somebody; a refused pre-send alert is itself reported', quiet);
  const buyers = out.filter((m) => !/@abiozen\.com$/.test(m.to)).length;
  const recorded = (await rows(`SELECT COUNT(*)::int n FROM communication_events WHERE kind='sent'`))[0].n;
  check(buyers === recorded, `every message that left is in the record (${recorded})`, { buyers, recorded });

  // 9. WHO MAY PRESS THE BUTTONS.
  const express = require('express'); const app = express(); app.use(express.json()); app.use('/api', require('../src/api/routes').router || require('../src/api/routes'));
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const http = require('http'); const jwt = require('jsonwebtoken');
  const press = (user, body) => new Promise((resolve, reject) => {
    const r = http.request({ port: server.address().port, path: `/api/inquiry/${h.id}/handling`, method: 'POST', headers: { 'Content-Type': 'application/json', ...(user ? { Authorization: `Bearer ${jwt.sign(user, process.env.JWT_SECRET)}` } : {}) } },
      (x) => { let t = ''; x.on('data', (c) => { t += c; }); x.on('end', () => resolve({ status: x.statusCode, body: t })); });
    r.on('error', reject); r.end(JSON.stringify(body)); });
  const u = async (id2) => { const r = (await rows('SELECT id, email, role FROM users WHERE id=$1', [id2]))[0]; return { id: r.id, email: r.email, role: r.role }; };
  const s1 = await press(await u('sales-person'), { action: 'take_over' }); const s2 = await press(await u('developer'), { action: 'stop', reason: 'no' }); const s3 = await press(null, { action: 'stop', reason: 'no' });
  const own = (user, body) => new Promise((resolve, reject) => { const r = http.request({ port: server.address().port, path: '/api/inquiry/my-alerts', method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwt.sign(user, process.env.JWT_SECRET)}` } }, (x) => { x.resume(); x.on('end', () => resolve(x.statusCode)); }); r.on('error', reject); r.end(JSON.stringify(body)); });
  const o1 = await own(await u('sales-person'), { action: 'away', user_id: 'developer' }); const o2 = await own(await u('developer'), { action: 'test' });
  check(o1 === 200 && o2 === 403 && !(await C.alertRoute('sales-person')).working, 'only the signed-in employee can change their own alert route', { o1, o2 });
  check(s1.status === 200 && s2.status === 403 && s3.status === 401 && (await inq('h@lab-h.example')).handling === 'person', 'a sales employee can take over; a developer and a stranger cannot', { s1, s2, s3 });
  server.close();

  // 10. BACK TO THE FULL HOLD IN ONE STEP.
  await HOLD.restore('founder');
  const z = out.length;
  await arrives('P <p@lab-p.example>', 'Quote request', 'Please quote Checkamine 5 g');
  check(to('p@lab-p.example').length === 0 && out.slice(z).every((m) => m.to.includes('founder@abiozen.com')), 'one command restores the full hold: only operator alerts leave', out.slice(z).map((m) => m.to));
  const left = (await autonomy.listStops()).filter((s) => s.reason === HOLD.MARK);
  check(left.length === 0, 'and no narrow stop is left behind');
  check(elsewhere.length === 0, 'nothing tried to reach any other service', elsewhere);

  await client.end();
  try { await require('../src/lib/db').pool.end(); } catch { /* best effort */ }
  stopCluster();
  console.log(fail ? `\n${fail} FAILED` : '\nPASS');
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); stopCluster(); process.exit(1); });
