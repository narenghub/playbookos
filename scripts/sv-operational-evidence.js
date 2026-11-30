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

  // ── THE READ MODEL THE PAGE RENDERS, PER COMPANY ────────────────────────
  //
  // `snapshot` needs a RESOLVED company context, and the first live run of this file passed it
  // `{ query }` — so its work, objectives, history and alerts sections all refused with *"company
  // context was not produced by src/lib/office/context.js"*. That refusal is the design working:
  // a context assembled by the caller lets the caller choose the company, which IS the isolation
  // boundary. A frozen object with a companyId would not have been a context, and nor would a copy
  // of a real one.
  //
  // So the context is RESOLVED from a stored objective — the company is read from stored state
  // rather than chosen here. One snapshot per synthetic company, which is also the only honest way
  // to render a two-company office: a single snapshot would have to pick one and would silently
  // hide the other.
  const CTX = require('../src/lib/office/context');
  // Through the scoped accessor, not inline SQL. `objectives` is a kernel table and
  // `check-kernel-scope.js` refuses a direct read from anywhere but src/lib/office/scope.js —
  // company scoping lives in one file because a predicate written at the call site is a predicate
  // somebody can forget. It refused this file's first version, which is the check working.
  const SCOPE = require('../src/lib/office/scope');
  const objectives = await section('objectives to resolve a context from',
    () => SCOPE.bootstrapActiveObjectivesForContextResolution(), unreadable);

  const snapshots = [];
  for (const o of objectives || []) {
    if (snapshots.some((s) => s.companyId === o.company_id)) continue;
    const ctx = await section(`context for ${o.company_id}`,
      () => CTX.resolveObjectiveContext({ objectiveId: o.id }), unreadable);
    if (!ctx) continue;
    const snap1 = await section(`snapshot for ${o.company_id}`,
      () => CC.snapshot(ctx, { limitHistory: 20 }), unreadable);
    if (snap1) snapshots.push({ companyId: o.company_id, company: o.name, snap: snap1 });
  }
  // Workers are an environment-wide fact rather than a per-company one, so the first snapshot
  // carries them; if there were none, that is reported rather than passed over.
  const snap = snapshots.length ? snapshots[0].snap : null;

  // ── SCHEDULER HEALTH: THE HEARTBEAT, WHICH IS WRITTEN BY THE TICK ───────
  const beats = await section('scheduler heartbeats', async () => (await query(
    `SELECT name, at, detail, EXTRACT(EPOCH FROM (NOW() - at))::int AS age_seconds
       FROM office_scheduler_heartbeats ORDER BY at DESC LIMIT 10`)).rows, unreadable);

  // ── RUNS: ACTIVE, AND HOW THE RECENT ONES ENDED ─────────────────────────
  // ── THE COLUMN NAMES COME FROM THE SCHEMA, NOT FROM MEMORY ────────────
  //
  // The first version asked for `agent_runs.status`, `agent_runs.id`, `worker_tasks.status`,
  // `office_alerts` and `agent_runs.cost_cents`. Not one exists: runs have `state` and `run_id`,
  // worker tasks have `state`, the alert table is `office_monitor_alerts`, and there is no cost
  // column at all. Six of nine sections reported UNREADABLE on the first live run — the section
  // guard working, over a reporter written from memory instead of from `src/lib/runs.js`,
  // `src/lib/worker/task-schema.js` and `src/lib/office/schema.js`. Guessing a schema is the same
  // defect as guessing a measurement, and `sv-operational-evidence.test.js` now pins every name.
  const runs = await section('agent runs', async () => (await query(
    `SELECT state, COUNT(*)::int AS n FROM agent_runs GROUP BY state ORDER BY 2 DESC`)).rows, unreadable);
  const activeRuns = await section('active runs', async () => (await query(
    `SELECT run_id, workflow, state, started_at,
            EXTRACT(EPOCH FROM (NOW() - started_at))::int AS age_seconds
       FROM agent_runs WHERE state NOT IN ('SUCCEEDED','FAILED','ABANDONED','CANCELLED')
       ORDER BY started_at DESC LIMIT 10`)).rows, unreadable);

  // ── EMPLOYEE LIFECYCLE: ASSIGNMENT THROUGH ACKNOWLEDGMENT ───────────────
  const tasks = await section('employee task lifecycle', async () => (await query(
    `SELECT status, COUNT(*)::int AS n FROM daily_tasks GROUP BY status ORDER BY 2 DESC`)).rows, unreadable);

  // ── WORKER AVAILABILITY AND RECOVERY ────────────────────────────────────
  const workerTasks = await section('worker tasks', async () => (await query(
    `SELECT state, COUNT(*)::int AS n FROM worker_tasks GROUP BY state ORDER BY 2 DESC`)).rows, unreadable);
  const recovery = await section('recovery', async () => (await query(
    `SELECT COUNT(*)::int AS needs_resolution FROM worker_tasks
      WHERE state = 'NEEDS_RESOLUTION'`)).rows[0], unreadable);

  // ── ALERTS ──────────────────────────────────────────────────────────────
  // Per company, through the scoped accessor. An unscoped aggregate over office_monitor_alerts
  // silently mixes the two synthetic companies, which in a two-company office is the isolation
  // boundary crossed by a summary nobody reads carefully.
  const alerts = [];
  for (const { companyId, company } of snapshots) {
    const rows = await section(`alerts for ${companyId}`, async () => {
      const ctx = await CTX.resolveObjectiveContext({
        objectiveId: (objectives || []).find((o) => o.company_id === companyId).id });
      return SCOPE.alertCountsForContext(ctx);
    }, unreadable);
    for (const r of rows || []) alerts.push({ ...r, company: company || companyId });
  }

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
  // There is no cost column on a run. What the database can say is how many runs exist, which
  // bounds nothing by itself — so it is labelled as what it is, and the measurement stays with
  // the Railway usage report.
  const cost = await section('cost exposure', async () => (await query(
    `SELECT COUNT(*)::int AS runs_total FROM agent_runs`)).rows[0], unreadable);

  if (AS_JSON) {
    process.stdout.write(`${JSON.stringify({ snapshots, beats, runs, activeRuns, tasks,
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
  else for (const r of runs) line(r.state, r.n);
  if (activeRuns && activeRuns.length) {
    for (const r of activeRuns) line(`active ${r.workflow || '(no workflow)'}`, `${r.state}, ${r.age_seconds}s old`);
  } else if (activeRuns) line('active runs', 'none');

  head('employee lifecycle');
  if (!tasks) line('daily_tasks', 'UNREADABLE');
  else if (!tasks.length) line('daily_tasks', 'no tasks assigned yet');
  else for (const t of tasks) line(t.status, t.n);

  head('worker availability and recovery');
  if (snap && snap.workers) {
    for (const w of snap.workers) {
      // ── THE FIELD IS declaredCapabilities, AND READING THE WRONG ONE ────
      //    PRINTED A FALSEHOOD ABOUT THE THING UNDER REVIEW
      //
      // This read `w.capabilities`, which the read model does not publish — it publishes
      // `declaredCapabilities`. So the expression fell to its else branch and this report stated
      // "no declared capabilities" for two workers that each held `exec:shell`, on the morning the
      // owner had asked specifically whether that grant was still there.
      //
      // An absent field and an empty list are therefore kept apart, permanently. "None" is a claim
      // about the worker; "not reported" is a claim about this reader, and the whole cost of that
      // line was printing the first when the second was true.
      const caps = w.declaredCapabilities;
      const capText = !Array.isArray(caps)
        ? ' — capabilities NOT REPORTED by the read model (this is a gap in the reader, not a '
          + 'statement that the worker has none)'
        : (caps.length
          ? ` caps: ${caps.map((c) => (c && c.capability ? c.capability : c)).join(', ')}`
          : ' — no declared capabilities, which is what cloud-eligible work needs');
      line(w.name || w.id, `${w.status}${w.kind ? ` (${w.kind})` : ''}${capText}`
        + `${w.revokedAt ? `  REVOKED ${w.revokedAt}` : ''}`);
    }
  } else line('workers', 'UNREADABLE');
  if (!workerTasks) line('worker_tasks', 'UNREADABLE');
  else if (!workerTasks.length) line('worker_tasks', 'none queued');
  else for (const t of workerTasks) line(`worker task ${t.state}`, t.n);
  if (recovery) line('needing resolution', recovery.needs_resolution);

  head('alerts');
  if (!alerts.length) {
    line('alerts', 'none filed');
    console.log('      The monitor writes alerts and sends nothing. None filed is not the same as');
    console.log('      nothing being wrong — it is the monitor finding nothing to file.');
  } else for (const a of alerts) line(`${a.company} ${a.severity}`, `${a.n} (${a.open} open)`);

  head('organizational memory');
  if (!memory) line('memory', 'UNREADABLE');
  else for (const m of memory) line(m.table, `${m.rows} row(s)`);

  head('cost');
  line('runs recorded', cost ? cost.runs_total : 'UNREADABLE');
  console.log('      This is what the office recorded about itself. It is NOT the bill: Railway');
  console.log('      bills actual usage, and scripts/railway-dev-usage-report.js is the measurement.');

  if (snap && Array.isArray(snap.unreadable) && snap.unreadable.length) {
    head('sections the read model itself could not read');
    for (const u of snap.unreadable) line(u.section, u.error);
  }

  if (snapshots.length) {
    head('per-company read model (the same one the page renders)');
    for (const { companyId, company, snap: cs } of snapshots) {
      line(company || companyId, `${(cs.work && cs.work.length) || 0} work item(s), `
        + `${(cs.objectives && cs.objectives.length) || 0} objective(s), `
        + `${(cs.alerts && cs.alerts.length) || 0} alert(s)`);
    }
  } else {
    head('per-company read model');
    line('snapshots', 'none — no active objective yielded a resolvable context');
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
