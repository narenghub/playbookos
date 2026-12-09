#!/usr/bin/env node
// ── READING THE CONTINUITY RECORDS AS RECORDS ───────────────────────────────
//
//   node imac-record-analyser.js --records <path> [assertions…]
//
//   exit 0 = every requested assertion holds · 1 = at least one does not · 2 = refused to judge
//
// ── WHY THIS REPLACED SHELL ─────────────────────────────────────────────────
//
// The first version of the monitoring package verified itself with `grep -c '"at":"sample"'` and
// `grep -c '"ok":false'` over the records file, and decided things from the counts. Owner's
// acceptance review of 2026-11-29 found what that cannot do, and every item was right:
//
//   • `grep '"ok":false'` matches that string ANYWHERE in the line. A sample whose top-level `ok`
//     is true but which contains a failed reading matches; so does a nested field that happens to
//     spell it. Counting substrings is not reading records.
//   • Nothing required a reading from EVERY endpoint. A sample that reached one API and not the
//     other counted as a sample.
//   • `launchctl list | grep LABEL | awk '{print $1}'` compared PIDs as text, and never checked
//     that the successful sample came from the process launchd had just started.
//   • Recovery was accepted on a new pid and a new `started` record — neither of which is a
//     successful sample. A process that launches, fails every reading and sits there satisfied it.
//   • A 72-hour window was whatever the records happened to span, so a monitor restarted at hour
//     70 could present two hours as the window.
//   • Nothing noticed a stale file, a clock that moved backwards, or samples that were taken and
//     could not be written.
//
// Each of those is now an explicit assertion with a name, and each is tested in
// `imac-record-analyser.test.js` with a positive control beside it — because a checker that
// refuses everything passes every negative test.
//
// ── WHAT IT WILL NOT DO ─────────────────────────────────────────────────────
//
// It never concludes that the autonomous office worked. Every record it reads describes an HTTP
// health endpoint. Scheduler heartbeat age, run terminality, employee lifecycle, alerts and memory
// recall come from the database and are a separate body of evidence; this file says so in its own
// output so a reading of it cannot be quoted as cycle evidence.

'use strict';

const fs = require('node:fs');

const argv = process.argv.slice(2);
const arg = (n, d = null) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const args = (n) => argv.reduce((a, v, i) => (v === `--${n}` && argv[i + 1] ? [...a, argv[i + 1]] : a), []);
const has = (n) => argv.includes(`--${n}`);

const RECORDS = arg('records');
const REQUIRED = args('require-endpoint');
const WINDOW_START = arg('window-start');
const WINDOW_HOURS = Number(arg('window-hours', '72'));
const INTERVAL_S = Number(arg('interval-seconds', '60'));
const MAX_GAP_S = Number(arg('max-gap-seconds', String(Math.max(300, INTERVAL_S * 5))));
const REQUIRE_PID = arg('require-pid');
const FRESH_AFTER = arg('fresh-after');
const MAX_AGE_S = Number(arg('max-sample-age-seconds', String(Math.max(180, INTERVAL_S * 3))));
const CLOCK_TOLERANCE_S = Number(arg('clock-tolerance-seconds', '120'));
const AS_JSON = has('json');

// The declared window as bounds, or null when none was declared or the date is unusable.
// Deliberately read-only and non-exiting: deciding whether a date is acceptable belongs to
// section 6, which refuses with exit 2 and says why. This exists so that assertions ABOUT the
// window can be scoped to it without each one re-deriving the arithmetic.
const windowBounds = () => {
  if (!WINDOW_START) return null;
  const start = Date.parse(WINDOW_START);
  if (!Number.isFinite(start)) return null;
  return { start, end: start + WINDOW_HOURS * 3600 * 1000 };
};

if (!RECORDS) {
  process.stderr.write('REFUSED  --records <path> is required\n');
  process.exit(2);
}

