const { publicBaseUrl } = require('../public-host');
// GMP Inquiry Agent — handles the full B2B inquiry-to-order conversation for GMP
// API molecules autonomously via email: acknowledges the inquiry, answers pricing/
// documentation/compliance/lead-time questions, sends formal quotes, and escalates
// to a human when asked or when the deal is large.
const crypto = require('crypto');
const { meteredCall } = require('../llm-spend');
const { query } = require('../db');
const { sendEmail, sendEmailOrReport, sendEmailDetailed } = require('../mailer');
// The approval boundary for everything this agent says to a buyer. sendAndLog prepares; only
// sendApprovedBuyerEmail can transmit, and only against a released, digest-matched payload.
const APPROVAL = require('./buyer-email-approval');
const TEMPLATE = require('./message-templates');
const CONVERSATION = require('../office/conversation-control');
// Identity and price confidence, settled before an approval can exist. An approver reading an
// email cannot see that its price came from another substance.
const QUOTE_IDENTITY = require('./quote-identity');
const QUOTE_EVIDENCE = require('./quote-evidence');
const { unverifiedClaim } = require('./inquiry-triage');
const { sendWhatsApp } = require('../whatsapp');
const { logAgentActivity, parseClaudeJSON, extractClaudeText, enqueueApproval } = require('../agent-core');
const { getGoogleAccessToken: getGoogleToken, SCOPES } = require('../google-auth');
const { classifyInquirySpam } = require('./inquiry-spam');
// The repository's own CAS checksum validator. Used here to decide whether a registry number may
// be printed as authoritative on a customer-facing document; see authoritativeCas below.
const { validCas } = require('../catalogue/cas');

