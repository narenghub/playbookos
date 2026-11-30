#!/usr/bin/env node
// ── AN INCREMENTAL OFFICE SCHEMA MIGRATION, FOR A LIVE SV DATABASE ─────────
//
//   PLAYNEXA_SV_CONFIRM=yes DATABASE_URL=<the synthetic-validation superuser URL> \
//   node scripts/sv-apply-office-migration.js [--apply]
//
//   exit 0 = applied and verified · 1 = a verification failed · 2 = refused
//
// ── WHY NEITHER EXISTING PATH WORKS ────────────────────────────────────────
//
// The employee-lifecycle fix needs one widened CHECK constraint on `office_outcomes` so the
// vocabulary can express `agent_validated` — the state the schema could not say, which is why the
// code wrote `achieved` about an objective nobody had worked on. Getting that constraint onto the
// standing synthetic-validation database has two obvious routes and both are wrong here:
//
//   · `scripts/m7-dev-migrate.js` REFUSES this database, and is right to. Its development
//     fingerprint asks whether `users` holds rows; this database has five synthetic users, so it
//     reads `production_fingerprint` and stops. Its own output says "Do NOT override this", and
//     overriding a production-detection heuristic to get a migration through is exactly the kind of
//     reasoning that ends with a migration against production.
//
//   · `scripts/sv-provision.js` applies a verified ARTIFACT to an EMPTY database and will
//     `DROP SCHEMA public CASCADE` to get there. Correct for provisioning, catastrophic now: it
//     would destroy Monday's captured operating evidence and the office's live state.
//
// So this applies the office schema statements — which are idempotent, `IF NOT EXISTS` and
// `DROP CONSTRAINT IF EXISTS` throughout — to a database that has proved what it is.
//
// ── WHAT IT PROVES BEFORE IT WRITES, AND WHAT IT CANNOT ───────────────────
//
// The marker row plus the complete synthetic-fixture inventory, which is the same local half of the
// identity gate `sv-provision-runtime-role.js` relies on for the same reason: this script holds no
// project token, so it cannot check the Railway half, and it says so rather than implying the full
// gate ran. A database carrying the marker AND nothing but declared synthetic fixtures is not
// production under any reading.
//
// It also refuses to run as a non-superuser. The restricted `playnexa_office` role cannot migrate
// by design — that separation is the point of it — so this must run with the migrator credential,
// BEFORE the cutover. A migration attempted after the cutover would fail on privileges, and the
// failure would arrive as a boot error rather than as the refusal it is.

'use strict';

const APPLY = process.argv.includes('--apply');

const die = (code, msg, extra) => {
  process.stderr.write(`REFUSED  ${msg}\n`);
  if (extra) process.stderr.write(`         ${extra}\n`);
  process.exit(code);
};

if (String(process.env.PLAYNEXA_SV_CONFIRM) !== 'yes') {
  die(2, "PLAYNEXA_SV_CONFIRM must be 'yes'.");
}
if (String(process.env.NODE_ENV) === 'production') {
  die(2, 'NODE_ENV=production.', 'This migrates a synthetic-validation database.');
}
if (!process.env.DATABASE_URL) die(2, 'DATABASE_URL is not set.');

const { query } = require('../src/lib/db');
const SV = require('./lib/sv-identity');
const FIX = require('./lib/sv-fixtures');

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => { console.log(`  FAIL  ${m}`); if (d) console.log(`          ${d}`); fail += 1; };
const note = (m) => console.log(`  --    ${m}`);
const head = (t) => { console.log(''); console.log(`── ${t} ──`); console.log(''); };

const CONSTRAINT = 'office_outcomes_outcome_check';

