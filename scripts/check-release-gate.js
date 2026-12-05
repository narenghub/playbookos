#!/usr/bin/env node
// ── CAN AN UNCLEARED BUILD GET PAST THE GATE? ────────────────────────────────
//
//   DATABASE_URL=…  MIGRATION_DATABASE_URL=…  node scripts/check-release-gate.js
//
// Every assertion below asks the gate to let something through that it must not, and fails if it
// does. A suite that only proves the happy path would have passed on `railway up`'s exit code too,
// which is the control this architecture exists to replace: that command exits 0 for COMPLETED and
// also for DEPLOY_STATUS_UNKNOWN, so "it returned 0" cannot distinguish success from ignorance.
//
// It writes ONLY ledger rows for commit shas it invents, and deletes exactly those by id. It never
// deletes by timestamp, by pattern, or by "recent", and it never asserts the table is empty —
// a real release row may sit beside these and must survive.
//
// ── IT REFUSES TO RUN AGAINST PRODUCTION, RATHER THAN ASKING NOT TO ─────────
//
// This script is destructive in a way its fixture cleanup does not cover: section 4 RENAMES
// `verified_capabilities` to make schema verification fail, and restores the name in a `finally`.
// Against production that is an outage for the duration, and a process killed in between leaves the
// table renamed — the application would then refuse to boot, correctly, and for a reason nobody
// would connect to a test run.
//
// The first version of this file guarded that with a comment: *"Run it against a scratch restore,
// never against production."* CLAUDE.md names that shape exactly — **"it will be refused anyway" is
// a prediction, not a safeguard** — and the comment is weaker still, because it predicts the
// OPERATOR rather than the system. So the precondition is now enforced:
//
//   RELEASE_GATE_CONFIRM=1    explicit acknowledgement that this writes and renames (exit 3 without)
//   host denylist             a Railway production host is refused outright (exit 3)
//
// `RELEASE_GATE_CONFIRM` mirrors `DR_DRILL_CONFIRM` in abiozen/ops/dr/restore_drill.sh, so the
// repository has one idiom for "this is destructive, say so on purpose" rather than two.
//
// Emptiness is deliberately NOT the test. A legitimate target is a scratch RESTORE of production,
// which carries all 434 federal_opportunities rows — refusing on "this database has data" would
// reject the correct target and accept a freshly-migrated production. The connection target is the
// only thing that actually distinguishes them.

'use strict';

const { randomBytes } = require('crypto');
const { spawnSync } = require('child_process');
const path = require('path');

const { query } = require('../src/lib/db');
const schemaReady = require('../src/lib/schema-ready');
const {
  ensureReleaseLedger, recordRelease, releaseIsCleared, RELEASE_LOCK_KEY,
} = require('../src/lib/release-ledger');

const ROOT = path.join(__dirname, '..');
let fail = 0;
const ok = (c, m) => { console.log((c ? '  ok    ' : '  FAIL  ') + m); if (!c) fail += 1; };
const sha = () => randomBytes(20).toString('hex');

// ── PRECONDITION, ENFORCED ──────────────────────────────────────────────────
const EXIT_NOT_EXECUTED = 3;   // preflight's third verdict, as scripts/lib/pg-cluster.js defines it

function refuse(why, fix) {
  console.error('RELEASE GATE — NOT EXECUTED');
  console.error(`  ${why}`);
  console.error(`  ${fix}`);
  console.error('');
  console.error('  Exit 3 is "did not execute", NOT "passed". Nothing about the gate was proved,');
  console.error('  so a release must not read this as clearance.');
  process.exit(EXIT_NOT_EXECUTED);
}

const TARGET = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL || '';
if (!TARGET) {
  refuse('neither DATABASE_URL nor MIGRATION_DATABASE_URL is set, so there is no database to test.',
    'Point one at a disposable cluster or a scratch restore.');
}

// Hostname only. The credential is never parsed out, never logged, never compared.
let targetHost = '';
try { targetHost = new URL(TARGET).hostname; } catch (_) { targetHost = ''; }

