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
  const cap = capFor(agent, caps);
  const day = (deps.now ? deps.now() : new Date()).toISOString().slice(0, 10);
  const w = Number(worstUsd) || 0;
  await q(deps)(
    `INSERT INTO llm_budget_day (day, agent, cap_usd) VALUES ($1, $2, $3)
     ON CONFLICT (day, agent) DO UPDATE SET cap_usd = EXCLUDED.cap_usd`, [day, agent, cap]);
  const r = await q(deps)(
    `UPDATE llm_budget_day SET reserved_usd = reserved_usd + $3
      WHERE day = $1 AND agent = $2 AND (cap_usd IS NULL OR spent_usd + reserved_usd + $3 <= cap_usd)
      RETURNING spent_usd, reserved_usd, cap_usd`, [day, agent, w]);
  if (r.rows.length === 1) {
    const row = r.rows[0];
    return { allowed: true, reservation: { day, agent, worstUsd: w }, usedFraction: row.cap_usd ? (Number(row.spent_usd) + Number(row.reserved_usd)) / Number(row.cap_usd) : null };
  }
  const col = mode === 'enforce' ? 'refused' : 'would_refuse';
  await q(deps)(`UPDATE llm_budget_day SET ${col} = ${col} + 1 WHERE day = $1 AND agent = $2`, [day, agent]);
  if (mode === 'enforce') return { allowed: false, reason: `agent "${agent}" daily LLM budget of $${cap} would be exceeded (worst case $${w.toFixed(4)})` };
  return { allowed: true, reservation: null, wouldRefuse: true };
}

/** Release the reservation and record what was spent (actual, or the worst case when unknown). */
async function settle(reservation, spentUsd, deps = {}) {
  if (!reservation) return;
  const spent = Number.isFinite(spentUsd) ? spentUsd : reservation.worstUsd;
  await q(deps)(
    `UPDATE llm_budget_day SET reserved_usd = GREATEST(0, reserved_usd - $3), spent_usd = spent_usd + $4
      WHERE day = $1 AND agent = $2`, [reservation.day, reservation.agent, reservation.worstUsd, spent]);
}

module.exports = { reserve, settle, config, capFor, DDL };
