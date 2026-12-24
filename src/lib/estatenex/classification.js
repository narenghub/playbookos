'use strict';
// ── ACQUISITION CLASSIFICATION (Founder Directive 012 §4) ────────────────────
//
// Every property sits in exactly one stage, with the reason it is not further along and the evidence that
// would advance it:
//
//   discovered            a record exists
//   screened              a conservative value exists and some price meets the investment policy;
//                         a known asking price is at or under the policy ceiling
//   verified              + parcel identity confirmed, owner verified from a recorded document, ARV REVIEWED
//   inspection_ready      + verified facts: the property is vacant and inspection access is confirmed
//   acquisition_approved  + inspected renovation scope; title, legal and compliance pass; offer approved by
//                         the founder (an approval to make an offer — never the offer itself)
//   rejected / deferred   with the reason. Rejected: no price can meet the policy, a title conflict, a failed
//                         compliance review, or the listing has gone. Deferred: the asking price is above the
//                         ceiling (watch for a reduction), or the property is occupied.
//
// Sheriff-sale properties (founder approval, 9 Dec 2026) run in their own pipeline, `judicial_sale`, screened on
// the cash basis with harsher assumptions (policy.judicialSaleScreen). They advance as far as `verified` and
// stop there: past that is a bid, and bidding is disabled — every bid needs a verified opening bid, title
// review, an occupancy risk assessment, confirmed auction terms and the founder's individual approval.
//
// The policy is never relaxed here: the ceilings come from policy.js. Owner circumstances are not inputs.

const CASE_FRESH_DAYS = 90;
const STAGES = Object.freeze(['discovered', 'screened', 'verified', 'inspection_ready', 'acquisition_approved', 'rejected_or_deferred']);
const usd = (c) => `$${Math.round(c / 100).toLocaleString('en-US')}`;
const verifiedFact = (d, field, value) => !!(d.access && d.access[field] && d.access[field].verification_status === 'verified'
  && String(d.access[field].value_text).toLowerCase() === value);

function classify(d) {
  const cs = d.capital_screen || {};
  const pol = cs.policy || {};
  // The first-project policy is a FINANCED policy: its $65,000 exposure limit rules out an all-cash flip at any
  // band price. So the qualifying ceiling is the financed one; the cash ceiling is shown, never used to qualify.
  const ceiling = pol.financed_max_offer_cents !== undefined ? pol.financed_max_offer_cents : null;
  const asking = d.listing ? d.listing.asking_price_cents : null;
  const listingStatus = d.listing ? d.listing.listing_status : null;
  const auctionOnly = !d.listing && d.ownership && d.ownership.auction && ['scheduled', 'postponed'].includes(d.ownership.auction.status);
  const hasValue = !!d.policy_inputs;
  const out = (stage, extra) => ({ stage, ceiling_cents: ceiling, asking_price_cents: asking, ...extra });

  // ── rejected ──
  if (d.gates && d.gates.title === 'fail') return out('rejected_or_deferred', { outcome: 'rejected', reason: 'the latest ownership verification is a conflict', evidence_to_advance: ['a resolved ownership chain from a title commitment'] });
  if (d.gates && d.gates.compliance === 'fail') return out('rejected_or_deferred', { outcome: 'rejected', reason: 'the latest compliance review failed', evidence_to_advance: ['a passing compliance review by counsel'] });
  // Directive 013 — stale status never stays actionable. With no live listing, a lead that rests on a cancelled or
  // completed auction, or on a foreclosure case that ended without a sale, is no current opportunity. A dismissal or
  // redemption says nothing about whether the owner would sell; the property needs fresh evidence, not an inference.
  const liveListing = ['active', 'pending'].includes(listingStatus);
  const auctionStatus = d.ownership && d.ownership.auction ? d.ownership.auction.status : null;
  if (!liveListing && ['cancelled', 'sold', 'sold_to_plaintiff'].includes(auctionStatus)) {
    return out('rejected_or_deferred', { outcome: 'deferred', reason: `the auction is ${auctionStatus.replace(/_/g, ' ')} and no live listing is recorded`,
      evidence_to_advance: ['a current listing, a rescheduled sale, or a REO/agency listing with the date checked'] });
  }
  const caseStatus = d.foreclosure_case ? d.foreclosure_case.status : null;
  if (!liveListing && !['scheduled', 'postponed'].includes(auctionStatus) && caseStatus === 'unknown') {
    return out('rejected_or_deferred', { outcome: 'deferred', reason: 'the foreclosure case status is ambiguous (conflicting or unknown docket events)',
      evidence_to_advance: ['a person reads the docket and records the current case status'] });
  }
  // A case that nobody has re-checked for CASE_FRESH_DAYS is not current evidence of anything.
  const day = (x) => new Date(`${new Date(x).toISOString().slice(0, 10)}T00:00:00Z`);
  const seen = d.foreclosure_case && d.foreclosure_case.observed_at ? day(d.foreclosure_case.observed_at) : null;
  const asOf = d.as_of ? day(`${String(d.as_of).slice(0, 10)}T00:00:00Z`) : null;
  if (!liveListing && !['scheduled', 'postponed'].includes(auctionStatus) && caseStatus && seen && asOf && (asOf - seen) / 86400000 > CASE_FRESH_DAYS) {
    return out('rejected_or_deferred', { outcome: 'deferred', reason: `the foreclosure case was last checked ${seen.toISOString().slice(0, 10)}, more than ${CASE_FRESH_DAYS} days ago`,
      evidence_to_advance: ['a fresh docket or recorder check, with the date checked'] });
  }
  if (!liveListing && !['scheduled', 'postponed'].includes(auctionStatus) && ['dismissed', 'reinstated', 'redeemed', 'sold'].includes(caseStatus)) {
    return out('rejected_or_deferred', { outcome: 'deferred', reason: `the foreclosure case is ${caseStatus} and no live listing or scheduled sale is recorded`,
      evidence_to_advance: ['a new filing, a current listing or a scheduled sale, with the date checked'] });
  }
  if (['sold', 'withdrawn', 'expired'].includes(listingStatus)) return out('rejected_or_deferred', { outcome: 'rejected', reason: `the listing is ${listingStatus}`, evidence_to_advance: ['a new active listing'] });
  if (hasValue && ceiling === null) {
    return out('rejected_or_deferred', { outcome: 'rejected', reason: 'no purchase price meets the investment policy at the conservative value',
      evidence_to_advance: ['a reviewed after-repair value or an inspected renovation scope that changes the economics'] });
  }
  // ── deferred ──
  if (asking !== null && ceiling !== null && asking > ceiling) {
    return out('rejected_or_deferred', { outcome: 'deferred', reason: `asking ${usd(asking)} is above the policy ceiling ${usd(ceiling)}`,
      evidence_to_advance: [`a price at or below ${usd(ceiling)} (a reduction, or a negotiated price — an offer needs founder approval)`,
        'or a reviewed after-repair value / inspected scope that raises the ceiling'] });
  }
  if (verifiedFact(d, 'occupancy', 'occupied')) {
    return out('rejected_or_deferred', { outcome: 'deferred', reason: 'occupied — the first project is vacant only', evidence_to_advance: ['verified vacancy'] });
  }
  if (auctionOnly) return judicial(d, out, hasValue);
  // ── progression ──
  if (!hasValue) return out('discovered', { evidence_to_advance: ['comparable sales sufficient for a conservative value'] });
  const verifiedNeeds = [];
  if (d.identity_status !== 'verified') verifiedNeeds.push('parcel identity confirmed against the county record');
  if (!(d.ownership && d.ownership.verified_owner)) verifiedNeeds.push('recorded owner verified from an uploaded deed or title commitment');
  if (!(d.valuation && d.valuation.after_repair && d.valuation.after_repair.status === 'reviewed')) verifiedNeeds.push('comparable sales reviewed by a named person (reviewed ARV)');
  if (asking === null) verifiedNeeds.push('a confirmed asking price (broker or listing source)');
  if (verifiedNeeds.length) return out('screened', { evidence_to_advance: verifiedNeeds });
  const accessNeeds = [];
  if (!verifiedFact(d, 'occupancy', 'vacant')) accessNeeds.push('verified vacancy (broker or listing source)');
  if (!verifiedFact(d, 'inspection_access', 'confirmed')) accessNeeds.push('confirmed inspection access');
  if (accessNeeds.length) return out('verified', { evidence_to_advance: accessNeeds });
  const approvalNeeds = [];
  if (!(d.renovation && d.renovation.basis === 'inspected' && d.renovation.status === 'complete')) approvalNeeds.push('an inspected renovation scope with two itemised contractor quotes');
  for (const g of ['title', 'legal', 'compliance']) if (!(d.gates && d.gates[g] === 'pass')) approvalNeeds.push(`${g} gate: ${d.gates && d.gates.why ? d.gates.why[g] : 'not recorded'}`);
  if (!d.offer_approval) approvalNeeds.push('founder approval to make an offer, at or below the ceiling');
  if (approvalNeeds.length) return out('inspection_ready', { evidence_to_advance: approvalNeeds });
  return out('acquisition_approved', { evidence_to_advance: [] });
}

