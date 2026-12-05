// The migration ledger against the two shapes it meets in the wild.
//
//   LEDGER_TEST_DATABASE_URL=postgres://localhost/ledger_test node --test src/lib/migrate-ledger.test.js
//
// Skips without the variable. The database is dropped-and-recreated per test via a private schema,
// so it never touches anything but itself.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ensureLedger, recordInLedger, LEDGER_DDL } = require('./migrate-all');

const DB = process.env.LEDGER_TEST_DATABASE_URL;
const skip = !DB && 'set LEDGER_TEST_DATABASE_URL';

async function withSchema(fn) {
  const { Client } = require('pg');
  const c = new Client({ connectionString: DB });
  await c.connect();
  const schema = 'ledger_t_' + process.pid + '_' + Math.floor(Math.random() * 1e6);
  await c.query(`CREATE SCHEMA ${schema}`);
  await c.query(`SET search_path TO ${schema}`);
  const q = (sql, params) => c.query(sql, params);
  try { return await fn(q); } finally {
    await c.query(`DROP SCHEMA ${schema} CASCADE`);
    await c.end();
  }
}

const cols = async (q) => (await q(
  `SELECT column_name FROM information_schema.columns
    WHERE table_name = 'schema_migrations' AND table_schema = current_schema() ORDER BY 1`)).rows.map((r) => r.column_name);

test('every ledger statement is idempotent by construction', () => {
  for (const s of LEDGER_DDL) {
    assert.match(s, /IF NOT EXISTS|WHERE first_applied_at IS NULL|SET DEFAULT/, `not idempotent: ${s.slice(0, 80)}`);
  }
});

test('PRODUCTION SHAPE: an old (version, applied_at, applied_by) table is repaired and its rows kept', { skip }, async () => {
  await withSchema(async (q) => {
    // Exactly what production had on 2026-12-04, including the three hand-run rows.
    await q(`CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), applied_by TEXT)`);
    const old = [['2026-11-05.connectors.v1', '2026-11-05T22:34:21Z'], ['2026-11-06.registrations.v2', '2026-11-06T15:26:34Z'], ['2026-11-06.intake.v3', '2026-11-08T16:14:13Z']];
    for (const [v, at] of old) await q(`INSERT INTO schema_migrations (version, applied_at, applied_by) VALUES ($1, $2, 'nboda3230')`, [v, at]);

    // Before the fix this is the failure seen in production.
    const before = await recordInLedger(q, { version: 'intake', ms: 5, detail: null });
    assert.equal(before.ok, false);
    assert.match(before.error, /does not exist/);

    await ensureLedger(q);
    await ensureLedger(q);                        // twice: idempotent, no error
    assert.deepEqual(await cols(q), ['applied_at', 'applied_by', 'detail', 'first_applied_at', 'ms', 'run_count', 'version']);

    const kept = (await q(`SELECT version, applied_at, first_applied_at, run_count, applied_by FROM schema_migrations ORDER BY version`)).rows;
    assert.equal(kept.length, 3, 'the hand-run history survives');
    for (const r of kept) {
      assert.equal(r.first_applied_at.toISOString(), r.applied_at.toISOString(), 'first application backfilled from applied_at');
      assert.equal(r.run_count, 1);
      assert.equal(r.applied_by, 'nboda3230');
    }

    const after = await recordInLedger(q, { version: 'intake', ms: 5, detail: 'x' });
    assert.equal(after.ok, true, after.error);
  });
});

test('RE-RUN: applied_at moves, first_applied_at does not, run_count counts', { skip }, async () => {
  await withSchema(async (q) => {
    await ensureLedger(q);
    assert.equal((await recordInLedger(q, { version: 'step-a', ms: 1 })).ok, true);
    const first = (await q(`SELECT * FROM schema_migrations WHERE version = 'step-a'`)).rows[0];
    await q(`SELECT pg_sleep(0.02)`);
    assert.equal((await recordInLedger(q, { version: 'step-a', ms: 2 })).ok, true);
    assert.equal((await recordInLedger(q, { version: 'step-a', ms: 3 })).ok, true);
    const now = (await q(`SELECT * FROM schema_migrations WHERE version = 'step-a'`)).rows[0];
    assert.equal(now.first_applied_at.toISOString(), first.first_applied_at.toISOString());
    assert.ok(now.applied_at > first.applied_at);
    assert.equal(now.run_count, 3);
    assert.equal(now.ms, 3);
    assert.equal((await q(`SELECT count(*)::int n FROM schema_migrations`)).rows[0].n, 1, 'one row per version, never a duplicate');
  });
});

test('CLEAN DATABASE: the full shape is created in one pass', { skip }, async () => {
  await withSchema(async (q) => {
    await ensureLedger(q);
    assert.deepEqual(await cols(q), ['applied_at', 'applied_by', 'detail', 'first_applied_at', 'ms', 'run_count', 'version']);
  });
});
