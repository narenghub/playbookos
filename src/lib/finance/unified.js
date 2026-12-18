// ── UNIFIED ABIOZEN + PLAYNEXA FINANCIAL VIEW (founder GO 2026-12-18) ───────────────────────────
//
// One month, two sources, each authoritative for its own transactions:
//   · storefront (abiozen.com): read over the bridge (abiozen-ledger.js), already restricted to
//     genuine customers, inter-warehouse transfers excluded from cost;
//   · PlayNexa: its own `orders` table, joined to `inquiries` for what was actually collected.
//
// THREE RULES THIS FILE EXISTS TO KEEP
//
// 1. MISSING IS NOT ZERO. Every figure is either a number or null-with-a-reason. A total that would
//    have to treat an unknown as 0 is null, and the response says how much of it IS known
//    ({ known, orders_known, orders_unknown }). An unreachable storefront makes every storefront
//    figure "unavailable" — it never contributes $0 to consolidated revenue.
//
// 2. NO REVENUE IS RECOGNISED TWICE.
//    a) CERTAIN duplicates are removed from the PlayNexa side, because the storefront is
//       authoritative for storefront transactions: PlayNexa orders that came from the storefront's
//       order webhook ("source: abiozen-webhook"), whose id IS a storefront order number, or whose
//       notes name one.
//    b) PROBABLE duplicates — same customer (keyed hash, no email crosses the bridge), amount within
//       1%, within 14 days — are LISTED for a person to resolve and NOT subtracted. Subtracting a
//       guess would misstate revenue in the other direction.
//
// 3. INTERNAL AND TEST TRANSACTIONS DO NOT COUNT. The storefront applies its own rules; PlayNexa
//    applies the same domain list here, plus its test-order patterns. Nothing is deleted anywhere:
//    excluded rows are counted and listed.
'use strict';

const crypto = require('crypto');
const { isoDay } = require('../office/iso-day');

const INTERNAL_DOMAINS = Object.freeze(['abiozen.com', 'adificetechnologies.com', 'golfnex.com',
  'playnexa.ai', 'example.com', 'example.org', 'test.com']);
const TEST_ID = /^(ORD-E2E|E2E|TEST|SEED|VERIFY)/i;
const TEST_NOTE = /\b(e2e|test order|seed|verification)\b/i;
const PAID_STATES = Object.freeze(['in_production', 'shipped', 'completed']);
const FULFILLED_STATES = Object.freeze(['completed']);
const DEFAULT_TARGET_USD = 50000;
const DUP_AMOUNT_TOLERANCE = 0.01;
const DUP_DAYS = 14;

const r2 = (n) => (n === null || n === undefined ? null : Math.round(n * 100) / 100);

function customerRef(email, key) {
  const e = String(email || '').trim().toLowerCase();
  if (!e || !key) return null;
  return crypto.createHmac('sha256', key).update(e).digest('hex').slice(0, 32);
}

function isInternalEmail(email) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) return false;
  return INTERNAL_DOMAINS.some((d) => e.endsWith('@' + d) || e.endsWith('.' + d))
    || /^(e2e|test\+|seed\+|redteam)/.test(e);
}

function monthWindow(month) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month || '')) throw new Error('month must be YYYY-MM');
  const [y, m] = month.split('-').map(Number);
  const from = `${month}-01`;
  const to = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
  return { from, to };
}

const inWindow = (d, w) => !!d && d >= w.from && d < w.to;

/** A sum that refuses to treat unknown as zero. */
function partialSum(values) {
  let known = 0; let nKnown = 0; let nUnknown = 0;
  for (const v of values) {
    if (v === null || v === undefined || !Number.isFinite(v)) nUnknown += 1;
    else { known += v; nKnown += 1; }
  }
  return { value: nUnknown ? null : r2(known), known: r2(known), orders_known: nKnown, orders_unknown: nUnknown };
}

