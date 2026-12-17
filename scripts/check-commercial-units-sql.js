#!/usr/bin/env node
// ── RUN THE COMMERCIAL UNITS AGAINST A REAL POSTGRES ────────────────────────
//
//   scripts/check-commercial-units-sql.js
//     exit 0 = the three commercial units' SQL executes against the real column types and the
//              absent/unreadable states come from real Postgres error codes
//     exit 1 = at least one does not
//     exit 3 = no Postgres available, so nothing was executed (preflight treats this as a skip)
//
// ── WHY THIS EXISTS, AND IT IS NOT "MORE COVERAGE" ──────────────────────────
//
// commercial-manager-commercial.test.js drives these units through fakes. Fakes answer the SQL the
// unit sends; they do not answer whether Postgres would. This repository has shipped
// `column "molecule_name" does not exist` and `column "role" does not exist`, both of which
// parsed fine and failed on contact with the server, and `node --check` cannot see either.
//
// Here that failure mode is WORSE THAN AN ERROR, which is the whole argument for this file:
//
//   A MISSPELLED COLUMN DOES NOT CRASH THE SHIFT. IT REPORTS `absent`.
//
// The units classify Postgres 42703 as "the table does not have what this read needs" and return a
// state instead of throwing, so the founder's briefing would read `inq_waiting=absent` — and the
// next question would be "why is the inquiries table missing", not "who typed buyer_typ". A typo
// would present as a schema problem indefinitely.
//
// So this check asserts two separate things:
//
//   1. THE QUERIES RUN. Against the column types db.js actually declares — `id TEXT`, not the
//      BIGSERIAL that check-demand-count-sql.js's fixture uses, because `id = ANY($1)` with a
//      JavaScript array of strings is a type-inference question and the answer depends on the
//      column's real type.
//   2. THE STATES ARE REAL. `absent` is produced by genuinely dropping a table and a column, so the
//      error codes the units branch on are Postgres's codes and not the fake's opinion of them.
//
// Needs a server: set COMMERCIAL_PG_URL, or let it start a throwaway cluster if initdb is on PATH.

'use strict';

