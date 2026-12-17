#!/usr/bin/env node
'use strict';
// ── THE FAILED STARTUP THE PROTECTED LEDGER INTRODUCES, ACTUALLY PERFORMED ───
//
//   node scripts/check-release-boot-gate-db.js ; echo $?
//
// Exit: 0 every state behaved · 1 one did not · 3 no Postgres, so NOT EXECUTED
//
// Owner directive 2026-12-04 item 4: *"Demonstrate the exact failed-startup scenario introduced by
// the protected ledger and confirm the existing compatible application remains operational."*
//
// ── WHY THE REAL server.js AND NOT A UNIT TEST ──────────────────────────────
//
// src/lib/schema-ready.test.js already drives assertReadyOrExit with a fake query function and
// proves the predicate decides correctly. That is a different claim from "the process does not
// serve traffic", and item 4 asks for the second one. The gate is installed at server.js:19 as:
//
//     schemaReady.assertReadyOrExit(query).catch(…)
//
// which is NOT awaited. Everything after it — a thousand lines of requires, the express app, and
// `app.listen(PORT)` at line 1244 — runs while that promise is still pending. So whether the
// process ever accepts a connection is decided by a race between a database round-trip and the
// synchronous remainder of module loading, and no unit test of the predicate can see it.
//
// THE WINDOW IS THE POINT. If the server binds and answers /health 200 before the gate resolves,
// then a platform healthcheck landing inside that window marks the deployment healthy and may
// route traffic to a process that is about to exit — with restartPolicyType ON_FAILURE, a flap.
// A server answering 200 while every request fails is the 2026-09-30 outage's exact shape, and
// schema-ready.js's own closing message names it. So each refusal case polls /health hard and
// reports whether it was ever answered, rather than only whether the process eventually died.
//
// ── NO SIDE EFFECTS, BY CONSTRUCTION ────────────────────────────────────────
//
// server.js registers cron jobs and loads outreach, mailer and messaging modules. It is booted
// here with a MINIMAL environment: no RESEND_API_KEY, no TWILIO_*, no APOLLO_API_KEY, no
// ANTHROPIC_API_KEY, no GOOGLE_*, no ABIOZEN_DATABASE_URL, and no DATABASE_URL. Nothing can reach
// a real service because no credential exists in the process to reach one with. The database is a
// disposable cluster created and destroyed by this script.

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync, spawn } = require('child_process');

const { pgBin, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');

const PGPORT = 55995;
const APPPORT = 55996;
const ROOT = path.join(__dirname, '..');

// Two shas that differ, so "a row exists" and "a row exists for THIS commit" are distinguishable.
const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);

let temp = null;

function startTemp() {
  const dir = pgBin();
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/bootgate-');
  const asRoot = process.getuid && process.getuid() === 0;
  const run = (cmd) => execFileSync('sh', ['-c', asRoot ? `su postgres -c ${JSON.stringify(cmd)}` : cmd], { stdio: 'pipe' });
  try {
    if (asRoot) execFileSync('chown', ['-R', 'postgres', base]);
    run(`PATH=${dir}:$PATH initdb -D ${base}/data ${INITDB_FLAGS}`);
    run(`PATH=${dir}:$PATH pg_ctl -D ${base}/data -l ${base}/pg.log -o '-k ${base} -p ${PGPORT} -c listen_addresses=' start -w`);
  } catch (_) { return null; }
  temp = { base, dir, asRoot };
  return base;
}

function stopTemp() {
  if (!temp) return;
  try {
    execFileSync('sh', ['-c', temp.asRoot
      ? `su postgres -c "PATH=${temp.dir}:\\$PATH pg_ctl -D ${temp.base}/data -m immediate stop"`
      : `PATH=${temp.dir}:$PATH pg_ctl -D ${temp.base}/data -m immediate stop`], { stdio: 'pipe' });
  } catch (_) { /* already down */ }
  try { fs.rmSync(temp.base, { recursive: true, force: true }); } catch (_) { /* best effort */ }
}

let pass = 0;
let fail = 0;
const ok = (m) => { pass += 1; console.log(`  ok    ${m}`); };
const bad = (m, d) => { fail += 1; console.error(`  FAIL  ${m}${d ? `\n        ${d}` : ''}`); };
const note = (m) => console.log(`  --    ${m}`);

