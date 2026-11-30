// ── AN EMPLOYEE-DEPENDENT OBJECTIVE IS NOT ACHIEVED UNTIL SOMEBODY DOES IT ──
//
//   node --test src/lib/office/employee-lifecycle.test.js
//
// Owner, 2026-11-30, having read Monday's capture: *"outcome=achieved was recorded 15 seconds
// before the employee assignments were created. Both assignments remain pending… distinguish agent
// execution success from employee completion and final business objective achievement. Do not mark
// an employee-dependent objective achieved without the required completion evidence."*
//
// This file is the specification for that, written against the unit boundaries rather than a
// database, so it runs on every commit. The database-level traversal lives in
// scripts/check-integrated-office-operation-db.js, which drives the real phases against a real
// cluster; these are the properties that must hold regardless of what any scenario happens to
// exercise.
//
// The point of writing it as a test rather than a comment: the previous behaviour was not a missing
// feature, it was a CONFIDENT FALSE STATEMENT, and the only thing that stops one of those coming
// back is an assertion that fails when it does.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const CYCLE = require('./cycle');
const SIM = require('./synthetic-employee');
const LEX = require('../../../scripts/js-lex.js');

const CYCLE_SRC = LEX.blankCommentsOnly(
  fs.readFileSync(path.join(__dirname, 'cycle.js'), 'utf8'));

// ── THE VOCABULARY ─────────────────────────────────────────────────────────

test('the agent stage and the business objective are different outcome rows', () => {
  const runId = '11111111-2222-3333-4444-555555555555';
  assert.notStrictEqual(CYCLE.agentOutcomeId(runId), CYCLE.businessOutcomeId(runId),
    'one id for both claims is how the agent stage came to be read as business achievement');

  // The business id keeps the original spelling, because every existing reader and idempotency
  // check already means "the outcome of this cycle" by it.
  assert.match(CYCLE.businessOutcomeId(runId), /^out-cycle-/);
  assert.match(CYCLE.agentOutcomeId(runId), /^out-agent-/);
});

test('the agent-stage value is not a success value, and nothing counts it as one', () => {
  assert.strictEqual(CYCLE.AGENT_STAGE_OUTCOME, 'agent_validated');
  assert.notStrictEqual(CYCLE.AGENT_STAGE_OUTCOME, 'achieved');

  const runId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const rows = [
    { id: CYCLE.agentOutcomeId(runId), run_id: runId, outcome: 'agent_validated' },
    { id: CYCLE.businessOutcomeId(runId), run_id: runId, outcome: 'achieved' },
  ];
  const business = CYCLE.businessOutcomes(rows);
  assert.strictEqual(business.length, 1, 'the agent row must not be counted as a business outcome');
  assert.strictEqual(business[0].outcome, 'achieved');

  // And with ONLY the agent row present — the state Monday was actually in — there is no business
  // outcome at all. This is the assertion that would have failed before the change: the single
  // `out-cycle-` row said `achieved` and this filter would have returned it.
  const agentOnly = CYCLE.businessOutcomes([rows[0]]);
  assert.strictEqual(agentOnly.length, 0,
    'an agent-validated run has NO business outcome yet, and must not appear to have one');
});

test('VALIDATE records the agent row and never writes achieved', () => {
  // Asserted against the source because the alternative is a database fixture for a property that
  // is about which literal the phase writes. The VALIDATE branch must mention the agent id and the
  // agent value, and must not contain the word that was the defect.
  const i = CYCLE_SRC.indexOf('case PHASE.VALIDATE:');
  const j = CYCLE_SRC.indexOf('case PHASE.REPORT:');
  assert.ok(i >= 0 && j > i, 'the VALIDATE branch is gone — this test is pinning nothing');
  const validate = CYCLE_SRC.slice(i, j);

  assert.match(validate, /agentOutcomeId\(runId\)/,
    'VALIDATE must write the agent-stage outcome id');
  assert.match(validate, /AGENT_STAGE_OUTCOME/,
    'VALIDATE must write the agent-stage outcome value');
  assert.doesNotMatch(validate, /'achieved'/,
    "VALIDATE must not write 'achieved': whether the objective was met depends on an employee it "
    + 'has not asked yet');
});