const fs = require('fs');
const { execFileSync } = require('child_process');
const { pgBin, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => {
  fail++; console.log(`  FAIL  ${m}`);
  if (d) console.log(String(d).split('\n').map((l) => `          ${l}`).join('\n'));
};

const PORT = '55481';
let temp = null;

function startTemp() {
  const dir = pgBin();
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/commercial-units-');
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

const url = process.env.COMMERCIAL_PG_URL || startTemp();
if (!url) {
  console.log('  skip  no Postgres available (set COMMERCIAL_PG_URL or install initdb)');
  console.log('SKIP  commercial-unit SQL not executed — this check needs a server');
  process.exit(EXIT_NOT_EXECUTED);
}

// ── THE FIXTURE USES THE TYPES db.js DECLARES ───────────────────────────────
//
// `id TEXT PRIMARY KEY`, `quantity_requested REAL`, and `created_at`/`last_email_at` as TEXT —
// which is what src/lib/db.js says, odd as the last one is. A fixture that "improved" these to
// TIMESTAMPTZ would prove the units work against a schema nobody has: the units age those columns
// in JavaScript precisely BECAUSE they are TEXT, and that decision is what this fixture tests.
const SCHEMA = `
CREATE TABLE companies (
  id TEXT PRIMARY KEY, slug TEXT, display_name TEXT,
  status TEXT DEFAULT 'active', created_at TIMESTAMPTZ DEFAULT NOW());

CREATE TABLE inquiries (
  id TEXT PRIMARY KEY,
  molecule_name TEXT, cas_number TEXT,
  buyer_name TEXT, buyer_email TEXT, buyer_company TEXT,
  buyer_type TEXT,
  country TEXT, intended_use TEXT,
  quantity_requested REAL, quantity_unit TEXT,
  status TEXT DEFAULT 'new',
  priority TEXT DEFAULT 'medium',
  source TEXT DEFAULT 'abiozen_form',
  total_emails_sent INTEGER DEFAULT 0,
  last_email_at TEXT,
  followups_sent INTEGER DEFAULT 0,
  created_at TEXT DEFAULT NOW(),
  updated_at TEXT DEFAULT NOW());

CREATE TABLE leads (
  id TEXT PRIMARY KEY,
  contact_name TEXT, company TEXT, email TEXT,
  reply_text TEXT,
  classification TEXT CHECK (classification IN ('HOT','WARM','COLD')),
  status TEXT DEFAULT 'new',
  estimated_value REAL DEFAULT 0,
  created_at TEXT DEFAULT NOW(),
  updated_at TEXT DEFAULT NOW());
`;

// Ages written as Postgres renders NOW()::text — `+00`, a space, microseconds — not as
// toISOString(). The fakes use ISO; real rows do not, and daysSince has to read both.
const ago = (days) => {
  const d = new Date(Date.now() - days * 86400000);
  return d.toISOString().replace('T', ' ').replace('Z', '+00');
};

const SEED = `
INSERT INTO companies (id, slug, display_name) VALUES ('co-abiozen','abiozen','ABIOZEN LLC');

-- WAITING: status new / human_requested. These are what awaitingBuyers must select.
INSERT INTO inquiries (id, buyer_name, buyer_company, buyer_type, molecule_name,
                       quantity_requested, quantity_unit, status, created_at) VALUES
  ('inq-old',  'A Buyer',  'Generic Mfg',  'generic_manufacturer', 'Semaglutide', 5,  'kg',
   'new', '${ago(40)}'),
  ('inq-mid',  'B Buyer',  'Research Lab', 'research_lab',         'Tirzepatide', 100,'g',
   'new', '${ago(12)}'),
  ('inq-back', 'C Buyer',  'Compounding', 'compounding_pharmacy',  'Liraglutide', 2,  'kg',
   'human_requested', '${ago(3)}');

-- NOT waiting: a closed and an in-conversation inquiry must NOT appear in the triage set.
INSERT INTO inquiries (id, buyer_name, status, created_at, last_email_at) VALUES
  ('inq-closed', 'D Buyer', 'closed',          '${ago(50)}', '${ago(49)}'),
  ('inq-quiet',  'E Buyer', 'in_conversation', '${ago(30)}', '${ago(20)}'),
  ('inq-fresh',  'F Buyer', 'quote_sent',      '${ago(5)}',  '${ago(2)}'),
  ('inq-junk',   'G Buyer', 'in_conversation', '${ago(30)}', 'last tuesday');

INSERT INTO leads (id, contact_name, company, classification, status, estimated_value, created_at) VALUES
  ('lead-1','H Person','Acme Bio','HOT', 'new',       5000, '${ago(2)}'),
  ('lead-2','I Person','Beta Pha','WARM','new',       1200, '${ago(6)}'),
  ('lead-3','J Person','Gamma Co','COLD','contacted',  0,   '${ago(9)}');
`;

(async () => {
  const { Client } = require('pg');
  const client = new Client({ connectionString: url });

  // ── THE STUB GOES IN BEFORE commercial-manager LOADS ────
  //
  // commercial-manager does `const registry = require('./agent-registry')` at load and holds that
  // module object. Replacing require.cache AFTERWARDS changes nothing it can see — which is exactly
  // what happened on the first run of this file: the real registry ran against a fixture with no
  // claim tables, every claim failed, and the check reported "nothing was settled". The units were
  // fine; the harness was wrong.
  //
  // The registry is stubbed rather than created because this check is about the commercial units'
  // OWN SQL. agent-registry-sql.test.js already exercises the claim table against real SQL.
  const claims = [];
  const settles = [];
  const REGISTRY = require.resolve('../src/lib/office/agent-registry');
  require.cache[REGISTRY] = {
    id: REGISTRY, filename: REGISTRY, loaded: true,
    exports: {
      claimWork: async (c, a) => { claims.push(a); return { claimed: true }; },
      settleWork: async (c, a) => { settles.push(a); return { settled: true }; },
      registerSession: async () => ({ ok: true }),
      endSession: async () => ({ ok: true, unknown: 0 }),
    },
  };

  const CM = require('../src/lib/office/commercial-manager');
  const ctx = Object.freeze({ companyId: 'co-abiozen' });

  try {
    await client.connect();
    await client.query(SCHEMA);
    await client.query(SEED);

    const query = (sql, params) => client.query(sql, params);
    const deps = { query };
    const now = Date.now();
    const opts = { sessionId: 'cm-check', maxItems: 25, now, deps };

    // ── 1. THE QUERIES RUN AT ALL ────
    const triage = await CM.triageWaitingInquiries(ctx, opts);
    if (triage.state === 'counted') ok('triage SQL executes against the real column types');
    else bad('triage SQL did not execute', `${triage.state}: ${triage.detail}`);

    // `id = ANY($1)` with a JS string array against `id TEXT` — the inference question.
    if (!triage.enrichment) ok('id = ANY($1) resolves against a TEXT primary key with a JS array');
    else bad('the enrichment read failed', JSON.stringify(triage.enrichment));

    // ── 2. IT SELECTS THE RIGHT SET, FROM REAL DATA ────
    if (triage.waiting === 3) ok('the waiting set is the 3 new/human_requested rows, not all 7');
    else bad('wrong waiting set', `expected 3, got ${triage.waiting}`);

    const order = triage.ranked.map((r) => r.id);
    if (JSON.stringify(order) === JSON.stringify(['inq-old', 'inq-mid', 'inq-back'])) {
      ok('ranked oldest-waiting first, with ages parsed from Postgres TEXT timestamps');
    } else bad('wrong ranking', `got ${JSON.stringify(order)}`);

    // Ages came from `NOW()::text`-shaped strings, not ISO. If daysSince could not read them every
    // days_waiting would be null and the ranking above would be meaningless.
    if (triage.ranked[0].days_waiting === 40) ok('a Postgres-rendered timestamp ages correctly (40d)');
    else bad('age not parsed from the Postgres text format',
      `expected 40, got ${triage.ranked[0].days_waiting}`);

    if (triage.ranked[0].quantity === '5kg') ok('REAL quantity + unit reach the finding as 5kg');
    else bad('quantity not composed', `got ${triage.ranked[0].quantity}`);

    // ── 3. PROSPECTS ────
    const pros = await CM.qualifyNewProspects(ctx, opts);
    if (pros.state === 'counted' && pros.considered === 2) {
      ok('prospects SQL executes and selects only status=new (2 of 3)');
    } else bad('prospect selection wrong', `${pros.state}, considered=${pros.considered}`);

    if (pros.by_class.HOT === 1 && pros.by_class.WARM === 1) ok('prospects are counted by class');
    else bad('class tally wrong', JSON.stringify(pros.by_class));

    // ── 4. FOLLOW-UPS, INCLUDING THE UNREADABLE ROW ────
    const fu = await CM.followUpsDue(ctx, opts);
    if (fu.state === 'counted') ok('follow-up SQL executes against TEXT last_email_at');
    else bad('follow-up SQL failed', `${fu.state}: ${fu.detail}`);

    // inq-quiet (20d) is due; inq-fresh (2d) is not; inq-junk is unreadable; inq-closed excluded.
    if (fu.due === 1 && fu.items[0].id === 'inq-quiet') {
      ok('exactly the quiet conversation is due; the fresh one is not');
    } else bad('wrong due set', `due=${fu.due} ${JSON.stringify(fu.items)}`);

    if (fu.unreadable_timestamps === 1) ok('a real unparseable timestamp is counted, not due');
    else bad('unreadable timestamp not counted', `got ${fu.unreadable_timestamps}`);

    if (!fu.items.some((i) => i.id === 'inq-closed')) ok('a closed inquiry is excluded by the SQL');
    else bad('a closed inquiry leaked into the due set');

    // ── 5. `absent` MUST COME FROM POSTGRES, NOT FROM THE FAKE'S OPINION ────
    //
    // The units branch on e.code. A fake asserts 42P01/42703 because the test author wrote them.
    // These two cases make Postgres produce them.
    await client.query('ALTER TABLE inquiries DROP COLUMN buyer_type');
    const t2 = await CM.triageWaitingInquiries(ctx, opts);
    if (t2.state === 'counted' && t2.enrichment && t2.enrichment.state === 'absent') {
      ok('a genuinely dropped column yields 42703 -> enrichment absent, set still counted');
    } else {
      bad('a dropped column was not classified as absent',
        `state=${t2.state} enrichment=${JSON.stringify(t2.enrichment)}`);
    }

    await client.query('DROP TABLE leads');
    const p2 = await CM.qualifyNewProspects(ctx, opts);
    if (p2.state === 'absent' && p2.considered === null) {
      ok('a genuinely dropped table yields 42P01 -> absent with a NULL count, never 0');
    } else {
      bad('a dropped table was not classified as absent',
        `state=${p2.state} considered=${p2.considered}`);
    }

    // ── 6. CAN THIS CHECK FAIL? ────
    //
    // Every assertion above is satisfied by a schema that happens to match. If the error codes this
    // check relies on were wrong, the two cases above would report `unreadable` rather than
    // `absent` and would already have failed — so the control here is the inverse: prove Postgres
    // really does emit 42703 for a missing column, so the classification is not coincidence.
    try {
      await client.query('SELECT no_such_column FROM inquiries LIMIT 1');
      bad('CONTROL: a missing column did not raise — this check cannot detect a typo');
    } catch (e) {
      if (e.code === '42703') ok('CONTROL: Postgres emits 42703 for a missing column');
      else bad('CONTROL: unexpected error code for a missing column', `${e.code}: ${e.message}`);
    }

    if (settles.length < 3) {
      bad('nothing was settled, so the units did not actually do work', `${settles.length} settles`);
    } else ok(`${settles.length} claims settled with findings`);
  } catch (e) {
    bad('the check itself failed', e.stack || e.message);
  } finally {
    try { await client.end(); } catch (_) {}
    stopTemp();
  }

  console.log();
  if (fail) {
    console.log(`FAIL  ${fail} commercial-unit SQL check(s) failed`);
    process.exit(1);
  }
  console.log('PASS  the commercial units run against real Postgres, and `absent` is Postgres\'s');
  console.log('      verdict rather than a fake\'s — a misspelled column cannot masquerade as');
  console.log('      "nothing is waiting".');
  process.exit(0);
})();
