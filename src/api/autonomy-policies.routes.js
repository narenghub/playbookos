'use strict';
// ── THE FOUNDER'S POLICY SURFACE ─────────────────────────────────────────────
//
//   GET  /api/autonomy/policies            review
//   GET  /api/autonomy/policies/:id        one policy, with its usage and enactment approval
//   POST /api/autonomy/policies/:id/enact  enact   — authenticated, admin only
//   POST /api/autonomy/policies/:id/pause  pause   — reversible
//   POST /api/autonomy/policies/:id/resume resume
//   POST /api/autonomy/policies/:id/revoke revoke  — terminal
//   POST /api/autonomy/halt                stop every policy decision, immediately
//   POST /api/autonomy/release-halt        lift that stop
//
// Directive 2026-12-09 (Phase B) §2: "Provide a simple authenticated founder interface to review,
// enact, pause and revoke operating policies. The founder should not need to execute command-line
// scripts for routine policy management."
//
// ── WHY THIS IS NOT IMPERSONATION, WHERE A SCRIPT WOULD HAVE BEEN ────────────
//
// Enacting a policy records a human's decision. Running that from a script on my side would be
// recording the founder's decision for him, which the standing instruction forbids: "use the
// authorized application workflow instead." Here the actor is `req.user` — the authenticated
// session of whoever is holding the browser — and `enactPolicy` re-checks that person against
// `users` at write time anyway. The decision is made by the person who made it.
//
// ── WHAT THIS ROUTE DOES NOT DO ──────────────────────────────────────────────
//
// It does not approve the enactment. A policy becomes enactable only once an approval of kind
// `autonomy.policy.enact` has been APPROVED through the existing approvals route, and that
// approval's frozen payload must carry this policy's id and the sha256 of its exact terms. So the
// authority still flows through the one approval system, and this surface only spends it. A GET
// reports exactly which step a policy is waiting on, because "cannot enact" with no reason is how
// an operator ends up looking for the wrong thing.
//
// `halt` writes to the EXISTING kill switch (`autonomy.stop`) rather than inventing a second
// mechanism — scope `agent=autonomy-policy`, which K8 registration makes a key that matches
// something. Any applicable stop already beats every policy, so this is a control surface over the
// existing authority, not a new one.

const express = require('express');
const { query } = require('../lib/db');
const { authMiddleware, adminOnly } = require('../lib/core');
const { resolveCompanyForReadSession } = require('../lib/office/context');
const SCOPE = require('../lib/office/scope');
const POLICY = require('../lib/office/autonomy-policy');
const autonomy = require('../lib/autonomy');

const router = express.Router();

const HALT_SCOPE = Object.freeze({ scope_type: 'agent', scope_key: 'autonomy-policy' });

async function ctxFor(req) {
  return resolveCompanyForReadSession({ userId: req.user && req.user.id }, { query });
}

function actorOf(req) {
  return (req.user && (req.user.id || req.user.email)) || null;
}

