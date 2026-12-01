// ── A WORKFLOW THAT STOPPED RUNNING MUST NOT READ AS HEALTHY ─────────────────
//
//   node --test src/lib/workflow-health.test.js
//
// On 2026-12-01 a well-argued claim that all 42 crons had been dead for three weeks could not be
// checked against the platform, because nothing in it recorded whether a workflow had run. `/health`
// said `{"status":"ok","db":"connected"}` throughout, correctly, about a question nobody had asked
// it. The assertions here are about the cases where silence is the dangerous answer:
//
//   · a declared workflow with NO ROW AT ALL — the shape of "it never ran once"
//   · a workflow that has never succeeded — which must not count as fresh
//   · a deliberate STOP — neither success nor failure
//   · a telemetry failure — which must never take down the work it is watching

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const H = require('./workflow-health');
const { withAlerts } = require('./cron-alerts');

/** Collects the SQL and params it was called with, and answers with `rows`. */
function fakeQuery(rows = []) {
  const calls = [];
  const q = async (sql, params) => { calls.push({ sql, params }); return { rows, rowCount: rows.length }; };
  q.calls = calls;
  return q;
}

const MIN = 60 * 1000;
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();

// ── THE CADENCE MUST BE DECLARED ────────────────────────────────────────────

test('every scheduled workflow declares how often it should succeed', () => {
  // THE FORCING FUNCTION. Staleness is meaningless without a cadence: "last success 9 hours ago" is
  // healthy for a daily briefing and three missed runs for a three-hourly harvest. A cron with no
  // declared interval would be monitored in name only — reporting its successes and never its
  // absences, which is the failure this whole file exists to prevent, reintroduced one cron at a
  // time.
  const server = fs.readFileSync(path.join(__dirname, '..', '..', 'server.js'), 'utf8');
  const names = [...server.matchAll(/withAlerts\('([a-z0-9-]+)'/g)].map((m) => m[1]);

  assert.ok(names.length >= 14, `expected the cron names to be found; got ${names.length}`);
  const undeclared = [...new Set(names)].filter((n) => H.expectedInterval(n) == null);
  assert.deepStrictEqual(undeclared, [],
    'these workflows are scheduled but declare no cadence, so they can never be reported stale');

  // AND THE DRIFT THE OTHER WAY, which bites harder than it looks. staleWorkflows reports every
  // DECLARED workflow that has no row at all, because that is the shape of "it never ran once". A
  // name left here after its cron was renamed or removed therefore reports a phantom outage for
  // ever — a permanent red line nobody can clear, which trains the reader to ignore the board.
  const scheduled = new Set(names);
  const phantom = Object.keys(H.EXPECTED_INTERVAL_MINUTES).filter((n) => !scheduled.has(n));
  assert.deepStrictEqual(phantom, [],
    'these cadences name workflows that server.js does not schedule — each would be reported as a '
    + 'permanently missing workflow');

  assert.strictEqual(Object.keys(H.EXPECTED_INTERVAL_MINUTES).length, new Set(names).size,
    'the declared set and the scheduled set must be the same set, in both directions');
});

test('a workflow that declares no cadence has unknowable staleness, not false health', async () => {
  const q = fakeQuery([{
    workflow: 'undeclared-job', expected_interval_minutes: null,
    last_success_at: null, minutes_since_success: null, consecutive_failures: 0,
    runs_total: 0, successes_total: 0, failures_total: 0, last_outcome: null,
  }]);
  const [row] = await H.healthReport(q);
  assert.strictEqual(row.stale, null,
    'null means "cannot say", which is not the same as false and must not be rendered as healthy');
});

// ── WHAT GETS WRITTEN ───────────────────────────────────────────────────────

test('a start, a success and a failure each record their own outcome', async () => {
  for (const [op, outcome] of [['recordStart', 'running'], ['recordSuccess', 'success'],
    ['recordFailure', 'failure'], ['recordStopped', 'stopped']]) {
    const q = fakeQuery();
    await H[op](q, 'sam-gov-harvest-3h', 'detail');
    assert.strictEqual(q.calls.length, 1, `${op} must write exactly once`);
    assert.match(q.calls[0].sql, new RegExp(`'${outcome}'`),
      `${op} must record last_outcome = ${outcome}`);
    assert.strictEqual(q.calls[0].params[0], 'sam-gov-harvest-3h');
    assert.strictEqual(q.calls[0].params[1], 180, 'the declared cadence travels with the write');
  }
});

test('success clears the previous error rather than leaving it beside a fresh success', async () => {
  const q = fakeQuery();
  await H.recordSuccess(q, 'sam-gov-harvest-3h');
  assert.match(q.calls[0].sql, /last_error\s+=\s+NULL/,
    'a stale error beside a fresh success is read as an ongoing fault');
  assert.match(q.calls[0].sql, /consecutive_failures\s+=\s+0/);
});

test('consecutive failures accumulate rather than being overwritten', async () => {
  const q = fakeQuery();
  await H.recordFailure(q, 'sam-gov-harvest-3h', new Error('boom'));
  assert.match(q.calls[0].sql, /consecutive_failures\s+=\s+workflow_health\.consecutive_failures \+ 1/,
    'one failure and nine in a row are different facts');
});

test('the migration adds its constraint after the table, never before', async () => {
  const q = fakeQuery();
  await H.migrateWorkflowHealth(q);
  const sqls = q.calls.map((c) => c.sql);
  const create = sqls.findIndex((s) => /CREATE TABLE IF NOT EXISTS workflow_health/.test(s));
  const alter = sqls.findIndex((s) => /ADD CONSTRAINT workflow_health_outcome_check/.test(s));
  assert.ok(create >= 0 && alter > create,
    'an ALTER before its CREATE TABLE aborts the whole statement block and surfaces as an '
    + 'unrelated missing table — src/lib/db.js carries forty lines about this exact mistake');
});

// ── STALENESS IS DERIVED, AND SILENCE IS NOT HEALTH ─────────────────────────

test('a workflow past twice its cadence is stale; one inside it is not', async () => {
  const rows = [
    { workflow: 'sam-gov-harvest-3h', expected_interval_minutes: 180,
      last_success_at: iso(100 * MIN), minutes_since_success: 100, consecutive_failures: 0,
      runs_total: 5, successes_total: 5, failures_total: 0, last_outcome: 'success' },
    { workflow: 'grants-gov-harvest-6h', expected_interval_minutes: 360,
      last_success_at: iso(5000 * MIN), minutes_since_success: 5000, consecutive_failures: 0,
      runs_total: 5, successes_total: 5, failures_total: 0, last_outcome: 'success' },
  ];
  const report = await H.healthReport(fakeQuery(rows));
  assert.strictEqual(report.find((r) => r.workflow === 'sam-gov-harvest-3h').stale, false);
  assert.strictEqual(report.find((r) => r.workflow === 'grants-gov-harvest-6h').stale, true);
});

test('a workflow that has NEVER succeeded is stale, not fresh', async () => {
  // A null last_success has nothing to measure against. Treating it as "not stale" would make a job
  // that has never once worked the healthiest row on the board.
  const [row] = await H.healthReport(fakeQuery([{
    workflow: 'sam-gov-harvest-3h', expected_interval_minutes: 180,
    last_success_at: null, minutes_since_success: null, consecutive_failures: 3,
    runs_total: 3, successes_total: 0, failures_total: 3, last_outcome: 'failure',
  }]));
  assert.strictEqual(row.neverSucceeded, true);
  assert.strictEqual(row.stale, true);
});

test('a declared workflow with NO ROW AT ALL is reported, and that is the important case', async () => {
  // Reading only the rows that exist surveys exactly the workflows that are working. A workflow
  // whose row is absent has not run since the table did — the precise shape of "every cron is
  // dead" — and it is invisible to any query that starts FROM workflow_health.
  const problems = await H.staleWorkflows(fakeQuery([
    { workflow: 'sam-gov-harvest-3h', expected_interval_minutes: 180,
      last_success_at: iso(10 * MIN), minutes_since_success: 10, consecutive_failures: 0,
      runs_total: 9, successes_total: 9, failures_total: 0, last_outcome: 'success' },
  ]));

  const names = problems.map((p) => p.workflow);
  assert.ok(!names.includes('sam-gov-harvest-3h'), 'the healthy one must not be reported');
  assert.ok(names.includes('grants-gov-harvest-6h'),
    'a declared workflow with no record at all must be reported as a problem');
  const missing = problems.find((p) => p.workflow === 'grants-gov-harvest-6h');
  assert.strictEqual(missing.noRecordAtAll, true);
  assert.strictEqual(missing.stale, true);
  assert.strictEqual(
    problems.length, Object.keys(H.EXPECTED_INTERVAL_MINUTES).length - 1,
    'every declared workflow except the one healthy row is a problem here');
});

test('a currently failing workflow is reported even while its last success is recent', async () => {
  const problems = await H.staleWorkflows(fakeQuery([{
    workflow: 'sam-gov-harvest-3h', expected_interval_minutes: 180,
    last_success_at: iso(10 * MIN), minutes_since_success: 10, consecutive_failures: 2,
    runs_total: 9, successes_total: 7, failures_total: 2, last_outcome: 'failure',
  }]));
  const row = problems.find((p) => p.workflow === 'sam-gov-harvest-3h');
  assert.ok(row, 'failing now matters even if it worked an hour ago');
  assert.strictEqual(row.consecutiveFailures, 2);
});

// ── THE WRAPPER ─────────────────────────────────────────────────────────────

function spyHealth() {
  const seen = [];
  return {
    seen,
    recordStart: async (q, n) => { seen.push(['start', n]); },
    recordSuccess: async (q, n) => { seen.push(['success', n]); },
    recordFailure: async (q, n, e) => { seen.push(['failure', n, e]); },
    recordStopped: async (q, n, r) => { seen.push(['stopped', n, r]); },
  };
}

const openSwitch = {
  checkStopped: async () => null,
  recordRefusal: () => {},
};

test('a cron that succeeds records a start and a success', async () => {
  const health = spyHealth();
  let ran = false;
  await withAlerts('sam-gov-harvest-3h', async () => { ran = true; },
    { autonomy: openSwitch, workflowHealth: health, query: fakeQuery() })();
  assert.strictEqual(ran, true);
  assert.deepStrictEqual(health.seen.map((s) => s[0]), ['start', 'success']);
});

test('a cron that throws records a failure carrying the message', async () => {
  const health = spyHealth();
  await withAlerts('sam-gov-harvest-3h', async () => { throw new Error('harvest saw ZERO records'); },
    { autonomy: openSwitch, workflowHealth: health, query: fakeQuery() })();
  assert.deepStrictEqual(health.seen.map((s) => s[0]), ['start', 'failure']);
  assert.match(health.seen[1][2], /ZERO records/,
    'the recorded error must say what went wrong, not merely that something did');
});

test('a STOP is recorded as stopped — not as a failure, and not as a success', async () => {
  const health = spyHealth();
  let ran = false;
  const stopped = {
    checkStopped: async () => ({ scope_type: 'capability', scope_key: 'email.send', reason: 'containment' }),
    recordRefusal: () => {},
  };
  await withAlerts('sam-gov-harvest-3h', async () => { ran = true; },
    { autonomy: stopped, workflowHealth: health, query: fakeQuery() })();

  assert.strictEqual(ran, false, 'the body must not run under a stop');
  assert.deepStrictEqual(health.seen.map((s) => s[0]), ['stopped'],
    'a stop is its own outcome: as a failure it alarms about a deliberate decision, as a success it '
    + 'lets a halted platform read as a running one');
  assert.match(health.seen[0][2], /capability:email\.send/,
    'the record must name which stop took effect');
});

test('a telemetry failure does not fail the work it is watching', async () => {
  // The guarantee that makes it safe to record health inside the wrapper at all. A monitor that can
  // take down the thing it watches is worse than no monitor.
  const broken = {
    recordStart: async () => { throw new Error('workflow_health does not exist'); },
    recordSuccess: async () => { throw new Error('workflow_health does not exist'); },
    recordFailure: async () => { throw new Error('workflow_health does not exist'); },
    recordStopped: async () => { throw new Error('workflow_health does not exist'); },
  };
  let ran = false;
  await assert.doesNotReject(withAlerts('sam-gov-harvest-3h', async () => { ran = true; },
    { autonomy: openSwitch, workflowHealth: broken, query: fakeQuery() }));
  assert.strictEqual(ran, true,
    'the harvest must still run on a database that has never had the monitoring table');
});

test('the health recorder sends nothing — alerting is a separate, contained concern', () => {
  const src = fs.readFileSync(path.join(__dirname, 'workflow-health.js'), 'utf8');
  for (const forbidden of ['sendOperatorAlert', 'sendCronAlert', 'messages.send', 'resend', 'nodemailer']) {
    assert.ok(!src.includes(forbidden),
      `workflow-health.js must not reach a transport (${forbidden}) — an email.send capability STOP `
      + 'is in force, and a monitor that routed around a containment control to deliver its own '
      + 'warnings would be a worse defect than the one it was reporting');
  }
});
