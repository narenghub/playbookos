// ── WHAT BOOT DOES INSTEAD OF MIGRATING ──────────────────────────────────────
//
// ENG-003. `server.js` used to apply about a dozen migrations at boot, which is why the application
// needed DDL and therefore ran as a superuser. This replaces that with a READ: are the tables the
// application needs present?
//
// Every query here is a `SELECT`. No CREATE, no ALTER, no INSERT. A role with SELECT on the
// application's tables and nothing else can run all of it — which is the whole point, and is what
// `scripts/check-startup-without-ddl.js` proves by booting it as exactly such a role.
//
// ── IT FAILS CLOSED, LOUDLY ──────────────────────────────────────────────────
//
// If the schema is missing, the application exits non-zero with the command to run. The alternative
// — start anyway and let every request 500 — is how the 2026-09-30 outage looked from the outside:
// a healthy-looking server in front of an application that could not work. `/health` returning 200
// while nothing functions is the specific failure this repository has already paid for once.
//
// ── to_regclass, NOT information_schema ──────────────────────────────────────
//
// `to_regclass('public.x')` is one call, respects search_path, and returns NULL rather than raising
// for a missing relation. An `information_schema.tables` query would also work but needs a row-count
// comparison to distinguish "absent" from "present but unreadable", and unreadable is the case that
// matters for a restricted role.

'use strict';

