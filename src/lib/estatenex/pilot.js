'use strict';
// ── TEN-PROPERTY PILOT & PROPERTY INTELLIGENCE 360 (Founder Directive 005 §6, §7) ─
//
//   researchQueue   ranks the properties in the 45–180 day window by stated rules and picks a pilot.
//                   Time remaining is a scheduling fact, never treated as seller motivation (§7).
//   researchProperty  authorised verification for one property: the Lake County tax-parcel record for
//                   its candidate PIN (characteristics, assessed value, deed references), rule-selected
//                   comparable recorded sales, a preliminary indication, and transparent preliminary
//                   underwriting under stated SCREENING ASSUMPTIONS. Contacts no one.
//   intelligence360 one property, every domain, each item present-with-source or explicitly unavailable.
//   readiness       a checklist that says exactly what stands between the property and an offer.

const early = require('./early-acquisition');
const ingest = require('./ingest');
const tp = require('./connectors/lake-tax-parcels');
const { analyzeOffer } = require('./offer');

// The company's base for local execution (strategy A needs contractor supervision). Chicago Loop.
const BASE = Object.freeze({ label: 'Chicago Loop office', lat: 41.8853, lon: -87.6247 });
// Master Plan screening targets, used ONLY as labelled assumptions — never as property facts.
const SCREENING_ASSUMPTIONS = Object.freeze({
  basis: 'Master Plan proposed screening targets — company assumptions, not property-specific estimates',
  renovation_cents: 3750000, renovation_note: 'midpoint of the $25K–$50K target renovation range',
  contingency_bps: require('./policy').INVESTMENT_POLICY.contingency_bps, // Directive 012 §1: 15%
  holding_months: 4, holding_cost_monthly_cents: 150000,
  financing_cost_cents: 0, financing_note: 'cash purchase assumed; no lender terms exist',
  acquisition_closing_cents: 300000, resale_cost_bps: 700, min_profit_cents: 3000000, min_profit_note: 'Master Plan minimum projected flip profit',
});
const { assessorImpliedValue } = require('./assessment');
const ILLINOIS_ASSESSMENT_LEVEL = 1 / 3;   // 35 ILCS 200/9-145: non-farm property assessed at 33⅓% of fair cash value

async function researchQueue(q, { today, size = 10 }) {
  const all = await early.timelines(q, { today });
  const inWindow = all.filter(({ timeline }) => timeline.in_target_window);
  const ids = inWindow.map(({ row }) => row.property_id);
  const props = ids.length ? (await q(`SELECT p.id, p.normalized_address, p.municipality, p.latitude, p.longitude,
      (SELECT m.outcome FROM estatenex_parcel_matches m WHERE m.property_id = p.id ORDER BY m.id DESC LIMIT 1) AS match_outcome,
      (SELECT m.candidate_pins FROM estatenex_parcel_matches m WHERE m.property_id = p.id ORDER BY m.id DESC LIMIT 1) AS candidate_pins
      FROM estatenex_properties p WHERE p.id = ANY($1)`, [ids])).rows : [];
  const byId = Object.fromEntries(props.map((p) => [String(p.id), p]));
  const ranked = inWindow.map(({ row, timeline }) => {
    const p = byId[String(row.property_id)] || {};
    const pins = p.candidate_pins || [];
    const evidence = p.match_outcome === 'verified' ? 3 : p.match_outcome === 'candidate' && pins.length === 1 ? 2 : p.match_outcome === 'conflict' ? 1 : 0;
    const dist = p.latitude ? tp.miles(BASE.lat, BASE.lon, Number(p.latitude), Number(p.longitude)) : null;
    return { property_id: row.property_id, address: row.normalized_address, municipality: p.municipality, days_to_sale: timeline.days_to_sale,
      sale_date: timeline.dates.find((d) => d.key === 'sale_date')?.date || null, match_outcome: p.match_outcome || 'never_matched',
      candidate_pin: pins.length === 1 ? pins[0] : null, evidence_rank: evidence,
      miles_from_base: dist === null ? null : Math.round(dist * 10) / 10 };
  }).sort((a, b) => b.evidence_rank - a.evidence_rank || (a.miles_from_base ?? 1e9) - (b.miles_from_base ?? 1e9) || (b.days_to_sale - a.days_to_sale));
  const eligible = ranked.filter((r) => r.candidate_pin);
  const pilot = eligible.slice(0, size).map((r) => r.property_id);
  return {
    today, window: '45–180 days to the scheduled sale (internal target)', in_window: ranked.length,
    rules: ['Only properties with a single candidate parcel can be researched against parcel records; conflicts and unresolved matches first need a person.',
      `Then nearest to the ${BASE.label} (local renovation needs supervision), then more time before the sale.`,
      'Time remaining is a scheduling fact, not evidence that an owner wants to sell.'],
    queue: ranked.map((r) => ({ ...r, pilot: pilot.includes(r.property_id) })), pilot_ids: pilot,
  };
}

