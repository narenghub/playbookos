// ── THE DEVELOPMENT SCHEDULER'S BOOT GUARDS ─────────────────────────────────
//
// Owner directive 2026-11-28: *"Keep real provider calls, outbound communications, financial
// transactions and paid AI execution prohibited."* and *"Verify that all objectives, employee
// fixtures and input data are synthetic."*
//
// `scripts/dev-office-scheduler.js` refuses at boot on both counts. A refusal nobody tests is a
// comment, so this SPAWNS the real script and reads its exit status and its message.
//
// ── WHAT IS AND IS NOT COVERED HERE ─────────────────────────────────────────
//
// Covered: every guard that fires BEFORE the first database query — the deliberate-act markers, the
// production refusals, and the provider-credential check. Those need no Postgres, so they belong in
// the unit suite where they run on every commit.
//
// NOT covered here, and deliberately: the content-based database identification, the schema
// completeness check and the synthetic-objective check, all of which need a real database. They are
// exercised against the live isolated development database when the scheduler actually starts, and
// its output is the evidence. Stating the split because a test file that looked like it covered all
// seven guards would be a worse artifact than one that covers four and says so.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'dev-office-scheduler.js');

/** Runs the entrypoint with a controlled environment. Never inherits the parent's. */
function run(env) {
  const r = spawnSync(process.execPath, [SCRIPT], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    encoding: 'utf8',
    timeout: 20000,
  });
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

const DELIBERATE = {
  M7_5_DEV_CONFIRM: 'yes',
  PLAYNEXA_WORKER_ENV: 'development',
  NODE_ENV: 'development',
};

test('it refuses without the deliberate-act marker', () => {
  const r = run({});
  assert.strictEqual(r.code, 2);
  assert.match(r.out, /M7_5_DEV_CONFIRM must be 'yes'/);
});

test('it refuses when PLAYNEXA_WORKER_ENV is not development', () => {
  const r = run({ M7_5_DEV_CONFIRM: 'yes' });
  assert.strictEqual(r.code, 2);
  assert.match(r.out, /PLAYNEXA_WORKER_ENV must be 'development'/);
});

test('it refuses NODE_ENV=production', () => {
  const r = run({ ...DELIBERATE, NODE_ENV: 'production' });
  assert.strictEqual(r.code, 2);
  assert.match(r.out, /NODE_ENV=production/);
});

test('it refuses to run in the same process as the worker API', () => {
  // Both services exist in the development project. One process holding both would make either
  // impossible to stop without stopping the other.
  const r = run({ ...DELIBERATE, M7_DEV_API: 'yes', DATABASE_URL: 'postgres://x/y' });
  assert.strictEqual(r.code, 2);
  assert.match(r.out, /M7_DEV_API=yes marks the worker API service/);
});

test('it refuses without DATABASE_URL', () => {
  const r = run({ ...DELIBERATE });
  assert.strictEqual(r.code, 2);
  assert.match(r.out, /DATABASE_URL is not set/);
});

// ── THE ONE THAT MATTERS MOST ───────────────────────────────────────────────

const CREDENTIALS = [
  'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'RESEND_API_KEY',
  'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'APOLLO_API_KEY',
  'LINKEDIN_ACCESS_TOKEN', 'GOOGLE_REFRESH_TOKEN', 'STRIPE_SECRET_KEY',
];

for (const key of CREDENTIALS) {
  test(`it refuses to start with ${key} set`, () => {
    const r = run({ ...DELIBERATE, DATABASE_URL: 'postgres://x/y', [key]: 'value-does-not-matter' });
    assert.strictEqual(r.code, 2, `${key} did not stop the scheduler from starting`);
    assert.match(r.out, /provider credential\(s\) are set on this service/);
    assert.match(r.out, new RegExp(key),
      'the refusal must name which credential, or an operator cannot act on it');
  });
}

test('an empty credential variable is not treated as set', () => {
  // Railway returns '' for a variable that exists with no value, and refusing on that would make
  // the guard impossible to satisfy on a service that once had a credential removed.
  //
  // ASSERTED ON THE MESSAGE, NOT THE EXIT CODE, and that distinction is the whole test. Every
  // refusal here exits 2, so `notStrictEqual(code, 2)` cannot tell "the credential guard did not
  // fire" from "it did not fire and the NEXT guard did" — and the next one always fires, because
  // the unreachable DATABASE_URL below is meant to be unreachable. The first version of this test
  // asserted the exit code and failed for exactly that reason: the right answer reported as wrong.
  const r = run({ ...DELIBERATE, DATABASE_URL: 'postgres://x/y', ANTHROPIC_API_KEY: '   ' });
  assert.doesNotMatch(r.out, /provider credential\(s\) are set on this service/,
    'a blank credential was treated as present');
  // And a positive control, so the assertion above cannot pass because the script never ran: a
  // real value in the same slot MUST be caught.
  const control = run({ ...DELIBERATE, DATABASE_URL: 'postgres://x/y', ANTHROPIC_API_KEY: 'sk-x' });
  assert.match(control.out, /provider credential\(s\) are set on this service/);
});

test('the credential list in the test matches the one the script actually checks', () => {
  // Otherwise this file could pass while the script checked a shorter list — the test and the thing
  // it tests agreeing by coincidence rather than by construction.
  //
  // ── WHY THIS NOW READS A MODULE AND NOT THE SCRIPT'S TEXT ────────────────
  //
  // It used to regex `FORBIDDEN_CREDENTIALS = [...]` out of the scheduler. When the list moved into
  // `scripts/lib/office-boot-guard.js` — shared with the synthetic-validation scheduler so the two
  // cannot drift — that regex matched nothing and produced `[]`. It FAILED, which is the right
  // direction for a drift check to fail, and it named the real change.
  //
  // So it reads the list from the module that owns it, and then asserts the scheduler gets its list
  // from THAT module rather than declaring one of its own. Both halves are needed: the first keeps
  // this file honest about the contents, and the second is what stops a scheduler from quietly
  // checking a shorter list while this test reads the long one and passes.
  const GUARD = require('./lib/office-boot-guard');
  assert.deepStrictEqual(GUARD.FORBIDDEN_CREDENTIALS.slice().sort(), CREDENTIALS.slice().sort());

  const src = require('node:fs').readFileSync(SCRIPT, 'utf8');
  const code = require('./js-lex.js').blankCommentsOnly(src);
  assert.match(code, /require\((['"])\.\/lib\/office-boot-guard\1\)/,
    'the scheduler no longer sources its credential list from the shared guard');
  assert.doesNotMatch(code, /FORBIDDEN_CREDENTIALS\s*=/,
    'the scheduler declares its own credential list again — a second copy is correct on the day it '
    + 'is written and silently short a week later');
});
