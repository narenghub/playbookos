// ── THE WATCHDOG TELLS SOMEBODY, AND DOES NOT GO ROUND THE CONTAINMENT ───────
//
//   node --test src/lib/workflow-health-watchdog.test.js

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const W = require('./workflow-health-watchdog');

function harness({ problems = [], alerted = [] } = {}) {
  const sent = [];
  const marked = [];
  const cleared = [];
  return {
    sent,
    marked,
    cleared,
    query: async () => ({ rows: [] }),
    deps: {
      notify: async (n) => { sent.push(n); return 1; },
      workflowHealth: {
        staleWorkflows: async () => problems,
        alertedWorkflows: async () => alerted,
        markAlerted: async (q, w) => { marked.push(w); },
        clearAlerted: async (q, w) => { cleared.push(w); },
      },
    },
  };
}

const problem = (over = {}) => ({
  workflow: 'grants-gov-harvest-6h',
  expectedIntervalMinutes: 360,
  minutesSinceSuccess: 5000,
  consecutiveFailures: 0,
  neverSucceeded: false,
  stale: true,
  lastError: null,
  ...over,
});

const minutesAgo = (m) => new Date(Date.now() - m * 60000).toISOString();

// ── IT RAISES, ONCE ─────────────────────────────────────────────────────────

test('an unhealthy workflow is raised, and marked only after the notification is written', async () => {
  const h = harness({ problems: [problem()] });
  const r = await W.runWatchdog(h.query, { deps: h.deps });

  assert.strictEqual(h.sent.length, 1);
  assert.match(h.sent[0].title, /Workflow not running: grants-gov-harvest-6h/);
  assert.match(h.sent[0].body, /last succeeded 5000 minute\(s\) ago, expected every 360/);
  assert.deepStrictEqual(h.marked, ['grants-gov-harvest-6h']);
  assert.strictEqual(r.healthy, false);
  assert.strictEqual(r.raised.length, 1);
});

test('the same workflow is not raised again inside the cooldown', async () => {
  const h = harness({
    problems: [problem()],
    alerted: [{ workflow: 'grants-gov-harvest-6h', alertedAt: minutesAgo(30) }],
  });
  const r = await W.runWatchdog(h.query, { deps: h.deps });

  assert.strictEqual(h.sent.length, 0,
    'a stale 15-minute workflow would otherwise produce 96 notifications a day');
  assert.deepStrictEqual(r.suppressed.map((s) => s.workflow), ['grants-gov-harvest-6h']);
  assert.strictEqual(r.raised.length, 0);
});

test('past the cooldown it is raised again, because it is still broken', async () => {
  const h = harness({
    problems: [problem()],
    alerted: [{ workflow: 'grants-gov-harvest-6h', alertedAt: minutesAgo(W.COOLDOWN_MINUTES + 1) }],
  });
  await W.runWatchdog(h.query, { deps: h.deps });
  assert.strictEqual(h.sent.length, 1, 'silence must not be mistaken for resolution');
});

// ── AND IT SAYS WHEN THINGS COME BACK ───────────────────────────────────────

test('a workflow that recovered gets an explicit notification and its mark cleared', async () => {
  // THE HALF PEOPLE FORGET. Without it the reader infers recovery from the absence of further
  // alerts — the exact silence this area of the codebase exists to stop treating as good news.
  const h = harness({
    problems: [],
    alerted: [{ workflow: 'sam-gov-harvest-3h', alertedAt: minutesAgo(600) }],
  });
  const r = await W.runWatchdog(h.query, { deps: h.deps });

  assert.strictEqual(h.sent.length, 1);
  assert.match(h.sent[0].title, /Workflow recovered: sam-gov-harvest-3h/);
  assert.strictEqual(h.sent[0].severity, 'info');
  assert.deepStrictEqual(h.cleared, ['sam-gov-harvest-3h']);
  assert.deepStrictEqual(r.recovered.map((x) => x.workflow), ['sam-gov-harvest-3h']);
  assert.strictEqual(r.healthy, true);
});

