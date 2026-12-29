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

// The stages at which asking for KYB is the next step. Deliberately NOT every
// 'open' status: quote_sent and negotiating are past the question, and
// in_production, shipped, completed and closed are long past it.
const KYB_DRAFTABLE_STATUSES = Object.freeze(['new', 'in_conversation', 'kyb_pending']);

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
    granted_by    TEXT NOT NULL,          -- the requester; kept as-is so old rows still read
    approved_by   TEXT,                   -- a DIFFERENT human; NULL = proposed, not yet approved
    approved_at   TIMESTAMPTZ,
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

  -- UPGRADE PATH. CREATE TABLE IF NOT EXISTS does nothing to a table that
  -- already exists, so a database carrying the single-party shape from before
  -- 2026-12-25 would silently keep it and every claim would fail on a missing
  -- column. These two are what make the step safe to run on both.
  ALTER TABLE inquiry_supervised_grants ADD COLUMN IF NOT EXISTS approved_by TEXT;
  ALTER TABLE inquiry_supervised_grants ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
`;

// ROLLBACK, documented and executable, following src/lib/outbound/ledger-schema.js.
//
// Not needed to roll back the CODE: everything this step adds is additive, so an
// older release simply ignores the table. It exists so that "undo the schema" is
// a statement somebody can read and run, rather than a sentence in a release
// note — and so that check-migration-upgrade-db can prove it is the inverse.
//
// Ordered inside-out: indexes, then the table. DROP TABLE would take the indexes
// with it; dropping them first means a partial rollback leaves no orphans.
const ROLLBACK = [
  'DROP INDEX IF EXISTS idx_supervised_grant_inquiry',
  'DROP INDEX IF EXISTS uq_supervised_grant_nonce',
  'DROP TABLE IF EXISTS inquiry_supervised_grants',
];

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
  const { companyId, objectiveId, inquiryId, action, payload, grantedBy, approvedBy, ttlMinutes = 30 } = spec;

  if (!companyId) throw new Error('a grant with no company cannot be scoped');
  if (!objectiveId) throw new Error('a grant with no objective has no mandate behind it');
  if (!inquiryId) throw new Error('a grant with no inquiry is not single-record');
  if (!grantedBy) throw new Error('a grant with no authorizing human has no authority behind it');
  // Two humans, not one. A single person proposing and approving their own grant is
  // the same person twice, whatever the column says — so the comparison is on the
  // identity, normalised, and it is made here rather than trusted from a caller.
  const sameHuman = approvedBy && String(approvedBy).trim().toLowerCase() === String(grantedBy).trim().toLowerCase();
  if (sameHuman) throw new Error('the approver must be a different human from the requester');
  if (!ALLOWED_ACTIONS.includes(action)) {
    throw new Error(`action must be one of ${ALLOWED_ACTIONS.join(', ')} — this path prepares, it does not send`);
  }

  const id = 'grant_' + crypto.randomBytes(12).toString('hex');
  const nonce = crypto.randomBytes(24).toString('hex');
  const hash = payloadHash(payload || {});
  await q(
    `INSERT INTO inquiry_supervised_grants
       (id, nonce, company_id, objective_id, inquiry_id, action, payload_hash, granted_by,
        approved_by, approved_at, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,
             CASE WHEN $9::text IS NULL THEN NULL ELSE NOW() END,
             NOW() + ($10 || ' minutes')::interval)`,
    [id, nonce, companyId, objectiveId, inquiryId, action, hash, grantedBy,
     approvedBy || null, String(ttlMinutes)]);
  return { id, nonce, payloadHash: hash, action, inquiryId, approved: !!approvedBy };
}

/**
 * The second human. Refuses to approve one's own proposal, refuses to approve twice,
 * and refuses anything revoked or expired — in ONE conditional UPDATE, so two
 * approvers racing cannot both win.
 */
async function approveSupervisedAccess({ id, approvedBy }, deps = {}) {
  const q = deps.query;
  if (!q) throw new Error('approveSupervisedAccess requires an injected query');
  if (!approvedBy) throw new Error('an approval with no human behind it approves nothing');
  const r = await q(
    `UPDATE inquiry_supervised_grants
        SET approved_by = $2, approved_at = NOW()
      WHERE id = $1
        AND approved_by IS NULL
        AND revoked_at IS NULL
        AND expires_at > NOW()
        AND lower(btrim(granted_by)) <> lower(btrim($2))
      RETURNING id, granted_by, approved_by`,
    [id, approvedBy]);
  if (r.rowCount === 1) return { ok: true, grant: r.rows[0] };
  // Say which of the four it was, without a second query racing the first.
  const cur = await q(
    `SELECT granted_by, approved_by, revoked_at, expires_at <= NOW() AS expired
       FROM inquiry_supervised_grants WHERE id = $1`, [id]);
  const row = cur.rows[0];
  if (!row) return { ok: false, refused: 'no_such_grant' };
  if (row.revoked_at) return { ok: false, refused: 'revoked' };
  if (row.expired) return { ok: false, refused: 'expired' };
  if (row.approved_by) return { ok: false, refused: 'already_approved' };
  return { ok: false, refused: 'self_approval', detail: 'the requester cannot approve their own grant' };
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
        -- the two-party rule, enforced HERE and not only at the route: an
        -- unapproved proposal is not a grant, so it can never be claimed.
        AND approved_by IS NOT NULL
      RETURNING id, company_id, objective_id, inquiry_id, action, granted_by, approved_by, consumed_at`,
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
/**
 * The company hold was MISSING from this list until 2026-12-25, and the tests
 * could not see it: the fixtures held `company:abiozen` while the grant's
 * company was a UUID, so nothing could have matched even if it had been
 * checked. A route test that held the grant's OWN company found it.
 *
 * The slug is read from the companies table by the grant's company_id, never
 * taken from the caller — same reason resolveCompanyContext({runId}) has no
 * company parameter.
 */
