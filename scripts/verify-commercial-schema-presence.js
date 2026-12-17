#!/usr/bin/env node
'use strict';

// Does THIS database actually have the commercial lifecycle's tables? Asked of the database
// directly, and answered with an exit status.
//
// WHY A SEPARATE SCRIPT, when `migrate.js --check` already reports "schema ready".
//
// On 2026-12-14 that check was run against a live database and printed `schema ready: YES`. The
// five tables the commercial lifecycle cannot record money without — invoices, payments,
// commercial_fulfillments, agent_company_assignments, financial_reconciliation_tasks — were NOT in
// that build's REQUIRED_TABLES. So "ready" was a true statement about the list and said nothing
// whatever about the tables anyone wanted to know about. The same shape as 2026-12-02, which
// schema-ready.js records in capitals: "The gate was not missing. THE LIST WAS."
//
// This script does not consult a list of what ought to be required. It names the tables and asks
// information_schema whether they are there. A readiness check can be out of date with the schema;
// `SELECT ... FROM information_schema.tables` cannot.
//
// AND IT ANSWERS THE OTHER HALF. `railway ssh` exits 0 when it has no SSH key and has done nothing
// at all — it prints "No SSH keys found" and reports success. So a migration driven by
// `railway ssh … && <next>` can silently skip the migration and proceed. The protection against
// that is not a more careful chain, it is a verdict that comes from the database rather than from
// the transport: run this afterwards, on its own line, and read ITS exit status.
//
//   railway ssh --service playbookos --environment staging \
//     'node /app/scripts/verify-commercial-schema-presence.js'
//   echo $?            # 0 = the money tables are present. Anything else = they are not.
//
// It prints the deployed commit, so the answer is keyed to a release rather than to a moment, and
// the database name — never a credential, never a connection string.

const { query } = require('../src/lib/db');

// Without these the application cannot record that money moved: recordPayment has nowhere to
// write, and openReconciliationTask — whose entire purpose is to make a bookkeeping failure
// durable — fails at the same absent table and so loses the record of the loss.
const MONEY_TABLES = [
  'invoices',
  'payments',
  'commercial_fulfillments',
  'agent_company_assignments',
  'financial_reconciliation_tasks',
];

// Reported, not required. These two carry the spend ceiling and the approval gate, and whether they
// should join REQUIRED_TABLES is an open decision that wants evidence from BOTH databases before it
// is made — promoting a table to "boot refuses without it" on an assumption is how a safety check
// becomes an outage.
const CONTROL_TABLES = ['office_cost_ledger', 'office_approvals'];

// ── THE STANDING-POLICY TABLES, ASSERTED RATHER THAN REPORTED ───────────────
//
// Added 2026-12-15, when standing-policy autonomy was wired into the approval path and put these
// two on the UNIVERSAL route: `listPolicies` runs on every approval creation and the authorization
// provenance is read on every release, human-approved included. Both reads fail closed, correctly —
// so if either table is absent, boot succeeds and then EVERY consequential release refuses. They
// were promoted into schema-ready's REQUIRED_TABLES in the same change, which is what makes that
// failure loud at boot instead of silent at run time.
//
// ASSERTED, not merely reported, for exactly that reason: a required table whose absence stops all
// releases is not an open question the way office_cost_ledger still is.
//
// office_autonomy_policy_usage is REPORTED only. A unit is claimed just once a policy covers an
// action, so it is one step off the universal path — the same reasoning that kept it out of
// REQUIRED_TABLES.
const POLICY_TABLES = ['office_autonomy_policies', 'office_autonomy_policy_events'];
const POLICY_REPORTED = ['office_autonomy_policy_usage'];

