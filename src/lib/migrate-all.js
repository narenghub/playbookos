// ── EVERY MIGRATION, IN ONE PLACE, RUN BY ONE PROCESS ────────────────────────
//
// ENG-003 (ruling 19 item 5, ruling 27 item 5). `server.js` used to run this entire chain at boot
// on one line. That is why the application had to connect as a Postgres superuser, and a superuser
// bypasses GRANT, REVOKE and row-level security — so no in-database privilege separation was
// available to the application at all, however the roles were defined.
//
// The chain did not need to be at boot. It needed to be SOMEWHERE, and boot was convenient. Here it
// is run by `scripts/migrate.js` as a role that holds DDL, once, before the application starts;
// `src/lib/schema-ready.js` is what boot calls instead, and it only reads.
//
// ── ORDER IS LOAD-BEARING ────────────────────────────────────────────────────
//
// The steps below are in exactly the order server.js ran them, because later ones ALTER tables the
// earlier ones create. The order was previously expressed as a `.then()` chain and is now a list,
// which is the same order with the dependency made visible.
//
// ── A FAILING STEP IS NOT A WARNING ─────────────────────────────────────────
//
// server.js wrapped several of these in `.catch(e => console.error(...))`, so a schema that failed
// to apply left the application running with tables missing and one line in a log nobody reads.
// Here, `required: true` means a failure fails the migration and the process exits non-zero.
//
// Two steps are deliberately NOT required, and each says why. Neither creates a table.

'use strict';

const path = require('path');
const { execFileSync } = require('child_process');
const db = require('./db');

