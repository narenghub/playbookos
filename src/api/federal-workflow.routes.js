// ── THE WORKFLOW HALF OF THE FEDERAL SURFACE ─────────────────────────────────
//
// Owner directive 2026-12-02 items 3 and 4:
//
//   "I must be able to operate the entire workflow through the dashboard rather than through
//    console scripts."
//
//   "Complete evidence-based capability registration, durable employee assignments,
//    acknowledgment, completion, escalation, proposal assembly, owner approval and
//    submission/award/outcome tracking."
//
// ── WHAT WAS ALREADY THERE, AND WHAT WAS NOT ─────────────────────────────────
//
// prpa.routes.js already served the READ side and the intake side: the board, a notice's detail,
// its documents, CSV and URL import, deadline confirmation, the bid review, the duplicate queue,
// the harvest button, assessment, the CSV export, the audit log, and capabilities READ.
//
// Everything the owner listed in item 4 existed only as a library and a console script. Measured
// before writing this file: capability WRITE (propose/activate) had no route; assignments,
// acknowledgment, resolution, escalation, verification-task settlement, proposal assembly, owner
// approval, submission and outcome had no routes at all. The schema and the decision logic were
// finished and unreachable — which is this project's recurring second defect class, A CONTROL
// THAT IS PRESENT AND NOT CONNECTED TO THE THING IT GOVERNS, in its mildest form: a capability
// present and connected to nothing a person can press.
//
// ── WHY A SEPARATE FILE AND A SEPARATE PREFIX ────────────────────────────────
//
// routes.js is mounted FIRST and already owns /prpa/*; prpa.routes.js took /prpa/tracker/* for
// that reason, and check-prpa-route-collisions.js fails the build if the two ever collide. This
// file takes /federal/* — a third, non-overlapping prefix — so the collision check stays a
// two-file question and nothing here can shadow a path that already works.
//
// ── WHAT THIS ROUTER WILL NOT DO ─────────────────────────────────────────────
//
// NOTHING HERE SUBMITS A BID. POST /federal/submissions RECORDS that a person submitted one. The
// distinction is the owner's standing instruction on every day of this project, and it is enforced
// three ways that do not depend on each other: bid-workflow.js exports no function whose name
// could be mistaken for a transmission (a test asserts it), this file contains no outbound HTTP
// client at all, and the submission row requires a named human submitter at the database level.
//
// ── THE RULES ARE IN POSTGRES; THIS FILE TURNS THEM INTO SENTENCES ───────────
//
// Every refusal below is also a CHECK or a trigger. The duplication is deliberate and the
// direction matters: the DATABASE is what makes the rule true — including when a second writer
// skips this code — and these handlers exist so a person sees "2 verification tasks are still
// open" instead of "violates check constraint opportunity_proposals_no_approval_over_gaps".
//
// So a 409 here means the pre-check caught it. A 409 carrying `constraint` means the pre-check
// MISSED it and the database caught it anyway, which is a bug in this file worth seeing.

'use strict';

const express = require('express');
const { query } = require('../lib/db');
const {
  authMiddleware, staffOnly, adminOnly, requireTier,
} = require('../lib/core');
const REG = require('../lib/office/capability-registry');
const ASSIGN = require('../lib/office/assignment-workflow');
const BID = require('../lib/office/bid-workflow');
const LC = require('../lib/office/landed-cost');
const CT = require('../lib/office/commercial-terms');
const QE = require('../lib/office/quotation-evidence');
const RFQG = require('../lib/office/rfq-letter-gate');
const PR = require('../lib/office/procurement-rfq');
const { createHash } = require('node:crypto');
const sha256 = (v) => createHash('sha256').update(String(v), 'utf8').digest('hex');
const { isoDay } = require('../lib/office/iso-day');
const AUDIT = require('../lib/office/opportunity-audit');
const SCOPE = require('../lib/office/scope');
const EARLY = require('../lib/office/early-signals');
const { resolveCompanyForReadSession } = require('../lib/office/context');

const router = express.Router();

// ── COMPANY RESOLUTION ───────────────────────────────────────────────────────
//
// From the database, never from the request. A company_id in a body or a query string would let
// any staff account read and write another company's pipeline by changing one parameter.
//
// resolveCompanyForReadSession refuses when more than one active company exists, because this
// system has no user-to-company mapping and "the first row" is not a tenancy model. The refusal is
// the feature: it keeps today's single-tenant deployment working and turns the day a second
// company appears into a loud failure rather than a silent cross-tenant write.
async function resolveCompany(req, res, next) {
  try {
    req.ctx = await resolveCompanyForReadSession({ userId: req.user && req.user.id }, { query });
    return next();
  } catch (e) {
    return res.status(503).json({
      error: 'the federal pipeline could not resolve which company you are looking at',
      code: 'company_unresolved',
      detail: e.message,
    });
  }
}

const actorOf = (req) => (req.user && (req.user.email || req.user.id)) || 'unknown';
const roleOf = (req) => (req.user && req.user.role) || null;

/** Audit failures are reported, never swallowed and never fatal. */
async function audit(req, fields) {
  try {
    const r = await AUDIT.record(query, {
      companyId: req.ctx.companyId, actor: actorOf(req), actorRole: roleOf(req), ...fields,
    });
    if (!r.ok) console.error(`[federal] AUDIT WRITE FAILED action=${fields.action}: ${r.error}`);
  } catch (e) {
    console.error(`[federal] AUDIT THREW action=${fields.action}: ${e.message}`);
  }
}

// authMiddleware IS LISTED EXPLICITLY AND MUST STAY. server.js mounts it nowhere globally; a
// comment claiming it is mounted elsewhere is what hid a total outage of prpa.routes.js for the
// life of that feature. See the long note at `const read` in prpa.routes.js.
const read = [authMiddleware, staffOnly, requireTier('procurement'), resolveCompany];
const write = [authMiddleware, staffOnly, requireTier('procurement'), resolveCompany];
// Capability activation and proposal approval are the two acts that let the company ASSERT
// something to a federal agency. Stricter than the tier on purpose.
const owner = [authMiddleware, staffOnly, adminOnly, resolveCompany];