// Why a policy is not usable right now, from the row and its approval alone. Reported for an
// ACTIVE policy too, because one that has quietly expired or lost its enactor is exactly the one
// a reader must not assume is working.
async function readiness(ctx, p) {
  const blocking = [];
  const now = Date.now();

  if (p.status === 'pending') {
    let ap = null;
    try { ap = await SCOPE.approvalForReview(ctx, `ap-enact-${p.id}`, { query }); } catch (_) { ap = null; }
    if (!ap) {
      blocking.push({ code: 'no_enactment_approval',
        detail: 'nothing has been prepared for you to approve; run the proposal step first' });
    } else if (ap.status !== 'approved') {
      blocking.push({ code: 'enactment_approval_' + ap.status,
        detail: `approve ${ap.id} first — it states the exact terms, and its payload is frozen, so `
          + 'what you read is what gets enforced',
        approval_id: ap.id, approval_status: ap.status });
    } else if ((ap.action_payload || {}).terms_digest !== POLICY.digestOfRow(p)) {
      blocking.push({ code: 'approved_terms_differ',
        detail: 'the approved terms are not the terms now stored; re-propose and re-approve',
        approval_id: ap.id });
    } else {
      blocking.push({ code: 'ready_to_enact', detail: 'approved and bound; enacting is one click',
        approval_id: ap.id });
    }
  }

  if (p.status === 'revoked') blocking.push({ code: 'revoked', detail: 'terminal; a new proposal and approval are required' });
  if (p.status === 'paused') blocking.push({ code: 'paused', detail: 'reversible; resume to restore it' });

  if (POLICY.digestOfRow(p) !== p.terms_digest) {
    blocking.push({ code: 'terms_digest_mismatch',
      detail: 'the stored terms and the stored digest disagree, so this policy authorizes nothing' });
  }
  if (p.expires_at) {
    const exp = Date.parse(p.expires_at instanceof Date ? p.expires_at.toISOString() : p.expires_at);
    if (!Number.isFinite(exp)) blocking.push({ code: 'expiry_unreadable', detail: 'the expiry cannot be parsed' });
    else if (now >= exp) blocking.push({ code: 'expired', detail: `expired ${new Date(exp).toISOString()}` });
  }
  if (p.status === 'active' || p.status === 'paused') {
    // The same authority check the runtime makes, surfaced so a departed enactor is visible here
    // rather than discovered as a silent refusal.
    let u = null;
    try {
      u = (await query(
        `SELECT is_active, role FROM users WHERE LOWER(email) = LOWER($1) OR id = $1 ORDER BY is_active DESC LIMIT 1`,
        [p.enacted_by]
      )).rows[0];
    } catch (_) { u = null; }
    if (!u) blocking.push({ code: 'enactor_unknown', detail: `${p.enacted_by} is not a known user` });
    else if (Number(u.is_active) !== 1) {
      blocking.push({ code: 'enactor_inactive',
        detail: `${p.enacted_by} is no longer active, so this policy has gone inert` });
    } else if (!POLICY.ENACTOR_ROLES.includes(String(u.role || '').toLowerCase())) {
      blocking.push({ code: 'enactor_role_revoked', detail: `${p.enacted_by} no longer holds an enacting role` });
    }
  }
  return blocking;
}

// Report every active stop, not only the two scopes this route happens to set.
//
// THE DEFECT THIS FIXES. This function watched exactly `agent:autonomy-policy`
// and `global`. Production holds neither: its 15 stops are 2 agent (neither of
// them autonomy-policy), 2 capability, 1 company and 10 workflow, with no
// global row at all. So the readiness surface reported nothing blocking while
// a company stop was refusing work — 413 recorded refusals on company:abiozen
// alone. ENFORCEMENT was never affected; matchStop reads the table directly.
// This was a reporting defect, and a reporting defect on a kill switch is the
// one thing this surface must not have.
//
// A stop keys a company by SLUG, while a read session carries the company ID,
// so the slug is resolved before comparing.
async function haltState(companyId) {
  try {
    const stops = await autonomy.listStops({ deps: { query } });
    const all = stops || [];
    const hit = all.find((s) => s.scope_type === HALT_SCOPE.scope_type && s.scope_key === HALT_SCOPE.scope_key);
    const global = all.find((s) => s.scope_type === 'global');

    let slug = null;
    if (companyId) {
      try {
        slug = (await query('SELECT slug FROM companies WHERE id = $1', [companyId])).rows[0]?.slug || null;
      } catch { slug = null; }
    }
    const companyStop = slug ? all.find((s) => s.scope_type === 'company' && s.scope_key === slug) : null;

    return {
      policy_decisions_halted: !!hit,
      halt_reason: hit ? hit.reason : null,
      global_stop: !!global,
      global_stop_reason: global ? global.reason : null,
      company_slug: slug,
      // null means NOT EVALUATED (no company in scope), which is not the same
      // as false. Reporting "no stop" for a question nobody asked is the same
      // bug class this function is fixing.
      company_stop: companyId && slug ? !!companyStop : null,
      company_stop_reason: companyStop ? companyStop.reason : null,
      active_stop_count: all.length,
      active_stop_scopes: all.map((s) => (s.scope_key ? `${s.scope_type}:${s.scope_key}` : s.scope_type)),
    };
  } catch (e) {
    // Unknown kill state is reported as unknown. Reporting "not halted" because the read failed
    // would be the one lie this surface must never tell.
    return { policy_decisions_halted: null, halt_reason: null, error: e.message };
  }
}