// Tables the application cannot serve a request without. Deliberately not "every table": a table
// used by one optional agent should not stop the server, and listing all ~60 would make this a
// second schema definition to keep in sync.
const REQUIRED_TABLES = Object.freeze([
  // auth and the shell. notifications and outreach are here because the SPA requests both on
  // EVERY page load — /api/notifications and /api/outreach/tasks — and on a freshly migrated
  // database they 500'd, because the scripts that create them were in no migration chain and were
  // run by hand. A readiness check that omits them would call that database ready.
  'users', 'activity_logs', 'notifications', 'outreach',
  // The supervised single-inquiry grant table. REQUIRED as of 2026-12-28, when the route was
  // mounted: /api/supervised-inquiry/* is now reachable, and every one of its handlers touches
  // this table on the first request. Absent, an approver's first action is a 500 — and a readiness
  // check that called that database ready would be the reason nobody noticed before they clicked.
  'inquiry_supervised_grants',
  // the office kernel every company-welded table references. `objectives` is here because
  // REQUIRED_ROWS probes a row inside it: without the table the probe raises instead of
  // answering, and a check that cannot run is not a check that passed.
  'companies', 'objectives',
  // PRPA — the product this release is for
  'federal_opportunities', 'opportunity_import_batches', 'opportunity_assessments',
  'opportunity_bid_reviews', 'opportunity_duplicate_candidates', 'opportunity_audit_events',
  'verified_capabilities',
  // inquiry_messages — added 2026-11-11 with the direction CHECK below. Without the table, that
  // constraint probe finds nothing and reports "the constraint is absent", which sends a reader
  // looking for a missing ALTER instead of a missing CREATE. It also belongs here on its own
  // merits: the inquiry agent writes to it on every message, inbound and outbound.
  'inquiry_messages',
  // v6, added 2026-12-02 AFTER this check called a database ready without them.
  //
  // They were committed, tested against a real Postgres, proven idempotent and reversible, and
  // deployed. They never reached staging's database — boot reported "schema check: ready", /health
  // answered 200 with db:"connected", and the first symptom was
  // `relation "opportunity_assignments" does not exist` at the moment a feature first touched the
  // table, which for a table nothing reads until an assignment is created could have been weeks.
  //
  // The gate was not missing. THE LIST WAS. Worth stating plainly, because the lesson is not "add
  // a readiness check" — this file already was one — it is that such a check is only ever as good
  // as its enumeration, and an enumeration maintained by hand lags the schema every time somebody
  // adds a table without opening this file. The same note sits above outreach.partner_id, one
  // release earlier, for the same reason.
  'opportunity_assignments', 'opportunity_verification_tasks',
  // The commercial lifecycle's money tables, added 2026-12-14 — and added because the paragraph
  // above happened again, to the person who wrote it. Steps 76 and 77 created all five, the tree
  // was gate-clean at 163/163, staging deployed the merge, /health answered 200 with
  // schema:"ready" — and "ready" was true of a list that had never heard of them.
  //
  // What makes these five different from "a table used by one optional agent", the exclusion this
  // list opens with: without them the application cannot record that money moved. recordPayment
  // has nowhere to write; openReconciliationTask, whose entire purpose is to make a bookkeeping
  // failure durable, fails at the same absent table and so loses the very record of the loss. The
  // chain does fail closed — fulfillmentAllowed refuses when it cannot evaluate, so nothing ships
  // unpaid — but "nothing ships, and nobody is told why" is not an operational deploy, and the
  // founder's standing instruction is that silent financial record loss is not permitted.
  //
  // Consequence, stated plainly because it is the point and not a side effect: a build carrying
  // this code will REFUSE TO BOOT against a database where the migration has not run, and the
  // previous deploy keeps serving. That is the designed behaviour — the alternative is the green
  // /health above.
  'invoices', 'payments', 'commercial_fulfillments',
  'agent_company_assignments', 'financial_reconciliation_tasks',

  // ── 2026-12-15: THE SAME LESSON, A THIRD TIME, AND THIS TIME WE CAUSED IT ──
  //
  // Standing-policy autonomy was wired into the approval path, and that wiring put these two
  // tables on the UNIVERSAL route rather than a policy-only one:
  //
  //   • office/scope.js::requestApproval now offers every new approval to the policy, which reads
  //     office_autonomy_policies on EVERY approval creation, human-approved included.
  //   • office/approval.js::release now revalidates the authorization before the claim, which reads
  //     office_autonomy_policy_events on EVERY release.
  //
  // Both reads FAIL CLOSED, correctly: "we cannot tell whether a policy authorized this" must not
  // resolve to "assume a human did". But fail-closed on a missing table means boot SUCCEEDS and
  // then every consequential release refuses — a silent, total outage of the approval path, which
  // is precisely the runtime-surprise class the required list exists to turn into a loud refusal.
  //
  // They were in NOT_REQUIRED_TABLES below, written in this file on 2026-12-14, and that statement
  // became false the moment the wiring landed. It is the money-table finding again: THE GATE WAS
  // NOT MISSING, THE LIST WAS — except the first two were inherited and this one is ours.
  //
  // SAFE TO REQUIRE: migrate-all SCHEMA_STEPS carries "office autonomy policies" with
  // required: true, and both environments have applied all 77 steps (production ledger ≥ 60,
  // RELEASE_MIGRATION_OK, boot verified ready). Promoting a table that does not exist would make
  // boot refuse, so the order matters: presence established first, promotion second.
  //
  // office_autonomy_policy_usage stays OUT, deliberately: it is claimed only once a policy covers
  // an action, so it is one step off the universal path. If usage claiming ever moves onto it,
  // this note is the precedent for promoting that one too.
  'office_autonomy_policies', 'office_autonomy_policy_events',
]);

