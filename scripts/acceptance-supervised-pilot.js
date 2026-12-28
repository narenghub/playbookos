#!/usr/bin/env node
/*
 * acceptance-supervised-pilot.js — the dress rehearsal.
 *
 * Every piece of the supervised path has been tested. The SEQUENCE has not: the
 * seven steps in order, through the real mounted router, as two real admin
 * identities, with the production-shaped holds in place — including
 * company:abiozen on a company whose slug IS abiozen, so the held-company case
 * is rehearsed rather than approximated.
 *
 * This is what the acceptance plan describes, run against a disposable database
 * instead of production. If it passes, the only thing standing between here and
 * a real pilot is mounting the route.
 *
 * Nothing external: no provider, no model, no spend. Provider modules are
 * replaced with counting spies for the whole run.
 *
 * Exit: 0 all passed · 1 a failure · 3 nothing executed.
 */
'use strict';

const DISPOSABLE = require('./lib/pg-disposable');

let pass = 0, fail = 0, executed = 0;
const ok = (c, m) => { executed++; if (c) { pass++; console.log(`  ok    ${m}`); } else { fail++; console.log(`  FAIL  ${m}`); } };
const step = (n, t) => console.log(`\n── STEP ${n} — ${t} ${'─'.repeat(Math.max(0, 56 - t.length))}`);

// Two named administrators. The whole design rests on them being different people.
const PROPOSER = 'naren@abiozen.invalid';
const APPROVER = 'prasanthi@abiozen.invalid';

const CO = '11111111-1111-4111-8111-111111111111';
const OBJ = 'obj-pilot';
const INQ = 'PILOT-INQ-1';

// Exactly the production shape, including the company hold this path must pass
// only by a claimed grant, and the two dispatch stops it must never reach.
const HOLDS = [
  ['company', 'abiozen', 'operational hold'],
  ['capability', 'email.send', 'external communication hold'],
  ['capability', 'whatsapp.send', 'external communication hold'],
  ['agent', 'cphi-followup', 'agent hold'],
  ['workflow', 'apollo-sequence', 'workflow hold'],
];

