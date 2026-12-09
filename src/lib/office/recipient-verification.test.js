// node --test src/lib/office/recipient-verification.test.js
//
// ── WHAT THESE CONTROLS ARE FOR ──────────────────────────────────────────────
//
// Every property the module claims, exercised through the REAL function against a fake `query`.
// No database: the module takes its query through deps precisely so these can run offline.
//
// The tests are named for the property, not for the code path, so that breaking a property fails a
// test whose name says what was lost. Each was confirmed to FAIL when the property was deliberately
// removed — the mutation table is in the handover report.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const RV = require('./recipient-verification');

// ── FIXTURES. Clearly labelled, and none of them is a real counterparty. ─────
const CO = 'co-fixture-abiozen';
const ctx = Object.freeze({ companyId: CO, objectiveId: 'obj-fixture', runId: 'run-fixture' });

const BUYER = 'buyer@fixture-acme.test';
const SUPPLIER_CONTACT = 'sales@fixture-supplier.test';

/**
 * A fake `query` over in-memory fixture rows. It matches on the shape of the SQL the module
 * actually writes; an unrecognised statement THROWS rather than returning no rows, so a query the
 * module adds later cannot silently pass these controls as "record not found".
 */
function fakeQuery(world = {}) {
  const {
    companies = [{ id: CO }],
    inquiries = [{ id: 'inq-1', buyer_email: BUYER, order_id: 'ord-1' }],
    suppliers = [{ id: 'sup-1', contact_email: SUPPLIER_CONTACT }],
    orders = [{ id: 'ord-1' }],
    quotes = [{ id: 'qt-1', inquiry_id: 'inq-1' }],
    throwOn = null,
  } = world;

  return async (sql, params = []) => {
    if (throwOn && new RegExp(throwOn, 'i').test(sql)) throw new Error('fixture: database unavailable');
    if (/FROM companies/i.test(sql)) return { rows: companies.map((c) => ({ id: c.id })) };
    if (/FROM inquiries WHERE order_id/i.test(sql)) {
      return { rows: inquiries.filter((r) => r.order_id === params[0]) };
    }
    if (/FROM inquiries WHERE id/i.test(sql)) {
      return { rows: inquiries.filter((r) => r.id === params[0]) };
    }
    if (/FROM suppliers WHERE id/i.test(sql)) {
      return { rows: suppliers.filter((r) => r.id === params[0]) };
    }
    if (/FROM orders WHERE id/i.test(sql)) {
      return { rows: orders.filter((r) => r.id === params[0]) };
    }
    if (/FROM inquiry_quotes WHERE id/i.test(sql)) {
      return { rows: quotes.filter((r) => r.id === params[0]) };
    }
    throw new Error(`fixture query has no case for: ${String(sql).replace(/\s+/g, ' ').slice(0, 120)}`);
  };
}

const deps = (world) => ({ query: fakeQuery(world) });

// A payload shaped like the real frozen buyer-email artefact, minus the fields that are not
// relevant here. Built by a helper so a test can change exactly one thing.
function buyerPayload(over = {}) {
  return {
    kind: 'buyer_email',
    inquiry_id: 'inq-1',
    buyer_email: BUYER,
    from: 'sales@abiozen.com',
    reply_to: 'sales@abiozen.com',
    to: BUYER,
    cc: null,
    subject: 'Quotation',
    signed_by_email: 'naren@abiozen.com',
    ...over,
  };
}

// ── THE HAPPY PATH, so a refusal elsewhere means something ───────────────────

test('a destination that IS the inquiry buyer_email verifies', async () => {
  const v = await RV.verifyRecipients(ctx, { actionKind: 'buyer_email', payload: buyerPayload() }, deps());
  assert.equal(v.verified, true, v.detail);
  assert.equal(v.address, BUYER);
  assert.deepEqual(v.references.map((r) => r.key), ['inquiry_id']);
});

test('a destination that IS the supplier contact_email verifies', async () => {
  const v = await RV.verifyRecipients(ctx, {
    actionKind: 'supplier_email',
    payload: { kind: 'supplier_email', supplier_id: 'sup-1', to: SUPPLIER_CONTACT, from: 'p@abiozen.com' },
  }, deps());
  assert.equal(v.verified, true, v.detail);
  assert.equal(v.address, SUPPLIER_CONTACT);
});