// Tables an office migration creates that boot does NOT require — the other half of the decision.
//
// REQUIRED_TABLES opens by saying it is "deliberately not every table", which is right, but left
// the exclusion unwritten: an omitted table and an excluded one looked identical, and that is how
// the v6 pair and then the commercial five went missing with a green /health. This list is what
// makes them different. scripts/check-schema-ready-enumeration.js fails if a table an office
// migration creates appears in neither list, so a new table now forces a choice instead of
// defaulting to silence.
//
// Scoped to src/lib/office — the office kernel and commercial schema. Repo-wide the same scan finds
// 191 tables; enumerating those belongs with whoever owns them.
const NOT_REQUIRED_TABLES = Object.freeze([
  // The office kernel beyond companies/objectives. SEVERAL OF THESE ARE ARGUABLY REQUIRED —
  // office_cost_ledger carries the spend ceiling and office_approvals the approval gate, and a
  // database without either runs an agent whose expenditure cannot be recorded. They are excluded
  // here only because every write to them already fails closed (reserveCalls raises rather than
  // spending unmetered), and because promoting a table to "boot refuses without it" should follow a
  // verified check that the table is present on both databases, not an assumption made inside a
  // release candidate. That check is a release-coordinator decision, and this comment is the
  // record that it is outstanding.
  // office_budget_exceptions (B2.5a) sits with them, and its absence fails in the SAFE direction:
  // activeBudgetException throws rather than returning null, and the initiator treats an unreadable
  // exception as NOT an exception — so an objective with no finite budget is SKIPPED rather than
  // funded. A database without the table starts, serves, and initiates less work, which is the
  // direction a missing authorization record should err in.
  'office_budget_exceptions',
  'office_cost_ledger', 'office_approvals', 'office_exceptions', 'office_outcomes',
  'office_assignments', 'office_appointments', 'office_workforce', 'research_prospects',
  // Agent coordination. A missing claim table stops work being claimed; it does not stop the
  // server answering, and the shell does not read it on page load.
  'office_agent_sessions', 'office_work_claims', 'office_work_events',
  // Persistent agent memory (src/lib/office/memory.js), registered in the chain 2026-12-16. NOT
  // required to serve: nothing on the serving path reads it, and the one writer — the worker result
  // route — is deliberately non-fatal, so a database without it answers every request and records
  // every result. What is lost is the office's recollection of what was done, which is a degraded
  // capability rather than a dead server.
  //
  // Classified here rather than in REQUIRED_TABLES because the test is "can the application serve
  // without it", not "do we want it". Promoting it would make boot refuse on a database where the
  // memory step has not yet run, which is exactly the sequence a first deploy goes through.
  'agent_memory',
  // Autonomy policy. The stop controls read these, and their absence is reported by the advisory
  // rows rather than by refusing to boot — deliberately: a server that will not start cannot be
  // told to stop, so the kill switch must not depend on its own table being present.
  'office_autonomy_policy_usage',
  // Campaign machinery. External communication is held, so these are inert by design; when they
  // are activated the send path checks them itself.
  'office_campaigns', 'office_campaign_sends', 'office_campaign_events',
  'office_campaign_suppressions',
  // The lifecycle link table. commercial-lifecycle.js refuses a stage whose records are absent,
  // which is the same protection stated at the stage rather than at boot.
  'office_commercial_links',
  // Federal intake, quotation and RFQ-letter schema — one workflow each, none on the page-load
  // path, each refusing at its own entry point.
  'intake_documents', 'intake_audit', 'document_download_grants', 'document_scan_results',
  'solicitation_requirements', 'requirement_matches', 'fulfillment_authorizations',
  'federal_supplier_quotations', 'federal_rfq_letters', 'federal_rfq_letter_events',
  'company_signatories',
  // Opportunity tables past the required set: written only once a proposal or submission exists.
  'opportunity_documents', 'opportunity_proposals', 'opportunity_submissions',
]);

