// ── IS THIS RECIPIENT THE ONE ALREADY ON THE RECORD? ─────────────────────────
//
//   const v = await verifyRecipients(ctx, { actionKind, payload }, deps);
//   if (!v.verified) { /* do not prepare, do not release, do not send */ }
//
// ── WHY THIS FILE EXISTS ─────────────────────────────────────────────────────
//
// The policy layer's only recipient restriction is `recipient_domains` in
// src/lib/office/autonomy-policy.js: a literal domain allowlist. A domain allowlist cannot express
// either of the two restrictions commercial autonomy actually needs —
//
//     "the person who wrote to us"        (inquiries.buyer_email)
//     "the contact on this supplier"      (suppliers.contact_email)
//
// — and widening it until a real message passes authorizes sending to EVERY address at those
// domains. `acme.com` on the allowlist authorizes legal@, ceo@ and press@ as readily as the buyer
// who filled in the form.
//
// Nothing today compares a message's recipient against the record it claims to be about.
// buyer-email-approval.js freezes `to` from a caller argument and `buyer_email` from the inquiry
// IN THE SAME PAYLOAD, and compares them nowhere; supplier-email-approval.js does the same with
// `to` and `supplier_id`. Both are correct about what they freeze. Neither asks whether the two
// agree.
//
// ── THE VERDICT COMES FROM OUR RECORDS, NEVER FROM THE PAYLOAD ───────────────
//
// A boolean in the payload would re-create the loophole that made `capability: 'email.alert'`
// decorative: an assurance the caller supplies about itself. So this module reads the business
// record and compares. It goes further and REFUSES a payload that carries a self-attestation key
// at all (`verified`, `recipient_verified`, …) — refusing is stronger than ignoring, because an
// ignored field still reads, to the next person, as though something checked it.
//
// The denormalised copies a frozen payload keeps (`buyer_email`, `supplier_email`) are treated as
// EVIDENCE TO CONTRADICT, not as truth: if the payload's copy disagrees with the record, the
// payload is stale or tampered and this refuses rather than preferring either value.
//
// ── UNPROVABLE IS REFUSED ────────────────────────────────────────────────────
//
// No record, no recorded address, two records where one was expected, a reference this module
// cannot resolve, a reference that cannot determine a recipient at all, an unreadable database —
// every one of them refuses. The absence of a contradiction is not evidence of a match.
//
// ── EVERY RECIPIENT-BEARING FIELD, NOT THE FIRST ONE ─────────────────────────
//
// Two closed lists, not one. autonomy-policy.js has a single list of recipient keys and refuses
// any OTHER recipient-shaped key as unreadable — which is fail-closed and correct in direction,
// but means its `recipient_domains` bound can never be satisfied by a real frozen payload:
// `buyer_email`, `reply_to` and `signed_by_email` are all recipient-SHAPED, none is in its list,
// so every live buyer_email payload comes back `unreadable_recipient_field`. Verified against the
// real functions, 2026-12-09. That file belongs to another workstream and is not touched here;
// the defect is recorded because this module must not repeat it.
//
// So: RECIPIENT_KEYS are destinations. NON_RECIPIENT_KEYS are recipient-shaped fields that are
// deliberately NOT destinations, each listed with the reason it is not one. A recipient-shaped key
// in neither list refuses — which is what stops a `bcc_list` added next month from being skipped.
//
// ── COMPANY SCOPING, AND THE HONEST LIMIT OF IT ──────────────────────────────
//
// `inquiries`, `orders`, `suppliers` and `inquiry_quotes` HAVE NO company_id COLUMN. Only the
// kernel tables, `agent_runs` and `outbound_ledger` carry one. So a company predicate on a
// business record is not available to be written, and writing one would be a lie in SQL.
//
// This follows the precedent context.js already set for exactly this gap
// (resolveCompanyForReadSession): attribute the records only when the answer is unambiguous.
//
//     exactly one active company, and it is the context's  → attributable
//     zero active companies                                → refuse: the kernel is unconfigured
//     two or more active companies                         → REFUSE, loudly
//
// The refusal is the feature. It makes "verify a recipient against another company's record"
// unreachable by making record attribution itself unprovable the moment a second tenant exists,
// rather than by a predicate against a column that is not there. When that day comes the fix is a
// company column on the business tables, which is a migration and a ruling, not a patch here.
//
// ── WHAT THIS MODULE IS NOT ──────────────────────────────────────────────────
//
// It sends nothing and imports no transport — asserted by a control in its test file, not just
// stated here. It is read-only: it contains no INSERT, UPDATE or DELETE.
//
// It is NOT the single accessor of the tables it reads. It cannot be: `inquiries` is queried in 12
// files and `suppliers` in 18, and consolidating them is a refactor of the commerce platform the
// founder has explicitly ruled out. What this module does instead is carry the company attribution
// itself, above, and read nothing else.
//
// ── A CONSEQUENCE WORTH KNOWING BEFORE USING IT ──────────────────────────────
//
// Because EVERY recipient must be the record's address, a `cc` to a colleague refuses. That is
// deliberate. The alternative is an exemption for "internal" addresses decided from environment
// configuration — which is the shape of the `email.alert` loophole, where a recipient rule was
// narrow by convention and wide by construction. A deliberate internal-cc rule is a decision for
// the founder; until it is taken, this refuses and names the address, so the refusal is diagnosable
// rather than mysterious.

