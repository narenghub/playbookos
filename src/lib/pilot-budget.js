// ── THE FOUNDER'S PILOT FIGURE, DECLARED ONCE ───────────────────────────────
//
// Owner directive 2026-12-09 §3, and again on 2026-12-10:
//
//   "Total Cloud Office AI and tool expenditure of $20 per day ... The $20 budget is an AGGREGATE
//    pilot budget, not $20 per employee or per policy."
//
// ── WHY THIS IS ITS OWN FILE ────────────────────────────────────────────────
//
// The figure is needed in two places that must not be allowed to disagree:
//
//   • src/lib/office/budget.js — the kernel's ceiling, read by scope.spendToday over
//     office_cost_ledger. This is what governedCall is bounded by.
//   • src/lib/llm-budget.js — the reserve/settle control that every agent's meteredCall passes
//     through, over llm_budget_day. This is what REAL agent spend is bounded by.
//
// Those are two different ledgers, and discovering that on 2026-12-10 is what made this file
// necessary: the ceiling had been declared in the kernel while every real model call went through
// the other path, so a figure that read as enforced bounded almost nothing. Two copies of "20"
// would have been two chances for the number to drift, and a drifted ceiling is worse than an
// absent one — it reports a limit that is not the limit.
//
// llm-budget.js cannot simply require office/budget.js for it: that module pulls in the kernel's
// scope and context, and llm-budget sits underneath every agent. Hence a leaf module with no
// dependencies of its own.
//
// CHANGING THIS NUMBER IS A FOUNDER DECISION. It is not a tuning knob: it is the agreed daily
// exposure for the whole autonomous office.

'use strict';

/** Dollars per day, across every agent, policy and workflow combined. */
const PILOT_AGGREGATE_USD = 20;

module.exports = { PILOT_AGGREGATE_USD };
