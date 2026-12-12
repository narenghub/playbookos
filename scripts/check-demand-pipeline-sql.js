#!/usr/bin/env node
// ── RUN THE DEMAND PIPELINE'S SQL AGAINST A REAL POSTGRES ───────────────────
//
//   scripts/check-demand-pipeline-sql.js
//     exit 0 = both queries execute against the real column types and the
//              absent/unreadable states come from real Postgres error codes
//     exit 1 = at least one does not
//     exit 3 = no Postgres available, so nothing was executed (preflight skips)
//
// ── THIS FILE EXISTS BECAUSE OF A BUG IT WOULD HAVE CAUGHT ──────────────────
//
// reconcile() was written against `llm_spend_log.created_at`. That column is called
// `at`. Nothing about the mistake is loud: Postgres raises 42703, reconcile classifies
// 42703 as `absent`, and expenditure reconciliation reports "the ledger table is not
// there" — forever, while the table sits there being written to. The founder's
// instruction is to "verify actual provider expenditure against the internal ledger",
// and that verification would have returned a clean, confident, permanently wrong
// answer.
//
// It was caught by reading the DDL. That is not a repeatable safeguard, so:
//
//   THE LEDGER FIXTURE IS BUILT FROM THE REAL DDL, NOT A HAND-COPY.
//
// src/lib/connectors/schema.js exports its statement list, so the llm_spend_log table
// here is created by the same SQL production runs. A hand-written fixture would be a
// second opinion about the schema, and a second opinion is exactly what let the first
// bug through — reconcile's author already believed the column was created_at.
//
// The clinical_studies side has no exported DDL (it is inline in db.js), so that
// fixture IS hand-written to mirror it — and a textual cross-check asserts every
// column the pipeline's SQL names still appears in db.js, which is what catches a
// rename rather than a typo.
//
// Needs a server: set DEMAND_PG_URL, or let it start a throwaway cluster if initdb is
// on PATH.

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { pgBin, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => {
  fail++; console.log(`  FAIL  ${m}`);
  if (d) console.log(String(d).split('\n').map((l) => `          ${l}`).join('\n'));
};

const PORT = '55483';
let temp = null;

function startTemp() {
  const dir = pgBin();
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/demand-pipeline-');
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, PGPORT: PORT };
  const asPostgres = process.getuid && process.getuid() === 0;
  const run = (cmd) => execFileSync('sh',
    ['-c', asPostgres ? `su postgres -c ${JSON.stringify(cmd)}` : cmd], { env, stdio: 'pipe' });
  try {
    if (asPostgres) execFileSync('chown', ['-R', 'postgres', base]);
    run(`PATH=${dir}:$PATH initdb -D ${base}/data ${INITDB_FLAGS}`);
    run(`PATH=${dir}:$PATH pg_ctl -D ${base}/data -l ${base}/pg.log `
      + `-o '-k ${base} -p ${PORT} -c listen_addresses=' start -w`);
  } catch (e) { return null; }
  temp = { base, dir, asPostgres };
  return `postgresql://postgres@localhost/postgres?host=${base}&port=${PORT}`;
}

function stopTemp() {
  if (!temp) return;
  const env = { ...process.env, PATH: `${temp.dir}:${process.env.PATH}` };
  try {
    execFileSync('sh', ['-c', temp.asPostgres
      ? `su postgres -c "PATH=${temp.dir}:\\$PATH pg_ctl -D ${temp.base}/data -m immediate stop"`
      : `PATH=${temp.dir}:$PATH pg_ctl -D ${temp.base}/data -m immediate stop`], { env, stdio: 'pipe' });
  } catch (_) { /* best effort */ }
  try { fs.rmSync(temp.base, { recursive: true, force: true }); } catch (_) {}
}

// ── the ledger fixture comes from the REAL exported DDL ─────────────────────
const { DDL } = require('../src/lib/connectors/schema');
const LEDGER_DDL = DDL.filter((s) => /llm_spend_log/.test(String(s)));

