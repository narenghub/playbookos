'use strict';
// ── LAKE COUNTY TAX PARCEL INFORMATION (Founder Directive 005 §3, §7) ─────────
//
// The county GIS Division's Tax Parcel Information layer: characteristics, assessed values and the
// last two recorded sales (amount, date, document number) for every Lake County parcel. Covered by
// the Lake County Data Terms of Use (business use, free of charge) — which also say the data is for
// general reference and NOT a basis for financial decisions. So:
//
//   • every fact from it is stored UNVERIFIED, with its source and retrieval time;
//   • an assessed value is an assessed value — never shown as market value;
//   • a recorded sale document number is a DEED REFERENCE, not verified ownership;
//   • a recorded sale with no amount (a non-sale transfer) is never a comparable;
//   • comparables are SELECTED BY RULE and stored with arm's-length status UNKNOWN: the county data
//     does not say whether a sale was arm's length, and a person reviews each one.
//
// Read-only queries through the documented ArcGIS REST API, by PIN or by radius, via politeClient.

const LAYER = 'https://maps.lakecountyil.gov/arcgis/rest/services/GISMapping/WABParcels/MapServer/12';
const PARCEL_FIELDS = ['PIN', 'situs_addr_line_1', 'situs_addr_city', 'prop_class_pardat', 'class_desc_pardat', 'bedroom_count',
  'full_baths', 'half_baths', 'liv_sq_ft', 'improve_year_built', 'condition', 'lot_area_sf', 'neighborhood',
  'assess_total_taxyr', 'assess_total_assyr', 'sale_amt1', 'sale_date1', 'doc_num1', 'sale_amt2', 'sale_date2', 'doc_num2',
  'INSIDE_X', 'INSIDE_Y'];
const COMP_FIELDS = ['PIN', 'situs_addr_line_1', 'situs_addr_city', 'prop_class_pardat', 'bedroom_count', 'full_baths', 'half_baths',
  'liv_sq_ft', 'improve_year_built', 'condition', 'sale_amt1', 'sale_date1', 'doc_num1', 'INSIDE_X', 'INSIDE_Y'];

// Selection rules. Directive 002 §10 / Directive 004 report §5: three comps are a floor, not proof.
const COMP_RULES = Object.freeze({
  radius_miles: 0.5, wider_radius_miles: 1.0, months: 12, size_band: 0.25, min_price: 25000, max_comps: 8,
  note: 'Same property class, closed within 12 months, living area within ±25%, a recorded price of at least $25,000, '
    + 'within 0.5 mile (widened to 1 mile only if fewer than three qualify). Arm\'s-length status unknown until reviewed.',
});

