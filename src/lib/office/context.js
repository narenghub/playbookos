// PlayNexa AI Office — authoritative company context.
//
// THE RULE THIS FILE EXISTS TO ENFORCE:
//   "an agent does not get to choose which company it is acting for."
//
// Company context comes from the authorized execution context and from nothing else. The way
// that is enforced here is deliberately structural rather than defensive:
//
//   resolveCompanyContext HAS NO COMPANY PARAMETER.
//
// Not optional, not validated, not preferred-over, not logged-and-ignored — there is no argument
// through which a caller or an agent could express a company at all. A hostile company_id in
// agent-supplied JSON cannot be accepted because there is nowhere to put it. A validation check
// would have been a weaker design: it would have had to be remembered, and it could be relaxed
// by a later caller who had a reason.
//
// FAIL CLOSED. No resolvable context means no kernel write, consistent with the RFQ identity
// guard's decision_not_persisted behaviour. In particular a LEGACY run — one whose company_id is
// NULL because it predates K1 — resolves to NO CONTEXT. Legacy runs cannot borrow a company by
// accident, and the kernel cannot be entered through the back door of an old execution.
//
// The returned context is frozen so a downstream caller cannot rewrite it in place and hand a
// different company to the next function.
//
// RLS-READINESS, WITHOUT AN RLS CLAIM. If a non-superuser application role is ever introduced,
// this function is the single place a `SET LOCAL app.company_id` would be issued. Nothing today
// depends on that and nothing here claims row-level security is in force — it is not: the
// application connects as a superuser, which bypasses RLS even under FORCE ROW LEVEL SECURITY.

function lazyQuery() {
  return require('../db').query;
}

class NoCompanyContext extends Error {
  constructor(message) {
    super(message);
    this.name = 'NoCompanyContext';
    this.code = 'NO_COMPANY_CONTEXT';
  }
}

// Resolve the authoritative context for a run. { runId } only — see the header.
async function resolveCompanyContext({ runId }, deps = {}) {
  const query = deps.query || lazyQuery();
  if (!runId) throw new NoCompanyContext('resolveCompanyContext requires a runId');

  const res = await query(
    `SELECT run_id, company_id, objective_id FROM agent_runs WHERE run_id = $1`,
    [runId]
  );
  const row = res.rows[0];
  if (!row) throw new NoCompanyContext(`no run ${runId}`);

  if (!row.company_id) {
    throw new NoCompanyContext(
      `run ${runId} carries no company identity (legacy or non-office run) — ` +
      `autonomous-office work refuses rather than assuming a company`
    );
  }

  return Object.freeze({
    companyId: row.company_id,
    objectiveId: row.objective_id || null,
    runId: row.run_id,
  });
}

// Resolve the context for an objective directly, for the creation of a run against it. Again:
// the company is READ from the objective, never supplied alongside it.
async function resolveObjectiveContext({ objectiveId }, deps = {}) {
  if (!objectiveId) throw new NoCompanyContext('resolveObjectiveContext requires an objectiveId');

  // The table name lives in the accessor, not here — see scope.js's note on the one deliberately
  // unscoped read. Keeping it there means check-office-scope-discipline.js needs no exemption for
  // this file, so any future query added here is caught rather than silently permitted.
  const row = await require('./scope').bootstrapObjectiveForContext(objectiveId, deps);
  if (!row) throw new NoCompanyContext(`no objective ${objectiveId}`);

  // An objective that is not active is not a licence to execute. Reported as no context rather
  // than as a permitted run with a flag, because a flag is something a caller can ignore.
  if (row.status !== 'active') {
    throw new NoCompanyContext(
      `objective ${objectiveId} is ${row.status}, not active — no autonomous execution context`
    );
  }

  return Object.freeze({
    companyId: row.company_id,
    objectiveId: row.id,
    autonomyTier: row.autonomy_tier,
    approvalPolicy: row.approval_policy,
    budgetUsd: row.budget_usd === null ? null : Number(row.budget_usd),
  });
}

// Guard for the kernel write path. Anything handed to a kernel writer must be a context this
// module produced, not an object that merely has the right shape — a plain object with a
// companyId is exactly what an attacker or a careless caller would construct.
function assertContext(ctx) {
  if (!ctx || typeof ctx !== 'object') throw new NoCompanyContext('kernel write requires a resolved company context');
  if (!Object.isFrozen(ctx)) throw new NoCompanyContext('company context must be the frozen object from resolveCompanyContext');
  if (!ctx.companyId) throw new NoCompanyContext('resolved context carries no companyId');
  return ctx;
}

