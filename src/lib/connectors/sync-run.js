'use strict';
// ── CONNECTOR SYNC LIFECYCLE ─────────────────────────────────────────────────
//
// The only place that writes source_sync_runs and federal_awards. The adapters stay pure; this
// file owns persistence, the call ceiling, and the two refusals.
//
// Every write takes the frozen company context from src/lib/office/context.js and scopes by
// ctx.companyId, for the reason that file documents: a predicate the caller supplies is the thing
// company context exists to refuse.
//
// ── THE TWO REFUSALS, AND WHY THEY ARE HERE RATHER THAN IN A COMMENT ─────────
//
// R1  access_mode = 'manual_assisted' can never be synced.
//     FedConnect and SBCX are authenticated portals with no published API. The brief forbids
//     scraping authenticated portals and bypassing access controls. "We decided not to automate
//     that" is a decision; a function that refuses to is a control. The refusal writes a
//     source_sync_runs row with status 'refused' so the attempt is auditable — a refusal that
//     leaves no trace is indistinguishable from never having tried.
//
// R2  activated = false can never be synced.
//     Ruling 5: SAM.gov is prepared, not activated, until API access and quotas are verified.
//     The flag lives in the database precisely so that honouring it does not depend on anybody
//     reading this file.
//
// ── WHY THE WATERMARK ONLY MOVES ON SUCCESS ──────────────────────────────────
//
// completeSync is the only function that writes high_water_mark. A partially-synced page that
// advanced the watermark would permanently skip every record between the failure point and the
// next run's start — no error, no gap in the row count anybody would notice, just records that
// were never fetched. That is the quiet failure mode, and it is worse than a loud one because
// nothing ever reports it.

const { assertContext } = require('../office/context');

function lazyQuery() { return require('../db').query; }
function q(deps) { return (deps && deps.query) || lazyQuery(); }

class SyncRefused extends Error {
  constructor(msg, code) { super(msg); this.name = 'SyncRefused'; this.code = code; }
}

const newId = () => (require('crypto').randomUUID());

/**
 * Look up a connector. Global read — source_connectors holds facts about public APIs and carries
 * no company_id, as schema.js documents.
 */
async function getConnector(sourceKey, deps = {}) {
  const { rows } = await q(deps)(
    `SELECT source_key, display_name, kind, auth_mode, access_mode, daily_call_ceiling, activated, notes
       FROM source_connectors WHERE source_key = $1`, [sourceKey]);
  return rows[0] || null;
}

/**
 * Open a sync. Enforces R1 and R2 before any network call is possible, and records a 'refused'
 * row when it declines so the attempt leaves evidence.
 *
 * runId is REQUIRED, not optional. source_sync_runs.company_id is NOT NULL, so under the
 * MATCH FULL composite FK the (run_id, company_id) pair can never be half-present — a NULL run_id
 * is rejected by the engine. That is deliberate: the agent_run is what carries the kill switch,
 * the cost ledger and the audit trail, so a sync outside a run would be a sync nobody can stop.
 */
async function beginSync(ctx, { sourceKey, runId, windowFrom = null, windowTo = null }, deps = {}) {
  assertContext(ctx);
  if (!sourceKey) throw new Error('beginSync: sourceKey is required');
  if (!runId) throw new Error('beginSync: runId is required — a sync must happen inside an agent_run');

  const conn = await getConnector(sourceKey, deps);
  if (!conn) throw new Error(`beginSync: unknown source_key "${sourceKey}" — seed it in schema.js first`);

  const refuse = async (code, reason) => {
    const id = newId();
    await q(deps)(
      `INSERT INTO source_sync_runs
         (id, company_id, source_key, run_id, window_from, window_to, call_ceiling, status, error_text, finished_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'refused',$8,NOW())`,
      [id, ctx.companyId, sourceKey, runId, windowFrom, windowTo, conn.daily_call_ceiling, reason]);
    throw new SyncRefused(reason, code);
  };

  // R1 — portals are not data endpoints.
  if (conn.access_mode === 'manual_assisted') {
    await refuse('MANUAL_ASSISTED',
      `${sourceKey} is access_mode=manual_assisted: an authenticated portal with no published API. `
      + 'Automated access is not permitted; this source is handled as a scheduled human task.');
  }
  // R2 — prepared is not activated.
  if (conn.activated !== true) {
    await refuse('NOT_ACTIVATED',
      `${sourceKey} is not activated. Activation requires verified API access and quotas `
      + '(ruling 5). Flip source_connectors.activated once that is confirmed.');
  }

  const id = newId();
  await q(deps)(
    `INSERT INTO source_sync_runs
       (id, company_id, source_key, run_id, window_from, window_to, call_ceiling, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'running')`,
    [id, ctx.companyId, sourceKey, runId, windowFrom, windowTo, conn.daily_call_ceiling]);

  return { syncId: id, connector: conn, ceiling: conn.daily_call_ceiling };
}

