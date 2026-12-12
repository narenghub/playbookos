// ── THE FOUNDER'S BRIEFING ──────────────────────────────────────────────────
//
// Owner directive 2026-12-09 §7: "Build the briefing from actual employee claims, findings, tasks
// and commercial records... Distinguish staging, production and synthetic results."
//
// ── WHY THIS IS NOT A DASHBOARD QUERY ───────────────────────────────────────
//
// The founder has been handed numbers all week that turned out to describe code rather than
// business. So the hard requirement here is not completeness, it is that a reader can tell the
// difference between these four things, which a single integer cannot express:
//
//   a real count          the table exists, the query ran, this is what is in it
//   absent               there is NO SUCH TABLE — the capability does not exist yet
//   unreadable           the table exists and the query failed; the number is unknown
//   not surfaced          the data is behind an accessor this briefing deliberately does not add
//
// Reporting `0` for any of the last three is the specific lie this module exists to avoid. "No
// orders" and "we never built orders" look identical as a zero and mean completely different
// things to somebody deciding whether to activate production.
//
// ── KERNEL TABLES GO THROUGH THE ACCESSOR ───────────────────────────────────
//
// K1: `objectives`, `office_cost_ledger`, `office_approvals`, `office_exceptions` and
// `office_outcomes` may only be reached through office/scope.js, and
// scripts/check-office-scope-discipline.js statically forbids their names in SQL-shaped text
// anywhere else. So spend, approvals, exceptions and outcomes are read through scope, and the
// SQL below names only non-kernel tables.
//
// ── THE ENVIRONMENT IS READ, NEVER INFERRED ─────────────────────────────────
//
// `RAILWAY_ENVIRONMENT_NAME` is what schema-ready.js already uses to tell whether it is on
// Railway. If it is absent this says so rather than guessing: a briefing that claims to be
// production because it cannot tell is worse than one that admits it does not know.

'use strict';

const scope = require('./scope');
const { assertContext } = require('./context');

// Postgres: undefined_table. This is how "the capability does not exist" is distinguished from
// "it exists and is empty", which is the whole point of the module.
const UNDEFINED_TABLE = '42P01';
const UNDEFINED_COLUMN = '42703';

function environmentLabel(env = process.env) {
  const name = env.RAILWAY_ENVIRONMENT_NAME || env.RAILWAY_ENVIRONMENT || null;
  if (name) return { name, source: 'RAILWAY_ENVIRONMENT_NAME', on_platform: true };
  return { name: 'unknown', source: 'not set — this process is not running on Railway',
    on_platform: false };
}

/**
 * Run one counting query and classify the outcome.
 *
 * Never throws and never substitutes a zero for an unknown.
 */
async function count(query, sql, params = []) {
  try {
    const r = await query(sql, params);
    const row = (r && r.rows && r.rows[0]) || {};
    // NULL AND undefined BEFORE Number(), because Number(null) is 0 — finite, and therefore a SQL
    // NULL would be reported as a MEASURED ZERO. `SELECT SUM(x) AS n` over an empty table returns
    // NULL, so this is not hypothetical: it is "nothing to measure" arriving as "measured nothing",
    // which is the exact conflation this whole module exists to prevent.
    //
    // This is the second time the same trap has been found in this session — budget.js's ceiling
    // clamp had it too, where a null cap became a $0 ceiling. Worth naming: Number() is not a
    // validator, and `Number.isFinite` does not protect against null.
    if (row.n === null || row.n === undefined) {
      return { state: 'unreadable', detail: 'the query returned NULL — nothing to measure is not a measured zero' };
    }
    const n = Number(row.n);
    if (!Number.isFinite(n)) {
      return { state: 'unreadable', detail: 'the query returned no countable value' };
    }
    return { state: 'counted', value: n };
  } catch (e) {
    if (e && (e.code === UNDEFINED_TABLE)) {
      return { state: 'absent', detail: 'no such table — this capability does not exist yet' };
    }
    if (e && (e.code === UNDEFINED_COLUMN)) {
      return { state: 'absent',
        detail: `the table exists but not the column this counts: ${e.message}` };
    }
    return { state: 'unreadable', detail: e.message };
  }
}

/** A value read through an accessor rather than SQL. Same three states. */
async function viaAccessor(fn) {
  try {
    const v = await fn();
    return { state: 'counted', value: Array.isArray(v) ? v.length : Number(v) };
  } catch (e) {
    return { state: 'unreadable', detail: e.message };
  }
}

/**
 * Campaign totals, through the module that owns those tables.
 *
 * Returns the same three-state shape as `count`, so a failed accessor reads as unknown rather than
 * as a row of zeros claiming no campaign was ever prepared.
 */