// ── storefront ────────────────────────────────────────────────────────────────────────────────
function storefrontSection(ledgerResult, w) {
  if (!ledgerResult || !ledgerResult.ok) {
    return { available: false, reason: (ledgerResult && ledgerResult.reason) || 'not read', orders: [] };
  }
  const L = ledgerResult.ledger;
  const all = L.orders;
  const booked = all.filter((o) => inWindow(o.created_on, w));
  const realised = all.filter((o) => o.payment_status === 'paid' && inWindow(o.paid_at, w));
  const refundedInMonth = all.filter((o) => o.payment_status === 'refunded' && inWindow(o.paid_at, w));
  const byChannel = {};
  for (const o of realised) {
    const c = o.channel || 'other';
    byChannel[c] = byChannel[c] || [];
    byChannel[c].push(o.net_order_value_usd);
  }
  const channels = Object.fromEntries(Object.entries(byChannel).map(([k, v]) => [k, partialSum(v)]));
  const sumF = (rows, f) => partialSum(rows.map((o) => o[f]));
  return {
    available: true,
    truncated: L.truncated,
    generated_at: L.generated_at,
    orders_booked: booked.length,
    orders_paid: realised.length,
    invoices_issued: booked.filter((o) => o.invoice_number).length,
    invoiced_sales: sumF(booked.filter((o) => o.invoice_number), 'total'),
    confirmed_order_value: sumF(booked.filter((o) => o.order_status !== 'cancelled'), 'total'),
    paid_order_value_usd: sumF(realised, 'net_order_value_usd'),
    paid_order_value_by_channel_usd: channels,
    customer_advances_and_deposits: sumF(all.filter((o) => !o.fulfilled && o.collected !== null && o.collected > 0
      && o.payment_status !== 'refunded'), 'collected'),
    collected: sumF(all.filter((o) => o.collected !== null && (inWindow(o.paid_at, w) || inWindow(o.created_on, w))), 'collected'),
    outstanding_receivables: sumF(all.filter((o) => ['unpaid', 'part_paid', 'pending'].includes(o.payment_status)
      && o.outstanding !== null && o.outstanding > 0), 'outstanding'),
    refunds: sumF(refundedInMonth, 'refunded'),
    discounts: sumF(booked, 'discount'),
    tax_collected: sumF(realised, 'tax'),
    shipping_charged: sumF(realised, 'shipping_charged'),
    procurement_cost_usd: sumF(realised, 'realized_procurement_cost_usd'),
    fulfilment_cost_usd: sumF(realised, 'realized_shipping_cost_usd'),
    estimated_gross_profit_usd: sumF(realised, 'estimated_gross_profit_usd'),
    realised_gross_profit_usd: sumF(realised, 'realized_gross_profit_usd'),
    processing_fees: { value: null, reason: 'card and bank fees are not recorded in the storefront' },
    excluded: L.excluded,
    orders: all,
  };
}

// ── PlayNexa ──────────────────────────────────────────────────────────────────────────────────
function classifyPlaynexa(rows, storefrontOrders, key) {
  const sfRefs = new Set((storefrontOrders || []).map((o) => o.order_ref).filter(Boolean));
  const counted = []; const certainDuplicates = []; const excluded = [];
  for (const r of rows) {
    const notes = String(r.notes || '');
    const email = r.buyer_email || (notes.match(/buyer:\s*([^\s·]+@[^\s·]+)/i) || [])[1] || null;
    if (String(r.status || '') === 'cancelled') { excluded.push({ id: r.id, reason: 'cancelled' }); continue; }
    if (TEST_ID.test(String(r.id)) || TEST_NOTE.test(notes)) { excluded.push({ id: r.id, reason: 'test' }); continue; }
    if (isInternalEmail(email)) { excluded.push({ id: r.id, reason: 'internal' }); continue; }
    const namesStorefront = /source:\s*abiozen-webhook/i.test(notes) || sfRefs.has(String(r.id))
      || [...sfRefs].some((ref) => ref.length >= 6 && notes.includes(ref));
    if (namesStorefront) { certainDuplicates.push({ id: r.id, amount: r2(Number(r.amount)), reason: 'storefront transaction (storefront is authoritative)' }); continue; }
    counted.push({ ...r, amount: r2(Number(r.amount)), customer_ref: customerRef(email, key) });
  }
  return { counted, certainDuplicates, excluded };
}

function probableDuplicates(counted, storefrontOrders) {
  const out = [];
  for (const p of counted) {
    if (!p.customer_ref) continue;
    for (const s of storefrontOrders || []) {
      if (!s.customer_ref || s.customer_ref !== p.customer_ref || s.total === null) continue;
      const amt = Number(p.amount);
      if (!amt || Math.abs(amt - s.total) / Math.max(amt, s.total) > DUP_AMOUNT_TOLERANCE) continue;
      const days = Math.abs((Date.parse(p.order_date) - Date.parse(s.created_on)) / 86400000);
      if (!(days <= DUP_DAYS)) continue;
      out.push({ playnexa_order: p.id, storefront_order: s.order_ref, amount: p.amount,
        note: 'same customer and amount within 14 days: confirm whether this is one deal; NOT subtracted' });
    }
  }
  return out;
}

function playnexaSection(rows, storefrontOrders, key, w) {
  const { counted, certainDuplicates, excluded } = classifyPlaynexa(rows, storefrontOrders, key);
  const inMonth = counted.filter((o) => inWindow(o.order_date ? isoDay(o.order_date) : null, w));
  const confirmed = inMonth.filter((o) => Number(o.payment_confirmed) === 1 || PAID_STATES.includes(o.status));
  return {
    available: true,
    orders_booked: inMonth.length,
    orders_payment_confirmed: confirmed.length,
    confirmed_order_value: partialSum(inMonth.map((o) => o.amount)),
    paid_order_value: partialSum(confirmed.map((o) => o.amount)),
    customer_advances_and_deposits: partialSum(inMonth.filter((o) => !FULFILLED_STATES.includes(o.status)
      && o.payment_received_at).map((o) => (o.advance_amount === null || o.advance_amount === undefined ? null : Number(o.advance_amount)))),
    collected: partialSum(inMonth.map((o) => (o.payment_received_at && o.advance_amount !== null
      && o.advance_amount !== undefined ? Number(o.advance_amount) : null))),
    not_recorded_in_playnexa: ['tax', 'shipping', 'discounts', 'refunds', 'procurement_cost',
      'fulfilment_cost', 'gross_profit'],
    certain_duplicates_removed: certainDuplicates,
    excluded,
    counted_orders: counted,
  };
}

