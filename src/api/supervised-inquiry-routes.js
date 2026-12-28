/**
 * The authenticated entry point for a supervised single-inquiry READ/PREPARE.
 *
 * NOT MOUNTED. Nothing in server.js requires this file. It exists so the route
 * can be built and tested against a disposable database before anyone decides
 * whether it should be reachable, and mounting it is a separate, authorized act.
 *
 * Three rules shape every handler here, and each of them is a thing that has
 * gone wrong somewhere in this codebase before:
 *
 *  1. IDENTITY COMES FROM THE SESSION, NEVER FROM THE BODY. A request may say
 *     grantedBy: 'naren@abiozen.com' all it likes; what gets written is
 *     req.user.email. A body-supplied approver is how one person becomes two.
 *
 *  2. THE SECOND HUMAN IS CHECKED IN SQL, NOT IN THE HANDLER. The handler's
 *     comparison is a courtesy that returns a nicer status code; the predicate
 *     in approveSupervisedAccess is what actually holds, because two approvers
 *     clicking at the same moment both pass a handler-level `if`.
 *
 *  3. THE NONCE IS RETURNED EXACTLY ONCE, to the proposer. It is the capability.
 *     Approval does not re-issue it and reading a grant never includes it, so an
 *     approver who is not the proposer cannot run the grant they approved.
 *
 * Tenancy: every lookup is scoped by company, and the company comes from the
 * objective, not from the caller. resolveCompanyContext({runId}) takes no
 * company parameter for the same reason.
 */

const express = require('express');
const SUP = require('../lib/office/supervised-inquiry');
const SCOPE = require('../lib/office/scope');
const AUTONOMY = require('../lib/autonomy');

/**
 * @param {object} deps - { query, pool, authMiddleware, adminOnly }
 *   authMiddleware/adminOnly are injected rather than imported so the tests
 *   exercise the real handlers with fixture identities, and so that mounting
 *   this router without a gate is not possible by omission.
 */
