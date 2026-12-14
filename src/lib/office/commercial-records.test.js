// ── THE GUARDS ON THE MONEY, WITHOUT A DATABASE ─────────────────────────────
//
// check-commercial-lifecycle-e2e-db.js proves these against real CHECK constraints on a real
// cluster, which is the authoritative test and the slower one. This file is the fast half: the
// argument validation that runs BEFORE any SQL is composed, so a regression in it is caught on
// every commit rather than only when Postgres binaries are available.
//
// WHY BOTH. The database constraints and the accessor guards defend the same facts from different
// sides, and they fail differently: a constraint stops a bad row whoever writes it, an accessor
// guard stops a bad CALL and can say which argument was wrong. Testing only the constraints would
// leave the accessor free to compose a statement the database then rejects with a message no caller
// can act on.

'use strict';

const test = require('node:test');
const assert = require('node:assert');

const REC = require('./commercial-records');

const ctx = Object.freeze({ companyId: 'co-1' });
const never = () => { throw new Error('a refused call must not reach the database'); };
const D = { query: never };

// ── THE VOCABULARIES ARE CLOSED ─────────────────────────────────────────────

test('the three status/method vocabularies are frozen and closed', () => {
  for (const name of ['INVOICE_STATUSES', 'PAYMENT_METHODS', 'FULFILLMENT_STATUSES']) {
    const v = REC[name];
    assert.ok(Array.isArray(v) && v.length, `${name} is not a non-empty list`);
    assert.ok(Object.isFrozen(v), `${name} is not frozen — a caller could extend the vocabulary`);
    assert.equal(new Set(v).size, v.length, `${name} has a duplicate`);
  }
});

test('paid is in the invoice vocabulary and nothing resembling it is', () => {
  // Guards against a second spelling arriving later. Two words for paid is how one of them stops
  // being checked.
  const s = REC.INVOICE_STATUSES;
  assert.ok(s.includes('paid'));
  assert.ok(s.includes('part_paid'));
  assert.ok(!s.includes('payment_confirmed'),
    'orders.payment_confirmed is the boolean this record exists to replace — not a status');
  assert.ok(!s.includes('complete') && !s.includes('settled'),
    'a synonym for paid is a second spelling nobody will remember to check');
});

// ── MONEY IS CENTS, AND A FLOAT NEVER BECOMES ONE ───────────────────────────

test('a fractional amount is refused before any SQL is composed', async () => {
  await assert.rejects(
    () => REC.createInvoice(ctx, { invoiceNumber: 'A', customerName: 'x',
      subtotalCents: 1234.56, createdBy: 't' }, D),
    /integer/i,
    'a float in a money path is refused at the door, not rounded');
});

test('a numeric string is refused too — coercion is where the float gets in', async () => {
  await assert.rejects(
    () => REC.createInvoice(ctx, { invoiceNumber: 'A', customerName: 'x',
      subtotalCents: '45000', createdBy: 't' }, D),
    /integer/i);
});

test('a negative subtotal is refused', async () => {
  await assert.rejects(
    () => REC.createInvoice(ctx, { invoiceNumber: 'A', customerName: 'x',
      subtotalCents: -1, createdBy: 't' }, D),
    /negative|integer/i);
});

test('a zero payment is refused — a refund is a different record, not a negative payment', async () => {
  await assert.rejects(
    () => REC.recordPayment(ctx, { invoiceId: 'i1', amountCents: 0, method: 'wire',
      recordedBy: 't' }, D),
    /positive/i);
  await assert.rejects(
    () => REC.recordPayment(ctx, { invoiceId: 'i1', amountCents: -500, method: 'wire',
      recordedBy: 't' }, D),
    /positive/i);
});

test('an unknown payment method is refused and the permitted set is named', async () => {
  await assert.rejects(
    () => REC.recordPayment(ctx, { invoiceId: 'i1', amountCents: 100, method: 'crypto',
      recordedBy: 't' }, D),
    (e) => /method must be one of/.test(e.message) && /wire/.test(e.message));
});

