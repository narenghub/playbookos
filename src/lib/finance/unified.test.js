'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const F = require('./unified');

const KEY = 'k-test';
const ledgerOk = (orders, excluded = {}) => ({ ok: true, ledger: { orders, excluded, truncated: false, generated_at: 'x' } });
const sf = (o) => ({
  order_ref: 'ABZ1001', created_on: '2026-12-05', channel: 'quotation', order_type: 'RFQ', order_status: 'processing',
  currency: 'USD', customer_ref: F.customerRef('buyer@uni.edu', KEY), invoice_number: 'INV-1', subtotal: 1000,
  discount: 0, tax: 50, shipping_charged: 20, total: 1070, payment_status: 'paid', payment_method: 'bank_transfer',
  paid_at: '2026-12-10', paid_at_basis: 'bank_receipt', collected: 1070, outstanding: 0, refunded: 0,
  net_order_value_usd: 1020, estimated_goods_cost_usd: 600, realized_procurement_cost_usd: 610,
  realized_shipping_cost_usd: 30, estimated_gross_profit_usd: 420, realized_gross_profit_usd: 380, unknown: [], ...o });
const pn = (o) => ({ id: 'p1', order_date: '2026-12-08', amount: 2000, status: 'in_production', payment_confirmed: 1,
  notes: 'Q-1 · Acme · inquiry 9', buyer_email: 'lab@acme.com', advance_amount: 1000,
  payment_received_at: '2026-12-08', ...o });

test('paid order value = storefront paid net of tax + PlayNexa payment-confirmed, with channels and target', () => {
  const v = F.buildUnifiedView({ month: '2026-12', playnexaRows: [pn()], ledgerResult: ledgerOk([sf()]), targetUsd: 50000, bridgeKey: KEY });
  assert.equal(v.storefront.paid_order_value_usd.value, 1020);
  assert.equal(v.playnexa.paid_order_value.value, 2000);
  assert.equal(v.consolidated_revenue_usd, 3020);
  assert.equal(v.target_attainment_pct, 6.04);
  assert.equal(v.paid_order_value_by_channel_usd.quotation.value, 1020);
  assert.equal(v.paid_order_value_by_channel_usd.playnexa_direct.value, 2000);
  assert.equal(v.storefront.realised_gross_profit_usd.value, 380);
  assert.equal(v.storefront.tax_collected.value, 50);
});

test('an unreachable storefront is UNAVAILABLE, never $0, and blocks the consolidated total', () => {
  const v = F.buildUnifiedView({ month: '2026-12', playnexaRows: [pn()], ledgerResult: { ok: false, reason: 'HTTP 503' }, bridgeKey: KEY });
  assert.equal(v.storefront.available, false);
  assert.equal(v.consolidated_revenue_usd, null);
  assert.equal(v.target_attainment_pct, null);
  assert.match(v.consolidated_revenue_note, /storefront unavailable \(HTTP 503\)/);
  assert.equal(v.playnexa.paid_order_value.value, 2000);  // PlayNexa still reported
});

test('an unknown cost makes the total null while saying how much IS known', () => {
  const v = F.buildUnifiedView({ month: '2026-12', playnexaRows: [], bridgeKey: KEY,
    ledgerResult: ledgerOk([sf(), sf({ order_ref: 'ABZ1002', realized_gross_profit_usd: null, unknown: ['realized_procurement_cost'] })]) });
  const g = v.storefront.realised_gross_profit_usd;
  assert.equal(g.value, null);
  assert.equal(g.known, 380);
  assert.deepEqual([g.orders_known, g.orders_unknown], [1, 1]);
});

test('certain duplicates are removed from PlayNexa: webhook copies, storefront ids, notes naming a storefront order', () => {
  const rows = [pn({ id: 'w1', notes: 'buyer: x@uni.edu · source: abiozen-webhook' }),
    pn({ id: 'ABZ1001' }), pn({ id: 'n1', notes: 'paid against ABZ1001' }), pn({ id: 'keep' })];
  const v = F.buildUnifiedView({ month: '2026-12', playnexaRows: rows, ledgerResult: ledgerOk([sf()]), bridgeKey: KEY });
  assert.deepEqual(v.playnexa.certain_duplicates_removed.map((d) => d.id).sort(), ['ABZ1001', 'n1', 'w1']);
  assert.equal(v.playnexa.paid_order_value.value, 2000);   // only "keep"
});

