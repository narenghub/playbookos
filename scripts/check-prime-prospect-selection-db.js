#!/usr/bin/env node
/*
 * check-prime-prospect-selection-db.js — selecting the existing prime pool,
 * read-only, with no discovery and no spend.
 *
 *   node scripts/check-prime-prospect-selection-db.js;  echo $?
 *
 * The prime pool already exists. Working it needs no Places call, and the point
 * of this file is that the selection path is READ-ONLY: it reaches the existing
 * rows through the real authenticated route and spends nothing.
 *
 * Linkabl's polarity is INVERTED against every other product: prime = HAS a
 * platform, because an ATS means real requisition volume. Get that backwards and
 * the worklist is precisely the firms least worth approaching, which is why it
 * is asserted here against both polarities rather than assumed.
 *
 * Also pins the Linkabl INBOUND boundary: no mailbox is provisioned, the empty
 * allowlist refuses rather than permits, and no path reads a personal inbox.
 *
 * Disposable cluster, synthetic fixtures. No provider, no spend, no send.
 * Exit: 0 all passed · 1 a failure · 3 nothing executed (NOT a pass).
 */
'use strict';

const DISPOSABLE = require('./lib/pg-disposable');
const crypto = require('node:crypto');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`  ok    ${m}`); } else { fail++; console.log(`  FAIL  ${m}`); } };

