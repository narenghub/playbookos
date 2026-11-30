#!/usr/bin/env node
// ── INDEPENDENT CONTINUITY MONITORING FROM THE OFFICE iMac (B4.5 / E) ───────
//
//   node scripts/imac-continuity-sampler.js \
//     --endpoint gated=https://…  --endpoint synthetic-validation=https://… \
//     [--expect-commit <role>=<sha>] [--interval-seconds 60] [--duration-hours 72] [--out <path>]
//
//   exit 0 = the window completed and a summary line was written
//   exit 1 = it stopped early
//   exit 2 = refused before sampling anything
//
// Owner's approval of 2026-11-27, conditions quoted: *"Create a separate, lightweight monitoring
// process. Use read-only, development-scoped access. Persist monitoring records locally. Ensure
// monitoring survives Claude Code session termination and Railway worker restarts. Verify automatic
// monitoring recovery after process termination. Do not modify the existing iMac worker, its
// identity, credentials, Keychain, FileVault or existing LaunchAgent. Do not require administrator
// privileges or weaken macOS security."*
//
// ── THE SIX CORRECTIONS OF 2026-11-29 ──────────────────────────────────────
//
// The owner reviewed the first package and required these. Each is implemented below and named
// where it happens, because a correction recorded only in a commit message is a correction the
// next reader does not see.
//
//   1. MONITOR THE ACTUAL synthetic-validation API, not only the gated development one. `--api`
//      took a single URL; endpoints are now a named set, every one sampled each tick and reported
//      separately. A monitor watching the wrong environment is worse than no monitor, because it
//      produces evidence that looks right.
//   2. PIN THE EXACT ENDPOINT AND REJECT REDIRECTS. `fetch` follows redirects by default, so a 301
//      on the approved host would have been followed and the reading recorded as a healthy sample
//      OF THE APPROVED HOST. Redirects are now `manual`, a 3xx is a failure naming its Location,
//      and the response's own origin is compared against the approved one.
//   3. VERIFY IDENTITY, NOT REACHABILITY: `production` must be present and false, `db` must be
//      connected, and the deployed commit is compared against an expected value. A 200 from
//      something that is not the environment under test is not a successful sample.
//   4. MEASURE GAPS ACROSS PROCESS RESTARTS. The previous version initialised `lastTs` to "now", so
//      the first gap after a restart was always ~0: a process that died for six hours and came back
//      recorded continuity. The single event this monitor exists to detect was the one it
//      structurally could not see. The gap now comes off the PERSISTED records.
//   5. EVERY RECORD CARRIES ITS pid, so an installer can require a fresh successful sample from the
//      process it just launched instead of reading a line an earlier process wrote.
//   6. The real limits of a user LaunchAgent — logout, reboot, pre-login — are stated in the
//      package README rather than implied by the word "KeepAlive".
//
// ── WHY THIS EXISTS RATHER THAN office-reliability-sampler.js ───────────────
//
// `office-reliability-sampler.js` is the richer monitor and is the one to prefer wherever it can
// run: it reads scheduler heartbeats, run terminality, alert open/close and exposure directly. It
// needs `DATABASE_URL`, because it identifies the database through `scripts/lib/db-identity.js`
// before it samples anything.
//
// The development database is reachable only on Railway's project-private DNS, measured
// unresolvable from outside the project and with no TCP proxy. So running it from the iMac would
// require either giving that database a public address — refused, and `db-identity.js` documents at
// length why that workaround is the wrong trade — or copying `DATABASE_URL` to the iMac, which the
// owner forbade in the same directive that approved this monitoring.
//
// So this samples over HTTPS and holds NO credential of any kind. That is a deliberate narrowing,
// and the next section is its cost.
//
// ── WHAT THIS CAN AND CANNOT PROVE ─────────────────────────────────────────
//
// CAN: that each named environment's API answered, at a known interval, with the interval actually
// achieved recorded per sample, reporting itself non-production with its database connected and at
// an expected commit; the latency of each reading; and therefore where the gaps were and how long
// each lasted — including gaps that span a restart of this process. A process that dies writes
// nothing about having died, so a gap is only ever visible to something outside the system under
// test, which is the whole reason this runs on a different machine.
//
// CANNOT: that the office DID anything. Scheduler heartbeat age, run terminality, alert lifecycle
// and cost exposure are not on the health endpoint, so this monitor is silent about all four. A
// gap-free window establishes availability and reported identity. It does NOT establish that
// consecutive cycles ran, and the two must never be reported as one claim.
//
// ── IT HOLDS NO TRANSPORT AND NO DATABASE CLIENT ───────────────────────────
//
// Asserted as a property of this file's SHAPE by `scripts/imac-sampler-is-credential-free.test.js`,
// for the reason `monitor-has-no-transport.test.js` gives: a configuration flag can be set by
// anybody with access to the environment, whereas requiring no `pg`, no mailer and no
// `DATABASE_URL` means acquiring one is an ADDITION somebody has to write and review.

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
/** Every `--name value` pair for a repeatable flag, in order. */
const args = (name) => {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === `--${name}` && argv[i + 1]) out.push(argv[i + 1]);
  }
  return out;
};