/**
 * Charge n calls against the ceiling BEFORE making them.
 *
 * Charging first is the whole point. Counting after the fact discovers the overrun by receiving an
 * HTTP 429, which arrives mid-page and leaves the run in exactly the half-finished state the
 * watermark rule exists to protect against. The CHECK constraint on source_sync_runs refuses the
 * UPDATE that would exceed the ceiling, so this is enforced by the engine and not only here.
 *
 * Returns { allowed, remaining }. On refusal the caller must stop and close the run as
 * 'ceiling_reached' — not retry, not fall back to a smaller page.
 */
async function chargeCalls(ctx, syncId, n = 1, deps = {}) {
  assertContext(ctx);
  if (!Number.isInteger(n) || n < 1) throw new Error('chargeCalls: n must be a positive integer');
  const { rows } = await q(deps)(
    `UPDATE source_sync_runs
        SET calls_made = calls_made + $3
      WHERE id = $1 AND company_id = $2 AND status = 'running'
        AND (call_ceiling IS NULL OR calls_made + $3 <= call_ceiling)
      RETURNING calls_made, call_ceiling`,
    [syncId, ctx.companyId, n]);

  if (!rows.length) {
    const cur = await q(deps)(
      `SELECT calls_made, call_ceiling, status FROM source_sync_runs WHERE id = $1 AND company_id = $2`,
      [syncId, ctx.companyId]);
    const r = cur.rows[0];
    if (!r) throw new Error(`chargeCalls: no sync ${syncId} for this company`);
    if (r.status !== 'running') throw new Error(`chargeCalls: sync ${syncId} is ${r.status}, not running`);
    return { allowed: false, remaining: Math.max(0, (r.call_ceiling ?? 0) - r.calls_made), ceiling: r.call_ceiling };
  }
  const r = rows[0];
  return {
    allowed: true,
    remaining: r.call_ceiling == null ? null : r.call_ceiling - r.calls_made,
    ceiling: r.call_ceiling,
  };
}