(async () => {
  let cluster;
  try { cluster = await DISPOSABLE.create({ label: 'prime-selection' }); }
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
  // No key, no flag: nothing in this file may reach a provider even by mistake.
  delete process.env.GOOGLE_PLACES_API_KEY;
  delete process.env.PROSPECTING_ENABLED;

  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: cluster.url });
  const query = (sql, params) => pool.query(sql, params);
  const ACTOR = 'fixture-admin@fixture.invalid';
  let server;

  try {
    const { runAll } = require('../src/lib/migrate-all');
    const mig = await runAll(query, { seeds: false, log: () => {} });
    ok(mig && mig.ok, 'the migration chain applies');

    // Four Linkabl firms across the two axes that decide the pool, plus one
    // GolfNex row to prove the product filter is doing work.
    const rows = [
      ['linkabl', 'pl-1', 'Has ATS, reachable',      'bullhorn', true,  'qualified'],
      ['linkabl', 'pl-2', 'Has ATS, unreachable',    'greenhouse', false, 'qualified'],
      ['linkabl', 'pl-3', 'No ATS, reachable',       null,       true,  'qualified'],
      ['linkabl', 'pl-4', 'Has ATS, not qualified',  'lever',    true,  'new'],
      ['golfnex', 'pg-1', 'A golf course',           null,       true,  'qualified'],
    ];
    for (const [product, placeId, name, platform, reachable, status] of rows) {
      await query(
        `INSERT INTO prospects (product, place_id, name, subtype, region, status,
                                booking_platform, reachable, website, created_at)
         VALUES ($1,$2,$3,'tech','Chicago, IL',$4,$5,$6,'https://example.invalid',NOW())`,
        [product, placeId, name, status, platform, reachable]);
    }
    ok(true, 'five fixture prospects exist — four Linkabl, one GolfNex');

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api', require('../src/api/routes'));
    server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}/api`;

    const login = await fetch(`${base}/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: ACTOR, password: ADMIN_PASSWORD }),
    });
    const token = (await login.json()).token;
    ok(!!token, 'logged in through the real login route');
    const H = { authorization: `Bearer ${token}` };
    const get = async (qs) => (await fetch(`${base}/prospects?${qs}`, { headers: H })).json();

    // ── 1. the door is shut ────────────────────────────────────────────────
    const anon = await fetch(`${base}/prospects?product=linkabl`);
    ok(anon.status === 401, `the prospect list needs a token (${anon.status})`);

    // ── 2. INVERTED POLARITY — prime for Linkabl is HAVING a platform ──────
    const prime = await get('product=linkabl&status=qualified&booking_platform=prime&reachable=true');
    const names = (prime.items || []).map((r) => r.name);
    ok(prime.prime_signal === 'platform',
      `Linkabl's prime signal is 'platform' (${prime.prime_signal}) — inverted against every other product`);
    ok(names.length === 1 && names[0] === 'Has ATS, reachable',
      `the prime pool is the reachable firm WITH an ATS (${JSON.stringify(names)})`);
    ok(!names.includes('No ATS, reachable'),
      'and excludes the reachable firm without one — that is the GolfNex rule, not this one');
    ok(!names.includes('Has ATS, not qualified'),
      'and excludes an unqualified row, however good its signal');
    ok(!names.includes('Has ATS, unreachable'),
      'and excludes the unreachable one — it needs a phone call, not a worklist slot');

    // ── 2b. STATUS IS A SEPARATE AXIS, AND OMITTING IT WIDENS THE LIST ─────
    //
    // Not a defect — the route composes filters, and `status` is its own
    // parameter (routes.js:5223). But the SUMMARY counts require
    // status='qualified' while the LIST does not, so a caller that filters on
    // prime+reachable and omits status gets rows its own headline count
    // excludes. Pinned here because the first version of this file omitted it
    // and read the disagreement as a bug.
    const noStatus = await get('product=linkabl&booking_platform=prime&reachable=true');
    ok((noStatus.items || []).length === 2 && noStatus.summary.on_platform_reachable === 1,
      'without status= the list returns 2 while the summary counts 1 — status must be passed too');

    // ── 3. the summary counts agree with the rows ──────────────────────────
    ok(prime.summary.on_platform_reachable === 1,
      `on_platform_reachable is 1 (${prime.summary.on_platform_reachable})`);
    ok(prime.summary.prime_pool === prime.summary.on_platform_reachable,
      'and prime_pool resolves to it, so the page need not know the polarity');

    // ── 4. the product filter is load-bearing ──────────────────────────────
    const golf = await get('product=golfnex&booking_platform=prime&reachable=true');
    ok(golf.prime_signal === 'no-platform',
      `GolfNex's prime signal is the opposite (${golf.prime_signal})`);
    ok((golf.items || []).every((r) => r.product === 'golfnex'),
      'and no Linkabl row appears under GolfNex — prospects are product-scoped');
    ok(!(prime.items || []).some((r) => r.product === 'golfnex'),
      'nor the reverse');

    // ── 5. IT IS READ-ONLY ─────────────────────────────────────────────────
    const before = (await query('SELECT COUNT(*)::int c FROM prospects')).rows[0].c;
    await get('product=linkabl&status=qualified&booking_platform=prime&reachable=true');
    await get('product=linkabl');
    const after = (await query('SELECT COUNT(*)::int c FROM prospects')).rows[0].c;
    ok(before === after && after === 5,
      `selecting the pool writes NOTHING (${before} → ${after}) — no discovery, no spend`);

    const touched = (await query(
      `SELECT COUNT(*)::int c FROM prospects WHERE qualified_at IS NOT NULL`)).rows[0].c;
    ok(touched === 0, 'and re-reading does not re-qualify anything');

    // ── 6. the discovery path stays off ────────────────────────────────────
    //
    // The master flag is unset in this process, so the paid pipeline is a no-op
    // even if something called it. Asserted rather than assumed.
    const { runProspecting } = require('../src/lib/agents/prospecting');
    const off = await runProspecting('linkabl', {
      deps: { searchText: async () => { throw new Error('a provider must not be reached'); },
        query, logAgentActivity: async () => {} },
    });
    ok(off.enabled === false && off.calls_made === 0,
      'and paid discovery is OFF by default — the pool is workable without it');

    // ── 7. THE LINKABL INBOUND BOUNDARY ────────────────────────────────────
    const MB = require('../src/lib/products/mailboxes');
    const li = MB.ingestionAllowed({ product: 'linkabl', mailbox: 'naren@adificetechnologies.com' });
    ok(li.allowed === false && li.reason === 'no_inbound_mailbox_provisioned',
      'Linkabl has NO inbound mailbox, and the empty allowlist refuses rather than permitting');
    ok(MB.ingestionAllowed({ product: 'linkabl', mailbox: 'sales@abiozen.com' }).allowed === false,
      "and cannot borrow Abiozen's — ingestion does not cross the entity boundary");
    ok(MB.ingestionAllowed({ product: 'abiozen', mailbox: 'naren@abiozen.com' }).reason === 'private_inbox',
      'no product ingests the private inbox — personal mail is never scraped');
    ok(MB.REGISTRY.linkabl.privateInboxes.length === 0
       && MB.REGISTRY.linkabl.inbound.length === 0,
      'Linkabl registers neither an inbound nor a private mailbox — nothing to authenticate yet');

  } finally {
    if (server) server.close();
    await pool.end();
    cluster.destroy();
  }

  console.log(`\n  ${pass} assertion(s) passed · ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