const newId = (p) => `${p}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const bad = (res, e, code = 400) => res.status(code).json({ error: e.message || String(e) });

/**
 * A refusal from the decision modules, as HTTP.
 *
 * 409 rather than 400: the request was well-formed and the STATE refused it. A client that
 * retries a 400 after fixing its body is right to; retrying this one changes nothing until the
 * pipeline moves.
 */
const refuse = (res, r) => res.status(409).json({
  error: r.because,
  // assignment-workflow's refusals carry `because` and no `code`; bid-workflow's carry both.
  // Without the fallback a screen branching on `code` would see undefined and fall through to a
  // generic message, throwing away the specific reason the module took trouble to produce.
  code: r.code || 'REFUSED',
  next_action: r.next_action || null,
});

/**
 * A database constraint that fired anyway.
 *
 * Reported with its constraint name and marked, because reaching here means a pre-check above
 * missed a case the database caught. That is a bug in this file, and it should be visible rather
 * than presented to the user as an ordinary refusal.
 */
/**
 * A table this router needs that the database does not have.
 *
 * The v8 tables (opportunity_proposals, opportunity_submissions) are NOT in schema-ready's
 * REQUIRED_TABLES, deliberately: putting them there would make /health 503 on a database that has
 * not been migrated, Railway's healthcheck would fail, and the deploy carrying the migration would
 * roll back before it could apply it. A readiness gate that prevents its own fix is worse than no
 * gate.
 *
 * So the cost is that these routes can meet a missing table at runtime. 42P01 undefined_table is
 * answered with what is actually wrong and the command that fixes it — because "relation
 * opportunity_proposals does not exist" reaching a browser as a 500 reads as a broken feature
 * rather than an unapplied migration, and somebody then goes looking at the code.
 */
function schemaMissing(res, e) {
  if (!e || e.code !== '42P01') return null;
  return res.status(503).json({
    error: 'this part of the federal workflow needs a schema migration that has not been applied '
      + 'to this database',
    code: 'schema_missing',
    detail: e.message,
    remedy: 'node scripts/migrate.js --no-seeds   (or scripts/migrate-opportunities.js --apply)',
  });
}

function constraintFell(res, e) {
  if (!e || !e.constraint) return null;
  console.error(`[federal] PRE-CHECK MISSED a case the database caught: ${e.constraint}`);
  return res.status(409).json({
    error: 'the database refused this, and the check above it did not catch the case first',
    code: 'constraint_violation',
    constraint: e.constraint,
    detail: e.message,
    note: 'the record is unchanged. This is a gap in the pre-check, not in the rule.',
  });
}

// ════════════════════════════════════════════════════════════════════════════
// 1. CAPABILITY REGISTRATION (owner item 4: "evidence-based capability registration")
// ════════════════════════════════════════════════════════════════════════════

// ── PENDING ROWS ARE QUERIED SEPARATELY, AND THAT IS NOT A STYLE CHOICE ──────
//
// activeCapabilities() is `WHERE verification_status = 'verified'`, correctly — it answers "what may
// we assert", and a pending row may not be asserted. But the first version of this route returned
// ONLY that list, and the page filtered it for pending rows to offer the Activate button. The
// filter could never match. So a person could propose a capability and then have no way to activate
// it: POST /federal/capabilities/:id/activate existed with nothing able to call it.
//
// That is the same defect as the one this whole file was written to fix — a finished capability
// with no door — reintroduced one layer up. Caught by measuring which routes the page can actually
// reach, not by anything failing.
const PENDING_SQL = `
  SELECT id, kind, code, name, responsible_entity, business_line, notes, created_at
    FROM verified_capabilities
   WHERE company_id = $1 AND verification_status = 'pending'
   ORDER BY created_at DESC`;

router.get('/federal/capabilities', read, async (req, res) => {
  try {
    const [active, gaps, pending] = await Promise.all([
      // POSITIONAL companyId, not an options object. Both are
      // `(q, companyId, { today, biddingEntity })`, and my first version passed
      // `{ companyId }` as the second argument — so the SQL compared company_id against an
      // object and the tab would have been empty for a second, independent reason.
      REG.activeCapabilities(query, req.ctx.companyId),
      REG.gapReport(query, req.ctx.companyId),
      query(PENDING_SQL, [req.ctx.companyId]),
    ]);
    res.json({
      areas: REG.CAPABILITY_AREAS,
      authorizing_roles: REG.AUTHORIZING_ROLES,
      active,
      gaps,
      pending: pending.rows,
      // Said on the response rather than left to the reader. The owner's standing instruction is
      // that an absent capability must generate a verification task, never an invented positive.
      note: 'A capability is ACTIVE only on sufficient evidence. An indicative signal — a catalogue '
        + 'listing, a supplier relationship, a synthesis prediction — is a reason to look, not a '
        + 'reason to commit, and cannot activate anything.',
    });
  } catch (e) { schemaMissing(res, e) || bad(res, e, 500); }
});

// Proposing is not claiming. A proposed capability is PENDING and qualifies nothing.
router.post('/federal/capabilities', write, async (req, res) => {
  const b = req.body || {};
  try {
    const r = await REG.propose(query, {
      companyId: req.ctx.companyId,
      areaKey: b.area_key,
      code: b.code,
      name: b.name,
      responsibleEntity: b.responsible_entity,
      notes: b.notes,
      proposedBy: actorOf(req),
    });
    await audit(req, {
      action: 'capability.proposed',
      detail: { capability_id: r.id, area: b.area_key, name: b.name },
    });
    res.status(201).json({
      capability: r,
      status: 'pending',
      note: 'PENDING. This does not qualify the company for anything. Activation needs evidence '
        + 'of a sufficient class and an owner decision.',
    });
  } catch (e) {
    schemaMissing(res, e) || bad(res, e, e instanceof REG.RegistryRefused ? 422 : 500);
  }
});

// ── ACTIVATION IS THE MOMENT THE COMPANY STARTS ASSERTING SOMETHING ──────────
//
// Hence adminOnly, hence an approval record, and hence the evidence class check inside the
// registry rather than here. The owner's instruction is that capabilities must never be
// fabricated; the control that makes it true is that this route cannot succeed without naming a
// document, from whom, dated when.
router.post('/federal/capabilities/:id/activate', owner, async (req, res) => {
  const b = req.body || {};
  try {
    if (!b.resolution || !String(b.resolution).trim()) {
      return res.status(400).json({
        error: 'a resolution is required: it is the record of WHY this capability was activated, '
          + 'and it is what an audit reads',
      });
    }
    // The approval exists FIRST, so the capability row can point at it and a reader can always get
    // from "we claimed this" back to "this person decided it, for this reason, on this date".
    const approvalId = newId('appr');
    await SCOPE.requestApproval(req.ctx, {
      id: approvalId,
      runId: await runForOwnerAction(req, 'federal_capability_activation'),
      actionKind: 'federal_capability_activation',
      actionPayload: {
        capability_id: req.params.id,
        evidence_class: b.evidence_class,
        evidence_source: b.evidence_source,
      },
      reason: `activate federal capability ${req.params.id}`,
      ownerUserId: req.user && req.user.id,
    }, { query });
    const decided = await SCOPE.decideApproval(req.ctx, {
      id: approvalId,
      decision: 'approved',
      resolvedBy: actorOf(req),
      resolution: String(b.resolution).trim(),
    }, { query });
    if (!decided) return bad(res, new Error('the approval could not be recorded'), 500);

    const r = await REG.activate(query, {
      companyId: req.ctx.companyId,
      capabilityId: req.params.id,
      evidenceClass: b.evidence_class,
      evidenceSource: b.evidence_source,
      evidenceUrl: b.evidence_url,
      evidenceSha256: b.evidence_sha256,
      verifiedBy: actorOf(req),
      approvalId,
      validFrom: b.valid_from,
      validTo: b.valid_to,
    });
    await audit(req, {
      action: 'capability.activated',
      detail: { capability_id: req.params.id, approval_id: approvalId, evidence_class: b.evidence_class },
    });
    return res.json({ capability: r, approval_id: approvalId });
  } catch (e) {
    if (e && e.message === 'NO_ACTIVE_OBJECTIVE') return noObjective(res, 'federal_capability_activation');
    return schemaMissing(res, e) || constraintFell(res, e)
      || bad(res, e, e instanceof REG.RegistryRefused ? 422 : 500);
  }
});

// ════════════════════════════════════════════════════════════════════════════
// 2. ASSIGNMENTS (owner item 4: "durable employee assignments, acknowledgment,
//    completion, escalation")
// ════════════════════════════════════════════════════════════════════════════

const ASSIGNMENT_SELECT = `
  SELECT a.*, o.title, o.solicitation_number, o.response_deadline, o.agency,
         u.name AS assignee_name, u.email AS assignee_email
    FROM opportunity_assignments a
    JOIN federal_opportunities o ON o.id = a.opportunity_id AND o.company_id = a.company_id
    LEFT JOIN users u ON u.id = a.assigned_to
   WHERE a.company_id = $1`;

/** The board, ordered by what needs a person first, with the reason attached to each row. */
router.get('/federal/assignments', read, async (req, res) => {
  try {
    const live = req.query.closed === '1' ? '' : ` AND a.status = ANY($2)`;
    const values = req.query.closed === '1'
      ? [req.ctx.companyId] : [req.ctx.companyId, ASSIGN.LIVE_STATUSES];
    const { rows } = await query(`${ASSIGNMENT_SELECT}${live} ORDER BY a.due_on NULLS LAST, a.assigned_at`, values);
    // Derived HERE, once, from the stored facts — never stored, and never recomputed in the
    // browser where it could drift from the server's answer.
    const now = new Date();
    const out = ASSIGN.boardOrder(
      rows.map((r) => ({ ...r, attention: ASSIGN.attention(r, { now }) })), { now });
    res.json({
      as_of: now.toISOString(),
      assignments: out,
      ack_grace_hours: ASSIGN.ACK_GRACE_HOURS,
    });
  } catch (e) { schemaMissing(res, e) || bad(res, e, 500); }
});

// Assigning work to a named person, with a date. "Somebody should look at this" is not an
// assignment, which is why assigned_to and due_on are both required by the schema.
router.post('/federal/assignments', write, async (req, res) => {
  const b = req.body || {};
  try {
    if (!b.opportunity_id || !b.assigned_to || !b.responsibility) {
      return res.status(400).json({
        error: 'opportunity_id, assigned_to and responsibility are all required — an assignment '
          + 'with no named person is a note',
      });
    }
    const id = newId('asg');
    const { rows } = await query(
      `INSERT INTO opportunity_assignments
         (id, company_id, opportunity_id, responsibility, assigned_to, assigned_by, due_on, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'open')
       RETURNING *`,
      [id, req.ctx.companyId, b.opportunity_id, b.responsibility, b.assigned_to,
        actorOf(req), b.due_on || null]);
    await audit(req, {
      action: 'assignment.opened',
      opportunityId: b.opportunity_id,
      detail: { assignment_id: id, assigned_to: b.assigned_to, due_on: b.due_on || null },
    });
    return res.status(201).json({ assignment: rows[0] });
  } catch (e) {
    // prpa_assignment_guard: refuses a departed assignee, and refuses a due date that falls after
    // the bid closes. Both are the kind of thing a UI should never have offered.
    return schemaMissing(res, e) || constraintFell(res, e) || bad(res, e, 500);
  }
});

/** One row, with its own decision context, for every handler below. */
async function loadAssignment(ctx, id) {
  const { rows } = await query(`${ASSIGNMENT_SELECT} AND a.id = $2`, [ctx.companyId, id]);
  return rows[0] || null;
}

// ── ACKNOWLEDGMENT: THE ASSIGNEE, AND NOBODY ELSE ────────────────────────────
//
// An acknowledgment by a third party records that somebody else noticed the work, which is the
// opposite of what it is for.
router.post('/federal/assignments/:id/acknowledge', write, async (req, res) => {
  try {
    const a = await loadAssignment(req.ctx, req.params.id);
    if (!a) return res.status(404).json({ error: 'no such assignment for this company' });

    const can = ASSIGN.canAcknowledge(a, req.user && req.user.id);
    if (!can.ok) return refuse(res, can);

    const { rows } = await query(
      `UPDATE opportunity_assignments
          SET acknowledged_at = NOW(), acknowledged_by = $3
        WHERE company_id = $1 AND id = $2 AND acknowledged_at IS NULL
        RETURNING *`,
      [req.ctx.companyId, req.params.id, actorOf(req)]);
    if (!rows[0]) return res.status(409).json({ error: 'this assignment is already acknowledged' });
    await audit(req, {
      action: 'assignment.acknowledged', opportunityId: a.opportunity_id,
      detail: { assignment_id: req.params.id },
    });
    return res.json({ assignment: rows[0] });
  } catch (e) { return schemaMissing(res, e) || constraintFell(res, e) || bad(res, e, 500); }
});

// ── COMPLETION: A RESOLUTION IS REQUIRED ─────────────────────────────────────
//
// "Done" with no account of what was found is the state this pipeline exists to prevent: it is
// indistinguishable from "nothing was done", and three weeks later nobody can tell which it was.
router.post('/federal/assignments/:id/resolve', write, async (req, res) => {
  const b = req.body || {};
  try {
    const a = await loadAssignment(req.ctx, req.params.id);
    if (!a) return res.status(404).json({ error: 'no such assignment for this company' });

    // (row, ACTOR, { status, resolution }) — three arguments. My first version passed the options
    // object where `actor` belongs, so `status` was undefined and this route ALWAYS refused with
    // "resolution status must be one of done, cancelled" — while the named-actor guard silently
    // never fired, because an options object is truthy.
    const can = ASSIGN.canResolve(a, actorOf(req), { status: b.status, resolution: b.resolution });
    if (!can.ok) return refuse(res, can);

    const { rows } = await query(
      `UPDATE opportunity_assignments
          SET status = $3, resolution = $4, resolved_at = NOW()
        WHERE company_id = $1 AND id = $2 AND status = ANY($5)
        RETURNING *`,
      [req.ctx.companyId, req.params.id, b.status, String(b.resolution).trim(),
        ASSIGN.LIVE_STATUSES]);
    if (!rows[0]) {
      return res.status(409).json({ error: 'this assignment is already closed', code: 'ALREADY' });
    }
    await audit(req, {
      action: 'assignment.resolved', opportunityId: a.opportunity_id,
      detail: { assignment_id: req.params.id, status: b.status },
    });
    return res.json({ assignment: rows[0] });
  } catch (e) { return schemaMissing(res, e) || constraintFell(res, e) || bad(res, e, 500); }
});

// ── ESCALATION ───────────────────────────────────────────────────────────────
//
// `escalationDue` decides WHETHER and names the cause; it re-escalates only for a strictly worse
// cause, so a silent assignment that later goes overdue escalates again while an already-escalated
// one does not re-fire on the same ground every time somebody opens the page.
router.post('/federal/assignments/:id/escalate', write, async (req, res) => {
  const b = req.body || {};
  try {
    const a = await loadAssignment(req.ctx, req.params.id);
    if (!a) return res.status(404).json({ error: 'no such assignment for this company' });

    // ── escalationDue RETURNS null OR { to, cause, reason } ────────────────────
    //
    // NOT `{ due: boolean }`. My first version tested `due.due`, which is always undefined — so
    // every escalation read as not-due and the route demanded `force` for all of them, including
    // the ones the rules genuinely called for. It also read `due.because`, which does not exist;
    // the field is `reason`.
    const due = ASSIGN.escalationDue(a, { now: new Date() });

    // The module's own answer for WHO: the person who assigned it. Used when the caller does not
    // name someone, rather than refusing a request the module could already answer.
    const to = (b.escalate_to && String(b.escalate_to).trim()) || (due && due.to);
    if (!to) {
      return res.status(400).json({
        error: 'escalate_to is required — this assignment records no assigner to fall back to, '
          + 'and an escalation with no recipient is a status change',
      });
    }

    // A forced escalation is allowed and is RECORDED AS FORCED, rather than being silently
    // indistinguishable from one the rules called for.
    if (!due && !b.force) {
      return res.status(409).json({
        error: 'nothing about this assignment calls for escalation yet: it is not overdue and '
          + 'either acknowledged or still inside the acknowledgment grace window',
        code: 'NOT_DUE',
        ack_grace_hours: ASSIGN.ACK_GRACE_HOURS,
      });
    }
    const reason = (b.reason && String(b.reason).trim())
      || (due ? `${due.cause}: ${due.reason}` : `escalated by ${actorOf(req)}`);
    const { rows } = await query(
      `UPDATE opportunity_assignments
          SET escalated_at = NOW(), escalated_to = $3, escalation_reason = $4
        WHERE company_id = $1 AND id = $2
        RETURNING *`,
      [req.ctx.companyId, req.params.id, to,
        !due ? `[FORCED by ${actorOf(req)}] ${reason}` : reason]);
    await audit(req, {
      action: 'assignment.escalated', opportunityId: a.opportunity_id,
      detail: { assignment_id: req.params.id, to, cause: (due && due.cause) || 'forced' },
    });
    return res.json({ assignment: rows[0], escalation: due, escalated_to: to });
  } catch (e) { return schemaMissing(res, e) || constraintFell(res, e) || bad(res, e, 500); }
});

// ════════════════════════════════════════════════════════════════════════════
// 3. VERIFICATION TASKS — THE GAP LEDGER
// ════════════════════════════════════════════════════════════════════════════
//
// The owner's instruction: "Missing evidence must generate a verification task, not an invented
// positive result." These are those tasks. An OPEN one blocks proposal assembly, which is the rule
// that makes the rest mean something — without it, "we raised a task" and "we proceeded anyway"
// are the same state.

router.get('/federal/verification-tasks', read, async (req, res) => {
  try {
    const openOnly = req.query.closed === '1' ? '' : " AND t.state = 'open'";
    const { rows } = await query(
      `SELECT t.*, o.title, o.solicitation_number
         FROM opportunity_verification_tasks t
         JOIN federal_opportunities o
           ON o.id = t.opportunity_id AND o.company_id = t.company_id
        WHERE t.company_id = $1${openOnly}
        ORDER BY t.raised_at DESC`, [req.ctx.companyId]);
    res.json({ tasks: rows });
  } catch (e) { schemaMissing(res, e) || bad(res, e, 500); }
});

// ── SETTLING A GAP HAS EXACTLY TWO HONEST ENDINGS ────────────────────────────
//
//   satisfied        — evidence was found. It must be named, and its class must be sufficient.
//   not_satisfiable  — it was not found. This is a RESULT, not a failure to report.
//
// There is no third ending, and in particular there is no way to close one by deciding it does not
// matter. The constraint opportunity_verification_tasks_settlement enforces the evidence
// requirement; this handler is what turns it into a sentence.
router.post('/federal/verification-tasks/:id/settle', write, async (req, res) => {
  const b = req.body || {};
  try {
    const { rows: found } = await query(
      `SELECT * FROM opportunity_verification_tasks WHERE company_id = $1 AND id = $2`,
      [req.ctx.companyId, req.params.id]);
    const t = found[0];
    if (!t) return res.status(404).json({ error: 'no such verification task for this company' });
    if (t.state !== 'open') {
      return res.status(409).json({ error: `this task is already ${t.state}`, code: 'ALREADY' });
    }
    if (!['satisfied', 'not_satisfiable'].includes(b.state)) {
      return res.status(400).json({
        error: "state must be 'satisfied' or 'not_satisfiable'",
        detail: 'A gap that was not closed is NOT_SATISFIABLE, which is a finding worth recording. '
          + 'There is deliberately no way to close one by deciding it does not matter.',
      });
    }
    if (b.state === 'satisfied' && !(b.evidence_source && String(b.evidence_source).trim())) {
      return res.status(400).json({
        error: 'evidence_source is required to mark a gap satisfied — what document, from whom, '
          + 'dated when',
      });
    }
    const { rows } = await query(
      `UPDATE opportunity_verification_tasks
          SET state = $3, evidence_source = $4, evidence_class = $5,
              settled_by = $6, settled_at = NOW()
        WHERE company_id = $1 AND id = $2 AND state = 'open'
        RETURNING *`,
      [req.ctx.companyId, req.params.id, b.state,
        b.evidence_source ? String(b.evidence_source).trim() : null,
        b.evidence_class || null, actorOf(req)]);
    if (!rows[0]) return res.status(409).json({ error: 'this task was settled by somebody else first' });
    await audit(req, {
      action: 'verification.settled', opportunityId: t.opportunity_id,
      detail: { task_id: req.params.id, state: b.state },
    });
    return res.json({ task: rows[0] });
  } catch (e) { return schemaMissing(res, e) || constraintFell(res, e) || bad(res, e, 500); }
});

// ════════════════════════════════════════════════════════════════════════════
// 4. PROPOSALS — ASSEMBLY, THEN OWNER APPROVAL
// ════════════════════════════════════════════════════════════════════════════

/** Everything the decision modules need about one opportunity, in one round trip. */
async function bidContext(ctx, opportunityId) {
  const [opp, tasks, proposals, submissions, assessments] = await Promise.all([
    query(`SELECT * FROM federal_opportunities WHERE company_id = $1 AND id = $2`,
      [ctx.companyId, opportunityId]),
    query(`SELECT COUNT(*)::int n FROM opportunity_verification_tasks
            WHERE company_id = $1 AND opportunity_id = $2 AND state = 'open'`,
      [ctx.companyId, opportunityId]),
    query(`SELECT * FROM opportunity_proposals
            WHERE company_id = $1 AND opportunity_id = $2 ORDER BY assembled_at`,
      [ctx.companyId, opportunityId]),
    query(`SELECT * FROM opportunity_submissions
            WHERE company_id = $1 AND opportunity_id = $2 ORDER BY submitted_at`,
      [ctx.companyId, opportunityId]),
    query(`SELECT * FROM opportunity_assessments
            WHERE company_id = $1 AND opportunity_id = $2 ORDER BY assessed_at DESC LIMIT 1`,
      [ctx.companyId, opportunityId]),
  ]);
  const review = (await query(
    `SELECT decision, rationale, source_url, eligibility_restriction, assessed_on, decided_at, decided_by
       FROM opportunity_bid_reviews WHERE company_id = $1 AND opportunity_id = $2
      ORDER BY decided_at DESC LIMIT 1`, [ctx.companyId, opportunityId])).rows[0] || null;
  if (!opp.rows[0]) return null;
  const o = opp.rows[0];
  const deadline = o.response_deadline ? new Date(o.response_deadline) : null;
  return {
    opportunity: o,
    assessed: assessments.rows.length > 0,
    assessment: assessments.rows[0] || null,
    openVerificationTasks: tasks.rows[0].n,
    // Measured against the clock, not against a stored flag. The Propylene Glycol notice on
    // 2026-12-02 looked workable and had shut seven hours earlier.
    deadlinePassed: BID.deadlinePassed(deadline, Date.now()),
    proposals: proposals.rows,
    submissions: submissions.rows,
    review,
  };
}

// ── NO-BID, WITH ITS EVIDENCE (owner directive 2026-12-12 item 5) ──────────
//
// Writes the SAME table the tracker's review route writes (opportunity_bid_reviews) — one record
// of human bid decisions, not a second one. What this adds is the evidence a no-bid needs to be
// checked later: the notice text it was read against (source_url), the day it was read
// (assessed_on), and, when it is an eligibility bar rather than a judgement, what the bar is.
// A record only: nothing is sent to anyone, and a later 'bid' or 'undecided' review supersedes it.
router.post('/federal/opportunities/:id/no-bid', write, async (req, res) => {
  try {
    const b = req.body || {};
    const rationale = String(b.rationale || '').trim();
    const sourceUrl = String(b.source_url || '').trim();
    const restriction = String(b.eligibility_restriction || '').trim() || null;
    const assessedOn = String(b.assessed_on || '').trim() || new Date().toISOString().slice(0, 10);
    if (rationale.length < 10) {
      return res.status(400).json({ error: 'a reason of at least 10 characters is required' });
    }
    if (!/^https?:\/\//i.test(sourceUrl)) {
      return res.status(400).json({
        error: 'source_url is required — the notice (or document) the decision was read against',
      });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(assessedOn)) {
      return res.status(400).json({ error: 'assessed_on must be a date, YYYY-MM-DD' });
    }
    const opp = (await query(
      `SELECT id, solicitation_number FROM federal_opportunities WHERE company_id = $1 AND id = $2`,
      [req.ctx.companyId, String(req.params.id)])).rows[0];
    if (!opp) return res.status(404).json({ error: 'opportunity not found' });

    const r = await query(
      `INSERT INTO opportunity_bid_reviews
         (id, company_id, opportunity_id, decision, decided_by, rationale,
          source_url, eligibility_restriction, assessed_on)
       VALUES ($1, $2, $3, 'no_bid', $4, $5, $6, $7, $8) RETURNING id, decided_at`,
      [newId('review'), req.ctx.companyId, opp.id, actorOf(req), rationale,
        sourceUrl, restriction, assessedOn]);
    await audit(req, {
      action: 'review.recorded', opportunityId: opp.id,
      detail: {
        decision: 'no_bid', solicitation_number: opp.solicitation_number, source_url: sourceUrl,
        eligibility_restriction: restriction, assessed_on: assessedOn,
        note: 'a recorded decision only — nothing was submitted and no contracting officer was contacted',
      },
    });
    return res.json({ ok: true, review_id: r.rows[0].id, decided_at: r.rows[0].decided_at });
  } catch (e) { return schemaMissing(res, e) || bad(res, e, 500); }
});

/** The pipeline view for one opportunity: where it is, what blocks it, who moves it next. */
router.get('/federal/opportunities/:id/pipeline', read, async (req, res) => {
  try {
    const ctx = await bidContext(req.ctx, req.params.id);
    if (!ctx) return res.status(404).json({ error: 'no such opportunity for this company' });
    return res.json({
      opportunity: ctx.opportunity,
      stage: BID.stage(ctx),
      attention: BID.attention(ctx),
      gates: {
        assemble: BID.canAssemble(ctx),
        // Reported per proposal, because "may this be approved" is a question about a package and
        // not about the opportunity.
        approve: ctx.proposals.map((p) => ({
          proposal_id: p.id,
          ...BID.canApprove(p, actorOf(req), { approvalId: 'preflight' }),
        })),
      },
      open_verification_tasks: ctx.openVerificationTasks,
      assessment: ctx.assessment,
      proposals: ctx.proposals,
      submissions: ctx.submissions,
      review: ctx.review,
    });
  } catch (e) { return schemaMissing(res, e) || bad(res, e, 500); }
});

// ── ASSEMBLY ─────────────────────────────────────────────────────────────────
//
// `unmet_requirements` is written at assembly time and is what blocks approval later. It is stored
// rather than recomputed so that the package a person approves is demonstrably the package that
// was checked — recomputing at approval time would let a gap close and reopen without the approval
// noticing either.
router.post('/federal/opportunities/:id/proposals', write, async (req, res) => {
  const b = req.body || {};
  try {
    const ctx = await bidContext(req.ctx, req.params.id);
    if (!ctx) return res.status(404).json({ error: 'no such opportunity for this company' });

    const can = BID.canAssemble(ctx);
    if (!can.ok) return refuse(res, can);

    const summary = String(b.content_summary || '').trim();
    if (summary.length < 20) {
      return res.status(400).json({
        error: 'content_summary must say what is actually being offered (at least 20 characters). '
          + 'A proposal nobody can read back is not a record of a decision.',
      });
    }
    // The basis comes from the OPPORTUNITY's provenance, never from the request. A fixture cannot
    // be relabelled as real by a caller, and the database agrees:
    // opportunity_proposals_fixture_can_never_be_approved.
    const basis = ctx.assessment && ctx.assessment.evidence_basis
      ? ctx.assessment.evidence_basis
      : 'real_registry';
    const id = newId('prop');
    const { rows } = await query(
      `INSERT INTO opportunity_proposals
         (id, company_id, opportunity_id, state, assembled_by, content_summary,
          unmet_requirements, evidence_capability_ids, evidence_basis)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING *`,
      [id, req.ctx.companyId, req.params.id,
        b.ready_for_approval ? 'ready_for_approval' : 'draft',
        actorOf(req), summary,
        Array.isArray(b.unmet_requirements) ? b.unmet_requirements : [],
        Array.isArray(b.evidence_capability_ids) ? b.evidence_capability_ids : [],
        basis]);
    await audit(req, {
      action: 'proposal.assembled', opportunityId: req.params.id,
      detail: { proposal_id: id, basis, unmet: (b.unmet_requirements || []).length },
    });
    return res.status(201).json({ proposal: rows[0] });
  } catch (e) { return schemaMissing(res, e) || constraintFell(res, e) || bad(res, e, 500); }
});

router.post('/federal/proposals/:id/ready', write, async (req, res) => {
  try {
    const { rows } = await query(
      `UPDATE opportunity_proposals SET state = 'ready_for_approval'
        WHERE company_id = $1 AND id = $2 AND state = 'draft'
        RETURNING *`, [req.ctx.companyId, req.params.id]);
    if (!rows[0]) {
      return res.status(409).json({ error: 'only a draft proposal can be sent for approval' });
    }
    await audit(req, {
      action: 'proposal.ready', opportunityId: rows[0].opportunity_id,
      detail: { proposal_id: req.params.id },
    });
    return res.json({ proposal: rows[0] });
  } catch (e) { return schemaMissing(res, e) || constraintFell(res, e) || bad(res, e, 500); }
});

// ── OWNER APPROVAL ───────────────────────────────────────────────────────────
//
// adminOnly, and it rests on a real office_approval rather than a column flip. An approval with no
// record behind it is a checkbox: nothing later can say who decided, when, or why.
//
// A FIXTURE CAN NEVER BE APPROVED. Checked here for the sentence and enforced by
// opportunity_proposals_fixture_can_never_be_approved for the fact. A demonstration may run the
// whole workflow; it may not produce an authorization.
router.post('/federal/proposals/:id/approve', owner, async (req, res) => {
  const b = req.body || {};
  try {
    const { rows: found } = await query(
      `SELECT * FROM opportunity_proposals WHERE company_id = $1 AND id = $2`,
      [req.ctx.companyId, req.params.id]);
    const p = found[0];
    if (!p) return res.status(404).json({ error: 'no such proposal for this company' });

    const resolution = String(b.resolution || '').trim();
    if (!resolution) {
      return res.status(400).json({
        error: 'a resolution is required: it is the record of WHY this was approved, and it is '
          + 'what an audit reads',
      });
    }
    // Pre-checked WITHOUT an approval id, so a fixture or a gap is reported before an approval
    // record is created for a decision that cannot be made.
    // The quotation the proposal NAMES is resolved here and handed to the bar. Omitting it is a
    // refusal rather than a pass (see canApprove), so this lookup cannot be skipped to get a yes.
    let quotation = null;
    if (p.supplier_quote_ref && String(p.supplier_quote_ref).startsWith(QE.REF_PREFIX)) {
      const { rows: q } = await query(
        `SELECT * FROM federal_supplier_quotations WHERE company_id = $1 AND id = $2`,
        [req.ctx.companyId, p.supplier_quote_ref]);
      quotation = q[0] || null;
    }
    const dry = BID.canApprove(p, actorOf(req), { approvalId: 'preflight', quotation });
    if (!dry.ok) return refuse(res, dry);

    const approvalId = newId('appr');
    await SCOPE.requestApproval(req.ctx, {
      id: approvalId,
      runId: await runForOwnerAction(req, 'federal_proposal_approval'),
      actionKind: 'federal_proposal_approval',
      actionPayload: { proposal_id: p.id, opportunity_id: p.opportunity_id },
      reason: `approve federal proposal ${p.id}`,
      ownerUserId: req.user && req.user.id,
    }, { query });
    const decided = await SCOPE.decideApproval(req.ctx, {
      id: approvalId, decision: 'approved', resolvedBy: actorOf(req), resolution,
    }, { query });
    if (!decided) return bad(res, new Error('the approval could not be recorded'), 500);

    // Arbitrated in ONE statement on the states that may be approved. A prior SELECT the caller is
    // trusted to have done is not arbitration: two reviewers clicking at once would both see
    // 'ready_for_approval' and both proceed.
    // `commercial_approved_hash = commercial_terms_hash` CAPTURES THE BINDING, and it is set from
    // the row's OWN column inside the same statement rather than from a value this handler read a
    // moment ago. Reading the hash, then writing it back, would approve the terms AS THEY WERE WHEN
    // WE LOOKED — so a terms change landing between the SELECT and the UPDATE would be approved
    // without anyone seeing it. Inside the statement the two are the same row at the same instant.
    const { rows } = await query(
      `UPDATE opportunity_proposals
          SET state = 'approved', approval_id = $3, approved_by = $4, approved_at = NOW(),
              commercial_approved_hash = commercial_terms_hash
        WHERE company_id = $1 AND id = $2 AND state IN ('draft','ready_for_approval')
        RETURNING *`,
      [req.ctx.companyId, req.params.id, approvalId, actorOf(req)]);
    if (!rows[0]) {
      return res.status(409).json({
        error: 'somebody else decided this proposal first', code: 'ALREADY',
        note: `approval ${approvalId} was recorded and is now unattached — it is kept, not deleted, `
          + 'because an approval a person really gave is a fact even when it lost a race.',
      });
    }
    await audit(req, {
      action: 'proposal.approved', opportunityId: p.opportunity_id,
      detail: { proposal_id: p.id, approval_id: approvalId },
    });
    return res.json({ proposal: rows[0], approval_id: approvalId });
  } catch (e) {
    if (e && e.message === 'NO_ACTIVE_OBJECTIVE') return noObjective(res, 'federal_proposal_approval');
    return schemaMissing(res, e) || constraintFell(res, e) || bad(res, e, 500);
  }
});

// ── SUPPLIER QUOTATIONS — STAGE 8 OF THE WORKFLOW ───────────────────────────
//
// Owner directive 2026-12-06 item 1 lists the chain stage by stage. Stage 8 is "Supplier
// quotation recording", and it did not exist: `commercial-terms` demanded a `supplier_quote_ref`
// and then accepted any non-empty string, so the reference named nothing checkable. These routes
// are the record the reference points at.
//
// `write` rather than `owner`: receiving and transcribing a supplier's price is procurement work.
// Approving a bid built on it is the owner's, and that gate has not moved.

// POST /federal/opportunities/:id/quotations — record one supplier quotation.
router.post('/federal/opportunities/:id/quotations', write, async (req, res) => {
  const b = req.body || {};
  try {
    const { rows: opp } = await query(
      `SELECT id FROM federal_opportunities WHERE company_id = $1 AND id = $2`,
      [req.ctx.companyId, req.params.id]);
    if (!opp[0]) return res.status(404).json({ error: 'no such opportunity for this company' });

    const candidate = {
      opportunity_id: req.params.id,
      supplier_name: b.supplier_name,
      supplier_contact: b.supplier_contact || null,
      quoted_at: b.quoted_at,
      currency: (b.currency || 'USD').toUpperCase(),
      unit_price: b.unit_price,
      unit_of_issue: b.unit_of_issue,
      quantity_quoted: b.quantity_quoted ?? null,
      freight: b.freight ?? null,
      duties: b.duties ?? null,
      packaging: b.packaging ?? null,
      incoterms: b.incoterms || null,
      lead_time_days: b.lead_time_days ?? null,
      evidence_kind: b.evidence_kind,
      evidence_ref: b.evidence_ref || null,
      is_test: b.is_test === true,
      notes: b.notes || null,
    };

    // The application says WHY; the CHECK constraints make the bad state unrepresentable even for
    // a caller that forgets to ask. Both, deliberately.
    const verdict = QE.canRecord(candidate, { today: isoDay(new Date()) });
    if (!verdict.ok) {
      return res.status(400).json({
        error: verdict.because, code: verdict.refused.toUpperCase(),
      });
    }

    const id = `${QE.REF_PREFIX}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const { rows } = await query(
      `INSERT INTO federal_supplier_quotations
         (id, company_id, opportunity_id, supplier_name, supplier_contact, quoted_at, recorded_by,
          currency, unit_price, unit_of_issue, quantity_quoted, freight, duties, packaging,
          incoterms, lead_time_days, evidence_kind, evidence_ref, is_test, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
       RETURNING *`,
      [id, req.ctx.companyId, req.params.id, String(candidate.supplier_name).trim(),
        candidate.supplier_contact, candidate.quoted_at, actorOf(req), candidate.currency,
        candidate.unit_price, String(candidate.unit_of_issue).trim(), candidate.quantity_quoted,
        candidate.freight, candidate.duties, candidate.packaging, candidate.incoterms,
        candidate.lead_time_days, candidate.evidence_kind, candidate.evidence_ref,
        candidate.is_test, candidate.notes]);

    await audit(req, {
      action: 'quotation.recorded', opportunityId: req.params.id,
      detail: { quotation_id: id, supplier: candidate.supplier_name, is_test: candidate.is_test },
    });
    return res.json({
      quotation: rows[0],
      reference: id,
      note: candidate.is_test
        ? 'LABELLED ISOLATED TEST EVIDENCE. It may carry the workflow end to end and can never '
          + 'carry an approval.'
        : 'reference this id as supplier_quote_ref on the proposal commercial terms',
    });
  } catch (e) { return schemaMissing(res, e) || constraintFell(res, e) || bad(res, e, 500); }
});

