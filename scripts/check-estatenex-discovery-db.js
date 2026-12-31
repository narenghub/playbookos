#!/usr/bin/env node
// ── ESTATENEX DISCOVERY OPERATIONS, END TO END, ON A REAL DATABASE ────────────
//
//   node scripts/check-estatenex-discovery-db.js   exit 0 = every claim holds · 1 = one does not · 3 = not executed
//
// Founder P0 (30 Dec 2026): the schedule ran every day and reported 0 errors, yet nothing new was
// discovered, and the work queue kept showing tasks with December deadlines on properties nobody had
// observed for weeks. This proves the fix on a fully migrated database:
//
//   D1  discovery status separates discovery from enrichment and says why each source is not scheduled
//   D2  a STALE observation imported by hand opens no task and says why
//   D3  a FRESH observation opens exactly one actionable task per credible property, none for others
//   D4  re-imports reconcile idempotently: no duplicate property, no duplicate open task
//   D5  listing imports: a listing with a contact route is tasked; one without is not
//   D6  after a fresh import, discovery status reports the live observation and its age
//   D7  the active queue shows only credible, current, unblocked work; the rest is parked with reasons,
//       nothing deleted and nothing marked done
//   D8  revalidation restores only when the property is credible now, and is audited
//   D9  the same task parks itself again once its observation ages past the window
//   D10 negative controls: each guard is what excludes its case
//
// ALL DATA HERE IS SYNTHETIC FIXTURE DATA — every address is "Fixture …" and the network is never touched.
// NOTHING HERE IS A REAL OPPORTUNITY. Real opportunities come only from real source observations.
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { notExecuted } = require('./lib/pg-cluster');
const { startTlsCluster, stopTlsCluster } = require('./lib/pg-tls-cluster');

const ROOT = path.join(__dirname, '..');
let fail = 0; let pass = 0;
const ok = (m) => { pass++; console.log(`  ok    ${m}`); };
const bad = (m) => { fail++; console.log(`  FAIL  ${m}`); };
const check = (cond, m, detail) => (cond ? ok(m) : bad(`${m}${detail !== undefined ? ` — ${JSON.stringify(detail).slice(0, 400)}` : ''}`));

// The import validators refuse an observation dated in the future, so the fixture dates are relative to
// the real Chicago date the check runs on.
const addDays = (d, k) => new Date(Date.parse(`${d}T00:00:00Z`) + k * 86400000).toISOString().slice(0, 10);
const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const LATER = addDays(TODAY, 10);
const STALE_DAY = addDays(TODAY, -18);
const SALE_DAY = addDays(TODAY, 3);
const PAST_SALE = addDays(TODAY, -4);
const ENV_ON = { ESTATENEX_DAILY_CYCLE_ENABLED: '1', ESTATENEX_CONTACT_EMAIL: 'fixture@example.invalid' };