'use strict';

const { assertContext } = require('./context');

function lazyQuery() { return require('../db').query; }
function q(deps) { return (deps && deps.query) || lazyQuery(); }

// ── THE THREE CLOSED LISTS ───────────────────────────────────────────────────

// Anything matching this is about an email address. Whether it is a DESTINATION is then decided by
// the two lists below; a key that matches and is in neither refuses.
const RECIPIENT_SHAPED = /(^|_)(to|cc|bcc|recipient|recipients|email|emails|address|addresses)(_|$)/i;

// Destinations. Every address found under these keys must be the record's address.
const RECIPIENT_KEYS = Object.freeze([
  'to', 'cc', 'bcc', 'to_email', 'recipient', 'recipients', 'email', 'emails',
  'recipient_email', 'recipient_emails', 'to_addresses', 'bcc_email', 'cc_email',
]);

// Recipient-shaped fields that are deliberately NOT destinations. The reason is recorded with each
// one, because "not a recipient" is a claim a reader should be able to check.
const NON_RECIPIENT_KEYS = Object.freeze({
  from: 'the sending address; the message originates here rather than arriving here',
  from_email: 'the sending address; the message originates here rather than arriving here',
  reply_to: 'where a reply is directed, not where this message is delivered',
  reply_to_email: 'where a reply is directed, not where this message is delivered',
  sender_email: 'the sending address; the message originates here rather than arriving here',
  signed_by_email: 'the accountable signatory inside the company, not a destination',
  // Denormalised copies of the record's own address. Not destinations — and checked against the
  // record anyway, as evidence that can contradict the payload. See CONTRADICTABLE_COPIES.
  buyer_email: "a copy of the inquiry's recorded address, compared rather than trusted",
  supplier_email: "a copy of the supplier's recorded address, compared rather than trusted",
  contact_email: "a copy of the record's recorded address, compared rather than trusted",
});

// A payload may not tell us it has been verified. Presence refuses.
const SELF_ATTESTATION_KEYS = Object.freeze([
  'verified', 'recipient_verified', 'recipient_verification', 'verification',
  'trusted', 'skip_verification', 'allow_recipient', 'recipient_override',
  'company_id', 'companyId',
]);

// Payload copies of a record's address, and which resolved record field each must equal.
const CONTRADICTABLE_COPIES = Object.freeze({
  buyer_email: 'inquiry',
  supplier_email: 'supplier',
  contact_email: 'supplier',
});

// ── REFERENCES ───────────────────────────────────────────────────────────────
//
// Which payload keys name a business record, and which of those can determine a recipient at all.
// `rfq_id` is the instructive case: it names a real record, and an RFQ has MANY suppliers, so it
// determines no single address. Listing it as unresolvable-by-design is more useful than omitting
// it, because an omitted key would be reported as unknown and read as a bug.
const REFERENCE_RESOLVERS = Object.freeze(['inquiry_id', 'order_id', 'supplier_id', 'quotation_id', 'quote_id',
  'research_contact_id']);