const findings = [];
const passes = [];
const fail = (name, detail) => findings.push({ name, detail });
const pass = (name, detail) => passes.push({ name, detail });

// ── 1. PARSE. A LINE THAT IS NOT JSON IS A FINDING, NOT A SKIP ─────────────
let raw;
try {
  raw = fs.readFileSync(RECORDS, 'utf8');
} catch (e) {
  process.stderr.write(`REFUSED  the records file could not be read: ${String(e.message).slice(0, 160)}\n`);
  process.exit(2);
}
const lines = raw.split('\n').filter((l) => l.trim() !== '');
const records = [];
let unparsable = 0;
for (const l of lines) {
  try { records.push(JSON.parse(l)); } catch { unparsable += 1; }
}
if (!records.length) {
  process.stderr.write('REFUSED  no parsable records. There is nothing to judge, and "no findings" '
    + 'over an empty file is the error this analyser exists to prevent.\n');
  process.exit(2);
}
if (unparsable) {
  // Truncated lines mean the file was being written when it was copied, or a write was cut short.
  // Either way the evidence is incomplete and saying so is the job.
  fail('records parse cleanly', `${unparsable} line(s) are not valid JSON`);
} else {
  pass('records parse cleanly', `${records.length} record(s)`);
}

const ts = (r) => Date.parse(r && r.ts);
const samples = records.filter((r) => r.at === 'sample' && Number.isFinite(ts(r)));
if (!samples.length) {
  fail('there is at least one sample', 'the file holds records but none of them is a sample');
}

// ── 2. A SUCCESSFUL SAMPLE MEANS TOP-LEVEL ok AND EVERY REQUIRED ENDPOINT ──
//
// Two conditions, because either alone is satisfiable without the other: a sample can carry ok
// true while a reading inside it failed, and a sample can carry a healthy reading for one role
// while the role that matters is absent entirely.
const rolesIn = (s) => new Set((s.readings || []).map((d) => String(d.role)));
const goodSample = (s) => {
  if (s.ok !== true) return false;
  for (const role of REQUIRED) {
    const d = (s.readings || []).find((x) => String(x.role) === role);
    if (!d || d.ok !== true) return false;
  }
  return true;
};
const good = samples.filter(goodSample);

