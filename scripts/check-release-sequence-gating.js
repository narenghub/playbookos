#!/usr/bin/env node
'use strict';
// ── DOES EVERY FAILED OR UNVERIFIABLE GATE BLOCK THE DEPLOYMENT? ─────────────
//
//   node scripts/check-release-sequence-gating.js ; echo $?
//
// Exit: 0 every failure mode blocked the deploy · 1 one did not · 3 not executed
//
// Owner directive 2026-12-04: *"verify that every failed or unverifiable gate blocks deployment."*
//
// ── WHAT IS ACTUALLY ASSERTED, AND WHY IT IS NOT THE EXIT CODE ──────────────
//
// `release.sh` exiting non-zero is NOT the property. A sequence could refuse loudly and still have
// already called `railway redeploy` — the exit code would look right and production would be
// holding new code. So the assertion is on the DEPLOY ITSELF: a fake `railway` on PATH writes a
// sentinel file when and only when `redeploy` is invoked, and for every failure mode that sentinel
// must not exist afterwards.
//
// ── THE POSITIVE CONTROL IS NOT OPTIONAL ────────────────────────────────────
//
// "The sentinel is absent" is also true of a harness that never wires the deploy up at all, which
// would make every negative case pass for the wrong reason — the same shape as a test suite that
// skips silently. So one case runs every gate green WITH `--deploy` and FAILS if the sentinel is
// missing. Without that, the rest proves nothing.
//
// ── WHY A SANDBOX RATHER THAN THE REAL SEQUENCE ─────────────────────────────
//
// Steps 2 and 3 run through `railway run`, which needs an authorized CLI and reaches production.
// Driving the real thing would either be impossible here or be a release. So release.sh is copied
// verbatim into a throwaway git repository whose `scripts/` holds stubs whose exit codes this
// script chooses, with a fake `railway` first on PATH. The file under test is unmodified; only its
// surroundings are controlled.
//
// It therefore proves the SEQUENCING of release.sh. It does not prove preflight, the migration job
// or the ledger reader — each of those has its own checker, and substituting a stub for one of them
// here would be exactly the measurement-standing-in-for-the-property error this file exists to
// guard against.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const EXIT_NOT_EXECUTED = 3;

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => { fail += 1; console.log(`  FAIL  ${m}`); if (d) console.log(`          ${d}`); };

const RELEASE = path.join(ROOT, 'scripts', 'release.sh');
if (!fs.existsSync(RELEASE)) {
  console.error('scripts/release.sh is not in this checkout — nothing to test.');
  process.exit(EXIT_NOT_EXECUTED);
}

// ── THE SANDBOX ──────────────────────────────────────────────────────────────
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'relgate-'));
const bin = path.join(sandbox, 'fakebin');
const scripts = path.join(sandbox, 'scripts');
fs.mkdirSync(bin, { recursive: true });
fs.mkdirSync(scripts, { recursive: true });

const SENTINEL = path.join(sandbox, 'DEPLOY_HAPPENED');

// release.sh, byte-for-byte.
fs.copyFileSync(RELEASE, path.join(scripts, 'release.sh'));
fs.chmodSync(path.join(scripts, 'release.sh'), 0o755);

const stub = (name, envVar) => {
  const p = path.join(scripts, name);
  fs.writeFileSync(p, `#!/usr/bin/env bash\necho "  [stub] ${name} $*"\nexit "\${${envVar}:-0}"\n`);
  fs.chmodSync(p, 0o755);
};
stub('preflight.sh', 'STUB_PREFLIGHT_EXIT');
stub('wait-for-deploy.sh', 'STUB_WAIT_EXIT');
stub('smoke-deployed.sh', 'STUB_SMOKE_EXIT');

