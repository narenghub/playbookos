// ── DAILY COLLECTION (Founder standing authorization, 8 Dec 2026) ─────────────
//
// Runs the ENABLED connectors before the 06:30 briefing, so the briefing reports fresh data rather than
// summarising what a person last imported. Only sources with an authorised access review AND
// collection_enabled are touched. A source that is not enabled, or a client that refuses to start
// (no ESTATENEX_CONTACT_EMAIL), is reported as NOT ATTEMPTED with its reason, never skipped silently.
//
// Steps, in order:
//   1. il_lake_parcels: match provisional Lake properties to the county parcel registry (identity).
//   2. il_lake_tax_parcel_info: characteristics, assessed values, recorded sales and rule-selected
//      comparables for properties with exactly one candidate PIN (pilot.researchProperty).
//   3. Research tasks: one open task per property for an identity the registry could not resolve.
//
// Each property is its own transaction, so one bad record never rolls back the others. Request
// pacing, robots and retries are politeClient's (rate limit, request cap, 2 retries).
'use strict';

const ingest = require('./ingest');
const lakeParcels = require('./connectors/lake-parcels');
const lakeSheriff = require('./connectors/lake-sheriff');
const pilot = require('./pilot');
const { politeClient } = require('./http');

const ACTOR = 'cron:estatenex-daily-collection';
// estatenex_collection_runs.trigger accepts 'schedule' | 'manual' | 'import' (the daily-runs table says 'scheduled').
const RUN_TRIGGER = 'schedule';
const MATCH_LIMIT = 40;   // properties matched per day (each is 1–2 requests at the source's rate limit)
const RESEARCH_LIMIT = 10; // properties researched per day (each is several requests)

function clientFor(source, env) {
  return politeClient({ env, accessMethod: source.access_method, minIntervalMs: source.rate_limit_ms, maxRequests: source.max_requests_per_run });
}

async function asAgent(withTransaction, fn) {
  return withTransaction(async (c) => {
    await c.query(`SELECT set_config('estatenex.actor', $1, true)`, [ACTOR]);
    return fn((sql, p) => c.query(sql, p));
  });
}

// Opens the run, gives the caller a client, closes the run with its counts whatever happens.
async function withSourceRun({ query, key, today, env, makeClient = clientFor }, work) {
  const at = new Date().toISOString();
  const source = await ingest.getSource(query, key);
  if (!source.collection_enabled) return { source: key, attempted: false, reason: `not enabled (access status: ${source.access_status})`, at };
  let client;
  try { client = makeClient(source, env); }
  catch (e) { return { source: key, attempted: false, reason: e.message, at }; }
  const { run, duplicate } = await ingest.startRun(query, source.id, { trigger: RUN_TRIGGER, idempotencyKey: `${key}:daily:${today}`, startedBy: ACTOR });
  if (duplicate) return { source: key, attempted: false, reason: `already collected for ${today} (run ${run.id})`, at };
  try {
    const stats = await work({ source, client, run });
    const fin = await ingest.finishRun(query, run.id, { ...stats.run, http_requests: client.requests(),
      error_summary: [...(stats.errors || []).slice(0, 10), ...client.notes()].join(' | ') || null });
    return { source: key, attempted: true, run_id: run.id, status: fin.status, at, http_requests: client.requests(), ...stats.report };
  } catch (e) {
    await ingest.finishRun(query, run.id, { status: 'failed', error_count: 1, error_summary: e.message }).catch(() => {});
    return { source: key, attempted: true, run_id: run.id, status: 'failed', at, error: e.message };
  }
}

