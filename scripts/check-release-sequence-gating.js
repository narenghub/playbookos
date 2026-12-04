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

// Step 1c's delta rehearsal. A .js invoked as `node scripts/verify-release-delta-on-restore.js`,
// so the stub is JavaScript rather than a shell script — a bash stub would be run by node and die
// on a syntax error, which would pass the gate for the wrong reason.
fs.writeFileSync(path.join(scripts, 'verify-release-delta-on-restore.js'),
  '#!/usr/bin/env node\n'
  + "console.log('  [stub] delta rehearsal ' + process.argv.slice(2).join(' '));\n"
  + 'process.exit(Number(process.env.STUB_DELTA_EXIT || 0));\n');

// A file for RELEASE_DELTA_DUMP to point at. Its CONTENT is irrelevant — the stub above never
// reads it — but step 1c checks the path is a real file, so the "not a file" case has to be
// distinguishable from the "no dump given" case.
const FAKE_DUMP = path.join(sandbox, 'fake-prod.dump');
fs.writeFileSync(FAKE_DUMP, 'not a real dump\n');

// The fake railway. Distinguishes the migration job, the clearance read and the deploy, and is the
// ONLY thing that writes the sentinel.
fs.writeFileSync(path.join(bin, 'railway'), `#!/usr/bin/env bash
case "$*" in
  *redeploy*)
    echo "  [fake railway] redeploy invoked: $*"
    # The ARGUMENTS are recorded, not just the fact of a deploy, so the harness can assert WHICH
    # artifact was asked for. "a deploy happened" and "the intended commit was deployed" are
    # different claims, and only the second is what the gates above were about.
    printf '%s\\n' "$*" >> "${SENTINEL}"
    exit "\${STUB_REDEPLOY_EXIT:-0}" ;;
  *release-migrate.js*)
    echo "  [fake railway] migration job"
    # Step 2b reads this line to decide WHICH credential the migration used, so the stub has to be
    # able to report either one — and the shared-role warning migrate.js prints.
    echo "  connection: \${STUB_MIG_CONN:-MIGRATION_DATABASE_URL}"
    if [ "\${STUB_MIG_SHARED:-}" = "1" ]; then
      echo "  note: MIGRATION_DATABASE_URL is not set, so the migrator and the application share a role."
    fi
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

// A placeholder migrator URL, present for every run so the step-1b gate is satisfied by default.
// It is never connected to — the fake railway intercepts the command — and it is not a credential:
// no host that exists, no password. A case can remove it by passing MIGRATION_DATABASE_URL: ''.
const FAKE_MIG_URL = 'postgresql://fake-migrator@localhost:1/none';

function run(args, env = {}) {
  try { fs.rmSync(SENTINEL, { force: true }); } catch (_) { /* fresh */ }
  const merged = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    SENTINEL,
    MIGRATION_DATABASE_URL: FAKE_MIG_URL,
    ...env,
  };
  if (merged.MIGRATION_DATABASE_URL === '') delete merged.MIGRATION_DATABASE_URL;
  const r = spawnSync('bash', [path.join(scripts, 'release.sh'), ...args], {
    cwd: sandbox,
    encoding: 'utf8',
    timeout: 120000,
    env: merged,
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

  // ── THE EXACT ARTIFACT, NOT "THE LATEST ONE" ───────────────────────────────
  //
  // `railway redeploy` without --commit redeploys the LATEST deployment's existing image. Every
  // gate would pass for the commit the operator verified and a different artifact could ship.
  // So the deploy must NAME this commit.
  const deployArgs = green.deployed ? fs.readFileSync(SENTINEL, 'utf8') : '';
  deployArgs.includes('--commit') && deployArgs.includes(HEAD)
    ? ok(`the deploy names the exact commit (--commit ${HEAD.slice(0, 12)}), not "the latest deployment"`)
    : bad('the deploy did not name the release commit',
      `redeploy was invoked as: ${deployArgs.trim() || '(nothing recorded)'}`);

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

  // ── STEP 1c · THE DELTA REHEARSAL ──────────────────────────────────────────
  //
  // Every case above passes --compatibility-only, which runs no migration and therefore has no
  // delta to rehearse — so step 1c skips in all of them and none of them exercises it. These do
  // the opposite: they omit the flag, so a migration WOULD run and the rehearsal is required.
  //
  // The positive control comes first again, for the same reason as the one at the top of the file.
  // A gate that always refuses is indistinguishable from a gate that is simply broken, and a
  // mandatory rehearsal that could never be satisfied would stop every release rather than the
  // unsafe ones.
  const deltaGreen = run([HEAD, '--deploy'], { RELEASE_DELTA_DUMP: FAKE_DUMP });
  deltaGreen.deployed && deltaGreen.code === 0
    ? ok('step 1c · positive control: a dump present and the rehearsal green DOES release')
    : bad(`step 1c · positive control: exit ${deltaGreen.code}, deployed=${deltaGreen.deployed}`,
      deltaGreen.out.slice(-500));
  /the delta rehearsal exited 0/.test(deltaGreen.out)
    ? ok('step 1c · the rehearsal is reported as having run, not assumed')
    : bad('step 1c · a green release never reported running the rehearsal', deltaGreen.out.slice(-300));

  // Production + a migration + no dump. The owner's requirement is that the rehearsal happens
  // against a restore of the real database, so the absence of one is a refusal rather than a note.
  const noDump = blocked('step 1c · production release with no RELEASE_DELTA_DUMP', [HEAD, '--deploy'], {});
  /RELEASE_DELTA_DUMP is not set/.test(noDump.out)
    ? ok('step 1c · the refusal names the missing variable and how to produce a dump')
    : bad('step 1c · the refusal does not say what is missing', noDump.out.slice(-300));

  blocked('step 1c · RELEASE_DELTA_DUMP points at something that is not a file',
    [HEAD, '--deploy'], { RELEASE_DELTA_DUMP: path.join(sandbox, 'no-such-file.dump') }, { expectCode: 2 });

  blocked('step 1c · the rehearsal failed (exit 1)',
    [HEAD, '--deploy'], { RELEASE_DELTA_DUMP: FAKE_DUMP, STUB_DELTA_EXIT: '1' });

  // Exit 3 is "did not execute" — no Postgres, or a restore that produced nothing. It is the case
  // most likely to be read as a pass, because the harness prints no failures when it never ran.
  blocked('step 1c · the rehearsal DID NOT EXECUTE (exit 3)',
    [HEAD, '--deploy'], { RELEASE_DELTA_DUMP: FAKE_DUMP, STUB_DELTA_EXIT: '3' });

  // A non-production target must not be held to the production-dump requirement: requiring a
  // production dump to release to staging would make the staging path unusable, and an unusable
  // safe path is how people end up releasing straight to production.
  const stagingNoDump = run([HEAD, '--deploy'],
    { RELEASE_BASE_URL: 'https://playbookos-staging.up.railway.app' });
  stagingNoDump.deployed && stagingNoDump.code === 0
    ? ok('step 1c · a staging release with no dump still proceeds')
    : bad(`step 1c · staging was blocked by the production dump requirement (exit ${stagingNoDump.code})`,
      stagingNoDump.out.slice(-400));
  /delta rehearsal skipped: target is/.test(stagingNoDump.out)
    ? ok('step 1c · the staging skip prints its reason rather than passing silently')
    : bad('step 1c · staging skipped the rehearsal with no reason given', stagingNoDump.out.slice(-300));

  // And --compatibility-only, which genuinely has no delta: skipped, with the reason stated.
  const compatSkip = run([HEAD, '--compatibility-only', '--deploy']);
  /not applicable: --compatibility-only runs no migration/.test(compatSkip.out)
    ? ok('step 1c · --compatibility-only states why there is nothing to rehearse')
    : bad('step 1c · --compatibility-only skipped the rehearsal silently', compatSkip.out.slice(-300));

  // ── THE OPTION-B GATES ─────────────────────────────────────────────────────
  //
  // MIGRATION_DATABASE_URL was removed from the playbookos service, so the release runner can no
  // longer have it injected. These three are what stop that change turning into a release that
  // quietly migrates through the application's own credential.
  blocked('step 1b · the migrator credential is not exported (option B)',
    [HEAD, '--compatibility-only', '--deploy'], { MIGRATION_DATABASE_URL: '' }, { expectCode: 2 });

  blocked('step 2b · the migration fell back to DATABASE_URL',
    [HEAD, '--compatibility-only', '--deploy'], { STUB_MIG_CONN: 'DATABASE_URL' });

  // Exits 0 and proves nothing: the two credentials being the SAME role is the nominal separation
  // measured on production today, and under it a role that can INSERT into release_migrations can
  // clear its own build.
  blocked('step 2b · the migrator and the application are the same role',
    [HEAD, '--compatibility-only', '--deploy'], { STUB_MIG_SHARED: '1' });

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
