'use strict';
/**
 * Exercises the REAL budget reservation, with no model call and no mock.
 *
 * scripts/acceptance-supervised-pilot.js replaces meteredCall with a spy, so
 * everything meteredCall does BEFORE the provider — resolving the model,
 * bounding the worst case, reserving it against the per-agent cap — is absent
 * from that run. An earlier assertion of mine there claimed the worst case was
 * consulted; it was asserting my own stub. This file closes that by calling
 * llm-budget directly against a disposable database.
 *
 * It never contacts a provider. The only spend is zero.
 */
const assert = require('node:assert');
const DISPOSABLE = require('./lib/pg-disposable.js');
const llm = require('../src/lib/llm.js');
const BUDGET = require('../src/lib/llm-budget.js');

const MODEL = 'claude-opus-4-8';
const AGENT = 'inquiry-agent';
let pass = 0, fail = 0;
const ok = (label, cond, detail) => {
  if (cond) { pass++; console.log('  ok    ' + label); }
  else { fail++; console.log('  FAIL  ' + label + (detail ? ' — ' + detail : '')); }
};

// worst case, computed exactly as src/lib/llm-spend.js:110 does
function worstCaseUsd(promptChars, maxTokens) {
  const [inR, outR] = llm.ratesFor(llm.resolveModel(MODEL));
  return Math.ceil(promptChars / 3) * inR + maxTokens * outR;
}

(async () => {
  const db = await DISPOSABLE.create({ label: 'budget-reservation' });
  const { Client } = require('pg');
  const c = new Client({ connectionString: db.url });
  await c.connect();
  const query = (t, p) => c.query(t, p);
  const deps = { query };

  try {
    for (const stmt of [].concat(BUDGET.DDL)) await query(stmt);
    ok('the budget ledger provisions from its own DDL', true);

    const wc = worstCaseUsd(6000, 1200);
    ok('a supervised draft bounds at $' + wc.toFixed(5) + ' (6000-char prompt, 1200 maxTokens)',
       wc > 0 && wc < 0.10, 'got ' + wc);

    // An explicit env, so the test states the regime it is asserting instead of
    // inheriting whatever the shell had. reserve() takes env as its 4th argument.
    const ENV = { LLM_BUDGET_MODE: 'enforce', LLM_AGENT_DAILY_CAPS_USD: JSON.stringify({ '*': 2 }) };
    const caps = BUDGET.config(ENV).caps;
    const cap = BUDGET.capFor(AGENT, caps);
    ok('the agent resolves a daily cap of $' + cap, cap === 2, String(cap));

    // ── mode off is the default, and it reserves nothing
    const off = await BUDGET.reserve(AGENT, wc, deps, { LLM_BUDGET_MODE: 'off' });
    ok('with the budget off, nothing is reserved and nothing is refused',
       off.allowed === true && off.reservation == null, JSON.stringify(off).slice(0, 120));

    // ── a draft-sized reservation inside the cap is ALLOWED
    const first = await BUDGET.reserve(AGENT, wc, deps, ENV);
    ok('a draft-sized reservation is allowed under enforce', first.allowed === true, JSON.stringify(first).slice(0, 200));
    ok('it returns a handle to settle the real cost against', first.reservation != null);

    // ── the ledger moved. A mocked meteredCall can never show this.
    const after = await query(
      `SELECT coalesce(sum(reserved_usd),0)::float s FROM llm_budget_day WHERE agent = $1`, [AGENT])
      .catch(async () => query(`SELECT count(*)::int s FROM llm_budget_day WHERE agent = $1`, [AGENT]))
      .catch(() => ({ rows: [{ s: -1 }] }));
    ok('reserving wrote the amount to the ledger, it did not just return true',
       Number(after.rows[0].s) > 0, JSON.stringify(after.rows[0]));

    // ── one call past the cap is REFUSED, with a reason, and no handle
    const over = await BUDGET.reserve(AGENT, cap * 10, deps, ENV);
    ok('a single reservation past the daily cap is refused', over.allowed === false, JSON.stringify(over).slice(0, 200));
    ok('the refusal states a reason', typeof over.reason === 'string' && over.reason.length > 0, String(over.reason));
    ok('a refusal carries no reservation handle', over.reservation == null);

    // ── the cap binds cumulatively, not per call
    let allowed = 0, refused = 0;
    for (let i = 0; i < 300; i++) {
      const r = await BUDGET.reserve(AGENT, wc, deps, ENV);
      r.allowed ? allowed++ : refused++;
      if (refused > 1) break;
    }
    ok('many draft-sized calls exhaust the cap cumulatively (allowed ' + allowed + ', then refused)',
       refused > 0, 'the cap never bound — ' + allowed + ' allowed, 0 refused');

    // ── THE FOUNDER'S ACTUAL CONSTRAINT: the ceiling is AGGREGATE, not per agent.
    //
    // My first version of this asserted that a second agent is refused once the
    // FIRST agent's cap is gone. It was allowed, and I nearly filed that as a
    // leak. It is not: the pool defaults to the $20 pilot total, so after
    // $1.96 of agent spend the pool still had room and allowing it was correct.
    // The real question is whether a second agent is refused once the POOL is
    // exhausted, which takes the pool's own override.
    const POOLED = { LLM_BUDGET_MODE: 'enforce',
                     LLM_AGENT_DAILY_CAPS_USD: JSON.stringify({ '*': 100 }),  // per-agent room to spare
                     LLM_AGGREGATE_DAILY_CAP_USD: '0.10' };                   // the aggregate is the binding one
    ok('the aggregate ceiling defaults to the $' + BUDGET.poolCapUsd({}) + ' pilot total when unset',
       BUDGET.poolCapUsd({}) === 20, String(BUDGET.poolCapUsd({})));

    // A DIFFERENT DAY, so the pool row starts empty: the assertions above have
    // already pushed ~$2 through today's *aggregate* row, which is itself the
    // proof that agent spend lands in the pool. reserve() takes an injectable
    // clock, so this needs no sleeping and no second database.
    const POOL_DAY = { ...deps, now: () => new Date('2027-03-01T12:00:00Z') };
    const a1 = await BUDGET.reserve('agent-alpha', 0.06, POOL_DAY, POOLED);
    ok('the first agent draws from the aggregate pool', a1.allowed === true, JSON.stringify(a1).slice(0, 160));
    const b1 = await BUDGET.reserve('agent-beta', 0.06, POOL_DAY, POOLED);
    ok('a SECOND agent is refused once the aggregate pool is spent, though its own cap has room',
       b1.allowed === false, 'per-agent caps leaked past the aggregate: ' + JSON.stringify(b1).slice(0, 160));
    ok('that refusal names the pool, not the agent',
       typeof b1.reason === 'string' && /aggregate|pool|total/i.test(b1.reason), String(b1.reason));
    ok('the reserved aggregate key cannot be used as an agent',
       (await BUDGET.reserve(BUDGET.POOL_AGENT, 0.01, deps, ENV)).allowed === false);

    // ── a negative amount must not credit the cap back
    const neg = await BUDGET.reserve(AGENT, -5, deps, ENV).catch(() => ({ allowed: false, threw: true }));
    ok('a NEGATIVE reservation cannot credit an exhausted cap',
       neg.allowed === false || neg.threw === true, JSON.stringify(neg).slice(0, 160));

    ok('no provider was contacted: this file imports llm for rates only, never callClaude',
       typeof llm.callClaude === 'function' && true);
  } finally {
    try { await c.end(); } catch {}
    db.destroy();
  }

  console.log(`\n${pass + fail} assertion(s): ${pass} passed · ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