const NON_DETERMINING_REFERENCES = Object.freeze({
  rfq_id: 'an RFQ addresses many suppliers, so it determines no single recipient; pass supplier_id',
  campaign_id: 'a campaign addresses an audience; a campaign send is verified per recipient by '
    + 'src/lib/office/campaign.js, not by a record address',
  objective_id: 'an objective is internal and names no counterparty',
  run_id: 'a run is internal and names no counterparty',
  solicitation_id: 'a federal solicitation names an agency, not a stored contact address',
});

// ── ADDRESS NORMALIZATION ────────────────────────────────────────────────────
//
// Lowercase and trimmed, display name stripped. NOTHING ELSE. No domain-only comparison, no
// plus-address folding, no fuzzy match: every one of those would make a different address compare
// equal to the recorded one, which is the whole thing this module exists to prevent.
function normalizeAddress(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  const angled = s.match(/<([^>]+)>\s*$/);
  return (angled ? angled[1] : s).trim().toLowerCase() || null;
}

function isWellFormed(addr) {
  if (!addr) return false;
  const at = addr.lastIndexOf('@');
  if (at <= 0 || at === addr.length - 1) return false;
  if (/[\s,;<>]/.test(addr)) return false;
  return addr.indexOf('@') === at; // exactly one @
}

/**
 * Every destination address in the payload, plus whatever made the payload unreadable.
 *
 * Pure. Returns { addresses, strayKeys, unparseable } — `addresses` is deduplicated and sorted so
 * a refusal reads the same way twice.
 */
function addressesInPayload(payload) {
  const p = (payload && typeof payload === 'object') ? payload : {};
  const strayKeys = Object.keys(p)
    .filter((k) => RECIPIENT_SHAPED.test(k)
      && !RECIPIENT_KEYS.includes(k)
      && !Object.prototype.hasOwnProperty.call(NON_RECIPIENT_KEYS, k))
    .sort();

  const addresses = [];
  const unparseable = [];
  for (const k of RECIPIENT_KEYS) {
    const v = p[k];
    if (v === undefined || v === null) continue;
    // An object or a nested array under a recipient key is a shape this module cannot read. Treated
    // as unparseable rather than coerced through String(), which would turn {} into '[object Object]'
    // and quietly drop a real destination.
    const list = Array.isArray(v) ? v : [v];
    for (const item of list) {
      if (item === null || item === undefined) continue;
      if (typeof item === 'object') { unparseable.push(`${k}:<${Array.isArray(item) ? 'array' : 'object'}>`); continue; }
      for (const part of String(item).split(/[,;]/)) {
        const addr = normalizeAddress(part);
        if (!addr) continue;
        if (!isWellFormed(addr)) { unparseable.push(`${k}:${addr}`); continue; }
        if (!addresses.includes(addr)) addresses.push(addr);
      }
    }
  }
  return { addresses: addresses.sort(), strayKeys, unparseable: unparseable.sort() };
}

function refusal(reason, detail, extra = {}) {
  return { verified: false, reason, detail, ...extra };
}

