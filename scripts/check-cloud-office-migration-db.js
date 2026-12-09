#!/usr/bin/env node
// ── DO THE FOUR CLOUD OFFICE STEPS APPLY TO A DATABASE THAT ALREADY EXISTS? ──
//
//   node scripts/check-cloud-office-migration-db.js
//
// Owner authorization 2026-12-09 §2: "Preserve existing production data and compatibility. Complete
// the applicable release and production migration acceptance requirements before deployment. Do not
// duplicate existing database structures."
//
// check-migration-coverage.js already proves the whole chain applies to an EMPTY database. That is a
// different question, and the easier one. Production is not empty: it carries the previous 68 steps
// and the rows the business has put in them. The claim that needs evidence is that adding four steps
// to that database changes nothing that is already in it.
//
// "Additive" was read off the DDL by eye first, and reading DDL by eye is how this project has
// repeatedly produced a guard that measured something adjacent to the property it claimed. So this
// measures it instead:
//
//   1. apply the chain with the four Cloud Office steps REMOVED — that is the pre-change shape
//   2. put a row in it, so there is data with something to lose
//   3. snapshot every public table: its full column definition, and its row count
//   4. apply the four steps
//   5. the eleven new tables must appear, and EVERY pre-existing table must be byte-identical in
//      its columns and unchanged in its row count
//   6. apply the four steps AGAIN — the chain re-runs on every migration, so a second apply that
//      changes anything is a defect that only shows up on the second deploy
//
// A dropped table, a renamed column, a widened type, a NOT NULL added to a populated table and a
// row deleted are each a failure of step 5. Nothing here is asserted about the new tables' contents
// beyond their existence, because four modules that ship inert have no contents to assert.
//
// Exit status is the verdict: 0 additive and idempotent, 1 not, EXIT_NOT_EXECUTED if there is no
// local PostgreSQL toolchain — in which case this proved NOTHING and says so.

'use strict';

const fs = require('fs');
const { execFileSync } = require('child_process');
const { Client } = require('pg');
const { pgBinCandidates, INITDB_FLAGS, EXIT_NOT_EXECUTED, notExecuted } = require('./lib/pg-cluster');

const PGPORT = process.env.CLOUD_OFFICE_PGPORT || '55473';

// The four steps this script is about, by the exact `name` they carry in SCHEMA_STEPS. Matching by
// name rather than by position is deliberate: the release-ledger comment in migrate-all.js says
// anything added later goes above it, so positions move and names do not.
const NEW_STEP_NAMES = [
  'office autonomy policies',
  'office agent sessions + work claims',
  'office campaigns',
  'office commercial lifecycle links',
];

// The eleven tables those steps create. Declared here, independently of the modules, so that a
// module quietly dropping a table from its own DDL fails this check instead of redefining what it
// was supposed to create.
const NEW_TABLES = [
  'office_autonomy_policies',
  'office_autonomy_policy_usage',
  'office_autonomy_policy_events',
  'office_agent_sessions',
  'office_work_claims',
  'office_work_events',
  'office_campaigns',
  'office_campaign_suppressions',
  'office_campaign_sends',
  'office_campaign_events',
  'office_commercial_links',
];

