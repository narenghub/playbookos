'use strict';

//
// These tests lock the PROPERTY, not the wording. The property is: a reference that nobody
// downstream can check must not be able to carry an approval, and the case where it LOOKS
// checkable and is not must be refused rather than warned about.
//
// The thing being prevented: `supplier_quote_ref: 'Q-2026-001'` satisfied the commercial-terms gate
// whether or not any such quotation existed, and the route's own text said "a landed cost with no
// supplier quotation behind it is a number somebody typed".
//

const test = require('node:test');
const assert = require('node:assert/strict');

const QE = require('./quotation-evidence');
const { REF_PREFIX, EVIDENCE_KINDS } = require('./quotation-schema');

const TODAY = '2026-12-06';

const real = {
  opportunity_id: 'opp-1',
  supplier_name: 'INTEK Marine Technology, LLC',
  unit_price: 356.53,
  unit_of_issue: 'BX',
  currency: 'USD',
  quoted_at: '2026-12-05',
  evidence_kind: 'supplier_email',
  evidence_ref: 'msg-0001@example.invalid',
};
const testEvidence = {
  ...real, evidence_kind: 'isolated_test', is_test: true, evidence_ref: null,
};

// ── RECORDING ──────────────────────────────────────────────────────────────

test('a complete real quotation may be recorded', () => {
  const r = QE.canRecord(real, { today: TODAY });
  assert.equal(r.ok, true);
  assert.match(r.because, /INTEK/);
});

test('a price with no unit of issue is refused, not defaulted', () => {
  // One BX of CHTC-CA-6 is six eight-pound containers. BX and EA differ by a factor of six, so a
  // defaulted unit makes a 6x pricing error silently.
  for (const u of [undefined, null, '', '   ']) {
    const r = QE.canRecord({ ...real, unit_of_issue: u }, { today: TODAY });
    assert.equal(r.ok, false);
    assert.equal(r.refused, QE.REFUSALS.NO_UNIT);
  }
});

test('an unnamed supplier is refused — a market price is not a quotation', () => {
  const r = QE.canRecord({ ...real, supplier_name: '  ' }, { today: TODAY });
  assert.equal(r.refused, QE.REFUSALS.NO_SUPPLIER);
});

test('a non-positive price is refused', () => {
  for (const p of [0, -1, 'abc', null, undefined, NaN, Infinity]) {
    assert.equal(QE.canRecord({ ...real, unit_price: p }, { today: TODAY }).refused,
      QE.REFUSALS.NO_PRICE, `price ${String(p)} must be refused`);
  }
});

test('test evidence must be labelled in BOTH places, either way round', () => {
  // Test evidence claiming to be real.
  const laundered = { ...real, is_test: true };
  assert.equal(QE.canRecord(laundered, { today: TODAY }).refused, QE.REFUSALS.TEST_NOT_LABELLED);
  // Real evidence claiming to be a test.
  const demoted = { ...real, evidence_kind: 'isolated_test', is_test: false };
  assert.equal(QE.canRecord(demoted, { today: TODAY }).refused, QE.REFUSALS.TEST_NOT_LABELLED);
  // Correctly labelled passes.
  assert.equal(QE.canRecord(testEvidence, { today: TODAY }).ok, true);
});

test('a real quotation must say where the document is', () => {
  const r = QE.canRecord({ ...real, evidence_ref: '' }, { today: TODAY });
  assert.equal(r.refused, QE.REFUSALS.REAL_NEEDS_REF);
  // ...but labelled test evidence needs no document, because there is no document.
  assert.equal(QE.canRecord(testEvidence, { today: TODAY }).ok, true);
});

test('a quotation cannot have been given in the future', () => {
  const r = QE.canRecord({ ...real, quoted_at: '2026-12-07' }, { today: TODAY });
  assert.equal(r.refused, QE.REFUSALS.FUTURE_QUOTE);
  assert.match(r.because, /2026-12-07/);
  // Today itself is fine — the boundary is a limit, not a margin.
  assert.equal(QE.canRecord({ ...real, quoted_at: TODAY }, { today: TODAY }).ok, true);
});

test('a Date object from Postgres is compared correctly, in both directions', () => {
  // THE BUG THE PROJECT'S TRIPWIRE CAUGHT. Postgres returns a DATE column as a JavaScript Date,
  // and String(new Date('2026-12-05')).slice(0, 10) is "Thu Dec 05", which compares ABOVE any ISO
  // day because 'T' > '2'. Written naively, this guard rejected every stored quotation as
  // future-dated. Same coercion that has produced two prior defects here.
  assert.equal(QE.canRecord({ ...real, quoted_at: new Date('2026-12-05T00:00:00Z') },
    { today: TODAY }).ok, true, 'a Date quoted yesterday must be accepted');
  assert.equal(QE.canRecord({ ...real, quoted_at: new Date('2026-12-09T00:00:00Z') },
    { today: TODAY }).refused, QE.REFUSALS.FUTURE_QUOTE, 'a Date in the future must be refused');
});

