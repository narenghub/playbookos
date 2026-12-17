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

  // ── 9b. ACCEPTANCE WITH CARD PAYMENT LINKS DISABLED (founder directive 2026-12-16) ──
  //
  // A buyer's "ACCEPTED" used to create a live Stripe Payment Link with PlayNexa's own key,
  // outside Abiozen's card controls, and to mark the inquiry payment_link_sent before any email
  // left. With the switch off (its default): no Stripe call at all, an honest payment_pending, and
  // the order still proceeds through a recorded non-card payment to invoice and production.
  {
    const INQ2 = 'inq-chain-check-accept';
    const QREF2 = 'ABZ-Q-2026-0091';
    await q(`INSERT INTO inquiries (id, buyer_email, buyer_company, buyer_name, molecule_name,
               quantity_requested, quantity_unit, order_value_usd, quote_ref, status, source)
             VALUES ($1,'buyer@lab.example','Example Lab','B Buyer','C13-Glucose',
               1,'kg',4000,$2,'quote_sent','manual') ON CONFLICT (id) DO NOTHING`, [INQ2, QREF2]);
    const AG = require('../src/lib/agents/inquiry-agent');
    const savedFetch = global.fetch;
    const savedKey = process.env.STRIPE_SECRET_KEY;
    const savedSwitch = process.env.PLAYNEXA_CARD_PAYMENT_LINKS;
    const stripeCalls = [];
    global.fetch = async (url, opts) => {
      if (String(url).includes('api.stripe.com')) { stripeCalls.push(String(url)); throw new Error('stripe must not be called'); }
      return savedFetch(url, opts);
    };
    process.env.STRIPE_SECRET_KEY = 'sk_test_check_only_not_a_real_key';   // configured, so only the switch stops it
    delete process.env.PLAYNEXA_CARD_PAYMENT_LINKS;
    try {
      const acc = await AG.handleAcceptance(INQ2);
      const row = (await q(`SELECT status, payment_link_url, advance_amount FROM inquiries WHERE id=$1`, [INQ2])).rows[0];
      if (stripeCalls.length === 0) ok('acceptance with card links disabled makes NO Stripe call, even with a key configured');
      else bad(`acceptance called Stripe: ${JSON.stringify(stripeCalls)}`);
      if (acc && acc.accepted && acc.card_links === 'disabled' && acc.payment_link === null) {
        ok('acceptance is still recorded: accepted, card links reported as disabled, no link');
      } else bad(`handleAcceptance returned ${JSON.stringify(acc)}`);
      if (row && row.status === 'payment_pending' && row.payment_link_url === null && Number(row.advance_amount) === 2000) {
        ok('the inquiry is payment_pending with the 50% advance recorded — never payment_link_sent');
      } else bad(`inquiry after acceptance: ${JSON.stringify(row)}`);
      const direct = await AG.createStripePaymentLink({ amountCents: 100, productName: 'x' });
      if (direct && direct.error && /disabled/.test(direct.error) && stripeCalls.length === 0) {
        ok('createStripePaymentLink itself refuses while the switch is off — no caller can bypass it');
      } else bad(`createStripePaymentLink with the switch off returned ${JSON.stringify(direct)}`);
      process.env.PLAYNEXA_CARD_PAYMENT_LINKS = 'true';      // not the exact word: still off
      const near = await AG.createStripePaymentLink({ amountCents: 100, productName: 'x' });
      if (near && near.error && stripeCalls.length === 0) ok("a near-miss value ('true') does not turn card links on");
      else bad(`'true' enabled card links: ${JSON.stringify(near)}`);
      delete process.env.PLAYNEXA_CARD_PAYMENT_LINKS;

      // The order still proceeds: a recorded non-card payment raises the invoice and starts production.
      const paid = await AG.markPaymentReceived(INQ2, { amount: 2000 });
      const after = (await q(`SELECT status FROM inquiries WHERE id=$1`, [INQ2])).rows[0];
      const inv = await q(`SELECT COUNT(*)::int n FROM invoices WHERE company_id=$1 AND order_ref=$2`, [companyId, QREF2]);
      if (after.status === 'in_production' && inv.rows[0].n === 1) {
        ok('a recorded non-card payment still invoices the order and moves it into production');
      } else bad(`after payment: status=${after.status} invoices=${inv.rows[0].n} result=${JSON.stringify(paid && { ok: paid.ok, error: paid.error })}`);
    } finally {
      global.fetch = savedFetch;
      if (savedKey === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = savedKey;
      if (savedSwitch === undefined) delete process.env.PLAYNEXA_CARD_PAYMENT_LINKS; else process.env.PLAYNEXA_CARD_PAYMENT_LINKS = savedSwitch;
      await q(`DELETE FROM inquiries WHERE id = $1`, [INQ2]);
    }
  }

  // ── 10. FINANCIAL OWNERSHIP: MAPPING, DURABLE TASKS, BLOCKED FULFILLMENT ──
  //
  // Founder authorization 2026-12-14 item 5. Three properties, each answering a defect that was
  // real in this codebase this morning:
  //
  //   mapping    a second active company made every money path refuse with `ambiguous_company`
  //   durable    the failure was a console line, so the books stopped silently while orders ran
  //   blocked    nothing stopped the shipment, so goods left against an unrecorded payment
  {
    const FO = require('../src/lib/office/financial-ownership');
    const AGENT = 'abiozen-inquiry-agent';

    // A. with one active company and no mapping, the sole-company rule still answers — a
    //    single-company deployment must keep working untouched.
    const sole = await FO.resolveCompanyForAgent(AGENT, deps);
    if (sole.companyId === companyId && sole.basis === 'sole_active_company') {
      ok('an unmapped agent resolves by the sole-company rule, and says that is the basis');
    } else bad(`unmapped resolve returned ${JSON.stringify(sole)}`);

    // B. activate a second company: the sole rule must now REFUSE rather than pick.
    await q(`UPDATE companies SET status='active' WHERE id='co-chain-other'`);
    const ambiguous = await FO.resolveCompanyForAgent(AGENT, deps);
    if (ambiguous.refusal === 'ambiguous_company') {
      ok('with two active companies an UNMAPPED agent is refused, not assigned to a guess');
    } else bad(`expected ambiguous_company, got ${JSON.stringify(ambiguous)}`);
    if (ambiguous.detail && /agent_company_assignments/.test(ambiguous.detail)) {
      ok('and the refusal names the fix rather than only the problem');
    } else bad('the refusal does not say how to resolve it');

    // C. an explicit mapping resolves it — THE POINT OF ITEM 5.
    await FO.assignAgentToCompany(ctx, { agentName: AGENT, assignedBy: 'check', note: 'acceptance' }, deps);
    const mapped = await FO.resolveCompanyForAgent(AGENT, deps);
    if (mapped.companyId === companyId && mapped.basis === 'explicit_mapping') {
      ok('a MAPPED agent resolves correctly even with two active companies');
    } else bad(`mapped resolve returned ${JSON.stringify(mapped)}`);

    // D. the mapping is idempotent and re-assignable.
    const again = await FO.assignAgentToCompany(ctx, { agentName: AGENT, assignedBy: 'check2' }, deps);
    const count = await q(`SELECT COUNT(*)::int n FROM agent_company_assignments WHERE agent_name=$1`, [AGENT]);
    if (again && count.rows[0].n === 1) ok('re-assigning an agent updates its one row rather than adding another');
    else bad(`assignment rows: ${count.rows[0].n}`);

    // E. a money failure becomes a DURABLE task.
    const t1 = await FO.openReconciliationTask(ctx, {
      orderRef: 'ABZ-Q-2026-0500', inquiryId: 'inq-500', stage: 'payment',
      amountCents: 500000, error: 'company unresolved: ambiguous_company',
    }, deps);
    if (t1.ok && t1.task && t1.task.attempts === 1) ok('a financial failure opens a durable reconciliation task');
    else bad(`task open returned ${JSON.stringify(t1)}`);

    // F. a REPEATED failure raises attempts on the same task — a hundred copies of one problem
    //    reads as noise and gets ignored.
    const t2 = await FO.openReconciliationTask(ctx, {
      orderRef: 'ABZ-Q-2026-0500', inquiryId: 'inq-500', stage: 'payment',
      amountCents: 500000, error: 'company unresolved: ambiguous_company',
    }, deps);
    const tCount = await q(
      `SELECT COUNT(*)::int n FROM financial_reconciliation_tasks
        WHERE company_id=$1 AND order_ref='ABZ-Q-2026-0500' AND status='open'`, [companyId]);
    if (t2.ok && t2.task.attempts === 2 && tCount.rows[0].n === 1) {
      ok('a repeated failure raises attempts to 2 on ONE task, not a queue of duplicates');
    } else bad(`repeat: attempts=${t2.task && t2.task.attempts} open=${tCount.rows[0].n}`);

    // G. FULFILLMENT IS BLOCKED while that task is open. The expensive direction.
    const blocked = await FO.fulfillmentAllowed(ctx, { orderRef: 'ABZ-Q-2026-0500' }, deps);
    if (!blocked.allowed && blocked.reason === 'open_reconciliation_task') {
      ok('fulfillment is BLOCKED while a financial record is unresolved');
    } else bad(`fulfillmentAllowed returned ${JSON.stringify(blocked)}`);

    // H. an order with no invoice at all is also blocked — nothing records what is owed.
    const noInv = await FO.fulfillmentAllowed(ctx, { orderRef: 'ABZ-Q-2026-0600' }, deps);
    if (!noInv.allowed && noInv.reason === 'no_invoice') ok('an order with NO invoice cannot ship');
    else bad(`no-invoice case returned ${JSON.stringify(noInv)}`);

    // I. resolving the task unblocks it — but the order still needs an invoice, which is the
    //    correct remaining objection rather than a blanket allow.
    const open = await FO.openReconciliationTasks(ctx, {}, deps);
    if (open.length >= 1) ok(`the founder's queue lists ${open.length} open task(s)`);
    else bad('the open-task queue is empty after opening one');
    const closed = await FO.resolveReconciliationTask(ctx, {
      id: t1.task.id, resolvedBy: 'check', resolution: 'recorded by hand',
    }, deps);
    const after = await FO.fulfillmentAllowed(ctx, { orderRef: 'ABZ-Q-2026-0500' }, deps);
    if (closed && closed.status === 'resolved' && !after.allowed && after.reason === 'no_invoice') {
      ok('resolving the task clears THAT objection and the missing invoice still blocks — no blanket allow');
    } else bad(`after resolve: ${JSON.stringify({ closed, after })}`);

    // J. a fully-booked order ships.
    const fine = await FO.fulfillmentAllowed(ctx, { orderRef: 'ABZ-Q-2026-0042' }, deps);
    if (fine.allowed) ok('an order whose money is recorded is allowed to ship');
    else bad(`a correctly booked order was blocked: ${JSON.stringify(fine)}`);

    // K. CROSS-TENANT on the task queue and on closing.
    const otherCtx = Object.freeze({ companyId: 'co-chain-other' });
    const theirs = await FO.openReconciliationTasks(otherCtx, {}, deps);
    const steal = await FO.resolveReconciliationTask(otherCtx, {
      id: t2.task.id, resolvedBy: 'attacker', resolution: 'x',
    }, deps);
    if (theirs.length === 0 && steal === null) {
      ok('CROSS-TENANT: another company sees no tasks and cannot close one by guessing its id');
    } else bad(`cross-tenant: saw ${theirs.length}, steal=${JSON.stringify(steal)}`);

    // L. FAILS CLOSED. An unevaluable check must refuse, not permit.
    const brokenDeps = { query: () => { throw new Error('database unreachable'); } };
    const failClosed = await FO.fulfillmentAllowed(ctx, { orderRef: 'ABZ-Q-2026-0042' }, brokenDeps);
    if (!failClosed.allowed && failClosed.reason === 'check_failed') {
      ok('FAILS CLOSED: a check that cannot be evaluated refuses the shipment');
    } else bad(`fail-closed returned ${JSON.stringify(failClosed)}`);

    // Stand the fixture company down again and remove exactly the rows this block created, by id.
    await q(`UPDATE companies SET status='archived' WHERE id='co-chain-other'`);
    await q(`DELETE FROM financial_reconciliation_tasks WHERE id = ANY($1)`, [[t1.task.id, t2.task.id]]);
    await q(`DELETE FROM agent_company_assignments WHERE agent_name = $1`, [AGENT]);
  }

  await client.end();
  stopCluster();
  if (fail) { console.log(`\nFAIL  ${fail} assertion(s) failed`); process.exit(1); }
  console.log('\nPASS  a confirmed order raises one invoice and one payment however many times the '
    + 'webhook arrives, the balance is a record rather than a sentence, and revenue counts cash');
  process.exit(0);
}

main().catch((e) => { console.error(`  FAIL  ${e.message}`); stopCluster(); process.exit(1); });
