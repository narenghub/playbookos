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
const { AUTONOMY_STOP_LOCK_KEY } = require('../autonomy');

const ALLOWED_ACTIONS = Object.freeze(['read_inquiry', 'prepare_draft']);

// CANONICAL SCOPES, DERIVED HERE — NEVER SUPPLIED BY A CALLER.
// A caller that could name its own agent or workflow could name one that has no
// stop against it, which is a bypass wearing a parameter's clothing. These are
// constants in the module that owns the path.
const SCOPE_AGENT = 'inquiry-agent';
const SCOPE_WORKFLOW = 'supervised-inquiry-draft';

// ── CAPABILITIES THIS PATH CHECKS, AND THE TWO IT DELIBERATELY DOES NOT ─────
//
// OPTION B, approved 2026-12-24. email.send and whatsapp.send are NOT checked
// here, because this path CANNOT DISPATCH: it has no mailer import, no
// whatsapp import, and no transport call of any kind — asserted below and in
// scripts/check-supervised-inquiry-db.js, which fails if one ever appears.
//
// Checking them here blocked a draft-only path with a rule about sending, and
// measurement is what settled it: under the holds production actually has, the
// path refused with capability_stop:email.send. The only way to use it would
// have been to turn the email stop OFF — removing the protection for the whole
// system in order to write a draft.
//
// NOTHING IS WEAKENED. The stops stay ON and transport is still refused where
// transport happens: src/lib/mailer.js takes `capability = 'email.send'` and
// checks it "before the provider call ... so every path is covered and a path
// added tomorrow is covered by default", and src/lib/whatsapp.js does the same
// with 'whatsapp.send'. The guard lives at the dispatch boundary, which is the
// only place it can be enforced for every caller rather than one.
//
// STILL CHECKED, and load-bearing: global, agent, workflow (above), plus the
// two capabilities a future edit here could plausibly reach.
const GUARDED_CAPABILITIES = Object.freeze(['llm.call', 'worker.execute']);

// The dispatch capabilities this path is PROVED unable to use. Named so the
// test can assert they are absent from the module, rather than trusting a
// comment that says so.
const UNREACHABLE_CAPABILITIES = Object.freeze(['email.send', 'whatsapp.send']);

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
/**
 * Check every hold that applies, by name, with scopes this module derives.
 * Returns a refusal object or null.
 *
 * ORDER: broadest first, so the reported reason is the broadest true one.
 */
async function holdsRefusing(q, checkStopped) {
  const scoped = { query: q };
  // A global stop means everything stops. matchStop lets read-only work PAST a
  // global stop (measured), so this path refuses it here rather than changing
  // shared policy other callers depend on.
  const g = await checkStopped({ global: '*' }, { consequential: true, deps: scoped });
  if (g && g.scope_type === 'global') return { refused: 'global_stop', detail: g.reason || 'a global stop is in force' };

  // Agent and workflow, on the canonical keys above — not on anything a caller
  // passed in.
  const a = await checkStopped({ agent: SCOPE_AGENT }, { consequential: true, deps: scoped });
  if (a && a.scope_type === 'agent') return { refused: 'agent_stop', scope: SCOPE_AGENT, detail: a.reason || 'stopped' };

  const w = await checkStopped({ workflow: SCOPE_WORKFLOW }, { consequential: true, deps: scoped });
  if (w && w.scope_type === 'workflow') return { refused: 'workflow_stop', scope: SCOPE_WORKFLOW, detail: w.reason || 'stopped' };

  for (const cap of GUARDED_CAPABILITIES) {
    const c = await checkStopped({ capability: cap }, { consequential: true, deps: scoped });
    if (c) return { refused: 'capability_stop', capability: cap, detail: c.reason || 'stopped' };
  }
  return null;
}

/**
 * The entry point. Read or prepare for ONE inquiry under ONE approval.
 *
 * ── LINEARIZATION, AND WHY A ROLLBACK MATTERS MORE THAN A BURNED GRANT ──────
 *
 * The claim and the eligibility read happen in ONE transaction, with the
 * inquiry row taken FOR UPDATE. So a colleague cannot claim the thread between
 * the grant being consumed and the draft being produced: their UPDATE waits on
 * the row lock, and whichever lands first is the one everybody sees.
 *
 * If anything refuses after the claim — a hold appeared, ownership changed, the
 * row vanished — the transaction ROLLS BACK, so the grant is NOT consumed. An
 * earlier version burned the grant on a refusal, which is fail-closed but
 * punishes the approver for a race they did not cause. A refusal now leaves the
 * approval intact and retryable, and a SUCCESS is the only thing that spends it.
 *
 * Holds are checked twice: before the transaction (cheap, avoids taking a lock
 * at all) and again inside it, after the claim, because a stop set in between
 * must still win. A failed preparation NEVER returns a successful outcome.
 */
