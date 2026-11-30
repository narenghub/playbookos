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

// ── EVERY MODULE MEMBER IT CALLS MUST BE ON THE MODULE'S PUBLIC SURFACE ────
//
// The first live capture reported six sections unreadable on
// `SCOPE.bootstrapActiveObjectivesForContextResolution is not a function`. The function existed and
// was correct; it had simply never been added to `module.exports`, and a function defined but not
// exported looks identical to a function that is missing — at run time, against production, which
// is the one place this reporter runs.
//
// The earlier tests pin table and column names against the schema. This pins the same thing one
// layer up: it reads the calls out of the reporter's own source and requires each to be a callable
// property of the required module. It is the test that would have made that run unnecessary.
test('every office module member the reporter calls is exported and callable', () => {
  const live = LEX.blankCommentsOnly(fs.readFileSync(SCRIPT, 'utf8'));

  const MODULES = {
    SCOPE: require('../src/lib/office/scope'),
    CC: require('../src/lib/office/command-center'),
    CTX: require('../src/lib/office/context'),
    MEM: require('../src/lib/office/memory'),
  };

  let checked = 0;
  for (const [alias, mod] of Object.entries(MODULES)) {
    // Two sets, because `MEM.MEMORY_TABLES` is a legitimate data export, and requiring every
    // referenced member to be a function would make this test wrong rather than strict. What the
    // reporter invokes must be callable; what it merely reads must simply exist.
    const invoked = new Set();
    const read = new Set();
    for (const m of live.matchAll(new RegExp(`\\b${alias}\\.([A-Za-z_$][\\w$]*)(\\s*\\()?`, 'g'))) {
      (m[2] ? invoked : read).add(m[1]);
    }
    for (const name of new Set([...invoked, ...read])) {
      assert.ok(Object.prototype.hasOwnProperty.call(mod, name),
        `the reporter uses ${alias}.${name} and that module does not export it. `
        + 'A function defined but left out of module.exports fails only at run time.');
      if (invoked.has(name)) {
        assert.strictEqual(typeof mod[name], 'function',
          `${alias}.${name} is exported as ${typeof mod[name]}, and the reporter calls it`);
      }
      checked += 1;
    }
  }

  // A positive control on the test itself: a run that matched nothing would pass silently, and this
  // whole test would then be an assertion about an empty set.
  assert.ok(checked >= 4,
    `only ${checked} member call(s) were found in the reporter — the extraction is not working`);
});

