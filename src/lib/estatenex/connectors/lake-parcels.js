// ── CONNECTOR B — Lake County GIS open-data parcels (official ArcGIS feature service) ──
//
// Access basis (Directive 002 §4B): Lake County, Illinois Data Terms of Use — "The County hereby grants
// any person the right to the data for personal use or business use … free of charge." The same terms
// say the data is for general reference and not a basis for financial decisions; facts from it are
// stored as REFERENCE EVIDENCE (unverified) and the UI says so.
//
// What this layer has: PIN, situs address, taxpayer of record and mailing address, centroid.
// What it does NOT have: assessed values, building characteristics, sales. Those are reported as
// missing from this source, never inferred.
//
// Matching (the only identity this connector can confirm):
//   PIN known      → query by PIN. One parcel whose situs address agrees      → VERIFIED identity
//                                   one parcel whose address disagrees          → CONFLICT (stays provisional)
//                                   none                                        → UNRESOLVED
//   address only   → query by exact situs line + municipality. One parcel        → CANDIDATE (provisional;
//                                   a candidate PIN is recorded, not adopted)
//                    several → CONFLICT · none → UNRESOLVED
// A verified parcel identity is NOT verified ownership, clear title or investment readiness.
'use strict';

const { normalizePin, normalizeStreet } = require('../normalize');
const { recordFact, addEvent, upsertRecord } = require('../ingest');

const LAYER = 'https://services3.arcgis.com/HESxeTbDliKKvec2/arcgis/rest/services/OpenData_ParcelPolygons/FeatureServer/0';
const FIELDS = ['PIN', 'situs_addr_line_1_First', 'situs_addr_city_First', 'situs_addr_zip_legdat_First', 'taxpayer_name',
  'taxpayer_addr_line_1', 'taxpayer_addr_line_2', 'taxpayer_addr_city', 'taxpayer_addr_state', 'taxpayer_addr_zip'];
const NOT_IN_THIS_SOURCE = ['assessed_value', 'building_sqft', 'bedrooms', 'bathrooms', 'year_built', 'property_class'];

const sqlLit = (s) => `'${String(s).replace(/'/g, "''")}'`;

async function layerPublishedAt(client) {
  const r = await client.get(`${LAYER}?f=json`, { accept: 'application/json' });
  const d = JSON.parse(r.text);
  const ms = d.editingInfo && (d.editingInfo.dataLastEditDate || d.editingInfo.lastEditDate);
  return ms ? new Date(ms).toISOString() : null;
}

async function query(client, where) {
  const qs = new URLSearchParams({ where, outFields: FIELDS.join(','), returnGeometry: 'false', returnCentroid: 'true',
    outSR: '4326', resultRecordCount: '10', f: 'json' });
  const r = await client.get(`${LAYER}/query?${qs}`, { accept: 'application/json' });
  if (r.status !== 200) throw new Error(`parcel service returned ${r.status}`);
  const d = JSON.parse(r.text);
  if (d.error) throw new Error(`parcel service error: ${d.error.message || d.error.code}`);
  return (d.features || []).map((f) => ({ ...f.attributes, centroid: f.centroid || null }));
}

const sameStreet = (a, b) => normalizeStreet(a) === normalizeStreet(b);

