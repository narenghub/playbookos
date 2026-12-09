#!/usr/bin/env node
// ── THE iMac MONITORING PACKAGE, BUILT AND SELF-CHECKED ─────────────────────
//
//   node scripts/build-imac-monitor-package.js --out <dir> \
//     [--gated-api <https url>] [--sv-api <https url>] \
//     [--gated-commit <sha>] [--sv-commit <sha>]
//
//     exit 0 = a package was written and every assertion about it holds
//          1 = it does not, and the package is marked unusable
//
// Owner directive 2026-11-29 (second): *"Prepare the independent iMac monitoring installation
// package."* Then (third), point 4, eight corrections after reviewing it. Six are in the sampler
// and are named in its header; the two that live here are the fresh-sample requirement and the
// documentation of what a user-level LaunchAgent actually survives.
//
// ── WHY A PACKAGE AND NOT THE RUNBOOK ───────────────────────────────────────
//
// `docs/office/imac-monitoring-install-2026-11-28.md` gives the steps. A runbook is a sequence of
// commands a person types, and its two failure modes are both silent: a plist naming `node` instead
// of its absolute path fails with a spawn error that looks exactly like a monitor which never ran,
// and a clone of the wrong branch produces a sampler that works and is not the reviewed one.
//
// ── WHAT THE PACKAGE DELIBERATELY CANNOT DO ─────────────────────────────────
//
// It holds no credential, needs no `npm install`, needs no `sudo`, and touches nothing belonging to
// the existing worker — not its checkout, its LaunchAgent, its Keychain or FileVault. §1 asserts
// the first of those against the package's own bytes rather than describing it.

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const argv = process.argv.slice(2);
const arg = (n, d = null) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };

const OUT = arg('out', path.join(os.tmpdir(), `imac-monitor-${Date.now()}`));

// ── TWO ENDPOINTS, BY ROLE ─────────────────────────────────────────────────
//
// Point 4: *"Monitor the actual synthetic-validation API, not only the existing gated development
// API."* The first package watched one, and a monitor watching the wrong environment is worse than
// none — it produces evidence that looks right.
//
// The synthetic-validation API does not exist until that environment is provisioned, so `--sv-api`
// is optional and its absence is REPORTED rather than silently tolerated: the README, the manifest
// and this script's own output all say the package monitors one environment, so nobody can read
// its records as covering two.
const GATED_API = arg('gated-api', 'https://m7-dev-worker-api-production.up.railway.app');
const SV_API = arg('sv-api', null);
const GATED_COMMIT = arg('gated-commit', null);
const SV_COMMIT = arg('sv-commit', null);
// The digest each service measures of its own files, and the environment id it proved itself
// against. Pinned separately from the commit because a commit label is an assertion and a digest is
// a measurement — and because an endpoint answering correctly from the WRONG environment is the
// failure no uptime check can see. Each is optional; once given, the sampler fails a sample whose
// endpoint does not report it, rather than treating an absent field as agreement.
const GATED_ARTIFACT = arg('gated-artifact', null);
const SV_ARTIFACT = arg('sv-artifact', null);
const GATED_ENVIRONMENT = arg('gated-environment', null);
const SV_ENVIRONMENT = arg('sv-environment', null);
const LABEL = 'ai.playnexa.imac-continuity-monitor';

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => { fail += 1; console.log(`  FAIL  ${m}`); if (d) console.log(`          ${String(d).slice(0, 300)}`); };
const note = (m) => console.log(`  --    ${m}`);
const head = (m) => console.log(`\n  ── ${m} ──\n`);

// `startsWith`, not a regex. A regex written /^https:\/\// contains `//` after an escape, and the
// comment-stripping scanners in this repo treat that as a comment start — the sampler's own header
// records that hazard truncating a line and swallowing a refusal forty lines further down.
const ENDPOINTS = [
  { role: 'gated', url: GATED_API, commit: GATED_COMMIT,
    artifact: GATED_ARTIFACT, environment: GATED_ENVIRONMENT },
  ...(SV_API ? [{ role: 'synthetic-validation', url: SV_API, commit: SV_COMMIT,
    artifact: SV_ARTIFACT, environment: SV_ENVIRONMENT }] : []),
];
for (const e of ENDPOINTS) {
  if (!String(e.url).startsWith('https://')) {
    process.stderr.write(`REFUSED  --${e.role}-api must be https. Got ${e.url}\n`);
    process.exit(1);
  }
  if (/playbookos-production|playbook\.abiozen\.com/.test(e.url)) {
    process.stderr.write(`REFUSED  --${e.role}-api is PRODUCTION. This package is for the `
      + 'development and synthetic-validation environments only.\n');
    process.exit(1);
  }
}

const endpointArgs = ENDPOINTS
  .map((e) => `    <string>--endpoint</string><string>${e.role}=${e.url}</string>`).join('\n');
const pinArgs = (flag, field) => ENDPOINTS.filter((e) => e[field])
  .map((e) => `    <string>--${flag}</string><string>${e.role}=${e[field]}</string>`).join('\n');
const commitArgs = [
  pinArgs('expect-commit', 'commit'),
  pinArgs('expect-artifact', 'artifact'),
  pinArgs('expect-environment', 'environment'),
].filter(Boolean).join('\n');

console.log('\n  BUILDING THE INDEPENDENT iMac MONITORING PACKAGE\n');
for (const e of ENDPOINTS) note(`${e.role.padEnd(22)} ${e.url}${e.commit ? `  @ ${e.commit.slice(0, 7)}` : ''}`);
if (!SV_API) {
  note('no --sv-api given, so this package monitors the GATED environment only. That is stated in '
    + 'its README and recorded in its manifest, so its records cannot be read as covering the '
    + 'synthetic-validation environment.');
}

fs.mkdirSync(OUT, { recursive: true });

// ── 1. THE SAMPLER, COPIED RATHER THAN CLONED ──────────────────────────────
head('1. the sampler');

const samplerSrc = path.join(ROOT, 'scripts/imac-continuity-sampler.js');
const sampler = fs.readFileSync(samplerSrc, 'utf8');
fs.writeFileSync(path.join(OUT, 'imac-continuity-sampler.js'), sampler);
const samplerSha = crypto.createHash('sha256').update(sampler).digest('hex');
ok(`copied, ${sampler.split('\n').length} lines, sha256 ${samplerSha.slice(0, 16)}…`);