// ── THE CAMPAIGN TABLES, REPORTED BECAUSE READINESS DOES NOT COVER THEM ──────
//
// The founder's limits — 20 total, 5/day, 2 touches per recipient, a 14-day window — are enforced
// in campaign.js, and enforced properly: the three sequence numbers are computed inside the single
// claiming statement and each is UNIQUE, so two concurrent sends cannot both take the last slot.
//
// But all four tables sit in NOT_REQUIRED_TABLES, so boot does NOT refuse when they are missing
// and `/health` still answers `schema: ready`. That is the trap worth naming: a green readiness
// check on an environment with no office_campaign_sends proves the caps are enforceable there, and
// it proves nothing of the kind — the enforcing read would fail, and a cap that cannot be
// evaluated is not a cap. campaign.js knows this and returns send_history_unreadable rather than
// sending, so the failure is safe; it is simply invisible to readiness.
//
// REPORTED rather than ASSERTED: their absence stops the campaign, not the application, and this
// script is also run on environments where no campaign has ever been created. The report states
// plainly what their absence means.
const CAMPAIGN_TABLES = [
  'office_campaigns', 'office_campaign_sends', 'office_campaign_events',
  'office_campaign_suppressions',
];

// ASSERTED = the money tables plus the two standing-policy tables promoted into REQUIRED_TABLES on
// 2026-12-15. Both groups share one exit status because both stop the system when absent: the money
// tables lose a confirmed order, the policy tables refuse every consequential release.
const ASSERTED = [...MONEY_TABLES, ...POLICY_TABLES];

const ALL = [...ASSERTED, ...CONTROL_TABLES, ...POLICY_REPORTED, ...CAMPAIGN_TABLES];

// The ledger rows for the two steps that create the money tables. migrate-all records each step
// under its own `name`, so these strings are the versions — kept here verbatim rather than derived,
// because requiring migrate-all would pull the whole migration graph into a read-only check.
//
// Reported ALONGSIDE the tables and never instead of them. A ledger row says a step reported
// success once; the tables say the schema is there now. On 2026-12-04 those came apart in this very
// table — three steps applied correctly and their ledger writes all failed on a missing column, so
// the record was lost while the schema was fine. The reverse is also possible: a row recorded
// against a database that has since been replaced. Two independent facts, both printed.
const LEDGER_VERSIONS = [
  'office commercial records (invoice, payment, fulfillment)',
  'office financial ownership (agent mapping, reconciliation tasks)',
  // The step that creates the standing-policy tables. Its name is taken verbatim from
  // migrate-all's SCHEMA_STEPS, where it carries required: true.
  'office autonomy policies',
];