function judicial(d, out, hasValue) {
  const js = d.judicial_sale_screen;
  const J = require('./policy').JUDICIAL_SALE_POLICY;
  const a = d.ownership.auction;
  const ceiling = js ? js.max_bid_cents : null;
  const res = (stage, extra) => ({ ...out(stage, extra), pipeline: 'judicial_sale', ceiling_cents: ceiling, bidding_enabled: false,
    opening_bid_cents: a.opening_bid_cents ?? null, bid_prerequisites: J.bid_prerequisites });
  if (!hasValue || !js) return res('discovered', { evidence_to_advance: ['comparable sales sufficient for a conservative value'] });
  if (ceiling === null) {
    return res('rejected_or_deferred', { outcome: 'rejected', reason: 'no bid meets the investment policy under the sheriff-sale assumptions',
      evidence_to_advance: ['a reviewed after-repair value that changes the economics'] });
  }
  if (a.opening_bid_cents != null && a.opening_bid_cents > ceiling) {
    return res('rejected_or_deferred', { outcome: 'deferred', reason: `published opening bid ${usd(a.opening_bid_cents)} is above the preliminary maximum bid ${usd(ceiling)}`,
      evidence_to_advance: ['a lower opening bid (a continued sale may re-publish one)', 'or a reviewed after-repair value that raises the maximum bid'] });
  }
  const needs = [];
  if (d.identity_status !== 'verified') needs.push('parcel identity confirmed against the county record');
  if (!(d.ownership && d.ownership.verified_owner)) needs.push('recorded owner verified from an uploaded deed or title commitment');
  if (!(d.valuation && d.valuation.after_repair && d.valuation.after_repair.status === 'reviewed')) needs.push('comparable sales reviewed by a named person (reviewed ARV)');
  if (needs.length) return res('screened', { evidence_to_advance: needs });
  // The furthest a judicial-sale property goes. What remains is the bid, which EstateNex never places.
  return res('verified', { evidence_to_advance: [...J.bid_prerequisites] });
}

module.exports = { CASE_FRESH_DAYS, STAGES, classify };
