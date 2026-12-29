// PlayNexa AI Office — the ONLY module that names kernel tables in SQL.
//
// WHY THIS FILE EXISTS, STATED HONESTLY.
// Composite foreign keys (src/lib/office/schema.js) make cross-company WRITES a referential
// impossibility: the database refuses them, whoever is connected and whatever they forgot. Keys
// do not scope READS. Two of the required proofs are read proofs — "company-scoped reads do not
// return the other company's rows" and "changing a route/query parameter cannot cross the
// boundary" — and no foreign key can discharge either.
//
// The ruling set the bar for the read side:
//   "If the proposed enforcement only works because every developer remembers to write
//    WHERE company_id = ?, K1 is not complete."
//
// So callers never write that predicate: they cannot, because they do not have the table names.
// Every read below composes its own scope from a context resolved by context.js. The predicate
// is in one file, reviewed once, and `scripts/check-office-scope-discipline.js` FAILS if a
// kernel table name appears in SQL anywhere else — which is the difference between "every
// developer remembers" and "a check fails if they don't".
//
// THE ASYMMETRY IS REAL AND IS NOT PAPERED OVER. The write side is enforced by the engine. The
// read side is enforced by a static repository check: it can be defeated by dynamic SQL, and it
// protects this repository rather than the database. Read-side enforcement IN the database needs
// row-level security, which needs a non-superuser application role, which is an infrastructure
// decision and not mine to take. Recorded as a residual risk.
//
// Every function here takes a resolved, frozen context and derives the company from it. None of
// them accepts a company argument — see context.js for why that is structural rather than
// defensive.

const { assertContext } = require('./context');

function lazyQuery() {
  return require('../db').query;
}

function q(deps) {
  return (deps && deps.query) || lazyQuery();
}

// ---------------------------------------------------------------------------------------------
// THE ONE DELIBERATELY UNSCOPED READ.
//
// Every other function in this file scopes by the context's company. This one cannot, and the
// reason is structural rather than an oversight: it is the BOOTSTRAP that derives the company in
// the first place. At the moment it runs there is no company context yet — the company is what
// it returns. A company predicate here would have to come from the caller, which is precisely
// the thing company context exists to refuse.
//
// It lives HERE, in the accessor, rather than in context.js where it is used, for one reason:
// this file owns every kernel table name, so `check-office-scope-discipline.js` needs no
// exemption for context.js. An exemption would have made every future query in that file
// unscoped and unreviewed — and this function is then the single unscoped read a reviewer has to
// look at, in the file where they are already looking for exactly that.
//
// It returns the objective's own company_id and never takes one. The caller cannot ask for a
// different company's objective because the caller cannot express a company.
// ---------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------
// THE SECOND AND THIRD DELIBERATELY UNSCOPED READS, AND WHY THEY ARE HERE TOO
//
// R1's executor and reconciler both start from an APPROVAL ID and nothing else. Like
// bootstrapObjectiveForContext above, at the moment they run there is no company context yet —
// the company is what the read returns. A company predicate would have to come from the caller,
// which is the thing company context exists to refuse.
//
// They live in this file for the same reason: it owns every kernel table name, so the
// scope-discipline check needs no exemption for execute.js or reconcile.js. An exemption there
// would make every future query in the office's only outbound module unscoped and unreviewed —
// which is the last place to relax that rule.
//
// Neither takes a company, so neither caller can ask for another company's approval.
// ---------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------
// THE FOURTH DELIBERATELY UNSCOPED READ, AND WHY IT MUST BE UNSCOPED
//
// "What has already been prepared for this RFQ?" is a question about PRIMARY KEY collisions and
// about live authorizations, and office_approvals.id is global rather than per company. So a
// company predicate here would be worse than useless: it could report a pair as available while
// the insert still collides with another company's row. The truthful answer to a global-uniqueness
// question is a global read.
//
// It returns release_claimed_at and released_at because the states are not interchangeable. A
// REJECTED attempt is dead and must not block a corrected re-preparation — that is the whole
// point of separating a stable business intent from one preparation attempt. An APPROVED and
// unreleased attempt is a live authorization, and a CLAIMED one has already reached the outside
// world. Only the last two may block.
//
// It returns only what an eligibility listing needs — id, status, the payload's supplier and the
// resolution — never the frozen payload itself, so this cannot become a route to reading another
// company's prepared communication.
// ---------------------------------------------------------------------------------------------

/**
 * Approvals that already exist for an RFQ, for deciding whether a supplier pair can be prepared
 * again. UNSCOPED BY DESIGN: see the note above. Read-only.
 */
async function rfqApprovalsForEligibility(rfqId, deps = {}) {
  const query = (deps && deps.query) || require('../db').query;
  return (await query(
    `SELECT id, status, action_payload->>'supplier_id' AS supplier_id, resolution, created_at,
            release_claimed_at, released_at
       FROM office_approvals
      WHERE action_kind = 'send_rfq_email'
        AND action_payload->>'rfq_id' = $1
      ORDER BY created_at`, [rfqId])).rows;
}

/** Everything the executor needs to decide whether an approved action may be carried out. */
async function bootstrapApprovalForExecution(approvalId, deps = {}) {
  const res = await q(deps)(
    `SELECT a.id, a.company_id, a.objective_id, a.run_id, a.action_kind, a.action_payload,
            a.status, a.release_claimed_at, a.released_at, a.resolved_by, a.resolved_at,
            a.resolution, a.previous_status, a.superseded_at, a.superseded_by, a.superseded_reason,
            o.budget_usd, o.release_mode, o.status AS objective_status
       FROM office_approvals a
       JOIN objectives o ON o.id = a.objective_id AND o.company_id = a.company_id
      WHERE a.id = $1`, [approvalId]);
  return res.rows[0] || null;
}

/** Which company authorized an external attempt, so an unresolved claim can be attributed. */
async function bootstrapApprovalOwner(approvalId, deps = {}) {
  if (!approvalId) return null;
  const res = await q(deps)(
    `SELECT id AS approval_id, company_id, objective_id, run_id
       FROM office_approvals WHERE id = $1`, [approvalId]);
  return res.rows[0] || null;
}

async function bootstrapObjectiveForContext(objectiveId, deps = {}) {
  const res = await q(deps)(
    `SELECT id, company_id, status, autonomy_tier, approval_policy, budget_usd
       FROM objectives WHERE id = $1`,
    [objectiveId]
  );
  return res.rows[0] || null;
}

// ---------------------------------------------------------------------------------------------
// K2 — CEO AUTHORITY. The one place a company is CHOSEN rather than derived.
//
// Everything else in this file derives the company from a resolved context, because an AGENT may
// not choose which company it acts for. The CEO may: picking the company is the substance of
// setting an objective. So createObjective takes a companyId explicitly, and that is not a
// loophole in the context rule — it is the human authority the context rule exists to protect.
//
// The distinction is enforced by shape rather than by trust: this function takes no context, and
// every function that takes a context has no company parameter. Neither can impersonate the
// other. Agent-reachable code paths go through resolveObjectiveContext, which reads the company
// off the stored objective and cannot be told one.
//
// An objective is created 'draft'. It grants no execution context until it is activated —
// resolveObjectiveContext refuses anything that is not 'active' — so creating an objective is
// never itself an authorization to execute.
// ---------------------------------------------------------------------------------------------

async function createObjective(spec, deps = {}) {
  const {
    id, companyId, objective, priority, kpiMetric = null, kpiTarget = null,
    deadline = null, budgetUsd = null, autonomyTier, approvalPolicy, createdBy,
  } = spec;
  if (!companyId) throw new Error('createObjective requires a companyId: an objective with no company cannot be executed');
  if (!createdBy) throw new Error('createObjective requires createdBy: an objective with no author has no authority behind it');

  const res = await q(deps)(
    `INSERT INTO objectives
       (id, company_id, objective, priority, kpi_metric, kpi_target, deadline, budget_usd,
        autonomy_tier, approval_policy, status, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'draft',$11)
     RETURNING id, company_id, status, autonomy_tier, approval_policy, budget_usd, created_at`,
    [id, companyId, objective, priority, kpiMetric, kpiTarget, deadline, budgetUsd,
     autonomyTier, approvalPolicy, createdBy]
  );
  return res.rows[0];
}

// ── THE FIRST OBJECTIVE COULD NOT BE ACTIVATED AT ALL ───────────────────────
//
// Found 2026-12-02 while turning on governed federal discovery. createObjective (above) creates a
// DRAFT, deliberately. setObjectiveStatus (below) takes a resolved context — and a resolved
// context comes from resolveCompanyContext({ runId }); a run comes from beginObjectiveRun; and
// beginObjectiveRun resolves through resolveObjectiveContext, WHICH REFUSES ANYTHING THAT IS NOT
// ACTIVE.
//
// So on a database whose objectives are all draft, there is no path to activate one. Not a policy
// refusal — a cycle. Each guard is correct and together they close the door.
//
// This is the K2 sibling of createObjective and belongs to exactly the same authority. The block
// above already settles the principle: "picking the company is the substance of setting an
// objective... that is not a loophole in the context rule — it is the human authority the context
// rule exists to protect." ACTIVATING an objective is the same act by the same person; it was
// simply never given a door.
//
// The shape distinction that block relies on is preserved, and that is what keeps this from being
// a loophole: this function takes a companyId and NO context, so an agent-reachable path — which
// only ever holds a context and can never express a company — cannot reach it. An agent cannot
// call this to promote its own objective, because it has nothing to pass.
//
// `actor` is required for the same reason createdBy is: an activation with no author has no
// authority behind it, and this is the row that turns scheduled automation on.
async function ceoSetObjectiveStatus({ companyId, id, status, actor }, deps = {}) {
  if (!companyId) throw new Error('ceoSetObjectiveStatus requires a companyId: see K2 above');
  if (!id) throw new Error('ceoSetObjectiveStatus requires an objective id');
  if (!actor) throw new Error('ceoSetObjectiveStatus requires an actor: an activation with no author has no authority behind it');
  if (!['draft', 'active', 'paused', 'met', 'missed', 'cancelled'].includes(status)) {
    throw new Error(`bad objective status: ${status}`);
  }
  // Scoped by company AND id, exactly as setObjectiveStatus is, so a correct objective id under
  // the wrong company matches nothing rather than reaching another tenant's row.
  const res = await q(deps)(
    `UPDATE objectives SET status = $3, updated_at = NOW()
      WHERE company_id = $1 AND id = $2
      RETURNING id, status, company_id, autonomy_tier, approval_policy`,
    [companyId, id, status]
  );
  return res.rows[0] || null;
}

