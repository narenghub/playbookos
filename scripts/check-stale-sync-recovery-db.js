#!/usr/bin/env node
// ── RUN STATS ARE WRITTEN, AND AN ABANDONED RUN IS CLOSED WITHOUT LOSS ──────
//
//   node scripts/check-stale-sync-recovery-db.js
//
// Owner directive 2026-12-03 item 4: "Correct the records_seen reporting defect and implement safe
// stale-sync recovery without losing request accounting or audit history."
//
// Two fixes, one check, because they share a table and the risk in both is the same: a repair that
// tidies the row by throwing away what the row was for.
//
// ── THE REPORTING DEFECT ────────────────────────────────────────────────────
//
// `closeSyncRecord` never wrote records_seen or records_upserted, so every run the SAM path made
// reported 0 — including one that had just fetched 191 notices. The figure was not merely absent;
// it was CONFIDENTLY WRONG, and on 2026-12-03 it led me to start reporting a healthy harvester as
// one spending quota for nothing. A field that is silently zero is worse than a field that is
// missing, because nobody doubts a number.
//
// ── THE RECOVERY, AND THE THREE THINGS IT MUST NOT COST ─────────────────────
//
// A process that dies mid-harvest leaves `status='running'` forever. Closing those rows is easy;
// closing them without destroying evidence is the part worth testing:
//
//   calls_made      must survive — those requests really happened and really cost quota
//   the row         must survive — it is the audit record of the attempt
//   high_water_mark must NOT advance — a half-finished run must never become the resume point
//
// Exit 0 pass, 1 fail, 3 not executed. The verdict is the exit code.
'use strict';