console.log('RELEASE BOOT GATE — THE FAILED STARTUP, PERFORMED');
console.log('');

const sock = startTemp();
if (!sock) {
  note('no Postgres available — initdb was not found or the cluster would not start');
  console.error('NOT EXECUTED  no server was booted, so nothing here is a pass');
  process.exit(EXIT_NOT_EXECUTED);
}

// GET /health once. Resolves {status} or {error} — never throws, so a poll loop cannot be derailed
// by the connection refusals that are the expected answer most of the time.
function probe(timeoutMs = 400) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: APPPORT, path: '/health', timeout: timeoutMs },
      (res) => { res.resume(); resolve({ status: res.statusCode }); });
    req.on('error', (e) => resolve({ error: e.code || e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ error: 'timeout' }); });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The socket form verify-migration-readiness.js uses. Not a credential: no host that resolves, no
// password, and the cluster it names is destroyed by stopTemp().
const dbUrl = `postgresql://postgres@localhost/postgres?host=${sock}&port=${PGPORT}&sslmode=disable`;

// Boot the real server.js and watch BOTH things at once: whether /health was ever answered, and
// whether the process exited. Polling stops when the process is gone, so the reported window is
// the true one rather than an artefact of a fixed sleep.
async function bootAndWatch({ waitMs = 12000, pollMs = 20, sha = SHA, railway = true } = {}) {
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME || '/tmp',
    NODE_ENV: 'test',
    // ── WHY THE URL IS SHAPED LIKE THIS ─────────────────────────────────────
    //
    // src/lib/db.js sslConfig() returns {rejectUnauthorized:false} whenever DATABASE_URL is set,
    // which forces an SSL attempt — and Postgres offers no SSL over a unix socket, so a plain
    // socket URL dies with "The server does not support SSL connections". PG* variables avoid
    // that by leaving DATABASE_URL unset, but then the ~30 usesOwnPool steps that spawn their own
    // processes read DATABASE_URL, find nothing, and the chain stops at step one. Measured: with
    // PG* alone, ten of schema-ready's REQUIRED_TABLES were still missing.
    //
    // sslmode=disable in the connection string is what resolves it, and that is not a guess —
    // scripts/verify-migration-readiness.js has been running the whole chain this way.
    DATABASE_URL: dbUrl,
    PORT: String(APPPORT),
    JWT_SECRET: 'boot-gate-harness',
    ADMIN_EMAIL: 'harness-fixture@bootgate.test',
    ADMIN_PASSWORD: require('crypto').randomBytes(24).toString('hex'),
  };
  // ── THE GATE ONLY APPLIES ON RAILWAY, AND THAT COST THREE FALSE PASSES ────
  //
  // checkRelease() returns {applicable: false} unless RAILWAY_ENVIRONMENT_NAME is set — correct
  // and deliberate: a laptop, a test harness or a scratch cluster has no release to clear. The
  // first version of this harness did not set it, so the ledger gate never ran, and the three
  // refusal cases "passed" on nothing but the SIGKILL below. The positive control is what
  // exposed that, which is the argument for putting it first.
  //
  // On Railway a missing commit identity is itself a refusal rather than a skip, which the
  // `railway: true, sha: ''` case exercises.
  if (railway) env.RAILWAY_ENVIRONMENT_NAME = 'bootgate-harness';
  if (sha) env.RELEASE_COMMIT_SHA = sha;

  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });

  // `exited` alone cannot answer "did the gate stop it": child.kill() below fires the same event,
  // and reading a harness-issued SIGKILL as a refusal is precisely how the first run reported
  // three gates working when none of them had run. So the two are recorded separately and the
  // assertions use `exitedOnItsOwn`.
  let exited = null;
  let killedByHarness = false;
  child.on('exit', (code, signal) => { exited = { code, signal }; });

  const t0 = Date.now();
  let servedStatus = null;
  let servedAtMs = null;
  while (Date.now() - t0 < waitMs) {
    const r = await probe();
    if (r.status && servedStatus === null) { servedStatus = r.status; servedAtMs = Date.now() - t0; }
    if (exited) break;
    await sleep(pollMs);
  }
  const exitedOnItsOwn = !!exited;

  // Still alive after the window: the operational case. Liveness is re-probed with a longer
  // timeout and several attempts, because module loading and cron registration can block the
  // event loop long enough for a single 400ms probe to time out against a perfectly live server —
  // which would turn "operational" into a false failure.
  let stillUp = false;
  if (!exited) {
    for (let i = 0; i < 5 && !stillUp; i += 1) {
      const last = await probe(2000);
      stillUp = last.status === 200;
      if (!stillUp) await sleep(250);
    }
    killedByHarness = true;
    child.kill('SIGKILL');
    await new Promise((r) => { child.on('exit', r); setTimeout(r, 2000); });
  }
  return { exited, exitedOnItsOwn, killedByHarness, out, servedStatus, servedAtMs, stillUp, elapsedMs: Date.now() - t0 };
}