// Match one property and record everything this source says about it. Returns the outcome.
async function matchProperty(q, { client, source, property, runId, by, publishedAt }) {
  // Read once per run by the caller where possible; one request per property otherwise.
  const published = publishedAt !== undefined ? publishedAt : await layerPublishedAt(client);
  const pin = property.parcel_id ? normalizePin(property.parcel_id) : null;
  const street = property.normalized_address ? property.normalized_address.split(',')[0].trim() : null;
  const town = property.municipality;
  let method; let queried; let hits;
  if (pin) {
    method = 'pin'; queried = pin.pin; hits = await query(client, `PIN = ${sqlLit(pin.pin)}`);
  } else if (street && town) {
    method = 'address'; queried = `${street}, ${town}`;
    hits = await query(client, `situs_addr_line_1_First = ${sqlLit(street)} AND situs_addr_city_First = ${sqlLit(town)}`);
  } else {
    return { outcome: 'unresolved', reason: 'no parcel id, and no street + municipality to search by' };
  }
  const pins = [...new Set(hits.map((h) => String(h.PIN)))];
  let outcome;
  if (!pins.length) outcome = 'unresolved';
  else if (pins.length > 1) outcome = 'conflict';
  else if (method === 'pin') outcome = (!street || sameStreet(street, hits[0].situs_addr_line_1_First)) ? 'verified' : 'conflict';
  else outcome = 'candidate';

  await q(`INSERT INTO estatenex_parcel_matches (property_id, source_id, method, outcome, queried_value, candidate_pins, dataset_published_at, detail, matched_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
  [property.id, source.id, method, outcome, queried, outcome === 'unresolved' ? [] : pins, published,
    JSON.stringify({ situs: hits.map((h) => ({ pin: h.PIN, line: h.situs_addr_line_1_First, city: h.situs_addr_city_First, zip: h.situs_addr_zip_legdat_First })) }), by || null]);

  if (outcome === 'conflict') {
    await addEvent(q, { propertyId: property.id, type: 'parcel_match_conflict', sourceId: source.id, runId, detail: { method, queried, candidate_pins: pins }, by });
    return { outcome, pins };
  }
  if (outcome === 'unresolved') return { outcome, pins };

  const h = hits[0];
  const p = normalizePin(h.PIN);
  const rec = await upsertRecord(q, { sourceId: source.id, runId, externalId: p.pin, recordKind: 'parcel',
    sourceUrl: `${LAYER}/query?where=${encodeURIComponent(`PIN='${p.pin}'`)}&outFields=*&f=html`,
    payload: { ...h, dataset_published_at: published } });
  await q('UPDATE estatenex_source_records SET property_id = $2 WHERE id = $1 AND property_id IS NULL', [rec.record.id, property.id]);
  const asOf = published ? published.slice(0, 10) : null;
  const fact = (field, cls, extra) => recordFact(q, { propertyId: property.id, sourceId: source.id, recordId: rec.record.id, factClass: cls, field, asOf, ...extra });
  await fact(outcome === 'verified' ? 'parcel_id' : 'parcel_id_candidate', 'identity', { valueText: p.display });
  if (h.situs_addr_line_1_First) await fact('situs_address', 'identity', { valueText: [h.situs_addr_line_1_First, h.situs_addr_city_First, h.situs_addr_zip_legdat_First].filter(Boolean).join(', ') });
  if (h.centroid) {
    await fact('latitude', 'characteristic', { valueNumeric: Number(h.centroid.y.toFixed(6)) });
    await fact('longitude', 'characteristic', { valueNumeric: Number(h.centroid.x.toFixed(6)) });
  }
  if (outcome === 'verified') {
    // The TAXPAYER of record, labelled as such. Not the owner, not verified ownership.
    if (h.taxpayer_name) {
      const prior = (await q(`SELECT id FROM estatenex_ownership_records WHERE property_id=$1 AND source_id=$2 AND role='taxpayer_of_record'
                               AND owner_name=$3 LIMIT 1`, [property.id, source.id, h.taxpayer_name])).rows[0];
      if (!prior) {
        await q(`INSERT INTO estatenex_ownership_records (property_id, owner_name, role, mailing_address, source_id, source_record_id)
                 VALUES ($1,$2,'taxpayer_of_record',$3,$4,$5)`,
        [property.id, h.taxpayer_name, [h.taxpayer_addr_line_1, h.taxpayer_addr_line_2, h.taxpayer_addr_city, h.taxpayer_addr_state, h.taxpayer_addr_zip].filter(Boolean).join(', ') || null,
          source.id, rec.record.id]);
      }
    }
    await q(`UPDATE estatenex_properties SET identity_status='verified', identity_source_id=$2, identity_verified_by=$3,
               identity_verified_at=NOW(), parcel_id=$4, parcel_id_display=$5,
               latitude=COALESCE(latitude,$6), longitude=COALESCE(longitude,$7), updated_at=NOW()
             WHERE id=$1 AND identity_status='provisional'`,
    [property.id, source.id, `connector:${source.key}`, p.pin, p.display, h.centroid ? h.centroid.y : null, h.centroid ? h.centroid.x : null]);
    await addEvent(q, { propertyId: property.id, type: 'identity_verified', sourceId: source.id, recordId: rec.record.id, runId, detail: { pin: p.display, method }, by });
  } else {
    await q('UPDATE estatenex_properties SET latitude=COALESCE(latitude,$2), longitude=COALESCE(longitude,$3), updated_at=NOW() WHERE id=$1',
      [property.id, h.centroid ? h.centroid.y : null, h.centroid ? h.centroid.x : null]);
  }
  await addEvent(q, { propertyId: property.id, type: 'parcel_matched', sourceId: source.id, recordId: rec.record.id, runId, detail: { outcome, method, pin: p.display }, by });
  return { outcome, pins, missing_from_source: NOT_IN_THIS_SOURCE };
}

module.exports = { LAYER, FIELDS, NOT_IN_THIS_SOURCE, matchProperty, query, layerPublishedAt };
