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
]) {
  if (re.test(stripped)) ok(`and it ${what}`);
  else bad(`the shipped sampler does NOT do this: ${what}`);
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
echo "== 3. install the sampler =="
mkdir -p "\$DEST"
cp "\$HERE/imac-continuity-sampler.js" "\$DEST/imac-continuity-sampler.js"
GOT="\$(shasum -a 256 "\$DEST/imac-continuity-sampler.js" | cut -d' ' -f1)"
echo "   sha256   \$GOT"
echo "   expected ${samplerSha}"
if [ "\$GOT" != "${samplerSha}" ]; then
  echo "   FAILED: the copied sampler does not match the package's digest." >&2
  exit 1
fi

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
# Three conditions, all required: a line that did not exist before, of kind "sample", with ok true,
# carrying the pid of the process launchd started. A load that "succeeded" and a process that is
# sampling the right thing are different claims, and the pid is what tells them apart.
PID="\$(launchctl list | awk -v l="\$LABEL" '\$3==l {print \$1}')"
echo "   launchd reports pid: \${PID:-none}"
FRESH=""
for i in \$(seq 1 30); do
  if [ -f "\$REC" ]; then
    NOW_LINES="\$(wc -l < "\$REC" | tr -d ' ')"
    if [ "\$NOW_LINES" -gt "\$BEFORE_LINES" ]; then
      FRESH="\$(tail -n "\$((NOW_LINES - BEFORE_LINES))" "\$REC" \\
        | /usr/bin/grep '"at":"sample"' | /usr/bin/grep '"ok":true' | tail -1 || true)"
      if [ -n "\$FRESH" ] && [ -n "\${PID:-}" ]; then
        case "\$FRESH" in
          *"\\"pid\\":\$PID"*) : ;;
          *) FRESH="" ;;       # a successful sample, but not from the process we just started
        esac
      fi
      [ -n "\$FRESH" ] && break
    fi
  fi
  sleep 3
done

if [ -n "\$FRESH" ]; then
  echo "   fresh successful sample from pid \${PID:-?}:"
  echo "   \$FRESH"
  echo
  echo "INSTALLED. Now run ./verify.sh, and ./recover.sh to prove it comes back after being killed."
else
  echo "   NO FRESH SUCCESSFUL SAMPLE after 90s." >&2
  echo "   The LaunchAgent loaded, but the process it started has not recorded a successful" >&2
  echo "   reading of every endpoint. That is a failure, not a slow start." >&2
  if [ -f "\$REC" ] && [ "\$(wc -l < "\$REC" | tr -d ' ')" -gt "\$BEFORE_LINES" ]; then
    echo "   new lines it DID write:" >&2
    tail -n "\$(( \$(wc -l < "\$REC" | tr -d ' ') - BEFORE_LINES ))" "\$REC" | tail -3 >&2
  fi
  echo "   stderr log:" >&2
  tail -20 "\$DEST/monitor.err.log" 2>/dev/null || echo "   (no stderr log)" >&2
  exit 1
fi
`;
fs.writeFileSync(path.join(OUT, 'install.sh'), install, { mode: 0o755 });

const installCode = install.replace(/#[^\n]*/g, '');
if (/sudo/.test(installCode)) bad('install.sh uses sudo, which the owner\'s conditions rule out');
else ok('written, and it uses no sudo');
if (/BEFORE_LINES/.test(installCode) && /"at":"sample"/.test(installCode)
    && /"ok":true/.test(installCode) && /pid/.test(installCode)) {
  ok('it requires a FRESH successful sample from the pid launchd just started — not merely a '
    + 'non-empty records file, which is already true on any re-install and would have reported '
    + 'success from a line an earlier, possibly dead, process wrote');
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
if launchctl list | grep -q "\$LABEL"; then
  launchctl list | grep "\$LABEL" | awk '{print "   pid="\$1"  last_exit="\$2"  label="\$3}'
else
  echo "   NOT LOADED — the monitor is not registered with launchd"
fi

echo
echo "== the records =="
if [ -s "\$REC" ]; then
  echo "   lines        : \$(wc -l < "\$REC" | tr -d ' ')"
  echo "   samples      : \$(/usr/bin/grep -c '"at":"sample"' "\$REC" || echo 0)"
  echo "   failed       : \$(/usr/bin/grep '"at":"sample"' "\$REC" | /usr/bin/grep -c '"ok":false' || echo 0)"
  echo "   process runs : \$(/usr/bin/grep -c '"at":"started"' "\$REC" || echo 0)"
  echo "   gap records  : \$(/usr/bin/grep -c '"at":"gap_detected"' "\$REC" || echo 0)"
  echo "   first        : \$(head -1 "\$REC")"
  echo "   last         : \$(tail -1 "\$REC")"
  echo
  echo "   largest interval actually achieved, in seconds (within a process):"
  /usr/bin/awk -F'"sinceLastMs":' 'NF>1{split(\$2,a,","); if (a[1]+0 > m) m=a[1]+0} END{printf "      %.1f\\n", m/1000}' "\$REC"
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

echo "killing pid \$PID_BEFORE ..."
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

# A new pid is not enough: the new process must have RECORDED its start, with the gap it measured
# across the restart. That is the evidence, and it is what the first version of the sampler could
# not produce.
NEW_START=""
for i in \$(seq 1 20); do
  NEW_START="\$(/usr/bin/grep '"at":"started"' "\$REC" | tail -1)"
  case "\$NEW_START" in
    *"\\"pid\\":\$PID_AFTER"*) break ;;
    *) NEW_START=""; sleep 3 ;;
  esac
done

if [ -z "\$NEW_START" ]; then
  echo "FAILED: a new process is running but recorded no start line for pid \$PID_AFTER." >&2
  exit 1
fi

echo
echo "the restart, as the records have it:"
echo "\$NEW_START"
echo
echo "\$NEW_START" | /usr/bin/grep -q '"restart":true' \\
  && echo "ok: it recognised itself as a restart" \\
  || echo "NOTE: restart flag not set — only expected on a first-ever run"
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
    ./verify.sh      # read-only: loaded? how many samples? largest gap? any errors?
    ./recover.sh     # kills it and proves launchd brings it back, with the gap in the records
    ./uninstall.sh   # only if you want it gone; keeps the records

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

const files = ['imac-continuity-sampler.js', 'install.sh', 'verify.sh', 'recover.sh',
  'uninstall.sh', 'README.md'];
const digests = {};
for (const f of files) {
  digests[f] = crypto.createHash('sha256').update(fs.readFileSync(path.join(OUT, f))).digest('hex');
}
let commit = 'unknown';
try {
  commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
} catch { /* a detached build is still a build */ }
const manifest = {
  builtAt: new Date().toISOString(),
  builtFromCommit: commit,
  label: LABEL,
  endpoints: ENDPOINTS.map((e) => ({ role: e.role, url: e.url, expectCommit: e.commit || null })),
  monitorsSyntheticValidation: Boolean(SV_API),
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
