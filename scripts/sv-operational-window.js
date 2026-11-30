#!/usr/bin/env node
// ── WHAT HAPPENED IN ONE TIME WINDOW, READ-ONLY ────────────────────────────
//
//   PLAYNEXA_SV_CONFIRM=yes DATABASE_URL=<the synthetic-validation database> \
//   node scripts/sv-operational-window.js --since 2026-11-30T12:00:00Z [--json]
//
//   exit 0 = every requested table was readable · 1 = one was not · 2 = refused
//
// ── WHY A WINDOW, AND NOT THE TOTALS ───────────────────────────────────────
//
// `sv-operational-evidence.js` prints the read model the Command Center renders, which is almost
// all cumulative: "77 SUCCEEDED" is every run this database has ever recorded. The owner asked
// whether the office initiated ON ITS OWN at 06:00 CST this morning and carried work through a
// lifecycle — and a cumulative total cannot answer that. A counter that has not moved since
// Saturday and a counter that moved twenty times at 06:01 print the same number.
//
// So this takes a `--since` and reports only what was written after it, with timestamps and
// identifiers rather than counts, because "the scheduler fired" and "the scheduler fired and
// something happened" are different claims and only the second one is commissioning evidence.
//
// ── IT WRITES NOTHING, AND IT DOES NOT GUESS COLUMN NAMES ──────────────────
//
// No INSERT, UPDATE, DELETE or DDL. It cannot initiate an objective or advance a cycle.
//
// It also asks the database what columns exist before it reads any, which is not fastidiousness:
// two consecutive production runs of the evidence reporter were wasted on invented column names
// (`c.name` for `companies.display_name`, and five others before that). A query assembled from
// `information_schema` cannot make that mistake, and a table or column that is genuinely absent is
// reported as absent instead of throwing and taking the rest of the report down with it.
//
// ── WHAT IT WILL NOT CLAIM ─────────────────────────────────────────────────
//
// An empty window is reported as an empty window. Nothing here converts "the scheduler wrote a
// heartbeat" into "the office ran", or "no rows since 06:00" into "nothing is wrong". The verdict
// is about what was READ, and the lifecycle question is answered explicitly and separately.

'use strict';

const AS_JSON = process.argv.includes('--json');
const argv = process.argv.slice(2);
const arg = (n, d = null) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };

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

const SINCE = arg('since');
if (!SINCE || Number.isNaN(Date.parse(SINCE))) {
  process.stderr.write('REFUSED  --since <ISO timestamp> is required and must parse.\n');
  process.exit(2);
}

const { query } = require('../src/lib/db');

// Every table worth asking about, with the time column to window on and the identifying columns to
// print. Each name is checked against information_schema before use, so a wrong guess here degrades
// to "absent" rather than to a thrown query.
// The time column is a LIST of candidates, not one name, and the identifying columns are a wish
// list filtered against what exists. Both because the office schema and the older product schema
// disagree: `agent_runs` has `started_at`, the office tables have `created_at`, `worker_audit` has
// `at`, and some of the product tables have `created_at` declared as TEXT rather than TIMESTAMPTZ.
// Naming one column per table is what produced seven "absent" lines and three failed comparisons on
// the first windowed run — absent tables that were present, and present columns that were the wrong
// type for the comparison.
const SUBJECTS = [
  ['office_scheduler_heartbeats', ['at', 'created_at'], ['name', 'detail'], 40],
  ['agent_runs', ['started_at', 'created_at'], ['run_id', 'workflow', 'state', 'company_id'], 40],
  ['office_plans', ['created_at', 'at'], ['id', 'run_id', 'verdict'], 40],
  ['office_plan_steps', ['created_at', 'at'], ['id', 'step_id', 'plan_id', 'verdict'], 40],
  ['daily_tasks', ['created_at', 'assigned_date', 'date'], ['id', 'user_id', 'title', 'status'], 40],
  ['worker_tasks', ['created_at', 'enqueued_at', 'at'], ['id', 'task_id', 'state', 'kind'], 40],
  ['worker_results', ['created_at', 'completed_at', 'at'], ['task_id', 'state', 'ok'], 40],
  // Capped low on purpose: this is a five-second heartbeat, so 4,784 rows of it in one window is a
  // liveness signal and not something to read line by line.
  ['worker_audit', ['at', 'created_at'], ['worker_id', 'kind', 'event', 'detail'], 6],
  ['office_outcomes', ['created_at', 'recorded_at', 'at'], ['id', 'kind', 'outcome'], 40],
  ['office_monitor_alerts', ['created_at', 'at', 'filed_at'], ['severity', 'kind', 'company_id'], 40],
  ['office_approvals', ['created_at', 'requested_at', 'at'], ['id', 'state', 'status'], 40],
  ['office_cost_ledger', ['created_at', 'at'], ['id', 'usd', 'amount_usd'], 40],
  ['agent_memory', ['created_at', 'at'], ['id', 'kind'], 40],
  ['agent_activity_log', ['created_at', 'at'], ['id', 'action'], 20],
  ['email_log', ['created_at', 'sent_at'], ['id', 'to_email', 'subject', 'status'], 40],
  ['whatsapp_log', ['created_at', 'sent_at'], ['id', 'to_number', 'status'], 40],
  ['agent_messages', ['created_at', 'at'], ['id', 'role'], 20],
  ['performance_scores', ['created_at', 'date', 'scored_at'], ['id', 'user_id', 'score'], 40],
];

