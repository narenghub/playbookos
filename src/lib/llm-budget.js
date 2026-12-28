// ── PER-AGENT LLM BUDGETS: ATOMIC RESERVATION BEFORE EVERY CALL ───────────────
//
// PREPARED, NOT ACTIVE. Mode comes from LLM_BUDGET_MODE:
//   off      (default) nothing is reserved or checked — today's behaviour
//   shadow   every call reserves and settles; a call that WOULD exceed its cap is recorded as a
//            would-refuse and allowed. Use this first: it shows what enforcement would do.
//   enforce  a call that would exceed its agent's daily cap is REFUSED before it is sent, and the
//            refusal is returned to the caller as an explicit error (never a silent empty result).
//
// Caps: LLM_AGENT_DAILY_CAPS_USD = '{"inquiry-triage": 3, "*": 25}'. An agent with no cap and no "*"
// entry is uncapped (reserved and measured, never refused). Per-agent stop: LLM_AGENT_STOP = 'a,b'.
//
// WHY RESERVE, NOT CHECK-THEN-SPEND. Ten concurrent calls that each see "$2.90 of $3 used" would
// all pass a check and spend $3+. The reservation is ONE atomic UPDATE whose WHERE clause includes the
// cap, so concurrent callers serialise on the row: each reserves its worst case or is refused. A retry
// reserves again. An in-flight call holds its reservation until it settles; a crashed process's
// reservation is released by expiry (reservations older than 30 minutes count as spent, the
// conservative choice, until a reconciliation run corrects them from llm_spend_log).
//
// NEVER FALLS BACK. A refused call is refused: no other key, workspace, company or customer pays.
//
// ROLLBACK: unset LLM_BUDGET_MODE (or set it to off); DROP TABLE llm_budget_day.

'use strict';

const DDL = `
  CREATE TABLE IF NOT EXISTS llm_budget_day (
    day           DATE NOT NULL,
    agent         TEXT NOT NULL,
    cap_usd       NUMERIC(12,6),
    reserved_usd  NUMERIC(12,6) NOT NULL DEFAULT 0,
    spent_usd     NUMERIC(12,6) NOT NULL DEFAULT 0,
    would_refuse  INTEGER NOT NULL DEFAULT 0,
    refused       INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, agent)
  );
`;

let _query = null;
function q(deps) {
  if (deps && deps.query) return deps.query;
  if (!_query) _query = require('./db').query;
  return _query;
}

function config(env = process.env) {
  const mode = ['shadow', 'enforce'].includes(env.LLM_BUDGET_MODE) ? env.LLM_BUDGET_MODE : 'off';
  let caps = {};
  try { caps = env.LLM_AGENT_DAILY_CAPS_USD ? JSON.parse(env.LLM_AGENT_DAILY_CAPS_USD) : {}; } catch { caps = {}; }
  const stopped = new Set((env.LLM_AGENT_STOP || '').split(',').map((s) => s.trim()).filter(Boolean));
  return { mode, caps, stopped };
}

function capFor(agent, caps) {
  const c = Object.prototype.hasOwnProperty.call(caps, agent) ? caps[agent] : caps['*'];
  return typeof c === 'number' && c >= 0 ? c : null;
}

// ── THE AGGREGATE POOL ──────────────────────────────────────────────────────
//
// capFor resolves a cap PER AGENT, and `"*"` is a per-agent DEFAULT rather than a shared pool. So
// LLM_AGENT_DAILY_CAPS_USD = '{"*": 20}' gives each of eleven agents twenty dollars — up to $220.
// That is precisely the reading the founder ruled out:
//
//   "The $20 budget is an AGGREGATE pilot budget, not $20 per employee or per policy."
//
// The pool is one extra row in the same table, under a key no agent can be called, reserved
// against in the SAME atomic statement as the agent's own row. Both must have room or neither is
// reserved — so eleven agents contend for one allowance instead of each holding their own.
//
// There is deliberately NO way to switch the pool off. A numeric override exists because the figure
// will change when the pilot ends, but "unset" means the founder's figure rather than "unbounded":
// an aggregate that disappears when a variable is missing is the failure this whole file is about.
const POOL_AGENT = '*aggregate*';

