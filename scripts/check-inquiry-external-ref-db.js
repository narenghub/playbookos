#!/usr/bin/env node
// ── A STOREFRONT ENQUIRY ARRIVES EXACTLY ONCE ────────────────────────────────
//
//   node scripts/check-inquiry-external-ref-db.js;  echo $?
//
// Founder directive 2026-12-14 §2. The storefront's outbox retries every forward until it sees a
// 2xx, and each forward carries external_ref ("abiozen:rfq:<id>"). This drives the REAL route
// (/api/inquiry/receive, real express app, real migration chain, real Postgres) through:
//
//   1  the migration: additive column + PARTIAL unique index; re-run is a no-op; old rows untouched
//   2  a first delivery                          -> 202 accepted, one inquiry, one inbound message
//   3  the response is lost; the outbox retries  -> 202 duplicate, SAME id, nothing new anywhere
//   4  ten concurrent deliveries of one ref      -> exactly one accepted, one inquiry
//   5  the same ref with a different enquiry     -> 409, nothing recorded
//   6  autonomy stopped, then resumed            -> 503 (nothing recorded), retry 202, retry dup
//   7  wrong secret                              -> 401, nothing recorded (auth unchanged)
//   8  no ref (inbound email, old storefront)    -> behaviour unchanged: two posts, two inquiries
//   9  malformed ref                             -> 400
//
// "Nothing new anywhere" is counted on the tables a delivery's side effects write: inquiries,
// inquiry_messages, office_approvals, agent_activity_log. A repeat must move none of them.
//
// Exit 0 = every assertion passed. Exit 3 = could not execute (no Postgres binaries), NOT a pass.

'use strict';

