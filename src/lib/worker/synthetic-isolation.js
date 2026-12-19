// ── MIGRATION 62: SYNTHETIC ISOLATION ───────────────────────────────────────
//
// Authorized by the owner on 2026-11-27, development-only, after their Priority 2 correction:
// *"Verify that the development API enforces synthetic objective and data isolation. Cloud
// eligibility and pure handlers alone do not establish synthetic-only authorization."*
//
// **They were right and my claim was wrong.** Measured before writing this: `companies` carried
// `id, slug, display_name, status, created_at` and `objectives` likewise — **no synthetic, pilot,
// fixture or development marker existed anywhere in either schema.** What bounded a cloud worker
// was the capability grant, handler purity and company-scoped server-side retrieval. None of those
// says anything about WHICH company, so "synthetic-only" was a property of what somebody had put in
// the development database rather than an authorization the API enforced.
//
// Two columns, and the asymmetry between their defaults is deliberate:
//
//   companies.is_synthetic           NOT NULL DEFAULT false
//   worker_identities.synthetic_only NOT NULL DEFAULT true
//
// **A company is real unless somebody says otherwise; a worker is restricted unless somebody says
// otherwise.** Both defaults fail closed, in opposite directions, because the dangerous answer is
// different on each side: a company silently defaulting to synthetic would let a restricted worker
// claim real work the day somebody adds a company, and a worker silently defaulting to unrestricted
// would make the whole column vacuous for every identity enrolled before it existed — which is the
// exact reasoning `leases.js` already records for the capability filter.
//
// **DEFAULT true APPLIES TO EXISTING ROWS TOO, and that is a decision rather than an oversight.**
// `ADD COLUMN ... NOT NULL DEFAULT true` restricts every identity already enrolled, including the
// iMac hardware worker. The alternative — adding it nullable and reading NULL as "predates the
// restriction, therefore unrestricted" — preserves today's behaviour and leaves a tri-state whose
// third value means *exempt*, which is the kind of quiet permission this repository keeps finding.
// So every identity is restricted, and widening one is a reviewed act with a row to point at.
//
// **What that costs, stated rather than discovered later:** the M7.6 hardware pilot enqueues through
// `m76/pipeline.js`, which passes **no companyId at all**, so its tasks carry `company_id = NULL`.
// A restricted worker will not claim them. That does not invalidate the M7.5/M7.6 hardware evidence
// already recorded — it means a FUTURE hardware run needs either a company on those tasks or an
// explicitly widened identity. B2.1 already needs fresh crash-test arming before it can run again,
// so this joins a step that exists rather than inventing one.
//
// The NULL case needs no special clause and gets none: `NULL IN (SELECT ...)` is NULL, never true,
// so a task with no company is excluded by the same predicate that excludes a real company's work.
// **A task with no company cannot be isolated at all** — nobody can say whose data it concerns — so
// refusing it is the honest answer and not a gap in the filter.

'use strict';

const IDENTITY_SCHEMA = require('./identity-schema');

/**
 * Idempotent, and called from BOTH migrators for the reason `installActiveCompanyGuard` is:
 * `companies` lives in the office schema and `worker_identities` in this one, and different checks
 * run those two migrations in different orders. Whichever runs last completes the pair.
 */
