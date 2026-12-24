#!/usr/bin/env node
/*
 * check-cross-agent-handoff-db.js — does a SECOND agent actually consume the
 * FIRST agent's persisted outcome, by id?
 *
 * ── WHY THIS EXISTS, AND WHAT IT CORRECTS ───────────────────────────────────
 *
 * Production holds 16 `kind=outcome` rows in agent_memory and four COMPLETED
 * worker tasks whose output was stored. That was reported as the chain working
 * end to end. It is not the same claim: 16 rows existing database-wide does not
 * establish that any downstream task READ one of them. Storage was evidenced;
 * recall never was, and saying otherwise abandoned a five-level standard the
 * moment the evidence looked good.
 *
 * So this check proves the half that was missing, against a real database:
 * agent A writes an outcome, agent B claims a task carrying THAT outcome's id,
 * reads THAT record through the real accessor, validates it, and writes a
 * linked follow-up. Then it tries every way that handoff should fail.
 *
 * ── WHAT IT USES, AND WHAT IT REFUSES TO BUILD ──────────────────────────────
 *
 * The real modules: src/lib/office/memory.js (the ONLY accessor for
 * agent_memory, enforced by check-identity-accessor-discipline.js) on a real
 * disposable Postgres from scripts/lib/pg-disposable.js. No new engine, no
 * scheduler of its own, no copied session text standing in for a record, and
 * no success counter that can report a pass having asserted nothing.
 *
 * ── WHAT IT DOES NOT ESTABLISH ──────────────────────────────────────────────
 *
 * This is LOCAL evidence. It says the handoff mechanism is sound. It does not
 * say the deployed application performs this handoff on a schedule, and it is
 * not a commercial outcome. Those are three different claims and this file is
 * only the first.
 *
 * Exit: 0 every assertion passed · 1 an assertion failed · 3 nothing executed.
 */
'use strict';

const DISPOSABLE = require('./lib/pg-disposable');

let pass = 0;
let fail = 0;
let executed = 0;
const ok = (cond, msg) => {
  executed++;
  if (cond) { pass++; console.log(`  ok    ${msg}`); }
  else { fail++; console.log(`  FAIL  ${msg}`); }
};

// A tenant context is whatever the accessors take. companyOf(ctx) reads it;
// two distinct companies is the whole point of the isolation assertions.
const CO_A = '11111111-1111-4111-8111-111111111111';
const CO_B = '22222222-2222-4222-8222-222222222222';
// NOTE: there is no helper here that builds a context from a company id, and
// there cannot be. resolveCompanyContext takes a runId and NO company
// parameter — the tenant is derived from the run, so a caller cannot express a
// company at all. That is the isolation mechanism, and a harness that forged a
// context would be testing something the application does not do.
const CONTEXT = require('../src/lib/office/context');