// ── THE FIGURE AND ITS ENVIRONMENT READ BOTH LIVE IN pilot-budget.js ────────
//
// This used to read LLM_AGGREGATE_DAILY_CAP_USD itself and fall back to the pilot total. Two
// consequences, both measured on 2026-12-12:
//
//   • production had no variable set, so it enforced the whole $20 pilot total from ONE
//     deployment, above its authorized $18 share, while staging correctly enforced $2. The
//     effective combined ceiling was $22 against an authorized $20 — nothing was broken, and no
//     surface reported a problem, because the number simply came from a default.
//   • office/budget.js and office/briefing.js read the CONSTANT and never the variable, so on
//     staging the enforced pool was $2 while the ceiling reported to the founder was $20. A
//     reported ceiling that is not the enforced ceiling is the same defect as a drifted one.
//
// So the read moved next to the figure, where every surface can share it, and a DEPLOYED
// environment with no figure now spends nothing rather than the pilot total. See the long comment
// in pilot-budget.js for why the direction matters and why it is spend that stops, not the server.
function poolCapUsd(env = process.env) {
  return require('./pilot-budget').poolCapUsd(env);
}

/** The ceiling plus WHERE it came from, for the surfaces that report it. */
function poolCapState(env = process.env) {
  return require('./pilot-budget').poolCapState(env);
}

/**
 * Reserve `worstUsd` for `agent` today. Returns:
 *   { allowed: true, reservation }     — reserved (or mode off)
 *   { allowed: true, wouldRefuse }     — shadow mode, over the cap, allowed and recorded
 *   { allowed: false, reason }         — enforce mode: stopped agent or over the cap; NOT sent
 */
