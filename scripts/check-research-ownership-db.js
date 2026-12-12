#!/usr/bin/env node
// ── RESEARCH PROSPECT OWNERSHIP, AGAINST A REAL POSTGRES ────────────────────
//
//   scripts/check-research-ownership-db.js
//     exit 0 = the ownership migration applies in the real order, isolates by company,
//              preserves what was there, and rolls back
//     exit 1 = it does not
//     exit 3 = no Postgres available, so nothing was executed (preflight treats this as a skip)
//
// ── WHY THIS FILE EXISTS ────────────────────────────────────────────────────
//
// The worklist used to withhold discovered prospects entirely, because research_organizations,
// research_contacts and research_outreach carried no company_id and showing them on a multi-tenant
// install would have been a cross-tenant leak. This check is what replaces that refusal with an
// actual boundary, so the refusal can be lifted on evidence rather than on confidence.
//
// THE ORDERING ASSERTION IS THE LOAD-BEARING ONE. src/lib/migrate-all.js runs the office schema
// BEFORE research intelligence phase 3, so an `ALTER TABLE research_outreach` inside migrateOffice
// raises 42P01 on a fresh database — and 42P01 is deliberately not in that migration's IGNORABLE
// set, so it does not degrade, it throws, and a required migration fails the deploy. The first
// assertion below runs the real migrateOffice against a cluster with NO research tables at all,
// which is the condition that breaks it and the condition ~20 other validator scripts run in.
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

const PORT = '55489';
let temp = null;