// ── THE DAILY BUDGET, WHICH WAS NEVER DAILY ─────────────────────────────────
//
// Owner directive 2026-12-02 item 6: "actual HTTP request accounting, rate limits".
//
// THE DEFECT. `source_connectors.daily_call_ceiling` is copied onto EVERY run as
// `source_sync_runs.call_ceiling`, and chargeCalls compares against that one run's own
// `calls_made`. Nothing anywhere aggregated per day — measured by grep across src/ and scripts/
// before writing this. So a "900/day" ceiling was 900 PER RUN, and at the three-hourly cadence the
// effective allowance was eight times the number anyone had agreed to.
//
// It is the same defect class as the request count it sits next to: a measurement standing in for
// the property. `calls_made <= call_ceiling` measured one run and stood in for a day.
//
// WHY THIS IS A SEPARATE FUNCTION AND NOT A WIDER chargeCalls. chargeCalls is a single arbitrated
// UPDATE, and that is what makes a concurrent double-charge impossible. Summing a day inside it
// would make it a read-then-write. So the day is checked BEFORE the work starts, where a refusal
// costs nothing, and chargeCalls keeps arbitrating the run.
//
// ── WHAT THIS DOES AND DOES NOT PROTECT ─────────────────────────────────────
//
// It is PREVENTIVE ACROSS RUNS and NOT protective WITHIN one. A run that begins under budget and
// then makes 5,000 requests is not stopped mid-flight, because the honest request count is only
// known once the requests have been made. Stated plainly rather than implied, because the gap is
// real: closing it needs the connector to charge incrementally as it fetches, which couples a pure
// HTTP module to the database and is a larger change than this one.
//
// What it does buy: a source that burned its day cannot start again three hours later, and the
// refusal is a visible row rather than a silent success.
//
// ── UTC, DELIBERATELY AND STATED ────────────────────────────────────────────
//
// The quota belongs to SAM.gov and resets on their clock, which is not published. UTC is the
// defensible default and is PINNED here with `AT TIME ZONE 'UTC'` rather than left to the session
// timezone — a sibling project spent a day on a cost dashboard reading zero every evening because
// one side of a comparison used UTC and the other used the session's America/Chicago.
async function dayBudget(ctx, sourceKey, deps = {}) {
  assertContext(ctx);
  const conn = await getConnector(sourceKey, deps);
  if (!conn) throw new Error(`dayBudget: unknown source_key "${sourceKey}"`);
  const ceiling = conn.daily_call_ceiling;

  const { rows } = await q(deps)(
    `SELECT COALESCE(SUM(calls_made), 0)::int AS spent, COUNT(*)::int AS runs
       FROM source_sync_runs
      WHERE company_id = $1 AND source_key = $2
        AND date_trunc('day', started_at AT TIME ZONE 'UTC')
            = date_trunc('day', NOW() AT TIME ZONE 'UTC')`,
    [ctx.companyId, sourceKey]);

  const spent = rows[0].spent;
  // A NULL ceiling means no published limit. The seed's own rule is that an unpublished limit is
  // NULL because an invented number looks like knowledge — so it is unlimited here too, rather
  // than silently defaulting to something.
  if (ceiling == null) {
    return { ceiling: null, spent, runs: rows[0].runs, remaining: null, exhausted: false };
  }
  return {
    ceiling,
    spent,
    runs: rows[0].runs,
    remaining: Math.max(0, ceiling - spent),
    exhausted: spent >= ceiling,
  };
}

/**
 * RESERVE ALLOWANCE BEFORE A REQUEST IS ATTEMPTED.
 *
 * dayBudget above answers "is there room?" — a question whose answer is stale the instant it is
 * returned. Two harvests can both ask, both be told yes, and both proceed. This takes the room
 * instead of asking about it, and takes it BEFORE the network attempt, so:
 *
 *   - a retry costs allowance, because the far end counted it;
 *   - a document retrieval costs allowance, because it is a request like any other;
 *   - a run killed mid-flight has already spent what it drew, so an interrupted harvest cannot
 *     come back and spend it twice;
 *   - two concurrent harvests contend for ONE row and the loser is refused, rather than both
 *     reading the same total and both believing they fit.
 *
 * ── WHY THE REFUSAL IS A MISSING ROW, NOT AN EXCEPTION ──────────────────────
 *
 * ON CONFLICT DO UPDATE ... WHERE returns no row when the WHERE fails. That is the whole
 * arbitration: the row lock is held across the check and the increment, so the number the ceiling
 * is compared against is the committed one and not a snapshot taken before someone else's write.
 *
 * ── AN ABSENT CONNECTOR REFUSES. IT DOES NOT PROCEED UNMETERED ──────────────
 *
 * Production harvests SAM.gov today with no `sam_sgs` row, so beginSync throws, the job logs
 * "sync record: NOT OPENED" and carries on — 193 import batches against 0 sync runs. The harvest
 * was governed but unaccounted. Here an unknown source_key is a REFUSAL: if nothing can record the
 * request, the request is not made. Unmetered is a state this function will not grant.
 *
 * A NULL ceiling is a different thing and is allowed. It means the published limit is unknown, not
 * that accounting is missing — every reservation is still recorded, so the usage is metered even
 * though it is uncapped, and the real number can be read off the table later.
 *
 * @returns {Promise<{granted:boolean, reserved:number, ceiling:number|null, remaining:number|null,
 *                    because:string|null}>}
 */
