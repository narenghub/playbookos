// ── WHAT EVERY OFFICE SCHEDULER MUST CHECK BEFORE IT REGISTERS ANYTHING ────
//
// Two schedulers now run the same office: `dev-office-scheduler.js` against the gated development
// database, and `sv-office-scheduler.js` against the synthetic-validation one. They differ in ONE
// respect — how the database proves what it is — and in nothing else.
//
// That one difference is real and cannot be papered over. The gated database holds only the M7
// subsystem's tables, so `db-identity` can call it `development`. The synthetic-validation database
// holds the full production SCHEMA with synthetic rows in it, which that same detector correctly
// calls `production_fingerprint` — so it proves itself through the six-way synthetic-validation
// gate instead. Each scheduler brings its own identity check and shares everything else.
//
// This file exists because the alternative was copying 180 lines of guard into the second
// scheduler. The parts most worth not duplicating are the LISTS: the tables the cycle needs and
// the provider credentials that must be absent. A second copy of either would be correct on the
// day it was written and silently wrong a week later — which is the failure mode `M7_TABLES` in
// `db-identity.js` records having had, short by seven entries.
//
// Nothing here registers a cron or advances anything. Every function either reports or refuses.

'use strict';

// ── NO PROVIDER CREDENTIAL MAY BE PRESENT ──────────────────────────────────
//
// Owner: *"Keep real provider calls, outbound communications, financial transactions and paid AI
// execution prohibited."* The STOP controls already refuse those paths; this is the second, cheaper
// line. A credential that is not in the environment cannot be spent by a bug in a path nobody
// reviewed, and refusing at boot makes the posture a fact about the service rather than a claim in
// a document.
const FORBIDDEN_CREDENTIALS = Object.freeze([
  'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'RESEND_API_KEY',
  'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'APOLLO_API_KEY',
  'LINKEDIN_ACCESS_TOKEN', 'GOOGLE_REFRESH_TOKEN', 'STRIPE_SECRET_KEY',
]);

/** The office modules the cycle loads. A missing dependency becomes a refusal at boot. */
const OFFICE_MODULES = Object.freeze([
  'memory', 'decomposition', 'delegation', 'cycle', 'monitor',
  'initiator', 'recovery', 'command-center', 'execute',
]);

/**
 * Every table the office cycle needs, DERIVED from the modules that declare them rather than
 * hand-listed, so the list cannot drift from the schema it describes.
 */
function requiredTables() {
  return [...new Set([
    ...require('../../src/lib/office/schema').KERNEL_TABLES,
    'agent_runs', 'agent_run_events',            // runs, and the durable event trail
    'companies',                                 // the isolation boundary
    'worker_tasks', 'worker_results',            // cloud-worker execution
    'office_scheduler_heartbeats',               // liveness, which is how a scheduler is observed
    'autonomy_stops',                            // containment
    // Organizational memory. Taken from the module's own export rather than spelled — leaving it
    // out was a real gap once: the cycle writes memory partway through a phase, so a missing table
    // surfaced mid-cycle rather than as a named refusal at boot.
    ...require('../../src/lib/office/memory').MEMORY_TABLES,
  ])];
}

/** @returns {string[]} the provider credentials present, which must be none. */
function providerCredentialsPresent(env = process.env) {
  return FORBIDDEN_CREDENTIALS.filter((k) => String(env[k] || '').trim() !== '');
}

/** @returns {Promise<string[]>} the required tables this database does NOT have. */
async function missingTables(query) {
  const have = new Set((await query(
    `SELECT tablename FROM pg_tables WHERE schemaname = current_schema()`))
    .rows.map((r) => String(r.tablename).toLowerCase()));
  return requiredTables().filter((t) => !have.has(t));
}

/** @returns {string|null} the first office module that fails to load, or null. */
function moduleThatDoesNotLoad() {
  for (const m of OFFICE_MODULES) {
    try { require(`../../src/lib/office/${m}`); } catch (e) {
      return `src/lib/office/${m} does not load: ${e.message}`;
    }
  }
  return null;
}

/**
 * What code is this process actually running?
 *
 * Owner: *"An environment variable containing a commit SHA alone is not proof of deployed code
 * identity."* So the process digests its own files and prints both the digest and the SHA it was
 * LABELLED with, in the same lines of the same log, for an operator to compare.
 *
 * Computed IN-PROCESS on purpose: a digest taken in another container proves the archive was
 * faithful, not that this process is running it. Never fatal — a scheduler that refused to run
 * because it could not hash itself would be an outage caused by its own evidence gathering.
 */
function reportArtifactDigest({ log = console.log, env = process.env } = {}) {
  const { execFileSync } = require('node:child_process');
  const path = require('node:path');
  let digest = '(not computed)';
  try {
    const out = execFileSync(process.execPath,
      [path.join(__dirname, '..', 'artifact-digest.js'), '--json'],
      { encoding: 'utf8', timeout: 30000 });
    const parsed = JSON.parse(out);
    digest = `${parsed.digest} (${parsed.files} files)`;
  } catch (e) {
    digest = `(digest failed: ${String(e.message).slice(0, 80)})`;
  }
  log(`  --    labelled commit  ${env.RAILWAY_GIT_COMMIT_SHA || env.PLAYNEXA_COMMIT || '(unset)'}`);
  log(`  --    artifact digest  ${digest}`);
  log('  --    the label is asserted by hand; the digest is measured from disk. Compare the '
    + 'digest with one generated from that commit.');
  return digest;
}

/**
 * Say which of the office crons are halted. This NEVER changes containment: a scheduler that
 * quietly cleared its own STOPs would make the whole control decorative. What it does is make "the
 * office did nothing" explicable rather than mysterious.
 *
 * It asks the question `withAlerts` asks — the cron's full static scopes, as a CONSEQUENTIAL
 * caller — and not a similar one. An earlier version asked `{ workflow }` non-consequentially and
 * reported all four crons PERMITTED; eight seconds later the running tick logged
 * `[STOPPED_BY_POLICY]`. A boot banner that confidently reports the opposite of what will happen is
 * worse than no banner.
 */
async function reportContainment(query, { ok = () => {}, note = () => {}, refuse } = {}) {
  const autonomy = require('../../src/lib/autonomy');
  const { OFFICE_CRONS } = require('../../src/lib/office/scheduler');
  for (const wf of OFFICE_CRONS) {
    let stopped = null;
    try {
      stopped = await autonomy.checkStopped(autonomy.scopesForCron(wf), { consequential: true });
    } catch (e) {
      const msg = `the kill state for ${wf} is unreadable (${e.message}).`;
      if (refuse) refuse(msg, 'Refusing rather than starting a scheduler whose containment cannot be read.');
      throw new Error(msg);
    }
    if (stopped) {
      note(`${wf} is STOPPED by ${stopped.scope_type}`
        + `${stopped.scope_key ? `:${stopped.scope_key}` : ''} — it will fire and do nothing`);
    } else {
      ok(`${wf} is permitted`);
    }
  }
  const total = (await query(
    `SELECT COUNT(*)::int n FROM autonomy_stops WHERE scope_type = 'workflow'`)).rows[0].n;
  note(`${total} workflow stop(s) in this database — unrelated crons stay halted`);
  return total;
}

module.exports = {
  FORBIDDEN_CREDENTIALS, OFFICE_MODULES,
  requiredTables, providerCredentialsPresent, missingTables, moduleThatDoesNotLoad,
  reportArtifactDigest, reportContainment,
};
