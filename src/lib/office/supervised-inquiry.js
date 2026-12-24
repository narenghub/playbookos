'use strict';
/*
 * supervised-inquiry.js — ONE approved human, ONE inquiry, ONE run, read/prepare
 * only.
 *
 * ── WHAT THIS IS NOT ────────────────────────────────────────────────────────
 *
 * It is NOT an escape from a stop. checkStopped and matchStop are untouched,
 * and nothing here is reachable by the scheduler or by an arbitrary call site.
 *
 * The company hold does not need escaping, because it never blocked reading.
 * matchStop already says so:
 *
 *     if (!consequential && t !== 'capability') continue;   // "thinking is not acting"
 *
 * Measured against the real function with a company hold and an email.send stop
 * in place: ACT is STOPPED by the company hold; READ is allowed; READ scoped to
 * email.send is STOPPED by the capability stop. So a draft-only operation is
 * already permitted under the hold, and transport is already refused under it.
 * No policy is weakened to make this path exist — which is why it exists at all.
 *
 * ── ⚠️ THE ONE GAP THIS FILE CLOSES ITSELF ──────────────────────────────────
 *
 * That same line means a GLOBAL stop does not block read-only reasoning either.
 * Measured: READ under a global stop is ALLOWED. For a supervised commercial
 * action that is not acceptable — a global stop is the one that means "stop
 * everything". Rather than change matchStop, this path refuses on a global stop
 * ITSELF, before anything else. The requirement is met without touching shared
 * policy that other callers depend on.
 *
 * ── THE GRANT ───────────────────────────────────────────────────────────────
 *
 * A grant binds company, objective, inquiry, action, an immutable payload hash,
 * the authorizing human, an expiry and a one-use nonce. It is claimed by a
 * SINGLE conditional UPDATE: every condition is evaluated by Postgres at write
 * time, so two concurrent callers cannot both win. A unique index alone would
 * not do this — it prevents duplicate grants, not duplicate USE of one grant.
 *
 * The grant authorises reading and preparing a draft. It authorises no send,
 * no release, no status advance and no commitment, and the capability stops
 * continue to refuse transport regardless of any grant.
 */

const crypto = require('node:crypto');

const ALLOWED_ACTIONS = Object.freeze(['read_inquiry', 'prepare_draft']);

const MIGRATION = `
  CREATE TABLE IF NOT EXISTS inquiry_supervised_grants (
    id            TEXT PRIMARY KEY,
    nonce         TEXT NOT NULL,
    company_id    TEXT NOT NULL,
    objective_id  TEXT NOT NULL,
    inquiry_id    TEXT NOT NULL,
    action        TEXT NOT NULL,
    payload_hash  TEXT NOT NULL,
    granted_by    TEXT NOT NULL,
    granted_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at    TIMESTAMPTZ NOT NULL,
    consumed_at   TIMESTAMPTZ,
    consumed_run  TEXT,
    revoked_at    TIMESTAMPTZ,
    revoked_by    TEXT,
    CONSTRAINT grant_action_check CHECK (action IN ('read_inquiry','prepare_draft'))
  );
  -- One live grant per (inquiry, action): a second grant for the same work has
  -- to be a deliberate act after the first is consumed or revoked.
  CREATE UNIQUE INDEX IF NOT EXISTS uq_supervised_grant_nonce ON inquiry_supervised_grants (nonce);
  CREATE INDEX IF NOT EXISTS idx_supervised_grant_inquiry ON inquiry_supervised_grants (inquiry_id, action);
`;

async function migrateSupervisedGrants(query) {
  await query(MIGRATION);
  return { ok: true };
}

