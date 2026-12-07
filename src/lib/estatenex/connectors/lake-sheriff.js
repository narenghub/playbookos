// ── CONNECTOR A — Lake County Sheriff sales (Tyler CivilView) ─────────────────
//
// DISABLED UNTIL THE ACCESS BASIS IS DOCUMENTED (Directive 002 §4A). The page is public, publishes no
// robots.txt and no terms of use, and the Sheriff disclaims accuracy. None of that is permission for
// automated collection. Until a person records an 'authorized' access review for this source,
// `collect` refuses before making a single request, and the database refuses `collection_enabled`.
// Until then the same records arrive through the manual import (imports.js), using the parsers here.
//
// STABLE IDENTIFIER: the Sheriff # — NOT CivilView's PropertyId. The PropertyId in a detail link was
// observed to change between sessions (2026-12-06 vs 2026-12-07), so it is stored as the link only.
//
// When enabled: one list request, then at most `max_requests_per_run - 2` detail requests at the
// source's rate limit; a complete list run reconciles removals; anything refused stops the run.
'use strict';

const { normalizePin, splitLakeAddress, canonicalAddress } = require('../normalize');
const ingest = require('../ingest');

const BASE = 'https://salesweb.civilview.com';
const LIST = `${BASE}/Sales/SalesSearch?countyId=58`;

const text = (h) => String(h || '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#39;/g, "'")
  .replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

// The results table: [link] | Sheriff # | Sales Date | Plaintiff | Defendant | Address
function parseSalesList(html) {
  const updated = (String(html).match(/last updated:\s*([0-9/]+\s+[0-9:]+\s*[AP]M)/i) || [])[1] || null;
  const tables = String(html).split(/<table/i).slice(1);
  // The RESULTS table, identified by its header cells. The page's search form is also a table and also
  // carries "Sheriff #" and "Sales Date" — as labels — so a text match alone picks the wrong one.
  const results = tables.find((t) => /<th[^>]*>\s*Sheriff #\s*<\/th>/i.test(t) && /<th[^>]*>\s*Sales Date\s*<\/th>/i.test(t));
  if (!results) return { sourceUpdated: updated, rows: [], recognised: false };
  const head = (results.match(/<thead[\s\S]*?<\/thead>/i) || [''])[0];
  const cols = [...head.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)].map((m) => text(m[1]));
  const rows = [];
  for (const tr of results.split(/<tr[\s>]/i).slice(1)) {
    const cells = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1]);
    if (!cols.length || cells.length !== cols.length) continue;
    const link = (cells[0].match(/href="([^"]*SaleDetails\?PropertyId=\d+)"/i) || [])[1] || null;
    const get = (name) => { const i = cols.indexOf(name); return i < 0 ? null : text(cells[i]) || null; };
    const sheriffNumber = get('Sheriff #');
    if (!sheriffNumber) continue;
    rows.push({ sheriffNumber, salesDate: get('Sales Date'), plaintiff: get('Plaintiff'), defendant: get('Defendant'),
      address: get('Address'), detailUrl: link ? new URL(link.replace(/&amp;/g, '&'), BASE).href : null });
  }
  return { sourceUpdated: updated, rows, recognised: true, columns: cols };
}

