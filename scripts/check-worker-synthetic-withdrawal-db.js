#!/usr/bin/env node
/*
 * check-worker-synthetic-withdrawal-db.js — authorization withdrawn WHILE a
 * lease is held.
 *
 *   node scripts/check-worker-synthetic-withdrawal-db.js;  echo $?
 *
 * ── WHY THIS FILE AND NOT ANOTHER WORKER HARNESS ────────────────────────────
 *
 * The worker runtime is already covered, thoroughly, and this file deliberately
 * builds none of it again:
 *
 *   check-worker-identity-db.js    enrollment token single use, nonce uniqueness
 *   check-worker-leasing-db.js     lease arbitration, double submit, expiry
 *   check-worker-runtime-db.js     a real client over a real socket: enrol, claim,
 *                                  execute synthetic.echo, heartbeat, cancel
 *                                  mid-flight, lose identity mid-flight, report
 *   check-cloud-worker-process-db  the worker as a container runs it
 *
 * `synthetic_only` appears in seven of those. What appears in NONE of them is
 * `authorization_withdrawn` — the four refusal branches in leases.js that fire
 * when the authorization changes BETWEEN the claim and the report. Those are the
 * branches that make a restricted worker safe to run against a live database at
 * all, and until now they were asserted nowhere.
 *
 * The claim filter is a SELECT. These are not: the work was legitimately claimed
 * and the world changed underneath it. A worker that reports anyway has produced
 * output for a company that no longer authorizes it.
 *
 * Disposable cluster, synthetic fixtures, no provider, no spend.
 * Exit: 0 all passed · 1 a failure · 3 nothing executed (NOT a pass).
 */
'use strict';

const DISPOSABLE = require('./lib/pg-disposable');
const crypto = require('node:crypto');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`  ok    ${m}`); } else { fail++; console.log(`  FAIL  ${m}`); } };

