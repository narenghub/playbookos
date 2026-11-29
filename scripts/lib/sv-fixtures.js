// ── WHAT MAY BE IN THE SYNTHETIC-VALIDATION DATABASE, DECLARED ──────────────
//
// Owner directive 2026-11-29, Decision 4: *"Require all users, companies, objectives, tasks,
// documents, memory records and communication inputs to have verified synthetic provenance.
// Reserved email domains are useful safeguards but do not prove that the underlying person or data
// is synthetic. Use an explicit synthetic fixture manifest and reject unclassified or imported
// records."*
//
// Lives under scripts/lib/ for the reason db-identity.js gives in its own first paragraph: this
// file names `users`, `orders`, `email_log` and `outreach_sends` as things to FIND AND REMOVE, and
// a text scanner cannot tell a detection string from an outbound path. It is a
// development-provisioning concern and the worker runtime never loads it.
//
// ── WHY A MANIFEST AND NOT A DOMAIN RULE ────────────────────────────────────
//
// The first version of this design said: every user address ends in a reserved domain, therefore
// no real person is in the database. The owner's Decision 4 rejects that reasoning, and running the
// migration chain proved the objection concrete rather than theoretical.
//
// `scripts/audit-synthetic-validation-seeds-db.js` ran the chain with `seeds: false` — every step
// the owner approved, and none of the three steps named `seed` — and found 15 populated tables.
// Among them:
//
//   · a named real employee, inserted unconditionally by `migrateSchemas()`, at a domain that is
//     NOT reserved. A `.invalid` rule would not have caught her, because her address is not
//     `.invalid`; a rule that only CHECKS the domain would have reported the database clean while
//     a real person's record sat in it.
//   · `co-abiozen` / "Abiozen LLC" — the real company, and `is_synthetic` not set
//   · the company's actual revenue plan in `targets`, and its actual milestones including a named
//     bank loan
//   · a real counterparty in `partners`
//
// None of that comes from a step called `seed`. An audit that read the three `SEED_STEPS` entries
// and stopped would have passed every one of those rows into the validation environment.
//
// So the rule here is positive and exhaustive: every row in a business table is either a DECLARED
// FIXTURE (created below, by explicit id) or DECLARED CHAIN CONFIGURATION (a reference list the
// chain creates that names no person, carries no address and records no transaction). Anything
// else is unclassified, and unclassified is a refusal.
//
// Nothing in this file touches production. `sanitize()` writes, and refuses to run unless the
// caller has already positively identified the database — see `sv-identity.js`.

'use strict';

const crypto = require('node:crypto');

/** Every declared fixture id begins with this, so a stray row is visible at a glance. */
const FIXTURE_PREFIX = 'sv-';

// ── THE MARKER TABLE'S NAME LIVES HERE, NOT IN sv-identity.js ───────────────
//
// `sv-identity.js` owns the marker's DDL, its constraints and its immutability trigger, and it
// requires this file for the synthetic-data rules. The NAME has to be known to both: the inventory
// below must account for the marker table, or the gate refuses its own environment for holding an
// unclassified row — which is exactly what the first run of
// `check-synthetic-validation-identity-db.js` reported, with §4's positive control catching it
// while all eleven of §5's negative cases passed. Spelling it in both files would have fixed that
// and left two places for one name; requiring this file from there and not the reverse keeps one
// declaration and no cycle.
const MARKER_TABLE = 'synthetic_validation_marker';

// RFC 2606 reserves `.invalid` and `.test`: they can never be registered, so no message addressed
// to one can leave. Necessary, and — per Decision 4 — nowhere near sufficient on its own.
const RESERVED_DOMAIN_RE = /\.(invalid|test)$/;
const RESERVED_DOMAIN_SQL = `lower(split_part(email, '@', 2)) ~ '\\.(invalid|test)$'`;

const isReservedDomain = (email) =>
  RESERVED_DOMAIN_RE.test(String(email || '').toLowerCase().split('@')[1] || '');

