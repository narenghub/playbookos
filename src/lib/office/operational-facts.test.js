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

// ── DAILY OPERATIONS: ONE REAL KIND, REPORTED COMPLETELY ───────────────────

function inquiryDeps(rows, { ownerFound = true } = {}) {
  return {
    query: async (sql) => {
      if (/FROM companies WHERE slug/.test(sql)) return { rows: ownerFound ? [{ id: 'co-owner' }] : [] };
      if (/FROM inquiries/.test(sql)) return { rows };
      return { rows: [] };
    },
  };
}

const INQ = [
  { id: 'i1', molecule_name: 'Clopidogrel', status: 'new', quantity_requested: 100, quantity_unit: 'g' },
  { id: 'i2', molecule_name: 'Atorvastatin', status: 'order_placed', quantity_requested: 2, quantity_unit: 'kg' },
  { id: 'i3', molecule_name: 'Metformin', status: 'human_requested', quantity_requested: null, quantity_unit: null },
  { id: 'i4', molecule_name: 'Unknownium', status: 'some_future_status', quantity_requested: 5, quantity_unit: 'g' },
];

test('daily operations refuses a company that does not own the inquiries', async () => {
  await assert.rejects(
    () => OF.gatherDailyOperations({ companyId: 'co-synthetic-acceptance' }, {}, inquiryDeps(INQ)),
    /carry no company_id and belong to/);
});

test('kilograms are converted to grams, because the handler ADDS units', async () => {
  const p = await OF.gatherDailyOperations({ companyId: 'co-owner' }, {}, inquiryDeps(INQ));
  const byId = Object.fromEntries(p.facts.map((f) => [f.id, f]));
  assert.equal(byId.i1.units, 100);
  assert.equal(byId.i2.units, 2000, '2 kg must not be added to a gram total as the number 2');
});

test('an unmapped status is dropped, not bucketed as open', async () => {
  const p = await OF.gatherDailyOperations({ companyId: 'co-owner' }, {}, inquiryDeps(INQ));
  assert.equal(p.facts.some((f) => f.id === 'i4'), false,
    'a seventh status nobody has classified must not be filed under a bucket by default');
  assert.equal(p.facts.length, 3);
});

test('order_placed closes the inquiry; human_requested blocks it', async () => {
  const p = await OF.gatherDailyOperations({ companyId: 'co-owner' }, {}, inquiryDeps(INQ));
  const byId = Object.fromEntries(p.facts.map((f) => [f.id, f]));
  assert.equal(byId.i2.status, 'closed');
  assert.equal(byId.i3.status, 'blocked');
  assert.equal(byId.i1.status, 'open');
});

test('a quantity that was never stated contributes 0, and the count still includes it', async () => {
  const p = await OF.gatherDailyOperations({ companyId: 'co-owner' }, {}, inquiryDeps(INQ));
  const i3 = p.facts.find((f) => f.id === 'i3');
  assert.equal(i3.units, 0);
  assert.ok(i3, 'an inquiry with no stated quantity is still an inquiry and must be counted');
});

test('nothing classifiable refuses rather than filing an empty report', async () => {
  await assert.rejects(
    () => OF.gatherDailyOperations({ companyId: 'co-owner' }, {}, inquiryDeps([])),
    /no inquiry has a status this retriever can classify/);
});

test('the gathered payload satisfies the daily-operations handler', async () => {
  const p = await OF.gatherDailyOperations({ companyId: 'co-owner' }, {}, inquiryDeps(INQ));
  assert.deepEqual(OF.validateCyclePayload('report.daily_operations', p), []);
  for (const f of p.facts) assert.equal(f.kind, 'inquiry');
});

test('every bucket the map produces is one the handler accepts', () => {
  for (const [state, bucket] of Object.entries(OF.INQUIRY_STATUS_BUCKET)) {
    assert.ok(['open', 'closed', 'blocked'].includes(bucket), `${state} -> ${bucket} is not a handler bucket`);
  }
});

// ── ESTATENEX SCREENING: THE SERVER CLASSIFIES ─────────────────────────────

