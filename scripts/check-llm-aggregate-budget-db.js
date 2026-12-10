#!/usr/bin/env node
// ── ELEVEN AGENTS, ONE ALLOWANCE ────────────────────────────────────────────
//
//   node scripts/check-llm-aggregate-budget-db.js
//     exit 0 = the aggregate pool binds ACROSS agents, atomically, under contention
//     exit 1 = it does not
//     exit 3 = no Postgres available, so nothing was executed
//
// Owner directive, 2026-12-09 §3 and again 2026-12-10 §5:
//
//   "The $20 budget is an AGGREGATE pilot budget, not $20 per employee or per policy."
//   "The new ceiling clamp alone does not prove that all previously identified bypassing modules
//    are metered."
//
// ── WHY A PER-AGENT CAP CANNOT SATISFY THAT SENTENCE ────────────────────────
//
// llm-budget.capFor resolves a cap per agent, and `"*"` is a per-agent DEFAULT, not a shared pool.
// So LLM_AGENT_DAILY_CAPS_USD = '{"*": 20}' gives EACH of eleven model-calling modules twenty
// dollars — up to $220 — while reading, in a config file, exactly like the founder's figure. That
// is the misreport §5 forbids: a ceiling that is not the ceiling.
//
// ── AND WHY THIS IS A POSTGRES CHECK ───────────────────────────────────────
//
// check-call-budget-concurrency.js states the argument this file inherits: "A stub cannot show
// this. Two stubbed callers do not contend for a row lock, so a stub test passes whether the SQL
// arbitrates or not." Eleven agents that each read "$15 of $20 used" would each find room. The
// reservation has to be ONE atomic statement over BOTH rows, and only a real server with real
// concurrent connections can demonstrate that it is.
//
// So this uses a pg Pool with separate connections and Promise.all, not a loop.
//
// THE DECISIVE TEST IS THE PAIR: the same eleven agents are run twice, once against a small pool
// and once against a large one. If the pool is doing nothing, both runs grant eleven.

'use strict';

const fs = require('fs');
const { execFileSync } = require('child_process');
const { pgBin, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => {
  fail++; console.log(`  FAIL  ${m}`);
  if (d) console.log(String(d).split('\n').map((l) => `          ${l}`).join('\n'));
};

const PGPORT = '55489';
let temp = null;

function startTemp() {
  const dir = pgBin();
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/llm-agg-');
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, PGPORT };
  const asPostgres = process.getuid && process.getuid() === 0;
  const run = (cmd) => execFileSync('sh',
    ['-c', asPostgres ? `su postgres -c ${JSON.stringify(cmd)}` : cmd], { env, stdio: 'pipe' });
  try {
    if (asPostgres) execFileSync('chown', ['-R', 'postgres', base]);
    run(`PATH=${dir}:$PATH initdb -D ${base}/data ${INITDB_FLAGS}`);
    run(`PATH=${dir}:$PATH pg_ctl -D ${base}/data -l ${base}/pg.log `
      + `-o '-k ${base} -p ${PGPORT} -c listen_addresses=' start -w`);
  } catch (e) { return null; }
  temp = { base, dir, asPostgres };
  return base;
}

function stopTemp() {
  if (!temp) return;
  const env = { ...process.env, PATH: `${temp.dir}:${process.env.PATH}` };
  try {
    execFileSync('sh', ['-c', temp.asPostgres
      ? `su postgres -c "PATH=${temp.dir}:\\$PATH pg_ctl -D ${temp.base}/data -m immediate stop"`
      : `PATH=${temp.dir}:$PATH pg_ctl -D ${temp.base}/data -m immediate stop`], { env, stdio: 'pipe' });
  } catch (_) { /* best effort */ }
  try { fs.rmSync(temp.base, { recursive: true, force: true }); } catch (_) {}
}

const base = startTemp();
if (!base) {
  console.log('  skip  no Postgres available (install initdb)');
  console.log('SKIP  aggregate budget not executed — this check needs a server');
  process.exit(EXIT_NOT_EXECUTED);
}