async function main() {
  const env = process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_ENVIRONMENT || '(unset)';
  const sha = process.env.RAILWAY_GIT_COMMIT_SHA || '(unset)';

  console.log('─'.repeat(78));
  console.log('COMMERCIAL SCHEMA PRESENCE');
  console.log('─'.repeat(78));
  console.log(`  environment: ${env}`);
  console.log(`  commit:      ${sha}`);

  let dbname;
  try {
    const r = await query('SELECT current_database() AS db, current_user AS usr');
    dbname = r.rows[0].db;
    console.log(`  database:    ${dbname}  ·  role: ${r.rows[0].usr}`);
  } catch (e) {
    console.error(`\nFAIL  cannot reach the database: ${e.message}`);
    console.error('      This is not "the tables are missing". It is "nothing was asked".');
    process.exit(2);
  }

  // One query, parameterised. A per-table loop would report a connection failure partway through as
  // "some tables missing", which is the wrong answer to a different question.
  const found = new Set();
  try {
    const r = await query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = ANY($1)`,
      [ALL],
    );
    for (const row of r.rows) found.add(row.table_name);
  } catch (e) {
    console.error(`\nFAIL  the presence query itself failed: ${e.message}`);
    process.exit(2);
  }

  console.log('\n  Required by the commercial lifecycle and the approval path:');
  const absent = [];
  for (const t of ASSERTED) {
    const here = found.has(t);
    if (!here) absent.push(t);
    console.log(`    ${here ? 'present' : 'ABSENT '}  ${t}`);
  }

  console.log('\n  Reported for the open required-table decision (not asserted here):');
  for (const t of [...CONTROL_TABLES, ...POLICY_REPORTED]) {
    console.log(`    ${found.has(t) ? 'present' : 'ABSENT '}  ${t}`);
  }

  // The campaign tables, with what their absence actually costs stated in the output rather than
  // left to a reader who may be looking at this on a day when `schema: ready` says otherwise.
  console.log('\n  Campaign enforcement (20 total / 5 per day / 2 touches / 14 days):');
  const campaignAbsent = CAMPAIGN_TABLES.filter((t) => !found.has(t));
  for (const t of CAMPAIGN_TABLES) {
    console.log(`    ${found.has(t) ? 'present' : 'ABSENT '}  ${t}`);
  }
  if (campaignAbsent.length) {
    console.log('    ──');
    console.log('    These are NOT on the boot-required list, so this environment can answer');
    console.log('    `schema: ready` without them. While they are absent the caps are NOT');
    console.log('    enforceable here: the frequency read fails and campaign.js refuses with');
    console.log('    send_history_unreadable. Safe, but no campaign can run.');
  } else {
    console.log('    ──');
    console.log('    All four present: the caps are enforceable in this environment. The limits');
    console.log('    themselves live on the office_campaigns ROW, so the figures still have to be');
    console.log('    read off the campaign once it exists — presence is not the same as 20/5/2/14.');
  }

  // The migration RECORD, as a second and independent fact.
  console.log('\n  Migration ledger (schema_migrations) — a record, not a substitute for the above:');
  try {
    const r = await query(
      `SELECT version, applied_at, applied_by, ms FROM schema_migrations
        WHERE version = ANY($1) ORDER BY version`,
      [LEDGER_VERSIONS],
    );
    const byVersion = new Map(r.rows.map((row) => [row.version, row]));
    for (const v of LEDGER_VERSIONS) {
      const row = byVersion.get(v);
      if (!row) {
        console.log(`    NO ROW   ${v}`);
      } else {
        const at = row.applied_at instanceof Date
          ? row.applied_at.toISOString() : String(row.applied_at);
        console.log(`    recorded ${v}`);
        console.log(`             ${at}  by ${row.applied_by}${row.ms == null ? '' : `  (${row.ms}ms)`}`);
      }
    }
    // Stated rather than left for the reader to notice, because this exact divergence happened on
    // 2026-12-04 and reading one as the other is what made it invisible.
    const recorded = LEDGER_VERSIONS.filter((v) => byVersion.has(v)).length;
    if (recorded !== LEDGER_VERSIONS.length && absent.length === 0) {
      console.log('    NOTE: the tables are present but not fully recorded. The schema is what'
        + ' matters for serving; the gap is in the record. Do NOT re-run on the strength of this —'
        + ' the steps are idempotent, but a missing row is not evidence of a missing table.');
    }
    if (recorded === LEDGER_VERSIONS.length && absent.length > 0) {
      console.log('    NOTE: recorded as applied, and the tables are NOT here. The record is'
        + ' describing a different database than this one. Trust the tables.');
    }
  } catch (e) {
    console.log(`    unreadable: ${e.message}`);
    console.log('    An unreadable ledger is not a failed migration — the table verdict above'
      + ' stands on its own.');
  }

  // Row counts only where the table exists, and only as a count. A present-but-empty table is the
  // expected state before any commercial transaction, and reporting it as a problem would send
  // somebody to re-run a migration that had already worked.
  if (absent.length === 0) {
    const counts = [];
    for (const t of ASSERTED) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const r = await query(`SELECT count(*)::int AS n FROM ${t}`);
        counts.push(`${t}=${r.rows[0].n}`);
      } catch (e) {
        counts.push(`${t}=unreadable(${e.code || 'error'})`);
      }
    }
    console.log(`\n  Rows: ${counts.join('  ')}`);
    console.log('  An empty table here is the expected state before the first transaction — it is'
      + ' the ABSENCE of the table that stops money being recorded, not the absence of rows.');
  }

  if (absent.length === 0) {
    console.log('\nPASS  every table the commercial lifecycle writes to is present in '
      + `${dbname} (${env}) at ${sha}.`);
    process.exit(0);
  }

  console.log(`\nFAIL  ${absent.length} of ${ASSERTED.length} required tables absent: `
    + `${absent.join(', ')}`);
  console.log('      The migration has NOT been applied to this database, whatever any transport');
  console.log('      or readiness check reported. Apply it, as its own command:');
  console.log('');
  console.log(`        railway ssh --service playbookos --environment ${env === '(unset)' ? '<env>' : env} \\`);
  console.log("          'node /app/scripts/migrate.js'");
  console.log('');
  console.log('      then run this script again and read its exit status.');
  process.exit(1);
}

main().catch((e) => {
  console.error(`\nFAIL  ${e.message}`);
  process.exit(2);
});
