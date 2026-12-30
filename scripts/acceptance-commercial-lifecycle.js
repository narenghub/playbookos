#!/usr/bin/env node
/*
 * acceptance-commercial-lifecycle.js — one integrated commercial lifecycle,
 * end to end, through the real service paths against a disposable database.
 *
 *   node scripts/acceptance-commercial-lifecycle.js;  echo $?
 *
 * Supplier provenance → quote capture → landed cost and margin → quote-to-order
 * lineage → invoice and payment → fulfilment gate → holds.
 *
 * ── NO .catch() ANYWHERE IN THIS FILE, DELIBERATELY ─────────────────────────
 *
 * The first version of this script reported 10 green checks against a database
 * whose RFQ row had never been created. A `.catch()` fallback swallowed the
 * real insert error — rfq_requests has `target_quantity`, not `quantity` — and
 * the fallback itself then violated molecule_name NOT NULL. Every later
 * assertion passed against a fixture that did not exist.
 *
 * A swallowed insert error hides a schema mismatch. If an insert here fails,
 * this script must crash, loudly, at that line.
 *
 * Synthetic fixtures only. No provider, no network, no model spend.
 * Exit: 0 all passed · 1 a failure · 3 nothing executed (NOT a pass).
 */
'use strict';

const DISPOSABLE = require('./lib/pg-disposable');
const crypto = require('node:crypto');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`  ok    ${m}`); } else { fail++; console.log(`  FAIL  ${m}`); } };

