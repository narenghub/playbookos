// ── DISCOVERY OPERATIONS (founder P0, 30 Dec 2026) ────────────────────────────
//
// The daily schedule was running and Collection History looked healthy, but nothing new was being
// DISCOVERED: the only enabled sources (Lake parcels, Lake tax parcel info) enrich properties we already
// know about. They never say a property is for sale. This module makes that distinction explicit and
// keeps the active work queue honest:
//
//   1. sourceStatus()   — every source with its ROLE (discovery / enrichment / context), how it can run
//                         (scheduled / manual import / blocked), why it is not scheduled, the next run,
//                         the last live observation, live and fresh record counts, and stale age.
//   2. liveStatus()     — is a property CURRENTLY a credible opportunity? An active listing or a scheduled
//                         or postponed sale, observed within the freshness window, with a contact route.
//                         The same rules the inquiry shortlist uses, in one place.
//   3. openObservationTasks() — after an approved manual import, one actionable task per newly credible
//                         property, never a duplicate of an open one.
//   4. partitionQueue() / revalidateTask() — the default queue shows only tasks whose property is still
//                         credible, not overdue and not blocked. Everything else is grouped as "needs
//                         revalidation": nothing is deleted, nothing is marked done, the audit trigger on
//                         estatenex_research_tasks records any change, and a task returns to the active
//                         queue only after its property passes liveStatus again.
//
// Nothing here collects from a source, enables a source, or contacts anyone. The clock is passed in.
'use strict';

const FRESH_DAYS = 7;
const SCHEDULE = { cron: '30 6 * * *', timezone: 'America/Chicago', label: 'daily 06:30 Chicago' };
const OPEN_TASK = ['open', 'in_progress', 'blocked'];
const LIVE_AUCTION = ['scheduled', 'postponed'];
const OBSERVATION_TASK = 'confirm_live_opportunity';
const DEAL_CLOSED = ['closed', 'archived', 'rejected', 'declined', 'expired', 'cancelled', 'withdrawn'];

// A source DISCOVERS when its records say a property can be bought: a sale list, an REO/agency listing,
// a land bank inventory, an MLS feed, a foreclosure filing. It ENRICHES when it describes a parcel we
// already know about. Named by key first (the registry is ours), then by kind.
const DISCOVERY_KEY = /sheriff|judicial|auction|homepath|homesteps|hud_home|land_bank|mls|listing|lis_pendens|recordings|court_bulk|circuit_clerk|reo/;
const ENRICHMENT_KEY = /parcel|assessor|tax_|characteristics|assessed|open_data|violations|fmr|rent/;
function roleOf(source) {
  const k = String(source.key || '');
  if (DISCOVERY_KEY.test(k)) return 'discovery';
  if (ENRICHMENT_KEY.test(k)) return 'enrichment';
  if (['court_officer', 'financial_institution'].includes(source.kind)) return 'discovery';
  if (source.kind === 'government') return 'enrichment';
  return 'context';
}

function daysBetween(a, b) { return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000); }

// Next 06:30 America/Chicago strictly after `now`, as an ISO timestamp. DST-safe: the offset is read for
// the candidate day itself.
function nextScheduledRun(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: SCHEDULE.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  const parts = (d) => Object.fromEntries(fmt.formatToParts(d).map((p) => [p.type, p.value]));
  for (let add = 0; add < 3; add++) {
    const base = new Date(now.getTime() + add * 86400000);
    const p = parts(base);
    for (const off of [5, 6]) {
      const cand = new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), 6 + off, 30));
      const c = parts(cand);
      if (c.hour === '06' && c.minute === '30' && c.day === p.day && cand > now) return cand.toISOString();
    }
  }
  return null;
}

