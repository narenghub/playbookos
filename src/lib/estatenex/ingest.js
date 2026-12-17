// ── ESTATENEX — the ingestion core every connector and import goes through ────
//
// One path into the evidence tables, so every source gets the same guarantees:
//   • a collection RUN per attempt, idempotent by key, with counts, missing fields and errors
//   • one source RECORD per (source, external id); a SNAPSHOT whenever its content changes
//   • properties RESOLVED, never duplicated: an existing row is found by parcel id, then by
//     normalised address, before a new provisional row is created
//   • FACTS appended only when a value changes for that source; a changed value supersedes the old
//     one from the SAME source, and other sources' values are left standing (conflicts stay visible)
//   • AUCTION changes (date, status, opening bid, judgment) recorded as events with before/after
//   • a listing that disappears from a COMPLETE run is marked removed, never deleted
//
// `q` is a query function (sql, params) → result, so callers choose the transaction.
'use strict';

const crypto = require('crypto');

function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}
const sha256 = (v) => crypto.createHash('sha256').update(typeof v === 'string' ? v : canonicalJson(v)).digest('hex');

async function getSource(q, key) {
  const r = (await q('SELECT * FROM estatenex_sources WHERE key = $1', [key])).rows[0];
  if (!r) throw new Error(`unknown EstateNex source "${key}"`);
  return r;
}