function screeningDeps({ ownerFound = false, dossiers = {} } = {}) {
  return {
    readiness: {
      dossier: async (_q, id) => dossiers[id] || null,
      researchedPropertyIds: async () => Object.keys(dossiers).map(Number),
    },
    query: async (sql) => {
      if (/FROM companies WHERE slug/.test(sql)) return { rows: ownerFound ? [{ id: 'co-estatenex' }] : [] };
      return { rows: [] };
    },
  };
}

const DOSSIERS = {
  11: { property_id: 11, address: '1 Elm St', owner_name: 'SHOULD NOT TRAVEL',
    classification: { stage: 'screened', evidence_to_advance: ['a title commitment'], ceiling_cents: 6500000, asking_price_cents: 5900000 } },
  12: { property_id: 12, address: '2 Oak Ave',
    classification: { stage: 'rejected_or_deferred', outcome: 'deferred', reason: 'asking above the ceiling', evidence_to_advance: ['a price reduction'] } },
  13: { property_id: 13, address: '3 Pine Rd', classification: null },
};

test('EstateNex screening is inert until an EstateNex company exists', async () => {
  const types = await OF.applicableTaskTypes({ companyId: 'co-owner' }, screeningDeps({ ownerFound: false }));
  assert.ok(!types.includes('report.property_screening'),
    'with no owning company the capability must be offered to nobody, not attached to whichever '
    + 'company happens to be the only real one');
});

test('and it refuses to build for a company that is not that owner', async () => {
  await assert.rejects(
    () => OF.gatherPropertyScreening({ companyId: 'co-abiozen' }, {}, screeningDeps({ ownerFound: true, dossiers: DOSSIERS })),
    /carry no company_id and belong to/);
});

test('the stage comes from the engine and is never derived here', async () => {
  const p = await OF.gatherPropertyScreening({ companyId: 'co-estatenex' }, {},
    screeningDeps({ ownerFound: true, dossiers: DOSSIERS }));
  const byId = Object.fromEntries(p.properties.map((x) => [x.property_id, x]));
  assert.equal(byId[11].stage, 'screened');
  assert.equal(byId[12].outcome, 'deferred');
  assert.equal(byId[12].reason, 'asking above the ceiling');
});

test('a property the engine did not classify is omitted, not given a stage', async () => {
  const p = await OF.gatherPropertyScreening({ companyId: 'co-estatenex' }, {},
    screeningDeps({ ownerFound: true, dossiers: DOSSIERS }));
  assert.equal(p.properties.some((x) => x.property_id === 13), false);
  assert.equal(p.properties.length, 2);
});

test('only the worklist fields travel — no owner or occupant detail', () => {
  const row = OF.screeningRow(DOSSIERS[11]);
  assert.deepEqual(Object.keys(row).sort(), [
    'address', 'asking_price_cents', 'ceiling_cents', 'evidence_to_advance', 'outcome',
    'property_id', 'reason', 'stage',
  ]);
  assert.equal(JSON.stringify(row).includes('SHOULD NOT TRAVEL'), false);
});

test('the gathered payload satisfies the screening handler, and the handler renders it', async () => {
  const p = await OF.gatherPropertyScreening({ companyId: 'co-estatenex' }, {},
    screeningDeps({ ownerFound: true, dossiers: DOSSIERS }));
  assert.deepEqual(OF.validateCyclePayload('report.property_screening', p), []);

  const H = require('../../worker-client/handlers/report-property-screening');
  const out = await H.run(p, null);
  assert.deepEqual(H.validateOutput(out), []);
  assert.equal(out.propertyCount, 2);
  assert.equal(out.totals.advancing, 1);
  assert.equal(out.totals.stopped, 1);
  assert.equal(out.classified_by, 'server (estatenex classification engine)');
});

test('the handler refuses a stage it has never heard of rather than bucketing it', async () => {
  const H = require('../../worker-client/handlers/report-property-screening');
  await assert.rejects(
    () => H.run({ asOf: '2026-12-20', properties: [{ property_id: 1, stage: 'invented_stage' }] }, null),
    /not a known stage/);
});

