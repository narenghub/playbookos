// ── ESTATENEX — controlled manual imports (Directive 002 §5, §6) ──────────────
//
// 1. AUCTION CSV — for sources whose automated collection is not permitted (DuPage: robots-disallowed)
//    or not yet authorised (Lake County Sheriff, until its access review). Every row must carry the
//    URL it was copied from and the date it was observed. The original file is kept verbatim
//    (estatenex_external_reports, SHA-256), the importing user is recorded, and every fact it creates
//    is UNVERIFIED. Re-importing the same file is refused as a duplicate; importing a later file for
//    the same listings updates them and records what changed.
//
// 2. EXTERNAL REPORT (County Property Watch) — pasted or uploaded text produced by an AI automation
//    outside PlayNexa One. Kept verbatim. Lines that name an Illinois address become CLAIMS (source
//    records with no property attached): not properties, not facts. A person promotes a claim to
//    research after checking it against the underlying source. AI output is never a property record.
'use strict';

const ingest = require('./ingest');
const { normalizePin, normalizeStreet, canonicalAddress } = require('./normalize');

const REQUIRED = ['source_url', 'observed_on', 'address', 'city'];
const OPTIONAL = ['zip', 'pin', 'case_number', 'sheriff_number', 'sale_date', 'sale_time', 'opening_bid', 'judgment_amount',
  'plaintiff', 'defendant', 'plaintiff_attorney', 'attorney_phone', 'status', 'sale_location', 'notes'];
const STATUSES = { scheduled: 'scheduled', open: 'scheduled', postponed: 'postponed', cancelled: 'cancelled', canceled: 'cancelled',
  sold: 'sold', sold_to_plaintiff: 'sold_to_plaintiff', unknown: 'unknown' };

// RFC 4180: quoted fields, doubled quotes, CRLF or LF.
function parseCsv(textIn) {
  const t = String(textIn || '').replace(/^﻿/, '');
  const rows = []; let row = []; let f = ''; let quoted = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (quoted) {
      if (c === '"' && t[i + 1] === '"') { f += '"'; i++; } else if (c === '"') quoted = false; else f += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && t[i + 1] === '\n') i++; row.push(f); rows.push(row); row = []; f = ''; }
    else f += c;
  }
  if (f !== '' || row.length) { row.push(f); rows.push(row); }
  return rows.filter((r) => r.some((x) => String(x).trim() !== ''));
}

const money = (v) => { if (v == null || String(v).trim() === '') return null; const n = Number(String(v).replace(/[$,\s]/g, '')); return Number.isFinite(n) && n >= 0 ? n : NaN; };
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

// Validate without writing. Returns { rows, errors } — errors carry the 1-based CSV line.
function validateAuctionCsv(csvText, source, today = new Date().toISOString().slice(0, 10)) {
  const all = parseCsv(csvText);
  if (!all.length) return { rows: [], errors: [{ line: 1, error: 'the file is empty' }] };
  const header = all[0].map((h) => h.trim().toLowerCase());
  const missingCols = REQUIRED.filter((c) => !header.includes(c));
  if (missingCols.length) return { rows: [], errors: [{ line: 1, error: `missing required column(s): ${missingCols.join(', ')}` }] };
  const unknown = header.filter((h) => h && !REQUIRED.includes(h) && !OPTIONAL.includes(h));
  const errors = unknown.length ? [{ line: 1, error: `unknown column(s) ignored: ${unknown.join(', ')}`, warning: true }] : [];
  const allowedHost = source.base_url ? new URL(source.base_url).host : null;
  const rows = [];
  all.slice(1).forEach((cells, i) => {
    const line = i + 2;
    const r = Object.fromEntries(header.map((h, j) => [h, String(cells[j] == null ? '' : cells[j]).trim()]));
    const e = [];
    let url = null; try { url = new URL(r.source_url); } catch (_) { /* reported below */ }
    if (!url || !/^https?:$/.test(url.protocol)) e.push('source_url must be the http(s) address the row was copied from');
    else if (allowedHost && url.host !== allowedHost) e.push(`source_url must be on ${allowedHost} for this source`);
    if (!isDate(r.observed_on)) e.push('observed_on must be YYYY-MM-DD');
    else if (r.observed_on > today) e.push('observed_on is in the future');
    if (!r.address) e.push('address is required');
    if (!r.city) e.push('city is required');
    if (r.zip && !/^\d{5}(-\d{4})?$/.test(r.zip)) e.push('zip must be 5 digits');
    if (r.sale_date && !isDate(r.sale_date)) e.push('sale_date must be YYYY-MM-DD');
    if (r.sale_time && !/^\d{1,2}:\d{2}$/.test(r.sale_time)) e.push('sale_time must be HH:MM (24h, Chicago time)');
    for (const k of ['opening_bid', 'judgment_amount']) if (Number.isNaN(money(r[k]))) e.push(`${k} must be a non-negative amount`);
    if (r.status && !STATUSES[r.status.toLowerCase()]) e.push(`status must be one of ${Object.keys(STATUSES).join(', ')}`);
    if (r.pin && !normalizePin(r.pin)) e.push('pin is not a parcel number');
    if (e.length) errors.push({ line, error: e.join('; ') }); else rows.push({ line, ...r });
  });
  return { rows, errors };
}

function chicagoTimestamp(date, time) {
  if (!date) return null;
  const [y, mo, d] = date.split('-').map(Number);
  const [hh, mm] = (time || '09:30').split(':').map(Number);
  const dstStart = new Date(Date.UTC(y, 2, 8 + ((7 - new Date(Date.UTC(y, 2, 1)).getUTCDay()) % 7)));
  const dstEnd = new Date(Date.UTC(y, 10, 1 + ((7 - new Date(Date.UTC(y, 10, 1)).getUTCDay()) % 7)));
  const day = new Date(Date.UTC(y, mo - 1, d));
  const off = day >= dstStart && day < dstEnd ? 5 : 6;
  return new Date(Date.UTC(y, mo - 1, d, hh + off, mm)).toISOString();
}

