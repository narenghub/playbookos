'use strict';
// ── EARLY ACQUISITION AGENT (Founder Directive 004 §11, §12) ──────────────────
//
// Research, calculate, organise, draft. It reads what the sources recorded, computes each property's
// timeline with the deterministic engine, opens research tasks (never twice), and assembles the daily
// briefing. It has no code path that contacts anyone, submits an offer, signs, bids or commits money:
// there is no outbound sender in EstateNex, and outbound contact can only be LOGGED by a person, through
// a database gate (acquisition-schema.js).
//
// Every function takes `today` explicitly; nothing reads the clock, so a briefing is reproducible.

const { computeTimeline, BANDS } = require('./timeline');

// One row per property that has any foreclosure-timeline evidence: the latest observed auction and/or a
// recorded foreclosure case, plus the earliest lis pendens signal.
const TIMELINE_INPUTS_SQL = `
  WITH a AS (
    SELECT DISTINCT ON (property_id) property_id, (scheduled_for AT TIME ZONE 'America/Chicago')::date AS sale_date,
           auction_status, case_number AS sheriff_ref, updated_at
      FROM estatenex_auctions ORDER BY property_id, updated_at DESC, id DESC),
  fc AS (
    SELECT DISTINCT ON (property_id) property_id, case_number, filed_on, served_on, judgment_on, abandoned_finding,
           sale_date AS case_sale_date, status AS case_status
      FROM estatenex_foreclosure_cases ORDER BY property_id, observed_at DESC, id DESC),
  lp AS (
    SELECT property_id, MIN(signal_date) AS lis_pendens_on FROM estatenex_distress_signals
     WHERE signal = 'lis_pendens' AND property_id IS NOT NULL GROUP BY property_id)
  SELECT p.id AS property_id, p.normalized_address, p.state, p.county, p.identity_status,
         a.sale_date, a.auction_status, a.sheriff_ref,
         fc.case_number, fc.filed_on, fc.served_on, fc.judgment_on, fc.abandoned_finding, fc.case_sale_date, fc.case_status,
         lp.lis_pendens_on,
         EXISTS (SELECT 1 FROM estatenex_ownership_records o WHERE o.property_id = p.id AND o.role = 'recorded_owner'
                   AND o.verification_status = 'verified') AS owner_verified
    FROM estatenex_properties p
    LEFT JOIN a  ON a.property_id = p.id
    LEFT JOIN fc ON fc.property_id = p.id
    LEFT JOIN lp ON lp.property_id = p.id
   WHERE p.identity_status <> 'merged' AND p.identity_status <> 'rejected'
     AND (a.property_id IS NOT NULL OR fc.property_id IS NOT NULL OR lp.property_id IS NOT NULL)
   ORDER BY p.id`;

const d = (v) => (v ? (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10)) : undefined);

function timelineFor(row, today) {
  // The auction record is the most recent observation of the sale date (it carries postponements);
  // the case's own sale date is used only when no auction has been observed.
  const sale = row.sale_date || row.case_sale_date;
  return computeTimeline({
    today, jurisdiction: row.state,
    filed_on: d(row.filed_on), served_on: d(row.served_on), judgment_on: d(row.judgment_on),
    lis_pendens_recorded_on: d(row.lis_pendens_on),
    abandoned_finding: row.abandoned_finding === null || row.abandoned_finding === undefined ? undefined : row.abandoned_finding,
    sale_date: d(sale), sale_status: row.auction_status || undefined,
  });
}

async function timelines(q, { today }) {
  const rows = (await q(TIMELINE_INPUTS_SQL)).rows;
  return rows.map((r) => ({ row: r, timeline: timelineFor(r, today) }));
}

// Research tasks the agent opens. Idempotent: never a second OPEN task of the same type for a property.
async function openTask(q, { propertyId, type, title, dueOn, by }) {
  const r = await q(`INSERT INTO estatenex_research_tasks (property_id, task_type, title, due_on, created_by)
       SELECT $1, $2, $3, $4, $5
        WHERE NOT EXISTS (SELECT 1 FROM estatenex_research_tasks
                           WHERE property_id = $1 AND task_type = $2 AND status IN ('open','in_progress','blocked'))
       RETURNING id`, [propertyId, type, title, dueOn || null, by]);
  return r.rows.length ? r.rows[0].id : null;
}
const addDaysIso = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

