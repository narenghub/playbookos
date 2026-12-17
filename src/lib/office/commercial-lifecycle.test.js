// node --test src/lib/office/commercial-lifecycle.test.js
//
// As with campaign.test.js: the JavaScript decisions are exercised through the real functions
// against a fake `query`, and the properties that live in SQL — the unique constraint, the stage/
// table pairing CHECK, the append-only trigger — are asserted as statement text, which proves the
// clause is present and not that Postgres honours it. Labelled rather than overstated.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const L = require('./commercial-lifecycle');

const CO = 'co-fixture-abiozen';
const ctx = Object.freeze({ companyId: CO, objectiveId: null, runId: 'run-fixture' });

/**
 * A fake over office_commercial_links that honours the ONE constraint the tests depend on — the
 * unique (company, table, id) — because that constraint's REFUSAL path is JavaScript and is worth
 * exercising. Unrecognised SQL throws rather than returning no rows.
 */
function world(init = []) {
  const w = { rows: [...init] };
  w.query = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ');
    if (w.throwOn && new RegExp(w.throwOn, 'i').test(s)) throw new Error('fixture: database unavailable');
    if (s.includes('INSERT INTO office_commercial_links')) {
      const [company_id, thread_id, stage, record_table, record_id, note, linked_by] = params;
      if (w.rows.some((r) => r.company_id === company_id && r.record_table === record_table
        && r.record_id === record_id)) {
        throw new Error('duplicate key value violates unique constraint "office_commercial_links_one_thread"');
      }
      const row = { id: w.rows.length + 1, company_id, thread_id, stage, record_table, record_id,
        note, linked_by, at: `2026-12-09T12:00:${String(w.rows.length).padStart(2, '0')}Z` };
      w.rows.push(row);
      return { rows: [{ id: row.id, thread_id, stage, record_table, record_id, at: row.at }] };
    }
    if (s.includes('AND record_table = $2 AND record_id = $3')) {
      return { rows: w.rows.filter((r) => r.company_id === params[0]
        && r.record_table === params[1] && r.record_id === params[2]) };
    }
    if (s.includes('AND thread_id = $2')) {
      return { rows: w.rows.filter((r) => r.company_id === params[0] && r.thread_id === params[1])
        .sort((a, b) => (a.at < b.at ? -1 : 1)) };
    }
    if (s.includes('GROUP BY thread_id')) {
      const mine = w.rows.filter((r) => r.company_id === params[0]);
      const byThread = new Map();
      for (const r of mine) {
        const t = byThread.get(r.thread_id) || { thread_id: r.thread_id, links: 0, stages: new Set(), started_at: r.at, last_link_at: r.at };
        t.links += 1; t.stages.add(r.stage);
        if (r.at < t.started_at) t.started_at = r.at;
        if (r.at > t.last_link_at) t.last_link_at = r.at;
        byThread.set(r.thread_id, t);
      }
      return { rows: [...byThread.values()].map((t) => ({ ...t, stages: [...t.stages] })) };
    }
    throw new Error(`fixture query has no case for: ${s.slice(0, 140)}`);
  };
  return w;
}
const D = (w) => ({ query: w.query });

// ── CORRELATION ACROSS RECORDS THAT ALREADY EXIST ────────────────────────────

test('a thread can be followed from lead to order across eight existing records', async () => {
  const w = world();
  const chain = [
    ['lead', 'leads', 'lead-1'],
    ['prospect', 'prospects', '4242'],
    ['campaign', 'office_campaigns', 'camp-fixture-1'],
    ['customer_response', 'inquiries', 'inq-1'],
    ['rfq', 'rfq_requests', 'rfq-1'],
    ['supplier_sourcing', 'rfq_responses', 'rsp-1'],
    ['quotation', 'inquiry_quotes', 'qt-1'],
    ['order', 'orders', 'ord-1'],
  ];
  for (const [stage, recordTable, recordId] of chain) {
    const r = await L.linkRecord(ctx, { threadId: 'thr-1', stage, recordTable, recordId,
      linkedBy: 'u-fixture' }, D(w));
    assert.equal(r.linked, true, `${stage}: ${r.detail}`);
  }
  const t = await L.followThread(ctx, 'thr-1', D(w));
  assert.deepEqual(t.reached, chain.map((c) => c[0]));
  assert.equal(t.links, 8);
});