const line = (label, value) => console.log(`  ${String(label).padEnd(30)} ${value}`);
const head = (t) => { console.log(''); console.log(`  ── ${t} ──`); console.log(''); };

(async () => {
  // ── WHAT ACTUALLY EXISTS ────────────────────────────────────────────────
  // Types come back with the names, because a TEXT column holding an ISO timestamp cannot be
  // compared to a timestamptz without a cast and the error for trying ("operator does not exist:
  // text >= timestamp with time zone") looks like a broken query rather than a schema difference.
  const cols = new Map();
  const schema = await query(
    `SELECT table_name, column_name, data_type
       FROM information_schema.columns
      WHERE table_schema = 'public'`);
  for (const r of schema.rows) {
    if (!cols.has(r.table_name)) cols.set(r.table_name, new Map());
    cols.get(r.table_name).set(r.column_name, r.data_type);
  }

  const unreadable = [];
  const windows = {};
  const absent = [];

  for (const [table, timeCandidates, idCols, printLimit] of SUBJECTS) {
    const have = cols.get(table);
    if (!have) { absent.push(`${table} (no such table)`); continue; }

    const timeCol = timeCandidates.find((c) => have.has(c));
    if (!timeCol) {
      absent.push(`${table} (none of ${timeCandidates.join('/')} exists to window on)`);
      continue;
    }

    // A TEXT timestamp is cast on BOTH sides of the comparison. Casting only the parameter would
    // compare strings, which happens to sort correctly for ISO-8601 in UTC and silently does not
    // for anything else — the kind of thing that works until one row is written in another format.
    const type = have.get(timeCol);
    const isText = /char|text/.test(String(type));
    const timeExpr = isText ? `"${timeCol}"::timestamptz` : `"${timeCol}"`;

    // Only columns the table really has. A requested column that is missing is named in the output
    // rather than silently dropped, because "the state column is gone" is itself a finding.
    const present = idCols.filter((c) => have.has(c));
    const missing = idCols.filter((c) => !have.has(c));
    const select = [`${timeExpr} AS "__at"`, ...present.map((c) => `"${c}"`)].join(', ');

    try {
      const res = await query(
        `SELECT ${select} FROM "${table}" WHERE ${timeExpr} >= $1::timestamptz
          ORDER BY ${timeExpr} ASC LIMIT 200`, [SINCE]);
      const total = await query(
        `SELECT COUNT(*)::int AS n FROM "${table}" WHERE ${timeExpr} >= $1::timestamptz`, [SINCE]);
      windows[table] = {
        rows: res.rows, total: total.rows[0].n, missingColumns: missing,
        timeCol, timeType: type, printLimit,
      };
    } catch (e) {
      unreadable.push({ table, error: String(e.message).slice(0, 200) });
    }
  }

  if (AS_JSON) {
    process.stdout.write(`${JSON.stringify({ since: SINCE, windows, absent, unreadable }, null, 2)}\n`);
    process.exit(unreadable.length ? 1 : 0);
  }

  console.log('');
  console.log('  SYNTHETIC-VALIDATION OPERATING WINDOW — READ-ONLY');
  console.log('');
  console.log(`  since ${SINCE}   (now ${new Date().toISOString()})`);
  console.log('');
  console.log('  Counts here are WITHIN the window. Totals elsewhere are cumulative and cannot');
  console.log('  answer whether anything happened this morning.');

  for (const [table] of SUBJECTS) {
    const w = windows[table];
    if (!w) continue;
    head(`${table} — ${w.total} row(s) since the window opened  (by ${w.timeCol})`);
    if (w.missingColumns.length) {
      line('(columns absent)', w.missingColumns.join(', '));
    }
    if (!w.rows.length) {
      line('(nothing)', 'no rows written in this window');
      continue;
    }
    const cap = w.printLimit || 40;
    for (const r of w.rows.slice(0, cap)) {
      const at = r.__at;
      const stamp = at instanceof Date ? at.toISOString() : String(at);
      const rest = Object.entries(r).filter(([k]) => k !== '__at')
        .map(([k, v]) => `${k}=${v === null ? 'null' : String(v).slice(0, 60)}`).join('  ');
      console.log(`  ${stamp}  ${rest}`);
    }
    if (w.total > cap) line('…', `${w.total - cap} further row(s) in the window, not printed`);
  }

  if (absent.length) {
    head('not present in this database');
    for (const a of absent) line('absent', a);
    console.log('      Absent is a fact about this database, not a failure of the read. The office');
    console.log('      schema and the product schema are not the same set of tables.');
  }

  // ── THE QUESTION THE OWNER ACTUALLY ASKED ───────────────────────────────
  //
  // Stated as a separate, explicit finding rather than left for a reader to infer from counts,
  // because "the scheduler is alive" is the claim that is easiest to mistake for "the office ran".
  head('did the office initiate and carry work on its own, in this window?');

  const beats = (windows.office_scheduler_heartbeats || { total: 0 }).total;
  const runs = (windows.agent_runs || { total: 0 }).total;
  const tasks = (windows.daily_tasks || { total: 0 }).total;
  const wtasks = (windows.worker_tasks || { total: 0 }).total;
  const results = (windows.worker_results || { total: 0 }).total;
  const outcomes = (windows.office_outcomes || { total: 0 }).total;
  const memory = (windows.agent_memory || { total: 0 }).total;

  line('scheduler fired', beats ? `yes — ${beats} heartbeat(s)` : 'NO heartbeat in this window');
  line('runs started', runs ? `${runs}` : 'none');
  line('employee tasks assigned', tasks ? `${tasks}` : 'none');
  line('worker tasks queued', wtasks ? `${wtasks}` : 'none');
  line('worker results returned', results ? `${results}` : 'none');
  line('outcomes recorded', outcomes ? `${outcomes}` : 'none');
  line('memory written', memory ? `${memory}` : 'none');

  console.log('');
  if (beats && runs && (outcomes || results)) {
    console.log('  The scheduler fired, runs started and work reached a recorded result or outcome');
    console.log('  within this window, with no human action in it. That is an autonomous cycle.');
  } else if (beats && !runs) {
    console.log('  The scheduler is alive and started NO run in this window. A live scheduler is not');
    console.log('  an operating office: this is the state where every monitor is green and nothing');
    console.log('  is being done. Whatever gates initiation is the thing to look at, and it must not');
    console.log('  be worked around by starting a cycle by hand.');
  } else if (!beats) {
    console.log('  No heartbeat at all in this window. The advancement tick writes one on every');
    console.log('  firing, including a skipped or stopped one, so this means it did not fire.');
  } else {
    console.log('  Runs started and nothing reached a result or outcome in this window. The office');
    console.log('  began work and did not finish any; that is a partial cycle, not a completed one.');
  }

  console.log('');
  if (unreadable.length) {
    console.log(`  ${unreadable.length} TABLE(S) UNREADABLE:`);
    for (const u of unreadable) console.log(`    ${u.table} — ${u.error}`);
    process.exit(1);
  }
  console.log('  EVERY TABLE PRESENT IN THIS DATABASE WAS READ.');
  process.exit(0);
})().catch((e) => {
  process.stderr.write(`FAILED  ${String(e.message).slice(0, 300)}\n`);
  process.exit(1);
});
