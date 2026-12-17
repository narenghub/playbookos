#!/usr/bin/env node
'use strict';
// ── IS THIS EXACT COMMIT CLEARED TO DEPLOY? ─────────────────────────────────
//
//   node scripts/check-release-cleared.js <commit-sha>
//   echo $?
//
// Exit: 0 the ledger holds a successful migration record for this commit · 1 it does not · 2 not executed
//
// ── WHY THIS IS A SEPARATE PROGRAM ──────────────────────────────────────────
//
// scripts/release-migrate.js already reads its own row back before exiting 0, and prints
// RELEASE_MIGRATION_OK <sha>. That is a self-report. A release that deploys because the migration
// job said it was fine is trusting the same process that did the work to also be the judge of it,
// which is the shape of every failure this repository has paid for:
//
//   2026-09-30  `node spa-check.js | tail -1` showed OK while block 1 said the app would not parse
//   2026-09-30  a push rode an `&&` chain behind a suite with nine failures
//   2026-12-03  `railway up` exits 0 for COMPLETED *and* for DEPLOY_STATUS_UNKNOWN
//   2026-12-04  a background watcher's real verdict (exit 1) was masked by `script; echo $?`
//
// So this runs AFTER that process has exited, opens its OWN connection, and asks the DATABASE.
// It never reads release-migrate.js's stdout, and there is no code path by which a sentinel line
// or an exit code from that job can satisfy it.
//
// ── IT READS AS THE APPLICATION, DELIBERATELY ───────────────────────────────
//
// No MIGRATION_DATABASE_URL override. The question a release needs answered is not "can the
// migrator see a row it just wrote" but "will the thing about to boot find itself cleared", and the
// application connects as the restricted role. Reading it from there asserts both halves at once:
// the row is present, and the runtime's SELECT grant on release_migrations survived whatever the
// migration did. If that grant is ever revoked by accident, this fails HERE — before a deploy —
// rather than at boot, in production, with the previous container already gone.
//
// ── IT USES THE SAME READER BOOT USES ───────────────────────────────────────
//
// releaseIsCleared, not a second query written here. A verification that can disagree with the
// thing it clears is not a verification. The independence that matters is the PROCESS and the
// CONNECTION, not having a rival implementation to drift from.

const { query } = require('../src/lib/db');
const { releaseIsCleared } = require('../src/lib/release-ledger');

const SHA = (process.argv[2] || '').trim();

if (!SHA) {
  console.error('check-release-cleared: a commit sha is required');
  console.error('');
  console.error('  node scripts/check-release-cleared.js <commit-sha>');
  console.error('');
  console.error('  Exit 0 only when the ledger records a successful migration for THAT commit.');
  process.exit(2);
}
if (!/^[0-9a-f]{7,40}$/i.test(SHA)) {
  console.error(`check-release-cleared: '${SHA}' is not a commit sha (need 7-40 hex characters)`);
  process.exit(2);
}

(async () => {
  let code = 1;
  try {
    const verdict = await releaseIsCleared(query, SHA.toLowerCase());
    if (verdict.cleared) {
      const row = verdict.row || {};
      console.log(`  ok    ${SHA} is cleared`);
      console.log(`          kind=${row.kind} schema_verified=${row.schema_verified} `
        + `migrator=${row.migrator}`);
      console.log(`          recorded ${row.migrated_at ? row.migrated_at.toISOString() : '(no timestamp)'}`);
      code = 0;
    } else if (verdict.unreadable) {
      // UNVERIFIABLE, not negative. Telling the operator to re-run a migration here would send
      // them to fix the wrong thing — the migration may have been perfectly fine.
      console.error(`  FAIL  ${SHA} could not be verified — ${verdict.reason}`);
      console.error('');
      console.error('  This is UNVERIFIABLE, not a refusal. The ledger was not reached, so nothing');
      console.error('  is known about this commit either way. Do NOT re-run the migration on the');
      console.error('  strength of this message. Fix the connection and ask again.');
    } else {
      console.error(`  FAIL  ${SHA} is NOT cleared — ${verdict.reason}`);
      console.error('');
      console.error('  Deploying this commit would start an application whose migration has no');
      console.error('  recorded success. src/lib/schema-ready.js refuses to boot in that state, so the');
      console.error('  deploy would fail closed — but it should not be attempted at all.');
      console.error('');
      console.error('  Run the migration job for this exact commit, as the migrator:');
      console.error(`      RELEASE_COMMIT_SHA=${SHA} node scripts/release-migrate.js --apply`);
    }
  } catch (e) {
    // An error here is NOT "not cleared" — it is "the question could not be asked", and the two
    // must not look alike. A connection failure that reported a clean "not cleared" would send a
    // reader to re-run a migration that may have been fine.
    console.error(`  FAIL  could not read the release ledger: ${e.message}`);
    console.error('          This is unverifiable, not negative. Fix the connection and ask again.');
    code = 1;
  } finally {
    // src/lib/db exports no pool and its handles would hold this open.
    process.exit(code);
  }
})();
