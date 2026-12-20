'use strict';

// Registering a real tenant.
//
// Until now the only company-creation path on any route was `createSyntheticCompany`, which forces
// a `synthetic-` slug and `is_synthetic = true`. So the single way to register a real company —
// EstateNex, authorized 2026-12-20 — was a reviewed INSERT against the database by hand. That is
// not a control, it is the absence of one: a hand-written INSERT carries no reason, no actor and
// no audit row, and the decision to admit a new tenant is exactly the kind that should leave a
// record naming whoever made it.
//
// This is the mirror image of `createSyntheticCompany`, and it inherits that function's two
// structural properties deliberately:
//
//   1. INSERT ONLY. No `ON CONFLICT ... DO UPDATE` anywhere, so the one thing it cannot do is
//      reach a row it did not create. Flipping an existing company reaches every objective,
//      assignment, task and outcome already underneath it.
//   2. It refuses to hand back a company of the wrong kind. `createSyntheticCompany` refuses to
//      return a real company; this refuses to return a synthetic fixture. Returning a fixture from
//      a function named `createRealCompany` is how a caller ends up pointing real commercial work
//      at a test tenant while believing it did the opposite.
//
// Neither function can convert one kind into the other. That conversion remains `setCompanySynthetic`,
// which is reachable from no route at all.

const SYNTHETIC_SLUG_PREFIX = 'synthetic-';

// A slug is the tenant's name in every scope predicate in the codebase, and ids differ between dev
// and production while slugs do not — `singleTenantOwnerId` in operational-facts.js resolves by
// slug for exactly that reason. So the format is narrow on purpose.
const SLUG_RE = /^[a-z0-9-]{2,60}$/;

// Reserved because each already names something the platform resolves by slug, and a second row
// answering to the same name would make those lookups ambiguous rather than wrong — which is the
// harder failure to notice.
const RESERVED_SLUGS = new Set(['abiozen', 'default', 'none', 'null', 'undefined', 'admin', 'system']);

async function createRealCompany({ slug, displayName = null, actor = null }, { query }) {
  if (!slug || typeof slug !== 'string') throw new Error('createRealCompany needs a slug');
  const clean = slug.trim().toLowerCase();

  if (clean.startsWith(SYNTHETIC_SLUG_PREFIX)) {
    throw new Error(`a real company's slug must not start with "${SYNTHETIC_SLUG_PREFIX}" — that `
      + 'prefix marks a test fixture, and a restricted worker is allowed to execute against those. '
      + 'Use POST /office/worker/synthetic-company to create a fixture');
  }
  if (!SLUG_RE.test(clean)) {
    throw new Error('slug must be lowercase letters, digits and hyphens, 2 to 60 characters');
  }
  if (RESERVED_SLUGS.has(clean)) {
    throw new Error(`"${clean}" is reserved and cannot be used as a company slug`);
  }

  const name = (displayName && String(displayName).trim()) || clean;
  if (name.length > 200) throw new Error('display_name must be at most 200 characters');

  const id = `co-${clean}`;

  // `is_synthetic` is written explicitly rather than left to the column default. The default is
  // the right value today, but a tenant's synthetic flag decides whether a restricted worker may
  // claim its work, and that is not a property to inherit silently from a schema decision made
  // elsewhere.
  const r = await query(
    `INSERT INTO companies (id, slug, display_name, status, is_synthetic)
     VALUES ($1, $2, $3, 'active', false)
     ON CONFLICT (id) DO NOTHING
     RETURNING id, slug, display_name, is_synthetic, status`,
    [id, clean, name]);

  if (r.rows.length) return { ...r.rows[0], created: true, actor: actor || null };

  // The id was taken. Report what is actually there rather than pretending to have created it.
  const existing = await query(
    `SELECT id, slug, display_name, is_synthetic, status FROM companies WHERE id = $1`, [id]);
  const row = existing.rows[0];
  if (!row) throw new Error(`company ${id} could neither be created nor read back`);
  if (row.is_synthetic === true) {
    throw new Error(`company ${id} already exists and IS synthetic — refusing to return it as a `
      + 'real tenant. Retire the fixture first (POST /office/worker/synthetic-company/retire) or '
      + 'choose a different slug');
  }
  return { ...row, created: false, actor: actor || null };
}

module.exports = {
  createRealCompany,
  SYNTHETIC_SLUG_PREFIX,
  RESERVED_SLUGS,
};