// Columns whose absence means a migration applied only partly — the case a table-existence check
// alone reports as healthy. `is_biddable` is the one that matters most: it is a generated column
// added by v4, and without it the review queue silently treats everything as not biddable.
const REQUIRED_COLUMNS = Object.freeze([
  ['federal_opportunities', 'is_biddable'],
  ['federal_opportunities', 'deadline_confirmed_at'],
  ['federal_opportunities', 'version_seq'],
  ['opportunity_assessments', 'evidence_basis'],
  ['verified_capabilities', 'evidence_class'],
  // outreach.partner_id — added after 2026-11-06, because this check would not have caught the
  // defect that day. migrate-outreach-partner-scope.js was not in the migrator chain, so a
  // migrator-built database had no partner_id, and src/lib/outreach/index.js upserts with
  // ON CONFLICT (entity_type, entity_id, COALESCE(partner_id, 0)) — which fails outright without it.
  //
  // The server would have started, answered /health 200 with db: connected, and failed every outreach
  // status change. That is the 2026-09-30 shape exactly: green from outside, broken in use. A boot
  // readiness check that lists only the newest release's columns will keep being surprised by the
  // one before it, so a column the application cannot run without belongs here whatever its age.
  ['outreach', 'partner_id'],
  // inquiries.external_ref — 2026-12-14. /api/inquiry/receive writes it on every storefront
  // delivery; without it (and the partial unique index created in the same migration step) every
  // storefront enquiry would 500. The storefront retries a 500, so nothing is lost, but nothing
  // arrives either.
  ['inquiries', 'external_ref'],
  // suppliers.provenance* and rfq_responses quote columns — registered here for the reason this
  // file states two notes above: "a column the application cannot run without belongs here whatever
  // its age". POST /procurement/suppliers/:id/provenance sets all four provenance columns in ONE
  // UPDATE, and POST /procurement/rfqs/:id/responses sets the seven quote columns in another, so a
  // single missing column 500s the whole route. Deploy that code against an unmigrated schema and
  // the server starts, answers /health 200 with db: connected, and every supplier vouch and every
  // quote capture fails — the 2026-09-30 shape exactly.
  //
  // It also makes release-migrate.js --compatibility-only FAIL for a build that carries these
  // columns against a database that does not, which is what that flag is for: without the entries
  // it would record a compatibility clearance for a schema that cannot serve the build.
  ['suppliers', 'provenance'],
  ['suppliers', 'provenance_evidence'],
  ['suppliers', 'provenance_set_by'],
  ['suppliers', 'provenance_set_at'],
  ['rfq_responses', 'price_amount_minor'],
  ['rfq_responses', 'price_currency'],
  ['rfq_responses', 'price_basis'],
  ['rfq_responses', 'price_pack_size'],
  ['rfq_responses', 'incoterm'],
  ['rfq_responses', 'quote_valid_until'],
  ['rfq_responses', 'quote_evidence'],
]);

// ── A CHECK CONSTRAINT IS THE THIRD WAY A MIGRATION APPLIES ONLY PARTLY ─────
//
// Tables and columns are covered above. A CHECK is neither, and this one is load-bearing: S2 makes
// every buyer-directed message wait for a human, and records the draft as
// direction='outbound_pending'. Deploy that code against an unwidened constraint and the server
// starts, answers /health 200 with db: connected, and silently fails to record a draft that an
// operator is being asked to approve.
//
// That is the shape the note above describes about outreach.partner_id — "green from outside,
// broken in use" — and the same shape as 2026-09-30. So the constraint is asserted at boot, by its
// definition rather than its existence: a constraint of the right NAME that forbids the value is
// exactly as broken as a missing one.
const REQUIRED_CHECK_VALUES = Object.freeze([
  ['inquiry_messages', 'inquiry_messages_direction_check', 'outbound_pending'],
  // The same argument as the note above, for the two constraints the commercial routes depend on.
  // A constraint of the right NAME that forbids the value is exactly as broken as a missing one:
  // recordSupplierProvenance writes 'verified_correspondence' and the quote capture writes 'per_g',
  // and against an unwidened constraint both are refused by the database while the route reports a
  // 500 that reads like a bug in the caller. Asserted by DEFINITION, not existence.
  ['suppliers', 'suppliers_provenance_check', 'verified_correspondence'],
  ['rfq_responses', 'rfq_responses_price_basis_check', 'per_g'],
]);