// Import inside the caller's transaction. A row error never half-imports: invalid rows are reported and
// skipped, valid rows are imported, and the whole file is kept.
async function importAuctionCsv(q, { sourceKey, csvText, filename, importedBy }) {
  const source = await ingest.getSource(q, sourceKey);
  if (['prohibited', 'suspended'].includes(source.access_status)) {
    throw new Error(`source ${sourceKey} is ${source.access_status}; imports are not accepted`);
  }
  if (!source.county || !source.state) throw new Error(`source ${sourceKey} has no state/county to place properties in`);
  const { rows, errors } = validateAuctionCsv(csvText, source);
  const hash = ingest.sha256(String(csvText));
  const dup = (await q('SELECT id, imported_at FROM estatenex_external_reports WHERE content_sha256 = $1', [hash])).rows[0];
  if (dup) return { duplicate: true, report_id: dup.id, imported_at: dup.imported_at, imported: 0, errors: [] };
  const { run } = await ingest.startRun(q, source.id, { trigger: 'import', idempotencyKey: `import:${hash}`, startedBy: importedBy });
  const report = (await q(`INSERT INTO estatenex_external_reports (source_id, run_id, original_filename, content_sha256, imported_by, status, row_count, raw_content, rejection_reason)
                           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
  [source.id, run.id, filename || null, hash, importedBy, rows.length ? 'parsed' : 'rejected', rows.length, String(csvText),
    rows.length ? null : (errors[0] && errors[0].error) || 'no valid rows'])).rows[0];
  const stats = { records_seen: 0, records_new: 0, records_changed: 0, properties_created: 0, duplicates_prevented: 0, missing_fields: {} };
  for (const r of rows) {
    const street = normalizeStreet(r.address);
    const city = r.city.toUpperCase().replace(/\s+/g, ' ').trim();
    const address = canonicalAddress({ street, municipality: city, state: source.state, zip: r.zip || null });
    const pin = r.pin ? normalizePin(r.pin) : null;
    // Sale reference + street: one sale can cover several parcels (see lake-sheriff.js listingId).
    const ref = r.sheriff_number || r.case_number;
    const externalId = ref ? `${ref}|${street || ''}` : `${address}|${r.sale_date || ''}`;
    const payload = { ...r, line: undefined, imported_from: filename || null };
    const rec = await ingest.upsertRecord(q, { sourceId: source.id, runId: run.id, externalId, recordKind: 'auction', sourceUrl: r.source_url,
      payload, statusAtSource: r.status || null, externalReportId: report.id });
    const prop = await ingest.resolveProperty(q, { state: source.state, county: source.county, pin, address, municipality: city, zip: r.zip || null });
    await q('UPDATE estatenex_source_records SET property_id = $2 WHERE id = $1', [rec.record.id, prop.id]);
    if (prop.created) {
      stats.properties_created++;
      await ingest.addEvent(q, { propertyId: prop.id, type: 'first_seen', sourceId: source.id, recordId: rec.record.id, runId: run.id, by: importedBy, detail: { via: 'manual_import' } });
    } else stats.duplicates_prevented++;
    if (rec.status === 'relisted') await ingest.addEvent(q, { propertyId: prop.id, type: 'relisted', sourceId: source.id, recordId: rec.record.id, runId: run.id, by: importedBy });
    const observedAt = `${r.observed_on}T12:00:00Z`;
    await ingest.upsertAuction(q, { propertyId: prop.id, sourceId: source.id, recordId: rec.record.id, saleAuthority: 'sheriff',
      caseNumber: r.case_number || null, saleReference: r.sheriff_number || null, scheduledFor: chicagoTimestamp(r.sale_date, r.sale_time),
      status: r.status ? STATUSES[r.status.toLowerCase()] : 'scheduled', openingBid: money(r.opening_bid), judgmentAmount: money(r.judgment_amount),
      plaintiff: r.plaintiff || null, defendant: r.defendant || null, attorney: r.plaintiff_attorney || null, attorneyPhone: r.attorney_phone || null,
      saleLocation: r.sale_location || null, observedAt }, { runId: run.id, by: importedBy });
    const fact = (field, v) => ingest.recordFact(q, { propertyId: prop.id, sourceId: source.id, recordId: rec.record.id, factClass: 'monetary', field, valueNumeric: v, currency: 'USD', asOf: r.observed_on, note: 'manual import — unverified' });
    if (money(r.opening_bid) != null) await fact('opening_bid', money(r.opening_bid));
    if (money(r.judgment_amount) != null) await fact('judgment_amount', money(r.judgment_amount));
    stats.records_seen++;
    if (rec.status === 'new') stats.records_new++;
    if (rec.status === 'changed') stats.records_changed++;
    for (const k of ['pin', 'opening_bid', 'judgment_amount', 'sale_date', 'case_number']) if (!r[k]) stats.missing_fields[k] = (stats.missing_fields[k] || 0) + 1;
  }
  const finished = await ingest.finishRun(q, run.id, { ...stats, status: rows.length ? (errors.some((e) => !e.warning) ? 'partial' : 'succeeded') : 'failed',
    error_count: errors.filter((e) => !e.warning).length, error_summary: errors.filter((e) => !e.warning).slice(0, 20).map((e) => `line ${e.line}: ${e.error}`).join(' | ') || null });
  return { duplicate: false, report_id: report.id, run_id: finished.id, imported: rows.length, errors, ...stats };
}

// 3. COOK LIS PENDENS CSV (Founder directive, 13 Dec 2026) — rows a PERSON copied from the Cook County Clerk's
//    recordings search (document type LIS PENDENS FORECLOSURE). Manual by design: automated Clerk collection
//    waits for written permission, and so does storing real records — the import is REFUSED unless the
//    source's access status is 'authorized' or 'manual_only' (it is 'pending_review' until the Clerk answers).
//    Reuses the auction import's discipline: verbatim file + SHA-256, one run, duplicate-file refusal,
//    unverified facts with their source record, and an audit event per new property. What a row becomes:
//      • a source record (kind 'manual') keyed by the recorded document number — a re-import updates it;
//      • a 'lis_pendens' distress signal dated the RECORDING date (once per document);
//      • a foreclosure case (state, county, case number) with lis_pendens_recorded_on, when a case is given;
//      • unverified facts: recorded mortgage document references (references only — never an amount or a
//        balance), and the Assessor characteristics/assessed value if the person copied them;
//      • two research tasks: verify ownership against the deed, and check sale lists / listing status.
//    The plaintiff named in a lis pendens is the plaintiff's statement; nothing here verifies ownership.
const LP_REQUIRED = ['source_url', 'observed_on', 'document_number', 'recorded_on', 'pin', 'address', 'city'];
const LP_OPTIONAL = ['zip', 'case_number', 'filed_on', 'plaintiff', 'mortgage_documents', 'property_class', 'living_sqft',
  'year_built', 'assessed_value', 'assessment_year', 'notes'];
const LP_ALLOWED_ACCESS = ['authorized', 'manual_only'];

function validateLisPendensCsv(csvText, source, today = new Date().toISOString().slice(0, 10)) {
  const all = parseCsv(csvText);
  if (!all.length) return { rows: [], errors: [{ line: 1, error: 'the file is empty' }] };
  const header = all[0].map((h) => h.trim().toLowerCase());
  const missingCols = LP_REQUIRED.filter((c) => !header.includes(c));
  if (missingCols.length) return { rows: [], errors: [{ line: 1, error: `missing required column(s): ${missingCols.join(', ')}` }] };
  const unknown = header.filter((h) => h && !LP_REQUIRED.includes(h) && !LP_OPTIONAL.includes(h));
  const errors = unknown.length ? [{ line: 1, error: `unknown column(s) ignored: ${unknown.join(', ')}`, warning: true }] : [];
  const allowedHost = source.base_url ? new URL(source.base_url).host : null;
  const rows = []; const seenDocs = new Set();
  all.slice(1).forEach((cells, i) => {
    const line = i + 2;
    const r = Object.fromEntries(header.map((h, j) => [h, String(cells[j] == null ? '' : cells[j]).trim()]));
    const e = [];
    let url = null; try { url = new URL(r.source_url); } catch (_) { /* reported below */ }
    if (!url || !/^https?:$/.test(url.protocol)) e.push('source_url must be the http(s) address the row was copied from');
    else if (allowedHost && url.host !== allowedHost) e.push(`source_url must be on ${allowedHost} for this source`);
    if (!isDate(r.observed_on)) e.push('observed_on (the discovery date) must be YYYY-MM-DD');
    else if (r.observed_on > today) e.push('observed_on is in the future');
    if (!/^\d{6,13}$/.test(r.document_number)) e.push('document_number must be the recorded document number (digits)');
    else if (seenDocs.has(r.document_number)) e.push('document_number appears twice in this file');
    if (!isDate(r.recorded_on)) e.push('recorded_on must be YYYY-MM-DD');
    else if (isDate(r.observed_on) && r.recorded_on > r.observed_on) e.push('recorded_on is after observed_on');
    if (r.filed_on && !isDate(r.filed_on)) e.push('filed_on must be YYYY-MM-DD');
    if (!r.pin || !normalizePin(r.pin)) e.push('pin is required and must be a parcel number');
    if (!r.address) e.push('address is required');
    if (!r.city) e.push('city is required');
    if (r.zip && !/^\d{5}(-\d{4})?$/.test(r.zip)) e.push('zip must be 5 digits');
    if (r.mortgage_documents && !r.mortgage_documents.split(/[;|]/).every((x) => /^\d{6,13}$/.test(x.trim()))) e.push('mortgage_documents must be document numbers separated by ;');
    for (const k of ['living_sqft', 'year_built', 'assessed_value']) if (r[k] && Number.isNaN(money(r[k]))) e.push(`${k} must be a non-negative number`);
    if (r.assessment_year && !/^\d{4}$/.test(r.assessment_year)) e.push('assessment_year must be YYYY');
    if (e.length) errors.push({ line, error: e.join('; ') }); else { seenDocs.add(r.document_number); rows.push({ line, ...r }); }
  });
  return { rows, errors };
}

async function importLisPendensCsv(q, { csvText, filename, importedBy, sourceKey = 'il_cook_clerk_recordings' }) {
  const source = await ingest.getSource(q, sourceKey);
  if (!LP_ALLOWED_ACCESS.includes(source.access_status)) {
    throw new Error(`source ${sourceKey} is ${source.access_status}: storing Clerk records waits for the commercial-use and storage permission`);
  }
  if (!source.county || !source.state) throw new Error(`source ${sourceKey} has no state/county to place properties in`);
  const { rows, errors } = validateLisPendensCsv(csvText, source);
  const hash = ingest.sha256(String(csvText));
  const dup = (await q('SELECT id, imported_at FROM estatenex_external_reports WHERE content_sha256 = $1', [hash])).rows[0];
  if (dup) return { duplicate: true, report_id: dup.id, imported_at: dup.imported_at, imported: 0, errors: [] };
  const { run } = await ingest.startRun(q, source.id, { trigger: 'import', idempotencyKey: `import:${hash}`, startedBy: importedBy });
  const report = (await q(`INSERT INTO estatenex_external_reports (source_id, run_id, original_filename, content_sha256, imported_by, status, row_count, raw_content, rejection_reason)
                           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
  [source.id, run.id, filename || null, hash, importedBy, rows.length ? 'parsed' : 'rejected', rows.length, String(csvText),
    rows.length ? null : (errors[0] && errors[0].error) || 'no valid rows'])).rows[0];
  const stats = { records_seen: 0, records_new: 0, records_changed: 0, properties_created: 0, duplicates_prevented: 0,
    signals_created: 0, cases_recorded: 0, tasks_opened: 0, missing_fields: {} };
  for (const r of rows) {
    const street = normalizeStreet(r.address);
    const city = r.city.toUpperCase().replace(/\s+/g, ' ').trim();
    const address = canonicalAddress({ street, municipality: city, state: source.state, zip: r.zip || null });
    const pin = normalizePin(r.pin);
    const payload = { ...r, line: undefined, imported_from: filename || null };
    const rec = await ingest.upsertRecord(q, { sourceId: source.id, runId: run.id, externalId: `LP|${r.document_number}`, recordKind: 'manual',
      sourceUrl: r.source_url, payload, externalReportId: report.id });
    const prop = await ingest.resolveProperty(q, { state: source.state, county: source.county, pin, address, municipality: city, zip: r.zip || null });
    await q('UPDATE estatenex_source_records SET property_id = $2 WHERE id = $1', [rec.record.id, prop.id]);
    if (prop.created) {
      stats.properties_created++;
      await ingest.addEvent(q, { propertyId: prop.id, type: 'first_seen', sourceId: source.id, recordId: rec.record.id, runId: run.id, by: importedBy,
        detail: { via: 'manual_import', document: r.document_number, discovered_on: r.observed_on } });
    } else stats.duplicates_prevented++;
    const mortgages = r.mortgage_documents ? r.mortgage_documents.split(/[;|]/).map((x) => x.trim()) : [];
    const sig = await q(`INSERT INTO estatenex_distress_signals (property_id, signal, signal_date, details, source_id, source_record_id, source_ref, observed_at)
        SELECT $1, 'lis_pendens', $2, $3, $4, $5, $6, $7
         WHERE NOT EXISTS (SELECT 1 FROM estatenex_distress_signals WHERE property_id = $1 AND signal = 'lis_pendens' AND source_ref = $6)
        RETURNING id`,
    [prop.id, r.recorded_on, JSON.stringify({ document_number: r.document_number, case_number: r.case_number || null, plaintiff: r.plaintiff || null,
      mortgage_documents: mortgages, plaintiff_statement_only: true }), source.id, rec.record.id, r.document_number, `${r.observed_on}T12:00:00Z`]);
    stats.signals_created += sig.rows.length;
    if (r.case_number) {
      const c = await q(`INSERT INTO estatenex_foreclosure_cases (property_id, state, county, case_number, filed_on, lis_pendens_recorded_on, status, source_id, source_record_id, source_ref)
          VALUES ($1,$2,$3,$4,$5,$6,'filed',$7,$8,$9)
          ON CONFLICT (state, county, case_number) DO UPDATE
             SET filed_on = COALESCE(estatenex_foreclosure_cases.filed_on, EXCLUDED.filed_on),
                 lis_pendens_recorded_on = LEAST(COALESCE(estatenex_foreclosure_cases.lis_pendens_recorded_on, EXCLUDED.lis_pendens_recorded_on), EXCLUDED.lis_pendens_recorded_on)
           WHERE estatenex_foreclosure_cases.property_id = EXCLUDED.property_id
          RETURNING id`, [prop.id, source.state, source.county, r.case_number, r.filed_on || null, r.recorded_on, source.id, rec.record.id, r.document_number]);
      if (c.rows.length) stats.cases_recorded++;
      else errors.push({ line: r.line, error: `case ${r.case_number} is already recorded for a different property; not attached`, warning: true });
    }
    const fact = (factClass, field, extra) => ingest.recordFact(q, { propertyId: prop.id, sourceId: source.id, recordId: rec.record.id, factClass, field,
      asOf: r.observed_on, note: 'manual Cook Clerk/Assessor transcription — unverified', ...extra });
    for (const [i, m] of mortgages.entries()) {
      await fact('identity', `recorded_mortgage_document_${i + 1}`, { valueText: m,
        note: 'mortgage document cited by the lis pendens — a reference only, not an amount and not a balance' });
    }
    if (r.property_class) await fact('characteristic', 'property_class', { valueText: r.property_class });
    if (money(r.living_sqft)) await fact('characteristic', 'living_sqft', { valueNumeric: money(r.living_sqft) });
    if (money(r.year_built)) await fact('characteristic', 'year_built', { valueNumeric: money(r.year_built) });
    if (money(r.assessed_value)) await fact('monetary', 'assessed_value', { valueNumeric: money(r.assessed_value), currency: 'USD',
      note: `Assessor assessed value${r.assessment_year ? ` (assessment year ${r.assessment_year})` : ''} — an assessment, not a market value` });
    for (const [type, title] of [
      ['ownership_research', 'Verify the recorded legal owner against the deed of record (the lis pendens names the plaintiff\'s view of title holders only)'],
      ['sale_and_listing_check', 'Check the sheriff / judicial sale lists and listing status; record "no auction found", "unknown" or the sale found, with the date checked']]) {
      const t = await q(`INSERT INTO estatenex_research_tasks (property_id, task_type, title, due_on, created_by)
          SELECT $1, $2, $3, ($4::date + 7), $5
           WHERE NOT EXISTS (SELECT 1 FROM estatenex_research_tasks WHERE property_id = $1 AND task_type = $2 AND status IN ('open','in_progress','blocked'))
          RETURNING id`, [prop.id, type, title, r.observed_on, importedBy]);
      stats.tasks_opened += t.rows.length;
    }
    stats.records_seen++;
    if (rec.status === 'new') stats.records_new++;
    if (rec.status === 'changed') stats.records_changed++;
    for (const k of ['case_number', 'mortgage_documents', 'living_sqft', 'assessed_value']) if (!r[k]) stats.missing_fields[k] = (stats.missing_fields[k] || 0) + 1;
  }
  const hard = errors.filter((e) => !e.warning);
  const finished = await ingest.finishRun(q, run.id, { records_seen: stats.records_seen, records_new: stats.records_new, records_changed: stats.records_changed,
    properties_created: stats.properties_created, duplicates_prevented: stats.duplicates_prevented, missing_fields: stats.missing_fields,
    status: rows.length ? (hard.length ? 'partial' : 'succeeded') : 'failed',
    error_count: hard.length, error_summary: hard.slice(0, 20).map((e) => `line ${e.line}: ${e.error}`).join(' | ') || null });
  return { duplicate: false, report_id: report.id, run_id: finished.id, imported: rows.length, errors, ...stats };
}

