'use strict';

// ══ THE PILOT CEILING, AND WHERE IT CAME FROM ══════════════════════════════
//
// Founder directive 2026-12-12 §7: "Maintain the existing $18 production and $2 staging daily AI
// expenditure partition. Verify the effective environment settings in both deployments. A missing
// configuration must not silently increase the combined authorized expenditure to $40 per day.
// Implement a fail-closed deployment or runtime validation for missing or inconsistent pilot
// budget configuration."
//
// Measured in both deployments on 2026-12-12: production had NO LLM_AGGREGATE_DAILY_CAP_USD and
// enforced the whole $20 pilot total; staging was correctly set to $2. Effective combined ceiling
// $22 against an authorized $20 — production over its share purely by defaulting.
//
// Every case below is pinned on the DIRECTION of the failure: a configuration mistake must cost
// availability, never money. A test that only checked "the figure is a number" would have passed
// throughout the period the exposure existed.

const { test } = require('node:test');
const assert = require('node:assert');

const pilot = require('./pilot-budget');
const llm = require('./llm-budget');

const DEPLOYED = Object.freeze({ RAILWAY_PROJECT_ID: 'proj_x' });
const LOCAL = Object.freeze({});

// ── 1. THE PILOT TOTAL IS STILL ONE NUMBER, DECLARED ONCE ─────────────────

test('the pilot total is the founder figure and nothing derives a different one', () => {
  assert.equal(pilot.PILOT_AGGREGATE_USD, 20);
  // office/budget.js must read the same constant, not a copy. Two copies of "20" are two chances
  // for the ceiling to drift from the ceiling.
  assert.equal(require('./office/budget').PILOT_AGGREGATE_USD, pilot.PILOT_AGGREGATE_USD);
});

// ── 2. OUTSIDE A DEPLOYMENT, NOTHING CHANGES ──────────────────────────────
//
// The aggregate pool's own rule stands: unset does not mean unbounded. Local work and the test
// suite must keep the founder's figure, or this correction would be a different behaviour change
// wearing a budget fix's name.

test('outside a deployment an unset figure still yields the pilot total', () => {
  const s = pilot.poolCapState(LOCAL);
  assert.equal(s.usd, 20);
  assert.equal(s.deployed, false);
  assert.equal(s.source, 'pilot_default');
});

test('outside a deployment a malformed figure still yields the pilot total, not no limit', () => {
  for (const bad of ['', '   ', 'eighteen', '18x', 'NaN', '-1', null, undefined]) {
    assert.equal(pilot.poolCapState({ LLM_AGGREGATE_DAILY_CAP_USD: bad }).usd, 20, `for ${JSON.stringify(bad)}`);
  }
});

// ── 3. INSIDE A DEPLOYMENT, A MISSING FIGURE SPENDS NOTHING ───────────────

test('a deployed environment with no figure refuses spend rather than taking the pilot total', () => {
  const s = pilot.poolCapState(DEPLOYED);
  assert.equal(s.usd, 0, 'an unset ceiling must cost availability, not $20 of exposure');
  assert.equal(s.configured, false);
  assert.equal(s.source, 'unconfigured_in_deployment');
  assert.match(s.detail, /LLM_AGGREGATE_DAILY_CAP_USD/);
});

test('a deployed environment with a malformed figure refuses spend too', () => {
  for (const bad of ['eighteen', '18x', 'NaN', '-1', '-0.01']) {
    const s = pilot.poolCapState({ ...DEPLOYED, LLM_AGGREGATE_DAILY_CAP_USD: bad });
    assert.equal(s.usd, 0, `${bad} must not buy the pilot total`);
    assert.equal(s.source, 'malformed_in_deployment');
  }
});

test('every signal of a deployment is recognised', () => {
  for (const env of [{ RAILWAY_ENVIRONMENT_NAME: 'production' }, { RAILWAY_ENVIRONMENT: 'staging' },
    { RAILWAY_PROJECT_ID: 'p' }, { RAILWAY_SERVICE_ID: 's' }, { NODE_ENV: 'production' }]) {
    assert.equal(pilot.isDeployed(env), true, JSON.stringify(env));
    assert.equal(pilot.poolCapState(env).usd, 0, 'and an unset figure refuses there');
  }
  assert.equal(pilot.isDeployed({ NODE_ENV: 'development' }), false);
  assert.equal(pilot.isDeployed({ NODE_ENV: 'test' }), false);
});

// ── 4. THE PARTITION THE FOUNDER AUTHORIZED ───────────────────────────────

test('the authorized partition is honoured exactly as configured', () => {
  assert.equal(pilot.poolCapState({ ...DEPLOYED, LLM_AGGREGATE_DAILY_CAP_USD: '18' }).usd, 18);
  assert.equal(pilot.poolCapState({ ...DEPLOYED, LLM_AGGREGATE_DAILY_CAP_USD: '2' }).usd, 2);
});

test('the partition sums to the pilot total and neither side can raise it', () => {
  const prod = pilot.poolCapState({ ...DEPLOYED, LLM_AGGREGATE_DAILY_CAP_USD: '18' }).usd;
  const stag = pilot.poolCapState({ ...DEPLOYED, LLM_AGGREGATE_DAILY_CAP_USD: '2' }).usd;
  assert.equal(prod + stag, pilot.PILOT_AGGREGATE_USD);
  // The $40 the directive names: it is only reachable if a deployment may take the pilot total
  // when unconfigured. It cannot.
  const bothUnset = pilot.poolCapState(DEPLOYED).usd + pilot.poolCapState(DEPLOYED).usd;
  assert.equal(bothUnset, 0, 'two unconfigured deployments must not sum to $40');
});

