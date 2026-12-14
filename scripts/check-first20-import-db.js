#!/usr/bin/env node
// ── THE FIRST-20 IMPORT: PERSISTENCE AND IDEMPOTENCY, AGAINST REAL POSTGRES ──
//
//   node scripts/check-first20-import-db.js;  echo $?
//
// Owner directive 2026-12-13 item 2: "Verify persistence and idempotency."
//
// Idempotency is the kind of claim that cannot be made from source. An upsert LOOKS idempotent;
// whether it is depends on whether a unique constraint actually covers the rows being written — and
// for the drafts it depends on a PARTIAL index, because the table's own UNIQUE (study_id,
// contact_id) stops constraining anything once study_id may be NULL. So this runs the real import
// twice on a real database and compares row counts, rather than reading the SQL and believing it.
//
// Exit 0 = every assertion passed. Exit 3 = could not execute (no Postgres binaries), which is NOT
// a pass. Exit 1 = a real failure.

'use strict';

const { pgBinCandidates, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');
const { execFileSync } = require('child_process');
const fs = require('fs');

const PGPORT = 55435;
let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { console.log(`  FAIL  ${m}`); fail += 1; };

let temp = null;
function startCluster() {
  const dir = pgBinCandidates()[0];
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/prpa-first20-');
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

async function main() {
  const base = startCluster();
  if (!base) {
    console.log('  --    no Postgres binaries here; this check did NOT execute');
    process.exit(EXIT_NOT_EXECUTED);
  }

  const url = `postgresql://postgres@localhost/postgres?host=${base}&port=${PGPORT}&sslmode=disable`;
  process.env.DATABASE_URL = url;
  process.env.MIGRATION_DATABASE_URL = url;
  // initDB refuses to create a schema with no admin account. These are synthetic values for a
  // disposable cluster that is destroyed at the end of this run — not credentials, and never a real
  // account. The same shape the Cloud Office acceptance uses.
  process.env.ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'first20-check@localhost.invalid';
  process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || `REPLACE_ME-disposable-${Math.random().toString(36).slice(2)}`;
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'REPLACE_ME-first20-import-check-only';

  const { Client } = require('pg');
  const client = new Client({ connectionString: url });
  await client.connect();
  const q = (sql, params) => client.query(sql, params);

  // The real schema, the real chain.
  // runAll takes the query function first, then options. Several steps use their own pool built
  // from DATABASE_URL at require time, which is why that is set above the requires.
  const { runAll } = require('../src/lib/migrate-all');
  // seeds: false, matching scripts/release-migrate.js. With seeds on, the chain creates a
  // research organisation and contact of its own, and the first run then reports 13 created of 14
  // while the table holds 14 — a discrepancy that reads as a bug in the import and is not one.
  const res = await runAll(q, { seeds: false, log: () => {} });
  if (res && res.ok) ok(`the full migration chain applies to an empty database (${(res.steps || []).length} steps)`);
  else { bad(`migration chain failed: ${JSON.stringify((res && res.failed) || res)}`); }

  const DATASET = require('../src/lib/research/first20-dataset');
  const { importFirst20 } = require('../src/lib/research/first20-import');

  // The migration seeds already create the Abiozen company, so there is no state in which it is
  // absent — which is why the earlier "refuses with no company" assertion was testing nothing.
  const co = await q(`SELECT id, display_name FROM companies WHERE slug = 'abiozen'`);
  if (co.rows.length === 1) ok(`the seeded company is present: ${co.rows[0].display_name}`);
  else bad(`expected exactly one seeded abiozen company, found ${co.rows.length}`);
  const companyId = co.rows[0].id;

  // ── IT WILL NOT ACCEPT A COMPANY FROM ITS CALLER ─────────────────────────
  //
  // The structural guard in src/lib/office/context.js: company context comes from the authorized
  // execution context and nothing else. A plain { companyId } must be refused even though it names
  // the correct company, because accepting it would be the hole that design closes.
  try {
    await importFirst20({ ctx: { companyId }, query: q });
    bad('the import accepted a hand-built { companyId } — company context must come from a run');
  } catch (e) {
    if (/frozen|context/i.test(e.message)) ok('a hand-built company context is REFUSED, even naming the right company');
    else bad(`refused for the wrong reason: ${e.message}`);
  }

  // Context the legitimate way: an objective, then a run that derives the company from it.
  // objectives is (objective, priority, autonomy_tier, approval_policy, status, created_by) — no
  // `title` column, and tier/policy are NOT NULL with their own CHECK constraints.
  await q(`INSERT INTO objectives
             (id, company_id, objective, priority, autonomy_tier, approval_policy, status, created_by)
           VALUES ('ob-first20', $1, 'First-20 institutional outreach pilot', 'P1', 'supervised',
                   'all_consequential', 'active', 'check')
           ON CONFLICT (id) DO NOTHING`, [companyId]);
  const run = await require('../src/lib/office/run').beginObjectiveRun({
    objectiveId: 'ob-first20',
    trigger: 'founder_action',
    triggerDetail: 'first20 import check',
    workflow: 'first20-import',
    agent: 'first20-import',
  });
  // beginObjectiveRun answers { duplicate, runId, rootRunId, context: {...} } — the frozen
  // context is under `context`, not `ctx`.
  const ctx = run && run.context;
  if (ctx && ctx.companyId === companyId) ok('beginObjectiveRun derives the company from the stored objective');
  else bad(`run did not yield a company context: ${JSON.stringify(run).slice(0, 200)}`);

  // ── FIRST RUN: PERSISTENCE ───────────────────────────────────────────────
  const pre = {
    orgs: (await q(`SELECT COUNT(*)::int n FROM research_organizations`)).rows[0].n,
    contacts: (await q(`SELECT COUNT(*)::int n FROM research_contacts`)).rows[0].n,
  };
  if (pre.orgs || pre.contacts) {
    const who = await q(`SELECT display_name, primary_domain FROM research_organizations LIMIT 3`);
    console.log(`  --    pre-existing rows before import: ${pre.orgs} org(s), ${pre.contacts} contact(s) — ${who.rows.map((r) => r.display_name || r.primary_domain).join(', ')}`);
  }
  const first = await importFirst20({ ctx, query: q });
  const expectOrgs = DATASET.ORGS.length;
  const expectContacts = DATASET.seedableContacts().length;
  const expectDrafts = DATASET.sendable().length;

  if (first.organizations.created === expectOrgs) ok(`first run creates all ${expectOrgs} organizations`);
  else bad(`expected ${expectOrgs} organizations created, got ${first.organizations.created}`);

  if (first.contacts.created === expectContacts) ok(`first run creates all ${expectContacts} contacts`);
  else bad(`expected ${expectContacts} contacts created, got ${first.contacts.created}`);

  if (first.drafts.created === expectDrafts) ok(`first run creates all ${expectDrafts} drafts`);
  else bad(`expected ${expectDrafts} drafts created, got ${first.drafts.created}`);

  if (first.prospects.claimed === expectContacts) ok(`first run claims ${expectContacts} prospect ownership rows`);
  else bad(`expected ${expectContacts} prospects claimed, got ${first.prospects.claimed}`);

  // The rows are really there, counted from the tables rather than from the return value.
  const rowCount = async (t) => (await q(`SELECT COUNT(*)::int n FROM ${t}`)).rows[0].n;
  const after1 = {
    orgs: await rowCount('research_organizations'),
    contacts: await rowCount('research_contacts'),
    drafts: await rowCount('research_outreach'),
    prospects: await rowCount('research_prospects'),
  };
  if (after1.orgs === expectOrgs && after1.contacts === expectContacts
      && after1.drafts === expectDrafts && after1.prospects === expectContacts) {
    ok(`the tables hold ${after1.orgs} orgs, ${after1.contacts} contacts, ${after1.drafts} drafts, ${after1.prospects} prospects`);
  } else bad(`table counts wrong after first run: ${JSON.stringify(after1)}`);

  // ── SECOND RUN: IDEMPOTENCY ──────────────────────────────────────────────
  const second = await importFirst20({ ctx, query: q });
  const createdAgain = second.organizations.created + second.contacts.created
    + second.drafts.created + second.prospects.claimed;
  if (createdAgain === 0) ok('second run creates NOTHING — zero orgs, contacts, drafts and claims');
  else bad(`second run created ${createdAgain} row(s): ${JSON.stringify(second)}`);

  const after2 = {
    orgs: await rowCount('research_organizations'),
    contacts: await rowCount('research_contacts'),
    drafts: await rowCount('research_outreach'),
    prospects: await rowCount('research_prospects'),
  };
  if (JSON.stringify(after1) === JSON.stringify(after2)) ok('row counts are identical after the second run');
  else bad(`counts drifted: ${JSON.stringify(after1)} then ${JSON.stringify(after2)}`);

  // ── NEGATIVE CONTROL FOR IDEMPOTENCY ─────────────────────────────────────
  //
  // Drop the partial index and import again. If the drafts duplicate, the index is what was holding
  // them; if they do not, the previous assertion proved nothing about it.
  // My first version of this control expected the drafts to DUPLICATE without the index. They do
  // not, and the real behaviour is a stronger guarantee: the index is the ON CONFLICT target, so
  // without it Postgres refuses the statement outright (42P10, "no unique or exclusion constraint
  // matching the ON CONFLICT specification") rather than writing a second draft. The import fails
  // loudly instead of silently duplicating — which is the better of the two failure modes, and not
  // what I assumed.
  await q(`DROP INDEX uq_research_outreach_contact_no_study`);
  let refusedWithoutIndex = false;
  try { await importFirst20({ ctx, query: q }); } catch (e) {
    refusedWithoutIndex = /no unique or exclusion constraint|42P10/i.test(e.message);
  }
  if (refusedWithoutIndex) ok('negative control: without the partial index the import REFUSES (42P10) rather than duplicating — the index is the ON CONFLICT target');
  else bad('negative control failed: the import neither refused nor duplicated without the index');
  for (const sql of require('../src/lib/research/non-study-outreach').DDL) await q(sql);
  const restored = await importFirst20({ ctx, query: q });
  if (restored.drafts.created === 0 && restored.drafts.existing === expectDrafts) ok('with the index restored the import is idempotent again');
  else bad(`after restoring the index: ${JSON.stringify(restored.drafts)}`);

  // ── WHAT WAS WRITTEN, AND WHAT WAS NOT ───────────────────────────────────
  const nulls = (await q(`SELECT COUNT(*)::int n FROM research_outreach WHERE study_id IS NOT NULL`)).rows[0].n;
  if (nulls === 0) ok('every draft carries study_id NULL — no clinical study was invented');
  else bad(`${nulls} draft(s) carry a study_id`);

  const studies = (await q(`SELECT COUNT(*)::int n FROM clinical_studies`)).rows[0].n;
  if (studies === 0) ok('clinical_studies is still empty — nothing fabricated to satisfy a foreign key');
  else bad(`${studies} clinical study row(s) appeared`);

  // Held organisations: research kept, no contact, no draft.
  const heldKeys = DATASET.heldOrgs().map((o) => o.name);
  const held = await q(
    `SELECT display_name FROM research_organizations WHERE display_name = ANY($1)`, [heldKeys],
  );
  if (held.rows.length === heldKeys.length) ok(`all ${heldKeys.length} held organisations are stored, so the research is not lost`);
  else bad(`expected ${heldKeys.length} held organisations, found ${held.rows.length}`);

  const heldContacts = await q(
    `SELECT COUNT(*)::int n FROM research_contacts c
       JOIN research_organizations o ON o.id = c.organization_id
      WHERE o.display_name = ANY($1)`, [heldKeys],
  );
  if (heldContacts.rows[0].n === 0) ok('no held organisation has a seeded contact — a decoded address is never written as published');
  else bad(`${heldContacts.rows[0].n} contact(s) seeded for held organisations`);

  // Provenance actually landed.
  const prov = await q(
    `SELECT resolution_metadata FROM research_organizations WHERE primary_domain = 'umassmed.edu'`,
  );
  const meta = JSON.parse(prov.rows[0].resolution_metadata || '{}');
  if (meta.source_url && meta.read_on && meta.commercial_relevance && Array.isArray(meta.contacts)) {
    ok('provenance is stored: source URL, read date, relevance and per-contact address origin');
  } else bad(`provenance incomplete: ${JSON.stringify(meta).slice(0, 160)}`);

  // Nothing was sent. research_outreach is a manual-copy surface; copied_at is how a send would show.
  const copied = (await q(`SELECT COUNT(*)::int n FROM research_outreach WHERE copied_at IS NOT NULL`)).rows[0].n;
  if (copied === 0) ok('no draft is marked copied or sent — the communication HOLD is untouched');
  else bad(`${copied} draft(s) marked copied`);

  // ── THE CAMPAIGN ARITHMETIC ──────────────────────────────────────────────
  // At most the cap. This read `===`, which held only while the dataset said two touches (10 × 2 = 20);
  // the founder's one-touch rule (2026-12-13 §4) makes it 10 × 1, which is inside the cap, not over it.
  if (expectDrafts * DATASET.CAMPAIGN.maxTouchesPerRecipient <= DATASET.CAMPAIGN.maxTotal) {
    ok(`${expectDrafts} recipients × ${DATASET.CAMPAIGN.maxTouchesPerRecipient} touch(es) = ${expectDrafts * DATASET.CAMPAIGN.maxTouchesPerRecipient}, within the authorized cap of ${DATASET.CAMPAIGN.maxTotal}`);
  } else bad(`campaign arithmetic exceeds the cap: ${expectDrafts} × ${DATASET.CAMPAIGN.maxTouchesPerRecipient} vs ${DATASET.CAMPAIGN.maxTotal}`);

  await client.end();
  stopCluster();

  if (fail) { console.log(`\nFAIL  ${fail} assertion(s) failed`); process.exit(1); }
  console.log('\nPASS  the first-20 import persists, is idempotent, invents no study, and sends nothing');
  process.exit(0);
}

main().catch((e) => { console.error(`  FAIL  ${e.message}`); stopCluster(); process.exit(1); });