const AGENT = 'inquiry-agent';
const MODEL = 'claude-opus-4-8';
// ── WHO THESE LETTERS ARE FROM ───────────────────────────────────────────────
//
// 'Sarah Chen, Business Development Manager' until 2026-11-11. No such employee exists. Every
// quotation, every price, every payment instruction went to a pharmaceutical buyer signed by an
// invented person, and the voice prompt instructed the model never to imply it was automated
// unless asked outright.
//
// CEO decision 2026-11-11 item 9: "replacing any unverified human employee identity with an
// authorized Abiozen business identity." A company may write to its customers as itself. It may
// not invent a colleague for them to correspond with, and a priced commercial offer signed by
// someone who does not exist is the kind of thing that is discovered at the worst possible moment.
//
// This is the DISPLAY identity — what the buyer reads. It is deliberately separate from the
// ACCOUNTABLE SIGNATORY frozen into every approval payload, which is a real active user that
// office/approval.js revalidates before release. Both now point at something real.
const REP_NAME = 'Abiozen Sales';
const REP_TITLE = 'Sales Team, Abiozen LLC';
const SALES_FROM = `Abiozen Sales <sales@abiozen.com>`;
const DOC_FEE = 150;
const ESCALATE_ABOVE = 50000;
// Export-controlled destinations that force human review (Stage 8).
const SANCTIONED_COUNTRIES = /\b(iran|north korea|dprk|russia|russian federation|syria|cuba|crimea)\b/i;
// Buyer phrases that always warrant a human (Stage 8).
const ESCALATION_KEYWORDS = /\b(contract|audit|legal|attorney|lawyer|compliance officer|fda inspection|phone call|call me|video call|zoom|teams meeting|schedule a call|jump on a call)\b/i;
const ACCEPT_KEYWORDS = /\b(accept(ed)?|proceed|confirmed|go ahead|move forward|place the order|let'?s proceed)\b/i;
const NEGOTIATE_KEYWORDS = /\b(too high|too expensive|can you do better|better price|lower price|discount|reduce the price|beat this|come down|price is high|cheaper)\b/i;
const ORDER_CONFIRMED_URL = 'https://abiozen.com/order-confirmed/';
const stripeConfigured = () => /^sk_(test|live)_/.test(process.env.STRIPE_SECRET_KEY || '');
const quoteRef = inqId => `QT-${new Date().getUTCFullYear()}-${String(inqId).replace(/[^a-z0-9]/gi, '').slice(0, 6).toUpperCase()}`;

// Create a Stripe Payment Link for a one-off charge (the 50% advance). Returns
// { url, id } or { error }; never throws.
async function createStripePaymentLink({ amountCents, productName, metadata = {} }) {
  // Defence in depth (2026-12-16): the switch is checked here too, so no caller — today's or a
  // future one — can create a live card payment link while card payments are not authorized.
  if (!cardPaymentLinksEnabled()) return { error: 'card payment links are disabled (PLAYNEXA_CARD_PAYMENT_LINKS)' };
  const key = process.env.STRIPE_SECRET_KEY;
  if (!stripeConfigured()) return { error: 'STRIPE_SECRET_KEY not configured' };
  const form = new URLSearchParams();
  form.set('line_items[0][price_data][currency]', 'usd');
  form.set('line_items[0][price_data][product_data][name]', productName);
  form.set('line_items[0][price_data][unit_amount]', String(Math.round(amountCents)));
  form.set('line_items[0][quantity]', '1');
  form.set('after_completion[type]', 'redirect');
  form.set('after_completion[redirect][url]', ORDER_CONFIRMED_URL);
  for (const [k, v] of Object.entries(metadata)) {
    form.set(`metadata[${k}]`, String(v == null ? '' : v));
    // Propagate to the PaymentIntent so payment_intent.succeeded carries it.
    form.set(`payment_intent_data[metadata][${k}]`, String(v == null ? '' : v));
  }
  try {
    const res = await fetch('https://api.stripe.com/v1/payment_links', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    const data = await res.json();
    if (!res.ok) return { error: `Stripe ${res.status}: ${(data.error && data.error.message) || JSON.stringify(data).slice(0, 160)}` };
    return { url: data.url, id: data.id };
  } catch (e) { return { error: e.message }; }
}
const BASE_URL = () => publicBaseUrl('https://playbook.abiozen.com');
const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const htmlWrap = body => `<div style="font-family:Arial;font-size:14px;line-height:1.6;color:#222;white-space:pre-wrap">${esc(body)}</div>`;

// THE TRANSPORT IS llm.js, AND THE SPEND IS RECORDED. This was a direct fetch to
// api.anthropic.com — one of eight near-identical copies, every one of them outside the
// `llm.call` kill switch, outside the request timeout, and invisible to any spend figure.
// meteredCall is the one chokepoint; the return envelope below is unchanged so no caller moves.
async function callClaude(prompt, { maxTokens = 1200, json = false } = {}) {
  const r = await meteredCall({ agent: 'inquiry-agent', model: MODEL, prompt, maxTokens });
  if (r.error) return { data: null, text: null, error: r.error };
  return { data: json ? parseClaudeJSON(r.text) : null, text: r.text };
}
async function getUser(role) {
  const r = (await query(`SELECT id, name, email, whatsapp_number FROM users WHERE is_active=1 AND role=$1 ORDER BY created_at LIMIT 1`, [role])).rows[0];
  return r || null;
}
async function getNaresh() {
  const r = (await query(`SELECT id, name, email, whatsapp_number FROM users WHERE is_active=1 AND role IN ('admin','super_admin') ORDER BY CASE WHEN LOWER(email) LIKE 'naren%' THEN 0 ELSE 1 END, created_at LIMIT 1`)).rows[0];
  return r || { name: 'Naresh', email: 'naren@abiozen.com', whatsapp_number: null };
}

// Have we ever sent mail to this address? Feeds the spam gate's
// "a Re: on a thread we never started" signal. Errors yield undefined, which the
// classifier reads as unknown rather than as evidence.
async function haveWeEmailed(email) {
  if (!email) return undefined;
  try {
    const r = await query(
      `SELECT 1 FROM email_log WHERE LOWER(to_email)=LOWER($1)
       UNION ALL
       SELECT 1 FROM inquiry_messages WHERE direction='outbound' AND LOWER(sender_email)<>LOWER($1)
         AND inquiry_id IN (SELECT id FROM inquiries WHERE LOWER(buyer_email)=LOWER($1))
       LIMIT 1`, [email]);
    return r.rows.length > 0;
  } catch (e) { return undefined; }
}

// Real people at Abiozen, for the spam gate's "greets a name that isn't ours" signal. The sales
// identity counts as ours — it is now the company's own name rather than an invented employee's,
// which is the point of the change above. Cached for a poll cycle; failure yields [] so the
// signal simply doesn't fire (it can never invent a spam verdict on its own).
let _employeeNamesCache = { at: 0, names: null };
async function employeeNames() {
  if (_employeeNamesCache.names && Date.now() - _employeeNamesCache.at < 300000) return _employeeNamesCache.names;
  let names = [];
  try {
    names = (await query(`SELECT name FROM users WHERE name IS NOT NULL AND name <> ''`)).rows.map(r => r.name);
  } catch (e) { names = []; }
  names.push(REP_NAME);
  _employeeNamesCache = { at: Date.now(), names };
  return names;
}

// Best-effort buyer-type classification from company name / email domain.
function classifyBuyer(company, email) {
  const t = `${company || ''} ${email || ''}`.toLowerCase();
  if (/compound|pharmacy|503b/.test(t)) return 'compounding_pharmacy';
  if (/\.edu|univ|college|institute|academ/.test(t)) return 'university';
  if (/pharma|labs?|generic|manufactur|api\b/.test(t)) return 'generic_manufacturer';
  if (/research|bio|lab/.test(t)) return 'research_lab';
  return 'other';
}
// ── CUSTOMER PRICING IS IDENTIFIED BY NAME ONLY ──────────────────────────────
//
// `cas` is still accepted — seven call sites pass it and it stays useful as evidence — but it MUST
// NOT take part in matching. It used to:
//
//   AND (LOWER(molecule_name)=LOWER($1) OR (cas_number IS NOT NULL AND cas_number=$2))
//
// molecule_pricing has a unique index on LOWER(molecule_name) and NO constraint on cas_number
// (src/lib/db.js:943), so two differently-priced molecules may legitimately share a registry number
// — which is the condition E1's Decision 1 exists for. Measured on a local Postgres with the real
// DDL on 31 Oct, that OR did this:
//
//   ask for Selumetinib + its own correct CAS, Binimetinib row inserted first → $22,000/kg
//   ask for Selumetinib + its own correct CAS, Selumetinib row inserted first →  $9,000/kg
//
// The buyer named the molecule correctly and gave the correct CAS, and was priced at another
// substance's rate, 2.4x out, decided by physical row order through a LIMIT 1 with no ORDER BY. The
// same expansion priced a name the catalogue has never heard of from whichever row shared its CAS.
// generateQuote writes that number into inquiry_quotes and sendAndLog emails it; nothing waits for a
// human (`needsApproval` only fires a WhatsApp notice after the mail has gone, and on quantity, not
// on pricing confidence).
//
// THE INVARIANT: a customer quote never obtains its price from a pricing row identified only by a
// shared, disputed or otherwise non-unique CAS value.
//
// No ORDER BY is added, deliberately. The unique index bounds the exact-name branch at one active
// row — proven locally, and asserted in inquiry-pricing-identity.test.js — so there is nothing to
// order. Making an ambiguous lookup deterministic would hide the ambiguity rather than remove it,
// and the correct answer to ambiguous pricing is no automatic price, which is what returning null
// gives: generateQuote refuses with 'no pricing for this molecule' and the other call sites omit
// price language via their existing null fallbacks.
//
// Not fixed here, on purpose: this does not make the lookup canonical. A buyer writing
// "Gemcitabine hydrochloride" against a catalogue row for "Gemcitabine" still gets no price. That is
// Gate 2 (canonical transaction identity) and is not authorised. Silence is the safe failure.
async function findPricing(molecule, cas) {   // eslint-disable-line no-unused-vars
  return (await query(
    `SELECT * FROM molecule_pricing WHERE active=1 AND LOWER(molecule_name)=LOWER($1) LIMIT 1`,
    [molecule || '']
  )).rows[0] || null;
}
// Stock availability from the SKU catalog (units on hand + demand trend). SKU
// names carry a purity suffix (e.g. "Semaglutide 99%"), so match on the molecule
// as a name prefix as well as exact.
async function findStock(molecule) {
  if (!molecule || String(molecule).trim().length < 3) return null;
  return (await query(
    `SELECT name, units_in_stock, demand_trend, lead_time_days, is_gmp, sale_price
     FROM skus WHERE is_active=1 AND (LOWER(name)=LOWER($1) OR LOWER(name) LIKE LOWER($1) || '%')
     ORDER BY units_in_stock DESC LIMIT 1`,
    [molecule]
  )).rows[0] || null;
}
// Demand context from the last ~12 weeks of Market Intelligence scans.
async function findDemand(molecule, cas) {
  if (!molecule && !cas) return null;
  const r = (await query(
    `SELECT COUNT(*)::int appearances, MIN(rank) best_rank, MAX(week_start) latest_week,
            MAX(therapeutic_area) therapeutic_area, MAX(estimated_value) est_value
     FROM molecule_history
     WHERE (LOWER(molecule_name)=LOWER($1) OR (cas_number IS NOT NULL AND cas_number=$2))
       AND week_start >= to_char((NOW() - INTERVAL '84 days'), 'YYYY-MM-DD')`,
    [molecule || '', cas || null]
  )).rows[0];
  return (r && r.appearances > 0) ? r : null;
}
// Classify a molecule as a GMP/generic API vs a research chemical, to set the
// response's regulatory framing and tone. Prefers the catalog row's flags; falls
// back to a name heuristic when the molecule isn't priced.
function productType(pricing, molecule) {
  if (pricing) return pricing.gmp_certified ? 'gmp_api' : 'research_chemical';
  const t = String(molecule || '').toLowerCase();
  if (/research grade|\bruo\b|\bcatalyst\b|grubbs|xphos|sphos|phosphine|palladium|pd\(|pt\/|ligand|fmoc-|boc-|cbz-|dicarbonate|malonate|boc2o|reagent|building block/.test(t)) return 'research_chemical';
  // UNCLASSIFIED, not 'gmp_api' (founder directive 2026-12-16, correct product classification).
  // With no staff-entered pricing row nothing is known about the product, and the old fallback put
  // "Pharmaceutical API" on a 2-Aminothiophenol enquiry. Callers treat 'unclassified' as neither
  // research nor GMP: a neutral label and the broadest qualification questions.
  return 'unclassified';
}
// molecule_name is null whenever the buyer never named a product — a vague
// "send me your pricing" mail. Interpolating it straight into a subject produced
// "Re: Inquiry — null | Abiozen LLC" on 26 real sends. Treat null/blank/"null"
// as unknown and fall back to wording that reads correctly without one.
const moleculeLabel = (m) => {
  const s = String(m ?? '').trim();
  return s && s.toLowerCase() !== 'null' && s.toLowerCase() !== 'undefined' ? s : null;
};
// Subject for any reply on an inquiry thread.
const inquirySubject = (inq, { suffix = true } = {}) => {
  const mol = moleculeLabel(inq && inq.molecule_name);
  const tail = suffix ? ' | Abiozen LLC' : '';
  return mol ? `Re: Inquiry — ${mol}${tail}` : `Re: Your API Inquiry${tail}`;
};
// Inline noun for body copy: "your Metformin requirement" / "your API requirement".
const moleculePhrase = (m) => moleculeLabel(m) || 'API';

async function logMessage(inquiryId, m) {
  await query(
    `INSERT INTO inquiry_messages (id, inquiry_id, direction, sender_name, sender_email, subject, body_text, body_html, sent_at, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW(),NOW())`,
    [crypto.randomUUID(), inquiryId, m.direction, m.sender_name || null, m.sender_email || null, m.subject || null, m.body_text || null, m.body_html || null]);
}
// ── Professional email template ───────────────────────────────────────────────
// The label prints in the buyer's email, so it may only say GMP when a staff-entered pricing row
// says gmp_certified. productType() FALLS BACK to 'gmp_api' for any unpriced molecule, which is a
// tone choice, not evidence: on 2026-12-12 that fallback printed "GMP API" for a molecule nobody
// had sourced (founder directive 2026-12-12 §3).
const NEUTRAL_PRODUCT_LABEL = 'Product enquiry';
const labelFor = (pricing, isResearch) => (isResearch ? 'Research Chemical'
  : (pricing && pricing.gmp_certified ? 'GMP API' : NEUTRAL_PRODUCT_LABEL));
const productTypeLabelFor = (pricing, molecule) => labelFor(pricing, productType(pricing, molecule) === 'research_chemical');
// Shared persona + voice for all AI-written inquiry emails.
const VOICE = `You are writing on behalf of the Abiozen LLC sales team. Write as the company ("we", "Abiozen"), not as a named individual, and never invent an employee name, title or signature. Do not claim to be a person, and do not deny being automated: if the buyer asks whether they are dealing with a person or a system, say plainly that this is Abiozen's automated sales assistant and that a colleague can pick the conversation up.
Voice: confident, specific, and value-focused — executive pharma, never generic, hedging, or fluffy. Make NO claim about certifications or accreditations (ISO, GMP, 17025 or any other), quality-control or laboratory capability, or a sourcing network. Make no claim about availability, stock, grade, documentation (COA, DMF, CEP), price, lead time or samples unless it appears in a VERIFIED FACTS line of this prompt; anything not there is "to be confirmed". Never claim a product is FDA-approved.
End with a brief warm sign-off from "${REP_NAME}" (the team, not a person) — do NOT invent a personal name, and do NOT append a postal address, phone, or bank block; the email footer carries the company details.`;

// AI plain-text body → styled HTML paragraphs for the {EMAIL_BODY_HTML} slot.
function textToHtml(text) {
  return String(text || '').trim()
    .split(/\n{2,}/)
    .map(p => `<p style="margin:0 0 16px;font-size:15px;line-height:1.65;color:#334155">${esc(p).replace(/\n/g, '<br>')}</p>`)
    .join('') || '<p style="margin:0;font-size:15px;line-height:1.65;color:#334155"></p>';
}

// ── A CHECKSUM-INVALID CAS IS NOT AN AUTHORITATIVE REGISTRY NUMBER ──────────
//
// Authorised narrow commercial-safety correction, 31 Oct 2026. The invariant:
//
//   > A checksum-invalid CAS must never be emitted as an authoritative CAS number on a newly
//   > generated customer quotation.
//
// MEASURED, not hypothetical. The active `molecule_pricing` row for Semaglutide holds
// `910463-68-5`, which FAILS the repository's own CAS checksum (src/lib/catalogue/cas.js); the
// canonical identity ABZ-Mol-000732 holds `910463-68-2`, which passes. The two differ only in the
// final check digit, so one of them cannot be a registry number at all.
//
// It propagates to the buyer through three hops, none of which validates anything:
//
//   createInquiry   `data.cas_number || pricing?.cas_number` -- a buyer who supplies no CAS
//                   INHERITS the pricing row's, so a number the buyer never wrote becomes part of
//                   their record
//   generateQuote   copies inq.cas_number into inquiry_quotes and into the Claude prompt
//   renderEmail /   prints it as "CAS:" in the email hero and as the quotation's "CAS Number" row
//   buildSpecsTable
//
// ── WHY THE GUARD IS HERE AND NOT ONLY IN generateQuote ────────────────────
//
// The ruling names the quotation, and the quotation is the worst case. But `sendAndLog` passes
// `inquiry.cas_number` to `renderEmail` on EVERY outbound email, so a guard placed only in the
// quote path would leave the same malformed number reaching the same buyer in the first-response
// email instead. One rule, applied at the two rendering boundaries, so every present and future
// caller inherits it.
//
// ── SUPPRESS, NEVER SUBSTITUTE ──────────────────────────────────────────────
//
// This returns null and the callers fall back to their existing "To be confirmed" text. It does
// NOT reach for the canonical CAS, even though one exists and is well-formed: asserting that
// ABZ-Mol-000732 is the substance this buyer asked for is an identity relationship, and inventing
// that relationship inside a safety fix is exactly what this programme has been avoiding. A
// canonical CAS may be printed later, through an established canonical identity path, which does
// not exist yet.
//
// An absent CAS stays absent. A valid CAS is untouched.
function authoritativeCas(value) {
  const v = value === null || value === undefined ? '' : String(value).trim();
  if (!v) return null;
  return validCas(v) ? v : null;
}

// ── WHAT THE FOOTER MAY SAY ABOUT THE COMPANY ───────────────────────────────
//
// Founder directive 2026-12-12 §3: the Chicago corporate office and the Buffalo Grove facility are
// different places and must be labelled as such, and a certification prints only after its
// certificate (legal entity, scope, validity) has been checked. So the certification list is EMPTY
// by default and is filled from ABZ_VERIFIED_CERTIFICATIONS, a deliberate configuration act by the
// person who checked the certificate — not a constant somebody forgot was here.
// e.g. ABZ_VERIFIED_CERTIFICATIONS="ISO 9001:2015 (cert. 300626010114)"
const COMPANY = Object.freeze({
  corporateOffice: process.env.ABZ_CORPORATE_OFFICE || '155 N Michigan Ave, Suite 334, Chicago, IL 60601',
  usFacility: process.env.ABZ_US_FACILITY || '1333 Barclay Blvd, Buffalo Grove, IL 60089',
  verifiedCertifications: String(process.env.ABZ_VERIFIED_CERTIFICATIONS || '')
    .split('|').map((x) => x.trim()).filter(Boolean),
});

// World-class responsive email shell. `bodyHtml` is the message body; `specsTable`
// is an optional full <tr>…</tr> spec block (quotes only).
function renderEmail({ moleculeName, cas: filedCas, productTypeLabel, bodyHtml, specsTable = '', controlled = false, ctaLabel = 'Reply to Continue &rarr;', ctaUrl = 'mailto:sales@abiozen.com' }) {
  // Validated at the boundary, so no caller can print a malformed registry number by forgetting.
  const cas = authoritativeCas(filedCas);
  const ruo = controlled ? `
<!-- RUO disclaimer -->
<tr><td style="padding:0 40px 20px"><p style="margin:0;background:#fff7ed;border:1px solid #fed7aa;border-radius:8px;padding:10px 14px;font-size:12px;color:#9a3412">For research use only. Not for human or veterinary use, food, drug, or diagnostic applications.</p></td></tr>` : '';
  const hero = moleculeName ? `
<!-- Molecule Hero -->
<tr><td style="background:#f8fafc;padding:20px 40px;border-bottom:1px solid #e8edf2">
<table width="100%" cellpadding="0" cellspacing="0">
<tr>
<td><p style="margin:0;font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:0.5px">Inquiry Reference</p>
<p style="margin:4px 0 0;font-size:20px;font-weight:700;color:#1B3A6B">${esc(moleculeName)}</p>
<p style="margin:4px 0 0;font-size:13px;color:#64748b">CAS: ${esc(cas || 'To be confirmed')} &nbsp;|&nbsp; ${esc(productTypeLabel || NEUTRAL_PRODUCT_LABEL)}</p></td>
<td align="right"><span style="background:#EEF2F7;color:#1B3A6B;padding:6px 14px;border-radius:20px;font-size:12px;font-weight:600">Enquiry received</span></td>
</tr></table>
</td></tr>` : '';
  return `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#f4f6f9;font-family:Arial,Helvetica,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f9;padding:30px 0">
<tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 4px 20px rgba(0,0,0,0.08)">

<!-- Header -->
<tr><td style="background:linear-gradient(135deg,#1B3A6B 0%,#0D7377 100%);padding:32px 40px;text-align:center">
<div style="font-family:Arial,sans-serif;font-size:24px;font-weight:700;color:#ffffff;letter-spacing:2px;margin:0 0 4px">ABIOZEN</div>
<p style="color:rgba(255,255,255,0.85);font-size:13px;margin:0;letter-spacing:1px;text-transform:uppercase">Research Chemicals &middot; Specialty Chemicals &middot; APIs</p>
</td></tr>
${hero}
<!-- Body -->
<tr><td style="padding:32px 40px">
${bodyHtml}
</td></tr>
${specsTable}${ruo}
<!-- CTA -->
<tr><td style="padding:0 40px 32px;text-align:center">
<a href="${ctaUrl}" style="background:linear-gradient(135deg,#1D9E75,#0D7377);color:#ffffff;padding:14px 36px;border-radius:30px;font-size:15px;font-weight:700;text-decoration:none;display:inline-block">${ctaLabel}</a>
</td></tr>

<!-- Footer -->
<tr><td style="background:#f8fafc;border-top:1px solid #e8edf2;padding:24px 40px">
<table width="100%" cellpadding="0" cellspacing="0">
<tr>
<td><p style="margin:0;font-size:13px;font-weight:600;color:#1B3A6B">Abiozen LLC</p>
<p style="margin:4px 0 0;font-size:12px;color:#64748b">Corporate office: ${esc(COMPANY.corporateOffice)}</p>
<p style="margin:2px 0 0;font-size:12px;color:#64748b">US warehouse: ${esc(COMPANY.usFacility)}</p>
<p style="margin:4px 0 0;font-size:12px;color:#64748b">sales@abiozen.com | abiozen.com</p></td>
${COMPANY.verifiedCertifications.length ? `<td align="right">${COMPANY.verifiedCertifications
    .map((c) => `<p style="margin:0 0 2px;font-size:11px;color:#94a3b8">${esc(c)}</p>`).join('')}</td>` : ''}
</tr></table>
<p style="margin:16px 0 0;font-size:11px;color:#94a3b8;line-height:1.5">Abiozen LLC operates in compliance with US export regulations. All sales subject to applicable laws.</p>
</td></tr>

</table>
</td></tr></table>
</body></html>`;
}

// Quotation specs table (a full <tr>…</tr> block placed after the body).
function buildSpecsTable({ molecule, cas: filedCas, grade, purity, quantity, unitPrice, leadTime, docs, total }) {
  // Same rule as the hero. This is the row a buyer would quote back at us in a dispute.
  const cas = authoritativeCas(filedCas);
  const money = n => '$' + Number(n || 0).toLocaleString();
  return `
<!-- Specs Table -->
<tr><td style="padding:0 40px 24px">
<table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8edf2;border-radius:8px;overflow:hidden">
<tr style="background:#1B3A6B"><td style="padding:10px 16px;color:#fff;font-size:12px;font-weight:600">SPECIFICATION</td><td style="padding:10px 16px;color:#fff;font-size:12px;font-weight:600">DETAILS</td></tr>
<tr style="background:#f8fafc"><td style="padding:10px 16px;font-size:13px;color:#64748b">Molecule</td><td style="padding:10px 16px;font-size:13px;font-weight:600;color:#1B3A6B">${esc(molecule)}</td></tr>
<tr><td style="padding:10px 16px;font-size:13px;color:#64748b">CAS Number</td><td style="padding:10px 16px;font-size:13px;color:#333">${esc(cas || 'To be confirmed')}</td></tr>
<tr style="background:#f8fafc"><td style="padding:10px 16px;font-size:13px;color:#64748b">Grade</td><td style="padding:10px 16px;font-size:13px;color:#333">${esc(grade)}</td></tr>
<tr><td style="padding:10px 16px;font-size:13px;color:#64748b">Purity</td><td style="padding:10px 16px;font-size:13px;color:#333">${esc(purity)}</td></tr>
<tr style="background:#f8fafc"><td style="padding:10px 16px;font-size:13px;color:#64748b">Quantity</td><td style="padding:10px 16px;font-size:13px;color:#333">${esc(quantity)}</td></tr>
<tr><td style="padding:10px 16px;font-size:13px;color:#64748b">Unit Price</td><td style="padding:10px 16px;font-size:13px;font-weight:700;color:#1D9E75">${money(unitPrice)}/kg</td></tr>
<tr style="background:#f8fafc"><td style="padding:10px 16px;font-size:13px;color:#64748b">Lead Time</td><td style="padding:10px 16px;font-size:13px;color:#333">${esc(leadTime)} days</td></tr>
<tr><td style="padding:10px 16px;font-size:13px;color:#64748b">Documentation</td><td style="padding:10px 16px;font-size:13px;color:#333">${esc(docs)}</td></tr>
<tr style="background:#E8F5F0"><td style="padding:12px 16px;font-size:14px;font-weight:700;color:#1B3A6B">Total Estimate</td><td style="padding:12px 16px;font-size:14px;font-weight:700;color:#1D9E75">${money(total)}</td></tr>
</table>
</td></tr>`;
}

// ── WHO IS ANSWERABLE FOR A LETTER TO A CUSTOMER ─────────────────────────────
//
// The buyer sees the DISPLAY identity (now the company itself). That is not a user, and
// office/approval.js release() revalidates the signatory against `users` — so a payload signed
// only by the persona could never be released, and should never be: a commercial offer needs a
// human the company is answerable through.
//
// Resolved, never hardcoded. The quotation CC used to name a departed Procurement Director from a
// literal in the source, on the outside of the company, where no personnel change could correct
// it. Returns null when nobody active can be resolved, and null means nothing is prepared.
async function accountableSignatory() {
  for (const role of ['sales_director', 'account_manager']) {
    const u = await getUser(role).catch(() => null);
    if (u && u.id && u.email) return u;
  }
  const n = await getNaresh().catch(() => null);
  // getNaresh falls back to a literal with NO id when no user matches. That object cannot be
  // revalidated, so it is not a signatory.
  return (n && n.id && n.email) ? n : null;
}

// ── THE GOVERNED CONTEXT, OR NOTHING ─────────────────────────────────────────
//
// prepare() needs a run that carries a company identity, and office/context.js derives the
// company from an ACTIVE OBJECTIVE and from nowhere else — there is no parameter through which
// this agent could name one. A legacy run resolves to NO CONTEXT by design.
//
// So buyer email is governed by an objective or it does not go. BUYER_EMAIL_OBJECTIVE_ID is the
// operator's switch; unset, unresolvable, or an objective that is not active all produce the same
// answer, which is that no approval can be prepared and therefore nothing can be sent.
//
// THAT IS THE INTENDED DEPLOYED STATE. Shipping this code does not start anything: it makes
// autonomous buyer email unsendable until a human both creates the objective and approves each
// message. Deploying it while the external-email HOLD stands changes nothing about what leaves.
async function buyerEmailContext(deps = {}, subject = '') {
  const objectiveId = process.env.BUYER_EMAIL_OBJECTIVE_ID;
  if (!objectiveId) {
    return { ok: false, reason: 'no_objective_configured',
      detail: 'BUYER_EMAIL_OBJECTIVE_ID is unset, so no company context can be derived and no '
        + 'buyer email can be prepared or sent' };
  }
  try {
    const { beginObjectiveRun } = deps.run || require('../office/run');
    const { cronIntentKey } = deps.runs || require('../runs');
    const begun = await beginObjectiveRun({
      objectiveId,
      trigger: 'cron',
      triggerDetail: 'inquiry-agent buyer email',
      workflow: 'buyer-email',
      agent: AGENT,
      product: 'sales',
      // Per FIRING, not per day. The default objective key is a day slot, which would give this
      // agent one run every 24 hours and refuse every later cycle — and a refused context here
      // means a buyer never hears back, which is a failure dressed as safety.
      // And per LETTER: the minute slot alone was shared by every buyer, so of two enquiries read in
      // the same minute the second was refused as a duplicate and that buyer got no reply at all.
      intentKey: `${cronIntentKey('inquiry-buyer-email', new Date())}${subject ? `:${subject}` : ''}`,
    }, deps);
    if (begun.duplicate || !begun.runId) {
      return { ok: false, reason: 'run_not_created',
        detail: 'another run already holds this intent key' };
    }
    return { ok: true, ctx: begun.context, runId: begun.runId };
  } catch (e) {
    return { ok: false, reason: 'context_unavailable', detail: e.message };
  }
}

// Render the letter. Separated from sending because the FROZEN ARTEFACT IS THESE BYTES: prepare
// renders once, the approver reads this html, and the transport refuses anything whose digest
// differs. Re-rendering at send time is the gap this split closes.
async function buildBuyerEmail(inquiry, { subject, body, cc, specsTable = '', productTypeLabel, controlled, ctaLabel, ctaUrl } = {}) {
  let pricing = null;
  if (!productTypeLabel || controlled === undefined) pricing = await findPricing(inquiry.molecule_name, inquiry.cas_number);
  if (!productTypeLabel) productTypeLabel = productTypeLabelFor(pricing, inquiry.molecule_name);
  if (controlled === undefined) controlled = !!(pricing && pricing.controlled_substance);
  const html = renderEmail({
    moleculeName: inquiry.molecule_name, cas: inquiry.cas_number,
    productTypeLabel, bodyHtml: textToHtml(body), specsTable, controlled, ctaLabel,
    ...(ctaUrl ? { ctaUrl } : {}),
  });
  return { to: inquiry.buyer_email, cc, from: SALES_FROM, replyTo: 'sales@abiozen.com',
    subject, body, html };
}

// Has somebody already answered this contact by hand from the sales mailbox? PlayNexa's own letters do
// not pass through that Sent folder, so anything found there was written by a person. Unknown is a no.
async function answeredByHand(email, since) {
  const tok = await getGoogleAccessToken();
  if (tok.error) throw new Error(tok.error);
  const after = since ? `after:${Math.floor(new Date(since).getTime() / 1000)}` : 'newer_than:14d';
  const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/${encodeURIComponent(GMAIL_USER())}/messages?q=${encodeURIComponent(`in:sent to:${email} ${after}`)}&maxResults=1`,
    { headers: { Authorization: 'Bearer ' + tok.access_token } });
  if (!res.ok) throw new Error(`Gmail ${res.status}`);
  return ((await res.json()).messages || []).length > 0;
}

// The one place an agent's letter goes without a person reading it first. It adds no new way out: it
// calls the same executor a person's Release button calls, which re-reads every stop, the policy, the
// conversation's owner and the digest, and refuses unless the founder set the objective to on_approval.
async function releaseUnderPolicy(inquiry, prep, deps = {}) {
  const hold = async (reason, detail = null) => {
    if (CONVERSATION.RETRYABLE.includes(reason)) {
      // Not sent and not given up: retryWaitingReplies() tries the same letter again, with every check.
      await CONVERSATION.record({ inquiryId: inquiry.id, direction: 'control', kind: 'waiting_alert', counterparty: inquiry.buyer_email,
        excerpt: `Not sent, because no employee could be told first: ${detail || reason}. It is tried again for ${WAIT_HOURS} hours.`,
        approvalId: prep.approvalId, actor: AGENT, sourceRef: `waiting:${prep.approvalId}` }, deps);
      return { ok: false, reason, waiting: true };
    }
    await CONVERSATION.record({ inquiryId: inquiry.id, direction: 'control', kind: 'held', counterparty: inquiry.buyer_email,
      excerpt: `An automatic message was not sent: ${reason}${detail ? ` (${detail})` : ''}. Open the conversation in PlayNexa to answer it.`,
      approvalId: prep.approvalId, actor: AGENT, sourceRef: `held:${prep.approvalId}` }, deps);
    return { ok: false, reason };
  };
  try {
    const st = await CONVERSATION.stateOf(inquiry.id, deps);
    if (await (deps.answeredByHand || answeredByHand)(inquiry.buyer_email, st && st.handling_at)) {
      await CONVERSATION.setHandling(inquiry.id, { action: 'take_over', by: 'sales mailbox', reason: 'a colleague already replied by hand' }, deps);
      return hold('a colleague already replied by hand');
    }
  } catch (e) { return hold('the sales mailbox could not be checked', e.message); }
  const r = await (deps.executeBuyerEmail || require('../office/execute').executeApprovedBuyerEmail)(prep.approvalId,
    { releasedBy: `agent under policy ${prep.policy.policyId}`, requireExplicitRelease: false }, deps);
  return r.ok ? { ok: true } : hold(r.refusal, r.detail);
}

const WAIT_HOURS = 24;
/** Automatic letters that waited because nobody could be told. Same letter, same executor, every check again. */
async function retryWaitingReplies({ limit = 20 } = {}, deps = {}) {
  const rows = (await query(`SELECT w.approval_id, w.inquiry_id, w.at < NOW() - INTERVAL '${WAIT_HOURS} hours' AS expired, i.buyer_email
      FROM communication_events w JOIN inquiries i ON i.id = w.inquiry_id
      WHERE w.kind='waiting_alert' AND NOT EXISTS (SELECT 1 FROM communication_events d WHERE d.approval_id = w.approval_id
        AND d.kind IN ('sent','send_unknown','send_failed','held')) ORDER BY w.at LIMIT $1`, [limit])).rows;
  const out = { waiting: rows.length, sent: 0, closed: 0 };
  for (const w of rows) {
    if (w.expired) {
      await CONVERSATION.record({ inquiryId: w.inquiry_id, direction: 'control', kind: 'held', counterparty: w.buyer_email,
        excerpt: `Not sent: no employee could be told within ${WAIT_HOURS} hours. Open the conversation in PlayNexa to answer it.`,
        approvalId: w.approval_id, actor: AGENT, sourceRef: `held:${w.approval_id}` }, deps);
      out.closed += 1; continue;
    }
    const r = await releaseUnderPolicy({ id: w.inquiry_id, buyer_email: w.buyer_email },
      { approvalId: w.approval_id, policy: { policyId: 'after waiting for a staff alert' } }, deps);
    if (r.ok) out.sent += 1; else if (!r.waiting) out.closed += 1;
  }
  return out;
}

const templateFields = (inq, extra = {}) => ({ name: inq.buyer_name, product: moleculeLabel(inq.molecule_name) || null, ...extra });
/** One approved wording, prepared like any other letter. */
async function sendTemplate(inq, id, extra = {}, opts = {}) {
  const t = TEMPLATE.render(id, templateFields(inq, extra));
  return sendAndLog(inq, { subject: t.subject, body: t.body, template: t.template, controlled: false, productTypeLabel: NEUTRAL_PRODUCT_LABEL, ...opts });
}

// ── THIS IS THE ONE PLACE THIS AGENT REACHES SOMEBODY OUTSIDE THE COMPANY ────
//
// Eleven call sites funnel through here, which is why the boundary belongs here and not at each of
// them. It used to SEND. It now PREPARES: every buyer-directed message becomes a durable approval
// item carrying the exact bytes, and nothing leaves until a human releases it.
//
// The kill-switch identity stays: `workflow:legacy-inquiry-buyer-email` stops this path on its own
// without silencing internal briefings, scores and alerts that a `capability:email.send` stop
// takes down with it. The gate is now one of four controls rather than the only one.
//
// ── THE RETURN SHAPE SAYS "NOT SENT", ON PURPOSE ──────────────────────────────
//
// It returns { ok:false, prepared:true }. `ok` is false because NOTHING WAS TRANSMITTED, and every
// existing caller that treats the result as "did the buyer get this" now gets the correct answer.
// A truthy return here would have made each of those eleven call sites silently claim a send —
// which is the exact defect this workstream exists to remove, re-created by its own fix.
async function sendAndLog(inquiry, { subject, body, cc, specsTable = '', productTypeLabel, controlled, ctaLabel, ctaUrl, commercial = {}, reason = null, ctx: suppliedCtx = null, template = null, origin = 'agent' } = {}, deps = {}) {
  // ── A PERSON HAS THIS CONVERSATION, SO THE AGENT WRITES NOTHING ─────────
  if (origin === 'agent') {
    const st = await CONVERSATION.stateOf(inquiry.id, deps).catch((e) => ({ handling: 'unreadable', handling_by: e.message }));
    if (st && st.handling !== 'agent') {
      return { ok: false, prepared: false, reason: `conversation_${st.handling}`, detail: st.handling_by || null };
    }
    const wrong = CONVERSATION.outboundViolation(body, { ctaUrl, allowUrl: cardPaymentLinksEnabled() ? ctaUrl : null });
    if (wrong) {
      console.error(`[buyer-email] inquiry ${inquiry.id}: discarded, agent letter contained ${wrong}`);
      await CONVERSATION.record({ inquiryId: inquiry.id, direction: 'control', kind: 'held', counterparty: inquiry.buyer_email,
        subject, excerpt: `The agent's draft was discarded because it contained: ${wrong}`, actor: AGENT }, deps);
      return { ok: false, prepared: false, reason: wrong };
    }
  }
  const built = await buildBuyerEmail(template ? { ...inquiry, molecule_name: template.fields.product } : inquiry, { subject, body, cc, specsTable, productTypeLabel, controlled, ctaLabel, ctaUrl });

  // ── NO LETTER ASSERTS A STATUS NOBODY HAS VERIFIED ──────────────────────
  //
  // The same check the mailbox drafts use, at the one place every buyer letter passes. On 23 Dec
  // 2026 a pending letter still claimed "GMP grade... ISO 9001 & ISO 27001 certifications".
  const claim = unverifiedClaim(built.body);
  if (claim) {
    console.error(`[buyer-email] inquiry ${inquiry.id}: discarded, unverified claim: ${claim}`);
    return { ok: false, prepared: false, reason: 'unverified_claim', detail: claim };
  }

  const signatory = await accountableSignatory();
  if (!signatory) {
    console.error(`[buyer-email] inquiry ${inquiry.id}: no active accountable signatory could be `
      + 'resolved, so nothing was prepared and nothing was sent');
    return { ok: false, prepared: false, reason: 'no_accountable_signatory' };
  }

  let ctx = suppliedCtx;
  if (!ctx) {
    const letter = crypto.createHash('sha256').update(`${built.subject}\n${built.body}`).digest('hex').slice(0, 12);
    const c = await buyerEmailContext(deps, `${inquiry.id}:${letter}`);
    if (!c.ok) {
      console.warn(`[buyer-email] inquiry ${inquiry.id}: ${c.reason} — ${c.detail}. Nothing prepared, nothing sent.`);
      return { ok: false, prepared: false, reason: c.reason, detail: c.detail };
    }
    ctx = c.ctx;
  }

  const prep = await APPROVAL.prepareBuyerEmail(ctx, {
    inquiry, to: built.to, cc: built.cc, from: built.from, replyTo: built.replyTo,
    subject: built.subject, body: built.body, html: built.html,
    commercial, displayName: REP_NAME, signatory, template,
    reason: reason || `buyer email to ${inquiry.buyer_email} for inquiry ${inquiry.id}`,
  }, deps);

  if (!prep.prepared) {
    console.error(`[buyer-email] inquiry ${inquiry.id}: ${prep.reason} — ${prep.detail || ''}`);
    return { ok: false, prepared: false, reason: prep.reason, detail: prep.detail };
  }

  // The draft is recorded as a message so the thread a human reads is complete. Marked
  // 'outbound_pending' rather than 'outbound': a drafted letter in the same column as a delivered
  // one is how "we replied" becomes true of something nobody received.
  await logMessage(inquiry.id, { direction: 'outbound_pending', sender_name: REP_NAME,
    sender_email: 'sales@abiozen.com', subject: built.subject, body_text: built.body,
    body_html: built.html }).catch((e) => console.error(`[buyer-email] draft not logged: ${e.message}`));

  // ── A STANDING POLICY MAY ALREADY HAVE APPROVED IT ───────────────────────
  //
  // Only an approved template to a confirmed correspondent can be (autonomy-policy.js). Everything else
  // is still 'pending' here, and a person is told that it waits.
  if (prep.policy && prep.policy.autoApproved) {
    const sent = await releaseUnderPolicy(inquiry, prep, deps);
    if (sent.ok) {
      // `ok` stays false on this function for ever, by rule: every caller reads `sent`.
      return { ok: false, prepared: true, sent: true, automatic: true, approvalId: prep.approvalId, transportDigest: prep.transportDigest };
    }
    return { ok: false, prepared: true, approvalId: prep.approvalId, transportDigest: prep.transportDigest, held: sent.reason };
  }
  if (!prep.alreadyPending) {
    await CONVERSATION.record({ inquiryId: inquiry.id, direction: 'control', kind: 'prepared', counterparty: built.to, subject: built.subject,
      excerpt: built.body, approvalId: prep.approvalId, actor: origin === 'agent' ? AGENT : origin, sourceRef: `prepared:${prep.approvalId}` }, deps);
  }

  return { ok: false, prepared: true, approvalId: prep.approvalId,
    transportDigest: prep.transportDigest, alreadyPending: !!prep.alreadyPending };
}

// ── THE ONLY FUNCTION IN THIS FILE THAT CAN REACH A BUYER ────────────────────
//
// release → digest re-check → transport (which rechecks the STOPs and the digest again, and
// claims the ledger row before the provider call).
//
// `total_emails_sent` and `last_email_at` are incremented ONLY on provider acceptance. They used
// to be incremented unconditionally beside a discarded boolean, so a refused or stopped message
// still raised the count — and that count is what the follow-up logic and the daily summary read.
async function sendApprovedBuyerEmail({ approvalId, releasedBy, currentCommercial = null, ctx: suppliedCtx = null }, deps = {}) {
  if (!approvalId) return { ok: false, reason: 'no_approval_id' };
  if (!releasedBy) return { ok: false, reason: 'no_releasing_actor' };

  let ctx = suppliedCtx;
  if (!ctx) {
    const c = await buyerEmailContext(deps, `release:${approvalId}`);
    if (!c.ok) return { ok: false, reason: c.reason, detail: c.detail };
    ctx = c.ctx;
  }

  const rel = await APPROVAL.releaseBuyerEmail(ctx, { approvalId, releasedBy, currentCommercial }, deps);
  if (!rel.released) {
    console.warn(`[buyer-email] release refused for ${approvalId}: ${rel.reason}`);
    return { ok: false, released: false, reason: rel.reason, detail: rel.detail,
      changed: rel.changed, approvalId };
  }

  const m = rel.message;
  const r = await sendEmailDetailed({
    to: m.to, subject: m.subject, html: m.html, from: m.from,
    ...(m.replyTo ? { replyTo: m.replyTo } : {}),
    ...(m.cc ? { cc: m.cc } : {}),
    workflow: 'legacy-inquiry-buyer-email', agent: AGENT,
    approvalId, expectedDigest: rel.expectedDigest,
  });

  if (!r.ok) {
    console.error(`[buyer-email] ${approvalId} released but NOT delivered: ${r.phase} — ${r.error}`);
    return { ok: false, released: true, delivered: false, approvalId,
      inquiryId: rel.inquiryId, phase: r.phase, error: r.error,
      providerResponded: !!r.providerResponded };
  }

  await recordDeliveredBuyerEmail(rel.inquiryId, {
    subject: m.subject, body: m.body, html: m.html });

  return { ok: true, released: true, delivered: true, approvalId, providerMessageId: r.id,
    inquiryId: rel.inquiryId, commercial: rel.commercial, digest: rel.expectedDigest };
}

// ── RELEASE A QUOTATION. THE ONLY PLACE `quote_sent` IS WRITTEN ──────────────
//
// `currentCommercial` is recomputed by the caller from live pricing and compared against the
// approved terms before the approval is claimed. If a pricing row moved between the decision and
// the release, this refuses rather than sending the buyer a number nobody approved.
async function releaseQuote({ approvalId, releasedBy, currentCommercial = null, ctx = null }, deps = {}) {
  const r = await sendApprovedBuyerEmail({ approvalId, releasedBy, currentCommercial, ctx }, deps);

  if (!r.ok) {
    // The status is NOT advanced. A released-but-undelivered quote stays awaiting approval, which
    // is the honest description: the human decided, and the buyer still has nothing.
    return r;
  }

  await query(`UPDATE inquiries SET status='quote_sent', updated_at=NOW() WHERE id=$1`, [r.inquiryId]);
  return { ...r, status: 'quote_sent' };
}

// Record a delivered buyer email against its inquiry. Separate from the send so the caller that
// knows WHICH inquiry does the bookkeeping — the frozen payload carries the id, but the counters
// belong to the workflow that owns the conversation, not to the transport.
async function recordDeliveredBuyerEmail(inquiryId, { subject, body, html, templateId = null }) {
  if (!inquiryId) return;
  await logMessage(inquiryId, { direction: 'outbound', sender_name: REP_NAME,
    sender_email: 'sales@abiozen.com', subject, body_text: body, body_html: html });
  await query(`UPDATE inquiries SET total_emails_sent=COALESCE(total_emails_sent,0)+1, last_email_at=NOW(), updated_at=NOW() WHERE id=$1`, [inquiryId]);
  // The one place a follow-up is counted: here, because the provider has accepted it.
  const n = Number((/^follow_up_([123])$/.exec(templateId || '') || [])[1]);
  if (n) await query('UPDATE inquiries SET followups_sent=GREATEST(COALESCE(followups_sent,0),$2) WHERE id=$1', [inquiryId, n]);
}

// ── STOREFRONT DELIVERY IS EXACTLY-ONCE (founder directive 2026-12-14 §2) ────
//
// The storefront forwards each enquiry through an outbox that RETRIES until it sees a 2xx. A
// retry after a lost response, or two deliveries racing, used to create a second inquiry (and a
// second prepared first-response approval), because every receipt minted a fresh UUID.
//
// Each storefront delivery now carries `external_ref` ("abiozen:rfq:123"). It is stored on the
// inquiry, and a PARTIAL UNIQUE INDEX on (source, external_ref) makes the second insert a no-op
// inside Postgres — atomic under concurrency, not a check-then-insert. The repeat is acknowledged
// (202) with the original inquiry id, and nothing downstream runs for it: no inbound message, no
// first-response approval, no WhatsApp, no activity entry.
//
// ADDITIVE ONLY. One nullable column and one partial index; existing rows keep NULL and the index
// ignores them. Deliveries without a ref (inbound email, older storefront builds) behave exactly
// as before.
const EXTERNAL_REF_DDL = `
  ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS external_ref TEXT;
  CREATE UNIQUE INDEX IF NOT EXISTS uq_inquiries_source_external_ref
    ON inquiries (source, external_ref) WHERE external_ref IS NOT NULL;
`;
const EXTERNAL_REF_RE = /^[A-Za-z0-9:_.-]{1,200}$/;
const INQUIRY_SOURCES = ['abiozen_form', 'email', 'apollo', 'manual'];
const inquirySource = (s) => (INQUIRY_SOURCES.includes(s) ? s : 'abiozen_form');

// The same reference with a DIFFERENT enquiry is not a retry: it is a sender bug or a reused id,
// and acknowledging it would silently drop the second buyer's request. Compared on what the
// inquiry row stores from the payload.
function externalRefConflicts(existing, data) {
  const norm = (v) => (v == null ? '' : String(v).trim().toLowerCase());
  const diffs = [];
  if (norm(existing.buyer_email) !== norm(data.buyer_email)) diffs.push('buyer_email');
  if (norm(existing.molecule_name) !== norm(data.molecule_name)) diffs.push('molecule_name');
  const said = statedQuantity(data.quantity, data.quantity_unit); const qty = said.quantity;
  const had = existing.quantity_requested == null ? null : Number(existing.quantity_requested);
  if (qty !== had) diffs.push('quantity');
  if (qty !== null && (existing.quantity_unit || null) !== said.unit) {
    diffs.push('quantity_unit');
  }
  if (data.cas_number && norm(existing.cas_number) !== norm(data.cas_number)) diffs.push('cas_number');
  if (norm(existing.buyer_company) !== norm(data.buyer_company)) diffs.push('buyer_company');
  return diffs;
}

// ── ONE WEBSITE ENQUIRY ARRIVES TWICE, BY DESIGN ─────────────────────────────
//
// The storefront delivers it here AND emails an alert to sales@, which the mailbox poll reads. Both carry the
// same reference, in the alert signed (office/enquiry-reference.js), and the unique index on
// (source, external_ref) decides which one is first. That is the ONLY way two deliveries become one enquiry.
//
// The same buyer asking twice for the same amount of the same product is two enquiries. An alert without a
// valid reference is kept as its own record, handled by a person, and listed beside what it may duplicate.
const REFERENCE = require('../office/enquiry-reference');
const { statedQuantity, inKg } = require('../quantity-unit');

/** The company whose storefront and mailbox delivered this. Null when it is not one active company. */
async function owningCompany(slug) {
  return ((await query(`SELECT id FROM companies WHERE slug=$1 AND status='active'`, [slug])).rows[0] || {}).id || null;
}

/** The reference is already recorded. Decide what the second delivery means; nothing downstream runs for it. */
async function secondDelivery(seen, data, externalRef, companyId) {
  if (seen.company_id && companyId !== seen.company_id) {
    throw Object.assign(new Error('external_ref does not belong to this company'), { status: 400 });
  }
  const conflict = data.own_alert ? [] : externalRefConflicts(seen, data);
  const otherBuyer = !same(seen.buyer_email, data.buyer_email);
  let now = seen;
  if (!data.own_alert && seen.from_own_alert && !otherBuyer) {
    // The alert came first and was read by a model; the storefront's own fields come now. What the alert did
    // not say is filled in. What it said differently is not overwritten.
    const say = statedQuantity(data.quantity, data.quantity_unit);
    await query(`UPDATE inquiries SET molecule_name=COALESCE(molecule_name,$2), cas_number=COALESCE(cas_number,$3),
        buyer_name=COALESCE(buyer_name,$4), buyer_company=COALESCE(buyer_company,$5), country=COALESCE(country,$6),
        intended_use=COALESCE(intended_use,$7), quantity_unit=CASE WHEN quantity_requested IS NULL THEN $9 ELSE COALESCE(quantity_unit,$9) END,
        quantity_requested=COALESCE(quantity_requested,$8), updated_at=NOW() WHERE id=$1`,
    [seen.id, data.molecule_name || null, data.cas_number || null, data.buyer_name || null, data.buyer_company || null, data.country || null,
      data.intended_use || null, say.quantity, say.unit]);
    now = (await query('SELECT * FROM inquiries WHERE id=$1', [seen.id])).rows[0];
  }
  // Whichever came first, the two must agree on who asked for how much of what. If they do not, neither is
  // believed: a person compares them, and until then nothing is prepared, sourced or quoted from this record.
  // Compared with what the first one itself said: a CAS number just filled in from the second would vouch for
  // any product name. A missing unit is the exception; filling it in is what the storefront's fields are for.
  const differ = contradictions({ ...seen, quantity_requested: now.quantity_requested, quantity_unit: now.quantity_unit }, data);
  if (Object.keys(differ).length && seen.status !== 'spam') await holdForComparison(seen.id, externalRef, differ);
  const kept = data.own_alert || (seen.from_own_alert && !otherBuyer) ? [] : conflict; // 409 only for the storefront
  return { id: seen.id, duplicate: true, conflict: kept, differ: Object.keys(differ), spam: seen.status === 'spam' };
}

const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
const letters = (v) => String(v || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]/gu, '');