// ── TABLES THAT MUST HOLD NOTHING, EVER ─────────────────────────────────────
//
// Business records and message history. The validation loop needs none of them, so the strongest
// available statement is the true one: zero rows. A single row here is a refusal, which is what
// catches a production restore whose users have been rewritten but whose order history has not.
const MUST_BE_EMPTY = [
  'orders', 'email_log', 'outreach_sends', 'buyer_contacts', 'apollo_sequences',
  'agent_activity_log', 'suppliers', 'patent_watch', 'molecule_pricing', 'inquiries',
  'quotes', 'invoices',
];

// ── WHAT PROVISIONING REMOVES, AND WHY ──────────────────────────────────────
//
// Each rule names the rows it removes with a SELECT, so the ids are read before anything is
// deleted and the deletion is `WHERE id = ANY($1)` over exactly those ids. CLAUDE.md's cleanup
// rule — *"delete only what you created, by id"* — is written for scripts that run against
// production; the same discipline is applied here because the alternative is a `DELETE` with a
// predicate, and a predicate is the thing that one day matches more than it was meant to.
const SANITIZE_RULES = [
  {
    table: 'users',
    reason: 'migrateSchemas() inserts a named real employee unconditionally, at a domain that is '
      + 'not reserved. Every user that is not a declared fixture and not the bootstrap '
      + 'administrator at a reserved domain is removed.',
    doomed: `SELECT id FROM users
              WHERE id NOT LIKE '${FIXTURE_PREFIX}%'
                AND NOT (${RESERVED_DOMAIN_SQL})`,
  },
  {
    table: 'companies',
    reason: 'initDB() creates the real company, and it is not marked synthetic. Decision 4 '
      + 'requires verified synthetic provenance for every company.',
    doomed: `SELECT id FROM companies WHERE is_synthetic IS NOT TRUE`,
  },
  {
    table: 'targets',
    reason: 'initDB() seeds the company\'s actual monthly and annual revenue plan. Business '
      + 'history, which Decision 2 forbids importing.',
    doomed: `SELECT id FROM targets WHERE id NOT LIKE '${FIXTURE_PREFIX}%'`,
  },
  {
    table: 'milestones',
    reason: 'initDB() seeds the company\'s actual milestones, including a named bank loan.',
    doomed: `SELECT id FROM milestones WHERE id NOT LIKE '${FIXTURE_PREFIX}%'`,
  },
  {
    table: 'kpi_hierarchy',
    reason: 'the seeded KPI tree is the company\'s real revenue goal. The validation loop gets '
      + 'synthetic KPIs per synthetic company instead, or none.',
    doomed: `SELECT id FROM kpi_hierarchy WHERE id NOT LIKE '${FIXTURE_PREFIX}%'`,
  },
  {
    table: 'decision_rules',
    reason: 'automation rules keyed to the real revenue plan. Nothing in the validation loop reads '
      + 'them, and a rule that fires on real thresholds in a synthetic environment is noise at '
      + 'best.',
    doomed: `SELECT id FROM decision_rules WHERE id NOT LIKE '${FIXTURE_PREFIX}%'`,
  },
  {
    table: 'execution_steps',
    reason: 'the seeded roadmap names a real person as each step\'s owner.',
    doomed: `SELECT id FROM execution_steps WHERE id NOT LIKE '${FIXTURE_PREFIX}%'`,
  },
  {
    table: 'partners',
    reason: 'initDB() seeds a real counterparty. `partners.id` is an integer, not a prefixed '
      + 'string, so every row is removed and the fixture declares none.',
    doomed: `SELECT id FROM partners`,
  },
];

// Rows that reference a user and must follow it out. Removed BEFORE `users`, because the foreign
// key points the other way and a dangling grant is not an improvement on a real person's record.
const SANITIZE_DEPENDENTS = [
  { table: 'user_products', column: 'user_id' },
  { table: 'user_product_grants_log', column: 'user_id' },
  { table: 'company_memberships', column: 'user_id' },
];