(async () => {
  console.log('');
  console.log('  AN INCREMENTAL OFFICE SCHEMA MIGRATION');

  head('0. this database has proved what it is');

  const markerPresent = (await query(
    `SELECT to_regclass($1) IS NOT NULL AS present`, [SV.MARKER_TABLE])).rows[0].present;
  if (!markerPresent) {
    die(2, `${SV.MARKER_TABLE} does not exist.`,
      'This is not a provisioned synthetic-validation database.');
  }
  const inv = await FIX.inventory(query);
  if (inv.unclassified && inv.unclassified.length) {
    die(2, `${inv.unclassified.length} table(s) hold rows that are not declared fixtures or `
      + 'declared configuration.', 'This database is not the clean synthetic-validation environment.');
  }
  ok('the marker is present and every row in every business table is declared synthetic');
  note('the Railway half of the identity gate is not checked here: this script holds no project '
    + 'token, deliberately');

  // ── THE MIGRATOR CREDENTIAL, NOT THE RUNTIME ONE ────────────────────────
  const who = (await query(
    `SELECT current_user AS u, rolsuper FROM pg_roles WHERE rolname = current_user`)).rows[0];
  note(`connected as ${who.u} (superuser=${who.rolsuper})`);
  if (!who.rolsuper) {
    die(2, `connected as ${who.u}, which is not a superuser.`,
      'The restricted runtime role cannot migrate, by design. Run this with the migrator '
      + 'credential BEFORE the cutover — not after it.');
  }

  head('1. the constraint as it stands');

  const before = (await query(
    `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1`,
    [CONSTRAINT])).rows[0];
  note(before ? `before: ${before.def}` : 'before: no such constraint');

  if (!APPLY) {
    head('plan only');
    note('would run src/lib/office/schema.js migrateOffice() — idempotent throughout');
    note('re-run with --apply');
    process.exit(0);
  }

  head('2. applying the office schema statements');

  try {
    const r = await require('../src/lib/office/schema').migrateOffice(query);
    if (r && r.ok) ok('migrateOffice() completed');
    else bad('migrateOffice() did not report ok', JSON.stringify(r));
  } catch (e) {
    bad('migrateOffice() threw', String(e.message).slice(0, 300));
  }

  head('3. verified by reading it back, and by USING it');

  const after = (await query(
    `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1`,
    [CONSTRAINT])).rows[0];
  if (after && /agent_validated/.test(after.def)) {
    ok(`the constraint now admits agent_validated — ${after.def}`);
  } else {
    bad('the constraint does not admit agent_validated', after ? after.def : 'no constraint');
  }

  // ── A CONSTRAINT DEFINITION IS NOT PROOF THAT A WRITE SUCCEEDS ──────────
  //
  // Reading `pg_get_constraintdef` proves what the catalogue says. The property that matters is
  // whether Postgres ACCEPTS the value, and those are different claims — so the value is inserted
  // against the real constraint and rolled back. Both directions: the new value must be accepted
  // and a nonsense one must still be refused, because a constraint that admits everything would
  // pass the first half on its own.
  const { Pool } = require('pg');
  const url = process.env.DATABASE_URL;
  const pool = new Pool({ connectionString: url,
    ssl: /sslmode=disable/.test(url) ? false : undefined, max: 1 });
  try {
    const c = await pool.connect();
    try {
      // Against a scratch table carrying the SAME constraint definition, so nothing is written to
      // office_outcomes itself — not even inside a transaction. Its foreign keys would demand a
      // real run and a real company, and inventing those to test a CHECK is how a verification
      // script comes to create rows in a live table.
      await c.query('BEGIN');
      await c.query(`CREATE TEMP TABLE sv_check_probe (outcome TEXT NOT NULL, ${
        after ? `CONSTRAINT probe_check ${after.def}` : 'CONSTRAINT probe_check CHECK (false)'})`);
      let accepted = false; let refused = false;
      try {
        await c.query(`INSERT INTO sv_check_probe (outcome) VALUES ('agent_validated')`);
        accepted = true;
      } catch (e) { accepted = false; }
      try {
        await c.query(`INSERT INTO sv_check_probe (outcome) VALUES ('definitely-not-a-value')`);
        refused = false;
      } catch (e) { refused = true; }
      await c.query('ROLLBACK');

      if (accepted) ok("CONTROL: an 'agent_validated' row is ACCEPTED by that exact definition");
      else bad("'agent_validated' is still refused by the constraint as defined");
      if (refused) ok('CONTROL: a nonsense value is still refused, so the constraint constrains');
      else bad('a nonsense value was accepted — the constraint admits anything');
    } finally { c.release(); }
  } catch (e) {
    bad('the constraint could not be exercised', String(e.message).slice(0, 200));
  } finally {
    await pool.end().catch(() => {});
  }

  console.log('');
  if (fail) {
    console.log(`${fail} CHECK(S) FAILED — the schema is not in the expected state.`);
    process.exit(1);
  }
  console.log('APPLIED AND VERIFIED. The office vocabulary can now express the agent stage.');
  process.exit(0);
})().catch((e) => {
  process.stderr.write(`FAILED  ${String(e.message).slice(0, 300)}\n`);
  process.exit(1);
});
