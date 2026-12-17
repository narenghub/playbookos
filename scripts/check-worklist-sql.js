#!/usr/bin/env node
// ── RUN THE WORKLIST'S SIX READERS AGAINST A REAL POSTGRES ──────────────────
//
//   scripts/check-worklist-sql.js
//     exit 0 = every reader executes against the real column types and its states are real
//     exit 1 = at least one does not
//     exit 3 = no Postgres available, so nothing was executed (preflight treats this as a skip)
//
// ── THIS FILE EXISTS BECAUSE I MADE THE SAME MISTAKE THREE TIMES IN ONE HOUR ─
//
// Writing src/lib/office/worklist.js I named, in queries against tables I had not re-read:
//
//   inquiry_quotes.total_usd    — it is total_price_usd
//   inquiry_quotes.updated_at   — there is no such column; only created_at
//   payment_confirmed IS NOT TRUE — payment_confirmed is INTEGER DEFAULT 0, so that is a type
//                                   error (42804) rather than a false comparison
//
// None of those is loud. The module classifies a failed read as `unreadable` and reports its
// STATE, which is the right behaviour for a database problem and exactly wrong for a typo: the
// founder's worklist would have shown "quotations: unreadable" indefinitely while the table sat
// there, and "orders: unreadable" for a schema that was perfectly healthy.
//
// They were caught by reading the DDL. That is not a repeatable safeguard, so the queries run here
// against fixtures that mirror db.js, and a textual cross-check asserts every column the module
// names still appears in db.js — which is what catches a RENAME rather than a typo.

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

const PORT = '55487';
let temp = null;