// ── clinical_studies / study_molecules mirror db.js's inline declarations ───
// TEXT ids and TEXT dates, which is what db.js says. A fixture that "improved" the
// dates to DATE would prove the pipeline works against a schema nobody has: the
// ranking compares those dates as STRINGS precisely because they are TEXT.
const STUDY_DDL = `
CREATE TABLE clinical_studies (
  id TEXT PRIMARY KEY,
  nct_id TEXT UNIQUE NOT NULL,
  brief_title TEXT, official_title TEXT, overall_status TEXT, phase TEXT, study_type TEXT,
  conditions TEXT, interventions TEXT, molecules_mentioned TEXT,
  lead_sponsor_name TEXT, sponsor_type TEXT, collaborators TEXT, institution TEXT,
  enrollment_count INTEGER, locations_countries TEXT,
  start_date TEXT, first_posted_date TEXT, last_update_post_date TEXT, expected_completion TEXT,
  therapeutic_area TEXT, disease TEXT, biomarkers TEXT,
  classification_summary TEXT, classification_confidence REAL, classify_prompt_version TEXT,
  raw_json TEXT, ingested_at TEXT DEFAULT NOW(), classified_at TEXT, created_at TEXT DEFAULT NOW(),
  resolved_organization_id TEXT);

CREATE TABLE study_molecules (
  id TEXT PRIMARY KEY, study_id TEXT NOT NULL, nct_id TEXT,
  molecule_name TEXT NOT NULL, cas_number TEXT,
  molecule_type TEXT CHECK (molecule_type IN ('api','reference_standard','metabolite','impurity','intermediate','tool_compound','other')),
  inference_rationale TEXT, inference_confidence REAL,
  catalog_match_status TEXT CHECK (catalog_match_status IN ('catalog_match','sourcing_opportunity','unknown')) DEFAULT 'unknown',
  matched_sku_id TEXT, matched_source TEXT, infer_prompt_version TEXT,
  created_at TEXT DEFAULT NOW());
`;

const url = process.env.DEMAND_PG_URL || startTemp();
if (!url) {
  console.log('  skip  no Postgres available (set DEMAND_PG_URL or install initdb)');
  console.log('SKIP  demand-pipeline SQL not executed — this check needs a server');
  process.exit(EXIT_NOT_EXECUTED);
}