/** What two deliveries of one reference say differently: { fact: [recorded, second] }. A fact only one of
 * them states is a gap, not a contradiction. */
function contradictions(had, said) {
  const out = {}; const both = (a, b) => letters(a) !== '' && letters(b) !== '';
  if (both(had.buyer_email, said.buyer_email) && !same(had.buyer_email, said.buyer_email)) out.buyer_email = [had.buyer_email, said.buyer_email];
  if (both(had.buyer_company, said.buyer_company) && letters(had.buyer_company) !== letters(said.buyer_company)) out.buyer_company = [had.buyer_company, said.buyer_company];
  const cas = both(had.cas_number, said.cas_number);
  if (cas && !same(had.cas_number, said.cas_number)) out.cas_number = [had.cas_number, said.cas_number];
  // One CAS number is one substance, under whichever of its names.
  if (both(had.molecule_name, said.molecule_name) && letters(had.molecule_name) !== letters(said.molecule_name)
    && !(cas && !out.cas_number)) out.product = [had.molecule_name, said.molecule_name];
  const a = statedQuantity(had.quantity_requested, had.quantity_unit); const b = statedQuantity(said.quantity, said.quantity_unit);
  const words = (x) => (x.quantity === null ? 'not readable' : `${x.quantity} ${x.unit || '(no unit)'}`);
  const kg = (x) => (x.unit === null ? null : Number(inKg(x.quantity, x.unit).toPrecision(9)));
  // A quote form always asks for the amount. When the storefront could not read it, a model's reading of the
  // alert is not a better source.
  const unread = had.from_own_alert && !said.own_alert && /rfq/.test(String(said.source || ''));
  if (a.quantity !== null && (b.quantity !== null ? kg(a) !== kg(b) || (kg(a) === null && a.quantity !== b.quantity) : unread)) out.quantity = [words(a), words(b)];
  return out;
}

const COMPARE = 'enquiry_details_differ';
/** Hand the enquiry to a person, then list why. In that order, so that a failure in between leaves it held. */
async function holdForComparison(id, externalRef, differ, reason = 'the two deliveries of this enquiry give different details') {
  const subject = `inquiry:${id}`;
  const items = (await query(`SELECT id, status, action_payload FROM approval_queue WHERE action_type=$1 AND subject_key=$2 ORDER BY created_at`, [COMPARE, subject])).rows;
  const told = (x) => JSON.parse(x.action_payload || '{}').recorded_then_second_delivery || {};
  const isNew = (x) => Object.entries(differ).some(([k, v]) => JSON.stringify((told(x)[k] || [])) !== JSON.stringify(v));
  if (items.some((x) => !isNew(x))) return; // waiting, or a person has already decided exactly this
  const st = await CONVERSATION.stateOf(id);
  if (st && st.handling === 'agent') await CONVERSATION.setHandling(id, { action: 'take_over', by: AGENT, reason });
  const waiting = items.find((x) => x.status === 'pending');
  const all = { ...(waiting ? told(waiting) : {}), ...differ };
  const payload = { inquiry_id: id, external_ref: externalRef, recorded_then_second_delivery: all,
    task: `${reason[0].toUpperCase()}${reason.slice(1)}: ${Object.keys(all).join(', ')}. Compare the storefront record with the alert, ask the buyer if needed, then resolve this item. Until then nothing is sourced or quoted for it.` };
  if (waiting) await query(`UPDATE approval_queue SET action_payload=$2 WHERE id=$1 AND status='pending'`, [waiting.id, JSON.stringify(payload)]);
  else await enqueueApproval({ agent_name: AGENT, action_type: COMPARE, priority: 'HIGH', subject_key: subject, action_payload: payload });
}
/** Are this enquiry's facts still in dispute? */
const inDispute = async (id) => (await query(`SELECT 1 FROM approval_queue WHERE status='pending' AND action_type=$1 AND subject_key=$2 LIMIT 1`,
  [COMPARE, `inquiry:${id}`])).rows.length > 0;
const DISPUTED = 'the two deliveries of this enquiry give different details, and nobody has compared them yet';


/** Every unproven alert from this buyer gets one review item naming what it may duplicate. Nothing is merged. */
// Only inside the company that owns the alert: another company's enquiry from the same buyer is neither
// compared nor mentioned. Records without a company are left out too, because whose they are is not known.
async function flagUnprovenAlerts(buyerEmail, companyId, reason = null) {
  if (!buyerEmail || !companyId) return;
  const rows = (await query(`SELECT id, external_ref, molecule_name, quantity_requested, quantity_unit, created_at, status FROM inquiries
      WHERE LOWER(buyer_email)=LOWER($1) AND company_id=$2 AND created_at::timestamptz > NOW() - INTERVAL '30 days' ORDER BY created_at`, [buyerEmail, companyId])).rows;
  const unproven = (await query(`SELECT id FROM inquiries WHERE LOWER(buyer_email)=LOWER($1) AND company_id=$2 AND from_own_alert AND external_ref IS NULL
      AND created_at::timestamptz > NOW() - INTERVAL '30 days'`, [buyerEmail, companyId])).rows.map((r) => r.id);
  for (const id of unproven) {
    const may = rows.filter((r) => r.id !== id).map((r) => ({ inquiry_id: r.id, reference: r.external_ref, product: r.molecule_name,
      quantity: r.quantity_requested == null ? null : `${r.quantity_requested} ${r.quantity_unit || '(no unit)'}`, received: r.created_at, status: r.status }));
    const task = may.length ? `This website alert has no valid reference. It may be a copy of ${may.length} other enquir${may.length === 1 ? 'y' : 'ies'} from the same buyer. Compare them and close the copy.`
      : 'This website alert has no valid reference, so it could not be matched to a submission. Check it against the storefront.';
    const open = (await query(`SELECT id, action_payload FROM approval_queue WHERE action_type='enquiry_possible_duplicate' AND subject_key=$1
        ORDER BY (status='pending') DESC LIMIT 1`, [`inquiry:${id}`])).rows[0];
    if (!open) {
      await enqueueApproval({ agent_name: AGENT, action_type: 'enquiry_possible_duplicate', priority: 'HIGH', subject_key: `inquiry:${id}`,
        action_payload: { inquiry_id: id, reason: reason || 'no_reference', may_duplicate: may, task } });
    } else {
      const was = JSON.parse(open.action_payload || '{}');
      await query(`UPDATE approval_queue SET action_payload=$2 WHERE id=$1 AND status='pending'`, [open.id, JSON.stringify({ ...was, may_duplicate: may, task })]);
    }
  }
}

// ── Function 1 — receive an inquiry ───────────────────────────────────────────
//
// Split in two so the storefront route can RECORD synchronously (and so know, before it
// acknowledges, whether this is a first delivery, a repeat or a conflict) and run the slow part —
// the AI first response — in the background, as before.
//
// recordInquiry: the row, the inbound message, the spam verdict. Fast; no model call.
// Returns { id, duplicate, conflict: [fields], spam }.
async function recordInquiry(data) {
  const molecule = data.molecule_name || null;
  const source = inquirySource(data.source);
  const externalRef = data.external_ref || null;
  if (externalRef !== null && !EXTERNAL_REF_RE.test(externalRef)) {
    throw Object.assign(new Error('invalid external_ref'), { status: 400 });
  }
  // A reference belongs to the company whose storefront made it; another company's is refused, not matched.
  const slug = data.company_slug || REFERENCE.COMPANY;
  if (externalRef !== null && !externalRef.startsWith(`${slug}:`)) {
    throw Object.assign(new Error('invalid external_ref'), { status: 400 });
  }
  const companyId = await owningCompany(slug);
  if (externalRef !== null) {
    const seen = (await query(
      'SELECT * FROM inquiries WHERE source=$1 AND external_ref=$2', [source, externalRef])).rows[0];
    if (seen) return secondDelivery(seen, data, externalRef, companyId);
  }
  const unproven = !!data.own_alert && externalRef === null;
  const pricing = await findPricing(molecule, data.cas_number);
  const buyerType = data.buyer_type || classifyBuyer(data.buyer_company, data.buyer_email);
  const { quantity: qty, unit } = statedQuantity(data.quantity, data.quantity_unit);
  const qtyKg = inKg(qty, unit);
  const isHot = /semaglutide|tirzepatide|liraglutide|glp|osimertinib|ibrutinib|lenalidomide|abiraterone|onco/i.test(molecule || '') || (qtyKg && qtyKg > 1);
  const priority = isHot ? 'high' : 'medium';

  // SPAM GATE — runs before anything is sent. A match is recorded as an inquiry with
  // status 'spam' so it stays auditable, but gets no reply, no WhatsApp and no
  // escalation. Substance (molecule/quantity/company) always wins — see inquiry-spam.js.
  const ctx = data.spam_context || {};
  const verdict = classifyInquirySpam({
    subject: ctx.subject,
    body: ctx.body || data.message,
    fromName: ctx.from_name != null ? ctx.from_name : data.buyer_name,
    fromEmail: ctx.from_email || data.buyer_email,
    molecule,
    quantity: qty,
    company: data.buyer_company,
    weEverEmailed: ctx.we_ever_emailed,
    employeeNames: await employeeNames(),
  });

  const id = crypto.randomUUID();
  const params = [id, molecule, data.cas_number || pricing?.cas_number || null, data.buyer_name || null, data.buyer_email || null,
    data.buyer_company || null, buyerType, data.country || null, data.intended_use || null, qty, unit,
    priority, source, externalRef, companyId, !!data.own_alert, unproven ? 'person' : 'agent',
    unproven ? 'a website alert without a valid reference' : null];
  // ON CONFLICT only when a ref is present: a delivery without one never touches the index.
  const inserted = (await query(
    `INSERT INTO inquiries (id, molecule_name, cas_number, buyer_name, buyer_email, buyer_company, buyer_type,
       country, intended_use, quantity_requested, quantity_unit, status, priority, source, external_ref,
       company_id, from_own_alert, handling, handling_reason, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,${verdict.spam ? "'spam'" : "'new'"},$12,$13,$14,$15,$16,$17,$18,NOW(),NOW())
     ${externalRef !== null ? 'ON CONFLICT (source, external_ref) WHERE external_ref IS NOT NULL DO NOTHING' : ''}
     RETURNING id`,
    params)).rows[0];
  if (!inserted) {
    // Lost the race to a concurrent delivery of the same ref. That one owns every side effect.
    const seen = (await query(
      'SELECT * FROM inquiries WHERE source=$1 AND external_ref=$2', [source, externalRef])).rows[0];
    return secondDelivery(seen, data, externalRef, companyId);
  }

  // Log the buyer's inbound message (the form message). Best-effort: the inquiry is recorded, and
  // failing the delivery here would make the sender retry into the duplicate path above.
  if (data.message) {
    await logMessage(id, { direction: 'inbound', sender_name: data.buyer_name, sender_email: data.buyer_email, subject: `Inquiry: ${molecule || 'GMP API'}`, body_text: data.message })
      .catch((e) => console.error(`[inquiry] inbound message not logged for ${id}:`, e.message));
  }

  if (verdict.spam) {
    await logAgentActivity({ agent_name: AGENT, action_type: 'inquiry_spam_blocked', user_id: null,
      reasoning: `Blocked inbound as spam from ${data.buyer_email}: ${verdict.reasons.join(', ')}. No reply sent, no escalation.`,
      source_kpi: 'kpi-sg-sales', output_summary: `inquiry=${id} status=spam reasons=${verdict.reasons.join('|')}`.slice(0, 300) }).catch(() => {});
    console.log(`[inquiry] spam blocked ${data.buyer_email} — ${verdict.reasons.join(', ')}`);
  }
  if (!verdict.spam && (unproven || externalRef !== null)) {
    await flagUnprovenAlerts(data.buyer_email, companyId, data.reference_problem).catch((e) => console.error(`[inquiry] ${id}: possible duplicates not listed: ${e.message}`));
  }
  return { id, duplicate: false, conflict: [], spam: !!verdict.spam, priority, unproven };
}

// followUpInquiry: what a NEW, non-spam inquiry triggers. Never called for a repeat delivery.
async function followUpInquiry(id, data, { priority } = {}) {
  const molecule = data.molecule_name || null;
  const { quantity: qty, unit } = statedQuantity(data.quantity, data.quantity_unit);
  // Immediate first response (satisfies the "within 5 minutes" SLA).
  await CONVERSATION.record({ inquiryId: id, direction: 'in', kind: 'enquiry', counterparty: data.buyer_email,
    subject: `${molecule || 'Product not stated'}${qty ? `, ${qty} ${unit || '(no unit stated)'}` : ''}`, excerpt: data.message || null,
    actor: data.buyer_email || 'unknown', sourceRef: `enquiry:${id}` });
  const alarm = CONVERSATION.inboundAlarm(`${data.message || ''}\n${data.full_text || ''}`);
  if (alarm) {
    await CONVERSATION.record({ inquiryId: id, direction: 'control', kind: alarm.kind, counterparty: data.buyer_email,
      excerpt: `Matched "${alarm.matched}". Nothing was answered or acted on.`, actor: AGENT });
    await CONVERSATION.setHandling(id, { action: alarm.handling === 'stopped' ? 'stop' : 'take_over', by: AGENT, reason: alarm.kind });
  } else await sendFirstResponse(id).catch(e => console.error('[inquiry] first response failed:', e.message));

  // WhatsApp Naresh.
  const naresh = await getNaresh();
  if (naresh.whatsapp_number) {
    await sendWhatsApp(naresh.whatsapp_number,
      `📩 New inquiry: ${data.buyer_name || 'Buyer'} at ${data.buyer_company || '?'} for ${molecule || 'a molecule'} — ${qty ? qty + unit : 'qty TBD'}`,
      { user_id: naresh.id || null, message_type: 'inquiry' }).catch(() => {});
  }
  await logAgentActivity({ agent_name: AGENT, action_type: 'inquiry_received', user_id: null,
    reasoning: `New inquiry from ${data.buyer_company || data.buyer_email} for ${molecule} (${priority || 'medium'}).`,
    source_kpi: 'kpi-sg-sales', output_summary: `inquiry=${id} molecule=${molecule} priority=${priority || 'medium'}` }).catch(() => {});
  return id;
}

// The whole receipt, in one call — the contract every other caller (inbound email) relies on.
async function receiveInquiry(data) {
  const rec = await recordInquiry(data);
  if (rec.duplicate || rec.spam) return rec.id;
  if (rec.unproven) {
    // Announced and left to a person: a letter from here could be the second one to the same enquiry.
    await CONVERSATION.record({ inquiryId: rec.id, direction: 'in', kind: 'enquiry', counterparty: data.buyer_email,
      subject: data.molecule_name || 'Product not stated', excerpt: `Website alert without a valid reference (${data.reference_problem || 'no_reference'}). ${data.message || ''}`,
      actor: data.buyer_email || 'unknown', sourceRef: `enquiry:${rec.id}` });
    return rec.id;
  }
  if (data.sender_confirmed) await confirmSender(rec.id, data.buyer_email);
  return followUpInquiry(rec.id, data, rec);
}

