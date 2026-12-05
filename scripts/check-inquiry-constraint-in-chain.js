#!/usr/bin/env node
'use strict';
// ── IS THE INQUIRY CONSTRAINT ALREADY IN THE MIGRATION CHAIN? ────────────────
//
//   node scripts/check-inquiry-constraint-in-chain.js ; echo $?
//
// Exit: 0 the chain widens it · 1 it does not · 3 no Postgres, so NOT EXECUTED
//
// Owner directive 2026-12-04 item 1: *"move the inquiry constraint into the migration chain,
// remove the privileged application pre-deploy command."*
//
// ── THE FINDING THIS EXISTS TO PROVE OR DISPROVE ────────────────────────────
//
// Reading src/lib/db.js:1021-1023 says the widening is ALREADY in the chain: migrateSchemas()
// does DROP CONSTRAINT IF EXISTS then ADD CONSTRAINT … CHECK (direction IN
// ('inbound','outbound','outbound_pending')), and migrateSchemas is SCHEMA_STEPS[2] with
// required: true. If that is true, nothing needs moving — the pre-deploy command in railway.json
// is redundant and can be deleted, which is the whole of item 1.
//
// Reading is not proof. "The SQL is in the file" and "a database that starts narrow ends wide"
// are different claims, and this repository has paid repeatedly for accepting the first as the
// second. So: build the PRODUCTION-SHAPED state (narrow constraint, real rows), run the chain
// step, and measure.
//
// ── THE NEGATIVE CONTROL IS THE LOAD-BEARING PART ───────────────────────────
//
// "After the migration, inserting 'outbound_pending' succeeded" is worthless on its own: it is
// equally true of a database where the CHECK was never enforced at all, or was dropped and never
// re-added. So the same INSERT is attempted BEFORE, against the narrow constraint, and must be
// REJECTED. Only then does the after-state mean the constraint was widened rather than removed.
//
// ── WHY DATABASE_URL IS DELIBERATELY UNSET ──────────────────────────────────
//
// src/lib/db.js sslConfig() returns false only when DATABASE_URL is absent; with it set it forces
// an SSL attempt, and Postgres offers no SSL over a unix socket ("The server does not support SSL
// connections"). So the cluster is addressed through PGHOST/PGPORT/PGUSER/PGDATABASE, which is
// also why db.js is required LATE: it builds its Pool at require time, once, so the variables
// have to be in place before the require rather than after it.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// Postgres discovery from the SHARED module — scripts/pg-harness-discipline.test.js refuses a
// harness that rolls its own search path, and it is right to.
const { pgBin, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');

const PORT = 55994;
const TABLE = 'inquiry_messages';
const CONSTRAINT = 'inquiry_messages_direction_check';
const NEW_VALUE = 'outbound_pending';

let temp = null;

function startTemp() {
  const dir = pgBin();
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/inqchain-');
  const asRoot = process.getuid && process.getuid() === 0;
  const run = (cmd) => execFileSync('sh', ['-c', asRoot ? `su postgres -c ${JSON.stringify(cmd)}` : cmd], { stdio: 'pipe' });
  try {
    if (asRoot) execFileSync('chown', ['-R', 'postgres', base]);
    run(`PATH=${dir}:$PATH initdb -D ${base}/data ${INITDB_FLAGS}`);
    run(`PATH=${dir}:$PATH pg_ctl -D ${base}/data -l ${base}/pg.log -o '-k ${base} -p ${PORT} -c listen_addresses=' start -w`);
  } catch (_) { return null; }
  temp = { base, dir, asRoot };
  return base;
}

function stopTemp() {
  if (!temp) return;
  try {
    execFileSync('sh', ['-c', temp.asRoot
      ? `su postgres -c "PATH=${temp.dir}:\\$PATH pg_ctl -D ${temp.base}/data -m immediate stop"`
      : `PATH=${temp.dir}:$PATH pg_ctl -D ${temp.base}/data -m immediate stop`], { stdio: 'pipe' });
  } catch (_) { /* already down */ }
  try { fs.rmSync(temp.base, { recursive: true, force: true }); } catch (_) { /* best effort */ }
}

let pass = 0;
let fail = 0;
const ok = (m) => { pass += 1; console.log(`  ok    ${m}`); };
const bad = (m, d) => { fail += 1; console.error(`  FAIL  ${m}${d ? `\n        ${d}` : ''}`); };
const note = (m) => console.log(`  --    ${m}`);

// Fixture ids recorded as they are created, so cleanup removes exactly those and nothing else.
// CLAUDE.md: "A verification script may only touch rows it created, by explicit id."
const fixtureIds = [];

console.log('INQUIRY DIRECTION CONSTRAINT — IS IT IN THE CHAIN?');
console.log('');

// ── 1. STRUCTURAL: IS migrateSchemas A REQUIRED STEP? ───────────────────────
//
// Cheap, and it answers a different question from the runtime sections: a step that applies the
// right SQL but is marked `required: false` would let the chain continue past a failure, so a
// release could ship with the constraint unwidened and the migration reported as succeeded.
try {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'migrate-all.js'), 'utf8');
  const line = src.split('\n').find((l) => l.includes('db.migrateSchemas()'));
  if (!line) {
    bad('migrate-all.js has no step calling db.migrateSchemas()',
      'the widening lives inside that function, so without the step the chain never applies it');
  } else if (!/required:\s*true/.test(line)) {
    bad('the migrateSchemas step is not required: true', line.trim());
  } else {
    ok('migrate-all.js runs db.migrateSchemas() as a required step');
  }
  const dbSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'db.js'), 'utf8');
  dbSrc.includes(`ADD CONSTRAINT ${CONSTRAINT}`) && dbSrc.includes(NEW_VALUE)
    ? ok(`db.js adds ${CONSTRAINT} including '${NEW_VALUE}'`)
    : bad(`db.js does not add ${CONSTRAINT} with '${NEW_VALUE}'`);
} catch (e) {
  bad('the structural check could not read the sources', e.message);
}

