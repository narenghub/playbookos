'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const G = require('./rfq-letter-gate');

const SHA = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);

const letter = (o = {}) => ({
  id: o.id || 'frl-1',
  opportunity_id: o.opportunity_id || 'SPE4A627T226M',
  supplier_name: o.supplier_name || 'INTEK Marine Technology LLC',
  supplier_cage: o.supplier_cage === undefined ? '1UHZ1' : o.supplier_cage,
  subject: o.subject || 'Distribution enquiry — MIL-PRF-32217, NSN 6850-01-574-8506',
  body: o.body === undefined ? 'x'.repeat(120) : o.body,
  body_sha256: o.body_sha256 || SHA,
  approved_body_sha256: o.approved_body_sha256 === undefined ? null : o.approved_body_sha256,
  version: o.version || 1,
  state: o.state || 'draft',
  signatory_id: o.signatory_id === undefined ? 'cs-abiozen-principal' : o.signatory_id,
  approval_id: o.approval_id === undefined ? null : o.approval_id,
  approved_by: o.approved_by === undefined ? null : o.approved_by,
  approved_at: o.approved_at === undefined ? null : o.approved_at,
  recipient_email: o.recipient_email === undefined ? null : o.recipient_email,
  contact_source: o.contact_source === undefined ? null : o.contact_source,
  contact_verified_at: o.contact_verified_at === undefined ? null : o.contact_verified_at,
  contact_verified_by: o.contact_verified_by === undefined ? null : o.contact_verified_by,
  sent_at: o.sent_at === undefined ? null : o.sent_at,
  sent_by: o.sent_by === undefined ? null : o.sent_by,
  is_test: o.is_test === true,
  prepared_at: o.prepared_at || '2026-12-04T10:00:00Z',
  requirement_summary: o.requirement_summary === undefined ? '427 BX, 334 days ADO' : o.requirement_summary,
  asks_for: o.asks_for || ['distribution_position', 'traceability', 'unit_of_issue', 'lead_time', 'price_conditional'],
});

const approved = (o = {}) => letter({
  state: 'approved', approval_id: 'appr-1', approved_by: 'naren@abiozen.com',
  approved_at: '2026-12-06T20:00:00Z', approved_body_sha256: o.approved_body_sha256 || SHA, ...o,
});

const verifiedContact = {
  recipient_email: 'commercial@intekmarine.example',
  contact_source: 'supplier_website',
  contact_verified_at: '2026-12-06T19:00:00Z',
  contact_verified_by: 'naren@abiozen.com',
};

// ── CONTACT CLASSIFICATION — the four states, not two ───────────────────────────────────────────

test('no address at all is absent, and says the notice commonly gives none', () => {
  const c = G.classifyContact(letter());
  assert.equal(c.state, 'absent');
  assert.match(c.because, /no recipient address/);
});

test('a typed address with no recorded source is PRESENT BUT UNVERIFIED', () => {
  // This is the INTEK state and the whole reason the classifier has four outcomes. Any check that
  // only asks whether recipient_email is set reports this as fine.
  const c = G.classifyContact(letter({ recipient_email: 'sales@intek.example' }));
  assert.equal(c.state, 'present_unverified');
  assert.match(c.because, /not a verified one/);
});

test('an aggregator source is refused by name, not by silence', () => {
  const c = G.classifyContact(letter({
    recipient_email: 'a@b.example', contact_source: 'aggregator',
    contact_verified_at: '2026-12-06T19:00:00Z', contact_verified_by: 'someone',
  }));
  assert.equal(c.state, 'refused_source');
  assert.match(c.because, /aggregator/);
  assert.match(c.because, /not verification/);
});

test('every refused source is refused, and every verifying source verifies', () => {
  for (const src of G.REFUSED_SOURCES) {
    const c = G.classifyContact(letter({
      recipient_email: 'a@b.example', contact_source: src,
      contact_verified_at: 'x', contact_verified_by: 'y',
    }));
    assert.equal(c.state, 'refused_source', `${src} must be refused`);
  }
  for (const src of G.VERIFYING_SOURCES) {
    const c = G.classifyContact(letter({ ...verifiedContact, contact_source: src }));
    assert.equal(c.state, 'verified', `${src} must verify`);
  }
});

