// ── THE GENERATED SHELL COMMANDS MUST ACTUALLY RUN ─────────────────────────
//
//   node --test scripts/imac-package-invocation.test.js
//
// ── WHY THIS FILE EXISTS ────────────────────────────────────────────────────
//
// The package's shell scripts are generated from a JavaScript template, and a template that emits
// `\\` at the end of a line produces a command bash accepts and misreads: `\\` is a literal
// backslash ARGUMENT, not a line continuation. `bash -n` parses it happily. The builder's own
// regex assertions matched it happily. It would have failed for the first time during installation
// on the office iMac, with the monitor half-installed and the owner standing there.
//
// So the generated invocation is EXTRACTED from the built script and EXECUTED against fixture
// records, with the analyser where the script expects it. Nothing short of running it catches a
// quoting defect in a generated command.
//
// It also pins the thing that bug would have broken: that every endpoint the package monitors is
// REQUIRED of every sample, so a sample which reached one API and not the other cannot pass.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const BUILDER = path.join(__dirname, 'build-imac-monitor-package.js');

const SV = 'https://sv-worker-api-production.up.railway.app';
const GATED = 'https://m7-dev-worker-api-production.up.railway.app';

let pkg;
test.before(() => {
  pkg = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-inv-'));
  execFileSync(process.execPath, [BUILDER, '--out', pkg,
    '--sv-api', SV, '--sv-commit', 'a'.repeat(40), '--sv-artifact', 'b'.repeat(64),
    '--sv-environment', 'dfb4c5a7-d7c3-41fb-a30a-6972c9d42fd7',
    '--gated-api', GATED, '--gated-commit', 'c'.repeat(40)],
  { cwd: ROOT, encoding: 'utf8', timeout: 180000 });
});

/**
 * Pull the first analyser invocation out of a generated script, joining its line continuations the
 * way bash would, and return it as a single command string.
 */
function invocationFrom(script) {
  const src = fs.readFileSync(path.join(pkg, script), 'utf8');
  const lines = src.split('\n');
  // The INVOCATION, not the `cp` that installs the file: install.sh mentions the analyser's
  // filename twice, and taking the first mention extracted a copy command. A test that silently
  // measures the wrong line is the defect this whole file is about.
  const start = lines.findIndex((l) => /imac-record-analyser\.js" --records/.test(l));
  assert.ok(start >= 0, `${script} contains no analyser invocation`);
  const parts = [];
  for (let i = start; i < lines.length; i += 1) {
    const l = lines[i];
    parts.push(l.replace(/\\\s*$/, ''));
    if (!/\\\s*$/.test(l)) break;
  }
  return parts.join(' ');
}

/** A records file the analyser should accept for pid 4242 since one hour ago. */
function records(dir, { bothEndpoints = true } = {}) {
  const now = Date.now();
  const iso = (msAgo) => new Date(now - msAgo).toISOString();
  const readings = bothEndpoints
    ? [{ role: 'gated', ok: true }, { role: 'synthetic-validation', ok: true }]
    : [{ role: 'gated', ok: true }];
  const lines = [
    { at: 'started', ts: iso(180000), pid: 4242 },
    { at: 'sample', ts: iso(120000), pid: 4242, sinceLastMs: 60000, ok: true, readings },
    { at: 'sample', ts: iso(60000), pid: 4242, sinceLastMs: 60000, ok: true, readings },
  ];
  const file = path.join(dir, 'continuity.jsonl');
  fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  return file;
}

/** Run a generated invocation with the variables the script would have set. */
function runInvocation(script, { pid = '4242', freshAfter, bothEndpoints = true } = {}) {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'dest-'));
  fs.copyFileSync(path.join(pkg, 'imac-record-analyser.js'),
    path.join(dest, 'imac-record-analyser.js'));
  const rec = records(dest, { bothEndpoints });
  const cmd = invocationFrom(script)
    .replace(/^\s*if\s+/, '')
    .replace(/>\/dev\/null 2>&1; then\s*$/, '')
    .replace(/; then\s*$/, '');
  const t0 = freshAfter || new Date(Date.now() - 3600000).toISOString();
  const r = spawnSync('bash', ['-c', cmd], {
    encoding: 'utf8',
    env: { ...process.env, DEST: dest, REC: rec, PID: pid, PID_AFTER: pid, T0: t0, T_KILL: t0 },
  });
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

for (const script of ['install.sh', 'recover.sh']) {
  test(`${script}: the generated analyser command runs and accepts healthy records`, () => {
    const { code, out } = runInvocation(script);
    // A literal `\` argument — the `\\` defect — shows up here as the analyser refusing an
    // argument it cannot parse, or as bash reporting a command it cannot find.
    assert.doesNotMatch(out, /\\: (command not found|No such file)/);
    assert.equal(code, 0, `the generated command did not succeed:\n${out}`);
  });

  test(`${script}: it REQUIRES every endpoint the package monitors`, () => {
    // Records where only `gated` answered. The invocation must refuse them, which is what proves
    // the --require-endpoint flags reached the analyser rather than being eaten by a bad
    // continuation.
    const { code, out } = runInvocation(script, { bothEndpoints: false });
    assert.equal(code, 1, `a sample missing synthetic-validation was accepted:\n${out}`);
  });

  test(`${script}: it rejects a pid that is a prefix of the recorded one`, () => {
    const { code } = runInvocation(script, { pid: '424' });
    assert.equal(code, 1, 'pid 424 was satisfied by a sample from pid 4242');
  });

  test(`${script}: it rejects samples older than the declared instant`, () => {
    const { code } = runInvocation(script, { freshAfter: new Date().toISOString() });
    assert.equal(code, 1, 'a sample predating the declared instant was accepted as fresh');
  });
}

