// ── SUPERSEDED 2026-12-02: THIS IS THE FALLBACK, NOT THE AUTHORITATIVE CATALOGUE ──
//
// The authoritative catalogue read is now `./abiozen-bridge.js`, which calls
// GET /aros/bridge/federal/catalog/ on the Abiozen Django storefront over the existing
// X-AROS-Secret bridge. The owner ruled on 2026-12-02: "Do not treat the 114-record Algolia index
// as our authoritative catalog."
//
// This module is kept, and still correct, for one reason: it is the only read that works when the
// bridge secret is unset or the storefront is unreachable. But it must not be preferred, and the
// reason is structural rather than a matter of freshness. An index can only ever return
// `catalog_listing`, which is INDICATIVE — so a pipeline resting on it could never move a single
// opportunity past feasibility, no matter how good the matching was. The ceiling was the SOURCE.
// The bridge can return `stock_on_hand` and `prior_delivery`, which are SUFFICIENT, because the
// Django side can see inventory_items.available_quantity and completed order lines. An index cannot
// see either.
//
// Everything below this line is unchanged and remains accurate about what it does.
//
// ── THE ABIOZEN CATALOG, READ-ONLY, AND HONEST ABOUT WHAT A LISTING PROVES ───
//
//   const cat = require('./abiozen-catalog');
//   const key = cat.resolveReadKey(process.env);          // refuses a write key
//   const plan = cat.planLookup({ molecule: 'Taxol', cas: '33069-62-4' });
//   const hits = cat.readHits(await transport(plan.url, plan.headers));
//   const ev   = cat.asEvidence(hits[0]);                 // always INDICATIVE
//
// Owner directive 2026-12-02 item 4: "Complete the authoritative ABIOZEN read-only catalog
// integration. Do not expand privileged production database access."
//
// ── WHY NOT THE DATABASE, WHICH IS THE AUTHORITATIVE SOURCE ─────────────────
//
// It is, and that is exactly why this does not read it. The authoritative store is the Abiozen
// Django production database, reached through ABIOZEN_DATABASE_URL, and a credential that can read
// a production database is a credential that can read all of it — customers, orders, pricing. The
// directive forbids widening that access, and the existing product shadow-read cron is already the
// only thing that holds it.
//
// So the read path here is the SEARCH INDEX: abiozen_products, 114 records, reached with a
// search-only Algolia key. A search-only key cannot write, cannot enumerate other indices, and is
// not a database credential at all. That is a narrowing, not a workaround.
//
// ── AND THE PRICE OF THAT CHOICE, STATED RATHER THAN HIDDEN ─────────────────
//
// An index is a PROJECTION of the authoritative store, not the store. It can be stale, and nothing
// in a query result says how stale. So this module never reports that a product is AVAILABLE. A hit
// means "the catalog lists this", which is `catalog_listing` — one of the three INDICATIVE evidence
// classes that intake-schema.js already refuses to treat as sufficient, alongside
// synthesis_prediction and supplier_relationship.
//
// That is not a limitation being apologised for. It is the same rule the rest of the pipeline runs
// on: a listing is a reason to raise a verification task, never a reason to tell a contracting
// officer we can supply something. The failure this prevents is the one that matters most in a
// federal bid — offering a molecule because a web page mentions it.
//
// ── THE KEY FALLBACK, WHICH IS WHY resolveReadKey EXISTS ────────────────────
//
// src/lib/algolia-keys.js getSearchKey() falls back to ALGOLIA_API_KEY when ALGOLIA_SEARCH_KEY is
// unset. That fallback is sensible where it lives — it keeps a single-key deployment working — and
// it is wrong here, because it means a function named "search" can return a key with the addObject
// ACL, and a module whose entire contract is "this cannot write" would be resting on an environment
// variable being present.
//
// Same shape as every other finding in this repository: the NAME asserts a property the VALUE does
// not carry. So this resolves its own key, accepts ONLY the search-only key, and REFUSES rather than
// falling back. A catalog read that cannot happen is a verification task. A catalog read performed
// with a write key is a capability nobody authorised.

'use strict';

// The one index this module will read. Named here rather than taken from the environment: a module
// that will read whichever index it is pointed at is a module whose read scope is a deploy-time
// decision, and the whole argument above rests on the scope being narrow and fixed.
const INDEX = 'abiozen_products';

// A catalog hit is always this class, whatever it contains. There is no code path that upgrades it.
const EVIDENCE_CLASS = 'catalog_listing';

class CatalogReadRefused extends Error {
  constructor(message, { reason }) {
    super(message);
    this.name = 'CatalogReadRefused';
    this.reason = reason;
  }
}

// ── THE KEY ─────────────────────────────────────────────────────────────────
//
// Returns { appId, key } or throws. Never consults ALGOLIA_API_KEY, not even to report that one
// exists in a message — a refusal that names which credentials are present is a refusal that leaks
// the shape of the environment to whatever reads the log.
function resolveReadKey(env = process.env) {
  const appId = String(env.ALGOLIA_APP_ID || '').trim();
  const key = String(env.ALGOLIA_SEARCH_KEY || '').trim();

  if (!appId) {
    throw new CatalogReadRefused(
      'ALGOLIA_APP_ID is not set — the catalog cannot be read from this environment.',
      { reason: 'no_app_id' },
    );
  }
  if (!key) {
    throw new CatalogReadRefused(
      'ALGOLIA_SEARCH_KEY is not set. This module will NOT fall back to ALGOLIA_API_KEY, which '
      + 'carries the addObject ACL: a read path must not hold a write credential. Provision a '
      + 'search-only key, or treat the catalog as unavailable and raise a verification task.',
      { reason: 'no_search_key' },
    );
  }
  return { appId, key };
}