(async () => {
  const { Pool } = require('pg');
  const pool = new Pool({ host: sock, port: PGPORT, user: 'postgres', database: 'postgres', ssl: false });
  const q = (sql, params) => pool.query(sql, params);

  try {
    // ── BUILD A READY SCHEMA ────────────────────────────────────────────────
    //
    // The schema half must be SATISFIED throughout, or every refusal below would be explained by
    // a missing table and would prove nothing about the ledger.
    process.env.DATABASE_URL = dbUrl;
    process.env.ADMIN_EMAIL = 'harness-fixture@bootgate.test';
    process.env.ADMIN_PASSWORD = require('crypto').randomBytes(24).toString('hex');
    // eslint-disable-next-line global-require
    const db = require('../src/lib/db');
    // eslint-disable-next-line global-require
    const { runAll } = require('../src/lib/migrate-all');
    const r = await runAll(q, { seeds: false, log: () => {} });
    r.ok ? ok(`the schema half is satisfied — ${r.steps.filter((s) => s.ok).length} step(s) applied`)
      : bad('the migration chain did not complete', (r.failed || []).map((f) => f.name).join(', '));
    if (!r.ok) throw new Error('no ready schema to test the ledger against');

    // eslint-disable-next-line global-require
    const { ensureReleaseLedger, recordRelease } = require('../src/lib/release-ledger');
    await ensureReleaseLedger(q);
    ok('the release ledger exists');

    // ── CASE A · THE POSITIVE CONTROL, FIRST ────────────────────────────────
    //
    // Before any refusal. If this environment cannot boot server.js at all — a missing module, a
    // required variable, anything — then every "it refused to serve" below is true for the wrong
    // reason, and finding that out last would mean trusting a page of vacuous passes.
    await recordRelease(q, { commitSha: SHA, kind: 'schema', schemaVerified: true, migrator: 'boot-gate-harness', stepsApplied: r.steps.length });
    const a = await bootAndWatch({ waitMs: 9000 });
    if (a.servedStatus === 200 && !a.exitedOnItsOwn && a.stillUp) {
      ok(`CASE A · cleared ledger: the application serves /health 200 after ${a.servedAtMs}ms and STAYS UP`);
    } else {
      bad(`CASE A · a cleared release did not stay operational — status ${a.servedStatus}, `
        + `exited ${a.exited ? a.exited.code : 'no'}`, a.out.slice(-1200));
    }
    /release check: commit .* cleared/.test(a.out)
      ? ok('CASE A · boot says which commit it cleared and who recorded it')
      : bad('CASE A · boot did not report the release clearance', a.out.slice(-600));

    // ── CASE B · NO ROW FOR THIS COMMIT ────────────────────────────────────
    //
    // The scenario item 4 names: application code deployed whose migration did not run.
    await q('DELETE FROM release_migrations WHERE commit_sha = $1', [SHA]);
    const b = await bootAndWatch();
    b.exitedOnItsOwn && b.exited.code !== 0
      ? ok(`CASE B · no ledger row: the process exits ${b.exited.code} after ${b.elapsedMs}ms`)
      : bad(`CASE B · an uncleared build did not exit (${JSON.stringify(b.exited)})`, b.out.slice(-1200));
    /release NOT cleared/.test(b.out)
      ? ok('CASE B · the reason given is "NOT cleared", and it names the migration to run')
      : bad('CASE B · boot did not say the release was uncleared', b.out.slice(-800));

    // ── THE WINDOW ─────────────────────────────────────────────────────────
    //
    // Measured, not reasoned about. If /health was answered at all before the exit, the gate is a
    // delayed shutdown rather than a refusal to start, and a healthcheck landing in that window
    // would mark a doomed deployment healthy.
    if (b.servedStatus === null) {
      ok('CASE B · /health was NEVER answered — the gate is a refusal to start, not a late exit');
    } else {
      bad(`CASE B · /health answered ${b.servedStatus} at ${b.servedAtMs}ms before the gate killed `
        + `the process at ${b.elapsedMs}ms`,
        'server.js:19 does not await assertReadyOrExit, so app.listen() runs while the ledger\n'
        + '        query is still in flight. A platform healthcheck landing inside that window marks\n'
        + '        the deployment healthy and may route traffic to a process about to exit — with\n'
        + '        restartPolicyType ON_FAILURE, a flap. Await the gate before listening.');
    }

    // ── CASE C · A ROW FOR A DIFFERENT COMMIT ──────────────────────────────
    //
    // The ledger is not empty, so a check that merely asked "has anything been migrated?" would
    // pass here. This is the wrong-artifact case, and it is why the record is keyed by commit.
    await recordRelease(q, { commitSha: OTHER_SHA, kind: 'schema', schemaVerified: true, migrator: 'boot-gate-harness' });
    const c = await bootAndWatch();
    c.exitedOnItsOwn && c.exited.code !== 0
      ? ok('CASE C · a row for a DIFFERENT commit does not clear this one')
      : bad(`CASE C · a foreign ledger row cleared the boot (${JSON.stringify(c.exited)})`, c.out.slice(-1200));

    // ── CASE D · THE ROW EXISTS BUT ASSERTS NOTHING ────────────────────────
    //
    // release-ledger.js deliberately has no status column — its own comment explains that a
    // 'failed' value invites a reader to forget `AND status = …`. The equivalent partial state is
    // a row whose schema_verified is not TRUE, which is what a half-finished migration leaves.
    await recordRelease(q, { commitSha: SHA, kind: 'schema', schemaVerified: true, migrator: 'boot-gate-harness' });
    await q('UPDATE release_migrations SET schema_verified = FALSE WHERE commit_sha = $1', [SHA]);
    const d = await bootAndWatch();
    d.exitedOnItsOwn && d.exited.code !== 0
      ? ok('CASE D · a row that does not assert a verified schema does not clear the boot')
      : bad(`CASE D · an unverified record cleared the boot (${JSON.stringify(d.exited)})`, d.out.slice(-1200));

    // ── CASE E · THE LEDGER CANNOT BE READ ─────────────────────────────────
    //
    // Fails closed like the others, but the ADVICE must differ: telling an operator to re-run a
    // migration when the ledger was merely unreachable sends them to fix something that was never
    // broken. Renaming the table reproduces an unreadable ledger without breaking the connection,
    // so the schema half stays satisfied and this case is isolated to the ledger.
    await q('ALTER TABLE release_migrations RENAME TO release_migrations_hidden');
    const e = await bootAndWatch();
    e.exitedOnItsOwn && e.exited.code !== 0
      ? ok('CASE E · an unreadable ledger refuses the boot')
      : bad(`CASE E · an unreadable ledger did not refuse (${JSON.stringify(e.exited)})`, e.out.slice(-1200));
    /release UNVERIFIABLE/.test(e.out)
      ? ok('CASE E · reported as UNVERIFIABLE, not as "not cleared"')
      : bad('CASE E · an unreadable ledger was reported as uncleared',
        'the operator would be told to re-run a migration that may have been fine');
    /Do NOT re-run the migration/.test(e.out)
      ? ok('CASE E · the advice is to check the connection, not to re-run the migration')
      : bad('CASE E · the unreadable case gave migration advice', e.out.slice(-800));
    await q('ALTER TABLE release_migrations_hidden RENAME TO release_migrations');

    // ── CASE E2 · ON RAILWAY WITH NO COMMIT IDENTITY ───────────────────────
    //
    // checkRelease()'s own comment calls this out as the difference between fail-closed and
    // "closed unless something is missing": a deployment that cannot say which build it is running
    // is exactly the case the gate exists to stop, so a missing RAILWAY_GIT_COMMIT_SHA is a
    // refusal rather than a skip. The ledger is correct and complete for this case — only the
    // identity is absent — so it isolates that one condition.
    await recordRelease(q, { commitSha: SHA, kind: 'schema', schemaVerified: true, migrator: 'boot-gate-harness' });
    const e2 = await bootAndWatch({ sha: '' });
    e2.exitedOnItsOwn && e2.exited.code !== 0
      ? ok('CASE E2 · on Railway with no commit identity: refused, not skipped')
      : bad(`CASE E2 · a build with no commit identity was allowed to serve (${JSON.stringify(e2.exited)})`,
        e2.out.slice(-1200));
    /no commit identity/.test(e2.out)
      ? ok('CASE E2 · the reason names the missing commit identity')
      : bad('CASE E2 · the refusal did not say the identity was missing', e2.out.slice(-800));

    // ── CASE E3 · AND OFF RAILWAY IT DOES NOT APPLY ────────────────────────
    //
    // The complement, and the reason the first run of this harness measured nothing: with no
    // RAILWAY_ENVIRONMENT_NAME there is no release to clear, so an EMPTY ledger must still boot.
    // Asserting this keeps the gate from being quietly widened into something that breaks every
    // laptop and every test harness.
    await q('DELETE FROM release_migrations');
    const e3 = await bootAndWatch({ waitMs: 9000, railway: false });
    (e3.servedStatus === 200 && !e3.exitedOnItsOwn && e3.stillUp)
      ? ok('CASE E3 · off Railway, an empty ledger does not refuse the boot')
      : bad(`CASE E3 · the gate fired outside a Railway deployment (status ${e3.servedStatus}, `
        + `exited ${e3.exitedOnItsOwn ? e3.exited.code : 'no'})`, e3.out.slice(-1200));

    // ── CASE F · AND IT RECOVERS ───────────────────────────────────────────
    //
    // A gate that can never be satisfied again is a different outage. After four refusals, a
    // correct record must bring the application back — which is also the rollback property item 4
    // asks about, in the only form this harness can establish: the same artifact, cleared.
    await q('DELETE FROM release_migrations');
    await recordRelease(q, { commitSha: SHA, kind: 'schema', schemaVerified: true, migrator: 'boot-gate-harness' });
    const f = await bootAndWatch({ waitMs: 9000 });
    (f.servedStatus === 200 && !f.exitedOnItsOwn && f.stillUp)
      ? ok('CASE F · recording the release brings the application back — the gate is recoverable')
      : bad(`CASE F · the application did not recover (status ${f.servedStatus}, exited `
        + `${f.exited ? f.exited.code : 'no'})`, f.out.slice(-1200));
    // ── CASES G AND H · THE SECOND ENTRY POINT ──────────────────────────────
    //
    // scripts/worker-api-server.js serves /api/worker/* as its own Railway service and does NOT go
    // through server.js, so none of CASE A–F reaches it. Until it called checkRelease it could have
    // served four endpoints that lease executable work on a commit no migration had cleared.
    //
    // Asserted HERE rather than in a new checker, because there must be one clearance rule and one
    // place that proves it applies. These run after CASE F, so the release is already recorded —
    // CASE H is the positive control and CASE G un-records it again.
    //
    // THE POINT OF CASE G IS THE CREDENTIAL IT DOES NOT HOLD. The worker API refuses to start when
    // MIGRATION_DATABASE_URL is set, so if clearance needed a migration credential the two rules
    // would contradict each other and the service could never both ask and run. It asks with the
    // application credential alone, and the env below sets no migration URL — deliberately, as the
    // thing under test.
    const WORKERPORT = APPPORT + 1;
    const workerEnv = (sha) => {
      const e = {
        PATH: process.env.PATH,
        HOME: process.env.HOME || '/tmp',
        NODE_ENV: 'test',
        DATABASE_URL: dbUrl,
        PORT: String(WORKERPORT),
        WORKER_API_SERVICE: 'yes',
        WORKER_API_ENABLED: 'true',
        WORKER_SECRET_SEAL_KEY: require('crypto').randomBytes(32).toString('hex'),
        RAILWAY_ENVIRONMENT_NAME: 'bootgate-harness',
      };
      if (sha) e.RELEASE_COMMIT_SHA = sha;
      return e;
    };
    const workerProbe = (timeoutMs = 400) => new Promise((resolve) => {
      const req = http.get({ host: '127.0.0.1', port: WORKERPORT, path: '/health', timeout: timeoutMs },
        (res) => { res.resume(); resolve({ status: res.statusCode }); });
      req.on('error', (e) => resolve({ error: e.code || e.message }));
      req.on('timeout', () => { req.destroy(); resolve({ error: 'timeout' }); });
    });
    const bootWorker = async (sha, waitMs = 12000) => {
      const child = spawn(process.execPath, [path.join(ROOT, 'scripts/worker-api-server.js')],
        { cwd: ROOT, env: workerEnv(sha), stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { out += d; });
      let exited = null;
      child.on('exit', (code, signal) => { exited = { code, signal }; });
      const t0 = Date.now();
      let servedStatus = null;
      while (Date.now() - t0 < waitMs) {
        const r = await workerProbe();
        if (r.status && servedStatus === null) servedStatus = r.status;
        if (exited) break;
        await sleep(20);
      }
      const exitedOnItsOwn = !!exited;
      let stillUp = false;
      if (!exited) {
        for (let i = 0; i < 5 && !stillUp; i += 1) {
          const last = await workerProbe(2000);
          stillUp = last.status === 200;
          if (!stillUp) await sleep(250);
        }
        child.kill('SIGKILL');
        await new Promise((r) => { child.on('exit', r); setTimeout(r, 2000); });
      }
      return { exited, exitedOnItsOwn, out, servedStatus, stillUp };
    };

    const gUp = await bootWorker(SHA);
    (gUp.servedStatus === 200 && !gUp.exitedOnItsOwn && gUp.stillUp)
      ? ok('CASE H · the worker API serves when the commit IS cleared — so CASE G is not vacuous')
      : bad(`CASE H · the worker API did not serve on a cleared commit (status ${gUp.servedStatus}, `
        + `exited ${gUp.exited ? gUp.exited.code : 'no'})`, gUp.out.slice(-1200));

    // Un-record it. The ledger row is the only thing that changes between H and G.
    await q('DELETE FROM release_migrations WHERE commit_sha = $1', [SHA]);
    const g = await bootWorker(SHA);
    (g.exitedOnItsOwn && g.exited.code === 2 && g.servedStatus === null)
      ? ok(`CASE G · the worker API refuses an uncleared commit and never serves (exit ${g.exited.code})`)
      : bad(`CASE G · the worker API served or did not refuse on an uncleared commit `
        + `(status ${g.servedStatus}, exited ${g.exited ? g.exited.code : 'no'})`, g.out.slice(-1200));
    /not cleared to run/.test(g.out)
      ? ok('CASE G · and it says which refusal it is, so the operator is not told to re-run a migration that was fine')
      : bad('CASE G · the refusal did not name the clearance verdict', g.out.slice(-600));

    // Restore, so this checker leaves the ledger as CASE F left it.
    await recordRelease(q, { commitSha: SHA, kind: 'schema', schemaVerified: true, migrator: 'boot-gate-harness' });
  } catch (err) {
    bad('the harness threw', (err && err.message) || String(err));
  } finally {
    try { await pool.end(); } catch (_) { /* nothing open */ }
    stopTemp();
  }

  console.log('');
  console.log(`  ${pass} assertion(s) passed · ${fail} failed`);
  console.log('');
  note('WHAT THIS DOES NOT ESTABLISH — the platform half.');
  note('  "The previous deployment keeps serving" is a Railway routing behaviour, not a property');
  note('  of this process. What is demonstrated here is the precondition for it: a build whose');
  note('  release is not recorded does not serve. Whether Railway then holds the previous');
  note('  deployment in place can only be observed by deploying, which is not authorized.');
  note('  scripts/check-deploy-ordering.js already records that Railway does not document the');
  note('  failure behaviour of preDeployCommand either, which is why the release sequence does');
  note('  not depend on it.');
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  bad('unhandled', (e && e.message) || String(e));
  stopTemp();
  process.exit(1);
});
