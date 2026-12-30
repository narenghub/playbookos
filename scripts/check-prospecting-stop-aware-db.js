#!/usr/bin/env node
/*
 * check-prospecting-stop-aware-db.js — the one pipeline that spends money must
 * be reachable by a hold.
 *
 *   node scripts/check-prospecting-stop-aware-db.js;  echo $?
 *
 * Prospecting calls Google Places. It was already CAPPED (callCap, 150 for
 * sitenex ≈ $4, otherwise PROSPECTING_CALL_CAP default 300), METERED
 * (calls_made, reported through logAgentActivity), and OFF by default
 * (PROSPECTING_ENABLED). It was not STOP-AWARE: there was no checkStopped
 * anywhere in it, so `adminOnly` was the only gate and a company, agent or
 * workflow hold did not reach the one pipeline that spends.
 *
 * Every assertion below proves a refusal happened BEFORE a paid call, by
 * injecting a searchText that fails the test if it is ever invoked.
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
  try { cluster = await DISPOSABLE.create({ label: 'prospecting-stop' }); }
  catch (e) {
    console.log(`  --    no disposable Postgres: ${e.message}`);
    console.log('  --    NOT EXECUTED — this is not a pass.');
    process.exit(3);
  }

  process.env.DATABASE_URL = cluster.url;
  process.env.MIGRATION_DATABASE_URL = cluster.url;
  process.env.ADMIN_EMAIL = 'fixture-admin@fixture.invalid';
  process.env.ADMIN_PASSWORD = crypto.randomBytes(24).toString('hex');
  process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');

  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: cluster.url });
  const query = (sql, params) => pool.query(sql, params);
  const ACTOR = 'fixture-admin@fixture.invalid';
  const CO = 'co-' + crypto.randomBytes(4).toString('hex');

  // Injected so a paid call is impossible to miss: if prospecting reaches the
  // provider, `spent` is non-zero and the assertions say so.
  let spent = 0;
  const countingSearch = async () => { spent++; return { places: [] }; };
  const oneTile = [{ product: 'linkabl', subtype: 'tech', region: 'Chicago, IL', term: 'IT staffing agency' }];
  const ON = { PROSPECTING_ENABLED: 'true' };
  const noopLog = async () => {};
  const okDB = async () => ({ rows: [] });

  try {
    const { runAll } = require('../src/lib/migrate-all');
    const mig = await runAll(query, { seeds: false, log: () => {} });
    ok(mig && mig.ok, 'the migration chain applies');

    const autonomy = require('../src/lib/autonomy');
    await autonomy.migrateAutonomy(query);
    await query(
      `INSERT INTO companies (id, slug, display_name, status, created_at)
       VALUES ($1,'linkabl','Fixture Linkabl','active',NOW())`, [CO]);

    const { runProspecting } = require('../src/lib/agents/prospecting');
    // The verdict cache keeps a consequential snapshot for TTL_CONSEQUENTIAL_MS
    // (1000ms). These phases change the stop table faster than that, so each one
    // clears the snapshot through autonomy's own exported hook — sleeping a
    // second per phase would pass by coincidence rather than by design.
    const run = (extra = {}) => (autonomy.resetForTests(), runProspecting('linkabl', {
      deps: { env: ON, tilesForProduct: () => oneTile, searchText: countingSearch,
        logAgentActivity: noopLog, query: okDB, ...extra },
    }));

    // ── 1. no stop: it runs, and it spends ─────────────────────────────────
    spent = 0;
    const clean = await run();
    ok(clean.enabled === true && !clean.stopped, 'with no hold in force, prospecting runs');
    ok(spent > 0, `and reaches the provider (${spent} call(s)) — so this file can tell the difference`);

    // ── 2. a COMPANY hold reaches it ───────────────────────────────────────
    // This is the one that was silently covering nothing: matchStop matches a
    // company stop only when the context carries a company key.
    await autonomy.stop({ scope_type: 'company', scope_key: 'linkabl',
      reason: 'fixture company hold', actor: ACTOR }, { deps: { query } });
    spent = 0;
    const byCompany = await run();
    ok(byCompany.stopped === true, 'a COMPANY hold stops prospecting');
    ok(byCompany.stop_scope === 'company:linkabl', `naming the scope (${byCompany.stop_scope})`);
    ok(spent === 0, 'and NOT ONE paid call was made');
    ok(byCompany.calls_made === 0, 'the meter agrees: zero calls');
    await autonomy.resume({ scope_type: 'company', scope_key: 'linkabl',
      reason: 'fixture resume for acceptance', actor: ACTOR }, { deps: { query } });

    // ── 3. THE CAPABILITY STOP IS EXPRESSIBLE AT ALL ───────────────────────
    //
    // The property that had to be fixed first. stop() refuses a scope that
    // matches nothing — "this stop would protect nothing" — which is a real
    // safeguard against an operator typing a hold that silently covers nothing.
    // Before prospecting.discover was registered in autonomy's CAPABILITIES, the
    // pipeline passed that string to checkStopped and the matching hold COULD
    // NOT BE CREATED, so it read as an available control and was unopenable.
    ok(autonomy.CAPABILITIES.includes('prospecting.discover'),
      'prospecting.discover is a registered capability, so a hold on it can be created');
    const unregistered = await autonomy.stop({ scope_type: 'capability',
      scope_key: 'prospecting.invented', reason: 'fixture bogus scope', actor: ACTOR },
      { deps: { query } });
    ok(unregistered && unregistered.ok === false,
      'and an UNREGISTERED capability is still refused — the safeguard is intact');

    // ── 4. a CAPABILITY hold reaches it ────────────────────────────────────
    await autonomy.stop({ scope_type: 'capability', scope_key: 'prospecting.discover',
      reason: 'fixture capability hold', actor: ACTOR }, { deps: { query } });
    spent = 0;
    const byCap = await run();
    ok(byCap.stopped === true && byCap.stop_scope === 'capability:prospecting.discover',
      'a CAPABILITY hold stops it');
    ok(spent === 0, 'with no paid call');
    await autonomy.resume({ scope_type: 'capability', scope_key: 'prospecting.discover',
      reason: 'fixture resume for acceptance', actor: ACTOR }, { deps: { query } });

    // ── 5. a GLOBAL hold reaches it ────────────────────────────────────────
    await autonomy.stop({ scope_type: 'global',
      reason: 'fixture global hold', actor: ACTOR }, { deps: { query } });
    spent = 0;
    const byGlobal = await run();
    ok(byGlobal.stopped === true && spent === 0, 'a GLOBAL hold stops it, with no paid call');
    await autonomy.resume({ scope_type: 'global',
      reason: 'fixture resume for acceptance', actor: ACTOR }, { deps: { query } });

    // ── 6. another company's hold does NOT stop it ─────────────────────────
    await autonomy.stop({ scope_type: 'company', scope_key: 'abiozen',
      reason: 'fixture other-company hold', actor: ACTOR }, { deps: { query } });
    spent = 0;
    const otherCo = await run();
    ok(otherCo.stopped !== true && spent > 0,
      "another company's hold does not stop Linkabl discovery — the hold is specific");
    await autonomy.resume({ scope_type: 'company', scope_key: 'abiozen',
      reason: 'fixture resume for acceptance', actor: ACTOR }, { deps: { query } });

    // ── 7. the refusal is recorded ─────────────────────────────────────────
    let refusals = [];
    for (let i = 0; i < 20 && !refusals.length; i++) {
      refusals = (await query(
        `SELECT scope_type, scope_key, action, detail FROM autonomy_events
          WHERE action='REFUSED' AND detail->>'what' = 'prospecting.discover' ORDER BY at`)).rows;
      if (!refusals.length) await new Promise(r => setTimeout(r, 50));
    }
    ok(refusals.length >= 3,
      `each of the three refusing scopes is recorded against prospecting.discover (${refusals.length} rows)`);
    ok(refusals.some(r => r.detail && r.detail.product === 'linkabl'),
      'carrying the product that was refused');

    // ── 8. FAIL CLOSED on an unreadable kill state ─────────────────────────
    //
    // An unreadable database must not authorise spending. Injected rather than
    // simulated: this autonomy stub throws exactly as a dead Postgres would.
    spent = 0;
    autonomy.resetForTests();
    const undetermined = await runProspecting('linkabl', {
      deps: { env: ON, tilesForProduct: () => oneTile, searchText: countingSearch,
        logAgentActivity: noopLog, query: okDB,
        autonomy: { checkStopped: async () => { throw new Error('connection terminated'); },
          recordRefusal: () => {} } },
    });
    ok(undetermined.stopped === true && undetermined.stop_scope === 'authorization_undetermined',
      'an unreadable kill state REFUSES rather than proceeding');
    ok(spent === 0, 'and spends nothing while unsure');

    // ── 9. the master flag still short-circuits without a database ─────────
    spent = 0;
    autonomy.resetForTests();
    const off = await runProspecting('linkabl', {
      deps: { env: {}, tilesForProduct: () => oneTile, searchText: countingSearch,
        logAgentActivity: noopLog,
        query: async () => { throw new Error('the database must not be touched'); },
        autonomy: { checkStopped: async () => { throw new Error('must not be consulted'); },
          recordRefusal: () => {} } },
    });
    ok(off.enabled === false && spent === 0,
      'PROSPECTING_ENABLED off is still a no-op that touches neither database nor provider');

  } finally {
    await pool.end();
    cluster.destroy();
  }

  console.log(`\n  ${pass} assertion(s) passed · ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
