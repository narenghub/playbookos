// node --test src/lib/cron-scheduler-gate.test.js
//
// The environment scheduler gate, owner directive 2026-12-02 item 8. Its own file because
// cron-alerts.test.js uses a hand-rolled IIFE runner and these are node:test.
'use strict';

const assert = require('node:assert');
const { test } = require('node:test');

const CA = require('./cron-alerts');

// THE MOST IMPORTANT ASSERTION IN THIS FILE. Production does not set CRON_MODE, so if the default
// were anything but "run everything", this change would silently disable production's entire
// scheduler — a failure that produces no error because a cron that never fires says nothing.
test('CRON_MODE unset runs every job — production behaviour is unchanged', () => {
  assert.strictEqual(CA.cronMode({}), 'all');
  for (const name of ['sam-gov-harvest-3h', 'weekly-mon-10cst-linkedin-content',
    'weekly-mon-930cst-email-engine', 'daily-18utc-performance-scoring']) {
    assert.strictEqual(CA.schedulerBlock(name, {}), null, `${name} was blocked with CRON_MODE unset`);
  }
});

test('discovery_only permits read-only federal discovery', () => {
  const env = { CRON_MODE: 'discovery_only' };
  assert.strictEqual(CA.schedulerBlock('sam-gov-harvest-3h', env), null);
  assert.strictEqual(CA.schedulerBlock('grants-gov-harvest-6h', env), null);
});

// The other half, and the half the owner actually asked for: no outbound message, no payment, no
// model spend. Each of these is named because "the whitelist is short" is not evidence that the
// jobs outside it are stopped.
test('discovery_only blocks everything that could reach a person or spend money', () => {
  const env = { CRON_MODE: 'discovery_only' };
  for (const name of [
    'weekly-mon-10cst-linkedin-content',   // publishes
    'weekly-mon-930cst-email-engine',      // sends
    'weekday-910cst-outreach-agent',       // sends
    'hourly-25-cphi-reply-sync',           // sends
    'daily-7cst-command-center-briefing',  // sends
    'daily-18utc-performance-scoring',     // sends, and escalates
    'nightly-23cst-research-agent',        // model spend
    'daily-8utc-github-sync',              // writes to the repository
    'daily-12cst-product-shadow-read',     // reads another product's production database
  ]) {
    const why = CA.schedulerBlock(name, env);
    assert.ok(why, `${name} was NOT blocked under discovery_only`);
    assert.match(why, /discovery_only/);
  }
});

test('off blocks discovery too', () => {
  const env = { CRON_MODE: 'off' };
  assert.match(CA.schedulerBlock('sam-gov-harvest-3h', env), /CRON_MODE=off/);
  assert.match(CA.schedulerBlock('weekly-mon-930cst-email-engine', env), /CRON_MODE=off/);
});

// A typo must not be able to halt a scheduler. It falls back to the permissive default and says so.
test('an unrecognised CRON_MODE runs everything rather than halting silently', () => {
  assert.strictEqual(CA.cronMode({ CRON_MODE: 'discovery-only' }), 'all'); // hyphen, not underscore
  assert.strictEqual(CA.cronMode({ CRON_MODE: 'DISABLED' }), 'all');
  assert.strictEqual(CA.schedulerBlock('weekly-mon-930cst-email-engine', { CRON_MODE: 'typo' }), null);
});

test('the mode is case and whitespace tolerant', () => {
  assert.strictEqual(CA.cronMode({ CRON_MODE: '  Discovery_Only ' }), 'discovery_only');
});