// GET /federal/opportunities/:id/quotations — what has been received, and what it can carry.
router.get('/federal/opportunities/:id/quotations', read, async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT * FROM federal_supplier_quotations
        WHERE company_id = $1 AND opportunity_id = $2
        ORDER BY quoted_at DESC, recorded_at DESC`,
      [req.ctx.companyId, req.params.id]);
    return res.json({
      quotations: rows.map((q) => {
        const bar = QE.canApproveOn(q);
        return { ...q, approval_grade: bar.ok, approval_note: bar.because };
      }),
    });
  } catch (e) { return schemaMissing(res, e) || bad(res, e, 500); }
});

// POST /federal/quotations/:id/verify — a person vouches for the transcription.
//
// Recording is transcription; verification is somebody saying they have read the document and it
// says what the row says. Kept separate because the two are done by different people at different
// times, and collapsing them would make the row self-certifying.
router.post('/federal/quotations/:id/verify', write, async (req, res) => {
  try {
    const { rows } = await query(
      `UPDATE federal_supplier_quotations
          SET verified_by = $3, verified_at = NOW()
        WHERE company_id = $1 AND id = $2 AND is_test = false
        RETURNING *`,
      [req.ctx.companyId, req.params.id, actorOf(req)]);
    if (!rows[0]) {
      const { rows: exists } = await query(
        `SELECT is_test FROM federal_supplier_quotations WHERE company_id = $1 AND id = $2`,
        [req.ctx.companyId, req.params.id]);
      if (exists[0] && exists[0].is_test) {
        return res.status(409).json({
          error: 'this is labelled isolated test evidence. There is no document to have read, so '
            + 'there is nothing to vouch for.',
          code: 'TEST_EVIDENCE',
        });
      }
      return res.status(404).json({ error: 'no such quotation for this company' });
    }
    await audit(req, {
      action: 'quotation.verified', opportunityId: rows[0].opportunity_id,
      detail: { quotation_id: rows[0].id },
    });
    return res.json({ quotation: rows[0] });
  } catch (e) { return schemaMissing(res, e) || constraintFell(res, e) || bad(res, e, 500); }
});

// ── POST /federal/proposals/:id/commercial-terms ────────────────────────────
//
// THE COMMERCIAL EVIDENCE: the proposed bid price, the landed-cost components, the supplier
// quotation it came from, and when that quotation was verified. Set here, hashed here, and bound to
// an approval when one is given.
//
// WHY THIS ROUTE HAS TO EXIST AT ALL. Before it, the only proposal routes were create, ready,
// approve and close — so there was nowhere to put a supplier quotation that arrives after assembly,
// which is when quotations actually arrive. The terms therefore travelled in the submission request
// instead, which is the defect this whole change exists to close.
//
// A MATERIAL CHANGE INVALIDATES THE APPROVAL. Not a warning, not a flag: the state goes back to
// `ready_for_approval` and the approval columns are cleared, so the next submission attempt refuses
// with NOT_APPROVED until a person approves the new terms. An approval is a decision about a
// specific commercial deal; changing the deal does not carry the decision across.
//
// `write` rather than `owner`: assembling commercial evidence is procurement work. APPROVING it is
// the owner's, and that gate has not moved.
router.post('/federal/proposals/:id/commercial-terms', write, async (req, res) => {
  const b = req.body || {};
  try {
    const { rows: found } = await query(
      `SELECT * FROM opportunity_proposals WHERE company_id = $1 AND id = $2`,
      [req.ctx.companyId, req.params.id]);
    const p = found[0];
    if (!p) return res.status(404).json({ error: 'no such proposal for this company' });

    if (['rejected', 'withdrawn'].includes(p.state)) {
      return res.status(409).json({
        error: `this proposal is ${p.state}`, code: 'CLOSED',
        because: 'a closed proposal is a record of what was decided. Assemble a new one rather than '
          + 'editing the commercial terms of a decision already taken.',
      });
    }

    const next = {
      currency: b.currency,
      bid_price: b.bid_price,
      landed_cost: b.landed_cost,
      supplier_quote_ref: b.supplier_quote_ref,
      supplier_quote_verified_at: b.supplier_quote_verified_at,
    };
    if (CT.isEmpty(next)) {
      return res.status(400).json({
        error: 'no commercial terms were supplied', code: 'NO_TERMS',
        expected: CT.MATERIAL,
        because: 'an empty body would clear the evidence rather than set it, and clearing it is not '
          + 'the same request as changing it.',
      });
    }

    // A supplier quotation reference is required, and this is the point of the route. A price and a
    // cost with no quotation behind them is a number somebody typed — the thing the standing
    // instruction against fabricated supplier evidence is about. WHICH quotation, and WHEN it was
    // verified, are what make the cost evidence rather than an estimate.
    const canon = CT.canonicalTerms(next);
    const missing = [];
    if (!canon.supplier_quote_ref) missing.push('supplier_quote_ref');
    if (!canon.supplier_quote_verified_at) missing.push('supplier_quote_verified_at');
    if (canon.bid_price === null || canon.bid_price <= 0) missing.push('bid_price');
    if (!canon.currency) missing.push('currency');
    if (missing.length) {
      return res.status(400).json({
        error: 'incomplete commercial terms', code: 'INCOMPLETE_TERMS', missing,
        because: 'a landed cost with no supplier quotation behind it is a number somebody typed. '
          + 'WHICH quotation and WHEN it was verified are what make it evidence.',
      });
    }

    // ── AND NOW THE REFERENCE IS RESOLVED, WHICH IT NEVER WAS ─────────────────
    //
    // The refusal above has been right since it was written and was enforced by a non-empty-string
    // test, so `supplier_quote_ref: 'Q-2026-001'` satisfied it whether or not such a quotation had
    // ever been received. A required field standing in for the evidence it names.
    //
    // Three states, and only one of them is evidence. A ref SHAPED like a record id that names
    // nothing is REFUSED rather than warned about: a plausible id is worse than no reference at
    // all, because it stops the next person asking the question. Free text is kept — a genuine
    // emailed quotation commonly arrives before anyone records it — but it cannot carry an
    // approval, and the response says so at the time the terms are set rather than at the gate.
    let quoteRow = null;
    if (canon.supplier_quote_ref && String(canon.supplier_quote_ref).startsWith(QE.REF_PREFIX)) {
      const { rows: q } = await query(
        `SELECT * FROM federal_supplier_quotations WHERE company_id = $1 AND id = $2`,
        [req.ctx.companyId, canon.supplier_quote_ref]);
      quoteRow = q[0] || null;
    }
    const refState = QE.classifyRef(canon.supplier_quote_ref, quoteRow);
    if (refState.state === 'names_nothing') {
      return res.status(400).json({
        error: refState.because, code: 'QUOTE_REF_NAMES_NOTHING',
        next_action: 'record the quotation at POST /federal/opportunities/:id/quotations',
      });
    }

    // ── A VERIFICATION CANNOT HAVE HAPPENED IN THE FUTURE ─────────────────────
    //
    // Owner directive 2026-12-05 item 6: "Verify that approved commercial terms reference GENUINE
    // supplier evidence and cannot be altered or bypassed at submission."
    //
    // The bypass half is handled at the submission route. This is the genuine half, and it had a
    // hole: `CT.instant()` accepts any parseable date, so `supplier_quote_verified_at` could be set
    // to next March. That is not a quotation someone has checked; it is a field satisfying a
    // required-field test. The presence of a timestamp standing in for a verification having
    // occurred — the same substitution this project keeps making.
    //
    // A FUTURE date is refused because it is falsifiable: nobody can have verified a quotation that
    // has not happened yet. An OLD date is NOT refused, because "too old" is a commercial judgement
    // and inventing a threshold here would be me deciding something that is yours — so the age is
    // reported instead, on every response, where an approver will see it.
    const verifiedAt = Date.parse(canon.supplier_quote_verified_at);
    const SKEW_MS = 5 * 60 * 1000;   // tolerate a client clock that is a few minutes ahead
    if (verifiedAt - Date.now() > SKEW_MS) {
      return res.status(400).json({
        error: 'the supplier quotation is verified in the future',
        code: 'VERIFIED_AT_IN_FUTURE',
        supplier_quote_verified_at: canon.supplier_quote_verified_at,
        now: new Date().toISOString(),
        because: 'nobody can have verified a quotation that has not happened yet, so this is a '
          + 'timestamp satisfying a required field rather than a verification that occurred. '
          + 'Record when the quotation was actually checked.',
      });
    }
    const verifiedAgeDays = Math.floor((Date.now() - verifiedAt) / 86400000);

    const changes = CT.materialChanges(p, next);
    const wasApproved = p.state === 'approved';
    const invalidates = wasApproved && changes.length > 0;

    // The landed cost is computed and reported back so the caller sees what their components add up
    // to, and whether the projection is positive, BEFORE asking anyone to approve it.
    const landed = LC.landedCost(canon.landed_cost, { currency: canon.currency });
    const projected = LC.projectedProfit({ bid_price: canon.bid_price, landed });
    const hash = CT.termsHash(next);

    // One statement. The state change, the approval clearing and the new hash land together, so
    // there is no instant at which the terms have moved and the approval still stands — which the
    // opportunity_proposals_commercial_terms_bound constraint would refuse anyway, correctly, but as
    // a 500 rather than as the behaviour.
    const { rows } = await query(
      `UPDATE opportunity_proposals
          SET currency = $3, bid_price = $4, landed_cost = $5,
              supplier_quote_ref = $6, supplier_quote_verified_at = $7,
              commercial_terms_hash = $8,
              state = CASE WHEN $9 THEN 'ready_for_approval' ELSE state END,
              approval_id = CASE WHEN $9 THEN NULL ELSE approval_id END,
              approved_by = CASE WHEN $9 THEN NULL ELSE approved_by END,
              approved_at = CASE WHEN $9 THEN NULL ELSE approved_at END,
              commercial_approved_hash = CASE WHEN $9 THEN NULL ELSE commercial_approved_hash END
        WHERE company_id = $1 AND id = $2
        RETURNING *`,
      [req.ctx.companyId, req.params.id, canon.currency, canon.bid_price,
        JSON.stringify(canon.landed_cost), canon.supplier_quote_ref,
        canon.supplier_quote_verified_at, hash, invalidates]);

    await audit(req, {
      action: invalidates ? 'proposal.commercial_terms_changed_approval_invalidated'
        : 'proposal.commercial_terms_set',
      opportunityId: p.opportunity_id,
      detail: {
        proposal_id: p.id,
        commercial_terms_hash: hash,
        material_changes: changes,
        approval_invalidated: invalidates,
        // The previous approval is named rather than merely dropped, so the record says WHICH
        // decision stopped applying and why.
        invalidated_approval_id: invalidates ? p.approval_id : null,
        projected_profitability: {
          basis: projected.basis,
          is_realized: projected.is_realized,
          bid_price: projected.bid_price,
          landed_total: projected.landed_total,
          projected_gross_profit: projected.projected_gross_profit,
          projected_margin: projected.projected_margin,
          status: projected.status,
          because: projected.because,
        },
      },
    });

    return res.json({
      proposal: rows[0],
      projected_profitability: projected,
      material_changes: changes,
      approval_invalidated: invalidates,
      // Reported, not judged. How stale a quotation may be before it stops being evidence is a
      // commercial decision; putting the number in front of the approver is not.
      supplier_quote: {
        ref: canon.supplier_quote_ref,
        verified_at: canon.supplier_quote_verified_at,
        verified_age_days: verifiedAgeDays,
      },
      note: invalidates
        ? `The commercial terms changed materially (${changes.join(', ')}), so approval `
          + `${p.approval_id} no longer applies and this proposal is back to ready_for_approval. `
          + 'A submission will refuse until somebody approves the new terms.'
        : 'Commercial terms recorded. An approval will bind to exactly these.',
    });
  } catch (e) { return schemaMissing(res, e) || constraintFell(res, e) || bad(res, e, 500); }
});

router.post('/federal/proposals/:id/close', write, async (req, res) => {
  const b = req.body || {};
  try {
    const reason = String(b.closed_reason || '').trim();
    if (!['rejected', 'withdrawn'].includes(b.state)) {
      return res.status(400).json({ error: "state must be 'rejected' or 'withdrawn'" });
    }
    if (!reason) return res.status(400).json({ error: 'closed_reason is required' });
    const { rows } = await query(
      `UPDATE opportunity_proposals SET state = $3, closed_reason = $4
        WHERE company_id = $1 AND id = $2 AND state IN ('draft','ready_for_approval')
        RETURNING *`, [req.ctx.companyId, req.params.id, b.state, reason]);
    if (!rows[0]) return res.status(409).json({ error: 'this proposal is not open' });
    await audit(req, {
      action: 'proposal.closed', opportunityId: rows[0].opportunity_id,
      detail: { proposal_id: req.params.id, state: b.state },
    });
    return res.json({ proposal: rows[0] });
  } catch (e) { return schemaMissing(res, e) || constraintFell(res, e) || bad(res, e, 500); }
});

// ════════════════════════════════════════════════════════════════════════════
// 5. SUBMISSION AND OUTCOME — RECORDED, NEVER PERFORMED
// ════════════════════════════════════════════════════════════════════════════
//
// READ THE VERB. This endpoint writes down that a PERSON submitted a bid. It does not submit one,
// there is no outbound HTTP client in this file, and prpa_submission_guard requires an active named
// human submitter at the database level.
//
// "The system submitted it" is the sentence this design exists to make impossible to write.

router.post('/federal/opportunities/:id/submissions', owner, async (req, res) => {
  const b = req.body || {};
  try {
    const { rows: found } = await query(
      `SELECT * FROM opportunity_proposals WHERE company_id = $1 AND id = $2 AND opportunity_id = $3`,
      [req.ctx.companyId, b.proposal_id, req.params.id]);
    const p = found[0];
    if (!p) {
      return res.status(404).json({ error: 'no such proposal for this opportunity and company' });
    }
    // ── THE COMMERCIAL EVIDENCE COMES FROM THE APPROVED PROPOSAL. FULL STOP. ──
    //
    // THIS USED TO READ THE REQUEST BODY: `bid_price: b.bid_price`, `landed: b.landed_cost`. The
    // comment that stood here explained why — "opportunity_proposals carries no cost or price
    // column, so the landed-cost components and the proposed bid price arrive in the request" — and
    // noted, correctly, that the PROFIT was never accepted from the caller, only the inputs.
    //
    // Refusing the profit while accepting the inputs is the wrong boundary. THE INPUTS ARE THE
    // EVIDENCE. A proposal approved on one price could be submitted on another: the approval record
    // would truthfully say approved, the submission record would truthfully say submitted, and no
    // column anywhere held a price for the two to disagree about.
    //
    // The terms now live on the proposal (schema v9) and their hash is captured at approval, so
    // this reads `p`, never `b`. A caller that still sends commercial values is REFUSED rather than
    // ignored: silently dropping them would let somebody believe for months that they had submitted
    // at the price they sent.
    const sentCommercial = CT.MATERIAL.filter((k) => b[k] !== undefined);
    if (sentCommercial.length) {
      return res.status(400).json({
        error: 'commercial terms may not be supplied at submission time',
        code: 'COMMERCIAL_TERMS_AT_SUBMISSION',
        supplied: sentCommercial,
        because: 'these are the evidence an approval rests on, so they belong to the proposal and '
          + 'are fixed when it is approved. Set them with '
          + 'POST /federal/proposals/:id/commercial-terms — which invalidates an existing approval '
          + 'if they change materially — then approve, then submit.',
      });
    }
    const projected = LC.projectedProfit({
      bid_price: p.bid_price,
      landed: LC.landedCost(p.landed_cost || {}, { currency: p.currency }),
    });
    const can = BID.canSubmit(p, {
      submittedBy: b.submitted_by || actorOf(req), method: b.method, projected,
    });
    if (!can.ok) return refuse(res, can);

    const id = newId('sub');
    const { rows } = await query(
      `INSERT INTO opportunity_submissions
         (id, company_id, opportunity_id, proposal_id, submitted_by, method,
          confirmation_reference, outcome)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'pending')
       RETURNING *`,
      [id, req.ctx.companyId, req.params.id, p.id, b.submitted_by || actorOf(req),
        b.method, b.confirmation_reference || null]);
    await audit(req, {
      action: 'submission.recorded', opportunityId: req.params.id,
      detail: {
        submission_id: id, proposal_id: p.id, method: b.method,
        // The projection this submission rested on, kept with it. `projected_` throughout and
        // is_realized: false, so no later reader can mistake it for money received.
        projected_profitability: {
          basis: projected.basis,
          is_realized: projected.is_realized,
          bid_price: projected.bid_price,
          landed_total: projected.landed_total,
          projected_gross_profit: projected.projected_gross_profit,
          projected_margin: projected.projected_margin,
          because: projected.because,
        },
      },
    });
    return res.status(201).json({
      submission: rows[0],
      note: 'RECORDED. This system did not transmit anything; it has written down that a person did.',
    });
  } catch (e) { return schemaMissing(res, e) || constraintFell(res, e) || bad(res, e, 500); }
});

// An outcome is recorded once, with an account. An award amount belongs only to a win — a number
// on a loss is a typo somebody later reads as revenue.
router.post('/federal/submissions/:id/outcome', owner, async (req, res) => {
  const b = req.body || {};
  try {
    const { rows: found } = await query(
      `SELECT * FROM opportunity_submissions WHERE company_id = $1 AND id = $2`,
      [req.ctx.companyId, req.params.id]);
    const s = found[0];
    if (!s) return res.status(404).json({ error: 'no such submission for this company' });

    const can = BID.canRecordOutcome(s, {
      outcome: b.outcome, actor: actorOf(req), awardAmountUsd: b.award_amount_usd,
    });
    if (!can.ok) return refuse(res, can);

    const { rows } = await query(
      `UPDATE opportunity_submissions
          SET outcome = $3, outcome_recorded_by = $4, outcome_recorded_at = NOW(),
              award_amount_usd = $5, outcome_notes = $6
        WHERE company_id = $1 AND id = $2 AND outcome = 'pending'
        RETURNING *`,
      [req.ctx.companyId, req.params.id, b.outcome, actorOf(req),
        b.award_amount_usd == null ? null : Number(b.award_amount_usd),
        b.outcome_notes || null]);
    if (!rows[0]) {
      return res.status(409).json({ error: 'an outcome was already recorded', code: 'ALREADY' });
    }
    await audit(req, {
      action: 'outcome.recorded', opportunityId: s.opportunity_id,
      detail: { submission_id: req.params.id, outcome: b.outcome },
    });
    return res.json({ submission: rows[0] });
  } catch (e) { return schemaMissing(res, e) || constraintFell(res, e) || bad(res, e, 500); }
});

// ════════════════════════════════════════════════════════════════════════════
// 6. THE PIPELINE BOARD
// ════════════════════════════════════════════════════════════════════════════
//
// One query per stage-bearing table and one pass of pure functions, so the board a person reads is
// computed from the same code as every gate above it. A second implementation for display is how a
// screen comes to disagree with what the buttons will actually allow.
router.get('/federal/pipeline', read, async (req, res) => {
  try {
    const cid = req.ctx.companyId;
    const [opps, tasks, props, subs, asses, quotes, reviews] = await Promise.all([
      // source_detail and source live on opportunity_import_batches, NOT on
      // federal_opportunities. Selecting them from the opportunity table returned HTTP 500 from
      // the deployed build on 2026-12-02 — `column "source_detail" does not exist` — and nothing
      // caught it because no test executes this SQL. The batch is LEFT JOINed because an
      // opportunity need not have come from an import batch, and a row with no batch is a live
      // notice rather than a hidden one.
      query(`SELECT o.id, o.title, o.solicitation_number, o.agency, o.notice_type,
                    o.response_deadline, o.deadline_confirmed_at, o.is_biddable,
                    b.source AS batch_source, b.source_detail
               FROM federal_opportunities o
          LEFT JOIN opportunity_import_batches b ON b.id = o.import_batch_id
              WHERE o.company_id = $1
              ORDER BY o.response_deadline NULLS LAST LIMIT 500`, [cid]),
      query(`SELECT opportunity_id, COUNT(*)::int n FROM opportunity_verification_tasks
              WHERE company_id = $1 AND state = 'open' GROUP BY opportunity_id`, [cid]),
      query(`SELECT * FROM opportunity_proposals WHERE company_id = $1`, [cid]),
      query(`SELECT * FROM opportunity_submissions WHERE company_id = $1`, [cid]),
      query(`SELECT DISTINCT opportunity_id, verdict, evidence_basis
               FROM opportunity_assessments WHERE company_id = $1`, [cid]),
      // ── "SUPPLIER QUOTATIONS REQUIRED" (owner directive 2026-12-06 item 5) ──
      //
      // Answerable only now that quotations are RECORDS rather than a free-text reference. The
      // question is not "has somebody typed a quote ref" but "is there a quotation this company
      // could actually price a bid from" — so test evidence and published prices are excluded
      // here by the same rule the approval bar uses, rather than by a second, drifting one.
      query(`SELECT opportunity_id,
                    COUNT(*)::int AS total,
                    COUNT(*) FILTER (
                      WHERE is_test = false
                        AND evidence_kind = ANY($2::text[])
                        AND verified_by IS NOT NULL
                    )::int AS approval_grade
               FROM federal_supplier_quotations
              WHERE company_id = $1
              GROUP BY opportunity_id`, [cid, QE.APPROVAL_GRADE_KINDS]),
      // The LATEST human decision per opportunity row. A recorded no-bid ends the row's journey
      // on this board (BID.stage), so nobody re-assesses a notice that was already ruled out.
      query(`SELECT DISTINCT ON (opportunity_id) opportunity_id, decision, rationale, source_url,
                    eligibility_restriction, assessed_on, decided_at, decided_by
               FROM opportunity_bid_reviews WHERE company_id = $1
              ORDER BY opportunity_id, decided_at DESC`, [cid]),
    ]);
    const byOpp = (rows) => rows.reduce((m, r) => {
      (m[r.opportunity_id] = m[r.opportunity_id] || []).push(r); return m;
    }, {});
    const taskN = tasks.rows.reduce((m, r) => { m[r.opportunity_id] = r.n; return m; }, {});
    const P = byOpp(props.rows); const S = byOpp(subs.rows); const A = byOpp(asses.rows);
    const R = reviews.rows.reduce((m, r) => { m[r.opportunity_id] = r; return m; }, {});

    const counts = {};
    const rows = opps.rows.map((o) => {
      const ctx = {
        assessed: !!A[o.id],
        openVerificationTasks: taskN[o.id] || 0,
        proposals: P[o.id] || [],
        submissions: S[o.id] || [],
        review: R[o.id] || null,
      };
      const st = BID.stage(ctx);
      counts[st.stage] = (counts[st.stage] || 0) + 1;
      return {
        ...o,
        stage: st.stage,
        because: st.because,
        next_action: st.next_action,
        open_verification_tasks: ctx.openVerificationTasks,
        review: ctx.review,
        // Surfaced on every row, because a fixture appearing on a live board is the thing the
        // owner asked to be made impossible, and the honest way to show it is to label it.
        evidence_basis: (A[o.id] && A[o.id][0] && A[o.id][0].evidence_basis) || null,
        // The AUTHORITATIVE marker is the batch's own source, which the database constrains
        // (opportunity_import_batches_fixture_is_labelled). The source_detail prefix is kept as a
        // second reading so a row labelled one way and not the other still shows as a fixture —
        // on this flag, a false positive is harmless and a false negative is the whole problem.
        is_fixture: o.batch_source === 'fixture'
          || String(o.source_detail || '').startsWith('FIXTURE:'),
      };
    });
    // A biddable opportunity with no approval-grade quotation cannot be priced, and that is the
    // single most actionable line on a procurement board: it names the work to do today. Reported
    // with the counts it rests on, so "0 of 2" reads differently from "0 of 0" — one means the
    // quotations received are not evidence, the other that nobody has asked a supplier yet.
    const Q = quotes.rows.reduce((m, r) => { m[r.opportunity_id] = r; return m; }, {});
    const quotationsRequired = opps.rows
      .filter((o) => o.is_biddable === true)
      .map((o) => ({
        opportunity_id: o.id,
        solicitation_number: o.solicitation_number,
        title: o.title,
        response_deadline: o.response_deadline,
        quotations_recorded: (Q[o.id] && Q[o.id].total) || 0,
        approval_grade_quotations: (Q[o.id] && Q[o.id].approval_grade) || 0,
      }))
      .filter((o) => o.approval_grade_quotations === 0);

    return res.json({
      as_of: new Date().toISOString(),
      counts,
      stages: ['discovered', 'verifying', 'assemblable', 'assembling', 'awaiting_approval',
        'approved', 'submitted', 'decided', 'no_bid'],
      opportunities: rows,
      supplier_quotations_required: quotationsRequired,
      supplier_quotations_note: quotationsRequired.length === 0
        ? undefined
        : `${quotationsRequired.length} biddable opportunity/ies have no supplier quotation that `
          + 'could price a bid. A recorded quotation that is labelled test evidence, or a published '
          + 'schedule price, is counted but is not approval grade: it tells us what the market pays '
          + 'rather than what we can buy at.',
    });
  } catch (e) { return schemaMissing(res, e) || bad(res, e, 500); }
});

// ── 19. THE EARLY-OPPORTUNITY WATCH LIST ────────────────────────────────────
//
// Owner directive 2026-12-02 item 5: "Add the early-opportunity watch list for sources sought and
// presolicitations using the existing schema. Keep them separate from biddable solicitations.
// Surface questions deadlines, document-access restrictions and approved-source requirements."
//
// SEPARATE BY CONSTRUCTION, NOT BY CONVENTION. The WHERE clause below reads `is_biddable = false`,
// and is_biddable is a GENERATED column whose definition excludes these notice types. A
// presolicitation cannot appear on the bid board however this query is later edited, because
// putting it there would mean writing a column the database computes.
//
// The three signals are DERIVED here rather than stored: no new column, no migration, and the
// evidence sentence travels with every one of them so a reader can overrule a derivation instead
// of inheriting it.
router.get('/federal/watch-list', read, async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT id, notice_id, solicitation_number, title, agency, notice_type, posted_date,
              response_deadline, source_url, description, naics_code, psc_code, set_aside
         FROM federal_opportunities
        WHERE company_id = $1
          AND is_current = TRUE
          AND is_biddable = FALSE
          AND notice_type = ANY($2)
        ORDER BY COALESCE(response_deadline, posted_date) ASC NULLS LAST
        LIMIT 200`,
      [req.ctx.companyId, EARLY.WATCH_TYPES]);

    const now = new Date();
    const items = rows.map((r) => {
      const signals = EARLY.earlySignals(r, { now });
      return {
        id: r.id,
        notice_id: r.notice_id,
        solicitation_number: r.solicitation_number,
        title: r.title,
        agency: r.agency,
        notice_type: r.notice_type,
        posted_date: r.posted_date,
        response_deadline: r.response_deadline,
        source_url: r.source_url,
        naics_code: r.naics_code,
        psc_code: r.psc_code,
        set_aside: r.set_aside,
        questions_deadline: signals.questions,
        document_access: signals.access,
        approved_sources: signals.approvedSources,
        blockers: signals.blockers,
      };
    });

    res.json({
      watch_types: EARLY.WATCH_TYPES,
      count: items.length,
      items,
      // On the response, because a reader arriving at an unfamiliar list needs to know what it is
      // for before the rows mean anything.
      note: 'These are NOT biddable. A presolicitation or sources-sought notice is the stage at '
        + 'which a qualification gap can still be raised with a contracting officer — on 2026-12-02, '
        + 'three of four assessed solicitations had such a predecessor whose window had already '
        + 'closed, DOE BSA478026 by ten weeks. Questions deadlines, document access and approved '
        + 'sources are DERIVED from the notice text and each carries the sentence it came from; '
        + 'treat a derivation as a prompt to read the notice, not as a finding.',
    });
  } catch (e) { return schemaMissing(res, e) || bad(res, e, 500); }
});

