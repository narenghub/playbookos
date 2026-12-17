#!/usr/bin/env node
// ── K5/K6 + G + H + I + J: THE GOVERNED VERTICAL SLICE ──────────────────────
//
//   scripts/check-office-governed-ai-db.js → exit 0 = the governed chain holds
//
// CEO objective → Executive Agent → governed run → bounded AI → usage/cost evidence →
// RFQ identity authority → blocking approval → outcome → provenance.
//
// ── THE FOUR CLAIMS MOST WORTH DISBELIEVING ─────────────────────────────────
//
// 1. UNKNOWN COST IS NOT ZERO, at every layer. Fixing costOf() alone would have moved the lie
//    down a level: office_cost_ledger.cost_usd was NOT NULL, so an unmeasurable call could only
//    be filed as $0.00. Proven here at the function, the row, the daily total and the provenance.
//
// 2. THE AI CANNOT CHANGE CHEMICAL IDENTITY. The prompt instructs the model not to invent figures;
//    an instruction is not a control. A model that writes a different CAS into the prose has
//    changed the identity of a message to three suppliers — the 21 July failure — and every
//    upstream guard would still pass. The generated text is contained, and the STALE FILED CAS is
//    refused BY NAME.
//
// 3. APPROVAL BLOCKS BEFORE THE ACTION. The pre-existing queue sends and then enqueues. Here
//    release() is the only route to the payload, it refuses anything not approved, and the payload
//    is immutable so what a human read is what executes.
//
// 4. AN UNACCOUNTED AI CALL YIELDS NO USABLE TEXT. If cost evidence cannot be persisted the output
//    is withheld, because an unaccounted call whose text is still usable is a call outside the
//    budget, and a budget with a bypass is not a budget.
//
// No real provider is contacted: global fetch is stubbed so the never-responds and no-usage cases
// are reachable at all. Fixtures are deleted by explicit id; the post-condition is "my fixtures
// are gone", never "the table is empty".
'use strict';

const { pgBin, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => {
  fail++; console.log(`  FAIL  ${m}`);
  if (d) console.log(String(d).split('\n').map((l) => `          ${l}`).join('\n'));
};
const note = (m) => console.log(`  --    ${m}`);

const findInitdb = pgBin;
let temp = null;
function startTemp() {
  const dir = findInitdb();
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/office-k56-');
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, PGPORT: '55990' };
  const asPostgres = process.getuid && process.getuid() === 0;
  const run = (cmd) => execFileSync('sh', ['-c', asPostgres ? `su postgres -c ${JSON.stringify(cmd)}` : cmd],
    { env, stdio: 'pipe' });
  try {
    if (asPostgres) execFileSync('chown', ['-R', 'postgres', base]);
    run(`PATH=${dir}:$PATH initdb -D ${base}/data ${INITDB_FLAGS}`);
    run(`PATH=${dir}:$PATH pg_ctl -D ${base}/data -l ${base}/pg.log -o '-k ${base} -p 55990 -c listen_addresses=' start -w`);
  } catch (e) { return null; }
  temp = { base, dir, asPostgres };
  return `postgresql://postgres@localhost/postgres?host=${base}&port=55990&sslmode=disable`;
}
function stopTemp() {
  if (!temp) return;
  const env = { ...process.env, PATH: `${temp.dir}:${process.env.PATH}` };
  try {
    execFileSync('sh', ['-c', temp.asPostgres
      ? `su postgres -c "PATH=${temp.dir}:\\$PATH pg_ctl -D ${temp.base}/data -m immediate stop"`
      : `PATH=${temp.dir}:$PATH pg_ctl -D ${temp.base}/data -m immediate stop`], { env, stdio: 'pipe' });
  } catch (_) {}
  try { fs.rmSync(temp.base, { recursive: true, force: true }); } catch (_) {}
}

const url = process.env.OFFICE_PG_URL || startTemp();
if (!url) {
  console.log('  skip  no Postgres available (set OFFICE_PG_URL or install initdb)');
  console.log('SKIP  governed-AI slice not executed against a server — this check needs one');
  process.exit(EXIT_NOT_EXECUTED);
}
process.env.DATABASE_URL = url;
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'PLACEHOLDER-test-key';

// ── THE PROVIDER STUB ───────────────────────────────────────────────────────
const realFetch = globalThis.fetch;
let mode = 'normal';
let lastBody = null;
// Counts PROVIDER INVOCATIONS. Required by the gate-contamination rule: a refusal case must prove
// not only that the intended gate refused, but that the downstream one was never reached. Without
// a counter, "stopped before the provider" is an assertion about code I read, not about what ran.
let providerCalls = 0;
function okResp(text, usage) {
  return {
    ok: true, status: 200,
    json: async () => ({ content: [{ type: 'text', text }], usage }),
    text: async () => '',
  };
}
globalThis.fetch = async (u, opts) => {
  providerCalls += 1;
  lastBody = opts && opts.body ? JSON.parse(opts.body) : null;
  if (mode === 'hang') {
    // Never resolves on its own. Rejects only when the AbortController fires, which is the
    // behaviour under test.
    return new Promise((_resolve, reject) => {
      if (opts && opts.signal) {
        opts.signal.addEventListener('abort', () => {
          const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
        });
      }
    });
  }
  if (mode === 'no-usage') return okResp('Dear supplier, we would like to request a quotation.', null);
  if (mode === 'http-500') return { ok: false, status: 500, text: async () => 'upstream exploded' };
  if (mode === 'wrong-cas') return okResp('Please quote on this material, CAS 36282-47-0, 25kg.', { input_tokens: 100, output_tokens: 50 });
  if (mode === 'invents-cas') return okResp('Please quote CAS 50-78-2 for this material.', { input_tokens: 100, output_tokens: 50 });
  return okResp('Dear supplier,\n\nAbiozen is sourcing this molecule for its US customers.\n\nPalash Das', { input_tokens: 1000, output_tokens: 500 });
};

