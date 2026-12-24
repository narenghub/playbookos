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
  const event = (kind, dir, who, ago, subject = 'Quotation request', thread = null) => q(`INSERT INTO communication_events (id, at, direction, kind, counterparty, subject, actor, thread_ref) VALUES ($1, NOW() - $2::interval, $3, $4, $5, $6, 'check', $7)`, [require('crypto').randomUUID(), ago, dir, kind, who, subject, thread]);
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

  // 3b. A UNIT IS STATED OR IT IS MISSING.
  const units = { 'u-null': [5, null], 'u-g': [250, 'g'], 'u-kg': [2, 'kg'] };
  for (const [k, [n1, u1]] of Object.entries(units)) await enquiry(k, { quantity_requested: n1, quantity_unit: u1 });
  await cron(); const drafts = Object.fromEntries((await pending('supplier_rfq_draft')).map((x) => [x.subject_key.slice(8), x.p]));
  check(!drafts['u-null'].ready && drafts['u-null'].draft === null && drafts['u-null'].missing.includes('unit of the quantity') && !drafts['u-null'].missing.includes('quantity'),
    'a quantity without a unit: no draft, and the unit is what is missing', drafts['u-null']);
  check(/Quantity: 250 g\n/.test(drafts['u-g'].draft.body) && /Quantity: 2 kg\n/.test(drafts['u-kg'].draft.body), 'g and kg are repeated as stated');
  // Twenty times more, because this once depended on the order in which the two runs happened to write.
  await enquiry('u-race'); await cron();
  let dangling = 0; let doubled = 0;
  for (let n = 0; n < 20; n += 1) {
    await q(`UPDATE inquiries SET quantity_requested=$1 WHERE id='u-race'`, [20 + n]);
    await Promise.all([PP.runPreparation({}), PP.runPreparation({}), PP.runPreparation({})]);
    const h = await rows(`SELECT id, status, superseded_by FROM approval_queue WHERE action_type='supplier_rfq_draft' AND subject_key='inquiry:u-race'`);
    dangling += h.filter((x) => x.status === 'superseded' && !h.some((y) => y.id === x.superseded_by)).length; doubled += h.filter((x) => x.status === 'pending').length === 1 ? 0 : 1;
  }
  check(dangling === 0 && doubled === 0, 'three runs together, twenty times: always one waiting item, and every replaced one names a real successor', { dangling, doubled });
  await q(`UPDATE inquiries SET status='closed' WHERE id LIKE 'u-%'`); await cron();

  // 4. WHO HAS NOT ANSWERED: ONE ITEM PER REQUEST.
  await supplier('s-two', 'Two Asks Chem', 'sales@two.example'); await supplier('s-fresh', 'Fresh Chem', 'sales@fresh.example'); await supplier('s-gm', 'Shared Mail Chem', 'supplier.one@gmail.com');
  const sentRfq = (rfq, sup, email) => q(`INSERT INTO supplier_outreach_log (id, rfq_id, supplier_id, email_sent_to, email_subject, sent_at, status) VALUES ($1,$2,$3,$4,$5,(NOW()-INTERVAL '12 days')::text,'no_response')`, [`log-${rfq}`, rfq, sup, email, `RFQ ${rfq}`]);
  const od = async () => { await cron(); return pending('supplier_reply_overdue'); }; const keys = (l) => l.map((x) => x.subject_key).sort().join();
  await sentRfq('rfq-A', 's-two', 'sales@two.example'); await sentRfq('rfq-B', 's-two', 'sales@two.example');
  await event('sent_by_person', 'out', 'sales@two.example, copy@two.example', '9 days', 'Product C', 'th-C'); await event('sent_by_person', 'out', 'sales@two.example', '9 days', 'Product D', 'th-D');
  await event('sent_by_person', 'out', 'sales@fresh.example', '1 hour', 'New', 'th-F'); await event('sent_by_person', 'out', 'desk@dhl.com', '9 days', 'CANB44213', 'th-X');
  let l4 = await od();
  check(keys(l4) === 'rfq:rfq-A:s-two,rfq:rfq-B:s-two,thread:th-C,thread:th-D', 'four open requests to one supplier are four overdue items; the recent and the excluded one are not there', keys(l4));
  await event('supplier_message', 'in', 'maria@two.example', '7 days', 'Re: Product C', 'th-C'); l4 = await od();
  check(keys(l4) === 'rfq:rfq-A:s-two,rfq:rfq-B:s-two,thread:th-D', 'an answer in one thread closes that request and none of the other three', keys(l4));
  check(l4.every((x) => x.p.possibly_related.length === 0), 'and is not offered as a hint for them either, because it is known what it answers', l4.map((x) => x.p.possibly_related));
  const settledNote = (await rows(`SELECT notes FROM approval_queue WHERE subject_key='thread:th-C' AND action_type='supplier_reply_overdue'`))[0].notes;
  check(/answered/.test(settledNote), 'the closed one keeps the reason', settledNote);
  await q(`INSERT INTO rfq_responses (id, rfq_id, supplier_id, supplier_name) VALUES ('resp-A','rfq-A','s-two','Two Asks Chem')`); l4 = await od();
  check(keys(l4) === 'rfq:rfq-B:s-two,thread:th-D', 'a reply recorded against one RFQ closes that RFQ only', keys(l4));
  await event('supplier_message', 'in', 'sales@two.example', '2 days', 'Season greetings and new prices', 'th-new'); l4 = await od();
  check(keys(l4) === 'rfq:rfq-B:s-two,thread:th-D' && l4.every((x) => x.p.possibly_related.length === 1 && /check whether it answers this/.test(x.p.task)),
    'an unrelated or unlinked message closes nothing; it is shown for a person to judge', l4.map((x) => x.p));
  await event('supplier_unverified', 'in', 'sales@two.example', '1 day', 'Re: Product D', 'th-D'); await event('supplier_auto_reply', 'in', 'sales@two.example', '1 day', 'Out of office', 'th-D');
  await event('supplier_message', 'in', 'stranger@elsewhere.example', '1 day', 'Re: Product D', 'th-D'); l4 = await od();
  check(keys(l4).includes('thread:th-D'), 'an unverified sender, an out-of-office reply and a stranger in the thread do not close it', keys(l4));
  const n4 = (await rows('SELECT COUNT(*)::int n FROM approval_queue'))[0].n; await cron(); await cron();
  check((await rows('SELECT COUNT(*)::int n FROM approval_queue'))[0].n === n4, 'running again adds nothing');
  await event('sent_by_person', 'out', 'sales@two.example', '8 days', 'Re: Product C', 'th-C2'); await event('sent_by_person', 'out', 'sales@two.example', '9 days', 'Old letter', null);
  await event('sent_by_person', 'out', 'supplier.one@gmail.com', '9 days', 'Product G', 'th-G'); await event('supplier_message', 'in', 'other.person@gmail.com', '1 day', 'Re: Product G', 'th-G'); l4 = await od();
  const loose = l4.find((x) => x.subject_key.startsWith('letter:'));
  check(loose && /a person must check/.test(loose.p.answered_only_by), 'a letter without a thread stays for a person, whatever arrives later', loose && loose.p);
  check(keys(l4).includes('thread:th-G'), 'somebody else at a shared mail provider is not the supplier');
  check((await rows(`SELECT status, replied_at FROM supplier_outreach_log WHERE id='log-rfq-B'`))[0].replied_at === null && l4.every((x) => x.p.draft), 'each has a reminder draft, and the original records are untouched');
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

  // 6b. MORE THAN ONE RUN CAN HOLD. 130 items that never change must not keep the later ones waiting.
  await q(`UPDATE inquiries SET status='closed'`); await cron(); await cron(); await cron();
  for (let k = 0; k < 130; k += 1) await enquiry(`bulk-${String(k).padStart(3, '0')}`);
  const have = async () => new Set((await pending('supplier_rfq_draft')).map((x) => x.subject_key.slice(8)));
  await q('DELETE FROM procurement_preparation_state'); const r1 = await cron(); const h1 = await have();
  check(r1.prepared === 50 && h1.size === 50 && r1.visited.supplier_rfq_draft === '50 of 130' && r1.settled === 0, 'a run prepares 50 of 130, says so, and settles nothing it did not reach', r1);
  // A crash in the middle of the second run: the connection dies for good at the 20th item.
  let writes = 0; const dies = (sql, p2) => { if (/INSERT INTO approval_queue/.test(sql)) writes += 1; return writes > 20 ? Promise.reject(new Error('process killed')) : pool(sql, p2); };
  await PP.runPreparation({}, { query: dies }).catch(() => {}); const h2 = await have();
  check(h2.size === 70, 'the second run dies after 20 more', h2.size);
  const r3 = await cron(); const h3 = await have();
  check(r3.prepared === 50 && h3.size === 120, 'the next continues where it died: nothing twice, nothing lost', { r3, size: h3.size });
  await enquiry('aaa-new'); await q(`UPDATE inquiries SET quantity_requested=9 WHERE id='bulk-005'`); await q(`UPDATE inquiries SET status='closed' WHERE id='bulk-001'`);
  let poison = 0; const sick = (sql, p2) => (/INSERT INTO approval_queue/.test(sql) && p2 && p2[5] === 'inquiry:bulk-125' ? (poison += 1, Promise.reject(new Error('bad row'))) : pool(sql, p2));
  const r4 = await PP.runPreparation({}, { query: sick }); const h4 = await have();
  check(r4.failed.length === 1 && poison === 1 && h4.has('bulk-129') && h4.has('aaa-new') && !h4.has('bulk-125'), 'one item that always fails is reported and does not hold up the others; it goes round to a new entry', r4);
  check(!h4.has('bulk-001') && r4.settled >= 1, 'a closed enquiry is settled from the whole list, although this run did not visit it', r4);
  await cron(); await cron(); await cron(); const all6 = await pending('supplier_rfq_draft');
  check(all6.length === 130 && /9 kg/.test(all6.find((x) => x.subject_key === 'inquiry:bulk-005').p.draft.body) && new Set(all6.map((x) => x.subject_key)).size === 130,
    'within three more runs all 130 are there once each, the failed one and the changed one included', all6.length);
  // A restart keeps the place, because it is in the database and not in the process.
  const child = (n2) => { const c = require('child_process').spawnSync(process.execPath, ['-e', `require(${JSON.stringify(require.resolve('../src/lib/office/procurement-preparation'))}).runPreparation().then(async (x) => { console.log('OUT' + JSON.stringify(x)); await require(${JSON.stringify(require.resolve('../src/lib/db'))}).pool.end(); })`], { env: process.env, encoding: 'utf8' }); const m = /OUT(.*)/.exec(c.stdout); if (!m) throw new Error(`run ${n2}: ${c.stderr}`); return JSON.parse(m[1]); };
  const place = async () => (await rows(`SELECT last_subject FROM procurement_preparation_state WHERE kind='supplier_rfq_draft'`))[0].last_subject;
  const p0 = await place(); child(1); const p1 = await place(); child(2); const p2 = await place(); child(3); const p3 = await place();
  check(new Set([p0, p1, p2, p3]).size === 4, 'separate processes each take the next part', [p0, p1, p2, p3]);
  // An item another run writes after this run read its list is not settled by this run.
  let once = true; const race = async (sql, p4) => { const x = await pool(sql, p4); if (once && /FROM inquiries i/.test(sql)) { once = false; await enquiry('zzz-late'); await pool(`INSERT INTO approval_queue (id, agent_name, action_type, action_payload, status, subject_key, created_at) VALUES ('late','procurement-agent','supplier_rfq_draft','{}','pending','inquiry:zzz-late',NOW())`); } return x; };
  await PP.runPreparation({}, { query: race });
  check((await rows(`SELECT status FROM approval_queue WHERE id='late'`))[0].status === 'pending', 'what another run wrote meanwhile is not settled by mistake');
  await autonomy.stop({ scope_type: 'agent', scope_key: 'procurement-agent', reason: 'emergency stop in the check', actor: 'founder' }); const pStop = await place(); const rs = await PP.runPreparation({});
  check(rs.stopped && (await place()) === pStop && rs.settled === 0, 'a stop moves no place and settles nothing', rs);
  await autonomy.resume({ scope_type: 'agent', scope_key: 'procurement-agent', reason: 'end of the emergency stop', actor: 'founder' });

  // 6c. MORE THAN TEN THOUSAND. There is no list to outgrow, and nothing is closed for being far down it.
  await q(`UPDATE inquiries SET status='closed'`); for (let k = 0; k < 4; k += 1) await cron();
  const N = 10120; const key = (k) => `big-${String(k).padStart(5, '0')}`;
  await q(`INSERT INTO inquiries (id, molecule_name, buyer_email, quantity_requested, quantity_unit, status, created_at, updated_at)
    SELECT 'big-' || LPAD(k::text, 5, '0'), 'Checkamine', 'b' || k || '@big.example', 5, 'g', 'new', NOW(), NOW() FROM generate_series(0, ${N - 1}) k`);
  await q(`INSERT INTO approval_queue (id, agent_name, action_type, action_payload, status, subject_key, created_at)
    SELECT 'src-' || id, 'inquiry-agent', 'source_for_inquiry', '{}', 'pending', 'inquiry:' || id, NOW() FROM inquiries WHERE id LIKE 'big-%'`);
  // Every one already has a waiting item, except the last 120. A short or unordered list would close some of these.
  await q(`INSERT INTO approval_queue (id, agent_name, action_type, action_payload, status, subject_key, created_at)
    SELECT 'old-' || id, 'procurement-agent', 'supplier_rfq_draft', '{}', 'pending', 'inquiry:' || id, NOW() - INTERVAL '1 day' FROM inquiries WHERE id LIKE 'big-%' AND id < $1`, [key(10000)]);
  await q(`UPDATE procurement_preparation_state SET last_subject=$1 WHERE kind='supplier_rfq_draft'`, [`inquiry:${key(9999)}`]);
  const bigs = async () => (await rows(`SELECT subject_key FROM approval_queue WHERE status='pending' AND action_type='supplier_rfq_draft' AND subject_key LIKE 'inquiry:big-%'`)).map((x) => x.subject_key);
  const b1 = await cron(); check(b1.prepared === 50 && b1.settled === 0 && b1.visited.supplier_rfq_draft === `50 of ${N}` && !b1.failed.length, 'items beyond ten thousand are prepared, in order, and nothing is closed', b1);
  await cron(); const b3 = await cron(); const have3 = await bigs();
  check(have3.length === N && new Set(have3).size === N && b3.replaced === 30, 'three runs reach the last one and go round to the first', { n: have3.length, b3 });
  let closed = 0; for (let k = 0; k < 11; k += 1) closed += (await cron()).settled;
  check(closed === 0 && (await bigs()).length === N, 'eleven more runs look at every waiting item and close none of them', closed);
  await q(`UPDATE inquiries SET status='closed' WHERE id = ANY($1)`, [[key(3), key(5001), key(10119)]]); closed = 0; for (let k = 0; k < 11; k += 1) closed += (await cron()).settled;
  const rest = new Set(await bigs()); check(closed === 3 && rest.size === N - 3 && !rest.has(`inquiry:${key(10119)}`) && !rest.has(`inquiry:${key(3)}`), 'three closed enquiries far apart are the only three closed', closed);
  // Three runs at the same moment, again and again: every item in turn, none skipped, none twice.
  await q(`UPDATE approval_queue SET status='superseded' WHERE action_type='supplier_rfq_draft' AND status='pending'`); await q(`UPDATE procurement_preparation_state SET last_subject=''`);
  let turns = 0; const yields = []; while ((await bigs()).length < 400 && turns < 12) { turns += 1; const three = await Promise.all([1, 2, 3].map(() => PP.runPreparation({}))); three.forEach((x) => yields.push(...x.yielded)); }
  const got = (await bigs()).sort(); const want = Array.from({ length: N }, (_, k) => k).filter((k) => ![3, 5001, 10119].includes(k)).slice(0, got.length).map((k) => `inquiry:${key(k)}`);
  check(got.length >= 400 && JSON.stringify(got) === JSON.stringify(want) && yields.length > 0, 'simultaneous runs share one place: no gap, no repeat, and the one that loses it stops', { n: got.length, turns, yields: yields.length });
  // The same for requests to suppliers, where whether one is overdue is decided one by one.
  await q(`INSERT INTO communication_events (id, at, direction, kind, counterparty, subject, actor, thread_ref)
    SELECT gen_random_uuid(), NOW() - INTERVAL '9 days', 'out', 'sent_by_person', 'sales@two.example', 'Product ' || k, 'check', 'zz-' || LPAD(k::text, 5, '0') FROM generate_series(0, 10049) k`);
  await q(`INSERT INTO communication_events (id, at, direction, kind, counterparty, subject, actor, thread_ref)
    SELECT gen_random_uuid(), NOW() - INTERVAL '2 days', 'in', 'supplier_message', 'sales@two.example', 'Re', 'check', 'zz-' || LPAD(k::text, 5, '0') FROM generate_series(10000, 10049, 2) k`);
  await q(`UPDATE inquiries SET status='closed'`); await q(`UPDATE procurement_preparation_state SET last_subject='thread:zz-09999' WHERE kind='supplier_reply_overdue'`);
  const zz = async () => (await pending('supplier_reply_overdue')).map((x) => x.subject_key).filter((x) => /^thread:zz-/.test(x)); await cron();
  const o1 = await zz(); check([...Array(50).keys()].every((k) => o1.includes(`thread:zz-${10000 + k}`) === (k % 2 === 1)), 'request 10,001 and later: the unanswered ones are listed, the answered ones are not', o1.length);
  await event('supplier_message', 'in', 'sales@two.example', '1 day', 'Re', 'zz-10001'); await cron(); const o2 = await zz();
  check(!o2.includes('thread:zz-10001') && o2.includes('thread:zz-10003') && o1.filter((x) => !o2.includes(x)).length === 1, 'an answer to one of ten thousand closes that one', o1.filter((x) => !o2.includes(x)));
  // A question that cannot be answered closes nothing.
  const blind = (sql, p5) => (/kind='supplier_message' AND thread_ref/.test(sql) ? Promise.reject(new Error('read failed')) : pool(sql, p5)); const o3 = await PP.runPreparation({}, { query: blind });
  check(o3.failed.some((x) => /settling/.test(x)) && (await zz()).filter((x) => o2.includes(x)).length === o2.length, 'when the check itself fails, the items stay', o3.failed.slice(-1));

  // 7. THE RECORD, AND NOTHING ELSE.
  const log = await rows(`SELECT action_type, COUNT(*)::int n FROM agent_activity_log WHERE agent_name='procurement-agent' GROUP BY 1`);
  const n = Object.fromEntries(log.map((x) => [x.action_type, x.n]));
  check(n.procurement_preparation_refused === 2 && n.procurement_item_prepared >= 6 && n.procurement_item_replaced >= 1 && n.procurement_item_settled >= 3 && n.procurement_preparation_run >= 8, 'every refusal, item, replacement, settlement and run is in the activity log', n);
  check(network.length === 0, 'no network call of any kind was attempted', network);
  check((await rows(`SELECT 1 FROM email_log`)).length === 0 && (await require('../src/lib/office/scope').approvalsForReview(Object.freeze({ companyId: co }), { statuses: ['pending', 'approved'] }, { query: q })).length === 0, 'no email was attempted, and no sendable letter was created');

  await client.end();
  try { await require('../src/lib/db').pool.end(); } catch { /* best effort */ }
  stopCluster();
  console.log(fail ? `\n${fail} FAILED` : '\nPASS');
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); stopCluster(); process.exit(1); });