// Every name in DISCOVERY_JOBS is a claim that the job cannot reach anyone. If a job is added to
// that list, this is where the claim gets looked at.
// ── A WHITELISTED JOB IS EITHER A HARVEST OR HAS A JUSTIFICATION WITH TEETH ─
//
// This asserted that every whitelisted name matches /harvest/, with the message "justify it or
// remove it". That is a proxy: it checks the NAME, not the property cron-alerts.js actually states
// for this list — "no outbound message, no payment, no model call". A job could be renamed
// `-harvest` and pass while reaching anyone it liked, and a job that genuinely reaches nobody fails
// for being honestly named.
//
// So the rule is now the one the message always implied, and the justification has to be worth
// something: a non-harvest entry must name a check that ENFORCES its claim, and that file must
// exist. A justification whose enforcing check has been deleted fails here, which is the whole
// difference between a reviewable claim and a sentence.
const JUSTIFIED = Object.freeze({
  'abiozen-commercial-manager-shift':
    'scripts/check-commercial-manager-isolation.js walks the transitive require graph of '
    + 'src/lib/office/commercial-manager.js and fails the build if a transport, model client or '
    + 'HTTP client becomes reachable — so "reaches nobody" cannot be quietly removed',
  // This one is the exception to the pattern above: it DOES spend. It is whitelisted not because it
  // reaches nobody but because its spend is bounded before it can run, and the bound is proven
  // rather than configured. scripts/check-llm-aggregate-budget-db.js races eleven agents against
  // one shared pool on a real server and shows that exactly the pool's worth is granted — and that
  // the same eleven against a large pool all pass, so the limit is attributable to the pool and not
  // to a per-agent cap. The orchestrator's own per-run fuse is a second, tighter inner limit.
  'daily-2cst-research-intel':
    'it reads the public ClinicalTrials.gov registry and writes our own tables, sending nothing — '
    + 'but unlike the others it calls a model, so the justification is the BOUND: '
    + 'scripts/check-llm-aggregate-budget-db.js proves the aggregate pool in src/lib/llm-budget.js '
    + 'binds across agents atomically under real contention, and '
    + 'scripts/check-budget-ceiling-wiring.js proves every enforcement call states its cap — so '
    + 'this job cannot outspend the founder\'s aggregate figure however often it runs',
  // Spends in TWO currencies, so it needs a bound on each. The dollar side is the same
  // proven aggregate pool as the job above. The Apollo-credit side has no pool to join —
  // credits are the vendor's currency and llm_budget_day knows nothing about them — so its
  // bound is the per-run fuse, and the fuse is only worth citing because a mutant that moves
  // it off by one study is caught rather than reviewed.
  // The one whitelisted job that is an HTTP CLIENT ON PURPOSE, which is why its justification
  // cannot be the one above it. Reading public institutional pages is the entire job, so the
  // Commercial Manager's checker — which fails a bare fetch( outright — would either pass this
  // falsely or have to lose its fetch rule for everybody.
  //
  // So the claim is narrower and each half is enforced: it reaches PAGES, never PEOPLE.
  'commercial-discovery-daily':
    'it reads public institutional core-facility pages and writes discovery_candidates, a human '
    + 'review queue, plus its own source_sync_runs accounting. It sends nothing, pays nothing and '
    + 'calls no model. Both halves are proven rather than reviewed: '
    + 'scripts/check-discovery-isolation.js walks the transitive require graph and fails if a '
    + 'mailer, SES, Resend, Twilio, WhatsApp, the email gate, a model client or the LLM budget '
    + 'becomes reachable — planting a mailer two hops away fails it — and '
    + 'scripts/check-discovery-run-db.js proves against a real database that it files for review '
    + 'only, never into the sendable directory, that every page read is charged and the day is '
    + 'reserved before reading, and that a stop on its workflow, its agent or a global stop halts '
    + 'it with ZERO pages read',
  'abiozen-demand-pipeline':
    'it reads discovered studies plus a data vendor and writes our own tables, sending nothing — '
    + 'no module in its graph holds a transport and no sender reads research_outreach. It spends '
    + 'model tokens AND Apollo credits, so the justification is the BOUNDS: '
    + 'scripts/check-llm-aggregate-budget-db.js proves the aggregate pool binds across agents '
    + 'atomically under real contention, and scripts/check-demand-pipeline-sql.js runs its '
    + 'queries against the real DDL so a fuse cannot be reading a column that does not exist',
});

test('every whitelisted job is a harvest, or carries a justification backed by a real check', () => {
  const fs = require('fs');
  const path = require('path');
  const root = path.join(__dirname, '..', '..');
  for (const n of CA.DISCOVERY_JOBS) {
    if (/harvest/.test(n)) continue;
    const why = JUSTIFIED[n];
    assert.ok(why, `${n} is whitelisted, is not a harvest, and has no justification — justify it or remove it`);
    const cited = why.match(/scripts\/[\w.-]+\.(?:js|mjs|sh)/g) || [];
    assert.ok(cited.length > 0,
      `${n}'s justification cites no enforcing check, so it is prose rather than a claim: ${why}`);
    for (const c of cited) {
      assert.ok(fs.existsSync(path.join(root, c)),
        `${n}'s justification cites ${c}, which does not exist — the claim has nothing behind it`);
    }
  }
});

test('the justification map does not cover jobs that are not whitelisted', () => {
  // A stale justification is how a name gets re-added later without review.
  for (const n of Object.keys(JUSTIFIED)) {
    assert.ok(CA.DISCOVERY_JOBS.includes(n),
      `${n} has a justification but is not whitelisted — remove the stale entry`);
  }
});