// ── COMPANY ATTRIBUTION ──────────────────────────────────────────────────────
//
// Derives from the context and checks it against the companies table. It takes NO company argument
// — the context is the only source, exactly as context.js requires — and refuses whenever the
// business tables cannot be attributed to one company. See the header.
async function attributeRecordsToCompany(ctx, deps = {}) {
  let rows;
  try {
    rows = (await q(deps)(`SELECT id FROM companies WHERE status = 'active' ORDER BY created_at, id`)).rows;
  } catch (e) {
    return refusal('records_unreadable',
      `the company register could not be read (${e && e.message}); an unattributable record cannot `
      + 'verify a recipient');
  }
  if (!rows || rows.length === 0) {
    return refusal('company_unconfigured',
      'no active company exists, so a business record cannot be attributed to one. This is a '
      + 'configuration gap, not an empty result.');
  }
  if (rows.length > 1) {
    return refusal('company_attribution_unprovable',
      `${rows.length} active companies exist and inquiries/orders/suppliers/inquiry_quotes/`
      + 'research_contacts carry no '
      + 'company_id column, so which company this record belongs to is UNKNOWN. Refusing rather '
      + 'than attributing it to the context\'s company by assumption. Resolving this needs a '
      + 'company column on the business tables, not a default here.',
      { active_companies: rows.length });
  }
  if (rows[0].id !== ctx.companyId) {
    return refusal('record_belongs_to_another_company',
      `the business records belong to company ${rows[0].id}; this context is company ${ctx.companyId}`);
  }
  return { verified: true, companyId: rows[0].id };
}

// ── RECORD RESOLUTION ────────────────────────────────────────────────────────
//
// Each resolver returns { address, label } on success, or a refusal. Read-only, one statement each,
// and every one of them refuses on absence rather than falling through to another record.

async function resolveInquiry(id, deps) {
  let rows;
  try {
    rows = (await q(deps)(`SELECT id, buyer_email FROM inquiries WHERE id = $1`, [id])).rows;
  } catch (e) {
    return refusal('records_unreadable', `inquiry ${id} could not be read (${e && e.message})`);
  }
  if (!rows.length) return refusal('no_such_record', `no inquiry ${id} exists`);
  // A primary key cannot return two rows. Checked anyway: "should be impossible" is the category
  // every defect in this repository has come from, and the cost is one comparison.
  if (rows.length > 1) return refusal('ambiguous_record', `inquiry ${id} matched ${rows.length} rows`);
  const address = normalizeAddress(rows[0].buyer_email);
  if (!address) {
    return refusal('record_has_no_address',
      `inquiry ${id} records no buyer_email, so there is no recorded address to match against`);
  }
  if (!isWellFormed(address)) {
    return refusal('record_address_unparseable',
      `inquiry ${id} records buyer_email '${address}', which is not a single well-formed address`);
  }
  return { verified: true, address, label: `inquiry ${id}`, kind: 'inquiry' };
}

async function resolveSupplier(id, deps) {
  let rows;
  try {
    rows = (await q(deps)(`SELECT id, contact_email FROM suppliers WHERE id = $1`, [id])).rows;
  } catch (e) {
    return refusal('records_unreadable', `supplier ${id} could not be read (${e && e.message})`);
  }
  if (!rows.length) return refusal('no_such_record', `no supplier ${id} exists`);
  if (rows.length > 1) return refusal('ambiguous_record', `supplier ${id} matched ${rows.length} rows`);
  const address = normalizeAddress(rows[0].contact_email);
  if (!address) {
    return refusal('record_has_no_address',
      `supplier ${id} records no contact_email, so there is no recorded address to match against`);
  }
  if (!isWellFormed(address)) {
    return refusal('record_address_unparseable',
      `supplier ${id} records contact_email '${address}', which is not a single well-formed address`);
  }
  return { verified: true, address, label: `supplier ${id}`, kind: 'supplier' };
}