// Activation is the CEO's separate, deliberate act — the moment an objective becomes executable.
// Scoped by company as well as by id so one company's activation cannot reach another's row.
//
// THIS one is the agent-reachable path: it takes a context and no company, so it can only change
// an objective inside the company the run already belongs to. A human act — including the first
// activation, which this cannot perform — goes through ceoSetObjectiveStatus above.
async function setObjectiveStatus(ctx, { id, status }, deps = {}) {
  assertContext(ctx);
  if (!['draft', 'active', 'paused', 'met', 'missed', 'cancelled'].includes(status)) {
    throw new Error(`bad objective status: ${status}`);
  }
  const res = await q(deps)(
    `UPDATE objectives SET status = $3, updated_at = NOW()
      WHERE company_id = $1 AND id = $2
      RETURNING id, status, company_id`,
    [ctx.companyId, id, status]
  );
  return res.rows[0] || null;
}

// ── DECISION A: WHETHER AN OBJECTIVE MAY RELEASE WITHOUT A HUMAN ────────────
//
// `release_mode` is the difference between "a human releases each approved action" (explicit) and
// "an enacted standing policy may release it unattended" (on_approval). It is NOT the kill switch:
// capability:email.send decides whether anything may send at all, human included, and nothing here
// touches it. Both controls must permit a send; this one only ever decides the human-in-the-loop
// question.
//
// Until 2026-12-15 this column had READ SITES ONLY — no write path existed anywhere in the API,
// and `POST /office/mandate/objectives` deliberately REFUSES a release_mode field because
// accepting one on creation would lift the hold through the back door. So the founder could
// authorize Decision A and have nowhere to record it, which is why the only existing write was a
// direct UPDATE in an acceptance fixture.
//
// ── WHY ACTIVE ONLY ─────────────────────────────────────────────────────────
//
// A draft or paused objective is not a licence to execute. Promoting one would pre-authorize
// unattended sending for work that is not running, and the promotion would then take effect
// silently at some later activation that nobody connected to this decision. Requiring `active`
// makes the promotion a decision about something happening now.
//
// ── WHY THIS TAKES A companyId AND NOT A CONTEXT (K2) ───────────────────────
//
// The first draft of this function took a ctx, like setObjectiveStatus. That was wrong, and the
// reason is written two functions up: an agent-reachable path HOLDS a context and can never
// express a company, so taking a ctx is precisely what lets an agent change its own objective.
// Activation already refuses to be reachable that way. Granting unattended release is strictly
// more dangerous than activating — an agent that could promote its own objective to 'on_approval'
// would be authorizing itself to send with no human — so it follows the same rule, and harder:
// an actor is mandatory, as it is for activation, because an authorization with no author has no
// authority behind it.
//
// Returns null when no ACTIVE objective with that id exists for this company — a caller must not
// read that as success. Scoped by company AND id, so a correct id under the wrong company matches
// nothing rather than reaching another tenant's row.
/**
 * Objectives a schedule may consider, with the company facts needed to judge eligibility.
 *
 * ── WHY THIS LIVES HERE AND NOT IN THE INITIATOR ──────────────────────────
 *
 * The office kernel tables are reachable in SQL only from this module, which
 * `check-office-scope-discipline.js` enforces. §6's initiator needs to SWEEP objectives across
 * companies before any context exists — it is the thing that finds the work — so it cannot take a
 * resolved context as the accessor rule normally requires.
 *
 * That is the same exception `bootstrapObjectiveForContext` above takes, and for the same reason: a
 * function whose job is to ESTABLISH which company is involved cannot require one first. The honest
 * resolution is to put the query where kernel SQL belongs rather than to exempt a second module
 * from the discipline — an exemption list that grows one reasonable entry at a time is how a
 * discipline stops being one.
 *
 * READ ONLY, and it decides nothing. Every eligibility rule stays in the initiator, where it is
 * tested; this returns rows.
 */
async function bootstrapObjectivesForInitiation(companyId = null, deps = {}) {
  const res = await q(deps)(
    `SELECT o.id, o.company_id, o.objective, o.status, o.autonomy_tier, o.budget_usd,
            c.status AS company_status
       FROM objectives o
       JOIN companies c ON c.id = o.company_id
      WHERE ($1::text IS NULL OR o.company_id = $1)
      ORDER BY o.priority, o.id`,
    [companyId]
  );
  return res.rows;
}

// Objective-level spend, measured and unmeasured, for the whole life of the objective. The
// enterprise cap is per DAY; an objective's budget is a TOTAL — a $10 objective that has spent
// $10 is finished whether that happened today or last week.
/**
 * The ACTIVE budget exception for one objective, or null. B2.5a.
 *
 * "Active" means: not revoked, and now is inside its window. All three conditions are in the SQL
 * rather than split between SQL and JavaScript, because a half-expressed predicate is how an
 * expired exception keeps authorizing spend.
 *
 * `NOW()` rather than a client timestamp, for the reason measured on 2026-11-24 in the identity
 * accessors: `effective_from` is written by Postgres with microsecond precision, a JavaScript Date
 * carries milliseconds, and comparing one clock's write against another clock's read hid a row
 * from its own creator in 142 of 200 trials. An exception granted and immediately consulted — which
 * is exactly how an operator would use it — would have appeared not to exist.
 *
 * Returns null for "no active exception" and throws for "could not tell". A caller must not read an
 * outage as permission; that is why this does not swallow.
 */
async function activeBudgetException(ctx, objectiveId, deps = {}) {
  assertContext(ctx);
  if (!objectiveId) return null;
  const res = await q(deps)(
    `SELECT id, granted_by, reason, effective_from, effective_to
       FROM office_budget_exceptions
      WHERE company_id = $1
        AND objective_id = $2
        AND revoked_at IS NULL
        AND effective_from <= NOW()
        AND effective_to   >  NOW()
      LIMIT 1`,
    [ctx.companyId, objectiveId]
  );
  if (!res.rows.length) return null;
  const r = res.rows[0];
  return Object.freeze({
    id: r.id, grantedBy: r.granted_by, reason: r.reason,
    effectiveFrom: r.effective_from, effectiveTo: r.effective_to,
  });
}

// ── WHICH OBJECTIVES MAY RECEIVE WORK ────────────────────────────────────────
//
// Added 2026-12-16 with objective-scoped worker tasks. A company-scoped task must name an objective,
// so a caller has to ask which of them are ACTIVE — and check-office-scope-discipline.js is right to
// refuse that question being asked in SQL at the call site: "a predicate written at the call site is
// a predicate somebody can forget." The first version of the mandate route asked it directly and
// that check caught it.
//
// Scoped by company AND status. A draft or paused objective is not a licence to execute, so it is
// not offered here — the same rule setObjectiveReleaseMode applies by refusing anything but ACTIVE.
async function activeObjectivesForCompany({ companyId }, deps = {}) {
  if (!companyId) throw new Error('activeObjectivesForCompany requires a companyId');
  const res = await q(deps)(
    `SELECT id, objective, priority, release_mode, created_at
       FROM objectives
      WHERE company_id = $1 AND status = 'active'
      ORDER BY created_at ASC`,
    [companyId]
  );
  return res.rows;
}

async function setObjectiveReleaseMode({ companyId, id, releaseMode, actor }, deps = {}) {
  if (!companyId) throw new Error('setObjectiveReleaseMode requires a companyId: see K2 above');
  if (!id) throw new Error('setObjectiveReleaseMode requires an objective id');
  if (!actor) {
    throw new Error('setObjectiveReleaseMode requires an actor: releasing without a human is an '
      + 'authorization, and one with no author has no authority behind it');
  }
  if (!['explicit', 'on_approval'].includes(releaseMode)) {
    throw new Error(`bad release mode: ${releaseMode}`);
  }
  // The PREVIOUS value comes back from the same statement rather than a read before it. A separate
  // SELECT could observe a value that another writer changed before this UPDATE landed, and the
  // audit would then record a transition that never happened.
  const res = await q(deps)(
    `UPDATE objectives o
        SET release_mode = $3, updated_at = NOW()
       FROM (SELECT id, release_mode FROM objectives WHERE company_id = $1 AND id = $2) prev
      WHERE o.company_id = $1 AND o.id = $2 AND o.status = 'active' AND prev.id = o.id
      RETURNING o.id, o.status, o.release_mode, o.company_id,
                prev.release_mode AS previous_release_mode`,
    [companyId, id, releaseMode]
  );
  return res.rows[0] || null;
}

// ---------------------------------------------------------------------------------------------
// Reads. Each one is scoped by the context's company and by nothing the caller passed.
// ---------------------------------------------------------------------------------------------

async function listObjectives(ctx, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `SELECT id, objective, priority, kpi_metric, kpi_target, deadline, budget_usd,
            autonomy_tier, approval_policy, release_mode, status, created_by, created_at
       FROM objectives
      WHERE company_id = $1
      ORDER BY priority, created_at DESC`,
    [ctx.companyId]
  );
  return res.rows;
}

// ── THE OBJECTIVE AN APPROVAL HANGS ON ──────────────────────────────────────
//
// Added 2026-12-06 because the federal approval routes needed it and the kernel-accessor gate
// refused the alternative — a `FROM objectives` written at the call site, which is "a predicate
// somebody can forget". It was right to: the predicate here is company scoping, and the whole
// point of this file is that it lives in one place.
//
// Why an approval needs this at all: office_approvals.run_id is NOT NULL, agent_runs is welded to
// objectives by (objective_id, company_id) MATCH FULL, and MATCH FULL means both columns or
// neither. So a company-scoped run — which every approval requires — must belong to an objective.
//
// Returns at most TWO rows on purpose. One is the answer; two tells the caller the choice is
// ambiguous, and a caller that silently picked the first of several would be attaching a
// Director's decision to whichever objective sorted earliest.
async function activeObjectivesForApproval(ctx, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `SELECT id, objective FROM objectives
      WHERE company_id = $1 AND status = 'active'
      ORDER BY created_at
      LIMIT 2`,
    [ctx.companyId]
  );
  return res.rows;
}

// Deliberately takes the objective id as an argument AND still scopes by company. A caller who
// substitutes another company's objective id — the "changing a query parameter" attack — gets
// zero rows rather than that company's objective.
async function getObjective(ctx, objectiveId, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `SELECT id, objective, priority, status, autonomy_tier, approval_policy, budget_usd, company_id,
            kpi_metric, kpi_target, release_mode, deadline
       FROM objectives
      WHERE company_id = $1 AND id = $2`,
    [ctx.companyId, objectiveId]
  );
  return res.rows[0] || null;
}

async function listOpenExceptions(ctx, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `SELECT id, run_id, objective_id, source, reason, severity, status, owner_user_id,
            created_at, sla_hours,
            EXTRACT(EPOCH FROM (NOW() - created_at)) / 3600.0 AS age_hours,
            (sla_hours IS NOT NULL
               AND NOW() - created_at > (sla_hours || ' hours')::interval) AS sla_breached
       FROM office_exceptions
      WHERE company_id = $1 AND status IN ('open','acknowledged')
      ORDER BY
        CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
        created_at`,
    [ctx.companyId]
  );
  return res.rows;
}