(async () => {
  let cluster, server;
  try { cluster = await DISPOSABLE.create({ label: 'acceptance-pilot' }); }
  catch (e) {
    console.log(`  --    no disposable Postgres: ${e.message}`);
    console.log('  --    NOT EXECUTED — this is not a pass.');
    process.exit(3);
  }

  process.env.DATABASE_URL = cluster.url;
  process.env.MIGRATION_DATABASE_URL = cluster.url;
  process.env.ADMIN_EMAIL = 'fixture-admin@fixture.invalid';
  process.env.ADMIN_PASSWORD = require('node:crypto').randomBytes(24).toString('hex');
  process.env.JWT_SECRET = require('node:crypto').randomBytes(32).toString('hex');

  // Provider spies installed BEFORE anything loads, so the whole dependency
  // graph gets them — a source grep proves nothing about transitive callers.
  const spy = { mail: 0, whatsapp: 0, model: 0 };
  const ModuleHook = require('node:module');
  const origLoad = ModuleHook._load;
  ModuleHook._load = function (request, parent, isMain) {
    if (/(^|\/)mailer$/.test(request)) {
      return new Proxy({}, { get: () => async () => { spy.mail++; throw new Error('PROVIDER CALLED: mailer'); } });
    }
    if (/(^|\/)whatsapp$/.test(request)) {
      return new Proxy({}, { get: () => async () => { spy.whatsapp++; throw new Error('PROVIDER CALLED: whatsapp'); } });
    }
    if (/(^|\/)llm-spend$/.test(request)) {
      return { meteredCall: async () => { spy.model++; throw new Error('MODEL CALLED'); }, worstCaseUsd: () => 0 };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: cluster.url });
  const query = (sql, params) => pool.query(sql, params);

  try {
    const { runAll } = require('../src/lib/migrate-all');
    const mig = await runAll(query, { seeds: false, log: () => {} });
    ok(mig && mig.ok, 'the real migration chain applies');

    const SUP = require('../src/lib/office/supervised-inquiry');
    const AUTONOMY = require('../src/lib/autonomy');
    const SCOPE = require('../src/lib/office/scope');

    // The company IS abiozen — the held one. The chain's own seed step may have
    // created it already (slug is unique), so take the existing row rather than
    // forcing an id and silently ending up with none.
    let companyId = CO;
    const existing = await query(`SELECT id FROM companies WHERE slug = 'abiozen'`);
    if (existing.rows[0]) {
      companyId = existing.rows[0].id;
    } else {
      await query(`INSERT INTO companies (id, slug, display_name) VALUES ($1,'abiozen','Abiozen LLC')`, [CO]);
    }
    ok(!!companyId, `the held company resolves (slug abiozen, id ${String(companyId).slice(0, 8)})`);
    await SCOPE.createObjective({
      id: OBJ, companyId, objective: 'supervised draft pilot', priority: 'P2',
      autonomyTier: 'supervised', approvalPolicy: 'all_consequential', createdBy: PROPOSER,
    }, { query });
    await query(
      `INSERT INTO inquiries (id, molecule_name, buyer_name, buyer_email, status, kyb_status)
       VALUES ($1,'FIXTURE-ONLY Compound (not a real product)','Synthetic Buyer','buyer@fixture.invalid',
               'in_conversation','passed')`, [INQ]);
    for (const [t, k, r] of HOLDS) {
      await query(`INSERT INTO autonomy_stops (scope_type, scope_key, reason, set_by) VALUES ($1,$2,$3,'fixture')`, [t, k, r]);
    }
    const holdCount = (await query(`SELECT COUNT(*)::int n FROM autonomy_stops`)).rows[0].n;
    ok(holdCount === HOLDS.length, `production-shaped holds in place, company:abiozen among them (${holdCount})`);

    // Mount the real router, with two real identities.
    const express = require('express');
    const { buildSupervisedInquiryRouter } = require('../src/api/supervised-inquiry-routes');
    let WHO = { id: 'u1', email: PROPOSER, role: 'admin' };
    const app = express();
    app.use('/api/supervised-inquiry', buildSupervisedInquiryRouter({
      query, pool,
      authMiddleware: (req, res, next) => { if (!WHO) return res.status(401).json({ error: 'Unauthorized' }); req.user = WHO; next(); },
      adminOnly: (req, res, next) => (req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Admin only' })),
    }));
    server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
    const port = server.address().port;
    const call = async (m, p, b) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/supervised-inquiry${p}`, {
        method: m, headers: { 'content-type': 'application/json' },
        body: b === undefined ? undefined : JSON.stringify(b),
      });
      let j = null; try { j = await r.json(); } catch { /* no body */ }
      return { status: r.status, body: j || {} };
    };
    const as = (email) => { WHO = { id: 'u-' + email, email, role: 'admin' }; };
    const grantRow = async (id) => (await query(
      `SELECT granted_by, approved_by, consumed_at, revoked_at FROM inquiry_supervised_grants WHERE id=$1`, [id])).rows[0];

    const payload = { note: 'prepare a reply for review', inquiry: INQ };

    // ── 1 ────────────────────────────────────────────────────────────────────
    step(1, 'the grant table exists and is empty');
    const t0 = await query(`SELECT COUNT(*)::int n FROM inquiry_supervised_grants`);
    ok(t0.rows[0].n === 0, `no grants before anyone has used it (${t0.rows[0].n})`);

    // ── 2 ────────────────────────────────────────────────────────────────────
    step(2, 'one proposal, by the first administrator');
    as(PROPOSER);
    const prop = await call('POST', '/grants',
      { action: 'prepare_draft', objectiveId: OBJ, inquiryId: INQ, payload });
    ok(prop.status === 201 && prop.body.id, `proposal created (${prop.status})`);
    ok(typeof prop.body.nonce === 'string' && prop.body.nonce.length > 20, 'the nonce is returned, once, to the proposer');
    ok(prop.body.approved === false, 'and it is marked unapproved — a proposal, not a grant');
    const r2 = await grantRow(prop.body.id);
    ok(r2.granted_by === PROPOSER && r2.approved_by === null,
      `recorded against the session identity (${r2.granted_by})`);

    // ── 3 ────────────────────────────────────────────────────────────────────
    step(3, 'it cannot run yet');
    const early = await call('POST', `/grants/${prop.body.id}/run`, { nonce: prop.body.nonce, payload });
    ok(early.status === 409 && early.body.refused === 'grant_not_claimable',
      `one human is not enough (${early.status} ${early.body.refused})`);
    ok((await grantRow(prop.body.id)).consumed_at === null, 'and the refusal consumed nothing');
    const self = await call('POST', `/grants/${prop.body.id}/approve`, {});
    ok(self.status === 403 && self.body.error === 'self_approval',
      `the proposer cannot approve their own grant (${self.status})`);

    // ── 4 ────────────────────────────────────────────────────────────────────
    step(4, 'a second administrator approves');
    as(APPROVER);
    const appr = await call('POST', `/grants/${prop.body.id}/approve`, {});
    ok(appr.status === 200 && appr.body.approved === true, `approved (${appr.status})`);
    ok(appr.body.nonce === undefined, 'the approver is NOT given the nonce — they cannot run what they approved');
    const r4 = await grantRow(prop.body.id);
    ok(r4.granted_by === PROPOSER && r4.approved_by === APPROVER,
      `both humans are on the record (${r4.granted_by} / ${r4.approved_by})`);

    // ── 5 ────────────────────────────────────────────────────────────────────
    step(5, 'run it once, under the company hold');
    as(PROPOSER);
    const run = await call('POST', `/grants/${prop.body.id}/run`, { nonce: prop.body.nonce, payload });
    ok(run.status === 200 && run.body.ok === true,
      `the draft is prepared under company:abiozen, by a claimed two-party grant (${run.status})`);
    ok(run.body.action === 'prepare_draft', `and what it did was prepare a draft (${run.body.action})`);
    ok((await grantRow(prop.body.id)).consumed_at !== null, 'the grant is consumed');

    // ── 6 ────────────────────────────────────────────────────────────────────
    step(6, 'nothing left the building');
    const sends = await query(
      `SELECT (SELECT COUNT(*)::int FROM email_log)                                   AS emails,
              (SELECT COUNT(*)::int FROM whatsapp_log)                                AS whatsapps,
              (SELECT COUNT(*)::int FROM inquiry_messages WHERE direction='outbound') AS delivered,
              (SELECT COUNT(*)::int FROM inquiry_quotes WHERE status='sent')           AS released`);
    const s = sends.rows[0];
    ok(s.emails === 0, `zero email_log rows (${s.emails})`);
    ok(s.whatsapps === 0, `zero whatsapp_log rows (${s.whatsapps})`);
    ok(s.delivered === 0, `zero DELIVERED inquiry messages (${s.delivered})`);
    ok(s.released === 0, `zero released quotations (${s.released})`);
    ok(spy.mail === 0 && spy.whatsapp === 0 && spy.model === 0,
      `zero provider and model calls anywhere in the graph (mail ${spy.mail}, wa ${spy.whatsapp}, model ${spy.model})`);
    const holdsNow = await query(`SELECT scope_type, scope_key FROM autonomy_stops ORDER BY 1,2`);
    ok(holdsNow.rows.length === HOLDS.length,
      `all ${HOLDS.length} holds still in force, none written or lifted by this path (${holdsNow.rows.length})`);
    const stillHeld = await AUTONOMY.checkStopped({ capability: 'email.send' }, { consequential: true, deps: { query } });
    ok(!!stillHeld, 'and email.send is still refused afterwards');

    // ── 7 ────────────────────────────────────────────────────────────────────
    step(7, 'replay, and the scheduler is unaffected');
    const replay = await call('POST', `/grants/${prop.body.id}/run`, { nonce: prop.body.nonce, payload });
    ok(replay.status === 409 && replay.body.refused === 'grant_not_claimable',
      `the same nonce a second time is refused (${replay.status})`);
    // The company hold is absolute for everything that is not a claimed grant.
    const schedStopped = await AUTONOMY.checkStopped({ company: 'abiozen', workflow: 'demand-pipeline' },
      { consequential: true, deps: { query } });
    ok(!!schedStopped && schedStopped.scope_type === 'company',
      `a scheduled job on the same company is still refused (${schedStopped && schedStopped.scope_type})`);
    const noGrant = await SUP.holdsRefusing(query, AUTONOMY.checkStopped, companyId);
    ok(noGrant && noGrant.refused === 'company_stop',
      `and this very path, with no claim, is still refused (${noGrant && noGrant.refused})`);

    console.log('\n── WHAT THE OPERATOR WOULD NOW HAVE ─────────────────────────');
    const draft = await query(
      `SELECT direction, COUNT(*)::int n FROM inquiry_messages GROUP BY direction ORDER BY 1`);
    for (const row of draft.rows) console.log(`  inquiry_messages ${row.direction}: ${row.n}`);
    const quotes = await query(`SELECT status, COUNT(*)::int n FROM inquiry_quotes GROUP BY status`);
    for (const row of quotes.rows) console.log(`  inquiry_quotes ${row.status}: ${row.n}`);
    console.log('  (a draft a human reads. Releasing it needs capability:email.send, which is held.)');

  } catch (e) {
    fail++;
    console.log(`  FAIL  the acceptance itself threw: ${e.stack}`);
  } finally {
    ModuleHook._load = origLoad;
    if (server) await new Promise(r => server.close(r));
    await pool.end().catch(() => {});
    try { cluster.destroy(); } catch (_) { /* best effort */ }
  }

  console.log(`\n  ${executed} assertion(s): ${pass} passed · ${fail} failed`);
  if (fail) process.exit(1);
  if (!executed) process.exit(3);
  process.exit(0);
})();
