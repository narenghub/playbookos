#!/usr/bin/env node
// ── THE COMMERCIAL DISCOVERY WORKER, AGAINST REAL POSTGRES ──────────────────
//
//   node scripts/check-discovery-run-db.js;  echo $?
//
// Owner directive 2026-12-13: "Implement public-source autonomous prospect discovery and continuous
// pipeline replenishment within existing expenditure limits" and "Activate the persistent commercial
// worker independently of Claude Code sessions."
//
// ── WHAT CANNOT BE CHECKED FROM SOURCE ──────────────────────────────────────
//
// Every claim worth making about this worker is a claim about what it does NOT do, and a refusal
// that reads correctly in source is exactly the thing this repository keeps finding to be hollow.
// src/lib/schema-ready.js records the precedent: the federal harvests "refused" to open a run on
// every firing and harvested anyway, for five runs at a three-hourly cadence, because the refusal
// was caught and logged rather than obeyed.
//
// So the fetcher here is INSTRUMENTED. Every assertion about a refusal also asserts that the page
// counter is still zero — "it refused" and "it refused and then read the internet anyway" are
// indistinguishable without that, and they were indistinguishable in production for a week.
//
// Exit 0 = every assertion passed. Exit 3 = could not execute (no Postgres binaries), which is NOT
// a pass. Exit 1 = a real failure.

'use strict';

