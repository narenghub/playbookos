#!/usr/bin/env node
/*
 * seed-commercial-objective.js — the objective the commercial discovery worker runs under.
 *
 *   node scripts/seed-commercial-objective.js --check      report, write nothing
 *   node scripts/seed-commercial-objective.js --apply      create it as a DRAFT. Idempotent.
 *   node scripts/seed-commercial-objective.js --activate   draft -> active, deliberately
 *
 * Exit status is the verdict: 0 present and active, 1 absent, draft, or the write failed.
 *
 * ── WHY THIS EXISTS BEFORE THE WORKER DOES ──────────────────────────────────
 *
 * src/lib/schema-ready.js records what happens when it does not. On 2026-12-02 staging ran five
 * unattended SAM.gov harvests at an exact three-hourly cadence and wrote ZERO rows to
 * source_sync_runs. Not a missing table, column, constraint or trigger — a missing OBJECTIVE ROW.
 * `obj-abiozen-federal-contracts` was referenced by two jobs by literal id and created by nothing,
 * so beginObjectiveRun threw on every firing, the job caught it, logged "sync record: NOT OPENED",
 * and harvested anyway.
 *
 * sync-run.js states the cost plainly: "the agent_run is what carries the kill switch, the cost
 * ledger and the audit trail, so a sync outside a run would be a sync nobody can stop."
 *
 * discovery-run.js does NOT catch that refusal — if the run cannot be opened it reads no pages at
 * all. So the worst case here is a worker that does nothing and says why, rather than one that
 * works outside the envelope built to stop it. This script is how it gets something to run under.
 *
 * ── THE GOVERNANCE VALUES, AND WHY THESE ───────────────────────────────────
 *
 * Copied deliberately from the federal objective rather than loosened, because this objective is
 * also the one a future outbound commercial action would hang off, and the restrictive setting is
 * the one that is safe to relax later.
 */
'use strict';

require('dotenv').config();

const { query } = require('../src/lib/db');
const scope = require('../src/lib/office/scope');

const OBJECTIVE_ID = require('../src/lib/research/discovery-run').OBJECTIVE_ID;

// Same derivation rule as seed-federal-objective.js, and for the same reason: an explicit id wins;
// a kernel holding exactly one company needs no guess; anything else REFUSES and lists them. A
// company id is not something to assume — one wrong value puts the objective under a tenant nobody
// chose, and the composite MATCH FULL keys then carry it everywhere.
const EXPLICIT_COMPANY_ID = (process.env.OFFICE_COMPANY_ID || '').trim() || null;

// 'supervised', not 'bounded'. Bounded would let an agent act inside a budget without asking.
// Discovery is read-only and unaffected either way, but the first outbound commercial action will
// hang off this same objective, and that action must stop for a person.
const AUTONOMY_TIER = 'supervised';

// Every consequential action stops. The owner's standing instruction is that external commercial
// communication remains on HOLD, and this is where that is expressed as policy rather than as a
// habit.
const APPROVAL_POLICY = 'all_consequential';

const OBJECTIVE_TEXT =
  'Discover, qualify and replenish commercial prospects for Abiozen LLC from public sources, '
  + 'read-only, filing every finding for human review, with all external communication held.';

const log = (s) => process.stdout.write(`${s}\n`);