// ── Function 2 — first response ───────────────────────────────────────────────
// ── A REPLY A PERSON WROTE, THROUGH THE SAME DOOR AS ONE THE AGENT WROTE ─────
//
// Founder directive 2026-12-12 §2: owner-written email must not become a side channel. Until now
// the only way into a buyer_email approval was text the agent generated, so a corrected reply had
// to be sent by hand from a mailbox, outside the approval record and the inquiry thread.
//
// This is not a second sender. It calls sendAndLog — the same prepare step every agent reply
// uses — so the letter is frozen, digested, queued in office_approvals for a decision, logged on
// the inquiry as outbound_pending, and still refused at transmission by the external-email HOLD.
// The only difference is where the words came from, and the approval reason says so.
const REVIEWED_REFUSED_STATUSES = new Set(['spam', 'test_data']);
async function prepareReviewedReply(inquiryId, { subject, body, preparedBy } = {}) {
  const inq = (await query('SELECT * FROM inquiries WHERE id=$1', [inquiryId])).rows[0];
  if (!inq) return { ok: false, status: 404, error: 'inquiry not found' };
  if (REVIEWED_REFUSED_STATUSES.has(inq.status)) {
    return { ok: false, status: 409, error: `inquiry is marked ${inq.status}; nothing is prepared for it` };
  }
  const subj = String(subject || '').trim() || inquirySubject(inq);
  const text = String(body || '').trim();
  if (subj.length > 200) return { ok: false, status: 400, error: 'subject is longer than 200 characters' };
  if (text.length < 40) return { ok: false, status: 400, error: 'the reply must be at least 40 characters' };
  const pricing = await findPricing(inq.molecule_name, inq.cas_number);
  const isResearch = productType(pricing, inq.molecule_name) === 'research_chemical';
  const prep = await sendAndLog(inq, {
    subject: subj, body: text, productTypeLabel: labelFor(pricing, isResearch), origin: preparedBy || 'a colleague',
    reason: `reviewed reply prepared by ${preparedBy || 'unknown'} for inquiry ${inq.id} (${inq.buyer_email})`,
  });
  if (!prep || !prep.prepared) {
    return { ok: false, status: 422, error: (prep && (prep.detail || prep.reason)) || 'not prepared' };
  }
  return { ok: true, approvalId: prep.approvalId, alreadyPending: !!prep.alreadyPending, sent: false };
}

async function sendFirstResponse(inquiryId) {
  const inq = (await query('SELECT * FROM inquiries WHERE id=$1', [inquiryId])).rows[0];
  if (!inq) return { error: 'inquiry not found' };
  if (inq.status === 'spam') return { skipped: 'spam' };
  // ── THE FIRST REPLY QUALIFIES; IT DOES NOT SELL ─────────────────────────────
  //
  // On 2026-12-12 a model-written first reply claimed GMP availability, a 30-day lead time and a free
  // sample, none of it true. It then only asked questions, but a person still had to read every one.
  // It is now an approved wording: it asks for what a quotation needs and states nothing about supply.
  const r = await sendTemplate(inq, 'first_reply');
  await query(`UPDATE inquiries SET status='in_conversation', updated_at=NOW() WHERE id=$1 AND status='new'`, [inquiryId]);
  return { sent: r.sent === true, prepared: !!r.prepared, reason: r.reason || r.held || null };
}

async function logReply(inquiryId, action, extra = '') {
  await logAgentActivity({ agent_name: AGENT, action_type: 'inquiry_reply_handled', user_id: null,
    reasoning: `Handled reply on inquiry ${inquiryId}: ${action}. ${extra}`.trim(),
    source_kpi: 'kpi-sg-sales', output_summary: `inquiry=${inquiryId} action=${action}` }).catch(() => {});
}

// Atomically claim "we are replying to this Gmail message". Returns true if this
// is the first time (proceed) or false if it was already replied to (skip). The
// poll pre-inserts each message id with replied_at NULL, so the UPDATE wins the
// race; a manual reply with no prior row is claimed via the INSERT.
async function claimReply(messageId) {
  if (!messageId) return true;
  const upd = await query(`UPDATE processed_emails SET replied_at=NOW() WHERE id=$1 AND replied_at IS NULL RETURNING id`, [messageId]);
  if (upd.rows.length) return true;
  const ins = await query(`INSERT INTO processed_emails (id, source, replied_at, processed_at) VALUES ($1,'reply',NOW(),NOW()) ON CONFLICT (id) DO NOTHING RETURNING id`, [messageId]);
  return ins.rows.length > 0;
}

// Stage 8 — deterministic hard-escalation triggers. Returns a reason or null.
function escalationReason(inq, text, msgCount) {
  const t = String(text || '');
  if ((inq.order_value_usd || 0) > ESCALATE_ABOVE) return `order value $${Number(inq.order_value_usd).toLocaleString()} exceeds the $${ESCALATE_ABOVE.toLocaleString()} auto-quote ceiling`;
  const kw = t.match(ESCALATION_KEYWORDS);
  if (kw) return `buyer raised a sensitive/complex topic or requested a call ("${kw[0]}")`;
  if (SANCTIONED_COUNTRIES.test(`${t} ${inq.country || ''}`)) return 'export-controlled destination — manual review required';
  if (inq.kyb_status === 'flagged') return 'KYB flagged high risk';
  if ((msgCount || 0) >= 4 && !['accepted', 'payment_pending', 'payment_received', 'in_production', 'shipped', 'completed'].includes(inq.status)) return '4+ buyer exchanges without acceptance';
  return null;
}

// ── Function 3 — process an inbound reply (full stage machine) ─────────────────
async function processInboundReply(inquiryId, emailText, { dryRun = false, messageId, autoReply = false } = {}) {
  const inq = (await query('SELECT * FROM inquiries WHERE id=$1', [inquiryId])).rows[0];
  if (!inq) return { error: 'inquiry not found' };
  // Once an inquiry is spam, later messages on the thread never get a reply either.
  if (inq.status === 'spam') return { skipped: 'spam' };

  // BUG 2 — dedup by Gmail message id: if we've already replied to this exact
  // message, skip entirely (no inbound log, no Claude call, no email sent).
  if (!dryRun && messageId && !(await claimReply(messageId))) {
    return { skipped: true, reason: 'duplicate — already replied to this Gmail message' };
  }

  if (!dryRun) await logMessage(inquiryId, { direction: 'inbound', sender_name: inq.buyer_name, sender_email: inq.buyer_email, subject: `Re: ${moleculeLabel(inq.molecule_name) || 'API inquiry'}`, body_text: emailText });

  const text = String(emailText || '');
  if (!dryRun) {
    // ── RECORDED AND ANNOUNCED BEFORE ANYTHING IS DECIDED ABOUT IT ─────────
    const alarm = autoReply ? null : CONVERSATION.inboundAlarm(text);
    await CONVERSATION.record({ inquiryId, direction: 'in', kind: autoReply ? 'auto_reply' : 'received', counterparty: inq.buyer_email,
      subject: (text.match(/^Subject: (.*)$/m) || [])[1] || null, excerpt: CONVERSATION.newWords(text).replace(/^Subject: .*\n+/, ''),
      actor: inq.buyer_email || 'unknown', sourceRef: messageId ? `mail:${messageId}` : null });
    // They wrote, so a follow-up that was waiting is no longer owed.
    if (!autoReply) await query('UPDATE inquiries SET followup_prepared=COALESCE(followups_sent,0) WHERE id=$1', [inquiryId]);
    // An out-of-office message is not an answer, and answering it can start a loop between two machines.
    if (autoReply) return { intent: 'auto_reply', action: 'recorded' };
    // ── A MESSAGE CANNOT INSTRUCT US ABOUT MONEY OR ACCESS ─────────────────
    //
    // Checked before the acceptance step and before any model reads it. The agent does nothing except
    // hand the conversation to a person and say why.
    if (alarm) {
      await CONVERSATION.record({ inquiryId, direction: 'control', kind: alarm.kind, counterparty: inq.buyer_email,
        excerpt: `Matched "${alarm.matched}". Nothing was answered or acted on.`, actor: AGENT });
      await CONVERSATION.setHandling(inquiryId, { action: alarm.handling === 'stopped' ? 'stop' : 'take_over', by: AGENT, reason: alarm.kind });
      await logReply(inquiryId, alarm.kind);
      return { intent: 'needs_human', action: alarm.kind, handling: alarm.handling };
    }
    const st = await CONVERSATION.stateOf(inquiryId);
    if (st && st.handling !== 'agent') {
      await logReply(inquiryId, `recorded_for_${st.handling}`);
      return { intent: 'needs_human', action: 'recorded', handling: st.handling };
    }
  }
  const inbound = (await query(`SELECT COUNT(*) FILTER (WHERE direction='inbound')::int c FROM inquiry_messages WHERE inquiry_id=$1`, [inquiryId])).rows[0].c;
  const quoted = ['quote_sent', 'negotiating'].includes(inq.status);

  // BUG 1 — Stage 6 acceptance is checked FIRST: an "ACCEPTED" on a quoted
  // inquiry must always route to payment, never to escalation or negotiation.
  if (quoted && ACCEPT_KEYWORDS.test(text)) {
    if (dryRun) return { intent: 'accepted' };
    const r = await handleAcceptance(inquiryId);
    await logReply(inquiryId, 'accepted', `ref ${r.ref} total $${r.total}`);
    return { intent: 'accepted', action: 'accepted', ...r };
  }
  // Stage 8 — hard escalation.
  const escReason = escalationReason(inq, text, inbound);
  if (escReason) {
    if (dryRun) return { intent: 'needs_human', reason: escReason };
    await escalateToHuman(inquiryId, escReason, { tellBuyer: !/export-controlled/.test(escReason) });
    await logReply(inquiryId, 'escalated', escReason);
    return { intent: 'needs_human', action: 'escalated', reason: escReason };
  }
  // Stage 5 — negotiation (only after a quote).
  if (quoted && NEGOTIATE_KEYWORDS.test(text)) {
    if (dryRun) return { intent: 'negotiating' };
    const r = await handleNegotiation(inquiryId, text);
    await logReply(inquiryId, r.action);
    return { intent: 'negotiating', action: r.action };
  }

  // Stages 2-4 — Claude-driven qualify → KYB → quote.
  // ── A DRAFT IS LABELLED AS ONE IN THE MODEL'S OWN PROMPT ─────────────────
  //
  // This fed `[${m.direction}]` straight into the prompt, so after S2 the thread handed to the
  // model contained `[outbound_pending] Dear Buyer, please find quotation QT-… ` — a letter the
  // buyer has never received, in the position where every other line IS something they received.
  // The model would then quite reasonably write "as I mentioned in my quotation" to somebody who
  // has seen no quotation.
  //
  // 'outbound_pending' means nothing to a model. The label has to say what it means.
  const history = (await query('SELECT direction, body_text FROM inquiry_messages WHERE inquiry_id=$1 ORDER BY created_at', [inquiryId])).rows
    .map((m) => {
      const label = m.direction === 'outbound_pending'
        ? 'DRAFT — AWAITING HUMAN APPROVAL, THE BUYER HAS NOT RECEIVED THIS'
        : m.direction;
      return `[${label}] ${String(m.body_text || '').slice(0, 500)}`;
    }).join('\n');
  const pricing = await findPricing(inq.molecule_name, inq.cas_number);
  const isResearch = productType(pricing, inq.molecule_name) === 'research_chemical';
  const ptl = labelFor(pricing, isResearch);
  const kybDone = ['passed', 'provided'].includes(inq.kyb_status);
  const supplyLine = isResearch
    ? 'This is a RESEARCH CHEMICAL (research use only). VERIFIED FACTS: none. Do not state purity, stock, documents, price or lead time; say they will be confirmed with the formal quotation.'
    : 'VERIFIED FACTS: none. Sourcing, grade, GMP status, documentation, price and lead time are NOT confirmed — do not state any of them; say they will be confirmed with the formal quotation.';
  const { data } = await callClaude(
    `You are ${REP_NAME}, ${REP_TITLE} at Abiozen, handling an email inquiry for ${moleculeLabel(inq.molecule_name) || 'an unnamed API (the buyer never said which molecule)'} with a ${isResearch ? 'research/academic' : 'pharma procurement'} buyer. Decide the next step from the thread and their latest reply.

Thread:
${history}

Buyer's latest reply:
"""${text.slice(0, 3000)}"""

${supplyLine}
Compliance/KYB status: ${kybDone ? 'already collected — you may proceed to a quote' : 'NOT yet collected — before quoting a NEW client we must collect company name/website, country, intended use, and any licenses'}.

Choose "intent":
- "needs_kyb": requirements are clear enough to quote (they've given a quantity and intended use) BUT KYB is not yet collected.
- "kyb_provided": the buyer's latest reply supplies the KYB details (company/website, country, use, licenses).
- "ready_for_quote": requirements clear AND (KYB already collected OR provided in this reply).
- "still_qualifying": still gathering the quantity/grade/documentation requirements.
- "needs_human": buyer explicitly wants a human, or asks something we shouldn't answer autonomously.

${VOICE}

Return ONLY JSON:
{"intent":"needs_kyb|kyb_provided|ready_for_quote|still_qualifying|needs_human","reason":"one line","kyb":{"company":"","website":"","country":"","intended_use":"","licenses":""},"missing":["only from: organisation, website, end_user, intended_use, specification, grade, documents, quantity, delivery_country, timeline"],"buyer_asked_something":true,"reply_body":"the email body to send next, in the Voice above — for still_qualifying/ready_for_quote only; answer using ONLY facts stated above, never invent prices/docs"}`,
    { maxTokens: 1400, json: true });
  const intent = data?.intent || 'still_qualifying';
  const replyBody = data?.reply_body || 'Thank you for your reply — let me pull the details together and come right back to you.';
  if (dryRun) return { intent, reason: data?.reason, reply_preview: String(replyBody).slice(0, 300) };

  let action = intent;
  if (intent === 'needs_human') {
    await escalateToHuman(inquiryId, data?.reason || 'buyer requested a human');
    action = 'escalated';
  } else if (intent === 'needs_kyb') {
    await sendTemplate(inq, 'missing_details', { details: ['organisation', 'website', 'intended_use', 'delivery_country'] });
    await query(`UPDATE inquiries SET status='kyb_pending', updated_at=NOW() WHERE id=$1`, [inquiryId]);
    action = 'kyb_requested';
  } else if (intent === 'kyb_provided' || intent === 'ready_for_quote') {
    const k = data?.kyb || {};
    await query(
      // 'provided', not 'passed'. A model reading the buyer's own words cannot approve the buyer
      // (founder, 21 Dec 2026: AI buyer approvals are suggestions until a person reviews them).
      `UPDATE inquiries SET kyb_status=CASE WHEN kyb_status='passed' THEN 'passed' ELSE 'provided' END,
         status='kyb_provided', updated_at=NOW(),
         buyer_company=COALESCE(NULLIF($2,''), buyer_company),
         country=COALESCE(NULLIF($3,''), country),
         intended_use=COALESCE(NULLIF($4,''), intended_use)
       WHERE id=$1`,
      [inquiryId, k.company || '', k.country || '', k.intended_use || '']);
    // Send exactly ONE email: the formal quote is the response. Only if the
    // molecule can't be priced do we fall back to the conversational note, so the
    // buyer always gets one — and only one — reply.
    const q = await generateQuote(inquiryId);
    if (q && q.error) {
      if (data && data.buyer_asked_something === false) await sendTemplate(inq, 'details_received');
      else await sendAndLog(inq, { subject: inquirySubject(inq), body: replyBody, productTypeLabel: ptl });
      action = 'replied_no_pricing';
    } else {
      action = 'quoted';
    }
  } else {
    // Asking for a missing detail is a template. Answering a question is a person's decision, so any
    // reply the model wrote waits for approval.
    const missing = (Array.isArray(data?.missing) ? data.missing : []).filter((k) => Object.prototype.hasOwnProperty.call(TEMPLATE.DETAILS, k));
    if (data && data.buyer_asked_something === false && missing.length) await sendTemplate(inq, 'missing_details', { details: missing });
    else await sendAndLog(inq, { subject: inquirySubject(inq), body: replyBody, productTypeLabel: ptl });
    await query(`UPDATE inquiries SET status='in_conversation', updated_at=NOW() WHERE id=$1 AND status IN ('new','in_conversation')`, [inquiryId]);
  }
  await logReply(inquiryId, action);
  return { intent, action };
}

// Stage 3 — send the KYB / compliance request (verbatim block, company voice).
// Stage 5 — negotiation. First push → a time-boxed counter-offer; second → human.
async function handleNegotiation(inquiryId, text) {
  const inq = (await query('SELECT * FROM inquiries WHERE id=$1', [inquiryId])).rows[0];
  if (inq.status === 'negotiating') {
    await escalateToHuman(inquiryId, 'buyer still pushing on price after a counter-offer');
    return { action: 'escalated' };
  }
  const pricing = await findPricing(inq.molecule_name, inq.cas_number);
  const ptl = productTypeLabelFor(pricing, inq.molecule_name);
  const quote = (await query(`SELECT * FROM inquiry_quotes WHERE inquiry_id=$1 ORDER BY created_at DESC LIMIT 1`, [inquiryId])).rows[0];
  const discountPct = 5;
  const qtyStr = inq.quantity_requested ? `${inq.quantity_requested}${inq.quantity_unit}` : 'your quantity';
  const newUnit = quote ? Math.round(quote.unit_price_usd * (1 - discountPct / 100)) : null;
  const newTotal = quote ? Math.round(quote.total_price_usd * (1 - discountPct / 100)) : null;
  // An automatic discount may not break the margin floor, and without documented cost nobody knows.
  const evidence = QUOTE_EVIDENCE.assessQuoteEvidence({ pricing, qtyKg: quote && quote.quantity_kg, total: newTotal });
  if (!evidence.ok) {
    await escalateToHuman(inquiryId, `buyer asked for a lower price; no automatic offer: ${evidence.detail}`);
    return { action: 'escalated' };
  }
  const body = `Hi ${inq.buyer_name || 'there'},\n\nI understand — let me see what I can do. For your quantity of ${qtyStr}, I can offer a ${discountPct}% discount${newUnit ? ` (bringing it to $${newUnit.toLocaleString()}/kg, roughly $${newTotal.toLocaleString()} all-in)` : ''} if you can confirm the order within 7 days. Does that work for you?\n\nI'd genuinely like to make this happen — just say the word and I'll lock it in.\n\nWarm regards,\n${REP_NAME}`;
  await sendAndLog(inq, { subject: inquirySubject(inq), body, productTypeLabel: ptl });
  if (newTotal) await query(`UPDATE inquiries SET order_value_usd=$2 WHERE id=$1`, [inquiryId, newTotal + 0]).catch(() => {});
  await query(`UPDATE inquiries SET status='negotiating', updated_at=NOW() WHERE id=$1`, [inquiryId]);
  return { action: 'counter_offered' };
}

// Stage 6 — acceptance: create a Stripe payment link for the 50% advance and send
// the secure-payment email. Order creation + team notifications happen on the
// Stripe webhook (confirmPayment) when the payment actually clears.
// Exactly 'enabled'. Anything else — unset, 'true', '1', a typo — is off: a switch that money moves
// through fails closed.
const cardPaymentLinksEnabled = (env = process.env) => env.PLAYNEXA_CARD_PAYMENT_LINKS === 'enabled';

async function handleAcceptance(inquiryId) {
  const inq = (await query('SELECT * FROM inquiries WHERE id=$1', [inquiryId])).rows[0];
  if (!inq) return { error: 'inquiry not found' };
  const quote = (await query(`SELECT * FROM inquiry_quotes WHERE inquiry_id=$1 ORDER BY created_at DESC LIMIT 1`, [inquiryId])).rows[0];
  const total = Math.round(inq.order_value_usd || (quote ? quote.total_price_usd : 0));
  const advance = Math.round(total * 0.5);
  const balance = total - advance;
  const ref = inq.quote_ref || quoteRef(inquiryId);
  const lead = quote?.lead_time_days || 30;
  const pricing = await findPricing(inq.molecule_name, inq.cas_number);
  const ptl = productTypeLabelFor(pricing, inq.molecule_name);
  const qtyStr = `${inq.quantity_requested || ''}${inq.quantity_unit || ''}`;

  // ── CARD PAYMENT LINKS ARE OFF UNLESS SEPARATELY AUTHORIZED (founder directive 2026-12-16) ──
  //
  // A buyer replying "ACCEPTED" used to create a live Stripe Payment Link here automatically, with
  // PlayNexa's own key — outside Abiozen's card controls (storefront kill switch, pilot buyers and
  // packs, Stripe business review). No link is created unless PLAYNEXA_CARD_PAYMENT_LINKS is exactly
  // 'enabled'. Acceptance, the order record, invoicing on payment (markPaymentReceived), non-card
  // payment collection, reconciliation and fulfilment are unchanged.
  const cardLinks = cardPaymentLinksEnabled();
  const link = cardLinks
    ? await createStripePaymentLink({
      amountCents: advance * 100,
      productName: `Abiozen — ${inq.molecule_name} ${qtyStr} — Order ${ref}`,
      metadata: { inquiry_id: inquiryId, quote_ref: ref, buyer_email: inq.buyer_email || '', molecule_name: inq.molecule_name || '' },
    })
    : { url: null, disabled: true };

  const orderDetails = `Order details:\n- Molecule: ${inq.molecule_name}${inq.cas_number ? ` (${inq.cas_number})` : ''}\n- Quantity: ${qtyStr}\n- Advance payment (50%): $${advance.toLocaleString()}\n- Balance due before shipment: $${balance.toLocaleString()}\n- Estimated lead time: ${lead} days from payment confirmation`;
  // Only what is true of the link itself. The old line also promised ACH and wire, which nobody had
  // configured.
  const security = 'The payment page is hosted by Stripe; your card details are never stored on our servers.';
  let body, ctaLabel, ctaUrl;
  if (!cardLinks) {
    body = `Dear ${inq.buyer_name || 'Customer'},\n\nThank you for accepting our quotation ${ref}. We will send you a formal invoice for the 50% advance, with payment instructions, so that we can confirm your order.\n\n${orderDetails}\n\nIf you need the invoice addressed to a specific entity or purchase-order number, just reply to this email with the details.\n\nKind regards,\n${REP_NAME}, Abiozen LLC`;
    ctaLabel = 'Reply to Continue &rarr;';
    ctaUrl = null;
  } else if (link.url) {
    body = `Dear ${inq.buyer_name || 'Customer'},\n\nThank you for accepting our quotation. To confirm your order and initiate production, please complete the 50% advance payment via our secure payment portal using the button below.\n\n${orderDetails}\n\n${security}\n\nOnce payment is confirmed, you'll receive an order confirmation within 2 hours and production will begin immediately.\n\nIf you have any questions, just reply to this email.\n\nWarm regards,\n${REP_NAME}\n${REP_TITLE}, Abiozen LLC`;
    ctaLabel = `Pay Now — $${advance.toLocaleString()} &rarr;`;
    ctaUrl = link.url;
  } else {
    // Stripe not configured / call failed — degrade gracefully; a human sends the link.
    body = `Dear ${inq.buyer_name || 'Customer'},\n\nThank you for accepting our quotation. I'm preparing your secure payment link for the 50% advance and will have it to you very shortly.\n\n${orderDetails}\n\n${security}\n\nOnce payment is confirmed, you'll receive an order confirmation within 2 hours and production will begin immediately.\n\nWarm regards,\n${REP_NAME}\n${REP_TITLE}, Abiozen LLC`;
    ctaLabel = 'Reply to Continue &rarr;';
    ctaUrl = null;
  }
  await sendAndLog(inq, { subject: `Payment Instructions — Order ${ref} | Abiozen LLC`, body, productTypeLabel: ptl, ctaLabel, ctaUrl });

  // payment_pending, never payment_link_sent: the email above is only PREPARED (it waits for
  // approval), so nothing has been sent at this point, and no status may say otherwise.
  await query(`UPDATE inquiries SET status='payment_pending', accepted_at=NOW(), advance_amount=$2, order_value_usd=$3, quote_ref=$4, payment_link_url=$5, updated_at=NOW() WHERE id=$1`,
    [inquiryId, advance, total, ref, link.url || null]);

  // Keep Naresh in the loop that a deal is at the payment stage.
  const naresh = await getNaresh();
  if (naresh.whatsapp_number) await sendWhatsApp(naresh.whatsapp_number,
    `✅ QUOTE ACCEPTED — ${inq.buyer_name || 'Buyer'} at ${inq.buyer_company || '?'}\nMolecule: ${inq.molecule_name} | Qty: ${qtyStr}\nValue: $${total.toLocaleString()} | Quote ref: ${ref}\n${cardLinks ? (link.url ? 'Card payment link created; email awaiting approval' : `⚠️ Stripe link FAILED (${link.error})`) : 'Card links disabled: invoice the 50% advance'} — awaiting $${advance.toLocaleString()}`,
    { user_id: naresh.id || null, message_type: 'quote_accepted' }).catch(() => {});

  await logAgentActivity({ agent_name: AGENT, action_type: 'quote_accepted', user_id: null,
    reasoning: `Quote accepted: ${inq.buyer_company || inq.buyer_email} — ${inq.molecule_name} ${qtyStr} = $${total.toLocaleString()} (ref ${ref}). ${cardLinks ? (link.url ? 'Card payment link created (email awaiting approval).' : 'Card payment link FAILED: ' + link.error) : 'Card payment links disabled; advance to be invoiced.'}`,
    source_kpi: 'kpi-sg-sales', output_summary: `inquiry=${inquiryId} ref=${ref} total=${total} advance=${advance} card_link=${cardLinks ? (link.url ? 'created' : 'err') : 'disabled'}` }).catch(() => {});
  return { accepted: true, status: 'payment_pending', ref, total, advance, payment_link: link.url || null,
    card_links: cardLinks ? 'enabled' : 'disabled', stripe_error: link.error };
}

