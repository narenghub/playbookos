'use strict';

//
// WHAT STATE IS A DISCOVERY SOURCE ACTUALLY IN?
//
// Owner directive 2026-12-06 item 8: *"Distinguish configured, operational, stale, paused, failed
// and never-executed sources. Do not display LIVE merely because a connector exists."*
//
// Every ingredient for that already exists, in three different places, and nothing puts them
// together:
//
//   · `source_connectors`            — the row exists, and an `activated` flag
//   · `source_sync_runs.status`      — running | completed | failed | ceiling_reached | refused
//   · `connectors/feed-freshness.js` — fresh | stale | never_seen | unknown, against each feed's
//                                      own expected cadence
//   · the autonomy policy-stop table — whether somebody has pulled the switch
//
// So a reader had to join four sources in their head, and the shortcut everyone actually takes is
// the one the directive names: a connector row exists, therefore LIVE. That shortcut is how a feed
// that has never successfully run once gets reported as operational.
//
// ── THE RULE ────────────────────────────────────────────────────────────────
//
// `operational` is EARNED, never inherited. It requires a completed run inside the feed's own
// cadence. Nothing about configuration, activation or intent can produce it, because none of those
// is evidence that the source ever returned anything.
//
// ── PRECEDENCE, AND WHY THIS ORDER ──────────────────────────────────────────
//
// A source can satisfy several conditions at once — paused AND never executed, failed AND stale.
// Exactly one state is returned, chosen by what a reader most needs to act on, and every other
// condition is carried in `evidence` rather than discarded.
//
//   1. paused          — a policy stop or a cleared activation flag means NOTHING WILL RUN. That
//                        is the governing fact; a staleness warning underneath it would just be
//                        describing the consequence of a decision already taken.
//   2. never_executed  — configured and never once run. Distinct from `failed`, because a source
//                        that has never been tried has not told us anything about itself.
//   3. failed          — the most recent attempt errored. Ranked above stale because stale is what
//                        failure CAUSES; reporting the symptom over the cause sends the reader to
//                        the wrong question.
//   4. stale           — last success is older than this feed's cadence allows.
//   5. operational     — a completed run inside cadence.
//   6. configured      — a connector row exists and the run history could not be read. The floor,
//                        and deliberately NOT a synonym for healthy: it is the state that says
//                        "all we know is that somebody configured this".
//
// `ceiling_reached` and `refused` are NOT failures and are never reported as such. The first is the
// call budget working and the second is a guard working, and a system that paints its own controls
// red teaches its operator to remove them.
//

const STATES = Object.freeze([
  'paused', 'never_executed', 'failed', 'stale', 'operational', 'configured',
]);

// Statuses that count as a source having successfully returned something.
const SUCCESS = 'completed';
// Statuses that are a control doing its job, not a fault.
const CONTROL_STATUSES = Object.freeze(['ceiling_reached', 'refused']);

/**
 * Classify one source.
 *
 * Pure: every input is passed in, nothing is queried here, so this is unit-testable without a
 * database and cannot drift from a live row while being read.
 *
 * @param {object} input
 * @param {string}  input.sourceKey
 * @param {boolean} input.activated          source_connectors.activated
 * @param {number|null} input.dailyCallCeiling
 * @param {object|null} input.stop           a covering policy stop, or null
 * @param {object} input.runs                counts by status + lastSuccessAt + lastRunStatus
 * @param {object|null} input.freshness      from feed-freshness: { status, ageHours, cadenceHours }
 * @returns {{state:string, because:string, evidence:object, displayable:boolean}}
 */