const refuse = (msg) => { process.stderr.write(`REFUSED  ${msg}\n`); process.exit(2); };

// ── THE ENDPOINTS ──────────────────────────────────────────────────────────
//
// `role=url`, repeatable. A ROLE rather than a bare list, because the summary has to say which
// environment was up: "the API was reachable" is not a claim about the synthetic-validation
// environment unless the synthetic-validation environment is what answered.
const endpoints = [];
for (const spec of args('endpoint')) {
  const eq = spec.indexOf('=');
  if (eq < 1) refuse(`--endpoint must be role=https://host — got ${spec}`);
  endpoints.push({ role: spec.slice(0, eq), url: spec.slice(eq + 1) });
}
// `--api` is still accepted, as the gated environment. An agent installed from the previous package
// then keeps working rather than dying on an unknown flag, which would be a monitoring outage
// caused by upgrading the monitor.
const legacyApi = arg('api');
if (legacyApi) endpoints.push({ role: 'gated', url: legacyApi });

if (!endpoints.length) {
  refuse('usage: --endpoint <role>=<https url> [--endpoint …] [--expect-commit <role>=<sha>] '
    + '[--interval-seconds 60] [--duration-hours 72] [--out <path>]');
}
const roles = new Set();
for (const e of endpoints) {
  if (roles.has(e.role)) refuse(`--endpoint ${e.role} was given twice`);
  roles.add(e.role);
}

const intervalSeconds = Number(arg('interval-seconds', '60'));
const durationHours = Number(arg('duration-hours', '72'));
const outPath = arg('out', path.join(
  process.env.HOME || '.', 'playnexa-monitor', 'continuity.jsonl'));

// ── THE THREE IDENTITY PINS ────────────────────────────────────────────────
//
// A commit reported by a health endpoint is what the service SAYS about itself, and the owner's
// standing rule is that a variable holding a SHA is not proof of deployed code identity. So the
// digest the serving process measures of its own files is pinned too, and it is the load-bearing
// one: it is a measurement rather than an assertion. The environment id is pinned because an
// endpoint answering correctly from the wrong environment is the failure no uptime check can see.
//
// All three are OPTIONAL and all three, once given, must be EVALUABLE — an absent field fails. See
// the `pin` helper for why that distinction is not pedantry.
const pinMap = (flag, what) => {
  const out = {};
  for (const spec of args(flag)) {
    const eq = spec.indexOf('=');
    if (eq < 1) refuse(`--${flag} must be role=${what} — got ${spec}`);
    out[spec.slice(0, eq)] = spec.slice(eq + 1);
  }
  for (const role of Object.keys(out)) {
    if (!roles.has(role)) refuse(`--${flag} names role "${role}", which has no --endpoint`);
  }
  return out;
};
const expectCommit = pinMap('expect-commit', 'sha');
const expectArtifact = pinMap('expect-artifact', 'digest');
const expectEnvironment = pinMap('expect-environment', 'id');