// ── Function 4 — generate + send a formal quote ───────────────────────────────
// ── THE QUOTATION ARITHMETIC, IN ONE PLACE ──────────────────────────────────
//
// Extracted unchanged from generateQuote (2026-12-16) so that releasing a quotation can recompute
// the same figures from LIVE inputs and refuse if they moved since the decision. Two copies of
// this arithmetic would be two prices waiting to disagree.
function quoteTerms(inq, pricing) {
  const qty = Number(inq.quantity_requested) || (pricing.min_quantity_g || 1000) / 1000;
  const qtyKg = inq.quantity_unit === 'kg' ? qty : qty / 1000;
  const grams = qtyKg * 1000;
  // Quantity discount tiers.
  let mult = 1, tier = 'small';
  let needsApproval = false;
  if (grams <= 10) { mult = 1.5; tier = 'sample'; }
  else if (grams <= 100) { mult = 1.0; tier = 'small'; }
  else if (grams < 1000) { mult = 0.9; tier = 'medium'; }
  else { mult = 0.85; tier = 'bulk'; if (qtyKg > 10) needsApproval = true; }
  const unitPrice = Math.round(Number(pricing.price_per_kg_usd) * mult);
  const apiTotal = Math.round(unitPrice * qtyKg);
  const total = apiTotal + DOC_FEE;
  return { qtyKg, grams, mult, tier, needsApproval, unitPrice, total };
}

const QUOTE_PAYMENT_TERMS = '50% advance, 50% before shipment';

// ── WHAT A FROZEN QUOTATION WOULD SAY IF IT WERE PREPARED NOW ────────────────
//
// Release-time recomputation for releaseBuyerEmail's commercial check. Every field that comes from
// data is read live (inquiry, pricing row, CAS identity); the fields that are the quotation's own
// identity — its reference and its validity date — are the frozen ones, and an EXPIRED quotation
// is refused here rather than released.
async function currentQuoteCommercial(frozen = {}, inquiryId, { now = new Date() } = {}) {
  if (!inquiryId) return { ok: false, reason: 'quotation_without_inquiry' };
  const inq = (await query('SELECT * FROM inquiries WHERE id=$1', [inquiryId])).rows[0];
  if (!inq) return { ok: false, reason: 'inquiry_not_found' };
  const validUntil = frozen.valid_until ? String(frozen.valid_until).slice(0, 10) : null;
  if (!validUntil || validUntil < now.toISOString().slice(0, 10)) {
    return { ok: false, reason: 'quotation_expired',
      detail: `the quotation was valid until ${validUntil || 'an unrecorded date'}; prepare a new one` };
  }
  if (await inDispute(inq.id)) return { ok: false, reason: 'enquiry_details_differ', detail: DISPUTED };
  const pricing = await findPricing(inq.molecule_name, inq.cas_number);
  if (!pricing) {
    return { ok: false, reason: 'pricing_row_missing',
      detail: 'the pricing row this quotation was computed from no longer resolves' };
  }
  const identity = QUOTE_IDENTITY.assessQuoteIdentity({ inquiry: inq, pricing });
  if (!identity.ok) return { ok: false, reason: `identity_${identity.reason}`, detail: identity.detail };
  const t = quoteTerms(inq, pricing);
  // Asked again at release: a cost can be withdrawn, or rise, after the decision.
  const evidence = QUOTE_EVIDENCE.assessQuoteEvidence({ pricing, qtyKg: t.qtyKg, total: t.total });
  if (!evidence.ok) return { ok: false, reason: evidence.reason, detail: evidence.detail };
  const isResearch = productType(pricing, inq.molecule_name) === 'research_chemical';
  return { ok: true, commercial: {
    product_name: inq.molecule_name || null,
    cas_number: identity.cas || null,
    product_type: isResearch ? 'Research Chemical' : 'GMP API',
    quantity: t.qtyKg, quantity_unit: 'kg',
    unit_price: t.unitPrice, total: t.total, currency: 'USD',
    payment_terms: QUOTE_PAYMENT_TERMS,
    lead_time_days: pricing.lead_time_days ?? null,
    valid_until: frozen.valid_until ?? null,
    quote_ref: frozen.quote_ref ?? null,
    incoterms: null,
  } };
}

// ── INQUIRY → PROCUREMENT, WITHOUT ANYBODY CARRYING IT ───────────────────────
//
// A quotation that cannot be priced is work for procurement, not a dead end. One pending item per
// enquiry, however many times the quotation is retried.
async function blockForSourcing(inq, { reason, detail }) {
  console.warn(`[quote] inquiry ${inq.id} BLOCKED (${reason}): ${detail}`);
  await query(`UPDATE inquiries SET status='quote_blocked', updated_at=NOW() WHERE id=$1`, [inq.id]).catch(() => {});
  let task = null;
  try {
    task = await enqueueApproval({
      agent_name: AGENT, action_type: 'source_for_inquiry', priority: 'HIGH',
      subject_key: `inquiry:${inq.id}`,
      action_payload: { inquiry_id: inq.id, molecule: inq.molecule_name, cas: inq.cas_number,
        quantity: inq.quantity_requested, unit: inq.quantity_unit, buyer_company: inq.buyer_company,
        blocked_reason: reason,
        task: `Get a documented total cost for ${inq.molecule_name || 'the requested product'}, `
          + `${inq.quantity_requested || '?'} ${inq.quantity_unit || ''}, for a waiting buyer. ${detail}.` },
    });
  } catch (e) { console.error(`[quote] inquiry ${inq.id}: sourcing request not recorded: ${e.message}`); }
  return { error: detail, blocked_reason: reason, prepared: false, sent: false, sourcing_request_id: task };
}

/**
 * Record what a named person documented for this enquiry's product and quantity, then carry on with
 * the quotation. The cost is the total for that quantity: goods, freight, duty, handling, fees.
 */
async function recordDocumentedCost(inquiryId, body = {}, { by } = {}) {
  const bad = (status, error) => ({ status, error });
  if (!by) return bad(401, 'no authenticated user');
  const inq = (await query('SELECT * FROM inquiries WHERE id=$1', [inquiryId])).rows[0];
  if (!inq) return bad(404, 'inquiry not found');
  if (await inDispute(inq.id)) return bad(409, DISPUTED);
  const name = moleculeLabel(inq.molecule_name);
  if (!name) return bad(409, 'the enquiry names no product');
  const qty = Number(inq.quantity_requested);
  if (!(qty > 0)) return bad(409, 'the enquiry states no quantity, so a cost cannot be recorded for it');
  if (inKg(qty, inq.quantity_unit) === null) return bad(409, 'the enquiry states no readable unit for its quantity, so a cost cannot be recorded for it');
  const cost = Number(body.documented_cost_usd);
  const price = Number(body.price_per_kg_usd);
  const lead = Number(body.lead_time_days);
  const basis = String(body.cost_basis || '').trim();
  if (!(cost > 0) || !(price > 0) || !(lead > 0)) return bad(400, 'documented_cost_usd, price_per_kg_usd and lead_time_days must be positive');
  if (basis.length < 10) return bad(400, 'cost_basis must name the supplier quotation and the freight quotation');
  const qtyKg = inq.quantity_unit === 'kg' ? qty : qty / 1000;
  const row = (await query(
    `INSERT INTO molecule_pricing (id, molecule_name, cas_number, price_per_kg_usd, lead_time_days, gmp_certified,
       dmf_available, coa_available, sds_available, sample_available, active, documented_cost_usd,
       documented_cost_qty_kg, cost_basis, verified_by, verified_at, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,0,0,0,0,0,1,$6,$7,$8,$9,NOW(),NOW(),NOW())
     ON CONFLICT (LOWER(molecule_name)) DO UPDATE SET price_per_kg_usd=EXCLUDED.price_per_kg_usd,
       lead_time_days=EXCLUDED.lead_time_days, documented_cost_usd=EXCLUDED.documented_cost_usd,
       documented_cost_qty_kg=EXCLUDED.documented_cost_qty_kg, cost_basis=EXCLUDED.cost_basis,
       verified_by=EXCLUDED.verified_by, verified_at=NOW(), active=1, updated_at=NOW()
     RETURNING id`,
    [crypto.randomUUID(), name, authoritativeCas(inq.cas_number), price, Math.round(lead), cost, qtyKg, basis.slice(0, 500), by])).rows[0];
  await logAgentActivity({ agent_name: AGENT, action_type: 'documented_cost_recorded', user_id: null,
    reasoning: `${by} recorded $${cost} for ${qtyKg} kg of ${name}: ${basis}`.slice(0, 500),
    source_kpi: 'kpi-sg-sales', output_summary: `inquiry=${inquiryId} pricing=${row.id}` }).catch(() => {});
  const quotation = await generateQuote(inquiryId);
  if (quotation.prepared) {
    await query(`UPDATE approval_queue SET status='approved', reviewed_by=$2, reviewed_at=NOW(),
        notes='cost recorded; quotation prepared for approval'
      WHERE status='pending' AND action_type='source_for_inquiry' AND subject_key=$1`, [`inquiry:${inquiryId}`, by]);
  }
  return { pricing_id: row.id, quotation };
}

// The enquiry and its quotation, on one commercial thread. Correlation only: a failure here is
// logged and never loses the quotation.
async function linkQuotation(inquiryId, quoteId) {
  try {
    const co = await require('../office/financial-ownership').resolveCompanyForAgent(AGENT, { query });
    if (!co || !co.companyId) return;
    const ctx = Object.freeze({ companyId: co.companyId });
    const L = require('../office/commercial-lifecycle');
    const at = await L.threadFor(ctx, { recordTable: 'inquiries', recordId: inquiryId }, { query });
    const threadId = at ? at.threadId : `inquiry-${inquiryId}`;
    for (const [stage, recordTable, recordId] of [
      ['customer_response', 'inquiries', inquiryId], ['quotation', 'inquiry_quotes', quoteId]]) {
      const r = await L.linkRecord(ctx, { threadId, stage, recordTable, recordId, linkedBy: AGENT }, { query });
      if (!r.linked) console.warn(`[quote] ${stage} not linked: ${r.reason}`);
    }
  } catch (e) { console.warn(`[quote] thread not recorded for ${inquiryId}: ${e.message}`); }
}

async function generateQuote(inquiryId) {
  const inq = (await query('SELECT * FROM inquiries WHERE id=$1', [inquiryId])).rows[0];
  if (!inq) return { error: 'inquiry not found' };
  if (await inDispute(inq.id)) return { error: DISPUTED, blocked_reason: 'enquiry_details_differ', prepared: false, sent: false };
  const pricing = await findPricing(inq.molecule_name, inq.cas_number);

  // ── IDENTITY AND PRICE ARE SETTLED BEFORE ANYTHING IS PREPARED ───────────
  //
  // CEO decision 2026-11-11 priority 3: an approval must not be able to substitute for correct
  // molecule identity or a reliable price. So an unresolved quotation produces NO APPROVAL AT ALL
  // rather than an approval a human is invited to grant.
  //
  // The reason it belongs here and not in the review screen: a human approving a quotation is
  // reading an email — a greeting, a table, a total. They cannot see that the price in that table
  // came from a different substance, and asking them to look for it transfers a machine's failure
  // onto a reader with no way to detect it.
  const identity = QUOTE_IDENTITY.assessQuoteIdentity({ inquiry: inq, pricing });
  if (!identity.ok) {
    console.warn(`[quote] inquiry ${inquiryId} BLOCKED (${identity.reason}): ${identity.detail}`);
    return { ...(await blockForSourcing(inq, identity)), identity_unresolved: true };
  }

  const { qtyKg, mult, tier, needsApproval, unitPrice, total } = quoteTerms(inq, pricing);
  const evidence = QUOTE_EVIDENCE.assessQuoteEvidence({ pricing, qtyKg, total });
  if (!evidence.ok) return blockForSourcing(inq, evidence);
  const validUntil = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);

  // The quote is a commercial record whose cas_number feeds the customer-visible document, so a
  // malformed value is not stored on it as though authoritative. The inquiry keeps the filed value
  // as evidence, which is what makes a suppression observable: a quote with a NULL CAS whose
  // inquiry holds a non-null one is exactly this guard having fired.
  //
  // It now comes from assessQuoteIdentity, which is a STRICTER test than authoritativeCas. That
  // function asked only "does this pass its own checksum" — so a well-formed registry number
  // belonging to a different substance than the one being priced went onto the quotation as
  // though it described the goods. A number is printed only where the catalogue corroborates it,
  // or where it IS the catalogue's own value for the exact name the buyer gave.
  const quoteCas = identity.cas;
  const quoteId = crypto.randomUUID();
  await query(
    `INSERT INTO inquiry_quotes (id, inquiry_id, molecule_name, cas_number, quantity_kg, unit_price_usd,
       total_price_usd, lead_time_days, valid_until_date, gmp_docs_included, status, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,1,'sent',NOW())`,
    [quoteId, inquiryId, inq.molecule_name, quoteCas, qtyKg, unitPrice, total, pricing.lead_time_days, validUntil]);

  const isResearch = productType(pricing, inq.molecule_name) === 'research_chemical';
  const controlled = !!pricing.controlled_substance;
  const ref = inq.quote_ref || quoteRef(inquiryId);
  // The GMP, DMF and purity columns are seed defaults, not documents. A quotation states what the
  // batch documents will establish, never that they already have.
  const gradeLabel = isResearch ? 'Research use only' : 'As stated on the batch certificate of analysis';
  const docsLine = 'Batch certificate of analysis and SDS, supplied for the lot shipped';
  const purityLabel = 'As stated on the batch certificate of analysis';
  const discountNote = mult < 1 ? `A ${Math.round((1 - mult) * 100)}% quantity discount is already reflected in the unit price at your volume.` : (tier === 'sample' ? 'This reflects our small-quantity / evaluation rate.' : 'Volume discounts apply on larger quantities.');
  // The signature on the most consequential document this agent produces. It read 'Sarah Chen,
  // Business Development Manager' — an invented employee signing a priced commercial offer. The
  // quotation now comes from the company, which is a thing that exists.
  const signatory = `Warm regards,\n${REP_NAME}\n${REP_TITLE}`;
  const prompt = `Write the COVER NOTE for a formal ${isResearch ? 'research-chemical' : 'pharmaceutical API'} quotation from Abiozen LLC, written by the Abiozen sales team as the company. A full specification & pricing TABLE is rendered directly below your text, so do NOT re-list every line item. Return ONLY the cover-note body as plain text (no subject).

Quote reference: ${ref}
Buyer: ${inq.buyer_name || 'there'} at ${inq.buyer_company || 'your organization'}
Molecule: ${inq.molecule_name} (CAS ${quoteCas || 'to confirm'})
Quantity ${qtyKg} kg · Unit price $${unitPrice.toLocaleString()}/kg · Total $${total.toLocaleString()} (shipping TBD by destination) · Lead time ${pricing.lead_time_days} days · Valid until ${validUntil} (30 days)
Pricing note: ${discountNote}
${isResearch ? 'RESEARCH CHEMICAL (research-use-only).' : ''} Do NOT reference GMP, DMF, CEP, ICH, certification, purity or stock.

Write a concise, confident cover note (130-170 words) that: greets the buyer by name; presents quote ${ref} and points to the specification table below; notes the quantity discount reflected in the price; states the quote is valid 30 days (until ${validUntil}); states payment terms (50% advance, 50% before shipment) and that shipping is quoted separately by destination; includes this exact payment line: "Secure online payment link will be provided upon acceptance." (do NOT include any bank, account, routing, or SWIFT numbers); and gives a clear, simple ACCEPTANCE INSTRUCTION: to accept this quotation and proceed, simply reply to this email with the single word "ACCEPTED".
${VOICE}
End with:

${signatory}`;
  const { text } = await callClaude(prompt, { maxTokens: 1200 });
  const body = text || `Dear ${inq.buyer_name || 'Buyer'},\n\nPlease find quotation ${ref} for ${inq.molecule_name} (${qtyKg} kg) in the specification table below — valid 30 days (until ${validUntil}). ${discountNote} Payment terms: 50% advance, 50% before shipment; shipping is quoted separately by destination. Secure online payment link will be provided upon acceptance.\n\nTo accept this quotation and proceed, simply reply with the word "ACCEPTED".\n\n${signatory}`;
  const specsTable = buildSpecsTable({
    molecule: inq.molecule_name, cas: quoteCas, grade: gradeLabel,
    purity: purityLabel, quantity: `${qtyKg} kg`, unitPrice,
    leadTime: pricing.lead_time_days, docs: docsLine, total,
  });
  const subject = `Quotation ${ref} — ${inq.molecule_name} (${qtyKg}kg) | Abiozen LLC`;
  // ── THE CC ON AN EXTERNAL QUOTATION IS RESOLVED, NOT HARDCODED ───────────
  //
  // This read `['palash@abiozen.com', 'naren@abiozen.com']` for GMP quotes: a departed
  // Procurement Director, written into the recipient list of a letter that goes to a CUSTOMER.
  // Hardcoded, so no change to the organization could ever correct it, and on the outside of the
  // company rather than the inside.
  //
  // The procurement copy is now the active signatory or NOBODY. The CEO address stays as the
  // literal it always was — that is the company principal on his own domain, and resolving it here
  // is a separate change this ruling does not call for.
  const procurementCc = isResearch ? null : await getUser('procurement_director')
    .catch(() => null);
  const quoteCc = isResearch
    ? ['naren@abiozen.com']
    : [...(procurementCc && procurementCc.email ? [procurementCc.email] : []), 'naren@abiozen.com'];
  // ── THE COMMERCIAL TERMS, FROZEN AND COMPARABLE ──────────────────────────
  //
  // Passed explicitly so the approver sees the offer as fields, and so release can refuse if any
  // of them has moved since the decision. These are the figures, not a description of them.
  const commercial = {
    product_name: inq.molecule_name || null,
    cas_number: quoteCas || null,
    product_type: isResearch ? 'Research Chemical' : 'GMP API',
    quantity: qtyKg, quantity_unit: 'kg',
    unit_price: unitPrice, total, currency: 'USD',
    payment_terms: QUOTE_PAYMENT_TERMS,
    lead_time_days: pricing.lead_time_days ?? null,
    valid_until: validUntil, quote_ref: ref,
    incoterms: null,
  };

  const prep = await sendAndLog(inq, { subject, body, specsTable,
    productTypeLabel: commercial.product_type, controlled,
    ctaLabel: 'Reply "ACCEPTED" to Proceed &rarr;', cc: quoteCc, commercial,
    reason: `quotation ${ref}: ${inq.molecule_name} ${qtyKg}kg at $${unitPrice}/kg, total `
      + `$${total.toLocaleString()} USD, to ${inq.buyer_email}`
      // What could NOT be established, in front of the person deciding. A note that only reaches
      // a log is a note that reaches nobody, and "this is fine, and here is what we could not
      // corroborate" is information a decision deserves.
      + (identity.confidence.length
        ? `\n\nNot established: ${identity.confidence.join('; ')}.`
        : '')
      + `\n\nMargin ${(evidence.margin * 100).toFixed(1)}% on a documented cost of `
      + `$${evidence.cost.toLocaleString()} (${evidence.basis}; verified by ${evidence.verifiedBy}). `
      + 'Shipping to the buyer is quoted separately.'
      + (inq.kyb_status === 'passed' ? ''
        : `\n\nThe buyer's details were given by the buyer and nobody has checked them: `
          + `${inq.buyer_company || 'no company'}; ${inq.country || 'no country'}; `
          + `${inq.intended_use || 'no intended use'}. Approving this quotation accepts them.`) });
  await linkQuotation(inquiryId, quoteId);

  // ── STATUS FOLLOWS WHAT HAPPENED, NOT WHAT WAS ATTEMPTED ─────────────────
  //
  // This line read `status='quote_sent'` unconditionally, immediately after a sendAndLog whose
  // result was discarded. The inquiry was marked as quoted whether the mail was delivered,
  // refused by the provider or stopped by policy — and 'quote_sent' is read by processInboundReply
  // to decide the buyer is in a quoted conversation, and by the pipeline the CEO looks at.
  //
  // quote_sent is now set in ONE place only: after the provider has accepted the message
  // (markQuoteDelivered). Everything before that is 'quote_awaiting_approval'.
  const status = prep.prepared ? 'quote_awaiting_approval' : 'quote_blocked';
  await query(`UPDATE inquiries SET status=$4, order_value_usd=$1, quote_ref=$3, updated_at=NOW() WHERE id=$2`,
    [total, inquiryId, ref, status]);

  // The notice says what is true. It used to say "💰 Large quote sent" — past tense, about a
  // priced offer that a human had never seen and was now being told about after the fact. The
  // whole point of this workstream is that this message is the thing that happens BEFORE.
  if (prep.prepared && (needsApproval || total > ESCALATE_ABOVE)) {
    const naresh = await getNaresh();
    if (naresh.whatsapp_number) await sendWhatsApp(naresh.whatsapp_number,
      `📝 Quote AWAITING YOUR APPROVAL — nothing sent yet: ${inq.buyer_company || inq.buyer_email} — `
      + `${inq.molecule_name} ${qtyKg}kg = $${total.toLocaleString()}`
      + `${needsApproval ? ' (>10kg — review pricing)' : ''}. Approval ${prep.approvalId}`,
      { user_id: naresh.id || null, message_type: 'quote_awaiting_approval' }).catch(() => {});
  }
  if (!prep.prepared) {
    const naresh = await getNaresh();
    if (naresh.whatsapp_number) await sendWhatsApp(naresh.whatsapp_number,
      `⚠️ Quote for ${inq.buyer_company || inq.buyer_email} could NOT be prepared (${prep.reason}). `
      + 'Nothing was sent and no approval exists.',
      { user_id: naresh.id || null, message_type: 'quote_blocked' }).catch(() => {});
  }

  return { quote_id: quoteId, unit_price: unitPrice, total, tier,
    // `sent` is stated explicitly and is always false here. A caller reading a truthy result as
    // delivery is the failure mode this whole change exists to remove.
    sent: false, prepared: !!prep.prepared, approval_id: prep.approvalId || null,
    status, needs_approval: needsApproval, blocked_reason: prep.prepared ? null : prep.reason };
}