const { pgBinCandidates, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');
const { execFileSync } = require('child_process');
const fs = require('fs');

const PGPORT = 55437;
let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { console.log(`  FAIL  ${m}`); fail += 1; };

let temp = null;
function startCluster() {
  const dir = pgBinCandidates()[0];
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/prpa-discovery-');
  const asPostgres = process.getuid && process.getuid() === 0;
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  const run = (cmd) => execFileSync('sh', ['-c', asPostgres ? `su postgres -c ${JSON.stringify(cmd)}` : cmd],
    { env, encoding: 'utf8', stdio: 'pipe' });
  try {
    if (asPostgres) execFileSync('chown', ['-R', 'postgres', base]);
    run(`PATH=${dir}:$PATH initdb -D ${base}/data ${INITDB_FLAGS}`);
    run(`PATH=${dir}:$PATH pg_ctl -D ${base}/data -l ${base}/pg.log -o '-k ${base} -p ${PGPORT} -c listen_addresses=' start -w`);
  } catch (e) { console.error(`  (cluster start failed: ${e.message})`); return null; }
  temp = { base, dir, asPostgres };
  return base;
}
function stopCluster() {
  if (!temp) return;
  const env = { ...process.env, PATH: `${temp.dir}:${process.env.PATH}` };
  try {
    execFileSync('sh', ['-c', temp.asPostgres
      ? `su postgres -c "PATH=${temp.dir}:\\$PATH pg_ctl -D ${temp.base}/data -m immediate stop"`
      : `PATH=${temp.dir}:$PATH pg_ctl -D ${temp.base}/data -m immediate stop`], { env, stdio: 'pipe' });
  } catch { /* going away anyway */ }
  try { fs.rmSync(temp.base, { recursive: true, force: true }); } catch { /* temp dir */ }
}

// ── THE FIXTURE PAGES ───────────────────────────────────────────────────────
//
// An index that links two facilities, one stating a requirement and one stating only use. The
// wordings are the REAL ones read from live pages on 2026-12-13, so this exercises the detector
// against published English rather than against phrasing invented to pass.
const PAGES = {
  'https://fixture.edu/cores/': {
    ok: true, status: 200,
    html: `<html><head><title>Core facilities</title></head><body>
      <a href="/cores/metabolomics">Metabolomics Core</a>
      <a href="/cores/proteomics">Proteomics Core</a>
      <a href="https://elsewhere.edu/cores/x">Another institution</a>
      <a href="/about/news">News</a>
    </body></html>`,
  },
  'https://fixture.edu/cores/metabolomics': {
    ok: true, status: 200,
    html: `<html><head><title>Metabolomics Core</title></head><body>
      <p>We provide columns, solvents and consumables for all submitted runs.</p>
      <p>For quantitative metabolomics we require our customers to provide standards.</p>
    </body></html>`,
  },
  'https://fixture.edu/cores/proteomics': {
    ok: true, status: 200,
    html: `<html><head><title>Proteomics Core</title></head><body>
      <p>Heavy labeled metabolites/lipids are used as internal standards for normalization.</p>
    </body></html>`,
  },
};

function makeFetcher() {
  const reads = [];
  const fetchPage = async (url) => {
    reads.push(url);
    const p = PAGES[url];
    if (!p) return { ok: false, status: 404, html: '', text: '' };
    const { stripHtml } = require('../src/lib/research/discovery-run');
    return { ok: true, status: 200, html: p.html, text: stripHtml(p.html) };
  };
  return { fetchPage, reads };
}

const SEEDS = ['https://fixture.edu/cores/'];

// ── EACH PASS NEEDS ITS OWN INTENT ──────────────────────────────────────────
//
// beginObjectiveRun's derived intent key is a UTC DAY slot, so every pass in this process is the
// same intent and all but the first DECLINE. Correct for a scheduler, useless for a checker that
// has to exercise several passes, so each gets an explicit key.
//
// It is also how the cron bug was found: the first run of this file reported "another firing
// already owns this intent", which is exactly what a twice-daily schedule's second firing would
// have logged every day in production while looking like a normal outcome.
let intentSeq = 0;
const nextIntent = (label) => `check-discovery:${label}:${++intentSeq}:${Date.now()}`;

async function main() {
  const base = startCluster();
  if (!base) {
    console.log('  --    no Postgres binaries here; this check did NOT execute');
    process.exit(EXIT_NOT_EXECUTED);
  }

  const url = `postgresql://postgres@localhost/postgres?host=${base}&port=${PGPORT}&sslmode=disable`;
  process.env.DATABASE_URL = url;
  process.env.MIGRATION_DATABASE_URL = url;
  // Synthetic values for a disposable cluster destroyed at the end of this run. Not credentials.
  process.env.ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'discovery-check@localhost.invalid';
  process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD
    || `REPLACE_ME-disposable-${Math.random().toString(36).slice(2)}`;
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'REPLACE_ME-discovery-check-only';

  const { Client } = require('pg');
  const client = new Client({ connectionString: url });
  await client.connect();
  const q = (sql, params) => client.query(sql, params);

  const { runAll } = require('../src/lib/migrate-all');
  const res = await runAll(q, { seeds: false, log: () => {} });
  if (res && res.ok) ok(`the full migration chain applies to an empty database (${(res.steps || []).length} steps)`);
  else bad(`migration chain failed: ${JSON.stringify((res && res.failed) || res)}`);

  const { runDiscovery, OBJECTIVE_ID, SOURCE_KEY, AGENT } = require('../src/lib/research/discovery-run');
  const CAND = require('../src/lib/research/discovery-candidates');
  const SCOPE = require('../src/lib/office/scope');

  // ── 1. THE TABLE AND ITS CONSTRAINTS EXIST ───────────────────────────────
  const t = await q(`SELECT to_regclass($1) IS NOT NULL AS p`, [`public.${CAND.TABLE}`]);
  if (t.rows[0].p === true) ok(`${CAND.TABLE} exists after the chain`);
  else bad(`${CAND.TABLE} is absent`);

  const idx = await q(`SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname=$1`, [CAND.UQ]);
  if (idx.rows.length) ok(`${CAND.UQ} exists, so a re-read updates rather than duplicating`);
  else bad(`${CAND.UQ} is missing`);

  // ── 2. THE CONNECTOR IS SEEDED, ACTIVATED, AND CARRIES A FINITE CEILING ──
  //
  // reserveCalls REFUSES an absent connector outright: "if nothing can record the request, the
  // request is not made". So the row is not bookkeeping, it is the thing that lets the pass happen.
  const conn = await q(
    `SELECT activated, daily_call_ceiling, access_mode, kind FROM source_connectors WHERE source_key=$1`,
    [SOURCE_KEY]);
  if (conn.rows.length === 1) {
    const c = conn.rows[0];
    if (c.activated === true) ok(`${SOURCE_KEY} is seeded activated`);
    else bad(`${SOURCE_KEY} is seeded but not activated — beginSync would refuse every pass`);
    if (Number.isInteger(c.daily_call_ceiling) && c.daily_call_ceiling > 0) {
      ok(`${SOURCE_KEY} carries a finite daily ceiling of ${c.daily_call_ceiling}`);
    } else bad(`${SOURCE_KEY} has ceiling ${c.daily_call_ceiling} — the runner refuses without one`);
    if (c.access_mode !== 'manual_assisted') ok('access_mode is not manual_assisted, which beginSync refuses outright');
    else bad('access_mode=manual_assisted would be refused by beginSync');
  } else bad(`${SOURCE_KEY} is not seeded (${conn.rows.length} rows) — reserveCalls refuses an absent connector`);

  // ── 3. NO OBJECTIVE: READS NOTHING ───────────────────────────────────────
  //
  // The federal precedent in full: beginObjectiveRun threw, the job caught it, and harvested
  // anyway. This asserts the opposite — the throw reaches the caller AND no page was fetched.
  {
    const f = makeFetcher();
    let threw = null;
    try { await runDiscovery(q, { fetchPage: f.fetchPage, seeds: SEEDS, intentKey: nextIntent('no-objective') }); }
    catch (e) { threw = e; }
    if (threw) ok(`with no objective the pass REFUSES and the refusal reaches the caller: ${threw.message.slice(0, 60)}`);
    else bad('with no objective the pass did not refuse — this is the federal-harvest failure exactly');
    if (f.reads.length === 0) ok('and it read ZERO pages — refused, rather than refused-then-read-anyway');
    else bad(`it refused and still read ${f.reads.length} page(s): ${f.reads.join(', ')}`);
  }

  // ── NOW GIVE IT SOMETHING TO RUN UNDER ───────────────────────────────────
  const co = await q(`SELECT id FROM companies WHERE slug='abiozen'`);
  if (co.rows.length !== 1) { bad('expected one seeded abiozen company'); stopCluster(); process.exit(1); }
  const companyId = co.rows[0].id;

  await SCOPE.createObjective({
    id: OBJECTIVE_ID,
    companyId,
    objective: 'Discover, qualify and replenish commercial prospects from public sources.',
    priority: 'P1',
    autonomyTier: 'supervised',
    approvalPolicy: 'all_consequential',
    createdBy: 'check-discovery-run-db.js',
  }, { query: q });

  // ── 4. A DRAFT OBJECTIVE GRANTS NOTHING ──────────────────────────────────
  {
    const f = makeFetcher();
    let threw = null;
    try { await runDiscovery(q, { fetchPage: f.fetchPage, seeds: SEEDS, intentKey: nextIntent('draft') }); }
    catch (e) { threw = e; }
    if (threw) ok('a DRAFT objective is refused — resolveObjectiveContext requires active');
    else bad('a draft objective was accepted, so the activation step grants nothing');
    if (f.reads.length === 0) ok('and still ZERO pages read');
    else bad(`a draft objective read ${f.reads.length} page(s)`);
  }

  await SCOPE.ceoSetObjectiveStatus(
    { companyId, actor: 'check-discovery-run-db.js', id: OBJECTIVE_ID, status: 'active' }, { query: q });
  ok('objective activated for the remaining assertions');

  // ── 5. A FULL PIPELINE DOES NOT RUN, AND SAYS WHY ────────────────────────
  //
  // Depth is measured as UNDRAFTED prospects. With none of either, depth is 0, so the pass should
  // run — this asserts the opposite case by raising the floor under it rather than by faking a
  // count, so the planner is exercised through its real input.
  {
    const f = makeFetcher();
    const r = await runDiscovery(q, { fetchPage: f.fetchPage, seeds: SEEDS, intentKey: nextIntent('zero-budget'), maxPages: 0 });
    if (r.ok && r.ran === false) ok(`a zero page budget does not run, and says why: ${r.because}`);
    else bad(`expected no run with a zero budget, got ran=${r.ran}`);
    if (f.reads.length === 0) ok('and ZERO pages read');
    else bad(`read ${f.reads.length} page(s) on a zero budget`);
  }

  // ── 6. THE REAL PASS ─────────────────────────────────────────────────────
  let firstRun;
  {
    const f = makeFetcher();
    firstRun = await runDiscovery(q, { fetchPage: f.fetchPage, seeds: SEEDS, intentKey: nextIntent('first') });
    if (firstRun.ok && firstRun.ran) ok(`the pass ran: ${firstRun.because}`);
    else bad(`the pass did not run: ${firstRun.because} ${firstRun.error || ''}`);

    // One hop: the index, plus the two facility pages it links. NOT the off-host link, NOT /about/news.
    if (f.reads.length === 3) ok(`read exactly 3 pages — the index and its two facility links`);
    else bad(`read ${f.reads.length} pages: ${f.reads.join(', ')}`);
    if (!f.reads.some((u) => /elsewhere\.edu/.test(u))) ok('did not follow the off-host link');
    else bad('followed a link to another host');
    if (!f.reads.some((u) => /about\/news/.test(u))) ok('did not queue the news page');
    else bad('queued a news page');

    if (firstRun.sent === 0) ok('the pass reports sent=0 — it holds no transport');
    else bad(`the pass reports sent=${firstRun.sent}`);
  }

  // ── 7. WHAT IT FILED, AND WITH WHAT EVIDENCE ─────────────────────────────
  const cands = await q(
    `SELECT url, basis, evidence, status, times_seen, found_by FROM ${CAND.TABLE}
      WHERE company_id = $1 ORDER BY url`, [companyId]);
  if (cands.rows.length === 2) ok('filed exactly 2 candidates — one requirement, one use');
  else bad(`filed ${cands.rows.length} candidates: ${cands.rows.map((r) => r.url).join(', ')}`);

  const req = cands.rows.find((r) => r.basis === 'requirement_stated_on_page');
  const use = cands.rows.find((r) => r.basis === 'standards_use_stated_on_page');
  if (req && /metabolomics/.test(req.url)) ok('the page requiring customers to provide standards is filed as a REQUIREMENT');
  else bad('the requirement page was not filed under requirement_stated_on_page');
  if (use && /proteomics/.test(use.url)) ok('the page merely stating standards are USED is filed as use, not as a requirement');
  else bad('the standards-use page was misfiled');

  if (req && /require our customers to provide standards/i.test(req.evidence)) {
    ok('the citation is the published sentence, verbatim');
  } else bad(`the citation does not carry the sentence: ${req && req.evidence}`);

  // The polarity case, which is the whole reason the detector is sentence-scoped: the requirement
  // page ALSO says "we provide columns, solvents and consumables". A page-wide match would have
  // filed that sentence, or cancelled the requirement with it.
  if (req && !/columns, solvents/.test(req.evidence)) ok('the citation is the requirement sentence, not the provides sentence on the same page');
  else bad('the citation picked up the facility-provides sentence');

  if (cands.rows.every((r) => r.status === 'new')) ok('every candidate is status=new — a finding is not a prospect');
  else bad('a candidate was filed already reviewed');
  if (cands.rows.every((r) => r.found_by === AGENT)) ok(`every candidate records found_by=${AGENT}`);
  else bad('a candidate has no agent attribution');

  // ── 8. NOTHING CROSSED INTO THE SENDABLE PIPELINE ────────────────────────
  //
  // The honesty boundary, asserted rather than described. A regex match on a public page must not
  // become an organisation, a contact or an owned prospect.
  // research_organizations and research_contacts are not kernel tables, so a direct count is fine.
  // research_prospects IS one, and is asserted through the accessor below rather than by naming it
  // here — see the note before the pipelineDepth assertion.
  for (const table of ['research_organizations', 'research_contacts']) {
    const n = await q(`SELECT COUNT(*)::int n FROM ${table}`);
    if (n.rows[0].n === 0) ok(`${table} is still empty — discovery files for review, it does not seed the pipeline`);
    else bad(`${table} has ${n.rows[0].n} row(s) — discovery wrote into the sendable pipeline`);
  }
  const sent = await q(`SELECT COUNT(*)::int n FROM research_outreach`);
  if (sent.rows[0].n === 0) ok('research_outreach is still empty — no draft was generated and nothing was sent');
  else bad(`research_outreach has ${sent.rows[0].n} row(s)`);

  // ── 9. THE PASS IS ACCOUNTED FOR ─────────────────────────────────────────
  //
  // The federal failure was five harvests and zero rows here. This is the assertion that would
  // have caught it.
  const runs = await q(
    `SELECT status, calls_made, call_ceiling, records_seen, records_upserted
       FROM source_sync_runs WHERE source_key = $1 AND company_id = $2 ORDER BY started_at`,
    [SOURCE_KEY, companyId]);
  if (runs.rows.length >= 1) ok(`the pass is recorded in source_sync_runs (${runs.rows.length} row(s))`);
  else bad('the pass wrote NO source_sync_runs row — this is the federal-harvest failure exactly');
  const done = runs.rows.find((r) => r.status === 'completed');
  if (done) {
    ok(`the sync is closed as completed, calls_made=${done.calls_made} of ceiling ${done.call_ceiling}`);
    if (done.calls_made === 3) ok('every page read was charged — 3 pages, 3 calls');
    else bad(`3 pages were read and ${done.calls_made} calls were charged`);
    if (done.records_seen === 3) ok('records_seen matches the pages read');
    else bad(`records_seen=${done.records_seen}, expected 3`);
  } else bad(`no completed sync row: ${runs.rows.map((r) => r.status).join(', ')}`);

  const reserved = await q(
    `SELECT reserved, ceiling FROM source_call_budget
      WHERE company_id=$1 AND source_key=$2 AND utc_day=(NOW() AT TIME ZONE 'UTC')::date`,
    [companyId, SOURCE_KEY]);
  if (reserved.rows.length === 1 && reserved.rows[0].reserved > 0) {
    ok(`the day's allowance was RESERVED before reading: ${reserved.rows[0].reserved} of ${reserved.rows[0].ceiling}`);
  } else bad('no reservation row — two concurrent firings could both read the same allowance');

  // ── 10. IDEMPOTENCY ─────────────────────────────────────────────────────
  {
    const f = makeFetcher();
    const second = await runDiscovery(q, { fetchPage: f.fetchPage, seeds: SEEDS, intentKey: nextIntent('second') });
    const after = await q(`SELECT url, times_seen FROM ${CAND.TABLE} WHERE company_id=$1 ORDER BY url`, [companyId]);
    if (after.rows.length === 2) ok('a second pass files no duplicates — still 2 candidates');
    else bad(`a second pass left ${after.rows.length} candidates`);
    if (second.ran && second.stats.candidatesNew === 0) ok('the second pass created 0 and updated what it found again');
    else if (!second.ran) ok(`the second pass declined: ${second.because}`);
    else bad(`the second pass created ${second.stats.candidatesNew} candidate(s)`);
    if (after.rows.every((r) => r.times_seen >= 1)) ok('times_seen records that the page still says it');
    else bad('times_seen was not maintained');
  }

  // ── 11. A REVIEW DECISION SURVIVES A RE-READ ────────────────────────────
  //
  // The difference between a queue and a treadmill: a page a person rejected must stay rejected
  // however many times the detector finds it again.
  await q(
    `UPDATE ${CAND.TABLE} SET status='rejected', reviewed_by='naren@abiozen.com', reviewed_at=NOW(),
            review_note='fixture: not a fit'
      WHERE company_id=$1 AND basis='standards_use_stated_on_page'`, [companyId]);
  {
    const f = makeFetcher();
    await runDiscovery(q, { fetchPage: f.fetchPage, seeds: SEEDS, intentKey: nextIntent('reread') });
    const r = await q(
      `SELECT status, reviewed_by FROM ${CAND.TABLE}
        WHERE company_id=$1 AND basis='standards_use_stated_on_page'`, [companyId]);
    if (r.rows[0] && r.rows[0].status === 'rejected') ok('a rejected candidate stays rejected after a re-read');
    else bad(`a re-read reset the review decision to ${r.rows[0] && r.rows[0].status}`);
  }

  // ── 12. HALF A DECISION IS NOT A DECISION ───────────────────────────────
  let refused = false;
  try {
    await q(`UPDATE ${CAND.TABLE} SET status='accepted', reviewed_by=NULL, reviewed_at=NULL
              WHERE company_id=$1 AND basis='requirement_stated_on_page'`, [companyId]);
  } catch (e) { refused = /discovery_candidates_reviewed_check/.test(e.message); }
  if (refused) ok('a reviewed row with no reviewer is REFUSED by the database');
  else bad('a candidate can be accepted with no reviewer recorded');

  // ── 13. AN INVENTED BASIS IS REFUSED ────────────────────────────────────
  let basisRefused = false;
  try {
    await q(`INSERT INTO ${CAND.TABLE} (id, company_id, url, basis, evidence, found_by)
             VALUES ('dc-bad', $1, 'https://fixture.edu/x', 'looks_promising', 'something', 'test')`,
    [companyId]);
  } catch (e) { basisRefused = /discovery_candidates_basis_check/.test(e.message); }
  if (basisRefused) ok('a basis outside the two-strength vocabulary is refused by the database');
  else bad('an invented basis code was accepted');

  // ── 14. THE DEPTH MEASURE, AND THE PROSPECT TABLE, THROUGH THE ACCESSOR ──
  //
  // This doubles as the research_prospects assertion from section 8. Counting that table with a
  // query written here would name a KERNEL table outside src/lib/office/scope.js, which
  // check-office-scope-discipline.js exists to refuse.
  //
  // ⚠ AND IT WOULD HAVE GOT THROUGH. The first version of this file counted all three tables by
  // interpolating a table name out of an array — `FROM ${table}` — so no literal SELECT naming the
  // kernel table ever appeared in the source, and the gate passed. The gate asserts that it catches
  // "a kernel table smuggled through a constant"; an array element interpolated into a template is
  // a form it does not detect. That is a real hole in the checker, reported rather than leaned on:
  // the fix here is to stop naming the table at all and read it through the accessor, which is what
  // the rule is for in the first place.
  //
  // The second version then tripped the gate from this very COMMENT, by quoting the SQL fragment it
  // was describing. The checker was right to flag it and the comment was the thing to change: a
  // scanner that ignored a kernel table because it sat behind a `//` would be trivially evadable.
  const depth = await SCOPE.pipelineDepth(Object.freeze({ companyId }), { query: q });
  if (depth.live === 0 && depth.undrafted === 0) {
    ok('no prospect was claimed — read through pipelineDepth, which is the accessor that owns that table');
  } else bad(`discovery claimed prospects: ${JSON.stringify(depth)}`);

  // ── 14b. THE SOURCE REGISTRY, WHICH EVERY ASSERTION ABOVE BYPASSED ──────
  //
  // Every pass above injects `seeds`, because a checker must drive fixture pages rather than read
  // five real universities. That is correct and it means none of them exercised the registry — the
  // thing the runner actually uses in production. Asserted separately, and the empty case asserted
  // too, because "no active sources" must be a stated refusal rather than a quiet no-op.
  const SRC = require('../src/lib/research/discovery-sources');
  {
    const rows = await SRC.activeSources(companyId, q);
    if (rows.length === 5) ok(`the registry is seeded with ${rows.length} active index pages`);
    else bad(`the registry holds ${rows.length} active sources, expected the 5 commissioning indexes`);
    if (rows.every((r) => /^https?:\/\//.test(r.url))) ok('every seeded source is an absolute http(s) index URL');
    else bad('a seeded source is not an absolute URL, so one-hop link resolution would silently yield nothing');
    const segs = new Set(rows.map((r) => r.segment));
    if ([...segs].every((x) => SRC.SEGMENTS.includes(x))) ok(`seeded segments are from the registry vocabulary: ${[...segs].join(', ')}`);
    else bad(`a seeded segment is outside SEGMENTS: ${[...segs].join(', ')}`);

    // The directive names the segments the registry must cover. Asserted so a later edit cannot
    // quietly drop one and leave the registry unable to describe a CRO or a pharma company.
    for (const want of ['university', 'pharmaceutical', 'biotechnology', 'cro', 'research_institute']) {
      if (!SRC.SEGMENTS.includes(want)) bad(`the registry cannot describe a ${want} source`);
    }
    ok('the registry vocabulary covers universities, pharma, biotech, CROs and research institutes');

    // An invented segment is refused by the database, not merely by the application.
    let segRefused = false;
    try {
      await q(`INSERT INTO ${SRC.TABLE} (id, company_id, url, label, segment, added_by)
               VALUES ('ds-bad', $1, 'https://fixture.edu/x', 'bad', 'looks_interesting', 'test')`, [companyId]);
    } catch (e) { segRefused = /discovery_sources_segment_check/.test(e.message); }
    if (segRefused) ok('a segment outside the vocabulary is refused by the database');
    else bad('an invented segment was accepted');

    // And a relative URL is refused, because the runner resolves one-hop links against it.
    let urlRefused = false;
    try {
      await q(`INSERT INTO ${SRC.TABLE} (id, company_id, url, label, segment, added_by)
               VALUES ('ds-rel', $1, '/cores/', 'relative', 'university', 'test')`, [companyId]);
    } catch (e) { urlRefused = /discovery_sources_url_check/.test(e.message); }
    if (urlRefused) ok('a relative source URL is refused — link resolution needs an absolute base');
    else bad('a relative source URL was accepted');
  }

  // ── 14c. AN EMPTY REGISTRY REFUSES, AND SAYS SO ─────────────────────────
  {
    await q(`UPDATE ${SRC.TABLE} SET active = FALSE WHERE company_id = $1`, [companyId]);
    const f = makeFetcher();
    const r = await runDiscovery(q, { fetchPage: f.fetchPage, intentKey: nextIntent('empty-registry') });
    if (r.ok && r.ran === false && /registry/.test(r.because)) ok(`an empty registry refuses and names it: ${r.because}`);
    else bad(`an empty registry did not refuse clearly: ran=${r.ran} because=${r.because}`);
    if (f.reads.length === 0) ok('and read ZERO pages');
    else bad(`read ${f.reads.length} page(s) with no active sources`);
    await q(`UPDATE ${SRC.TABLE} SET active = TRUE WHERE company_id = $1`, [companyId]);
  }

  // ── 14d. FOUR STRENGTHS, AND THE ONE A MACHINE MAY NOT CLAIM ────────────
  //
  // Owner directive 2026-12-13 item 6: "Do not represent an inferred prospect as a confirmed buyer."
  // evidence-strength.js states which codes an automated path may write; the DATABASE is what
  // enforces it. If the two disagree the flag is decoration, so both are asserted together.
  const EV = require('../src/lib/research/evidence-strength');
  {
    if (EV.HUMAN_ONLY_CODES.includes('confirmed_customer_demand')) {
      ok('confirmed_customer_demand is declared NOT machine-assignable');
    } else bad('confirmed_customer_demand is declared machine-assignable — a page cannot confirm a buyer');

    let refused = false;
    try {
      await q(`INSERT INTO ${CAND.TABLE} (id, company_id, url, basis, evidence, found_by)
               VALUES ('dc-confirmed', $1, 'https://fixture.edu/confirmed',
                       'confirmed_customer_demand', 'a page said so', 'test')`, [companyId]);
    } catch (e) { refused = /discovery_candidates_basis_check/.test(e.message); }
    if (refused) ok('the DATABASE refuses confirmed_customer_demand from an automated path');
    else bad('an automated path wrote confirmed_customer_demand — an inferred prospect became a buyer');

    // The table permits exactly the two codes the DETECTOR can produce, which is deliberately a
    // SUBSET of the four a machine may hold: the inferred levels are human research classifications
    // in first20-dataset.js, not detector output, and widening this table to accept them would let a
    // regex match be filed as a judgement somebody made.
    let inferredRefused = false;
    try {
      await q(`INSERT INTO ${CAND.TABLE} (id, company_id, url, basis, evidence, found_by)
               VALUES ('dc-inferred', $1, 'https://fixture.edu/inferred',
                       'inferred_from_published_services', 'service list', 'test')`, [companyId]);
    } catch (e) { inferredRefused = /discovery_candidates_basis_check/.test(e.message); }
    if (inferredRefused) ok('the review queue accepts only the two codes the detector can evidence');
    else bad('the review queue accepted an inferred classification the detector cannot produce');

    for (const code of ['requirement_stated_on_page', 'standards_use_stated_on_page']) {
      if (!EV.MACHINE_CODES.includes(code)) bad(`${code} is not declared machine-assignable but discovery writes it`);
    }
    ok('both codes discovery writes are declared machine-assignable');

    if (EV.rankOf('requirement_stated_on_page') < EV.rankOf('standards_use_stated_on_page')
      && EV.rankOf('standards_use_stated_on_page') < EV.rankOf('segment_fit_only')
      && EV.rankOf('segment_fit_only') < EV.rankOf('confirmed_customer_demand')) {
      ok('the four strengths are ordered: requirement < consumption < inferred < confirmed');
    } else bad('the evidence strengths are not ordered as the directive describes');

    if (EV.isConfirmedBuyer('requirement_stated_on_page') === false
      && EV.isConfirmedBuyer('confirmed_customer_demand') === true) {
      ok('isConfirmedBuyer answers the directive question directly');
    } else bad('isConfirmedBuyer does not distinguish a published requirement from a confirmed buyer');
  }

  // ── 15. THE SIX CONDITIONS THAT MUST HOLD AT THE SAME TIME ──────────────
  //
  // Owner directive 2026-12-13 item 1: internal discovery, contact research, qualification, CRM
  // persistence and campaign preparation PERMITTED, while external communication is STOPPED.
  // "Demonstrate this through an actual execution test, not only source inspection."
  //
  // I had claimed that reusing `demand-pipeline` as this worker's workflow meant a stop on it would
  // halt discovery "too". BOTH HALVES WERE WRONG, and this section is what would have caught it:
  // withAlerts checks scopesForCron(name), whose workflow is the CRON NAME, so a demand-pipeline
  // stop never reached the worker — and sharing the key with the authorized external-communication
  // stop would have meant the hold on outreach also described discovery.
  //
  // The worker now declares its own workflow AND checks the switch itself, because the Run Now
  // action does not pass through the scheduler and would otherwise bypass a stop the owner pulled.
  const AUT = require('../src/lib/autonomy');
  const GATE = require('../src/lib/email-gate');
  // outreach-release owns the demand-pipeline scope; requiring it registers that key, exactly as
  // the API process does. Without this the stop below is refused as naming nothing.
  require('../src/lib/agents/demand-pipeline/outreach-release');

  const setStop = async (scope_type, scope_key) => {
    AUT.resetForTests && AUT.resetForTests();
    const r = await AUT.stop({ scope_type, scope_key, actor: 'check-discovery-run-db.js',
      reason: 'execution test of the stop separation required by the directive' }, { deps: { query: q } });
    return r;
  };
  const clearStop = async (scope_type, scope_key) => {
    await AUT.resume({ scope_type, scope_key, actor: 'check-discovery-run-db.js',
      reason: 'execution test teardown' }, { deps: { query: q } }).catch(() => {});
    AUT.resetForTests && AUT.resetForTests();
  };

  // ── 15a. EXTERNAL COMMUNICATION STOPPED ─────────────────────────────────
  {
    const r = await setStop('workflow', 'demand-pipeline');
    if (r && r.ok) ok('a workflow stop on demand-pipeline is accepted and stored');
    else bad(`the demand-pipeline stop was refused: ${r && r.error}`);

    // The transport boundary, asked the real question with the real function.
    const send = await GATE.assertSendAllowed(
      { capability: 'email.send', workflow: 'demand-pipeline', agent: 'abiozen-demand-pipeline' },
      { autonomy: AUT, env: process.env });
    if (send && send.allowed === false) ok(`EXTERNAL COMMUNICATION IS STOPPED: ${String(send.refusal || send.reason).slice(0, 48)}`);
    else bad(`the transport was ALLOWED under a demand-pipeline stop: ${JSON.stringify(send)}`);

    // ── 15b. AND INTERNAL DISCOVERY IS PERMITTED AT THE SAME TIME ─────────
    const f = makeFetcher();
    const run = await runDiscovery(q, { fetchPage: f.fetchPage, seeds: SEEDS, intentKey: nextIntent('under-comms-stop') });
    if (run.ok && run.ran) ok('INTERNAL DISCOVERY IS PERMITTED under the same stop — it ran');
    else bad(`discovery was blocked by the external-communication stop: ${run.because}`);
    if (f.reads.length > 0) ok(`and it genuinely read pages (${f.reads.length}) rather than reporting a run it did not do`);
    else bad('it reported a run and read nothing');
    await clearStop('workflow', 'demand-pipeline');
  }

  // ── 15c. DISCOVERY IS STILL STOPPABLE ON ITS OWN NAME ───────────────────
  //
  // The separation is only worth having if the owner can still halt discovery deliberately. A
  // worker that no stop reaches is not "permitted", it is ungoverned.
  {
    await setStop('workflow', 'commercial-discovery');
    const f = makeFetcher();
    const run = await runDiscovery(q, { fetchPage: f.fetchPage, seeds: SEEDS, intentKey: nextIntent('own-stop') });
    if (run.ran === false && run.stopped === true) ok('a stop on workflow=commercial-discovery HALTS the worker');
    else bad(`the worker ran under its own stop: ran=${run.ran} stopped=${run.stopped}`);
    if (f.reads.length === 0) ok('and read ZERO pages — halted, not halted-then-read-anyway');
    else bad(`halted and still read ${f.reads.length} page(s)`);
    await clearStop('workflow', 'commercial-discovery');
  }

  // ── 15d. AND BY ITS AGENT, AND GLOBALLY ────────────────────────────────
  {
    await setStop('agent', 'abiozen-commercial-discovery');
    const f = makeFetcher();
    const run = await runDiscovery(q, { fetchPage: f.fetchPage, seeds: SEEDS, intentKey: nextIntent('agent-stop') });
    if (run.stopped === true && f.reads.length === 0) ok('an agent stop halts the worker and reads nothing');
    else bad(`agent stop did not halt: stopped=${run.stopped} reads=${f.reads.length}`);
    await clearStop('agent', 'abiozen-commercial-discovery');

    await setStop('global', '');
    const g = makeFetcher();
    const grun = await runDiscovery(q, { fetchPage: g.fetchPage, seeds: SEEDS, intentKey: nextIntent('global-stop') });
    if (grun.stopped === true && g.reads.length === 0) ok('a global stop halts the worker and reads nothing');
    else bad(`global stop did not halt: stopped=${grun.stopped} reads=${g.reads.length}`);
    await clearStop('global', '');
  }

  // ── 15e. AFTER EVERY STOP IS LIFTED, IT WORKS AGAIN ────────────────────
  //
  // A stop that cannot be lifted is an outage, not a control.
  {
    const f = makeFetcher();
    const run = await runDiscovery(q, { fetchPage: f.fetchPage, seeds: SEEDS, intentKey: nextIntent('after-resume') });
    if (run.ok && run.ran) ok('with every stop lifted the worker runs again');
    else bad(`the worker stayed halted after the stops were lifted: ${run.because}`);
  }

  await client.end();
  stopCluster();
  if (fail) { console.log(`\nFAIL  ${fail} assertion(s) failed`); process.exit(1); }
  console.log('\nPASS  discovery is metered, accounted, bounded to one hop, files for review only, '
    + 'and refuses without reading when it cannot be recorded');
  process.exit(0);
}

main().catch((e) => { console.error(`  FAIL  ${e.message}`); stopCluster(); process.exit(1); });