// ── CHAIN CONFIGURATION THAT MAY REMAIN ─────────────────────────────────────
//
// Each of these was read row by row from a migrated database before being listed. The test every
// one of them passes: it names no person, carries no address, and records no transaction. The
// `assertNoAddresses` flag makes that a RUNNING assertion rather than a claim in a comment — if a
// later migration adds an address to one of these lists, provisioning refuses.
const RETAINED_CONFIGURATION = [
  { table: 'schema_migrations', reason: 'migration bookkeeping — which versions have been applied' },
  { table: 'integrations', reason: 'provider names, types and a status word. No credentials: the '
    + 'insert sets (id, name, type, status) and nothing else.', assertNoAddresses: true },
  { table: 'sitenex_packages', reason: 'three package definitions, P1/P2/P3' },
  { table: 'source_connectors', reason: 'names of public federal data sources (SAM.gov, '
    + 'Grants.gov). Public catalogue entries, not counterparties.', assertNoAddresses: true },
  { table: 'test_catalogue', reason: 'pharmacopoeial test names (dissolution, sterility). '
    + 'Reference data with no owner.' },
  { table: 'user_products', reason: 'product grants for the surviving bootstrap administrator' },
  { table: 'user_product_grants_log', reason: 'the append-only record of those grants' },
  { table: MARKER_TABLE, reason: 'the environment\'s own identity row. Structural rather than '
    + 'configuration, and immutable in the database — see sv-identity.js' },
];

// ── ROWS THE CHAIN NAMES ITSELF, CLASSIFIED BY RULE ─────────────────────────
//
// `initDB()` creates the bootstrap administrator with `crypto.randomUUID()`, so this manifest
// cannot declare its id: the id does not exist until provisioning runs. The alternatives were to
// rename the row afterwards (which breaks the grants that reference it) or to delete it (which
// leaves the environment with no account anybody can sign in as, and Decision 7 wants Command
// Center visibility).
//
// So it is classified by a RULE with a CEILING. `atMost: 1` is the load-bearing half: without it
// the rule would classify any number of administrators at reserved domains, and "every user is at
// a reserved domain" is already asserted separately — a rule that can cover a crowd is not a
// classification, it is a hole.
const CLASSIFIED_BY_RULE = [
  {
    table: 'users',
    rule: 'the single bootstrap administrator initDB() creates, at a reserved domain',
    sql: `${RESERVED_DOMAIN_SQL} AND role IN ('admin','super_admin')`,
    atMost: 1,
  },
];

