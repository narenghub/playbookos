#!/usr/bin/env node
'use strict';
// ── VERSIONED MIGRATION RUNNER FOR THE FEDERAL OPPORTUNITY SCHEMA ────────────
//
//   node scripts/migrate-opportunities.js --check      preconditions + plan. NO WRITE.
//   node scripts/migrate-opportunities.js --status      what is present and what is recorded.
//   node scripts/migrate-opportunities.js --apply       create what is missing. Additive only.
//   node scripts/migrate-opportunities.js --rollback    drop what this runner created.
//
// Exit status is the verdict: 0 applied or already present, 1 a step failed, 2 bad usage.
//
// ── WHY THIS EXISTS, AND WHAT IT FIXES ──────────────────────────────────────
//
// Created 2026-12-02, after finding this in the staging container:
//
//   relation "opportunity_assignments" does not exist
//
// The v6 tables — opportunity_assignments and opportunity_verification_tasks — were committed,
// tested against a real Postgres, verified idempotent and reversible, and deployed. They never
// reached staging's database, and nothing anywhere said so.
//
// The reason is a gap between two deliberate decisions, each correct on its own:
//
//   · provision-if-empty.js runs the FULL migration only when the schema is ABSENT. On staging the
//     sentinel table exists, so it prints one line and exits. By design.
//   · the pre-deploy's other step is one targeted constraint change. By design.
//
// So neither applies NEW DDL to an ALREADY-PROVISIONED database. Any table added after an
// environment is first provisioned silently never arrives, and the only symptom is a relation-does-
// not-exist error at the moment some feature first touches it — which, for a table that nothing
// reads until an assignment is created, can be weeks later.
//
// ── WHY NOT JUST ADD IT TO THE PRE-DEPLOY ───────────────────────────────────
//
// That was the first instinct and it is refused by this repository's own ruling, recorded in
// scripts/migrate-connectors.js: migration and deployment are SEPARATE approvals, and a boot-chain
// or deploy-chain migration welds them together permanently. The consequences spelled out there
// apply here unchanged — DDL on every crash-loop restart, the decision to change the database made
// by whoever merged something unrelated, a failure taking the application down, and a rollback with
// no operator.
//
// So: an explicit command, run by a person, recorded by version, reversible by another command.
//
// ── WHY APPLYING IS SAFE TO REPEAT ──────────────────────────────────────────
//
// Every statement in OPP.DDL is CREATE TABLE IF NOT EXISTS, CREATE INDEX IF NOT EXISTS, CREATE OR
// REPLACE FUNCTION, or DROP TRIGGER IF EXISTS followed by CREATE TRIGGER. There are no ALTERs that
// assume a prior shape, no data writes, and no seeds — which is the specific objection that kept
// migrate.js out of the deploy path, and it does not apply to this subset.
// scripts/check-opportunity-schema-upgrade.js and check-opportunity-assignments-db.js both prove
// the idempotence against a real server, including that the trigger stays attached exactly once.

const { Pool } = require('pg');
const OPP = require('../src/lib/office/opportunity-schema');

const bar = (ch = '─') => ch.repeat(78);
const h = (t) => console.log(`\n${bar()}\n${t}\n${bar()}`);

function usage() {
  console.log(`
Federal opportunity schema migration runner — version ${OPP.VERSION}

  --check      preconditions and the plan. Connects read-only, writes nothing.
  --status     which tables exist, and which versions this runner has recorded.
  --apply      create whatever is missing. Additive; safe to repeat.
  --rollback   drop the tables this runner created, children first.

  Reads MIGRATION_DATABASE_URL, else DATABASE_URL — the same precedence as every other runner here.
`);
}

async function tablePresence(q) {
  const out = [];
  for (const t of OPP.CREATED_TABLES) {
    const r = await q(`SELECT to_regclass($1) IS NOT NULL AS present`, [`public.${t}`]);
    out.push({ table: t, present: r.rows[0].present === true });
  }
  return out;
}

async function status(q) {
  h(`STATUS — ${OPP.VERSION}`);
  const rows = await tablePresence(q);
  for (const r of rows) console.log(`  ${r.present ? 'present' : 'ABSENT '}  ${r.table}`);
  const missing = rows.filter((r) => !r.present);
  console.log('');
  console.log(`  ${rows.length - missing.length} of ${rows.length} tables present`);

  let recorded = null;
  try {
    recorded = await q('SELECT version, applied_at FROM schema_migrations ORDER BY applied_at');
  } catch (_) { /* the ledger may not exist here */ }
  if (!recorded) console.log('  schema_migrations: ABSENT');
  else {
    const mine = recorded.rows.filter((x) => /opportunities/.test(x.version));
    console.log(mine.length
      ? `  recorded: ${mine.map((x) => x.version).join(', ')}`
      : '  recorded: no opportunity version recorded by this runner');
  }
  // The ledger is reported, never trusted as the answer. A run that recorded a version and then
  // failed on a later statement leaves the ledger saying "applied" over a half-built schema, which
  // is exactly why provision-if-empty checks a real table rather than schema_migrations.
  console.log('');
  console.log('  The TABLE PRESENCE above is the answer. The ledger is a note, not evidence:');
  console.log('  a run that recorded a version then failed mid-way would say "applied" either way.');
  return missing;
}

