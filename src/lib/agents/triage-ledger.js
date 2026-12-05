// ── INQUIRY TRIAGE: DURABLE IDEMPOTENCY AND A SINGLE-RUNNER LEASE ─────────────
//
// Why this exists (4 Dec 2026, docs/AI_COST_AUDIT_2026-12-04.md): the only guard against triaging a
// message twice was "does it carry one of our Gmail labels". A message the guard cannot see — a
// draft the job itself wrote, a label removed by a human, a label call that failed after the draft
// was created — was triaged again on every 15-minute run. The query fix stops the self-loop; this
// ledger makes the property structural: a Gmail message id is drafted at most once, ever, whatever
// Gmail's labels say.
//
//   claim(messageId)   → true only for the run that FIRST claims the message, or a bounded retry of
//                        a message whose earlier attempt failed before any draft existed
//   mark(id, status)   → records how far the message got; 'drafted' is terminal
//   acquireLease()     → one triage run at a time; a crashed run's lease expires, it is not held
//                        for ever
//
// FAIL CLOSED. If the ledger cannot be written, the caller does not classify or draft. A run that
// cannot record what it did must not do it: that is exactly the failure that produced 2,300
// duplicate drafts a day.
//
// ROLLBACK: DROP TABLE inquiry_triage_claims; DROP TABLE job_leases;  (the job then relies on the
// query exclusion and labels alone, which is the pre-4-Dec behaviour plus the query fix.)

'use strict';

const MAX_ATTEMPTS = 3;
const LEASE_NAME = 'inquiry-triage';

const DDL = `
  CREATE TABLE IF NOT EXISTS inquiry_triage_claims (
    message_id  TEXT PRIMARY KEY,
    thread_id   TEXT,
    status      TEXT NOT NULL CHECK (status IN ('claimed','retry','labelled','drafted','no_draft')),
    category    TEXT,
    attempts    INTEGER NOT NULL DEFAULT 1,
    reason      TEXT,
    claimed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE IF NOT EXISTS job_leases (
    name        TEXT PRIMARY KEY,
    holder      TEXT NOT NULL,
    expires_at  TIMESTAMPTZ NOT NULL
  );
  -- FENCING (requirements C8). Every acquisition takes the next value of one sequence, so tokens only
  -- grow. Every claim and status write must present a token that is still the live, unexpired lease;
  -- a worker that stalled past its lease (GC pause, network partition) is refused, not raced.
  CREATE SEQUENCE IF NOT EXISTS job_lease_tokens;
  ALTER TABLE job_leases ADD COLUMN IF NOT EXISTS token BIGINT;
  ALTER TABLE inquiry_triage_claims ADD COLUMN IF NOT EXISTS lease_token BIGINT;
  -- RECONCILIATION EVIDENCE (C9): the Gmail draft id when known, and how the final state was reached.
  ALTER TABLE inquiry_triage_claims ADD COLUMN IF NOT EXISTS draft_id TEXT;
  ALTER TABLE inquiry_triage_claims ADD COLUMN IF NOT EXISTS reconciled_at TIMESTAMPTZ;
`;

// The lease named by the last parameter is still held by THIS token and has not expired.
// A NULL token never passes: there is no unfenced write path.
const LIVE_LEASE = `EXISTS (SELECT 1 FROM job_leases l
  WHERE l.name = $5 AND l.token = $4::bigint AND l.expires_at > NOW())`;
const LIVE_LEASE_5 = `EXISTS (SELECT 1 FROM job_leases l
  WHERE l.name = $7 AND l.token = $5::bigint AND l.expires_at > NOW())`;

let _query = null;
function q(deps) {
  if (deps && deps.query) return deps.query;
  if (!_query) _query = require('../db').query;
  return _query;
}

/**
 * Claim a message. Atomic in Postgres: a fresh insert wins; an existing row is re-claimed only when
 * its last attempt failed before a draft existed ('retry') and fewer than MAX_ATTEMPTS were made.
 * 'claimed' (in progress or crashed mid-way), 'labelled', 'drafted' and 'no_draft' are never
 * re-claimed — a crash after the draft was created must not produce a second draft.
 */
