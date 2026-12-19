#!/usr/bin/env node
// ── M7.4 THE WORKER ACTUALLY RUNS ───────────────────────────────────────────
//
//   node scripts/check-worker-runtime-db.js; echo "EXIT=$?"
//
// A real WorkerClient, over a real socket, against the real M7.3 API, against a real Postgres. It
// enrols over HTTP, claims, executes `synthetic.echo`, heartbeats, is cancelled mid-flight, loses
// its identity mid-flight, and reports. This is the "actual worker execution evidence".
//
// ── WHAT IS SIMULATED AND WHAT IS NOT ───────────────────────────────────────
//
// NOT simulated: the HMAC signing, the nonce per request, the HTTP round trip, the task handler,
// the AbortController, the deadline, the heartbeat loop, the server's refusals, the audit rows and
// every database interaction. All of that is executed.
//
// SIMULATED / UNTESTED: everything macOS. This container is Linux. `launchctl`, `security` and the
// Keychain do not exist here, so the installer and the LaunchAgent are verified only by `bash -n`
// and by parsing the rendered plist. The secret is injected directly in these tests instead of
// being read from a Keychain, which is why keychain.js refuses off-darwin rather than offering a
// file fallback — the fallback would have made this test pass through a code path that then exists
// in production.
//
// Loopback HTTP rather than HTTPS, deliberately: a self-signed certificate here would test
// Node's TLS stack, not this code, and run.js already refuses non-loopback http://.
//
// EXIT 0 every invariant holds · 1 one does not · 3 no Postgres, nothing proven

'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { execFileSync } = require('child_process');
const { EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => { fail += 1; console.log(`  FAIL  ${m}`); if (d) console.log(`          ${d}`); };
const note = (m) => console.log(`  --    ${m}`);
const head = (m) => console.log(`\n  ── ${m} ──\n`);

const SEAL = { WORKER_SECRET_SEAL_KEY: 'd4'.repeat(32) };

// ── THE DISPOSABLE CLUSTER COMES FROM THE VERIFIED LIFECYCLE UTILITY (B7.20b) ──
//
// This file used to carry its own copy of `startTemp`/`stopTemp`: a fixed port, a `/var/tmp`
// directory, and `.finally(stopTemp)` for cleanup. That pair leaks, and not because somebody forgot
// a `finally`: these checks call `process.exit()` on both pass and fail, so a promise `finally`
// never runs, and a SIGTERM does not reach it at all. A leaked legacy cluster also carries no
// ownership record, so `pg-cleanup.js` correctly refuses to remove it — leaving it to accumulate.
// Measured: 66 orphaned directories, 28 GB, which filled the disk mid-gate and made several checks
// report `SKIP infrastructure unavailable` — a full disk presenting as a missing database.
//
// `scripts/lib/pg-legacy-harness.js` presents this exact contract and is backed by
// `pg-disposable`: signal and exit handlers, a random port, and an `OWNER.json` that makes a dead
// run's cluster positively identifiable and therefore removable.
const { startTemp: __startTemp, stopTemp } = require('./lib/pg-legacy-harness');
const startTemp = () => __startTemp('worker-runtime');

/** LISTEN sockets in this network namespace, so "the worker opens none" is measured, not asserted. */
function listeningSockets() {
  const out = [];
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try {
      for (const line of fs.readFileSync(f, 'utf8').split('\n').slice(1)) {
        const c = line.trim().split(/\s+/);
        if (c.length > 3 && c[3] === '0A') out.push(`${f}:${c[1]}`);   // 0A = TCP_LISTEN
      }
    } catch (_) { /* not Linux */ }
  }
  return out.sort();
}

const url = startTemp();
if (!url) {
  console.log('  skip  no Postgres available');
  console.log('SKIP  the worker runtime was NOT exercised — this proved nothing.');
  process.exit(EXIT_NOT_EXECUTED);
}