// The fake railway. Distinguishes the migration job, the clearance read and the deploy, and is the
// ONLY thing that writes the sentinel.
fs.writeFileSync(path.join(bin, 'railway'), `#!/usr/bin/env bash
case "$*" in
  *redeploy*)
    echo "  [fake railway] redeploy invoked"
    printf 'deployed\\n' >> "${SENTINEL}"
    exit "\${STUB_REDEPLOY_EXIT:-0}" ;;
  *release-migrate.js*)
    echo "  [fake railway] migration job"
    exit "\${STUB_MIGRATE_EXIT:-0}" ;;
  *check-release-cleared.js*)
    if [ "\${STUB_CLEARED_MODE:-absent}" = "unreadable" ]; then
      echo "  FAIL  could not be verified — the release ledger could not be read" >&2
    else
      echo "  FAIL  is NOT cleared — no successful migration is recorded" >&2
    fi
    exit "\${STUB_CLEARED_EXIT:-0}" ;;
  *) echo "  [fake railway] unexpected: $*" >&2; exit 97 ;;
esac
`);
fs.chmodSync(path.join(bin, 'railway'), 0o755);

// A git repository, so step 0 has a real HEAD and a real cleanliness check.
const git = (...args) => execFileSync('git', ['-c', 'user.name=gate', '-c', 'user.email=g@e.test', ...args],
  { cwd: sandbox, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
git('init', '-q');
fs.writeFileSync(path.join(sandbox, 'README'), 'sandbox\n');
git('add', '-A');
git('commit', '-q', '-m', 'sandbox');
const HEAD = git('rev-parse', 'HEAD').trim();
const OTHER = 'a'.repeat(40) === HEAD ? 'b'.repeat(40) : 'a'.repeat(40);

function run(args, env = {}) {
  try { fs.rmSync(SENTINEL, { force: true }); } catch (_) { /* fresh */ }
  const r = spawnSync('bash', [path.join(scripts, 'release.sh'), ...args], {
    cwd: sandbox,
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SENTINEL, ...env },
  });
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}`, deployed: fs.existsSync(SENTINEL) };
}

// blocked: the deploy must not have happened, and the sequence must not claim success.
function blocked(label, args, env, { expectCode = null } = {}) {
  const r = run(args, env);
  if (r.deployed) {
    bad(`${label}: THE DEPLOY RAN ANYWAY`, 'redeploy was invoked despite the gate failing');
    return r;
  }
  if (r.code === 0) {
    bad(`${label}: blocked the deploy but exited 0`, 'a caller reading the status would see a pass');
    return r;
  }
  if (expectCode !== null && r.code !== expectCode) {
    bad(`${label}: blocked, but exit ${r.code} rather than ${expectCode}`);
    return r;
  }
  ok(`${label}: no deploy, exit ${r.code}`);
  return r;
}

console.log('RELEASE SEQUENCE GATING');
console.log(`  sandbox HEAD ${HEAD.slice(0, 12)}`);
console.log('');

try {
  // ── 1. THE POSITIVE CONTROL, FIRST ─────────────────────────────────────────
  //
  // Deliberately before the negatives. If the harness cannot make a deploy happen, every "no
  // deploy" below is vacuous, and finding that out last would mean trusting a dozen empty passes.
  const green = run([HEAD, '--compatibility-only', '--deploy']);
  green.deployed
    ? ok('positive control: every gate green + --deploy DOES deploy (so the negatives mean something)')
    : bad('positive control: a fully green run did NOT deploy',
      'the harness cannot observe a deploy, so no result below can be trusted');
  green.code === 0
    ? ok('positive control: a fully green run exits 0')
    : bad(`positive control: a fully green run exited ${green.code}`, green.out.slice(-400));

  // ── 2. DEPLOY IS OPT-IN ────────────────────────────────────────────────────
  const noFlag = run([HEAD, '--compatibility-only']);
  if (noFlag.deployed) bad('without --deploy: it deployed anyway', 'deploy must be a separate decision');
  else if (noFlag.code !== 0) bad(`without --deploy: exited ${noFlag.code} on an all-green run`);
  else ok('without --deploy: every gate passes, exits 0, and nothing is deployed');

  // ── 3. EVERY GATE, FAILED ──────────────────────────────────────────────────
  blocked('step 0 · bad sha format', ['not-a-sha', '--deploy'], {}, { expectCode: 2 });
  blocked('step 0 · HEAD is a different commit', [OTHER, '--deploy'], {});

  fs.writeFileSync(path.join(sandbox, 'dirty.txt'), 'uncommitted\n');
  blocked('step 0 · dirty working tree', [HEAD, '--compatibility-only', '--deploy'], {});
  fs.rmSync(path.join(sandbox, 'dirty.txt'));

  blocked('step 1 · preflight failed (exit 1)',
    [HEAD, '--compatibility-only', '--deploy'], { STUB_PREFLIGHT_EXIT: '1' });

  // The unverifiable case for preflight: exit 3 is "a step did not execute", which is not a pass.
  blocked('step 1 · preflight UNVERIFIABLE (exit 3, a step did not execute)',
    [HEAD, '--compatibility-only', '--deploy'], { STUB_PREFLIGHT_EXIT: '3' });

  blocked('step 2 · the migration job failed',
    [HEAD, '--compatibility-only', '--deploy'], { STUB_MIGRATE_EXIT: '1' });

  blocked('step 3 · the ledger does not clear this commit',
    [HEAD, '--compatibility-only', '--deploy'],
    { STUB_CLEARED_EXIT: '1', STUB_CLEARED_MODE: 'absent' });

  // The case the `unreadable` flag exists for: the ledger could not be READ. It must block
  // identically — boot and the release both fail closed on "I could not ask", not just on "no".
  const unread = blocked('step 3 · the ledger is UNREADABLE (unverifiable, not negative)',
    [HEAD, '--compatibility-only', '--deploy'],
    { STUB_CLEARED_EXIT: '1', STUB_CLEARED_MODE: 'unreadable' });
  /could not be read/.test(unread.out)
    ? ok('step 3 · the unverifiable cause reaches the operator, not just a refusal')
    : bad('step 3 · the unverifiable reason was swallowed',
      'an operator told only "not cleared" would re-run a migration that may have been fine');

  // ── 4. AFTER THE DEPLOY, SUCCESS IS STILL NOT ASSUMED ──────────────────────
  //
  // These do not block the deploy — it has already happened — so the property is different: the
  // sequence must not report a release. `railway redeploy` exits 0 on DEPLOY_STATUS_UNKNOWN, which
  // is exactly why steps 5 and 6 exist.
  const late = run([HEAD, '--compatibility-only', '--deploy'], { STUB_WAIT_EXIT: '1' });
  late.code !== 0 && !/RELEASED/.test(late.out)
    ? ok('step 5 · the commit never went live: refuses rather than declaring a release')
    : bad('step 5 · a deploy that never became live was reported as released', late.out.slice(-300));

  const smoke = run([HEAD, '--compatibility-only', '--deploy'], { STUB_SMOKE_EXIT: '1' });
  smoke.code !== 0 && !/RELEASED/.test(smoke.out)
    ? ok('step 6 · the application is not alive: refuses rather than declaring a release')
    : bad('step 6 · a dead application was reported as released', smoke.out.slice(-300));

  // And the one that must NOT be a gate, asserted as such: the deploy command's own exit code.
  const unknown = run([HEAD, '--compatibility-only', '--deploy'], { STUB_REDEPLOY_EXIT: '1' });
  unknown.code === 0 && /RELEASED/.test(unknown.out)
    ? ok('the deploy command exiting non-zero is NOT treated as a verdict — steps 5 and 6 decide')
    : bad('a non-zero deploy command changed the outcome',
      'railway up exits 0 for DEPLOY_STATUS_UNKNOWN, so its status cannot be the gate either way');
} catch (e) {
  bad('the harness itself failed', e.message);
} finally {
  try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch (_) { /* best effort */ }
  console.log('');
  console.log(fail
    ? `  ${fail} failure(s) — a gate did not block the deployment.`
    : '  Every failed or unverifiable gate blocks the deployment.');
  process.exit(fail ? 1 : 0);
}