// 3b. FORECLOSURE CASE EVENTS (Directive 013) — what happened to a filing AFTER it was recorded, copied by a person
//     from the court docket or the recorder (automated access is not permitted for either source). A row needs a case
//     already in EstateNex (from a lis pendens import): an event never creates a property or a case.
//     Event date (when it happened) and observed date (when we saw it) are kept apart. An event older than the
//     case's latest recorded event is kept as history but does not move the status back. Nothing is inferred:
//     a dismissal says nothing about a sale, a release says nothing about a payoff.
const CE_REQUIRED = ['source_url', 'observed_on', 'case_number', 'event_type', 'event_date'];
const CE_OPTIONAL = ['document_number', 'notes'];
// event → case status (null: recorded as a disposition signal, status unchanged)
const CE_EVENTS = { dismissed: 'dismissed', released: null, reopened: 'filed', judgment_entered: 'judgment_entered', sale_scheduled: 'sale_scheduled',
  sold: 'sold', reinstated: 'reinstated', redeemed: 'redeemed' };

function validateCaseEventsCsv(csvText, source, today = new Date().toISOString().slice(0, 10)) {
  const all = parseCsv(csvText);
  if (!all.length) return { rows: [], errors: [{ line: 1, error: 'the file is empty' }] };
  const header = all[0].map((h) => h.trim().toLowerCase());
  const missingCols = CE_REQUIRED.filter((c) => !header.includes(c));
  if (missingCols.length) return { rows: [], errors: [{ line: 1, error: `missing required column(s): ${missingCols.join(', ')}` }] };
  const unknown = header.filter((h) => h && !CE_REQUIRED.includes(h) && !CE_OPTIONAL.includes(h));
  const errors = unknown.length ? [{ line: 1, error: `unknown column(s) ignored: ${unknown.join(', ')}`, warning: true }] : [];
  const allowedHost = source.base_url ? new URL(source.base_url).host : null;
  const rows = [];
  all.slice(1).forEach((cells, i) => {
    const line = i + 2;
    const r = Object.fromEntries(header.map((h, j) => [h, String(cells[j] == null ? '' : cells[j]).trim()]));
    if (!Object.values(r).some(Boolean)) return;
    const e = [];
    let url = null; try { url = new URL(r.source_url); } catch (_) { /* reported below */ }
    if (!url || !/^https?:$/.test(url.protocol)) e.push('source_url must be the http(s) address the row was copied from');
    else if (allowedHost && url.host !== allowedHost) e.push(`source_url must be on ${allowedHost} for this source`);
    if (!isDate(r.observed_on)) e.push('observed_on must be YYYY-MM-DD');
    else if (r.observed_on > today) e.push('observed_on is in the future');
    if (!r.case_number) e.push('case_number is required');
    r.event_type = String(r.event_type || '').toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(CE_EVENTS, r.event_type)) e.push(`event_type must be one of ${Object.keys(CE_EVENTS).join(', ')}`);
    if (!isDate(r.event_date)) e.push('event_date must be YYYY-MM-DD');
    else if (isDate(r.observed_on) && r.event_date > r.observed_on && r.event_type !== 'sale_scheduled') e.push('event_date is after observed_on');
    if (e.length) errors.push({ line, error: e.join('; ') }); else rows.push({ line, ...r });
  });
  return { rows, errors };
}

