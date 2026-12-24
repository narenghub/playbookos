// ── THE FOUNDER'S OPERATING MANDATE ─────────────────────────────────────────
//
//   POST /api/office/mandate/objectives            create a draft objective
//   POST /api/office/mandate/objectives/:id/activate
//   POST /api/office/mandate/campaigns             create a draft campaign
//   POST /api/office/mandate/campaigns/:id/activate
//   GET  /api/office/mandate                       what is actually enacted
//
// Founder directive §2: "Prepare the authenticated founder interface for creating and activating:
// company business objectives… commercial campaign policies, expenditure limits, authorized
// communication identities, campaign duration and volume… The founder should establish an
// operating mandate once, and the workforce should continuously execute within it. Do not
// manufacture founder authority or bypass existing controls."
//
// ── WHY THIS FILE EXISTS: THE FUNCTIONS HAD NO AUTHENTICATED CALLER ─────────
//
// scope.createObjective, campaign.createCampaign and campaign.activateCampaign are complete and
// have NO caller anywhere in the application — grep returns only comments. The campaign table has
// never been written to. That is the whole reason the commercial chain is idle: the demand
// pipeline refuses without an active campaign, correctly, and there was no way to make one short
// of a database insert.
//
// So this adds a surface and NO authority. Every refusal those functions already make is left in
// place; nothing here defaults a value they require, because their errors say exactly why each
// field is mandatory and a default would answer a question the founder is supposed to answer.
//
// ── THE AUTHORITY COMES FROM THE SESSION, NEVER FROM THE BODY ──────────────
//
// createObjective refuses without `createdBy` — "an objective with no author has no authority
// behind it". createCampaign refuses without `createdBy` and `senderUserId`.
// ceoSetObjectiveStatus refuses without an `actor` — "an activation with no author has no
// authority behind it, and this is the row that turns scheduled automation on".
//
// All of those are taken from `req.user`, which authMiddleware populates from the DATABASE on
// every request rather than from JWT claims. A body-supplied author would let a request name
// whoever it liked as the human behind the mandate, which is precisely the manufactured authority
// §2 prohibits. There is no code path here that reads an author from the body.
//
// ── WHAT IS DELIBERATELY NOT OFFERED: release_mode ─────────────────────────
//
// objectives.release_mode defaults to 'explicit', meaning an approved action still needs a
// separate human release. Setting it to 'on_approval' is what allows an autonomous caller to
// release — in other words, it is the act of lifting the external communication HOLD.
//
// execute.js says it in terms: "Promotion to on_approval is a deliberate policy change." §1 of the
// same directive says to maintain the HOLD "until operational acceptance and authenticated founder
// authorization". So these routes cannot set it, in either direction, and a body that tries is
// REFUSED rather than ignored — an ignored field reads, to the next person, as though it worked.
//
// §2's "do not require individual founder approval for every routine email where a valid enacted
// policy explicitly authorizes the action" is satisfied by the ENVELOPE, not by that flag: one
// authored objective and one authored campaign authorize continuous execution within their caps.
// The flag is a separate question about who may pull the trigger, and it belongs in its own
// decision with its own acceptance.
'use strict';

const express = require('express');
const crypto = require('crypto');
const { query } = require('../lib/db');
const { authMiddleware, adminOnly } = require('../lib/core');
const scope = require('../lib/office/scope');
// Read-only here: this surface REPORTS the kill switch and never sets it. Creating or lifting a
// stop is POST /api/autonomy/stops, which is its own authenticated decision.
const autonomy = require('../lib/autonomy');
const campaign = require('../lib/office/campaign');
const CM = require('../lib/office/commercial-manager');
// Campaign creation establishes a PENDING campaign-specific authorization request, which needs a
// run to attach to (office_approvals.run_id is NOT NULL — "an approval must attach to the run that
// will act") and the objective's approval policy to bind. Both are existing infrastructure.
const RUNS = require('../lib/office/run');
const COMPANY_REGISTRY = require('../lib/office/company-registry');
// The dataset allowlist lives with the datasets, not in a copy here: a second list is a list that
// drifts, and the one that drifts is always the one the UI shows.
const FACTS = require('../lib/office/operational-facts');
const CLOUD = require('../lib/worker/cloud-claimer');
const approval = require('../lib/office/approval');

const router = express.Router();

// The closed vocabularies the objectives table enforces. Validated HERE so a bad value is a 400
// naming the permitted set, rather than a 500 carrying a Postgres CHECK-constraint string.
const AUTONOMY_TIERS = Object.freeze(['none', 'supervised', 'bounded']);
const APPROVAL_POLICIES = Object.freeze(['all_consequential', 'budget_threshold', 'none']);

// Keys a caller must not be able to set through this surface. Refused rather than stripped.
const FORBIDDEN_BODY_KEYS = Object.freeze({
  release_mode: 'release_mode governs whether an autonomous caller may release an approved action. '
    + 'Promotion to on_approval is the act of lifting the external communication HOLD and is a '
    + 'separate, deliberate decision — not a field on a creation request.',
  releaseMode: 'see release_mode',
  created_by: 'the author is taken from your authenticated session, never from the request',
  createdBy: 'the author is taken from your authenticated session, never from the request',
  sender_user_id: 'the accountable user is taken from your authenticated session',
  senderUserId: 'the accountable user is taken from your authenticated session',
  company_id: 'the company is resolved from the active company register',
  companyId: 'the company is resolved from the active company register',
  status: 'status is set by the activation route, which records who activated it',
});

function rejectForbidden(req, res) {
  const body = req.body || {};
  const offending = Object.keys(FORBIDDEN_BODY_KEYS).filter((k) =>
    Object.prototype.hasOwnProperty.call(body, k));
  if (!offending.length) return false;
  res.status(400).json({ ok: false, code: 'field_not_settable',
    fields: offending.sort(),
    detail: offending.sort().map((k) => `${k}: ${FORBIDDEN_BODY_KEYS[k]}`) });
  return true;
}

// Which company is this mandate for? The same resolver the autonomous employee uses, with the same
// two refusals: nothing active is a configuration gap, and more than one active company is
// genuinely ambiguous. Neither is a server error, so both are 409.
// ── WHICH COMPANY AN OPERATOR IS ACTING ON ──────────────────────────────────
//
// Workstream A2b. These are ADMIN routes, and that makes them a different question from the agent
// routes in office-operations.routes.js. An employee knowing which board it works is answered by
// `agent_company_assignments` — the employee does not choose. An operator acting on a board DOES
// choose, and the right answer is whichever one they picked. Resolving both with one function is
// how an agent ends up working a company nobody assigned it, so these two deliberately differ.
//
// ── WHY EXPLICIT SELECTION IS OPT-IN AND NOT THE DEFAULT ───────────────────
//
// It was written as the default first, and a test caught it inside a minute:
// *"the import is authorized by the RUN context, never by a company in the body"* went red, because
// `POST /office/commercial/import-first20` derives its company from the run it opens — the test
// passes `companyId: 'co-attacker'` specifically to prove a caller-supplied company is ignored.
// A helper that reads `companyId` for every route silently changed the authorization surface of
// every route whose company is DERIVED rather than chosen, which is the label-evasion hazard
// email-gate.js documents: *"`workflow` is a string the caller picks."*
//
// So `allowExplicit` defaults to false and is turned on per route, only where an operator genuinely
// chooses the board — currently the six read-only GETs. A route that derives its company from a run
// context never sees a caller's, and cannot be made to by adding a parameter.
//
// Precedence once it IS enabled, and each step is doing real work:
//
//   1. an explicit `companyId` (query or body) — validated as a real, ACTIVE company. An id for a
//      suspended or archived company is refused by name rather than acted on, because "the row
//      exists" is not authorization;
//   2. no id and exactly one active company — that one. This is what keeps today's single-company
//      deployment behaving EXACTLY as before: every existing caller omits the parameter;
//   3. no id and several — refused, WITH THE LIST. The previous refusal said only that the choice
//      was ambiguous, which told an operator they had a problem and not how to resolve it. The list
//      is also what the company selector reads, so the surface and the API share one source.
//
// It never picks between companies, which is the property the sole-company rule had and must keep.
// ── WHICH ROUTES MAY NAME A COMPANY, AND WHY THE WRITES NOW MAY ───────────
//
// A2b enabled `allowExplicit` on six read-only GETs. On 2026-12-18 it was extended to three WRITES —
// objective create, objective activate, task enqueue — and that needs its reason recorded, because
// "a caller must not choose the company" is otherwise the right instinct.
//
// On 2026-12-19 it was extended to the REMAINING admin writes — objective release-mode, objective
// status, campaign create, campaign activate, campaign prepare-outreach — for a reason the first
// three did not yet show: the acceptance run proved the half-migrated surface is worse than either
// end of it. With two companies active, those five answered `ambiguous_company` while their own
// refusal text said "remedy: pass companyId (id or slug)" — advice the route could not honour,
// because it called resolveCompany(res) and so never read the parameter it was recommending. An
// operator following the error exactly still failed. Worse, the objective STATUS route is how a
// runaway objective is paused, so the ambiguity that a second company introduces was also removing
// the control for containing it.
//
// The campaign routes are in the set deliberately. They carry the authorized communication identity,
// which is the strongest argument for keeping a caller away from the company — but naming a tenant
// is not authorizing a transmission: the external-communication HOLD is enforced at the sending
// boundary, not by which company a campaign record belongs to. Leaving them out would reproduce this
// exact defect for whoever next activates a second company.
//
// It was forced by commissioning: a restricted worker may execute only a synthetic company's work,
// and `enqueueTask` refuses a company with no objective (`no_objective`). So the synthetic company
// needs an objective, and all three of those routes derived the company with no way to be told one —
// meaning that the moment a second company exists they answer `ambiguous_company` and the fixture
// cannot be built at all. A multi-tenant office in which new work cannot be declared for a named
// tenant is not multi-tenant.
//
// What makes this safe is that the TENANT BOUNDARY DOES NOT REST ON THESE ROUTES:
//
//   · `resolveCompanyContext` takes no company parameter at all — structural, not defensive — so a
//     named company here never becomes an execution context;
//   · `agent_runs` welds (objective_id, company_id) to objectives under MATCH FULL, so an objective
//     cannot be borrowed across companies whatever a caller names (asserted, and mutation-tested, in
//     check-office-isolation-db.js);
//   · `enqueueTask` independently verifies the company exists and is active, and fails closed when
//     that cannot be established;
//   · every one of these routes is `adminOnly` and writes an audit row.
//
// So naming a company chooses WHICH TENANT AN ADMIN IS ACTING FOR. It cannot reach across tenants,
// which is the thing the instinct is protecting. `/office/commercial/import-first20` is deliberately
// NOT in this set and must stay out: it operates on data that already exists under a run context,
// and `office-mandate-routes.test.js` asserts it is authorized by that context and never by a
// company in the body.
async function resolveCompany(res, req = null, { allowExplicit = false } = {}) {
  const asked = allowExplicit && req
    && ((req.query && req.query.companyId) || (req.body && req.body.companyId));

  if (asked) {
    let row;
    try {
      row = await query(
        `SELECT id, status, display_name FROM companies WHERE id = $1 OR slug = $1`, [String(asked)]);
    } catch (e) {
      res.status(409).json({ ok: false, refusal: 'company_lookup_failed', detail: e.message });
      return null;
    }
    if (!row.rows.length) {
      res.status(404).json({ ok: false, refusal: 'unknown_company',
        detail: `no company matches ${JSON.stringify(String(asked))}` });
      return null;
    }
    if (row.rows[0].status !== 'active') {
      res.status(409).json({ ok: false, refusal: 'company_not_active',
        detail: `${row.rows[0].display_name} is ${row.rows[0].status}, so work for it is not `
          + 'authorized' });
      return null;
    }
    return row.rows[0].id;
  }

  const co = await CM.resolveSoleCompanyForAgent({ query });
  if (!co.refusal) return co.companyId;

  // Ambiguity is the one refusal an operator can act on directly, so it carries the choices.
  if (co.refusal === 'ambiguous_company') {
    let list = [];
    try {
      const r = await query(
        `SELECT id, slug, display_name FROM companies WHERE status = 'active'
          ORDER BY created_at, id`);
      list = r.rows;
    } catch (_) { /* the refusal still stands without the list */ }
    res.status(409).json({ ok: false, refusal: co.refusal, detail: co.detail || null,
      companies: list,
      remedy: 'pass companyId (id or slug) to name the company this action applies to' });
    return null;
  }

  res.status(409).json({ ok: false, refusal: co.refusal, detail: co.detail || null });
  return null;
}

// The same resolution, reported rather than enforced. `resolveCompany` writes a 409 and returns
// null, which is right for a route whose whole answer is company-scoped — a write that does not
// know its tenant must not proceed.
//
// It is wrong for a route that is only PARTLY company-scoped. /office/worker/status resolves a
// company to scope two informational count fields, and refused the entire response when it could
// not — hiding the worker list, liveness, the execution stop and the mint control, none of which
// are company-scoped at all (`listWorkers` takes no company). On 2026-12-21 that left the founder
// unable to see or act on his own execution node because a second company was active, which is a
// fixture's side effect standing between him and the machine.
//
// Returns the company when it resolves, and otherwise the refusal as DATA, having sent nothing.
async function resolveCompanyQuietly(req) {
  const asked = (req.query && req.query.companyId) || null;
  if (asked) {
    try {
      const row = await query(
        `SELECT id, status, display_name FROM companies WHERE id = $1 OR slug = $1`, [String(asked)]);
      if (!row.rows.length) {
        return { refusal: 'unknown_company', detail: `no company matches ${JSON.stringify(String(asked))}` };
      }
      if (row.rows[0].status !== 'active') {
        return { refusal: 'company_not_active',
          detail: `${row.rows[0].display_name} is ${row.rows[0].status}` };
      }
      return { companyId: row.rows[0].id };
    } catch (e) {
      return { refusal: 'company_lookup_failed', detail: e.message };
    }
  }

  const co = await CM.resolveSoleCompanyForAgent({ query });
  if (!co.refusal) return { companyId: co.companyId };

  let list = [];
  if (co.refusal === 'ambiguous_company') {
    try {
      const r = await query(
        `SELECT id, slug, display_name FROM companies WHERE status = 'active' ORDER BY created_at, id`);
      list = r.rows;
    } catch (_) { /* the refusal still stands without the list */ }
  }
  return { refusal: co.refusal, detail: co.detail || null, companies: list };
}

const actorOf = (req) => (req.user && (req.user.email || req.user.id)) || null;

// ── OBJECTIVES ──────────────────────────────────────────────────────────────

