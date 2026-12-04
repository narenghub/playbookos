// Per-agent LLM budgets (PREPARED; LLM_BUDGET_MODE defaults to off).
//   node --test src/lib/llm-budget.test.js
//   TRIAGE_TEST_DATABASE_URL=postgres://… node --test src/lib/llm-budget.test.js   (real concurrency)
'use strict';
const assert = require('node:assert');
const { test } = require('node:test');
const B = require('./llm-budget');

test('off by default: nothing reserved, nothing refused', async () => {
  let calls = 0;
  const r = await B.reserve('a', 1, { query: async () => { calls++; return { rows: [] }; } }, {});
  assert.deepEqual([r.allowed, calls], [true, 0]);
});

test('enforce: a stopped agent is refused explicitly before anything is sent', async () => {
  const r = await B.reserve('triage', 0.01, { query: async () => ({ rows: [] }) }, { LLM_BUDGET_MODE: 'enforce', LLM_AGENT_STOP: 'triage' });
  assert.equal(r.allowed, false);
  assert.match(r.reason, /stopped/);
});

test('caps: per-agent value wins over "*", and an unlisted agent without "*" is uncapped', () => {
  assert.equal(B.capFor('a', { a: 2, '*': 9 }), 2);
  assert.equal(B.capFor('b', { a: 2, '*': 9 }), 9);
  assert.equal(B.capFor('b', { a: 2 }), null);
});

const DB = process.env.TRIAGE_TEST_DATABASE_URL;
test('POSTGRES: 20 concurrent reservations against a $1 cap never exceed it (enforce) and shadow never blocks', { skip: !DB && 'set TRIAGE_TEST_DATABASE_URL' }, async () => {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: DB, max: 10 });
  const query = (t, p) => pool.query(t, p);
  const now = () => new Date('2030-01-01T12:00:00Z');
  try {
    await Promise.all(Array.from({ length: 10 }, () => pool.query('select pg_sleep(0.05)')));   // warm pool: a real race
    await pool.query(B.DDL);
    await pool.query("DELETE FROM llm_budget_day WHERE day = '2030-01-01'");
    const env = { LLM_BUDGET_MODE: 'enforce', LLM_AGENT_DAILY_CAPS_USD: '{"race": 1}' };
    const rs = await Promise.all(Array.from({ length: 20 }, () => B.reserve('race', 0.15, { query, now }, env)));
    const ok = rs.filter((r) => r.allowed);
    assert.equal(ok.length, 6, '6 × $0.15 = $0.90 fits; a 7th would exceed $1');
    const row = (await pool.query("SELECT reserved_usd, refused FROM llm_budget_day WHERE day='2030-01-01' AND agent='race'")).rows[0];
    assert.equal(Number(row.reserved_usd), 0.9);
    assert.equal(row.refused, 14);
    await Promise.all(ok.map((r) => B.settle(r.reservation, 0.05, { query })));
    const after = (await pool.query("SELECT reserved_usd, spent_usd FROM llm_budget_day WHERE day='2030-01-01' AND agent='race'")).rows[0];
    assert.deepEqual([Number(after.reserved_usd), Number(after.spent_usd)], [0, 0.3]);
    const sh = await Promise.all(Array.from({ length: 20 }, () => B.reserve('race2', 0.15, { query, now }, { LLM_BUDGET_MODE: 'shadow', LLM_AGENT_DAILY_CAPS_USD: '{"race2": 1}' })));
    assert.ok(sh.every((r) => r.allowed), 'shadow mode never blocks');
    assert.equal(sh.filter((r) => r.wouldRefuse).length, 14);
  } finally {
    await pool.query("DELETE FROM llm_budget_day WHERE day = '2030-01-01'").catch(() => {});
    await pool.end();
  }
});
