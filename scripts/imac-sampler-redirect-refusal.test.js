// ── THE SAMPLER MUST NOT FOLLOW A REDIRECT, AND MUST CHECK IDENTITY ────────
//
//   node --test scripts/imac-sampler-redirect-refusal.test.js
//
// Owner directive 2026-11-29 (third), point 4: *"Pin the exact approved HTTPS endpoint and reject
// redirects to unapproved destinations"* and *"Verify expected environment identity,
// production=false, database connectivity and deployed artifact identity."*
//
// ── WHY A STUB AND NOT A LIVE ENDPOINT ─────────────────────────────────────
//
// There is no reachable HTTPS endpoint that answers `/health` with a 3xx, and standing one up means
// a self-signed certificate plus `NODE_TLS_REJECT_UNAUTHORIZED=0` — normalising the disabling of
// TLS verification in order to test a safety property. So the sampler is run as a real child
// process with `node -r <preload>`, and the preload replaces `globalThis.fetch` before the sampler
// loads. The code under test is the shipped file, unmodified; only the network is replaced.
//
// Asserting this by reading the source would have been the alternative, and `redirect: 'manual'` is
// exactly the kind of one-word option whose absence nobody notices — `fetch` follows up to twenty
// redirects by default, so the DEFAULT is the unsafe behaviour and the safety depends on a single
// argument being present. That is worth a test that runs.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SAMPLER = path.join(__dirname, 'imac-continuity-sampler.js');

/** A preload module that replaces fetch with a canned response, then lets the sampler run. */
function preload(response) {
  return `
'use strict';
globalThis.fetch = async (url) => {
  const r = ${JSON.stringify(response)};
  return {
    status: r.status,
    url: r.servedBy || String(url),
    headers: { get: (h) => (h.toLowerCase() === 'location' ? (r.location || null) : null) },
    json: async () => { if (!r.body) throw new Error('no body'); return r.body; },
  };
};
`;
}

