'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const OF = require('./operational-facts');

// ── THE DEFECT THIS MODULE EXISTS FOR ──────────────────────────────────────

test('the payload the cycle used to send is rejected before it can be queued', () => {
  // worker-cycle.js:127 sent exactly this for weeks. business-read-only.js:61-63 throws on it.
  const problems = OF.validateCyclePayload('report.operational_status',
    { objectiveId: 'ob-1', day: '2026-12-19' });
  assert.ok(problems.length >= 2, 'both missing fields must be named');
  assert.ok(problems.some((p) => /facts must be an array/.test(p)));
  assert.ok(problems.some((p) => /as_of must be YYYY-MM-DD/.test(p)));
});

test('a payload the handler accepts passes, so the check is not simply refusing everything', () => {
  assert.deepEqual(OF.validateCyclePayload('report.operational_status',
    { as_of: '2026-12-19', facts: [{ kind: 'worker_tasks', status: 'measured', value: 3 }] }), []);
  assert.deepEqual(OF.validateCyclePayload('report.employee_task_status',
    { employees: [], tasks: [] }), []);
});

test('a fact without a kind is caught here, as the handler would catch it on arrival', () => {
  const problems = OF.validateCyclePayload('report.operational_status',
    { as_of: '2026-12-19', facts: [{ status: 'measured', value: 1 }] });
  assert.ok(problems.some((p) => /carrying a kind/.test(p)));
});

test('a type with no payload builder cannot be selected, whatever else is true of it', () => {
  // synthetic.echo is a real, allowlisted, executable type — and the cycle still may not choose it,
  // because nothing here can build its input. That is the governance the constant used to provide.
  const problems = OF.validateCyclePayload('synthetic.echo', {});
  assert.ok(problems.some((p) => /no payload builder/.test(p)));
  assert.ok(!OF.CYCLE_TASK_TYPES.includes('synthetic.echo'));
});

test('an oversized payload is refused rather than handed over to be refused', () => {
  const big = { as_of: '2026-12-19', facts: [{ kind: 'k', status: 'measured', value: 'x'.repeat(600 * 1024) }] };
  assert.ok(OF.validateCyclePayload('report.operational_status', big)
    .some((p) => /at most/.test(p)));
});

// ── SELECTION IS INFORMED BY OUTCOMES, NOT A CONSTANT IN DISGUISE ──────────

function outcomesDep(rows) {
  // selectNextTaskType reads through recentTaskOutcomes, which takes deps.query. Intercepting the
  // query is enough and keeps the real function in the path.
  return { query: async () => ({ rows }) };
}

test('a type whose last terminal outcome FAILED is not selected again', async () => {
  const r = await OF.selectNextTaskType({ companyId: 'co-x' }, outcomesDep([
    { task_type: 'report.operational_status', result_status: 'FAILED',
      failure_code: 'handler_threw', failure_error: 'payload.facts must be an array',
      submitted_at: '2026-12-19T02:20:00Z' },
  ]));
  assert.notEqual(r.taskType, 'report.operational_status');
  assert.equal(r.taskType, 'report.employee_task_status');
  assert.ok(r.blocked.some((b) => /payload.facts/.test(b.error)),
    'the reason it was blocked is carried, not just the fact of it');
});

test('a LATER success clears an earlier failure — the newest terminal outcome decides', async () => {
  const r = await OF.selectNextTaskType({ companyId: 'co-x' }, outcomesDep([
    // newest first, as the query returns them
    { task_type: 'report.operational_status', result_status: 'SUCCEEDED',
      submitted_at: '2026-12-19T03:00:00Z' },
    { task_type: 'report.operational_status', result_status: 'FAILED',
      failure_code: 'handler_threw', submitted_at: '2026-12-19T02:20:00Z' },
  ]));
  assert.equal(r.blocked.length, 0, 'a fixed type must become selectable again');
});

test('when every candidate is failing it DECLINES, and queues nothing', async () => {
  const rows = OF.CYCLE_TASK_TYPES.map((t) => ({
    task_type: t, result_status: 'FAILED', failure_code: 'handler_threw',
    failure_error: 'still broken', submitted_at: '2026-12-19T02:20:00Z',
  }));
  const r = await OF.selectNextTaskType({ companyId: 'co-x' }, outcomesDep(rows));
  assert.equal(r.decline, true);
  assert.equal(r.reason, 'every_candidate_failing');
  assert.equal(r.taskType, undefined, 'a decline must not also carry a type to queue');
});