// ── Function 5 — escalate to a human ──────────────────────────────────────────
async function escalateToHuman(inquiryId, reason = 'buyer requested a human', { tellBuyer = true } = {}) {
  const inq = (await query('SELECT * FROM inquiries WHERE id=$1', [inquiryId])).rows[0];
  if (!inq) return { error: 'inquiry not found' };
  if (inq.status === 'spam') return { skipped: 'spam' };
  // Told first, while the conversation is still the agent's: once a person has it, the agent writes nothing.
  if (tellBuyer) await sendTemplate(inq, 'handover');
  await query(`UPDATE inquiries SET status='human_requested', updated_at=NOW() WHERE id=$1`, [inquiryId]);
  const value = inq.order_value_usd || 0;
  const naresh = await getNaresh();
  if (naresh.whatsapp_number) await sendWhatsApp(naresh.whatsapp_number,
    `🚨 URGENT: Inquiry escalated to human — ${inq.buyer_name || 'Buyer'} at ${inq.buyer_company || '?'} for ${inq.molecule_name} — Est. value: $${Number(value).toLocaleString()}. Reason: ${reason}`,
    { user_id: naresh.id || null, message_type: 'inquiry_escalation' }).catch(() => {});

  // Full conversation to the active procurement signatory, resolved by ROLE. Skipped when nobody
  // holds it: an escalation that cannot be addressed is not a reason to invent an addressee.
  const msgs = (await query('SELECT direction, sender_name, body_text, created_at FROM inquiry_messages WHERE inquiry_id=$1 ORDER BY created_at', [inquiryId])).rows;
  const thread = msgs.map(m => `<div style="margin:8px 0;padding:8px;background:${m.direction === 'inbound' ? '#eff6ff' : '#f8fafc'};border-radius:6px"><strong>${m.direction === 'inbound' ? '⬅ ' + esc(m.sender_name || 'Buyer') : '➡ Abiozen'}</strong><div style="font-size:12px;white-space:pre-wrap;margin-top:4px">${esc(String(m.body_text || '').slice(0, 1500))}</div></div>`).join('');
  const procurement = await getUser('procurement_director');
  if (procurement) await sendEmailOrReport({ to: procurement.email, cc: 'naren@abiozen.com',
    subject: `Escalated GMP inquiry — ${inq.buyer_company || inq.buyer_email} — ${inq.molecule_name}`,
    html: `<div style="font-family:Arial;max-width:680px"><h2 style="color:#991B1B">Inquiry escalated to human</h2>
      <p style="font-size:14px"><strong>Buyer:</strong> ${esc(inq.buyer_name)} at ${esc(inq.buyer_company)} (${esc(inq.buyer_email)})<br>
      <strong>Molecule:</strong> ${esc(inq.molecule_name)} · <strong>Qty:</strong> ${esc(inq.quantity_requested)}${esc(inq.quantity_unit)} · <strong>Est. value:</strong> $${Number(value).toLocaleString()}<br>
      <strong>Reason:</strong> ${esc(reason)}</p>
      <h3 style="color:#1B3A6B">Conversation</h3>${thread}
      <p style="margin-top:12px"><a href="${BASE_URL()}/#inquiry-agent" style="background:#0D7377;color:#fff;padding:10px 20px;border-radius:6px;text-decoration:none">Open Inquiry Agent →</a></p></div>` }, 'inquiry-agent: Escalated GMP inquiry — inq.buyer_company || i').catch(() => {});

  // The letter used to promise a specialist "within 24 hours". Nobody was told to keep that promise, and
  // on 19 Aug 2026 nobody did. The handover now says only what is true, and the conversation has an owner.
  await CONVERSATION.setHandling(inquiryId, { action: 'take_over', by: AGENT, reason });
  await logAgentActivity({ agent_name: AGENT, action_type: 'inquiry_escalated', user_id: null, reasoning: `Escalated inquiry ${inquiryId}: ${reason}.`, source_kpi: 'kpi-sg-sales', output_summary: `inquiry=${inquiryId}` }).catch(() => {});
  return { escalated: true };
}

// ── Function 6 — Stage 7 timed follow-up sequence (day 3 / 7 / 14 → close) ─────
async function handleFollowUp(inquiry) {
  if (!inquiry.last_email_at) return null;
  // Chase only inquiries awaiting the buyer.
  if (!['in_conversation', 'kyb_pending', 'quote_sent', 'negotiating'].includes(inquiry.status)) return null;
  const days = Math.floor((Date.now() - new Date(inquiry.last_email_at).getTime()) / 86400000);
  const fu = inquiry.followups_sent || 0;
  // After the 3rd nudge (day ~14) → close as inactive.
  if (fu >= 3) {
    if (days >= 5) { await query(`UPDATE inquiries SET status='closed', updated_at=NOW() WHERE id=$1`, [inquiry.id]); return { inquiry: inquiry.id, action: 'closed_inactive' }; }
    return null;
  }
  // Cumulative gaps 3 → +4 (day 7) → +7 (day 14).
  const gap = fu === 0 ? 3 : fu === 1 ? 4 : 7;
  if (days < gap) return null;
  // One is already waiting for a person or for a staff alert. It is neither counted nor written again:
  // counting follow-ups nobody received closed Angstrom on 17 Dec.
  if ((inquiry.followup_prepared || 0) > fu) return { inquiry: inquiry.id, action: 'follow_up_waiting' };
  const r = await sendTemplate(inquiry, ['follow_up_1', 'follow_up_2', 'follow_up_3'][fu]);
  if (!r.prepared) return { inquiry: inquiry.id, action: 'follow_up_not_prepared', reason: r.reason };
  await query(`UPDATE inquiries SET followup_prepared=$2, updated_at=NOW() WHERE id=$1`, [inquiry.id, fu + 1]);
  return { inquiry: inquiry.id, action: r.sent ? 'follow_up_' + ['gentle', 'value', 'final'][fu] : 'follow_up_prepared' };
}

// ── Function 7 — daily orchestration ──────────────────────────────────────────
async function runInquiryAgent({ dryRun = false } = {}) {
  const open = (await query(`SELECT * FROM inquiries WHERE status IN ('in_conversation','kyb_pending','quote_sent','negotiating')`)).rows;
  const out = { active_inquiries: 0, follow_ups_sent: 0, closed: 0, quotes_week: 0, orders: 0, escalations: 0, errors: [] };
  for (const inq of open) {
    try {
      if (!dryRun) {
        const r = await handleFollowUp(inq);
        if (r?.action === 'closed_inactive') out.closed++;
        else if (/^follow_up_(gentle|value|final)$/.test(r?.action || '')) out.follow_ups_sent++;
      }
    } catch (e) { out.errors.push(`${inq.id}: ${e.message}`); }
  }
  const stats = (await query(`SELECT
      -- quote_awaiting_approval and quote_blocked ARE active work: a drafted quotation waiting on
      -- a human is the most active thing in this pipeline. Omitted, they vanished from the daily
      -- summary the CEO reads, which would have under-reported the pipeline by exactly the deals
      -- S2 holds back.
      COUNT(*) FILTER (WHERE status IN ('new','in_conversation','kyb_pending','kyb_provided','kyb_passed','quote_sent','negotiating','human_requested','quote_awaiting_approval','quote_blocked'))::int active,
      COUNT(*) FILTER (WHERE status = 'quote_awaiting_approval')::int awaiting_approval,
      COUNT(*) FILTER (WHERE status = 'quote_blocked')::int quote_blocked,
      COUNT(*) FILTER (WHERE status='human_requested')::int escalations,
      COUNT(*) FILTER (WHERE status IN ('accepted','payment_pending','payment_received','in_production','shipped','completed','order_placed'))::int orders FROM inquiries`)).rows[0];
  out.active_inquiries = stats.active; out.escalations = stats.escalations; out.orders = stats.orders;
  out.quotes_week = (await query(`SELECT COUNT(*)::int c FROM inquiry_quotes WHERE created_at >= (NOW() - INTERVAL '7 days')::text`)).rows[0].c;

  if (!dryRun) {
    const naresh = await getNaresh();
    await sendEmailOrReport({ to: naresh.email, subject: `GMP Inquiry Agent — daily summary`,
      html: `<div style="font-family:Arial;max-width:560px"><h2 style="color:#1B3A6B">Inquiry Agent — daily summary</h2>
        <ul style="font-size:14px;line-height:1.7">
          <li><strong>${out.active_inquiries}</strong> active inquiries</li>
          <li><strong>${out.quotes_week}</strong> quotes sent this week</li>
          <li><strong>${out.orders}</strong> orders placed</li>
          <li><strong>${out.escalations}</strong> awaiting human</li>
          <li>${out.follow_ups_sent} follow-ups sent, ${out.closed} closed inactive today</li>
        </ul><p><a href="${BASE_URL()}/#inquiry-agent" style="background:#0D7377;color:#fff;padding:10px 20px;border-radius:6px;text-decoration:none">Open Inquiry Agent →</a></p></div>` }, 'inquiry-agent: GMP Inquiry Agent — daily summary').catch(e => out.errors.push('email: ' + e.message));
    await logAgentActivity({ agent_name: AGENT, action_type: 'inquiry_agent_run', reasoning: `${out.active_inquiries} active, ${out.follow_ups_sent} follow-ups, ${out.closed} closed.`, source_kpi: 'kpi-sg-sales', output_summary: `active=${out.active_inquiries} followups=${out.follow_ups_sent}` }).catch(() => {});
  }
  return out;
}

// ── Function 8 — poll the sales mailbox for new inquiry emails ────────────────
// Reads UNREAD, inquiry-like messages at sales@abiozen.com via the Gmail REST
// API (same Google OAuth refresh-token flow as GSC/Meet), extracts buyer +
// molecule + quantity with Claude, and either opens a new inquiry (auto-sends
// the AI first response) or routes a reply from a known buyer into its existing
// conversation. Degrades gracefully: the shared GOOGLE_REFRESH_TOKEN is
// GSC-scoped, so Gmail may 401/403 for lack of scope — then it returns a warning
// and never throws.
// Matched client-side (substring, case-insensitive) so multi-word phrases and
// the "Contact Form: …" subject the abiozen contact form sends both match.
const INQUIRY_SUBJECT_KEYWORDS = [
  'quote', 'quote request', 'inquiry', 'enquiry', 'rfq', 'request', 'api', 'molecule',
  'contact', 'product', 'form', 'submission', 'new message', 'message', 'pricing', 'sample', 'order',
];
// Gmail API userId: 'me' resolves to the impersonated mailbox (sales@abiozen.com).
const GMAIL_USER = () => process.env.SALES_GMAIL_USER || 'me';
const SALES_MAILBOX = () => process.env.SALES_MAILBOX_EMAIL || 'sales@abiozen.com';

