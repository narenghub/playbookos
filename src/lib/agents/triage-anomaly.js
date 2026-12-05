// RATE-ANOMALY GUARD FOR INQUIRY TRIAGE (Autonomous Workflow Engineering Requirements §4).
//
// On 4 Dec triage drafted exactly 24 replies every 15 minutes for hours, and nothing noticed,
// because every run "succeeded". A human-paced sales inbox does not produce that. This guard
// runs after every triage run and trips on any of:
//
//   per_run      more drafts in one run than TRIAGE_MAX_DRAFTS_PER_RUN (default 5)
//   per_hour     more drafts in the last hour than TRIAGE_MAX_DRAFTS_PER_HOUR (default 12),
//                counted from the durable claims table, not from process memory
//   self_output  the run saw its own drafts/sent mail (own > 0): the query exclusion leaked,
//                which is the precondition of the loop even if the item check caught it
//
// On a trip it (1) sets a durable autonomy stop on the workflow, which withAlerts checks before
// every run, so it takes effect without a restart or deploy, and (2) emails ALERT_EMAIL. Resuming
// is a human decision: autonomy.resume(...) with a reason. It fails closed: if the hourly count
// cannot be read, the guard trips.
'use strict';

const WORKFLOW = 'inquiry-triage-15m';

function limits(env = process.env) {
  const n = (v, d) => { const x = Number.parseInt(v, 10); return Number.isFinite(x) && x >= 0 ? x : d; };
  return { perRun: n(env.TRIAGE_MAX_DRAFTS_PER_RUN, 5), perHour: n(env.TRIAGE_MAX_DRAFTS_PER_HOUR, 12) };
}

/** Pure decision. */
function evaluate({ drafted = 0, own = 0, draftedLastHour }, lim = limits()) {
  const reasons = [];
  if (drafted > lim.perRun) reasons.push(`per_run: ${drafted} drafts in one run (limit ${lim.perRun})`);
  if (draftedLastHour === null || draftedLastHour === undefined) reasons.push('per_hour: hourly draft count unreadable (fail closed)');
  else if (draftedLastHour > lim.perHour) reasons.push(`per_hour: ${draftedLastHour} drafts in the last hour (limit ${lim.perHour})`);
  if (own > 0) reasons.push(`self_output: the run saw ${own} of its own drafts/sent messages`);
  return { trip: reasons.length > 0, reasons };
}

async function draftedLastHour(q) {
  try {
    const r = await q(`SELECT count(*)::int n FROM inquiry_triage_claims
                        WHERE status = 'drafted' AND updated_at > NOW() - INTERVAL '1 hour'`);
    return r.rows[0].n;
  } catch (_) { return null; }
}

/** Run after each triage run. Never throws. */
async function guard(result, deps = {}) {
  try {
    const q = deps.query || ((s, p) => require('../db').query(s, p));
    const autonomy = deps.autonomy || require('../autonomy');
    const alert = deps.alert || require('../cron-alerts').sendCronAlert;
    const d = evaluate({ drafted: result.drafted || 0, own: result.own || 0, draftedLastHour: await draftedLastHour(q) },
      deps.limits || limits());
    if (!d.trip) return { tripped: false };
    const reason = `Rate anomaly — triage stopped automatically: ${d.reasons.join('; ')}`;
    const s = await autonomy.stop({ scope_type: 'workflow', scope_key: WORKFLOW, reason, actor: 'triage-anomaly-guard' }, { deps: deps.autonomyDeps || {} });
    try { await alert(`${WORKFLOW} (STOPPED — rate anomaly)`, new Error(`${reason}. Resume with autonomy.resume after review.`)); } catch (_) { /* logged below */ }
    console.error(`[ANOMALY] ${reason} · stop=${s && s.ok ? 'set' : `FAILED: ${s && s.error}`}`);
    return { tripped: true, reasons: d.reasons, stopped: !!(s && s.ok) };
  } catch (e) {
    console.error(`[ANOMALY] guard error: ${e.message}`);
    return { tripped: false, error: e.message };
  }
}

module.exports = { evaluate, guard, limits, WORKFLOW };