// ═══════════════════════════════════════════════════════════════════════════════════════════════
// FEDERAL RFQ LETTERS — owner directive 2026-12-06 (15:59) items 1 and 2
//
// "Implement persistent federal RFQ records using the existing authorization, signature and audit
//  mechanisms." · "Connect the federal RFQ approval queue to the existing dashboard. The INTEK
//  letter must be visible and actionable without being automatically sent."
//
// NOTHING HERE SENDS ANYTHING. There is no transport in this file — no SES client, no queue a
// scheduler drains, no outbound HTTP at all. `POST /record-sent` RECORDS that a human sent a
// letter, and it refuses unless the Director has approved that exact text and the recipient has
// been verified from a named authoritative source. The same distinction this router already draws
// for bid submission, enforced the same way.
// ═══════════════════════════════════════════════════════════════════════════════════════════════

// ── AN APPROVAL NEEDS A RUN, AND A DASHBOARD CLICK IS ONE ───────────────────
//
// FOUND BY THE ACCEPTANCE TEST, 2026-12-06. `office_approvals.run_id` is NOT NULL with a MATCH
// FULL foreign key to agent_runs(run_id, company_id), and all three approval call sites in this
// file passed `runId: null`. So every Director approval through the application returned
//
//     500 null value in column "run_id" of relation "office_approvals"
//
// That is not a new bug. It has been live in the capability-activation route and the PROPOSAL
// APPROVAL route since they shipped, and nothing caught it because the chain's stage-13 check
// exercises bid-workflow's `canApprove` — the pure decision function — and never reaches the
// route that records the approval. A gate on the rule, with nothing on the write.
//
// The fix is not to make run_id nullable. The column means "which run produced this decision",
// and a Director clicking approve in the dashboard IS a run — a human-triggered one. So one is
// opened for it, with a unique intent key, and the approval hangs off that. The alternative,
// inventing a sentinel run id, would satisfy the constraint while destroying what it records.
async function runForOwnerAction(req, actionKind) {
  // AND THEN A SECOND CONSTRAINT, FOUND THE SAME WAY. agent_runs carries
  //
  //   FOREIGN KEY (objective_id, company_id) REFERENCES objectives (id, company_id) MATCH FULL
  //
  // and MATCH FULL means both columns or neither. office_approvals.company_id is NOT NULL and its
  // own FK to agent_runs is also MATCH FULL, so the chain reads:
  //
  //   an approval needs a run → a company-scoped run needs an objective
  //   ⟹ EVERY APPROVAL REQUIRES AN ACTIVE OBJECTIVE FOR THAT COMPANY.
  //
  // That is a real design position, not an accident: approvals were built as something agent work
  // asks for, and agent work is objective-driven. A Director approving a supplier letter from the
  // dashboard has a company and no objective, so it does not fit.
  //
  // What this function will NOT do is attach the approval to whichever objective happens to exist.
  // A fabricated linkage would satisfy the constraint and record that a decision arose from work
  // it had nothing to do with. So an objective is RESOLVED, and when there is none the caller
  // refuses with the reason and the remedy instead of surfacing `violates foreign key constraint`.
  // Through the scoped accessor, not a query here. The kernel-accessor gate refused the direct
  // version and its reason is the right one: company scoping lives in one file because a
  // predicate written at the call site is a predicate somebody can forget.
  const rows = await SCOPE.activeObjectivesForApproval(req.ctx, { query });
  if (!rows.length) {
    const e = new Error('NO_ACTIVE_OBJECTIVE');
    e.ownerAction = true;
    throw e;
  }
  const objectiveId = rows[0].id;

  const ledger = require('../lib/run-ledger').ledger({ query });
  const created = await ledger.createRun({
    trigger: 'manual',
    triggerDetail: `dashboard: ${actionKind} by ${actorOf(req)}`,
    workflow: actionKind,
    agent: 'dashboard',
    product: 'internal',
    companyId: req.ctx.companyId,
    objectiveId,
    // Unique per click: two approvals of two different letters are two intents, and a shared key
    // would make uq_agent_runs_one_active decline the second.
    intentKey: `${actionKind}:${newId('act')}`,
  });
  return (created && (created.run_id || created.runId)) || null;
}

