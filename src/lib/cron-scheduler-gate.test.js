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
test('the discovery whitelist contains only harvests', () => {
  for (const n of CA.DISCOVERY_JOBS) {
    assert.match(n, /harvest/, `${n} is whitelisted but is not a harvest — justify it or remove it`);
  }
});