async function startRun(q, sourceId, { trigger, idempotencyKey, startedBy }) {
  const ins = await q(`INSERT INTO estatenex_collection_runs (source_id, idempotency_key, trigger, started_by)
                       VALUES ($1,$2,$3,$4) ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
  [sourceId, idempotencyKey, trigger, startedBy || null]);
  if (ins.rows[0]) {
    await q('UPDATE estatenex_sources SET last_attempt_at = NOW() WHERE id = $1', [sourceId]);
    return { run: ins.rows[0], duplicate: false };
  }
  const existing = (await q('SELECT * FROM estatenex_collection_runs WHERE idempotency_key = $1', [idempotencyKey])).rows[0];
  return { run: existing, duplicate: true };
}

// A run still 'running' long after it started was cut off (a redeploy or restart ends the process mid-run).
// Close it as failed with the reason, keeping everything it committed (each property is its own transaction),
// and free its idempotency key so the same day's collection can run again. Touches only runs that old.
const INTERRUPTED_AFTER_MINUTES = 90;
async function recoverInterrupted(q, { olderThanMinutes = INTERRUPTED_AFTER_MINUTES } = {}) {
  const r = await q(`UPDATE estatenex_collection_runs
                        SET status = 'failed', finished_at = NOW(),
                            error_count = GREATEST(error_count, 1),
                            error_summary = 'interrupted: the process ended before the run finished (e.g. a redeploy); records committed before then are kept',
                            idempotency_key = idempotency_key || ':interrupted:' || id
                      WHERE status = 'running' AND started_at < NOW() - ($1::int * INTERVAL '1 minute')
                      RETURNING id`, [olderThanMinutes]);
  return r.rows.map((x) => x.id);
}

async function finishRun(q, runId, stats) {
  const status = stats.status || (stats.error_count ? (stats.records_seen ? 'partial' : 'failed') : 'succeeded');
  const r = (await q(`UPDATE estatenex_collection_runs SET finished_at = NOW(), status = $2, http_requests = $3,
                        records_seen = $4, records_new = $5, records_changed = $6, records_removed = $7,
                        missing_fields = $8, error_count = $9, error_summary = $10
                      WHERE id = $1 RETURNING *`,
  [runId, status, stats.http_requests || 0, stats.records_seen || 0, stats.records_new || 0, stats.records_changed || 0,
    stats.records_removed || 0, JSON.stringify(stats.missing_fields || {}), stats.error_count || 0,
    stats.error_summary ? String(stats.error_summary).slice(0, 2000) : null])).rows[0];
  await q(`UPDATE estatenex_sources SET
             last_success_at = CASE WHEN $2 = 'succeeded' THEN NOW() ELSE last_success_at END,
             operational_status = CASE WHEN $2 = 'succeeded' THEN 'active' WHEN $2 IN ('partial','failed') THEN 'degraded' ELSE operational_status END,
             updated_at = NOW()
           WHERE id = (SELECT source_id FROM estatenex_collection_runs WHERE id = $1)`, [runId, status]);
  return r;
}

// Returns { record, status: 'new' | 'changed' | 'unchanged' | 'relisted', previous }.
async function upsertRecord(q, { sourceId, runId, externalId, recordKind, sourceUrl, payload, statusAtSource, externalReportId }) {
  const hash = sha256(payload);
  const cur = (await q('SELECT * FROM estatenex_source_records WHERE source_id = $1 AND external_id = $2 FOR UPDATE',
    [sourceId, externalId])).rows[0];
  if (!cur) {
    const rec = (await q(`INSERT INTO estatenex_source_records (source_id, external_id, record_kind, source_url, first_seen_run_id,
                            last_seen_run_id, content_sha256, current_payload, status_at_source, external_report_id)
                          VALUES ($1,$2,$3,$4,$5,$5,$6,$7,$8,$9) RETURNING *`,
    [sourceId, externalId, recordKind, sourceUrl || null, runId || null, hash, JSON.stringify(payload), statusAtSource || null, externalReportId || null])).rows[0];
    await q('INSERT INTO estatenex_source_record_snapshots (source_record_id, run_id, content_sha256, payload) VALUES ($1,$2,$3,$4)',
      [rec.id, runId || null, hash, JSON.stringify(payload)]);
    return { record: rec, status: 'new', previous: null };
  }
  const relisted = cur.removed_at_source_at != null;
  if (cur.content_sha256 === hash) {
    const rec = (await q(`UPDATE estatenex_source_records SET last_seen_at = NOW(), last_seen_run_id = $2, removed_at_source_at = NULL,
                            source_url = COALESCE($3, source_url) WHERE id = $1 RETURNING *`, [cur.id, runId || null, sourceUrl || null])).rows[0];
    return { record: rec, status: relisted ? 'relisted' : 'unchanged', previous: cur.current_payload };
  }
  const rec = (await q(`UPDATE estatenex_source_records SET last_seen_at = NOW(), last_changed_at = NOW(), last_seen_run_id = $2,
                          content_sha256 = $3, current_payload = $4, status_at_source = $5, removed_at_source_at = NULL,
                          source_url = COALESCE($6, source_url) WHERE id = $1 RETURNING *`,
  [cur.id, runId || null, hash, JSON.stringify(payload), statusAtSource || null, sourceUrl || null])).rows[0];
  await q('INSERT INTO estatenex_source_record_snapshots (source_record_id, run_id, content_sha256, payload) VALUES ($1,$2,$3,$4)',
    [rec.id, runId || null, hash, JSON.stringify(payload)]);
  return { record: rec, status: relisted ? 'relisted' : 'changed', previous: cur.current_payload };
}

// Find before create. Returns { id, created, matchedBy }.
async function resolveProperty(q, { state, county, pin, address, municipality, zip }) {
  if (!pin && !address) throw new Error('a property needs a parcel id or an address');
  if (pin) {
    const byPin = (await q(`SELECT id FROM estatenex_properties WHERE state=$1 AND county=$2 AND parcel_id=$3
                              AND identity_status IN ('verified','provisional')
                            ORDER BY (identity_status='verified') DESC, id LIMIT 1`, [state, county, pin.pin])).rows[0];
    if (byPin) return { id: byPin.id, created: false, matchedBy: 'parcel_id' };
  }
  if (address) {
    const byAddr = (await q(`SELECT id, parcel_id FROM estatenex_properties WHERE state=$1 AND county=$2 AND normalized_address=$3
                               AND identity_status IN ('verified','provisional') ORDER BY id LIMIT 1`, [state, county, address])).rows[0];
    if (byAddr) {
      if (pin && !byAddr.parcel_id) await q('UPDATE estatenex_properties SET parcel_id=$2, parcel_id_display=$3, updated_at=NOW() WHERE id=$1', [byAddr.id, pin.pin, pin.display]);
      return { id: byAddr.id, created: false, matchedBy: 'address' };
    }
  }
  // The same street and ZIP code under a differently spelled municipality (a source typo such as INGELSIDE for
  // INGLESIDE) is the same property when exactly one record matches and no parcel number contradicts it.
  if (address && zip) {
    const street = address.split(',')[0];
    const near = (await q(`SELECT id, parcel_id FROM estatenex_properties WHERE state=$1 AND county=$2 AND zip=$3
                             AND split_part(normalized_address, ',', 1) = $4 AND identity_status IN ('verified','provisional')`, [state, county, zip, street])).rows;
    if (near.length === 1 && (!pin || !near[0].parcel_id || near[0].parcel_id === pin.pin)) {
      if (pin && !near[0].parcel_id) await q('UPDATE estatenex_properties SET parcel_id=$2, parcel_id_display=$3, updated_at=NOW() WHERE id=$1', [near[0].id, pin.pin, pin.display]);
      return { id: near[0].id, created: false, matchedBy: 'street_and_zip' };
    }
  }
  const ins = (await q(`INSERT INTO estatenex_properties (state, county, municipality, zip, normalized_address, parcel_id, parcel_id_display)
                        VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
  [state, county, municipality || null, zip || null, address || null, pin ? pin.pin : null, pin ? pin.display : null])).rows[0];
  return { id: ins.id, created: true, matchedBy: null };
}

