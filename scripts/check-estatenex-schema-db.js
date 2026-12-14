#!/usr/bin/env node
// ── DOES THE ESTATENEX SCHEMA ENFORCE WHAT ITS HEADER CLAIMS? ─────────────────
//
//   node scripts/check-estatenex-schema-db.js     exit 0 = every rule holds · 1 = one does not · 3 = not executed
//
// src/lib/estatenex/schema.js claims eight rules are enforced BY THE DATABASE. Each claim is attacked
// here against a real, fully migrated server. Every attack runs in its own SAVEPOINT, and a refusal
// only counts if it carries the SQLSTATE that rule should produce — a 25P02 ("transaction aborted")
// is reported as a broken check, never as a refusal (the K1 lesson, validate-k1-deployed.js).
//
// Then: idempotency (apply twice, compare the catalogue), seed preservation (a changed gate survives a
// re-run), rollback refusals, rollback scope (only estatenex_ objects go), and re-apply after rollback.
'use strict';

const path = require('path');
const { execFileSync } = require('child_process');
const { notExecuted } = require('./lib/pg-cluster');
const { startTlsCluster, stopTlsCluster } = require('./lib/pg-tls-cluster');
const schema = require('../src/lib/estatenex/schema');
const acquisition = require('../src/lib/estatenex/acquisition-schema');
const pilot = require('../src/lib/estatenex/pilot-schema');
const readiness = require('../src/lib/estatenex/readiness-schema');

const ROOT = path.join(__dirname, '..');
const PORT = 55993;
let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { fail++; console.log(`  FAIL  ${m}`); };

function node(script, args, env) {
  try {
    return { code: 0, out: execFileSync(process.execPath, [script, ...args], { cwd: ROOT, env, encoding: 'utf8', stdio: 'pipe' }) };
  } catch (e) { return { code: e.status === undefined ? 1 : e.status, out: `${e.stdout || ''}${e.stderr || ''}` }; }
}

