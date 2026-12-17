// ── IS THE FEED STILL PRODUCING, OR ONLY THE JOB STILL RUNNING ──────────────
//
// Pure: no database, no network, no clock of its own.
//
// ── THE DISTINCTION, WHICH IS THIS PROJECT'S ENTIRE HISTORY ─────────────────
//
// `workflow_health` answers "did the job run". This answers "was there anything in it". They are
// different questions and the gap between them is where every incident here has lived:
//
//   · 2026-09-30 — `/health` returned 200 with `db: connected` for hours while the SPA rendered
//     nothing. The server was alive. The application was not.
//   · 2026-11-12 to 2026-12-01 — the board showed solicitations and a last-update date three weeks
//     old. The harvest was fine; the question it asked was wrong.
//
// A harvest that completes every three hours and finds nothing new for eleven days is a healthy
// job reading a dead feed. Run recency cannot tell that apart from a quiet week, and neither can
// uptime, a 200, or a green cron. Only the age of the newest RECORD can, and only when it is
// compared against what that feed's normal cadence actually is.
//
// ── WHY A PER-SOURCE CADENCE AND NOT ONE THRESHOLD ─────────────────────────
//
// Because "stale" means something different per feed, and a single number would be wrong in both
// directions at once. Measured on 2026-12-01: SAM.gov publishes solicitations every business day
// and its freshest record was that same morning, so two days of silence is a real signal.
// Grants.gov moves far more slowly — a week with no new opportunity in our categories is ordinary.
// One threshold either cries wolf on grants or says nothing about SAM.
//
// And a weekend is not an outage. Federal publication is a business-day activity: a feed last
// updated Friday afternoon, checked Sunday, is behaving exactly as expected. Counting calendar
// days would raise an alert every Sunday, and an alert that fires every Sunday is an alert people
// turn off — which is how a real one gets missed.

'use strict';

// Longest normal gap between NEW RECORDS, in business days, per source. Not the cron cadence:
// that belongs to workflow_health, and conflating the two is the mistake this file exists to
// avoid.
const EXPECTED_RECORD_CADENCE_DAYS = Object.freeze({
  // Solicitations are posted every business day. Measured 2026-12-01: 428 records across nine
  // filters, the freshest posted that morning.
  sam_sgs: 2,
  sam_gov: 2,
  // Grants move slowly in our categories. Measured during the grants harvest correction: 1,487
  // records across a 7-day lookback, but new ones arrive in bursts.
  grants_gov: 7,
  // Award data is published in batches and lags by design.
  usaspending: 14,
});

const STATUSES = Object.freeze(['fresh', 'stale', 'never_seen', 'unknown']);

const DAY = 86400000;

/** Business days between two instants, counting neither weekend day. */
function businessDaysBetween(from, to) {
  const a = from instanceof Date ? from : new Date(from);
  const b = to instanceof Date ? to : new Date(to);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return null;
  if (b <= a) return 0;
  let days = 0;
  // Walk by UTC day. Cheap at these spans, and exact — a loop here is worth more than arithmetic
  // that has to be re-derived by whoever reads it next.
  const cur = new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth(), a.getUTCDate()));
  const end = new Date(Date.UTC(b.getUTCFullYear(), b.getUTCMonth(), b.getUTCDate()));
  while (cur < end) {
    cur.setUTCDate(cur.getUTCDate() + 1);
    const d = cur.getUTCDay();
    if (d !== 0 && d !== 6) days += 1;
  }
  return days;
}

/**
 * Freshness of one source.
 *
 * @param {object} input
 * @param {string} input.sourceKey
 * @param {string|Date|null} input.freshestRecordAt  newest record the last successful run saw
 * @param {string|Date|null} input.lastRunAt         when that run happened
 * @param {string|null} input.lastRunStatus
 * @param {Date} input.now
 */