// Service-account token (DWD, impersonating the sales mailbox) with refresh-token
// fallback. Needs gmail.readonly (read) + gmail.modify (mark read).
async function getGoogleAccessToken() {
  return getGoogleToken({ subject: SALES_MAILBOX(), scopes: [SCOPES.gmailReadonly, SCOPES.gmailModify] });
}
function b64urlDecode(d) { return Buffer.from(String(d || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'); }
function gmailHeader(payload, name) {
  const h = (payload?.headers || []).find(x => x.name.toLowerCase() === name.toLowerCase());
  return h ? h.value : '';
}
// Did Gmail itself vouch that this message came from the domain it names? Only the first
// Authentication-Results header counts: it is the one our own mail server added.
function senderAuthenticated(payload) {
  const h = gmailHeader(payload, 'Authentication-Results');
  return /^\s*mx\.google\.com;/i.test(h) && /\bdmarc=pass\b/i.test(h);
}
function isAutoReply(payload, subject) {
  const a = gmailHeader(payload, 'Auto-Submitted');
  return (!!a && !/^no$/i.test(a.trim())) || !!gmailHeader(payload, 'X-Autoreply')
    || /^(?:bulk|auto_reply|junk)$/i.test(gmailHeader(payload, 'Precedence').trim())
    || /^(?:automatic reply|auto(?:matic)?[- ]?response|out of (?:the )?office|ooo\b)/i.test(String(subject || '').trim());
}
/** This address has written to us itself, so a routine reply may be sent to it. */
async function confirmSender(inquiryId, fromEmail) {
  await query(`UPDATE inquiries SET email_confirmed_at=COALESCE(email_confirmed_at, NOW()) WHERE id=$1 AND LOWER(buyer_email)=LOWER($2)`, [inquiryId, fromEmail || '']);
}

// ── WHAT COLLEAGUES SENT BY HAND ─────────────────────────────────────────────
//
// A letter written in Gmail never passed through PlayNexa, so the record of a conversation had holes and
// the agent could answer somebody a colleague had just answered. Each is recorded once, and the
// colleague now has that conversation.
async function recordSentByHand(accessToken, user) {
  const get = async (path) => {
    const r = await fetch(`https://gmail.googleapis.com/gmail/v1/users/${user}/${path}`, { headers: { Authorization: 'Bearer ' + accessToken } });
    if (!r.ok) throw new Error(`Gmail ${r.status}`);
    return r.json();
  };
  let n = 0;
  for (const ref of ((await get(`messages?q=${encodeURIComponent('in:sent newer_than:2d')}&maxResults=40`)).messages || [])) {
    if ((await query(`SELECT 1 FROM communication_events WHERE kind='sent_by_person' AND source_ref=$1`, [`mail:${ref.id}`])).rows.length) continue;
    const m = await get(`messages/${ref.id}?format=full`);
    const to = (gmailHeader(m.payload, 'To').match(/[^\s<>,;"]+@[^\s<>,;"]+/g) || []).map((x) => x.toLowerCase()).filter((x) => !/@abiozen\.com$/.test(x));
    const inquiryId = to.length ? await matchReplyInquiry(to, ref.threadId) : null;
    const supplier = !inquiryId && to.length
      ? (await query(`SELECT 1 FROM suppliers WHERE LOWER(contact_email) = ANY($1) LIMIT 1`, [to])).rows[0] : null;
    if (!inquiryId && !supplier) continue;
    const subject = gmailHeader(m.payload, 'Subject'); const body = extractGmailBody(m.payload) || m.snippet || '';
    const ev = await CONVERSATION.record({ inquiryId, direction: 'out', kind: 'sent_by_person', counterparty: to.join(', '), subject,
      excerpt: CONVERSATION.newWords(body), actor: 'a colleague, from the sales mailbox', sourceRef: `mail:${ref.id}`, threadRef: m.threadId || ref.threadId || null });
    if (!ev) continue;
    n += 1;
    if (!inquiryId) continue;
    await logMessage(inquiryId, { direction: 'outbound', sender_name: 'A colleague (sales mailbox)', sender_email: SALES_MAILBOX(), subject, body_text: CONVERSATION.newWords(body) });
    const st = await CONVERSATION.stateOf(inquiryId);
    const sentAt = new Date(Number(m.internalDate) || Date.now());
    if (st && st.handling === 'agent' && !(st.handling_at && new Date(st.handling_at) > sentAt)) {
      await CONVERSATION.setHandling(inquiryId, { action: 'take_over', by: 'sales mailbox', reason: 'a colleague replied by hand' });
    }
  }
  return n;
}

function extractGmailBody(payload) {
  const walk = p => {
    if (!p) return '';
    if (p.mimeType === 'text/plain' && p.body?.data) return b64urlDecode(p.body.data);
    if (p.parts) { for (const sub of p.parts) { const t = walk(sub); if (t) return t; } }
    if (p.mimeType === 'text/html' && p.body?.data) return b64urlDecode(p.body.data).replace(/<[^>]+>/g, ' ');
    if (p.body?.data) return b64urlDecode(p.body.data);
    return '';
  };
  return String(walk(payload) || '').replace(/\r/g, '').slice(0, 8000);
}
function parseFromHeader(v) {
  if (!v) return { name: null, email: null };
  const m = v.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>/);
  if (m) return { name: (m[1] || '').trim() || null, email: m[2].trim().toLowerCase() };
  const e = v.match(/([^\s<]+@[^\s>]+)/);
  return { name: null, email: e ? e[1].trim().toLowerCase() : v.trim().toLowerCase() };
}
// Find the open inquiry an inbound email is a reply to: first by Gmail thread (a
// prior processed message in the same thread already mapped to an inquiry), then
// by From/Reply-To address matching an open inquiry's buyer_email.
const OPEN_STATUSES = "('new','in_conversation','kyb_pending','kyb_provided','kyb_passed','quote_blocked','quote_awaiting_approval','quote_sent','negotiating','accepted','payment_link_sent','payment_pending','payment_received','in_production','shipped','human_requested')";
// The mailbox belongs to one company, so a message in it can only answer that company's enquiries. Records
// from before 23 Dec 2026 name no company and stay matchable; they get no automatic letter.
const MAILBOX_COMPANY = `(company_id IS NULL OR company_id=(SELECT id FROM companies WHERE slug='${REFERENCE.COMPANY}'))`;
async function matchReplyInquiry(candidateEmails, threadId) {
  if (threadId) {
    const t = (await query(
      `SELECT i.id FROM processed_emails p JOIN inquiries i ON i.id=p.inquiry_id
       WHERE p.thread_id=$1 AND p.inquiry_id IS NOT NULL AND i.status IN ${OPEN_STATUSES} AND ${MAILBOX_COMPANY}
       ORDER BY p.processed_at DESC LIMIT 1`, [threadId])).rows[0];
    if (t) return t.id;
  }
  for (const em of (candidateEmails || [])) {
    const r = (await query(
      `SELECT id FROM inquiries WHERE LOWER(buyer_email)=LOWER($1) AND status IN ${OPEN_STATUSES} AND ${MAILBOX_COMPANY} ORDER BY created_at DESC LIMIT 1`,
      [em])).rows[0];
    if (r) return r.id;
  }
  return null;
}

const ALERT_SENDER = /^(noreply|no-reply|do-not-reply|contact|mailer|forms?|website|wordpress|notifications?|hello|info)@/i;
const gmailHeaders = (payload, name) => (payload?.headers || []).filter((x) => x.name.toLowerCase() === name.toLowerCase()).map((x) => x.value);

/** One message from a supplier: to procurement once per mail thread, and into the record with its thread. */
async function recordSupplierMail({ from, subject, body, threadId, gmailId, auto = false, authentic = false, data = {} }) {
  const kind = auto ? 'supplier_auto_reply' : authentic ? 'supplier_message' : 'supplier_unverified';
  if (!auto) {
    await enqueueApproval({ agent_name: AGENT, action_type: 'supplier_reply_received', priority: 'HIGH',
      subject_key: `mail:${threadId || gmailId}`,
      action_payload: { from, sender_verified: authentic, company: data.buyer_company || null, molecule: data.molecule_name || null,
        cas: data.cas_number || null, gmail_thread_id: threadId, summary: data.message || null,
        task: `Read the supplier's reply from ${from}${data.molecule_name ? ` about ${data.molecule_name}` : ''} and record its terms.` } });
  }
  const danger = CONVERSATION.inboundAlarm(`${subject}\n${body}`);
  await CONVERSATION.record({ direction: 'in', kind, counterparty: from, subject, excerpt: CONVERSATION.newWords(body), actor: from, sourceRef: `mail:${gmailId}`, threadRef: threadId });
  if (danger && danger.urgent) await CONVERSATION.record({ direction: 'control', kind: danger.kind, counterparty: from, subject, excerpt: `Matched "${danger.matched}" in a supplier's message. Nothing was acted on.`, actor: AGENT, sourceRef: `alarm:${gmailId}` });
}

async function pollSalesEmailbox({ dryRun = false, maxMessages = 40 } = {}) {
  const out = {
    listed: 0, checked: 0, new_inquiries: 0, replies_routed: 0, spam_blocked: 0,
    skipped_seen: 0, skipped_subject: 0, skipped_internal: 0, skipped_no_sender: 0,
    skipped_not_inquiry: 0, skipped_no_buyer: 0, skipped: 0, supplier_replies: 0, samples: [], errors: [],
  };
  const tok = await getGoogleAccessToken();
  if (tok.error) {
    out.warning = `Gmail poll skipped — ${tok.error}. Check the service account (DWD) can impersonate ${SALES_MAILBOX()}.`;
    await pollLog(out, dryRun); return out;
  }

  const user = encodeURIComponent(GMAIL_USER());
  // Fetch recent unread and filter subjects CLIENT-SIDE: multi-word keywords match
  // by substring, and empty-subject emails are still processed (a server-side
  // subject: query would exclude them and tokenize awkwardly).
  const q = encodeURIComponent('is:unread newer_than:7d');
  let list;
  try {
    const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/${user}/messages?q=${q}&maxResults=${maxMessages}`, { headers: { Authorization: 'Bearer ' + tok.access_token } });
    if (!res.ok) {
      const body = (await res.text()).slice(0, 200);
      out.warning = `Gmail list ${res.status}: ${body}. Check the Gmail API is enabled in the service account's Cloud project and that DWD can impersonate ${SALES_MAILBOX()}.`;
      await pollLog(out, dryRun); return out;
    }
    list = await res.json();
  } catch (e) { out.errors.push('list: ' + e.message); await pollLog(out, dryRun); return out; }

  if (!dryRun) {
    // First, so that the agent never answers somebody a colleague has just answered.
    try { out.sent_by_hand = await recordSentByHand(tok.access_token, user); } catch (e) { out.errors.push('sent mail: ' + e.message); }
  }
  const msgRefs = list.messages || [];
  out.listed = msgRefs.length;
  const sample = (subject, from, decision) => { if (out.samples.length < 12) out.samples.push({ subject: (subject || '(no subject)').slice(0, 60), from: from || '?', decision }); };

  for (const mref of msgRefs) {
    const gmailId = mref.id;
    const threadId = mref.threadId || null;
    try {
      // Idempotency: claim each id once (at-most-once), recording its Gmail thread
      // so later messages in the thread route to the same inquiry. Already-seen →
      // skip cheaply. Skips below stay claimed (not re-processed) but unread.
      if (!dryRun) {
        const claimed = await query(`INSERT INTO processed_emails (id, source, thread_id, processed_at) VALUES ($1,'gmail',$2,NOW()) ON CONFLICT (id) DO NOTHING RETURNING id`, [gmailId, threadId]);
        if (!claimed.rows.length) { out.skipped_seen++; continue; }
      }
      out.checked++;
      const detailRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/${user}/messages/${gmailId}?format=full`, { headers: { Authorization: 'Bearer ' + tok.access_token } });
      if (!detailRes.ok) { out.errors.push(`${gmailId}: get ${detailRes.status}`); continue; }
      const msg = await detailRes.json();
      const subject = gmailHeader(msg.payload, 'Subject');
      const from = parseFromHeader(gmailHeader(msg.payload, 'From'));
      const replyTo = parseFromHeader(gmailHeader(msg.payload, 'Reply-To'));
      const body = extractGmailBody(msg.payload) || msg.snippet || '';
      const auto = isAutoReply(msg.payload, subject);
      const authentic = senderAuthenticated(msg.payload);

      // REPLY DETECTION — runs BEFORE the subject filter, because a known buyer
      // replying is always relevant whatever the subject line reads. Matches on the
      // Gmail thread, then the From / Reply-To address vs an open inquiry.
      // OUR OWN ALERT IS NOT THE BUYER REPLYING. Since 23 Dec 2026 storefront alerts carry the
      // customer in Reply-To so that staff can answer them; only the From address of a message can
      // show that the buyer wrote it.
      const ownAlert = /@abiozen\.com$/i.test(from.email || '');
      const proof = ownAlert ? REFERENCE.verify(gmailHeaders(msg.payload, REFERENCE.HEADER)) : { ok: false, reason: 'not_our_alert' };
      // Already recorded: this alert starts nothing, but it is still read and compared (secondDelivery).
      const known = proof.ok ? (await query(`SELECT id FROM inquiries WHERE source='abiozen_form' AND external_ref=$1`, [proof.ref])).rows[0] : null;
      // PlayNexa's own alerts to staff are not enquiries, wherever they are delivered.
      if (ownAlert && !proof.ok && /^(?:Abiozen: .+ \([^)]{0,8}\)|PlayNexa: )/.test(subject || '')) {
        out.skipped_internal++; sample(subject, from.email, 'skip:own-notice'); await markGmailRead(user, gmailId, tok.access_token, dryRun); continue;
      }
      // A message in a thread we opened with a supplier is that supplier's answer, whatever its subject and
      // whether or not the same address also buys from us.
      if (threadId && !ownAlert && from.email && (await query(`SELECT 1 FROM communication_events WHERE thread_ref=$1 AND direction='out'
          AND inquiry_id IS NULL LIMIT 1`, [threadId])).rows.length) {
        if (!dryRun) await recordSupplierMail({ from: from.email, subject, body, threadId, gmailId, auto, authentic });
        out.supplier_replies += 1; sample(subject, from.email, 'supplier');
        continue;
      }
      const candidateEmails = (ownAlert ? [] : [from.email, replyTo.email])
        .filter(e => e && !/@abiozen\.com$/i.test(e));
      // Gmail puts alerts with the same subject into one thread; that says nothing about our own alerts.
      const replyInquiryId = await matchReplyInquiry(candidateEmails, ownAlert && (proof.ok || ALERT_SENDER.test(from.email)) ? null : threadId);
      if (replyInquiryId) {
        if (dryRun) { out.replies_routed++; sample(subject, candidateEmails[0] || from.email, 'reply(dry)'); continue; }
        if (authentic) await confirmSender(replyInquiryId, from.email);
        await processInboundReply(replyInquiryId, `Subject: ${subject}\n\n${body}`, { messageId: gmailId, autoReply: auto });
        await query(`UPDATE processed_emails SET inquiry_id=$1 WHERE id=$2`, [replyInquiryId, gmailId]).catch(() => {});
        out.replies_routed++; sample(subject, candidateEmails[0] || from.email, 'reply');
        await markGmailRead(user, gmailId, tok.access_token, dryRun);
        continue;
      }

      // Subject filter (non-replies only): keep if empty/None OR contains a keyword.
      // A non-matching subject is inbox spam/noise — mark it read (after logging the
      // sample) so it leaves the unread window and doesn't crowd out real RFQs.
      const subjLower = String(subject || '').toLowerCase();
      const subjEmpty = !subject || !subject.trim();
      if (!proof.ok && !subjEmpty && !INQUIRY_SUBJECT_KEYWORDS.some(k => subjLower.includes(k))) {
        out.skipped_subject++; sample(subject, from.email, 'skip:subject-no-keyword');
        await markGmailRead(user, gmailId, tok.access_token, dryRun);
        continue;
      }
      if (!from.email) { out.skipped_no_sender++; sample(subject, null, 'skip:no-sender'); continue; }

      // Relay detection (contact-form/website): the buyer is in the BODY, not From.
      const internal = /@abiozen\.com$/i.test(from.email);
      const relaySender = ALERT_SENDER.test(from.email);
      const contactFormBody = /inquiry type\s*:/i.test(body) || (/\bname\s*:/i.test(body) && /\bemail\s*:\s*[^\s@]+@[^\s]+/i.test(body));
      const isRelay = proof.ok || relaySender || contactFormBody;
      if (internal && !isRelay) { out.skipped_internal++; sample(subject, from.email, 'skip:internal'); continue; }

      const read = callClaude(
        `Extract structured fields from this inbound sales email to a chemical/API supplier (Abiozen). The product may be a RESEARCH CHEMICAL or a PHARMACEUTICAL API — both are valid inquiries.

From header: ${gmailHeader(msg.payload, 'From')}
Subject: ${subject || '(no subject)'}
Body:
"""${body.slice(0, 4000)}"""

This may be a RELAYED contact-form/website email — if the From is a system address (noreply@, contact@, an abiozen.com address) or the body contains "Inquiry Type:", "Name:", "Email:" lines, the REAL buyer's name and email are IN THE BODY; extract those. Never use an @abiozen.com address as the buyer.

Return ONLY JSON:
{"is_inquiry": true, "sender_role": "buyer|supplier|other", "buyer_name": "buyer's name or null", "buyer_email": "the buyer's own email (from the body for relays, else the From address); never an @abiozen.com address", "buyer_company": "company or null", "molecule_name": "the molecule/chemical/API they want, or null", "cas_number": "if stated else null", "quantity": number or null, "quantity_unit": "g|kg|mg exactly as stated, else null", "intended_use": "research|compounding|manufacturing|null", "country": "if stated else null", "message": "one-line summary of the request"}
"sender_role" is "supplier" when the sender offers, quotes or can make the product FOR Abiozen, or is answering Abiozen's own request for a quotation, even if the subject says "enquiry". It is "buyer" only when they want to obtain it FROM Abiozen.
Set "is_inquiry": false ONLY if this is clearly NOT a buyer inquiry (newsletter, auto-reply, spam, internal notice).`,
        { maxTokens: 700, json: true });
      let data;
      if (known) {
        // It cannot start a second enquiry, so all that is left is the comparison. If that fails, a person makes it.
        try { ({ data } = await read); } catch (e) { data = null; out.errors.push(`${gmailId}: alert not compared: ${e.message}`); }
        if (dryRun) { out.copies = (out.copies || 0) + 1; continue; }
        if (data) {
          await recordInquiry({ molecule_name: data.molecule_name, cas_number: data.cas_number, buyer_email: proof.buyer, buyer_company: data.buyer_company,
            quantity: data.quantity, quantity_unit: data.quantity_unit, own_alert: true, external_ref: proof.ref, source: 'abiozen_form' });
        } else await holdForComparison(known.id, proof.ref, { alert: ['recorded', `not read (message ${gmailId})`] }, 'the alert for this enquiry could not be read');
        await query(`UPDATE processed_emails SET inquiry_id=$1 WHERE id=$2`, [known.id, gmailId]);
        out.copies = (out.copies || 0) + 1; sample(subject, from.email, 'copy');
        await markGmailRead(user, gmailId, tok.access_token, dryRun);
        continue;
      }
      ({ data } = await read);

      // A SUPPLIER IS NOT A BUYER. On 19 Dec 2026 our cinitapride supplier's answer was filed as a 25 kg
      // customer enquiry, and two letters were queued thanking them for their order interest. It goes
      // to procurement instead, once per mail thread.
      if (data && data.sender_role === 'supplier' && !isRelay) {
        if (!dryRun) await recordSupplierMail({ from: from.email, subject, body, threadId, gmailId, auto, authentic, data });
        out.supplier_replies += 1; sample(subject, from.email, 'supplier');
        continue;
      }
      if (!data || (data.is_inquiry === false && !proof.ok)) { out.skipped_not_inquiry++; sample(subject, from.email, 'skip:not-inquiry'); continue; }

      let buyerEmail = (data.buyer_email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(data.buyer_email).trim())) ? String(data.buyer_email).trim().toLowerCase() : null;
      if (!buyerEmail && !isRelay) buyerEmail = from.email;
      if (proof.ok) buyerEmail = proof.buyer; // signed by the storefront, not read by a model
      if (!buyerEmail || /@abiozen\.com$/i.test(buyerEmail)) { out.skipped_no_buyer++; sample(subject, from.email, 'skip:no-buyer-email'); continue; }

      // Our own storefront alert is a copy of an enquiry, never the buyer replying to one.
      const openByBuyer = ownAlert && isRelay ? null : (await query(
        `SELECT id FROM inquiries WHERE LOWER(buyer_email)=LOWER($1) AND status IN ('new','in_conversation','quote_sent','human_requested') AND ${MAILBOX_COMPANY} ORDER BY created_at DESC LIMIT 1`,
        [buyerEmail])).rows[0];
      if (openByBuyer) {
        if (dryRun) { out.replies_routed++; sample(subject, buyerEmail, 'reply(dry)'); continue; }
        if (authentic) await confirmSender(openByBuyer.id, from.email);
        await processInboundReply(openByBuyer.id, `Subject: ${subject}\n\n${body}`, { messageId: gmailId, autoReply: auto });
        await query(`UPDATE processed_emails SET inquiry_id=$1 WHERE id=$2`, [openByBuyer.id, gmailId]).catch(() => {});
        out.replies_routed++; sample(subject, buyerEmail, 'reply');
        await markGmailRead(user, gmailId, tok.access_token, dryRun);
        continue;
      }
      if (dryRun) { out.new_inquiries++; sample(subject, buyerEmail, 'new(dry)'); continue; }

      const inquiryId = await receiveInquiry({
        spam_context: {
          subject,
          body,
          from_name: isRelay ? (data.buyer_name || null) : from.name,
          from_email: buyerEmail,
          we_ever_emailed: await haveWeEmailed(buyerEmail),
        },
        molecule_name: data.molecule_name || null,
        cas_number: data.cas_number || null,
        buyer_name: data.buyer_name || (isRelay ? null : from.name) || null,
        buyer_email: buyerEmail,
        buyer_company: data.buyer_company || null,
        quantity: data.quantity || null,
        quantity_unit: data.quantity_unit || null,
        intended_use: data.intended_use || null,
        country: data.country || null,
        message: data.message || body.slice(0, 500),
        full_text: body,
        sender_confirmed: !isRelay && authentic && buyerEmail === String(from.email || '').toLowerCase(),
        own_alert: ownAlert && isRelay,
        external_ref: proof.ok ? proof.ref : null,
        reference_problem: ownAlert && isRelay && !proof.ok ? proof.reason : null,
        source: proof.ok ? 'abiozen_form' : 'email',
      });
      await query(`UPDATE processed_emails SET inquiry_id=$1 WHERE id=$2`, [inquiryId, gmailId]).catch(() => {});
      const landedSpam = (await query(`SELECT status FROM inquiries WHERE id=$1`, [inquiryId])).rows[0]?.status === 'spam';
      if (landedSpam) { out.spam_blocked++; sample(subject, buyerEmail, 'spam_blocked'); }
      else { out.new_inquiries++; sample(subject, buyerEmail, 'new_inquiry'); }
      await markGmailRead(user, gmailId, tok.access_token, dryRun);
    } catch (e) { out.errors.push(`${gmailId}: ${e.message}`); }
  }

  out.skipped = out.skipped_subject + out.skipped_internal + out.skipped_no_sender + out.skipped_not_inquiry + out.skipped_no_buyer;
  await pollLog(out, dryRun);
  return out;
}

// Log a detailed poll summary to agent_activity_log: what was found and why each
// message was skipped (subject samples + decisions), for debugging the mailbox.
async function pollLog(out, dryRun) {
  if (dryRun) return;
  if (!out.checked && !out.warning && !(out.errors && out.errors.length)) return; // nothing new to report
  const reasons = [];
  if (out.skipped_subject) reasons.push(`${out.skipped_subject} subject-no-keyword`);
  if (out.skipped_not_inquiry) reasons.push(`${out.skipped_not_inquiry} not-inquiry`);
  if (out.skipped_internal) reasons.push(`${out.skipped_internal} internal`);
  if (out.skipped_no_buyer) reasons.push(`${out.skipped_no_buyer} no-buyer-email`);
  if (out.skipped_no_sender) reasons.push(`${out.skipped_no_sender} no-sender`);
  const samples = (out.samples || []).map(s => `"${s.subject}" <${s.from}> → ${s.decision}`).join(' | ');
  const reasoning = `Polled ${SALES_MAILBOX()}: listed ${out.listed} unread, ${out.checked} new, ${out.skipped_seen} already-seen. Created ${out.new_inquiries} inquiries, routed ${out.replies_routed} replies. Skipped: ${reasons.join(', ') || 'none'}.${out.warning ? ' WARNING: ' + out.warning : ''}${out.errors && out.errors.length ? ' ERRORS: ' + out.errors.slice(0, 5).join('; ') : ''}${samples ? ' Samples: ' + samples : ''}`.slice(0, 3000);
  await logAgentActivity({
    agent_name: AGENT, action_type: 'sales_mailbox_polled', user_id: null,
    reasoning, source_kpi: 'kpi-sg-sales',
    output_summary: `listed=${out.listed} new=${out.checked} inq=${out.new_inquiries} replies=${out.replies_routed} skip=${out.skipped}${out.warning ? ' WARN' : ''}`.slice(0, 300),
  }).catch(() => {});
}

// Best-effort: drop the UNREAD label (needs gmail.modify scope). Non-fatal.
async function markGmailRead(user, gmailId, accessToken, dryRun) {
  if (dryRun) return;
  try {
    await fetch(`https://gmail.googleapis.com/gmail/v1/users/${user}/messages/${gmailId}/modify`, {
      method: 'POST', headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ removeLabelIds: ['UNREAD'] }),
    });
  } catch (_) {}
}

// ── PART 2 — molecule pricing seed (20 GMP APIs) ──────────────────────────────
// [name, cas, price/kg, minGrams, leadDays, dmfAvailable, regStatus]
const PRICING_SEED = [
  ['Semaglutide', '910463-68-5', 85000, 1, 45, 1, 'DMF available'],
  ['Tirzepatide', '2023788-19-2', 95000, 1, 60, 0, 'DMF pending'],
  ['Liraglutide', '204656-20-2', 45000, 1, 30, 1, 'DMF available'],
  ['Metformin HCl', '1115-70-4', 25, 1000, 14, 1, 'DMF available'],
  ['Sitagliptin', '486460-32-6', 850, 100, 21, 1, 'DMF available'],
  ['Empagliflozin', '864070-44-0', 1200, 100, 21, 0, 'GMP'],
  ['Dapagliflozin', '461432-26-8', 1100, 100, 21, 0, 'GMP'],
  ['Apixaban', '503612-47-3', 450, 100, 14, 1, 'DMF available'],
  ['Rivaroxaban', '366789-02-8', 380, 100, 14, 0, 'GMP'],
  ['Atorvastatin', '134523-00-5', 65, 1000, 14, 1, 'DMF available'],
  ['Rosuvastatin', '287714-41-4', 85, 500, 14, 0, 'GMP'],
  ['Lisinopril', '76547-98-3', 45, 1000, 10, 1, 'DMF available'],
  ['Amlodipine', '88150-42-9', 35, 1000, 10, 0, 'GMP'],
  ['Omeprazole', '73590-58-6', 28, 1000, 10, 1, 'DMF available'],
  ['Ciprofloxacin HCl', '86393-32-0', 55, 1000, 14, 1, 'DMF available'],
  ['Azithromycin', '83905-01-5', 75, 500, 14, 0, 'GMP'],
  ['Osimertinib', '1421373-65-0', 12000, 10, 30, 0, 'GMP'],
  ['Ibrutinib', '936563-96-1', 8500, 10, 30, 0, 'GMP'],
  ['Lenalidomide', '191732-72-6', 15000, 5, 45, 0, 'GMP'],
  ['Abiraterone', '154229-18-2', 2800, 100, 21, 1, 'DMF available'],
];
// Top 20 research chemicals (research-use-only, non-GMP). [name, price/kg, minGrams, leadDays, purity]
const RESEARCH_PRICING_SEED = [
  ['4-Fluoroacetophenone', 85, 100, 7, '98%'],
  ['Semaglutide (research grade)', 12000, 1, 14, '98%'],
  ['Fmoc-L-Lysine(Boc)-OH', 450, 100, 10, '98%'],
  ['SPhos', 6500, 10, 14, '98%'],
  ['Grubbs Catalyst 2nd Gen', 45000, 1, 21, '98%'],
  ['Pd(OAc)2', 18000, 5, 14, '98%'],
  ['XPhos Pd G3', 95000, 1, 21, '98%'],
  ['Fmoc-AEEA-OH', 1200, 50, 10, '98%'],
  ['Berberine Chloride', 450, 500, 7, '98%'],
  ['Curcumin 98%', 180, 1000, 7, '98%'],
  ['Paclitaxel', 55000, 0.1, 30, '99%'],
  ['Artemisinin', 950, 100, 14, '98%'],
  ['Resveratrol 98%', 380, 500, 7, '98%'],
  ['Testosterone Cypionate', 2800, 100, 14, '98%'],
  ['BPC-157', 8500, 1, 21, '98%'],
  ['TB-500', 12000, 1, 21, '98%'],
  ['Dimethyl Malonate', 25, 5000, 7, '99%'],
  ['Di-tert-butyl dicarbonate (Boc2O)', 45, 1000, 7, '99%'],
  ['Fmoc-L-Histidine(Trt)-OH', 750, 100, 10, '98%'],
  ['Camptothecin', 4500, 0.1, 30, '98%'],
];
// Idempotent: inserts any missing GMP + research rows (ON CONFLICT DO NOTHING on
// LOWER(molecule_name)), so it safely tops up the catalog on every boot.
async function seedMoleculePricing() {
  let seeded = 0;
  for (const [name, cas, price, minG, lead, dmf, reg] of PRICING_SEED) {
    const samplePrice = Math.max(150, Math.round((price / 1000) * 5 * 1.5)); // ~5g at a premium
    const r = await query(
      `INSERT INTO molecule_pricing (id, molecule_name, cas_number, gmp_grade, purity, price_per_kg_usd,
         min_quantity_g, lead_time_days, sample_available, sample_price_usd, gmp_certified, dmf_available,
         coa_available, sds_available, regulatory_status, storage_conditions, shelf_life_months, active, created_at, updated_at)
       VALUES ($1,$2,$3,'GMP','99%+',$4,$5,$6,1,$7,1,$8,1,1,$9,'Store at 2-8°C, protect from light',36,1,NOW(),NOW())
       ON CONFLICT (LOWER(molecule_name)) DO NOTHING RETURNING id`,
      [crypto.randomUUID(), name, cas, price, minG, lead, samplePrice, dmf, reg]);
    if (r.rows.length) seeded++;
  }
  for (const [name, price, minG, lead, purity] of RESEARCH_PRICING_SEED) {
    const samplePrice = Math.max(120, Math.round((price / 1000) * Math.min(minG, 5) * 1.5));
    const r = await query(
      `INSERT INTO molecule_pricing (id, molecule_name, cas_number, gmp_grade, purity, price_per_kg_usd,
         min_quantity_g, lead_time_days, sample_available, sample_price_usd, gmp_certified, dmf_available,
         coa_available, sds_available, regulatory_status, storage_conditions, shelf_life_months, active, created_at, updated_at)
       VALUES ($1,$2,NULL,'RUO',$3,$4,$5,$6,1,$7,0,0,1,1,'Research Use Only','Store cool & dry, protect from light',36,1,NOW(),NOW())
       ON CONFLICT (LOWER(molecule_name)) DO NOTHING RETURNING id`,
      [crypto.randomUUID(), name, purity, price, minG, lead, samplePrice]);
    if (r.rows.length) seeded++;
  }
  const total = PRICING_SEED.length + RESEARCH_PRICING_SEED.length;
  if (seeded) await logAgentActivity({ agent_name: AGENT, action_type: 'pricing_seeded', reasoning: `Seeded ${seeded} molecule prices (GMP + research).`, source_kpi: 'kpi-sg-sales', output_summary: `seeded=${seeded}` }).catch(() => {});
  return { seeded, skipped: total - seeded };
}