// Why a source is not collected on the schedule, in the order a person would fix them.
function scheduleBlockers(source, env) {
  const why = [];
  if (['prohibited', 'suspended'].includes(source.access_status)) why.push(`access ${source.access_status}${source.terms_summary ? `: ${String(source.terms_summary).slice(0, 160)}` : ''}`);
  else if (source.access_status === 'manual_only') why.push('manual only: automated retrieval is not permitted; a person reads the source and imports it');
  else if (source.access_status !== 'authorized') why.push(`access review ${String(source.access_status).replace(/_/g, ' ')}: founder approval of the source's terms is required before any automated run`);
  if (!source.collection_enabled) why.push('collection is switched off for this source');
  if (env.ESTATENEX_DAILY_CYCLE_ENABLED !== '1') why.push('the daily cycle is not activated (ESTATENEX_DAILY_CYCLE_ENABLED)');
  if (!env.ESTATENEX_CONTACT_EMAIL) why.push('no contact address configured for polite collection (ESTATENEX_CONTACT_EMAIL)');
  return why;
}
// Which import route a person may use for a source today. Mirrors the refusals in imports.js.
function manualRoute(source, role) {
  if (['prohibited', 'suspended'].includes(source.access_status)) return null;
  if (role !== 'discovery') return null;
  const k = source.key;
  if (/sheriff|judicial|auction/.test(k)) return { import: 'sheriff / auction CSV', endpoint: 'POST /api/estatenex/imports/auctions' };
  if (/lis_pendens|recordings/.test(k)) return ['authorized', 'manual_only'].includes(source.access_status) ? { import: 'lis pendens CSV', endpoint: 'POST /api/estatenex/imports/lis-pendens' } : null;
  if (['authorized', 'manual_only'].includes(source.access_status)) return { import: 'listings CSV', endpoint: 'POST /api/estatenex/imports/listings' };
  return null;
}

async function sourceStatus(q, { today, now = new Date(), env = process.env, freshDays = FRESH_DAYS } = {}) {
  const sources = (await q(`SELECT id, key, name, kind, access_status, collection_enabled, terms_summary, last_success_at FROM estatenex_sources ORDER BY key`)).rows;
  const lastRun = new Map((await q(`SELECT DISTINCT ON (source_id) source_id, id, trigger, status, started_at, finished_at, records_seen, records_new,
                                           records_changed, records_removed, error_count, error_summary
                                      FROM estatenex_collection_runs ORDER BY source_id, started_at DESC, id DESC`)).rows.map((r) => [String(r.source_id), r]));
  const lastOk = new Map((await q(`SELECT DISTINCT ON (source_id) source_id, id, trigger, started_at
                                     FROM estatenex_collection_runs WHERE status IN ('succeeded','partial') ORDER BY source_id, started_at DESC, id DESC`)).rows.map((r) => [String(r.source_id), r]));
  // Last LIVE observation per source: the newest observed_on of a sale or listing record.
  const obs = new Map((await q(`SELECT r.source_id, MAX(COALESCE((r.current_payload->>'observed_on')::date, r.last_seen_at::date))::text AS last_observed_on
                                  FROM estatenex_source_records r WHERE r.record_kind IN ('auction','listing','land_bank') GROUP BY r.source_id`)).rows.map((r) => [String(r.source_id), r.last_observed_on]));
  const live = new Map((await q(`SELECT s.source_id, COUNT(*)::int AS live,
                                        COUNT(*) FILTER (WHERE s.age_days <= $2)::int AS fresh
                                   FROM (SELECT a.source_id, ($1::date - COALESCE((r.current_payload->>'observed_on')::date, r.last_seen_at::date))::int AS age_days
                                           FROM estatenex_auctions a JOIN estatenex_source_records r ON r.id = a.source_record_id
                                          WHERE a.auction_status IN ('scheduled','postponed') AND (a.scheduled_for IS NULL OR a.scheduled_for::date >= $1::date) AND r.removed_at_source_at IS NULL
                                         UNION ALL
                                         SELECT r.source_id, ($1::date - COALESCE((r.current_payload->>'observed_on')::date, r.last_seen_at::date))::int
                                           FROM estatenex_listings l JOIN estatenex_source_records r ON r.id = l.source_record_id
                                          WHERE l.listing_status = 'active' AND r.removed_at_source_at IS NULL) s
                                  GROUP BY s.source_id`, [today, freshDays])).rows.map((r) => [String(r.source_id), r]));
  const next = nextScheduledRun(now);
  const rows = sources.map((s) => {
    const role = roleOf(s);
    const blockers = scheduleBlockers(s, env);
    const mode = ['prohibited', 'suspended'].includes(s.access_status) ? 'blocked' : blockers.length === 0 ? 'scheduled' : manualRoute(s, role) ? 'manual_import' : 'not_running';
    const lr = lastRun.get(String(s.id)) || null; const ok = lastOk.get(String(s.id)) || null;
    const lastObserved = obs.get(String(s.id)) || null;
    const lv = live.get(String(s.id)) || { live: 0, fresh: 0 };
    return {
      key: s.key, name: s.name, role, access_status: s.access_status, collection_enabled: !!s.collection_enabled, mode,
      not_scheduled_because: mode === 'scheduled' ? [] : blockers,
      next_run: mode === 'scheduled' ? next : null,
      manual_route: mode === 'manual_import' ? manualRoute(s, role) : null,
      last_run: lr ? { id: Number(lr.id), trigger: lr.trigger, status: lr.status, started_at: lr.started_at, seen: lr.records_seen, new: lr.records_new,
        changed: lr.records_changed, removed: lr.records_removed, errors: lr.error_count } : null,
      last_successful_run_at: ok ? ok.started_at : null,
      // Discovery is judged by what was OBSERVED live, not by whether a run "succeeded".
      last_successful_discovery_on: role === 'discovery' ? lastObserved : null,
      stale_days: role === 'discovery' && lastObserved ? daysBetween(lastObserved, today) : null,
      live_records: lv.live, fresh_live_records: lv.fresh,
    };
  });
  const disc = rows.filter((r) => r.role === 'discovery');
  const fresh = disc.filter((r) => r.fresh_live_records > 0);
  const operational = disc.some((r) => r.mode === 'scheduled') || fresh.length > 0;
  const headline = fresh.length
    ? `${fresh.reduce((n, r) => n + r.fresh_live_records, 0)} live record(s) observed within ${freshDays} days from ${fresh.map((r) => r.key).join(', ')}`
    : disc.some((r) => r.mode === 'scheduled')
      ? 'a discovery source is scheduled but has no live record observed within the freshness window'
      : `discovery is NOT operational: no discovery source is scheduled and none was observed within ${freshDays} days; the scheduled run enriches known parcels only`;
  return { as_of: today, fresh_days: freshDays, schedule: SCHEDULE, next_scheduled_run: next, discovery_operational: operational, headline,
    counts: { discovery: disc.length, discovery_scheduled: disc.filter((r) => r.mode === 'scheduled').length, discovery_manual: disc.filter((r) => r.mode === 'manual_import').length,
      discovery_blocked: disc.filter((r) => r.mode === 'blocked').length, enrichment_scheduled: rows.filter((r) => r.role === 'enrichment' && r.mode === 'scheduled').length },
    sources: rows };
}

