#!/usr/bin/env node
// ── ESTATENEX ACQUISITION READINESS — ON A REAL DATABASE ──────────────────────
//
//   node scripts/check-estatenex-readiness-db.js   exit 0 = every rule holds · 1 = one does not · 3 = not executed
//
// Founder Directive 006: ownership is verified only from an uploaded recorded deed or title commitment,
// reviewed by a second person; a transfer number alone verifies nothing; an older deed cannot displace a
// newer verified owner; comparable reviews are coherent; scoring weights total 100; no state is active
// without a legal approval reference; evidence and reviews are append-only. Each attack runs in its own
// savepoint and must be refused with the expected SQLSTATE. Synthetic data only.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { notExecuted } = require('./lib/pg-cluster');
const { startTlsCluster, stopTlsCluster } = require('./lib/pg-tls-cluster');

const ROOT = path.join(__dirname, '..');
let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { fail++; console.log(`  FAIL  ${m}`); };

async function main() {
  const db = startTlsCluster(55996, 'enready-');
  if (!db) notExecuted('no Postgres server available — the readiness check needs a real cluster');
  const env = { ...process.env, DATABASE_URL: db.url, DATABASE_CA_CERT_FILE: db.ca, JWT_SECRET: 'enready-only',
    ADMIN_EMAIL: 'enready@example.invalid', ADMIN_PASSWORD: 'EnReady-Only-91' };
  delete env.MIGRATION_DATABASE_URL;
  try {
    const out = execFileSync(process.execPath, ['scripts/migrate.js'], { cwd: ROOT, env, encoding: 'utf8', stdio: 'pipe' });
    if (/EstateNex acquisition readiness \(v1\)/.test(out)) ok('the real migration runner applied the readiness step'); else { bad('readiness step not reported'); return; }
  } catch (e) { bad(`migrate failed: ${String(e.stdout || '').slice(-500)}`); return; }

  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: db.url, ssl: { ca: fs.readFileSync(db.ca, 'utf8'), rejectUnauthorized: true } });
  const one = async (sql, p = []) => (await pool.query(sql, p)).rows[0];
  const jur = await one(`SELECT COUNT(*)::int n, COUNT(*) FILTER (WHERE status='research')::int r FROM estatenex_jurisdictions WHERE state IN ('IN','WI','MI','OH')`);
  if (jur.n === 4 && jur.r === 4) ok('IN, WI, MI and OH registered, all at research'); else bad(`jurisdictions ${JSON.stringify(jur)}`);
  const w = await one(`SELECT weights FROM estatenex_scoring_configs ORDER BY id DESC LIMIT 1`);
  if (w && w.weights.profitability === 25 && w.weights.operational_proximity === 5) ok('Directive 006 scoring weights seeded'); else bad(`weights ${JSON.stringify(w)}`);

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
      else bad(`${label} — refused for the WRONG reason: ${e.code} ${e.message.slice(0, 160)}`);
    }
  }
  async function allowed(label, fn) {
    const name = `sp${++sp}`; await c.query(`SAVEPOINT ${name}`);
    try { const r = await fn(); await c.query(`RELEASE SAVEPOINT ${name}`); ok(label); return r; }
    catch (e) { await c.query(`ROLLBACK TO SAVEPOINT ${name}`); bad(`${label} — refused: ${e.code} ${e.message.slice(0, 160)}`); return null; }
  }
  const id = async (sql, p = []) => (await c.query(sql, p)).rows[0].id;
  const p1 = await id(`INSERT INTO estatenex_properties (state,county,normalized_address,parcel_id) VALUES ('IL','Lake','100 EXAMPLE RIDGE DR, ZION, IL 60099','FX0001') RETURNING id`);
  const p2 = await id(`INSERT INTO estatenex_properties (state,county,normalized_address,parcel_id) VALUES ('IL','Lake','200 EXAMPLE RIDGE DR, ZION, IL 60099','FX0002') RETURNING id`);
  const src = await id(`INSERT INTO estatenex_sources (key,name,kind,state,county,access_method,access_status) VALUES ('fx_recorder','FX Recorder','government','IL','Lake','manual','manual_only') RETURNING id`);

  // ── evidence documents: bytes and hash must agree ──
  const doc = (o = {}) => {
    const content = Buffer.from(o.text || 'FX WARRANTY DEED synthetic bytes');
    const r = { property_id: p1, kind: 'recorded_deed', document_ref: 'FX DOC 2019-000123', recording_date: '2019-05-01', source_id: src,
      obtained_via: 'fixture upload', filename: 'deed.pdf', mime_type: 'application/pdf', size_bytes: content.length,
      sha256: crypto.createHash('sha256').update(content).digest('hex'), content, uploaded_by: 'fx-analyst', ...o };
    delete r.text;
    const k = Object.keys(r);
    return c.query(`INSERT INTO estatenex_evidence_documents (${k.join(',')}) VALUES (${k.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, k.map((x) => r[x]));
  };
  await expect('a document whose recorded hash does not match its bytes', '23514', () => doc({ sha256: 'a'.repeat(64) }));
  await expect('a document whose size does not match its bytes', '23514', () => doc({ size_bytes: 3 }));
  await expect('a recorded deed with no document number', '23514', () => doc({ document_ref: null }));
  await expect('a recorded deed with no recording date', '23514', () => doc({ recording_date: null }));
  const deed = (await allowed('an uploaded recorded deed with document number, recording date and hash', () => doc())).rows[0].id;
  const bill = (await allowed('an uploaded tax bill', () => doc({ kind: 'tax_bill', document_ref: null, recording_date: null, text: 'FX TAX BILL' }))).rows[0].id;
  const otherDeed = (await allowed("a deed uploaded for a different property", () => doc({ property_id: p2, text: 'FX OTHER DEED' }))).rows[0].id;
  await expect('editing an evidence document', '23514', () => c.query(`UPDATE estatenex_evidence_documents SET filename='x' WHERE id=$1`, [deed]));
  await expect('deleting an evidence document', '23514', () => c.query(`DELETE FROM estatenex_evidence_documents WHERE id=$1`, [deed]));

  // ── §5 ownership verification ──
  const verify = (o = {}) => {
    const r = { property_id: p1, parcel_id: 'FX0001', result: 'verified', owner_name: 'FX OWNER ONE', ownership_type: 'individual',
      evidence_document_id: deed, document_ref: 'FX DOC 2019-000123', recording_date: '2019-05-01', prepared_by: 'fx-analyst', reviewer: 'fx-reviewer', ...o };
    const k = Object.keys(r);
    return c.query(`INSERT INTO estatenex_ownership_verifications (${k.join(',')}) VALUES (${k.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, k.map((x) => r[x]));
  };
  await expect('a recorded owner marked verified directly, with only a transfer number', '23514', () => c.query(
    `INSERT INTO estatenex_ownership_records (property_id,owner_name,role,instrument_ref,source_id,verification_status,verified_by,verified_at)
     VALUES ($1,'FX OWNER ONE','recorded_owner','FX DOC 2019-000123',$2,'verified','fx-analyst',NOW())`, [p1, src]));
  await expect('a verification with only a document number and no uploaded document', '23514', () => verify({ evidence_document_id: null }));
  await expect('a verification reviewed by the person who prepared it', '23514', () => verify({ reviewer: 'fx-analyst' }));
  await expect('a verification from a tax bill', '23514', () => verify({ evidence_document_id: bill }));
  await expect("a verification citing another property's deed", '23514', () => verify({ evidence_document_id: otherDeed }));
  await expect('a verification whose document number differs from the deed', '23514', () => verify({ document_ref: 'FX DOC 2019-999999' }));
  await expect('a verification with no ownership type', '23514', () => verify({ ownership_type: null }));
  await expect('a conflict recorded with no explanation', '23514', () => verify({ result: 'conflict', owner_name: null }));
  const v1 = (await allowed('a deed verified by a second person', () => verify())).rows[0].id;
  const rec = await one2(c, `SELECT verification_status, verification_id, instrument_ref, interest_from::text f FROM estatenex_ownership_records WHERE property_id=$1 AND role='recorded_owner'`, [p1]);
  if (rec && rec.verification_status === 'verified' && Number(rec.verification_id) === Number(v1) && rec.f === '2019-05-01') ok('the verified recorded-owner record is written by the verification, linked to it');
  else bad(`owner record ${JSON.stringify(rec)}`);
  const newDeedText = 'FX DEED 2024';
  const newer = (await allowed('a newer deed uploaded', () => doc({ document_ref: 'FX DOC 2024-000555', recording_date: '2024-03-01', text: newDeedText }))).rows[0].id;
  await allowed('the newer deed verified for a new owner', () => verify({ evidence_document_id: newer, document_ref: 'FX DOC 2024-000555', recording_date: '2024-03-01', owner_name: 'FX OWNER TWO', ownership_type: 'llc' }));
  const hist = (await c.query(`SELECT owner_name, interest_to::text t FROM estatenex_ownership_records WHERE property_id=$1 AND role='recorded_owner' ORDER BY interest_from`, [p1])).rows;
  if (hist.length === 2 && hist[0].t === '2024-03-01' && hist[1].t === null) ok('ownership history: the earlier owner\'s interest ends at the newer recording date'); else bad(`history ${JSON.stringify(hist)}`);
  const conflicts = (await c.query(`SELECT 1 FROM estatenex_ownership_conflicts WHERE property_id=$1`, [p1])).rowCount;
  if (!conflicts) ok('a superseded owner is not reported as a conflict'); else bad('history reported as a conflict');
  await expect('the older deed re-verified to displace the newer owner', '23514', () => verify({ owner_name: 'FX OWNER ONE' }));
  await allowed('a conflict recorded with an explanation instead', () => verify({ result: 'conflict', owner_name: null, ownership_type: null, conflict_note: 'Quitclaim found in the tract index not reflected in the 2024 deed' }));
  await expect('editing a verification', '23514', () => c.query(`UPDATE estatenex_ownership_verifications SET reviewer='x' WHERE id=$1`, [v1]));

  // ── §7 comparable reviews ──
  const comp = await id(`INSERT INTO estatenex_comparable_sales (subject_property_id,comp_address,sale_date,transaction_price,selected_by,source_id)
                         VALUES ($1,'FX COMP ROW','2026-06-01',150000,'fx',$2) RETURNING id`, [p1, src]);
  const review = (o = {}) => { const r = { comp_id: comp, arms_length: 'verified_arms_length', arms_length_basis: 'FX MLS history', condition: 'average', included: true, reviewer: 'fx-reviewer', ...o };
    const k = Object.keys(r); return c.query(`INSERT INTO estatenex_comp_reviews (${k.join(',')}) VALUES (${k.map((_, i) => `$${i + 1}`).join(',')})`, k.map((x) => r[x])); };
  await expect("including a non-arm's-length sale", '23514', () => review({ arms_length: 'not_arms_length' }));
  await expect('excluding a comparable with no reason', '23514', () => review({ included: false }));
  await expect("an arm's-length verification with no basis", '23514', () => review({ arms_length_basis: null }));
  await expect('a review with no named reviewer', '23514', () => review({ reviewer: ' ' }));
  await allowed('a coherent comparable review', () => review());
  await allowed('a later review excluding it, with a reason', () => review({ included: false, exclusion_reason: 'REO sale' }));
  const cur = await one2(c, `SELECT included FROM estatenex_comp_reviews_current WHERE comp_id=$1`, [comp]);
  if (cur && cur.included === false) ok('the current review is the latest'); else bad('current comp review');
  await expect('a valuation marked reviewed with no reviewer', '23514', () => c.query(
    `INSERT INTO estatenex_valuation_reviews (property_id,target,engine_version,inputs,result,status,created_by) VALUES ($1,'after_repair','x','{}','{}','reviewed','fx')`, [p1]));
  await expect('a complete inspected renovation scope with no inspection document', '23514', () => c.query(
    `INSERT INTO estatenex_renovation_scopes (property_id,basis,engine_version,items,result,status,prepared_by) VALUES ($1,'inspected','x','[]','{}','complete','fx')`, [p1]));

  // ── §6 scoring weights, §11 jurisdictions ──
  const bad100 = { profitability: 30, capital_affordability: 20, valuation_evidence: 15, renovation_feasibility: 15, ownership_title_readiness: 10, local_resale_demand: 10, operational_proximity: 5 };
  await expect('scoring weights totalling 105', '23514', () => c.query(`INSERT INTO estatenex_scoring_configs (weights,set_by) VALUES ($1,'fx')`, [bad100]));
  await expect('scoring weights missing a component', '23514', () => c.query(`INSERT INTO estatenex_scoring_configs (weights,set_by) VALUES ($1,'fx')`, [{ ...bad100, profitability: undefined }]));
  await allowed('reweighted scoring totalling 100', () => c.query(`INSERT INTO estatenex_scoring_configs (weights,set_by,note) VALUES ($1,'fx','fixture')`, [{ ...bad100, profitability: 25 }]));
  await expect('activating Indiana with no legal approval reference', '23514', () => c.query(`UPDATE estatenex_jurisdictions SET status='active', updated_by='fx' WHERE state='IN'`));
  await allowed('moving Indiana to approved-for-research', () => c.query(`UPDATE estatenex_jurisdictions SET status='approved_for_research', updated_by='fx' WHERE state='IN'`));
  await expect('editing the daily run log', '23514', async () => { await c.query(`INSERT INTO estatenex_daily_runs (run_date,trigger,status,summary,started_by) VALUES ('2026-12-07','manual','succeeded','{}','fx')`); await c.query(`DELETE FROM estatenex_daily_runs`); });

  // ── Directive 007 §3: county relationships and the correspondence approval queue ──
  const rel = await one2(c, `SELECT COUNT(*)::int n, COUNT(*) FILTER (WHERE approval_status='not_contacted')::int nc FROM estatenex_agency_relationships`, []);
  const nSeed = require('../src/lib/estatenex/agencies-seed').length;
  if (nSeed === 17 && rel.n === nSeed && rel.nc === nSeed) ok('seventeen agency relationships registered (recorders, treasurers, land banks, courts), none contacted'); else bad(`relationships ${JSON.stringify(rel)} seed ${nSeed}`);
  const relId = (await c.query(`SELECT id FROM estatenex_agency_relationships WHERE key='il_lake_clerk_recording'`)).rows[0].id;
  const letter = async () => (await c.query(`INSERT INTO estatenex_correspondence (relationship_id,direction,subject,body,status,created_by)
      VALUES ($1,'outbound','FX subject','FX body','draft','fx-drafter') RETURNING id`, [relId])).rows[0].id;
  const L1 = await letter();
  const approve = (id, o = {}) => c.query(`UPDATE estatenex_correspondence SET status='approved', sender_name=$2, sender_email=$3, investment_entity=$4, approved_by=$5, approved_at=NOW() WHERE id=$1`,
    [id, o.name ?? 'FX Sender', o.email ?? 'sender@example.invalid', o.entity ?? 'FX Holdings LLC', o.by ?? 'fx-founder']);
  await expect('a letter recorded as sent straight from draft', '23514', () => c.query(`UPDATE estatenex_correspondence SET status='sent', sent_by='fx', sent_at=NOW() WHERE id=$1`, [L1]));
  await expect('approving a letter with no confirmed investment entity', '23514', () => approve(L1, { entity: ' ' }));
  await expect('approving a letter with no sender identity', '23514', () => approve(L1, { name: '' }));
  await expect('the drafter approving their own letter', '23514', () => approve(L1, { by: 'fx-drafter' }));
  const L0 = (await c.query(`INSERT INTO estatenex_correspondence (relationship_id,direction,subject,body,status,created_by)
      VALUES ($1,'outbound','FX subject','FX body — [name], [investment entity]','draft','fx-drafter') RETURNING id`, [relId])).rows[0].id;
  await expect('approving a letter that still has signature placeholders', '23514', () => approve(L0));
  await allowed('the founder approves with sender and entity confirmed', () => approve(L1));
  await expect('editing an approved letter', '23514', () => c.query(`UPDATE estatenex_correspondence SET body='changed' WHERE id=$1`, [L1]));
  await expect('recording a send with no sender of record', '23514', () => c.query(`UPDATE estatenex_correspondence SET status='sent' WHERE id=$1`, [L1]));
  await expect('recording a send while changing the approved wording', '23514', () => c.query(`UPDATE estatenex_correspondence SET status='sent', sent_by='fx-sender', sent_at=NOW(), body='different words' WHERE id=$1`, [L1]));
  await expect('recording a send with no evidence of sending', '23514', () => c.query(`UPDATE estatenex_correspondence SET status='sent', sent_by='fx-sender', sent_at=NOW() WHERE id=$1`, [L1]));
  await allowed('recording that a person sent the approved letter, with evidence', () => c.query(`UPDATE estatenex_correspondence SET status='sent', sent_by='fx-sender', sent_at=NOW(), sent_evidence='FX mailbox, message id 1' WHERE id=$1`, [L1]));
  await expect('changing a sent letter', '23514', () => c.query(`UPDATE estatenex_correspondence SET follow_up_on='2027-01-15' WHERE id=$1`, [L1]));
  await expect('deleting correspondence', '23514', () => c.query(`DELETE FROM estatenex_correspondence WHERE id=$1`, [L1]));
  await allowed('an agency reply recorded as inbound', () => c.query(`INSERT INTO estatenex_correspondence (relationship_id,direction,subject,body,status,received_at,created_by) VALUES ($1,'inbound','Re: FX','FX summary of reply','received',NOW(),'fx')`, [relId]));
  await expect("marking terms confirmed without the permitted use", '23514', () => c.query(`UPDATE estatenex_agency_relationships SET approval_status='terms_confirmed', permitted_usage=NULL, updated_by='fx' WHERE id=$1`, [relId]));

  // ── Directive 007 §9: partners ──
  const partner = (o = {}) => { const r = { category: 'inspector', name: 'FX Inspections', status: 'identified', updated_by: 'fx', ...o };
    const k = Object.keys(r); return c.query(`INSERT INTO estatenex_partners (${k.join(',')}) VALUES (${k.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, k.map((x) => r[x])); };
  await expect('a partner approved with no evaluation or licence check', '23514', () => partner({ status: 'approved' }));
  const lic = { license_type: 'Illinois home inspector', license_number: 'FX-450.000', license_verified_on: '2026-12-07', license_verification_source: 'IDFPR license lookup', evaluation: { insurance: 'confirmed' }, evaluated_by: 'fx' };
  await expect('a licence marked verified with no source', '23514', () => partner({ ...lic, license_verification_source: null }));
  await allowed('a partner approved after evaluation and a licence check', () => partner({ ...lic, status: 'approved' }));
  await expect('a partner engaged without an approval reference', '23514', () => partner({ ...lic, status: 'engaged', engagement_scope: 'one inspection', engagement_approved_by: 'fx-founder' }));
  await expect('an unknown partner category', '23514', () => partner({ category: 'wholesaler' }));

  // ── Directive 010 §8: founder decisions — never asked twice, never self-approved, never rewritten ──
  const FD = require('../src/lib/estatenex/founder-decisions');
  const qf = (sql, p) => c.query(sql, p);
  const ask = (o = {}) => FD.request(qf, { category: 'account_registration', action_key: 'lake.esearch', scope: 'FX scope', title: 'FX register', by: 'fx-agent', ...o });
  const first = await allowed('a founder decision is requested', () => ask());
  const again = await allowed('the same request again', () => ask({ title: 'FX register (asked again)' }));
  if (first && again && again.already_recorded && again.decision.id === first.decision.id) ok('the repeat returns the recorded request, not a second one');
  else bad(`the repeat created a second request: ${JSON.stringify(again && again.decision && again.decision.id)} vs ${first && first.decision.id}`);
  await expect('a second live row for the same action and scope, inserted directly', '23505', () => c.query(
    `INSERT INTO estatenex_founder_decisions (category, action_key, scope, title, requested_by) VALUES ('account_registration','lake.esearch','FX scope','dup','fx-other')`));
  const D = first.decision.id;
  await expect('the requester approving their own request', '23514', () => FD.decide(qf, D, { decision: 'approved', by: 'fx-agent' }));
  await expect('changing what was asked', '23514', () => c.query(`UPDATE estatenex_founder_decisions SET scope='wider FX scope' WHERE id=$1`, [D]));
  await expect('an unknown decision category', '23514', () => c.query(`INSERT INTO estatenex_founder_decisions (category, action_key, scope, title, requested_by) VALUES ('wire_transfer','fx','fx','fx','fx')`));
  await allowed('the founder approves', () => FD.decide(qf, D, { decision: 'approved', by: 'fx-founder', note: 'FX' }));
  const after = await ask();
  if (after.already_recorded && after.decision.status === 'approved') ok('asking after approval returns the recorded approval');
  else bad(`asking after approval gave ${JSON.stringify(after.decision && after.decision.status)}`);
  await expect('changing a decided row', '23514', () => c.query(`UPDATE estatenex_founder_decisions SET status='declined' WHERE id=$1`, [D]));
  await expect('deleting a founder decision', '23514', () => c.query(`DELETE FROM estatenex_founder_decisions WHERE id=$1`, [D]));
  await allowed('a different scope is a different decision', () => ask({ scope: 'FX other scope' }).then((r) => { if (r.already_recorded) throw new Error('treated as a repeat'); return r; }));
  const center = await FD.actionCenter(qf);
  const mine = center.pending.filter((x) => x.scope === 'FX other scope');
  if (mine.length === 1 && center.recorded.some((r) => r.id === D)) ok('the action center lists the pending request once and the approval as recorded');
  else bad(`action center: pending ${mine.length}, recorded ${center.recorded.some((r) => r.id === D)}`);

  await c.query('ROLLBACK');
  c.release();

  // ── ONE SCHEDULED DAILY RUN PER DAY, ACROSS REPLICAS ──────────────────────────────────────────
  // Two connections stand in for two replicas whose crons fire together. This cluster is disposable,
  // so the rows are committed for real — the guard is only meaningful across committed transactions.
  {
    const R = require('../src/lib/estatenex/readiness');
    const envOn = { ESTATENEX_DAILY_CYCLE_ENABLED: '1' };
    const DAY = '2031-01-15';
    const a = await pool.connect(); const b = await pool.connect();
    try {
      for (const [cl, who] of [[a, 'fx-replica-a'], [b, 'fx-replica-b']]) { await cl.query('BEGIN'); await cl.query(`SELECT set_config('estatenex.actor', $1, true)`, [who]); }
      const ra = await R.runDailyCycle((s, p) => a.query(s, p), { today: DAY, by: 'fx-replica-a', trigger: 'scheduled', env: envOn });
      let bDone = false;
      const pb = R.runDailyCycle((s, p) => b.query(s, p), { today: DAY, by: 'fx-replica-b', trigger: 'scheduled', env: envOn }).then((r) => { bDone = true; return r; });
      await new Promise((r) => setTimeout(r, 400));
      if (!bDone && !ra.skipped) ok('the second replica waits while the first holds the day'); else bad(`second replica did not wait (done=${bDone}, first skipped=${ra.skipped})`);
      await a.query('COMMIT');
      const rb = await pb; await b.query('COMMIT');
      if (rb.skipped === 'already_ran_today' && String(rb.id) === String(ra.id)) ok('the second replica records nothing and reports the first run');
      else bad(`second replica result ${JSON.stringify({ skipped: rb.skipped, id: rb.id, first: ra.id })}`);
      const n = await one(`SELECT COUNT(*)::int n FROM estatenex_daily_runs WHERE run_date = $1 AND trigger = 'scheduled'`, [DAY]);
      if (n.n === 1) ok('exactly one scheduled run recorded for the day'); else bad(`${n.n} scheduled runs recorded for ${DAY}`);
      await a.query('BEGIN'); await a.query(`SELECT set_config('estatenex.actor', 'fx-founder', true)`);
      const rm = await R.runDailyCycle((s, p) => a.query(s, p), { today: DAY, by: 'fx-founder', trigger: 'manual', env: envOn });
      await a.query('COMMIT');
      if (!rm.skipped && rm.summary) ok('a manual run on the same day is still recorded'); else bad('manual run was blocked');
    } catch (e) {
      await a.query('ROLLBACK').catch(() => {}); await b.query('ROLLBACK').catch(() => {});
      bad(`daily-run guard: ${e.message.slice(0, 200)}`);
    } finally { a.release(); b.release(); }
  }

  await pool.end();
}
const one2 = async (c, sql, p) => (await c.query(sql, p)).rows[0];

main()
  .catch((e) => { bad(`harness error: ${e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : e}`); })
  .finally(() => {
    stopTlsCluster();
    console.log(fail ? `\nFAIL — ${fail} rule${fail === 1 ? '' : 's'} did not hold` : '\nPASS — ownership from reviewed documents; reviews, weights, jurisdictions, correspondence approval, partners and founder decisions hold');
    process.exit(fail ? 1 : 0);
  });