// ── 2. RUNTIME ──────────────────────────────────────────────────────────────
const sock = startTemp();
if (!sock) {
  console.log('');
  note('no Postgres available — initdb was not found or the cluster would not start');
  console.error('NOT EXECUTED  the chain was never run, so nothing here is a pass');
  process.exit(EXIT_NOT_EXECUTED);
}

// Addressed by PG* precisely so sslConfig() returns false. Set BEFORE db.js is required.
delete process.env.DATABASE_URL;
process.env.PGHOST = sock;
process.env.PGPORT = String(PORT);
process.env.PGUSER = 'postgres';
process.env.PGDATABASE = 'postgres';

// ── THE ADMIN SEED, AND WHY IT IS GENERATED HERE ────────────────────────────
//
// db.initDB() refuses to run without ADMIN_EMAIL/ADMIN_PASSWORD: "No admin user exists and
// ADMIN_EMAIL/ADMIN_PASSWORD env vars are not set." Correct behaviour — a database with no way in
// is not a usable one — but it means this harness has to supply a pair.
//
// It is generated fresh each run from crypto.randomBytes, never printed, never written to disk,
// and dies with the disposable cluster a few seconds later. It is NOT the operator's password and
// no real credential is read: an operator's password must never be typed into a fixture, and a
// hard-coded one here would be a published credential that someone eventually tries on
// production. The email is deliberately on .test, a reserved TLD that cannot resolve.
process.env.ADMIN_EMAIL = 'harness-fixture@inqchain.test';
process.env.ADMIN_PASSWORD = require('crypto').randomBytes(24).toString('hex');