const stripped = sampler.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
const sins = [];
for (const [re, what] of [
  [/require\(['"]pg['"]\)/, 'requires a Postgres client'],
  [/require\(['"][^'"]*mailer/, 'requires the mailer'],
  [/require\(['"][^'"]*whatsapp/, 'requires WhatsApp'],
  [/DATABASE_URL/, 'reads DATABASE_URL'],
  [/sendEmail|sendMail|sendWhatsApp/, 'calls a send function'],
]) if (re.test(stripped)) sins.push(what);
if (!sins.length) {
  ok('and holds no credential of any kind — no Postgres client, no mailer, no DATABASE_URL. '
    + 'Acquiring one would be an addition somebody has to write.');
} else {
  bad(`the sampler ${sins.join(' and ')}`);
}
const requires = [...new Set((stripped.match(/require\(['"]([^'"]+)['"]\)/g) || [])
  .map((r) => r.replace(/require\(['"]|['"]\)/g, '')))];
if (requires.every((r) => r.startsWith('node:'))) {
  ok(`it requires only node builtins (${requires.join(', ')}) — so no npm install on the iMac`);
} else {
  bad(`it requires non-builtin modules: ${requires.filter((r) => !r.startsWith('node:')).join(', ')}`,
    'the package claims no npm install is needed');
}
// The corrections, asserted against the shipped bytes rather than trusted from a commit message.
for (const [re, what] of [
  [/redirect:\s*'manual'/, 'passes redirect: manual, so a 3xx is never followed'],
  [/gapAcrossRestartMs/, 'measures the gap across a process restart from the persisted records'],
  [/lastPersisted/, 'reads its previous timestamp off disk rather than assuming "now"'],
  [/body\.production !== false/, 'requires production to be present and false'],
  [/expectCommit/, 'compares the deployed commit against an expected value'],
  [/pid: process\.pid/, 'stamps every record with its pid'],
  [/writeFailuresBefore/, 'records, in the file, how many samples it failed to write — so lost '
    + 'writes are visible to whoever reads the evidence and not only in a stderr log'],
  [/clearTimeout\(timer\)/, 'clears its request timeout'],
]) {
  if (re.test(stripped)) ok(`and it ${what}`);
  else bad(`the shipped sampler does NOT do this: ${what}`);
}
// The timeout must cover the BODY, not just the headers. `fetch` resolves on headers, so a timer
// cleared in a finally around the fetch call alone leaves body consumption unbounded — and on a
// KeepAlive LaunchAgent that is a monitor hung for ever, indistinguishable from a healthy quiet
// one. Asserted structurally: the clear must come after the body read, not before it.
{
  const bodyAt = stripped.indexOf('await res.json()');
  const clearAt = stripped.lastIndexOf('clearTimeout(timer)');
  if (bodyAt > 0 && clearAt > bodyAt) {
    ok('and its request timeout stays armed through body consumption, not only through the headers');
  } else {
    bad('the shipped sampler clears its timeout before reading the response body',
      `json() at ${bodyAt}, clearTimeout at ${clearAt}`);
  }
}
// Whole-value comparison. Truncating both sides to 7 characters made two different commits
// sharing a prefix compare equal.
if (/pin\('commit',[^)]*\(a, b\) => a === b\)/.test(stripped)) {
  ok('and it compares complete commit SHAs rather than 7-character abbreviations');
} else {
  bad('the shipped sampler does not compare complete commit SHAs');
}

// ── 1b. THE ANALYSER, WHICH REPLACED grep ──────────────────────────────────
//
// Owner acceptance review, §2: the package's own verification matched substrings, accepted a
// sample with a failed reading inside it, compared pids as text, accepted recovery on a new
// process alone, and inferred its window from whatever the file spanned. All of that moved into
// one Node program with assertions that have names, and the shell scripts call it.
const analyserSrc = path.join(ROOT, 'scripts/imac-record-analyser.js');
const analyser = fs.readFileSync(analyserSrc, 'utf8');
fs.writeFileSync(path.join(OUT, 'imac-record-analyser.js'), analyser);
const analyserSha = crypto.createHash('sha256').update(analyser).digest('hex');
// Every endpoint in this package is REQUIRED of every sample. A sample that reached one API and
// not the other is not a sample, and the roles are baked in here so no operator has to remember
// to pass them.
// ONE backslash at the end of each line. `\\\\` in this template emits `\\`, which bash reads as a
// literal backslash ARGUMENT rather than a line continuation — syntactically valid, so `bash -n`
// accepts it, and the failure would have appeared for the first time during installation on the
// iMac. `analyser-invocation.test.js` now runs the generated command against fixture records,
// because the only reliable check on a generated shell command is executing it.
const REQUIRE_ENDPOINT_FLAGS = ENDPOINTS
  .map((e) => `    --require-endpoint ${e.role} \\\n`).join('');
ok(`analyser copied, ${analyser.split('\n').length} lines, sha256 `
  + `${crypto.createHash('sha256').update(analyser).digest('hex').slice(0, 16)}…`);
{
  const a = analyser.replace(/\/\/[^\n]*/g, '');
  for (const [re, what] of [
    [/JSON\.parse\(l\)/, 'parses each record as JSON instead of matching substrings'],
    [/s\.ok !== true/, 'requires the sample\'s own top-level ok'],
    [/d\.ok !== true/, 'requires every required endpoint\'s reading to have succeeded'],
    [/Number\(s\.pid\) === wantPid/, 'compares pids as numbers, so 4242 does not satisfy 424'],
    [/window-start/, 'takes the acceptance window as an argument rather than inferring it'],
    [/has elapsed/, 'refuses a window that has not finished'],
    [/writeFailuresBefore/, 'treats samples that could not be written as a finding'],
    [/dated in the future/, 'detects clock anomalies'],
    [/newest sample is fresh/, 'detects a stale records file'],
  ]) {
    if (re.test(a)) ok(`and it ${what}`);
    else bad(`the shipped analyser does NOT do this: ${what}`);
  }
  if (/require\(['"](?!node:)/.test(a)) bad('the analyser requires a non-builtin module');
  else ok('and it requires only node builtins');
}

// ── 2. install.sh ──────────────────────────────────────────────────────────
head('2. install.sh');

const install = `#!/bin/bash
# Independent continuity monitoring for the office iMac.
#
#   ./install.sh
#
# Run as the logged-in user, from inside this package directory. NO sudo. Nothing here touches the
# existing worker, its checkout, its LaunchAgent, its Keychain or FileVault. It installs one
# LaunchAgent of its own, under a label nothing else uses.
set -euo pipefail

LABEL="${LABEL}"
DEST="\$HOME/playnexa-monitor"
PLIST="\$HOME/Library/LaunchAgents/\$LABEL.plist"
REC="\$DEST/continuity.jsonl"
HERE="\$(cd "\$(dirname "\${BASH_SOURCE[0]}")" && pwd)"

echo "== 1. where this is going =="
echo "   monitor dir : \$DEST"
echo "   records     : \$REC"
echo "   LaunchAgent : \$PLIST"
${ENDPOINTS.map((e) => `echo "   ${e.role.padEnd(11)} : ${e.url}"`).join('\n')}

# ── node's ABSOLUTE path ─────────────────────────────────────────────────────
# launchd does not inherit your shell's PATH. A plist that says \`node\` fails with a spawn error
# and looks exactly like a monitor that never ran — the one failure this script exists to prevent.
echo
echo "== 2. node =="
NODE="\$(command -v node || true)"
if [ -z "\$NODE" ]; then
  echo "   FAILED: node is not on PATH for this user. Install node >= 18 and run this again." >&2
  exit 1
fi
NODE="\$(cd "\$(dirname "\$NODE")" && pwd)/\$(basename "\$NODE")"
VER="\$("\$NODE" -v)"
echo "   \$NODE  \$VER"
MAJOR="\$(echo "\$VER" | sed 's/^v//' | cut -d. -f1)"
if [ "\$MAJOR" -lt 18 ]; then
  echo "   FAILED: node \$VER is too old — the sampler uses global fetch, which needs >= 18." >&2
  exit 1
fi

echo
echo "== 3. install the sampler and the analyser =="
mkdir -p "\$DEST"
cp "\$HERE/imac-continuity-sampler.js" "\$DEST/imac-continuity-sampler.js"
cp "\$HERE/imac-record-analyser.js" "\$DEST/imac-record-analyser.js"
GOT="\$(shasum -a 256 "\$DEST/imac-continuity-sampler.js" | cut -d' ' -f1)"
echo "   sampler  sha256   \$GOT"
echo "            expected ${samplerSha}"
if [ "\$GOT" != "${samplerSha}" ]; then
  echo "   FAILED: the copied sampler does not match the package's digest." >&2
  exit 1
fi
GOTA="\$(shasum -a 256 "\$DEST/imac-record-analyser.js" | cut -d' ' -f1)"
echo "   analyser sha256   \$GOTA"
echo "            expected ${analyserSha}"
if [ "\$GOTA" != "${analyserSha}" ]; then
  echo "   FAILED: the copied analyser does not match the package's digest." >&2
  exit 1
fi

# The instant before anything is launched, in UTC. Every "fresh" assertion below is relative to
# THIS, not to the file's contents — which is how an old successful line from a dead process stops
# counting as evidence that the process launchd just started is working.
T0="\$(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "   t0       \$T0"

# ── THE PRE-EXISTING STATE, RECORDED BEFORE ANYTHING IS LAUNCHED ─────────────
# Point 4: "Require a fresh successful sample from the newly launched process before reporting
# installation success." The first version waited for the records file to be non-empty — which is
# already true on any re-install, so it would have reported success from a line an EARLIER process
# wrote, possibly hours earlier, possibly from a process that has since died. The line count before
# launch is what makes "fresh" checkable.
BEFORE_LINES=0
if [ -f "\$REC" ]; then BEFORE_LINES="\$(wc -l < "\$REC" | tr -d ' ')"; fi
echo "   records already present: \$BEFORE_LINES line(s)"

echo
echo "== 4. write the LaunchAgent =="
mkdir -p "\$HOME/Library/LaunchAgents"
cat > "\$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>\$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>\$NODE</string>
    <string>\$DEST/imac-continuity-sampler.js</string>
${endpointArgs}
${commitArgs}
    <string>--interval-seconds</string><string>60</string>
    <string>--duration-hours</string><string>8760</string>
    <string>--out</string><string>\$REC</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>\$DEST/monitor.out.log</string>
  <key>StandardErrorPath</key><string>\$DEST/monitor.err.log</string>
  <key>WorkingDirectory</key><string>\$DEST</string>
</dict>
</plist>
PLIST_EOF
echo "   wrote \$PLIST"
# KeepAlive restarts it after a crash WITHIN a login session. RunAtLoad starts it now and at each
# login. What that does NOT cover is in the README under "What this survives" — read it; the honest
# answer is narrower than "KeepAlive" sounds.
# duration-hours is a year rather than 72: the sampler exits when its window closes, and a monitor
# that quietly stops after three days is precisely the thing a 72-hour window exists to detect.

echo
echo "== 5. load it =="
launchctl unload "\$PLIST" 2>/dev/null || true
launchctl load "\$PLIST"
echo "   loaded"

echo
echo "== 6. a FRESH successful sample from the process just launched =="
# ── WHY THIS IS A PROGRAM AND NOT A grep ─────────────────────────────────────
#
# This step used to pick the last line matching '"at":"sample"' and '"ok":true', then check the pid
# with a shell \`case\` glob: *"\\"pid\\":\$PID"*. Three things wrong with that, all found in the
# owner's acceptance review:
#
#   • '"ok":true' matches the substring ANYWHERE on the line, so a sample whose top-level ok was
#     true while a required endpoint failed inside it counted as success;
#   • the pid glob is a substring test, so pid 4242 satisfied a check for pid 424;
#   • nothing required the sample to be NEWER than the load — an old line from a dead process
#     passed on any re-install.
#
# The analyser asks those as named assertions, with numeric pid equality and an explicit
# --fresh-after. Its exit status is the verdict.
PID="\$(launchctl list | awk -v l="\$LABEL" '\$3==l {print \$1}')"
echo "   launchd reports pid: \${PID:-none}"
if [ -z "\${PID:-}" ]; then
  echo "   launchd did not report a pid for \$LABEL — the agent did not start." >&2
  tail -20 "\$DEST/monitor.err.log" 2>/dev/null || true
  exit 1
fi

# The wait must exceed the sampling interval with real headroom, and the message must state the
# number the loop actually used. It was 30 tries at 3s with "after 90s" written into the text, so
# a change to the loop would have left the message lying. Measured on the office iMac 2026-12-08:
# a healthy install reported NO FRESH SUCCESSFUL SAMPLE at 90s, and the analyser confirmed two
# successful samples from that exact pid moments later — a 60s interval plus two cold HTTPS
# fetches on a slow network does not reliably fit in 90s. A false negative here reads exactly
# like a broken install and invites someone to "fix" a monitor that was working.
WAIT_TRIES=100
WAIT_SLEEP=3
OK=0
for i in \$(seq 1 \$WAIT_TRIES); do
  if /usr/bin/env node "\$DEST/imac-record-analyser.js" --records "\$REC" \\
       --require-pid "\$PID" --fresh-after "\$T0" \\
${REQUIRE_ENDPOINT_FLAGS}       --max-sample-age-seconds 240 >/dev/null 2>&1; then
    OK=1; break
  fi
  sleep \$WAIT_SLEEP
done

if [ "\$OK" = "1" ]; then
  /usr/bin/env node "\$DEST/imac-record-analyser.js" --records "\$REC" \\
    --require-pid "\$PID" --fresh-after "\$T0" \\
${REQUIRE_ENDPOINT_FLAGS}    --max-sample-age-seconds 240
  echo "INSTALLED. Now run ./verify.sh, and ./recover.sh to prove it comes back after being killed."
else
  echo "   NO FRESH SUCCESSFUL SAMPLE from pid \$PID after \$((WAIT_TRIES * WAIT_SLEEP))s." >&2
  echo "   The LaunchAgent loaded, but the process it started has not recorded a successful" >&2
  echo "   reading of every required endpoint. That is a failure, not a slow start." >&2
  /usr/bin/env node "\$DEST/imac-record-analyser.js" --records "\$REC" \\
    --require-pid "\$PID" --fresh-after "\$T0" \\
${REQUIRE_ENDPOINT_FLAGS}    --max-sample-age-seconds 240 >&2 || true
  echo "   stderr log:" >&2
  tail -20 "\$DEST/monitor.err.log" 2>/dev/null || echo "   (no stderr log)" >&2
  exit 1
fi
`;
fs.writeFileSync(path.join(OUT, 'install.sh'), install, { mode: 0o755 });

const installCode = install.replace(/#[^\n]*/g, '');
if (/sudo/.test(installCode)) bad('install.sh uses sudo, which the owner\'s conditions rule out');
else ok('written, and it uses no sudo');
// The old form of this assertion looked for `BEFORE_LINES`, `"at":"sample"` and `"ok":true` in the
// script — the markers of the grep-based check. Those are gone, and their absence is the
// IMPROVEMENT, so the assertion now names what replaced them: a numeric pid, a declared instant,
// and the analyser's exit status as the verdict.
if (/--require-pid "\$PID"/.test(installCode) && /--fresh-after "\$T0"/.test(installCode)
    && /T0="\$\(date -u/.test(installCode) && /imac-record-analyser\.js/.test(installCode)) {
  ok('it requires a FRESH successful sample from the pid launchd just started, judged by the '
    + 'analyser — not a non-empty records file, which is already true on any re-install, and not a '
    + 'substring pid match, which pid 4242 satisfies for pid 424');
} else {
  bad('install.sh does not require a fresh successful sample from the new process');
}
if (new RegExp(`--endpoint`).test(install) && ENDPOINTS.every((e) => install.includes(`${e.role}=${e.url}`))) {
  ok(`and the plist pins all ${ENDPOINTS.length} endpoint(s) by role`);
} else {
  bad('install.sh does not pin every endpoint');
}

// ── 3. verify.sh ───────────────────────────────────────────────────────────
head('3. verify.sh');

const verify = `#!/bin/bash
# Is the monitor running, and is it recording? Read-only — changes nothing.
set -uo pipefail
LABEL="${LABEL}"
DEST="\$HOME/playnexa-monitor"
REC="\$DEST/continuity.jsonl"

echo "== this machine =="
echo "   host    : \$(scutil --get ComputerName 2>/dev/null || hostname)"
echo "   model   : \$(sysctl -n hw.model 2>/dev/null || echo unknown)"
echo "   serial  : \$(ioreg -l 2>/dev/null | awk -F'"' '/IOPlatformSerialNumber/{print \$4; exit}')"
echo "   user    : \$(whoami)"
echo "   uptime  : \$(uptime | sed 's/^ *//')"

echo
echo "== the LaunchAgent =="
# This read \`launchctl list | grep -q "\$LABEL"\`, under \`set -o pipefail\`, and that combination
# reports a MATCH as a failure: grep -q exits the instant it matches, launchctl gets SIGPIPE and
# exits 141, and pipefail makes 141 the status of the whole pipeline. Measured 2026-12-08: the
# agent was loaded, \`launchctl print\` said "state = running", \`launchctl list\` listed it against
# pid 95560 with PPID 1 — and this line printed NOT LOADED. It is also a race, which is why the
# same query at line ~362 was fine: awk consumes all of its input, so nothing is ever SIGPIPEd.
# The project's own release discipline says it outright: never pipe a verification through grep
# and treat what you see as the result.
#
# Exact field equality rather than a substring match, for the same reason as the pid check: a
# different label that merely CONTAINS this one must not satisfy it.
AGENT_LINE="\$(launchctl list | awk -v l="\$LABEL" '\$3==l {print}')"
if [ -n "\${AGENT_LINE:-}" ]; then
  echo "\$AGENT_LINE" | awk '{print "   pid="\$1"  last_exit="\$2"  label="\$3}'
else
  echo "   NOT LOADED — the monitor is not registered with launchd"
fi

echo
echo "== the records, read as records =="
# ── THE COUNTS USED TO BE grep COUNTS ────────────────────────────────────────
#
# \`grep -c '"ok":false'\` counts LINES CONTAINING A SUBSTRING. A sample whose own ok was true while
# a reading inside it failed matched it; so would any field that happened to spell it. The analyser
# parses each line and asks assertions that have names. Its exit status is the verdict, and this
# script passes it through — but changes nothing, whatever it says.
if [ -s "\$REC" ]; then
  /usr/bin/env node "\$DEST/imac-record-analyser.js" --records "\$REC" \\
${REQUIRE_ENDPOINT_FLAGS}    --max-sample-age-seconds 240 \\
    \${ACCEPT_WINDOW_START:+--window-start "\$ACCEPT_WINDOW_START"} \\
    \${ACCEPT_WINDOW_HOURS:+--window-hours "\$ACCEPT_WINDOW_HOURS"}
  ANALYSIS=\$?
  echo
  echo "   first        : \$(head -1 "\$REC")"
  echo "   last         : \$(tail -1 "\$REC")"
  echo "   largest gap ACROSS a restart, in seconds:"
  # The measurement a running process cannot make about itself, and the one the first version of
  # this monitor could not make at all: it reset its clock on every launch, so a process that died
  # for six hours reported continuity.
  /usr/bin/awk -F'"gapAcrossRestartMs":' 'NF>1{split(\$2,a,","); if (a[1]+0 > m) m=a[1]+0} END{printf "      %.1f\\n", m/1000}' "\$REC"
  echo
  echo "   any gap_detected records (a monitoring gap, NOT an application outage):"
  /usr/bin/grep '"at":"gap_detected"' "\$REC" | tail -5 || echo "      (none)"
else
  echo "   NO RECORDS at \$REC"
  ANALYSIS=2
fi

# ── THE 72-HOUR WINDOW IS DECLARED, NEVER INFERRED ──────────────────────────
#
#   ACCEPT_WINDOW_START=2026-12-01T12:00:00Z ACCEPT_WINDOW_HOURS=72 ./verify.sh
#
# Without those variables this is a status report. With them it is an acceptance decision, and the
# analyser refuses a window that has not finished and one whose successful samples do not cover it
# end to end. Inferring the window from whatever the file spans would let a monitor restarted at
# hour 70 present two hours as the demonstration.
if [ -n "\${ACCEPT_WINDOW_START:-}" ]; then
  echo
  if [ "\$ANALYSIS" = "0" ]; then
    echo "WINDOW ACCEPTED for the declared \${ACCEPT_WINDOW_HOURS:-72}h from \$ACCEPT_WINDOW_START"
  else
    echo "WINDOW NOT ACCEPTED — see the findings above (analyser exit \$ANALYSIS)" >&2
  fi
fi

echo
echo "== any errors =="
if [ -s "\$DEST/monitor.err.log" ]; then tail -10 "\$DEST/monitor.err.log"; else echo "   (none)"; fi

echo
echo "WHAT THIS DOES AND DOES NOT ESTABLISH"
echo "  A gap-free window here establishes that each monitored API answered, reported itself"
echo "  non-production with its database connected, and was at the expected commit."
echo "  It does NOT establish that the office ran a cycle. Scheduler heartbeat age, run"
echo "  terminality, alert lifecycle and cost exposure are not published on a health endpoint."
echo "  Autonomous-office acceptance needs those from the database, combined with this."
`;
fs.writeFileSync(path.join(OUT, 'verify.sh'), verify, { mode: 0o755 });

const verifyCode = verify.replace(/#[^\n]*/g, '');
if (!/\b(rm|mv|cp)\b/.test(verifyCode) && !/launchctl (load|unload)/.test(verifyCode)) {
  ok('written, and it is read-only — no rm, no mv, no cp, no launchctl load/unload');
} else {
  bad('verify.sh is not read-only');
}
if (/gapAcrossRestartMs/.test(verify) && /gap_detected/.test(verify)) {
  ok('it reports the gap ACROSS restarts from the persisted records, not only the interval within '
    + 'one process');
} else {
  bad('verify.sh does not report gaps across restarts');
}
if (/does NOT establish that the office ran a cycle/.test(verify)
    && /needs those from the database, combined with this/.test(verify)) {
  ok('and it states in its own output that API availability alone is not autonomous-office '
    + 'acceptance, so a reading of it cannot be quoted as cycle evidence');
} else {
  bad('verify.sh does not state the limit of what it proves');
}

// ── 4. recover.sh ──────────────────────────────────────────────────────────
head('4. recover.sh — the recovery verification');

const recover = `#!/bin/bash
# Point 4: "Verify process recovery, persistent records and actual monitoring continuity."
#
# Kills the sampler and proves launchd brings it back AND that the restart is visible in the
# records. It deliberately does NOT unload the agent — that would be testing this script rather
# than the recovery path.
#
# The records are never truncated. A recovery test that clears the evidence first is a recovery
# test that destroys the thing it is verifying.
set -uo pipefail
LABEL="${LABEL}"
DEST="\$HOME/playnexa-monitor"
REC="\$DEST/continuity.jsonl"

PID_BEFORE="\$(launchctl list | awk -v l="\$LABEL" '\$3==l {print \$1}')"
STARTS_BEFORE="\$(/usr/bin/grep -c '"at":"started"' "\$REC" 2>/dev/null || echo 0)"
LINES_BEFORE="\$(wc -l < "\$REC" 2>/dev/null | tr -d ' ' || echo 0)"
echo "before : pid=\${PID_BEFORE:-none}  started_records=\$STARTS_BEFORE  lines=\$LINES_BEFORE"

if [ -z "\${PID_BEFORE:-}" ] || [ "\$PID_BEFORE" = "-" ]; then
  echo "the monitor is not running, so there is nothing to recover. Run ./install.sh first." >&2
  exit 1
fi

# The moment of the kill, in UTC. Every assertion about the recovered process is relative to this,
# so a successful sample the OLD process wrote before dying can never satisfy it.
T_KILL="\$(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "killing pid \$PID_BEFORE at \$T_KILL ..."
kill "\$PID_BEFORE" 2>/dev/null || true

PID_AFTER=""
for i in \$(seq 1 30); do
  sleep 3
  PID_AFTER="\$(launchctl list | awk -v l="\$LABEL" '\$3==l {print \$1}')"
  if [ -n "\${PID_AFTER:-}" ] && [ "\$PID_AFTER" != "-" ] && [ "\$PID_AFTER" != "\$PID_BEFORE" ]; then
    break
  fi
done

echo "after  : pid=\${PID_AFTER:-none}"
if [ -z "\${PID_AFTER:-}" ] || [ "\$PID_AFTER" = "-" ] || [ "\$PID_AFTER" = "\$PID_BEFORE" ]; then
  echo "FAILED: launchd did not start a new process within 90s. KeepAlive is not working." >&2
  exit 1
fi

# ── A NEW PROCESS IS NOT RECOVERY ───────────────────────────────────────────
#
# This used to accept a new pid plus a \`"at":"started"\` line matched with a shell glob. Neither is
# monitoring. A process can launch, record its start, fail every reading and sit there — and the
# glob \`*"\\"pid\\":\$PID_AFTER"*\` is a substring test, so pid 424 was satisfied by pid 4242.
#
# Recovery means: a SUCCESSFUL SAMPLE, of every required endpoint, dated after the kill, carrying
# the new pid as a NUMBER. The analyser asks exactly that.
echo
echo "waiting for a fresh successful sample from pid \$PID_AFTER ..."
RECOVERED=0
for i in \$(seq 1 25); do
  if /usr/bin/env node "\$DEST/imac-record-analyser.js" --records "\$REC" \\
       --require-pid "\$PID_AFTER" --fresh-after "\$T_KILL" \\
${REQUIRE_ENDPOINT_FLAGS}       --max-sample-age-seconds 240 >/dev/null 2>&1; then
    RECOVERED=1; break
  fi
  sleep 3
done

if [ "\$RECOVERED" != "1" ]; then
  echo "FAILED: a new process is running but has not produced a successful sample of every" >&2
  echo "        required endpoint since the kill at \$T_KILL. A restart is not recovery." >&2
  /usr/bin/env node "\$DEST/imac-record-analyser.js" --records "\$REC" \\
    --require-pid "\$PID_AFTER" --fresh-after "\$T_KILL" \\
${REQUIRE_ENDPOINT_FLAGS}    --max-sample-age-seconds 240 >&2 || true
  exit 1
fi

/usr/bin/env node "\$DEST/imac-record-analyser.js" --records "\$REC" \\
  --require-pid "\$PID_AFTER" --fresh-after "\$T_KILL" \\
${REQUIRE_ENDPOINT_FLAGS}  --max-sample-age-seconds 240

NEW_START="\$(/usr/bin/grep '"at":"started"' "\$REC" | tail -1)"
echo
echo "the restart, as the records have it:"
echo "\$NEW_START"
echo "\$NEW_START" | /usr/bin/grep -q '"gapAcrossRestartMs":[0-9]' \\
  && echo "ok: it measured the gap across the restart from the persisted records" \\
  || { echo "FAILED: no gap was measured across the restart." >&2; exit 1; }

LINES_AFTER="\$(wc -l < "\$REC" | tr -d ' ')"
if [ "\$LINES_AFTER" -gt "\$LINES_BEFORE" ]; then
  echo "ok: the records grew from \$LINES_BEFORE to \$LINES_AFTER lines and nothing was truncated"
else
  echo "FAILED: the records did not grow." >&2; exit 1
fi

echo
echo "RECOVERY VERIFIED: killed, restarted by launchd, and the gap is in the evidence."
`;
fs.writeFileSync(path.join(OUT, 'recover.sh'), recover, { mode: 0o755 });

const recoverCode = recover.replace(/#[^\n]*/g, '');
if (/kill "\$PID_BEFORE"/.test(recoverCode) && /PID_AFTER" != "\$PID_BEFORE/.test(recoverCode)) {
  ok('written: it kills the process and requires a DIFFERENT pid from launchd');
} else {
  bad('recover.sh does not verify a new process actually started');
}
if (/gapAcrossRestartMs/.test(recoverCode) && /LINES_AFTER" -gt "\$LINES_BEFORE/.test(recoverCode)) {
  ok('and it requires the restart to be visible in the persisted records, with the gap measured '
    + 'and nothing truncated — a new pid alone would only prove launchd restarted something');
} else {
  bad('recover.sh accepts a new pid without evidence in the records');
}
// And the thing the review found missing: a restart is not recovery. The analyser must be asked
// for a fresh SUCCESSFUL sample from the new pid, dated after the kill.
if (/--require-pid "\$PID_AFTER"/.test(recoverCode) && /--fresh-after "\$T_KILL"/.test(recoverCode)) {
  ok('and recovery is accepted only on a fresh SUCCESSFUL sample from the new pid, dated after '
    + 'the kill — not on a new process and a start record, which a process that fails every '
    + 'reading also produces');
} else {
  bad('recover.sh accepts recovery without a fresh successful sample from the new process');
}
for (const [script, code, name] of [[install, install, 'install.sh'], [recover, recover, 'recover.sh'],
  [verify, verify, 'verify.sh']]) {
  if (/imac-record-analyser\.js/.test(code)) ok(`${name} verifies through the analyser, not grep`);
  else bad(`${name} still decides from substring counts`);
  void script;
}
if (/truncat/.test(recover) && !/>\s*"\$REC"/.test(recoverCode)) {
  ok('and it never truncates the evidence it is verifying');
} else {
  bad('recover.sh may truncate the records');
}

// ── 5. uninstall.sh ───────────────────────────────────────────────────────
head('5. uninstall.sh');

const uninstall = `#!/bin/bash
# Remove the monitor. Leaves the RECORDS in place — they are the evidence.
set -uo pipefail
LABEL="${LABEL}"
PLIST="\$HOME/Library/LaunchAgents/\$LABEL.plist"
launchctl unload "\$PLIST" 2>/dev/null || true
rm -f "\$PLIST"
echo "unloaded and removed \$PLIST"
echo "records left in place at \$HOME/playnexa-monitor/continuity.jsonl"
echo "nothing belonging to the worker was touched"
`;
fs.writeFileSync(path.join(OUT, 'uninstall.sh'), uninstall, { mode: 0o755 });
if (/records left in place/.test(uninstall) && !/rm -rf/.test(uninstall)) {
  ok('written, and it removes the LaunchAgent without deleting the records');
} else {
  bad('uninstall.sh deletes evidence');
}

// ── 6. README ─────────────────────────────────────────────────────────────
head('6. README');

const readme = `# Independent continuity monitoring — office iMac

Run these **on the office iMac**, as the logged-in user. No sudo.

    ./install.sh     # installs and requires a fresh successful sample before claiming success
    ./verify.sh      # read-only: parses the records and reports every assertion by name
    ./recover.sh     # kills it and requires a fresh SUCCESSFUL sample from the new process
    ./uninstall.sh   # only if you want it gone; keeps the records

## Accepting a 72-hour window

The window is **declared**, never inferred from whatever the records happen to span. Without these
variables \`verify.sh\` is a status report; with them it is an acceptance decision:

    ACCEPT_WINDOW_START=2026-12-01T12:00:00Z ACCEPT_WINDOW_HOURS=72 ./verify.sh

It refuses a window that has not finished, and one whose successful samples do not cover it end to
end — including the stretch before the first record and after the last. A monitor restarted at hour
70 of a demonstration has a records file spanning two hours, and inferring the window from the file
would present those two hours as the demonstration.

## How it decides, and why not with grep

\`imac-record-analyser.js\` parses each line as JSON and reports assertions that have names. The
earlier version of this package counted substrings — \`grep -c '"ok":false'\` — which matches that
text anywhere on a line, so a sample whose own \`ok\` was true while a required endpoint failed
inside it counted as a success. It also compared process ids as text, so pid 4242 satisfied a check
for pid 424. Every assertion the analyser makes has a positive control beside it in
\`imac-record-analyser.test.js\`, because a checker that refuses everything passes every negative
test.

What it checks: every record parses; every required endpoint answered in every counted sample; the
newest sample is fresh; the clock is coherent (no backwards timestamps, nothing dated in the
future, and the sampler's own interval measurement agrees with its timestamps); every sample taken
was recorded; and, when a window is declared, that the window elapsed and is covered.

## What it monitors

${ENDPOINTS.map((e) => `- **${e.role}** — \`${e.url}/health\`${e.commit ? `, expecting commit \`${e.commit.slice(0, 7)}\`` : ''}`).join('\n')}
${SV_API ? '' : `
> **This package monitors the gated development environment only.** The synthetic-validation API
> did not exist when it was built, so no endpoint for it is pinned. Its records must not be read as
> covering that environment. Rebuild with \`--sv-api\` once it is up.
`}
Every 60 seconds it reads each endpoint and appends one JSON line to
\`~/playnexa-monitor/continuity.jsonl\`, recording the interval **actually achieved**.

## What it checks, beyond "did it answer"

A 200 is not a successful sample. Each reading must also show \`production: false\` (present, not
merely absent), \`db: connected\`, and — where a commit is pinned — the expected deployed commit.
Redirects are **not followed**: a 3xx is a failure that records its \`Location\`, because \`fetch\`
follows redirects by default and a 301 would otherwise have been recorded as a healthy reading of
the approved host.

The commit check catches **drift**. It is not proof of deployed code identity: a commit on a health
endpoint is what the service says about itself. The artifact digest is the proof, and it is verified
from inside the deployment, not from here.

## What this survives — and what it does not

This is a **user-level LaunchAgent**, and that has real limits. \`KeepAlive\` sounds broader than it
is:

| event | does the monitor keep running? |
|---|---|
| the sampler crashes or is killed | **Yes** — \`KeepAlive\` restarts it within seconds. \`recover.sh\` proves this. |
| a Claude Code session ends | **Yes** — it is not a child of any session. |
| the Railway worker restarts | **Yes** — unrelated process on a different machine. |
| you **log out** | **No.** A user LaunchAgent belongs to your login session and is unloaded with it. |
| the Mac **reboots** | **Only once you log back in.** It does not run before login. |
| the Mac is at the **login window** | **No.** Nothing of yours is running yet. |
| the Mac sleeps | Paused. Samples resume on wake, and the gap is recorded. |

So **continuity across a reboot requires either automatic login or someone logging in**. The
alternative is a LaunchDaemon, which runs before login and independently of any user — and needs
\`sudo\` and a root-owned file in \`/Library/LaunchDaemons\`, which the standing conditions rule
out. This package takes the narrower, non-privileged option deliberately, and the gap is **visible
rather than hidden**: on every launch the sampler reads the last timestamp off disk and records
\`gapAcrossRestartMs\`, so a six-hour logout appears in the evidence as a six-hour gap instead of
being silently papered over.

If a gap-free reboot window is required, enable automatic login for this user **or** keep the
machine logged in for the duration, and say which was done when reporting the result.

## What it proves, and what it does not

**Proves:** each monitored API answered, at a known interval, reporting itself non-production with
its database connected and at the expected commit; the latency of each reading; and where the gaps
were, including gaps spanning a restart of the monitor itself.

**Does not prove:** that the office did anything. Scheduler heartbeat age, run terminality, alert
lifecycle and cost exposure are not published on a health endpoint, so this monitor is silent about
all four.

**API availability alone is not autonomous-office acceptance.** Acceptance combines these records
with durable evidence from the database — scheduler initiation, planning, delegation, worker
execution, employee assignment, captured notification, acknowledgment, completion, evaluation,
escalation, executive reporting, memory creation and next-cycle recall, duplicate prevention,
recovery, alert lifecycle and measured cost. This file is one of those lines of evidence, not the
acceptance.

## What it does not touch

No sudo. No \`npm install\` — the sampler requires only node builtins. It holds **no credential**:
no Postgres client, no mailer, no \`DATABASE_URL\`. It installs one LaunchAgent under the label
\`${LABEL}\` and touches nothing belonging to the existing
worker — not its checkout, its LaunchAgent, its Keychain or FileVault.

## Requirements

- node >= 18 (global \`fetch\`). \`install.sh\` resolves node's absolute path on this machine and
  refuses an older version.
- Outbound HTTPS to ${ENDPOINTS.map((e) => `\`${new URL(e.url).host}\``).join(' and ')}.

## Why the absolute path matters

\`launchd\` does not inherit your shell's \`PATH\`. A plist that says \`node\` fails with a spawn
error and looks exactly like a monitor that never ran. \`install.sh\` writes the full path it
resolved, then waits for a fresh successful sample **carrying the pid launchd reported** — a load
that "succeeded", a line an earlier process wrote, and a process that is sampling the right thing
are three different claims.

## Files

| file | what it is |
|---|---|
| \`imac-continuity-sampler.js\` | the sampler, sha256 \`${samplerSha}\` |
| \`install.sh\` | resolves node, writes the plist, loads it, requires a fresh successful sample |
| \`verify.sh\` | read-only status, sample counts, largest gap within and across processes |
| \`recover.sh\` | kills it, proves launchd restarts it and the gap reaches the records |
| \`uninstall.sh\` | removes the LaunchAgent, leaves the records |
| \`MANIFEST.json\` | digests of all of the above |
`;
fs.writeFileSync(path.join(OUT, 'README.md'), readme);

if (/you \*\*log out\*\* \| \*\*No\.\*\*/.test(readme) && /Only once you log back in/.test(readme)
    && /does not run before login/i.test(readme)) {
  ok('written, and it corrects the LaunchAgent claim: logout unloads it, reboot resumes only at '
    + 'login, and the login window runs nothing — stated as a table rather than left to the word '
    + '"KeepAlive"');
} else {
  bad('the README does not correct the logout / reboot / pre-login limits');
}
if (/API availability alone is not autonomous-office acceptance/.test(readme)) {
  ok('and it says API availability alone is not acceptance, listing the database evidence that '
    + 'has to be combined with it');
} else {
  bad('the README does not state that availability is not acceptance');
}
if (SV_API ? readme.includes(SV_API) : /monitors the gated development environment only/.test(readme)) {
  ok(SV_API ? 'and it names both endpoints' : 'and it says plainly that only one environment is '
    + 'monitored, so its records cannot be misread as covering both');
} else {
  bad('the README misdescribes which environments are monitored');
}

// ── 7. MANIFEST ───────────────────────────────────────────────────────────
head('7. the manifest');

// Derived from what is actually in the output directory rather than hand-listed. The analyser was
// added to the package and NOT to this list, so the manifest recorded digests for six files while
// seven shipped — and an independent verification of "all package files" would have verified
// everything except the program that makes the acceptance decision.
const files = fs.readdirSync(OUT).filter((f) => f !== 'MANIFEST.json').sort();
const digests = {};
for (const f of files) {
  digests[f] = crypto.createHash('sha256').update(fs.readFileSync(path.join(OUT, f))).digest('hex');
}
for (const required of ['imac-continuity-sampler.js', 'imac-record-analyser.js', 'install.sh',
  'verify.sh', 'recover.sh', 'uninstall.sh', 'README.md']) {
  if (!files.includes(required)) bad(`${required} was not written into the package`);
}
let commit = 'unknown';
try {
  commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
} catch { /* a detached build is still a build */ }
const manifest = {
  builtAt: new Date().toISOString(),
  builtFromCommit: commit,
  label: LABEL,
  // All three pins per endpoint, so what the package verifies is machine-readable rather than
  // buried in a plist. The owner's review asked for exactly this: *"Verify the manifest includes
  // all three SV identity pins."*
  endpoints: ENDPOINTS.map((e) => ({
    role: e.role,
    url: e.url,
    expectCommit: e.commit || null,
    expectArtifact: e.artifact || null,
    expectEnvironment: e.environment || null,
  })),
  monitorsSyntheticValidation: Boolean(SV_API),
  // An acceptance window is DECLARED at verification time, never inferred from the records. Stated
  // here so nobody reads a records file spanning two hours as a 72-hour demonstration.
  acceptanceWindow: {
    declaredAtVerificationTime: true,
    inferredFromRecords: false,
    howToDeclare: 'ACCEPT_WINDOW_START=<iso> ACCEPT_WINDOW_HOURS=72 ./verify.sh',
  },
  verifiesByParsingRecords: true,
  requiresFreshSampleFromExactPid: true,
  requiresSudo: false,
  requiresNpmInstall: false,
  holdsCredential: false,
  touchesExistingWorker: false,
  followsRedirects: false,
  survivesLogout: false,
  survivesRebootWithoutLogin: false,
  files: digests,
  usable: fail === 0,
};
fs.writeFileSync(path.join(OUT, 'MANIFEST.json'), `${JSON.stringify(manifest, null, 1)}\n`);
ok(`${files.length} files, digests recorded, built from commit ${commit.slice(0, 7)}`);
note('the manifest records survivesLogout: false and survivesRebootWithoutLogin: false, so the '
  + 'limitation is machine-readable and not only prose');

// ── THE MANIFEST MUST CARRY EVERY PIN THE PACKAGE WAS BUILT WITH ───────────
//
// Read back from the written file rather than from the object in memory: the thing that ships is
// the file, and asserting the object would be asserting my own variable.
{
  const written = JSON.parse(fs.readFileSync(path.join(OUT, 'MANIFEST.json'), 'utf8'));
  const sv = (written.endpoints || []).find((e) => e.role === 'synthetic-validation');
  if (!SV_API) {
    note('no synthetic-validation endpoint in this package, so there are no SV pins to record');
  } else if (!sv) {
    bad('the manifest has no synthetic-validation endpoint although one was given');
  } else {
    const missing = ['expectCommit', 'expectArtifact', 'expectEnvironment'].filter((k) => !sv[k]);
    if (missing.length) {
      bad(`the manifest is missing ${missing.length} SV identity pin(s): ${missing.join(', ')}`,
        'a package whose manifest does not record what it pins cannot be audited after the fact');
    } else {
      ok('the manifest records all three synthetic-validation identity pins — commit, measured '
        + 'artifact digest and environment id');
    }
    // And they must be the values passed in, not placeholders.
    for (const [k, want] of [['expectCommit', SV_COMMIT], ['expectArtifact', SV_ARTIFACT],
      ['expectEnvironment', SV_ENVIRONMENT]]) {
      if (want && sv[k] !== want) bad(`the manifest's ${k} is not the value given on the command line`);
    }
  }
}

// ── 8. SHELL SYNTAX ───────────────────────────────────────────────────────
head('8. the scripts parse');

for (const f of ['install.sh', 'verify.sh', 'recover.sh', 'uninstall.sh']) {
  try {
    execFileSync('bash', ['-n', path.join(OUT, f)], { stdio: ['ignore', 'pipe', 'pipe'] });
    ok(`${f} parses`);
  } catch (e) {
    bad(`${f} does not parse`, String((e.stderr || e.message || '')).slice(0, 200));
  }
}

console.log(`\n  ${fail ? 'PACKAGE NOT USABLE' : 'PACKAGE READY'} — ${fail} failure(s)`);
console.log(`  ${OUT}\n`);
if (fail) console.log('  MANIFEST.json records usable: false.\n');
process.exit(fail ? 1 : 0);
