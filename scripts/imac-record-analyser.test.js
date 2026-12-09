// ── THE ANALYSER, WITH A CONTROL BESIDE EVERY REFUSAL ──────────────────────
//
//   node --test scripts/imac-record-analyser.test.js
//
// Owner acceptance review 2026-11-29, §2: nine defects in how the monitoring package verified
// itself, and *"test these with positive and negative controls."* That instruction is the reason
// this file is twice the length it would otherwise be, and it is right: a checker that fails
// everything passes every negative test, and the first version of `check-synthetic-validation-
// identity-db.js` shipped exactly that — eleven negatives passing while its own positive control
// was broken.
//
// So each defect below is written as a PAIR: records that must be refused, and records differing
// only in the thing under test that must be accepted.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ANALYSER = path.join(__dirname, 'imac-record-analyser.js');

/** Run the analyser over the given records and return {code, out}. */
function run(records, extra = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ana-'));
  const file = path.join(dir, 'continuity.jsonl');
  fs.writeFileSync(file, `${records.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n')}\n`);
  const r = spawnSync(process.execPath, [ANALYSER, '--records', file, ...extra], { encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();

/** A healthy sample, by default from one minute ago, with both endpoints answering. */
const sample = (msAgo, over = {}) => ({
  at: 'sample',
  ts: iso(msAgo),
  pid: 4242,
  sinceLastMs: 60000,
  ok: true,
  readings: [
    { role: 'sv', ok: true, health: { status: 'ok', db: 'connected', production: false } },
    { role: 'gated', ok: true, health: { status: 'ok', db: 'connected', production: false } },
  ],
  ...over,
});

const healthyRun = (n = 5) => [
  { at: 'started', ts: iso(n * 60000 + 1000), pid: 4242 },
  ...Array.from({ length: n }, (_, i) => sample((n - i) * 60000 - 30000)),
];

// ═══ DEFECT 1: substring matching instead of parsing ══════════════════════

test('1. a sample carrying ok=true with a failed required reading is REFUSED', () => {
  // The case `grep -c '"ok":false'` gets backwards in both directions: it matches this line
  // (because the substring is in a nested reading) and it would also match a line where the
  // substring appears in some unrelated field. Neither is reading the record.
  const bad = sample(30000, {
    ok: true,
    readings: [
      { role: 'sv', ok: false, reason: 'db error' },
      { role: 'gated', ok: true },
    ],
  });
  const { code, out } = run([...healthyRun(3), bad],
    ['--require-endpoint', 'sv', '--require-endpoint', 'gated']);
  assert.equal(code, 1);
  assert.match(out, /no sample is counted while a required endpoint failed inside it/);
});

test('1b. CONTROL: the same records with that reading succeeding are ACCEPTED', () => {
  const { code, out } = run(healthyRun(4),
    ['--require-endpoint', 'sv', '--require-endpoint', 'gated']);
  assert.equal(code, 0, out);
  assert.match(out, /EVERY REQUESTED ASSERTION HOLDS/);
});

test('1c. a line that is not JSON is a finding, not a skipped line', () => {
  const { code, out } = run([...healthyRun(3), '{"at":"sample","ts":"2026'],
    ['--require-endpoint', 'sv']);
  assert.equal(code, 1);
  assert.match(out, /records parse cleanly/);
  assert.match(out, /1 line\(s\) are not valid JSON/);
});

// ═══ DEFECT 2: no requirement that every endpoint answered ════════════════

test('2. a sample missing a required endpoint entirely is REFUSED', () => {
  const partial = sample(30000, { readings: [{ role: 'sv', ok: true }] });
  const { code, out } = run([{ at: 'started', ts: iso(120000), pid: 4242 }, partial],
    ['--require-endpoint', 'sv', '--require-endpoint', 'gated']);
  assert.equal(code, 1);
  assert.match(out, /no sample carries a reading for: gated/);
});

test('2b. CONTROL: requiring only the endpoint that is present is ACCEPTED', () => {
  const partial = sample(30000, { readings: [{ role: 'sv', ok: true }] });
  const { code, out } = run([{ at: 'started', ts: iso(120000), pid: 4242 }, partial],
    ['--require-endpoint', 'sv']);
  assert.equal(code, 0, out);
});

// ═══ DEFECT 3: PID compared as text, freshness not required ═══════════════

test('3. pid 4242 does not satisfy a requirement for pid 424', () => {
  // `grep 424` and a substring compare both accept this. Numeric equality does not.
  const { code, out } = run(healthyRun(3), ['--require-pid', '424']);
  assert.equal(code, 1);
  assert.match(out, /wanted exactly 424/);
});

test('3b. CONTROL: the exact pid is ACCEPTED', () => {
  const { code, out } = run(healthyRun(3), ['--require-pid', '4242']);
  assert.equal(code, 0, out);
});

test('3c. a successful sample from BEFORE the moment in question does not count', () => {
  // Install and recovery both ask "did the process launchd just started produce a sample?" An
  // older successful sample from a possibly dead process answered yes in the first version.
  const old = [{ at: 'started', ts: iso(7200000), pid: 4242 }, sample(3600000)];
  const { code, out } = run(old, ['--require-pid', '4242', '--fresh-after', iso(600000)]);
  assert.equal(code, 1);
  assert.match(out, /nothing successful after/);
});

test('3d. CONTROL: a successful sample after that moment is ACCEPTED', () => {
  const recs = [{ at: 'started', ts: iso(300000), pid: 4242 }, sample(30000)];
  const { code, out } = run(recs, ['--require-pid', '4242', '--fresh-after', iso(600000)]);
  assert.equal(code, 0, out);
});

// ═══ DEFECT 4: recovery accepted on a new process alone ══════════════════

test('4. a restarted process that produced only a started record is REFUSED', () => {
  // The exact shape recovery used to accept: a new pid, a new `started` record, and no sample.
  const recs = [
    { at: 'started', ts: iso(600000), pid: 1111 },
    sample(540000, { pid: 1111 }),
    { at: 'started', ts: iso(30000), pid: 2222 },
  ];
  const { code, out } = run(recs, ['--require-pid', '2222', '--fresh-after', iso(60000)]);
  assert.equal(code, 1);
  assert.match(out, /a fresh successful sample from the required process exists/);
});

test('4b. a restarted process whose sample FAILED is also REFUSED', () => {
  const recs = [
    { at: 'started', ts: iso(30000), pid: 2222 },
    sample(10000, { pid: 2222, ok: false, reason: 'db disconnected', readings: [{ role: 'sv', ok: false }] }),
  ];
  const { code } = run(recs, ['--require-pid', '2222', '--fresh-after', iso(60000)]);
  assert.equal(code, 1);
});

test('4c. CONTROL: a restarted process with a fresh successful sample is ACCEPTED', () => {
  const recs = [
    { at: 'started', ts: iso(30000), pid: 2222 },
    sample(10000, { pid: 2222, sinceLastMs: 20000 }),
  ];
  const { code, out } = run(recs, ['--require-pid', '2222', '--fresh-after', iso(60000)]);
  assert.equal(code, 0, out);
});

// ═══ DEFECT 8: the window inferred from the file ═════════════════════════

test('8. a 72h window that has not elapsed is REFUSED, however good the samples', () => {
  const { code, out } = run(healthyRun(5),
    ['--window-start', iso(3600000), '--window-hours', '72', '--require-endpoint', 'sv']);
  assert.equal(code, 1);
  assert.match(out, /window has elapsed/);
  assert.match(out, /An unfinished window is not a passed one/);
});

test('8b. a window whose samples cover only its last hour is REFUSED', () => {
  // The monitor-restarted-at-hour-70 case. The file looks healthy; the window is not covered.
  const recs = [
    { at: 'started', ts: iso(3600000), pid: 4242 },
    ...Array.from({ length: 30 }, (_, i) => sample(3600000 - i * 115000, { sinceLastMs: 115000 })),
  ];
  const { code, out } = run(recs,
    ['--window-start', iso(73 * 3600000), '--window-hours', '72', '--require-endpoint', 'sv']);
  assert.equal(code, 1);
  assert.match(out, /the window is covered by successful samples/);
});

test('8c. CONTROL: an elapsed window covered end to end is ACCEPTED', () => {
  // Two-minute samples across a short declared window, with a generous gap tolerance.
  const startAgo = 1800000;
  const recs = [
    { at: 'started', ts: iso(startAgo + 1000), pid: 4242 },
    ...Array.from({ length: 16 }, (_, i) => sample(startAgo - i * 110000, { sinceLastMs: 110000 })),
  ];
  const { code, out } = run(recs, ['--window-start', iso(startAgo),
    '--window-hours', '0.4', '--max-gap-seconds', '300', '--require-endpoint', 'sv']);
  assert.equal(code, 0, out);
  assert.match(out, /no gap over 300s/);
});

test('8d. a gap_detected record inside the window is a finding', () => {
  const startAgo = 1800000;
  const recs = [
    { at: 'started', ts: iso(startAgo + 1000), pid: 4242 },
    ...Array.from({ length: 16 }, (_, i) => sample(startAgo - i * 110000, { sinceLastMs: 110000 })),
    { at: 'gap_detected', ts: iso(startAgo - 500000), pid: 4242, gapAcrossRestartMs: 900000 },
  ];
  const { code, out } = run(recs, ['--window-start', iso(startAgo),
    '--window-hours', '0.4', '--max-gap-seconds', '300', '--require-endpoint', 'sv']);
  assert.equal(code, 1);
  assert.match(out, /no monitoring gap was recorded inside the window/);
});

// ═══ DEFECT 9: stale files, clock anomalies, lost writes ═════════════════

test('9. a records file that stopped growing is REFUSED as stale', () => {
  const recs = [{ at: 'started', ts: iso(7200000), pid: 4242 }, sample(3600000)];
  const { code, out } = run(recs, ['--max-sample-age-seconds', '180']);
  assert.equal(code, 1);
  assert.match(out, /the newest sample is fresh/);
  assert.match(out, /reads exactly like one that never had a problem/);
});

test('9b. CONTROL: a file still growing is ACCEPTED', () => {
  const { code, out } = run(healthyRun(3), ['--max-sample-age-seconds', '180']);
  assert.equal(code, 0, out);
});

test('9c. a timestamp that moves backwards is a clock anomaly', () => {
  const recs = [
    { at: 'started', ts: iso(300000), pid: 4242 },
    sample(240000),
    sample(280000),      // earlier than the one before it
  ];
  const { code, out } = run(recs);
  assert.equal(code, 1);
  assert.match(out, /the clock is coherent across the records/);
});

test('9d. a timestamp in the future is a clock anomaly', () => {
  const { code, out } = run([{ at: 'started', ts: iso(300000), pid: 4242 }, sample(-3600000)]);
  assert.equal(code, 1);
  assert.match(out, /dated in the future/);
});

test('9e. sinceLastMs disagreeing with the wall clock is a clock anomaly', () => {
  // The sampler's own interval measurement against the timestamps it wrote. If these disagree,
  // gap measurement — the file's entire purpose — cannot be trusted.
  const recs = [
    { at: 'started', ts: iso(400000), pid: 4242 },
    sample(360000),
    sample(300000, { sinceLastMs: 600000 }),   // claims 10 min; the stamps are 60s apart
  ];
  const { code, out } = run(recs);
  assert.equal(code, 1);
  assert.match(out, /sinceLastMs=600000 against a wall-clock delta of 60000/);
});

test('9f. CONTROL: a restart does not count as a sinceLastMs anomaly', () => {
  // Across a restart sinceLastMs restarts from the new process's own clock, and
  // gapAcrossRestartMs carries the real figure. Comparing them there would invent an anomaly, so
  // the check is same-process only -- and this control is what pins that.
  const recs = [
    { at: 'started', ts: iso(400000), pid: 1111 },
    sample(360000, { pid: 1111 }),
    { at: 'started', ts: iso(120000), pid: 2222 },
    sample(60000, { pid: 2222, sinceLastMs: 500, gapAcrossRestartMs: 300000 }),
  ];
  const { code, out } = run(recs);
  assert.equal(code, 0, out);
});

test('9g. samples that were taken and could not be written are a finding', () => {
  const recs = [
    { at: 'started', ts: iso(300000), pid: 4242 },
    sample(240000),
    sample(30000, { writeFailuresBefore: 3, writeFailureDetail: 'ENOSPC: no space left on device' }),
  ];
  const { code, out } = run(recs);
  assert.equal(code, 1);
  assert.match(out, /3 sample\(s\) were taken and could not be written/);
  assert.match(out, /The silence they leave is not an absence of samples/);
});

// ═══ IT REFUSES TO JUDGE RATHER THAN PASSING VACUOUSLY ═══════════════════

test('an empty records file is exit 2 — refused, not passed', () => {
  // "No findings" over an empty file is the shape of the credential audit that printed
  // "NO FINDINGS across 5 services" having read nothing at all.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ana-empty-'));
  const file = path.join(dir, 'continuity.jsonl');
  fs.writeFileSync(file, '');
  const r = spawnSync(process.execPath, [ANALYSER, '--records', file], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(`${r.stdout}${r.stderr}`, /no parsable records/);
});

test('a missing records file is exit 2, not exit 0', () => {
  const r = spawnSync(process.execPath,
    [ANALYSER, '--records', path.join(os.tmpdir(), 'nope-does-not-exist.jsonl')], { encoding: 'utf8' });
  assert.equal(r.status, 2);
});

test('it never claims the office ran a cycle', () => {
  const { out } = run(healthyRun(3));
  assert.match(out, /API availability alone is not autonomous-office/);
});

// ── THE INSTRUMENT MUST FAIL WHEN NOTHING SUCCEEDED ───────────────────────
//
// Found by a negative control against the LIVE endpoint with a deliberately wrong artifact pin.
// The sampler behaved perfectly: every sample `ok:false`, `identityDrift:true`, with the reason
// spelled out. The analyser printed `3 sample(s) · 0 successful` and then
// "EVERY REQUESTED ASSERTION HOLDS", exit 0.
//
// Owner, 2026-11-29 §2: *"Require top-level sample success and successful readings from every
// required endpoint."* The second half was implemented — no sample may be COUNTED while a required
// reading failed — and the first never was, so a seventy-two hour run in which every single sample
// failed its identity check would have been reported as fully compliant. That is the exact failure
// the monitoring package exists to make impossible, sitting inside the package.
{
  const drifted = (ts, reason) => JSON.stringify({
    at: 'sample', ts, pid: 4242, ok: false,
    readings: [{ role: 'synthetic-validation', origin: 'https://x.invalid', status: 200,
      health: { status: 'ok' }, identityDrift: true, ok: false, reason }],
  });
  const clean = (ts) => JSON.stringify({
    at: 'sample', ts, pid: 4242, ok: true,
    readings: [{ role: 'synthetic-validation', origin: 'https://x.invalid', status: 200,
      health: { status: 'ok' }, ok: true }],
  });
  const started = (ts) => JSON.stringify({
    at: 'started', ts, pid: 4242, host: 'h',
    endpoints: [{ role: 'synthetic-validation', origin: 'https://x.invalid' }],
  });
  const now = () => new Date().toISOString();

  test('it FAILS when every sample failed its identity pin', () => {
    const r = run([started(now()), drifted(now(), 'artifact abc where def was expected'),
      drifted(now(), 'artifact abc where def was expected')],
    ['--require-endpoint', 'synthetic-validation', '--max-sample-age-seconds', '600']);
    assert.strictEqual(r.code, 1,
      'zero successful samples must exit 1 — this is the defect that made the instrument report a '
      + `total failure as full compliance. Output was:\n${r.out}`);
    assert.match(r.out, /at least one sample succeeded/);
    assert.match(r.out, /NONE succeeded/);
    // The reason must travel into the verdict: "nothing succeeded" without saying why sends the
    // reader back to the raw records at the moment they most need the summary.
    assert.match(r.out, /artifact abc where def was expected/);
  });

  test('it FAILS when only SOME samples failed, and names the first', () => {
    const r = run([started(now()), clean(now()), drifted(now(), 'commit aaa where bbb was expected')],
      ['--require-endpoint', 'synthetic-validation', '--max-sample-age-seconds', '600']);
    assert.strictEqual(r.code, 1,
      `a pin mismatch inside the window is a failure, not a blip. Output was:\n${r.out}`);
    assert.match(r.out, /every sample succeeded/);
    assert.match(r.out, /commit aaa where bbb was expected/);
  });

  // CONTROL: the same assertions must PASS on records that are genuinely clean, or the two above
  // would be satisfied by an analyser that simply fails everything.
  test('CONTROL: clean records still pass both new assertions', () => {
    const r = run([started(now()), clean(now()), clean(now())],
      ['--require-endpoint', 'synthetic-validation', '--max-sample-age-seconds', '600']);
    assert.strictEqual(r.code, 0, r.out.slice(0, 600));
    assert.match(r.out, /ok {4}at least one sample succeeded/);
    assert.match(r.out, /ok {4}every sample succeeded/);
  });
}

// ═══ DEFECT 10: the sample assertion read the FILE while claiming the WINDOW ══
//
// The assertion added for defect 9 said, in its own comment, "every sample IN THE WINDOW must have
// succeeded" — and then filtered every sample in the file. So one transient failure anywhere in the
// record vetoed every window declared afterwards, permanently, and the instrument could never
// accept a window again however clean that window was.
//
// Measured on the office iMac, 2026-12-08, from 11,562 real records: a single `gated fetch failed`
// at 2026-12-04T01:18:26.648Z — 22h42m BEFORE the declared start — refused a window the SAME RUN
// had just reported as covered by 4320 successful samples with no gap over 300s. Both lines were
// printed three apart:
//
//     ok    the window is covered by successful samples — 4320 successful sample(s), no gap over 300s
//     FAIL  every sample succeeded
//             1 of 11562 sample(s) failed — first at 2026-12-04T01:18:26.648Z: gated fetch failed
//
// The pair below is the point: scoping must not become a way to HIDE a failure, so the out-of-window
// failure is still named in the detail, and a failure INSIDE the window must still veto.
{
  const startAgo = 1800000;                       // window: 30 min ago → 6 min ago (0.4h)
  const windowArgs = ['--window-start', iso(startAgo), '--window-hours', '0.4',
    '--max-gap-seconds', '300', '--require-endpoint', 'sv', '--require-endpoint', 'gated'];

  const failingReadings = [
    { role: 'sv', ok: true, health: { status: 'ok', db: 'connected', production: false } },
    { role: 'gated', ok: false, reason: 'fetch failed' },
  ];

  // A DIFFERENT pid on purpose. The clock check compares sinceLastMs against the wall-clock delta
  // only for consecutive samples sharing a pid, so a same-pid failure ten minutes earlier would
  // manufacture a clock anomaly and the test would pass for the wrong reason. It is also what the
  // real records look like: the failure was pid 82683, the live process 95560.
  const failedBefore = sample(startAgo + 600000, { pid: 4241, ok: false, readings: failingReadings });
  const windowSamples = Array.from({ length: 16 },
    (_, i) => sample(startAgo - i * 110000, { sinceLastMs: 110000 }));
  const startedRec = { at: 'started', ts: iso(startAgo + 700000), pid: 4241 };

  test('10. a failed sample BEFORE the declared window does not veto the window', () => {
    const { code, out } = run([startedRec, failedBefore, ...windowSamples], windowArgs);
    assert.equal(code, 0, `a failure outside the interval asked about is not an answer to it. `
      + `Output was:\n${out}`);
    assert.match(out, /ok {4}every sample in the window succeeded/);
    // Named, never silently dropped — otherwise this fix is a way to bury a blip by declaring a
    // window around it.
    assert.match(out, /outside the declared window/);
    assert.match(out, /2026|failed sample/);
  });

  test('10b. CONTROL: a failed sample INSIDE the declared window DOES veto it', () => {
    // Same timestamps and same sinceLastMs as the clean run, so the only difference is the thing
    // under test. Replacing a sample rather than inserting one keeps every wall-clock delta intact.
    const withFailureInside = windowSamples.map((s, i) => (i === 3
      ? { ...s, ok: false, readings: failingReadings } : s));
    const { code, out } = run([startedRec, ...withFailureInside], windowArgs);
    assert.equal(code, 1, `a failure inside the declared window must still refuse it. `
      + `Output was:\n${out}`);
    assert.match(out, /every sample in the window succeeded/);
    assert.match(out, /fetch failed/);
  });

  test('10c. CONTROL: with NO window declared the scope is still the whole file', () => {
    // Status-report mode. The fix must not make failures disappear in general — only stop one
    // outside a declared interval from answering a question about that interval.
    const { code, out } = run([startedRec, failedBefore, ...windowSamples],
      ['--require-endpoint', 'sv', '--require-endpoint', 'gated']);
    assert.equal(code, 1, `without a window the whole file IS the question. Output was:\n${out}`);
    assert.match(out, /every sample succeeded/);
    assert.doesNotMatch(out, /every sample in the window succeeded/);
  });

  test('10d. CONTROL: a clean window reports no out-of-window note at all', () => {
    const { code, out } = run([startedRec, ...windowSamples], windowArgs);
    assert.equal(code, 0, out);
    assert.doesNotMatch(out, /outside the declared window/);
  });
}
