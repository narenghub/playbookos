#!/usr/bin/env node
// ── THE RELEASE MIGRATION JOB ────────────────────────────────────────────────
//
//   RELEASE_COMMIT_SHA=<sha> node scripts/release-migrate.js --apply
//   RELEASE_COMMIT_SHA=<sha> node scripts/release-migrate.js --apply --compatibility-only
//
// Runs as the MIGRATOR role, in an isolated job, and terminates. It is the only thing that may
// write the release ledger, and it writes it LAST — after every required migration has succeeded
// and the schema has been verified by the same reader boot uses.
//
// ── WHY THE COMMIT IS AN INPUT AND NOT A GUESS ───────────────────────────────
//
// The whole gate rests on the migration and the deployment being the SAME immutable commit. If
// this job derived the sha from its own checkout, a job accidentally run from a different tree
// would happily clear a build it never migrated. So it is passed in, and a release workflow passes
// the same value to both halves.
//
// ── --compatibility-only ─────────────────────────────────────────────────────
//
// Most releases change no schema. Running the whole chain for them is pointless work against
// production, and the owner asked for it not to happen. With this flag no migration runs; the
// EXISTING schema is verified against this build and, if it satisfies it, a 'compatibility' record
// is written. The evidence still means "the schema was checked for this commit", which is what
// boot needs — it simply did not need changing.
//
// If verification FAILS under this flag, nothing is recorded and the job exits non-zero: the
// release needs real migrations, and saying so is the point.
//
// ── CONCURRENCY ──────────────────────────────────────────────────────────────
//
// A Postgres advisory lock, taken for the duration. Two release jobs cannot interleave, and the
// second does not queue — it refuses, loudly, because a release waiting silently behind another is
// how two different commits end up half-applied.
//
// ── EXIT STATUS IS THE VERDICT ───────────────────────────────────────────────
//
// 0 only when the ledger row exists and was written by this run. Everything else is non-zero.
// The line RELEASE_MIGRATION_OK <sha> <kind> is printed on success and nowhere else, so a caller
// that cannot read the database can still assert on something keyed to the exact commit. Its
// ABSENCE is a refusal — never infer success from the absence of an error.

'use strict';

// ── THE OVERRIDE MUST HAPPEN ABOVE THE REQUIRES ──────────────────────────────
//
// src/lib/db builds its pool from process.env.DATABASE_URL AT REQUIRE TIME. scripts/migrate.js
// carries the full account of what a late override costs; the short version is that after the
// DATABASE_URL cutover the deployed value is the RESTRICTED role, so a pool built before this
// line would run every migration as a role with no DDL and fail with "permission denied" on a
// deploy where nothing about the migration had changed.
//
// check-migrate-connection-ordering.js is what keeps this honest.
if (process.env.MIGRATION_DATABASE_URL) {
  process.env.DATABASE_URL = process.env.MIGRATION_DATABASE_URL;
}

// eslint-disable-next-line import/order
const { query } = require('../src/lib/db');
const { runAll, SCHEMA_STEPS } = require('../src/lib/migrate-all');
const schemaReady = require('../src/lib/schema-ready');
const {
  ensureReleaseLedger, recordRelease, releaseIsCleared, RELEASE_LOCK_KEY,
} = require('../src/lib/release-ledger');

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const APPLY = has('--apply');
const COMPAT_ONLY = has('--compatibility-only');
const SHA = (process.env.RELEASE_COMMIT_SHA || '').trim();

const log = (s) => console.log(s);
const bar = () => '─'.repeat(78);

function usage(reason) {
  console.error(`release-migrate: ${reason}`);
  console.error('');
  console.error('  RELEASE_COMMIT_SHA=<full sha>  node scripts/release-migrate.js --apply');
  console.error('  RELEASE_COMMIT_SHA=<full sha>  node scripts/release-migrate.js --apply --compatibility-only');
  console.error('');
  console.error('  --apply                 required; this job writes to the database');
  console.error('  --compatibility-only    verify the existing schema satisfies this build and');
  console.error('                          record it, without running any migration');
  process.exit(2);
}