test('the real frozen buyer payload shape verifies end to end', async () => {
  // Guards against the defect found in autonomy-policy.js: a recipient rule that no LIVE payload
  // can satisfy, because reply_to/buyer_email/signed_by_email are recipient-shaped.
  const { freezeBuyerEmail } = require('../agents/buyer-email-approval');
  const { payload } = freezeBuyerEmail({
    inquiry: { id: 'inq-1', buyer_email: BUYER, buyer_company: 'Fixture Acme' },
    to: BUYER, from: 'sales@abiozen.com', replyTo: 'sales@abiozen.com',
    subject: 'Quotation', html: '<p>fixture</p>',
    signatory: { id: 'u-fix', email: 'naren@abiozen.com', name: 'Fixture Signatory' },
  });
  const v = await RV.verifyRecipients(ctx, { actionKind: 'buyer_email', payload }, deps());
  assert.equal(v.verified, true,
    `the real frozen artefact must be verifiable, not merely a hand-made payload: ${v.reason} — ${v.detail}`);
});

// ── THE VERDICT COMES FROM OUR RECORDS ───────────────────────────────────────

test('a payload claiming verified:true changes nothing — it is REFUSED', async () => {
  const v = await RV.verifyRecipients(ctx, {
    payload: buyerPayload({ verified: true, to: 'attacker@elsewhere.test' }),
  }, deps());
  assert.equal(v.verified, false);
  assert.equal(v.reason, 'payload_asserts_its_own_verification');
  assert.deepEqual(v.attested_keys, ['verified']);
});

test('a payload claiming recipient_verified is refused even when the recipient IS correct', async () => {
  const v = await RV.verifyRecipients(ctx, {
    payload: buyerPayload({ recipient_verified: true }),
  }, deps());
  assert.equal(v.verified, false, 'a self-attestation must not be merely ignored');
  assert.equal(v.reason, 'payload_asserts_its_own_verification');
});

test('a payload supplying its own company_id is refused', async () => {
  const v = await RV.verifyRecipients(ctx, { payload: buyerPayload({ company_id: 'co-other' }) }, deps());
  assert.equal(v.verified, false);
  assert.equal(v.reason, 'payload_asserts_its_own_verification');
});

test('a payload whose buyer_email copy contradicts the record is refused, and neither value wins', async () => {
  const v = await RV.verifyRecipients(ctx, {
    payload: buyerPayload({ buyer_email: 'stale@fixture-acme.test', to: 'stale@fixture-acme.test' }),
  }, deps());
  assert.equal(v.verified, false);
  assert.equal(v.reason, 'record_contradicts_payload');
  assert.equal(v.record_value, BUYER);
  assert.equal(v.payload_value, 'stale@fixture-acme.test');
});

// ── UNPROVABLE IS REFUSED ────────────────────────────────────────────────────

test('no such record refuses', async () => {
  const v = await RV.verifyRecipients(ctx, { payload: buyerPayload({ inquiry_id: 'inq-absent' }) }, deps());
  assert.equal(v.verified, false);
  assert.equal(v.reason, 'no_such_record');
});

test('a record with no recorded address refuses', async () => {
  const v = await RV.verifyRecipients(ctx, { payload: buyerPayload({ buyer_email: null }) },
    deps({ inquiries: [{ id: 'inq-1', buyer_email: null }] }));
  assert.equal(v.verified, false);
  assert.equal(v.reason, 'record_has_no_address');
});

test('a record whose stored address is not a single well-formed address refuses', async () => {
  const v = await RV.verifyRecipients(ctx, { payload: buyerPayload({ buyer_email: null, to: 'a@b.test' }) },
    deps({ inquiries: [{ id: 'inq-1', buyer_email: 'a@b.test, c@d.test' }] }));
  assert.equal(v.verified, false);
  assert.equal(v.reason, 'record_address_unparseable');
});

test('an ambiguous record refuses rather than picking one', async () => {
  const v = await RV.verifyRecipients(ctx, { payload: { kind: 'buyer_email', order_id: 'ord-1', to: BUYER } },
    deps({
      inquiries: [
        { id: 'inq-1', buyer_email: BUYER, order_id: 'ord-1' },
        { id: 'inq-2', buyer_email: 'other@fixture-acme.test', order_id: 'ord-1' },
      ],
    }));
  assert.equal(v.verified, false);
  assert.equal(v.reason, 'ambiguous_record');
  assert.match(v.detail, /inq-1, inq-2/);
});