test('a source nobody listed is not quietly treated as verification', () => {
  const c = G.classifyContact(letter({
    recipient_email: 'a@b.example', contact_source: 'linkedin',
    contact_verified_at: 'x', contact_verified_by: 'y',
  }));
  assert.equal(c.state, 'unknown_source');
});

test('the database-impossible branch is classified, not passed', () => {
  // frl_contact_verification_paired makes this unreachable. A check whose impossible branch
  // returns "fine" is one schema change from being wrong.
  const c = G.classifyContact(letter({
    contact_verified_at: 'x', contact_verified_by: 'y', recipient_email: null,
  }));
  assert.equal(c.state, 'inconsistent');
  assert.match(c.because, /frl_contact_verification_paired/);
});

// ── SUBMIT ──────────────────────────────────────────────────────────────────────────────────────

test('a draft with a body and a signatory may be submitted', () => {
  assert.equal(G.canSubmitForApproval(letter()).ok, true);
});

test('submitting does NOT require a verified contact', () => {
  // Approving the text and sourcing the address are independent work. Requiring both to submit
  // would serialise them for no reason.
  const v = G.canSubmitForApproval(letter({ recipient_email: null }));
  assert.equal(v.ok, true);
});

test('a letter with no signatory cannot be submitted', () => {
  const v = G.canSubmitForApproval(letter({ signatory_id: null }));
  assert.equal(v.ok, false);
  assert.equal(v.code, 'NO_SIGNATORY');
});

test('an empty body cannot be submitted', () => {
  const v = G.canSubmitForApproval(letter({ body: 'too short' }));
  assert.equal(v.ok, false);
  assert.equal(v.code, 'NO_BODY');
});

// ── APPROVE ─────────────────────────────────────────────────────────────────────────────────────

