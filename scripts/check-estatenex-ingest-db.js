#!/usr/bin/env node
// ── ESTATENEX INGESTION, END TO END, ON A REAL DATABASE ───────────────────────
//
//   node scripts/check-estatenex-ingest-db.js     exit 0 = every claim holds · 1 = one does not · 3 = not executed
//
// Founder Directive 002 §11 asks for evidence that repeated ingestion creates no duplicate properties and
// that history is kept when an auction changes or disappears. This drives the real ingestion code —
// imports.js, ingest.js, both Lake County connectors — against a fully migrated database.
//
// ALL DATA HERE IS SYNTHETIC, and the network is never touched: the connectors receive a fake client
// that serves fixed responses. Real-record evidence comes from the operational demonstration, not here.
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

// A fake polite client: same interface as http.js politeClient, fixed responses, request log.
function fakeClient(routes) {
  const log = [];
  return { log, requests: () => log.length, notes: () => [],
    async get(url) { log.push(url); const r = routes(url); if (r instanceof Error) throw r; return { status: r[0], text: r[1] }; } };
}
const LAKE = 'https://salesweb.civilview.com/Sales/SaleDetails?PropertyId=';
const listHtml = (rows) => `last updated: 12/7/2026 2:22:04 PM <table class="table"><thead><tr><th></th><th>Sheriff #</th><th>Sales Date</th><th>Plaintiff</th><th>Defendant</th><th>Address</th></tr></thead>`
  + rows.map((r) => `<tr><td><a href="/Sales/SaleDetails?PropertyId=${r.pid}">View Details</a></td><td>${r.sn}</td><td>${r.date}</td><td>EXAMPLE BANK</td><td>DOE</td><td>${r.addr}</td></tr>`).join('') + '</table>';

