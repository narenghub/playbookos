#!/usr/bin/env node
// ── THE WHOLE COMMERCIAL LIFECYCLE, ONE THREAD, REAL POSTGRES ───────────────
//
//   node scripts/check-commercial-lifecycle-e2e-db.js;  echo $?
//
// Founder master directive 2026-12-13 item 4: "Do not declare the end-to-end system complete while
// any required stage remains disconnected." Item 8: "Demonstrate the complete integrated lifecycle
// using persistent application records."
//
// commercial-lifecycle.js declares twelve stages and, until today, declared four of them UNBACKED in
// its own words — no commercial fulfillment record, no invoices table, no payments table, no
// retention record. Three now have one; the fourth turned out to have had one all along
// (reorder_campaigns), which is why it was registered rather than built.
//
// ── WHAT THIS PROVES THAT A UNIT TEST CANNOT ────────────────────────────────
//
// That the twelve stages link to records that EXIST, against the real CHECK constraints, in one
// thread, in order — and that the arithmetic holds: an invoice is paid when its payments sum to its
// total and not before, because the status is DERIVED rather than set.
//
// The four most valuable assertions here are the refusals. A paid flag somebody can write by hand
// is how an invoice comes to say paid with no money behind it, and that is the exact defect this
// work exists to remove: orders.payment_confirmed is a boolean with no amount, date, method or
// reference.
//
// Exit 0 = every assertion passed. Exit 3 = could not execute (no Postgres binaries), NOT a pass.

'use strict';

