'use strict';

// ── THE SOURCE REGISTRY ─────────────────────────────────────────────────────
//
// Owner directive 2026-12-13 item 4: "The initial five source indexes and twelve-page daily limit
// are acceptable for commissioning, not the final commercial operating model. The discovery system
// must support an expandable source registry covering universities, pharmaceutical companies,
// biotechnology companies, CROs, research institutions and other relevant commercial sources."
//
// The five indexes were a frozen array in discovery-run.js, which meant widening the search meant a
// deploy. That is the wrong shape for the thing the owner says is not final: a commercial operating
// model that can only grow through an engineering release will grow at engineering's pace.
//
// So the seeds move into a table the founder can add to through an authenticated route, and the
// runner reads the ACTIVE rows. The five committed ones are seeded here so commissioning works the
// moment the migration lands — they are public URLs, not a governance decision, which is the line
// the objective row sits on the other side of.
//
// ── SEGMENTS ────────────────────────────────────────────────────────────────
//
// Named from the directive, and `other` is included deliberately rather than as a catch-all
// afterthought: the owner's list ends with "other relevant commercial sources", and a registry that
// refuses a source because its segment has no enum value would send the next addition back to a
// migration — the exact friction this table exists to remove.
const SEGMENTS = Object.freeze([
  'university',
  'pharmaceutical',
  'biotechnology',
  'cro',
  'research_institute',
  'other',
]);

const TABLE = 'discovery_sources';
const UQ = 'uq_discovery_sources_company_url';

const DDL = [
  `CREATE TABLE IF NOT EXISTS ${TABLE} (
     id            TEXT PRIMARY KEY,
     company_id    TEXT NOT NULL REFERENCES companies(id),
     url           TEXT NOT NULL,
     label         TEXT NOT NULL,
     segment       TEXT NOT NULL,
     active        BOOLEAN NOT NULL DEFAULT TRUE,
     added_by      TEXT NOT NULL,
     added_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     last_read_at  TIMESTAMPTZ,
     pages_found   INTEGER NOT NULL DEFAULT 0,
     notes         TEXT,
     CONSTRAINT discovery_sources_segment_check CHECK (segment IN
       ('university','pharmaceutical','biotechnology','cro','research_institute','other')),
     -- An index page must be an absolute http(s) URL: the runner resolves one-hop links against it,
     -- and a relative or malformed base silently yields zero candidates rather than an error.
     CONSTRAINT discovery_sources_url_check CHECK (url ~ '^https?://')
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ${UQ} ON ${TABLE} (company_id, url)`,
  `CREATE INDEX IF NOT EXISTS idx_discovery_sources_active
     ON ${TABLE} (company_id, active, last_read_at)`,
];

// The five commissioning indexes. Institutional core-facility INDEX pages, not the fourteen pages
// the hand-built set came from: re-reading those would rediscover what is already known, and an
// index is where pages NOT yet known are listed.
const SEED = Object.freeze([
  { url: 'https://www.med.unc.edu/corefacilities/find-a-core-facility/',
    label: 'UNC Chapel Hill — core facility directory', segment: 'university' },
  { url: 'https://medresearch.umich.edu/office-research/about-office-research/biomedical-research-core-facilities',
    label: 'University of Michigan — biomedical research cores', segment: 'university' },
  { url: 'https://www.mayo.edu/research/core-resources',
    label: 'Mayo Clinic — core resources', segment: 'research_institute' },
  { url: 'https://einsteinmed.edu/research/shared-facilities/cores/',
    label: 'Albert Einstein — shared facilities', segment: 'university' },
  { url: 'https://icahn.mssm.edu/research/resources/deans-cores',
    label: 'Icahn School of Medicine — Dean\'s cores', segment: 'university' },
]);

/**
 * Apply, seed, and VERIFY.
 *
 * The seed is an upsert that does NOT touch `active`, for the same reason the connector seed does
 * not: a migration runs on every deploy, often unattended, and a source the founder deactivated
 * must stay deactivated. A seed that switched sources back on would be a deploy quietly reversing
 * an operational decision.
 */