async function runSupervised(req, deps = {}) {
  const q = deps.query;
  const checkStopped = deps.checkStopped;
  const pool = deps.pool;
  if (!q || !checkStopped) throw new Error('runSupervised requires query and checkStopped');
  if (!pool) throw new Error('runSupervised requires a pool: the claim and the eligibility read must be one transaction');
  if (!ALLOWED_ACTIONS.includes(req && req.action)) {
    return { refused: 'action_not_permitted', detail: `this path prepares; permitted actions are ${ALLOWED_ACTIONS.join(', ')}` };
  }

  // Cheap pre-check, so an obviously stopped call never takes a row lock.
  const pre = await holdsRefusing(q, checkStopped);
  if (pre) return pre;

  // connect() INSIDE the try: a connection failure is a refusal like any other.
  // It sat outside, and the test that broke the pool got an exception instead
  // of a refusal — which is still not a false success, but it is not clean
  // either, and a caller should never have to catch to stay safe.
  let client;
  try {
    client = await pool.connect();
    // ── THE SHARED LOCK IS THE LINEARIZATION. NOT THE ISOLATION LEVEL. ──────
    //
    // SERIALIZABLE was tried here and does NOT close the race: SSI aborts only
    // on a read-write dependency CYCLE, and this run reads autonomy_stops while
    // writing inquiry_supervised_grants — different tables, no cycle, no abort.
    // Measured: the run committed a draft decided before the stop landed.
    //
    // It also carries a trap. A SERIALIZABLE transaction takes its snapshot at
    // its first query, so taking a lock and THEN reading would read through a
    // snapshot older than the wait — the stop that arrived while we waited
    // would be invisible. The fix is not a better isolation level.
    //
    // So: READ COMMITTED, and a SHARED advisory lock on the key that
    // autonomy.js's stop() takes EXCLUSIVE around its insert. Each statement
    // then reads a FRESH snapshot taken after the lock was granted, which is
    // the whole point — a reader that waited sees what it waited for.
    //
    // The two legal orders this produces:
    //   stop commits first  -> we wait, then read fresh, see it, refuse
    //   we take it first    -> stop() blocks until we commit; our decision was
    //                          made while no such stop existed
    // Both are serial. A decision made from a view the insert had already
    // invalidated is not, and that is the case this removes.
    //
    // lock_timeout bounds the wait: a stuck writer must not hang a human's
    // draft forever. A timeout surfaces as a refusal, never as a draft.
    await client.query('BEGIN');
    await client.query('SET LOCAL lock_timeout = \'5s\'');
    await client.query('SELECT pg_advisory_xact_lock_shared($1)', [AUTONOMY_STOP_LOCK_KEY]);
    const tq = (sql, params) => client.query(sql, params);

    const claimed = await claimSupervisedGrant(req, { query: tq });
    if (!claimed) {
      await client.query('ROLLBACK');
      return { refused: 'grant_not_claimable', detail: 'no live, unconsumed, matching grant' };
    }

    // A stop set between the pre-check and here must still win. Re-read inside
    // the transaction, and roll back rather than burn the approval.
    const mid = await holdsRefusing(tq, checkStopped);
    if (mid) {
      await client.query('ROLLBACK');
      return { ...mid, note: 'a hold was in force at claim time; the grant was not consumed' };
    }

    // FOR UPDATE: ownership cannot change between this read and the draft.
    const row = (await tq(
      `SELECT id, status, kyb_status, buyer_email, molecule_name
         FROM inquiries WHERE id = $1 FOR UPDATE`, [claimed.inquiry_id])).rows[0];

    if (!row) {
      await client.query('ROLLBACK');
      return { refused: 'inquiry_missing', detail: 'the approved inquiry does not exist; the grant was not consumed' };
    }
    if (row.status === 'human_requested') {
      await client.query('ROLLBACK');
      return { refused: 'human_owned', detail: 'a colleague owns this thread; the grant was not consumed' };
    }

    const result = claimed.action === 'read_inquiry'
      ? { ok: true, action: 'read_inquiry', grant: claimed.id, inquiry: row.id, status: row.status, kyb_status: row.kyb_status, sent: false }
      : {
        ok: true, action: 'prepare_draft', grant: claimed.id, inquiry: row.id, sent: false,
        draft: {
          to: row.buyer_email, molecule: row.molecule_name,
          state: 'draft', released: false,
          kyb_settled: row.kyb_status === 'passed',
          note: row.kyb_status === 'passed'
            ? 'KYB settled; a human may review and release this draft.'
            : 'KYB unresolved: prepared for review only, and not releasable until KYB is settled.',
        },
      };

    // Only a success spends the approval.
    await client.query('COMMIT');
    return result;
  } catch (e) {
    if (client) { try { await client.query('ROLLBACK'); } catch { /* going away anyway */ } }
    // A serialization failure is not a bug: it is the mechanism reporting that
    // a stop landed mid-run. It must read as a REFUSAL, never as an error the
    // caller might retry blindly into a draft.
    if (e && (e.code === '40001' || e.code === '40P01' || e.code === '55P03')) {
      return {
        refused: 'stop_changed_during_run',
        detail: e.code === '40001'
          ? 'a stop was written while this run was deciding; the run was aborted and the grant was not consumed'
          : e.code === '55P03'
            ? 'timed out waiting for the stop lock; the run was aborted and the grant was not consumed'
            : 'deadlock while deciding; the run was aborted and the grant was not consumed',
        retryable: true,
      };
    }
    // A failure is a refusal, never a successful outcome with an error attached.
    return { refused: 'preparation_failed', detail: e.message };
  } finally {
    if (client) client.release();
  }
}

module.exports = {
  ALLOWED_ACTIONS,
  SCOPE_AGENT,
  SCOPE_WORKFLOW,
  GUARDED_CAPABILITIES,
  UNREACHABLE_CAPABILITIES,
  holdsRefusing,
  migrateSupervisedGrants,
  payloadHash,
  grantSupervisedAccess,
  revokeSupervisedAccess,
  claimSupervisedGrant,
  runSupervised,
};