test('probable duplicates are LISTED for review and NOT subtracted', () => {
  const rows = [pn({ id: 'maybe', amount: 1070, buyer_email: 'Buyer@Uni.edu', order_date: '2026-12-09' })];
  const v = F.buildUnifiedView({ month: '2026-12', playnexaRows: rows, ledgerResult: ledgerOk([sf()]), bridgeKey: KEY });
  assert.equal(v.probable_duplicates_for_review.length, 1);
  assert.equal(v.probable_duplicates_for_review[0].storefront_order, 'ABZ1001');
  assert.equal(v.playnexa.paid_order_value.value, 1070);     // still counted
});

test('internal, test and cancelled PlayNexa orders are excluded and listed', () => {
  const rows = [pn({ id: 'i', buyer_email: 'naren@abiozen.com' }), pn({ id: 'ORD-E2E-1' }),
    pn({ id: 'c', status: 'cancelled' }), pn({ id: 't', notes: 'verification test order' })];
  const v = F.buildUnifiedView({ month: '2026-12', playnexaRows: rows, ledgerResult: ledgerOk([]), bridgeKey: KEY });
  assert.equal(v.playnexa.orders_booked, 0);
  assert.deepEqual(v.playnexa.excluded.map((e) => e.reason).sort(), ['cancelled', 'internal', 'test', 'test']);
});

test('PlayNexa collected uses recorded advances only; a confirmed order with no advance is unknown', () => {
  const rows = [pn(), pn({ id: 'p2', advance_amount: null, payment_received_at: null })];
  const v = F.buildUnifiedView({ month: '2026-12', playnexaRows: rows, ledgerResult: ledgerOk([]), bridgeKey: KEY });
  assert.equal(v.playnexa.collected.value, null);
  assert.equal(v.playnexa.collected.known, 1000);
});

test('receivables: only unpaid / part-paid storefront orders with a recorded balance', () => {
  const v = F.buildUnifiedView({ month: '2026-12', playnexaRows: [], bridgeKey: KEY, ledgerResult: ledgerOk([
    sf({ order_ref: 'A', payment_status: 'part_paid', collected: 300, outstanding: 770, paid_at: null }),
    sf({ order_ref: 'B', payment_status: 'unpaid', collected: 0, outstanding: 1070, paid_at: null }),
    sf({ order_ref: 'C' })]) });
  assert.equal(v.storefront.outstanding_receivables.value, 1840);
});

test('a payment this month on an order booked earlier counts as this month\'s revenue', () => {
  const v = F.buildUnifiedView({ month: '2026-12', playnexaRows: [], bridgeKey: KEY,
    ledgerResult: ledgerOk([sf({ created_on: '2026-11-20', paid_at: '2026-12-02' })]) });
  assert.equal(v.storefront.paid_order_value_usd.value, 1020);
  assert.equal(v.storefront.orders_booked, 0);
});

test('month validation and default target', () => {
  assert.throws(() => F.monthWindow('2026-13'));
  assert.deepEqual(F.monthWindow('2026-12'), { from: '2026-12-01', to: '2027-01-01' });
  const v = F.buildUnifiedView({ month: '2026-12', playnexaRows: [], ledgerResult: ledgerOk([]), bridgeKey: KEY });
  assert.equal(v.target_usd, 50000);
});

test('the route keeps its gates: auth, revenue tier, company check, audit, no storefront database', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'api', 'routes.js'), 'utf8');
  const start = src.indexOf("router.get('/finance/unified'");
  assert.ok(start > 0, 'route missing');
  const body = src.slice(start, src.indexOf('\nrouter.', start + 10));
  assert.match(body, /router\.get\('\/finance\/unified', authMiddleware, requireTier\('revenue'\)/);
  assert.match(body, /resolveCompanyForReadSession/);
  assert.match(body, /slug !== 'abiozen'/);
  assert.match(body, /INSERT INTO finance_view_audit/);
  assert.doesNotMatch(body, /ABIOZEN_DATABASE_URL/);
  assert.doesNotMatch(body, /req\.(query|body)\.company/);
});