test('every one of the twelve stages appears in a followed thread, in order', async () => {
  const w = world();
  await L.beginThread(ctx, { threadId: 'thr-2', stage: 'lead', recordTable: 'leads',
    recordId: 'lead-2', linkedBy: 'u' }, D(w));
  const t = await L.followThread(ctx, 'thr-2', D(w));
  assert.deepEqual(t.stages.map((s) => s.stage), L.STAGES);
});

test('a record names which thread it belongs to', async () => {
  const w = world();
  await L.beginThread(ctx, { threadId: 'thr-3', stage: 'order', recordTable: 'orders',
    recordId: 'ord-9', linkedBy: 'u' }, D(w));
  const found = await L.threadFor(ctx, { recordTable: 'orders', recordId: 'ord-9' }, D(w));
  assert.equal(found.threadId, 'thr-3');
  assert.equal(found.stage, 'order');
  assert.equal(await L.threadFor(ctx, { recordTable: 'orders', recordId: 'ord-absent' }, D(w)), null);
});

test('threads can be listed with their stages', async () => {
  const w = world();
  await L.beginThread(ctx, { threadId: 'thr-a', stage: 'lead', recordTable: 'leads', recordId: 'l1', linkedBy: 'u' }, D(w));
  await L.linkRecord(ctx, { threadId: 'thr-a', stage: 'order', recordTable: 'orders', recordId: 'o1', linkedBy: 'u' }, D(w));
  await L.beginThread(ctx, { threadId: 'thr-b', stage: 'lead', recordTable: 'leads', recordId: 'l2', linkedBy: 'u' }, D(w));
  const rows = await L.listThreads(ctx, {}, D(w));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.find((r) => r.thread_id === 'thr-a').stages.sort(), ['lead', 'order']);
});

// ── A STAGE WITH NO RECORD SAYS SO, AND IS NOT INVENTED ──────────────────────

// 2026-12-13: these four were the UNBACKED set, and this test asserted they were refused. They are
// now backed — three by records built in office/commercial-records.js, and retention by
// reorder_campaigns, which existed all along. The test is inverted rather than deleted: the four
// that were refused are the four most worth proving linkable, and the assertion that used to say
// "this cannot be tracked" now says "this is tracked", on the same four names.
test('the four formerly-unbacked stages are linkable, each to its own record table', async () => {
  const w = world();
  const expected = {
    fulfillment: 'commercial_fulfillments',
    invoice: 'invoices',
    payment: 'payments',
    retention: 'reorder_campaigns',
  };
  for (const [stage, table] of Object.entries(expected)) {
    assert.deepEqual([...L.STAGE_RECORDS[stage]], [table],
      `${stage} should be recorded in ${table}`);
    const r = await L.linkRecord(ctx, { threadId: `thr-4-${stage}`, stage, recordTable: table,
      recordId: `${stage}-1`, linkedBy: 'u' }, D(w));
    assert.equal(r.linked, true, `${stage} is still refused: ${r.reason} ${r.detail || ''}`);
  }
});

test('the refusal machinery is still live — a stage pointed at the WRONG table is refused', async () => {
  // UNBACKED_STAGES is empty, so no stage reaches the `no_record_type_exists` branch any more. The
  // neighbouring refusal is the one that still fires, and it is the one that matters now: a thread
  // correlated to a table that is not the stage's authority reads true and is wrong.
  const w = world();
  const r = await L.linkRecord(ctx, { threadId: 'thr-4-wrong', stage: 'invoice',
    recordTable: 'orders', recordId: 'o-1', linkedBy: 'u' }, D(w));
  assert.equal(r.linked, false);
  assert.equal(r.reason, 'wrong_record_table');
});