async function installSyntheticIsolation(query) {
  // `companies` may not exist yet when this is reached from the worker migrator. That is not a
  // failure: the office migrator calls this again. Asked rather than assumed, because a swallowed
  // error here would leave the column missing and the gate reading nothing.
  const companies = await query(
    `SELECT to_regclass('public.companies') IS NOT NULL AS present`);
  if (companies.rows[0].present) {
    await query(
      `ALTER TABLE companies
         ADD COLUMN IF NOT EXISTS is_synthetic BOOLEAN NOT NULL DEFAULT false`);
  }

  const identities = await query(
    `SELECT to_regclass($1) IS NOT NULL AS present`,
    [`public.${IDENTITY_SCHEMA.TABLES.identities}`]);
  if (identities.rows[0].present) {
    await query(
      `ALTER TABLE ${IDENTITY_SCHEMA.TABLES.identities}
         ADD COLUMN IF NOT EXISTS synthetic_only BOOLEAN NOT NULL DEFAULT true`);
  }

  // The ENROLLMENT TOKEN carries it too, because that is what makes the restriction
  // server-authorized rather than a column somebody UPDATEs afterwards. Capabilities already work
  // this way — they travel on an operator-issued token and no code path updates them later — and a
  // restriction that could be lifted by an UPDATE would be a weaker thing than the grant it sits
  // beside.
  const tokens = await query(
    `SELECT to_regclass($1) IS NOT NULL AS present`,
    [`public.${IDENTITY_SCHEMA.TABLES.tokens}`]);
  if (tokens.rows[0].present) {
    await query(
      `ALTER TABLE ${IDENTITY_SCHEMA.TABLES.tokens}
         ADD COLUMN IF NOT EXISTS synthetic_only BOOLEAN NOT NULL DEFAULT true`);
  }

  return {
    ok: true,
    companies: Boolean(companies.rows[0].present),
    identities: Boolean(identities.rows[0].present),
    tokens: Boolean(tokens.rows[0].present),
  };
}

/**
 * Mark a company synthetic, or stop doing so. Development fixtures and the pilot company are
 * synthetic; a real company is not, and nothing in this module makes that judgement for anybody.
 *
 * Deliberately NOT exposed through an HTTP route: it decides which data a restricted worker may be
 * handed, so it is a reviewed act performed against a database, like declaring a sender identity.
 */
async function setCompanySynthetic(companyId, isSynthetic, { query }) {
  if (!companyId) throw new Error('setCompanySynthetic needs a companyId');
  if (typeof isSynthetic !== 'boolean') {
    throw new Error('isSynthetic must be a boolean — a truthy value is not a decision about which '
      + 'data a worker may be handed');
  }
  const r = await query(
    `UPDATE companies SET is_synthetic = $2 WHERE id = $1 RETURNING id, slug, is_synthetic`,
    [String(companyId), isSynthetic]);
  if (!r.rows.length) throw new Error(`company ${companyId} does not exist`);
  return r.rows[0];
}

/**
 * Create a NEW company that is synthetic from birth. INSERT ONLY — it can never make an existing
 * company synthetic.
 *
 * ── WHY THIS IS EXPOSED WHEN `setCompanySynthetic` IS NOT ──────────────────
 *
 * The comment above `setCompanySynthetic` is right and stands: deciding that an EXISTING company's
 * data may be handed to a restricted worker is a reviewed act against a database, because that
 * company already holds real work and flipping the flag reaches all of it at once. Nothing here
 * changes that, and that function stays off every route.
 *
 * Creating a company is the opposite act. A row inserted with `is_synthetic = true` and nothing in
 * it hands a restricted worker exactly nothing: there are no objectives, no tasks, no campaigns and
 * no memory under it until somebody puts them there deliberately. The flag is not a decision about
 * existing data because there is no existing data.
 *
 * ── WHY IT HAD TO EXIST (2026-12-18) ──────────────────────────────────────
 *
 * `worker_identities.synthetic_only` defaults to true, so a freshly enrolled machine may claim work
 * only for a company marked synthetic. `NULL IN (SELECT …)` is NULL and never true, so a
 * company-less diagnostic is excluded by the same predicate — verified in
 * `check-worker-runtime-db.js` §2e. With no synthetic company in existence and no route to make
 * one, a newly enrolled worker can execute NOTHING, not even `synthetic.echo`, and the controlled
 * acceptance that must precede real-company activation cannot be run at all. That is the deadlock
 * this opens, and it opens it in the safe direction only.
 *
 * The `synthetic-` slug prefix is enforced rather than suggested: a fixture company should be
 * recognisable as one in every list it ever appears in, and a synthetic company wearing a real
 * company's name is its own hazard.
 */
const SYNTHETIC_SLUG_PREFIX = 'synthetic-';