(async () => {
  const { Pool } = require('pg');
  const pool = new Pool({ host: base, port: Number(PGPORT), user: 'postgres',
    database: 'postgres', max: 20 });
  const B = require('../src/lib/llm-budget');
  const { PILOT_AGGREGATE_USD } = require('../src/lib/pilot-budget');

  // Each reservation gets its OWN connection, so callers genuinely contend for the row lock.
  const deps = { query: (sql, params) => pool.query(sql, params) };
  const DAY = '2026-12-10';
  const nowFn = () => new Date(`${DAY}T12:00:00Z`);

  const AGENTS = ['sales-agent', 'inquiry-agent', 'procurement-agent', 'reorder-agent',
    'research-agent', 'growth-agent', 'email-engine', 'meet-agent', 'linkedin-agent',
    'intake-brief', 'routes'];

  const envFor = (over = {}) => ({
    LLM_BUDGET_MODE: 'enforce',
    // Generous per-agent caps ON PURPOSE: if anything refuses here it must be the POOL, not the
    // agent's own cap. A tight per-agent cap would make this test pass for the wrong reason.
    LLM_AGENT_DAILY_CAPS_USD: '{"*": 1000}',
    ...over,
  });

  const reset = async () => { await pool.query('TRUNCATE llm_budget_day'); };

  try {
    await pool.query(B.DDL);

    // ── 1. THE DECISIVE PAIR ────
    const WORST = 5;
    const SMALL = 20;   // the founder's figure: 4 x $5 fits, the other seven must not

    await reset();
    let res = await Promise.all(AGENTS.map((a) => B.reserve(a, WORST,
      { ...deps, now: nowFn }, envFor({ LLM_AGGREGATE_DAILY_CAP_USD: String(SMALL) }))));
    let granted = res.filter((r) => r.allowed).length;
    if (granted === SMALL / WORST) {
      ok(`${AGENTS.length} DIFFERENT agents against one $${SMALL} pool: exactly ${granted} granted`);
    } else {
      bad(`the aggregate pool did not bind across agents`,
        `expected ${SMALL / WORST} grants of $${WORST}, got ${granted}`);
    }

    let tot = await pool.query(
      `SELECT spent_usd, reserved_usd, cap_usd FROM llm_budget_day WHERE day=$1 AND agent=$2`,
      [DAY, B.POOL_AGENT]);
    if (tot.rows.length === 1 && Number(tot.rows[0].reserved_usd) <= SMALL) {
      ok(`the pool row holds $${Number(tot.rows[0].reserved_usd)} reserved, never more than its cap`);
    } else {
      bad('the pool row over-reserved', JSON.stringify(tot.rows));
    }

    // The same eleven, with a pool big enough for all of them. If the pool were inert, the first
    // test would also have granted eleven — this is what tells the two apart.
    await reset();
    res = await Promise.all(AGENTS.map((a) => B.reserve(a, WORST,
      { ...deps, now: nowFn }, envFor({ LLM_AGGREGATE_DAILY_CAP_USD: '1000' }))));
    granted = res.filter((r) => r.allowed).length;
    if (granted === AGENTS.length) {
      ok(`CONTROL: the same ${AGENTS.length} agents against a $1000 pool: all ${granted} granted`);
    } else {
      bad('the control run refused someone, so the first result is not attributable to the pool',
        `expected ${AGENTS.length}, got ${granted}`);
    }

    // ── 2. A REFUSAL NAMES WHICH CEILING ────
    await reset();
    const r1 = await B.reserve('sales-agent', 25, { ...deps, now: nowFn },
      envFor({ LLM_AGGREGATE_DAILY_CAP_USD: '20' }));
    if (!r1.allowed && /aggregate pool/i.test(r1.reason || '')) {
      ok('a pool refusal says it was the AGGREGATE, not the agent');
    } else bad('the pool refusal did not name the pool', JSON.stringify(r1));

    await reset();
    const r2 = await B.reserve('sales-agent', 9, { ...deps, now: nowFn },
      envFor({ LLM_AGENT_DAILY_CAPS_USD: '{"sales-agent": 5}', LLM_AGGREGATE_DAILY_CAP_USD: '1000' }));
    if (!r2.allowed && /sales-agent/.test(r2.reason || '') && !/aggregate/i.test(r2.reason || '')) {
      ok("an agent-cap refusal names the agent, so nobody raises the wrong number");
    } else bad('the agent refusal did not name the agent', JSON.stringify(r2));

    // ── 3. SETTLE RELEASES BOTH ROWS ────
    //
    // If settle released only the agent's row, one completed call would hold the whole office's
    // allowance until the 30-minute expiry.
    await reset();
    const held = await B.reserve('sales-agent', 10, { ...deps, now: nowFn },
      envFor({ LLM_AGGREGATE_DAILY_CAP_USD: '20' }));
    if (!held.allowed) { bad('setup: the first reservation should have fit'); }
    await B.settle(held.reservation, 1, deps);
    const after = await pool.query(
      `SELECT agent, reserved_usd, spent_usd FROM llm_budget_day WHERE day=$1 ORDER BY agent`, [DAY]);
    const poolAfter = after.rows.find((x) => x.agent === B.POOL_AGENT);
    if (poolAfter && Number(poolAfter.reserved_usd) === 0 && Number(poolAfter.spent_usd) === 1) {
      ok('settle releases the POOL reservation too, and records the actual $1 spent');
    } else bad('settle did not release the pool row', JSON.stringify(after.rows));

    // And the freed allowance is usable again.
    const next = await B.reserve('inquiry-agent', 15, { ...deps, now: nowFn },
      envFor({ LLM_AGGREGATE_DAILY_CAP_USD: '20' }));
    if (next.allowed) ok('the released allowance is available to a DIFFERENT agent');
    else bad('the pool stayed locked after settle', JSON.stringify(next));

    // ── 4. THE POOL CANNOT VANISH ────
    for (const [label, raw] of [['unset', undefined], ['empty', ''], ['whitespace', '   '],
      ['junk', 'twenty'], ['negative', '-5']]) {
      const env = { ...envFor() };
      if (raw !== undefined) env.LLM_AGGREGATE_DAILY_CAP_USD = raw;
      const got = B.poolCapUsd(env);
      if (got === PILOT_AGGREGATE_USD) ok(`a ${label} pool cap falls back to the founder's $${PILOT_AGGREGATE_USD}`);
      else bad(`a ${label} pool cap resolved to ${got}, not the founder's figure`);
    }
    if (B.poolCapUsd({ LLM_AGGREGATE_DAILY_CAP_USD: '50' }) === 50) {
      ok('an explicit numeric override is honoured');
    } else bad('an explicit override was ignored');

    // ── 5. THE RESERVED KEY IS RESERVED ────
    await reset();
    const imposter = await B.reserve(B.POOL_AGENT, 1, { ...deps, now: nowFn }, envFor());
    if (!imposter.allowed && /reserved/i.test(imposter.reason || '')) {
      ok(`an agent calling itself ${B.POOL_AGENT} is refused, not reconciled`);
    } else bad('the reserved aggregate key was accepted as an agent', JSON.stringify(imposter));

    // ── 6. MODE OFF IS STILL OFF ────
    await reset();
    const offRes = await B.reserve('sales-agent', 999, { ...deps, now: nowFn },
      { LLM_BUDGET_MODE: 'off' });
    const rows = await pool.query('SELECT count(*)::int n FROM llm_budget_day');
    if (offRes.allowed && offRes.reservation === null && rows.rows[0].n === 0) {
      ok('mode off reserves nothing and writes nothing — unchanged behaviour');
    } else bad('mode off touched the ledger', JSON.stringify({ offRes, n: rows.rows[0].n }));

    // ── 7. SHADOW ALLOWS AND RECORDS, ON BOTH ROWS ────
    await reset();
    const shadow = await B.reserve('sales-agent', 999, { ...deps, now: nowFn },
      envFor({ LLM_BUDGET_MODE: 'shadow', LLM_AGGREGATE_DAILY_CAP_USD: '20' }));
    const sh = await pool.query(
      `SELECT agent, would_refuse, refused FROM llm_budget_day WHERE day=$1 ORDER BY agent`, [DAY]);
    const bothCounted = sh.rows.length === 2 && sh.rows.every((x) => x.would_refuse === 1 && x.refused === 0);
    if (shadow.allowed && shadow.wouldRefuse && bothCounted) {
      ok('shadow allows the call and records a would-refuse on the agent AND the pool');
    } else bad('shadow mode did not record correctly', JSON.stringify({ shadow, rows: sh.rows }));

    // ── 8. NEGATIVE CONTROL: CAN THIS FILE FAIL? ────
    //
    // Two concurrent callers against a pool that fits exactly one. If the statement did not
    // arbitrate, both would be granted and this would report 2.
    await reset();
    const two = await Promise.all([
      B.reserve('sales-agent', 10, { ...deps, now: nowFn }, envFor({ LLM_AGGREGATE_DAILY_CAP_USD: '10' })),
      B.reserve('inquiry-agent', 10, { ...deps, now: nowFn }, envFor({ LLM_AGGREGATE_DAILY_CAP_USD: '10' })),
    ]);
    const n = two.filter((x) => x.allowed).length;
    if (n === 1) ok('CONTROL: a pool fitting exactly one admits exactly one of two concurrent agents');
    else bad(`CONTROL FAILED: ${n} of 2 concurrent agents fitted a one-call pool`, JSON.stringify(two));
  } catch (e) {
    bad('the check itself failed', e.stack || e.message);
  } finally {
    try { await pool.end(); } catch (_) {}
    stopTemp();
  }

  console.log();
  if (fail) {
    console.log(`FAIL  ${fail} aggregate-budget check(s) failed`);
    process.exit(1);
  }
  console.log('PASS  the $20 is an AGGREGATE: eleven agents contend for one allowance, the');
  console.log('      reservation is atomic across both rows under real contention, and the pool');
  console.log('      cannot be made to disappear by an absent or malformed variable.');
  process.exit(0);
})();