// ── AND A TRIGGER IS THE FOURTH ─────────────────────────────────────────────
//
// Tables, columns and CHECK constraints are covered above. A trigger is none of the three, and
// `prpa_assignment_guard_trg` is the only thing standing between an assignment row and two
// falsehoods: an assignee who is not an active user, and a due date AFTER the solicitation's
// response deadline. Both are enforced in the database rather than the application precisely
// because an assignment can be written by more than one path.
//
// Its failure mode is the quietest in the file. The FUNCTION can exist — CREATE OR REPLACE
// FUNCTION having run — while the TRIGGER is not attached, so every guard silently passes. Nothing
// errors. Rows just stop being checked, and the first evidence is an assignment due three weeks
// after the bid closed.
//
// So it is asserted by attachment, counted: zero means unguarded, and more than one means the same
// guard fires repeatedly, which is how a reversible migration becomes a duplicating one.
// scripts/migrate-opportunities.js already asserts exactly this after applying; boot did not, and a
// migration applied by hand or half-rolled-back would not have been caught.
const REQUIRED_TRIGGERS = Object.freeze([
  ['opportunity_assignments', 'prpa_assignment_guard_trg',
    'without it an assignment may name a departed user or fall due after the bid closes'],
]);

// ── AND A MISSING ROW IS THE FIFTH, AND THE ONE THIS FILE KEPT CALLING READY ──
//
// Found 2026-12-02. Staging had five unattended SAM.gov harvests at an exact three-hourly cadence
// and ZERO rows in source_sync_runs. The cause was not a table, a column, a constraint or a
// trigger. It was a MISSING ROW: `obj-abiozen-federal-contracts`, which sam-sgs-job.js and
// grants-gov-job.js both reference by literal id and which nothing in the repository creates.
//
// beginObjectiveRun therefore threw on every run, the job caught it, logged "sync record: NOT
// OPENED", and harvested anyway. sync-run.js states what that costs: "the agent_run is what
// carries the kill switch, the cost ledger and the audit trail, so a sync outside a run would be
// a sync nobody can stop." That is what had been happening — on a schedule.
//
// A schema with every table, column, constraint and trigger in place and no objective row is a
// schema this check called READY and an application that cannot record, meter or stop its own
// scheduled work. So rows that the application cannot run without are asserted here too.
//
// ── ADVISORY, NOT BOOT-BLOCKING, AND THAT DISTINCTION IS THE POINT ──────────
//
// The first version of this failed the boot. Preflight caught it: ENG-003's check — "the app
// starts and works with no superuser and no DDL" — went red, because a freshly migrated database
// has no objective and so could not start.
//
// That was the right failure. An objective carries an autonomy tier and an approval policy: it is
// a GOVERNANCE decision, not schema. Blocking the boot on it would mean a deploy fails because
// nobody has set an autonomy dial, which pushes whoever is on call to seed it blindly to get the
// server up — producing an unconsidered governance decision, which is the exact opposite of the
// control's purpose.
//
// The server can serve every page without this row. What CANNOT proceed without it is the
// harvest, and that is where the hard refusal now lives (sam-sgs-job.js openSyncRecord). So this
// list is reported — at boot, and on /health — and does not block either.
//
// Kept deliberately short. This is NOT a fixtures list and must not become one: a row belongs here
// only when its absence silently disables a control, which is the property that made this one
// invisible for as long as it was.
const ADVISORY_ROWS = Object.freeze([
  {
    table: 'objectives',
    // Same correction, and extended here rather than left as a known hole one entry above: only the
    // commercial advisory was named in the directive, but a draft federal objective disables the
    // same control for the same reason. The federal harvests catch the refusal and then run OUTSIDE
    // the run envelope — no kill switch, no quota ledger, no cost attribution — so a draft row is
    // if anything worse here than for discovery, which simply stops. Flagged for review rather than
    // changed silently.
    where: "id = 'obj-abiozen-federal-contracts' AND status = 'active'",
    because: 'both federal harvests open their agent_run against it. Without the row every '
      + 'scheduled harvest runs outside the run envelope — no kill switch, no quota ledger, no '
      + 'cost attribution — and says so in one log line nobody reads.',
    remedy: 'node scripts/seed-federal-objective.js --apply',
  },
  {
    table: 'objectives',
    // ── STATUS, NOT MERE EXISTENCE ────────────────────────────────────────
    //
    // This matched on the id alone, so a DRAFT row satisfied it. An objective that is not active is
    // deliberately not a licence to execute — `discovery-run.js` refuses against it exactly as it
    // refuses against an absent row — so the advisory fell silent at the precise moment it had
    // something to say. `seed-commercial-objective.js --apply` creates the row as a draft and
    // `--activate` is a separate step, which is the normal way to end up in that state.
    //
    // The row's own note above says an advisory belongs here "only when its absence silently
    // disables a control". A draft row disables the same control as an absent one; the probe just
    // could not tell them apart.
    where: "id = 'obj-abiozen-commercial-pipeline' AND status = 'active'",
    because: 'the commercial discovery worker opens its agent_run against it. Unlike the federal '
      + 'harvests, discovery-run.js does NOT catch that refusal — it reads no pages at all without '
      + 'a run — so the absence costs availability rather than accounting. Reported here because '
      + 'a worker that is silently doing nothing looks exactly like one with nothing to do.',
    remedy: 'node scripts/seed-commercial-objective.js --apply',
  },
]);

