// ── THE FOUNDER'S PILOT FIGURE, DECLARED ONCE ───────────────────────────────
//
// Owner directive 2026-12-09 §3, and again on 2026-12-10:
//
//   "Total Cloud Office AI and tool expenditure of $20 per day ... The $20 budget is an AGGREGATE
//    pilot budget, not $20 per employee or per policy."
//
// And on 2026-12-12, the partition:
//
//   "Maintain the existing $18 production and $2 staging daily AI expenditure partition. Verify the
//    effective environment settings in both deployments. A missing configuration must not silently
//    increase the combined authorized expenditure to $40 per day."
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
// dependencies of its own — which is also why the ENVIRONMENT READ lives here now rather than in
// llm-budget.js alone. The kernel ceiling and the briefing were still reading the constant while
// the metered pool read the variable, so on staging the enforced pool was $2 and the number
// reported to the founder was $20. A reported ceiling that is not the enforced ceiling is the same
// defect as a drifted one.
//
// CHANGING THIS NUMBER IS A FOUNDER DECISION. It is not a tuning knob: it is the agreed daily
// exposure for the whole autonomous office.

'use strict';

/** Dollars per day, across every agent, policy and workflow combined. The pilot total. */
const PILOT_AGGREGATE_USD = 20;

const ENV_VAR = 'LLM_AGGREGATE_DAILY_CAP_USD';

// The same signals scripts/lib/test-clock.js refuses to install under. A deployed environment is
// one where a real card is attached to the spend.
function isDeployed(env = process.env) {
  return !!(env.RAILWAY_ENVIRONMENT_NAME || env.RAILWAY_ENVIRONMENT || env.RAILWAY_PROJECT_ID
    || env.RAILWAY_SERVICE_ID || env.NODE_ENV === 'production');
}

// ── WHY A DEPLOYED ENVIRONMENT WITH NO FIGURE SPENDS NOTHING ────────────────
//
// Measured on 2026-12-12: production had no LLM_AGGREGATE_DAILY_CAP_USD at all, so it fell back to
// PILOT_AGGREGATE_USD and enforced $20 — while staging, correctly configured at $2, enforced $2.
// The effective combined ceiling was $22 against an authorized $20, and production was over its
// $18 share purely by DEFAULTING. Nothing was broken and nothing reported a problem; the number
// simply came from the wrong place.
//
// So: unset still does not mean unbounded — that reading is the failure the aggregate pool exists
// to prevent, and it is unchanged below for every environment that is not deployed. But in a
// DEPLOYED environment an absent figure now spends NOTHING rather than the pilot total. The
// direction matters: a configuration mistake must cost availability, never money, because the
// founder authorized a ceiling and not a default.
//
// It is a runtime validation and not a refusal to boot, deliberately. This process also serves the
// storefront bridge, orders and every transactional path; taking those down over an AI budget
// variable would be a safety control causing the harm it exists to prevent. What stops is spend.
// Every metered call then refuses with the reason below, which is visible immediately rather than
// at month end.
function poolCapState(env = process.env) {
  const raw = env[ENV_VAR];
  const deployed = isDeployed(env);
  const blank = raw === undefined || raw === null || String(raw).trim() === '';

  if (blank) {
    if (deployed) {
      return { usd: 0, configured: false, deployed: true, source: 'unconfigured_in_deployment',
        detail: `${ENV_VAR} is not set in this deployment. The pilot ceiling is a founder decision `
          + 'and cannot be defaulted here: an unset figure would silently spend the whole pilot '
          + "total from one deployment, above that deployment's authorized share. AI spend is "
          + `refused until ${ENV_VAR} is set.` };
    }
    return { usd: PILOT_AGGREGATE_USD, configured: false, deployed: false, source: 'pilot_default',
      detail: 'not a deployed environment — the pilot total applies' };
  }

  const n = Number(raw);
  // Number('') is 0 and Number(null) is 0 — both already excluded above, because a $0 pool read as
  // "spend nothing" while looking like a configured ceiling. A junk value is NOT rounded up to the
  // founder's figure in a deployment: "18x" is a mistake, and the mistake must not buy $20.
  if (!Number.isFinite(n) || n < 0) {
    if (deployed) {
      return { usd: 0, configured: false, deployed: true, source: 'malformed_in_deployment',
        detail: `${ENV_VAR} is set to a value that is not a non-negative number. AI spend is `
          + 'refused rather than falling back to the pilot total.' };
    }
    return { usd: PILOT_AGGREGATE_USD, configured: false, deployed: false, source: 'pilot_default',
      detail: 'malformed figure outside a deployment — the pilot total applies' };
  }

  // ── A FIGURE ABOVE THE PILOT TOTAL IS CLAMPED — IN A DEPLOYMENT ─────────
  //
  // The partition divides $20; it does not raise it, and no environment variable may authorize an
  // expenditure increase. But the clamp is scoped to a DEPLOYED environment, and it was not at
  // first: scripts/check-llm-aggregate-budget-db.js runs a CONTROL that deliberately sets a pool
  // high enough for all eleven agents, precisely so the headline result (four granted against $20)
  // is attributable to the pool rather than to per-agent caps. Clamping that control to $20 made it
  // refuse someone, and the checker said so — "the control run refused someone, so the first result
  // is not attributable to the pool", expected 11, got 4.
  //
  // It was right. A local harness setting a high ceiling is test setup, not an expenditure
  // increase; there is no money behind it. What must not be raisable is a DEPLOYMENT's ceiling,
  // which is where the founder's authorization applies and where a card is attached.
  if (n > PILOT_AGGREGATE_USD && deployed) {
    return { usd: PILOT_AGGREGATE_USD, configured: true, deployed, source: 'clamped_to_pilot_total',
      detail: `${ENV_VAR} is $${n}, above the authorized pilot total of $${PILOT_AGGREGATE_USD} in a `
        + 'DEPLOYED environment. Clamped. Raising the pilot total is a founder decision, not a variable.' };
  }

  return { usd: n, configured: true, deployed, source: 'environment' };
}

/** The operative aggregate ceiling in dollars. 0 means spend is refused. */
function poolCapUsd(env = process.env) {
  return poolCapState(env).usd;
}

module.exports = { PILOT_AGGREGATE_USD, ENV_VAR, isDeployed, poolCapState, poolCapUsd };
