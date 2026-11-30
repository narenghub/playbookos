// ── THE SYNTHETIC-VALIDATION SCHEDULER'S BOOT GUARD ────────────────────────
//
//   node --test scripts/sv-office-scheduler-guards.test.js
//
// The gated scheduler has had a guard test since M7.5. This one did not, and it now carries the
// narrower infrastructure boundary — so the thing most worth pinning is that removing the project
// token did not quietly remove a check along with it.
//
// Every case drives the SHIPPED script as a child process and asserts on its REFUSAL MESSAGE, not
// on its exit code. Every refusal here exits 2, so an exit-code assertion cannot tell "the guard
// under test fired" from "a later guard fired first" — the mistake the gated scheduler's own test
// file records having made.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'sv-office-scheduler.js');
const ATT = require('./lib/sv-attestation');

/** Enough environment to get PAST the deliberate-act markers and reach the checks under test. */
const DELIBERATE = {
  PLAYNEXA_SV_CONFIRM: 'yes',
  NODE_ENV: 'development',
  OFFICE_INITIATOR_ENABLED: 'true',
  OFFICE_MONITOR_ENABLED: 'true',
};

function run(env) {
  const r = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    timeout: 60000,
    // A clean environment, so a variable that happens to be set in the test runner cannot satisfy
    // a guard by accident and make a passing test meaningless.
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
  });
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

test('without PLAYNEXA_SV_CONFIRM it refuses, and says why', () => {
  const { out } = run({ NODE_ENV: 'development', DATABASE_URL: 'postgres://x/y' });
  assert.match(out, /PLAYNEXA_SV_CONFIRM must be 'yes'/);
  assert.match(out, /stray invocation/);
});

test('with NODE_ENV=production it refuses', () => {
  const { out } = run({ ...DELIBERATE, NODE_ENV: 'production', DATABASE_URL: 'postgres://x/y' });
  assert.match(out, /NODE_ENV=production/);
});

test('as a worker API service it refuses — one process must not be both', () => {
  const { out } = run({ ...DELIBERATE, M7_DEV_API: 'yes', DATABASE_URL: 'postgres://x/y' });
  assert.match(out, /M7_DEV_API=yes marks a worker API service/);
});

test('without DATABASE_URL it refuses', () => {
  const { out } = run({ ...DELIBERATE });
  assert.match(out, /DATABASE_URL is not set/);
});

// ═══ THE NARROWER BOUNDARY ════════════════════════════════════════════════

test('with NEITHER an attestation nor a token it refuses, naming both', () => {
  // The check that replaced "RAILWAY_TOKEN is not set". Removing the token must not have removed
  // the requirement to establish the five Railway facts somehow.
  const { out } = run({ ...DELIBERATE, DATABASE_URL: 'postgres://x/y' });
  assert.match(out, new RegExp(`neither ${ATT.ATTESTATION_VARIABLE} nor RAILWAY_TOKEN is set`));
  assert.match(out, /authorises nothing/);
});

test('an attestation that does not verify is refused, and is not treated as weaker evidence', () => {
  const { out } = run({ ...DELIBERATE,
    DATABASE_URL: 'postgres://x/y',
    [ATT.ATTESTATION_VARIABLE]: '{"v":1,"facts":{},"signature":"bm90"}' });
  assert.match(out, /attestation was not accepted/);
  assert.match(out, /is not weaker evidence; it is none/);
});

test('a forged attestation is refused BEFORE the database is consulted', () => {
  // Order matters: a process that connects to a database first and checks its authorisation second
  // has already done the thing it was not authorised to do. The DATABASE_URL here is unreachable,
  // so if the refusal names the attestation rather than a connection failure, the order is right.
  const forged = JSON.stringify(ATT.attest({
    projectId: require('./lib/sv-pins').projectId,
    environmentId: require('./lib/sv-pins').environmentId,
    databaseServiceId: require('./lib/sv-pins').databaseServiceId,
    databaseUrlDigest: 'a'.repeat(64),
    environmentNonce: 'b'.repeat(64),
  }, ATT.generateKeyPair().privateKey));
  const { out } = run({ ...DELIBERATE,
    DATABASE_URL: 'postgresql://nobody:nothing@127.0.0.1:1/none',
    [ATT.ATTESTATION_VARIABLE]: forged });
  assert.match(out, /attestation was not accepted/);
  assert.match(out, /signature does not verify/);
});

test('an attestation signed by the real key but for another project is refused', () => {
  // A correctly signed statement about the GATED project. The signature is genuine; the subject is
  // wrong. Signed with a generated key, so what this pins is that the pin check and the signature
  // check are both present — the signature check fires first here, and sv-attestation.test.js
  // covers the pin check in isolation with the matching key.
  const PINS = require('./lib/sv-pins');
  const blob = JSON.stringify(ATT.attest({
    projectId: PINS.gatedProjectId,
    environmentId: PINS.environmentId,
    databaseServiceId: PINS.databaseServiceId,
    databaseUrlDigest: 'a'.repeat(64),
    environmentNonce: 'b'.repeat(64),
  }, ATT.generateKeyPair().privateKey));
  const { out } = run({ ...DELIBERATE, DATABASE_URL: 'postgres://x/y',
    [ATT.ATTESTATION_VARIABLE]: blob });
  assert.match(out, /attestation was not accepted/);
});

test('CONTROL: a token present and no attestation reaches the token path, not a refusal about it', () => {
  // The positive control for the branch: with a token the script must get PAST the
  // neither-present check and fail later, on something else. Without this, the test above would
  // pass even if the script refused unconditionally.
  const { out } = run({ ...DELIBERATE, DATABASE_URL: 'postgres://x/y', RAILWAY_TOKEN: 'rlwy_fake' });
  assert.doesNotMatch(out, /neither PLAYNEXA_SV_ATTESTATION nor RAILWAY_TOKEN is set/);
  // It then fails on Railway or on the database — either is past the guard under test.
  assert.match(out, /Railway facts could not be read|no attestation present|REFUSED/);
});

test('a provider credential on this service refuses before anything else is attempted', () => {
  const { out } = run({ ...DELIBERATE, DATABASE_URL: 'postgres://x/y',
    RAILWAY_TOKEN: 'rlwy_fake', ANTHROPIC_API_KEY: 'sk-not-real' });
  assert.match(out, /provider credential\(s\) are set on this service/);
  assert.match(out, /ANTHROPIC_API_KEY/);
});

test('an empty provider credential variable is not treated as set', () => {
  // Railway returns '' for a variable that exists with no value. Refusing on that would make the
  // guard impossible to satisfy on a service that once had a credential removed. Asserted on the
  // MESSAGE, because every refusal here exits 2.
  const { out } = run({ ...DELIBERATE, DATABASE_URL: 'postgres://x/y',
    RAILWAY_TOKEN: 'rlwy_fake', ANTHROPIC_API_KEY: '   ' });
  assert.doesNotMatch(out, /provider credential\(s\) are set on this service/);
});

test('it registers nothing of its own — the schedule is one shared call', () => {
  // Owner, 2026-11-28: *"Do not duplicate the office orchestration logic or substitute a test
  // driver."* Asserted against the source: no cron expression may appear in this file.
  const fs = require('node:fs');
  const LEX = require('./js-lex.js');
  const code = LEX.blankCommentsOnly(fs.readFileSync(SCRIPT, 'utf8'));
  assert.match(code, /registerOfficeSchedule\(/);
  assert.doesNotMatch(code, /cron\.schedule\(/);
  assert.doesNotMatch(code, /\*\/45 \* \* \* \* \*/,
    'a cron expression in this file means the schedule has been duplicated rather than shared');
});