async function listPendingApprovals(ctx, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `SELECT id, run_id, objective_id, action_kind, action_payload, owner_user_id, reason,
            created_at, acknowledged_at,
            EXTRACT(EPOCH FROM (NOW() - created_at)) / 3600.0 AS age_hours
       FROM office_approvals
      WHERE company_id = $1 AND status = 'pending'
      ORDER BY created_at`,
    [ctx.companyId]
  );
  return res.rows;
}

// Spend for the company's current UTC day. The $100/day cap is NOT enforced here — K5 budget
// refusal is a separate authorization and its production activation requires a ruling. This is
// the measurement the cap will later read.
// Spend for the company's current UTC day, with UNMEASURED CALLS COUNTED SEPARATELY rather than
// summed as zero. A budget that reads only `usd` would under-report by exactly the amount it could
// not see, so `unknown_calls` travels with it and K5's refusal surface must consult both.
async function spendToday(ctx, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `SELECT COALESCE(SUM(cost_usd) FILTER (WHERE cost_known), 0)::float8 AS usd,
            COUNT(*)::int AS calls,
            COUNT(*) FILTER (WHERE NOT cost_known)::int AS unknown_calls
       FROM office_cost_ledger
      WHERE company_id = $1 AND at >= date_trunc('day', NOW())`,
    [ctx.companyId]
  );
  return res.rows[0];
}

// Attributable provider cost per model, for the company, over all recorded time.
//
// `spendToday` answers the BUDGET question — what has this company spent since UTC midnight. This
// answers the UNIT ECONOMICS question — what has it spent in total, split by model, which is the
// marginal input to a price per delivered intelligence record.
//
// It keeps spendToday's treatment of unmeasured calls, and for the same reason: a call whose cost
// could not be measured is counted in `unknown_calls`, never summed as zero. A cost-per-record
// figure built by dividing a total that silently omits unmeasured calls is wrong in the direction
// that makes a price look safe.
// Signature is (ctx, opts, deps) to match every other accessor a dataset may name; this one
// takes no options, and saying so beats having two calling conventions.
async function costByModel(ctx, _opts = {}, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `SELECT model,
            COUNT(*)::int AS calls,
            COUNT(*) FILTER (WHERE NOT cost_known)::int AS unknown_calls,
            COALESCE(SUM(cost_usd) FILTER (WHERE cost_known), 0)::float8 AS cost_usd,
            COALESCE(SUM(tokens_input), 0)::bigint AS tokens_input,
            COALESCE(SUM(tokens_output), 0)::bigint AS tokens_output,
            MIN(at) AS first_at,
            MAX(at) AS last_at
       FROM office_cost_ledger
      WHERE company_id = $1
      GROUP BY model
      ORDER BY 4 DESC
      LIMIT 50`,
    [ctx.companyId]
  );
  return res.rows;
}

async function listOutcomes(ctx, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `SELECT id, run_id, objective_id, outcome, business_effect, effect_ref, at
       FROM office_outcomes
      WHERE company_id = $1
      ORDER BY at DESC`,
    [ctx.companyId]
  );
  return res.rows;
}

// ---------------------------------------------------------------------------------------------
// Writes. The company comes off the context; the composite FK then refuses any row whose
// (run_id, company_id) pair is not a real execution of that company. The guard is the database's,
// not this file's — this file only declines to hand it the wrong thing.
// ---------------------------------------------------------------------------------------------

// costKnown is REQUIRED, not inferred from costUsd being null — an inferred flag can be silently
// wrong in exactly the direction that matters (a caller that forgot to pass a cost would file it as
// "known to be nothing"). The database CHECK enforces that the pair is coherent either way.
async function recordCost(ctx, { runId, provider, model, tokensInput, tokensOutput,
  costUsd, costKnown, agent = null, workflow = null }, deps = {}) {
  assertContext(ctx);
  if (typeof costKnown !== 'boolean') {
    throw new Error('recordCost requires an explicit costKnown: an unmeasured call must not be filed as free');
  }
  const res = await q(deps)(
    `INSERT INTO office_cost_ledger
       (company_id, run_id, objective_id, provider, model, tokens_input, tokens_output,
        cost_usd, cost_known, agent, workflow)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id, cost_known`,
    [ctx.companyId, runId, ctx.objectiveId || null, provider, model,
     tokensInput ?? null, tokensOutput ?? null,
     costKnown ? costUsd : null, costKnown, agent, workflow]
  );
  return res.rows[0];
}

async function openException(ctx, { id, runId, source, reason, severity, ownerUserId, slaHours }, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `INSERT INTO office_exceptions
       (id, company_id, run_id, objective_id, source, reason, severity, owner_user_id, sla_hours)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, status, created_at`,
    [id, ctx.companyId, runId, ctx.objectiveId || null, source, reason, severity,
     ownerUserId ?? null, slaHours ?? null]
  );
  return res.rows[0];
}

// Resolution is scoped by company as well as by id, so one company cannot close another's
// exception by guessing its id. The UPDATE matching zero rows is the refusal.
async function resolveException(ctx, { id, resolvedBy, resolution }, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `UPDATE office_exceptions
        SET status = 'resolved', resolved_at = NOW(), resolved_by = $3, resolution = $4
      WHERE company_id = $1 AND id = $2 AND status IN ('open','acknowledged')
      RETURNING id, status`,
    [ctx.companyId, id, resolvedBy, resolution]
  );
  return res.rows[0] || null;
}

// ── STANDING POLICY, CONNECTED TO THE PATH THAT CREATES APPROVALS ───────────
//
// `considerForAutoApproval` in autonomy-policy.js was complete before today — stop check,
// kill-state refusal, monetary ceiling, atomic daily and cumulative usage claims, business-action
// limits, give-back on every failure path, and a decision written through this module's own
// `decideApproval` so the audit names both the policy and the human whose authority it runs on.
//
// IT HAD NO CALLERS. Not one, outside its own tests. A founder could enact a standing policy and
// every routine action would still wait for an individual approval, because nothing ever asked the
// policy. The capability existed and delivered nothing — the same shape as a readiness list that
// names no tables and a transport that exits 0 having done nothing.
//
// This is the call. It is deliberately the ONLY change:
//
//   · No executor is touched. `execute.js` still requires status='approved', an unclaimed release,
//     an active objective, a release_mode it recognises, and a kill-switch check before any claim.
//     Those six refusals are untouched, so there is no bypass — what changes is the BASIS on which
//     an approval reaches 'approved', not what an approved action may then do.
//   · No transport is touched. email-gate.js still gates every send.
//   · Required lazily. autonomy-policy.js requires THIS module at load time, so requiring it back
//     at load time would close a cycle; the same lazy pattern the budget ceiling already uses.
//   · Never throws. If consideration fails for any reason the approval stays pending, which is a
//     human escalation — the safe direction, and the one the founder's workflow ends with.
//
// `agent` is forwarded because withinBounds refuses an agent-restricted policy when no agent is
// supplied ('agent_not_supplied_so_restriction_unprovable'). A caller that omits it gets the
// refusal, not an exemption.
async function requestApproval(
  ctx, { id, runId, actionKind, actionPayload, reason, ownerUserId }, deps = {}
) {
  assertContext(ctx);
  const res = await q(deps)(
    `INSERT INTO office_approvals
       (id, company_id, run_id, objective_id, action_kind, action_payload, reason, owner_user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, status, created_at`,
    [id, ctx.companyId, runId, ctx.objectiveId || null, actionKind,
     JSON.stringify(actionPayload ?? {}), reason, ownerUserId ?? null]
  );
  const row = res.rows[0];

  // ── WHO IS ACTING IS READ, NOT ACCEPTED ───────────────────────────────────
  //
  // The agent comes from the run row via context.agentForRun, never from a parameter and never
  // from a field on ctx — see the long note in context.js for why both of those are forgeable. The
  // `agent` parameter this function briefly accepted was removed rather than left as a shadowed
  // fallback: a parameter that is silently ignored is a false affordance, and the next caller to
  // pass it would believe it had taken effect.
  //
  // ctx.runId, not the caller's runId. The INSERT above records the caller's runId because that is
  // what the approval belongs to, but identity is resolved against the run the CONTEXT was built
  // from. Where a caller passes a runId that is not its own, the authorization is still decided on
  // the context's own run.
  let agent = null;
  try {
    // eslint-disable-next-line global-require
    agent = await require('./context').agentForRun(
      { runId: ctx.runId || null, companyId: ctx.companyId }, deps
    );
  } catch (_) {
    agent = null; // unestablished, therefore unrestricted-policy-ineligible
  }

  let policy = { autoApproved: false, reason: 'not_considered' };
  try {
    // eslint-disable-next-line global-require
    const POLICY = require('./autonomy-policy');
    policy = await POLICY.considerForAutoApproval(ctx, { approvalId: row.id, agent }, deps);
  } catch (e) {
    policy = { autoApproved: false, reason: 'consideration_failed', detail: e.message };
  }

  // The status is re-read from the decision rather than assumed: considerForAutoApproval writes
  // through decideApproval, so reporting the INSERT's 'pending' after a successful auto-approval
  // would hand the caller a stale answer about the row it just created.
  return { ...row, status: policy && policy.autoApproved ? 'approved' : row.status, policy };
}

// ── SUPERSESSION: THE ONE NEW TRANSITION, AND NOTHING WIDER ─────────────────
//
//   approved + NEVER EXTERNALLY CLAIMED  →  superseded
//
// Deliberately NOT a change to decideApproval, and deliberately not a generic setApprovalStatus.
// decideApproval owns the human verdict — pending → approved or pending → rejected — and the fact
// that neither can afterwards be changed through it is a property worth keeping. Widening its
// predicate to admit this transition would have bought one correction at the cost of making every
// decided approval re-decidable.
//
// ── WHY THE CLAIM TABLE IS IN THE PREDICATE ───────────────────────────────
//
//   "Once external execution has been claimed, approval supersession is too late."
//
// release_claimed_at being NULL is the control plane's belief about that. supplier_outreach_log is
// where the external attempt is actually recorded, and it is written by a different code path at a
// different moment — the claim is taken BEFORE the mailer, precisely so a crash between them is
// visible. So both are required, and the stronger source is included rather than assumed to agree:
// if a claim row exists for this approval, or for its (rfq, supplier) pair, the outside world may
// already have been reached and the question of whether to supersede is moot.
//
// ONE STATEMENT, so there is no window between checking and acting. A caller that read the status
// first and then updated could be overtaken by a release in between — which is the one ordering
// that must never be possible here.
//
// Returns the row on success, or null. The caller says precisely why nothing happened; this
// function does not guess, because "no rows matched" has several causes and they are not alike.
async function supersedeApproval(ctx, { approvalId, supersededBy, reason }, deps = {}) {
  assertContext(ctx);
  if (!approvalId) throw new Error('supersedeApproval requires an approvalId');
  if (!supersededBy) throw new Error('supersedeApproval requires an actor: a supersession with no author is not evidence');
  if (!reason || String(reason).trim().length < 12) {
    throw new Error('supersedeApproval requires a durable reason: a terminal status nobody can account for later is worth little more than no record');
  }
  const res = await q(deps)(
    `UPDATE office_approvals a
        SET status = 'superseded',
            previous_status = a.status,
            superseded_at = NOW(),
            superseded_by = $3,
            superseded_reason = $4
      WHERE a.company_id = $1
        AND a.id = $2
        AND a.status = 'approved'
        AND a.release_claimed_at IS NULL
        AND a.released_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM supplier_outreach_log s
           WHERE s.approval_id = a.id
              OR (s.rfq_id = a.action_payload->>'rfq_id'
                  AND s.supplier_id = a.action_payload->>'supplier_id'))
      RETURNING id, status, previous_status, superseded_at, superseded_by, superseded_reason,
                resolution, resolved_by, resolved_at`,
    [ctx.companyId, approvalId, supersededBy, String(reason).trim()]
  );
  return res.rows[0] || null;
}

