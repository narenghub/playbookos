#!/usr/bin/env node
// ── TWO HARVESTS AT ONCE MUST NOT BOTH FIT ──────────────────────────────────
//
//   node scripts/check-call-budget-concurrency.js
//
// Owner directive 2026-12-02 item 6: "Enforce the shared daily ceiling across concurrent manual
// and scheduled harvests."
//
// The ceiling it replaces was a SUM over source_sync_runs. A SUM cannot be enforced: the operator's
// manual harvest and the three-hourly scheduled one both compute the same total, both find room,
// and both proceed. Every individual run then reports itself inside budget, which is how 900/day
// quietly became 900/run and, at the three-hourly cadence, eight times the agreed number.
//
// A stub cannot show this. Two stubbed callers do not contend for a row lock, so a stub test of
// reserveCalls passes whether the SQL arbitrates or not — it would have passed against the SUM.
// This is therefore a Postgres check, and it exists because the failure is a property of the
// DATABASE, not of the JavaScript.
//
// WHAT IT ASSERTS
//   1. N concurrent reservations against a ceiling of M grant exactly M, never more.
//   2. The refusals are refusals, not errors — a spent budget is a control working.
//   3. The stored total equals the number granted, so the ledger and the grants agree.
//   4. A reservation is recorded even when the run that drew it never finishes — an interrupted
//      harvest cannot come back and spend the same allowance twice.
//   5. An unknown source_key is REFUSED rather than allowed through unmetered.
//   6. A NULL ceiling meters without capping — accounting present, limit unknown.
//
// Exit 0 pass, 1 fail, 3 not executed. The verdict is the exit code.
'use strict';

