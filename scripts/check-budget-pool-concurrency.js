#!/usr/bin/env node
// Does the aggregate expenditure pool hold under concurrency — and can it be reached at all?
//
// ── WHY THIS CHECK EXISTS ───────────────────────────────────────────────────
//
// src/lib/llm-budget.test.js already contained the right test: "20 concurrent reservations against
// a $1 cap never exceed it". It is gated on TRIAGE_TEST_DATABASE_URL, which nothing sets, so it
// SKIPPED on every run — and a skipped test is indistinguishable from a passing one. Run against a
// real cluster for the first time on 2026-12-12 it failed with 40P01, deadlock detected, and
// measured at 20-ways concurrent 112 of 300 reservations were failing.
//
// Two deadlocks, both lock-ordering, and the second was invisible until the first was fixed:
//
//   1. The two-row `INSERT ... ON CONFLICT DO UPDATE` took its row locks in VALUES order
//      (agent, '*aggregate*') while the reserving UPDATE's CTE took them in `ORDER BY agent`
//      order — and '*' is 0x2A, so it sorts before every letter. Opposite orders between two
//      statements of the same function. The code's comment claimed `ORDER BY agent` meant callers
//      "cannot deadlock by taking the rows in opposite orders": true of that statement against
//      itself, false against the upsert two lines above it.
//   2. The refusal counter and settle() were bare `UPDATE ... WHERE agent = ANY($2)`. An UPDATE
//      takes its row locks in scan order, which Postgres does not guarantee and which can differ
//      between two concurrent executions, so either could cycle with a reservation.
//
// THE CAP ITSELF NEVER BROKE. Across 300 racing reservations the reserved total never exceeded the
// ceiling: a deadlock cost a refused call, never an unmetered one. So this was an availability
// defect in a safety control, which is worth saying precisely — the control failed CLOSED.
//
// ── WHAT THIS ASSERTS, IN TWO HALVES ────────────────────────────────────────
//
// The race proves the behaviour. The source scan proves the CLASS cannot come back: any new write
// to llm_budget_day that does not take its rows in a deterministic order is caught here even if it
// happens not to deadlock on the day it is written. A race alone would be a flaky guard against a
// probabilistic failure.

'use strict';