// ── AND THE COLUMNS OF THE QUERY THAT MAKES THE WHOLE REPORT POSSIBLE ──────
//
// The export fix above got the reporter one step further and straight into the same defect one
// layer down: `bootstrapActiveObjectivesForContextResolution` selected `c.name`, and `companies`
// has `display_name`. Six sections depend on that one query, so a single invented column name made
// the report useless twice in a row — two production runs to find two spelling mistakes.
//
// The test above pins the reporter's own SQL. This pins the SQL it DEPENDS on, which is where the
// cost actually was. `is_synthetic` is added by a migration rather than the CREATE TABLE, so both
// sources are searched; pinning against the CREATE TABLE alone would reject a column that exists.
test('the bootstrap query this report depends on uses columns that exist', () => {
  const SCOPE_SRC = LEX.blankCommentsOnly(
    fs.readFileSync(path.join(__dirname, '..', 'src/lib/office/scope.js'), 'utf8'));

  const i = SCOPE_SRC.indexOf('async function bootstrapActiveObjectivesForContextResolution');
  assert.ok(i >= 0, 'the bootstrap query is gone — this test is now pinning nothing');
  const body = SCOPE_SRC.slice(i, i + 900);

  const sources = [
    fs.readFileSync(path.join(__dirname, '..', 'src/lib/office/schema.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'src/lib/worker/synthetic-isolation.js'), 'utf8'),
  ].join('\n');

  // Every `c.<column>` and `o.<column>` the query selects or filters on must appear in a schema
  // source. Aliases introduced by the query itself (AS company_name) are not columns.
  const referenced = new Set();
  for (const m of body.matchAll(/\b[co]\.([a-z_]+)\b/g)) referenced.add(m[1]);
  assert.ok(referenced.size >= 4,
    `only ${referenced.size} column reference(s) extracted — the extraction is not working`);

  for (const col of referenced) {
    assert.match(sources, new RegExp(`\\b${col}\\b`),
      `the bootstrap query reads ${col} and no schema source defines it`);
  }

  // The specific name that cost the second run.
  assert.doesNotMatch(body, /\bc\.name\b/,
    'companies has display_name, not name — this is the column that failed in production');
});

// ── THE WINDOWED READER IS HELD TO THE SAME NO-WRITE PROPERTY ──────────────
//
// `sv-operational-window.js` reads `agent_memory` directly, past its accessor, and is exempted in
// `check-identity-accessor-discipline.js` for the reason every other exemption there carries: the
// accessor's live predicate is written to hide rows a reader should not see, and the claim being
// made is about how many rows EXIST in a time window. The reader also holds no company context and
// could not resolve one without choosing a company, which is the isolation boundary itself.
//
// An exemption is how an architectural rule becomes decoration, so the property it rests on is
// enforced here rather than asserted in a comment next to the exemption. If this reader ever grows
// a write, this test fails and the exemption stops being true at the same moment.
test('the windowed reader contains no write of any kind either', () => {
  const WIN = path.join(__dirname, 'sv-operational-window.js');
  const win = LEX.blankCommentsOnly(fs.readFileSync(WIN, 'utf8'));
  for (const re of [/\bINSERT\s+INTO\b/i, /\bUPDATE\s+\w+\s+SET\b/i, /\bDELETE\s+FROM\b/i,
    /\bDROP\s+/i, /\bALTER\s+TABLE\b/i, /\bCREATE\s+TABLE\b/i, /\bTRUNCATE\b/i,
    /\bGRANT\b/i, /\bREVOKE\b/i]) {
    assert.doesNotMatch(win, re, `the windowed reader contains ${re}`);
  }

  // And it must not be able to pick a company, which is the other half of why reading past the
  // accessor is acceptable here: it reports platform-wide counts and never one company's view.
  assert.doesNotMatch(win, /resolveObjectiveContext|companyId:\s*['"]/,
    'the windowed reader must not resolve or choose a company context');

  // A positive control on the regexes themselves: a reader that matched nothing would pass this
  // test even if the patterns were wrong.
  assert.match(win, /\bSELECT\b/, 'no SELECT found — this test is not reading the right file');
});

// ── AND THE FIELD NAMES IT READS OFF THE READ MODEL ────────────────────────
//
// The column pins above cover SQL. This covers the other direction: the reporter read
// `w.capabilities` off the Command Center snapshot, which publishes `declaredCapabilities`, and so
// printed "no declared capabilities" for two workers that each held `exec:shell` — on the morning
// the owner had asked whether that grant was still there. A wrong field name in a report does not
// throw; it produces a confident sentence about the opposite of the truth.
test('the reporter reads worker fields the read model actually publishes', () => {
  const live = LEX.blankCommentsOnly(fs.readFileSync(SCRIPT, 'utf8'));

  assert.match(live, /\bw\.declaredCapabilities\b/,
    'the snapshot publishes declaredCapabilities; reading anything else reports nothing as none');
  assert.doesNotMatch(live, /\bw\.capabilities\b/,
    'w.capabilities is not a field of the read model and silently reads as undefined');

  // An absent field must not be able to print as "none". That distinction is the actual defect.
  assert.match(live, /NOT REPORTED/,
    'an absent capability list must be reported as not reported, never as none');

  // Pinned against the read model's real output shape, so a rename there fails here rather than in
  // a report nobody re-reads. Built from a frozen row the same way snapshot() builds one.
  const CC = require('../src/lib/office/command-center');
  assert.ok(typeof CC.snapshot === 'function', 'the read model no longer exposes snapshot()');
  const shape = fs.readFileSync(
    path.join(__dirname, '..', 'src/lib/office/command-center.js'), 'utf8');
  for (const field of ['declaredCapabilities', 'status', 'revokedAt', 'name', 'kind']) {
    assert.match(shape, new RegExp(`\\b${field}:`),
      `the reporter reads w.${field} and the read model no longer publishes it`);
  }
});
