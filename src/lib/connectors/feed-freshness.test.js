// ── A RUNNING JOB IS NOT A LIVE FEED ────────────────────────────────────────
//
//   node --test src/lib/connectors/feed-freshness.test.js
//
// The assertions that matter are the ones separating "the job ran" from "there was anything in
// it". That gap is where every incident in this project has lived, and a monitor that collapses
// the two is worse than none, because it reports green over both.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const F = require('./feed-freshness');

// A Tuesday, so weekday arithmetic is unambiguous in the ordinary cases.
const NOW = new Date('2026-12-01T22:00:00Z');

// ── THE DISTINCTION ─────────────────────────────────────────────────────────

test('a completed run that saw no records at all raises an alert', () => {
  // THE EXACT SHAPE OF THE ORIGINAL INCIDENT. The job is alive, the run succeeded, and the feed
  // produced nothing. Uptime, a 200 and a green cron all report this as healthy.
  const a = F.assessFreshness({
    sourceKey: 'sam_sgs',
    freshestRecordAt: null,
    lastRunAt: '2026-12-01T21:00:00Z',
    lastRunStatus: 'completed',
    now: NOW,
  });
  assert.strictEqual(a.status, 'never_seen');
  assert.strictEqual(a.alert, true);
  assert.match(a.note, /uptime cannot distinguish/);

  const alert = F.freshnessAlert(a);
  assert.strictEqual(alert.severity, 'high');
  assert.match(alert.title, /found no records at all/);
});

test('never having run is not an alert — it is a feed that has not started', () => {
  const a = F.assessFreshness({
    sourceKey: 'sam_sgs', freshestRecordAt: null, lastRunAt: null, lastRunStatus: null, now: NOW,
  });
  assert.strictEqual(a.status, 'never_seen');
  assert.strictEqual(a.alert, false, 'alerting before the first run would fire on every new source');
  assert.strictEqual(F.freshnessAlert(a), null);
});

test('a stale feed says plainly that this is about the feed, not the cron', () => {
  // The alert that sends somebody to check the cron, finds it fine, and costs an hour is the alert
  // that stops being trusted.
  const a = F.assessFreshness({
    sourceKey: 'sam_sgs',
    freshestRecordAt: '2026-11-12T14:00:00Z',   // the real three-week gap
    lastRunAt: '2026-12-01T21:00:00Z',
    lastRunStatus: 'completed',
    now: NOW,
  });
  assert.strictEqual(a.status, 'stale');
  assert.strictEqual(a.alert, true);
  assert.match(a.note, /STATEMENT ABOUT THE FEED, not about the cron/);
  assert.ok(a.age_business_days > 10, `expected a long gap, got ${a.age_business_days}`);

  const alert = F.freshnessAlert(a);
  assert.ok(alert.next_checks.length >= 3);
  assert.match(alert.next_checks[0], /if it is, this is the feed, not us/);
});

// ── A WEEKEND IS NOT AN OUTAGE ──────────────────────────────────────────────

test('a Friday record checked on Sunday is fresh', () => {
  // Federal publication is a business-day activity. Counting calendar days would fire every
  // Sunday, and an alert that fires every Sunday gets turned off — which is how a real one is
  // missed.
  const a = F.assessFreshness({
    sourceKey: 'sam_sgs',
    freshestRecordAt: '2026-11-27T20:00:00Z',  // Friday
    lastRunAt: '2026-11-29T12:00:00Z',
    lastRunStatus: 'completed',
    now: new Date('2026-11-29T12:00:00Z'),     // Sunday
  });
  assert.strictEqual(a.status, 'fresh', JSON.stringify(a));
  assert.strictEqual(a.alert, false);
  assert.strictEqual(a.age_business_days, 0, 'Saturday and Sunday are not business days');
  // The calendar age is still reported, because a person reading this thinks in calendar days.
  // Friday 20:00 to Sunday 12:00 is 40 hours, which floors to 1 — the point being that the two
  // measures disagree, and the business-day one is what decides.
  assert.strictEqual(a.age_calendar_days, 1);
});

test('business days exclude both weekend days', () => {
  // Friday to Monday is one business day; Friday to the following Friday is five.
  assert.strictEqual(F.businessDaysBetween('2026-11-27T12:00:00Z', '2026-11-30T12:00:00Z'), 1);
  assert.strictEqual(F.businessDaysBetween('2026-11-27T12:00:00Z', '2026-12-04T12:00:00Z'), 5);
  assert.strictEqual(F.businessDaysBetween('2026-12-01T12:00:00Z', '2026-12-01T23:00:00Z'), 0);
  // A future date is not negative age.
  assert.strictEqual(F.businessDaysBetween('2026-12-10T12:00:00Z', '2026-12-01T12:00:00Z'), 0);
  assert.strictEqual(F.businessDaysBetween('not a date', NOW), null);
});

