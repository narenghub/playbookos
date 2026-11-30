// ── THE EVIDENCE REPORTER WRITES NOTHING, AND SAYS WHAT IT IS NOT ──────────
//
//   node --test scripts/sv-operational-evidence.test.js
//
// Owner, 2026-11-29: *"The SV worker API is not the Command Center UI. Do not report the page as
// operationally deployed… Do not deploy the unrestricted production server merely to expose the
// interface."*
//
// Asserted against the source, because the properties are about what the file CANNOT do and a
// behavioural test cannot demonstrate the absence of a write path. CLAUDE.md's warning applies in
// reverse here: the absence of UPDATE statements is not proof of database-enforced immutability —
// but it IS proof that this script contains no write, which is the claim being made.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'sv-operational-evidence.js');
const LEX = require('./js-lex.js');
const code = LEX.blankCommentsOnly(fs.readFileSync(SCRIPT, 'utf8'));

test('it contains no write of any kind', () => {
  // Comments are blanked first, so the header's discussion of writes cannot satisfy or trip this.
  for (const re of [/\bINSERT\s+INTO\b/i, /\bUPDATE\s+\w+\s+SET\b/i, /\bDELETE\s+FROM\b/i,
    /\bDROP\s+/i, /\bALTER\s+TABLE\b/i, /\bCREATE\s+TABLE\b/i, /\bTRUNCATE\b/i]) {
    assert.doesNotMatch(code, re, `the reporter contains ${re}`);
  }
});

