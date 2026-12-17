'use strict';

// ── OUTREACH THAT DID NOT COME FROM A CLINICAL STUDY ────────────────────────
//
// Owner directive 2026-12-13: "I authorize the necessary backward-compatible schema correction to
// support commercial prospects and outreach that do not originate from clinical studies. Preserve
// existing clinical intelligence functionality, company ownership, contact provenance,
// deduplication and authorization controls. Do not create fictitious clinical studies merely to
// satisfy a foreign-key requirement."
//
// `research_outreach` was built for one path: a discovered clinical study resolves to an
// organization, the organization yields contacts, and a draft is written per (study, contact).
// `study_id TEXT NOT NULL` encoded that, and `UNIQUE (study_id, contact_id)` deduped it.
//
// Prospects found by reading an institution's own published pages have no study. The options were
// to invent one — which puts a fabricated clinical trial in the database to carry a real draft, and
// is forbidden — or to let study_id be absent. This is the second.
//
// ── THE PART THAT IS NOT OBVIOUS, AND IS THE WHOLE REASON THIS IS A MODULE ──
//
// DROPPING NOT NULL SILENTLY DESTROYS THE DEDUPLICATION IT LOOKS LIKE IT PRESERVES.
//
// In Postgres a UNIQUE index treats NULLs as DISTINCT by default. So the moment study_id can be
// NULL, `UNIQUE (study_id, contact_id)` stops constraining non-study drafts altogether: ten drafts
// to the same contact with study_id NULL all satisfy it, because (NULL, 'c1') never equals
// (NULL, 'c1') for uniqueness purposes. The constraint would still be listed, still be checked,
// and still enforce nothing on the new path — a guard that reads as protection and delivers none,
// which is the exact failure shape this codebase has hit repeatedly.
//
// The directive says deduplication must be preserved. So the column change is only half of this
// migration; the other half is a PARTIAL UNIQUE INDEX covering precisely the rows the original
// constraint stops covering:
//
//     UNIQUE (contact_id) WHERE study_id IS NULL
//
// One live draft per contact per company-less path, which is the same promise the original makes
// for the study path.
//
// ── WHY THE ORIGINAL CONSTRAINT IS NOT TOUCHED ──────────────────────────────
//
// Two live writers say `ON CONFLICT (study_id, contact_id)`:
//   src/api/routes.js            (the research-intelligence route)
//   src/lib/agents/demand-pipeline/index.js
//
// An ON CONFLICT target must match an existing unique index EXACTLY. Dropping or widening
// `UNIQUE (study_id, contact_id)` makes both of those fail 42P10 on every insert — db.js already
// carries that warning in its own comment. So the original survives untouched and keeps serving the
// study path; the new index serves only the NULL path. A writer for the new path targets
// `ON CONFLICT (contact_id) WHERE study_id IS NULL`.
//
// Backward compatibility is therefore asserted here rather than assumed: this migration FAILS if
// the original constraint is missing afterwards. A migration that quietly removed the thing it
// promised to preserve would be worse than one that refuses.
//
// Additive and reversible: DROP NOT NULL widens, the index is new. Rollback is re-adding NOT NULL
// (only possible once non-study rows are gone) and dropping the index.

const NO_STUDY_INDEX = 'uq_research_outreach_contact_no_study';

const DDL = [
  // Idempotent: DROP NOT NULL on an already-nullable column is a no-op.
  `ALTER TABLE research_outreach ALTER COLUMN study_id DROP NOT NULL`,

  // The half that keeps the directive's deduplication promise. See the note above.
  `CREATE UNIQUE INDEX IF NOT EXISTS ${NO_STUDY_INDEX}
     ON research_outreach (contact_id) WHERE study_id IS NULL`,
];

/**
 * @param {(sql: string, params?: Array) => Promise<{rows: Array}>} q
 * @returns {Promise<{ok: boolean, nullable: boolean, noStudyIndex: boolean, originalPreserved: boolean}>}
 */
async function migrate(q) {
  // research_outreach is created by db.migrateResearchIntelligence(), which runs earlier in
  // SCHEMA_STEPS. On a database that has not reached that step yet there is nothing to alter, and
  // saying so beats raising 42P01 from a required migration.
  const exists = await q(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'research_outreach'`,
  );
  if (!exists.rows.length) {
    return { ok: true, skipped: 'research_outreach does not exist yet', nullable: false, noStudyIndex: false, originalPreserved: false };
  }

  for (const sql of DDL) await q(sql);

  // ── VERIFY, DO NOT ASSUME ────────────────────────────────────────────────
  const col = await q(
    `SELECT is_nullable FROM information_schema.columns
      WHERE table_name = 'research_outreach' AND column_name = 'study_id'`,
  );
  const nullable = (col.rows[0] || {}).is_nullable === 'YES';

  // Both indexes, read from the catalogue rather than inferred from the DDL having run.
  const idx = await q(
    `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'research_outreach'`,
  );
  const defs = idx.rows.map((r) => `${r.indexname} ${r.indexdef}`);
  const noStudyIndex = defs.some((d) => d.includes(NO_STUDY_INDEX));

  // The original is a UNIQUE index over exactly (study_id, contact_id) with no WHERE clause. A
  // partial index over the same columns would NOT satisfy the two live ON CONFLICT targets, so the
  // check excludes anything carrying a WHERE.
  const originalPreserved = defs.some((d) => /UNIQUE INDEX/i.test(d)
    && /\(study_id,\s*contact_id\)/i.test(d)
    && !/WHERE/i.test(d));

  if (!nullable) throw new Error('research_outreach.study_id is still NOT NULL after the migration ran');
  if (!noStudyIndex) {
    throw new Error(`${NO_STUDY_INDEX} is absent — non-study drafts would not deduplicate, `
      + 'because a UNIQUE index treats NULLs as distinct');
  }
  if (!originalPreserved) {
    throw new Error('UNIQUE (study_id, contact_id) is gone — the two live ON CONFLICT writers '
      + '(routes.js and demand-pipeline/index.js) would fail 42P10 on every insert');
  }

  return { ok: true, nullable, noStudyIndex, originalPreserved };
}

module.exports = { migrate, DDL, NO_STUDY_INDEX };