// ── LIVE STATUS of properties, batched ───────────────────────────────────────
async function liveStatus(q, propertyIds, { today, freshDays = FRESH_DAYS } = {}) {
  const ids = [...new Set((propertyIds || []).map(Number).filter(Number.isSafeInteger))];
  const out = new Map(ids.map((id) => [id, { property_id: id, credible: false, channel: null, last_observed_on: null, age_days: null, sale_date: null, reasons: [] }]));
  if (!ids.length) return out;
  const auctions = (await q(`SELECT DISTINCT ON (a.property_id) a.property_id, a.auction_status, a.scheduled_for::date::text AS sale_date, a.sale_authority,
                                    r.removed_at_source_at, COALESCE((r.current_payload->>'observed_on')::date, r.last_seen_at::date)::text AS observed_on
                               FROM estatenex_auctions a JOIN estatenex_source_records r ON r.id = a.source_record_id
                              WHERE a.property_id = ANY($1::bigint[]) ORDER BY a.property_id, a.updated_at DESC, a.id DESC`, [ids])).rows;
  const listings = (await q(`SELECT DISTINCT ON (l.property_id) l.property_id, l.listing_status, l.contact_name, l.contact_phone, l.listing_url,
                                    r.removed_at_source_at, COALESCE((r.current_payload->>'observed_on')::date, r.last_seen_at::date)::text AS observed_on
                               FROM estatenex_listings l JOIN estatenex_source_records r ON r.id = l.source_record_id
                              WHERE l.property_id = ANY($1::bigint[]) ORDER BY l.property_id, l.updated_at DESC, l.id DESC`, [ids])).rows;
  const judge = (cur, cand) => {
    // Keep the first credible channel; otherwise keep every reason so a person can see what is missing.
    if (cur.credible) return;
    if (cand.ok) { Object.assign(cur, { credible: true, channel: cand.channel, last_observed_on: cand.observed_on, age_days: cand.age, sale_date: cand.sale_date || null, reasons: [] }); return; }
    cur.reasons.push(...cand.why.map((w) => `${cand.channel}: ${w}`));
    if (!cur.last_observed_on || (cand.observed_on && cand.observed_on > cur.last_observed_on)) { cur.last_observed_on = cand.observed_on; cur.age_days = cand.age; }
  };
  for (const a of auctions) {
    const age = a.observed_on ? daysBetween(a.observed_on, today) : null; const why = [];
    if (!LIVE_AUCTION.includes(a.auction_status)) why.push(`sale is ${a.auction_status}`);
    if (a.sale_date && a.sale_date < today) why.push(`sale date ${a.sale_date} has passed`);
    if (a.removed_at_source_at) why.push('removed from the source list');
    if (age == null || age > freshDays) why.push(`sale status last observed ${age == null ? 'never' : `${age} days ago`} (limit ${freshDays})`);
    if (!a.sale_authority) why.push('no sale officer recorded');
    judge(out.get(Number(a.property_id)), { ok: !why.length, channel: 'judicial_sale', observed_on: a.observed_on, age, sale_date: a.sale_date, why });
  }
  for (const l of listings) {
    const age = l.observed_on ? daysBetween(l.observed_on, today) : null; const why = [];
    if (l.listing_status !== 'active') why.push(`listing is ${l.listing_status}`);
    if (l.removed_at_source_at) why.push('removed from the source');
    if (age == null || age > freshDays) why.push(`listing last observed ${age == null ? 'never' : `${age} days ago`} (limit ${freshDays})`);
    if (!l.contact_name && !l.contact_phone) why.push('no listing broker or asset manager recorded');
    judge(out.get(Number(l.property_id)), { ok: !why.length, channel: 'listing', observed_on: l.observed_on, age, why });
  }
  // A property already in an open deal, or one we hold, is past discovery: its work is governed by the
  // deal's own stages and gates, not by whether a listing is still live.
  const inDeal = (await q(`SELECT property_id, 'deal' AS kind FROM estatenex_deals WHERE property_id = ANY($1::bigint[]) AND stage NOT IN (${DEAL_CLOSED.map((x) => `'${x}'`).join(',')})
                           UNION ALL SELECT property_id, 'holding' FROM estatenex_property_holdings WHERE property_id = ANY($1::bigint[]) AND disposed_on IS NULL`, [ids])).rows;
  for (const r of inDeal) {
    const v = out.get(Number(r.property_id));
    if (v && !v.credible) Object.assign(v, { credible: true, channel: r.kind, reasons: [] });
  }
  for (const v of out.values()) if (!v.credible && !v.reasons.length) v.reasons.push('no live sale or listing on record (parcel or research data only)');
  return out;
}