test('a followed thread distinguishes "not reached yet" from "we do not track this"', async () => {
  const w = world();
  await L.beginThread(ctx, { threadId: 'thr-5', stage: 'lead', recordTable: 'leads',
    recordId: 'lead-5', linkedBy: 'u' }, D(w));
  const t = await L.followThread(ctx, 'thr-5', D(w));
  // Nothing is untrackable any more, which is the end-to-end claim. The DISTINCTION the test was
  // written for still has to hold, so it is asserted from the other side: invoice is now reported
  // as not-yet-reached — a gap in the DATA — where before it was untrackable, a gap in the
  // INFRASTRUCTURE. Collapsing those two is how "we have end-to-end tracking" gets said about a
  // system that stops at the order, and the machinery that keeps them apart is unchanged.
  assert.deepEqual(t.untrackable, []);
  assert.ok(t.not_yet_reached.includes('invoice'),
    'invoice is backed now, so an unreached invoice is missing DATA and must be reported as such');
  assert.ok(t.not_yet_reached.includes('order'));
  assert.equal(t.stages.filter((x) => x.no_record_type_exists).length, 0);
  for (const s of t.stages) {
    assert.ok(Array.isArray(s.recordedIn) && s.recordedIn.length,
      `${s.stage} is reported with no record table`);
  }
});

test('the unbacked set and the stage map agree — a stage cannot be both', () => {
  const empty = L.STAGES.filter((s) => !L.STAGE_RECORDS[s].length);
  assert.deepEqual(empty.sort(), Object.keys(L.UNBACKED_STAGES).sort(),
    'a stage with no record type and no stated reason is an unexplained hole');
  for (const s of L.STAGES) {
    assert.ok(Object.prototype.hasOwnProperty.call(L.STAGE_RECORDS, s), `${s} has no record mapping`);
    if (L.STAGE_RECORDS[s].length) {
      assert.ok(!L.UNBACKED_STAGES[s], `${s} is both backed and declared unbacked`);
    }
  }
});

test('the record tables named here are the ones that exist in the repository', () => {
  // Guards the claim the module makes in its own header. A table named here that no DDL creates
  // would be a correlation pointing at nothing — which is the exact failure the unbacked-stage
  // refusals exist to prevent, arriving through the back door.
  const root = path.join(__dirname, '..', '..', '..');
  const haystack = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.js$/.test(e.name)) haystack.push(fs.readFileSync(p, 'utf8'));
    }
  };
  for (const d of ['src', 'scripts']) walk(path.join(root, d));
  const all = haystack.join('\n');
  for (const t of L.RECORD_TABLES) {
    assert.match(all, new RegExp(`CREATE TABLE IF NOT EXISTS ${t}\\b`),
      `${t} is named as a stage record but nothing in this repository creates it`);
  }
});

// This test used to assert the OPPOSITE: that no invoices, payments or retention table existed, so
// that the day one appeared the suite would fail and tell the next reader to wire it up. It fired,
// on 2026-12-13, and did exactly that. Inverted here so it keeps earning its place — the four
// stages must now stay backed by DDL that is really in the repository, and the refusal cannot
// quietly come back.
test('the records behind the four formerly-unbacked stages exist in the repository', () => {
  const root = path.join(__dirname, '..', '..', '..');
  const haystack = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.js$/.test(e.name)) haystack.push(fs.readFileSync(p, 'utf8'));
    }
  };
  for (const d of ['src', 'scripts']) walk(path.join(root, d));
  const all = haystack.join('\n');
  for (const t of ['invoices', 'payments', 'commercial_fulfillments', 'reorder_campaigns']) {
    assert.match(all, new RegExp(`CREATE TABLE IF NOT EXISTS ${t}\\b`),
      `${t} backs a lifecycle stage but nothing in this repository creates it`);
  }
  assert.deepEqual(Object.keys(L.UNBACKED_STAGES), [],
    'a stage was declared unbacked again — if that is right, say which record is missing and why');
});