async function main() {
  const db = startTlsCluster(PORT, 'enschema-');
  if (!db) notExecuted('no Postgres server available — the EstateNex schema check needs a real cluster');
  const env = { ...process.env, DATABASE_URL: db.url, DATABASE_CA_CERT_FILE: db.ca, JWT_SECRET: 'enschema-only',
    ADMIN_EMAIL: 'enschema@example.invalid', ADMIN_PASSWORD: 'EnSchema-Only-91' };
  delete env.MIGRATION_DATABASE_URL;

  const m = node('scripts/migrate.js', [], env);
  if (m.code === 0 && /EstateNex data foundation \(v1\)/.test(m.out)) ok('the real migration runner applied the EstateNex step');
  else { bad(`migrate.js exit ${m.code}: ${m.out.slice(-600)}`); return; }

  const fs = require('fs');
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: db.url, ssl: { ca: fs.readFileSync(db.ca, 'utf8'), rejectUnauthorized: true } });
  const Q = (sql, p) => pool.query(sql, p);

  // ── 1. every table exists; the seeds are there ─────────────────────────────
  const present = (await Q(`SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name LIKE 'estatenex\\_%'`)).rows.map((r) => r.table_name);
  const missing = schema.CREATED_TABLES.filter((t) => !present.includes(t));
  if (!missing.length) ok(`all ${schema.CREATED_TABLES.length} EstateNex tables exist`); else bad(`missing: ${missing.join(', ')}`);
  const gates = Object.fromEntries((await Q(`SELECT activity, status FROM estatenex_jurisdiction_gates WHERE jurisdiction='IL'`)).rows.map((r) => [r.activity, r.status]));
  if (gates.seller_outreach === 'disabled' && gates.assignment === 'disabled' && gates.discovery === 'allowed' && gates.research === 'allowed')
    ok('Illinois gates seeded: discovery/research allowed, seller outreach and assignment DISABLED');
  else bad(`IL gates wrong: ${JSON.stringify(gates)}`);
  const enabled = (await Q(`SELECT COUNT(*)::int n FROM estatenex_sources WHERE collection_enabled`)).rows[0].n;
  const nsrc = (await Q(`SELECT COUNT(*)::int n FROM estatenex_sources`)).rows[0].n;
  if (nsrc === schema.SOURCE_REGISTRY_SEED.length + acquisition.ACQUISITION_SOURCE_SEED.length + pilot.PILOT_SOURCE_SEED.length + require('../src/lib/estatenex/operations-schema').SEED_SOURCE_KEYS.length && enabled === 0) ok(`${nsrc} sources registered, none enabled for collection`);
  else bad(`sources: ${nsrc} registered, ${enabled} enabled`);

  // ── 2. the attacks ─────────────────────────────────────────────────────────
  const c = await pool.connect();
  await c.query('BEGIN');
  let sp = 0;
  async function expect(label, sqlstate, fn) {
    const name = `sp${++sp}`;
    await c.query(`SAVEPOINT ${name}`);
    try {
      await fn();
      await c.query(`ROLLBACK TO SAVEPOINT ${name}`);
      bad(`${label} — was ACCEPTED`);
    } catch (e) {
      await c.query(`ROLLBACK TO SAVEPOINT ${name}`);
      if (e.code === '25P02') bad(`${label} — BROKEN CHECK: transaction was already aborted (25P02)`);
      else if (e.code === sqlstate) ok(`${label} — refused (${sqlstate})`);
      else bad(`${label} — refused for the WRONG reason: ${e.code} ${e.message.slice(0, 120)}`);
    }
  }
  async function allowed(label, fn) {
    const name = `sp${++sp}`;
    await c.query(`SAVEPOINT ${name}`);
    try { const r = await fn(); await c.query(`RELEASE SAVEPOINT ${name}`); ok(label); return r; }
    catch (e) { await c.query(`ROLLBACK TO SAVEPOINT ${name}`); bad(`${label} — refused: ${e.code} ${e.message.slice(0, 140)}`); return null; }
  }
  const one = async (sql, p) => (await c.query(sql, p)).rows[0];

  const src = (await one(`SELECT id FROM estatenex_sources WHERE key='il_lake_sheriff_sales'`)).id;
  const src2 = (await one(`SELECT id FROM estatenex_sources WHERE key='il_lake_parcels'`)).id;
  const user = (await one(`SELECT id FROM users ORDER BY id LIMIT 1`)).id;

  // sources
  await expect('enabling collection on a source still pending review', '23514',
    () => c.query(`UPDATE estatenex_sources SET collection_enabled = TRUE WHERE id = $1`, [src]));
  await expect('enabling collection on a PAID source even if authorised', '23514',
    () => c.query(`INSERT INTO estatenex_sources (key,name,kind,access_method,access_status,cost_class,collection_enabled)
                   VALUES ('fx_paid','FX','commercial','api','authorized','paid',TRUE)`));
  await expect('enabling an AUTHORISED source with no permitted-usage statement or terms review', '23514',
    () => c.query(`UPDATE estatenex_sources SET access_status='authorized', collection_enabled=TRUE WHERE id=$1`, [src2]));
  await expect('enabling a manual-only source', '23514',
    () => c.query(`UPDATE estatenex_sources SET access_status='authorized', collection_enabled=TRUE WHERE key='il_dupage_sheriff_sales'`));

  // identity
  const p1 = await allowed('a provisional property with an unverified parcel id is accepted', async () =>
    (await one(`INSERT INTO estatenex_properties (state,county,normalized_address,parcel_id) VALUES ('IL','Lake','100 EXAMPLE RIDGE DR, ZION, IL 60099','FX0001') RETURNING id`)).id);
  const p1dup = await allowed('a SECOND provisional row for the same parcel is accepted (dedup resolves it)', async () =>
    (await one(`INSERT INTO estatenex_properties (state,county,normalized_address,parcel_id) VALUES ('IL','Lake','100 EXAMPLE RIDGE DRIVE ZION IL 60099','FX0001') RETURNING id`)).id);
  await expect('marking a property verified without a parcel id', '23514',
    () => c.query(`INSERT INTO estatenex_properties (state,county,normalized_address,identity_status,identity_source_id,identity_verified_by,identity_verified_at)
                   VALUES ('IL','Lake','FX NO PIN','verified',$1,'fx',NOW())`, [src2]));
  await expect('marking a property verified with no source or verifier', '23514',
    () => c.query(`UPDATE estatenex_properties SET identity_status='verified' WHERE id=$1`, [p1]));
  await allowed('verifying the first row against the parcel source', () =>
    c.query(`UPDATE estatenex_properties SET identity_status='verified', identity_source_id=$2, identity_verified_by='fx', identity_verified_at=NOW() WHERE id=$1`, [p1, src2]));
  await expect('a second VERIFIED row for the same state/county/parcel', '23505',
    () => c.query(`UPDATE estatenex_properties SET identity_status='verified', identity_source_id=$2, identity_verified_by='fx', identity_verified_at=NOW() WHERE id=$1`, [p1dup, src2]));
  await expect('marking a row merged without naming what it merged into', '23514',
    () => c.query(`UPDATE estatenex_properties SET identity_status='merged' WHERE id=$1`, [p1dup]));
  await allowed('merging the duplicate into the verified row', () =>
    c.query(`UPDATE estatenex_properties SET identity_status='merged', merged_into_id=$2 WHERE id=$1`, [p1dup, p1]));

  // facts
  await expect('a monetary fact with an unrecognised money kind ("price")', '23514',
    () => c.query(`INSERT INTO estatenex_property_facts (property_id,fact_class,field,value_numeric,currency,source_id) VALUES ($1,'monetary','price',100000,'USD',$2)`, [p1, src]));
  await expect('an opening bid recorded as a characteristic instead of money', '23514',
    () => c.query(`INSERT INTO estatenex_property_facts (property_id,fact_class,field,value_numeric,source_id) VALUES ($1,'characteristic','opening_bid',100000,$2)`, [p1, src]));
  await expect('a monetary fact with no currency', '23514',
    () => c.query(`INSERT INTO estatenex_property_facts (property_id,fact_class,field,value_numeric,source_id) VALUES ($1,'monetary','opening_bid',100000,$2)`, [p1, src]));
  const f1 = await allowed('an opening bid and an assessed value stored as distinct money kinds', async () => {
    await c.query(`INSERT INTO estatenex_property_facts (property_id,fact_class,field,value_numeric,currency,source_id) VALUES ($1,'monetary','assessed_value',61000,'USD',$2)`, [p1, src2]);
    return (await one(`INSERT INTO estatenex_property_facts (property_id,fact_class,field,value_numeric,currency,source_id) VALUES ($1,'monetary','opening_bid',182000,'USD',$2) RETURNING id`, [p1, src])).id;
  });
  await allowed('two sources disagreeing on bedrooms coexist as separate facts', async () => {
    await c.query(`INSERT INTO estatenex_property_facts (property_id,fact_class,field,value_numeric,source_id) VALUES ($1,'characteristic','bedrooms',3,$2)`, [p1, src]);
    await c.query(`INSERT INTO estatenex_property_facts (property_id,fact_class,field,value_numeric,source_id) VALUES ($1,'characteristic','bedrooms',4,$2)`, [p1, src2]);
  });
  const nb = (await one(`SELECT COUNT(*)::int n FROM estatenex_property_current_facts WHERE property_id=$1 AND field='bedrooms'`, [p1])).n;
  if (nb === 2) ok('the current-facts view keeps BOTH conflicting values, one per source'); else bad(`current-facts view shows ${nb} bedroom facts, expected 2`);
  await expect('editing the value of an existing fact', '23514',
    () => c.query(`UPDATE estatenex_property_facts SET value_numeric = 1 WHERE id=$1`, [f1]));
  await expect('deleting a fact', '23514', () => c.query(`DELETE FROM estatenex_property_facts WHERE id=$1`, [f1]));
  await expect('a fact marked verified with nobody named as verifier', '23514',
    () => c.query(`UPDATE estatenex_property_facts SET verification_status='verified' WHERE id=$1`, [f1]));
  await allowed('superseding a fact with a newer one (history kept)', async () => {
    const f2 = (await one(`INSERT INTO estatenex_property_facts (property_id,fact_class,field,value_numeric,currency,source_id) VALUES ($1,'monetary','opening_bid',175000,'USD',$2) RETURNING id`, [p1, src])).id;
    await c.query(`UPDATE estatenex_property_facts SET verification_status='superseded', superseded_by_id=$2 WHERE id=$1`, [f1, f2]);
  });

  // parcel matching (Directive 002 §4B)
  await expect('a parcel match marked VERIFIED on an address-only lookup', '23514',
    () => c.query(`INSERT INTO estatenex_parcel_matches (property_id,source_id,method,outcome,queried_value,candidate_pins) VALUES ($1,$2,'address','verified','1 FX ST','{FX0001}')`, [p1, src2]));
  await expect('an UNRESOLVED match that lists candidates', '23514',
    () => c.query(`INSERT INTO estatenex_parcel_matches (property_id,source_id,method,outcome,queried_value,candidate_pins) VALUES ($1,$2,'address','unresolved','1 FX ST','{FX0001}')`, [p1, src2]));
  await allowed('a CONFLICT match keeps every candidate PIN', () =>
    c.query(`INSERT INTO estatenex_parcel_matches (property_id,source_id,method,outcome,queried_value,candidate_pins) VALUES ($1,$2,'address','conflict','1 FX ST','{FX0001,FX0002}')`, [p1, src2]));
  await expect('altering a recorded parcel match', '23514',
    () => c.query(`UPDATE estatenex_parcel_matches SET outcome='verified' WHERE property_id=$1`, [p1]));
  await expect('altering a stored snapshot', '23514', async () => {
    const r = (await one(`INSERT INTO estatenex_source_records (source_id,external_id,record_kind,content_sha256,current_payload) VALUES ($1,'FX-SNAP','auction',repeat('d',64),'{}') RETURNING id`, [src])).id;
    await c.query(`INSERT INTO estatenex_source_record_snapshots (source_record_id,content_sha256,payload) VALUES ($1,repeat('d',64),'{}')`, [r]);
    await c.query(`UPDATE estatenex_source_record_snapshots SET payload='{"x":1}' WHERE source_record_id=$1`, [r]);
  });

  // liens
  await expect('a lien payoff amount with no date or document', '23514',
    () => c.query(`INSERT INTO estatenex_liens (property_id,lien_type,recorded_amount,verified_payoff_amount,source_id) VALUES ($1,'mortgage',200000,150000,$2)`, [p1, src2]));

  // valuations
  await expect('an automated valuation marked verified', '23514',
    () => c.query(`INSERT INTO estatenex_valuations (property_id,valuation_type,amount,as_of,method,confidence,prepared_by,verified,verified_by,verified_at)
                   VALUES ($1,'automated_estimate',250000,CURRENT_DATE,'avm','low','fx',TRUE,'fx',NOW())`, [p1]));
  await expect('a verified ARV resting on fewer than three comparables', '23514',
    () => c.query(`INSERT INTO estatenex_valuations (property_id,valuation_type,amount,as_of,method,confidence,prepared_by,comparable_ids,verified,verified_by,verified_at)
                   VALUES ($1,'arv',250000,CURRENT_DATE,'comps','medium','fx','{1}',TRUE,'fx',NOW())`, [p1]));

  // events append-only
  const ev = await allowed('a property event is recorded', async () =>
    (await one(`INSERT INTO estatenex_property_events (property_id,event_type,source_id) VALUES ($1,'auction_scheduled',$2) RETURNING id`, [p1, src])).id);
  await expect('altering a property event', '23514', () => c.query(`UPDATE estatenex_property_events SET detail='{"x":1}' WHERE id=$1`, [ev]));

  // auctions
  await expect('an opening bid with no observation time', '23514', async () => {
    const r = (await one(`INSERT INTO estatenex_source_records (source_id,external_id,record_kind,content_sha256,current_payload) VALUES ($1,'FX-SR-1','auction',repeat('a',64),'{}') RETURNING id`, [src])).id;
    await c.query(`INSERT INTO estatenex_auctions (property_id,source_id,source_record_id,sale_authority,opening_bid) VALUES ($1,$2,$3,'sheriff',100)`, [p1, src, r]);
  });
  await expect('two source records with the same external id from one source', '23505', async () => {
    await c.query(`INSERT INTO estatenex_source_records (source_id,external_id,record_kind,content_sha256,current_payload) VALUES ($1,'FX-DUP','auction',repeat('b',64),'{}')`, [src]);
    await c.query(`INSERT INTO estatenex_source_records (source_id,external_id,record_kind,content_sha256,current_payload) VALUES ($1,'FX-DUP','auction',repeat('c',64),'{}')`, [src]);
  });

  // deals: the transition graph, version-bound approvals, jurisdiction gates (Directive 002 §3)
  await c.query(`SET LOCAL estatenex.actor = 'fx-actor'`);
  const approve = (dealId, action, version, extra = '') => c.query(
    `INSERT INTO estatenex_approval_refs (deal_id,action,deal_version,requested_by,status,decided_by,decided_at${extra ? ',expires_at' : ''})
     VALUES ($1,$2,$3,'fx-requester','approved','fx-founder',NOW()${extra ? `,${extra}` : ''}) RETURNING id`, [dealId, action, version]);
  // The early-acquisition module (applied by the same migration chain) also requires a passing
  // compliance review to enter outreach_approved. Every fixture deal gets one per version up front, so
  // each check below is refused for the reason it names — the approval rules — and not for that one.
  const passReviews = async (dealId) => {
    for (const v of [1, 2, 3]) await c.query(`INSERT INTO estatenex_compliance_reviews (deal_id,deal_version,rules_version,findings,result,counsel_ref,reviewed_by)
      VALUES ($1,$2,'fixture','[]','pass','FX-COUNSEL','fx-reviewer')`, [dealId, v]);
  };
  const stage = (dealId, st, reason) => c.query(`UPDATE estatenex_deals SET stage=$2${reason ? ', transition_reason=$3' : ''} WHERE id=$1`,
    reason ? [dealId, st, reason] : [dealId, st]);
  const deal = await allowed('a wholesale deal is created at discovered', async () =>
    (await one(`INSERT INTO estatenex_deals (property_id,strategy,jurisdiction,created_by) VALUES ($1,'wholesale','IL','fx') RETURNING id`, [p1])).id);
  await passReviews(deal);
  await expect('creating a deal in any stage other than discovered', '23514',
    () => c.query(`INSERT INTO estatenex_deals (property_id,strategy,jurisdiction,stage,created_by) VALUES ($1,'fix_and_flip','IL','ownership_research','fx')`, [p1]));
  await expect('skipping ahead: discovered → underwriting is not an edge', '23514', () => stage(deal, 'underwriting'));
  await allowed('normal steps: discovered → … → compliance_review', async () => {
    for (const st of ['ownership_research', 'owner_verified', 'contact_verification', 'underwriting', 'compliance_review']) await stage(deal, st);
  });
  await expect('entering outreach_approved with no approval', '23514', () => stage(deal, 'outreach_approved'));
  await expect('entering outreach_approved with only a REQUESTED approval', '23514', async () => {
    await c.query(`INSERT INTO estatenex_approval_refs (deal_id,action,deal_version,requested_by) VALUES ($1,'enter:outreach_approved',1,'fx-a')`, [deal]);
    await stage(deal, 'outreach_approved');
  });
  await expect('approving your own request', '23514',
    () => c.query(`INSERT INTO estatenex_approval_refs (deal_id,action,deal_version,requested_by,status,decided_by,decided_at) VALUES ($1,'enter:outreach_approved',1,'fx-a','approved','fx-a',NOW())`, [deal]));
  await expect('an approval for a DIFFERENT action (offer) used to enter outreach_approved', '23514', async () => {
    await approve(deal, 'enter:offer_approved', 1); await stage(deal, 'outreach_approved');
  });
  const other = await allowed('a second deal exists', async () =>
    (await one(`INSERT INTO estatenex_deals (property_id,strategy,jurisdiction,created_by) VALUES ($1,'fix_and_flip','IL','fx') RETURNING id`, [p1])).id);
  await passReviews(other);
  await expect("another deal's approval used for this deal", '23514', async () => {
    await approve(other, 'enter:outreach_approved', 1); await stage(deal, 'outreach_approved');
  });
  await expect('an EXPIRED approval', '23514', async () => {
    await approve(deal, 'enter:outreach_approved', 1, "NOW() - INTERVAL '1 minute'"); await stage(deal, 'outreach_approved');
  });
  await expect('a STALE approval: approved at version 1, then the terms changed (version 2)', '23514', async () => {
    await approve(deal, 'enter:outreach_approved', 1);
    await c.query(`UPDATE estatenex_deals SET terms='{"offer_price": 95000}' WHERE id=$1`, [deal]);
    await stage(deal, 'outreach_approved');
  });
  await expect('changing terms and stage in one statement', '23514', async () => {
    await approve(deal, 'enter:outreach_approved', 2);
    await c.query(`UPDATE estatenex_deals SET terms='{"offer_price": 1}', stage='outreach_approved' WHERE id=$1`, [deal]);
  });
  const usedApproval = await allowed('entering outreach_approved with an approval for THIS deal, action and version', async () => {
    const id = (await approve(deal, 'enter:outreach_approved', 1)).rows[0].id;
    await stage(deal, 'outreach_approved');
    return id;
  });
  const used = (await one(`SELECT consumed_at IS NOT NULL AS used FROM estatenex_approval_refs WHERE id=$1`, [usedApproval])).used;
  if (used) ok('the approval was consumed by the transition it authorised'); else bad('the approval was not marked consumed');
  await expect('altering a decided approval (re-dating it)', '23514',
    () => c.query(`UPDATE estatenex_approval_refs SET decided_at = NOW() + INTERVAL '1 day' WHERE id=$1`, [usedApproval]));
  await expect('repointing an approval at another deal', '23514',
    () => c.query(`UPDATE estatenex_approval_refs SET deal_id=$2 WHERE id=$1`, [usedApproval, other]));
  await expect('a backward EXCEPTION move with a reason but no approval', '23514',
    () => stage(deal, 'ownership_research', 'title search reopened'));
  await expect('a backward EXCEPTION move with an approval but no reason', '23514', async () => {
    await approve(deal, 'exception:outreach_approved>ownership_research', 1); await stage(deal, 'ownership_research');
  });
  await allowed('a backward EXCEPTION move with its own approval and a reason', async () => {
    await approve(deal, 'exception:outreach_approved>ownership_research', 1);
    await stage(deal, 'ownership_research', 'title search reopened');
  });
  await expect('re-entering outreach_approved by REUSING the consumed approval', '23514', async () => {
    for (const st of ['owner_verified', 'contact_verification', 'underwriting', 'compliance_review', 'outreach_approved']) await stage(deal, st);
  });
  await expect('a TERMINAL move without a reason', '23514', () => stage(other, 'withdrawn'));
  await allowed('a TERMINAL move with a reason, then archive', async () => {
    await stage(other, 'withdrawn', 'seller sold elsewhere'); await stage(other, 'archived');
  });
  await expect('leaving archived (final)', '23514', () => stage(other, 'ownership_research', 'reopen'));
  await expect('a deal in an unknown stage', '23514', () => stage(deal, 'won'));
  // 'postponed' is the one resumable exit; resuming is an approved exception with a reason
  const d4 = await allowed('a deal is postponed with a reason', async () => {
    const id = (await one(`INSERT INTO estatenex_deals (property_id,strategy,jurisdiction,created_by) VALUES ($1,'fix_and_flip','IL','fx') RETURNING id`, [p1])).id;
    await stage(id, 'ownership_research'); await stage(id, 'owner_verified');
    await stage(id, 'postponed', 'auction rescheduled; owner asked to revisit in March');
    return id;
  });
  await expect('resuming a postponed deal without an approval', '23514', () => stage(d4, 'owner_verified', 'revisiting'));
  await expect('resuming a postponed deal straight into a gated stage', '23514', async () => {
    await approve(d4, 'exception:postponed>offer_approved', 1); await stage(d4, 'offer_approved', 'skip');
  });
  await allowed('resuming a postponed deal where it stopped, with its approval and a reason', async () => {
    await approve(d4, 'exception:postponed>owner_verified', 1); await stage(d4, 'owner_verified', 'owner asked us to revisit');
  });
  await allowed("a seller's refusal is recorded as declined, distinct from our own rejection", async () => {
    await stage(d4, 'declined', 'owner not interested in selling');
  });

  // jurisdiction gates, reached through legitimate approvals
  const d3 = await allowed('a third (wholesale) deal walks to outreach_approved with a proper approval', async () => {
    const id = (await one(`INSERT INTO estatenex_deals (property_id,strategy,jurisdiction,created_by) VALUES ($1,'wholesale','IL','fx') RETURNING id`, [p1])).id;
    await passReviews(id);
    for (const st of ['ownership_research', 'owner_verified', 'contact_verification', 'underwriting', 'compliance_review']) await stage(id, st);
    await approve(id, 'enter:outreach_approved', 1); await stage(id, 'outreach_approved');
    return id;
  });
  await expect('moving to contacted while Illinois seller outreach is DISABLED', '23514', () => stage(d3, 'contacted'));
  await expect('enabling Illinois assignment without a counsel reference', '23514',
    () => c.query(`UPDATE estatenex_jurisdiction_gates SET status='allowed' WHERE jurisdiction='IL' AND activity='assignment'`));
  await allowed('with outreach allowed (counsel reference recorded, inside this rolled-back transaction), contacted → interested_seller → offer_prepared', async () => {
    await c.query(`UPDATE estatenex_jurisdiction_gates SET status='allowed', counsel_ref='FX-COUNSEL-1' WHERE jurisdiction='IL' AND activity='seller_outreach'`);
    await stage(d3, 'contacted'); await stage(d3, 'interested_seller'); await stage(d3, 'offer_prepared');
    await approve(d3, 'enter:offer_approved', 1); await stage(d3, 'offer_approved');
  });
  await expect('amending terms after offer_approved WITHOUT an amendment approval', '23514',
    () => c.query(`UPDATE estatenex_deals SET terms='{"assignment_fee": 15000}' WHERE id=$1`, [d3]));
  await allowed('amending terms after offer_approved WITH an amendment approval of the current version (→ v2)', async () => {
    await approve(d3, 'amend', 1);
    await c.query(`UPDATE estatenex_deals SET terms='{"assignment_fee": 12000}' WHERE id=$1`, [d3]);
  });
  const v = (await one(`SELECT version FROM estatenex_deals WHERE id=$1`, [d3])).version;
  if (v === 2) ok('the amendment bumped the deal to version 2'); else bad(`deal version after amendment: ${v}`);
  await expect('a wholesale deal under contract while Illinois assignment is DISABLED', '23514', async () => { await stage(d3, 'negotiation'); await stage(d3, 'under_contract'); });
  await expect('closing with no acquiring legal entity', '23514', async () => {
    await c.query(`ALTER TABLE estatenex_deals DISABLE TRIGGER trg_estatenex_deals_gate`);
    try { await c.query(`UPDATE estatenex_deals SET stage='closed' WHERE id=$1`, [d3]); }
    finally { /* the savepoint rollback restores the trigger */ }
  });
  const hist = (await c.query(`SELECT from_stage, to_stage, kind, reason, changed_by, approval_ref_id FROM estatenex_deal_stage_history WHERE deal_id=$1 ORDER BY id`, [deal])).rows;
  const gated = hist.find((h) => h.to_stage === 'outreach_approved');
  const exc = hist.find((h) => h.kind === 'exception');
  if (gated && gated.approval_ref_id && gated.changed_by === 'fx-actor' && exc && exc.reason === 'title search reopened' && exc.approval_ref_id)
    ok(`stage history: ${hist.length} rows, with kind, reason, actor and the approval each gated or exception move relied on`);
  else bad(`stage history: ${JSON.stringify(hist)}`);
  await expect('rewriting stage history', '23514', () => c.query(`UPDATE estatenex_deal_stage_history SET to_stage='closed' WHERE deal_id=$1`, [deal]));
  const nTrans = (await one(`SELECT COUNT(*)::int n FROM estatenex_deal_transitions`)).n;
  const wantTrans = schema.DEAL_TRANSITIONS.length + require('../src/lib/estatenex/operations-schema').EXTRA_TRANSITIONS.length;
  if (nTrans === wantTrans) ok(`the permitted graph holds exactly ${nTrans} transitions (including the judicial-sale close)`); else bad(`graph has ${nTrans}, expected ${wantTrans}`);

  // audit
  const audits = (await one(`SELECT COUNT(*)::int n FROM estatenex_audit_log WHERE table_name='estatenex_deals' AND row_id=$1 AND actor='fx-actor'`, [deal])).n;
  if (audits >= 2) ok(`audit log captured ${audits} deal changes with the actor`); else bad(`audit log has ${audits} deal rows`);
  await expect('deleting an audit row', '23514', () => c.query(`DELETE FROM estatenex_audit_log WHERE table_name='estatenex_deals'`));

  // tasks, holdings
  await expect('a research task marked done with no completion time', '23514',
    () => c.query(`INSERT INTO estatenex_research_tasks (property_id,task_type,title,status,created_by) VALUES ($1,'title_search','FX','done','fx')`, [p1]));

  await c.query('ROLLBACK');
  c.release();

  // ── 3. idempotency: apply again, the catalogue must not change ─────────────
  const catalogue = async () => (await Q(`
    SELECT string_agg(x, '|' ORDER BY x) s FROM (
      SELECT 'col:'||table_name||'.'||column_name||':'||data_type x FROM information_schema.columns WHERE table_name LIKE 'estatenex\\_%'
      UNION ALL SELECT 'con:'||conname FROM pg_constraint WHERE conrelid::regclass::text LIKE 'estatenex\\_%'
      UNION ALL SELECT 'trg:'||tgname FROM pg_trigger WHERE NOT tgisinternal AND tgrelid::regclass::text LIKE 'estatenex\\_%'
      UNION ALL SELECT 'idx:'||indexname FROM pg_indexes WHERE tablename LIKE 'estatenex\\_%') t`)).rows[0].s;
  // A decision made after the first apply must SURVIVE a re-run.
  await Q(`UPDATE estatenex_jurisdiction_gates SET basis='changed by a person after migration', decided_by='fx-founder' WHERE jurisdiction='IL' AND activity='modeling'`);
  const before = await catalogue();
  const again = node('scripts/migrate-estatenex.js', ['--apply'], env);
  const after = await catalogue();
  if (again.code === 0 && before === after) ok('re-applying is idempotent: identical columns, constraints, triggers and indexes');
  else bad(`re-apply exit ${again.code}; catalogue ${before === after ? 'same' : 'CHANGED'} ${again.out.slice(-300)}`);
  const kept = (await Q(`SELECT decided_by FROM estatenex_jurisdiction_gates WHERE jurisdiction='IL' AND activity='modeling'`)).rows[0].decided_by;
  if (kept === 'fx-founder') ok('a gate decision changed after migration survives the re-run'); else bad(`gate decision overwritten: ${kept}`);
  const chk = node('scripts/migrate-estatenex.js', ['--check'], env);
  if (chk.code === 0) ok('--check reports the schema present'); else bad(`--check exit ${chk.code}`);

  // ── 4. rollback ─────────────────────────────────────────────────────────────
  const r0 = node('scripts/migrate-estatenex.js', ['--rollback'], env);
  if (r0.code === 2 && /REFUSED/.test(r0.out)) ok('rollback without the acknowledgement flag is refused'); else bad(`unacknowledged rollback exit ${r0.code}`);
  await Q(`INSERT INTO estatenex_properties (state,county,normalized_address) VALUES ('IL','Lake','FX EVIDENCE ROW')`);
  const r1 = node('scripts/migrate-estatenex.js', ['--rollback', '--i-understand-this-deletes-estatenex-data'], env);
  if (r1.code === 2 && /non-seed data/.test(r1.out)) ok('rollback refuses while collected data exists'); else bad(`rollback with data exit ${r1.code}: ${r1.out.slice(-200)}`);
  const usersBefore = (await Q(`SELECT COUNT(*)::int n FROM users`)).rows[0].n;
  const others = (await Q(`SELECT COUNT(*)::int n FROM information_schema.tables WHERE table_schema='public' AND table_name NOT LIKE 'estatenex\\_%'`)).rows[0].n;
  const r2 = node('scripts/migrate-estatenex.js', ['--rollback', '--i-understand-this-deletes-estatenex-data', '--even-with-data'], env);
  const left = (await Q(`SELECT COUNT(*)::int n FROM information_schema.tables WHERE table_schema='public' AND table_name LIKE 'estatenex\\_%'`)).rows[0].n;
  const othersAfter = (await Q(`SELECT COUNT(*)::int n FROM information_schema.tables WHERE table_schema='public' AND table_name NOT LIKE 'estatenex\\_%'`)).rows[0].n;
  const usersAfter = (await Q(`SELECT COUNT(*)::int n FROM users`)).rows[0].n;
  const fns = (await Q(`SELECT COUNT(*)::int n FROM pg_proc WHERE proname LIKE 'estatenex\\_%'`)).rows[0].n;
  if (r2.code === 0 && left === 0 && fns === 0 && others === othersAfter && usersBefore === usersAfter)
    ok(`acknowledged rollback removed every estatenex_ table and function; ${others} other tables and all users untouched`);
  else bad(`rollback: exit ${r2.code}, ${left} estatenex tables left, ${fns} functions left, others ${others}→${othersAfter}, users ${usersBefore}→${usersAfter}`);
  const re = node('scripts/migrate-estatenex.js', ['--apply'], env);
  const back = (await Q(`SELECT COUNT(*)::int n FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name LIKE 'estatenex\\_%'`)).rows[0].n;
  const ops = require('../src/lib/estatenex/operations-schema');
  if (re.code === 0 && back === schema.CREATED_TABLES.length + acquisition.CREATED_TABLES.length + pilot.CREATED_TABLES.length + readiness.CREATED_TABLES.length + ops.CREATED_TABLES.length) ok('re-apply after rollback restores the full schema, all five modules'); else bad(`re-apply after rollback: exit ${re.code}, ${back} tables`);

  await pool.end();
}

main()
  .catch((e) => { bad(`harness error: ${e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : e}`); })
  .finally(() => {
    stopTlsCluster();
    console.log(fail ? `\nFAIL — ${fail} EstateNex schema check(s) failed` : '\nPASS — the EstateNex schema enforces every rule it claims');
    process.exit(fail ? 1 : 0);
  });
