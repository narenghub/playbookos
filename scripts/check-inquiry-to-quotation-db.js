#!/usr/bin/env node
// ── ONE ENQUIRY, FROM THE MAILBOX TO AN APPROVED QUOTATION, WITH NOBODY CARRYING IT ─────────
//
//   node scripts/check-inquiry-to-quotation-db.js;  echo $?
//
// Founder, 23 Dec 2026: "one continuous inquiry-to-approved-quotation workflow without manual
// handoffs between agents", with the HOLD on sending in force. Real migrations and real Postgres; the
// scheduled mailbox job is fired through the real scheduler wrapper and the real kill switch. Gmail and
// the model are scripted. People do three things, because those are the approval controls: the buyer
// writes, a person documents the cost, the founder decides.
//
// The buyer is SYNTHETIC. This proves the mechanism. It is not a customer, a quotation or a sale.
// Exit 0 = every assertion passed. Exit 3 = could not execute (no Postgres binaries), NOT a pass.

'use strict';

const { pgBinCandidates, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');
const { execFileSync } = require('child_process');
const fs = require('fs');

const PGPORT = 55467;
let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { console.log(`  FAIL  ${m}`); fail += 1; };

let temp = null;
function startCluster() {
  const dir = pgBinCandidates()[0];
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/prpa-inq2quote-');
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
const mail = (id, threadId, headers, body) => ({ id, threadId, labelIds: ['UNREAD'], snippet: body.slice(0, 80),
  payload: { mimeType: 'text/plain', headers: Object.entries(headers).map(([name, value]) => ({ name, value })), body: { data: b64(body) } } });

async function main() {
  const base = startCluster();
  if (!base) {
    console.log('  --    no Postgres binaries here; this check did NOT execute');
    process.exit(EXIT_NOT_EXECUTED);
  }
  const url = `postgresql://postgres@localhost/postgres?host=${base}&port=${PGPORT}&sslmode=disable`;
  Object.assign(process.env, { DATABASE_URL: url, MIGRATION_DATABASE_URL: url, NODE_ENV: 'test',
    ADMIN_EMAIL: 'founder@abiozen.com', ADMIN_PASSWORD: `REPLACE_ME-disposable-${Math.random().toString(36).slice(2)}`,
    JWT_SECRET: 'REPLACE_ME-check-only', BUYER_EMAIL_OBJECTIVE_ID: 'obj-check' });
  for (const k of ['ANTHROPIC_API_KEY', 'RESEND_API_KEY', 'TWILIO_ACCOUNT_SID', 'CRON_MODE']) delete process.env[k];

  // ── the scripted outside world ──
  const inbox = []; const outside = []; const modelCalls = [];
  global.fetch = async (u, o = {}) => {
    const s = String(u);
    const json = (x) => ({ ok: true, status: 200, json: async () => x, text: async () => JSON.stringify(x) });
    if (/gmail\.googleapis\.com.*\/messages\?/.test(s)) return json({ messages: inbox.map((m) => ({ id: m.id, threadId: m.threadId })) });
    const one = s.match(/gmail\.googleapis\.com.*\/messages\/([^/?]+)\?/);
    if (one) return json(inbox.find((m) => m.id === one[1]));
    if (/gmail\.googleapis\.com.*\/modify$/.test(s)) return json({});
    outside.push(`${o.method || 'GET'} ${s}`);
    throw new Error('network refused in this check');
  };
  const stub = (p, exports) => { const f = require.resolve(p); require.cache[f] = { id: f, filename: f, loaded: true, exports }; };
  stub('../src/lib/google-auth', { getGoogleAccessToken: async () => ({ access_token: 'check' }), SCOPES: {} });
  stub('../src/lib/llm-spend', { ...require('../src/lib/llm-spend'), meteredCall: async ({ prompt }) => {
    modelCalls.push(prompt.slice(0, 60));
    if (/^Extract structured fields/.test(prompt)) {
      if (/our offer for Checkamine/.test(prompt)) {
        return { text: JSON.stringify({ is_inquiry: true, sender_role: 'supplier', buyer_email: 'export@supplier.example', buyer_company: 'Supplier Ltd', molecule_name: 'Checkamine', quantity: 25, quantity_unit: 'kg', message: 'offers Checkamine' }) };
      }
      const two = /Buyer Two/.test(prompt);
      return { text: JSON.stringify({ is_inquiry: true, buyer_name: two ? 'Buyer Two' : 'Buyer One',
        buyer_email: two ? 'two@second-lab.example' : 'one@first-lab.example', buyer_company: two ? 'Second Lab' : 'First Lab',
        molecule_name: 'Checkamine', cas_number: '50-00-0', quantity: 500, quantity_unit: 'g', message: 'quotation please' }) };
    }
    if (/Buyer's latest reply/.test(prompt)) {
      return { text: JSON.stringify({ intent: 'kyb_provided', reason: 'details given',
        kyb: { company: 'First Lab Inc', country: 'USA', intended_use: 'research' }, reply_body: 'Thank you. We are confirming sourcing and will come back to you with a formal quotation.' }) };
    }
    if (/^Write the COVER NOTE/.test(prompt)) return { text: 'Dear Buyer One,\n\nPlease find our quotation in the table below.\n\nAbiozen Sales' };
    return { text: 'Thank you for your enquiry. Please tell us your organisation, the intended use and the delivery country.\n\nAbiozen Sales' };
  } });

  const { Client } = require('pg');
  const client = new Client({ connectionString: url });
  await client.connect();
  const q = (sql, params) => client.query(sql, params);
  const rows = async (sql, params) => (await q(sql, params)).rows;
  const res = await require('../src/lib/migrate-all').runAll(q, { seeds: false, log: () => {} });
  if (!(res && res.ok)) { bad(`migration chain failed: ${JSON.stringify((res && res.failed) || res)}`); stopCluster(); process.exit(1); }

  const IA = require('../src/lib/agents/inquiry-agent');
  const scope = require('../src/lib/office/scope');
  const { withAlerts } = require('../src/lib/cron-alerts');
  const FO = require('../src/lib/office/financial-ownership');
  const co = (await rows(`SELECT id FROM companies WHERE slug='abiozen'`))[0].id;
  const ctx = Object.freeze({ companyId: co });
  const founder = (await rows(`SELECT id, email FROM users WHERE role IN ('admin','super_admin') LIMIT 1`))[0];
  await q(`INSERT INTO objectives (id, company_id, objective, priority, autonomy_tier, approval_policy, status, created_by)
           VALUES ('obj-check', $1, 'Answer buyers', 'P1', 'supervised', 'all_consequential', 'active', 'check')`, [co]);
  await FO.assignAgentToCompany(ctx, { agentName: 'inquiry-agent', assignedBy: 'check' }, { query: q });
  await IA.seedMoleculePricing();
  for (const [t, k] of [['company', 'abiozen'], ['capability', 'email.send'], ['capability', 'whatsapp.send']]) {
    await q(`INSERT INTO autonomy_stops (scope_type, scope_key, reason, set_by) VALUES ($1,$2,'External communication on HOLD','founder')`, [t, k]);
  }
  let polled = null;
  const poll = async () => { polled = null; await withAlerts('hourly-45-inquiry-poll', async () => { polled = await IA.pollSalesEmailbox(); })(); return polled; };
  const inq = async (e = 'one@first-lab.example') => (await rows('SELECT * FROM inquiries WHERE buyer_email=$1', [e]));
  const approvals = async (id) => (await scope.approvalsForReview(ctx, { statuses: ['pending', 'approved', 'rejected'] }, { query: q }))
    .filter((a) => a.action_payload.inquiry_id === id);
  const check = (c, good, wrong) => (c ? ok(good) : bad(`${good} :: ${typeof wrong === 'string' ? wrong : JSON.stringify(wrong)}`.slice(0, 600)));

  // 1. Two storefront alerts arrive in the same minute. The scheduled job reads them under the HOLD.
  process.env.PLAYBOOKOS_WEBHOOK_SECRET = 'shared-check-value'; const REF = require('../src/lib/office/enquiry-reference');
  const alert = (n, name, email) => mail(`m-${n}`, `t-${n}`, { From: 'Abiozen <noreply@abiozen.com>', 'Reply-To': email, Subject: 'New Bulk RFQ', [REF.HEADER]: REF.build({ ref: `abiozen:rfq:${n}`, buyer: email, secret: process.env.PLAYBOOKOS_WEBHOOK_SECRET }) }, `From: ${email}\n${name}\nCheckamine 500 g`);
  inbox.push(alert(1, 'Buyer One', 'one@first-lab.example'), alert(2, 'Buyer Two', 'two@second-lab.example'));
  const p1 = await poll();
  check(p1 && p1.new_inquiries === 2 && !p1.errors.length, 'INQUIRY: the scheduled job reads two storefront enquiries with the HOLD in force', p1);
  const [one] = await inq(); const [two] = await inq('two@second-lab.example');
  const a1 = one ? await approvals(one.id) : []; const a2 = two ? await approvals(two.id) : [];
  check(a1.length === 1 && a2.length === 1 && a1[0].status === 'pending', 'each buyer has a qualifying reply waiting for approval, including the second in the same minute', { a1: a1.length, a2: a2.length });

  // 2. The buyer answers. No price has been verified, so the work passes to procurement by itself.
  inbox.length = 0;
  inbox.push(mail('m-3', 't-9', { From: 'Buyer One <one@first-lab.example>', Subject: 'Re: Inquiry' }, 'First Lab Inc, USA, for research.'));
  const p2 = await poll();
  const [b] = await inq();
  check(p2 && p2.replies_routed === 1 && b.status === 'quote_blocked' && b.kyb_status === 'provided', 'COMPLIANCE: details recorded as given by the buyer, not as approved', { p2, s: b.status, k: b.kyb_status });
  const src = await rows(`SELECT * FROM approval_queue WHERE subject_key=$1`, [`inquiry:${b.id}`]);
  check(src.length === 1 && src[0].priority === 'HIGH' && JSON.parse(src[0].action_payload).blocked_reason, 'PROCUREMENT: one sourcing request is waiting, linked to the enquiry', src);
  await IA.generateQuote(b.id);
  check((await rows(`SELECT 1 FROM approval_queue WHERE subject_key=$1`, [`inquiry:${b.id}`])).length === 1, 'asking again does not queue it twice');
  check((await rows('SELECT 1 FROM inquiry_quotes')).length === 0, 'no quotation exists without a documented cost');
  await q(`UPDATE inquiries SET molecule_name='Metformin HCl', cas_number='1115-70-4' WHERE id=$1`, [two.id]);
  const seeded = await IA.generateQuote(two.id);
  check(seeded.blocked_reason === 'price_not_verified', 'FINANCE: a price that came from seed data is refused', seeded);

  // The supplier answers with "enquiry" in the subject. It is procurement's mail, not a customer.
  inbox.length = 0;
  inbox.push(mail('m-4', 't-4', { From: 'Supplier <export@supplier.example>', Subject: 'Checkamine enquiry for USA market' }, 'Please find our offer for Checkamine, 25 kg.'));
  const p3 = await poll();
  check(p3 && p3.supplier_replies === 1 && (await inq('export@supplier.example')).length === 0
    && (await rows(`SELECT 1 FROM approval_queue WHERE action_type='supplier_reply_received' AND status='pending'`)).length === 1,
  'PROCUREMENT: a supplier reply goes to procurement and is not filed as a customer', p3);

  // 3. A person documents the cost. Too thin first, then sufficient.
  const cost = { price_per_kg_usd: 2000, lead_time_days: 21, cost_basis: 'supplier quotation SQ-1, freight quotation FQ-1' };
  const thin = await IA.recordDocumentedCost(b.id, { ...cost, documented_cost_usd: 1000 }, { by: 'procurement@abiozen.com' });
  check(thin.quotation && thin.quotation.blocked_reason === 'margin_below_minimum', 'FINANCE: under 15% margin is refused', thin);
  const good = await IA.recordDocumentedCost(b.id, { ...cost, documented_cost_usd: 700 }, { by: 'procurement@abiozen.com' });
  check(good.quotation && good.quotation.prepared && !good.quotation.sent, 'SALES: recording the cost prepares the quotation at once', good);
  const quote = (await approvals(b.id)).find((x) => /^quotation /.test(x.reason));
  check(quote && quote.status === 'pending' && /Margin 33\.3% on a documented cost/.test(quote.reason) && /nobody has checked them/.test(quote.reason),
    'the approver sees the terms, the margin, its source and the unchecked buyer details', quote && quote.reason);
  check(quote && !/GMP|DMF|99%|98%|in stock/i.test(quote.action_payload.html), 'the quotation claims no GMP, DMF, purity or stock');
  check((await rows(`SELECT status FROM approval_queue WHERE subject_key=$1`, [`inquiry:${b.id}`]))[0].status === 'approved', 'the sourcing request closes itself');

  // 4. The founder decides. Approving is not sending: the HOLD still refuses.
  await scope.decideApproval(ctx, { id: quote.id, decision: 'approved', resolvedBy: founder.id, resolution: 'terms checked' }, { query: q });
  check((await approvals(b.id)).find((x) => x.id === quote.id).status === 'approved', 'FOUNDER: the quotation is approved');
  const live = await IA.currentQuoteCommercial(quote.action_payload.commercial, b.id);
  check(live.ok, 'the approved terms still match the live figures', live);
  const { assertSendAllowed } = require('../src/lib/email-gate');
  const send = await assertSendAllowed({ workflow: 'legacy-inquiry-buyer-email', agent: 'inquiry-agent', to: 'one@first-lab.example', approvalId: quote.id, digest: quote.action_payload.transport_digest });
  check(!send.allowed && (await inq())[0].status === 'quote_awaiting_approval', 'and it is NOT sent: the HOLD refuses, and no status says otherwise', send);

  // 5. One record of the whole path, and nothing left the building.
  const L = require('../src/lib/office/commercial-lifecycle');
  const at = await L.threadFor(ctx, { recordTable: 'inquiries', recordId: b.id }, { query: q });
  const thread = at ? await L.followThread(ctx, at.threadId, { query: q }) : null;
  const reached = JSON.stringify(thread || {});
  check(at && /inquiry_quotes/.test(reached) && /"inquiries"/.test(reached), 'the enquiry and quotation are on one commercial thread', thread);
  check(outside.length === 0, 'nothing attempted to reach anyone outside', outside);
  const M = require('../src/lib/office/workforce-monitor');
  const m = await M.workforce(ctx, { query: q });
  check(m.commercial.quotations_prepared.value === 1 && m.commercial.quotations_sent.value === 0 && m.commercial.cash_collected_usd.value === 0,
    'MONITORING: 1 quotation prepared, 0 sent, $0 collected', m.commercial);
  await M.reportDaily({ query: q });
  check((await rows(`SELECT 1 FROM notifications WHERE title LIKE 'Workforce:%'`)).length === 1, 'the daily report reaches the in-app feed');
  console.log(`        ${modelCalls.length} model calls (scripted)`);

  await client.end();
  try { await require('../src/lib/db').pool.end(); } catch { /* best effort */ }
  stopCluster();
  console.log(fail ? `\n${fail} FAILED` : '\nPASS  enquiry -> qualification -> procurement -> finance -> quotation -> founder approval, on synthetic buyers, with nothing sent');
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); stopCluster(); process.exit(1); });
