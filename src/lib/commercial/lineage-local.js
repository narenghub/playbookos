'use strict';
/*
 * lineage-local.js — quotation → order lineage, and provider acceptance that is
 * not delivery.
 *
 * ⚠️ DELIBERATELY NOT WIRED INTO migrate-all.js.
 *
 * Anything in that chain lands on PRODUCTION at the next deploy, with no review
 * step — the pre-deploy command runs the migrator. This module is applied only
 * by scripts/check-commercial-lineage-db.js against a disposable database, so a
 * deploy cannot carry it. Wiring it in is a separate, owner-approved act.
 *
 * ── WHY THESE COLUMNS AND NOT OTHERS ────────────────────────────────────────
 *
 * The quotation → order seam is currently a STRING. inquiry-agent.js:1947
 * writes the quote reference and inquiry id into orders.notes as free text:
 *
 *   `${inq.quote_ref} · ${company} · ${qty} · advance $${advance} paid · inquiry ${id}`
 *
 * That is why followThread reaches order → fulfillment → invoice → payment →
 * retention but cannot climb above `order`, and why no historical quote can be
 * correlated to anything. Two nullable columns and a real reference fix the
 * seam without touching a single existing row.
 *
 * NO VERSION COLUMN IS ADDED, because one is not needed. inquiry_quotes is
 * append-only: a regeneration INSERTs a new row, and the only UPDATE in the
 * codebase flips status draft → sent. So the row id ALREADY is the immutable
 * version identity, and inventing a version number beside it would create two
 * answers to the same question.
 *
 * NO COMPANY-SCOPED CONSTRAINT IS ADDED, because neither orders nor
 * inquiry_quotes has a company or tenant column — checked, not assumed. This
 * storefront lineage is single-tenant, exactly like `inquiries`. A constraint
 * naming a column that does not exist would be theatre; if these tables ever
 * become multi-tenant, the scoping belongs in the same change that adds the
 * column.
 *
 * NOTHING IS BACKFILLED. Historical orders keep NULL, which reads as "unknown",
 * which is the truth. Parsing the notes string to guess a linkage would
 * manufacture evidence.
 */

const LOCAL_MIGRATION = `
  -- Lineage, nullable so every historical row stays untouched and honest.
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS inquiry_id TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS quote_id   TEXT;

  -- A real reference, so an order cannot name a quote that does not exist.
  -- NOT VALID: existing rows are NULL and are not re-checked, so adding this
  -- cannot fail on history. New rows are checked from the moment it exists.
  DO $$ BEGIN
    ALTER TABLE orders
      ADD CONSTRAINT fk_orders_quote
      FOREIGN KEY (quote_id) REFERENCES inquiry_quotes(id) NOT VALID;
  EXCEPTION WHEN duplicate_object THEN NULL; END $$;

  CREATE INDEX IF NOT EXISTS idx_orders_inquiry ON orders (inquiry_id);
  CREATE INDEX IF NOT EXISTS idx_orders_quote   ON orders (quote_id);

  -- One order per quote. A retry that re-sends the same quote must not create
  -- a second order, and this is enforced by the database rather than by a
  -- caller remembering to check.
  CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_quote ON orders (quote_id) WHERE quote_id IS NOT NULL;

  -- ACCEPTANCE IS NOT DELIVERY. A provider accepting a message says it took
  -- responsibility for it; it says nothing about a human receiving it. Two
  -- columns, because conflating them is how a quote came to be recorded 'sent'
  -- when nothing had left the building.
  CREATE TABLE IF NOT EXISTS quote_dispatches (
    id                  TEXT PRIMARY KEY,
    quote_id            TEXT NOT NULL REFERENCES inquiry_quotes(id),
    inquiry_id          TEXT,
    provider            TEXT NOT NULL,
    provider_message_id TEXT,
    accepted_at         TIMESTAMPTZ,
    delivered_at        TIMESTAMPTZ,
    failed_at           TIMESTAMPTZ,
    error               TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  -- A provider's own id is the idempotency key: the same acknowledgement
  -- arriving twice is one dispatch, not two.
  CREATE UNIQUE INDEX IF NOT EXISTS uq_dispatch_provider_msg
    ON quote_dispatches (provider, provider_message_id)
    WHERE provider_message_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_dispatch_quote ON quote_dispatches (quote_id);
`;

async function migrateLineageLocal(query) {
  await query(LOCAL_MIGRATION);
  return { ok: true };
}