// ── ONE RECORD BELONGS TO ONE THREAD ─────────────────────────────────────────

test('a record already in ANOTHER thread is refused, and the other thread is named', async () => {
  const w = world();
  await L.beginThread(ctx, { threadId: 'thr-6', stage: 'order', recordTable: 'orders',
    recordId: 'ord-contested', linkedBy: 'u' }, D(w));
  const r = await L.linkRecord(ctx, { threadId: 'thr-7', stage: 'order', recordTable: 'orders',
    recordId: 'ord-contested', linkedBy: 'u' }, D(w));
  assert.equal(r.linked, false);
  assert.equal(r.reason, 'record_already_in_another_thread');
  assert.equal(r.existingThreadId, 'thr-6');
});

test('re-linking the SAME record to the SAME thread is idempotent, not an error', async () => {
  const w = world();
  await L.beginThread(ctx, { threadId: 'thr-8', stage: 'order', recordTable: 'orders',
    recordId: 'ord-8', linkedBy: 'u' }, D(w));
  const again = await L.linkRecord(ctx, { threadId: 'thr-8', stage: 'order', recordTable: 'orders',
    recordId: 'ord-8', linkedBy: 'u' }, D(w));
  assert.equal(again.linked, true, 'a retry must not queue a second correlation or read as a failure');
  assert.equal(again.alreadyLinked, true);
  assert.equal(w.rows.length, 1);
});

// ── REFUSALS ─────────────────────────────────────────────────────────────────

test('an unknown stage is refused and the closed set is named', async () => {
  const r = await L.linkRecord(ctx, { threadId: 't', stage: 'negotiation', recordTable: 'orders',
    recordId: 'o', linkedBy: 'u' }, D(world()));
  assert.equal(r.reason, 'unknown_stage');
  assert.match(r.detail, /customer_response/);
});

test('a record filed under the wrong stage is refused, and the right tables are named', async () => {
  const r = await L.linkRecord(ctx, { threadId: 't', stage: 'lead', recordTable: 'orders',
    recordId: 'o', linkedBy: 'u' }, D(world()));
  assert.equal(r.reason, 'wrong_record_table');
  assert.deepEqual(r.allowed, ['leads']);
});

test('a link with no thread, no actor or no record id is refused', async () => {
  const w = world();
  assert.equal((await L.linkRecord(ctx, { stage: 'lead', recordTable: 'leads', recordId: 'l', linkedBy: 'u' }, D(w))).reason, 'no_thread');
  assert.equal((await L.linkRecord(ctx, { threadId: 't', stage: 'lead', recordTable: 'leads', recordId: 'l' }, D(w))).reason, 'no_actor');
  assert.equal((await L.linkRecord(ctx, { threadId: 't', stage: 'lead', recordTable: 'leads', recordId: '', linkedBy: 'u' }, D(w))).reason, 'no_record_id');
});

test('a database failure is a refusal, never a silent success', async () => {
  const w = world(); w.throwOn = 'INSERT INTO office_commercial_links';
  const r = await L.linkRecord(ctx, { threadId: 't', stage: 'lead', recordTable: 'leads',
    recordId: 'l', linkedBy: 'u' }, D(w));
  assert.equal(r.linked, false);
  assert.equal(r.reason, 'link_failed');
});

test('an empty or unknown thread returns null rather than an empty-looking thread', async () => {
  const w = world();
  assert.equal(await L.followThread(ctx, 'thr-nothing', D(w)), null);
  assert.equal(await L.followThread(ctx, null, D(w)), null);
});

// ── COMPANY SCOPING ──────────────────────────────────────────────────────────

