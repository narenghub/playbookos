'use strict';
// ── JURISDICTION COMPLIANCE GATES (Founder Directive 004 §14) ─────────────────
//
// Deterministic rules that BLOCK or REQUIRE COUNSEL. They encode what the cited statutes say on their
// face; they are not legal advice and they do not replace the attorney review the directive requires.
// A 'requires_counsel' finding is cleared only by a compliance review that records counsel's reference
// (enforced in the database: estatenex_compliance_reviews and the deal trigger).
//
// Illinois sources read for these rules (ilga.gov):
//   765 ILCS 940/5   "distressed property": 1–6 family residential, in foreclosure, at risk of loss for
//                    unpaid taxes, or with a loan more than 30 days delinquent. A "distressed property
//                    conveyance" lets the owner stay and promises reconveyance or a repurchase option.
//   765 ILCS 940/50  a distressed property purchaser must not represent itself as an advisor or as
//                    acting for the owner, or offer to "save the house" or "buy time".
//   225 ILCS 454/1-10  assigning real estate contracts for compensation on 2+ occasions in any
//                    12-month period is brokerage requiring a licence.

const RULES_VERSION = 'compliance.il.2026-12-07';
const BLOCKED_STRUCTURES = Object.freeze(['leaseback', 'repurchase_option', 'reconveyance']);
const SUPPORTED_JURISDICTIONS = Object.freeze(['IL']);

const ALTERNATIVES_NOTICE = 'You are not obligated to sell to us. You may also list your property with a licensed '
  + 'broker, ask your lender about reinstatement, a loan modification or other options, or speak with a '
  + 'HUD-approved housing counseling agency (free). We cannot guarantee any outcome in a foreclosure.';