const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const { startTlsCluster, stopTlsCluster } = require('./lib/pg-tls-cluster');
const { EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');

const PG_PORT = 55957;
const AGENT_CAP = 1;
const EACH = 0.15;
const CONCURRENT = 20;
const ROUNDS = 8;

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => {
  fail++; console.log(`  FAIL  ${m}`);
  if (d) console.log(String(d).split('\n').slice(0, 12).map((l) => `          ${l}`).join('\n'));
};

// ── HALF ONE: THE SOURCE, SO THE CLASS CANNOT RETURN ────────────────────────
//
// Every statement in llm-budget.js that writes more than one row of llm_budget_day must take those
// rows in a deterministic order. Two shapes qualify:
//
//   • a locking CTE that selects the rows `ORDER BY agent ... FOR UPDATE` before the write, or
//   • an `INSERT ... VALUES` whose rows were sorted in JavaScript before being bound.
//
// Anything else is a bare multi-row write, and its lock order is whatever the plan happens to give
// it today.
function scanSource() {
  const src = fs.readFileSync(path.join(ROOT, 'src/lib/llm-budget.js'), 'utf8');

  // Statements are the backtick-quoted SQL literals — but COMMENTS MUST BE STRIPPED FIRST, and the
  // first version of this scan proved why by failing on its own documentation. That file's comments
  // quote SQL in backticks to explain the fix (`ORDER BY agent FOR UPDATE`,
  // `UPDATE ... WHERE agent = ANY($2)`), so extracting backtick spans from raw text returned eight
  // "statements", six of them prose, and the real ones were outnumbered by the explanation of them.
  // check-office-scope-discipline.js strips comments for the same reason.
  const noComments = src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split('\n').map((l) => l.replace(/(^|\s)\/\/.*$/, '')).join('\n');
  const sql = [...noComments.matchAll(/`([^`]*(?:UPDATE|INSERT)[^`]*)`/g)].map((m) => m[1]);
  if (!sql.length) { bad('no SQL literals found in llm-budget.js — this scan is blind'); return; }

  const multiRowWrites = sql.filter((q) => /llm_budget_day/.test(q)
    && /(UPDATE|INSERT)/.test(q)
    && (/agent = ANY\(/.test(q) || /VALUES \(\$1, \$2, \$3\), \(\$1, \$4, \$5\)/.test(q)));
  if (multiRowWrites.length < 3) {
    bad(`expected at least 3 multi-row writes to llm_budget_day, found ${multiRowWrites.length} — `
      + 'the scan no longer matches the real statements and would pass vacuously');
    return;
  }
  ok(`${multiRowWrites.length} multi-row writes to llm_budget_day found to examine`);

  let bare = 0;
  for (const q of multiRowWrites) {
    const isInsert = /^\s*INSERT/.test(q);
    const ordered = /ORDER BY agent[\s\S]*FOR UPDATE/.test(q);
    if (!isInsert && !ordered) {
      bare++;
      bad('a multi-row UPDATE of llm_budget_day takes no deterministic lock order',
        q.replace(/\s+/g, ' ').slice(0, 160));
    }
  }
  if (!bare) ok('every multi-row UPDATE locks its rows ORDER BY agent FOR UPDATE first');

  // The upsert's order comes from JavaScript, so it is asserted there rather than in the SQL.
  if (/\[\[agent, cap\], \[POOL_AGENT, pool\]\]\.sort\(/.test(src)) {
    ok('the two-row upsert sorts its VALUES rows before binding them');
  } else {
    bad('the two-row upsert no longer sorts its rows, so it can take them in the opposite order '
      + 'to the locking statement — this is deadlock 1 returning');
  }

  // And the sort must be by the key the locking statement orders by. A sort by cap, or a reversed
  // comparator, would read as ordered and order by the wrong thing.
  if (/\.sort\(\(a, b\) => \(a\[0\] < b\[0\] \? -1 : 1\)\)/.test(src)) {
    ok('and it sorts by agent, which is what the locking statement orders by');
  } else {
    bad('the upsert sorts by something other than agent ascending');
  }
}

(async () => {
  console.log('\n1. The statements, so a future bare multi-row write is caught on sight\n');
  scanSource();

  console.log('\n2. The pool under real concurrency\n');
  const db = startTlsCluster(PG_PORT, 'budget-pool-');
  if (!db) {
    console.log('  skip  no Postgres server binaries — the source scan ran, the race did not');
    console.log(`\n${fail === 0 ? 'NOT EXECUTED' : 'FAIL'}  budget pool concurrency`);
    process.exit(fail === 0 ? EXIT_NOT_EXECUTED : 1);
  }

  let pool = null;
  try {
    process.env.DATABASE_URL = db.url;
    process.env.DATABASE_CA_CERT_FILE = db.ca;
    const B = require(path.join(ROOT, 'src/lib/llm-budget'));
    const { Pool } = require(path.join(ROOT, 'node_modules/pg'));
    pool = new Pool({ connectionString: db.url, max: 10 });
    const query = (t, p) => pool.query(t, p);
    const now = () => new Date('2030-01-01T12:00:00Z');
    const DAY = '2030-01-01';

    await pool.query(B.DDL);
    // A warm pool, or the calls serialise behind connection setup and never actually race.
    await Promise.all(Array.from({ length: 10 }, () => pool.query('select pg_sleep(0.05)')));

    let deadlocks = 0, overspent = 0, wrongCount = 0;
    for (let i = 0; i < ROUNDS; i++) {
      const agent = `race-${i}`;
      // The aggregate pool accumulates across agents by design, so it is cleared each round —
      // otherwise later rounds measure the pool binding rather than the agent cap racing.
      await pool.query('DELETE FROM llm_budget_day WHERE day = $1', [DAY]);
      const env = { LLM_BUDGET_MODE: 'enforce', LLM_AGENT_DAILY_CAPS_USD: `{"${agent}": ${AGENT_CAP}}` };
      const rs = await Promise.all(Array.from({ length: CONCURRENT }, async () => {
        try { return await B.reserve(agent, EACH, { query, now }, env); } catch (e) {
          if (e.code === '40P01') { deadlocks++; return { allowed: false, deadlock: true }; }
          return { allowed: false, error: e.code || e.message };
        }
      }));
      const allowed = rs.filter((r) => r.allowed).length;
      const row = (await pool.query(
        'SELECT reserved_usd FROM llm_budget_day WHERE day = $1 AND agent = $2', [DAY, agent])).rows[0];
      const reserved = Number((row && row.reserved_usd) || 0);
      // THE SAFETY ASSERTION. Even while the deadlocks were firing this never broke, and saying so
      // is the difference between "the cap leaked" and "the office did less work".
      if (reserved > AGENT_CAP + 1e-9) { overspent++; bad(`round ${i}: reserved $${reserved} against a $${AGENT_CAP} cap`); }
      // 6 × $0.15 = $0.90 fits; a 7th would exceed $1. Anything less means a caller that should
      // have been allowed was refused, which is the availability half.
      const expected = Math.floor(AGENT_CAP / EACH);
      if (allowed !== expected) { wrongCount++; bad(`round ${i}: ${allowed} of ${CONCURRENT} allowed, expected ${expected}`); }
    }

    if (!overspent) ok(`the cap was never exceeded across ${ROUNDS * CONCURRENT} racing reservations`);
    if (deadlocks === 0) ok(`no deadlock in ${ROUNDS * CONCURRENT} racing reservations`);
    else bad(`${deadlocks} of ${ROUNDS * CONCURRENT} reservations deadlocked (40P01)`,
      'two statements are taking the agent row and the pool row in opposite orders');
    if (!wrongCount) ok('every round allowed exactly the number the cap affords');

    // ── settle() races a reservation, which is the third statement's own order ──
    await pool.query('DELETE FROM llm_budget_day WHERE day = $1', [DAY]);
    const env2 = { LLM_BUDGET_MODE: 'enforce', LLM_AGENT_DAILY_CAPS_USD: '{"settler": 100}' };
    const held = [];
    for (let i = 0; i < 10; i++) {
      const r = await B.reserve('settler', EACH, { query, now }, env2);
      if (r.allowed && r.reservation) held.push(r.reservation);
    }
    let settleDeadlocks = 0;
    await Promise.all([
      ...held.map(async (r) => {
        try { await B.settle(r, 0.05, { query }); } catch (e) { if (e.code === '40P01') settleDeadlocks++; }
      }),
      ...Array.from({ length: 10 }, async () => {
        try { await B.reserve('settler', EACH, { query, now }, env2); } catch (e) { if (e.code === '40P01') settleDeadlocks++; }
      }),
    ]);
    if (settleDeadlocks === 0) ok('settle and reserve race without deadlocking');
    else bad(`${settleDeadlocks} deadlock(s) between settle and reserve`);

    await pool.query('DELETE FROM llm_budget_day WHERE day = $1', [DAY]);
  } catch (e) {
    bad('the check itself faulted', e.stack || e.message);
  } finally {
    if (pool) { try { await pool.end(); } catch (_) {} }
    stopTlsCluster();
  }

  console.log(fail === 0
    ? '\nPASS  the aggregate expenditure pool holds under concurrency, and every multi-row write\n'
      + '      to it takes a deterministic lock order'
    : `\nFAIL  ${fail} problem(s) with the expenditure pool`);
  process.exit(fail === 0 ? 0 : 1);
})();