// ── THE ONE FOUNDER ACTION THAT PERSISTS THE FIRST-20 PROSPECTS ─────────────
//
// Owner directive 2026-12-13: "Provide one simple authenticated founder action to initiate the
// import. Verify persistence and idempotency."
//
//   POST /api/office/commercial/import-first20      (authenticated, admin)
//
// The dataset is committed code, so there is nothing to paste and nothing to get wrong, and what
// gets written is reviewable in git rather than in a payload.
//
// ── WHY THE BODY IS OPTIONAL, HAVING FIRST BEEN MANDATORY ───────────────────
//
// This required { objectiveId } and the comment above it still said "No request body" — written
// before I learned the write path needs a run-derived context, and then left contradicting the
// code. Both were wrong in the same direction. A founder action whose first step is "open another
// endpoint and find a UUID" is not one action, and one action is what was asked for.
//
// The route now resolves the objective itself when the answer is unambiguous, using the accessor
// that already exists for this exact question and already returns at most two rows so that a
// caller cannot silently pick the earliest of several. Zero refuses, two refuses and names them,
// one proceeds. An explicit objectiveId is still accepted and is the way through the ambiguous
// case, so a second objective does not need a second route.
//
// This does NOT let the caller choose a company. The lookup is scoped by
// resolveSoleCompanyForAgent, which takes no company argument, and the context that authorizes
// every WRITE is still the frozen one from beginObjectiveRun, derived from the stored objective.
//
// It answers with per-table created-vs-existing counts rather than a success flag, which is what
// makes idempotency checkable from the response alone: run it twice and the second answer must
// report zero created and the same totals. `sent` is in the response and is always 0 — this path
// holds no transport, and saying so in the response is cheaper than someone wondering.
router.post('/office/commercial/import-first20', authMiddleware, adminOnly, async (req, res) => {
  let objectiveId = (req.body && req.body.objectiveId) || null;
  // Which committed dataset to import. A closed list, defaulting to the original metabolomics set so
  // an existing caller with no body behaves exactly as before.
  const dataset = (req.body && req.body.dataset) || 'metabolomics';
  const { DATASET_NAMES } = require('../lib/research/first20-import');
  if (!DATASET_NAMES.includes(dataset)) {
    return res.status(400).json({ error: 'unknown_dataset', permitted: DATASET_NAMES, got: dataset });
  }

  if (!objectiveId) {
    const companyId = await resolveCompany(res);
    if (!companyId) return; // resolveCompany has already answered 409 with the refusal
    let actives;
    try {
      actives = await scope.activeObjectivesForApproval(Object.freeze({ companyId }), { query });
    } catch (e) {
      return res.status(409).json({ error: 'objectives_unreadable', detail: e.message });
    }
    if (actives.length === 0) {
      return res.status(409).json({
        error: 'no_active_objective',
        detail: 'the import writes under an objective and this company has none active. '
          + 'POST /api/office/mandate/objectives then activate it, or pass an explicit objectiveId.',
      });
    }
    if (actives.length > 1) {
      // Naming them is the point: the founder picks, this route does not.
      return res.status(409).json({
        error: 'ambiguous_objective',
        objectives: actives,
        detail: 'more than one objective is active, so pass objectiveId to say which one the '
          + 'import belongs to.',
      });
    }
    objectiveId = actives[0].id;
  }

  try {
    // The run is how the kernel learns which company it is acting for: beginObjectiveRun derives
    // the company from the STORED objective and nowhere else, and returns the frozen context
    // claimProspect requires. The import cannot and does not choose a company.
    const run = await RUNS.beginObjectiveRun({
      objectiveId,
      trigger: 'founder_action',
      triggerDetail: `first20 prospect import (${dataset})`,
      workflow: 'first20-import',
      agent: 'first20-import',
    });
    // beginObjectiveRun answers { duplicate, runId, rootRunId, context }. The frozen context is
    // under `context`; reading `ctx` here silently yielded undefined until a real run was run.
    const ctx = run && run.context;
    if (!ctx || !ctx.companyId) {
      return res.status(409).json({ error: 'no_company_context', detail: 'the objective resolved to no company context' });
    }
    const counts = await require('../lib/research/first20-import').importFirst20({ ctx, query, dataset });
    res.json({ ok: true, actor: actorOf(req), duplicateRun: !!(run && run.duplicate), ...counts });
  } catch (e) {
    // A missing or unresolvable objective is the caller's to fix, so it is a 409 rather than a 500
    // — a 500 would read as a bug in the import when it is a bad input.
    const refusal = /objective|context/i.test(e.message);
    res.status(refusal ? 409 : 500).json({ error: e.message });
  }
});