(async () => {
  const { Pool } = require('pg');
  const P = new Pool({ connectionString: url, ssl: false });
  const q = (t, p) => P.query(t, p);
  const deps = { query: q };

  const ids = { companies: [], objectives: [], runs: [], approvals: [], users: [] };
  const { migrateRuns } = require('../src/lib/runs');
  const { migrateOffice } = require('../src/lib/office/schema');
  const llm = require('../src/lib/llm');
  const scope = require('../src/lib/office/scope');
  const ai = require('../src/lib/office/ai');
  const approval = require('../src/lib/office/approval');
  const budget = require('../src/lib/office/budget');
  const rfq = require('../src/lib/office/procurement-rfq');
  const { beginObjectiveRun } = require('../src/lib/office/run');
  const { ledger } = require('../src/lib/run-ledger');

  try {
    await migrateRuns(q);
    await migrateOffice(q);
    // release() now revalidates any standing-policy authorization before the claim, which reads
    // office_autonomy_policies and office_autonomy_policy_events. Absent, that read fails closed
    // and EVERY release refuses — which is how this harness first reported 'the mailer was called
    // 0 times'. The harness must model the schema the chokepoint actually reads.
    await require('../src/lib/office/autonomy-policy').migrateAutonomyPolicy({ query: q });
    await require('../src/lib/autonomy').migrateAutonomy(q);
    ok('schema applied (runs + office + autonomy)');

    // ══ SETUP: a CEO objective and a governed run ═══════════════════════════
    const A = `k56-co-${crypto.randomUUID()}`;
    await q(`INSERT INTO companies (id, slug, display_name) VALUES ($1,$1,$1)`, [A]);
    ids.companies.push(A);
    const B = `k56-cob-${crypto.randomUUID()}`;
    await q(`INSERT INTO companies (id, slug, display_name) VALUES ($1,$1,$1)`, [B]);
    ids.companies.push(B);

    const OA = `k56-obj-${crypto.randomUUID()}`;
    const created = await scope.createObjective({
      id: OA, companyId: A, objective: 'Source Tramadol Hydrochloride for US customers',
      priority: 'P1', kpiMetric: 'suppliers_quoted', kpiTarget: 3, deadline: '2026-12-31',
      budgetUsd: 100, autonomyTier: 'supervised', approvalPolicy: 'all_consequential',
      createdBy: 'ceo',
    }, deps);
    ids.objectives.push(OA);
    const ctxA0 = Object.freeze({ companyId: A, objectiveId: OA, runId: null });
    await scope.setObjectiveStatus(ctxA0, { id: OA, status: 'active' }, deps);
    ok(`CEO objective created and activated (${created.company_id === A ? 'company fixed' : 'WRONG COMPANY'})`);

    const started = await beginObjectiveRun({
      objectiveId: OA, trigger: 'office', workflow: rfq.WORKFLOW, agent: rfq.AGENT,
      maxRuntimeMinutes: 15,
    }, deps);
    if (!started.runId) { bad('could not begin a governed run', JSON.stringify(started)); throw new Error('setup'); }
    ids.runs.push(started.runId);
    const ctx = started.context;
    const L = ledger({ query: q, onDurabilityFailure: () => {} });
    await L.startRun(ctx.runId);
    ok('governed run opened against the objective, company derived from it');

    // `users` must exist and hold an ACTIVE signatory before the first render: the RFQ signature
    // is resolved from it, so without this every render below refuses with no_active_signatory.
    // Same lesson as rfq_requests further down — a fixture table created after the first call that
    // reads it makes an unrelated failure look like the behaviour under test.
    await q(`CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL,
             name TEXT NOT NULL, role TEXT NOT NULL, is_active INTEGER DEFAULT 1,
             created_at TEXT DEFAULT NOW())`);
    await q(`INSERT INTO users (id, email, name, role, is_active)
             VALUES ('sig-default','dir@fixture.invalid','Fixture Director','procurement_director',1)
             ON CONFLICT (id) DO NOTHING`);
    ids.users.push('sig-default');

    // ── THE AUTHORIZATION STORE, AND THE DEFAULT AUTHORIZED PRINCIPAL ───────
    //
    // Added 2026-12-05 with the owner's Option B policy. The signatory is no longer resolved from a
    // ROLE — a procurement_director is not a signatory and a platform super_admin is not an
    // authorization — so this harness needs a real authorization row or every case below measures
    // `config_unavailable` instead of the behaviour it is about.
    //
    // `sig-default` above keeps its procurement_director role deliberately: several assertions
    // further down are that a role holder does NOT displace the authorized principal, and that
    // needs a role holder to exist.
    for (const stmt of require('../src/lib/office/signatory-schema').DDL) await q(stmt);
    await q(`INSERT INTO users (id, email, name, role, is_active)
             VALUES ('sig-principal','principal@fixture.invalid','Fixture Principal','super_admin',1)
             ON CONFLICT (id) DO NOTHING`);
    ids.users.push('sig-principal');
    await q(`INSERT INTO company_signatories
               (id, company_id, user_id, signature_name, signature_title, signature_email,
                authorized_email_domain, authorized_by)
             VALUES ('csig-default', $1, 'sig-principal', 'Fixture Principal', 'Director',
                     'principal@fixture.invalid', 'fixture.invalid', 'governed-ai-check')
             ON CONFLICT (id) DO NOTHING`, [A]);

    // ══ C4: CAPABILITY ALIASES, NO PROVIDER SHAPES LEAKING ══════════════════
    mode = 'normal';
    let r = await ai.governedCall(ctx, { capability: 'fast', prompt: 'hello', maxTokens: 50,
      agent: 'test-agent', workflow: 'test-wf' }, deps);
    if (!r.ok) bad(`a normal governed call failed: ${r.error}`);
    else ok('C4 a governed call succeeds through the capability alias');
    if (lastBody && lastBody.model !== llm.MODEL_ALIASES.fast) {
      bad(`the alias did not resolve on the wire (sent "${lastBody && lastBody.model}")`);
    } else ok(`C4 "fast" resolved to the literal pin on the wire (${llm.MODEL_ALIASES.fast})`);
    if (r.model !== llm.MODEL_ALIASES.fast) bad('the literal model id is not returned — a past decision would be inexplicable');
    else ok('C4 the literal model id comes back in the result, so a past decision stays explicable');
    if (r.usage && ('input_tokens' in r.usage || 'output_tokens' in r.usage)) {
      bad('provider wire field names LEAKED into the kernel result (input_tokens/output_tokens)');
    } else if (!r.usage || r.usage.inputTokens !== 1000) {
      bad(`usage was not normalized to kernel field names: ${JSON.stringify(r.usage)}`);
    } else ok('C4 usage is normalized to { inputTokens, outputTokens } — no provider shape leaks');
    if (r.provider !== 'anthropic') bad('the provider is not reported');
    else ok('C4 the selected provider is reported, not assumed');

    // ══ C3: FULL ATTRIBUTION, PERSISTED ════════════════════════════════════
    const costRow = (await q(
      `SELECT company_id, run_id, objective_id, provider, model, agent, workflow,
              tokens_input, tokens_output, cost_usd, cost_known
         FROM office_cost_ledger WHERE id = $1`, [r.cost_row_id]
    )).rows[0];
    if (!costRow) bad('C3 no cost row was persisted for a successful governed call');
    else {
      const missing = [];
      if (costRow.company_id !== A) missing.push('company');
      if (costRow.objective_id !== OA) missing.push('objective');
      if (costRow.run_id !== ctx.runId) missing.push('run');
      if (costRow.workflow !== 'test-wf') missing.push('workflow');
      if (costRow.agent !== 'test-agent') missing.push('agent');
      if (costRow.provider !== 'anthropic') missing.push('provider');
      if (!costRow.model) missing.push('model');
      if (costRow.tokens_input !== 1000 || costRow.tokens_output !== 500) missing.push('usage');
      if (costRow.cost_known !== true) missing.push('cost_known');
      if (missing.length) bad(`C3 attribution incomplete: ${missing.join(', ')}`, JSON.stringify(costRow));
      else ok('C3 every ruled dimension is persisted: company, objective, run, workflow, agent, provider, model, usage, cost');
    }

    // ══ C1: UNKNOWN COST IS NOT ZERO — AT EVERY LAYER ══════════════════════
    // (a) the function
    const u = llm.costOf(null, 'claude-haiku-4-5-20251001');
    if (u.costUsd !== null || u.costKnown !== false) bad('C1 costOf(null) is not UNKNOWN', JSON.stringify(u));
    else ok('C1 (function) absent usage → costUsd null, costKnown false');
    const z = llm.costOf({ input_tokens: 0, output_tokens: 0 }, 'claude-haiku-4-5-20251001');
    if (z.costUsd !== 0 || z.costKnown !== true) bad('C1 a REAL zero is not reported as known-zero');
    else ok('C1 a real zero stays distinguishable from an unknown');

    // (b) the governed call and the row
    mode = 'no-usage';
    const un = await ai.governedCall(ctx, { capability: 'fast', prompt: 'x', maxTokens: 50,
      agent: 'test-agent', workflow: 'unknown-wf' }, deps);
    if (!un.ok) bad(`C1 a successful call with no usage was treated as a failure: ${un.error}`);
    else if (un.costKnown !== false || un.costUsd !== null) bad(`C1 unknown cost leaked as a number: ${JSON.stringify({ c: un.costUsd, k: un.costKnown })}`);
    else ok('C1 (call) a successful response with no usage returns cost UNKNOWN, never 0');
    const unRow = (await q(`SELECT cost_usd, cost_known FROM office_cost_ledger WHERE id=$1`, [un.cost_row_id])).rows[0];
    if (!unRow) bad('C1 the unmeasured call was not recorded at all — it would be invisible to a budget');
    else if (unRow.cost_known !== false || unRow.cost_usd !== null) bad(`C1 (row) unknown stored as ${JSON.stringify(unRow)}`);
    else ok('C1 (row) the unmeasured call is STORED as unknown — cost_usd NULL, cost_known false');

    // (c) the daily total
    const spend = await scope.spendToday(ctx, deps);
    if (Number(spend.unknown_calls) < 1) bad('C1 (total) spendToday does not count unmeasured calls');
    else if (Number(spend.usd) <= 0) bad('C1 (total) measured spend disappeared');
    else ok(`C1 (total) spendToday separates measured $${Number(spend.usd).toFixed(6)} from ${spend.unknown_calls} unmeasured call(s)`);

    // (d) the database refuses an incoherent pair
    let e = null;
    try {
      await q(`INSERT INTO office_cost_ledger (company_id, run_id, provider, model, cost_usd, cost_known)
               VALUES ($1,$2,'anthropic','m',NULL,TRUE)`, [A, ctx.runId]);
    } catch (err) { e = err; }
    if (!e) bad('C1 a row claiming a KNOWN cost with no cost was accepted');
    else ok(`C1 (constraint) the database refuses "known cost" with no cost (${e.code})`);
    e = null;
    try {
      await q(`INSERT INTO office_cost_ledger (company_id, run_id, provider, model, cost_usd, cost_known)
               VALUES ($1,$2,'anthropic','m',1.5,FALSE)`, [A, ctx.runId]);
    } catch (err) { e = err; }
    if (!e) bad('C1 a row carrying a cost while claiming not to know it was accepted');
    else ok('C1 (constraint) the database refuses a cost that claims to be unknown');

    // (e) recordCost refuses an implicit costKnown
    e = null;
    try { await scope.recordCost(ctx, { runId: ctx.runId, provider: 'anthropic', model: 'm', costUsd: 1 }, deps); }
    catch (err) { e = err; }
    if (!e) bad('C1 recordCost accepted a call with no explicit costKnown — a forgotten cost would file as free');
    else ok('C1 recordCost requires an EXPLICIT costKnown rather than inferring it');

    // ══ C2: BOUNDED INVOCATION ═════════════════════════════════════════════
    note('C2: the stubbed provider never responds; only the AbortController can end the call');
    mode = 'hang';
    const t0 = Date.now();
    const hung = await ai.governedCall(ctx, { capability: 'fast', prompt: 'x', maxTokens: 50,
      timeoutMs: 1500, agent: 'test-agent', workflow: 'timeout-wf' }, deps);
    const elapsed = Date.now() - t0;
    if (hung.ok) bad('C2 a never-responding provider produced a successful result');
    else if (!hung.timedOut) bad(`C2 the failure was not reported as a timeout: ${hung.error}`);
    else if (elapsed > 6000) bad(`C2 the abort took ${elapsed}ms — not bounded by the 1500ms ceiling`);
    else ok(`C2 a never-responding provider aborts in ${elapsed}ms (bound 1500ms)`);
    if (hung.costKnown !== false) bad('C2 a timed-out call claims a KNOWN cost — tokens may have been consumed');
    else ok('C2 a timed-out call records cost as UNKNOWN, not zero');
    if (hung.text !== null) bad('C2 a timed-out call returned text');
    else ok('C2 no text is returned from an absent provider result');
    const hungRow = (await q(
      `SELECT cost_known FROM office_cost_ledger WHERE run_id=$1 AND workflow='timeout-wf'`, [ctx.runId]
    )).rows[0];
    if (!hungRow) bad('C2 the timed-out call left NO durable evidence');
    else ok('C2 the timeout is durable evidence in the cost ledger, not just a log line');

    // No consequential downstream action from an absent provider result.
    const approvedMol = {
      molecule_name: 'Tramadol Hydrochloride', cas_number: '36282-47-0',
      target_quantity: '25kg', target_purity: '99%', gmp_required: 0,
      __approvedByDecision: 'decision-fixture-1',
    };
    const supplier = { id: 'sup-1', name: 'Laurus Labs', contact_name: 'Dr Rao', contact_email: 'x@example.invalid' };
    const timedOutRender = await rfq.renderGovernedRFQ(ctx, { approvedMol, supplier, rfqId: 'rfq-1' }, deps);
    if (timedOutRender.ok || timedOutRender.body !== null) bad('C2 a sendable RFQ was produced from a timed-out AI call');
    else ok(`C2 no consequential artefact is produced from an absent provider result (${timedOutRender.refusal})`);

    // Normal response → no regression.
    mode = 'normal';
    const normal = await ai.governedCall(ctx, { capability: 'fast', prompt: 'x', maxTokens: 50 }, deps);
    if (!normal.ok || !normal.text) bad('C2 a normal response regressed after adding the timeout');
    else ok('C2 a normal response still succeeds — the timeout is not a regression');
    const bounded = llm.boundedTimeout;
    if (bounded(0) !== llm.DEFAULT_LLM_TIMEOUT_MS || bounded(Infinity) !== llm.DEFAULT_LLM_TIMEOUT_MS) {
      bad('C2 "unbounded" is expressible — 0 or Infinity did not resolve to the default');
    } else ok('C2 unbounded is not expressible: 0, negative and Infinity all resolve to the default bound');

    // ══ C3 FAIL-CLOSED: NO ACCOUNTING, NO TEXT ═════════════════════════════
    const brokenDeps = { query: async (t, p) => {
      if (/INSERT INTO office_cost_ledger/.test(t)) throw new Error('simulated accounting outage');
      return q(t, p);
    } };
    const unaccounted = await ai.governedCall(ctx, { capability: 'fast', prompt: 'x', maxTokens: 50 }, brokenDeps);
    if (unaccounted.ok) bad('C3 an unaccounted AI call reported success');
    else if (unaccounted.accounted !== false) bad('C3 the accounting failure was not flagged');
    else if (unaccounted.text !== null) bad('C3 TEXT WAS RETURNED for a call that could not be accounted — a budget bypass');
    else ok('C3 an AI call whose cost cannot be persisted withholds its text and reports accounted:false');

    // ══ G: THE AI MAY NOT CHANGE CHEMICAL IDENTITY ═════════════════════════
    mode = 'normal';
    const good = await rfq.renderGovernedRFQ(ctx, { approvedMol, supplier, rfqId: 'rfq-1' }, deps);
    if (!good.ok) bad(`G a compliant generation was refused: ${good.refusal} ${good.detail || ''}`);
    else if (good.subject !== 'RFQ — Tramadol Hydrochloride (36282-47-0) — Abiozen LLC') {
      bad(`G the subject was not built from approved facts: ${good.subject}`);
    } else ok('G a compliant RFQ renders, with the subject built from APPROVED facts');

    // The 21 July failure: the model echoes the stale FILED CAS.
    mode = 'wrong-cas';
    const stale = await rfq.renderGovernedRFQ(ctx, {
      approvedMol: { ...approvedMol, cas_number: '27203-92-5' }, supplier, rfqId: 'rfq-1',
      filedCas: '36282-47-0',
    }, deps);
    if (stale.ok) bad('G the model inserted the stale FILED CAS and the RFQ was still sendable');
    else if (stale.refusal !== 'ai_contradicted_approved_identity') bad(`G refused for the wrong reason: ${stale.refusal}`);
    else if (!/FILED CAS/.test(stale.detail)) bad(`G the refusal does not name the stale filed CAS: ${stale.detail}`);
    else ok('G the stale FILED CAS in generated prose is refused BY NAME (the 21 July failure mode)');

    // K7 LIFECYCLE: the refusal must reach a human, not vanish into a return value. A model that
    // attempted to state a refused chemical identity is exactly what somebody has to see.
    if (!stale.exception_id) bad('H/K7 the identity refusal was NOT queued — nobody would learn the model tried');
    else {
      const exRow = (await q(
        `SELECT company_id, objective_id, run_id, source, severity, status, sla_hours, reason, created_at
           FROM office_exceptions WHERE id = $1`, [stale.exception_id]
      )).rows[0];
      if (!exRow) bad('H/K7 the exception id was returned but no row exists');
      else {
        const gaps = [];
        if (exRow.company_id !== A) gaps.push('company');
        if (exRow.objective_id !== OA) gaps.push('objective');
        if (exRow.run_id !== ctx.runId) gaps.push('run');
        if (!exRow.reason) gaps.push('reason');
        if (exRow.severity !== 'critical') gaps.push('severity');
        if (exRow.status !== 'open') gaps.push('status');
        if (!exRow.sla_hours) gaps.push('sla');
        if (!exRow.created_at) gaps.push('age');
        if (gaps.length) bad(`H/K7 the exception is missing ruled fields: ${gaps.join(', ')}`);
        else ok('H/K7 the identity refusal is queued as a CRITICAL exception with company, objective, run, reason, severity, status, SLA and age');
      }
      // Acknowledgment and resolution complete the lifecycle.
      const listed = await scope.listOpenExceptions(ctx, deps);
      const mineEx = listed.find((x) => x.id === stale.exception_id);
      if (!mineEx) bad('H/K7 the exception is not in the open queue');
      else if (typeof mineEx.age_hours !== 'number' && mineEx.age_hours === undefined) bad('H/K7 the queue does not expose age');
      else ok('H/K7 the exception appears in the company-scoped open queue with an age');
      const resolved = await scope.resolveException(ctx, { id: stale.exception_id,
        resolvedBy: 'naresh', resolution: 'reviewed: model output refused correctly, no send occurred' }, deps);
      if (!resolved || resolved.status !== 'resolved') bad('H/K7 the exception could not be resolved');
      else ok('H/K7 the exception can be resolved by a human, closing the lifecycle');
      const stillOpen = (await scope.listOpenExceptions(ctx, deps)).some((x) => x.id === stale.exception_id);
      if (stillOpen) bad('H/K7 a resolved exception is still in the open queue');
      else ok('H/K7 a resolved exception leaves the open queue');
    }

    // A CAS the model invented from nowhere.
    mode = 'invents-cas';
    const invented = await rfq.renderGovernedRFQ(ctx, { approvedMol, supplier, rfqId: 'rfq-1' }, deps);
    if (invented.ok) bad('G the model invented a CAS and the RFQ was still sendable');
    else ok(`G an invented CAS in generated prose is refused (${invented.refusal})`);

    // No CAS approved → the model may not supply one.
    const noCas = await rfq.renderGovernedRFQ(ctx, {
      approvedMol: { ...approvedMol, cas_number: null }, supplier, rfqId: 'rfq-1',
    }, deps);
    if (noCas.ok) bad('G the model supplied a CAS the identity decision declined to approve');
    else ok('G when NO CAS was approved, a CAS in the prose is refused');

    // Unapproved identity facts cannot be rendered at all.
    const unapproved = await rfq.renderGovernedRFQ(ctx, {
      approvedMol: { molecule_name: 'X', cas_number: '1' }, supplier, rfqId: 'rfq-1',
    }, deps);
    if (unapproved.ok) bad('G raw RFQ fields were rendered without an identity decision');
    else ok(`G identity facts without an approval decision cannot be rendered (${unapproved.refusal})`);

    // The containment function itself, directly — pure and exhaustively checkable.
    if (rfq.identityContainment('no numbers here', { approvedCas: '36282-47-0' }) !== null) bad('G prose with no CAS was refused');
    else ok('G prose containing no registry number is permitted');
    if (rfq.identityContainment('CAS 36282-47-0 confirmed', { approvedCas: '36282-47-0' }) !== null) bad('G the APPROVED CAS was refused');
    else ok('G the approved CAS is permitted in the prose');

    // ══ H: APPROVAL BLOCKS BEFORE THE ACTION ═══════════════════════════════
    mode = 'normal';
    const prepared = await approval.prepare(ctx, {
      actionKind: 'send_rfq_email',
      actionPayload: { subject: good.subject, body: good.body, supplier_id: supplier.id },
      reason: 'supervised autonomy tier: a supplier email requires human approval',
      ownerUserId: 'palash',
    }, deps);
    ids.approvals.push(prepared.approvalId);
    if (prepared.status !== 'pending') bad(`H a prepared action is not pending: ${prepared.status}`);
    else ok('H prepare() records the action as pending and performs nothing');

    // consequential:false ISOLATES the ordering assertions. This run deliberately carries
    // unmeasured AI calls from the C1 section, so the fail-closed cost gate would refuse first and
    // mask whether approval ordering works at all. The gate itself — and that it DEFAULTS to
    // strict — is proven in §9 below on this same run.
    const mech = { consequential: false };
    let rel = await approval.release(ctx, { approvalId: prepared.approvalId, releasedBy: 'agent', ...mech }, deps);
    if (rel.released) bad('H a PENDING approval was released — approval does not block the action');
    else if (rel.reason !== 'not_approved') bad(`H refused for the wrong reason: ${rel.reason}`);
    else ok('H release() refuses a pending approval — the action cannot happen first');

    // The payload a human read must be the payload that executes.
    e = null;
    try {
      await q(`UPDATE office_approvals SET action_payload = $2::jsonb WHERE id = $1`,
        [prepared.approvalId, JSON.stringify({ subject: 'substituted', body: 'different email' })]);
    } catch (err) { e = err; }
    if (!e) bad('H the approval payload was SUBSTITUTED after creation — what was approved is not what releases');
    else ok(`H the approval payload is immutable after creation (${e.code})`);
    e = null;
    try { await q(`UPDATE office_approvals SET action_kind = 'send_payment' WHERE id = $1`, [prepared.approvalId]); }
    catch (err) { e = err; }
    if (!e) bad('H action_kind was changed — approving a draft would become permission to pay');
    else ok('H action_kind is immutable: approving one action is not approving another');

    // A human decides, company-scoped.
    const ctxB = Object.freeze({ companyId: B, objectiveId: null, runId: null });
    if (await scope.decideApproval(ctxB, { id: prepared.approvalId, decision: 'approved', resolvedBy: 'intruder' }, deps)) {
      bad('H company B approved company A action');
    } else ok('H company B cannot approve company A action');

    const decided = await scope.decideApproval(ctx, { id: prepared.approvalId, decision: 'approved', resolvedBy: 'naresh' }, deps);
    if (!decided || decided.status !== 'approved') bad('H the human approval did not take');
    else ok('H a human approves, scoped to their own company');

    if ((await approval.release(ctxB, { approvalId: prepared.approvalId, releasedBy: 'intruder', ...mech }, deps)).released) {
      bad('H company B released company A approved action');
    } else ok('H company B cannot release company A approved action');

    rel = await approval.release(ctx, { approvalId: prepared.approvalId, releasedBy: 'agent', ...mech }, deps);
    if (!rel.released) bad(`H an approved action could not be released: ${rel.reason}`);
    else if (rel.actionPayload.body !== good.body) bad('H the released payload is not the approved one');
    else ok('H release() returns the APPROVED payload, and only after approval');

    const again = await approval.release(ctx, { approvalId: prepared.approvalId, releasedBy: 'agent', ...mech }, deps);
    if (again.released) bad('H the same approval released TWICE — one human decision authorised two sends');
    else ok(`H a second release of the same approval is refused (${again.reason})`);

    // ══ I: THE BUDGET MECHANISM (built, not activated) ══════════════════════
    if (budget.tierFor(0) !== 'ok' || budget.tierFor(0.5) !== 'informational'
        || budget.tierFor(0.75) !== 'warning' || budget.tierFor(0.9) !== 'critical'
        || budget.tierFor(1.0) !== 'exceeded') {
      bad('I the 50/75/90/100 thresholds are wrong');
    } else ok('I thresholds: 50% informational, 75% warning, 90% critical, 100% exceeded');

    const assessed = await budget.assess(ctx, {}, deps);
    if (assessed.capUsd !== 100) bad('I the daily cap is not $100');
    else if (assessed.unknownCalls < 1) bad('I unmeasured calls are not surfaced in the assessment');
    else if (assessed.confident !== false) bad('I the assessment claims confidence despite unmeasured calls');
    else if (!assessed.lowerBound) bad('I measured spend is not labelled a lower bound');
    else ok(`I with ${assessed.unknownCalls} unmeasured call(s) the assessment is NOT confident and spend is a LOWER BOUND`);
    if (assessed.tier === assessed.measuredTier) {
      bad('I unmeasured spend did not raise the tier — it would be treated as free');
    } else ok(`I unmeasured spend RAISES the tier (${assessed.measuredTier} → ${assessed.tier}) without inventing a dollar figure`);

    for (const criticality of budget.NEVER_REFUSED) {
      const en = await budget.enforce(ctx, { criticality, capUsd: 0.000001 }, deps);
      if (!en.allow) bad(`I ${criticality} work was refused by the budget — an accounting limit became an outage`);
    }
    ok(`I ${budget.NEVER_REFUSED.join(', ')} work is never refused by a spend limit`);

    const over = await budget.enforce(ctx, { criticality: 'routine', capUsd: 0.000001 }, deps);
    if (over.allow) bad('I routine autonomous AI was permitted over the cap');
    else ok('I routine autonomous AI is refused at 100% of the cap');

    const strict = await budget.enforce(ctx, { criticality: 'routine', capUsd: 1e9, refuseOnUnmeasured: true }, deps);
    if (strict.allow) bad('I refuseOnUnmeasured did not refuse despite unmeasured calls');
    else ok('I refuseOnUnmeasured refuses when spend cannot be PROVEN under the cap (knob, default off)');
    const lenient = await budget.enforce(ctx, { criticality: 'routine', capUsd: 1e9 }, deps);
    if (!lenient.allow) bad('I the default policy refused on unmeasured spend without being asked to');
    else ok('I by default unmeasured spend raises the tier but does not refuse — activation is yours');

    // ══ J: PROVENANCE ═════════════════════════════════════════════════════
    const outcomeId = `oc-${ctx.runId}`;
    await scope.recordOutcome(ctx, { id: outcomeId, runId: ctx.runId, outcome: 'achieved',
      businessEffect: 'RFQ released to supplier', effectRef: `supplier_outreach_log:${supplier.id}` }, deps);
    await L.finish(ctx.runId, { state: 'SUCCEEDED' });

    const prov = await scope.provenance(ctx, ctx.runId, deps);
    if (!prov) bad('J provenance returned nothing for a governed run');
    else {
      const answers = {
        'which CEO objective': prov.objective && prov.objective.id === OA,
        'what the AI did': prov.ai_calls.length > 0 && prov.ai_calls.every((c) => c.provider && c.model),
        'what it cost': prov.ai_cost.measured_calls > 0,
        'unmeasured calls surfaced': prov.ai_cost.unmeasured_calls > 0 && prov.ai_cost.lower_bound === true,
        'who approved it': prov.approvals.some((x) => x.resolved_by === 'naresh' && x.released_at),
        'what happened': prov.outcomes.some((x) => x.outcome === 'achieved' && x.effect_ref),
      };
      const unanswered = Object.entries(answers).filter(([, v]) => !v).map(([k]) => k);
      if (unanswered.length) bad(`J provenance cannot answer: ${unanswered.join('; ')}`, JSON.stringify(prov.ai_cost));
      else ok('J provenance answers all of: which objective, what the AI did, what it cost, who approved it, what happened');
      if (!prov.ai_cost.lower_bound) bad('J provenance reports a total cost as if it were complete');
      else ok('J provenance reports AI cost as a LOWER BOUND while any call is unmeasured');
    }
    const provB = await scope.provenance(ctxB, ctx.runId, deps);
    if (provB) bad('J company B read company A provenance');
    else ok('J provenance is company-scoped');

    // ══ RULING §5: MODEL FAILURE SEMANTICS ═════════════════════════════════
    note('§5: a configuration defect must not hide as a transient provider failure');
    const cls = ai.classifyProviderFailure;
    const cases = [
      [{ error: 'Claude 404: model not found', status: 404 }, 'model_invalid'],
      [{ error: 'Claude 400: invalid model id', status: 400 }, 'model_invalid'],
      [{ error: 'Claude 401: bad key', status: 401 }, 'auth'],
      [{ error: 'ANTHROPIC_API_KEY not configured' }, 'auth'],
      [{ error: 'Claude 429: slow down', status: 429 }, 'rate_limited'],
      [{ error: 'Claude 503: upstream', status: 503 }, 'transient'],
      [{ error: 'aborted', timedOut: true }, 'timeout'],
    ];
    const misclassified = cases.filter(([r, want]) => cls(r) !== want)
      .map(([r, want]) => `${r.status || r.error}: expected ${want}, got ${cls(r)}`);
    if (misclassified.length) bad('§5 provider failures are misclassified', misclassified.join('\n'));
    else ok('§5 provider failures classify into model_invalid / auth / rate_limited / timeout / transient');
    if (!ai.CONFIG_FAILURES.includes('model_invalid') || !ai.CONFIG_FAILURES.includes('auth')) {
      bad('§5 the configuration-defect classes are wrong');
    } else if (ai.CONFIG_FAILURES.includes('transient') || ai.CONFIG_FAILURES.includes('timeout')) {
      bad('§5 transient failures are classified as configuration defects — the queue would flood');
    } else ok('§5 only configuration defects reach the human queue; transient failures do not flood it');

    // An invalid model must file an exception rather than reading as "no AI result available".
    mode = 'http-500';
    const transientCall = await ai.governedCall(ctx, { capability: 'fast', prompt: 'x', maxTokens: 20,
      agent: 'test-agent', workflow: 'transient-wf' }, deps);
    if (transientCall.needs_human) bad('§5 a 5xx was escalated to a human — ordinary provider failure would flood the queue');
    else if (transientCall.provider_failure !== 'transient') bad(`§5 a 5xx classified as ${transientCall.provider_failure}`);
    else ok('§5 a 5xx is durable evidence but does NOT queue a human');

    // Swap the stub for a hard 404 and PUT IT BACK. An earlier version replaced globalThis.fetch
    // permanently here, so every assertion after this point inherited a 404 — three later checks
    // failed for a reason that had nothing to do with what they were testing.
    const modeStub = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: false, status: 404, text: async () => 'model: not found' });
    let badModel;
    try {
      badModel = await ai.governedCall(ctx, { capability: 'fast', prompt: 'x', maxTokens: 20,
        agent: 'test-agent', workflow: 'badmodel-wf' }, deps);
    } finally { globalThis.fetch = modeStub; }
    if (badModel.ok) bad('§5 an invalid model produced a successful result');
    else if (badModel.provider_failure !== 'model_invalid') bad(`§5 an invalid model classified as ${badModel.provider_failure}`);
    else if (!badModel.needs_human) bad('§5 an invalid model did not require a human — it would recur for ever as flakiness');
    else if (!badModel.exception_id) bad('§5 an invalid model filed no exception');
    else {
      const exRow = (await q(`SELECT severity, status, reason FROM office_exceptions WHERE id=$1`, [badModel.exception_id])).rows[0];
      if (!exRow) bad('§5 the exception id was returned but no row exists');
      else if (!/will fail identically on every retry/.test(exRow.reason)) bad('§5 the exception does not say the failure is permanent');
      else ok('§5 an invalid/unavailable model files a CRITICAL exception saying it will recur until a human changes it');
    }
    if (badModel.text !== null) bad('§5 an invalid model returned text');
    else ok('§5 no downstream consequential action is possible from a provider failure');

    // ══ RULING §10: BUDGET HIERARCHY — BOTH CAPS ═══════════════════════════
    note('§10: a $10 objective may not consume enterprise headroom');
    const hier = await budget.enforceHierarchy(ctx, { objectiveId: OA, criticality: 'routine',
      capUsd: 1e9, objectiveBudgetUsd: 0.000001 }, deps);
    if (hier.allow) bad('§10 an exhausted OBJECTIVE budget was permitted because enterprise headroom remained');
    else if (hier.scope !== 'objective') bad(`§10 refused at the wrong scope: ${hier.scope}`);
    else ok('§10 an exhausted objective budget refuses even with unlimited enterprise headroom');
    const hier2 = await budget.enforceHierarchy(ctx, { objectiveId: OA, criticality: 'routine',
      capUsd: 0.000001, objectiveBudgetUsd: 1e9 }, deps);
    if (hier2.allow) bad('§10 an exhausted ENTERPRISE cap was permitted because the objective had budget');
    else if (hier2.scope !== 'enterprise') bad(`§10 refused at the wrong scope: ${hier2.scope}`);
    else ok('§10 an exhausted enterprise cap refuses even with objective budget remaining');
    const hier3 = await budget.enforceHierarchy(ctx, { objectiveId: OA, criticality: 'recovery',
      capUsd: 0.000001, objectiveBudgetUsd: 0.000001 }, deps);
    if (!hier3.allow) bad('§10 recovery work was refused by the hierarchy — an accounting limit became an outage');
    else ok('§10 recovery work remains exempt from BOTH caps');

    // ══ RULING §9: UNKNOWN COST FAILS CLOSED AT RELEASE ════════════════════
    note('§9: unknown cost preserves the AI result as evidence but BLOCKS consequential release');
    const gate = await budget.consequentialReleaseGate(ctx, { runId: ctx.runId,
      objectiveId: OA, objectiveBudgetUsd: 1e9, capUsd: 1e9 }, deps);
    if (gate.allow) bad('§9 release was permitted on a run carrying unmeasured AI cost');
    else if (gate.reason !== 'unmeasured_ai_cost') bad(`§9 blocked for the wrong reason: ${gate.reason}`);
    else ok(`§9 consequential release is BLOCKED while ${gate.unmeasured} AI call(s) on the run are unmeasured`);

    mode = 'normal';
    // A RECORDED, ACTIVE SIGNATORY, so the gate under test is the cost one. Release checks the
    // signatory BEFORE the cost, and a payload with no signatory now refuses outright — so this
    // fixture reported signatory_not_recorded and measured nothing about unmeasured cost. Remove
    // the unrelated reason rather than reorder a control to suit a test.
    const prepared2 = await approval.prepare(ctx, { id: `ap-gate-${crypto.randomUUID()}`,
      actionKind: 'send_rfq_email',
      // sig-default, the active signatory seeded in setup. The first attempt named a user the
      // harness does not create until much later, so release refused with
      // signatory_no_longer_active — right behaviour, wrong fixture, still measuring nothing.
      actionPayload: { body: 'x', signed_by_name: 'Fixture Director',
        signed_by_email: 'dir@fixture.invalid', signed_by_user_id: 'sig-default' },
      reason: '§9 control: a consequential release on a run with unmeasured cost' }, deps);
    ids.approvals.push(prepared2.approvalId);
    await scope.decideApproval(ctx, { id: prepared2.approvalId, decision: 'approved', resolvedBy: 'naresh' }, deps);
    const blockedRel = await approval.release(ctx, { approvalId: prepared2.approvalId,
      releasedBy: 'agent', objectiveId: OA, objectiveBudgetUsd: 1e9, capUsd: 1e9 }, deps);
    if (blockedRel.released) bad('§9 an APPROVED consequential action released despite unmeasured AI cost');
    else if (blockedRel.reason !== 'unmeasured_ai_cost') bad(`§9 release blocked for the wrong reason: ${blockedRel.reason}`);
    else if (!blockedRel.exception_id) bad('§9 the blocked release filed no exception — a consequential action that silently did not happen');
    else ok('§9 an approved consequential release is refused on unmeasured cost, and files an exception');
    // Non-consequential work is explicitly NOT gated.
    const nonCons = await approval.release(ctx, { approvalId: prepared2.approvalId,
      releasedBy: 'agent', consequential: false }, deps);
    if (!nonCons.released) bad(`§9 non-consequential release was gated: ${nonCons.reason}`);
    else ok('§9 non-consequential work is not gated — unknown cost may be recorded without an outage');

    // ══ RULING §6: THE GOVERNED PATH HAS NO LEGACY FALLBACK ════════════════
    note('§6: governed refusal → exception/review, never → legacy generator');
    for (const k of Object.keys(require.cache)) if (k.includes(path.join('src', 'lib', 'office'))) delete require.cache[k];
    const beforeG = new Set(Object.keys(require.cache));
    const freshRfq = require('../src/lib/office/procurement-rfq');
    const graphG = Object.keys(require.cache).filter((k) => !beforeG.has(k) && !k.includes('node_modules'));
    if (graphG.some((f) => f.includes(path.join('agents', 'procurement-agent.js')))) {
      bad('§6 the governed module can reach the LEGACY procurement agent — a refusal could fall back to it');
    } else ok('§6 the governed module cannot reach the legacy generator at all (asserted on the require graph, not read from a comment)');

    // AND IT CANNOT SEND. The entry point's header claims no mailer, no outreach and no supplier
    // claim is reachable from it. A claim like that belongs in an assertion, not a comment — the
    // whole §12 chain ends at "prepared", and "it has no send capability" is the only reason that
    // boundary cannot be crossed by a later edit that looks reasonable in review.
    const sendable = ['mailer.js', 'whatsapp.js', path.join('outreach', 'registry.js'),
      path.join('idempotency', 'supplier-rfq.js')];
    const reachable = sendable.filter((m) => graphG.some((f) => f.includes(m)));
    if (reachable.length) {
      bad('§6 the PREPARATION module can reach an OUTBOUND primitive — "prepares and stops" is not structural',
        reachable.join(', '));
    } else ok('§6 the PREPARATION path reaches no mailer, WhatsApp, outreach or supplier-claim module');

    // ── §14: THE ASSERTION IS NARROWED, NOT DELETED ────────────────────────
    //
    // R1 must reach the mailer, so the old blanket claim could not survive. Narrowing it is itself
    // the control: preparation still cannot send, and exactly one module can. Deleting the
    // assertion would have lost that distinction silently.
    //
    // And this is ARCHITECTURAL EVIDENCE, not the safety mechanism. The durable approval, the
    // arbitrated release claim, the UNIQUE supplier claim, the kill switch and the budget are what
    // actually stop an unapproved send; module reachability only shows the shape is right.
    for (const k of Object.keys(require.cache)) if (k.includes(path.join('src', 'lib', 'office'))) delete require.cache[k];
    const beforeX = new Set(Object.keys(require.cache));
    const executor = require('../src/lib/office/execute');
    const graphX = Object.keys(require.cache).filter((k) => !beforeX.has(k) && !k.includes('node_modules'));
    if (graphX.some((f) => f.includes('mailer.js'))) {
      ok('§14 the EXECUTOR does reach the mailer — the outbound capability exists, in one place');
    } else bad('§14 the executor cannot reach the mailer, so R1 cannot send at all');
    if (graphX.some((f) => f.includes(path.join('idempotency', 'supplier-rfq.js')))) {
      ok('§14 and it reaches the supplier claim, so it cannot send without claiming first');
    } else bad('§14 the executor cannot reach the supplier claim — claim-before-send is not wired');

    // §15: the API is an action id. A destination/subject/body signature would let another office
    // module use R1 as a generic governed-looking mailer.
    const exSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'office', 'execute.js'), 'utf8');
    if (/async function executeApprovedAction\(approvalId/.test(exSrc)) {
      ok('§15 the executor takes an approval id, not an email');
    } else bad('§15 the executor signature is not an approval id');
    if (/function send\s*\(|exports\.send\b/.test(exSrc)) {
      bad('§15 the executor exposes a generic send() — another module could use it as a mailer');
    } else ok('§15 it exposes no generic send(): the only way to make it send is a human approval');

    // The fixture table must exist before the FIRST call: prepareGovernedRFQ reads rfq_requests
    // even to discover the RFQ is absent, so creating it later made "no such RFQ" fail as a
    // missing relation instead.
    await q(`CREATE TABLE IF NOT EXISTS rfq_requests (id TEXT PRIMARY KEY, molecule_name TEXT, cas_number TEXT,
             target_quantity TEXT, target_purity TEXT, gmp_required INTEGER DEFAULT 0, status TEXT)`);
    const noRfq = await freshRfq.prepareGovernedRFQ(ctx, { rfqId: 'no-such-rfq', supplier }, deps);
    if (noRfq.ok) bad('§6 a nonexistent RFQ was prepared');
    else ok(`§6 a nonexistent RFQ is refused (${noRfq.refusal})`);

    // A guard refusal must queue and must NOT fall back.
    const refusingGuard = { guardSend: async () => ({ allow: false, reason: 'cas_disputed', decisionId: 'dec-fixture' }) };
    await q(`INSERT INTO rfq_requests (id, molecule_name, cas_number, target_quantity, target_purity, status)
             VALUES ('rfq-k56','Tramadol Hydrochloride','27203-92-5','25kg','99%','pending') ON CONFLICT DO NOTHING`);
    const guardRefused = await freshRfq.prepareGovernedRFQ(ctx, { rfqId: 'rfq-k56', supplier },
      { ...deps, guard: refusingGuard });
    if (guardRefused.ok) bad('§6 an identity-guard refusal still produced a prepared communication');
    else if (guardRefused.refusal !== 'identity_guard_refused') bad(`§6 wrong refusal: ${guardRefused.refusal}`);
    else if (!guardRefused.exception_id) bad('§6 the guard refusal was not queued for review');
    else ok('§6 an identity-guard refusal queues a critical exception and prepares nothing');

    // The happy path prepares an approval carrying the EXACT communication, and sends nothing.
    const allowingGuard = { guardSend: async () => ({ allow: true, reason: null, decisionId: 'dec-ok',
      approved: { molecule_name: 'Tramadol Hydrochloride', cas_number: '36282-47-0', __approvedByDecision: 'dec-ok' } }) };
    const prep = await freshRfq.prepareGovernedRFQ(ctx, { rfqId: 'rfq-k56', supplier },
      { ...deps, guard: allowingGuard });
    if (!prep.ok) bad(`§6 the governed happy path failed: ${prep.refusal} ${prep.detail || ''}`);
    else {
      ids.approvals.push(prep.approvalId);
      if (prep.status !== 'pending') bad(`§6 the prepared action is not pending: ${prep.status}`);
      else if (prep.identity.approved_cas !== '36282-47-0') bad('§6 the approved CAS is not carried');
      else if (prep.identity.filed_cas !== '27203-92-5') bad('§6 the filed CAS is not recorded alongside it');
      else ok('§6 the governed path prepares a PENDING approval carrying the approved identity and the filed CAS');
      const payload = (await q(`SELECT action_payload, action_kind, status FROM office_approvals WHERE id=$1`, [prep.approvalId])).rows[0];
      if (!payload) bad('§6 no approval row was stored');
      else if (payload.action_payload.identity_decision_id !== 'dec-ok') bad('§6 the identity decision id is not in the payload');
      else if (payload.action_payload.subject !== prep.subject || payload.action_payload.body !== prep.body) {
        bad('§6 the stored payload is not the prepared communication');
      } else ok('§6 the stored, immutable payload IS the exact prepared communication and its identity decision');
    }

    // ══ RULING §12: THE GOVERNED-OFFICE PROCUREMENT ENTRY POINT ════════════
    //
    // The wiring itself: a caller gives an objective, an RFQ and a SUPPLIER ID, and gets a
    // prepared action. The entry point must open its own governed run, must not choose the
    // supplier, must not send, and must not be reachable from the legacy weekly cron.
    note('§12: the governed-office entry point prepares and stops');

    await q(`CREATE TABLE IF NOT EXISTS suppliers (id TEXT PRIMARY KEY, name TEXT NOT NULL,
             country TEXT, region TEXT, contact_email TEXT, contact_name TEXT)`);
    await q(`INSERT INTO suppliers (id, name, country, contact_email, contact_name)
             VALUES ('sup-k56','Fixture Labs Pvt Ltd','India','rfq@fixture-labs.invalid','A. Buyer')
             ON CONFLICT (id) DO NOTHING`);
    await q(`INSERT INTO suppliers (id, name, country, contact_email)
             VALUES ('sup-noemail','No Email Labs','India',NULL) ON CONFLICT (id) DO NOTHING`);

    // An unknown supplier, and one with no address, are refused BEFORE a run is opened — an
    // unverified destination for a real supplier communication is not an acceptable input.
    const runsBefore = (await q(`SELECT COUNT(*)::int n FROM agent_runs WHERE workflow = $1`, [freshRfq.WORKFLOW])).rows[0].n;
    const noSup = await freshRfq.runGovernedProcurement({ objectiveId: OA, rfqId: 'rfq-k56',
      supplierId: 'sup-does-not-exist' }, { ...deps, guard: allowingGuard });
    if (!noSup.ok && noSup.refusal === 'no_such_supplier') ok('§12 an unknown supplier is refused');
    else bad('§12 an unknown supplier was not refused', JSON.stringify(noSup));

    const noMail = await freshRfq.runGovernedProcurement({ objectiveId: OA, rfqId: 'rfq-k56',
      supplierId: 'sup-noemail' }, { ...deps, guard: allowingGuard });
    if (!noMail.ok && noMail.refusal === 'supplier_has_no_contact_email') {
      ok('§12 a supplier with no contact address is refused');
    } else bad('§12 a supplier with no address was not refused', JSON.stringify(noMail));

    const runsAfterRefusals = (await q(`SELECT COUNT(*)::int n FROM agent_runs WHERE workflow = $1`, [freshRfq.WORKFLOW])).rows[0].n;
    if (runsAfterRefusals === runsBefore) ok('§12 neither refusal opened a run — the input is validated first');
    else bad(`§12 a refused input still opened ${runsAfterRefusals - runsBefore} run(s)`);

    // A DRAFT objective cannot be procured against. This is the property that keeps §15's
    // "activate last" ordering honest: the entry point cannot act before the CEO switches it on.
    const ODRAFT = `k56-draft-${crypto.randomUUID()}`;
    await scope.createObjective({ id: ODRAFT, companyId: A, objective: 'Draft objective fixture',
      priority: 'P3', kpiMetric: 'x', kpiTarget: 1, deadline: '2026-12-31', budgetUsd: 5,
      autonomyTier: 'supervised', approvalPolicy: 'all_consequential', createdBy: 'test' }, deps);
    ids.objectives.push(ODRAFT);
    let draftErr = null;
    try {
      await freshRfq.runGovernedProcurement({ objectiveId: ODRAFT, rfqId: 'rfq-k56',
        supplierId: 'sup-k56' }, { ...deps, guard: allowingGuard });
    } catch (e) { draftErr = e; }
    if (draftErr && draftErr.code === 'NO_COMPANY_CONTEXT') {
      ok('§12 a DRAFT objective cannot be procured against — no execution context');
    } else bad('§12 a draft objective was procured against', draftErr ? draftErr.message : 'no error raised');

    // ── THE HAPPY PATH: PREPARED, AND STOPPED ───────────────────────────────
    //
    // Its OWN objective, deliberately. The first version of this used OA and was refused as a
    // duplicate — because the harness had already opened a run for OA under the same workflow
    // during setup, and the day-slot intent key is per (workflow, objective). The refusal was
    // right and the test was wrong, which is worth keeping: it is the property §15 depends on.
    const OENTRY = `k56-entry-${crypto.randomUUID()}`;
    await scope.createObjective({ id: OENTRY, companyId: A, objective: 'Governed procurement entry fixture',
      priority: 'P2', kpiMetric: 'qualified_supplier_quotes_received', kpiTarget: 1,
      deadline: '2026-12-31', budgetUsd: 5, autonomyTier: 'supervised',
      approvalPolicy: 'all_consequential', createdBy: 'test' }, deps);
    ids.objectives.push(OENTRY);
    await scope.setObjectiveStatus(Object.freeze({ companyId: A, objectiveId: OENTRY, runId: null }),
      { id: OENTRY, status: 'active' }, deps);

    const gp = await freshRfq.runGovernedProcurement({ objectiveId: OENTRY, rfqId: 'rfq-k56',
      supplierId: 'sup-k56', trigger: 'manual', triggerDetail: 'fixture' },
      { ...deps, guard: allowingGuard });
    if (!gp.ok) bad(`§12 the governed entry point failed: ${gp.refusal} ${gp.detail || ''}`);
    else {
      ids.runs.push(gp.runId);
      ids.approvals.push(gp.approvalId);
      if (gp.sent === false) ok('§12 the result states sent=false — never inferred, this path has no send capability');
      else bad('§12 the entry point reported a send');
      if (gp.status === 'pending') ok('§12 the prepared action is PENDING a human decision');
      else bad(`§12 the prepared action is ${gp.status}, not pending`);
      if (gp.companyId === A) ok('§12 the run carries the company, derived from the objective');
      else bad('§12 wrong company on the governed procurement run', gp.companyId);
      if (gp.objectiveId === OENTRY) ok('§12 the run carries the objective'); else bad('§12 wrong objective');
      if (gp.workflow === 'governed-rfq-generation' && gp.agent === 'procurement-agent') {
        ok(`§12 attributed to ${gp.workflow}/${gp.agent}`);
      } else bad('§12 wrong workflow/agent attribution', `${gp.workflow}/${gp.agent}`);
      if (gp.runState === 'SUCCEEDED') ok(`§12 the run reached ${gp.runState}, derived by the ledger`);
      else bad(`§12 the run ended ${gp.runState}`);

      // The AI spend for the rendering is attributed to this run and this objective.
      const spendRow = (await q(
        `SELECT objective_id, workflow, agent, cost_known FROM office_cost_ledger WHERE run_id = $1`,
        [gp.runId])).rows;
      if (spendRow.length && spendRow.every((r) => r.objective_id === OENTRY)) {
        ok(`§12 the rendering's AI cost is attributed to the objective (${spendRow.length} call(s))`);
      } else bad('§12 the rendering cost is not attributed to the objective', JSON.stringify(spendRow));

      // Nothing was claimed as a business outcome: "do not claim a quote received when the RFQ is
      // merely sent" — and it has not even been sent.
      const outcomes = (await q(`SELECT COUNT(*)::int n FROM office_outcomes WHERE run_id=$1`, [gp.runId])).rows[0].n;
      if (outcomes === 0) ok('§12 no outcome was recorded — preparing an RFQ is not a business result');
      else bad(`§12 ${outcomes} outcome(s) recorded for a merely prepared RFQ`);

      // ── A SECOND PREPARATION AGAINST A PENDING ONE IS REFUSED ─────────
      //
      // This assertion used to expect `duplicate_intent` — the run-level day slot. That reason is
      // no longer the one that fires, and the change is deliberate: the day slot ALSO blocked
      // legitimate re-preparation after a rejected attempt, which is how three real suppliers were
      // consumed by defects in this code. The specific reason is now given instead, and the run is
      // never opened at all.
      const runsBefore = (await q(
        `SELECT COUNT(*)::int n FROM agent_runs WHERE objective_id = $1`, [OENTRY])).rows[0].n;
      const again = await freshRfq.runGovernedProcurement({ objectiveId: OENTRY, rfqId: 'rfq-k56',
        supplierId: 'sup-k56' }, { ...deps, guard: allowingGuard });
      if (!again.ok && again.refusal === 'preparation_already_pending') {
        ok('§12 a second preparation against a PENDING attempt is refused by name');
      } else bad('§12 a second preparation was permitted against a pending attempt',
        JSON.stringify(again).slice(0, 200));
      const runsAfter = (await q(
        `SELECT COUNT(*)::int n FROM agent_runs WHERE objective_id = $1`, [OENTRY])).rows[0].n;
      if (runsAfter === runsBefore) ok('§12 and NO run was opened — the refusal costs nothing');
      else bad(`§12 a run was opened for a preparation that could not legitimately exist `
        + `(${runsBefore} → ${runsAfter})`);

      // ── THE RUN KEY STILL ARBITRATES A RACE ───────────────────────────
      //
      // The day slot's real job — two concurrent runs of ONE attempt are not two intents — must
      // survive narrowing the key by attempt number. Two calls launched together, with no prior
      // approval to block either, so the ONLY thing that can separate them is the run key.
      {
        const ORACE = `k56-race-${crypto.randomUUID()}`;
        await scope.createObjective({ id: ORACE, companyId: A, objective: 'Race fixture',
          priority: 'P3', kpiMetric: 'q', kpiTarget: 1, deadline: '2026-12-31', budgetUsd: 5,
          autonomyTier: 'supervised', approvalPolicy: 'all_consequential', createdBy: 'test' }, deps);
        ids.objectives.push(ORACE);
        await scope.setObjectiveStatus(Object.freeze({ companyId: A, objectiveId: ORACE, runId: null }),
          { id: ORACE, status: 'active' }, deps);
        await q(`INSERT INTO suppliers (id, name, country, contact_email)
                 VALUES ('sup-race','Race Labs','India','race@sup.invalid')
                 ON CONFLICT (id) DO NOTHING`);
        mode = 'normal';
        const both = await Promise.all([
          freshRfq.runGovernedProcurement({ objectiveId: ORACE, rfqId: 'rfq-k56',
            supplierId: 'sup-race' }, { ...deps, guard: allowingGuard }),
          freshRfq.runGovernedProcurement({ objectiveId: ORACE, rfqId: 'rfq-k56',
            supplierId: 'sup-race' }, { ...deps, guard: allowingGuard }),
        ]);
        for (const r of both) { if (r.runId) ids.runs.push(r.runId); if (r.approvalId) ids.approvals.push(r.approvalId); }
        const won = both.filter((r) => r.ok);
        if (won.length === 1) {
          ok('§12 two CONCURRENT preparations of one attempt: exactly one wins — narrowing the run '
            + 'key by attempt did not remove its arbitration');
        } else bad(`§12 ${won.length} of 2 concurrent preparations succeeded`,
          JSON.stringify(both.map((r) => r.refusal || 'ok')));
        const aps = (await q(`SELECT COUNT(*)::int n FROM office_approvals
          WHERE action_payload->>'supplier_id' = 'sup-race'`)).rows[0].n;
        if (aps === 1) ok('§12 and exactly ONE approval exists for that pair');
        else bad(`§12 ${aps} approvals exist for one raced pair`);
      }
    }

    // ══ THE SIGNATORY IS LIVE DATA, NOT A CONSTANT ═════════════════════════
    //
    // On 2 Nov 2026 two real supplier RFQs were prepared signed by a Procurement Director who had
    // LEFT THE ORGANISATION, with his address as the reply-to, because the signature block was
    // three hardcoded lines inside the AI prompt. Nothing failed and nothing warned.
    note('the signatory is resolved from users, and a departed employee cannot sign');

    // Replaces the signatory set by id, tracking every row so cleanup removes exactly what this
    // check created and nothing else.
    const freshUsers = async (rows) => {
      for (const id of ids.users) await q(`DELETE FROM users WHERE id = $1`, [id]);
      for (const [id, email, name, role, active] of rows) {
        await q(`INSERT INTO users (id, email, name, role, is_active) VALUES ($1,$2,$3,$4,$5)
                 ON CONFLICT (id) DO UPDATE SET is_active = $5, role = $4`,
          [id, email, name, role, active]);
        if (!ids.users.includes(id)) ids.users.push(id);
      }
    };
    const renderWith = async () => {
      const approvedMol = { __approvedByDecision: 'dec-sig', molecule_name: 'Candidatium',
        cas_number: '36282-47-0', target_quantity: '1kg', target_purity: '99%', gmp_required: 1 };
      return freshRfq.renderGovernedRFQ(ctx, { approvedMol, supplier, rfqId: 'rfq-k56' }, deps);
    };

    // ⚠️ CASES 1-6 WERE INVERTED 2026-12-05, NOT DELETED.
    //
    // They encoded the role ladder — inactive director → CEO fallback, active director outranks the
    // CEO, procurement_team before the CEO, "a fallback is flagged as a fallback" — and owner policy
    // (Option B) replaced all of it: "Do not automatically select a procurement employee or generic
    // super_admin as the official signatory."
    //
    // Each case is kept as the OPPOSITE assertion rather than removed, because the arrangements they
    // described are the ones that must now be refused, and a guard that stops testing something is
    // not a guard that tests the opposite. What they were FOR survives untouched: a departed person's
    // name must never reach a supplier letter, and the render must refuse rather than invent.
    // `companyId` defaults to A but is a PARAMETER, because the mutation controls further down
    // build fixtures under a second company (C7) and an authorization is scoped to one company by
    // design — hardcoding A here would have silently authorized the wrong company and the case
    // would have refused for a reason unrelated to what it measures.
    const authorize = async (userId, over = {}, companyId = A) => {
      await q(`UPDATE company_signatories SET active = FALSE, revoked_at = NOW(),
               revoked_by = 'governed-ai-check' WHERE company_id = $1 AND active`, [companyId]);
      const id = `csig-${crypto.randomUUID()}`;
      // ⚠️ THE DOMAIN IS DERIVED FROM THE ADDRESS, not hardcoded. The first version of this helper
      // wrote 'fixture.invalid' for every row while case 1 passes an @abiozen.invalid address, and
      // the `company_signatories_email_in_domain` CHECK refused the insert. The constraint was
      // right and the fixture was wrong — which is the constraint doing its job on my own test
      // data before it could do it on a real row.
      const email = over.email || 'principal@fixture.invalid';
      await q(`INSERT INTO company_signatories
                 (id, company_id, user_id, signature_name, signature_title, signature_email,
                  authorized_email_domain, authorized_by)
               VALUES ($1,$2,$3,$4,$5,$6,$7,'governed-ai-check')`,
      [id, companyId, userId, over.name || 'Fixture Principal', over.title || 'Director',
        email, email.split('@')[1]]);
      return id;
    };

    // 1. THE EXACT SITUATION: the AUTHORIZED principal's row is still there but inactive.
    //    It used to fall back to the CEO. It must now REFUSE — a fallback is a substitution, and
    //    the policy forbids substitutions.
    await freshUsers([
      ['sig-gone', 'departed@abiozen.invalid', 'A Departed Director', 'procurement_director', 0],
      ['sig-ceo', 'ceo@fixture.invalid', 'A Platform Admin', 'super_admin', 1],
    ]);
    await authorize('sig-gone', { name: 'A Departed Director', email: 'departed@abiozen.invalid' });
    // ASSERT ON THE PROMPT, NOT ON THE STUB'S REPLY. The stubbed provider returns canned text, so
    // checking the rendered body would be checking the fixture — and the fixture's canned text
    // happens to contain the old hardcoded name, which would have read as the defect persisting.
    const promptSent = () => (lastBody && lastBody.messages && lastBody.messages[0]
      && lastBody.messages[0].content) || '';
    const r1 = await renderWith();
    if (r1.ok) {
      bad('an RFQ was rendered for an INACTIVE authorized principal',
        JSON.stringify(r1.signatory || {}));
    } else if (r1.refusal === 'no_authorized_signatory' && r1.reason === 'user_inactive') {
      ok('an INACTIVE authorized principal REFUSES — no fallback to a platform admin');
      if (!/A Departed Director|departed@abiozen\.invalid/.test(promptSent())) {
        ok('and the departed person reached no prompt — nothing was generated at all');
      } else bad('A DEPARTED EMPLOYEE REACHED THE PROMPT', promptSent().slice(-200));
    } else bad(`refused for the wrong reason: ${r1.refusal}/${r1.reason}`, r1.detail);

    // 2. An ACTIVE procurement director does NOT outrank the authorized principal.
    //    This assertion used to be the exact opposite.
    await freshUsers([
      ['sig-dir', 'newdir@abiozen.invalid', 'A New Director', 'procurement_director', 1],
      ['sig-principal', 'principal@fixture.invalid', 'Fixture Principal', 'super_admin', 1],
    ]);
    await authorize('sig-principal');
    const r2 = await renderWith();
    const p2 = promptSent();
    if (r2.ok && r2.signatory.email === 'principal@fixture.invalid'
        && /Fixture Principal/.test(p2) && !/A New Director|newdir@abiozen\.invalid/.test(p2)) {
      ok('the AUTHORIZED principal signs; an active procurement director appears nowhere');
    } else bad('a procurement role displaced the authorized principal',
      JSON.stringify(r2.signatory || r2.refusal));

    // 3. NO AUTHORIZATION AT ALL → refuse, even with role holders available. It must not invent or
    //    inherit a name.
    await freshUsers([
      ['sig-dir', 'newdir@abiozen.invalid', 'A New Director', 'procurement_director', 1],
      ['sig-ceo', 'ceo@fixture.invalid', 'A Platform Admin', 'super_admin', 1],
    ]);
    await q(`UPDATE company_signatories SET active = FALSE, revoked_at = NOW(),
             revoked_by = 'governed-ai-check' WHERE company_id = $1 AND active`, [A]);
    const r3 = await renderWith();
    if (r3.ok) {
      bad('an RFQ was rendered with NO authorization — somebody was substituted',
        JSON.stringify(r3.signatory || {}));
    } else if (r3.refusal === 'no_authorized_signatory' && r3.reason === 'not_configured') {
      ok('with no authorization the render REFUSES, though an active director and admin both exist');
    } else bad(`refused for the wrong reason: ${r3.refusal}/${r3.reason}`, r3.detail);

    // 4. The prepared approval is OWNED by the signatory and the payload records them.
    await freshUsers([
      ['sig-principal', 'principal@fixture.invalid', 'Fixture Principal', 'super_admin', 1],
    ]);
    await authorize('sig-principal');
    const OSIG = `k56-sig-${crypto.randomUUID()}`;
    await scope.createObjective({ id: OSIG, companyId: A, objective: 'Signatory fixture',
      priority: 'P3', kpiMetric: 'q', kpiTarget: 1, deadline: '2026-12-31', budgetUsd: 5,
      autonomyTier: 'supervised', approvalPolicy: 'all_consequential', createdBy: 'test' }, deps);
    ids.objectives.push(OSIG);
    await scope.setObjectiveStatus(Object.freeze({ companyId: A, objectiveId: OSIG, runId: null }),
      { id: OSIG, status: 'active' }, deps);
    await q(`INSERT INTO suppliers (id, name, country, contact_email)
             VALUES ('sup-sig','Signatory Labs','India','x@sig.invalid') ON CONFLICT (id) DO NOTHING`);
    const sigPrep = await freshRfq.runGovernedProcurement({ objectiveId: OSIG, rfqId: 'rfq-k56',
      supplierId: 'sup-sig' }, { ...deps, guard: allowingGuard });
    if (!sigPrep.ok) bad('the signatory preparation failed', sigPrep.refusal);
    else {
      ids.runs.push(sigPrep.runId); ids.approvals.push(sigPrep.approvalId);
      const row = (await q(`SELECT owner_user_id, action_payload FROM office_approvals WHERE id=$1`,
        [sigPrep.approvalId])).rows[0];
      if (row && row.owner_user_id === 'sig-principal') ok('the approval is OWNED by the authorized principal, not a hardcoded login');
      else bad('the approval owner is wrong', row && row.owner_user_id);
      const pl = row && row.action_payload;
      if (pl && pl.signed_by_email === 'principal@fixture.invalid' && pl.signed_by_name === 'Fixture Principal') {
        ok('the immutable payload records WHO the supplier would reply to');
      } else bad('the payload does not record the signatory', JSON.stringify(pl || {}).slice(0, 160));
      // NO AUTOMATIC CC. The copy list used to be an active super_admin resolved from the roster;
      // the owner's policy removed it. An empty list that is CHECKED is the property.
      const cc = pl && (pl.copy_to || pl.cc || []);
      if (!cc || cc.length === 0) ok('and nobody was copied automatically');
      else bad('somebody was copied onto a supplier letter', JSON.stringify(cc));
    }

    // 5. AN ACTIVE procurement_team MEMBER IS NOT A SIGNATORY.
    //    This case used to assert that they sign "before the CEO is considered".
    await freshUsers([
      ['sig-team', 'team@abiozen.invalid', 'A Team Buyer', 'procurement_team', 1],
      ['sig-ceo', 'ceo@fixture.invalid', 'A Platform Admin', 'super_admin', 1],
    ]);
    await q(`UPDATE company_signatories SET active = FALSE, revoked_at = NOW(),
             revoked_by = 'governed-ai-check' WHERE company_id = $1 AND active`, [A]);
    const r5 = await renderWith();
    if (!r5.ok && r5.reason === 'not_configured') {
      ok('an active procurement_team member does NOT sign — the ladder is gone');
    } else bad('a procurement_team member was selected as signatory',
      JSON.stringify(r5.signatory || r5.refusal));

    // 6. THE REFUSAL EXPLAINS ITSELF (ruling §6, carried forward).
    //    It used to check that a FALLBACK was flagged as a fallback. There are no fallbacks now, so
    //    what has to be legible is WHICH condition refused — "nobody is authorized" and "the
    //    authorized person has left" need different people to do different things.
    await freshUsers([
      ['sig-gone', 'departed@abiozen.invalid', 'A Departed Director', 'procurement_director', 0],
    ]);
    const ghostAuth = await authorize('sig-nonexistent-user',
      { name: 'Ghost', email: 'ghost@fixture.invalid' });
    const r6 = await renderWith();
    if (!r6.ok && r6.reason === 'user_missing' && /does not exist in users/.test(r6.detail || '')) {
      ok('an authorization pointing at no user refuses with user_missing, and says so');
    } else bad('the refusal did not identify itself', JSON.stringify({ refusal: r6.refusal, reason: r6.reason }));
    await q(`UPDATE company_signatories SET active = FALSE, revoked_at = NOW(),
             revoked_by = 'governed-ai-check' WHERE id = $1`, [ghostAuth]);

    // 7. RELEASE REFUSES IF THE APPROVED SIGNATORY HAS SINCE LEFT (ruling §8).
    //
    // The letter was legitimately approved. Then the person it is from leaves. Releasing would send
    // it over the name of somebody gone — the original incident arriving by a different route,
    // after a human had correctly approved.
    // The principal is AUTHORIZED here so the preparation succeeds — under the 2026-12-05 policy a
    // procurement_director could no longer sign, and without an authorization this fixture would
    // refuse at preparation and never reach the release check it exists for. `fixture.invalid` so
    // the address sits inside the authorization's declared domain.
    await freshUsers([['sig-dir2', 'dir2@fixture.invalid', 'Second Principal', 'super_admin', 1]]);
    await authorize('sig-dir2', { name: 'Second Principal', email: 'dir2@fixture.invalid' });
    const OREL = `k56-rel-${crypto.randomUUID()}`;
    await scope.createObjective({ id: OREL, companyId: A, objective: 'Release revalidation fixture',
      priority: 'P3', kpiMetric: 'q', kpiTarget: 1, deadline: '2026-12-31', budgetUsd: 5,
      autonomyTier: 'supervised', approvalPolicy: 'all_consequential', createdBy: 'test' }, deps);
    ids.objectives.push(OREL);
    await scope.setObjectiveStatus(Object.freeze({ companyId: A, objectiveId: OREL, runId: null }),
      { id: OREL, status: 'active' }, deps);
    await q(`INSERT INTO suppliers (id, name, country, contact_email)
             VALUES ('sup-rel','Release Labs','India','y@rel.invalid') ON CONFLICT (id) DO NOTHING`);
    const relPrep = await freshRfq.runGovernedProcurement({ objectiveId: OREL, rfqId: 'rfq-k56',
      supplierId: 'sup-rel' }, { ...deps, guard: allowingGuard });
    if (!relPrep.ok) bad('the release fixture could not be prepared', relPrep.refusal);
    else {
      ids.runs.push(relPrep.runId); ids.approvals.push(relPrep.approvalId);
      const relCtx = Object.freeze({ companyId: A, objectiveId: OREL, runId: relPrep.runId });
      await scope.decideApproval(relCtx, { id: relPrep.approvalId, decision: 'approved',
        resolvedBy: 'ceo', resolution: 'approved while the signatory was still active' }, deps);

      // Now the signatory leaves.
      await q(`UPDATE users SET is_active = 0 WHERE id = 'sig-dir2'`);
      const blocked = await approval.release(relCtx, { approvalId: relPrep.approvalId,
        releasedBy: 'agent', consequential: true, objectiveId: OREL, objectiveBudgetUsd: 5 }, deps);
      if (blocked.released) {
        bad('AN APPROVED LETTER RELEASED OVER THE NAME OF SOMEBODY WHO HAD LEFT');
      } else if (blocked.reason === 'signatory_no_longer_active') {
        ok('release REFUSES when the approved signatory is no longer active');
        if (blocked.needs_repreparation) ok('and says the action needs re-preparing, not patching');
        else bad('it refused without asking for re-preparation');
        if (blocked.exception_id) {
          const exr = (await q(`SELECT severity, reason FROM office_exceptions WHERE id=$1`,
            [blocked.exception_id])).rows[0];
          if (exr && /NOT rewritten/.test(exr.reason)) ok('a critical exception records that the payload was not rewritten');
          else bad('the exception does not state the payload was left alone', exr && exr.reason);
        } else bad('no exception was filed for a blocked release');
      } else bad(`release refused for the wrong reason: ${blocked.reason}`, blocked.detail);

      // THE FROZEN PAYLOAD MUST BE UNTOUCHED. Not re-derived, not "corrected".
      const frozen = (await q(`SELECT action_payload, status, released_at FROM office_approvals WHERE id=$1`,
        [relPrep.approvalId])).rows[0];
      if (frozen.action_payload.signed_by_email === 'dir2@fixture.invalid') {
        ok('the frozen payload still names the signatory who was approved — it was not rewritten');
      } else bad('the payload was rewritten during the refusal', frozen.action_payload.signed_by_email);
      if (frozen.released_at === null) ok('and the action remains unreleased');
      else bad('the action was released anyway');
      await q(`UPDATE users SET is_active = 1 WHERE id = 'sig-dir2'`);
    }

    // Restore a sane signatory for everything that follows.
    await freshUsers([['sig-principal', 'principal@fixture.invalid', 'Fixture Principal', 'super_admin', 1]]);
    await authorize('sig-principal');

    // ══ THE COPY CONTACT IS ALSO RESOLVED, NOT HARDCODED ═══════════════════
    //
    // "Both of us handle it" — the signatory signs, the principal is copied. A hardcoded address
    // here would recreate the departed-director defect in a different field, so it is resolved
    // from role like the signatory, and frozen into the payload like everything else approved.
    // ⚠️ THIS SECTION WAS INVERTED 2026-12-05, NOT DELETED.
    //
    // It asserted that EXACTLY ONE copy contact is resolved and that it is the principal. Owner
    // policy (Option B): "Do not automatically CC Uraj or another employee." So the resolver no
    // longer reads the roster at all, and the assertion is now that NOBODY is copied.
    //
    // Keeping the section matters more than the individual assertions. What it is really for is
    // the boundary checks underneath — an out-of-domain recipient is refused, a departed admin is
    // not copied, no literal address is hardcoded — and those must keep running against an empty
    // list, because "empty" has to be a MEASURED outcome rather than a call that disappeared.
    note('nobody is copied automatically, and the recipient boundary still holds');
    {
      await freshUsers([
        ['sig-dir', 'newdir@abiozen.invalid', 'A New Director', 'procurement_director', 1],
        ['sig-principal', 'principal@fixture.invalid', 'Fixture Principal', 'super_admin', 1],
        ['sig-gone-admin', 'goneadmin@abiozen.invalid', 'A Departed Admin', 'admin', 0],
      ]);
      await authorize('sig-principal');
      // A SECOND admin, at a different company's domain — the exact shape that reached the first
      // real preparation, where `.slice(0, 2)` copied an adificetechnologies.com address onto an
      // Abiozen supplier letter nobody had asked to include.
      await q(`INSERT INTO users (id, email, name, role, is_active)
               VALUES ('sig-other-admin','other@elsewhere.invalid','Another Admin','admin',1)
               ON CONFLICT (id) DO UPDATE SET is_active = 1`);
      if (!ids.users.includes('sig-other-admin')) ids.users.push('sig-other-admin');

      // THE ROSTER IS POPULATED WITH EVERY SHAPE THAT USED TO BE SELECTABLE — an active
      // super_admin, an active admin at another domain, a departed admin — and the answer must
      // still be nobody.
      const cc = await freshRfq.resolveCopyContacts(deps, null);
      if (Array.isArray(cc) && cc.length === 0) {
        ok('NOBODY is copied — the roster is not read, so no role grant can add a recipient');
      } else bad(`${cc.length} copy contact(s) were inferred; none may be`, JSON.stringify(cc));

      const ccSelf = await freshRfq.resolveCopyContacts(deps,
        { id: 'sig-principal', email: 'principal@fixture.invalid' });
      if (ccSelf.length === 0) {
        ok('and passing a signatory does not produce one either');
      } else bad('a copy contact appeared when a signatory was supplied', JSON.stringify(ccSelf));

      // ── THE BOUNDARY CHECK IS STILL LOAD-BEARING ─────────────────────────
      //
      // An empty resolver is not the same as a safe one: a copy list can still arrive through
      // `deps.copyContacts`, which is the only remaining route and exists so this gate can be
      // exercised. If the verification were skipped because the list is "always empty now", a
      // future caller supplying one would face no check at all.
      {
        const foreign = [{ id: 'cc-foreign', name: 'An Admin Elsewhere',
          email: 'admin@someothercompany.invalid', role: 'super_admin' }];
        const v = freshRfq.verifyRecipientPolicy({
          to: 'info@supplier.invalid', cc: foreign, bcc: [],
          signatory: { id: 'sig-dir', email: 'newdir@abiozen.invalid' },
          supplier: { contact_email: 'info@supplier.invalid' } });
        if (v && v.reason === 'copied_recipient_outside_company_boundary') {
          ok('an out-of-domain recipient is still refused on the company boundary');
        } else bad('an out-of-domain recipient passed the policy', JSON.stringify(v));
      }

      // And no literal address survives in the resolver.
      const rfqSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'office', 'procurement-rfq.js'), 'utf8');
      // SLICED TO THE END OF THE FUNCTION, not to a named later section. The end anchor used to
      // name the recipient-verification block; new sections were then added between the two and
      // the slice swallowed their commentary, which legitimately discusses the
      // adificetechnologies.com address from the incident. The control fired on a comment. Ending
      // at the next top-level section marker measures the resolver itself however the file is
      // reordered.
      const resolverStart = rfqSrc.indexOf('async function resolveCopyContacts');
      const nextSection = rfqSrc.indexOf('\n// ── ', resolverStart);
      const resolver = rfqSrc.slice(resolverStart, nextSection === -1 ? undefined : nextSection);
      if (resolverStart === -1 || nextSection === -1) bad('the copy-resolver slice anchors are stale');
      if (!resolver || resolver.length < 80) bad('the copy-resolver slice is stale — this control is reading nothing');
      if (resolver.includes('async function renderGovernedRFQ')) bad('the slice overran the resolver');
      if (/@abiozen\.com|@adificetechnologies\.com/.test(resolver)) {
        bad('a literal company address is hardcoded in the copy resolver — the same defect, new field');
      } else ok('no literal address appears in the copy resolver');
      // It must also not read the roster. A SELECT here is how a recipient creeps back in.
      if (!/FROM users/.test(resolver)) {
        ok('and the resolver issues no query at all — there is nothing left to get wrong');
      } else bad('the copy resolver reads the users roster again', resolver.slice(0, 200));

      // Frozen into the payload — and what is frozen is an EMPTY list.
      const OCC = `k56-cc-${crypto.randomUUID()}`;
      await scope.createObjective({ id: OCC, companyId: A, objective: 'CC fixture', priority: 'P3',
        kpiMetric: 'q', kpiTarget: 1, deadline: '2026-12-31', budgetUsd: 5,
        autonomyTier: 'supervised', approvalPolicy: 'all_consequential', createdBy: 'test' }, deps);
      ids.objectives.push(OCC);
      await scope.setObjectiveStatus(Object.freeze({ companyId: A, objectiveId: OCC, runId: null }),
        { id: OCC, status: 'active' }, deps);
      await q(`INSERT INTO suppliers (id, name, country, contact_email)
               VALUES ('sup-cc','CC Labs','India','cc@sup.invalid') ON CONFLICT (id) DO NOTHING`);
      const ccPrep = await freshRfq.runGovernedProcurement({ objectiveId: OCC, rfqId: 'rfq-k56',
        supplierId: 'sup-cc' }, { ...deps, guard: allowingGuard });
      if (!ccPrep.ok) bad('the CC preparation failed', ccPrep.refusal);
      else {
        ids.runs.push(ccPrep.runId); ids.approvals.push(ccPrep.approvalId);
        const pl = (await q(`SELECT action_payload FROM office_approvals WHERE id=$1`,
          [ccPrep.approvalId])).rows[0].action_payload;
        if (Array.isArray(pl.cc) && pl.cc.length === 0) {
          ok('the frozen payload carries an EMPTY copy list — recorded, not absent');
        } else bad('the payload copy list is not empty', JSON.stringify(pl.cc));
        if (pl.signed_by_email === 'principal@fixture.invalid') {
          ok('and the authorized principal is the only person on the letter');
        } else bad('the frozen signatory is wrong', JSON.stringify(pl.signed_by_email));
      }
    }
    await freshUsers([['sig-principal', 'principal@fixture.invalid', 'Fixture Principal', 'super_admin', 1]]);
    await authorize('sig-principal');

    // K8 must recognize the workflow by name, independent of which modules are loaded.
    {
      const freshAutonomy = require('../src/lib/autonomy');
      const wf = freshAutonomy.knownScopeKeys('workflow') || [];
      const ag = freshAutonomy.knownScopeKeys('agent') || [];
      if (wf.includes('governed-rfq-generation')) ok('§12 K8 recognizes workflow:governed-rfq-generation');
      else bad('§12 K8 does not recognize the governed RFQ workflow — an operator could not stop it by name');
      if (wf.includes('objective-review')) ok('§12 K8 recognizes workflow:objective-review without executive-agent being loaded');
      else bad('§12 objective-review is still invisible unless its module happens to be required');
      if (ag.includes('procurement-agent')) ok('§12 K8 recognizes agent:procurement-agent');
      else bad('§12 K8 does not recognize agent:procurement-agent');
    }

    // ══ MUTATION CONTROLS ══════════════════════════════════════════════════
    note('mutation controls: disable each mechanism, prove the defect returns');
    const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    const LLM = path.join(__dirname, '..', 'src', 'lib', 'llm.js');
    const RFQF = path.join(__dirname, '..', 'src', 'lib', 'office', 'procurement-rfq.js');
    const SCOPEF = path.join(__dirname, '..', 'src', 'lib', 'office', 'scope.js');
    const fresh = (p2) => { for (const k of Object.keys(require.cache)) if (k.includes(p2)) delete require.cache[k]; };

    // M1 — restore the old "unknown is zero" behaviour.
    let before = sha(LLM); let src = fs.readFileSync(LLM, 'utf8');
    const n1 = `  if (!usage) return { costUsd: null, costKnown: false };`;
    if (!src.includes(n1)) bad('M1 could not locate the unknown-cost branch — the control is stale');
    else {
      fs.writeFileSync(LLM, src.replace(n1, `  if (!usage) return { costUsd: 0, costKnown: true };`));
      try {
        fresh(path.join('src', 'lib', 'llm.js'));
        const mutated = require('../src/lib/llm');
        const bad1 = mutated.costOf(null, 'claude-haiku-4-5-20251001');
        if (bad1.costUsd !== 0 || bad1.costKnown !== true) bad('M1 the mutation did not take');
        else ok('M1 reverting C1 makes an unmeasurable call cost $0.00 and claim to be measured — the fix is load-bearing');
      } finally { fs.writeFileSync(LLM, src); fresh(path.join('src', 'lib', 'llm.js')); }
    }
    if (sha(LLM) !== before) bad('M1 llm.js was NOT restored byte-for-byte');
    else ok('M1 llm.js restored, verified by content hash');

    // M2 — remove the AbortController signal. The hanging call must then NOT terminate.
    before = sha(LLM); src = fs.readFileSync(LLM, 'utf8');
    const n2 = `      signal: controller.signal,`;
    if (!src.includes(n2)) bad('M2 could not locate the abort signal — the control is stale');
    else {
      fs.writeFileSync(LLM, src.replace(n2, ''));
      try {
        fresh(path.join('src', 'lib', 'llm.js'));
        fresh(path.join('src', 'lib', 'office', 'ai.js'));
        const mutatedAi = require('../src/lib/office/ai');
        mode = 'hang';
        const race = await Promise.race([
          mutatedAi.governedCall(ctx, { capability: 'fast', prompt: 'x', timeoutMs: 1200 }, deps).then(() => 'returned'),
          new Promise((res) => setTimeout(() => res('still-hanging'), 3000)),
        ]);
        if (race === 'returned') bad('M2 without the abort signal the call still terminated — the signal may not be what bounds it');
        else ok('M2 without the abort signal a never-responding provider HANGS PAST its ceiling — the signal is load-bearing');
      } finally {
        fs.writeFileSync(LLM, src);
        fresh(path.join('src', 'lib', 'llm.js'));
        fresh(path.join('src', 'lib', 'office', 'ai.js'));
        mode = 'normal';
      }
    }
    if (sha(LLM) !== before) bad('M2 llm.js was NOT restored byte-for-byte');
    else ok('M2 llm.js restored, verified by content hash');

    // M3 — remove the identity containment check.
    before = sha(RFQF); src = fs.readFileSync(RFQF, 'utf8');
    const n3 = `  const violation = identityContainment(ai.text, { approvedCas, filedCas });`;
    if (!src.includes(n3)) bad('M3 could not locate the containment call — the control is stale');
    else {
      fs.writeFileSync(RFQF, src.replace(n3, `  const violation = null;`));
      try {
        fresh(path.join('src', 'lib', 'office', 'procurement-rfq.js'));
        const mutatedRfq = require('../src/lib/office/procurement-rfq');
        mode = 'wrong-cas';
        const leaked = await mutatedRfq.renderGovernedRFQ(ctx, {
          approvedMol: { ...approvedMol, cas_number: '27203-92-5' }, supplier, rfqId: 'rfq-1',
          filedCas: '36282-47-0',
        }, deps);
        if (!leaked.ok) bad('M3 the contradicting CAS was still refused with containment removed', leaked.detail);
        else if (!/36282-47-0/.test(leaked.body)) bad('M3 the mutation did not actually produce the contradicting text');
        else ok('M3 without containment, an RFQ carrying a CAS the identity decision REFUSED becomes sendable — the check is load-bearing');
      } finally {
        fs.writeFileSync(RFQF, src);
        fresh(path.join('src', 'lib', 'office', 'procurement-rfq.js'));
        mode = 'normal';
      }
    }
    if (sha(RFQF) !== before) bad('M3 procurement-rfq.js was NOT restored byte-for-byte');
    else ok('M3 procurement-rfq.js restored, verified by content hash');

    // ══ K5 ACTIVATED: THE GOVERNED CALL IS NOW REFUSED WHEN A CAP IS GONE ═══
    //
    // Before activation `enforce()` had no production caller and nothing was refused. These prove
    // the wiring, on fixtures — per Rule 7 no threshold is ever consumed in production to watch it
    // bite.
    //
    // WHAT THESE PROVE AND WHAT THEY DO NOT. The OBJECTIVE cap is driven end to end through
    // governedCall, because a fixture objective can be given a budget small enough to exhaust for
    // a fraction of a cent. The ENTERPRISE cap is $100/day and is proven at the enforce /
    // enforceHierarchy layer above, not through governedCall, because reaching it end to end would
    // mean spending $100 — and governedCall deliberately exposes NO cap parameter, so a caller
    // cannot raise or lower its own ceiling. That boundary is stated rather than blurred.
    note('K5 ACTIVATED: both caps are now enforced before the provider is reached');
    mode = 'normal';

    // An objective with a budget so small that one stubbed call exhausts it.
    const OTIGHT = `k56-tight-${crypto.randomUUID()}`;
    await scope.createObjective({
      id: OTIGHT, companyId: A, objective: 'Budget activation fixture — tiny budget',
      priority: 'P3', kpiMetric: 'calls', kpiTarget: 1, deadline: '2026-12-31',
      // 0.01, not 0.0001: objectives.budget_usd is NUMERIC(12,2), so anything finer ROUNDS TO
      // $0.00 — and the new $0 guard then refuses everything, which is how this fixture's first
      // version failed. A budget the column cannot represent is not a small budget.
      budgetUsd: 0.01, autonomyTier: 'supervised', approvalPolicy: 'all_consequential',
      createdBy: 'test',
    }, deps);
    ids.objectives.push(OTIGHT);
    await scope.setObjectiveStatus(Object.freeze({ companyId: A, objectiveId: OTIGHT, runId: null }),
      { id: OTIGHT, status: 'active' }, deps);
    const tightRun = await beginObjectiveRun({ objectiveId: OTIGHT, trigger: 'office',
      workflow: 'budget-activation-fixture', agent: 'test-agent', maxRuntimeMinutes: 5 }, deps);
    ids.runs.push(tightRun.runId);
    await L.startRun(tightRun.runId);
    const tightCtx = tightRun.context;

    // First call: inside budget, so it must succeed and be accounted.
    const t1 = await ai.governedCall(tightCtx, { capability: 'fast', prompt: 'hi', maxTokens: 20,
      workflow: 'budget-activation-fixture', agent: 'test-agent' }, deps);
    if (t1.ok) ok('a call within the objective budget proceeds and is accounted');
    else bad('the first in-budget call was refused', t1.error);

    // Now exhaust the budget EXPLICITLY rather than by making ~57 real calls at haiku rates.
    // The cost row is the thing the budget reads, so filing one is the honest way to put the
    // objective over its cap — and it keeps this test independent of provider pricing, which is
    // not the subject under test and would silently change the meaning of a pass.
    const beforeRows = (await q(
      `SELECT COUNT(*)::int n FROM office_cost_ledger WHERE run_id = $1`, [tightRun.runId])).rows[0].n;
    await scope.recordCost(tightCtx, { runId: tightRun.runId, provider: 'anthropic',
      model: 'claude-haiku-4-5-20251001', tokensInput: 1000, tokensOutput: 1000,
      costUsd: 0.02, costKnown: true, agent: 'test-agent', workflow: 'budget-activation-fixture' }, deps);

    const t2 = await ai.governedCall(tightCtx, { capability: 'fast', prompt: 'hi again', maxTokens: 20,
      workflow: 'budget-activation-fixture', agent: 'test-agent' }, deps);
    if (!t2.ok && t2.refusedBy === 'budget' && t2.budgetScope === 'objective') {
      ok(`the next call is REFUSED by the objective cap: ${t2.error}`);
    } else bad('an exhausted objective budget did NOT refuse the governed call', JSON.stringify({ ok: t2.ok, err: t2.error }));

    // A refusal must not file a cost row: nothing reached the provider, so nothing is owed.
    // A DELTA against what was already there, not an absolute count: an absolute becomes false
    // the moment anything else legitimately files a row, and the obvious fix for a failing
    // absolute is to widen it.
    const afterRows = (await q(
      `SELECT COUNT(*)::int n FROM office_cost_ledger WHERE run_id = $1`, [tightRun.runId])).rows[0].n;
    if (afterRows === beforeRows + 1) ok('the refusal filed NO cost row — only the exhausting row I wrote myself');
    else bad(`the refused call changed the ledger: ${beforeRows} → ${afterRows} (expected +1 from my own row only)`);

    // And the text is withheld, not returned with a warning.
    if (t2.text === null) ok('a budget refusal withholds the text rather than returning it with a note');
    else bad('a refused call still returned text');

    // ── NEVER REFUSED: an accounting limit must not become an outage ─────────
    for (const crit of ['critical', 'recovery', 'observability']) {
      const ex = await ai.governedCall(tightCtx, { capability: 'fast', prompt: 'urgent', maxTokens: 20,
        workflow: 'budget-activation-fixture', agent: 'test-agent', criticality: crit }, deps);
      if (ex.ok) ok(`${crit} work still runs with the objective budget exhausted`);
      else bad(`${crit} work was refused by a spend limit — the limit has become an outage`, ex.error);
    }

    // ── THE STRICTER DEFAULT ────────────────────────────────────────────────
    // A caller that forgets to declare criticality must get the REFUSED path, not the exempt one.
    const forgot = await ai.governedCall(tightCtx, { capability: 'fast', prompt: 'x', maxTokens: 20,
      workflow: 'budget-activation-fixture', agent: 'test-agent' }, deps);
    if (!forgot.ok && forgot.refusedBy === 'budget') ok('omitting criticality defaults to routine — refused, not silently exempt');
    else bad('a call with no declared criticality was treated as exempt');

    // ── A $0 OBJECTIVE BUDGET IS NOT UNLIMITED ──────────────────────────────
    // This was a live defect: fraction was `budget > 0 ? spent/budget : 0`, so an objective given
    // exactly $0 produced tier 'ok' and could spend without limit — the strictest budget a CEO can
    // set was the one with no enforcement at all.
    const OZERO = `k56-zero-${crypto.randomUUID()}`;
    await scope.createObjective({
      id: OZERO, companyId: A, objective: 'Zero-budget fixture', priority: 'P3',
      kpiMetric: 'calls', kpiTarget: 1, deadline: '2026-12-31', budgetUsd: 0,
      autonomyTier: 'supervised', approvalPolicy: 'all_consequential', createdBy: 'test',
    }, deps);
    ids.objectives.push(OZERO);
    await scope.setObjectiveStatus(Object.freeze({ companyId: A, objectiveId: OZERO, runId: null }),
      { id: OZERO, status: 'active' }, deps);
    const zRun = await beginObjectiveRun({ objectiveId: OZERO, trigger: 'office',
      workflow: 'budget-activation-fixture', agent: 'test-agent', maxRuntimeMinutes: 5 }, deps);
    ids.runs.push(zRun.runId);
    await L.startRun(zRun.runId);
    const zeroCall = await ai.governedCall(zRun.context, { capability: 'fast', prompt: 'x', maxTokens: 20,
      workflow: 'budget-activation-fixture', agent: 'test-agent' }, deps);
    if (!zeroCall.ok && zeroCall.refusedBy === 'budget') ok(`a $0 objective budget permits NO spend: ${zeroCall.error}`);
    else bad('a $0 objective budget allowed an AI call — $0 is being read as unlimited');

    // ── THE CEILING IS NOT CALLER-SUPPLIED ──────────────────────────────────
    // The objective's budget is read from the resolved context, which read it from the stored row.
    // An agent passing a bigger number in its spec must not be able to buy itself more room.
    const forged = await ai.governedCall(tightCtx, { capability: 'fast', prompt: 'x', maxTokens: 20,
      workflow: 'budget-activation-fixture', agent: 'test-agent',
      budgetUsd: 1000, objectiveBudgetUsd: 1000, capUsd: 1000 }, deps);
    if (!forged.ok && forged.refusedBy === 'budget') ok('a spec carrying its own budget is ignored — the ceiling comes from the stored objective');
    else bad('a caller raised its own spending ceiling through the spec');

    // M4 — remove the approved predicate from the arbitrated release claim.
    //
    // This control originally mutated approval.js. The predicate has since MOVED to scope.js —
    // the scope-discipline check refused to exempt approval.js as product code — and the control
    // reported itself STALE rather than passing on a file that no longer held the predicate. That
    // is the whole purpose of the staleness branch: a mutation control pointed at the wrong file
    // proves nothing, and silence would have looked like success.
    before = sha(SCOPEF); src = fs.readFileSync(SCOPEF, 'utf8');
    // The anchor moved when ruling §2 split authorization from the execution claim: the predicate
    // list gained `release_claimed_at IS NULL`. The control reported itself STALE rather than
    // passing on text that no longer existed — which is the entire reason that branch is there.
    const n4 = `        AND status = 'approved'\n        AND release_claimed_at IS NULL`;
    if (!src.includes(n4)) bad('M4 could not locate the approved predicate — the control is stale');
    else {
      fs.writeFileSync(SCOPEF, src.replace(n4, `        AND release_claimed_at IS NULL`));
      try {
        fresh(path.join('src', 'lib', 'office', 'scope.js'));
        fresh(path.join('src', 'lib', 'office', 'approval.js'));
        const mutatedApp = require('../src/lib/office/approval');
        const p2 = await mutatedApp.prepare(ctx, { actionKind: 'send_rfq_email_m4',
          actionPayload: { body: 'x' }, reason: 'M4 control: prove the approved predicate is load-bearing' }, deps);
        ids.approvals.push(p2.approvalId);
        // consequential:false isolates the predicate under test. With the gate active this run's
        // unmeasured AI cost refuses first, so the mutation could not be measured at all — the
        // control would report "still refused" and look like the predicate was not load-bearing.
        const leak = await mutatedApp.release(ctx, { approvalId: p2.approvalId, releasedBy: 'agent', consequential: false }, deps);
        if (!leak.released) bad('M4 the pending approval was still refused — the predicate may not be what blocks it');
        else ok('M4 without the approved predicate a PENDING action releases — approval-before-action is load-bearing');
      } finally {
        fs.writeFileSync(SCOPEF, src);
        fresh(path.join('src', 'lib', 'office', 'scope.js'));
        fresh(path.join('src', 'lib', 'office', 'approval.js'));
      }
    }
    if (sha(SCOPEF) !== before) bad('M4 scope.js was NOT restored byte-for-byte');
    else ok('M4 scope.js restored, verified by content hash');

    // M5 — remove the budget gate from the governed call.
    //
    // Activation is only real if its absence is detectable. Without this control, "the budget is
    // active" would rest on a passing test that might be passing for another reason — which is
    // Defect 5 in the verification standard, and the reason Rule 6 exists.
    const AIF = path.join(__dirname, '..', 'src', 'lib', 'office', 'ai.js');
    before = sha(AIF); src = fs.readFileSync(AIF, 'utf8');
    const n5 = '  if (!budgetDecision.allow) {';
    if (!src.includes(n5)) bad('M5 could not locate the budget gate in ai.js — the control is stale');
    else {
      fs.writeFileSync(AIF, src.replace(n5, '  if (false && !budgetDecision.allow) {'));
      try {
        fresh(path.join('src', 'lib', 'office', 'ai.js'));
        const mutatedAi = require('../src/lib/office/ai');
        // The same exhausted objective that was refused a moment ago.
        const leak = await mutatedAi.governedCall(tightCtx, { capability: 'fast', prompt: 'x',
          maxTokens: 20, workflow: 'budget-activation-fixture', agent: 'test-agent' }, deps);
        if (leak.ok) {
          ok('M5 without the gate an EXHAUSTED objective budget still buys AI calls — the gate is load-bearing');
          // Clean up the row the mutated build was able to write.
          await q(`DELETE FROM office_cost_ledger WHERE run_id = $1 AND id = (
                     SELECT MAX(id) FROM office_cost_ledger WHERE run_id = $1)`, [tightRun.runId]);
        } else if (leak.refusedBy === 'budget') {
          bad('M5 the call was STILL refused by the budget with the gate disabled — the control is not '
            + 'measuring what it claims, or the gate exists in a second place');
        } else {
          bad('M5 the call failed for an unrelated reason, so the gate was never measured', leak.error);
        }
      } finally {
        fs.writeFileSync(AIF, src);
        fresh(path.join('src', 'lib', 'office', 'ai.js'));
      }
    }
    if (sha(AIF) !== before) bad('M5 ai.js was NOT restored byte-for-byte');
    else ok('M5 ai.js restored, verified by content hash');

    // ══ AN UNEXPECTED RECIPIENT STOPS BEFORE THE PROVIDER IS INVOKED ═══════
    //
    //   "If any unexpected recipient appears: STOP BEFORE PROVIDER INVOCATION."
    //
    // The first real preparation did the opposite by construction: it resolved the copy list AFTER
    // generating the letter, so a recipient nobody authorized cost a provider call, a ledger row
    // and a prepared artefact a human had to read and reject. This proves the order changed.
    //
    // THE ASSERTION IS DELIBERATELY FOUR-PART, because a refusal alone would not distinguish this
    // gate from any of the ones around it:
    //   1. the refusal is `recipient_policy_violation` with the exact recipient reason
    //   2. THE PROVIDER WAS NEVER CALLED — counted, not inferred
    //   3. no approval row exists, so no human is asked to judge an unauthorized recipient
    //   4. no cost row exists, because nothing was spent
    note('an unexpected recipient stops the preparation before any provider call');
    {
      const ORP = `k56-recip-${crypto.randomUUID()}`;
      await scope.createObjective({ id: ORP, companyId: A, objective: 'Recipient policy fixture',
        priority: 'P3', kpiMetric: 'q', kpiTarget: 1, deadline: '2026-12-31', budgetUsd: 5,
        autonomyTier: 'supervised', approvalPolicy: 'all_consequential', createdBy: 'test' }, deps);
      ids.objectives.push(ORP);
      await scope.setObjectiveStatus(Object.freeze({ companyId: A, objectiveId: ORP, runId: null }),
        { id: ORP, status: 'active' }, deps);
      await q(`INSERT INTO suppliers (id, name, country, contact_email)
               VALUES ('sup-recip','Recipient Labs','India','recip@sup.invalid')
               ON CONFLICT (id) DO NOTHING`);

      // EVERY PREREQUISITE IS CONSTRUCTED HERE, not inherited. The first version of this case
      // asserted the principal was copied and found an EMPTY copy list, because an earlier case
      // had left the users table without an active super_admin. That is the gate-contamination
      // pattern in its quietest form: the gate under test was never the thing being measured.
      await freshUsers([
        ['sig-principal', 'principal@fixture.invalid', 'Fixture Principal', 'super_admin', 1],
      ]);
      await authorize('sig-principal');
      // ⚠️ The precondition INVERTED with the policy: it used to require exactly one resolved copy
      // contact, and now requires NONE. The precondition itself is the point — this case feeds a
      // deliberately bad recipient through `deps.copyContacts`, and if the resolver were quietly
      // producing one of its own the case would be measuring a mixture.
      const ccNow = await freshRfq.resolveCopyContacts(deps, null);
      if (ccNow.length !== 0) {
        bad('the recipient fixture is not set up as this case assumes — it would measure nothing',
          JSON.stringify(ccNow));
      }

      mode = 'normal';
      const callsBefore = providerCalls;
      // The out-of-domain recipient is INJECTED rather than resolved: the resolver no longer
      // produces one, and the point of this gate is that it refuses an unauthorized recipient
      // however one arrives — a future resolver change, a caller passing its own list, or a user
      // record with an unexpected domain.
      const stopped = await freshRfq.runGovernedProcurement(
        { objectiveId: ORP, rfqId: 'rfq-k56', supplierId: 'sup-recip' },
        { ...deps, guard: allowingGuard,
          copyContacts: [{ id: 'cc-foreign', name: 'An Admin Elsewhere',
            email: 'admin@someothercompany.invalid', role: 'super_admin' }] });
      if (stopped.runId) ids.runs.push(stopped.runId);

      if (stopped.ok) bad('an out-of-domain recipient was PREPARED anyway', JSON.stringify(stopped.copyTo));
      else if (stopped.refusal !== 'recipient_policy_violation') {
        bad('the preparation was refused for an unrelated reason, so the recipient gate was never '
          + 'measured — this is the gate-contamination pattern', stopped.refusal);
      } else if (stopped.recipient_reason !== 'copied_recipient_outside_company_boundary') {
        bad('the recipient gate refused for the wrong recipient reason', stopped.recipient_reason);
      } else ok('an out-of-domain recipient refuses the preparation by name');

      if (providerCalls === callsBefore) ok('AND THE PROVIDER WAS NEVER INVOKED — counted, not inferred');
      else bad(`the provider was called ${providerCalls - callsBefore} time(s) despite the refusal`);

      if (stopped.runId) {
        const apN = (await q(`SELECT COUNT(*)::int n FROM office_approvals WHERE run_id = $1`,
          [stopped.runId])).rows[0].n;
        if (apN === 0) ok('no approval was prepared — no human is asked to judge an unauthorized recipient');
        else bad(`${apN} approval(s) were prepared for a refused recipient set`);

        const costN = (await q(`SELECT COUNT(*)::int n FROM office_cost_ledger WHERE run_id = $1`,
          [stopped.runId])).rows[0].n;
        if (costN === 0) ok('and nothing was spent — no cost row exists');
        else bad(`${costN} cost row(s) exist for a preparation that never reached the provider`);

        const exN = (await q(`SELECT COUNT(*)::int n FROM office_exceptions WHERE run_id = $1`,
          [stopped.runId])).rows[0].n;
        if (exN >= 1) ok('a human is told: an exception is filed for the unexpected recipient');
        else bad('the unexpected recipient was refused silently — nobody is told');
      }

      // THE NEGATIVE CONTROL. The same call with the authorized principal must SUCCEED and must
      // reach the provider — otherwise this case could be passing for a reason unrelated to the
      // recipient set, which is exactly how M4, M7 and two R1 cases passed while measuring nothing.
      const ORP2 = `k56-recip-ok-${crypto.randomUUID()}`;
      await scope.createObjective({ id: ORP2, companyId: A, objective: 'Recipient policy negative control',
        priority: 'P3', kpiMetric: 'q', kpiTarget: 1, deadline: '2026-12-31', budgetUsd: 5,
        autonomyTier: 'supervised', approvalPolicy: 'all_consequential', createdBy: 'test' }, deps);
      ids.objectives.push(ORP2);
      await scope.setObjectiveStatus(Object.freeze({ companyId: A, objectiveId: ORP2, runId: null }),
        { id: ORP2, status: 'active' }, deps);
      await q(`INSERT INTO suppliers (id, name, country, contact_email)
               VALUES ('sup-recip2','Recipient Labs Two','India','recip2@sup.invalid')
               ON CONFLICT (id) DO NOTHING`);

      const callsBefore2 = providerCalls;
      const allowed = await freshRfq.runGovernedProcurement(
        { objectiveId: ORP2, rfqId: 'rfq-k56', supplierId: 'sup-recip2' },
        { ...deps, guard: allowingGuard });
      if (allowed.runId) ids.runs.push(allowed.runId);
      if (!allowed.ok) bad('the policy-compliant preparation was refused', JSON.stringify(allowed));
      else {
        ids.approvals.push(allowed.approvalId);
        ok('THE NEGATIVE CONTROL: the identical call with the resolved principal is PREPARED');
        if (providerCalls > callsBefore2) ok('and that one DID reach the provider — the gate is what stopped the other');
        else bad('the compliant call never reached the provider either, so the gate was not what blocked the first');

        const fr = (await q(`SELECT action_payload FROM office_approvals WHERE id = $1`,
          [allowed.approvalId])).rows[0].action_payload;
        // ⚠️ ONE recipient now, not two. There is no automatic copy contact (owner policy
        // 2026-12-05), so the supplier is the only person on the letter. The property that
        // survives — and is the reason this block exists — is that EVERY recipient is recorded
        // explicitly WITH A REASON, and that the absence of a blind copy is stated rather than
        // implied. An empty list that is recorded is auditable; an absent field is not.
        if (Array.isArray(fr.recipients) && fr.recipients.length === 1) {
          ok('the frozen payload records every recipient explicitly — one, the supplier');
        } else bad('the frozen payload does not record the recipient set', JSON.stringify(fr.recipients));
        const toRec = (fr.recipients || []).find((r) => r.kind === 'to');
        const ccRec = (fr.recipients || []).find((r) => r.kind === 'cc');
        if (toRec && toRec.why) ok('and WHY that recipient is on the letter');
        else bad('a recipient is recorded without a reason', JSON.stringify(fr.recipients));
        if (!ccRec) ok('and no copied recipient is recorded, because none was added');
        else bad('a copied recipient appeared in the frozen payload', JSON.stringify(ccRec));
        if (Array.isArray(fr.bcc) && fr.bcc.length === 0) {
          ok('and that there is no blind copy — absence stated, not implied');
        } else bad('bcc is not explicitly empty in the frozen payload', JSON.stringify(fr.bcc));
        if (Array.isArray(fr.cc) && fr.cc.length === 0) {
          ok('and the copy list is explicitly empty too');
        } else bad('the frozen cc list is not empty', JSON.stringify(fr.cc));
      }
    }

    // ══ THE SENDER IS FROZEN, AND A REJECTED ATTEMPT DOES NOT BURN A SUPPLIER ══
    //
    // Two things proved together because they were found together. The sender was absent from the
    // payload, so correcting it meant re-preparing — and re-preparing was IMPOSSIBLE, because the
    // approval id was `ap-rfq-<rfq>-<supplier>`, one per pair for ever. Three real suppliers were
    // consumed that way in one day by defects in this code: Aurobindo to a copy-list defect, MSN
    // to a departed signatory, and Hetero was about to go to a missing sender. Each time the
    // business intent was unchanged and entirely legitimate.
    note('the sender is frozen into the payload, and a rejected attempt leaves the intent alive');
    {
      await freshUsers([
        ['sig-principal', 'principal@fixture.invalid', 'Fixture Principal', 'super_admin', 1],
      ]);
      await authorize('sig-principal');
      const OS1 = `k56-sender-${crypto.randomUUID()}`;
      await scope.createObjective({ id: OS1, companyId: A, objective: 'Sender fixture', priority: 'P3',
        kpiMetric: 'q', kpiTarget: 1, deadline: '2026-12-31', budgetUsd: 5,
        autonomyTier: 'supervised', approvalPolicy: 'all_consequential', createdBy: 'test' }, deps);
      ids.objectives.push(OS1);
      await scope.setObjectiveStatus(Object.freeze({ companyId: A, objectiveId: OS1, runId: null }),
        { id: OS1, status: 'active' }, deps);
      await q(`INSERT INTO suppliers (id, name, country, contact_email)
               VALUES ('sup-sender','Sender Labs','India','snd@sup.invalid')
               ON CONFLICT (id) DO NOTHING`);

      mode = 'normal';
      const p1 = await freshRfq.runGovernedProcurement(
        { objectiveId: OS1, rfqId: 'rfq-k56', supplierId: 'sup-sender' },
        { ...deps, guard: allowingGuard });
      if (p1.runId) ids.runs.push(p1.runId);
      if (!p1.ok) bad('the sender preparation failed', JSON.stringify(p1));
      else {
        ids.approvals.push(p1.approvalId);
        const pl = (await q(`SELECT action_payload FROM office_approvals WHERE id=$1`,
          [p1.approvalId])).rows[0].action_payload;

        if (pl.from && pl.from_email) ok('the FROM is frozen into the immutable payload');
        else bad('the payload records no sender', JSON.stringify({ from: pl.from, e: pl.from_email }));
        if (pl.from_email === pl.signed_by_email) {
          ok('and the sender IS the signatory — one human identity, and a reply reaches the signer');
        } else bad('the sender and signatory disagree in the payload',
          JSON.stringify({ from: pl.from_email, signed: pl.signed_by_email }));
        if (pl.from === `${pl.signed_by_name} <${pl.signed_by_email}>`) {
          ok('and the display form carries the signatory\'s own name');
        } else bad('the sender display form is not the signatory', pl.from);
        if (pl.sender_provenance) ok('and WHY that sender was chosen is recorded');
        else bad('the sender has no recorded provenance');
        if (pl.attempt === 1 && pl.intent_key === `rfq-k56:sup-sender`) {
          ok('the payload records the business intent and that this is attempt 1');
        } else bad('intent/attempt not recorded', JSON.stringify({ a: pl.attempt, k: pl.intent_key }));

        // ── A PENDING ATTEMPT BLOCKS A SECOND ────────────────────────────
        const p2 = await freshRfq.runGovernedProcurement(
          { objectiveId: OS1, rfqId: 'rfq-k56', supplierId: 'sup-sender' },
          { ...deps, guard: allowingGuard });
        if (p2.runId) ids.runs.push(p2.runId);
        if (!p2.ok && p2.refusal === 'preparation_already_pending') {
          ok('a second preparation while one is PENDING is refused — a human is not asked the '
            + 'same question twice about one supplier');
        } else bad('a second preparation was allowed while one was pending', JSON.stringify(p2));

        // ── REJECT IT, AND THE INTENT IS ALIVE AGAIN ─────────────────────
        await scope.decideApproval(Object.freeze({ companyId: A, objectiveId: OS1, runId: p1.runId }),
          { id: p1.approvalId, decision: 'rejected', resolvedBy: 'ceo',
            resolution: 'Superseded — prepared before sender identity was included in the payload' }, deps);

        const p3 = await freshRfq.runGovernedProcurement(
          { objectiveId: OS1, rfqId: 'rfq-k56', supplierId: 'sup-sender' },
          { ...deps, guard: allowingGuard });
        if (p3.runId) ids.runs.push(p3.runId);
        if (!p3.ok) {
          bad('A REJECTED ATTEMPT STILL BURNS THE SUPPLIER — this is the defect that cost '
            + 'Aurobindo and MSN', JSON.stringify(p3));
        } else {
          ids.approvals.push(p3.approvalId);
          ok('after a REJECTED attempt the same supplier can be prepared again — a defect in our '
            + 'own code no longer spends a real business opportunity');
          if (p3.approvalId !== p1.approvalId) ok('and attempt 2 has its own immutable approval id');
          else bad('attempt 2 reused the approval id of attempt 1');
          const pl3 = (await q(`SELECT action_payload FROM office_approvals WHERE id=$1`,
            [p3.approvalId])).rows[0].action_payload;
          if (pl3.attempt === 2) ok('and records itself as attempt 2 of the same intent');
          else bad('the attempt number did not advance', String(pl3.attempt));
          // THE FIRST ATTEMPT IS UNTOUCHED. Historical evidence, not cleaned up.
          const pl1 = (await q(`SELECT action_payload, status, resolution FROM office_approvals WHERE id=$1`,
            [p1.approvalId])).rows[0];
          if (pl1.status === 'rejected' && pl1.resolution && pl1.action_payload.attempt === 1) {
            ok('and the superseded attempt is preserved exactly, with its resolution');
          } else bad('the superseded attempt was altered', JSON.stringify(pl1.status));

          // ── AN APPROVED, UNRELEASED ATTEMPT BLOCKS A THIRD ─────────────
          await scope.decideApproval(Object.freeze({ companyId: A, objectiveId: OS1, runId: p3.runId }),
            { id: p3.approvalId, decision: 'approved', resolvedBy: 'ceo',
              resolution: 'approved in fixture' }, deps);
          const p4 = await freshRfq.runGovernedProcurement(
            { objectiveId: OS1, rfqId: 'rfq-k56', supplierId: 'sup-sender' },
            { ...deps, guard: allowingGuard });
          if (p4.runId) ids.runs.push(p4.runId);
          if (!p4.ok && p4.refusal === 'preparation_already_approved') {
            ok('an APPROVED and unreleased attempt blocks another — one live authorization per intent');
          } else bad('a preparation was allowed against a live authorization', JSON.stringify(p4));
        }
      }
    }

    // ── MUTATION CONTROLS FOR SIGNATORY INTEGRITY (ruling §14) ─────────────
    const RFQF2 = path.join(__dirname, '..', 'src', 'lib', 'office', 'procurement-rfq.js');
    const APPRF = path.join(__dirname, '..', 'src', 'lib', 'office', 'approval.js');

    // M6 — remove the is_active check: a departed principal must become selectable again.
    //
    // ⚠️ THE ANCHOR MOVED 2026-12-05. It used to be the role ladder's loop
    // (`if (Number(r.is_active) === 1 && r.name && r.email) return r;`), which no longer exists —
    // the ladder was replaced by a company-scoped authorization. The control reported
    // "could not locate the is_active filter — the control is stale" rather than passing on a
    // string it could not find, which is exactly the behaviour wanted from a mutation control
    // whose subject has been refactored: it said so instead of going quietly green.
    //
    // The property is unchanged and is the one the whole signatory design exists for: AN
    // AUTHORIZATION ALONE IS NOT ENOUGH. The authorized principal must also be active right now,
    // because an authorization outlives the person's employment — that is the Palash Das case.
    let before6 = sha(RFQF2); let src6 = fs.readFileSync(RFQF2, 'utf8');
    const n6 = 'if (Number(u.is_active) !== 1) {';
    if (!src6.includes(n6)) bad('M6 could not locate the active-principal check — the control is stale');
    else {
      fs.writeFileSync(RFQF2, src6.replace(n6, 'if (false) {'));
      try {
        fresh(path.join('src', 'lib', 'office', 'procurement-rfq.js'));
        await freshUsers([['sig-gone', 'departed@fixture.invalid', 'A Departed Principal', 'super_admin', 0]]);
        // AUTHORIZED, and inactive. With the check intact this refuses with user_inactive; with it
        // removed the authorization alone carries them onto the letter.
        await authorize('sig-gone', { name: 'A Departed Principal', email: 'departed@fixture.invalid' });
        const mutated = require('../src/lib/office/procurement-rfq');
        const who = await mutated.resolveSignatory(A, deps);
        if (who && who.email === 'departed@fixture.invalid') {
          ok('M6 without the active check a DEPARTED principal signs again — the check is load-bearing');
        } else bad('M6 the departed principal was still not selected, so the check was not measured', JSON.stringify(who));
      } finally {
        fs.writeFileSync(RFQF2, src6);
        fresh(path.join('src', 'lib', 'office', 'procurement-rfq.js'));
      }
    }
    if (sha(RFQF2) !== before6) bad('M6 procurement-rfq.js was NOT restored byte-for-byte');
    else ok('M6 procurement-rfq.js restored, verified by content hash');

    // M7 — remove the release-time revalidation: an approved letter from a departed signatory
    // must become releasable, which is the whole point of the check.
    let before7 = sha(APPRF); let src7 = fs.readFileSync(APPRF, 'utf8');
    const n7 = "      if (!still || Number(still.is_active) !== 1) {";
    if (!src7.includes(n7)) bad('M7 could not locate the release revalidation — the control is stale');
    else {
      fs.writeFileSync(APPRF, src7.replace(n7, '      if (false) {'));
      try {
        fresh(path.join('src', 'lib', 'office', 'approval.js'));
        const mutatedAppr = require('../src/lib/office/approval');
        // A FRESH COMPANY, to isolate the control. Company A has unmeasured AI calls from the C1
        // tests, and consequentialReleaseGate refuses on unprovable spend — so with the signatory
        // check disabled the release was refused as budget_enterprise and the control measured
        // nothing. That is the same masking twice over, and the fix is to remove the unrelated
        // reason rather than to weaken the gate.
        const C7 = `k56-coc-${crypto.randomUUID()}`;
        await q(`INSERT INTO companies (id, slug, display_name) VALUES ($1,$1,$1)`, [C7]);
        ids.companies.push(C7);
        const ORL2 = `k56-rel2-${crypto.randomUUID()}`;
        // Authorized under C7, not A — see the note on `authorize`'s companyId parameter.
        await freshUsers([['sig-dir3', 'dir3@fixture.invalid', 'Third Principal', 'super_admin', 1]]);
        await authorize('sig-dir3', { name: 'Third Principal', email: 'dir3@fixture.invalid' }, C7);
        await scope.createObjective({ id: ORL2, companyId: C7, objective: 'M7 fixture', priority: 'P3',
          kpiMetric: 'q', kpiTarget: 1, deadline: '2026-12-31', budgetUsd: 5,
          autonomyTier: 'supervised', approvalPolicy: 'all_consequential', createdBy: 'test' }, deps);
        ids.objectives.push(ORL2);
        await scope.setObjectiveStatus(Object.freeze({ companyId: C7, objectiveId: ORL2, runId: null }),
          { id: ORL2, status: 'active' }, deps);
        // A DISTINCT supplier: the approval id is deterministic on (rfq, supplier), so reusing
        // sup-rel collided with test 7's approval on the primary key — and because the throw
        // happened after the run was created but before its id was tracked, cleanup then hit an
        // FK violation deleting the objective. One cause, two failures.
        await q(`INSERT INTO suppliers (id, name, country, contact_email)
                 VALUES ('sup-rel2','Release Labs Two','India','z@rel2.invalid')
                 ON CONFLICT (id) DO NOTHING`);
        const p7 = await freshRfq.runGovernedProcurement({ objectiveId: ORL2, rfqId: 'rfq-k56',
          supplierId: 'sup-rel2' }, { ...deps, guard: allowingGuard });
        if (!p7.ok) bad('M7 fixture could not be prepared', p7.refusal);
        else {
          ids.runs.push(p7.runId); ids.approvals.push(p7.approvalId);
          const c7 = Object.freeze({ companyId: C7, objectiveId: ORL2, runId: p7.runId });
          await scope.decideApproval(c7, { id: p7.approvalId, decision: 'approved',
            resolvedBy: 'ceo', resolution: 'M7 control: approved while active' }, deps);
          await q(`UPDATE users SET is_active = 0 WHERE id = 'sig-dir3'`);
          const leak7 = await mutatedAppr.release(c7, { approvalId: p7.approvalId,
            releasedBy: 'agent', consequential: true, objectiveId: ORL2, objectiveBudgetUsd: 5 }, deps);
          if (leak7.released) {
            ok('M7 without the revalidation an approved letter from a DEPARTED signatory releases — the check is load-bearing');
          } else if (leak7.reason === 'signatory_no_longer_active') {
            bad('M7 release was STILL refused for the signatory with the check disabled — the control is not measuring it');
          } else bad(`M7 release failed for an unrelated reason (${leak7.reason}), so the check was never measured`, leak7.detail);
          await q(`UPDATE users SET is_active = 1 WHERE id = 'sig-dir3'`);
        }
      } finally {
        fs.writeFileSync(APPRF, src7);
        fresh(path.join('src', 'lib', 'office', 'approval.js'));
      }
    }
    if (sha(APPRF) !== before7) bad('M7 approval.js was NOT restored byte-for-byte');
    else ok('M7 approval.js restored, verified by content hash');

    // M12 — remove the recipient-policy gate. An unauthorized recipient must then reach a frozen,
    // approvable payload, which is exactly what happened on the first real preparation.
    //
    // THE MUTATION TARGETS THE CALL, NOT THE POLICY FUNCTION. Breaking verifyRecipientPolicy would
    // prove the function matters; breaking the call proves it is REACHED on the path that prepares
    // a real letter. The first version of the signatory control made that mistake and measured a
    // function nothing was using.
    let before12 = sha(RFQF2); let src12 = fs.readFileSync(RFQF2, 'utf8');
    const n12 = '  const recipientViolation = verifyRecipientPolicy({';
    if (!src12.includes(n12)) bad('M12 could not locate the recipient-policy call — the control is stale');
    else {
      // `false &&` SHORT-CIRCUITS: the arguments still parse, and verifyRecipientPolicy is never
      // called. The first attempt used `(() => null)() || verifyRecipientPolicy({`, which still
      // calls it — the mutation did not take, the case failed honestly, and that is what a
      // mutation control is for.
      fs.writeFileSync(RFQF2, src12.replace(n12,
        '  const recipientViolation = false && verifyRecipientPolicy({'));
      try {
        fresh(path.join('src', 'lib', 'office', 'procurement-rfq.js'));
        const mutated = require('../src/lib/office/procurement-rfq');
        const OM12 = `k56-m12-${crypto.randomUUID()}`;
        await scope.createObjective({ id: OM12, companyId: A, objective: 'M12 fixture', priority: 'P3',
          kpiMetric: 'q', kpiTarget: 1, deadline: '2026-12-31', budgetUsd: 5,
          autonomyTier: 'supervised', approvalPolicy: 'all_consequential', createdBy: 'test' }, deps);
        ids.objectives.push(OM12);
        await scope.setObjectiveStatus(Object.freeze({ companyId: A, objectiveId: OM12, runId: null }),
          { id: OM12, status: 'active' }, deps);
        await q(`INSERT INTO suppliers (id, name, country, contact_email)
                 VALUES ('sup-m12','M12 Labs','India','m12@sup.invalid') ON CONFLICT (id) DO NOTHING`);
        mode = 'normal';
        await freshUsers([
          ['sig-principal', 'principal@fixture.invalid', 'Fixture Principal', 'super_admin', 1],
        ]);
        await authorize('sig-principal');
        const leak = await mutated.runGovernedProcurement(
          { objectiveId: OM12, rfqId: 'rfq-k56', supplierId: 'sup-m12' },
          { ...deps, guard: allowingGuard,
            copyContacts: [{ id: 'cc-foreign', name: 'An Admin Elsewhere',
              email: 'admin@someothercompany.invalid', role: 'super_admin' }] });
        if (leak.runId) ids.runs.push(leak.runId);
        if (!leak.ok) {
          bad('M12 the preparation still failed with the gate removed, so the gate was not what '
            + 'blocks an unauthorized recipient', leak.refusal);
        } else {
          ids.approvals.push(leak.approvalId);
          const pl = (await q(`SELECT action_payload FROM office_approvals WHERE id=$1`,
            [leak.approvalId])).rows[0].action_payload;
          if ((pl.cc || []).includes('admin@someothercompany.invalid')) {
            ok('M12 without the gate an address at ANOTHER COMPANY\'S DOMAIN reaches a frozen, '
              + 'approvable supplier letter — the gate is load-bearing');
          } else bad('M12 the mutation did not actually place the foreign recipient', JSON.stringify(pl.cc));
        }
      } finally {
        fs.writeFileSync(RFQF2, src12);
        fresh(path.join('src', 'lib', 'office', 'procurement-rfq.js'));
      }
    }
    if (sha(RFQF2) !== before12) bad('M12 procurement-rfq.js was NOT restored byte-for-byte');
    else ok('M12 procurement-rfq.js restored, verified by content hash');


  } catch (e) {
    bad('unexpected error', e.stack || e.message);
  } finally {
    globalThis.fetch = realFetch;
    try {
      for (const id of ids.runs) {
        await q(`DELETE FROM office_outcomes WHERE run_id = $1`, [id]);
        await q(`DELETE FROM office_approvals WHERE run_id = $1`, [id]);
        await q(`DELETE FROM office_exceptions WHERE run_id = $1`, [id]);
        await q(`DELETE FROM office_cost_ledger WHERE run_id = $1`, [id]);
      }
      await q(`ALTER TABLE agent_run_events DISABLE TRIGGER trg_agent_run_events_append_only`);
      try {
        for (const id of ids.runs) await q(`DELETE FROM agent_run_events WHERE run_id = $1`, [id]);
        for (const id of ids.runs) await q(`DELETE FROM agent_runs WHERE run_id = $1`, [id]);
      } finally {
        await q(`ALTER TABLE agent_run_events ENABLE TRIGGER trg_agent_run_events_append_only`);
      }
      const trg = (await q(`SELECT tgenabled FROM pg_trigger WHERE tgname='trg_agent_run_events_append_only'`)).rows[0];
      if (!trg || trg.tgenabled === 'D') bad('the append-only trigger was left DISABLED after cleanup');
      for (const id of ids.users) await q(`DELETE FROM users WHERE id = $1`, [id]).catch(() => {});
      for (const id of ids.objectives) await q(`DELETE FROM objectives WHERE id = $1`, [id]);
      // BEFORE the companies, because company_signatories has an FK to them. Scoped to THIS run's
      // companies rather than by pattern, so it can only remove authorizations this fixture made.
      // Added 2026-12-05 with the authorization store: without it the company delete failed on the
      // FK and the run reported "cleanup failed" rather than leaking silently — which is the
      // behaviour to want, and is how this was found.
      for (const id of ids.companies) {
        await q(`DELETE FROM company_signatories WHERE company_id = $1`, [id]).catch(() => {});
      }
      for (const id of ids.companies) await q(`DELETE FROM companies WHERE id = $1`, [id]);

      const leaks = [];
      const mine = async (table, col, list) => {
        if (!list.length) return;
        const n = (await q(`SELECT COUNT(*)::int n FROM ${table} WHERE ${col} = ANY($1)`, [list])).rows[0].n;
        if (n) leaks.push(`${table}: ${n} of my rows remain`);
      };
      await mine('agent_runs', 'run_id', ids.runs);
      await mine('objectives', 'id', ids.objectives);
      await mine('users', 'id', ids.users);
      await mine('companies', 'id', ids.companies);
      await mine('office_approvals', 'id', ids.approvals);
      if (leaks.length) bad('fixture cleanup leaked', leaks.join('\n'));
      else ok('cleanup: every fixture row I created is gone (by id)');
    } catch (e) {
      bad('cleanup failed', e.message);
    }
    try { await P.end(); } catch (_) {}
    stopTemp();
  }

  console.log(fail
    ? `\nFAIL  ${fail} governed-AI assertion(s) failed`
    : '\nPASS  the governed slice holds: AI is bounded and metered, unknown cost is never zero, the '
      + 'model cannot change chemical identity, approval precedes the action, and provenance answers for it');
  process.exit(fail ? 1 : 0);
})();