async function createSyntheticCompany({ slug, displayName = null, actor = null }, { query }) {
  if (!slug || typeof slug !== 'string') throw new Error('createSyntheticCompany needs a slug');
  const clean = slug.trim().toLowerCase();
  if (!clean.startsWith(SYNTHETIC_SLUG_PREFIX)) {
    throw new Error(`a synthetic company's slug must start with "${SYNTHETIC_SLUG_PREFIX}" so it is `
      + 'recognisable as a fixture wherever it is listed');
  }
  if (!/^[a-z0-9-]{1,60}$/.test(clean)) {
    throw new Error('slug must be lowercase letters, digits and hyphens, at most 60 characters');
  }

  const id = `co-${clean}`;
  const name = (displayName && String(displayName).trim()) || clean;

  // INSERT ONLY. No ON CONFLICT ... DO UPDATE anywhere in this function, by design: the one thing
  // it must be unable to do is reach a row it did not create.
  const r = await query(
    `INSERT INTO companies (id, slug, display_name, status, is_synthetic)
     VALUES ($1, $2, $3, 'active', true)
     ON CONFLICT (id) DO NOTHING
     RETURNING id, slug, display_name, is_synthetic`,
    [id, clean, name]);

  if (r.rows.length) return { ...r.rows[0], created: true, actor: actor || null };

  // The id was taken. Report what is actually there rather than pretending to have created it —
  // and refuse outright if the existing row is NOT synthetic, because returning a real company from
  // a function named `createSyntheticCompany` is how a caller ends up handing real data to a
  // restricted worker while believing it did the opposite.
  const existing = await query(
    `SELECT id, slug, display_name, is_synthetic, status FROM companies WHERE id = $1`, [id]);
  const row = existing.rows[0];
  if (!row) throw new Error(`company ${id} could neither be created nor read back`);
  if (row.is_synthetic !== true) {
    throw new Error(`company ${id} already exists and is NOT synthetic — refusing to return it. `
      + 'Marking an existing company synthetic is a reviewed act against the database '
      + '(setCompanySynthetic), deliberately not reachable from here');
  }
  return { ...row, created: false, actor: actor || null };
}

/**
 * Retire a synthetic fixture company: status -> 'archived'.
 *
 * The companion to `createSyntheticCompany`, and added for the same reason that one was: the
 * 2026-12-19 acceptance run could CREATE a fixture and then had no authorized way to put it away,
 * so the fixture stayed active, a second active company blocked every admin route still resolving
 * by the sole-company rule, and the only remaining options were to leave it or to edit the database
 * by hand. Neither is an operating procedure.
 *
 * SCOPED TO SYNTHETIC ROWS BY THE PREDICATE, not by a check the caller can forget: the UPDATE
 * carries `AND is_synthetic = true`, so a real tenant cannot be retired through this path however
 * it is called. Archiving a real company stops that tenant's work — `resolveCompany` refuses a
 * non-active company by name, objectives for it stop being eligible, and `enqueueTask` fails closed
 * — which is exactly why this function must be unable to do it.
 *
 * Idempotent: retiring an already-archived fixture reports it as already retired rather than
 * failing, because cleanup that cannot be re-run is cleanup nobody runs twice after a partial one.
 */
async function retireSyntheticCompany({ companyId, actor = null }, { query }) {
  if (!companyId || typeof companyId !== 'string') {
    throw new Error('retireSyntheticCompany needs a companyId');
  }
  const id = companyId.trim();

  const r = await query(
    `UPDATE companies SET status = 'archived'
      WHERE (id = $1 OR slug = $1) AND is_synthetic = true AND status <> 'archived'
      RETURNING id, slug, display_name, status, is_synthetic`, [id]);
  if (r.rows.length) return { ...r.rows[0], retired: true, actor: actor || null };

  // Nothing was updated. Say WHICH of the three reasons, because "no rows" covers a company that
  // does not exist, one that is real, and one already put away — and only the middle one is a
  // mistake worth stopping on.
  const found = await query(
    `SELECT id, slug, display_name, status, is_synthetic FROM companies
      WHERE id = $1 OR slug = $1`, [id]);
  const row = found.rows[0];
  if (!row) throw new Error(`no company matches ${JSON.stringify(id)}`);
  if (row.is_synthetic !== true) {
    throw new Error(`${row.display_name} is NOT a synthetic fixture — refusing to archive it. `
      + 'Retiring a real tenant stops its work and is not something this path may do');
  }
  return { ...row, retired: false, actor: actor || null };
}