test('an unreadable outcome history declines rather than choosing blind', async () => {
  const r = await OF.selectNextTaskType({ companyId: 'co-x' },
    { query: async () => { throw new Error('relation does not exist'); } });
  assert.equal(r.decline, true);
  assert.equal(r.reason, 'outcomes_unreadable');
});

test('a never-run type is preferred, then the least recently succeeded', async () => {
  const never = await OF.selectNextTaskType({ companyId: 'co-x' }, outcomesDep([
    { task_type: 'report.operational_status', result_status: 'SUCCEEDED',
      submitted_at: '2026-12-19T03:00:00Z' },
  ]));
  assert.equal(never.taskType, 'report.employee_task_status');
  assert.equal(never.basis, 'never_run');

  const rotate = await OF.selectNextTaskType({ companyId: 'co-x' }, outcomesDep([
    { task_type: 'report.employee_task_status', result_status: 'SUCCEEDED',
      submitted_at: '2026-12-19T05:00:00Z' },
    { task_type: 'report.operational_status', result_status: 'SUCCEEDED',
      submitted_at: '2026-12-18T05:00:00Z' },
  ]));
  assert.equal(rotate.taskType, 'report.operational_status');
  assert.equal(rotate.basis, 'least_recently_succeeded');
});

test('selection requires a company — it cannot answer for "whichever"', async () => {
  await assert.rejects(() => OF.selectNextTaskType({}, outcomesDep([])), /companyId/);
});

// ── AN UNMEASURED FIGURE STAYS UNMEASURED ──────────────────────────────────

test('a reader that fails yields an unavailable fact with a NULL value, never a zero', async () => {
  // Only the workforce read fails. The others still answer, so this also proves the measurements
  // are isolated from one another rather than all-or-nothing.
  // The workforce read is singled out by a COLUMN only it selects, not by its table name: naming a
  // kernel table in SQL-shaped text here would trip check-office-scope-discipline, and exempting
  // this file to get around that would blunt the check for everything else in it.
  const deps = {
    query: async (sql) => {
      if (/eligible_categories/.test(sql)) throw new Error('permission denied for the directory');
      return { rows: [] };
    },
  };
  const { as_of, facts } = await OF.gatherOperationalFacts({ companyId: 'co-x' }, {}, deps);

  assert.match(as_of, /^\d{4}-\d{2}-\d{2}$/);
  const wf = facts.find((f) => f.kind === 'workforce');
  assert.equal(wf.status, OF.UNAVAILABLE);
  assert.equal(wf.value, null, '0 and "we could not tell" are different sentences');
  assert.match(wf.detail, /permission denied/, 'the reason travels with the fact');

  assert.ok(facts.some((f) => f.status === OF.MEASURED),
    'one failing reader must not take the whole report down');
  // And the gathered shape must satisfy the handler it is built for.
  assert.deepEqual(OF.validateCyclePayload('report.operational_status', { as_of, facts }), []);
});

test('gathered facts carry a kind, which is the one hard requirement the handler makes on each', async () => {
  const { facts } = await OF.gatherOperationalFacts({ companyId: 'co-x' }, {},
    { query: async () => ({ rows: [] }) });
  assert.ok(facts.length > 0);
  for (const f of facts) assert.ok(f.kind, `a fact arrived without a kind: ${JSON.stringify(f)}`);
});

test('the as_of day can be pinned, so a report is filed for the day it describes', async () => {
  const { as_of } = await OF.gatherOperationalFacts({ companyId: 'co-x' },
    { asOf: '2026-01-02' }, { query: async () => ({ rows: [] }) });
  assert.equal(as_of, '2026-01-02');
});

// ── PROCUREMENT: BUSINESS WORK, AND THE BOUNDARY IT NEEDS ──────────────────

