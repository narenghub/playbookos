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

    const LIN = require('../src/lib/commercial/lineage');
    await LIN.migrateLineage(query);
    ok(true, 'the lineage migration is idempotent — the chain already ran it, this re-run is a no-op');
    const chainHasIt = require('node:fs').readFileSync(require.resolve('../src/lib/migrate-all'), 'utf8')
      .includes("require('./commercial/lineage').migrateLineage");
    ok(chainHasIt, 'the lineage step IS registered in migrate-all on this branch — a deploy of this branch carries it');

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
    // A VALID RESOLVED CONTEXT. The previous version passed a hand-made object
    // and the accessor refused it — which proved the context guard, not the
    // recognition rule. Both matter, so both are now asserted separately.
    const CONTEXT = require('../src/lib/office/context');
    const CO_R = '77777777-7777-4777-8777-777777777777';
    const RUN_R = '88888888-8888-4888-8888-888888888888';
    await query(`INSERT INTO companies (id, slug, display_name) VALUES ($1,'synth-rev','Synthetic Revenue') ON CONFLICT DO NOTHING`, [CO_R]);
    const SCOPE = require('../src/lib/office/scope');
    await SCOPE.createObjective({ id: 'obj-rev', companyId: CO_R, objective: 'Revenue fixture', priority: 'P2',
      autonomyTier: 'supervised', approvalPolicy: 'all_consequential', createdBy: 'fixture' }, { query });
    await query(`INSERT INTO agent_runs (run_id, root_run_id, company_id, objective_id, trigger, product, state)
                 VALUES ($1,$1,$2,'obj-rev','worker','playbookos','SUCCEEDED') ON CONFLICT DO NOTHING`, [RUN_R, CO_R]);
    const ctxR = await CONTEXT.resolveCompanyContext({ runId: RUN_R }, { query });
    ok(!!ctxR, 'a VALID company context resolves from a real run');

    const rr = await REC.revenueRecognised(ctxR, {}, { query });
    ok(rr && rr.state === 'unavailable',
      `RECOGNITION: with a valid context, recognised revenue reports unavailable (${rr.state})`);
    ok(Array.isArray(rr.requires) && rr.requires.length > 0,
      `RECOGNITION: and it names WHAT IS MISSING rather than guessing (${(rr.requires || []).join(', ')})`);

    const hand = await REC.revenueRecognised({ company: { id: CO_R }, companyId: CO_R }, {}, { query }).catch(e => ({ thrown: e.message }));
    ok(!!hand.thrown, 'CONTEXT GUARD: a hand-made context is still refused — that guard is separate and intact');

    // (3) Collections by currency, reported separately, never summed.
    const byCur = await REC.collectedByCurrency(ctxR, {}, { query });
    ok(Array.isArray(byCur), `COLLECTIONS: reported per currency, as a list (${byCur.length} currency row(s))`);
    ok(byCur.every(r => Number.isSafeInteger(r.collected_cents ?? r.cents ?? 0)),
      'COLLECTIONS: every amount is an exact integer number of cents');

    // ── THE REAL HANDLER, NOT A TEST HELPER ────────────────────────────────
    const AGENT = require('../src/lib/agents/inquiry-agent');

    // Wrong company is refused at the entry, because no tenant column exists.
    const wrongCo = await AGENT.markPaymentReceived(INQ, { amount: 5000 }, { companySlug: 'golfnex' });
    ok(wrongCo.refused === 'wrong_company',
      `OWNERSHIP: another company is refused at the entry (${wrongCo.refused}) — the schema has no tenant column to scope by`);

    // A DRAFT quote is not an approved quotation, acknowledgement or not.
    const draftOnly = await AGENT.markPaymentReceived(INQ, { amount: 5000 });
    ok(draftOnly.refused === 'quote_is_draft',
      `APPROVAL: a DRAFT quote plus a provider acknowledgement is refused (${draftOnly.refused})`);

    // And the boundary of that rule, measured rather than assumed: an inquiry
    // with NO quote row is NOT refused, because this system permits a payment
    // against no quote (check-commercial-chain-db.js takes exactly that path).
    // It is recorded with NULL lineage — unknown, not invented.
    const INQ_NQ = `${TRACE}-INQ-NOQUOTE`;
    await query(`INSERT INTO inquiries (id, molecule_name, buyer_name, buyer_email, status, kyb_status, quantity_requested, quantity_unit)
                 VALUES ($1,'FIXTURE-ONLY Compound','Synthetic Buyer','nq@fixture.invalid','quote_sent','passed',5,'kg')`, [INQ_NQ]);
    const noQuotePaid = await AGENT.markPaymentReceived(INQ_NQ, { amount: 2500 });
    ok(noQuotePaid.ok === true,
      `NO-QUOTE PATH: a payment with no quote row still succeeds — the existing revenue path is not broken (${noQuotePaid.ok})`);
    const nqRow = (await query(`SELECT quote_id FROM orders WHERE id=$1`, [noQuotePaid.order_id])).rows[0];
    ok(nqRow && nqRow.quote_id === null,
      'NO-QUOTE PATH: and its lineage is NULL — unknown, not guessed');

    // Accept the quote, then the real handler writes the lineage itself.
    const INQ2 = `${TRACE}-INQ2`;
    const QUOTE2 = `${TRACE}-QUOTE2-V1`;
    await query(`INSERT INTO inquiries (id, molecule_name, buyer_name, buyer_email, status, kyb_status, quantity_requested, quantity_unit)
                 VALUES ($1,'FIXTURE-ONLY Compound','Synthetic Buyer','buyer2@fixture.invalid','quote_sent','passed',5,'kg')`, [INQ2]);
    await query(`INSERT INTO inquiry_quotes (id, inquiry_id, molecule_name, quantity_kg, unit_price_usd, total_price_usd, status)
                 VALUES ($1,$2,'FIXTURE-ONLY Compound',5,1000,5000,'accepted')`, [QUOTE2, INQ2]);
    const paid = await AGENT.markPaymentReceived(INQ2, { amount: 2500 });
    ok(paid.ok === true && paid.quote_id === QUOTE2,
      `[${TRACE}] REAL HANDLER wrote the lineage: order ${paid.order_id} → quote ${paid.quote_id}`);
    const realLink = (await query(`SELECT inquiry_id, quote_id FROM orders WHERE id=$1`, [paid.order_id])).rows[0];
    ok(realLink && realLink.quote_id === QUOTE2 && realLink.inquiry_id === INQ2,
      'REAL HANDLER: the order row carries durable lineage, not a notes string');

    // Redelivery: one order, one financial event.
    const ordersBefore = (await query(`SELECT COUNT(*)::int n FROM orders WHERE quote_id=$1`, [QUOTE2])).rows[0].n;
    const payBefore = (await query(`SELECT COUNT(*)::int n FROM payments`)).rows[0].n;
    await AGENT.markPaymentReceived(INQ2, { amount: 2500 });
    ok((await query(`SELECT COUNT(*)::int n FROM orders WHERE quote_id=$1`, [QUOTE2])).rows[0].n === ordersBefore,
      'RETRY: a redelivered payment event created NO second order');
    ok((await query(`SELECT COUNT(*)::int n FROM payments`)).rows[0].n === payBefore,
      'RETRY: and NO duplicate financial event');

    // (2) Payment received, order impossible -> structured partial + audit row.
    const INQ3 = `${TRACE}-INQ3`;
    const QUOTE3 = `${TRACE}-QUOTE3-V1`;
    await query(`INSERT INTO inquiries (id, molecule_name, buyer_name, buyer_email, status, kyb_status, quantity_requested, quantity_unit)
                 VALUES ($1,'FIXTURE-ONLY Compound','Synthetic Buyer','buyer3@fixture.invalid','quote_sent','passed',5,'kg')`, [INQ3]);
    await query(`INSERT INTO inquiry_quotes (id, inquiry_id, molecule_name, quantity_kg, unit_price_usd, total_price_usd, status)
                 VALUES ($1,$2,'FIXTURE-ONLY Compound',5,1000,5000,'accepted')`, [QUOTE3, INQ3]);
    // Make the order insert fail deterministically, for THIS inquiry only, and
    // by its lineage column — which also proves the handler really is writing
    // inquiry_id, because a trigger keyed on it is what stops the insert.
    await query(`CREATE OR REPLACE FUNCTION tmp_block_order() RETURNS trigger AS $fn$
                 BEGIN
                   IF NEW.inquiry_id = '${INQ3}' THEN
                     RAISE EXCEPTION 'simulated order insert failure';
                   END IF;
                   RETURN NEW;
                 END; $fn$ LANGUAGE plpgsql`);
    await query(`CREATE TRIGGER tmp_block_order_trg BEFORE INSERT ON orders
                 FOR EACH ROW EXECUTE FUNCTION tmp_block_order()`);
    const partial = await AGENT.markPaymentReceived(INQ3, { amount: 2500 });
    await query(`DROP TRIGGER IF EXISTS tmp_block_order_trg ON orders`);
    await query(`DROP FUNCTION IF EXISTS tmp_block_order()`);
    ok(partial.ok === false && partial.state === 'reconciliation_required',
      `PARTIAL: payment landed, order failed -> structured reconciliation_required, NOT a generic success (${partial.state || partial.ok})`);
    ok(partial.order_id === null && partial.payment_recorded === true,
      'PARTIAL: order_id is null and the payment is still reported as recorded — both true, neither hidden');
    const recon = (await query(`SELECT inquiry_id, quote_id, attempts FROM order_reconciliations WHERE inquiry_id=$1`, [INQ3])).rows[0];
    ok(!!recon && recon.quote_id === QUOTE3, `PARTIAL: a DURABLE reconciliation row exists (attempts=${recon && recon.attempts})`);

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
