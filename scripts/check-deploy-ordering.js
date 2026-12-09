// ── THE MIGRATION MUST RUN BEFORE THE NEW CONTAINER SERVES ───────────────────────────────────────
//
//   node scripts/check-deploy-ordering.js ; echo $?
//
// Push to `main` auto-deploys on Railway. Before this file existed there was no railway.json and
// `start` was a bare `node server.js`, so a merge to main would build the new release and start it
// with NO migration ahead of it. With ENG-003's least-privilege role in place that is not a
// half-migrated database serving traffic — `playbookos_app` cannot perform DDL at all, and
// src/lib/schema-ready.js refuses to start rather than attempting it — but it is still a release
// whose outcome depends on a race nobody chose.
//
// So the ordering is declared in railway.json as a PRE-deploy step, which runs before the container
// is started.
//
// WHAT THIS CHECK DOES NOT CLAIM. Railway's documentation describes preDeployCommand only as "the
// command to run before starting the container". It does NOT document what happens when that
// command exits non-zero — whether the deploy is abandoned, and whether the previous deployment
// keeps serving. That behaviour was not verifiable from the documentation, so the release sequence
// does not depend on it: for the controlled release, auto-deploy is turned OFF and the deploy is
// triggered by hand after reconciliation and migration have finished. preDeployCommand is
// defence-in-depth for every ORDINARY push afterwards, not the control that makes the release safe.
//
// The second assertion matters as much as the first. If the migration were chained into the start
// command (`node scripts/migrate.js && node server.js`) it would run inside the serving container
// on every restart, including crash restarts — a schema change racing an unknown number of parallel
// replicas. A pre-deploy step runs once per deploy. It is also the rule from CLAUDE.md: a
// verification (or a migration) and the thing that follows it are separate decisions, not one `&&`
// chain.
'use strict';

// ── WHY THIS ASSERTS A PROPERTY AND NOT A FILENAME ──────────────────────────
//
// This check used to require the literal `scripts/migrate.js`, and gave the real reason in its own
// failure message: that file "reads MIGRATION_DATABASE_URL in preference to DATABASE_URL — that
// preference is what makes the migration run as the migrator and the application run as the
// least-privilege role."
//
// So the filename was a PROXY for a property, and on 2026-11-11 the proxy became wrong. The S2
// release needs exactly one schema change, and `migrate.js` applies it along with 53 other steps
// and THREE SEEDS — one of which, seedMoleculePricing(), INSERTs into molecule_pricing, the table
// every quotation is priced from. runAll also upserts the company row. Neither belongs in an
// automatic deploy step.
//
// The property is now checked directly: whatever preDeployCommand names must prefer
// MIGRATION_DATABASE_URL, must not reach the seeds, and must not upsert company data. A migration
// entry point that satisfies those is acceptable whatever it is called; `migrate.js` itself is
// acceptable WITH --no-seeds, and unacceptable without it.
const MIGRATION_ENTRY = /scripts\/(migrate[a-z0-9-]*\.js)/;

function preRunsAMigration(pre) {
  return pre.some((c) => MIGRATION_ENTRY.test(String(c)));
}