// ── TASKS FROM A FRESH IMPORT ────────────────────────────────────────────────
// One open task per credible property touched by the import run. A property that already has an open
// task of this type gets none (the NOT EXISTS is inside the INSERT, so two concurrent imports cannot
// both create one). Properties that are not credible are reported with their reasons, not tasked.
async function openObservationTasks(q, { runId, today, by, assignTo, freshDays = FRESH_DAYS }) {
  const pids = (await q(`SELECT DISTINCT property_id FROM estatenex_source_records WHERE last_seen_run_id = $1 AND property_id IS NOT NULL ORDER BY property_id`, [runId])).rows.map((r) => Number(r.property_id));
  const status = await liveStatus(q, pids, { today, freshDays });
  const created = []; const duplicates = []; const not_credible = [];
  for (const pid of pids) {
    const s = status.get(pid);
    if (!s.credible) { not_credible.push({ property_id: pid, reasons: s.reasons }); continue; }
    const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
    let due = addDays(today, 2);
    if (s.sale_date) { const dayBefore = addDays(s.sale_date, -1); if (dayBefore < due) due = dayBefore < today ? today : dayBefore; }
    const title = s.channel === 'judicial_sale'
      ? `Confirm the ${s.sale_date} sale is still on, and the opening bid and terms with the sale officer. Information only: no bid.`
      : 'Confirm the listing is active and its price and terms with the listing broker. Information only: no offer.';
    const row = (await q(`INSERT INTO estatenex_research_tasks (property_id, task_type, title, due_on, created_by, assigned_to)
                          SELECT $1, $2, $3, $4::date, $5, $6
                           WHERE NOT EXISTS (SELECT 1 FROM estatenex_research_tasks WHERE property_id = $1 AND task_type = $2 AND status = ANY($7::text[]))
                          RETURNING id`, [pid, OBSERVATION_TASK, title, due, by, assignTo || null, OPEN_TASK])).rows[0];
    if (row) created.push({ task_id: Number(row.id), property_id: pid, channel: s.channel, due_on: due }); else duplicates.push(pid);
  }
  return { properties_in_import: pids.length, created, duplicates_skipped: duplicates, not_credible };
}