test('probable duplicates make consolidated revenue PROVISIONAL, never final, with the amount at risk', () => {
  const rows = [pn({ id: 'maybe', amount: 1070, buyer_email: 'Buyer@Uni.edu', order_date: '2026-12-09' })];
  const v = F.buildUnifiedView({ month: '2026-12', playnexaRows: rows, ledgerResult: ledgerOk([sf()]), bridgeKey: KEY });
  assert.equal(v.paid_order_value.status, 'provisional_unresolved_reconciliation_exceptions');
  assert.equal(v.consolidated_revenue_status, v.paid_order_value.status);
  assert.equal(v.target_attainment_status, v.paid_order_value.status);
  assert.equal(v.paid_order_value.possibly_overstated_by_usd, 1070);
  assert.equal(v.reconciliation_exceptions[0].status, 'unresolved');
});

test('no exceptions: final; recognised, invoiced and collected are reported separately', () => {
  const v = F.buildUnifiedView({ month: '2026-12', playnexaRows: [pn()], bridgeKey: KEY, ledgerResult: ledgerOk([
    sf(), sf({ order_ref: 'U1', payment_status: 'unpaid', collected: 0, outstanding: 1070, paid_at: null, invoice_number: 'INV-2' })]) });
  assert.equal(v.paid_order_value.status, 'final');
  assert.equal(v.paid_order_value.value_usd, 3020);                // unpaid U1 not recognised
  assert.equal(v.invoiced_sales.storefront.value, 2140);            // both invoiced
  assert.equal(v.cash_collected.storefront.value, 1070);            // only the paid one is cash
  assert.equal(v.cash_collected.playnexa.value, 1000);              // advance actually received
});

test('storefront unavailable: status unavailable, not final and not zero', () => {
  const v = F.buildUnifiedView({ month: '2026-12', playnexaRows: [], ledgerResult: { ok: false, reason: 'x' }, bridgeKey: KEY });
  assert.equal(v.paid_order_value.status, 'unavailable');
  assert.equal(v.paid_order_value.value_usd, null);
  assert.equal(v.cash_collected.storefront, null);
});

test('recognised revenue is NOT derived: not_determined pending CPA; paid order value is labelled as such', () => {
  const v = F.buildUnifiedView({ month: '2026-12', playnexaRows: [pn()], ledgerResult: ledgerOk([sf()]), bridgeKey: KEY });
  assert.equal(v.recognised_revenue.value_usd, null);
  assert.equal(v.recognised_revenue.status, 'not_determined');
  assert.match(v.recognised_revenue.note, /CPA/);
  assert.match(v.paid_order_value.note, /not recognised revenue/);
});

test('confirmed value, advances and receivables are separate from cash and from paid value', () => {
  const v = F.buildUnifiedView({ month: '2026-12', bridgeKey: KEY,
    playnexaRows: [pn(), pn({ id: 'done', status: 'completed', advance_amount: 500 })],
    ledgerResult: ledgerOk([
      sf({ order_ref: 'D', fulfilled: true }),                                  // paid and delivered
      sf({ order_ref: 'P', fulfilled: false }),                                 // paid, not yet delivered
      sf({ order_ref: 'Q', payment_status: 'part_paid', collected: 300, outstanding: 770, paid_at: null, fulfilled: false }),
      sf({ order_ref: 'X', order_status: 'cancelled', payment_status: 'unpaid', collected: 0, outstanding: 0, paid_at: null })])});
  assert.equal(v.confirmed_order_value.storefront.value, 3210);                // D, P, Q (not cancelled X)
  assert.equal(v.customer_advances_and_deposits.storefront.value, 1370);       // P 1070 + Q 300, not delivered
  assert.equal(v.outstanding_receivables.storefront.value, 770);
  assert.equal(v.customer_advances_and_deposits.playnexa.value, 1000);         // in_production only
  assert.equal(v.confirmed_order_value.playnexa.value, 4000);                  // both $2,000 orders
});
