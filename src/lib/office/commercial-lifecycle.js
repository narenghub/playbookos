// ── ONE THREAD, FOLLOWED END TO END, ACROSS RECORDS THAT ALREADY EXIST ───────
//
//   await beginThread(ctx, { threadId, stage:'lead', recordTable:'leads', recordId, linkedBy });
//   await linkRecord(ctx, { threadId, stage:'customer_response', recordTable:'inquiries', ... });
//   const thread = await followThread(ctx, threadId);
//
// ── WHAT THIS IS, AND EMPHATICALLY WHAT IT IS NOT ────────────────────────────
//
// It is a CORRELATION TABLE. It is not a CRM, not a second commerce platform, not a copy of any
// business record and not a replacement for one. It stores a thread id beside records that are
// already the authority for their own stage, so that the question
//
//     "this order — which lead did it start as, which campaign reached them, which RFQ sourced
//      it, which supplier quoted, and what did we quote back?"
//
// has one answer instead of six joins nobody has written. Every row here is (thread, stage, table,
// id) and a signature. Nothing else. If a value is wanted, it is read from the record that owns it.
//
// ── EVERY STAGE NOW HAS A RECORD. IT DID NOT WHEN THIS FILE WAS WRITTEN ──────
//
// The brief names twelve stages. This file shipped declaring EIGHT backed and FOUR unbacked, in
// the belief that stating the gap was better than pointing a thread at a table that nearly fits.
// As of 2026-12-13 all twelve are backed, and the four are worth recording individually because
// they did not all resolve the same way:
//
//   invoice       NOW `invoices`. There genuinely was no invoices table; it was built.
//   payment       NOW `payments`. There genuinely was no payments table. `orders.payment_confirmed`
//                 is still a boolean flag with no amount, date, method or reference — the new
//                 record carries all four, and an invoice's paid status is DERIVED from the sum of
//                 its payments rather than written by hand.
//   fulfillment   NOW `commercial_fulfillments`. `fulfillment_authorizations` is keyed on
//                 `solicitation_id` — the federal bid path — so correlating a commercial thread to
//                 it would have read true and been wrong. A separate commercial record was built
//                 rather than overloading the federal one.
//   retention     NOW `reorder_campaigns` — WHICH EXISTED ALL ALONG. The note claiming no retention
//                 record existed was simply wrong: reorder_campaigns has buyer, molecule, last
//                 purchase, probability, campaign status and order value. This stage was
//                 REGISTERED, not built.
//
// The refusal machinery below is kept with UNBACKED_STAGES empty. linkRecord refuses any stage
// listed there and names the missing table; followThread reports it as `no_record_type_exists`
// with the reason, so a reader sees a gap in the INFRASTRUCTURE rather than a gap in the DATA.
// Those are different problems with different fixes, and collapsing them is how "we have
// end-to-end tracking" gets said about a system that stops at the order. The machinery stays so
// that the next stage added without a record is declared rather than quietly mapped.
//
// ── ONE RECORD BELONGS TO ONE THREAD ─────────────────────────────────────────
//
// Enforced by a unique constraint, not by a convention. A record in two threads makes "follow the
// thread" ambiguous at exactly the point somebody is relying on it, and the ambiguity would show
// up as a confident wrong answer rather than an error.
//
// ── SINGLE ACCESSOR, COMPANY-SCOPED ─────────────────────────────────────────
//
// office_commercial_links is not a kernel table, so it is not under K1 scope discipline — which is
// why this file is its only accessor. Every statement carries `company_id = $1` from a resolved
// context and callers never write that predicate, because callers never see the table name.
//
// It reads NO business table. It does not check that `leads` row 42 exists, and that is a
// deliberate limit rather than an oversight: this module would then be a second reader of eight
// tables owned by other code, and the founder's instruction is not to rebuild around them. The
// consequence is stated plainly — a link can name a record that was later deleted, and
// followThread returns the reference without asserting the record is still there.

'use strict';

const { assertContext } = require('./context');

const q = (deps) => (deps && deps.query) || require('../db').query;

// ── THE TWELVE STAGES, IN ORDER ──────────────────────────────────────────────
//
// The order is the thread's order and is used for reporting, not for enforcement: real commerce
// does not always go forwards, a quotation can precede an RFQ when the price is known, and a
// correlation table that refused an out-of-order link would be refusing the truth.
const STAGES = Object.freeze([
  'lead', 'prospect', 'campaign', 'customer_response', 'rfq', 'supplier_sourcing',
  'quotation', 'order', 'fulfillment', 'invoice', 'payment', 'retention',
]);

