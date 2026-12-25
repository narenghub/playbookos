#!/usr/bin/env node
/*
 * check-migration-upgrade-db.js — fresh AND upgrade, both run by the real chain.
 *
 * A fresh-database check proves only that the chain builds something from
 * nothing. A deploy does not do that: it runs the new chain against a database
 * the OLD chain built. The two can disagree — CREATE TABLE IF NOT EXISTS is a
 * no-op on a table that already exists, so a step that adds a column inside a
 * CREATE TABLE silently does nothing on an upgrade, and the failure appears
 * later as a missing column in production.
 *
 * So this exercises both, against the REAL deployed baseline rather than a
 * simulation of it: a git worktree at the deployed commit provides the old
 * chain, which builds the database; then HEAD's chain upgrades it.
 *
 * Nothing is invoked by hand. If a migration is not wired into the chain, it
 * does not happen here, which is the whole point.
 *
 * Exit: 0 all passed · 1 a failure · 3 nothing executed.
 */
'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DISPOSABLE = require('./lib/pg-disposable');

// The commit currently serving production. Deliberately a literal: the point is
// to upgrade from what is DEPLOYED, not from whatever the branch happens to
// have as a parent.
const BASELINE = process.env.UPGRADE_BASELINE_SHA || '0cbe97dc8423bed3eeec4e607a910ca8182edf41';

let pass = 0, fail = 0, executed = 0;
const ok = (c, m) => { executed++; if (c) { pass++; console.log(`  ok    ${m}`); } else { fail++; console.log(`  FAIL  ${m}`); } };

const REPO = path.join(__dirname, '..');

// The objects this release adds. Checked by NAME against information_schema,
// because "the chain exited 0" says nothing about what it built.
const EXPECTED = [
  ['table', 'inquiry_supervised_grants', null],
  ['column', 'inquiry_supervised_grants', 'approved_by'],
  ['column', 'inquiry_supervised_grants', 'approved_at'],
  ['column', 'orders', 'inquiry_id'],
  ['column', 'orders', 'quote_id'],
  ['table', 'quote_dispatches', null],
  ['table', 'order_reconciliations', null],
];

async function present(query, kind, table, column) {
  if (kind === 'table') {
    const r = await query(
      `SELECT COUNT(*)::int n FROM information_schema.tables WHERE table_name = $1`, [table]);
    return r.rows[0].n === 1;
  }
  const r = await query(
    `SELECT COUNT(*)::int n FROM information_schema.columns
      WHERE table_name = $1 AND column_name = $2`, [table, column]);
  return r.rows[0].n === 1;
}