async function reserveCalls(ctx, sourceKey, n = 1, deps = {}) {
  assertContext(ctx);
  if (!Number.isInteger(n) || n < 1) throw new Error('reserveCalls: n must be a positive integer');

  const conn = await getConnector(sourceKey, deps);
  if (!conn) {
    // Deliberately not a throw the caller can shrug off: the caller is about to hit a public API.
    return {
      granted: false,
      reserved: 0,
      ceiling: null,
      remaining: 0,
      because: `no connector row for "${sourceKey}", so this request cannot be accounted for`,
    };
  }
  const ceiling = conn.daily_call_ceiling;

  // A single reservation larger than the whole day can never fit, and the INSERT branch below has
  // no WHERE to stop it. Caught here so the first reservation of the day cannot exceed the ceiling.
  if (ceiling != null && n > ceiling) {
    return {
      granted: false, reserved: 0, ceiling, remaining: ceiling,
      because: `a single reservation of ${n} exceeds the whole daily ceiling of ${ceiling}`,
    };
  }

  const { rows } = await q(deps)(
    `INSERT INTO source_call_budget (company_id, source_key, utc_day, reserved, ceiling)
          VALUES ($1, $2, (NOW() AT TIME ZONE 'UTC')::date, $3, $4)
     ON CONFLICT (company_id, source_key, utc_day) DO UPDATE
            SET reserved = source_call_budget.reserved + $3,
                last_reserved_at = NOW()
          WHERE $4::int IS NULL OR source_call_budget.reserved + $3 <= $4::int
      RETURNING reserved, ceiling`,
    [ctx.companyId, sourceKey, n, ceiling]);

  if (!rows.length) {
    const cur = await q(deps)(
      `SELECT reserved, ceiling FROM source_call_budget
        WHERE company_id = $1 AND source_key = $2
          AND utc_day = (NOW() AT TIME ZONE 'UTC')::date`,
      [ctx.companyId, sourceKey]);
    const r = cur.rows[0] || { reserved: 0, ceiling };
    return {
      granted: false,
      reserved: r.reserved,
      ceiling: r.ceiling,
      remaining: r.ceiling == null ? null : Math.max(0, r.ceiling - r.reserved),
      because: `today's budget for ${sourceKey} is spent: ${r.reserved} of ${r.ceiling} reserved`,
    };
  }

  const r = rows[0];
  return {
    granted: true,
    reserved: r.reserved,
    ceiling: r.ceiling,
    remaining: r.ceiling == null ? null : r.ceiling - r.reserved,
    because: null,
  };
}

/** Today's reservation ledger for a source, as evidence rather than as a gate. */
async function reservedToday(ctx, sourceKey, deps = {}) {
  assertContext(ctx);
  const { rows } = await q(deps)(
    `SELECT reserved, ceiling, first_reserved_at, last_reserved_at
       FROM source_call_budget
      WHERE company_id = $1 AND source_key = $2
        AND utc_day = (NOW() AT TIME ZONE 'UTC')::date`,
    [ctx.companyId, sourceKey]);
  if (!rows.length) return { reserved: 0, ceiling: undefined, firstAt: null, lastAt: null };
  const r = rows[0];
  return {
    reserved: r.reserved, ceiling: r.ceiling,
    firstAt: r.first_reserved_at, lastAt: r.last_reserved_at,
  };
}

/**
 * Upsert normalised awards. Idempotent by the unique index on
 * (company_id, source_key, award_key) — enforced by the database, not by a read-then-write that
 * races itself under concurrency (§15: no duplicates after repeated synchronisation).
 *
 * On conflict, first_seen_sync_id is PRESERVED and last_seen_* is advanced. Overwriting
 * first_seen would erase when we first saw an award, which is the only thing that distinguishes
 * a new award from one we have watched for a year.
 */
