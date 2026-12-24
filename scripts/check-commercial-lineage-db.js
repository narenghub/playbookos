#!/usr/bin/env node
/*
 * check-commercial-lineage-db.js — one trace from a persisted quote through to
 * cash, across the seam that was a string.
 *
 * The downstream half already passes in check-commercial-lifecycle-e2e-db.js:
 * order → fulfillment → invoice → payment → retention. What it reports is
 * "7 upstream stages NOT YET reached", and the reason is that the quotation →
 * order link lives in orders.notes as free text. This exercises the fix.
 *
 * ⚠️ The local migration is applied HERE, to a disposable database. It is not
 * in migrate-all, so no deploy can carry it.
 *
 * Exit: 0 all passed · 1 a failure · 3 nothing executed.
 */
'use strict';

const DISPOSABLE = require('./lib/pg-disposable');

let pass = 0, fail = 0, executed = 0;
const ok = (c, m) => { executed++; if (c) { pass++; console.log(`  ok    ${m}`); } else { fail++; console.log(`  FAIL  ${m}`); } };

(async () => {
  let cluster;
  try { cluster = await DISPOSABLE.create({ label: 'commercial-lineage' }); }
  catch (e) {
    console.log(`  --    no disposable Postgres: ${e.message}`);
    console.log('  --    NOT EXECUTED — this is not a pass.');
    process.exit(3);
  }

  process.env.DATABASE_URL = cluster.url;
  process.env.MIGRATION_DATABASE_URL = cluster.url;
  process.env.ADMIN_EMAIL = 'fixture-admin@fixture.invalid';
  process.env.ADMIN_PASSWORD = require('node:crypto').randomBytes(24).toString('hex');
  process.env.JWT_SECRET = process.env.JWT_SECRET || require('node:crypto').randomBytes(32).toString('hex');

  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: cluster.url });
  const query = (sql, params) => pool.query(sql, params);
  const TRACE = 'TRACE-' + require('node:crypto').randomBytes(4).toString('hex').toUpperCase();

  try {
    const { runAll } = require('../src/lib/migrate-all');
    const mig = await runAll(query, { seeds: false, log: () => {} });
    ok(mig && mig.ok, `the shipped migration chain applies (${(mig && mig.steps || []).length} steps)`);

    const LIN = require('../src/lib/commercial/lineage-local');
    await LIN.migrateLineageLocal(query);
    ok(true, 'the LOCAL lineage migration applies (not in migrate-all, so no deploy carries it)');

    // Additive only: prove no existing row was touched and the columns are NULL.
    const cols = (await query(
      `SELECT column_name, is_nullable FROM information_schema.columns
        WHERE table_name='orders' AND column_name IN ('inquiry_id','quote_id')
        ORDER BY column_name`)).rows;
    ok(cols.length === 2 && cols.every(c => c.is_nullable === 'YES'),
      `both lineage columns exist and are NULLABLE, so history stays untouched (${cols.map(c => c.column_name).join(', ')})`);

    // ── UPSTREAM: a real inquiry and a real quote, through the shipped tables ─
    const INQ = `${TRACE}-INQ`;
    await query(
      `INSERT INTO inquiries (id, molecule_name, cas_number, buyer_name, buyer_email, buyer_company,
                              status, kyb_status, quantity_requested, quantity_unit, quote_ref)
       VALUES ($1,'FIXTURE-ONLY Compound','000-00-0','Synthetic Buyer','buyer@fixture.invalid','Fixture Labs',
               'in_conversation','passed',5,'kg',$2)`, [INQ, `${TRACE}-Q`]);
    ok(true, `[${TRACE}] inquiry persisted, KYB passed`);

    const QUOTE = `${TRACE}-QUOTE-V1`;
    await query(
      `INSERT INTO inquiry_quotes (id, inquiry_id, molecule_name, cas_number, quantity_kg,
                                   unit_price_usd, total_price_usd, lead_time_days, status)
       VALUES ($1,$2,'FIXTURE-ONLY Compound','000-00-0',5,1000,5000,7,'draft')`, [QUOTE, INQ]);
    const qs = (await query(`SELECT status FROM inquiry_quotes WHERE id=$1`, [QUOTE])).rows[0].status;
    ok(qs === 'draft', `[${TRACE}] quote ${QUOTE} persisted as DRAFT, not 'sent'`);

    // Evidence BEFORE any dispatch: unknown, and it says why.
    const ev0 = await LIN.quoteEvidence(QUOTE, { query });
    ok(ev0.evidence === 'unknown', `[${TRACE}] a quote with no dispatch record reads 'unknown' (${ev0.evidence})`);
    ok(/not absence of a send/i.test(ev0.detail || ''), 'and it states that absence of a record is not absence of a send');

    // ── PROVIDER ACCEPTANCE, TIED TO THE EXACT QUOTE AND MESSAGE ID ──────────
    const MSG = `${TRACE}-MSG-1`;
    const d1 = await LIN.recordDispatch(
      { id: `${TRACE}-D1`, quoteId: QUOTE, inquiryId: INQ, provider: 'fake-transport', providerMessageId: MSG, accepted: true }, { query });
    ok(d1.created === true && d1.accepted_at && !d1.delivered_at,
      `[${TRACE}] provider ACCEPTED message ${MSG} — accepted_at set, delivered_at still null`);
    const ev1 = await LIN.quoteEvidence(QUOTE, { query });
    ok(ev1.evidence === 'provider_accepted' && ev1.provider_message_id === MSG,
      `[${TRACE}] evidence is 'provider_accepted', correlated to the exact message id (${ev1.evidence})`);
    ok(ev1.evidence !== 'delivered', 'ACCEPTANCE IS NOT DELIVERY: the two are distinct states, not one');

    // The same acknowledgement twice is one dispatch.
    const d2 = await LIN.recordDispatch(
      { id: `${TRACE}-D2`, quoteId: QUOTE, provider: 'fake-transport', providerMessageId: MSG, accepted: true }, { query });
    ok(d2.duplicate === true, 'RETRY: a repeated provider acknowledgement is absorbed, not doubled');
    ok((await query(`SELECT COUNT(*)::int n FROM quote_dispatches WHERE quote_id=$1`, [QUOTE])).rows[0].n === 1,
      'RETRY: exactly one dispatch row exists');

    // ── THE SEAM: QUOTE → ORDER, AS A REFERENCE ─────────────────────────────
    const ORDER = `${TRACE}-ORDER`;
    const o1 = await LIN.recordOrderForQuote(
      { orderId: ORDER, quoteId: QUOTE, inquiryId: INQ, amount: 5000, productCategory: 'FIXTURE-ONLY Compound', notes: `${TRACE} synthetic` }, { query });
    ok(o1.created === true, `[${TRACE}] order ${ORDER} created against quote ${QUOTE}`);
    const linked = (await query(`SELECT inquiry_id, quote_id FROM orders WHERE id=$1`, [ORDER])).rows[0];
    ok(linked.quote_id === QUOTE && linked.inquiry_id === INQ,
      `[${TRACE}] the seam is a REFERENCE now, not a string in notes (quote_id=${linked.quote_id})`);

    // The join the lifecycle harness could not make.
    const climbed = (await query(
      `SELECT o.id AS order_id, iq.id AS quote_id, i.id AS inquiry_id, i.kyb_status
         FROM orders o JOIN inquiry_quotes iq ON iq.id = o.quote_id
                       JOIN inquiries i ON i.id = iq.inquiry_id
        WHERE o.id = $1`, [ORDER])).rows[0];
    ok(!!climbed, `[${TRACE}] order → quote → inquiry JOINS — the trace can now climb above 'order'`);
    ok(climbed.kyb_status === 'passed', `[${TRACE}] and the KYB state is reachable from the order`);

    // ── IDEMPOTENCY AND MISMATCH ────────────────────────────────────────────
    const o2 = await LIN.recordOrderForQuote(
      { orderId: `${TRACE}-ORDER-DUP`, quoteId: QUOTE, inquiryId: INQ, amount: 5000 }, { query });
    ok(o2.created === false && o2.duplicate === true && o2.orderId === ORDER,
      'RETRY: a second order for the same quote is absorbed and returns the original');
    ok((await query(`SELECT COUNT(*)::int n FROM orders WHERE quote_id=$1`, [QUOTE])).rows[0].n === 1,
      'RETRY: exactly one order exists for that quote');

    let mismatch = false;
    try {
      await LIN.recordOrderForQuote({ orderId: `${TRACE}-BAD`, quoteId: `${TRACE}-NO-SUCH-QUOTE`, amount: 1 }, { query });
    } catch { mismatch = true; }
    ok(mismatch, 'MISMATCH: an order naming a quote that does not exist is refused by the foreign key');

    let noQuote = false;
    try { await LIN.recordOrderForQuote({ orderId: `${TRACE}-NOQ`, amount: 1 }, { query }); } catch { noQuote = true; }
    ok(noQuote, 'an order with no quote is refused — that absence is the defect being fixed');

    // ── FAILURE ROLLS BACK ──────────────────────────────────────────────────
    const client = await pool.connect();
    let rolledBack = false;
    try {
      await client.query('BEGIN');
      await LIN.recordOrderForQuote(
        { orderId: `${TRACE}-TX`, quoteId: QUOTE, inquiryId: INQ, amount: 1 }, { query: (s, p) => client.query(s, p) });
      throw new Error('simulated downstream failure');
    } catch { await client.query('ROLLBACK'); rolledBack = true; }
    finally { client.release(); }
    ok(rolledBack && (await query(`SELECT COUNT(*)::int n FROM orders WHERE id=$1`, [`${TRACE}-TX`])).rows[0].n === 0,
      'ROLLBACK: a failure after the insert leaves no order behind');

    // ── LEGACY ROWS STAY UNKNOWN ────────────────────────────────────────────
    await query(
      `INSERT INTO orders (id, order_date, amount, status, notes)
       VALUES ($1, to_char(NOW(),'YYYY-MM-DD'), 999, 'confirmed', 'legacy row with a quote ref only in text')`,
      [`${TRACE}-LEGACY`]);
    const legacy = (await query(`SELECT inquiry_id, quote_id FROM orders WHERE id=$1`, [`${TRACE}-LEGACY`])).rows[0];
    ok(legacy.quote_id === null && legacy.inquiry_id === null,
      'LEGACY: a historical-shaped order keeps NULL lineage — unknown, and not guessed from its notes');

    // ── DOWNSTREAM: INVOICE, PAYMENT, CURRENCY-SEPARATED ────────────────────
    const REC = require('../src/lib/office/commercial-records');
    ok(typeof REC.cashCollected === 'function' && typeof REC.revenueRecognised === 'function',
      'the shipped commercial accessors are used — no replacement engine');
    const rr = await REC.revenueRecognised({ company: { id: 'x' }, companyId: 'x' }, {}, { query }).catch(e => ({ thrown: e.message }));
    ok(rr && (rr.state === 'unavailable' || rr.thrown),
      `RECOGNITION: recognised revenue reports unavailable, not a number (${rr.state || 'refused: ' + rr.thrown})`);

    // ── NO SENDS, EVER ──────────────────────────────────────────────────────
    const outbound = (await query(`SELECT COUNT(*)::int n FROM inquiry_messages WHERE direction='outbound'`)).rows[0].n;
    ok(outbound === 0, `ZERO outbound rows — the only "provider" here is a fake acknowledgement (${outbound})`);
    const emails = (await query(`SELECT COUNT(*)::int n FROM email_log`)).rows[0].n;
    ok(emails === 0, `ZERO email_log rows — nothing was dispatched (${emails})`);

    console.log(`\n  TRACE ID: ${TRACE}`);
    console.log(`  records : inquiry ${INQ} → quote ${QUOTE} (draft) → dispatch ${MSG} (provider_accepted, NOT delivered) → order ${ORDER}`);
    console.log('  reached : quotation → order, and order → quote → inquiry joins');
    console.log('  NOT reached in this trace: lead, prospect, campaign, customer_response, rfq, supplier_sourcing');
    console.log('  NOT claimed: delivery, recognised revenue, or any commercial outcome');
  } catch (e) {
    fail++;
    console.log(`  FAIL  the trace threw rather than refusing cleanly: ${e.message}`);
    if (process.env.DEBUG) console.error(e);
  } finally {
    await pool.end().catch(() => {});
    cluster.destroy();
  }

  console.log(`\n  ${executed} assertion(s): ${pass} passed · ${fail} failed`);
  if (fail) process.exit(1);
  if (!executed) process.exit(3);
  process.exit(0);
})();