test('a still-broken workflow is not reported as recovered', async () => {
  const h = harness({
    problems: [problem()],
    alerted: [{ workflow: 'grants-gov-harvest-6h', alertedAt: minutesAgo(30) }],
  });
  const r = await W.runWatchdog(h.query, { deps: h.deps });
  assert.deepStrictEqual(r.recovered, []);
  assert.deepStrictEqual(h.cleared, []);
});

// ── SEVERITY DISCRIMINATES ──────────────────────────────────────────────────

test('never having run is an error; one stale window is a warning', async () => {
  const never = harness({ problems: [problem({ noRecordAtAll: true, minutesSinceSuccess: null })] });
  await W.runWatchdog(never.query, { deps: never.deps });
  assert.strictEqual(never.sent[0].severity, 'error');
  assert.match(never.sent[0].body, /has no execution record at all/);

  const stale = harness({ problems: [problem()] });
  await W.runWatchdog(stale.query, { deps: stale.deps });
  assert.strictEqual(stale.sent[0].severity, 'warning',
    'calling every condition an error is how a feed stops being read');

  const failing = harness({
    problems: [problem({ stale: false, consecutiveFailures: 4, lastError: 'HTTP 503' })],
  });
  await W.runWatchdog(failing.query, { deps: failing.deps });
  assert.strictEqual(failing.sent[0].severity, 'error');
  assert.match(failing.sent[0].body, /HTTP 503/, 'the reader needs the actual error');
});

// ── IT MUST NOT ROUTE ROUND THE CONTAINMENT ─────────────────────────────────

test('the watchdog reaches no transport, and says so in the alert itself', async () => {
  // COMMENTS STRIPPED FIRST. The property is that no CALL reaches a transport, not that the word
  // never appears — and this file's own header explains at length why it does not call
  // sendCronAlert, which a raw-text scan reads as the violation it is documenting. A guard that
  // fails on the prose explaining it is a guard nobody can satisfy honestly; the next person deletes
  // the explanation to make it pass, and the reasoning is what was worth keeping.
  const LEX = require('../../scripts/js-lex.js');
  const src = LEX.blankCommentsOnly(
    fs.readFileSync(path.join(__dirname, 'workflow-health-watchdog.js'), 'utf8'));
  for (const forbidden of ['sendOperatorAlert', 'sendCronAlert', 'sendEmail', 'messages.send',
    'resend', 'nodemailer', 'twilio', 'whatsapp']) {
    assert.ok(!src.includes(forbidden),
      `the watchdog must not reach ${forbidden} — a capability:email.send STOP is in force, operator `
      + 'alerts are deliberately not exempt from it, and a monitor that found an exemption to '
      + 'deliver its own warnings would be a worse defect than the one it reported');
  }

  // And the notification tells the reader why no mail arrived, so its absence is not read as the
  // alert having failed.
  const h = harness({ problems: [problem()] });
  await W.runWatchdog(h.query, { deps: h.deps });
  assert.match(h.sent[0].body, /No email was sent for this alert/);
  assert.match(h.sent[0].body, /containment/);
});

test('every notification carries the kind the feed filters on', async () => {
  const h = harness({
    problems: [problem()],
    alerted: [{ workflow: 'sam-gov-harvest-3h', alertedAt: minutesAgo(600) }],
  });
  await W.runWatchdog(h.query, { deps: h.deps });
  assert.strictEqual(h.sent.length, 2, 'one raised, one recovered');
  for (const n of h.sent) {
    assert.strictEqual(n.kind, W.KIND);
    assert.strictEqual(n.product, 'playbookos');
  }
});

// ── A CLEAN RUN IS STATED, NOT INFERRED ─────────────────────────────────────

test('a healthy sweep reports that it ran and found nothing', async () => {
  // "found nothing" and "did not run" look identical from outside, and only one is good news.
  const h = harness({ problems: [], alerted: [] });
  const r = await W.runWatchdog(h.query, { deps: h.deps });
  assert.strictEqual(r.healthy, true);
  assert.strictEqual(r.problemCount, 0);
  assert.ok(r.checkedAt, 'the sweep must timestamp itself');
  assert.strictEqual(h.sent.length, 0, 'a healthy sweep is silent in the feed, not in its result');
});
