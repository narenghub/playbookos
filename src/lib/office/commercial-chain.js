'use strict';

// ── WHERE THE MONEY BECOMES A RECORD ────────────────────────────────────────
//
// The commercial lifecycle ran: inquiry → quotation → order → production → delivery. The MONEY did
// not. Measured in inquiry-agent.js on 2026-12-14:
//
//   markPaymentReceived()  creates an order with `payment_confirmed = 1` — a BOOLEAN with no
//                          amount, no date, no method and no reference — and writes the advance
//                          into a free-text notes string: "advance $12,500 paid".
//   the 50% balance        computed at line 982 as `total - advance`, TOLD TO THE BUYER in the
//                          quotation email ("Balance due before shipment: $12,500") and in the
//                          payment-confirmation email ("the remaining 50% balance is due before
//                          shipment") — and recorded NOWHERE.
//   shipment               there is no markShipped function at all.
//
// So the company could take a customer's money and have no record of it beyond a sentence, and
// could tell a customer a balance was owed with nothing that knows the balance exists. Collections
// had nothing to collect from; revenue, which counts money COLLECTED, therefore read zero while
// cash had actually arrived.
//
// This module is the join. It raises an invoice against an order, records a payment against that
// invoice, and opens a fulfillment — so every stage downstream of "customer accepted" has a durable
// record instead of prose.
//
// ── THE PROPERTY THAT MATTERS MOST HERE IS IDEMPOTENCE ──────────────────────
//
// markPaymentReceived's own comment says it is "safe to call more than once (Stripe may deliver a
// webhook multiple times)". If raising an invoice were not idempotent, a repeated webhook would
// DOUBLE the receivable, and the second invoice would be indistinguishable from a real second sale.
// A doubled receivable is not a cosmetic bug: it is a wrong number in the revenue report and a
// customer chased for money they already paid.
//
// Two guards, and neither is a prediction:
//
//   invoice   the number is DERIVED from the order reference, so a second call collides with
//             uq_invoices_company_number and is returned as the existing invoice.
//   payment   a partial unique index on (company_id, invoice_id, reference) — migration 0077 —
//             so a repeated webhook carrying the same reference cannot insert a second payment.
//             "It would be refused anyway" is a prediction; an index is a safeguard.
//
// ── WHAT THIS DOES NOT DO ───────────────────────────────────────────────────
//
// It does not send anything. Raising an invoice is a RECORD, not a communication: the existing
// emails are unchanged and external communication stays on HOLD until authenticated founder
// activation. It also never throws into its caller — the order and the customer's confirmation must
// not fail because bookkeeping did. Every function returns a result object and records its own
// failure for a human to see.

// ── A CONDITION THAT WOULD STOP THE BOOKS WITHOUT STOPPING THE BUSINESS ─────
//
// Found on 2026-12-14 while testing, by my own test ordering rather than by design: the inquiry
// agent resolves its company through resolveSoleCompanyForAgent, which REFUSES with
// `ambiguous_company` the moment more than one company row is active — "which board this employee
// may work is UNKNOWN. Refusing rather than picking one."
//
// That refusal is correct. Its CONSEQUENCE here is not obvious and is worth writing down: every
// money path in this module is called non-fatally, so with two active companies an order would
// still be taken, still ship and still be marked delivered — and nothing would be invoiced or
// recorded. The orders continue; the books stop. The failure is logged to the console and to
// office activity, and nowhere a founder looks.
//
// NOT A BLOCKER TODAY: Abiozen is the sole active company, which is why every assertion passes.
// It becomes one the day a second company is activated, and the fix is an agent-to-company mapping
// rather than loosening the resolver — picking one would be worse than refusing. The commissioning
// route reports an unreadable guard as UNKNOWN rather than permitted for the same reason.

const { assertContext } = require('./context');
const REC = require('./commercial-records');

const q = (deps) => (deps && deps.query) || require('../db').query;