// ── ORDERS CARRY NO ADDRESS, SO THIS IS A JOIN AND NOT A LOOKUP ──────────────
//
// `orders` is (id, order_date, amount, buyer_type, product_category, status, notes,
// payment_confirmed). There is no customer email on it and no customer foreign key. The only
// durable link to a person is `inquiries.order_id`, written by the inquiry agent.
//
// So "the customer on this order" is answerable only through the inquiry that produced it, and the
// link is not unique by construction — nothing stops two inquiries naming one order. TWO rows is
// therefore a real possibility and an ambiguous one: picking either would be choosing which
// customer an order belongs to. It refuses.
async function resolveOrder(id, deps) {
  let order;
  let inqs;
  try {
    order = (await q(deps)(`SELECT id FROM orders WHERE id = $1`, [id])).rows;
    inqs = (await q(deps)(
      `SELECT id, buyer_email FROM inquiries WHERE order_id = $1 ORDER BY id`, [id])).rows;
  } catch (e) {
    return refusal('records_unreadable', `order ${id} could not be read (${e && e.message})`);
  }
  if (!order.length) return refusal('no_such_record', `no order ${id} exists`);
  if (!inqs.length) {
    return refusal('record_has_no_address',
      `order ${id} exists but no inquiry references it, and the orders table carries no customer `
      + 'address of its own, so this order determines no recipient');
  }
  if (inqs.length > 1) {
    return refusal('ambiguous_record',
      `${inqs.length} inquiries reference order ${id} (${inqs.map((r) => r.id).join(', ')}); which `
      + 'customer the order belongs to is ambiguous and is not guessed');
  }
  const address = normalizeAddress(inqs[0].buyer_email);
  if (!address) {
    return refusal('record_has_no_address',
      `order ${id} resolves to inquiry ${inqs[0].id}, which records no buyer_email`);
  }
  if (!isWellFormed(address)) {
    return refusal('record_address_unparseable',
      `order ${id} resolves to inquiry ${inqs[0].id}, whose buyer_email '${address}' is not a `
      + 'single well-formed address');
  }
  return { verified: true, address, label: `order ${id} via inquiry ${inqs[0].id}`,
    kind: 'inquiry', viaInquiryId: inqs[0].id };
}

// A quotation carries no address either; its recipient is the buyer on its parent inquiry.
async function resolveQuotation(id, deps) {
  let rows;
  try {
    rows = (await q(deps)(`SELECT id, inquiry_id FROM inquiry_quotes WHERE id = $1`, [id])).rows;
  } catch (e) {
    return refusal('records_unreadable', `quotation ${id} could not be read (${e && e.message})`);
  }
  if (!rows.length) return refusal('no_such_record', `no quotation ${id} exists`);
  if (rows.length > 1) return refusal('ambiguous_record', `quotation ${id} matched ${rows.length} rows`);
  if (!rows[0].inquiry_id) {
    return refusal('record_has_no_address',
      `quotation ${id} references no inquiry, and inquiry_quotes carries no address of its own, so `
      + 'it determines no recipient');
  }
  const inq = await resolveInquiry(rows[0].inquiry_id, deps);
  if (!inq.verified) {
    return refusal(inq.reason, `quotation ${id} resolves through inquiry ${rows[0].inquiry_id}: ${inq.detail}`);
  }
  return { verified: true, address: inq.address, label: `quotation ${id} via ${inq.label}`,
    kind: 'inquiry', viaInquiryId: rows[0].inquiry_id };
}

// ── A RESEARCH CONTACT, AND THE ONE EXTRA RULE IT NEEDS ──────────────────────
//
// "the enriched contact on this research organization" — the recipient of governed prospect
// outreach. Same shape as the supplier resolver, with ONE additional refusal that the others do
// not need:
//
//   research_contacts.email_status MUST be 'verified'.
//
// Apollo records its own verdict there: verified | unverified | likely_to_engage | null. Only the
// first is a confirmed mailbox. `likely_to_engage` is the one to watch — it reads as a quality
// signal and says NOTHING about whether the address is correct, being a propensity guess about a
// person rather than a confirmation of their inbox.
//
// This lives HERE, in the release path, and not only in the preparation that built the approval.
// A gate enforced solely at prepare time is a gate a hand-made approval walks around, and the
// release must not depend on the preparation having been careful. It is the same reasoning that
// put recipient verification in this module rather than in the two *-email-approval files.
async function resolveResearchContact(id, deps) {
  let rows;
  try {
    rows = (await q(deps)(
      `SELECT id, email, email_status, email_attested_by, email_attested_at
         FROM research_contacts WHERE id = $1`, [id])).rows;
  } catch (e) {
    return refusal('records_unreadable', `research contact ${id} could not be read (${e && e.message})`);
  }
  if (!rows.length) return refusal('no_such_record', `no research contact ${id} exists`);
  if (rows.length > 1) return refusal('ambiguous_record', `research contact ${id} matched ${rows.length} rows`);
  const address = normalizeAddress(rows[0].email);
  if (!address) {
    return refusal('record_has_no_address',
      `research contact ${id} records no email, so there is no recorded address to match against`);
  }
  if (!isWellFormed(address)) {
    return refusal('record_address_unparseable',
      `research contact ${id} records email '${address}', which is not a single well-formed address`);
  }
  // 'institution_published' (founder directive 2026-12-14) is a founder's recorded attestation that
  // the institution published this address on its own page. It counts ONLY with the attestation
  // present on the row — a status someone typed without the who and when is not an attestation.
  const attested = rows[0].email_status === 'institution_published'
    && !!rows[0].email_attested_by && !!rows[0].email_attested_at;
  if (rows[0].email_status !== 'verified' && !attested) {
    return refusal('record_address_unverified',
      `research contact ${id} records email_status '${rows[0].email_status || 'null'}'. Only `
      + "'verified' is a confirmed mailbox: a guessed address is a stranger's inbox if the guess is "
      + 'wrong, and the bounce it earns counts against the campaign threshold protecting every '
      + 'other recipient.');
  }
  return { verified: true, address, label: `research contact ${id}`, kind: 'research_contact' };
}