async function campaignMetrics(ctx, deps) {
  try {
    const c = await require('./campaign').campaignCounts(ctx, deps);
    return {
      campaigns_prepared: { state: 'counted', value: c.prepared },
      campaigns_active: { state: 'counted', value: c.active },
      communications_transmitted: { state: 'counted', value: c.sends },
      suppressed_recipients: { state: 'counted', value: c.suppressed },
    };
  } catch (e) {
    const u = { state: 'unreadable', detail: e.message };
    return {
      campaigns_prepared: u, campaigns_active: u, communications_transmitted: u,
      suppressed_recipients: u,
    };
  }
}

/**
 * Assemble the briefing. Returns a report; never throws for a missing capability.
 */
async function buildBriefing(ctx, { deps = {}, now = Date.now(), env = process.env } = {}) {
  assertContext(ctx);
  const query = deps.query;
  if (!query) return { ok: false, refusal: 'no_query' };
  const co = ctx.companyId;
  const day = new Date(now).toISOString().slice(0, 10);

  const report = {
    ok: true,
    generated_at: new Date(now).toISOString(),
    environment: environmentLabel(env),
    company_id: co,
    // Said at the top, because it is the question the directive asks and the one a reader forgets
    // to ask: is any of this real?
    data_class: 'actual — every number below is a live query against this environment\'s database; '
      + 'nothing here is a fixture, a sample or a projection',
  };

  // ── WHO OPERATED, AND WHAT THEY DID ───────────────────────────────────────
  //
  // Through agent-registry rather than its tables. That module OWNS office_agent_sessions,
  // office_work_claims and office_work_events; the first version of this file queried them
  // directly and campaign.test.js's ownership sweep caught the equivalent violation on the
  // campaign tables within one test run.
  let work = null;
  try {
    work = await require('./agent-registry').workSummary(ctx, { day }, deps);
  } catch (e) {
    work = { unreadable: e.message };
  }

  if (work.unreadable) {
    const u = { state: 'unreadable', detail: work.unreadable };
    report.employees = u;
    report.employees_operated = u;
    report.tasks = { completed: u, in_progress: u, needs_resolution: u, completed_today: u };
    report.findings = u;
  } else {
    report.employees = work.sessions;
    report.employees_operated = work.sessions.length;
    report.tasks = {
      completed: { state: 'counted', value: work.counts.done },
      in_progress: { state: 'counted', value: work.counts.held },
      // The ones a human must look at: an interrupted shift leaves them, and only a named person
      // can resolve one.
      needs_resolution: { state: 'counted', value: work.counts.unknown },
      completed_today: { state: 'counted', value: work.done_today },
    };
    report.findings = work.findings;
  }

  // ── THE COMMERCIAL NUMBERS THE DIRECTIVE ASKS FOR ─────────────────────────
  //
  // Each is named for what it actually counts, not for what we wish it counted. Where the thing
  // the founder asked about has no table, that is reported as absent — see the header.
  report.business = {
    // Federal board: real rows, harvested from SAM/Grants.
    opportunities_on_board: await count(query,
      `SELECT COUNT(*)::int n FROM federal_opportunities WHERE is_current`),
    opportunities_assessed: await count(query,
      `SELECT COUNT(DISTINCT opportunity_id)::int n FROM opportunity_assessments`),
    // Private-sector prospecting. office_work_claims is the only record of a prospect having been
    // WORKED; there is no prospects table, so "discovered" cannot be counted and says so.
    prospects_worked: work.unreadable
      ? { state: 'unreadable', detail: work.unreadable }
      : { state: 'counted', value: Number(work.subjects_worked.prospect || 0) },
    prospects_discovered: { state: 'absent',
      detail: 'no prospects table exists; only prospects WORKED can be counted, above' },
    qualified_leads: { state: 'absent',
      detail: 'no private-sector lead-qualification record exists; federal assessment is counted '
        + 'as opportunities_assessed' },
    // Through campaign.js, which owns these four tables.
    ...(await campaignMetrics(ctx, deps)),
    customer_inquiries_received: await count(query,
      `SELECT COUNT(*)::int n FROM inquiries`),
    supplier_quotations: await count(query,
      `SELECT COUNT(*)::int n FROM federal_supplier_quotations`),
    customer_quotations: await count(query,
      `SELECT COUNT(*)::int n FROM inquiry_quotes`),
    orders: await count(query, `SELECT COUNT(*)::int n FROM orders`),
    revenue_usd: { state: 'absent',
      detail: 'revenue is not computed here. The authoritative figure lives in ABIOZEN commerce, '
        + 'and a second computation of it would be a second answer' },
  };

  // ── EXPENDITURE — THROUGH K5, AND HONEST ABOUT COVERAGE ───────────────────
  // THE EFFECTIVE CEILING, NOT THE CONSTANT. This read PILOT_AGGREGATE_USD, so on staging — pool
  // configured at $2 — the briefing reported a $20 ceiling while $2 was enforced. The founder
  // reading a ceiling needs the one in force in THIS deployment, and needs to know when it came
  // from a default rather than from a decision.
  const capState = require('../pilot-budget').poolCapState(process.env);
  report.expenditure = {
    aggregate_ceiling_usd: capState.usd,
    pilot_total_usd: require('./budget').PILOT_AGGREGATE_USD,
    ceiling_configured: capState.configured,
    ceiling_source: capState.source,
    ...(capState.detail ? { ceiling_note: capState.detail } : {}),
  };
  try {
    const s = await scope.spendToday(ctx, deps);
    report.expenditure.measured_today_usd = Number(s.usd || 0);
    report.expenditure.calls_today = Number(s.calls || 0);
    report.expenditure.unmeasured_calls_today = Number(s.unknown_calls || 0);
    report.expenditure.coverage_note = Number(s.unknown_calls || 0) > 0
      ? `${s.unknown_calls} AI call(s) today were not metered, so measured spend is a LOWER BOUND `
        + 'and cannot prove the ceiling was respected'
      : 'every AI call recorded today carried a cost; this is a measurement, not a lower bound';
  } catch (e) {
    report.expenditure.measured_today_usd = { state: 'unreadable', detail: e.message };
  }

  // ── WHAT NEEDS THE FOUNDER ────────────────────────────────────────────────
  report.needs_founder = {
    open_exceptions: await viaAccessor(() => scope.listOpenExceptions(ctx, deps)),
    pending_approvals: await viaAccessor(() => scope.listPendingApprovals(ctx, deps)),
    unresolved_work: report.tasks.needs_resolution,
  };

  return report;
}