// ── WHAT THE WORKER HAS FOUND, AND WHEN IT LAST RAN ─────────────────────────
//
// Owner directive 2026-12-13 item 2 asks the founder surface to show "Discovery history" and
// "Commercial results". Both are reads of tables that already exist: discovery_candidates, and the
// source_sync_runs rows the worker writes for every pass.
//
//   GET /api/office/commercial/discovery/candidates?limit=N     (authenticated, admin)
//
// Company-scoped through resolveSoleCompanyForAgent, which takes no company from the caller. The
// evidence sentence is returned because it is the entire point of the row: a candidate without the
// words that made it one is an assertion, and a reviewer needs to re-check the claim, not trust it.
// ── FOUNDER ATTESTATION + CAMPAIGN APPROVAL PREPARATION (directive 2026-12-14) ──
//
// Staging acceptance found the campaign path unreachable: imported institutional addresses are
// 'unverified' by design, and the only caller of the campaign bridge was a cron gated by
// RESEARCH_INTEL_ENABLED (which stays off). These two founder-triggered routes close that, and add
// no sending: the first records an attestation on the contacts, the second turns held drafts into
// PENDING approvals under an ACTIVE campaign. Each approval is still decided and released one by one.
//
//   POST /api/office/commercial/attest-first20               { dataset, confirm }   (admin)
//   POST /api/office/mandate/campaigns/:id/prepare-outreach  { maxDrafts? }         (admin)
router.post('/office/commercial/attest-first20', authMiddleware, adminOnly, async (req, res) => {
  const actor = actorOf(req);
  if (!actor) return res.status(401).json({ ok: false, code: 'no_authenticated_actor' });
  const body = req.body || {};
  try {
    const r = await require('../lib/research/first20-attest').attestInstitutionPublished({
      query, dataset: body.dataset, attestedBy: actor, confirm: body.confirm });
    if (!r.ok) return res.status(r.refusal === 'attestation_text_required' ? 400 : 409).json(r);
    return res.json(r);
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
});

router.post('/office/mandate/campaigns/:id/prepare-outreach', authMiddleware, adminOnly, async (req, res) => {
  const actor = actorOf(req);
  if (!actor) return res.status(401).json({ ok: false, code: 'no_authenticated_actor' });
  const companyId = await resolveCompany(res, req, { allowExplicit: true });
  if (!companyId) return;
  const rawMax = Number(req.body && req.body.maxDrafts);
  const bridge = require('../lib/agents/demand-pipeline/campaign-bridge');
  const maxDrafts = Number.isInteger(rawMax) && rawMax > 0 && rawMax <= 50 ? rawMax : bridge.DEFAULT_MAX_DRAFTS;

  let camp;
  try {
    camp = await campaign.getCampaign(Object.freeze({ companyId }), req.params.id, { query });
  } catch (e) {
    return res.status(503).json({ ok: false, code: 'campaign_unreadable', error: e.message });
  }
  if (!camp) return res.status(404).json({ ok: false, code: 'no_such_campaign' });
  if (camp.status !== 'active') {
    return res.status(409).json({ ok: false, code: 'campaign_not_active',
      detail: `campaign is '${camp.status}' — only an active campaign authorizes preparation` });
  }
  if (!camp.objective_id) {
    return res.status(409).json({ ok: false, code: 'campaign_has_no_objective' });
  }

  let run;
  try {
    run = await RUNS.beginObjectiveRun({
      objectiveId: camp.objective_id,
      trigger: 'founder_action',
      triggerDetail: `prepare outreach approvals for campaign ${camp.id} (by ${actor})`,
      workflow: bridge.WORKFLOW, agent: bridge.AGENT,
      maxRuntimeMinutes: 10,
      intentKey: `prepare-outreach:${camp.id}:${crypto.randomUUID()}`,
    });
  } catch (e) {
    return res.status(409).json({ ok: false, code: 'run_refused', error: e.message });
  }
  const ctx = run && run.context;
  if (!ctx || !ctx.companyId || ctx.companyId !== companyId) {
    return res.status(409).json({ ok: false, code: 'no_company_context' });
  }
  const L = require('../lib/run-ledger').ledger({ query });
  try {
    const prep = await bridge.prepareOutreachApprovals({
      companyId: ctx.companyId, objectiveId: ctx.objectiveId, runId: ctx.runId,
      campaignId: camp.id, ownerUserId: camp.sender_user_id || null, maxDrafts,
    });
    try { await L.finish(ctx.runId, {}); } catch (_) { /* never fatal */ }
    const code = prep.refusal ? 409 : 200;
    return res.status(code).json({ ok: !prep.refusal, prepared_by: actor, run_id: ctx.runId, ...prep });
  } catch (e) {
    try { await L.finish(ctx.runId, { error: e.message }); } catch (_) { /* never fatal */ }
    return res.status(500).json({ ok: false, error: e.message });
  }
});

router.get('/office/commercial/discovery/candidates', authMiddleware, adminOnly, async (req, res) => {
  const companyId = await resolveCompany(res, req, { allowExplicit: true });
  if (!companyId) return;
  const raw = Number(req.query && req.query.limit);
  const limit = Number.isInteger(raw) && raw > 0 && raw <= 200 ? raw : 50;
  const out = { ok: true, company_id: companyId, candidates: [], runs: [], counts: null };
  try {
    // Interpolated after an integer coercion, the same rule listOwnedProspects states: a
    // non-integer there is an injection shape rather than a bad parameter.
    const c = await query(
      `SELECT url, host, title, basis, evidence, status, times_seen, first_seen_at, last_seen_at,
              reviewed_by, reviewed_at
         FROM discovery_candidates
        WHERE company_id = $1
        ORDER BY last_seen_at DESC
        LIMIT ${limit}`, [companyId]);
    out.candidates = c.rows;
    const n = await query(
      `SELECT basis, status, COUNT(*)::int AS n FROM discovery_candidates
        WHERE company_id = $1 GROUP BY basis, status`, [companyId]);
    out.counts = n.rows;
  } catch (e) {
    // An absent table is a real and reportable state — discovery has never been migrated here —
    // and it is NOT zero candidates. Same distinction the mandate surface draws for campaigns.
    out.candidates = { state: e.code === '42P01' ? 'absent' : 'unreadable', error: e.message };
  }
  try {
    const r = await query(
      `SELECT status, calls_made, call_ceiling, records_seen, records_upserted, started_at, finished_at
         FROM source_sync_runs
        WHERE company_id = $1 AND source_key = $2
        ORDER BY started_at DESC
        LIMIT 10`, [companyId, require('../lib/research/discovery-run').SOURCE_KEY]);
    out.runs = r.rows;
  } catch (e) {
    out.runs = { state: e.code === '42P01' ? 'absent' : 'unreadable', error: e.message };
  }
  res.json(out);
});

// ── RUN NOW ─────────────────────────────────────────────────────────────────
//
// Owner directive 2026-12-13 item 5: "Provide an authenticated Run Now action for the initial
// governed discovery run. Do not require me to wait until the next scheduled firing to determine
// whether the workforce operates. Preserve deduplication, expenditure reservations and persistent
// execution controls."
//
//   POST /api/office/commercial/discovery/run      (authenticated, admin)
//
// ── WHAT THIS DOES NOT BYPASS, WHICH IS THE WHOLE DESIGN ────────────────────
//
// A manual run does NOT pass through withAlerts, so the kill switch the scheduler applies to every
// cron would not have applied here. That is why runDiscovery now checks the switch ITSELF — proven
// by execution in check-discovery-run-db.js, where a stop on the workflow, the agent or a global
// stop each halt this path with zero pages read. The button cannot outrun the brake.
//
// It also does not bypass: the objective requirement (no run, no pass), the activated connector,
// the finite ceiling, the per-request charge, or the day's reservation against source_call_budget.
//
// ── THE ONE CONTROL IT DELIBERATELY RELAXES, AND BY HOW MUCH ────────────────
//
// beginObjectiveRun's derived intent key is a UTC DAY slot, so a manual run after the scheduled one
// would DECLINE as a duplicate — which is precisely the "wait until tomorrow to find out" the
// directive refuses. So a manual run gets its own namespace keyed to the MINUTE.
//
// Deduplication is preserved, not removed: two clicks in the same minute are one intent and the
// second declines. What changes is the granularity, from a day to a minute, and only for the
// manual path. The scheduled path is untouched.
router.post('/office/commercial/discovery/run', authMiddleware, adminOnly, async (req, res) => {
  const actor = actorOf(req);
  if (!actor) return res.status(401).json({ ok: false, code: 'no_authenticated_actor' });
  try {
    const { runDiscovery, OBJECTIVE_ID } = require('../lib/research/discovery-run');
    const d = new Date();
    const two = (n) => String(n).padStart(2, '0');
    const minute = `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())}`
      + `T${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
    const r = await runDiscovery(query, {
      intentKey: `office:commercial-discovery-manual:${OBJECTIVE_ID}:${minute}`,
      log: (s) => console.log(`[RUN-NOW]${s}`),
    });
    // A refusal is a 200 with the reason, not an error: "the pipeline is deep enough" and "today's
    // budget is spent" are correct outcomes, and a founder pressing a button needs to read which.
    return res.json({ ok: r.ok !== false, actor, ...r });
  } catch (e) {
    // The objective being absent or inactive is the founder's to fix, so it is a 409 rather than a
    // 500 — a 500 would read as a broken worker when the worker is correctly refusing.
    const refusal = /objective|context|connector|activated/i.test(e.message);
    return res.status(refusal ? 409 : 500).json({ ok: false, error: e.message });
  }
});

router.post('/office/mandate/objectives', authMiddleware, adminOnly, async (req, res) => {
  if (rejectForbidden(req, res)) return;
  const b = req.body || {};
  const actor = actorOf(req);
  if (!actor) return res.status(401).json({ ok: false, code: 'no_authenticated_actor' });

  if (!b.objective || !String(b.objective).trim()) {
    return res.status(400).json({ ok: false, code: 'objective_required',
      detail: 'the objective is the sentence the workforce executes against; it is not defaulted' });
  }
  if (!AUTONOMY_TIERS.includes(b.autonomyTier)) {
    return res.status(400).json({ ok: false, code: 'bad_autonomy_tier',
      permitted: AUTONOMY_TIERS, got: b.autonomyTier ?? null });
  }
  if (!APPROVAL_POLICIES.includes(b.approvalPolicy)) {
    return res.status(400).json({ ok: false, code: 'bad_approval_policy',
      permitted: APPROVAL_POLICIES, got: b.approvalPolicy ?? null });
  }
  // The expenditure limit. Absent is permitted and means UNBOUNDED at the objective layer — said
  // out loud in the response rather than left for a reader to infer from a null.
  let budgetUsd = null;
  if (b.budgetUsd !== undefined && b.budgetUsd !== null && b.budgetUsd !== '') {
    budgetUsd = Number(b.budgetUsd);
    if (!Number.isFinite(budgetUsd) || budgetUsd < 0) {
      return res.status(400).json({ ok: false, code: 'bad_budget',
        detail: 'budgetUsd must be a non-negative number, or omitted for no objective-level limit' });
    }
  }

  const companyId = await resolveCompany(res, req, { allowExplicit: true });
  if (!companyId) return;

  // The schema's vocabulary, read from the schema rather than restated: P0–P3, defaulting to P1.
  const PRIORITIES = ['P0', 'P1', 'P2', 'P3'];
  const rawPriority = b.priority === undefined || b.priority === null || b.priority === ''
    ? 'P1' : String(b.priority).trim().toUpperCase();
  if (!PRIORITIES.includes(rawPriority)) {
    return res.status(400).json({ ok: false, code: 'bad_priority',
      detail: `priority must be one of ${PRIORITIES.join(', ')}; got ${JSON.stringify(b.priority)}` });
  }
  const priority = rawPriority;

  try {
    const row = await scope.createObjective({
      id: b.id || `ob-${crypto.randomUUID()}`,
      companyId,
      objective: String(b.objective).trim(),
      // ── A NUMBER HERE COULD NEVER BE STORED ────────────────────────────
      //
      // This read `Number.isFinite(Number(b.priority)) ? Number(b.priority) : 1`, so EVERY request
      // produced a number — and objectives carries
      // `CONSTRAINT objectives_priority_check CHECK (priority IN ('P0','P1','P2','P3'))`.
      // So this route could never create an objective: the database refused every attempt and the
      // caller got a 500 saying a check constraint was violated.
      //
      // It survived because scope.createObjective is STUBBED in this file's unit tests, which
      // assert what the route PASSES rather than what the schema ACCEPTS. The acceptance run found
      // it on its first execution against the real migrated database — which is the whole reason
      // "do not report written acceptance tests as executed acceptance tests" is in the directive.
      //
      // An out-of-range value is now a 400 naming the valid set, rather than a 500 from Postgres:
      // a bad request is a statement about the request.
      priority: priority,
      kpiMetric: b.kpiMetric || null,
      kpiTarget: b.kpiTarget ?? null,
      deadline: b.deadline || null,
      budgetUsd,
      autonomyTier: b.autonomyTier,
      approvalPolicy: b.approvalPolicy,
      createdBy: actor,
    }, { query });
    return res.status(201).json({
      ok: true, objective: row, created_by: actor,
      release_mode: 'explicit',
      note: 'Created as a DRAFT. It is not executable until activated, which is a separate '
        + 'request that records who activated it. release_mode is explicit: an approved action '
        + 'still needs a human release.'
        + (budgetUsd === null ? ' No objective-level expenditure limit was set.' : ''),
    });
  } catch (e) {
    // A CHECK violation here means a vocabulary drifted from the lists above, which is a defect in
    // this file rather than in the request.
    if (e && e.code === '23505') {
      return res.status(409).json({ ok: false, code: 'objective_exists', detail: e.message });
    }
    return res.status(500).json({ ok: false, code: 'create_failed', error: e.message });
  }
});

router.post('/office/mandate/objectives/:id/activate', authMiddleware, adminOnly, async (req, res) => {
  const actor = actorOf(req);
  if (!actor) return res.status(401).json({ ok: false, code: 'no_authenticated_actor' });
  const companyId = await resolveCompany(res, req, { allowExplicit: true });
  if (!companyId) return;
  try {
    // ceoSetObjectiveStatus takes a companyId and no context ON PURPOSE: an agent-reachable path
    // holds a context and can never express a company, so an agent cannot promote its own
    // objective. An authenticated route is the intended caller.
    const row = await scope.ceoSetObjectiveStatus({
      companyId, id: req.params.id, status: 'active', actor,
    }, { query });
    if (!row) return res.status(404).json({ ok: false, code: 'no_such_objective', detail: req.params.id });
    return res.json({ ok: true, objective: row, activated_by: actor,
      note: 'This is the row that turns scheduled automation on.' });
  } catch (e) {
    return res.status(500).json({ ok: false, code: 'activate_failed', error: e.message });
  }
});

// ── EVERYTHING THE FOUNDER NEEDS TO SEE BEFORE AUTHORIZING, IN ONE READ ─────
//
// Until now the four activation actions were only reachable by typing JavaScript into a browser
// console. That is not an interface, and asking the person who carries the legal weight of an
// attestation to paste commands is how a wrong thing gets authorized by accident.
//
// Read-only. It writes nothing, authorizes nothing and sends nothing. It answers one question:
// what exactly am I about to attest to, and what stays held afterwards.
//
// THE OWN-DOMAIN VERDICT IS COMPUTED HERE, not trusted from the dataset. The attestation says the
// institution published the address on ITS OWN pages, so the only honest evidence is the source
// URL's host measured against the organisation's declared domain. On 2026-12-15 two addresses
// failed exactly that test (a conference-hosted CV, a journal author-info tab) and were withheld.
router.get('/office/commercial/first20-preview', authMiddleware, adminOnly, async (req, res) => {
  const companyId = await resolveCompany(res, req, { allowExplicit: true });
  if (!companyId) return;
  const dataset = String((req.query && req.query.dataset) || 'medchem');

  try {
    const ATT = require('../lib/research/first20-attest');
    const DS = dataset === 'medchem'
      ? require('../lib/research/first20-medchem-dataset')
      : require('../lib/research/first20-dataset');

    const attestable = ATT.attestableContacts(dataset);
    const byEmail = new Map(attestable.map((c) => [String(c.email).toLowerCase(), c]));

    const registrable = (h) => h.split('.').slice(-2).join('.');
    const recipients = [];
    const withheld = [];
    for (const org of (DS.ORGS || [])) {
      for (const c of (org.contacts || [])) {
        let host = null;
        try { host = new URL(String(org.source)).hostname.toLowerCase(); } catch (e) { host = null; }
        const domain = String(org.domain || '').toLowerCase();
        const ownDomain = !!host && (host === domain || host.endsWith(`.${domain}`)
          || registrable(host) === registrable(domain));
        const row = {
          email: c.email,
          name: c.name || c.full_name || null,
          title: c.title || null,
          organization: org.name,
          domain,
          source: org.source,
          source_host: host,
          published_on_own_domain: ownDomain,
          how: c.how || null,
        };
        if (byEmail.has(String(c.email).toLowerCase())) recipients.push(row);
        else withheld.push({ ...row, withheld_because: ownDomain ? 'not marked sendable' : 'source is a third-party host' });
      }
    }

    const sample = (DS.sendable()[0] || {}).draft || null;

    // What stays held AFTER all four actions. Asked with the same helper the send path uses, so
    // this is the real answer rather than a list of what we believe is configured.
    const AUT = require('../lib/autonomy');
    const holds = {};
    for (const [label, scopes] of Object.entries({
      external_email: { company: 'abiozen', workflow: 'governed-rfq-release', capability: 'email.send' },
      whatsapp: { company: 'abiozen', capability: 'whatsapp.send' },
    })) {
      const r = await AUT.checkStopped(scopes, { consequential: true, deps: { query } }).catch(() => null);
      holds[label] = r && r.unknown
        ? { held: null, by: null, note: 'the kill state could not be determined' }
        : { held: !!r, by: r ? `${r.scope_type}:${r.scope_key}` : null, reason: (r && r.reason) || null };
    }

    return res.json({
      ok: true,
      dataset,
      attestation_sentence: ATT.ATTESTATION,
      recipients,
      recipient_count: recipients.length,
      every_recipient_on_own_domain: recipients.every((r) => r.published_on_own_domain),
      withheld,
      withheld_count: withheld.length,
      campaign_terms: DS.CAMPAIGN || null,
      sample_draft: sample ? { subject: sample.subject, body: sample.body, footer: DS.FOOTER } : null,
      holds,
    });
  } catch (e) {
    return res.status(500).json({ ok: false, code: 'preview_failed', error: e.message });
  }
});

// ── DECISION A: UNATTENDED RELEASE, GRANTED AND REVOKED FROM THE APPLICATION ─
//
// release_mode had READ SITES ONLY. The founder authorized Decision A on 2026-12-11 and there was
// nowhere to record it: objective creation REFUSES a release_mode field on purpose (accepting one
// there would lift the hold through the back door), and the only write in the repository was a
// direct UPDATE inside an acceptance fixture. So this is the surface that was missing, not a new
// authority — the authority was granted and had no door.
//
// IT IS NOT THE KILL SWITCH, and the response says so. capability:email.send decides whether
// anything may send at all, human included; this decides only whether a human must release each
// approved action. Both must permit a send. Promoting here while email.send is stopped changes
// nothing about what leaves the building, which is the point: the founder can grant unattended
// release in advance and still hold all external communication.
//
// Reversible by the same route, because a control that can only be turned on is not a control.
router.post('/office/mandate/objectives/:id/release-mode', authMiddleware, adminOnly, async (req, res) => {
  const actor = actorOf(req);
  if (!actor) return res.status(401).json({ ok: false, code: 'no_authenticated_actor' });
  const companyId = await resolveCompany(res, req, { allowExplicit: true });
  if (!companyId) return;

  const mode = String((req.body && req.body.release_mode) || '').trim();
  if (!['explicit', 'on_approval'].includes(mode)) {
    return res.status(400).json({ ok: false, code: 'bad_release_mode',
      detail: "release_mode must be 'explicit' or 'on_approval'" });
  }
  const reason = String((req.body && req.body.reason) || '').trim();
  if (reason.length < 10) {
    return res.status(400).json({ ok: false, code: 'reason_required',
      detail: 'a reason of at least 10 characters is required: this is an authorization, and the '
        + 'audit row is the only place its author is recorded' });
  }

  const AUT = require('../lib/autonomy');
  try {
    // companyId, never a context: an agent holds a context and could otherwise promote its own
    // objective to unattended release. See the K2 note on setObjectiveReleaseMode.
    const row = await scope.setObjectiveReleaseMode({
      companyId, id: req.params.id, releaseMode: mode, actor,
    }, { query });
    if (!row) {
      return res.status(404).json({ ok: false, code: 'no_active_objective',
        detail: `${req.params.id} is not an ACTIVE objective for this company. A draft or paused `
          + 'objective is not a licence to execute, so it cannot be granted unattended release.' });
    }

    // Awaited, and a failure FAILS THE REQUEST. The stop table gets its audit from a trigger; this
    // column does not, so an unrecorded grant would be an authorization with no author anywhere.
    try {
      await AUT.recordAutonomyDecision({
        action: mode === 'on_approval' ? 'RELEASE_MODE_GRANTED' : 'RELEASE_MODE_REVOKED',
        scopeType: 'objective',
        scopeKey: row.id,
        reason,
        actor,
        detail: { from: row.previous_release_mode || null, to: row.release_mode, company_id: companyId },
        deps: { query },
      });
    } catch (e) {
      return res.status(500).json({ ok: false, code: 'decision_not_recorded',
        detail: `the objective was updated to ${row.release_mode} but the audit row could not be `
          + `written (${e.message}). Reporting failure rather than an unrecorded authorization.` });
    }

    const stop = await AUT.checkStopped(
      { company: 'abiozen', workflow: 'governed-rfq-release', capability: 'email.send' },
      { consequential: true, deps: { query } },
    ).catch(() => null);

    return res.json({
      ok: true,
      objective: row,
      decided_by: actor,
      external_communication_hold: stop
        ? { held: true, by: `${stop.scope_type}:${stop.scope_key}`, reason: stop.reason }
        : { held: false, by: null,
          reason: 'NOTHING IS HOLDING EXTERNAL EMAIL. This route did not change that and cannot.' },
      note: mode === 'on_approval'
        ? 'An enacted standing policy may now release approved actions on this objective with no '
          + 'human. The kill switch is unchanged and still decides whether anything sends at all.'
        : 'Every approved action on this objective again requires an explicit human release.',
    });
  } catch (e) {
    return res.status(500).json({ ok: false, code: 'release_mode_failed', error: e.message });
  }
});

// ── PAUSING AN OBJECTIVE WAS NOT REACHABLE FROM THE APPLICATION ────────────
//
// The route above hardcodes `status: 'active'`. ceoSetObjectiveStatus accepts the whole CEO
// vocabulary — draft, active, paused, met, missed, cancelled — but nothing exposed any of it
// except activation, so the founder could START autonomous work through the application and could
// not STOP it. Pausing existed only as a library call.
//
// That matters more than it sounds. A paused objective is now refused at the execution boundary
// (execute.js, `objective_not_active`), which makes pausing a real control over work already
// approved — and a control nobody can reach is the shape this engagement keeps finding: a guard
// that reads as protection and delivers nothing.
//
// Found while writing the operational acceptance, which needed to demonstrate "objective pause and
// campaign termination" at the real boundary and had no surface to pause through.
//
// Deliberately NOT a second activation door: 'active' is refused here, so turning work ON stays
// the one route that says so in its own name and in its own note.
// ── THE EXECUTION NODE, REACHABLE FROM THE APPLICATION ─────────────────────
//
// Three routes, added 2026-12-16 with the worker port. They exist because two links of the
// acceptance chain — Cloud Office → AI employee → assigned task → iMac worker → outcome — had no
// surface at all, and one of them had no CALLER at all.
//
// 1. `enqueueTask` was called from nowhere in the application. Measured: every caller in the
//    repository was a check script. So the worker would have enrolled, authenticated, polled, and
//    found an empty queue for ever — the chain broken at its first hop, with every individual
//    component passing its own tests. A worker that cannot be given work is not an execution node.
//
// 2. Minting an enrollment token was a library call and a CLI wrapper. The standing instruction is
//    that authenticated founder actions belong in the application's own interface — not DevTools,
//    not SQL, not a console command relayed through a conversation. Enrolling the office iMac is
//    exactly such an action, so it is a button.
//
// WHAT THESE ROUTES DELIBERATELY DO NOT DO
//
// They do not mount the worker API. server.js still names neither `worker.routes` nor
// `createWorkerRouter`, which `scripts/check-worker-api-db.js` asserts by reading the file — the
// API is served by scripts/worker-api-server.js as a separate service. These routes only ENQUEUE
// into the task table and MINT identities; they never hand out work themselves.
//
// They also do not widen what a worker may run. The enqueue allowlist is COMPUTED from
// task-types.js rather than written out here, so a type added there with `readOnly: false` cannot
// arrive in this surface by someone forgetting that this list exists.

const WORKER_IDENTITY = require('../lib/worker/identity');
const WORKER_LEASES = require('../lib/worker/leases');
const SYNTHETIC_ISOLATION = require('../lib/worker/synthetic-isolation');
const WORKER_TYPES = require('../lib/worker/task-types');

// `synthetic.crash_test` is excluded by name and everything else is excluded by PROPERTY. The crash
// test SIGKILLs the worker while it holds a lease — a development instrument for proving lease
// recovery, never a thing to offer on a founder's console. The rest of the exclusion is
// `readOnly === true`, read from the registry, so `proposal.draft_once` (readOnly: false) stays out
// without being mentioned, and so does anything added later that writes.
// `implemented: false` is the third filter, added 2026-12-19. Without it this list offered
// `synthetic.sleep` and `desktop.capture_once` — both read-only, neither with a handler in
// executor.js — so either could be queued through the API today and would end in `no_handler` on
// the first claim. Nobody had hit it because nothing enqueued them, which is exactly how the cycle's
// unreadable payload stayed hidden for weeks: work that cannot execute, waiting for someone to ask
// for it. `desktop.capture_once`'s own summary says "not implemented"; the registry now says so in
// a field the API reads. `task-type-implementation.test.js` ties the flag to the real handler table
// so the two cannot drift apart.
const ENQUEUEABLE = Object.freeze(
  Object.entries(WORKER_TYPES.TASK_TYPES)
    .filter(([name, d]) => d.readOnly === true
      && d.implemented !== false
      && name !== 'synthetic.crash_test')
    .map(([name]) => name)
    .sort(),
);

/**
 * Is worker execution stopped? Returns the stop row, or `{ unknown: true }`.
 *
 * Read as CONSEQUENTIAL, which matters: a capability stop matches read-only paths too, and this is
 * the stricter read with the 1-second TTL. An unreadable stop table is NOT treated as "not
 * stopped" — the caller below refuses on `unknown`, because the whole point of a kill switch is
 * that uncertainty about it resolves towards halting.
 */
async function workerExecutionStop() {
  try {
    const row = await autonomy.checkStopped(
      { capability: 'worker.execute' }, { consequential: true, deps: { query } },
    );
    return row || null;
  } catch (e) {
    return { unknown: true, error: e.message };
  }
}

// ── 1. WHAT THE EXECUTION NODE IS DOING ────────────────────────────────────
//
// Read-only. Enrolled workers, whether each has been seen recently, the task backlog, and whether
// execution is stopped. `last_seen_at` is the heartbeat the worker writes, so silence here is the
// honest signal that the iMac is off, asleep, or not enrolled — reported as silence rather than
// smoothed into "ok".
router.get('/office/worker/status', authMiddleware, adminOnly, async (req, res) => {
  // Reported, not enforced — see resolveCompanyQuietly. The execution node is not a tenant-scoped
  // object, and refusing to describe it because two companies are active is a worse failure than
  // not knowing which company's task counts to show.
  const resolved = await resolveCompanyQuietly(req);
  const companyId = resolved.companyId || null;

  try {
    const [workers, counts, pending, stop] = await Promise.all([
      WORKER_IDENTITY.listWorkers({ includeRevoked: true }, { query }),
      // null, never {}. "0 pending tasks" and "which company's tasks was not decided" are
      // different sentences, and only one of them is a measurement.
      companyId ? WORKER_LEASES.taskStateCounts({ companyId }, { query }).catch(() => null) : null,
      companyId ? WORKER_LEASES.pendingTaskTypes({ companyId }, { query }).catch(() => null) : null,
      workerExecutionStop(),
    ]);

    const now = Date.now();
    const SILENT_AFTER_MS = 10 * 60 * 1000;
    const shaped = workers.map((w) => {
      const seen = w.last_seen_at ? new Date(w.last_seen_at).getTime() : null;
      return {
        id: w.id,
        label: w.label,
        capabilities: w.capabilities,
        enrolled_at: w.enrolled_at,
        last_seen_at: w.last_seen_at,
        revoked_at: w.revoked_at,
        revoked_reason: w.revoked_reason,
        // READ-ONLY. The property that decides whether this machine may claim real company work,
        // and until 2026-12-18 it was visible only by querying the database. `!== false` mirrors
        // leases.js exactly rather than restating the rule: anything but an explicit false is
        // restricted, so an absent or unknown value reads as restricted here too.
        synthetic_only: w.synthetic_only !== false,
        // Three states, not two. "never" is not the same as "silent": one has never connected and
        // the other has stopped, and they call for different actions.
        liveness: w.revoked_at ? 'revoked'
          : seen === null ? 'never_connected'
            : (now - seen) > SILENT_AFTER_MS ? 'silent' : 'current',
      };
    });

    return res.json({
      ok: true,
      company_id: companyId,
      // Present only when the company did not resolve, so the page can say WHY the counts are
      // absent and offer the choice, instead of rendering the whole node as unreadable.
      company_refusal: companyId ? null : {
        refusal: resolved.refusal || null,
        detail: resolved.detail || null,
        companies: resolved.companies || [],
        remedy: 'pass companyId (id or slug) to scope the task counts. The worker list, liveness, '
          + 'execution stop and enrollment are not company-scoped and are reported above regardless.',
      },
      workers: shaped,
      live_workers: shaped.filter((w) => !w.revoked_at).length,
      tasks: counts,
      pending_by_type: pending,
      enqueueable_task_types: ENQUEUEABLE,
      // The dataset allowlist, so the UI's selector is populated from the server rather than from a
      // list someone keeps in sync by hand. retrieve.business_data is the only enqueueable type that
      // needs an input chosen by the REQUESTER: every other handler is a formatter whose payload the
      // server gathers at claim time, so there is nothing for an operator to pick.
      business_datasets: FACTS.BUSINESS_DATASET_KEYS,
      execution_stop: stop && stop.unknown
        ? { stopped: null, detail: `the stop table could not be read (${stop.error})` }
        : stop
          ? { stopped: true, by: `${stop.scope_type}:${stop.scope_key}`, reason: stop.reason }
          : { stopped: false, by: null },
    });
  } catch (e) {
    return res.status(500).json({ ok: false, code: 'worker_status_failed', error: e.message });
  }
});

// ── 1b. WHY WORK FAILED ────────────────────────────────────────────────────
//
// `/office/worker/status` reports counts. During the 2026-12-19 acceptance it reported
// `{completed: 2, failed: 2}` and nothing anywhere said why — diagnosing a deterministic handler
// failure took reading handler source, and the executing machine's own log was unreachable. An
// office whose failures are legible only on the machine that produced them cannot be operated from
// the cloud, which is the premise of the whole thing.
//
// Deliberately a separate door from `status`: status is polled, and attaching a history to a polled
// endpoint makes every poll pay for it. `limit` is capped in the query helper, not here, so the cap
// holds for every caller rather than for the ones that go through this route.
//
// A failure reason comes back in full. A SUCCESS output does not — only its byte size and top-level
// keys. Task outputs carry business records (`retrieve.business_data` returns exactly that), and
// paginating those through an operator console is a different act from saying what happened.
router.get('/office/worker/outcomes', authMiddleware, adminOnly, async (req, res) => {
  const companyId = await resolveCompany(res, req, { allowExplicit: true });
  if (!companyId) return;
  try {
    const rows = await WORKER_LEASES.recentTaskOutcomes(
      { companyId }, { limit: req.query && req.query.limit }, { query });
    const failed = rows.filter((r) => r.result_status === 'FAILED');
    return res.json({
      ok: true,
      company_id: companyId,
      outcomes: rows,
      // Stated rather than left to be counted off the list, because "is anything failing" is the
      // question this endpoint is opened to answer.
      failing_task_types: [...new Set(failed.map((r) => r.task_type))].sort(),
      unreported: rows.filter((r) => r.result_status === null
        && !['PENDING', 'LEASED'].includes(String(r.state))).length,
    });
  } catch (e) {
    return res.status(500).json({ ok: false, code: 'outcomes_failed', error: e.message });
  }
});

// ── 2. ENROL THE OFFICE iMAC ───────────────────────────────────────────────
//
// Mints a single-use enrollment token. The TOKEN IS RETURNED EXACTLY ONCE and is never stored in
// readable form, never logged, and never written to an audit row — `createEnrollmentToken` keeps
// only a hash, and `consumeEnrollmentToken` is arbitrated by Postgres so a second use loses.
//
// `syntheticOnly` defaults to TRUE in the library on purpose: an operator who says nothing about
// isolation gets the restricted answer. Widening to a worker that may touch real company data has
// to be typed, and it is recorded with its reason.
router.post('/office/worker/enrollment-token', authMiddleware, adminOnly, async (req, res) => {
  const actor = actorOf(req);
  if (!actor) return res.status(401).json({ ok: false, code: 'no_authenticated_actor' });

  const label = String((req.body && req.body.label) || '').trim();
  if (!label) {
    return res.status(400).json({ ok: false, code: 'label_required',
      detail: 'an enrollment token needs a label — it is how this machine is identified afterwards' });
  }
  const reason = String((req.body && req.body.reason) || '').trim();
  if (reason.length < 10) {
    return res.status(400).json({ ok: false, code: 'reason_required',
      detail: 'a reason of at least 10 characters is required: enrolling an execution node is an '
        + 'authorization, and the audit row is the only place its author is recorded' });
  }
  // Only the literal boolean widens. A truthy value must not be able to unrestrict a worker.
  const syntheticOnly = req.body && req.body.synthetic_only === false ? false : true;

  try {
    const minted = await WORKER_IDENTITY.createEnrollmentToken({
      label, createdBy: actor, syntheticOnly,
    }, { query });

    // Awaited, and a failure FAILS THE REQUEST — but the identity already exists at this point, so
    // the response says so explicitly rather than implying nothing happened. An enrollment token
    // with no recorded author is the thing this must never produce silently.
    try {
      await autonomy.recordAutonomyDecision({
        action: 'WORKER_ENROLLMENT_TOKEN_MINTED',
        scopeType: 'capability',
        scopeKey: 'worker.execute',
        reason,
        actor,
        detail: { label, synthetic_only: syntheticOnly, expires_at: minted.expiresAt || null },
        deps: { query },
      });
    } catch (e) {
      return res.status(500).json({ ok: false, code: 'decision_not_recorded',
        detail: `an enrollment token was minted for '${label}' but the audit row could not be `
          + `written (${e.message}). Revoke it and mint again rather than enrolling against an `
          + 'unrecorded authorization.' });
    }

    return res.json({
      ok: true,
      // The one and only time this value is returned. It is not re-readable from any route.
      enrollment_token: minted.token,
      label,
      synthetic_only: syntheticOnly,
      expires_at: minted.expiresAt || null,
      next_step: 'Run `workerctl enroll` in the worker account\'s own login session on the iMac. '
        + 'The credential goes into that account\'s login Keychain, which is why it cannot be done '
        + 'remotely from here.',
      note: 'This token is single-use and is shown once. It is not stored in readable form.',
    });
  } catch (e) {
    return res.status(500).json({ ok: false, code: 'enrollment_token_failed', error: e.message });
  }
});

// ── 2b. CREATE A SYNTHETIC COMPANY, SO AN ENROLLED MACHINE HAS SOMETHING TO DO ──
//
// A restricted worker — which is every freshly enrolled machine, since `synthetic_only` defaults to
// true — may claim work only for a company marked synthetic, and a company-less diagnostic is
// excluded by the same predicate (`NULL IN (SELECT …)` is NULL, never true; verified in
// `check-worker-runtime-db.js` §2e). So with no synthetic company in existence, a newly enrolled
// iMac can execute NOTHING — not even `synthetic.echo` — and the controlled acceptance that must
// precede real-company activation cannot be performed at all.
//
// This creates one. It does NOT expose `setCompanySynthetic`, which stays off every route for the
// reason its own comment gives: flipping an EXISTING company reaches all the real work already
// under it. `createSyntheticCompany` is insert-only and refuses to return a company it did not
// create unless that company is already synthetic, so the one thing it cannot do is widen what a
// restricted worker may be handed.
router.post('/office/worker/synthetic-company', authMiddleware, adminOnly, async (req, res) => {
  const actor = actorOf(req);
  if (!actor) return res.status(401).json({ ok: false, code: 'no_authenticated_actor' });

  const slug = String((req.body && req.body.slug) || '').trim().toLowerCase();
  if (!slug) {
    return res.status(400).json({ ok: false, code: 'slug_required',
      detail: `a slug is required and must start with "${SYNTHETIC_ISOLATION.SYNTHETIC_SLUG_PREFIX}"`
        + ' so the fixture is recognisable as one wherever it is listed' });
  }
  const reason = String((req.body && req.body.reason) || '').trim();
  if (reason.length < 10) {
    return res.status(400).json({ ok: false, code: 'reason_required',
      detail: 'a reason of at least 10 characters is required: a synthetic company is the only kind '
        + 'of company a restricted worker may execute against, and the audit row is the only place '
        + 'its author is recorded' });
  }

  try {
    const company = await SYNTHETIC_ISOLATION.createSyntheticCompany(
      { slug, displayName: (req.body && req.body.display_name) || null, actor }, { query });

    try {
      await autonomy.recordAutonomyDecision({
        action: company.created ? 'SYNTHETIC_COMPANY_CREATED' : 'SYNTHETIC_COMPANY_REUSED',
        scopeType: 'company',
        scopeKey: company.id,
        reason,
        actor,
        detail: { slug: company.slug, created: company.created, is_synthetic: company.is_synthetic },
        deps: { query },
      });
    } catch (e) {
      return res.status(500).json({ ok: false, code: 'decision_not_recorded',
        detail: `company ${company.id} ${company.created ? 'was created' : 'already existed'} but `
          + `the audit row could not be written (${e.message}). Do not enqueue work against it until `
          + 'the authorization is recorded.' });
    }

    return res.json({
      ok: true,
      company_id: company.id,
      slug: company.slug,
      display_name: company.display_name,
      is_synthetic: company.is_synthetic,
      created: company.created,
      next_step: company.created
        ? 'Create an objective for it (POST /office/mandate/objectives with this company_id) at the '
          + 'supervised tier with a finite budget_usd, activate it, then enqueue one synthetic.echo.'
        : 'This synthetic company already existed and was reused. Nothing was changed.',
    });
  } catch (e) {
    // The refusals this function raises are caller errors, not server faults: a non-synthetic
    // collision or a slug that does not announce itself as a fixture.
    const caller = /must start with|already exists and is NOT synthetic|lowercase letters/.test(e.message);
    return res.status(caller ? 400 : 500).json({
      ok: false, code: caller ? 'synthetic_company_refused' : 'synthetic_company_failed',
      error: e.message,
    });
  }
});

// Retire a synthetic fixture. The companion to the route above, missing until 2026-12-19: the
// acceptance run could build a fixture and had no authorized way to put it away, so the fixture
// stayed active and a second active company blocked the admin surface. `retireSyntheticCompany`
// carries `AND is_synthetic = true` in its own predicate, so this route cannot archive a real
// tenant however it is called.
router.post('/office/worker/synthetic-company/retire', authMiddleware, adminOnly, async (req, res) => {
  const actor = actorOf(req);
  if (!actor) return res.status(401).json({ ok: false, code: 'no_authenticated_actor' });

  const companyId = String((req.body && req.body.company_id) || '').trim();
  if (!companyId) {
    return res.status(400).json({ ok: false, code: 'company_id_required',
      detail: 'company_id (id or slug) names the fixture to retire. It is taken from the body and '
        + 'not resolved, because retiring the company a caller happens to be scoped to is exactly '
        + 'the mistake this route must not make' });
  }
  const reason = String((req.body && req.body.reason) || '').trim();
  if (reason.length < 10) {
    return res.status(400).json({ ok: false, code: 'reason_required',
      detail: 'a reason of at least 10 characters is required: archiving a company stops work for '
        + 'it, and the audit row is the only place the decision is recorded' });
  }

  try {
    const out = await SYNTHETIC_ISOLATION.retireSyntheticCompany({ companyId, actor }, { query });

    try {
      await autonomy.recordAutonomyDecision({
        action: out.retired ? 'SYNTHETIC_COMPANY_RETIRED' : 'SYNTHETIC_COMPANY_ALREADY_RETIRED',
        scopeType: 'company',
        scopeKey: out.id,
        reason,
        actor,
        detail: { slug: out.slug, status: out.status, retired: out.retired },
        deps: { query },
      });
    } catch (e) {
      return res.status(500).json({ ok: false, code: 'decision_not_recorded',
        detail: `company ${out.id} is ${out.status} but the audit row could not be written `
          + `(${e.message}).` });
    }

    return res.json({
      ok: true,
      company_id: out.id,
      slug: out.slug,
      status: out.status,
      retired: out.retired,
      note: out.retired
        ? 'Archived. Work for it is no longer authorized: resolveCompany refuses a non-active '
          + 'company by name, its objectives stop being eligible for initiation, and enqueueTask '
          + 'fails closed. Objectives under it keep their rows and their history.'
        : 'Already archived. Nothing was changed.',
    });
  } catch (e) {
    const caller = /no company matches|NOT a synthetic fixture/.test(e.message);
    return res.status(caller ? 400 : 500).json({
      ok: false, code: caller ? 'retire_refused' : 'retire_failed', error: e.message,
    });
  }
});

// Register a REAL tenant. Added 2026-12-20, authorized the same day.
//
// Before this the only company-creation door on any route forced a `synthetic-` slug, so admitting
// a real company meant a hand-written INSERT against production — which carries no reason, no actor
// and no audit row. `createRealCompany` is insert-only and refuses to return a synthetic fixture,
// so it cannot point live commercial work at a test tenant, and it cannot edit a company that
// already exists.
router.post('/office/mandate/company', authMiddleware, adminOnly, async (req, res) => {
  const actor = actorOf(req);
  if (!actor) return res.status(401).json({ ok: false, code: 'no_authenticated_actor' });

  const slug = String((req.body && req.body.slug) || '').trim().toLowerCase();
  if (!slug) {
    return res.status(400).json({ ok: false, code: 'slug_required',
      detail: 'a slug is required: it is the tenant\'s name in every scope predicate, and company '
        + 'ids differ between dev and production while slugs do not' });
  }
  const reason = String((req.body && req.body.reason) || '').trim();
  if (reason.length < 10) {
    return res.status(400).json({ ok: false, code: 'reason_required',
      detail: 'a reason of at least 10 characters is required: admitting a tenant is the decision '
        + 'that makes real work possible under it, and the audit row is the only place its author '
        + 'is recorded' });
  }

  try {
    const company = await COMPANY_REGISTRY.createRealCompany(
      { slug, displayName: (req.body && req.body.display_name) || null, actor }, { query });

    try {
      await autonomy.recordAutonomyDecision({
        action: company.created ? 'COMPANY_REGISTERED' : 'COMPANY_REGISTRATION_REUSED',
        scopeType: 'company',
        scopeKey: company.id,
        reason,
        actor,
        detail: {
          slug: company.slug,
          created: company.created,
          is_synthetic: company.is_synthetic,
          display_name: company.display_name,
        },
        deps: { query },
      });
    } catch (e) {
      return res.status(500).json({ ok: false, code: 'decision_not_recorded',
        detail: `company ${company.id} ${company.created ? 'was created' : 'already existed'} but `
          + `the audit row could not be written (${e.message}). Do not create objectives or enqueue `
          + 'work against it until the authorization is recorded.' });
    }

    return res.json({
      ok: true,
      company_id: company.id,
      slug: company.slug,
      display_name: company.display_name,
      is_synthetic: company.is_synthetic,
      status: company.status,
      created: company.created,
      next_step: company.created
        ? 'Assign an agent to it (POST /office/mandate/agent-assignment), create an objective '
          + '(POST /office/mandate/objectives with this company_id) at the supervised tier with a '
          + 'finite budget_usd, then activate it. Note that a SECOND active company makes every '
          + 'route still on the sole-company rule require an explicit ?companyId.'
        : 'This company already existed and was reused. Nothing was changed — this route cannot '
          + 'edit a company, including its display_name.',
    });
  } catch (e) {
    const caller = /must not start with|lowercase letters|is reserved|at most 200|needs a slug|IS synthetic/
      .test(e.message);
    return res.status(caller ? 400 : 500).json({
      ok: false, code: caller ? 'company_refused' : 'company_failed', error: e.message,
    });
  }
});

// Provision the cloud execution identity. Added 2026-12-22, authorized the same day.
//
// Cloud-eligible work — every report.*, analysis.procurement, retrieve.business_data — needs
// nothing from the office iMac: the server gathers the facts and the handler is a pure formatter,
// which is why those runs take 2–6 ms. Until this existed, that work still queued for one machine
// in one office, and waited whenever it was restricted, asleep or mid-redeploy.
//
// The identity is enrolled with NO execution capabilities, so the claim query itself excludes
// `desktop.capture_once` and `synthetic.crash_test`. Railway cannot take hardware work even if
// something queues it; that waits for the iMac, which is the division of labour.
router.post('/office/worker/cloud-claimer/provision', authMiddleware, adminOnly, async (req, res) => {
  const actor = actorOf(req);
  if (!actor) return res.status(401).json({ ok: false, code: 'no_authenticated_actor' });

  const reason = String((req.body && req.body.reason) || '').trim();
  if (reason.length < 10) {
    return res.status(400).json({ ok: false, code: 'reason_required',
      detail: 'a reason of at least 10 characters is required: this creates an identity that may '
        + 'claim real-company work, and the audit row is the only place its author is recorded' });
  }

  try {
    const out = await CLOUD.provisionCloudWorker({ actor }, { query });

    try {
      await autonomy.recordAutonomyDecision({
        action: out.created ? 'CLOUD_CLAIMER_PROVISIONED' : 'CLOUD_CLAIMER_ALREADY_PRESENT',
        scopeType: 'workflow',
        scopeKey: 'cloud-claimer',
        reason,
        actor,
        detail: { worker_id: out.workerId, created: out.created, capabilities: [] },
        deps: { query },
      });
    } catch (e) {
      return res.status(500).json({ ok: false, code: 'decision_not_recorded',
        detail: `the cloud identity ${out.created ? 'was created' : 'already existed'} (${out.workerId}) `
          + `but the audit row could not be written (${e.message}).` });
    }

    return res.json({
      ok: true,
      worker_id: out.workerId,
      created: out.created,
      capabilities: [],
      note: 'Enrolled with no execution capabilities, so it can claim only cloud-eligible work. '
        + 'Hardware and GUI task types remain exclusive to the office iMac. The claim is atomic, so '
        + 'Railway and the iMac cannot execute the same task twice.',
    });
  } catch (e) {
    // The widening guard's refusals are the caller's to fix (a non-admin actor, a deactivated
    // account); everything else is ours.
    const caller = /is not a user|deactivated|admin or super_admin|ambiguous/.test(e.message);
    return res.status(caller ? 400 : 500).json({
      ok: false, code: caller ? 'provision_refused' : 'provision_failed', error: e.message,
    });
  }
});

// ── 2b. WHICH COMPANY AN AGENT WORKS ───────────────────────────────────────
//
// `resolveCompanyForAgent` consults `agent_company_assignments` first and falls back to the
// sole-company rule. With one company the fallback always answered, so the table was never written
// and nothing needed to write it. With two, the fallback refuses — and the refusal names this
// mapping as the remedy while no route existed to create it. That is the gap this closes: the
// instruction an operator was given was not executable.
//
// It is NOT a tenant boundary. The mapping says which company an agent's own scheduled work belongs
// to; it grants no cross-tenant reach, because `resolveCompanyContext` still takes no company
// parameter and `agent_runs` still welds (objective_id, company_id) under MATCH FULL.
router.post('/office/mandate/agent-assignment', authMiddleware, adminOnly, async (req, res) => {
  const actor = actorOf(req);
  if (!actor) return res.status(401).json({ ok: false, code: 'no_authenticated_actor' });

  const agentName = String((req.body && req.body.agent_name) || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{2,63}$/.test(agentName)) {
    return res.status(400).json({ ok: false, code: 'agent_name_required',
      detail: 'agent_name must be lowercase letters, digits and hyphens (3-64 chars), e.g. '
        + `${JSON.stringify(CM.AGENT)} — the name the agent resolves under, not a display label` });
  }
  const reason = String((req.body && req.body.reason) || '').trim();
  if (reason.length < 10) {
    return res.status(400).json({ ok: false, code: 'reason_required',
      detail: 'a reason of at least 10 characters is required: this decides which tenant an '
        + "agent's scheduled work is filed under" });
  }

  const companyId = await resolveCompany(res, req, { allowExplicit: true });
  if (!companyId) return;

  const FO = require('../lib/office/financial-ownership');
  try {
    const row = await FO.assignAgentToCompany(
      Object.freeze({ companyId }),
      { agentName, assignedBy: actor, note: reason },
      { query });

    try {
      await autonomy.recordAutonomyDecision({
        action: 'AGENT_COMPANY_ASSIGNED',
        scopeType: 'company',
        scopeKey: companyId,
        reason,
        actor,
        detail: { agent_name: row.agent_name, company_id: row.company_id, active: row.active },
        deps: { query },
      });
    } catch (e) {
      return res.status(500).json({ ok: false, code: 'decision_not_recorded',
        detail: `${row.agent_name} was mapped to ${row.company_id} but the audit row could not be `
          + `written (${e.message}).` });
    }

    // Read it back THROUGH the resolver the agent actually uses, rather than reporting the row we
    // just wrote. A mapping that is present but not honoured — an inactive company, an unreadable
    // table — is the failure this route exists to fix, so the response states what the agent will
    // now resolve, and says plainly when that is still a refusal.
    const resolved = await FO.resolveCompanyForAgent(row.agent_name, { query });
    return res.json({
      ok: true,
      agent_name: row.agent_name,
      company_id: row.company_id,
      active: row.active,
      assigned_by: actor,
      resolves_to: resolved.refusal
        ? { refusal: resolved.refusal, detail: resolved.detail }
        : { company_id: resolved.companyId, basis: resolved.basis },
      note: resolved.refusal
        ? 'The mapping was written but the agent still does not resolve — see resolves_to.'
        : `${row.agent_name} now resolves by explicit mapping rather than by the sole-company rule.`,
    });
  } catch (e) {
    return res.status(500).json({ ok: false, code: 'assignment_failed', error: e.message });
  }
});

// ── 3. ASSIGN WORK TO THE EXECUTION NODE ───────────────────────────────────
//
// The missing first hop. Enqueues one task for one company; the worker claims it on its next poll.
//
// This route REFUSES while worker execution is stopped, including when the stop table cannot be
// read. The worker API re-checks the stop at claim, at every heartbeat and at result acceptance, so
// a task enqueued now could not execute under a stop anyway — but queueing work during a halt and
// having it run the moment the halt lifts is not what a kill switch should mean, and `unknown` is a
// refusal rather than permission.
router.post('/office/worker/tasks', authMiddleware, adminOnly, async (req, res) => {
  const actor = actorOf(req);
  if (!actor) return res.status(401).json({ ok: false, code: 'no_authenticated_actor' });
  const companyId = await resolveCompany(res, req, { allowExplicit: true });
  if (!companyId) return;

  const taskType = String((req.body && req.body.task_type) || '').trim();
  if (!ENQUEUEABLE.includes(taskType)) {
    return res.status(400).json({ ok: false, code: 'task_type_not_assignable',
      detail: `'${taskType}' is not assignable from this surface`,
      assignable: ENQUEUEABLE });
  }
  // THE DATASET IS VALIDATED HERE, AT ASSIGNMENT, not left to fail on first claim.
  //
  // Before this, the work dropdown offered retrieve.business_data while the assign control sent no
  // payload, so assigning it enqueued a task the handler would refuse — the founder saw a task that
  // simply failed, minutes later, with nothing naming the missing input. Validating at enqueue turns
  // that into an immediate, specific refusal naming the datasets that exist.
  if (taskType === 'retrieve.business_data') {
    const ds = String((req.body && req.body.payload && req.body.payload.dataset) || '').trim();
    if (!ds) {
      return res.status(400).json({ ok: false, code: 'dataset_required',
        detail: 'retrieve.business_data needs a dataset; choose one of: '
          + FACTS.BUSINESS_DATASET_KEYS.join(', ') });
    }
    if (!FACTS.BUSINESS_DATASET_KEYS.includes(ds)) {
      return res.status(400).json({ ok: false, code: 'dataset_not_allowlisted',
        detail: `${ds} is not an allowlisted dataset; choose one of: `
          + FACTS.BUSINESS_DATASET_KEYS.join(', ') });
    }
  }

  const reason = String((req.body && req.body.reason) || '').trim();
  if (reason.length < 10) {
    return res.status(400).json({ ok: false, code: 'reason_required',
      detail: 'a reason of at least 10 characters is required: this assigns executable work' });
  }

  const stop = await workerExecutionStop();
  if (stop && stop.unknown) {
    return res.status(503).json({ ok: false, code: 'stop_state_unknown',
      detail: `whether worker execution is stopped could not be established (${stop.error}). `
        + 'Refusing: uncertainty about a kill switch resolves towards halting, not towards work.' });
  }
  if (stop) {
    return res.status(409).json({ ok: false, code: 'worker_execution_stopped',
      stopped_by: `${stop.scope_type}:${stop.scope_key}`, reason: stop.reason,
      detail: 'worker execution is stopped, so no new work is assigned to the execution node' });
  }

  // ── WHICH OBJECTIVE THIS WORK BELONGS TO ─────────────────────────────────
  //
  // Owner decision 2026-12-16: a business task belongs to an authorized company AND objective, and
  // enqueueTask now refuses a company without one. So the objective is resolved here rather than
  // left to fail downstream with a message about a foreign key.
  //
  // Named explicitly when the caller names it; otherwise the company's single ACTIVE objective. If
  // several are active the caller must choose — guessing which objective a piece of work belongs to
  // is the kind of silent attribution that makes an audit trail worthless.
  let objectiveId = String((req.body && req.body.objective_id) || '').trim() || null;
  if (!objectiveId) {
    let actives;
    try {
      // Through the accessor, never a predicate here. check-office-scope-discipline.js caught the
      // first version of this asking `objectives` directly, and it was right to: company scoping
      // lives in one file so that it cannot be forgotten at one call site out of many.
      actives = await scope.activeObjectivesForCompany({ companyId }, { query });
    } catch (e) {
      return res.status(500).json({ ok: false, code: 'objectives_unreadable', error: e.message });
    }
    if (actives.length === 0) {
      return res.status(409).json({ ok: false, code: 'no_active_objective',
        detail: 'this company has no ACTIVE objective, so there is nothing for a task to belong to. '
          + 'Activate an objective first — a draft or paused objective is not a licence to execute.' });
    }
    if (actives.length > 1) {
      return res.status(409).json({ ok: false, code: 'objective_ambiguous',
        detail: `${actives.length} objectives are active; name one as objective_id so the work is `
          + 'attributed to the objective it actually belongs to',
        objectives: actives.map((o) => ({ id: o.id, objective: o.objective })) });
    }
    objectiveId = actives[0].id;
  }

  try {
    // The intent key is the task's identity for run arbitration, so it carries the actor and a
    // random suffix: two assignments of the same type for the same company are different intents,
    // while a double-submitted form is not silently duplicated into two runs.
    const intentKey = `office-mandate:${taskType}:${companyId}:${crypto.randomBytes(8).toString('hex')}`;
    const out = await WORKER_LEASES.enqueueTask({
      taskType,
      payload: (req.body && req.body.payload && typeof req.body.payload === 'object')
        ? req.body.payload : {},
      intentKey,
      companyId,
      objectiveId,
      workflow: 'office-mandate',
      createdBy: actor,
    }, { query });

    // enqueueTask REFUSES rather than throwing — an unverifiable or inactive company, an unknown
    // type, a duplicate intent. A refusal is a 409, not a 500: nothing broke.
    //
    // The shape is `{ ok: false, code, detail }`, from leases.js's own `refuse()`. An earlier draft
    // of this route tested `out.refused`, a field that function never sets — so every refusal would
    // have been reported to the founder as a successful assignment, with the company check, the
    // active-company guard and the duplicate-intent guard all silently discarded. That is the
    // defect shape this engagement keeps finding, and it was found here by reading the function
    // rather than by trusting the field name.
    if (out && out.ok === false) {
      return res.status(409).json({ ok: false, code: out.code, detail: out.detail || null });
    }

    try {
      await autonomy.recordAutonomyDecision({
        action: 'WORKER_TASK_ASSIGNED',
        scopeType: 'capability',
        scopeKey: 'worker.execute',
        reason,
        actor,
        detail: { task_type: taskType, company_id: companyId, objective_id: objectiveId,
          task_id: (out && out.taskId) || null },
        deps: { query },
      });
    } catch (_) {
      // Deliberately NOT fatal here, and the asymmetry with the mint above is considered. A task is
      // revocable — it can be cancelled, and `worker_tasks` records its own creator and type — so a
      // missing audit row is a gap in the narrative, not an unattributable grant of authority. An
      // enrollment token is not revocable in the same sense: it becomes a credential.
    }

    return res.json({
      ok: true,
      task: out,
      company_id: companyId,
      assigned_by: actor,
      objective_id: objectiveId,
      note: 'Queued. The worker claims it on its next poll; nothing here hands out work. If no '
        + 'worker is current, this task waits rather than failing — check /office/worker/status.',
    });
  } catch (e) {
    return res.status(500).json({ ok: false, code: 'task_assign_failed', error: e.message });
  }
});

const CEO_STATUSES = Object.freeze(['paused', 'draft', 'met', 'missed', 'cancelled']);

router.post('/office/mandate/objectives/:id/status', authMiddleware, adminOnly, async (req, res) => {
  const actor = actorOf(req);
  if (!actor) return res.status(401).json({ ok: false, code: 'no_authenticated_actor' });
  const status = String((req.body && req.body.status) || '').trim().toLowerCase();
  if (status === 'active') {
    return res.status(400).json({ ok: false, code: 'use_the_activate_route',
      detail: 'activation is POST /office/mandate/objectives/:id/activate — one door, which names '
        + 'what it does and records who opened it' });
  }
  if (!CEO_STATUSES.includes(status)) {
    return res.status(400).json({ ok: false, code: 'bad_status',
      detail: `status must be one of ${CEO_STATUSES.join(', ')}; got ${JSON.stringify(req.body && req.body.status)}` });
  }
  const companyId = await resolveCompany(res, req, { allowExplicit: true });
  if (!companyId) return;
  try {
    const row = await scope.ceoSetObjectiveStatus({ companyId, id: req.params.id, status, actor }, { query });
    if (!row) return res.status(404).json({ ok: false, code: 'no_such_objective', detail: req.params.id });
    return res.json({ ok: true, objective: row, changed_by: actor,
      note: status === 'paused'
        ? 'Paused. Work already approved under this objective is refused at the execution boundary '
          + '(objective_not_active), so this stops transmission and not merely scheduling.'
        : `Status is now ${status}.` });
  } catch (e) {
    return res.status(500).json({ ok: false, code: 'status_change_failed', error: e.message });
  }
});

// ── CAMPAIGNS ───────────────────────────────────────────────────────────────
//
// A campaign carries the authorized communication identity, what may be said, how many, how often
// and when it ends — §2's "campaign policies, authorized communication identities, campaign
// duration and volume" in one authored record.

router.post('/office/mandate/campaigns', authMiddleware, adminOnly, async (req, res) => {
  if (rejectForbidden(req, res)) return;
  const b = req.body || {};
  const actor = actorOf(req);
  const actorId = (req.user && req.user.id) || null;
  if (!actor || !actorId) return res.status(401).json({ ok: false, code: 'no_authenticated_actor' });

  // ── THE SENDER MUST BE INSIDE THE AUTHENTICATED USER'S OWN DOMAIN ─────────
  //
  // A campaign's sender_identity becomes the external identity of every email released under it,
  // and the demand pipeline copies it into the frozen payload as both `from` and the accountable
  // signatory. Without this check an admin could authorize sending as another company — and
  // execute.js's sibling guard exists because exactly that nearly happened: a letter signed Abiozen
  // would have left from another company's domain because the sender came from deployment config.
  //
  // A different local part is legitimate (sales@ rather than a personal address); a different
  // domain is not something this surface may authorize.
  const sender = String(b.senderIdentity || '').trim().toLowerCase();
  if (!sender || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(sender)) {
    return res.status(400).json({ ok: false, code: 'bad_sender_identity',
      detail: 'senderIdentity must be a single well-formed address; it becomes the external '
        + 'identity of every email released under this campaign' });
  }
  const actorDomain = String(req.user.email || '').toLowerCase().split('@')[1] || null;
  const senderDomain = sender.split('@')[1];
  if (!actorDomain || senderDomain !== actorDomain) {
    return res.status(400).json({ ok: false, code: 'sender_outside_your_domain',
      detail: `senderIdentity is at ${senderDomain} but your account is at ${actorDomain || '(no domain)'}. `
        + 'A campaign may only send as the domain of the person authorizing it.' });
  }

  // ── AN OBJECTIVE IS NOW REQUIRED, AND WHY ────────────────────────────────
  //
  // objectiveId was optional (`b.objectiveId || null`). §3 requires the campaign's authorization
  // to bind the "Applicable operating policy", and that policy is the OBJECTIVE's approval_policy
  // — a campaign with no objective has no policy to bind and nothing to account its authorization
  // run against (office_approvals.run_id is NOT NULL). So the campaign that cannot be authorized
  // is refused at creation rather than created and found unauthorizable later.
  const objectiveId = String((b.objectiveId || '')).trim();
  if (!objectiveId) {
    return res.status(400).json({ ok: false, code: 'objective_required',
      detail: 'objectiveId is required: the campaign authorization binds the objective\'s '
        + 'operating policy, and a campaign with no objective has no policy to bind' });
  }

  // permitted_content is the founder's statement of what may be said, and its digest is what every
  // send must present. The demand pipeline only prepares drafts when 'prospect_outreach' is
  // permitted, so an omitted value would produce an active campaign that refuses every draft with
  // no indication why. Required explicitly instead.
  const kinds = Array.isArray(b.permittedContentKinds) ? b.permittedContentKinds.filter(Boolean) : null;
  if (!kinds || !kinds.length) {
    return res.status(400).json({ ok: false, code: 'permitted_content_required',
      detail: 'permittedContentKinds must list what may be said under this campaign, e.g. '
        + '["prospect_outreach"]. Its digest is what each send presents and recordSend re-checks.' });
  }

  for (const [field, min] of [['maxTotal', 1], ['maxPerDay', 1], ['maxTouchesPerRecipient', 1]]) {
    const v = Number(b[field]);
    if (!Number.isInteger(v) || v < min) {
      return res.status(400).json({ ok: false, code: 'bad_volume_limit', field,
        detail: `${field} must be an integer of at least ${min}. These are the conservative volume `
          + 'limits the directive asks for and the campaign enforces them inside its own INSERT.' });
    }
  }
  const endsAt = b.endsAt ? new Date(b.endsAt) : null;
  if (!endsAt || Number.isNaN(endsAt.getTime())) {
    return res.status(400).json({ ok: false, code: 'bad_ends_at',
      detail: 'endsAt must be a date; a campaign with no end is a standing authorization to mail' });
  }
  if (endsAt.getTime() <= Date.now()) {
    return res.status(400).json({ ok: false, code: 'ends_at_in_past', detail: endsAt.toISOString() });
  }

  const companyId = await resolveCompany(res, req, { allowExplicit: true });
  if (!companyId) return;
  const ctx = Object.freeze({ companyId });

  try {
    const row = await campaign.createCampaign(ctx, {
      id: b.id || `camp-${crypto.randomUUID()}`,
      objective: String(b.objective || '').trim() || 'prospect outreach',
      objectiveId,
      audienceDefinition: b.audienceDefinition
        || { source: 'research_contacts', email_status: 'verified',
             note: 'verified enriched contacts on resolved research organizations' },
      senderIdentity: sender,
      senderUserId: actorId,
      permittedContent: { kinds },
      followupRules: b.followupRules || {},
      maxTotal: Number(b.maxTotal),
      maxPerDay: Number(b.maxPerDay),
      maxTouchesPerRecipient: Number(b.maxTouchesPerRecipient),
      minHoursBetweenTouches: b.minHoursBetweenTouches,
      bounceRateThreshold: b.bounceRateThreshold,
      complaintRateThreshold: b.complaintRateThreshold,
      minSendsBeforeRateCheck: b.minSendsBeforeRateCheck,
      endsAt: endsAt.toISOString(),
      createdBy: actor,
    }, { query });

    // ── AND THE PENDING AUTHORIZATION REQUEST, IN THE SAME ACT ────────────
    //
    // Founder directive 2026-12-12 §3: "Campaign creation must establish a pending
    // campaign-specific authorization request."
    //
    // Before this, nothing created one. There was no approval OF A CAMPAIGN anywhere in the
    // system, which is precisely why activation had to accept an approval of some other kind —
    // there was nothing else to point it at. Creating the campaign and requesting its
    // authorization are one act here so that a draft cannot exist with nothing to approve.
    //
    // A FAILURE HERE DOES NOT UNDO THE CAMPAIGN, and does not pretend to have succeeded. The
    // draft is harmless — it cannot send, because activation now refuses an unbound approval — so
    // the honest outcome is the campaign plus a named reason the request is missing, rather than a
    // rollback that throws away a founder's input or a 201 that implies an approval is waiting.
    let authorization = null;
    let authorizationRefusal = null;
    try {
      const obj = await scope.getObjective(ctx, objectiveId, { query });
      if (!obj) {
        authorizationRefusal = { code: 'no_such_objective',
          detail: `objective ${objectiveId} is not in this company, so there is no operating `
            + 'policy to bind the authorization to' };
      } else {
        const run = await RUNS.beginObjectiveRun({
          objectiveId,
          trigger: 'founder_campaign_creation',
          triggerDetail: { campaign_id: row.id, created_by: actor },
          workflow: 'campaign-authorization',
          agent: 'mandate-surface',
        }, { query });
        const actx = Object.freeze({ companyId, objectiveId, runId: run.runId });
        const full = await campaign.getCampaign(ctx, row.id, { query });
        const payload = campaign.campaignAuthorizationPayload(full,
          { operatingPolicy: obj.approval_policy || null });
        const prepared = await approval.prepare(actx, {
          actionKind: campaign.CAMPAIGN_AUTHORIZATION_KIND,
          actionPayload: payload,
          reason: `Authorize campaign ${row.id} to send as ${sender}: up to ${payload.max_total} `
            + `total, ${payload.max_per_day}/day, ${payload.max_touches_per_recipient} touch(es) `
            + `per recipient, ending ${payload.expires_at}.`,
          ownerUserId: actorId,
        }, { query });
        authorization = {
          approval_id: prepared && (prepared.id || prepared.approvalId || prepared.approval_id),
          status: 'pending',
          run_id: run.runId,
          bound_to: { campaign_id: payload.campaign_id, terms_digest: payload.terms_digest,
            content_digest: payload.content_digest, operating_policy: payload.operating_policy },
        };
      }
    } catch (e) {
      authorizationRefusal = { code: e && e.code ? e.code : 'authorization_request_failed',
        detail: e && e.message ? e.message : String(e) };
    }

    return res.status(201).json({
      ok: true, campaign: row, created_by: actor, sender_identity: sender,
      authorization, authorization_refusal: authorizationRefusal,
      note: authorization
        ? 'Created as a DRAFT with a PENDING campaign-specific authorization request. Activation '
          + 'requires THAT approval, approved: it is bound to this campaign, this version, this '
          + 'sender, this recipient scope, these limits and this expiry, and an approval of any '
          + 'other kind is refused.'
        : 'Created as a DRAFT, but its authorization request could NOT be created — see '
          + 'authorization_refusal. The draft cannot send: activation refuses any approval not '
          + 'bound to this campaign, so there is currently no way to activate it.',
    });
  } catch (e) {
    if (e && e.code === '23505') {
      return res.status(409).json({ ok: false, code: 'campaign_exists', detail: e.message });
    }
    // createCampaign throws a sentence explaining which field is missing and why. Relayed as a 400
    // because it is a statement about the request, not a server fault.
    return res.status(400).json({ ok: false, code: 'create_refused', error: e.message });
  }
});

router.post('/office/mandate/campaigns/:id/activate', authMiddleware, adminOnly, async (req, res) => {
  const actor = actorOf(req);
  if (!actor) return res.status(401).json({ ok: false, code: 'no_authenticated_actor' });
  const approvalId = (req.body && req.body.approvalId) || null;
  if (!approvalId) {
    return res.status(400).json({ ok: false, code: 'approval_required',
      detail: 'activateCampaign requires the approvalId that authorises it: access to a contact '
        + 'list is not authorization to send' });
  }

  const companyId = await resolveCompany(res, req, { allowExplicit: true });
  if (!companyId) return;
  const ctx = Object.freeze({ companyId });

  // ── THE APPROVAL IS VERIFIED, NOT MERELY STORED ──────────────────────────
  //
  // activateCampaign records approvalId and does not check it. Passing an arbitrary string would
  // make "access to a contact list is not authorization to send" a stored decoration — the exact
  // failure class this codebase keeps finding in its own code. So it is resolved and its status
  // checked here, within this company's scope.
  let approval;
  try {
    approval = await scope.approvalReleaseState(ctx, approvalId, { query });
  } catch (e) {
    return res.status(503).json({ ok: false, code: 'approval_unreadable', error: e.message,
      detail: 'an unverifiable authorization is not an authorization' });
  }
  if (!approval) {
    return res.status(404).json({ ok: false, code: 'no_such_approval',
      detail: `no approval ${approvalId} in this company` });
  }
  if (approval.status !== 'approved') {
    return res.status(409).json({ ok: false, code: 'approval_not_granted',
      detail: `approval ${approvalId} is '${approval.status}'` });
  }

  try {
    const row = await campaign.activateCampaign(ctx, {
      campaignId: req.params.id, activatedBy: actor, approvalId,
    }, { query });
    if (!row) {
      return res.status(409).json({ ok: false, code: 'not_activatable',
        detail: 'no draft campaign with that id in this company — an already-active or terminated '
          + 'campaign is not re-activated' });
    }
    return res.json({ ok: true, campaign: row, activated_by: actor, approval_id: approvalId });
  } catch (e) {
    // ── A BINDING REFUSAL IS A STATEMENT ABOUT THE REQUEST, NOT A FAULT ────
    //
    // activateCampaign now verifies that the approval authorises THIS campaign at THIS version
    // and throws a coded refusal when it does not. Relayed as 409 with the code, because a 500
    // would read as "the server broke" for what is in fact the control working.
    const BINDING = new Set(['no_such_approval', 'approval_not_granted', 'unrelated_approval',
      'authorization_payload_unreadable', 'authorization_for_another_campaign',
      'authorization_for_another_company', 'campaign_changed_since_authorization']);
    if (e && BINDING.has(e.code)) {
      return res.status(409).json({ ok: false, code: e.code, detail: e.message });
    }
    if (e && e.code === 'authorization_unreadable') {
      return res.status(503).json({ ok: false, code: e.code, detail: e.message });
    }
    return res.status(500).json({ ok: false, code: 'activate_failed', error: e.message });
  }
});

// ── WHAT IS ACTUALLY ENACTED ────────────────────────────────────────────────
//
// A mandate the founder cannot read back is a mandate he cannot audit. This reports the enacted
// state from the records themselves rather than echoing what was requested.
// ── A SUPPLIER OR LABORATORY LETTER, PREPARED FOR APPROVAL ───────────────────
//
// Founder directive 2026-12-13 §6: "The minimal supplier-letter interface is approved ... Reuse
// the existing governed supplier_email approval kind and execution safeguards."
//
// Until now a supplier letter reached the Approvals queue only through a one-off script run in
// production (scripts/prepare-spectrum-approval.js). This route is that script's procedure, behind
// the same admin session as the rest of this surface, and nothing more:
//
//   objective (must be ACTIVE)  →  beginObjectiveRun  →  prepareSupplierEmail  →  pending approval
//
// It adds no approval kind, no executor and no transport. prepareSupplierEmail freezes the letter,
// records the signatory, and computes the transport digest; release stays where it was — the
// approvals release route, which refuses under the HOLD and under a workflow stop. The signatory is
// the authenticated admin, never a field in the request, because a letter signed in someone else's
// name is the thing a frozen signatory exists to prevent. The objective is REQUIRED: every external
// letter traces to the commercial objective it serves (directive 2026-12-12 §2).
const SUPPLIER_LETTER_EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[a-z]{2,}$/i;
function letterHtml(text) {
  const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return '<div style="font-family:Helvetica,Arial,sans-serif;font-size:14px;line-height:1.55;color:#111">'
    + String(text).split(/\n{2,}/).map((p) => `<p>${esc(p.trim()).replace(/\n/g, '<br>')}</p>`).join('\n')
    + '</div>';
}
router.post('/office/mandate/supplier-letters', authMiddleware, adminOnly, async (req, res) => {
  try {
    if (rejectForbidden(req, res)) return undefined;
    const b = req.body || {};
    const objectiveId = String(b.objective_id || '').trim();
    const supplierName = String(b.supplier_name || '').trim();
    const supplierCompany = String(b.supplier_company || supplierName).trim();
    const to = String(b.to || '').trim().toLowerCase();
    const subject = String(b.subject || '').trim();
    const body = String(b.body || '').replace(/\r\n/g, '\n').trim();
    const problems = [];
    if (!objectiveId) problems.push('objective_id is required — the letter must serve a stated objective');
    if (!supplierName) problems.push('supplier_name is required');
    if (!SUPPLIER_LETTER_EMAIL.test(to)) problems.push('to must be a single email address');
    if (subject.length < 3 || subject.length > 200) problems.push('subject must be 3-200 characters');
    if (body.length < 80) problems.push('body must be at least 80 characters — the full letter as the recipient reads it');
    if (problems.length) return res.status(400).json({ ok: false, code: 'invalid_letter', detail: problems });
    const user = req.user || {};
    if (!user.id || !user.email) {
      return res.status(403).json({ ok: false, code: 'no_signatory',
        detail: 'the signatory is the authenticated user, and this session has none' });
    }
    const signer = { id: user.id, email: user.email, name: user.name || user.email };
    const intentKey = 'supplier-letter:' + crypto.createHash('sha256')
      .update(`${to}\n${subject}\n${body}`).digest('hex').slice(0, 16);
    let run;
    try {
      run = await RUNS.beginObjectiveRun({
        objectiveId, trigger: 'manual',
        triggerDetail: { surface: 'supplier-letters', prepared_by: actorOf(req), supplier: supplierName },
        workflow: 'supplier-development', agent: 'supplier-letter-surface', product: 'office', intentKey,
      }, { query });
    } catch (e) {
      return res.status(409).json({ ok: false, code: 'objective_not_usable', detail: e.message });
    }
    if (run.duplicate) {
      return res.status(409).json({ ok: false, code: 'already_prepared',
        detail: 'this exact letter already has a run; find its approval on the Approvals page' });
    }
    const SUP = require('../lib/agents/supplier-email-approval');
    const prep = await SUP.prepareSupplierEmail(run.context, {
      supplier: { id: null, name: supplierName, company: supplierCompany },
      to,
      from: `${signer.name} · Abiozen LLC <${signer.email}>`,
      replyTo: signer.email,
      subject, body, html: letterHtml(body),
      displayName: signer.name,
      signatory: signer,
      reason: String(b.reason || '').trim().slice(0, 300)
        || `Supplier letter to ${supplierName}, prepared through the supplier-letter surface`,
      ownerUserId: signer.id,
    });
    if (!prep.prepared) {
      return res.status(422).json({ ok: false, code: prep.reason, detail: prep.detail || null });
    }
    return res.status(202).json({
      ok: true, prepared: true, sent: false,
      approval_id: prep.approvalId, already_pending: !!prep.alreadyPending,
      transport_digest: prep.transportDigest || null,
      objective_id: run.context.objectiveId, run_id: run.runId,
      outcome: 'Prepared and waiting for a decision on the Approvals page. Nothing was sent.',
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
});

router.get('/office/mandate', authMiddleware, adminOnly, async (req, res) => {
  const companyId = await resolveCompany(res, req, { allowExplicit: true });
  if (!companyId) return;
  const out = { ok: true, company_id: companyId, objectives: null, campaigns: null,
    expenditure: null, holds: null };

  // ── READ THROUGH THE ACCESSORS THAT OWN THESE TABLES ─────────────────────
  //
  // The first version of this handler wrote the SELECTs itself. Two gates caught it:
  // campaign.js's own test asserts it is "the SINGLE accessor of its own four tables", and the
  // office scope-discipline checker refuses a product file that names a kernel table. Both were
  // right — a predicate written here is a `company_id` predicate somebody can forget, which is
  // exactly what those accessors exist to make impossible.
  const ctx = Object.freeze({ companyId });
  try {
    out.objectives = await scope.listObjectives(ctx, { query });
  } catch (e) { out.objectives = { state: 'unreadable', error: e.message }; }

  try {
    out.campaigns = await campaign.listCampaigns(ctx, { limit: 50 }, { query });
  } catch (e) {
    // An absent table is a real and reportable state — no mandate surface has ever been used —
    // and it is not zero campaigns.
    const code = e && e.code;
    out.campaigns = { state: code === '42P01' ? 'absent' : 'unreadable', error: e.message };
  }

  // The expenditure limits that actually bind, named with where they live, because a founder
  // reading a mandate should not have to guess which of three things caps spend.
  // ── THE EFFECTIVE CEILING, NOT THE RAW VARIABLE ──────────────────────────
  //
  // This reported `aggregate_daily_usd: process.env.LLM_AGGREGATE_DAILY_CAP_USD || null`, and an
  // unset variable therefore read as `null` — which a founder reads as NO LIMIT. It is the
  // opposite: llm-budget.js's poolCapUsd falls back to the $20 pilot figure, and its own comment
  // says why ("an aggregate that disappears when a variable is missing is the failure this whole
  // file is about"). So the surface was reporting "no ceiling" for the one state in which the
  // ceiling is the founder's own declared figure.
  //
  // It now reports the figure that actually binds and says where it came from. This matters for
  // the $18 production / $2 staging partition specifically: that split exists ONLY if the variable
  // is set in BOTH environments. Unset, each one independently gets the $20 default — $40 of
  // combined daily exposure rather than $20 — and `source` is how that is visible here instead of
  // being inferred from a null.
  // ── AND, SINCE 2026-12-12, A DEPLOYMENT WITH NO FIGURE SPENDS NOTHING ────
  //
  // The note below used to end "...is enforced by this variable being set in each, not by anything
  // in the code: with it unset an environment gets the full pilot figure." That was true, and it is
  // how production came to enforce $20 against an authorized $18 share. pilot-budget.poolCapState
  // now refuses spend in a DEPLOYED environment with no figure, so an unset variable costs
  // availability instead of money, and `configured: false` with `usd: 0` is what that looks like
  // here. Outside a deployment the pilot total still applies, so local work and tests are unchanged.
  let capState = null;
  try { capState = require('../lib/pilot-budget').poolCapState(process.env); } catch (_) { capState = null; }
  out.expenditure = {
    aggregate_daily_usd: capState ? capState.usd : null,
    aggregate_source: capState ? capState.source : 'unreadable',
    ceiling_configured: capState ? capState.configured : null,
    deployed_environment: capState ? capState.deployed : null,
    pilot_total_usd: require('../lib/pilot-budget').PILOT_AGGREGATE_USD,
    ...(capState && capState.detail ? { ceiling_note: capState.detail } : {}),
    budget_mode: process.env.LLM_BUDGET_MODE || null,
    on_error: process.env.LLM_BUDGET_ON_ERROR || null,
    per_agent_caps: process.env.LLM_AGENT_DAILY_CAPS_USD ? 'set' : null,
    apollo_credits: { state: 'unaccounted',
      detail: 'Apollo returns credits_used on every call and nothing persists it, so there is no '
        + 'stored total to report here. A credit is a separate currency from a dollar and the '
        + 'aggregate pool does not cover it.' },
    note: 'The aggregate pool binds across every agent. Per-agent caps are a second, tighter '
      + 'limit. on_error=refuse makes an unreadable ledger refuse the call rather than proceed '
      + 'unmetered. The $18 production / $2 staging split requires the variable to be SET in each: '
      + 'a deployed environment without it now refuses AI spend rather than taking the pilot '
      + 'total, so the split cannot be exceeded by a missing configuration.',
  };

  // ── WHO THE WORK CAN BE GIVEN TO, AND WHETHER IT IS MOVING ───────────────
  //
  // An objective and a campaign say what the office is authorized to do. They do not say whether
  // anybody is there to do it, and a mandate read that omits that reports an enacted policy over
  // an empty roster as though it were operating. The workforce directory and the assignment
  // lifecycle became part of the operating mandate when the employee surface shipped, so they are
  // reported here.
  //
  // Read-only, through the accessors that own the tables. This route gains NO authority: the
  // directory is configured on /api/workforce and nothing here writes.
  try {
    const members = await scope.listWorkforce(ctx, {}, { query });
    const eligible = members.filter((m) => String(m.eligible_categories || '').trim().length > 0);
    out.workforce = {
      state: 'counted',
      active_members: members.length,
      // Named rather than counted silently: a member eligible for nothing is in the directory and
      // can be given nothing, which reads as staffed and is not.
      eligible_for_something: eligible.length,
      eligible_for_nothing: members.length - eligible.length,
      detail: members.length === 0
        ? 'Nobody is in the workforce directory, so automatic assignment has nobody to choose and '
          + 'every item becomes an unassigned-work exception. An enacted objective over an empty '
          + 'roster is authorization without capacity.'
        : 'Configured on /api/workforce. Automatic assignment chooses only among members eligible '
          + 'for the item\'s category and inside their recorded working hours.',
    };
  } catch (e) {
    const code = e && e.code;
    out.workforce = { state: code === '42P01' ? 'absent' : 'unreadable', error: e.message };
  }

  try {
    const att = await scope.listAssignmentAttention(ctx, {}, { query });
    out.assignments = {
      state: 'counted',
      overdue: att.overdue.length,
      unacknowledged: att.unacknowledged.length,
      detail: 'Overdue and unacknowledged are reported separately because they are different '
        + 'problems: nobody has looked at an unacknowledged item, while an overdue one may be in '
        + 'hand and late. Collapsing them makes a silent queue look busy.',
    };
  } catch (e) {
    const code = e && e.code;
    out.assignments = { state: code === '42P01' ? 'absent' : 'unreadable', error: e.message };
  }

  try {
    const exc = await scope.listOpenExceptions(ctx, { query });
    const unassigned = exc.filter((x) => /unassigned/i.test(String(x.id || ''))
      || /no eligible/i.test(String(x.reason || '')));
    out.exceptions = {
      state: 'counted', open: exc.length, unassigned_work: unassigned.length,
      breached: exc.filter((x) => x.sla_breached === true).length,
    };
  } catch (e) {
    const code = e && e.code;
    out.exceptions = { state: code === '42P01' ? 'absent' : 'unreadable', error: e.message };
  }

  // ── THE HOLD, READ FROM WHAT ACTUALLY HOLDS IT ───────────────────────────
  //
  // THIS BLOCK HAS NOW BEEN WRONG TWICE, AND THE SECOND TIME WAS MINE.
  //
  // It first said "no caller releases a prospect-outreach approval... nothing invokes it", which
  // went stale the day the prospect executor was wired. I replaced that with "release_mode is
  // 'explicit', so stored policy holds it" — and then checked what the executor actually does with
  // that flag:
  //
  //     if (row.release_mode === 'explicit' && !requireExplicitRelease) → refuse
  //
  // POST /api/approvals/:id/release passes `requireExplicitRelease: true`. It IS the separate human
  // release that 'explicit' demands, so 'explicit' refuses an AUTONOMOUS caller and the
  // authenticated founder route goes straight through. Reporting that as the external-email hold
  // said "nothing can leave" about a path that sends.
  //
  // So the two facts are now reported as two facts, because they answer different questions:
  //
  //   autonomous_release   release_mode. Whether the office may send without a human in the loop.
  //   external_email       the kill switch. Whether ANYTHING may send, human included.
  //
  // The kill switch is the one that actually stops a send: both executors call
  // autonomy.checkStopped on capability 'email.send' before anything durable is written, the
  // mailer checks it again, and an UNREADABLE stop state refuses rather than proceeds. It is also
  // the only one of the two that a human release cannot talk past.
  const objRows = Array.isArray(out.objectives) ? out.objectives : [];
  const active = objRows.filter((o) => o.status === 'active');
  const promoted = active.filter((o) => o.release_mode === 'on_approval');
  const objectivesReadable = Array.isArray(out.objectives);

  let stops = null;
  try {
    stops = await autonomy.listStops();
  } catch (e) { stops = { error: e.message }; }
  const stopRows = Array.isArray(stops) ? stops : null;
  const emailStopped = stopRows && stopRows.find((st) => st.scope_type === 'global'
    || (st.scope_type === 'capability' && st.scope_key === 'email.send'));

  out.holds = {
    // UNKNOWN, not HELD, when the stops cannot be read. The executors fail closed on an unreadable
    // kill state, so nothing would send — but this surface reports what it can establish, and
    // "I could not read the control" is not "the control is on".
    external_email: !stopRows ? 'UNKNOWN' : (emailStopped ? 'STOPPED' : 'OPEN'),
    external_email_basis: 'autonomy_stops (capability email.send, or global)',
    external_email_stop: emailStopped
      ? { scope_type: emailStopped.scope_type, scope_key: emailStopped.scope_key, reason: emailStopped.reason }
      : null,
    external_email_detail: !stopRows
      ? 'The kill switch could not be read, so whether sending is stopped cannot be established '
        + 'here. The executors refuse on an unreadable kill state, so nothing would send \u2014 but '
        + 'that is their behaviour, not a confirmed safe state reported by this surface.'
      : emailStopped
        ? 'A stop covering email.send is in force. Every executor checks it before anything durable '
          + 'is written and the transport checks it again, so neither an autonomous caller nor an '
          + 'authenticated human release can send.'
        : 'NO STOP COVERS email.send. An approved action released through '
          + 'POST /api/approvals/:id/release by an authenticated admin WOULD reach the provider. '
          + 'What stands between an approval and a send today is the absence of an approved, '
          + 'in-window action and an active campaign \u2014 which is circumstance, not policy. To make '
          + 'it policy: POST /api/autonomy/stops with scope_type "capability" and scope_key '
          + '"email.send".',

    // The autonomous half. This is what release_mode governs, and it is genuinely stored policy.
    autonomous_release: !objectivesReadable ? 'UNKNOWN' : (promoted.length === 0 ? 'HELD' : 'PERMITTED'),
    autonomous_release_basis: 'objectives.release_mode',
    active_objectives: active.length,
    promoted_objectives: promoted.map((o) => ({ id: o.id, objective: o.objective })),
    autonomous_release_detail: !objectivesReadable
      ? 'The objectives could not be read, so whether autonomous release is permitted cannot be '
        + 'established here. Unknown is not held.'
      : promoted.length === 0
        ? 'Every active objective has release_mode=\'explicit\', so a caller with no human in the '
          + 'loop is refused by stored policy. This does NOT hold the authenticated release route, '
          + 'which is the human step that \'explicit\' requires \u2014 see external_email above.'
        : 'One or more active objectives are promoted to release_mode=\'on_approval\', so an '
          + 'approved action under them can be released with no second human step.',

    // An approval under a non-active objective is refused by both executors. Reported because a
    // paused objective is the control a founder reaches for first, and until 2026-12-12 it stopped
    // nothing: objective_status was selected by the accessor and read by no code path.
    non_active_objective: 'refused at execution (objective_not_active)',
  };

  return res.json(out);
});

// ── THE MONEY, READ-ONLY ────────────────────────────────────────────────────
//
// Founder master directive 2026-12-13 item 6: "I should not need Claude Code, DevTools, SQL or SSH
// to operate my company." Invoices, payments and fulfillments became real records today; without a
// read route they were reachable only by SQL, which is the thing that sentence rules out.
//
//   GET /api/office/commercial/finance     (authenticated, admin)
//
// READ ONLY, deliberately. Issuing an invoice and recording a payment are financial acts, and the
// founder's standing instruction is that "financial commitments, purchases and contracts must
// operate within explicitly approved authority". A GET cannot commit anything, so this surface can
// ship now and the write path can be authorized separately rather than bundled into this one.
//
// Amounts are returned in CENTS, as stored, and the page formats them. Dividing by 100 in the API
// would be the first place a float enters a money path, and once it is in, every downstream reader
// inherits it.
router.get('/office/commercial/finance', authMiddleware, adminOnly, async (req, res) => {
  const companyId = await resolveCompany(res, req, { allowExplicit: true });
  if (!companyId) return;
  const ctx = Object.freeze({ companyId });
  const REC = require('../lib/office/commercial-records');
  const out = { ok: true, company_id: companyId };

  // Each read is caught on its own. An absent table means the migration has not reached this
  // environment, which is a different fact from "no invoices", and collapsing them would report an
  // un-migrated database as a company with no revenue.
  const read = async (key, fn) => {
    try { out[key] = await fn(); } catch (e) {
      out[key] = { state: e.code === '42P01' ? 'absent' : 'unreadable', error: e.message };
    }
  };

  // CASH COLLECTED and RECOGNISED REVENUE are reported as the two different things they are.
  // This key was `revenue` and called `revenueRecognised`, which sums payments — so the route
  // presented cash receipts under the name of an accounting concept nobody had defined. The figure
  // was right; the label was not. `recognised_revenue` now reports itself as unavailable, with what
  // establishing it would take, rather than resolving to a number that looks recognised and isn't.
  await read('cash_collected', () => REC.cashCollected(ctx, {}, { query }));
  await read('cash_collected_by_currency', () => REC.collectedByCurrency(ctx, {}, { query }));
  await read('recognised_revenue', () => REC.revenueRecognised(ctx, {}, { query }));
  await read('outstanding', () => REC.outstandingInvoices(ctx, { limit: 100 }, { query }));
  // Through the accessors, not inline SQL. A query written here and re-copied into a checker is two
  // copies, and the checker then proves nothing about the one that serves this route.
  await read('invoices', () => REC.listInvoices(ctx, {}, { query }));
  await read('payments', () => REC.listPayments(ctx, {}, { query }));
  await read('fulfillments', () => REC.listFulfillments(ctx, {}, { query }));

  // Stated rather than implied: a founder reading a revenue figure should be told what it counts.
  out.basis = {
    cash_collected: 'Money COLLECTED — the sum of recorded payments against paid invoices. It is '
      + 'NOT recognised revenue, not the sum of orders entered, and not orders.payment_confirmed, '
      + 'which is a boolean with no amount, date, method or reference behind it.',
    recognised_revenue: 'Reported as UNAVAILABLE, deliberately. Recognition follows a satisfied '
      + 'performance obligation, which differs by business model, and no transaction recognises on '
      + 'the date its cash arrives. Delivery alone does not establish it either, so no figure is '
      + 'derived rather than presenting one that looks recognised and is not.',
    currency: 'Reported per currency. No conversion is applied anywhere: a rate needs a date and a '
      + 'published source, and the combined total is withdrawn when more than one currency is '
      + 'present rather than shown with a footnote.',
    paid_status: 'Derived from the sum of an invoice\'s payments, never written by hand. An '
      + 'invoice reads paid only when its payments reach its total.',
    amounts: 'Integer cents, as stored.',
    writes: 'None. This route reads. Issuing an invoice or recording a payment is a financial act '
      + 'and needs its own founder authorization.',
  };
  res.json(out);
});

// ── WHAT IS STOPPING COMMERCIAL EXECUTION, ANSWERED BY ASKING THE GUARDS ────
//
// Founder directive 2026-12-14 item 4: "Resolve the communication HOLD versus internal discovery
// conflict." The separation already exists in code — internal discovery runs under the workflow
// `commercial-discovery` while outreach runs under `governed-rfq-release`, `demand-pipeline` and
// `legacy-commercial-offer-email`, so a hold on outreach does not touch discovery.
//
// What did NOT exist is any way for the founder to SEE that, which is the whole conflict: the only
// signal that discovery was idle was a JSON advisory on /health that nobody reads, so an idle
// worker and a held worker looked identical from the outside.
//
// This route answers the question by CALLING THE REAL GUARDS rather than describing them:
// checkStopped for each capability's own scope, the objective row the worker actually opens its run
// against, the connector the meter actually reads. A description of a guard is the defect class this
// codebase keeps correcting; an answer from the guard is a measurement.
//
//   GET /office/commercial/commissioning     (authenticated, admin)
//
// READ ONLY. It changes nothing and holds nothing — it reports.
router.get('/office/commercial/commissioning', authMiddleware, adminOnly, async (req, res) => {
  const companyId = await resolveCompany(res, req, { allowExplicit: true });
  if (!companyId) return;

  const AUT = require('../lib/autonomy');
  const deps = { query };
  const out = { ok: true, company_id: companyId, capabilities: [], blockers: [], stops: [] };

  const ask = async (label, scopes, consequential, note) => {
    try {
      const r = await AUT.checkStopped(scopes, { consequential, deps });

      // ── WHY THIS READS `!!r` AND NOT `r.stopped` ─────────────────────────
      //
      // checkStopped returns THE MATCHING STOP ROW — { scope_type, scope_key, reason, unknown? }
      // — or null when the action may proceed. Its own docstring says so. A stop row has no
      // `.stopped` field, so the previous `!!(r && r.stopped)` was ALWAYS false: on 2026-12-15
      // this page reported all three capabilities as not-stopped while fifteen stops were in
      // force, including capability:email.send, with the matched stop's own reason sitting
      // beside it in `because` reading like an explanatory note.
      //
      // That is the worst direction for the one surface whose job is to show whether the HOLD is
      // on: it cannot report a hold at all, and it fails looking permissive.
      //
      // The unknown case is the same bug twice. checkStopped RETURNS { unknown: true } for an
      // unknowable kill-state rather than throwing, so the catch below never saw it and it also
      // rendered as stopped:false — flatly contradicting this function's own promise that a
      // guard which cannot be evaluated is reported as unknown, never as permitted.
      if (r && r.unknown) {
        return {
          capability: label,
          stopped: null,
          because: r.reason || 'the kill state could not be determined',
          scopes,
          note,
        };
      }
      return {
        capability: label,
        stopped: !!r,
        because: (r && (r.reason || r.because)) || null,
        // WHICH stop holds it. Without this the founder sees "stopped" and still has to go
        // read the stop list to learn whether it is the one he meant to leave in place.
        stopped_by: r ? `${r.scope_type}:${r.scope_key}` : null,
        scopes,
        note,
      };
    } catch (e) {
      // A guard that cannot be evaluated is reported as unknown, never as permitted. Treating an
      // unreadable guard as "fine" is how a hold stops being a hold.
      return { capability: label, stopped: null, because: `could not evaluate: ${e.message}`, scopes, note };
    }
  };

  // The two halves of the founder's question, asked separately and on their own scopes.
  out.capabilities.push(await ask('Internal discovery — reading public pages, no contact made',
    { company: 'abiozen', workflow: 'commercial-discovery', agent: 'abiozen-commercial-discovery' },
    true, 'Internal research. Sends nothing. Metered against a self-imposed daily ceiling.'));
  out.capabilities.push(await ask('External commercial communication — email to a prospect',
    { company: 'abiozen', workflow: 'governed-rfq-release', capability: 'email.send' },
    true, 'HELD until authenticated founder activation. Nothing sends while this reads stopped.'));
  out.capabilities.push(await ask('Commercial record keeping — invoices, payments, fulfillment',
    { company: 'abiozen', workflow: 'commercial-records' },
    true, 'Bookkeeping for orders already placed. Sends nothing.'));

  try { out.stops = await AUT.listStops({ deps }); }
  catch (e) { out.stops = { state: 'unreadable', error: e.message }; }

  // ── THE BLOCKERS, EACH WITH THE ONE ACTION THAT CLEARS IT ────────────────
  const blocker = (what, why, remedy, whose) => out.blockers.push({ what, why, remedy, whose });

  // 1. The objective. The worker opens its agent_run against this row, and an objective that is not
  //    active is deliberately not a licence to execute — so this is an authority gap, not a bug.
  try {
    // Through the kernel accessor, not inline SQL. check-office-scope-discipline.js caught the
    // direct read and was right to: kernel SQL in a route is how scoping rules drift out of the one
    // module that owns them. bootstrapObjectiveForContext is the existing deliberately-unscoped read.
    const SCOPE = require('../lib/office/scope');
    const row = await SCOPE.bootstrapObjectiveForContext('obj-abiozen-commercial-pipeline', deps);
    const o = { rows: row ? [row] : [] };
    if (!o.rows.length) {
      blocker('The commercial objective does not exist',
        'The discovery worker opens its run against obj-abiozen-commercial-pipeline. Without the '
        + 'row it reads nothing — it is scheduled, metered, and idle.',
        'Create it on this page, then activate it.', 'founder');
    } else if (o.rows[0].status !== 'active') {
      blocker(`The commercial objective is ${o.rows[0].status}, not active`,
        'An objective that is not active is not a licence to execute. This is the authority gate '
        + 'working, not a fault.',
        'Activate it on this page.', 'founder');
    }
  } catch (e) { blocker('The objective could not be read', e.message, 'Check the database.', 'engineering'); }

  // 2. The connector. reserveCalls refuses an unmetered source outright, so discovery cannot read a
  //    page without it — by design.
  try {
    const c = await query(
      `SELECT source_key, activated, daily_call_ceiling FROM source_connectors
        WHERE source_key = 'institutional_cores'`);
    if (!c.rows.length) {
      blocker('The discovery connector is not registered',
        'An unmetered source is refused outright — a read that cannot be accounted for does not happen.',
        'Deploy the connector seed.', 'engineering');
    } else if (!c.rows[0].activated) {
      blocker('The discovery connector is registered but not activated',
        'beginSync refuses an unactivated connector.',
        'Activate it.', 'founder');
    }
  } catch (e) { blocker('The connector could not be read', e.message, 'Check the database.', 'engineering'); }

  // 3. The commercial records. An ABSENT table and NO records are different facts, and reporting an
  //    un-migrated environment as a company with no revenue is the error worth avoiding here.
  for (const t of ['invoices', 'payments', 'commercial_fulfillments']) {
    try {
      const r = await query(`SELECT to_regclass($1) IS NOT NULL AS present`, [`public.${t}`]);
      if (!r.rows[0] || r.rows[0].present !== true) {
        blocker(`The ${t} table has not been migrated into this environment`,
          'Migrations run in the release path, not on deploy, so code can be deployed while its '
          + 'tables are not. This is NOT the same as having no records.',
          "railway ssh --service playbookos 'node /app/scripts/migrate.js'", 'founder');
      }
    } catch (e) { blocker(`${t} could not be checked`, e.message, 'Check the database.', 'engineering'); }
  }

  // 4. Whether any prospect work has actually been persisted. Zero is a legitimate state before
  //    commissioning and is reported as a fact rather than as a failure.
  try {
    // pipelineDepth is the existing accessor and gives more than a count: live, drafted and
    // undrafted, which is what decides whether the pipeline needs replenishing.
    const SCOPE = require('../lib/office/scope');
    const depth = await SCOPE.pipelineDepth(Object.freeze({ companyId }), deps);
    const total = (depth.live || 0);
    out.persisted_prospects = total;
    out.pipeline_depth = depth;
    const p = { rows: [{ n: total }] };
    if (p.rows[0].n === 0) {
      blocker('No commercial prospects are persisted yet',
        'The first-20 import has not been run, so the pipeline has nothing in it.',
        'Run the import on this page, then Run Now.', 'founder');
    }
  } catch (e) { out.persisted_prospects = { state: 'unreadable', error: e.message }; }

  out.summary = out.blockers.length === 0
    ? 'Nothing is blocking autonomous commercial execution.'
    : `${out.blockers.length} thing(s) block autonomous commercial execution; `
      + `${out.blockers.filter((b) => b.whose === 'founder').length} need the founder.`;
  res.json(out);
});

module.exports = router;