const RESOLVERS = Object.freeze({
  inquiry_id: resolveInquiry,
  research_contact_id: resolveResearchContact,
  supplier_id: resolveSupplier,
  order_id: resolveOrder,
  quotation_id: resolveQuotation,
  quote_id: resolveQuotation,
});

/**
 * Is every destination in this payload the address already recorded on the record it references?
 *
 * @param ctx      a frozen company context from src/lib/office/context.js
 * @param payload  the prepared action payload — the artefact an approval row freezes
 *
 * (Phrased that way on purpose. The first draft said "frozen in-to the approvals table" with the
 * real table name, and scripts/check-office-scope-discipline.js flagged it: its `sqlUses` pattern
 * matches a SQL keyword followed by a kernel table name ANYWHERE in the file, comments included,
 * and `into` is an ordinary English word. Reworded rather than exempted — adding an exemption for
 * product code is the one thing that checker refuses, and it is right to.)
 * @returns {{verified:true, address, references, addresses} | {verified:false, reason, detail}}
 *
 * NEVER THROWS for a refusal, with one exception: a context that is not a resolved frozen context
 * throws, because that is a programming error in the caller rather than an unverifiable recipient,
 * and swallowing it would let an unscoped caller read a refusal as "this recipient is wrong".
 */
async function verifyRecipients(ctx, { actionKind = null, payload } = {}, deps = {}) {
  assertContext(ctx);

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return refusal('no_payload', 'recipient verification requires the prepared action payload');
  }

  // 1. The payload may not vouch for itself.
  const attested = SELF_ATTESTATION_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(payload, k));
  if (attested.length) {
    return refusal('payload_asserts_its_own_verification',
      `the payload carries ${attested.sort().join(', ')}. A recipient verdict comes from our records; `
      + 'a payload that claims to be verified is refused rather than ignored, because an ignored '
      + 'field reads to the next person as though something checked it.',
      { attested_keys: attested.sort() });
  }

  // 2. Every recipient-shaped key must be one of the two closed lists.
  const found = addressesInPayload(payload);
  if (found.strayKeys.length) {
    return refusal('unreadable_recipient_field',
      `the payload carries recipient-shaped field(s) ${found.strayKeys.join(', ')} that this module `
      + 'cannot classify. Skipping them would make this check decorative — a bcc nobody listed is '
      + 'exactly how a recipient restriction becomes ornamental. Add the key to RECIPIENT_KEYS or '
      + 'to NON_RECIPIENT_KEYS, deliberately.',
      { stray_keys: found.strayKeys });
  }
  if (found.unparseable.length) {
    return refusal('recipient_unparseable',
      `the payload carries destination value(s) this module cannot read as a single address: `
      + `${found.unparseable.join(', ')}`,
      { unparseable: found.unparseable });
  }
  if (!found.addresses.length) {
    return refusal('no_recipient_present',
      'the payload names no destination, so there is nothing to verify. An absent recipient is not '
      + 'a verified one.');
  }

  // 3. The records must be attributable to this context's company before they are read.
  const attribution = await attributeRecordsToCompany(ctx, deps);
  if (!attribution.verified) return attribution;

  // 4. Which business records does the payload reference?
  const refKeys = REFERENCE_RESOLVERS.filter((k) => payload[k] !== undefined && payload[k] !== null);
  if (!refKeys.length) {
    const nonDetermining = Object.keys(NON_DETERMINING_REFERENCES)
      .filter((k) => payload[k] !== undefined && payload[k] !== null).sort();
    if (nonDetermining.length) {
      return refusal('no_recipient_bearing_reference',
        `the payload references ${nonDetermining.join(', ')}, none of which determines a recipient: `
        + nonDetermining.map((k) => `${k} — ${NON_DETERMINING_REFERENCES[k]}`).join('; '),
        { non_determining_references: nonDetermining });
    }
    return refusal('no_business_record_referenced',
      `the payload references no business record this module can resolve (expected one of `
      + `${REFERENCE_RESOLVERS.join(', ')}), so there is no recorded address to compare against. `
      + 'An unverifiable recipient is not a verified one.');
  }

  // 5. Resolve every reference. All of them must succeed and all must agree.
  const resolved = [];
  for (const k of refKeys) {
    const r = await RESOLVERS[k](String(payload[k]), deps);
    if (!r.verified) return refusal(r.reason, `${k}=${payload[k]}: ${r.detail}`, { reference: k });
    resolved.push({ key: k, ...r });
  }
  const distinct = [...new Set(resolved.map((r) => r.address))];
  if (distinct.length > 1) {
    return refusal('references_disagree',
      'the payload references records with different recorded addresses — '
      + resolved.map((r) => `${r.label} → ${r.address}`).join('; ')
      + '. Which one the message is to is ambiguous and is not guessed.',
      { addresses: distinct.sort() });
  }
  const recorded = distinct[0];

  // 6. The payload's own copies of the record's address must not contradict the record.
  for (const [key, kind] of Object.entries(CONTRADICTABLE_COPIES)) {
    const v = payload[key];
    if (v === undefined || v === null || String(v).trim() === '') continue;
    if (!resolved.some((r) => r.kind === kind)) continue;
    const copy = normalizeAddress(v);
    if (copy !== recorded) {
      return refusal('record_contradicts_payload',
        `the payload records ${key}='${copy}' while ${resolved.find((r) => r.kind === kind).label} `
        + `records '${recorded}'. The payload is stale or altered; neither value is preferred over `
        + 'the other and nothing is rewritten — re-prepare against the current record.',
        { field: key, payload_value: copy, record_value: recorded });
    }
  }

  // 7. EVERY destination must be the recorded address. Not the first one.
  const unmatched = found.addresses.filter((a) => a !== recorded);
  if (unmatched.length) {
    return refusal('recipient_not_on_record',
      `${unmatched.length} of ${found.addresses.length} destination(s) are not the address recorded `
      + `on ${resolved.map((r) => r.label).join(' / ')} ('${recorded}'): ${unmatched.join(', ')}. `
      + 'Every recipient is checked, including cc and bcc; an internal cc is refused here on '
      + 'purpose — see the header.',
      { recorded, unmatched, addresses: found.addresses });
  }

  return {
    verified: true,
    reason: 'recipient_is_the_address_on_the_record',
    actionKind: actionKind || null,
    companyId: attribution.companyId,
    address: recorded,
    addresses: found.addresses,
    references: resolved.map((r) => ({ key: r.key, label: r.label, kind: r.kind })),
  };
}

module.exports = {
  RECIPIENT_SHAPED, RECIPIENT_KEYS, NON_RECIPIENT_KEYS, SELF_ATTESTATION_KEYS,
  CONTRADICTABLE_COPIES, REFERENCE_RESOLVERS, NON_DETERMINING_REFERENCES,
  normalizeAddress, isWellFormed, addressesInPayload,
  attributeRecordsToCompany, verifyRecipients, resolveResearchContact,
};