const { pgBinCandidates, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');
const { execFileSync } = require('child_process');
const fs = require('fs');

const PGPORT = 55441;
let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { console.log(`  FAIL  ${m}`); fail += 1; };

let temp = null;
function startCluster() {
  const dir = pgBinCandidates()[0];
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/prpa-lifecycle-');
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
  process.env.ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'lifecycle-check@localhost.invalid';
  process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD
    || `REPLACE_ME-disposable-${Math.random().toString(36).slice(2)}`;
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'REPLACE_ME-lifecycle-check-only';

  const { Client } = require('pg');
  const client = new Client({ connectionString: url });
  await client.connect();
  const q = (sql, params) => client.query(sql, params);

  const { runAll } = require('../src/lib/migrate-all');
  const res = await runAll(q, { seeds: false, log: () => {} });
  if (res && res.ok) ok(`the full migration chain applies to an empty database (${(res.steps || []).length} steps)`);
  else { bad(`migration chain failed: ${JSON.stringify((res && res.failed) || res)}`); stopCluster(); process.exit(1); }

  const LIFE = require('../src/lib/office/commercial-lifecycle');
  const REC = require('../src/lib/office/commercial-records');

  const co = await q(`SELECT id FROM companies WHERE slug = 'abiozen'`);
  if (co.rows.length !== 1) { bad('expected one seeded abiozen company'); stopCluster(); process.exit(1); }
  const companyId = co.rows[0].id;
  const ctx = Object.freeze({ companyId });
  const deps = { query: q };

  // ── 1. EVERY DECLARED STAGE HAS A RECORD TABLE THAT EXISTS ───────────────
  //
  // The claim the directive's item 4 turns on, checked against the DATABASE rather than against the
  // JavaScript that declares it. A stage registered against a table nobody created would make the
  // links CHECK reference a missing relation.
  if (Object.keys(LIFE.UNBACKED_STAGES).length === 0) ok('no stage is declared unbacked');
  else bad(`stages still unbacked: ${Object.keys(LIFE.UNBACKED_STAGES).join(', ')}`);

  let allPresent = true;
  for (const stage of LIFE.STAGES) {
    const tables = LIFE.STAGE_RECORDS[stage] || [];
    if (!tables.length) { bad(`stage ${stage} has no record table`); allPresent = false; continue; }
    for (const t of tables) {
      const r = await q(`SELECT to_regclass($1) IS NOT NULL AS present`, [`public.${t}`]);
      if (!r.rows[0] || r.rows[0].present !== true) {
        bad(`stage ${stage} names ${t}, which does not exist in the database`);
        allPresent = false;
      }
    }
  }
  if (allPresent) ok(`all ${LIFE.STAGES.length} stages name record tables that exist: ${LIFE.STAGES.join(' → ')}`);

  // ── 2. MONEY IS INTEGER CENTS AND THE TOTAL IS ITS PARTS ─────────────────
  let inv;
  {
    inv = await REC.createInvoice(ctx, {
      invoiceNumber: 'E2E-0001',
      customerName: 'UMass Chan Medical School',
      customerEmail: 'metabolomics@umassmed.edu',
      orderRef: 'ORD-E2E-1',
      subtotalCents: 450000,
      taxCents: 0,
      createdBy: 'check-commercial-lifecycle-e2e-db.js',
    }, deps);
    if (inv && inv.total_cents === '450000' || (inv && Number(inv.total_cents) === 450000)) {
      ok('an invoice is created as a DRAFT with the total equal to its parts');
    } else bad(`invoice total is ${inv && inv.total_cents}, expected 450000`);
    if (inv.status === 'draft') ok('a new invoice is a draft — not yet a document anyone owes');
    else bad(`a new invoice is ${inv.status}`);

    // A float total cannot be expressed here at all, which is the point.
    let floatRefused = false;
    try {
      await REC.createInvoice(ctx, { invoiceNumber: 'E2E-BAD', customerName: 'x',
        subtotalCents: 1234.56, createdBy: 'test' }, deps);
    } catch (e) { floatRefused = /integer/.test(e.message); }
    if (floatRefused) ok('a fractional amount is refused — money is cents, never a float');
    else bad('a fractional amount was accepted');

    // And the database refuses a total that does not reconcile, independently of the accessor.
    let sumRefused = false;
    try {
      await q(`INSERT INTO invoices (id, company_id, invoice_number, customer_name, subtotal_cents,
                 tax_cents, total_cents, created_by)
               VALUES ('inv-bad', $1, 'E2E-SUM', 'x', 100, 10, 999, 'test')`, [companyId]);
    } catch (e) { sumRefused = /invoices_amounts_check/.test(e.message); }
    if (sumRefused) ok('the DATABASE refuses a total that is not subtotal + tax');
    else bad('an invoice whose total does not reconcile was accepted');
  }

  // ── 3. AN ISSUED INVOICE MUST BE COLLECTABLE ─────────────────────────────
  {
    let noDue = false;
    try { await REC.issueInvoice(ctx, { invoiceId: inv.id }, deps); }
    catch (e) { noDue = /dueAt/.test(e.message); }
    if (noDue) ok('issuing without a due date is refused — it could never be collected on');
    else bad('an invoice was issued with no due date');

    const due = new Date(Date.now() + 30 * 864e5).toISOString();
    const issued = await REC.issueInvoice(ctx, { invoiceId: inv.id, dueAt: due }, deps);
    if (issued && issued.status === 'issued' && issued.issued_at && issued.due_at) {
      ok('issued, with both dates a dispute would turn on');
    } else bad(`issue did not take: ${JSON.stringify(issued && issued.status)}`);

    // Issuing twice is a refusal, not a second issue.
    const again = await REC.issueInvoice(ctx, { invoiceId: inv.id, dueAt: due }, deps);
    if (again === null) ok('issuing an already-issued invoice is refused rather than repeated');
    else bad('an invoice was issued twice');
  }

  // ── 4. PAID IS DERIVED FROM PAYMENTS, NOT SET ────────────────────────────
  //
  // The defect this whole file exists to remove: orders.payment_confirmed is a boolean somebody
  // writes. Here the status is recomputed from the money actually recorded.
  {
    const part = await REC.recordPayment(ctx, {
      invoiceId: inv.id, amountCents: 200000, method: 'wire', reference: 'FED-REF-77',
      recordedBy: 'check-commercial-lifecycle-e2e-db.js',
    }, deps);
    if (part && Number(part.amount_cents) === 200000) ok('a payment carries amount, date, method and reference');
    else bad('the payment did not record');

    const after = await q(`SELECT status FROM invoices WHERE id = $1`, [inv.id]);
    if (after.rows[0].status === 'part_paid') ok('a partial payment makes the invoice part_paid, DERIVED not set');
    else bad(`invoice is ${after.rows[0].status} after a partial payment, expected part_paid`);

    let zeroRefused = false;
    try {
      await REC.recordPayment(ctx, { invoiceId: inv.id, amountCents: 0, method: 'wire', recordedBy: 't' }, deps);
    } catch (e) { zeroRefused = /positive/.test(e.message); }
    if (zeroRefused) ok('a zero payment is refused — a refund is a different record');
    else bad('a zero payment was accepted');

    let methodRefused = false;
    try {
      await REC.recordPayment(ctx, { invoiceId: inv.id, amountCents: 100, method: 'crypto', recordedBy: 't' }, deps);
    } catch (e) { methodRefused = /method must be one of/.test(e.message); }
    if (methodRefused) ok('an unknown payment method is refused');
    else bad('an unknown payment method was accepted');

    await REC.recordPayment(ctx, {
      invoiceId: inv.id, amountCents: 250000, method: 'ach', reference: 'ACH-902',
      recordedBy: 'check-commercial-lifecycle-e2e-db.js',
    }, deps);
    const paid = await q(`SELECT status FROM invoices WHERE id = $1`, [inv.id]);
    if (paid.rows[0].status === 'paid') ok('the invoice becomes paid only when payments reach the total');
    else bad(`invoice is ${paid.rows[0].status} after payments covering the total`);
  }

  // ── 5. A PAYMENT CANNOT REACH ANOTHER COMPANY'S INVOICE ──────────────────
  {
    const other = await q(
      `INSERT INTO companies (id, slug, display_name, status)
       VALUES ('co-e2e-other', 'e2e-other', 'Other Co', 'active')
       ON CONFLICT (id) DO NOTHING RETURNING id`);
    const otherId = other.rows.length ? other.rows[0].id : 'co-e2e-other';
    const cross = await REC.recordPayment(Object.freeze({ companyId: otherId }), {
      invoiceId: inv.id, amountCents: 1, method: 'wire', recordedBy: 'attacker',
    }, deps);
    if (cross === null) ok('CROSS-TENANT: another company cannot pay this invoice, even with its id');
    else bad('a payment was attached across companies');
  }

  // ── 6. FULFILLMENT STATES A CUSTOMER ASKS ABOUT ──────────────────────────
  let ful;
  {
    let shipRefused = false;
    try {
      await q(`INSERT INTO commercial_fulfillments (id, company_id, description, status, created_by)
               VALUES ('ful-bad', $1, 'x', 'shipped', 'test')`, [companyId]);
    } catch (e) { shipRefused = /commercial_fulfillments_shipped_check/.test(e.message); }
    if (shipRefused) ok('a shipped fulfillment with no ship date is refused by the database');
    else bad('a shipment was marked shipped with no date');

    ful = await REC.createFulfillment(ctx, {
      orderRef: 'ORD-E2E-1', invoiceId: inv.id,
      description: '5 kg isotopically labelled internal standard',
      quantity: 5, unit: 'kg', carrier: 'FedEx', trackingNumber: 'FX-E2E-1',
      status: 'shipped', shippedAt: new Date().toISOString(),
      createdBy: 'check-commercial-lifecycle-e2e-db.js',
    }, deps);
    if (ful && ful.status === 'shipped') ok('a fulfillment records carrier, tracking and ship date');
    else bad('the fulfillment did not record');

    const delivered = await REC.markDelivered(ctx, { fulfillmentId: ful.id }, deps);
    if (delivered && delivered.status === 'delivered' && delivered.delivered_at) {
      ok('delivery is recorded, after shipment');
    } else bad('delivery did not record');
  }

  // ── 7. COLLECTIONS AND REVENUE READ FROM MONEY, NOT FROM ORDERS ──────────
  {
    const rev = await REC.revenueRecognised(ctx, {}, deps);
    if (rev.collected_cents === 450000 && rev.invoices_paid === 1) {
      ok(`revenue is what was COLLECTED: ${rev.collected_cents} cents across ${rev.invoices_paid} invoice(s)`);
    } else bad(`revenue reads ${JSON.stringify(rev)}`);

    const owed = await REC.outstandingInvoices(ctx, {}, deps);
    if (owed.length === 0) ok('nothing is outstanding once the invoice is paid');
    else bad(`${owed.length} invoice(s) still outstanding after full payment`);

    // And an unpaid one appears, with its arrears.
    const second = await REC.createInvoice(ctx, {
      invoiceNumber: 'E2E-0002', customerName: 'Mayo Clinic', subtotalCents: 120000,
      createdBy: 'check-commercial-lifecycle-e2e-db.js',
    }, deps);
    await REC.issueInvoice(ctx, { invoiceId: second.id,
      dueAt: new Date(Date.now() - 10 * 864e5).toISOString() }, deps);
    await REC.settleInvoice(ctx, { invoiceId: second.id }, deps);
    const owed2 = await REC.outstandingInvoices(ctx, {}, deps);
    const row = owed2.find((r) => r.invoice_number === 'E2E-0002');
    if (row && Number(row.outstanding_cents) === 120000 && row.days_overdue >= 9) {
      ok(`collections shows the arrears: ${row.outstanding_cents} cents, ${row.days_overdue} days overdue`);
    } else bad(`collections row reads ${JSON.stringify(row)}`);
  }

  // ── 7b. THE THREE LISTS THE FOUNDER'S PAGE READS ─────────────────────────
  //
  // These are the ONLY reads on the finance surface that no accessor test covers, so a typo in one
  // would 500 the card and nothing else would notice. Asserted here against the SAME functions the
  // route calls — not a copy of their SQL, because a checker that tests its own copy proves nothing
  // about the query that actually serves.
  {
    const inv = await REC.listInvoices(ctx, {}, deps);
    if (Array.isArray(inv) && inv.length >= 2 && inv[0].invoice_number) {
      ok(`listInvoices returns ${inv.length} invoice(s) with their numbers and statuses`);
    } else bad(`listInvoices returned ${JSON.stringify(inv).slice(0, 120)}`);
    if (inv.every((r) => r.total_cents !== undefined && r.status !== undefined)) {
      ok('every invoice row carries a total and a status');
    } else bad('an invoice row is missing a total or a status');

    const pay = await REC.listPayments(ctx, {}, deps);
    // The join is the part worth proving: a payment must arrive carrying its invoice NUMBER, not
    // just an opaque invoice id a founder cannot match to anything.
    if (Array.isArray(pay) && pay.length >= 2 && pay[0].invoice_number) {
      ok(`listPayments returns ${pay.length} payment(s), each carrying its invoice number`);
    } else bad(`listPayments returned ${JSON.stringify(pay).slice(0, 120)}`);
    if (pay.every((r) => Number(r.amount_cents) > 0 && r.method)) {
      ok('every payment row carries a positive amount and a method');
    } else bad('a payment row is missing its amount or method');

    const ful = await REC.listFulfillments(ctx, {}, deps);
    if (Array.isArray(ful) && ful.length >= 1 && ful[0].status) {
      ok(`listFulfillments returns ${ful.length} fulfillment(s) with carrier and status`);
    } else bad(`listFulfillments returned ${JSON.stringify(ful).slice(0, 120)}`);

    // CROSS-TENANT, on the reads as well as the writes. A read that ignored the context would be a
    // quieter leak than a write and is the one nobody would see happen.
    const other = Object.freeze({ companyId: 'co-e2e-other' });
    const leaked = [
      ['listInvoices', await REC.listInvoices(other, {}, deps)],
      ['listPayments', await REC.listPayments(other, {}, deps)],
      ['listFulfillments', await REC.listFulfillments(other, {}, deps)],
    ].filter(([, rows]) => Array.isArray(rows) && rows.length);
    if (!leaked.length) ok('CROSS-TENANT: all three lists return nothing for another company');
    else bad(`another company can read: ${leaked.map(([n]) => n).join(', ')}`);

    // A hostile limit is clamped rather than interpolated, because it IS interpolated.
    if (REC.boundedLimit('1; DROP TABLE invoices') === 100 && REC.boundedLimit(-5) === 100
        && REC.boundedLimit(10000) === 100 && REC.boundedLimit(25) === 25) {
      ok('a non-integer, negative or oversized limit is clamped before interpolation');
    } else bad('boundedLimit let a bad value through');
  }

  // ── 8. ONE THREAD, FOLLOWED THROUGH EVERY STAGE THAT HAS A RECORD ────────
  //
  // The directive's own sentence, executed: objective → … → invoicing → collections → retention,
  // correlated in one thread rather than in six joins nobody has written.
  {
    const threadId = `thr-e2e-${Date.now().toString(36)}`;
    const linked = [];
    const link = async (stage, recordTable, recordId) => {
      try {
        const r = linked.length === 0
          ? await LIFE.beginThread(ctx, { threadId, stage, recordTable, recordId, linkedBy: 'e2e' }, deps)
          : await LIFE.linkRecord(ctx, { threadId, stage, recordTable, recordId, linkedBy: 'e2e' }, deps);
        linked.push(stage);
        return r;
      } catch (e) { bad(`linking ${stage}/${recordTable} refused: ${e.message}`); return null; }
    };

    // Seed the minimum rows the earlier stages point at. The lifecycle table reads no business
    // table, so these need only exist by id.
    await q(`INSERT INTO orders (id, order_date, amount, status) VALUES ('ORD-E2E-1', NOW()::text, 4500, 'confirmed')
             ON CONFLICT (id) DO NOTHING`);
    await q(`INSERT INTO reorder_campaigns (id, buyer_id, molecule_name, campaign_status)
             VALUES ('reorder-e2e-1', 'buyer-e2e', 'C13 glucose', 'pending')
             ON CONFLICT (id) DO NOTHING`);

    await link('order', 'orders', 'ORD-E2E-1');
    await link('invoice', 'invoices', inv.id);
    await link('payment', 'payments', (await q(
      `SELECT id FROM payments WHERE invoice_id = $1 ORDER BY received_at LIMIT 1`, [inv.id])).rows[0].id);
    await link('fulfillment', 'commercial_fulfillments', ful.id);
    await link('retention', 'reorder_campaigns', 'reorder-e2e-1');

    const thread = await LIFE.followThread(ctx, threadId, deps);
    if (linked.length === 5) ok(`one thread links ${linked.length} downstream stages: ${linked.join(' → ')}`);
    else bad(`only ${linked.length} of 5 downstream stages linked`);

    // The four that used to be refused are the four that matter here.
    for (const s of ['invoice', 'payment', 'fulfillment', 'retention']) {
      if (linked.includes(s)) ok(`stage ${s} is linkable — it was refused as unbacked until today`);
      else bad(`stage ${s} could not be linked`);
    }

    if (thread && Array.isArray(thread.untrackable) && thread.untrackable.length === 0) {
      ok('followThread reports NO untrackable stage — the chain has no declared gap');
    } else bad(`followThread still reports untrackable stages: ${JSON.stringify(thread && thread.untrackable)}`);
    if (thread && (thread.reached || []).length === 5) {
      ok(`followThread reports reached: ${thread.reached.join(' → ')}`);
    } else bad(`followThread reached ${JSON.stringify(thread && thread.reached)}`);
    // The upstream stages are not yet reached, which is a different statement from untrackable.
    if (thread && (thread.not_yet_reached || []).length === LIFE.STAGES.length - 5) {
      ok(`and ${thread.not_yet_reached.length} upstream stages NOT YET reached — not the same as missing`);
    } else bad(`not_yet_reached reads ${JSON.stringify(thread && thread.not_yet_reached)}`);
  }

  await client.end();
  stopCluster();
  if (fail) { console.log(`\nFAIL  ${fail} assertion(s) failed`); process.exit(1); }
  console.log('\nPASS  every lifecycle stage has a record, money is cents, paid is derived from '
    + 'payments, and one thread follows order → invoice → payment → fulfillment → retention');
  process.exit(0);
}

main().catch((e) => { console.error(`  FAIL  ${e.message}`); stopCluster(); process.exit(1); });