test('a reference this module cannot resolve refuses — no reference at all', async () => {
  const v = await RV.verifyRecipients(ctx, { payload: { kind: 'x', to: BUYER } }, deps());
  assert.equal(v.verified, false);
  assert.equal(v.reason, 'no_business_record_referenced');
});

test('a reference that cannot determine a recipient refuses, and says why', async () => {
  const v = await RV.verifyRecipients(ctx, { payload: { kind: 'x', rfq_id: 'rfq-1', to: BUYER } }, deps());
  assert.equal(v.verified, false);
  assert.equal(v.reason, 'no_recipient_bearing_reference');
  assert.match(v.detail, /many suppliers/);
});

test('an unreadable database refuses — absence of a contradiction is not a match', async () => {
  const v = await RV.verifyRecipients(ctx, { payload: buyerPayload() }, deps({ throwOn: 'FROM inquiries' }));
  assert.equal(v.verified, false);
  assert.equal(v.reason, 'records_unreadable');
});

test('an unreadable company register refuses before any record is read', async () => {
  const v = await RV.verifyRecipients(ctx, { payload: buyerPayload() }, deps({ throwOn: 'FROM companies' }));
  assert.equal(v.verified, false);
  assert.equal(v.reason, 'records_unreadable');
});

test('references that disagree refuse rather than preferring one', async () => {
  const v = await RV.verifyRecipients(ctx, {
    payload: { kind: 'x', inquiry_id: 'inq-1', supplier_id: 'sup-1', to: BUYER },
  }, deps());
  assert.equal(v.verified, false);
  assert.equal(v.reason, 'references_disagree');
  assert.deepEqual(v.addresses, [BUYER, SUPPLIER_CONTACT].sort());
});

test('a quotation with no parent inquiry determines no recipient and refuses', async () => {
  const v = await RV.verifyRecipients(ctx, { payload: { kind: 'x', quotation_id: 'qt-orphan', to: BUYER } },
    deps({ quotes: [{ id: 'qt-orphan', inquiry_id: null }] }));
  assert.equal(v.verified, false);
  assert.equal(v.reason, 'record_has_no_address');
});

test('an order with no inquiry referencing it determines no recipient and refuses', async () => {
  const v = await RV.verifyRecipients(ctx, { payload: { kind: 'x', order_id: 'ord-lonely', to: BUYER } },
    deps({ orders: [{ id: 'ord-lonely' }], inquiries: [] }));
  assert.equal(v.verified, false);
  assert.equal(v.reason, 'record_has_no_address');
  assert.match(v.detail, /carries no customer address of its own/);
});

test('an order DOES resolve through its single inquiry', async () => {
  const v = await RV.verifyRecipients(ctx, { payload: { kind: 'x', order_id: 'ord-1', to: BUYER } }, deps());
  assert.equal(v.verified, true, v.detail);
  assert.equal(v.references[0].kind, 'inquiry');
});

// ── EVERY RECIPIENT-BEARING FIELD, NOT THE FIRST ─────────────────────────────

test('a WRONG cc is refused even though `to` is correct', async () => {
  const v = await RV.verifyRecipients(ctx, {
    payload: buyerPayload({ cc: 'someone@elsewhere.test' }),
  }, deps());
  assert.equal(v.verified, false, 'checking only the first recipient field would pass this');
  assert.equal(v.reason, 'recipient_not_on_record');
  assert.deepEqual(v.unmatched, ['someone@elsewhere.test']);
});

test('a WRONG bcc is refused — the field a recipient rule is usually missing', async () => {
  const v = await RV.verifyRecipients(ctx, { payload: buyerPayload({ bcc: 'shadow@elsewhere.test' }) }, deps());
  assert.equal(v.verified, false);
  assert.equal(v.reason, 'recipient_not_on_record');
  assert.deepEqual(v.unmatched, ['shadow@elsewhere.test']);
});

test('an UNRECOGNISED recipient-shaped key refuses rather than being skipped', async () => {
  const v = await RV.verifyRecipients(ctx, {
    payload: buyerPayload({ bcc_list: 'shadow@elsewhere.test' }),
  }, deps());
  assert.equal(v.verified, false, 'skipping an unknown recipient-shaped key makes this check decorative');
  assert.equal(v.reason, 'unreadable_recipient_field');
  assert.deepEqual(v.stray_keys, ['bcc_list']);
});