/** Run the shipped sampler for a single tick against a stubbed fetch, and return its records. */
function runWith(response, extraArgs = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'samp-redir-'));
  const pre = path.join(dir, 'preload.js');
  const out = path.join(dir, 'records.jsonl');
  fs.writeFileSync(pre, preload(response));
  try {
    execFileSync(process.execPath, [
      '-r', pre, SAMPLER,
      '--endpoint', 'sv=https://sv-api.example.invalid',
      '--interval-seconds', '10',
      // One tick: a window shorter than the interval ends after the first sample.
      '--duration-hours', '0.0001',
      '--out', out,
      ...extraArgs,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
  } catch (e) {
    // A non-zero exit is legitimate here (the window ends early); the records are the result.
    if (!fs.existsSync(out)) throw e;
  }
  const records = fs.readFileSync(out, 'utf8').trim().split('\n')
    .filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
  fs.rmSync(dir, { recursive: true, force: true });
  return records;
}

const healthy = {
  status: 200,
  body: { status: 'ok', db: 'connected', production: false, service: 'sv-worker-api',
    commit: 'abc1234567890' },
};
const firstSample = (recs) => recs.find((r) => r.at === 'sample');

test('CONTROL: a healthy, correctly-identified endpoint is a successful sample', () => {
  const s = firstSample(runWith(healthy));
  assert.ok(s, 'no sample was recorded');
  assert.equal(s.ok, true, `expected ok, got: ${s.readings[0].reason}`);
  assert.equal(s.readings[0].health.production, false);
  assert.ok(s.pid > 0, 'every record must carry its pid');
});

test('a 301 is refused, not followed, and names its Location', () => {
  const s = firstSample(runWith({
    status: 301, location: 'https://somewhere-else.example.invalid/health',
  }));
  assert.equal(s.ok, false, 'a redirect must not be a successful sample');
  assert.equal(s.readings[0].redirectTo, 'https://somewhere-else.example.invalid/health');
  assert.match(s.readings[0].reason, /redirected/);
});

test('a 302 with no Location header is still refused', () => {
  const s = firstSample(runWith({ status: 302 }));
  assert.equal(s.ok, false);
  assert.equal(s.readings[0].redirectTo, '(no location header)');
});

test('a 200 served by another origin is refused', () => {
  const s = firstSample(runWith({ ...healthy, servedBy: 'https://not-the-approved-host.invalid/health' }));
  assert.equal(s.ok, false, 'an unapproved origin must not be a successful sample');
  assert.match(s.readings[0].reason, /origin other than the approved one/);
});

test('production: true is refused — this monitor is not for production', () => {
  const s = firstSample(runWith({ status: 200,
    body: { status: 'ok', db: 'connected', production: true } }));
  assert.equal(s.ok, false);
  assert.match(s.readings[0].reason, /production true/);
});

test('an ABSENT production field is refused, not treated as false', () => {
  // The distinction that matters: an endpoint which stopped publishing the field tells us nothing,
  // and nothing is not reassurance. A default of `false` here would have turned silence into a pass.
  const s = firstSample(runWith({ status: 200, body: { status: 'ok', db: 'connected' } }));
  assert.equal(s.ok, false);
  assert.match(s.readings[0].reason, /production absent/);
});

test('a disconnected database is refused', () => {
  const s = firstSample(runWith({ status: 200,
    body: { status: 'ok', db: 'disconnected', production: false } }));
  assert.equal(s.ok, false);
  assert.match(s.readings[0].reason, /db disconnected/);
});

test('a 500 is refused and the reason names the status', () => {
  const s = firstSample(runWith({ status: 500, body: { status: 'error' } }));
  assert.equal(s.ok, false);
  assert.match(s.readings[0].reason, /status 500/);
});

test('a commit other than the expected one is refused as drift', () => {
  const s = firstSample(runWith(healthy, ['--expect-commit', 'sv=9999999']));
  assert.equal(s.ok, false);
  assert.equal(s.readings[0].commitDrift, true);
  assert.match(s.readings[0].reason, /commit abc1234 where 9999999 was expected/);
});

test('CONTROL: the expected commit matching is a successful sample', () => {
  // The WHOLE value. An abbreviated expectation no longer matches, deliberately — see below.
  const s = firstSample(runWith(healthy, ['--expect-commit', 'sv=abc1234567890']));
  assert.equal(s.ok, true, `expected ok, got: ${s.readings[0] && s.readings[0].reason}`);
  assert.notEqual(s.readings[0].commitDrift, true);
});

test('a commit sharing only the first 7 characters is refused', () => {
  // Both sides used to be truncated to 7 before comparing, so these compared EQUAL. Git
  // abbreviates to 7 for display and resolves on the full object id for exactly this reason: 7 hex
  // is a fine label and a poor identity. This test is the defect, written down.
  const s = firstSample(runWith(healthy, ['--expect-commit', 'sv=abc1234ffffff']));
  assert.equal(s.ok, false, 'a 7-character prefix match was accepted as the same commit');
  assert.equal(s.readings[0].commitDrift, true);
  // And the message must not be "commit abc1234 where abc1234 was expected", which is what an
  // abbreviated display says at the one moment the abbreviation is the problem.
  assert.match(s.readings[0].reason,
    /commit abc1234567890 where abc1234ffffff was expected \(they share a 7-character prefix\)/);
});

// ── A PIN THAT PASSES WHEN THE FIELD IS ABSENT IS NOT A PIN ────────────────
//
// This is not a hypothetical. The synthetic-validation API is deployed by UPLOAD rather than from
// git, so `RAILWAY_GIT_COMMIT_SHA` was unset and `/health` answered `commit: null`. The previous
// condition read `want && body && body.commit && …`, so a 72-hour run would have reported the pin
// satisfied every minute while comparing against nothing — a monitor confirming an identity it
// never read.
test('an expected commit that the endpoint does not report is a FAILURE, not a pass', () => {
  const noCommit = { status: 200,
    body: { status: 'ok', db: 'connected', production: false, service: 'sv-worker-api', commit: null } };
  const s = firstSample(runWith(noCommit, ['--expect-commit', 'sv=abc1234']));
  assert.equal(s.ok, false, 'an unevaluable pin was treated as satisfied');
  assert.match(s.readings[0].reason, /commit absent where abc1234 was expected/);
  assert.equal(s.readings[0].identityDrift, true);
});

test('the same holds for the artifact digest, which is the load-bearing identity', () => {
  // Owner, 2026-11-25: *"An environment variable containing a commit SHA alone is not proof of
  // deployed code identity."* The digest is measured by the serving process over its own files, so
  // it is the pin that cannot be satisfied by a mislabelled deploy — and a missing one is a
  // finding, not a formality.
  const s = firstSample(runWith(healthy, ['--expect-artifact', 'sv=deadbeefdeadbeef']));
  assert.equal(s.ok, false);
  assert.match(s.readings[0].reason, /artifact absent where deadbeefdeadbee/);

  const withDigest = { status: 200,
    body: { ...healthy.body, artifact: 'deadbeefdeadbeef', environment: 'env-1' } };
  const good = firstSample(runWith(withDigest,
    ['--expect-artifact', 'sv=deadbeefdeadbeef', '--expect-environment', 'sv=env-1']));
  assert.equal(good.ok, true,
    `CONTROL failed: ${good.readings[0] && good.readings[0].reason}`);

  const wrongEnv = firstSample(runWith(withDigest,
    ['--expect-artifact', 'sv=deadbeefdeadbeef', '--expect-environment', 'sv=env-2']));
  assert.equal(wrongEnv.ok, false, 'an endpoint in the wrong environment was accepted');
  assert.match(wrongEnv.readings[0].reason, /environment env-1 where env-2 was expected/);
});

test('--expect-artifact for a role with no --endpoint is refused at startup', () => {
  // The same refusal --expect-commit has. A pin naming a role that is not being sampled is a pin
  // that silently measures nothing, which is the defect this whole group is about.
  assert.throws(() => runWith(healthy, ['--expect-artifact', 'gated=abc']),
    /which has no --endpoint|Command failed/);
});
