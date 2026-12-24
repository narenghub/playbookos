// ── DID THE WORK HAPPEN? ──────────────────────────────────────────────────────
//
// `/health` returns `{"status":"ok","db":"connected"}` and has done so continuously, including
// through this morning, when a correct-looking argument from source said all 42 crons had been dead
// for three weeks. Nothing in the platform could answer the question either way, so the argument
// could not be checked against anything until somebody opened the Railway logs by hand.
//
// That is the gap this file closes. CLAUDE.md records the same shape from 2026-09-30: `/health`
// returned 200 with `db: connected` while the SPA rendered nothing, because the check measured the
// server and not the application. A server is up. A workflow runs. Those are different claims and
// only one of them is the business.
//
// ── WHY withAlerts IS THE SEAM ───────────────────────────────────────────────
//
// Every one of the 42 crons passes through withAlerts — measured, not assumed: 42 of 42
// `cron.schedule(` calls in server.js wrap their body in it, with no exceptions. The kill switch
// already lives there for exactly that reason. Recording health at the same point means a workflow
// cannot be scheduled without being observed, and a new cron cannot quietly escape monitoring.
//
// ── A MISSED RUN CANNOT REPORT ITSELF ────────────────────────────────────────
//
// This is the part that has to be designed rather than wished for. A workflow that never fires
// writes nothing: silence is indistinguishable from absence from the inside. So staleness is not
// something a workflow reports — it is something a READER derives, by comparing the clock against
// the last success and the cadence the workflow is supposed to keep.
//
// And a reader that runs as a cron shares the failure it exists to detect. If the scheduler is
// wedged, the watchdog is wedged with it, and its silence reads as health. So `staleWorkflows` is
// written to be pulled from OUTSIDE the process — by an endpoint an uptime monitor already polls —
// and may additionally be run on a schedule. The external pull is the one that survives the failure
// it is watching for; the cron is a convenience.
//
// ── WHAT THIS FILE WILL NOT DO ───────────────────────────────────────────────
//
// It does not send anything. Alerting is a separate concern with its own containment rules, and an
// `email.send` capability STOP is currently in force for good reason. A monitor that quietly routed
// around a containment control to deliver its own warnings would be a worse defect than the one it
// was reporting.

'use strict';

/**
 * How often each workflow is expected to succeed, in minutes, derived from its cron expression in
 * server.js.
 *
 * DECLARING THE CADENCE IS THE POINT. Staleness has no meaning without it: "last success was 9
 * hours ago" is healthy for a daily briefing and three missed runs for a three-hourly harvest.
 * `everyWorkflowDeclaresACadence` in the test asserts that every withAlerts name in server.js
 * appears here, so a new cron cannot be added without saying how often it should run — otherwise it
 * would be monitored in name only, reporting its successes and never its absences.
 */