/** The refusal an approval route gives when no objective exists to hang the run on. */
function noObjective(res, actionKind) {
  return res.status(409).json({
    error: 'this approval cannot be recorded because no ACTIVE objective exists for this company. '
      + 'An approval is recorded against an agent run, and a company-scoped run must belong to an '
      + 'objective (agent_runs → objectives, MATCH FULL). Nothing is approved on a guess: the '
      + 'approval is not attached to an unrelated objective just to satisfy the constraint.',
    code: 'NO_ACTIVE_OBJECTIVE',
    action_kind: actionKind,
    remedy: 'create and activate one objective for this company — for example "ABIOZEN federal '
      + 'contracting" — then approve again. One row, and every approval route works.',
  });
}

/** One letter, scoped to the caller's company. Null rather than a throw when it is not theirs. */
async function letterOf(req, id) {
  const { rows } = await query(
    'SELECT * FROM federal_rfq_letters WHERE company_id = $1 AND id = $2',
    [req.ctx.companyId, id]);
  return rows[0] || null;
}

/** Append to the communication history. Same posture as audit(): reported, never fatal. */
async function letterEvent(req, letterId, kind, detail, opts) {
  const o = opts || {};
  try {
    await query(
      `INSERT INTO federal_rfq_letter_events
         (id, company_id, letter_id, kind, actor, direction, detail, quotation_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [newId('frle'), req.ctx.companyId, letterId, kind, actorOf(req),
        o.direction || 'internal', detail, o.quotationId || null]);
  } catch (e) {
    console.error(`[federal] RFQ EVENT WRITE FAILED letter=${letterId} kind=${kind}: ${e.message}`);
  }
}

// ── THE QUEUE (item 2) ──────────────────────────────────────────────────────────────────────────
//
// Replaces the stub that reported `available: false`. Grouped by what each letter is waiting on,
// because "not sent" covers four situations needing opposite actions and a flat list hides which
// rows are the owner's.
router.get('/federal/rfq-letters', read, async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT * FROM federal_rfq_letters WHERE company_id = $1
        ORDER BY prepared_at DESC, id`, [req.ctx.companyId]);
    const q = RFQG.approvalQueue(rows, { today: isoDay(new Date()) });
    return res.json({
      ...q,
      guidance: 'A letter approved but lacking a verified recipient is NOT waiting on you — '
        + 'approving it again changes nothing. It needs an address from an authoritative source.',
    });
  } catch (e) { return schemaMissing(res, e) || bad(res, e, 500); }
});

