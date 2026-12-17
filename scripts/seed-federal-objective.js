#!/usr/bin/env node
/*
 * seed-federal-objective.js — create the objective both federal harvests already reference.
 *
 *   node scripts/seed-federal-objective.js --check    report, write nothing
 *   node scripts/seed-federal-objective.js --apply    create it if absent. Idempotent.
 *
 * Exit status is the verdict: 0 present or created, 1 absent (on --check) or the write failed.
 *
 * ── THE FINDING THIS EXISTS FOR ─────────────────────────────────────────────
 *
 * On 2026-12-02, staging had five unattended SAM.gov harvests — 03:20, 06:20, 09:20, 12:20,
 * 15:20, an exact three-hourly cadence — and ZERO rows in source_sync_runs.
 *
 * The cause: `obj-abiozen-federal-contracts` does not exist. Both sam-sgs-job.js and
 * grants-gov-job.js reference it by that literal id, and NOTHING IN THE REPOSITORY CREATES IT.
 * Not the migrator, not provisioning, not a seed. Only test fixtures insert objectives, each its
 * own throwaway.
 *
 * So beginObjectiveRun throws, sam-sgs-job catches it, logs "sync record: NOT OPENED", and
 * harvests anyway.
 *
 * ── WHY THAT IS MORE THAN A MISSING REPORT ──────────────────────────────────
 *
 * The agent_run is not bookkeeping. sync-run.js says it outright: "the agent_run is what carries
 * the kill switch, the cost ledger and the audit trail, so a sync outside a run would be a sync
 * nobody can stop."
 *
 * That is what has been happening. The scheduled federal harvest has been running OUTSIDE the
 * envelope designed to stop it, with no quota ledger, no rate limiting, no cost attribution and
 * no provenance — and the only trace was one log line per run saying so.
 *
 * It is also the exact inverse of yesterday's finding. Yesterday a global stop halted discovery
 * because `withAlerts` treats crons as consequential. Today discovery runs where a stop cannot
 * reach it at all, because there is no run for the stop to match. Both are the same defect:
 * A CONTROL THAT IS PRESENT AND NOT CONNECTED TO THE THING IT GOVERNS.
 *
 * ── THE GOVERNANCE VALUES, AND WHY THESE ───────────────────────────────────
 *
 * An objective carries an autonomy tier and an approval policy, which are the owner's dial, not a
 * detail to default quietly. They are set here to the most restrictive values that still permit
 * read-only discovery, and the reasoning is in the constants below so a later change is a visible
 * decision rather than an edit nobody notices.
 */
'use strict';

require('dotenv').config();

const { query } = require('../src/lib/db');
const scope = require('../src/lib/office/scope');

const OBJECTIVE_ID = 'obj-abiozen-federal-contracts';
// DERIVED, not defaulted. The first version hard-coded 'abiozen' and the office kernel's company
// is 'co-abiozen', so --apply refused with "company does not exist" — which was the guard working,
// but on a guess this script had no business making. A company id is not something to assume: one
// wrong value creates an objective under a tenant nobody meant, and the composite MATCH FULL keys
// would then carry it everywhere.
//
// So: an explicit OFFICE_COMPANY_ID wins; otherwise, if the kernel holds exactly ONE company, that
// is the answer and no guess was needed; otherwise refuse and list them. Same posture as
// resolveCompanyForReadSession, which refuses on more than one rather than picking a default.
const EXPLICIT_COMPANY_ID = (process.env.OFFICE_COMPANY_ID || '').trim() || null;

// 'supervised', not 'bounded'. Bounded would let the agent act inside a budget without asking;
// supervised keeps a human in the loop for anything consequential. Discovery is read-only and is
// unaffected either way — but the objective this harvest hangs off is also the objective a future
// bid action would hang off, and the restrictive setting is the one that is safe to loosen later.
const AUTONOMY_TIER = 'supervised';

// 'all_consequential'. The owner's standing instruction is that nothing is sent, submitted or
// committed without him. matchStop()/withAlerts already treat read-only model calls as
// non-consequential, so this does not impede discovery; it means every outward action stops.
const APPROVAL_POLICY = 'all_consequential';

const OBJECTIVE_TEXT =
  'Discover, assess and qualify United States federal contracting opportunities for ABIOZEN LLC, '
  + 'read-only, with every outward action held for the owner.';

// Printed rather than performed. See the activation note at the bottom of --apply.
const ACTIVATE_HINT = 'node scripts/activate-federal-objective.js --yes';

const log = (s) => process.stdout.write(`${s}\n`);