async function importCaseEventsCsv(q, { sourceKey, csvText, filename, importedBy }) {
  const source = await ingest.getSource(q, sourceKey);
  if (!LP_ALLOWED_ACCESS.includes(source.access_status)) {
    throw new Error(`source ${sourceKey} is ${source.access_status}; case events need an access review of authorized or manual_only`);
  }
  if (!source.county || !source.state) throw new Error(`source ${sourceKey} has no state/county`);
  const { rows, errors } = validateCaseEventsCsv(csvText, source);
  const hash = ingest.sha256(String(csvText));
  const dup = (await q('SELECT id, imported_at FROM estatenex_external_reports WHERE content_sha256 = $1', [hash])).rows[0];
  if (dup) return { duplicate: true, report_id: dup.id, imported_at: dup.imported_at, imported: 0, errors: [] };
  const { run } = await ingest.startRun(q, source.id, { trigger: 'import', idempotencyKey: `import:${hash}`, startedBy: importedBy });
  const report = (await q(`INSERT INTO estatenex_external_reports (source_id, run_id, original_filename, content_sha256, imported_by, status, row_count, raw_content, rejection_reason)
                           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
  [source.id, run.id, filename || null, hash, importedBy, rows.length ? 'parsed' : 'rejected', rows.length, String(csvText),
    rows.length ? null : (errors[0] && errors[0].error) || 'no valid rows'])).rows[0];
  const stats = { records_seen: 0, events_recorded: 0, status_changes: 0, out_of_order: 0, unknown_cases: 0, duplicates_prevented: 0 };
  for (const r of rows) {
    const c = (await q(`SELECT id, property_id, status FROM estatenex_foreclosure_cases WHERE state=$1 AND county=$2 AND case_number=$3`,
      [source.state, source.county, r.case_number])).rows[0];
    if (!c) { stats.unknown_cases++; errors.push({ line: r.line, error: `case ${r.case_number} is not in EstateNex; import its filing first — nothing recorded` }); continue; }
    // Concurrency: ingest.startRun updates the source row, so imports from one source already serialise until commit.
    const ref = `CE|${r.case_number}|${r.event_type}|${r.event_date}`;
    const rec = await ingest.upsertRecord(q, { sourceId: source.id, runId: run.id, externalId: ref, recordKind: 'manual', sourceUrl: r.source_url,
      payload: { ...r, line: undefined, imported_from: filename || null }, externalReportId: report.id });
    await q('UPDATE estatenex_source_records SET property_id = $2 WHERE id = $1 AND property_id IS NULL', [rec.record.id, c.property_id]);
    const latest = (await q(`SELECT MAX(signal_date)::text d FROM estatenex_distress_signals
                              WHERE property_id=$1 AND signal='court_disposition' AND details->>'case_number' = $2`, [c.property_id, r.case_number])).rows[0].d;
    const sig = await q(`INSERT INTO estatenex_distress_signals (property_id, signal, signal_date, details, source_id, source_record_id, source_ref, observed_at)
        SELECT $1, 'court_disposition', $2, $3, $4, $5, $6, $7
         WHERE NOT EXISTS (SELECT 1 FROM estatenex_distress_signals WHERE property_id=$1 AND signal='court_disposition' AND source_ref=$6)
        RETURNING id`, [c.property_id, r.event_date, JSON.stringify({ case_number: r.case_number, event: r.event_type, document_number: r.document_number || null }),
      source.id, rec.record.id, ref, `${r.observed_on}T12:00:00Z`]);
    stats.records_seen++;
    if (!sig.rows.length) { stats.duplicates_prevented++; continue; }
    stats.events_recorded++;
    const next = CE_EVENTS[r.event_type];
    if (latest && r.event_date < latest) { stats.out_of_order++; continue; }      // history only: never moves the status back
    // Same date, different outcome (e.g. dismissed and sale_scheduled on one day): the order is unknowable from the
    // docket rows, so the case becomes 'unknown' and a person reads the docket. Nothing is guessed.
    const sameDay = latest === r.event_date ? (await q(`SELECT 1 FROM estatenex_distress_signals WHERE property_id=$1 AND signal='court_disposition'
        AND details->>'case_number'=$2 AND signal_date=$3 AND details->>'event' <> $4 LIMIT 1`, [c.property_id, r.case_number, r.event_date, r.event_type])).rows.length : 0;
    if (sameDay) {
      stats.conflicts = (stats.conflicts || 0) + 1;
      if (c.status !== 'unknown') { await q(`UPDATE estatenex_foreclosure_cases SET status='unknown' WHERE id=$1`, [c.id]); stats.status_changes++; }
      await q(`INSERT INTO estatenex_research_tasks (property_id, task_type, title, due_on, created_by)
          SELECT $1, 'case_docket_review', $2, ($3::date + 3), $4
           WHERE NOT EXISTS (SELECT 1 FROM estatenex_research_tasks WHERE property_id=$1 AND task_type='case_docket_review' AND status IN ('open','in_progress','blocked'))`,
      [c.property_id, `Read the docket for case ${r.case_number}: conflicting events recorded for ${r.event_date}`, r.observed_on, importedBy]);
      await ingest.addEvent(q, { propertyId: c.property_id, type: 'status_changed', sourceId: source.id, recordId: rec.record.id, runId: run.id, by: importedBy,
        detail: { case_number: r.case_number, event: r.event_type, event_date: r.event_date, observed_on: r.observed_on, conflict: true, case_status_from: c.status, case_status_to: 'unknown' } });
      continue;
    }
    if (next && next !== c.status) {
      await q(`UPDATE estatenex_foreclosure_cases SET status=$2,
                 judgment_on = CASE WHEN $2='judgment_entered' THEN $3::date ELSE judgment_on END,
                 sale_date   = CASE WHEN $2 IN ('sale_scheduled','sold') THEN $3::date ELSE sale_date END
               WHERE id=$1`, [c.id, next, r.event_date]);
      stats.status_changes++;
    }
    await ingest.addEvent(q, { propertyId: c.property_id, type: 'status_changed', sourceId: source.id, recordId: rec.record.id, runId: run.id, by: importedBy,
      detail: { case_number: r.case_number, event: r.event_type, event_date: r.event_date, observed_on: r.observed_on, case_status_from: c.status, case_status_to: next || c.status } });
  }
  const hard = errors.filter((e) => !e.warning);
  const finished = await ingest.finishRun(q, run.id, { records_seen: stats.records_seen, records_new: stats.events_recorded, records_changed: stats.status_changes,
    duplicates_prevented: stats.duplicates_prevented, status: stats.records_seen ? (hard.length ? 'partial' : 'succeeded') : 'failed',
    error_count: hard.length, error_summary: hard.slice(0, 20).map((e) => `line ${e.line}: ${e.error}`).join(' | ') || null });
  return { duplicate: false, report_id: report.id, run_id: finished.id, imported: stats.records_seen, errors, ...stats };
}

// County Property Watch: keep the report; extract address CLAIMS; create nothing authoritative.
const ADDRESS_LINE = /\b(\d{1,6}\s+(?:[NSEW]\.?\s+)?[A-Za-z0-9.'\- ]{2,40}?\b(?:St|Street|Ave|Avenue|Rd|Road|Dr|Drive|Ct|Court|Ln|Lane|Blvd|Boulevard|Pl|Place|Ter|Terrace|Cir|Circle|Way|Pkwy|Parkway|Hwy|Highway|Trl|Trail)\b\.?(?:\s*(?:#|Unit|Apt)\s*[\w-]+)?,?\s+[A-Za-z .]{2,30},?\s+(?:IL|Illinois)\b\.?\s*(?:\d{5})?)/i;
async function importExternalReport(q, { text, filename, reportDate, importedBy, sourceKey = 'ext_county_property_watch' }) {
  const source = await ingest.getSource(q, sourceKey);
  if (source.kind !== 'external_report') throw new Error(`${sourceKey} is not an external-report source`);
  const body = String(text || '');
  if (!body.trim()) throw new Error('the report is empty');
  if (reportDate && !isDate(reportDate)) throw new Error('report date must be YYYY-MM-DD');
  const hash = ingest.sha256(body);
  const dup = (await q('SELECT id FROM estatenex_external_reports WHERE content_sha256 = $1', [hash])).rows[0];
  if (dup) return { duplicate: true, report_id: dup.id, claims: 0 };
  const { run } = await ingest.startRun(q, source.id, { trigger: 'import', idempotencyKey: `report:${hash}`, startedBy: importedBy });
  const report = (await q(`INSERT INTO estatenex_external_reports (source_id, run_id, original_filename, content_sha256, report_date, imported_by, status, raw_content)
                           VALUES ($1,$2,$3,$4,$5,$6,'parsed',$7) RETURNING id`,
  [source.id, run.id, filename || null, hash, reportDate || null, importedBy, body])).rows[0];
  let claims = 0;
  const lines = body.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(ADDRESS_LINE);
    if (!m) continue;
    const urls = (lines[i].match(/https?:\/\/[^\s)>\]]+/g) || []);
    await ingest.upsertRecord(q, { sourceId: source.id, runId: run.id, externalId: `${report.id}:${i + 1}`, recordKind: 'external_report',
      sourceUrl: urls[0] || null, payload: { line_number: i + 1, text: lines[i].trim(), address_claim: m[1].trim(), cited_urls: urls,
        authority: 'AI-generated claim — unverified until confirmed against the cited source' },
      externalReportId: report.id });
    claims++;
  }
  await q('UPDATE estatenex_external_reports SET row_count = $2 WHERE id = $1', [report.id, claims]);
  await ingest.finishRun(q, run.id, { records_seen: claims, records_new: claims, status: 'succeeded' });
  return { duplicate: false, report_id: report.id, claims };
}

// 4. LISTED INVENTORY CSV (Founder directive, 15 Dec 2026) — bank/agency-owned and other listings a PERSON
//    recorded from a listing page (HomePath, HomeSteps, HUD, land bank, broker listing). Agency sites forbid
//    automated extraction, so this is manual by design and REFUSED unless the source is 'authorized' or
//    'manual_only'. Agency sources are national, so each row names its county, and only approved counties
//    are accepted. What a row becomes:
//      • a source record (kind 'listing') keyed by the listing id (or address + type) — a re-import updates it;
//      • one estatenex_listings row per source record: type, status, asking price, dates, broker;
//      • unverified facts: asking_price (superseded, never overwritten, so the price history survives) and
//        investor_eligible_on when the page states one;
//      • events: 'listed' the first time, 'price_changed' when the asking price moves, 'delisted' when the
//        status becomes sold/withdrawn/expired.
//    An asking price is what a seller asks — never a value or a sale price.
const LI_REQUIRED = ['source_url', 'observed_on', 'listing_type', 'address', 'city', 'county', 'asking_price', 'status'];
const LI_OPTIONAL = ['zip', 'pin', 'listing_id', 'listed_on', 'investor_eligible_on', 'broker_name', 'broker_phone', 'notes', 'advertised_terms', 'source_updated_on'];
// What the listing ADVERTISES (Directive 015). A claim in the remarks, never eligibility: "assumable VA" is not a
// lender's approval, "seller financing" is not agreed terms, "as-is" is not an inspection.
const LI_TERMS = ['assumable_va', 'assumable_fha', 'assumable_conventional', 'assumable_unspecified', 'seller_financing', 'price_reduced',
  'as_is', 'fixer', 'motivated_seller', 'reo', 'fsbo', 'short_sale'];
const LI_ALLOWED_ACCESS = ['authorized', 'manual_only'];
const LI_COUNTIES = ['Cook', 'Lake', 'DuPage', 'Will'];
const { LISTING_TYPES, LISTING_STATUSES } = require('./schema');

function validateListingCsv(csvText, source, today = new Date().toISOString().slice(0, 10)) {
  const all = parseCsv(csvText);
  if (!all.length) return { rows: [], errors: [{ line: 1, error: 'the file is empty' }] };
  const header = all[0].map((h) => h.trim().toLowerCase());
  const missingCols = LI_REQUIRED.filter((c) => !header.includes(c));
  if (missingCols.length) return { rows: [], errors: [{ line: 1, error: `missing required column(s): ${missingCols.join(', ')}` }] };
  const unknown = header.filter((h) => h && !LI_REQUIRED.includes(h) && !LI_OPTIONAL.includes(h));
  const errors = unknown.length ? [{ line: 1, error: `unknown column(s) ignored: ${unknown.join(', ')}`, warning: true }] : [];
  const allowedHost = source.base_url ? new URL(source.base_url).host : null;
  const rows = [];
  all.slice(1).forEach((cells, i) => {
    const line = i + 2;
    const r = Object.fromEntries(header.map((h, j) => [h, String(cells[j] == null ? '' : cells[j]).trim()]));
    if (!Object.values(r).some(Boolean)) return;
    const e = [];
    let url = null; try { url = new URL(r.source_url); } catch (_) { /* reported below */ }
    if (!url || url.protocol !== 'https:') e.push('source_url must be the https address the row was copied from');
    else if (allowedHost && url.host !== allowedHost) e.push(`source_url must be on ${allowedHost} for this source`);
    if (!isDate(r.observed_on)) e.push('observed_on must be YYYY-MM-DD');
    else if (r.observed_on > today) e.push('observed_on is in the future');
    if (!LISTING_TYPES.includes(r.listing_type)) e.push(`listing_type must be one of ${LISTING_TYPES.join(', ')}`);
    if (!LISTING_STATUSES.includes(r.status)) e.push(`status must be one of ${LISTING_STATUSES.join(', ')}`);
    if (r.advertised_terms) {
      const t = r.advertised_terms.split(/[;|]/).map((x) => x.trim().toLowerCase()).filter(Boolean);
      const bad = t.filter((x) => !LI_TERMS.includes(x));
      if (bad.length) e.push(`advertised_terms must be from: ${LI_TERMS.join(', ')} (got ${bad.join(', ')})`);
      else r.advertised_terms = [...new Set(t)].sort().join(';');
    }
    if (r.source_updated_on && !isDate(r.source_updated_on)) e.push('source_updated_on must be YYYY-MM-DD');
    else if (r.source_updated_on && isDate(r.observed_on) && r.source_updated_on > r.observed_on) e.push('source_updated_on is after observed_on');
    if (!r.address) e.push('address is required');
    if (!r.city) e.push('city is required');
    if (!LI_COUNTIES.includes(r.county)) e.push(`county must be one of ${LI_COUNTIES.join(', ')}`);
    const price = money(r.asking_price);
    // A price may be left blank only when none is published (status 'unknown'): nothing is invented.
    if (price == null && r.status === 'unknown') { /* unpriced: recorded without an asking price */ }
    else if (price == null || Number.isNaN(price) || price <= 0) e.push('asking_price must be a positive amount (or blank with status unknown when no price is published)');
    if (r.zip && !/^\d{5}(-\d{4})?$/.test(r.zip)) e.push('zip must be 5 digits');
    for (const k of ['listed_on', 'investor_eligible_on']) if (r[k] && !isDate(r[k])) e.push(`${k} must be YYYY-MM-DD`);
    if (r.pin && !normalizePin(r.pin)) e.push('pin is not a parcel number');
    if (e.length) errors.push({ line, error: e.join('; ') }); else rows.push({ line, ...r });
  });
  return { rows, errors };
}

async function importListingCsv(q, { sourceKey, csvText, filename, importedBy }) {
  const source = await ingest.getSource(q, sourceKey);
  if (!LI_ALLOWED_ACCESS.includes(source.access_status)) {
    throw new Error(`source ${sourceKey} is ${source.access_status}; listing imports need an access review of authorized or manual_only`);
  }
  const { rows, errors } = validateListingCsv(csvText, source);
  const hash = ingest.sha256(String(csvText));
  const dup = (await q('SELECT id, imported_at FROM estatenex_external_reports WHERE content_sha256 = $1', [hash])).rows[0];
  if (dup) return { duplicate: true, report_id: dup.id, imported_at: dup.imported_at, imported: 0, errors: [] };
  const { run } = await ingest.startRun(q, source.id, { trigger: 'import', idempotencyKey: `import:${hash}`, startedBy: importedBy });
  const report = (await q(`INSERT INTO estatenex_external_reports (source_id, run_id, original_filename, content_sha256, imported_by, status, row_count, raw_content, rejection_reason)
                           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
  [source.id, run.id, filename || null, hash, importedBy, rows.length ? 'parsed' : 'rejected', rows.length, String(csvText),
    rows.length ? null : (errors[0] && errors[0].error) || 'no valid rows'])).rows[0];
  const stats = { records_seen: 0, records_new: 0, records_changed: 0, properties_created: 0, price_changes: 0, delisted: 0 };
  for (const r of rows) {
    const state = 'IL';
    const street = normalizeStreet(r.address);
    const city = r.city.toUpperCase().replace(/\s+/g, ' ').trim();
    const address = canonicalAddress({ street, municipality: city, state, zip: r.zip || null });
    const pin = r.pin ? normalizePin(r.pin) : null;
    const price = money(r.asking_price);
    const externalId = r.listing_id ? `listing:${r.listing_id}` : `listing:${r.listing_type}|${address}`;
    const rec = await ingest.upsertRecord(q, { sourceId: source.id, runId: run.id, externalId, recordKind: 'listing', sourceUrl: r.source_url,
      payload: { ...r, line: undefined, imported_from: filename || null }, statusAtSource: r.status, externalReportId: report.id });
    const prop = await ingest.resolveProperty(q, { state, county: r.county, pin, address, municipality: city, zip: r.zip || null });
    await q('UPDATE estatenex_source_records SET property_id = $2 WHERE id = $1', [rec.record.id, prop.id]);
    const ev = (type, detail) => ingest.addEvent(q, { propertyId: prop.id, type, sourceId: source.id, recordId: rec.record.id, runId: run.id, by: importedBy, detail });
    if (prop.created) { stats.properties_created++; await ev('first_seen', { via: 'manual_listing_import' }); }
    const prev = (await q('SELECT id, asking_price, listing_status FROM estatenex_listings WHERE source_record_id = $1', [rec.record.id])).rows[0];
    const ended = ['sold', 'withdrawn', 'expired'].includes(r.status);
    if (!prev) {
      await q(`INSERT INTO estatenex_listings (property_id, source_id, source_record_id, listing_type, listing_status, asking_price, listed_on, delisted_on, listing_url, contact_name, contact_phone)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [prop.id, source.id, rec.record.id, r.listing_type, r.status, price, r.listed_on || null, ended ? r.observed_on : null, r.source_url, r.broker_name || null, r.broker_phone || null]);
      await ev('listed', { listing_type: r.listing_type, asking_price: price });
    } else {
      if (price != null && prev.asking_price != null && Number(prev.asking_price) !== price) { stats.price_changes++; await ev('price_changed', { from: Number(prev.asking_price), to: price }); }
      if (ended && !['sold', 'withdrawn', 'expired'].includes(prev.listing_status)) { stats.delisted++; await ev('delisted', { status: r.status }); }
      await q(`UPDATE estatenex_listings SET listing_status=$2, asking_price=$3, listed_on=COALESCE($4, listed_on), delisted_on=CASE WHEN $5 THEN COALESCE(delisted_on, $6::date) ELSE NULL END,
                 listing_url=$7, contact_name=COALESCE($8, contact_name), contact_phone=COALESCE($9, contact_phone), updated_at=NOW() WHERE id=$1`,
      [prev.id, r.status, price, r.listed_on || null, ended, r.observed_on, r.source_url, r.broker_name || null, r.broker_phone || null]);
    }
    if (price != null) await ingest.recordFact(q, { propertyId: prop.id, sourceId: source.id, recordId: rec.record.id, factClass: 'monetary', field: 'asking_price',
      valueNumeric: price, currency: 'USD', asOf: r.observed_on, note: 'asking price from a listing page (manual import) — not a value or a sale price' });
    if (r.advertised_terms) await ingest.recordFact(q, { propertyId: prop.id, sourceId: source.id, recordId: rec.record.id, factClass: 'status',
      field: 'advertised_terms', valueText: r.advertised_terms, asOf: r.observed_on,
      note: 'as advertised in the listing — a claim, not eligibility, lender approval or agreed terms' });
    if (r.source_updated_on) await ingest.recordFact(q, { propertyId: prop.id, sourceId: source.id, recordId: rec.record.id, factClass: 'date',
      field: 'source_updated_on', valueDate: r.source_updated_on, asOf: r.observed_on, note: 'the listing source\'s own "updated" date' });
    if (r.investor_eligible_on) await ingest.recordFact(q, { propertyId: prop.id, sourceId: source.id, recordId: rec.record.id, factClass: 'date',
      field: 'investor_eligible_on', valueDate: r.investor_eligible_on, asOf: r.observed_on, note: 'as stated on the listing page — unverified' });
    stats.records_seen++;
    if (rec.status === 'new') stats.records_new++;
    if (rec.status === 'changed') stats.records_changed++;
  }
  const finished = await ingest.finishRun(q, run.id, { records_seen: stats.records_seen, records_new: stats.records_new, records_changed: stats.records_changed,
    status: rows.length ? (errors.some((e) => !e.warning) ? 'partial' : 'succeeded') : 'failed',
    error_count: errors.filter((e) => !e.warning).length, error_summary: errors.filter((e) => !e.warning).slice(0, 20).map((e) => `line ${e.line}: ${e.error}`).join(' | ') || null });
  return { duplicate: false, report_id: report.id, run_id: finished.id, imported: rows.length, errors, ...stats };
}

// County-record facts for a property ALREADY in EstateNex, matched by parcel number only (never creates one).
// For authorised county sources read by a person or by me (assessor characteristics, assessed values, tax bills).
// Every value is recorded unverified, with its source page; nothing here changes parcel identity.
const PF_REQUIRED = ['source_url', 'observed_on', 'county', 'pin'];
const PF_NUMERIC = ['bedrooms', 'full_baths', 'half_baths', 'living_sqft', 'year_built', 'lot_sqft', 'assessed_value', 'assessment_year', 'tax_year', 'tax_amount'];
const PF_OPTIONAL = [...PF_NUMERIC, 'property_class', 'tax_status', 'notes'];

function validateParcelFactsCsv(csvText, source, today = new Date().toISOString().slice(0, 10)) {
  const all = parseCsv(csvText);
  if (!all.length) return { rows: [], errors: [{ line: 1, error: 'the file is empty' }] };
  const header = all[0].map((h) => h.trim().toLowerCase());
  const missingCols = PF_REQUIRED.filter((c) => !header.includes(c));
  if (missingCols.length) return { rows: [], errors: [{ line: 1, error: `missing required column(s): ${missingCols.join(', ')}` }] };
  const unknown = header.filter((h) => h && !PF_REQUIRED.includes(h) && !PF_OPTIONAL.includes(h));
  const errors = unknown.length ? [{ line: 1, error: `unknown column(s) ignored: ${unknown.join(', ')}`, warning: true }] : [];
  const allowedHost = source.base_url ? new URL(source.base_url).host : null;
  const rows = [];
  all.slice(1).forEach((cells, i) => {
    const line = i + 2;
    const r = Object.fromEntries(header.map((h, j) => [h, String(cells[j] == null ? '' : cells[j]).trim()]));
    if (!Object.values(r).some(Boolean)) return;
    const e = [];
    let url = null; try { url = new URL(r.source_url); } catch (_) { /* reported below */ }
    if (!url || url.protocol !== 'https:') e.push('source_url must be the https address the row was read from');
    else if (allowedHost && url.host !== allowedHost) e.push(`source_url must be on ${allowedHost} for this source`);
    if (!isDate(r.observed_on)) e.push('observed_on must be YYYY-MM-DD');
    else if (r.observed_on > today) e.push('observed_on is in the future');
    if (!LI_COUNTIES.includes(r.county)) e.push(`county must be one of ${LI_COUNTIES.join(', ')}`);
    if (!normalizePin(r.pin)) e.push('pin is not a parcel number');
    for (const k of PF_NUMERIC) if (r[k] && Number.isNaN(money(r[k]))) e.push(`${k} must be a non-negative number`);
    if (!PF_OPTIONAL.some((k) => k !== 'notes' && r[k])) e.push('the row carries no fact');
    if (e.length) errors.push({ line, error: e.join('; ') }); else rows.push({ line, ...r });
  });
  return { rows, errors };
}

async function importParcelFactsCsv(q, { sourceKey, csvText, filename, importedBy }) {
  const source = await ingest.getSource(q, sourceKey);
  if (!LI_ALLOWED_ACCESS.includes(source.access_status)) {
    throw new Error(`source ${sourceKey} is ${source.access_status}; county-record imports need an access review of authorized or manual_only`);
  }
  const { rows, errors } = validateParcelFactsCsv(csvText, source);
  const hash = ingest.sha256(String(csvText));
  const dup = (await q('SELECT id, imported_at FROM estatenex_external_reports WHERE content_sha256 = $1', [hash])).rows[0];
  if (dup) return { duplicate: true, report_id: dup.id, imported_at: dup.imported_at, imported: 0, errors: [] };
  const { run } = await ingest.startRun(q, source.id, { trigger: 'import', idempotencyKey: `import:${hash}`, startedBy: importedBy });
  const report = (await q(`INSERT INTO estatenex_external_reports (source_id, run_id, original_filename, content_sha256, imported_by, status, row_count, raw_content, rejection_reason)
                           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
  [source.id, run.id, filename || null, hash, importedBy, rows.length ? 'parsed' : 'rejected', rows.length, String(csvText),
    rows.length ? null : (errors[0] && errors[0].error) || 'no valid rows'])).rows[0];
  const stats = { records_seen: 0, records_new: 0, records_changed: 0, facts_recorded: 0, unmatched: 0 };
  for (const r of rows) {
    const pin = normalizePin(r.pin);
    const prop = (await q(`SELECT id FROM estatenex_properties WHERE state='IL' AND county=$1 AND parcel_id=$2
                             AND identity_status IN ('verified','provisional') ORDER BY (identity_status='verified') DESC, id LIMIT 1`, [r.county, pin.pin])).rows[0];
    if (!prop) { stats.unmatched++; errors.push({ line: r.line, error: `no EstateNex property carries PIN ${pin.display}; nothing recorded` }); continue; }
    const rec = await ingest.upsertRecord(q, { sourceId: source.id, runId: run.id, externalId: `parcel_facts:${pin.pin}:${r.observed_on}`, recordKind: 'assessment',
      sourceUrl: r.source_url, payload: { ...r, line: undefined, imported_from: filename || null }, externalReportId: report.id });
    await q('UPDATE estatenex_source_records SET property_id = $2 WHERE id = $1 AND property_id IS NULL', [rec.record.id, prop.id]);
    const note = 'county record, manual import — unverified';
    const fact = async (factClass, field, extra) => { await ingest.recordFact(q, { propertyId: prop.id, sourceId: source.id, recordId: rec.record.id, factClass, field, asOf: r.observed_on, note, ...extra }); stats.facts_recorded++; };
    for (const k of ['bedrooms', 'full_baths', 'half_baths', 'living_sqft', 'year_built', 'lot_sqft']) {
      // A zero count is "not recorded" in county data, never a fact.
      if (money(r[k])) await fact('characteristic', k, { valueNumeric: money(r[k]) });
    }
    if (r.property_class) await fact('characteristic', 'property_class', { valueText: r.property_class });
    if (money(r.assessed_value)) await fact('monetary', 'assessed_value', { valueNumeric: money(r.assessed_value), currency: 'USD',
      note: `assessed value${r.assessment_year ? ` (${r.assessment_year})` : ''} — an assessment, not market value; unverified` });
    if (money(r.tax_amount)) await fact('status', 'tax_bill_amount', { valueNumeric: money(r.tax_amount), currency: 'USD',
      note: `property tax bill${r.tax_year ? ` for ${r.tax_year}` : ''}${r.tax_status ? `, ${r.tax_status}` : ''} — county record, unverified` });
    if (r.tax_status) await fact('status', 'tax_status', { valueText: r.tax_status });
    await ingest.addEvent(q, { propertyId: prop.id, type: 'external_report_imported', sourceId: source.id, recordId: rec.record.id, runId: run.id, by: importedBy, detail: { via: 'parcel_facts_import' } });
    stats.records_seen++;
    if (rec.status === 'new') stats.records_new++;
    if (rec.status === 'changed') stats.records_changed++;
  }
  const hard = errors.filter((e) => !e.warning);
  const finished = await ingest.finishRun(q, run.id, { records_seen: stats.records_seen, records_new: stats.records_new, records_changed: stats.records_changed,
    status: stats.records_seen ? (hard.length ? 'partial' : 'succeeded') : 'failed',
    error_count: hard.length, error_summary: hard.slice(0, 20).map((e) => `line ${e.line}: ${e.error}`).join(' | ') || null });
  return { duplicate: false, report_id: report.id, run_id: finished.id, imported: stats.records_seen, errors, ...stats };
}

module.exports = { parseCsv, LI_TERMS, validateCaseEventsCsv, importCaseEventsCsv, CE_EVENTS, validateAuctionCsv, importAuctionCsv, importExternalReport, REQUIRED, OPTIONAL, chicagoTimestamp,
  validateLisPendensCsv, importLisPendensCsv, LP_REQUIRED, LP_OPTIONAL, LP_ALLOWED_ACCESS,
  validateListingCsv, importListingCsv, LI_REQUIRED, LI_OPTIONAL, LI_ALLOWED_ACCESS, LI_COUNTIES,
  validateParcelFactsCsv, importParcelFactsCsv, PF_REQUIRED, PF_OPTIONAL };