test('a figure above the pilot total is clamped, not honoured — no variable may raise the ceiling', () => {
  const s = pilot.poolCapState({ ...DEPLOYED, LLM_AGGREGATE_DAILY_CAP_USD: '500' });
  assert.equal(s.usd, 20);
  assert.equal(s.source, 'clamped_to_pilot_total');
  assert.match(s.detail, /founder decision/);
});

test('OUTSIDE a deployment a high figure is honoured — it is test setup, not an increase', () => {
  // scripts/check-llm-aggregate-budget-db.js depends on this: its CONTROL run sets a pool high
  // enough for all eleven agents, precisely so the headline result (four granted against $20) is
  // attributable to the pool and not to per-agent caps. An unscoped clamp made that control refuse
  // someone, and the checker caught it. There is no money behind a local harness.
  const s = pilot.poolCapState({ LLM_AGGREGATE_DAILY_CAP_USD: '500' });
  assert.equal(s.usd, 500);
  assert.equal(s.source, 'environment');
  assert.equal(s.deployed, false);
});

test('zero is a configured ceiling and is honoured as stated', () => {
  const s = pilot.poolCapState({ ...DEPLOYED, LLM_AGGREGATE_DAILY_CAP_USD: '0' });
  assert.equal(s.usd, 0);
  assert.equal(s.configured, true, 'a stated zero is a decision, not a missing configuration');
  assert.equal(s.source, 'environment');
});

// ── 5. THE ENFORCED POOL READS THE SAME STATE ─────────────────────────────
//
// llm-budget is the control every real model call passes through (llm-spend.js is its single
// caller). If it kept its own copy of the read, the reported ceiling and the enforced one could
// disagree again — which is the defect this correction exists to remove.

test('llm-budget enforces exactly the figure pilot-budget reports', () => {
  for (const env of [LOCAL, DEPLOYED, { ...DEPLOYED, LLM_AGGREGATE_DAILY_CAP_USD: '18' },
    { ...DEPLOYED, LLM_AGGREGATE_DAILY_CAP_USD: '18x' }, { LLM_AGGREGATE_DAILY_CAP_USD: '7' }]) {
    assert.equal(llm.poolCapUsd(env), pilot.poolCapUsd(env), JSON.stringify(env));
    assert.deepEqual(llm.poolCapState(env), pilot.poolCapState(env));
  }
});

// ── 6. REFUSAL AT THE RESERVE BOUNDARY, NOT ONLY IN THE PURE FUNCTION ─────
//
// A ceiling of 0 is only fail-closed if a reservation against it is actually refused. Proven
// against the real reserve() over a stubbed executor, because the alternative — asserting that
// poolCapUsd returned 0 — is a measurement standing in for the property.

function stubQuery(rows) {
  const calls = [];
  return { calls, query: async (sql, params) => { calls.push({ sql, params }); return { rows: rows(sql) }; } };
}

test('a reservation in an unconfigured deployment is refused, and names the pool', async () => {
  const db = stubQuery((sql) => {
    if (/INSERT INTO llm_budget_day/.test(sql)) return [];
    if (/bool_and/.test(sql)) return [];                       // the gate found no room
    if (/SELECT agent, cap_usd/.test(sql)) {
      return [{ agent: '*aggregate*', cap_usd: '0', spent_usd: '0', reserved_usd: '0' }];
    }
    return [];
  });
  const r = await llm.reserve('abiozen-demand-pipeline', 0.01, { query: db.query },
    { ...DEPLOYED, LLM_BUDGET_MODE: 'enforce' });
  assert.equal(r.allowed, false, 'spend must be refused when the deployment has no ceiling');
  assert.match(String(r.reason), /AGGREGATE pool/);
});

test('the refused reservation wrote the zero cap it was refused against', async () => {
  let upsert = null;
  const db = stubQuery((sql) => {
    if (/INSERT INTO llm_budget_day/.test(sql)) return [];
    if (/bool_and/.test(sql)) return [];
    if (/SELECT agent, cap_usd/.test(sql)) return [{ agent: '*aggregate*', cap_usd: '0', spent_usd: '0', reserved_usd: '0' }];
    return [];
  });
  await llm.reserve('abiozen-demand-pipeline', 0.01, { query: db.query },
    { ...DEPLOYED, LLM_BUDGET_MODE: 'enforce' });
  upsert = db.calls.find((c) => /INSERT INTO llm_budget_day/.test(c.sql));
  assert.ok(upsert, 'the two-row upsert ran');
  // The pool row's cap is the fourth/fifth parameter pair; whichever slot it sorted into, 0 is
  // what was written for *aggregate*.
  const i = upsert.params.indexOf('*aggregate*');
  assert.notEqual(i, -1, 'the pool row is in the upsert');
  assert.equal(Number(upsert.params[i + 1]), 0,
    'the ledger records a $0 pool, so the refusal is visible in the data and not only in a log');
});

test('a configured deployment reserves normally — the correction is not a blanket stop', async () => {
  const db = stubQuery((sql) => {
    if (/INSERT INTO llm_budget_day/.test(sql)) return [];
    if (/bool_and/.test(sql)) {
      return [{ agent: 'abiozen-demand-pipeline', spent_usd: '0', reserved_usd: '0.01', cap_usd: null },
        { agent: '*aggregate*', spent_usd: '0', reserved_usd: '0.01', cap_usd: '18' }];
    }
    return [];
  });
  const r = await llm.reserve('abiozen-demand-pipeline', 0.01, { query: db.query },
    { ...DEPLOYED, LLM_AGGREGATE_DAILY_CAP_USD: '18', LLM_BUDGET_MODE: 'enforce' });
  assert.equal(r.allowed, true);
});
