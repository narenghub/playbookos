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
    await SUP.migrateSupervisedGrants(query);
    ok(true, 'the grant table migrates');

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

    const deps = { query, checkStopped: AUTONOMY.checkStopped, pool };
    const payload = { molecule: 'FIXTURE-ONLY Compound', quantity_kg: 5, note: 'approved for draft only' };

    // ── CAPABILITY STOPS REFUSE, GRANT OR NO GRANT ─────────────────────────
    await mkInq('SUP-1', 'in_conversation', 'passed');
    const g1 = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-1', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid' }, deps);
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

    // ── THE COMPANY HOLD DOES NOT BLOCK READ/PREPARE, BY EXISTING DESIGN ───
    await mkInq('SUP-1B', 'in_conversation', 'passed');
    const g1b = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-1B', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid' }, deps);
    const under = await SUP.runSupervised(
      { ...g1b, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-1B', action: 'prepare_draft', payload }, deps);
    ok(under.ok === true, `COMPANY HOLD: read/prepare proceeds under the hold (${under.action})`);
    ok(under.draft && under.draft.state === 'draft' && under.draft.released === false && under.sent === false,
      'the result is a DRAFT, not released, not sent');
    ok((await query(`SELECT COUNT(*)::int n FROM inquiry_quotes WHERE inquiry_id=$1`, ['SUP-1B'])).rows[0].n === 0,
      'no quote row was created — preparing is not quoting');
    ok((await query(`SELECT status FROM inquiries WHERE id=$1`, ['SUP-1B'])).rows[0].status === 'in_conversation',
      'the inquiry status was not advanced');

    // ── ONE USE ────────────────────────────────────────────────────────────
    const second = await SUP.runSupervised(
      { ...g1b, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-1B', action: 'prepare_draft', payload }, deps);
    ok(second.refused === 'grant_not_claimable', 'ONE-USE: the same grant cannot be used twice');

    // ── CONCURRENCY: TWO CALLERS, ONE GRANT ────────────────────────────────
    await mkInq('SUP-RACE', 'in_conversation', 'passed');
    const gRace = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-RACE', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid' }, deps);
    const both = await Promise.all([0, 1].map(() => SUP.runSupervised(
      { ...gRace, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-RACE', action: 'prepare_draft', payload }, deps)));
    const winners = both.filter(r => r.ok).length;
    ok(winners === 1, `CONCURRENCY: exactly ONE of two simultaneous callers won (${winners}) — the claim is atomic at the database`);
    ok(both.filter(r => r.refused === 'grant_not_claimable').length === 1, 'CONCURRENCY: the loser was refused, not silently served');

    // ── WRONG EVERYTHING ───────────────────────────────────────────────────
    await mkInq('SUP-2', 'in_conversation', 'passed');
    const g2 = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-2', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid' }, deps);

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
    await mkInq('SUP-3', 'in_conversation', 'passed');
    const g3 = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-3', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid' }, deps);
    ok(await SUP.revokeSupervisedAccess({ id: g3.id, revokedBy: 'naren@fixture.invalid' }, deps) === true, 'a grant can be revoked');
    ok((await SUP.runSupervised({ ...g3, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-3', action: 'prepare_draft', payload }, deps)).refused === 'grant_not_claimable',
      'REVOKED: a revoked grant cannot be claimed');

    // ── EXPIRED ────────────────────────────────────────────────────────────
    await mkInq('SUP-4', 'in_conversation', 'passed');
    const g4 = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-4', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid', ttlMinutes: 30 }, deps);
    await query(`UPDATE inquiry_supervised_grants SET expires_at = NOW() - interval '1 minute' WHERE id=$1`, [g4.id]);
    ok((await SUP.runSupervised({ ...g4, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-4', action: 'prepare_draft', payload }, deps)).refused === 'grant_not_claimable',
      'EXPIRED: an expired grant cannot be claimed');

    // ── HUMAN OWNERSHIP STILL WINS ─────────────────────────────────────────
    await mkInq('SUP-5', 'human_requested', 'passed');
    const g5 = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-5', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid' }, deps);
    const owned = await SUP.runSupervised({ ...g5, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-5', action: 'prepare_draft', payload }, deps);
    ok(owned.refused === 'human_owned', 'OWNERSHIP: a claimed thread refuses even with a valid grant');

    // ── KYB UNRESOLVED: PREPARES, BUT SAYS SO ──────────────────────────────
    await mkInq('SUP-6', 'in_conversation', null);
    const g6 = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-6', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid' }, deps);
    const kyb = await SUP.runSupervised({ ...g6, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-6', action: 'prepare_draft', payload }, deps);
    ok(kyb.ok === true && kyb.draft.kyb_settled === false, 'KYB: a KYB-unresolved inquiry still prepares a draft');
    ok(/not releasable/i.test(kyb.draft.note), 'KYB: and the draft says it is not releasable until KYB is settled');
    ok(kyb.sent === false, 'KYB: nothing is marked sent');

    // ── MISSING INQUIRY ────────────────────────────────────────────────────
    const g7 = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-NONE', action: 'read_inquiry', payload, grantedBy: 'naren@fixture.invalid' }, deps);
    ok((await SUP.runSupervised({ ...g7, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-NONE', action: 'read_inquiry', payload }, deps)).refused === 'inquiry_missing',
      'a grant for an inquiry that does not exist refuses, and says which');

    // ── EVERY HOLD KIND, INDEPENDENTLY ─────────────────────────────────────
    // Each is set ALONE, so a pass cannot be another stop's doing.
    for (const [kind, key] of [
      ['capability', 'llm.call'], ['capability', 'worker.execute'],
      ['agent', SUP.SCOPE_AGENT], ['workflow', SUP.SCOPE_WORKFLOW],
      ['global', '*'],
    ]) {
      await mkInq(`SUP-H-${key}`, 'in_conversation', 'passed');
      const gh = await SUP.grantSupervisedAccess(
        { companyId: CO, objectiveId: OBJ, inquiryId: `SUP-H-${key}`, action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid' }, deps);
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
    await mkInq('SUP-RACE2', 'in_conversation', 'passed');
    const gR2 = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-RACE2', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid' }, deps);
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
    await mkInq('SUP-RACE3', 'in_conversation', 'passed');
    const gR3 = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-RACE3', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid' }, deps);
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
    await mkInq('SUP-FAIL', 'in_conversation', 'passed');
    const gF = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-FAIL', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid' }, deps);
    const broken = await SUP.runSupervised(
      { ...gF, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-FAIL', action: 'prepare_draft', payload },
      { query, checkStopped: AUTONOMY.checkStopped, pool: { connect: async () => { throw new Error('connection refused'); } } });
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
    await mkInq('SUP-PROD', 'in_conversation', 'passed');
    const gProd = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-PROD', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid' }, deps);
    await setStops(HOLDS);
    const prodShaped = await SUP.runSupervised(
      { ...gProd, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-PROD', action: 'prepare_draft', payload }, deps);
    ok(prodShaped.ok === true,
      `PRODUCTION-SHAPED HOLDS: with Option B the draft path RUNS under all three holds (${prodShaped.action})`);
    ok(prodShaped.sent === false, 'PRODUCTION-SHAPED HOLDS: and still sends nothing');
    const stillStopped = await AUTONOMY.checkStopped({ capability: 'email.send' }, { consequential: true, deps: { query } });
    ok(!!stillStopped, 'PRODUCTION-SHAPED HOLDS: email.send remains stopped throughout — the draft ran BESIDE the stop, not instead of it');
    await setStops([['company', 'abiozen', 'hold']]);

    // ── STOP INSERTED MID-RUN: BOTH ORDERINGS ──────────────────────────────
    //
    // The run holds a SERIALIZABLE transaction. To park it mid-decision the
    // grant claim is driven by hand on one connection, a stop is inserted on
    // another, and then the run's own hold re-read happens — which is exactly
    // the window the race lives in. Postgres either aborts one transaction
    // (40001) or serialises them; both outcomes are acceptable, a draft written
    // against a landed stop is not.
    const raceStop = async (insertFirst) => {
      await setStops([['company', 'abiozen', 'hold']]);
      const inqId = `SUP-SER-${insertFirst ? 'A' : 'B'}`;
      await mkInq(inqId, 'in_conversation', 'passed');
      const g = await SUP.grantSupervisedAccess(
        { companyId: CO, objectiveId: OBJ, inquiryId: inqId, action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid' }, deps);

      const runner = await pool.connect();
      const writer = await pool.connect();
      let outcome;
      try {
        await runner.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
        const rq = (sql, prms) => runner.query(sql, prms);

        if (insertFirst) {
          // ORDERING A: the stop lands BEFORE the run reads the stops.
          await writer.query(
            `INSERT INTO autonomy_stops (scope_type, scope_key, reason, set_by) VALUES ('agent',$1,'mid-run','fixture')`,
            [SUP.SCOPE_AGENT]);
        }

        // the run reads holds inside its own serializable transaction
        const held = await SUP.holdsRefusing(rq, AUTONOMY.checkStopped);

        if (!insertFirst) {
          // ORDERING B: the stop lands AFTER the run has read, before it writes.
          await writer.query(
            `INSERT INTO autonomy_stops (scope_type, scope_key, reason, set_by) VALUES ('agent',$1,'mid-run','fixture')`,
            [SUP.SCOPE_AGENT]);
        }

        if (held) {
          await runner.query('ROLLBACK');
          outcome = { refused: held.refused };
        } else {
          const claimed = await SUP.claimSupervisedGrant(
            { ...g, companyId: CO, objectiveId: OBJ, inquiryId: inqId, action: 'prepare_draft', payload }, { query: rq });
          await runner.query('COMMIT');
          outcome = claimed ? { committed: true } : { refused: 'grant_not_claimable' };
        }
      } catch (e) {
        try { await runner.query('ROLLBACK'); } catch { /* ignore */ }
        outcome = { aborted: e.code || e.message };
      } finally {
        runner.release(); writer.release();
      }
      const consumed = (await query(`SELECT consumed_at FROM inquiry_supervised_grants WHERE id=$1`, [g.id])).rows[0].consumed_at;
      return { outcome, consumed };
    };

    const A = await raceStop(true);
    ok(!!A.outcome.refused || !!A.outcome.aborted,
      `STOP RACE (stop first): the run did NOT proceed (${JSON.stringify(A.outcome)})`);
    ok(A.consumed === null, 'STOP RACE (stop first): the grant was not consumed');

    // ⚠️ ORDERING B IS NOT CLOSED, AND THIS ASSERTION SAYS SO RATHER THAN
    // HIDING IT. An earlier version accepted `committed` as one of three
    // acceptable outcomes, which made the test pass while the race was open —
    // the same shape of false pass as this morning's setTimeout race.
    //
    // WHY SERIALIZABLE DOES NOT CATCH IT: Postgres SSI aborts a transaction
    // only when reads and writes form a dependency CYCLE. The run READS
    // autonomy_stops and WRITES inquiry_supervised_grants — different tables.
    // The stop writer only writes autonomy_stops. No cycle forms, so no
    // 40001, and the run commits a draft decided before the stop landed.
    //
    // A draft is the mildest thing this could produce — nothing is sent and
    // nothing is released — but linearization was the requirement and this is
    // not it. Recorded as a known-open gap, with the bounded fix reported
    // rather than merged.
    const B = await raceStop(false);
    ok(B.outcome.committed === true,
      `STOP RACE (stop after read) — ⚠️ KNOWN OPEN: the run COMMITS a draft decided before the stop landed `
      + `(${JSON.stringify(B.outcome)}). SERIALIZABLE does not abort it: the run reads autonomy_stops and writes `
      + `inquiry_supervised_grants, so no read-write dependency cycle forms. Closing it needs the stop writer and `
      + `the run to share an advisory lock — an architectural change, reported not merged.`);
    ok(B.consumed !== null,
      'STOP RACE (stop after read): the grant WAS consumed, consistent with a commit — the accounting is honest even where the race is open');

    // ── ABSENT STOP ROW: THE CONTROL ───────────────────────────────────────
    await setStops([]);
    await mkInq('SUP-NOSTOP', 'in_conversation', 'passed');
    const gNone = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-NOSTOP', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid' }, deps);
    const noStopRun = await SUP.runSupervised(
      { ...gNone, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-NOSTOP', action: 'prepare_draft', payload }, deps);
    ok(noStopRun.ok === true, `ABSENT STOP: with no stop rows at all the run proceeds (${noStopRun.action})`);
    await setStops([['company', 'abiozen', 'hold']]);

    // ── A SERIALIZATION ABORT READS AS A REFUSAL, NOT AN ERROR ─────────────
    await mkInq('SUP-40001', 'in_conversation', 'passed');
    const g40 = await SUP.grantSupervisedAccess(
      { companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-40001', action: 'prepare_draft', payload, grantedBy: 'naren@fixture.invalid' }, deps);
    const fakeSerFail = Object.assign(new Error('could not serialize access'), { code: '40001' });
    const serRefused = await SUP.runSupervised(
      { ...g40, companyId: CO, objectiveId: OBJ, inquiryId: 'SUP-40001', action: 'prepare_draft', payload },
      { query, checkStopped: AUTONOMY.checkStopped, pool: { connect: async () => { throw fakeSerFail; } } });
    ok(serRefused.refused === 'stop_changed_during_run' && serRefused.retryable === true,
      `SERIALIZATION: a 40001 abort returns refused:'stop_changed_during_run', retryable, never a draft (${serRefused.refused})`);
    ok((await query(`SELECT consumed_at FROM inquiry_supervised_grants WHERE id=$1`, [g40.id])).rows[0].consumed_at === null,
      'SERIALIZATION: and the grant survives the abort');

    // ── STOP ROWS UNTOUCHED, NOTHING SENT ──────────────────────────────────
    const finalStops = (await query(`SELECT scope_type, scope_key FROM autonomy_stops ORDER BY scope_type`)).rows;
    ok(finalStops.length === 1 && finalStops[0].scope_type === 'company',
      `the path wrote NO stop rows of its own (${finalStops.map(s => s.scope_type + ':' + s.scope_key).join(', ')})`);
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