const iso = (ms) => (ms === null || ms === undefined ? null : new Date(ms).toISOString().slice(0, 10));
const isoMinusMonths = (today, months) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - months); return d.toISOString().slice(0, 10); };
function miles(lat1, lon1, lat2, lon2) {
  const R = 3958.8; const r = (x) => (x * Math.PI) / 180;
  const a = Math.sin(r(lat2 - lat1) / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lon2 - lon1) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

async function queryLayer(client, params) {
  const qs = new URLSearchParams({ f: 'json', returnGeometry: 'false', ...params });
  const r = await client.get(`${LAYER}/query?${qs}`);
  if (r.status !== 200) throw new Error(`tax parcel layer answered ${r.status}`);
  const d = JSON.parse(r.text);
  if (d.error) throw new Error(`tax parcel layer error: ${d.error.message || JSON.stringify(d.error)}`);
  return (d.features || []).map((f) => f.attributes);
}

async function fetchParcel(client, pin) {
  if (!/^\d{10}$/.test(String(pin))) throw new TypeError(`not a Lake County PIN: ${pin}`);
  const rows = await queryLayer(client, { where: `PIN='${pin}'`, outFields: PARCEL_FIELDS.join(',') });
  return rows[0] || null;
}

/** Facts from one parcel record, in the fact vocabulary. Nothing is derived beyond unit conversion. */
function parcelFacts(a) {
  const out = [];
  const add = (factClass, field, v, extra = {}) => { if (v !== null && v !== undefined && v !== '') out.push({ factClass, field, ...extra, ...(typeof v === 'number' && factClass !== 'identity' ? { valueNumeric: v } : { valueText: String(v) }) }); };
  add('characteristic', 'property_class', a.class_desc_pardat || a.prop_class_pardat);
  // The county stores 0 where the count was never recorded (most residential sales show 0 bedrooms).
  // A zero is therefore "not recorded", never a fact that the house has no bedrooms.
  add('characteristic', 'bedrooms', a.bedroom_count > 0 ? a.bedroom_count : null);
  add('characteristic', 'full_baths', a.full_baths);
  add('characteristic', 'half_baths', a.half_baths);
  add('characteristic', 'living_sqft', a.liv_sq_ft);
  add('characteristic', 'year_built', a.improve_year_built);
  add('characteristic', 'condition', a.condition);
  add('characteristic', 'lot_sqft', a.lot_area_sf);
  add('characteristic', 'assessment_neighborhood', a.neighborhood);
  if (a.assess_total_taxyr) out.push({ factClass: 'monetary', field: 'assessed_value', valueNumeric: a.assess_total_taxyr, note: 'total assessed value, current tax year — an assessed value, not market value' });
  for (const [amt, date, doc, n] of [[a.sale_amt1, a.sale_date1, a.doc_num1, 1], [a.sale_amt2, a.sale_date2, a.doc_num2, 2]]) {
    if (doc) out.push({ factClass: 'identity', field: `recorded_transfer_${n}_document`, valueText: String(doc), asOf: iso(date),
      note: 'recorded document number of a transfer — a deed reference, not verified ownership' });
    if (amt && amt > 0) out.push({ factClass: 'monetary', field: 'transaction_price', valueNumeric: amt, asOf: iso(date), note: `recorded sale (document ${doc || 'unknown'})` });
    else if (doc) out.push({ factClass: 'status', field: `recorded_transfer_${n}_without_price`, valueText: 'true', asOf: iso(date), note: 'a transfer recorded without a sale amount (for example a non-sale or court transfer)' });
  }
  return out;
}

/** Comparable recorded sales around a subject, selected by COMP_RULES. Pure filtering after the query. */
async function findComparables(client, { subject, lat, lon, today }) {
  if (!today) throw new TypeError('findComparables: today is required');
  const since = isoMinusMonths(today, COMP_RULES.months);
  const sq = Number(subject.liv_sq_ft) || null;
  const base = [`sale_date1 >= date '${since}'`, `sale_amt1 >= ${COMP_RULES.min_price}`, `liv_sq_ft IS NOT NULL`, `PIN <> '${subject.PIN}'`];
  if (subject.prop_class_pardat) base.push(`prop_class_pardat = '${String(subject.prop_class_pardat).replace(/'/g, "''")}'`);
  if (sq) base.push(`liv_sq_ft >= ${Math.floor(sq * (1 - COMP_RULES.size_band))} AND liv_sq_ft <= ${Math.ceil(sq * (1 + COMP_RULES.size_band))}`);
  const ask = (radius) => queryLayer(client, { where: base.join(' AND '), geometry: `${lon},${lat}`, geometryType: 'esriGeometryPoint', inSR: '4326',
    distance: String(radius), units: 'esriSRUnit_StatuteMile', spatialRel: 'esriSpatialRelIntersects', outFields: COMP_FIELDS.join(','),
    orderByFields: 'sale_date1 DESC', resultRecordCount: '25' });
  let radius = COMP_RULES.radius_miles;
  let rows = await ask(radius);
  if (rows.length < 3) { radius = COMP_RULES.wider_radius_miles; rows = await ask(radius); }
  const comps = rows.map((c) => ({ ...c, distance_miles: Math.round(miles(lat, lon, c.INSIDE_Y, c.INSIDE_X) * 100) / 100,
    sale_date: iso(c.sale_date1), bedroom_count: c.bedroom_count > 0 ? c.bedroom_count : null, baths: (Number(c.full_baths) || 0) + 0.5 * (Number(c.half_baths) || 0) }))
    .sort((x, y) => x.distance_miles - y.distance_miles || (y.sale_date < x.sale_date ? -1 : 1))
    .slice(0, COMP_RULES.max_comps);
  return { comps, radius_miles: radius, since, rules: COMP_RULES };
}

/**
 * A PRELIMINARY indication, never a valuation: the median sale price per square foot of the selected
 * comparables times the subject's living area. Returned with its spread so nobody mistakes it for an
 * appraisal. Null when fewer than three comparables or the subject's size is unknown.
 */
function preliminaryIndication(subjectSqft, comps) {
  const ppsf = comps.filter((c) => c.liv_sq_ft > 0).map((c) => c.sale_amt1 / c.liv_sq_ft).sort((a, b) => a - b);
  if (!subjectSqft || ppsf.length < 3) return null;
  const mid = Math.floor(ppsf.length / 2);
  const median = ppsf.length % 2 ? ppsf[mid] : (ppsf[mid - 1] + ppsf[mid]) / 2;
  const round = (v) => Math.round(v / 1000) * 1000;
  return { method: 'median recorded price per living sq ft of selected comparables × subject living area',
    median_price_per_sqft: Math.round(median * 100) / 100, comps_used: ppsf.length,
    indication: round(median * subjectSqft), low: round(ppsf[0] * subjectSqft), high: round(ppsf[ppsf.length - 1] * subjectSqft),
    status: 'preliminary — not an appraisal, not a verified value; no adjustments, condition unknown, arm\'s length unreviewed' };
}

module.exports = { LAYER, PARCEL_FIELDS, COMP_RULES, fetchParcel, parcelFacts, findComparables, preliminaryIndication, miles, queryLayer };