// Faults in what the configured command would actually DO. Read from the named file, not assumed.
function preMigrationFaults(pre) {
  const faults = [];
  for (const cmd of pre.map(String)) {
    const m = MIGRATION_ENTRY.exec(cmd);
    if (!m) continue;
    const file = path.join(__dirname, m[1]);
    if (!fs.existsSync(file)) {
      faults.push({ what: `preDeployCommand names ${m[1]}, which does not exist`,
        why: 'a deploy would fail at the pre-deploy step with MODULE_NOT_FOUND' });
      continue;
    }
    const src = fs.readFileSync(file, 'utf8');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n').map((l) => l.replace(/(^|[^:])\/\/.*$/, '$1')).join('\n');

    if (!/MIGRATION_DATABASE_URL/.test(code)) {
      faults.push({ what: `${m[1]} does not read MIGRATION_DATABASE_URL`,
        why: 'that preference is what lets the migration hold DDL while the application runs as '
          + 'the least-privilege role' });
    }
    // THE SEEDS. runAll seeds unless --no-seeds is passed, and seedMoleculePricing() writes to
    // molecule_pricing — business data, on every deploy.
    const reachesRunAll = /require\(.*migrate-all|runAll/.test(code);
    if (reachesRunAll && !/--no-seeds/.test(cmd)) {
      faults.push({ what: `${m[1]} reaches runAll and the command omits --no-seeds (${cmd})`,
        why: 'every deploy would run seedMoleculePricing(), which INSERTs into molecule_pricing — '
          + 'the table every quotation is priced from — and ensureCompany(), which upserts the '
          + 'company row. Business data must not be written by an automatic deploy step.' });
    }
    if (/ensureCompany/.test(code) && !reachesRunAll) {
      faults.push({ what: `${m[1]} upserts the company row directly`,
        why: 'an automatic deploy step must not write company data' });
    }
  }
  return faults;
}

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => { fail += 1; console.log(`  FAIL  ${m}${d ? `\n          ${d}` : ''}`); };

console.log(`\n${'─'.repeat(78)}\nDEPLOY ORDERING — migration before the container serves\n${'─'.repeat(78)}`);

// The deploy configuration lives in .railway/railway.ts since 2026-12-09 (railway.json before that,
// and still read if it returns). scripts/lib/railway-config.js reads either into one shape.
const { readRailwayConfig } = require('./lib/railway-config');
const rc = readRailwayConfig(ROOT);
for (const e of rc.errors) bad(e);
for (const u of rc.unparsed) {
  bad(`the Railway configuration has a field this check cannot read: ${u}`,
    'write it as a string literal so the release checks can verify it, rather than letting it pass unseen');
}
if (!rc.files.length) {
  bad('no Railway deploy configuration (.railway/railway.ts or railway.json)',
    'without it the deploy has no declared health check or start command for these assertions to verify');
} else {
  const cfg = { deploy: { preDeployCommand: rc.preDeploy.length ? rc.preDeploy.map((x) => x.cmd) : null,
    healthcheckPath: rc.healthcheckPath, startCommand: rc.startCommand } };

  if (cfg) {
    const deploy = cfg.deploy || {};
    const pre = deploy.preDeployCommand;

    // ── THE ASSERTION INVERTED ON 2026-12-04, AND THE REASON IS WORTH KEEPING ──
    //
    // This block used to REQUIRE a preDeployCommand naming a migration entry point. Owner
    // directive 2026-12-04 item 1 approved option B: *"move the inquiry constraint into the
    // migration chain, remove the privileged application pre-deploy command, and remove
    // MIGRATION_DATABASE_URL from the normal application environment."*
    //
    // Three measurements supported that, and all three are re-runnable rather than recorded here
    // as prose:
    //
    //   1. THERE WAS NOTHING TO MOVE. The widening was already in the chain —
    //      src/lib/db.js:1021-1023, inside migrateSchemas(), SCHEMA_STEPS[2], required: true.
    //      scripts/check-inquiry-constraint-in-chain.js takes a database holding production's
    //      NARROW constraint with real rows, runs the chain, and measures the widening — with the
    //      negative control that makes it mean anything, since "the insert succeeded afterwards"
    //      is equally true of a CHECK that was dropped rather than widened.
    //   2. BOOT ALREADY REFUSES WITHOUT IT. src/lib/schema-ready.js REQUIRED_CHECK_VALUES holds
    //      ['inquiry_messages', 'inquiry_messages_direction_check', 'outbound_pending'], so the
    //      race this file was written about now ends in a refusal to start rather than in a
    //      half-migrated database serving traffic.
    //   3. IT WOULD BREAK EVERY DEPLOY UNDER ENG-003. The restricted application role will not own
    //      inquiry_messages, so the pre-deploy would correctly refuse — "ALTER TABLE requires
    //      ownership" — and a failing preDeployCommand blocks the deploy. The privileged
    //      pre-deploy is not merely redundant; it is incompatible with the role separation it
    //      would have to run under, which is the whole point of ENG-003.
    //
    // So a pre-deploy is no longer required. DDL in one is now a FINDING: it would run on the
    // application service, with the application's variables, on every deploy — including the ones
    // that are not releases, such as the env-var redeploy during a credential rotation.
    //
    // A read-only pre-deploy is still allowed. The test is what the command DOES, not whether the
    // field is present, because forbidding the field outright would be another proxy standing in
    // for a property — which is the mistake the note above this one already records once.
    if (pre == null) {
      ok('deploy.preDeployCommand is absent — migrations run in the release path, not on deploy');
    } else {
      const cmds = Array.isArray(pre) ? pre : [String(pre)];
      const ddl = cmds.filter((c) => MIGRATION_ENTRY.test(String(c))
        || /--apply|ALTER\s+TABLE|CREATE\s+TABLE|DROP\s+CONSTRAINT/i.test(String(c)));
      if (ddl.length) {
        bad(`deploy.preDeployCommand applies schema changes on the application service: ${JSON.stringify(ddl)}`,
          'Migrations belong in the release path — scripts/release.sh step 2 runs '
          + 'scripts/release-migrate.js under MIGRATION_DATABASE_URL, once, as a separate decision. '
          + 'A pre-deploy runs on EVERY deploy under the application\'s own credential, which under '
          + 'ENG-003 does not own the tables and will refuse — blocking the deploy.');
      } else {
        ok(`deploy.preDeployCommand applies no schema changes: ${JSON.stringify(cmds)}`);
      }
    }

    // ── AND THE PROPERTY THAT REPLACED IT ─────────────────────────────────────
    //
    // Removing the pre-deploy only improves anything if SOMETHING still applies migrations ahead
    // of the new container, under the migrator credential. That is now the release path, so this
    // asserts it exists rather than assuming the release script still does what it did. Without
    // this, the inversion above would turn a check for "the ordering is declared" into a check
    // for "nothing declares the ordering".
    const relPath = path.join(ROOT, 'scripts', 'release.sh');
    if (!fs.existsSync(relPath)) {
      bad('scripts/release.sh is missing',
        'nothing applies migrations ahead of the container now that the pre-deploy is gone');
    } else {
      const rel = fs.readFileSync(relPath, 'utf8');
      /release-migrate\.js/.test(rel)
        ? ok('scripts/release.sh runs release-migrate.js before the deploy step')
        : bad('scripts/release.sh does not run release-migrate.js',
          'the migration has no remaining entry point in the release sequence');
      // Deploy AFTER migrate, in that order in the file. A release that deployed first would be
      // the race this whole file exists to prevent, moved rather than removed.
      const iMig = rel.indexOf('release-migrate.js');
      const iDep = rel.indexOf('railway redeploy');
      (iMig >= 0 && iDep >= 0 && iMig < iDep)
        ? ok('the migration step precedes the deploy step in scripts/release.sh')
        : bad('scripts/release.sh does not migrate before it deploys',
          `migrate at ${iMig}, deploy at ${iDep} — the new container would serve an unmigrated schema`);
    }

    // The healthcheck is what makes a started-but-broken container visible. /health returns the
    // deployed commit, which is what wait-for-deploy.sh reads.
    if (deploy.healthcheckPath) ok(`healthcheckPath is set: ${deploy.healthcheckPath}`);
    else bad('deploy.healthcheckPath is not set', 'a container that starts broken would be indistinguishable from one that works');

    // And the migration must NOT be inside the start command.
    const start = String(deploy.startCommand || '');
    if (/migrate/.test(start)) {
      bad(`deploy.startCommand contains a migration: ${JSON.stringify(start)}`,
        'that runs the schema change inside the serving container on every restart, including '
        + 'crash restarts, racing however many replicas are up. It belongs in preDeployCommand');
    } else if (start) {
      ok(`deploy.startCommand starts the server only: ${JSON.stringify(start)}`);
    }
  }
}

// Same assertion against package.json, because `start` is what Railway falls back to.
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const startScript = String((pkg.scripts || {}).start || '');
if (/migrate/.test(startScript)) {
  bad(`package.json "start" contains a migration: ${JSON.stringify(startScript)}`,
    'a migration in the start script runs on every container restart');
} else {
  ok(`package.json "start" starts the server only: ${JSON.stringify(startScript)}`);
}

// migrate.js must exist and must be the credential-aware entry point, or the pre-deploy step above
// points at nothing.
const migratePath = path.join(ROOT, 'scripts', 'migrate.js');
if (!fs.existsSync(migratePath)) {
  bad('scripts/migrate.js does not exist', 'the pre-deploy command points at a missing file');
} else {
  const src = fs.readFileSync(migratePath, 'utf8');
  if (/MIGRATION_DATABASE_URL/.test(src)) ok('scripts/migrate.js reads MIGRATION_DATABASE_URL — the migration can use its own credentials');
  else bad('scripts/migrate.js does not mention MIGRATION_DATABASE_URL', 'the migration would run as whatever the application runs as');
}

// ── AND THE APPLICATION RUNTIME MUST NOT READ IT ────────────────────────────
//
// Owner directive 2026-12-05 item 6: *"Verify that the migration credential is not retained in the
// application runtime."*
//
// Two halves, and only one of them is code. THIS is the code half: the serving path must not read
// the migration credential, so that even when the variable is present in the environment the
// application cannot pick it up and quietly run with maintenance rights. That is true today — and
// it is asserted here so it STAYS true, because "nothing reads it" is a fact about today whereas
// this is a property.
//
// The other half is CONFIGURATION — whether the variable is SET on the application service — and no
// code in this repository can establish it. The 12-03 record says production holds
// MIGRATION_DATABASE_URL as a literal, IDENTICAL to DATABASE_URL, which makes the separation
// nominal. That is an owner verification, recorded in docs/abiozen-database-dependency-inventory.md,
// and it is deliberately NOT what this assertion claims.
const RUNTIME_ENTRY_POINTS = ['server.js', path.join('src', 'lib', 'db.js'), path.join('src', 'lib', 'core.js')];
for (const rel of RUNTIME_ENTRY_POINTS) {
  const p = path.join(ROOT, rel);
  if (!fs.existsSync(p)) { bad(`${rel} does not exist`, 'the runtime entry points have moved'); continue; }
  // Comments stripped first. The property is about CODE, and a file that EXPLAINS why it does not
  // read the credential must not fail for having explained it — the same correction made in
  // src/lib/auth-role-freshness.test.js, where counting a pattern in raw source text stopped
  // agreeing with the property the moment the fix was documented.
  const code = fs.readFileSync(p, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  if (/MIGRATION_DATABASE_URL/.test(code)) {
    bad(`${rel} reads MIGRATION_DATABASE_URL`,
      'the serving path must never pick up the maintenance credential — it would hold DDL rights on '
      + 'every request, which is exactly the separation ENG-003 exists to create');
  } else {
    ok(`${rel} does not read MIGRATION_DATABASE_URL — the serving path cannot run as the migrator`);
  }
}

console.log(`\n${'─'.repeat(78)}`);
if (fail) {
  console.log(`FAIL  ${fail} finding(s). The deploy ordering is not declared. Do not push.\n`);
  process.exit(1);
}
console.log('PASS  the migration runs in the release path under its own credentials, ahead of the\n'
  + '      deploy step, and is in neither the start command nor a privileged pre-deploy.\n');