const PRODUCTION_HOSTS = [/\.railway\.internal$/i, /\.proxy\.rlwy\.net$/i, /\.up\.railway\.app$/i];
if (PRODUCTION_HOSTS.some((re) => re.test(targetHost))) {
  refuse(`${targetHost} is a Railway host. Section 4 renames a table the application needs in `
    + 'order to boot, so running here risks an outage and, on a crash, a database left broken.',
    'Restore a dump into a local cluster and point this at that instead.');
}

if (process.env.RELEASE_GATE_CONFIRM !== '1') {
  refuse('RELEASE_GATE_CONFIRM is not 1. This writes ledger rows and RENAMES verified_capabilities '
    + `on ${targetHost || 'the target database'}.`,
    'Re-run with RELEASE_GATE_CONFIRM=1 once you are certain the target is disposable.');
}

// Boot's verdict, asked exactly as boot asks it: on Railway, for one commit.
async function bootWouldStart(commitSha, { onRailway = true } = {}) {
  const prevEnv = process.env.RAILWAY_ENVIRONMENT_NAME;
  const prevSha = process.env.RAILWAY_GIT_COMMIT_SHA;
  if (onRailway) process.env.RAILWAY_ENVIRONMENT_NAME = 'gate-check';
  else delete process.env.RAILWAY_ENVIRONMENT_NAME;
  if (commitSha === null) delete process.env.RAILWAY_GIT_COMMIT_SHA;
  else process.env.RAILWAY_GIT_COMMIT_SHA = commitSha;
  try {
    return await schemaReady.check(query);
  } finally {
    if (prevEnv === undefined) delete process.env.RAILWAY_ENVIRONMENT_NAME;
    else process.env.RAILWAY_ENVIRONMENT_NAME = prevEnv;
    if (prevSha === undefined) delete process.env.RAILWAY_GIT_COMMIT_SHA;
    else process.env.RAILWAY_GIT_COMMIT_SHA = prevSha;
  }
}

function releaseJob(commitSha, extra = []) {
  return spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'release-migrate.js'), '--apply', ...extra], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 300000,
    env: { ...process.env, RELEASE_COMMIT_SHA: commitSha },
  });
}