/**
 * Check the schema. Reads only.
 *
 * @returns {{ready: boolean, missingTables: string[], missingColumns: string[],
 *            staleConstraints: string[], error?: string}}
 */
// `release` is false for the callers that run BEFORE a release is cleared — the migrator, and the
// release job's own verification. Asking them "is this commit already cleared?" would be asking
// the question they exist to answer, and on Railway it would make every pre-deploy migration
// report a database it had just correctly migrated as not ready.
async function check(q, { release = true } = {}) {
  const missingTables = [];
  const missingColumns = [];
  const staleConstraints = [];
  const unguarded = [];
  const advisories = [];
  try {
    for (const t of REQUIRED_TABLES) {
      const r = await q(`SELECT to_regclass($1) IS NOT NULL AS present`, [`public.${t}`]);
      if (!r.rows[0] || r.rows[0].present !== true) missingTables.push(t);
    }
    // Skip the column check for a table that is absent — "is_biddable is missing" is noise when the
    // whole table is missing, and it would triple the output of a fresh database.
    for (const [t, c] of REQUIRED_COLUMNS) {
      if (missingTables.includes(t)) continue;
      const r = await q(
        `SELECT EXISTS (
           SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2
         ) AS present`, [t, c]);
      if (!r.rows[0] || r.rows[0].present !== true) missingColumns.push(`${t}.${c}`);
    }
    for (const [t, name, value] of REQUIRED_CHECK_VALUES) {
      if (missingTables.includes(t)) continue;
      // pg_get_constraintdef gives the clause as the server holds it, so this cannot be fooled by
      // a constraint that exists under the right name with the wrong predicate.
      const r = await q(
        `SELECT pg_get_constraintdef(c.oid) AS def
           FROM pg_constraint c
           JOIN pg_class rel ON rel.oid = c.conrelid
           JOIN pg_namespace n ON n.oid = rel.relnamespace
          WHERE n.nspname = 'public' AND rel.relname = $1 AND c.conname = $2`, [t, name]);
      const def = r.rows[0] && r.rows[0].def;
      if (!def) staleConstraints.push(`${t}.${name} is absent`);
      else if (!String(def).includes(value)) {
        staleConstraints.push(`${t}.${name} does not admit '${value}'`);
      }
    }
    for (const [t, name, why] of REQUIRED_TRIGGERS) {
      if (missingTables.includes(t)) continue;
      // Counted, not tested for existence. 0 means the guard is not attached and every write goes
      // unchecked; >1 means it fires more than once per row, which is how a reversible migration
      // becomes a duplicating one. Both are faults, and they are different faults.
      const r = await q(
        `SELECT COUNT(*)::int AS n
           FROM pg_trigger tg
           JOIN pg_class rel ON rel.oid = tg.tgrelid
           JOIN pg_namespace n ON n.oid = rel.relnamespace
          WHERE n.nspname = 'public' AND rel.relname = $1
            AND tg.tgname = $2 AND NOT tg.tgisinternal`, [t, name]);
      const n = (r.rows[0] && r.rows[0].n) || 0;
      if (n !== 1) {
        unguarded.push(`${t}.${name} is attached ${n} time(s), expected exactly 1 — ${why}`);
      }
    }
    for (const r of ADVISORY_ROWS) {
      if (missingTables.includes(r.table)) continue;
      // EXISTS, not a count. The question is whether the application can find the row it needs,
      // and a second row would be a different fault reported in a different place.
      const got = await q(`SELECT EXISTS (SELECT 1 FROM ${r.table} WHERE ${r.where}) AS present`);
      if (!got.rows[0] || got.rows[0].present !== true) {
        advisories.push(`${r.table} has no row where ${r.where} — ${r.because} Fix: ${r.remedy}`);
      }
    }
  } catch (e) {
    return {
      ready: false, missingTables, missingColumns, staleConstraints, unguarded, advisories,
      error: e.message,
    };
  }
  const rel = release
    ? await checkRelease(q)
    : { cleared: true, applicable: false, reason: 'release check not requested by this caller' };
  return {
    // advisories are DELIBERATELY absent from this conjunction. See the note above ADVISORY_ROWS.
    // `rel.cleared` is the release gate (ledger branch); `!unguarded.length` is the trigger check
    // (main). BOTH are required — a build can be cleared and still be missing a guard.
    ready: !missingTables.length && !missingColumns.length && !staleConstraints.length
      && !unguarded.length && rel.cleared,
    missingTables, missingColumns, staleConstraints, unguarded, advisories, release: rel,
  };
}

