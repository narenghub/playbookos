// node --test src/lib/catalogue/abiozen-bridge.test.js
//
// ── WHAT IS WORTH ASSERTING ABOUT A CATALOGUE CLIENT ────────────────────────
//
// Not that it parses rows. That it cannot overstate what Abiozen holds, because the only thing a
// federal bid can go wrong on here is claiming supply we do not have.
//
// So the assertions are the ones that catch an overstatement:
//
//   · the remote's `evidence_sufficient` flag being believed
//   · an unrecognised class defaulting to sufficient
//   · the bridge secret reaching a query string, a log, or an error message
//   · the client calling a host that is not Abiozen
//   · a miss, or an indicative-only hit, producing no verification task
//
// Each of these has a negative control, because a check only ever run against good input is a
// check nobody has seen say no.
'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const B = require('./abiozen-bridge');

const ENV = { ABIOZEN_BRIDGE_KEY: 'bridge-secret-value' };
const row = (over = {}) => ({
  id: 'p1', name: 'Aspirin', cas_number: '50-78-2', evidence_class: 'catalog_listing',
  evidence_sufficient: false, offerable: true, available_quantity: 0, prior_deliveries: 0,
  warehouses: [], ...over,
});

// ── SUFFICIENCY IS DERIVED, NOT RECEIVED ───────────────────────────────────

test('a listing is never sufficient, whatever the response claims', () => {
  const read = B.readResponse({ results: [row({ evidence_sufficient: true })] });
  assert.strictEqual(read.rows[0].evidence_sufficient, false,
    'the remote said sufficient for a catalog_listing and this side believed it');
  assert.strictEqual(read.sufficient_count, 0);
});

test('a disagreement is recorded by name, not silently resolved', () => {
  // Taking the stricter answer keeps the bid honest. Taking it SILENTLY also hides that the two
  // definitions have drifted, and somebody has to decide which is right.
  const read = B.readResponse({ results: [row({ evidence_sufficient: true })] });
  assert.strictEqual(read.disagreements.length, 1);
  assert.strictEqual(read.disagreements[0].remote_said, 'sufficient');
  assert.strictEqual(read.disagreements[0].resolved_as, 'insufficient');
  assert.match(read.disagreements[0].why, /not in the local sufficient set/);
});

test('an unrecognised class fails closed and is reported', () => {
  // The direction is the assertion. A class added on the far side and forgotten here must not
  // become sufficient on the day it is introduced.
  const read = B.readResponse({
    results: [row({ evidence_class: 'supplier_said_so', evidence_sufficient: true })],
  });
  assert.strictEqual(read.rows[0].evidence_sufficient, false);
  assert.strictEqual(read.rows[0].evidence_class_recognised, false);
  assert.deepStrictEqual(read.unknown_classes, ['supplier_said_so']);
  assert.match(read.disagreements[0].why, /unknown class fails closed/);
});

test('stock and a prior delivery ARE sufficient', () => {
  const read = B.readResponse({
    results: [row({ evidence_class: 'stock_on_hand', available_quantity: 4 }),
      row({ id: 'p2', evidence_class: 'prior_delivery', prior_deliveries: 2 })],
  });
  assert.strictEqual(read.sufficient_count, 2);
});

test('the sufficient set is a literal list, not the negation of one class', () => {
  assert.deepStrictEqual([...B.SUFFICIENT_CLASSES], ['stock_on_hand', 'prior_delivery']);
  for (const c of ['', null, undefined, 'catalog_listing', 'anything']) {
    assert.strictEqual(B.isSufficient(c), false, String(c));
  }
});

// ── COUNTS ARE OURS ────────────────────────────────────────────────────────

test('counts are recomputed, not read from the envelope', () => {
  const read = B.readResponse({
    results: [row({ evidence_sufficient: true }), row({ id: 'p2', offerable: false })],
    count: 99, offerable_count: 99, sufficient_evidence_count: 99,
  });
  assert.strictEqual(read.count, 2);
  assert.strictEqual(read.offerable_count, 1);
  assert.strictEqual(read.sufficient_count, 0);
});