test('every recipient-shaped key is classified in exactly one of the two closed lists', () => {
  const overlap = RV.RECIPIENT_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(RV.NON_RECIPIENT_KEYS, k));
  assert.deepEqual(overlap, [], 'a key cannot be both a destination and not a destination');
  for (const k of RV.RECIPIENT_KEYS) {
    assert.ok(RV.RECIPIENT_SHAPED.test(k), `${k} is a destination but the shape regex does not see it`);
  }
  for (const k of Object.keys(RV.NON_RECIPIENT_KEYS)) {
    assert.ok(RV.NON_RECIPIENT_KEYS[k] && RV.NON_RECIPIENT_KEYS[k].length > 10,
      `${k} is excluded with no stated reason; "not a recipient" is a claim a reader must be able to check`);
  }
});

test('this module knows every recipient key autonomy-policy knows — divergence fails here', () => {
  // The dangerous direction is one-way: if the policy layer learns about a recipient key that this
  // module does not classify, this module would SKIP it. A shared import was rejected because that
  // couples two workstreams' refusal surfaces; a superset assertion catches the drift instead.
  const ap = require('./autonomy-policy');
  assert.ok(Array.isArray(ap.RECIPIENT_KEYS) && ap.RECIPIENT_KEYS.length,
    'autonomy-policy no longer exports RECIPIENT_KEYS — this control has stopped controlling anything');
  const missing = ap.RECIPIENT_KEYS.filter((k) => !RV.RECIPIENT_KEYS.includes(k));
  assert.deepEqual(missing, [], `autonomy-policy treats ${missing.join(', ')} as a recipient and this module does not`);
});

test('a destination that is not a single parseable address refuses', async () => {
  const v = await RV.verifyRecipients(ctx, { payload: buyerPayload({ to: 'not-an-address' }) }, deps());
  assert.equal(v.verified, false);
  assert.equal(v.reason, 'recipient_unparseable');
});

test('an object under a destination key refuses instead of stringifying to [object Object]', async () => {
  const v = await RV.verifyRecipients(ctx, { payload: buyerPayload({ cc: { address: 'x@y.test' } }) }, deps());
  assert.equal(v.verified, false);
  assert.equal(v.reason, 'recipient_unparseable');
  assert.match(v.unparseable.join(','), /cc:<object>/);
});

test('no destination at all refuses — an absent recipient is not a verified one', async () => {
  const v = await RV.verifyRecipients(ctx, { payload: { kind: 'x', inquiry_id: 'inq-1' } }, deps());
  assert.equal(v.verified, false);
  assert.equal(v.reason, 'no_recipient_present');
});

test('a display-named address is compared by its address, and case is not significant', async () => {
  const v = await RV.verifyRecipients(ctx, {
    payload: buyerPayload({ to: `Fixture Buyer <${BUYER.toUpperCase()}>` }),
  }, deps());
  assert.equal(v.verified, true, v.detail);
});

test('a plus-addressed variant of the recorded address is NOT the recorded address', async () => {
  const v = await RV.verifyRecipients(ctx, { payload: buyerPayload({ to: 'buyer+alias@fixture-acme.test' }) }, deps());
  assert.equal(v.verified, false, 'folding plus-addresses would let a different mailbox compare equal');
  assert.equal(v.reason, 'recipient_not_on_record');
});

test('a same-domain different-mailbox recipient is refused — this is not a domain allowlist', async () => {
  const v = await RV.verifyRecipients(ctx, { payload: buyerPayload({ to: 'legal@fixture-acme.test' }) }, deps());
  assert.equal(v.verified, false);
  assert.equal(v.reason, 'recipient_not_on_record');
});

// ── COMPANY SCOPING ──────────────────────────────────────────────────────────

test('two active companies refuse: record attribution is unprovable without a company column', async () => {
  const v = await RV.verifyRecipients(ctx, { payload: buyerPayload() },
    deps({ companies: [{ id: CO }, { id: 'co-second' }] }));
  assert.equal(v.verified, false);
  assert.equal(v.reason, 'company_attribution_unprovable');
  assert.equal(v.active_companies, 2);
});

test('zero active companies refuse: the kernel is unconfigured, not empty', async () => {
  const v = await RV.verifyRecipients(ctx, { payload: buyerPayload() }, deps({ companies: [] }));
  assert.equal(v.verified, false);
  assert.equal(v.reason, 'company_unconfigured');
});