async function claim(messageId, threadId, deps = {}, token = null) {
  const r = await q(deps)(
    `INSERT INTO inquiry_triage_claims (message_id, thread_id, status, lease_token)
       SELECT $1, $2, 'claimed', $4
        WHERE ${LIVE_LEASE}
     ON CONFLICT (message_id) DO UPDATE
       SET status = 'claimed', attempts = inquiry_triage_claims.attempts + 1, updated_at = NOW(),
           lease_token = EXCLUDED.lease_token
       WHERE inquiry_triage_claims.status = 'retry' AND inquiry_triage_claims.attempts < $3
     RETURNING message_id`,
    [messageId, threadId || null, MAX_ATTEMPTS, token, LEASE_NAME]);
  return r.rows.length === 1;
}

/**
 * Re-claim a message that is ALREADY LABELLED only when the ledger itself holds it as 'retry'
 * (a reconciled crash before its draft existed). A labelled message with no ledger row — triaged
 * before the ledger existed — is never re-claimed, so it can never be drafted twice.
 */
async function reclaimRetry(messageId, deps = {}, token = null) {
  const r = await q(deps)(
    `UPDATE inquiry_triage_claims
        SET status = 'claimed', attempts = attempts + 1, updated_at = NOW(), lease_token = $2::bigint
      WHERE message_id = $1 AND status = 'retry' AND attempts < $3
        AND EXISTS (SELECT 1 FROM job_leases l WHERE l.name = $4 AND l.token = $2::bigint AND l.expires_at > NOW())
      RETURNING message_id`,
    [messageId, token, MAX_ATTEMPTS, LEASE_NAME]);
  return r.rows.length === 1;
}

class FencedOut extends Error {
  constructor(what) { super(`fenced out: ${what} — this worker's lease is no longer the live one`); this.code = 'FENCED_OUT'; }
}

async function mark(messageId, status, { category = null, reason = null, draftId = null } = {}, deps = {}, token = null) {
  const r = await q(deps)(
    `UPDATE inquiry_triage_claims
        SET status = $2, category = COALESCE($3, category), reason = $4, updated_at = NOW(),
            draft_id = COALESCE($6, draft_id)
      WHERE message_id = $1 AND lease_token = $5::bigint AND ${LIVE_LEASE_5}`,
    [messageId, status, category, reason, token, draftId, LEASE_NAME]);
  if (r.rowCount !== 1) throw new FencedOut(`mark ${messageId} ${status}`);
}

/** One runner at a time. Returns a release function, or null if another run holds a live lease. */
async function acquireLease(holder, { minutes = 12 } = {}, deps = {}) {
  const r = await q(deps)(
    `INSERT INTO job_leases (name, holder, expires_at, token)
       VALUES ($1, $2, NOW() + ($3 || ' minutes')::interval, nextval('job_lease_tokens'))
     ON CONFLICT (name) DO UPDATE SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at,
       token = EXCLUDED.token
       WHERE job_leases.expires_at < NOW()
     RETURNING holder, token`,
    [LEASE_NAME, holder, String(minutes)]);
  if (r.rows.length !== 1) return null;
  const token = Number(r.rows[0].token);
  const release = async () => {
    try {
      await q(deps)('DELETE FROM job_leases WHERE name = $1 AND holder = $2 AND token = $3', [LEASE_NAME, holder, token]);
    } catch (e) {
      // The lease expires by itself; failing to release early only delays the next run.
      console.warn(`[TRIAGE] lease release failed (expires on its own): ${e.message}`);
    }
  };
  release.token = token;          // the fencing token every write of this run must present
  return release;
}

