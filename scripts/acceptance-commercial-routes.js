#!/usr/bin/env node
/*
 * acceptance-commercial-routes.js — supplier provenance and quote capture
 * through the AUTHENTICATED operator entry points, not through helper calls.
 *
 *   node scripts/acceptance-commercial-routes.js;  echo $?
 *
 * The library tests prove the rules. They do not prove an operator can reach
 * them, or that an unauthenticated caller cannot. This mounts the real
 * src/api/routes.js in a real express app, logs in through the real
 * POST /api/auth/login with the fixture admin this script creates, and sends a
 * Bearer token on every request.
 *
 * NO TOKEN IS MINTED OR FORGED HERE. The only credential is the fixture
 * ADMIN_PASSWORD this process generates for its own disposable database, and
 * the token comes back from the login route like any other caller's.
 *
 * Exit: 0 all passed · 1 a failure · 3 nothing executed (NOT a pass).
 */
'use strict';

const DISPOSABLE = require('./lib/pg-disposable');
const crypto = require('node:crypto');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`  ok    ${m}`); } else { fail++; console.log(`  FAIL  ${m}`); } };

(async () => {
  let cluster;
  try { cluster = await DISPOSABLE.create({ label: 'commercial-routes' }); }
  catch (e) {
    console.log(`  --    no disposable Postgres: ${e.message}`);
    console.log('  --    NOT EXECUTED — this is not a pass.');
    process.exit(3);
  }

  const ADMIN_PASSWORD = crypto.randomBytes(24).toString('hex');
  process.env.DATABASE_URL = cluster.url;
  process.env.MIGRATION_DATABASE_URL = cluster.url;
  process.env.ADMIN_EMAIL = 'fixture-admin@fixture.invalid';
  process.env.ADMIN_PASSWORD = ADMIN_PASSWORD;
  process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');

  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: cluster.url });
  const query = (sql, params) => pool.query(sql, params);

  const ACTOR = 'fixture-admin@fixture.invalid';
  const SUP = 'sup-' + crypto.randomBytes(4).toString('hex');
  const RFQ = 'rfq-' + crypto.randomBytes(4).toString('hex');
  let server;

  try {
    const { runAll } = require('../src/lib/migrate-all');
    const mig = await runAll(query, { seeds: false, log: () => {} });
    ok(mig && mig.ok, 'the migration chain applies');

    await query(
      `INSERT INTO suppliers (id, name, country, region, contact_email, created_at, updated_at)
       VALUES ($1,'Route Fixture Supplier','IN','india','route@fixture.invalid',NOW(),NOW())`,
      [SUP]);
    await query(
      `INSERT INTO rfq_requests (id, molecule_name, target_quantity, created_at)
       VALUES ($1,'Route Fixture Molecule','1 g',NOW())`,
      [RFQ]);

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api', require('../src/api/routes'));
    server = app.listen(0);
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}/api`;

    const J = (r) => r.json();
    const post = (path, body, headers = {}) => fetch(`${base}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const put = (path, body, headers = {}) => fetch(`${base}${path}`, {
      method: 'PUT', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });

    // ── 1. the door is shut ────────────────────────────────────────────────
    const anonProv = await post(`/procurement/suppliers/${SUP}/provenance`,
      { provenance: 'verified_correspondence', evidence: 'x' });
    ok(anonProv.status === 401, `provenance with NO token is 401 (${anonProv.status})`);

    const junkProv = await post(`/procurement/suppliers/${SUP}/provenance`,
      { provenance: 'verified_correspondence', evidence: 'x' },
      { authorization: 'Bearer not-a-real-token' });
    ok(junkProv.status === 401, `provenance with a junk token is 401 (${junkProv.status})`);

    const anonQuote = await post(`/procurement/rfqs/${RFQ}/responses`,
      { supplier_name: 'Route Fixture Supplier', price_amount_minor: 1 });
    ok(anonQuote.status === 401, `quote capture with NO token is 401 (${anonQuote.status})`);

    // ── 2. log in for real ─────────────────────────────────────────────────
    const login = await post('/auth/login', { email: ACTOR, password: ADMIN_PASSWORD });
    const auth = await J(login);
    const token = auth.token || auth.access_token;
    ok(!!token, 'the fixture admin logs in through the REAL login route');
    const H = { authorization: `Bearer ${token}` };

    // ── 3. provenance validation, through the route ────────────────────────
    const noEvidence = await post(`/procurement/suppliers/${SUP}/provenance`,
      { provenance: 'verified_correspondence' }, H);
    const noEvidenceBody = await J(noEvidence);
    ok(noEvidence.status === 400 && noEvidenceBody.error === 'no_evidence',
      'a verified claim with no evidence is 400 no_evidence');

    const badLevel = await post(`/procurement/suppliers/${SUP}/provenance`,
      { provenance: 'definitely_real', evidence: 'x' }, H);
    const badLevelBody = await J(badLevel);
    ok(badLevel.status === 400 && badLevelBody.error === 'unknown_provenance',
      'an invented provenance level is 400 unknown_provenance');
    ok(Array.isArray(badLevelBody.permitted) && badLevelBody.permitted.includes('seed'),
      'and the response names the permitted set');

    const noSuch = await post('/procurement/suppliers/sup-does-not-exist/provenance',
      { provenance: 'seed' }, H);
    ok(noSuch.status === 404, `an unknown supplier is 404 (${noSuch.status})`);

    const good = await post(`/procurement/suppliers/${SUP}/provenance`, {
      provenance: 'verified_correspondence',
      evidence: 'Supplier reply received 2026-10-15, read by the account owner',
    }, H);
    ok(good.status === 200, 'a complete vouch is accepted');

    const stored = (await query(
      'SELECT provenance, provenance_evidence, provenance_set_by FROM suppliers WHERE id=$1',
      [SUP])).rows[0];
    ok(stored.provenance === 'verified_correspondence', 'and persists');
    ok(/2026-10-15/.test(stored.provenance_evidence), 'with its evidence');
    ok(stored.provenance_set_by === ACTOR,
      'and the actor is the AUTHENTICATED caller, taken from the session');

    // ── 4. the actor cannot be chosen by the request ───────────────────────
    const spoof = await post(`/procurement/suppliers/${SUP}/provenance`, {
      provenance: 'verified_contract',
      evidence: 'countersigned contract on file',
      set_by: 'someone.else@elsewhere.invalid',
      actor: 'someone.else@elsewhere.invalid',
      provenance_set_by: 'someone.else@elsewhere.invalid',
    }, H);
    ok(spoof.status === 200, 'a request carrying its own set_by still succeeds');
    const spoofed = (await query('SELECT provenance_set_by FROM suppliers WHERE id=$1', [SUP])).rows[0];
    ok(spoofed.provenance_set_by === ACTOR,
      'but the body is IGNORED — a provenance record whose author the request can choose records nothing');

    // ── 5. changing the address demotes the vouch ──────────────────────────
    const moved = await put(`/procurement/suppliers/${SUP}`,
      { contact_email: 'someone-new@fixture.invalid' }, H);
    ok(moved.status === 200, 'the address can be changed');
    const demoted = (await query(
      'SELECT contact_email, provenance, provenance_evidence, provenance_set_by FROM suppliers WHERE id=$1',
      [SUP])).rows[0];
    ok(demoted.contact_email === 'someone-new@fixture.invalid', 'and the new address is stored');
    ok(demoted.provenance === 'unverified',
      'but the row is DEMOTED — the evidence was an email from a particular address');
    ok(demoted.provenance_evidence === null && demoted.provenance_set_by === null,
      'and the stale evidence is cleared, not carried over');

    // Re-verify, then prove an unrelated edit does NOT demote.
    await post(`/procurement/suppliers/${SUP}/provenance`,
      { provenance: 'verified_correspondence', evidence: 'reply from the new address' }, H);
    const unrelated = await put(`/procurement/suppliers/${SUP}`, { country: 'SG' }, H);
    ok(unrelated.status === 200, 'an unrelated field can be edited');
    const kept = (await query('SELECT country, provenance FROM suppliers WHERE id=$1', [SUP])).rows[0];
    ok(kept.country === 'SG' && kept.provenance === 'verified_correspondence',
      'and the vouch SURVIVES — only an address change invalidates it');

    const sameAddress = await put(`/procurement/suppliers/${SUP}`,
      { contact_email: 'someone-new@fixture.invalid' }, H);
    ok(sameAddress.status === 200, 'rewriting the SAME address is accepted');
    const unchanged = (await query('SELECT provenance FROM suppliers WHERE id=$1', [SUP])).rows[0];
    ok(unchanged.provenance === 'verified_correspondence',
      'and does not demote — the address did not actually change');

    // ── 6. capability vs quotation, through the route ──────────────────────
    const cap = await post(`/procurement/rfqs/${RFQ}/responses`, {
      supplier_id: SUP, supplier_name: 'Route Fixture Supplier',
      price_pack_size: '500 g', purity_offered: '99%',
    }, H);
    const capBody = await J(cap);
    ok(cap.status === 200, 'a capability reply is accepted');
    ok(capBody.classification === 'capability',
      'and classified as a CAPABILITY statement, not a quote');
    ok(Array.isArray(capBody.missing) && capBody.missing.length === 5,
      `with all five missing fields named (${(capBody.missing || []).length})`);

    const quote = await post(`/procurement/rfqs/${RFQ}/responses`, {
      supplier_id: SUP, supplier_name: 'Route Fixture Supplier',
      price_amount_minor: 25000, price_currency: 'USD', price_basis: 'per_g',
      price_pack_size: '1 g', incoterm: 'CIF', quote_valid_until: '2027-01-31',
      quote_evidence: 'route fixture quote',
    }, H);
    const quoteBody = await J(quote);
    ok(quote.status === 200 && quoteBody.classification === 'quotation',
      'a reply with all five fields is a QUOTATION');
    ok(quoteBody.validity && quoteBody.validity.state === 'valid',
      'and its validity is reported as live');

    const persisted = (await query(
      `SELECT price_amount_minor, price_currency, price_basis, price_pack_size,
              incoterm, quote_valid_until
         FROM rfq_responses WHERE id=$1`, [quoteBody.response_id])).rows[0];
    ok(Number(persisted.price_amount_minor) === 25000,
      'money persisted as integer minor units');
    ok(persisted.price_basis === 'per_g' && persisted.incoterm === 'CIF'
       && persisted.quote_valid_until === '2027-01-31',
      'with its basis, incoterm and validity');

    // ── 7. invalid money is refused at the door ────────────────────────────
    const floaty = await post(`/procurement/rfqs/${RFQ}/responses`, {
      supplier_name: 'Route Fixture Supplier',
      price_amount_minor: 250.75, price_currency: 'USD', price_basis: 'per_g',
      incoterm: 'CIF', quote_valid_until: '2027-01-31',
    }, H);
    const floatyBody = await J(floaty);
    ok(floaty.status === 400 && (floatyBody.invalid || []).includes('priceAmountMinor'),
      `a float price is 400 at the route (${floaty.status})`);

    const wrongBasis = await post(`/procurement/rfqs/${RFQ}/responses`, {
      supplier_name: 'Route Fixture Supplier',
      price_amount_minor: 25000, price_currency: 'USD', price_basis: 'per_gram',
      incoterm: 'CIF', quote_valid_until: '2027-01-31',
    }, H);
    const wrongBasisBody = await J(wrongBasis);
    ok(wrongBasis.status === 400
       && (wrongBasisBody.invalid || []).some(x => String(x).includes('per_gram')),
      'an off-list basis is 400, echoing the value rather than guessing at it');

    // ── 8. the legacy caller is untouched ──────────────────────────────────
    const legacy = await post(`/procurement/rfqs/${RFQ}/responses`, {
      supplier_id: SUP, supplier_name: 'Route Fixture Supplier',
      price_per_kg: 1899.75, currency: 'EUR', lead_time_days: 28,
    }, H);
    const legacyBody = await J(legacy);
    ok(legacy.status === 200, 'a legacy caller sending only price_per_kg still works');
    ok(legacyBody.classification === 'capability',
      'and is classified capability — a per-kg float was never a 1 g quotation');
    const legacyRow = (await query(
      'SELECT price_per_kg, price_amount_minor FROM rfq_responses WHERE id=$1',
      [legacyBody.response_id])).rows[0];
    ok(Number(legacyRow.price_per_kg) === 1899.75, 'its legacy price is stored where it always was');
    ok(legacyRow.price_amount_minor === null, 'and nothing was invented in the new columns');

    // ── 9. an expired quote is complete but not live ───────────────────────
    const expired = await post(`/procurement/rfqs/${RFQ}/responses`, {
      supplier_name: 'Route Fixture Supplier',
      price_amount_minor: 25000, price_currency: 'USD', price_basis: 'per_g',
      incoterm: 'CIF', quote_valid_until: '2026-01-31',
    }, H);
    const expiredBody = await J(expired);
    ok(expiredBody.classification === 'quotation', 'an expired quote is still a QUOTATION by shape');
    ok(expiredBody.validity && expiredBody.validity.state === 'expired',
      'but its validity reads expired — complete is not the same as live');

    const noRfq = await post('/procurement/rfqs/rfq-does-not-exist/responses',
      { supplier_name: 'Route Fixture Supplier' }, H);
    ok(noRfq.status === 404, `a response against an unknown RFQ is 404 (${noRfq.status})`);

  } finally {
    if (server) server.close();
    await pool.end();
    cluster.destroy();
  }

  console.log(`\n  ${pass} assertion(s) passed · ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