// THE LONGEST NORMAL GAP BETWEEN SUCCESSES, not the nominal period. The two differ wherever a cron
// is restricted to weekdays: `0 7 * * 1-5` nominally runs daily, but Friday's success to Monday's is
// seventy-two hours, every week, with nothing wrong. Declaring 1440 for those would report four
// healthy workflows as stale every Saturday — and a monitor that cries wolf on a schedule is one
// people learn to close, which is how the next real outage gets missed.
const EXPECTED_INTERVAL_MINUTES = Object.freeze({
  // ── sub-hourly and hourly ──
  'inquiry-triage-15m': 15,                       // 3,18,33,48 * * * *
  'quarter-hourly-office-recovery': 15,           // 7,22,37,52 * * * *
  'hourly-17-sales-replies': 60,                  // 17 * * * *
  'hourly-25-cphi-reply-sync': 60,                // 25 * * * *
  'procurement-preparation-hourly': 60,           // 27 * * * *
  'hourly-45-inquiry-poll': 60,                   // 0-59/5 * * * *; a missed five minutes is not yet a fault
  'hourly-send-reconciliation': 60,               // 41 * * * *
  // The autonomous worker cycle, '20 * * * *', and its reconciliation, '50 * * * *'. Hourly is the
  // cadence even though the cycle's intent key is a BUSINESS DAY slot: most firings correctly
  // decline as duplicates and say so, so "it queued nothing" is its NORMAL state and cannot by
  // itself distinguish a healthy quiet loop from a schedule that died in December. That is the
  // whole reason a cadence is declared here rather than inferred from activity.
  //
  // BOTH ARE ENV-GATED on WORKER_CYCLE_ACTIVATED=1, and declaring them anyway is the established
  // pattern — 'commercial-discovery-daily' below is gated the same way. State the cost plainly:
  // while the gate is unset, staleWorkflows reports both as noRecordAtAll, because a declared
  // workflow with no rows is indistinguishable from one that never ran. That is accepted here for
  // the same reason it is accepted there — the alternative is a scheduled cron whose absence can
  // never be reported, which is the failure this registry exists to prevent.
  'office-worker-cycle': 60,                      // 20 * * * *
  // Runs every 2 minutes; 10 allows four consecutive misses before it is called stale, which is
  // long enough to ride out a deploy and short enough that a dead claimer is noticed in minutes
  // rather than at the next morning's report. The whole point of this worker is that execution
  // stops depending on one machine, so its own silence must be visible quickly.
  'cloud-claimer-2m': 10,                         // 0-58/2 * * * *
  'office-memory-reconcile': 60,                  // 50 * * * *
  // The employee's shift fires every third hour, so 180 is the cadence and anything past it means
  // the employee has stopped working. 180 and not 240: a stale window wider than the interval
  // cannot distinguish "one shift was missed" from "the schedule is dead", and an employee that
  // silently stopped is the failure this registry exists to surface.
  'abiozen-commercial-manager-shift': 180,        // 13 1,4,7,10,13,16,19,22 * * *
  'abiozen-demand-pipeline': 360,                 // 37 3,9,15,21 * * * (CST)
  'hourly-50-workflow-watchdog': 60,              // 50 * * * * — it monitors itself too, and its
                                                  // own absence is the one thing it cannot report
  // Added when production's C13 work merged into this candidate, and this test is what caught it:
  // a cron whose whole job is reporting OTHER jobs' missed runs had been scheduled with no cadence
  // of its own, so the one absence it could never report was its own.
  //
  // THE TWO WATCHDOGS NOW COVER EACH OTHER. heartbeat-watchdog sees a missed
  // `hourly-50-workflow-watchdog` slot; this entry lets workflow-health report heartbeat-watchdog
  // stale. That mutual cover is new, and it exists only because the merge kept BOTH sides'
  // registrations — keeping one would have left the surviving watchdog uncovered again.
  'heartbeat-watchdog': 15,                       // 11,26,41,56 * * * * — every 15m, all hours, all days

  'hourly-05-cphi-followup': 2940,                // 5 * * * 1-5 — Fri 23:05 → Mon 00:05
  // ── every few hours ──
  'sam-gov-harvest-3h': 180,                      // 20 0,3,6,9,12,15,18,21 * * *
  'grants-gov-harvest-6h': 360,                   // 40 1,7,13,19 * * *
  'biz-hours-2h-gemini-notes': 3840,              // 0 9,11,13,15,17 * * 1-5 — Fri 17:00 → Mon 09:00
  // ── daily, every day ──
  // Commercial prospect discovery, 10 5 * * *. Once a day is forced rather than chosen: the derived
  // intent key is a UTC day slot, so a second firing the same day declines as a duplicate.
  //
  // A cadence matters more here than for the harvests above, not less. Most firings of this worker
  // correctly do nothing — it reads only when the undrafted pipeline falls below its threshold — so
  // "it has not done anything" is its NORMAL state and cannot distinguish a healthy quiet worker
  // from one that stopped firing in October. Without this line that distinction does not exist.
  'commercial-discovery-daily': 1440,
  'daily-0utc-metrics-snapshot': 1440,
  'daily-12cst-product-shadow-read': 1440,
  'daily-130cst-dev-seo-ist-briefing': 1440,
  'daily-18utc-goal-divergence': 1440,
  'daily-18utc-milestone-triggers': 1440,
  'daily-18utc-performance-scoring': 1440,
  'daily-2230cst-procurement-ist-briefing': 1440,
  'daily-2cst-research-intel': 1440,
  'daily-7cst-ceo-briefing': 1440,
  'daily-8utc-github-sync': 1440,
  // Arrived with PR #12's owner-approved Gmail clean-up, and this test caught it — the SECOND
  // consecutive production merge to schedule a cron with no declared cadence (PR #11's was
  // `heartbeat-watchdog`). That is a pattern rather than a coincidence: a branch adds a cron, its
  // own tests pass, and the assertion that notices lives on the other side of the merge.
  //
  // 1440 is MEASURED, not read off "daily": `37 9 * * *` walked backwards through 40 fire times
  // with the repo's own previousFire() gives a largest gap of 1440 minutes, and the control
  // `0 8 * * *` above gives the same — which checks the method and not only the answer.
  'daily-gmail-archive-retention': 1440,
  'estatenex-daily-briefing': 1440,               // 30 6 * * * America/Chicago — a no-op until ESTATENEX_DAILY_CYCLE_ENABLED=1
  'daily-9cst-inquiry-agent': 1440,
  'nightly-23cst-research-agent': 1440,
  // ── daily, weekdays only: the Friday-to-Monday gap is normal ──
  'daily-7cst-command-center-briefing': 4320,     // 0 7 * * 1-5
  'weekday-910cst-outreach-agent': 4320,          // 10 9 * * 1-5
  'weekdays-8cst-us-team-briefing': 4320,         // 0 8 * * 1-5
  // ── weekly ──
  'weekly-fri-16cst-meet-agent': 10080,
  'weekly-mon-10cst-linkedin-content': 10080,
  'weekly-mon-11cst-meet-agent': 10080,
  'weekly-mon-620cst-research-ingest': 10080,
  'weekly-mon-7cst-data-accuracy': 10080,
  'weekly-mon-8cst-research-digest': 10080,
  'weekly-mon-8utc-goal-engine': 10080,
  'weekly-mon-8utc-growth-agent': 10080,
  'weekly-mon-8utc-seo-agent': 10080,
  'weekly-mon-930cst-email-engine': 10080,
  'weekly-mon-9cst-market-intelligence': 10080,
  'weekly-mon-9utc-revenue-intel': 10080,
  'weekly-mon-9utc-weekly-analysis': 10080,
  'weekly-sun-20cst-reorder-agent': 10080,
  'weekly-thu-9cst-procurement-followup': 10080,
  'weekly-tue-9cst-procurement-rfqs': 10080,
  'weekly-wed-10cst-reorder-agent': 10080,
});