// ── THE STATE MACHINE ──────────────────────────────────────────────────────

test('the lifecycle has a phase for waiting on a person, and one for judging their work', () => {
  assert.strictEqual(CYCLE.PHASE.AWAIT_EMPLOYEE, 'await_employee');
  assert.strictEqual(CYCLE.PHASE.EVALUATE, 'evaluate');
});

test('REPORT may not end a run for which it filed employee work', () => {
  const i = CYCLE_SRC.indexOf('case PHASE.REPORT:');
  const j = CYCLE_SRC.indexOf('case PHASE.AWAIT_EMPLOYEE:');
  assert.ok(i >= 0 && j > i, 'the REPORT branch is gone — this test is pinning nothing');
  const report = CYCLE_SRC.slice(i, j);

  // The finish must be CONDITIONAL. Before the change it was unconditional, which is the
  // structural half of the defect: the cycle's last act was to create a task nobody would revisit.
  assert.match(report, /employeeWorkOpen/,
    'REPORT must decide whether employee work is open before finishing');
  assert.match(report, /if\s*\(!employeeWorkOpen\)/,
    'the terminal transition must be guarded by that decision');
  assert.match(report, /next:\s*employeeWorkOpen\s*\?\s*PHASE\.AWAIT_EMPLOYEE/,
    'a run with open employee work must hand off to AWAIT_EMPLOYEE');
});

test('EVALUATE reaches achieved only through a completed task', () => {
  const i = CYCLE_SRC.indexOf('case PHASE.EVALUATE:');
  assert.ok(i >= 0, 'the EVALUATE branch is gone — this test is pinning nothing');
  const evaluate = CYCLE_SRC.slice(i, i + 4000);

  // `completed` must be derived from the task's own status, and the outcome must be derived from
  // `completed`. Any other route to 'achieved' is the defect returning by another door.
  assert.match(evaluate, /task\.status === 'completed'/,
    'completion must be read off the task row');
  assert.match(evaluate, /completed \? 'achieved' : 'partial'/,
    "'achieved' must be conditional on that completion and nothing else");

  // There must be no unconditional 'achieved' anywhere in the branch.
  const unconditional = evaluate.match(/outcome:\s*'achieved'/g) || [];
  assert.strictEqual(unconditional.length, 0,
    'EVALUATE must not contain an unconditional achieved outcome');
});