// ── IS THIS EXACT BUILD CLEARED TO RUN? ──────────────────────────────────────
//
// The checks above ask whether the database looks right. They cannot ask whether the migration for
// THIS release ran, because they are a hand-maintained list of tables and constraints — a release
// that adds one column nobody added to that list would pass every one of them.
//
// So boot also reads the release ledger, which answers the only question that is exact: has a
// migration job recorded success for the commit this build was made from?
//
// WHEN IT APPLIES. Only where a deployment identity exists. Off Railway — a developer's machine,
// the test harness, a scratch cluster — there is no release to clear and the gate does not apply.
// On Railway it ALWAYS applies, and a missing commit identity there is a refusal rather than a
// skip: an environment that cannot say which build it is running is exactly the case this exists
// to stop. That is the difference between fail-closed and "closed unless something is missing".
async function checkRelease(q) {
  const onRailway = !!process.env.RAILWAY_ENVIRONMENT_NAME;
  if (!onRailway) return { cleared: true, applicable: false, reason: 'not a Railway deployment' };

  const sha = process.env.RAILWAY_GIT_COMMIT_SHA || process.env.RELEASE_COMMIT_SHA || '';
  if (!sha) {
    return {
      cleared: false,
      applicable: true,
      reason: 'running on Railway with no commit identity — RAILWAY_GIT_COMMIT_SHA is unset, so '
        + 'which build this is cannot be established',
    };
  }
  const { releaseIsCleared } = require('./release-ledger');
  const verdict = await releaseIsCleared(q, sha);
  return { ...verdict, applicable: true, sha };
}

/**
 * Check, report, and exit non-zero if the schema is not ready.
 *
 * Called by server.js in place of the old migration chain. `exit` is injectable so the checker can
 * assert the failure path without killing its own process.
 */