async function main() {
  const db = startTlsCluster(55985, 'endisc-');
  if (!db) notExecuted('no Postgres server available — the discovery check needs a real cluster');
  const env = { ...process.env, DATABASE_URL: db.url, DATABASE_CA_CERT_FILE: db.ca, JWT_SECRET: 'endisc-only',
    ADMIN_EMAIL: 'endisc@example.invalid', ADMIN_PASSWORD: 'EnDisc-Only-91' };
  delete env.MIGRATION_DATABASE_URL;
  try { execFileSync(process.execPath, ['scripts/migrate.js'], { cwd: ROOT, env, stdio: 'pipe' }); ok('fresh database migrated'); }
  catch (e) { bad(`migrate failed: ${String(e.stdout || '').slice(-400)}`); return; }

  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: db.url, ssl: { ca: fs.readFileSync(db.ca, 'utf8'), rejectUnauthorized: true } });
  const raw = (sql, p) => pool.query(sql, p);
  // Every write runs as a named actor, as the routes do, so the audit trigger records who did it.
  const asActor = async (actor, fn) => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query(`SELECT set_config('estatenex.actor', $1, true)`, [actor]);
    const r = await fn((s, p) => c.query(s, p)); await c.query('COMMIT'); return r; } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); } };
  const n = async (sql, p) => (await raw(sql, p)).rows[0].n;
  const D = require('../src/lib/estatenex/discovery');
  const imports = require('../src/lib/estatenex/imports');
  const ops = require('../src/lib/estatenex/operations');
  const user = String((await raw(`SELECT id FROM users ORDER BY id LIMIT 1`)).rows[0].id);

  try {
    // Mirror production's registry state, in this fixture database only.
    await raw(`UPDATE estatenex_sources SET access_status='authorized', cost_class='free', permitted_usage=COALESCE(permitted_usage,'fixture: internal research'),
                 terms_reviewed_at=COALESCE(terms_reviewed_at, NOW()), collection_enabled=true WHERE key IN ('il_lake_parcels','il_lake_tax_parcel_info')`);
    await raw(`UPDATE estatenex_sources SET access_status='manual_only', base_url=COALESCE(base_url,'https://www.homepath.fanniemae.com') WHERE key='us_fannie_homepath'`);
    const sheriffUrl = (await raw(`SELECT base_url FROM estatenex_sources WHERE key='il_lake_sheriff_sales'`)).rows[0].base_url;
    const hpUrl = (await raw(`SELECT base_url FROM estatenex_sources WHERE key='us_fannie_homepath'`)).rows[0].base_url;
    const S = (id) => `${new URL(sheriffUrl).origin}/Sales/SaleDetails?PropertyId=${id}`;
    const H = (id) => `${new URL(hpUrl).origin}/listing/FX${id}`;

    // ── D1 ────────────────────────────────────────────────────────────────
    console.log('\n── D1 discovery status before any observation');
    const s0 = await D.sourceStatus(raw, { today: TODAY, env: ENV_ON, now: new Date('2027-01-02T18:00:00Z') });
    const by = (st, k) => st.sources.find((x) => x.key === k);
    check(by(s0, 'il_lake_parcels').role === 'enrichment' && by(s0, 'il_lake_parcels').mode === 'scheduled' && !!by(s0, 'il_lake_parcels').next_run,
      'D1a Lake parcels is ENRICHMENT, scheduled, with a next run', by(s0, 'il_lake_parcels'));
    check(s0.next_scheduled_run === '2027-01-03T12:30:00.000Z', 'D1b next run is 06:30 Chicago the next morning (12:30 UTC in winter)', s0.next_scheduled_run);
    const sh0 = by(s0, 'il_lake_sheriff_sales');
    check(sh0.role === 'discovery' && sh0.mode === 'manual_import' && sh0.not_scheduled_because.some((w) => /access review pending review/.test(w)) && /auction/.test(sh0.manual_route.import),
      'D1c Lake sheriff is DISCOVERY, manual import, not scheduled because its access review is pending', sh0);
    const prohibited = s0.sources.find((x) => x.access_status === 'prohibited');
    check(prohibited && prohibited.mode === 'blocked' && !prohibited.manual_route, 'D1d a prohibited source is blocked, with no manual route', prohibited);
    check(s0.discovery_operational === false && /NOT operational/.test(s0.headline), 'D1e with no fresh observation, discovery is reported NOT operational', s0.headline);
    const sOff = await D.sourceStatus(raw, { today: TODAY, env: {} });
    check(by(sOff, 'il_lake_parcels').mode !== 'scheduled' && by(sOff, 'il_lake_parcels').not_scheduled_because.some((w) => /ESTATENEX_DAILY_CYCLE_ENABLED/.test(w)),
      'D1f with the cycle switch off, even an authorized source is reported not scheduled, with the reason', by(sOff, 'il_lake_parcels').not_scheduled_because);

    // ── D2 ────────────────────────────────────────────────────────────────
    console.log('\n── D2 a stale manual observation');
    const head = 'source_url,observed_on,address,city,zip,sheriff_number,sale_date,opening_bid,status\n';
    const stale = head + `${S(901)},${STALE_DAY},901 Fixture Lane,Zion,60099,FX000901,${SALE_DAY},,scheduled\n`;
    const r2 = await asActor(user, async (q) => { const r = await imports.importAuctionCsv(q, { sourceKey: 'il_lake_sheriff_sales', csvText: stale, filename: 'fixture-stale.csv', importedBy: user });
      r.tasks = await D.openObservationTasks(q, { runId: r.run_id, today: TODAY, by: user, assignTo: user }); return r; });
    const pStale = (await raw(`SELECT property_id FROM estatenex_source_records WHERE external_id LIKE 'FX000901|%'`)).rows[0].property_id;
    check(r2.tasks.created.length === 0 && r2.tasks.not_credible.length === 1 && r2.tasks.not_credible[0].reasons.some((w) => /last observed 18 days ago/.test(w)),
      'D2 an observation 18 days old opens no task, and says it is stale', r2.tasks);

    // ── D3 ────────────────────────────────────────────────────────────────
    console.log('\n── D3 a fresh manual observation');
    const fresh = head
      + `${S(901)},${TODAY},901 Fixture Lane,Zion,60099,FX000901,${SALE_DAY},,scheduled\n`
      + `${S(902)},${TODAY},902 Fixture Court,Waukegan,60085,FX000902,${SALE_DAY},,cancelled\n`
      + `${S(903)},${TODAY},903 Fixture Drive,Gurnee,60031,FX000903,${PAST_SALE},,scheduled\n`;
    const r3 = await asActor(user, async (q) => { const r = await imports.importAuctionCsv(q, { sourceKey: 'il_lake_sheriff_sales', csvText: fresh, filename: 'fixture-fresh.csv', importedBy: user });
      r.tasks = await D.openObservationTasks(q, { runId: r.run_id, today: TODAY, by: user, assignTo: user }); return r; });
    check(r3.tasks.created.length === 1 && Number(r3.tasks.created[0].property_id) === Number(pStale) && r3.tasks.created[0].due_on === addDays(SALE_DAY, -1),
      'D3a the re-observed scheduled sale gets ONE task, due the day before the sale', r3.tasks.created);
    const ncReasons = r3.tasks.not_credible.map((x) => x.reasons.join(' ')).join(' | ');
    check(r3.tasks.not_credible.length === 2 && /sale is cancelled/.test(ncReasons) && /has passed/.test(ncReasons), 'D3b the cancelled and the past sale get no task, each with its reason', r3.tasks.not_credible);
    check(r3.duplicates_prevented >= 1, 'D3c the re-observed sale reconciled onto the existing property (no duplicate property)', r3);

    // ── D4 ────────────────────────────────────────────────────────────────
    console.log('\n── D4 idempotent re-imports');
    const changed = head + `${S(901)},${TODAY},901 Fixture Lane,Zion,60099,FX000901,${SALE_DAY},"88,000.00",scheduled\n`;
    const r4 = await asActor(user, async (q) => { const r = await imports.importAuctionCsv(q, { sourceKey: 'il_lake_sheriff_sales', csvText: changed, filename: 'fixture-changed.csv', importedBy: user });
      r.tasks = await D.openObservationTasks(q, { runId: r.run_id, today: TODAY, by: user, assignTo: user }); return r; });
    const openObs = await n(`SELECT COUNT(*)::int n FROM estatenex_research_tasks WHERE property_id=$1 AND task_type=$2 AND status IN ('open','in_progress','blocked')`, [pStale, D.OBSERVATION_TASK]);
    check(r4.records_changed === 1 && r4.tasks.created.length === 0 && r4.tasks.duplicates_skipped.map(Number).includes(Number(pStale)) && openObs === 1,
      'D4a a changed observation updates the record and opens NO second task', { r4: r4.tasks, openObs });
    const props4 = await n(`SELECT COUNT(*)::int n FROM estatenex_properties`);
    const again = await asActor(user, (q) => imports.importAuctionCsv(q, { sourceKey: 'il_lake_sheriff_sales', csvText: changed, filename: 'fixture-changed.csv', importedBy: user }));
    check(again.duplicate === true && await n(`SELECT COUNT(*)::int n FROM estatenex_properties`) === props4, 'D4b the identical file is refused as a duplicate; nothing changes', again);

    // ── D5 ────────────────────────────────────────────────────────────────
    console.log('\n── D5 listing observations');
    const lhead = 'source_url,observed_on,listing_type,address,city,county,asking_price,status,broker_name,broker_phone\n';
    const lcsv = lhead + `${H(1)},${TODAY},gse,911 Fixture Avenue,Waukegan,Lake,"95,000",active,Fixture Broker,(000) 555-0101\n`
      + `${H(2)},${TODAY},gse,912 Fixture Avenue,Waukegan,Lake,"97,000",active,,\n`;
    const r5 = await asActor(user, async (q) => { const r = await imports.importListingCsv(q, { sourceKey: 'us_fannie_homepath', csvText: lcsv, filename: 'fixture-listings.csv', importedBy: user });
      r.tasks = await D.openObservationTasks(q, { runId: r.run_id, today: TODAY, by: user, assignTo: user }); return r; });
    check(r5.tasks.created.length === 1 && r5.tasks.created[0].channel === 'listing' && r5.tasks.not_credible.length === 1 && /no listing broker/.test(r5.tasks.not_credible[0].reasons.join(' ')),
      'D5 an active listing with a broker is tasked; one without a contact route is not', r5.tasks);
    const pListing = r5.tasks.created[0] && r5.tasks.created[0].property_id;

    // ── D6 ────────────────────────────────────────────────────────────────
    console.log('\n── D6 discovery status after a fresh observation');
    const s1 = await D.sourceStatus(raw, { today: TODAY, env: ENV_ON });
    const sh1 = by(s1, 'il_lake_sheriff_sales');
    check(s1.discovery_operational === true && sh1.last_successful_discovery_on === TODAY && sh1.stale_days === 0 && sh1.fresh_live_records === 1 && sh1.last_run && sh1.last_run.trigger === 'import',
      'D6a the sheriff source reports today\'s observation, 0 days stale, 1 fresh live record, last run = import', sh1);
    check(by(s1, 'us_fannie_homepath').fresh_live_records === 2 && by(s1, 'il_lake_parcels').last_successful_discovery_on === null,
      'D6b HomePath counts its live listings; an enrichment source never reports a "discovery" date', { hp: by(s1, 'us_fannie_homepath'), lp: by(s1, 'il_lake_parcels') });

    // ── D7 ────────────────────────────────────────────────────────────────
    console.log('\n── D7 the active queue');
    const pParcelOnly = (await raw(`INSERT INTO estatenex_properties (state, county, municipality, normalized_address, identity_status)
                                    VALUES ('IL','Lake','ZION','999 FIXTURE PARCEL ONLY RD, ZION, IL','provisional') RETURNING id`)).rows[0].id;
    const mk = (pid, type, due, status = 'open') => asActor(user, async (q) => (await q(`INSERT INTO estatenex_research_tasks (property_id, task_type, title, due_on, created_by, assigned_to, status)
                                                      VALUES ($1,$2,$3,$4,$5,$5,$6) RETURNING id`, [pid, type, `FIXTURE ${type}`, due, user, status])).rows[0].id);
    const tOverdue = await mk(pListing, 'fixture_overdue', addDays(TODAY, -10));
    const tStaleProp = await mk(pParcelOnly, 'fixture_parcel_only', addDays(TODAY, 8));
    const tBlocked = await mk(pListing, 'fixture_blocked', addDays(TODAY, 8), 'blocked');
    const tCurrent = await mk(pListing, 'fixture_current', addDays(TODAY, 6));
    // A property already in an open deal is past discovery: its research work is not parked for lack of a live listing.
    const pInDeal = (await raw(`INSERT INTO estatenex_properties (state, county, municipality, normalized_address, identity_status)
                                VALUES ('IL','Lake','ZION','998 FIXTURE DEAL RD, ZION, IL','provisional') RETURNING id`)).rows[0].id;
    await asActor(user, (q) => q(`INSERT INTO estatenex_deals (property_id, strategy, jurisdiction, created_by) VALUES ($1, 'fix_and_flip', 'IL', $2)`, [pInDeal, user]));
    const tInDeal = await mk(pInDeal, 'fixture_in_deal_research', addDays(TODAY, 6));
    const before = await n(`SELECT COUNT(*)::int n FROM estatenex_research_tasks WHERE assigned_to=$1`, [user]);
    const wq = await ops.workQueue(raw, { userId: user, admin: true, today: TODAY });
    const ids = (arr) => arr.map((t) => Number(t.id));
    const parkedWhy = Object.fromEntries(wq.parked.map((t) => [Number(t.id), t.parked_because.join(' | ')]));
    check(ids(wq.mine).includes(Number(tCurrent)) && !ids(wq.mine).includes(Number(tOverdue)) && !ids(wq.mine).includes(Number(tStaleProp)) && !ids(wq.mine).includes(Number(tBlocked)),
      'D7a the active queue holds the current task on a credible property, and not the overdue, blocked or parcel-only ones', ids(wq.mine));
    check(ids(wq.mine).includes(Number(tInDeal)), 'D7d research on a property in an open deal stays active without a live listing', parkedWhy[tInDeal]);
    check((parkedWhy[tOverdue] || '').includes(`overdue since ${addDays(TODAY, -10)}`) && /blocked/.test(parkedWhy[tBlocked] || '') && /no live sale or listing/.test(parkedWhy[tStaleProp] || ''),
      'D7b each parked task carries its reason', parkedWhy);
    check(wq.open_total === wq.mine.length + wq.parked.length && await n(`SELECT COUNT(*)::int n FROM estatenex_research_tasks WHERE assigned_to=$1`, [user]) === before
      && await n(`SELECT COUNT(*)::int n FROM estatenex_research_tasks WHERE assigned_to=$1 AND status='done'`, [user]) === 0,
    'D7c grouping deletes nothing and marks nothing done', { open_total: wq.open_total, mine: wq.mine.length, parked: wq.parked.length });

    // ── D8 ────────────────────────────────────────────────────────────────
    console.log('\n── D8 revalidation');
    const a0 = await n(`SELECT COUNT(*)::int n FROM estatenex_audit_log WHERE table_name='estatenex_research_tasks' AND row_id=$1 AND action='UPDATE'`, [tOverdue]);
    const rv1 = await asActor(user, (q) => D.revalidateTask(q, { taskId: tOverdue, today: TODAY, by: user }));
    const tRow = (await raw(`SELECT status, due_on::text, outcome_note FROM estatenex_research_tasks WHERE id=$1`, [tOverdue])).rows[0];
    const a1 = await n(`SELECT COUNT(*)::int n FROM estatenex_audit_log WHERE table_name='estatenex_research_tasks' AND row_id=$1 AND action='UPDATE' AND actor=$2`, [tOverdue, user]);
    check(rv1.restored && tRow.status === 'open' && tRow.due_on === addDays(TODAY, 2) && tRow.outcome_note.includes(`revalidated ${TODAY}`) && a1 === a0 + 1,
      'D8a an overdue task on a credible property is restored: status unchanged, due date moved, note added, audited with the actor', { rv1: rv1.reasons, tRow, a1 });
    const wq2 = await ops.workQueue(raw, { userId: user, admin: true, today: TODAY });
    check(ids(wq2.mine).includes(Number(tOverdue)), 'D8b the restored task is back in the active queue', ids(wq2.mine));
    const s2 = JSON.stringify((await raw(`SELECT * FROM estatenex_research_tasks WHERE id=$1`, [tStaleProp])).rows[0]);
    const rv2 = await asActor(user, (q) => D.revalidateTask(q, { taskId: tStaleProp, today: TODAY, by: user }));
    check(!rv2.restored && rv2.status === 409 && JSON.stringify((await raw(`SELECT * FROM estatenex_research_tasks WHERE id=$1`, [tStaleProp])).rows[0]) === s2,
      'D8c a task whose property has no live observation is NOT restored, and is left untouched', rv2);
    const rv3 = await asActor(user, (q) => D.revalidateTask(q, { taskId: tBlocked, today: TODAY, by: user }));
    check(!rv3.restored && /blocked/.test(rv3.reasons.join(' ')), 'D8d a blocked task is not restored by revalidation', rv3);
    const rv4 = await asActor(user, (q) => D.revalidateTask(q, { taskId: tCurrent, today: TODAY, by: user, userId: 'someone-else' }));
    check(!rv4.restored && rv4.status === 404, 'D8e an assigned-scope caller cannot revalidate someone else\'s task', rv4);

    // ── D9 ────────────────────────────────────────────────────────────────
    console.log('\n── D9 observations age out');
    const wqLater = await ops.workQueue(raw, { userId: user, admin: true, today: LATER });
    const obsTask = (await raw(`SELECT id FROM estatenex_research_tasks WHERE property_id=$1 AND task_type=$2`, [pListing, D.OBSERVATION_TASK])).rows[0].id;
    const laterWhy = (wqLater.parked.find((t) => Number(t.id) === Number(obsTask)) || {}).parked_because || [];
    check(!ids(wqLater.mine).includes(Number(obsTask)) && laterWhy.some((w) => /10 days ago/.test(w)), 'D9 ten days later the listing task parks itself: observation 10 days old', laterWhy);

    // ── D10 negative controls ─────────────────────────────────────────────
    console.log('\n── D10 negative controls: each guard is what excludes its case');
    const wide = (await D.liveStatus(raw, [pListing], { today: LATER, freshDays: 30 })).get(Number(pListing));
    check(wide.credible === true, 'D10a with a 30-day window the same listing is credible: the 7-day freshness rule is what parked it', wide);
    await raw(`UPDATE estatenex_auctions SET auction_status='scheduled' WHERE property_id = (SELECT property_id FROM estatenex_source_records WHERE external_id LIKE 'FX000902|%')`);
    const p902 = (await raw(`SELECT property_id FROM estatenex_source_records WHERE external_id LIKE 'FX000902|%'`)).rows[0].property_id;
    check((await D.liveStatus(raw, [p902], { today: TODAY })).get(Number(p902)).credible === true, 'D10b set back to scheduled, the cancelled sale is credible: the status rule is what excluded it');
    const p903 = (await raw(`SELECT property_id FROM estatenex_source_records WHERE external_id LIKE 'FX000903|%'`)).rows[0].property_id;
    check((await D.liveStatus(raw, [p903], { today: addDays(PAST_SALE, -1) })).get(Number(p903)).credible === true, 'D10c judged before its sale date, the past sale is credible: the date rule is what excluded it');
    const blockedOpen = D.partitionQueue([{ id: 1, property_id: pListing, status: 'open', due_on: addDays(TODAY, 8) }], new Map([[Number(pListing), { credible: true, reasons: [] }]]), { today: TODAY });
    check(blockedOpen.active.length === 1, 'D10d the same task open instead of blocked is active: the blocked rule is what parked it');

    // ── X independent cross-checks (release acceptance, 30 Dec 2026) ─────
    console.log('\n── X cross-checks: replay, every non-live status, deal and holding work');
    const replay = await asActor(user, (q) => D.openObservationTasks(q, { runId: r4.run_id, today: TODAY, by: user, assignTo: user }));
    check(replay.created.length === 0 && replay.duplicates_skipped.map(Number).includes(Number(pStale)),
      'X1 replaying task creation for an already-processed import creates nothing', replay);
    const statusCsv = head
      + `${S(921)},${TODAY},921 Fixture Way,Zion,60099,FX000921,${SALE_DAY},,sold\n`
      + `${S(922)},${TODAY},922 Fixture Way,Zion,60099,FX000922,${SALE_DAY},,sold_to_plaintiff\n`
      + `${S(923)},${TODAY},923 Fixture Way,Zion,60099,FX000923,${SALE_DAY},,unknown\n`
      + `${S(924)},${TODAY},924 Fixture Way,Zion,60099,FX000924,${SALE_DAY},,postponed\n`;
    const rx = await asActor(user, async (q) => { const r = await imports.importAuctionCsv(q, { sourceKey: 'il_lake_sheriff_sales', csvText: statusCsv, filename: 'fixture-statuses.csv', importedBy: user });
      r.tasks = await D.openObservationTasks(q, { runId: r.run_id, today: TODAY, by: user, assignTo: user }); return r; });
    const xr = rx.tasks.not_credible.map((x) => x.reasons.join(' ')).join(' | ');
    check(rx.tasks.created.length === 1 && rx.tasks.not_credible.length === 3 && /sale is sold\b/.test(xr) && /sold_to_plaintiff/.test(xr) && /sale is unknown/.test(xr),
      'X2 sold, sold-to-plaintiff and unknown sales are never tasked; a postponed sale is', rx.tasks);
    const lstat = lhead + ['pending', 'withdrawn', 'expired', 'unknown', 'sold'].map((st, i) => `${H(30 + i)},${TODAY},gse,${930 + i} Fixture Avenue,Waukegan,Lake,"90,000",${st},Fixture Broker,(000) 555-0101`).join('\n') + '\n';
    const rl = await asActor(user, async (q) => { const r = await imports.importListingCsv(q, { sourceKey: 'us_fannie_homepath', csvText: lstat, filename: 'fixture-listing-statuses.csv', importedBy: user });
      r.tasks = await D.openObservationTasks(q, { runId: r.run_id, today: TODAY, by: user, assignTo: user }); return r; });
    check(rl.tasks.created.length === 0 && rl.tasks.not_credible.length === 5 && rl.tasks.not_credible.every((x) => /listing is (pending|withdrawn|expired|unknown|sold)/.test(x.reasons.join(' '))),
      'X3 pending, withdrawn, expired, unknown and sold listings are never tasked', rl.tasks);
    // Holdings: an active holding is past discovery; a disposed one is not.
    const ent = (await raw(`INSERT INTO estatenex_legal_entities (legal_name, entity_type, formation_state, created_by) VALUES ('FIXTURE HOLDCO LLC','llc','IL',$1) RETURNING id`, [user])).rows[0].id;
    const newProp = async (addr) => (await raw(`INSERT INTO estatenex_properties (state, county, municipality, normalized_address, identity_status) VALUES ('IL','Lake','ZION',$1,'provisional') RETURNING id`, [addr])).rows[0].id;
    const pHeld = await newProp('997 FIXTURE HELD RD, ZION, IL'); const pSold = await newProp('996 FIXTURE SOLD RD, ZION, IL'); const pDealGone = await newProp('995 FIXTURE REJECTED RD, ZION, IL');
    await raw(`INSERT INTO estatenex_property_holdings (property_id, entity_id, acquired_on) VALUES ($1,$2,$3::date - 30)`, [pHeld, ent, TODAY]);
    await raw(`INSERT INTO estatenex_property_holdings (property_id, entity_id, acquired_on, disposed_on) VALUES ($1,$2,$3::date - 60,$3::date - 5)`, [pSold, ent, TODAY]);
    await asActor(user, async (q) => { const d = (await q(`INSERT INTO estatenex_deals (property_id, strategy, jurisdiction, created_by) VALUES ($1,'fix_and_flip','IL',$2) RETURNING id`, [pDealGone, user])).rows[0].id;
      await q(`UPDATE estatenex_deals SET stage='rejected', transition_reason='fixture: rejected' WHERE id=$1`, [d]); });
    const hv = await D.liveStatus(raw, [pHeld, pSold, pDealGone], { today: TODAY });
    check(hv.get(Number(pHeld)).credible && hv.get(Number(pHeld)).channel === 'holding' && !hv.get(Number(pSold)).credible && !hv.get(Number(pDealGone)).credible,
      'X4 an active holding is exempt; a disposed holding and a rejected deal are not', Object.fromEntries([...hv].map(([k, v]) => [k, [v.credible, v.channel]])));
    const dealRow = (await raw(`SELECT id FROM estatenex_deals WHERE property_id=$1`, [pInDeal])).rows[0].id;
    const tMilestone = await asActor(user, async (q) => (await q(`INSERT INTO estatenex_research_tasks (property_id, deal_id, task_type, title, due_on, created_by, assigned_to)
                                                    VALUES ($1,$2,'milestone_inspection','FIXTURE overdue milestone',$3::date - 9,$4,$4) RETURNING id`, [pStale, dealRow, TODAY, user])).rows[0].id);
    const wqX = await ops.workQueue(raw, { userId: user, admin: true, today: TODAY });
    check(ids(wqX.mine).includes(Number(tMilestone)), 'X5 an overdue deal milestone stays in the active queue (the deal workflow owns it)', (wqX.parked.find((t) => Number(t.id) === Number(tMilestone)) || {}).parked_because);
    const other = (await raw(`INSERT INTO users (id, name, email, role, password_hash) VALUES ('fx-other-user','Fixture Other','fx-other@example.invalid','estatenex_team','x') RETURNING id`)).rows[0].id;
    const wqOther = await ops.workQueue(raw, { userId: other, admin: false, today: TODAY });
    check(wqOther.open_total === 0 && wqOther.mine.length === 0 && wqOther.parked.length === 0 && wqOther.review.length === 0,
      'X6 another user sees none of these tasks, active or parked, and no review queue', { open_total: wqOther.open_total });

    // The scheduled discovery switch: nothing in this check enabled a source or started a collection run.
    check(await n(`SELECT COUNT(*)::int n FROM estatenex_collection_runs WHERE trigger <> 'import'`) === 0, 'D10e no scheduled or manual collection run was started; only imports');
  } finally {
    await pool.end().catch(() => {});
    stopTlsCluster(db);
  }
  console.log(`\n${fail ? 'FAIL' : 'PASS'} — ${pass} passed, ${fail} failed. All data above is synthetic fixture data; none of it is a real opportunity.`);
}

main().then(() => process.exit(fail ? 1 : 0), (e) => { console.error(e); process.exit(1); });