// ── THE DECLARED FIXTURES ───────────────────────────────────────────────────
//
// TWO companies, because every isolation property in this system is a per-company one and a single
// company cannot demonstrate that a query is scoped. Each gets its own administrator, two
// employees and one declared sender identity.
//
// Every id is explicit and prefixed. Nothing is generated at load time, so the manifest is the
// same on every run and `inventory()` can compare against it exactly.
const FIXTURES = Object.freeze({
  companies: [
    { id: 'sv-co-northwind', slug: 'sv-co-northwind', displayName: 'Northwind Validation Co (synthetic)' },
    { id: 'sv-co-eastgate', slug: 'sv-co-eastgate', displayName: 'Eastgate Validation Co (synthetic)' },
  ],
  users: [
    { id: 'sv-admin-northwind', email: 'admin@northwind.invalid', name: 'NW Admin (synthetic)',
      role: 'super_admin', company: 'sv-co-northwind', companyRole: 'super_admin' },
    { id: 'sv-emp-nw-1', email: 'emp1@northwind.invalid', name: 'NW Employee One (synthetic)',
      role: 'sales_team', company: 'sv-co-northwind', companyRole: 'sales_team' },
    { id: 'sv-emp-nw-2', email: 'emp2@northwind.invalid', name: 'NW Employee Two (synthetic)',
      role: 'procurement_team', company: 'sv-co-northwind', companyRole: 'procurement_team' },
    { id: 'sv-admin-eastgate', email: 'admin@eastgate.invalid', name: 'EG Admin (synthetic)',
      role: 'super_admin', company: 'sv-co-eastgate', companyRole: 'super_admin' },
    { id: 'sv-emp-eg-1', email: 'emp1@eastgate.invalid', name: 'EG Employee One (synthetic)',
      role: 'sales_team', company: 'sv-co-eastgate', companyRole: 'sales_team' },
  ],
  senderIdentities: [
    { id: 'sv-si-northwind', address: 'office@northwind.invalid', company: 'sv-co-northwind',
      authorizedBy: 'sv-admin-northwind' },
    { id: 'sv-si-eastgate', address: 'office@eastgate.invalid', company: 'sv-co-eastgate',
      authorizedBy: 'sv-admin-eastgate' },
  ],
  // Objectives are created through `office/scope.createObjective` and activated through
  // `setObjectiveStatus` with a resolved context — never by a statement written here, because
  // company scoping lives in that module on purpose and a predicate written at a call site is one
  // somebody can forget.
  objectives: [
    { id: 'sv-obj-northwind', company: 'sv-co-northwind', priority: 'P2',
      objective: 'Clear the week\'s outstanding synthetic supplier follow-ups',
      createdBy: 'sv-admin-northwind' },
    { id: 'sv-obj-eastgate', company: 'sv-co-eastgate', priority: 'P2',
      objective: 'Prepare the synthetic quarterly readiness summary',
      createdBy: 'sv-admin-eastgate' },
  ],
});

/** Every fixture id, flat. What `inventory()` compares a table's contents against. */
function declaredIds() {
  return [
    ...FIXTURES.companies.map((c) => c.id),
    ...FIXTURES.users.map((u) => u.id),
    ...FIXTURES.senderIdentities.map((s) => s.id),
    ...FIXTURES.objectives.map((o) => o.id),
  ];
}

// ── SANITIZE ────────────────────────────────────────────────────────────────

/**
 * Remove the chain's real-world rows. Returns a report; writes only what the rules name.
 *
 * `confirmed` must be the exact string below. It is not a convenience: this function deletes from
 * `users` and `companies`, and the one thing that must never happen is for it to be reachable by
 * an accidental require-and-call. The caller passes it only after `sv-identity.js` has positively
 * identified the database, and `assertSanitizable()` re-checks that here rather than trusting it.
 */
async function sanitize(query, { confirmed, log = () => {} } = {}) {
  if (confirmed !== 'synthetic-validation-provisioning') {
    throw new Error('sanitize() refused: it removes rows from users and companies and will not '
      + 'run without the explicit provisioning confirmation');
  }

  const report = { removed: [], kept: [], refusals: [] };

  // Dependents first, scoped to the users that are about to go — read as ids, not as a predicate
  // repeated per table.
  const doomedUsers = (await query(SANITIZE_RULES.find((r) => r.table === 'users').doomed))
    .rows.map((r) => r.id);
  if (doomedUsers.length) {
    for (const d of SANITIZE_DEPENDENTS) {
      const exists = await query(`SELECT to_regclass($1) AS t`, [d.table]);
      if (!exists.rows[0].t) continue;
      const r = await query(
        `DELETE FROM "${d.table}" WHERE ${d.column} = ANY($1) RETURNING ${d.column}`,
        [doomedUsers]);
      if (r.rows.length) report.removed.push({ table: d.table, count: r.rows.length,
        reason: `dependent rows of ${doomedUsers.length} removed user(s)` });
    }
  }

  for (const rule of SANITIZE_RULES) {
    const exists = await query(`SELECT to_regclass($1) AS t`, [rule.table]);
    if (!exists.rows[0].t) { report.kept.push({ table: rule.table, note: 'table absent' }); continue; }

    const ids = (await query(rule.doomed)).rows.map((r) => r.id);
    if (!ids.length) { report.kept.push({ table: rule.table, note: 'nothing matched' }); continue; }

    const del = await query(
      `DELETE FROM "${rule.table}" WHERE id = ANY($1) RETURNING id`, [ids]);

    // Not "the table is empty" — "the rows I named are gone". The distinction is the one
    // CLAUDE.md's cleanup rule is built on, and it holds here for the same reason: a count of
    // zero becomes false the moment a fixture is loaded.
    const left = (await query(
      `SELECT COUNT(*)::int AS n FROM "${rule.table}" WHERE id = ANY($1)`, [ids])).rows[0].n;
    if (left) {
      report.refusals.push({ table: rule.table,
        detail: `${left} of ${ids.length} named rows survived the delete` });
    } else {
      report.removed.push({ table: rule.table, count: del.rows.length, reason: rule.reason });
    }
    log(`  removed ${del.rows.length} row(s) from ${rule.table}`);
  }

  return report;
}