function startTemp() {
  const dir = pgBin();
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/research-own-');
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

// The research directory as src/lib/db.js actually declares it — TEXT timestamps and the global
// Apollo unique keys included. A fixture that "improved" those to TIMESTAMPTZ would prove the
// ownership read works against a schema nobody has, and the Apollo keys are the whole reason the
// directory stays global, so getting them wrong here would hide the point.
const RESEARCH_SCHEMA = `
CREATE TABLE clinical_studies (
  id TEXT PRIMARY KEY, nct_id TEXT UNIQUE NOT NULL, brief_title TEXT,
  lead_sponsor_name TEXT, molecules_mentioned TEXT,
  resolved_organization_id TEXT, ingested_at TEXT DEFAULT NOW());

CREATE TABLE research_organizations (
  id TEXT PRIMARY KEY, apollo_org_id TEXT UNIQUE, normalized_name TEXT, display_name TEXT,
  primary_domain TEXT, created_at TEXT DEFAULT NOW(), last_enriched_at TEXT);

CREATE TABLE research_contacts (
  id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, apollo_contact_id TEXT UNIQUE,
  full_name TEXT NOT NULL, first_name TEXT, last_name TEXT, title TEXT,
  email TEXT, email_status TEXT, phone TEXT, linkedin_url TEXT, department TEXT,
  role_category TEXT CHECK (role_category IN ('procurement','rd_cmc','other')),
  enriched_at TEXT, created_at TEXT DEFAULT NOW());

CREATE TABLE research_outreach (
  id TEXT PRIMARY KEY, study_id TEXT NOT NULL, contact_id TEXT NOT NULL,
  subject TEXT, body TEXT, referenced_molecules TEXT, generation_prompt_version TEXT,
  model TEXT, generated_at TEXT DEFAULT NOW(), copied_at TEXT,
  UNIQUE (study_id, contact_id));
`;

// The ownership half that db.js adds to research_outreach, verbatim in effect. Kept as its own
// constant so the rollback assertion can undo exactly this and nothing else.
const OUTREACH_OWNERSHIP = `
ALTER TABLE research_outreach ADD COLUMN IF NOT EXISTS company_id TEXT;
CREATE INDEX IF NOT EXISTS idx_rout_company ON research_outreach (company_id);
`;

const url = process.env.RESEARCH_OWN_PG_URL || startTemp();
if (!url) {
  console.log('  skip  no Postgres available (set RESEARCH_OWN_PG_URL or install initdb)');
  console.log('SKIP  research ownership not executed — this check needs a server');
  process.exit(EXIT_NOT_EXECUTED);
}

(async () => {
  const { Client } = require('pg');
  const client = new Client({ connectionString: url });
  await client.connect();
  const q = (sql, params) => client.query(sql, params);
  const deps = { query: q };   // scope.js reads deps.query, not deps.queryFn

  const { migrateRuns } = require('../src/lib/runs');
  const { migrateOffice } = require('../src/lib/office/schema');
  const { resolveCompanyContext } = require('../src/lib/office/context');
  const SCOPE = require('../src/lib/office/scope');

  // A company context cannot be fabricated — assertContext refuses anything that is not the frozen
  // object resolveCompanyContext returns, and that resolves a company from an agent RUN. So the
  // fixture has to build a real objective and a real run per company, exactly as the isolation
  // checker does. Handing in `{ companyId }` is what the K1 ruling exists to make impossible.
  let A = null;
  let B = null;

  try {
    // ══ 1. MIGRATION ORDER — THE CONDITION THAT BREAKS IT ═══════════════════
    console.log('\n1. Migration order\n');

    const before = (await q(
      `SELECT COUNT(*)::int AS n FROM information_schema.tables
        WHERE table_schema='public' AND table_name LIKE 'research_%'`
    )).rows[0].n;
    if (before !== 0) bad(`fixture is not clean — ${before} research_* tables already exist`);
    else ok('starting from a cluster with no research tables at all');

    // migrateRuns first because migrateOffice ALTERs agent_runs — it has always had that
    // prerequisite, which is the same ordering discipline the research column now follows.
    await migrateRuns(q);
    try {
      await migrateOffice(q);
      ok('migrateOffice applies with NO research tables present (the 42P01 hazard is gone)');
    } catch (e) {
      bad('migrateOffice threw without research tables — the ordering hazard is live', e.message);
    }

    await q(RESEARCH_SCHEMA);
    await q(OUTREACH_OWNERSHIP);
    ok('research phase-3 fixture + the ownership column apply after it, in migrate-all order');

    try {
      await migrateRuns(q);
      await migrateOffice(q);
      await q(OUTREACH_OWNERSHIP);
      ok('both halves are idempotent — they run on every boot');
    } catch (e) {
      bad('re-running the migration failed; it runs on every boot', e.message);
    }

    const cols = (await q(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema='public' AND table_name='research_prospects' ORDER BY column_name`
    )).rows.map((r) => r.column_name);
    for (const c of ['company_id', 'contact_id', 'organization_id', 'ownership_basis', 'established_by', 'released_at']) {
      if (!cols.includes(c)) bad(`research_prospects is missing ${c}`);
    }
    if (cols.includes('company_id')) ok(`research_prospects exists with ${cols.length} columns`);

    // ══ 2. FIXTURE — TWO COMPANIES, A SHARED DIRECTORY ══════════════════════
    console.log('\n2. Fixture\n');

    const crypto = require('crypto');
    await q(`INSERT INTO companies (id, slug, display_name) VALUES
               ('co-A','a','Company A'), ('co-B','b','Company B')`);
    for (const [oid, co] of [['obj-A', 'co-A'], ['obj-B', 'co-B']]) {
      await q(
        `INSERT INTO objectives (id, company_id, objective, priority, autonomy_tier, approval_policy, status, created_by)
         VALUES ($1,$2,'fixture objective','P1','bounded','all_consequential','active','check')`,
        [oid, co]
      );
    }
    const runs = {};
    for (const [co, oid] of [['co-A', 'obj-A'], ['co-B', 'obj-B']]) {
      const runId = crypto.randomUUID();
      await q(
        `INSERT INTO agent_runs (run_id, root_run_id, trigger, product, state, objective_id, company_id)
         VALUES ($1,$1,'check','internal','CREATED',$2,$3)`,
        [runId, oid, co]
      );
      runs[co] = runId;
    }
    A = await resolveCompanyContext({ runId: runs['co-A'] }, { query: q });
    B = await resolveCompanyContext({ runId: runs['co-B'] }, { query: q });
    if (A.companyId !== 'co-A' || B.companyId !== 'co-B') bad('context resolved the wrong company');
    else ok('each company context is resolved from its own agent run, not handed in');
    await q(`INSERT INTO research_organizations (id, apollo_org_id, display_name, primary_domain)
             VALUES ('org-1','ap-1','Pfizer','pfizer.com')`);
    await q(`INSERT INTO clinical_studies (id, nct_id, brief_title, molecules_mentioned)
             VALUES ('st-1','NCT111','A phase 2 study','["molecule-x"]')`);
    await q(`INSERT INTO research_contacts
               (id, organization_id, apollo_contact_id, full_name, title, email, email_status, role_category)
             VALUES
               ('ct-1','org-1','ap-c1','Dana Reyes','Head of Procurement','dana@pfizer.com','verified','procurement'),
               ('ct-2','org-1','ap-c2','Sam Okoro','CMC Lead','sam@pfizer.com','verified','rd_cmc'),
               ('ct-3','org-1','ap-c3','Unowned Person','Buyer','nobody@pfizer.com','unverified','procurement')`);
    ok('one global organisation, one study, three contacts, two companies');

    // ══ 3. OWNERSHIP AND ISOLATION ══════════════════════════════════════════
    console.log('\n3. Ownership and isolation\n');

    const c1 = await SCOPE.claimProspect(A, {
      contactId: 'ct-1', organizationId: 'org-1', studyId: 'st-1',
      ownershipBasis: 'discovery_run', establishedBy: 'demand-pipeline',
    }, deps);
    if (!c1.claimed) bad('company A could not claim its own discovered contact');
    else ok('company A claims ct-1 from a discovery run');

    const again = await SCOPE.claimProspect(A, {
      contactId: 'ct-1', organizationId: 'org-1',
      ownershipBasis: 'discovery_run', establishedBy: 'demand-pipeline',
    }, deps);
    if (again.claimed) bad('a second claim on the same live prospect inserted a duplicate');
    else ok('claiming an already-live prospect is a no-op, so a re-run needs no pre-check');

    await SCOPE.claimProspect(B, {
      contactId: 'ct-2', organizationId: 'org-1',
      ownershipBasis: 'discovery_run', establishedBy: 'demand-pipeline',
    }, deps);

    // Each company drafts to its own contact. Both rows exist; neither may read the other's.
    await q(`INSERT INTO research_outreach (id, study_id, contact_id, subject, body, company_id)
             VALUES ('ro-A','st-1','ct-1','A pitch to Dana','body A','co-A')`);
    await q(`INSERT INTO research_outreach (id, study_id, contact_id, subject, body, company_id)
             VALUES ('ro-B','st-1','ct-2','B pitch to Sam','body B','co-B')`);
    // AND A DRAFT BY COMPANY B TO COMPANY A'S OWN CONTACT, on a different study.
    //
    // Without this row the isolation assertion below passes even with the LATERAL's company
    // predicate deleted, because no other company's draft points at ct-1 — mutation testing found
    // exactly that: the assertion read as a tenancy check and measured nothing. This is the row
    // that makes it bite. It is a legitimate shape: both companies may work the same person.
    await q(`INSERT INTO clinical_studies (id, nct_id, brief_title) VALUES ('st-x','NCT999','Shared study')`);
    await q(`INSERT INTO research_outreach (id, study_id, contact_id, subject, body, company_id, generated_at)
             VALUES ('ro-B-on-A','st-x','ct-1','B pitch to DANA','body B','co-B','2031-01-01 00:00:00+00')`);

    const aRows = await SCOPE.listOwnedProspects(A, {}, deps);
    const bRows = await SCOPE.listOwnedProspects(B, {}, deps);

    if (aRows.length !== 1 || aRows[0].contact_id !== 'ct-1') {
      bad(`company A should see exactly ct-1, saw ${JSON.stringify(aRows.map((r) => r.contact_id))}`);
    } else ok('company A sees only the contact it owns');

    if (bRows.length !== 1 || bRows[0].contact_id !== 'ct-2') {
      bad(`company B should see exactly ct-2, saw ${JSON.stringify(bRows.map((r) => r.contact_id))}`);
    } else ok('company B sees only the contact it owns');

    // ro-B-on-A is NEWER than ro-A and points at the same contact, so a join missing the company
    // predicate would show company B's words to company A — and would win on recency.
    if (aRows[0] && aRows[0].outreach_subject !== 'A pitch to Dana') {
      bad(`company A read the wrong draft: ${aRows[0].outreach_subject}`);
    } else ok('the draft join carries the company predicate, so pitch content does not cross');

    if (aRows[0] && aRows[0].organization_name !== 'Pfizer') {
      bad('the global directory did not join through');
    } else ok('the shared directory (organisation, study, molecules) is readable by both');

    if (aRows[0] && aRows[0].email !== 'dana@pfizer.com') bad('contact detail did not join through');
    else ok('the owned contact’s enriched email is visible to its owner');

    // ══ 4. QUARANTINE BY CONSTRUCTION ═══════════════════════════════════════
    console.log('\n4. Quarantine\n');

    const allOwned = [...aRows, ...bRows].map((r) => r.contact_id);
    if (allOwned.includes('ct-3')) bad('an unowned contact appeared in a company read');
    else ok('ct-3 is owned by nobody and appears in NEITHER company’s prospects');

    const unowned = await SCOPE.listUnownedContacts({}, deps);
    const unownedIds = unowned.map((r) => r.contact_id);
    if (!unownedIds.includes('ct-3')) bad('the founder resolution queue does not list the unowned contact');
    else ok('the founder resolution queue lists it, so quarantine is visible rather than silent');
    if (unownedIds.includes('ct-1') || unownedIds.includes('ct-2')) {
      bad(`the queue lists contacts that ARE owned: ${JSON.stringify(unownedIds)}`);
    } else ok('the queue excludes every owned contact — absence of a row IS the quarantine');

    // ══ 5. THE BASIS CANNOT BE INVENTED OR OMITTED ══════════════════════════
    console.log('\n5. Provenance is structural\n');

    let threw = null;
    try {
      await SCOPE.claimProspect(A, {
        contactId: 'ct-3', organizationId: 'org-1', ownershipBasis: 'discovery_run',
      }, deps);
    } catch (e) { threw = e.message; }
    // THE MESSAGE IS ASSERTED, NOT JUST THE THROW. established_by is NOT NULL, so the database
    // refuses this anyway — meaning a test that only checks "something threw" passes with the JS
    // guard deleted, which is what mutation testing showed. Pinning the message is what makes the
    // early, legible refusal load-bearing rather than decorative.
    if (!threw) bad('a prospect was claimed with no establishing actor');
    else if (!/requires establishedBy/.test(threw)) {
      bad(`refused, but by the database rather than the guard: ${threw}`);
    } else ok(`a claim with no establishedBy is refused by the guard (${threw})`);

    threw = null;
    try {
      await SCOPE.claimProspect(A, {
        contactId: 'ct-3', organizationId: 'org-1',
        ownershipBasis: 'because_i_said_so', establishedBy: 'me',
      }, deps);
    } catch (e) { threw = e.code || e.message; }
    if (threw !== '23514') bad(`an invented ownership_basis was accepted (got ${threw})`);
    else ok('the database refuses an ownership_basis outside the CHECK (23514)');

    const basis = (await q(`SELECT ownership_basis FROM research_prospects WHERE contact_id='ct-1'`)).rows[0];
    if (!basis || basis.ownership_basis !== 'discovery_run') bad('the basis was not recorded');
    else ok('every live prospect records how its ownership was established');

    // ── THE BACKFILL'S OWN VERIFICATION ────────────────────────────────────
    //
    // countProspectsByBasis is what the backfill asserts against INSIDE its transaction, and its
    // `others` count is the half that matters: with one company it is trivially zero, so it is the
    // first thing to rot silently. Exercised here against a database that really does hold another
    // company's row, which is the only condition under which it can be wrong.
    const bf = await SCOPE.backfillProspectOwnership({
      companyId: 'co-A',
      rows: [{ contactId: 'ct-3', organizationId: 'org-1' }],
      establishedBy: 'check-research-ownership-db.js',
    }, deps);
    if (bf.claimed !== 1) bad(`the backfill entry point claimed ${bf.claimed}, expected 1`);
    else ok('the backfill entry point claims an unowned contact with basis backfill_sole_company');

    const tally = await SCOPE.countProspectsByBasis(
      { companyId: 'co-A', basis: 'backfill_sole_company' }, deps);
    if (tally.mine !== 1) bad(`the backfill tally counted ${tally.mine} of its own rows, expected 1`);
    else ok('the tally counts the backfill\'s own rows');
    // EXACTLY ONE, not "at least one". co-B owns ct-2 and nothing else; co-A owns two rows at this
    // point, so a tally that counted its OWN rows instead would say 2 and a `>= 1` assertion would
    // wave it through — which is what mutation testing caught.
    if (tally.others !== 1) {
      bad(`the tally reports ${tally.others} rows belonging to other companies; co-B owns exactly 1`);
    } else ok('the tally notices exactly the 1 row belonging to another company');

    // Put ct-3 back to unowned so the quarantine assertions above stay true for later sections.
    await SCOPE.releaseProspect(A, { contactId: 'ct-3', releasedBy: 'check' }, deps);

    // ══ 6. ONE ROW PER PROSPECT, NOT ONE PER DRAFT ══════════════════════════
    console.log('\n6. The LATERAL join\n');

    await q(`INSERT INTO clinical_studies (id, nct_id, brief_title) VALUES ('st-2','NCT222','Second study')`);
    await q(`INSERT INTO research_outreach (id, study_id, contact_id, subject, body, company_id, generated_at)
             VALUES ('ro-A2','st-2','ct-1','Newer pitch to Dana','body A2','co-A','2030-01-01 00:00:00+00')`);
    const aTwo = await SCOPE.listOwnedProspects(A, {}, deps);
    if (aTwo.length !== 1) bad(`two drafts produced ${aTwo.length} prospect rows — a count of prospects would count drafts`);
    else ok('a contact with two drafts still appears once');
    if (aTwo[0] && aTwo[0].outreach_subject !== 'Newer pitch to Dana') {
      bad(`the newest draft was not the one shown: ${aTwo[0].outreach_subject}`);
    } else ok('the draft shown is the most recent one');

    const n = await SCOPE.countOwnedDrafts(A, deps);
    if (n !== 2) bad(`company A should hold 2 drafts, counted ${n}`);
    else ok('the draft count a replenish decision reads is company-scoped (2 of 3 rows)');

    // ══ 7. RELEASE IS SOFT ══════════════════════════════════════════════════
    console.log('\n7. Release\n');

    const rel = await SCOPE.releaseProspect(A, { contactId: 'ct-1', releasedBy: 'naren@abiozen.com' }, deps);
    if (!rel.released) bad('releasing an owned prospect did nothing');
    else ok('company A releases ct-1');

    const afterRelease = await SCOPE.listOwnedProspects(A, {}, deps);
    if (afterRelease.some((r) => r.contact_id === 'ct-1')) bad('a released prospect is still inventory');
    else ok('a released prospect leaves the company’s list');

    const hist = (await q(
      `SELECT released_by FROM research_prospects WHERE company_id='co-A' AND contact_id='ct-1'`
    )).rows;
    if (hist.length !== 1 || hist[0].released_by !== 'naren@abiozen.com') {
      bad('release deleted the row instead of recording who released it');
    } else ok('the row survives with released_by — who worked a contact before is kept');

    const reclaim = await SCOPE.claimProspect(A, {
      contactId: 'ct-1', organizationId: 'org-1',
      ownershipBasis: 'founder_assigned', establishedBy: 'naren@abiozen.com',
    }, deps);
    if (!reclaim.claimed) bad('a released prospect could not be re-acquired — the partial index is wrong');
    else ok('a released prospect can be re-acquired (the unique index is partial for this reason)');

    const q7 = await SCOPE.listUnownedContacts({}, deps);
    if (q7.map((r) => r.contact_id).includes('ct-1')) bad('a re-acquired prospect still reads as unowned');
    else ok('after re-acquisition it leaves the resolution queue again');

    // ══ 8. PRESERVATION AND ROLLBACK ════════════════════════════════════════
    console.log('\n8. Preservation and rollback\n');

    const legacyBefore = (await q(`SELECT COUNT(*)::int AS n FROM research_contacts`)).rows[0].n;

    // A draft that predates ownership keeps NULL and must read as nobody's.
    await q(`INSERT INTO research_outreach (id, study_id, contact_id, subject, body)
             VALUES ('ro-legacy','st-2','ct-2','Legacy draft','old body')`);
    // B authored ro-B and ro-B-on-A. ro-legacy carries NULL and must not be counted as B's — the
    // number to beat is 2, not 3.
    const bDrafts = await SCOPE.countOwnedDrafts(B, deps);
    if (bDrafts !== 2) bad(`a NULL-company draft was counted as company B's (got ${bDrafts}, expected 2)`);
    else ok('a pre-ownership draft reads as owned by nobody, never as ours');

    // The legacy constraint still bites — it is the dedup key both live writers rely on.
    let dup = null;
    try {
      await q(`INSERT INTO research_outreach (id, study_id, contact_id, subject, body, company_id)
               VALUES ('ro-dup','st-1','ct-1','dup','dup','co-A')`);
    } catch (e) { dup = e.code; }
    if (dup !== '23505') bad(`UNIQUE (study_id, contact_id) no longer enforces (got ${dup})`);
    else ok('the legacy unique still enforces, so both writers’ ON CONFLICT targets still resolve');

    await q(`DROP TABLE research_prospects`);
    await q(`DROP INDEX IF EXISTS idx_rout_company`);
    await q(`ALTER TABLE research_outreach DROP COLUMN company_id`);
    ok('rollback: the table drops and the column drops');

    const legacyAfter = (await q(`SELECT COUNT(*)::int AS n FROM research_contacts`)).rows[0].n;
    if (legacyAfter !== legacyBefore) bad(`rollback changed the directory: ${legacyBefore} → ${legacyAfter}`);
    else ok(`the directory is untouched by the rollback (${legacyAfter} contacts)`);

    const outreachLeft = (await q(`SELECT COUNT(*)::int AS n FROM research_outreach`)).rows[0].n;
    if (outreachLeft !== 5) bad(`rollback lost drafts: expected 5, found ${outreachLeft}`);
    else ok('every draft survives the rollback — only the ownership column is gone');

    let stillDup = null;
    try {
      await q(`INSERT INTO research_outreach (id, study_id, contact_id, subject, body)
               VALUES ('ro-dup2','st-1','ct-1','dup','dup')`);
    } catch (e) { stillDup = e.code; }
    if (stillDup !== '23505') bad('after rollback the original dedup key no longer enforces');
    else ok('after rollback the pre-migration behaviour is exactly what is left');

    // ══ 9. THE WORKFORCE DIRECTORY AND AUTOMATIC ASSIGNMENT ════════════════
    //
    // The directory and the assignment rule are unit-tested and mutation-covered, but the rule's
    // inputs come from real columns — a TIMESTAMPTZ for leave, INTEGER hours, a comma-separated
    // category list — and the workload comes from a GROUP BY over live assignments. None of that is
    // observable through a stub.
    console.log('\n9. Workforce directory and automatic assignment\n');

    const { autoAssign } = require('../src/lib/office/auto-assign');

    // office_exceptions.run_id is NOT NULL, so the caller owns run attribution. This mirrors what
    // commercial-manager.assignWork does: open a run, open the exception under it, finish the run.
    const mkEscalate = () => async ({ id, reason, source, severity, slaHours }) => {
      const runId = crypto.randomUUID();
      await q(`INSERT INTO agent_runs (run_id, root_run_id, trigger, product, state, objective_id, company_id)
               VALUES ($1,$1,'check','internal','CREATED','obj-A','co-A')`, [runId]);
      await SCOPE.openException(Object.freeze({ companyId: 'co-A', objectiveId: 'obj-A', runId }),
        { id, runId, source, reason, severity, slaHours }, deps);
    };

    const empty = await autoAssign(A, {
      worklist: { items: [{ id: 'it-1', category: 'qualified_lead' }] },
      actor: 'check', now: new Date('2026-12-11T15:00:00Z'), escalate: mkEscalate(), deps,
    });
    if (empty.assigned.length !== 0) bad('an empty directory assigned somebody');
    else ok('an empty directory assigns nobody');
    if (!empty.exceptions.some((e) => e.state === 'opened')) {
      bad('an empty directory did not escalate', JSON.stringify(empty.exceptions));
    } else ok('an empty directory opens a real unassigned-work exception row');
    const exRow = (await q(
      `SELECT id, severity, status, reason FROM office_exceptions WHERE source = 'office/auto-assign'`
    )).rows[0];
    if (!exRow) bad('no exception row reached the database');
    else if (!/directory is empty/.test(exRow.reason)) bad('the exception does not name the cause', exRow.reason);
    else ok(`the exception is on the queue and names the cause (${exRow.severity}, ${exRow.status})`);

    // A second pass the same day must not duplicate it — openException is a plain INSERT.
    const again2 = await autoAssign(A, {
      worklist: { items: [{ id: 'it-1', category: 'qualified_lead' }] },
      actor: 'check', now: new Date('2026-12-11T18:00:00Z'), escalate: mkEscalate(), deps,
    });
    if (!again2.exceptions.some((e) => e.state === 'already_open')) {
      bad('a second pass the same day did not recognise the existing escalation',
        JSON.stringify(again2.exceptions));
    } else ok('a second pass the same day recognises the escalation instead of failing on 23505');

    // Now two real members, with real column types.
    // No `users` insert: office_workforce.user_id is TEXT with no foreign key, deliberately — a
    // person is a row in `users` (src/lib/db.js) and this directory says what they do for one
    // company, but the office schema does not own that table and must not require it to exist.
    await SCOPE.upsertWorkforceMember(A, {
      userId: 'u-raj', displayName: 'Raj', eligibleCategories: 'qualified_lead',
      timezone: 'America/Chicago', workStartHour: 9, workEndHour: 17, maxOpenItems: 1,
      upsertedBy: 'check',
    }, deps);
    await SCOPE.upsertWorkforceMember(A, {
      userId: 'u-navya', displayName: 'Navya', eligibleCategories: 'qualified_lead',
      timezone: 'Asia/Kolkata', workStartHour: 9, workEndHour: 17, upsertedBy: 'check',
    }, deps);
    const dir = await SCOPE.listWorkforce(A, {}, deps);
    if (dir.length !== 2) bad(`the directory holds ${dir.length} members, expected 2`);
    else ok('two members with real hours, zones and caps are recorded');

    // 15:00 UTC is 09:00 Chicago (Raj is working) and 20:30 Kolkata (Navya is not).
    const atNine = new Date('2026-12-11T15:00:00Z');
    const one = await autoAssign(A, {
      worklist: { items: [{ id: 'it-A', category: 'qualified_lead' }] }, actor: 'check', now: atNine, deps,
    });
    if (one.assigned.length !== 1 || one.assigned[0].owner !== 'u-raj') {
      bad('the member inside their recorded local hours was not chosen', JSON.stringify(one));
    } else ok('the member whose LOCAL working hours contain this instant is chosen');

    // Raj's cap is 1 and he now holds one, so the next item has nobody — Navya is still off shift.
    const two = await autoAssign(A, {
      worklist: { items: [{ id: 'it-B', category: 'qualified_lead' }] }, actor: 'check', now: atNine, deps,
    });
    if (two.assigned.length !== 0) bad('the capacity cap did not bind against a real GROUP BY workload');
    else ok('the cap binds against workload counted from live assignments, not a stored number');

    // THE TWO RECORDED WINDOWS DO NOT OVERLAP, which is why the hand-off needs a change rather
    // than a different instant: Chicago 09–17 is 15:00–23:00 UTC and Kolkata 09–17 is 03:30–11:30
    // UTC. A first draft of this section asserted Navya was "still inside her window" at 17:30 IST
    // — she is not; `hour < work_end_hour` makes 17:00 the end. Widening her window to UTC hours is
    // the honest way to have both eligible at one instant.
    await SCOPE.upsertWorkforceMember(A, {
      userId: 'u-navya', displayName: 'Navya', eligibleCategories: 'qualified_lead',
      timezone: 'UTC', workStartHour: 9, workEndHour: 17, upsertedBy: 'check',
    }, deps);
    const atEvening = atNine;
    const three = await autoAssign(A, {
      worklist: { items: [{ id: 'it-C', category: 'qualified_lead' }] }, actor: 'check', now: atEvening, deps,
    });
    if (three.assigned.length !== 1 || three.assigned[0].owner !== 'u-navya') {
      bad('the second member was not chosen when the first was at capacity', JSON.stringify(three));
    } else ok('with the first at capacity the work goes to the other eligible member');

    const assignedRows = (await q(
      `SELECT item_key, owner_user_id, assigned_by, note FROM office_assignments
        WHERE company_id = 'co-A' AND released_at IS NULL ORDER BY item_key`
    )).rows;
    if (assignedRows.length !== 2) bad(`expected 2 live assignments, found ${assignedRows.length}`);
    else if (assignedRows.some((r) => r.assigned_by !== 'check')) bad('the assigner was not recorded');
    else if (!assignedRows.every((r) => /^automatic:/.test(r.note || ''))) {
      bad('an automatic assignment does not say it was automatic');
    } else ok('each assignment records its owner, its assigner and that it was automatic');

    // Leave removes somebody, on a real TIMESTAMPTZ.
    await SCOPE.upsertWorkforceMember(A, {
      userId: 'u-navya', eligibleCategories: 'qualified_lead', timezone: 'UTC',
      workStartHour: 9, workEndHour: 17, unavailableUntil: '2026-12-20T00:00:00Z',
      unavailableReason: 'annual leave', upsertedBy: 'check',
    }, deps);
    const onLeave = await autoAssign(A, {
      worklist: { items: [{ id: 'it-D', category: 'qualified_lead' }] }, actor: 'check', now: atEvening, deps,
    });
    if (onLeave.assigned.length !== 0) bad('a member on recorded leave was still given work');
    else ok('recorded leave removes a member, read back from a real timestamptz');

    // And the boundary: company B's directory is its own.
    const bDir = await SCOPE.listWorkforce(B, {}, deps);
    if (bDir.length !== 0) bad(`company B sees ${bDir.length} of company A's directory members`);
    else ok('the directory is company-scoped — B sees none of A\'s people');

    // ══ 10. THE REAL assignWork, END TO END ════════════════════════════════
    //
    // Everything above exercises autoAssign with a callback this file supplies. That is NOT the
    // production path: commercial-manager.assignWork builds the worklist, opens a run, opens the
    // exception under it and finishes the run. Two bugs lived in exactly that gap — a wrong module
    // path and a factory called as a module, each of which would have thrown the first time an
    // escalation fired — and a static require-graph check is what caught them, not a test. So the
    // real function runs here, against real rows.
    console.log('\n10. commercial-manager.assignWork against real rows\n');

    const CM = require('../src/lib/office/commercial-manager');

    // Retire the directory so every item is unassignable and the escalation path is forced.
    await q(`UPDATE office_workforce SET active = FALSE WHERE company_id = 'co-A'`);
    const runsBefore = (await q(`SELECT COUNT(*)::int AS n FROM agent_runs`)).rows[0].n;

    const aw = await CM.assignWork(A, { now: new Date('2026-12-13T15:00:00Z'), deps });
    if (!aw || aw.state === 'unreadable') {
      bad('assignWork could not build the worklist', aw && aw.detail);
    } else ok(`assignWork ran: ${aw.considered} item(s) considered, ${aw.assigned} assigned, `
      + `${aw.unassignable} unassignable, ${aw.exceptions_opened} exception(s) opened`);

    if (aw && aw.considered > 0 && aw.exceptions_opened !== 1) {
      bad(`the real escalation path did not open exactly one exception (opened ${aw.exceptions_opened})`,
        JSON.stringify(aw));
    } else if (aw && aw.considered > 0) {
      ok('the real escalation path opened the exception — the require fix is exercised, not inferred');
    } else {
      bad('no worklist items were considered, so the escalation path was not reached',
        JSON.stringify(aw));
    }

    const exRows = (await q(
      `SELECT id, run_id, status FROM office_exceptions
        WHERE company_id = 'co-A' AND source = 'office/auto-assign' AND id LIKE '%2026-12-13'`
    )).rows;
    if (exRows.length !== 1) bad(`expected 1 exception row for that day, found ${exRows.length}`);
    else if (!exRows[0].run_id) bad('the exception carries no run_id, which the column forbids');
    else ok('the exception row carries the run it was attributed to');

    // THE RUN MUST BE TERMINAL. A non-terminal run is what the recovery sweep treats as hung, and
    // it would block the next escalation through the active-run index.
    const runsAfter = (await q(`SELECT COUNT(*)::int AS n FROM agent_runs`)).rows[0].n;
    if (runsAfter !== runsBefore + 1) {
      bad(`expected exactly one new run, got ${runsAfter - runsBefore}`);
    } else ok('exactly one run was opened for the escalation');

    const runState = (await q(
      `SELECT state FROM agent_runs WHERE run_id = $1`, [exRows[0] && exRows[0].run_id]
    )).rows[0];
    if (!runState) bad('the run named by the exception does not exist');
    else if (['CREATED', 'RUNNING'].includes(runState.state)) {
      bad(`the escalation run was left non-terminal (${runState.state}) — the recovery sweep `
        + 'treats that as hung and the next escalation would be blocked');
    } else ok(`the escalation run is terminal (${runState.state})`);

    // And on the happy path nothing is spent: no directory member, no items → no run at all.
    const runsBefore2 = (await q(`SELECT COUNT(*)::int AS n FROM agent_runs`)).rows[0].n;
    await CM.assignWork(A, { now: new Date('2026-12-13T16:00:00Z'), deps });
    const runsAfter2 = (await q(`SELECT COUNT(*)::int AS n FROM agent_runs`)).rows[0].n;
    if (runsAfter2 !== runsBefore2) {
      bad(`a second pass the same day opened ${runsAfter2 - runsBefore2} further run(s); the `
        + 'escalation is already on the queue so it should open none');
    } else ok('a second pass the same day opens no further run — the ledger stays free of noise');

    // ══ 11. ACKNOWLEDGEMENT, COMPLETION, ATTENTION, PERFORMANCE ════════════
    //
    // Five accessors whose SQL uses interval arithmetic, FILTER clauses and PERCENTILE_CONT — none
    // of which a stub can execute. The median in particular comes back from node-postgres as a
    // STRING, which is the sort of thing that silently concatenates downstream.
    console.log('\n11. Assignment lifecycle and performance\n');

    // co-A already holds live assignments from section 9 (it-A, it-C). Give one a past due date and
    // one a future one, so overdue and not-overdue are both real rows rather than contrived.
    await q(`UPDATE office_assignments SET due_at = NOW() - INTERVAL '2 hours'
              WHERE company_id='co-A' AND item_key='it-A'`);
    await q(`UPDATE office_assignments SET due_at = NOW() + INTERVAL '2 days'
              WHERE company_id='co-A' AND item_key='it-C'`);

    const ackMiss = await SCOPE.acknowledgeAssignment(A, { itemKey: 'no-such-item', acknowledgedBy: 'u-raj' }, deps);
    if (ackMiss.acknowledged) bad('acknowledging an item with no assignment reported success');
    else ok('acknowledging an unassigned item is a refusal, not a silent success');

    const ack1 = await SCOPE.acknowledgeAssignment(A, { itemKey: 'it-A', acknowledgedBy: 'u-raj' }, deps);
    if (!ack1.acknowledged) bad('an assigned item could not be acknowledged');
    else ok('an employee can acknowledge their own assigned item');

    const firstAck = (await q(
      `SELECT acknowledged_at FROM office_assignments WHERE company_id='co-A' AND item_key='it-A'`
    )).rows[0].acknowledged_at;
    const ack2 = await SCOPE.acknowledgeAssignment(A, { itemKey: 'it-A', acknowledgedBy: 'u-raj' }, deps);
    const secondAck = (await q(
      `SELECT acknowledged_at FROM office_assignments WHERE company_id='co-A' AND item_key='it-A'`
    )).rows[0].acknowledged_at;
    if (ack2.acknowledged) bad('a second acknowledgement reported as new');
    else if (String(firstAck) !== String(secondAck)) {
      bad('a second acknowledgement overwrote WHEN they first saw it — the only evidence of how '
        + 'long it sat unlooked-at');
    } else ok('acknowledging twice keeps the first time — the evidence is not erased');

    // Completion of an item never acknowledged must still record acknowledgement.
    const done = await SCOPE.completeAssignment(A, { itemKey: 'it-C', completedBy: 'u-navya',
      note: 'spoke to them, quoted' }, deps);
    if (!done.completed) bad('an assigned item could not be completed');
    else ok('an employee can complete their own assigned item');
    const cRow = (await q(
      `SELECT acknowledged_at, acknowledged_by, completed_by, completion_note
         FROM office_assignments WHERE company_id='co-A' AND item_key='it-C'`
    )).rows[0];
    if (!cRow.acknowledged_at) bad('completing without acknowledging left acknowledged_at null');
    else ok('completing something never ticked as seen records the acknowledgement too');
    if (cRow.completion_note !== 'spoke to them, quoted') bad('the completion note was not kept');
    else ok('the completion note is kept with who completed it');

    const doneTwice = await SCOPE.completeAssignment(A, { itemKey: 'it-C', completedBy: 'u-raj' }, deps);
    if (doneTwice.completed) bad('an already-completed item was completed again, overwriting who did it');
    else ok('completing twice is a refusal — who did it is not overwritten');

    // Ownership must NOT be released by completion, or automatic assignment hands finished work to
    // somebody else on the next shift.
    const stillOwned = (await q(
      `SELECT released_at FROM office_assignments WHERE company_id='co-A' AND item_key='it-C'`
    )).rows[0];
    if (stillOwned.released_at) bad('completion released ownership — the next shift would reassign it');
    else ok('completion keeps ownership, so finished work is not handed to somebody else');

    const mine = await SCOPE.listAssignmentsForOwner(A, { ownerUserId: 'u-navya' }, deps);
    if (mine.some((r) => r.item_key === 'it-C')) {
      bad('a completed item is still on the employee\'s live list');
    } else ok('a completed item leaves the employee\'s live list');
    const mineAll = await SCOPE.listAssignmentsForOwner(A, { ownerUserId: 'u-navya', includeCompleted: true }, deps);
    if (!mineAll.some((r) => r.item_key === 'it-C')) bad('includeCompleted did not include it');
    else ok('includeCompleted shows it, for a record of what they did');

    const rajList = await SCOPE.listAssignmentsForOwner(A, { ownerUserId: 'u-raj' }, deps);
    if (rajList.some((r) => r.owner_user_id !== 'u-raj')) {
      bad('one employee\'s list contains another employee\'s work');
    } else ok('an employee\'s list contains only their own work');

    const attention = await SCOPE.listAssignmentAttention(A, { staleHours: 24 }, deps);
    const overdueRow = attention.find((r) => r.item_key === 'it-A');
    if (!overdueRow) bad('a past-due incomplete assignment is not reported as needing attention');
    else if (overdueRow.overdue !== true) bad(`it-A is past due but overdue=${overdueRow.overdue}`);
    else ok('a past-due incomplete assignment is reported as overdue');
    if (attention.some((r) => r.item_key === 'it-C')) {
      bad('a COMPLETED assignment is reported as needing attention');
    } else ok('a completed assignment is never reported as needing attention');

    // Unacknowledged is a SEPARATE condition from overdue — a fresh assignment with no due date
    // should not appear, and an old unacknowledged one should.
    await q(`INSERT INTO office_assignments (id, company_id, item_key, category, owner_user_id, assigned_by, assigned_at)
             VALUES ('asg-stale','co-A','it-STALE','qualified_lead','u-raj','check', NOW() - INTERVAL '3 days')`);
    await q(`INSERT INTO office_assignments (id, company_id, item_key, category, owner_user_id, assigned_by)
             VALUES ('asg-fresh','co-A','it-FRESH','qualified_lead','u-raj','check')`);
    const attention2 = await SCOPE.listAssignmentAttention(A, { staleHours: 24 }, deps);
    const stale = attention2.find((r) => r.item_key === 'it-STALE');
    if (!stale || stale.unacknowledged !== true) {
      bad('a 3-day-old unacknowledged assignment with no due date is not flagged');
    } else ok('an old unacknowledged assignment is flagged even with no due date');
    if (attention2.some((r) => r.item_key === 'it-FRESH')) {
      bad('a fresh unacknowledged assignment is already flagged — every new item would alarm');
    } else ok('a fresh assignment is not flagged — the staleness window is real');

    const perf = await SCOPE.assignmentPerformance(A, { sinceDays: 30 }, deps);
    const navya = perf.find((r) => r.owner_user_id === 'u-navya');
    const raj = perf.find((r) => r.owner_user_id === 'u-raj');
    if (!navya || !raj) bad(`performance is missing an employee: ${JSON.stringify(perf.map((p) => p.owner_user_id))}`);
    else ok(`performance reports both employees (${perf.length} rows)`);
    if (navya && navya.completed !== 1) bad(`navya completed 1, reported ${navya.completed}`);
    else ok('completed counts are per employee');
    if (raj && raj.overdue_now !== 1) bad(`raj has 1 overdue, reported ${raj.overdue_now}`);
    else ok('overdue-now is counted per employee');
    // THE TYPE, not just the value: node-postgres returns NUMERIC as a string, and a median that
    // arrives as '0.5' concatenates instead of adding the first time anything averages it.
    if (navya && navya.median_hours_to_complete !== null
        && typeof navya.median_hours_to_complete !== 'number') {
      bad(`the median came back as ${typeof navya.median_hours_to_complete}, not a number`);
    } else ok('the median is a number, not the string node-postgres actually returns');
    if (raj && raj.median_hours_to_complete !== null) {
      bad('a median completion time was reported for somebody who has completed nothing');
    } else ok('no completion median is invented for somebody who has completed nothing');

    // ── THE OWNER CONSTRAINT IS THE AUTHORIZATION ──────────────────────────
    //
    // A non-admin employee gets `ownerUserId` passed, so the UPDATE can only match a row that
    // already names them. The check that matters is the NEGATIVE one: somebody else's item must not
    // move, and a forgotten predicate would make this pass silently.
    await q(`INSERT INTO office_assignments (id, company_id, item_key, category, owner_user_id, assigned_by)
             VALUES ('asg-navya2','co-A','it-NAVYA','qualified_lead','u-navya','check')`);
    const wrongPerson = await SCOPE.acknowledgeAssignment(A,
      { itemKey: 'it-NAVYA', acknowledgedBy: 'u-raj', ownerUserId: 'u-raj' }, deps);
    if (wrongPerson.acknowledged) {
      bad('one employee acknowledged ANOTHER employee\'s item while constrained to their own');
    } else ok('constrained to their own rows, an employee cannot touch somebody else\'s item');
    const untouched = (await q(
      `SELECT acknowledged_at FROM office_assignments WHERE item_key='it-NAVYA'`
    )).rows[0];
    if (untouched.acknowledged_at) bad('the other employee\'s row was modified anyway');
    else ok('the row is unchanged — zero rows updated IS the refusal');

    const rightPerson = await SCOPE.acknowledgeAssignment(A,
      { itemKey: 'it-NAVYA', acknowledgedBy: 'u-navya', ownerUserId: 'u-navya' }, deps);
    if (!rightPerson.acknowledged) bad('the owner could not acknowledge their own item');
    else ok('the owner can acknowledge their own item');

    const wrongComplete = await SCOPE.completeAssignment(A,
      { itemKey: 'it-NAVYA', completedBy: 'u-raj', ownerUserId: 'u-raj' }, deps);
    if (wrongComplete.completed) bad('one employee COMPLETED another employee\'s item');
    else ok('completion is constrained the same way');

    // An admin passes no constraint and may act on behalf of anybody — which is why the constraint
    // is the caller's decision rather than hard-coded here.
    const asAdmin = await SCOPE.completeAssignment(A,
      { itemKey: 'it-NAVYA', completedBy: 'naren@abiozen.com' }, deps);
    if (!asAdmin.completed) bad('an unconstrained caller could not complete on behalf of somebody');
    else ok('an unconstrained caller (admin) may complete on behalf of an employee');

    const perfB = await SCOPE.assignmentPerformance(B, {}, deps);
    if (perfB.length !== 0) bad(`company B sees ${perfB.length} of company A's performance rows`);
    else ok('performance is company-scoped');

    // ══ 12. §2: THE EMPLOYEE SURFACE, PROVED AT THE DATABASE ═══════════════
    //
    // "Validate authorization at the database and API boundaries, not merely through UI
    // visibility." The route tests read the predicates; these assertions move real rows and check
    // that the ones that must not move did not. A revoked membership, another person's assignment
    // and another person's appointment are each attempted here on purpose.
    console.log('\n12. The employee surface: membership, progress, own appointments\n');

    // it-NAVYA was completed above by the admin, so progress on it must now be refused. A fresh
    // live assignment is needed to prove the owner predicate on progress.
    await SCOPE.assignWorklistItem(A, { itemKey: 'it-PROG', category: 'qualified_lead',
      ownerUserId: 'u-navya', assignedBy: 'naren@abiozen.com' }, deps);
    const progRow = (await q(
      `SELECT id FROM office_assignments WHERE item_key='it-PROG' AND released_at IS NULL`)).rows[0];

    const progWrong = await SCOPE.recordAssignmentProgress(A,
      { assignmentId: progRow.id, note: 'I am not the owner', by: 'u-raj', ownerUserId: 'u-raj' }, deps);
    if (progWrong) bad('one employee recorded progress on ANOTHER employee\'s assignment');
    else ok('progress is owner-constrained: a non-owner updates zero rows');
    const stillBlank = (await q(
      `SELECT progress_note, acknowledged_at FROM office_assignments WHERE id=$1`, [progRow.id])).rows[0];
    if (stillBlank.progress_note || stillBlank.acknowledged_at) {
      bad('the non-owner\'s attempt modified the row anyway');
    } else ok('the row is untouched — not merely the response');

    const progRight = await SCOPE.recordAssignmentProgress(A,
      { assignmentId: progRow.id, note: 'supplier quote requested, awaiting reply',
        by: 'u-navya', ownerUserId: 'u-navya' }, deps);
    if (!progRight) bad('the owner could not record progress on their own assignment');
    else ok('the owner can record progress on their own assignment');
    if (!progRight.acknowledged_at) {
      bad('progress did not imply acknowledgement — a worked item would still read as unseen');
    } else ok('recording progress acknowledges it: you cannot be working on something unseen');

    // Completed work cannot acquire progress afterwards, or a completion could be quietly
    // reinterpreted after the fact.
    await SCOPE.completeAssignment(A, { itemKey: 'it-PROG', completedBy: 'u-navya',
      ownerUserId: 'u-navya' }, deps);
    const progAfter = await SCOPE.recordAssignmentProgress(A,
      { assignmentId: progRow.id, note: 'actually not finished', by: 'u-navya', ownerUserId: 'u-navya' }, deps);
    if (progAfter) bad('progress was recorded on a COMPLETED assignment');
    else ok('a completed assignment refuses progress');

    // ── membership, and what revocation actually does ──────────────────────
    // Section 9 deactivated every member of company A to prove the no-eligible-employee exception
    // and did not put them back. Restored here EXPLICITLY rather than assumed: a membership test
    // that inherits whichever active flag an earlier section happened to leave is measuring the
    // previous test, which is how this section first reported a working employee as revoked.
    await q(`UPDATE office_workforce SET active = TRUE WHERE company_id = 'co-A'`);
    // Raj needs a live assignment of his own, or "the colleague's item" below is an item nobody
    // holds and the isolation assertion would pass without proving anything.
    await SCOPE.assignWorklistItem(A, { itemKey: 'it-RAJ', category: 'quotation',
      ownerUserId: 'u-raj', assignedBy: 'naren@abiozen.com' }, deps);

    const navyaMember = await SCOPE.activeWorkforceMember(A, 'u-navya', deps);
    if (!navyaMember || navyaMember.revoked) bad('an active member did not read as active');
    else ok('an active member reads as active');

    const stranger = await SCOPE.activeWorkforceMember(A, 'u-nobody', deps);
    if (stranger !== null) bad('a person who is not in the directory read as a member');
    else ok('a non-member reads as absent, which is distinguishable from revoked');

    await q(`UPDATE office_workforce SET active = false WHERE company_id='co-A' AND user_id='u-navya'`);
    const revoked = await SCOPE.activeWorkforceMember(A, 'u-navya', deps);
    if (!revoked || revoked.revoked !== true) {
      bad('a revoked member did not read as revoked — revocation would not take effect');
    } else ok('a revoked member reads as revoked, with the row still returned so the API can say which');
    await q(`UPDATE office_workforce SET active = true WHERE company_id='co-A' AND user_id='u-navya'`);

    const crossCompany = await SCOPE.activeWorkforceMember(B, 'u-navya', deps);
    if (crossCompany !== null) bad('company A\'s employee read as a member of company B');
    else ok('membership is company-scoped');

    // ── own appointments only ─────────────────────────────────────────────
    await SCOPE.scheduleAppointment(A, { id: 'apt-navya', subject: 'Navya call',
      scheduledAt: new Date(Date.now() + 86400000).toISOString(), ownerUserId: 'u-navya',
      relatedItemKey: 'it-PROG', createdBy: 'naren@abiozen.com' }, deps);
    await SCOPE.scheduleAppointment(A, { id: 'apt-raj', subject: 'Raj call',
      scheduledAt: new Date(Date.now() + 86400000).toISOString(), ownerUserId: 'u-raj',
      relatedItemKey: 'it-RAJ', createdBy: 'naren@abiozen.com' }, deps);
    const navyaAppts = await SCOPE.listAppointmentsForOwner(A, { ownerUserId: 'u-navya' }, deps);
    if (navyaAppts.length !== 1 || navyaAppts[0].id !== 'apt-navya') {
      bad(`an employee saw ${navyaAppts.length} appointment(s); exactly their own was expected`);
    } else ok('an employee sees their own appointment and not a colleague\'s');
    const wholeBook = await SCOPE.listOpenAppointments(A, {}, deps);
    if (wholeBook.length <= navyaAppts.length) {
      bad('the company book is no larger than one employee\'s, so this proves no narrowing');
    } else ok(`the company book holds ${wholeBook.length} — the owner-scoped read is a real narrowing`);

    // ── acting on an item you do not hold ─────────────────────────────────
    const ownsOwn = await SCOPE.ownsLiveAssignment(A, { ownerUserId: 'u-raj', itemKey: 'it-RAJ' }, deps);
    const ownsOther = await SCOPE.ownsLiveAssignment(A, { ownerUserId: 'u-navya', itemKey: 'it-RAJ' }, deps);
    if (!ownsOwn) bad('an employee did not hold their own live assignment');
    else if (ownsOther) bad('an employee read as holding a colleague\'s assignment');
    else ok('holding an item is answered per person, so an appointment cannot be attached to somebody else\'s work');

  } catch (e) {
    bad('check aborted', e.stack || e.message);
  } finally {
    try { await client.end(); } catch (_) {}
    stopTemp();
  }

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}  research prospect ownership`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error(e);
  stopTemp();
  process.exit(1);
});