async function main() {
  const db = startTlsCluster(55995, 'eningest-');
  if (!db) notExecuted('no Postgres server available — the ingestion check needs a real cluster');
  const env = { ...process.env, DATABASE_URL: db.url, DATABASE_CA_CERT_FILE: db.ca, JWT_SECRET: 'eningest-only',
    ADMIN_EMAIL: 'eningest@example.invalid', ADMIN_PASSWORD: 'EnIngest-Only-91' };
  delete env.MIGRATION_DATABASE_URL;
  try { execFileSync(process.execPath, ['scripts/migrate.js'], { cwd: ROOT, env, stdio: 'pipe' }); ok('fresh database migrated'); }
  catch (e) { bad(`migrate failed: ${String(e.stdout || '').slice(-400)}`); return; }

  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: db.url, ssl: { ca: fs.readFileSync(db.ca, 'utf8'), rejectUnauthorized: true } });
  const q = (sql, p) => pool.query(sql, p);
  const n = async (sql, p) => (await q(sql, p)).rows[0].n;
  const imports = require('../src/lib/estatenex/imports');
  const ingest = require('../src/lib/estatenex/ingest');
  const sheriff = require('../src/lib/estatenex/connectors/lake-sheriff');
  const parcels = require('../src/lib/estatenex/connectors/lake-parcels');
  const user = (await q(`SELECT id FROM users ORDER BY id LIMIT 1`)).rows[0].id;

  try {
    // ── 1. manual import (Lake, pending review) ─────────────────────────────
    const csv1 = 'source_url,observed_on,address,city,zip,sheriff_number,sale_date,judgment_amount\n'
      + `${LAKE}1,2026-12-01,100 Example Lane,Zion,60099,99000001,2026-12-15,"150,000.00"\n`
      + `${LAKE}2,2026-12-01,200 Sample Court,Round Lake Beach,60073,99000002,2026-12-15,\n`
      + `${LAKE}3,2026-12-01,300 Test Drive,Waukegan,60085,99000003,2026-12-22,\n`;
    const multiCsv = 'source_url,observed_on,address,city,zip,sheriff_number,sale_date\n'
      + `${LAKE}7,2026-12-01,10 Unit Court Unit 1,Wauconda,60084,99000007,2026-12-15\n`
      + `${LAKE}7,2026-12-01,10 Unit Court Unit 2,Wauconda,60084,99000007,2026-12-15\n`;
    const m = await imports.importAuctionCsv(q, { sourceKey: 'il_lake_sheriff_sales', csvText: multiCsv, filename: 'fx-multi.csv', importedBy: user });
    const mRecs = await n(`SELECT COUNT(*)::int n FROM estatenex_source_records WHERE external_id LIKE '99000007|%'`);
    if (m.properties_created === 2 && mRecs === 2 && m.records_changed === 0) ok('one sale covering two parcels (one Sheriff #) → two records, two properties; neither overwrites the other');
    else bad(`multi-parcel sale: ${JSON.stringify(m)} records=${mRecs}`);
    const a = await imports.importAuctionCsv(q, { sourceKey: 'il_lake_sheriff_sales', csvText: csv1, filename: 'fx1.csv', importedBy: user });
    if (a.imported === 3 && a.properties_created === 3) ok('first import: 3 rows → 3 provisional properties'); else bad(`first import: ${JSON.stringify(a)}`);
    const props0 = await n(`SELECT COUNT(*)::int n FROM estatenex_properties`);
    const facts0 = await n(`SELECT COUNT(*)::int n FROM estatenex_property_facts`);
    const unver = await n(`SELECT COUNT(*)::int n FROM estatenex_property_facts WHERE verification_status <> 'unverified'`);
    if (unver === 0) ok('every imported fact is unverified'); else bad(`${unver} imported facts are not unverified`);

    const again = await imports.importAuctionCsv(q, { sourceKey: 'il_lake_sheriff_sales', csvText: csv1, filename: 'fx1.csv', importedBy: user });
    if (again.duplicate && await n(`SELECT COUNT(*)::int n FROM estatenex_properties`) === props0) ok('re-importing the identical file is refused as a duplicate; nothing changes');
    else bad(`identical re-import: ${JSON.stringify(again)}`);

    // ── 2. a later observation: postponed, cancelled, bid published, same property re-listed under a new number ──
    const csv2 = 'source_url,observed_on,address,city,zip,sheriff_number,sale_date,opening_bid,judgment_amount,status\n'
      + `${LAKE}1,2026-12-05,100 Example Lane,Zion,60099,99000001,2027-01-12,,"150,000.00",postponed\n`
      + `${LAKE}2,2026-12-05,200 Sample Court,Round Lake Beach,60073,99000002,2026-12-15,,,cancelled\n`
      + `${LAKE}3,2026-12-05,300 Test Drive,Waukegan,60085,99000003,2026-12-22,"98,500",,scheduled\n`
      + `${LAKE}4,2026-12-05,100 EXAMPLE LN,ZION,60099,99000009,2027-02-02,,,scheduled\n`;
    const b = await imports.importAuctionCsv(q, { sourceKey: 'il_lake_sheriff_sales', csvText: csv2, filename: 'fx2.csv', importedBy: user });
    const props1 = await n(`SELECT COUNT(*)::int n FROM estatenex_properties`);
    if (props1 === props0 && b.duplicates_prevented === 4) ok('second import: 4 rows, 0 new properties — "100 EXAMPLE LN" joined the existing "100 Example Lane"');
    else bad(`second import created properties: ${props0} → ${props1}; ${JSON.stringify(b)}`);
    const ev = async (type) => n(`SELECT COUNT(*)::int n FROM estatenex_property_events WHERE event_type=$1`, [type]);
    if (await ev('auction_postponed') >= 1) ok('a moved sale date is recorded as auction_postponed, with from/to'); else bad('no postponement event');
    if (await ev('auction_cancelled') === 1) ok('a cancellation is recorded as auction_cancelled'); else bad('no cancellation event');
    if (await ev('opening_bid_published') === 1) ok('a newly published opening bid is recorded with its observation time'); else bad('no opening-bid event');
    const snaps = await n(`SELECT COUNT(*)::int n FROM estatenex_source_record_snapshots s JOIN estatenex_source_records r ON r.id=s.source_record_id WHERE r.external_id LIKE '99000002|%'`);
    if (snaps === 2) ok('the changed record kept BOTH snapshots (before and after)'); else bad(`snapshots for the changed record: ${snaps}`);
    const ob = (await q(`SELECT opening_bid, opening_bid_observed_at FROM estatenex_auctions a JOIN estatenex_source_records r ON r.id=a.source_record_id WHERE r.external_id LIKE '99000003|%'`)).rows[0];
    if (Number(ob.opening_bid) === 98500 && ob.opening_bid_observed_at && new Date(ob.opening_bid_observed_at).toISOString().startsWith('2026-12-05'))
      ok('the opening bid carries the date it was observed at the source, not the import time');
    else bad(`opening bid row: ${JSON.stringify(ob)}`);
    const money = (await q(`SELECT field FROM estatenex_property_facts WHERE fact_class='monetary' GROUP BY 1 ORDER BY 1`)).rows.map((r) => r.field);
    if (JSON.stringify(money) === JSON.stringify(['judgment_amount', 'opening_bid'])) ok('opening bid and judgment are stored as distinct money kinds'); else bad(`money kinds: ${money}`);
    const factsAfter = await n(`SELECT COUNT(*)::int n FROM estatenex_property_facts`);
    if (factsAfter === facts0 + 1) ok('an unchanged judgment amount is not re-recorded; only the new bid is a new fact'); else bad(`facts ${facts0} → ${factsAfter}`);

    // ── 3. connector A refuses until authorised; then a complete run reconciles removals ──
    let source = await ingest.getSource(q, 'il_lake_sheriff_sales');
    const fc = fakeClient(() => [200, '']);
    try { await sheriff.collect(q, { source, client: fc, runId: null, by: user }); bad('collect ran without authorisation'); }
    catch (e) { if (/not authorised/.test(e.message) && fc.log.length === 0) ok('connector A refuses before making ANY request while unauthorised'); else bad(`collect: ${e.message}, ${fc.log.length} requests`); }
    try { await q(`UPDATE estatenex_sources SET collection_enabled=TRUE WHERE key='il_lake_sheriff_sales'`); bad('enabled without a review'); }
    catch (e) { if (e.code === '23514') ok('the database refuses enabling it without an authorised review, usage and terms date'); else bad(e.message); }
    // A synthetic authorisation, inside this throwaway database only.
    await q(`UPDATE estatenex_sources SET access_status='authorized', permitted_usage='FIXTURE ONLY', terms_reviewed_at=NOW(), collection_enabled=TRUE WHERE key='il_lake_sheriff_sales'`);
    source = await ingest.getSource(q, 'il_lake_sheriff_sales');
    const live1 = fakeClient((url) => (url.includes('SalesSearch') ? [200, listHtml([
      { pid: 501, sn: '99000001', date: '1/12/2027', addr: '100 EXAMPLE LANE ZION IL 60099' },
      { pid: 503, sn: '99000003', date: '12/22/2026', addr: '300 TEST DRIVE WAUKEGAN IL 60085' },
      { pid: 509, sn: '99000009', date: '2/2/2027', addr: '100 EXAMPLE LANE ZION IL 60099' }])]
      : [200, `<table><tr><td>Sheriff #:</td><td>x</td></tr><tr><td>Opening Bid:</td><td>$98,500.00</td></tr></table>`]));
    const { run: r1 } = await ingest.startRun(q, source.id, { trigger: 'manual', idempotencyKey: 'fx-run-1', startedBy: user });
    const s1 = await sheriff.collect(q, { source, client: live1, runId: r1.id, by: user });
    await ingest.finishRun(q, r1.id, { ...s1, http_requests: live1.requests() });
    const gone = (await q(`SELECT removed_at_source_at FROM estatenex_source_records WHERE external_id LIKE '99000002|%'`)).rows[0];
    // Not in the live list: 99000002 and the two 99000007 units.
    if (s1.records_removed === 3 && gone.removed_at_source_at) ok('every listing missing from a complete run (3) is marked removed at source — not deleted');
    else bad(`removal: ${JSON.stringify(s1)}`);
    if (await ev('removed_at_source') === 3) ok('each removal is an event in its property history'); else bad(`removal events: ${await ev('removed_at_source')}`);
    if (s1.error_count === 3 && /detail not merged/.test(s1.errors[0]) && await n(`SELECT COUNT(*)::int n FROM estatenex_source_records WHERE external_id LIKE 'x|%'`) === 0)
      ok('a detail page naming a different Sheriff # is NOT merged into the listing; it is counted as an error');
    else bad(`identity mismatch handling: ${JSON.stringify(s1)}`);
    if (await n(`SELECT COUNT(*)::int n FROM estatenex_properties`) === props0) ok('a live run over the same listings created no new properties'); else bad('live run duplicated properties');
    const { run: r1b } = await ingest.startRun(q, source.id, { trigger: 'manual', idempotencyKey: 'fx-run-1', startedBy: user });
    if (r1b.id === r1.id) ok('a run with the same idempotency key is the same run'); else bad('duplicate run created');
    const live2 = fakeClient((url) => (url.includes('SalesSearch') ? [200, listHtml([{ pid: 602, sn: '99000002', date: '12/15/2026', addr: '200 SAMPLE COURT ROUND LAKE BEACH IL 60073' }])] : [200, '<table></table>']));
    const { run: r2 } = await ingest.startRun(q, source.id, { trigger: 'manual', idempotencyKey: 'fx-run-2', startedBy: user });
    await sheriff.collect(q, { source, client: live2, runId: r2.id, by: user });
    if (await ev('relisted') === 1) ok('a listing that reappears is recorded as relisted'); else bad('no relisted event');
    const refused = fakeClient((url) => (url.includes('SalesSearch') ? Object.assign(new Error('refused'), { name: 'AccessRefused' }) : [200, '']));
    try { await sheriff.collect(q, { source, client: refused, runId: r2.id, by: user }); bad('an access refusal did not stop the run'); }
    catch (e) { if (e.name === 'AccessRefused') ok('an access refusal stops the run immediately'); else bad(e.message); }

    // ── 4. connector B: the four parcel outcomes ─────────────────────────────
    await q(`UPDATE estatenex_sources SET access_status='authorized', permitted_usage='FIXTURE ONLY', terms_reviewed_at=NOW(), collection_enabled=TRUE WHERE key='il_lake_parcels'`);
    const psrc = await ingest.getSource(q, 'il_lake_parcels');
    const arc = (features) => [200, JSON.stringify({ features: features.map((f) => ({ attributes: f, centroid: { x: -87.8, y: 42.4 } })) })];
    const meta = [200, JSON.stringify({ editingInfo: { dataLastEditDate: Date.UTC(2026, 11, 1) } })];
    const pick = async (addrLike) => (await q(`SELECT * FROM estatenex_properties WHERE normalized_address LIKE $1`, [addrLike])).rows[0];
    const fx = { PIN: '9901234567', situs_addr_line_1_First: '100 EXAMPLE LN', situs_addr_city_First: 'ZION', situs_addr_zip_legdat_First: '60099', taxpayer_name: 'FIXTURE TAXPAYER', taxpayer_addr_line_1: '1 MAIL ST' };
    const pB = await pick('100 EXAMPLE LN%');
    const cand = await parcels.matchProperty(q, { client: fakeClient((u) => (u.includes('query') ? arc([fx]) : meta)), source: psrc, property: pB, runId: null, by: user });
    const afterCand = await pick('100 EXAMPLE LN%');
    if (cand.outcome === 'candidate' && afterCand.identity_status === 'provisional' && !afterCand.parcel_id)
      ok('address-only match → CANDIDATE: a candidate PIN is recorded, the property stays provisional');
    else bad(`candidate: ${JSON.stringify(cand)} ${afterCand.identity_status}`);
    await q(`UPDATE estatenex_properties SET parcel_id='9901234567', parcel_id_display='99-01-234-567' WHERE id=$1`, [pB.id]);
    const ver = await parcels.matchProperty(q, { client: fakeClient((u) => (u.includes('query') ? arc([fx]) : meta)), source: psrc, property: await pick('100 EXAMPLE LN%'), runId: null, by: user });
    const afterVer = await pick('100 EXAMPLE LN%');
    const own = (await q(`SELECT role FROM estatenex_ownership_records WHERE property_id=$1`, [pB.id])).rows.map((r) => r.role);
    if (ver.outcome === 'verified' && afterVer.identity_status === 'verified' && JSON.stringify(own) === '["taxpayer_of_record"]')
      ok('PIN confirmed with an agreeing address → VERIFIED identity; the taxpayer is stored as taxpayer of record, NOT as owner');
    else bad(`verified: ${JSON.stringify(ver)} ${afterVer.identity_status} ${own}`);
    const pC = await pick('300 TEST DR%');
    await q(`UPDATE estatenex_properties SET parcel_id='9907654321' WHERE id=$1`, [pC.id]);
    const conf = await parcels.matchProperty(q, { client: fakeClient((u) => (u.includes('query') ? arc([{ ...fx, PIN: '9907654321', situs_addr_line_1_First: '999 OTHER RD' }]) : meta)), source: psrc, property: await pick('300 TEST DR%'), runId: null, by: user });
    if (conf.outcome === 'conflict' && (await pick('300 TEST DR%')).identity_status === 'provisional') ok('PIN found but the county address disagrees → CONFLICT, stays provisional'); else bad(`conflict: ${JSON.stringify(conf)}`);
    const pD = await pick('200 SAMPLE CT%');
    const multi = await parcels.matchProperty(q, { client: fakeClient((u) => (u.includes('query') ? arc([{ ...fx, PIN: '1' + '0'.repeat(9) }, { ...fx, PIN: '2' + '0'.repeat(9) }]) : meta)), source: psrc, property: pD, runId: null, by: user });
    const none = await parcels.matchProperty(q, { client: fakeClient((u) => (u.includes('query') ? arc([]) : meta)), source: psrc, property: pD, runId: null, by: user });
    if (multi.outcome === 'conflict' && none.outcome === 'unresolved') ok('several parcels → CONFLICT (all candidates kept); none → UNRESOLVED'); else bad(`${multi.outcome} / ${none.outcome}`);
    const published = (await q(`SELECT dataset_published_at FROM estatenex_parcel_matches ORDER BY id LIMIT 1`)).rows[0].dataset_published_at;
    if (published && new Date(published).toISOString().startsWith('2026-12-01')) ok('each match records the dataset publication time'); else bad(`published: ${published}`);

    // ── 5. DuPage manual import stays in DuPage; County Property Watch creates no properties ──
    const du = await imports.importAuctionCsv(q, { sourceKey: 'il_dupage_sheriff_sales', filename: 'fx-du.csv', importedBy: user,
      csvText: 'source_url,observed_on,address,city,zip\nhttps://www.dupagesheriff.org/foreclosureListings/fx,2026-12-07,100 Example Lane,Wheaton,60187\n' });
    const duCounty = (await q(`SELECT county FROM estatenex_properties ORDER BY id DESC LIMIT 1`)).rows[0].county;
    if (du.properties_created === 1 && duCounty === 'DuPage') ok('the same street name in another county is a different property'); else bad(`dupage: ${JSON.stringify(du)} ${duCounty}`);
    const wrongHost = await imports.importAuctionCsv(q, { sourceKey: 'il_dupage_sheriff_sales', filename: 'fx-bad.csv', importedBy: user,
      csvText: 'source_url,observed_on,address,city\nhttps://some-aggregator.example/x,2026-12-07,1 A St,Wheaton\n' });
    if (wrongHost.imported === 0 && /must be on/.test(JSON.stringify(wrongHost.errors))) ok('a row copied from anywhere but the official source is rejected'); else bad(`wrong host: ${JSON.stringify(wrongHost)}`);
    const before = await n(`SELECT COUNT(*)::int n FROM estatenex_properties`);
    const rep = await imports.importExternalReport(q, { importedBy: user, reportDate: '2026-12-07', filename: 'cpw.txt',
      text: 'County Property Watch — synthetic\n- 400 Fixture Road, Zion, IL 60099 — tax sale candidate https://example.test/a\nNo address on this line.\n' });
    const after = await n(`SELECT COUNT(*)::int n FROM estatenex_properties`);
    const kept = (await q(`SELECT raw_content FROM estatenex_external_reports WHERE id=$1`, [rep.report_id])).rows[0].raw_content;
    if (rep.claims === 1 && before === after && /synthetic/.test(kept)) ok('an AI report is kept verbatim; its address becomes 1 unverified claim and NO property');
    else bad(`report: ${JSON.stringify(rep)} properties ${before}→${after}`);

    // ── 6. Cook lis pendens manual import — SYNTHETIC rows only (fixture PINs, 99… document numbers) ──
    const cx_CLERK = 'https://cookcountyclerkil.gov/recordings/fx';
    const cx_lp = 'source_url,observed_on,document_number,recorded_on,pin,address,city,zip,case_number,filed_on,plaintiff,mortgage_documents,property_class,living_sqft,year_built,assessed_value,assessment_year\n'
      + `${cx_CLERK},2026-12-09,9933400001,2026-11-30,99-99-999-001-0000,1 Fixture Ave,Chicago,60601,2099CH00001,2026-11-17,Fixture Bank NA,9921400001;9921400002,203,1100,1955,22000,2026\n`
      + `${cx_CLERK},2026-12-09,9933400002,2026-11-30,99-99-999-002-0000,2 Fixture Ave,Chicago,60601,,,Fixture Servicer LLC,,,,,,\n`;
    let lpRefused = false;
    try { await imports.importLisPendensCsv(q, { csvText: cx_lp, filename: 'fx-cx_lp.csv', importedBy: user }); } catch (e) { lpRefused = /pending_review/.test(e.message); }
    if (lpRefused && await n(`SELECT COUNT(*)::int n FROM estatenex_distress_signals`) === 0) ok('Cook lis pendens: refused while the Clerk source is pending review — nothing stored');
    else bad('a lis pendens import was accepted before the Clerk permission');
    await q(`UPDATE estatenex_sources SET access_status='manual_only' WHERE key='il_cook_clerk_recordings'`);
    const cx_l1 = await imports.importLisPendensCsv(q, { csvText: cx_lp, filename: 'fx-cx_lp.csv', importedBy: user });
    const cx_lpProp = (await q(`SELECT p.id, p.county, p.identity_status FROM estatenex_properties p JOIN estatenex_source_records r ON r.property_id = p.id
                             WHERE r.external_id = 'LP|9933400001'`)).rows[0];
    if (cx_l1.imported === 2 && cx_l1.properties_created === 2 && cx_l1.signals_created === 2 && cx_lpProp && cx_lpProp.county === 'Cook')
      ok('Cook lis pendens: 2 synthetic rows → 2 Cook properties, 2 lis_pendens signals'); else bad(`lis pendens import: ${JSON.stringify(cx_l1)}`);
    const cx_fc = (await q(`SELECT case_number, filed_on::text, lis_pendens_recorded_on::text, verification_status FROM estatenex_foreclosure_cases WHERE case_number='2099CH00001'`)).rows[0];
    if (cx_fc && cx_fc.filed_on === '2026-11-17' && cx_fc.lis_pendens_recorded_on === '2026-11-30' && cx_fc.verification_status === 'unverified' && cx_l1.cases_recorded === 1)
      ok('the foreclosure case keeps filing and recording dates, unverified; a row with no case number creates no case'); else bad(`case: ${JSON.stringify(cx_fc)}`);
    const cx_sigDate = (await q(`SELECT signal_date::text d, details FROM estatenex_distress_signals WHERE source_ref='9933400001'`)).rows[0];
    if (cx_sigDate && cx_sigDate.d === '2026-11-30' && cx_sigDate.details.plaintiff_statement_only === true) ok('the signal is dated the RECORDING date and marks the plaintiff text as a statement'); else bad(`signal: ${JSON.stringify(cx_sigDate)}`);
    const cx_mfacts = await q(`SELECT field, value_text, verification_status, note FROM estatenex_property_facts WHERE property_id=$1 AND field LIKE 'recorded_mortgage%' ORDER BY field`, [cx_lpProp.id]);
    const cx_noAmount = await n(`SELECT COUNT(*)::int n FROM estatenex_property_facts WHERE property_id=$1 AND field='recorded_mortgage_amount'`, [cx_lpProp.id]);
    if (cx_mfacts.rows.length === 2 && cx_mfacts.rows.every((f) => f.verification_status === 'unverified' && /not an amount/.test(f.note)) && cx_noAmount === 0)
      ok('mortgage documents are stored as references, never as an amount or balance'); else bad(`mortgage facts: ${JSON.stringify(cx_mfacts.rows)}`);
    const cx_tasks = await n(`SELECT COUNT(*)::int n FROM estatenex_research_tasks WHERE property_id=$1 AND task_type IN ('ownership_research','sale_and_listing_check')`, [cx_lpProp.id]);
    const cx_ownerRows = await n(`SELECT COUNT(*)::int n FROM estatenex_ownership_records WHERE property_id=$1`, [cx_lpProp.id]);
    if (cx_tasks === 2 && cx_ownerRows === 0 && cx_lpProp.identity_status === 'provisional') ok('two research tasks are opened; no ownership record and no verified identity are created'); else bad(`cx_tasks ${cx_tasks}, owners ${cx_ownerRows}, identity ${cx_lpProp.identity_status}`);
    const cx_lpAgain = await imports.importLisPendensCsv(q, { csvText: cx_lp, filename: 'fx-cx_lp.csv', importedBy: user });
    const cx_lp2 = cx_lp.replace('fx-lp', 'fx-cx_lp2').replace('2026-12-09,9933400002', '2026-12-10,9933400002');
    const cx_l2 = await imports.importLisPendensCsv(q, { csvText: cx_lp2, filename: 'fx-cx_lp2.csv', importedBy: user });
    const cx_sigs = await n(`SELECT COUNT(*)::int n FROM estatenex_distress_signals`);
    const cx_tasks2 = await n(`SELECT COUNT(*)::int n FROM estatenex_research_tasks WHERE task_type IN ('ownership_research','sale_and_listing_check')`);
    if (cx_lpAgain.duplicate && cx_l2.properties_created === 0 && cx_sigs === 2 && cx_tasks2 === 4) ok('re-import: identical file refused; a later file for the same documents adds no property, signal or task');
    else bad(`re-import: dup ${cx_lpAgain.duplicate} created ${cx_l2.properties_created} signals ${cx_sigs} cx_tasks ${cx_tasks2}`);
    const cx_badLp = await imports.importLisPendensCsv(q, { csvText: cx_lp.split('\n')[0] + '\nhttps://aggregator.example/x,2026-12-09,12,2026-12-20,nope,,Chicago\n', filename: 'fx-bad-cx_lp.csv', importedBy: user });
    if (cx_badLp.imported === 0 && /must be on/.test(JSON.stringify(cx_badLp.errors)) && /recorded_on is after/.test(JSON.stringify(cx_badLp.errors))) ok('a row from the wrong host, with a bad document number or a future recording, is rejected');
    else bad(`bad cx_lp: ${JSON.stringify(cx_badLp.errors)}`);

    // ── 6b. foreclosure case events (Directive 013) — lifecycle after the filing; synthetic case 2099CH00001 ──
    const cePropsBefore = await n(`SELECT COUNT(*)::int n FROM estatenex_properties`);
    const ceH = 'source_url,observed_on,case_number,event_type,event_date,document_number\n';
    const ce1 = await imports.importCaseEventsCsv(q, { sourceKey: 'il_cook_clerk_recordings', filename: 'fx-ce1.csv', importedBy: user,
      csvText: ceH + `${cx_CLERK},2026-12-20,2099CH00001,dismissed,2026-12-18,\n${cx_CLERK},2026-12-20,2099CH99999,sold,2026-12-18,\n` });
    const ceCase = async () => (await q(`SELECT status FROM estatenex_foreclosure_cases WHERE case_number='2099CH00001'`)).rows[0].status;
    const ceProps = await n(`SELECT COUNT(*)::int n FROM estatenex_properties`);
    if (ce1.events_recorded === 1 && ce1.status_changes === 1 && ce1.unknown_cases === 1 && await ceCase() === 'dismissed' && ceProps === cePropsBefore)
      ok('case event: a dismissal moves the case to dismissed; an unknown case creates nothing (no property, no case)'); else bad(`case events: ${JSON.stringify(ce1)} status ${await ceCase()} props ${ceProps}`);
    const ceEv = (await q(`SELECT signal_date::text d, observed_at::date::text o FROM estatenex_distress_signals WHERE source_ref='CE|2099CH00001|dismissed|2026-12-18'`)).rows[0];
    if (ceEv && ceEv.d === '2026-12-18' && ceEv.o === '2026-12-20') ok('event date (2026-12-18) and observed date (2026-12-20) are stored separately'); else bad(`event dates: ${JSON.stringify(ceEv)}`);
    const ce2 = await imports.importCaseEventsCsv(q, { sourceKey: 'il_cook_clerk_recordings', filename: 'fx-ce2.csv', importedBy: user,
      csvText: ceH + `${cx_CLERK},2026-12-21,2099CH00001,dismissed,2026-12-18,\n${cx_CLERK},2026-12-21,2099CH00001,sale_scheduled,2026-12-01,\n` });
    if (ce2.duplicates_prevented === 1 && ce2.out_of_order === 1 && ce2.status_changes === 0 && await ceCase() === 'dismissed')
      ok('a retried event is not recorded twice; an older event is kept as history but never moves a dismissed case back to active'); else bad(`retry/order: ${JSON.stringify(ce2)} status ${await ceCase()}`);
    const ceBad = await imports.importCaseEventsCsv(q, { sourceKey: 'il_cook_clerk_recordings', filename: 'fx-ce3.csv', importedBy: user,
      csvText: ceH + `https://aggregator.example/x,2026-12-21,2099CH00001,paid_off,2026-12-30,\n` });
    if (ceBad.imported === 0 && /must be on/.test(JSON.stringify(ceBad.errors)) && /event_type must be/.test(JSON.stringify(ceBad.errors)) && /after observed_on/.test(JSON.stringify(ceBad.errors)))
      ok('a case event from the wrong host, of an unknown type (no "paid_off" inference), or dated after it was observed is rejected'); else bad(`bad events: ${JSON.stringify(ceBad.errors)}`);
    await q(`UPDATE estatenex_sources SET access_status='pending_review' WHERE key='il_cook_clerk_recordings'`);
    let ceRefused = ''; try { await imports.importCaseEventsCsv(q, { sourceKey: 'il_cook_clerk_recordings', csvText: ceH, importedBy: user }); } catch (e) { ceRefused = e.message; }
    await q(`UPDATE estatenex_sources SET access_status='manual_only' WHERE key='il_cook_clerk_recordings'`);
    if (/pending_review/.test(ceRefused)) ok('case events are refused while the source permission is pending review'); else bad(`permission gate: ${ceRefused}`);

    // ── 6c. case events: same-date conflict, reopen, re-filing, multi-case parcel, county isolation, concurrency ──
    const ceRun = (name, rows) => imports.importCaseEventsCsv(q, { sourceKey: 'il_cook_clerk_recordings', filename: name, importedBy: user, csvText: ceH + rows });
    const cf = await ceRun('fx-ce4.csv', `${cx_CLERK},2026-12-21,2099CH00001,sale_scheduled,2026-12-18,\n`);
    const cfTask = await n(`SELECT COUNT(*)::int n FROM estatenex_research_tasks WHERE task_type='case_docket_review' AND status='open'`);
    if (cf.conflicts === 1 && await ceCase() === 'unknown' && cfTask === 1) ok('same-date conflicting events (dismissed + sale_scheduled on 2026-12-18) → case status unknown and a docket-review task; no order is guessed');
    else bad(`same-date conflict: ${JSON.stringify(cf)} status ${await ceCase()} tasks ${cfTask}`);
    const ro = await ceRun('fx-ce5.csv', `${cx_CLERK},2026-12-22,2099CH00001,reopened,2026-12-22,\n`);
    if (ro.status_changes === 1 && await ceCase() === 'filed') ok('a later "reopened" event returns the case to filed'); else bad(`reopen: ${JSON.stringify(ro)} ${await ceCase()}`);
    const readiness = require('../src/lib/estatenex/readiness');
    const refile = cx_lp.split('\n')[0] + `\n${cx_CLERK},2026-12-23,9933400009,2026-12-23,99-99-999-001-0000,1 Fixture Ave,Chicago,60601,2099CH00002,2026-12-22,Fixture Bank NA,,,,,,\n`;
    const rf = await imports.importLisPendensCsv(q, { csvText: refile, filename: 'fx-refile.csv', importedBy: user });
    const rfCases = await n(`SELECT COUNT(*)::int n FROM estatenex_foreclosure_cases WHERE property_id=$1`, [cx_lpProp.id]);
    const rfD = await readiness.load(q, cx_lpProp.id);
    if (rf.properties_created === 0 && rfCases === 2 && rfD.fcase && rfD.fcase.case_number === '2099CH00002' && rfD.fcase.status === 'filed')
      ok('a re-filing on the same parcel adds a second case to the same property; the dossier reads the newest case'); else bad(`refile: ${JSON.stringify(rf)} cases ${rfCases} fcase ${JSON.stringify(rfD.fcase)}`);
    const lakeSrc = (await q(`SELECT key, base_url, access_status FROM estatenex_sources WHERE key='il_lake_circuit_clerk_cases'`)).rows[0];
    await q(`UPDATE estatenex_sources SET access_status='manual_only' WHERE key=$1`, [lakeSrc.key]);
    const lakeUrl = lakeSrc.base_url ? new URL('/fx', lakeSrc.base_url).href : 'https://example.invalid/fx';
    const iso = await imports.importCaseEventsCsv(q, { sourceKey: lakeSrc.key, filename: 'fx-ce-lake.csv', importedBy: user, csvText: ceH + `${lakeUrl},2026-12-23,2099CH00002,dismissed,2026-12-23,\n` });
    await q(`UPDATE estatenex_sources SET access_status=$2 WHERE key=$1`, [lakeSrc.key, lakeSrc.access_status]);
    const isoStatus = (await q(`SELECT status FROM estatenex_foreclosure_cases WHERE case_number='2099CH00002'`)).rows[0].status;
    if (iso.unknown_cases === 1 && iso.events_recorded === 0 && isoStatus === 'filed') ok('a Lake source cannot change a Cook case with the same number (county isolation)'); else bad(`isolation: ${JSON.stringify(iso)} ${isoStatus}`);
    const conc = async (obs) => { const c = await pool.connect(); try { await c.query('BEGIN'); const r = await imports.importCaseEventsCsv((sql, p) => c.query(sql, p),
      { sourceKey: 'il_cook_clerk_recordings', filename: `fx-conc-${obs}.csv`, importedBy: user, csvText: ceH + `${cx_CLERK},${obs},2099CH00002,judgment_entered,2026-12-23,\n` });
      await new Promise((res) => setTimeout(res, 150)); await c.query('COMMIT'); return r; } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); } };
    const [k1, k2] = await Promise.all([conc('2026-12-23'), conc('2026-12-24')]);
    const concN = await n(`SELECT COUNT(*)::int n FROM estatenex_distress_signals WHERE source_ref='CE|2099CH00002|judgment_entered|2026-12-23'`);
    if (concN === 1 && k1.events_recorded + k2.events_recorded === 1 && k1.duplicates_prevented + k2.duplicates_prevented === 1) ok('two concurrent imports of the same event record it exactly once');
    else bad(`concurrency: ${concN} ${JSON.stringify([k1, k2])}`);

    // ── 7. manual comparable sales (fixture subject; authorised/manual-only source; batch is all-or-nothing) ──
    const compsLib = require('../src/lib/estatenex/comps');
    const cs0 = await n(`SELECT COUNT(*)::int n FROM estatenex_comparable_sales`);
    let csRefused = '';
    try { await compsLib.addManualComps(q, { propertyId: cx_lpProp.id, sourceKey: 'il_cook_assessor_parcel_sales', comps: [{}], selectedBy: user, today: '2026-12-15' }); } catch (e) { csRefused = e.message; }
    if (/comparables are recorded only from an authorised or manual-only source/.test(csRefused)) ok('comparables from a source that is not authorised or manual-only are refused'); else bad(`source gate: ${csRefused}`);
    const good = { address: '3 Fixture Ave, Chicago', sale_date: '2026-06-23', price: 245000, distance_miles: 0.14, living_sqft: 1449, bedrooms: 3, bathrooms: 1,
      validity_code: 'Q – QUALIFIED', arms_length: true, evidence_url: 'https://tax.example.gov/fx/1', adjustments: { gla: -14050, bath: 5000 }, adjustment_method: 'stated assumptions' };
    const badBatch = await compsLib.addManualComps(q, { propertyId: cx_lpProp.id, sourceKey: 'il_cook_clerk_recordings', selectedBy: user, today: '2026-12-15',
      comps: [good, { ...good, address: '4 Fixture Ave', sale_date: '2027-01-02' }, { ...good, address: '5 Fixture Ave', validity_code: '' }, { ...good, address: '6 Fixture Ave', arms_length: undefined }] });
    const csAfterBad = await n(`SELECT COUNT(*)::int n FROM estatenex_comparable_sales`);
    const be = JSON.stringify(badBatch.errors);
    if (badBatch.recorded === 0 && csAfterBad === cs0 && /in the future/.test(be) && /validity_code is required/.test(be) && /arms_length must be/.test(be))
      ok('an invalid batch records nothing: future sale, missing validity code and missing arms-length judgment are each named'); else bad(`bad batch: ${be} ${cs0}->${csAfterBad}`);
    const okBatch = await compsLib.addManualComps(q, { propertyId: cx_lpProp.id, sourceKey: 'il_cook_clerk_recordings', selectedBy: user, today: '2026-12-15',
      comps: [good, { ...good, address: '7 Fixture Ave', price: 150000, arms_length: false, included: false, exclusion_reason: 'trustee deed, U-coded' }] });
    const stored = (await q(`SELECT verification_status, arms_length, included, adjustments FROM estatenex_comparable_sales WHERE id = ANY($1) ORDER BY id`, [okBatch.ids])).rows;
    if (okBatch.recorded === 2 && stored.length === 2 && stored.every((r) => r.verification_status === 'unverified') && stored[0].adjustments._evidence.validity_code === 'Q – QUALIFIED'
        && stored[0].adjustments._evidence.evidence_url === 'https://tax.example.gov/fx/1' && stored[1].included === false)
      ok('valid comparables are stored unverified, with validity code, evidence URL and the exclusion kept'); else bad(`stored: ${JSON.stringify(stored)}`);
    const csAgain = await compsLib.addManualComps(q, { propertyId: cx_lpProp.id, sourceKey: 'il_cook_clerk_recordings', selectedBy: user, today: '2026-12-15', comps: [{ ...good, address: '3 FIXTURE AVE, CHICAGO' }] });
    if (csAgain.recorded === 0 && csAgain.skipped === 1) ok('re-entering the same address and sale date is skipped, not duplicated'); else bad(`again: ${JSON.stringify(csAgain)}`);

    // ── 8. listed inventory (manual-only agency source; price history; delisting) ──
    const LH = 'source_url,observed_on,listing_type,address,city,county,zip,asking_price,status,listing_id,investor_eligible_on,broker_name\n';
    let liRefused = '';
    try { await imports.importListingCsv(q, { sourceKey: 'us_fannie_homepath', csvText: LH + 'https://homepath.example/p/1,2026-12-15,gse,9 Fixture Ct,Riverdale,Cook,60827,159000,active,FX-1,,\n', filename: 'fx-li0.csv', importedBy: user }); } catch (e) { liRefused = e.message; }
    if (/need an access review of authorized or manual_only/.test(liRefused)) ok('listing import refuses a source still pending review'); else bad(`listing source gate: ${liRefused}`);
    await q(`UPDATE estatenex_sources SET access_status='manual_only' WHERE key='us_fannie_homepath'`);
    const li1 = await imports.importListingCsv(q, { sourceKey: 'us_fannie_homepath', filename: 'fx-li1.csv', importedBy: user,
      csvText: LH + 'https://homepath.example/p/1,2026-12-10,gse,9 Fixture Ct,Riverdale,Cook,60827,"159,000",active,FX-1,2026-12-20,Fixture Broker\n'
        + 'https://homepath.example/p/2,2026-12-10,gse,10 Fixture Ct,Elgin,Kane,60120,99000,active,FX-2,,\n'
        + 'http://homepath.example/p/3,2026-12-10,gse,11 Fixture Ct,Riverdale,Cook,60827,0,active,FX-3,,\n' });
    const liErr = JSON.stringify(li1.errors);
    const liRow = (await q(`SELECT l.listing_type, l.listing_status, l.asking_price::float AS p, l.contact_name, l.property_id FROM estatenex_listings l
                             JOIN estatenex_source_records r ON r.id = l.source_record_id WHERE r.external_id = 'listing:FX-1'`)).rows[0];
    if (li1.imported === 1 && /county must be one of/.test(liErr) && /must be the https address/.test(liErr) && /asking_price must be a positive/.test(liErr)
        && liRow && liRow.listing_type === 'gse' && liRow.p === 159000 && liRow.contact_name === 'Fixture Broker')
      ok('a valid listing is stored; an unapproved county, a non-https source and a zero price are each rejected'); else bad(`listing import: ${JSON.stringify(li1)} ${JSON.stringify(liRow)}`);
    const li2 = await imports.importListingCsv(q, { sourceKey: 'us_fannie_homepath', filename: 'fx-li2.csv', importedBy: user,
      csvText: LH + 'https://homepath.example/p/1,2026-12-15,gse,9 Fixture Ct,Riverdale,Cook,60827,135000,active,FX-1,2026-12-20,\n' });
    const priceFacts = (await q(`SELECT value_numeric::float AS v, verification_status FROM estatenex_property_facts WHERE property_id=$1 AND field='asking_price' ORDER BY id`, [liRow.property_id])).rows;
    const pcEvents = await n(`SELECT COUNT(*)::int n FROM estatenex_property_events WHERE property_id=$1 AND event_type='price_changed'`, [liRow.property_id]);
    if (li2.price_changes === 1 && pcEvents === 1 && priceFacts.length === 2 && priceFacts[0].v === 159000 && priceFacts[1].v === 135000 && li2.properties_created === 0)
      ok('a price cut updates the listing, keeps the old asking price as history and records one price_changed event'); else bad(`price change: ${JSON.stringify(li2)} facts ${JSON.stringify(priceFacts)} events ${pcEvents}`);
    const li3 = await imports.importListingCsv(q, { sourceKey: 'us_fannie_homepath', filename: 'fx-li3.csv', importedBy: user,
      csvText: LH + 'https://homepath.example/p/1,2026-12-15,gse,9 Fixture Ct,Riverdale,Cook,60827,135000,sold,FX-1,,\n' });
    const liEnd = (await q(`SELECT l.listing_status, l.delisted_on::text AS d FROM estatenex_listings l JOIN estatenex_source_records r ON r.id = l.source_record_id WHERE r.external_id = 'listing:FX-1'`)).rows[0];
    if (li3.delisted === 1 && li3.price_changes === 0 && liEnd.listing_status === 'sold' && liEnd.d === '2026-12-15') ok('a sold listing is marked delisted on the day it was observed'); else bad(`delist: ${JSON.stringify(li3)} ${JSON.stringify(liEnd)}`);

    // ── 8b. an unpriced listing (no published price, status unknown) is recorded without inventing one ──
    const liU = await imports.importListingCsv(q, { sourceKey: 'us_fannie_homepath', filename: 'fx-liu.csv', importedBy: user,
      csvText: LH + 'https://homepath.example/p/u1,2026-12-16,land_bank,31 Fixture Ct,Oak Lawn,Cook,60453,,unknown,FX-U1,,\n'
        + 'https://homepath.example/p/u2,2026-12-16,land_bank,32 Fixture Ct,Oak Lawn,Cook,60453,,active,FX-U2,,\n' });
    const uRow = (await q(`SELECT l.asking_price, l.listing_status, l.property_id FROM estatenex_listings l JOIN estatenex_source_records r ON r.id = l.source_record_id WHERE r.external_id = 'listing:FX-U1'`)).rows[0];
    const uFacts = uRow ? await n(`SELECT COUNT(*)::int n FROM estatenex_property_facts WHERE property_id=$1 AND field='asking_price'`, [uRow.property_id]) : -1;
    if (liU.imported === 1 && uRow && uRow.asking_price === null && uRow.listing_status === 'unknown' && uFacts === 0 && /asking_price must be a positive amount/.test(JSON.stringify(liU.errors)))
      ok('an unpriced listing with status unknown is stored with no asking price and no price fact; a blank price on an active listing is rejected');
    else bad(`unpriced listing: ${JSON.stringify(liU)} ${JSON.stringify(uRow)} facts ${uFacts}`);

    // ── 8d. today's inquiry candidates (Directive 015): live, fresh, broker-routed listings only ──
    const BH = 'source_url,observed_on,listing_type,address,city,county,zip,asking_price,status,listing_id,listed_on,broker_name,broker_phone,advertised_terms,source_updated_on\n';
    const BU = 'https://broker.example/mls';
    let bRef = ''; try { await imports.importListingCsv(q, { sourceKey: 'il_broker_mls_listings', csvText: BH, importedBy: user }); } catch (e) { bRef = e.message; }
    if (/pending_review/.test(bRef)) ok('the broker MLS source is off by default (pending review)'); else bad(`broker gate: ${bRef}`);
    await q(`UPDATE estatenex_sources SET access_status='manual_only' WHERE key='il_broker_mls_listings'`);
    const b1 = await imports.importListingCsv(q, { sourceKey: 'il_broker_mls_listings', filename: 'fx-b1.csv', importedBy: user, csvText: BH
      + `${BU}/A,2026-12-23,mls,21 Fixture Ln,Winthrop Harbor,Lake,60096,405000,active,FXM-A,2026-12-01,Fixture Agent,555-0100,assumable_va;price_reduced,2026-12-20\n`
      + `${BU}/B,2026-12-23,mls,22 Fixture Ln,Antioch,Lake,60002,300000,pending,FXM-B,,Fixture Agent,,,\n`
      + `${BU}/C,2026-12-01,mls,23 Fixture Ln,Antioch,Lake,60002,120000,active,FXM-C,,Fixture Agent,,as_is,\n`
      + `${BU}/D,2026-12-23,mls,24 Fixture Ln,Zion,Lake,60099,110000,active,FXM-D,,,,fixer,\n`
      + `${BU}/E,2026-12-23,mls,25 Fixture Ln,Zion,Lake,60099,,unknown,FXM-E,,Fixture Agent,,,\n`
      + `${BU}/F,2026-12-23,mls,26 Fixture Ln,Zion,Lake,60099,99000,sold,FXM-F,,Fixture Agent,,,\n`
      + `${BU}/G,2026-12-23,mls,27 Fixture Ln,Zion,Lake,60099,99000,active,FXM-G,,Fixture Agent,,subject_to,\n` });
    if (b1.imported === 6 && /advertised_terms must be from/.test(JSON.stringify(b1.errors))) ok('an unknown advertised term ("subject_to") is rejected; six listings stored'); else bad(`broker import: ${JSON.stringify(b1)}`);
    const termFact = (await q(`SELECT f.value_text, f.verification_status, f.note FROM estatenex_property_facts f JOIN estatenex_source_records r ON r.property_id=f.property_id
        WHERE r.external_id='listing:FXM-A' AND f.field='advertised_terms'`)).rows[0];
    if (termFact && termFact.value_text === 'assumable_va;price_reduced' && termFact.verification_status === 'unverified' && /not eligibility/.test(termFact.note))
      ok('advertised terms are stored as an unverified claim, never as eligibility'); else bad(`terms fact: ${JSON.stringify(termFact)}`);
    await imports.importListingCsv(q, { sourceKey: 'il_broker_mls_listings', filename: 'fx-b1h.csv', importedBy: user, csvText: BH
      + `${BU}/H,2026-12-23,mls,28 Fixture Ln,Zion,Lake,60099,98000,active,FXM-H,,Fixture Agent,,as_is,\n` });
    const hRec = (await q(`SELECT id, property_id, source_id FROM estatenex_source_records WHERE external_id='listing:FXM-H'`)).rows[0];
    await ingest.recordFact(q, { propertyId: hRec.property_id, sourceId: hRec.source_id, recordId: hRec.id, factClass: 'status', field: 'occupancy', valueText: 'occupied', asOf: '2026-12-23', note: 'fixture' });
    await q(`UPDATE estatenex_property_facts SET verification_status='verified', verified_by='fixture', verified_at=NOW() WHERE property_id=$1 AND field='occupancy'`, [hRec.property_id]);
    const ic = await readiness.inquiryCandidates(q, { today: '2026-12-24' });
    const icTop = ic.top.filter((t) => /fixture ln/i.test(t.address));
    const icW = Object.fromEntries(ic.watchlist.filter((t) => /fixture ln/i.test(t.address)).map((t) => [t.address.split(',')[0], t.excluded_because.join('|')]));
    if (icTop.length === 1 && /21 FIXTURE/i.test(icTop[0].address) && /servicer/.test(icTop[0].next_action) && /investor or LLC/.test(icTop[0].next_action)
        && /not purchase-ready/.test(icTop[0].readiness) && icTop[0].unknown.some((u) => /after-repair value/.test(u)) && icTop[0].cash_required_at_asking_cents === null)
      ok('only the active, fresh, broker-routed listing is a top candidate; its unknowns stay unknown and it is labelled not purchase-ready'); else bad(`top: ${JSON.stringify(icTop)}`);
    const wv = Object.values(icW).join(' ; ');
    if (/occupied/.test(wv) && /listing is pending/.test(wv) && /last observed 23 days ago/.test(wv) && /no listing broker/.test(wv) && /listing is unknown/.test(wv) && /listing is sold/.test(wv))
      ok('pending, stale, broker-less, unknown, sold and classification-deferred (verified occupied) listings go to the watchlist with their reasons'); else bad(`watch: ${JSON.stringify(icW)}`);
    const b2 = await imports.importListingCsv(q, { sourceKey: 'il_broker_mls_listings', filename: 'fx-b2.csv', importedBy: user, csvText: BH
      + `${BU}/A,2026-12-24,mls,21 Fixture Ln,Winthrop Harbor,Lake,60096,399000,active,FXM-A,2026-12-01,Fixture Agent,555-0100,assumable_va;price_reduced,2026-12-24\n` });
    const ic2 = (await readiness.inquiryCandidates(q, { today: '2026-12-24' })).top.filter((t) => /fixture ln/i.test(t.address));
    if (b2.properties_created === 0 && b2.price_changes === 1 && ic2.length === 1 && ic2[0].asking_price_cents === 39900000) ok('a re-observed listing is deduplicated (same property, price change recorded, one candidate)');
    else bad(`dedupe: ${JSON.stringify(b2)} ${JSON.stringify(ic2.map((t) => t.asking_price_cents))}`);
    await imports.importListingCsv(q, { sourceKey: 'il_broker_mls_listings', filename: 'fx-b3.csv', importedBy: user, csvText: BH
      + `${BU}/A,2026-12-24,mls,21 Fixture Ln,Winthrop Harbor,Lake,60096,399000,pending,FXM-A,,,,,\n` });
    const ic3 = await readiness.inquiryCandidates(q, { today: '2026-12-24' });
    if (!ic3.top.some((t) => /fixture ln/i.test(t.address)) && ic3.watchlist.some((t) => /21 FIXTURE/i.test(t.address) && /pending/.test(t.excluded_because.join()))) ok('a listing that goes contingent leaves the top list the same day');
    else bad('contingent listing still ranked');
    const icLate = (await readiness.inquiryCandidates(q, { today: '2027-01-10' })).top.filter((t) => /fixture ln/i.test(t.address));
    if (icLate.length === 0) ok('candidates expire when not re-observed within the freshness window'); else bad(`expiry: ${icLate.length}`);

    // ── 8e. foreclosure sales and pre-foreclosure filings in the shortlist ──
    const SH = 'source_url,observed_on,address,city,zip,sale_date,status,case_number\n'; const SU = 'https://www.dupagesheriff.org/foreclosureListings';
    await imports.importAuctionCsv(q, { sourceKey: 'il_dupage_sheriff_sales', filename: 'fx-sale.csv', importedBy: user, csvText: SH
      + `${SU}/s1,2026-12-23,31 Fixture Ct,Wheaton,60187,2027-01-05,scheduled,2026CH00031\n`
      + `${SU}/s2,2026-12-23,32 Fixture Ct,Wheaton,60187,2027-01-05,cancelled,2026CH00032\n`
      + `${SU}/s3,2026-12-01,33 Fixture Ct,Wheaton,60187,2027-01-05,scheduled,2026CH00033\n`
      + `${SU}/s4,2026-12-23,34 Fixture Ct,Wheaton,60187,2026-12-20,scheduled,2026CH00034\n` });
    const sc = await readiness.inquiryCandidates(q, { today: '2026-12-24' });
    const sTop = sc.top.filter((t) => /fixture ct/i.test(t.address));
    const sW = sc.watchlist.filter((t) => /fixture ct/i.test(t.address)).map((t) => t.excluded_because.join('|')).join(' ; ');
    if (sTop.length === 1 && /31 FIXTURE/i.test(sTop[0].address) && sTop[0].listing_type === 'judicial_sale' && /sale officer/.test(sTop[0].broker.role)
        && /cash only/.test(sTop[0].readiness) && /No bid without founder approval/.test(sTop[0].next_action) && sTop[0].unknown.some((u) => /title/.test(u)))
      ok('a fresh scheduled sale ranks as a cash-only auction prospect routed to the sale officer, with title and condition unknown'); else bad(`sale top: ${JSON.stringify(sTop)}`);
    if (/sale is cancelled/.test(sW) && /sale status last observed 23 days ago/.test(sW) && /sale date has passed/.test(sW))
      ok('cancelled, stale and past sales go to the watchlist with their reasons'); else bad(`sale watch: ${sW}`);
    const pf = sc.watchlist.find((t) => t.listing_type === 'pre_foreclosure');
    if (pf && /no permitted contact route/.test(pf.excluded_because[0]) && !sc.top.some((t) => t.listing_type === 'pre_foreclosure'))
      ok('a pre-foreclosure filing is never a top candidate: no permitted contact route for a private homeowner'); else bad(`pre-foreclosure: ${JSON.stringify(pf)}`);

    // ── 8f. multi-source search filters and coverage (Directive 017) ──
    const fAll = await readiness.inquiryCandidates(q, { today: '2026-12-24' });
    const fDu = await readiness.inquiryCandidates(q, { today: '2026-12-24', county: 'dupage' });
    const fLakeSales = await readiness.inquiryCandidates(q, { today: '2026-12-24', county: 'Lake', channel: 'judicial_sale' });
    const fCity = await readiness.inquiryCandidates(q, { today: '2026-12-24', city: 'Wheaton', channel: 'judicial_sale' });
    if (fDu.top.every((x) => /dupage/i.test(x.county)) && fDu.top.some((x) => /31 FIXTURE/i.test(x.address)) && !fLakeSales.top.some((x) => /31 FIXTURE/i.test(x.address))
        && fCity.top.some((x) => /31 FIXTURE/i.test(x.address)) && fCity.top.every((x) => x.listing_type === 'judicial_sale') && fCity.watchlist.every((x) => x.listing_type === 'judicial_sale'))
      ok('county, city and channel filters select only matching candidates and watchlist entries'); else bad(`filters: ${JSON.stringify([fAll.top.length, fDu.top.map((x) => x.county), fLakeSales.top.length, fCity.top.length])}`);
    const pfOnly = await readiness.inquiryCandidates(q, { today: '2026-12-24', channel: 'pre_foreclosure' });
    if (pfOnly.top.length === 0 && pfOnly.watchlist.length >= 1 && pfOnly.watchlist.every((x) => x.listing_type === 'pre_foreclosure')) ok('the pre-foreclosure channel yields watchlist entries only, never a top candidate');
    else bad(`pre-foreclosure channel: ${pfOnly.top.length}/${pfOnly.watchlist.length}`);
    let chErr = ''; try { await readiness.inquiryCandidates(q, { today: '2026-12-24', channel: 'zillow_scrape' }); } catch (e) { chErr = e.message; }
    const wide = await readiness.inquiryCandidates(q, { today: '2026-12-24', freshDays: 999 });
    if (/channel must be one of/.test(chErr) && wide.fresh_days === 30) ok('an unknown channel is refused and the freshness window is capped at 30 days'); else bad(`channel/fresh: ${chErr} ${wide.fresh_days}`);
    const tx = await readiness.inquiryCandidates(q, { today: '2026-12-24', state: 'TX' });
    if (tx.top.length === 0 && /no verified sources for this state/.test(tx.coverage.verdict) && fAll.coverage.state === 'IL' && fAll.coverage.sources.total > 0 && fAll.portfolio.computed === false)
      ok('coverage says "no verified sources" for an unregistered state (no national claim); IL shows its registry; portfolio not computed without confirmed capital'); else bad(`coverage: ${JSON.stringify([tx.coverage, fAll.coverage, fAll.portfolio])}`);
    const bySrcSale = await readiness.inquiryCandidates(q, { today: '2026-12-24', source: 'il_dupage_sheriff_sales' });
    const bySrcList = await readiness.inquiryCandidates(q, { today: '2026-12-24', source: 'il_broker_mls_listings' });
    const allRows = (r) => [...r.top, ...r.watchlist];
    if (allRows(bySrcSale).length > 0 && allRows(bySrcSale).every((x) => x.listing_type === 'judicial_sale' && x.source_key === 'il_dupage_sheriff_sales')
        && allRows(bySrcList).length > 0 && allRows(bySrcList).every((x) => x.source_key === 'il_broker_mls_listings')
        && fAll.coverage.source_options.every((o) => o.access_status !== 'prohibited') && fAll.coverage.source_options.some((o) => o.key === 'il_dupage_sheriff_sales'))
      ok('selecting one acquisition source returns only that source; prohibited sources are not offered as filters'); else bad(`source filter: ${JSON.stringify([allRows(bySrcSale).map((x) => x.address), allRows(bySrcList).map((x) => x.source_key)])}`);
    const sTopEx = fCity.top.find((x) => /31 FIXTURE/i.test(x.address));
    if (sTopEx && sTopEx.exit_decision && sTopEx.exit_decision.route === 'insufficient_evidence' && sTopEx.exit_decision.rental.status === 'unknown')
      ok('a candidate without an after-repair value gets exit "insufficient evidence" and rental "unknown" — nothing estimated'); else bad(`exit on candidate: ${JSON.stringify(sTopEx && sTopEx.exit_decision)}`);

    // ── 9. county-record facts for an existing property, matched by PIN only ──
    await imports.importListingCsv(q, { sourceKey: 'us_fannie_homepath', filename: 'fx-li9.csv', importedBy: user,
      csvText: 'source_url,observed_on,listing_type,address,city,county,zip,asking_price,status,listing_id,pin\nhttps://homepath.example/p/9,2026-12-15,gse,19 Fixture Ct,Lansing,Cook,60438,200000,active,FX-9,29-36-999-001-0000\n' });
    const pfProp = (await q(`SELECT id FROM estatenex_properties WHERE parcel_id='29369990010000'`)).rows[0];
    const PH = 'source_url,observed_on,county,pin,bedrooms,full_baths,half_baths,living_sqft,year_built,property_class,assessed_value,assessment_year,tax_amount,tax_year,tax_status\n';
    let pfRefused = '';
    try { await imports.importParcelFactsCsv(q, { sourceKey: 'il_cook_assessor_characteristics', filename: 'fx-pf0.csv', importedBy: user, csvText: PH + 'https://datacatalog.cookcountyil.gov/resource/x54s-btds.json?pin=29369990010000,2026-12-15,Cook,29-36-999-001-0000,4,3,0,2699,1985,278,,,,,\n' }); } catch (e) { pfRefused = e.message; }
    if (/need an access review of authorized or manual_only/.test(pfRefused)) ok('county-record import refuses a source still pending review'); else bad(`parcel-facts source gate: ${pfRefused}`);
    await q(`UPDATE estatenex_sources SET access_status='authorized' WHERE key='il_cook_assessor_characteristics'`);
    const propsBefore = await n(`SELECT COUNT(*)::int n FROM estatenex_properties`);
    const pf1 = await imports.importParcelFactsCsv(q, { sourceKey: 'il_cook_assessor_characteristics', filename: 'fx-pf1.csv', importedBy: user, csvText: PH
      + 'https://datacatalog.cookcountyil.gov/resource/x54s-btds.json?pin=29369990010000,2026-12-15,Cook,29-36-999-001-0000,4,3,0,2699,1985,278,31000,2025,6100.50,2025,paid\n'
      + 'https://datacatalog.cookcountyil.gov/resource/x54s-btds.json?pin=29369990020000,2026-12-15,Cook,29-36-999-002-0000,3,1,,1200,1950,,,,,,\n'
      + 'https://evil.example/x,2026-12-15,Cook,29-36-999-001-0000,4,,,,,,,,,,\n' });
    const pfFacts = Object.fromEntries((await q(`SELECT field, value_numeric::float AS v, value_text AS t, verification_status AS vs FROM estatenex_property_facts
                                                  WHERE property_id=$1 AND verification_status <> 'superseded'`, [pfProp.id])).rows.map((r) => [r.field, r]));
    const pfIdent = (await q(`SELECT identity_status FROM estatenex_properties WHERE id=$1`, [pfProp.id])).rows[0].identity_status;
    const propsAfter = await n(`SELECT COUNT(*)::int n FROM estatenex_properties`);
    const pfErr = JSON.stringify(pf1.errors);
    if (pf1.imported === 1 && pf1.unmatched === 1 && propsAfter === propsBefore && /source_url must be on datacatalog/.test(pfErr) && /no EstateNex property carries PIN/.test(pfErr)
        && pfFacts.bedrooms && pfFacts.bedrooms.v === 4 && pfFacts.living_sqft.v === 2699 && pfFacts.year_built.v === 1985 && pfFacts.assessed_value.v === 31000
        && pfFacts.tax_bill_amount.v === 6100.5 && pfFacts.tax_status.t === 'paid' && !pfFacts.half_baths
        && Object.values(pfFacts).filter((f) => f.vs !== 'unverified').length === 0 && pfIdent === 'provisional')
      ok('county facts land on the existing property by PIN, unverified; an unknown PIN creates nothing; a foreign host is rejected; a zero count is not a fact; identity stays provisional');
    else bad(`parcel facts: ${JSON.stringify(pf1)} facts ${JSON.stringify(pfFacts)} identity ${pfIdent} props ${propsBefore}->${propsAfter}`);

    // ── 10. interrupted runs: an old 'running' run is closed with the reason; a fresh one is untouched; the day can run again ──
    const irSrc = (await q(`SELECT id FROM estatenex_sources WHERE key='il_lake_parcels'`)).rows[0].id;
    const oldRun = (await ingest.startRun(q, irSrc, { trigger: require('../src/lib/estatenex/collect').RUN_TRIGGER, idempotencyKey: 'fx-ir:daily:2026-12-17', startedBy: user })).run;
    const newRun = (await ingest.startRun(q, irSrc, { trigger: 'manual', idempotencyKey: 'fx-ir:fresh', startedBy: user })).run;
    await q(`UPDATE estatenex_collection_runs SET started_at = NOW() - INTERVAL '3 hours' WHERE id=$1`, [oldRun.id]);
    const recovered = await ingest.recoverInterrupted(q);
    const oldAfter = (await q(`SELECT status, finished_at IS NOT NULL AS fin, error_summary FROM estatenex_collection_runs WHERE id=$1`, [oldRun.id])).rows[0];
    const newAfter = (await q(`SELECT status FROM estatenex_collection_runs WHERE id=$1`, [newRun.id])).rows[0];
    const retry = await ingest.startRun(q, irSrc, { trigger: require('../src/lib/estatenex/collect').RUN_TRIGGER, idempotencyKey: 'fx-ir:daily:2026-12-17', startedBy: user });
    if (recovered.map(String).includes(String(oldRun.id)) && oldAfter.status === 'failed' && oldAfter.fin && /^interrupted/.test(oldAfter.error_summary)
        && newAfter.status === 'running' && retry.duplicate === false)
      ok('an interrupted run is closed as failed with the reason, a fresh run is untouched, and the same day can collect again');
    else bad(`interrupted runs: ${JSON.stringify({ recovered, oldAfter, newAfter, retryDup: retry.duplicate })}`);
    for (const id of [oldRun.id, newRun.id, retry.run.id]) await q(`DELETE FROM estatenex_collection_runs WHERE id=$1`, [id]).catch(() => {});
  } finally { await pool.end(); }
}

main()
  .catch((e) => { bad(`harness error: ${e && e.stack ? e.stack.split('\n').slice(0, 5).join(' | ') : e}`); })
  .finally(() => {
    stopTlsCluster();
    console.log(fail ? `\nFAIL — ${fail} ingestion check(s) failed` : '\nPASS — ingestion is idempotent, deduplicating and history-keeping');
    process.exit(fail ? 1 : 0);
  });