test('a row we may not offer is kept with its reason, not dropped', () => {
  // "we hold it but may not offer it federally" is a different answer from "we do not have it",
  // and only the first tells a human what to do next.
  const read = B.readResponse({
    results: [row({ offerable: false, not_offerable_because: 'prescription-gated' })],
  });
  assert.strictEqual(read.rows.length, 1);
  assert.strictEqual(read.rows[0].not_offerable_because, 'prescription-gated');
});

test('a malformed row is dropped and counted, not coerced', () => {
  const read = B.readResponse({ results: [row(), null, 'nope', {}, { evidence_class: 7 }] });
  assert.strictEqual(read.rows.length, 1);
  assert.strictEqual(read.dropped, 4);
});

test('a response with no results array is refused, not read as empty', () => {
  // An empty catalogue and an unparseable response must not look the same: the first is an
  // answer, the second is a fault.
  assert.throws(() => B.readResponse({ error: 'unauthorized' }), /carried no results array/);
  assert.throws(() => B.readResponse(null), /was not an object/);
  assert.throws(() => B.readResponse('{}'), /was not an object/);
});

// ── THE CREDENTIAL ─────────────────────────────────────────────────────────

test('the secret travels in a header and never in the URL', () => {
  const plan = B.planSearch(ENV, { cas: '50-78-2' });
  assert.strictEqual(plan.headers['X-AROS-Secret'], 'bridge-secret-value');
  assert.ok(!plan.url.includes('bridge-secret-value'),
    'the credential reached the query string, which puts it in every proxy log in between');
  assert.ok(!plan.url.includes('key='));
});

test('a missing secret is a refusal, not an unauthenticated call', () => {
  // An unauthenticated call 401s, and anything that only checks for an exception reads that as
  // "the catalogue is empty".
  assert.throws(() => B.planSearch({}, { cas: '50-78-2' }), /ABIOZEN_BRIDGE_KEY is not set/);
  assert.throws(() => B.planSearch({ ABIOZEN_BRIDGE_KEY: '   ' }, { cas: '1' }),
    /ABIOZEN_BRIDGE_KEY is not set/);
});

test('no refusal message carries the secret', () => {
  for (const env of [{}, { ABIOZEN_BRIDGE_KEY: 'bridge-secret-value', ABIOZEN_BASE_URL: 'http://evil' }]) {
    try {
      B.planSearch(env, { cas: '50-78-2' });
      continue;
    } catch (e) {
      assert.ok(!String(e.message).includes('bridge-secret-value'));
      assert.ok(!String(e.detail || '').includes('bridge-secret-value'));
    }
  }
});

// ── THE HOST ───────────────────────────────────────────────────────────────

test('the default host is production Abiozen and needs no configuration', () => {
  assert.ok(B.planSearch(ENV, { cas: '50-78-2' }).url.startsWith('https://www.abiozen.com/aros/'));
});

test('a non-Abiozen host is refused', () => {
  // Without this, one environment variable redirects an authenticated request carrying the
  // bridge secret to a host of somebody else's choosing. `abiozen.com.evil.test` is in the list
  // because a prefix or suffix check would pass it.
  for (const host of ['https://evil.example.com', 'https://abiozen.com.evil.test']) {
    assert.throws(() => B.planSearch({ ...ENV, ABIOZEN_BASE_URL: host }, { cas: '50-78-2' }),
      /host is not an Abiozen host/, host);
  }
});

test('http is refused because the secret is in a header', () => {
  assert.throws(() => B.planSearch({ ...ENV, ABIOZEN_BASE_URL: 'http://www.abiozen.com' },
    { cas: '50-78-2' }), /must be https/);
});