async function main() {
  const argv = process.argv.slice(2);
  const mode = ['--check', '--status', '--apply', '--rollback'].find((m) => argv.includes(m));
  if (!mode) { usage(); process.exit(2); }

  const url = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) {
    console.error('Neither MIGRATION_DATABASE_URL nor DATABASE_URL is set. Refusing to guess.');
    process.exit(1);
  }
  const which = process.env.MIGRATION_DATABASE_URL ? 'MIGRATION_DATABASE_URL' : 'DATABASE_URL';

  const pool = new Pool({ connectionString: url });
  const q = (text, params) => pool.query(text, params);

  try {
    const probe = await q('SELECT current_database() AS db');
    console.log(`\nconnected to "${probe.rows[0].db}" via ${which}`);

    if (mode === '--status') { await status(q); await pool.end(); process.exit(0); }

    if (mode === '--check') {
      const missing = await status(q);
      h('PLAN');
      if (!missing.length) {
        console.log('  Nothing to do — every table this runner creates is already present.');
      } else {
        console.log(`  --apply would run ${OPP.DDL.length} statements, creating:`);
        for (const m of missing) console.log(`    ${m.table}`);
        console.log('');
        console.log('  Every statement is IF NOT EXISTS or CREATE OR REPLACE: tables already present');
        console.log('  are left exactly as they are. No data is written and no seed runs.');
      }
      console.log('\n  NOTHING WAS WRITTEN.');
      await pool.end();
      process.exit(0);
    }

    if (mode === '--rollback') {
      h(`ROLLBACK — ${OPP.VERSION}`);
      console.log('  Dropping children first, in the order the schema declares.');
      for (const t of OPP.ROLLBACK_ORDER) {
        await q(`DROP TABLE IF EXISTS ${t} CASCADE`);
        console.log(`  dropped  ${t}`);
      }
      for (const stmt of (OPP.ROLLBACK_EXTRA_DDL || [])) {
        await q(stmt);
        console.log(`  ran      ${stmt.slice(0, 70)}`);
      }
      const left = (await tablePresence(q)).filter((r) => r.present);
      if (left.length) {
        console.log(`\nFAIL  ${left.length} table(s) survived the rollback: ${left.map((x) => x.table).join(', ')}`);
        await pool.end();
        process.exit(1);
      }
      console.log('\nPASS  every table this runner creates is gone.');
      await pool.end();
      process.exit(0);
    }

    // ── APPLY ────────────────────────────────────────────────────────────────
    h(`APPLY — ${OPP.VERSION}`);
    const before = await tablePresence(q);
    const wasMissing = before.filter((r) => !r.present).map((r) => r.table);
    console.log(wasMissing.length
      ? `  missing before: ${wasMissing.join(', ')}`
      : '  nothing missing before — this run should change nothing');

    let ran = 0;
    for (const stmt of OPP.DDL) {
      try {
        await q(stmt);
        ran += 1;
      } catch (e) {
        // Loud and specific. A half-applied schema is worse than an unapplied one, and the statement
        // that failed is the only useful thing to say about it.
        console.error(`\nFAIL  statement ${ran + 1} of ${OPP.DDL.length} failed: ${e.message}`);
        console.error(`      ${stmt.slice(0, 200).replace(/\s+/g, ' ')}`);
        console.error('\n      The schema is PARTIALLY applied. Re-run --apply after fixing the cause;');
        console.error('      every statement is idempotent, so a re-run resumes rather than duplicates.');
        await pool.end();
        process.exit(1);
      }
    }
    console.log(`  ${ran} statements ran`);

    const after = await tablePresence(q);
    const stillMissing = after.filter((r) => !r.present);
    if (stillMissing.length) {
      console.error(`\nFAIL  ${stillMissing.map((x) => x.table).join(', ')} still absent after ${ran} statements.`);
      await pool.end();
      process.exit(1);
    }

    // The trigger is a separate object from the tables and has its own failure mode: present as a
    // function, not attached as a trigger. Asserted, because a missing trigger means the assignee
    // and due-date guards silently do nothing.
    const trg = await q(`SELECT COUNT(*)::int n FROM pg_trigger WHERE tgname = 'prpa_assignment_guard_trg'`);
    if (trg.rows[0].n !== 1) {
      console.error(`\nFAIL  expected exactly 1 prpa_assignment_guard_trg, found ${trg.rows[0].n}. `
        + 'Without it the assignee and due-date guards do nothing.');
      await pool.end();
      process.exit(1);
    }
    console.log('  prpa_assignment_guard_trg attached exactly once');

    try {
      await q(`CREATE TABLE IF NOT EXISTS schema_migrations (
                 version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                 applied_by TEXT)`);
      await q(`INSERT INTO schema_migrations (version, applied_by) VALUES ($1, $2)
               ON CONFLICT (version) DO NOTHING`, [OPP.VERSION, 'migrate-opportunities.js']);
    } catch (e) {
      // A ledger write failing does not un-create the tables, so it must not fail the run — but it
      // must be said, or the next operator reads an incomplete ledger as an incomplete schema.
      console.log(`  (the ledger could not be written: ${e.message} — the tables ARE present)`);
    }

    console.log(`\nPASS  ${OPP.VERSION} applied. `
      + (wasMissing.length ? `Created: ${wasMissing.join(', ')}.` : 'Nothing was missing; nothing changed.'));
    await pool.end();
    process.exit(0);
  } catch (e) {
    console.error(`\nFAIL  ${e.message}`);
    try { await pool.end(); } catch (_) { /* already closed */ }
    process.exit(1);
  }
}

main();