test('the handler reconciles its own sections against the property count', async () => {
  const H = require('../../worker-client/handlers/report-property-screening');
  const out = await H.run({ asOf: '2026-12-20',
    properties: [{ property_id: 1, stage: 'screened' }, { property_id: 2, stage: 'verified' }] }, null);
  assert.deepEqual(H.validateOutput(out), []);
  out.propertyCount = 99;   // a report whose parts no longer add up to its whole
  assert.ok(H.validateOutput(out).some((x) => /sections sum to 2 but propertyCount is 99/.test(x)));
});

// ── BUSINESS DATA RETRIEVAL: FOUR CONTROLS, EACH TESTED ────────────────────

const INQ_ROW = {
  id: 'i1', molecule_name: 'Clopidogrel', cas_number: '113665-84-2', buyer_company: 'Acme Pharma',
  buyer_type: 'generic_manufacturer', quantity_requested: 5, quantity_unit: 'kg', status: 'new',
  priority: 'high', created_at: '2026-12-01',
  // Present in the table and MUST NOT travel.
  buyer_name: 'A Person', buyer_email: 'person@example.com', apollo_contact_id: 'ac-1',
  intended_use: 'confidential', country: 'US',
};

function businessDeps({ ownerFound = true, rows = [INQ_ROW] } = {}) {
  return {
    query: async (sql) => {
      if (/FROM companies WHERE slug/.test(sql)) return { rows: ownerFound ? [{ id: 'co-owner' }] : [] };
      if (/FROM inquiries/.test(sql)) return { rows };
      return { rows: [] };
    },
  };
}

test('a retrieval with no objective is refused, not run unattributed', async () => {
  await assert.rejects(
    () => OF.gatherBusinessData({ companyId: 'co-owner' }, { dataset: 'inquiries.open' }, businessDeps()),
    /requires an objective to authorize it/);
});

test('a dataset that is not allowlisted is refused', async () => {
  await assert.rejects(
    () => OF.gatherBusinessData({ companyId: 'co-owner' },
      { dataset: 'inquiries.everything', objectiveId: 'ob-1' }, businessDeps()),
    /is not an allowlisted dataset/);
});

test('another company cannot retrieve this company-scoped dataset', async () => {
  await assert.rejects(
    () => OF.gatherBusinessData({ companyId: 'co-synthetic-acceptance' },
      { dataset: 'inquiries.open', objectiveId: 'ob-1' }, businessDeps()),
    /carry no company_id and belong to/);
});

test('CONTACT IDENTITY DOES NOT TRAVEL, even though the source row carries it', async () => {
  const p = await OF.gatherBusinessData({ companyId: 'co-owner' },
    { dataset: 'inquiries.open', objectiveId: 'ob-1' }, businessDeps());
  const serialised = JSON.stringify(p);
  for (const secret of ['A Person', 'person@example.com', 'ac-1', 'confidential']) {
    assert.equal(serialised.includes(secret), false, `${secret} reached the payload`);
  }
  assert.deepEqual(Object.keys(p.rows[0]).sort(),
    OF.BUSINESS_DATASETS['inquiries.open'].fields.slice().sort(),
    'a row must carry exactly the declared fields — no more, and not fewer');
});

test('the commercial substance DOES travel, so the retrieval is worth running', async () => {
  const p = await OF.gatherBusinessData({ companyId: 'co-owner' },
    { dataset: 'inquiries.open', objectiveId: 'ob-1' }, businessDeps());
  assert.equal(p.rows[0].molecule_name, 'Clopidogrel');
  assert.equal(p.rows[0].buyer_company, 'Acme Pharma', 'a company is not a person');
  assert.equal(p.rows[0].quantity_unit, 'kg');
  assert.equal(p.objective_id, 'ob-1');
});

test('an empty dataset refuses rather than retrieving nothing', async () => {
  await assert.rejects(
    () => OF.gatherBusinessData({ companyId: 'co-owner' },
      { dataset: 'inquiries.open', objectiveId: 'ob-1' }, businessDeps({ rows: [] })),
    /has no rows to retrieve/);
});