router.get('/autonomy/policies', authMiddleware, adminOnly, async (req, res) => {
  try {
    const ctx = await ctxFor(req);
    const rows = await POLICY.listPolicies(ctx, {}, { query });
    const out = [];
    for (const p of rows) {
      out.push({
        id: p.id,
        version: p.version,
        title: p.reason,
        status: p.status,
        action_kinds: p.action_kinds,
        agents: p.agents,
        bounds: p.bounds,
        expires_at: p.expires_at,
        terms_digest: p.terms_digest,
        enacted_by: p.enacted_by,
        enacted_at: p.enacted_at,
        enactment_approval_id: p.approval_id,
        revoked_by: p.revoked_by,
        revoked_at: p.revoked_at,
        revoke_reason: p.revoke_reason,
        usage: await POLICY.usageFor(ctx, p.id, {}, { query }),
        blocking: await readiness(ctx, p),
      });
    }
    res.json({ company_id: ctx.companyId, autonomy: await haltState(ctx.companyId), policies: out });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/autonomy/policies/:id', authMiddleware, adminOnly, async (req, res) => {
  try {
    const ctx = await ctxFor(req);
    const rows = await POLICY.listPolicies(ctx, {}, { query });
    const p = rows.find((r) => r.id === req.params.id);
    if (!p) return res.status(404).json({ error: 'no such policy for this company' });

    let events = [];
    try {
      events = (await query(
        `SELECT at, outcome, reason, actor, approval_id, action_kind FROM office_autonomy_policy_events
          WHERE company_id=$1 AND policy_id=$2 ORDER BY at DESC LIMIT 50`,
        [ctx.companyId, p.id]
      )).rows;
    } catch (_) { events = []; }

    res.json({
      policy: p,
      usage: await POLICY.usageFor(ctx, p.id, {}, { query }),
      blocking: await readiness(ctx, p),
      autonomy: await haltState(ctx.companyId),
      recent_decisions: events,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/autonomy/policies/:id/enact', authMiddleware, adminOnly, async (req, res) => {
  try {
    const ctx = await ctxFor(req);
    const r = await POLICY.enactPolicy(ctx, {
      policyId: req.params.id,
      approvalId: (req.body && req.body.approval_id) || `ap-enact-${req.params.id}`,
      actorUserId: actorOf(req),
    }, { query });
    if (!r.enacted) return res.status(409).json(r);
    res.json(r);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// A reason is required on every state change, for the same reason autonomy.stop demands one:
// "incident reconstruction is the entire point of the field".
function reasonOf(req) {
  const s = String((req.body && req.body.reason) || '').trim();
  return s.length >= 10 ? s : null;
}

for (const [verb, fn, key] of [
  ['pause', 'pausePolicy', 'paused'],
  ['resume', 'resumePolicy', 'resumed'],
  ['revoke', 'revokePolicy', 'revoked'],
]) {
  router.post(`/autonomy/policies/:id/${verb}`, authMiddleware, adminOnly, async (req, res) => {
    const reason = reasonOf(req);
    if (!reason) {
      return res.status(400).json({ error: `a reason of at least 10 characters is required to ${verb} a policy` });
    }
    try {
      const ctx = await ctxFor(req);
      const r = await POLICY[fn](ctx, { policyId: req.params.id, actorUserId: actorOf(req), reason }, { query });
      if (!r[key]) return res.status(409).json(r);
      res.json(r);
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });
}

// ── THE EMERGENCY CONTROL ────────────────────────────────────────────────────
//
// Writes the existing kill switch. Not a new mechanism and not overridable by any policy: stops
// are additive and there is no ALLOW row type, so this cannot be out-raced or narrowed.
router.post('/autonomy/halt', authMiddleware, adminOnly, async (req, res) => {
  const reason = reasonOf(req);
  if (!reason) return res.status(400).json({ error: 'a reason of at least 10 characters is required to halt autonomy' });
  try {
    // stop() REPORTS a validation refusal rather than throwing: `{ ok: false, error }`. Treating
    // the returned object as success would tell the founder autonomy was halted when it was not —
    // the one lie this surface must never tell.
    const r = await autonomy.stop({
      scope_type: HALT_SCOPE.scope_type, scope_key: HALT_SCOPE.scope_key,
      reason, actor: actorOf(req),
    }, { deps: { query } });
    if (r && r.ok === false) return res.status(400).json({ halted: false, error: r.error });
    res.json({ halted: true, scope: HALT_SCOPE, result: r, autonomy: await haltState() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/autonomy/release-halt', authMiddleware, adminOnly, async (req, res) => {
  const reason = reasonOf(req);
  if (!reason) return res.status(400).json({ error: 'a reason of at least 10 characters is required to lift a halt' });
  try {
    const r = await autonomy.resume({
      scope_type: HALT_SCOPE.scope_type, scope_key: HALT_SCOPE.scope_key,
      reason, actor: actorOf(req),
    }, { deps: { query } });
    if (r && r.ok === false) return res.status(400).json({ released: false, error: r.error });
    res.json({ released: true, removed: r && r.removed, scope: HALT_SCOPE, autonomy: await haltState() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