if (REQUIRED.length) {
  const missing = REQUIRED.filter((role) => !samples.some((s) => rolesIn(s).has(role)));
  if (missing.length) {
    fail('every required endpoint appears in the records',
      `no sample carries a reading for: ${missing.join(', ')}`);
  } else {
    pass('every required endpoint appears in the records', REQUIRED.join(', '));
  }
  const partial = samples.filter((s) => s.ok === true && !goodSample(s));
  if (partial.length) {
    fail('no sample is counted while a required endpoint failed inside it',
      `${partial.length} sample(s) carry ok=true with a required reading failing or absent — this `
      + 'is the case a substring count cannot see');
  } else {
    pass('no sample is counted while a required endpoint failed inside it');
  }

  // ── AND AT LEAST ONE SAMPLE MUST ACTUALLY HAVE SUCCEEDED ─────────────────
  //
  // This is the assertion that was missing, and its absence made the instrument useless in the one
  // case it exists for. Owner, 2026-11-29 §2: *"Require top-level sample success and successful
  // readings from every required endpoint."* I implemented the second half — no sample may be
  // COUNTED while a required reading failed — and never the first.
  //
  // Measured, with a wrong artifact pin against the live endpoint: `3 sample(s) · 0 successful`,
  // every sample carrying ok=false with the reason spelled out, and the verdict
  // "EVERY REQUESTED ASSERTION HOLDS", exit 0. A seventy-two hour run in which every single sample
  // failed its identity check would have been reported as fully compliant. The sampler was right
  // throughout; the thing that judges it was not.
  if (!good.length) {
    const why = samples.map((s) => (s.readings || [])
      .filter((d) => d && d.ok !== true && d.reason).map((d) => `${d.role}: ${d.reason}`))
      .flat();
    fail('at least one sample succeeded',
      `${samples.length} sample(s) recorded and NONE succeeded`
      + `${why.length ? ` — ${[...new Set(why)].slice(0, 3).join(' · ')}` : ''}`);
  } else {
    pass('at least one sample succeeded', `${good.length} of ${samples.length}`);
  }

  // Every sample in the window must have succeeded, not merely one. A pin mismatch means the
  // deployment being sampled is not the one under test, and for an acceptance window that is a
  // failure rather than a blip — so the count is compared, and the first reason is named.
  //
  // ── SCOPE. THE COMMENT ABOVE SAID "IN THE WINDOW"; THE CODE READ THE WHOLE FILE ───────────
  //
  // This filtered every sample in the FILE while claiming to judge the window, so one transient
  // failure anywhere in the record vetoed every window declared afterwards, permanently.
  //
  // Measured on the office iMac, 2026-12-08: a single `gated fetch failed` at
  // 2026-12-04T01:18:26.648Z — 1 of 11,562 samples, 22h42m BEFORE the declared start — refused a
  // window the analyser had, three lines earlier, reported as covered by 4320 successful samples
  // with no gap over 300s. Both statements were printed in the same run.
  //
  // A window is a question about an interval. An event outside it is not an answer. With no
  // window declared the scope stays the whole file, because then the whole file is the question.
  // Failures outside a declared window are still NAMED in the detail — they must not veto the
  // verdict and they must not vanish either, or this becomes a way to hide a blip by declaring a
  // window around it.
  const W = windowBounds();
  const scoped = W ? samples.filter((s) => ts(s) >= W.start && ts(s) <= W.end) : samples;
  const label = W ? 'every sample in the window succeeded' : 'every sample succeeded';
  const bad = scoped.filter((s) => !goodSample(s));
  const outside = W ? samples.filter((s) => !goodSample(s) && (ts(s) < W.start || ts(s) > W.end)) : [];
  const alsoOutside = outside.length
    ? ` (NOTE: ${outside.length} failed sample(s) outside the declared window, first at ${outside[0].ts})`
    : '';
  if (bad.length) {
    const first = (bad[0].readings || []).find((d) => d && d.ok !== true);
    fail(label,
      `${bad.length} of ${scoped.length} sample(s) failed — first at ${bad[0].ts}`
      + `${first && first.reason ? `: ${first.role} ${first.reason}` : ''}${alsoOutside}`);
  } else {
    pass(label, `${scoped.filter(goodSample).length} of ${scoped.length}${alsoOutside}`);
  }
}

// ── 3. STALENESS. AN OLD FILE IS NOT A QUIET SUCCESS ───────────────────────
const newest = samples.length ? Math.max(...samples.map(ts)) : null;
if (newest !== null) {
  const ageS = (Date.now() - newest) / 1000;
  if (ageS > MAX_AGE_S) {
    fail('the newest sample is fresh',
      `the newest sample is ${Math.round(ageS)}s old, over the ${MAX_AGE_S}s limit. A file that `
      + 'stopped growing reads exactly like one that never had a problem');
  } else {
    pass('the newest sample is fresh', `${Math.round(ageS)}s old`);
  }
}