async function decideApproval(ctx, { id, decision, resolvedBy, resolution = null }, deps = {}) {
  assertContext(ctx);
  if (!['approved', 'rejected'].includes(decision)) throw new Error(`bad approval decision: ${decision}`);
  // `resolution` is WHY the human decided as they did, stored beside the verdict. Optional at this
  // layer so existing callers are unaffected; the operator-facing script requires it, because a
  // decision nobody can account for later is worth little more than no decision.
  //
  // Still arbitrated on status = 'pending': the WHERE clause is what makes a second decision
  // impossible, rather than a prior SELECT the caller is trusted to have done.
  const res = await q(deps)(
    `UPDATE office_approvals
        SET status = $3, resolved_at = NOW(), resolved_by = $4, resolution = COALESCE($5, resolution)
      WHERE company_id = $1 AND id = $2 AND status = 'pending'
      RETURNING id, status, resolution`,
    [ctx.companyId, id, decision, resolvedBy, resolution]
  );
  return res.rows[0] || null;
}

// K7 release, arbitrated. Lives here because this file owns every kernel table name — and because
// the scope-discipline check correctly refused to exempt approval.js: it is product code, and
// product code may never hold a kernel predicate at the call site.
//
// The claim and the read are ONE statement. A SELECT-then-UPDATE would let two concurrent releases
// both see 'approved' and both act, which is one human decision authorising two consequential
// sends. `released_at IS NULL` is what makes a second release impossible.
// ── WHAT THIS CLAIM MEANS, EXACTLY (ruling §2) ────────────────────────────────
//
// It means: THE EXECUTOR HAS DURABLY TAKEN RESPONSIBILITY FOR ATTEMPTING THIS EXTERNAL ACTION.
//
// It does NOT mean the supplier received anything. It runs before the supplier claim and before
// the mailer, so treating it as proof of delivery is how a durable record comes to lie — which is
// the ambiguity ruling §2 required removing.
//
// `release_claimed_at` carries that meaning in its name. `released_at` is kept in step with it for
// the existing checks and predicates that reference it, and means the same narrow thing.
//
// Arbitrated: the WHERE clause decides, so two concurrent executors cannot both claim. A
// SELECT-then-UPDATE would leave exactly the window this exists to close.
async function claimApprovalRelease(ctx, { approvalId, releasedBy }, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `UPDATE office_approvals
        SET release_claimed_at = NOW(), release_claimed_by = $3,
            released_at = NOW(), released_by = $3
      WHERE company_id = $1 AND id = $2
        AND status = 'approved'
        AND release_claimed_at IS NULL
        AND released_at IS NULL
      RETURNING id, action_kind, action_payload, resolved_by, resolved_at,
                release_claimed_at, release_claimed_by`,
    [ctx.companyId, approvalId, releasedBy]
  );
  return res.rows[0] || null;
}

// Why a release did not happen. 'not_approved' and 'already_released' call for very different
// operator responses, so they are distinguished rather than collapsed into a single failure.
// ── THE REVIEW SURFACE'S READS (CEO decision 2026-11-11, priority 2) ───────
//
// src/api/approvals.routes.js had these inline and the scope-discipline check refused it within
// minutes — correctly, and for the reason its own message gives: "a predicate written at the call
// site is a predicate somebody can forget." A forgotten company_id on THIS read would show one
// tenant another's held commercial letters, including the rendered message.
//
// listPendingApprovals already exists and is not enough here: a review screen needs the
// resolution and release columns, and needs to show decided items too, so that "why can I not
// approve this" is answerable on the screen.

/** Held actions for a review screen. Company-scoped; `statuses` is a whitelist, not free text. */
async function approvalsForReview(ctx, { statuses = ['pending'] } = {}, deps = {}) {
  assertContext(ctx);
  const allowed = ['pending', 'approved', 'rejected', 'superseded', 'expired'];
  const want = (Array.isArray(statuses) ? statuses : [statuses])
    .map((x) => String(x).toLowerCase())
    .filter((x) => allowed.includes(x));
  if (!want.length) return [];
  return (await q(deps)(
    `SELECT id, company_id, run_id, action_kind, action_payload, status, owner_user_id, reason,
            created_at, resolved_at, resolved_by, resolution, released_at, released_by
       FROM office_approvals
      WHERE company_id = $1 AND status = ANY($2)
      ORDER BY created_at`, [ctx.companyId, want])).rows;
}

/**
 * One held action, for review or for a decision.
 *
 * Company-scoped, so "another company's approval" and "no such approval" are indistinguishable to
 * the caller — which is the wanted behaviour: a 404 that differs from a 403 is an enumeration
 * oracle for other tenants' approval ids.
 */
async function approvalForReview(ctx, approvalId, deps = {}) {
  assertContext(ctx);
  return (await q(deps)(
    `SELECT id, company_id, run_id, action_kind, action_payload, status, owner_user_id, reason,
            created_at, resolved_at, resolved_by, resolution, released_at, released_by
       FROM office_approvals WHERE company_id = $1 AND id = $2`,
    [ctx.companyId, approvalId])).rows[0] || null;
}

// ── THE TRANSPORT'S AUTHORIZATION CHECK, ANSWERED INSIDE THE KERNEL ─────────
//
// email-gate.js refuses any send leaving the company unless a RELEASED approval authorises those
// exact bytes (CEO decision 2026-11-11, priority 1). That check needs office_approvals, and
// office_approvals is a kernel table, so the SQL lives here — scripts/check-office-scope-discipline.js
// refuses to exempt product code and is right to: a predicate written at the call site is a
// predicate somebody can forget.
//
// I had this query in email-gate.js first, written as `FROM ${APPROVAL_TABLE}`. The scanner did
// not flag it, because a constant hides the table name from a text search — I got past a checker
// by accident, using exactly the indirection this programme keeps finding in its own code. The
// scanner now also refuses a product file that merely NAMES a kernel table in a constant.
//
// ── WHY THIS ONE IS NOT COMPANY-SCOPED, AND WHY THAT IS SAFE ────────────────
//
// The transport has no company context: it has a recipient, a capability and an approval id. It
// cannot be given one without the caller supplying it, which is the thing context.js exists to
// refuse.
//
// So instead of widening the read, this returns a VERDICT and nothing else — {ok} or
// {ok:false, reason, detail}. No payload, no recipient, no company, no other company's data
// crosses back. A caller that names an approval id it should not know still learns only whether
// that id authorises the bytes it already holds, which it could determine by attempting the send.
//
// Fail closed on every uncertainty, an unreadable database included.
async function verifyReleasedApprovalForDigest({ approvalId, digest }, deps = {}) {
  if (!approvalId) {
    return { ok: false, reason: 'approval_required',
      detail: 'this message leaves the company and carries no approval id' };
  }
  if (!digest) {
    return { ok: false, reason: 'digest_required',
      detail: `approval ${approvalId} was presented without a digest of the message, so nothing `
        + 'ties the approval to these bytes' };
  }

  let row;
  try {
    row = (await q(deps)(
      `SELECT id, status, released_at, action_payload FROM office_approvals WHERE id = $1`,
      [approvalId])).rows[0];
  } catch (e) {
    return { ok: false, reason: 'approval_unreadable',
      detail: `the approval record could not be read (${e && e.message}); an unverifiable `
        + 'authorization is not an authorization' };
  }

  if (!row) return { ok: false, reason: 'no_such_approval', detail: `no approval ${approvalId} exists` };
  if (row.status !== 'approved') {
    return { ok: false, reason: 'approval_not_granted',
      detail: `approval ${approvalId} is '${row.status}'` };
  }
  // RELEASED, not merely approved. claimApprovalRelease is what claims the single use of a human
  // decision, and a message reaching a provider without having gone through it has skipped the
  // one control that stops one decision authorising two sends.
  if (!row.released_at) {
    return { ok: false, reason: 'approval_not_released',
      detail: `approval ${approvalId} is approved but was never released; the transport was `
        + 'reached without passing through release()' };
  }

  const payload = row.action_payload || {};
  if (!payload.transport_digest) {
    return { ok: false, reason: 'approval_has_no_digest',
      detail: `approval ${approvalId} records no transport digest, so the approved artefact and `
        + 'the message about to be sent cannot be compared' };
  }
  if (payload.transport_digest !== digest) {
    return { ok: false, reason: 'approval_digest_mismatch',
      detail: `approval ${approvalId} authorises ${payload.transport_digest}; the message about `
        + `to be sent is ${digest}` };
  }
  return { ok: true };
}

async function approvalReleaseState(ctx, approvalId, deps = {}) {
  assertContext(ctx);
  // action_payload is returned so the release path can REVALIDATE the authority the frozen
  // communication asserts — specifically whether its signatory is still active — without
  // re-deriving or rewriting any of it.
  const res = await q(deps)(
    // action_kind is returned so a caller can establish WHAT an approval authorised, not merely
    // that it was approved. Without it, campaign activation could only check "approved and in
    // this company" — which is how an approved supplier letter became sufficient authority to
    // start a prospect campaign.
    `SELECT status, released_at, released_by, release_claimed_at, release_claimed_by,
            resolved_at, resolved_by, action_kind, action_payload, objective_id, run_id
       FROM office_approvals
      WHERE company_id = $1 AND id = $2`,
    [ctx.companyId, approvalId]
  );
  return res.rows[0] || null;
}

async function recordOutcome(ctx, { id, runId, outcome, businessEffect, effectRef }, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `INSERT INTO office_outcomes
       (id, company_id, run_id, objective_id, outcome, business_effect, effect_ref)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, outcome, at`,
    [id, ctx.companyId, runId, ctx.objectiveId || null, outcome,
     businessEffect ?? null, effectRef ?? null]
  );
  return res.rows[0];
}