test('no generated script contains a double-backslash line continuation', () => {
  // The defect itself, pinned directly, because the symptom is invisible to `bash -n`.
  for (const script of ['install.sh', 'verify.sh', 'recover.sh', 'uninstall.sh']) {
    const src = fs.readFileSync(path.join(pkg, script), 'utf8');
    const offenders = src.split('\n')
      .map((l, i) => ({ l, i }))
      .filter(({ l }) => /\\\\\s*$/.test(l) && !/^\s*#/.test(l));
    assert.deepEqual(offenders.map(({ i }) => i + 1), [],
      `${script} has \\\\ at the end of line(s) ${offenders.map(({ i }) => i + 1).join(', ')} — `
      + 'bash reads that as a literal backslash argument, not a continuation');
  }
});

test('verify.sh declares the acceptance window instead of inferring it', () => {
  const src = fs.readFileSync(path.join(pkg, 'verify.sh'), 'utf8');
  assert.match(src, /ACCEPT_WINDOW_START/);
  assert.match(src, /--window-start/);
  assert.doesNotMatch(src, /grep -c '"at":"sample"'/);
});

// ── A MATCH REPORTED AS A FAILURE, BECAUSE OF pipefail ─────────────────────
//
// verify.sh decided the LaunchAgent's state with `launchctl list | grep -q "$LABEL"` under
// `set -uo pipefail`. grep -q exits the instant it matches, launchctl is SIGPIPEd and exits 141,
// and pipefail makes 141 the status of the pipeline — so a MATCH is reported as a failure.
//
// Measured on the office iMac, 2026-12-08: `launchctl print` said "state = running", `launchctl
// list` listed the label against pid 95560, `ps` showed PPID 1 — and verify.sh printed
// "NOT LOADED — the monitor is not registered with launchd". It is a race, which is why the pid
// query a few lines earlier was fine: awk consumes all its input, so nothing is SIGPIPEd.
//
// The project's release discipline states the general rule: never pipe a verification through
// head, tail or grep and treat what you see as the result. This pins it for the one script whose
// whole job is to report whether the monitor is running.
test('no generated script decides state with grep -q under pipefail', () => {
  for (const name of ['verify.sh', 'install.sh', 'recover.sh']) {
    const src = fs.readFileSync(path.join(pkg, name), 'utf8');
    if (!/set -[a-z]*o pipefail/.test(src)) continue;
    // Comment lines are stripped: these scripts carry the explanation of this very defect, which
    // quotes the broken pipeline verbatim. A checker that cannot tell code from prose about code
    // would refuse the documentation and pass the bug the moment someone deleted the comment.
    const code = src.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    assert.doesNotMatch(code, /launchctl list \| grep/,
      `${name} pipes launchctl into grep under pipefail: a match exits 141 and reads as "not loaded"`);
    assert.doesNotMatch(code, /\| grep -q /,
      `${name} uses grep -q inside a pipeline under pipefail, which reports a match as a failure`);
  }
});

test('verify.sh identifies the agent by exact field equality, not substring', () => {
  // The same reason the pid check uses numeric equality: a different label that merely CONTAINS
  // this one must not satisfy a check for it.
  const src = fs.readFileSync(path.join(pkg, 'verify.sh'), 'utf8');
  assert.match(src, /launchctl list \| awk -v l="\$LABEL" '\$3==l/);
});

test('the manifest records all three synthetic-validation pins', () => {
  const m = JSON.parse(fs.readFileSync(path.join(pkg, 'MANIFEST.json'), 'utf8'));
  const sv = m.endpoints.find((e) => e.role === 'synthetic-validation');
  assert.ok(sv, 'no synthetic-validation endpoint in the manifest');
  assert.equal(sv.expectCommit, 'a'.repeat(40));
  assert.equal(sv.expectArtifact, 'b'.repeat(64));
  assert.equal(sv.expectEnvironment, 'dfb4c5a7-d7c3-41fb-a30a-6972c9d42fd7');
  assert.equal(m.acceptanceWindow.inferredFromRecords, false);
  assert.equal(m.usable, true);
});

test('the package ships the analyser and both digests are recorded', () => {
  const m = JSON.parse(fs.readFileSync(path.join(pkg, 'MANIFEST.json'), 'utf8'));
  const names = Object.keys(m.files || {});
  for (const f of ['imac-continuity-sampler.js', 'imac-record-analyser.js', 'install.sh',
    'verify.sh', 'recover.sh', 'uninstall.sh']) {
    assert.ok(names.includes(f), `${f} is not in the manifest's file digests`);
    assert.ok(fs.existsSync(path.join(pkg, f)), `${f} was not written`);
  }
});

test('no script uses sudo, and none enables automatic login or touches FileVault', () => {
  // The owner's conditions, asserted against the shipped bytes.
  for (const script of ['install.sh', 'verify.sh', 'recover.sh', 'uninstall.sh']) {
    const src = fs.readFileSync(path.join(pkg, script), 'utf8').replace(/#[^\n]*/g, '');
    assert.doesNotMatch(src, /\bsudo\b/, `${script} uses sudo`);
    assert.doesNotMatch(src, /fdesetup|FileVault/i, `${script} touches FileVault`);
    assert.doesNotMatch(src, /autologin|com\.apple\.loginwindow/i,
      `${script} touches automatic login`);
    assert.doesNotMatch(src, /pnxworker|m7-dev-cloud-worker|worker-client/i,
      `${script} refers to the existing worker`);
  }
});