async function main() {
  const mode = process.argv.includes('--apply') ? 'apply'
    : (process.argv.includes('--check') ? 'check' : null);
  if (!mode) {
    log('usage: seed-federal-objective.js --check | --apply');
    process.exit(2);
  }

  // Through the accessor, never a query written here. scripts/check-office-scope-discipline.js
  // refuses kernel-table SQL outside src/lib/office/scope.js, and it is right to: "a predicate
  // written at the call site is a predicate somebody can forget." The first draft of this file
  // wrote three such predicates and preflight stopped the push.
  const o = await scope.bootstrapObjectiveForContext(OBJECTIVE_ID);

  if (o) {
    log(`PRESENT  ${o.id}`);
    log(`         status=${o.status} autonomy_tier=${o.autonomy_tier} approval_policy=${o.approval_policy}`);
    // Deliberately NOT updated. The tier and the policy are the owner's dial, and a seed script
    // that silently rewrote them on every run would be a governance change disguised as a deploy.
    log('         left exactly as it is — the tier and policy are the owner\'s to change, not this script\'s.');
    if (o.status !== 'active') {
      log('');
      log('  ⚠ THE OBJECTIVE EXISTS BUT IS NOT ACTIVE, so no harvest can open a run against it.');
      log(`    Activate it deliberately:  ${ACTIVATE_HINT}`);
      process.exit(1);
    }
    process.exit(0);
  }

  log(`ABSENT   ${OBJECTIVE_ID}`);
  log('         Both sam-sgs-job.js and grants-gov-job.js reference this id. Without it,');
  log('         beginObjectiveRun throws, every harvest runs outside its agent_run, and there is');
  log('         no kill switch, no quota ledger and no cost attribution for any of them.');

  if (mode === 'check') {
    log('\nNOTHING WAS WRITTEN. Re-run with --apply to create it.');
    process.exit(1);
  }

  const all = await query('SELECT id FROM companies ORDER BY id');
  const ids = all.rows.map((r) => r.id);
  let COMPANY_ID = EXPLICIT_COMPANY_ID;

  if (COMPANY_ID) {
    if (!ids.includes(COMPANY_ID)) {
      // Refused rather than created. An objective is company-scoped under a MATCH FULL composite
      // FK, and inventing the company it hangs off would put the office kernel on a row nobody
      // decided to create.
      log(`\nFAIL  OFFICE_COMPANY_ID="${COMPANY_ID}" does not exist. Refusing to invent it.`);
      log(`      Companies present: ${ids.join(', ') || '(none)'}`);
      process.exit(1);
    }
  } else if (ids.length === 1) {
    COMPANY_ID = ids[0];
    log(`\ncompany  ${COMPANY_ID}  (the only one in the kernel — derived, not assumed)`);
  } else {
    log(`\nFAIL  ${ids.length} companies exist, so which one owns this objective is UNKNOWN.`);
    log(`      Companies: ${ids.join(', ') || '(none)'}`);
    log('      Set OFFICE_COMPANY_ID explicitly. Refusing to pick a default: a federal objective');
    log('      under the wrong tenant is not a mistake that announces itself.');
    process.exit(1);
  }

  await scope.createObjective({
    id: OBJECTIVE_ID,
    companyId: COMPANY_ID,
    objective: OBJECTIVE_TEXT,
    priority: 'P1',
    autonomyTier: AUTONOMY_TIER,
    approvalPolicy: APPROVAL_POLICY,
    createdBy: 'seed-federal-objective.js',
  });

  const after = await scope.bootstrapObjectiveForContext(OBJECTIVE_ID);
  if (!after) {
    log('\nFAIL  the insert reported success and the row is not there.');
    process.exit(1);
  }
  log(`\nPASS  created ${after.id}`);
  log(`      status=${after.status} autonomy_tier=${after.autonomy_tier} `
    + `approval_policy=${after.approval_policy}`);
  log('');
  log('  ⚠ IT IS A DRAFT, AND A DRAFT GRANTS NOTHING.');
  log('    resolveObjectiveContext refuses anything that is not active, so until somebody');
  log('    activates this the federal harvests will keep refusing — which is the correct');
  log('    behaviour, not a regression: they were running outside any run at all before.');
  log('');
  log('    scope.js is explicit that activation is the owner\'s separate, deliberate act, and a');
  log('    seed script that activated on his behalf would be a governance decision disguised as');
  log('    a deploy. So this stops here.');
  log('');
  log(`    To activate:  ${ACTIVATE_HINT}`);
  log('');
  log('    What activating grants, in full: read-only federal discovery on a schedule, inside a');
  log(`    run that can be stopped and metered. autonomy_tier=${AUTONOMY_TIER} and`);
  log(`    approval_policy=${APPROVAL_POLICY} mean every consequential action still stops for the`);
  log('    owner — nothing is sent, submitted or committed by activating this.');
  process.exit(0);
}

main().catch((e) => {
  process.stderr.write(`FAIL  ${e.message}\n`);
  process.exit(1);
});