async function matchParcels({ query, withTransaction, today, env, makeClient }) {
  return withSourceRun({ query, key: 'il_lake_parcels', today, env, makeClient }, async ({ source, client, run }) => {
    const props = (await query(`SELECT * FROM estatenex_properties p WHERE p.state='IL' AND p.county='Lake' AND p.identity_status='provisional'
                                  AND NOT EXISTS (SELECT 1 FROM estatenex_parcel_matches m WHERE m.property_id=p.id AND m.matched_at > NOW() - INTERVAL '1 day')
                                ORDER BY p.id LIMIT $1`, [MATCH_LIMIT])).rows;
    const publishedAt = await lakeParcels.layerPublishedAt(client);
    const outcomes = {}; const errors = []; const unresolved = [];
    for (const p of props) {
      try {
        const r = await asAgent(withTransaction, (q) => lakeParcels.matchProperty(q, { client, source, property: p, runId: run.id, by: ACTOR, publishedAt }));
        outcomes[r.outcome] = (outcomes[r.outcome] || 0) + 1;
        if (r.outcome === 'unresolved' || r.outcome === 'conflict') unresolved.push({ id: p.id, outcome: r.outcome });
      } catch (e) {
        errors.push(`property ${p.id}: ${e.message}`);
        if (e.name === 'AccessRefused' || e.name === 'LimitReached') break;
      }
    }
    return { run: { records_seen: props.length, error_count: errors.length, missing_fields: { not_in_source: lakeParcels.NOT_IN_THIS_SOURCE } },
      errors, report: { properties_checked: props.length, outcomes, errors: errors.length, unresolved } };
  });
}

async function researchParcels({ query, withTransaction, today, env, makeClient }) {
  return withSourceRun({ query, key: 'il_lake_tax_parcel_info', today, env, makeClient }, async ({ client, run }) => {
    // Properties with exactly one candidate PIN and no tax-parcel research in the last 7 days.
    const rows = (await query(`SELECT DISTINCT ON (m.property_id) m.property_id, m.candidate_pins
                                 FROM estatenex_parcel_matches m JOIN estatenex_properties p ON p.id = m.property_id
                                WHERE p.state='IL' AND p.county='Lake'
                                  AND NOT EXISTS (SELECT 1 FROM estatenex_source_records r JOIN estatenex_sources s ON s.id = r.source_id
                                                   WHERE s.key='il_lake_tax_parcel_info' AND r.property_id = m.property_id AND r.last_seen_at > NOW() - INTERVAL '7 days')
                                ORDER BY m.property_id, m.id DESC`)).rows
      .filter((m) => Array.isArray(m.candidate_pins) && m.candidate_pins.length === 1).slice(0, RESEARCH_LIMIT);
    const done = []; const errors = [];
    for (const m of rows) {
      try {
        const r = await asAgent(withTransaction, (q) => pilot.researchProperty(q, { client, propertyId: m.property_id, pin: m.candidate_pins[0], today, by: ACTOR, runId: run.id }));
        done.push({ property_id: m.property_id,
          comps_used: r && r.indication ? r.indication.comps_used : 0,
          preliminary_value: r && r.indication ? r.indication.indication : null,
          analysis_status: r && r.analysis ? r.analysis.status : null,
          max_allowable_offer: r && r.analysis && r.analysis.mao_cents != null ? Math.floor(r.analysis.mao_cents / 100) : null });
      } catch (e) {
        errors.push(`property ${m.property_id}: ${e.message}`);
        if (e.name === 'AccessRefused' || e.name === 'LimitReached') break;
      }
    }
    return { run: { records_seen: rows.length, error_count: errors.length }, errors,
      report: { properties_researched: done.length, errors: errors.length, screened: done } };
  });
}

// One open 'resolve_parcel_identity' task per unresolved property; never a duplicate.
async function openIdentityTasks({ withTransaction, unresolved, today }) {
  let created = 0;
  for (const u of unresolved) {
    const n = await asAgent(withTransaction, async (q) => (await q(
      `INSERT INTO estatenex_research_tasks (property_id, task_type, title, due_on, created_by, assigned_to)
       SELECT $1, 'resolve_parcel_identity', $2, ($3::date + 3), $4, NULL
        WHERE NOT EXISTS (SELECT 1 FROM estatenex_research_tasks WHERE property_id=$1 AND task_type='resolve_parcel_identity' AND status <> 'done')`,
      [u.id, `Resolve the parcel for this address (registry: ${u.outcome})`, today, ACTOR])).rowCount);
    created += n;
  }
  return created;
}

