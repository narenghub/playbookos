#!/usr/bin/env node
/*
 * check-supervised-inquiry-db.js — the supervised single-inquiry path, against
 * a real database, with every refusal exercised.
 *
 * Real Postgres, real stop rows, real concurrent calls. No provider: the stop
 * checks and the path itself are the subject, and nothing here can send.
 *
 * Exit: 0 all passed · 1 a failure · 3 nothing executed.
 */
'use strict';

const DISPOSABLE = require('./lib/pg-disposable');

let pass = 0, fail = 0, executed = 0;
const ok = (c, m) => { executed++; if (c) { pass++; console.log(`  ok    ${m}`); } else { fail++; console.log(`  FAIL  ${m}`); } };

const CO = '11111111-1111-4111-8111-111111111111';
const CO_OTHER = '22222222-2222-4222-8222-222222222222';
const OBJ = 'obj-supervised';
const OBJ_OTHER = 'obj-supervised-other';

(async () => {
  let cluster;
  try { cluster = await DISPOSABLE.create({ label: 'supervised-inquiry' }); }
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

  try {
    const { runAll } = require('../src/lib/migrate-all');
    const mig = await runAll(query, { seeds: false, log: () => {} });
    ok(mig && mig.ok, `the full migration chain applies (${(mig && mig.steps || []).length} steps)`);

    const SUP = require('../src/lib/office/supervised-inquiry');
    const AUTONOMY = require('../src/lib/autonomy');
    // NOT migrated by hand: the chain above creates this table now, which is the
    // point of wiring it in. Calling migrateSupervisedGrants() here would make
    // these checks pass on a database a deploy would never produce.
    const tbl = await query(
      `SELECT COUNT(*)::int n FROM information_schema.tables
        WHERE table_name = 'inquiry_supervised_grants'`);
    ok(tbl.rows[0].n === 1, 'the grant table was created BY THE MIGRATION CHAIN, not by this check');

    // Real companies rows. Without them a grant's company_id resolves to no
    // slug, and the path now refuses as company_unknown — a grant whose
    // tenancy cannot be established is not a grant.
    for (const [id, slug, name] of [[CO, 'fixture-co', 'Fixture Co'], [CO_OTHER, 'other-fixture-co', 'Other Fixture Co']]) {
      await query(`INSERT INTO companies (id, slug, display_name) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [id, slug, name]);
    }

    const mkInq = async (id, status, kyb) => query(
      `INSERT INTO inquiries (id, molecule_name, buyer_name, buyer_email, status, kyb_status)
       VALUES ($1,'FIXTURE-ONLY Compound','Synthetic Buyer','buyer@fixture.invalid',$2,$3)`, [id, status, kyb]);

    // Stop rows: the company hold and both capability stops, as production has.
    const setStops = async rows => {
      await query(`DELETE FROM autonomy_stops`);
      for (const r of rows) {
        await query(
          `INSERT INTO autonomy_stops (scope_type, scope_key, reason, set_by) VALUES ($1,$2,$3,'fixture')`,
          [r[0], r[1], r[2]]);
      }
    };
    const HOLDS = [
      ['company', 'abiozen', 'hold'],
      ['capability', 'email.send', 'no mail'],
      ['capability', 'whatsapp.send', 'no whatsapp'],
    ];
    await setStops(HOLDS);
    const stopCount = (await query(`SELECT COUNT(*)::int n FROM autonomy_stops`)).rows[0].n;
    ok(stopCount === 3, `the production-shaped holds are in place (${stopCount} stop rows)`);

    // the real stop() writer needs a transaction helper bound to this pool
    const DBW = async (fn) => {
      const c = await pool.connect();
      try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
      catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
      finally { c.release(); }
    };
    // FIXTURES ARE kyb_pending, not 'passed'. These cases exercise holds, locks
    // and claims; after the stage/KYB fence a 'passed' record is correctly
    // refused as kyb_already_collected, which is asserted deliberately in its
    // own block (SUP-KYBDONE) rather than incidentally everywhere.
    //
    // A generator, because prepare_draft now REFUSES without one.
    //
    // ⚠️ This file ran for days with no generator at all. The branch was guarded
    // `&& deps.generateDraft`, so it was SILENTLY SKIPPED: twelve assertions
    // passed — including one reading "and what it produced is a draft" — against
    // a path that produced no draft and persisted nothing. Supplying a generator
    // is what made those assertions mean what they say.
    //
    // The body is a fixture, not a model: this file tests hold, lock and claim
    // semantics. The REAL agent in dryRun is exercised by
    // scripts/acceptance-supervised-pilot.js over HTTP, and the wiring of the
    // mounted wrapper by src/api/supervised-inquiry-wiring.test.js.
    const DRAFT_BODY = 'Fixture draft body for the supervised path.';
    const generateDraft = async () => ({ reply_body: DRAFT_BODY });
    const deps = { query, checkStopped: AUTONOMY.checkStopped, pool, generateDraft };
    // The database's own name, for the ALTER DATABASE probe below. Read, not
    // guessed from the connection string.
    const dbName = (await query(`SELECT current_database() AS d`)).rows[0].d;
    const payload = { molecule: 'FIXTURE-ONLY Compound', quantity_kg: 5, note: 'approved for draft only' };

    // ── CAPABILITY STOPS REFUSE, GRANT OR NO GRANT ─────────────────────────
    await mkInq('SUP-1', 'in_conversation', 'kyb_pending');
    const g1 = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-1', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);
    // ── OPTION B: THE PATH IS INCAPABLE OF DISPATCH, PROVED FROM SOURCE ─────
    const srcPath = require.resolve('../src/lib/office/supervised-inquiry');
    const src = require('node:fs').readFileSync(srcPath, 'utf8');
    for (const forbidden of ["require('../mailer')", "require('../whatsapp')", 'sendEmail', 'sendWhatsApp', 'sendEmailDetailed']) {
      ok(!src.includes(forbidden),
        `INCAPABLE OF DISPATCH: the module contains no ${forbidden} — it cannot send, which is why it need not check sending`);
    }
    ok(!SUP.GUARDED_CAPABILITIES.includes('email.send') && !SUP.GUARDED_CAPABILITIES.includes('whatsapp.send'),
      'OPTION B: the dispatch capabilities are not in this path\'s checked set');
    ok(SUP.UNREACHABLE_CAPABILITIES.includes('email.send') && SUP.UNREACHABLE_CAPABILITIES.includes('whatsapp.send'),
      'OPTION B: and they are named as unreachable, so the omission is deliberate and testable');
    ok(SUP.GUARDED_CAPABILITIES.includes('llm.call') && SUP.GUARDED_CAPABILITIES.includes('worker.execute'),
      'OPTION B: llm.call and worker.execute are STILL checked');

    // Under the holds production actually has, the draft path now WORKS.
    const underProd = await SUP.runSupervised(
      { ...g1, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-1', action: 'prepare_draft', payload }, deps);
    ok(underProd.ok === true,
      `PRODUCTION HOLDS + OPTION B: draft-only RUNS under company:abiozen + email.send + whatsapp.send (${underProd.action})`);
    ok(underProd.sent === false && underProd.draft.released === false,
      'PRODUCTION HOLDS + OPTION B: and what it produced is a draft — not sent, not released');

    // ── A SEND STILL FAILS AT THE PROVIDER BOUNDARY, STOPS UNCHANGED ────────
    // The same stop rows, asked the way the mailer asks. This is the guarantee
    // Option B relies on, so it is asserted rather than assumed.
    const mailGate = await AUTONOMY.checkStopped({ capability: 'email.send' }, { consequential: true, deps: { query } });
    ok(!!mailGate && mailGate.scope_type === 'capability',
      `TRANSPORT: email.send is STILL stopped at the dispatch boundary (${mailGate && mailGate.scope_key})`);
    const waGate = await AUTONOMY.checkStopped({ capability: 'whatsapp.send' }, { consequential: true, deps: { query } });
    ok(!!waGate && waGate.scope_type === 'capability',
      `TRANSPORT: whatsapp.send is STILL stopped at the dispatch boundary (${waGate && waGate.scope_key})`);

    // ── AN UNRELATED JOB STILL CANNOT RUN ───────────────────────────────────
    const unrelated = await AUTONOMY.checkStopped(
      AUTONOMY.scopesForCron('hourly-45-inquiry-poll'), { consequential: true, deps: { query } });
    ok(!!unrelated,
      `UNRELATED JOB: hourly-45-inquiry-poll is still stopped (${unrelated && unrelated.scope_type}:${unrelated && unrelated.scope_key}) — Option B freed ONE path, not the office`);

    const unconsumed = (await query(`SELECT consumed_at FROM inquiry_supervised_grants WHERE id=$1`, [g1.id])).rows[0];
    ok(unconsumed.consumed_at !== null, 'the grant WAS consumed by the successful run — only success spends it');

    // From here the capability stops are lifted IN THE FIXTURE ONLY, so the
    // grant mechanics themselves can be exercised. Production keeps them.
    await setStops([['company', 'abiozen', 'hold']]);

    // ── GLOBAL STOP: NEVER OVERRIDDEN ──────────────────────────────────────
    await setStops([['global', '*', 'everything stops'], ['company', 'abiozen', 'hold']]);
    const globalRefused = await SUP.runSupervised(
      { ...g1, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-1', action: 'prepare_draft', payload }, deps);
    ok(globalRefused.refused === 'global_stop',
      `GLOBAL: a global stop refuses the path (${globalRefused.refused}) — note matchStop ALLOWS read-only past global, so this path refuses it itself`);
    await setStops([['company', 'abiozen', 'hold']]);

    // ── THE COMPANY EXCEPTION IS EARNED BY A CLAIM, NOT GRANTED BY A PATH ──
    //
    // The whole correction in one block. A held company must still refuse every
    // other way of reaching this code; ONLY a run that atomically claimed a
    // two-party grant may prepare.
    await setStops([['company', 'fixture-co', 'this company is on hold']]);
    await mkInq('SUP-EXC', 'in_conversation', 'kyb_pending');

    // (1) A claimed two-party grant PREPARES under the hold.
    const gExc = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-EXC', action: 'prepare_draft', payload,
        grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);
    const allowed = await SUP.runSupervised(
      { ...gExc, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-EXC', action: 'prepare_draft', payload }, deps);
    ok(allowed.ok === true,
      `EXCEPTION: a claimed two-party grant prepares under a company hold (${allowed.action || allowed.refused})`);

    // (2) THE TEST THAT MATTERS. holdsRefusing called WITHOUT a claim must still
    // refuse on company. Without this the correction is a hole, not an exception.
    const noClaim = await SUP.holdsRefusing(query, AUTONOMY.checkStopped, CO);
    ok(noClaim && noClaim.refused === 'company_stop',
      `EXCEPTION — THE GATE: with NO claim, the company hold still refuses (${noClaim && noClaim.refused}). `
      + 'If this passes the exception is unconditional and the hold means nothing here.');

    // (3) An UNAPPROVED proposal cannot claim, so it cannot reach the exception.
    await mkInq('SUP-EXC2', 'in_conversation', 'kyb_pending');
    const gUnappr = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-EXC2', action: 'prepare_draft', payload,
        grantedBy: 'naren@fixture.invalid' }, deps);                      // one human
    const unapprovedUnderHold = await SUP.runSupervised(
      { ...gUnappr, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-EXC2', action: 'prepare_draft', payload }, deps);
    ok(unapprovedUnderHold.refused === 'grant_not_claimable',
      `EXCEPTION: a one-human proposal cannot claim, so it never reaches the exception (${unapprovedUnderHold.refused})`);

    // (4) NO SCHEDULER ESCAPE. The same company, asked for as a scheduled job
    // would ask, still refuses — matchStop is untouched and this proves it.
    const sched = await AUTONOMY.checkStopped({ company: 'fixture-co' },
      { consequential: true, deps: { query } });
    ok(!!sched && sched.scope_type === 'company',
      `EXCEPTION: a scheduled-job-shaped check on the same company still refuses (${sched && sched.scope_type})`);
    const schedRead = await AUTONOMY.checkStopped({ company: 'fixture-co', workflow: 'demand-pipeline' },
      { consequential: true, deps: { query } });
    ok(!!schedRead, 'EXCEPTION: and so does a workflow-scoped job under that company');

    // (5) The narrower stops are NOT exempted by a claim. A claimed grant plus an
    // agent stop must still refuse — the exception is company-only.
    await mkInq('SUP-EXC3', 'in_conversation', 'kyb_pending');
    const gAgent = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-EXC3', action: 'prepare_draft', payload,
        grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);
    await setStops([['company', 'fixture-co', 'held'], ['agent', SUP.SCOPE_AGENT, 'agent also held']]);
    const agentStill = await SUP.runSupervised(
      { ...gAgent, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-EXC3', action: 'prepare_draft', payload }, deps);
    ok(agentStill.refused === 'agent_stop',
      `EXCEPTION: a claim does NOT exempt the agent stop (${agentStill.refused}) — the exception is company-only`);
    ok((await query(`SELECT consumed_at FROM inquiry_supervised_grants WHERE id=$1`, [gAgent.id])).rows[0].consumed_at === null,
      'EXCEPTION: and that refusal consumed nothing');
    await setStops(HOLDS);

    // ── TWO HUMANS, NOT ONE ────────────────────────────────────────────────
    await setStops([]);
    await mkInq('SUP-1P', 'in_conversation', 'kyb_pending');
    const proposal = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-1P', action: 'prepare_draft', payload,
        grantedBy: 'naren@fixture.invalid' }, deps);          // no approver
    ok(proposal.approved === false, 'TWO-PARTY: a grant with one human is a proposal, not a grant');
    const unapproved = await SUP.runSupervised(
      { ...proposal, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-1P', action: 'prepare_draft', payload }, deps);
    ok(unapproved.refused === 'grant_not_claimable',
      `TWO-PARTY: and an unapproved proposal cannot be claimed (${unapproved.refused})`);
    let selfThrew = null;
    try {
      await SUP.grantSupervisedAccess(
        { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-1P', action: 'prepare_draft', payload,
          grantedBy: 'naren@fixture.invalid', approvedBy: ' Naren@Fixture.Invalid ' }, deps);
    } catch (e) { selfThrew = e.message; }
    ok(/different human/.test(selfThrew || ''),
      `TWO-PARTY: one human cannot be both parties, whatever the case and spacing (${selfThrew})`);
    const appr = await SUP.approveSupervisedAccess({ id: proposal.id, approvedBy: 'second@fixture.invalid' }, deps);
    ok(appr.ok === true, 'TWO-PARTY: a second human approves it');
    const nowRuns = await SUP.runSupervised(
      { ...proposal, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-1P', action: 'prepare_draft', payload }, deps);
    ok(nowRuns.ok === true, `TWO-PARTY: and then it runs (${nowRuns.action})`);
    await setStops([['company', 'abiozen', 'hold']]);

    // ── THE COMPANY HOLD ───────────────────────────────────────────────────
    //
    // CORRECTED 2026-12-25. This block used to be headed "THE COMPANY HOLD DOES
    // NOT BLOCK READ/PREPARE, BY EXISTING DESIGN" and asserted that the path
    // proceeds. It passed for the wrong reason: the fixture holds
    // `company:abiozen` while the grant's company is a UUID whose slug is
    // `fixture-co`, so the hold could never have matched whatever the code did.
    // holdsRefusing did not check the company AT ALL.
    //
    // It now does, on the slug of the grant's OWN company, read from the
    // companies table. That is stricter than matchStop, which lets non-
    // consequential work past a company hold — deliberately, and consistently
    // with how this path already treats the global stop. The consequence is
    // stated plainly in the close notes: while company:abiozen is held, a
    // supervised draft for abiozen is REFUSED, and lifting that is Naren's
    // decision, not something to engineer around.
    //
    // Two assertions, because one alone proves nothing: another company's hold
    // must not refuse, and this company's hold must.
    await mkInq('SUP-1B', 'in_conversation', 'kyb_pending');
    const g1b = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-1B', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);
    const under = await SUP.runSupervised(
      { ...g1b, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-1B', action: 'prepare_draft', payload }, deps);
    ok(under.ok === true,
      `COMPANY HOLD: a hold on ANOTHER company (abiozen) does not refuse this one's grant (${under.action})`);
    // Was `under.draft.state === 'draft'`, a field the two-phase shape does not
    // have — so it read as a strong claim and was checking an undefined against
    // a string. Assert the ROW instead, which is the thing that matters.
    ok(under.draft && under.draft.persisted === true
        && under.draft.direction === 'outbound_pending'
        && under.draft.released === false && under.sent === false,
      `the result is a DRAFT, not released, not sent (${JSON.stringify(under.draft).slice(0, 120)})`);
    {
      const m = (await query(
        `SELECT direction, body_text, sender_email FROM inquiry_messages
          WHERE inquiry_id = $1 AND direction = 'outbound_pending'`, ['SUP-1B'])).rows;
      ok(m.length === 1 && m[0].body_text === DRAFT_BODY,
        `the draft is actually IN inquiry_messages as outbound_pending (rows=${m.length})`);
      ok(m.length === 1 && m[0].sender_email === null,
        'the persisted draft carries no sender address — it is not addressed to send');
    }
    // ── STAGE + KYB ELIGIBILITY (added after the owner's selection query found
    // the only KYB-passed record was in_production, and nothing refused it) ────
    for (const st of ['in_production', 'shipped', 'closed', 'quote_sent', 'negotiating', 'order_placed']) {
      const iid = 'SUP-ST-' + st;
      await mkInq(iid, 'in_conversation', null);
      await query(`UPDATE inquiries SET status=$2 WHERE id=$1`, [iid, st]).catch(() => {});
      const real = (await query(`SELECT status FROM inquiries WHERE id=$1`, [iid])).rows[0].status;
      if (real !== st) continue;                       // the CHECK rejected it; nothing to test
      const g = await SUP.grantSupervisedAccess(
        { companyId: CO, objectiveId: OBJ, inquiryId: iid, action: 'prepare_draft', payload,
          grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);
      const r = await SUP.runSupervised(
        { ...g, companyId: CO, objectiveId: OBJ, inquiryId: iid, action: 'prepare_draft', payload }, deps);
      ok(r.refused === 'stage_not_eligible', `STAGE: '${st}' is refused for a KYB draft (${r.refused || r.action})`);
      ok((await query(`SELECT consumed_at FROM inquiry_supervised_grants WHERE id=$1`, [g.id])).rows[0].consumed_at === null,
        `STAGE: '${st}' refusal did NOT consume the grant`);
      ok((await query(`SELECT COUNT(*)::int n FROM inquiry_messages WHERE inquiry_id=$1`, [iid])).rows[0].n === 0,
        `STAGE: '${st}' persisted no draft`);
    }
    {
      await mkInq('SUP-KYBDONE', 'in_conversation', 'passed');
      const g = await SUP.grantSupervisedAccess(
        { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-KYBDONE', action: 'prepare_draft', payload,
          grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);
      const r = await SUP.runSupervised(
        { ...g, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-KYBDONE', action: 'prepare_draft', payload }, deps);
      ok(r.refused === 'kyb_already_collected', `KYB: an inquiry with KYB on file is refused (${r.refused || r.action})`);
      ok((await query(`SELECT consumed_at FROM inquiry_supervised_grants WHERE id=$1`, [g.id])).rows[0].consumed_at === null,
        'KYB: that refusal did NOT consume the grant');
    }
    {
      await mkInq('SUP-ELIG', 'in_conversation', null);
      const g = await SUP.grantSupervisedAccess(
        { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-ELIG', action: 'prepare_draft', payload,
          grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);
      const r = await SUP.runSupervised(
        { ...g, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-ELIG', action: 'prepare_draft', payload }, deps);
      ok(r.ok === true, `ELIGIBLE: in_conversation + kyb NULL still runs (${r.refused || r.action})`);
    }

    ok((await query(`SELECT COUNT(*)::int n FROM inquiry_quotes WHERE inquiry_id=$1`, ['SUP-1B'])).rows[0].n === 0,
      'no quote row was created — preparing is not quoting');
    ok((await query(`SELECT status FROM inquiries WHERE id=$1`, ['SUP-1B'])).rows[0].status === 'in_conversation',
      'the inquiry status was not advanced');

    // ...and this company's own hold DOES refuse. The gap that was recorded as
    // a design until today.
    await mkInq('SUP-1C', 'in_conversation', 'kyb_pending');
    const g1c = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-1C', action: 'prepare_draft', payload,
        grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);
    await setStops([['company', 'fixture-co', 'this company is on hold']]);
    const ownHold = await SUP.runSupervised(
      { ...g1c, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-1C', action: 'prepare_draft', payload }, deps);
    // SUPERSEDED 2026-12-26, and recorded rather than deleted. This asserted that
    // a hold on the grant's own company refuses a CLAIMED grant. That was the
    // behaviour for one day. Under the owner decision of 26 Dec a claimed
    // two-party grant may prepare under a company hold — see the EXCEPTION block
    // above, which tests both halves, including that a run with NO claim is
    // still refused. The company hold remains absolute on every other path.
    ok(ownHold.ok === true,
      `COMPANY HOLD: a claimed grant now PREPARES under its own company's hold (${ownHold.action || ownHold.refused}) `
      + '— superseding the 25 Dec expectation, which refused it');
    ok((await query(`SELECT consumed_at FROM inquiry_supervised_grants WHERE id=$1`, [g1c.id])).rows[0].consumed_at !== null,
      'COMPANY HOLD: and it consumed the grant, because it ran');

    // A company_id with no companies row: tenancy cannot be established, so the
    // path refuses rather than proceeding with an unknown tenant.
    await setStops([]);
    await mkInq('SUP-1D', 'in_conversation', 'kyb_pending');
    const gGhost = await SUP.grantSupervisedAccess(
      { companyId: '99999999-9999-4999-8999-999999999999', objectiveId: OBJ, inquiryId: 'SUP-1D',
        action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);
    const ghost = await SUP.runSupervised(
      { ...gGhost, companyId: '99999999-9999-4999-8999-999999999999', objectiveId: OBJ,
        inquiryId: 'SUP-1D', action: 'prepare_draft', payload }, deps);
    ok(ghost.refused === 'company_unknown',
      `COMPANY HOLD: a grant naming a company that does not exist is refused (${ghost.refused})`);
    await setStops([['company', 'abiozen', 'hold']]);

    // ── ONE USE ────────────────────────────────────────────────────────────
    const second = await SUP.runSupervised(
      { ...g1b, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-1B', action: 'prepare_draft', payload }, deps);
    ok(second.refused === 'grant_not_claimable', 'ONE-USE: the same grant cannot be used twice');

    // ── CONCURRENCY: TWO CALLERS, ONE GRANT ────────────────────────────────
    await mkInq('SUP-RACE', 'in_conversation', 'kyb_pending');
    const gRace = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-RACE', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);
    const both = await Promise.all([0, 1].map(() => SUP.runSupervised(
      { ...gRace, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-RACE', action: 'prepare_draft', payload }, deps)));
    const winners = both.filter(r => r.ok).length;
    ok(winners === 1, `CONCURRENCY: exactly ONE of two simultaneous callers won (${winners}) — the claim is atomic at the database`);
    ok(both.filter(r => r.refused === 'grant_not_claimable').length === 1, 'CONCURRENCY: the loser was refused, not silently served');

    // ── WRONG EVERYTHING ───────────────────────────────────────────────────
    await mkInq('SUP-2', 'in_conversation', 'kyb_pending');
    const g2 = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-2', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);

    ok((await SUP.runSupervised({ ...g2, companyId: CO_OTHER, objectiveId: OBJ, inquiryId: 'SUP-2', action: 'prepare_draft', payload }, deps)).refused === 'grant_not_claimable',
      'CROSS-TENANT: another company cannot claim this grant');
    ok((await SUP.runSupervised({ ...g2, companyId: CO, objectiveId: OBJ_OTHER, inquiryId: 'SUP-2', action: 'prepare_draft', payload }, deps)).refused === 'grant_not_claimable',
      'OBJECTIVE: a different objective cannot claim it');
    ok((await SUP.runSupervised({ ...g2, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-1', action: 'prepare_draft', payload }, deps)).refused === 'grant_not_claimable',
      'CROSS-INQUIRY: a grant for one inquiry does not release another');
    ok((await SUP.runSupervised({ ...g2, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-2', action: 'read_inquiry', payload }, deps)).refused === 'grant_not_claimable',
      'ACTION: a prepare grant cannot be claimed as a read, and neither can send');
    ok((await SUP.runSupervised({ ...g2, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-2', action: 'prepare_draft', payload: { ...payload, quantity_kg: 500 } }, deps)).refused === 'grant_not_claimable',
      'PAYLOAD: an altered payload no longer matches the approved hash');
    ok((await SUP.runSupervised({ ...g2, nonce: 'wrong-nonce', companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-2', action: 'prepare_draft', payload }, deps)).refused === 'grant_not_claimable',
      'NONCE: holding the grant id without the nonce is not enough');
    ok((await query(`SELECT consumed_at FROM inquiry_supervised_grants WHERE id=$1`, [g2.id])).rows[0].consumed_at === null,
      'none of those refusals consumed the grant');

    // ── NO SUCH ACTION ─────────────────────────────────────────────────────
    let badAction = false;
    try { await SUP.grantSupervisedAccess({ companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-2', action: 'send_quote', payload, grantedBy: 'x' }, deps); }
    catch { badAction = true; }
    ok(badAction, 'a grant for send_quote cannot even be created — this path prepares, it does not send');

    // ── REVOKED ────────────────────────────────────────────────────────────
    await mkInq('SUP-3', 'in_conversation', 'kyb_pending');
    const g3 = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-3', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);
    ok(await SUP.revokeSupervisedAccess({ id: g3.id, revokedBy: 'naren@fixture.invalid' }, deps) === true, 'a grant can be revoked');
    ok((await SUP.runSupervised({ ...g3, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-3', action: 'prepare_draft', payload }, deps)).refused === 'grant_not_claimable',
      'REVOKED: a revoked grant cannot be claimed');

    // ── EXPIRED ────────────────────────────────────────────────────────────
    await mkInq('SUP-4', 'in_conversation', 'kyb_pending');
    const g4 = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-4', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid', ttlMinutes: 30 }, deps);
    await query(`UPDATE inquiry_supervised_grants SET expires_at = NOW() - interval '1 minute' WHERE id=$1`, [g4.id]);
    ok((await SUP.runSupervised({ ...g4, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-4', action: 'prepare_draft', payload }, deps)).refused === 'grant_not_claimable',
      'EXPIRED: an expired grant cannot be claimed');

    // ── HUMAN OWNERSHIP STILL WINS ─────────────────────────────────────────
    await mkInq('SUP-5', 'human_requested', 'kyb_pending');
    const g5 = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-5', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);
    const owned = await SUP.runSupervised({ ...g5, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-5', action: 'prepare_draft', payload }, deps);
    ok(owned.refused === 'human_owned', 'OWNERSHIP: a claimed thread refuses even with a valid grant');

    // ── KYB UNRESOLVED: PREPARES, BUT SAYS SO ──────────────────────────────
    await mkInq('SUP-6', 'in_conversation', null);
    const g6 = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-6', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);
    const kyb = await SUP.runSupervised({ ...g6, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-6', action: 'prepare_draft', payload }, deps);
    ok(kyb.ok === true && kyb.draft.kyb_settled === false, 'KYB: a KYB-unresolved inquiry still prepares a draft');
    ok(/not releasable/i.test(kyb.draft.note), 'KYB: and the draft says it is not releasable until KYB is settled');
    ok(kyb.sent === false, 'KYB: nothing is marked sent');

    // ── MISSING INQUIRY ────────────────────────────────────────────────────
    const g7 = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-NONE', action: 'read_inquiry', payload, grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);
    ok((await SUP.runSupervised({ ...g7, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-NONE', action: 'read_inquiry', payload }, deps)).refused === 'inquiry_missing',
      'a grant for an inquiry that does not exist refuses, and says which');

    // ── EVERY HOLD KIND, INDEPENDENTLY ─────────────────────────────────────
    // Each is set ALONE, so a pass cannot be another stop's doing.
    for (const [kind, key] of [
      ['capability', 'llm.call'], ['capability', 'worker.execute'],
      ['agent', SUP.SCOPE_AGENT], ['workflow', SUP.SCOPE_WORKFLOW],
      ['global', '*'],
    ]) {
      await mkInq(`SUP-H-${key}`, 'in_conversation', 'kyb_pending');
      const gh = await SUP.grantSupervisedAccess(
        { companyId: CO, objectiveId: OBJ, inquiryId: `SUP-H-${key}`, action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);
      await setStops([[kind, key, `${kind} hold`]]);
      const r = await SUP.runSupervised({ ...gh, companyId: CO, objectiveId: OBJ, inquiryId: `SUP-H-${key}`, action: 'prepare_draft', payload }, deps);
      ok(!r.ok && /stop/.test(String(r.refused)), `HOLD ${kind}:${key} alone refuses the path (${r.refused})`);
      const c = (await query(`SELECT consumed_at FROM inquiry_supervised_grants WHERE id=$1`, [gh.id])).rows[0];
      ok(c.consumed_at === null, `HOLD ${kind}:${key} — the grant was NOT consumed by the refusal`);
    }
    await setStops([['company', 'abiozen', 'hold']]);

    // A caller cannot name its own agent/workflow: the scopes are constants.
    ok(SUP.SCOPE_AGENT === 'inquiry-agent' && SUP.SCOPE_WORKFLOW === 'supervised-inquiry-draft',
      'SCOPES: agent and workflow are module constants, not caller-supplied');

    // ── RACE: OWNERSHIP CHANGES BETWEEN VALIDATION AND THE DRAFT ───────────
    // The claim and the eligibility read are one transaction with the inquiry
    // row FOR UPDATE, so a concurrent claim either lands before (and the path
    // refuses) or waits (and the path has already decided). Either way the two
    // decisions linearize; they never interleave.
    await mkInq('SUP-RACE2', 'in_conversation', 'kyb_pending');
    const gR2 = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-RACE2', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);
    const [pathResult] = await Promise.all([
      SUP.runSupervised({ ...gR2, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-RACE2', action: 'prepare_draft', payload }, deps),
      query(`UPDATE inquiries SET status='human_requested' WHERE id=$1`, ['SUP-RACE2']),
    ]);
    const finalOwn = (await query(`SELECT status FROM inquiries WHERE id=$1`, ['SUP-RACE2'])).rows[0].status;
    const grantR2 = (await query(`SELECT consumed_at FROM inquiry_supervised_grants WHERE id=$1`, [gR2.id])).rows[0];
    ok(finalOwn === 'human_requested', 'RACE/OWNERSHIP: the colleague\'s claim stands afterwards');
    ok(pathResult.ok === true || pathResult.refused === 'human_owned',
      `RACE/OWNERSHIP: the path either prepared before the claim or refused as human_owned — never both (${pathResult.ok ? 'prepared' : pathResult.refused})`);
    ok(pathResult.ok ? grantR2.consumed_at !== null : grantR2.consumed_at === null,
      'RACE/OWNERSHIP: the grant is consumed only if the run SUCCEEDED');

    // ── RACE: REVOCATION LANDS DURING THE RUN ─────────────────────────────
    await mkInq('SUP-RACE3', 'in_conversation', 'kyb_pending');
    const gR3 = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-RACE3', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);
    const [res3] = await Promise.all([
      SUP.runSupervised({ ...gR3, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-RACE3', action: 'prepare_draft', payload }, deps),
      SUP.revokeSupervisedAccess({ id: gR3.id, revokedBy: 'naren@fixture.invalid' }, deps),
    ]);
    // THREE LEGITIMATE OUTCOMES, AND THE THIRD IS THE MECHANISM WORKING.
    // Revocation writes inquiry_supervised_grants — the SAME table the claim
    // writes — so SERIALIZABLE forms a real read-write cycle here and aborts
    // one side with 40001, surfaced as stop_changed_during_run. That is the
    // contrast with the stop-insert race above, which touches a DIFFERENT
    // table and therefore forms no cycle: serialisable closes the same-table
    // race and not the cross-table one, which is precisely why the stop race
    // stays open and needs a shared lock instead.
    ok(res3.ok === true || res3.refused === 'grant_not_claimable' || res3.refused === 'stop_changed_during_run',
      `RACE/REVOKE: completed, refused, or serialisation-aborted — never a draft against a revoked grant (${res3.ok ? 'completed' : res3.refused})`);

    // ── A FAILED PREPARATION IS NEVER A SUCCESS ───────────────────────────
    await mkInq('SUP-FAIL', 'in_conversation', 'kyb_pending');
    const gF = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-FAIL', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);
    const broken = await SUP.runSupervised(
      { ...gF, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-FAIL', action: 'prepare_draft', payload },
      { query, checkStopped: AUTONOMY.checkStopped, generateDraft, pool: { connect: async () => { throw new Error('connection refused'); } } });
    ok(!broken.ok && broken.refused === 'preparation_failed',
      `FAILURE: a broken preparation returns a refusal, not a success (${broken.refused})`);
    ok((await query(`SELECT consumed_at FROM inquiry_supervised_grants WHERE id=$1`, [gF.id])).rows[0].consumed_at === null,
      'FAILURE: and it did not consume the grant');

    // ── AN UNKNOWN ACTION NEVER REACHES THE DATABASE ──────────────────────
    const badAct = await SUP.runSupervised(
      { id: 'x', nonce: 'y', companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-FAIL', action: 'send_quote', payload }, deps);
    ok(badAct.refused === 'action_not_permitted', `ACTION: send_quote is refused at the door (${badAct.refused})`);

    // ── ⚠️ ALL CURRENT PRODUCTION HOLDS, TOGETHER ──────────────────────────
    // This is the question that decides whether the pilot is usable at all.
    // Production holds company:abiozen plus capability:email.send and
    // capability:whatsapp.send. Set all three and run the path.
    await mkInq('SUP-PROD', 'in_conversation', 'kyb_pending');
    const gProd = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-PROD', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);
    await setStops(HOLDS);
    const prodShaped = await SUP.runSupervised(
      { ...gProd, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-PROD', action: 'prepare_draft', payload }, deps);
    ok(prodShaped.ok === true,
      `PRODUCTION-SHAPED HOLDS: with Option B the draft path RUNS under all three holds (${prodShaped.action})`);
    ok(prodShaped.sent === false, 'PRODUCTION-SHAPED HOLDS: and still sends nothing');
    const stillStopped = await AUTONOMY.checkStopped({ capability: 'email.send' }, { consequential: true, deps: { query } });
    ok(!!stillStopped, 'PRODUCTION-SHAPED HOLDS: email.send remains stopped throughout — the draft ran BESIDE the stop, not instead of it');
    await setStops([['company', 'abiozen', 'hold']]);

    // ── STOP INSERTED MID-RUN, AGAINST THE REAL WRITER ─────────────────────
    //
    // Uses autonomy.stop() itself — not a hand-written INSERT — on its own
    // connection, so the protocol is tested as both halves actually ship.
    // STRICT: these fail if the lock is removed from either side.
    await setStops([['company', 'abiozen', 'hold']]);

    // ORDERING A — the stop lands and commits BEFORE the run starts.
    await mkInq('SUP-ORD-A', 'in_conversation', 'kyb_pending');
    const gA = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-ORD-A', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);
    const wrote = await AUTONOMY.stop(
      { scope_type: 'agent', scope_key: SUP.SCOPE_AGENT, reason: 'mid-run ordering A fixture', actor: 'fixture' },
      { deps: { query, withTransaction: DBW } });
    ok(wrote && wrote.ok !== false, `ORDERING A: the REAL stop() writer recorded an agent stop (${JSON.stringify(wrote).slice(0, 80)})`);
    const ordA = await SUP.runSupervised(
      { ...gA, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-ORD-A', action: 'prepare_draft', payload }, deps);
    ok(ordA.refused === 'agent_stop',
      `ORDERING A: the run SEES the committed stop and refuses (${ordA.refused})`);
    ok((await query(`SELECT consumed_at FROM inquiry_supervised_grants WHERE id=$1`, [gA.id])).rows[0].consumed_at === null,
      'ORDERING A: no draft, and the grant was not consumed');
    await query(`DELETE FROM autonomy_stops WHERE scope_type='agent'`);

    // ORDERING B — the stop is attempted WHILE the run holds the shared lock.
    // With the protocol in place stop() must BLOCK until the run commits, so
    // the run's decision was made when no such stop existed, and the stop is
    // recorded only afterwards. Both facts are asserted.
    await mkInq('SUP-ORD-B', 'in_conversation', 'kyb_pending');
    const gB = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-ORD-B', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);

    let stopFinishedAt = 0; let runFinishedAt = 0;
    const runP = (async () => {
      const r = await SUP.runSupervised(
        { ...gB, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-ORD-B', action: 'prepare_draft', payload }, deps);
      runFinishedAt = Date.now();
      return r;
    })();
    // give the run time to take the shared lock, then try to stop concurrently
    await new Promise(r => setTimeout(r, 25));
    const stopP = (async () => {
      const w = await AUTONOMY.stop(
        { scope_type: 'agent', scope_key: SUP.SCOPE_AGENT, reason: 'mid-run ordering B fixture', actor: 'fixture' },
        { deps: { query, withTransaction: DBW } });
      stopFinishedAt = Date.now();
      return w;
    })();
    const ordB = await runP;
    await stopP;

    ok(ordB.ok === true || ordB.refused === 'agent_stop',
      `ORDERING B: the run either decided before the stop or refused — never a draft against a live stop (${ordB.ok ? 'prepared' : ordB.refused})`);
    if (ordB.ok === true) {
      ok((await query(`SELECT COUNT(*)::int n FROM autonomy_stops WHERE scope_type='agent'`)).rows[0].n === 1,
        'ORDERING B: and the stop IS recorded — delayed at most, never dropped');
      // NOTE, honestly: the wall-clock ordering here does NOT prove the lock.
      // An earlier version asserted stopFinishedAt >= runFinishedAt and PASSED
      // with the lock removed — the 25ms head start alone decides it. Racing
      // cannot prove mutual exclusion; the deterministic pair below does.
    }
    await query(`DELETE FROM autonomy_stops WHERE scope_type='agent'`);

    // ── BOUNDED WAIT ───────────────────────────────────────────────────────
    // A writer holding the exclusive lock must not hang a human's draft
    // forever: lock_timeout turns it into a refusal.
    await mkInq('SUP-TMO', 'in_conversation', 'kyb_pending');
    const gT = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-TMO', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);
    const holder = await pool.connect();
    let timedOut;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock($1)', [AUTONOMY.AUTONOMY_STOP_LOCK_KEY]);
      const fast = await pool.connect();
      try {
        await fast.query('BEGIN');
        await fast.query("SET LOCAL lock_timeout = '150ms'");
        await fast.query('SELECT pg_advisory_xact_lock_shared($1)', [AUTONOMY.AUTONOMY_STOP_LOCK_KEY]);
        await fast.query('ROLLBACK'); timedOut = 'acquired';
      } catch (e) { await fast.query('ROLLBACK').catch(() => {}); timedOut = e.code; }
      finally { fast.release(); }
    } finally { await holder.query('ROLLBACK').catch(() => {}); holder.release(); }
    ok(timedOut === '55P03',
      `BOUNDED WAIT: a reader blocked by the exclusive lock times out (${timedOut}) rather than hanging`);
    const tmoRefusal = await SUP.runSupervised(
      { ...gT, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-TMO', action: 'prepare_draft', payload },
      { query, checkStopped: AUTONOMY.checkStopped, generateDraft,
        pool: { connect: async () => { throw Object.assign(new Error('lock timeout'), { code: '55P03' }); } } });
    ok(tmoRefusal.refused === 'stop_changed_during_run' && tmoRefusal.retryable === true,
      `BOUNDED WAIT: and a 55P03 surfaces as a retryable refusal, never a draft (${tmoRefusal.refused})`);
    ok((await query(`SELECT consumed_at FROM inquiry_supervised_grants WHERE id=$1`, [gT.id])).rows[0].consumed_at === null,
      'BOUNDED WAIT: the grant survives the timeout');

    // ── THE DECIDING TEST: A COMMITTED STOP, SEEN AFTER WAITING ─────────────
    //
    // Blocking alone proves nothing about what the run SEES once it unblocks.
    // The real question is whether a run that waited reads the stop that landed
    // during the wait, or decides from the view it had before it. SERIALIZABLE
    // would take its snapshot at the lock statement — BEFORE the wait — and
    // therefore miss it; READ COMMITTED takes a fresh snapshot per statement,
    // which is why this path is READ COMMITTED and not SERIALIZABLE.
    //
    // Sequence, with no sleeps deciding the outcome:
    //   A: stop() BEGINs, takes the EXCLUSIVE lock, INSERTs — then HOLDS,
    //      paused before COMMIT by an instrumented withTransaction. Only the
    //      transaction helper is instrumented; stop() itself is the real one.
    //   B: the run starts and BLOCKS on the shared lock.
    //   A: commits.
    //   B: acquires, reads, and must REFUSE on the now-committed stop, with the
    //      grant unconsumed.
    await setStops([]);
    await mkInq('SUP-SEEN', 'in_conversation', 'kyb_pending');
    const gSeen = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-SEEN', action: 'prepare_draft', payload,
        grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);

    let releaseCommit;
    const commitGate = new Promise(r => { releaseCommit = r; });
    let insertDone;
    const inserted = new Promise(r => { insertDone = r; });

    // The REAL stop(), with only its transaction helper instrumented to pause
    // between the INSERT and the COMMIT.
    const heldStop = AUTONOMY.stop(
      { scope_type: 'agent', scope_key: SUP.SCOPE_AGENT, reason: 'committed-stop visibility fixture', actor: 'fixture' },
      { deps: { query, withTransaction: async (fn) => {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          const r = await fn(c);     // takes the exclusive lock and INSERTs
          insertDone();
          await commitGate;          // ...and holds, uncommitted
          await c.query('COMMIT');
          return r;
        } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
        finally { c.release(); }
      } } });
    await inserted;

    // The row is written but NOT yet visible to anyone else: prove it, rather
    // than assuming the gate worked.
    const visibleBeforeCommit = (await query(
      `SELECT COUNT(*)::int n FROM autonomy_stops WHERE scope_type='agent'`)).rows[0].n;
    ok(visibleBeforeCommit === 0,
      `ISOLATION: the stop is inserted but uncommitted, so no other session sees it yet (${visibleBeforeCommit})`);

    let seenRunSettled = false;
    const seenRunP = SUP.runSupervised(
      { ...gSeen, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-SEEN', action: 'prepare_draft', payload }, deps)
      .then(r => { seenRunSettled = true; return r; });

    // It must be BLOCKED, and blocked on this exact lock — read from pg_locks,
    // not inferred from a timer.
    const blockedOnLock = await (async () => {
      for (let i = 0; i < 40; i++) {
        const w = await query(
          `SELECT COUNT(*)::int n FROM pg_locks
            WHERE locktype = 'advisory' AND NOT granted
              AND ((classid::bigint << 32) | objid::bigint) = $1::bigint`,
          [String(AUTONOMY.AUTONOMY_STOP_LOCK_KEY)]);
        if (w.rows[0].n > 0) return true;
        await new Promise(r => setTimeout(r, 25));
      }
      return false;
    })();
    ok(blockedOnLock,
      'ISOLATION: and the run is WAITING on that exact advisory lock — read from pg_locks, not from a timer');
    ok(seenRunSettled === false, 'ISOLATION: the run has not decided anything while it waits');

    releaseCommit();
    await heldStop;
    const seenResult = await seenRunP;

    ok(seenResult.refused === 'agent_stop',
      `ISOLATION — THE POINT: after waiting, the run SEES the committed stop and refuses (${seenResult.refused}). `
      + 'A stale snapshot taken at the lock statement would have let it proceed.');
    ok((await query(`SELECT consumed_at FROM inquiry_supervised_grants WHERE id=$1`, [gSeen.id])).rows[0].consumed_at === null,
      'ISOLATION: and the grant is intact — a refusal rolls back rather than burning the approval');
    ok((await query(`SELECT COUNT(*)::int n FROM autonomy_stops WHERE scope_type='agent'`)).rows[0].n === 1,
      'ISOLATION: the stop itself committed normally — it was delayed by nothing');
    await query(`DELETE FROM autonomy_stops WHERE scope_type='agent'`);

    // ── THE ISOLATION LEVEL IS PINNED, NOT INHERITED ───────────────────────
    //
    // default_transaction_isolation is a database/role setting outside this
    // code. Set it to serializable — the setting that makes the committed-stop
    // test above fail — and prove the run's own transaction is STILL read
    // committed, and still sees a stop that commits during its wait.
    await query(`ALTER DATABASE ${JSON.stringify(dbName).replace(/"/g, '"')} SET default_transaction_isolation = 'serializable'`);
    const hostilePool = new Pool({ connectionString: cluster.url });   // fresh conns pick it up
    try {
      const probe = await hostilePool.connect();
      let dbDefault;
      try {
        const r = await probe.query(`SHOW default_transaction_isolation`);
        dbDefault = r.rows[0].default_transaction_isolation;
      } finally { probe.release(); }
      ok(dbDefault === 'serializable',
        `PINNED: the database default is now hostile (${dbDefault}) — a bare BEGIN here would be SERIALIZABLE`);

      // What the run's own transaction actually gets, read from inside it.
      const insideLevel = await (async () => {
        const c = await hostilePool.connect();
        try {
          await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
          const r = await c.query(`SELECT current_setting('transaction_isolation') AS lvl`);
          await c.query('ROLLBACK');
          return r.rows[0].lvl;
        } finally { c.release(); }
      })();
      ok(insideLevel === 'read committed',
        `PINNED: an explicitly pinned BEGIN overrides that default (${insideLevel})`);

      // And the real thing: the committed-stop sequence again, against the
      // hostile default. If the code had relied on the default this fails.
      await setStops([]);
      await mkInq('SUP-PIN', 'in_conversation', 'kyb_pending');
      const gPin = await SUP.grantSupervisedAccess(
        { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-PIN', action: 'prepare_draft', payload,
          grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);

      let releasePin; const pinGate = new Promise(r => { releasePin = r; });
      let pinInserted; const pinReady = new Promise(r => { pinInserted = r; });
      const pinStop = AUTONOMY.stop(
        { scope_type: 'agent', scope_key: SUP.SCOPE_AGENT, reason: 'pinned-isolation visibility fixture', actor: 'fixture' },
        { deps: { query, withTransaction: async (fn) => {
          const c = await hostilePool.connect();
          try {
            await c.query('BEGIN');
            const r = await fn(c);
            pinInserted();
            await pinGate;
            await c.query('COMMIT');
            return r;
          } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
          finally { c.release(); }
        } } });
      await pinReady;
      const pinRun = SUP.runSupervised(
        { ...gPin, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-PIN', action: 'prepare_draft', payload },
        { query, checkStopped: AUTONOMY.checkStopped, generateDraft, pool: hostilePool });
      await new Promise(r => setTimeout(r, 120));
      releasePin();
      await pinStop;
      const pinned = await pinRun;
      ok(pinned.refused === 'agent_stop',
        `PINNED — THE POINT: with the database default set to serializable, the run STILL sees the `
        + `committed stop and refuses (${pinned.refused}). Relying on the default would fail here.`);
      ok((await query(`SELECT consumed_at FROM inquiry_supervised_grants WHERE id=$1`, [gPin.id])).rows[0].consumed_at === null,
        'PINNED: and the grant is intact');
    } finally {
      await hostilePool.end().catch(() => {});
      await query(`ALTER DATABASE ${JSON.stringify(dbName).replace(/"/g, '"')} RESET default_transaction_isolation`).catch(() => {});
      await query(`DELETE FROM autonomy_stops WHERE scope_type='agent'`).catch(() => {});
      await setStops(HOLDS);
    }

    // ── THE PROTOCOL ITSELF, DETERMINISTICALLY, BOTH DIRECTIONS ────────────
    //
    // Racing two operations and timing them proves nothing — tried, and it
    // passed with the lock removed. Instead: hold one side of the lock by hand
    // and show the other side genuinely blocks. If either side stops taking the
    // lock, these fail.

    // (a) READER HOLDS SHARED -> THE REAL stop() WRITER BLOCKS.
    const readerHold = await pool.connect();
    let writerBlocked = null;
    try {
      await readerHold.query('BEGIN');
      await readerHold.query('SELECT pg_advisory_xact_lock_shared($1)', [AUTONOMY.AUTONOMY_STOP_LOCK_KEY]);
      // stop() must now wait. Give it a bounded chance to finish; it must not.
      const slow = AUTONOMY.stop(
        { scope_type: 'agent', scope_key: SUP.SCOPE_AGENT, reason: 'blocked writer probe fixture', actor: 'fixture' },
        { deps: { query, withTransaction: DBW } });
      writerBlocked = await Promise.race([
        slow.then(() => 'completed'),
        new Promise(r => setTimeout(() => r('still_waiting'), 600)),
      ]);
      await readerHold.query('ROLLBACK');       // release; stop() may now proceed
      await slow.catch(() => {});
    } finally { readerHold.release(); }
    ok(writerBlocked === 'still_waiting',
      `PROTOCOL (a): while a reader holds the SHARED lock, the real stop() writer BLOCKS (${writerBlocked}). `
      + 'If stop() stopped taking the exclusive lock this would read "completed".');
    await query(`DELETE FROM autonomy_stops WHERE scope_type='agent'`);

    // (b) WRITER HOLDS EXCLUSIVE -> THE REAL RUN BLOCKS AND THEN REFUSES.
    await mkInq('SUP-PROTO', 'in_conversation', 'kyb_pending');
    const gP = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-PROTO', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);
    const writerHold = await pool.connect();
    let runOutcome = null;
    try {
      await writerHold.query('BEGIN');
      await writerHold.query('SELECT pg_advisory_xact_lock($1)', [AUTONOMY.AUTONOMY_STOP_LOCK_KEY]);
      const runWaiting = SUP.runSupervised(
        { ...gP, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-PROTO', action: 'prepare_draft', payload }, deps);
      runOutcome = await Promise.race([
        runWaiting.then(r => (r.ok ? 'prepared' : 'refused')),
        new Promise(r => setTimeout(() => r('still_waiting'), 600)),
      ]);
      await writerHold.query('ROLLBACK');
      await runWaiting.catch(() => {});
    } finally { writerHold.release(); }
    ok(runOutcome === 'still_waiting',
      `PROTOCOL (b): while the exclusive lock is held, the supervised run BLOCKS rather than deciding (${runOutcome}). `
      + 'If the run stopped taking the shared lock this would read "prepared".');

    // ── ABSENT STOP ROW: THE CONTROL ───────────────────────────────────────
    await setStops([]);
    await mkInq('SUP-NOSTOP', 'in_conversation', 'kyb_pending');
    const gNone = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-NOSTOP', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' }, deps);
    const noStopRun = await SUP.runSupervised(
      { ...gNone, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-NOSTOP', action: 'prepare_draft', payload }, deps);
    ok(noStopRun.ok === true, `ABSENT STOP: with no stop rows at all the run proceeds (${noStopRun.action})`);
    await setStops([['company', 'abiozen', 'hold']]);

    // ── SPIES ON THE REAL PROVIDER MODULES, NOT A SOURCE GREP ──────────────
    //
    // Reading the module for the string "sendEmail" shows this file does not
    // call a provider. It says nothing about what its TRANSITIVE dependencies
    // do. So: replace ../mailer, ../whatsapp and ../llm-spend in the require
    // cache with counting spies, re-require the path and everything under it,
    // and run the real entry point. Any call anywhere in the graph increments a
    // counter — and a counter that moved is a failure, not a warning.
    const spy = { mail: 0, whatsapp: 0, model: 0, spendUsd: 0 };
    const ModuleHook = require('node:module');
    const origLoad = ModuleHook._load;
    let spiedResult;
    try {
      ModuleHook._load = function (request, parent, isMain) {
        if (/(^|\/)mailer$/.test(request) || request.endsWith('/mailer')) {
          return new Proxy({}, { get: () => async () => { spy.mail++; throw new Error('PROVIDER CALLED: mailer'); } });
        }
        if (/(^|\/)whatsapp$/.test(request) || request.endsWith('/whatsapp')) {
          return new Proxy({}, { get: () => async () => { spy.whatsapp++; throw new Error('PROVIDER CALLED: whatsapp'); } });
        }
        if (/(^|\/)llm-spend$/.test(request) || request.endsWith('/llm-spend')) {
          return { meteredCall: async () => { spy.model++; throw new Error('MODEL CALLED'); },
            worstCaseUsd: () => { spy.spendUsd++; return 0; } };
        }
        return origLoad.call(this, request, parent, isMain);
      };
      for (const k of Object.keys(require.cache)) {
        if (/office\/supervised-inquiry|office\/context|autonomy/.test(k)) delete require.cache[k];
      }
      const SUP2 = require('../src/lib/office/supervised-inquiry');
      const AUT2 = require('../src/lib/autonomy');
      await mkInq('SUP-SPY', 'in_conversation', 'kyb_pending');
      const gS = await SUP2.grantSupervisedAccess(
        { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-SPY', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid', approvedBy: 'second@fixture.invalid' },
        { query });
      spiedResult = await SUP2.runSupervised(
        { ...gS, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-SPY', action: 'prepare_draft', payload },
        { query, checkStopped: AUT2.checkStopped, pool, generateDraft });
    } finally {
      ModuleHook._load = origLoad;
      for (const k of Object.keys(require.cache)) {
        if (/office\/supervised-inquiry|office\/context|autonomy/.test(k)) delete require.cache[k];
      }
    }
    ok(spiedResult && spiedResult.ok === true,
      `SPY: the real path ran to completion with spies installed (${spiedResult && (spiedResult.action || spiedResult.refused)})`);
    ok(spy.mail === 0, `SPY: ZERO mailer calls anywhere in the dependency graph (${spy.mail})`);
    ok(spy.whatsapp === 0, `SPY: ZERO whatsapp calls anywhere in the dependency graph (${spy.whatsapp})`);
    ok(spy.model === 0, `SPY: ZERO metered model calls — no spend (${spy.model})`);
    ok(spy.spendUsd === 0, `SPY: no budget was even reserved (${spy.spendUsd})`);

    // The live provider guards must be unchanged by any of this. Restore the
    // production-shaped holds first: the block above left only the company
    // hold, so asking for email.send there measured the fixture, not the guard.
    await setStops(HOLDS);
    const mg = await AUTONOMY.checkStopped({ capability: 'email.send' }, { consequential: true, deps: { query } });
    ok(!!mg && mg.scope_type === 'capability', 'SPY: and the live email.send guard is still in force afterwards');
    const wg = await AUTONOMY.checkStopped({ capability: 'whatsapp.send' }, { consequential: true, deps: { query } });
    ok(!!wg && wg.scope_type === 'capability', 'SPY: the whatsapp.send guard too — blocked, not merely unused');

    // ── STOP ROWS UNTOUCHED, NOTHING SENT ──────────────────────────────────
    const finalStops = (await query(`SELECT scope_type, scope_key FROM autonomy_stops ORDER BY scope_type`)).rows;
    // The three production-shaped holds and nothing else: this path writes no
    // stop rows of its own, and the fixture's own holds are all that remain.
    const expected = new Set(['company:abiozen', 'capability:email.send', 'capability:whatsapp.send']);
    const seen = finalStops.map(r => `${r.scope_type}:${r.scope_key}`);
    ok(seen.length === expected.size && seen.every(k => expected.has(k)),
      `the path wrote NO stop rows of its own — only the fixture's three remain (${seen.join(', ')})`);
    const outbound = (await query(`SELECT COUNT(*)::int n FROM inquiry_messages WHERE direction='outbound'`)).rows[0].n;
    ok(outbound === 0, `ZERO outbound rows across every case (${outbound})`);
    const quotes = (await query(`SELECT COUNT(*)::int n FROM inquiry_quotes`)).rows[0].n;
    ok(quotes === 0, `ZERO quote rows across every case (${quotes})`);
  } catch (e) {
    fail++;
    console.log(`  FAIL  the path threw rather than refusing cleanly: ${e.message}`);
    if (process.env.DEBUG) console.error(e);
  } finally {
    await pool.end().catch(() => {});
    cluster.destroy();
  }

  console.log(`\n  ${executed} assertion(s): ${pass} passed · ${fail} failed`);
  console.log('  --    LOCAL evidence. Not deployed, not authorized, no pilot executed.');
  if (fail) process.exit(1);
  if (!executed) process.exit(3);
  process.exit(0);
})();