// ── ONE THRESHOLD WOULD BE WRONG IN BOTH DIRECTIONS ─────────────────────────

test('each source is judged against its own cadence', () => {
  // Six business days of silence: ordinary for grants, a real signal for solicitations. A single
  // threshold either cries wolf on grants or says nothing about SAM.
  const quiet = '2026-11-20T12:00:00Z';
  const sam = F.assessFreshness({ sourceKey: 'sam_sgs', freshestRecordAt: quiet,
    lastRunAt: NOW, lastRunStatus: 'completed', now: NOW });
  const grants = F.assessFreshness({ sourceKey: 'grants_gov', freshestRecordAt: quiet,
    lastRunAt: NOW, lastRunStatus: 'completed', now: NOW });
  const spend = F.assessFreshness({ sourceKey: 'usaspending', freshestRecordAt: quiet,
    lastRunAt: NOW, lastRunStatus: 'completed', now: NOW });

  // Friday 20 November to Tuesday 1 December is exactly 7 business days.
  assert.strictEqual(sam.age_business_days, 7);
  assert.strictEqual(sam.status, 'stale', 'solicitations post every business day');
  // AT the declared cadence is still fresh: the cadence is the longest NORMAL gap, so the
  // boundary belongs on the healthy side. An off-by-one here would alert on every ordinary week.
  assert.strictEqual(grants.status, 'fresh', `7 elapsed against a cadence of 7`);
  assert.strictEqual(spend.status, 'fresh', 'award data lags by design');

  // One business day past it, grants is stale — so the threshold does bite, and this is not a
  // test that passes because nothing is ever stale.
  const grantsLater = F.assessFreshness({ sourceKey: 'grants_gov', freshestRecordAt: quiet,
    lastRunAt: NOW, lastRunStatus: 'completed', now: new Date('2026-12-02T22:00:00Z') });
  assert.strictEqual(grantsLater.age_business_days, 8);
  assert.strictEqual(grantsLater.status, 'stale');
  assert.strictEqual(sam.expected_cadence_business_days, 2);
  assert.strictEqual(spend.expected_cadence_business_days, 14);
});

test('an undeclared source reads as unknown, never as fresh', () => {
  // A default of "fine" is how a new feed ends up monitored by nobody.
  const a = F.assessFreshness({ sourceKey: 'some_new_feed', freshestRecordAt: NOW, now: NOW });
  assert.strictEqual(a.status, 'unknown');
  assert.strictEqual(a.alert, false);
  assert.match(a.note, /must not read as a healthy one/);
});

// ── THE FRESHEST RECORD IS A POSTED DATE, NOT A DEADLINE ────────────────────

test('freshness is measured on the posted date, not the response deadline', () => {
  // Using a deadline here would make a dead feed look permanently fresh: a notice closing in March
  // is not evidence the feed produced anything today. That is the failure mode inverted, and it
  // would be invisible because the number would always look good.
  const rows = [
    { PostedDate: '2026-11-28T10:00:00Z', ResponseDeadLine: '2027-03-01T17:00:00Z' },
    { PostedDate: '2026-12-01T08:00:00Z', ResponseDeadLine: '2026-12-11T19:30:00Z' },
    { PostedDate: null, ResponseDeadLine: '2027-06-01T17:00:00Z' },
  ];
  assert.strictEqual(F.freshestOf(rows), '2026-12-01T08:00:00.000Z');
  assert.strictEqual(F.freshestOf([]), null);
  assert.strictEqual(F.freshestOf([{ PostedDate: 'nonsense' }]), null);
});

// ── A MONITOR DOES NOT SEND ─────────────────────────────────────────────────

test('the monitor returns an alert body and reaches no transport', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const LEX = require('../../../scripts/js-lex.js');
  const src = LEX.blankCommentsOnly(
    fs.readFileSync(path.join(__dirname, 'feed-freshness.js'), 'utf8'));
  for (const forbidden of ['fetch(', 'INSERT', 'UPDATE ', 'sendMail', 'twilio', 'resend', 'http']) {
    assert.ok(!src.includes(forbidden),
      `a monitor must not ${forbidden} — an alerting channel that bypasses the authorization path `
      + 'is an un-reviewed external communication path, which is the thing the controls exist for');
  }
  const requires = [...src.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]);
  assert.deepStrictEqual([...new Set(requires)], [], 'a pure module imports nothing');
});