// Objective-level spend, measured and unmeasured, for the whole life of the objective. The
// enterprise cap is per DAY; an objective's budget is a TOTAL — a $10 objective that has spent
// $10 is finished whether that happened today or last week.
async function spendForObjective(ctx, objectiveId, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `SELECT COALESCE(SUM(cost_usd) FILTER (WHERE cost_known), 0)::float8 AS usd,
            COUNT(*)::int AS calls,
            COUNT(*) FILTER (WHERE NOT cost_known)::int AS unknown_calls
       FROM office_cost_ledger
      WHERE company_id = $1 AND objective_id = $2`,
    [ctx.companyId, objectiveId]
  );
  return res.rows[0];
}

// Unmeasured AI spend attributable to ONE run. The fail-closed release gate reads this: a
// consequential action must not be released on the back of a call whose cost nobody knows.
async function unmeasuredForRun(ctx, runId, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `SELECT COUNT(*) FILTER (WHERE NOT cost_known)::int AS unknown_calls,
            COUNT(*)::int AS calls
       FROM office_cost_ledger
      WHERE company_id = $1 AND run_id = $2`,
    [ctx.companyId, runId]
  );
  return res.rows[0];
}

// ── K9: PROVENANCE FOR ONE GOVERNED RUN ─────────────────────────────────────
//
// Answers, from durable evidence only:
//
//   "Which CEO objective caused this supplier action, what did the AI do, what did it cost,
//    who approved it, and what happened?"
//
// Company-scoped like every other read, and it RETROFITS NOTHING: it reports what a governed run
// recorded. A pre-K9 row has no objective and will simply return nothing, which is the correct
// answer rather than an inferred one.
async function provenance(ctx, runId, deps = {}) {
  assertContext(ctx);
  const query = q(deps);

  const run = (await query(
    `SELECT r.run_id, r.state, r.workflow, r.agent, r.trigger, r.attempt,
            r.created_at, r.started_at, r.ended_at,
            o.id AS objective_id, o.objective, o.priority, o.kpi_metric, o.kpi_target,
            o.deadline, o.budget_usd, o.autonomy_tier, o.approval_policy, o.created_by
       FROM agent_runs r
       JOIN objectives o ON o.id = r.objective_id AND o.company_id = r.company_id
      WHERE r.company_id = $1 AND r.run_id = $2`,
    [ctx.companyId, runId]
  )).rows[0];
  if (!run) return null;

  const ai = (await query(
    `SELECT provider, model, agent, workflow, tokens_input, tokens_output,
            cost_usd, cost_known, at
       FROM office_cost_ledger
      WHERE company_id = $1 AND run_id = $2 ORDER BY at`,
    [ctx.companyId, runId]
  )).rows;

  // External human representation is part of business provenance (ruling §13): who the supplier
  // would reply to, and who decided, are projected out of the frozen payload rather than
  // re-resolved — re-resolving would answer "who holds the role now", not "who did this letter
  // claim to be from".
  const approvals = (await query(
    `SELECT id, action_kind, status, reason, resolution, owner_user_id, created_at,
            resolved_by, resolved_at, released_at, released_by,
            action_payload ->> 'signed_by_name'    AS signed_by_name,
            action_payload ->> 'signed_by_title'   AS signed_by_title,
            action_payload ->> 'signed_by_email'   AS signed_by_email,
            action_payload ->> 'signed_by_user_id' AS signed_by_user_id,
            action_payload ->> 'identity_decision_id' AS identity_decision_id
       FROM office_approvals
      WHERE company_id = $1 AND run_id = $2 ORDER BY created_at`,
    [ctx.companyId, runId]
  )).rows;

  const outcomes = (await query(
    `SELECT id, outcome, business_effect, effect_ref, at
       FROM office_outcomes
      WHERE company_id = $1 AND run_id = $2 ORDER BY at`,
    [ctx.companyId, runId]
  )).rows;

  const exceptions = (await query(
    `SELECT id, source, reason, severity, status, created_at, resolved_at, resolution
       FROM office_exceptions
      WHERE company_id = $1 AND run_id = $2 ORDER BY created_at`,
    [ctx.companyId, runId]
  )).rows;

  // Measured AI spend is reported as a LOWER BOUND whenever any call was unmeasured. Summing
  // unknown costs as zero here would be the same defect as costOf() returning 0.
  const measured = ai.filter((a) => a.cost_known);
  const unmeasured = ai.length - measured.length;

  return {
    objective: {
      id: run.objective_id, objective: run.objective, priority: run.priority,
      kpi_metric: run.kpi_metric, kpi_target: run.kpi_target, deadline: run.deadline,
      budget_usd: run.budget_usd, autonomy_tier: run.autonomy_tier,
      approval_policy: run.approval_policy, created_by: run.created_by,
    },
    run: {
      run_id: run.run_id, state: run.state, workflow: run.workflow, agent: run.agent,
      trigger: run.trigger, attempt: run.attempt,
      created_at: run.created_at, started_at: run.started_at, ended_at: run.ended_at,
    },
    ai_calls: ai,
    ai_cost: {
      measured_usd: measured.reduce((t, a) => t + Number(a.cost_usd || 0), 0),
      measured_calls: measured.length,
      unmeasured_calls: unmeasured,
      lower_bound: unmeasured > 0,
    },
    approvals,
    outcomes,
    exceptions,
  };
}


// ── ASSIGNMENTS: WHO OWNS A PIECE OF COMMERCIAL WORK ────────────────────────
//
// The worklist read every item as "unassigned" because nothing recorded ownership. These are the
// only four functions that touch office_assignments, for the same reason every other kernel
// predicate lives here: a company filter written at a call site is a company filter somebody can
// forget, and this one decides whose customer a person sees.

/** Live assignments for this company, keyed by the worklist item they own. */
async function listActiveAssignments(ctx, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `SELECT item_key, category, owner_user_id, assigned_by, assigned_at, due_at, note
       FROM office_assignments
      WHERE company_id = $1 AND released_at IS NULL`,
    [ctx.companyId]
  );
  return res.rows;
}

/**
 * Give a worklist item an owner.
 *
 * Reassignment is a RELEASE then an INSERT, in one statement each inside a transaction, rather than
 * an UPDATE of the live row: the partial unique index permits one live assignment per item, and the
 * released row is the record of who held it before. An UPDATE would silently erase that.
 */
async function assignWorklistItem(ctx, { id, itemKey, category, ownerUserId, assignedBy, dueAt = null, note = null }, deps = {}) {
  assertContext(ctx);
  if (!itemKey) throw new Error('assignWorklistItem requires an itemKey');
  if (!ownerUserId) throw new Error('assignWorklistItem requires an ownerUserId');
  if (!assignedBy) throw new Error('assignWorklistItem requires assignedBy: an assignment with no author is not an audit trail');
  const run = q(deps);
  await run(
    `UPDATE office_assignments SET released_at = NOW(), released_by = $3
      WHERE company_id = $1 AND item_key = $2 AND released_at IS NULL`,
    [ctx.companyId, itemKey, assignedBy]
  );
  const res = await run(
    `INSERT INTO office_assignments (id, company_id, item_key, category, owner_user_id, assigned_by, due_at, note)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     RETURNING id, item_key, category, owner_user_id, assigned_by, assigned_at, due_at, note`,
    // THE ID IS DEFAULTED HERE RATHER THAN DEMANDED OF EVERY CALLER. `id` is NOT NULL, and the only
    // caller that existed when this was written (the HTTP route) minted its own — so the next
    // caller, the AI COO's automatic assignment, failed on the NOT NULL for every item it tried to
    // assign. A required argument that one caller happens to supply is a trap for the second.
    [id || `asg-${require('crypto').randomUUID()}`,
     ctx.companyId, itemKey, category, ownerUserId, assignedBy, dueAt, note]
  );
  return res.rows[0] || null;
}

/**
 * An employee has SEEN a piece of work. Idempotent: acknowledging twice keeps the first time,
 * because when they first saw it is the fact, and overwriting it would erase the only evidence of
 * how long it sat unlooked-at.
 */
async function acknowledgeAssignment(ctx, { itemKey, acknowledgedBy, ownerUserId = null } = {}, deps = {}) {
  assertContext(ctx);
  if (!itemKey) throw new Error('acknowledgeAssignment requires an itemKey');
  if (!acknowledgedBy) throw new Error('acknowledgeAssignment requires acknowledgedBy');
  // `ownerUserId` CONSTRAINS the row rather than naming the actor. The route passes it for a
  // non-admin so the UPDATE can only match a row that already names that person — the
  // authorization is a WHERE clause the caller cannot omit by forgetting a check, and a mismatch
  // is zero rows updated, which is the refusal.
  const res = await q(deps)(
    `UPDATE office_assignments
        SET acknowledged_at = NOW(), acknowledged_by = $3
      WHERE company_id = $1 AND item_key = $2
        AND released_at IS NULL AND acknowledged_at IS NULL
        AND ($4::text IS NULL OR owner_user_id = $4)
      RETURNING id, item_key, owner_user_id, acknowledged_at`,
    [ctx.companyId, itemKey, acknowledgedBy, ownerUserId]
  );
  return { acknowledged: (res.rows || []).length > 0, row: res.rows[0] || null };
}

/**
 * An employee has DONE it. Ownership is NOT released: the item keeps its owner so automatic
 * assignment does not immediately hand finished work to somebody else, and the record of who did it
 * survives.
 */
async function completeAssignment(ctx, {
  itemKey, completedBy, note = null, ownerUserId = null,
} = {}, deps = {}) {
  assertContext(ctx);
  if (!itemKey) throw new Error('completeAssignment requires an itemKey');
  if (!completedBy) throw new Error('completeAssignment requires completedBy');
  const res = await q(deps)(
    // Completing also acknowledges, via COALESCE: doing something you never ticked as seen is
    // still having seen it, and leaving acknowledged_at null would make the queue look ignored.
    `UPDATE office_assignments
        SET completed_at = NOW(), completed_by = $3, completion_note = $4,
            acknowledged_at = COALESCE(acknowledged_at, NOW()),
            acknowledged_by = COALESCE(acknowledged_by, $3)
      WHERE company_id = $1 AND item_key = $2
        AND released_at IS NULL AND completed_at IS NULL
        AND ($5::text IS NULL OR owner_user_id = $5)
      RETURNING id, item_key, owner_user_id, completed_at`,
    [ctx.companyId, itemKey, completedBy, note, ownerUserId]
  );
  return { completed: (res.rows || []).length > 0, row: res.rows[0] || null };
}