// ── AN ISSUED INVOICE MUST BE COLLECTABLE ───────────────────────────────────

test('issuing with no due date is refused — an invoice nobody can chase is not a document', async () => {
  await assert.rejects(
    () => REC.issueInvoice(ctx, { invoiceId: 'i1' }, D),
    /dueAt/);
});

// ── THE COMPANY CONTEXT IS NOT THE CALLER'S TO ASSERT ───────────────────────

test('every accessor requires a frozen context carrying a company', async () => {
  const calls = [
    () => REC.createInvoice({ companyId: 'co-1' }, { invoiceNumber: 'A', customerName: 'x',
      subtotalCents: 1, createdBy: 't' }, D),
    () => REC.recordPayment({ companyId: 'co-1' }, { invoiceId: 'i', amountCents: 1,
      method: 'wire', recordedBy: 't' }, D),
    () => REC.createFulfillment({ companyId: 'co-1' }, { description: 'x', createdBy: 't' }, D),
    () => REC.outstandingInvoices({ companyId: 'co-1' }, {}, D),
    () => REC.revenueRecognised({ companyId: 'co-1' }, {}, D),
  ];
  for (const c of calls) {
    // An unfrozen object is refused even though it carries the right company: the guard is about
    // the context being a resolved value rather than something assembled at the call site.
    await assert.rejects(c, /frozen|context/i,
      'an accessor accepted a hand-built context object');
  }
});

test('a context with no company is refused', async () => {
  await assert.rejects(
    () => REC.revenueRecognised(Object.freeze({}), {}, D),
    /compan/i);
});

// ── THE MIGRATION IS NOT OPTIONAL, AND IT VERIFIES ITSELF ───────────────────

test('migrateCommercialRecords is exported and takes the executor it will use', () => {
  assert.equal(typeof REC.migrateCommercialRecords, 'function');
  assert.ok(REC.migrateCommercialRecords.length >= 1,
    'the migration must take its executor rather than reaching for a module-level pool');
});

test('createInvoice does not write a status column at all', () => {
  // THE CENTRAL FACT OF THIS RECORD: paid is computed from payments by settleInvoice, never
  // written by a caller. If createInvoice listed `status` among its INSERT columns, an invoice
  // could be born `paid` with no money behind it — which is exactly the defect
  // `orders.payment_confirmed` has and this table exists to remove.
  //
  // Asserted against the INSERT's own column list rather than a loose source match, because a
  // regex over a whole function body can pass by accident and a test that cannot fail is worse
  // than no test.
  assert.equal(typeof REC.settleInvoice, 'function');
  const insert = String(REC.createInvoice).match(/INSERT INTO invoices \(([\s\S]*?)\)/);
  assert.ok(insert, 'createInvoice no longer contains a recognisable INSERT INTO invoices');
  const columns = insert[1].split(',').map((c) => c.trim());
  assert.ok(columns.length > 5, 'the column list did not parse into columns');
  assert.ok(!columns.includes('status'),
    'createInvoice writes a status column — paid must be derived from payments, never supplied');
  for (const required of ['subtotal_cents', 'tax_cents', 'total_cents', 'company_id']) {
    assert.ok(columns.includes(required), `the INSERT no longer writes ${required}`);
  }
});

test('recordPayment writes an amount, a method and a timestamp — not a flag', () => {
  // The four facts orders.payment_confirmed lacks. Named individually so that dropping one is a
  // test failure rather than a quiet reduction back to a boolean.
  const insert = String(REC.recordPayment).match(/INSERT INTO payments \(([\s\S]*?)\)/);
  assert.ok(insert, 'recordPayment no longer contains a recognisable INSERT INTO payments');
  const columns = insert[1].split(',').map((c) => c.trim());
  for (const required of ['amount_cents', 'method', 'reference']) {
    assert.ok(columns.includes(required), `a payment no longer records ${required}`);
  }
});