test('the cycle never completes its own employee task', () => {
  // The containment that makes the lifecycle falsifiable. If cycle.js could acknowledge or complete
  // a task, EVALUATE would be weighing evidence the same file had just written.
  assert.doesNotMatch(CYCLE_SRC, /\bcompleteTask\b/,
    'cycle.js must not complete an employee task — EVALUATE would then judge its own writing');
  assert.doesNotMatch(CYCLE_SRC, /\backnowledgeTask\b/,
    'cycle.js must not acknowledge an employee task');
  assert.doesNotMatch(CYCLE_SRC, /require\(['"]\.\/synthetic-employee['"]\)/,
    'cycle.js must not reach the simulator: the simulator is an outside actor by construction');
});

// ── THE SIMULATOR ──────────────────────────────────────────────────────────

test('the simulator refuses a company that is not marked synthetic in the database', async () => {
  const ctx = { companyId: 'real-co', objectiveId: 'obj-1' };
  const deps = {
    env: { PLAYNEXA_SYNTHETIC_EMPLOYEES: 'yes' },
    scope: {
      companyAuthorization: async () => ({ id: 'real-co', status: 'active' }),
      companyIsSynthetic: async () => false,
    },
    scopedOperations: {
      taskById: async () => { throw new Error('must not be reached'); },
      acknowledgeTask: async () => { throw new Error('must not be reached'); },
      completeTask: async () => { throw new Error('must not be reached'); },
    },
  };
  const r = await SIM.respond(ctx, { taskId: 'task-1' }, deps);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.refused, 'not_synthetic');
  assert.match(r.detail, /containment/,
    'the refusal must say that the environment switch does not override this');
});

test('the environment switch alone does not enable it, and is not sufficient containment', async () => {
  // Switch OFF, company synthetic: still refuses. So the switch is a real gate.
  const syntheticScope = {
    companyAuthorization: async () => ({ id: 'sv-co', status: 'active' }),
    companyIsSynthetic: async () => true,
  };
  const off = await SIM.respond({ companyId: 'sv-co', objectiveId: 'o' }, { taskId: 't' }, {
    env: {}, scope: syntheticScope, scopedOperations: {},
  });
  assert.strictEqual(off.refused, 'not_enabled');

  // Switch ON, company NOT synthetic: still refuses, which is the direction that matters.
  const on = await SIM.respond({ companyId: 'real', objectiveId: 'o' }, { taskId: 't' }, {
    env: { PLAYNEXA_SYNTHETIC_EMPLOYEES: 'yes' },
    scope: {
      companyAuthorization: async () => ({ id: 'real', status: 'active' }),
      companyIsSynthetic: async () => false,
    },
    scopedOperations: {},
  });
  assert.strictEqual(on.refused, 'not_synthetic');

  // And a database that CANNOT TELL is also a refusal, which is the third outcome that a boolean
  // could not express: null must never read as a pass.
  const cannotTell = await SIM.respond({ companyId: 'unknown', objectiveId: 'o' }, { taskId: 't' }, {
    env: { PLAYNEXA_SYNTHETIC_EMPLOYEES: 'yes' },
    scope: {
      companyAuthorization: async () => ({ id: 'unknown', status: 'active' }),
      companyIsSynthetic: async () => null,
    },
    scopedOperations: {},
  });
  assert.strictEqual(cannotTell.refused, 'not_synthetic');
  assert.match(cannotTell.detail, /cannot say/,
    'a database that cannot tell must say so, not imply the company is real');
});

test('it advances one stage per call, and labels every response simulated', async () => {
  let status = 'pending';
  let note = null;
  const deps = {
    env: { PLAYNEXA_SYNTHETIC_EMPLOYEES: 'yes' },
    scope: {
      companyAuthorization: async () => ({ id: 'sv-co', status: 'active' }),
      companyIsSynthetic: async () => true,
    },
    scopedOperations: {
      taskById: async () => ({ id: 't', userId: 'sv-emp-1', title: 'Review', status }),
      acknowledgeTask: async (c, { note: n }) => { note = n; status = 'in_progress'; return { id: 't', status }; },
      completeTask: async (c, { note: n }) => { note = n; status = 'completed'; return { id: 't', status }; },
    },
  };
  const ctx = { companyId: 'sv-co', objectiveId: 'o' };

  const first = await SIM.respond(ctx, { taskId: 't' }, deps);
  assert.strictEqual(first.stage, 'acknowledged');
  assert.strictEqual(status, 'in_progress',
    'acknowledgment and completion are separate stages and must not collapse into one call');
  assert.ok(note.startsWith(SIM.SIMULATED_PREFIX), 'the acknowledgment note must be labelled');

  const second = await SIM.respond(ctx, { taskId: 't' }, deps);
  assert.strictEqual(second.stage, 'completed');
  assert.strictEqual(status, 'completed');
  assert.ok(note.startsWith(SIM.SIMULATED_PREFIX), 'the completion note must be labelled');
  assert.match(note, /no person performed this work/i,
    'the completion evidence must say plainly that no person did it');

  // Idempotent: a third call changes nothing.
  const third = await SIM.respond(ctx, { taskId: 't' }, deps);
  assert.strictEqual(third.stage, 'already_terminal');
});

test('the simulated label is distinctive enough to find in a record', () => {
  assert.match(SIM.SIMULATED_PREFIX, /SIMULATED/);
  assert.ok(SIM.SIMULATED_PREFIX.length > 20,
    'a short label is one somebody skims past in an evidence file');
});