const PROHIBITED_PHRASES = Object.freeze([
  { re: /\bsave\s+(?:your|the|their)\s+(?:house|home)\b/i, why: '765 ILCS 940/50: "save the house" and similar language' },
  { re: /\bbuy(?:ing)?\s+(?:you\s+)?(?:some\s+)?time\b/i, why: '765 ILCS 940/50: "buy time" and similar language' },
  { re: /\b(?:stop|halt|prevent|avoid)\w*\s+(?:the\s+|your\s+)?foreclosure\b/i, why: 'foreclosure prevention claim (Directive 004 §7, §14)' },
  { re: /\bguarantee(?:d|s)?\b/i, why: 'guarantee language (Directive 004 §7, §14)' },
  { re: /\b(?:advis[oe]r|consultant|on\s+your\s+behalf|represent(?:ing)?\s+you)\b/i, why: '765 ILCS 940/50: representing the purchaser as an advisor or as acting for the owner' },
  { re: /\b(?:act\s+now|last\s+chance|limited\s+time|before\s+it'?s\s+too\s+late|urgent(?:ly)?|immediately)\b/i, why: 'false urgency (Directive 004 §14)' },
  { re: /\brescue\b/i, why: 'presenting EstateNex as a foreclosure rescue service (Directive 004 §7)' },
]);

/**
 * @param {object} ctx
 *   jurisdiction, units (int|null), distress: { in_foreclosure, tax_sale_risk, loan_30_days_delinquent } (true/false/null),
 *   strategy, structure ('purchase'|'short_sale'|…), channels (['mail','phone','sms','email']),
 *   licensed_broker (bool), assignments_last_12_months (int|null)
 */
function evaluate(ctx) {
  const findings = [];
  const add = (code, severity, basis, message) => findings.push({ code, severity, basis, message });
  const j = ctx.jurisdiction;
  if (!SUPPORTED_JURISDICTIONS.includes(j)) {
    add('JURISDICTION_NOT_REVIEWED', 'block', 'Directive 004 §14; Master Plan §24', `No jurisdiction-specific legal review is recorded for ${j || '(unknown)'}; no outreach or offers there.`);
    return summarize(findings);
  }
  const d = ctx.distress || {};
  const residential1to6 = ctx.units === null || ctx.units === undefined ? null : ctx.units >= 1 && ctx.units <= 6;
  const signals = [d.in_foreclosure, d.tax_sale_risk, d.loan_30_days_delinquent];
  const distressed = signals.some((s) => s === true);
  if (BLOCKED_STRUCTURES.includes(ctx.structure)) {
    add('MRFA_CONVEYANCE_STRUCTURE', 'block', '765 ILCS 940/5, 940/50',
      'Lease-back, repurchase-option and reconveyance arrangements with an owner of distressed property are distressed property conveyances. EstateNex does not support them.');
  }
  if (distressed && residential1to6 !== false) {
    add('MRFA_DISTRESSED_PROPERTY', 'requires_counsel', '765 ILCS 940/5',
      `The property ${residential1to6 === null ? 'may be' : 'is'} "distressed property" under the Mortgage Rescue Fraud Act. Counsel must review the transaction structure, disclosures and communications before outreach or an offer.`);
  } else if (signals.every((s) => s === null || s === undefined)) {
    add('DISTRESS_STATUS_UNKNOWN', 'requires_counsel', '765 ILCS 940/5',
      'Whether the property is in foreclosure, at risk of tax loss or more than 30 days delinquent is unknown; treat it as possibly distressed until established.');
  }
  if (residential1to6 === null) add('UNIT_COUNT_UNKNOWN', 'info', '765 ILCS 940/5', 'The legal unit count is unknown; the Act covers 1–6 unit residential property.');
  if (ctx.strategy === 'wholesale') {
    if (!ctx.licensed_broker && (ctx.assignments_last_12_months ?? 0) >= 1) {
      add('RELA_ASSIGNMENT_LICENCE', 'block', '225 ILCS 454/1-10',
        'A second contract assignment within 12 months requires an Illinois broker licence.');
    } else {
      add('RELA_ASSIGNMENT_REVIEW', 'requires_counsel', '225 ILCS 454/1-10',
        'Contract assignment in Illinois is regulated brokerage after one occasion in 12 months; counsel confirms the structure and disclosures.');
    }
  }
  const ch = ctx.channels || [];
  if (ch.includes('phone') || ch.includes('sms')) {
    add('TELEPHONE_OUTREACH', 'requires_counsel', 'Federal TCPA and Do-Not-Call rules; Directive 004 §14',
      'Telephone and text outreach needs a do-not-call check and a consent review before any contact.');
  }
  return summarize(findings);
}
function summarize(findings) {
  const blocked = findings.some((f) => f.severity === 'block');
  const counsel = findings.some((f) => f.severity === 'requires_counsel');
  return { rules_version: RULES_VERSION, findings,
    result: blocked ? 'blocked' : counsel ? 'requires_counsel' : 'clear',
    note: 'Encodes statutory text; not legal advice. Binding actions still require authorised human approval.' };
}

/** Check a drafted seller communication or proposal. It must avoid prohibited language and carry the alternatives notice. */
function lintDraft(text, { kind = 'seller_proposal' } = {}) {
  const t = String(text || '');
  const issues = [];
  // The mandatory notice itself says "cannot guarantee"; scan everything except that exact text.
  const scanned = t.split(ALTERNATIVES_NOTICE).join(' ');
  for (const p of PROHIBITED_PHRASES) {
    const m = scanned.match(p.re);
    if (m) issues.push({ code: 'PROHIBITED_LANGUAGE', match: m[0], why: p.why });
  }
  if (kind === 'seller_proposal' && !t.includes(ALTERNATIVES_NOTICE)) {
    issues.push({ code: 'ALTERNATIVES_NOTICE_MISSING', why: 'Directive 004 §7: the owner\'s alternatives must be stated' });
  }
  return { ok: issues.length === 0, issues };
}

module.exports = { evaluate, lintDraft, ALTERNATIVES_NOTICE, BLOCKED_STRUCTURES, PROHIBITED_PHRASES, RULES_VERSION };