async function main() {
  const apply = process.argv.includes('--apply');
  const activate = process.argv.includes('--activate');
  const check = process.argv.includes('--check');
  if (!apply && !activate && !check) {
    log('usage: seed-commercial-objective.js --check | --apply | --activate');
    process.exit(2);
  }

  // Through the accessor, never SQL written here: check-office-scope-discipline.js refuses
  // kernel-table SQL outside src/lib/office/scope.js, and `objectives` is a kernel table.
  let o = await scope.bootstrapObjectiveForContext(OBJECTIVE_ID);

  if (!o) {
    log(`ABSENT   ${OBJECTIVE_ID}`);
    log('         discovery-run.js opens every firing against this id. Without it the worker');
    log('         refuses to read anything — correctly, but it also does nothing.');
    if (!apply) {
      log('\nNOTHING WAS WRITTEN. Re-run with --apply to create it.');
      process.exit(1);
    }

    const all = await query('SELECT id FROM companies ORDER BY id');
    const ids = all.rows.map((r) => r.id);
    let companyId = EXPLICIT_COMPANY_ID;
    if (companyId) {
      if (!ids.includes(companyId)) {
        log(`\nFAIL  OFFICE_COMPANY_ID="${companyId}" does not exist. Refusing to invent it.`);
        log(`      Companies present: ${ids.join(', ') || '(none)'}`);
        process.exit(1);
      }
    } else if (ids.length === 1) {
      companyId = ids[0];
      log(`\ncompany  ${companyId}  (the only one in the kernel — derived, not assumed)`);
    } else {
      log(`\nFAIL  ${ids.length} companies exist, so which one owns this objective is UNKNOWN.`);
      log(`      Companies: ${ids.join(', ') || '(none)'}`);
      log('      Set OFFICE_COMPANY_ID explicitly. Refusing to pick a default.');
      process.exit(1);
    }

    await scope.createObjective({
      id: OBJECTIVE_ID,
      companyId,
      objective: OBJECTIVE_TEXT,
      priority: 'P1',
      autonomyTier: AUTONOMY_TIER,
      approvalPolicy: APPROVAL_POLICY,
      createdBy: 'seed-commercial-objective.js',
    });

    o = await scope.bootstrapObjectiveForContext(OBJECTIVE_ID);
    if (!o) {
      log('\nFAIL  the insert reported success and the row is not there.');
      process.exit(1);
    }
    log(`\ncreated  ${o.id}  status=${o.status}`);
  } else {
    log(`PRESENT  ${o.id}`);
    log(`         status=${o.status} autonomy_tier=${o.autonomy_tier} approval_policy=${o.approval_policy}`);
    // Deliberately NOT updated. The tier and the policy are the owner's dial, and a seed script
    // that rewrote them on every run would be a governance change disguised as a deploy.
    log('         left exactly as it is — the tier and policy are the owner\'s to change.');
  }

  if (o.status === 'active') {
    log('\nPASS  active. The worker can open a run against it.');
    process.exit(0);
  }

  if (!activate) {
    log('');
    log('  ⚠ IT IS NOT ACTIVE, AND A DRAFT GRANTS NOTHING.');
    log('    resolveObjectiveContext refuses any objective that is not active, so the worker will');
    log('    keep refusing — which is the correct behaviour, not a regression.');
    log('');
    log('    To activate:  node scripts/seed-commercial-objective.js --activate');
    log('');
    log('    What activating grants, in full: read-only discovery of PUBLIC pages on a schedule,');
    log('    inside a run that can be stopped and metered, filing candidates for review.');
    log(`    autonomy_tier=${AUTONOMY_TIER} and approval_policy=${APPROVAL_POLICY} mean every`);
    log('    consequential action still stops. Nothing is sent, submitted or committed by this.');
    process.exit(1);
  }

  // ceoSetObjectiveStatus, not setObjectiveStatus: the context-taking one needs a context, and a
  // context needs an ACTIVE objective — which is the thing being created. Same circularity the
  // federal activator documents.
  // The company is READ OFF THE STORED OBJECTIVE and never chosen here, so this cannot activate an
  // objective belonging to a company it was pointed at by mistake. Omitting it is not a default —
  // ceoSetObjectiveStatus refuses outright, which is how this bug was found before it shipped.
  const updated = await scope.ceoSetObjectiveStatus({
    companyId: o.company_id,
    actor: process.env.ACTIVATED_BY || 'seed-commercial-objective.js --activate',
    id: OBJECTIVE_ID,
    status: 'active',
  });
  if (!updated || updated.status !== 'active') {
    log('\nFAIL  activation reported success and the row is not active.');
    process.exit(1);
  }
  log(`\nPASS  activated ${updated.id} — status=${updated.status}`);
  log('      The worker can now open a run. The SCHEDULE is separately gated by');
  log('      COMMERCIAL_DISCOVERY_ACTIVATED=1, so this alone starts nothing.');
  process.exit(0);
}

main().catch((e) => {
  process.stderr.write(`FAIL  ${e.message}\n`);
  process.exit(1);
});