// Which existing record is the authority for each stage. A closed map: a stage with an empty list
// has no record in this system, and linkRecord refuses it.
const STAGE_RECORDS = Object.freeze({
  lead: Object.freeze(['leads']),
  prospect: Object.freeze(['prospects']),
  // Both are real and they are different things: office_campaigns is the AUTHORIZATION (limits,
  // suppression, termination) and email_campaigns is the weekly CONTENT. A thread may be
  // correlated to either or both.
  campaign: Object.freeze(['office_campaigns', 'email_campaigns']),
  customer_response: Object.freeze(['inquiries']),
  rfq: Object.freeze(['rfq_requests']),
  // rfq_responses is a supplier's quote back to us; supplier_outreach_log is the record of having
  // asked them. Either is evidence that this thread was sourced from that supplier.
  supplier_sourcing: Object.freeze(['rfq_responses', 'supplier_outreach_log']),
  quotation: Object.freeze(['inquiry_quotes']),
  order: Object.freeze(['orders']),
  // ── THE FOUR THAT WERE UNBACKED, 2026-12-13 ─────────────────────────────
  //
  // Three got a record built for them in office/commercial-records.js, each carrying the facts this
  // file said were missing. The fourth did not, and that is the more interesting one.
  fulfillment: Object.freeze(['commercial_fulfillments']),
  invoice: Object.freeze(['invoices']),
  payment: Object.freeze(['payments']),
  // RETENTION WAS NEVER UNBACKED. The note below said "no retention, renewal or subscription record
  // exists". `reorder_campaigns` in src/lib/db.js has buyer_id, molecule, last_purchase_date,
  // days_since_purchase, reorder_probability, campaign_status (pending|email_sent|replied|ordered|
  // declined) and order_value_usd — a repeat-purchase campaign against a prior buyer, with an
  // outcome. That is customer retention, and it was there the whole time.
  //
  // So this stage is REGISTERED, not built. Adding a fourth table beside a record that already does
  // the job is this file's own "table that nearly fits" rule in the other direction: a second
  // retention record would make "which retention campaign" ambiguous exactly where somebody relies
  // on the answer.
  retention: Object.freeze(['reorder_campaigns']),
});

// Why each unbacked stage is unbacked. Stated so a reader can check the claim rather than take it,
// and so the day somebody adds the table it is obvious what to change here.
const UNBACKED_STAGES = Object.freeze({
  // EMPTY SINCE 2026-12-13, and kept rather than deleted because an empty map is the claim.
  //
  // It held four entries, each a precise statement of why a stage had no record to correlate to.
  // Three were true and are now false: invoices, payments and commercial_fulfillments exist in
  // office/commercial-records.js, carrying the amount, date, method and reference that
  // orders.payment_confirmed never had, and keyed on commercial orders rather than on the federal
  // solicitation_id that made fulfillment_authorizations the wrong table.
  //
  // The fourth — retention — was simply WRONG. reorder_campaigns existed before any of this and
  // does exactly that job; the entry was written without finding it. Recorded here rather than
  // quietly dropped, because "we searched and there is nothing" is a claim, and this one did not
  // hold.
  //
  // linkRecord refuses any stage listed here and names the missing table. With the map empty it
  // refuses nothing, which is what an end-to-end lifecycle means. The machinery stays so the next
  // stage added without a record is declared rather than pointed at a table that nearly fits.
});

const RECORD_TABLES = Object.freeze(
  [...new Set(Object.values(STAGE_RECORDS).flat())].sort()
);

function sqlList(xs) { return xs.map((x) => `'${x}'`).join(','); }