test('an unknown evidence kind is refused', () => {
  assert.equal(QE.canRecord({ ...real, evidence_kind: 'someone_said' }, { today: TODAY }).refused,
    QE.REFUSALS.BAD_EVIDENCE_KIND);
});

// ── THE REFERENCE: THREE STATES, AND ONLY ONE IS EVIDENCE ─────────────────

test('a ref naming a found row resolves', () => {
  const row = { id: `${REF_PREFIX}abc`, supplier_name: 'INTEK' };
  const c = QE.classifyRef(`${REF_PREFIX}abc`, row);
  assert.equal(c.state, 'resolved');
  assert.equal(c.row, row);
});

test('a ref SHAPED like an id that names nothing is the dangerous case', () => {
  const c = QE.classifyRef(`${REF_PREFIX}does-not-exist`, null);
  assert.equal(c.state, 'names_nothing');
  // The reason must say why a plausible id is worse than no id, not merely that it was not found.
  assert.match(c.because, /plausible id/i);
});

test('free text is kept and labelled rather than refused', () => {
  // A genuine emailed quotation often arrives before anyone records it. Refusing the reference
  // would block real work at the moment work is happening.
  const c = QE.classifyRef('INTEK email of 8 Dec', null);
  assert.equal(c.state, 'free_text');
  assert.match(c.because, new RegExp(REF_PREFIX));
});

test('an absent ref is its own state', () => {
  for (const r of [undefined, null, '', '   ']) {
    assert.equal(QE.classifyRef(r, null).state, 'absent');
  }
});

// ── APPROVAL ───────────────────────────────────────────────────────────────

const verified = {
  ...real, id: `${REF_PREFIX}1`, is_test: false,
  verified_by: 'naren@abiozen.com', verified_at: '2026-12-06T10:00:00Z',
};

test('a verified real quotation can carry an approval', () => {
  assert.equal(QE.canApproveOn(verified).ok, true);
});

test('labelled test evidence can NEVER carry an approval', () => {
  const r = QE.canApproveOn({ ...verified, is_test: true, evidence_kind: 'isolated_test' });
  assert.equal(r.ok, false);
  assert.equal(r.refused, QE.REFUSALS.TEST_EVIDENCE);
});

test('an award history is not a quotation', () => {
  // The point of owner directive item 4: "Distinguish historical award pricing from current
  // supplier quotations." $356.53/BX is a verified fact about what the government PAID a
  // competitor. Nobody has offered to sell ABIOZEN anything.
  const r = QE.canApproveOn({ ...verified, evidence_kind: 'published_price' });
  assert.equal(r.refused, QE.REFUSALS.NOT_APPROVAL_GRADE);
  assert.ok(!QE.APPROVAL_GRADE_KINDS.includes('published_price'));
  assert.ok(!QE.APPROVAL_GRADE_KINDS.includes('isolated_test'));
});

test('recording is not verifying — half a verification is not one', () => {
  assert.equal(QE.canApproveOn({ ...verified, verified_by: null, verified_at: null }).refused,
    QE.REFUSALS.NOT_VERIFIED);
  assert.equal(QE.canApproveOn({ ...verified, verified_at: null }).refused,
    QE.REFUSALS.NOT_VERIFIED);
  assert.equal(QE.canApproveOn({ ...verified, verified_by: null }).refused,
    QE.REFUSALS.NOT_VERIFIED);
});

test('no quotation at all is refused with the reason, not a crash', () => {
  for (const bad of [undefined, null]) {
    const r = QE.canApproveOn(bad);
    assert.equal(r.ok, false);
    assert.equal(r.refused, QE.REFUSALS.REF_NAMES_NOTHING);
    assert.ok(r.because.length > 20, 'a refusal with no reason is an error message, not a control');
  }
});

// ── NEGATIVE CONTROL ──────────────────────────────────────────────────────

test('NEGATIVE CONTROL: every evidence kind is either approval-grade or explicitly not', () => {
  // A kind added later must be classified deliberately. Without this, a new kind silently falls
  // into "not approval grade", which is the safe direction — but silently, and this test makes the
  // decision visible when someone adds one.
  const classified = new Set([...QE.APPROVAL_GRADE_KINDS,
    'published_price', 'isolated_test']);
  for (const k of EVIDENCE_KINDS) {
    assert.ok(classified.has(k),
      `evidence kind "${k}" is unclassified — decide whether it can carry an approval`);
  }
});