/** Pure: the whole view from already-fetched inputs. Unit-tested without a network or database. */
function buildUnifiedView({ month, playnexaRows, ledgerResult, targetUsd, bridgeKey }) {
  const w = monthWindow(month);
  const sf = storefrontSection(ledgerResult, w);
  const pn = playnexaSection(playnexaRows || [], sf.available ? sf.orders : [], bridgeKey, w);
  const dups = sf.available ? probableDuplicates(pn.counted_orders, sf.orders) : [];
  const target = Number.isFinite(Number(targetUsd)) && Number(targetUsd) > 0 ? Number(targetUsd) : DEFAULT_TARGET_USD;
  const sfRev = sf.available ? sf.paid_order_value_usd.value : null;
  const pnRev = pn.paid_order_value.value;
  const consolidated = sfRev === null || pnRev === null ? null : r2(sfRev + pnRev);
  // Probable duplicates are UNRESOLVED reconciliation exceptions: the total may be overstated by up
  // to their amount, so it is PROVISIONAL until a person resolves them, and is never shown as final.
  const atRisk = r2(dups.reduce((t, d) => t + (Number(d.amount) || 0), 0));
  const status = consolidated === null ? 'unavailable'
    : (dups.length ? 'provisional_unresolved_reconciliation_exceptions' : 'final');
  const byChannel = {};
  if (sf.available) Object.assign(byChannel, sf.paid_order_value_by_channel_usd);
  byChannel.playnexa_direct = pn.paid_order_value;
  delete pn.counted_orders;
  if (sf.available) delete sf.orders;
  return {
    month, window: w, generated_at: new Date().toISOString(),
    target_usd: target,
    // Seven figures, kept apart (founder 2026-12-18 13:22). None of them is "recognised revenue".
    confirmed_order_value: { storefront: sf.available ? sf.confirmed_order_value : null,
      playnexa: pn.confirmed_order_value, note: 'orders placed in the month, not cancelled; not cash, not revenue' },
    invoiced_sales: { storefront: sf.available ? sf.invoiced_sales : null, playnexa: null,
      playnexa_note: 'PlayNexa orders carry no invoice record' },
    cash_collected: { storefront: sf.available ? sf.collected : null, playnexa: pn.collected,
      note: 'money actually received; unpaid orders and quotations are never cash' },
    customer_advances_and_deposits: { storefront: sf.available ? sf.customer_advances_and_deposits : null,
      playnexa: pn.customer_advances_and_deposits, note: 'cash received against orders not yet delivered' },
    outstanding_receivables: { storefront: sf.available ? sf.outstanding_receivables : null, playnexa: null,
      playnexa_note: 'PlayNexa records no balance due per order' },
    paid_order_value: {
      value_usd: consolidated,
      status,
      possibly_overstated_by_usd: dups.length ? atRisk : 0,
      reconciliation_exceptions: dups.length,
      basis: 'storefront: paid in month, net of tax; PlayNexa: payment-confirmed order value',
      note: 'PAID ORDER VALUE, not recognised revenue',
    },
    recognised_revenue: { value_usd: null, status: 'not_determined',
      note: 'Formal revenue recognition (fulfilment and accounting rules) is pending CPA confirmation; '
        + 'it is not derived from these records.' },
    gross_profit_on_paid_orders: sf.available ? {
      estimated_usd: sf.estimated_gross_profit_usd, realised_usd: sf.realised_gross_profit_usd,
      playnexa: null, playnexa_note: 'PlayNexa records no costs' } : null,
    consolidated_revenue_usd: consolidated,
    consolidated_revenue_status: status,
    consolidated_revenue_note: consolidated === null
      ? 'not computable: ' + (sf.available ? 'a contributing figure is unknown' : `storefront unavailable (${sf.reason})`)
      : 'paid order value: storefront paid in month, net of tax + PlayNexa payment-confirmed orders (not recognised revenue)',
    target_attainment_pct: consolidated === null ? null : r2((consolidated / target) * 100),
    target_attainment_status: status,
    paid_order_value_by_channel_usd: byChannel,
    storefront: sf,
    playnexa: pn,
    probable_duplicates_for_review: dups,
    reconciliation_exceptions: dups.map((d) => ({ ...d, status: 'unresolved' })),
    definitions: {
      authority: 'storefront transactions: abiozen.com; PlayNexa transactions: PlayNexa',
      unknown: 'null means not recorded or not reachable — never zero',
      duplicates: 'certain duplicates removed from PlayNexa (storefront authoritative); probable ones listed, not subtracted',
    },
  };
}

module.exports = { INTERNAL_DOMAINS, DEFAULT_TARGET_USD, customerRef, isInternalEmail, monthWindow,
  partialSum, classifyPlaynexa, probableDuplicates, buildUnifiedView };