// 0. il_lake_sheriff_sales: DISCOVERY. New sales, status and opening-bid changes, sales gone from the list.
// The existing connector, unchanged; refused unless the source has an authorised review and is enabled.
async function discoverSheriffSales({ query, withTransaction, today, env, makeClient }) {
  return withSourceRun({ query, key: 'il_lake_sheriff_sales', today, env, makeClient }, async ({ source, client, run }) => {
    const stats = await asAgent(withTransaction, (q) => lakeSheriff.collect(q, { source, client, runId: run.id, by: ACTOR }));
    return { run: { records_seen: stats.records_seen, records_new: stats.records_new, records_changed: stats.records_changed, error_count: stats.error_count,
      missing_fields: stats.missing_fields }, errors: stats.errors,
      report: { records_seen: stats.records_seen, records_new: stats.records_new, records_changed: stats.records_changed, records_removed: stats.records_removed } };
  });
}

async function collectEnabled({ query, withTransaction, today, env = process.env, makeClient }) {
  const started_at = new Date().toISOString();
  let recovered_runs = [];
  try { recovered_runs = await ingest.recoverInterrupted(query); } catch (e) { recovered_runs = [`recovery failed: ${e.message}`]; }
  const discovery = await discoverSheriffSales({ query, withTransaction, today, env, makeClient });
  const parcels = await matchParcels({ query, withTransaction, today, env, makeClient });
  const research = await researchParcels({ query, withTransaction, today, env, makeClient });
  let tasks_created = 0;
  try { tasks_created = await openIdentityTasks({ withTransaction, unresolved: parcels.unresolved || [], today }); }
  catch (e) { parcels.task_error = e.message; }
  return { started_at, finished_at: new Date().toISOString(), sources: [discovery, parcels, research], recovered_runs, research_tasks_created: tasks_created };
}

// THE 06:30 SCHEDULED CYCLE, end to end: one transaction holds a transaction-scoped advisory lock for the
// day for the whole cycle (collection + briefing). A second replica fails to take it and does nothing, so
// nothing is collected twice; readiness.runDailyCycle's own one-run-per-day guard stands behind it.
const CYCLE_LOCK_CLASS = 610617002;
async function runScheduledCycle({ query, withTransaction, today, env = process.env, makeClient }) {
  const readiness = require('./readiness');
  const by = 'cron:estatenex-daily-briefing';
  return withTransaction(async (c) => {
    await c.query(`SELECT set_config('estatenex.actor', $1, true)`, [by]);
    const got = (await c.query(`SELECT pg_try_advisory_xact_lock($1::int, hashtext($2::text)) AS got`, [CYCLE_LOCK_CLASS, String(today)])).rows[0].got;
    if (!got) return { skipped: 'another replica holds the cycle for today' };
    const prior = (await c.query(`SELECT id FROM estatenex_daily_runs WHERE run_date = $1 AND trigger = 'scheduled' ORDER BY id LIMIT 1`, [today])).rows[0];
    if (prior) return { id: prior.id, skipped: 'already_ran_today' };
    let collection;
    try { collection = await collectEnabled({ query, withTransaction, today, env, makeClient }); }
    catch (e) { collection = { attempted: false, reason: `collection step failed: ${e.message}`, sources: [] }; }
    return readiness.runDailyCycle((sql, p) => c.query(sql, p), { today, by, trigger: 'scheduled', env, collection });
  });
}

module.exports = { RUN_TRIGGER, discoverSheriffSales, collectEnabled, runScheduledCycle, matchParcels, researchParcels, openIdentityTasks, MATCH_LIMIT, RESEARCH_LIMIT, ACTOR, CYCLE_LOCK_CLASS };
