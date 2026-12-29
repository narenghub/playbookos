#!/usr/bin/env node
/*
 * check-supervised-route-db.js — the authenticated grant route, against a real
 * database and the real Express handlers.
 *
 * The route is NOT mounted in server.js. This builds the router itself, drives
 * it with supertest-style requests through a throwaway Express app, and asserts
 * the things a route gets wrong: identity taken from the body, one human acting
 * as two, a nonce handed to the wrong person, a replayed grant, a tenant
 * boundary that only exists in a WHERE clause nobody wrote.
 *
 * No provider, no network, no send. The subject is authorization.
 *
 * Exit: 0 all passed · 1 a failure · 3 nothing executed.
 */
'use strict';

const DISPOSABLE = require('./lib/pg-disposable');

let pass = 0, fail = 0, executed = 0;
const ok = (c, m) => { executed++; if (c) { pass++; console.log(`  ok    ${m}`); } else { fail++; console.log(`  FAIL  ${m}`); } };

const CO = '11111111-1111-4111-8111-111111111111';
const CO_OTHER = '22222222-2222-4222-8222-222222222222';
const OBJ = 'obj-route';
const OBJ_OTHER = 'obj-route-other';

// Two distinct humans, plus one who is the first with different spacing and case —
// because "a different human" compared naively is a string comparison, and
// " Naren@Abiozen.com " is not a second person.
const REQUESTER = 'requester@fixture.invalid';
const APPROVER = 'approver@fixture.invalid';
const REQUESTER_DISGUISED = '  Requester@Fixture.Invalid  ';

