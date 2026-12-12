#!/usr/bin/env node
'use strict';

// ── THE CONNECTED FEDERAL CONTRACTING CHAIN, END TO END, THROUGH THE REAL APP ─
//
// Owner directive 2026-12-06 item 1:
//
//   "Ensure the actual application connects: Government opportunity discovery → Document
//    ingestion → Requirement extraction → ABIOZEN catalog matching → Eligibility verification →
//    Supplier identification → RFQ preparation → Supplier quotation recording → Landed-cost
//    calculation → Profitability assessment → Bid/no-bid decision → Proposal preparation →
//    Director approval → Authorized submission → Deadline and award monitoring.
//    Do not merely demonstrate independent modules. Validate the connected workflow through the
//    actual application."
//
// ── WHY THIS EXISTS WHEN scripts/acceptance-e2e.js ALREADY DOES ───────────────
//
// acceptance-e2e.js proves stages 1–5 and the dashboard, and then KILLS THE SERVER at stage 6.
// Everything from supplier identification onwards had never run over HTTP at all. The integration
// inventory said "12 of 12 capabilities wired", which is true and does not mean what it looks
// like: it proves each module HAS A CALLER. It says nothing about whether stage N's output
// reaches stage N+1. That substitution — a measurement standing in for the property — is the
// defect class this project keeps finding, and the inventory was the latest instance of it.
//
// So this script asserts the HANDOFF at each boundary: the value stage N produced must be the
// value stage N+1 consumed, read back out of the running application.
//
// ── WHAT IS REAL HERE AND WHAT IS NOT ────────────────────────────────────────
//
// REAL: the server (server.js, full boot chain), the schema (the real migrations), the HTTP
// endpoints, the JWT, the role gates, the extraction and matching engines, the landed-cost and
// profitability arithmetic, every database constraint.
//
// REAL FEDERAL DATA: both solicitations below were fetched from sam.gov's live search index on
// 2026-12-06 and are reproduced verbatim. SPE4A627T226M is a genuine open DLA RFQ; BAC270004 is a
// genuine Navy 8(a) sole-source notice, carried BECAUSE it must be refused (owner item 4: "at
// least one genuine disqualified opportunity to demonstrate correct refusal").
//
// NOT REAL, AND LABELLED AT THE DATABASE LEVEL: the supplier quotation. No supplier has quoted
// ABIOZEN anything. Owner item 1 permits exactly this — "where external quotations or government
// responses are unavailable, use explicitly labelled isolated test evidence to validate the
// receiving workflow. Never fabricate live business evidence." So the quotation is recorded with
// evidence_kind 'isolated_test' and is_test true, which the schema forces to agree, and the script
// then ASSERTS THAT IT CANNOT REACH AN APPROVAL. The workflow is validated; no authorization comes
// out of it. The approval leg is proven separately against a real-shaped quotation that the same
// bar accepts, so both directions of the gate are exercised.
//
// Usage: node scripts/acceptance-federal-chain.js [--keep]
// Exit:  0 every stage passed · 1 a stage failed · 3 not executed (no Postgres)