const sameStreet = (a, b) => String(a || '').toUpperCase().replace(/\s+/g, ' ').trim() === String(b || '').toUpperCase().replace(/\s+/g, ' ').trim();

async function researchProperty(q, { client, propertyId, pin, today, by, runId }) {
  const source = await ingest.getSource(q, 'il_lake_tax_parcel_info');
  if (!source.collection_enabled) throw new Error('il_lake_tax_parcel_info is not enabled — record its access review first');
  const prop = (await q(`SELECT id, normalized_address, latitude, longitude FROM estatenex_properties WHERE id=$1`, [propertyId])).rows[0];
  if (!prop) throw new Error(`no property ${propertyId}`);
  const out = { property_id: propertyId, pin, steps: [] };
  const parcel = await tp.fetchParcel(client, pin);
  if (!parcel) { out.steps.push({ step: 'tax_parcel_record', result: 'not found' }); return out; }
  const street = String(prop.normalized_address || '').split(',')[0];
  const agrees = sameStreet(parcel.situs_addr_line_1, street);
  out.steps.push({ step: 'tax_parcel_record', result: 'found', address_agrees: agrees, situs: parcel.situs_addr_line_1 });
  const up = await ingest.upsertRecord(q, { sourceId: source.id, runId, recordKind: 'assessment', externalId: pin,
    sourceUrl: `${tp.LAYER}/query?where=PIN%3D%27${pin}%27&outFields=*&f=json`, payload: parcel });
  const rec = { recordId: up.record.id };
  // Facts only when the parcel's own situs address agrees with the property: otherwise nothing is attached.
  if (!agrees) { out.steps.push({ step: 'facts', result: 'not attached — parcel situs does not match the property address' }); return out; }
  await q(`UPDATE estatenex_source_records SET property_id = $2 WHERE id = $1 AND property_id IS NULL`, [rec.recordId, propertyId]);
  let nFacts = 0;
  for (const f of tp.parcelFacts(parcel)) {
    await ingest.recordFact(q, { propertyId, sourceId: source.id, recordId: rec.recordId, factClass: f.factClass, field: f.field,
      valueText: f.valueText, valueNumeric: f.valueNumeric, asOf: f.asOf, note: f.note, currency: f.factClass === 'monetary' ? 'USD' : null });
    nFacts++;
  }
  out.steps.push({ step: 'facts', result: `${nFacts} facts recorded (unverified)` });

  const lat = Number(prop.latitude) || parcel.INSIDE_Y; const lon = Number(prop.longitude) || parcel.INSIDE_X;
  const found = await tp.findComparables(client, { subject: parcel, lat, lon, today });
  const compIds = [];
  for (const c of found.comps) {
    const exists = (await q(`SELECT id FROM estatenex_comparable_sales WHERE subject_property_id=$1 AND comp_address=$2 AND sale_date=$3`,
      [propertyId, `${c.situs_addr_line_1}, ${c.situs_addr_city || ''}`.trim(), c.sale_date])).rows[0];
    if (exists) { compIds.push(exists.id); continue; }
    const id = (await q(`INSERT INTO estatenex_comparable_sales (subject_property_id, comp_address, sale_date, transaction_price, distance_miles,
        living_sqft, bedrooms, bathrooms, condition_note, arms_length, included, adjustments, selected_by, source_id, source_record_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NULL,TRUE,$10,$11,$12,NULL) RETURNING id`,
      [propertyId, `${c.situs_addr_line_1}, ${c.situs_addr_city || ''}`.trim(), c.sale_date, c.sale_amt1, c.distance_miles,
        c.liv_sq_ft ? Math.round(c.liv_sq_ft) : null, c.bedroom_count ?? null, c.baths || null, c.condition || null,
        JSON.stringify({ recorded_document: c.doc_num1, pin: c.PIN, year_built: c.improve_year_built || null, property_class: c.prop_class_pardat || null, selection: found.rules.note }), by, source.id])).rows[0].id;
    compIds.push(id);
  }
  out.steps.push({ step: 'comparables', result: `${found.comps.length} selected within ${found.radius_miles} mi since ${found.since}` });

  const ind = tp.preliminaryIndication(parcel.liv_sq_ft, found.comps);
  if (ind) {
    const have = (await q(`SELECT id FROM estatenex_valuations WHERE property_id=$1 AND valuation_type='automated_estimate' AND as_of=$2 AND amount=$3`, [propertyId, today, ind.indication])).rows[0];
    if (!have) await q(`INSERT INTO estatenex_valuations (property_id, valuation_type, amount, as_of, method, confidence, comparable_ids, prepared_by, source_id)
        VALUES ($1,'automated_estimate',$2,$3,$4,'low',$5,$6,$7)`, [propertyId, ind.indication, today, `${ind.method}; range ${ind.low}–${ind.high}; ${ind.status}`, compIds, by, source.id]);
  }
  out.indication = ind;
  out.steps.push({ step: 'preliminary_indication', result: ind ? `$${ind.indication.toLocaleString('en-US')} (range $${ind.low.toLocaleString('en-US')}–$${ind.high.toLocaleString('en-US')})` : 'not possible — fewer than three comparables or size unknown' });

  // Preliminary underwriting: every input labelled. Seller obligations are UNKNOWN (null), never zero.
  const implied = assessorImpliedValue({ state: 'IL', county: 'Lake', propertyClass: parcel.class_desc_pardat || parcel.prop_class_pardat,
    value: parcel.assess_total_taxyr, valueKind: 'assessed' });
  const assessorImplied = implied.value;
  const S = SCREENING_ASSUMPTIONS;
  const inputs = {
    strategy: 'fix_and_flip',
    ...(ind ? { arv: { cents: ind.indication * 100, basis: 'preliminary', source: `comparable-sales indication (${ind.comps_used} recorded sales, unadjusted)` } } : {}),
    ...(assessorImplied ? { as_is_value: { cents: assessorImplied * 100, basis: 'preliminary', source: `${implied.label}: ${implied.basis}` } } : {}),
    renovation: { cents: S.renovation_cents, basis: 'estimate', source: S.renovation_note },
    contingency_bps: S.contingency_bps, holding_months: S.holding_months, holding_cost_monthly_cents: S.holding_cost_monthly_cents,
    financing_cost_cents: S.financing_cost_cents, acquisition_closing_cents: S.acquisition_closing_cents, resale_cost_bps: S.resale_cost_bps,
    min_profit_cents: S.min_profit_cents, seller: null,
  };
  const analysis = analyzeOffer(inputs);
  const saved = (await q(`INSERT INTO estatenex_offer_analyses (property_id, engine_version, inputs, result, status, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [propertyId, analysis.engine_version, JSON.stringify({ ...inputs, assumptions_basis: S.basis }), JSON.stringify(analysis), analysis.status, by])).rows[0];
  out.analysis = { id: saved.id, status: analysis.status, mao_cents: analysis.result ? analysis.result.maximum_allowable_offer_cents : null, missing: analysis.missing, not_approvable: analysis.not_approvable };
  out.steps.push({ step: 'preliminary_underwriting', result: analysis.status });
  return out;
}

// ── PROPERTY INTELLIGENCE 360 ────────────────────────────────────────────────
const UNAVAILABLE = (why) => ({ status: 'unavailable', why });
async function intelligence360(q, propertyId, { today }) {
  const one = async (sql, p) => (await q(sql, p)).rows[0];
  const all = async (sql, p) => (await q(sql, p)).rows;
  const p = await one(`SELECT * FROM estatenex_properties WHERE id=$1`, [propertyId]);
  if (!p) return null;
  const facts = await all(`SELECT f.field, f.fact_class, f.value_text, f.value_numeric, f.as_of, f.note, f.verification_status, f.observed_at, s.name AS source
      FROM estatenex_property_facts f JOIN estatenex_sources s ON s.id = f.source_id WHERE f.property_id=$1 AND f.verification_status <> 'superseded' ORDER BY f.field`, [propertyId]);
  const fact = (field) => facts.find((f) => f.field === field);
  const val = (f) => (f ? { value: f.value_numeric !== null ? Number(f.value_numeric) : f.value_text, as_of: f.as_of, source: f.source, verification: f.verification_status, observed_at: f.observed_at, note: f.note } : null);
  const match = await one(`SELECT outcome, method, candidate_pins, matched_at FROM estatenex_parcel_matches WHERE property_id=$1 ORDER BY id DESC LIMIT 1`, [propertyId]);
  const owners = await all(`SELECT role, owner_name, instrument_ref, verification_status, verified_at FROM estatenex_ownership_records WHERE property_id=$1 ORDER BY role`, [propertyId]);
  const auction = await one(`SELECT plaintiff, plaintiff_attorney, attorney_phone, judgment_amount, opening_bid, scheduled_for, auction_status FROM estatenex_auctions WHERE property_id=$1 ORDER BY updated_at DESC LIMIT 1`, [propertyId]);
  const liens = await all(`SELECT lien_type, holder_name, recorded_amount, verified_payoff_amount, verified_payoff_as_of FROM estatenex_liens WHERE property_id=$1`, [propertyId]);
  const comps = await all(`SELECT comp_address, sale_date, transaction_price, distance_miles, living_sqft, bedrooms, bathrooms, arms_length, adjustments->>'recorded_document' AS document
      FROM estatenex_comparable_sales WHERE subject_property_id=$1 AND included ORDER BY distance_miles NULLS LAST`, [propertyId]);
  const valuations = await all(`SELECT valuation_type, amount, as_of, method, confidence, verified FROM estatenex_valuations WHERE property_id=$1 ORDER BY id DESC`, [propertyId]);
  const analysis = await one(`SELECT id, status, result, inputs, created_at FROM estatenex_offer_analyses WHERE property_id=$1 ORDER BY id DESC LIMIT 1`, [propertyId]);
  const contactCount = await one(`SELECT COUNT(*)::int n FROM estatenex_ownership_records o JOIN estatenex_contacts c ON c.party_id = o.party_id WHERE o.property_id=$1`, [propertyId]);
  const records = await all(`SELECT s.name AS source, r.record_kind, r.external_id, r.first_seen_at, r.last_seen_at, r.source_url FROM estatenex_source_records r JOIN estatenex_sources s ON s.id=r.source_id WHERE r.property_id=$1 ORDER BY r.last_seen_at DESC`, [propertyId]);
  const timelineRow = (await q(`${early.TIMELINE_INPUTS_SQL.replace('ORDER BY p.id', '')} AND p.id = $1`, [propertyId])).rows[0];
  const timeline = timelineRow ? early.timelineFor(timelineRow, today) : null;
  const recordedOwner = owners.find((o) => o.role === 'recorded_owner' && o.verification_status === 'verified');
  const deeds = facts.filter((f) => /^recorded_transfer_\d_document$/.test(f.field)).map(val);
  const r = analysis && analysis.result ? analysis.result : null;

  const sections = {
    identity: { address: p.normalized_address, county: p.county, state: p.state, identity_status: p.identity_status, parcel_id: p.parcel_id || null,
      parcel_match: match ? { outcome: match.outcome, candidate_pins: match.candidate_pins, method: match.method, at: match.matched_at } : UNAVAILABLE('not matched to a parcel yet') },
    characteristics: ['property_class', 'bedrooms', 'full_baths', 'half_baths', 'living_sqft', 'year_built', 'condition', 'lot_sqft']
      .reduce((o, k) => ({ ...o, [k]: val(fact(k)) || UNAVAILABLE('not in any collected source') }), {}),
    legal_ownership: recordedOwner ? { verified_owner: recordedOwner.owner_name, deed: recordedOwner.instrument_ref, verified_at: recordedOwner.verified_at }
      : UNAVAILABLE('no recorded owner verified against a deed — no authorised deed source is connected; a taxpayer of record is not the owner'),
    ownership_roles: owners.map((o) => ({ role: o.role, name: o.owner_name, verification: o.verification_status })),
    recorded_deed_references: deeds.length ? deeds : UNAVAILABLE('no recorded transfer document found'),
    authorized_contacts: { count: contactCount.n, note: 'Contact values are only in the restricted contact module.' },
    mortgage_lender_servicer: liens.find((l) => l.lien_type === 'mortgage') ? liens.filter((l) => l.lien_type === 'mortgage')
      : UNAVAILABLE(auction && auction.plaintiff ? `not verified; the foreclosure plaintiff as published is ${auction.plaintiff} — a plaintiff is not necessarily the lender or servicer` : 'no recorder source is connected'),
    foreclosure_attorney: auction && auction.plaintiff_attorney ? { name: auction.plaintiff_attorney, phone: auction.attorney_phone, source: 'sheriff sale listing (as published)' } : UNAVAILABLE('not published in any collected listing'),
    recorded_liens: liens.length ? liens : UNAVAILABLE('no recorder source is connected'),
    tax_obligations: { assessed_value: val(fact('assessed_value')) || UNAVAILABLE('not collected'), delinquent_taxes: UNAVAILABLE('the Lake delinquent list is restricted to tax-sale use; no authorised source') },
    foreclosure_timeline: timeline || UNAVAILABLE('no foreclosure record'),
    comparable_sales: comps.length ? { count: comps.length, comps, note: 'Recorded sales selected by rule; arm\'s-length status unreviewed; no adjustments.' } : UNAVAILABLE('no comparables selected'),
    as_is_valuation: UNAVAILABLE('no inspection or appraisal; the assessor-implied value is an assessment, not a market value'),
    after_repair_valuation: valuations.find((v) => v.valuation_type === 'arv' && v.verified) || UNAVAILABLE(valuations.length ? 'only a preliminary comparable-sales indication exists — not a verified ARV' : 'no valuation'),
    preliminary_indication: valuations.find((v) => v.valuation_type === 'automated_estimate') || UNAVAILABLE('fewer than three comparables'),
    renovation_estimate: UNAVAILABLE('no inspection or contractor quote; underwriting uses the Master Plan screening assumption, labelled as such'),
    maximum_allowable_offer: r && r.result ? { cents: r.result.maximum_allowable_offer_cents, status: analysis.status, analysis_id: analysis.id, basis: 'preliminary — screening assumptions and an unadjusted comps indication' } : UNAVAILABLE('no analysis'),
    estimated_seller_proceeds: r && r.result && r.result.seller && r.result.seller.status !== 'unavailable' ? r.result.seller : UNAVAILABLE('seller obligations not verified'),
    projected_profitability: r && r.result ? { projected_profit_cents: r.result.projected_company_profit_cents, roi_bps: r.result.projected_roi_bps, status: analysis.status } : UNAVAILABLE('no analysis'),
    evidence_and_freshness: records,
  };
  return { property_id: propertyId, as_of: today, sections, readiness: readinessFrom(sections, comps, analysis) };
}

function readinessFrom(s, comps, analysis) {
  const has = (x) => x && x.status !== 'unavailable';
  const checks = [
    ['Parcel identity', s.identity.identity_status === 'verified' ? 'done' : s.identity.parcel_match && s.identity.parcel_match.outcome === 'candidate' ? 'partial' : 'missing', 'verified PIN (a PIN from the sale listing, or a person confirming the candidate)'],
    ['Legal owner verified against the deed', has(s.legal_ownership) ? 'done' : 'missing', 'an authorised deed source or a title search'],
    ['Property characteristics', has(s.characteristics.living_sqft) ? 'partial' : 'missing', 'county record (unverified) — an inspection confirms'],
    ['Foreclosure case and its dates', s.foreclosure_timeline && s.foreclosure_timeline.gaps && s.foreclosure_timeline.gaps.length === 0 ? 'done' : 'missing', 'court case filing, service and judgment dates'],
    ['Comparable sales (three or more)', comps.length >= 3 ? 'partial' : 'missing', 'reviewed for arm\'s length and adjusted'],
    ['After-repair value', has(s.after_repair_valuation) ? 'done' : 'missing', 'verified ARV (broker opinion or appraisal with reviewed comps)'],
    ['Renovation estimate', 'missing', 'inspection and contractor quote'],
    ['Seller obligations (payoff, liens, taxes)', has(s.estimated_seller_proceeds) ? 'done' : 'missing', 'payoff statement or title commitment'],
    ['Compliance review with counsel', 'missing', 'Illinois counsel review (Mortgage Rescue Fraud Act applicability)'],
  ];
  const missing = checks.filter((c) => c[1] === 'missing');
  const status = missing.some((c) => /Legal owner|Parcel identity/.test(c[0])) ? 'research_required'
    : missing.length ? 'underwriting_incomplete' : 'ready_for_offer_review';
  return { status, checks: checks.map(([item, state, needs]) => ({ item, state, needs })), analysis_status: analysis ? analysis.status : null,
    note: 'Readiness for an offer REVIEW by a person. Nothing here authorises contact or an offer.' };
}

module.exports = { researchQueue, researchProperty, intelligence360, SCREENING_ASSUMPTIONS, BASE, ILLINOIS_ASSESSMENT_LEVEL };