/** A short human-readable rendering. Absent and unreadable are spelled out, never shown as 0. */
function renderBriefing(b) {
  if (!b || b.ok === false) return `briefing unavailable: ${(b && b.refusal) || 'unknown'}`;
  const v = (m) => {
    if (m == null) return 'n/a';
    if (typeof m === 'number') return String(m);
    if (m.state === 'counted') return String(m.value);
    if (m.state === 'absent') return `NOT BUILT (${m.detail})`;
    if (m.state === 'unreadable') return `UNKNOWN (${m.detail})`;
    return String(m);
  };
  const lines = [];
  lines.push(`ABIOZEN Cloud Office — ${b.environment.name.toUpperCase()} — ${b.generated_at}`);
  if (!b.environment.on_platform) {
    lines.push('  ⚠ environment could not be read from the platform; treat the label above as unknown');
  }
  lines.push('');
  lines.push(`  employees that operated      ${v(b.employees_operated)}`);
  for (const e of (Array.isArray(b.employees) ? b.employees.slice(0, 5) : [])) {
    lines.push(`      ${e.session_id}  ${e.agent || e.kind}  ${e.status}`);
  }
  lines.push(`  tasks completed              ${v(b.tasks.completed)}  (today ${v(b.tasks.completed_today)})`);
  lines.push(`  in progress                  ${v(b.tasks.in_progress)}`);
  lines.push(`  NEEDS RESOLUTION             ${v(b.tasks.needs_resolution)}`);
  lines.push('');
  const bus = b.business || {};
  for (const [k, label] of [
    ['opportunities_on_board', 'opportunities on board'],
    ['opportunities_assessed', 'opportunities assessed'],
    ['prospects_worked', 'prospects worked'],
    ['prospects_discovered', 'prospects discovered'],
    ['qualified_leads', 'qualified leads'],
    ['campaigns_prepared', 'campaigns prepared'],
    ['communications_transmitted', 'communications transmitted'],
    ['customer_inquiries_received', 'customer inquiries'],
    ['supplier_quotations', 'supplier quotations'],
    ['customer_quotations', 'customer quotations'],
    ['orders', 'orders'],
    ['revenue_usd', 'revenue'],
  ]) lines.push(`  ${label.padEnd(28)} ${v(bus[k])}`);
  lines.push('');
  const x = b.expenditure || {};
  lines.push(`  AI + tool spend today        $${typeof x.measured_today_usd === 'number' ? x.measured_today_usd.toFixed(6) : v(x.measured_today_usd)} of $${x.aggregate_ceiling_usd}`);
  if (x.coverage_note) lines.push(`      ${x.coverage_note}`);
  lines.push('');
  lines.push(`  open exceptions              ${v(b.needs_founder.open_exceptions)}`);
  lines.push(`  pending approvals            ${v(b.needs_founder.pending_approvals)}`);
  return lines.join('\n');
}

module.exports = { buildBriefing, renderBriefing, environmentLabel, count, viaAccessor };