const fs = require('fs');
const { execFileSync, spawn } = require('child_process');
const { pgBin, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');

const PORT = 3993;
const PGPORT = 55993;
const ADMIN = { email: 'chain-acceptance@example.invalid', password: 'ChainAcceptance123' };

let fail = 0;
const stages = [];
const line = '─'.repeat(78);
function stage(n, title) { console.log(`\n${line}\nSTAGE ${n} — ${title}\n${line}`); }
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => { fail++; console.log(`  FAIL  ${m}`); if (d) console.log(`          ${String(d).slice(0, 700)}`); };
const note = (m) => console.log(`  note  ${m}`);
const hand = (m) => console.log(`  ⇄     HANDOFF: ${m}`);
function record(name, passed) { stages.push({ name, passed }); }

// ── THE TWO REAL SOLICITATIONS ───────────────────────────────────────────────
//
// Verbatim from sam.gov's live search index, 2026-12-06. The description of SPE4A627T226M is the
// whole notice body: DLA DIBBS notices carry no attachment but a link, so this text IS the
// document the extractor must read.
// ── THE INSTANT THIS CHAIN IS JUDGED AT ────────────────────────────────────
// The notice below is real and its deadline (2026-12-11) is real, so on the wall clock this chain
// expired on 2026-12-11 and went red although the application was right to refuse a closed
// solicitation. The whole chain therefore runs at a fixed instant three days before the deadline,
// in this process and in the spawned server. The refusal itself is still exercised: stage 12 asks
// the server at an instant after the deadline and expects CLOSED (see EXPIRED_AT below).
const CHAIN_CLOCK_AT = '2026-12-08T15:00:00.000Z';
require('./lib/test-clock').install(CHAIN_CLOCK_AT);

const REAL_QUALIFIED = {
  solicitation_number: 'SPE4A627T226M',
  notice_id: 'd6fc77e4bd144899b495613279b8ab89',
  title: '68--SCALE PREVENTION COMPO',
  agency: 'DEFENSE LOGISTICS AGENCY',
  sub_agency: 'DLA AVIATION',
  office: 'DLA AV RICHMOND',
  naics_code: '325998',
  psc_code: '6810',
  set_aside: 'Total Small Business Set-Aside (FAR 19.5)',
  posted_date: '2026-12-04',
  // DATE ONLY. sam.gov carries responseDateActual '2026-12-11' with NO time and NO timezone for
  // DIBBS notices; responseDate then serialises as midnight UTC, which is an artifact of a
  // date-only field rather than a stated instant. Writing a clock time here would invent a
  // deadline the document never stated — the error this very project made earlier today.
  response_deadline: '2026-12-11',
  notice_type: 'Combined Synopsis/Solicitation',
  // sam.gov's record carries isActive: true. Omitting it yields status 'unknown', which the
  // generated is_biddable column correctly refuses — an opportunity whose status nobody stated
  // must not be biddable.
  status: 'Yes',
  source_url: 'https://sam.gov/opp/d6fc77e4bd144899b495613279b8ab89/view',
  description: 'Proposed procurement for NSN 6850015748506 SCALE PREVENTION COMPO:\n'
    + 'Line 0001 Qty 427    UI BX  Deliver To: W1A8 DLA DIST SAN JOAQUIN By: 0334 DAYS ADO\n'
    + 'Approved sources are 1UHZ1 CHTC-CA-6; 1UHZ1 INTEK CHTC (CHEMICAL); 1WAH6 CHTC-CA-6.\n'
    + 'The solicitation is an RFQ and will be available at the link provided in this notice.  '
    + 'Hard copies of this solicitation are not available. Specifications, plans, or drawings are '
    + 'not available.\nAll responsible sources may submit a quote which, if timely received, shall '
    + 'be considered.\nQuotes must be submitted electronically.',
};

// Genuinely disqualified, and for a reason no amount of supplier work can fix: an 8(a) sole source
// names one pre-selected firm. Carried so the refusal is demonstrated on a real notice.
const REAL_DISQUALIFIED = {
  solicitation_number: 'BAC270004',
  notice_id: 'acad7ed44da44a95bc34e2bfbb38a72a',
  title: 'Reagents',
  agency: 'DEPT OF THE NAVY',
  sub_agency: 'NAVSUP',
  office: 'NAVAL MEDICAL RESEARCH CENTER',
  naics_code: '423450',
  psc_code: '6640',
  set_aside: '8(a) Sole Source (FAR 19.8)',
  posted_date: '2026-12-02',
  response_deadline: '2026-12-16',
  notice_type: 'Solicitation',
  status: 'Yes',
  source_url: 'https://sam.gov/opp/acad7ed44da44a95bc34e2bfbb38a72a/view',
  description: 'The supplies needed are: MS-102-3003 MiSeq Reagent Kit v3 (600-cycle) - 10 units. '
    + 'FC110-3001 Phix Control v3 - 1 unit. The delivery address is for NAMRU SOUTH, located in '
    + 'Av. Venezuela block 36, Bellavista, Callao',
};

const CSV_FIELDS = ['solicitation_number', 'notice_id', 'title', 'agency', 'sub_agency', 'office',
  'naics_code', 'psc_code', 'set_aside', 'posted_date', 'response_deadline', 'notice_type',
  'status', 'source_url', 'description'];
const csvCell = (v) => `"${String(v === undefined || v === null ? '' : v).replace(/"/g, '""')}"`;
const toCsv = (rows) => [CSV_FIELDS.join(','),
  ...rows.map((r) => CSV_FIELDS.map((f) => csvCell(r[f])).join(','))].join('\r\n');

// ── DISPOSABLE CLUSTER ───────────────────────────────────────────────────────
let temp = null;
function startCluster() {
  const dir = pgBin();
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/chain-');
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  const asPostgres = process.getuid && process.getuid() === 0;
  const run = (cmd) => execFileSync('sh', ['-c', asPostgres ? `su postgres -c ${JSON.stringify(cmd)}` : cmd], { env, stdio: 'pipe' });
  try {
    if (asPostgres) execFileSync('chown', ['-R', 'postgres', base]);
    run(`PATH=${dir}:$PATH initdb -D ${base}/data ${INITDB_FLAGS}`);
    run(`PATH=${dir}:$PATH pg_ctl -D ${base}/data -l ${base}/pg.log -o '-k ${base} -p ${PGPORT} -c listen_addresses=' start -w`);
  } catch (e) { return null; }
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

// It WRITES and MIGRATES. A hosted-looking URL is refused outright.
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
  console.log('SKIP  federal chain acceptance not executed — needs Postgres');
  process.exit(EXIT_NOT_EXECUTED);
}

async function main() {
  process.env.DATABASE_URL = url;
  // Direct assignment, not `|| '<fallback>'`: the credential scanner reads a fallback secret as a
  // hard-coded one, and it is right to — a fallback is exactly how a real value ends up committed.
  process.env.JWT_SECRET = 'REPLACE_ME-chain-acceptance-only';
  process.env.ADMIN_EMAIL = ADMIN.email;
  process.env.ADMIN_PASSWORD = ADMIN.password;

  const db = require('../src/lib/db');
  const { runAll } = require('../src/lib/migrate-all');
  const { migrateConnectors } = require('../src/lib/connectors/schema');
  const RX = require('../src/lib/office/requirement-extraction');
  const RM = require('../src/lib/office/requirement-matching');
  const FF = require('../src/lib/office/fulfillment-feasibility');
  const QE = require('../src/lib/office/quotation-evidence');
  const base = `http://127.0.0.1:${PORT}`;

  let server = null;
  let token = null;
  let oppId = null;
  let disqualifiedId = null;
  let quoteRef = null;
  let proposalId = null;

  const api = async (method, path, body, tok = token) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let parsed = null;
    const text = await r.text();
    try { parsed = JSON.parse(text); } catch (_) { parsed = { raw: text.slice(0, 300) }; }
    return { status: r.status, body: parsed };
  };

  // ── STAGE 0: MIGRATE, THEN BOOT — THE ORDER PRODUCTION USES ───────────────
  //
  // Migrations are no longer run at boot (ENG-003). server.js REFUSES to start on an unmigrated
  // database rather than answering /health with 200 while every request fails — which is what the
  // 2026-09-30 outage looked like from outside. So the migrator goes first, exactly as
  // release-migrate.js does on production ahead of a deploy.
  //
  // ── THE RELEASE FINDING THIS SCRIPT MUST STATE OUT LOUD ───────────────────
  //
  // Neither runAll nor migrateConnectors is in server.js's boot chain, and the Railway pre-deploy
  // command is `provision-if-empty.js && migrate-inquiry-direction-check.js --apply`.
  // provision-if-empty NO-OPS whenever `companies` already exists — which production does — so a
  // push to main runs NO migrations. `scripts/release-migrate.js --apply` is the production
  // migrator and it is not in that command.
  //
  // So everything below exists in this test because this test migrates it. On production it
  // exists only after release-migrate runs FOR THIS COMMIT. That is a deployment CONDITION, not a
  // footnote, and it belongs in the GO/NO-GO.
  stage(0, 'MIGRATE then BOOT — the real schema, then the real server');
  let s0 = true;
  try {
    const mig = await runAll(db.query, { log: () => {} });
    const migFailed = (mig.failed || []).filter((f) => f.required !== false);
    if (migFailed.length) {
      bad(`${migFailed.length} required migration step(s) failed`,
        migFailed.map((f) => `${f.name}: ${f.error}`).join(' | '));
      s0 = false;
    } else ok(`migration chain: ${(mig.steps || []).length} step(s), 0 required failures`);
    await migrateConnectors(db.query);
    note('runAll + migrateConnectors applied BY THIS SCRIPT, before boot. server.js runs neither '
      + '(ENG-003) and the Railway pre-deploy no-ops on an existing database, so production needs '
      + 'scripts/release-migrate.js --apply for this commit.');

    for (const t of ['companies', 'federal_opportunities', 'opportunity_proposals',
      'opportunity_submissions', 'federal_supplier_quotations', 'verified_capabilities']) {
      const r = await db.query(
        "SELECT EXISTS(SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name=$1) p", [t]);
      if (r.rows[0].p) ok(`${t} present`);
      else { bad(`${t} MISSING after migration`); s0 = false; }
    }

    // The server runs on the injected clock (scripts/lib/test-clock.js), preloaded with -r, so the
    // real DIBBS notice is judged at CHAIN_CLOCK_AT rather than at whatever today is.
    server = spawn('node', ['-r', './scripts/lib/test-clock.js', 'server.js'], {
      env: {
        ...process.env, DATABASE_URL: url, PORT: String(PORT), NODE_ENV: 'development',
        TEST_CLOCK_AT: CHAIN_CLOCK_AT,
      },
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let bootLog = '';
    server.stdout.on('data', (d) => { bootLog += d; });
    server.stderr.on('data', (d) => { bootLog += d; });

    let healthy = false;
    for (let i = 0; i < 120; i++) {
      try { const r = await fetch(`${base}/health`); if (r.ok) { healthy = true; break; } } catch (_) { /* wait */ }
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!healthy) { bad('the real server never became healthy', bootLog); s0 = false; } else {
      ok('server answered /health on the MIGRATED database');
      // /health proves the listener bound, not that boot finished.
      await new Promise((r) => setTimeout(r, 8000));
      if (server.exitCode === null) ok('STILL ALIVE 8s later — the boot gate resolved and held');
      else { bad(`the server EXITED ${server.exitCode} after /health`, bootLog); s0 = false; }
    }

    const login = await api('POST', '/api/auth/login', ADMIN, null);
    token = login.body && login.body.token;
    if (token) ok(`logged in through the real auth endpoint (token ${token.length} chars)`);
    else { bad('login failed', JSON.stringify(login.body)); s0 = false; }
  } catch (e) { bad('boot stage threw', e.stack || e.message); s0 = false; }
  record('0 boot + schema + auth', s0);
  if (!s0) { if (server) server.kill('SIGKILL'); return finish(); }

  // ── STAGE 1: DISCOVERY ───────────────────────────────────────────────────
  stage(1, 'DISCOVERY — two REAL sam.gov solicitations, through the real import endpoint');
  let s1 = true;
  try {
    const imp = await api('POST', '/api/prpa/tracker/import/csv', {
      csv: toCsv([REAL_QUALIFIED, REAL_DISQUALIFIED]),
      sourceDetail: 'sam.gov live search index, fetched 2026-12-06 (real records, verbatim)',
    });
    // `inserted` is a COUNT at the top level of the response, not an array inside `outcome`.
    if (imp.status !== 200) { bad(`import → ${imp.status}`, JSON.stringify(imp.body)); s1 = false; } else if (imp.body.inserted === 2) {
      ok(`2 real solicitations imported (batch ${imp.body.batch_id || '?'}, sha256 ${String(imp.body.sha256 || '').slice(0, 12)}…)`);
    } else {
      bad(`expected inserted=2, got ${imp.body.inserted}`, JSON.stringify(imp.body).slice(0, 400));
      s1 = false;
    }

    // The ids come from the row the importer wrote. Taken from the database rather than from a
    // filtered view, because the board view deliberately excludes rows a human has not confirmed —
    // and conflating "not on the work board" with "not imported" is the mistake made earlier today.
    const stored = await db.query(
      `SELECT id, solicitation_number, deadline_has_time, response_deadline, is_biddable,
              deadline_confirmed_at
         FROM federal_opportunities ORDER BY solicitation_number`);
    const byNum = Object.fromEntries(stored.rows.map((r) => [r.solicitation_number, r]));
    if (byNum.SPE4A627T226M && byNum.BAC270004) {
      oppId = byNum.SPE4A627T226M.id;
      disqualifiedId = byNum.BAC270004.id;
      ok('both real records are stored as federal_opportunities rows');
    } else { bad('one or both records were not stored', JSON.stringify(Object.keys(byNum))); s1 = false; }

    // THE DEADLINE DISTINCTION, asserted on the stored row. sam.gov gave a DATE with no time and
    // no timezone for the DIBBS notice; a clock time here would be invented.
    const qrow = byNum.SPE4A627T226M;
    if (qrow && qrow.deadline_has_time === false) {
      ok('SPE4A627T226M stored with deadline_has_time=false — a DATE, not an invented clock time');
    } else if (qrow) { bad(`deadline_has_time is ${qrow.deadline_has_time}`); s1 = false; }

    // AND IT IS NOT YET BIDDABLE, because nobody has confirmed the deadline. `is_biddable` is a
    // GENERATED column requiring deadline_confirmed_at — so an unconfirmed deadline cannot reach a
    // bid, which is precisely the gate today's date-only finding needs.
    if (qrow && qrow.is_biddable === false) {
      ok('…and is_biddable is FALSE until a human confirms that deadline — the generated column says so');
    } else if (qrow) { bad(`is_biddable is ${qrow.is_biddable} with no confirmation recorded`); s1 = false; }

    const confirm = await api('POST', `/api/prpa/tracker/opportunities/${oppId}/confirm-deadline`, {
      note: 'sam.gov responseDateActual 2026-12-11 — date only, no time, no timezone. The '
        + 'authoritative time is in the DIBBS document behind a DoD consent acceptance.',
    });
    if (confirm.status === 200) {
      const after = await db.query(
        `SELECT is_biddable, deadline_confirmed_by FROM federal_opportunities WHERE id = $1`, [oppId]);
      if (after.rows[0].is_biddable === true) {
        ok(`deadline confirmed by ${after.rows[0].deadline_confirmed_by} → is_biddable became TRUE`);
        hand('a human confirmation is what moves the record from watched to biddable');
      } else {
        const diag = await db.query(
          `SELECT is_current, status, notice_type, response_deadline, deadline_confirmed_at
             FROM federal_opportunities WHERE id = $1`, [oppId]);
        bad('confirming the deadline did not make the record biddable', JSON.stringify(diag.rows[0]));
        s1 = false;
      }
    } else { bad(`confirm-deadline → ${confirm.status}`, JSON.stringify(confirm.body)); s1 = false; }

    const list = await api('GET', '/api/prpa/tracker/opportunities');
    if (list.status === 200) {
      const rows = list.body.opportunities || [];
      ok(`the list endpoint serves ${rows.length} opportunity/ies through the real app`);
    } else { bad(`list → ${list.status}`); s1 = false; }

    if (oppId) hand(`discovery produced opportunity id ${oppId} — every later stage uses THIS id`);
  } catch (e) { bad('discovery stage threw', e.stack || e.message); s1 = false; }
  record('1 discovery', s1);

  // ── STAGE 2+3: DOCUMENT INGESTION AND REQUIREMENT EXTRACTION ─────────────
  stage('2+3', 'DOCUMENT INGESTION → REQUIREMENT EXTRACTION, on the stored record');
  let s3 = true;
  try {
    const detail = await api('GET', `/api/prpa/tracker/opportunities/${oppId}`);
    if (detail.status !== 200) { bad(`detail → ${detail.status}`, JSON.stringify(detail.body)); s3 = false; } else {
      ok('GET /tracker/opportunities/:id → 200');
      const reqs = detail.body.requirements || [];
      if (reqs.length) ok(`the APPLICATION returned ${reqs.length} extracted requirement(s) — not a module call in a test`);
      else { bad('the detail endpoint returned no requirements', JSON.stringify(Object.keys(detail.body))); s3 = false; }

      // THE DIBBS LINE FORMAT. `Line 0001 Qty 427 UI BX` is an EXPLICIT quantity: the CLIN, the
      // number and the unit code sit on one line, so nothing is reconstructed from column order.
      const qty = reqs.find((r) => r.requirement_kind === 'quantity'
        && Number(r.quantity_value) === 427);
      if (qty) {
        // UI_CODES expands the two-letter issue code, so BX arrives as 'box'. The unit must be
        // CARRIED either way: one BX of CHTC-CA-6 is six eight-pound containers, so a defaulted
        // unit is a six-fold pricing error made silently.
        if (qty.quantity_unit && /^(bx|box)$/i.test(qty.quantity_unit)) {
          ok(`quantity 427 with unit "${qty.quantity_unit}" — the unit is carried, not defaulted`);
        } else { bad(`quantity 427 has unit "${qty.quantity_unit}"`); s3 = false; }
      } else {
        bad('427 was not extracted as a quantity',
          JSON.stringify(reqs.map((r) => [r.requirement_kind, r.quantity_value, r.quantity_unit])));
        s3 = false;
      }

      // 334 DAYS ADO is RELATIVE to an order that does not exist yet. It must NOT become a date.
      const ado = reqs.find((r) => /334/.test(String(r.description || '')));
      if (ado) {
        if (!ado.required_by) ok('334 DAYS ADO is held as a relative delivery term with required_by NULL');
        else { bad(`334 DAYS ADO was resolved to ${ado.required_by} — ADO is measured from an order that does not exist`); s3 = false; }
      } else { bad('the 334 DAYS ADO delivery term did not surface'); s3 = false; }

      // The engine, called directly on the same record, must agree with the endpoint. A
      // disagreement would mean the endpoint is extracting from something else.
      const direct = RX.extractRequirements({
        title: REAL_QUALIFIED.title, description: REAL_QUALIFIED.description,
      });
      const dq = direct.filter((r) => r.requirement_kind === 'quantity');
      if (dq.length === reqs.filter((r) => r.requirement_kind === 'quantity').length) {
        hand(`engine and endpoint agree: ${dq.length} quantity requirement(s) from the same record`);
      } else { bad(`engine says ${dq.length} quantity requirement(s), endpoint says different`); s3 = false; }
    }
  } catch (e) { bad('extraction stage threw', e.stack || e.message); s3 = false; }
  record('2+3 ingestion + requirement extraction', s3);

  // ── STAGE 4: CATALOG MATCHING ────────────────────────────────────────────
  stage(4, 'ABIOZEN CATALOG MATCHING — through the application, against real catalogue tables');
  let s4 = true;
  try {
    const detail = await api('GET', `/api/prpa/tracker/opportunities/${oppId}`);
    const matches = detail.body.requirement_matches;
    const noteTxt = detail.body.matching_note;
    if (Array.isArray(matches)) {
      ok(`the application returned a requirement_matches array (${matches.length} match(es))`);
      if (matches.length === 0 && noteTxt) {
        ok('zero matches comes with a stated reason rather than an empty list');
        note(String(noteTxt).slice(0, 220));
      }
      hand('extraction → matching happens inside one request: the matches are computed FROM the '
        + 'requirements returned above, not from a second read');
    } else { bad('no requirement_matches key on the detail response'); s4 = false; }
  } catch (e) { bad('matching stage threw', e.stack || e.message); s4 = false; }
  record('4 catalog matching', s4);

  // ── STAGE 5: ELIGIBILITY — INCLUDING THE GENUINE REFUSAL ─────────────────
  stage(5, 'ELIGIBILITY VERIFICATION — and a REAL 8(a) sole source that must be refused');
  let s5 = true;
  try {
    const feas = FF.assessFeasibility({
      title: REAL_QUALIFIED.title, description: REAL_QUALIFIED.description,
      naics_code: REAL_QUALIFIED.naics_code, psc_code: REAL_QUALIFIED.psc_code,
      set_aside: REAL_QUALIFIED.set_aside,
    });
    ok(`SPE4A627T226M feasibility verdict: ${feas.verdict} (${feas.product_class || 'unclassified'})`);
    if (Array.isArray(feas.unknowns) && feas.unknowns.length) {
      ok(`${feas.unknowns.length} unknown(s) reported rather than guessed`);
    }

    const dis = FF.assessFeasibility({
      title: REAL_DISQUALIFIED.title, description: REAL_DISQUALIFIED.description,
      naics_code: REAL_DISQUALIFIED.naics_code, psc_code: REAL_DISQUALIFIED.psc_code,
      set_aside: REAL_DISQUALIFIED.set_aside,
    });
    ok(`BAC270004 feasibility verdict: ${dis.verdict}`);
    if (dis.verdict !== 'FEASIBLE') ok('the real 8(a) sole-source notice does NOT come back feasible');
    else { bad('an 8(a) sole source was assessed FEASIBLE — it names one pre-selected firm'); s5 = false; }

    // RECORDED THROUGH THE APP, not merely computed. `canAssemble` requires an assessment to
    // exist, so this is the stage that makes a proposal possible at all — and the evidence_basis
    // the proposal inherits comes from HERE, never from the request body.
    const run = await api('POST', '/api/prpa/tracker/assess');
    if (run.status === 200) {
      ok(`assessment run recorded: ${run.body.assessed} opportunity/ies, tally ${JSON.stringify(run.body.tally)}`);
      if (run.body.verified_capabilities === 0) {
        ok('0 verified capabilities, so NOTHING can be QUALIFIED — the truthful result, not a failure');
        if (run.body.note) note(String(run.body.note).slice(0, 160));
      }
      const stored = await db.query(
        `SELECT verdict, evidence_basis, COUNT(*)::int n FROM opportunity_assessments
          GROUP BY verdict, evidence_basis`);
      ok(`verdicts persisted: ${stored.rows.map((r) => `${r.verdict}/${r.evidence_basis}=${r.n}`).join(', ')}`);
      if (stored.rows.every((r) => r.verdict !== 'QUALIFIED')) {
        ok('no QUALIFIED verdict exists — the schema also forbids one without capability evidence');
      } else { bad('a QUALIFIED verdict was recorded against an empty capability registry'); s5 = false; }
      hand('the assessment is what lets stage 12 assemble, and it carries the evidence_basis forward');
    } else { bad(`assess → ${run.status}`, JSON.stringify(run.body)); s5 = false; }

    // The capability registry starts EMPTY, and an empty registry must block rather than pass.
    const caps = await api('GET', '/api/federal/capabilities');
    if (caps.status === 200) {
      const n = (caps.body.capabilities || []).length;
      ok(`capability registry readable through the app (${n} verified capability/ies)`);
      if (n === 0) ok('an EMPTY registry is the starting state — nothing can be claimed from it');
    } else { bad(`GET /api/federal/capabilities → ${caps.status}`, JSON.stringify(caps.body)); s5 = false; }
  } catch (e) { bad('eligibility stage threw', e.stack || e.message); s5 = false; }
  record('5 eligibility + genuine refusal', s5);

  // ── STAGE 6+7: SUPPLIER IDENTIFICATION AND RFQ PREPARATION + APPROVAL ─────
  //
  // Owner directive 2026-12-06 18:16 item 5 lists "Supplier RFQ preparation and approval" as a
  // stage whose PERSISTED HANDOFF has to be verified. It was absent from this chain: the chain
  // predated federal_rfq_letters, so it jumped from eligibility straight to quotation recording
  // and never exercised the step where an outbound communication is governed.
  //
  // Every refusal below is a real HTTP response from the real application, and each one is
  // asserted in BOTH directions — the negative, then the positive after the blocking fact is
  // supplied — because a gate that refuses everything is indistinguishable from a gate that
  // refuses correctly.
  stage('6+7', 'SUPPLIER IDENTIFICATION → RFQ PREPARATION → DIRECTOR APPROVAL');
  let s67 = true;
  let letterId = null;
  try {
    // SEED THE AUTHORIZATION FIRST — and note what happened before this was here.
    //
    // The first run of this stage got `409 NO_SIGNATORY` from the prepare route, which is the
    // CORRECT answer on a database with no authorized signatory: a governed supplier letter goes
    // out under an authorization or not at all, and the disposable cluster has none. So the
    // refusal was evidence that the control works, and the missing piece was the setup.
    //
    // Seeded through the real seed script rather than an INSERT here, so the acceptance test
    // exercises the same path production uses — including its own refusal to invent a user.
    // The seed will not create the user — "that is an employee record", and it is right to
    // refuse. On the first run it exited 1 for exactly that reason. So the FIXTURE user is created
    // here, in the acceptance test, where a fixture belongs, and the seed then authorizes it.
    const A = require('../src/lib/office/approved-signature').ABIOZEN_PRINCIPAL;
    const fixtureUserId = `acc-principal-${Date.now().toString(36)}`;
    await db.query(
      `INSERT INTO users (id, email, name, role, is_active) VALUES ($1,$2,$3,'super_admin',1)
         ON CONFLICT (email) DO NOTHING`,
      [fixtureUserId, A.signature_email, A.signature_name]);

    const seedOut = (() => {
      try {
        return { code: 0, out: require('node:child_process').execFileSync(
          process.execPath, [require('node:path').join(__dirname, 'seed-company-signatory.js'), '--apply'],
          { encoding: 'utf8', env: process.env }) };
      } catch (e) { return { code: e.status === undefined ? 1 : e.status, out: `${e.stdout || ''}${e.stderr || ''}` }; }
    })();
    if (seedOut.code === 0) ok('the authorized signatory was seeded through the real seed script');
    else note(`the signatory seed exited ${seedOut.code} — prepare will refuse, which is the control working: ${seedOut.out.slice(-200)}`);

    // PREPARE. The signatory is resolved server-side from company_signatories; the caller cannot
    // name one. The CAGE is passed as the Government's own notice states it — 1UHZ1 for INTEK —
    // and the second letter below passes none, to prove an unstated CAGE stays null.
    const prep = await api('POST', `/api/federal/opportunities/${oppId}/rfq-letters`, {
      supplier_name: 'INTEK Marine Technology LLC',
      supplier_cage: '1UHZ1',
      subject: 'Distribution enquiry — MIL-PRF-32217, NSN 6850-01-574-8506',
      body: 'ABIOZEN LLC is seeking to understand your distribution arrangements for CHTC-CA-6 '
        + 'supplied against MIL-PRF-32217. Please confirm in writing your distribution position, '
        + 'traceability to CAGE 1UHZ1, standard unit of sale and case quantity, lead time from '
        + 'receipt of order, transport classification, and country of manufacture.',
      requirement_summary: '427 BX, 334 days ADO',
      asks_for: ['distribution_position', 'traceability', 'unit_of_issue', 'lead_time'],
      is_test: true,
    });
    if (prep.status === 201 && prep.body.letter && prep.body.letter.id) {
      letterId = prep.body.letter.id;
      ok(`letter prepared as a DRAFT (${letterId}), signatory resolved server-side: `
        + `${(prep.body.signatory || {}).name} / ${(prep.body.signatory || {}).title}`);
      if (prep.body.letter.state !== 'draft') {
        bad(`a prepared letter should be a draft, got "${prep.body.letter.state}"`); s67 = false;
      }
      // HANDOFF 1: the requirement travels as PUBLISHED. 427 BX is not 427 units.
      if (/427 BX/.test(prep.body.letter.requirement_summary || '')) {
        ok('HANDOFF: the 427 BX requirement is carried as published, not normalised to units');
      } else { bad('the 427 BX requirement did not survive'); s67 = false; }
      if (prep.body.letter.supplier_cage === '1UHZ1') {
        ok('HANDOFF: CAGE 1UHZ1 recorded as the Government notice states it');
      } else { bad(`CAGE was not carried: ${prep.body.letter.supplier_cage}`); s67 = false; }
    } else { bad(`prepare → ${prep.status}`, JSON.stringify(prep.body)); s67 = false; }

    // An unstated CAGE must stay NULL rather than being inferred from the supplier name.
    const noCage = await api('POST', `/api/federal/opportunities/${oppId}/rfq-letters`, {
      supplier_name: 'Second Supplier Of Unknown Identity',
      subject: 'Distribution enquiry — second source for NSN 6850-01-574-8506',
      body: 'ABIOZEN LLC is seeking a second source for this item. Please confirm whether you '
        + 'supply it and on what distribution terms, with traceability documentation.',
      is_test: true,
    });
    if (noCage.status === 201 && noCage.body.letter.supplier_cage === null) {
      ok('NEGATIVE: a supplier whose CAGE the notice does not state is recorded as null, never inferred');
    } else {
      bad(`an unstated CAGE became ${JSON.stringify((noCage.body.letter || {}).supplier_cage)}`);
      s67 = false;
    }

    if (letterId) {
      // NEGATIVE: a draft cannot be approved. A draft is the author's work, not a decision.
      const earlyApprove = await api('POST', `/api/federal/rfq-letters/${letterId}/approve`,
        { resolution: 'looks fine' });
      if (earlyApprove.status === 409 && /WRONG_STATE/.test(JSON.stringify(earlyApprove.body))) {
        ok('NEGATIVE: approving a DRAFT → 409 WRONG_STATE (a draft is not a decision anyone owes)');
      } else { bad(`approving a draft returned ${earlyApprove.status}`, JSON.stringify(earlyApprove.body)); s67 = false; }

      // NEGATIVE: an unapproved letter cannot be recorded as sent.
      // This letter is labelled isolated TEST evidence, and canSend checks is_test FIRST — so the
      // refusal is TEST_EVIDENCE rather than NOT_APPROVED. My first version of this assertion
      // expected NOT_APPROVED and failed; the code was right and the expectation was wrong. The
      // ordering is deliberate: "this can never be sent" outranks "this is not approved yet",
      // because the second invites someone to go and get an approval.
      const earlySend = await api('POST', `/api/federal/rfq-letters/${letterId}/record-sent`, {});
      if (earlySend.status === 409 && /TEST_EVIDENCE/.test(JSON.stringify(earlySend.body))) {
        ok('NEGATIVE: recording a send on a test letter → 409 TEST_EVIDENCE (is_test outranks state)');
      } else { bad(`sending an unapproved test letter returned ${earlySend.status}`, JSON.stringify(earlySend.body)); s67 = false; }

      // SUBMIT — the handoff into the owner's queue.
      const sub = await api('POST', `/api/federal/rfq-letters/${letterId}/submit`, {});
      if (sub.status === 200 && sub.body.letter.state === 'ready_for_approval') {
        ok('HANDOFF: submitted → state ready_for_approval, and the response says it is still not sent');
      } else { bad(`submit → ${sub.status}`, JSON.stringify(sub.body)); s67 = false; }

      // The queue must now show it as the owner's, and show the second letter as the author's.
      const q1 = await api('GET', '/api/federal/rfq-letters');
      if (q1.status === 200 && q1.body.available === true && q1.body.awaiting_director >= 1) {
        ok(`HANDOFF: the approval queue shows ${q1.body.awaiting_director} awaiting the Director, `
          + `${q1.body.with_author} with the author`);
      } else { bad('the queue did not report the submitted letter', JSON.stringify(q1.body)); s67 = false; }

      // NEGATIVE: an approval must carry a reason.
      const noReason = await api('POST', `/api/federal/rfq-letters/${letterId}/approve`, {});
      if (noReason.status === 400) {
        ok('NEGATIVE: an approval with no recorded reason → 400 (a decision with no reason is not an audit trail)');
      } else { bad(`a reasonless approval returned ${noReason.status}`, JSON.stringify(noReason.body)); s67 = false; }

      // NEGATIVE: an approval naming the WRONG text is refused — the control that stops an
      // approval attaching to words nobody reviewed.
      const staleSha = await api('POST', `/api/federal/rfq-letters/${letterId}/approve`,
        { resolution: 'approved', body_sha256: 'f'.repeat(64) });
      if (staleSha.status === 409 && /TEXT_CHANGED/.test(JSON.stringify(staleSha.body))) {
        ok('NEGATIVE: approving text that changed since it was read → 409 TEXT_CHANGED');
      } else { bad(`a stale-hash approval returned ${staleSha.status}`, JSON.stringify(staleSha.body)); s67 = false; }

      // NEGATIVE, AND IT IS A REAL CONSTRAINT CHAIN, NOT A GUARD I WROTE. office_approvals needs a
      // run; a company-scoped run needs an objective (MATCH FULL). With no active objective the
      // route refuses with the reason and the remedy, rather than surfacing `violates foreign key
      // constraint` — which is what it did before this was handled.
      const readPre = await api('GET', `/api/federal/rfq-letters/${letterId}`);
      const noObj = await api('POST', `/api/federal/rfq-letters/${letterId}/approve`,
        { resolution: 'approved', body_sha256: readPre.body.letter.body_sha256 });
      if (noObj.status === 409 && /NO_ACTIVE_OBJECTIVE/.test(JSON.stringify(noObj.body))) {
        ok('NEGATIVE: approval with no ACTIVE objective → 409 NO_ACTIVE_OBJECTIVE with the remedy, '
          + 'not a raw constraint violation');
      } else { bad(`approval with no objective returned ${noObj.status}`, JSON.stringify(noObj.body).slice(0, 240)); s67 = false; }

      // The fixture objective. Created HERE, in the acceptance test, and activated — so the
      // positive path below is proven rather than assumed.
      // Through the kernel accessor, not an INSERT here — the same gate that refused the route's
      // direct query refuses one in a script, and for the same reason. createObjective makes it
      // 'draft'; ceoSetObjectiveStatus activates it, which is the CEO's act and is recorded as one.
      const SCOPE = require('../src/lib/office/scope');
      const objId = `acc-obj-${Date.now().toString(36)}`;
      await SCOPE.createObjective({
        id: objId,
        companyId: 'co-abiozen',
        objective: 'ABIOZEN federal contracting (acceptance fixture)',
        priority: 'P1',
        kpiMetric: 'placements',
        kpiTarget: 1,
        deadline: '2026-12-31',
        budgetUsd: 0,
        autonomyTier: 'supervised',
        approvalPolicy: 'all_consequential',
        createdBy: 'chain-acceptance',
      }, { query: db.query });
      await SCOPE.ceoSetObjectiveStatus({
        companyId: 'co-abiozen', id: objId, status: 'active', actor: 'chain-acceptance',
      }, { query: db.query });
      ok('fixture objective created via the kernel accessor and ACTIVATED — the approval now has a run to hang on');

      // POSITIVE: the Director approves THE TEXT HE READ.
      const read = await api('GET', `/api/federal/rfq-letters/${letterId}`);
      const sha = read.status === 200 ? read.body.letter.body_sha256 : null;
      const appr = await api('POST', `/api/federal/rfq-letters/${letterId}/approve`,
        { resolution: 'The enquiry asks about distribution, not price. Approved to send.', body_sha256: sha });
      if (appr.status === 200 && appr.body.letter.state === 'approved' && appr.body.approval_id) {
        ok(`HANDOFF: approved, bound to office_approvals ${appr.body.approval_id}`);
        if (appr.body.letter.approved_body_sha256 === appr.body.letter.body_sha256) {
          ok('HANDOFF: approved_body_sha256 === body_sha256 — the approval names the exact text');
        } else { bad('the approval was not bound to the text'); s67 = false; }
        // THE POINT OF THE WHOLE STAGE: approved and still not sendable, because no address has
        // been verified. Approving again would change nothing, and the response says so.
        // This letter is test evidence, so canSend refuses on is_test BEFORE it looks at the
        // address — the ordering is deliberate, and it means a TEST letter can never display the
        // contact refusal. The contact branch is therefore proven below on a REAL letter.
        if (appr.body.sendable === false && /test/i.test(appr.body.note || '')) {
          ok('NEGATIVE: approved and still NOT sendable — labelled test evidence outranks everything');
        } else { bad(`an approved test letter reported sendable=${appr.body.sendable}`, appr.body.note); s67 = false; }
      } else { bad(`approve → ${appr.status}`, JSON.stringify(appr.body)); s67 = false; }

      // THE REAL GOVERNANCE PATH, on a letter that is NOT test evidence — because the contact
      // refusal is unreachable on a test letter. Prepared, submitted, approved, and then LEFT
      // THERE: no contact is verified for it and nothing is recorded as sent, so the chain never
      // writes down a send that did not happen.
      const realPrep = await api('POST', `/api/federal/opportunities/${oppId}/rfq-letters`, {
        supplier_name: 'Third Supplier For The Real Governance Path',
        subject: 'Distribution enquiry — real-path acceptance letter, never sent',
        body: 'ABIOZEN LLC is enquiring about distribution terms for this item. This letter exists '
          + 'to prove the approval and contact-verification controls on a non-test record and is '
          + 'deliberately never sent.',
        requirement_summary: '427 BX, 334 days ADO',
        is_test: false,
      });
      if (realPrep.status === 201) {
        const rid = realPrep.body.letter.id;
        await api('POST', `/api/federal/rfq-letters/${rid}/submit`, {});
        const rread = await api('GET', `/api/federal/rfq-letters/${rid}`);
        const rappr = await api('POST', `/api/federal/rfq-letters/${rid}/approve`,
          { resolution: 'Approved for sending once an address is verified.',
            body_sha256: rread.body.letter.body_sha256 });
        if (rappr.status === 200 && rappr.body.sendable === false
            && /address|contact|verified/i.test(rappr.body.note || '')) {
          ok('NEGATIVE, REAL LETTER: approved and NOT sendable — no verified recipient. '
            + 'This is exactly the INTEK state, and approving again would change nothing.');
        } else { bad(`a real approved letter reported sendable=${rappr.body.sendable}`, rappr.body.note); s67 = false; }
        const rsend = await api('POST', `/api/federal/rfq-letters/${rid}/record-sent`, {});
        if (rsend.status === 409 && /CONTACT_NOT_VERIFIED/.test(JSON.stringify(rsend.body))) {
          ok('NEGATIVE, REAL LETTER: record-sent → 409 CONTACT_NOT_VERIFIED. Approval alone is not '
            + 'permission to send.');
        } else { bad(`a real approved letter returned ${rsend.status} on record-sent`, JSON.stringify(rsend.body).slice(0, 200)); s67 = false; }
      } else { bad(`real-path prepare → ${realPrep.status}`, JSON.stringify(realPrep.body).slice(0, 200)); s67 = false; }

      // NEGATIVE: an aggregator is not verification, and the refusal names it.
      const agg = await api('POST', `/api/federal/rfq-letters/${letterId}/verify-contact`,
        { recipient_email: 'sales@intek.example', contact_source: 'aggregator' });
      if (agg.status === 409 && /REFUSED_SOURCE/.test(JSON.stringify(agg.body))) {
        ok('NEGATIVE: a lead-broker aggregator address → 409 REFUSED_SOURCE, refused by name');
      } else { bad(`an aggregator source returned ${agg.status}`, JSON.stringify(agg.body)); s67 = false; }

      // POSITIVE: a verification from a source this workflow recognises.
      const ver = await api('POST', `/api/federal/rfq-letters/${letterId}/verify-contact`,
        { recipient_email: 'commercial@intek-test.invalid', contact_source: 'supplier_website' });
      // sendable stays FALSE here, and that is the correct answer: this is test evidence. The
      // handoff being proven is that the verification PERSISTED and the blocking reason MOVED from
      // the address to the test label — not that the letter became sendable.
      if (ver.status === 200 && ver.body.letter.contact_verified_at
          && ver.body.letter.contact_source === 'supplier_website') {
        ok('HANDOFF: the verification persisted (source + verifier + timestamp, together)');
        if (ver.body.sendable === false && /test/i.test(ver.body.note || '')) {
          ok('…and the blocking reason moved from the address to the TEST label, as it must');
        } else { bad(`a verified test letter reported sendable=${ver.body.sendable}`, ver.body.note); s67 = false; }
      } else { bad(`verify-contact → ${ver.status}`, JSON.stringify(ver.body).slice(0, 300)); s67 = false; }

      // NEGATIVE AND THE WHOLE POINT: this letter is labelled isolated TEST evidence, so even
      // approved AND verified it can never be recorded as sent. Synthetic evidence must not
      // authorize a real transaction.
      const sendTest = await api('POST', `/api/federal/rfq-letters/${letterId}/record-sent`, {});
      if (sendTest.status === 409 && /TEST_EVIDENCE/.test(JSON.stringify(sendTest.body))) {
        ok('NEGATIVE: a TEST letter, approved and verified, still → 409 TEST_EVIDENCE. '
          + 'Synthetic evidence cannot authorize a real transaction.');
      } else { bad(`a test letter returned ${sendTest.status} on record-sent`, JSON.stringify(sendTest.body)); s67 = false; }

      // A REVISION INVALIDATES THE APPROVAL. Persisted, not promised.
      const rev = await api('POST', `/api/federal/rfq-letters/${letterId}/revise`,
        { body: 'Revised enquiry text, materially different from the approved version, long '
          + 'enough to clear the body-length constraint on the letters table.' });
      if (rev.status === 200 && rev.body.letter.state === 'draft'
          && rev.body.letter.approval_id === null && rev.body.letter.version === 2) {
        ok('HANDOFF: revising an approved letter → v2, state draft, approval cleared. '
          + 'An approval cannot survive the words it approved.');
      } else { bad(`revise → ${rev.status}`, JSON.stringify(rev.body)); s67 = false; }

      // THE COMMUNICATION HISTORY IS THE PERSISTED HANDOFF RECORD.
      const hist = await api('GET', `/api/federal/rfq-letters/${letterId}`);
      const kinds = hist.status === 200 ? (hist.body.history || []).map((h) => h.kind) : [];
      const want = ['prepared', 'submitted_for_approval', 'approved', 'contact_verified', 'revised'];
      const missing = want.filter((k) => !kinds.includes(k));
      if (!missing.length) {
        ok(`HANDOFF: the communication history persisted all ${kinds.length} events — ${want.join(' → ')}`);
      } else { bad(`the history is missing ${missing.join(', ')}`, kinds.join(',')); s67 = false; }
    }
  } catch (e) { bad('RFQ stage threw', e.stack || e.message); s67 = false; }
  record('6+7 supplier identification + RFQ preparation + approval', s67);

  // ── STAGE 8: SUPPLIER QUOTATION RECORDING — THE STAGE THAT DID NOT EXIST ──
  stage(8, 'SUPPLIER QUOTATION RECORDING — the missing link, now over HTTP');
  let s8 = true;
  try {
    // The constraints first, through the API, so the refusals are real responses.
    const noUnit = await api('POST', `/api/federal/opportunities/${oppId}/quotations`, {
      supplier_name: 'INTEK Marine Technology, LLC', unit_price: 356.53,
      quoted_at: '2026-12-05', evidence_kind: 'isolated_test', is_test: true,
    });
    if (noUnit.status === 400 && /unit/i.test(JSON.stringify(noUnit.body))) {
      ok('NEGATIVE: a price with no unit of issue → 400 (one BX is six 8-lb containers; BX and EA differ 6x)');
    } else { bad(`a unitless price returned ${noUnit.status}`, JSON.stringify(noUnit.body)); s8 = false; }

    const laundered = await api('POST', `/api/federal/opportunities/${oppId}/quotations`, {
      supplier_name: 'INTEK', unit_price: 356.53, unit_of_issue: 'BX', quoted_at: '2026-12-05',
      evidence_kind: 'supplier_email', evidence_ref: 'm1', is_test: true,
    });
    if (laundered.status === 400) ok('NEGATIVE: test evidence wearing a real evidence_kind → 400');
    else { bad(`mislabelled test evidence returned ${laundered.status}`, JSON.stringify(laundered.body)); s8 = false; }

    const future = await api('POST', `/api/federal/opportunities/${oppId}/quotations`, {
      supplier_name: 'INTEK', unit_price: 356.53, unit_of_issue: 'BX', quoted_at: '2099-01-01',
      evidence_kind: 'isolated_test', is_test: true,
    });
    if (future.status === 400) ok('NEGATIVE: a quotation dated in the future → 400');
    else { bad(`a future-dated quotation returned ${future.status}`); s8 = false; }

    // Now the real recording. LABELLED ISOLATED TEST EVIDENCE — no supplier has quoted ABIOZEN.
    const rec = await api('POST', `/api/federal/opportunities/${oppId}/quotations`, {
      supplier_name: 'INTEK Marine Technology, LLC',
      supplier_contact: 'info@INTEKtechnology.com',
      quoted_at: '2026-12-05',
      currency: 'USD', unit_price: 300.00, unit_of_issue: 'BX', quantity_quoted: 427,
      freight: 1850.00, lead_time_days: 45, incoterms: 'DAP San Joaquin',
      evidence_kind: 'isolated_test', is_test: true,
      notes: 'ISOLATED TEST EVIDENCE. No supplier has quoted ABIOZEN. Recorded to validate the '
        + 'receiving workflow per owner directive 2026-12-06 item 1.',
    });
    if (rec.status === 200 && rec.body.reference) {
      quoteRef = rec.body.reference;
      ok(`quotation recorded: ${quoteRef}`);
      if (quoteRef.startsWith(QE.REF_PREFIX)) ok(`the reference is resolvable by shape (${QE.REF_PREFIX}…)`);
      hand(`stage 8 produced reference ${quoteRef} — stage 9 must consume THIS value`);
    } else { bad(`recording a quotation returned ${rec.status}`, JSON.stringify(rec.body)); s8 = false; }

    const listed = await api('GET', `/api/federal/opportunities/${oppId}/quotations`);
    if (listed.status === 200 && (listed.body.quotations || []).length === 1) {
      const row = listed.body.quotations[0];
      ok(`the quotation reads back through the app (approval_grade=${row.approval_grade})`);
      if (row.approval_grade === false) ok('and it is NOT approval grade — it is labelled test evidence');
      else { bad('labelled test evidence reported itself as approval grade'); s8 = false; }
    } else { bad('the quotation did not read back', JSON.stringify(listed.body).slice(0, 300)); s8 = false; }

    const vouch = await api('POST', `/api/federal/quotations/${quoteRef}/verify`);
    if (vouch.status === 409) ok('NEGATIVE: nobody can vouch for test evidence — there is no document to have read');
    else { bad(`verifying test evidence returned ${vouch.status}`, JSON.stringify(vouch.body)); s8 = false; }
  } catch (e) { bad('quotation stage threw', e.stack || e.message); s8 = false; }
  record('8 supplier quotation recording', s8);

  // ── STAGE 12: PROPOSAL PREPARATION ──────────────────────────────────────
  stage(12, 'PROPOSAL PREPARATION — on the opportunity discovery produced');
  let s12 = true;
  // EXPIRED: the same database, a second server whose clock reads after the 2026-12-11 deadline.
  // The real route must refuse with CLOSED. Without this the injected clock above would quietly
  // remove the only HTTP proof that a closed solicitation is refused. (The exact-instant boundary
  // is pinned in bid-workflow.test.js, where an instant can be held still.)
  {
    const EXPIRED_AT = '2026-12-11T00:05:00.000Z';
    const XPORT = PORT + 1;
    const xbase = `http://127.0.0.1:${XPORT}`;
    let late = null;
    try {
      late = spawn('node', ['-r', './scripts/lib/test-clock.js', 'server.js'], {
        env: { ...process.env, DATABASE_URL: url, PORT: String(XPORT), NODE_ENV: 'development',
          TEST_CLOCK_AT: EXPIRED_AT },
        cwd: process.cwd(), stdio: ['ignore', 'ignore', 'ignore'],
      });
      let up = false;
      for (let i = 0; i < 120 && !up; i++) {
        try { up = (await fetch(`${xbase}/health`)).ok; } catch (_) { /* wait */ }
        if (!up) await new Promise((r) => setTimeout(r, 500));
      }
      if (!up) { bad('the expired-clock server never became healthy'); s12 = false; } else {
        await new Promise((r) => setTimeout(r, 8000));
        const call = async (method, pth, body, tok) => {
          const r = await fetch(`${xbase}${pth}`, { method, headers: { 'Content-Type': 'application/json',
            ...(tok ? { Authorization: `Bearer ${tok}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
          let b = null; try { b = await r.json(); } catch (_) { b = null; }
          return { status: r.status, body: b };
        };
        const lin = await call('POST', '/api/auth/login', ADMIN);
        const ltok = lin.body && lin.body.token;
        const x = await call('POST', `/api/federal/opportunities/${oppId}/proposals`,
          { content_summary: 'expired-clock probe: must be refused', unmet_requirements: [] }, ltok);
        if (x.status === 409 && x.body && x.body.code === 'CLOSED') {
          ok(`EXPIRED: at ${EXPIRED_AT} the real route refuses the same opportunity with CLOSED`);
        } else { bad(`EXPIRED: after the deadline a proposal returned ${x.status}`, JSON.stringify(x.body)); s12 = false; }
      }
    } catch (e) { bad('expired-clock probe threw', e.stack || e.message); s12 = false; } finally {
      if (late) late.kill('SIGKILL');
    }
  }
  try {
    // No evidence_basis in the body ON PURPOSE: the route takes it from the OPPORTUNITY's
    // assessment and ignores the request, so a caller cannot relabel a fixture as real. Asserted
    // below rather than assumed.
    const prop = await api('POST', `/api/federal/opportunities/${oppId}/proposals`, {
      content_summary: 'Quotation for NSN 6850015748506, line 0001, 427 BX, scale prevention '
        + 'compound to MIL-PRF-32217, delivered to DLA Distribution San Joaquin 334 days ADO.',
      evidence_basis: 'fixture',
      unmet_requirements: [],
    });
    if (prop.status === 201 && prop.body.proposal) {
      if (prop.body.proposal.evidence_basis === 'real_registry') {
        ok('the body said evidence_basis "fixture" and the stored row says "real_registry" — '
          + 'the basis comes from the assessment, not from the caller');
      } else { bad(`evidence_basis is ${prop.body.proposal.evidence_basis}`); s12 = false; }
      proposalId = prop.body.proposal.id;
      ok(`proposal ${proposalId} assembled against opportunity ${oppId}`);
      if (prop.body.proposal.opportunity_id === oppId) {
        hand(`the proposal carries opportunity_id ${oppId} — discovery's output, twelve stages later`);
      } else { bad('the proposal is attached to a different opportunity'); s12 = false; }
    } else { bad(`creating a proposal returned ${prop.status}`, JSON.stringify(prop.body)); s12 = false; }
  } catch (e) { bad('proposal stage threw', e.stack || e.message); s12 = false; }
  record('12 proposal preparation', s12);

  // ── STAGE 9+10+11: LANDED COST → PROFITABILITY → BID DECISION ───────────
  stage('9+10+11', 'LANDED COST → PROFITABILITY → BID/NO-BID, bound to the recorded quotation');
  let s9 = true;
  try {
    // A reference SHAPED like a record id that names nothing must be REFUSED. This is the case
    // that used to pass silently and is the dangerous one.
    const phantom = await api('POST', `/api/federal/proposals/${proposalId}/commercial-terms`, {
      currency: 'USD', bid_price: 180000,
      landed_cost: { unit_cost: 300, quantity: 427, freight: 1850 },
      supplier_quote_ref: `${QE.REF_PREFIX}does-not-exist`,
      supplier_quote_verified_at: '2026-12-06T10:00:00Z',
    });
    if (phantom.status === 400 && /QUOTE_REF_NAMES_NOTHING/.test(JSON.stringify(phantom.body))) {
      ok('NEGATIVE: a quote ref shaped like an id that names nothing → 400 QUOTE_REF_NAMES_NOTHING');
      note('this is the exact case that satisfied the old gate: a non-empty string');
    } else { bad(`a phantom quote ref returned ${phantom.status}`, JSON.stringify(phantom.body)); s9 = false; }

    // ── A PARTIAL LANDED COST RETURNS NO MARGIN, AND THAT IS CORRECT ──────────
    //
    // duties and packaging are CONDITIONAL components: unstated means UNKNOWN, not zero. The app
    // refuses to project a profit from a partial cost "because every omitted component makes the
    // margin look better than it is". Asserted here as behaviour rather than discovered later.
    const partial = await api('POST', `/api/federal/proposals/${proposalId}/commercial-terms`, {
      currency: 'USD', bid_price: 180000,
      landed_cost: { unit_cost: 300, quantity: 427, freight: 1850 },
      supplier_quote_ref: quoteRef,
      supplier_quote_verified_at: '2026-12-06T10:00:00Z',
    });
    if (partial.status === 200) {
      const pp = partial.body.projected_profitability || {};
      if (pp.projected_margin === null && pp.landed_total === null) {
        ok('NEGATIVE: an incomplete landed cost yields NO margin and NO total — duties and '
          + 'packaging unstated means unknown, not zero');
        if (pp.because) note(String(pp.because).slice(0, 170));
      } else { bad(`a partial cost produced margin ${pp.projected_margin}`); s9 = false; }
    } else { bad(`partial terms → ${partial.status}`, JSON.stringify(partial.body)); s9 = false; }

    // Now the COMPLETE cost. Zero is a statement; omission is not. INTEK is a US supplier so there
    // is no import duty, and the quotation is DAP, so packaging is inside the unit price.
    const terms = await api('POST', `/api/federal/proposals/${proposalId}/commercial-terms`, {
      currency: 'USD', bid_price: 180000,
      landed_cost: {
        unit_cost: 300, quantity: 427, freight: 1850, duties: 0, packaging: 0,
      },
      supplier_quote_ref: quoteRef,
      supplier_quote_verified_at: '2026-12-06T10:00:00Z',
    });
    if (terms.status === 200) {
      ok('commercial terms accepted against the RECORDED quotation');
      const prj = terms.body.projected_profitability || {};
      // STAGE 9 — LANDED COST. The expectation is COMPUTED FROM THE INPUTS, not written down.
      // Hardcoding it is how this assertion was wrong a moment ago: I wrote 130000 for
      // 427 x 300 + 1850, which is 129950. A test carrying its own arithmetic error reports the
      // application as broken and is believed, because the test is the thing being trusted.
      const UNIT = 300; const QTY = 427; const FREIGHT = 1850; const BID = 180000;
      const expectLanded = UNIT * QTY + FREIGHT + 0 + 0;
      const expectProfit = BID - expectLanded;
      if (Math.abs(Number(prj.landed_total) - expectLanded) < 0.01) {
        ok(`landed total ${prj.landed_total} = ${QTY} x ${UNIT} + ${FREIGHT} freight + 0 duties + 0 packaging`);
      } else { bad(`landed total ${prj.landed_total}, expected ${expectLanded}`, JSON.stringify(prj).slice(0, 300)); s9 = false; }

      // STAGE 10 — PROFITABILITY.
      if (Math.abs(Number(prj.projected_gross_profit) - expectProfit) < 0.01) {
        ok(`projected gross profit ${prj.projected_gross_profit} on a bid of ${prj.bid_price}`);
      } else { bad(`gross profit ${prj.projected_gross_profit}, expected ${expectProfit}`); s9 = false; }
      // And the margin must be the profit over the bid, not over the cost — a common and
      // flattering error.
      const expectMargin = expectProfit / BID;
      if (Math.abs(Number(prj.projected_margin) - expectMargin) < 0.0001) {
        ok(`margin ${(Number(prj.projected_margin) * 100).toFixed(1)}% is profit/bid, not profit/cost`);
      } else { bad(`margin ${prj.projected_margin}, expected ${expectMargin}`); s9 = false; }
      if (prj.projected_margin !== undefined && prj.projected_margin !== null) {
        ok(`projected margin ${prj.projected_margin} — a number, not an adjective`);
      } else { bad('no projected margin came back'); s9 = false; }

      // STAGE 11 — THE DECISION, and the honest label on it. `is_realized` false says this is a
      // PROJECTION: nothing has been bought, sold or received.
      if (prj.is_realized === false) {
        ok('is_realized=false — labelled a projection, not a result');
      } else { bad(`is_realized is ${prj.is_realized}; nothing has been bought or sold`); s9 = false; }
      if (prj.status) ok(`bid/no-bid signal from the app: ${prj.status}`);
      if (prj.because) note(String(prj.because).slice(0, 180));
      hand(`stage 8's reference ${quoteRef} is now bound into the proposal's commercial terms`);
    } else { bad(`commercial terms returned ${terms.status}`, JSON.stringify(terms.body)); s9 = false; }
  } catch (e) { bad('commercial stage threw', e.stack || e.message); s9 = false; }
  record('9+10+11 landed cost + profitability + bid decision', s9);

  // ── STAGE 13: DIRECTOR APPROVAL — BOTH DIRECTIONS OF THE GATE ───────────
  stage(13, 'DIRECTOR APPROVAL — a fixture and test evidence must both be refused');
  let s13 = true;
  try {
    const refusedFixture = await api('POST', `/api/federal/proposals/${proposalId}/approve`, {
      resolution: 'validating the receiving workflow per owner directive item 1',
    });
    if (refusedFixture.status === 409) {
      const code = refusedFixture.body.code;
      ok(`NEGATIVE: approval REFUSED over HTTP (${code})`);
      // The proposal's basis is real_registry, so the FIXTURE bar does NOT fire. The refusal must
      // come from the quotation bar — which is the whole point: a real-basis package, correct in
      // every other respect, stopped because its commercial terms rest on labelled test evidence.
      if (code === 'QUOTATION_NOT_EVIDENCE') {
        ok('…and the reason is the QUOTATION, on an otherwise real-basis package');
        if (/test evidence/i.test(String(refusedFixture.body.error || ''))) {
          ok('the message names labelled test evidence as the cause');
        }
      } else { bad(`refusal code was ${code}, expected QUOTATION_NOT_EVIDENCE`, JSON.stringify(refusedFixture.body)); s13 = false; }
    } else { bad(`approval returned ${refusedFixture.status}, expected 409`, JSON.stringify(refusedFixture.body)); s13 = false; }

    // THE OTHER DIRECTION. A real-shaped, verified quotation must be ACCEPTED by the same bar,
    // otherwise this is a gate that refuses everything and proves nothing.
    const realQuote = {
      id: `${QE.REF_PREFIX}real-shape`, supplier_name: 'INTEK Marine Technology, LLC',
      is_test: false, evidence_kind: 'supplier_email',
      verified_by: 'naren@abiozen.com', verified_at: '2026-12-06T10:00:00Z',
    };
    const BID = require('../src/lib/office/bid-workflow');
    const live = BID.canApprove(
      { state: 'ready_for_approval', evidence_basis: 'real_registry', unmet_requirements: [], supplier_quote_ref: realQuote.id },
      'naren@abiozen.com', { approvalId: 'appr-x', quotation: realQuote });
    if (live.ok) ok('POSITIVE: the same bar ACCEPTS a verified real supplier quotation — it is a gate, not a wall');
    else { bad('the bar refuses even a verified real quotation', JSON.stringify(live)); s13 = false; }

    const omitted = BID.canApprove(
      { state: 'ready_for_approval', evidence_basis: 'real_registry', unmet_requirements: [], supplier_quote_ref: realQuote.id },
      'naren@abiozen.com', { approvalId: 'appr-x' });
    if (!omitted.ok) ok('NEGATIVE: omitting the quotation REFUSES rather than passes — the bar cannot be skipped');
    else { bad('omitting the quotation produced a pass'); s13 = false; }
  } catch (e) { bad('approval stage threw', e.stack || e.message); s13 = false; }
  record('13 director approval', s13);

  // ── STAGE 14: SUBMISSION — UNAPPROVED MUST BE REFUSED ───────────────────
  stage(14, 'AUTHORIZED SUBMISSION — an unapproved package must not be recordable');
  let s14 = true;
  try {
    const sub = await api('POST', `/api/federal/opportunities/${oppId}/submissions`, {
      proposal_id: proposalId, method: 'email', submitted_by: 'naren@abiozen.com',
    });
    if (sub.status === 409 || sub.status === 400) {
      ok(`NEGATIVE: submitting an unapproved proposal → ${sub.status} (${sub.body.code || 'refused'})`);
      ok('nothing was sent anywhere — a submission RECORD is not a transmission');
    } else { bad(`submission returned ${sub.status}, expected a refusal`, JSON.stringify(sub.body)); s14 = false; }

    const { rows } = await db.query('SELECT COUNT(*)::int n FROM opportunity_submissions');
    if (rows[0].n === 0) ok('zero submission rows exist — the refusal wrote nothing');
    else { bad(`${rows[0].n} submission row(s) exist after a refused submission`); s14 = false; }
  } catch (e) { bad('submission stage threw', e.stack || e.message); s14 = false; }
  record('14 authorized submission', s14);

  // ── STAGE 15: DEADLINE AND AWARD MONITORING ─────────────────────────────
  stage(15, 'DEADLINE AND AWARD MONITORING — through the application');
  let s15 = true;
  try {
    const pipeline = await api('GET', '/api/federal/pipeline');
    if (pipeline.status === 200) {
      ok('GET /api/federal/pipeline → 200');
      // "SUPPLIER QUOTATIONS REQUIRED" — owner directive 2026-12-06 item 5. This opportunity HAS
      // a recorded quotation, and it is labelled test evidence, so it must still appear as needing
      // one. A panel that counted any quotation would say the work was done.
      const need = pipeline.body.supplier_quotations_required || [];
      const mine = need.find((n) => n.opportunity_id === oppId);
      if (mine) {
        ok(`the board lists this opportunity as needing a supplier quotation `
          + `(${mine.quotations_recorded} recorded, ${mine.approval_grade_quotations} approval grade)`);
        if (mine.quotations_recorded === 1 && mine.approval_grade_quotations === 0) {
          ok('…and the counts distinguish "one recorded but not evidence" from "none asked for"');
        } else { bad(`counts were ${mine.quotations_recorded}/${mine.approval_grade_quotations}`); s15 = false; }
      } else { bad('a biddable opportunity with no approval-grade quotation is not on the board'); s15 = false; }
    } else { bad(`pipeline → ${pipeline.status}`, JSON.stringify(pipeline.body)); s15 = false; }

    const watch = await api('GET', '/api/federal/watch-list');
    if (watch.status === 200) ok('GET /api/federal/watch-list → 200');
    else { bad(`watch-list → ${watch.status}`, JSON.stringify(watch.body)); s15 = false; }

    const audit = await api('GET', '/api/prpa/tracker/audit');
    if (audit.status === 200) {
      const events = audit.body.events || audit.body.rows || [];
      ok(`audit trail readable: ${events.length} event(s)`);
      const kinds = new Set(events.map((e) => e.action));
      if (kinds.has('quotation.recorded')) {
        ok('the quotation recording is in the audit trail — the chain left a record of itself');
      } else note(`audit actions seen: ${[...kinds].slice(0, 8).join(', ')}`);
    } else { bad(`audit → ${audit.status}`); s15 = false; }
  } catch (e) { bad('monitoring stage threw', e.stack || e.message); s15 = false; }
  record('15 deadline + award monitoring', s15);

  if (server) server.kill('SIGKILL');
  return finish();
}

function finish() {
  console.log(`\n${'═'.repeat(78)}\nCONNECTED-CHAIN SUMMARY\n${'═'.repeat(78)}`);
  for (const s of stages) console.log(`  ${s.passed ? 'PASS' : 'FAIL'}  ${s.name}`);
  const passed = stages.filter((s) => s.passed).length;
  console.log(`\n  ${passed} of ${stages.length} stages passed.`);
  console.log('\n  SCOPE, stated plainly:');
  console.log('   · the two solicitations are REAL, fetched from sam.gov on 2026-12-06.');
  console.log('   · the supplier quotation is LABELLED ISOLATED TEST EVIDENCE. No supplier has');
  console.log('     quoted ABIOZEN anything, and the schema forces that label to be consistent.');
  console.log('   · the approval leg is therefore proven in BOTH directions: refused on test');
  console.log('     evidence over HTTP, accepted on a verified real quotation by the same bar.');
  console.log('   · stages 6 (supplier identification) and 7 (RFQ rendering) are covered by');
  console.log('     check-supplier-evidence-sql.js and the procurement-identity tests, which run');
  console.log('     against real Postgres in the gate. They are NOT re-proven here.');
  console.log('   · runAll (migrate-all) and migrateConnectors are applied BY THIS SCRIPT. server.js runs');
  console.log('     neither and the Railway pre-deploy no-ops on an existing database, so');
  console.log('     production needs scripts/release-migrate.js --apply for this commit.');
  console.log('');
  return fail ? 1 : 0;
}

main()
  .then((c) => { stopCluster(); process.exit(c); })
  .catch((e) => { stopCluster(); console.error(e && e.stack ? e.stack : String(e)); process.exit(1); });