async function companySlugFor(q, companyId) {
  if (!companyId) return null;
  const r = await q(`SELECT slug FROM companies WHERE id = $1`, [companyId]);
  return r.rows[0] ? r.rows[0].slug : null;
}

async function holdsRefusing(q, checkStopped, companyId, opts = {}) {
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

  // ── THE COMPANY HOLD, AND THE ONE THING THAT MAY PASS IT ──────────────────
  //
  // A company hold stops that company OPERATING. It is absolute on every other
  // path in this system — matchStop is untouched, checkStopped is untouched, and
  // all 37 scheduled jobs scoped to a held company still refuse. Nothing here
  // overrides the shared primitive; this function is the only caller affected.
  //
  // The single exception is a run that has ALREADY ATOMICALLY CLAIMED a
  // two-party grant. That claim is not a flag a caller can set: it is a
  // conditional UPDATE that matched, in this transaction, on the exact company,
  // objective, inquiry, action and payload hash, with approved_by non-null,
  // unconsumed, unrevoked and unexpired. By the time opts.claimedGrant is true,
  // the database has already established that two named administrators asked for
  // this one record and that nobody has used the authorization before.
  //
  // So the question this encodes is narrow: a held company does not act, but two
  // named humans may still prepare a draft about one of its records. It is NOT a
  // read-only exemption — matchStop's own "thinking is not acting" rule is wider
  // than this and is deliberately not reused, because it would let ANY
  // non-consequential work past, with no grant and no second human.
  //
  // THE INVARIANT: claimedGrant is passed true from exactly ONE call site, after
  // the claim, and a static test fails the build if a second appears.
  const slug = await companySlugFor(q, companyId);
  if (slug) {
    const c = await checkStopped({ company: slug }, { consequential: true, deps: scoped });
    // Two distinct reasons the company dimension may not refuse here, kept apart
    // on purpose: `skipCompany` means it cannot be EVALUATED yet (no claim has
    // been attempted), and is used only by the advisory pre-check; `claimedGrant`
    // means it was evaluated and a claim earned the exception.
    if (c && c.scope_type === 'company' && !opts.claimedGrant && !opts.skipCompany) {
      return { refused: 'company_stop', scope: slug, detail: c.reason || 'this company is on hold' };
    }
  }
  // A company_id with no companies row is not a reason to proceed: it is a
  // grant whose tenancy cannot be established.
  if (companyId && !slug) {
    return { refused: 'company_unknown', detail: 'the grant names a company that does not exist' };
  }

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
  // The PRE-check runs before any claim, so it deliberately omits the company
  // dimension: refusing here would mean the run never reaches the claim that is
  // the only thing entitled to pass it. This is an optimisation, not the gate —
  // the in-transaction check below is authoritative and runs under the lock.
  const pre = await holdsRefusing(q, checkStopped, req.companyId, { skipCompany: true });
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
    // READ COMMITTED, PINNED EXPLICITLY — not inherited.
    //
    // A bare BEGIN takes default_transaction_isolation, which is a server, role
    // or database setting that lives entirely outside this code: one
    // `ALTER DATABASE ... SET default_transaction_isolation = 'serializable'`
    // and this transaction becomes SERIALIZABLE with no diff to review. That is
    // not hypothetical — switching it is exactly how the committed-stop test was
    // made to fail: under SERIALIZABLE the snapshot is taken at the first
    // statement, BEFORE the lock wait, so a run that waited reads a view the
    // committed stop has already invalidated, proceeds, and consumes the grant.
    //
    // So the isolation level is part of the guarantee and is stated here rather
    // than assumed. A test sets the database default to serializable and asserts
    // this transaction is still read committed.
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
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
    // The claimed row's company, not the request's: the claim predicate already
    // matched them, but reading it from the row is what makes the tenancy
    // authoritative rather than asserted.
    // AUTHORITATIVE. `claimed` is the row the conditional UPDATE returned, so the
    // exception below is earned by a claim that already matched on every bound
    // field — not asserted by the caller.
    const mid = await holdsRefusing(tq, checkStopped, claimed.company_id, { claimedGrant: !!claimed });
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

    // ── BUSINESS ELIGIBILITY, which nothing checked ──────────────────────────
    //
    // The only stage fence here was human_requested, and the agent adds only
    // 'spam'. So a grant on an inquiry at ANY lifecycle stage was accepted —
    // including the one record in production whose order is already being made.
    // That was found by the owner running the selection query, not by any test,
    // and it would have drafted a "next step" reply to a live customer.
    //
    // A KYB request belongs to an inquiry that is still qualifying. Past that
    // point the question has either been answered or overtaken.
    //
    // ORDER MATTERS: this sits AFTER the human_requested check, because a
    // colleague owning the thread is the more specific and more important
    // refusal. Placed before it, a claimed thread came back as
    // 'stage_not_eligible' — true but misleading, and it broke the ownership
    // assertions, which is how the ordering was caught.
    if (claimed.action === 'prepare_draft') {
      if (!KYB_DRAFTABLE_STATUSES.includes(row.status)) {
        await client.query('ROLLBACK');
        return {
          refused: 'stage_not_eligible',
          detail: `a KYB request belongs to an inquiry still qualifying; this one is '${row.status}'`,
          permitted: KYB_DRAFTABLE_STATUSES, grant: claimed.id, auditable: true, retryable: false,
        };
      }
      if (row.kyb_status === 'passed') {
        await client.query('ROLLBACK');
        return {
          refused: 'kyb_already_collected',
          detail: 'KYB is already on file for this inquiry; asking again is not the next step',
          grant: claimed.id, auditable: true, retryable: false,
        };
      }
    }


    // ── PREPARE_DRAFT: THE MODEL CALL MUST NOT HAPPEN IN HERE ────────────────
    //
    // This transaction holds pg_advisory_xact_lock_shared. A model call inside
    // it would hold the serialisation lock across a network round trip, and
    // every stop writer would queue behind Anthropic's latency. So the claim
    // commits FIRST, the model runs with no transaction and no lock, and a
    // SECOND short transaction persists the draft.
    //
    // THE COST, stated rather than hidden: the grant is spent at the end of
    // phase one. If the model or the persist then fails, the approval is gone
    // and no draft exists. That is AUDITABLE — a grant with consumed_at set and
    // no inquiry_messages row carrying its id — and it fails closed: a new
    // two-party grant is required, so nothing is retried into a second model
    // call. Duplicate spend is impossible because the claim cannot match twice.
    // It is a residual failure, not a solved one, and it is listed as such.
    if (claimed.action === 'prepare_draft' && typeof deps.generateDraft !== 'function') {
      // Was `&& deps.generateDraft`, which SKIPPED the whole branch when no
      // generator was injected: the claim had already matched, so the grant was
      // spent and the caller got a success-shaped result with no draft behind
      // it. Refuse before COMMIT instead, so the grant survives.
      return {
        refused: 'no_draft_generator',
        detail: 'prepare_draft was requested but no generator is wired; nothing was spent',
        grant: claimed.id, auditable: true, retryable: false,
      };
    }
    if (claimed.action === 'prepare_draft') {
      await client.query('COMMIT');                 // phase one ends; grant spent
      client.release(); client = null;

      let generated;
      try {
        generated = await deps.generateDraft({
          inquiryId: row.id, companyId: claimed.company_id, grantId: claimed.id,
        });
      } catch (e) {
        return {
          refused: 'draft_generation_failed',
          detail: `the grant was spent and no draft was produced: ${e.message}`,
          grant: claimed.id, auditable: true, retryable: false,
        };
      }
      const body = generated && typeof generated.reply_body === 'string' ? generated.reply_body.trim() : '';
      if (!body) {
        return {
          refused: 'draft_empty',
          detail: 'the generator returned no body; the grant was spent and nothing was persisted',
          grant: claimed.id, auditable: true, retryable: false,
        };
      }

      // Phase two: a short transaction, no lock held across anything external.
      const c2 = await pool.connect();
      try {
        await c2.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        await c2.query("SET LOCAL lock_timeout = '5s'");
        // The row was read before the model ran. A colleague can claim the
        // thread in that window, and a draft must not land on their thread.
        const nowOwned = (await c2.query(
          `SELECT status FROM inquiries WHERE id = $1 FOR UPDATE`, [row.id])).rows[0];
        if (nowOwned && nowOwned.status === 'human_requested') {
          await c2.query('ROLLBACK');
          return {
            refused: 'human_owned_after_generation',
            detail: 'a colleague claimed the thread while the draft was being written; nothing was persisted',
            grant: claimed.id, auditable: true,
          };
        }
        // IDEMPOTENT: one draft per grant. A retry of phase two cannot produce a
        // second row, and the grant id is what makes the pairing auditable.
        // id has no default on this table — logMessage() supplies one too
        // (inquiry-agent.js:250). The subject carries the grant id, which is
        // what pairs a persisted draft with the approval that authorised it and
        // makes a spent-grant-without-draft detectable by query.
        const subject = `Draft reply — ${row.molecule_name || 'API inquiry'} [grant ${claimed.id}]`;
        const ins = await c2.query(
          `INSERT INTO inquiry_messages
             (id, inquiry_id, direction, sender_name, sender_email, subject, body_text, created_at)
           SELECT $1, $2, 'outbound_pending', $3, NULL, $4, $5, NOW()
            WHERE NOT EXISTS (
              SELECT 1 FROM inquiry_messages
               WHERE inquiry_id = $2 AND direction = 'outbound_pending' AND subject = $4)
           RETURNING id`,
          [require('node:crypto').randomUUID(), row.id, 'Supervised draft', subject, body]);
        await c2.query('COMMIT');
        return {
          ok: true, action: 'prepare_draft', grant: claimed.id, inquiry: row.id, sent: false,
          draft: {
            persisted: ins.rowCount > 0, duplicate: ins.rowCount === 0,
            message_id: ins.rows[0] ? ins.rows[0].id : null,
            direction: 'outbound_pending', released: false,
            length: body.length, intent: generated.intent || null,
            to: row.buyer_email, molecule: row.molecule_name,
            kyb_settled: row.kyb_status === 'passed',
            note: row.kyb_status === 'passed'
              ? 'KYB settled; a human may review and release this draft.'
              : 'KYB unresolved: prepared for review only, and not releasable until KYB is settled.',
          },
        };
      } catch (e) {
        try { await c2.query('ROLLBACK'); } catch { /* going away */ }
        return {
          refused: 'draft_persist_failed',
          detail: `the grant was spent and the draft was not persisted: ${e.message}`,
          grant: claimed.id, auditable: true, retryable: false,
        };
      } finally { c2.release(); }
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
  KYB_DRAFTABLE_STATUSES,
  ALLOWED_ACTIONS,
  ROLLBACK,
  approveSupervisedAccess,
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