/** One employee's own live assignments — the employee-specific worklist's scope. */
// ── MEMBERSHIP IS THE GATE, AND IT IS READ, NOT ASSUMED ─────────────────────
//
// §2 requires explicit company membership and immediate access revocation. Authentication answers
// "who is this" and the owner predicate answers "is this theirs", but neither answers "does this
// person still work on this company's commercial book" — and that is the question a revocation
// changes. Without this read, setting office_workforce.active = false removes someone from the
// directory and from automatic assignment while leaving every assignment they already hold fully
// operable, which is not revocation.
//
// Returned as a row rather than a boolean so a caller can distinguish "no such member" from "a
// member who is inactive", and say which. An unreadable directory THROWS — a membership that
// cannot be read is not a membership, and treating an error as absence would quietly deny a
// working employee while treating it as presence would quietly admit a revoked one.
// The INVERSE of activeWorkforceMember: not "is this person in that company"
// but "which companies is this person in". Needed by
// resolveCompanyForReadSession, which cannot ask the question the other way
// round — it is trying to discover the company, so it has no ctx to assert.
//
// Deliberately takes NO ctx for that reason, and is therefore read-only, returns
// ids only, and filters to active memberships of active companies. It cannot be
// used to widen anything: a caller still has to decide what to do when the
// answer is zero or many, and resolveCompanyForReadSession refuses both.
//
// Lives here because scripts/check-office-scope-discipline.js requires every
// office_workforce read to be in this file, and it was right to refuse my first
// version, which put the SQL in context.js.
async function activeCompanyIdsForUser(userId, deps = {}) {
  if (!userId) return [];
  const res = await q(deps)(
    `SELECT DISTINCT w.company_id
       FROM office_workforce w
       JOIN companies c ON c.id = w.company_id
      WHERE w.user_id = $1 AND w.active = TRUE AND c.status = 'active'
      ORDER BY w.company_id`,
    [String(userId)]
  );
  return res.rows.map(r => r.company_id);
}

async function activeWorkforceMember(ctx, userId, deps = {}) {
  assertContext(ctx);
  if (!userId) return null;
  const res = await q(deps)(
    `SELECT user_id, display_name, responsibilities, eligible_categories, timezone, active
       FROM office_workforce
      WHERE company_id = $1 AND user_id = $2`,
    [ctx.companyId, String(userId)]
  );
  const row = res.rows[0] || null;
  if (!row) return null;
  return row.active === true ? row : { ...row, revoked: true };
}

/**
 * Record where an assignment has got to. Owner-constrained in SQL, exactly like acknowledge and
 * complete: a non-admin actor passes their own id and ZERO ROWS UPDATED IS THE REFUSAL. Refused
 * on a completed assignment too — progress on finished work is a contradiction, and allowing it
 * would let a completion be quietly reinterpreted afterwards.
 */
async function recordAssignmentProgress(ctx, { assignmentId, note, by, ownerUserId = null, at = null }, deps = {}) {
  assertContext(ctx);
  if (!assignmentId) throw new Error('recordAssignmentProgress requires an assignmentId');
  if (!by) throw new Error('recordAssignmentProgress requires the actor recording it');
  if (!note || !String(note).trim()) throw new Error('recordAssignmentProgress requires a note: an empty progress update reports nothing');
  const res = await q(deps)(
    `UPDATE office_assignments
        SET progress_note = $3, progress_by = $4, progress_at = COALESCE($5::timestamptz, NOW()),
            acknowledged_at = COALESCE(acknowledged_at, NOW()),
            acknowledged_by = COALESCE(acknowledged_by, $4)
      WHERE company_id = $1 AND id = $2
        AND released_at IS NULL AND completed_at IS NULL
        AND ($6::text IS NULL OR owner_user_id = $6)
      RETURNING id, item_key, category, progress_note, progress_at, progress_by, acknowledged_at`,
    [ctx.companyId, assignmentId, String(note).trim(), String(by), at, ownerUserId]
  );
  return res.rows[0] || null;
}

/** Whether this person holds a LIVE assignment for this item. The precondition for acting on it. */
async function ownsLiveAssignment(ctx, { ownerUserId, itemKey }, deps = {}) {
  assertContext(ctx);
  if (!ownerUserId || !itemKey) return false;
  const res = await q(deps)(
    `SELECT 1 FROM office_assignments
      WHERE company_id = $1 AND owner_user_id = $2 AND item_key = $3 AND released_at IS NULL
      LIMIT 1`,
    [ctx.companyId, String(ownerUserId), String(itemKey)]
  );
  return res.rows.length > 0;
}

/**
 * One person's appointments. Scoped by owner in SQL and not by a filter applied afterwards:
 * listOpenAppointments returns the whole company's book, which is precisely the
 * organization-wide commercial information §2 says an employee must not see.
 */
async function listAppointmentsForOwner(ctx, { ownerUserId, limit = 50 } = {}, deps = {}) {
  assertContext(ctx);
  if (!ownerUserId) throw new Error('listAppointmentsForOwner requires an ownerUserId');
  const n = Math.max(1, Math.min(200, Math.floor(Number(limit)) || 50));
  const res = await q(deps)(
    `SELECT id, subject, scheduled_at, duration_minutes, customer_name, customer_company,
            customer_email, location, owner_user_id, related_item_key, status, outcome, notes,
            created_by, created_at
       FROM office_appointments
      WHERE company_id = $1 AND owner_user_id = $2 AND status <> 'cancelled'
      ORDER BY scheduled_at ASC
      LIMIT ${n}`,
    [ctx.companyId, String(ownerUserId)]
  );
  return res.rows || [];
}

async function listAssignmentsForOwner(ctx, { ownerUserId, includeCompleted = false } = {}, deps = {}) {
  assertContext(ctx);
  if (!ownerUserId) throw new Error('listAssignmentsForOwner requires an ownerUserId');
  const res = await q(deps)(
    // progress_* is selected here deliberately: this is the read an employee's own page is built
    // from, and a progress note that is written but never selected is a note nobody can read —
    // the write reported success and the page rendered nothing, which is how that defect looks.
    `SELECT id, item_key, category, owner_user_id, assigned_by, assigned_at, due_at, note,
            acknowledged_at, acknowledged_by, completed_at, completed_by, completion_note,
            progress_note, progress_at, progress_by
       FROM office_assignments
      WHERE company_id = $1 AND owner_user_id = $2 AND released_at IS NULL
        ${includeCompleted ? '' : 'AND completed_at IS NULL'}
      ORDER BY (due_at IS NULL), due_at ASC, assigned_at ASC`,
    [ctx.companyId, ownerUserId]
  );
  return res.rows || [];
}

/**
 * Assignments that have gone wrong in one of two distinct ways, which are reported separately
 * because they need different actions:
 *   • overdue   — a due date has passed and it is not done
 *   • unacknowledged — nobody has even looked at it after `staleHours`
 * An item can be both; it appears in both lists, and the caller decides which to escalate.
 */
async function listAssignmentAttention(ctx, { staleHours = 24 } = {}, deps = {}) {
  assertContext(ctx);
  const hours = Number.isFinite(staleHours) && staleHours > 0 ? Math.floor(staleHours) : 24;
  const res = await q(deps)(
    `SELECT id, item_key, category, owner_user_id, assigned_at, due_at,
            acknowledged_at, completed_at,
            (due_at IS NOT NULL AND due_at < NOW() AND completed_at IS NULL) AS overdue,
            (acknowledged_at IS NULL
               AND assigned_at < NOW() - (${hours} || ' hours')::interval) AS unacknowledged
       FROM office_assignments
      WHERE company_id = $1 AND released_at IS NULL AND completed_at IS NULL
        AND ((due_at IS NOT NULL AND due_at < NOW())
             OR (acknowledged_at IS NULL
                 AND assigned_at < NOW() - (${hours} || ' hours')::interval))
      ORDER BY due_at ASC NULLS LAST, assigned_at ASC`,
    [ctx.companyId]
  );
  return res.rows || [];
}

/**
 * Per-employee commercial performance, from the assignments themselves.
 *
 * WHAT IT COUNTS AND WHAT IT DOES NOT. These are counts of work handled and how promptly — not
 * revenue, not conversion. Revenue lives in orders and office_outcomes and is not attributed to an
 * assignee anywhere in this schema, so a "revenue per employee" number here would be invented. The
 * median times are computed by Postgres rather than in JS because a percentile over a window is
 * what the database is for.
 */
async function assignmentPerformance(ctx, { sinceDays = 30 } = {}, deps = {}) {
  assertContext(ctx);
  const days = Number.isFinite(sinceDays) && sinceDays > 0 ? Math.floor(sinceDays) : 30;
  const res = await q(deps)(
    `SELECT owner_user_id,
            COUNT(*)::int                                            AS assigned,
            COUNT(*) FILTER (WHERE acknowledged_at IS NOT NULL)::int  AS acknowledged,
            COUNT(*) FILTER (WHERE completed_at IS NOT NULL)::int     AS completed,
            COUNT(*) FILTER (WHERE completed_at IS NULL
                               AND due_at IS NOT NULL AND due_at < NOW())::int AS overdue_now,
            PERCENTILE_CONT(0.5) WITHIN GROUP (
              ORDER BY EXTRACT(EPOCH FROM (acknowledged_at - assigned_at)) / 3600.0
            ) FILTER (WHERE acknowledged_at IS NOT NULL)              AS median_hours_to_acknowledge,
            PERCENTILE_CONT(0.5) WITHIN GROUP (
              ORDER BY EXTRACT(EPOCH FROM (completed_at - assigned_at)) / 3600.0
            ) FILTER (WHERE completed_at IS NOT NULL)                 AS median_hours_to_complete
       FROM office_assignments
      WHERE company_id = $1
        AND assigned_at >= NOW() - (${days} || ' days')::interval
      GROUP BY owner_user_id
      ORDER BY assigned DESC, owner_user_id ASC`,
    [ctx.companyId]
  );
  // node-postgres returns NUMERIC as a STRING, so a median would arrive as '3.5' and any arithmetic
  // on it downstream would concatenate. Coerced here, once, at the boundary.
  return (res.rows || []).map((r) => ({
    ...r,
    median_hours_to_acknowledge: r.median_hours_to_acknowledge === null
      ? null : Number(r.median_hours_to_acknowledge),
    median_hours_to_complete: r.median_hours_to_complete === null
      ? null : Number(r.median_hours_to_complete),
  }));
}

/** Release an item's owner without deleting who held it. */
async function releaseWorklistItem(ctx, { itemKey, releasedBy }, deps = {}) {
  assertContext(ctx);
  if (!itemKey) throw new Error('releaseWorklistItem requires an itemKey');
  const res = await q(deps)(
    `UPDATE office_assignments SET released_at = NOW(), released_by = $3
      WHERE company_id = $1 AND item_key = $2 AND released_at IS NULL
      RETURNING id, item_key, owner_user_id`,
    [ctx.companyId, itemKey, releasedBy || null]
  );
  return res.rows[0] || null;
}

// ── APPOINTMENTS ───────────────────────────────────────────────────────────

/**
 * Appointments that still matter: anything not cancelled, from `since` onward.
 *
 * Past appointments are included when they have not been closed out (`held`, `cancelled`,
 * `no_show`), because a meeting that happened and was never recorded as held is exactly the thing a
 * person needs reminding of — dropping it on time alone would hide it.
 */
