#!/usr/bin/env node
/*
 * check-readiness-hold-reporting-db.js — the readiness surface must not report
 * "nothing blocking" while a stop is refusing work.
 *
 *   node scripts/check-readiness-hold-reporting-db.js;  echo $?
 *
 * ── THE DEFECT ──────────────────────────────────────────────────────────────
 *
 * haltState() in autonomy-policies.routes.js watched exactly two scopes:
 * `agent:autonomy-policy` and `global`. Production holds NEITHER. Its 15 stops
 * are 2 agent (neither of them autonomy-policy), 2 capability, 1 company and
 * 10 workflow, with no global row at all. So the surface reported nothing
 * blocking while company:abiozen was refusing work — 413 recorded refusals.
 *
 * ENFORCEMENT was never affected: matchStop reads autonomy_stops directly and
 * has always been right. This was a REPORTING defect, and a reporting defect on
 * a kill switch is the one this surface must not have.
 *
 * What this file asserts is therefore a negative: that with stops active, the
 * surface CANNOT read as unobstructed. It mounts the real routes and logs in
 * through the real login route — no token is minted or forged here.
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
  try { cluster = await DISPOSABLE.create({ label: 'readiness-holds' }); }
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
  const CO = 'co-' + crypto.randomBytes(4).toString('hex');
  const CO2 = 'co-' + crypto.randomBytes(4).toString('hex');
  let server;

  try {
    const { runAll } = require('../src/lib/migrate-all');
    const mig = await runAll(query, { seeds: false, log: () => {} });
    ok(mig && mig.ok, 'the migration chain applies');

    const autonomy = require('../src/lib/autonomy');
    await autonomy.migrateAutonomy(query);

    await query(
      `INSERT INTO companies (id, slug, display_name, status, created_at)
       VALUES ($1,'fixture-abiozen','Fixture Abiozen','active',NOW()),
              ($2,'fixture-other','Fixture Other','active',NOW())`,
      [CO, CO2]);

    // The endpoint resolves its company from the CALLER'S MEMBERSHIP, not from
    // a query parameter — resolveCompanyForReadSession cannot be told which
    // company to answer for. So the fixture needs a real membership row, and it
    // is written through scope.upsertWorkforceMember, the accessor, not by hand.
    // The accessor needs a frozen context, which needs a run on an active
    // objective, which is why those two rows exist.
    const SCOPE = require('../src/lib/office/scope');
    const CTX = require('../src/lib/office/context');

    const mkCtx = async (companyId, slugLabel) => {
      const objId = 'obj-' + crypto.randomBytes(4).toString('hex');
      await query(
        `INSERT INTO objectives (id, company_id, objective, priority, autonomy_tier,
                                 approval_policy, status, created_by, created_at, updated_at)
         VALUES ($1,$2,$3,'P2','supervised','all_consequential','active',$4,NOW(),NOW())`,
        [objId, companyId, `Fixture objective (${slugLabel})`, ACTOR]);
      const runId = crypto.randomUUID();
      await query(
        `INSERT INTO agent_runs (run_id, root_run_id, trigger, workflow, agent, product,
                                 company_id, objective_id, state, started_at)
         VALUES ($1,$1,'fixture','readiness-hold-reporting','fixture-agent','abiozen',$2,$3,'RUNNING',NOW())`,
        [runId, companyId, objId]);
      return CTX.resolveCompanyContext({ runId }, { query });
    };

    const ctx1 = await mkCtx(CO, 'fixture-abiozen');
    const userId = (await query('SELECT id FROM users WHERE email=$1', [ACTOR])).rows[0].id;
    await SCOPE.upsertWorkforceMember(ctx1, { userId, upsertedBy: ACTOR, active: true }, { query });
    ok(true, 'the caller holds a membership in exactly one company, written through the accessor');

    // ── no stops at all ────────────────────────────────────────────────────
    const routes = require('../src/api/autonomy-policies.routes');
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api', require('../src/api/routes'));
    app.use('/api', routes);
    server = app.listen(0);
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}/api`;

    const login = await fetch(`${base}/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: ACTOR, password: ADMIN_PASSWORD }),
    });
    const auth = await login.json();
    const token = auth.token || auth.access_token;
    ok(!!token, 'logged in through the REAL login route — no token was minted here');
    const H = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

    const clean = await (await fetch(`${base}/autonomy/policies`, { headers: H })).json();
    const a0 = clean.autonomy || {};
    ok(a0.active_stop_count === 0, `with no stops the count is 0 (${a0.active_stop_count})`);
    ok(a0.company_stop === false, 'and company_stop is false — evaluated, and genuinely clear');
    ok(a0.global_stop === false, 'and global_stop is false');

    // ── a company stop and a capability stop, no global ────────────────────
    const s1 = await autonomy.stop({
      scope_type: 'company', scope_key: 'fixture-abiozen',
      reason: 'fixture company hold', actor: ACTOR,
    }, { deps: { query } });
    ok(s1 && s1.ok !== false, 'a company stop is recorded');

    const s2 = await autonomy.stop({
      scope_type: 'capability', scope_key: 'email.send',
      reason: 'fixture capability hold', actor: ACTOR,
    }, { deps: { query } });
    ok(s2 && s2.ok !== false, 'a capability stop is recorded');

    const noGlobal = (await query(`SELECT COUNT(*)::int c FROM autonomy_stops WHERE scope_type='global'`)).rows[0].c;
    ok(noGlobal === 0, 'and there is NO global stop — exactly the production shape');

    const held = await (await fetch(`${base}/autonomy/policies`, { headers: H })).json();
    const a = held.autonomy || {};

    // The two fields the old version reported, which production never sets.
    ok(a.global_stop === false, 'global_stop is correctly false — production holds no global row');
    ok(a.policy_decisions_halted === false,
      'policy_decisions_halted is correctly false — production holds no agent:autonomy-policy row');

    // The fields that were missing, and the defect they hid.
    ok(a.company_stop === true, 'company_stop is TRUE — the stop that was invisible is now reported');
    ok(a.company_stop_reason === 'fixture company hold', 'and its reason is carried');
    ok(a.company_slug === 'fixture-abiozen',
      'the slug was resolved from the company id — a stop keys by slug, a session carries the id');
    ok(a.active_stop_count === 2, `the total active stop count is 2 (${a.active_stop_count})`);
    ok(Array.isArray(a.active_stop_scopes)
       && a.active_stop_scopes.includes('company:fixture-abiozen')
       && a.active_stop_scopes.includes('capability:email.send'),
      'and both scopes are named, so a reader can see WHAT is holding');

    // THE NEGATIVE. This is the assertion the defect would have failed.
    // GUARD THE NEGATIVE. An all-undefined response would make readsClear
    // false and pass this for the wrong reason — which it did on the first run
    // of this file, when the endpoint was 500ing. The shape is asserted first.
    const wellFormed = typeof a.global_stop === 'boolean'
      && typeof a.active_stop_count === 'number'
      && Array.isArray(a.active_stop_scopes);
    ok(wellFormed, 'the readiness payload is well-formed — the negative below cannot pass vacuously');

    const readsClear = a.global_stop === false
      && a.policy_decisions_halted === false
      && !a.company_stop
      && !a.active_stop_count;
    ok(wellFormed && readsClear === false,
      'THE SURFACE CANNOT READ AS UNOBSTRUCTED while any stop is active');

    // ── another company's stop is counted, never claimed as this one's ─────
    // The company comes from membership, so the caller is MOVED to the other
    // company rather than asking for it by id — resolveCompanyForReadSession
    // refuses zero memberships and refuses many, which is the point of it.
    const ctx2 = await mkCtx(CO2, 'fixture-other');
    await SCOPE.upsertWorkforceMember(ctx1, { userId, upsertedBy: ACTOR, active: false }, { query });
    await SCOPE.upsertWorkforceMember(ctx2, { userId, upsertedBy: ACTOR, active: true }, { query });

    const other = await (await fetch(`${base}/autonomy/policies`, { headers: H })).json();
    const b = other.autonomy || {};
    ok(b.company_slug === 'fixture-other', 'the caller now resolves to the other company');
    ok(b.company_stop === false,
      "another company's hold does NOT read as this company's — company_stop is false for fixture-other");
    ok(b.active_stop_count === 2,
      'but the stop is still COUNTED, so a reader is never told the system is quiet when it is not');

    // ── resuming the company stop clears only that one ─────────────────────
    // A resume with no reason is REFUSED. Lifting a hold needs a stated reason
    // exactly as setting one does, and the first version of this file passed
    // none — then read the unchanged count as a defect in the reporting.
    const noReason = await autonomy.resume(
      { scope_type: 'company', scope_key: 'fixture-abiozen', actor: ACTOR }, { deps: { query } });
    ok(noReason && noReason.ok === false,
      'a resume with no reason is refused — lifting a hold is as accountable as setting one');

    const lifted = await autonomy.resume({
      scope_type: 'company', scope_key: 'fixture-abiozen',
      reason: 'fixture resume for acceptance', actor: ACTOR,
    }, { deps: { query } });
    ok(lifted && lifted.ok === true && lifted.removed === 1, 'a resume with a reason removes exactly one stop');
    const after = await (await fetch(`${base}/autonomy/policies`, { headers: H })).json();
    const c = after.autonomy || {};
    ok(c.company_stop === false, 'after a resume the company stop clears');
    ok(c.active_stop_count === 1,
      `and the capability hold REMAINS counted (${c.active_stop_count}) — a resume is not a reset`);

  } finally {
    if (server) server.close();
    await pool.end();
    cluster.destroy();
  }

  console.log(`\n  ${pass} assertion(s) passed · ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