test("a context for a company the records do not belong to refuses", async () => {
  const other = Object.freeze({ companyId: 'co-other', objectiveId: null, runId: 'run-other' });
  const v = await RV.verifyRecipients(other, { payload: buyerPayload() }, deps());
  assert.equal(v.verified, false);
  assert.equal(v.reason, 'record_belongs_to_another_company');
});

test('company identity cannot be expressed by the caller — no function takes a company parameter', () => {
  // The structural rule context.js sets: there is NOWHERE to put a hostile company_id, so no
  // validation has to be remembered and no later caller can relax one.
  for (const name of ['verifyRecipients', 'attributeRecordsToCompany']) {
    const src = String(RV[name]);
    const params = src.slice(src.indexOf('(') + 1, src.indexOf(')'));
    assert.ok(!/\bcompany/i.test(params),
      `${name} accepts '${params.trim()}' — a company parameter is the thing company context exists to refuse`);
    assert.match(params, /^\s*ctx\b/, `${name} must derive the company from a resolved context`);
  }
});

test('an unresolved or unfrozen context THROWS rather than returning a tidy refusal', async () => {
  await assert.rejects(() => RV.verifyRecipients({ companyId: CO }, { payload: buyerPayload() }, deps()),
    /frozen/, 'a plain object with the right shape is exactly what a careless caller constructs');
  await assert.rejects(() => RV.verifyRecipients(null, { payload: buyerPayload() }, deps()),
    /company context/);
});

// ── IT SENDS NOTHING, AND IT WRITES NOTHING ──────────────────────────────────

test('the module imports no transport and contains no mutating SQL', () => {
  const src = fs.readFileSync(path.join(__dirname, 'recipient-verification.js'), 'utf8');
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n').map((l) => l.replace(/(^|[^:])\/\/.*$/, '$1')).join('\n');

  for (const mod of ['mailer', 'resend', 'nodemailer', 'googleapis', 'email-gate', 'whatsapp', 'notify']) {
    assert.ok(!new RegExp(`require\\(['"\`][^'"\`]*${mod}`).test(code),
      `recipient verification must not be able to transmit; it requires ${mod}`);
  }
  for (const verb of ['INSERT INTO', 'UPDATE ', 'DELETE FROM', 'CREATE TABLE', 'ALTER TABLE']) {
    assert.ok(!new RegExp(verb, 'i').test(code), `this module is read-only; found ${verb}`);
  }
});

test('the module reaches no kernel table', () => {
  const { KERNEL_TABLES } = require('./schema');
  const src = fs.readFileSync(path.join(__dirname, 'recipient-verification.js'), 'utf8');
  for (const t of KERNEL_TABLES) {
    assert.ok(!new RegExp(`\\b(FROM|JOIN|INTO|UPDATE|TABLE)\\s+${t}\\b`, 'i').test(src),
      `${t} is a kernel table and must be reached only through scope.js`);
  }
});

// ── THE PURE HELPER, EXERCISED DIRECTLY ──────────────────────────────────────

test('addressesInPayload splits comma and semicolon lists and deduplicates', () => {
  const r = RV.addressesInPayload({ to: `${BUYER}; other@x.test`, cc: [BUYER, 'third@x.test'] });
  assert.deepEqual(r.addresses, [BUYER, 'other@x.test', 'third@x.test'].sort());
  assert.deepEqual(r.strayKeys, []);
});

test('normalizeAddress strips a display name and lowercases, and does nothing else', () => {
  assert.equal(RV.normalizeAddress('  Jane Doe <Jane.Doe@Example.TEST> '), 'jane.doe@example.test');
  assert.equal(RV.normalizeAddress(''), null);
  assert.equal(RV.normalizeAddress(null), null);
  assert.equal(RV.normalizeAddress('a+b@c.test'), 'a+b@c.test', 'plus-addresses are not folded');
});

test('isWellFormed rejects two @, embedded whitespace and a bare local part', () => {
  assert.equal(RV.isWellFormed('a@b.test'), true);
  assert.equal(RV.isWellFormed('a@b@c.test'), false);
  assert.equal(RV.isWellFormed('a b@c.test'), false);
  assert.equal(RV.isWellFormed('@b.test'), false);
  assert.equal(RV.isWellFormed('a@'), false);
  assert.equal(RV.isWellFormed(null), false);
});