const { pgBinCandidates, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');
const { execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');

const PGPORT = 55463;
const APPPORT = 55464;
const SECRET = `check-only-${Math.random().toString(36).slice(2)}`;
let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { console.log(`  FAIL  ${m}`); fail += 1; };

let temp = null;
function startCluster() {
  const dir = pgBinCandidates()[0];
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/inq-ref-');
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

function post(body, { secret = SECRET } = {}) {
  const data = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: APPPORT, path: '/api/inquiry/receive', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data),
        'x-playbookos-secret': secret } }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => { let j = null; try { j = JSON.parse(raw); } catch { /* not json */ } resolve({ status: res.statusCode, body: j }); });
    });
    req.on('error', reject);
    req.end(data);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const base = startCluster();
  if (!base) {
    console.log('  --    no Postgres binaries here; this check did NOT execute');
    process.exit(EXIT_NOT_EXECUTED);
  }
  const url = `postgresql://postgres@localhost/postgres?host=${base}&port=${PGPORT}&sslmode=disable`;
  process.env.DATABASE_URL = url;
  process.env.MIGRATION_DATABASE_URL = url;
  process.env.ADMIN_EMAIL = 'inq-ref-check@example.invalid';
  process.env.ADMIN_PASSWORD = `REPLACE_ME-disposable-${Math.random().toString(36).slice(2)}`;
  process.env.JWT_SECRET = `REPLACE_ME-${Math.random().toString(36).slice(2)}`;
  process.env.PLAYBOOKOS_WEBHOOK_SECRET = SECRET;
  process.env.NODE_ENV = 'test';
  // No model and no transport in this check: the follow-up may run, and must reach nobody.
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.RESEND_API_KEY;

  const { Client } = require('pg');
  const client = new Client({ connectionString: url });
  await client.connect();
  const q = (sql, params) => client.query(sql, params);
  let server = null;

  try {
    // ── 1. THE MIGRATION ────────────────────────────────────────────────────
    const mig = await require('../src/lib/migrate-all').runAll(q, { seeds: false, log: () => {} });
    if (mig && mig.ok) ok('the migration chain (with the new step) applies to an empty database');
    else { bad(`migration chain failed: ${JSON.stringify((mig && mig.failed) || mig)}`); return; }

    const col = await q(`SELECT is_nullable FROM information_schema.columns
      WHERE table_name='inquiries' AND column_name='external_ref'`);
    if (col.rows[0] && col.rows[0].is_nullable === 'YES') ok('inquiries.external_ref exists and is NULLABLE (additive)');
    else bad(`inquiries.external_ref: ${JSON.stringify(col.rows)}`);
    const idx = await q(`SELECT indexdef FROM pg_indexes WHERE indexname='uq_inquiries_source_external_ref'`);
    if (idx.rows[0] && /UNIQUE/i.test(idx.rows[0].indexdef) && /\(source, external_ref\)/.test(idx.rows[0].indexdef)
        && /external_ref IS NOT NULL/i.test(idx.rows[0].indexdef)) {
      ok('UNIQUE (source, external_ref) WHERE external_ref IS NOT NULL — source-scoped and partial');
    } else bad(`index: ${JSON.stringify(idx.rows)}`);

    // Existing enquiries: rows written the old way (no ref, identical content) stay legal, and a
    // second migration run over them changes nothing.
    for (const id of ['legacy-1', 'legacy-2']) {
      await q(`INSERT INTO inquiries (id, molecule_name, buyer_email, source, status, created_at, updated_at)
               VALUES ($1, 'Metformin', 'old@example.invalid', 'abiozen_form', 'new', NOW(), NOW())`, [id]);
    }
    const mig2 = await require('../src/lib/migrate-all').runAll(q, { seeds: false, log: () => {} });
    const legacy = await q(`SELECT id, external_ref FROM inquiries WHERE id LIKE 'legacy-%' ORDER BY id`);
    if (mig2.ok && legacy.rows.length === 2 && legacy.rows.every((r) => r.external_ref === null)) {
      ok('re-running the migration over existing (ref-less, identical) enquiries is a no-op');
    } else bad(`re-run: ok=${mig2.ok} rows=${JSON.stringify(legacy.rows)}`);

    const ready = await require('../src/lib/schema-ready').check(q);
    if (ready.ready) ok('boot readiness passes with the new column');
    else bad(`schema not ready: ${JSON.stringify(ready).slice(0, 300)}`);

    // ── THE REAL ROUTE ──────────────────────────────────────────────────────
    const express = require('express');
    const app = express();
    app.use(express.json({ limit: '1mb' }));
    // Mounted as server.js mounts it: routes.js applies authMiddleware per route, and this route
    // authenticates by its own shared secret.
    app.use('/api', require('../src/api/routes'));
    server = await new Promise((resolve) => { const s = app.listen(APPPORT, '127.0.0.1', () => resolve(s)); });

    const counts = async () => (await q(`SELECT
        (SELECT COUNT(*)::int FROM inquiries) AS inquiries,
        (SELECT COUNT(*)::int FROM inquiry_messages) AS messages,
        (SELECT COUNT(*)::int FROM office_approvals) AS approvals,
        (SELECT COUNT(*)::int FROM agent_activity_log) AS activity`)).rows[0];
    // Let any background follow-up from the previous step finish before counting.
    const settle = async () => { await sleep(400); return counts(); };

    const enquiry = (ref, over = {}) => ({
      external_ref: ref, source: 'abiozen_form',
      molecule_name: 'Cinitapride Hydrogen Tartrate', cas_number: '96623-56-2',
      buyer_name: 'Check Buyer', buyer_email: 'rfq-check@example.invalid', buyer_company: 'Example Labs',
      country: 'US', quantity: 25, quantity_unit: 'g', intended_use: 'research',
      message: 'Synthetic check enquiry — not a customer.', ...over,
    });

    // ── 2. FIRST DELIVERY ───────────────────────────────────────────────────
    const c0 = await settle();
    const r1 = await post(enquiry('abiozen:rfq:9001'));
    const c1 = await settle();
    if (r1.status === 202 && r1.body && r1.body.status === 'accepted' && r1.body.inquiry_id) {
      ok(`first delivery: 202 accepted, inquiry ${r1.body.inquiry_id}`);
    } else bad(`first delivery: ${JSON.stringify(r1)}`);
    if (c1.inquiries === c0.inquiries + 1) ok('exactly one inquiry recorded');
    else bad(`inquiries ${c0.inquiries} -> ${c1.inquiries}`);
    const stored = (await q(`SELECT external_ref, source FROM inquiries WHERE id=$1`, [r1.body && r1.body.inquiry_id])).rows[0];
    if (stored && stored.external_ref === 'abiozen:rfq:9001') ok('the inquiry carries the storefront reference');
    else bad(`stored: ${JSON.stringify(stored)}`);

    // ── 3. LOST RESPONSE -> OUTBOX RETRY ────────────────────────────────────
    const r2 = await post(enquiry('abiozen:rfq:9001'));
    const r3 = await post(enquiry('abiozen:rfq:9001'));
    const c3 = await settle();
    if (r2.status === 202 && r2.body.status === 'duplicate' && r2.body.inquiry_id === r1.body.inquiry_id
        && r3.status === 202 && r3.body.status === 'duplicate') {
      ok('retries after a lost response: 202 duplicate, the SAME inquiry id (the outbox stops retrying)');
    } else bad(`retries: ${JSON.stringify([r2, r3])}`);
    if (JSON.stringify(c3) === JSON.stringify(c1)) {
      ok(`a repeat creates nothing: inquiries, messages, approvals, activity unchanged ${JSON.stringify(c3)}`);
    } else bad(`repeat moved something: ${JSON.stringify(c1)} -> ${JSON.stringify(c3)}`);

    // ── 4. CONCURRENT DELIVERIES ────────────────────────────────────────────
    const cBefore = await settle();
    const burst = await Promise.all(Array.from({ length: 10 }, () => post(enquiry('abiozen:rfq:9002'))));
    const cAfter = await settle();
    const accepted = burst.filter((r) => r.status === 202 && r.body.status === 'accepted');
    const dups = burst.filter((r) => r.status === 202 && r.body.status === 'duplicate');
    const ids = new Set(burst.map((r) => r.body && r.body.inquiry_id));
    if (accepted.length === 1 && dups.length === 9 && ids.size === 1) {
      ok('10 concurrent deliveries: exactly 1 accepted, 9 duplicate, one inquiry id');
    } else bad(`burst: ${JSON.stringify(burst.map((r) => [r.status, r.body && r.body.status]))}`);
    if (cAfter.inquiries === cBefore.inquiries + 1) ok('exactly one inquiry from the burst');
    else bad(`burst inquiries ${cBefore.inquiries} -> ${cAfter.inquiries}`);
    const inbound = (await q(`SELECT COUNT(*)::int n FROM inquiry_messages WHERE inquiry_id=$1 AND direction='inbound'`,
      [[...ids][0]])).rows[0].n;
    if (inbound === 1) ok('one inbound message for it, not ten');
    else bad(`inbound messages for the burst inquiry: ${inbound}`);

    // ── 5. CONFLICT ─────────────────────────────────────────────────────────
    const c5a = await settle();
    const r5 = await post(enquiry('abiozen:rfq:9001', { molecule_name: 'Semaglutide', quantity: 500 }));
    const c5b = await settle();
    if (r5.status === 409 && r5.body.inquiry_id === r1.body.inquiry_id
        && r5.body.fields.includes('molecule_name') && r5.body.fields.includes('quantity')) {
      ok(`same ref, different enquiry: 409, conflicting fields named (${r5.body.fields.join(', ')})`);
    } else bad(`conflict: ${JSON.stringify(r5)}`);
    if (JSON.stringify(c5a) === JSON.stringify(c5b)) ok('the conflicting delivery recorded nothing');
    else bad(`conflict moved: ${JSON.stringify(c5a)} -> ${JSON.stringify(c5b)}`);
    const original = (await q(`SELECT molecule_name FROM inquiries WHERE id=$1`, [r1.body.inquiry_id])).rows[0];
    if (original.molecule_name === 'Cinitapride Hydrogen Tartrate') ok('the original inquiry is unchanged');
    else bad(`original overwritten: ${JSON.stringify(original)}`);

    // ── 6. AUTONOMY STOP, THEN RESUME: THE OUTBOX'S 503 PATH ────────────────
    const autonomy = require('../src/lib/autonomy');
    const st = await autonomy.stop({ scope_type: 'company', scope_key: 'abiozen', reason: 'external_ref acceptance check (synthetic)', actor: 'check' });
    if (!st.ok) bad(`could not apply the stop: ${JSON.stringify(st)}`);
    if (autonomy.resetForTests) autonomy.resetForTests();
    const c6a = await settle();
    const r6 = await post(enquiry('abiozen:rfq:9003'));
    const c6b = await settle();
    if (r6.status === 503 && JSON.stringify(c6a) === JSON.stringify(c6b)) {
      ok('autonomy stopped: 503 and nothing recorded (the storefront will retry)');
    } else bad(`stopped: ${JSON.stringify(r6)} ${JSON.stringify(c6a)} -> ${JSON.stringify(c6b)}`);
    await autonomy.resume({ scope_type: 'company', scope_key: 'abiozen', reason: 'external_ref acceptance check (synthetic)', actor: 'check' });
    if (autonomy.resetForTests) autonomy.resetForTests();
    const r6b = await post(enquiry('abiozen:rfq:9003'));
    const r6c = await post(enquiry('abiozen:rfq:9003'));
    if (r6b.status === 202 && r6b.body.status === 'accepted' && r6c.status === 202 && r6c.body.status === 'duplicate') {
      ok('after resume: the retry is accepted once, the next retry is a duplicate');
    } else bad(`after resume: ${JSON.stringify([r6b, r6c])}`);

    // ── 7. AUTHENTICATION UNCHANGED ─────────────────────────────────────────
    const c7a = await settle();
    const r7 = await post(enquiry('abiozen:rfq:9004'), { secret: 'wrong' });
    const c7b = await settle();
    if (r7.status === 401 && JSON.stringify(c7a) === JSON.stringify(c7b)) ok('wrong secret: 401, nothing recorded');
    else bad(`auth: ${JSON.stringify(r7)}`);

    // ── 8. NO REF: UNCHANGED BEHAVIOUR ──────────────────────────────────────
    const c8a = await settle();
    const n1 = await post(enquiry(undefined));
    const n2 = await post(enquiry(undefined));
    const c8b = await settle();
    if (n1.status === 202 && n2.status === 202 && n1.body.status === 'accepted' && n2.body.status === 'accepted'
        && c8b.inquiries === c8a.inquiries + 2) {
      ok('deliveries without a ref behave as before (two posts, two inquiries)');
    } else bad(`no-ref: ${JSON.stringify([n1, n2])} ${c8a.inquiries} -> ${c8b.inquiries}`);

    // ── 9. MALFORMED REF ────────────────────────────────────────────────────
    const r9 = await post(enquiry('abiozen:rfq:1; DROP TABLE inquiries'));
    if (r9.status === 400) ok('a malformed ref is refused with 400');
    else bad(`malformed: ${JSON.stringify(r9)}`);

    // ── 10. CONTACT-FORM / CRO ENQUIRIES NAME NO MOLECULE (2026-12-16) ───────
    const c10a = await settle();
    const r10 = await post(enquiry('abiozen:webinquiry:cro-check-1', { molecule_name: undefined,
      cas_number: undefined, message: 'CRO study request: stability study for a small molecule' }));
    const c10b = await settle();
    const row10 = (await q(`SELECT molecule_name FROM inquiries WHERE external_ref='abiozen:webinquiry:cro-check-1'`)).rows;
    if (r10.status === 202 && r10.body.status === 'accepted' && c10b.inquiries === c10a.inquiries + 1
        && row10.length === 1 && row10[0].molecule_name === null) {
      ok('an enquiry with a message and no molecule (contact form, CRO) is recorded, molecule NULL');
    } else bad(`no-molecule: ${JSON.stringify(r10)} rows=${JSON.stringify(row10)}`);
    const r10b = await post(enquiry('abiozen:webinquiry:cro-check-1', { molecule_name: undefined,
      cas_number: undefined, message: 'CRO study request: stability study for a small molecule' }));
    if (r10b.status === 202 && r10b.body.status === 'duplicate') ok('its retry is a duplicate, not a second enquiry');
    else bad(`no-molecule retry: ${JSON.stringify(r10b)}`);
    const r11 = await post(enquiry('abiozen:webinquiry:empty-1', { molecule_name: undefined, message: '  ' }));
    if (r11.status === 400) ok('an enquiry with neither a molecule nor a message is still refused');
    else bad(`empty enquiry: ${JSON.stringify(r11)}`);
  } catch (e) {
    bad(`check aborted: ${e.stack || e.message}`);
  } finally {
    if (server) await new Promise((r) => server.close(r));
    await client.end().catch(() => {});
    try { await require('../src/lib/db').pool.end(); } catch { /* may not exist */ }
    stopCluster();
  }
  console.log(fail ? `\nFAIL  ${fail} assertion(s) failed` : '\nOK    every assertion passed');
  process.exit(fail ? 1 : 0);
}

main();
