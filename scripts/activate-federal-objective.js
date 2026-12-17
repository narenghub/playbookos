#!/usr/bin/env node
/*
 * activate-federal-objective.js — the owner's deliberate act, and nothing else.
 *
 *   node scripts/activate-federal-objective.js            # explain, change nothing
 *   node scripts/activate-federal-objective.js --yes      # activate
 *
 * ── WHY THIS IS A SEPARATE SCRIPT AND NOT A FLAG ON THE SEED ────────────────
 *
 * src/lib/office/scope.js is explicit: "Activation is the CEO's separate, deliberate act — the
 * moment an objective becomes executable", and createObjective therefore always creates a DRAFT.
 * A seed that also activated would make a governance decision look like a deploy step, and the
 * person running the deploy would not know they had made one.
 *
 * So the seed creates and stops, and this does the one thing it is named after.
 *
 * ── WHAT ACTIVATING ACTUALLY GRANTS ────────────────────────────────────────
 *
 * Read-only federal discovery, on a schedule, INSIDE a run that can be stopped and metered.
 *
 * It is worth being precise about the direction of this change, because "activate autonomous
 * work" sounds like a loosening and it is the opposite. Before the objective existed, both
 * federal harvests ran with no agent_run at all: no kill switch, no cost ledger, no quota ledger,
 * no audit trail — on a three-hourly timer. Activating is what puts them inside the envelope.
 *
 * autonomy_tier=supervised and approval_policy=all_consequential mean every consequential action
 * still stops for the owner. Activating this sends nothing, submits nothing and commits nothing.
 *
 * Exit status: 0 activated or already active, 1 refused or absent, 2 bad usage.
 */
'use strict';

require('dotenv').config();

const scope = require('../src/lib/office/scope');

const OBJECTIVE_ID = 'obj-abiozen-federal-contracts';
const log = (s) => process.stdout.write(`${s}\n`);

async function main() {
  const o = await scope.bootstrapObjectiveForContext(OBJECTIVE_ID);
  if (!o) {
    log(`ABSENT  ${OBJECTIVE_ID} does not exist.`);
    log('        Create it first: node scripts/seed-federal-objective.js --apply');
    process.exit(1);
  }

  log(`objective      ${o.id}`);
  log(`company        ${o.company_id}`);
  log(`status         ${o.status}`);
  log(`autonomy_tier  ${o.autonomy_tier}`);
  log(`approval_policy ${o.approval_policy}`);
  log('');

  if (o.status === 'active') {
    log('ALREADY ACTIVE — nothing to do.');
    process.exit(0);
  }

  if (!process.argv.includes('--yes')) {
    log('This would ACTIVATE the objective, which grants:');
    log('  · scheduled read-only federal discovery, inside a stoppable, metered agent_run');
    log('');
    log('It does NOT grant: sending, submitting, bidding, spending or any outward action.');
    log(`approval_policy=${o.approval_policy} holds every consequential action for the owner.`);
    log('');
    log('NOTHING WAS CHANGED. Re-run with --yes to activate.');
    process.exit(2);
  }

  // ceoSetObjectiveStatus, not setObjectiveStatus. The context-taking one cannot do this and the
  // reason is a cycle, not a policy: a resolved context needs a run, a run needs an active
  // objective, and the objective being activated is draft. See the K2 note in scope.js.
  //
  // The company is READ OFF THE STORED OBJECTIVE and never chosen here, so this script cannot
  // activate an objective belonging to a company it was pointed at by mistake.
  const updated = await scope.ceoSetObjectiveStatus({
    companyId: o.company_id,
    id: OBJECTIVE_ID,
    status: 'active',
    actor: process.env.ACTIVATED_BY || 'activate-federal-objective.js',
  });
  if (!updated || updated.status !== 'active') {
    log('FAIL  the update reported success and the row is not active.');
    process.exit(1);
  }
  log(`PASS  ${updated.id} is now ${updated.status}.`);
  log('      The next scheduled harvest will open an agent_run and a source_sync_run.');
  log('      To reverse it: the same accessor with status=paused.');
  process.exit(0);
}

main().catch((e) => {
  process.stderr.write(`FAIL  ${e.message}\n`);
  process.exit(1);
});