// ── 4. CLOCK ANOMALIES ─────────────────────────────────────────────────────
//
// Three distinct ones. A timestamp that moves backwards between consecutive records means the
// clock was set, or the file interleaves two processes' writes. A timestamp in the future means
// the clock is wrong now. And `sinceLastMs`, which the sampler measures with its own monotonic
// arithmetic, disagreeing with the wall-clock delta means one of the two is lying — which matters
// because gap measurement is the whole point of the file.
{
  const anomalies = [];
  const ordered = records.filter((r) => Number.isFinite(ts(r)));
  for (let i = 1; i < ordered.length; i += 1) {
    const d = ts(ordered[i]) - ts(ordered[i - 1]);
    if (d < 0) anomalies.push(`record ${i} is ${Math.abs(Math.round(d / 1000))}s BEFORE the one before it`);
  }
  const future = ordered.filter((r) => ts(r) - Date.now() > CLOCK_TOLERANCE_S * 1000);
  if (future.length) anomalies.push(`${future.length} record(s) are dated in the future`);
  for (let i = 1; i < samples.length; i += 1) {
    const since = Number(samples[i].sinceLastMs);
    if (!Number.isFinite(since)) continue;
    const wall = ts(samples[i]) - ts(samples[i - 1]);
    // Same process only: across a restart `sinceLastMs` restarts and `gapAcrossRestartMs` carries
    // the real figure, so comparing them there would manufacture an anomaly.
    if (samples[i].pid !== samples[i - 1].pid) continue;
    if (Math.abs(wall - since) > Math.max(5000, since * 0.5)) {
      anomalies.push(`sample ${i} reports sinceLastMs=${since} against a wall-clock delta of ${wall}`);
    }
  }
  if (anomalies.length) fail('the clock is coherent across the records', anomalies.slice(0, 5).join('; '));
  else pass('the clock is coherent across the records');
}

// ── 5. WRITES THAT DID NOT LAND ────────────────────────────────────────────
{
  const lost = records.filter((r) => Number(r.writeFailuresBefore) > 0);
  const missed = lost.reduce((n, r) => n + Number(r.writeFailuresBefore), 0);
  if (missed) {
    fail('every sample taken was recorded',
      `${missed} sample(s) were taken and could not be written (${lost[0].writeFailureDetail || 'no detail'}). `
      + 'The silence they leave is not an absence of samples');
  } else {
    pass('every sample taken was recorded');
  }
}

// ── 6. THE ACCEPTANCE WINDOW, DECLARED RATHER THAN INFERRED ────────────────
//
// The window is an argument, not whatever the file happens to span. A monitor restarted at hour 70
// of a 72-hour demonstration has a records file spanning two hours, and inferring the window from
// the file would present those two hours as the demonstration. So: the caller declares the start,
// the window must have ELAPSED, and the successful samples must cover it without a gap longer than
// the tolerance — measured from the declared start to the declared end, including the stretch
// before the first record and after the last.
if (WINDOW_START) {
  const start = Date.parse(WINDOW_START);
  if (!Number.isFinite(start)) {
    process.stderr.write(`REFUSED  --window-start ${WINDOW_START} is not a date\n`);
    process.exit(2);
  }
  const end = start + WINDOW_HOURS * 3600 * 1000;
  const now = Date.now();
  const inWindow = good.filter((s) => ts(s) >= start && ts(s) <= end).sort((a, b) => ts(a) - ts(b));

  if (now < end) {
    fail(`the ${WINDOW_HOURS}h window has elapsed`,
      `it ends at ${new Date(end).toISOString()}, which is ${Math.round((end - now) / 60000)} minute(s) `
      + 'away. An unfinished window is not a passed one');
  } else {
    pass(`the ${WINDOW_HOURS}h window has elapsed`);
  }

  const gaps = [];
  let cursor = start;
  for (const s of inWindow) {
    const g = ts(s) - cursor;
    if (g > MAX_GAP_S * 1000) {
      gaps.push(`${Math.round(g / 1000)}s before ${new Date(ts(s)).toISOString()}`);
    }
    cursor = ts(s);
  }
  const tail = Math.min(now, end) - cursor;
  if (tail > MAX_GAP_S * 1000) gaps.push(`${Math.round(tail / 1000)}s at the end of the window`);

  if (!inWindow.length) {
    fail('the window is covered by successful samples', 'there are none inside it');
  } else if (gaps.length) {
    fail('the window is covered by successful samples',
      `${gaps.length} gap(s) over ${MAX_GAP_S}s: ${gaps.slice(0, 5).join('; ')}`);
  } else {
    pass('the window is covered by successful samples',
      `${inWindow.length} successful sample(s), no gap over ${MAX_GAP_S}s`);
  }

  const gapRecords = records.filter((r) => r.at === 'gap_detected'
    && Number.isFinite(ts(r)) && ts(r) >= start && ts(r) <= end);
  if (gapRecords.length) {
    fail('no monitoring gap was recorded inside the window', `${gapRecords.length} gap_detected record(s)`);
  } else {
    pass('no monitoring gap was recorded inside the window');
  }
}