(async () => {
  if (!SHA) usage('RELEASE_COMMIT_SHA is required — the gate is only meaningful against an exact commit');
  // ── THE FULL SHA, NOT AN ABBREVIATION ──────────────────────────────────────
  //
  // This accepted {7,40} and the usage text said "<full sha>". A comment is not a control, and on
  // 2026-12-08 that gap cost a failed production deploy: the row was written with a 7-character
  // abbreviation, and the boot gate looks up RAILWAY_GIT_COMMIT_SHA, which Railway supplies in
  // full. `WHERE commit_sha = $1` then matched nothing, so the gate reported "no successful
  // migration is recorded" for a commit whose migration had in fact run to completion.
  //
  // The failure mode is the bad one: it looks like success. release-migrate prints "This commit is
  // now cleared to boot", exits 0, and the clearance it wrote is unreachable by the only consumer
  // that reads it. Nothing is wrong with the database, and the deploy fails anyway.
  //
  // So the length is now exact. An abbreviation is refused at the point it is supplied, where the
  // operator can still fix it, rather than discovered twenty minutes later in a boot log.
  if (!/^[0-9a-f]{40}$/.test(SHA)) {
    usage(`RELEASE_COMMIT_SHA must be the FULL 40-character sha, not an abbreviation: ${SHA} `
      + `(${SHA.length} chars). The boot gate matches RAILWAY_GIT_COMMIT_SHA exactly, so a short `
      + 'sha writes a ledger row that can never be found. Use: git rev-parse <ref>');
  }
  if (!APPLY) usage('refusing to run without --apply');

  log(`\n${bar()}\nRELEASE MIGRATION — ${SHA}\n${bar()}`);
  log(`  mode     : ${COMPAT_ONLY ? 'compatibility only (no migration will run)' : 'full migration'}`);
  log(`  steps    : ${COMPAT_ONLY ? 0 : SCHEMA_STEPS.length} schema step(s) available`);

  let locked = false;
  let code = 1;
  try {
    // The ledger table must exist before anything can be recorded in it, and on a database that
    // has never been migrated it will not. Creating it first is safe: an empty ledger clears
    // nothing, so this cannot itself authorise a release.
    await ensureReleaseLedger(query);

    // ── ONE RELEASE AT A TIME ────────────────────────────────────────────────
    const got = await query('SELECT pg_try_advisory_lock($1) AS got', [RELEASE_LOCK_KEY]);
    locked = got.rows[0] && got.rows[0].got === true;
    if (!locked) {
      console.error('\n  REFUSING — another release job holds the lock.');
      console.error('  Two releases must not interleave. Wait for the other to finish, then re-run.');
      process.exitCode = 1;
      return;
    }

    let stepsApplied = 0;
    if (!COMPAT_ONLY) {
      log(`\n  applying migrations…\n`);
      const result = await runAll(query, { seeds: false, log: () => {} });
      const failed = (result.failed || []).filter(Boolean);
      stepsApplied = (result.steps || []).filter((s) => s.ok && !s.skipped).length;
      for (const s of result.steps || []) {
        log(`    ${s.ok ? 'ok  ' : 'FAIL'}  ${s.name}${s.skipped ? '  (already applied)' : ''}`
          + `${s.error ? ` — ${s.error}` : ''}`);
      }
      if (failed.length) {
        console.error(`\n  MIGRATION FAILED — ${failed.length} required step(s) did not apply.`);
        for (const f of failed) console.error(`    ${f.name}: ${f.error}`);
        console.error('\n  NOTHING has been recorded. This commit is not cleared, so a deployment of');
        console.error('  it will refuse to boot — which is the intended outcome of a failed migration.');
        process.exitCode = 1;
        return;
      }
    }

    // ── VERIFY WITH THE READER BOOT USES ─────────────────────────────────────
    //
    // Deliberately the same module, not a second opinion written here. A verification that can
    // disagree with the thing it is clearing is not a verification.
    //
    // `release: false` because the release half of that check asks whether THIS commit is already
    // cleared, which is the question this job exists to answer. Passed explicitly rather than by
    // hiding an environment variable from it, so the reason survives in the code.
    log(`\n  verifying schema…`);
    const verdict = await schemaReady.check(query, { release: false });

    if (!verdict.ready) {
      console.error('\n  SCHEMA VERIFICATION FAILED — nothing recorded.');
      if (verdict.error) console.error(`    the check itself failed: ${verdict.error}`);
      for (const t of verdict.missingTables) console.error(`    missing table:  ${t}`);
      for (const c of verdict.missingColumns) console.error(`    missing column: ${c}`);
      for (const c of verdict.staleConstraints) console.error(`    stale constraint: ${c}`);
      if (COMPAT_ONLY) {
        console.error('\n  This release needs real migrations. Re-run WITHOUT --compatibility-only.');
      }
      process.exitCode = 1;
      return;
    }
    log('    ok    required tables, columns and check constraints all present');

    // ── RECORD, LAST ─────────────────────────────────────────────────────────
    const row = await recordRelease(query, {
      commitSha: SHA,
      kind: COMPAT_ONLY ? 'compatibility' : 'schema',
      schemaVerified: true,
      migrator: process.env.RELEASE_MIGRATOR || 'release-migrate',
      stepsApplied,
      detail: COMPAT_ONLY ? 'existing schema verified against this build' : `${stepsApplied} step(s) applied`,
    });

    // Read it back, as a different statement, through the same reader boot will use. Writing a row
    // and reporting success because the INSERT did not throw is the shape of mistake this whole
    // gate exists to remove.
    const confirm = await releaseIsCleared(query, SHA);
    if (!confirm.cleared) {
      console.error(`\n  RECORDED BUT NOT READABLE — ${confirm.reason}`);
      process.exitCode = 1;
      return;
    }

    // ── WHAT ELSE IS CLEARED, READ RATHER THAN ASSERTED ──────────────────────
    //
    // This line used to end "No other commit is." Nothing had queried that, and it was FALSE:
    // recordRelease is a single-row `INSERT ... ON CONFLICT (commit_sha) DO UPDATE` that deletes
    // nothing, so every previously cleared commit stays cleared and a rollback target stays
    // bootable.
    //
    // Found on 2026-12-08 during a production release, where the sentence read as a rollback
    // verdict — "the commit you would roll back to is no longer cleared" — and had to be checked
    // against the database to be disbelieved. That is the exact defect this tool exists to remove,
    // printed by the tool itself: a measurement standing in for the property.
    //
    // A FAILED READ IS NOT AN EMPTY LEDGER. If the question cannot be asked, this says so rather
    // than reporting zero, for the same reason releaseIsCleared distinguishes unreadable from
    // absent.
    let otherLine;
    try {
      const { rows: others } = await query(
        `SELECT commit_sha FROM release_migrations
          WHERE commit_sha <> $1 AND schema_verified
          ORDER BY migrated_at DESC`, [SHA]);
      otherLine = others.length === 0
        ? '  No other commit is cleared.'
        : `  ${others.length} other commit(s) remain cleared and bootable (rollback targets): `
          + `${others.slice(0, 3).map((r) => r.commit_sha.slice(0, 12)).join(', ')}`
          + `${others.length > 3 ? ', …' : ''}`;
    } catch (e) {
      otherLine = `  Could not read which other commits are cleared — ${e.message}`;
    }

    log(`\n${bar()}`);
    log(`  recorded: ${row.commit_sha}  kind=${row.kind}  at=${row.migrated_at.toISOString()}`);
    log(`  This commit is now cleared to boot.`);
    log(otherLine);
    log(bar());
    log(`RELEASE_MIGRATION_OK ${SHA} ${row.kind}`);
    code = 0;
    process.exitCode = 0;
  } catch (e) {
    console.error(`\n  RELEASE MIGRATION ERROR — ${e.message}`);
    console.error('  Nothing is recorded unless every step above succeeded.');
    process.exitCode = 1;
  } finally {
    if (locked) {
      try { await query('SELECT pg_advisory_unlock($1)', [RELEASE_LOCK_KEY]); } catch (_) { /* closing anyway */ }
    }
    if (code !== 0 && !process.exitCode) process.exitCode = 1;
    // src/lib/db exports no pool, and its open handles would hold this job open. An isolated job
    // that does not terminate is the thing the owner asked this architecture to avoid.
    process.exit(process.exitCode || 0);
  }
})();