// ── LOAD ────────────────────────────────────────────────────────────────────

/**
 * Create the declared fixtures. Returns a report of what was made.
 *
 * Objectives go through `office/scope.createObjective` and are activated through
 * `setObjectiveStatus` with a context resolved from a real run in the ledger — never by a statement
 * written here. `check-office-scope-discipline.js` refuses company scoping written at a call site,
 * and it is right to: a predicate written at a call site is one somebody can forget. The sequence
 * below (objective → run → company context → activate → objective context) is the one
 * `check-employee-operating-loop-db.js` established, and it is in that order because the run
 * ledger's company/objective pair is MATCH FULL and a run cannot precede the objective it acts for.
 */
async function loadFixtures(deps) {
  const { query } = deps;
  const SYN = require('../../src/lib/worker/synthetic-isolation');
  const MBR = require('../../src/lib/identity/company-membership');
  const SCOPE = require('../../src/lib/office/scope');
  const CTX = require('../../src/lib/office/context');
  const report = { companies: 0, users: 0, memberships: 0, senders: 0, objectives: 0 };

  for (const c of FIXTURES.companies) {
    await query(
      `INSERT INTO companies (id, slug, display_name, status) VALUES ($1,$2,$3,'active')
         ON CONFLICT (id) DO NOTHING`, [c.id, c.slug, c.displayName]);
    await SYN.setCompanySynthetic(c.id, true, { query });
    report.companies += 1;
  }

  for (const u of FIXTURES.users) {
    // The reserved domain is asserted HERE as well as in the gate, because a fixture that violates
    // the manifest's own rule should fail at the point it is written, not later at a verdict.
    if (!isReservedDomain(u.email)) {
      throw new Error(`fixture user ${u.id} is not at a reserved domain, which the manifest forbids`);
    }
    await query(
      `INSERT INTO users (id, email, name, role, is_active, password_hash)
       VALUES ($1,$2,$3,$4,1,'x') ON CONFLICT (id) DO NOTHING`,
      [u.id, u.email, u.name, u.role]);
    report.users += 1;
  }
  for (const u of FIXTURES.users) {
    const admin = FIXTURES.users.find((x) => x.company === u.company && x.role === 'super_admin');
    await MBR.grantMembership({
      userId: u.id, companyId: u.company, companyRole: u.companyRole,
      grantedBy: admin ? admin.id : u.id, grantedReason: 'synthetic validation fixture',
    }, { query }).catch(() => { /* an existing grant is not a failure */ });
    report.memberships += 1;
  }

  for (const s of FIXTURES.senderIdentities) {
    await query(
      `INSERT INTO sender_identities
         (id, address, company_id, company_scope, provider_account, purpose,
          may_send, may_receive_replies, authorized_by, reason, effective_from)
       VALUES ($1,$2,$3,'company',$4,'any',true,true,$5,'synthetic validation fixture',NOW())
         ON CONFLICT (id) DO NOTHING`,
      [s.id, s.address, s.company, `capture:${s.address}`, s.authorizedBy]);
    report.senders += 1;
  }

  const LEDGER = require('../../src/lib/run-ledger').ledger({ query });
  for (const o of FIXTURES.objectives) {
    await SCOPE.createObjective({
      id: o.id, companyId: o.company, objective: o.objective, priority: o.priority,
      kpiMetric: 'synthetic_items_cleared', kpiTarget: 3, deadline: '2026-12-31',
      budgetUsd: 1, autonomyTier: 'supervised', approvalPolicy: 'all_consequential',
      createdBy: o.createdBy,
    }, { query });
    const run = await LEDGER.createRun({
      trigger: 'provisioning', triggerDetail: 'synthetic validation fixture activation',
      workflow: 'synthetic-validation-provisioning', agent: 'sv-provision', product: 'playnexa',
      companyId: o.company, objectiveId: o.id,
      intentKey: `sv-activate-${o.id}`,
    });
    const companyCtx = await CTX.resolveCompanyContext({ runId: run.runId }, { query });
    await SCOPE.setObjectiveStatus(companyCtx, { id: o.id, status: 'active' }, { query });
    report.objectives += 1;
  }

  return report;
}