test('a thread is invisible to another company', async () => {
  const w = world();
  await L.beginThread(ctx, { threadId: 'thr-9', stage: 'lead', recordTable: 'leads',
    recordId: 'lead-9', linkedBy: 'u' }, D(w));
  const other = Object.freeze({ companyId: 'co-other', objectiveId: null, runId: 'r' });
  assert.equal(await L.followThread(other, 'thr-9', D(w)), null);
  assert.equal(await L.threadFor(other, { recordTable: 'leads', recordId: 'lead-9' }, D(w)), null);
  assert.deepEqual(await L.listThreads(other, {}, D(w)), []);
});

test('the same record id in two companies is two different records', async () => {
  const w = world();
  const other = Object.freeze({ companyId: 'co-other', objectiveId: null, runId: 'r' });
  await L.beginThread(ctx, { threadId: 'thr-x', stage: 'orders' === 'x' ? 'order' : 'order',
    recordTable: 'orders', recordId: 'ord-same', linkedBy: 'u' }, D(w));
  const r = await L.linkRecord(other, { threadId: 'thr-y', stage: 'order', recordTable: 'orders',
    recordId: 'ord-same', linkedBy: 'u' }, D(w));
  assert.equal(r.linked, true, 'the unique constraint is per company, not global');
});

test('every public function takes a resolved context and no company argument', () => {
  for (const name of ['linkRecord', 'beginThread', 'threadFor', 'followThread', 'listThreads']) {
    const src = String(L[name]);
    const params = src.slice(src.indexOf('(') + 1, src.indexOf(')'));
    assert.match(params, /^\s*ctx\b/, `${name} must take a resolved context first`);
    assert.ok(!/\bcompany/i.test(params), `${name} accepts a company argument: '${params.trim()}'`);
  }
  // beginThread delegates, so assertContext runs one level down; everything else asserts directly.
  for (const name of ['linkRecord', 'threadFor', 'followThread', 'listThreads']) {
    assert.match(String(L[name]), /assertContext\(ctx\)/, `${name} does not assert its context`);
  }
});

test('an unfrozen or absent context THROWS', async () => {
  await assert.rejects(() => L.followThread({ companyId: CO }, 't', D(world())), /frozen/);
  await assert.rejects(() => L.linkRecord(null, { threadId: 't' }, D(world())), /company context/);
});

test("at runtime every statement carries THIS context's company", async () => {
  const w = world();
  const seen = [];
  const inner = w.query;
  w.query = async (sql, params = []) => { seen.push({ sql: String(sql).replace(/\s+/g, ' '), params }); return inner(sql, params); };
  const d = { query: w.query };
  await L.beginThread(ctx, { threadId: 't', stage: 'lead', recordTable: 'leads', recordId: 'l', linkedBy: 'u' }, d);
  await L.threadFor(ctx, { recordTable: 'leads', recordId: 'l' }, d);
  await L.followThread(ctx, 't', d);
  await L.listThreads(ctx, {}, d);
  assert.ok(seen.length >= 4);
  for (const c of seen) {
    assert.ok(c.params.includes(CO), `a statement reached the database without the context's company:\n${c.sql.slice(0, 140)}`);
  }
});

