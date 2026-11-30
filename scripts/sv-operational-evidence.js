#!/usr/bin/env node
// ── OPERATIONAL EVIDENCE, READ-ONLY, WITHOUT DEPLOYING THE PRODUCT ─────────
//
//   PLAYNEXA_SV_CONFIRM=yes DATABASE_URL=<the synthetic-validation database> \
//   node scripts/sv-operational-evidence.js [--json]
//
//   exit 0 = every section was readable · 1 = a section could not be read · 2 = refused
//
// Owner, 2026-11-29: *"The SV worker API is not the Command Center UI. Do not report the page as
// operationally deployed. Provide verified, read-only operational evidence covering scheduler
// health, active runs, employee lifecycle, worker availability, recovery, alerts, memory and cost.
// Do not deploy the unrestricted production server merely to expose the interface."*
//
// Both halves of that are right, and the first one is a correction I had earned: I listed
// `https://sv-worker-api-production.up.railway.app` under "Command Center" in last night's record.
// It is not. It serves `/health` and `/api/worker/*` and returns `404 not_this_service` for
// everything else. The Command Center page lives in `server.js`, which this environment
// deliberately does not run — `server.js` registers forty-five crons and constructs provider
// clients, and starting it here to render a page would import the entire production surface into
// the synthetic-validation environment to look at a dashboard.
//
// ── SO THE EVIDENCE COMES FROM THE SAME READ MODEL THE PAGE USES ──────────
//
// `src/lib/office/command-center.js snapshot()` is what the page renders. This script calls that
// function and prints it. Not a reimplementation: a second query set would drift from the page and
// the drift would be invisible, which is how a dashboard and a report come to disagree about
// whether an office is running.
//
// ── IT WRITES NOTHING ──────────────────────────────────────────────────────
//
// No INSERT, no UPDATE, no DELETE, no DDL anywhere in this file, and `sv-operational-evidence.
// test.js` asserts that against its own source. It cannot initiate an objective, advance a cycle,
// or populate memory — the owner's standing prohibition — because it has no code that writes.
//
// ── WHAT IT WILL NOT CLAIM ─────────────────────────────────────────────────
//
// Readable is not healthy. A section that is empty says so and is reported as empty; nothing here
// converts "no alerts" into "nothing is wrong" or "no runs" into "the office worked". The verdict
// at the bottom is about whether the evidence could be READ, and it says so.

'use strict';

const AS_JSON = process.argv.includes('--json');

if (String(process.env.PLAYNEXA_SV_CONFIRM) !== 'yes') {
  process.stderr.write("REFUSED  PLAYNEXA_SV_CONFIRM must be 'yes'.\n");
  process.exit(2);
}
if (String(process.env.NODE_ENV) === 'production') {
  process.stderr.write('REFUSED  NODE_ENV=production. This reads a synthetic-validation database.\n');
  process.exit(2);
}
if (!process.env.DATABASE_URL) {
  process.stderr.write('REFUSED  DATABASE_URL is not set.\n');
  process.exit(2);
}

const { query } = require('../src/lib/db');

const line = (label, value) => console.log(`  ${String(label).padEnd(26)} ${value}`);
const head = (m) => console.log(`\n  ── ${m} ──\n`);

/** Read one section, and record WHY it could not be read rather than printing nothing. */
async function section(name, fn, unreadable) {
  try { return await fn(); } catch (e) {
    unreadable.push({ section: name, error: String(e.message).slice(0, 200) });
    return null;
  }
}