// One letter with its full communication history.
router.get('/federal/rfq-letters/:id', read, async (req, res) => {
  try {
    const letter = await letterOf(req, req.params.id);
    if (!letter) return res.status(404).json({ error: 'no such letter for this company' });
    const { rows: history } = await query(
      `SELECT * FROM federal_rfq_letter_events
        WHERE company_id = $1 AND letter_id = $2 ORDER BY occurred_at, id`,
      [req.ctx.companyId, req.params.id]);
    const contact = RFQG.classifyContact(letter);
    const send = RFQG.canSend(letter);
    return res.json({
      letter,
      history,
      contact_state: contact.state,
      contact_because: contact.because,
      waiting_on: RFQG.waitingOn(letter),
      sendable: send.ok,
      send_because: send.because,
      send_remedy: send.remedy,
    });
  } catch (e) { return schemaMissing(res, e) || bad(res, e, 500); }
});

// ── PREPARE ─────────────────────────────────────────────────────────────────────────────────────
//
// The signatory is RESOLVED, never supplied by the caller. procurement-rfq.js::resolveSignatory
// reads company_signatories and refuses when the principal is missing, inactive, ambiguous or
// out-of-company — so a letter cannot be prepared under a name somebody typed.
router.post('/federal/opportunities/:id/rfq-letters', write, async (req, res) => {
  const b = req.body || {};
  try {
    const { rows: opp } = await query(
      'SELECT id FROM federal_opportunities WHERE company_id = $1 AND id = $2',
      [req.ctx.companyId, req.params.id]);
    if (!opp[0]) return res.status(404).json({ error: 'no such opportunity for this company' });

    if (!b.supplier_name || !b.subject || !b.body) {
      return res.status(400).json({
        error: 'supplier_name, subject and body are all required — a letter with no text is a '
          + 'status row',
      });
    }

    const signatory = await PR.resolveSignatory(req.ctx.companyId, { query });
    if (!signatory) {
      return res.status(409).json({
        error: 'no authorized signatory could be resolved, so nothing can be prepared. A governed '
          + 'supplier letter goes out under an authorization or not at all.',
        code: 'NO_SIGNATORY',
      });
    }

    const id = newId('frl');
    const bodySha = sha256(b.body);
    const { rows } = await query(
      `INSERT INTO federal_rfq_letters
         (id, company_id, opportunity_id, supplier_name, supplier_cage, subject, body,
          body_sha256, asks_for, requirement_summary, signatory_id, prepared_by, is_test)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [id, req.ctx.companyId, req.params.id, b.supplier_name,
        // The CAGE is recorded only as stated. Owner item 5: do not reintroduce an unverified
        // attribution — absent is a fact, and an inferred CAGE is not.
        b.supplier_cage || null,
        b.subject, b.body, bodySha,
        Array.isArray(b.asks_for) ? b.asks_for : [],
        b.requirement_summary || null,
        // `authorization_id` is the company_signatories row — the AUTHORIZATION this letter goes
        // out under. `signatory.id` is the USER id, which is a different thing: a user can be
        // authorized, superseded and re-authorized, and the letter must record which
        // authorization was live when it was written.
        signatory.authorization_id, actorOf(req), b.is_test === true]);

    await letterEvent(req, id, 'prepared',
      `prepared under authorization ${signatory.authorization_id} (${signatory.name}, `
      + `${signatory.title})${b.is_test === true ? ' — LABELLED ISOLATED TEST EVIDENCE' : ''}`);
    await audit(req, {
      action: 'rfq.prepared', opportunityId: req.params.id,
      detail: { letter_id: id, supplier: b.supplier_name,
        signatory_id: signatory.authorization_id, is_test: b.is_test === true },
    });
    return res.status(201).json({
      letter: rows[0],
      // resolveSignatory returns {id: userId, name, title, email, authorization_id} — NOT the
      // signature_* column names. Reading signature_name off it produced "undefined / undefined"
      // in the response, which the acceptance run printed: a letter claiming a signatory and
      // naming nobody.
      signatory: {
        authorization_id: signatory.authorization_id,
        user_id: signatory.id,
        name: signatory.name,
        title: signatory.title,
        email: signatory.email,
      },
      note: 'DRAFT. Nothing is sent by preparing a letter. Submit it for approval when the text is '
        + 'final; the recipient address can be verified independently and in parallel.',
    });
  } catch (e) { return schemaMissing(res, e) || constraintFell(res, e) || bad(res, e, 500); }
});

// ── REVISE ──────────────────────────────────────────────────────────────────────────────────────
//
// A revision bumps the version and CLEARS any approval, because the approval was for different
// words. Done in one statement on the states that may be revised, so two editors cannot both read
// 'approved' and both proceed.
router.post('/federal/rfq-letters/:id/revise', write, async (req, res) => {
  const b = req.body || {};
  try {
    const letter = await letterOf(req, req.params.id);
    if (!letter) return res.status(404).json({ error: 'no such letter for this company' });
    if (letter.state === 'sent') {
      return res.status(409).json({
        error: 'this letter was sent. A sent letter is a record of what went out and is not edited '
          + '— prepare a follow-up instead.',
        code: 'ALREADY_SENT',
      });
    }
    if (!b.body || String(b.body).trim().length < 40) {
      return res.status(400).json({ error: 'body is required and must be a letter, not a line' });
    }
    const bodySha = sha256(b.body);
    const { rows } = await query(
      `UPDATE federal_rfq_letters
          SET body = $3, body_sha256 = $4, subject = COALESCE($5, subject),
              version = version + 1,
              state = 'draft',
              approval_id = NULL, approved_by = NULL, approved_at = NULL,
              approved_body_sha256 = NULL
        WHERE company_id = $1 AND id = $2
          AND state IN ('draft','ready_for_approval','approved')
        RETURNING *`,
      [req.ctx.companyId, req.params.id, b.body, bodySha, b.subject || null]);
    if (!rows[0]) {
      return res.status(409).json({ error: 'this letter is not in a revisable state', code: 'WRONG_STATE' });
    }

    await letterEvent(req, req.params.id, 'revised',
      `revised to version ${rows[0].version}${letter.approval_id
        ? ' — the previous approval fell away, because it was for different words' : ''}`);
    await audit(req, {
      action: 'rfq.revised', opportunityId: letter.opportunity_id,
      detail: { letter_id: letter.id, version: rows[0].version, cleared_approval: letter.approval_id || null },
    });
    return res.json({ letter: rows[0] });
  } catch (e) { return schemaMissing(res, e) || constraintFell(res, e) || bad(res, e, 500); }
});

// ── SUBMIT FOR APPROVAL ─────────────────────────────────────────────────────────────────────────
router.post('/federal/rfq-letters/:id/submit', write, async (req, res) => {
  try {
    const letter = await letterOf(req, req.params.id);
    if (!letter) return res.status(404).json({ error: 'no such letter for this company' });
    const v = RFQG.canSubmitForApproval(letter);
    if (!v.ok) return refuse(res, { because: v.because, code: v.code, next_action: v.remedy });

    const { rows } = await query(
      `UPDATE federal_rfq_letters SET state = 'ready_for_approval'
        WHERE company_id = $1 AND id = $2 AND state = 'draft' RETURNING *`,
      [req.ctx.companyId, req.params.id]);
    if (!rows[0]) return res.status(409).json({ error: 'somebody moved this letter first', code: 'ALREADY' });

    await letterEvent(req, letter.id, 'submitted_for_approval',
      `submitted for the Director's approval at version ${letter.version}`);
    await audit(req, {
      action: 'rfq.submitted', opportunityId: letter.opportunity_id,
      detail: { letter_id: letter.id, version: letter.version },
    });
    return res.json({ letter: rows[0], note: "in the Director's approval queue. Still not sent." });
  } catch (e) { return schemaMissing(res, e) || constraintFell(res, e) || bad(res, e, 500); }
});

// ── DIRECTOR APPROVAL ───────────────────────────────────────────────────────────────────────────
//
// `owner` (adminOnly), reusing office_approvals exactly as the proposal route does — one approval
// mechanism, not two. The caller must pass the body hash it read, so an approval cannot attach to
// text nobody reviewed.
router.post('/federal/rfq-letters/:id/approve', owner, async (req, res) => {
  const b = req.body || {};
  try {
    const letter = await letterOf(req, req.params.id);
    if (!letter) return res.status(404).json({ error: 'no such letter for this company' });

    const dry = RFQG.canApprove(letter, actorOf(req), { expectedBodySha: b.body_sha256 });
    if (!dry.ok) return refuse(res, { because: dry.because, code: dry.code, next_action: dry.remedy });

    const resolution = String(b.resolution || '').trim();
    if (!resolution) {
      return res.status(400).json({
        error: 'a decision with no recorded reason is not an audit trail — say why you approved it',
      });
    }

    const approvalId = newId('appr');
    await SCOPE.requestApproval(req.ctx, {
      id: approvalId,
      runId: await runForOwnerAction(req, 'federal_rfq_letter_approval'),
      actionKind: 'federal_rfq_letter_approval',
      actionPayload: {
        letter_id: letter.id, opportunity_id: letter.opportunity_id, supplier: letter.supplier_name,
      },
      reason: `approve federal supplier letter ${letter.id} to ${letter.supplier_name}`,
      ownerUserId: req.user && req.user.id,
    }, { query });
    const decided = await SCOPE.decideApproval(req.ctx, {
      id: approvalId, decision: 'approved', resolvedBy: actorOf(req), resolution,
    }, { query });
    if (!decided) return bad(res, new Error('the approval could not be recorded'), 500);

    // `approved_body_sha256 = body_sha256` is set FROM THE ROW'S OWN COLUMN inside the same
    // statement, never from a value this handler read a moment ago — a revision landing between
    // the SELECT and the UPDATE would otherwise be approved without anyone seeing it. The same
    // reasoning as opportunity_proposals.commercial_approved_hash.
    const { rows } = await query(
      `UPDATE federal_rfq_letters
          SET state = 'approved', approval_id = $3, approved_by = $4, approved_at = NOW(),
              approved_body_sha256 = body_sha256
        WHERE company_id = $1 AND id = $2 AND state = 'ready_for_approval'
        RETURNING *`,
      [req.ctx.companyId, req.params.id, approvalId, actorOf(req)]);
    if (!rows[0]) {
      return res.status(409).json({
        error: 'somebody else decided this letter first', code: 'ALREADY',
        note: `approval ${approvalId} was recorded and is now unattached — it is kept, not deleted, `
          + 'because an approval a person really gave is a fact even when it lost a race.',
      });
    }

    await letterEvent(req, letter.id, 'approved', `approved by ${actorOf(req)}: ${resolution}`);
    await audit(req, {
      action: 'rfq.approved', opportunityId: letter.opportunity_id,
      detail: { letter_id: letter.id, approval_id: approvalId, version: rows[0].version },
    });

    const send = RFQG.canSend(rows[0]);
    return res.json({
      letter: rows[0],
      approval_id: approvalId,
      sendable: send.ok,
      // Said on the response so the owner is not left believing approval was the last step.
      note: send.ok
        ? 'Approved and addressed to a verified contact. A person may now send it; nothing here does.'
        : `Approved, and NOT sendable: ${send.because}${send.remedy ? ` Remedy: ${send.remedy}.` : ''}`,
    });
  } catch (e) {
    if (e && e.message === 'NO_ACTIVE_OBJECTIVE') return noObjective(res, 'federal_rfq_letter_approval');
    return schemaMissing(res, e) || constraintFell(res, e) || bad(res, e, 500);
  }
});

// ── DIRECTOR REJECTION ──────────────────────────────────────────────────────────────────────────
router.post('/federal/rfq-letters/:id/reject', owner, async (req, res) => {
  const b = req.body || {};
  try {
    const reason = String(b.resolution || '').trim();
    if (!reason) return res.status(400).json({ error: 'a rejection needs a reason' });
    const { rows } = await query(
      `UPDATE federal_rfq_letters SET state = 'draft'
        WHERE company_id = $1 AND id = $2 AND state = 'ready_for_approval' RETURNING *`,
      [req.ctx.companyId, req.params.id]);
    if (!rows[0]) {
      return res.status(409).json({ error: 'this letter is not awaiting approval', code: 'WRONG_STATE' });
    }
    await letterEvent(req, req.params.id, 'rejected', `rejected by ${actorOf(req)}: ${reason}`);
    await audit(req, {
      action: 'rfq.rejected', opportunityId: rows[0].opportunity_id,
      detail: { letter_id: rows[0].id, reason },
    });
    return res.json({ letter: rows[0], note: 'returned to the author as a draft.' });
  } catch (e) { return schemaMissing(res, e) || constraintFell(res, e) || bad(res, e, 500); }
});

// ── VERIFY THE RECIPIENT ────────────────────────────────────────────────────────────────────────
//
// The four columns are written TOGETHER or not at all, and the source must be one this workflow
// recognises. An aggregator record, an inferred address or a pattern match is refused BY NAME —
// the refusal says which, rather than failing on a generic constraint.
router.post('/federal/rfq-letters/:id/verify-contact', write, async (req, res) => {
  const b = req.body || {};
  try {
    const email = String(b.recipient_email || '').trim();
    const source = String(b.contact_source || '').trim();
    if (!email || !source) {
      return res.status(400).json({
        error: 'recipient_email and contact_source are both required. An address with no recorded '
          + 'source is not a verified address.',
        recognised_sources: RFQG.VERIFYING_SOURCES,
      });
    }
    if (RFQG.REFUSED_SOURCES.includes(source)) {
      return res.status(409).json({
        error: `"${source}" is not verification. A lead-broker aggregator record, an inferred `
          + 'pattern or a guess cannot establish a supplier contact.',
        code: 'REFUSED_SOURCE',
        recognised_sources: RFQG.VERIFYING_SOURCES,
      });
    }
    if (!RFQG.VERIFYING_SOURCES.includes(source)) {
      return res.status(400).json({
        error: `"${source}" is not a source this workflow recognises as verification.`,
        code: 'UNKNOWN_SOURCE',
        recognised_sources: RFQG.VERIFYING_SOURCES,
      });
    }
    const { rows } = await query(
      `UPDATE federal_rfq_letters
          SET recipient_email = $3, contact_source = $4,
              contact_verified_at = NOW(), contact_verified_by = $5
        WHERE company_id = $1 AND id = $2 AND state <> 'sent' RETURNING *`,
      [req.ctx.companyId, req.params.id, email, source, actorOf(req)]);
    if (!rows[0]) return res.status(409).json({ error: 'no such unsent letter for this company' });

    await letterEvent(req, req.params.id, 'contact_verified',
      `recipient ${email} verified from ${source} by ${actorOf(req)}`);
    await audit(req, {
      action: 'rfq.contact_verified', opportunityId: rows[0].opportunity_id,
      detail: { letter_id: rows[0].id, contact_source: source },
    });
    const send = RFQG.canSend(rows[0]);
    return res.json({ letter: rows[0], sendable: send.ok, note: send.because });
  } catch (e) { return schemaMissing(res, e) || constraintFell(res, e) || bad(res, e, 500); }
});

// ── RECORD THAT A HUMAN SENT IT ─────────────────────────────────────────────────────────────────
//
// This does NOT send. It records. `owner` because recording an external communication on the
// company's behalf is the owner's act, and the database refuses the row unless an approval and a
// verified contact are both already on it.
router.post('/federal/rfq-letters/:id/record-sent', owner, async (req, res) => {
  try {
    const letter = await letterOf(req, req.params.id);
    if (!letter) return res.status(404).json({ error: 'no such letter for this company' });
    const v = RFQG.canSend(letter);
    if (!v.ok) return refuse(res, { because: v.because, code: v.code, next_action: v.remedy });

    const { rows } = await query(
      `UPDATE federal_rfq_letters
          SET state = 'sent', sent_at = NOW(), sent_by = $3
        WHERE company_id = $1 AND id = $2 AND state = 'approved' RETURNING *`,
      [req.ctx.companyId, req.params.id, actorOf(req)]);
    if (!rows[0]) return res.status(409).json({ error: 'somebody moved this letter first', code: 'ALREADY' });

    await letterEvent(req, letter.id, 'sent',
      `${actorOf(req)} recorded sending this letter to ${letter.recipient_email}`,
      { direction: 'outbound' });
    await audit(req, {
      action: 'rfq.sent', opportunityId: letter.opportunity_id,
      detail: { letter_id: letter.id, recipient: letter.recipient_email, approval_id: letter.approval_id },
    });
    return res.json({
      letter: rows[0],
      note: 'RECORDED, not transmitted. This endpoint has no transport — it writes down that you '
        + 'sent the letter yourself.',
    });
  } catch (e) { return schemaMissing(res, e) || constraintFell(res, e) || bad(res, e, 500); }
});

// ── RECORD A SUPPLIER RESPONSE ──────────────────────────────────────────────────────────────────
router.post('/federal/rfq-letters/:id/record-response', write, async (req, res) => {
  const b = req.body || {};
  try {
    const letter = await letterOf(req, req.params.id);
    if (!letter) return res.status(404).json({ error: 'no such letter for this company' });
    const detail = String(b.detail || '').trim();
    if (!detail) {
      return res.status(400).json({
        error: 'say what the supplier said — an event with no account of itself is a timestamp',
      });
    }
    // A quotation reference is optional and, when given, must resolve. Most replies carry none.
    if (b.quotation_id) {
      const { rows: q } = await query(
        'SELECT id FROM federal_supplier_quotations WHERE company_id = $1 AND id = $2',
        [req.ctx.companyId, b.quotation_id]);
      if (!q[0]) {
        return res.status(409).json({
          error: `quotation "${b.quotation_id}" names nothing on record`,
          code: 'QUOTE_REF_NAMES_NOTHING',
        });
      }
    }
    await letterEvent(req, letter.id, 'response_received', detail,
      { direction: 'inbound', quotationId: b.quotation_id || null });
    await audit(req, {
      action: 'rfq.response_recorded', opportunityId: letter.opportunity_id,
      detail: { letter_id: letter.id, quotation_id: b.quotation_id || null },
    });
    return res.json({ recorded: true, letter_id: letter.id });
  } catch (e) { return schemaMissing(res, e) || constraintFell(res, e) || bad(res, e, 500); }
});

module.exports = router;