async function listOpenAppointments(ctx, { since = null, limit = 50 } = {}, deps = {}) {
  assertContext(ctx);
  const n = Math.max(1, Math.min(200, Math.floor(Number(limit)) || 50));
  const res = await q(deps)(
    `SELECT id, subject, scheduled_at, duration_minutes, customer_name, customer_company,
            customer_email, location, owner_user_id, related_item_key, status, outcome, notes,
            created_by, created_at
       FROM office_appointments
      WHERE company_id = $1
        AND status <> 'cancelled'
        AND (status <> 'held' OR scheduled_at >= COALESCE($2::timestamptz, NOW() - INTERVAL '7 days'))
      ORDER BY scheduled_at ASC
      LIMIT ${n}`,
    [ctx.companyId, since]
  );
  return res.rows;
}

async function scheduleAppointment(ctx, {
  id, subject, scheduledAt, durationMinutes = null, customerName = null, customerCompany = null,
  customerEmail = null, location = null, ownerUserId = null, relatedItemKey = null,
  status = 'proposed', notes = null, createdBy,
}, deps = {}) {
  assertContext(ctx);
  if (!subject) throw new Error('scheduleAppointment requires a subject');
  if (!scheduledAt) throw new Error('scheduleAppointment requires scheduledAt: an appointment with no time is not one');
  if (!createdBy) throw new Error('scheduleAppointment requires createdBy');
  const res = await q(deps)(
    `INSERT INTO office_appointments
       (id, company_id, subject, scheduled_at, duration_minutes, customer_name, customer_company,
        customer_email, location, owner_user_id, related_item_key, status, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     RETURNING id, subject, scheduled_at, status, owner_user_id`,
    [id, ctx.companyId, subject, scheduledAt, durationMinutes, customerName, customerCompany,
      customerEmail, location, ownerUserId, relatedItemKey, status, notes, createdBy]
  );
  return res.rows[0] || null;
}

async function setAppointmentStatus(ctx, { appointmentId, status, outcome = null, updatedBy }, deps = {}) {
  assertContext(ctx);
  if (!appointmentId) throw new Error('setAppointmentStatus requires an appointmentId');
  if (!updatedBy) throw new Error('setAppointmentStatus requires updatedBy');
  const res = await q(deps)(
    `UPDATE office_appointments
        SET status = $3, outcome = COALESCE($4, outcome), updated_at = NOW()
      WHERE company_id = $1 AND id = $2
      RETURNING id, status, outcome`,
    [ctx.companyId, appointmentId, status, outcome]
  );
  return res.rows[0] || null;
}


/**
 * Which prospect-outreach drafts already have an approval in this company.
 *
 * ── WHY THIS IS AN ACCESSOR AND NOT A JOIN ─────────────────────────────────
 *
 * Two callers need to know "has this draft already been prepared": the campaign bridge, so its
 * sweep does not re-read the same drafts for ever while the backlog behind them starves, and the
 * worklist, so a discovered prospect says "approve or reject" rather than "awaiting preparation".
 *
 * Both originally wrote `LEFT JOIN office_approvals` into their own query. office_approvals is a
 * kernel table, so check-office-scope-discipline.js refused it — correctly. Returning the set from
 * here keeps the company predicate in one file while still letting each caller exclude in SQL,
 * which is the half that matters: filtering in JS after a LIMIT is what caused the starvation in
 * the first place.
 *
 * The approval id is deterministic (`ap-outreach-<outreach_id>`), which is what makes preparation
 * idempotent, so the outreach id is derived from it rather than stored twice.
 */
async function listPreparedOutreachKeys(ctx, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `SELECT id, status FROM office_approvals
      WHERE company_id = $1 AND id LIKE 'ap-outreach-%'`,
    [ctx.companyId]
  );
  return (res.rows || []).map((r) => ({
    approval_id: r.id,
    outreach_id: String(r.id).slice('ap-outreach-'.length),
    status: r.status,
  }));
}

// ── RESEARCH PROSPECT OWNERSHIP ─────────────────────────────────────────────
//
// The discovery directory is global on purpose (see src/lib/office/schema.js for why: the Apollo
// keys are UNIQUE on the real-world identity, and re-enriching one purchasing manager per company
// spends a credit to store a fact we already hold). Ownership of the COMMERCIAL RELATIONSHIP lives
// in research_prospects, and these are the only reads of it.
//
// A contact with no live row here is owned by nobody. Every accessor below therefore filters
// `released_at IS NULL` as well as the company: a released prospect is history, not inventory.

/**
 * Claim a discovered contact as this company's prospect. Idempotent on the live row, so a
 * discovery run that re-sees a contact does not need to check first.
 *
 * `ownershipBasis` and `establishedBy` are required and unvalidated-by-default nowhere: the CHECK
 * constraint rejects an invented basis, and the point of recording it is that ownership established
 * by elimination during a backfill stays distinguishable from a real discovery run for ever.
 */
async function claimProspect(ctx, {
  id, contactId, organizationId, studyId = null, ownershipBasis, establishedBy, note = null,
} = {}, deps = {}) {
  assertContext(ctx);
  if (!contactId) throw new Error('claimProspect requires contactId');
  if (!organizationId) throw new Error('claimProspect requires organizationId');
  if (!ownershipBasis) throw new Error('claimProspect requires ownershipBasis');
  // An ownership record whose establishing actor is unknown is not a record. Same reason
  // assignWorklistItem refuses a missing assignedBy.
  if (!establishedBy) throw new Error('claimProspect requires establishedBy');
  // THE ID IS RANDOM, NOT DERIVED, AND THAT IS LOAD-BEARING. A deterministic
  // `rp-<company>-<contact>` collides with the RELEASED row on the primary key the moment a
  // prospect is re-acquired, which defeats the whole reason the unique index is partial — the
  // release-then-reacquire path raised 23505 on research_prospects_pkey until this changed.
  // Idempotence here comes from the partial index, not from the key.
  const res = await q(deps)(
    `INSERT INTO research_prospects
       (id, company_id, contact_id, organization_id, study_id, ownership_basis, established_by, note)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (company_id, contact_id) WHERE released_at IS NULL DO NOTHING
     RETURNING id`,
    [id || require('crypto').randomUUID(), ctx.companyId, contactId, organizationId,
     studyId, ownershipBasis, establishedBy, note]
  );
  return { claimed: (res.rows || []).length > 0, id: (res.rows[0] || {}).id || null };
}

/** Release a prospect. Soft, like assignment release: who worked a contact before is part of how it went. */
async function releaseProspect(ctx, { contactId, releasedBy } = {}, deps = {}) {
  assertContext(ctx);
  if (!contactId) throw new Error('releaseProspect requires contactId');
  if (!releasedBy) throw new Error('releaseProspect requires releasedBy');
  const res = await q(deps)(
    `UPDATE research_prospects SET released_at = NOW(), released_by = $3
      WHERE company_id = $1 AND contact_id = $2 AND released_at IS NULL
      RETURNING id`,
    [ctx.companyId, contactId, releasedBy]
  );
  return { released: (res.rows || []).length > 0 };
}

// ── HOW DEEP THE PIPELINE IS, WHICH IS WHAT DECIDES WHETHER TO REPLENISH ────
//
// Owner directive 2026-12-13: "continuous pipeline replenishment within existing expenditure
// limits." A replenishment trigger needs a number, and the number has to mean something specific.
//
// `live` is every prospect this company currently owns. It is NOT the replenishment measure: a
// prospect that has already been written to is worked, and counting it would keep the pipeline
// looking full while there was nothing left at the top of it.
//
// `undrafted` is the measure — owned, and no draft authored for that contact by this company yet.
// When it falls, there is genuinely nothing to work and discovery should run.
//
// The draft join carries `ro.company_id = rp.company_id` for the same reason listOwnedProspects
// does: without it, one company's draft would mark another company's prospect as worked.
async function pipelineDepth(ctx, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `SELECT COUNT(*)::int AS live,
            COUNT(*) FILTER (WHERE ro.id IS NOT NULL)::int AS drafted,
            COUNT(*) FILTER (WHERE ro.id IS NULL)::int     AS undrafted
       FROM research_prospects rp
       LEFT JOIN LATERAL (
         SELECT ro.id FROM research_outreach ro
          WHERE ro.contact_id = rp.contact_id
            AND ro.company_id = rp.company_id
          LIMIT 1
       ) ro ON TRUE
      WHERE rp.company_id = $1
        AND rp.released_at IS NULL`,
    [ctx.companyId]
  );
  const r = res.rows[0] || { live: 0, drafted: 0, undrafted: 0 };
  return { live: r.live, drafted: r.drafted, undrafted: r.undrafted };
}

/**
 * This company's discovered prospects, joined to the directory and to any draft it authored.
 *
 * THE JOIN IS THE SCOPE. research_prospects decides which contacts are visible, and the draft join
 * carries `ro.company_id = rp.company_id` so one company never reads another's pitch content even
 * for a contact they both happen to work. `limit` is interpolated after an integer coercion because
 * a non-integer there is an injection shape rather than a bad parameter.
 */
async function listOwnedProspects(ctx, { limit = 50 } = {}, deps = {}) {
  assertContext(ctx);
  const n = Number.isInteger(limit) && limit > 0 && limit <= 500 ? limit : 50;
  const res = await q(deps)(
    `SELECT rp.id              AS prospect_id,
            rp.contact_id,
            rp.organization_id,
            rp.study_id,
            rp.ownership_basis,
            rp.created_at      AS owned_since,
            rc.full_name, rc.title, rc.email, rc.email_status, rc.role_category,
            ro_org.display_name AS organization_name,
            ro_org.primary_domain,
            cs.nct_id, cs.brief_title, cs.molecules_mentioned,
            ro.id              AS outreach_id,
            ro.subject         AS outreach_subject,
            ro.generated_at    AS outreach_generated_at,
            ro.copied_at       AS outreach_copied_at
       FROM research_prospects rp
       JOIN research_contacts      rc     ON rc.id = rp.contact_id
       JOIN research_organizations ro_org ON ro_org.id = rp.organization_id
       LEFT JOIN clinical_studies  cs     ON cs.id = rp.study_id
       -- LATERAL, not a plain LEFT JOIN: a contact can hold a draft per study, and a plain join
       -- would emit the prospect once per draft, so a person would see the same prospect three
       -- times and a count of prospects would be a count of drafts. Newest draft, one row.
       LEFT JOIN LATERAL (
         SELECT ro2.id, ro2.subject, ro2.generated_at, ro2.copied_at
           FROM research_outreach ro2
          WHERE ro2.contact_id = rp.contact_id AND ro2.company_id = rp.company_id
          ORDER BY ro2.generated_at DESC
          LIMIT 1
       ) ro ON TRUE
      WHERE rp.company_id = $1 AND rp.released_at IS NULL
      ORDER BY rp.created_at ASC
      LIMIT ${n}`,
    [ctx.companyId]
  );
  return res.rows || [];
}