// ── 7. A FRESH SUCCESSFUL SAMPLE FROM ONE EXACT PROCESS ────────────────────
//
// What install and recover actually need to know, and what neither used to ask. A new pid proves
// launchd started something. A `started` record proves that something ran. Only a SUCCESSFUL
// SAMPLE, dated after the moment in question, carrying that exact numeric pid, proves the thing
// launchd started is monitoring.
if (REQUIRE_PID !== null || FRESH_AFTER !== null) {
  const wantPid = REQUIRE_PID === null ? null : Number(REQUIRE_PID);
  if (wantPid !== null && !Number.isInteger(wantPid)) {
    process.stderr.write(`REFUSED  --require-pid ${REQUIRE_PID} is not an integer\n`);
    process.exit(2);
  }
  const after = FRESH_AFTER === null ? null : Date.parse(FRESH_AFTER);
  if (after !== null && !Number.isFinite(after)) {
    process.stderr.write(`REFUSED  --fresh-after ${FRESH_AFTER} is not a date\n`);
    process.exit(2);
  }
  // Strict numeric equality, not a string compare and not a substring: pid 123 must not be
  // satisfied by pid 1234, which `grep 123` and `"$a" == *"$b"*` both allow.
  const matching = good.filter((s) => (wantPid === null || Number(s.pid) === wantPid)
    && (after === null || ts(s) > after));
  if (!matching.length) {
    const why = [];
    if (wantPid !== null) {
      const pids = [...new Set(samples.map((s) => Number(s.pid)))];
      why.push(`pids present in samples: ${pids.join(', ') || '(none)'}, wanted exactly ${wantPid}`);
    }
    if (after !== null) why.push(`nothing successful after ${new Date(after).toISOString()}`);
    fail('a fresh successful sample from the required process exists', why.join('; '));
  } else {
    pass('a fresh successful sample from the required process exists',
      `${matching.length} sample(s)${wantPid === null ? '' : ` from pid ${wantPid}`}`);
  }
}

// ── REPORT ─────────────────────────────────────────────────────────────────
const verdict = {
  records: records.length,
  samples: samples.length,
  successfulSamples: good.length,
  processRuns: records.filter((r) => r.at === 'started').length,
  passed: passes.map((p) => p.name),
  findings,
  ok: findings.length === 0,
};

if (AS_JSON) {
  process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
} else {
  console.log('');
  console.log(`  ${records.length} record(s) · ${samples.length} sample(s) · `
    + `${good.length} successful · ${verdict.processRuns} process run(s)`);
  console.log('');
  for (const p of passes) console.log(`  ok    ${p.name}${p.detail ? ` — ${p.detail}` : ''}`);
  for (const f of findings) {
    console.log(`  FAIL  ${f.name}`);
    if (f.detail) console.log(`          ${f.detail}`);
  }
  console.log('');
  console.log(findings.length
    ? `  ${findings.length} FINDING(S) — this is not a passed window.`
    : '  EVERY REQUESTED ASSERTION HOLDS.');
  console.log('');
  console.log('  Every record here describes an HTTP health endpoint. This says nothing about');
  console.log('  whether the office ran a cycle: scheduler heartbeat age, run terminality,');
  console.log('  employee lifecycle, alerts, memory recall and cost come from the database and');
  console.log('  are separate evidence. API availability alone is not autonomous-office');
  console.log('  acceptance.');
  console.log('');
}

process.exit(findings.length ? 1 : 0);