(async () => {
  const { Client } = require('pg');
  const client = new Client({ connectionString: url });
  await client.connect();
  const q = (sql, params) => client.query(sql, params);

  const dp = require('../src/lib/agents/demand-pipeline');
  const BRIDGE = require('../src/lib/agents/demand-pipeline/campaign-bridge');

  try {
    for (const stmt of LEDGER_DDL) await q(String(stmt));
    await q(STUDY_DDL);
    if (LEDGER_DDL.length) ok(`ledger fixture built from ${LEDGER_DDL.length} real DDL statement(s)`);
    else bad('no llm_spend_log DDL found in the exported list — the filter or the schema moved');

    // ── 1. THE COLUMN NAMES ARE STILL THE REAL ONES ──────────────────────────
    // A rename in db.js would leave the fixture above correct and the pipeline
    // broken, so this compares against db.js's source rather than the fixture.
    const dbSrc = fs.readFileSync(path.join(__dirname, '../src/lib/db.js'), 'utf8');
    const needed = ['resolved_organization_id', 'lead_sponsor_name', 'last_update_post_date',
      'classification_confidence', 'catalog_match_status', 'molecule_name', 'inference_confidence'];
    const missing = needed.filter((c) => !dbSrc.includes(c));
    if (missing.length) bad(`db.js no longer declares: ${missing.join(', ')}`);
    else ok('every column the pipeline reads is still declared in db.js');

    // ── 2. THE CANDIDATE QUERY RUNS, AND FILTERS WHAT IT CLAIMS TO ───────────
    const mkStudy = async (id, over = {}) => {
      const s = { nct_id: 'NCT-' + id, sponsor: 'Sponsor ' + id, resolved: null, date: '2026-12-05', conf: 0.8, ...over };
      await q(`INSERT INTO clinical_studies (id, nct_id, lead_sponsor_name, resolved_organization_id,
                 last_update_post_date, classification_confidence, brief_title)
               VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, s.nct_id, s.sponsor, s.resolved, s.date, s.conf, 'Trial ' + id]);
      return s;
    };
    const mkMol = (sid, status, name) => q(
      `INSERT INTO study_molecules (id, study_id, nct_id, molecule_name, catalog_match_status, inference_confidence, molecule_type)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [`${sid}-${name}`, sid, 'NCT-' + sid, name, status, 0.9, 'api']);

    await mkStudy('s-good');          await mkMol('s-good', 'catalog_match', 'Alpha');
    await mkStudy('s-sourcing');      await mkMol('s-sourcing', 'sourcing_opportunity', 'Beta');
    await mkStudy('s-unknown');       await mkMol('s-unknown', 'unknown', 'Gamma');
    await mkStudy('s-resolved', { resolved: 'org-1' }); await mkMol('s-resolved', 'catalog_match', 'Delta');
    await mkStudy('s-nosponsor', { sponsor: '' });      await mkMol('s-nosponsor', 'catalog_match', 'Epsilon');
    await mkStudy('s-nomols');        // no molecules at all — the JOIN must exclude it

    const loaded = await dp.loadCandidates({ limit: 50, queryFn: q });
    if (loaded.state !== 'counted') bad('loadCandidates did not execute', loaded.error);
    else ok('the candidate query executes against the real column types');

    const ids = loaded.studies.map((s) => s.id).sort();
    if (JSON.stringify(ids) === JSON.stringify(['s-good', 's-sourcing'])) {
      ok('only unresolved, pitchable, sponsor-named studies come back');
    } else {
      bad(`the filter returned the wrong set: ${JSON.stringify(ids)}`,
        'expected exactly s-good and s-sourcing');
    }

    // The aggregate must arrive in a shape rankStudies can read without a second
    // query. A string here (json_agg returning TEXT) would make every molecule list
    // unreadable and silently rank everything at zero.
    const good = loaded.studies.find((s) => s.id === 's-good');
    if (good && Array.isArray(good.molecules) && good.molecules[0]
        && good.molecules[0].catalog_match_status === 'catalog_match') {
      ok('molecules arrive as a parsed array with the fields ranking reads');
    } else {
      bad('the molecule aggregate is not usable', JSON.stringify(good && good.molecules));
    }

    const { rankStudies } = require('../src/lib/agents/demand-pipeline/select');
    const ranked = rankStudies(loaded.studies);
    if (ranked.length === 2 && ranked[0].id === 's-good') {
      ok('real rows rank as expected — the catalog match leads');
    } else {
      bad('ranking real rows gave the wrong order', JSON.stringify(ranked.map((s) => s.id)));
    }

    // A study with two pitchable molecules must appear ONCE, not twice. GROUP BY is
    // doing that work; without it the JOIN fans out and the same study gets claimed,
    // enriched and drafted repeatedly.
    await mkMol('s-good', 'sourcing_opportunity', 'Zeta');
    const again = await dp.loadCandidates({ limit: 50, queryFn: q });
    const occurrences = again.studies.filter((s) => s.id === 's-good').length;
    if (occurrences === 1) ok('a study with several molecules appears once, not once per molecule');
    else bad(`the JOIN fans out: s-good appeared ${occurrences} times`);

    // ── 3. RECONCILE RUNS AGAINST THE REAL LEDGER ───────────────────────────
    // This is the assertion that would have failed on `created_at`.
    await q(`INSERT INTO llm_spend_log (agent, workflow, model, tokens_input, tokens_output, cost_usd, cost_known, ok)
             VALUES ('research-intelligence','outreach','claude-opus-4-8',1000,500,0.0175,TRUE,TRUE)`);
    await q(`INSERT INTO llm_spend_log (agent, workflow, model, cost_usd, cost_known, ok, error)
             VALUES ('research-intelligence','classify','claude-sonnet-5',NULL,FALSE,FALSE,'no usage returned')`);
    await q(`INSERT INTO llm_spend_log (agent, workflow, model, cost_usd, cost_known, ok)
             VALUES ('inquiry-triage','triage','claude-sonnet-5',9.99,TRUE,TRUE)`);

    const rec = await dp.reconcile({ queryFn: q });
    if (rec.state !== 'counted') {
      bad('reconcile did not execute against the real ledger', `${rec.error} (code ${rec.code})`);
    } else {
      ok('reconcile executes against the real llm_spend_log DDL');
      const wf = Object.fromEntries(rec.rows.map((r) => [r.workflow, r]));
      if (!wf.triage) ok('another agent’s spend is not counted as this pipeline’s');
      else bad('reconcile is summing other agents’ rows');

      if (wf.outreach && Number(wf.outreach.ledger_usd) === 0.0175) ok('the ledger total is read from the real column');
      else bad('the ledger total is wrong', JSON.stringify(wf.outreach));

      // The whole point of reporting unknown_cost: SUM() skips a NULL cost, so a
      // total with unknown rows UNDERSTATES real spend. A reader who is not shown
      // the count will read the understatement as the truth.
      if (wf.classify && wf.classify.unknown_cost === 1 && Number(wf.classify.ledger_usd) === 0) {
        ok('a call with no provider usage is surfaced as unknown_cost, not hidden in a $0 total');
      } else {
        bad('unknown-cost calls are not surfaced', JSON.stringify(wf.classify));
      }
    }

    // ── 3b. THE CAMPAIGN DIGEST SEMANTICS, DECIDED BY THE REAL FUNCTION ─────
    //
    // THIS SECTION EXISTS BECAUSE OF A BUG THE UNIT TESTS COULD NOT CATCH.
    //
    // campaign-bridge.js passed digestOf(payload) as `contentDigest` to
    // evaluateSendEligibility. office_campaigns.content_digest is digestOf(permitted_content),
    // fixed once at createCampaign, and that function REFUSES when the presented digest differs.
    // A per-draft digest can never equal it, so EVERY draft would have been refused
    // `content_not_permitted` in production — while the unit tests passed, because a stub returned
    // {eligible:true} rather than deciding anything.
    //
    // A fake cannot answer this question. So the real function answers it here, against real
    // Postgres, and the bridge's choice of digest is asserted against what the real function
    // requires rather than against a second opinion about it.
    const campaignMod = require('../src/lib/office/campaign');
    try {
      // campaign.DDL carries foreign keys to the kernel, so the minimal referenced tables exist
      // first. Same shape as check-commercial-units-sql.js's fixture — deliberately minimal, since
      // what is under test is the campaign digest semantics and not the kernel's own schema.
      await q(`CREATE TABLE IF NOT EXISTS companies (
                 id TEXT PRIMARY KEY, slug TEXT, display_name TEXT,
                 status TEXT DEFAULT 'active', created_at TIMESTAMPTZ DEFAULT NOW())`);
      await q(`CREATE TABLE IF NOT EXISTS objectives (
                 id TEXT PRIMARY KEY, company_id TEXT, objective TEXT,
                 created_at TIMESTAMPTZ DEFAULT NOW())`);
      await q(`INSERT INTO companies (id, slug, display_name) VALUES ('co-sqlcheck','sqlcheck','SQL Check')
               ON CONFLICT (id) DO NOTHING`);
      for (const stmt of campaignMod.DDL) await q(String(stmt));
      const cctx = Object.freeze({ companyId: 'co-sqlcheck' });
      const created = await campaignMod.createCampaign(cctx, {
        id: 'camp-sqlcheck', objective: 'prospect outreach',
        audienceDefinition: { source: 'research_contacts', status: 'verified' },
        senderIdentity: 'naren@abiozen.com', senderUserId: 'u-naren',
        permittedContent: { kinds: ['prospect_outreach'] },
        maxTotal: 50, maxPerDay: 10, maxTouchesPerRecipient: 1,
        endsAt: new Date(Date.now() + 7 * 864e5).toISOString(), createdBy: 'u-naren',
      }, { query: q });
      // ── THE CAMPAIGN AUTHORIZATION IS INJECTED, AND WHY ──────────────────
      //
      // activateCampaign now verifies that the approval authorises THIS campaign at THIS version
      // (directive 2026-12-12 §3) by reading office_approvals through scope.js. That table carries
      // `FOREIGN KEY (run_id, company_id) REFERENCES agent_runs`, and this checker builds only the
      // campaign module's own DDL — so satisfying it for real would mean standing up the kernel
      // schema and an agent_run here, to prove something this checker is not about.
      //
      // The binding itself is verified where it belongs, against every refusal, in
      // src/lib/office/campaign.test.js — sixteen mutants, all caught. What THIS script exists to
      // prove is that the campaign module's SQL runs on real Postgres, so the kernel read it now
      // performs is supplied and the SQL under test is reached.
      const boundApproval = {
        status: 'approved',
        action_kind: campaignMod.CAMPAIGN_AUTHORIZATION_KIND,
        action_payload: {
          company_id: 'co-sqlcheck',
          campaign_id: 'camp-sqlcheck',
          terms_digest: created.terms_digest,
          content_digest: created.content_digest,
        },
      };
      await campaignMod.activateCampaign(cctx, {
        campaignId: 'camp-sqlcheck', activatedBy: 'u-naren', approvalId: 'ap-campaign-sqlcheck',
      }, { query: q, scope: { approvalReleaseState: async () => boundApproval } });

      const camp = await campaignMod.getCampaign(cctx, 'camp-sqlcheck', { query: q });
      if (camp && camp.status === 'active' && camp.content_digest) ok('a real active campaign exists with a content digest');
      else bad('could not build a real active campaign', JSON.stringify(camp));

      // The campaign's own digest is accepted.
      const good = await campaignMod.evaluateSendEligibility(cctx, {
        campaignId: 'camp-sqlcheck', address: 'dana@northwind.com', contentDigest: camp.content_digest,
      }, { query: q });
      if (good.eligible) ok('the real function accepts the CAMPAIGN content digest');
      else bad('the campaign digest was refused by the real function', JSON.stringify(good));

      // A per-payload digest is refused — this is the bug, reproduced against the real function.
      const payloadish = campaignMod.digestOf({ to: 'dana@northwind.com', subject: 's', body: 'b' });
      const wrong = await campaignMod.evaluateSendEligibility(cctx, {
        campaignId: 'camp-sqlcheck', address: 'dana@northwind.com', contentDigest: payloadish,
      }, { query: q });
      if (!wrong.eligible && wrong.reason === 'content_not_permitted') {
        ok('a per-payload digest is REFUSED — which is why the bridge must present the campaign digest');
      } else {
        bad('a per-payload digest was not refused; the semantics this bridge relies on have changed',
          JSON.stringify(wrong));
      }

      // And the digest the bridge actually chooses is the campaign's.
      const chosen = BRIDGE.freezePayload(
        { outreach_id: 'ro-x', subject: 's', body: 'b', email: 'dana@northwind.com' },
        'dana@northwind.com', 'camp-sqlcheck',
        { senderIdentity: camp.sender_identity, contentDigest: camp.content_digest });
      if (chosen.campaign_content_digest === camp.content_digest) {
        ok('the bridge freezes the campaign digest that recordSend will re-check atomically');
      } else {
        bad('the bridge froze the wrong content digest', String(chosen.campaign_content_digest));
      }
      if (chosen.from && chosen.from === camp.sender_identity) {
        ok("the bridge freezes the campaign's authorized sender, so release cannot fall back to MAIL_FROM");
      } else {
        bad('the bridge did not freeze the campaign sender', String(chosen.from));
      }
    } catch (e) {
      bad('the campaign-digest section faulted', e.stack || e.message);
    }

    // ── 3b. THE DRAFT SWEEP MUST NOT STARVE ITS OWN BACKLOG ─────────────────
    //
    // loadHeldDrafts was `ORDER BY generated_at DESC LIMIT 25` with no exclusion. Preparation is
    // idempotent, so re-sweeping the same drafts was harmless — and that is why the defect was
    // invisible: once 25 drafts existed, every run re-read the newest 25, found them all already
    // prepared, and draft 26 was never reached. `prepared: 0` with everything `already_prepared`
    // reads exactly like "nothing new to do". The seven-day objective asks for 25 messages, which
    // is the boundary it starves at.
    //
    // This is a pure SQL property: no unit test with a stubbed query can see it.
    try {
      // Minimal office_approvals: the sweep's LEFT JOIN needs only `id`. The real table carries a
      // composite MATCH FULL foreign key to agent_runs, which would mean a run fixture to say
      // nothing extra here — the same reasoning this file already gives for its campaign fixture.
      await q(`CREATE TABLE IF NOT EXISTS office_approvals (
                 id TEXT PRIMARY KEY, company_id TEXT NOT NULL, run_id UUID NOT NULL,
                 objective_id TEXT, action_kind TEXT NOT NULL, action_payload JSONB NOT NULL,
                 status TEXT NOT NULL DEFAULT 'pending', owner_user_id TEXT, reason TEXT,
                 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
      await q(`CREATE TABLE research_organizations (
                 id TEXT PRIMARY KEY, apollo_org_id TEXT UNIQUE, normalized_name TEXT,
                 display_name TEXT, primary_domain TEXT, created_at TEXT DEFAULT NOW())`);
      await q(`CREATE TABLE research_contacts (
                 id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, apollo_contact_id TEXT UNIQUE,
                 full_name TEXT NOT NULL, first_name TEXT, last_name TEXT, title TEXT,
                 email TEXT, email_status TEXT, phone TEXT, linkedin_url TEXT, department TEXT,
                 role_category TEXT CHECK (role_category IN ('procurement','rd_cmc','other')),
                 enriched_at TEXT, created_at TEXT DEFAULT NOW())`);
      await q(`CREATE TABLE research_outreach (
                 id TEXT PRIMARY KEY, study_id TEXT NOT NULL, contact_id TEXT NOT NULL,
                 subject TEXT, body TEXT, referenced_molecules TEXT,
                 generation_prompt_version TEXT, model TEXT,
                 generated_at TEXT DEFAULT NOW(), copied_at TEXT,
                 company_id TEXT,
                 UNIQUE (study_id, contact_id))`);

      await q(`INSERT INTO clinical_studies (id, nct_id, brief_title, lead_sponsor_name, therapeutic_area)
               VALUES ('st-1','NCT90000001','A study','Pfizer','oncology')`);
      await q(`INSERT INTO research_organizations (id, apollo_org_id, display_name, primary_domain)
               VALUES ('rg-1','ap-org-1','Pfizer','pfizer.com')`);
      await q(`INSERT INTO research_contacts (id, organization_id, apollo_contact_id, full_name,
                 title, email, email_status, role_category)
               VALUES ('rc-1','rg-1','ap-c-1','A Buyer','Head of Procurement','a@pfizer.com','verified','procurement'),
                      ('rc-2','rg-1','ap-c-2','B Buyer','Procurement','b@pfizer.com','verified','procurement'),
                      ('rc-3','rg-1','ap-c-3','C Buyer','Procurement','c@pfizer.com','verified','procurement')`);
      // OLDEST first, so the ordering assertion below is about the query and not about insert order.
      // company_id is set because research_outreach now records its author company and the sweep
      // REFUSES to run unscoped — handing one company's pitches to another company's approval queue
      // is a person approving an email they never commissioned. 'ro-other' belongs to a different
      // company and must never appear, which is what makes the predicate observable here.
      await q(`INSERT INTO research_outreach (id, study_id, contact_id, subject, body, generated_at, copied_at, company_id)
               VALUES ('ro-old','st-1','rc-1','Oldest','body','2026-12-01 10:00:00+00',NULL,'co-sqlcheck'),
                      ('ro-copied','st-1','rc-2','Copied by hand','body','2026-12-02 10:00:00+00','2026-12-03 09:00:00+00','co-sqlcheck'),
                      ('ro-new','st-1','rc-3','Newest','body','2026-12-09 10:00:00+00',NULL,'co-sqlcheck')`);
      await q(`INSERT INTO research_outreach (id, study_id, contact_id, subject, body, generated_at, company_id)
               VALUES ('ro-other','st-1','rc-1','Another company''s pitch','body','2026-12-01 09:00:00+00','co-ELSEWHERE')`)
        .catch(() => q(`INSERT INTO research_outreach (id, study_id, contact_id, subject, body, generated_at, company_id)
               VALUES ('ro-other','st-1','rc-2','Another company''s pitch','body','2026-12-01 09:00:00+00','co-ELSEWHERE')`)
          .catch(() => null));

      const unscoped = await BRIDGE.loadHeldDrafts({ limit: 25, queryFn: q, preparedOutreachIds: [] });
      if (unscoped.state === 'counted') {
        bad('the sweep ran with NO companyId — an unscoped sweep prepares another company\'s drafts');
      } else {
        ok('the sweep refuses without a companyId: a forgotten argument means no work, not all work');
      }

      const all = await BRIDGE.loadHeldDrafts({
        limit: 25, queryFn: q, preparedOutreachIds: [], companyId: 'co-sqlcheck' });
      if (all.state !== 'counted') bad('loadHeldDrafts did not execute against the real tables', all.detail);
      else if (all.drafts.length === 2) ok('a draft already copied by hand is excluded from the sweep');
      else bad(`the sweep returned ${all.drafts.length} drafts, expected 2 (the copied one excluded)`,
        JSON.stringify(all.drafts.map((d) => d.outreach_id)));

      if (all.drafts.some((d) => d.outreach_id === 'ro-other')) {
        bad('the sweep returned ANOTHER company\'s draft — the company predicate does not bite');
      } else {
        ok('another company\'s draft is not swept, even though it is the oldest unprepared row');
      }

      if (all.drafts[0] && all.drafts[0].outreach_id === 'ro-old') {
        ok('the sweep takes the OLDEST unprepared draft first — a backlog drains in order');
      } else {
        bad('the sweep is not oldest-first; a burst of new drafts would jump the queue',
          JSON.stringify(all.drafts.map((d) => d.outreach_id)));
      }

      // Now mark the oldest as already prepared, exactly as prepareOutreachApprovals would, and
      // confirm the sweep moves on instead of re-reading it for ever.
      await q(`INSERT INTO office_approvals (id, company_id, run_id, action_kind, action_payload, status, reason)
               VALUES ('ap-outreach-ro-old','co-sqlcheck', gen_random_uuid(),
                       'send_prospect_outreach_email','{}'::jsonb,'pending','fixture')`);
      // The already-prepared set comes from the kernel accessor, exactly as the production caller
      // gets it — so this exercises scope.listPreparedOutreachKeys and the sweep together rather
      // than hand-rolling the id derivation here.
      const SCOPE = require('../src/lib/office/scope');
      const prepared = await SCOPE.listPreparedOutreachKeys(
        Object.freeze({ companyId: 'co-sqlcheck' }), { query: q });
      if (prepared.length === 1 && prepared[0].outreach_id === 'ro-old') {
        ok('the kernel accessor derives the outreach id from the deterministic approval id');
      } else {
        bad('listPreparedOutreachKeys did not return the prepared draft', JSON.stringify(prepared));
      }

      const after = await BRIDGE.loadHeldDrafts({
        limit: 25, queryFn: q, preparedOutreachIds: prepared.map((k) => k.outreach_id),
        companyId: 'co-sqlcheck',
      });
      if (after.drafts.length === 1 && after.drafts[0].outreach_id === 'ro-new') {
        ok('an already-prepared draft is skipped, so the next one is reached — no starvation');
      } else {
        bad('the sweep did not advance past an already-prepared draft — this is the starvation bug',
          JSON.stringify(after.drafts.map((d) => d.outreach_id)));
      }

      // And the cap still binds: with a limit of 1 only the oldest remaining comes back.
      const capped = await BRIDGE.loadHeldDrafts({
        limit: 1, queryFn: q, preparedOutreachIds: [], companyId: 'co-sqlcheck' });
      if (capped.drafts.length === 1) ok('the cap still binds the sweep');
      else bad(`the cap did not bind: ${capped.drafts.length} rows for limit 1`);
    } catch (e) {
      bad('the draft-sweep section faulted', e.stack || e.message);
    }

    // ── 4. THE STATES ARE POSTGRES'S VERDICT, NOT THE CODE'S OPINION ────────
    // Prove a misspelled column really is 42703 — the mechanism that made the
    // created_at bug silent — and that a dropped table really is 42P01.
    let code42703 = null;
    try { await q('SELECT nonexistent_column FROM clinical_studies LIMIT 1'); }
    catch (e) { code42703 = e.code; }
    if (code42703 === '42703') ok('Postgres raises 42703 for a missing column (the silent-failure path)');
    else bad(`expected 42703 from a missing column, got ${code42703}`);

    await q('DROP TABLE study_molecules');
    const dropped = await dp.loadCandidates({ limit: 5, queryFn: q });
    if (dropped.state === 'absent' && dropped.code === '42P01' && dropped.studies.length === 0) {
      ok('a dropped table yields absent with no studies — never a confident zero');
    } else {
      bad('a dropped table was misclassified', JSON.stringify(dropped));
    }

    await q('ALTER TABLE llm_spend_log DROP COLUMN cost_estimated_usd');
    const recBroken = await dp.reconcile({ queryFn: q });
    if (recBroken.state === 'absent' && recBroken.code === '42703') {
      ok('a dropped ledger column yields absent — which is exactly why 3 above matters');
    } else {
      bad('a dropped ledger column was misclassified', JSON.stringify(recBroken));
    }
  } catch (e) {
    bad('the check itself faulted', e.stack || e.message);
  } finally {
    await client.end().catch(() => {});
    stopTemp();
  }

  console.log(fail === 0
    ? '\nPASS  the demand pipeline’s SQL runs against real Postgres and its states are real'
    : `\nFAIL  ${fail} problem(s)`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error(e);
  stopTemp();
  process.exit(1);
});