/** How many drafts this company holds. The replenish decision reads this as work in hand. */
async function countOwnedDrafts(ctx, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `SELECT COUNT(*)::int AS n FROM research_outreach WHERE company_id = $1`,
    [ctx.companyId]
  );
  return (res.rows[0] || {}).n || 0;
}

/**
 * Contacts owned by NOBODY — the quarantine, expressed as the absence of an ownership row rather
 * than as a status column that can drift out of step with it.
 *
 * Deliberately NOT company-scoped in its WHERE, and that is not a scoping hole: by definition
 * these rows belong to no company, so there is no company predicate to apply. It is a founder
 * resolution queue, and its caller is admin-gated.
 */
async function listUnownedContacts({ limit = 200 } = {}, deps = {}) {
  const n = Number.isInteger(limit) && limit > 0 && limit <= 1000 ? limit : 200;
  const res = await q(deps)(
    `SELECT rc.id AS contact_id, rc.full_name, rc.title, rc.email, rc.email_status,
            rc.organization_id, rc.created_at,
            ro_org.display_name AS organization_name, ro_org.primary_domain
       FROM research_contacts rc
       LEFT JOIN research_organizations ro_org ON ro_org.id = rc.organization_id
      WHERE NOT EXISTS (
              SELECT 1 FROM research_prospects rp
               WHERE rp.contact_id = rc.id AND rp.released_at IS NULL)
      ORDER BY rc.created_at ASC
      LIMIT ${n}`
  );
  return res.rows || [];
}

// ── THE WORKFORCE DIRECTORY ─────────────────────────────────────────────────
//
// Who may be given this company's commercial work. Founder-populated: nothing here creates a
// member, and an empty directory is a real state that automatic assignment reports rather than
// works around.

/** Active directory members for this company. */
async function listWorkforce(ctx, { includeInactive = false } = {}, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `SELECT id, user_id, display_name, responsibilities, eligible_categories, timezone,
            work_days, work_start_hour, work_end_hour, max_open_items,
            unavailable_until, unavailable_reason, active, added_by, added_at, updated_at
       FROM office_workforce
      WHERE company_id = $1 ${includeInactive ? '' : 'AND active = TRUE'}
      ORDER BY user_id ASC`,
    [ctx.companyId]
  );
  return res.rows || [];
}

/**
 * One row per live assignment, carrying only who holds it and whether it is done.
 *
 * `report.employee_task_status` counts `completed` against everything else and needs the ROWS, not
 * the aggregate `workloadByUser` or `assignmentPerformance` return. `listActiveAssignments` is the
 * natural candidate and is wrong for it: it selects live rows without `completed_at`, so every task
 * would arrive statusless and the report would state "0 completed" for a company that had completed
 * work — the exact false measurement that handler is written to avoid.
 *
 * Completion lives on the live row (`completeAssignment` sets `completed_at` and does NOT release),
 * so released_at IS NULL is still the right filter and the status is derived here.
 */
async function assignmentStatusRows(ctx, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `SELECT owner_user_id,
            CASE WHEN completed_at IS NOT NULL THEN 'completed' ELSE 'open' END AS status
       FROM office_assignments
      WHERE company_id = $1 AND released_at IS NULL`,
    [ctx.companyId]
  );
  return res.rows || [];
}

/**
 * Live open workload per person, counted from the assignments themselves.
 *
 * Not a stored counter on the directory row: a counter and the assignments it describes drift the
 * first time anything writes one without the other, and the drift is invisible until somebody is
 * quietly overloaded or quietly idle.
 */
async function workloadByUser(ctx, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `SELECT owner_user_id, COUNT(*)::int AS n
       FROM office_assignments
      WHERE company_id = $1 AND released_at IS NULL
      GROUP BY owner_user_id`,
    [ctx.companyId]
  );
  return new Map((res.rows || []).map((r) => [r.owner_user_id, r.n]));
}

/**
 * Create or update one directory entry. `upsertedBy` is required for the same reason assignedBy is:
 * a record of who may be handed a customer, with no record of who said so, is not a record.
 */
async function upsertWorkforceMember(ctx, {
  userId, displayName = null, responsibilities = null, eligibleCategories = null,
  timezone = null, workDays = null, workStartHour = null, workEndHour = null,
  maxOpenItems = null, unavailableUntil = null, unavailableReason = null,
  active = true, upsertedBy,
} = {}, deps = {}) {
  assertContext(ctx);
  if (!userId) throw new Error('upsertWorkforceMember requires userId');
  if (!upsertedBy) throw new Error('upsertWorkforceMember requires upsertedBy');
  const res = await q(deps)(
    `INSERT INTO office_workforce
       (id, company_id, user_id, display_name, responsibilities, eligible_categories, timezone,
        work_days, work_start_hour, work_end_hour, max_open_items, unavailable_until,
        unavailable_reason, active, added_by, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15,NOW())
     ON CONFLICT (company_id, user_id) DO UPDATE SET
       display_name=EXCLUDED.display_name, responsibilities=EXCLUDED.responsibilities,
       eligible_categories=EXCLUDED.eligible_categories, timezone=EXCLUDED.timezone,
       work_days=EXCLUDED.work_days, work_start_hour=EXCLUDED.work_start_hour,
       work_end_hour=EXCLUDED.work_end_hour, max_open_items=EXCLUDED.max_open_items,
       unavailable_until=EXCLUDED.unavailable_until, unavailable_reason=EXCLUDED.unavailable_reason,
       active=EXCLUDED.active, updated_by=EXCLUDED.updated_by, updated_at=NOW()
     RETURNING id`,
    [require('crypto').randomUUID(), ctx.companyId, userId, displayName, responsibilities,
     eligibleCategories, timezone, workDays, workStartHour, workEndHour, maxOpenItems,
     unavailableUntil, unavailableReason, active, upsertedBy]
  );
  return { id: (res.rows[0] || {}).id || null };
}

/**
 * THE BACKFILL ENTRY POINT — company-identified rather than context-scoped, deliberately.
 *
 * Every other write here takes a frozen context resolved from an agent run, which is the K1 ruling
 * working as intended. A one-shot backfill has no run and cannot honestly invent one: an agent_run
 * carries objective_id and company_id under a MATCH FULL composite FK, so manufacturing a run to
 * satisfy a context would mean manufacturing an objective too.
 *
 * So it takes `companyId` directly, like verifyReleasedApprovalForDigest does for its own reason.
 * What it does NOT do is move the table name out of this file: the alternative was raw SQL in
 * scripts/, which is precisely what check-office-scope-discipline.js exists to prevent, and adding
 * a writing script to that check's exemption list is how the predicate migrates back to call sites.
 *
 * `rows` is an explicit list the caller has already decided on — never a predicate evaluated here,
 * because a predicate re-evaluated at write time describes a different set than the one reviewed.
 * Returns the number of rows that did not already have a live owner.
 */
async function backfillProspectOwnership({ companyId, rows = [], establishedBy, note = null }, deps = {}) {
  if (!companyId) throw new Error('backfillProspectOwnership requires companyId');
  if (!establishedBy) throw new Error('backfillProspectOwnership requires establishedBy');
  const crypto = require('crypto');
  let claimed = 0;
  for (const r of rows) {
    if (!r || !r.contactId || !r.organizationId) {
      throw new Error('backfillProspectOwnership requires contactId and organizationId on every row');
    }
    const res = await q(deps)(
      `INSERT INTO research_prospects
         (id, company_id, contact_id, organization_id, ownership_basis, established_by, note)
       VALUES ($1,$2,$3,$4,'backfill_sole_company',$5,$6)
       ON CONFLICT (company_id, contact_id) WHERE released_at IS NULL DO NOTHING
       RETURNING id`,
      [crypto.randomUUID(), companyId, r.contactId, r.organizationId, establishedBy, note]
    );
    if ((res.rows || []).length) claimed++;
  }
  return { claimed };
}

/** Counts the backfill's own work back, for a verification that runs inside its transaction. */
async function countProspectsByBasis({ companyId, basis }, deps = {}) {
  if (!companyId || !basis) throw new Error('countProspectsByBasis requires companyId and basis');
  const mine = await q(deps)(
    `SELECT COUNT(*)::int AS n FROM research_prospects
      WHERE company_id = $1 AND ownership_basis = $2 AND released_at IS NULL`,
    [companyId, basis]
  );
  // Deliberately also counts rows belonging to ANYBODY ELSE. With one company that is trivially
  // zero, which is exactly why the caller asserts it: it stops being trivially zero the day a
  // second company exists, and a backfill would then be wrong in a way nobody would look for.
  const others = await q(deps)(
    `SELECT COUNT(*)::int AS n FROM research_prospects WHERE company_id <> $1`, [companyId]
  );
  return { mine: (mine.rows[0] || {}).n || 0, others: (others.rows[0] || {}).n || 0 };
}

/** Contacts with no live owner, as id + organisation, for the backfill to decide on. */
async function unownedContactIds(deps = {}) {
  const res = await q(deps)(
    `SELECT rc.id AS contact_id, rc.organization_id
       FROM research_contacts rc
      WHERE NOT EXISTS (SELECT 1 FROM research_prospects rp
                         WHERE rp.contact_id = rc.id AND rp.released_at IS NULL)
      ORDER BY rc.created_at ASC`
  );
  return res.rows || [];
}

module.exports = {
  activeCompanyIdsForUser,
  provenance, spendForObjective, unmeasuredForRun, claimApprovalRelease, approvalReleaseState,
  verifyReleasedApprovalForDigest, approvalsForReview, approvalForReview,
  bootstrapObjectiveForContext, bootstrapApprovalForExecution, bootstrapApprovalOwner,
  rfqApprovalsForEligibility,
  createObjective, setObjectiveStatus, ceoSetObjectiveStatus, setObjectiveReleaseMode,
  activeObjectivesForCompany, bootstrapObjectivesForInitiation, activeBudgetException,
  activeObjectivesForApproval,
  listObjectives, getObjective, listOpenExceptions, listPendingApprovals, spendToday, costByModel, listOutcomes,
  recordCost, openException, resolveException, requestApproval, decideApproval, supersedeApproval,
  recordOutcome,
  listActiveAssignments, assignmentStatusRows, assignWorklistItem, releaseWorklistItem,
  activeWorkforceMember, recordAssignmentProgress, ownsLiveAssignment,
  listAppointmentsForOwner,
  listOpenAppointments, scheduleAppointment, setAppointmentStatus,
  listPreparedOutreachKeys,
  claimProspect, releaseProspect, listOwnedProspects, countOwnedDrafts, listUnownedContacts,
  pipelineDepth,
  backfillProspectOwnership, countProspectsByBasis, unownedContactIds,
  listWorkforce, workloadByUser, upsertWorkforceMember,
  acknowledgeAssignment, completeAssignment, listAssignmentsForOwner,
  listAssignmentAttention, assignmentPerformance,
};