let server = null;
(async () => {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: url, ssl: false, max: 12 });
  const query = (sql, params) => pool.query(sql, params);
  const withTransaction = async (fn) => {
    const c = await pool.connect();
    try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; } catch (e) {
      try { await c.query('ROLLBACK'); } catch (_) {}
      throw e;
    } finally { c.release(); }
  };

  const autonomy = require('../src/lib/autonomy');
  const RUNS = require('../src/lib/runs');
  const IDENTITY = require('../src/lib/worker/identity');
  const LEASES = require('../src/lib/worker/leases');
  const AUDIT = require('../src/lib/worker/audit');
  const WR = require('../src/api/worker.routes');
  const EXEC = require('../src/worker-client/executor');
  const { WorkerClient, backoffMs } = require('../src/worker-client/client');
  const RUNJS = require('../src/worker-client/run');
  const KEYCHAIN = require('../src/worker-client/keychain');

  const deps = { query, env: SEAL };
  const one = async (sql, p) => (await query(sql, p)).rows[0];
  const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));
  /** Compresses the client's own waits so a 15s heartbeat interval does not make this a 10-minute test. */
  const fastSleep = (ms) => realSleep(Math.min(ms, 40));

  console.log('\n══ M7.4 WORKER RUNTIME — REAL CLIENT, REAL API, REAL POSTGRES ══');

  await autonomy.migrateAutonomy(query);
  await RUNS.migrateRuns(query);
  await require('../src/lib/office/schema').migrateOffice(query);
  await IDENTITY.migrateWorkerIdentity(query);
  await LEASES.migrateWorkerTasks(query);
  await AUDIT.migrateWorkerAudit(query);
  // Persistent agent memory. Without this table the result route's memory write throws and is
  // swallowed by design, so section 2a would assert nothing — the check would pass while the link
  // it covers did not exist.
  await require('../src/lib/office/memory').migrateMemory(query);
  autonomy.resetForTests && autonomy.resetForTests();

  const beforeSockets = listeningSockets();

  const app = express();
  app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));
  app.use('/api', WR.createWorkerRouter({ enable: true, query, withTransaction, env: SEAL }));
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const withServerSockets = listeningSockets();

  // ── 1. ENROLMENT OVER HTTP ──────────────────────────────────────────────
  head('1. a worker with no credential obtains one, and only once');

  const tok = await IDENTITY.createEnrollmentToken({ syntheticOnly: false,
      createdBy: await require('./lib/fixture-admin').fixtureAdmin(query), label: 'runtime-a' }, deps);
  const enrolled = await (await fetch(`${baseUrl}/api/worker/enroll`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: tok.token, hostFingerprint: 'linux-test' }),
  })).json();
  if (enrolled.ok && /^wkr_[0-9a-f]{32}$/.test(enrolled.workerId) && enrolled.secret) {
    ok(`enrolled ${enrolled.workerId} over HTTP — the gap M7.4 found in M7.3`);
  } else bad('enrolment over HTTP failed', JSON.stringify(enrolled).slice(0, 200));

  const reused = await (await fetch(`${baseUrl}/api/worker/enroll`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: tok.token }),
  })).json();
  if (!reused.ok && reused.code === 'token_already_used') ok('the same token is refused the second time');
  else bad('an enrollment token was reusable', JSON.stringify(reused));

  const noTok = await (await fetch(`${baseUrl}/api/worker/enroll`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
  })).json();
  if (!noTok.ok) ok('and a request with no token is refused');
  else bad('enrolment succeeded with no token');

  const tokenLeak = await one(
    `SELECT COUNT(*)::int n FROM worker_audit WHERE detail::text LIKE '%' || $1 || '%'`, [tok.token]);
  if (Number(tokenLeak.n) === 0) ok('the token appears in no audit row');
  else bad('the enrollment token was written to the audit');

  const W = { workerId: enrolled.workerId, secret: enrolled.secret };
  const mkClient = (over = {}) => new WorkerClient({
    baseUrl, workerId: W.workerId, secret: W.secret, sleep: fastSleep, ...over,
  });

  // ── 2. IT ACTUALLY EXECUTES A TASK ──────────────────────────────────────
  head('2. synthetic.echo runs end to end');

  const t1 = await LEASES.enqueueTask(
    { taskType: 'synthetic.echo', payload: { hello: 'world', n: 7 }, intentKey: 'rt-echo-1' }, deps);
  const client = mkClient();
  const r1 = await client.runOnce();

  if (r1.did === 'reported' && r1.status === 'SUCCEEDED') ok(`executed and reported in ${r1.ms}ms`);
  else bad('the worker did not execute and report', JSON.stringify(r1));

  const stored = await one(`SELECT status, output FROM worker_results WHERE task_id=$1`, [t1.taskId]);
  if (stored && stored.status === 'SUCCEEDED'
      && stored.output && stored.output.echoed && stored.output.echoed.n === 7) {
    ok('the stored output is the handler\'s own validated output');
    note(`output: ${JSON.stringify(stored.output).slice(0, 80)}`);
  } else bad('the stored result is wrong', JSON.stringify(stored));

  const ts = await one(`SELECT state FROM worker_tasks WHERE id=$1`, [t1.taskId]);
  if (ts.state === 'COMPLETED') ok('the task is COMPLETED');
  else bad(`the task is ${ts.state}`);

  const runRow = await one(
    `SELECT state, trigger, trigger_detail FROM agent_runs WHERE intent_key='rt-echo-1'`);
  if (runRow.state === 'SUCCEEDED' && runRow.trigger === 'worker' && runRow.trigger_detail === W.workerId) {
    ok('the agent_run is SUCCEEDED and attributed to this exact worker identity');
  } else bad('the run is not attributed correctly', JSON.stringify(runRow));

  // ── 2a. OBJECTIVE-SCOPED WORK, AND THE OUTCOME THAT IS REMEMBERED ───────
  //
  // Owner decision 2026-12-16: every business task an AI employee executes belongs to an authorized
  // company AND objective. That rule is what makes the outcome rememberable — office/context.js
  // reads a company FROM THE RUN, agent_runs welds (objective_id, company_id) to objectives
  // MATCH FULL, and MATCH FULL rejects any mixed-NULL state, so a run carries both or neither.
  //
  // Section 2's echo carries NEITHER, which is why this needs its own fixtures rather than
  // asserting against t1: a company-less task writes no memory by design, and an assertion placed
  // on it would report the link broken when it is working.
  head('2a. objective-scoped execution reaches persistent memory');

  const MEMCO = 'co-runtime-memory';
  const MEMOBJ = 'obj-runtime-memory';
  const OTHERCO = 'co-runtime-other';
  const OTHEROBJ = 'obj-runtime-other';
  const mkObjective = async (co, obj, slug) => {
    await query(
      `INSERT INTO companies (id, slug, display_name, status)
       VALUES ($1, $2, $3, 'active') ON CONFLICT (id) DO NOTHING`, [co, slug, slug]);
    await query(
      `INSERT INTO objectives (id, company_id, objective, priority, autonomy_tier,
                               approval_policy, status, created_by)
       VALUES ($1, $2, 'Runtime memory fixture', 'P1', 'bounded', 'all_consequential', 'active',
               'runtime-check') ON CONFLICT (id) DO NOTHING`, [obj, co]);
  };
  await mkObjective(MEMCO, MEMOBJ, 'runtime-memory');
  await mkObjective(OTHERCO, OTHEROBJ, 'runtime-other');

  // REFUSAL 1 — a company without an objective. The owner's rule, refused by name so the caller is
  // told which rule it broke rather than receiving a two-column constraint violation.
  const noObj = await LEASES.enqueueTask(
    { taskType: 'synthetic.echo', payload: {}, intentKey: 'rt-noobj', companyId: MEMCO }, deps);
  if (noObj.ok === false && noObj.code === 'no_objective') {
    ok('a company-scoped task with no objective is refused (no_objective)');
  } else bad('a company without an objective was accepted', JSON.stringify(noObj));

  // REFUSAL 2 — cross-objective isolation. Another company's objective may not be borrowed, and
  // this is refused BEFORE the composite FK would catch it, so the message names the boundary.
  const crossObj = await LEASES.enqueueTask(
    { taskType: 'synthetic.echo', payload: {}, intentKey: 'rt-crossobj',
      companyId: MEMCO, objectiveId: OTHEROBJ }, deps);
  // The refusal now comes from fk_worker_tasks_objective_company rather than from a pre-read: the
  // scope-discipline rule forbids the worker layer reading `objectives`, and the composite FK already
  // enforces both halves. Mapped to one named code because "does not exist" and "belongs to someone
  // else" are the same answer to the caller and are not distinguishable without a kernel read.
  if (crossObj.ok === false && crossObj.code === 'objective_not_authorized') {
    ok('one company cannot borrow another company\'s objective (objective_not_authorized)');
  } else bad('a cross-company objective was accepted', JSON.stringify(crossObj));

  // REFUSAL 3 — an objective that does not exist at all.
  const ghostObj = await LEASES.enqueueTask(
    { taskType: 'synthetic.echo', payload: {}, intentKey: 'rt-ghostobj',
      companyId: MEMCO, objectiveId: 'obj-does-not-exist' }, deps);
  if (ghostObj.ok === false && ghostObj.code === 'objective_not_authorized') {
    ok('an objective that does not exist is refused (objective_not_authorized)');
  } else bad('an unknown objective was accepted', JSON.stringify(ghostObj));

  // THE AUTHORIZED TASK
  const tOk = await LEASES.enqueueTask(
    { taskType: 'synthetic.echo', payload: { hello: 'memory' }, intentKey: 'rt-echo-mem',
      companyId: MEMCO, objectiveId: MEMOBJ }, deps);
  if (tOk.ok) ok(`an authorized company+objective task was enqueued (${tOk.taskId})`);
  else bad('the authorized task was refused', JSON.stringify(tOk));

  const rMem = await mkClient().runOnce();
  if (rMem.did === 'reported' && rMem.status === 'SUCCEEDED') ok('and the worker executed and reported it');
  else bad('the authorized task did not execute', JSON.stringify(rMem));

  // The run carries BOTH identities — which is what the MATCH FULL weld requires and what makes the
  // company readable from the run rather than suppliable by a caller.
  const memRun = await one(
    `SELECT company_id, objective_id FROM agent_runs WHERE run_id = $1`, [rMem.runId]);
  if (memRun && memRun.company_id === MEMCO && memRun.objective_id === MEMOBJ) {
    ok('the execution run carries the verified company AND objective identity');
  } else bad('the run does not carry both identities', JSON.stringify(memRun));

  const mem = await one(
    `SELECT id, kind, subject, body, author, company_id FROM agent_memory
      WHERE company_id = $1 ORDER BY created_at DESC LIMIT 1`, [MEMCO]);
  if (mem && mem.kind === 'outcome') ok(`the outcome was remembered as kind=outcome (${mem.id})`);
  else bad('no outcome memory was written for the executed task', JSON.stringify(mem));

  if (mem && mem.author === `agent:worker:${W.workerId}`) {
    ok('and it is attributed to the worker that executed it, not to whoever assigned the task');
  } else bad('the memory is not attributed to the executing worker', JSON.stringify(mem && mem.author));

  if (mem && mem.subject === 'synthetic.echo') {
    ok('and its subject is the task type, so a later task can recall it by what was done');
  } else bad('the memory does not name the kind of work', JSON.stringify(mem && mem.subject));

  // REQUIREMENT 7 — a diagnostic task writes NO company-scoped memory. Section 2's echo carried
  // neither identity; this is the control that the route is not simply writing a memory for
  // everything, which would mean memories escaping their isolation boundary.
  const unscoped = await one(`SELECT COUNT(*)::int AS n FROM agent_memory WHERE company_id IS NULL`);
  const otherCo = await one(
    `SELECT COUNT(*)::int AS n FROM agent_memory WHERE company_id = $1`, [OTHERCO]);
  if (Number(unscoped.n) === 0 && Number(otherCo.n) === 0) {
    ok('a diagnostic task wrote no memory, and no memory reached the other company');
  } else bad(`memory escaped its boundary (null-company ${unscoped.n}, other-company ${otherCo.n})`);

  // REQUIREMENT 6 — a SUBSEQUENT authorized task retrieves it, through the module's own accessor and
  // a context resolved from a run, not by knowing the table.
  const tNext = await LEASES.enqueueTask(
    { taskType: 'synthetic.echo', payload: { hello: 'again' }, intentKey: 'rt-echo-mem-2',
      companyId: MEMCO, objectiveId: MEMOBJ }, deps);
  const rNext = await mkClient().runOnce();
  if (tNext.ok && rNext.did === 'reported') ok('a subsequent authorized task executed under the same objective');
  else bad('the subsequent task did not execute', JSON.stringify({ tNext, rNext }));

  const MEMORY = require('../src/lib/office/memory');
  const CONTEXT = require('../src/lib/office/context');
  let recalled = null;
  try {
    const ctx2 = await CONTEXT.resolveCompanyContext({ runId: rNext.runId }, { query });
    recalled = await MEMORY.recall(ctx2, { query: 'executed', kind: 'outcome', limit: 10 }, { query });
  } catch (e) { recalled = { error: e.message }; }
  const rows = Array.isArray(recalled) ? recalled : (recalled && recalled.rows) || [];
  // The accessor returns camelCase (companyId), not the column name. Asserting company_id here
  // reported 'could not recall' while the rows were right there in the failure payload.
  if (rows.length >= 1 && rows.some((r) => r.companyId === MEMCO)) {
    ok(`and it recalls the earlier outcome through the memory accessor (${rows.length} row(s))`);
  } else bad('a subsequent task could not recall the outcome', JSON.stringify(recalled).slice(0, 220));

  // REQUIREMENT 8 — duplicate outcome handling. The same run reported TWICE must not become two
  // memories of one event. Signed and sent exactly as a worker would, because the guard being
  // tested lives in the route and not in submitResult.
  const beforeDup = await one(
    `SELECT COUNT(*)::int AS n FROM agent_memory WHERE company_id = $1`, [MEMCO]);
  const dupBody = { runId: rNext.runId, status: 'SUCCEEDED', output: { echoed: 'again' } };
  const dupRaw = JSON.stringify(dupBody);
  const dupReq = { workerId: W.workerId, method: 'POST', path: '/api/worker/result',
    timestamp: String(Date.now()), // 16 bytes: auth.js requires exactly 32 lowercase hex characters, and 12 bytes gave 24 —
    // caught by the non-vacuity control below rather than by the unchanged count above.
    nonce: require('crypto').randomBytes(16).toString('hex'),
    body: dupRaw };
  const dupHeaders = require('../src/lib/worker/auth').signRequest(W.secret, dupReq);
  const dupRes = await fetch(`${baseUrl}/api/worker/result`,
    { method: 'POST', headers: { ...dupHeaders, 'content-type': 'application/json' }, body: dupRaw });
  const dupJson = await dupRes.json().catch(() => null);
  const afterDup = await one(
    `SELECT COUNT(*)::int AS n FROM agent_memory WHERE company_id = $1`, [MEMCO]);
  if (Number(afterDup.n) === Number(beforeDup.n)) {
    ok(`a duplicate report writes no second memory (${afterDup.n} before and after, `
      + `response ${dupRes.status} ${JSON.stringify(dupJson).slice(0, 120)})`);
  } else bad(`re-reporting one run produced another memory (${beforeDup.n} -> ${afterDup.n})`,
    JSON.stringify(dupJson).slice(0, 200));
  // NON-VACUITY: an unchanged count proves nothing if the request never authenticated. A duplicate
  // report must be ACCEPTED and recognised as a duplicate, not rejected at the door.
  if (dupRes.status === 200 && dupJson && dupJson.duplicate === true) {
    ok('and the duplicate was accepted and recognised as one, so the count above is not vacuous');
  } else bad(`the duplicate report did not reach the duplicate guard (HTTP ${dupRes.status})`,
    JSON.stringify(dupJson).slice(0, 200));

  // ── 2b. A LOST MEMORY WRITE IS OBSERVABLE AND RECOVERABLE ───────────────
  //
  // The result route writes memory OUTSIDE the transaction and NON-FATALLY, on purpose: the result
  // is already committed, and a memory write that could roll it back would trade a durable outcome
  // for a note about it. The owner asked the right question about that trade — is a failed write
  // silently lost?
  //
  // It is not, and this is the proof rather than the claim. Every input is retained independently:
  // agent_runs holds the company and objective, worker_tasks the task type, worker_results the
  // status. remember() stamps source_run_id, so the gap is EXACTLY detectable — not inferred from a
  // log line — and recovery re-derives the row through the same accessor.
  //
  // The console.error in the route remains the immediate signal. What is asserted here is that the
  // signal is not the only trace.
  head('2b. a lost memory write is detectable and repairable, not silently lost');

  const gapSql = `
    SELECT r.run_id, r.company_id, r.objective_id, t.task_type
      FROM agent_runs r
      JOIN worker_tasks t ON t.intent_key = r.intent_key
     WHERE r.trigger = 'worker' AND r.state = 'SUCCEEDED'
       AND r.company_id IS NOT NULL AND r.objective_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM agent_memory m
                        WHERE m.source_run_id = r.run_id::text AND m.superseded_at IS NULL)`;
  // ::text because agent_memory.source_run_id is TEXT and agent_runs.run_id is UUID. Postgres
  // refuses the comparison outright rather than coercing, which is how this was found.

  const cleanGaps = await query(gapSql);
  if (cleanGaps.rows.length === 0) {
    ok('with every outcome remembered, the reconciliation query reports no gap');
  } else bad(`${cleanGaps.rows.length} executed run(s) already have no memory`,
    JSON.stringify(cleanGaps.rows[0]));

  // MUTATION CONTROL — remove one memory and prove the query SEES it. Without this the clean result
  // above is indistinguishable from a query that can never find anything.
  const victim = await one(
    `SELECT id, source_run_id FROM agent_memory
      WHERE company_id = $1 AND source_run_id IS NOT NULL ORDER BY created_at DESC LIMIT 1`, [MEMCO]);
  if (!victim) {
    bad('no memory row carries a source run, so the reconciliation query cannot key on anything');
  } else {
    await query(`DELETE FROM agent_memory WHERE id = $1`, [victim.id]);
    const withGap = await query(gapSql);
    const found = withGap.rows.find((r) => r.run_id === victim.source_run_id);
    if (found) {
      ok(`a deleted memory is DETECTED as a gap against its run (${found.run_id.slice(0, 8)}…)`);
    } else bad('the reconciliation query did not see the missing memory',
      JSON.stringify(withGap.rows).slice(0, 200));

    // RECOVERY — re-derived from the retained facts, through the same accessor and a context
    // resolved from the run. Nothing is reconstructed by hand and no new write path exists.
    let repaired = null;
    try {
      const rctx = await CONTEXT.resolveCompanyContext({ runId: victim.source_run_id }, { query });
      repaired = await MEMORY.remember(rctx, {
        kind: 'outcome',
        subject: found ? found.task_type : 'worker task',
        body: `Recovered: a worker executed ${found ? found.task_type : 'a task'} and reported `
          + 'SUCCEEDED; the original memory write did not land.',
        author: `agent:worker:${W.workerId}`,
        confidence: 'stated',
      }, { query });
    } catch (e) { repaired = { error: e.message }; }

    if (repaired && repaired.id) ok(`and it is repairable from the retained facts (${repaired.id})`);
    else bad('the memory could not be re-derived', JSON.stringify(repaired).slice(0, 200));

    const afterRepair = await query(gapSql);
    if (!afterRepair.rows.some((r) => r.run_id === victim.source_run_id)) {
      ok('and the gap closes once it is repaired, so the query is the whole loop');
    } else bad('the gap persisted after repair');

    // IDEMPOTENT RECOVERY. uq on (source_run_id, subject) for live rows means a repair run twice
    // cannot double-count an outcome — which is what makes an unattended sweep safe to write later.
    let second = null;
    try {
      const rctx2 = await CONTEXT.resolveCompanyContext({ runId: victim.source_run_id }, { query });
      second = await MEMORY.remember(rctx2, {
        kind: 'outcome',
        subject: found ? found.task_type : 'worker task',
        body: 'Recovered again — this must not become a second memory of one outcome.',
        author: `agent:worker:${W.workerId}`,
        confidence: 'stated',
      }, { query });
    } catch (e) { second = { refused: e.message }; }
    const liveForRun = await one(
      `SELECT COUNT(*)::int AS n FROM agent_memory
        WHERE source_run_id = $1 AND superseded_at IS NULL`, [victim.source_run_id]);
    if (Number(liveForRun.n) === 1) {
      ok(`repeating the repair leaves exactly one live memory for that run `
        + `(${second && second.refused ? 'refused' : 'deduplicated'})`);
    } else bad(`repeating the repair produced ${liveForRun.n} live memories for one run`,
      JSON.stringify(second).slice(0, 200));
  }

  // ── 2c. THE LOOP RUNS ITSELF ────────────────────────────────────────────
  //
  // Owner directive 2026-12-16: the agent scheduler initiates, the worker executes, the office
  // remembers, and the next task follows — without founder intervention. Sections 2a and 2b proved
  // the middle of that chain with tasks this check enqueued by hand. This proves the START is a
  // schedule and not a person.
  //
  // THE OBJECTIVE NEEDS A TIER AND A BUDGET. initiator.AUTHORIZED_TIER is 'supervised', not
  // 'bounded', and an objective with no finite budget is SKIPPED rather than funded (B2.5a). The
  // 2a fixture is 'bounded' with no budget, so it is deliberately NOT eligible — which is why this
  // section makes its own, and why that is worth knowing before expecting a live objective to be
  // picked up.
  head('2c. a schedule starts the work, and the queue governs what it may start');

  const CYCLE = require('../src/lib/office/worker-cycle');
  const CYCCO = 'co-runtime-cycle';
  const CYCOBJ = 'obj-runtime-cycle';
  await query(
    `INSERT INTO companies (id, slug, display_name, status)
     VALUES ($1,'runtime-cycle','Runtime Cycle','active') ON CONFLICT (id) DO NOTHING`, [CYCCO]);
  await query(
    `INSERT INTO objectives (id, company_id, objective, priority, autonomy_tier, approval_policy,
                             status, budget_usd, created_by)
     VALUES ($1,$2,'Runtime cycle fixture','P1','supervised','all_consequential','active',25.00,
             'runtime-check') ON CONFLICT (id) DO NOTHING`, [CYCOBJ, CYCCO]);

  const cyc1 = await CYCLE.runWorkerCycle({ companyId: CYCCO }, { query });
  if (cyc1.ok && cyc1.queued.length === 1 && cyc1.queued[0].objectiveId === CYCOBJ) {
    ok(`the schedule initiated the objective and queued its task (${cyc1.queued[0].taskId})`);
  } else bad('the cycle did not queue work for an eligible objective', JSON.stringify(cyc1).slice(0, 300));

  // The queued task carries BOTH identities, so its outcome will be rememberable — the whole point
  // of routing initiation through the governed queue rather than straight at the worker.
  if (cyc1.queued.length === 1) {
    const qt = await one(
      `SELECT company_id, objective_id, task_type, workflow FROM worker_tasks WHERE id = $1`,
      [cyc1.queued[0].taskId]);
    // The type is SELECTED from this company's outcomes as of 2026-12-19, so pinning it to one
    // constant would assert the defect rather than the behaviour. What must hold is that whatever
    // was chosen is a type the cycle is permitted to choose — i.e. one a payload builder exists
    // for — because that is the governance that replaced the constant.
    const FACTS = require('../src/lib/office/operational-facts');
    if (qt && qt.company_id === CYCCO && qt.objective_id === CYCOBJ
        && FACTS.CYCLE_TASK_TYPES.includes(qt.task_type)) {
      ok(`and it is company- and objective-scoped, of a selectable read-only type (${qt.task_type})`);
    } else bad('the queued task is not properly scoped', JSON.stringify(qt));

    // AND ITS PAYLOAD IS ONE ITS HANDLER CAN READ. This is the assertion whose absence let the
    // cycle queue `{objectiveId, day}` at a handler requiring `{facts, as_of}` for weeks: every
    // check covered scoping, identity and duplicate prevention, and none covered whether the thing
    // being queued could be executed at all.
    const qp = await one(`SELECT payload FROM worker_tasks WHERE id = $1`, [cyc1.queued[0].taskId]);
    const problems = FACTS.validateCyclePayload(qt && qt.task_type, qp && qp.payload);
    if (!problems.length) ok('and its payload satisfies that handler\'s own guards');
    else bad('the queued payload would be refused by its handler', problems.join('; '));
  }

  // DUPLICATE PREVENTION IS STRUCTURAL. A second firing on the same business day must decline, and
  // it must decline because the DATABASE declined it — uq_worker_tasks_intent over a derived
  // business-day intent key — not because this module remembered to look.
  const cyc2 = await CYCLE.runWorkerCycle({ companyId: CYCCO }, { query });
  const declinedOrIdle = cyc2.ok
    && cyc2.queued.length === 0
    && (cyc2.declined.length === 1 || cyc2.duplicateRuns >= 1);
  if (declinedOrIdle) {
    ok(`a second firing the same business day queues nothing `
      + `(declined=${cyc2.declined.length} duplicateRuns=${cyc2.duplicateRuns})`);
  } else bad('a second firing queued a second task for one objective',
    JSON.stringify(cyc2).slice(0, 300));

  // THE KILL SWITCH STOPS THE LOOP AT ITS SOURCE. Not only at claim — a halt must also stop work
  // being queued, or the halt merely defers it to the moment the halt lifts.
  await query(
    `INSERT INTO autonomy_stops (scope_type, scope_key, reason, set_by)
     VALUES ('capability','worker.execute','runtime check: the loop must refuse','runtime-check')
     ON CONFLICT (scope_type, scope_key) DO UPDATE SET reason = EXCLUDED.reason`);
  if (autonomy.resetForTests) autonomy.resetForTests();
  const cycStopped = await CYCLE.runWorkerCycle({ companyId: CYCCO }, { query });
  if (!cycStopped.ok && cycStopped.code === 'worker_execution_stopped') {
    ok(`a STOP on capability:worker.execute refuses the cycle at its source (${cycStopped.stoppedBy})`);
  } else bad('the cycle ran while worker execution was stopped', JSON.stringify(cycStopped).slice(0, 220));
  await query(`DELETE FROM autonomy_stops WHERE scope_type='capability' AND scope_key='worker.execute'`);
  if (autonomy.resetForTests) autonomy.resetForTests();

  // AUTOMATIC RECONCILIATION, through the scheduled function rather than by hand. 2b proved the
  // query and the repair; this proves the thing the cron actually calls does both.
  const victim2 = await one(
    `SELECT id, source_run_id FROM agent_memory
      WHERE company_id = $1 AND source_run_id IS NOT NULL ORDER BY created_at DESC LIMIT 1`, [MEMCO]);
  if (victim2) {
    await query(`DELETE FROM agent_memory WHERE id = $1`, [victim2.id]);
    const rec = await CYCLE.reconcileMemory({}, { query });
    const closed = await one(
      `SELECT COUNT(*)::int AS n FROM agent_memory
        WHERE source_run_id = $1 AND superseded_at IS NULL`, [victim2.source_run_id]);
    if (rec.ok && rec.repaired >= 1 && Number(closed.n) === 1) {
      ok(`scheduled reconciliation found ${rec.found} gap(s) and repaired ${rec.repaired}`);
    } else bad('scheduled reconciliation did not repair the gap',
      JSON.stringify({ rec, live: closed.n }).slice(0, 240));

    // Running it twice must not double-count: the unique index refuses, which is what makes an
    // unattended sweep safe rather than merely convenient.
    const rec2 = await CYCLE.reconcileMemory({}, { query });
    const still = await one(
      `SELECT COUNT(*)::int AS n FROM agent_memory
        WHERE source_run_id = $1 AND superseded_at IS NULL`, [victim2.source_run_id]);
    if (rec2.ok && Number(still.n) === 1) {
      ok('and running it again leaves exactly one live memory for that run');
    } else bad(`a second reconciliation produced ${still.n} live memories`, JSON.stringify(rec2).slice(0, 200));
  } else bad('no memory with a source run to reconcile');

  // CLEAN UP WHAT THIS SECTION QUEUED, BY ID. Section 4 claims from the queue generically, so a
  // task left sitting here is one it will claim instead of its own fixture — which is exactly what
  // happened the first time this section ran. Delete only the ids recorded above.
  const cycleTaskIds = cyc1.queued.map((q) => q.taskId);
  for (const tid of cycleTaskIds) await query(`DELETE FROM worker_tasks WHERE id = $1`, [tid]);
  const leftOver = await one(
    `SELECT COUNT(*)::int AS n FROM worker_tasks WHERE id = ANY($1)`, [cycleTaskIds]);
  if (Number(leftOver.n) === 0) {
    ok(`and the ${cycleTaskIds.length} task(s) it queued are removed, so later sections claim their own`);
  } else bad(`${leftOver.n} cycle task(s) survived cleanup`);

  // ── 2d. AN EXPIRED INSTRUCTION IS NOT OFFERED ───────────────────────────
  //
  // Owner directive 2026-12-17: stale tasks must not execute when the machine is enrolled. The
  // hazard is specific and was measured on production the same day: the cycle queues a task, the
  // run that initiated it is abandoned safe_stale about an hour later, and the task stays PENDING.
  // Nothing on the claim path looked at its age, so enrolling a worker would have executed it.
  //
  // Asserted here rather than in a unit test because the bound lives in the PICK — it is SQL, and a
  // unit test of a module that builds SQL proves the string, not the behaviour.
  head('2d. a task past its staleness window is refused, and a fresh one is not');

  const STALE_TYPE = 'synthetic.echo';          // 60-minute window
  const staleIds = [];

  const staleTask = await LEASES.enqueueTask(
    { taskType: STALE_TYPE, payload: { why: 'staleness fixture' }, intentKey: 'rt-stale-1' }, deps);
  staleIds.push(staleTask.taskId);
  // Backdate past the window. The fixture's own id, never a time range — these run on production.
  await query(
    `UPDATE worker_tasks SET created_at = NOW() - INTERVAL '90 minutes' WHERE id = $1`,
    [staleTask.taskId]);

  const staleClaim = await LEASES.claimTask({ workerId: W.workerId }, deps);
  if (!staleClaim.ok && staleClaim.code === 'nothing_claimable_stale'
      && staleClaim.staleBlocked === 1) {
    ok('a 90-minute-old synthetic.echo (60-minute window) is refused as nothing_claimable_stale');
  } else {
    bad('an expired task was not refused by name', JSON.stringify(staleClaim).slice(0, 300));
  }

  // The bound must be an AGE bound, not a blanket refusal of the type. Without this assertion a
  // predicate that excluded everything would pass the check above and break the whole queue.
  const freshTask = await LEASES.enqueueTask(
    { taskType: STALE_TYPE, payload: { why: 'fresh control' }, intentKey: 'rt-stale-2' }, deps);
  staleIds.push(freshTask.taskId);
  const freshClaim = await LEASES.claimTask({ workerId: W.workerId }, deps);
  if (freshClaim.ok && freshClaim.taskId === freshTask.taskId) {
    ok('and a freshly queued task of the SAME type is still claimed — an age bound, not a ban');
  } else {
    bad('the age bound refused a fresh task of the same type',
      JSON.stringify(freshClaim).slice(0, 300));
  }

  // The sweep makes the expired one visible. It must NOT touch the fresh one.
  const swept = await LEASES.reflectStaleTasks({ limit: 50 }, deps);
  const sweptIds = swept.moved.map((m) => m.taskId);
  const staleRow = await one(`SELECT state FROM worker_tasks WHERE id = $1`, [staleTask.taskId]);
  if (sweptIds.includes(staleTask.taskId) && staleRow.state === 'NEEDS_RESOLUTION') {
    ok('reflectStaleTasks moved it to NEEDS_RESOLUTION, so it is actionable rather than invisible');
  } else {
    bad('the stale task was not moved to NEEDS_RESOLUTION',
      `state=${staleRow && staleRow.state} swept=${JSON.stringify(sweptIds)}`);
  }
  if (!sweptIds.includes(freshTask.taskId)) {
    ok('and the sweep left the fresh task alone');
  } else bad('the sweep moved a task that had not expired');

  // Clean up by recorded id, including the lease the fresh claim opened.
  await query(`DELETE FROM worker_results WHERE task_id = ANY($1)`, [staleIds]);
  await query(`DELETE FROM worker_tasks WHERE id = ANY($1)`, [staleIds]);
  const staleLeft = await one(
    `SELECT COUNT(*)::int AS n FROM worker_tasks WHERE id = ANY($1)`, [staleIds]);
  if (Number(staleLeft.n) === 0) {
    ok(`and the ${staleIds.length} staleness fixture(s) are removed`);
  } else bad(`${staleLeft.n} staleness fixture(s) survived cleanup`);

  // ── 2e. MULTI-COMPANY ISOLATION, AND THE RESTRICTION A NEW MACHINE GETS ──
  //
  // Owner instruction, 2026-12-18: *"Do not treat campaign isolation alone as complete multi-company
  // worker isolation."* Correct, and the gap is wider than the interleaving that phrase names.
  //
  // TWO BOUNDARIES SIT ON THE CLAIM PATH AND THEY ARE NOT THE SAME THING.
  //
  //   synthetic vs real — `worker_identities.synthetic_only`, applied in the PICK. A restricted
  //                       worker may claim only a company marked `is_synthetic`.
  //   worker vs company — DOES NOT EXIST. No column binds a worker to a company, so an unrestricted
  //                       worker claims across all of them. That is deliberate, not an oversight: a
  //                       handler holds no database credentials and no network
  //                       (`handlers/business-read-only.js` — "a pure function from the payload it
  //                       was handed"), so the worker is HARDWARE, not a tenant, and the data
  //                       boundary is the server-side company-scoped payload, not the machine.
  //
  // NEITHER WAS EXERCISED ANYWHERE. Section 1 enrols `syntheticOnly: false`, so every assertion
  // above this line runs an UNRESTRICTED worker, and `companies.is_synthetic` defaults false, so no
  // fixture ever met the predicate. The default is `synthetic_only = true` — and that default is the
  // ENTIRE basis on which a new machine can be enrolled while real work sits queued. It had been
  // asserted from reading the column default and never once tested. A guard nobody exercises is a
  // guard nobody knows the state of, so the refusal leads here and the control follows it.
  head('2e. a restricted worker is held off real companies; an unrestricted one keeps them apart');

  const ISO = require('../src/lib/worker/synthetic-isolation');
  const { fixtureAdmin: isoAdmin } = require('./lib/fixture-admin');
  const ISOA = 'co-iso-real-a';
  const ISOB = 'co-iso-real-b';
  const SYNCO = 'co-iso-synthetic';
  const isoIds = [];
  await mkObjective(ISOA, 'obj-iso-real-a', 'iso-real-a');
  await mkObjective(ISOB, 'obj-iso-real-b', 'iso-real-b');
  await mkObjective(SYNCO, 'obj-iso-synthetic', 'iso-synthetic');

  // Only SYNCO is synthetic. The other two keep the `is_synthetic = false` default, which is what a
  // real company carries, so the fixtures differ in exactly the property under test.
  await ISO.setCompanySynthetic(SYNCO, true, { query });
  const synFlags = await query(
    `SELECT id, is_synthetic FROM companies WHERE id = ANY($1) ORDER BY id`,
    [[ISOA, ISOB, SYNCO]]);
  const flagMap = Object.fromEntries(synFlags.rows.map((r) => [r.id, r.is_synthetic]));
  if (flagMap[ISOA] === false && flagMap[ISOB] === false && flagMap[SYNCO] === true) {
    ok('fixtures: two REAL companies and one synthetic, differing only in is_synthetic');
  } else bad('the isolation fixtures are not in the expected state', JSON.stringify(flagMap));

  // CREATING A SYNTHETIC COMPANY — the capability that had to exist for an enrolled machine to have
  // anything at all it may execute, and the one direction in which it must never work.
  const made = await ISO.createSyntheticCompany(
    { slug: 'synthetic-runtime-made', displayName: 'Runtime fixture', actor: 'runtime-check' },
    { query });
  if (made.created === true && made.is_synthetic === true && made.id === 'co-synthetic-runtime-made') {
    ok('createSyntheticCompany creates a company that is synthetic from birth');
  } else bad('createSyntheticCompany did not create a synthetic company', JSON.stringify(made));

  const again = await ISO.createSyntheticCompany({ slug: 'synthetic-runtime-made' }, { query });
  if (again.created === false && again.is_synthetic === true) {
    ok('and calling it twice reuses the existing one rather than reporting a second creation');
  } else bad('the second call did not report reuse', JSON.stringify(again));

  // A slug that does not announce itself as a fixture is refused, so a synthetic company cannot
  // wear a real company's name.
  let prefixRefused = null;
  try { await ISO.createSyntheticCompany({ slug: 'acme-pharma' }, { query }); } catch (e) { prefixRefused = e.message; }
  if (prefixRefused && /must start with/.test(prefixRefused)) {
    ok('a slug without the synthetic- prefix is refused');
  } else bad('a slug without the prefix was accepted', String(prefixRefused));

  // THE SECURITY PROPERTY. A real company already wearing a synthetic- slug must NOT come back from
  // a function named createSyntheticCompany: returning it is how a caller hands real data to a
  // restricted worker while believing it did the opposite.
  await query(
    `INSERT INTO companies (id, slug, display_name, status, is_synthetic)
     VALUES ('co-synthetic-trap', 'synthetic-trap', 'Trap', 'active', false)
     ON CONFLICT (id) DO NOTHING`);
  let trapRefused = null;
  try { await ISO.createSyntheticCompany({ slug: 'synthetic-trap' }, { query }); } catch (e) { trapRefused = e.message; }
  if (trapRefused && /is NOT synthetic/.test(trapRefused)) {
    ok('and an existing NON-synthetic company is refused, not returned — it is insert-only');
  } else bad('a non-synthetic company was returned by createSyntheticCompany', String(trapRefused));
  const trapStill = await one(
    `SELECT is_synthetic FROM companies WHERE id = 'co-synthetic-trap'`);
  if (trapStill && trapStill.is_synthetic === false) {
    ok('and the refusal left its is_synthetic flag untouched — nothing was widened');
  } else bad('the trap company was modified', JSON.stringify(trapStill));

  // A RESTRICTED worker — enrolled exactly as a new machine is, by taking the default.
  const rTok = await IDENTITY.createEnrollmentToken(
    { syntheticOnly: true, createdBy: await isoAdmin(query), label: 'runtime-restricted' }, deps);
  const rEnrolled = await (await fetch(`${baseUrl}/api/worker/enroll`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: rTok.token, hostFingerprint: 'linux-test-restricted' }),
  })).json();
  if (rEnrolled.ok && rEnrolled.workerId) {
    ok(`enrolled a restricted worker ${rEnrolled.workerId} (synthetic_only takes its default)`);
  } else bad('the restricted worker did not enrol', JSON.stringify(rEnrolled).slice(0, 200));
  const restrictedDefault = await one(
    `SELECT synthetic_only FROM worker_identities WHERE id = $1`, [rEnrolled.workerId]);
  if (restrictedDefault && restrictedDefault.synthetic_only === true) {
    ok('and the stored identity really is restricted — the default is asserted, not assumed');
  } else bad('a worker enrolled as restricted is not stored restricted',
    JSON.stringify(restrictedDefault));

  // AND IT IS VISIBLE TO THE OPERATOR. `synthetic_only` decides whether a machine may touch real
  // company data and was readable only by querying the database directly, which left the single
  // most consequential property of a worker invisible on the surface that owns the decision. The
  // route renders what listWorkers returns, so the assertion belongs on listWorkers.
  const listed = await IDENTITY.listWorkers({ includeRevoked: true }, deps);
  const restrictedRow = listed.find((w) => w.id === rEnrolled.workerId);
  const unrestrictedRow = listed.find((w) => w.id === W.workerId);
  if (restrictedRow && restrictedRow.synthetic_only === true
      && unrestrictedRow && unrestrictedRow.synthetic_only === false) {
    ok('listWorkers reports synthetic_only, and distinguishes the restricted worker from the free one');
  } else {
    bad('synthetic_only is not reported distinctly by listWorkers',
      `restricted=${restrictedRow && restrictedRow.synthetic_only}, `
      + `unrestricted=${unrestrictedRow && unrestrictedRow.synthetic_only}`);
  }

  // THE REFUSAL. A real company's task, named by id so this is about the predicate and not about
  // which row the ORDER BY happened to reach.
  const realTask = await LEASES.enqueueTask(
    { taskType: 'synthetic.echo', payload: { hello: 'real-a' }, intentKey: 'iso-real-a',
      companyId: ISOA, objectiveId: 'obj-iso-real-a' }, deps);
  if (realTask.ok) isoIds.push(realTask.taskId);
  const realRefused = await LEASES.claimTask(
    { workerId: rEnrolled.workerId, taskId: realTask.taskId }, deps);
  if (!realRefused.ok) {
    ok(`a restricted worker is refused a REAL company's task (${realRefused.code})`);
  } else bad('a restricted worker claimed a real company\'s task', JSON.stringify(realRefused));

  // And refusing must cost the task nothing: the filter is in the PICK precisely so an unclaimable
  // task is never selected, leaving it PENDING with its attempts unconsumed. Pick-then-refuse would
  // reap a correct task that merely met the wrong machine.
  // An attempt IS a row in `agent_runs` (`uq_agent_runs_intent_attempt` numbers them per intent);
  // `worker_tasks` carries no attempt column, so "unconsumed" means no attempt row was ever opened.
  const untouched = await one(
    `SELECT state FROM worker_tasks WHERE id = $1`, [realTask.taskId]);
  const noAttempt = await one(
    `SELECT COUNT(*)::int AS n FROM agent_runs WHERE intent_key = $1`, ['iso-real-a']);
  if (untouched && untouched.state === 'PENDING' && Number(noAttempt.n) === 0) {
    ok('and it is still PENDING with no attempt opened — it queued safely, it was not reaped');
  } else bad('the refused task did not queue safely',
    `state=${untouched && untouched.state} attempts=${noAttempt && noAttempt.n}`);

  // A COMPANY-LESS TASK IS REFUSED TOO, AND THIS DECIDES WHAT A NEW MACHINE CAN DO AT ALL.
  //
  // `synthetic.echo` normally carries neither company nor objective (worker.routes.js: "A DIAGNOSTIC
  // TASK REACHES NONE OF THIS"), so the obvious assumption is that a diagnostic is always safe to
  // run. It is not claimable by a restricted worker: the predicate is
  // `company_id IN (SELECT id FROM companies WHERE is_synthetic)`, and `NULL IN (…)` is NULL, never
  // true. So a freshly enrolled machine — restricted by default — can execute NOTHING until some
  // company is explicitly marked synthetic.
  const nullCoTask = await LEASES.enqueueTask(
    { taskType: 'synthetic.echo', payload: { hello: 'no-company' }, intentKey: 'iso-nullco' }, deps);
  if (nullCoTask.ok) isoIds.push(nullCoTask.taskId);
  const nullCoClaim = await LEASES.claimTask(
    { workerId: rEnrolled.workerId, taskId: nullCoTask.taskId }, deps);
  if (!nullCoClaim.ok) {
    ok(`and a COMPANY-LESS diagnostic is refused as well (${nullCoClaim.code}) — a restricted `
      + 'machine cannot even echo until a company is marked synthetic');
  } else {
    bad('a restricted worker claimed a company-less task — NULL passed the synthetic predicate',
      JSON.stringify(nullCoClaim));
  }

  // THE CONTROL. Without this the refusal above proves nothing: a predicate that excludes
  // everything would pass it. The same restricted worker must still claim synthetic work.
  const synTask = await LEASES.enqueueTask(
    { taskType: 'synthetic.echo', payload: { hello: 'synthetic' }, intentKey: 'iso-synthetic',
      companyId: SYNCO, objectiveId: 'obj-iso-synthetic' }, deps);
  if (synTask.ok) isoIds.push(synTask.taskId);
  const synClaim = await LEASES.claimTask(
    { workerId: rEnrolled.workerId, taskId: synTask.taskId }, deps);
  if (synClaim.ok && synClaim.taskId === synTask.taskId) {
    ok('the SAME restricted worker does claim a synthetic company\'s task — the filter is not blanket');
  } else bad('a restricted worker could not claim synthetic work', JSON.stringify(synClaim));

  // The refusal fixture has done its job and is still PENDING by design — which puts it at the head
  // of `ORDER BY created_at`, where the unrestricted worker below would claim it and both
  // interleaved runs would come back under company A. Retire it so the interleaving measures the
  // interleaving.
  for (const retire of [realTask.taskId, nullCoTask.taskId]) {
    await LEASES.cancelTask(retire,
      { reason: 'isolation fixture retired after proving safe queueing', actor: 'runtime-check' },
      deps);
  }

  // THE INTERLEAVING the owner named. One unrestricted worker, two real companies, both queued at
  // once. The question is not whether it may claim them — by design it may — but whether each
  // execution carries its own company through to the memory it writes.
  const taskA = await LEASES.enqueueTask(
    { taskType: 'synthetic.echo', payload: { hello: 'iso-a' }, intentKey: 'iso-interleave-a',
      companyId: ISOA, objectiveId: 'obj-iso-real-a' }, deps);
  const taskB = await LEASES.enqueueTask(
    { taskType: 'synthetic.echo', payload: { hello: 'iso-b' }, intentKey: 'iso-interleave-b',
      companyId: ISOB, objectiveId: 'obj-iso-real-b' }, deps);
  if (taskA.ok) isoIds.push(taskA.taskId);
  if (taskB.ok) isoIds.push(taskB.taskId);
  if (taskA.ok && taskB.ok) ok('two real companies have work queued simultaneously');
  else bad('the interleaved fixtures were refused',
    `${JSON.stringify(taskA)} / ${JSON.stringify(taskB)}`);

  const runA = await mkClient().runOnce();
  const runB = await mkClient().runOnce();
  if (runA.status === 'SUCCEEDED' && runB.status === 'SUCCEEDED') {
    ok('and one unrestricted worker executed both, as the hardware model intends');
  } else bad('the interleaved tasks did not both execute',
    `${JSON.stringify(runA)} / ${JSON.stringify(runB)}`);

  const runCos = await query(
    `SELECT run_id, company_id FROM agent_runs WHERE run_id = ANY($1) ORDER BY company_id`,
    [[runA.runId, runB.runId]]);
  const coSet = runCos.rows.map((r) => r.company_id).sort();
  if (coSet.length === 2 && coSet[0] === ISOA && coSet[1] === ISOB) {
    ok('each run carries its OWN company — the second claim did not inherit the first');
  } else bad('the interleaved runs do not carry distinct companies', JSON.stringify(coSet));

  // The boundary that actually matters: what got written, and under whose name.
  const memA = await one(
    `SELECT COUNT(*)::int AS n FROM agent_memory WHERE company_id = $1`, [ISOA]);
  const memB = await one(
    `SELECT COUNT(*)::int AS n FROM agent_memory WHERE company_id = $1`, [ISOB]);
  if (Number(memA.n) === 1 && Number(memB.n) === 1) {
    ok('each company remembers exactly its own outcome — one apiece, nothing crossed over');
  } else bad(`memory did not stay within each company (A=${memA.n}, B=${memB.n})`);

  const bleed = await one(
    `SELECT COUNT(*)::int AS n FROM agent_memory
      WHERE company_id = $1 AND body LIKE '%iso-b%'`, [ISOA]);
  if (Number(bleed.n) === 0) {
    ok('and company A\'s memory contains no trace of company B\'s task');
  } else bad(`company A's memory references company B's work (${bleed.n} row(s))`);

  // Cleanup by recorded id. The lease the synthetic control opened is released with its task.
  await query(`DELETE FROM worker_results WHERE task_id = ANY($1)`, [isoIds]);
  await query(`DELETE FROM worker_tasks WHERE id = ANY($1)`, [isoIds]);
  const isoLeft = await one(
    `SELECT COUNT(*)::int AS n FROM worker_tasks WHERE id = ANY($1)`, [isoIds]);
  if (Number(isoLeft.n) === 0) {
    ok(`and the ${isoIds.length} isolation fixture(s) are removed`);
  } else bad(`${isoLeft.n} isolation fixture(s) survived cleanup`);

  // ── 3. NO INBOUND SOCKET ────────────────────────────────────────────────
  head('3. the worker opens no listening socket');
  const afterClient = listeningSockets();
  const newOnes = afterClient.filter((s) => !withServerSockets.includes(s));
  if (newOnes.length === 0) {
    ok(`no new LISTEN socket appeared (measured: ${beforeSockets.length} before the test server, `
      + `${withServerSockets.length} with it, ${afterClient.length} after the worker ran)`);
  } else bad(`the worker opened ${newOnes.length} listening socket(s)`, newOnes.join(', '));

  const LEX = require('./js-lex');
  for (const f of ['client.js', 'executor.js', 'run.js', 'keychain.js']) {
    const code = LEX.blankCommentsOnly(
      fs.readFileSync(path.join(__dirname, '..', 'src', 'worker-client', f), 'utf8'));
    for (const t of ['createServer', '.listen(', 'WebSocketServer', 'net.Server']) {
      if (code.includes(t)) bad(`src/worker-client/${f} references ${t}`);
    }
  }
  ok('and no worker-client module contains server-creating code');

  // ── 4. CANCELLATION DURING EXECUTION ────────────────────────────────────
  head('4. cancelled mid-execution: it stops and reports NOTHING');

  const t2 = await LEASES.enqueueTask(
    { taskType: 'synthetic.echo', payload: { delayMs: 2500 }, intentKey: 'rt-cancel' }, deps);
  const c2 = mkClient();
  const running = c2.runOnce();
  await realSleep(400);
  const cx = await LEASES.cancelTask(t2.taskId, { reason: 'cancelled by the runtime check' }, deps);
  if (!cx.ok) bad('could not cancel', JSON.stringify(cx));
  const r2 = await running;

  if (r2.did === 'aborted' && r2.reportedAnything === false) {
    ok(`aborted mid-execution and reported nothing (${String(r2.reason).slice(0, 60)}…)`);
    note('not FAILED: "failed" would claim the work did not happen, and an aborted task may have');
    note('completed its effect before the abort landed.');
  } else bad('a cancelled task was not aborted cleanly', JSON.stringify(r2));

  const noResult = await one(`SELECT COUNT(*)::int n FROM worker_results WHERE task_id=$1`, [t2.taskId]);
  if (Number(noResult.n) === 0) ok('no result row was written for it');
  else bad('a cancelled task wrote a result');
  if (c2.unresolved.length === 1) ok('and the client recorded it as UNRESOLVED locally');
  else bad(`the client recorded ${c2.unresolved.length} unresolved items, expected 1`);

  // ANTI-VACUITY. "Aborted, reported nothing" is ALSO what a worker that never executed anything
  // would produce, so without a control the assertion above is satisfied by a no-op — which is
  // exactly the proxy-measurement defect this repo keeps finding. Prove it was RUNNING.
  const cancelledRun = await one(
    `SELECT trigger_detail, (started_at IS NOT NULL) AS started
       FROM agent_runs WHERE intent_key='rt-cancel'`);
  if (cancelledRun && cancelledRun.trigger_detail === W.workerId && cancelledRun.started) {
    ok('control: the task WAS claimed and started by this worker before the abort');
  } else bad('no evidence the task ever started — the "abort" may have been a no-op',
    JSON.stringify(cancelledRun));
  if (r2.ms >= 350) ok(`control: still executing when cancelled (${r2.ms}ms elapsed, cancel at 400ms)`);
  else bad(`it finished in ${r2.ms}ms, so the cancel cannot have landed mid-execution`);

  // ── 5. MID-FLIGHT STOP ──────────────────────────────────────────────────
  head('5. a STOP mid-execution does the same');
  const t3 = await LEASES.enqueueTask(
    { taskType: 'synthetic.echo', payload: { delayMs: 2500 }, intentKey: 'rt-stop' }, deps);
  const c3 = mkClient();
  const running3 = c3.runOnce();
  await realSleep(400);
  await query(`INSERT INTO autonomy_stops (scope_type, scope_key, reason, set_by)
               VALUES ('global','','M7.4 runtime check: containment mid-execution','check')`);
  autonomy.resetForTests && autonomy.resetForTests();
  const r3 = await running3;
  await query(`DELETE FROM autonomy_stops WHERE scope_type='global'`);
  autonomy.resetForTests && autonomy.resetForTests();

  if (r3.did === 'aborted' && r3.reportedAnything === false) ok('a global STOP aborted the running task');
  else bad('a mid-flight STOP did not abort execution', JSON.stringify(r3));

  // ── 6. REVOKED MID-FLIGHT ───────────────────────────────────────────────
  head('6. losing its identity mid-execution');
  const tokB = await IDENTITY.createEnrollmentToken({ syntheticOnly: false,
      createdBy: await require('./lib/fixture-admin').fixtureAdmin(query), label: 'runtime-b' }, deps);
  const Bres = await (await fetch(`${baseUrl}/api/worker/enroll`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: tokB.token }),
  })).json();
  await LEASES.enqueueTask(
    { taskType: 'synthetic.echo', payload: { delayMs: 2500 }, intentKey: 'rt-revoke' }, deps);
  const c4 = new WorkerClient({ baseUrl, workerId: Bres.workerId, secret: Bres.secret, sleep: fastSleep });
  const running4 = c4.runOnce();
  await realSleep(400);
  await IDENTITY.revokeWorker(Bres.workerId, { reason: 'revoked during the runtime check' }, deps);
  const r4 = await running4;

  if (r4.did === 'aborted' && r4.reportedAnything === false) {
    ok('a revoked worker stops executing and reports nothing');
  } else bad('revocation did not stop the running task', JSON.stringify(r4));

  // ── 7. NO HANDLER IS A KNOWN FAILURE, NOT AN IMPROVISATION ──────────────
  head('7. an allowlisted type with no handler');
  const t5 = await LEASES.enqueueTask({ taskType: 'synthetic.sleep', intentKey: 'rt-nohandler' }, deps);
  const r5 = await mkClient().runOnce();
  if (r5.did === 'reported' && r5.status === 'FAILED') ok('reported FAILED — a known outcome, not a guess');
  else bad('a missing handler was not reported as a failure', JSON.stringify(r5));
  const f5 = await one(`SELECT status, output FROM worker_results WHERE task_id=$1`, [t5.taskId]);
  if (f5 && f5.output && f5.output.failure && f5.output.failure.code === 'no_handler') {
    ok('and the reason is structured in the result, not only in a log');
  } else bad('the failure reason was not recorded', JSON.stringify(f5));

  // ── THE INVARIANT, NOT THE COUNT ──────────────────────────────────────────
  //
  // This asserted `caps.implemented.length === 1`. Adding `synthetic.crash_test` on 2026-11-19
  // broke it — correctly by its own terms, but the property worth protecting was never "there is
  // exactly one handler". It is that `capabilities()` tells the truth about which declared types
  // this build can actually run: the two lists must partition the registry exactly, with no
  // overlap and nothing invented. A hardcoded count tests the author's memory of the build on the
  // day; the partition tests the property, and goes on testing it as handlers are added.
  const caps = EXEC.capabilities();
  const TASK_TYPES = require('../src/lib/worker/task-types');
  const handlerNames = Object.keys(EXEC.HANDLERS).sort();
  const impl = [...caps.implemented].sort();
  const notImpl = [...caps.declaredButNotImplemented].sort();
  const union = [...impl, ...notImpl].sort();
  const registry = [...TASK_TYPES.KNOWN].sort();

  const capProblems = [];
  if (JSON.stringify(impl) !== JSON.stringify(handlerNames)) {
    capProblems.push(`implemented ${JSON.stringify(impl)} != HANDLERS ${JSON.stringify(handlerNames)}`);
  }
  if (JSON.stringify(union) !== JSON.stringify(registry)) {
    capProblems.push(`the two lists do not partition the registry: ${JSON.stringify(union)} vs ${JSON.stringify(registry)}`);
  }
  const bothLists = impl.filter((t) => notImpl.includes(t));
  if (bothLists.length) capProblems.push(`a type is in both lists: ${bothLists.join(', ')}`);
  // Kept as a named case: a declared-but-unimplemented type must exist, or the second list is
  // only ever empty and the distinction this clause exists to check goes untested.
  if (!notImpl.includes('synthetic.sleep')) {
    capProblems.push('synthetic.sleep is declared and unimplemented, and must be reported as such');
  }

  if (!capProblems.length) {
    ok(`the executor is honest about its coverage: ${impl.length} implemented, `
      + `${notImpl.length} declared but not, partitioning all ${registry.length} declared types`);
  } else bad('capabilities() misreports what is implemented', `${capProblems.join('; ')} — ${JSON.stringify(caps)}`);

  // ── 8. DISPATCH IS CLOSED ───────────────────────────────────────────────
  head('8. nothing can make it run arbitrary code');
  for (const t of ['shell.run', '../../etc/passwd', 'synthetic.echo/../x', '']) {
    const r = await EXEC.execute({ taskType: t, payload: {} });
    if (r.verdict === 'FAILED' && ['unknown_task_type', 'no_handler'].includes(r.code)) {
      // refused before anything ran
    } else { bad(`executor accepted task type ${JSON.stringify(t)}`, JSON.stringify(r)); }
  }
  ok('unknown, traversal-shaped and empty type names are all refused before execution');
  const execSrc = LEX.blankCommentsOnly(
    fs.readFileSync(path.join(__dirname, '..', 'src', 'worker-client', 'executor.js'), 'utf8'));
  if (!/require\([^')]*\$\{|require\(\s*[a-zA-Z]/.test(execSrc) && !/\beval\b|new Function|execSync|spawn/.test(execSrc)) {
    ok('the dispatch table is a frozen object: no dynamic require, no eval, no shell');
  } else bad('executor.js contains a dynamic require, eval or shell call');

  // ── 9. BOUNDS ───────────────────────────────────────────────────────────
  head('9. payload and result sizes are bounded on BOTH sides');
  const bigPayload = { blob: 'x'.repeat(20 * 1024) };
  await LEASES.enqueueTask({ taskType: 'synthetic.echo', payload: bigPayload, intentKey: 'rt-big' }, deps);
  const r6 = await mkClient().runOnce();
  if (r6.did === 'reported' && r6.status === 'FAILED') ok('an oversized payload is refused by the handler, and the refusal is reported');
  else bad('an oversized payload was not refused', JSON.stringify(r6));

  // The SERVER's own cap, which must hold against a client that does not check.
  const t7 = await LEASES.enqueueTask({ taskType: 'synthetic.echo', intentKey: 'rt-srvcap' }, deps);
  const held = await LEASES.claimTask({ workerId: W.workerId }, deps);
  const huge = await LEASES.submitResult(
    { workerId: W.workerId, runId: held.runId, status: 'SUCCEEDED', output: { blob: 'y'.repeat(300 * 1024) } }, deps);
  if (!huge.ok && huge.code === 'output_too_large') {
    ok(`the server refuses an oversized result independently (${huge.outputBytes} > ${LEASES.MAX_RESULT_BYTES})`);
    note('the client checking its own output is a statement about the client');
  } else bad('the server accepted an oversized result', JSON.stringify(huge));
  void t7;

  // ── 10. RETRY POLICY ───────────────────────────────────────────────────
  head('10. retries are bounded, jittered, and never re-execute');
  const waits = Array.from({ length: 40 }, () => backoffMs(3, { baseBackoffMs: 500, maxBackoffMs: 30_000 }));
  const cap = Math.min(30_000, 500 * (2 ** 2));
  if (waits.every((w) => w >= 0 && w <= cap)) ok(`backoff stays within its cap (${cap}ms at attempt 3)`);
  else bad('backoff exceeded its cap', `max ${Math.max(...waits)}`);
  if (new Set(waits).size > 20) ok('and is jittered — 40 samples produced many distinct values');
  else bad('backoff is not jittered; workers would retry in lockstep', `${new Set(waits).size} distinct`);

  // A 4xx is a DECISION. Retrying it would just repeat the answer while looking like a network fault.
  let attempts = 0;
  const counting = new WorkerClient({
    baseUrl, workerId: W.workerId, secret: W.secret, sleep: fastSleep,
    fetchImpl: async (...a) => { attempts += 1; return globalThis.fetch(...a); },
  });
  await query(`INSERT INTO autonomy_stops (scope_type, scope_key, reason, set_by)
               VALUES ('capability','worker.execute','M7.4: refusal is not a network fault','check')`);
  autonomy.resetForTests && autonomy.resetForTests();
  attempts = 0;
  const refused = await counting.runOnce();
  await query(`DELETE FROM autonomy_stops WHERE scope_key='worker.execute'`);
  autonomy.resetForTests && autonomy.resetForTests();
  if (refused.did === 'not_claimed' && attempts === 1) ok('a 409 refusal is NOT retried — one request, one answer');
  else bad(`a refusal caused ${attempts} request(s)`, JSON.stringify(refused));

  // ── 11. CRASH / RESTART RECOVERY ───────────────────────────────────────
  head('11. a restarted worker does not re-execute an abandoned task');
  await LEASES.enqueueTask({ taskType: 'synthetic.echo', intentKey: 'rt-crash' }, deps);
  const crashed = await LEASES.claimTask({ workerId: W.workerId }, deps);
  await query(
    `UPDATE agent_runs SET heartbeat_at = NOW() - INTERVAL '10 hours', started_at = NOW() - INTERVAL '10 hours'
      WHERE run_id = $1`, [crashed.runId]);
  await require('../src/lib/office/recovery').reap({ dryRun: false, limit: 50 }, deps);
  await LEASES.reflectAbandonedLeases({}, deps);

  const fresh = await mkClient().runOnce();
  if (fresh.did === 'nothing') {
    ok('a freshly started worker finds nothing to do — the abandoned task is NOT re-offered');
    note('its outcome is unknown, so re-running it is the one thing that must not happen automatically');
  } else bad('a restarted worker was handed an abandoned task', JSON.stringify(fresh));
  const crashState = await one(`SELECT state FROM worker_tasks WHERE intent_key='rt-crash'`);
  if (crashState.state === 'NEEDS_RESOLUTION') ok('and the task sits at NEEDS_RESOLUTION for a human');
  else bad(`the task is ${crashState.state}`);

  // ANTI-VACUITY. "Found nothing" is also what a permanently broken claim returns, and that would
  // make this section pass while the worker was in fact dead. So hand the same client a task it
  // SHOULD take, immediately afterwards.
  await LEASES.enqueueTask({ taskType: 'synthetic.echo', intentKey: 'rt-crash-control' }, deps);
  const after = await mkClient().runOnce();
  if (after.did === 'reported' && after.status === 'SUCCEEDED') {
    ok('control: the very next claimable task IS executed — "nothing to do" was a real answer');
  } else bad('the client could not claim anything at all, so section 11 proved nothing',
    JSON.stringify(after));

  // ── 12. LOGS AND DIAGNOSTICS CARRY NO SECRETS ──────────────────────────
  head('12. nothing secret reaches a log line or the diagnostic');
  const captured = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => { captured.push(String(chunk)); return origWrite(chunk, ...rest); };
  RUNJS.logLine({ at: 'test', secret: W.secret, signature: 'abc', payload: { a: 1 }, output: { b: 2 },
    runId: 'r-1', workerId: W.workerId });
  process.stdout.write = origWrite;
  const line = captured.join('');
  if (!line.includes(W.secret) && !line.includes('abc') && !/payload|output/.test(line)) {
    ok('logLine drops secret, signature, payload and output; keeps runId and workerId');
  } else bad('a log line carried something it should not', line.slice(0, 200));

  const doc = RUNJS.doctor({ WORKER_API_BASE_URL: baseUrl, WORKER_ID: W.workerId });
  if (JSON.stringify(doc).indexOf(W.secret) === -1) ok('the diagnostic contains no secret');
  else bad('doctor() leaked the secret');
  // Now asserts the STATE, not a boolean. The boolean could not distinguish "absent" from
  // "present and macOS refused to release it", which is a real persistent state on macOS 26.4+.
  if (doc.keychainState === 'not_macos' && /not macOS/.test(String(doc.keychainDetail))) {
    ok(`doctor() reports the Keychain state honestly off-darwin: "${doc.keychainState}"`);
  } else bad('doctor() misreported Keychain state', JSON.stringify(doc));
  if (doc.keychainState !== 'missing') {
    ok('and does NOT claim the credential is missing merely because this is not macOS');
  } else bad('doctor() reported "missing" off-darwin, which is the defect this replaced');
  if (doc.inboundListeners === 0) ok('and reports zero inbound listeners');

  for (const fn of ['readSecret', 'writeSecret', 'deleteSecret']) {
    let threw = false;
    try { KEYCHAIN[fn]({ workerId: W.workerId, secret: 'x' }); } catch (_) { threw = true; }
    if (!threw) bad(`keychain.${fn} did NOT refuse off-darwin`, 'a file fallback would exist in production');
  }
  ok('keychain refuses off-darwin for every operation — there is no file fallback to inherit');

  // ── 13. macOS: WHAT WAS AND WAS NOT VERIFIED ───────────────────────────
  head('13. macOS installation — verified by parsing, NOT by running');
  const tpl = fs.readFileSync(
    path.join(__dirname, '..', 'installer', 'macos', 'ai.playnexa.worker.plist.template'), 'utf8');
  for (const [name, re] of [
    ['it is an AGENT with RunAtLoad', /<key>RunAtLoad<\/key>\s*<true\/>/],
    ['KeepAlive is conditional on exit status', /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/],
    ['ThrottleInterval is raised above the default', /<key>ThrottleInterval<\/key>\s*<integer>(\d+)<\/integer>/],
  ]) { if (re.test(tpl)) ok(name); else bad(`plist template: ${name}`); }

  if (!/secret|password|token|-w\s/i.test(tpl.replace(/<!--[\s\S]*?-->/g, ''))) {
    ok('the plist carries NO credential — the Keychain does');
  } else bad('the LaunchAgent template contains something credential-shaped');

  const ctl = fs.readFileSync(path.join(__dirname, '..', 'installer', 'macos', 'workerctl'), 'utf8');
  for (const [name, re] of [
    ['it refuses to run as root', /id -u.*!=.*0|do not run this as root/],
    ['it refuses an admin account', /grep -qx admin/],
    ['uninstall leaves the logs and says revocation is the real control', /REVOKE THE IDENTITY SERVER-SIDE/],
    ['it states plainly that it has not run on macOS', /NOT EXECUTED ON APPLE HARDWARE|NOT TESTED ON macOS/],
  ]) { if (re.test(ctl)) ok(name); else bad(`workerctl: ${name}`); }

  if (!/systemsetup|remotelogin|ARDAgent|screensharing|socketfilterfw|pfctl/i.test(
    ctl.replace(/^#.*$/gm, ''))) {
    ok('and it enables nothing inbound: no SSH, Remote Management, Screen Sharing or firewall change');
  } else bad('workerctl touches an inbound access setting');

  note('');
  note('NOT VERIFIED BY EXECUTION: launchctl bootstrap/kickstart/bootout, plutil -lint, the');
  note('Keychain write, PlistBuddy, and the account checks. This is Linux. They are syntax-checked');
  note('and the rendered plist parses, and that is the whole of the claim.');

  await pool.end();
})()
  .then(() => {
    if (server) server.close();
    console.log();
    if (fail) { console.log(`FAIL  ${fail} worker-runtime invariant(s) do not hold.`); process.exit(1); }
    console.log('PASS  a real worker enrolled, executed synthetic.echo, was cancelled mid-flight,');
    console.log('      stopped on STOP and on revocation, reported nothing when its outcome was');
    console.log('      uncertain, never re-executed an abandoned task, opened no listening socket,');
    console.log('      and leaked no secret to a log or a diagnostic.');
    console.log('      macOS installation is syntax-verified only — NOT run on Apple hardware.');
    process.exit(0);
  })
  .catch((e) => {
    if (server) server.close();
    console.log(`\nINCOMPLETE  ${(e && e.stack) || e}`);
    process.exit(EXIT_NOT_EXECUTED);
  })
  .finally(stopTemp);