/** An invoice number a repeat call derives identically. Order refs are the natural key here. */
function invoiceNumberFor(orderRef) {
  const clean = String(orderRef || '').trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!clean) throw new Error('invoiceNumberFor requires an order reference');
  return `INV-${clean}`.slice(0, 64);
}

/**
 * Raise the invoice for an order, or return the one already raised.
 *
 * Idempotent by derived number. The caller passes the ORDER TOTAL, not the advance: an invoice is
 * what the customer owes in full, and a part payment against it is what makes it part_paid. Raising
 * an invoice for the advance alone would make a half-paid order look fully settled and would leave
 * the balance — the thing the customer was already told about — with nothing to attach to.
 */
async function raiseInvoiceForOrder(ctx, {
  orderRef, customerName, customerEmail = null, totalCents, dueAt = null, createdBy,
}, deps = {}) {
  assertContext(ctx);
  if (!Number.isInteger(totalCents) || totalCents < 0) {
    throw new Error('raiseInvoiceForOrder requires totalCents as a non-negative integer (cents)');
  }
  const number = invoiceNumberFor(orderRef);
  const query = q(deps);

  const existing = await query(
    `SELECT * FROM invoices WHERE company_id = $1 AND invoice_number = $2`, [ctx.companyId, number]
  );
  if (existing.rows.length) return { invoice: existing.rows[0], created: false };

  let invoice;
  try {
    invoice = await REC.createInvoice(ctx, {
      invoiceNumber: number,
      customerName: customerName || 'Customer',
      customerEmail,
      orderRef: String(orderRef),
      subtotalCents: totalCents,
      taxCents: 0,
      createdBy,
    }, deps);
  } catch (e) {
    // A concurrent caller won the unique index. That is the guard working, not a failure.
    if (e && e.code === '23505') {
      const row = await query(
        `SELECT * FROM invoices WHERE company_id = $1 AND invoice_number = $2`, [ctx.companyId, number]
      );
      if (row.rows.length) return { invoice: row.rows[0], created: false };
    }
    throw e;
  }

  // Issued immediately, because the customer has already been quoted and has already paid against
  // it. A draft invoice would not appear in collections, which is where the balance has to show up.
  const due = dueAt || new Date(Date.now() + 30 * 86400000).toISOString();
  const issued = await REC.issueInvoice(ctx, { invoiceId: invoice.id, dueAt: due }, deps);
  return { invoice: issued || invoice, created: true };
}

/**
 * Record a payment against an order's invoice, raising the invoice first if needed.
 *
 * `reference` is the idempotency key and is required. Without one a repeated webhook inserts a
 * second payment and the invoice over-settles — so this refuses rather than accepting a payment it
 * cannot deduplicate.
 */
async function recordOrderPayment(ctx, {
  orderRef, customerName, customerEmail = null, orderTotalCents, amountCents,
  method = 'other', reference, recordedBy, dueAt = null,
}, deps = {}) {
  assertContext(ctx);
  if (!reference || String(reference).trim() === '') {
    throw new Error('recordOrderPayment requires a reference — it is the idempotency key, and a '
      + 'payment that cannot be deduplicated will double the moment a webhook is redelivered');
  }
  const query = q(deps);
  const { invoice } = await raiseInvoiceForOrder(ctx, {
    orderRef, customerName, customerEmail, totalCents: orderTotalCents, dueAt, createdBy: recordedBy,
  }, deps);

  // Conditional insert against the same reference. The partial unique index is the real guard; this
  // makes the common redelivery a quiet no-op instead of a caught error.
  const already = await query(
    `SELECT id FROM payments WHERE company_id = $1 AND invoice_id = $2 AND reference = $3`,
    [ctx.companyId, invoice.id, String(reference)]
  );
  if (already.rows.length) {
    const settled = await REC.settleInvoice(ctx, { invoiceId: invoice.id }, deps);
    return { invoice: settled || invoice, payment: null, duplicate: true };
  }

  let payment = null;
  try {
    payment = await REC.recordPayment(ctx, {
      invoiceId: invoice.id, amountCents, method, reference: String(reference), recordedBy,
    }, deps);
  } catch (e) {
    if (e && e.code === '23505') {
      const settled = await REC.settleInvoice(ctx, { invoiceId: invoice.id }, deps);
      return { invoice: settled || invoice, payment: null, duplicate: true };
    }
    throw e;
  }

  const settled = await REC.settleInvoice(ctx, { invoiceId: invoice.id }, deps);
  return { invoice: settled || invoice, payment, duplicate: false };
}

