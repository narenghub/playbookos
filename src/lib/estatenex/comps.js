'use strict';
// Manual comparable-sale intake: recorded sales a person read from an authorised public record (for
// example the county assessor's sale history), entered with their evidence. Each row keeps its source,
// its state validity code and its adjustments, and stays 'unverified' — county qualification alone does
// not make a sale a suitable comparable, and nothing here sets or approves an ARV.
const ingest = require('./ingest');

const ALLOWED_ACCESS = ['authorized', 'manual_only'];
const MAX_AGE_DAYS = 36 * 31;
const MAX_ROWS = 25;

function chicagoToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
}

function validateComp(c, today) {
  const errs = [];
  const s = (v) => (v == null ? '' : String(v).trim());
  const address = s(c.address);
  if (!address || address.length > 200) errs.push('address is required (≤200 characters)');
  const saleDate = s(c.sale_date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(saleDate) || Number.isNaN(Date.parse(`${saleDate}T00:00:00Z`))) errs.push('sale_date must be YYYY-MM-DD');
  else {
    if (saleDate > today) errs.push('sale_date is in the future');
    const ageDays = (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${saleDate}T00:00:00Z`)) / 86400000;
    if (ageDays > MAX_AGE_DAYS) errs.push('sale_date is older than 36 months');
  }
  const price = Number(c.price);
  if (!Number.isFinite(price) || price <= 0) errs.push('price must be a recorded sale price above zero');
  const num = (k, { int = false } = {}) => {
    if (c[k] == null || c[k] === '') return null;
    const v = Number(c[k]);
    if (!Number.isFinite(v) || v < 0 || (int && !Number.isInteger(v))) { errs.push(`${k} must be a non-negative ${int ? 'integer' : 'number'}`); return null; }
    return v;
  };
  const distance = num('distance_miles');
  const sqft = num('living_sqft', { int: true });
  if (sqft === 0) errs.push('living_sqft must be above zero');
  const beds = num('bedrooms');
  const baths = num('bathrooms');
  const validity = s(c.validity_code);
  if (!validity) errs.push('validity_code is required (the recorded state validity code, e.g. "Q – QUALIFIED")');
  if (typeof c.arms_length !== 'boolean') errs.push('arms_length must be true or false (the reviewer\'s judgment, not the county code)');
  const evidence = s(c.evidence_url);
  if (!/^https:\/\/[^\s]+$/.test(evidence)) errs.push('evidence_url must be the https page the sale was read from');
  const included = c.included !== false;
  const exclusion = s(c.exclusion_reason);
  if (!included && !exclusion) errs.push('an excluded comparable needs an exclusion_reason');
  const adj = c.adjustments == null ? {} : c.adjustments;
  if (typeof adj !== 'object' || Array.isArray(adj)) errs.push('adjustments must be an object');
  else for (const [k, v] of Object.entries(adj)) if (!Number.isFinite(Number(v))) errs.push(`adjustment ${k} must be a number of dollars`);
  return {
    errs,
    row: {
      address, saleDate, price, distance, sqft, beds, baths, included, exclusion: exclusion || null,
      condition: s(c.condition_note) || null, armsLength: c.arms_length,
      adjustments: { ...(typeof adj === 'object' && !Array.isArray(adj) ? adj : {}), _evidence: { validity_code: validity, evidence_url: evidence, method: s(c.adjustment_method) || null } },
    },
  };
}

/**
 * Record manual comparable sales for one subject property. All-or-nothing: any invalid row rejects the
 * batch. Re-entering the same address and sale date for the subject is skipped, not duplicated.
 */
async function addManualComps(q, { propertyId, sourceKey, comps, selectedBy, today = chicagoToday() }) {
  if (!Array.isArray(comps) || !comps.length) throw new Error('comps must be a non-empty list');
  if (comps.length > MAX_ROWS) throw new Error(`at most ${MAX_ROWS} comparables per request`);
  const source = await ingest.getSource(q, sourceKey);
  if (!ALLOWED_ACCESS.includes(source.access_status)) throw new Error(`source ${sourceKey} is ${source.access_status}: comparables are recorded only from an authorised or manual-only source`);
  const subject = (await q('SELECT id, merged_into_id FROM estatenex_properties WHERE id = $1', [propertyId])).rows[0];
  if (!subject) throw Object.assign(new Error('property not found'), { status: 404 });
  if (subject.merged_into_id) throw new Error(`property ${propertyId} was merged into ${subject.merged_into_id}; record comparables on that record`);
  const checked = comps.map((c, i) => ({ i, ...validateComp(c || {}, today) }));
  const errors = checked.filter((r) => r.errs.length).map((r) => ({ row: r.i + 1, errors: r.errs }));
  if (errors.length) return { recorded: 0, skipped: 0, errors };
  let recorded = 0; let skipped = 0; const ids = [];
  for (const { row } of checked) {
    const dup = (await q(`SELECT id FROM estatenex_comparable_sales WHERE subject_property_id=$1 AND lower(comp_address)=lower($2) AND sale_date=$3`,
      [propertyId, row.address, row.saleDate])).rows[0];
    if (dup) { skipped++; ids.push(dup.id); continue; }
    const r = (await q(`INSERT INTO estatenex_comparable_sales (subject_property_id, comp_address, sale_date, transaction_price, distance_miles,
        living_sqft, bedrooms, bathrooms, condition_note, arms_length, included, exclusion_reason, adjustments, selected_by, source_id, verification_status)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'unverified') RETURNING id`,
    [propertyId, row.address, row.saleDate, row.price, row.distance, row.sqft, row.beds, row.baths, row.condition, row.armsLength,
      row.included, row.included ? null : row.exclusion, JSON.stringify(row.adjustments), selectedBy, source.id])).rows[0];
    ids.push(r.id); recorded++;
  }
  return { recorded, skipped, errors: [], ids, verification_status: 'unverified' };
}

module.exports = { addManualComps, validateComp, ALLOWED_ACCESS, MAX_ROWS };