const fs = require('fs');
const { execFileSync } = require('child_process');
const { pgBinCandidates, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');

const PGPORT = 59233;
const COMPANY = 'co-stale-check';
const SOURCE = 'sam_sgs_stale_check';

let temp = null;
function startCluster() {
  const dir = pgBinCandidates()[0];
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/prpa-stale-');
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
  const pool = new Pool({ host: base, port: PGPORT, user: 'postgres', database: 'postgres', max: 8 });
  const q = (t, v) => pool.query(t, v);
  const S = require('../src/lib/connectors/sync-run');
  const ctx = Object.freeze({ companyId: COMPANY, objectiveId: null, source: 'check' });
  const deps = { query: q };

  try {
    await q('CREATE TABLE companies (id TEXT PRIMARY KEY)');
    await q('INSERT INTO companies (id) VALUES ($1)', [COMPANY]);

    // The REAL DDL, for the reason the budget check gives: a hand-written fixture is a second copy
    // of the schema that drifts, and then the check tests a table the application does not have.
    const { DDL } = require('../src/lib/connectors/schema');
    const needed = DDL.filter((s) => /source_connectors\b|source_sync_runs\b/.test(s));
    if (!needed.some((s) => /CREATE TABLE IF NOT EXISTS source_sync_runs\b/.test(s))) {
      console.log('FAIL  the connector DDL no longer declares source_sync_runs');
      process.exit(1);
    }
    // source_sync_runs.run_id points at the REAL run ledger (agent_runs), so that table has to
    // exist for the composite tenant FK to be satisfiable. Built from its own DDL for the same
    // reason as the rest — and the FK is the control that stops a sync existing without a run.
    await require('../src/lib/runs').migrateRuns(q);
    // agent_runs gains company_id from the office schema, and the connector's composite tenant FK
    // targets (run_id, company_id) — so both statements are needed, taken from their own DDL.
    for (const stmt of require('../src/lib/office/schema').DDL) {
      if (/ALTER TABLE agent_runs .*company_id|uq_agent_runs_run_company/.test(stmt)) {
        try { await q(stmt); } catch (e) { if (!/already exists/i.test(e.message)) throw e; }
      }
    }
    for (const stmt of needed) await q(stmt);
    await q(
      `INSERT INTO source_connectors
         (source_key, display_name, base_url, kind, auth_mode, access_mode, daily_call_ceiling, activated)
       VALUES ($1,$1,'https://example.invalid','procurement','none','api',900,true)`, [SOURCE]);

    // One agent_run for every sync below to hang off, because a sync without a run is exactly
    // what the composite FK exists to prevent.
    const RUN_ID = '00000000-0000-4000-8000-00000000beef';
    await q(
      `INSERT INTO agent_runs (run_id, root_run_id, trigger, product, state, company_id)
       VALUES ($1,$1,'check','abiozen','SUCCEEDED',$2)`, [RUN_ID, COMPANY]);

    const mkRun = async (id, { minutesAgo, status = 'running', calls = 0, hwm = null }) => {
      await q(
        `INSERT INTO source_sync_runs
           (id, company_id, source_key, run_id, call_ceiling, status, calls_made, high_water_mark,
            started_at, finished_at)
         VALUES ($1,$2,$3,$8,900,$4,$5,$6,
                 NOW() - ($7 * INTERVAL '1 minute'),
                 CASE WHEN $4 = 'running' THEN NULL ELSE NOW() END)`,
        [id, COMPANY, SOURCE, status, calls, hwm, minutesAgo, RUN_ID]);
    };

    // ── 1. THE STATS ARE WRITTEN AT ALL ──────────────────────────────────────
    console.log('\n── records_seen is written ──');
    await mkRun('r-stats', { minutesAgo: 5, calls: 25 });
    const before = (await q('SELECT records_seen, records_upserted FROM source_sync_runs WHERE id=$1', ['r-stats'])).rows[0];
    ok(before.records_seen === 0, `a fresh run starts at records_seen=${before.records_seen} — the DEFAULT that was never replaced`);

    await S.recordRunStats(ctx, 'r-stats', { recordsSeen: 191, recordsUpserted: 103 }, deps);
    const after = (await q('SELECT records_seen, records_upserted, calls_made FROM source_sync_runs WHERE id=$1', ['r-stats'])).rows[0];
    ok(after.records_seen === 191, `records_seen now reads ${after.records_seen} (was 0, fetched 191)`);
    ok(after.records_upserted === 103, `records_upserted now reads ${after.records_upserted}`);
    ok(after.calls_made === 25, `calls_made untouched at ${after.calls_made} — the stats write does not disturb accounting`);

    // ── 2. GREATEST NEVER LOWERS A COUNT ─────────────────────────────────────
    // The grants path INCREMENTS these columns. If this wrote by assignment it would silently
    // undo a correct figure another writer had accumulated.
    await S.recordRunStats(ctx, 'r-stats', { recordsSeen: 7, recordsUpserted: 1 }, deps);
    const lower = (await q('SELECT records_seen, records_upserted FROM source_sync_runs WHERE id=$1', ['r-stats'])).rows[0];
    ok(lower.records_seen === 191 && lower.records_upserted === 103,
      `a smaller figure cannot lower a recorded count (still ${lower.records_seen}/${lower.records_upserted})`);

    // Garbage in must not corrupt the row.
    await S.recordRunStats(ctx, 'r-stats', { recordsSeen: NaN, recordsUpserted: -5 }, deps);
    const junk = (await q('SELECT records_seen, records_upserted FROM source_sync_runs WHERE id=$1', ['r-stats'])).rows[0];
    ok(junk.records_seen === 191 && junk.records_upserted === 103,
      'NaN and a negative are coerced to 0 and therefore cannot lower the count either');

    // ── 3. RECOVERY CLOSES A STALE RUN WITHOUT LOSING ANYTHING ───────────────
    console.log('\n── stale recovery ──');
    await mkRun('r-stale', { minutesAgo: 240, calls: 17 });
    await mkRun('r-fresh', { minutesAgo: 2, calls: 3 });
    await mkRun('r-done', { minutesAgo: 300, status: 'completed', calls: 9, hwm: '2026-12-01' });

    const dry = await S.recoverStaleRuns(ctx, { sourceKey: SOURCE, olderThanMinutes: 60, dryRun: true }, deps);
    ok(dry.candidates.length === 1 && dry.candidates[0].id === 'r-stale',
      `dry run names exactly the stale one (${dry.candidates.map((c) => c.id).join(',') || 'none'})`);
    const untouched = (await q("SELECT status FROM source_sync_runs WHERE id='r-stale'")).rows[0];
    ok(untouched.status === 'running', 'a dry run changes nothing');

    const res = await S.recoverStaleRuns(ctx, { sourceKey: SOURCE, olderThanMinutes: 60 }, deps);
    ok(res.recovered.length === 1 && res.recovered[0].id === 'r-stale',
      `recovery closed ${res.recovered.length} run(s)`);

    const rec = (await q('SELECT status, finished_at, calls_made, error_text FROM source_sync_runs WHERE id=$1', ['r-stale'])).rows[0];
    ok(rec.status === 'failed', `the abandoned run is now '${rec.status}'`);
    ok(rec.finished_at !== null, 'it has a finished_at, so it no longer reads as in flight');
    ok(rec.calls_made === 17, `REQUEST ACCOUNTING PRESERVED: calls_made still ${rec.calls_made}`);
    ok(/recovered:/.test(rec.error_text || ''), 'error_text says it was recovered, not that it failed on its own merits');

    const stillThere = (await q("SELECT count(*)::int n FROM source_sync_runs WHERE id='r-stale'")).rows[0].n;
    ok(stillThere === 1, 'AUDIT HISTORY PRESERVED: the row was closed, never deleted');

    // ── 4. THE ASYMMETRY GUARD ───────────────────────────────────────────────
    const fresh = (await q("SELECT status FROM source_sync_runs WHERE id='r-fresh'")).rows[0];
    ok(fresh.status === 'running',
      'a run started 2 minutes ago is NOT touched — closing a live harvest is the expensive mistake');

    // ── 5. THE WATERMARK MUST NOT MOVE ───────────────────────────────────────
    const wm = await S.lastWatermark(ctx, SOURCE, deps);
    ok(wm === '2026-12-01',
      `the resume point is still the COMPLETED run's watermark (${wm}) — a recovered run contributes none`);

    const recHwm = (await q("SELECT high_water_mark FROM source_sync_runs WHERE id='r-stale'")).rows[0];
    ok(recHwm.high_water_mark === null, 'and the recovered run never acquired one');

    // ── 6. IDEMPOTENT ────────────────────────────────────────────────────────
    const again = await S.recoverStaleRuns(ctx, { sourceKey: SOURCE, olderThanMinutes: 60 }, deps);
    ok(again.recovered.length === 0, 'running it twice recovers nothing the second time');

    console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}  ${fail} failure(s)`);
  } finally {
    await pool.end().catch(() => {});
    stopCluster();
  }
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.log(`FAIL ${e.stack || e.message}`); stopCluster(); process.exit(1); });