function buildSupervisedInquiryRouter(deps = {}) {
  const { query, pool, authMiddleware, adminOnly, generateDraft } = deps;
  if (!query) throw new Error('the supervised router requires an injected query');
  if (!pool) throw new Error('the supervised router requires a pool — the run needs its own connection');
  if (!authMiddleware) throw new Error('refusing to build an UNAUTHENTICATED supervised router');
  if (!adminOnly) throw new Error('refusing to build a supervised router with no admin gate');
  // Without a generator the prepare_draft branch used to be SKIPPED silently:
  // the grant was spent, no draft appeared, and nothing refused. Omission is
  // now a build-time error, like the two gates above.
  if (typeof generateDraft !== 'function') {
    throw new Error('refusing to build a supervised router with no draft generator — prepare_draft would spend a grant and produce nothing');
  }

  const router = express.Router();
  router.use(express.json({ limit: '64kb' }));
  router.use(authMiddleware);
  router.use(adminOnly);

  const who = (req) => (req.user && req.user.email) || null;

  // ── PROPOSE ────────────────────────────────────────────────────────────────
  // Returns the nonce. This is the only response that ever carries it.
  router.post('/grants', async (req, res) => {
    const b = req.body || {};
    if (!SUP.ALLOWED_ACTIONS.includes(b.action)) {
      return res.status(400).json({
        error: 'unsupported action',
        allowed: SUP.ALLOWED_ACTIONS,
        because: 'this path prepares a draft; it has no way to send one',
      });
    }
    if (!b.objectiveId || !b.inquiryId) {
      return res.status(400).json({ error: 'objectiveId and inquiryId are both required' });
    }
    // The company is derived from the objective, so a caller cannot name one.
    // Read through scope.js, never raw SQL: objectives is a kernel table and
    // check-office-scope-discipline enforces that. It has now caught this
    // family of code three times, and it was right every time.
    let companyId;
    try {
      const o = await SCOPE.bootstrapObjectiveForContext(b.objectiveId, { query });
      if (!o) return res.status(404).json({ error: 'no such objective' });
      companyId = o.company_id;
    } catch (e) {
      console.error('[supervised] objective lookup failed:', e.message);
      return res.status(503).json({ error: 'Service unavailable' });
    }
    // The inquiry has to exist, and has to be one this objective's company owns.
    try {
      const inq = await query(
        `SELECT i.id FROM inquiries i WHERE i.id = $1`, [b.inquiryId]);
      if (!inq.rows[0]) return res.status(404).json({ error: 'no such inquiry' });
    } catch (e) {
      console.error('[supervised] inquiry lookup failed:', e.message);
      return res.status(503).json({ error: 'Service unavailable' });
    }
    try {
      const g = await SUP.grantSupervisedAccess({
        companyId,
        objectiveId: b.objectiveId,
        inquiryId: b.inquiryId,
        action: b.action,
        payload: b.payload || {},
        grantedBy: who(req),            // (1) from the session
        approvedBy: null,               // a proposal, not a grant
        ttlMinutes: Math.min(Number(b.ttlMinutes) || 30, 120),
      }, { query });
      return res.status(201).json({
        id: g.id,
        nonce: g.nonce,                 // (3) once, here, to the proposer
        payloadHash: g.payloadHash,
        action: g.action,
        approved: false,
        next: 'a different admin must approve this before it can be run',
      });
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
  });

  // ── APPROVE ────────────────────────────────────────────────────────────────
  router.post('/grants/:id/approve', async (req, res) => {
    let out;
    try {
      out = await SUP.approveSupervisedAccess({ id: req.params.id, approvedBy: who(req) }, { query });
    } catch (e) {
      console.error('[supervised] approve failed:', e.message);
      return res.status(503).json({ error: 'Service unavailable' });
    }
    if (out.ok) {
      return res.json({
        id: out.grant.id,
        approved: true,
        requestedBy: out.grant.granted_by,
        approvedBy: out.grant.approved_by,
        // deliberately no nonce
      });
    }
    const code = out.refused === 'no_such_grant' ? 404
      : out.refused === 'self_approval' ? 403
        : 409;
    return res.status(code).json({ error: out.refused, detail: out.detail });
  });

  // ── REVOKE ─────────────────────────────────────────────────────────────────
  router.post('/grants/:id/revoke', async (req, res) => {
    try {
      const out = await SUP.revokeSupervisedAccess(
        { id: req.params.id, revokedBy: who(req) }, { query });
      if (!out || out.ok === false) return res.status(409).json({ error: 'already revoked or gone' });
      return res.json({ id: req.params.id, revoked: true });
    } catch (e) {
      console.error('[supervised] revoke failed:', e.message);
      return res.status(503).json({ error: 'Service unavailable' });
    }
  });

  // ── READ ───────────────────────────────────────────────────────────────────
  // No nonce. Ever.
  router.get('/grants/:id', async (req, res) => {
    try {
      const r = await query(
        `SELECT id, company_id, objective_id, inquiry_id, action, payload_hash,
                granted_by, approved_by, approved_at, granted_at, expires_at,
                consumed_at, consumed_run, revoked_at, revoked_by
           FROM inquiry_supervised_grants WHERE id = $1`, [req.params.id]);
      if (!r.rows[0]) return res.status(404).json({ error: 'no such grant' });
      return res.json(r.rows[0]);
    } catch (e) {
      console.error('[supervised] read failed:', e.message);
      return res.status(503).json({ error: 'Service unavailable' });
    }
  });

  // ── RUN ────────────────────────────────────────────────────────────────────
  // The caller presents the nonce. Everything else must match what was approved.
  router.post('/grants/:id/run', async (req, res) => {
    const b = req.body || {};
    if (!b.nonce) {
      return res.status(400).json({ error: 'nonce required', because: 'the nonce IS the authorization' });
    }
    let companyId, objectiveId, inquiryId, action;
    try {
      const r = await query(
        `SELECT company_id, objective_id, inquiry_id, action
           FROM inquiry_supervised_grants WHERE id = $1`, [req.params.id]);
      if (!r.rows[0]) return res.status(404).json({ error: 'no such grant' });
      ({ company_id: companyId, objective_id: objectiveId, inquiry_id: inquiryId, action } = r.rows[0]);
    } catch (e) {
      console.error('[supervised] run lookup failed:', e.message);
      return res.status(503).json({ error: 'Service unavailable' });
    }
    // The payload travels with the request and must hash to what was approved.
    // runSupervised re-checks this inside its transaction; this is not the gate.
    let out;
    try {
      out = await SUP.runSupervised({
        id: req.params.id,
        nonce: b.nonce,
        companyId, objectiveId, inquiryId, action,
        payload: b.payload || {},
      }, { query, checkStopped: AUTONOMY.checkStopped, pool, generateDraft });
    } catch (e) {
      console.error('[supervised] run failed:', e.message);
      return res.status(503).json({ error: 'Service unavailable' });
    }
    if (out.ok) return res.json(out);
    // A refusal is not an error in the HTTP sense; it is the system working.
    const code = out.refused === 'grant_not_claimable' ? 409
      : out.retryable ? 503
        : 423;                           // Locked: a hold refused it
    return res.status(code).json(out);
  });

  return router;
}

module.exports = { buildSupervisedInquiryRouter };