async function reserve(agent, worstUsd, deps = {}, env = process.env) {
  const { mode, caps, stopped } = config(env);
  if (mode === 'off') return { allowed: true, reservation: null };
  if (stopped.has(agent)) {
    if (mode === 'enforce') return { allowed: false, reason: `agent "${agent}" is stopped (LLM_AGENT_STOP)` };
  }
  // An agent literally named POOL_AGENT would make the two-row upsert below conflict with itself
  // ("ON CONFLICT DO UPDATE command cannot affect row a second time") and would spend the pool
  // under its own cap. Refused rather than reconciled — the name is reserved.
  if (agent === POOL_AGENT) {
    return { allowed: false, reason: `"${POOL_AGENT}" is the reserved aggregate key and cannot be an agent` };
  }
  const cap = capFor(agent, caps);
  const pool = poolCapUsd(env);
  const day = (deps.now ? deps.now() : new Date()).toISOString().slice(0, 10);
  // A NEGATIVE worst case used to pass straight through here, and reserving
  // -5 credited the day: usedFraction went to -1.5 and the ceiling reopened.
  // Not reachable from meteredCall, whose worstCaseUsd is rates x tokens and
  // cannot go below zero — but this module is the thing that enforces the
  // ceiling, so it does not get to rely on every caller being careful.
  // Refused rather than clamped, in the style of the POOL_AGENT refusal above:
  // a negative amount means the caller is confused, and silently rewriting it
  // to 0 would hide that while still spending.
  const wRaw = Number(worstUsd);
  if (Number.isFinite(wRaw) && wRaw < 0) {
    return { allowed: false, reason: `refusing a negative reservation (${wRaw}): a budget cannot be credited by spending` };
  }
  const w = Number(worstUsd) || 0;
  const keys = [agent, POOL_AGENT];

  // ── BOTH ROWS, IN THE SAME ORDER THE STATEMENT BELOW TAKES THEM ──────────
  //
  // THIS ORDERING IS THE FIX FOR A REAL DEADLOCK, measured rather than reasoned about. As
  // originally written the VALUES list was `(agent, POOL_AGENT)`, and an `INSERT ... ON CONFLICT
  // DO UPDATE` takes its row locks as it processes that list. The statement below takes the same
  // two rows with `ORDER BY agent FOR UPDATE`, and POOL_AGENT is `*aggregate*` — '*' is 0x2A and
  // sorts before every letter and digit — so it takes them as (POOL_AGENT, agent).
  //
  // OPPOSITE ORDERS, between two statements of this same function. One caller held the agent row
  // and wanted the pool row while another held the pool row and wanted the agent row, and Postgres
  // broke the cycle with 40P01. Measured at 20-ways concurrent: 112 of 300 reservations failed,
  // and with the list sorted, 0 of 160. Neither statement deadlocks against itself, which is why
  // isolating either one found nothing.
  //
  // The comment below used to claim `ORDER BY agent` meant callers "cannot deadlock by taking the
  // rows in opposite orders". That was true of that statement against ITSELF and false against
  // this upsert two lines above it — a guard reasoning about one statement while the cycle ran
  // between two.
  //
  // Sorted here rather than hard-coded as (POOL_AGENT, agent) because the ordering that matters is
  // "the same order as the locking statement", and that statement orders by agent. An agent whose
  // name sorted before '*aggregate*' would otherwise silently reintroduce the cycle.
  //
  // NOT a retry. A retry on 40P01 would have hidden the cycle and kept paying for it: every
  // deadlock costs a refused AI call, so under load the office would simply do less work for no
  // visible reason.
  const upsertRows = [[agent, cap], [POOL_AGENT, pool]].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  await q(deps)(
    `INSERT INTO llm_budget_day (day, agent, cap_usd) VALUES ($1, $2, $3), ($1, $4, $5)
     ON CONFLICT (day, agent) DO UPDATE SET cap_usd = EXCLUDED.cap_usd`,
    [day, upsertRows[0][0], upsertRows[0][1], upsertRows[1][0], upsertRows[1][1]]);

  // ── ONE STATEMENT, BOTH ROWS, ALL OR NOTHING ────
  //
  // The agent's cap and the shared pool are tested together and incremented together. Two separate
  // UPDATEs would need a compensating release when the second failed, and a crash between them
  // would leave the pool holding a reservation for a call that was never sent.
  //
  // `ORDER BY agent` inside the locking CTE gives every caller the SAME lock order. That is
  // necessary and it was not sufficient: it says nothing about the upsert above, which took the
  // same two rows in the opposite order until it was sorted to agree with this. See the block
  // above — the deadlock it describes ran between the two statements, not within either.
  //
  // `bool_and` over zero rows is NULL, and `NULL AND ...` is NULL, so a missing row does not
  // reserve.
  //
  // `n = $4` is NOT redundant with the JavaScript row-count check below, and the difference is the
  // reason it is here. If one row were missing, this clause stops the UPDATE firing at all; without
  // it the UPDATE would increment the row that DOES exist — a partial reservation, already written —
  // and the JavaScript would then refuse a call whose allowance had been taken. One prevents the
  // partial write; the other only notices the shortfall afterwards.
  //
  // It is deliberately NOT covered by a test, because it is unreachable through reserve(): the
  // two-row upsert immediately above guarantees both rows on the same connection. Mutating it away
  // is therefore survivable, which is recorded here rather than papered over with a test that
  // reaches around reserve() to manufacture the case.
  const r = await q(deps)(
    `WITH locked AS (
       SELECT agent, spent_usd, reserved_usd, cap_usd
         FROM llm_budget_day
        WHERE day = $1 AND agent = ANY($2::text[])
        ORDER BY agent
          FOR UPDATE
     ), verdict AS (
       SELECT bool_and(cap_usd IS NULL OR spent_usd + reserved_usd + $3 <= cap_usd) AS pass,
              count(*)::int AS n
         FROM locked
     )
     UPDATE llm_budget_day b
        SET reserved_usd = b.reserved_usd + $3
      WHERE b.day = $1 AND b.agent = ANY($2::text[])
        AND (SELECT pass AND n = $4 FROM verdict)
      RETURNING b.agent, b.spent_usd, b.reserved_usd, b.cap_usd`,
    [day, keys, w, keys.length]);

  if (r.rows.length === keys.length) {
    const mine = r.rows.find((x) => x.agent === agent) || r.rows[0];
    const poolRow = r.rows.find((x) => x.agent === POOL_AGENT);
    const frac = (row) => (row && row.cap_usd
      ? (Number(row.spent_usd) + Number(row.reserved_usd)) / Number(row.cap_usd) : null);
    return {
      allowed: true,
      reservation: { day, agent, worstUsd: w, agents: keys },
      usedFraction: frac(mine),
      poolUsedFraction: frac(poolRow),
    };
  }

  // Which ceiling refused it? The caller is told, because "budget exceeded" without saying WHICH
  // budget sends someone to raise the wrong number.
  let which = 'a daily ceiling';
  try {
    const s = await q(deps)(
      `SELECT agent, cap_usd, spent_usd, reserved_usd FROM llm_budget_day
        WHERE day = $1 AND agent = ANY($2::text[])`, [day, keys]);
    const over = s.rows.filter((x) => x.cap_usd !== null
      && Number(x.spent_usd) + Number(x.reserved_usd) + w > Number(x.cap_usd));
    if (over.length) {
      which = over.map((x) => (x.agent === POOL_AGENT
        ? `the AGGREGATE pool of $${Number(x.cap_usd)}`
        : `agent "${x.agent}"'s cap of $${Number(x.cap_usd)}`)).join(' and ');
    }
  } catch (_) { /* the reason is a courtesy; the refusal already stands */ }

  const col = mode === 'enforce' ? 'refused' : 'would_refuse';
  // Counted on BOTH rows, so a pool exhausted by other agents is visible on the pool row rather
  // than only as a tally against whichever agent happened to arrive last.
  //
  // ── LOCKED IN THE SAME ORDER AS EVERY OTHER WRITE TO THIS TABLE ──────────
  //
  // This was a bare `UPDATE ... WHERE agent = ANY($2)`, and an UPDATE takes its row locks in
  // whatever order its scan returns rows — Postgres guarantees no order, and the order can differ
  // between two concurrent executions of the same statement. The reserving UPDATE above takes the
  // same two rows in `ORDER BY agent` order, so this one could take them the other way round and
  // cycle with it. That is the SECOND deadlock in this function, and it only surfaced once the
  // first was fixed: with 112 of 300 reservations already failing at the upsert, almost nothing
  // reached the refusal path.
  //
  // The locking CTE is the pattern the reserving statement already uses, reused here rather than
  // invented: there is no ORDER BY on UPDATE, so a deterministic order has to come from a CTE that
  // takes the locks first.
  await q(deps)(
    `WITH locked AS (
       SELECT agent FROM llm_budget_day
        WHERE day = $1 AND agent = ANY($2::text[])
        ORDER BY agent
          FOR UPDATE
     )
     UPDATE llm_budget_day d SET ${col} = d.${col} + 1
       FROM locked l
      WHERE d.day = $1 AND d.agent = l.agent`,
    [day, keys]);

  if (mode === 'enforce') {
    return { allowed: false,
      reason: `${which} would be exceeded (worst case $${w.toFixed(4)})` };
  }
  return { allowed: true, reservation: null, wouldRefuse: true, wouldRefuseBecause: which };
}