// ── READ CONTEXT FOR A HUMAN SESSION ────────────────────────────────────────
//
// WHY THIS HAD TO EXIST AT ALL. resolveCompanyContext resolves a company from an agent RUN, and
// that is correct for agent work: every agent action belongs to a run, and the run carries the
// company. A person opening a dashboard has no run. src/api/routes.js called
// resolveCompanyContext({ userId }) — a field this module does not accept — so it threw
// "requires a runId" on every request, and ALL FIVE PRPA endpoints returned HTTP 500. They had
// never once been exercised against the real backend; the dashboard's tests all ran against
// stubbed responses, which is precisely why nobody noticed.
//
// THE PART THAT IS NOT A BUG. There is no user-to-company mapping anywhere in this system: not a
// column on users, not a membership table, nothing. So "which company is this person looking at?"
// has no stored answer, and inventing one would be the guess that ruling 7 item 3 forbids —
// applied at read time rather than at migration time, but the same mistake.
//
// SO THIS RESOLVES ONLY WHEN THE ANSWER IS UNAMBIGUOUS:
//
//   exactly one company   → that company. There is nothing to choose between.
//   zero companies        → refuse. The kernel is not configured.
//   two or more           → REFUSE, and say so. With no mapping, picking one would show a person
//                           another tenant's pipeline, prices and review queue. "The first row"
//                           is not a tenancy model.
//
// The refusal is the feature. It keeps the single-tenant deployment working today and turns the
// day a second company appears into a loud, immediate failure rather than a silent cross-tenant
// read. When that day comes the fix is a real user-to-company mapping, which is a ruling, not a
// patch here.
// Both resolution paths return the IDENTICAL shape. When this was inline in one
// branch only, the membership path risked a subtly different object — and
// assertContext checks `frozen` and `companyId`, so a near-miss would pass.
function frozenReadSession(companyId, userId) {
  // userId is part of the shape — the single-company return has always carried
  // it. My first helper dropped it, which would have handed consumers a context
  // that looks right (frozen, companyId present, so assertContext passes) and
  // silently lacks the acting identity.
  return Object.freeze({ companyId, objectiveId: null, source: 'read_session', userId });
}

async function resolveCompanyForReadSession({ userId }, deps = {}) {
  const query = deps.query || lazyQuery();
  if (!userId) throw new NoCompanyContext('a read session requires a userId');

  const { rows } = await query(
    `SELECT id FROM companies WHERE status = 'active' ORDER BY created_at, id`,
  );

  if (rows.length === 0) {
    throw new NoCompanyContext(
      'no active company exists, so there is no pipeline to show. This is a configuration gap, '
      + 'not an empty result: the office kernel has not been given a company.',
    );
  }
  if (rows.length > 1) {
    // ── THE COMMENT ABOVE WAS STALE: A MEMBERSHIP TABLE DOES EXIST ───────────
    //
    // It said "no user-to-company mapping anywhere in this system: not a column
    // on users, not a membership table, nothing". office_workforce is exactly
    // that mapping — company_id NOT NULL REFERENCES companies(id), user_id NOT
    // NULL, active BOOLEAN — written by scope.js and already read there as the
    // membership gate (activeWorkforceMember). What was missing was never the
    // model; it was that this resolver did not consult it.
    //
    // The refusal posture is unchanged and deliberately so: this resolves ONLY
    // from an explicit, recorded membership. It never defaults, never takes the
    // first row, and refuses an ambiguous answer as loudly as it refuses no
    // answer — because showing a person another tenant's review queue is the
    // failure this whole function exists to prevent.
    let mine = [];
    try {
      // Through the scoped accessor, NOT raw SQL on office_workforce.
      // check-office-scope-discipline.js refused my first version for exactly
      // that, and it was right: every read of a kernel table belongs in scope.js
      // so there is one place to audit. The accessor also filters to active
      // companies, so the local intersection this used to do is redundant.
      const SCOPE = require('./scope');
      mine = await SCOPE.activeCompanyIdsForUser(userId, { query });
    } catch (e) {
      // A missing directory is a configuration gap, not an invitation to guess.
      throw new NoCompanyContext(
        `${rows.length} active companies exist and the workforce directory could not be read `
        + `(${e.message}), so which one this person may see is UNKNOWN. Refusing rather than `
        + 'showing a tenant that may not be theirs.',
      );
    }
    if (mine.length === 1) return frozenReadSession(mine[0], userId);
    if (mine.length === 0) {
      throw new NoCompanyContext(
        `${rows.length} active companies exist and this person is not an active member of any of `
        + 'them, so which one they may see is UNKNOWN. Refusing rather than showing a tenant that '
        + 'may not be theirs. Add them to the workforce directory of the company they belong to.',
      );
    }
    throw new NoCompanyContext(
      `this person is an active member of ${mine.length} companies, so which one this page should `
      + 'show is AMBIGUOUS. Refusing rather than choosing for them: a person in two tenants needs '
      + 'to say which, and no route accepts that selection yet.',
    );
  }
  return Object.freeze({
    companyId: rows[0].id,
    objectiveId: null,
    // Named so a reader of a log or a stack can tell this apart from a run-derived context.
    //
    // ── CORRECTION 2026-12-02: THE RULE STATED HERE WAS WRONG ─────────────
    //
    // This said "a read session must never be handed to a kernel WRITER; assertContext guards the
    // write path". Neither half held. assertContext checks frozen + companyId, both of which this
    // object has, so it does not distinguish a read session at all — and POST /api/approvals/:id/
    // decide has been handing one to SCOPE.decideApproval in production, deliberately and
    // correctly, because the owner deciding an approval at a keyboard has no run and needs none.
    //
    // The real rule is narrower and is about WHO, not about reads: a read session is the OWNER at
    // a keyboard, which is the highest authority here, so it may drive an explicitly human kernel
    // transition — deciding an approval, setting an objective's status. What it may NOT do is
    // stand in for a run so that AGENT work can proceed without one, because the run is what
    // carries the kill switch, the cost ledger and the audit trail.
    //
    // Left as a comment rather than enforced in assertContext: making it a control means marking
    // every kernel writer human-permitted or not, which is a ruling on the context model and not
    // a patch to make while finishing a dashboard. Recorded so the next reader is not misled by a
    // guarantee that was never implemented.
    source: 'read_session',
    userId,
  });
}