function startTemp() {
  const dir = pgBin();
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/worklist-sql-');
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

// ── THE FIXTURE MIRRORS db.js, INCLUDING THE AWKWARD TYPES ──────────────────
//
// TEXT timestamps and `payment_confirmed INTEGER` are what db.js actually declares. A fixture that
// "improved" them to TIMESTAMPTZ and BOOLEAN would prove the module works against a schema nobody
// has — and would have passed every one of the three bugs above.
const SCHEMA = `
CREATE TABLE companies (
  id TEXT PRIMARY KEY, slug TEXT, display_name TEXT,
  status TEXT DEFAULT 'active', created_at TIMESTAMPTZ DEFAULT NOW());

CREATE TABLE leads (
  id TEXT PRIMARY KEY, contact_name TEXT, company TEXT, email TEXT, reply_text TEXT,
  classification TEXT CHECK (classification IN ('HOT','WARM','COLD')),
  source_sequence TEXT, apollo_message_id TEXT UNIQUE, reply_class TEXT, assigned_to TEXT,
  status TEXT DEFAULT 'new' CHECK (status IN ('new','contacted','qualified','closed')),
  estimated_value REAL DEFAULT 0, notes TEXT,
  created_at TEXT DEFAULT NOW(), updated_at TEXT DEFAULT NOW());

CREATE TABLE inquiries (
  id TEXT PRIMARY KEY, buyer_name TEXT, buyer_company TEXT, buyer_email TEXT,
  molecule_name TEXT, cas_number TEXT, quantity_requested REAL,
  quantity_unit TEXT CHECK (quantity_unit IN ('g','kg')), order_value_usd REAL,
  status TEXT DEFAULT 'new', last_email_at TEXT, created_at TEXT DEFAULT NOW());

CREATE TABLE inquiry_quotes (
  id TEXT PRIMARY KEY, inquiry_id TEXT, molecule_name TEXT, cas_number TEXT,
  quantity_kg REAL, unit_price_usd REAL, total_price_usd REAL, lead_time_days INTEGER,
  valid_until_date TEXT, gmp_docs_included INTEGER DEFAULT 1,
  status TEXT DEFAULT 'draft' CHECK (status IN ('draft','sent','accepted','expired')),
  quote_pdf_url TEXT, created_at TEXT DEFAULT NOW());

CREATE TABLE orders (
  id TEXT PRIMARY KEY, order_date TEXT NOT NULL, amount REAL NOT NULL,
  buyer_type TEXT, product_category TEXT, status TEXT DEFAULT 'confirmed',
  notes TEXT, created_at TEXT DEFAULT NOW(),
  payment_confirmed INTEGER DEFAULT 0);

-- Mirrors src/lib/office/schema.js, minus the composite FK to agent_runs (which would need a
-- run fixture to say nothing extra here). created_at, NOT opened_at: the first version of the
-- worklist named opened_at, and against the real table that is 42703.
CREATE TABLE office_exceptions (
  id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id), run_id UUID,
  objective_id TEXT, source TEXT NOT NULL, reason TEXT NOT NULL, severity TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open', owner_user_id TEXT, sla_hours INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  acknowledged_at TIMESTAMPTZ, acknowledged_by TEXT,
  resolved_at TIMESTAMPTZ, resolved_by TEXT, resolution TEXT,
  CONSTRAINT office_exceptions_severity_check CHECK (severity IN ('low','medium','high','critical')),
  CONSTRAINT office_exceptions_status_check CHECK (status IN ('open','acknowledged','resolved','wont_fix')));
`;

const url = process.env.WORKLIST_PG_URL || startTemp();
if (!url) {
  console.log('  skip  no Postgres available (set WORKLIST_PG_URL or install initdb)');
  console.log('SKIP  worklist SQL not executed — this check needs a server');
  process.exit(EXIT_NOT_EXECUTED);
}

(async () => {
  const { Client } = require('pg');
  const client = new Client({ connectionString: url });
  await client.connect();
  const q = (sql, params) => client.query(sql, params);
  const W = require('../src/lib/office/worklist');
  const ctx = Object.freeze({ companyId: 'co-1' });
  const NOW = new Date('2026-12-11T21:00:00Z');
  const deps = { query: q };

  try {
    await q(SCHEMA);
    await q(`INSERT INTO companies (id, slug, display_name) VALUES ('co-1','abiozen','Abiozen')`);
    ok('fixture built with the types db.js declares (TEXT timestamps, INTEGER payment flag)');

    // ── 1. EVERY COLUMN THE MODULE NAMES IS STILL IN db.js ──────────────────
    const dbSrc = fs.readFileSync(path.join(__dirname, '../src/lib/db.js'), 'utf8');
    const needed = ['total_price_usd', 'payment_confirmed', 'valid_until_date', 'quantity_kg',
      'estimated_value', 'classification', 'reply_text', 'assigned_to', 'last_email_at',
      'order_value_usd', 'buyer_company', 'product_category', 'order_date'];
    const missing = needed.filter((c) => !dbSrc.includes(c));
    if (missing.length) bad(`db.js no longer declares: ${missing.join(', ')}`);
    else ok('every column the worklist reads is still declared in db.js');

    // ── 2. QUALIFIED LEADS ─────────────────────────────────────────────────
    await q(`INSERT INTO leads (id, contact_name, company, email, classification, reply_text,
               assigned_to, status, estimated_value, created_at, updated_at)
             VALUES ('L1','Dana Reyes','Northwind','dana@northwind.test','HOT','Interested, send pricing',
                     'raj@abiozen.com','qualified',48000,'2026-11-20 10:00:00+00','2026-11-20 10:00:00+00'),
                    ('L2','Sam Patel','Westgate','sam@westgate.test','COLD','Not now',
                     NULL,'new',0,'2026-12-10 10:00:00+00','2026-12-10 10:00:00+00'),
                    ('L3','Closed Co','Closed','x@closed.test','HOT','Signed elsewhere',
                     NULL,'closed',1000,'2026-12-01 10:00:00+00','2026-12-01 10:00:00+00')`);
    const leads = await W.qualifiedLeads(ctx, { now: NOW, deps });
    if (leads.state !== 'counted') bad('qualifiedLeads did not execute', leads.detail);
    else if (leads.items.length === 2) ok('qualified leads: open leads only, the closed one excluded');
    else bad(`qualified leads returned ${leads.items.length}, expected 2`,
      JSON.stringify(leads.items.map((i) => i.id)));

    const hot = leads.items.find((i) => i.id === 'lead-L1');
    if (hot && hot.customer.company === 'Northwind' && hot.customer.email === 'dana@northwind.test'
        && hot.assigned_to === 'raj@abiozen.com' && hot.value_usd === 48000
        && hot.commercial_status === 'qualified' && /HOT/.test(hot.qualification_evidence || '')) {
      ok('a lead carries customer identity, evidence, assignee, status and value');
    } else {
      bad('the lead item is missing fields the directive requires', JSON.stringify(hot));
    }
    if (hot && hot.severity === 'urgent' && hot.age_days >= 14) {
      ok('a three-week-old qualified lead is urgent, from its own age');
    } else {
      bad('lead severity is not derived from age', JSON.stringify(hot && { s: hot.severity, a: hot.age_days }));
    }
    const cold = leads.items.find((i) => i.id === 'lead-L2');
    if (cold && cold.missing.includes('assigned_employee')) ok('an unassigned lead says so in `missing`');
    else bad('an unassigned lead does not report it', JSON.stringify(cold && cold.missing));

    // ── 3. QUOTATIONS — the three column bugs would all fail here ──────────
    await q(`INSERT INTO inquiries (id, buyer_name, buyer_company, buyer_email, molecule_name,
               order_value_usd, status, last_email_at, created_at)
             VALUES ('I1','Dana Reyes','Northwind','dana@northwind.test','Rivaroxaban',48000,'quoted',
                     '2026-11-15 10:00:00+00','2026-11-10 10:00:00+00'),
                    ('I2','Quiet Buyer','Quietco','q@quietco.test','Apixaban',12000,'new',
                     '2026-12-10 12:00:00+00','2026-12-01 09:00:00+00')`);
    await q(`INSERT INTO inquiry_quotes (id, inquiry_id, molecule_name, quantity_kg,
               total_price_usd, valid_until_date, status, created_at)
             VALUES ('Q1','I1','Rivaroxaban',12,48150,'2026-12-31','sent','2026-11-18 10:00:00+00'),
                    ('Q2','I1','Rivaroxaban',5,20000,NULL,'draft','2026-12-09 10:00:00+00'),
                    ('Q3','I1','Rivaroxaban',1,500,NULL,'accepted','2026-12-01 10:00:00+00')`);
    const quotes = await W.quotations(ctx, { now: NOW, deps });
    if (quotes.state !== 'counted') bad('quotations did not execute — the column bug class', quotes.detail);
    else if (quotes.items.length === 2) ok('quotations: draft and sent only, the accepted one excluded');
    else bad(`quotations returned ${quotes.items.length}, expected 2`,
      JSON.stringify(quotes.items.map((i) => i.id)));

    const sent = quotes.items.find((i) => i.id === 'quote-Q1');
    if (sent && sent.value_usd === 48150) ok('the quotation value is read from total_price_usd');
    else bad('the quotation value is wrong', JSON.stringify(sent && sent.value_usd));
    if (sent && /Chase/.test(sent.next_action)) ok('a SENT quote is chased');
    else bad('a sent quote has the wrong next action', JSON.stringify(sent && sent.next_action));
    const draft = quotes.items.find((i) => i.id === 'quote-Q2');
    if (draft && /Finish and send/.test(draft.next_action)) {
      ok('a DRAFT quote is finished and sent, not chased — derived from the record');
    } else {
      bad('a draft quote is told to chase a decision nobody has been asked for',
        JSON.stringify(draft && draft.next_action));
    }

    // ── 3b. CUSTOMER RESPONSES — reuse must actually reach decision-sources ─
    //
    // This read is composed: decision-sources.awaitingBuyers decides WHICH buyers are waiting, and
    // the worklist enriches those ids with the customer fields §3 requires. Both halves have
    // already failed silently once — the call was made with the wrong signature, so the category
    // reported `unreadable` on every read, and the projection it returns carries no buyer email at
    // all, so a direct mapping produced items whose customer was entirely undefined.
    const responses = await W.customerResponses(ctx, { now: NOW, deps });
    if (responses.state !== 'counted') bad('customerResponses did not execute', responses.detail);
    else if (responses.items.length === 1 && responses.items[0].id === 'inquiry-I2') {
      ok('customer responses: decision-sources decides who is waiting, and it is reached');
    } else {
      bad(`customer responses returned ${responses.items.length}, expected only I2`,
        JSON.stringify(responses.items.map((i) => i.id)));
    }
    const resp = responses.items[0];
    if (resp && resp.customer && resp.customer.email === 'q@quietco.test'
        && resp.customer.company === 'Quietco' && resp.value_usd === 12000) {
      ok('a waiting buyer carries the email, company and value the projection does not hold');
    } else {
      bad('the enrichment did not reach the buyer’s own record', JSON.stringify(resp && resp.customer));
    }

    // ── 4. ORDERS — the IS NOT TRUE type error would fail here ─────────────
    await q(`INSERT INTO orders (id, order_date, amount, product_category, status, payment_confirmed)
             VALUES ('O1','2026-11-01 10:00:00+00',8500,'API','confirmed',0),
                    ('O2','2026-12-05 10:00:00+00',2000,'reference standard','delivered',1),
                    ('O3','2026-12-08 10:00:00+00',500,'intermediate','processing',1)`);
    const orders = await W.ordersNeedingAttention(ctx, { now: NOW, deps });
    if (orders.state !== 'counted') bad('orders did not execute — the 42804 type-error class', orders.detail);
    else if (orders.items.length === 2) ok('orders: unpaid or unfinished only, the delivered+paid one excluded');
    else bad(`orders returned ${orders.items.length}, expected 2`,
      JSON.stringify(orders.items.map((i) => i.id)));
    const unpaid = orders.items.find((i) => i.id === 'order-O1');
    if (unpaid && /Confirm payment/.test(unpaid.next_action) && /unconfirmed/.test(unpaid.title)) {
      ok('an INTEGER 0 payment flag reads as unconfirmed, not as a boolean false');
    } else {
      bad('the payment flag was misread', JSON.stringify(unpaid && unpaid.next_action));
    }

    // ── 5. OVERDUE FOLLOW-UPS — aged in JS because the column is TEXT ──────
    const followups = await W.overdueFollowUps(ctx, { now: NOW, deps });
    if (followups.state !== 'counted') bad('overdueFollowUps did not execute', followups.detail);
    else if (followups.items.length === 1 && followups.items[0].id === 'followup-I1') {
      ok('follow-ups: only the conversation past the shared silence threshold');
    } else {
      bad(`follow-ups returned ${followups.items.length}, expected only I1`,
        JSON.stringify(followups.items.map((i) => i.id)));
    }

    // An unparseable TEXT timestamp must be UNKNOWN, never zero days old — the Number(null)
    // collapse this codebase has been bitten by repeatedly, in its date form.
    await q(`INSERT INTO inquiries (id, buyer_name, status, last_email_at, created_at)
             VALUES ('I3','Broken Date','new','last tuesday','not a date')`);
    const afterJunk = await W.overdueFollowUps(ctx, { now: NOW, deps });
    if (!afterJunk.items.some((i) => i.id === 'followup-I3')) {
      ok('an unparseable timestamp is not treated as overdue — unknown is not zero');
    } else {
      bad('an unparseable timestamp was aged anyway');
    }

    // ── 6. EXCEPTIONS — company-scoped, and SLA-driven severity ────────────
    await q(`INSERT INTO companies (id, slug, display_name) VALUES ('co-OTHER','other','Other Co')`);
    await q(`INSERT INTO office_exceptions (id, company_id, source, reason, severity, sla_hours, status, created_at)
             VALUES ('E1','co-1','office/execute','a send failed definitively','critical',4,'open','2026-12-11 12:00:00+00'),
                    ('E2','co-1','office/run','a soft warning','low',168,'open','2026-12-10 12:00:00+00'),
                    ('E3','co-OTHER','office/run','a problem belonging to another company','critical',4,'open','2026-12-01 12:00:00+00'),
                    ('E4','co-1','office/run','already handled','high',24,'resolved','2026-12-01 12:00:00+00')`);
    const exceptions = await W.commercialExceptions(ctx, { now: NOW, deps });
    if (exceptions.state !== 'counted') bad('exceptions did not execute', exceptions.detail);
    else if (exceptions.items.length === 2) ok('exceptions: this company’s open ones only');
    else bad(`exceptions returned ${exceptions.items.length}, expected 2`,
      JSON.stringify(exceptions.items.map((i) => i.id)));
    if (!exceptions.items.some((i) => i.id === 'exception-E3')) {
      ok('another company’s exception is not in this company’s worklist');
    } else {
      bad('an exception leaked across companies');
    }

    // ── 6b. DISCOVERED PROSPECTS — a five-join read against real tables ─────
    //
    // The only producer of a `leads` row is sales-agent.js, from an Apollo reply. So without this
    // read, discovery could enrich twenty-five verified contacts and the worklist would still show
    // zero qualified leads. The query joins five tables and names columns across all of them, which
    // is precisely the class of mistake that already bit three times in this file — so it is run.
    try {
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
                 generated_at TEXT DEFAULT NOW(), copied_at TEXT, UNIQUE (study_id, contact_id))`);
      await q(`CREATE TABLE clinical_studies (
                 id TEXT PRIMARY KEY, nct_id TEXT UNIQUE NOT NULL, brief_title TEXT,
                 lead_sponsor_name TEXT, therapeutic_area TEXT,
                 -- molecules_mentioned: the evidence a prospect carries now comes from the STUDY
                 -- rather than from the draft's referenced_molecules, because an owned prospect has
                 -- a study whether or not anybody has drafted to it yet.
                 molecules_mentioned TEXT, created_at TEXT DEFAULT NOW())`);
      // office_appointments: this category used to report `unavailable` because no such table
      // existed anywhere. It does now, so the fixture builds it — mirroring src/lib/office/schema.js
      // minus the company FK, which the companies fixture above already satisfies in spirit.
      await q(`CREATE TABLE office_appointments (
                 id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id),
                 subject TEXT NOT NULL, scheduled_at TIMESTAMPTZ NOT NULL,
                 duration_minutes INTEGER, customer_name TEXT, customer_company TEXT,
                 customer_email TEXT, location TEXT, owner_user_id TEXT, related_item_key TEXT,
                 status TEXT NOT NULL DEFAULT 'proposed', outcome TEXT, notes TEXT,
                 created_by TEXT NOT NULL,
                 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                 CONSTRAINT office_appointments_status_check CHECK (status IN
                   ('proposed','confirmed','held','cancelled','no_show')))`);
      await q(`INSERT INTO office_appointments (id, company_id, subject, scheduled_at,
                 customer_company, status, created_by)
               VALUES ('appt-past','co-1','Quote walkthrough','2026-12-05 15:00:00+00','Northwind','confirmed','naren@abiozen.com'),
                      ('appt-future','co-1','Supply review','2026-12-20 15:00:00+00','Northwind','proposed','naren@abiozen.com'),
                      ('appt-cancelled','co-1','Dropped','2026-12-19 15:00:00+00','Northwind','cancelled','naren@abiozen.com')`);

      await q(`CREATE TABLE office_approvals (
                 id TEXT PRIMARY KEY, company_id TEXT NOT NULL, run_id UUID NOT NULL,
                 action_kind TEXT NOT NULL, action_payload JSONB NOT NULL,
                 status TEXT NOT NULL DEFAULT 'pending', created_at TIMESTAMPTZ DEFAULT NOW())`);

      await q(`INSERT INTO clinical_studies (id, nct_id, brief_title, lead_sponsor_name, therapeutic_area)
               VALUES ('st-1','NCT70000001','A Phase III cardiology trial','Northwind','cardiology')`);
      await q(`UPDATE clinical_studies SET molecules_mentioned = '["Rivaroxaban"]' WHERE id = 'st-1'`);
      await q(`INSERT INTO research_organizations (id, apollo_org_id, display_name, primary_domain)
               VALUES ('rg-1','ap-org-1','Northwind Biologics','northwind.test')`);
      await q(`INSERT INTO research_contacts (id, organization_id, apollo_contact_id, full_name, title,
                 email, email_status, role_category, enriched_at)
               VALUES ('rc-pitched','rg-1','ap-1','Dana Reyes','Head of Procurement','dana@northwind.test','verified','procurement','2026-12-01 10:00:00+00'),
                      ('rc-bare','rg-1','ap-2','Sam Patel','Procurement','sam@northwind.test','likely_to_engage','procurement','2026-12-08 10:00:00+00'),
                      ('rc-noemail','rg-1','ap-3','No Address','Procurement',NULL,NULL,'procurement','2026-12-08 10:00:00+00')`);
      await q(`ALTER TABLE research_outreach ADD COLUMN IF NOT EXISTS company_id TEXT`);
      await q(`INSERT INTO research_outreach (id, study_id, contact_id, subject, body, referenced_molecules, generated_at, company_id)
               VALUES ('ro-1','st-1','rc-pitched','Rivaroxaban supply','body','["Rivaroxaban"]','2026-12-02 10:00:00+00','co-1')`);

      // OWNERSHIP, WHICH IS WHAT MAKES THESE VISIBLE AT ALL.
      //
      // This read used to count active companies and withhold everything when there was more than
      // one, because the research tables carried no company_id. research_prospects replaced that
      // head-count with a real join, so co-OTHER no longer has to be archived to make the section
      // run — it is left ACTIVE here on purpose, and the isolation assertion below is now about a
      // row that genuinely belongs to it rather than about a tenant count.
      await q(`CREATE TABLE research_prospects (
                 id TEXT PRIMARY KEY,
                 company_id TEXT NOT NULL REFERENCES companies(id),
                 contact_id TEXT NOT NULL, organization_id TEXT NOT NULL, study_id TEXT,
                 ownership_basis TEXT NOT NULL, established_by TEXT NOT NULL,
                 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                 released_at TIMESTAMPTZ, released_by TEXT, note TEXT,
                 CONSTRAINT research_prospects_basis_check CHECK (ownership_basis IN
                   ('discovery_run','founder_assigned','backfill_sole_company')))`);
      await q(`CREATE UNIQUE INDEX uq_research_prospects_live
                 ON research_prospects (company_id, contact_id) WHERE released_at IS NULL`);
      await q(`INSERT INTO research_prospects
                 (id, company_id, contact_id, organization_id, study_id, ownership_basis, established_by, created_at)
               VALUES ('rp-1','co-1','rc-pitched','rg-1','st-1','discovery_run','pipeline','2026-12-01 10:00:00+00'),
                      ('rp-2','co-1','rc-bare','rg-1',NULL,'discovery_run','pipeline','2026-12-08 10:00:00+00'),
                      ('rp-3','co-1','rc-noemail','rg-1',NULL,'discovery_run','pipeline','2026-12-08 10:00:00+00')`);

      const p = await W.discoveredProspects(ctx, { now: NOW, deps });
      if (p.state !== 'counted') bad('discoveredProspects did not execute — the five-join read', p.detail);
      else if (p.items.length === 3) ok('discovered prospects: every owned contact, address or not (3)');
      else bad(`discoveredProspects returned ${p.items.length}, expected 3`,
        JSON.stringify(p.items.map((i) => i.id)));

      const pitched = p.items.find((i) => i.id === 'prospect-rc-pitched');
      if (pitched && pitched.customer.company === 'Northwind Biologics'
          && /A Phase III cardiology trial/.test(pitched.qualification_evidence)
          && /Rivaroxaban/.test(pitched.qualification_evidence)
          && pitched.communication.excerpt === 'Rivaroxaban supply') {
        ok('a pitched prospect carries its company, its study evidence and its draft subject');
      } else {
        bad('the joined evidence did not arrive', JSON.stringify(pitched && pitched.qualification_evidence));
      }
      if (pitched && !pitched.missing.includes('verified_email')) ok('a verified address is not flagged');
      else bad('a verified address was flagged as missing');

      const noAddress = p.items.find((i) => i.id === 'prospect-rc-noemail');
      if (noAddress && noAddress.missing.includes('email_address') && /no address/.test(noAddress.next_action)) {
        ok('a contact Apollo found with no address is shown with the gap named, not hidden');
      } else {
        bad('an addressless prospect was dropped or unflagged', JSON.stringify(noAddress && noAddress.missing));
      }

      const bare = p.items.find((i) => i.id === 'prospect-rc-bare');
      if (bare && bare.missing.includes('verified_email') && /verify before any outreach/.test(bare.next_action)) {
        ok('an unverified address is flagged and told to verify — the send gate would refuse it');
      } else {
        bad('an unverified address was not flagged', JSON.stringify(bare && bare.missing));
      }

      // The approval join is the difference between "drafted" and "waiting on a person".
      await q(`INSERT INTO office_approvals (id, company_id, run_id, action_kind, action_payload, status)
               VALUES ('ap-outreach-ro-1','co-1', gen_random_uuid(), 'send_prospect_outreach_email','{}'::jsonb,'pending')`);
      const after = await W.discoveredProspects(ctx, { now: NOW, deps });
      const now_pending = after.items.find((i) => i.id === 'prospect-rc-pitched');
      if (now_pending && now_pending.commercial_status === 'outreach_pending'
          && /Approve or reject/.test(now_pending.next_action)) {
        ok('once an approval exists the prospect asks a person to approve or reject it');
      } else {
        bad('the approval join did not change the next action',
          JSON.stringify(now_pending && now_pending.commercial_status));
      }

      // ── THE BOUNDARY, ON REAL ROWS BELONGING TO A REAL SECOND COMPANY ──
      //
      // co-OTHER owns rc-other and has drafted to it. Neither may reach co-1's worklist, and this
      // is the assertion the old tenant head-count could never make: it withheld EVERYTHING rather
      // than showing this company's own prospects alongside nothing of anyone else's.
      await q(`INSERT INTO research_contacts (id, organization_id, apollo_contact_id, full_name, title,
                 email, email_status, role_category, enriched_at)
               VALUES ('rc-other','rg-1','ap-9','Other Buyer','Procurement','other@northwind.test','verified','procurement','2026-12-01 10:00:00+00')`);
      await q(`INSERT INTO research_prospects
                 (id, company_id, contact_id, organization_id, ownership_basis, established_by)
               VALUES ('rp-other','co-OTHER','rc-other','rg-1','discovery_run','pipeline')`);
      await q(`INSERT INTO research_outreach (id, study_id, contact_id, subject, body, generated_at, company_id)
               VALUES ('ro-other','st-1','rc-other','Another company''s pitch','body','2026-12-02 10:00:00+00','co-OTHER')`);

      const scoped = await W.discoveredProspects(ctx, { now: NOW, deps });
      if (scoped.state !== 'counted') {
        bad('the ownership-scoped read did not execute', scoped.detail);
      } else if (scoped.items.some((i) => i.id === 'prospect-rc-other')) {
        bad('another company\'s prospect reached this worklist — the join does not scope');
      } else if (scoped.items.length === 3) {
        ok('another company\'s prospect and pitch are excluded, and this company still sees its own 3');
      } else {
        bad(`expected this company's 3 prospects, got ${scoped.items.length}`,
          JSON.stringify(scoped.items.map((i) => i.id)));
      }
    } catch (e) {
      bad('the discovered-prospect section faulted', e.stack || e.message);
    }

    // ── 7. THE WHOLE WORKLIST, AND ITS HONEST TOTAL ────────────────────────
    const w = await W.buildWorklist(ctx, { now: NOW, deps });
    if (w.total_state === 'counted' && typeof w.total === 'number') {
      ok(`the worklist totals ${w.total} items across every readable category`);
    } else {
      bad('the worklist total is not counted', JSON.stringify({ t: w.total, s: w.total_state, u: w.unreadable_categories }));
    }
    // Appointments used to report `unavailable` because no store existed. One does now, so the
    // honest answer changed with it — and the cancelled row must NOT be in the list.
    const appt = w.categories.appointment;
    if (appt.state === 'counted' && appt.count === 2) {
      ok('appointments read the real store: the past and future ones, not the cancelled one');
    } else {
      bad('the appointment category did not read its store', JSON.stringify(appt));
    }
    const apptItems = w.items.filter((i) => i.category === 'appointment');
    const past = apptItems.find((i) => i.id === 'appointment-appt-past');
    const future = apptItems.find((i) => i.id === 'appointment-appt-future');
    if (past && past.severity === 'urgent' && /Record what happened/.test(past.next_action)) {
      ok('a meeting that passed unrecorded is urgent — that is the one worth chasing');
    } else {
      bad('a past unrecorded appointment was not escalated', JSON.stringify(past && past.severity));
    }
    if (future && future.severity === 'ok' && future.age_days < 0) {
      ok('a future meeting reads ok, not `unknown` — its status is never in doubt');
    } else {
      bad('a future appointment was misjudged', JSON.stringify(future && { s: future.severity, a: future.age_days }));
    }
    if (w.items.length && w.items[0].severity === 'urgent') ok('the worklist leads with the urgent items');
    else bad('the worklist is not ordered by severity', JSON.stringify(w.items.slice(0, 2).map((i) => i.severity)));

    // ── 8. STATES ARE POSTGRES'S VERDICT ───────────────────────────────────
    await q('DROP TABLE leads');
    const dropped = await W.qualifiedLeads(ctx, { now: NOW, deps });
    if (dropped.state === 'absent' && dropped.items.length === 0) {
      ok('a dropped table yields absent with no items — never a confident empty list');
    } else {
      bad('a dropped table was misclassified', JSON.stringify(dropped));
    }

    const partial = await W.buildWorklist(ctx, { now: NOW, deps });
    if (partial.total === null && partial.total_state === 'partial'
        && partial.unreadable_categories.includes('qualified_lead')) {
      ok('a total that would omit an unreadable category is reported as partial, not as a number');
    } else {
      bad('an unreadable category was silently omitted from the total',
        JSON.stringify({ t: partial.total, s: partial.total_state, u: partial.unreadable_categories }));
    }
  } catch (e) {
    bad('the check itself faulted', e.stack || e.message);
  } finally {
    await client.end().catch(() => {});
    stopTemp();
  }

  console.log(fail === 0
    ? '\nPASS  the worklist’s readers run against real Postgres and its states are real'
    : `\nFAIL  ${fail} problem(s)`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error(e);
  stopTemp();
  process.exit(1);
});