/**
 * Record an order against the quote it came from, inside a transaction the
 * caller owns.
 *
 * IDEMPOTENT BY THE DATABASE, NOT BY HOPE. The unique index on quote_id means a
 * retry cannot create a second order for the same quote. A duplicate returns
 * the existing order and says so, rather than throwing or pretending to insert.
 */
async function recordOrderForQuote(spec, deps = {}) {
  const q = deps.query;
  const { orderId, quoteId, inquiryId, amount, buyerType, productCategory, notes } = spec;
  if (!orderId) throw new Error('recordOrderForQuote needs an order id');
  if (!quoteId) throw new Error('an order with no quote has no lineage — that is the defect being fixed');

  const r = await q(
    `INSERT INTO orders (id, order_date, amount, buyer_type, product_category, status,
                         payment_confirmed, notes, created_at, inquiry_id, quote_id)
     VALUES ($1, to_char(NOW(),'YYYY-MM-DD'), $2, $3, $4, 'in_production', 1, $5, NOW(), $6, $7)
     ON CONFLICT (quote_id) WHERE quote_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [orderId, amount, buyerType || null, productCategory || null, notes || null, inquiryId || null, quoteId]);

  if (r.rowCount === 1) return { created: true, orderId: r.rows[0].id, quoteId };

  const existing = await q(`SELECT id FROM orders WHERE quote_id = $1`, [quoteId]);
  return {
    created: false,
    duplicate: true,
    orderId: existing.rows[0] ? existing.rows[0].id : null,
    quoteId,
    reason: 'an order already exists for this quote; the retry was absorbed, not doubled',
  };
}

/**
 * Record what a provider said. Acceptance and delivery are separate fields and
 * separate claims.
 */
async function recordDispatch(spec, deps = {}) {
  const q = deps.query;
  const { id, quoteId, inquiryId, provider, providerMessageId, accepted, delivered, error } = spec;
  if (!quoteId) throw new Error('a dispatch with no quote cannot be correlated to anything');
  if (!provider) throw new Error('a dispatch with no provider has no authority behind it');

  const r = await q(
    `INSERT INTO quote_dispatches
       (id, quote_id, inquiry_id, provider, provider_message_id, accepted_at, delivered_at, failed_at, error)
     VALUES ($1,$2,$3,$4,$5,
             CASE WHEN $6 THEN NOW() END,
             CASE WHEN $7 THEN NOW() END,
             CASE WHEN $8::text IS NOT NULL THEN NOW() END, $8)
     ON CONFLICT (provider, provider_message_id) WHERE provider_message_id IS NOT NULL DO NOTHING
     RETURNING id, accepted_at, delivered_at, failed_at`,
    [id, quoteId, inquiryId || null, provider, providerMessageId || null,
      !!accepted, !!delivered, error || null]);

  if (r.rowCount === 1) return { created: true, ...r.rows[0] };
  return { created: false, duplicate: true, reason: 'this provider acknowledgement was already recorded' };
}

/**
 * What can actually be said about a quote, from durable records only.
 *
 * Returns 'unknown' where there is no dispatch row — which is every historical
 * quote, because the table did not exist when they were written. Absence of a
 * record is not absence of a send, and this never claims otherwise.
 */
async function quoteEvidence(quoteId, deps = {}) {
  const q = deps.query;
  const row = (await q(
    `SELECT iq.id, iq.status AS quote_status,
            d.provider, d.provider_message_id, d.accepted_at, d.delivered_at, d.failed_at
       FROM inquiry_quotes iq
       LEFT JOIN quote_dispatches d ON d.quote_id = iq.id
      WHERE iq.id = $1
      ORDER BY d.created_at DESC NULLS LAST
      LIMIT 1`, [quoteId])).rows[0];
  if (!row) return { quoteId, evidence: 'no_such_quote' };
  if (!row.provider) {
    return {
      quoteId, quote_status: row.quote_status, evidence: 'unknown',
      detail: 'no dispatch record exists; absence of a record is not absence of a send',
    };
  }
  return {
    quoteId,
    quote_status: row.quote_status,
    evidence: row.delivered_at ? 'delivered' : row.accepted_at ? 'provider_accepted' : row.failed_at ? 'failed' : 'unknown',
    provider: row.provider,
    provider_message_id: row.provider_message_id,
    accepted_at: row.accepted_at,
    delivered_at: row.delivered_at,
  };
}

module.exports = { LOCAL_MIGRATION, migrateLineageLocal, recordOrderForQuote, recordDispatch, quoteEvidence };