(async () => {
  const { Pool } = require('pg');
  const pool = new Pool({ host: sock, port: PORT, user: 'postgres', database: 'postgres', ssl: false });
  const q = (sql, params) => pool.query(sql, params);

  // Required late: the pool inside it is built at require time from the variables set above.
  // eslint-disable-next-line global-require
  const db = require('../src/lib/db');

  const constraintDef = async () => {
    const r = await q(
      `SELECT pg_get_constraintdef(c.oid) AS def
         FROM pg_constraint c
         JOIN pg_class rel ON rel.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = rel.relnamespace
        WHERE n.nspname = 'public' AND rel.relname = $1 AND c.conname = $2`, [TABLE, CONSTRAINT]);
    return r.rows[0] ? r.rows[0].def : null;
  };
  const rowCount = async () => (await q(`SELECT COUNT(*)::int n FROM ${TABLE}`)).rows[0].n;
  // Returns null on success, or the Postgres error message. Each attempt is its own transaction,
  // so a rejection cannot poison the ones after it.
  const tryInsert = async (id, direction) => {
    try {
      await q(`INSERT INTO ${TABLE} (id, inquiry_id, direction, subject) VALUES ($1,$2,$3,$4)`,
        [id, 'inq-fixture', direction, 'constraint fixture']);
      fixtureIds.push(id);
      return null;
    } catch (e) { return (e && e.message) || String(e); }
  };

  try {
    // ── 2a. BUILD THE SCHEMA ────────────────────────────────────────────────
    await db.initDB();
    await db.initPhase2();
    await db.migrateSchemas();
    const exists = (await q(
      `SELECT to_regclass($1) IS NOT NULL AS t`, [`public.${TABLE}`])).rows[0].t;
    exists ? ok(`${TABLE} exists after the first chain run`)
      : bad(`${TABLE} does not exist`, 'the rest of this harness would measure nothing');
    if (!exists) throw new Error('no table to test');

    // ── 2b. FORCE THE PRODUCTION-SHAPED STATE ───────────────────────────────
    //
    // A fresh chain run already leaves the constraint WIDE, which is the thing under test, so a
    // fresh database cannot distinguish "the chain widened it" from "it was never narrow". The
    // constraint is therefore narrowed by hand to the shape production holds today.
    await q(`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS ${CONSTRAINT}`);
    await q(`ALTER TABLE ${TABLE} ADD CONSTRAINT ${CONSTRAINT} `
      + `CHECK (direction IN ('inbound','outbound'))`);
    const narrow = await constraintDef();
    narrow && !narrow.includes(NEW_VALUE)
      ? ok(`narrowed to production's shape — ${narrow}`)
      : bad('could not narrow the constraint', String(narrow));

    // Representative rows, so the ALTER has to validate real data rather than an empty table.
    const e1 = await tryInsert('fix-inbound-1', 'inbound');
    const e2 = await tryInsert('fix-outbound-1', 'outbound');
    (!e1 && !e2) ? ok('two representative rows inserted (inbound, outbound)')
      : bad('the representative rows would not insert', `${e1 || ''} ${e2 || ''}`.trim());
    const before = await rowCount();

    // ── 2c. THE NEGATIVE CONTROL ────────────────────────────────────────────
    const rejected = await tryInsert('fix-pending-before', NEW_VALUE);
    rejected && /violates check constraint/i.test(rejected)
      ? ok(`negative control: '${NEW_VALUE}' is REJECTED while the constraint is narrow`)
      : bad(`negative control FAILED — '${NEW_VALUE}' was accepted before the migration`,
        'the constraint is not being enforced, so the after-state would prove nothing');

    // ── 2d. RUN THE CHAIN STEP AGAIN ────────────────────────────────────────
    await db.migrateSchemas();
    const after = await constraintDef();
    after && after.includes(NEW_VALUE)
      ? ok(`the chain widened it — ${after}`)
      : bad('the chain did NOT widen the constraint', String(after));

    // ── 2e. THE WIDENING IS REAL, NOT A REMOVAL ─────────────────────────────
    const accepted = await tryInsert('fix-pending-after', NEW_VALUE);
    accepted === null
      ? ok(`'${NEW_VALUE}' now inserts`)
      : bad(`'${NEW_VALUE}' still rejected after the migration`, accepted);
    const stillRejects = await tryInsert('fix-garbage', 'not-a-direction');
    stillRejects && /violates check constraint/i.test(stillRejects)
      ? ok('an invalid direction is still rejected — the constraint was widened, not dropped')
      : bad('an invalid direction was accepted', 'the CHECK is gone rather than widened');

    // ── 2f. DATA PRESERVED, AND IDEMPOTENT ──────────────────────────────────
    const afterRows = await rowCount();
    afterRows === before + 1
      ? ok(`row count moved by exactly the one row this harness inserted (${before} → ${afterRows})`)
      : bad(`row count went ${before} → ${afterRows}`, 'the migration must write no data of its own');

    await db.migrateSchemas();
    const third = await constraintDef();
    const thirdRows = await rowCount();
    (third === after && thirdRows === afterRows)
      ? ok('idempotent — a third run changed neither the definition nor the rows')
      : bad('a third run changed something', `def ${third === after ? 'same' : 'CHANGED'} · rows ${afterRows} → ${thirdRows}`);
  } catch (e) {
    bad('the harness threw', (e && e.message) || String(e));
  } finally {
    // ── CLEANUP: EXACTLY THE ROWS THIS HARNESS CREATED, BY ID ───────────────
    //
    // Never "delete recent rows", never "assert the table is empty" — this runs against a
    // disposable cluster today and the discipline is the same either way. The assertion is "my
    // fixtures are gone", not "nothing is left".
    try {
      for (const id of fixtureIds) await q(`DELETE FROM ${TABLE} WHERE id = $1`, [id]);
      const mine = (await q(
        `SELECT COUNT(*)::int n FROM ${TABLE} WHERE id = ANY($1)`, [fixtureIds])).rows[0].n;
      mine === 0 ? ok(`cleanup: all ${fixtureIds.length} fixture row(s) removed`)
        : bad(`cleanup left ${mine} fixture row(s) behind`);
    } catch (e) { bad('cleanup failed', (e && e.message) || String(e)); }
    try { await pool.end(); } catch (_) { /* nothing open */ }
    try { if (db.pool && db.pool.end) await db.pool.end(); } catch (_) { /* not exported */ }
    stopTemp();
  }

  console.log('');
  if (fail) {
    console.log(`  ${pass} assertion(s) passed · ${fail} failed`);
    console.log('');
    console.log('  The pre-deploy command CANNOT be removed on this evidence.');
    process.exit(1);
  }
  console.log(`  ${pass} assertion(s) passed · 0 failed`);
  console.log('');
  console.log('  The migration chain widens the constraint on a database that starts narrow, with');
  console.log('  real rows, idempotently, and without dropping the CHECK. railway.json\'s');
  console.log('  preDeployCommand duplicates work the chain already does.');
  console.log('');
  console.log('  WHAT THIS DOES NOT ESTABLISH: the chain\'s ALTER carries no lock_timeout, which is');
  console.log('  why the standalone script was written. On production inquiry_messages that is a');
  console.log('  brief ACCESS EXCLUSIVE lock on a small table, but it is unbounded, and the');
  console.log('  standalone script remains the bounded way to apply this one constraint by hand.');
  process.exit(0);
})().catch((e) => {
  bad('unhandled', (e && e.message) || String(e));
  stopTemp();
  process.exit(1);
});
