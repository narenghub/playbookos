#!/usr/bin/env node
// ── IS THE PLATFORM DOING ITS WORK? ──────────────────────────────────────────
//
//   node scripts/workflow-health-report.js            # report, exit non-zero if anything is unhealthy
//   node scripts/workflow-health-report.js --raise    # also raise/clear notifications
//
// Against production:
//   railway ssh --service playbookos 'node /app/scripts/workflow-health-report.js'
//   (--service IS NOT OPTIONAL — the linked service is Postgres, where there is no node and no /app)
//
// ── WHY THIS EXISTS WHEN THERE IS ALREADY AN HOURLY WATCHDOG ─────────────────
//
// The watchdog runs as a cron, so it shares the failure it exists to detect: if the scheduler
// wedges, the watchdog wedges with it and its silence reads as health. This script is the pull from
// OUTSIDE that process. It is the one that survives the case the in-process watchdog cannot see —
// the scheduler dying whole, which is exactly what was believed to have happened on 2026-12-01 and
// could not be checked against the platform because nothing recorded whether work had run.
//
// THE VERDICT IS THE EXIT STATUS, per CLAUDE.md. The table is diagnostics; `$?` is the answer. Do
// not pipe this through head/tail/grep and read what you see as the result.
//
//   0  every declared workflow is within its cadence
//   1  at least one is stale, failing, or has never run
//   2  the health table itself could not be read — which is NOT the same as healthy

'use strict';

require('dotenv').config();

const H = require('../src/lib/workflow-health');

const argv = process.argv.slice(2);
const RAISE = argv.includes('--raise');

const log = (s) => process.stdout.write(`${s}\n`);
const bar = (c = '─') => c.repeat(94);

function ageText(mins) {
  if (mins == null) return 'never';
  if (mins < 90) return `${Math.round(mins)}m`;
  if (mins < 60 * 48) return `${(mins / 60).toFixed(1)}h`;
  return `${(mins / 1440).toFixed(1)}d`;
}

async function main() {
  const { query } = require('../src/lib/db');

  let report;
  try {
    report = await H.healthReport(query);
  } catch (e) {
    // UNREADABLE IS ITS OWN ANSWER. Reporting "healthy" because the table could not be read is the
    // precise substitution this script exists to prevent, so it gets its own exit code rather than
    // being folded into either success or failure.
    process.stderr.write(`\nworkflow-health-report: could not read workflow_health — ${e.message}\n`
      + 'This is UNKNOWN, not healthy. If the table does not exist, the migration has not been '
      + "applied; run the migrator rather than reading this as 'nothing is wrong'.\n\n");
    process.exit(2);
  }

  const declared = Object.keys(H.EXPECTED_INTERVAL_MINUTES);
  const seen = new Set(report.map((r) => r.workflow));
  const missing = declared.filter((w) => !seen.has(w));

  log(`\n${bar()}`);
  log('WORKFLOW HEALTH — did the work happen? (server uptime is not an answer to this)');
  log(bar());
  log(`  ${'workflow'.padEnd(40)} ${'last ok'.padStart(8)} ${'cadence'.padStart(8)}`
    + `  ${'outcome'.padEnd(8)} fails  state`);
  log(`  ${'-'.repeat(40)} ${'-'.repeat(8)} ${'-'.repeat(8)}  ${'-'.repeat(8)} -----  -----`);

  for (const r of report) {
    const state = r.stale === null ? 'no cadence' : (r.stale ? 'STALE' : 'ok');
    log(`  ${r.workflow.padEnd(40)} ${ageText(r.minutesSinceSuccess).padStart(8)} `
      + `${String(r.expectedIntervalMinutes ?? '—').padStart(8)}  `
      + `${String(r.lastOutcome ?? '—').padEnd(8)} ${String(r.consecutiveFailures).padStart(5)}  `
      + `${state}`);
    if (r.lastError) log(`  ${' '.repeat(40)} last error: ${String(r.lastError).slice(0, 80)}`);
  }

  for (const w of missing) {
    log(`  ${w.padEnd(40)} ${'never'.padStart(8)} `
      + `${String(H.EXPECTED_INTERVAL_MINUTES[w]).padStart(8)}  ${'—'.padEnd(8)} ${'—'.padStart(5)}`
      + '  NO RECORD AT ALL');
  }

  const problems = await H.staleWorkflows(query);

  if (RAISE) {
    const { runWatchdog } = require('../src/lib/workflow-health-watchdog');
    const w = await runWatchdog(query);
    log('');
    log(`  notifications: ${w.raised.length} raised · ${w.suppressed.length} in cooldown · `
      + `${w.recovered.length} recovered`);
    log('  (no email was sent: the email.send capability is under a containment STOP and operator '
      + 'alerts are not exempt from it)');
  }

  log('');
  log(bar('='));
  if (!problems.length) {
    log(`PASS  all ${report.length} recorded workflow(s) within cadence, and every declared workflow `
      + 'has a record.');
    log('');
    process.exit(0);
  }
  log(`FAIL  ${problems.length} workflow(s) are stale, failing or have never run:`);
  for (const p of problems) {
    log(`  - ${p.workflow}${p.noRecordAtAll ? ' — NO RECORD AT ALL' : ''}`
      + `${p.neverSucceeded && !p.noRecordAtAll ? ' — has never succeeded' : ''}`
      + `${p.consecutiveFailures ? ` — ${p.consecutiveFailures} consecutive failure(s)` : ''}`);
  }
  log('');
  process.exit(1);
}

main().catch((e) => {
  process.stderr.write(`\nworkflow-health-report: ${e.stack || e.message}\n\n`);
  process.exit(2);
});