const DDL = [
  `CREATE TABLE IF NOT EXISTS office_commercial_links (
     id            BIGSERIAL PRIMARY KEY,
     company_id    TEXT NOT NULL REFERENCES companies(id),
     thread_id     TEXT NOT NULL,
     stage         TEXT NOT NULL,
     record_table  TEXT NOT NULL,
     -- TEXT because the records it points at do not agree on a key type: inquiries.id and
     -- orders.id are TEXT, prospects.id is BIGSERIAL. Cast at the call site; this column stores
     -- the identifier as the owning table prints it.
     record_id     TEXT NOT NULL,
     note          TEXT,
     linked_by     TEXT NOT NULL,
     at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     -- ONE RECORD, ONE THREAD. A record in two threads makes "follow the thread" ambiguous at the
     -- moment somebody relies on it, and it would surface as a confident wrong answer.
     CONSTRAINT office_commercial_links_one_thread UNIQUE (company_id, record_table, record_id),
     CONSTRAINT office_commercial_links_stage_check CHECK (stage IN (${sqlList(STAGES)})),
     CONSTRAINT office_commercial_links_table_check CHECK (record_table IN (${sqlList(RECORD_TABLES)})),
     -- The stage-to-table pairing, in the database as well as in JavaScript. Without it a psql
     -- session could file an orders row under 'lead' and the thread would read as nonsense that
     -- no application check ever saw.
     CONSTRAINT office_commercial_links_pairing_check CHECK (
       ${Object.entries(STAGE_RECORDS)
    .filter(([, tables]) => tables.length)
    .map(([stage, tables]) => `(stage = '${stage}' AND record_table IN (${sqlList(tables)}))`)
    .join('\n       OR ')}
     )
   )`,
  `CREATE INDEX IF NOT EXISTS idx_office_commercial_links_thread
     ON office_commercial_links (company_id, thread_id, stage)`,
  `CREATE INDEX IF NOT EXISTS idx_office_commercial_links_record
     ON office_commercial_links (company_id, record_table, record_id)`,
  // A correlation that can be rewritten is not evidence of what happened. Unlinking is a DELETE
  // and is deliberately impossible: a mistaken link is corrected by linking the right record,
  // which leaves both rows visible and the error accountable.
  `CREATE OR REPLACE FUNCTION office_commercial_links_append_only() RETURNS trigger AS $fn$
   BEGIN
     RAISE EXCEPTION 'office_commercial_links is append-only: a correlation that can be rewritten is not evidence of what happened';
   END $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_office_commercial_links_append ON office_commercial_links`,
  `CREATE TRIGGER trg_office_commercial_links_append
     BEFORE UPDATE OR DELETE ON office_commercial_links
     FOR EACH ROW EXECUTE FUNCTION office_commercial_links_append_only()`,
];

async function migrateCommercialLifecycle(deps = {}) {
  const query = q(deps);
  for (const stmt of DDL) await query(stmt);
  return { statements: DDL.length };
}

function refuse(reason, detail, extra = {}) {
  return { linked: false, reason, detail, ...extra };
}

/**
 * Correlate one existing record to a thread.
 *
 * Returns { linked:true, ... } or { linked:false, reason, detail }. Never throws for a refusal; an
 * unresolved context still throws, because that is a caller bug and not a bad link.
 */
async function linkRecord(ctx, { threadId, stage, recordTable, recordId, linkedBy, note = null } = {}, deps = {}) {
  assertContext(ctx);
  if (!threadId) return refuse('no_thread', 'a correlation needs the thread it belongs to');
  if (!linkedBy) return refuse('no_actor', 'a correlation with no author is not evidence of anything');
  if (recordId === undefined || recordId === null || String(recordId).trim() === '') {
    return refuse('no_record_id', `stage '${stage}' was given no record id to correlate`);
  }
  if (!STAGES.includes(stage)) {
    return refuse('unknown_stage',
      `'${stage}' is not a commercial stage. The set is closed so that a thread means the same `
      + `thing every time it is read — one of ${STAGES.join(', ')}.`);
  }

  // The honest refusal. A stage with no record type is an INFRASTRUCTURE gap, and naming it as one
  // is more useful than accepting the link and letting a reader believe the stage is tracked.
  const allowed = STAGE_RECORDS[stage];
  if (!allowed.length) {
    return refuse('no_record_type_exists',
      `stage '${stage}' cannot be correlated: ${UNBACKED_STAGES[stage]} Nothing is invented to `
      + 'stand in for it — a thread that claims to reach this stage would be reporting a record '
      + 'that does not exist.',
      { stage, missing_record_type: true });
  }
  if (!allowed.includes(recordTable)) {
    return refuse('wrong_record_table',
      `stage '${stage}' is recorded in ${allowed.join(' or ')}; '${recordTable}' is not one of them`,
      { stage, allowed: [...allowed] });
  }

  try {
    const res = await q(deps)(
      `INSERT INTO office_commercial_links
         (company_id, thread_id, stage, record_table, record_id, note, linked_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       RETURNING id, thread_id, stage, record_table, record_id, at`,
      [ctx.companyId, String(threadId), stage, recordTable, String(recordId), note, String(linkedBy)]
    );
    return { linked: true, ...res.rows[0] };
  } catch (e) {
    if (/duplicate key|unique constraint/i.test(e.message || '')) {
      // Already correlated. Whether that is fine or a mistake depends on WHICH thread, so the
      // existing one is reported rather than guessed at.
      const existing = await threadFor(ctx, { recordTable, recordId }, deps).catch(() => null);
      if (existing && existing.threadId === String(threadId)) {
        return { linked: true, alreadyLinked: true, thread_id: existing.threadId,
          stage: existing.stage, record_table: recordTable, record_id: String(recordId) };
      }
      return refuse('record_already_in_another_thread',
        `${recordTable} ${recordId} is already correlated to thread `
        + `${existing ? existing.threadId : 'another thread'}. One record belongs to one thread: a `
        + 'record in two threads makes "follow the thread" ambiguous exactly where somebody is '
        + 'relying on it.',
        { existingThreadId: existing ? existing.threadId : null });
    }
    return refuse('link_failed', e && e.message);
  }
}