(async () => {
  let cluster;
  try { cluster = await DISPOSABLE.create({ label: 'commercial-lifecycle' }); }
  catch (e) {
    console.log(`  --    no disposable Postgres: ${e.message}`);
    console.log('  --    NOT EXECUTED — this is not a pass.');
    process.exit(3);
  }

  // Set before any src/ require: db.js opens a Pool at import time.
  process.env.DATABASE_URL = cluster.url;
  process.env.MIGRATION_DATABASE_URL = cluster.url;
  process.env.ADMIN_EMAIL = 'fixture-admin@fixture.invalid';
  process.env.ADMIN_PASSWORD = crypto.randomBytes(24).toString('hex');
  process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');

  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: cluster.url });
  const query = (sql, params) => pool.query(sql, params);

  const ACTOR = 'fixture-admin@fixture.invalid';
  const SUP = 'sup-' + crypto.randomBytes(4).toString('hex');
  const RFQ = 'rfq-' + crypto.randomBytes(4).toString('hex');
  const INQ = 'inq-' + crypto.randomBytes(4).toString('hex');
  const QUOTE = 'qt-' + crypto.randomBytes(4).toString('hex');
  const ORDER = 'ord-' + crypto.randomBytes(4).toString('hex');
  const CO = 'co-' + crypto.randomBytes(4).toString('hex');

  try {
    // ───────────────────────────────── 1. the migration chain creates it all
    const { runAll } = require('../src/lib/migrate-all');
    const mig = await runAll(query, { seeds: false, log: () => {} });
    ok(mig && mig.ok, 'the shipped migration chain applies');

    const supCols = (await query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name='suppliers' AND column_name LIKE 'provenance%'`)).rows.map(r => r.column_name).sort();
    ok(supCols.length === 4, `the CHAIN created all four supplier provenance columns (${supCols.join(', ')})`);

    const qCols = (await query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name='rfq_responses'
          AND column_name IN ('price_amount_minor','price_currency','price_basis',
                              'price_pack_size','incoterm','quote_valid_until','quote_evidence')`)).rows;
    ok(qCols.length === 7, `the CHAIN created all seven quote columns (${qCols.length}/7)`);

    const legacy = (await query(
      `SELECT data_type FROM information_schema.columns
        WHERE table_name='rfq_responses' AND column_name='price_per_kg'`)).rows[0];
    ok(legacy && legacy.data_type === 'real',
      'legacy price_per_kg is UNTOUCHED and still real — existing readers keep working');

    // ───────────────────────────────────────── 2. supplier provenance
    const SE = require('../src/lib/commercial/supplier-evidence');

    await query(
      `INSERT INTO suppliers (id, name, country, region, contact_email, created_at, updated_at)
       VALUES ($1,'Fixture Supplier Ltd','IN','india','fixture@fixture.invalid',NOW(),NOW())`,
      [SUP]);

    const dflt = (await query('SELECT provenance, provenance_evidence FROM suppliers WHERE id=$1', [SUP])).rows[0];
    ok(dflt.provenance === 'unverified', 'a new supplier row defaults to unverified');
    ok(dflt.provenance_evidence === null, 'and carries no evidence');

    const r1 = await SE.recordSupplierProvenance(query, { provenance: 'verified_correspondence', evidence: 'x', actor: ACTOR });
    ok(!r1.ok && r1.reason === 'no_supplier_id', 'provenance without a supplier id is refused');

    const r2 = await SE.recordSupplierProvenance(query, { supplierId: SUP, provenance: 'verified_correspondence', evidence: 'x' });
    ok(!r2.ok && r2.reason === 'no_actor', 'provenance with no actor is refused — an unattributed vouch is not a vouch');

    const r3 = await SE.recordSupplierProvenance(query, { supplierId: SUP, provenance: 'totally_real', evidence: 'x', actor: ACTOR });
    ok(!r3.ok && r3.reason === 'unknown_provenance', 'an invented provenance level is refused');
    ok(Array.isArray(r3.permitted) && r3.permitted.includes('seed'), 'and the permitted set is returned');

    const r4 = await SE.recordSupplierProvenance(query, { supplierId: SUP, provenance: 'verified_correspondence', actor: ACTOR });
    ok(!r4.ok && r4.reason === 'no_evidence',
      'claiming a supplier is real without saying what that rests on is refused');

    const r5 = await SE.recordSupplierProvenance(query, { supplierId: 'sup-nope', provenance: 'seed', actor: ACTOR });
    ok(!r5.ok && r5.reason === 'no_such_supplier', 'provenance on an unknown supplier is refused');

    const r6 = await SE.recordSupplierProvenance(query, {
      supplierId: SUP, provenance: 'verified_correspondence',
      evidence: 'Supplier reply received 2026-10-15, read by the account owner', actor: ACTOR,
    });
    ok(r6.ok, 'a vouch with an actor and evidence is recorded');

    const stored = (await query(
      'SELECT provenance, provenance_evidence, provenance_set_by, provenance_set_at FROM suppliers WHERE id=$1',
      [SUP])).rows[0];
    ok(stored.provenance === 'verified_correspondence', 'the level persisted');
    ok(/2026-10-15/.test(stored.provenance_evidence), 'the evidence persisted');
    ok(stored.provenance_set_by === ACTOR, 'the actor persisted');
    ok(stored.provenance_set_at !== null, 'the timestamp persisted');

    const bad = await query(
      `UPDATE suppliers SET provenance='fabricated' WHERE id=$1`, [SUP]).then(() => false, () => true);
    ok(bad, 'the DATABASE refuses an off-list provenance — not just the module');

    // ───────────────────────────────────────── 3. capability vs quotation
    await query(
      `INSERT INTO rfq_requests (id, molecule_name, cas_number, target_quantity, target_purity, created_at)
       VALUES ($1,'Fixture Molecule','0000-00-0','1 g','99%',NOW())`,
      [RFQ]);

    const cap = await SE.recordSupplierQuote(query, {
      rfqId: RFQ, supplierId: SUP, supplierName: 'Fixture Supplier Ltd',
      pricePackSize: '500 g', purityOffered: '99%',
    });
    ok(cap.ok && cap.classification === 'capability',
      'a reply with a pack size and no price is stored as a CAPABILITY statement');
    ok(cap.missing.length === 5, `and names all five missing fields (${cap.missing.length})`);

    const quoteId = 'rsp-' + crypto.randomBytes(4).toString('hex');
    const q = await SE.recordSupplierQuote(query, {
      id: quoteId, rfqId: RFQ, supplierId: SUP, supplierName: 'Fixture Supplier Ltd',
      priceAmountMinor: 25000, priceCurrency: 'USD', priceBasis: 'per_g',
      pricePackSize: '1 g', incoterm: 'CIF', quoteValidUntil: '2027-01-31',
      quoteEvidence: 'fixture quote',
    });
    ok(q.ok && q.classification === 'quotation', 'a reply with all five fields is a QUOTATION');
    ok(q.inserted === true, 'and is inserted');

    const replay = await SE.recordSupplierQuote(query, {
      id: quoteId, rfqId: RFQ, supplierId: SUP,
      priceAmountMinor: 25000, priceCurrency: 'USD', priceBasis: 'per_g',
      incoterm: 'CIF', quoteValidUntil: '2027-01-31',
    });
    ok(replay.ok && replay.replay === true, 'a replayed capture reports replay, not a second insert');
    const n = (await query('SELECT COUNT(*)::int c FROM rfq_responses WHERE id=$1', [quoteId])).rows[0].c;
    ok(n === 1, 'and exactly one row exists — a retried webhook cannot duplicate a quote');

    const minor = (await query('SELECT price_amount_minor, price_basis FROM rfq_responses WHERE id=$1', [quoteId])).rows[0];
    ok(Number(minor.price_amount_minor) === 25000 && minor.price_basis === 'per_g',
      'money persisted as integer minor units with its basis');

    const basisRefused = await query(
      `UPDATE rfq_responses SET price_basis='per_gram' WHERE id=$1`, [quoteId]).then(() => false, () => true);
    ok(basisRefused, 'the DATABASE refuses an off-list price basis');

    ok(SE.quoteValidity('2027-01-31', '2026-12-30').state === 'valid', 'the quote is live today');
    ok(SE.quoteValidity('2026-11-30', '2026-12-30').state === 'expired', 'a past validity reads expired');
    ok(SE.quoteValidity(null, '2026-12-30').state === 'unknown', 'no validity reads unknown, never valid');

    // ───────────────────────────────────────── 4. landed cost and margin
    const partial = SE.landedCostMinor({ unitPriceMinor: 25000, dutyMinor: 0, handlingMinor: 250, currency: 'USD' });
    ok(partial.known === false && partial.missing.includes('freightMinor'),
      'a landed cost with no freight figure is UNKNOWN, not a floor');

    const landed = SE.landedCostMinor({
      unitPriceMinor: 25000, freightMinor: 4200, dutyMinor: 625, handlingMinor: 250, currency: 'USD',
    });
    ok(landed.known && landed.landedMinor === 30075, `a complete build-up totals 30075 (${landed.landedMinor})`);

    const sell = SE.sellPriceMinor(landed.landedMinor, 0.35);
    ok(sell.known && sell.sellMinor === 46269, `sell at 35% margin is 46269 (${sell.sellMinor})`);
    ok(SE.sellPriceMinor(landed.landedMinor, 1).known === false, 'a 100% margin is refused, not divided by zero');

    // ───────────────────────────────────── 5. quote → order lineage
    const LIN = require('../src/lib/commercial/lineage');

    await query(
      `INSERT INTO inquiries (id, molecule_name, buyer_company, buyer_email,
                              quantity_requested, quantity_unit, status, created_at, updated_at)
       VALUES ($1,'Fixture Molecule','Fixture Buyer Inc','buyer@fixture.invalid',1,'g','new',NOW(),NOW())`,
      [INQ]);
    await query(
      `INSERT INTO inquiry_quotes (id, inquiry_id, molecule_name, quantity_kg,
                                   unit_price_usd, total_price_usd, status, created_at)
       VALUES ($1,$2,'Fixture Molecule',0.001,462.69,462.69,'sent',NOW())`,
      [QUOTE, INQ]);
    // recordOrderForQuote(spec, deps) — spec first, query in deps.query, and it
    // INSERTS the order itself. It is not a linking call over an existing row.
    const link = await LIN.recordOrderForQuote(
      { orderId: ORDER, quoteId: QUOTE, inquiryId: INQ, amount: 462.69 }, { query });
    ok(link && link.created === true, 'an order is created against the quote that produced it');

    const linked = (await query('SELECT quote_id, inquiry_id FROM orders WHERE id=$1', [ORDER])).rows[0];
    ok(linked.quote_id === QUOTE, 'the order carries its quote id');
    ok(linked.inquiry_id === INQ, 'and its inquiry id');

    // ON CONFLICT (quote_id) DO NOTHING — idempotent, NOT throwing. A retry is
    // absorbed and reports the order that already holds the quote.
    const ORDER2 = 'ord-' + crypto.randomBytes(4).toString('hex');
    const second = await LIN.recordOrderForQuote(
      { orderId: ORDER2, quoteId: QUOTE, inquiryId: INQ, amount: 1.00 }, { query });
    ok(second && second.duplicate === true && second.orderId === ORDER,
      'a second order for the same quote is ABSORBED and points at the first');

    const claimants = (await query('SELECT id FROM orders WHERE quote_id=$1', [QUOTE])).rows;
    ok(claimants.length === 1 && claimants[0].id === ORDER,
      'uq_orders_quote means one quote yields ONE order');

    const ghost = (await query('SELECT id FROM orders WHERE id=$1', [ORDER2])).rows;
    ok(ghost.length === 0, 'and the absorbed order id was never written at all');

    // ───────────────────────────────────── 6. invoice and payment
    const CHAIN = require('../src/lib/office/commercial-chain');
    await query(
      `INSERT INTO companies (id, slug, display_name, status, created_at)
       VALUES ($1,'fixture-abiozen','Fixture Abiozen','active',NOW())`,
      [CO]);

    // THE LINKAGE IS THE DERIVED INVOICE NUMBER, not a foreign key.
    // orderBalance resolves an invoice via CHAIN.invoiceNumberFor(orderRef),
    // and orderRef is `inq.quote_ref || orderId` — a QUOTE reference first.
    // A foreign key from invoices.order_ref to orders.id would break the
    // primary path. The first version of this script asserted the opposite
    // and was wrong twice before the code was read.
    const invNo = CHAIN.invoiceNumberFor(ORDER);
    ok(typeof invNo === 'string' && invNo.length > 0,
      `the invoice number is DERIVED from the order ref (${invNo}) — this is the linkage`);

    const INV = 'inv-' + crypto.randomBytes(4).toString('hex');

    const invAuthorless = await query(
      `INSERT INTO invoices (id, company_id, invoice_number, customer_name, order_ref,
                             currency, subtotal_cents, tax_cents, total_cents, status, created_at, updated_at)
       VALUES ($1,$2,$3,'Fixture Buyer Inc',$4,'USD',46269,0,46269,'issued',NOW(),NOW())`,
      ['inv-' + crypto.randomBytes(4).toString('hex'), CO, 'INV-AUTHORLESS', ORDER])
      .then(() => false, () => true);
    ok(invAuthorless, 'an invoice with no created_by is refused — a receivable needs an author');

    const undated = await query(
      `INSERT INTO invoices (id, company_id, invoice_number, customer_name, order_ref,
                             currency, subtotal_cents, tax_cents, total_cents, status,
                             created_by, created_at, updated_at)
       VALUES ($1,$2,$3,'Fixture Buyer Inc',$4,'USD',46269,0,46269,'issued',$5,NOW(),NOW())`,
      ['inv-' + crypto.randomBytes(4).toString('hex'), CO, 'INV-UNDATED', ORDER, ACTOR])
      .then(() => false, () => true);
    ok(undated,
      'an ISSUED invoice with no issued_at/due_at is refused — a document somebody can be asked '
      + 'to pay must carry the two dates a dispute turns on');

    await query(
      `INSERT INTO invoices (id, company_id, invoice_number, customer_name, order_ref,
                             currency, subtotal_cents, tax_cents, total_cents, status,
                             issued_at, due_at, created_by, created_at, updated_at)
       VALUES ($1,$2,$3,'Fixture Buyer Inc',$4,'USD',46269,0,46269,'issued',
               NOW(), NOW() + INTERVAL '30 days', $5, NOW(), NOW())`,
      [INV, CO, invNo, ORDER, ACTOR]);

    const tenant = (await query('SELECT company_id FROM invoices WHERE id=$1', [INV])).rows[0];
    ok(tenant.company_id === CO, 'the invoice is tenanted to its company');

    const authorless = await query(
      `INSERT INTO payments (id, company_id, invoice_id, amount_cents, currency, received_at, created_at)
       VALUES ($1,$2,$3,46269,'USD',NOW(),NOW())`,
      ['pay-' + crypto.randomBytes(4).toString('hex'), CO, INV]).then(() => false, () => true);
    ok(authorless, 'a payment with no recorded_by is refused — cash with no author is not recorded');

    await query(
      `INSERT INTO payments (id, company_id, invoice_id, amount_cents, currency, method, recorded_by, received_at, created_at)
       VALUES ($1,$2,$3,46269,'USD','wire',$4,NOW(),NOW())`,
      ['pay-' + crypto.randomBytes(4).toString('hex'), CO, INV, ACTOR]);

    const RECS = require('../src/lib/office/commercial-records');
    const CTX = require('../src/lib/office/context');

    // THE COMPANY CONTEXT IS DERIVED FROM A RUN, NEVER ASSERTED BY THE CALLER.
    // resolveCompanyContext has no company parameter: it reads agent_runs and
    // refuses when the run carries no company. A plain { companyId } object is
    // rejected outright, which is why this fixture creates a real run row.
    // fk_agent_runs_objective_company is MATCH FULL: a run that names a company
    // must name the objective it serves. The objective is seeded directly
    // because scope.setObjectiveStatus needs a context to activate one, and the
    // context is what this fixture is being built to produce. Registered as a
    // fixture in check-office-scope-discipline.js with that reasoning.
    const OBJ = 'obj-' + crypto.randomBytes(4).toString('hex');
    await query(
      `INSERT INTO objectives (id, company_id, objective, priority, autonomy_tier,
                               approval_policy, status, created_by, created_at, updated_at)
       VALUES ($1,$2,'Fixture objective for lifecycle acceptance','P2','supervised',
               'all_consequential','active',$3,NOW(),NOW())`,
      [OBJ, CO, ACTOR]);

    const RUN = crypto.randomUUID();
    await query(
      `INSERT INTO agent_runs (run_id, root_run_id, trigger, workflow, agent, product,
                               company_id, objective_id, state, started_at)
       VALUES ($1,$1,'fixture','commercial-lifecycle-acceptance','fixture-agent','abiozen',$2,$3,'RUNNING',NOW())`,
      [RUN, CO, OBJ]);

    const loose = await RECS.cashCollected({ companyId: CO }, {}, { query }).then(() => false, () => true);
    ok(loose, 'a hand-made context object is REFUSED — tenancy is not a field the caller fills in');

    const ctx = await CTX.resolveCompanyContext({ runId: RUN }, { query });
    ok(ctx && ctx.companyId === CO && Object.isFrozen(ctx),
      'the frozen context resolves from the run to the right company');

    const cash = await RECS.cashCollected(ctx, {}, { query });
    // centsToNumber validates the safe-integer range; it does NOT divide. The
    // field is named collected_cents and returns cents, so 46269 IS $462.69.
    ok(cash && cash.collected_cents === 46269,
      `collected cash reads 46269 cents = $462.69, exactly (${cash && cash.collected_cents})`);

    await query(
      `INSERT INTO payments (id, company_id, invoice_id, amount_cents, currency, method, recorded_by, received_at, created_at)
       VALUES ($1,$2,$3,10000,'EUR','wire',$4,NOW(),NOW())`,
      ['pay-' + crypto.randomBytes(4).toString('hex'), CO, INV, ACTOR]);
    const mixed = await RECS.cashCollected(ctx, {}, { query });
    ok(mixed && (mixed.cross_currency === true || (mixed.currencies || []).length > 1),
      'a second currency is DETECTED and reported, never silently summed');

    const byCur = RECS.collectedByCurrency
      ? await RECS.collectedByCurrency(ctx, {}, { query })
      : null;
    ok(byCur && Object.keys(byCur).length >= 1,
      'collectedByCurrency already gives the per-currency split — no second code path needed');

    // ───────────────────────────────────── 7. the fulfilment gate
    const FO = require('../src/lib/office/financial-ownership');

    const allowed = await FO.fulfillmentAllowed(ctx, { orderRef: ORDER }, { query });
    ok(allowed && allowed.allowed === true,
      `fulfilment is allowed when the books are clean (${allowed && allowed.reason || 'allowed'})`);

    // openReconciliationTask, NOT recordReconciliationTask. The first version
    // of this script called a function that does not exist.
    await FO.openReconciliationTask(
      ctx, { orderRef: ORDER, stage: 'invoice', error: 'fixture discrepancy' }, { query });

    const blocked = await FO.fulfillmentAllowed(ctx, { orderRef: ORDER }, { query });
    ok(blocked && blocked.allowed === false, 'an open reconciliation task BLOCKS fulfilment');
    ok(typeof blocked.reason === 'string' && blocked.reason.length > 0,
      `and says why (${blocked.reason})`);

    const taskRows = (await query(
      `SELECT COUNT(*)::int c FROM financial_reconciliation_tasks WHERE company_id=$1 AND order_ref=$2`,
      [CO, ORDER])).rows[0].c;
    ok(taskRows === 1, 'the task is durable — it survives in the table, not in memory');

    await FO.openReconciliationTask(
      ctx, { orderRef: ORDER, stage: 'invoice', error: 'same discrepancy again' }, { query });
    const taskRows2 = (await query(
      `SELECT COUNT(*)::int c FROM financial_reconciliation_tasks WHERE company_id=$1 AND order_ref=$2`,
      [CO, ORDER])).rows[0].c;
    ok(taskRows2 === 1, 'the same failure twice is ONE task, not a queue of duplicates');

    // ───────────────────────────────────── 8. holds refuse the send
    const autonomy = require('../src/lib/autonomy');
    await autonomy.migrateAutonomy(query);
    const stopped = await autonomy.stop({
      scope_type: 'capability', scope_key: 'email.send',
      reason: 'fixture hold for acceptance', actor: ACTOR,
    }, { deps: { query } });
    ok(stopped && stopped.ok !== false, 'the capability hold is recorded');

    // checkStopped returns the STOP OBJECT when refused and null when allowed.
    // There is no { stopped: bool } wrapper — a truthy return IS the refusal.
    const held = await autonomy.checkStopped(
      { capability: 'email.send', company: 'fixture-abiozen' }, { deps: { query }, consequential: true });
    ok(held && held.scope_type === 'capability' && held.scope_key === 'email.send',
      'a capability hold on email.send REFUSES the send, and names the scope that refused it');
    ok(typeof held.reason === 'string' && held.reason.length > 0, 'and carries the reason it was set');

    const free = await autonomy.checkStopped(
      { capability: 'whatsapp.send', company: 'fixture-abiozen' }, { deps: { query }, consequential: true });
    ok(free === null, 'an unheld capability returns null — the hold is specific, not a blanket');

  } finally {
    await pool.end();
    cluster.destroy();
  }

  console.log(`\n  ${pass} assertion(s) passed · ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