test('EVERY statement names company_id, and every read predicates on it', () => {
  const src = fs.readFileSync(path.join(__dirname, 'commercial-lifecycle.js'), 'utf8');
  const body = src.slice(src.indexOf('async function migrateCommercialLifecycle'));
  const statements = body.match(/`[^`]*\b(SELECT|INSERT\s+INTO|UPDATE|WITH)\b[^`]*`/g) || [];
  assert.ok(statements.length >= 4, `expected the module's statements, got ${statements.length}`);
  for (const s of statements) {
    assert.match(s, /company_id/);
    if (!/^\s*`\s*INSERT\s+INTO/i.test(s)) assert.match(s, /company_id = \$1/, s.slice(0, 140));
  }
});

test('the listing limit is clamped and never interpolated from raw input', () => {
  const src = String(L.listThreads);
  assert.match(src, /Math\.max\(1, Math\.min\(500, Number\(limit\)/,
    'an unclamped LIMIT interpolated into SQL is the one place this module builds a string');
});

// ── SINGLE ACCESSOR, AND NO SECOND COMMERCE PLATFORM ─────────────────────────

test('this module is the single accessor of office_commercial_links', () => {
  const root = path.join(__dirname, '..', '..', '..');
  const mine = new Set([
    path.join('src', 'lib', 'office', 'commercial-lifecycle.js'),
    path.join('src', 'lib', 'office', 'commercial-lifecycle.test.js'),
  ]);
  const offenders = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!/\.(js|html)$/.test(e.name)) continue;
      const rel = path.relative(root, p);
      if (mine.has(rel)) continue;
      if (new RegExp('\\b(FROM|JOIN|INTO|UPDATE|TABLE)\\s+office_commercial_links\\b', 'i')
        .test(fs.readFileSync(p, 'utf8'))) offenders.push(rel);
    }
  };
  for (const d of ['src', 'scripts', 'public']) walk(path.join(root, d));
  assert.deepEqual(offenders, []);
});

test('the module reads NO business table and reaches no kernel table', () => {
  const src = fs.readFileSync(path.join(__dirname, 'commercial-lifecycle.js'), 'utf8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n').map((l) => l.replace(/(^|[^:])\/\/.*$/, '$1')).join('\n');
  // The correlation names these tables as DATA — in STAGE_RECORDS — and must never query them.
  // Becoming a second reader of eight tables owned by other code is the rebuild the founder ruled
  // out, and it would start with one convenient join.
  for (const t of [...L.RECORD_TABLES, 'objectives', 'office_approvals', 'office_cost_ledger',
    'office_exceptions', 'office_outcomes']) {
    assert.ok(!new RegExp(`\\b(FROM|JOIN|INTO|UPDATE|TABLE)\\s+${t}\\b`, 'i').test(code),
      `this module queries ${t}; it correlates records, it does not read them`);
  }
  for (const mod of ['mailer', 'resend', 'nodemailer', 'googleapis', 'whatsapp', 'email-gate']) {
    assert.ok(!new RegExp(`require\\(['"\`][^'"\`]*${mod}`).test(code), `requires ${mod}`);
  }
});

// ── THE PROPERTIES THAT LIVE IN SQL ──────────────────────────────────────────

test('the DDL carries the one-record-one-thread constraint, scoped per company', () => {
  const ddl = L.DDL.join('\n');
  assert.match(ddl, /CONSTRAINT office_commercial_links_one_thread UNIQUE \(company_id, record_table, record_id\)/,
    'without company_id in the key, one company claiming a record id would block another');
});

test('the stage-to-table pairing is enforced in the DATABASE, not only in JavaScript', () => {
  const ddl = L.DDL.join('\n');
  assert.match(ddl, /CONSTRAINT office_commercial_links_pairing_check CHECK/);
  for (const [stage, tables] of Object.entries(L.STAGE_RECORDS)) {
    if (!tables.length) {
      assert.ok(!new RegExp(`stage = '${stage}'`).test(ddl),
        `${stage} has no record type and must not appear as a permitted pairing`);
      continue;
    }
    assert.ok(ddl.includes(`(stage = '${stage}' AND record_table IN (${tables.map((t) => `'${t}'`).join(',')}))`),
      `the pairing for ${stage} is missing from the CHECK, so a psql session could file the wrong record under it`);
  }
});

test('the stage and table CHECKs list exactly the closed sets', () => {
  const ddl = L.DDL.join('\n');
  assert.ok(ddl.includes(`stage IN (${L.STAGES.map((s) => `'${s}'`).join(',')})`));
  assert.ok(ddl.includes(`record_table IN (${L.RECORD_TABLES.map((t) => `'${t}'`).join(',')})`));
});

test('the correlation table is append-only in the database', () => {
  const ddl = L.DDL.join('\n');
  assert.match(ddl, /CREATE TRIGGER trg_office_commercial_links_append\s+BEFORE UPDATE OR DELETE/,
    'a correlation that can be rewritten is not evidence of what happened');
});