async function upsertAwards(ctx, syncId, normalized, deps = {}) {
  assertContext(ctx);
  const rows = (normalized || []).filter((n) => n && !n.skip);
  const skipped = (normalized || []).filter((n) => n && n.skip);
  let inserted = 0;
  let updated = 0;

  for (const a of rows) {
    if (a.companyId !== ctx.companyId) {
      // A normalised row carrying another tenant's id is a programming error, and the composite FK
      // would catch it on write. Failing here names it instead of surfacing a constraint violation.
      throw new Error(`upsertAwards: row companyId ${a.companyId} does not match context ${ctx.companyId}`);
    }
    const { rows: out } = await q(deps)(
      `INSERT INTO federal_awards
         (id, company_id, source_key, award_key, piid, parent_piid, awarding_agency_code,
          awarding_agency, awarding_sub_agency, recipient_name, recipient_profile_id,
          naics_code, naics_description, psc_code, psc_description, obligated_amount,
          pop_start_date, pop_end_date, source_url, raw_json, first_seen_sync_id, last_seen_sync_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$21)
       ON CONFLICT (company_id, source_key, award_key) DO UPDATE SET
         piid                 = EXCLUDED.piid,
         parent_piid          = EXCLUDED.parent_piid,
         awarding_agency_code = EXCLUDED.awarding_agency_code,
         awarding_agency      = EXCLUDED.awarding_agency,
         awarding_sub_agency  = EXCLUDED.awarding_sub_agency,
         recipient_name       = EXCLUDED.recipient_name,
         recipient_profile_id = EXCLUDED.recipient_profile_id,
         naics_code           = EXCLUDED.naics_code,
         naics_description    = EXCLUDED.naics_description,
         psc_code             = EXCLUDED.psc_code,
         psc_description      = EXCLUDED.psc_description,
         obligated_amount     = EXCLUDED.obligated_amount,
         pop_start_date       = EXCLUDED.pop_start_date,
         pop_end_date         = EXCLUDED.pop_end_date,
         source_url           = EXCLUDED.source_url,
         raw_json             = EXCLUDED.raw_json,
         last_seen_at         = NOW(),
         last_seen_sync_id    = EXCLUDED.last_seen_sync_id
       RETURNING (ingested_at = last_seen_at) AS is_new`,
      [newId(), a.companyId, a.sourceKey, a.awardKey, a.piid, a.parentPiid, a.awardingAgencyCode,
        a.awardingAgency, a.awardingSubAgency, a.recipientName, a.recipientProfileId,
        a.naicsCode, a.naicsDescription, a.pscCode, a.pscDescription, a.obligatedAmount,
        a.popStartDate, a.popEndDate, a.sourceUrl, JSON.stringify(a.rawJson), syncId]);
    if (out[0] && out[0].is_new) inserted += 1; else updated += 1;
  }

  await q(deps)(
    `UPDATE source_sync_runs
        SET records_seen = records_seen + $3, records_upserted = records_upserted + $4
      WHERE id = $1 AND company_id = $2`,
    [syncId, ctx.companyId, (normalized || []).length, rows.length]);

  return { inserted, updated, skipped: skipped.length, skippedReasons: skipped.map((s) => s.reason) };
}

/**
 * Upsert Grants.gov funding opportunities and their revision chain.
 *
 * Separate from upsertAwards by ruling: grant opportunities are preserved apart from procurement
 * contracts and revenue, and there is no column here that could feed a procurement total.
 *
 * `application_open` is NEVER passed. It is a generated column, so the database computes it from
 * opp_status, doc_type and close_date; attempting to write it is an error rather than a silent
 * override. That is the point — a forecast cannot be made to look open by a caller that misread a
 * field. (It was called `biddable` until the record-kind taxonomy gave that word a precise meaning
 * under which no funding record qualifies.)
 */
