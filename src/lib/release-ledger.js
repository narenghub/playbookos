// ── THE RELEASE LEDGER — EVIDENCE THAT THIS EXACT BUILD MAY RUN ──────────────
//
// `railway up` cannot gate a release. Read from the CLI source rather than its documentation:
// CRASHED and FAILED exit 1, but a job that finishes leaves the deployment in COMPLETED, which the
// command never matches, and a log stream that ends without a terminal status warns
// DEPLOY_STATUS_UNKNOWN and returns Ok(()). So exit 0 means "it worked" OR "I do not know", and
// those are indistinguishable to the caller. A gate that cannot tell them apart fails OPEN.
//
// `schema_migrations` does not answer this either. It records which migration MODULES have been
// applied, keyed by version, and its writer is deliberately never fatal — right for describing a
// migration, wrong for authorising a release.
//
// So this table answers one question and only one:
//
//     HAS A MIGRATION JOB SUCCEEDED FOR THIS EXACT COMMIT?
//
// ── ONLY SUCCESS IS EVER STORED ──────────────────────────────────────────────
//
// There is no 'failed' row, by design. A failed migration writes NOTHING, so "the migration
// failed", "the migration never ran" and "someone deleted the evidence" are the same observation
// to the reader: no row. One rule covers all three — absent means refuse — and there is no second
// state for a reader to get wrong. A status column with a 'failed' value would invite exactly that
// mistake, since a reader checking `WHERE commit_sha = $1` and forgetting `AND status = …` would
// treat a failure as permission.
//
// ── TWO KINDS, BECAUSE NOT EVERY RELEASE CHANGES THE SCHEMA ──────────────────
//
// 'schema'        — migrations ran and the schema was verified afterwards.
// 'compatibility' — no migration was needed; the existing schema was verified to satisfy this
//                   build. An application-only release records this rather than running the whole
//                   chain for nothing.
//
// Both are evidence that the schema was CHECKED against this commit, which is what boot needs.
// Neither can be written without that check having passed.

'use strict';

// Kept as separate statements rather than one block so a partial application is visible in the
// error, and so the grant repair can run on a database where the table already exists.
const RELEASE_LEDGER_DDL = [
  `CREATE TABLE IF NOT EXISTS release_migrations (
     commit_sha       TEXT PRIMARY KEY,
     kind             TEXT        NOT NULL CHECK (kind IN ('schema', 'compatibility')),
     schema_verified  BOOLEAN     NOT NULL,
     migrated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     migrator         TEXT        NOT NULL,
     steps_applied    INTEGER,
     detail           TEXT
   )`,

  // ── THE RUNTIME MAY READ THIS AND NOTHING ELSE ─────────────────────────────
  //
  // prod-roles.sql grants SELECT/INSERT/UPDATE/DELETE on ALL TABLES and sets ALTER DEFAULT
  // PRIVILEGES to do the same for tables created later. This table is created by the migrator,
  // so without this it would inherit INSERT the moment it exists — and an application that can
  // INSERT here can write itself permission to run.
  //
  // Run on every migration, not once: the broad grant is re-applied by prod-roles.sql, and a
  // revoke that happened once in the past is not a revoke that is in force now.
  //
  // Guarded on the role existing so this same DDL applies on a scratch database that has no
  // playbookos_app — a step that fails there would stop the whole chain for a grant that has
  // nothing to apply to.
  `DO $$
   BEGIN
     IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'playbookos_app') THEN
       EXECUTE 'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON release_migrations FROM playbookos_app';
       EXECUTE 'GRANT SELECT ON release_migrations TO playbookos_app';
     END IF;
   END
   $$`,
];

// One fixed key, so two release jobs cannot interleave. Chosen arbitrarily and never changed: the
// value does not matter, only that every release asks for the SAME one.
const RELEASE_LOCK_KEY = 8_123_451;

async function ensureReleaseLedger(q) {
  for (const stmt of RELEASE_LEDGER_DDL) await q(stmt);
}

/**
 * Record that this commit migrated successfully. NOT best-effort: if this write fails, the release
 * has no evidence and must not proceed, so the error is thrown rather than reported.
 */
async function recordRelease(q, { commitSha, kind, schemaVerified, migrator, stepsApplied, detail }) {
  if (!commitSha) throw new Error('recordRelease: commitSha is required');
  if (kind !== 'schema' && kind !== 'compatibility') {
    throw new Error(`recordRelease: kind must be 'schema' or 'compatibility', got ${JSON.stringify(kind)}`);
  }
  // A row asserting the schema was verified, written when it was not, is the one lie this table
  // could tell. Refused here rather than trusted from the caller.
  if (schemaVerified !== true) {
    throw new Error('recordRelease: refusing to record a release whose schema was not verified');
  }
  const { rows } = await q(
    `INSERT INTO release_migrations
       (commit_sha, kind, schema_verified, migrator, steps_applied, detail)
     VALUES ($1, $2, TRUE, $3, $4, $5)
     ON CONFLICT (commit_sha) DO UPDATE
       SET kind = EXCLUDED.kind, schema_verified = TRUE, migrated_at = NOW(),
           migrator = EXCLUDED.migrator, steps_applied = EXCLUDED.steps_applied,
           detail = EXCLUDED.detail
     RETURNING commit_sha, kind, migrated_at`,
    [commitSha, kind, migrator || 'release-migrate', stepsApplied ?? null, detail || null]);
  return rows[0];
}

/**
 * Is this commit cleared to run? Returns a verdict object; never throws for an absent table or
 * absent row, because "I could not tell" and "no" must reach the caller as the same refusal.
 */
async function releaseIsCleared(q, commitSha) {
  if (!commitSha) return { cleared: false, reason: 'no release commit identity was supplied' };
  let rows;
  try {
    ({ rows } = await q(
      `SELECT commit_sha, kind, schema_verified, migrated_at, migrator, steps_applied
         FROM release_migrations WHERE commit_sha = $1`, [commitSha]));
  } catch (e) {
    // UNREADABLE IS NOT ABSENT, and the two must not reach a reader looking alike. Both are
    // `cleared: false` — boot fails closed either way, which is the point of the comment above —
    // but "no row exists" means run the migration, while "the question could not be asked" means
    // fix the connection. Before this flag both printed the same advice and it was wrong for half
    // of them: a merely unreachable database told the operator to re-run a migration that may have
    // been perfectly fine. That is the same defect class as a checker whose verdict does not mean
    // what it says — found 2026-12-04 by running scripts/check-release-cleared.js against a dead
    // host and reading what it actually told the operator to do.
    return {
      cleared: false,
      unreadable: true,
      reason: `the release ledger could not be read: ${e.message}`,
    };
  }
  if (!rows.length) {
    return { cleared: false, reason: `no successful migration is recorded for commit ${commitSha}` };
  }
  const row = rows[0];
  if (row.schema_verified !== true) {
    return { cleared: false, reason: `the record for ${commitSha} does not assert a verified schema` };
  }
  return { cleared: true, row };
}

module.exports = {
  RELEASE_LEDGER_DDL, RELEASE_LOCK_KEY,
  ensureReleaseLedger, recordRelease, releaseIsCleared,
};