function assessFreshness({
  sourceKey,
  freshestRecordAt = null,
  lastRunAt = null,
  lastRunStatus = null,
  now = new Date(),
} = {}) {
  const cadence = EXPECTED_RECORD_CADENCE_DAYS[sourceKey];
  const base = { source_key: sourceKey, expected_cadence_business_days: cadence ?? null };

  if (cadence === undefined) {
    // An undeclared source is reported as undeclared, NOT as fresh. A default of "fine" is how a
    // new feed gets monitored by nobody.
    return {
      ...base,
      status: 'unknown',
      alert: false,
      note: `${sourceKey} has no declared record cadence, so its freshness cannot be judged. `
        + 'Add it to EXPECTED_RECORD_CADENCE_DAYS; an unmonitored feed must not read as a healthy '
        + 'one.',
    };
  }

  if (!freshestRecordAt) {
    // Never seen a record. Distinguished from stale on purpose: a feed that has never produced is
    // either misconfigured or genuinely empty, and both are different from one that stopped.
    return {
      ...base,
      status: 'never_seen',
      alert: Boolean(lastRunAt && lastRunStatus === 'completed'),
      freshest_record_at: null,
      age_business_days: null,
      note: lastRunAt && lastRunStatus === 'completed'
        ? 'a run completed and saw no record at all — the job is alive and the feed produced '
          + 'nothing, which is exactly the state uptime cannot distinguish from a quiet week'
        : 'no successful run has recorded a freshest record yet',
    };
  }

  const age = businessDaysBetween(freshestRecordAt, now);
  const stale = age !== null && age > cadence;

  return {
    ...base,
    status: stale ? 'stale' : 'fresh',
    alert: stale,
    freshest_record_at: new Date(freshestRecordAt).toISOString(),
    age_business_days: age,
    // Calendar age too, because a person reading an alert thinks in days off a calendar even
    // though the threshold does not.
    age_calendar_days: Math.floor((now - new Date(freshestRecordAt)) / DAY),
    last_run_at: lastRunAt ? new Date(lastRunAt).toISOString() : null,
    last_run_status: lastRunStatus,
    note: stale
      ? `the newest record ${sourceKey} has seen is ${age} business days old, against an expected `
        + `maximum of ${cadence}. The job may be running perfectly: THIS IS A STATEMENT ABOUT THE `
        + 'FEED, not about the cron, and the two are reported separately for that reason.'
      : null,
  };
}

/**
 * The freshest record date in a harvested set.
 *
 * Takes the POSTED date, not the deadline. A notice closing in March is not evidence the feed
 * produced anything today, and using a future-dated field here would make a dead feed look
 * permanently fresh — which is the failure mode inverted.
 */
function freshestOf(records = [], { postedField = 'PostedDate' } = {}) {
  let best = null;
  for (const r of records) {
    const raw = r && r[postedField];
    if (!raw) continue;
    const t = new Date(raw).getTime();
    if (Number.isNaN(t)) continue;
    if (best === null || t > best) best = t;
  }
  return best === null ? null : new Date(best).toISOString();
}

/**
 * An alert body, or null.
 *
 * Deliberately returns a body rather than sending one. Nothing in this project sends a message
 * without going through the authorization path, and a monitor is the last place to make an
 * exception: an alerting channel that bypasses it is an un-reviewed external communication path,
 * which is the thing the controls exist to prevent.
 */
function freshnessAlert(assessment) {
  if (!assessment || !assessment.alert) return null;
  const k = assessment.source_key;
  return {
    kind: 'feed_freshness',
    severity: assessment.status === 'never_seen' ? 'high' : 'medium',
    source_key: k,
    title: assessment.status === 'never_seen'
      ? `${k}: a run completed and found no records at all`
      : `${k}: no new record for ${assessment.age_business_days} business days`,
    body: assessment.note,
    // What to check, in the order that distinguishes the two causes fastest. Written here because
    // an alert that says only "stale" sends the reader to the cron, which is usually fine, and the
    // wasted hour is how an alert stops being trusted.
    next_checks: [
      'confirm the job itself is running (workflow_health) — if it is, this is the feed, not us',
      'run the harvest by hand and read its record count, not its exit status',
      `check whether the route still returns the expected envelope for ${k}`,
      'check whether a filter is being silently ignored (an ignored filter returns the whole '
        + 'index, not nothing — so a ZERO here points at the route or the feed, not the filter)',
    ],
  };
}

module.exports = {
  EXPECTED_RECORD_CADENCE_DAYS, STATUSES,
  businessDaysBetween, assessFreshness, freshestOf, freshnessAlert,
};