// ── THE QUERY ───────────────────────────────────────────────────────────────
//
// Built as data — url, headers, body — and handed back rather than sent, so every test runs without
// a network and the live script is the only thing that performs I/O. The repo has been bitten by
// adapters whose only test was a mock of their own shape.
//
// CAS FIRST, AND EXACTLY. A CAS number identifies a substance; a name does not. "Taxol" is a brand,
// paclitaxel is the substance, and a federal solicitation may name either. Where a CAS is known it
// is the query, because a name match across a 114-record index is a guess wearing a result's
// clothing — the same reason the SAM.gov keyword search was measured as unusable rather than
// shipped: `q` ORs its tokens and a CAS is not indexed there at all.
function planLookup({ molecule = '', cas = '' } = {}, env = process.env) {
  const { appId, key } = resolveReadKey(env);
  const term = String(cas || '').trim() || String(molecule || '').trim();
  if (!term) {
    throw new CatalogReadRefused('planLookup needs a molecule name or a CAS number.', { reason: 'no_term' });
  }
  const byCas = Boolean(String(cas || '').trim());
  return Object.freeze({
    index: INDEX,
    matched_on: byCas ? 'cas' : 'name',
    term,
    url: `https://${appId}-dsn.algolia.net/1/indexes/${encodeURIComponent(INDEX)}/query`,
    headers: Object.freeze({
      'X-Algolia-Application-Id': appId,
      'X-Algolia-API-Key': key,
      'Content-Type': 'application/json',
    }),
    // hitsPerPage is small on purpose. This is a lookup for a named substance, not a browse, and a
    // large page of near-matches is how a name query starts looking like evidence.
    body: JSON.stringify({ query: term, hitsPerPage: byCas ? 5 : 10, attributesToHighlight: [] }),
  });
}

// ── THE RESPONSE ────────────────────────────────────────────────────────────
//
// Asserts the envelope before trusting it. An adapter that reads `body.hits` without checking that
// `hits` is an array turns a changed API into an empty catalog, and an empty catalog looks exactly
// like "we stock nothing" — calm, plausible and wrong.
function readHits(body) {
  if (!body || typeof body !== 'object') {
    throw new CatalogReadRefused('the catalog response was not an object', { reason: 'bad_envelope' });
  }
  if (!Array.isArray(body.hits)) {
    throw new CatalogReadRefused(
      'the catalog response has no hits array — the response shape has changed. This is NOT an '
      + 'empty catalog, and must not be reported as one.',
      { reason: 'bad_envelope' },
    );
  }
  return body.hits.map((h) => Object.freeze({
    object_id: String(h.objectID || ''),
    name: String(h.name || h.title || '').trim(),
    cas: String(h.cas || h.cas_number || '').trim(),
    // Deliberately NOT read: price, stock, lead time. The index carries some of these and none of
    // them are authoritative here. Reading a stock figure from a projection and putting it in front
    // of a bid decision is precisely the invented positive this pipeline exists to refuse.
    listed: true,
  }));
}

// ── WHAT A HIT IS WORTH ─────────────────────────────────────────────────────
//
// One function, one answer, no parameters that could change it. `sufficient` is hard-coded false
// rather than computed, because a computed value is a value somebody can arrange to be true.
function asEvidence(hit) {
  if (!hit || !hit.object_id) {
    throw new CatalogReadRefused('asEvidence needs a hit from readHits()', { reason: 'no_hit' });
  }
  return Object.freeze({
    evidence_class: EVIDENCE_CLASS,
    evidence_source: `${INDEX}/${hit.object_id}`,
    sufficient: false,
    // The sentence that goes on the board, so the board cannot quietly imply more than this.
    says: 'The Abiozen catalog lists this substance. A listing is not stock, not a quote, and not a '
      + 'commitment to supply — it is a reason to verify availability, not a substitute for doing so.',
  });
}

// ── AND THE TASK A HIT IS ACTUALLY FOR ──────────────────────────────────────
//
// The point of a catalog lookup in a bid is to decide what to go and confirm. This returns the row
// opportunity_verification_tasks expects, so a hit becomes WORK rather than a claim. A MISS returns
// a task too, with a different requirement — "is this sourceable at all" — because an absent listing
// is not a decision either.
function verificationTaskFor({ hit = null, molecule = '', cas = '' } = {}) {
  const subject = String(cas || '').trim() || String(molecule || '').trim() || 'the requested substance';
  return Object.freeze({
    gap_kind: 'product_availability',
    requirement: hit
      ? `Confirm current availability, lead time and unit price for ${subject}, listed in the Abiozen `
        + `catalog as ${hit.object_id}. A catalog listing is indicative only.`
      : `Determine whether ${subject} is sourceable: it does not appear in the Abiozen catalog, which `
        + `is evidence of absence from the index and NOT evidence that it cannot be supplied.`,
    // Always 'open'. There is no argument by which a catalog read settles its own task.
    state: 'open',
  });
}

module.exports = {
  INDEX,
  EVIDENCE_CLASS,
  CatalogReadRefused,
  resolveReadKey,
  planLookup,
  readHits,
  asEvidence,
  verificationTaskFor,
};