async function upsertFundingOpportunities(ctx, syncId, normalized, deps = {}) {
  assertContext(ctx);
  const rows = (normalized || []).filter((n) => n && !n.skip);
  const skipped = (normalized || []).filter((n) => n && n.skip);
  let inserted = 0;
  let updated = 0;
  let versionRows = 0;

  for (const o of rows) {
    if (o.companyId !== ctx.companyId) {
      throw new Error(`upsertFundingOpportunities: row companyId ${o.companyId} does not match context ${ctx.companyId}`);
    }
    const rowId = newId();
    const { rows: out } = await q(deps)(
      `INSERT INTO funding_opportunities
         (id, company_id, source_key, opportunity_id, opportunity_number, title, agency_code,
          agency_name, doc_type, opp_status, standing, open_date, close_date, archive_date,
          estimated_funding, award_ceiling, award_floor, cost_sharing, cfda_list, current_revision,
          source_url, raw_json, first_seen_sync_id, last_seen_sync_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$23)
       ON CONFLICT (company_id, source_key, opportunity_id) DO UPDATE SET
         opportunity_number = EXCLUDED.opportunity_number,
         title              = EXCLUDED.title,
         agency_code        = EXCLUDED.agency_code,
         agency_name        = EXCLUDED.agency_name,
         doc_type           = EXCLUDED.doc_type,
         opp_status         = EXCLUDED.opp_status,
         standing           = EXCLUDED.standing,
         open_date          = EXCLUDED.open_date,
         close_date         = EXCLUDED.close_date,
         archive_date       = EXCLUDED.archive_date,
         estimated_funding  = EXCLUDED.estimated_funding,
         award_ceiling      = EXCLUDED.award_ceiling,
         award_floor        = EXCLUDED.award_floor,
         cost_sharing       = EXCLUDED.cost_sharing,
         cfda_list          = EXCLUDED.cfda_list,
         current_revision   = EXCLUDED.current_revision,
         source_url         = EXCLUDED.source_url,
         raw_json           = EXCLUDED.raw_json,
         last_seen_at       = NOW(),
         last_seen_sync_id  = EXCLUDED.last_seen_sync_id
       RETURNING id, (ingested_at = last_seen_at) AS is_new`,
      [rowId, o.companyId, o.sourceKey, o.opportunityId, o.opportunityNumber, o.title, o.agencyCode,
        o.agencyName, o.docType, o.oppStatus, o.standing, o.openDate, o.closeDate, o.archiveDate,
        o.estimatedFunding ?? null, o.awardCeiling ?? null, o.awardFloor ?? null,
        o.costSharing ?? null, o.cfdaList || [], o.currentRevision ?? null,
        o.sourceUrl, JSON.stringify(o.rawJson), syncId]);
    if (out[0] && out[0].is_new) inserted += 1; else updated += 1;

    // The revision chain, when the detail call supplied one.
    for (const v of o.versions || []) {
      // is_current is cleared across the whole opportunity BEFORE the new current is written.
      // Without that, the partial unique index refuses the write — correctly — because two rows
      // would claim to be current, and the right resolution is to retire the old claim rather than
      // to widen the index.
      if (v.isCurrent) {
        await q(deps)(
          `UPDATE funding_opportunity_versions SET is_current = FALSE
            WHERE company_id = $1 AND source_key = $2 AND opportunity_id = $3
              AND is_current AND revision <> $4`,
          [ctx.companyId, o.sourceKey, o.opportunityId, v.revision]);
      }
      await q(deps)(
        `INSERT INTO funding_opportunity_versions
           (id, company_id, source_key, opportunity_id, opportunity_row_id, revision, is_current,
            title, opportunity_number, modified_fields, close_date, raw_json)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (company_id, source_key, opportunity_id, revision) DO UPDATE SET
           is_current       = EXCLUDED.is_current,
           title            = EXCLUDED.title,
           modified_fields  = EXCLUDED.modified_fields,
           close_date       = EXCLUDED.close_date,
           raw_json         = EXCLUDED.raw_json`,
        [newId(), ctx.companyId, o.sourceKey, o.opportunityId, out[0] ? out[0].id : rowId,
          v.revision, !!v.isCurrent, v.title, v.opportunityNumber,
          v.modifiedFields || [], v.closeDate, JSON.stringify(v.rawJson)]);
      versionRows += 1;
    }
  }

  await q(deps)(
    `UPDATE source_sync_runs
        SET records_seen = records_seen + $3, records_upserted = records_upserted + $4
      WHERE id = $1 AND company_id = $2`,
    [syncId, ctx.companyId, (normalized || []).length, rows.length]);

  return { inserted, updated, versions: versionRows, skipped: skipped.length, skippedReasons: skipped.map((s) => s.reason) };
}