/**
 * How much later than its cadence a workflow may succeed before it is called stale.
 *
 * Not 1.0. A three-hourly job that runs at :20 and is measured at :21 of the third hour is one
 * second late by a strict reading and perfectly healthy in fact. 2.0 means "it has missed about two
 * consecutive runs", which is a real signal rather than scheduler jitter.
 */
const STALE_FACTOR = 2.0;

const OUTCOMES = Object.freeze(['running', 'success', 'failure', 'stopped']);

async function migrateWorkflowHealth(query) {
  await query(`
    CREATE TABLE IF NOT EXISTS workflow_health (
      workflow                   TEXT PRIMARY KEY,
      expected_interval_minutes  INTEGER,
      last_started_at            TIMESTAMPTZ,
      last_success_at            TIMESTAMPTZ,
      last_failure_at            TIMESTAMPTZ,
      last_stopped_at            TIMESTAMPTZ,
      last_outcome               TEXT,
      last_error                 TEXT,
      last_detail                TEXT,
      consecutive_failures       INTEGER NOT NULL DEFAULT 0,
      -- When this workflow was last ALERTED ON, which is not when it last failed. Without it the
      -- watchdog either raises the same stale workflow every fifteen minutes until nobody reads the
      -- feed, or raises it once and never says it recovered — and recovery inferred from the
      -- absence of a new alert is exactly the silence this table exists to stop being trusted.
      alerted_at                 TIMESTAMPTZ,
      runs_total                 BIGINT  NOT NULL DEFAULT 0,
      successes_total            BIGINT  NOT NULL DEFAULT 0,
      failures_total             BIGINT  NOT NULL DEFAULT 0,
      updated_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  // Added separately and idempotently so an existing table gains the constraint without the
  // CREATE needing to have carried it — and placed AFTER the create, because an ALTER before its
  // CREATE TABLE aborts the whole statement block and surfaces as an unrelated missing table.
  await query(`ALTER TABLE workflow_health DROP CONSTRAINT IF EXISTS workflow_health_outcome_check`);
  await query(`ALTER TABLE workflow_health ADD CONSTRAINT workflow_health_outcome_check
                 CHECK (last_outcome IS NULL OR last_outcome IN ('running','success','failure','stopped'))`);
  await query(`CREATE INDEX IF NOT EXISTS workflow_health_success_idx
                 ON workflow_health (last_success_at)`);
}

/** The cadence this workflow is held to, or null when it declares none. */
function expectedInterval(workflow) {
  return Object.prototype.hasOwnProperty.call(EXPECTED_INTERVAL_MINUTES, workflow)
    ? EXPECTED_INTERVAL_MINUTES[workflow]
    : null;
}

async function recordStart(query, workflow) {
  await query(
    `INSERT INTO workflow_health (workflow, expected_interval_minutes, last_started_at,
                                  last_outcome, runs_total, updated_at)
          VALUES ($1, $2, NOW(), 'running', 1, NOW())
     ON CONFLICT (workflow) DO UPDATE
            SET last_started_at = NOW(),
                last_outcome    = 'running',
                runs_total      = workflow_health.runs_total + 1,
                -- The declared cadence is refreshed from code on every run, so changing the
                -- schedule changes the staleness threshold without a separate migration.
                expected_interval_minutes = EXCLUDED.expected_interval_minutes,
                updated_at      = NOW()`,
    [workflow, expectedInterval(workflow)]);
}

async function recordSuccess(query, workflow, detail = null) {
  await query(
    `INSERT INTO workflow_health (workflow, expected_interval_minutes, last_success_at,
                                  last_outcome, last_detail, last_error,
                                  runs_total, successes_total, consecutive_failures, updated_at)
          VALUES ($1, $2, NOW(), 'success', $3, NULL, 1, 1, 0, NOW())
     ON CONFLICT (workflow) DO UPDATE
            SET last_success_at      = NOW(),
                last_outcome         = 'success',
                last_detail          = EXCLUDED.last_detail,
                -- The error is CLEARED on success. A stale error beside a fresh success is the
                -- kind of mixed signal somebody reads as an ongoing fault.
                last_error           = NULL,
                successes_total      = workflow_health.successes_total + 1,
                consecutive_failures = 0,
                updated_at           = NOW()`,
    [workflow, expectedInterval(workflow), detail ? String(detail).slice(0, 500) : null]);
}

async function recordFailure(query, workflow, error) {
  await query(
    `INSERT INTO workflow_health (workflow, expected_interval_minutes, last_failure_at,
                                  last_outcome, last_error,
                                  runs_total, failures_total, consecutive_failures, updated_at)
          VALUES ($1, $2, NOW(), 'failure', $3, 1, 1, 1, NOW())
     ON CONFLICT (workflow) DO UPDATE
            SET last_failure_at      = NOW(),
                last_outcome         = 'failure',
                last_error           = EXCLUDED.last_error,
                failures_total       = workflow_health.failures_total + 1,
                consecutive_failures = workflow_health.consecutive_failures + 1,
                updated_at           = NOW()`,
    [workflow, expectedInterval(workflow), String(error == null ? '' : error).slice(0, 2000)]);
}

/**
 * A deliberate STOP, recorded as its own outcome.
 *
 * Neither a success nor a failure. An operator who pulled the kill switch needs to see that it took
 * effect, and a stop recorded as a failure would raise alarms about a decision somebody made on
 * purpose — while a stop recorded as a success would let a halted platform read as a running one,
 * which is precisely the confusion this file exists to end.
 */
async function recordStopped(query, workflow, reason) {
  await query(
    `INSERT INTO workflow_health (workflow, expected_interval_minutes, last_stopped_at,
                                  last_outcome, last_detail, runs_total, updated_at)
          VALUES ($1, $2, NOW(), 'stopped', $3, 1, NOW())
     ON CONFLICT (workflow) DO UPDATE
            SET last_stopped_at = NOW(),
                last_outcome    = 'stopped',
                last_detail     = EXCLUDED.last_detail,
                updated_at      = NOW()`,
    [workflow, expectedInterval(workflow), String(reason == null ? '' : reason).slice(0, 500)]);
}

/**
 * Every workflow's current state, with staleness derived here rather than stored.
 *
 * Derived, because a stored `is_stale` would be a fact about when it was last written and not about
 * now — a workflow that stopped running would keep whatever flag it last set, which is the failure
 * mode in miniature.
 */
async function healthReport(query, { now = null, staleFactor = STALE_FACTOR } = {}) {
  const { rows } = await query(
    `SELECT workflow, expected_interval_minutes, last_started_at, last_success_at, last_failure_at,
            last_stopped_at, last_outcome, last_error, last_detail, consecutive_failures,
            runs_total, successes_total, failures_total, updated_at,
            EXTRACT(EPOCH FROM (COALESCE($1::timestamptz, NOW()) - last_success_at)) / 60
              AS minutes_since_success
       FROM workflow_health
      ORDER BY workflow`, [now]);

  return rows.map((r) => {
    const interval = r.expected_interval_minutes;
    const since = r.minutes_since_success == null ? null : Number(r.minutes_since_success);
    // NEVER SUCCEEDED IS NOT FRESH. A workflow with no success on record has nothing to be
    // measured against, and treating a null as "not stale" would make a job that has never once
    // worked the healthiest row on the board.
    const neverSucceeded = r.last_success_at == null;
    const stale = interval == null
      ? null                                   // no declared cadence: staleness is unknowable
      : neverSucceeded || since > interval * staleFactor;
    return {
      workflow: r.workflow,
      expectedIntervalMinutes: interval,
      lastStartedAt: r.last_started_at,
      lastSuccessAt: r.last_success_at,
      lastFailureAt: r.last_failure_at,
      lastStoppedAt: r.last_stopped_at,
      lastOutcome: r.last_outcome,
      lastError: r.last_error,
      lastDetail: r.last_detail,
      consecutiveFailures: Number(r.consecutive_failures),
      runsTotal: Number(r.runs_total),
      successesTotal: Number(r.successes_total),
      failuresTotal: Number(r.failures_total),
      minutesSinceSuccess: since == null ? null : Math.round(since),
      neverSucceeded,
      stale,
    };
  });
}

/**
 * The workflows something is wrong with: stale, failing, or never having worked.
 *
 * A DECLARED WORKFLOW THAT HAS NO ROW AT ALL IS REPORTED TOO, and it is the most important case.
 * A workflow whose row is missing has not run since the table existed — the exact shape of "every
 * cron is dead" — and reading only the rows present would survey precisely the workflows that are
 * working and conclude that all is well.
 */
async function staleWorkflows(query, opts = {}) {
  const report = await healthReport(query, opts);
  const seen = new Set(report.map((r) => r.workflow));
  const problems = report.filter((r) => r.stale === true
    || r.lastOutcome === 'failure'
    || r.consecutiveFailures > 0);

  const missing = Object.keys(EXPECTED_INTERVAL_MINUTES)
    .filter((w) => !seen.has(w))
    .map((w) => ({
      workflow: w,
      expectedIntervalMinutes: EXPECTED_INTERVAL_MINUTES[w],
      lastOutcome: null,
      neverSucceeded: true,
      stale: true,
      noRecordAtAll: true,
      consecutiveFailures: 0,
    }));

  return [...problems, ...missing].sort((a, b) => a.workflow.localeCompare(b.workflow));
}

/** Record that this workflow has been alerted on, so it is not raised again until the cooldown. */
async function markAlerted(query, workflow) {
  await query('UPDATE workflow_health SET alerted_at = NOW() WHERE workflow = $1', [workflow]);
}

/** Clear the alert mark once a workflow is healthy again. */
async function clearAlerted(query, workflow) {
  await query('UPDATE workflow_health SET alerted_at = NULL WHERE workflow = $1', [workflow]);
}

/** Workflows currently carrying an alert mark — the set a recovery is owed to. */
async function alertedWorkflows(query) {
  const { rows } = await query(
    'SELECT workflow, alerted_at FROM workflow_health WHERE alerted_at IS NOT NULL ORDER BY workflow');
  return rows.map((r) => ({ workflow: r.workflow, alertedAt: r.alerted_at }));
}

module.exports = {
  EXPECTED_INTERVAL_MINUTES,
  markAlerted,
  clearAlerted,
  alertedWorkflows,
  STALE_FACTOR,
  OUTCOMES,
  migrateWorkflowHealth,
  expectedInterval,
  recordStart,
  recordSuccess,
  recordFailure,
  recordStopped,
  healthReport,
  staleWorkflows,
};