// The detail page is a label/value table. Parsed generically and by label, so a re-ordered page still
// parses; unknown labels are kept in `other` rather than dropped. NOT yet exercised against the live
// page (the connector is disabled) — the first authorised run will confirm it, and missing fields are
// counted, not invented.
function parseSaleDetail(html) {
  const out = { other: {} };
  for (const tr of String(html).split(/<tr[\s>]/i).slice(1)) {
    const cells = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => text(m[1]));
    if (cells.length < 2) continue;
    const label = cells[0].replace(/:\s*$/, '').toLowerCase();
    const value = cells[1] || null;
    if (/^sheriff ?#/.test(label)) out.sheriffNumber = value;
    else if (/court case|case ?#/.test(label)) out.caseNumber = value;
    else if (/sales? date/.test(label)) out.salesDate = value;
    else if (/^plaintiff$/.test(label)) out.plaintiff = value;
    else if (/^defendant$/.test(label)) out.defendant = value;
    else if (/^address$/.test(label)) out.address = value;
    else if (/parcel|pin/.test(label)) out.pin = value;
    else if (/opening bid|upset|minimum bid/.test(label)) out.openingBid = value;
    else if (/judgment/.test(label)) out.judgmentAmount = value;
    else if (/attorney phone/.test(label)) out.attorneyPhone = value;
    else if (/attorney/.test(label)) out.attorney = value;
    else if (/^status$/.test(label)) out.status = value;
    else out.other[label] = value;
  }
  return out;
}

const money = (v) => { if (v == null) return null; const n = Number(String(v).replace(/[$,\s]/g, '')); return Number.isFinite(n) && n >= 0 ? n : null; };
// "12/8/2026" → a sale at 9:30 AM Chicago time (the Sheriff's published sale time), as an ISO timestamp.
function saleTimestamp(mdY) {
  const m = String(mdY || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  const [, mo, d, y] = m.map(Number);
  // Chicago is UTC-6 in winter, UTC-5 in summer (second Sunday of March to first Sunday of November).
  const dstStart = new Date(Date.UTC(y, 2, 8 + ((7 - new Date(Date.UTC(y, 2, 1)).getUTCDay()) % 7)));
  const dstEnd = new Date(Date.UTC(y, 10, 1 + ((7 - new Date(Date.UTC(y, 10, 1)).getUTCDay()) % 7)));
  const day = new Date(Date.UTC(y, mo - 1, d));
  const offset = day >= dstStart && day < dstEnd ? 5 : 6;
  return new Date(Date.UTC(y, mo - 1, d, 9 + offset, 30)).toISOString();
}
const STATUS = (s) => {
  const v = String(s || '').toLowerCase();
  if (!v) return null;
  if (/cancel/.test(v)) return 'cancelled';
  if (/postpon|adjourn|resched/.test(v)) return 'postponed';
  if (/plaintiff/.test(v) && /sold/.test(v)) return 'sold_to_plaintiff';
  if (/sold/.test(v)) return 'sold';
  if (/open|schedul|active/.test(v)) return 'scheduled';
  return 'unknown';
};

// THE LISTING IDENTITY is Sheriff # + normalised street address. A Sheriff # alone is NOT unique: one
// sale can cover several parcels (observed 2026-12-07 — one condominium-association case listing two units
// under one Sheriff #), and keying on the number alone let the second unit overwrite the first.
function listingId(sheriffNumber, address) {
  const a = splitLakeAddress(address || '');
  return `${String(sheriffNumber).trim()}|${a.street || ''}`;
}

// Ingest one listing (from the live list + detail, or from a manual import row). Shared by both paths.
async function ingestListing(q, { source, runId, by, listing, sourceUrl, observedAt }) {
  const addr = splitLakeAddress(listing.address || '');
  const pin = listing.pin ? normalizePin(listing.pin) : null;
  const address = canonicalAddress({ ...addr, state: addr.state || 'IL' });
  const payload = { ...listing };
  const rec = await ingest.upsertRecord(q, { sourceId: source.id, runId, externalId: listingId(listing.sheriffNumber, listing.address), recordKind: 'auction',
    sourceUrl: sourceUrl || LIST, payload, statusAtSource: listing.status || 'open' });
  const prop = await ingest.resolveProperty(q, { state: 'IL', county: 'Lake', pin, address, municipality: addr.municipality, zip: addr.zip });
  await q('UPDATE estatenex_source_records SET property_id = $2 WHERE id = $1', [rec.record.id, prop.id]);
  if (rec.status === 'new' && prop.created) {
    await ingest.addEvent(q, { propertyId: prop.id, type: 'first_seen', sourceId: source.id, recordId: rec.record.id, runId, by });
  }
  if (rec.status === 'relisted') await ingest.addEvent(q, { propertyId: prop.id, type: 'relisted', sourceId: source.id, recordId: rec.record.id, runId, by });
  const auction = await ingest.upsertAuction(q, { propertyId: prop.id, sourceId: source.id, recordId: rec.record.id,
    saleAuthority: 'sheriff', caseNumber: listing.caseNumber, saleReference: listing.sheriffNumber,
    scheduledFor: saleTimestamp(listing.salesDate), status: STATUS(listing.status) || 'scheduled',
    openingBid: money(listing.openingBid), judgmentAmount: money(listing.judgmentAmount), plaintiff: listing.plaintiff,
    defendant: listing.defendant, attorney: listing.attorney, attorneyPhone: listing.attorneyPhone,
    saleLocation: 'Lake County Courthouse, 301 Washington St, Waukegan IL (per Sheriff)', observedAt }, { runId, by });
  const fact = (field, v) => ingest.recordFact(q, { propertyId: prop.id, sourceId: source.id, recordId: rec.record.id, factClass: 'monetary', field, valueNumeric: v, currency: 'USD', asOf: observedAt ? observedAt.slice(0, 10) : null });
  if (money(listing.openingBid) != null) await fact('opening_bid', money(listing.openingBid));
  if (money(listing.judgmentAmount) != null) await fact('judgment_amount', money(listing.judgmentAmount));
  const missing = ['pin', 'openingBid', 'judgmentAmount', 'caseNumber'].filter((k) => listing[k] == null || listing[k] === '');
  return { record: rec, property: prop, auction, missing, municipalityRecognised: !!addr.municipality };
}

async function collect(q, { source, client, runId, by }) {
  if (!source.collection_enabled || source.access_status !== 'authorized') {
    throw new Error('Lake County Sheriff collection is not authorised: record an access review first (Directive 002 §4A)');
  }
  const list = await client.get(LIST);
  const parsed = parseSalesList(list.text);
  if (!parsed.recognised) throw new Error('the CivilView results table was not recognised — the page changed; stopping without changes');
  const stats = { records_seen: 0, records_new: 0, records_changed: 0, missing_fields: {}, error_count: 0, errors: [] };
  const seen = [];
  let complete = true;
  for (const row of parsed.rows) {
    let detail = {};
    try {
      if (row.detailUrl) detail = parseSaleDetail((await client.get(row.detailUrl)).text);
    } catch (e) {
      if (e.name === 'AccessRefused') throw e;
      if (e.name === 'LimitReached') { complete = false; break; }
      stats.error_count++; stats.errors.push(`${row.sheriffNumber}: ${e.message}`);
    }
    // The LIST row is the identity. A detail page that names a different Sheriff # is not merged — it
    // would attach one sale's facts to another sale's record — it is counted as an error instead.
    if (detail.sheriffNumber && detail.sheriffNumber.replace(/\s/g, '') !== row.sheriffNumber.replace(/\s/g, '')) {
      stats.error_count++; stats.errors.push(`${row.sheriffNumber}: detail page names Sheriff # ${detail.sheriffNumber}; detail not merged`);
      detail = {};
    }
    const listing = { ...row, ...Object.fromEntries(Object.entries(detail).filter(([k, v]) => !['other', 'sheriffNumber'].includes(k) && v != null)), other: detail.other };
    seen.push(listingId(row.sheriffNumber, row.address));   // seen at the source, so never reconciled as removed — even if it cannot be ingested
    if (!listing.address && !listing.pin) {
      stats.error_count++; stats.errors.push(`${row.sheriffNumber}: the source lists no address and no parcel number; not ingested`);
      stats.missing_fields.address = (stats.missing_fields.address || 0) + 1;
      continue;
    }
    const r = await ingestListing(q, { source, runId, by, listing, sourceUrl: row.detailUrl || LIST, observedAt: new Date().toISOString() });
    stats.records_seen++;
    if (r.record.status === 'new') stats.records_new++;
    if (r.record.status === 'changed') stats.records_changed++;
    for (const m of r.missing) stats.missing_fields[m] = (stats.missing_fields[m] || 0) + 1;
  }
  stats.records_removed = complete ? await ingest.reconcileRemoved(q, { sourceId: source.id, runId, recordKind: 'auction', seenExternalIds: seen, by }) : 0;
  stats.source_updated = parsed.sourceUpdated;
  return stats;
}

module.exports = { LIST, listingId, parseSalesList, parseSaleDetail, saleTimestamp, ingestListing, collect, STATUS, money };
