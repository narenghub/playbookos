#!/usr/bin/env node
// ── A REDELIVERED PAYMENT WEBHOOK MUST NOT DOUBLE A RECEIVABLE ──────────────
//
//   node scripts/check-commercial-chain-db.js;  echo $?
//
// commercial-chain.js is what connects a confirmed order to the money: it raises the invoice,
// records the payment, and derives the balance the quotation email has been promising since long
// before anything recorded it.
//
// ── THE ONE PROPERTY WORTH A REAL DATABASE ──────────────────────────────────
//
// `markPaymentReceived` says in its own comment that it is "safe to call more than once (Stripe may
// deliver a webhook multiple times)". Everything here follows from that sentence:
//
//   - a second call must NOT raise a second invoice     (receivable doubles)
//   - a second call must NOT record a second payment    (invoice over-settles, revenue over-reports,
//                                                        customer is chased for money already paid)
//   - a second call must still return the SAME balance  (or the agent reports a different number
//                                                        for the same order on a retry)
//
// Those are not testable against a stub. A unique index either exists and bites, or it does not,
// and the whole guard is the index — a check-before-insert is a prediction.
//
// Exit 0 = every assertion passed. Exit 3 = could not execute (no Postgres binaries), NOT a pass.

'use strict';

const { pgBinCandidates, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');
const { execFileSync } = require('child_process');
const fs = require('fs');

const PGPORT = 55449;
let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { console.log(`  FAIL  ${m}`); fail += 1; };

let temp = null;
function startCluster() {
  const dir = pgBinCandidates()[0];
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/prpa-chain-');
  const asPostgres = process.getuid && process.getuid() === 0;
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  const run = (cmd) => execFileSync('sh', ['-c', asPostgres ? `su postgres -c ${JSON.stringify(cmd)}` : cmd],
    { env, encoding: 'utf8', stdio: 'pipe' });
  try {
    if (asPostgres) execFileSync('chown', ['-R', 'postgres', base]);
    run(`PATH=${dir}:$PATH initdb -D ${base}/data ${INITDB_FLAGS}`);
    run(`PATH=${dir}:$PATH pg_ctl -D ${base}/data -l ${base}/pg.log -o '-k ${base} -p ${PGPORT} -c listen_addresses=' start -w`);
  } catch (e) { console.error(`  (cluster start failed: ${e.message})`); return null; }
  temp = { base, dir, asPostgres };
  return base;
}
function stopCluster() {
  if (!temp) return;
  const env = { ...process.env, PATH: `${temp.dir}:${process.env.PATH}` };
  try {
    execFileSync('sh', ['-c', temp.asPostgres
      ? `su postgres -c "PATH=${temp.dir}:\\$PATH pg_ctl -D ${temp.base}/data -m immediate stop"`
      : `PATH=${temp.dir}:$PATH pg_ctl -D ${temp.base}/data -m immediate stop`], { env, stdio: 'pipe' });
  } catch { /* going away anyway */ }
  try { fs.rmSync(temp.base, { recursive: true, force: true }); } catch { /* temp dir */ }
}

async function main() {
  const base = startCluster();
  if (!base) {
    console.log('  --    no Postgres binaries here; this check did NOT execute');
    process.exit(EXIT_NOT_EXECUTED);
  }

  const url = `postgresql://postgres@localhost/postgres?host=${base}&port=${PGPORT}&sslmode=disable`;
  process.env.DATABASE_URL = url;
  process.env.MIGRATION_DATABASE_URL = url;
  process.env.ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'chain-check@localhost.invalid';
  process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD
    || `REPLACE_ME-disposable-${Math.random().toString(36).slice(2)}`;
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'REPLACE_ME-chain-check-only';

  const { Client } = require('pg');
  const client = new Client({ connectionString: url });
  await client.connect();
  const q = (sql, params) => client.query(sql, params);

  const res = await require('../src/lib/migrate-all').runAll(q, { seeds: false, log: () => {} });
  if (res && res.ok) ok(`the migration chain applies to an empty database`);
  else { bad(`migration chain failed: ${JSON.stringify((res && res.failed) || res)}`); stopCluster(); process.exit(1); }

  const CHAIN = require('../src/lib/office/commercial-chain');
  const co = await q(`SELECT id FROM companies WHERE slug = 'abiozen'`);
  if (co.rows.length !== 1) { bad('expected one seeded abiozen company'); stopCluster(); process.exit(1); }
  const companyId = co.rows[0].id;
  const ctx = Object.freeze({ companyId });
  const deps = { query: q };

  // ── 1. THE GUARD EXISTS AS AN INDEX, NOT AS AN INTENTION ─────────────────
  {
    const idx = await q(`SELECT indexdef FROM pg_indexes
       WHERE schemaname='public' AND indexname='uq_payments_invoice_reference'`);
    if (idx.rows.length) ok('uq_payments_invoice_reference exists — the duplicate guard is an index');
    else bad('uq_payments_invoice_reference is MISSING — duplicate protection is only a prediction');
    if (idx.rows.length && /reference IS NOT NULL/i.test(idx.rows[0].indexdef)) {
      ok('it is PARTIAL on reference IS NOT NULL — a manual cash payment with no reference is not blocked');
    } else bad('the index is not partial — two legitimate reference-less payments would be refused');
  }

  // ── 2. THE FIRST CALL RAISES AND PART-SETTLES ────────────────────────────
  //
  // The real shape: a $25,000 order with a 50% advance. The invoice is for the FULL amount, because
  // an invoice is what the customer owes; the advance is a payment against it. Raising it for the
  // advance alone would show a half-paid order as settled and leave the balance attached to nothing.
  const ORDER = 'ABZ-Q-2026-0042';
  const first = await CHAIN.recordConfirmedOrderMoney(ctx, {
    orderRef: ORDER,
    customerName: 'Vertex Pharmaceuticals',
    customerEmail: 'procurement@vrtx.example',
    orderTotalCents: 2500000,
    amountCents: 1250000,
    method: 'wire',
    reference: 'inquiry:inq-42:advance',
    recordedBy: 'check-commercial-chain-db.js',
  }, deps);

  if (first.ok && first.invoice && !first.duplicate) ok('first call raises the invoice and records the advance');
  else bad(`first call: ${JSON.stringify({ ok: first.ok, error: first.error, dup: first.duplicate })}`);
  if (first.invoice && first.invoice.status === 'part_paid') {
    ok('a 50% advance leaves the invoice PART_PAID — derived from the payment, not asserted');
  } else bad(`invoice status is ${first.invoice && first.invoice.status}, expected part_paid`);
  if (first.balance && first.balance.balanceCents === 1250000) {
    ok(`the balance the quotation email promises is now a RECORD: ${first.balance.balanceCents} cents`);
  } else bad(`balance reads ${JSON.stringify(first.balance)}`);
  if (first.invoice && Number(first.invoice.total_cents) === 2500000) {
    ok('the invoice is for the ORDER TOTAL, not the advance');
  } else bad(`invoice total is ${first.invoice && first.invoice.total_cents}, expected 2500000`);

  // ── 3. THE REDELIVERY. THIS IS THE ASSERTION THE FILE EXISTS FOR ─────────
  {
    const before = await q(
      `SELECT (SELECT COUNT(*)::int FROM invoices WHERE company_id=$1) AS inv,
              (SELECT COUNT(*)::int FROM payments WHERE company_id=$1) AS pay`, [companyId]);

    const again = await CHAIN.recordConfirmedOrderMoney(ctx, {
      orderRef: ORDER,
      customerName: 'Vertex Pharmaceuticals',
      orderTotalCents: 2500000,
      amountCents: 1250000,
      method: 'wire',
      reference: 'inquiry:inq-42:advance',
      recordedBy: 'check-commercial-chain-db.js',
    }, deps);

    const after = await q(
      `SELECT (SELECT COUNT(*)::int FROM invoices WHERE company_id=$1) AS inv,
              (SELECT COUNT(*)::int FROM payments WHERE company_id=$1) AS pay`, [companyId]);

    if (after.rows[0].inv === before.rows[0].inv) ok('REDELIVERY: no second invoice — the receivable did not double');
    else bad(`a redelivery raised a second invoice (${before.rows[0].inv} → ${after.rows[0].inv})`);
    if (after.rows[0].pay === before.rows[0].pay) ok('REDELIVERY: no second payment — the invoice did not over-settle');
    else bad(`a redelivery recorded a second payment (${before.rows[0].pay} → ${after.rows[0].pay})`);
    if (again.ok && again.duplicate === true) ok('the redelivery is REPORTED as a duplicate, not silently swallowed');
    else bad(`redelivery returned ${JSON.stringify({ ok: again.ok, dup: again.duplicate })}`);
    if (again.balance && again.balance.balanceCents === 1250000) {
      ok('and it reports the SAME balance — a retry does not change the number');
    } else bad(`redelivery balance reads ${JSON.stringify(again.balance)}`);
  }

  // ── 4. THE BALANCE PAYMENT SETTLES IT, AND IS NOT A DUPLICATE ────────────
  {
    const balancePay = await CHAIN.recordOrderPayment(ctx, {
      orderRef: ORDER,
      customerName: 'Vertex Pharmaceuticals',
      orderTotalCents: 2500000,
      amountCents: 1250000,
      method: 'wire',
      reference: 'inquiry:inq-42:balance',   // a DIFFERENT reference — a real second payment
      recordedBy: 'check-commercial-chain-db.js',
    }, deps);
    if (balancePay.payment && !balancePay.duplicate) {
      ok('a payment with a DIFFERENT reference is accepted — the guard dedupes, it does not block');
    } else bad('the balance payment was wrongly treated as a duplicate');
    if (balancePay.invoice && balancePay.invoice.status === 'paid') {
      ok('the invoice becomes PAID only once payments reach the total');
    } else bad(`invoice is ${balancePay.invoice && balancePay.invoice.status} after full payment`);

    const bal = await CHAIN.orderBalance(ctx, { orderRef: ORDER }, deps);
    if (bal && bal.balanceCents === 0) ok('nothing outstanding on a fully paid order');
    else bad(`balance after full payment reads ${JSON.stringify(bal)}`);

    const rev = await require('../src/lib/office/commercial-records').revenueRecognised(ctx, {}, deps);
    if (rev.collected_cents === 2500000) ok(`revenue now reports COLLECTED cash: ${rev.collected_cents} cents`);
    else bad(`revenue reads ${JSON.stringify(rev)}`);
  }

  // ── 5. A PAYMENT WITH NO REFERENCE IS REFUSED, NOT GUESSED ───────────────
  {
    let refused = false;
    try {
      await CHAIN.recordOrderPayment(ctx, {
        orderRef: 'ABZ-Q-2026-0099', customerName: 'x', orderTotalCents: 1000,
        amountCents: 1000, recordedBy: 't',
      }, deps);
    } catch (e) { refused = /idempotency key/.test(e.message); }
    if (refused) ok('a payment with NO reference is refused — it could not be deduplicated on a retry');
    else bad('a payment with no reference was accepted');
  }

  // ── 6. FULFILLMENT IS IDEMPOTENT TOO — ONE SHIPMENT NOTIFIED TWICE ───────
  {
    const f1 = await CHAIN.openFulfillmentForOrder(ctx, {
      orderRef: ORDER, description: '5 kg C13-labelled internal standard',
      quantity: 5, unit: 'kg', carrier: 'FedEx', trackingNumber: 'FX-42',
      status: 'shipped', shippedAt: new Date().toISOString(), createdBy: 'check',
    }, deps);
    const f2 = await CHAIN.openFulfillmentForOrder(ctx, {
      orderRef: ORDER, description: '5 kg C13-labelled internal standard', createdBy: 'check',
    }, deps);
    if (f1.created && !f2.created && f1.fulfillment.id === f2.fulfillment.id) {
      ok('a shipment notified twice is ONE fulfillment');
    } else bad('a repeat shipment notification created a second fulfillment');
    if (f1.fulfillment && f1.fulfillment.invoice_id) {
      ok('the fulfillment is linked to the order\'s invoice');
    } else bad('the fulfillment did not pick up its invoice');
  }

  // ── 7. CROSS-TENANT ───────────────────────────────────────────────────────
  {
    await q(`INSERT INTO companies (id, slug, display_name, status)
             VALUES ('co-chain-other', 'chain-other', 'Other Co', 'active')
             ON CONFLICT (id) DO NOTHING`);
    const other = Object.freeze({ companyId: 'co-chain-other' });
    const bal = await CHAIN.orderBalance(other, { orderRef: ORDER }, deps);
    if (bal === null) ok('CROSS-TENANT: another company cannot read this order\'s balance');
    else bad(`another company read the balance: ${JSON.stringify(bal)}`);

    // And its own invoice for the same order ref is a separate document, not a collision.
    const mine = await CHAIN.raiseInvoiceForOrder(other, {
      orderRef: ORDER, customerName: 'Other Co customer', totalCents: 100, createdBy: 'check',
    }, deps);
    if (mine.created) ok('two companies may each invoice the same order reference');
    else bad('a second company could not raise its own invoice for the same reference');

    // THE FIXTURE COMPANY IS STOOD DOWN BEFORE THE AGENT SEQUENCE RUNS.
    //
    // Not tidiness — it is required, and the reason is worth keeping. The inquiry agent resolves its
    // company through resolveSoleCompanyForAgent, which REFUSES with `ambiguous_company` whenever more
    // than one company is active: "which board this employee may work is UNKNOWN. Refusing rather than
    // picking one." Leaving this fixture active made every money path in block 9 refuse — the resolver
    // behaving exactly as designed, and my own test ordering at fault.
    //
    // It is left here, named, because the same condition in production would mean orders continue to
    // ship while nothing is booked. See the note in commercial-chain.js.
    await q(`UPDATE companies SET status = 'archived' WHERE id = 'co-chain-other'`);
  }

  // ── 8. THE NUMBER IS DERIVED, WHICH IS WHY A RETRY COLLIDES ──────────────
  {
    const a = CHAIN.invoiceNumberFor('ABZ-Q-2026-0042');
    const b = CHAIN.invoiceNumberFor('ABZ-Q-2026-0042');
    if (a === b && a === 'INV-ABZ-Q-2026-0042') ok(`the invoice number is derived, not generated: ${a}`);
    else bad(`invoiceNumberFor is not stable: ${a} vs ${b}`);
    let threw = false;
    try { CHAIN.invoiceNumberFor('   '); } catch { threw = true; }
    if (threw) ok('an empty order reference is refused rather than invoiced as "INV-"');
    else bad('an empty order reference produced an invoice number');
  }

  // ── 9. THE WHOLE SEQUENCE, THROUGH THE AGENT THAT RUNS IT ────────────────
  //
  // Items 2–8 exercise the chain directly. This exercises the path a real order takes: the inquiry
  // agent's own markShipped → markDelivered → recordBalancePayment, which until 2026-12-14 did not
  // exist — `shipped` and `completed` were in the status vocabulary and in the funnel map, and
  // nothing ever set them, so production was a dead end.
  //
  // Run against a seeded inquiry rather than a mock, because the refusals are the point: shipping
  // something unpaid, delivering something unshipped, and overpaying an invoice are all business
  // errors, and a record that agreed with them would be worse than no record.
  {
    const INQ = 'inq-chain-check-1';
    const QREF = 'ABZ-Q-2026-0077';
    await q(`INSERT INTO inquiries (id, buyer_email, buyer_company, buyer_name, molecule_name,
               quantity_requested, quantity_unit, order_value_usd, advance_amount, quote_ref,
               status, source)
             VALUES ($1,'procurement@merck.example','Merck KGaA','A Buyer','C13-Glucose',
               5,'kg',25000,12500,$2,'new','manual')
             ON CONFLICT (id) DO NOTHING`, [INQ, QREF]);

    const AG = require('../src/lib/agents/inquiry-agent');

    // A. shipping an order that is not in production is REFUSED, not forced.
    const tooEarly = await AG.markShipped(INQ, { carrier: 'FedEx' });
    if (tooEarly && tooEarly.refused === 'not_in_production') {
      ok('an order that is not paid or in production is REFUSED shipment');
    } else bad(`markShipped on a 'new' inquiry returned ${JSON.stringify(tooEarly)}`);

    // B. delivery before shipment is refused too.
    await q(`UPDATE inquiries SET status='in_production' WHERE id=$1`, [INQ]);
    const noShip = await AG.markDelivered(INQ);
    if (noShip && noShip.refused === 'not_shipped') ok('delivery before shipment is REFUSED');
    else bad(`markDelivered before shipment returned ${JSON.stringify(noShip)}`);

    // C. the advance, then shipment.
    const ctxA = ctx;
    await CHAIN.recordOrderPayment(ctxA, {
      orderRef: QREF, customerName: 'Merck KGaA', orderTotalCents: 2500000,
      amountCents: 1250000, method: 'wire', reference: `inquiry:${INQ}:advance`, recordedBy: 'check',
    }, deps);

    const shipped = await AG.markShipped(INQ, { carrier: 'DHL', trackingNumber: 'DH-77' });
    if (shipped && shipped.ok && shipped.status === 'shipped') ok('markShipped moves the order to shipped');
    else bad(`markShipped returned ${JSON.stringify(shipped && { ok: shipped.ok, status: shipped.status })}`);
    if (shipped && shipped.balance && shipped.balance.balanceCents === 1250000) {
      ok(`at shipment the balance due is a RECORD: ${shipped.balance.balanceCents} cents`);
    } else bad(`shipment balance reads ${JSON.stringify(shipped && shipped.balance)}`);

    const ful = await q(
      `SELECT status, carrier, tracking_number FROM commercial_fulfillments
        WHERE company_id=$1 AND order_ref=$2`, [companyId, QREF]);
    if (ful.rows.length === 1 && ful.rows[0].status === 'shipped' && ful.rows[0].carrier === 'DHL') {
      ok('a fulfillment exists with its carrier and tracking number');
    } else bad(`fulfillment reads ${JSON.stringify(ful.rows)}`);

    // D. shipping twice is one shipment.
    const twice = await AG.markShipped(INQ, { carrier: 'DHL' });
    const fulCount = await q(
      `SELECT COUNT(*)::int n FROM commercial_fulfillments WHERE company_id=$1 AND order_ref=$2`,
      [companyId, QREF]);
    if (twice && twice.already && fulCount.rows[0].n === 1) {
      ok('a shipment notified twice stays ONE shipment');
    } else bad(`second markShipped: ${JSON.stringify(twice)} fulfillments=${fulCount.rows[0].n}`);

    // E. delivery.
    const delivered = await AG.markDelivered(INQ);
    const fulD = await q(
      `SELECT status, delivered_at FROM commercial_fulfillments WHERE company_id=$1 AND order_ref=$2`,
      [companyId, QREF]);
    if (delivered && delivered.ok && fulD.rows[0] && fulD.rows[0].status === 'delivered'
        && fulD.rows[0].delivered_at) {
      ok('markDelivered closes the fulfillment with a delivery date');
    } else bad(`delivery: ${JSON.stringify(delivered)} / ${JSON.stringify(fulD.rows)}`);

    // F. the balance. Defaulted, so a caller that knows only "they paid the balance" cannot overpay.
    const bal = await AG.recordBalancePayment(INQ);
    if (bal && bal.ok && bal.invoice_status === 'paid' && bal.balance.balanceCents === 0) {
      ok('recordBalancePayment settles exactly what was outstanding — invoice PAID, balance zero');
    } else bad(`balance payment: ${JSON.stringify(bal)}`);

    // G. and paying the balance twice does not overpay.
    const balAgain = await AG.recordBalancePayment(INQ);
    const paySum = await q(
      `SELECT COALESCE(SUM(p.amount_cents),0)::bigint total FROM payments p
         JOIN invoices i ON i.id=p.invoice_id
        WHERE i.company_id=$1 AND i.invoice_number=$2`, [companyId, `INV-${QREF}`]);
    if (Number(paySum.rows[0].total) === 2500000) {
      ok('paying the balance twice does NOT overpay the invoice');
    } else bad(`payments total ${paySum.rows[0].total}, expected 2500000 — ${JSON.stringify(balAgain)}`);

    const finalInq = await q(`SELECT status FROM inquiries WHERE id=$1`, [INQ]);
    if (finalInq.rows[0].status === 'completed') {
      ok('the inquiry ends at COMPLETED — a status nothing could reach before today');
    } else bad(`inquiry ended at ${finalInq.rows[0].status}`);

    // Cleanup: exactly the rows this block created, by id.
    await q(`DELETE FROM inquiries WHERE id = $1`, [INQ]);
  }

  await client.end();
  stopCluster();
  if (fail) { console.log(`\nFAIL  ${fail} assertion(s) failed`); process.exit(1); }
  console.log('\nPASS  a confirmed order raises one invoice and one payment however many times the '
    + 'webhook arrives, the balance is a record rather than a sentence, and revenue counts cash');
  process.exit(0);
}

main().catch((e) => { console.error(`  FAIL  ${e.message}`); stopCluster(); process.exit(1); });