function classifySource(input) {
  // ⚠️ `src.runs || {}` RATHER THAN A DESTRUCTURING DEFAULT. A default applies only to
  // `undefined`, so `{ runs: null }` sailed straight past `runs = {}` and threw on
  // `runs.completed`. Caught by the malformed-input test — the one test here that exists purely to
  // be unglamorous. It matters because this classifier runs over whatever a query returned, and a
  // LEFT JOIN that matched no run rows produces exactly that shape.
  const src = input || {};
  const {
    sourceKey, activated, dailyCallCeiling, stop,
  } = src;
  const runs = src.runs || {};
  const freshness = src.freshness || null;

  const nOk = Number(runs.completed || 0);
  const nFailed = Number(runs.failed || 0);
  const nCeiling = Number(runs.ceiling_reached || 0);
  const nRefused = Number(runs.refused || 0);
  const nAll = Number(runs.total || 0);
  const lastSuccessAt = runs.lastSuccessAt || null;
  const lastRunStatus = runs.lastRunStatus || null;

  const evidence = {
    source_key: sourceKey,
    activated: !!activated,
    daily_call_ceiling: dailyCallCeiling == null ? null : dailyCallCeiling,
    unmetered: dailyCallCeiling == null,
    runs_total: nAll,
    runs_completed: nOk,
    runs_failed: nFailed,
    runs_ceiling_reached: nCeiling,
    runs_refused: nRefused,
    last_success_at: lastSuccessAt,
    last_run_status: lastRunStatus,
    freshness_status: freshness ? freshness.status : null,
    freshness_age_hours: freshness ? freshness.ageHours : null,
    policy_stop: stop ? {
      scope: `${stop.scope_type}${stop.scope_key ? `:${stop.scope_key}` : ''}`,
      reason: stop.reason || null,
    } : null,
  };

  const out = (state, because) => ({ state, because, evidence, displayable: state === 'operational' });

  // 1. PAUSED — a decision has been taken and nothing will run.
  if (stop) {
    return out('paused',
      `a policy stop covers this source (${evidence.policy_stop.scope})`
      + `${stop.reason ? `: ${stop.reason}` : ''}. Nothing will run until it is resumed`);
  }
  if (activated === false) {
    return out('paused',
      'the connector is not activated, so the scheduler does not fire it. That is a configuration '
      + 'decision, not a fault — but it means no unattended run will happen');
  }

  // 2. NEVER EXECUTED — configured, never tried. Not the same as failed.
  if (nAll === 0) {
    return out('never_executed',
      'a connector row exists and NOT ONE run has ever been recorded. This source has told us '
      + 'nothing about itself; the row is evidence that somebody configured it, and nothing more');
  }
  if (nOk === 0) {
    // Attempted, never once succeeded. The most important case the directive is aimed at, because
    // this is precisely the shape that gets displayed as LIVE.
    const controlOnly = (nFailed === 0) && (nCeiling + nRefused === nAll);
    return out(controlOnly ? 'paused' : 'failed',
      controlOnly
        ? `every one of ${nAll} run(s) stopped at a control (${nCeiling} ceiling_reached, `
          + `${nRefused} refused) and none failed. The source is being held, not broken`
        : `${nAll} run(s) recorded and NOT ONE completed (${nFailed} failed, `
          + `${nCeiling} ceiling_reached, ${nRefused} refused). Never operational`);
  }

  // 3. FAILED — the most recent attempt errored. Ranked above stale: stale is the symptom.
  if (lastRunStatus === 'failed') {
    return out('failed',
      `the most recent run failed${lastSuccessAt ? `; the last success was ${lastSuccessAt}` : ''}. `
      + 'Staleness follows from this rather than standing beside it');
  }

  // 4. STALE — succeeded once, but not recently enough for this feed's own cadence.
  if (freshness && freshness.status === 'stale') {
    return out('stale',
      `the last success was ${lastSuccessAt}`
      + `${freshness.ageHours != null ? ` (${Math.round(freshness.ageHours)}h ago` : ''}`
      + `${freshness.cadenceHours != null ? `, against a ${freshness.cadenceHours}h cadence)` : ')'}`
      + '. The connector works; what it is returning is old');
  }

  // 5. OPERATIONAL — earned.
  if (nOk > 0 && (!freshness || freshness.status === 'fresh')) {
    return out('operational',
      `${nOk} completed run(s), most recent ${lastSuccessAt}`
      + `${freshness && freshness.ageHours != null ? ` (${Math.round(freshness.ageHours)}h ago)` : ''}`
      + '. This is the only state earned by evidence of the source actually returning data');
  }

  // 6. CONFIGURED — the floor. Reached when freshness is unknown and nothing above applied.
  return out('configured',
    'a connector row exists and the run history does not support a stronger statement. NOT a '
    + 'synonym for healthy: it means all we know is that somebody configured this');
}

/**
 * Is any source being represented more favourably than its evidence supports?
 * Used as an assertion in checks: a source may be SHOWN as live only when it is `operational`.
 */
function wouldMisrepresent(classified, shownAsLive) {
  return !!shownAsLive && classified.state !== 'operational';
}

module.exports = { classifySource, wouldMisrepresent, STATES, SUCCESS, CONTROL_STATUSES };