test('only a submitted letter can be approved, and a draft says why', () => {
  const v = G.canApprove(letter({ state: 'draft' }), 'naren@abiozen.com');
  assert.equal(v.ok, false);
  assert.equal(v.code, 'WRONG_STATE');
  assert.match(v.because, /author's work/);
});

test('an approval with nobody named is refused', () => {
  const v = G.canApprove(letter({ state: 'ready_for_approval' }), '');
  assert.equal(v.ok, false);
  assert.equal(v.code, 'NO_ACTOR');
});

test('approving text that changed since it was read is refused', () => {
  const v = G.canApprove(letter({ state: 'ready_for_approval' }), 'naren@abiozen.com',
    { expectedBodySha: OTHER });
  assert.equal(v.ok, false);
  assert.equal(v.code, 'TEXT_CHANGED');
});

test('a submitted letter read in the same breath may be approved', () => {
  const v = G.canApprove(letter({ state: 'ready_for_approval' }), 'naren@abiozen.com',
    { expectedBodySha: SHA });
  assert.equal(v.ok, true);
});

// ── SEND — the central guard ─────────────────────────────────────────────────────────────────────

test('an unapproved letter cannot be sent, whatever else is true', () => {
  const v = G.canSend(letter({ state: 'ready_for_approval', ...verifiedContact }));
  assert.equal(v.ok, false);
  assert.equal(v.code, 'NOT_APPROVED');
  assert.match(v.because, /without the Director's explicit approval/);
});

test('an approved letter with NO verified contact cannot be sent, and the remedy is not re-approval', () => {
  // The distinction the module exists for. Approving again achieves nothing, and a queue that
  // showed this as "awaiting approval" would send the owner round a loop.
  const v = G.canSend(approved());
  assert.equal(v.ok, false);
  assert.equal(v.code, 'CONTACT_NOT_VERIFIED');
  assert.match(v.remedy, /approving again changes nothing/);
});

test('an approved letter whose text changed since approval cannot be sent', () => {
  const v = G.canSend(approved({ body_sha256: OTHER, approved_body_sha256: SHA, ...verifiedContact }));
  assert.equal(v.ok, false);
  assert.equal(v.code, 'TEXT_CHANGED_SINCE_APPROVAL');
});

test('TEST EVIDENCE CAN NEVER BE SENT, even approved and verified', () => {
  const v = G.canSend(approved({ is_test: true, ...verifiedContact }));
  assert.equal(v.ok, false);
  assert.equal(v.code, 'TEST_EVIDENCE');
  assert.match(v.because, /must not authorize a real transaction/);
});

test('approved, unchanged and verified is sendable by a person', () => {
  const v = G.canSend(approved({ ...verifiedContact }));
  assert.equal(v.ok, true);
  assert.match(v.because, /a person may send it/);
});

test('an already-sent letter is not sendable again', () => {
  const v = G.canSend(approved({ state: 'sent', sent_at: 'x', sent_by: 'y', ...verifiedContact }));
  assert.equal(v.ok, false);
  assert.equal(v.code, 'ALREADY_SENT');
});

// ── WAITING ON ──────────────────────────────────────────────────────────────────────────────────

test('waitingOn separates the four not-sent situations', () => {
  assert.equal(G.waitingOn(letter({ state: 'draft' })), 'author');
  assert.equal(G.waitingOn(letter({ state: 'ready_for_approval' })), 'director_approval');
  assert.equal(G.waitingOn(approved()), 'verified_contact');
  assert.equal(G.waitingOn(approved({ ...verifiedContact })), 'send');
  assert.equal(G.waitingOn(approved({ state: 'sent', sent_at: 'x', sent_by: 'y', ...verifiedContact })),
    'supplier_response');
});

// ── THE QUEUE ───────────────────────────────────────────────────────────────────────────────────

test('the queue is available and reports counts per situation', () => {
  const q = G.approvalQueue([
    letter({ id: 'a', state: 'ready_for_approval' }),
    approved({ id: 'b' }),
    approved({ id: 'c', ...verifiedContact }),
    letter({ id: 'd', state: 'draft' }),
  ], { today: '2026-12-06' });
  assert.equal(q.available, true);
  assert.equal(q.awaiting_director, 1);
  assert.equal(q.blocked_no_verified_contact, 1);
  assert.equal(q.ready_to_send, 1);
  assert.equal(q.with_author, 1);
});

test('the owner\'s own queue sorts first', () => {
  const q = G.approvalQueue([
    letter({ id: 'draft', state: 'draft' }),
    approved({ id: 'blocked' }),
    letter({ id: 'mine', state: 'ready_for_approval' }),
  ], { today: '2026-12-06' });
  assert.equal(q.items[0].id, 'mine');
});

test('withdrawn and superseded letters leave the queue', () => {
  const q = G.approvalQueue([
    letter({ id: 'gone', state: 'withdrawn' }),
    letter({ id: 'old', state: 'superseded' }),
  ], { today: '2026-12-06' });
  assert.equal(q.items.length, 0);
  assert.match(q.note, /No open supplier letter/);
});

test('each queue row carries WHY, so the panel never has to guess', () => {
  const q = G.approvalQueue([approved({ id: 'b' })], { today: '2026-12-06' });
  assert.equal(q.items[0].waiting_on, 'verified_contact');
  assert.equal(q.items[0].sendable, false);
  assert.match(q.items[0].send_because, /no recipient address/);
  assert.equal(q.items[0].contact_state, 'absent');
});

test('the 427 BX requirement travels on the row as published, not normalised', () => {
  // Owner item 5: preserve the 427-box requirement. 427 BX is not 427 units, and a unit
  // conversion here would be a quantity we then bid on.
  const q = G.approvalQueue([letter({ id: 'a', state: 'ready_for_approval' })], { today: '2026-12-06' });
  assert.match(q.items[0].requirement_summary, /427 BX/);
});

test('the CAGE travels as the Government stated it, and is null when unstated', () => {
  // Owner item 5: do not reintroduce an unverified CAGE attribution.
  const q = G.approvalQueue([
    letter({ id: 'a', state: 'ready_for_approval' }),
    letter({ id: 'b', state: 'ready_for_approval', supplier_name: 'Unknown Co', supplier_cage: null }),
  ], { today: '2026-12-06' });
  const byId = Object.fromEntries(q.items.map((i) => [i.id, i]));
  assert.equal(byId.a.supplier_cage, '1UHZ1');
  assert.equal(byId.b.supplier_cage, null, 'absent, never inferred');
});
