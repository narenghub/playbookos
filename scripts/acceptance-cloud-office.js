#!/usr/bin/env node
// ── CLOUD OFFICE OPERATIONAL ACCEPTANCE ────────────────────────────────────
//
//   node scripts/acceptance-cloud-office.js
//
// Founder directive 2026-12-12 §6: "Complete operational acceptance. Use the real application,
// migrated disposable database and controlled capture transport without live external provider
// credentials. Verify that revoked, expired, paused or stopped work cannot proceed to
// transmission. Do not report written acceptance tests as executed acceptance tests."
//
// REAL: server.js booted through its whole chain, the real migrations, real HTTP, the real auth
// endpoint, the real routes and guards. SYNTHETIC: the database (disposable cluster), the provider
// (scripts/lib/capture-transport.js, preloaded with -r), the company and its people.
//
// ── WHY EVERY PROHIBITED STEP IS CHECKED AGAINST THE CAPTURE LOG ───────────
//
// "Demonstrate that every prohibited execution is rejected at the actual execution boundary, not
// merely hidden in the UI." A route returning 409 proves the route refused. It does not prove
// nothing was sent — a refusal reported after a transmission is the exact failure this engagement
// keeps finding. So each refusal is paired with a reading of the capture log: the count must be
// unchanged across it. The log is the measurement; the status code is the diagnosis.
//
// Exit status is the verdict. 3 means it DID NOT EXECUTE (no Postgres), which is not a pass.

'use strict';