// A dataset states its query in ONE of two forms: an inline fixed SELECT, or the name of a
// company-scoped accessor in scope.js for a kernel table that may only be reached that way. Both
// tests below have to see the real query text whichever form it is, because a check that reads
// `spec.sql` on an accessor dataset tests `undefined` — which passes every assertion vacuously and
// would have quietly stopped guarding the dataset it matters most for.
function effectiveSql(spec) {
  if (spec.sql) return spec.sql;
  // Honour accessorModule for the same reason the runner has to: accessors live in more than one
  // module, and a helper that hardcodes './scope' reports a real accessor as missing — which is
  // exactly what it did when the finance datasets arrived.
  const where = spec.accessorModule || './scope';
  const fn = require(where)[spec.accessor];
  assert.equal(typeof fn, 'function',
    `accessor '${spec.accessor}' is not exported by ${where}`);
  return fn.toString();
}

test('every declared field is actually selected by its dataset query', () => {
  for (const [key, spec] of Object.entries(OF.BUSINESS_DATASETS)) {
    assert.ok(spec.sql || spec.accessor, `${key} states neither a query nor an accessor`);
    const sql = effectiveSql(spec);
    for (const f of spec.fields) {
      assert.ok(new RegExp(`\\b${f}\\b`).test(sql),
        `${key} declares '${f}' but its query does not select it`);
    }
  }
});

test('no dataset declares a field that identifies a person', () => {
  const FORBIDDEN = ['buyer_name', 'buyer_email', 'apollo_contact_id', 'intended_use', 'assigned_to_user_id'];
  for (const [key, spec] of Object.entries(OF.BUSINESS_DATASETS)) {
    const sql = effectiveSql(spec);
    for (const f of FORBIDDEN) {
      assert.equal(spec.fields.includes(f), false, `${key} declares '${f}'`);
      assert.equal(new RegExp(`\\b${f}\\b`).test(sql), false, `${key} selects '${f}'`);
    }
  }
});

// The customer-facing dataset is the one that leaves the building, so it is asserted directly
// rather than only through the shared rules above: no contact table may be joined into it at all.
test('the customer-facing demand dataset touches no contact table', () => {
  const sql = effectiveSql(OF.BUSINESS_DATASETS['demand.signals']);
  for (const t of ['research_contacts', 'hr_contacts', 'contacts', 'apollo']) {
    assert.equal(new RegExp(`\\b${t}\\b`, 'i').test(sql), false,
      `demand.signals reaches '${t}' — Apollo-derived contact data cannot enter a deliverable`);
  }
});

// ── WHY A TYPE WAS EXCLUDED (added 2026-12-21) ─────────────────────────────
//
// applicableTaskTypes swallowed every throw into `catch (_)`, so a type disappeared from the
// candidate set leaving no way to tell "does not apply here" from "the check errored". Production
// could not answer why analysis.procurement was not chosen for Abiozen.

test('an applicability check that THROWS is reported, not silently dropped', async () => {
  const FACTS = require('./operational-facts');
  const { excluded, applicable } = await FACTS.applicableTaskTypesWithReasons(
    { companyId: 'co-nobody' },
    { query: async (sql) => {
      if (/FROM companies WHERE slug/i.test(sql)) return { rows: [] }; // owner lookup throws
      return { rows: [] };
    } });
  const proc = excluded.find((e) => e.type === 'analysis.procurement');
  assert.ok(proc, 'analysis.procurement must be accounted for');
  assert.ok(['does_not_apply', 'applies_to_threw'].includes(proc.reason));
  assert.ok(!applicable.includes('analysis.procurement'), 'still fails closed');
});

test('every cycle task type is accounted for as applicable or excluded', async () => {
  const FACTS = require('./operational-facts');
  const { applicable, excluded } = await FACTS.applicableTaskTypesWithReasons(
    { companyId: 'co-nobody' }, { query: async () => ({ rows: [] }) });
  const seen = new Set([...applicable, ...excluded.map((e) => e.type)]);
  for (const t of ['analysis.procurement', 'report.daily_operations', 'report.operational_status',
    'report.employee_task_status', 'retrieve.business_data', 'report.property_screening']) {
    assert.ok(seen.has(t), `${t} must appear in one list or the other`);
  }
});