// Payment confirmed (Stripe webhook or manual): open the order, move to production,
// and notify buyer + Naresh + procurement. Idempotent — safe to call more than once
// (Stripe may deliver a webhook multiple times).
async function markPaymentReceived(inquiryId, { amount } = {}) {
  const inq = (await query('SELECT * FROM inquiries WHERE id=$1', [inquiryId])).rows[0];
  if (!inq) return { error: 'inquiry not found' };
  if (['payment_received', 'in_production', 'shipped', 'completed'].includes(inq.status)) {
    return { ok: true, already: true, status: inq.status };
  }
  const pricing = await findPricing(inq.molecule_name, inq.cas_number);
  const ptl = productTypeLabelFor(pricing, inq.molecule_name);
  const qtyStr = `${inq.quantity_requested || ''}${inq.quantity_unit || ''}`;
  const total = Math.round(inq.order_value_usd || 0);
  const advance = Math.round(inq.advance_amount || total * 0.5);
  const lead = (await query(`SELECT lead_time_days FROM inquiry_quotes WHERE inquiry_id=$1 ORDER BY created_at DESC LIMIT 1`, [inquiryId])).rows[0]?.lead_time_days || 30;
  const eta = new Date(Date.now() + lead * 86400000).toISOString().slice(0, 10);

  // Create the order (payment_confirmed) if one wasn't already opened for this inquiry.
  let orderId = inq.order_id;
  if (!orderId) {
    orderId = crypto.randomUUID();
    await query(
      `INSERT INTO orders (id, order_date, amount, buyer_type, product_category, status, payment_confirmed, notes, created_at)
       VALUES ($1, to_char(NOW(),'YYYY-MM-DD'), $2, $3, $4, 'in_production', 1, $5, NOW())`,
      [orderId, total, inq.buyer_type || null, inq.molecule_name,
       `${inq.quote_ref || ''} · ${inq.buyer_company || inq.buyer_email} · ${qtyStr} · advance $${advance} paid · inquiry ${inquiryId}`]
    ).catch(e => console.error('[inquiry] order insert failed:', e.message));
  } else {
    await query(`UPDATE orders SET status='in_production', payment_confirmed=1 WHERE id=$1`, [orderId]).catch(() => {});
  }
  await query(`UPDATE inquiries SET status='in_production', payment_received_at=NOW(), order_id=$2, updated_at=NOW() WHERE id=$1`, [inquiryId, orderId]);

  // ── THE MONEY BECOMES A RECORD, BEFORE ANYONE IS TOLD A BALANCE EXISTS ────
  //
  // Until 2026-12-14 this function recorded a customer's payment as `payment_confirmed = 1` — a
  // boolean with no amount, date, method or reference — plus the sentence "advance $12,500 paid" in
  // a notes column. The email below then told the buyer "the remaining 50% balance is due before
  // shipment", and NOTHING IN THE SYSTEM KNEW THAT BALANCE EXISTED. Collections had nothing to
  // collect from, and revenue — which counts money collected — read zero while cash had arrived.
  //
  // Placed BEFORE the buyer confirmation deliberately: if the record is going to exist, it exists
  // before the customer is told what they owe. Non-fatal, because a paid order and its confirmation
  // must not fail because bookkeeping did — a failure is logged for a human instead of thrown.
  //
  // The reference is the idempotency key. markPaymentReceived is documented as safe to call more
  // than once because Stripe may redeliver, so a stable per-advance reference plus the partial
  // unique index on (company_id, invoice_id, reference) is what stops a redelivery from doubling
  // the receivable and chasing a customer for money they already paid.
  let moneyRecord = { ok: false, error: 'not attempted' };
  let moneyCtx = null;
  try {
    // Through the EXPLICIT MAPPING first, falling back to the sole-company rule only for an
    // unmapped agent. Before this, a second active company made every money path refuse with
    // `ambiguous_company` while orders carried on — correct refusal, silent books.
    const FO = require('../office/financial-ownership');
    const co = await FO.resolveCompanyForAgent(AGENT, { query });
    if (co.refusal) {
      moneyRecord = { ok: false, error: `company unresolved: ${co.refusal}`, detail: co.detail };
    } else {
      const CHAIN = require('../office/commercial-chain');
      const ctx = Object.freeze({ companyId: co.companyId });
      moneyCtx = ctx;
      moneyRecord = await CHAIN.recordConfirmedOrderMoney(ctx, {
        orderRef: inq.quote_ref || orderId,
        customerName: inq.buyer_company || inq.buyer_name || inq.buyer_email || 'Customer',
        customerEmail: inq.buyer_email || null,
        orderTotalCents: Math.round(total * 100),
        amountCents: Math.round((amount || advance) * 100),
        method: 'other',
        reference: `inquiry:${inquiryId}:advance`,
        recordedBy: AGENT,
      }, { query });
    }
  } catch (e) {
    moneyRecord = { ok: false, error: e && e.message ? e.message : String(e) };
  }
  if (!moneyRecord.ok) {
    console.error('[inquiry] money record failed for', inquiryId, '—', moneyRecord.error);
    // A DURABLE TASK, not just a log line. A console error and an activity row are where a
    // financial failure goes to be forgotten; this one sits in a queue until somebody closes it,
    // AND it blocks shipment, so goods cannot leave against an order whose money was never written.
    if (moneyCtx) {
      const FO = require('../office/financial-ownership');
      const t = await FO.openReconciliationTask(moneyCtx, {
        orderRef: inq.quote_ref || orderId, inquiryId, stage: 'payment',
        amountCents: Math.round((amount || advance) * 100),
        error: moneyRecord.error || 'unknown',
      }, { query });
      if (!t.ok) console.error('[inquiry] reconciliation task ALSO failed:', t.error);
    } else {
      console.error('[inquiry] no company context, so no reconciliation task could be opened for',
        inquiryId, '— this payment is recorded NOWHERE but in this log');
    }
    await logAgentActivity({ agent_name: AGENT, action_type: 'money_record_failed',
      reasoning: `Payment for ${inquiryId} was taken but no invoice/payment record was written: `
        + `${moneyRecord.error}. A reconciliation task was opened and fulfillment is blocked.`,
      source_kpi: 'kpi-sg-sales', output_summary: `inquiry=${inquiryId} order=${orderId}` }).catch(() => {});
  }

  // Buyer confirmation.
  await sendAndLog(inq, {
    subject: `Payment Confirmed — Order ${inq.quote_ref || ''} | Abiozen LLC`,
    body: `Dear ${inq.buyer_name || 'Customer'},\n\nPayment confirmed — thank you! Production starts today, and your estimated delivery is ${eta}.\n\nI'll keep you posted at each milestone; the remaining 50% balance is due before shipment.\n\nThank you for your trust in Abiozen.\n\nWarm regards,\n${REP_NAME}\n${REP_TITLE}, Abiozen LLC`,
    productTypeLabel: ptl,
  });
  // WhatsApp Naresh.
  const naresh = await getNaresh();
  if (naresh.whatsapp_number) await sendWhatsApp(naresh.whatsapp_number,
    `💰 PAYMENT RECEIVED — ${inq.buyer_company || inq.buyer_name || inq.buyer_email} — ${inq.molecule_name} $${(amount || advance).toLocaleString()} — Order ${inq.quote_ref || ''}`,
    { user_id: naresh.id || null, message_type: 'payment_received' }).catch(() => {});
  // Procurement: start production. Resolved by role; skipped when nobody holds it.
  const procurement = await getUser('procurement_director');
  if (procurement) await sendEmailOrReport({ to: procurement.email, cc: 'naren@abiozen.com',
    subject: `START PRODUCTION — ${inq.molecule_name} ${qtyStr} — Payment confirmed`,
    html: `<div style="font-family:Arial;max-width:640px"><h2 style="color:#1B3A6B">Payment confirmed — start production</h2>
      <p style="font-size:14px"><strong>Order:</strong> ${esc(inq.quote_ref || '')} · <strong>Buyer:</strong> ${esc(inq.buyer_company || inq.buyer_email)}<br>
      <strong>Molecule:</strong> ${esc(inq.molecule_name)} (CAS ${esc(inq.cas_number || 'TBC')}) · <strong>Qty:</strong> ${esc(qtyStr)}<br>
      <strong>Advance received:</strong> $${(amount || advance).toLocaleString()} · <strong>Order value:</strong> $${total.toLocaleString()} · <strong>Target delivery:</strong> ${eta}</p>
      <p>Please begin sourcing/production now.</p>
      <p><a href="${BASE_URL()}/#inquiry-agent" style="background:#0D7377;color:#fff;padding:10px 20px;border-radius:6px;text-decoration:none">Open Inquiry Agent →</a></p></div>` }, 'inquiry-agent: START PRODUCTION — inq.molecule_name qtyStr').catch(() => {});

  await logAgentActivity({ agent_name: AGENT, action_type: 'payment_received', reasoning: `Payment received for ${inquiryId} (${inq.quote_ref}) — order ${orderId} in production.`, source_kpi: 'kpi-sg-sales', output_summary: `inquiry=${inquiryId} order=${orderId} status=in_production amount=${amount || advance}` }).catch(() => {});
  return { ok: true, status: 'in_production', order_id: orderId, eta };
}

// ── SHIPMENT, DELIVERY AND THE BALANCE ──────────────────────────────────────
//
// `shipped` and `completed` have been in the inquiry status vocabulary, in OPEN_STATUSES and in the
// funnel map since this agent was written — and NOTHING EVER SET THEM. Production was a dead end: an
// order reached `in_production` and stopped there, so a buyer was told "estimated delivery is
// <date>" by an agent that had no way to record that anything had shipped.
//
// These three close it. Each is idempotent on the inquiry's own status, because a courier webhook
// and a human clicking the same button are the same event twice.
//
// NONE of them introduces a send path. Buyer notification goes through `sendAndLog`, the same gated
// route every other buyer email uses, so external communication stays HELD until authenticated
// founder activation and the records are written either way.

/**
 * Goods have left. Records the fulfillment, moves the inquiry to `shipped`, and tells the buyer the
 * balance is due — which is now a real outstanding amount rather than a sentence in an email.
 */
async function markShipped(inquiryId, { carrier = null, trackingNumber = null, shippedAt = null } = {}) {
  const inq = (await query('SELECT * FROM inquiries WHERE id=$1', [inquiryId])).rows[0];
  if (!inq) return { error: 'inquiry not found' };
  if (['shipped', 'completed'].includes(inq.status)) {
    return { ok: true, already: true, status: inq.status };
  }
  if (!['payment_received', 'in_production'].includes(inq.status)) {
    // Refused rather than forced: shipping something that was never paid for or produced is a
    // business error, and recording it would make the books agree with the mistake.
    return { ok: false, refused: 'not_in_production',
      detail: `inquiry ${inquiryId} is ${inq.status}; only a paid or in-production order can ship` };
  }
  const when = shippedAt || new Date().toISOString();
  const qtyStr = `${inq.quantity_requested || ''}${inq.quantity_unit || ''}`;
  const orderRef = inq.quote_ref || inq.order_id;

  // ── THE BOOKS MUST HAVE CLOSED BEFORE THE GOODS LEAVE ────────────────────
  //
  // A shipment is irreversible. Sending goods against an order whose payment was never recorded
  // means the only record that anything is owed is the one that failed — so this refuses on an open
  // reconciliation task or a missing invoice, and FAILS CLOSED if the check cannot be evaluated.
  const FO = require('../office/financial-ownership');
  const gate = await (async () => {
    const co = await FO.resolveCompanyForAgent(AGENT, { query });
    if (co.refusal) {
      return { allowed: false, reason: co.refusal,
        detail: `company unresolved (${co.refusal}), so whether this order is paid cannot be `
          + 'established. Refusing to ship rather than assuming.' };
    }
    return FO.fulfillmentAllowed(Object.freeze({ companyId: co.companyId }), { orderRef }, { query });
  })();
  if (!gate.allowed) {
    await logAgentActivity({ agent_name: AGENT, action_type: 'shipment_blocked',
      reasoning: `Shipment of ${orderRef} BLOCKED: ${gate.reason}. ${gate.detail || ''}`,
      source_kpi: 'kpi-sg-sales', output_summary: `inquiry=${inquiryId} reason=${gate.reason}` }).catch(() => {});
    return { ok: false, refused: gate.reason, detail: gate.detail, blocked_by_finance: true };
  }

  let record = { ok: false, error: 'not attempted' };
  let balance = null;
  try {
    const co = await FO.resolveCompanyForAgent(AGENT, { query });
    if (co.refusal) record = { ok: false, error: `company unresolved: ${co.refusal}` };
    else {
      const CHAIN = require('../office/commercial-chain');
      const ctx = Object.freeze({ companyId: co.companyId });
      const f = await CHAIN.openFulfillmentForOrder(ctx, {
        orderRef,
        description: `${inq.molecule_name || 'order'} ${qtyStr}`.trim(),
        quantity: inq.quantity_requested ? Number(inq.quantity_requested) : null,
        unit: inq.quantity_unit || null,
        carrier, trackingNumber, status: 'shipped', shippedAt: when, createdBy: AGENT,
      }, { query });
      balance = await CHAIN.orderBalance(ctx, { orderRef }, { query });
      record = { ok: true, fulfillment_id: f.fulfillment && f.fulfillment.id, created: f.created };
    }
  } catch (e) { record = { ok: false, error: e && e.message ? e.message : String(e) }; }
  if (!record.ok) console.error('[inquiry] fulfillment record failed for', inquiryId, '—', record.error);

  await query(`UPDATE orders SET status='shipped' WHERE id=$1`, [inq.order_id]).catch(() => {});
  await query(`UPDATE inquiries SET status='shipped', updated_at=NOW() WHERE id=$1`, [inquiryId]);

  const owed = balance && balance.balanceCents > 0
    ? `$${(balance.balanceCents / 100).toLocaleString()}`
    : null;
  await sendAndLog(inq, {
    subject: `Shipped — ${inq.quote_ref || ''} | Abiozen LLC`,
    body: `Dear ${inq.buyer_name || 'Customer'},\n\nYour order has shipped`
      + (carrier ? ` via ${carrier}` : '')
      + (trackingNumber ? ` (tracking ${trackingNumber})` : '') + '.'
      + (owed ? `\n\nThe remaining balance of ${owed} is now due.` : '')
      + `\n\nThank you for your trust in Abiozen.\n\nWarm regards,\n${REP_NAME}\n${REP_TITLE}, Abiozen LLC`,
  }).catch(() => {});

  await logAgentActivity({ agent_name: AGENT, action_type: 'shipped',
    reasoning: `Order ${orderRef} shipped${carrier ? ` via ${carrier}` : ''}.`
      + (owed ? ` Balance ${owed} outstanding.` : ' Nothing outstanding.')
      + (record.ok ? '' : ` Fulfillment record FAILED: ${record.error}`),
    source_kpi: 'kpi-sg-sales',
    output_summary: `inquiry=${inquiryId} order=${inq.order_id} status=shipped` }).catch(() => {});

  return { ok: true, status: 'shipped', order_id: inq.order_id, balance, record };
}

/** Delivered. Closes the fulfillment and the inquiry. */
async function markDelivered(inquiryId, { deliveredAt = null } = {}) {
  const inq = (await query('SELECT * FROM inquiries WHERE id=$1', [inquiryId])).rows[0];
  if (!inq) return { error: 'inquiry not found' };
  if (inq.status === 'completed') return { ok: true, already: true, status: 'completed' };
  if (inq.status !== 'shipped') {
    return { ok: false, refused: 'not_shipped',
      detail: `inquiry ${inquiryId} is ${inq.status}; delivery follows shipment` };
  }
  const orderRef = inq.quote_ref || inq.order_id;

  let record = { ok: false, error: 'not attempted' };
  try {
    const FO = require('../office/financial-ownership');
    const co = await FO.resolveCompanyForAgent(AGENT, { query });
    if (co.refusal) record = { ok: false, error: `company unresolved: ${co.refusal}` };
    else {
      const REC = require('../office/commercial-records');
      const ctx = Object.freeze({ companyId: co.companyId });
      const f = (await query(
        `SELECT id FROM commercial_fulfillments WHERE company_id=$1 AND order_ref=$2 ORDER BY created_at LIMIT 1`,
        [co.companyId, String(orderRef)])).rows[0];
      if (!f) record = { ok: false, error: 'no fulfillment to mark delivered' };
      else {
        await REC.markDelivered(ctx, { fulfillmentId: f.id, deliveredAt }, { query });
        record = { ok: true, fulfillment_id: f.id };
      }
    }
  } catch (e) { record = { ok: false, error: e && e.message ? e.message : String(e) }; }
  if (!record.ok) console.error('[inquiry] delivery record failed for', inquiryId, '—', record.error);

  await query(`UPDATE orders SET status='completed' WHERE id=$1`, [inq.order_id]).catch(() => {});
  await query(`UPDATE inquiries SET status='completed', updated_at=NOW() WHERE id=$1`, [inquiryId]);
  await logAgentActivity({ agent_name: AGENT, action_type: 'delivered',
    reasoning: `Order ${orderRef} delivered.` + (record.ok ? '' : ` Record FAILED: ${record.error}`),
    source_kpi: 'kpi-sg-sales',
    output_summary: `inquiry=${inquiryId} order=${inq.order_id} status=completed` }).catch(() => {});
  return { ok: true, status: 'completed', order_id: inq.order_id, record };
}

/**
 * The balance arrived. This is the half of the money the quotation email has always promised and
 * that nothing recorded until now.
 *
 * The reference is per-inquiry and distinct from the advance's, so the advance and the balance are
 * two real payments while a redelivery of either is still one.
 */
async function recordBalancePayment(inquiryId, { amount = null, method = 'other', reference = null } = {}) {
  const inq = (await query('SELECT * FROM inquiries WHERE id=$1', [inquiryId])).rows[0];
  if (!inq) return { error: 'inquiry not found' };
  const orderRef = inq.quote_ref || inq.order_id;
  const total = Math.round(inq.order_value_usd || 0);

  try {
    const FO = require('../office/financial-ownership');
    const co = await FO.resolveCompanyForAgent(AGENT, { query });
    if (co.refusal) return { ok: false, error: `company unresolved: ${co.refusal}` };
    const CHAIN = require('../office/commercial-chain');
    const ctx = Object.freeze({ companyId: co.companyId });

    const before = await CHAIN.orderBalance(ctx, { orderRef }, { query });
    if (!before) return { ok: false, error: `no invoice exists for ${orderRef}` };
    // Default to settling exactly what is outstanding, so a caller that knows only "they paid the
    // balance" cannot overpay the invoice by guessing.
    const cents = amount === null ? before.balanceCents : Math.round(amount * 100);
    if (cents <= 0) return { ok: true, already: true, balance: before };

    const paid = await CHAIN.recordOrderPayment(ctx, {
      orderRef,
      customerName: inq.buyer_company || inq.buyer_name || inq.buyer_email || 'Customer',
      customerEmail: inq.buyer_email || null,
      orderTotalCents: Math.round(total * 100),
      amountCents: cents,
      method,
      reference: reference || `inquiry:${inquiryId}:balance`,
      recordedBy: AGENT,
    }, { query });
    const after = await CHAIN.orderBalance(ctx, { orderRef }, { query });

    await logAgentActivity({ agent_name: AGENT, action_type: 'balance_received',
      reasoning: `Balance for ${orderRef}: invoice is now ${paid.invoice && paid.invoice.status}.`
        + (paid.duplicate ? ' (duplicate reference — nothing recorded twice)' : ''),
      source_kpi: 'kpi-sg-sales',
      output_summary: `inquiry=${inquiryId} balance_cents=${after && after.balanceCents}` }).catch(() => {});

    return { ok: true, duplicate: paid.duplicate, invoice_status: paid.invoice && paid.invoice.status,
      balance: after };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

// Map a verified Stripe event to a payment confirmation. Returns a small summary.
async function handleStripeEvent(event) {
  const type = event?.type;
  if (!['checkout.session.completed', 'payment_intent.succeeded'].includes(type)) return { ignored: true, type };
  const obj = event.data?.object || {};
  const md = obj.metadata || {};
  const inquiryId = md.inquiry_id;
  if (!inquiryId) return { ignored: true, reason: 'no inquiry_id in metadata', type };
  const amount = Math.round((obj.amount_total || obj.amount_received || obj.amount || 0) / 100) || undefined;
  const r = await markPaymentReceived(inquiryId, { amount });
  return { type, inquiry_id: inquiryId, ...r };
}

// Sales pipeline: kanban columns + weighted revenue forecast (Stage view).
// ── A DRAFTED QUOTE IS NOT A QUOTED DEAL ─────────────────────────────────────
//
// S2 introduced two statuses that did not exist when these columns were written:
// quote_awaiting_approval and quote_blocked. Both describe a quotation the BUYER HAS NOT SEEN.
//
// Left unlisted they fell through colOf's `|| 'qualifying'` and appeared as unqualified leads at
// 0.10 — a finished, priced quotation shown as an early enquiry. Adding them to `quoted` would be
// the opposite error at 0.35, a forecast weighted as though a buyer were considering an offer
// nobody has sent them.
//
// So each gets its own column. awaiting_approval sits BELOW quoted deliberately: the work is done
// and the buyer still knows nothing. blocked is weighted at ZERO — it cannot progress until a
// person acts on it, and putting forecast on stuck work is how a pipeline stops being a forecast.
const PIPELINE_COLS = {
  qualifying: ['new', 'in_conversation', 'kyb_pending', 'kyb_provided', 'kyb_passed'],
  awaiting_approval: ['quote_awaiting_approval'],
  blocked: ['quote_blocked'],
  quoted: ['quote_sent', 'negotiating'],
  accepted: ['accepted'],
  payment: ['payment_link_sent', 'payment_pending', 'payment_received'],
  production: ['in_production'],
  shipped: ['shipped', 'completed'],
};
const STAGE_PROB = { qualifying: 0.10, awaiting_approval: 0.20, blocked: 0.0,
  quoted: 0.35, accepted: 0.70, payment: 0.85, production: 0.95, shipped: 1.0 };
async function getPipeline() {
  const rows = (await query(`SELECT id, molecule_name, buyer_company, buyer_email, buyer_name, status, order_value_usd, quote_ref, quantity_requested, quantity_unit, updated_at FROM inquiries WHERE status <> 'closed' ORDER BY updated_at DESC`)).rows;
  // `|| 'qualifying'` used to be here, and it is how two S2 statuses came to be displayed as
  // unqualified leads with no indication that anything was unrecognised. An unknown status is now
  // REPORTED. A silent default on a status map is a map that quietly stops describing the system.
  const unclassified = [];
  const colOf = (st) => {
    const c = Object.keys(PIPELINE_COLS).find((k) => PIPELINE_COLS[k].includes(st));
    if (!c) { unclassified.push(st); return 'qualifying'; }
    return c;
  };
  const columns = {};
  for (const c of Object.keys(PIPELINE_COLS)) columns[c] = { items: [], value: 0, weighted: 0, prob: STAGE_PROB[c] };
  for (const r of rows) {
    const c = colOf(r.status);
    const v = Number(r.order_value_usd) || 0;
    columns[c].items.push({ id: r.id, molecule: r.molecule_name, company: r.buyer_company || r.buyer_email, status: r.status, value: v, quote_ref: r.quote_ref, qty: `${r.quantity_requested || ''}${r.quantity_unit || ''}`, updated_at: r.updated_at });
    columns[c].value += v; columns[c].weighted += v * (STAGE_PROB[c] || 0);
  }
  const total_pipeline = rows.reduce((s, r) => s + (Number(r.order_value_usd) || 0), 0);
  const unknownStatuses = [...new Set(unclassified)];
  const weighted_forecast = Math.round(Object.keys(columns).reduce((s, c) => s + columns[c].weighted, 0));
  const won = (await query(`SELECT COALESCE(SUM(order_value_usd),0) v FROM inquiries WHERE status IN ('payment_received','in_production','shipped','completed')`)).rows[0].v;
  return { columns, total_pipeline, weighted_forecast, won_value: Number(won), count: rows.length,
    // Surfaced rather than swallowed. A status this map does not know is counted in 'qualifying'
    // at 0.10, which is a guess — so the payload says which statuses were guessed at, and a reader
    // can tell "no unknowns" from "three unknowns quietly averaged in".
    unclassified_statuses: unknownStatuses };
}

module.exports = {
  retryWaitingReplies, receiveInquiry, recordInquiry, followUpInquiry, EXTERNAL_REF_DDL, externalRefConflicts, sendFirstResponse, processInboundReply, generateQuote, escalateToHuman,
  handleFollowUp, runInquiryAgent, seedMoleculePricing, findPricing, classifyBuyer,
  pollSalesEmailbox, findStock, findDemand, handleAcceptance, markPaymentReceived, getPipeline,
  markShipped, markDelivered, recordBalancePayment,
  handleStripeEvent, createStripePaymentLink,
  moleculeLabel, inquirySubject, moleculePhrase,
  // Exported for the malformed-CAS safety proof, so the check exercises the SHIPPED render
  // boundaries rather than a copy of them. A test that reimplements what it tests proves nothing:
  // on 30 Oct a test of the territory grant passed by grepping the source for its own query text.
  authoritativeCas, renderEmail, buildSpecsTable, productTypeLabelFor, recordDocumentedCost,
  // S2: the approval boundary. sendAndLog PREPARES and returns { ok:false, prepared:true };
  // releaseQuote and sendApprovedBuyerEmail are the only functions here that can reach a buyer.
  sendTemplate, senderAuthenticated, isAutoReply, recordSentByHand,
  sendAndLog, buildBuyerEmail, sendApprovedBuyerEmail, releaseQuote, prepareReviewedReply,
  recordDeliveredBuyerEmail, buyerEmailContext, accountableSignatory,
  quoteTerms, currentQuoteCommercial, cardPaymentLinksEnabled,
};