/**
 * Close a sync successfully. THE ONLY place high_water_mark is written.
 */
async function completeSync(ctx, syncId, { highWaterMark = null } = {}, deps = {}) {
  assertContext(ctx);
  const { rows } = await q(deps)(
    `UPDATE source_sync_runs
        SET status = 'completed', finished_at = NOW(), high_water_mark = $3
      WHERE id = $1 AND company_id = $2 AND status = 'running'
      RETURNING id, calls_made, records_seen, records_upserted, high_water_mark`,
    [syncId, ctx.companyId, highWaterMark]);
  if (!rows.length) throw new Error(`completeSync: sync ${syncId} is not running for this company`);
  return rows[0];
}

/**
 * Close a sync as failed or ceiling-reached. Deliberately takes no watermark argument — there is
 * no signature by which a caller could advance it on a failure path.
 */
async function endSyncUnsuccessfully(ctx, syncId, { status, error }, deps = {}) {
  assertContext(ctx);
  if (!['failed', 'ceiling_reached'].includes(status)) {
    throw new Error(`endSyncUnsuccessfully: status must be failed or ceiling_reached; got ${status}`);
  }
  const { rows } = await q(deps)(
    `UPDATE source_sync_runs
        SET status = $3, finished_at = NOW(), error_text = $4
      WHERE id = $1 AND company_id = $2 AND status = 'running'
      RETURNING id, status, calls_made, records_upserted, high_water_mark`,
    [syncId, ctx.companyId, status, error == null ? null : String(error).slice(0, 2000)]);
  if (!rows.length) throw new Error(`endSyncUnsuccessfully: sync ${syncId} is not running for this company`);
  return rows[0];
}

/**
 * The watermark to resume from: the most recent COMPLETED sync for this company and source.
 * A failed or refused run never contributes one.
 */
async function lastWatermark(ctx, sourceKey, deps = {}) {
  assertContext(ctx);
  const { rows } = await q(deps)(
    `SELECT high_water_mark, finished_at
       FROM source_sync_runs
      WHERE company_id = $1 AND source_key = $2 AND status = 'completed'
        AND high_water_mark IS NOT NULL
      ORDER BY finished_at DESC
      LIMIT 1`, [ctx.companyId, sourceKey]);
  return rows[0] ? rows[0].high_water_mark : null;
}

/**
 * Write what a run actually saw, so the ROW says what the harvest did.
 *
 * ── WHY THIS EXISTS ────────────────────────────────────────────────────────
 *
 * records_seen and records_upserted sat at their column DEFAULT of 0 on every run the SAM path
 * ever made, because closeSyncRecord never wrote them. On 2026-12-03 the 00:20Z run read
 * `calls_made=25, records_seen=0` and I began reporting it as a harvester making requests and
 * getting nothing back. Its import batch said `fetched=191, accepted=0` — it had fetched 191
 * notices and accepted none because all were already held, which is the healthiest outcome there
 * is. A row that reads 0 when the answer is 191 does not fail. It misinforms, and it did.
 *
 * GREATEST, NOT ASSIGNMENT. upsertAwards and upsertFundingOpportunities already INCREMENT these
 * columns on the grants path, so an assignment here could lower a figure another writer had
 * correctly accumulated. GREATEST can only move a count up, which makes this safe to call from a
 * path that shares the row with an incrementing one.
 *
 * Deliberately NOT restricted to status='running': the stats are the truth about the run whether
 * it completed, failed or was abandoned, and a failed run that fetched 191 records should say so.
 */
