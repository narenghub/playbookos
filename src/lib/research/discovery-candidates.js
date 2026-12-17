'use strict';

// ── THE REVIEW QUEUE DISCOVERY WRITES INTO ──────────────────────────────────
//
// Owner directive 2026-12-13: "Implement public-source autonomous prospect discovery and
// continuous pipeline replenishment within existing expenditure limits."
//
// ── WHY THIS IS NOT research_organizations ──────────────────────────────────
//
// The obvious implementation writes a discovered institution straight into the directory the
// sendable pipeline reads. That would make a regex match on a public page indistinguishable from
// the fourteen organisations a person read and qualified — and the whole reason the hand-built set
// is defensible is that each row's basis was checked against the page by someone who could be
// wrong and said so.
//
// A detector cannot read a PDF rate card, cannot tell a metabolomics core from a mass-spec core,
// and cannot see a statement made only in an image. So everything it finds is a CANDIDATE carrying
// the sentence that made it one, and a person decides. The queue is the honesty boundary: nothing
// crosses into the sendable directory without a human accepting it.
//
// ── WHAT EACH COLUMN IS FOR ─────────────────────────────────────────────────
//
//   url              the page the finding came from — the thing a reviewer re-checks
//   basis            requirement_stated_on_page | standards_use_stated_on_page (discovery.js
//                    BASIS_FOR). The same vocabulary the hand-built dataset uses, so the two
//                    cannot drift apart into two spellings of one idea.
//   evidence         THE SENTENCE, verbatim and bounded. A finding without the words that caused
//                    it is an assertion, and this file exists to stop assertions.
//   status           new | accepted | rejected. Defaults to new: a row is not a prospect.
//   first_seen_at /  a page that keeps stating the requirement is stronger evidence than one that
//   last_seen_at     stated it once, and a page that stops is a lead that should stop too.
//   times_seen
//
// ── TENANCY ─────────────────────────────────────────────────────────────────
//
// company_id NOT NULL with the unique index on (company_id, url): two companies may legitimately
// discover the same public page, and neither may see the other's review decision. The index is
// also the ON CONFLICT target that makes a re-run idempotent — a second pass over the same page
// updates last_seen_at and times_seen rather than filing a duplicate.

const TABLE = 'discovery_candidates';
const UQ = 'uq_discovery_candidates_company_url';

const DDL = [
  `CREATE TABLE IF NOT EXISTS ${TABLE} (
     id              TEXT PRIMARY KEY,
     company_id      TEXT NOT NULL REFERENCES companies(id),
     url             TEXT NOT NULL,
     host            TEXT,
     title           TEXT,
     basis           TEXT NOT NULL,
     evidence        TEXT NOT NULL,
     status          TEXT NOT NULL DEFAULT 'new',
     found_by        TEXT NOT NULL,
     sync_id         TEXT,
     first_seen_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     times_seen      INTEGER NOT NULL DEFAULT 1,
     reviewed_by     TEXT,
     reviewed_at     TIMESTAMPTZ,
     review_note     TEXT,
     CONSTRAINT discovery_candidates_basis_check CHECK (basis IN
       ('requirement_stated_on_page','standards_use_stated_on_page')),
     CONSTRAINT discovery_candidates_status_check CHECK (status IN
       ('new','accepted','rejected')),
     CONSTRAINT discovery_candidates_evidence_check CHECK (length(evidence) > 0),
     -- A reviewed row must say who reviewed it. Half a decision is not a decision.
     CONSTRAINT discovery_candidates_reviewed_check CHECK (
       (status = 'new' AND reviewed_by IS NULL AND reviewed_at IS NULL)
       OR (status <> 'new' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL))
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ${UQ} ON ${TABLE} (company_id, url)`,
  `CREATE INDEX IF NOT EXISTS idx_discovery_candidates_review
     ON ${TABLE} (company_id, status, last_seen_at DESC)`,
];

/**
 * Apply and then VERIFY. A migration that reports success without checking what the database now
 * holds is the shape of failure this repository keeps finding: non-study-outreach.js verifies its
 * own DDL for the same reason, after a NOT NULL that was never dropped read as applied.
 */
async function migrate(q) {
  for (const sql of DDL) await q(sql);

  const t = await q(`SELECT to_regclass($1) IS NOT NULL AS present`, [`public.${TABLE}`]);
  if (!t.rows[0] || t.rows[0].present !== true) {
    throw new Error(`${TABLE} was not created`);
  }

  const idx = await q(
    `SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = $1`, [UQ]);
  if (!idx.rows.length) {
    throw new Error(
      `${UQ} is missing, so a re-run of discovery would file a duplicate candidate for every page `
      + 'it reads again rather than updating times_seen');
  }

  // The CHECK constraints are the part a later migration is most likely to drop by accident, and
  // their absence is silent: rows simply start arriving with an invented basis or a reviewed row
  // with no reviewer.
  const want = ['discovery_candidates_basis_check', 'discovery_candidates_status_check',
    'discovery_candidates_reviewed_check', 'discovery_candidates_evidence_check'];
  const got = await q(
    `SELECT conname FROM pg_constraint
      WHERE conrelid = $1::regclass AND contype = 'c'`, [TABLE]);
  const have = new Set((got.rows || []).map((r) => r.conname));
  const missing = want.filter((c) => !have.has(c));
  if (missing.length) {
    throw new Error(`${TABLE} is missing check constraint(s): ${missing.join(', ')}`);
  }

  return { table: TABLE, uniqueIndex: UQ, checks: want.length };
}

module.exports = { migrate, TABLE, UQ, DDL };
