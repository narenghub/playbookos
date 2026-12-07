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

module.exports = { parseCsv, validateAuctionCsv, importAuctionCsv, importExternalReport, REQUIRED, OPTIONAL, chicagoTimestamp };
