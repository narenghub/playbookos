'use strict';

// ── THE THREE RECORDS THE LIFECYCLE HAD NO TABLE FOR ────────────────────────
//
// Founder master directive 2026-12-13 item 4: the integrated system must support the whole chain
// through "Order → Payment or approved credit → Procurement → Fulfillment → Delivery → Invoicing →
// Collections", and "Do not declare the end-to-end system complete while any required stage remains
// disconnected."
//
// commercial-lifecycle.js already models twelve stages and already names, in its own words, the four
// it cannot correlate. That self-report is what this file is built from — not a fresh survey:
//
//   fulfillment   `fulfillment_authorizations` is keyed on solicitation_id. It is the FEDERAL bid
//                 path. "Correlating a commercial thread to it would read true and be wrong."
//   invoice       no invoices table of any kind.
//   payment       `orders.payment_confirmed` is a BOOLEAN with "no amount, date, method or
//                 reference, so it cannot be a stage of a thread."
//   retention     ← NOT HERE. See below; that claim turned out to be wrong.
//
// ── RETENTION IS NOT IN THIS FILE, AND THAT IS THE POINT ───────────────────
//
// The fourth unbacked stage said "no retention, renewal or subscription record exists". It does:
// `reorder_campaigns` in src/lib/db.js carries buyer_id, molecule, last_purchase_date,
// days_since_purchase, reorder_probability and a campaign_status of pending | email_sent | replied |
// ordered | declined, plus order_value_usd. That is a repeat-purchase campaign against a prior buyer
// with an outcome — which is what customer retention is.
//
// So retention gets REGISTERED, not built. Adding a fourth table beside a record that already does
// the job is precisely the "table that nearly fits" the lifecycle module refuses, in the other
// direction: a second retention record would make "which retention campaign" ambiguous at the point
// somebody relies on it.
//
// ── WHAT THESE ARE ─────────────────────────────────────────────────────────
//
// Real business records, owned here, company-scoped, each the authority for its own stage. The
// lifecycle table correlates threads TO them and reads no value out of them — so these carry the
// amounts, dates, methods and references, and the thread carries only the fact of the link.
//
// They are NOT a general ledger and not an accounting system. An invoice here is a document issued
// to a customer with a total and a due date; a payment is money received against one. Anything
// requiring double-entry, tax treatment or a chart of accounts belongs in accounting software, and
// pretending otherwise is how a correlation table becomes a second commerce platform.

const { assertContext } = require('./context');

function lazyQuery() { return require('../db').query; }
function q(deps) { return (deps && deps.query) || lazyQuery(); }

const INVOICE_STATUSES = Object.freeze(['draft', 'issued', 'paid', 'part_paid', 'void', 'overdue']);
const PAYMENT_METHODS = Object.freeze(['wire', 'ach', 'card', 'check', 'credit_note', 'other']);
const FULFILLMENT_STATUSES = Object.freeze(['pending', 'shipped', 'in_transit', 'delivered', 'returned', 'cancelled']);

const sqlList = (xs) => xs.map((x) => `'${x}'`).join(',');