/**
 * EXTERNAL SIDE-EFFECT RECONCILIATION (requirements C9).
 *
 * A claim left in 'claimed' or 'labelled' by a run whose lease has since expired is AMBIGUOUS: the
 * worker may have crashed before creating the Gmail draft, or after Gmail created it but before
 * mark('drafted') landed. Gmail has no idempotency keys, so the draft call cannot be made
 * exactly-once; instead the ledger asks Gmail what actually happened:
 *
 *   a draft exists in the thread, created after the claim  -> 'drafted' (reconciled, never redrafted)
 *   no such draft                                           -> 'retry'   (bounded by MAX_ATTEMPTS)
 *   Gmail cannot be read                                    -> left as is (unknown is never "not done")
 *
 * RESIDUAL UNCERTAINTY, stated rather than hidden: a draft request still in flight when the check
 * runs could land after it. Reconciliation therefore only touches claims whose lease (12 min) has
 * EXPIRED, which is far longer than the draft call's own timeout; it narrows the window, it does not
 * make it zero. A duplicate in that window is one extra draft in a thread a human reads, and the
 * anomaly guard (triage-anomaly.js) bounds any repetition.
 */
async function reconcileAmbiguous({ findDraftInThread, token, olderThanMinutes = 12, limit = 50 }, deps = {}) {
  const out = { checked: 0, drafted: 0, retry: 0, unknown: 0 };
  const rows = (await q(deps)(
    `SELECT message_id, thread_id, claimed_at, updated_at FROM inquiry_triage_claims
      WHERE status IN ('claimed', 'labelled') AND updated_at < NOW() - ($1 || ' minutes')::interval
      ORDER BY updated_at LIMIT $2`,
    [String(olderThanMinutes), limit])).rows;
  for (const r of rows) {
    out.checked += 1;
    let found;
    try { found = await findDraftInThread(r.thread_id, new Date(r.claimed_at).getTime()); } catch (_) { out.unknown += 1; continue; }
    const status = found ? 'drafted' : 'retry';
    const u = await q(deps)(
      `UPDATE inquiry_triage_claims
          SET status = $2, draft_id = COALESCE($3, draft_id), reconciled_at = NOW(), updated_at = NOW(),
              reason = $4, lease_token = $5::bigint
        WHERE message_id = $1 AND status IN ('claimed', 'labelled')
          AND updated_at < NOW() - ($6 || ' minutes')::interval
          AND EXISTS (SELECT 1 FROM job_leases l WHERE l.name = $7 AND l.token = $5::bigint AND l.expires_at > NOW())`,
      [r.message_id, status, found || null, found ? 'reconciled: draft found in thread' : 'reconciled: no draft found',
        token, String(olderThanMinutes), LEASE_NAME]);
    if (u.rowCount !== 1) {
      // Either this worker lost the lease (stop), or the row moved on since it was read (skip).
      const held = await q(deps)(`SELECT 1 FROM job_leases WHERE name = $1 AND token = $2::bigint AND expires_at > NOW()`, [LEASE_NAME, token]);
      if (held.rows.length !== 1) throw new FencedOut(`reconcile ${r.message_id}`);
      out.changed = (out.changed || 0) + 1;
      continue;
    }
    out[status] += 1;
  }
  return out;
}

/**
 * The tables come from the migrator (src/lib/migrate-all.js, ENG-003). At runtime this only CHECKS
 * they exist; if they do not, it tries to create them once (the role may still hold DDL during the
 * ENG-003 transition) and, if that is refused, throws — and the caller triages nothing. A restricted
 * application role therefore fails CLOSED with a message that names the fix, never open.
 */
async function ensureSchema(deps = {}) {
  const r = await q(deps)(
    `SELECT to_regclass('public.inquiry_triage_claims') IS NOT NULL AS claims,
            to_regclass('public.job_leases') IS NOT NULL AS leases`);
  const row = r.rows[0] || {};
  if (row.claims && row.leases) return;
  try {
    await q(deps)(DDL);
  } catch (e) {
    throw new Error(`triage tables missing and the application role cannot create them (${e.message}); run: node scripts/migrate.js`);
  }
}

module.exports = { claim, reclaimRetry, mark, acquireLease, ensureSchema, reconcileAmbiguous, FencedOut, DDL, MAX_ATTEMPTS, LEASE_NAME };