async function recordRunStats(ctx, syncId, { recordsSeen = 0, recordsUpserted = 0 } = {}, deps = {}) {
  assertContext(ctx);
  if (!syncId) return null;
  const whole = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.trunc(Number(v))) : 0);
  const { rows } = await q(deps)(
    `UPDATE source_sync_runs
        SET records_seen = GREATEST(records_seen, $3),
            records_upserted = GREATEST(records_upserted, $4)
      WHERE id = $1 AND company_id = $2
      RETURNING id, records_seen, records_upserted`,
    [syncId, ctx.companyId, whole(recordsSeen), whole(recordsUpserted)]);
  return rows[0] || null;
}

/**
 * Close runs left 'running' by a process that died, WITHOUT losing anything.
 *
 * ── WHAT IS PRESERVED, AND WHY EACH MATTERS ────────────────────────────────
 *
 *   calls_made       untouched. Those requests were really made and really cost quota. Clearing
 *                    them would make a crashed run a free one — the exact incentive the
 *                    preventive accounting exists to remove.
 *   the row          never deleted. It is the audit record that the attempt happened at all.
 *   high_water_mark  never advanced. 'failed' is a status lastWatermark ignores by design, so a
 *                    half-finished run cannot become the resume point.
 *   error_text       says it was recovered and when, so an abandoned run stays distinguishable
 *                    from one that failed on its own merits. APPENDED, never overwritten.
 *
 * ── WHY A THRESHOLD, AND WHY IT IS GENEROUS ────────────────────────────────
 *
 * A healthy harvest finishes in about ten seconds. The 60-minute default is far beyond that on
 * purpose: the cost of waiting an hour to tidy a dead row is nil, and the cost of closing a run
 * that is actually in flight is a LIVE harvest recorded as failed. When the two errors are that
 * asymmetric, the threshold belongs nowhere near the real duration.
 */
async function recoverStaleRuns(
  ctx, { sourceKey = null, olderThanMinutes = 60, dryRun = false } = {}, deps = {},
) {
  assertContext(ctx);
  const mins = Math.max(5, Math.trunc(Number(olderThanMinutes) || 60));

  const { rows: candidates } = await q(deps)(
    `SELECT id, source_key, started_at, calls_made, records_seen
       FROM source_sync_runs
      WHERE company_id = $1 AND status = 'running'
        AND started_at < NOW() - ($2 * INTERVAL '1 minute')
        AND ($3::text IS NULL OR source_key = $3)
      ORDER BY started_at`,
    [ctx.companyId, mins, sourceKey]);

  if (dryRun || !candidates.length) return { recovered: [], candidates, dryRun: Boolean(dryRun) };

  const note = 'recovered: no completion was recorded; closed by the stale-run sweep at '
    + `${new Date().toISOString()}. calls_made and this row are preserved; the watermark was not advanced.`;

  const { rows: recovered } = await q(deps)(
    `UPDATE source_sync_runs
        SET status = 'failed',
            finished_at = NOW(),
            error_text = CASE
              WHEN error_text IS NULL OR btrim(error_text) = '' THEN $4
              ELSE left(error_text || ' | ' || $4, 2000) END
      WHERE company_id = $1 AND status = 'running'
        AND started_at < NOW() - ($2 * INTERVAL '1 minute')
        AND ($3::text IS NULL OR source_key = $3)
      RETURNING id, source_key, started_at, finished_at, calls_made, records_seen, status`,
    [ctx.companyId, mins, sourceKey, note]);

  return { recovered, candidates, dryRun: false };
}

module.exports = {
  SyncRefused,
  getConnector,
  beginSync,
  chargeCalls,
  dayBudget,
  reserveCalls,
  reservedToday,
  recordRunStats,
  recoverStaleRuns,
  upsertAwards,
  upsertFundingOpportunities,
  completeSync,
  endSyncUnsuccessfully,
  lastWatermark,
};
