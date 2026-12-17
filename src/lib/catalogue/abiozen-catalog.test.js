// node --test src/lib/catalogue/abiozen-catalog.test.js
//
// Pure functions only — no network. The live exercise is scripts/verify-abiozen-catalog.js, run from
// a deployed environment. The split is deliberate: a test that mocks its own adapter's shape proves
// the mock matches the adapter and nothing about the service.
'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const C = require('./abiozen-catalog');

const SEARCH_ONLY = { ALGOLIA_APP_ID: 'GXOD1Z9ALI', ALGOLIA_SEARCH_KEY: 'search-only-key' };

test('a search-only key resolves', () => {
  const { appId, key } = C.resolveReadKey(SEARCH_ONLY);
  assert.equal(appId, 'GXOD1Z9ALI');
  assert.equal(key, 'search-only-key');
});

// THE CENTRAL ASSERTION OF THIS FILE. algolia-keys.js getSearchKey() returns ALGOLIA_API_KEY when
// the search key is unset, so a module built on it can hold a write credential while being named
// for reading. If this ever passes, the read-only contract is gone and nothing else here would say so.
test('a WRITE key alone is REFUSED — no fallback, ever', () => {
  assert.throws(
    () => C.resolveReadKey({ ALGOLIA_APP_ID: 'GXOD1Z9ALI', ALGOLIA_API_KEY: 'write-key-with-addObject' }),
    (e) => e.name === 'CatalogReadRefused' && e.reason === 'no_search_key',
  );
});

test('the refusal does not name which other credentials are present', () => {
  try {
    C.resolveReadKey({ ALGOLIA_APP_ID: 'x', ALGOLIA_API_KEY: 'super-secret-write-key' });
    assert.fail('should have refused');
  } catch (e) {
    assert.ok(!e.message.includes('super-secret-write-key'), 'the refusal leaked a key value');
  }
});

test('a missing app id is refused separately from a missing key', () => {
  assert.throws(() => C.resolveReadKey({ ALGOLIA_SEARCH_KEY: 'k' }),
    (e) => e.reason === 'no_app_id');
});

test('a CAS number is queried exactly, and in preference to a name', () => {
  const p = C.planLookup({ molecule: 'Taxol', cas: '33069-62-4' }, SEARCH_ONLY);
  assert.equal(p.matched_on, 'cas');
  assert.equal(p.term, '33069-62-4');
  assert.equal(JSON.parse(p.body).query, '33069-62-4');
});

test('a name is used only when no CAS is known, and asks for a wider page', () => {
  const p = C.planLookup({ molecule: 'paclitaxel' }, SEARCH_ONLY);
  assert.equal(p.matched_on, 'name');
  assert.equal(JSON.parse(p.body).hitsPerPage, 10);
  const q = C.planLookup({ cas: '33069-62-4' }, SEARCH_ONLY);
  assert.equal(JSON.parse(q.body).hitsPerPage, 5);
});

test('the index is fixed in code, not taken from the environment', () => {
  const p = C.planLookup({ cas: '50-00-0' }, { ...SEARCH_ONLY, ALGOLIA_INDEX_NAME: 'somewhere_else' });
  assert.equal(p.index, 'abiozen_products');
  assert.ok(p.url.includes('abiozen_products'));
  assert.ok(!p.url.includes('somewhere_else'));
});

test('an empty lookup is refused rather than becoming a browse', () => {
  assert.throws(() => C.planLookup({}, SEARCH_ONLY), (e) => e.reason === 'no_term');
  assert.throws(() => C.planLookup({ molecule: '   ' }, SEARCH_ONLY), (e) => e.reason === 'no_term');
});

test('hits are read from a well-formed envelope', () => {
  const hits = C.readHits({ hits: [{ objectID: 'p-1', name: 'Paclitaxel', cas: '33069-62-4' }] });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].object_id, 'p-1');
  assert.equal(hits[0].cas, '33069-62-4');
});

// A CHANGED SHAPE IS NOT AN EMPTY CATALOG. This is the distinction that keeps a broken adapter from
// reading as "we stock nothing", which is calm, plausible and wrong — the same failure mode as a
// harvest that returns zero records and calls it an ordinary Sunday.
test('a missing hits array is a CHANGED SHAPE, not an empty catalog', () => {
  assert.throws(() => C.readHits({ nbHits: 0 }), (e) => e.reason === 'bad_envelope');
  assert.throws(() => C.readHits(null), (e) => e.reason === 'bad_envelope');
  // And a genuinely empty result is NOT an error — it is a real answer.
  assert.deepEqual(C.readHits({ hits: [] }), []);
});

test('price and stock are NOT read out of the index', () => {
  const [hit] = C.readHits({ hits: [{ objectID: 'p-1', name: 'X', price: 1200, stock: 40, lead_days: 3 }] });
  assert.ok(!('price' in hit), 'price was read from a projection');
  assert.ok(!('stock' in hit), 'stock was read from a projection');
  assert.ok(!('lead_days' in hit));
});

test('a hit is INDICATIVE and can never be sufficient', () => {
  const [hit] = C.readHits({ hits: [{ objectID: 'p-1', name: 'Paclitaxel' }] });
  const ev = C.asEvidence(hit);
  assert.equal(ev.evidence_class, 'catalog_listing');
  assert.equal(ev.sufficient, false);
  assert.equal(ev.evidence_source, 'abiozen_products/p-1');
});

// The three INDICATIVE classes intake-schema.js refuses to call sufficient. A catalog hit must be
// one of those and must never be one of the five SUFFICIENT ones, or the v6 settlement constraint
// would accept a listing as proof.
test('the evidence class is one the settlement constraint will NOT accept as proof', () => {
  const SUFFICIENT = ['stock_on_hand', 'prior_delivery', 'method_validated', 'supplier_quote', 'accreditation'];
  assert.ok(!SUFFICIENT.includes(C.EVIDENCE_CLASS),
    'a catalog listing would be accepted as sufficient evidence by the database');
});

test('a hit produces an OPEN verification task, not a claim', () => {
  const [hit] = C.readHits({ hits: [{ objectID: 'p-1', name: 'Paclitaxel', cas: '33069-62-4' }] });
  const t = C.verificationTaskFor({ hit, cas: '33069-62-4' });
  assert.equal(t.state, 'open');
  assert.equal(t.gap_kind, 'product_availability');
  assert.ok(t.requirement.includes('p-1'));
  assert.ok(t.requirement.length >= 10, 'the v6 requirement CHECK needs 10 characters');
});

// A MISS IS ALSO A TASK. "Not in the index" is evidence about the index, not about what Abiozen can
// source — and silently dropping the molecule is how a thin board looks complete.
test('a MISS produces a task too, and says what the absence does and does not mean', () => {
  const t = C.verificationTaskFor({ hit: null, molecule: 'some rare intermediate' });
  assert.equal(t.state, 'open');
  assert.ok(/NOT evidence that it cannot be supplied/.test(t.requirement));
  assert.ok(t.requirement.length >= 10);
});

test('asEvidence refuses anything that did not come from readHits', () => {
  assert.throws(() => C.asEvidence({ name: 'Paclitaxel' }), (e) => e.reason === 'no_hit');
  assert.throws(() => C.asEvidence(null), (e) => e.reason === 'no_hit');
});
