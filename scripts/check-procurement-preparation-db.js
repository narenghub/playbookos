#!/usr/bin/env node
// ── PROCUREMENT WORK PREPARED INSIDE, ONCE EACH, WITH THE GAPS STATED ───────────────────
//
//   node scripts/check-procurement-preparation-db.js;  echo $?
//
// Real migrations, real Postgres, the real scheduler wrapper and kill switch. Every network call is
// counted and refused. Buyers and suppliers are SYNTHETIC. Exit 0 = passed. Exit 3 = could not execute.

'use strict';

const { pgBinCandidates, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');
const { execFileSync } = require('child_process');
const fs = require('fs');

const PGPORT = 55613;
let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { console.log(`  FAIL  ${m}`); fail += 1; };

let temp = null;
function startCluster() {
  const dir = pgBinCandidates()[0];
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/prpa-procprep-');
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


async function main() {
  const base = startCluster();
  if (!base) { console.log('  --    no Postgres binaries here; this check did NOT execute'); process.exit(EXIT_NOT_EXECUTED); }
  const url = `postgresql://postgres@localhost/postgres?host=${base}&port=${PGPORT}&sslmode=disable`;
  Object.assign(process.env, { DATABASE_URL: url, MIGRATION_DATABASE_URL: url, NODE_ENV: 'test', ADMIN_EMAIL: 'founder@abiozen.com',
    ADMIN_PASSWORD: `REPLACE_ME-disposable-${Math.random().toString(36).slice(2)}`, JWT_SECRET: 'REPLACE_ME-check-only', RESEND_API_KEY: 'REPLACE_ME-not-a-key' });
  for (const k of ['ANTHROPIC_API_KEY', 'TWILIO_ACCOUNT_SID', 'CRON_MODE', 'ALERT_EMAIL']) delete process.env[k];
  const network = []; global.fetch = async (u) => { network.push(String(u)); throw new Error('network refused in this check'); };
  for (const lib of ['http', 'https']) { const real = require(lib).request; require(lib).request = (...a) => { network.push(lib); return real(...a); }; }

  const { Client } = require('pg'); const client = new Client({ connectionString: url }); await client.connect();
  const q = (sql, params) => client.query(sql, params); const rows = async (sql, params) => (await q(sql, params)).rows;
  const res = await require('../src/lib/migrate-all').runAll(q, { seeds: false, log: () => {} });
  if (!(res && res.ok)) { bad(`migration chain failed: ${JSON.stringify((res && res.failed) || res)}`); stopCluster(); process.exit(1); }
  const check = (c, good, wrong) => (c ? ok(good) : bad(`${good} :: ${typeof wrong === 'string' ? wrong : JSON.stringify(wrong)}`.slice(0, 900)));

  const PP = require('../src/lib/office/procurement-preparation'); const autonomy = require('../src/lib/autonomy');
  const FO = require('../src/lib/office/financial-ownership'); const { withAlerts } = require('../src/lib/cron-alerts');
  const co = (await rows(`SELECT id FROM companies WHERE slug='abiozen'`))[0].id;
  await q(`INSERT INTO companies (id, display_name, slug, status) VALUES ('co-other','Other Co','other-co','active') ON CONFLICT DO NOTHING`);
  let last = null;
  const cron = async (deps) => { last = null; await withAlerts('procurement-preparation-hourly', async () => { last = await PP.runPreparation({}, deps); })(); return last; };
  const pending = async (kind) => (await rows(`SELECT * FROM approval_queue WHERE status='pending' AND action_type=$1 AND agent_name='procurement-agent' ORDER BY subject_key`, [kind])).map((r) => ({ ...r, p: JSON.parse(r.action_payload) }));
  const enquiry = async (id, over = {}) => {
    const d = { molecule_name: 'Checkamine', cas_number: '64-17-5', quantity_requested: 5, quantity_unit: 'kg', buyer_name: 'Alex Hidden', buyer_email: 'alex@hidden.example', buyer_company: 'Hidden Labs Inc', status: 'quote_blocked', ...over };
    await q(`INSERT INTO inquiries (id, ${Object.keys(d).join(',')}) VALUES ($1,${Object.keys(d).map((_, i) => `$${i + 2}`).join(',')})`, [id, ...Object.values(d)]);
    await q(`INSERT INTO approval_queue (id, agent_name, action_type, action_payload, status, subject_key) VALUES ($1,'inquiry-agent','source_for_inquiry','{}','pending',$2)`, [`src-${id}`, `inquiry:${id}`]);
  };
  const supplier = (id, name, email, over = {}) => q(`INSERT INTO suppliers (id, name, contact_email, region, specialties, gmp_certified, reliability_score) VALUES ($1,$2,$3,'india','[]',$4,$5)`, [id, name, email, over.gmp || 0, over.score || 50]);
  const event = (kind, dir, who, ago, subject = 'Quotation request') => q(`INSERT INTO communication_events (id, at, direction, kind, counterparty, subject, actor) VALUES ($1, NOW() - $2::interval, $3, $4, $5, $6, 'check')`, [require('crypto').randomUUID(), ago, dir, kind, who, subject]);
  await q('DELETE FROM suppliers');
  await supplier('s-seeded', 'Seeded Pharma', 'bd@seeded.example', { gmp: 1, score: 99 }); await supplier('s-real', 'Replies Chem', 'sales@replies.example');
  await supplier('s-dhl', 'DHL Express', 'desk@dhl.com', { score: 100 });
  for (const n of [1, 2]) await q(`INSERT INTO supplier_outreach_log (id, rfq_id, supplier_id, email_sent_to, sent_at, replied_at, status) VALUES ($1,$2,'s-real','sales@replies.example',(NOW()-INTERVAL '40 days')::text,(NOW()-INTERVAL '38 days')::text,'replied')`, [`old-${n}`, `rfq-old-${n}`]);
  await enquiry('i-full'); await enquiry('i-thin', { quantity_requested: null, cas_number: '64-17-9' });

  // 1. COMPANY SCOPE.
  let r = await cron();
  check(r && r.refusal && !r.worked && (await pending('supplier_rfq_draft')).length === 0, 'two companies and no assignment: it refuses, and says so in the log', r);
  await FO.assignAgentToCompany(Object.freeze({ companyId: 'co-other' }), { agentName: 'procurement-agent', assignedBy: 'check' }, { query: q });
  r = await cron();
  check(r.refusal === 'not_the_owning_company' && (await pending('supplier_rfq_draft')).length === 0, 'assigned to another company, it reads nothing of ours', r);
  await FO.assignAgentToCompany(Object.freeze({ companyId: co }), { agentName: 'procurement-agent', assignedBy: 'check' }, { query: q });

  const realStop = autonomy.stop; autonomy.stop = async (...a) => { const x = await realStop(...a); if (!x || x.ok !== true) throw new Error(`the stop was not applied: ${x && x.error}`); return x; };

  // 2. UNDER THE SEND-ONLY HOLD, AND ONLY THAT.
  await autonomy.stop({ scope_type: 'company', scope_key: 'abiozen', reason: 'External communication on HOLD', actor: 'founder' });
  check((await cron()) === null, 'a company stop without the two sending stops ends it');
  for (const c of ['email.send', 'whatsapp.send']) await autonomy.stop({ scope_type: 'capability', scope_key: c, reason: 'External communication on HOLD', actor: 'founder' });
  r = await cron();
  check(r && r.worked && !r.failed.length, 'under the hold on sending, it prepares', r);
  const [full, thin] = await pending('supplier_rfq_draft');
  check(full.p.ready && /Quantity: 5 kg/.test(full.p.draft.body) && /64-17-5/.test(full.p.draft.body), 'a waiting buyer gets a draft supplier request with the stated product and quantity', full.p);
  check(!/hidden|alex/i.test(JSON.stringify(full.p)), 'the buyer is named nowhere in it');
  check(full.p.missing.includes('specification or purity') && !/\d+ ?%/.test(full.p.draft.body), 'purity was not stated, so it is listed as missing and not invented', full.p.missing);
  check(!thin.p.ready && thin.p.draft === null && thin.p.missing.includes('quantity') && thin.p.missing.some((m) => /not a valid number/.test(m)), 'no quantity and a wrong CAS number: no draft, and both gaps are named', thin.p);
  const s0 = full.p.suppliers;
  check(s0[0].name === 'Replies Chem' && /answered 2 of 2/.test(s0[0].evidence.join()) && /has written/.test(s0[0].address), 'a supplier who answers outranks a seeded score of 99', s0);
  check(/NOT verified/.test(s0[1].evidence.join()) && /NOT verified/.test(s0[1].address), 'a GMP flag and an address nobody checked are described as not verified', s0[1]);
  check(!/DHL/i.test(JSON.stringify(s0)), 'the carrier the founder handles himself is left out');

  // 3. ONCE EACH, ALSO TOGETHER, ALSO AFTER A FAILURE.
  r = await cron(); check(r.prepared === 0 && r.replaced === 0 && r.unchanged === 2, 'unchanged facts write nothing', r);
  await q(`UPDATE inquiries SET quantity_requested=8 WHERE id='i-full'`);
  const two = await Promise.all([PP.runPreparation({}), PP.runPreparation({})]);
  const now = await pending('supplier_rfq_draft'); const all = await rows(`SELECT status, superseded_by FROM approval_queue WHERE action_type='supplier_rfq_draft' AND subject_key='inquiry:i-full'`);
  check(now.length === 2 && /8 kg/.test(now[0].p.draft.body) && all.filter((x) => x.status === 'superseded').length === 1 && all.some((x) => x.superseded_by === now[0].id), 'changed facts replace the item once, even with two runs at the same time, and keep the old one', { two, all });
  await q(`UPDATE approval_queue SET status='rejected' WHERE id=$1`, [now[0].id]);
  r = await cron(); check((await pending('supplier_rfq_draft')).length === 1, 'what a person rejected is not proposed again unchanged', r);
  await enquiry('i-new'); const pool = require('../src/lib/db').query; let broke = 0;
  const flaky = (sql, p) => (/INSERT INTO approval_queue/.test(sql) && !broke++ ? Promise.reject(new Error('connection lost')) : pool(sql, p));
  r = await PP.runPreparation({}, { query: flaky });
  check(r.failed.length === 1 && (await pending('supplier_rfq_draft')).length === 1, 'a database failure is reported, not swallowed', r);
  r = await cron(); check(r.prepared === 1 && (await pending('supplier_rfq_draft')).length === 2, 'and the next run prepares what was missed, once', r);

  // 4. WHO HAS NOT ANSWERED, INCLUDING LETTERS SENT BY HAND.
  await supplier('s-quiet', 'Quiet Chem', 'sales@quiet.example'); await supplier('s-fresh', 'Fresh Chem', 'sales@fresh.example'); await supplier('s-log', 'Logged Chem', 'sales@logged.example');
  await event('sent_by_person', 'out', 'sales@quiet.example, copy@quiet.example', '9 days'); await event('sent_by_person', 'out', 'sales@fresh.example', '1 hour');
  await event('sent_by_person', 'out', 'desk@dhl.com', '9 days', 'CANB44213'); await event('sent_by_person', 'out', 'sales@replies.example', '9 days'); await event('supplier_message', 'in', 'sales@replies.example', '7 days');
  await q(`INSERT INTO supplier_outreach_log (id, rfq_id, supplier_id, email_sent_to, email_subject, sent_at, status) VALUES ('log-1','rfq-x','s-log','sales@logged.example','RFQ',(NOW()-INTERVAL '12 days')::text,'no_response')`);
  await cron(); let od = await pending('supplier_reply_overdue');
  check(od.map((x) => x.p.supplier).sort().join() === 'Logged Chem,Quiet Chem', 'overdue: a letter sent by hand and one sent by PlayNexa; not the recent, the answered or the excluded one', od.map((x) => x.p.supplier));
  check(/has not answered/.test(od[0].p.task) && od[0].p.draft && (await rows(`SELECT status FROM supplier_outreach_log WHERE id='log-1'`))[0].status === 'no_response', 'each has a reminder draft, and the original record is untouched');
  await event('supplier_message', 'in', 'sales@quiet.example', '1 minute'); r = await cron(); od = await pending('supplier_reply_overdue');
  check(od.length === 1 && r.settled === 1 && (await rows(`SELECT notes FROM approval_queue WHERE action_type='supplier_reply_overdue' AND subject_key='supplier:s-quiet'`))[0].notes.includes('answered'), 'when the answer arrives the item leaves the queue with the reason', r);
  const D = (s) => new Date(`${s}T18:00:00Z`);
  check(PP.workingDaysSince(D('2026-12-18'), D('2026-12-21')) === 1 && PP.workingDaysSince(D('2026-12-21'), D('2026-12-24')) === 3 && PP.workingDaysSince(D('2026-12-19'), D('2026-12-20')) === 0, 'weekends are not counted');

  // 5. REPLIES SIDE BY SIDE.
  await q(`INSERT INTO rfq_requests (id, molecule_name, week_start, status) VALUES ('rfq-1','Checkamine','2026-12-21','responded')`);
  const reply = (id, name, price, over = {}) => q(`INSERT INTO rfq_responses (id, rfq_id, supplier_name, price_per_kg, currency, lead_time_days, purity_offered, coa_available, raw_response) VALUES ($1,'rfq-1',$2,$3,'USD',$4,$5,$6,$7)`, [id, name, price, over.lead || null, over.purity || null, over.coa || 0, over.raw || null]);
  await reply('a', 'Cheap Words', 10); await reply('b', 'Documented', 40, { lead: 14, purity: '99%', coa: 1, raw: 'our offer' }); await reply('c', 'No Price', null, { lead: 5 });
  await cron(); const [opt] = await pending('supplier_options');
  check(opt.p.options[0].supplier === 'Documented' && opt.p.options.find((o) => o.supplier === 'No Price').goods_price_per_kg === null, 'documented offers come before a cheap claim, and a missing price stays missing', opt.p.options);
  check(opt.p.not_included.includes('freight') && !/recommend|winner|margin of/i.test(JSON.stringify(opt.p)) && (await rows(`SELECT 1 FROM rfq_responses WHERE recommended=1 OR score IS NOT NULL`)).length === 0, 'freight and duty are named as not included, and no winner is written anywhere');

  // 6. STOPS.
  await enquiry('i-stop1'); await enquiry('i-stop2'); let asks = 0;
  const pull = { ...autonomy, checkStopped: async (...a) => { asks += 1; if (asks === 3) await autonomy.stop({ scope_type: 'agent', scope_key: 'procurement-agent', reason: 'emergency stop in the check', actor: 'founder' }); return autonomy.checkStopped(...a); } };
  const before = (await rows('SELECT COUNT(*)::int n FROM approval_queue'))[0].n;
  r = await PP.runPreparation({}, { autonomy: pull });
  check(/agent:procurement-agent/.test(r.stopped || '') && r.prepared === 0 && (await rows('SELECT COUNT(*)::int n FROM approval_queue'))[0].n === before, 'a stop pulled in the middle of a run ends it at the next item', r);
  check((await cron()) === null, 'and the schedule does not start it again');
  await autonomy.resume({ scope_type: 'agent', scope_key: 'procurement-agent', reason: 'end of the emergency stop', actor: 'founder' });
  await q(`UPDATE inquiries SET handling='stopped' WHERE id='i-stop1'`); await q(`UPDATE inquiries SET status='closed' WHERE id='i-new'`);
  await cron(); const left = (await pending('supplier_rfq_draft')).map((x) => x.subject_key);
  check(left.includes('inquiry:i-stop2') && !left.includes('inquiry:i-stop1') && !left.includes('inquiry:i-new'), 'a stopped or closed enquiry needs no supplier', left);

  // 7. THE RECORD, AND NOTHING ELSE.
  const log = await rows(`SELECT action_type, COUNT(*)::int n FROM agent_activity_log WHERE agent_name='procurement-agent' GROUP BY 1`);
  const n = Object.fromEntries(log.map((x) => [x.action_type, x.n]));
  check(n.procurement_preparation_refused === 2 && n.procurement_item_prepared >= 6 && n.procurement_item_replaced >= 1 && n.procurement_item_settled >= 2 && n.procurement_preparation_run >= 8, 'every refusal, item, replacement, settlement and run is in the activity log', n);
  check(network.length === 0, 'no network call of any kind was attempted', network);
  check((await rows(`SELECT 1 FROM email_log`)).length === 0 && (await require('../src/lib/office/scope').approvalsForReview(Object.freeze({ companyId: co }), { statuses: ['pending', 'approved'] }, { query: q })).length === 0, 'no email was attempted, and no sendable letter was created');

  await client.end();
  try { await require('../src/lib/db').pool.end(); } catch { /* best effort */ }
  stopCluster();
  console.log(fail ? `\n${fail} FAILED` : '\nPASS');
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); stopCluster(); process.exit(1); });
