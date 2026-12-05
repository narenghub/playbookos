// ── TELL SOMEBODY, WITHOUT GOING ROUND THE CONTAINMENT ───────────────────────
//
// workflow-health.js records whether each workflow ran. Recording is not telling: a table nobody
// opens is the same as no table, which is how a feed that stopped on 24 November went three weeks
// without anyone hearing about it while every log line said success.
//
// ── WHY THIS DOES NOT SEND EMAIL ─────────────────────────────────────────────
//
// A `capability:email.send` STOP is in force — "Temporary containment while legacy Abiozen email
// paths containing unauthorized/departed employee identity and ungoverned external-send behavior
// are remediated." Operator alerts are NOT exempt from it: mailer.js downgrades `email.alert` to
// `email.send` before the gate, deliberately, so the global stop refuses them too. That is why
// `sendCronAlert` cannot deliver today, and setting ALERT_EMAIL would not change it — the mail is
// refused and logged `stopped_by_policy`, which is the control working.
//
// So this watchdog writes to the in-app notifications feed and touches no transport at all. A
// monitor that reached for an exemption, a second mail path, or a direct provider call in order to
// deliver its own warnings would be a worse defect than the one it was reporting — the containment
// exists because ungoverned sending already happened once.
//
// ── WHY IT KEEPS AN alerted_at ───────────────────────────────────────────────
//
// Two failures sit either side of this. Raise on every tick and a stale 15-minute workflow produces
// ninety-six notifications a day until the feed is noise and nobody reads any of it. Raise once and
// never again, and the reader never learns it recovered — leaving them to infer recovery from the
// absence of further alerts, which is precisely the silence this whole area of the codebase exists
// to stop treating as good news.
//
// So: one alert per workflow per cooldown, and an explicit RECOVERED notification when a workflow
// that was alerted on comes back. The recovery is the half people forget, and it is the half that
// makes the feed worth opening.

'use strict';

const H = require('./workflow-health');

/** How long before the same unhealthy workflow may be raised again. */
const COOLDOWN_MINUTES = 360;

const KIND = 'workflow_health';

/** Minutes between a timestamp and now, or null. */
function minutesSince(ts, now) {
  if (!ts) return null;
  const t = new Date(ts).getTime();
  if (Number.isNaN(t)) return null;
  return (now.getTime() - t) / 60000;
}

/** One line saying what is wrong with this workflow, in the terms the reader needs. */
function describe(p) {
  if (p.noRecordAtAll) {
    return `has no execution record at all — it has not run since monitoring began, expected every `
         + `${p.expectedIntervalMinutes} minute(s)`;
  }
  if (p.neverSucceeded) {
    return `has never succeeded — ${p.consecutiveFailures} consecutive failure(s), last error: `
         + `${p.lastError || '(none recorded)'}`;
  }
  if (p.stale) {
    return `last succeeded ${p.minutesSinceSuccess} minute(s) ago, expected every `
         + `${p.expectedIntervalMinutes}`;
  }
  return `is failing — ${p.consecutiveFailures} consecutive failure(s), last error: `
       + `${p.lastError || '(none recorded)'}`;
}

/**
 * Raise notifications for unhealthy workflows and clear the ones that recovered.
 *
 * Returns what it did, so a caller — a script, an endpoint, a test — can report it rather than
 * infer it from the feed. Never sends anything anywhere.
 */
async function runWatchdog(query, {
  now = new Date(), cooldownMinutes = COOLDOWN_MINUTES, deps = {},
} = {}) {
  const notify = deps.notify || require('./notify').notify;
  const health = deps.workflowHealth || H;

  const problems = await health.staleWorkflows(query, { now: now.toISOString() });
  const alerted = await health.alertedWorkflows(query);
  const alertedNames = new Set(alerted.map((a) => a.workflow));
  const problemNames = new Set(problems.map((p) => p.workflow));

  const raised = [];
  const suppressed = [];
  const recovered = [];

  for (const p of problems) {
    const mark = alerted.find((a) => a.workflow === p.workflow);
    const since = mark ? minutesSince(mark.alertedAt, now) : null;
    if (mark && since !== null && since < cooldownMinutes) {
      suppressed.push({ workflow: p.workflow, minutesAgo: Math.round(since) });
      continue;
    }

    await notify({
      product: 'playbookos',
      kind: KIND,
      // `error` only once a workflow has genuinely never worked or is failing outright. A single
      // stale window is a warning: calling everything an error is how a feed stops being read.
      severity: (p.noRecordAtAll || p.neverSucceeded || p.consecutiveFailures >= 3)
        ? 'error' : 'warning',
      title: `Workflow not running: ${p.workflow}`,
      body: `${p.workflow} ${describe(p)}.\n\n`
          + 'The server being up is not evidence that this workflow ran. '
          + 'No email was sent for this alert: the email.send capability is under a containment '
          + 'STOP and operator alerts are not exempt from it.',
      link_page: 'operations',
    });
    // Marked only AFTER the notification is written, so a failed write is retried next tick rather
    // than silently consuming the one alert this workflow was going to get.
    await health.markAlerted(query, p.workflow);
    raised.push({ workflow: p.workflow, reason: describe(p) });
  }

  for (const a of alerted) {
    if (problemNames.has(a.workflow)) continue;
    await notify({
      product: 'playbookos',
      kind: KIND,
      severity: 'info',
      title: `Workflow recovered: ${a.workflow}`,
      body: `${a.workflow} is running to schedule again. It was last alerted on `
          + `${new Date(a.alertedAt).toISOString()}.`,
      link_page: 'operations',
    });
    await health.clearAlerted(query, a.workflow);
    recovered.push({ workflow: a.workflow });
  }

  return {
    checkedAt: now.toISOString(),
    problemCount: problems.length,
    raised,
    suppressed,
    recovered,
    // Stated so a caller never has to infer it: a watchdog that found nothing and a watchdog that
    // did not run look identical from the outside, and only one of them is good news.
    healthy: problems.length === 0,
    alertedNow: [...alertedNames],
  };
}

module.exports = { runWatchdog, COOLDOWN_MINUTES, KIND, describe };