async function migrate(q) {
  for (const sql of DDL) await q(sql);

  const t = await q(`SELECT to_regclass($1) IS NOT NULL AS present`, [`public.${TABLE}`]);
  if (!t.rows[0] || t.rows[0].present !== true) throw new Error(`${TABLE} was not created`);

  const idx = await q(
    `SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = $1`, [UQ]);
  if (!idx.rows.length) {
    throw new Error(`${UQ} is missing, so the seed below would insert a duplicate row on every deploy`);
  }

  const check = await q(
    `SELECT conname FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'c'`, [TABLE]);
  const have = new Set((check.rows || []).map((r) => r.conname));
  for (const c of ['discovery_sources_segment_check', 'discovery_sources_url_check']) {
    if (!have.has(c)) throw new Error(`${TABLE} is missing check constraint ${c}`);
  }

  return { table: TABLE };
}

// ── SEEDING IS SEPARATE FROM CREATING, BECAUSE THE COMPANY DOES NOT EXIST YET ──
//
// The first version seeded inside migrate(), iterating `companies WHERE status = 'active'`. At that
// point there are NO companies: migrate-all.js states it outright — "The company row comes after the
// schema it needs" — and ensureCompany runs after every schema step. So the loop ran zero times,
// inserted nothing, and migrate() reported success, because it verified the table and the index and
// never checked that the seed had seeded anything.
//
// That is this engagement's recurring defect in my own code: a step that reads as working and does
// nothing. The global source_connectors seed gets away with living in a schema step precisely
// because it has no company_id; a per-tenant registry cannot.
//
// So runAll calls this AFTER the company row, beside it, and it returns a COUNT the caller reports.
async function seedForCompany(q, companyId) {
  if (!companyId) throw new Error('seedForCompany requires a companyId');
  let inserted = 0;
  for (const s of SEED) {
    const r = await q(
      `INSERT INTO ${TABLE} (id, company_id, url, label, segment, added_by, notes)
       VALUES ($1, $2, $3, $4, $5, 'migration:discovery-sources', $6)
       ON CONFLICT (company_id, url) DO UPDATE
          SET label = EXCLUDED.label, segment = EXCLUDED.segment
       RETURNING (xmax = 0) AS inserted`,
      [`ds-${companyId}-${Buffer.from(s.url).toString('base64url').slice(0, 24)}`,
        companyId, s.url, s.label, s.segment,
        'commissioning seed — public institutional index page']);
    if (r.rows[0] && r.rows[0].inserted) inserted += 1;
  }
  // `active` is deliberately absent from the DO UPDATE list, for the same reason the connector seed
  // omits `activated`: a migration runs on every deploy, often unattended, and a source the founder
  // switched off must stay off. A seed that reactivated sources would be a deploy quietly reversing
  // an operational decision.
  const total = await q(
    `SELECT COUNT(*)::int AS n FROM ${TABLE} WHERE company_id = $1`, [companyId]);
  return { inserted, total: total.rows[0].n };
}

/** The active index pages for this company, oldest-read first so a sweep rotates rather than
 *  re-reading the same page every firing. */
async function activeSources(companyId, q, { limit = 25 } = {}) {
  const n = Number.isInteger(limit) && limit > 0 && limit <= 200 ? limit : 25;
  const r = await q(
    `SELECT id, url, label, segment, last_read_at
       FROM ${TABLE}
      WHERE company_id = $1 AND active = TRUE
      ORDER BY last_read_at NULLS FIRST, added_at
      LIMIT ${n}`, [companyId]);
  return r.rows;
}

/** Record that a source was read, and how much it yielded. Best-effort by design: a failure to
 *  update the rotation marker must not fail a pass that already read and filed correctly. */
async function markRead(companyId, id, pagesFound, q) {
  try {
    await q(
      `UPDATE ${TABLE} SET last_read_at = NOW(), pages_found = pages_found + $3
        WHERE company_id = $1 AND id = $2`, [companyId, id, Number(pagesFound) || 0]);
  } catch (_) { /* rotation is an optimisation, not a control */ }
}

module.exports = { migrate, seedForCompany, activeSources, markRead, SEGMENTS, SEED, TABLE, UQ, DDL };