for (const e of endpoints) {
  // `startsWith` rather than a regex, deliberately. A regex written /^https:\/\// contains the
  // character pair `//` after an escape, and every comment-stripping scanner in this repo —
  // `monitor-has-no-transport.test.js` and `imac-sampler-is-credential-free.test.js` included —
  // treats `//` as the start of a comment unless preceded by a colon. That silently truncated this
  // line once, mis-paired the template literal below it, and swallowed the production refusal forty
  // lines further down: the scan reported a clean file for entirely the wrong reason. A plain string
  // test cannot be mis-lexed, so the hazard is removed rather than worked around.
  if (!e.url.startsWith('https://')) refuse(`--endpoint ${e.role} must be https. Got ${e.url}`);

  // ── THE PRODUCTION REFUSAL ───────────────────────────────────────────────
  //
  // Read-only is not the same as harmless. Pointing a monitor at production from an operator's
  // machine is a connection to production, and the standing instruction forbids it. A hostname is a
  // weak test in general — `db-identity.js` explains why at length — but here there is no database
  // to interrogate, so the host is the only signal available, and a named refusal beats none.
  if (/playbookos-production|playbook\.abiozen\.com/.test(e.url)) {
    refuse(`--endpoint ${e.role} is the PRODUCTION api. This monitor is for development and `
      + 'synthetic-validation environments only');
  }
  try {
    e.origin = new URL(e.url).origin;
  } catch {
    refuse(`--endpoint ${e.role} is not a URL: ${e.url}`);
  }
  e.health = `${e.url.replace(/\/$/, '')}/health`;
}

if (!Number.isFinite(intervalSeconds) || intervalSeconds < 10) {
  refuse('--interval-seconds must be a number >= 10');
}
if (!Number.isFinite(durationHours) || durationHours <= 0) {
  refuse('--duration-hours must be a positive number');
}

fs.mkdirSync(path.dirname(outPath), { recursive: true });

// Append-only, flushed per sample. A crash loses at most the reading in flight, and the gap it
// leaves is visible in the timestamps on either side of it. The file IS the evidence.
// ── A FAILED WRITE HAS TO BE VISIBLE IN THE FILE, NOT ONLY ON STDERR ───────
//
// This reported a failed append to stderr and carried on, which is the right thing to DO and left
// the evidence in the wrong place: whoever accepts a 72-hour window reads the records file, and a
// missing line there is indistinguishable from a sample that never happened. The stderr log is a
// separate file nobody is required to read.
//
// So failures are counted, and the next line that DOES get written carries the count. A reader of
// the records can then tell "nothing happened for nine minutes" from "nine samples happened and
// could not be recorded" — which are opposite conclusions about the same silence.
let writeFailures = 0;
let writeFailureDetail = null;
const append = (obj) => {
  const payload = writeFailures
    ? { ...obj, writeFailuresBefore: writeFailures, writeFailureDetail }
    : obj;
  try {
    fs.appendFileSync(outPath, `${JSON.stringify(payload)}\n`);
    writeFailures = 0;
    writeFailureDetail = null;
  } catch (e) {
    // A monitor that exits because it could not write its own log is a monitor that creates the
    // outage it exists to detect. Report to stderr (launchd captures it) and keep sampling.
    writeFailures += 1;
    writeFailureDetail = String(e.message).slice(0, 160);
    process.stderr.write(`sample_not_written ${writeFailureDetail}\n`);
  }
};

// ── CORRECTION 4: THE GAP ACROSS A RESTART, FROM THE PERSISTED RECORDS ─────
//
// Only the TAIL is read. The file grows by a line a minute for as long as the window lasts, and
// reading all of it at every launch would make startup cost grow without bound — a monitor that
// gets slower the longer it has been working is a monitor that eventually stops.
function lastPersisted() {
  let fd;
  try {
    const st = fs.statSync(outPath);
    if (!st.size) return null;
    const want = Math.min(st.size, 128 * 1024);
    const buf = Buffer.alloc(want);
    fd = fs.openSync(outPath, 'r');
    fs.readSync(fd, buf, 0, want, st.size - want);
    const lines = buf.toString('utf8').split('\n').filter((l) => l.trim().startsWith('{'));
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const o = JSON.parse(lines[i]);
        if (o && o.ts && Number.isFinite(Date.parse(o.ts))) return o;
      } catch { /* a line torn by a crash mid-write is skipped, not fatal */ }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* best effort */ } }
  }
}