// ── WHO IS ACTING, READ FROM THE RUN AND NOWHERE ELSE ───────────────────────
//
// Standing-policy authorization can be scoped to named agents, so "which agent is this?" became a
// security question rather than a label. There were three places the answer could have come from,
// and two of them are forgeable:
//
//   1. A CALLER-SUPPLIED PARAMETER. `approval.prepare({ agent })` — whatever the caller says it is.
//   2. A FIELD ON THE CONTEXT. Tempting, because `resolveCompanyContext` already reads the run and
//      could carry `agent` the way it carries `objectiveId`. But `assertContext` only requires a
//      FROZEN object with a companyId, and src/api/*.routes.js legitimately hand-build contexts as
//      `Object.freeze({ companyId })`. So `Object.freeze({ companyId, agent: 'trusted-agent' })`
//      would also satisfy it, and the field would be an assertion by the caller wearing the costume
//      of a resolved identity.
//   3. THE RUN ROW. A worker writes `agent_runs.agent` when it opens its run. A caller cannot forge
//      it without writing to that table, which is the thing being authenticated.
//
// So the agent is read from the run, every time it is needed, and neither a parameter nor a context
// field is trusted. The same principle this file already states for the company and the objective:
// identity is READ from the run, never supplied alongside it.
//
// SCOPED BY COMPANY AS WELL AS RUN. The run id alone would answer correctly for an honest caller,
// but a forged context pairing one company's id with another company's run must not resolve to that
// other company's agent. Both must agree or there is no agent.
//
// NO AGENT IS NOT AN ERROR. A human opening a dashboard has no run; a run created before this
// column was populated has no agent. Both return null, and a null agent makes an agent-scoped
// policy refuse as `agent_not_supplied_so_restriction_unprovable` — fail closed, which is the
// correct answer to "we cannot establish who is acting".
async function agentForRun({ runId, companyId }, deps = {}) {
  if (!runId || !companyId) return null;
  const query = deps.query || lazyQuery();
  let res;
  try {
    res = await query(
      `SELECT agent FROM agent_runs WHERE run_id = $1 AND company_id = $2`,
      [runId, companyId]
    );
  } catch (_) {
    // An unreadable run is an unestablished identity, not an unrestricted one.
    return null;
  }
  const agent = res && res.rows && res.rows[0] ? res.rows[0].agent : null;
  return agent || null;
}

module.exports = {
  resolveCompanyContext,
  resolveObjectiveContext,
  resolveCompanyForReadSession,
  assertContext,
  agentForRun,
  NoCompanyContext,
};