const SE_STUB = {
  SQL: { rfq: 'rfq', suppliers: 'suppliers', consumed: 'consumed', replies: 'replies', dmf: 'dmf' },
  dmfTerms: () => ({ exact: [], like: [] }),
  approvalsForRfq: async () => [],
  buildEvidence: ({ suppliers }) => suppliers.map((s) => ({
    supplier: s,
    eligible: s.id !== 'sup-consumed',
    dmfSafe: s.id === 'sup-a' ? [{ dmf_number: '1' }] : [],
    sent: 5, replied: 3,
  })),
};

function procurementDeps({ ownerSlugFound = true, rfqOpen = true } = {}) {
  return {
    supplierEvidence: SE_STUB,
    query: async (sql, params) => {
      if (/FROM companies WHERE slug/.test(sql)) {
        return { rows: ownerSlugFound ? [{ id: 'co-owner' }] : [] };
      }
      if (/FROM rfq_requests WHERE status/.test(sql)) {
        return { rows: rfqOpen ? [{ id: 'rfq-1' }] : [] };
      }
      if (sql === 'rfq') return { rows: [{ id: 'rfq-1', molecule_name: 'Clopidogrel', gmp_required: 1 }] };
      if (sql === 'suppliers') {
        return { rows: [
          { id: 'sup-a', name: 'A Labs', gmp_certified: 1, avg_response_days: 2 },
          { id: 'sup-consumed', name: 'Consumed Ltd', gmp_certified: 1, avg_response_days: 2 },
        ] };
      }
      return { rows: [] };
    },
  };
}

test('procurement refuses to build for a company that does not own the single-tenant tables', async () => {
  await assert.rejects(
    () => OF.gatherProcurementCandidates({ companyId: 'co-synthetic-acceptance' }, {}, procurementDeps()),
    /carry no company_id and belong to/,
    'real supplier records must not be assembled for another company, synthetic least of all');
});

test('and it builds for the company that does own them', async () => {
  const p = await OF.gatherProcurementCandidates({ companyId: 'co-owner' }, {}, procurementDeps());
  assert.equal(p.rfq_id, 'rfq-1');
  assert.deepEqual(OF.validateCyclePayload('analysis.procurement', p), []);
});

test('a supplier already consumed by a live attempt is not ranked', async () => {
  const p = await OF.gatherProcurementCandidates({ companyId: 'co-owner' }, {}, procurementDeps());
  assert.deepEqual(p.candidates.map((c) => c.supplier_id), ['sup-a'],
    'ranking a supplier we cannot contact would top the list with an unusable choice');
});

test('approvals is left unset rather than invented, so it cannot reorder anything', async () => {
  const p = await OF.gatherProcurementCandidates({ companyId: 'co-owner' }, {}, procurementDeps());
  for (const c of p.candidates) {
    assert.equal(Object.prototype.hasOwnProperty.call(c, 'approvals'), false);
  }
});

test('no open RFQ refuses rather than ranking an empty list', async () => {
  await assert.rejects(
    () => OF.gatherProcurementCandidates({ companyId: 'co-owner' }, {}, procurementDeps({ rfqOpen: false })),
    /awaiting a supplier decision/);
});

test('procurement is not an applicable type for a company that does not own the data', async () => {
  const forOther = await OF.applicableTaskTypes({ companyId: 'co-synthetic-acceptance' }, procurementDeps());
  assert.ok(!forOther.includes('analysis.procurement'));
  assert.ok(forOther.includes('report.operational_status'), 'the reports still apply to every company');

  const forOwner = await OF.applicableTaskTypes({ companyId: 'co-owner' }, procurementDeps());
  assert.ok(forOwner.includes('analysis.procurement'));
});

test('applicability fails CLOSED when the owner cannot be resolved', async () => {
  const types = await OF.applicableTaskTypes({ companyId: 'co-owner' },
    procurementDeps({ ownerSlugFound: false }));
  assert.ok(!types.includes('analysis.procurement'),
    'an unreadable owner lookup must not make single-tenant data available');
});

test('selection never offers a company a type that does not apply to it', async () => {
  const deps = procurementDeps();
  const base = deps.query;
  deps.query = async (sql, params) => {
    if (/FROM worker_tasks/.test(sql) || /worker_results/.test(sql)) return { rows: [] };
    return base(sql, params);
  };
  const r = await OF.selectNextTaskType({ companyId: 'co-synthetic-acceptance' }, deps);
  assert.notEqual(r.taskType, 'analysis.procurement');
});