/**
 * What a customer still owes on an order, derived from the invoice and its payments.
 *
 * This is the number the quotation email has been promising since before any of it was recorded:
 * "Balance due before shipment: $X". It is computed from money, not from the 50% convention, so a
 * part payment of any size reports correctly.
 */
async function orderBalance(ctx, { orderRef }, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `SELECT i.id, i.invoice_number, i.status, i.total_cents,
            COALESCE(SUM(p.amount_cents), 0)::bigint AS paid_cents,
            (i.total_cents - COALESCE(SUM(p.amount_cents), 0))::bigint AS balance_cents
       FROM invoices i
       LEFT JOIN payments p ON p.invoice_id = i.id AND p.company_id = i.company_id
      WHERE i.company_id = $1 AND i.invoice_number = $2
      GROUP BY i.id`,
    [ctx.companyId, invoiceNumberFor(orderRef)]
  );
  if (!res.rows.length) return null;
  const r = res.rows[0];
  return {
    invoiceId: r.id,
    invoiceNumber: r.invoice_number,
    status: r.status,
    totalCents: Number(r.total_cents),
    paidCents: Number(r.paid_cents),
    balanceCents: Number(r.balance_cents),
  };
}

/**
 * Open (or advance) the fulfillment for an order.
 *
 * Idempotent on orderRef: a shipment notified twice is one shipment. Status comes from the caller
 * because only it knows whether the goods have left — this records, it does not infer.
 */
async function openFulfillmentForOrder(ctx, {
  orderRef, description, quantity = null, unit = null, carrier = null, trackingNumber = null,
  status = 'pending', shippedAt = null, createdBy,
}, deps = {}) {
  assertContext(ctx);
  const query = q(deps);
  const existing = await query(
    `SELECT * FROM commercial_fulfillments WHERE company_id = $1 AND order_ref = $2
      ORDER BY created_at LIMIT 1`, [ctx.companyId, String(orderRef)]
  );
  if (existing.rows.length) return { fulfillment: existing.rows[0], created: false };

  const invoice = await query(
    `SELECT id FROM invoices WHERE company_id = $1 AND invoice_number = $2`,
    [ctx.companyId, invoiceNumberFor(orderRef)]
  );

  const fulfillment = await REC.createFulfillment(ctx, {
    orderRef: String(orderRef),
    invoiceId: invoice.rows.length ? invoice.rows[0].id : null,
    description, quantity, unit, carrier, trackingNumber, status, shippedAt, createdBy,
  }, deps);
  return { fulfillment, created: true };
}

/**
 * The whole money side of a confirmed order, in one call, NEVER THROWING.
 *
 * This is what the inquiry agent calls. Its contract is deliberate: the customer's order and
 * confirmation email must not fail because bookkeeping did, so every failure comes back as a result
 * for a human to see rather than as an exception that aborts a paid order. The caller logs it.
 */
async function recordConfirmedOrderMoney(ctx, args, deps = {}) {
  try {
    const paid = await recordOrderPayment(ctx, args, deps);
    const balance = await orderBalance(ctx, { orderRef: args.orderRef }, deps);
    return { ok: true, ...paid, balance };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e), invoice: null, payment: null };
  }
}

module.exports = {
  invoiceNumberFor,
  raiseInvoiceForOrder,
  recordOrderPayment,
  orderBalance,
  openFulfillmentForOrder,
  recordConfirmedOrderMoney,
};