// ── INVENTORY ───────────────────────────────────────────────────────────────

/**
 * Decision 2's *"verify the resulting schema and data inventory after migration"*, and Decision 4's
 * *"reject unclassified or imported records"*, as one function.
 *
 * Returns { ok, populated, unclassified[], notEmpty[], addresses[] }. Read-only.
 */
async function inventory(query) {
  const tables = (await query(
    `SELECT tablename FROM pg_tables WHERE schemaname = current_schema() ORDER BY tablename`
  )).rows.map((r) => r.tablename);

  const populated = [];
  for (const t of tables) {
    const n = (await query(`SELECT COUNT(*)::int AS n FROM "${t}"`)).rows[0].n;
    if (n > 0) populated.push({ table: t, rows: n });
  }

  const notEmpty = [];
  for (const t of MUST_BE_EMPTY) {
    const hit = populated.find((p) => p.table === t);
    if (hit) notEmpty.push(hit);
  }

  // ── THE FIVE WAYS A ROW CAN BE ACCOUNTED FOR ──────────────────────────────
  //
  // An earlier version of this function enumerated tables: declared configuration, M7's own, or a
  // table where every id is a declared fixture. That was wrong in a way the first full-chain run
  // exposed, and wrong in a way that would have shown up HOURS INTO the 72-hour demonstration
  // rather than here: the moment the office assigns an employee a task, `daily_tasks` holds a row
  // whose id this manifest cannot have declared in advance, and the gate would have started
  // refusing the environment mid-run.
  //
  // So the rule for operational rows is not an id list. It is: the row belongs to a declared
  // SYNTHETIC COMPANY. That is a stronger statement than enumeration — it asserts company scoping
  // on every operational row the cycle writes, continuously, instead of trusting a list to stay
  // complete — and a row with a NULL company_id is unscoped and therefore unclassified.
  const configTables = new Set(RETAINED_CONFIGURATION.map((c) => c.table));
  const declared = new Set(declaredIds());
  const syntheticCompanies = FIXTURES.companies.map((c) => c.id);
  const operational = new Set([
    ...require('./db-identity').M7_TABLES,
    ...require('./db-identity').M76_PILOT_TABLES,
  ]);

  const unclassified = [];
  const ruleClassified = [];
  for (const p of populated) {
    // 1. declared configuration
    if (configTables.has(p.table)) continue;
    // 2. the M7 / office subsystem's own tables
    if (operational.has(p.table)) continue;

    const cols = (await query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = $1 AND table_schema = current_schema()`,
      [p.table])).rows.map((r) => r.column_name);

    // 3. every row scoped to a declared synthetic company
    if (cols.includes('company_id')) {
      const off = (await query(
        `SELECT COUNT(*)::int AS n FROM "${p.table}"
          WHERE company_id IS NULL OR NOT (company_id::text = ANY($1))`,
        [syntheticCompanies])).rows[0].n;
      if (off === 0) continue;
      // Fall through: some rows are not scoped to a synthetic company. Which is the finding.
      if (!cols.includes('id')) {
        unclassified.push({ ...p,
          why: `${off} row(s) not scoped to a declared synthetic company` });
        continue;
      }
    }

    if (!cols.includes('id')) {
      unclassified.push({ ...p, why: 'no id column and no company_id, so no row can be accounted for' });
      continue;
    }

    // 4. every row a declared fixture id.
    //
    // `id::text`, because some of the chain's tables key on an integer (`partners`,
    // `sitenex_packages`) and comparing one of those against a text array raised `invalid input
    // syntax for type integer` and took the whole inventory down — which reads as "the environment
    // could not be checked" rather than "a table has an integer key".
    let strays = (await query(
      `SELECT id::text AS id FROM "${p.table}" WHERE NOT (id::text = ANY($1)) LIMIT 6`,
      [[...declared]])).rows.map((r) => String(r.id));
    if (!strays.length) continue;

    // 5. a declared per-table rule, for rows the chain creates whose ids it generates itself and
    // which this manifest therefore cannot name in advance.
    const rule = CLASSIFIED_BY_RULE.find((r) => r.table === p.table);
    if (rule) {
      const rem = (await query(
        `SELECT COUNT(*)::int AS n FROM "${p.table}"
          WHERE NOT (id::text = ANY($1)) AND NOT (${rule.sql})`, [[...declared]])).rows[0].n;
      const covered = (await query(
        `SELECT COUNT(*)::int AS n FROM "${p.table}"
          WHERE NOT (id::text = ANY($1)) AND (${rule.sql})`, [[...declared]])).rows[0].n;
      if (rem === 0 && covered <= rule.atMost) {
        ruleClassified.push({ table: p.table, rows: covered, rule: rule.rule });
        continue;
      }
      if (rem === 0 && covered > rule.atMost) {
        unclassified.push({ ...p,
          why: `${covered} rows match "${rule.rule}" where at most ${rule.atMost} may` });
        continue;
      }
      strays = (await query(
        `SELECT id::text AS id FROM "${p.table}"
          WHERE NOT (id::text = ANY($1)) AND NOT (${rule.sql}) LIMIT 6`,
        [[...declared]])).rows.map((r) => String(r.id));
    }

    unclassified.push({ ...p, why: `rows that are not declared fixtures: ${strays.join(', ')}` });
  }

  // Addresses where the configuration lists promise there are none.
  const addresses = [];
  for (const c of RETAINED_CONFIGURATION.filter((x) => x.assertNoAddresses)) {
    const cols = (await query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = $1 AND table_schema = current_schema()
          AND data_type IN ('text','character varying')`, [c.table])).rows.map((r) => r.column_name);
    for (const col of cols) {
      const hit = await query(
        `SELECT 1 FROM "${c.table}" WHERE "${col}" LIKE '%@%.%' LIMIT 1`);
      if (hit.rows.length) addresses.push({ table: c.table, column: col });
    }
  }

  return {
    ok: !unclassified.length && !notEmpty.length && !addresses.length,
    populated, unclassified, notEmpty, addresses, ruleClassified,
  };
}

module.exports = {
  FIXTURE_PREFIX, MARKER_TABLE, RESERVED_DOMAIN_RE, RESERVED_DOMAIN_SQL, isReservedDomain,
  MUST_BE_EMPTY, SANITIZE_RULES, SANITIZE_DEPENDENTS, RETAINED_CONFIGURATION,
  CLASSIFIED_BY_RULE, FIXTURES,
  declaredIds, sanitize, loadFixtures, inventory,
  newNonce: () => crypto.randomBytes(32).toString('hex'),
};