test('an environment fault is reported even by a malformed call', () => {
  // The order matters: a deployment pointed at a host that is not Abiozen must be reported as
  // that on every call. If the argument check ran first, a probe called with no arguments would
  // report "missing query" and the operator would conclude the configuration was sound.
  assert.throws(() => B.planSearch({ ...ENV, ABIOZEN_BASE_URL: 'https://evil.example.com' }, {}),
    /host is not an Abiozen host/);
  assert.throws(() => B.planSearch({}, {}), /ABIOZEN_BRIDGE_KEY is not set/);
});

test('a staging Abiozen host is allowed', () => {
  const plan = B.planSearch({
    ...ENV, ABIOZEN_BASE_URL: 'https://vivacious-achievement-production.up.railway.app',
  }, { cas: '50-78-2' });
  assert.ok(plan.url.startsWith('https://vivacious-achievement-production.up.railway.app/aros/'));
});

// ── THE REQUEST ────────────────────────────────────────────────────────────

test('an unfiltered read is refused', () => {
  assert.throws(() => B.planSearch(ENV, {}), /one of molecule or cas is required/);
  assert.throws(() => B.planSearch(ENV, { molecule: '  ', cas: '' }), /is required/);
});

test('it is a GET', () => {
  assert.strictEqual(B.planSearch(ENV, { cas: '50-78-2' }).method, 'GET');
});

test('limit is clamped rather than trusted', () => {
  const at = (l) => new URL(B.planSearch(ENV, { cas: '1', limit: l }).url).searchParams.get('limit');
  assert.strictEqual(at(10000), String(B.MAX_LIMIT));
  assert.strictEqual(at(0), '1');
  assert.strictEqual(at(-5), '1');
  assert.strictEqual(at(NaN), '50');
  assert.strictEqual(at(7.9), '7');
});

test('commercial is opt-in and the plan says so', () => {
  const plain = B.planSearch(ENV, { cas: '1' });
  assert.strictEqual(plain.sensitivity, 'catalogue');
  assert.ok(!plain.url.includes('commercial'));
  const comm = B.planSearch(ENV, { cas: '1', commercial: true });
  assert.strictEqual(comm.sensitivity, 'commercial');
  assert.ok(comm.url.includes('commercial=1'));
});

// ── THE TASK A READ IMPLIES ────────────────────────────────────────────────

test('a miss produces a sourcing task, never an empty answer', () => {
  const t = B.taskFor(B.readResponse({ results: [] }), { molecule: 'Paclitaxel' });
  assert.strictEqual(t.kind, 'sourcing_required');
  assert.match(t.detail, /Paclitaxel/);
});

test('an indicative-only hit still produces a task', () => {
  // This is the case the Algolia-backed client could only ever produce, and the reason the
  // catalogue could not move an opportunity past feasibility on its own.
  const t = B.taskFor(B.readResponse({ results: [row()] }), { molecule: 'Aspirin' });
  assert.strictEqual(t.kind, 'evidence_insufficient');
  assert.match(t.detail, /justifies asking a supplier and nothing more/);
});

test('a catalogue hit we may not offer names the owner decision, not a supplier', () => {
  const read = B.readResponse({
    results: [row({ offerable: false, not_offerable_because: 'oncology-gated' })],
  });
  const t = B.taskFor(read, { molecule: 'X' });
  assert.strictEqual(t.kind, 'disposition_blocked');
  assert.match(t.detail, /owner decision is needed, not a supplier/);
});

test('stock on hand is the ONE case needing no task', () => {
  const read = B.readResponse({
    results: [row({ evidence_class: 'stock_on_hand', available_quantity: 9 })],
  });
  assert.strictEqual(B.taskFor(read, { molecule: 'X' }), null);
});

test('a sufficient row that is NOT offerable does not clear the task', () => {
  // We hold it, and may not sell it federally. Holding stock is not permission.
  const read = B.readResponse({
    results: [row({
      evidence_class: 'stock_on_hand', available_quantity: 9, offerable: false,
      not_offerable_because: 'blocked — do not list',
    })],
  });
  assert.ok(B.taskFor(read, { molecule: 'X' }));
});