const fs = require('fs');
const { execFileSync } = require('child_process');
const { pgBinCandidates, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');

const PGPORT = 59231;
const COMPANY = 'co-budget-check';
const SOURCE = 'sam_sgs_budget_check';

let temp = null;
function startCluster() {
  const dir = pgBinCandidates()[0];
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/prpa-budget-');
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

let fail = 0;
const ok = (cond, line) => { if (!cond) fail += 1; console.log(`${cond ? 'ok   ' : 'FAIL '}${line}`); };

async function main() {
  const base = startCluster();
  if (!base) {
    console.log('SKIP  no Postgres server binaries on this machine');
    process.exit(EXIT_NOT_EXECUTED);
  }

  const { Pool } = require('pg');
  const pool = new Pool({ host: base, port: PGPORT, user: 'postgres', database: 'postgres', max: 20 });
  const q = (t, v) => pool.query(t, v);
  const S = require('../src/lib/connectors/sync-run');
  // Frozen because assertContext demands it: a plain object with a companyId is exactly what a
  // careless caller would construct, so the kernel refuses anything it did not produce.
  const ctx = Object.freeze({ companyId: COMPANY, objectiveId: null, source: 'check' });
  const deps = { query: q };

  try {
    // Only what this check needs. The real schema is verified elsewhere; building all of it here
    // would make this check fail for reasons that have nothing to do with the budget.
    await q(`CREATE TABLE companies (id TEXT PRIMARY KEY)`);
    await q(`INSERT INTO companies (id) VALUES ($1)`, [COMPANY]);
    // source_connectors comes from the REAL DDL, not a hand-written fixture. getConnector selects
    // columns a fixture would have to guess at, and a guessed fixture is a second copy of the
    // schema that drifts — this check would then be testing a table the application does not have.
    const { DDL } = require('../src/lib/connectors/schema');
    const connectorDdl = DDL.filter((s) => /CREATE TABLE IF NOT EXISTS source_connectors\b/.test(s));
    const budgetDdl = DDL.filter((s) => /source_call_budget/.test(s));
    if (connectorDdl.length !== 1 || budgetDdl.length < 2) {
      console.log(`FAIL  expected 1 source_connectors and >=2 source_call_budget statements in the `
        + `connector DDL, found ${connectorDdl.length} and ${budgetDdl.length}`);
      process.exit(1);
    }
    for (const stmt of [...connectorDdl, ...budgetDdl]) await q(stmt);

  // One helper so every fixture connector satisfies the real table's NOT NULLs and CHECKs. Writing
  // these out at four call sites is how one of them ends up subtly different from the others.
  const connector = (key, ceiling) => q(
    `INSERT INTO source_connectors
       (source_key, display_name, base_url, kind, auth_mode, access_mode, daily_call_ceiling)
     VALUES ($1, $1, 'https://example.invalid', 'procurement', 'none', 'api', $2)`,
    [key, ceiling]);


    // ── 1 & 2 & 3. CONTENTION ────────────────────────────────────────────────
    const CEILING = 20;
    const RACERS = 50;
    await connector(SOURCE, CEILING);

    // Fired together, deliberately without awaiting in sequence. Sequential calls would pass
    // against a SUM too, and prove nothing about the property this check exists for.
    const results = await Promise.all(
      Array.from({ length: RACERS }, () => S.reserveCalls(ctx, SOURCE, 1, deps)));

    const granted = results.filter((r) => r.granted).length;
    const refused = results.filter((r) => !r.granted).length;
    ok(granted === CEILING,
      `${RACERS} concurrent reservations against a ceiling of ${CEILING} granted ${granted}`);
    ok(refused === RACERS - CEILING, `the other ${refused} were refused, not errored`);
    ok(results.every((r) => r.granted || /spent/.test(r.because || '')),
      'every refusal says the budget is spent, so a reader is not sent looking for an outage');

    const stored = (await q(
      `SELECT reserved FROM source_call_budget WHERE company_id=$1 AND source_key=$2`,
      [COMPANY, SOURCE])).rows[0];
    ok(stored && stored.reserved === CEILING,
      `the ledger stores ${stored ? stored.reserved : 'no row'}, matching what was granted`);

    // ── 4. AN INTERRUPTED RUN HAS ALREADY SPENT WHAT IT DREW ─────────────────
    // There is no "release" path on purpose. Reservation is taken before the attempt, so a process
    // killed mid-harvest leaves its allowance spent. The next reservation must see that.
    const after = await S.reserveCalls(ctx, SOURCE, 1, deps);
    ok(after.granted === false,
      'allowance drawn by a run that never finished is still spent — no silent refund');

    // ── 5. NO CONNECTOR, NO REQUEST ──────────────────────────────────────────
    const unknown = await S.reserveCalls(ctx, 'a_source_nobody_registered', 1, deps);
    ok(unknown.granted === false, 'an unregistered source is refused rather than run unmetered');
    ok(/cannot be accounted for/.test(unknown.because || ''),
      'and the reason names accounting, which is the actual problem');

    // ── 6. NULL CEILING: METERED, UNCAPPED ───────────────────────────────────
    const UNCAPPED = 'uncapped_check';
    await connector(UNCAPPED, null);
    const many = await Promise.all(
      Array.from({ length: 30 }, () => S.reserveCalls(ctx, UNCAPPED, 1, deps)));
    ok(many.every((r) => r.granted), 'a NULL ceiling grants — an unknown limit is not a zero limit');
    const uncappedRow = (await q(
      `SELECT reserved FROM source_call_budget WHERE company_id=$1 AND source_key=$2`,
      [COMPANY, UNCAPPED])).rows[0];
    ok(uncappedRow && uncappedRow.reserved === 30,
      `and all 30 were still RECORDED (${uncappedRow ? uncappedRow.reserved : 'no row'}) — `
      + 'uncapped is not unmetered');

    // ── A NEGATIVE CONTROL ───────────────────────────────────────────────────
    // The check above would pass against a ceiling that is never enforced if the fixture simply
    // never filled. Prove the fixture can exhaust: a ceiling of 1 must refuse the second caller.
    const TINY = 'tiny_ceiling_check';
    await connector(TINY, 1);
    const two = await Promise.all([S.reserveCalls(ctx, TINY, 1, deps), S.reserveCalls(ctx, TINY, 1, deps)]);
    ok(two.filter((r) => r.granted).length === 1,
      'negative control: a ceiling of 1 admits exactly one of two concurrent callers');

    // A reservation bigger than the whole day cannot sneak in through the INSERT branch, which
    // has no WHERE to stop it.
    const FRESH = 'oversize_check';
    await connector(FRESH, 5);
    const oversize = await S.reserveCalls(ctx, FRESH, 9, deps);
    ok(oversize.granted === false,
      'a first-of-the-day reservation larger than the ceiling is refused, not inserted');
  } finally {
    await pool.end().catch(() => {});
    stopCluster();
  }

  console.log(fail === 0
    ? '\nPASS  the daily ceiling holds across concurrent reservations'
    : `\nFAIL  ${fail} assertion(s) failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error(`FAIL  ${e.stack || e.message}`); stopCluster(); process.exit(1); });