test('it does not require the production server or any provider client', () => {
  // Starting server.js to render a page would register forty-five crons and construct provider
  // clients in the synthetic-validation environment. The whole point is to avoid that.
  for (const re of [/require\(['"][^'"]*\.\.\/server/, /require\(['"][^'"]*mailer/,
    /require\(['"][^'"]*whatsapp/, /require\(['"][^'"]*dispatch/]) {
    assert.doesNotMatch(code, re, `the reporter requires something it must not: ${re}`);
  }
});

test('it reads the same read model the page renders, not a second query set', () => {
  // A reimplementation would drift from the page invisibly, which is how a dashboard and a report
  // come to disagree about whether an office is running.
  assert.match(code, /require\(['"]\.\.\/src\/lib\/office\/command-center['"]\)/);
  assert.match(code, /CC\.snapshot\(/);
});

test('it refuses without the deliberate marker, and refuses NODE_ENV=production', () => {
  const run = (env) => spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    timeout: 30000,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
  });
  const a = run({ DATABASE_URL: 'postgres://x/y' });
  assert.equal(a.status, 2);
  assert.match(`${a.stdout}${a.stderr}`, /PLAYNEXA_SV_CONFIRM must be 'yes'/);

  const b = run({ PLAYNEXA_SV_CONFIRM: 'yes', NODE_ENV: 'production', DATABASE_URL: 'postgres://x/y' });
  assert.equal(b.status, 2);
  assert.match(`${b.stdout}${b.stderr}`, /NODE_ENV=production/);

  const c = run({ PLAYNEXA_SV_CONFIRM: 'yes' });
  assert.equal(c.status, 2);
  assert.match(`${c.stdout}${c.stderr}`, /DATABASE_URL is not set/);
});

test('it states that it is not the Command Center page', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  assert.match(src, /NOT the Command Center page/);
  assert.match(src, /server\.js, which this environment/);
});

test('it distinguishes unreadable from empty, in its own words', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  assert.match(src, /Unreadable is reported as unreadable/);
  assert.match(src, /Readable is not the same as healthy/);
  // And an empty section must not be rendered as a pass. The three places that could have
  // converted emptiness into reassurance each say otherwise instead.
  assert.match(src, /an empty section means empty — not well/);
  assert.match(src, /None filed is not the same as/);
  assert.match(src, /none means it has not fired/i);
});

test('every section is wrapped so one failed query cannot blank the report', () => {
  // The failure mode this guards: a report whose first query throws and which then prints nothing,
  // looking exactly like a quiet office.
  const sections = (code.match(/await section\(/g) || []).length;
  assert.ok(sections >= 8, `only ${sections} sections are individually guarded`);
  assert.match(code, /unreadable\.push/);
  assert.match(code, /process\.exit\(unreadable\.length \? 1 : 0\)/);
});

test('it covers every area the owner named', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  for (const area of ['scheduler health', 'runs', 'employee lifecycle',
    'worker availability', 'recovery', 'alerts', 'organizational memory', 'cost']) {
    assert.ok(src.includes(area), `no section for ${area}`);
  }
});

test('every column and table it names exists in the schema sources', () => {
  // ── WHY THIS TEST EXISTS ─────────────────────────────────────────────────
  //
  // The first live run reported six of nine sections UNREADABLE: `agent_runs.status`,
  // `agent_runs.id`, `worker_tasks.status`, `office_alerts` and `agent_runs.cost_cents` do not
  // exist. Runs have `state` and `run_id`, worker tasks have `state`, the alert table is
  // `office_monitor_alerts`, and there is no cost column at all. I wrote the queries from memory
  // rather than from the schema, which is the same defect as writing a measurement from memory.
  //
  // The section guard caught it, which is the guard working — but it caught it on a live run
  // against the standing environment, minutes and one deploy after the mistake. Here it is free.
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const schema = [
    'src/lib/runs.js',
    'src/lib/worker/task-schema.js',
    'src/lib/office/schema.js',
    'src/lib/office/memory.js',
    // daily_tasks is created in db.js, inside a multi-statement block rather than beside the
    // office tables. Listed rather than narrowing the assertion: the point is that every name the
    // reporter uses is grounded in a source somewhere.
    'src/lib/db.js',
  ].map(read).join('\n');

  for (const table of ['agent_runs', 'worker_tasks', 'office_monitor_alerts',
    'office_scheduler_heartbeats', 'daily_tasks', 'objectives', 'companies']) {
    assert.match(schema, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`),
      `${table} is queried by the reporter and is created by no schema source read here`);
  }

  // Columns are checked PER TABLE, because a column name present on some OTHER table is exactly
  // the mistake being guarded against.
  const tableBody = (name) => {
    const i = schema.indexOf(`CREATE TABLE IF NOT EXISTS ${name} (`);
    assert.ok(i >= 0, `no definition for ${name}`);
    return schema.slice(i, i + 2000);
  };
  for (const [table, columns] of [
    ['agent_runs', ['run_id', 'workflow', 'state', 'started_at']],
    ['worker_tasks', ['state']],
    ['office_monitor_alerts', ['severity', 'resolved_at']],
    ['office_scheduler_heartbeats', ['name', 'at', 'detail']],
  ]) {
    const body = tableBody(table);
    for (const col of columns) {
      assert.match(body, new RegExp(`\\b${col}\\b`),
        `${table}.${col} is used by the reporter and is not in its definition`);
    }
  }

  // And the names that do NOT exist must not come back.
  const live = LEX.blankCommentsOnly(fs.readFileSync(SCRIPT, 'utf8'));
  for (const wrong of ['office_alerts', 'cost_cents']) {
    assert.doesNotMatch(live, new RegExp(`\\b${wrong}\\b`),
      `${wrong} does not exist and is referenced again`);
  }
});

test('it resolves a company context instead of fabricating one', () => {
  // The read model refuses a context the caller assembled, deliberately: choosing the company IS
  // crossing the isolation boundary. The reporter must resolve one from stored state.
  assert.match(code, /resolveObjectiveContext/);
  assert.doesNotMatch(code, /contextForTests__TEST_ONLY/);
  assert.doesNotMatch(code, /companyId:\s*['"]/,
    'a literal companyId means the reporter chose a company rather than reading one');
});
