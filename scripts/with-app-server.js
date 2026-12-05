#!/usr/bin/env node
// ── RUN A CHECK AGAINST A REAL SERVER, ON A DATABASE IT PROVISIONS ITSELF ────
//
//   node scripts/with-app-server.js node scripts/federal-lifecycle-demo.js ; echo $?
//   node scripts/with-app-server.js node scripts/check-auth-boundary-db.js ; echo $?
//
// Exit: the WRAPPED COMMAND'S status, unchanged · 1 the server never came up · 3 not executed
//
// ── WHY THIS EXISTS, AND WHY NOT AS A SHELL WRAPPER ─────────────────────────
//
// Two checks drive the REAL HTTP routes and neither starts a server. That is why both sat in no
// automation: they passed whenever somebody booted a server by hand first, which is not a gate.
//
// The first version of this WAS a shell wrapper, and it had a defect that matters more than the
// duplication it avoided: it required an ambient DATABASE_URL. Exporting one across preflight is
// not free — src/lib/db.js builds its Pool at require time without `allowExitOnIdle`, so a live
// ambient DATABASE_URL stops `node --test` ever exiting, and preflight runs the suite with no
// --test-force-exit. Adding these gates that way would have hung step 1 of the gate they were meant
// to strengthen. (It did, once, which is how this was found.)
//
// Every other *-db.js check in this directory solves it the same way: start a THROWAWAY cluster,
// apply the schema, tear it down. This does that once, for any wrapped command, so the two HTTP
// checks need no ambient database and preflight's environment is unchanged.
//
// ── THE RULES IT OBEYS ──────────────────────────────────────────────────────
//
//   1  The wrapped command's exit status IS the verdict. Captured bare, returned unchanged. This
//      runner has no opinion of its own.
//   2  Teardown on every path — normal exit, failure, throw, SIGINT, SIGTERM. A leaked cluster or a
//      held port makes the NEXT run fail for a reason that has nothing to do with it.
//   3  No Postgres available is NOT EXECUTED (3), never a pass.
//   4  An existing DATABASE_URL is honoured (so a human can aim this at a scratch database), but a
//      PRODUCTION host is refused by name. These checks write rows.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const crypto = require('node:crypto');

const { pgBin, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');

const ROOT = path.resolve(__dirname, '..');
const PGPORT = Number(process.env.WITH_APP_SERVER_PGPORT || 55994);
const APP_PORT = Number(process.env.WITH_APP_SERVER_PORT || 3399);
// GENERATED, never a literal. The first version of this line fell back to a fixed string when
// JWT_SECRET was unset, and scripts/check-secrets.js refused the commit for it — correctly, and it
// refused a second time when the offending string survived in this very comment, which is the right
// behaviour: a checker that exempts comments exempts the easiest place to leave one. A hard-coded
// fallback secret
// in committed code is a shared secret: everyone who clones has it, and removing it later does not
// remove it from history. There was never a reason for a fixed string here, because this process
// hands the same value to the server and to the wrapped command. So it is random per run, and
// nothing outside this process needs to know it.
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(24).toString('base64url');

// ── --db-only: A DATABASE, WITHOUT A SERVER ─────────────────────────────────
//
// Three gates (check-release-gate.js, verify-release-delta-on-restore.js,
// check-sam-pause-guard.js) need a MIGRATED DATABASE and no listening server — the pause guard boots
// server.js itself, twice, to compare what each boot registers. Wiring them into preflight without
// one is how they went red on their first honest run: the pause guard's unpaused boot never reached
// the cron section, registered nothing, and the guard correctly refused to call 0 == 0 a pass.
const argv = process.argv.slice(2);
const dbOnly = argv[0] === '--db-only';
const cmd = dbOnly ? argv.slice(1) : argv;
if (!cmd.length) {
  console.error('NOT EXECUTED  usage: node scripts/with-app-server.js [--db-only] <command...>');
  process.exit(EXIT_NOT_EXECUTED);
}

// These checks write rows. A production host must never see them.
const PROD = [/railway\.internal/i, /rlwy\.net/i, /one\.playnexa\.ai/i, /playbookos-production/i];
if (process.env.DATABASE_URL) {
  for (const re of PROD) {
    if (re.test(process.env.DATABASE_URL)) {
      console.error(`REFUSED  DATABASE_URL matches ${re}. The wrapped checks create fixtures and `
        + 'will not run against production.');
      process.exit(EXIT_NOT_EXECUTED);
    }
  }
}

let cluster = null;
let server = null;
let torn = false;

function teardown() {
  if (torn) return;
  torn = true;
  if (server && server.exitCode === null && server.signalCode === null) {
    try { server.kill('SIGTERM'); } catch { /* already gone */ }
    // A SIGTERM that is ignored holds the port for the next run, so insist after a moment.
    const until = Date.now() + 4000;
    while (server.exitCode === null && server.signalCode === null && Date.now() < until) {
      try { execFileSync('sleep', ['0.2']); } catch { break; }
    }
    try { server.kill('SIGKILL'); } catch { /* already gone */ }
  }
  if (cluster) {
    const { base, dir, asRoot } = cluster;
    try {
      execFileSync('sh', ['-c', asRoot
        ? `su postgres -c "PATH=${dir}:\\$PATH pg_ctl -D ${base}/data -m immediate stop"`
        : `PATH=${dir}:$PATH pg_ctl -D ${base}/data -m immediate stop`], { stdio: 'pipe' });
    } catch { /* already down */ }
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}
process.on('exit', teardown);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { teardown(); process.exit(130); });

/** Start a throwaway cluster and return a socket DATABASE_URL, or null if Postgres is unavailable. */
function startCluster() {
  const dir = pgBin();
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/with-app-server-');
  const asRoot = process.getuid && process.getuid() === 0;
  const run = (c) => execFileSync('sh', ['-c', asRoot ? `su postgres -c ${JSON.stringify(c)}` : c], { stdio: 'pipe' });
  try {
    if (asRoot) execFileSync('chown', ['-R', 'postgres', base]);
    run(`PATH=${dir}:$PATH initdb -D ${base}/data ${INITDB_FLAGS}`);
    run(`PATH=${dir}:$PATH pg_ctl -D ${base}/data -l ${base}/pg.log `
      + `-o '-k ${base} -p ${PGPORT} -c listen_addresses=' start -w`);
  } catch {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* best effort */ }
    return null;
  }
  cluster = { base, dir, asRoot };
  // sslmode=disable: a unix-socket throwaway cluster has no TLS, and db.js would otherwise try.
  return `postgresql://postgres@localhost/postgres?host=${base}&port=${PGPORT}&sslmode=disable`;
}