/**
 * Start a thread at its first record. Thin on purpose: a thread is not an object with a lifecycle
 * of its own, it is the id that a set of links share. Giving it a row of its own would be a second
 * place for the thread to exist and a second place for it to be wrong.
 */
async function beginThread(ctx, spec = {}, deps = {}) {
  return linkRecord(ctx, spec, deps);
}

/** Which thread, if any, is this record already part of? */
async function threadFor(ctx, { recordTable, recordId } = {}, deps = {}) {
  assertContext(ctx);
  if (!recordTable || recordId === undefined || recordId === null) return null;
  const res = await q(deps)(
    `SELECT thread_id, stage, at, linked_by FROM office_commercial_links
      WHERE company_id = $1 AND record_table = $2 AND record_id = $3`,
    [ctx.companyId, String(recordTable), String(recordId)]
  );
  const row = res.rows[0];
  return row ? { threadId: row.thread_id, stage: row.stage, at: row.at, linkedBy: row.linked_by } : null;
}

/**
 * The whole thread, every stage, in order.
 *
 * EVERY stage appears, including the ones with nothing in them, because "there is no quotation
 * yet" and "we do not track quotations" are different facts and a reader needs to be able to tell
 * them apart. An unbacked stage carries `no_record_type_exists: true` and the reason.
 *
 * `reached` counts only stages with a correlated record. A stage that cannot be recorded is NOT
 * counted as missing data, because it is not missing data.
 */
async function followThread(ctx, threadId, deps = {}) {
  assertContext(ctx);
  if (!threadId) return null;
  const res = await q(deps)(
    `SELECT id, stage, record_table, record_id, note, linked_by, at
       FROM office_commercial_links
      WHERE company_id = $1 AND thread_id = $2
      ORDER BY at, id`,
    [ctx.companyId, String(threadId)]
  );
  const rows = res.rows;
  if (!rows.length) return null;

  const stages = STAGES.map((stage) => {
    const links = rows.filter((r) => r.stage === stage)
      .map((r) => ({ recordTable: r.record_table, recordId: r.record_id, note: r.note,
        linkedBy: r.linked_by, at: r.at }));
    const unbacked = !STAGE_RECORDS[stage].length;
    return {
      stage,
      links,
      ...(unbacked
        ? { no_record_type_exists: true, why: UNBACKED_STAGES[stage] }
        : { recordedIn: [...STAGE_RECORDS[stage]] }),
    };
  });

  const trackable = stages.filter((s) => !s.no_record_type_exists);
  return {
    threadId: String(threadId),
    companyId: ctx.companyId,
    stages,
    reached: trackable.filter((s) => s.links.length).map((s) => s.stage),
    // Named `not_yet_reached` rather than `missing`: a thread that has not got to an order yet is
    // not incomplete data.
    not_yet_reached: trackable.filter((s) => !s.links.length).map((s) => s.stage),
    untrackable: stages.filter((s) => s.no_record_type_exists).map((s) => s.stage),
    links: rows.length,
  };
}

/** Every thread this company has, newest activity first. For a listing surface. */
async function listThreads(ctx, { limit = 50 } = {}, deps = {}) {
  assertContext(ctx);
  const n = Math.max(1, Math.min(500, Number(limit) || 50));
  const res = await q(deps)(
    `SELECT thread_id, COUNT(*)::int AS links, MIN(at) AS started_at, MAX(at) AS last_link_at,
            ARRAY_AGG(DISTINCT stage) AS stages
       FROM office_commercial_links
      WHERE company_id = $1
      GROUP BY thread_id
      ORDER BY MAX(at) DESC
      LIMIT ${n}`,
    [ctx.companyId]
  );
  return res.rows;
}

module.exports = {
  STAGES, STAGE_RECORDS, UNBACKED_STAGES, RECORD_TABLES, DDL,
  migrateCommercialLifecycle,
  beginThread, linkRecord, threadFor, followThread, listThreads,
};