// ── STEPS THAT ARE STANDALONE SCRIPTS ────────────────────────────────────────
//
// notifications, outreach and the Apollo sequence tables are created by scripts under scripts/,
// which were run BY HAND and were in no chain at all. They cannot be required: each one runs on
// import and calls process.exit(), so requiring it would end the migrator.
//
// So the migrator SHELLS OUT to them. They are the definition of those tables, and duplicating
// their DDL here would create a second copy to drift.
//
// Found because the SPA's own shell requests 500'd on a freshly migrated database — /api/notifications
// and /api/outreach/tasks both returned "relation does not exist". A deploy to an empty database
// would have done the same, on the first page load, for every user.
function runScript(rel, { refusalIsSuccess = null, args = [] } = {}) {
  const abs = path.join(__dirname, '..', '..', rel);
  try {
    const out = execFileSync(process.execPath, [abs, ...args], { env: { ...process.env }, stdio: 'pipe', encoding: 'utf8' });
    // ── A SCRIPT THAT PRINTED ITS USAGE DID NOT RUN ──────────────────────────
    //
    // migrate-intake.js, migrate-connectors.js and migrate-registrations.js all require an explicit
    // --apply. Invoked with no arguments they print usage, never connect to a database, and exit 0
    // — so the migrator recorded three steps as applied that had done nothing at all. The same
    // disease as a check that did not execute reporting itself as a pass, this time in the thing
    // that builds the database.
    //
    // Caught by reading scripts/analyze-migration-risks.js, which listed rollback branches in
    // scripts the migrator was calling without the flag that reaches any branch at all.
    if (/^\s*(Usage|USAGE)[: ]/m.test(out) || /\n\s*Usage:/.test(out)) {
      throw new Error(`${rel} printed its usage instead of running — it needs an explicit flag`);
    }
    return { script: rel, args: args.length ? args.join(' ') : undefined };
  } catch (e) {
    // ── A DELIBERATE REFUSAL IS NOT A FAILED MIGRATION ───────────────────────
    //
    // migrate-product-boundary.js creates its two tables and THEN exits non-zero if user_products
    // already holds rows, because "a re-run cannot tell revoked from never granted, so it would
    // silently re-grant products somebody deliberately took away". That refusal is correct, and it
    // is the same hazard as the 2026-09-30 incident where a super admin's deliberately removed
    // user_products rows made a write look like a widening.
    //
    // But it meant the migrator could not run against ANY populated database — including
    // production. Found by scripts/verify-migration-readiness.js, which is the only place that
    // runs the migration against a database that already has data in it.
    //
    // So a caller may declare the one refusal it expects. The match is on the script's own refusal
    // text; anything else still fails the migration.
    const out = `${e.stdout || ''}${e.stderr || ''}`;
    if (refusalIsSuccess && refusalIsSuccess.test(out)) {
      return { script: rel, refused: true, note: 'schema applied; the one-time backfill was correctly refused' };
    }
    // ── THE REASON, NOT THE LAST FOUR LINES ─────────────────────────────────────────────────────
    //
    // This used to take the final four non-empty lines, which is fine for a script that dies on a
    // Postgres error and useless for one that explains itself first. On 2026-11-06 the CPHI step
    // refused with a numbered report and then printed a diagnostic SELECT for the owner to run — so
    // the halt reported to him was the SQL, and the line that said WHY ("5 group(s) hold two or more
    // annotated rows") was four lines further up and thrown away.
    //
    // A migration that halts has exactly one job in its error message: say what to do next. So the
    // lines a script marks as the reason win, and SQL is explicitly not a reason.
    const lines = out.trim().split('\n').map((l) => l.trim()).filter(Boolean);
    const isSql = (l) => /^(SELECT|FROM|WHERE|ORDER BY|GROUP BY|HAVING|AND|OR|\()/i.test(l) || /;$/.test(l);
    const marked = lines.filter((l) => /^(❌|⚠️|REFUSING)/.test(l) || /\b(cannot|refus)/i.test(l));
    const chosen = (marked.length ? marked : lines.filter((l) => !isSql(l))).slice(-4);
    const detail = (chosen.length ? chosen : lines.slice(-4)).join(' | ');
    throw new Error(`${rel} failed${detail ? `: ${detail}` : ''}`);
  }
}

// Steps that create or alter schema. Every one is idempotent (IF NOT EXISTS / OR REPLACE), which is
// what makes re-running the migrator safe and what makes a partial failure recoverable.
// ── A LIMITATION WORTH NAMING ────────────────────────────────────────────────
//
// The first three steps, and the two research-intelligence steps, call functions in src/lib/db that
// use that module's OWN pool — built from DATABASE_URL when the module is first required. They
// ignore the `q` passed to runAll. `usesOwnPool: true` marks them.
//
// In production this is invisible and correct: scripts/migrate.js assigns MIGRATION_DATABASE_URL
// over DATABASE_URL for its own process before requiring anything, so every step — pool-based or
// not — runs as the migrator role.
//
// It matters for one thing only, and it is a test rather than a deployment concern: a harness that
// calls runAll with a RESTRICTED connection and expects every step to be refused will see these
// five succeed, because they never used that connection. The restricted-role check asserts against
// a step that takes `q`, and says so where it does.
//
// Converting the five would mean threading a connection through about forty functions in a
// 1,150-line module — a far larger and riskier diff than this change, for no gain in the deployed
// behaviour. It is recorded here instead of fixed.
const SCHEMA_STEPS = [
  { name: 'core tables (initDB)', required: true, usesOwnPool: true, run: () => db.initDB() },
  { name: 'phase 2 tables (initPhase2)', required: true, usesOwnPool: true, run: () => db.initPhase2() },
  { name: 'schema migrations (migrateSchemas)', required: true, usesOwnPool: true, run: () => db.migrateSchemas() },
  {
    name: 'autonomy kill switch',
    required: true,
    run: (q) => require('./autonomy').migrateAutonomy(q),
  },
  {
    // ── WORKFLOW HEALTH ─────────────────────────────────────────────────────
    //
    // NOT required. The recording path in cron-alerts.js catches its own write failures and logs
    // them, so a database without this table runs every cron exactly as it did before and says so
    // on each firing. Marking it required would mean a missing monitoring table could stop the
    // platform — a monitor able to take down the thing it watches is worse than no monitor.
    name: 'workflow health',
    required: false,
    run: (q) => require('./workflow-health').migrateWorkflowHealth(q),
  },
  {
    // ── THE OUTBOUND EXECUTION LEDGER (S1.1) ────────────────────────────────
    //
    // email_log gains the columns that make it span every transport rather than only Resend.
    // REQUIRED, because the ledger fails closed: without these columns a consequential email is
    // refused rather than sent unrecorded. A database that has not had this step applied does not
    // send mail, which is the correct failure and a loud one.
    //
    // In the chain, so a fresh database gets it and so it is applied by the SAME deliberate
    // pre-deploy step as everything else — never at boot. scripts/migrate-outbound-ledger.js is
    // the operator's standalone status/apply/rollback tool over this identical DDL.
    name: 'outbound execution ledger',
    required: true,
    run: async (q) => {
      for (const sql of require('./outbound/ledger-schema').DDL) await q(sql);
      return { ok: true };
    },
  },
  {
    name: 'supplier RFQ uniqueness',
    required: true,
    // This one returns a verdict rather than throwing: UNIQUE (rfq_id, supplier_id) cannot be
    // created while duplicates exist. Boot logged "CRITICAL" and carried on. A migration must not:
    // the duplicates have to be resolved, and until they are, RFQ sending fails closed anyway.
    run: async (q) => {
      const r = await require('./idempotency/supplier-rfq').migrate(q);
      if (!r.enforced) {
        const dups = (r.duplicates || []).map((d) => `rfq=${d.rfq_id} supplier=${d.supplier_id} rows=${d.n}`);
        throw new Error(`supplier RFQ uniqueness NOT enforced: ${r.error}`
          + (dups.length ? `\n  duplicates: ${dups.join('; ')}` : ''));
      }
      return r;
    },
  },
  {
    name: 'RFQ identity guard (append-only)',
    required: true,
    run: (q) => require('./procurement/rfq-identity-guard').migrate(q),
  },
  { name: 'run ledger', required: true, run: (q) => require('./runs').migrateRuns(q) },
  {
    name: 'AI office kernel (K1)',
    required: true,
    run: (q) => require('./office/schema').migrateOffice(q),
  },
  { name: 'research intelligence', required: true, usesOwnPool: true, run: () => db.migrateResearchIntelligence() },
  { name: 'research intelligence phase 3', required: true, usesOwnPool: true, run: () => db.migrateResearchIntelligencePhase3() },
  {
    // Must follow 'research intelligence', which creates research_outreach. It alters that table,
    // and it asserts its own backward-compatibility promise rather than trusting the DDL ran:
    // it fails if UNIQUE (study_id, contact_id) is missing afterwards, because two live writers
    // target it by name and would fail 42P10 without it.
    name: 'outreach without a clinical study',
    required: true,
    run: (q) => require('./research/non-study-outreach').migrate(q),
  },
  {
    // The review queue public-source discovery writes into. Deliberately NOT research_organizations:
    // a regex match on a public page is a candidate for a person to accept, not a prospect, and the
    // sendable directory is what the hand-qualified fourteen earned by being read.
    name: 'discovery candidate review queue',
    required: true,
    run: (q) => require('./research/discovery-candidates').migrate(q),
  },
  {
    // The expandable source registry. The five commissioning indexes were a frozen array, which
    // meant widening the search meant a deploy — the wrong shape for something the owner says is
    // explicitly not the final operating model.
    name: 'discovery source registry',
    required: true,
    run: (q) => require('./research/discovery-sources').migrate(q),
  },

  {
    name: 'notifications',
    required: true,
    usesOwnPool: true,     // its own process, its own pool, from DATABASE_URL
    run: () => runScript('scripts/migrate-notifications.js'),
  },
  {
    name: 'outreach',
    required: true,
    usesOwnPool: true,
    run: () => runScript('scripts/migrate-outreach.js'),
  },
  {
    // /api/outreach/tasks joins prospects, so outreach alone is not enough to stop that 500.
    name: 'prospects',
    required: true,
    usesOwnPool: true,
    run: () => runScript('scripts/migrate-prospects.js'),
  },
  {
    // and research_institutions, which that same endpoint also joins. Each of these was found by a
    // 500 on page load rather than by reading the code — which is the argument for the inventory
    // checker (scripts/check-migration-coverage.js) rather than for more guessing.
    name: 'research institutions',
    required: true,
    usesOwnPool: true,
    run: () => runScript('scripts/migrate-research-institutions.js'),
  },
  {
    name: 'outreach sequences',
    required: false,   // Apollo sequence tables; the shell does not request them on page load
    usesOwnPool: true,
    run: () => runScript('scripts/migrate-outreach-sequences.js'),
  },


  // ── THE 27 SCRIPTS THAT WERE ONLY EVER RUN BY HAND ─────────────────────────
  //
  // scripts/check-migration-coverage.js measured this: 57 tables across 27 scripts existed ONLY if
  // somebody had remembered to run them against a database. There was no record of which had been
  // run, and no way to bring a fresh database to the shape the application expects — which is the
  // same thing as having no deployment procedure.
  //
  // Each is idempotent (CREATE TABLE IF NOT EXISTS / CREATE OR REPLACE), so running them every time
  // is cheap and safe. Order here is dependency order: permissions and the product boundary first,
  // because other tables' foreign keys point at them.
  //
  // `required: true` for all of them on purpose. A fresh deployment missing any one of these 500s on
  // the endpoint that touches it, and a migration that "mostly worked" is how this state arose.
  { name: 'permissions', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-permissions.js') },
  { name: 'shadow log', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-shadow-log.js') },
  {
    // The two CREATE TABLE IF NOT EXISTS statements run first and are idempotent. The backfill
    // after them is a ONE-TIME operation that refuses to repeat itself, and that refusal is the
    // correct behaviour, not a migration failure — see runScript.
    name: 'product boundary',
    required: true,
    usesOwnPool: true,
    run: () => runScript('scripts/migrate-product-boundary.js', {
      refusalIsSuccess: /REFUSING TO BACKFILL: user_products already has/,
    }),
  },
  { name: 'product grant log', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-product-grant-log.js') },
  { name: 'tool audit', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-tool-audit.js') },
  { name: 'molecules', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-molecules.js') },
  { name: 'events', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-events.js') },
  { name: 'cphi exhibitors', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-cphi-exhibitors.js') },
  { name: 'cphi contacts', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-cphi-contacts.js') },
  { name: 'cphi followup', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-cphi-followup.js') },
  { name: 'supplier products', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-supplier-products.js') },
  { name: 'dmf', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-dmf.js') },
  { name: 'content queue', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-content-queue.js') },
  { name: 'fda establishments', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-fda-establishments.js') },
  { name: 'research labs', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-research-labs.js') },
  { name: 'study sites', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-study-sites.js') },
  { name: 'lead outcomes', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-lead-outcomes.js') },
  { name: 'labconnect', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-labconnect.js') },
  { name: 'lab orders', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-lab-orders.js') },
  {
    // GUARDED BY THE SAME PREDICATE AS THE RENAME BELOW, and it was not.
    //
    // migrate-acbm.js creates acbm_deals, acbm_intake, acbm_packages and acbm_projects with
    // CREATE TABLE IF NOT EXISTS; the next step renames all four to sitenex_* and is guarded on
    // `partners IS NULL`, meaning "the rename has not happened yet". On a database where it HAS
    // happened — production, where it was run by hand — the guard correctly skipped the rename while
    // this step cheerfully recreated the four old tables, empty, to be renamed by nobody.
    //
    // Found on 2026-11-07 by the before/after schema comparison added for ruling 34 item 3, which
    // reported 147 → 156 tables where the chain builds 152. Four stray tables is not data loss and
    // breaks nothing, which is exactly why it would have sat in production indefinitely, turning up
    // in some later audit as four empty tables nobody could account for.
    //
    // The same predicate, so the two steps cannot disagree: if `partners` exists the rename has run,
    // and the acbm_* names must not be resurrected.
    name: 'acbm',
    required: true,
    usesOwnPool: true,
    when: async (q) => {
      const r = await q(`SELECT to_regclass('public.partners') IS NULL AS pre_rename`);
      return r.rows[0].pre_rename === true;
    },
    run: () => runScript('scripts/migrate-acbm.js'),
  },
  {
    // The acbm_* → sitenex_* rename, which also CREATES `partners`. partner_territories and
    // sitenex_lead_registrations both have foreign keys into it, so without this step they cannot
    // be created at all — the chain failed here with 'relation "partners" does not exist'.
    //
    // It was excluded from coverage at first as "a rename, not a schema step". That was wrong as a
    // deployment decision: every statement in it is existence-guarded (RENAME only where the old
    // name is present, CREATE TABLE IF NOT EXISTS partners, ADD COLUMN IF NOT EXISTS), so on a
    // fresh database it is the step that produces today's table names, and on a database where it
    // has already run it is a no-op.
    //
    // WORTH KNOWING: it contains one destructive statement,
    //   ALTER TABLE sitenex_deals DROP COLUMN IF EXISTS referred_by
    // which is a no-op wherever the rename has already been applied — including production, whose
    // schema is already post-rename. It is named here rather than left to be discovered.
    name: 'sitenex rename (creates partners)',
    required: true,
    usesOwnPool: true,
    // NOT RE-RUNNABLE, and this is the one step in the chain that is not. Its table renames are
    // existence-guarded, but its ALTER INDEX ... RENAME is not: on a database where the rename has
    // already happened it fails with 'relation "sitenex_packages_pkey" already exists'.
    //
    // `partners` is created by this script and by nothing else, so its presence is an exact record
    // of whether this step has run. Gating on it rather than patching the script means nothing is
    // changed about a migration that has already been applied to production.
    //
    // Found by scripts/verify-migration-readiness.js — the only harness that runs the migration
    // twice, which is what production is: a database the migrator has already been run against.
    when: async (q) => {
      const r = await q(`SELECT to_regclass('public.partners') IS NULL AS needs_rename`);
      return r.rows[0].needs_rename === true;
    },
    run: () => runScript('scripts/migrate-sitenex-rename.js'),
  },
  { name: 'partner territories', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-partner-territories.js') },
  {
    // Schema, not a backfill — and it belongs HERE, after 'sitenex rename (creates partners)', because
    // outreach.partner_id carries a foreign key to partners(id). Placing it next to the 'outreach'
    // step, where it reads as though it belongs, fails with `relation "partners" does not exist`.
    //
    // It was left out of this chain entirely on the strength of its own description, "back-fills
    // partner scope over existing rows". It does back-fill. It also ADDS outreach.partner_id, DROPS
    // UNIQUE (entity_type, entity_id), and CREATES the unique index on
    // (entity_type, entity_id, COALESCE(partner_id, 0)) that src/lib/outreach/index.js conflicts on.
    //
    // Without it a database built by this migrator has no outreach.partner_id, and the application's
    // own setStatus upsert fails with `column "partner_id" does not exist` — so outreach status
    // changes are broken on every fresh deployment. Production works only because somebody ran this
    // script there by hand, which is also why the first gate-2 run against production's dump looked
    // like a schema defect when the schema was correct and the CHECK was stale.
    //
    // Measured, not reasoned: a migrator-built database was probed on 2026-11-06 and the application's
    // upsert raised exactly that error. The same defect as the 43 hand-run scripts, surviving one
    // round longer because it was classified by its summary line rather than by what it executes.
    name: 'outreach partner scope',
    required: true,
    usesOwnPool: true,
    run: () => runScript('scripts/migrate-outreach-partner-scope.js'),
  },
  { name: 'sitenex phase3', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-sitenex-phase3.js') },
  { name: 'sitenex contract sends', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-sitenex-contract-sends.js') },
  { name: 'sitenex intake links', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-sitenex-intake-links.js') },

  // ── FIVE COLUMN-ONLY MIGRATIONS THAT WERE IN NO CHAIN AND ON NO EXCLUSION LIST ──────────────────
  //
  // Found on 2026-11-07 by scripts/check-behavioral-regression.js, which boots the real server and
  // writes through the real API. The first granted outreach write returned 500:
  //
  //     {"error":"column \"channel\" of relation \"outreach\" does not exist"}
  //
  // src/lib/outreach/index.js writes outreach.channel on every status change. Production has the
  // column, because somebody ran migrate-outreach-vocabulary.js there by hand. A database built by
  // this migrator did not, so outreach was broken on every fresh deployment — the SECOND instance of
  // that defect in two days, after outreach.partner_id (ENG-004).
  //
  // WHY NEITHER CHECKER CAUGHT IT. check-migration-coverage.js asserts that every table a migration
  // script CREATES is created by the migrator. These five create no tables; they only ADD COLUMN. So
  // they were not in the chain, not excluded, and not enumerated — invisible by construction. The
  // coverage checker now fails on any migrate-*.js that is in neither list, whatever it changes.
  //
  // Placed here, as a group, because every table they alter exists by this point. They are all
  // ADD COLUMN IF NOT EXISTS / CREATE INDEX IF NOT EXISTS, so each is a no-op where it has already
  // been applied — which is every one of them on production.
  {
    // outreach.channel + outreach_events.channel — written by src/lib/outreach/index.js on every
    // status change. Its absence 500s the route.
    name: 'outreach vocabulary (channel)',
    required: true,
    usesOwnPool: true,
    run: () => runScript('scripts/migrate-outreach-vocabulary.js'),
  },
  {
    // users.invited_partner_id — chosen when an invite is sent, copied to users.partner_id on accept.
    name: 'partner invite column',
    required: true,
    usesOwnPool: true,
    run: () => runScript('scripts/migrate-partner-invite.js'),
  },
  {
    // prospects.country, prospects.source_partner_id, sitenex_contracts.region
    name: 'partner book country/region',
    required: true,
    usesOwnPool: true,
    run: () => runScript('scripts/migrate-partner-book-country-region.js'),
  },
  {
    // sitenex_deals.status_changed_at — the stage clock the deal board reads.
    name: 'sitenex stage clock',
    required: true,
    usesOwnPool: true,
    run: () => runScript('scripts/migrate-sitenex-stage-clock.js'),
  },
  {
    // cphi_exhibitor_matches.entity_note
    name: 'cphi entity note',
    required: true,
    usesOwnPool: true,
    run: () => runScript('scripts/migrate-cphi-entity-note.js'),
  },
  { name: 'connectors', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-connectors.js', { args: ['--apply'] }) },
  { name: 'intake', required: true, usesOwnPool: true, run: () => runScript('scripts/migrate-intake.js', { args: ['--apply'] }) },

  // ── PRPA ────────────────────────────────────────────────────────────────────
  // These were never in the boot chain: they were applied by hand on a disposable cluster, which is
  // why the tracker worked in a demonstration and did not exist in any deployable database.
  {
    // The research spine: `solicitations` and `verified_capabilities` live here, and the intake
    // schema's preconditions require both. Also absent from the boot chain — so on a fresh database
    // the PRPA schema could not have applied at all, and the capability registry the whole product
    // reasons from would not have existed. Found by running the migrator against an empty cluster,
    // which is the only place that gap was ever going to show.
    name: 'connectors / research spine',
    required: true,
    run: (q) => require('./connectors/schema').migrateConnectors(q),
  },
  {
    // AFTER connectors, because it widens the `kind` CHECK on verified_capabilities (2 kinds → 7,
    // adding certification, regulatory_authorization, equipment, service_capability and
    // quality_system) and its own preconditions require that table to exist. Ordered first, it
    // refused with "1 precondition(s) failed. NOTHING WAS WRITTEN."
    //
    // This step had been a silent no-op, so the widened kinds were never applied — which is why a
    // demo fixture using 'service_capability' was rejected by the database earlier in this session.
    // The fixture was right; the schema was incomplete.
    name: 'registrations',
    required: true,
    usesOwnPool: true,
    run: () => runScript('scripts/migrate-registrations.js', { args: ['--apply'] }),
  },
  {
    // EstateNex Phase 1 data foundation (Founder Directive 001 §6): sources, provisional property
    // identity, facts with provenance, auctions, listings, comps, valuations, deals with approval and
    // jurisdiction gates enforced by trigger, append-only history and audit. Seeds Illinois gates
    // (outreach and assignment DISABLED) and the source registry (every source collection-disabled)
    // with ON CONFLICT DO NOTHING, so a re-run never overwrites a decision made since.
    name: 'EstateNex data foundation (v1)',
    required: true,
    run: (q) => applyVersioned(q, require('./estatenex/schema')),
  },
  {
    // EstateNex early acquisition (Founder Directive 004): parties, restricted contacts with
    // provenance, append-only suppressions, an outreach log whose trigger refuses outbound contact
    // unless every gate is open, foreclosure cases, distress signals, append-only offer analyses and
    // compliance reviews, and the deal rule that Outreach Approved needs a passing review (with
    // counsel's reference where there is any foreclosure signal). Seeds early-distress sources,
    // none enabled, ON CONFLICT DO NOTHING.
    name: 'EstateNex early acquisition (v1)',
    required: true,
    run: (q) => applyVersioned(q, require('./estatenex/acquisition-schema')),
  },
  {
    // EstateNex pilot (Founder Directive 005): delegated, revocable, logged contact access with a
    // compliance approval reference and an expiry; registers the Directive 005 sources, none enabled.
    name: 'EstateNex pilot (v1)',
    required: true,
    run: (q) => applyVersioned(q, require('./estatenex/pilot-schema')),
  },
  {
    // EstateNex acquisition readiness (Founder Directive 006): evidence documents stored with their
    // hash; ownership verified only from an uploaded recorded deed or title commitment, reviewed by a
    // second person (a transfer number alone verifies nothing); comparable and valuation reviews;
    // renovation scopes; scoring weights that total 100; a jurisdiction registry that cannot activate
    // a state without a legal approval reference; the daily-cycle run log. All append-only.
    // Since 14 Dec 2026 this step also applies the EstateNex operations module (judicial-sale acquisition,
    // partner engagements, research review, renovation, the investment ledger, resale). It is folded in here,
    // not added as a step of its own, so the chain's step count and names are unchanged; every statement is
    // idempotent and additive, and the module's precondition is this step's own readiness schema.
    name: 'EstateNex acquisition readiness (v1)',
    required: true,
    run: async (q) => {
      const r = await applyVersioned(q, require('./estatenex/readiness-schema'));
      const o = await applyVersioned(q, require('./estatenex/operations-schema'));
      return { version: `${r.version} + ${o.version}`, statements: r.statements + o.statements, tables: [...r.tables, ...o.tables] };
    },
  },
  {
    name: 'PRPA intake schema (v3)',
    required: true,
    run: (q) => applyVersioned(q, require('./office/intake-schema')),
  },
  {
    name: 'PRPA opportunity schema (v4)',
    required: true,
    run: (q) => applyVersioned(q, require('./office/opportunity-schema')),
  },
  {
    name: 'PRPA audit history (v5)',
    required: true,
    run: (q) => applyVersioned(q, require('./office/opportunity-audit-schema')),
  },
  {
    // Stage 8 of the owner's workflow — supplier quotation recording — which did not exist. The
    // commercial-terms route already REFUSED terms carrying no `supplier_quote_ref`, and then
    // accepted any non-empty string: the reference pointed at nothing, so nobody could check that
    // the quotation it named had ever been received. A required field standing in for the evidence.
    //
    // Runs AFTER the v4 opportunity schema: the tenant FK is MATCH FULL on
    // federal_opportunities(id, company_id), and the module declares that as a precondition so a
    // mis-ordering says so rather than surfacing as a bare missing-relation error.
    name: 'federal supplier quotations (v6)',
    required: true,
    run: (q) => applyVersioned(q, require('./office/quotation-schema')),
  },
  {
    // Persistent federal RFQ letters and their communication history (owner directive 2026-12-06,
    // 15:59, item 1). The "RFQs awaiting approval" panel had no source: a federal supplier letter
    // was a rendered markdown document rather than a row, so the INTEK letter could sit prepared,
    // signed and unsent while the dashboard had no way to show it — and a panel reading zero there
    // would have been worse than no panel, because zero reads as "nothing is waiting".
    //
    // Same ordering requirement as the quotations step above: the tenant FK is MATCH FULL on
    // federal_opportunities(id, company_id), declared as a precondition so a mis-ordering reports
    // itself rather than surfacing as a bare missing-relation error.
    name: 'federal RFQ letters (v1)',
    required: true,
    run: (q) => applyVersioned(q, require('./office/rfq-letter-schema')),
  },
  {
    // Company-scoped authorized signatory for governed supplier RFQs (owner policy 2026-12-05).
    // Replaces role-ladder selection — procurement_director -> procurement_team -> any active
    // admin/super_admin — with a recorded authorization that carries a company on it. The table is
    // INERT until a row exists: until one does, the renderer REFUSES rather than falling back, so
    // applying this migration cannot by itself change who signs anything.
    name: 'company authorized signatory (v1)',
    required: true,
    run: (q) => applyVersioned(q, require('./office/signatory-schema')),
  },
  {
    // Inquiry triage idempotency and its single-runner lease (4 Dec 2026 hotfix,
    // docs/AI_COST_AUDIT_2026-12-04.md). Registered here so the tables come from the migrator like
    // every other table (ENG-003), not from the application at runtime.
    name: 'inquiry triage claims + job leases',
    required: true,
    run: (q) => q(require('./agents/triage-ledger').DDL),
  },
  {
    // Per-agent daily LLM budgets with atomic reservations (src/lib/llm-budget.js). The table is
    // inert until LLM_BUDGET_MODE is set to shadow or enforce.
    name: 'llm budget days',
    required: true,
    run: (q) => q(require('./llm-budget').DDL),
  },
  {
    // Exact per-draft inventory for the owner-approved clean-up of the 4 Dec triage self-loop
    // drafts (src/lib/agents/draft-cleanup.js). Inert: only scripts/inventory-draft-ids.js writes it.
    name: 'gmail draft inventory',
    required: true,
    run: (q) => q(require('./agents/draft-cleanup').DDL),
  },
  {
    // C13: per-job heartbeats and the alert-delivery log read by the watchdog (src/lib/heartbeats.js).
    name: 'job heartbeats + alert deliveries',
    required: true,
    run: (q) => q(require('./heartbeats').DDL),
  },
  {
    // Owner-approved Gmail clean-up: encrypted archive (immutable; purge only with an owner
    // approval after 90 days), per-draft progress, append-only action log, purge approvals
    // (src/lib/agents/draft-archive.js). Inert until scripts/draft-cleanup-run.js is run by hand.
    name: 'gmail draft archive + cleanup progress',
    required: true,
    run: (q) => q(require('./agents/draft-archive').DDL),
  },

  // ── CLOUD OFFICE PHASE B (owner authorization 2026-12-09 §2) ───────────────
  //
  // Eleven new tables across four modules. Registered here, not applied at runtime, for the same
  // reason as every step above (ENG-003): a table the application creates for itself needs the
  // application to hold DDL.
  //
  // ADDITIVE, AND MEASURED AS SUCH. Every statement in all four DDL lists touches only these
  // eleven tables; the only existing object any of them names is companies(id), as a foreign key.
  // No ALTER, no DROP and no rename reaches a table that already carries production data.
  //
  // Each list re-runs on every migration, so each is idempotent: CREATE ... IF NOT EXISTS
  // throughout, and the six statements that cannot carry IF NOT EXISTS — one widened CHECK
  // constraint and five append-only triggers — are each preceded by their own DROP ... IF EXISTS.
  //
  // APPLYING THESE CANNOT CHANGE BEHAVIOUR. All four modules ship inert: a policy authorizes
  // nothing until a founder enacts it through an approved approval, a campaign sends nothing until
  // it is active, and the registry and the lifecycle links are records of work rather than
  // permission to do any. The tables exist so the surfaces above them have somewhere to write.
  {
    name: 'office autonomy policies',
    required: true,
    run: (q) => require('./office/autonomy-policy').migrateAutonomyPolicy({ query: q }),
  },
  {
    name: 'office agent sessions + work claims',
    required: true,
    run: (q) => require('./office/agent-registry').migrateAgentRegistry({ query: q }),
  },
  {
    name: 'office campaigns',
    required: true,
    run: (q) => require('./office/campaign').migrateCampaigns({ query: q }),
  },
  {
    name: 'office commercial records (invoice, payment, fulfillment)',
    required: true,
    // BEFORE the lifecycle links, because the links table's CHECK names every record table it will
    // accept, and a stage registered against a table that does not exist yet would make the
    // constraint reference a missing relation on a fresh database.
    run: (q) => require('./office/commercial-records').migrateCommercialRecords(q),
  },
  {
    name: 'office financial ownership (agent mapping, reconciliation tasks)',
    required: true,
    // AFTER the commercial records, because fulfillmentAllowed() asks commercial-chain for an
    // order's balance, and before anything that would ship: a reconciliation task is what stops
    // goods leaving against an order whose money was never recorded.
    run: (q) => require('./office/financial-ownership').migrateFinancialOwnership(q),
  },
  {
    name: 'office commercial lifecycle links',
    required: true,
    run: (q) => require('./office/commercial-lifecycle').migrateCommercialLifecycle({ query: q }),
  },

  // ── THE iMac WORKER SURFACE (owner decision 2026-12-16, selective integration) ─────────────────
  //
  // Eleven tables across three modules, plus three columns and three triggers on tables that
  // already exist. Registered here for the same reason as everything above (ENG-003): the
  // application must not hold DDL, so a table the worker surface needs comes from the migrator.
  //
  // ADDITIVE, AND MEASURED AS SUCH rather than asserted. Every statement in the three registered DDL
  // lists is CREATE TABLE / CREATE INDEX IF NOT EXISTS — 17 of them (identity 5, tasks 6, m76 6),
  // zero DROP, zero ALTER COLUMN, zero ALTER TYPE, zero DELETE. (The four modules together hold 21;
  // the other four statements are dev-operators, which is not registered here — see the note at the
  // end of this block.) The only objects these steps touch that ALREADY carry production data are
  // named here so nobody has to discover them:
  //
  //   · companies      — ADD COLUMN IF NOT EXISTS is_synthetic BOOLEAN NOT NULL DEFAULT false.
  //                      The default is the safe one: every existing company is NOT synthetic, so a
  //                      restricted worker is handed nothing until somebody deliberately says
  //                      otherwise through setCompanySynthetic against a database.
  //   · agent_runs     — CREATE INDEX IF NOT EXISTS idx_agent_runs_worker_live, a partial index over
  //                      columns it already has. No lease table of its own: a lease IS an agent_runs
  //                      row (see task-schema.js).
  //
  // The three DROP TRIGGER IF EXISTS statements in the guard and immutability installers are the
  // repo's existing idempotency idiom for triggers — each is immediately followed by its CREATE
  // TRIGGER, exactly as the Phase B block above describes for its five append-only triggers.
  //
  // THE GUARD COVERS ONE TABLE HERE, NOT TWO, and it is worth writing down because the code reads
  // otherwise. `active-company-guard.GUARDED_TABLES` is ['worker_tasks', 'office_plans'], but
  // NOTHING IN THIS REPOSITORY CREATES office_plans — measured, not assumed: no CREATE TABLE for it
  // exists in src/, and after migrateOffice + migrateWorkerTasks on a disposable cluster the only
  // active-company trigger present was trg_worker_tasks_company_active. office_plans belongs to the
  // divergent branch's office module, which is deliberately NOT part of this selective integration.
  // The installer asks `to_regclass` per table, so the absent one is skipped silently and no error
  // is raised — which is exactly why this would otherwise go unnoticed. Nothing in this release
  // gains a trigger on a table that already carries production data.
  //
  // Measured on a disposable cluster, 2026-12-16, by applying run ledger + office kernel + these
  // three steps and enumerating: 9 tables present, 3 columns present with the defaults above, and
  // 3 triggers — two write-once grant triggers on worker_identities and one on worker_tasks.
  //
  // ORDER WITHIN THE GROUP IS LOAD-BEARING, and not for the usual reason. `installSyntheticIsolation`
  // is a both-ends installer: it adds `synthetic_only` to worker_identities and
  // worker_enrollment_tokens only if those tables exist. migrateWorkerTasks calls it too, but
  // migrateWorkerTasks does not CREATE the identity tables — so with the task step first, both calls
  // would correctly skip the identity half and the column would be silently absent. identity.js says
  // so in its own words: "the both-ends pattern working exactly as designed and simply not having
  // enough ends." Identity first.
  //
  // ORDER AGAINST THE REST OF THE CHAIN: after 'run ledger' (agent_runs, for the partial index) and
  // after 'AI office kernel (K1)' (companies, for the guard and for is_synthetic). Both are far
  // above, so this position satisfies them; it is recorded because a future reordering would not.
  //
  // APPLYING THESE CANNOT MAKE THE WORKER REACHABLE. The API is a factory that throws unless
  // WORKER_API_ENABLED === 'true', it is mounted by no process in this release, and a worker holds
  // no credential until an operator mints an enrollment token. These tables are somewhere to write.
  //
  // NOT REGISTERED HERE, DELIBERATELY: dev-operators-schema.js. Its own header explains that it
  // exists because the isolated DEVELOPMENT database has no `users` table to authorize an operator
  // against — "Preserve the absence of production business tables, including `users`." Production
  // has `users`, so the authenticated enrollment path works there without it, and creating a
  // parallel operator registry in production would add a second authorization surface for no gain.
  // It belongs to the development migrator.
  {
    name: 'worker machine identity',
    required: true,
    run: (q) => require('./worker/identity').migrateWorkerIdentity(q),
  },
  {
    // AFTER identity, per the both-ends note above. Brings the active-company guard and the
    // synthetic-isolation columns with it; both are idempotent and to_regclass-guarded.
    name: 'worker task queue (leases are agent_runs rows)',
    required: true,
    run: (q) => require('./worker/leases').migrateWorkerTasks(q),
  },
  {
    // The M7.6 pilot's four tables. Removable in one step by design (its own ROLLBACK), and inert:
    // it holds no credentials, no destinations and no recipients, so it cannot address anything.
    name: 'm76 pilot (goals, plans, steps, reports)',
    required: true,
    run: (q) => require('./m76/schema').migrate({ query: q }),
  },
  {
    // ── PERSISTENT AGENT MEMORY ───────────────────────────────────────────
    //
    // `agent_memory`. The module was ported with the worker surface and authorized for reuse on
    // 2026-12-09, and until this step it was DORMANT: nothing created its table, so nothing could
    // write or read it. The office schema has no memory of its own, so "persistent memory" did not
    // exist on this branch in any form.
    //
    // It is part of the acceptance chain — execution, outcome, persistent memory, next task — so a
    // worker that reports an outcome nothing remembers breaks the chain one link before the end.
    //
    // AFTER the office kernel, because its DDL references `companies` and treats 42P01 as fatal
    // rather than ignorable: a missing dependency here is a real failure, not an idempotent re-run.
    name: 'persistent agent memory',
    required: true,
    run: (q) => require('./office/memory').migrateMemory(q),
  },

  {
    // Storefront enquiry delivery, exactly-once (founder directive 2026-12-14 §2, a limited
    // exception to the release freeze). ADDITIVE: one nullable column and one PARTIAL unique index
    // on (source, external_ref); every existing row keeps NULL and the index ignores it.
    name: 'inquiry external reference (storefront dedupe)',
    required: true,
    run: (q) => q(require('./agents/inquiry-agent').EXTERNAL_REF_DDL),
  },

  {
    // LAST on purpose, and it stays last through every merge. This creates the table boot reads to
    // decide whether a build may run, and the row recording a release is written only after every
    // step above has succeeded. Creating it last keeps the sequence honest: the evidence cannot
    // exist before the work it describes.
    //
    // TWO MERGES IN A ROW HAVE LANDED IN THIS SLOT, AND THE RULE HELD BOTH TIMES. PR #11 appended
    // the heartbeats step here; PR #12 appended the gmail archive. Keeping only one side would have
    // lost a table outright, and putting either below the ledger would have written the evidence
    // before the work. The instruction in this comment — ANYTHING ADDED LATER GOES ABOVE THIS
    // BLOCK — is what resolved both, which is why it is phrased as an instruction to the next
    // person rather than as an explanation of a past decision.
    //
    // Its second statement re-applies the runtime REVOKE on every migration, because
    // prod-roles.sql re-grants on ALL TABLES and ALTER DEFAULT PRIVILEGES would otherwise hand
    // the application INSERT on the very table that authorises it to run.
    name: 'release ledger',
    required: true,
    run: (q) => require('./release-ledger').ensureReleaseLedger(q),
  },
  {
    // QUOTATION -> ORDER LINEAGE. Additive only: two nullable columns on
    // orders, a NOT VALID foreign key so existing rows are never re-checked,
    // two indexes, one partial unique index, and the quote_dispatches table.
    // No backfill — a historical order keeps NULL, which reads as unknown,
    // which is true.
    //
    // Required: once inquiry-agent writes the lineage, a database without these
    // columns would fail every order insert. The two must move together.
    name: 'quotation-order lineage',
    required: true,
    run: (q) => require('./commercial/lineage').migrateLineage(q),
  },

  {
    // ── THE SUPERVISED GRANT TABLE ───────────────────────────────────────────
    //
    // Until now this table was created by the tests calling
    // migrateSupervisedGrants() by hand, which is not a migration: it means a
    // deployed database would not have the table, and the route — unmounted
    // today — would 500 the moment anyone mounted it.
    //
    // Additive and idempotent: CREATE TABLE IF NOT EXISTS plus ADD COLUMN IF
    // NOT EXISTS for the two-party columns, so it is safe on a fresh database
    // and on one that already has the single-party shape from the test runs.
    //
    // NOT required. The table backs a path that is deliberately unreachable, so
    // a failure here must not stop a deploy that has nothing to do with it.
    // When the route is mounted, this flips to required in the same change.
    name: 'supervised inquiry grants',
    required: false,
    run: (q) => require('./office/supervised-inquiry').migrateSupervisedGrants(q),
  },
];

// Seeds are DML, not DDL — an application role could run them. They are here because they belong
// to provisioning rather than to serving a request, and because running them on every boot was
// pointless work. Not required: a failed seed leaves the application correct but emptier, and
// taking a deploy down over a supplier list would be the wrong trade.
const SEED_STEPS = [
  { name: 'supplier seed', required: false, run: () => require('./agents/procurement-agent').seedSupplierDatabase() },
  { name: 'patent-watch seed', required: false, run: () => require('./agents/research-agent').seedPatentWatch() },
  { name: 'molecule pricing seed', required: false, run: () => require('./agents/inquiry-agent').seedMoleculePricing() },
];

/**
 * Apply a versioned schema module: check its preconditions, then run its DDL in order.
 *
 * The preconditions exist because these modules are additive to one another — v5's foreign key
 * needs v4's table. Checking first turns "column does not exist" forty statements in into one
 * legible sentence before anything is written.
 */
async function applyVersioned(q, mod) {
  for (const p of (mod.PRECONDITIONS || [])) {
    // Two shapes exist in the repo and both are legitimate. The intake (v3) and opportunity (v4)
    // modules declare `{ name, what, table }` — a table that must already exist. The audit module
    // (v5) declares `{ name, sql, detail }` for a condition a table name cannot express. Handling
    // only one of them is how this first failed: `q(undefined)` reads as
    // "Client was passed a null or undefined query", which says nothing about preconditions.
    let ok; let describe;
    if (p.sql) {
      const r = await q(p.sql);
      ok = r.rows.length && (r.rows[0].ok === true || r.rows[0].ok === 't');
      describe = p.detail || p.what || p.sql;
    } else if (p.table) {
      const r = await q(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${p.table}`]);
      ok = r.rows[0] && r.rows[0].ok === true;
      describe = p.what || `table ${p.table} must exist`;
    } else {
      throw new Error(`precondition ${p.name} of ${mod.VERSION} declares neither sql nor table`);
    }
    if (!ok) throw new Error(`precondition failed for ${mod.VERSION}: ${p.name} — ${describe}`);
  }
  for (const stmt of mod.DDL) await q(stmt);
  return { version: mod.VERSION, statements: mod.DDL.length, tables: mod.CREATED_TABLES || [] };
}

/**
 * Seed the company row PRPA is welded to. Idempotent.
 *
 * Every kernel table carries company_id, so without this row the tracker has nothing to attach to
 * and every endpoint returns 503. It is part of provisioning, not of a request.
 */
async function ensureCompany(q, slug = process.env.PRPA_COMPANY_SLUG || 'abiozen') {
  // The column is display_name, not name (src/lib/office/schema.js). Aliased on the way out so the
  // callers that read `.name` keep working without each of them having to know that.
  const existing = await q(
    `SELECT id, slug, display_name AS name, status FROM companies WHERE slug = $1`, [slug]);
  if (existing.rows.length) {
    if (existing.rows[0].status !== 'active') {
      throw new Error(`company "${slug}" exists but its status is "${existing.rows[0].status}", not active`);
    }
    return { created: false, company: existing.rows[0] };
  }
  const displayName = slug === 'abiozen' ? 'Abiozen LLC' : slug;
  const r = await q(
    `INSERT INTO companies (id, slug, display_name, status) VALUES ($1, $2, $3, 'active')
     ON CONFLICT (slug) DO UPDATE SET display_name = EXCLUDED.display_name
     RETURNING id, slug, display_name AS name, status`,
    [`co-${slug}`, slug, displayName]);
  return { created: true, company: r.rows[0] };
}

// ── THE MIGRATION LEDGER ─────────────────────────────────────────────────────
//
// Three scripts READ `schema_migrations` and report "ABSENT (no runner has applied anything here)".
// Nothing has ever created it. So the question "which migrations has this database had?" had no
// answer anywhere — not in the database, not in a file, not in a deploy log. For 43 hand-run
// scripts against a live production database, that is the whole problem in one sentence.
//
// This creates it and records every step the migrator runs. It is append-mostly: a re-run updates
// the row's applied_at, because these steps are idempotent and re-running them is normal.
const LEDGER_DDL = [
  `CREATE TABLE IF NOT EXISTS schema_migrations (
     version      TEXT PRIMARY KEY,
     applied_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     applied_by   TEXT NOT NULL,
     ms           INTEGER,
     detail       TEXT
   )`,
  // PRODUCTION HAD AN OLDER SHAPE. Before this runner existed, three hand-run scripts created
  // schema_migrations as (version, applied_at, applied_by) and recorded their own versions
  // ('2026-11-05.connectors.v1' and friends). CREATE TABLE IF NOT EXISTS is a no-op against that
  // table, so every ledger write here failed on the missing `ms` column — on 2026-12-04, once per
  // step. The migration itself was unaffected; its record was lost. Each ALTER below is additive,
  // nullable or defaulted, and IF NOT EXISTS: a no-op on the new shape, a repair on the old one.
  `ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS applied_by TEXT`,
  `ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS ms INTEGER`,
  `ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS detail TEXT`,
  // HISTORY, NOT JUST THE LATEST RUN. Steps are idempotent and re-run on every migrate, and the
  // upsert below moves applied_at each time. Without these two, "when was this first applied?"
  // was overwritten by every routine run. Backfilled from applied_at, which for rows written
  // before this change IS the first application.
  `ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS first_applied_at TIMESTAMPTZ`,
  `UPDATE schema_migrations SET first_applied_at = applied_at WHERE first_applied_at IS NULL`,
  `ALTER TABLE schema_migrations ALTER COLUMN first_applied_at SET DEFAULT NOW()`,
  `ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS run_count INTEGER NOT NULL DEFAULT 1`,
];

async function ensureLedger(q) {
  for (const stmt of LEDGER_DDL) await q(stmt);
}

async function recordInLedger(q, { version, ms, detail }) {
  // Never fatal: a ledger write that fails must not fail the migration it is describing. But it is
  // reported, because a silent ledger is the state this is meant to end.
  try {
    await q(
      `INSERT INTO schema_migrations (version, applied_by, ms, detail, first_applied_at, run_count)
       VALUES ($1, $2, $3, $4, NOW(), 1)
       ON CONFLICT (version) DO UPDATE
         SET applied_at = NOW(), applied_by = EXCLUDED.applied_by,
             ms = EXCLUDED.ms, detail = EXCLUDED.detail,
             first_applied_at = COALESCE(schema_migrations.first_applied_at, schema_migrations.applied_at),
             run_count = schema_migrations.run_count + 1`,
      [version, process.env.USER || process.env.LOGNAME || 'migrator', ms, detail || null]);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * Run everything.
 *
 * @param {function} q           a query function, from a connection holding DDL privileges
 * @param {object}   opts
 * @param {boolean}  opts.seeds  run the seed steps (default true)
 * @param {function} opts.log    line logger
 * @returns {{ok: boolean, steps: Array, failed: Array}}
 */
async function runAll(q, opts = {}) {
  const log = opts.log || (() => {});
  const seeds = opts.seeds !== false;
  const steps = [];
  const failed = [];

  // The ledger before anything else, so every step below can be recorded as it lands.
  let ledger = true;
  try { await ensureLedger(q); log('  ok    migration ledger (schema_migrations)'); } catch (e) {
    ledger = false;
    log(`  warn  the migration ledger could not be created — steps will not be recorded: ${e.message}`);
  }

  const all = seeds ? SCHEMA_STEPS.concat(SEED_STEPS) : SCHEMA_STEPS;
  for (const step of all) {
    const t0 = Date.now();
    try {
      // A step may declare `when`: a read-only predicate deciding whether it applies to THIS
      // database. Used for the one step in the chain that is genuinely not re-runnable.
      if (step.when) {
        const applies = await step.when(q);
        if (!applies) {
          steps.push({ name: step.name, ok: true, skipped: true, ms: 0, result: 'already applied' });
          log(`  --    ${step.name}  — already applied, skipped`);
          continue;
        }
      }
      const result = await step.run(q);
      const ms = Date.now() - t0;
      steps.push({ name: step.name, ok: true, ms, result: summarise(result) });
      if (ledger) {
        const rec = await recordInLedger(q, { version: step.name, ms, detail: summarise(result) });
        if (!rec.ok) log(`  warn  ledger write failed for "${step.name}": ${rec.error}`);
      }
      log(`  ok    ${step.name}${summarise(result) ? `  — ${summarise(result)}` : ''}`);
    } catch (e) {
      steps.push({ name: step.name, ok: false, ms: Date.now() - t0, error: e.message, required: step.required });
      if (step.required) {
        failed.push({ name: step.name, error: e.message });
        log(`  FAIL  ${step.name}\n        ${e.message}`);
        // Stop at the first required failure. Continuing would run ALTERs against tables the failed
        // step was supposed to create, and the second error would bury the first.
        break;
      }
      log(`  warn  ${step.name} (not required) — ${e.message}`);
    }
  }

  // The company row comes after the schema it needs, and only if the schema applied.
  if (!failed.length) {
    try {
      const c = await ensureCompany(q);
      steps.push({ name: 'company row', ok: true, result: `${c.company.slug} (${c.created ? 'created' : 'already present'})` });
      log(`  ok    company row — ${c.company.slug} (${c.created ? 'created' : 'already present'})`);
      // The discovery source registry is PER-TENANT, so it cannot be seeded by a schema step: at
      // that point no company exists, which is the comment directly above this block. Seeded here,
      // beside the company row it depends on, and the count is reported rather than assumed.
      try {
        const ds = await require('./research/discovery-sources').seedForCompany(q, c.company.id);
        steps.push({ name: 'discovery sources seeded', ok: true, result: `${ds.inserted} new, ${ds.total} total` });
        log(`  ok    discovery sources seeded — ${ds.inserted} new, ${ds.total} total`);
      } catch (e) {
        failed.push({ name: 'discovery sources seeded', error: e.message });
        log(`  FAIL  discovery sources seeded\n        ${e.message}`);
      }
    } catch (e) {
      failed.push({ name: 'company row', error: e.message });
      log(`  FAIL  company row\n        ${e.message}`);
    }
  }

  return { ok: failed.length === 0, steps, failed };
}

function summarise(r) {
  if (!r || typeof r !== 'object') return '';
  if (r.version) return `${r.version} · ${r.statements} statements`;
  if (typeof r.seeded === 'number') return `${r.seeded} added, ${r.skipped} existing`;
  if (r.table) return `${r.table}${r.appendOnly ? ' (append-only)' : ''}`;
  return '';
}

// The first schema step that actually uses the connection passed to runAll. The restricted-role
// check asserts against this rather than against step 1, because step 1 would succeed on its own
// pool and look like a privilege escape that had not happened.
const FIRST_STEP_USING_PASSED_CONNECTION = SCHEMA_STEPS.find((s) => !s.usesOwnPool).name;

module.exports = {
  runAll, applyVersioned, ensureCompany, ensureLedger, recordInLedger,
  SCHEMA_STEPS, SEED_STEPS, LEDGER_DDL,
  FIRST_STEP_USING_PASSED_CONNECTION,
};
