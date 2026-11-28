#!/usr/bin/env node
// ── ORGANIZATIONAL MEMORY IS ISOLATED PER COMPANY, AGAINST A REAL POSTGRES ──
//
//   node scripts/check-dev-memory-isolation-db.js; echo "EXIT=$?"
//
// Owner directive 2026-11-28 §2: *"GO for a narrowly scoped development-only agent_memory
// migration"*, with *"Tests for cross-company memory isolation"* and *"Idempotent migration and
// rollback assessment"* among the requirements.
//
// ── WHY A REAL DATABASE ─────────────────────────────────────────────────────
//
// The isolation this asserts is enforced in TWO places and only one of them is JavaScript:
//
//   • every reader in `office/memory.js` filters `WHERE company_id = $1`, with the company taken
//     from a resolved context and never from an argument; and
//   • `agent_memory_supersedes_same_company` is a COMPOSITE foreign key — `(supersedes,
//     company_id) REFERENCES agent_memory (id, company_id)` — so Postgres refuses a correction
//     chain that crosses companies whatever the caller intended.
//
// The module's own header makes the point that this check is built on: *"the accessor would be the
// only thing standing between a correction in one company and a row in another — and 'the accessor
// checks it' is the shape of defect this project keeps finding."* A fake database cannot refuse a
// composite foreign key, so a fake would be testing the comment rather than the constraint. The
// cross-company sections below therefore go in as RAW INSERTs as well as through the accessor.
//
// ── IT ALSO CHECKS THAT THE MIGRATION IS A MIGRATION ───────────────────────
//
// Applied twice, asserting the second run changes nothing, because `m7-dev-migrate.js` is run
// repeatedly against the development database by design. And the rollback is assessed rather than
// asserted: see §6.

'use strict';

const { EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => { fail += 1; console.log(`  FAIL  ${m}`); if (d) console.log(`          ${d}`); };
const note = (m) => console.log(`  --    ${m}`);
const head = (m) => console.log(`\n  ── ${m} ──\n`);

const { startTemp: __startTemp, stopTemp } = require('./lib/pg-legacy-harness');
const url = __startTemp('dev-memory');
if (!url) {
  console.log('  skip  no Postgres available');
  console.log('SKIP  memory isolation was NOT exercised — this check proved nothing.');
  process.exit(EXIT_NOT_EXECUTED);
}

async function refuses(label, fn, mustMatch) {
  try {
    await fn();
    bad(label, 'it returned instead of refusing');
  } catch (e) {
    const msg = String(e && e.message);
    if (mustMatch && !mustMatch.test(msg)) bad(label, `refused for the wrong reason: ${msg.slice(0, 160)}`);
    else ok(label);
  }
}

(async () => {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: url, ssl: false, max: 8 });
  const query = (sql, params) => pool.query(sql, params);
  const deps = { query };

  const MEM = require('../src/lib/office/memory');
  const CTX = require('../src/lib/office/context');

  console.log('\n══ ORGANIZATIONAL MEMORY — COMPANY ISOLATION, REAL POSTGRES ══');
  note('disposable cluster; production is never contacted');

  // ── 0. THE DEVELOPMENT MIGRATION PATH, INCLUDING MEMORY ─────────────────
  head('0. the development migration creates agent_memory, and is idempotent');

  const STEPS = [
    () => require('../src/lib/autonomy').migrateAutonomy(query),
    () => require('../src/lib/runs').migrateRuns(query),
    () => require('../src/lib/office/schema').migrateOffice(query),
    () => MEM.migrateMemory(query),
  ];
  for (const s of STEPS) await s();
  const present = (await query(
    `SELECT to_regclass('agent_memory') IS NOT NULL AS t`)).rows[0].t;
  if (present) ok('agent_memory exists after the development migration');
  else bad('agent_memory was not created');

  // Idempotent: run every step again and assert the table's shape is unchanged.
  const shapeBefore = (await query(
    `SELECT column_name, data_type FROM information_schema.columns
      WHERE table_name = 'agent_memory' ORDER BY column_name`)).rows;
  for (const s of STEPS) await s();
  const shapeAfter = (await query(
    `SELECT column_name, data_type FROM information_schema.columns
      WHERE table_name = 'agent_memory' ORDER BY column_name`)).rows;
  if (JSON.stringify(shapeBefore) === JSON.stringify(shapeAfter)) {
    ok(`re-running the migration changes nothing (${shapeAfter.length} columns, stable)`);
  } else {
    bad('the second migration run changed the table shape');
  }

  // The constraints the isolation rests on must exist BY NAME. A column list is not the property.
  const cons = (await query(
    `SELECT conname FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid
      WHERE c.relname = 'agent_memory' ORDER BY conname`)).rows.map((r) => r.conname);
  for (const name of ['agent_memory_id_company', 'agent_memory_supersedes_same_company',
    'agent_memory_not_self', 'agent_memory_supersession_recorded']) {
    if (cons.includes(name)) ok(`${name} is present`);
    else bad(`${name} is MISSING`, `constraints found: ${cons.join(', ')}`);
  }

  // ── 1. TWO SYNTHETIC COMPANIES ──────────────────────────────────────────
  head('1. two synthetic companies, and a context for each');

  const A = 'co_mem_a';
  const B = 'co_mem_b';
  for (const [id, slug] of [[A, 'mem-a'], [B, 'mem-b']]) {
    await query(
      `INSERT INTO companies (id, slug, display_name, status, is_synthetic)
       VALUES ($1, $2, $3, 'active', TRUE) ON CONFLICT (id) DO UPDATE SET is_synthetic = TRUE`,
      [id, slug, `Synthetic ${slug}`]);
  }
  const synth = (await query(
    `SELECT COUNT(*)::int n FROM companies WHERE id = ANY($1) AND is_synthetic`, [[A, B]])).rows[0].n;
  if (synth === 2) ok('both fixture companies exist and are marked synthetic');
  else bad(`${synth} of 2 fixture companies are synthetic`);

  // A context per company, built the way the product builds one: from a run row.
  //
  // Each company needs an OBJECTIVE first. `agent_runs` carries
  // `fk_agent_runs_objective_company`, a composite foreign key on `(objective_id, company_id)`, and
  // a composite key with one side NULL matches nothing under MATCH FULL — so a run with a company
  // and no objective is refused outright. That is the kernel refusing a run whose company nothing
  // vouches for, and it is worth stating rather than working around.
  const SCOPE = require('../src/lib/office/scope');
  const ledger = require('../src/lib/run-ledger').ledger({ query });
  const objectiveFor = async (companyId) => {
    const id = `obj-${companyId}`;
    await SCOPE.createObjective({
      id, companyId, objective: `Synthetic memory-isolation objective for ${companyId}`,
      priority: 'P2', budgetUsd: 5, autonomyTier: 'supervised',
      approvalPolicy: 'all_consequential', createdBy: 'check',
    }, deps).catch((e) => { if (!/duplicate key/.test(String(e.message))) throw e; });
    return id;
  };
  const ctxFor = async (companyId) => {
    const objectiveId = await objectiveFor(companyId);
    const run = await ledger.createRun({
      trigger: 'check', triggerDetail: 'memory isolation', workflow: 'mem-setup', agent: 'mem',
      product: 'playbookos', companyId, objectiveId,
      intentKey: `mem-${companyId}-${require('node:crypto').randomUUID().slice(0, 8)}`,
    });
    return CTX.resolveCompanyContext({ runId: run.runId }, deps);
  };
  const ctxA = await ctxFor(A);
  const ctxB = await ctxFor(B);
  if (ctxA.companyId === A && ctxB.companyId === B) ok('a resolved context per company');
  else bad('contexts did not resolve to their companies');

  // ── 2. EACH COMPANY REMEMBERS ITS OWN ───────────────────────────────────
  head('2. remember, through the accessor');

  const mA = await MEM.remember(ctxA, {
    kind: 'decision', subject: 'supplier-selection',
    body: 'Company A chose the Baltic route for lamotrigine because the lead time was shorter.',
    author: 'agent:memory-isolation-check', confidence: 'stated',
  }, deps);
  const mB = await MEM.remember(ctxB, {
    kind: 'decision', subject: 'supplier-selection',
    body: 'Company B chose the Adriatic route for lamotrigine because the price was lower.',
    author: 'agent:memory-isolation-check', confidence: 'stated',
  }, deps);
  if (mA && mA.id && mB && mB.id && mA.id !== mB.id) ok('both companies recorded a memory');
  else bad('remember did not return two distinct rows', JSON.stringify({ mA, mB }));

  // Note the SAME subject in both companies. That is deliberate: `recallSubject` keys on subject,
  // so an identical subject across companies is exactly the case where a missing company filter
  // would be invisible in a test that used different subjects.
  note('both used the subject "supplier-selection" on purpose — a shared key is where a missing '
    + 'company filter would hide');

  // ── 3. NEITHER COMPANY CAN SEE THE OTHER ────────────────────────────────
  head('3. every reader is company-scoped');

  const checks = [
    ['recall', async (ctx) => (await MEM.recall(ctx, { query: 'lamotrigine' }, deps))],
    ['recallSubject', async (ctx) => (await MEM.recallSubject(ctx, { subject: 'supplier-selection' }, deps))],
    ['timeline', async (ctx) => (await MEM.timeline(ctx, {}, deps))],
  ];
  for (const [name, fn] of checks) {
    const rowsA = await fn(ctxA);
    const rowsB = await fn(ctxB);
    // Positive control FIRST: if A sees nothing at all, "A cannot see B" is vacuous.
    if (!rowsA.length) { bad(`${name} returned nothing for company A`, 'the isolation assertions below would be vacuous'); continue; }
    if (!rowsB.length) { bad(`${name} returned nothing for company B`); continue; }
    ok(`${name} returns company A's own memory (${rowsA.length} row(s))`);
    const leakedToA = rowsA.filter((r) => r.id === mB.id || /Adriatic/.test(r.body || ''));
    const leakedToB = rowsB.filter((r) => r.id === mA.id || /Baltic/.test(r.body || ''));
    if (leakedToA.length) bad(`${name} leaked company B's memory into company A`, JSON.stringify(leakedToA[0]));
    else if (leakedToB.length) bad(`${name} leaked company A's memory into company B`, JSON.stringify(leakedToB[0]));
    else ok(`${name} returns nothing belonging to the other company`);
  }

  const gotA = await MEM.getMemory(ctxA, { id: mB.id }, deps).catch(() => null);
  if (!gotA) ok('getMemory refuses another company\'s row by id');
  else bad('getMemory returned another company\'s row', JSON.stringify(gotA));

  // ── 4. THE DATABASE REFUSES A CROSS-COMPANY CORRECTION ──────────────────
  head('4. a supersede chain cannot cross companies — enforced by Postgres');

  // Raw INSERT on purpose: the claim is that the DATABASE refuses it, however the write arrives,
  // including from a caller nobody has written yet.
  await refuses('a raw INSERT cannot supersede another company\'s memory',
    () => query(
      `INSERT INTO agent_memory (id, company_id, kind, subject, body, author, supersedes)
       VALUES ('mem_cross', $1, 'decision', 'supplier-selection', 'crossing companies', 'raw', $2)`,
      [A, mB.id]),
    /agent_memory_supersedes_same_company|violates foreign key/);

  // Positive control for the same constraint: a SAME-company supersede must be accepted, or the
  // refusal above could be a constraint that refuses every supersede.
  try {
    await query(
      `INSERT INTO agent_memory (id, company_id, kind, subject, body, author, supersedes)
       VALUES ('mem_same_company', $1, 'decision', 'supplier-selection', 'corrected', 'raw', $2)`,
      [A, mA.id]);
    ok('control: a same-company supersede IS accepted');
    await query(`DELETE FROM agent_memory WHERE id = 'mem_same_company'`);
  } catch (e) {
    bad('a legitimate same-company supersede was refused', String(e.message).slice(0, 160));
  }

  await refuses('a memory cannot name a company that does not exist',
    () => query(
      `INSERT INTO agent_memory (id, company_id, kind, subject, body, author)
       VALUES ('mem_nocompany', 'co_does_not_exist', 'fact', 's', 'b', 'raw')`),
    /violates foreign key|agent_memory_company_id_fkey/);

  await refuses('a memory cannot be its own predecessor',
    () => query(
      `INSERT INTO agent_memory (id, company_id, kind, subject, body, author, supersedes)
       VALUES ('mem_self', $1, 'fact', 's', 'b', 'raw', 'mem_self')`, [A]),
    /agent_memory_not_self/);

  await refuses('a half-recorded supersession is refused',
    () => query(
      `INSERT INTO agent_memory (id, company_id, kind, subject, body, author, superseded_at)
       VALUES ('mem_half', $1, 'fact', 's', 'b', 'raw', NOW())`, [A]),
    /agent_memory_supersession_recorded/);

  // ── 5. THE ACCESSOR CANNOT BE TOLD A COMPANY ────────────────────────────
  head('5. the company comes from the context, and cannot be passed');

  // Shape, not behaviour: `remember(ctx, input)` reads the company from `ctx` via companyOf(). If a
  // `companyId` in the INPUT could override it, isolation would be one typo from gone.
  const sneaked = await MEM.remember(ctxA, {
    kind: 'fact', subject: 'sneak', body: 'input carried a companyId', author: 'agent:memory-isolation-check',
    companyId: B, company_id: B,
  }, deps);
  const where = (await query(`SELECT company_id FROM agent_memory WHERE id = $1`, [sneaked.id]))
    .rows[0];
  if (where && where.company_id === A) {
    ok('a companyId in the input is ignored — the context decides');
  } else {
    bad('an input field overrode the context\'s company', JSON.stringify(where));
  }

  // ── 6. ROLLBACK ASSESSMENT ──────────────────────────────────────────────
  head('6. rollback');

  // `office/memory.js` exports no ROLLBACK array, unlike task-schema and audit. So the rollback is
  // `DROP TABLE agent_memory`, and what matters is whether anything else would break. Measured
  // rather than assumed: the only foreign key pointing at this table is its own composite
  // self-reference, so nothing outside it depends on the rows.
  const inbound = (await query(
    `SELECT con.conname, src.relname AS from_table
       FROM pg_constraint con
       JOIN pg_class tgt ON tgt.oid = con.confrelid
       JOIN pg_class src ON src.oid = con.conrelid
      WHERE con.contype = 'f' AND tgt.relname = 'agent_memory'`)).rows;
  const external = inbound.filter((r) => r.from_table !== 'agent_memory');
  if (!external.length) {
    ok(`rollback is a plain DROP: ${inbound.length} inbound foreign key(s), all self-referential`);
    note('DROP TABLE agent_memory CASCADE is not needed; a plain DROP suffices once its own rows '
      + 'are gone, and the development database holds synthetic rows only');
  } else {
    bad(`${external.length} table(s) reference agent_memory`,
      external.map((r) => `${r.from_table}.${r.conname}`).join(', '));
  }
  if (typeof MEM.ROLLBACK === 'undefined') {
    note('office/memory.js exports no ROLLBACK array — stated here so nobody looks for one');
  }

  // ── 7. NO PROVIDER REACH ────────────────────────────────────────────────
  head('7. memory holds no transport');

  const src = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '..', 'src', 'lib', 'office', 'memory.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1 ')
    .replace(/`(?:\\[\s\S]|[^`\\])*`/g, '``')
    .replace(/'(?:\\[\s\S]|[^'\\])*'/g, "''")
    .replace(/"(?:\\[\s\S]|[^"\\])*"/g, '""');
  for (const badPat of [/mailer/i, /nodemailer/i, /\bresend\b/i, /\bfetch\s*\(/, /axios/i]) {
    if (badPat.test(src)) bad(`office/memory.js reaches a transport (${badPat})`);
  }
  ok('no mailer, no HTTP client — memory records, it does not notify');

  await pool.end();

  console.log(`\n── ${fail ? `${fail} FAILED` : 'every assertion held'}`);
  if (fail) {
    console.log('\nFAIL  organizational memory does not hold its isolation properties.');
    process.exit(1);
  }
  console.log('\nPASS  agent_memory migrates idempotently, every reader is company-scoped, and');
  console.log('      Postgres refuses a cross-company correction, an unknown company and a');
  console.log('      half-recorded supersession.');
  process.exit(0);
})()
  .catch((e) => {
    console.log(`\nFAIL  the check itself threw: ${e && e.stack ? e.stack : e}`);
    process.exit(1);
  })
  .finally(stopTemp);