let temp = null;
function startCluster() {
  const dir = pgBinCandidates()[0];
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/prpa-cloud-office-');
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

// Every column of every public table, as one comparable string per table. information_schema is
// used rather than a dump so the comparison is of the SHAPE and not of whitespace or ordering.
async function columnShape(client) {
  const { rows } = await client.query(`
    SELECT table_name, column_name, data_type, is_nullable, column_default,
           character_maximum_length, numeric_precision, numeric_scale
      FROM information_schema.columns
     WHERE table_schema = 'public'
     ORDER BY table_name, ordinal_position`);
  const byTable = new Map();
  for (const r of rows) {
    const col = [r.column_name, r.data_type, r.is_nullable, r.column_default ?? '',
      r.character_maximum_length ?? '', r.numeric_precision ?? '', r.numeric_scale ?? ''].join(':');
    if (!byTable.has(r.table_name)) byTable.set(r.table_name, []);
    byTable.get(r.table_name).push(col);
  }
  return new Map([...byTable].map(([t, cols]) => [t, cols.join(' | ')]));
}

async function rowCounts(client, tables) {
  const out = new Map();
  for (const t of tables) {
    // Identifier comes from pg_tables, never from input; quoted anyway.
    const { rows } = await client.query(`SELECT COUNT(*)::int AS n FROM "${t}"`);
    out.set(t, rows[0].n);
  }
  return out;
}

async function applyNewSteps(client, steps) {
  for (const s of steps) await s.run((sql, params) => client.query(sql, params));
}

(async () => {
  const base = startCluster();
  if (!base) {
    console.log('\nSKIP  no PostgreSQL toolchain. This proved NOTHING.\n');
    notExecuted('no local postgres');
    process.exit(EXIT_NOT_EXECUTED);
  }

  const url = `postgresql://postgres@localhost/postgres?host=${base}&port=${PGPORT}&sslmode=disable`;
  process.env.DATABASE_URL = url;
  process.env.PRPA_COMPANY_SLUG = 'abiozen';
  process.env.ADMIN_EMAIL = 'cloud-office-fixture@example.invalid';
  process.env.ADMIN_PASSWORD = `fixture-only-${Date.now()}`;
  process.env.JWT_SECRET = require('crypto').randomBytes(32).toString('hex');

  const failures = [];
  const client = new Client({ connectionString: url });
  await client.connect();

  try {
    const migrateAll = require('../src/lib/migrate-all');
    const { SCHEMA_STEPS } = migrateAll;

    // ── 1. the pre-change shape: the chain WITHOUT the four new steps ────────
    const found = NEW_STEP_NAMES.map((n) => SCHEMA_STEPS.findIndex((s) => s.name === n));
    if (found.some((i) => i < 0)) {
      console.log('\nFAIL  these step names are not in SCHEMA_STEPS: '
        + NEW_STEP_NAMES.filter((_, k) => found[k] < 0).join(', ')
        + '\n      Either a step was renamed, or it was never registered. This script cannot tell '
        + 'which, and will not guess.\n');
      process.exit(1);
    }
    // Splice them out by descending index so earlier removals do not shift later ones.
    const order = found.map((i, k) => ({ i, name: NEW_STEP_NAMES[k] })).sort((a, b) => b.i - a.i);
    const newSteps = [];
    for (const { i } of order) newSteps.unshift(SCHEMA_STEPS.splice(i, 1)[0]);

    const before = await migrateAll.runAll((s, p) => client.query(s, p), { seeds: false, log: () => {} });
    if (!before.ok) {
      console.log(`\nFAIL  the chain WITHOUT the new steps does not apply: ${
        before.failed.map((f) => `${f.name}: ${f.error}`).join(' | ')}`);
      console.log('      That is a pre-existing defect, not one these four steps introduce.\n');
      process.exit(1);
    }
    console.log(`  baseline: ${before.steps.length} step(s) applied — the chain as production has it today`);

    // ── 2. data, so there is something to lose ──────────────────────────────
    await client.query(
      `INSERT INTO companies (id, slug, display_name) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING`,
      ['co-fixture', 'fixture-co', 'Fixture Co']);
    const seeded = (await client.query(`SELECT COUNT(*)::int AS n FROM companies`)).rows[0].n;
    if (seeded < 1) failures.push('the fixture company row did not land — step 5 would then be vacuous');
    console.log(`  seeded:   companies has ${seeded} row(s)`);

    // ── 3. snapshot ─────────────────────────────────────────────────────────
    const shapeBefore = await columnShape(client);
    const tablesBefore = [...shapeBefore.keys()].sort();
    const countsBefore = await rowCounts(client, tablesBefore);
    console.log(`  snapshot: ${tablesBefore.length} table(s), full column definition and row count`);

    for (const t of NEW_TABLES) {
      if (shapeBefore.has(t)) {
        failures.push(`${t} ALREADY EXISTS before the new steps run — it duplicates an existing structure`);
      }
    }

    // ── 4. apply the four steps ─────────────────────────────────────────────
    await applyNewSteps(client, newSteps);
    const shapeAfter = await columnShape(client);
    const countsAfter = await rowCounts(client, tablesBefore);

    // ── 5. the eleven appear; nothing else moves ────────────────────────────
    for (const t of NEW_TABLES) {
      if (!shapeAfter.has(t)) failures.push(`${t} was NOT created by the new steps`);
    }
    const addedTables = [...shapeAfter.keys()].filter((t) => !shapeBefore.has(t)).sort();
    const unexpected = addedTables.filter((t) => !NEW_TABLES.includes(t));
    if (unexpected.length) failures.push(`the new steps created table(s) nobody declared: ${unexpected.join(', ')}`);

    for (const t of tablesBefore) {
      if (!shapeAfter.has(t)) { failures.push(`pre-existing table ${t} DISAPPEARED`); continue; }
      if (shapeAfter.get(t) !== shapeBefore.get(t)) {
        failures.push(`pre-existing table ${t} CHANGED SHAPE`
          + `\n        before: ${shapeBefore.get(t)}`
          + `\n        after:  ${shapeAfter.get(t)}`);
      }
      if (countsAfter.get(t) !== countsBefore.get(t)) {
        failures.push(`pre-existing table ${t} row count moved ${countsBefore.get(t)} → ${countsAfter.get(t)}`);
      }
    }
    console.log(`  applied:  ${addedTables.length} new table(s); `
      + `${tablesBefore.length} pre-existing table(s) compared by column definition and row count`);

    // ── 6. second apply — the chain re-runs on every migration ──────────────
    let reapplyError = null;
    try { await applyNewSteps(client, newSteps); } catch (e) { reapplyError = e.message; }
    if (reapplyError) failures.push(`a SECOND apply of the new steps failed: ${reapplyError}`);
    else {
      const shapeTwice = await columnShape(client);
      const countsTwice = await rowCounts(client, [...shapeTwice.keys()].sort());
      for (const [t, s] of shapeAfter) {
        if (shapeTwice.get(t) !== s) failures.push(`second apply changed the shape of ${t}`);
      }
      for (const [t, n] of countsAfter) {
        if (countsTwice.get(t) !== n) failures.push(`second apply changed the row count of ${t}: ${n} → ${countsTwice.get(t)}`);
      }
      for (const t of NEW_TABLES) {
        if ((countsTwice.get(t) ?? 0) !== 0) {
          failures.push(`${t} holds ${countsTwice.get(t)} row(s) after two applies — a migration that seeds rows is not inert`);
        }
      }
      console.log('  re-apply: idempotent — no shape or row-count change on the second run');
    }
  } catch (e) {
    failures.push(`the check itself threw, so it measured nothing past that point: ${e.message}`);
  } finally {
    try { await client.end(); } catch { /* closing */ }
    stopCluster();
  }

  console.log('');
  if (failures.length) {
    console.log(`FAIL  ${failures.length} finding(s):`);
    for (const f of failures) console.log(`   ✗ ${f}`);
    console.log('');
    process.exit(1);
  }
  console.log('PASS  the four Cloud Office steps are additive against a populated database:');
  console.log('      eleven new tables, no pre-existing table changed in shape or row count,');
  console.log('      and a second apply is a no-op.');
  console.log('');
  process.exit(0);
})();