async function assertReadyOrExit(q, { log = console.log, err = console.error, exit = process.exit } = {}) {
  const r = await check(q);
  // Advisories are printed in BOTH directions — ready or not. A warning that only appears on a
  // failing boot is a warning nobody sees on the day it starts mattering.
  for (const a of (r.advisories || [])) {
    err(`[boot] ADVISORY: ${a}`);
    err('[boot]   The server starts. The control this row governs does not.');
  }
  if (r.ready) {
    log('[boot] schema check: ready — required tables, columns, constraints and triggers all '
      + `present (no DDL executed)${(r.advisories || []).length ? ' — SEE ADVISORIES ABOVE' : ''}`);
    log('[boot] schema check: ready — required tables, columns and check constraints all present '
      + '(no DDL executed)');
    if (r.release && r.release.applicable) {
      const row = r.release.row || {};
      log(`[boot] release check: commit ${r.release.sha} cleared — ${row.kind} migration recorded `
        + `${row.migrated_at ? row.migrated_at.toISOString() : ''} by ${row.migrator}`);
    }
    return r;
  }
  err('[boot] SCHEMA NOT READY — refusing to start.');
  if (r.error) err(`[boot]   the check itself failed: ${r.error}`);
  for (const t of r.missingTables) err(`[boot]   missing table:  ${t}`);
  for (const c of r.missingColumns) err(`[boot]   missing column: ${c}`);
  // Reported in its own words. "stale constraint" and "missing column" send a reader to different
  // places, and a constraint that exists with the wrong predicate would otherwise be invisible.
  for (const c of r.staleConstraints) err(`[boot]   stale constraint: ${c}`);
  // Its own line, with its own word. "unguarded" and "missing table" send a reader to different
  // places: one needs a migration, the other needs the trigger re-attached to a table that is
  // already there and already accepting writes.
  for (const g of r.unguarded) err(`[boot]   unguarded: ${g}`);

  if (r.release && r.release.applicable && !r.release.cleared && r.release.unreadable) {
    // The refusal is the same — boot fails closed whether the answer is "no" or "I could not
    // ask" — but the INSTRUCTION must not be. Telling an operator to re-run a migration when the
    // ledger was merely unreachable sends them to fix something that was never broken.
    err(`[boot]   release UNVERIFIABLE: ${r.release.reason}`);
    err('[boot]');
    err('[boot] The ledger was not reached, so nothing is known about this build either way.');
    err('[boot] Do NOT re-run the migration on the strength of this message — check the database');
    err('[boot] connection first. The previous deployment keeps serving.');
  } else if (r.release && r.release.applicable && !r.release.cleared) {
    err(`[boot]   release NOT cleared: ${r.release.reason}`);
    err('[boot]');
    err('[boot] This build has no recorded successful migration. Run the release migration job');
    err('[boot] for this exact commit, as the migrator role:');
    err('[boot]     RELEASE_COMMIT_SHA=<this commit> node scripts/release-migrate.js --apply');
    err('[boot]');
    err('[boot] Deploying application code whose migration did not run is the failure this gate');
    err('[boot] exists to prevent. The previous deployment keeps serving.');
  }
  err('[boot]');
  err('[boot] Migrations are no longer run at boot (ENG-003). Run them as the migrator role:');
  err('[boot]     node scripts/migrate.js');
  err('[boot]');
  err('[boot] Starting without the schema would give a server that answers /health with 200 while');
  err('[boot] every request fails — which is what the 2026-09-30 outage looked like from outside.');
  exit(1);
  return r;
}

// `checkRelease` is exported so a SECOND entry point can reuse this clearance rule rather than
// restate it. scripts/worker-api-server.js runs in its own process and needs the same answer, and
// the thing that must not be duplicated is the IDENTITY rule: on Railway, with no commit identity,
// the verdict is refusal — a copy of that logic is a second place for it to drift out of agreement
// with this one. Reading it needs SELECT on release_migrations and nothing more, so an entry point
// that holds no migration credential can still ask.
module.exports = { check, checkRelease, assertReadyOrExit, REQUIRED_TABLES, NOT_REQUIRED_TABLES,
  REQUIRED_COLUMNS, REQUIRED_CHECK_VALUES, REQUIRED_TRIGGERS, ADVISORY_ROWS };