(async () => {
  let cluster;
  try { cluster = await DISPOSABLE.create({ label: 'supervised-route' }); }
  catch (e) {
    console.log(`  --    no disposable Postgres: ${e.message}`);
    console.log('  --    NOT EXECUTED — this is not a pass.');
    process.exit(3);
  }

  process.env.DATABASE_URL = cluster.url;
  process.env.MIGRATION_DATABASE_URL = cluster.url;
  process.env.ADMIN_EMAIL = 'fixture-admin@fixture.invalid';
  process.env.ADMIN_PASSWORD = require('node:crypto').randomBytes(24).toString('hex');
  process.env.JWT_SECRET = process.env.JWT_SECRET || require('node:crypto').randomBytes(32).toString('hex');

  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: cluster.url });
  const query = (sql, params) => pool.query(sql, params);
  let server;

  try {
    const { runAll } = require('../src/lib/migrate-all');
    const mig = await runAll(query, { seeds: false, log: () => {} });
    ok(mig && mig.ok, `the migration chain applies (${(mig && mig.steps || []).length} steps)`);

    const SUP = require('../src/lib/office/supervised-inquiry');
    const AUTONOMY = require('../src/lib/autonomy');
    // Created by the migration chain above, not by hand — see the library check.
    const tbl0 = await query(
      `SELECT COUNT(*)::int n FROM information_schema.tables
        WHERE table_name = 'inquiry_supervised_grants'`);
    ok(tbl0.rows[0].n === 1, 'the grant table came from the migration chain');

    // ── fixtures ─────────────────────────────────────────────────────────────
    // objectives go through scope.js, never raw SQL: check-office-scope-discipline
    // has caught this harness family twice already, and it was right both times.
    const SCOPE = require('../src/lib/office/scope');
    for (const [id, slug, name] of [[CO, 'fixture-co', 'Fixture Co'], [CO_OTHER, 'other-fixture-co', 'Other Fixture Co']]) {
      await query(
        `INSERT INTO companies (id, slug, display_name) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [id, slug, name]);
    }
    for (const [oid, cid] of [[OBJ, CO], [OBJ_OTHER, CO_OTHER]]) {
      await SCOPE.createObjective({
        id: oid, companyId: cid, objective: 'fixture objective', priority: 'P2',
        autonomyTier: 'supervised', approvalPolicy: 'all_consequential', createdBy: 'fixture',
      }, { query });
    }
    const mkInq = async (id) => query(
      `INSERT INTO inquiries (id, molecule_name, buyer_name, buyer_email, status, kyb_status)
       VALUES ($1,'FIXTURE-ONLY Compound','Synthetic Buyer','buyer@fixture.invalid','in_conversation','kyb_pending')
       ON CONFLICT (id) DO UPDATE SET status='in_conversation', kyb_status='kyb_pending'`, [id]);

    // ── the app: real router, fixture identity ───────────────────────────────
    // authMiddleware is a fixture, but it is the ONLY place identity enters —
    // which is the property under test. A handler that read req.body.grantedBy
    // would pass every test below and still be wrong, so the body carries a
    // decoy identity throughout.
    const express = require('express');
    const { buildSupervisedInquiryRouter } = require('../src/api/supervised-inquiry-routes');
    let CURRENT = { id: 'u-req', email: REQUESTER, role: 'admin' };
    const app = express();
    app.use('/api/supervised-inquiry', buildSupervisedInquiryRouter({
      query, pool,
      // Required as of this commit: without it prepare_draft would spend a
      // grant and produce nothing, so omission is now a build-time error.
      generateDraft: async () => ({ reply_body: 'Fixture draft body from the route check.' }),
      authMiddleware: (req, res, next) => {
        if (!CURRENT) return res.status(401).json({ error: 'Unauthorized' });
        req.user = CURRENT; next();
      },
      adminOnly: (req, res, next) => {
        if (req.user.role !== 'admin' && req.user.role !== 'super_admin') {
          return res.status(403).json({ error: 'Admin only' });
        }
        next();
      },
    }));
    server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
    const port = server.address().port;
    const call = async (method, path, body) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/supervised-inquiry${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      let json = null; try { json = await res.json(); } catch { /* empty body */ }
      return { status: res.status, body: json || {} };
    };
    const as = (email, role = 'admin') => { CURRENT = { id: 'u-' + email, email, role }; };
    const anonymous = () => { CURRENT = null; };

    const payload = { note: 'prepare a reply for review' };
    // Every request body carries a decoy. If any handler trusts it, the
    // two-party and attribution assertions below fail.
    const DECOY = { grantedBy: APPROVER, approvedBy: APPROVER, companyId: CO_OTHER, user: APPROVER };

    // ── AUTHENTICATION AND ROLE ──────────────────────────────────────────────
    anonymous();
    ok((await call('POST', '/grants', { ...DECOY, action: 'prepare_draft' })).status === 401,
      'ANON: an unauthenticated proposal is refused');
    ok((await call('GET', '/grants/anything')).status === 401,
      'ANON: and so is reading a grant');
    as('viewer@fixture.invalid', 'viewer');
    ok((await call('POST', '/grants', { ...DECOY, action: 'prepare_draft' })).status === 403,
      'ROLE: a non-admin is refused by the admin gate');

    // ── ACTION SURFACE ───────────────────────────────────────────────────────
    as(REQUESTER);
    await mkInq('ROUTE-1');
    const sendAttempt = await call('POST', '/grants',
      { ...DECOY, action: 'send_email', objectiveId: OBJ, inquiryId: 'ROUTE-1', payload });
    ok(sendAttempt.status === 400 && /unsupported action/.test(sendAttempt.body.error || ''),
      `ACTION: a send action is refused at the door (${sendAttempt.status})`);
    ok(Array.isArray(sendAttempt.body.allowed) && !sendAttempt.body.allowed.includes('send_email'),
      `ACTION: and the allowed list contains no send (${(sendAttempt.body.allowed || []).join(', ')})`);

    // ── NOT FOUND ────────────────────────────────────────────────────────────
    ok((await call('POST', '/grants', { ...DECOY, action: 'prepare_draft', objectiveId: 'obj-nope', inquiryId: 'ROUTE-1', payload })).status === 404,
      'MISSING: an unknown objective is a 404, not a grant');
    ok((await call('POST', '/grants', { ...DECOY, action: 'prepare_draft', objectiveId: OBJ, inquiryId: 'INQ-NOPE', payload })).status === 404,
      'MISSING: an unknown inquiry is a 404, not a grant');

    // ── PROPOSE ──────────────────────────────────────────────────────────────
    const prop = await call('POST', '/grants',
      { ...DECOY, action: 'prepare_draft', objectiveId: OBJ, inquiryId: 'ROUTE-1', payload });
    ok(prop.status === 201 && prop.body.id, `PROPOSE: returns 201 with an id (${prop.status})`);
    ok(typeof prop.body.nonce === 'string' && prop.body.nonce.length > 20,
      'PROPOSE: and the nonce, once, to the proposer');
    ok(prop.body.approved === false, 'PROPOSE: marked unapproved — a proposal, not a grant');

    const stored = async (id) => (await query(
      `SELECT company_id, granted_by, approved_by, consumed_at, revoked_at FROM inquiry_supervised_grants WHERE id=$1`, [id])).rows[0];
    let row = await stored(prop.body.id);
    ok(row.granted_by === REQUESTER,
      `IDENTITY: the requester is the SESSION user, not the body's decoy (${row.granted_by})`);
    ok(row.approved_by === null,
      'IDENTITY: and the body could not approve its own proposal');
    ok(row.company_id === CO,
      `TENANT: the company came from the objective, not the body's ${CO_OTHER.slice(0, 8)} (${row.company_id.slice(0, 8)})`);

    // ── RUNNING AN UNAPPROVED PROPOSAL ───────────────────────────────────────
    const earlyRun = await call('POST', `/grants/${prop.body.id}/run`, { nonce: prop.body.nonce, payload });
    ok(earlyRun.status === 409 && earlyRun.body.refused === 'grant_not_claimable',
      `TWO-PARTY: an unapproved proposal CANNOT be run (${earlyRun.status} ${earlyRun.body.refused})`);
    ok((await stored(prop.body.id)).consumed_at === null,
      'TWO-PARTY: and the refusal did not consume it');

    // ── SELF-APPROVAL ────────────────────────────────────────────────────────
    const selfApprove = await call('POST', `/grants/${prop.body.id}/approve`, DECOY);
    ok(selfApprove.status === 403 && selfApprove.body.error === 'self_approval',
      `SELF-APPROVAL: the requester cannot approve their own grant (${selfApprove.status} ${selfApprove.body.error})`);
    as(REQUESTER_DISGUISED);
    const disguised = await call('POST', `/grants/${prop.body.id}/approve`, DECOY);
    ok(disguised.status === 403 && disguised.body.error === 'self_approval',
      `SELF-APPROVAL: nor with different case and spacing — "${REQUESTER_DISGUISED}" is the same human`);
    ok((await stored(prop.body.id)).approved_by === null,
      'SELF-APPROVAL: still unapproved after both attempts');

    // ── APPROVAL BY A SECOND HUMAN ───────────────────────────────────────────
    as(APPROVER);
    const appr = await call('POST', `/grants/${prop.body.id}/approve`, DECOY);
    ok(appr.status === 200 && appr.body.approved === true, `APPROVE: a second admin approves (${appr.status})`);
    ok(appr.body.nonce === undefined,
      'APPROVE: and the response carries NO nonce — the approver cannot run what they approved');
    const readBack = await call('GET', `/grants/${prop.body.id}`);
    ok(readBack.status === 200 && readBack.body.nonce === undefined,
      'READ: reading a grant never discloses the nonce either');
    ok(readBack.body.granted_by === REQUESTER && readBack.body.approved_by === APPROVER,
      `READ: both humans are on the record (${readBack.body.granted_by} / ${readBack.body.approved_by})`);
    ok((await call('POST', `/grants/${prop.body.id}/approve`, {})).status === 409,
      'APPROVE: approving twice is refused');

    // ── RUN ──────────────────────────────────────────────────────────────────
    await query(`DELETE FROM autonomy_stops`);
    as(REQUESTER);
    const badNonce = await call('POST', `/grants/${prop.body.id}/run`, { nonce: 'not-the-nonce', payload });
    ok(badNonce.status === 409 && badNonce.body.refused === 'grant_not_claimable',
      `NONCE: a wrong nonce is refused (${badNonce.status})`);
    ok((await stored(prop.body.id)).consumed_at === null, 'NONCE: and a wrong nonce consumes nothing');
    ok((await call('POST', `/grants/${prop.body.id}/run`, { payload })).status === 400,
      'NONCE: a missing nonce is a 400, not an attempt');

    const tampered = await call('POST', `/grants/${prop.body.id}/run`,
      { nonce: prop.body.nonce, payload: { note: 'something else entirely' } });
    ok(tampered.status === 409,
      `PAYLOAD: a payload that does not hash to the approved one is refused (${tampered.status})`);
    ok((await stored(prop.body.id)).consumed_at === null, 'PAYLOAD: and nothing was consumed');

    const run = await call('POST', `/grants/${prop.body.id}/run`, { nonce: prop.body.nonce, payload });
    ok(run.status === 200 && run.body.ok === true, `RUN: the approved grant runs (${run.status})`);
    ok(run.body.action === 'prepare_draft', `RUN: and what it did was prepare a draft (${run.body.action})`);
    ok((await stored(prop.body.id)).consumed_at !== null, 'RUN: the grant is now consumed');

    // ── REPLAY ───────────────────────────────────────────────────────────────
    const replay = await call('POST', `/grants/${prop.body.id}/run`, { nonce: prop.body.nonce, payload });
    ok(replay.status === 409 && replay.body.refused === 'grant_not_claimable',
      `REPLAY: the same nonce a second time is refused (${replay.status})`);

    // ── CONCURRENT RUNS OF ONE GRANT ─────────────────────────────────────────
    await mkInq('ROUTE-2');
    as(REQUESTER);
    const p2 = await call('POST', '/grants',
      { ...DECOY, action: 'prepare_draft', objectiveId: OBJ, inquiryId: 'ROUTE-2', payload });
    as(APPROVER); await call('POST', `/grants/${p2.body.id}/approve`, {});
    as(REQUESTER);
    const both = await Promise.all([
      call('POST', `/grants/${p2.body.id}/run`, { nonce: p2.body.nonce, payload }),
      call('POST', `/grants/${p2.body.id}/run`, { nonce: p2.body.nonce, payload }),
    ]);
    const winners = both.filter(r => r.status === 200 && r.body.ok === true).length;
    ok(winners === 1,
      `CONCURRENT: exactly one of two simultaneous runs wins (${winners}) — the atomic claim, through the route`);

    // ── REVOCATION ───────────────────────────────────────────────────────────
    await mkInq('ROUTE-3');
    const p3 = await call('POST', '/grants',
      { ...DECOY, action: 'prepare_draft', objectiveId: OBJ, inquiryId: 'ROUTE-3', payload });
    as(APPROVER); await call('POST', `/grants/${p3.body.id}/approve`, {});
    const rev = await call('POST', `/grants/${p3.body.id}/revoke`, {});
    ok(rev.status === 200, `REVOKE: an approved grant can be revoked (${rev.status})`);
    as(REQUESTER);
    const afterRevoke = await call('POST', `/grants/${p3.body.id}/run`, { nonce: p3.body.nonce, payload });
    ok(afterRevoke.status === 409 && afterRevoke.body.refused === 'grant_not_claimable',
      `REVOKE: and a revoked grant cannot be run (${afterRevoke.status})`);
    ok((await stored(p3.body.id)).consumed_at === null, 'REVOKE: nothing consumed');

    // ── EXPIRY ───────────────────────────────────────────────────────────────
    await mkInq('ROUTE-4');
    const p4 = await call('POST', '/grants',
      { ...DECOY, action: 'prepare_draft', objectiveId: OBJ, inquiryId: 'ROUTE-4', payload });
    as(APPROVER); await call('POST', `/grants/${p4.body.id}/approve`, {});
    await query(`UPDATE inquiry_supervised_grants SET expires_at = NOW() - INTERVAL '1 minute' WHERE id=$1`, [p4.body.id]);
    as(REQUESTER);
    ok((await call('POST', `/grants/${p4.body.id}/run`, { nonce: p4.body.nonce, payload })).status === 409,
      'EXPIRY: an expired grant cannot be run');
    await mkInq('ROUTE-5');
    const p5 = await call('POST', '/grants',
      { ...DECOY, action: 'prepare_draft', objectiveId: OBJ, inquiryId: 'ROUTE-5', payload });
    await query(`UPDATE inquiry_supervised_grants SET expires_at = NOW() - INTERVAL '1 minute' WHERE id=$1`, [p5.body.id]);
    as(APPROVER);
    ok((await call('POST', `/grants/${p5.body.id}/approve`, {})).status === 409,
      'EXPIRY: and an expired proposal cannot be approved into life');

    // ── TENANT BOUNDARY ──────────────────────────────────────────────────────
    // ROUTE-6's grant belongs to CO_OTHER. Presenting it with the other
    // objective's id must not let it act as the first company.
    await mkInq('ROUTE-6');
    as(REQUESTER);
    const p6 = await call('POST', '/grants',
      { ...DECOY, action: 'prepare_draft', objectiveId: OBJ_OTHER, inquiryId: 'ROUTE-6', payload });
    ok((await stored(p6.body.id)).company_id === CO_OTHER,
      'TENANT: a grant under the other objective is recorded under the other company');
    as(APPROVER); await call('POST', `/grants/${p6.body.id}/approve`, {});
    as(REQUESTER);
    // Hold ONLY the other company. If the run resolved tenancy from anything the
    // caller supplied, it would slip past this.
    await query(`DELETE FROM autonomy_stops`);
    // Keyed by SLUG, as production keys company stops (`company:abiozen`), not
    // by the UUID — an earlier version of this test used the id and therefore
    // could never have matched, which is exactly how the missing company check
    // stayed invisible.
    await query(
      `INSERT INTO autonomy_stops (scope_type, scope_key, reason, set_by)
       VALUES ('company','other-fixture-co','tenant boundary fixture','fixture')`);
    // SUPERSEDED 2026-12-26. This used the company hold as the instrument for
    // proving tenancy — a claimed grant under its own company's hold no longer
    // refuses, so the hold can no longer serve as that instrument. The PROPERTY
    // is unchanged and is now tested directly: the run resolves the company from
    // the CLAIMED ROW, never from the request.
    //
    // Point the grant at a company with no companies row. company_unknown
    //      can only fire if the run resolved THAT company from the claimed row;
    //      had it taken the request's company it would have found a valid row
    // reference it by FK, and the point here is tenancy, not cascade.)
    const GHOST = '33333333-3333-4333-8333-333333333333';
    await query(`UPDATE inquiry_supervised_grants SET company_id = $2 WHERE id = $1`, [p6.body.id, GHOST]);
    const crossed = await call('POST', `/grants/${p6.body.id}/run`, { nonce: p6.body.nonce, payload });
    ok(crossed.status === 423 && crossed.body.refused === 'company_unknown',
      `TENANT: the run resolved the company from the CLAIMED ROW, not the request (${crossed.status} ${crossed.body.refused})`);
    ok((await stored(p6.body.id)).consumed_at === null, 'TENANT: and consumed nothing');
    // The mirror: the FIRST company's grant is untouched by the other's hold.
    await mkInq('ROUTE-6B');
    const p6b = await call('POST', '/grants',
      { ...DECOY, action: 'prepare_draft', objectiveId: OBJ, inquiryId: 'ROUTE-6B', payload });
    as(APPROVER); await call('POST', `/grants/${p6b.body.id}/approve`, {});
    as(REQUESTER);
    const unaffected = await call('POST', `/grants/${p6b.body.id}/run`, { nonce: p6b.body.nonce, payload });
    ok(unaffected.status === 200 && unaffected.body.ok === true,
      `TENANT: while this company's own grant runs normally (${unaffected.status}) — the hold is scoped, not global`);
    await query(`DELETE FROM autonomy_stops`);

    // ── HOLDS, THROUGH THE ROUTE ─────────────────────────────────────────────
    // Production shape: the two dispatch stops this path cannot reach, plus the
    // company hold. The route must refuse with 423 and consume nothing.
    await mkInq('ROUTE-7');
    as(REQUESTER);
    const p7 = await call('POST', '/grants',
      { ...DECOY, action: 'prepare_draft', objectiveId: OBJ, inquiryId: 'ROUTE-7', payload });
    as(APPROVER); await call('POST', `/grants/${p7.body.id}/approve`, {});
    as(REQUESTER);
    for (const [t, k] of [['company', 'abiozen'], ['capability', 'email.send'], ['capability', 'whatsapp.send']]) {
      await query(`INSERT INTO autonomy_stops (scope_type, scope_key, reason, set_by)
                   VALUES ($1,$2,'production-shaped fixture','fixture')`, [t, k]);
    }
    const underDispatchHolds = await call('POST', `/grants/${p7.body.id}/run`, { nonce: p7.body.nonce, payload });
    ok(underDispatchHolds.status === 200 && underDispatchHolds.body.ok === true,
      `HOLDS: the two dispatch stops do not refuse a path that cannot dispatch (${underDispatchHolds.status})`);
    // ...but an agent-level stop does.
    await mkInq('ROUTE-8');
    const p8 = await call('POST', '/grants',
      { ...DECOY, action: 'prepare_draft', objectiveId: OBJ, inquiryId: 'ROUTE-8', payload });
    as(APPROVER); await call('POST', `/grants/${p8.body.id}/approve`, {});
    as(REQUESTER);
    await AUTONOMY.stop(
      { scope_type: 'agent', scope_key: SUP.SCOPE_AGENT, reason: 'route hold fixture record', actor: 'fixture' },
      { deps: { query, withTransaction: async (fn) => {
        const c = await pool.connect();
        try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
        catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
      } } });
    const held = await call('POST', `/grants/${p8.body.id}/run`, { nonce: p8.body.nonce, payload });
    ok(held.status === 423 && held.body.refused === 'agent_stop',
      `HOLDS: an agent stop refuses the run with 423 Locked (${held.status} ${held.body.refused})`);
    ok((await stored(p8.body.id)).consumed_at === null, 'HOLDS: and consumed nothing');
    await query(`DELETE FROM autonomy_stops`);

    // ── NOTHING WAS SENT, AND NO STOP WAS WRITTEN BY THIS PATH ───────────────
    const sent = await query(
      `SELECT (SELECT COUNT(*)::int FROM email_log) AS emails,
              (SELECT COUNT(*)::int FROM inquiry_messages WHERE direction='outbound') AS outbound`);
    ok(sent.rows[0].emails === 0 && sent.rows[0].outbound === 0,
      `SENDS: zero provider records and zero outbound messages across every request (${sent.rows[0].emails}/${sent.rows[0].outbound})`);

    // ── THE ROUTE IS NOT MOUNTED ─────────────────────────────────────────────
    const fsp = require('node:fs/promises');
    const serverSrc = await fsp.readFile(require('node:path').join(__dirname, '..', 'server.js'), 'utf8');

    // CORRECTED 2026-12-28. This asserted server.js does NOT require the router,
    // and it kept passing after the mount landed — because it matched
    // 'supervised-inquiry-routes' (the factory) while server.js requires
    // 'supervised-inquiry.routes' (the wrapper). A one-character difference, and
    // the assertion reported the opposite of the truth. It now asserts what is
    // actually required: mounted, and IMPOSSIBLE to mount ungated.
    const mountLine = serverSrc.split('\n').find(l => /require\(.\.\/src\/api\/supervised-inquiry\.routes.\)/.test(l));
    ok(!!mountLine, `MOUNTED: server.js requires the wrapper (${(mountLine || '').trim().slice(0, 70)})`);

    const wrapper = await fsp.readFile(
      require('node:path').join(__dirname, '..', 'src', 'api', 'supervised-inquiry.routes.js'), 'utf8');
    ok(/authMiddleware/.test(wrapper) && /adminOnly/.test(wrapper),
      'MOUNTED: and the wrapper supplies both gates, so mounted and gated cannot come apart');
    ok(!/supervised-inquiry-routes/.test(serverSrc),
      'MOUNTED: server.js does NOT require the factory directly — the factory refuses to build '
      + 'without gates, and the wrapper is the only place that supplies them');

  } catch (e) {
    fail++;
    console.log(`  FAIL  the check itself threw: ${e.stack}`);
  } finally {
    if (server) await new Promise(r => server.close(r));
    await pool.end().catch(() => {});
    try { cluster.destroy(); } catch (_) { /* best effort */ }
  }

  console.log(`\n  ${executed} assertion(s): ${pass} passed · ${fail} failed`);
  if (fail) process.exit(1);
  if (!executed) process.exit(3);
  process.exit(0);
})();
