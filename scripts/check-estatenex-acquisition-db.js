#!/usr/bin/env node
// ── ESTATENEX EARLY ACQUISITION — WHAT THE DATABASE REFUSES ───────────────────
//
//   node scripts/check-estatenex-acquisition-db.js   exit 0 = every rule holds · 1 = one does not · 3 = not executed
//
// Founder Directive 004 §3, §4, §10, §14 on a freshly migrated cluster. Each attack runs in its own
// savepoint and must be refused with the expected SQLSTATE; a refusal for another reason is a FAIL,
// because a check that fails for the wrong reason proves nothing. All data is synthetic.
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { notExecuted } = require('./lib/pg-cluster');
const { startTlsCluster, stopTlsCluster } = require('./lib/pg-tls-cluster');

const ROOT = path.join(__dirname, '..');
let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { fail++; console.log(`  FAIL  ${m}`); };

async function main() {
  const db = startTlsCluster(55996, 'enacq-');
  if (!db) notExecuted('no Postgres server available — the acquisition check needs a real cluster');
  const env = { ...process.env, DATABASE_URL: db.url, DATABASE_CA_CERT_FILE: db.ca, JWT_SECRET: 'enacq-only',
    ADMIN_EMAIL: 'enacq@example.invalid', ADMIN_PASSWORD: 'EnAcq-Only-91' };
  delete env.MIGRATION_DATABASE_URL;
  try {
    const out = execFileSync(process.execPath, ['scripts/migrate.js'], { cwd: ROOT, env, encoding: 'utf8', stdio: 'pipe' });
    if (/EstateNex early acquisition \(v1\)/.test(out)) ok('the real migration runner applied the early acquisition step');
    else { bad('migrate.js did not report the early acquisition step'); return; }
  } catch (e) { bad(`migrate failed: ${String(e.stdout || '').slice(-500)}`); return; }

  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: db.url, ssl: { ca: fs.readFileSync(db.ca, 'utf8'), rejectUnauthorized: true } });
  const acq = require('../src/lib/estatenex/acquisition-schema');
  const seeded = (await pool.query(`SELECT COUNT(*)::int n, COUNT(*) FILTER (WHERE collection_enabled)::int e FROM estatenex_sources WHERE key = ANY($1)`,
    [acq.ACQUISITION_SOURCE_SEED.map((s) => s.key)])).rows[0];
  if (seeded.n === acq.ACQUISITION_SOURCE_SEED.length && seeded.e === 0) ok(`${seeded.n} early-distress sources registered, none enabled`);
  else bad(`early-distress sources: ${JSON.stringify(seeded)}`);
  const prohibited = (await pool.query(`SELECT access_status FROM estatenex_sources WHERE key='il_cook_circuit_clerk_cases'`)).rows[0];
  if (prohibited && prohibited.access_status === 'prohibited') ok('the Cook Circuit Clerk case search is recorded as prohibited (personal-use terms)');
  else bad('Cook Circuit Clerk source status wrong');

  const c = await pool.connect();
  await c.query('BEGIN');
  await c.query(`SET LOCAL estatenex.actor = 'fx-actor'`);
  let sp = 0;
  async function expect(label, sqlstate, fn) {
    const name = `sp${++sp}`; await c.query(`SAVEPOINT ${name}`);
    try { await fn(); await c.query(`ROLLBACK TO SAVEPOINT ${name}`); bad(`${label} — was ACCEPTED`); }
    catch (e) {
      await c.query(`ROLLBACK TO SAVEPOINT ${name}`);
      if (e.code === '25P02') bad(`${label} — BROKEN CHECK (25P02)`);
      else if (e.code === sqlstate) ok(`${label} — refused (${sqlstate})`);
      else bad(`${label} — refused for the WRONG reason: ${e.code} ${e.message.slice(0, 140)}`);
    }
  }
  async function allowed(label, fn) {
    const name = `sp${++sp}`; await c.query(`SAVEPOINT ${name}`);
    try { const r = await fn(); await c.query(`RELEASE SAVEPOINT ${name}`); ok(label); return r; }
    catch (e) { await c.query(`ROLLBACK TO SAVEPOINT ${name}`); bad(`${label} — refused: ${e.code} ${e.message.slice(0, 160)}`); return null; }
  }
  const one = async (sql, p) => (await c.query(sql, p)).rows[0];
  const id = async (sql, p) => (await one(sql, p)).id;

  const src = (await one(`SELECT id FROM estatenex_sources WHERE key='il_lake_sheriff_sales'`)).id;
  const p1 = await id(`INSERT INTO estatenex_properties (state,county,normalized_address) VALUES ('IL','Lake','100 EXAMPLE RIDGE DR, ZION, IL 60099') RETURNING id`);
  const owner = await id(`INSERT INTO estatenex_parties (kind,name,created_by) VALUES ('individual','FX OWNER ONE','fx') RETURNING id`);
  const stranger = await id(`INSERT INTO estatenex_parties (kind,name,created_by) VALUES ('individual','FX SOMEONE ELSE','fx') RETURNING id`);

  // ── contacts: provenance, nothing inferred ──
  const contact = (extra = {}) => {
    const r = { party_id: owner, channel: 'mail', value: '100 Example Ridge Dr, Zion IL 60099', source_kind: 'public_record',
      source_ref: 'FX recorded deed 0001', obtained_at: '2026-12-01', created_by: 'fx', ...extra };
    const k = Object.keys(r);
    return c.query(`INSERT INTO estatenex_contacts (${k.join(',')}) VALUES (${k.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, k.map((x) => r[x]));
  };
  await expect('a contact with no source reference', '23514', () => contact({ source_ref: '  ' }));
  await expect('a commercial-provider contact with no founder approval reference', '23514', () => contact({ source_kind: 'commercial_provider', channel: 'phone', value: '(847) 555-0100' }));
  await expect('a malformed email', '23514', () => contact({ channel: 'email', value: 'not-an-address' }));
  await expect('a phone number with too few digits', '23514', () => contact({ channel: 'phone', value: '555-0100' }));
  await expect('consent "obtained" with no consent reference', '23514', () => contact({ consent_status: 'obtained' }));
  await expect('a contact verified with no verifier', '23514', () => contact({ verified_at: '2026-12-02' }));
  const mail = (await allowed('a mailing address from the recorded deed, with its source', () => contact({ verified_at: '2026-12-02', verified_by: 'fx-analyst', consent_status: 'not_required' }))).rows[0].id;
  const unverifiedMail = (await allowed('a second, unverified mailing address', () => contact({ value: 'PO Box 1, Zion IL 60099', source_ref: 'FX tax bill', consent_status: 'not_required' }))).rows[0].id;
  const strangersMail = (await allowed("another party's verified mailing address", () => contact({ party_id: stranger, verified_at: '2026-12-02', verified_by: 'fx', consent_status: 'not_required' }))).rows[0].id;

  // ── ownership: taxpayer is not owner; a verified owner needs the deed ──
  const own = (role, status, deed, name = 'FX OWNER ONE') => c.query(
    `INSERT INTO estatenex_ownership_records (property_id,owner_name,role,party_id,instrument_ref,source_id,verification_status,verified_by,verified_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,${status === 'verified' ? `'fx-analyst',NOW()` : 'NULL,NULL'})`, [p1, name, role, owner, deed, src, status]);
  await expect('a recorded owner marked verified with no deed reference', '23514', () => own('recorded_owner', 'verified', null));
  // Directive 006 §5 tightened this rule: a deed reference alone no longer verifies. A verified recorded
  // owner exists only as the product of a reviewed ownership verification (check-estatenex-readiness-db.js).
  await expect('a recorded owner marked verified with only a deed reference (Directive 006 §5)', '23514', () => own('recorded_owner', 'verified', 'FX DOC 2019-000123'));
  await allowed('a recorded owner taken from a recorded deed, unverified', () => own('recorded_owner', 'unverified', 'FX DOC 2019-000123'));
  await allowed('a taxpayer of record kept in its own role', () => own('taxpayer_of_record', 'unverified', null, 'FX TAXPAYER'));
  await allowed('an occupant and a borrower are distinct roles', async () => { await own('occupant', 'unverified', null, 'FX OCCUPANT'); await own('borrower', 'unverified', null); });
  await expect('an unknown ownership role', '23514', () => own('owner_maybe', 'unverified', null));
  await allowed('a second, different recorded owner name from another document', () => own('recorded_owner', 'unverified', 'FX DOC 2024-000999', 'FX DIFFERENT NAME'));
  const conflict = await one(`SELECT distinct_owner_names FROM estatenex_ownership_conflicts WHERE property_id=$1`, [p1]);
  if (conflict && conflict.distinct_owner_names === 2) ok('the conflict view surfaces two recorded owner names for one property'); else bad(`conflict view: ${JSON.stringify(conflict)}`);

  // ── deals: leaseback structures, compliance review before Outreach Approved ──
  await expect('an Illinois deal created with a lease-back structure', '23514',
    () => c.query(`INSERT INTO estatenex_deals (property_id,strategy,jurisdiction,created_by,terms) VALUES ($1,'fix_and_flip','IL','fx','{"structure":"leaseback"}')`, [p1]));
  const deal = await id(`INSERT INTO estatenex_deals (property_id,strategy,jurisdiction,created_by) VALUES ($1,'fix_and_flip','IL','fx') RETURNING id`, [p1]);
  await expect('amending an Illinois deal to a repurchase-option structure', '23514',
    () => c.query(`UPDATE estatenex_deals SET terms='{"structure":"repurchase_option"}' WHERE id=$1`, [deal]));
  const stage = (st, reason) => c.query(`UPDATE estatenex_deals SET stage=$2${reason ? ', transition_reason=$3' : ''} WHERE id=$1`, reason ? [deal, st, reason] : [deal, st]);
  const approve = (action, v = 1) => c.query(`INSERT INTO estatenex_approval_refs (deal_id,action,deal_version,requested_by,status,decided_by,decided_at)
     VALUES ($1,$2,$3,'fx-requester','approved','fx-founder',NOW())`, [deal, action, v]);
  const outbound = (extra = {}) => {
    const r = { deal_id: deal, party_id: owner, contact_id: mail, channel: 'mail', direction: 'outbound', occurred_at: '2026-12-07T15:00:00Z', outcome: 'other', logged_by: 'fx', ...extra };
    const k = Object.keys(r);
    return c.query(`INSERT INTO estatenex_outreach_log (${k.join(',')}) VALUES (${k.map((_, i) => `$${i + 1}`).join(',')})`, k.map((x) => r[x]));
  };
  await expect('logging an outbound contact for a deal still at Discovered', '23514', () => outbound());
  await allowed('an INBOUND contact can be logged at any stage (the owner called us)', () => outbound({ direction: 'inbound', deal_id: null, contact_id: null, outcome: 'spoke' }));
  await expect('an outbound contact that names no contact used', '23514', () => outbound({ contact_id: null }));
  for (const st of ['ownership_research', 'owner_verified', 'contact_verification', 'underwriting', 'compliance_review']) await stage(st);
  await approve('enter:outreach_approved');
  await expect('entering Outreach Approved with a founder approval but NO compliance review', '23514', () => stage('outreach_approved'));
  const review = (result, findings, counsel) => c.query(`INSERT INTO estatenex_compliance_reviews (deal_id,deal_version,rules_version,findings,result,counsel_ref,reviewed_by)
     VALUES ($1,1,'compliance.il.test',$2,$3,$4,'fx-reviewer')`, [deal, JSON.stringify(findings), result, counsel]);
  await expect('a compliance review that PASSES over a blocking finding', '23514', () => review('pass', [{ code: 'MRFA_CONVEYANCE_STRUCTURE', severity: 'block' }], 'FX-COUNSEL'));
  await c.query(`INSERT INTO estatenex_distress_signals (property_id,signal,signal_date,source_id) VALUES ($1,'lis_pendens','2026-10-01',$2)`, [p1, src]);
  await review('pass', [{ code: 'MRFA_DISTRESSED_PROPERTY', severity: 'requires_counsel' }], null);
  await expect('Outreach Approved on a lis pendens property with a review that carries NO counsel reference', '23514', () => stage('outreach_approved'));
  await allowed('Outreach Approved with the approval and a passing review carrying counsel\'s reference', async () => {
    await review('pass', [{ code: 'MRFA_DISTRESSED_PROPERTY', severity: 'requires_counsel' }], 'FX-COUNSEL-7');
    await stage('outreach_approved');
  });
  await expect('rewriting a compliance review', '23514', () => c.query(`UPDATE estatenex_compliance_reviews SET counsel_ref='x' WHERE deal_id=$1`, [deal]));

  // ── outreach gates ──
  await expect('outbound while Illinois seller outreach is DISABLED', '23514', () => outbound());
  await c.query(`UPDATE estatenex_jurisdiction_gates SET status='allowed', counsel_ref='FX-COUNSEL-1' WHERE jurisdiction='IL' AND activity='seller_outreach'`);
  await expect('outbound to an UNVERIFIED contact', '23514', () => outbound({ contact_id: unverifiedMail }));
  await expect("outbound to ANOTHER party's contact", '23514', () => outbound({ contact_id: strangersMail }));
  await expect('outbound on a channel the contact is not', '23514', () => outbound({ channel: 'email' }));
  const phone = (await allowed('a verified phone number the owner provided, consent not yet obtained', () => contact({ channel: 'phone', value: '(847) 555-0142', source_kind: 'owner_provided', source_ref: 'FX inbound call 2026-12-07', verified_at: '2026-12-07', verified_by: 'fx' }))).rows[0].id;
  await expect('outbound to a phone with consent required but not obtained', '23514', () => outbound({ contact_id: phone, channel: 'phone' }));
  await allowed('outbound to a verified mailing address with every gate open', () => outbound({ outcome: 'no_answer' }));
  await allowed('the owner opts out', () => outbound({ outcome: 'opt_out' }));
  const sup = await one(`SELECT COUNT(*)::int n FROM estatenex_contact_suppressions WHERE party_id=$1 AND reason='opt_out'`, [owner]);
  if (sup.n === 1) ok('the opt-out wrote a suppression in the same transaction'); else bad(`suppressions after opt-out: ${sup.n}`);
  await expect('any further outbound contact to the opted-out owner', '23514', () => outbound({ outcome: 'no_answer' }));
  await expect('deleting the suppression', '23514', () => c.query(`DELETE FROM estatenex_contact_suppressions WHERE party_id=$1`, [owner]));
  await expect('editing the outreach log', '23514', () => c.query(`UPDATE estatenex_outreach_log SET outcome='interested' WHERE party_id=$1`, [owner]));

  // ── records ──
  await expect('a BLOCKED offer analysis that names nothing missing', '23514',
    () => c.query(`INSERT INTO estatenex_offer_analyses (property_id,engine_version,inputs,result,status,created_by) VALUES ($1,'t','{}','{"missing":[]}','blocked','fx')`, [p1]));
  const oa = await id(`INSERT INTO estatenex_offer_analyses (property_id,engine_version,inputs,result,status,created_by) VALUES ($1,'t','{}','{"missing":[]}','preliminary','fx') RETURNING id`, [p1]);
  await expect('rewriting an offer analysis', '23514', () => c.query(`UPDATE estatenex_offer_analyses SET status='approvable' WHERE id=$1`, [oa]));
  await c.query(`INSERT INTO estatenex_foreclosure_cases (property_id,state,county,case_number,filed_on,source_id) VALUES ($1,'IL','Lake','FX-2026-CH-1',  '2026-03-02',$2)`, [p1, src]);
  await expect('the same foreclosure case recorded twice', '23505',
    () => c.query(`INSERT INTO estatenex_foreclosure_cases (property_id,state,county,case_number,source_id) VALUES ($1,'IL','Lake','FX-2026-CH-1',$2)`, [p1, src]));
  await expect('a foreclosure case marked verified with no verifier', '23514',
    () => c.query(`INSERT INTO estatenex_foreclosure_cases (property_id,state,county,case_number,source_id,verification_status) VALUES ($1,'IL','Lake','FX-2',$2,'verified')`, [p1, src]));
  const audit = await one(`SELECT COUNT(*)::int n FROM estatenex_audit_log WHERE table_name IN ('estatenex_contacts','estatenex_outreach_log','estatenex_contact_suppressions') AND actor='fx-actor'`);
  if (audit.n >= 5) ok(`contacts, outreach and suppressions are audited with the actor (${audit.n} rows)`); else bad(`audit rows: ${audit.n}`);

  await c.query('ROLLBACK');
  c.release();
  await pool.end();
}

main()
  .catch((e) => { bad(`harness error: ${e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : e}`); })
  .finally(() => {
    stopTlsCluster();
    console.log(fail ? `\nFAIL — ${fail} rule${fail === 1 ? '' : 's'} did not hold` : '\nPASS — the early acquisition rules hold in the database');
    process.exit(fail ? 1 : 0);
  });