// Append a fact only if this source's current value differs; supersede this source's previous value.
async function recordFact(q, { propertyId, sourceId, recordId, factClass, field, valueText, valueNumeric, valueDate, currency, asOf, note }) {
  const prev = (await q(`SELECT id, value_text, value_numeric, value_date FROM estatenex_property_facts
                          WHERE property_id=$1 AND source_id=$2 AND field=$3 AND verification_status <> 'superseded'
                          ORDER BY observed_at DESC, id DESC LIMIT 1`, [propertyId, sourceId, field])).rows[0];
  const same = prev && (prev.value_text ?? null) === (valueText ?? null)
    && (prev.value_numeric == null ? null : Number(prev.value_numeric)) === (valueNumeric == null ? null : Number(valueNumeric))
    && String(prev.value_date ? new Date(prev.value_date).toISOString().slice(0, 10) : null) === String(valueDate || null);
  if (same) return { id: prev.id, changed: false };
  const ins = (await q(`INSERT INTO estatenex_property_facts (property_id, fact_class, field, value_text, value_numeric, value_date,
                          currency, as_of, note, source_id, source_record_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
  [propertyId, factClass, field, valueText ?? null, valueNumeric ?? null, valueDate || null,
    currency || null, asOf || null, note || null, sourceId, recordId || null])).rows[0];
  if (prev) await q(`UPDATE estatenex_property_facts SET verification_status='superseded', superseded_by_id=$2 WHERE id=$1`, [prev.id, ins.id]);
  return { id: ins.id, changed: true, previousId: prev ? prev.id : null };
}

async function addEvent(q, { propertyId, type, sourceId, recordId, runId, occurredAt, detail, by }) {
  await q(`INSERT INTO estatenex_property_events (property_id, event_type, occurred_at, source_id, source_record_id, run_id, detail, recorded_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
  [propertyId, type, occurredAt || null, sourceId || null, recordId || null, runId || null, JSON.stringify(detail || {}), by || null]);
}

const num = (v) => (v == null || v === '' ? null : Number(v));
// Upsert the current auction state for a record and emit an event for each material change.
async function upsertAuction(q, a, ctx) {
  const cur = (await q('SELECT * FROM estatenex_auctions WHERE source_record_id = $1', [a.recordId])).rows[0];
  const ev = (type, detail) => addEvent(q, { propertyId: a.propertyId, type, sourceId: a.sourceId, recordId: a.recordId, runId: ctx.runId, detail, by: ctx.by });
  if (!cur) {
    await q(`INSERT INTO estatenex_auctions (property_id, source_id, source_record_id, sale_authority, case_number, sale_reference,
               scheduled_for, auction_status, opening_bid, opening_bid_observed_at, judgment_amount, plaintiff, defendant,
               plaintiff_attorney, attorney_phone, sale_location)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,CASE WHEN $9::numeric IS NULL THEN NULL ELSE COALESCE($16::timestamptz, NOW()) END,$10,$11,$12,$13,$14,$15)`,
    [a.propertyId, a.sourceId, a.recordId, a.saleAuthority, a.caseNumber || null, a.saleReference || null, a.scheduledFor || null,
      a.status || 'scheduled', num(a.openingBid), num(a.judgmentAmount), a.plaintiff || null, a.defendant || null,
      a.attorney || null, a.attorneyPhone || null, a.saleLocation || null, a.observedAt || null]);
    await ev('auction_scheduled', { scheduled_for: a.scheduledFor || null, status: a.status || 'scheduled' });
    if (num(a.openingBid) != null) await ev('opening_bid_published', { opening_bid: num(a.openingBid) });
    return { created: true, changes: [] };
  }
  const changes = [];
  const was = cur.scheduled_for ? new Date(cur.scheduled_for).toISOString() : null;
  const now = a.scheduledFor ? new Date(a.scheduledFor).toISOString() : null;
  if (now && was !== now) changes.push(['auction_postponed', { from: was, to: now }]);
  if (a.status && a.status !== cur.auction_status) {
    const type = a.status === 'cancelled' ? 'auction_cancelled' : (a.status === 'sold' || a.status === 'sold_to_plaintiff') ? 'auction_sold'
      : a.status === 'postponed' ? 'auction_postponed' : 'status_changed';
    changes.push([type, { from: cur.auction_status, to: a.status }]);
  }
  const ob = num(a.openingBid);
  if (ob != null && Number(cur.opening_bid) !== ob) {
    changes.push([cur.opening_bid == null ? 'opening_bid_published' : 'price_changed', { field: 'opening_bid', from: cur.opening_bid == null ? null : Number(cur.opening_bid), to: ob }]);
  }
  const ja = num(a.judgmentAmount);
  if (ja != null && Number(cur.judgment_amount) !== ja) changes.push(['judgment_amount_changed', { from: cur.judgment_amount == null ? null : Number(cur.judgment_amount), to: ja }]);
  await q(`UPDATE estatenex_auctions SET scheduled_for = COALESCE($2, scheduled_for), auction_status = COALESCE($3, auction_status),
             opening_bid = COALESCE($4, opening_bid),
             opening_bid_observed_at = CASE WHEN $4::numeric IS NOT NULL AND opening_bid IS DISTINCT FROM $4::numeric THEN COALESCE($12::timestamptz, NOW()) ELSE opening_bid_observed_at END,
             judgment_amount = COALESCE($5, judgment_amount), case_number = COALESCE($6, case_number),
             plaintiff = COALESCE($7, plaintiff), defendant = COALESCE($8, defendant), plaintiff_attorney = COALESCE($9, plaintiff_attorney),
             attorney_phone = COALESCE($10, attorney_phone), sale_location = COALESCE($11, sale_location), updated_at = NOW()
           WHERE id = $1`,
  [cur.id, a.scheduledFor || null, a.status || null, ob, ja, a.caseNumber || null, a.plaintiff || null, a.defendant || null,
    a.attorney || null, a.attorneyPhone || null, a.saleLocation || null, a.observedAt || null]);
  for (const [type, detail] of changes) await ev(type, detail);
  return { created: false, changes: changes.map(([t]) => t) };
}

// After a COMPLETE run of a list source: anything of this kind not seen is marked removed at source.
async function reconcileRemoved(q, { sourceId, runId, recordKind, seenExternalIds, by }) {
  const gone = (await q(`SELECT id, property_id, external_id FROM estatenex_source_records
                          WHERE source_id=$1 AND record_kind=$2 AND removed_at_source_at IS NULL AND NOT (external_id = ANY($3))`,
  [sourceId, recordKind, seenExternalIds])).rows;
  for (const g of gone) {
    await q('UPDATE estatenex_source_records SET removed_at_source_at = NOW() WHERE id = $1', [g.id]);
    if (g.property_id) await addEvent(q, { propertyId: g.property_id, type: 'removed_at_source', sourceId, recordId: g.id, runId, detail: { external_id: g.external_id }, by });
  }
  return gone.length;
}

module.exports = { recoverInterrupted, INTERRUPTED_AFTER_MINUTES, sha256, canonicalJson, getSource, startRun, finishRun, upsertRecord, resolveProperty, recordFact, addEvent, upsertAuction, reconcileRemoved };