/**
 * READ-ONLY. What migration 62 would affect in a database that does not yet have it.
 *
 * Owner, sixth directive: *"Before applying migration 62 to the actual development database,
 * produce a read-only inventory of affected existing worker identities and tasks."* This is that
 * inventory, and it writes nothing — no ALTER, no UPDATE, no INSERT. It is safe to run against any
 * database, including one it has already been applied to, where it reports the state as it stands.
 *
 * The figure that matters is `identitiesThatWillBecomeRestricted`: because the column is added
 * `NOT NULL DEFAULT true`, every identity already enrolled becomes RESTRICTED when the migration
 * runs. That is the fail-closed direction and it is deliberate, but it is also a behaviour change
 * to existing rows, so it is counted and listed by label before anything is applied rather than
 * discovered afterwards from a worker that stopped claiming.
 */
async function inventoryForMigration62(query) {
  const has = async (table, column) => (await query(
    `SELECT COUNT(*)::int n FROM information_schema.columns
      WHERE table_name = $1 AND column_name = $2`, [table, column])).rows[0].n > 0;

  const applied = {
    companies_is_synthetic: await has('companies', 'is_synthetic'),
    identities_synthetic_only: await has('worker_identities', 'synthetic_only'),
    tokens_synthetic_only: await has('worker_enrollment_tokens', 'synthetic_only'),
  };

  const identities = await query(
    `SELECT id, label, capabilities, revoked_at IS NOT NULL AS revoked,
            last_seen_at
       FROM worker_identities ORDER BY enrolled_at NULLS LAST`);

  // Tasks, split exactly the way the claim filter splits them, so the inventory answers the
  // question an operator will actually ask: which pending work would a restricted worker stop
  // being able to claim.
  const tasks = await query(
    `SELECT state,
            company_id IS NULL AS no_company,
            COUNT(*)::int n
       FROM worker_tasks
      GROUP BY state, (company_id IS NULL)
      ORDER BY state`);

  // A LEASE IS AN AGENT RUN. `SCHEMA.TABLES.leases` is literally `agent_runs`, which is worth
  // saying because I first wrote `worker_leases` — a table that does not exist — and the `.catch`
  // below would have reported `null` for ever without anybody noticing. The catch is kept for a
  // database that has no runs table at all, and the name is now the real one.
  const leases = await query(
    `SELECT COUNT(*)::int n FROM agent_runs WHERE ended_at IS NULL`)
    .catch(() => ({ rows: [{ n: null }] }));

  const companies = applied.companies_is_synthetic
    ? await query(
      `SELECT COUNT(*)::int total,
              COUNT(*) FILTER (WHERE is_synthetic)::int synthetic
         FROM companies`)
    : await query(`SELECT COUNT(*)::int total, 0::int synthetic FROM companies`);

  return {
    readOnly: true,
    applied,
    identities: {
      total: identities.rows.length,
      live: identities.rows.filter((r) => !r.revoked).length,
      revoked: identities.rows.filter((r) => r.revoked).length,
      withHardwareOrGui: identities.rows.filter(
        (r) => (r.capabilities || []).some((c) => c === 'exec:hardware' || c === 'exec:gui')).length,
      // Every live identity, because the default restricts them all.
      identitiesThatWillBecomeRestricted: applied.identities_synthetic_only
        ? 'already applied — see synthetic_only on each row'
        : identities.rows.filter((r) => !r.revoked).map((r) => ({
          id: r.id, label: r.label, capabilities: r.capabilities, lastSeen: r.last_seen_at })),
    },
    tasks: tasks.rows,
    pendingWithNoCompany: tasks.rows
      .filter((r) => r.state === 'PENDING' && r.no_company)
      .reduce((a, r) => a + r.n, 0),
    openLeases: leases.rows[0].n,
    companies: companies.rows[0],
  };
}

module.exports = {
  installSyntheticIsolation,
  setCompanySynthetic,
  createSyntheticCompany,
  retireSyntheticCompany,
  SYNTHETIC_SLUG_PREFIX,
  inventoryForMigration62,
};