/**
 * Release the reservation and record what was spent (actual, or the worst case when unknown).
 *
 * Releases EVERY row the reservation drew on. A settle that released only the agent's row would
 * leave the pool holding that worst case until the 30-minute expiry, so one agent's completed call
 * would keep the whole office's allowance locked up.
 */
async function settle(reservation, spentUsd, deps = {}) {
  if (!reservation) return;
  const spent = Number.isFinite(spentUsd) ? spentUsd : reservation.worstUsd;
  // `agents` is absent on a reservation made by an older process; fall back to its single agent so
  // a rolling deploy settles rather than throws.
  const keys = Array.isArray(reservation.agents) && reservation.agents.length
    ? reservation.agents : [reservation.agent];
  // Locked in `ORDER BY agent` order for the same reason as the two writes in reserve(): a bare
  // multi-row UPDATE takes its row locks in scan order, and a settle running against a concurrent
  // reservation could take the agent row and the pool row the opposite way round. Every write to
  // this table now takes these two rows in one order, which is the only thing that makes the order
  // a guarantee rather than a coincidence of the current plan.
  await q(deps)(
    `WITH locked AS (
       SELECT agent FROM llm_budget_day
        WHERE day = $1 AND agent = ANY($2::text[])
        ORDER BY agent
          FOR UPDATE
     )
     UPDATE llm_budget_day d
        SET reserved_usd = GREATEST(0, d.reserved_usd - $3), spent_usd = d.spent_usd + $4
       FROM locked l
      WHERE d.day = $1 AND d.agent = l.agent`,
    [reservation.day, keys, reservation.worstUsd, spent]);
}

module.exports = { reserve, settle, config, capFor, poolCapUsd, poolCapState, POOL_AGENT, DDL };
