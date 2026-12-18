// ── THE ABIOZEN STOREFRONT LEDGER, OVER THE EXISTING BRIDGE (READ-ONLY) ──────────────────────────
//
// Founder GO 2026-12-18: unified Abiozen + PlayNexa financial reporting. Abiozen is the
// authoritative source for STOREFRONT transactions; PlayNexa for its OWN. This module reads the
// storefront half and nothing else.
//
// Same shape, and the same reasons, as catalogue/abiozen-bridge.js (owner directive 2026-12-02:
// "Do not expand privileged production database access"):
//   · no database access: ABIOZEN_DATABASE_URL is not read here and must not be. A credential that
//     can read the storefront database can read every customer and payment record;
//   · no new credential: the bridge key that already governs the /aros/bridge/ routes;
//   · GET only, key in a HEADER (never the query string, which ends up in access logs);
//   · the host is fixed (resolveBase from abiozen-bridge.js: https, Abiozen hosts only);
//   · the far side sends an allowlist with no names, emails or addresses, and this side ACCEPTS
//     only the fields it knows. A field added over there tomorrow is dropped here, not trusted.
//
// MISSING IS NOT ZERO. The storefront sends null for anything it has not recorded; this module keeps
// null as null. A ledger that cannot be read is returned as { ok:false, reason } and the unified
// view reports every storefront figure as unavailable, never as $0.
'use strict';

const { resolveBase } = require('../catalogue/abiozen-bridge');

const SCHEMA = 'abiozen.finance.ledger/v1';
const PATH = '/aros/bridge/finance/ledger/';
const TIMEOUT_MS = 20000;

const MONEY_FIELDS = Object.freeze([
  'subtotal', 'discount', 'tax', 'shipping_charged', 'total', 'collected', 'outstanding', 'refunded',
  'net_order_value_usd', 'estimated_goods_cost_usd', 'realized_procurement_cost_usd',
  'realized_shipping_cost_usd', 'estimated_gross_profit_usd', 'realized_gross_profit_usd',
]);
const TEXT_FIELDS = Object.freeze([
  'order_ref', 'created_on', 'channel', 'order_type', 'order_status', 'currency', 'customer_ref',
  'invoice_number', 'payment_status', 'payment_method', 'paid_at', 'paid_at_basis',
]);
const CHANNELS = Object.freeze(['catalogue', 'quotation', 'custom_synthesis', 'scientific_sourcing',
  'analytical_services']);

class LedgerReadRefused extends Error {
  constructor(message, detail = '') { super(message); this.name = 'LedgerReadRefused'; this.detail = detail; }
}

function resolveSecret(env = process.env) {
  const raw = (env.ABIOZEN_BRIDGE_KEY || '').trim();
  if (!raw) {
    throw new LedgerReadRefused('ABIOZEN_BRIDGE_KEY is not set',
      'Storefront financials are UNAVAILABLE until the bridge key is configured — not $0.');
  }
  return raw;
}

/** The request to make, with no I/O, so its shape is assertable without a network. */
function planLedger(env, { from, to }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(to || '')) {
    throw new LedgerReadRefused('from and to must be YYYY-MM-DD');
  }
  const secret = resolveSecret(env);
  const url = new URL(resolveBase(env) + PATH);
  url.searchParams.set('from', from);
  url.searchParams.set('to', to);
  return { method: 'GET', url: url.toString(), headers: { 'X-AROS-Secret': secret, Accept: 'application/json' } };
}

function money(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

/** Validate and narrow one response body. Unknown schema is refused, unknown fields dropped. */
function readLedger(body) {
  if (!body || body.schema !== SCHEMA) {
    throw new LedgerReadRefused('unexpected ledger schema', String(body && body.schema));
  }
  if (!Array.isArray(body.orders)) throw new LedgerReadRefused('ledger has no orders array');
  const orders = body.orders.map((r) => {
    const o = {};
    for (const k of TEXT_FIELDS) o[k] = r[k] === undefined || r[k] === null ? null : String(r[k]);
    for (const k of MONEY_FIELDS) o[k] = money(r[k]);
    o.fulfilled = r.fulfilled === true;
    o.unknown = Array.isArray(r.unknown) ? r.unknown.map(String) : [];
    if (!CHANNELS.includes(o.channel)) o.unknown.push(`unrecognised_channel:${o.channel}`);
    return o;
  });
  const ex = body.excluded || {};
  return {
    window: body.window || null,
    generated_at: body.generated_at || null,
    truncated: body.truncated === true,
    orders,
    excluded: {
      internal_or_test_orders: Number.isFinite(Number(ex.internal_or_test_orders)) ? Number(ex.internal_or_test_orders) : null,
      internal_or_test_order_total: money(ex.internal_or_test_order_total),
      non_commercial_purchase_orders: Number.isFinite(Number(ex.non_commercial_purchase_orders)) ? Number(ex.non_commercial_purchase_orders) : null,
      non_commercial_purchase_order_total: money(ex.non_commercial_purchase_order_total),
    },
  };
}

/**
 * Fetch one window. Never throws: { ok:true, ledger } or { ok:false, reason }. The unified view
 * turns ok:false into "unavailable", which is the whole point of not throwing a $0 at it.
 */
async function fetchLedger(env, window, { fetchImpl = globalThis.fetch } = {}) {
  let plan;
  try { plan = planLedger(env, window); } catch (e) { return { ok: false, reason: e.message, detail: e.detail || '' }; }
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(plan.url, { method: plan.method, headers: plan.headers, signal: ac.signal, redirect: 'error' });
    if (!res.ok) return { ok: false, reason: `storefront ledger answered HTTP ${res.status}` };
    return { ok: true, ledger: readLedger(await res.json()) };
  } catch (e) {
    return { ok: false, reason: e.name === 'AbortError' ? 'storefront ledger timed out' : e.message };
  } finally {
    clearTimeout(t);
  }
}

module.exports = { SCHEMA, PATH, CHANNELS, MONEY_FIELDS, TEXT_FIELDS, LedgerReadRefused,
  resolveSecret, planLedger, readLedger, fetchLedger };