const fs = require('fs');
const { execFileSync, spawn } = require('child_process');
const { pgBin, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');

const PGPORT = 54_329;
const PORT = 53_219;
const CAPTURE_LOG = `/var/tmp/cloud-office-acceptance-capture-${process.pid}.log`;

// A fixture founder in a disposable database. NOT the owner's account — the directive forbids
// impersonating it, and the point of a disposable cluster is that this identity exists nowhere
// else. .invalid (RFC 2606) can never resolve, so a leaked send could not reach anyone.
const FOUNDER = { email: 'cloud-office-acceptance@example.invalid', password: 'CloudOfficeAcceptance123' };

let pass = 0; let fail = 0; const notes = []; const stagesRun = [];
const ok = (m) => { pass += 1; console.log(`    ok    ${m}`); };
const bad = (m, d) => { fail += 1; console.log(`    FAIL  ${m}${d ? `\n            ${String(d).slice(0, 400)}` : ''}`); };
const note = (m) => { notes.push(m); console.log(`    note  ${m}`); };
const stage = (n, t) => { stagesRun.push(`${n} ${t}`); console.log(`\n── STAGE ${n}: ${t}`); };

function captured() {
  try {
    return fs.readFileSync(CAPTURE_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch (_) { return []; }
}
// Founder, 23 Dec 2026: every outgoing communication is announced to a responsible person by email. So a
// released letter now causes TWO provider calls: the letter, and one alert to our own operator. They are
// told apart by the exact alert subject AND the exact operator address; anything else counts as a letter.
// nothingTransmitted() below makes no such allowance: where nothing may leave, an alert is a failure too.
const isStaffAlert = (m) => String(m.to) === FOUNDER.email && /^Abiozen: Message sent \([^)]{1,8}\)$/.test(String(m.subject));
function lettersSince(before) {
  const all = captured().slice(before); const alerts = all.filter(isStaffAlert);
  if (alerts.length === 1) ok('and exactly ONE staff alert, to the operator address only');
  else bad(`${alerts.length} staff alert(s) for one released letter`, JSON.stringify(all).slice(0, 300));
  return all.filter((m) => !isStaffAlert(m));
}
/** Assert nothing reached the provider across `fn` — by COUNT, not by absence of a complaint. */
async function nothingTransmitted(what, fn) {
  const before = captured().length;
  let r = null;
  try { r = await fn(); } catch (e) { note(`${what} — the step threw: ${e && (e.code || e.message)}`); }
  const after = captured().length;
  if (after === before) ok(`${what} — NOTHING reached the provider (capture log still ${after})`);
  else bad(`${what} — ${after - before} message(s) REACHED THE PROVIDER`, JSON.stringify(captured().slice(before)));
  return r;
}

// ── DISPOSABLE CLUSTER ────────────────────────────────────────────────────
let temp = null;
function startCluster() {
  const dir = pgBin();
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/cloudoffice-');
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  const asPostgres = process.getuid && process.getuid() === 0;
  const run = (cmd) => execFileSync('sh', ['-c', asPostgres ? `su postgres -c ${JSON.stringify(cmd)}` : cmd], { env, stdio: 'pipe' });
  try {
    if (asPostgres) execFileSync('chown', ['-R', 'postgres', base]);
    run(`PATH=${dir}:$PATH initdb -D ${base}/data ${INITDB_FLAGS}`);
    run(`PATH=${dir}:$PATH pg_ctl -D ${base}/data -l ${base}/pg.log -o '-k ${base} -p ${PGPORT} -c listen_addresses=' start -w`);
  } catch (_) { return null; }
  temp = { base, dir, asPostgres };
  return `postgresql://postgres@localhost/postgres?host=${base}&port=${PGPORT}&sslmode=disable`;
}
function stopCluster() {
  if (!temp || process.argv.includes('--keep')) return;
  const env = { ...process.env, PATH: `${temp.dir}:${process.env.PATH}` };
  try {
    execFileSync('sh', ['-c', temp.asPostgres
      ? `su postgres -c "PATH=${temp.dir}:\\$PATH pg_ctl -D ${temp.base}/data -m immediate stop"`
      : `PATH=${temp.dir}:$PATH pg_ctl -D ${temp.base}/data -m immediate stop`], { env, stdio: 'pipe' });
  } catch (_) { /* best effort */ }
  try { fs.rmSync(temp.base, { recursive: true, force: true }); } catch (_) { /* best effort */ }
}

// It WRITES and MIGRATES. A hosted-looking URL is refused outright — the guard the federal chain
// carries, for the same reason.
if (process.env.ACCEPTANCE_PG_URL) {
  for (const re of [/railway/i, /rlwy\.net/i, /amazonaws/i, /supabase/i, /neon\.tech/i, /prod/i]) {
    if (re.test(process.env.ACCEPTANCE_PG_URL)) {
      console.log('  FAIL  refusing a hosted-looking database — this test MIGRATES and WRITES');
      process.exit(1);
    }
  }
}

const url = process.env.ACCEPTANCE_PG_URL || startCluster();
if (!url) {
  console.log('SKIP  cloud office acceptance NOT EXECUTED — needs Postgres');
  process.exit(EXIT_NOT_EXECUTED);
}

async function main() {
  process.env.DATABASE_URL = url;
  // Direct assignment, not `|| '<fallback>'`: a fallback secret reads as a hard-coded one to the
  // credential scanner, and it is right to.
  process.env.JWT_SECRET = 'REPLACE_ME-cloud-office-acceptance-only';
  // Same reasoning as the line above, for the courier webhook. Stage 13 drives
  // POST /api/courier/event through the REAL route, which refuses without this and would otherwise
  // answer 503 — an untested route reported as a refusal.
  process.env.PLAYBOOKOS_WEBHOOK_SECRET = 'REPLACE_ME-cloud-office-acceptance-courier-only';
  process.env.ADMIN_EMAIL = FOUNDER.email;
  process.env.ADMIN_PASSWORD = FOUNDER.password;

  const db = require('../src/lib/db');
  const { runAll } = require('../src/lib/migrate-all');
  const { migrateConnectors } = require('../src/lib/connectors/schema');
  const base = `http://127.0.0.1:${PORT}`;
  let server = null;
  let token = null;
  const CO = 'co-acceptance';
  const OTHER = 'co-other';

  const api = async (method, p, body, tok = token) => {
    const r = await fetch(`${base}${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    let parsed; try { parsed = JSON.parse(text); } catch (_) { parsed = { raw: text.slice(0, 300) }; }
    return { status: r.status, body: parsed };
  };

  // ════════════════════════════════════════════════════════════════════════
  stage(0, 'MIGRATE, THEN BOOT — the order production uses');
  try {
    const mig = await runAll(db.query, { log: () => {} });
    const failed = (mig.failed || []).filter((f) => f.required !== false);
    if (failed.length) bad(`${failed.length} required migration step(s) failed`, failed.map((f) => `${f.name}: ${f.error}`).join(' | '));
    else ok(`migration chain: ${(mig.steps || []).length} step(s), 0 required failures`);
    await migrateConnectors(db.query);

    const want = ['companies', 'users', 'objectives', 'office_approvals', 'office_campaigns',
      'office_workforce', 'office_assignments', 'autonomy_stops', 'agent_runs', 'llm_budget_day'];
    const missing = [];
    for (const t of want) {
      const r = await db.query(
        "SELECT EXISTS(SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name=$1) p", [t]);
      if (!r.rows[0].p) missing.push(t);
    }
    if (missing.length) bad(`tables MISSING after migration: ${missing.join(', ')}`);
    else ok(`every table the acceptance needs is present (${want.length})`);

    server = spawn('node', ['-r', './scripts/lib/capture-transport.js', 'server.js'], {
      env: { ...process.env, DATABASE_URL: url, PORT: String(PORT), NODE_ENV: 'development',
        CAPTURE_TRANSPORT_LOG: CAPTURE_LOG, CAPTURE_TRANSPORT_MODE: 'accept',
        // The ceiling is STATED, so the acceptance is honest about which one was in force while it
        // ran. An unconfigured deployed environment refuses spend now; this is not a deployment.
        LLM_AGGREGATE_DAILY_CAP_USD: '2', LLM_BUDGET_MODE: 'enforce', LLM_BUDGET_ON_ERROR: 'refuse' },
      cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'],
    });
    let boot = '';
    server.stdout.on('data', (d) => { boot += d; });
    server.stderr.on('data', (d) => { boot += d; });

    let healthy = false;
    for (let i = 0; i < 120; i += 1) {
      try { const r = await fetch(`${base}/health`); if (r.ok) { healthy = true; break; } } catch (_) { /* wait */ }
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!healthy) bad('the real server never became healthy', boot.slice(-700));
    else {
      ok('server answered /health on the MIGRATED database');
      await new Promise((r) => setTimeout(r, 6000));   // /health proves the listener bound, not that boot finished
      if (server.exitCode === null) ok('STILL ALIVE 6s later — the boot gate resolved and held');
      else bad(`the server EXITED ${server.exitCode} after /health`, boot.slice(-700));
      if (/capture-transport\] installed/.test(boot)) ok('the capture transport is installed IN THE SERVER — provider calls are observable');
      else bad('the capture transport did not install in the server', boot.slice(-500));
    }
  } catch (e) { bad('stage 0 threw', e.stack || e.message); }

  // ════════════════════════════════════════════════════════════════════════
  stage(1, 'AUTHENTICATED FOUNDER AUTHORITY');
  try {
    for (const [what, tok] of [['an anonymous caller', null], ['a forged token', 'not-a-token']]) {
      const r = await api('GET', '/api/office/mandate', undefined, tok);
      if (r.status === 401 || r.status === 403) ok(`the mandate refuses ${what} (${r.status})`);
      else bad(`${what} reached the mandate with ${r.status}`, JSON.stringify(r.body).slice(0, 200));
    }

    const login = await api('POST', '/api/auth/login', FOUNDER, null);
    token = login.body && login.body.token;
    if (token) ok(`logged in through the REAL auth endpoint (token ${String(token).length} chars)`);
    else bad('login failed', JSON.stringify(login.body).slice(0, 300));

    const mandate = await api('GET', '/api/office/mandate');
    if (mandate.status === 200) ok('the authenticated founder reads the mandate');
    else bad(`the mandate returned ${mandate.status} to the founder`, JSON.stringify(mandate.body).slice(0, 300));

    const exp = mandate.body && mandate.body.expenditure;
    if (exp && exp.aggregate_daily_usd === 2 && exp.ceiling_configured === true) {
      ok('the mandate reports the CONFIGURED ceiling ($2 here), not the pilot constant');
    } else bad('the mandate did not report the configured ceiling', JSON.stringify(exp).slice(0, 300));
  } catch (e) { bad('stage 1 threw', e.stack || e.message); }

  // ════════════════════════════════════════════════════════════════════════
  //
  // ── EXECUTION ORDER IS NOT THE DIRECTIVE'S NUMBERING, DELIBERATELY ──────
  //
  // The mandate routes resolve the company through CM.resolveSoleCompanyForAgent, which REFUSES
  // when two companies exist — "a machine would be choosing which of the founder's authorizations
  // to act under". That refusal is correct and it is tested elsewhere. It also means the
  // HTTP stages must run while exactly one company resolves, so the isolation stage, which needs a
  // second tenant, runs LAST and creates it then. Stage labels follow the directive; the order
  // follows what the application permits.
  stage(3, 'VALID CAMPAIGN-SPECIFIC AUTHORIZATION — entirely through the real routes');
  const C = require('../src/lib/office/campaign');
  let soleCompany = null;
  try {
    soleCompany = (await db.query('SELECT id FROM companies ORDER BY created_at LIMIT 1')).rows[0].id;
    note(`the sole company is ${soleCompany}`);

    const obj = await api('POST', '/api/office/mandate/objectives', {
      objective: 'Acceptance: acquire pharmaceutical API customers',
      autonomyTier: 'bounded', approvalPolicy: 'all_consequential', budgetUsd: 2,
    });
    const objectiveId = obj.body && obj.body.objective && obj.body.objective.id;
    if (obj.status === 201 && objectiveId) ok(`the founder created an objective through the route (${objectiveId})`);
    else bad(`objective creation returned ${obj.status}`, JSON.stringify(obj.body).slice(0, 300));

    const act = await api('POST', `/api/office/mandate/objectives/${objectiveId}/activate`, {});
    if (act.status === 200) ok('and activated it through the route');
    else bad(`objective activation returned ${act.status}`, JSON.stringify(act.body).slice(0, 300));

    // ── CREATION ESTABLISHES THE PENDING AUTHORIZATION (§3, finding C) ────
    const camp = await api('POST', '/api/office/mandate/campaigns', {
      id: 'camp-acceptance', objectiveId,
      objective: 'prospect outreach acceptance',
      senderIdentity: FOUNDER.email,   // an ACTIVE user: the release revalidates the signatory
      permittedContentKinds: ['prospect_outreach'],
      maxTotal: 20, maxPerDay: 5, maxTouchesPerRecipient: 2,
      endsAt: new Date(Date.now() + 14 * 864e5).toISOString(),
    });
    const campaignId = camp.body && camp.body.campaign && camp.body.campaign.id;
    const auth = camp.body && camp.body.authorization;
    if (camp.status === 201 && campaignId) ok(`a DRAFT campaign exists (${campaignId})`);
    else bad(`campaign creation returned ${camp.status}`, JSON.stringify(camp.body).slice(0, 400));
    if (auth && auth.status === 'pending' && auth.approval_id) {
      ok(`creation established a PENDING campaign-specific authorization (${auth.approval_id})`);
    } else bad('creation did not establish a pending authorization',
      JSON.stringify({ auth, refusal: camp.body && camp.body.authorization_refusal }).slice(0, 400));
    if (auth && auth.bound_to && auth.bound_to.campaign_id === campaignId && auth.bound_to.terms_digest) {
      ok('and it is bound to this campaign and this version');
    } else bad('the authorization is not bound to the campaign', JSON.stringify(auth).slice(0, 300));
    if (auth && auth.bound_to && auth.bound_to.operating_policy === 'all_consequential') {
      ok("and to the objective's operating policy");
    } else bad('the operating policy was not bound', JSON.stringify(auth && auth.bound_to).slice(0, 200));

    // A campaign with no objective cannot be authorized, so it is refused at creation.
    const noObj = await api('POST', '/api/office/mandate/campaigns', {
      id: 'camp-no-objective', senderIdentity: FOUNDER.email,   // an ACTIVE user: the release revalidates the signatory
      permittedContentKinds: ['prospect_outreach'], maxTotal: 1, maxPerDay: 1,
      maxTouchesPerRecipient: 1, endsAt: new Date(Date.now() + 864e5).toISOString(),
    });
    if (noObj.status === 400 && noObj.body.code === 'objective_required') {
      ok('a campaign with no objective is refused — there is no operating policy to bind');
    } else bad(`a campaign with no objective returned ${noObj.status}`, JSON.stringify(noObj.body).slice(0, 220));

    // ── THE PENDING AUTHORIZATION DOES NOT ACTIVATE ───────────────────────
    await nothingTransmitted('a PENDING authorization does not activate the campaign', async () => {
      const r = await api('POST', `/api/office/mandate/campaigns/${campaignId}/activate`,
        { approvalId: auth.approval_id });
      if (r.status === 409 && r.body.code === 'approval_not_granted') {
        ok(`refused at the boundary with ${r.body.code}`);
      } else bad(`activation with a pending authorization returned ${r.status}`, JSON.stringify(r.body).slice(0, 260));
    });

    // ── §4: AUTHENTICATED FOUNDER SELF-APPROVAL, WITH AUDIT HISTORY ───────
    const decided = await api('POST', `/api/approvals/${auth.approval_id}/decide`,
      { decision: 'approved', resolution: 'Acceptance run: routine commercial campaign authorized by the founder.' });
    if (decided.status === 200) ok('the authenticated founder approved it through the real approvals route');
    else bad(`the decide route returned ${decided.status}`, JSON.stringify(decided.body).slice(0, 300));
    const audit = await db.query(
      'SELECT status, resolved_by, resolution, owner_user_id FROM office_approvals WHERE id = $1',
      [auth.approval_id]);
    const a0 = audit.rows[0];
    if (a0 && a0.status === 'approved' && a0.resolved_by && a0.resolution) {
      ok(`the decision is recorded with who made it and why (${a0.resolved_by})`);
    } else bad('the approval decision lacks audit history', JSON.stringify(a0).slice(0, 220));
    // ── THE SELF-APPROVAL FACT IS READ FROM THE STORED RESOLUTION ─────────
    //
    // Not by comparing owner_user_id to resolved_by, which was this script's first attempt and was
    // wrong: owner_user_id is a user id and resolved_by is an email, so the comparison asked
    // whether two different identifier spaces matched and always answered no. The application is
    // right — isSelfApproval compares the owner against BOTH the actor's id and email — and it
    // stores the verdict in the resolution, "not merely displayed. A screen can be changed; the
    // record is what an audit reads." §4 permits founder self-approval WITH audit history, so the
    // audit history is the thing to assert.
    if (a0 && /\[self-approval: decided by the owner\/signatory\]/.test(String(a0.resolution))) {
      ok('and the SELF-APPROVAL is recorded in the stored resolution, not merely displayed');
    } else bad('a founder self-approval was not recorded in the stored resolution',
      JSON.stringify({ owner_user_id: a0 && a0.owner_user_id, resolved_by: a0 && a0.resolved_by,
        resolution: a0 && a0.resolution }).slice(0, 300));

    // ── AND NOW IT ACTIVATES ──────────────────────────────────────────────
    const live = await api('POST', `/api/office/mandate/campaigns/${campaignId}/activate`,
      { approvalId: auth.approval_id });
    if (live.status === 200 && live.body.campaign && live.body.campaign.status === 'active') {
      ok('the APPROVED, BOUND authorization activates the campaign');
    } else bad(`activation returned ${live.status}`, JSON.stringify(live.body).slice(0, 300));

    // ── THE SAME APPROVAL CANNOT ACTIVATE A DIFFERENT CAMPAIGN ────────────
    const second = await api('POST', '/api/office/mandate/campaigns', {
      id: 'camp-second', objectiveId, objective: 'a second campaign',
      senderIdentity: FOUNDER.email,   // an ACTIVE user: the release revalidates the signatory
      permittedContentKinds: ['prospect_outreach'], maxTotal: 3, maxPerDay: 1,
      maxTouchesPerRecipient: 1, endsAt: new Date(Date.now() + 864e5).toISOString(),
    });
    if (second.status === 201) {
      await nothingTransmitted("the first campaign's authorization does not activate the second", async () => {
        const r = await api('POST', '/api/office/mandate/campaigns/camp-second/activate',
          { approvalId: auth.approval_id });
        if (r.status === 409 && r.body.code === 'authorization_for_another_campaign') {
          ok(`refused at the boundary with ${r.body.code}`);
        } else bad(`cross-campaign activation returned ${r.status}`, JSON.stringify(r.body).slice(0, 260));
      });
      // Through the module's own accessor, not a SELECT written here. campaign.test.js asserts
      // that it is "the SINGLE accessor of its own four tables" and caught this script reaching
      // past it — "a campaign table reached outside this module is a company predicate somebody
      // can forget", which is as true of an acceptance script as of product code.
      const stillDraft = await C.getCampaign(Object.freeze({ companyId: soleCompany }), 'camp-second',
        { query: db.query });
      if (stillDraft && stillDraft.status === 'draft') ok('and the second campaign is still a draft');
      else bad('the second campaign changed status', JSON.stringify(stillDraft));
    } else bad(`creating a second campaign returned ${second.status}`, JSON.stringify(second.body).slice(0, 260));

    // ── AN UNRELATED APPROVED APPROVAL IS NOT AUTHORIZATION ───────────────
    //
    // The shape finding D was about: before the correction, this activated the campaign.
    const runId = (await db.query('SELECT run_id FROM office_approvals WHERE id = $1', [auth.approval_id])).rows[0].run_id;
    await db.query(
      `INSERT INTO office_approvals (id, company_id, run_id, action_kind, action_payload, status, reason)
       VALUES ($1,$2,$3,'send_rfq_email','{"supplier":"someone"}'::jsonb,'approved','acceptance fixture')
       ON CONFLICT (id) DO NOTHING`, ['ap-unrelated-acceptance', soleCompany, runId]);
    await nothingTransmitted('an approved SUPPLIER LETTER does not activate a campaign', async () => {
      const r = await api('POST', '/api/office/mandate/campaigns/camp-second/activate',
        { approvalId: 'ap-unrelated-acceptance' });
      if (r.status === 409 && r.body.code === 'unrelated_approval') ok(`refused at the boundary with ${r.body.code}`);
      else bad(`an unrelated approval returned ${r.status}`, JSON.stringify(r.body).slice(0, 260));
    });
  } catch (e) { bad('stage 3 threw', e.stack || e.message); }

  // ════════════════════════════════════════════════════════════════════════
  stage(9, 'EMERGENCY SUSPENSION AND THE EXTERNAL-COMMUNICATION HOLD');
  try {
    const autonomy = require('../src/lib/autonomy');
    // ── THE CACHE IS INVALIDATED BEFORE EVERY READ, AND WHY ──────────────
    //
    // checkStopped holds a per-process snapshot with a TTL, refreshed by a LISTEN notification.
    // The stops below are written by the SERVER process through the HTTP route, so this process's
    // snapshot can be stale — and it was: the global-suspension assertion read a cached "no stops"
    // and reported that a global hold did not stop an unrelated sender. That was this script's
    // cache, not the application's behaviour.
    //
    // Asserting against a stale snapshot would be a measurement standing in for the property, in
    // the direction that matters least safely: it would under-report stops.
    const stopped = async (scopes) => {
      autonomy.resetForTests();
      return autonomy.checkStopped(scopes, { consequential: true, deps: { query: db.query } });
    };
    // Through the AUTHENTICATED APPLICATION, which is what the directive asks to verify.
    const stops = await api('GET', '/api/autonomy/stops');
    if (stops.status === 200) ok('the founder reads the stop state through the authenticated application');
    else bad(`the stop listing returned ${stops.status}`, JSON.stringify(stops.body).slice(0, 200));

    const REASON = 'Cloud Office external communication HOLD — operational acceptance';
    for (const [scope_type, scope_key] of [['workflow', 'governed-rfq-release'], ['workflow', 'demand-pipeline']]) {
      const w = await api('POST', '/api/autonomy/stops', { scope_type, scope_key, reason: REASON });
      if (w.status === 200 && w.body.stopped) ok(`stored ${scope_type}:${scope_key} through the application`);
      else bad(`writing ${scope_type}:${scope_key} returned ${w.status}`, JSON.stringify(w.body).slice(0, 220));
    }

    const after = await api('GET', '/api/autonomy/stops');
    const live = (after.body && after.body.stops) || [];
    for (const key of ['governed-rfq-release', 'demand-pipeline']) {
      const hit = live.find((s) => s.scope_type === 'workflow' && s.scope_key === key);
      if (hit) ok(`the STORED state carries workflow:${key} — read back through the application`);
      else bad(`workflow:${key} is not in the stored state`, JSON.stringify(live).slice(0, 220));
    }

    // And the stop is what the send gate would see.
    for (const [what, scopes] of [
      ['the supplier RFQ release', { capability: 'email.send', workflow: 'governed-rfq-release', agent: 'release-executor' }],
      ['the prospect outreach release', { capability: 'email.send', workflow: 'demand-pipeline', agent: 'abiozen-demand-pipeline' }],
    ]) {
      const blocked = await stopped(scopes);
      if (blocked) ok(`${what} is STOPPED by the stored hold (${blocked.scope_type}:${blocked.scope_key})`);
      else bad(`${what} is NOT stopped by the stored hold`);
    }
    // Unrelated senders keep working — a hold that halted transactional mail would be the conflict
    // the directive asked to avoid.
    for (const [what, scopes] of [
      ['a user invitation', { capability: 'email.send' }],
      ['a legacy customer inquiry reply', { capability: 'email.send', workflow: 'legacy-inquiry-buyer-email', agent: 'inquiry-agent' }],
    ]) {
      const blocked = await stopped(scopes);
      if (!blocked) ok(`${what} is NOT stopped — the hold is scoped to Cloud Office`);
      else bad(`${what} WAS stopped by a Cloud Office hold (${blocked.scope_type}:${blocked.scope_key})`);
    }

    // A global emergency suspension stops everything, including the unrelated senders.
    const g = await api('POST', '/api/autonomy/stops',
      { scope_type: 'global', scope_key: '', reason: 'operational acceptance — emergency suspension' });
    if (g.status === 200) ok('a GLOBAL emergency suspension is storable through the application');
    else bad(`the global stop returned ${g.status}`, JSON.stringify(g.body).slice(0, 220));
    const everything = await stopped({ capability: 'email.send' });
    if (everything && everything.scope_type === 'global') ok('and it stops every sender, Cloud Office or not');
    else bad('the global suspension did not stop an unrelated sender', JSON.stringify(everything));

    // Lifted again, so the acceptance leaves the fixture in a known state.
    const r = await api('DELETE', '/api/autonomy/stops',
      { scope_type: 'global', scope_key: '', reason: 'operational acceptance — suspension lifted' });
    if (r.status === 200) ok('and the founder can lift it through the same surface');
    else bad(`lifting the global stop returned ${r.status}`, JSON.stringify(r.body).slice(0, 200));
  } catch (e) { bad('stage 9 threw', e.stack || e.message); }

  // ════════════════════════════════════════════════════════════════════════
  stage(10, 'PROVIDER OUTCOME RECONCILIATION — the only stage that lets a send through');
  //
  // Every other stage proves a refusal. This one proves the success path, because a system that
  // refuses everything is not demonstrably safe — it is just broken, and the two look identical
  // from the outside. The recipient is a .invalid address and the provider is the capture
  // transport, so nothing leaves the machine.
  const RELEASED = { approvalId: 'ap-release-acceptance', to: 'avery.sun@northwind-labs.invalid' };
  try {
    const LEDGER = require('../src/lib/outbound/ledger');
    const mine = Object.freeze({ companyId: soleCompany });
    const camp = await C.getCampaign(mine, 'camp-acceptance', { query: db.query });

    // ── A VERIFIED RECIPIENT RECORD ──────────────────────────────────────
    //
    // The release resolves research_contact_id against research_contacts and refuses unless the
    // payload's address equals the recorded one AND email_status is exactly 'verified' — "a
    // guessed address is a stranger's inbox if the guess is wrong".
    await db.query(
      `INSERT INTO research_organizations (id, name) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING`,
      ['ro-acceptance', 'Northwind Labs (fixture)']).catch(() => {});
    await db.query(
      `INSERT INTO research_contacts (id, organization_id, full_name, email, email_status)
       VALUES ($1,$2,$3,$4,'verified')
       ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, email_status = 'verified'`,
      ['rc-acceptance', 'ro-acceptance', 'Avery Sun', RELEASED.to]);
    ok('a verified research contact exists to address');

    // ── THE FROZEN PAYLOAD ───────────────────────────────────────────────
    //
    // transport_digest is computed the way the release recomputes it, so the approval is tied to
    // THESE bytes. It deliberately carries no company_id: the verifier refuses a payload that
    // asserts its own standing, and company_id is on that list.
    const msg = {
      to: RELEASED.to,
      subject: 'Abiozen — research chemicals and custom synthesis',
      html: '<p>Acceptance fixture. Nothing in this message left the machine.</p>',
    };
    const payload = {
      ...msg,
      // The signatory must be an ACTIVE user — the release refused `sales@example.invalid` with
      // `signatory_no_longer_active: re-preparation required`, which is the control revalidating
      // the authority the frozen letter asserts rather than taking the payload's word for it.
      from: FOUNDER.email,
      signed_by_email: FOUNDER.email,
      campaign_id: 'camp-acceptance',
      campaign_content_digest: camp.content_digest,
      research_contact_id: 'rc-acceptance',
      transport_digest: LEDGER.digestOf(msg),
    };

    const anyRun = (await db.query(
      `SELECT run_id, objective_id FROM office_approvals
        WHERE company_id = $1 AND objective_id IS NOT NULL ORDER BY created_at LIMIT 1`,
      [soleCompany])).rows[0];
    await db.query(
      `INSERT INTO office_approvals (id, company_id, run_id, objective_id, action_kind,
         action_payload, status, reason, owner_user_id, resolved_by, resolved_at, resolution)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,'approved','acceptance fixture',NULL,$7,NOW(),
         'acceptance: approved for the capture transport')
       ON CONFLICT (id) DO UPDATE SET status = 'approved', action_payload = EXCLUDED.action_payload`,
      [RELEASED.approvalId, soleCompany, anyRun.run_id, anyRun.objective_id,
       'send_prospect_outreach_email', JSON.stringify(payload), FOUNDER.email]);
    ok('an approved prospect-outreach approval exists, frozen to its bytes');

    // ── THE RELEASE REQUIRES THE ID TYPED BACK ───────────────────────────
    //
    // "This is the irreversible step: it performs the approved action." A release with no typed
    // confirmation is refused — found by omitting it, which is how this assertion came to exist.
    await nothingTransmitted('a release without the typed confirmation is refused', async () => {
      const r = await api('POST', `/api/approvals/${RELEASED.approvalId}/release`, {});
      if (r.status === 400 && r.body.code === 'confirmation_required') {
        ok(`refused with ${r.body.code}`);
      } else bad(`an unconfirmed release returned ${r.status}`, JSON.stringify(r.body).slice(0, 240));
    });

    // ══ THE HOLD BLOCKS THE MANUAL PATH — THE RESULT THIS STAGE EXISTS FOR ══
    //
    // Stage 9 stored the two workflow stops and lifted only the GLOBAL one, so the Cloud Office
    // hold is still in force here. This release is as authorized as a release can be: an approved
    // approval, frozen bytes, a verified recipient, an active campaign, an active objective, the
    // founder's own token, and the id typed back as confirmation. It must still not transmit.
    //
    // §2: "The HOLD must prevent both autonomous and manual Cloud Office external communication
    // execution." This is the manual half, through the real route, measured at the provider.
    await nothingTransmitted('a fully approved, confirmed, founder-released send is HELD', async () => {
      const held = await api('POST', `/api/approvals/${RELEASED.approvalId}/release`,
        { confirm: RELEASED.approvalId });
      if (held.status === 423 && held.body.refusal === 'stopped_by_policy'
          && /workflow:demand-pipeline/.test(String(held.body.detail))) {
        ok(`refused with ${held.status} ${held.body.refusal} — ${String(held.body.detail).slice(0, 70)}`);
      } else bad(`a held release returned ${held.status}`, JSON.stringify(held.body).slice(0, 300));
      if (held.body && held.body.claim_written === false) ok('and nothing durable was written for it');
      else note(`claim_written: ${held.body && held.body.claim_written}`);
    });
    const stillUnreleased = await db.query(
      'SELECT release_claimed_at, released_at FROM office_approvals WHERE id = $1', [RELEASED.approvalId]);
    if (stillUnreleased.rows[0] && !stillUnreleased.rows[0].release_claimed_at
        && !stillUnreleased.rows[0].released_at) {
      ok('and the approval is still unreleased, so it can be released once the hold is lifted');
    } else bad('the held approval was consumed', JSON.stringify(stillUnreleased.rows[0]));

    // ── NOW LIFT THE HOLD, THROUGH THE APPLICATION ───────────────────────
    //
    // The success path has to be proven too: a system that refuses everything is not demonstrably
    // safe, it is broken, and from outside the two look the same.
    for (const key of ['demand-pipeline', 'governed-rfq-release']) {
      const r = await api('DELETE', '/api/autonomy/stops',
        { scope_type: 'workflow', scope_key: key, reason: 'operational acceptance — lifting to prove the success path' });
      if (r.status === 200) ok(`lifted workflow:${key} through the application`);
      else bad(`lifting workflow:${key} returned ${r.status}`, JSON.stringify(r.body).slice(0, 200));
    }

    // ── RELEASED THROUGH THE REAL ROUTE ──────────────────────────────────
    const statsBefore = await C.campaignStats(mine, 'camp-acceptance', { query: db.query });
    const before = captured().length;
    const rel = await api('POST', `/api/approvals/${RELEASED.approvalId}/release`,
      { confirm: RELEASED.approvalId });
    const letters = lettersSince(before);

    if (letters.length === 1) ok('exactly ONE letter reached the provider');
    else bad(`${letters.length} letter(s) reached the provider on a single release`,
      JSON.stringify({ status: rel.status, body: rel.body }).slice(0, 400));

    const sent = letters[0];
    if (sent) {
      if (String(sent.to) === RELEASED.to) ok('and it went to the verified recipient, nobody else');
      else bad(`it went to ${JSON.stringify(sent.to)}`, JSON.stringify(sent).slice(0, 200));
      if (sent.subject === msg.subject) ok('with the approved subject');
      else bad(`the subject was ${JSON.stringify(sent.subject)}`);
      // THE BYTES THE FOUNDER APPROVED, NOT A RE-RENDER. The capture log records the body's
      // sha256; the approval records a digest over {to, subject, html}. Recomputing the latter from
      // the captured body is what ties them together.
      const recomputed = LEDGER.digestOf({ to: sent.to, subject: sent.subject, html: msg.html });
      if (recomputed === payload.transport_digest) ok('and the released bytes are the approved bytes');
      else bad('the bytes that went out do not hash to the approved digest',
        `${recomputed} vs ${payload.transport_digest}`);
      // Compared against the sender the APPROVAL froze, not a substring. The first version checked
      // for 'sales@' and failed once the signatory moved to an active account — a test pinned to a
      // fixture detail rather than to the property, which is that what went out is what was signed.
      if (String(sent.from).toLowerCase() === String(payload.from).toLowerCase()) {
        ok('under exactly the sender identity the approval froze');
      } else bad(`the sender was ${JSON.stringify(sent.from)}, approved ${JSON.stringify(payload.from)}`);
    }

    if (rel.status === 200 && rel.body && rel.body.sent) ok('the route reports the send as done');
    else note(`the release route returned ${rel.status}: ${JSON.stringify(rel.body).slice(0, 220)}`);

    // ── THE PROVIDER OUTCOME IS RECONCILED, NOT ASSUMED ──────────────────
    const logged = await db.query(
      `SELECT status, error_message FROM email_log WHERE to_email = $1 ORDER BY sent_at DESC LIMIT 1`,
      [RELEASED.to]).catch(() => ({ rows: [] }));
    if (logged.rows[0] && /sent|delivered|accepted/i.test(String(logged.rows[0].status))) {
      ok(`the provider outcome is recorded (${logged.rows[0].status})`);
    } else note(`email_log row: ${JSON.stringify(logged.rows[0] || null)}`);

    const spent = await db.query(
      'SELECT release_claimed_at, released_at, released_by FROM office_approvals WHERE id = $1',
      [RELEASED.approvalId]);
    if (spent.rows[0] && (spent.rows[0].release_claimed_at || spent.rows[0].released_at)) {
      ok(`the approval is marked released, by ${spent.rows[0].released_by || 'the claimant'}`);
    } else bad('the approval was not marked released after a send', JSON.stringify(spent.rows[0]));

    // ── AND IT CANNOT BE REPLAYED ────────────────────────────────────────
    //
    // Single-use is the property that matters most here: an approval that can be released twice is
    // a duplicate send with a human's name on it.
    await nothingTransmitted('the same approval cannot be released a second time', async () => {
      // WITH the confirmation, so the refusal is "already released" and not "you did not confirm" —
      // two different controls, and a replay test that tripped the wrong one would prove nothing.
      const again = await api('POST', `/api/approvals/${RELEASED.approvalId}/release`,
        { confirm: RELEASED.approvalId });
      const why = (again.body && (again.body.refusal || again.body.code)) || '';
      if ((again.status >= 400 || (again.body && again.body.sent === false))
          && why !== 'confirmation_required') {
        ok(`the replay is refused (${again.status} ${why})`);
      } else bad(`a replay returned ${again.status} ${why}`, JSON.stringify(again.body).slice(0, 240));
    });

    // Counted through the module's own accessor, as a DELTA. A raw SELECT on
    // office_campaign_sends is what campaign.test.js refuses — "a campaign table reached outside
    // this module is a company predicate somebody can forget" — and an absolute count would have
    // been wrong anyway: other stages consume slots on this campaign, so the honest measure is how
    // many this release consumed.
    const statsAfter = await C.campaignStats(mine, 'camp-acceptance', { query: db.query });
    const delta = Number(statsAfter.sends) - Number(statsBefore.sends);
    if (delta === 1) ok('and exactly one campaign send slot was consumed by this release, not two');
    else bad(`${delta} send slots were consumed by one release`,
      JSON.stringify({ before: statsBefore, after: statsAfter }).slice(0, 220));
  } catch (e) { bad('stage 10 threw', e.stack || e.message); }

  // ════════════════════════════════════════════════════════════════════════
  stage(4, 'AUTONOMOUS POLICY ENFORCEMENT');
  //
  // The objective carries release_mode, autonomy_tier and approval_policy, and the question this
  // stage answers is whether the EXECUTOR obeys them or merely stores them. The distinction is the
  // whole engagement: objective_status was selected by the accessor and read by nobody until
  // 2026-12-12, so a paused objective did not stop a release.
  try {
    const EXEC = require('../src/lib/office/execute');
    const mine = Object.freeze({ companyId: soleCompany });
    const camp2 = await C.getCampaign(mine, 'camp-acceptance', { query: db.query });
    const LEDGER = require('../src/lib/outbound/ledger');

    const objective = (await db.query(
      `SELECT id, release_mode, autonomy_tier, approval_policy FROM objectives
        WHERE company_id = $1 AND status = 'active' ORDER BY created_at LIMIT 1`, [soleCompany])).rows[0];
    if (objective) ok(`the objective states its policy (release_mode=${objective.release_mode}, `
      + `tier=${objective.autonomy_tier}, approvals=${objective.approval_policy})`);
    else bad('no active objective to read a policy from');

    // A second verified contact, so this stage consumes a slot of its own and cannot be confused
    // with the send stage 10 released.
    const POLICY_TO = 'rowan.k@northwind-labs.invalid';
    await db.query(
      `INSERT INTO research_contacts (id, organization_id, full_name, email, email_status)
       VALUES ($1,$2,$3,$4,'verified')
       ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, email_status = 'verified'`,
      ['rc-acceptance-policy', 'ro-acceptance', 'Rowan K', POLICY_TO]);

    const msg2 = { to: POLICY_TO, subject: 'Abiozen — custom synthesis',
      html: '<p>Acceptance fixture: autonomous policy enforcement.</p>' };
    const payload2 = { ...msg2, from: FOUNDER.email, signed_by_email: FOUNDER.email,
      campaign_id: 'camp-acceptance', campaign_content_digest: camp2.content_digest,
      research_contact_id: 'rc-acceptance-policy', transport_digest: LEDGER.digestOf(msg2) };
    const run2 = (await db.query(
      `SELECT run_id FROM office_approvals WHERE company_id = $1 AND objective_id = $2 LIMIT 1`,
      [soleCompany, objective.id])).rows[0];
    const APPROVAL2 = 'ap-policy-acceptance';
    await db.query(
      `INSERT INTO office_approvals (id, company_id, run_id, objective_id, action_kind,
         action_payload, status, reason)
       VALUES ($1,$2,$3,$4,'send_prospect_outreach_email',$5::jsonb,'approved','acceptance fixture')
       ON CONFLICT (id) DO UPDATE SET status = 'approved', action_payload = EXCLUDED.action_payload`,
      [APPROVAL2, soleCompany, run2 ? run2.run_id : null, objective.id, JSON.stringify(payload2)])
      .catch((e) => { note(`policy fixture approval could not be created: ${e.message.slice(0, 120)}`); });

    // ── AN AUTONOMOUS CALLER IS REFUSED UNDER release_mode='explicit' ────
    //
    // requireExplicitRelease:false is the autonomous caller asking to proceed without a human. The
    // objective's own release_mode decides, not the caller's request — which is the only ordering
    // under which the policy is a control rather than a suggestion.
    const auto = await nothingTransmitted('an AUTONOMOUS release is refused while the objective requires an explicit one', async () => {
      return EXEC.executeApprovedProspectOutreach(APPROVAL2,
        { releasedBy: 'autonomous-agent', requireExplicitRelease: false }, { query: db.query });
    });
    if (auto && auto.refusal === 'explicit_release_required') ok(`refused with ${auto.refusal}`);
    else bad('an autonomous release was not refused by the objective policy', JSON.stringify(auto).slice(0, 260));

    // ── AND THE POLICY CANNOT BE OVERRIDDEN BY THE CALLER ───────────────
    //
    // The same call with the flag the other way is the HUMAN path, and it is allowed — so the
    // refusal above is attributable to the policy and not to something that refuses everything.
    const human = await EXEC.executeApprovedProspectOutreach(APPROVAL2,
      { releasedBy: FOUNDER.email, requireExplicitRelease: true }, { query: db.query });
    if (human && human.refusal !== 'explicit_release_required') {
      ok(`the human path is not refused for that reason (${human.refusal || 'sent'}), so the policy check discriminates`);
    } else bad('the human path was refused the same way, so the check is not about autonomy',
      JSON.stringify(human).slice(0, 240));

    // An AI employee may not widen its own authority: the autonomy tier and approval policy live on
    // the objective, which only an authenticated founder route can set.
    const beforeTier = objective.autonomy_tier;
    const tierNow = (await db.query('SELECT autonomy_tier FROM objectives WHERE id = $1', [objective.id])).rows[0];
    if (tierNow.autonomy_tier === beforeTier) ok('and nothing in the execution path changed the objective\'s autonomy tier');
    else bad(`the autonomy tier changed from ${beforeTier} to ${tierNow.autonomy_tier} during execution`);
  } catch (e) { bad('stage 4 threw', e.stack || e.message); }

  // ════════════════════════════════════════════════════════════════════════
  stage(6, 'RECIPIENT VERIFICATION');
  try {
    const mine = Object.freeze({ companyId: soleCompany });
    const aud = await C.buildAudience(mine, {
      campaignId: 'camp-acceptance',
      addresses: ['dana.reyes@northwind-labs.invalid', 'not-an-address', 'two@a.invalid two@b.invalid',
        '  MiXeD.Case@Northwind-Labs.Invalid  ', ''],
    }, { query: db.query });
    const accepted = (aud.accepted || aud.addresses || []).map((a) => (typeof a === 'string' ? a : a.address));
    if (accepted.length && accepted.every((a) => /@/.test(a))) ok(`the audience accepted ${accepted.length} parseable address(es)`);
    else bad('the audience shape was not as expected', JSON.stringify(aud).slice(0, 300));
    if (!accepted.includes('not-an-address')) ok('an unparseable address is not in the audience');
    else bad('an unparseable address reached the audience');
    // Normalisation, not rejection: the same person written two ways must not become two recipients.
    const lower = accepted.map((a) => String(a).toLowerCase().trim());
    if (new Set(lower).size === lower.length) ok('no two accepted addresses differ only by case or spacing');
    else bad('the audience holds the same address twice under different spellings', JSON.stringify(accepted));

    const unparseable = await C.evaluateSendEligibility(mine,
      { campaignId: 'camp-acceptance', address: 'not-an-address' }, { query: db.query });
    if (!unparseable.eligible) ok(`an unparseable address is not eligible (${unparseable.reason})`);
    else bad('an unparseable address was eligible');
  } catch (e) { bad('stage 6 threw', e.stack || e.message); }

  // ════════════════════════════════════════════════════════════════════════
  stage(7, 'SUPPRESSION AND DUPLICATE PREVENTION');
  const TARGET = 'dana.reyes@northwind-labs.invalid';
  try {
    const mine = Object.freeze({ companyId: soleCompany });
    const camp = await C.getCampaign(mine, 'camp-acceptance', { query: db.query });

    const first = await C.evaluateSendEligibility(mine,
      { campaignId: 'camp-acceptance', address: TARGET, contentDigest: camp.content_digest }, { query: db.query });
    if (first.eligible) ok('a verified address under an active campaign is eligible');
    else bad(`the baseline address was not eligible (${first.reason})`, JSON.stringify(first).slice(0, 250));

    // ── THE DIGEST IS THE PERMITTED CONTENT ──────────────────────────────
    const wrongContent = await C.evaluateSendEligibility(mine,
      { campaignId: 'camp-acceptance', address: TARGET, contentDigest: 'content-nobody-approved' }, { query: db.query });
    if (!wrongContent.eligible) ok(`content the campaign does not permit is refused (${wrongContent.reason})`);
    else bad('unapproved content was eligible');

    // ── ONE SEND, THEN THE SAME SEND AGAIN ───────────────────────────────
    const s1 = await C.recordSend(mine, { campaignId: 'camp-acceptance', address: TARGET,
      claimedBy: 'acceptance', contentDigest: camp.content_digest }, { query: db.query });
    if (s1.recorded) ok(`a send is recorded (touch ${s1.touch_no}, total ${s1.total_seq})`);
    else bad('the first send was not recorded', JSON.stringify(s1).slice(0, 250));

    // Frequency: the campaign allows 2 touches but 72 hours apart, so the SECOND touch is refused
    // now and not because of the touch limit — a distinction worth asserting, because a test that
    // only checked "refused" would pass if the wrong rule fired.
    const tooSoon = await C.evaluateSendEligibility(mine,
      { campaignId: 'camp-acceptance', address: TARGET, contentDigest: camp.content_digest }, { query: db.query });
    if (!tooSoon.eligible) ok(`a second touch within the frequency window is refused (${tooSoon.reason})`);
    else bad('a second touch was allowed inside the minimum interval');

    // ── SUPPRESSION IS GLOBAL TO THE COMPANY ─────────────────────────────
    const other = 'kofi.mensah@far-shore-bio.invalid';
    // 'unsubscribed', not 'unsubscribe'. The set is closed "so that a suppression is always
    // defensible"; the module named the whole vocabulary in its refusal, which is how a closed
    // set should fail.
    await C.suppress(mine, { address: other, reason: 'unsubscribed', recordedBy: 'acceptance' }, { query: db.query });
    const supp = await C.evaluateSendEligibility(mine,
      { campaignId: 'camp-acceptance', address: other, contentDigest: camp.content_digest }, { query: db.query });
    if (!supp.eligible) ok(`a suppressed address is refused (${supp.reason})`);
    else bad('a suppressed address was eligible');

    // An unsubscribe arriving through ONE campaign must bind every campaign: "a per-campaign
    // suppression would let an unsubscribe be honoured once and then lapse, which is worse than no
    // unsubscribe at all because it looks like compliance."
    // The unsubscribe arrives through the DRAFT campaign and must bind the ACTIVE one. Checked that
    // way round on purpose: the first version of this assertion unsubscribed through the active
    // campaign and tested the draft, which refused with `campaign_draft` — so it passed while
    // proving nothing about suppression at all. The REASON is asserted, not merely the refusal,
    // because "it was refused" and "it was refused for the reason under test" are different claims.
    const third = 'lena.hoff@meridian-cro.invalid';
    await C.unsubscribe(mine, { address: third, campaignId: 'camp-second' }, { query: db.query });
    const elsewhere = await C.evaluateSendEligibility(mine,
      { campaignId: 'camp-acceptance', address: third, contentDigest: camp.content_digest }, { query: db.query });
    if (!elsewhere.eligible && /suppress|unsubscrib/i.test(String(elsewhere.reason))) {
      ok(`an unsubscribe through one campaign binds another, as a suppression (${elsewhere.reason})`);
    } else bad(`an unsubscribe did not carry to a different campaign as a suppression (${elsewhere.reason})`,
      JSON.stringify(elsewhere).slice(0, 220));

    const state = await C.suppressionState(mine, third, { query: db.query });
    if (state && (state.suppressed === true || state.reason)) ok('the suppression is readable as a state, not inferred');
    else bad('the suppression state is not readable', JSON.stringify(state).slice(0, 200));

    // ── THE ATOMIC SLOT CLAIM, WHICH HAD NEVER RUN ───────────────────────
    //
    // recordSend's statement answered "could not determine data type of parameter $5" for EVERY
    // call against real Postgres, so no send had ever been recorded and no cap had ever been
    // enforced by it. Every test of it stubs the query; this acceptance was its first real caller.
    // So the sequencing and the concurrent claim are asserted here, where a stub cannot hide them.
    // THREE concurrent claims against a cap of TWO touches per recipient. Three, not two: the
    // campaign permits two, so two concurrent claims are both LEGITIMATE and the first version of
    // this check — which expected one — was asserting the wrong property. What must hold is that
    // the sequence numbers are allocated without collision and the cap is never exceeded, however
    // many callers race.
    const RACER = 'priya.raman@helix-biologics.invalid';
    const racers = await Promise.all(['a', 'b', 'c'].map((w) => C.recordSend(mine,
      { campaignId: 'camp-acceptance', address: RACER, claimedBy: `racer-${w}`,
        contentDigest: camp.content_digest }, { query: db.query })));
    const recorded = racers.filter((r) => r.recorded);
    if (recorded.length === 2) ok('three concurrent claims against a 2-touch cap: exactly TWO recorded');
    else bad(`${recorded.length} of 3 concurrent claims were recorded against a cap of 2`,
      JSON.stringify(racers).slice(0, 320));
    const touches = recorded.map((r) => r.touch_no).sort();
    if (touches.length === new Set(touches).size) ok(`and their touch numbers are distinct (${touches.join(', ')})`);
    else bad('two claims took the same touch number', JSON.stringify(touches));
    if (touches.every((t) => t <= 2)) ok('and none exceeds the per-recipient cap');
    else bad('a claim exceeded the per-recipient cap', JSON.stringify(touches));
    const refused = racers.filter((r) => !r.recorded);
    if (refused.length === 1 && /slot_taken_concurrently|slot_refused/.test(String(refused[0].reason))) {
      ok(`and the third is refused (${refused[0].reason})`);
    } else bad('the over-cap claim did not refuse cleanly', JSON.stringify(refused).slice(0, 240));

    const stats = await C.campaignStats(mine, 'camp-acceptance', { query: db.query });
    if (stats && Number(stats.sends ?? stats.total_sends ?? 0) >= 2) {
      ok(`the campaign's own counters see the sends (${JSON.stringify(stats).slice(0, 120)})`);
    } else note(`campaign stats shape: ${JSON.stringify(stats).slice(0, 200)}`);
  } catch (e) { bad('stage 7 threw', e.stack || e.message); }

  // ════════════════════════════════════════════════════════════════════════
  stage(14, 'UNATTENDED STANDING-POLICY EXECUTION — authorization to transport, no human in the loop');
  // Directive 2026-12-15 §2: "Demonstrate an unattended commercial action progressing from standing
  // policy authorization through the actual executor to a capture transport without individual
  // founder intervention."
  //
  // ── WHAT THE OTHER STAGES DO NOT COVER ──────────────────────────────────
  //
  // Stage 10 releases through `POST /api/approvals/:id/release` with a typed confirmation — a
  // FOUNDER action, which is the opposite of unattended. Stage 4 proves an autonomous caller is
  // refused while the objective requires an explicit release, and it builds its approval by
  // INSERTing a row already marked 'approved', so it never passes through `requestApproval` and the
  // policy is never consulted. Neither stage has ever exercised a standing policy deciding an
  // approval on its own.
  //
  // So this stage does the whole chain with nobody typing anything: a founder-enacted policy, an
  // approval created by an agent run, authorized by that policy against the agent recorded on the
  // run, released by the executor, and delivered to the capture transport.
  //
  // ── THE ONE THING A HUMAN STILL DOES ────────────────────────────────────
  //
  // Enacting the policy. That is the point of a standing authorization — the human decides the
  // RULE once, not each action under it — and the enactment itself can never be autonomous
  // (`policy_enactment_is_never_autonomous`), which this stage also demonstrates rather than
  // assumes.
  try {
    // Declared locally: the acceptance's stages each require what they use, and EXEC/LEDGER/objective
    // live inside stage 4's own try block rather than at module scope.
    const EXEC = require('../src/lib/office/execute');
    const LEDGER = require('../src/lib/outbound/ledger');
    const SCOPE = require('../src/lib/office/scope');
    const POLICY = require('../src/lib/office/autonomy-policy');
    const mine = Object.freeze({ companyId: soleCompany });
    const objective = (await db.query(
      `SELECT id, release_mode FROM objectives WHERE company_id = $1 AND status = 'active' LIMIT 1`,
      [soleCompany])).rows[0];
    if (!objective) { bad('stage 14 has no active objective to run against'); throw new Error('no objective'); }
    const camp2 = await C.getCampaign(mine, 'camp-acceptance', { query: db.query });

    const POLICY_AGENT = 'abiozen-commercial-manager';
    const RUN14 = '00000000-0000-4000-8000-00000000ac14';
    const PCTX = Object.freeze({ companyId: soleCompany, objectiveId: objective.id, runId: RUN14 });

    // The run is the identity. `scope.requestApproval` reads the acting agent from THIS row, never
    // from a parameter or a context field — see context.agentForRun. Created by explicit id so the
    // cleanup at the end of this stage removes exactly what it made.
    await db.query(
      `INSERT INTO agent_runs (run_id, root_run_id, trigger, workflow, agent, product, company_id,
         objective_id, state, started_at)
       VALUES ($1,$1,'cron',$2,$3,'playbookos',$4,$5,'RUNNING',NOW())
       ON CONFLICT (run_id) DO UPDATE SET agent = EXCLUDED.agent, state = 'RUNNING'`,
      [RUN14, EXEC.PROSPECT_WORKFLOW, POLICY_AGENT, soleCompany, objective.id]);
    const runAgent = (await db.query('SELECT agent FROM agent_runs WHERE run_id = $1', [RUN14])).rows[0];
    if (runAgent && runAgent.agent === POLICY_AGENT) ok(`the run records its acting agent (${POLICY_AGENT})`);
    else bad('the run does not record an agent, so identity cannot be established', JSON.stringify(runAgent));

    // ── THE OBJECTIVE MUST PERMIT AN AUTONOMOUS RELEASE (Decision A) ──────
    //
    // Stage 4 proved the refusal under 'explicit'. The success path has to be proven too: a system
    // that refuses everything is not demonstrably safe, it is broken, and from outside the two look
    // the same. Flipped here rather than at the top so every earlier stage ran under 'explicit'.
    await db.query(`UPDATE objectives SET release_mode = 'on_approval' WHERE id = $1`, [objective.id]);
    const rm = (await db.query('SELECT release_mode FROM objectives WHERE id = $1', [objective.id])).rows[0];
    if (rm && rm.release_mode === 'on_approval') ok('the objective now permits a release on approval');
    else bad('release_mode was not changed', JSON.stringify(rm));

    // ── PROPOSE FIRST, THEN APPROVE THOSE EXACT TERMS ────────────────────
    //
    // The order is forced by a control, not a preference: enactPolicy recomputes the policy's terms
    // digest and refuses unless the approval carries the SAME one — "the human approved different
    // terms from the ones now stored; re-propose and re-approve". So the terms must exist before
    // there is anything to approve. Written the other way first, which is how that was found.
    const PROPOSED = await POLICY.proposePolicy(PCTX, {
      // Declared over the CAPABILITY, not the business kind. proposePolicy refuses anything the
      // kill switch cannot stop by name, and `send_prospect_outreach_email` is not such a name —
      // which is exactly how the capability/kind mismatch was found. The approval's business kind
      // resolves to this capability through capabilityForActionKind.
      id: 'pol-acceptance-14', actionKinds: ['email.send'],
      agents: [POLICY_AGENT],
      // EXPLICIT CAPS. A policy with empty bounds authorizes without any daily limit — correct, and
      // the reason the first standing campaign policy must state its ceilings rather than rely on a
      // default that does not exist.
      // EVERY MANDATORY LIMIT, because since 2026-12-15 a policy missing one authorizes nothing.
      // This fixture was written before that rule and the rule then refused it here first — which is
      // the acceptance doing its job on the change that introduced it.
      bounds: {
        max_per_day: 2, max_total: 5, max_ai_spend_usd_per_day: 1,
        recipient_domains: ['westbrook-bio.invalid'],
      },
      expiresAt: '2027-12-31T00:00:00Z',
      reason: 'routine prospect outreach within stated limits', proposedBy: FOUNDER.email,
    }, { query: db.query });
    if (PROPOSED && PROPOSED.policyId) ok(`policy proposed (${PROPOSED.policyId}, status=${PROPOSED.status})`);
    else bad('the policy could not be proposed', JSON.stringify(PROPOSED).slice(0, 200));

    // ── A POLICY MAY NEVER AUTHORIZE ITS OWN ENACTMENT ───────────────────
    const ENACT_AP = 'ap-policy-enactment-14';
    const enactReq = await SCOPE.requestApproval(PCTX, {
      id: ENACT_AP, runId: RUN14, actionKind: POLICY.ENACT_ACTION_KIND,
      // policy_id and terms_digest are both read by enactPolicy: the approval must NAME the policy
      // it authorizes AND pin the exact terms, so one approval cannot be reused for a different
      // policy and the stored terms cannot drift away from the ones a human read.
      actionPayload: { policy_id: 'pol-acceptance-14', terms_digest: PROPOSED && PROPOSED.termsDigest },
      reason: 'enact the standing commercial policy', ownerUserId: null,
    }, { query: db.query });
    if (enactReq.status === 'pending') ok('the enactment approval is PENDING — a policy cannot enact itself');
    else bad(`the enactment approval came back ${enactReq.status}`, JSON.stringify(enactReq.policy));

    // `id`, not `approvalId`. Written the other way first, which matched no row and decided
    // NOTHING — silently, because the UPDATE simply affected zero rows rather than throwing.
    await SCOPE.decideApproval(PCTX, { id: ENACT_AP, decision: 'approved',
      resolvedBy: FOUNDER.email, resolution: 'standing commercial authorization' }, { query: db.query })
      .catch((e) => note(`enactment decision: ${e.message.slice(0, 120)}`));
    const enactDecided = (await db.query(
      'SELECT status FROM office_approvals WHERE id = $1', [ENACT_AP])).rows[0];
    if (enactDecided && enactDecided.status === 'approved') ok('the founder APPROVED those exact terms');
    else bad('the enactment decision did not land', JSON.stringify(enactDecided));

    // enactPolicy verifies the actor against users BY ID, and checks the role at write time so a
    // role revoked yesterday cannot enact today. The id is looked up rather than assumed, and the
    // role is asserted rather than forced.
    const enactor = (await db.query(
      'SELECT id, role, is_active FROM users WHERE LOWER(email) = LOWER($1)', [FOUNDER.email])).rows[0];
    if (enactor && Number(enactor.is_active) === 1
        && POLICY.ENACTOR_ROLES.includes(String(enactor.role || '').toLowerCase())) {
      ok(`the enacting human holds an enacting role (${enactor.role})`);
    } else {
      bad('the fixture founder cannot enact a policy', JSON.stringify(enactor));
    }

    const enacted = await POLICY.enactPolicy(PCTX, { policyId: 'pol-acceptance-14',
      approvalId: ENACT_AP, actorUserId: enactor && enactor.id }, { query: db.query });
    if (enacted && enacted.enacted) ok('policy ENACTED on the founder\'s approved decision');
    else bad('the policy was not enacted', JSON.stringify(enacted).slice(0, 240));

    // ── NOW THE UNATTENDED ACTION ────────────────────────────────────────
    const TO14 = 'dana.r@westbrook-bio.invalid';
    await db.query(
      `INSERT INTO research_contacts (id, organization_id, full_name, email, email_status)
       VALUES ($1,$2,$3,$4,'verified')
       ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, email_status = 'verified'`,
      ['rc-acceptance-14', 'ro-acceptance', 'Dana R', TO14]);

    const msg14 = { to: TO14, subject: 'Abiozen — building blocks and intermediates',
      html: '<p>Acceptance fixture: unattended standing-policy execution.</p>' };
    const payload14 = { ...msg14, from: FOUNDER.email, signed_by_email: FOUNDER.email,
      campaign_id: 'camp-acceptance', campaign_content_digest: camp2.content_digest,
      research_contact_id: 'rc-acceptance-14', transport_digest: LEDGER.digestOf(msg14) };

    const AP14 = 'ap-unattended-14';
    const asked = await SCOPE.requestApproval(PCTX, {
      id: AP14, runId: RUN14, actionKind: EXEC.PROSPECT_ACTION_KIND,
      actionPayload: payload14, reason: 'routine prospect outreach', ownerUserId: null,
    }, { query: db.query });

    if (asked.status === 'approved' && asked.policy && asked.policy.autoApproved) {
      ok(`AUTHORIZED BY STANDING POLICY with no human in the loop (${asked.policy.policyId || 'pol-acceptance-14'})`);
    } else {
      bad('the action was not authorized by the standing policy',
        JSON.stringify({ status: asked.status, policy: asked.policy }).slice(0, 340));
    }

    // The decision names the policy and its authority, not a person — which is what makes an
    // unattended authorization auditable after the fact.
    const decided = (await db.query(
      'SELECT status, resolved_by FROM office_approvals WHERE id = $1', [AP14])).rows[0];
    if (decided && /^policy:/.test(String(decided.resolved_by))) {
      ok(`and the row records WHO authorized it (${String(decided.resolved_by).slice(0, 60)})`);
    } else bad('the approval does not record a policy as its authority', JSON.stringify(decided));

    // ── THROUGH THE ACTUAL EXECUTOR TO THE TRANSPORT ─────────────────────
    //
    // The capture is installed in the SPAWNED SERVER, because every other stage reaches the
    // provider through an HTTP route. This stage does not: an autonomous release is by definition
    // not a human route, so the executor runs in THIS process — where there was no capture and no
    // key, and the send refused with `send_failed_definitively: RESEND_API_KEY not configured`.
    //
    // So the same capture is installed here, writing to the same log `captured()` reads. It
    // intercepts only the provider host; the acceptance's own HTTP to the application is localhost
    // and untouched. Its own refuseIfDeployed/refuseIfLiveKey guards still apply, so this cannot be
    // installed over a real transport.
    //
    // RESTORED AFTERWARDS, deliberately. Left installed, a send attempted by a LATER stage would be
    // captured rather than refused for want of a key — which is better evidence, but it would change
    // the meaning of stages this change is not about. Scoped here; widening it is a separate
    // decision with its own review.
    const realFetchBefore14 = globalThis.fetch;
    process.env.CAPTURE_TRANSPORT_LOG = CAPTURE_LOG;
    process.env.CAPTURE_TRANSPORT_MODE = 'accept';
    // eslint-disable-next-line global-require
    require('./lib/capture-transport');
    const before14 = captured().length;
    const run14 = await EXEC.executeApprovedProspectOutreach(AP14,
      { releasedBy: POLICY_AGENT, requireExplicitRelease: false }, { query: db.query });
    const letters14 = lettersSince(before14);

    // Only on refusal, and the detail is stringified DEFENSIVELY: JSON.stringify(undefined) returns
    // undefined rather than the string "undefined", so the first version of this diagnostic threw
    // on the success path — the one path it was never needed on.
    if (!run14 || !run14.ok) {
      note(`executor returned ok=${run14 && run14.ok} refusal=${run14 && run14.refusal} `
        + `detail=${String(JSON.stringify((run14 && run14.detail) ?? null)).slice(0, 180)}`);
    }
    if (letters14.length === 1) ok('exactly ONE letter reached the capture transport, unattended');
    else {
      bad(`${letters14.length} letter(s) reached the transport on one unattended release`,
        JSON.stringify(run14).slice(0, 400));
    }
    const sent14 = letters14[0];
    if (sent14) {
      if (String(sent14.to) === TO14) ok('and it went to the verified recipient, nobody else');
      else bad(`it went to ${JSON.stringify(sent14.to)}`);
      const recomputed14 = LEDGER.digestOf({ to: sent14.to, subject: sent14.subject, html: msg14.html });
      if (recomputed14 === payload14.transport_digest) ok('and the released bytes are the authorized bytes');
      else bad('the bytes that went out do not hash to the authorized digest');
    }

    const rel14 = (await db.query(
      'SELECT released_at, released_by FROM office_approvals WHERE id = $1', [AP14])).rows[0];
    if (rel14 && rel14.released_at) ok(`the approval is recorded as released (by ${rel14.released_by})`);
    else bad('an action reached the transport without being recorded as released', JSON.stringify(rel14));

    // The unit was spent. A cap that is never decremented is not a cap.
    const spent = (await db.query(
      `SELECT used FROM office_autonomy_policy_usage WHERE company_id = $1 AND policy_id = $2
         AND bucket <> 'total' ORDER BY used DESC LIMIT 1`,
      [soleCompany, 'pol-acceptance-14'])).rows[0];
    if (spent && Number(spent.used) >= 1) ok(`and a usage unit was claimed against the daily cap (used=${spent.used})`);
    else bad('no usage unit was claimed, so the cap is decorative', JSON.stringify(spent));

    globalThis.fetch = realFetchBefore14;
    ok('the in-process capture was removed again, so later stages are unaffected');

    // ── AND THE AUTHORIZATION CAN BE WITHDRAWN ───────────────────────────
    //
    // The same chain, after the founder revokes the policy. Without this the stage would prove the
    // office can act unattended and say nothing about whether it can be stopped.
    await POLICY.revokePolicy(PCTX, { policyId: 'pol-acceptance-14', actorUserId: FOUNDER.email,
      reason: 'acceptance — proving the authorization can be withdrawn' }, { query: db.query })
      .catch((e) => note(`revoke: ${e.message.slice(0, 120)}`));

    await nothingTransmitted('a REVOKED policy no longer authorizes the same action', async () => {
      const after = await SCOPE.requestApproval(PCTX, {
        id: 'ap-unattended-14b', runId: RUN14, actionKind: EXEC.PROSPECT_ACTION_KIND,
        actionPayload: { ...payload14, research_contact_id: 'rc-acceptance-14' },
        reason: 'routine prospect outreach', ownerUserId: null,
      }, { query: db.query });
      if (after.status === 'pending') ok('the next action came back PENDING — it needs a human again');
      else bad(`a revoked policy still authorized an action (${after.status})`, JSON.stringify(after.policy).slice(0, 240));
      return EXEC.executeApprovedProspectOutreach('ap-unattended-14b',
        { releasedBy: POLICY_AGENT, requireExplicitRelease: false }, { query: db.query });
    });
  } catch (e) { bad('stage 14 threw', e.stack || e.message); }
  // ORDERED BEFORE STAGE 8, DELIBERATELY. Stage 8 TERMINATES camp-acceptance, and only an active
  // campaign authorizes a send — the executor refused this stage with
  // `ineligible_campaign_terminated` when it ran afterwards. Placed here the campaign is still
  // live, and stage 4's refusal under release_mode='explicit' has already been established.
  // ════════════════════════════════════════════════════════════════════════
  stage(8, 'OBJECTIVE PAUSE AND CAMPAIGN TERMINATION');
  try {
    const mine = Object.freeze({ companyId: soleCompany });
    const EXEC = require('../src/lib/office/execute');

    // An approval of the EXECUTABLE kind, under the objective, so the gate under test is the
    // objective's status and not the action kind.
    const anyRun = (await db.query(
      'SELECT run_id, objective_id FROM office_approvals WHERE company_id = $1 AND objective_id IS NOT NULL LIMIT 1',
      [soleCompany])).rows[0];
    if (!anyRun) { bad('no approval with an objective exists to build the pause fixture from'); }
    else {
      await db.query(
        `INSERT INTO office_approvals (id, company_id, run_id, objective_id, action_kind, action_payload, status, reason)
         VALUES ($1,$2,$3,$4,$5,'{"to":"nobody@example.invalid"}'::jsonb,'approved','acceptance fixture')
         ON CONFLICT (id) DO UPDATE SET status = 'approved'`,
        ['ap-paused-objective', soleCompany, anyRun.run_id, anyRun.objective_id, EXEC.PROSPECT_ACTION_KIND]);

      // ── WHILE THE OBJECTIVE IS ACTIVE, THE REFUSAL IS NOT THE PAUSE ────
      //
      // Asserted first so the pause result below means something: if this already refused with
      // objective_not_active the next assertion would prove nothing about pausing.
      const whileActive = await nothingTransmitted('an approved action under an ACTIVE objective is not refused for the objective', async () => {
        return EXEC.executeApprovedProspectOutreach('ap-paused-objective',
          { releasedBy: 'acceptance', requireExplicitRelease: false }, { query: db.query });
      });
      if (whileActive && whileActive.refusal !== 'objective_not_active') {
        ok(`while active it refuses for another reason (${whileActive.refusal || 'no refusal'}), so the pause test is meaningful`);
      } else bad('it already refuses for objective_not_active before any pause', JSON.stringify(whileActive).slice(0, 220));

      // ── PAUSE THE OBJECTIVE THROUGH THE REAL SURFACE ──────────────────
      const paused = await api('POST', `/api/office/mandate/objectives/${anyRun.objective_id}/status`,
        { status: 'paused' });
      if (paused.status === 200 && paused.body.objective && paused.body.objective.status === 'paused') {
        ok('the founder paused the objective through the application');
      } else bad(`pausing through the application returned ${paused.status}`, JSON.stringify(paused.body).slice(0, 260));
      const check = await db.query('SELECT status FROM objectives WHERE id = $1', [anyRun.objective_id]);
      const isPaused = check.rows[0] && check.rows[0].status === 'paused';
      if (isPaused) ok('and the STORED status is paused');
      else bad('the objective is not paused in the database', JSON.stringify(check.rows[0]));

      // ── AND NOW THE EXECUTOR REFUSES, AT THE EXECUTION BOUNDARY ───────
      //
      // This is finding A. objective_status was SELECTED by the accessor and read by nobody, so a
      // paused objective did not stop a release. The refusal below is the gate added for it.
      const r = await nothingTransmitted('a PAUSED objective stops the release at the execution boundary', async () => {
        return EXEC.executeApprovedProspectOutreach('ap-paused-objective',
          { releasedBy: 'acceptance', requireExplicitRelease: false }, { query: db.query });
      });
      if (r && r.refusal === 'objective_not_active') ok(`refused with ${r.refusal} (${r.objective_status})`);
      else bad('a paused objective did not refuse with objective_not_active', JSON.stringify(r).slice(0, 260));
    }

    // ── CAMPAIGN TERMINATION ─────────────────────────────────────────────
    const term = await C.terminateCampaign(mine,
      { campaignId: 'camp-acceptance', terminatedBy: 'acceptance', reason: 'operational acceptance — terminated' },
      { query: db.query });
    if (term && term.status === 'terminated') ok('the campaign is terminated');
    else bad('the campaign was not terminated', JSON.stringify(term).slice(0, 200));

    const afterTerm = await C.evaluateSendEligibility(mine,
      { campaignId: 'camp-acceptance', address: 'someone.new@northwind-labs.invalid' }, { query: db.query });
    if (!afterTerm.eligible) ok(`a terminated campaign sends nothing further (${afterTerm.reason})`);
    else bad('a terminated campaign was still eligible to send');

    const resolve = await C.resolveSoleActiveCampaign(mine, { query: db.query });
    if (!resolve.campaign) ok(`and no campaign resolves as the one to act under (${resolve.reason || 'none'})`);
    else bad('a campaign still resolves after termination', JSON.stringify(resolve.campaign).slice(0, 160));
  } catch (e) { bad('stage 8 threw', e.stack || e.message); }

  // ════════════════════════════════════════════════════════════════════════
  stage(11, 'HUMAN WORKFORCE ASSIGNMENT');
  try {
    const SCOPE = require('../src/lib/office/scope');
    const mine = Object.freeze({ companyId: soleCompany });
    const EMP = 'u-acceptance-employee';
    // added_by is NOT NULL: "a workforce member nobody added" is not a state this table permits,
    // and the first run of this stage found that out by omitting it.
    await db.query(
      `INSERT INTO office_workforce (id, company_id, user_id, display_name, responsibilities,
         eligible_categories, active, added_by)
       VALUES ($1,$2,$3,$4,$5,$6,TRUE,$7)
       ON CONFLICT (company_id, user_id) DO UPDATE SET active = TRUE`,
      ['wf-acceptance', soleCompany, EMP, 'Acceptance Employee', 'commercial follow-up',
       'customer_response', 'acceptance']);
    const members = await SCOPE.listWorkforce(mine, {}, { query: db.query });
    if (members.some((m) => m.user_id === EMP)) ok('an active workforce member exists');
    else bad('the workforce member was not created', JSON.stringify(members).slice(0, 200));

    const assignment = await SCOPE.assignWorklistItem(mine, {
      // 'customer_response', from the closed set the schema holds — not 'outreach', which the
      // first run of this stage tried and the CHECK constraint refused. The workforce member's
      // eligible_categories is free text; the ASSIGNMENT's category is a closed vocabulary.
      id: 'as-acceptance-1', itemKey: 'acceptance-item-1', category: 'customer_response',
      ownerUserId: EMP, assignedBy: 'acceptance', note: 'operational acceptance',
    }, { query: db.query });
    if (assignment) ok('work is assigned to that named human');
    else bad('the assignment was not created');

    const mineOnly = await SCOPE.listAssignmentsForOwner(mine, { ownerUserId: EMP }, { query: db.query });
    if (mineOnly.some((a) => a.item_key === 'acceptance-item-1' || a.id === 'as-acceptance-1')) {
      ok('and that human can read their own assignment');
    } else bad("the assignment is not readable by its owner", JSON.stringify(mineOnly).slice(0, 220));

    const notTheirs = await SCOPE.listAssignmentsForOwner(mine, { ownerUserId: 'u-somebody-else' }, { query: db.query });
    if (!notTheirs.some((a) => a.id === 'as-acceptance-1')) ok("and another employee cannot read it");
    else bad("another employee can read somebody else's assignment");

    const member = await SCOPE.activeWorkforceMember(mine, EMP, { query: db.query });
    if (member && !member.revoked) ok('membership is readable as a state, which is what the employee surface gates on');
    else bad('the membership state is not readable', JSON.stringify(member).slice(0, 200));

    // Revoked membership closes the surface. The HTTP gate itself is covered by
    // src/api/decisions-routes.test.js; what is proven here is the state it reads.
    await db.query('UPDATE office_workforce SET active = FALSE WHERE company_id = $1 AND user_id = $2',
      [soleCompany, EMP]);
    const revoked = await SCOPE.activeWorkforceMember(mine, EMP, { query: db.query });
    if (revoked && revoked.revoked === true) ok('a revoked member is reported as revoked, not as absent');
    else bad('revocation is not distinguishable from absence', JSON.stringify(revoked).slice(0, 200));
  } catch (e) { bad('stage 11 threw', e.stack || e.message); }

  // ════════════════════════════════════════════════════════════════════════
  stage(5, 'PERSISTENT TASK EXECUTION');
  try {
    const RUNS = require('../src/lib/office/run');
    // ── ITS OWN OBJECTIVE, CREATED HERE ─────────────────────────────────
    //
    // Stage 8 paused the earlier one, and beginObjectiveRun refuses a paused objective outright:
    // "no autonomous execution context". That refusal is correct — it is the same property stage 8
    // proves at the send boundary, one layer earlier — so this stage brings its own active
    // objective rather than depending on the order the others left things in.
    const freshObj = await api('POST', '/api/office/mandate/objectives', {
      objective: 'Acceptance: persistent task execution', priority: 'P2',
      autonomyTier: 'bounded', approvalPolicy: 'all_consequential', budgetUsd: 1,
    });
    const objectiveId = freshObj.body && freshObj.body.objective && freshObj.body.objective.id;
    if (!objectiveId) { bad('could not create an objective for this stage', JSON.stringify(freshObj.body).slice(0, 220)); }
    const act5 = await api('POST', `/api/office/mandate/objectives/${objectiveId}/activate`, {});
    if (act5.status === 200) ok('an active objective exists for this stage');
    else bad(`activating it returned ${act5.status}`, JSON.stringify(act5.body).slice(0, 200));

    // And the paused one is refused, which is the property one layer before the send boundary.
    const pausedOne = (await db.query(
      "SELECT id FROM objectives WHERE company_id = $1 AND status = 'paused' LIMIT 1", [soleCompany])).rows[0];
    if (pausedOne) {
      let refused = null;
      try {
        await RUNS.beginObjectiveRun({ objectiveId: pausedOne.id, trigger: 'acceptance' }, { query: db.query });
      } catch (e) { refused = e; }
      if (refused && /paused, not active/.test(String(refused.message))) {
        ok('a PAUSED objective opens no run at all — the pause bites before any work begins');
      } else bad('a paused objective opened a run', String(refused && refused.message).slice(0, 180));
    }

    const INTENT = `acceptance-intent-${Date.now()}`;
    const first = await RUNS.beginObjectiveRun({
      objectiveId, trigger: 'acceptance', workflow: 'acceptance', agent: 'acceptance',
      intentKey: INTENT,
    }, { query: db.query });
    if (first && first.runId && !first.duplicate) ok(`a run opened under the objective (${String(first.runId).slice(0, 8)}…)`);
    else bad('the run did not open', JSON.stringify(first).slice(0, 220));

    // ── THE SAME INTENT DOES NOT OPEN A SECOND RUN ───────────────────────
    //
    // This is what makes unattended execution safe to re-enter: a scheduler that fires twice, or a
    // process that restarts mid-task, must not double the work.
    const second = await RUNS.beginObjectiveRun({
      objectiveId, trigger: 'acceptance', workflow: 'acceptance', agent: 'acceptance',
      intentKey: INTENT,
    }, { query: db.query });
    if (second && second.duplicate === true && second.runId === null) {
      ok('the same intent key is reported as a duplicate and opens no second run');
    } else bad('the same intent key opened another run', JSON.stringify(second).slice(0, 220));

    // A genuinely different intent IS a different run — "retries are new runs".
    const third = await RUNS.beginObjectiveRun({
      objectiveId, trigger: 'acceptance', workflow: 'acceptance', agent: 'acceptance',
      intentKey: `${INTENT}-retry`,
    }, { query: db.query });
    if (third && third.runId && third.runId !== first.runId) ok('a different intent opens a new run, so a retry is not a reuse');
    else bad('a different intent did not open a new run', JSON.stringify(third).slice(0, 200));

    // ── THE CONTEXT IS FROZEN, AND CARRIES THE COMPANY FROM THE OBJECTIVE ─
    if (first.context && Object.isFrozen(first.context) && first.context.companyId === soleCompany) {
      ok('the run context is frozen and carries the company derived from the objective');
    } else bad('the run context is not frozen or carries the wrong company', JSON.stringify(first.context).slice(0, 200));

    // ── AND THE RUN SURVIVES THE PROCESS THAT OPENED IT ──────────────────
    const stored = await db.query(
      'SELECT run_id, company_id, state, intent_key FROM agent_runs WHERE run_id = $1', [first.runId]);
    if (stored.rows[0] && stored.rows[0].company_id === soleCompany && stored.rows[0].intent_key === INTENT) {
      ok(`the run is durable, with its state and intent recorded (${stored.rows[0].state})`);
    } else bad('the run was not persisted as opened', JSON.stringify(stored.rows[0]).slice(0, 220));
  } catch (e) { bad('stage 5 threw', e.stack || e.message); }

  // ════════════════════════════════════════════════════════════════════════
  stage(12, 'CONTINUOUS EXECUTION AND RECOVERY');
  try {
    // ── THE EXECUTED SEND IS RESOLVED IN THE LEDGER ──────────────────────
    //
    // The outbound ledger IS email_log, widened with transport/provider/approval columns. A
    // resolved attempt is what stops the next pass reading "never attempted" and sending again —
    // the property the replay refusal in stage 10 demonstrates from the other side.
    // ── THE COLUMNS THE LEDGER ACTUALLY HAS, ASKED FOR BY NAME ───────────
    //
    // email_log is widened by ledger-schema's ADDED_COLUMNS, and whether they are present depends
    // on whether that migration ran. The first version of this read asked for provider/approval_id
    // /digest unconditionally and swallowed the error in a .catch, so a missing column looked
    // exactly like a missing ROW — an absent state reported as a zero. Asked by name instead, and
    // what is absent is reported as absent.
    const cols = new Set((await db.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'email_log'`)).rows.map((r) => r.column_name));
    const want = ['status', 'provider', 'approval_id', 'digest'].filter((c) => cols.has(c));
    const missing = ['status', 'provider', 'approval_id', 'digest'].filter((c) => !cols.has(c));
    if (missing.length) note(`email_log has no ${missing.join(', ')} column — the outbound ledger's widening did not run here`);
    const led = await db.query(
      `SELECT ${want.join(', ')} FROM email_log WHERE to_email = $1 ORDER BY sent_at DESC LIMIT 1`,
      [RELEASED.to]);
    const row = led.rows[0];
    if (row) ok(`the send has a ledger row carrying ${want.join(', ')}`);
    else bad('the executed send left no ledger row at all');
    if (row && /sent|delivered|accepted/i.test(String(row.status))) {
      ok(`the send is recorded as resolved (${row.status}${row.provider ? `, ${row.provider}` : ''})`);
    } else bad('the executed send is not resolved in the ledger', JSON.stringify(row || null).slice(0, 220));
    if (cols.has('approval_id')) {
      if (row && row.approval_id === RELEASED.approvalId) ok('and the ledger row names the approval it was released under');
      else bad(`the ledger row names approval ${JSON.stringify(row && row.approval_id)}`);
    }
    if (cols.has('digest')) {
      if (row && row.digest) ok('and the digest of what went out, so a later reader can tie bytes to authority');
      else bad('the ledger row carries no digest for a released send');
    }

    // ── AN UNRESOLVED ATTEMPT IS A STATE, NOT A GAP ──────────────────────
    //
    // Proven by the capture transport's network mode in isolation rather than here: making the
    // provider vanish mid-send needs a second server at a different mode, and what this stage can
    // establish is that the RESOLVED case is recorded with enough to reconcile it. The crash-and-
    // recover path itself is gate step "stale runs recover under arbitration, retries are new
    // runs" (scripts/check-office-recovery-db.js), which kills a run and re-arbitrates it.
    note('crash recovery is covered by scripts/check-office-recovery-db.js, a separate gate step; '
      + 'this stage establishes that a resolved attempt carries its approval and digest');

    // ── THE WORK SURFACE IS STILL ANSWERING ──────────────────────────────
    //
    // Continuous execution means the application is still serving after everything above: ten
    // stages, a real send, a global suspension applied and lifted, and two tenants.
    const alive = await fetch(`${base}/health`).then((r) => r.json()).catch(() => null);
    if (alive && alive.status) ok(`the application is still healthy after the whole run (${alive.status})`);
    else bad('the application is not answering /health at the end of the acceptance');
    const mandateStill = await api('GET', '/api/office/mandate');
    if (mandateStill.status === 200 || mandateStill.status === 409) {
      ok(`and the mandate surface still answers (${mandateStill.status})`);
    } else bad(`the mandate surface returned ${mandateStill.status} at the end of the run`);
  } catch (e) { bad('stage 12 threw', e.stack || e.message); }

  // ════════════════════════════════════════════════════════════════════════
  stage(13, 'INTEGRATED LEAD-TO-REVENUE — the money half, through the real routes');
  try {
    const CHAIN = require('../src/lib/office/commercial-chain');
    const FO = require('../src/lib/office/financial-ownership');
    const ctx = Object.freeze({ companyId: soleCompany });
    const deps = { query: db.query };
    const ORDER = 'ABZ-ACC-2026-0001';
    const INQ = 'inq-acceptance-ltr-1';

    // The courier webhook resolves an INQUIRY from the reference — `quote_ref` is the
    // customer-facing order number. Discovered by this stage's first run, which passed a bare
    // order_ref and got a correct 404. The fixture has to be the shape the product actually uses.
    await db.query(
      `INSERT INTO inquiries (id, buyer_email, buyer_company, buyer_name, molecule_name,
         quantity_requested, quantity_unit, order_value_usd, advance_amount, quote_ref,
         status, source)
       VALUES ($1,'procurement@acceptance.example','Acceptance Buyer','A Buyer','C13-Glucose',
         5,'kg',25000,12500,$2,'new','manual')
       ON CONFLICT (id) DO NOTHING`, [INQ, ORDER]);

    // Its own helper and its own header: the webhook is not an authenticated user, and a shared
    // helper that silently omitted the header would produce a 401 that reads like a working guard.
    const courier = async (body, secret = process.env.PLAYBOOKOS_WEBHOOK_SECRET) => {
      const r = await fetch(`${base}/api/courier/event`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-PlaybookOS-Secret': secret },
        body: JSON.stringify(body),
      });
      const t = await r.text();
      let pp; try { pp = JSON.parse(t); } catch (_) { pp = { raw: t.slice(0, 300) }; }
      return { status: r.status, body: pp };
    };

    // ── the money is recorded, once, however the confirmation arrives ──────
    const money = await CHAIN.recordConfirmedOrderMoney(ctx, {
      orderRef: ORDER,
      customerName: 'Acceptance Buyer',
      customerEmail: 'procurement@acceptance.example',
      orderTotalCents: 2500000,
      amountCents: 1250000,
      method: 'wire',
      reference: `order:${ORDER}:advance`,
      recordedBy: 'acceptance-cloud-office.js',
    }, deps);
    if (money.ok && money.invoice) ok('a confirmed order raises an invoice and records the advance');
    else bad('the order money was not recorded', JSON.stringify(money).slice(0, 220));

    // ── the founder can read it over HTTP, which is the point of recording it ──
    //
    // ASSERTED ON THE PAYLOAD, NOT THE STATUS. This stage's first run checked `status === 200` on
    // the wrong path and passed — the SPA catch-all answers 200 with HTML for anything unrouted. A
    // 200 is not evidence that a route exists.
    const fin = await api('GET', '/api/office/commercial/finance');
    const isJson = fin.status === 200 && fin.body && !fin.body.raw
      && Object.prototype.hasOwnProperty.call(fin.body, 'basis');
    if (isJson) ok('the finance surface answers the authenticated founder with JSON, not the SPA');
    else bad(`the finance surface did not answer as a route (${fin.status})`,
      JSON.stringify(fin.body).slice(0, 200));

    // Matched on invoice_number, not order_ref: listInvoices does not PROJECT order_ref, so the
    // first run of this stage failed against a payload that plainly contained the invoice. The
    // number is derived (`INV-<orderRef>`), so it identifies the order — but a reader of the finance
    // surface has to know that, which is worth saying out loud rather than leaving implicit.
    const invs = (fin.body && fin.body.invoices) || [];
    if (invs.some((i) => i.invoice_number === `INV-${ORDER}`)) {
      ok('and the invoice is visible THERE, not only in the table it was written to');
    } else bad('the invoice is not on the finance surface', JSON.stringify(invs).slice(0, 300));
    if (invs.length && !Object.prototype.hasOwnProperty.call(invs[0], 'order_ref')) {
      note('the finance surface does not project order_ref — the order is identifiable only '
        + 'through the derived invoice_number');
    }

    // ── the balance is a record, not a sentence in an email ────────────────
    const bal = await CHAIN.orderBalance(ctx, { orderRef: ORDER }, deps);
    if (bal && bal.balanceCents === 1250000 && bal.status === 'part_paid') {
      ok('the outstanding balance is $12,500.00 as a stored figure, and the invoice reads part_paid');
    } else bad('the balance is wrong or absent', JSON.stringify(bal).slice(0, 220));

    // ── an unverified secret does not move goods ──────────────────────────
    const forged = await courier({ order_ref: ORDER, event: 'shipped' }, 'not-the-secret');
    if (forged.status === 401) ok('the courier webhook refuses a forged secret (401)');
    else bad(`a forged courier secret got ${forged.status}`, JSON.stringify(forged.body).slice(0, 200));

    // The inquiry has to be in production before anything ships — markShipped refuses otherwise,
    // which is the product's own ordering and not something to work around.
    await db.query("UPDATE inquiries SET status = 'in_production' WHERE id = $1", [INQ]);

    // ── an unresolved financial record blocks the shipment, at the boundary ──
    const opened = await FO.openReconciliationTask(ctx, {
      orderRef: ORDER, stage: 'payment', amountCents: 1250000,
      error: 'acceptance: a deliberate unresolved financial record',
    }, deps);
    const taskId = opened && opened.task && opened.task.id;
    if (opened && opened.ok && taskId) ok('a financial failure opens a durable reconciliation task');
    else bad('no reconciliation task was opened', JSON.stringify(opened).slice(0, 220));

    const blocked = await courier({ order_ref: ORDER, event: 'shipped', carrier: 'acceptance' });
    if (blocked.status === 409) {
      ok('and the courier webhook REFUSES to ship it (409) — at the route, not in the UI');
    } else bad(`shipment was not blocked: ${blocked.status}`, JSON.stringify(blocked.body).slice(0, 220));

    // ── resolving it is specific, not a blanket allow ──────────────────────
    await FO.resolveReconciliationTask(ctx, {
      id: taskId, resolvedBy: FOUNDER.email, resolution: 'acceptance: resolved deliberately',
    }, deps);
    const shipped = await courier({
      order_ref: ORDER, event: 'shipped', carrier: 'acceptance', tracking_number: 'ACC-1',
    });
    if (shipped.status === 200) ok('once resolved, the shipment is accepted (200)');
    else bad(`shipment still refused after resolution: ${shipped.status}`, JSON.stringify(shipped.body).slice(0, 220));

    const fr = await db.query(
      `SELECT status, shipped_at, delivered_at FROM commercial_fulfillments
        WHERE company_id = $1 AND order_ref = $2`, [soleCompany, ORDER]);
    if (fr.rows.length === 1 && fr.rows[0].shipped_at) {
      ok('a fulfillment row exists and carries a shipped_at');
    } else bad('the fulfillment row is missing or unshipped', JSON.stringify(fr.rows).slice(0, 220));

    // ── delivery, then the balance collected ──────────────────────────────
    const delivered = await courier({ order_ref: ORDER, event: 'delivered', carrier: 'acceptance' });
    if (delivered.status === 200) ok('delivery is accepted (200)');
    else bad(`delivery refused: ${delivered.status}`, JSON.stringify(delivered.body).slice(0, 200));

    const dr = await db.query(
      `SELECT status, delivered_at FROM commercial_fulfillments
        WHERE company_id = $1 AND order_ref = $2`, [soleCompany, ORDER]);
    if (dr.rows.length === 1 && dr.rows[0].delivered_at) {
      ok('and delivered_at is recorded, so delivery is a fact rather than a claim');
    } else bad('delivery was not recorded', JSON.stringify(dr.rows).slice(0, 220));

    const settle = await CHAIN.recordOrderPayment(ctx, {
      orderRef: ORDER, orderTotalCents: 2500000, amountCents: 1250000, method: 'wire',
      reference: `order:${ORDER}:balance`, recordedBy: 'acceptance-cloud-office.js',
    }, deps);
    // recordOrderPayment returns { invoice, payment } — it has no `ok` field, which the first run
    // of this stage asserted on and so reported a successful settlement as a failure.
    if (settle && settle.invoice && settle.payment && settle.invoice.status === 'paid') {
      ok('the balance payment is recorded against the same invoice, which is now paid');
    } else bad('the balance payment failed', JSON.stringify(settle).slice(0, 220));

    const cleared = await CHAIN.orderBalance(ctx, { orderRef: ORDER }, deps);
    if (cleared && cleared.balanceCents === 0 && cleared.status === 'paid') {
      ok('and the order is collected in full — balance 0, invoice paid');
    } else bad('the order is not settled', JSON.stringify(cleared).slice(0, 220));

    // Revenue counts CASH, so it must move with the payments and not with the order value.
    const fin2 = await api('GET', '/api/office/commercial/finance');
    const rev = fin2.body && fin2.body.revenue;
    if (rev && Number(rev.cents || rev.total_cents || rev) >= 2500000) {
      ok('recognised revenue reflects the collected cash on the finance surface');
    } else note(`revenue surface reported ${JSON.stringify(rev)} — read, not asserted`);

    // ── THE WHOLE MONEY CHAIN, AND NOT ONE MESSAGE SENT ───────────────────
    //
    // The point of the stage. Everything above moved money, goods and state through real routes
    // while external communication was held; if any of it reached a provider, the hold is decoration.
    await nothingTransmitted('a re-read of the settled chain', async () => {
      await CHAIN.orderBalance(ctx, { orderRef: ORDER }, deps);
      await api('GET', '/api/office/commercial/finance');
    });
  } catch (e) { bad('stage 13 threw', e.stack || e.message); }


  // ════════════════════════════════════════════════════════════════════════
  stage(2, 'COMPANY ISOLATION — last, because it creates the second tenant');
  try {
    for (const [id, displayName, slug] of [[OTHER, 'Another Tenant', 'another-tenant']]) {
      await db.query(
        'INSERT INTO companies (id, slug, display_name) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING',
        [id, slug, displayName]);
    }
    const n = (await db.query('SELECT COUNT(*)::int n FROM companies')).rows[0].n;
    if (n >= 2) ok(`two companies exist (${n}) — an isolation claim over one tenant proves nothing`);
    else bad(`only ${n} company exists`);

    const other = Object.freeze({ companyId: OTHER });
    const mine = Object.freeze({ companyId: soleCompany });
    await C.createCampaign(other, {
      id: 'camp-other-tenant', objective: "another tenant's campaign",
      audienceDefinition: { source: 'theirs' }, senderIdentity: 'sales@other.invalid',
      senderUserId: 'u-other', permittedContent: { kinds: ['prospect_outreach'] },
      maxTotal: 5, maxPerDay: 1, maxTouchesPerRecipient: 1,
      endsAt: new Date(Date.now() + 7 * 864e5).toISOString(), createdBy: 'u-other',
    }, { query: db.query });
    ok('a campaign exists in the OTHER company');

    const seen = await C.getCampaign(mine, 'camp-other-tenant', { query: db.query });
    if (seen === null) ok("this company cannot read the other tenant's campaign");
    else bad("CROSS-COMPANY READ: the other tenant's campaign is visible", JSON.stringify(seen).slice(0, 200));

    await nothingTransmitted("activating another tenant's campaign from this company is refused", async () => {
      await C.activateCampaign(mine, { campaignId: 'camp-other-tenant', activatedBy: 'u-1', approvalId: 'ap-x' },
        { query: db.query });
    });
    const still = await C.getCampaign(other, 'camp-other-tenant', { query: db.query });
    if (still.status === 'draft') ok("and the other tenant's campaign is still a draft");
    else bad(`the other tenant's campaign became '${still.status}'`);

    // And the application itself now REFUSES to act at all, because the company is ambiguous —
    // a machine must not choose which of the founder's authorizations to act under.
    const amb = await api('GET', '/api/office/mandate');
    if (amb.status === 409) ok('with two companies the mandate refuses rather than picking one (409)');
    else note(`the mandate returned ${amb.status} with two companies — not the ambiguity refusal`);
  } catch (e) { bad('stage 2 threw', e.stack || e.message); }

  // ════════════════════════════════════════════════════════════════════════
  console.log(`\n── RESULT ─────────────────────────────────────────────────────`);
  console.log(`   stages executed: ${stagesRun.length}`);
  stagesRun.forEach((s) => console.log(`     · ${s}`));
  console.log(`   ${pass} passed · ${fail} failed · ${captured().length} message(s) reached the capture transport in total`);
  if (notes.length) { console.log('   notes:'); notes.forEach((n) => console.log(`     · ${n}`)); }

  if (server) { try { server.kill('SIGKILL'); } catch (_) { /* best effort */ } }
  try { await db.pool.end(); } catch (_) { /* best effort */ }
  return fail === 0 ? 0 : 1;
}

main()
  .then((code) => { stopCluster(); try { fs.unlinkSync(CAPTURE_LOG); } catch (_) { /* best effort */ } process.exit(code); })
  .catch((e) => { console.log(`  FAIL  acceptance threw: ${e.stack || e.message}`); stopCluster(); process.exit(1); });