// ── THE ACTIVE QUEUE ─────────────────────────────────────────────────────────
// Pure partition of open tasks given their properties' live status. Returns { active, parked }.
function partitionQueue(tasks, live, { today }) {
  const active = []; const parked = [];
  for (const t of tasks) {
    // A deal's own task (milestones, seller responses) belongs to the deal workflow: always visible.
    if (t.deal_id != null) { active.push({ ...t, live: live.get(Number(t.property_id)) || null }); continue; }
    const why = [];
    if (t.status === 'blocked') why.push('task is blocked');
    const due = t.due_on ? String(t.due_on instanceof Date ? t.due_on.toISOString() : t.due_on).slice(0, 10) : null;
    if (due && due < today) why.push(`overdue since ${due}`);
    const s = live.get(Number(t.property_id));
    if (!s || !s.credible) why.push(...((s && s.reasons) || ['property not checked']).slice(0, 3));
    // A task already submitted for review is the reviewer's, not the queue's: it stays visible.
    if (why.length && t.review_status !== 'submitted') parked.push({ ...t, parked_because: why, live: s || null });
    else active.push({ ...t, live: s || null });
  }
  return { active, parked };
}

// Restore one parked task: only if its property is credible NOW. Moves an overdue due date to the
// working window; never changes status, never marks anything done. Returns { restored, reasons, task }.
async function revalidateTask(q, { taskId, today, by, userId = null, freshDays = FRESH_DAYS }) {
  const t = (await q(`SELECT * FROM estatenex_research_tasks WHERE id = $1 AND ($2::text IS NULL OR assigned_to = $2)`, [taskId, userId])).rows[0];
  if (!t) return { restored: false, status: 404, reasons: ['task not found'] };
  if (!OPEN_TASK.includes(t.status)) return { restored: false, status: 409, reasons: [`task is ${t.status}`] };
  if (t.status === 'blocked') return { restored: false, status: 409, reasons: ['task is blocked: record what unblocked it and set it open first'] };
  const s = (await liveStatus(q, [t.property_id], { today, freshDays })).get(Number(t.property_id));
  if (!s.credible) return { restored: false, status: 409, reasons: s.reasons, live: s };
  const due = t.due_on ? new Date(t.due_on).toISOString().slice(0, 10) : null;
  const newDue = due && due >= today ? due : new Date(Date.parse(`${today}T00:00:00Z`) + 2 * 86400000).toISOString().slice(0, 10);
  const note = `revalidated ${today} by ${by}: ${s.channel} observed ${s.last_observed_on}${s.sale_date ? `, sale ${s.sale_date}` : ''}`;
  const row = (await q(`UPDATE estatenex_research_tasks SET due_on = $2::date,
                          outcome_note = CASE WHEN outcome_note IS NULL OR outcome_note = '' THEN $3 ELSE outcome_note || E'\n' || $3 END
                        WHERE id = $1 RETURNING *`, [taskId, newDue, note])).rows[0];
  return { restored: true, status: 200, reasons: [], live: s, task: row };
}

module.exports = { FRESH_DAYS, SCHEDULE, OBSERVATION_TASK, roleOf, nextScheduledRun, scheduleBlockers, manualRoute, sourceStatus, liveStatus,
  openObservationTasks, partitionQueue, revalidateTask, daysBetween };