const startedAt = Date.now();
const endAt = startedAt + durationHours * 3600 * 1000;
const previous = lastPersisted();
const gapAcrossRestartMs = previous ? startedAt - Date.parse(previous.ts) : null;

append({
  at: 'started',
  ts: new Date(startedAt).toISOString(),
  pid: process.pid,
  host: require('node:os').hostname(),
  endpoints: endpoints.map((e) => ({ role: e.role, origin: e.origin })),
  expectCommit,
  expectArtifact,
  expectEnvironment,
  intervalSeconds,
  durationHours,
  // The measurement the previous version could not make: null on a first run, and on every restart
  // the real distance between this process starting and the last thing any process wrote.
  previousRecordTs: previous ? previous.ts : null,
  previousRecordKind: previous ? previous.at : null,
  gapAcrossRestartMs,
  restart: previous !== null,
  note: 'HTTP continuity and reported identity only — says nothing about whether the office '
    + 'executed any cycle',
});

if (gapAcrossRestartMs !== null && gapAcrossRestartMs > intervalSeconds * 1000 * 3) {
  append({
    at: 'gap_detected',
    ts: new Date(startedAt).toISOString(),
    pid: process.pid,
    gapMs: gapAcrossRestartMs,
    expectedIntervalMs: intervalSeconds * 1000,
    note: 'nothing was recorded for materially longer than one interval before this process '
      + 'started. This is a MONITORING gap: it says this monitor was not running, which is not the '
      + 'same as the application being down, and the two must not be conflated.',
  });
}

let samples = 0;
let okCount = 0;
const perRole = {};
for (const e of endpoints) perRole[e.role] = { samples: 0, ok: 0, failed: 0, lastReason: null };
let lastTs = previous ? Date.parse(previous.ts) : startedAt;
let maxGapMs = gapAcrossRestartMs && gapAcrossRestartMs > 0 ? gapAcrossRestartMs : 0;
let stopping = false;

const onSignal = (sig) => {
  stopping = true;
  append({ at: 'shutdown_requested', ts: new Date().toISOString(), pid: process.pid, signal: sig });
};
process.on('SIGTERM', () => onSignal('SIGTERM'));
process.on('SIGINT', () => onSignal('SIGINT'));

