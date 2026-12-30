// LINKABL partnership draft — specific about them, modest about us, and unsent.
//   node --test src/lib/linkabl/partnership-draft.test.js
//
// Every company-specific line must come from a field the qualifier actually wrote.
// The failure this guards is a partnership approach that misdescribes the
// recipient's own stack, which is worse than no approach at all.

const { test } = require('node:test');
const assert = require('node:assert');

const { partnershipDraft, qualify, SUBJECT_TEMPLATE } = require('./partnership-draft');

// A prospect in the shape the Linkabl qualifier leaves behind.
const prime = Object.freeze({
  product: 'linkabl',
  name: 'Northbridge Technical Staffing',
  region: 'Chicago, IL',
  subtype: 'tech',
  booking_platform: 'bullhorn',
  reachable: true,
  website: 'https://example.invalid',
  status: 'qualified',
});

// ────────────────────────────────────────────────────────── qualification

test('an ATS is the qualifying signal — Linkabl polarity is inverted', () => {
  const q = qualify(prime);
  assert.strictEqual(q.qualified, true);
  assert.ok(q.evidence.some((e) => /Bullhorn/.test(e)));
});

test('no ATS is NOT a prime Linkabl prospect', () => {
  const q = qualify({ ...prime, booking_platform: null });
  assert.strictEqual(q.qualified, false);
  assert.strictEqual(q.reason, 'no_ats_detected');
});

test('a prospect that has not been qualified yet is refused', () => {
  assert.strictEqual(qualify({ ...prime, status: 'new' }).reason, 'not_qualified_yet');
});

test('a rejected prospect is refused, and rejection outranks everything', () => {
  assert.strictEqual(qualify({ ...prime, status: 'rejected' }).reason, 'rejected');
});

test('an unreachable site is refused and carries the reason', () => {
  const q = qualify({ ...prime, reachable: false, unreachable_reason: 'dns' });
  assert.strictEqual(q.qualified, false);
  assert.strictEqual(q.detail, 'dns');
});

test("another product's prospect is refused", () => {
  assert.strictEqual(qualify({ ...prime, product: 'golfnex' }).reason, 'wrong_product');
});

test('a nameless record is refused rather than addressed generically', () => {
  const r = partnershipDraft({ ...prime, name: null });
  assert.strictEqual(r.ok, false);
  assert.ok(r.missing.includes('name'));
});

// ───────────────────────────────────────────────────────────── the subject

test('the subject is the founder-specified format with the company substituted', () => {
  const r = partnershipDraft(prime);
  assert.strictEqual(r.subject,
    'Strategic Recruitment Partnership | Northbridge Technical Staffing & Adifice (Linkabl.ai)');
  // The template itself keeps exactly one slot.
  assert.strictEqual((SUBJECT_TEMPLATE.match(/\{company\}/g) || []).length, 1);
});

test('no placeholder survives into a rendered subject', () => {
  const r = partnershipDraft(prime);
  assert.ok(!/\{company\}|\[Client Company\]/.test(r.subject));
});

// ─────────────────────────────────────────────────────────────── the body

test('the body names the detected ATS, in its display form', () => {
  const r = partnershipDraft(prime);
  assert.match(r.body, /Bullhorn/);
  assert.ok(!/bullhorn/.test(r.body.replace(/Bullhorn/g, '')), 'the raw token should not also appear');
});

test('the body names the region and the field, both from the record', () => {
  const r = partnershipDraft(prime);
  assert.match(r.body, /Chicago, IL/);
  assert.match(r.body, /IT and technology staffing/);
});

test('an unmapped platform renders as its token rather than being dropped', () => {
  // Dropping the one fact that qualified them defeats the purpose of writing.
  const r = partnershipDraft({ ...prime, booking_platform: 'newats' });
  assert.strictEqual(r.ok, true);
  assert.match(r.body, /newats/);
});

test('a prospect with no region still produces clean prose', () => {
  const r = partnershipDraft({ ...prime, region: null });
  assert.strictEqual(r.ok, true);
  assert.ok(!/ in \./.test(r.body) && !/undefined|null/.test(r.body));
});

test('the legal entity is Adifice Technologies and the platform is Linkabl.ai', () => {
  const r = partnershipDraft(prime);
  assert.match(r.body, /Adifice Technologies/);
  assert.match(r.body, /Linkabl\.ai/);
});

test('NO metric, client count, placement figure or reference is claimed', () => {
  const r = partnershipDraft(prime);
  // This system holds no such figure that is true of Linkabl.ai today, so the
  // draft must not contain one. A digit here is almost certainly a fabrication.
  const claims = /\b\d+\s*(clients?|placements?|firms?|customers?|years?|%)/i;
  assert.ok(!claims.test(r.body), 'the draft states an unsupported figure');
  assert.ok(!/trusted by|industry[- ]leading|proven results/i.test(r.body));
});

// ────────────────────────────────────────────────── sender, recipient, dispatch

test('the sender is the registered Linkabl commercial identity', () => {
  const r = partnershipDraft(prime);
  assert.strictEqual(r.from, 'naren@adificetechnologies.com');
});

test('the sender is never an Abiozen address', () => {
  const r = partnershipDraft(prime);
  assert.ok(!/@abiozen\.com/.test(r.from));
  assert.ok(!/@abiozen\.com/.test(r.body));
});

test('the recipient is left for a person to choose', () => {
  const r = partnershipDraft(prime);
  // The only addresses on a prospect row were scraped from a website. An
  // approach addressed from a scrape is the provenance problem this system
  // refuses elsewhere.
  assert.strictEqual(r.to, null);
});

test('the draft says plainly that it has not been sent', () => {
  const r = partnershipDraft(prime);
  assert.match(r.dispatch, /NOT SENT/);
  assert.match(r.dispatch, /email\.send/);
});

// ───────────────────────────────────────────────────────────────── handoff

test('the handoff covers vendorship before any requirement is worked', () => {
  const r = partnershipDraft(prime);
  const all = r.handoff.join(' | ');
  assert.match(all, /vendorship/i);
  assert.match(all, /onboarding/i);
  assert.match(all, /job demand|requisitions/i);
  assert.match(all, /recruiter/i);
});

test('the qualification cites where the signal came from', () => {
  const r = partnershipDraft(prime);
  assert.match(r.qualification.source, /booking_platform/);
  assert.strictEqual(r.qualification.platform, 'bullhorn');
});

test('a refused prospect yields NO partial draft', () => {
  const r = partnershipDraft({ ...prime, booking_platform: null });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.subject, undefined);
  assert.strictEqual(r.body, undefined);
});