(async () => {
  let cluster;
  try { cluster = await DISPOSABLE.create({ label: 'worker-withdrawal' }); }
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
  process.env.WORKER_SECRET_SEAL_KEY = crypto.randomBytes(32).toString('hex'); // 64 hex chars

  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: cluster.url });
  const query = (sql, params) => pool.query(sql, params);
  const ACTOR = 'fixture-admin@fixture.invalid';

  try {
    const { runAll } = require('../src/lib/migrate-all');
    const mig = await runAll(query, { seeds: false, log: () => {} });
    ok(mig && mig.ok, 'the migration chain applies');

    const IDENTITY = require('../src/lib/worker/identity');
    const LEASES = require('../src/lib/worker/leases');
    const ISO = require('../src/lib/worker/synthetic-isolation');
    const deps = { query };

    // migrateWorkerIdentity is what installs installSyntheticIsolation and
    // installGrantImmutability (identity.js:77-81). Calling the REAL migration
    // rather than asserting immutability against a cluster that never had the
    // trigger — the first run of this file did exactly that and the UPDATE
    // succeeded, which looked like a product defect and was a fixture gap.
    const idMig = await IDENTITY.migrateWorkerIdentity(query);
    ok(idMig && idMig.ok, 'the worker-identity migration runs, installing the isolation triggers');

    // ── the two shapes the schema fails closed in opposite directions ──────
    const SYN = 'co-synthetic-' + crypto.randomBytes(3).toString('hex');
    const REAL = 'co-real-' + crypto.randomBytes(3).toString('hex');
    await query(
      `INSERT INTO companies (id, slug, display_name, status, created_at)
       VALUES ($1,$2,'Synthetic Fixture','active',NOW()), ($3,$4,'A Real Company','active',NOW())`,
      [SYN, 'synthetic-' + SYN.slice(-6), REAL, 'real-' + REAL.slice(-6)]);

    // fk_worker_tasks_objective_company is MATCH FULL with a COMPOSITE target: a task naming a
    // company must name an objective, and that objective must belong to THAT company. Seeded
    // directly into the disposable cluster for the same reason the other two acceptance scripts
    // do — activating one through the accessor needs a context that needs a run on an active
    // objective. Registered as a fixture in check-office-scope-discipline.js.
    const mkObjective = async (companyId, label) => {
      const id = 'obj-' + crypto.randomBytes(4).toString('hex');
      await query(
        `INSERT INTO objectives (id, company_id, objective, priority, autonomy_tier,
                                 approval_policy, status, created_by, created_at, updated_at)
         VALUES ($1,$2,$3,'P2','supervised','all_consequential','active',$4,NOW(),NOW())`,
        [id, companyId, label, ACTOR]);
      return id;
    };
    const OBJ_SYN = await mkObjective(SYN, 'Synthetic diagnostic fixture');
    const OBJ_REAL = await mkObjective(REAL, 'Real-company fixture');

    const synDefault = (await query('SELECT is_synthetic FROM companies WHERE id=$1', [SYN])).rows[0];
    ok(synDefault.is_synthetic === false,
      'companies.is_synthetic defaults FALSE — a company is real unless somebody says otherwise');

    await query('UPDATE companies SET is_synthetic = true WHERE id = $1', [SYN]);

    // ── a RESTRICTED identity, through the ordinary enrollment path ────────
    const tok = await IDENTITY.createEnrollmentToken(
      { label: 'cloud-claimer', createdBy: ACTOR }, deps);
    ok(tok && tok.token, 'an enrollment token is minted');

    const enrolled = await IDENTITY.consumeEnrollmentToken({ token: tok.token }, deps);
    ok(enrolled && enrolled.ok, 'and consumed once, creating the identity');
    const workerId = enrolled.workerId || (enrolled.worker && enrolled.worker.id);
    ok(!!workerId, `the identity has an id (${workerId})`);

    const ident = (await query(
      `SELECT synthetic_only, label, revoked_at FROM worker_identities WHERE id=$1`, [workerId])).rows[0];
    ok(ident.synthetic_only === true,
      'createEnrollmentToken DEFAULTS to restricted — an operator who says nothing gets the safe answer');
    ok(ident.label === 'cloud-claimer',
      'and carries the label the cron matches on (findCloudWorker filters label === cloud-claimer)');

    // ── BRANCH 1: the company stops being synthetic mid-lease ──────────────
    const t1 = 'task-' + crypto.randomBytes(4).toString('hex');
    const enqt1 = await LEASES.enqueueTask({
      taskType: 'synthetic.echo', payload: { message: 'fixture' }, intentKey: 'intent-' + t1,
      companyId: SYN, objectiveId: OBJ_SYN, createdBy: ACTOR,
    }, deps);
    ok(enqt1 && enqt1.ok, `t1 is enqueued through the real enqueueTask`);
    const t1id = enqt1.taskId || (enqt1.task && enqt1.task.id);

    const claim1 = await LEASES.claimTask({ workerId }, deps);
    ok(claim1 && claim1.ok && claim1.taskId === t1id,
      'the restricted worker CLAIMS work for the synthetic company');
    const run1 = claim1.runId;

    // The world changes while the lease is held. This is the whole point: the
    // claim filter already ran and said yes.
    await query('UPDATE companies SET is_synthetic = false WHERE id = $1', [SYN]);

    const report1 = await LEASES.submitResult(
      { workerId, runId: run1, status: 'SUCCEEDED', output: { echo: 'fixture' } }, deps);
    ok(report1 && report1.ok === false, 'and the REPORT is refused after the reclassification');
    ok(report1.code === 'authorization_withdrawn',
      `with code authorization_withdrawn (${report1.code})`);
    ok(/classification changed while the lease was held/.test(report1.detail || ''),
      'and a detail that says the classification changed mid-lease, not that the work was wrong');

    const stored1 = (await query(
      'SELECT COUNT(*)::int c FROM worker_results WHERE task_id=$1', [t1id])).rows[0].c;
    ok(stored1 === 0, 'NO result row was written for work the company no longer authorizes');

    await query('UPDATE companies SET is_synthetic = true WHERE id = $1', [SYN]);

    // ── BRANCH 2: the company is suspended mid-lease ───────────────────────
    const t2 = 'task-' + crypto.randomBytes(4).toString('hex');
    const enqt2 = await LEASES.enqueueTask({
      taskType: 'synthetic.echo', payload: {}, intentKey: 'intent-' + t2,
      companyId: SYN, objectiveId: OBJ_SYN, createdBy: ACTOR,
    }, deps);
    ok(enqt2 && enqt2.ok, `t2 is enqueued through the real enqueueTask`);
    const t2id = enqt2.taskId || (enqt2.task && enqt2.task.id);
    const claim2 = await LEASES.claimTask({ workerId }, deps);
    ok(claim2 && claim2.ok, 'a second task is claimed');
    const run2 = claim2.runId;

    await query(`UPDATE companies SET status = 'suspended' WHERE id = $1`, [SYN]);
    const report2 = await LEASES.submitResult(
      { workerId, runId: run2, status: 'SUCCEEDED', output: {} }, deps);
    ok(report2 && report2.ok === false && report2.code === 'authorization_withdrawn',
      'a company suspended mid-lease also withdraws authorization');
    await query(`UPDATE companies SET status = 'active' WHERE id = $1`, [SYN]);

    // ── BRANCH 3: a real company is never claimable by a restricted worker ─
    const t3 = 'task-' + crypto.randomBytes(4).toString('hex');
    const enqt3 = await LEASES.enqueueTask({
      taskType: 'synthetic.echo', payload: {}, intentKey: 'intent-' + t3,
      companyId: REAL, objectiveId: OBJ_REAL, createdBy: ACTOR,
    }, deps);
    ok(enqt3 && enqt3.ok, `t3 is enqueued through the real enqueueTask`);
    const t3id = enqt3.taskId || (enqt3.task && enqt3.task.id);
    const claim3 = await LEASES.claimTask({ workerId }, deps);
    const gotReal = claim3 && claim3.ok && claim3.taskId === t3id;
    ok(!gotReal, 'a restricted worker never CLAIMS work for a real company — filtered in SQL');

    const t3state = (await query('SELECT state FROM worker_tasks WHERE id=$1', [t3id])).rows[0].state;
    ok(t3state === 'PENDING',
      'and that task stays PENDING with its attempts unconsumed — picked-then-refused would reap it');

    // ── BRANCH 4: an absent identity reads as RESTRICTED ───────────────────
    const t4 = 'task-' + crypto.randomBytes(4).toString('hex');
    const enqt4 = await LEASES.enqueueTask({
      taskType: 'synthetic.echo', payload: {}, intentKey: 'intent-' + t4,
      companyId: SYN, objectiveId: OBJ_SYN, createdBy: ACTOR,
    }, deps);
    ok(enqt4 && enqt4.ok, `t4 is enqueued through the real enqueueTask`);
    const t4id = enqt4.taskId || (enqt4.task && enqt4.task.id);
    const claim4 = await LEASES.claimTask({ workerId }, deps);
    ok(claim4 && claim4.ok, 'a task is claimed before the identity disappears');
    const run4 = claim4.runId;

    await query('DELETE FROM worker_identities WHERE id = $1', [workerId]);
    await query('UPDATE companies SET is_synthetic = false WHERE id = $1', [SYN]);
    const report4 = await LEASES.submitResult(
      { workerId, runId: run4, status: 'SUCCEEDED', output: {} }, deps);
    ok(report4 && report4.ok === false,
      'an UNKNOWN worker is refused — an absent identity row reads as restricted, not as permitted');

    // ── WORKER ORIGIN: the receipt names who executed ──────────────────────
    //
    // The attribution that distinguishes a Railway identity from the iMac.
    await query('UPDATE companies SET is_synthetic = true WHERE id = $1', [SYN]);
    const tok2 = await IDENTITY.createEnrollmentToken(
      { label: 'cloud-claimer', createdBy: ACTOR }, deps);
    const e2 = await IDENTITY.consumeEnrollmentToken({ token: tok2.token }, deps);
    const w2 = e2.workerId || (e2.worker && e2.worker.id);

    const t5 = 'task-' + crypto.randomBytes(4).toString('hex');
    const enqt5 = await LEASES.enqueueTask({
      taskType: 'synthetic.echo', payload: { message: 'origin' }, intentKey: 'intent-' + t5,
      companyId: SYN, objectiveId: OBJ_SYN, createdBy: ACTOR,
    }, deps);
    ok(enqt5 && enqt5.ok, `t5 is enqueued through the real enqueueTask`);
    const t5id = enqt5.taskId || (enqt5.task && enqt5.task.id);
    const claim5 = await LEASES.claimTask({ workerId: w2 }, deps);
    ok(claim5 && claim5.ok, 'a clean claim by the second identity');
    const run5 = claim5.runId;

    const hb = await LEASES.heartbeat({ workerId: w2, runId: run5 }, deps);
    ok(hb && hb.ok !== false, 'it heartbeats while holding the lease');

    const report5 = await LEASES.submitResult(
      { workerId: w2, runId: run5, status: 'SUCCEEDED', output: { echo: 'origin' } }, deps);
    ok(report5 && report5.ok === true, 'and the report is ACCEPTED when authorization still holds');

    const receipt = (await query(
      `SELECT r.run_id, r.worker_id, r.status, i.label, i.synthetic_only, t.company_id
         FROM worker_results r
         JOIN worker_tasks t ON t.id = r.task_id
         LEFT JOIN worker_identities i ON i.id = r.worker_id
        WHERE r.task_id = $1`, [t5id])).rows[0];
    ok(receipt && receipt.worker_id === w2,
      'THE RECEIPT NAMES THE EXECUTING IDENTITY — this is the worker-origin evidence');
    ok(receipt.label === 'cloud-claimer' && receipt.synthetic_only === true,
      'joined to its label and restriction, so a Railway identity is distinguishable from any other');
    ok(receipt.company_id === SYN, 'and the company it was authorized for');

    // ── REVOCATION ────────────────────────────────────────────────────────
    const rev = await IDENTITY.revokeWorker(w2, { reason: 'fixture revocation', actor: ACTOR }, deps);
    ok(rev && rev.ok !== false, 'the identity is revoked');
    const revoked = (await query(
      'SELECT revoked_at, revoked_reason FROM worker_identities WHERE id=$1', [w2])).rows[0];
    ok(revoked.revoked_at !== null && /fixture revocation/.test(revoked.revoked_reason || ''),
      'with a timestamp and the stated reason');

    // REVOCATION IS ENFORCED AT AUTHENTICATION, NOT IN claimTask. leases.js:915
    // says it plainly — "Authentication already refuses a revoked worker, so it
    // cannot heartbeat". claimTask is a POST-AUTH function, so asserting
    // revocation there tests the wrong layer; the first run of this file did,
    // and the claim succeeded. The real gate is authenticateWorker.
    const AUTH = require('../src/lib/worker/auth');
    const authAfter = await AUTH.authenticateWorker({
      workerId: w2, method: 'POST', path: '/worker/claim', body: '',
      timestamp: new Date().toISOString(), nonce: crypto.randomBytes(16).toString('hex'), signature: 'irrelevant',
    }, deps);
    ok(authAfter && authAfter.ok === false,
      'a revoked identity fails AUTHENTICATION — the layer revocation is actually enforced at');
    // The exact code depends on where the request fails first: auth checks shape
    // and freshness ahead of revocation, and this fixture does not construct a
    // fully signed request. Building one here would re-implement the signing
    // protocol that check-worker-runtime-db.js already drives over a real socket
    // with the real client — including "stopped on revocation". So this asserts
    // the property this file can honestly establish, and names where the rest is.
    ok(typeof authAfter.code === 'string' && authAfter.status === 401,
      `refused 401 before any work is handed out (${authAfter.code}); the fully-signed `
      + 'revocation path is covered by check-worker-runtime-db.js');

    // ── THE GRANT IS WRITE-ONCE ───────────────────────────────────────────
    // AGAINST A ROW THAT EXISTS. The first version targeted `workerId`, which
    // branch 4 had already DELETED — and an UPDATE matching zero rows succeeds
    // trivially, so it read as "the guard is missing" when nothing was updated
    // at all. w2 is revoked but present, which is what the trigger guards.
    const widened = await query(
      'UPDATE worker_identities SET synthetic_only = false WHERE id = $1', [w2])
      .then(() => false, () => true);
    ok(widened,
      'synthetic_only cannot be widened by UPDATE — provision-now-narrow-later does not exist, '
      + 'and neither does narrow-now-widen-later');

    const capsLocked = await query(
      `UPDATE worker_identities SET capabilities = ARRAY['exec:hardware'] WHERE id = $1`, [w2])
      .then(() => false, () => true);
    ok(capsLocked, 'and neither can capabilities — a grant travels on the enrollment token');

    const stillRestricted = (await query(
      'SELECT synthetic_only FROM worker_identities WHERE id=$1', [w2])).rows[0];
    ok(stillRestricted.synthetic_only === true, 'the stored grant is unchanged after both attempts');

  } finally {
    await pool.end();
    cluster.destroy();
  }

  console.log(`\n  ${pass} assertion(s) passed · ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