(async () => {
  const mine = [];
  let lockHeld = null;
  try {
    console.log('RELEASE GATE');
    await ensureReleaseLedger(query);

    // ── 1. A CLEARED BUILD STARTS ────────────────────────────────────────────
    const good = sha();
    const run = releaseJob(good, ['--compatibility-only']);
    mine.push(good);
    ok(run.status === 0, `successful release: the job exits 0 (${run.status})`);
    ok(/RELEASE_MIGRATION_OK /.test(run.stdout || ''),
      'successful release: the sentinel naming the commit is printed');
    ok((run.stdout || '').includes(`RELEASE_MIGRATION_OK ${good}`),
      'successful release: the sentinel names THIS commit, not another');
    const v1 = await bootWouldStart(good);
    ok(v1.ready === true, 'successful release: boot would start');

    // ── 2. MISSING LEDGER ROW ────────────────────────────────────────────────
    const never = sha();
    const v2 = await bootWouldStart(never);
    ok(v2.ready === false, 'missing ledger row: boot REFUSES');
    ok(/no successful migration is recorded/.test(v2.release.reason || ''),
      `missing ledger row: the reason names the absence (${v2.release.reason})`);

    // ── 3. WRONG COMMIT ──────────────────────────────────────────────────────
    //
    // The row exists — for a DIFFERENT build. This is the case a gate keyed on "a migration ran
    // recently" would wave through, and it is the common one: a redeploy of the wrong image.
    const other = sha();
    const v3 = await bootWouldStart(other);
    ok(v3.ready === false, 'wrong commit: a row for another commit does NOT clear this one');

    // ── 4. PARTIAL / FAILED MIGRATION ────────────────────────────────────────
    //
    // Schema verification fails, so nothing may be recorded. Simulated by asking for a
    // compatibility-only release against a database missing a required table — the same position
    // a half-applied migration leaves behind.
    const partial = sha();
    const RECOVER = 'ALTER TABLE verified_capabilities_gatecheck RENAME TO verified_capabilities';
    // The window between the rename and the restore is the one genuinely dangerous moment in this
    // file. A process killed inside it leaves the table renamed, and src/lib/schema-ready.js then
    // refuses to boot — correctly, and for a reason nobody would trace back to a test run. So the
    // recovery statement is printed BEFORE the risk is taken, while it can still be read.
    console.log(`  note  renaming verified_capabilities. If this run dies here, recover with:`);
    console.log(`          ${RECOVER}`);
    const onSignal = (sig) => {
      console.error(`\n  INTERRUPTED (${sig}) — verified_capabilities is probably still renamed.`);
      console.error(`  Run:  ${RECOVER}`);
      process.exit(EXIT_NOT_EXECUTED);
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    await query('ALTER TABLE verified_capabilities RENAME TO verified_capabilities_gatecheck');
    let partialRun;
    try {
      partialRun = releaseJob(partial, ['--compatibility-only']);
    } finally {
      await query(RECOVER);
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    }
    ok(partialRun.status !== 0, `partial migration: the job exits non-zero (${partialRun.status})`);
    ok(!/RELEASE_MIGRATION_OK/.test(partialRun.stdout || ''),
      'partial migration: no success sentinel is printed');
    const after = await releaseIsCleared(query, partial);
    ok(after.cleared === false, 'partial migration: NOTHING was recorded, so the build cannot boot');

    // ── 5. CONCURRENT RELEASES ───────────────────────────────────────────────
    //
    // The lock is taken on a separate connection and held across the attempt. A second release
    // must refuse rather than queue: a release waiting silently behind another is how two commits
    // end up half-applied.
    const { Pool } = require('pg');
    const url = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
    lockHeld = new Pool({
      connectionString: url,
      ssl: /localhost|127\.0\.0\.1|host=/.test(url) ? false : { rejectUnauthorized: false },
    });
    const held = await lockHeld.query('SELECT pg_try_advisory_lock($1) AS got', [RELEASE_LOCK_KEY]);
    if (held.rows[0].got !== true) {
      ok(false, 'concurrent releases: could not take the lock to set the test up');
    } else {
      const blocked = sha();
      const second = releaseJob(blocked, ['--compatibility-only']);
      ok(second.status !== 0, `concurrent releases: the second job refuses (${second.status})`);
      ok(/another release job holds the lock/i.test(second.stderr || ''),
        'concurrent releases: it says why, rather than failing obscurely');
      const c = await releaseIsCleared(query, blocked);
      ok(c.cleared === false, 'concurrent releases: the blocked commit is not cleared');
      await lockHeld.query('SELECT pg_advisory_unlock($1)', [RELEASE_LOCK_KEY]);
    }

    // ── 6. UNAUTHORIZED LEDGER MODIFICATION ──────────────────────────────────
    //
    // Read-only: asks Postgres what the shipped runtime role may do, without creating a role here.
    // scripts/check-db-role-separation.js proves the same thing end-to-end on a disposable
    // cluster; this reports whether THIS database has the protection in force.
    const role = (await query("SELECT 1 FROM pg_roles WHERE rolname = 'playbookos_app'")).rows.length;
    if (!role) {
      console.log('  note  playbookos_app does not exist here — grant protection is proved by '
        + 'check-db-role-separation.js, not by this database');
    } else {
      const g = (await query(
        `SELECT has_table_privilege('playbookos_app','public.release_migrations','SELECT') s,
                has_table_privilege('playbookos_app','public.release_migrations','INSERT') i,
                has_table_privilege('playbookos_app','public.release_migrations','UPDATE') u,
                has_table_privilege('playbookos_app','public.release_migrations','DELETE') d`)).rows[0];
      ok(g.s === true, 'unauthorized modification: the runtime CAN read the ledger');
      ok(!g.i && !g.u && !g.d,
        'unauthorized modification: the runtime cannot INSERT, UPDATE or DELETE the ledger');
    }

    // ── 7. UNKNOWN DEPLOYMENT STATUS ─────────────────────────────────────────
    //
    // The case that broke the original design: a deployment whose outcome is unknown. Boot must
    // not care what any deployment reported — only whether the row exists. Asserted by clearing a
    // commit, then REMOVING the row beneath it: if boot consulted anything other than the ledger,
    // it would still start.
    const vanished = sha();
    await recordRelease(query, {
      commitSha: vanished, kind: 'compatibility', schemaVerified: true, migrator: 'gate-check',
    });
    mine.push(vanished);
    const before = await bootWouldStart(vanished);
    ok(before.ready === true, 'unknown status: with a row, boot would start');
    await query('DELETE FROM release_migrations WHERE commit_sha = $1', [vanished]);
    const gone = await bootWouldStart(vanished);
    ok(gone.ready === false,
      'unknown status: with the row gone, boot REFUSES — the ledger is the only evidence consulted');

    // ── 8. NO IDENTITY AT ALL ────────────────────────────────────────────────
    const anon = await bootWouldStart(null);
    ok(anon.ready === false, 'no commit identity on Railway: boot REFUSES rather than skipping');
    const offRailway = await bootWouldStart(null, { onRailway: false });
    ok(offRailway.ready === true,
      'off Railway: the gate does not apply, so local and test boots are unaffected');

    // ── 9. THE LEDGER CANNOT BE MADE TO LIE ──────────────────────────────────
    let refused = false;
    try {
      await recordRelease(query, {
        commitSha: sha(), kind: 'compatibility', schemaVerified: false, migrator: 'gate-check',
      });
    } catch (e) { refused = /schema was not verified/.test(e.message); }
    ok(refused, 'recordRelease refuses to write a row claiming an unverified schema');

    // ── 10. "I COULD NOT ASK" IS NOT "NO" ────────────────────────────────────
    //
    // Both refuse, and both must — boot fails closed either way. But they send a reader to
    // DIFFERENT places: an absent row means run the migration, an unreachable ledger means fix
    // the connection. Before the `unreadable` flag they printed the same advice, and for the
    // unreachable case that advice was wrong: it told an operator to re-run a migration that may
    // have been perfectly fine. Found by pointing scripts/check-release-cleared.js at a dead host
    // and reading what it actually instructed.
    const throwingQ = async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:1'); };
    const unreadable = await releaseIsCleared(throwingQ, sha());
    ok(unreadable.cleared === false, 'unreadable ledger: still refuses (fails closed)');
    ok(unreadable.unreadable === true,
      'unreadable ledger: flagged as unverifiable, so the advice can differ from "run the migration"');
    const absent = await releaseIsCleared(query, sha());
    ok(absent.cleared === false, 'absent row: refuses');
    ok(!absent.unreadable,
      'absent row: NOT flagged unverifiable — this one really does mean run the migration');
  } catch (e) {
    ok(false, `exception: ${e.message}`);
  } finally {
    for (const s of mine) {
      try { await query('DELETE FROM release_migrations WHERE commit_sha = $1', [s]); }
      catch (e) { console.log(`  note  cleanup ${s}: ${e.message}`); }
    }
    const left = mine.length
      ? (await query('SELECT count(*)::int n FROM release_migrations WHERE commit_sha = ANY($1)',
        [mine])).rows[0].n
      : 0;
    ok(left === 0, `cleanup: my ${mine.length} fixture row(s) are gone (${left} left)`);
    if (lockHeld) { try { await lockHeld.end(); } catch (_) { /* closing */ } }
    console.log(fail ? `  ${fail} failure(s).` : '  An uncleared build cannot get past the gate.');
    process.exit(fail ? 1 : 0);
  }
})();
