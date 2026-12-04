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
`;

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
async function claim(messageId, threadId, deps = {}) {
  const r = await q(deps)(
    `INSERT INTO inquiry_triage_claims (message_id, thread_id, status)
       VALUES ($1, $2, 'claimed')
     ON CONFLICT (message_id) DO UPDATE
       SET status = 'claimed', attempts = inquiry_triage_claims.attempts + 1, updated_at = NOW()
       WHERE inquiry_triage_claims.status = 'retry' AND inquiry_triage_claims.attempts < $3
     RETURNING message_id`,
    [messageId, threadId || null, MAX_ATTEMPTS]);
  return r.rows.length === 1;
}

async function mark(messageId, status, { category = null, reason = null } = {}, deps = {}) {
  await q(deps)(
    `UPDATE inquiry_triage_claims
        SET status = $2, category = COALESCE($3, category), reason = $4, updated_at = NOW()
      WHERE message_id = $1`,
    [messageId, status, category, reason]);
}

/** One runner at a time. Returns a release function, or null if another run holds a live lease. */
async function acquireLease(holder, { minutes = 12 } = {}, deps = {}) {
  const r = await q(deps)(
    `INSERT INTO job_leases (name, holder, expires_at) VALUES ($1, $2, NOW() + ($3 || ' minutes')::interval)
     ON CONFLICT (name) DO UPDATE SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at
       WHERE job_leases.expires_at < NOW()
     RETURNING holder`,
    [LEASE_NAME, holder, String(minutes)]);
  if (r.rows.length !== 1) return null;
  return async () => {
    try {
      await q(deps)('DELETE FROM job_leases WHERE name = $1 AND holder = $2', [LEASE_NAME, holder]);
    } catch (e) {
      // The lease expires by itself; failing to release early only delays the next run.
      console.warn(`[TRIAGE] lease release failed (expires on its own): ${e.message}`);
    }
  };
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

module.exports = { claim, mark, acquireLease, ensureSchema, DDL, MAX_ATTEMPTS, LEASE_NAME };