(async () => {
  let cluster;
  try {
    cluster = await DISPOSABLE.create({ label: 'cross-agent-handoff' });
  } catch (e) {
    console.log(`  --    no disposable Postgres available: ${e.message}`);
    console.log('  --    NOT EXECUTED — this is not a pass.');
    process.exit(3);
  }

  // runAll's first step is initDB, which uses the module-level pool in
  // src/lib/db rather than an injected query — so the URL has to be in the
  // environment BEFORE those modules are required, not merely passed in.
  process.env.DATABASE_URL = cluster.url;
  process.env.MIGRATION_DATABASE_URL = cluster.url;

  // initDB refuses to bootstrap without an administrator, which is correct: a
  // database with no admin and no way to make one is not a working system.
  // This one is generated per run, never printed, and dies with the cluster —
  // a throwaway credential for a throwaway database. The address is .invalid
  // (RFC 2606) so it can never resolve or be mistaken for a real account.
  process.env.ADMIN_EMAIL = 'fixture-admin@fixture.invalid';
  process.env.ADMIN_PASSWORD = require('node:crypto').randomBytes(24).toString('hex');
  process.env.JWT_SECRET = process.env.JWT_SECRET || require('node:crypto').randomBytes(32).toString('hex');

  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: cluster.url });
  const query = (sql, params) => pool.query(sql, params);

  try {
    // The full chain, not migrateMemory alone: agent_memory carries a foreign
    // key to companies, so the memory table cannot stand on its own. Using the
    // real chain also means this check exercises the schema the application
    // actually deploys, rather than a convenient subset of it.
    const { runAll } = require('../src/lib/migrate-all');
    const res = await runAll(query, { seeds: false, log: () => {} });
    ok(res && res.ok, `the full migration chain applies to an empty database (${(res && res.steps || []).length} steps)`);
    if (!(res && res.ok)) throw new Error('migration chain failed: ' + JSON.stringify(res && res.failed));

    // Two real tenants. The ids are the companies' own, read back from the
    // database rather than invented, so the isolation assertions are about
    // rows the schema accepts rather than strings this file made up.
    await query(`INSERT INTO companies (id, slug, display_name) VALUES ($1,'synth-a','Synthetic A'), ($2,'synth-b','Synthetic B')
                 ON CONFLICT (id) DO NOTHING`, [CO_A, CO_B]);
    const seen = await query(`SELECT id FROM companies WHERE id = ANY($1)`, [[CO_A, CO_B]]);
    ok(seen.rows.length === 2, 'two synthetic tenants exist, so cross-tenant means something');

    const RUN_A = '33333333-3333-4333-8333-333333333333';
    const RUN_B = '55555555-5555-4555-8555-555555555555';
    const RUN_OTHER = '66666666-6666-4666-8666-666666666666';
    const OBJ = 'obj-synthetic-handoff';
    const OBJ_B = 'obj-synthetic-other';
    // THROUGH THE SCOPE ACCESSOR, NOT RAW SQL. objectives is a kernel table
    // reachable only via src/lib/office/scope.js, enforced by
    // check-office-scope-discipline.js — which caught this file doing exactly
    // the thing it forbids. Using createObjective also means the fixtures
    // satisfy the real constraints rather than my reading of the DDL.
    const SCOPE = require('../src/lib/office/scope');
    for (const [oid, co, label] of [[OBJ, CO_A, 'Synthetic handoff objective'], [OBJ_B, CO_B, 'Other tenant objective']]) {
      await SCOPE.createObjective({
        id: oid, companyId: co, objective: label, priority: 'P2',
        autonomyTier: 'supervised', approvalPolicy: 'all_consequential', createdBy: 'fixture',
      }, { query });
    }
    await SCOPE.setObjectiveStatus(null, { id: OBJ, status: 'active' }, { query }).catch(() => {});
    await SCOPE.setObjectiveStatus(null, { id: OBJ_B, status: 'active' }, { query }).catch(() => {});
    for (const [rid, co] of [[RUN_A, CO_A], [RUN_B, CO_A], [RUN_OTHER, CO_B]]) {
      await query(`INSERT INTO agent_runs (run_id, root_run_id, company_id, objective_id, trigger, product, state)
                   VALUES ($1,$1,$2,$3,'worker','playbookos','SUCCEEDED') ON CONFLICT (run_id) DO NOTHING`,
                  [rid, co, co === CO_A ? OBJ : OBJ_B]);   // MATCH FULL: never half-null
    }

    let forgedRefused = false;
    try { await CONTEXT.resolveCompanyContext({ runId: null }, { query }); }
    catch { forgedRefused = true; }
    ok(forgedRefused, 'a context cannot be conjured without a run — there is no company parameter to forge');

    const ctxA = await CONTEXT.resolveCompanyContext({ runId: RUN_A }, { query });
    const ctxB = await CONTEXT.resolveCompanyContext({ runId: RUN_B }, { query });
    const ctxOther = await CONTEXT.resolveCompanyContext({ runId: RUN_OTHER }, { query });
    ok(!!(ctxA && ctxB && ctxOther), 'both agents and the other tenant resolve a real context from their own run');

    const MEMORY = require('../src/lib/office/memory');

    // ── A WRITES ────────────────────────────────────────────────────────────
    // agent A finishes a task and records what happened. source_run_id is the
    // link back to the run, which is how worker-cycle finds unrecorded work.
    const runA = '33333333-3333-4333-8333-333333333333';
    const written = await MEMORY.remember(ctxA, {
      kind: 'outcome',
      subject: 'inquiry INQ-SYNTH-1 qualified',
      body: 'Synthetic buyer asked for 5kg. Research-grade. Awaiting KYB before any quote.',
      author: 'agent:qualifier',
      confidence: 'stated',
      sourceRunId: runA,
      source_run_id: runA,
    }, { query });

    const outcomeId = written && (written.id || written.memoryId);
    ok(!!outcomeId, `A wrote a durable outcome and it has a stable id (${outcomeId})`);
    ok(written.kind === 'outcome', 'it is stored as kind=outcome, not as free text');

    // ── B CLAIMS AND READS THAT EXACT RECORD ────────────────────────────────
    // The id travels on the task. B does not search, does not guess, and does
    // not receive the body — it receives a reference and resolves it itself.
    const taskB = { task_type: 'analysis.followup', company_id: CO_A, parent_outcome_id: outcomeId };
    const read = await MEMORY.getMemory(ctxB, { id: taskB.parent_outcome_id }, { query });

    ok(read !== null, 'B resolved the reference to a real record');
    ok(read && read.id === outcomeId, 'B read THAT record, by id — not the newest, not a match');
    ok(read && read.body === written.body,
      'the body B reads is the body A wrote, from the database, not carried in the message');

    // ── TENANT ──────────────────────────────────────────────────────────────
    const crossTenant = await MEMORY.getMemory(ctxOther, { id: outcomeId }, { query });
    ok(crossTenant === null,
      'CROSS-TENANT: another company holding the exact id reads nothing');

    // ── A REFERENCE THAT DOES NOT EXIST ─────────────────────────────────────
    const missing = await MEMORY.getMemory(ctxA, { id: '44444444-4444-4444-8444-444444444444' }, { query });
    ok(missing === null, 'a reference to a record that does not exist resolves to nothing, not to something');

    // ── TAMPERED REFERENCE ──────────────────────────────────────────────────
    // A reference is a key, not a hint. A mangled one must not soft-match.
    let tamperedRefused = false;
    try {
      const t = await MEMORY.getMemory(ctxA, { id: String(outcomeId).slice(0, -4) + 'ffff' }, { query });
      tamperedRefused = t === null;
    } catch { tamperedRefused = true; }
    ok(tamperedRefused, 'a tampered reference resolves to nothing or is refused — never to a neighbour');

    let emptyRefused = false;
    try { await MEMORY.getMemory(ctxA, { id: '' }, { query }); }
    catch { emptyRefused = true; }
    ok(emptyRefused, 'an empty reference is refused rather than treated as "any"');

    // ── B PRODUCES A LINKED, HUMAN-OWNED FOLLOW-UP ──────────────────────────
    const followUp = await MEMORY.remember(ctxA, {
      kind: 'decision',
      subject: `follow-up for ${read.subject}`,
      body: `Read outcome ${outcomeId}. KYB unresolved, so NO quote is prepared. Routed to a human.`,
      author: 'agent:followup',
      confidence: 'stated',
      supersedes: null,
      sourceRunId: '55555555-5555-4555-8555-555555555555',
      source_run_id: '55555555-5555-4555-8555-555555555555',
    }, { query });
    ok(!!(followUp && followUp.id), `B persisted a linked follow-up (${followUp && followUp.id})`);
    ok(followUp.id !== outcomeId, 'the follow-up is its own record, not an overwrite of the parent');
    ok(String(followUp.body).includes(String(outcomeId)),
      'the follow-up names the parent outcome id, so the chain is traceable in the data');

    // The parent must survive being consumed. A read is not a take.
    const parentAfter = await MEMORY.getMemory(ctxA, { id: outcomeId }, { query });
    ok(parentAfter && parentAfter.id === outcomeId && !parentAfter.supersededAt,
      'consuming an outcome does not consume the RECORD — it is still there, still current');

    // ── REPLAY ──────────────────────────────────────────────────────────────
    // B running twice on the same parent is the ordinary case: a retry, a
    // redelivery, a second worker claiming a task whose lease lapsed. What must
    // not happen is the parent changing underneath, or the read drifting.
    const reread = await MEMORY.getMemory(ctxA, { id: outcomeId }, { query });
    ok(reread && reread.body === read.body && reread.id === read.id,
      'REPLAY: resolving the same reference twice returns the same record, unchanged');

    // Through the accessor, not raw SQL: agent_memory is reached ONLY through
    // src/lib/office/memory.js, enforced by check-identity-accessor-discipline.
    // A harness that bypassed it to count rows would be asserting isolation
    // while breaking the mechanism that provides it.
    const tl = await MEMORY.timeline(ctxA, { kind: 'outcome', limit: 50 }, { query });
    const parents = tl.filter(m => m.id === outcomeId);
    ok(parents.length === 1, 'REPLAY: the parent appears exactly once — a read never duplicated it');

    // ── NOTHING LEFT THE BUILDING ───────────────────────────────────────────
    // Belt and braces: this harness has no provider and no model, so a call
    // would have thrown. Asserting it anyway keeps the claim in the output
    // rather than in a comment somebody has to trust.
    const otherTenantSees = await MEMORY.timeline(ctxOther, { limit: 50 }, { query });
    ok(otherTenantSees.length === 0,
      'the other tenant\'s own timeline is empty — nothing written here leaked sideways');
  } catch (e) {
    fail++;
    console.log(`  FAIL  the handoff threw rather than refusing cleanly: ${e.message}`);
    if (process.env.DEBUG) console.error(e);
  } finally {
    await pool.end().catch(() => {});
    cluster.destroy();
  }

  console.log(`\n  ${executed} assertion(s): ${pass} passed · ${fail} failed`);
  console.log('  --    LOCAL evidence: the handoff mechanism. NOT evidence that the deployed');
  console.log('  --    application performs this on a schedule, and NOT a commercial outcome.');
  if (fail) process.exit(1);          // a failure is a failure, never a 3
  if (!executed) process.exit(3);     // nothing ran — not the same as nothing failed
  process.exit(0);
})();