const DDL = [
  // ── INVOICES ─────────────────────────────────────────────────────────────
  //
  // `order_ref` is a SOFT reference, deliberately. The `orders` table in this system is a metrics
  // row — id, order_date, amount, buyer_type, product_category — and a hard FK to it would make an
  // invoice impossible for any order that lives in the Abiozen storefront database instead. The
  // lifecycle thread is what ties an invoice to its order; this column is a human-readable hint.
  `CREATE TABLE IF NOT EXISTS invoices (
     id                TEXT PRIMARY KEY,
     company_id        TEXT NOT NULL REFERENCES companies(id),
     invoice_number    TEXT NOT NULL,
     customer_name     TEXT NOT NULL,
     customer_email    TEXT,
     order_ref         TEXT,
     currency          TEXT NOT NULL DEFAULT 'USD',
     subtotal_cents    BIGINT NOT NULL,
     tax_cents         BIGINT NOT NULL DEFAULT 0,
     total_cents       BIGINT NOT NULL,
     issued_at         TIMESTAMPTZ,
     due_at            TIMESTAMPTZ,
     status            TEXT NOT NULL DEFAULT 'draft',
     pdf_url           TEXT,
     notes             TEXT,
     created_by        TEXT NOT NULL,
     created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CONSTRAINT invoices_status_check CHECK (status IN (${sqlList(INVOICE_STATUSES)})),
     -- MONEY IN INTEGER CENTS, NOT A FLOAT. orders.amount is REAL, and a float total that reads
     -- 1234.9999999 is a rounding argument with a customer. Integers cannot have that argument.
     CONSTRAINT invoices_amounts_check CHECK (
       subtotal_cents >= 0 AND tax_cents >= 0 AND total_cents >= 0
       AND total_cents = subtotal_cents + tax_cents),
     -- An ISSUED invoice is a document somebody can be asked to pay, so it must have the two facts
     -- a dispute turns on: when it was issued and when it is due. A draft need not.
     CONSTRAINT invoices_issued_check CHECK (
       status = 'draft' OR status = 'void' OR (issued_at IS NOT NULL AND due_at IS NOT NULL))
   )`,
  // One invoice number per company. Two invoices sharing a number is the kind of error that is
  // discovered by a customer rather than by us.
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_invoices_company_number
     ON invoices (company_id, invoice_number)`,
  `CREATE INDEX IF NOT EXISTS idx_invoices_company_status
     ON invoices (company_id, status, due_at)`,
  // The composite FK on payments below references (id, company_id), and PostgreSQL requires a
  // UNIQUE constraint on exactly those columns to point at. The primary key is `id` alone, so
  // without this the ALTER fails with "there is no unique constraint matching the given keys" —
  // which, because that ALTER tolerates only 42710, would fail the migration loudly rather than
  // leave the tenant key quietly unenforced. Added here so the failure never happens.
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_invoices_id_company ON invoices (id, company_id)`,

  // ── PAYMENTS ─────────────────────────────────────────────────────────────
  //
  // The four things orders.payment_confirmed does not have, named as columns: amount, date, method,
  // reference. A hard FK to invoices here, because a payment with no invoice is not a stage of a
  // commercial thread — it is a bank line nobody has reconciled.
  `CREATE TABLE IF NOT EXISTS payments (
     id            TEXT PRIMARY KEY,
     company_id    TEXT NOT NULL REFERENCES companies(id),
     invoice_id    TEXT NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
     amount_cents  BIGINT NOT NULL,
     currency      TEXT NOT NULL DEFAULT 'USD',
     method        TEXT NOT NULL,
     reference     TEXT,
     received_at   TIMESTAMPTZ NOT NULL,
     recorded_by   TEXT NOT NULL,
     notes         TEXT,
     created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CONSTRAINT payments_method_check CHECK (method IN (${sqlList(PAYMENT_METHODS)})),
     -- A zero or negative payment is a refund or an adjustment, which is a different record with
     -- different handling. Refused here rather than silently reducing a balance.
     CONSTRAINT payments_amount_check CHECK (amount_cents > 0)
   )`,
  // The composite tenant key, MATCH FULL: MATCH SIMPLE passes when any column is NULL, which on a
  // nullable column is an evasion rather than a constraint. Both columns or neither.
  `ALTER TABLE payments
     ADD CONSTRAINT fk_payments_invoice_company
     FOREIGN KEY (invoice_id, company_id) REFERENCES invoices (id, company_id)
     MATCH FULL NOT VALID`,
  `CREATE INDEX IF NOT EXISTS idx_payments_invoice ON payments (invoice_id, received_at)`,
  `CREATE INDEX IF NOT EXISTS idx_payments_company ON payments (company_id, received_at DESC)`,

  // ── THE GUARD THAT STOPS A REDELIVERED WEBHOOK DOUBLING A RECEIVABLE ──────
  //
  // markPaymentReceived is documented as "safe to call more than once (Stripe may deliver a webhook
  // multiple times)". Without this index, a redelivery inserts a SECOND payment for the same money:
  // the invoice over-settles, revenue over-reports, and the customer is chased for an amount they
  // already paid. A check-before-insert is a prediction; a unique index is a safeguard.
  //
  // PARTIAL, on reference IS NOT NULL, because a reference is not always available — a manually
  // recorded cash payment legitimately has none, and two of those against one invoice are two real
  // payments rather than a duplicate. So the index constrains exactly the case it can: a payment
  // that carries an external identifier may appear once per invoice.
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_invoice_reference
     ON payments (company_id, invoice_id, reference) WHERE reference IS NOT NULL`,

  // ── COMMERCIAL FULFILLMENTS ──────────────────────────────────────────────
  //
  // Named `commercial_fulfillments` and not `fulfillments`, because fulfillment_authorizations
  // already exists for the federal path and two similarly-named tables in one schema is how a
  // thread gets correlated to the wrong one.
  `CREATE TABLE IF NOT EXISTS commercial_fulfillments (
     id               TEXT PRIMARY KEY,
     company_id       TEXT NOT NULL REFERENCES companies(id),
     order_ref        TEXT,
     invoice_id       TEXT REFERENCES invoices(id) ON DELETE SET NULL,
     description      TEXT NOT NULL,
     quantity         NUMERIC,
     unit             TEXT,
     carrier          TEXT,
     tracking_number  TEXT,
     shipped_at       TIMESTAMPTZ,
     delivered_at     TIMESTAMPTZ,
     status           TEXT NOT NULL DEFAULT 'pending',
     notes            TEXT,
     created_by       TEXT NOT NULL,
     created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CONSTRAINT commercial_fulfillments_status_check CHECK (status IN (${sqlList(FULFILLMENT_STATUSES)})),
     -- A shipment that has shipped must say when, and one that has been delivered must have shipped
     -- first. Both are states a customer asks about, and "delivered with no ship date" is an answer
     -- that costs a phone call.
     CONSTRAINT commercial_fulfillments_shipped_check CHECK (
       status IN ('pending', 'cancelled') OR shipped_at IS NOT NULL),
     CONSTRAINT commercial_fulfillments_delivered_check CHECK (
       delivered_at IS NULL OR (shipped_at IS NOT NULL AND delivered_at >= shipped_at))
   )`,
  `CREATE INDEX IF NOT EXISTS idx_commercial_fulfillments_company
     ON commercial_fulfillments (company_id, status, shipped_at DESC)`,
];

/** Apply and then VERIFY, for the reason non-study-outreach.js verifies: a migration that reports
 *  success without reading back what the database holds is the shape of failure this repository
 *  keeps finding. */
async function migrateCommercialRecords(qq) {
  for (const sql of DDL) {
    try {
      await qq(sql);
    } catch (e) {
      // A repeated ALTER ... ADD CONSTRAINT raises 42710 on the second deploy. Idempotent by
      // tolerating only that one code, rather than by swallowing every error.
      if (e.code !== '42710') throw e;
    }
  }

  for (const t of ['invoices', 'payments', 'commercial_fulfillments']) {
    const r = await qq(`SELECT to_regclass($1) IS NOT NULL AS present`, [`public.${t}`]);
    if (!r.rows[0] || r.rows[0].present !== true) throw new Error(`${t} was not created`);
  }

  // The CHECK constraints are the half most likely to be dropped by a later migration, and their
  // absence is silent: rows simply start arriving with a total that does not equal its parts, or a
  // delivered shipment that never shipped.
  const want = {
    invoices: ['invoices_status_check', 'invoices_amounts_check', 'invoices_issued_check'],
    payments: ['payments_method_check', 'payments_amount_check'],
    commercial_fulfillments: ['commercial_fulfillments_status_check',
      'commercial_fulfillments_shipped_check', 'commercial_fulfillments_delivered_check'],
  };
  for (const [table, names] of Object.entries(want)) {
    const got = await qq(
      `SELECT conname FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'c'`, [table]);
    const have = new Set((got.rows || []).map((r) => r.conname));
    const missing = names.filter((n) => !have.has(n));
    if (missing.length) throw new Error(`${table} is missing check constraint(s): ${missing.join(', ')}`);
  }

  const uq = await qq(
    `SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='uq_invoices_company_number'`);
  if (!uq.rows.length) throw new Error('uq_invoices_company_number is missing — two invoices could share a number');

  const dupPay = await qq(
    `SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='uq_payments_invoice_reference'`);
  if (!dupPay.rows.length) {
    throw new Error('uq_payments_invoice_reference is missing — a redelivered payment webhook would '
      + 'insert a second payment for the same money and over-settle the invoice');
  }

  return { tables: 3 };
}

// ── ACCESSORS. COMPANY-SCOPED, AND CALLERS NEVER WRITE THE PREDICATE ────────

const newId = (p) => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

async function createInvoice(ctx, {
  invoiceNumber, customerName, customerEmail = null, orderRef = null,
  currency = 'USD', subtotalCents, taxCents = 0, dueAt = null, notes = null, createdBy,
}, deps = {}) {
  assertContext(ctx);
  if (!invoiceNumber) throw new Error('createInvoice requires an invoiceNumber');
  if (!customerName) throw new Error('createInvoice requires a customerName');
  if (!createdBy) throw new Error('createInvoice requires createdBy: an invoice with no author has no authority behind it');
  if (!Number.isInteger(subtotalCents) || subtotalCents < 0) {
    throw new Error('createInvoice requires subtotalCents as a non-negative integer — money is cents, never a float');
  }
  if (!Number.isInteger(taxCents) || taxCents < 0) throw new Error('taxCents must be a non-negative integer');
  const total = subtotalCents + taxCents;
  const res = await q(deps)(
    `INSERT INTO invoices (id, company_id, invoice_number, customer_name, customer_email, order_ref,
                           currency, subtotal_cents, tax_cents, total_cents, due_at, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     RETURNING *`,
    [newId('inv'), ctx.companyId, invoiceNumber, customerName, customerEmail, orderRef,
      currency, subtotalCents, taxCents, total, dueAt, notes, createdBy]);
  return res.rows[0];
}

/** Draft → issued. Separate from creation because issuing is the act that makes it a document
 *  somebody can be asked to pay, and the CHECK requires both dates from that point on. */
async function issueInvoice(ctx, { invoiceId, dueAt, issuedAt = null }, deps = {}) {
  assertContext(ctx);
  if (!invoiceId) throw new Error('issueInvoice requires an invoiceId');
  if (!dueAt) throw new Error('issueInvoice requires dueAt: an issued invoice with no due date cannot be collected on');
  const res = await q(deps)(
    `UPDATE invoices
        SET status = 'issued', issued_at = COALESCE($3, NOW()), due_at = $4, updated_at = NOW()
      WHERE company_id = $1 AND id = $2 AND status = 'draft'
      RETURNING *`,
    [ctx.companyId, invoiceId, issuedAt, dueAt]);
  // No row means the invoice is not this company's, or is not a draft. Both are refusals, and the
  // caller is told which by reading the invoice rather than by a guess made here.
  return res.rows[0] || null;
}

async function recordPayment(ctx, {
  invoiceId, amountCents, currency = 'USD', method, reference = null,
  receivedAt = null, notes = null, recordedBy,
}, deps = {}) {
  assertContext(ctx);
  if (!invoiceId) throw new Error('recordPayment requires an invoiceId');
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new Error('recordPayment requires a positive integer amountCents');
  }
  if (!PAYMENT_METHODS.includes(method)) {
    throw new Error(`recordPayment method must be one of ${PAYMENT_METHODS.join(', ')}`);
  }
  if (!recordedBy) throw new Error('recordPayment requires recordedBy');
  const res = await q(deps)(
    `INSERT INTO payments (id, company_id, invoice_id, amount_cents, currency, method, reference,
                           received_at, recorded_by, notes)
     SELECT $1, $2, i.id, $4, $5, $6, $7, COALESCE($8, NOW()), $9, $10
       FROM invoices i
      WHERE i.id = $3 AND i.company_id = $2
     RETURNING *`,
    [newId('pay'), ctx.companyId, invoiceId, amountCents, currency, method, reference,
      receivedAt, recordedBy, notes]);
  // The SELECT-FROM-invoices form is the scoping: a payment cannot be attached to another
  // company's invoice even with a correct id, because the row it needs is not visible to the insert.
  if (!res.rows.length) return null;
  await settleInvoice(ctx, { invoiceId }, deps);
  return res.rows[0];
}

/**
 * Recompute an invoice's status from the payments actually recorded against it.
 *
 * DERIVED, never set by hand. The alternative is a `paid` flag somebody updates, which is how an
 * invoice comes to say paid while the money is not there — the same defect class as
 * orders.payment_confirmed, which is the reason this file exists.
 */
async function settleInvoice(ctx, { invoiceId }, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `WITH paid AS (
       SELECT COALESCE(SUM(amount_cents), 0)::bigint AS cents
         FROM payments WHERE invoice_id = $2 AND company_id = $1
     )
     UPDATE invoices i
        SET status = CASE
              WHEN i.status IN ('draft', 'void') THEN i.status
              WHEN (SELECT cents FROM paid) >= i.total_cents THEN 'paid'
              WHEN (SELECT cents FROM paid) > 0 THEN 'part_paid'
              WHEN i.due_at IS NOT NULL AND i.due_at < NOW() THEN 'overdue'
              ELSE 'issued' END,
            updated_at = NOW()
      WHERE i.company_id = $1 AND i.id = $2
      RETURNING i.id, i.status, i.total_cents, (SELECT cents FROM paid) AS paid_cents`,
    [ctx.companyId, invoiceId]);
  return res.rows[0] || null;
}

async function createFulfillment(ctx, {
  orderRef = null, invoiceId = null, description, quantity = null, unit = null,
  carrier = null, trackingNumber = null, status = 'pending', shippedAt = null, notes = null, createdBy,
}, deps = {}) {
  assertContext(ctx);
  if (!description) throw new Error('createFulfillment requires a description of what is being shipped');
  if (!createdBy) throw new Error('createFulfillment requires createdBy');
  if (!FULFILLMENT_STATUSES.includes(status)) {
    throw new Error(`status must be one of ${FULFILLMENT_STATUSES.join(', ')}`);
  }
  const res = await q(deps)(
    `INSERT INTO commercial_fulfillments
       (id, company_id, order_ref, invoice_id, description, quantity, unit, carrier,
        tracking_number, status, shipped_at, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     RETURNING *`,
    [newId('ful'), ctx.companyId, orderRef, invoiceId, description, quantity, unit, carrier,
      trackingNumber, status, shippedAt, notes, createdBy]);
  return res.rows[0];
}

async function markDelivered(ctx, { fulfillmentId, deliveredAt = null }, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `UPDATE commercial_fulfillments
        SET status = 'delivered', delivered_at = COALESCE($3, NOW()), updated_at = NOW()
      WHERE company_id = $1 AND id = $2 AND shipped_at IS NOT NULL
      RETURNING *`,
    [ctx.companyId, fulfillmentId, deliveredAt]);
  return res.rows[0] || null;
}

/** Collections: what is owed, oldest first. The question a founder actually asks. */
async function outstandingInvoices(ctx, { limit = 50 } = {}, deps = {}) {
  assertContext(ctx);
  const n = Number.isInteger(limit) && limit > 0 && limit <= 500 ? limit : 50;
  const res = await q(deps)(
    `SELECT i.id, i.invoice_number, i.customer_name, i.currency, i.total_cents, i.due_at, i.status,
            COALESCE(p.cents, 0)::bigint AS paid_cents,
            (i.total_cents - COALESCE(p.cents, 0))::bigint AS outstanding_cents,
            CASE WHEN i.due_at IS NOT NULL AND i.due_at < NOW()
                 THEN EXTRACT(DAY FROM NOW() - i.due_at)::int ELSE 0 END AS days_overdue
       FROM invoices i
       LEFT JOIN LATERAL (
         SELECT SUM(amount_cents)::bigint AS cents FROM payments p
          WHERE p.invoice_id = i.id AND p.company_id = i.company_id
       ) p ON TRUE
      WHERE i.company_id = $1 AND i.status IN ('issued', 'part_paid', 'overdue')
      ORDER BY i.due_at NULLS LAST
      LIMIT ${n}`,
    [ctx.companyId]);
  // Money normalised at the boundary, like every other amount leaving this module. Returning
  // `res.rows` straight through is how `total_cents` reached the receivables dataset as a STRING
  // while the collections dataset returned a Number for the same concept — found by the accessor
  // contract harness within minutes of it existing, which is the whole argument for the harness.
  // Each invoice keeps its own currency, so there is no total here to collapse across currencies.
  return res.rows.map((r) => ({
    ...r,
    total_cents: centsToNumber(r.total_cents, 'total_cents'),
    paid_cents: centsToNumber(r.paid_cents, 'paid_cents'),
    outstanding_cents: centsToNumber(r.outstanding_cents, 'outstanding_cents'),
  }));
}

/**
 * Integer cents, from the database to JavaScript, without a silent precision loss.
 *
 * `pg` has no type parser configured in this process, so a `::bigint` column arrives as a STRING.
 * Before this helper existed, one accessor cast it with `Number()` and another returned the row
 * untouched, so `collected_cents` was a number in one place and a string in another — the same
 * field name, the same table, two types. Arithmetic on the string silently concatenates and a
 * strict comparison silently fails, and neither shows up in a code read.
 *
 * So every money field leaves this module through here. It REFUSES a value past the safe integer
 * range rather than rounding it, because a rounded amount of money is worse than a failed read: the
 * read tells you it could not be done, the rounding tells you nothing at all.
 */
function centsToNumber(v, field) {
  if (v === null || v === undefined) return 0;
  const n = typeof v === 'number' ? v : Number(String(v));
  if (!Number.isFinite(n)) throw new Error(`${field}: ${JSON.stringify(v)} is not a numeric amount`);
  if (!Number.isSafeInteger(n)) {
    throw new Error(
      `${field}: ${String(v)} cents exceeds the exact integer range, so reporting it would lose `
      + 'precision. Report this figure as unavailable rather than rounded.');
  }
  return n;
}

/**
 * CASH COLLECTED — the sum of payments received. **This is not recognised revenue.**
 *
 * It was called `revenueRecognised` until 2026-12-23, and that name asserted an accounting concept
 * the query does not compute. Recognised revenue follows a satisfied performance obligation, which
 * depends on the business model: a one-off shipment, a subscription earned across a period and a
 * milestone contract all recognise differently, and none of them recognise on the day the money
 * arrives. Cash receipt is a different event from revenue, often in a different period.
 *
 * The internals always knew — the field is `collected_cents`, and both preflight checks print
 * "COLLECTED cash". Only the exported name claimed otherwise, so the name changed and the figure
 * did not.
 *
 * Deliberately NOT from `orders.amount`: that table is a metrics row with a REAL amount and a
 * boolean payment flag, so reporting from it means reporting what was ordered rather than what was
 * collected. Those differ by exactly the amount nobody has paid yet.
 *
 * ⚠️ `collected_cents` is a sum ACROSS currencies, kept because it is what a single-currency
 * company reads and what the two commercial checks assert. It is only meaningful while one currency
 * is in use, so this also reports which currencies are present and sets `cross_currency` when there
 * is more than one. A caller that sees that flag must read `collectedByCurrency` instead and must
 * not present the total. No conversion happens here: a rate needs a date and a published source,
 * and inventing one to produce a single tidy figure is how a number stops meaning anything.
 */
async function cashCollected(ctx, { since = null } = {}, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `SELECT COUNT(DISTINCT p.invoice_id)::int AS invoices_paid,
            COALESCE(SUM(p.amount_cents), 0)::bigint AS collected_cents,
            COUNT(DISTINCT p.currency)::int AS currency_count,
            COALESCE(ARRAY_AGG(DISTINCT p.currency ORDER BY p.currency)
                     FILTER (WHERE p.currency IS NOT NULL), '{}') AS currencies,
            MIN(p.received_at) AS first_payment_at,
            MAX(p.received_at) AS last_payment_at
       FROM payments p
      WHERE p.company_id = $1
        AND ($2::timestamptz IS NULL OR p.received_at >= $2)`,
    [ctx.companyId, since]);
  const r = res.rows[0];
  return {
    invoices_paid: r.invoices_paid,
    collected_cents: centsToNumber(r.collected_cents, 'collected_cents'),
    currencies: r.currencies || [],
    cross_currency: r.currency_count > 1,
    first_payment_at: r.first_payment_at,
    last_payment_at: r.last_payment_at,
  };
}

/**
 * RECOGNISED REVENUE — deliberately not computed.
 *
 * The data to compute it does not exist yet. `commercial_fulfillments` records `delivered_at`, but
 * delivery does not establish recognition for every transaction: a subscription earns across its
 * period regardless of any shipment, and a milestone contract recognises on acceptance. Deriving a
 * figure from delivery alone would produce a number that looks like recognised revenue and is not
 * one, which is worse than reporting none.
 *
 * So this returns the metric as UNAVAILABLE, with what is missing, and reports the cash figures
 * that ARE supportable alongside it. It becomes a real calculation once recognition rules are
 * established per business model — not before.
 */
async function revenueRecognised(ctx, opts = {}, deps = {}) {
  assertContext(ctx);
  const cash = await cashCollected(ctx, opts, deps);
  return {
    state: 'unavailable',
    reason: 'No revenue recognition rules are established. Recognition depends on the performance '
      + 'obligation per business model (one-off shipment, subscription earned across a period, '
      + 'milestone contract), and none of those recognise on the date cash is received. Delivery '
      + 'alone does not establish recognition for every transaction.',
    requires: [
      'a recognition rule per business model',
      'the performance obligation recorded per invoice or line',
      'the period a subscription invoice covers',
    ],
    cash_collected: cash,
  };
}

// ── THE THREE LISTS A FOUNDER READS ─────────────────────────────────────────
//
// These live HERE rather than inline in the route for one reason: a query copied into a route and
// then re-copied into a checker is TWO copies, and a checker that tests its own copy proves nothing
// about the one that runs. One definition, called by both, so the thing verified is the thing
// served.
//
// Each is company-scoped from a resolved context and takes its limit as a bounded integer. Amounts
// come back as stored — integer cents — because formatting is the page's job and the first division
// by 100 is where a float enters a money path.

/** The company's invoices, newest first. */
// Cash collected, SPLIT BY CURRENCY — one row per currency, never one total across all of them.
//
// `revenueRecognised` sums amount_cents with no GROUP BY, and `payments.currency` exists with a USD
// default. That sum is correct only while every payment happens to be in one currency, and becomes
// a meaningless number the moment it is not — silently, because nothing in the shape of the result
// says a currency was collapsed. It has four callers including a live route, so its contract is
// left alone and this is added beside it.
//
// There is no conversion here and there should not be: converting needs a rate, a rate needs a
// date and a source, and inventing one to produce a single tidy figure is how a receivables number
// stops meaning anything.
async function collectedByCurrency(ctx, { limit = 20 } = {}, deps = {}) {
  assertContext(ctx);
  const n = Math.max(1, Math.min(100, Number(limit) || 20));
  const res = await q(deps)(
    `SELECT p.currency,
            COUNT(DISTINCT p.invoice_id)::int AS invoices_paid,
            COALESCE(SUM(p.amount_cents), 0)::bigint AS collected_cents,
            MIN(p.received_at) AS first_payment_at,
            MAX(p.received_at) AS last_payment_at
       FROM payments p
      WHERE p.company_id = $1
      GROUP BY p.currency
      ORDER BY 3 DESC
      LIMIT ${n}`,
    [ctx.companyId]
  );
  // Through the same helper as every other money field. Returning `res.rows` untouched was how this
  // accessor came to hand back a STRING where `cashCollected` handed back a Number.
  return res.rows.map((r) => ({
    currency: r.currency,
    invoices_paid: r.invoices_paid,
    collected_cents: centsToNumber(r.collected_cents, `collected_cents[${r.currency}]`),
    first_payment_at: r.first_payment_at,
    last_payment_at: r.last_payment_at,
  }));
}

async function listInvoices(ctx, { limit = 100 } = {}, deps = {}) {
  assertContext(ctx);
  const n = boundedLimit(limit);
  const res = await q(deps)(
    `SELECT id, invoice_number, customer_name, status, subtotal_cents, tax_cents, total_cents,
            issued_at, due_at, created_at
       FROM invoices WHERE company_id = $1 ORDER BY created_at DESC LIMIT ${n}`,
    [ctx.companyId]
  );
  return res.rows;
}

/**
 * The company's payments, newest first, each carrying its invoice number.
 *
 * The join is on BOTH id and company_id. Joining on id alone would be correct today only because
 * every payment's company already matches its invoice's — a property enforced by a constraint
 * elsewhere, which is exactly the kind of thing that should not be silently depended on in a second
 * place. A LEFT join, so a payment is never hidden by a missing invoice: a payment nobody can see
 * is worse than one whose invoice number renders empty.
 */
async function listPayments(ctx, { limit = 100 } = {}, deps = {}) {
  assertContext(ctx);
  const n = boundedLimit(limit);
  const res = await q(deps)(
    `SELECT p.id, p.invoice_id, i.invoice_number, p.amount_cents, p.method, p.reference,
            p.received_at
       FROM payments p LEFT JOIN invoices i ON i.id = p.invoice_id AND i.company_id = p.company_id
      WHERE p.company_id = $1 ORDER BY p.received_at DESC LIMIT ${n}`,
    [ctx.companyId]
  );
  return res.rows;
}

/** The company's fulfillments, newest first. */
async function listFulfillments(ctx, { limit = 100 } = {}, deps = {}) {
  assertContext(ctx);
  const n = boundedLimit(limit);
  const res = await q(deps)(
    `SELECT id, order_ref, invoice_id, description, quantity, unit, carrier, tracking_number,
            status, shipped_at, delivered_at
       FROM commercial_fulfillments WHERE company_id = $1 ORDER BY created_at DESC LIMIT ${n}`,
    [ctx.companyId]
  );
  return res.rows;
}

// Interpolated after an integer coercion, the rule the prospect and candidate readers already
// state: a non-integer here is an injection SHAPE rather than a bad parameter, so it is clamped to
// a safe default rather than passed through to be argued with.
function boundedLimit(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n <= 500 ? n : 100;
}

module.exports = {
  migrateCommercialRecords,
  createInvoice, issueInvoice, recordPayment, settleInvoice,
  createFulfillment, markDelivered,
  outstandingInvoices, revenueRecognised, cashCollected, collectedByCurrency, centsToNumber,
  listInvoices, listPayments, listFulfillments, boundedLimit,
  INVOICE_STATUSES, PAYMENT_METHODS, FULFILLMENT_STATUSES, DDL,
};