(async () => {
  let cluster, worktree;
  try { cluster = await DISPOSABLE.create({ label: 'migration-upgrade' }); }
  catch (e) {
    console.log(`  --    no disposable Postgres: ${e.message}`);
    console.log('  --    NOT EXECUTED — this is not a pass.');
    process.exit(3);
  }

  process.env.DATABASE_URL = cluster.url;
  process.env.MIGRATION_DATABASE_URL = cluster.url;
  process.env.ADMIN_EMAIL = 'fixture-admin@fixture.invalid';
  process.env.ADMIN_PASSWORD = require('node:crypto').randomBytes(24).toString('hex');
  process.env.JWT_SECRET = process.env.JWT_SECRET || require('node:crypto').randomBytes(32).toString('hex');

  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: cluster.url });
  const query = (sql, params) => pool.query(sql, params);

  try {
    // ── PART 1 — THE BASELINE CHAIN BUILDS THE DATABASE ──────────────────────
    //
    // A worktree at the deployed commit, so the old chain is the real old chain
    // and not this one with steps removed.
    worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-baseline-'));
    let haveBaseline = true;
    try {
      execFileSync('git', ['worktree', 'add', '--detach', worktree, BASELINE],
        { cwd: REPO, stdio: 'pipe' });
    } catch (e) {
      haveBaseline = false;
      console.log(`  --    cannot create a worktree at ${BASELINE.slice(0, 12)}: ${String(e.stderr || e.message).trim().slice(0, 120)}`);
    }
    ok(haveBaseline, `a worktree at the DEPLOYED baseline ${BASELINE.slice(0, 12)} is available`);
    if (!haveBaseline) throw new Error('no baseline worktree: the upgrade half cannot be rehearsed honestly');

    // node_modules is not in the worktree; point it at the repo's.
    const nmLink = path.join(worktree, 'node_modules');
    if (!fs.existsSync(nmLink)) fs.symlinkSync(path.join(REPO, 'node_modules'), nmLink, 'dir');

    // Run the BASELINE chain in its own process, so its require graph is its own.
    const runChain = (cwd) => {
      const out = execFileSync(process.execPath, ['-e', `
        (async () => {
          const { Pool } = require('pg');
          const pool = new Pool({ connectionString: process.env.DATABASE_URL });
          const q = (s, p) => pool.query(s, p);
          const { runAll, SCHEMA_STEPS } = require('${'${cwd}'}/src/lib/migrate-all');
          const r = await runAll(q, { seeds: false, log: () => {} });
          await pool.end();
          process.stdout.write('\\n__CHAIN__' + JSON.stringify({ ok: r.ok, steps: (r.steps||[]).length, declared: SCHEMA_STEPS.length, failed: (r.failed||[]).map(f => f.name) }));
        })().catch(e => { process.stdout.write('\\n__CHAIN__' + JSON.stringify({ ok: false, error: e.message })); });
      `.replace('${cwd}', cwd)], { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
      // The chain logs to stdout, so the result is tagged and extracted rather
      // than assumed to be the whole of it.
      const text = out.toString();
      const marked = text.split('__CHAIN__').pop();
      try { return JSON.parse(marked); }
      catch (e) { return { ok: false, error: `unparseable chain result: ${marked.slice(0, 160)}` }; }
    };

    const base = runChain(worktree);
    ok(base.ok === true, `BASELINE: the deployed chain applies cleanly (${base.declared} declared steps)${base.error ? ' — ' + base.error : ''}`);

    // Nothing from this release may exist yet. If it does, the baseline is not
    // the baseline and the upgrade half would prove nothing.
    const absentAtBaseline = [];
    for (const [kind, table, column] of EXPECTED) {
      if (await present(query, kind, table, column)) absentAtBaseline.push(`${table}${column ? '.' + column : ''}`);
    }
    ok(absentAtBaseline.length === 0,
      `BASELINE: none of this release's objects exist yet (${absentAtBaseline.join(', ') || 'none present'})`);

    // Put a row in a table the upgrade touches, so an upgrade that silently
    // recreates rather than alters is caught by the data going missing.
    await query(
      `INSERT INTO orders (id, order_date, amount, buyer_type, product_category, status, notes)
       VALUES ('UPGRADE-CANARY', NOW(), 1234.56, 'research', 'FIXTURE', 'paid', 'baseline canary row')`);
    const canaryBefore = (await query(`SELECT amount, notes FROM orders WHERE id='UPGRADE-CANARY'`)).rows[0];
    ok(!!canaryBefore, 'BASELINE: a canary row exists in a table the upgrade alters');

    // ── PART 2 — HEAD'S CHAIN UPGRADES THAT SAME DATABASE ────────────────────
    const up = runChain(REPO);
    ok(up.ok === true, `UPGRADE: HEAD's chain applies to the baseline database (${up.declared} declared steps)${up.error ? ' — ' + up.error : ''}`);
    ok(up.declared === base.declared + 1 || up.declared > base.declared,
      `UPGRADE: and it declares more steps than the baseline (${base.declared} -> ${up.declared})`);

    const missing = [];
    for (const [kind, table, column] of EXPECTED) {
      if (!(await present(query, kind, table, column))) missing.push(`${table}${column ? '.' + column : ''}`);
    }
    ok(missing.length === 0,
      `UPGRADE: every object this release adds is now present (missing: ${missing.join(', ') || 'none'})`);

    const canaryAfter = (await query(`SELECT amount, notes FROM orders WHERE id='UPGRADE-CANARY'`)).rows[0];
    ok(canaryAfter && Number(canaryAfter.amount) === Number(canaryBefore.amount) && canaryAfter.notes === canaryBefore.notes,
      'UPGRADE: the canary row survived unchanged — the upgrade altered, it did not recreate');

    // ── PART 3 — IDEMPOTENCE ─────────────────────────────────────────────────
    // A deploy re-runs the chain every time the container starts.
    const again = runChain(REPO);
    ok(again.ok === true, `IDEMPOTENT: re-running HEAD's chain on the upgraded database succeeds${again.error ? ' — ' + again.error : ''}`);
    const stillThere = [];
    for (const [kind, table, column] of EXPECTED) {
      if (!(await present(query, kind, table, column))) stillThere.push(`${table}${column ? '.' + column : ''}`);
    }
    ok(stillThere.length === 0, `IDEMPOTENT: and everything is still present (missing: ${stillThere.join(', ') || 'none'})`);
    const canaryFinal = (await query(`SELECT amount FROM orders WHERE id='UPGRADE-CANARY'`)).rows[0];
    ok(canaryFinal && Number(canaryFinal.amount) === Number(canaryBefore.amount),
      'IDEMPOTENT: the canary row is still there after a second run');

    // ── PART 3b — THE SINGLE-PARTY TABLE, UPGRADED ───────────────────────────
    //
    // The specific trap this step was written against. A database that ran the
    // pre-2026-12-25 grant migration has the table WITHOUT approved_by, and
    // CREATE TABLE IF NOT EXISTS will not touch it. Simulate exactly that shape
    // and upgrade it.
    let legacy = null;
    try { legacy = await DISPOSABLE.create({ label: 'migration-legacy-grant' }); } catch (_) { legacy = null; }
    ok(!!legacy, 'LEGACY: a third disposable database is available');
    if (legacy) {
      const lPool = new Pool({ connectionString: legacy.url });
      const lQuery = (sql, params) => lPool.query(sql, params);
      try {
        const savedUrl = process.env.DATABASE_URL;
        process.env.DATABASE_URL = legacy.url;
        process.env.MIGRATION_DATABASE_URL = legacy.url;
        const b = runChain(worktree);                       // baseline chain
        ok(b.ok === true, `LEGACY: the baseline chain applies${b.error ? ' — ' + b.error : ''}`);
        // The single-party shape, as the old migration left it.
        await lQuery(`
          CREATE TABLE inquiry_supervised_grants (
            id TEXT PRIMARY KEY, nonce TEXT NOT NULL, company_id TEXT NOT NULL,
            objective_id TEXT NOT NULL, inquiry_id TEXT NOT NULL, action TEXT NOT NULL,
            payload_hash TEXT NOT NULL, granted_by TEXT NOT NULL,
            granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), expires_at TIMESTAMPTZ NOT NULL,
            consumed_at TIMESTAMPTZ, consumed_run TEXT, revoked_at TIMESTAMPTZ, revoked_by TEXT
          )`);
        await lQuery(
          `INSERT INTO inquiry_supervised_grants
             (id, nonce, company_id, objective_id, inquiry_id, action, payload_hash, granted_by, expires_at)
           VALUES ('legacy-grant','n','c','o','i','prepare_draft','h','someone@fixture.invalid', NOW() + INTERVAL '1 hour')`);
        ok(!(await present(lQuery, 'column', 'inquiry_supervised_grants', 'approved_by')),
          'LEGACY: the single-party table has no approved_by, as the old migration left it');

        const lu = runChain(REPO);                          // HEAD's chain
        process.env.DATABASE_URL = savedUrl;
        process.env.MIGRATION_DATABASE_URL = savedUrl;
        ok(lu.ok === true, `LEGACY: HEAD's chain applies over it${lu.error ? ' — ' + lu.error : ''}`);
        ok(await present(lQuery, 'column', 'inquiry_supervised_grants', 'approved_by'),
          'LEGACY — THE TRAP: approved_by was ADDED to the existing table, not skipped by CREATE TABLE IF NOT EXISTS');
        ok(await present(lQuery, 'column', 'inquiry_supervised_grants', 'approved_at'),
          'LEGACY: and approved_at too');
        const kept = (await lQuery(`SELECT granted_by, approved_by FROM inquiry_supervised_grants WHERE id='legacy-grant'`)).rows[0];
        ok(kept && kept.granted_by === 'someone@fixture.invalid' && kept.approved_by === null,
          'LEGACY: the pre-existing row survived, and is NULL-approved — so it cannot be claimed until a second human approves it');
      } finally {
        await lPool.end().catch(() => {});
        try { legacy.destroy(); } catch (_) { /* best effort */ }
      }
    }

    // ── PART 4 — THE UPGRADED SHAPE IS THE FRESH SHAPE ───────────────────────
    // The classic upgrade bug is a column that exists fresh and not on upgrade.
    // Compare the two column sets for the tables this release touches.
    const shapeOf = async (q, table) => (await q(
      `SELECT column_name, data_type FROM information_schema.columns
        WHERE table_name = $1 ORDER BY column_name`, [table])).rows
      .map(r => `${r.column_name}:${r.data_type}`).join(',');

    const upgradedShapes = {};
    for (const t of ['inquiry_supervised_grants', 'orders', 'quote_dispatches', 'order_reconciliations']) {
      upgradedShapes[t] = await shapeOf(query, t);
    }

    let fresh;
    try { fresh = await DISPOSABLE.create({ label: 'migration-fresh' }); }
    catch (e) { fresh = null; }
    ok(!!fresh, 'FRESH: a second disposable database is available for the comparison');
    if (fresh) {
      const freshPool = new Pool({ connectionString: fresh.url });
      const freshQuery = (s, p) => freshPool.query(s, p);
      try {
        const savedUrl = process.env.DATABASE_URL;
        process.env.DATABASE_URL = fresh.url;
        process.env.MIGRATION_DATABASE_URL = fresh.url;
        const f = runChain(REPO);
        process.env.DATABASE_URL = savedUrl;
        process.env.MIGRATION_DATABASE_URL = savedUrl;
        ok(f.ok === true, `FRESH: HEAD's chain builds a database from nothing${f.error ? ' — ' + f.error : ''}`);

        const diffs = [];
        for (const t of Object.keys(upgradedShapes)) {
          const freshShape = await shapeOf(freshQuery, t);
          if (freshShape !== upgradedShapes[t]) diffs.push(t);
        }
        ok(diffs.length === 0,
          `FRESH vs UPGRADED: identical column shapes for every table this release touches (differing: ${diffs.join(', ') || 'none'})`);
      } finally {
        await freshPool.end().catch(() => {});
        try { fresh.destroy(); } catch (_) { /* best effort */ }
      }
    }

    // ── PART 5 — THE ROLLBACKS ARE ACTUALLY THE INVERSE ──────────────────────
    //
    // A documented rollback nobody runs is a sentence, not a rollback. Run both
    // against the upgraded database and assert the schema returns to the
    // baseline shape — and, for orders, that the CANARY ROW SURVIVES, because a
    // rollback that drops the table to undo a column change is a loss, not an
    // undo.
    const rollbackOrder = [
      ['supervised inquiry grants', require('../src/lib/office/supervised-inquiry').ROLLBACK],
      ['quotation-order lineage', require('../src/lib/commercial/lineage').ROLLBACK],
    ];
    let rollbackOk = true;
    let rollbackErr = null;
    for (const [name, stmts] of rollbackOrder) {
      for (const sql of stmts) {
        try { await query(sql); }
        catch (e) { rollbackOk = false; rollbackErr = `${name}: ${sql.slice(0, 60)} — ${e.message}`; }
      }
    }
    ok(rollbackOk, `ROLLBACK: both rollbacks execute without error${rollbackErr ? ' — ' + rollbackErr : ''}`);

    const stillPresent = [];
    for (const [kind, table, column] of EXPECTED) {
      if (await present(query, kind, table, column)) stillPresent.push(`${table}${column ? '.' + column : ''}`);
    }
    ok(stillPresent.length === 0,
      `ROLLBACK: every object this release added is gone — the schema is back to the baseline shape (still present: ${stillPresent.join(', ') || 'none'})`);

    const canaryAfterRollback = (await query(`SELECT amount, notes FROM orders WHERE id='UPGRADE-CANARY'`)).rows[0];
    ok(canaryAfterRollback && Number(canaryAfterRollback.amount) === Number(canaryBefore.amount),
      'ROLLBACK: and the canary row in orders SURVIVED — the rollback dropped columns, not the table');

    // And the chain can be re-applied over a rolled-back database.
    const reapply = runChain(REPO);
    ok(reapply.ok === true, `ROLLBACK: the chain re-applies after a rollback${reapply.error ? ' — ' + reapply.error : ''}`);
    const backAgain = [];
    for (const [kind, table, column] of EXPECTED) {
      if (!(await present(query, kind, table, column))) backAgain.push(`${table}${column ? '.' + column : ''}`);
    }
    ok(backAgain.length === 0, `ROLLBACK: and everything is restored (missing: ${backAgain.join(', ') || 'none'})`);

  } catch (e) {
    fail++;
    console.log(`  FAIL  the check itself threw: ${e.stack}`);
  } finally {
    await pool.end().catch(() => {});
    try { cluster.destroy(); } catch (_) { /* best effort */ }
    if (worktree) {
      try { execFileSync('git', ['worktree', 'remove', '--force', worktree], { cwd: REPO, stdio: 'pipe' }); }
      catch (_) { try { fs.rmSync(worktree, { recursive: true, force: true }); } catch (__) { /* best effort */ } }
    }
  }

  console.log(`\n  ${executed} assertion(s): ${pass} passed · ${fail} failed`);
  if (fail) process.exit(1);
  if (!executed) process.exit(3);
  process.exit(0);
})();