async function run(q, { today, by }) {
  if (!today) throw new TypeError('early acquisition run: today is required');
  const all = await timelines(q, { today });
  const opened = { ownership_research: 0, foreclosure_case_lookup: 0 };
  let skippedPassed = 0;
  for (const { row, timeline } of all) {
    if (timeline.band === 'sale_passed') { skippedPassed++; continue; }
    // Due date: expedited properties get two days; otherwise a week, never after the sale.
    const due = timeline.days_to_sale !== null && timeline.days_to_sale < 45 ? addDaysIso(today, 2)
      : addDaysIso(today, 7);
    if (!row.owner_verified) {
      const id = await openTask(q, { propertyId: row.property_id, type: 'ownership_research', by, dueOn: due,
        title: 'Verify the recorded legal owner against the deed of record (a taxpayer of record is not the owner)' });
      if (id) opened.ownership_research++;
    }
    if (!row.case_number) {
      const id = await openTask(q, { propertyId: row.property_id, type: 'foreclosure_case_lookup', by, dueOn: due,
        title: `Identify the court case behind ${row.sheriff_ref ? `sheriff sale ${row.sheriff_ref}` : 'this foreclosure'}: filing, service and judgment dates (manual, from an authorised record)` });
      if (id) opened.foreclosure_case_lookup++;
    }
  }
  return { today, properties_with_timeline: all.length, tasks_opened: opened, skipped_sale_passed: skippedPassed,
    note: 'The agent researched and organised only. It contacted no one and committed to nothing.' };
}

async function briefing(q, { today }) {
  if (!today) throw new TypeError('briefing: today is required');
  const all = await timelines(q, { today });
  const bandCounts = Object.fromEntries(BANDS.map((b) => [b.key, 0]));
  const items = all.map(({ row, timeline }) => {
    bandCounts[timeline.band]++;
    return { property_id: row.property_id, address: row.normalized_address, county: row.county, band: timeline.band,
      days_to_sale: timeline.days_to_sale, sale_date: d(row.sale_date || row.case_sale_date) || null,
      in_target_window: timeline.in_target_window, owner_verified: row.owner_verified,
      case_known: !!row.case_number, first_documented_event: timeline.first_documented_event, gaps: timeline.gaps.length };
  });
  const priority = Object.fromEntries(BANDS.map((b) => [b.key, b.priority]));
  items.sort((x, y) => priority[x.band] - priority[y.band] || (x.days_to_sale ?? 1e9) - (y.days_to_sale ?? 1e9));

  const one = async (sql, p) => (await q(sql, p)).rows[0];
  const since = `${addDaysIso(today, -1)}T06:00:00Z`;
  const filings = await one(`SELECT COUNT(*)::int n FROM estatenex_foreclosure_cases WHERE observed_at >= $1`, [since]);
  const signals = await one(`SELECT COUNT(*)::int n FROM estatenex_distress_signals WHERE observed_at >= $1`, [since]);
  const verifiedOwners = await one(`SELECT COUNT(DISTINCT property_id)::int n FROM estatenex_ownership_records WHERE role='recorded_owner' AND verification_status='verified'`);
  // A count only: contact details never appear in a briefing.
  const contacts = await one(`SELECT COUNT(*)::int n FROM estatenex_contacts c
     WHERE c.verified_at IS NOT NULL AND c.consent_status IN ('not_required','obtained')
       AND NOT EXISTS (SELECT 1 FROM estatenex_contact_suppressions s
                        WHERE s.contact_id = c.id OR (s.party_id = c.party_id AND (s.channel IS NULL OR s.channel = c.channel)))`);
  const tasks = (await q(`SELECT task_type, COUNT(*)::int n FROM estatenex_research_tasks WHERE status IN ('open','in_progress','blocked') GROUP BY task_type ORDER BY task_type`)).rows;
  const deals = (await q(`SELECT stage, COUNT(*)::int n FROM estatenex_deals GROUP BY stage ORDER BY stage`)).rows;
  const analyses = (await q(`SELECT status, COUNT(*)::int n FROM estatenex_offer_analyses WHERE created_at >= $1 GROUP BY status`, [since])).rows;
  const gaps = (await q(`SELECT key, name, access_status FROM estatenex_sources
     WHERE key = ANY($1) AND NOT collection_enabled ORDER BY key`, [EARLY_SOURCE_KEYS])).rows;

  return {
    today, basis: 'counts and dates from recorded sources; derived dates are statutory estimates; no projections',
    new_foreclosure_filings: filings.n,
    new_distress_signals: signals.n,
    verified_ownership_properties: verifiedOwners.n,
    approved_contact_records: contacts.n,
    bands: bandCounts,
    expedited_review: items.filter((i) => i.band === 'under_45').length,
    in_target_window: items.filter((i) => i.in_target_window).length,
    properties: items,
    outstanding_research_tasks: tasks,
    deals_by_stage: deals,
    offer_analyses_since_yesterday: analyses,
    acquisition_appointments: 'not tracked yet',
    unavailable_sources: gaps,
    reminders: ['A distress indicator does not establish that an owner wants to sell.',
      'An offer or a signed agreement does not postpone or cancel a scheduled sale.'],
  };
}

const EARLY_SOURCE_KEYS = ['il_cook_circuit_clerk_cases', 'il_cook_court_bulk_data', 'il_lake_circuit_clerk_cases',
  'il_cook_clerk_recordings', 'il_lake_clerk_esearch', 'il_chicago_building_violations'];

module.exports = { run, briefing, timelines, timelineFor, TIMELINE_INPUTS_SQL, EARLY_SOURCE_KEYS };