/** One reading of one endpoint. Never follows a redirect. */
async function read(e) {
  const t0 = Date.now();
  const r = { role: e.role, origin: e.origin };
  try {
    // ── THE TIMEOUT MUST OUTLIVE THE HEADERS ─────────────────────────────
    //
    // It used to be cleared in a `finally` around the `fetch` call alone, which looks careful and
    // is not: `fetch` resolves when the RESPONSE HEADERS arrive, and the body is read further down.
    // A server that sent `200` and then stalled mid-body left this sampler waiting with no timer at
    // all — for ever, on a LaunchAgent with KeepAlive, which means a monitor that is running,
    // reporting nothing, and indistinguishable from a healthy quiet one.
    //
    // So the timer now covers the whole exchange including body consumption, and is cleared in the
    // outer `finally` below. 15s for headers plus body, not 15s for headers and unbounded after.
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15000);
    try {
    let res;
    {
      // ── CORRECTION 2: REDIRECTS ARE NOT FOLLOWED ─────────────────────────
      //
      // `fetch` follows up to twenty redirects by default. A 301 on the approved host to anywhere
      // at all would have been followed and the reading recorded as a healthy sample OF THE
      // APPROVED HOST — a monitor reporting on a destination nobody approved. `manual` makes the
      // 3xx visible instead, and it is treated as a failure below.
      res = await fetch(e.health, { signal: ctl.signal, redirect: 'manual' });
    }
    r.status = res.status;
    r.latencyMs = Date.now() - t0;

    if (res.status >= 300 && res.status < 400) {
      r.ok = false;
      r.redirectTo = res.headers.get('location') || '(no location header)';
      r.reason = 'redirected — the approved endpoint answered with a redirect, which is not '
        + 'followed and is not a successful sample';
      return r;
    }
    // And the response must have come from the approved origin. With `redirect: manual` this can
    // only differ in odd cases, which is exactly when it is worth knowing about.
    try {
      if (res.url && new URL(res.url).origin !== e.origin) {
        r.ok = false;
        r.servedBy = new URL(res.url).origin;
        r.reason = 'served by an origin other than the approved one';
        return r;
      }
    } catch { /* an unparseable res.url is not itself a failure */ }

    let body = null;
    try { body = await res.json(); } catch { body = null; }
    // Only the fields the endpoint actually publishes. Absent is recorded as absent rather than as
    // a default, because "the endpoint stopped reporting db" and "db is false" are different
    // events.
    r.health = body ? {
      status: body.status ?? null,
      db: body.db ?? null,
      production: body.production ?? null,
      service: body.service ?? null,
      worker_api: body.worker_api ?? null,
      commit: body.commit ?? null,
      // The digest the serving process measured of its OWN files, and the environment id it proved
      // itself against. Recorded even when absent, because absent is the finding.
      artifact: body.artifact ?? null,
      environment: body.environment ?? null,
    } : null;

    // ── CORRECTION 3: IDENTITY, NOT JUST REACHABILITY ───────────────────────
    //
    // A 200 is not a successful sample unless the thing that answered is the environment under
    // test. Each condition is recorded by name, so a failure says which one failed.
    const fails = [];
    if (res.status !== 200) fails.push(`status ${res.status}`);
    if (!body) fails.push('no JSON body');
    if (body && body.status !== 'ok') fails.push(`status field ${String(body.status)}`);
    if (body && body.db !== 'connected') fails.push(`db ${String(body.db)}`);
    // `production` must be PRESENT and false. Absent is a failure, not a pass: an endpoint that
    // stopped publishing the field tells us nothing, and nothing is not reassurance.
    if (!body || body.production !== false) {
      // "absent" when the field is missing, the value when it is present and wrong. The first
      // version printed `String(body.production)` either way, which rendered a missing field as
      // "production undefined" — true, and less legible than it needs to be in a record somebody
      // reads hours later while deciding whether an environment is the one they think it is.
      const present = body && Object.prototype.hasOwnProperty.call(body, 'production');
      fails.push(`production ${present ? String(body.production) : 'absent'}`);
    }
    // ── A PIN THAT PASSES WHEN THE FIELD IS ABSENT IS NOT A PIN ──────────
    //
    // This read `want && body && body.commit && …`, so an endpoint reporting `commit: null`
    // satisfied the pin by omission. That is not hypothetical: the synthetic-validation API is
    // deployed by upload rather than from git, so `RAILWAY_GIT_COMMIT_SHA` was unset and `/health`
    // answered `commit: null` — the pin would have reported a match against nothing for 72 hours.
    //
    // So an expectation that cannot be evaluated is a FAILURE. Three identities are pinned, each
    // the same way: the labelled commit, the artifact digest the process measured of its own files,
    // and the environment id it proved itself against. The digest is the load-bearing one — the
    // owner's standing point that a SHA in a variable is not proof of deployed code identity — and
    // the commit label is kept because an operator comparing the two is how a mislabel is caught.
    const pin = (field, expected, show, compare) => {
      if (!expected) return;
      const cut = (s) => String(s).slice(0, show);
      const actual = body ? body[field] : undefined;
      if (actual === null || actual === undefined || actual === '') {
        fails.push(`${field} absent where ${cut(expected)} was expected`);
        r.identityDrift = true;
        return;
      }
      if (!compare(String(actual), String(expected))) {
        // If the abbreviations are identical the abbreviation is useless here — which is the exact
        // case this comparison was changed to catch. Show both in full rather than printing
        // "commit abc1234 where abc1234 was expected" at the one moment it matters.
        const same = cut(actual) === cut(expected);
        fails.push(same
          ? `${field} ${actual} where ${expected} was expected (they share a ${show}-character prefix)`
          : `${field} ${cut(actual)} where ${cut(expected)} was expected`);
        r.identityDrift = true;
        if (field === 'commit') r.commitDrift = true;
      }
    };
    // ── COMPARED WHOLE, SHOWN SHORT ──────────────────────────────────────
    //
    // The commit comparison used to truncate BOTH sides to 7 characters, so two different commits
    // sharing a 7-hex prefix compared equal. Git itself abbreviates to 7 for display and resolves
    // on the full object id, and the reason is the same: 7 hex is 268 million values, which is a
    // fine label and a poor identity. Every pin now compares the complete value. What is SHOWN is
    // still short, because a 64-character digest in a failure message helps nobody.
    pin('commit', expectCommit[e.role], 7, (a, b) => a === b);
    pin('artifact', expectArtifact[e.role], 16, (a, b) => a === b);
    pin('environment', expectEnvironment[e.role], 36, (a, b) => a === b);
    r.ok = fails.length === 0;
    if (!r.ok) r.reason = fails.join('; ');
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    r.ok = false;
    r.latencyMs = Date.now() - t0;
    r.reason = String(err && err.message).slice(0, 200);
  }
  return r;
}

