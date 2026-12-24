#!/usr/bin/env node
// ── A QUOTATION IS RELEASED ONLY IF ITS LIVE TERMS STILL MATCH WHAT WAS APPROVED ─────────────────
//
//   node scripts/check-quote-release-recheck-db.js        exit 0 = every assertion passed
//
// Founder directive 2026-12-16 (quotation execution). The buyer-email executor recomputes a
// quotation's commercial terms at release with currentQuoteCommercial(), and releaseBuyerEmail
// refuses before the claim on any difference. This proves, against a real database built by the
// real migration chain:
//   1. with nothing changed, the recomputation is stable — no field differs;
//   2. a moved price, a GMP flag flip, a changed quantity are each detected, field by field;
//   3. an expired quotation and a vanished pricing row are refused outright;
//   4. generateQuote freezes its terms from the SAME arithmetic and constants (source check), so
//      "nothing changed" at release really is "nothing changed since the quotation was prepared".
// Disposable cluster; nothing outside it is touched.
'use strict';

const { pgBinCandidates, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const PGPORT = 55471;
let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { console.log(`  FAIL  ${m}`); fail += 1; };

let temp = null;
function startCluster() {
  const dir = pgBinCandidates()[0];
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/quote-recheck-');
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
  process.env.ADMIN_EMAIL = 'quote-recheck@example.invalid';
  process.env.ADMIN_PASSWORD = `REPLACE_ME-disposable-${Math.random().toString(36).slice(2)}`;
  process.env.JWT_SECRET = `REPLACE_ME-${Math.random().toString(36).slice(2)}`;
  process.env.NODE_ENV = 'test';
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.RESEND_API_KEY;

  const { Client } = require('pg');
  const client = new Client({ connectionString: url });
  await client.connect();
  const q = (sql, params) => client.query(sql, params);

  try {
    const mig = await require('../src/lib/migrate-all').runAll(q, { seeds: false, log: () => {} });
    if (!(mig && mig.ok)) { bad(`migration chain failed: ${JSON.stringify((mig && mig.failed) || mig)}`); return; }

    const AGENT = require('../src/lib/agents/inquiry-agent');
    const { commercialDiff } = require('../src/lib/agents/buyer-email-approval');

    await q(`INSERT INTO molecule_pricing (id, molecule_name, cas_number, price_per_kg_usd, lead_time_days,
               gmp_certified, active) VALUES ('mp-1', 'Checkamine', '50-00-0', 2000, 21, 0, 1)`);
    await q(`INSERT INTO inquiries (id, molecule_name, cas_number, buyer_email, source, status,
               quantity_requested, quantity_unit, created_at, updated_at)
             VALUES ('inq-q1', 'Checkamine', '50-00-0', 'buyer@example.invalid', 'manual', 'kyb_passed',
               500, 'g', NOW(), NOW())`);

    const FUTURE = '2099-01-01';
    const frozenSeed = { valid_until: FUTURE, quote_ref: 'QT-CHECK-1' };
    const unverified = await AGENT.currentQuoteCommercial(frozenSeed, 'inq-q1');
    if (!unverified.ok && unverified.reason === 'price_not_verified') ok('a price nobody verified cannot be released');
    else bad(`unverified price: ${JSON.stringify(unverified)}`);
    await q(`UPDATE molecule_pricing SET documented_cost_usd=700, documented_cost_qty_kg=0.5,
               cost_basis='supplier quotation 1, freight quotation 2', verified_by='a.person', verified_at=NOW() WHERE id='mp-1'`);
    const first = await AGENT.currentQuoteCommercial(frozenSeed, 'inq-q1');
    if (!first.ok) { bad(`recomputation failed on a valid quotation: ${JSON.stringify(first)}`); return; }
    const frozen = first.commercial;
    const t = AGENT.quoteTerms({ quantity_requested: 500, quantity_unit: 'g' }, { price_per_kg_usd: 2000 });
    if (frozen.unit_price === t.unitPrice && frozen.total === t.total && frozen.quantity === 0.5
        && frozen.product_type === 'Research Chemical' && frozen.cas_number === '50-00-0'
        && frozen.quote_ref === 'QT-CHECK-1' && frozen.valid_until === FUTURE) {
      ok(`terms come from the quotation arithmetic: 0.5 kg at $${t.unitPrice}/kg, total $${t.total}, Research Chemical`);
    } else bad(`unexpected terms: ${JSON.stringify(frozen)}`);

    const again = await AGENT.currentQuoteCommercial(frozen, 'inq-q1');
    const d0 = commercialDiff(frozen, again.commercial);
    if (again.ok && d0.length === 0) ok('nothing changed: the live recomputation matches every approved field');
    else bad(`a stable quotation differs from itself: ${JSON.stringify(d0)}`);

    await q(`UPDATE molecule_pricing SET price_per_kg_usd = 2400 WHERE id='mp-1'`);
    const moved = await AGENT.currentQuoteCommercial(frozen, 'inq-q1');
    const d1 = commercialDiff(frozen, moved.commercial).map((x) => x.field).sort();
    if (JSON.stringify(d1) === JSON.stringify(['total', 'unit_price'])) ok('a moved price is detected as unit_price and total');
    else bad(`moved price diff: ${JSON.stringify(d1)}`);
    await q(`UPDATE molecule_pricing SET price_per_kg_usd = 2000 WHERE id='mp-1'`);

    await q(`UPDATE molecule_pricing SET gmp_certified = 1 WHERE id='mp-1'`);
    const flipped = await AGENT.currentQuoteCommercial(frozen, 'inq-q1');
    const d2 = commercialDiff(frozen, flipped.commercial).map((x) => x.field);
    if (JSON.stringify(d2) === JSON.stringify(['product_type'])) ok('a GMP flag flip is detected as product_type');
    else bad(`gmp flip diff: ${JSON.stringify(d2)}`);
    await q(`UPDATE molecule_pricing SET gmp_certified = 0 WHERE id='mp-1'`);

    await q(`UPDATE molecule_pricing SET lead_time_days = 35 WHERE id='mp-1'`);
    const lead = await AGENT.currentQuoteCommercial(frozen, 'inq-q1');
    const d3 = commercialDiff(frozen, lead.commercial).map((x) => x.field);
    if (JSON.stringify(d3) === JSON.stringify(['lead_time_days'])) ok('a changed lead time is detected');
    else bad(`lead time diff: ${JSON.stringify(d3)}`);
    await q(`UPDATE molecule_pricing SET lead_time_days = 21 WHERE id='mp-1'`);

    await q(`UPDATE inquiries SET quantity_requested = 2, quantity_unit = 'kg' WHERE id='inq-q1'`);
    const qty = await AGENT.currentQuoteCommercial(frozen, 'inq-q1');
    // The documented cost covers 0.5 kg, so 2 kg is refused before its terms are even compared.
    if (!qty.ok && qty.reason === 'cost_is_for_another_quantity') ok('a changed quantity is refused: its cost was never documented');
    else bad(`quantity: ${JSON.stringify(qty)}`);
    await q(`UPDATE molecule_pricing SET documented_cost_qty_kg=2, documented_cost_usd=2000 WHERE id='mp-1'`);
    const qty2 = await AGENT.currentQuoteCommercial(frozen, 'inq-q1');
    const d4 = commercialDiff(frozen, qty2.commercial).map((x) => x.field).sort();
    if (d4.includes('quantity') && d4.includes('total')) ok(`and with a cost for it, the change is still detected (${d4.join(', ')})`);
    else bad(`quantity diff: ${JSON.stringify(d4)}`);
    await q(`UPDATE molecule_pricing SET documented_cost_qty_kg=0.5, documented_cost_usd=950 WHERE id='mp-1'`);
    await q(`UPDATE inquiries SET quantity_requested = 500, quantity_unit = 'g' WHERE id='inq-q1'`);

    const thin = await AGENT.currentQuoteCommercial(frozen, 'inq-q1');
    if (!thin.ok && thin.reason === 'margin_below_minimum') ok('a cost that rose until the margin fell under 15% stops the release');
    else bad(`thin margin: ${JSON.stringify(thin)}`);
    await q(`UPDATE molecule_pricing SET documented_cost_usd=700 WHERE id='mp-1'`);

    const expired = await AGENT.currentQuoteCommercial({ ...frozen, valid_until: '2020-01-01' }, 'inq-q1');
    if (!expired.ok && expired.reason === 'quotation_expired') ok('an expired quotation is refused');
    else bad(`expired: ${JSON.stringify(expired)}`);

    await q(`UPDATE molecule_pricing SET active = 0 WHERE id='mp-1'`);
    const gone = await AGENT.currentQuoteCommercial(frozen, 'inq-q1');
    if (!gone.ok && gone.reason === 'pricing_row_missing') ok('a deactivated pricing row is refused');
    else bad(`missing pricing: ${JSON.stringify(gone)}`);

    const none = await AGENT.currentQuoteCommercial(frozen, 'no-such-inquiry');
    if (!none.ok && none.reason === 'inquiry_not_found') ok('an unknown inquiry is refused');
    else bad(`unknown inquiry: ${JSON.stringify(none)}`);

    // generateQuote must freeze from the same arithmetic and constants, or "unchanged" at release
    // would be measured against a different calculation.
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'agents', 'inquiry-agent.js'), 'utf8');
    const gq = src.slice(src.indexOf('async function generateQuote('), src.indexOf('async function generateQuote(') + 9000);
    if (/quoteTerms\(inq, pricing\)/.test(gq) && /payment_terms: QUOTE_PAYMENT_TERMS/.test(gq)
        && /product_type: isResearch \? 'Research Chemical' : 'GMP API'/.test(gq)
        && !/Math\.round\(Number\(pricing\.price_per_kg_usd\)/.test(gq)) {
      ok('generateQuote freezes its terms with the same quoteTerms() and constants the release recomputes with');
    } else bad('generateQuote no longer uses the shared quotation arithmetic');
  } finally {
    await client.end().catch(() => {});
    try { await require('../src/lib/db').pool?.end?.(); } catch { /* best effort */ }
  }
}

main()
  .catch((e) => { bad(`threw: ${e && e.stack}`); })
  .finally(() => {
    stopCluster();
    console.log(fail ? `\nFAIL  ${fail} assertion(s) failed` : '\nOK    every assertion passed');
    process.exit(fail ? 1 : 0);
  });