(async () => {
  const unreadable = [];
  const CC = require('../src/lib/office/command-center');

  // ── THE READ MODEL THE PAGE RENDERS ─────────────────────────────────────
  const snap = await section('command-center snapshot',
    () => CC.snapshot({ query }, { limitHistory: 20 }), unreadable);

  // ── SCHEDULER HEALTH: THE HEARTBEAT, WHICH IS WRITTEN BY THE TICK ───────
  const beats = await section('scheduler heartbeats', async () => (await query(
    `SELECT name, at, detail, EXTRACT(EPOCH FROM (NOW() - at))::int AS age_seconds
       FROM office_scheduler_heartbeats ORDER BY at DESC LIMIT 10`)).rows, unreadable);

  // ── RUNS: ACTIVE, AND HOW THE RECENT ONES ENDED ─────────────────────────
  const runs = await section('agent runs', async () => (await query(
    `SELECT status, COUNT(*)::int AS n FROM agent_runs GROUP BY status ORDER BY 2 DESC`)).rows, unreadable);
  const activeRuns = await section('active runs', async () => (await query(
    `SELECT id, workflow, status, started_at,
            EXTRACT(EPOCH FROM (NOW() - started_at))::int AS age_seconds
       FROM agent_runs WHERE status IN ('running','pending') ORDER BY started_at DESC LIMIT 10`)).rows, unreadable);

  // ── EMPLOYEE LIFECYCLE: ASSIGNMENT THROUGH ACKNOWLEDGMENT ───────────────
  const tasks = await section('employee task lifecycle', async () => (await query(
    `SELECT status, COUNT(*)::int AS n FROM daily_tasks GROUP BY status ORDER BY 2 DESC`)).rows, unreadable);

  // ── WORKER AVAILABILITY AND RECOVERY ────────────────────────────────────
  const workerTasks = await section('worker tasks', async () => (await query(
    `SELECT status, COUNT(*)::int AS n FROM worker_tasks GROUP BY status ORDER BY 2 DESC`)).rows, unreadable);
  const recovery = await section('recovery', async () => (await query(
    `SELECT COUNT(*)::int AS abandoned FROM worker_tasks
      WHERE status = 'abandoned' OR status = 'needs_resolution'`)).rows[0], unreadable);

  // ── ALERTS ──────────────────────────────────────────────────────────────
  const alerts = await section('alerts', async () => (await query(
    `SELECT severity, COUNT(*)::int AS n,
            SUM(CASE WHEN resolved_at IS NULL THEN 1 ELSE 0 END)::int AS open
       FROM office_alerts GROUP BY severity ORDER BY 1`)).rows, unreadable);

  // ── ORGANIZATIONAL MEMORY ───────────────────────────────────────────────
  const memory = await section('organizational memory', async () => {
    const MEM = require('../src/lib/office/memory');
    const out = [];
    for (const t of MEM.MEMORY_TABLES) {
      const n = (await query(`SELECT COUNT(*)::int n FROM ${t}`)).rows[0].n;
      out.push({ table: t, rows: n });
    }
    return out;
  }, unreadable);

  // ── COST: WHAT THE DATABASE KNOWS, WHICH IS NOT THE BILL ────────────────
  //
  // Railway bills actual usage and a project token is refused the query that reads the workspace
  // limit, so this reports the rows the office writes about its own cost exposure and says plainly
  // that it is not the bill. `scripts/railway-dev-usage-report.js` is the measurement.
  const cost = await section('cost exposure', async () => (await query(
    `SELECT COUNT(*)::int AS rows_recorded FROM agent_runs WHERE cost_cents IS NOT NULL`)).rows[0],
  unreadable);

  if (AS_JSON) {
    process.stdout.write(`${JSON.stringify({ snapshot: snap, beats, runs, activeRuns, tasks,
      workerTasks, recovery, alerts, memory, cost, unreadable }, null, 2)}\n`);
    process.exit(unreadable.length ? 1 : 0);
  }

  console.log('');
  console.log('  SYNTHETIC-VALIDATION OPERATIONAL EVIDENCE — READ-ONLY');
  console.log('');
  console.log('  This is NOT the Command Center page. It is the same read model the page renders,');
  console.log('  printed from the database. The page lives in server.js, which this environment');
  console.log('  deliberately does not run.');

  head('scheduler health');
  if (!beats) line('heartbeats', 'UNREADABLE');
  else if (!beats.length) {
    line('heartbeats', 'none recorded yet');
    console.log('      The advancement tick writes one on every firing, including a skipped or');
    console.log('      stopped one. None means it has not fired since this database was provisioned.');
  } else {
    for (const b of beats) line(b.name, `${b.age_seconds}s ago${b.detail ? ` — ${String(b.detail).slice(0, 60)}` : ''}`);
  }

  head('runs');
  if (!runs) line('run states', 'UNREADABLE');
  else if (!runs.length) line('run states', 'no runs at all');
  else for (const r of runs) line(r.status, r.n);
  if (activeRuns && activeRuns.length) {
    for (const r of activeRuns) line(`active ${r.workflow}`, `${r.status}, ${r.age_seconds}s old`);
  } else if (activeRuns) line('active runs', 'none');

  head('employee lifecycle');
  if (!tasks) line('daily_tasks', 'UNREADABLE');
  else if (!tasks.length) line('daily_tasks', 'no tasks assigned yet');
  else for (const t of tasks) line(t.status, t.n);

  head('worker availability and recovery');
  if (snap && snap.workers) {
    for (const w of snap.workers) {
      line(w.label || w.id, `${w.status}${w.kind ? ` (${w.kind})` : ''}`
        + `${Array.isArray(w.capabilities) && w.capabilities.length
          ? ` caps: ${w.capabilities.map((c) => (c.capability ? c.capability : c)).join(', ')}`
          : ' — no declared capabilities, which is what cloud-eligible work needs'}`);
    }
  } else line('workers', 'UNREADABLE');
  if (!workerTasks) line('worker_tasks', 'UNREADABLE');
  else if (!workerTasks.length) line('worker_tasks', 'none queued');
  else for (const t of workerTasks) line(`worker task ${t.status}`, t.n);
  if (recovery) line('abandoned / unresolved', recovery.abandoned);

  head('alerts');
  if (!alerts) line('alerts', 'UNREADABLE');
  else if (!alerts.length) {
    line('alerts', 'none filed');
    console.log('      The monitor writes alerts and sends nothing. None filed is not the same as');
    console.log('      nothing being wrong — it is the monitor finding nothing to file.');
  } else for (const a of alerts) line(a.severity, `${a.n} (${a.open} open)`);

  head('organizational memory');
  if (!memory) line('memory', 'UNREADABLE');
  else for (const m of memory) line(m.table, `${m.rows} row(s)`);

  head('cost');
  line('runs with a cost recorded', cost ? cost.rows_recorded : 'UNREADABLE');
  console.log('      This is what the office recorded about itself. It is NOT the bill: Railway');
  console.log('      bills actual usage, and scripts/railway-dev-usage-report.js is the measurement.');

  if (snap && Array.isArray(snap.unreadable) && snap.unreadable.length) {
    head('sections the read model itself could not read');
    for (const u of snap.unreadable) line(u.section, u.error);
  }

  console.log('');
  if (unreadable.length) {
    console.log(`  ${unreadable.length} SECTION(S) UNREADABLE:`);
    for (const u of unreadable) console.log(`    ${u.section} — ${u.error}`);
    console.log('');
    console.log('  Unreadable is reported as unreadable. An empty report over a failed query would');
    console.log('  read exactly like a quiet office.');
  } else {
    console.log('  EVERY SECTION WAS READABLE. Readable is not the same as healthy, and');
    console.log('  an empty section means empty — not well. Cycle acceptance needs the lifecycle');
    console.log('  above to be non-empty, which happens when the scheduler initiates on its own.');
  }
  console.log('');
  process.exit(unreadable.length ? 1 : 0);
})().catch((e) => {
  process.stderr.write(`REFUSED  ${e && e.stack ? e.stack : e}\n`);
  process.exit(2);
});