async function healthy(url, ms = 1500) {
  try {
    const r = await fetch(`${url}/health`, { signal: AbortSignal.timeout(ms) });
    return r.ok;
  } catch { return false; }
}

(async function main() {
  let dbUrl = process.env.DATABASE_URL;
  let provisioned = false;

  if (!dbUrl) {
    dbUrl = startCluster();
    if (!dbUrl) {
      console.error('NOT EXECUTED  no Postgres available — initdb was not found or the throwaway '
        + 'cluster would not start, so no server was booted and nothing here is a pass.');
      process.exit(EXIT_NOT_EXECUTED);
    }
    provisioned = true;
    console.log(`  --    throwaway cluster on port ${PGPORT}, applying the migration chain`);

    // The schema, through the real migrator entrypoint — the same chain a release applies. Doing
    // this here rather than in each check means the checks test the application, not the migration.
    const env = { ...process.env, DATABASE_URL: dbUrl, PGSSLMODE: 'disable' };
    try {
      execFileSync(process.execPath, ['scripts/migrate.js'], {
        cwd: ROOT,
        stdio: 'pipe',
        env: {
          ...env,
          ADMIN_EMAIL: process.env.ADMIN_EMAIL || 'with-app-server@abiozen.test',
          // Generated per run and never printed. The seeding path requires one.
          ADMIN_PASSWORD: crypto.randomBytes(18).toString('base64'),
        },
      });
    } catch (e) {
      console.error('NOT EXECUTED  the migration chain would not apply to the throwaway cluster:');
      console.error(String(e.stdout || '').split('\n').slice(-12).map((l) => `      ${l}`).join('\n'));
      console.error(String(e.stderr || '').split('\n').slice(-12).map((l) => `      ${l}`).join('\n'));
      process.exit(EXIT_NOT_EXECUTED);
    }
  } else {
    console.log('  --    using the DATABASE_URL already in the environment');
  }

  // ── --db-only stops here: a migrated database, no server ─────────────────
  //
  // MIGRATION_DATABASE_URL is set to the same value deliberately. check-release-gate.js reads both,
  // and on a throwaway cluster there is one role; the gate's job here is the CLEARANCE logic, not
  // the credential split, which check-db-role-separation.js proves separately against real grants.
  if (dbOnly) {
    // RELEASE_GATE_CONFIRM is set ONLY when this process provisioned the cluster itself.
    //
    // check-release-gate.js refuses to run without it, because it writes ledger rows and RENAMES
    // verified_capabilities — it wants a human to confirm the target is disposable. When the runner
    // CREATED the target seconds ago, it is disposable by construction, and this process is the only
    // thing that knows that. But if a human supplied DATABASE_URL, the runner knows nothing about
    // what is in it, so the confirmation stays theirs to give. Setting it unconditionally would turn
    // a safety question into a default answer, on somebody else's database.
    const confirm = provisioned ? { RELEASE_GATE_CONFIRM: '1' } : {};
    if (!provisioned) {
      console.log('  --    DATABASE_URL was supplied, so RELEASE_GATE_CONFIRM is NOT set — a check '
        + 'that rewrites rows must be confirmed by whoever owns the database');
    }
    const rcDb = await new Promise((resolve) => {
      const child = spawn(cmd[0], cmd.slice(1), {
        cwd: ROOT,
        stdio: 'inherit',
        env: {
          ...process.env,
          DATABASE_URL: dbUrl,
          MIGRATION_DATABASE_URL: dbUrl,
          PGSSLMODE: 'disable',
          JWT_SECRET,
          ...confirm,
        },
      });
      child.on('error', (e) => { console.error(`FAIL  could not run ${cmd[0]}: ${e.message}`); resolve(1); });
      child.on('close', (code, signal) => resolve(signal ? 1 : (code ?? 1)));
    });
    teardown();
    process.exit(rcDb);
  }

  // ── the server ────────────────────────────────────────────────────────────
  const logPath = path.join(cluster ? cluster.base : '/var/tmp', 'app-server.log');
  const log = fs.openSync(logPath, 'a');
  server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    stdio: ['ignore', log, log],
    env: {
      ...process.env,
      DATABASE_URL: dbUrl,
      PGSSLMODE: 'disable',
      JWT_SECRET,
      ADMIN_EMAIL: process.env.ADMIN_EMAIL || 'with-app-server@abiozen.test',
      ADMIN_PASSWORD: crypto.randomBytes(18).toString('base64'),
      PORT: String(APP_PORT),
      // Deliberately NOT set: RAILWAY_ENVIRONMENT_NAME. The release-clearance gate applies only on
      // Railway, and this throwaway database has no clearance row for any commit — setting it would
      // make the server refuse to boot for a reason that has nothing to do with the check.
    },
  });

  const base = `http://127.0.0.1:${APP_PORT}`;
  let up = false;
  for (let i = 0; i < 60; i += 1) {
    if (server.exitCode !== null || server.signalCode !== null) break;
    if (await healthy(base)) { up = true; break; }
    await new Promise((r) => setTimeout(r, 500));
  }

  if (!up) {
    const why = server.exitCode !== null
      ? `the server exited with code ${server.exitCode} before it answered /health`
      : `the server never answered ${base}/health within 30s`;
    console.error(`FAIL  ${why}. Its output:`);
    try {
      const out = fs.readFileSync(logPath, 'utf8').split('\n').slice(-20);
      console.error(out.map((l) => `      ${l}`).join('\n'));
    } catch { /* no log */ }
    process.exit(1);
  }

  console.log(`  --    server up on ${base}${provisioned ? ' against the throwaway cluster' : ''}`);

  // ── the verdict: bare, unchanged ──────────────────────────────────────────
  const rc = await new Promise((resolve) => {
    const child = spawn(cmd[0], cmd.slice(1), {
      cwd: ROOT,
      stdio: 'inherit',
      env: {
        ...process.env, DATABASE_URL: dbUrl, PGSSLMODE: 'disable', JWT_SECRET, APP_PORT: String(APP_PORT),
      },
    });
    child.on('error', (e) => { console.error(`FAIL  could not run ${cmd[0]}: ${e.message}`); resolve(1); });
    child.on('close', (code, signal) => resolve(signal ? 1 : (code ?? 1)));
  });

  if (rc !== 0) {
    console.error('\n      (server log, in case the failure was the server rather than the check)');
    try {
      const out = fs.readFileSync(logPath, 'utf8').split('\n').slice(-12);
      console.error(out.map((l) => `      ${l}`).join('\n'));
    } catch { /* no log */ }
  }

  teardown();
  process.exit(rc);
}()).catch((e) => {
  console.error(`NOT EXECUTED  ${e.stack || e.message}`);
  teardown();
  process.exit(EXIT_NOT_EXECUTED);
});