async function sample() {
  const t0 = Date.now();
  const gapMs = t0 - lastTs;
  lastTs = t0;
  if (gapMs > maxGapMs) maxGapMs = gapMs;

  const readings = [];
  for (const e of endpoints) readings.push(await read(e));

  for (const r of readings) {
    const p = perRole[r.role];
    p.samples += 1;
    if (r.ok) p.ok += 1;
    else { p.failed += 1; p.lastReason = r.reason || null; }
  }

  const allOk = readings.length > 0 && readings.every((r) => r.ok);
  samples += 1;
  if (allOk) okCount += 1;

  append({
    at: 'sample',
    ts: new Date(t0).toISOString(),
    // CORRECTION 5: every record carries its pid, so an installer can require a fresh successful
    // sample from the process IT launched rather than reading a line an earlier process wrote.
    pid: process.pid,
    sinceLastMs: gapMs,
    ok: allOk,
    readings,
  });
}

(async () => {
  while (!stopping && Date.now() < endAt) {
    await sample();
    // The window is re-checked BEFORE sleeping. Sleeping first meant a full interval elapsed after
    // the last sample of every window before the summary was written — harmless in a 72-hour run,
    // and it made the test suite wait ten seconds per case for nothing. It also means a SIGTERM
    // arriving in that dead time no longer has to wait out the sleep to be acted on.
    if (stopping || Date.now() >= endAt) break;
    // The wait is capped at what remains of the WINDOW as well as the interval. Without the cap
    // the loop slept a whole interval and only then noticed the window had closed, so every run
    // ended up to one interval late and the summary's timestamp was that much after the window it
    // describes. Harmless in a 72-hour run and wrong by a minute; in a test it meant ten seconds
    // of waiting per case, which is how it was noticed.
    const untilNextSample = Math.max(0, intervalSeconds * 1000 - (Date.now() - lastTs));
    const untilWindowEnds = Math.max(0, endAt - Date.now());
    await new Promise((r) => setTimeout(r, Math.min(untilNextSample, untilWindowEnds)));
  }
  append({
    at: 'summary',
    ts: new Date().toISOString(),
    pid: process.pid,
    samples,
    ok: okCount,
    failed: samples - okCount,
    perRole,
    maxGapMs,
    gapAcrossRestartMs,
    expectedIntervalMs: intervalSeconds * 1000,
    completedWindow: Date.now() >= endAt,
    note: 'maxGapMs materially above expectedIntervalMs means this monitor itself was not running; '
      + 'that is a monitoring gap, not an application outage, and the two must not be conflated. A '
      + 'gap-free window establishes availability and reported identity. It does NOT establish '
      + 'that any cycle ran: scheduler heartbeat age, run terminality, alert lifecycle and cost '
      + 'exposure are not published here and must come from the database.',
  });
  process.exit(stopping && Date.now() < endAt ? 1 : 0);
})();