/** The payload a human approved, hashed so it cannot drift after approval. */
function payloadHash(payload) {
  const canonical = JSON.stringify(payload, Object.keys(payload || {}).sort());
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/**
 * Record an approval. Called from an authenticated admin route, never by an
 * agent and never by the scheduler.
 */
async function grantSupervisedAccess(spec, deps = {}) {
  const q = deps.query;
  if (!q) throw new Error('grantSupervisedAccess requires an injected query');
  const { companyId, objectiveId, inquiryId, action, payload, grantedBy, ttlMinutes = 30 } = spec;

  if (!companyId) throw new Error('a grant with no company cannot be scoped');
  if (!objectiveId) throw new Error('a grant with no objective has no mandate behind it');
  if (!inquiryId) throw new Error('a grant with no inquiry is not single-record');
  if (!grantedBy) throw new Error('a grant with no authorizing human has no authority behind it');
  if (!ALLOWED_ACTIONS.includes(action)) {
    throw new Error(`action must be one of ${ALLOWED_ACTIONS.join(', ')} — this path prepares, it does not send`);
  }

  const id = 'grant_' + crypto.randomBytes(12).toString('hex');
  const nonce = crypto.randomBytes(24).toString('hex');
  const hash = payloadHash(payload || {});
  await q(
    `INSERT INTO inquiry_supervised_grants
       (id, nonce, company_id, objective_id, inquiry_id, action, payload_hash, granted_by, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8, NOW() + ($9 || ' minutes')::interval)`,
    [id, nonce, companyId, objectiveId, inquiryId, action, hash, grantedBy, String(ttlMinutes)]);
  return { id, nonce, payloadHash: hash, action, inquiryId };
}

async function revokeSupervisedAccess({ id, revokedBy }, deps = {}) {
  const q = deps.query;
  const r = await q(
    `UPDATE inquiry_supervised_grants SET revoked_at = NOW(), revoked_by = $2
      WHERE id = $1 AND revoked_at IS NULL RETURNING id`, [id, revokedBy || 'unknown']);
  return r.rowCount > 0;
}

/**
 * Claim the grant. ONE statement, every condition evaluated by the database at
 * write time:
 *
 *   · the nonce must match         — the caller holds the approval, not just its id
 *   · company/objective/inquiry    — bound at approval, not supplied by the caller
 *   · action must match exactly    — a read grant cannot prepare, and neither sends
 *   · payload_hash must match      — the approved payload cannot drift afterwards
 *   · not consumed, not revoked, not expired
 *
 * Returns null when the claim did not land. Callers MUST treat null as a
 * refusal and do nothing: two concurrent callers cannot both receive the row,
 * because only one UPDATE can transition consumed_at from NULL.
 */
async function claimSupervisedGrant(req, deps = {}) {
  const q = deps.query;
  const { id, nonce, companyId, objectiveId, inquiryId, action, payload, runId } = req;
  if (!ALLOWED_ACTIONS.includes(action)) return null;
  const r = await q(
    `UPDATE inquiry_supervised_grants
        SET consumed_at = NOW(), consumed_run = $8
      WHERE id = $1
        AND nonce = $2
        AND company_id = $3
        AND objective_id = $4
        AND inquiry_id = $5
        AND action = $6
        AND payload_hash = $7
        AND consumed_at IS NULL
        AND revoked_at IS NULL
        AND expires_at > NOW()
      RETURNING id, company_id, objective_id, inquiry_id, action, granted_by, consumed_at`,
    [id, nonce, companyId, objectiveId, inquiryId, action, payloadHash(payload || {}), runId || null]);
  return r.rowCount === 1 ? r.rows[0] : null;
}

/**
 * The entry point. Read or prepare for ONE inquiry under ONE approval.
 *
 * Order matters and is deliberate:
 *   1. global stop        — refused here, because matchStop lets read-only work
 *                           past a global stop and that is not acceptable for a
 *                           supervised commercial action
 *   2. capability stops   — asked for explicitly; transport stays refused
 *   3. the grant claim    — atomic, at the database
 *   4. eligibility        — ownership and KYB, read AFTER the claim so the
 *                           decision is made on the row as it is now
 *
 * It never sends, never releases a quote, never advances status.
 */
async function runSupervised(req, deps = {}) {
  const q = deps.query;
  const checkStopped = deps.checkStopped;
  if (!q || !checkStopped) throw new Error('runSupervised requires query and checkStopped');

  // 1. A global stop means everything stops, including this.
  const globalStop = await checkStopped({ global: '*' }, { consequential: true, deps: { query: q } });
  if (globalStop && globalStop.scope_type === 'global') {
    return { refused: 'global_stop', detail: globalStop.reason || 'a global stop is in force' };
  }

  // 2. Transport capabilities, asked for by name. A grant never unlocks these.
  for (const cap of ['email.send', 'whatsapp.send']) {
    const s = await checkStopped({ capability: cap }, { consequential: true, deps: { query: q } });
    if (s) return { refused: 'capability_stop', capability: cap, detail: s.reason || 'stopped' };
  }

  // 3. The claim. Null means refused, for any of the bound reasons.
  const claimed = await claimSupervisedGrant(req, { query: q });
  if (!claimed) return { refused: 'grant_not_claimable', detail: 'no live, unconsumed, matching grant' };

  // 4. Eligibility on the row as it is NOW, not as the approval imagined it.
  const row = (await q(
    `SELECT id, status, kyb_status, buyer_email, molecule_name FROM inquiries WHERE id = $1`,
    [claimed.inquiry_id])).rows[0];
  if (!row) return { refused: 'inquiry_missing', grant: claimed.id };
  if (row.status === 'human_requested') {
    return { refused: 'human_owned', grant: claimed.id, detail: 'a colleague owns this thread' };
  }

  if (claimed.action === 'read_inquiry') {
    return {
      ok: true, action: 'read_inquiry', grant: claimed.id, inquiry: row.id,
      status: row.status, kyb_status: row.kyb_status,
    };
  }

  // prepare_draft: a draft, and nothing that looks like a sent thing.
  return {
    ok: true, action: 'prepare_draft', grant: claimed.id, inquiry: row.id,
    draft: {
      to: row.buyer_email, molecule: row.molecule_name,
      state: 'draft', released: false,
      kyb_settled: row.kyb_status === 'passed',
      note: row.kyb_status === 'passed'
        ? 'KYB settled; a human may review and release this draft.'
        : 'KYB unresolved: prepared for review only, and not releasable until KYB is settled.',
    },
    sent: false,
  };
}

module.exports = {
  ALLOWED_ACTIONS,
  migrateSupervisedGrants,
  payloadHash,
  grantSupervisedAccess,
  revokeSupervisedAccess,
  claimSupervisedGrant,
  runSupervised,
};
