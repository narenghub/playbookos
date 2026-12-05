// ── THE AUTHORITATIVE ABIOZEN CATALOGUE, OVER THE EXISTING BRIDGE ────────────
//
//   const b = require('./abiozen-bridge');
//   const plan = b.planSearch(process.env, { cas: '50-78-2', commercial: true });
//   const read = b.readResponse(await transport(plan));      // validates, re-derives evidence
//   read.rows[0].evidence_class     // 'stock_on_hand' | 'prior_delivery' | 'catalog_listing'
//   read.rows[0].evidence_sufficient // DERIVED HERE, never taken from the response
//
// Owner directive 2026-12-02: "Do not treat the 114-record Algolia index as our authoritative
// catalog" and "Locate the existing ABIOZEN repository and implement the scoped, authenticated,
// read-only endpoint. Do not expand privileged database access."
//
// ── WHAT CHANGED, AND WHY THIS MODULE EXISTS AT ALL ─────────────────────────
//
// abiozen-catalog.js reads the Algolia index. Its reasoning was sound given what was reachable at
// the time — a search-only key is a narrowing, not a widening — but its own header states the price:
// an index is a PROJECTION, so every hit is `catalog_listing`, which is INDICATIVE and can never
// satisfy a bid requirement. That means the catalogue could never move a single opportunity past
// feasibility. The ceiling was not the matching logic; it was the source.
//
// The Abiozen storefront is Django, in narenghub/AROS under abiozen/, and it already has an
// authenticated server-to-server bridge: `X-AROS-Secret`, env ABIOZEN_BRIDGE_KEY, ~40 routes under
// /aros/bridge/. GET /aros/bridge/federal/catalog/ was added there (aros_integration/
// catalog_contract.py) and this is its client.
//
// ── WHY THIS IS A NARROWING AND NOT A WIDENING ──────────────────────────────
//
//   · No new credential. The bridge secret already exists and already governs ~40 routes.
//   · No database access. ABIOZEN_DATABASE_URL is not read here and must not be: a credential that
//     can read a production database can read all of it — customers, orders, payment records.
//   · No write capability. The endpoint is GET/HEAD only and calls no save/update/create/delete.
//   · An explicit field allowlist on the far side, so a column added to Product tomorrow cannot
//     arrive here by accident.
//
// ── THE ONE THING THIS MODULE REFUSES TO TAKE ON TRUST ──────────────────────
//
// The response carries `evidence_sufficient`. This module IGNORES it and re-derives sufficiency
// locally from the class name against its own allowlist.
//
// Not because the far side is suspected. Because sufficiency is the property that decides whether a
// bid may claim we can supply something, and a boolean that arrives over a network is an assertion
// about a value, not the value itself. If the two sides ever disagree, the honest outcome is the
// STRICTER one, and the only way to guarantee that is to not read their flag. Same defect class as
// every other finding in this repository: a measurement standing in for the property.
//
// An unrecognised class is INSUFFICIENT, not sufficient. A class added on the far side must be
// added here before it can back a bid.

'use strict';

// The classes this system will treat as backing a claim, and the only ones. Deliberately a literal
// list rather than "not catalog_listing": a new indicative class on the far side would otherwise
// become sufficient here on the day it is introduced.
const SUFFICIENT_CLASSES = Object.freeze(['stock_on_hand', 'prior_delivery']);
const INDICATIVE_CLASSES = Object.freeze(['catalog_listing']);
const KNOWN_CLASSES = Object.freeze([...SUFFICIENT_CLASSES, ...INDICATIVE_CLASSES]);

// Fixed, not taken from the environment. A module that will call whichever host it is pointed at
// is a module whose read scope is a deploy-time decision, and the argument above rests on the
// scope being narrow and fixed. An override exists for a non-production environment and is
// constrained to the two hosts that actually serve this app.
const PRODUCTION_BASE = 'https://www.abiozen.com';
const PATH = '/aros/bridge/federal/catalog/';
const ALLOWED_HOSTS = Object.freeze(['www.abiozen.com', 'abiozen.com',
  'vivacious-achievement-production.up.railway.app']);

const MAX_LIMIT = 200;

class BridgeReadRefused extends Error {
  constructor(reason, detail) {
    super(reason);
    this.name = 'BridgeReadRefused';
    this.reason = reason;
    this.detail = detail || null;
  }
}

// ── CREDENTIAL ──────────────────────────────────────────────────────────────

/** The bridge secret, or a refusal. Never logged, never returned in an error. */
function resolveSecret(env = process.env) {
  const raw = (env.ABIOZEN_BRIDGE_KEY || '').trim();
  if (!raw) {
    // A refusal, not an unauthenticated attempt. An unauthenticated call would 401 and read as "the
    // catalogue is empty" to anything that only checks for an exception.
    throw new BridgeReadRefused('ABIOZEN_BRIDGE_KEY is not set',
      'The catalogue read is unavailable until the bridge secret is configured. This is a '
      + 'verification task, not an empty catalogue.');
  }
  return raw;
}

function resolveBase(env = process.env) {
  const raw = (env.ABIOZEN_BASE_URL || '').trim();
  if (!raw) return PRODUCTION_BASE;
  let u;
  try { u = new URL(raw); } catch (_) {
    throw new BridgeReadRefused('ABIOZEN_BASE_URL is not a URL', raw);
  }
  if (u.protocol !== 'https:') {
    // The secret travels in a header. Over http it travels in clear text.
    throw new BridgeReadRefused('ABIOZEN_BASE_URL must be https', u.protocol);
  }
  if (!ALLOWED_HOSTS.includes(u.hostname)) {
    throw new BridgeReadRefused('ABIOZEN_BASE_URL host is not an Abiozen host', u.hostname);
  }
  return `${u.protocol}//${u.host}`;
}

// ── REQUEST ─────────────────────────────────────────────────────────────────

/**
 * The request to make. Returns {method,url,headers,sensitivity} and performs no I/O, so the
 * whole plan — including that it is a GET and that the secret is in a header and not the query
 * string — is assertable without a network.
 *
 * `commercial: true` asks for supplier cost. It is opt-in because the response then carries
 * commercial information, and the caller must have decided to hold it.
 */
function planSearch(env, { molecule = '', cas = '', limit = 50, commercial = false } = {}) {
  // ENVIRONMENT FIRST, then this call's arguments. A bad secret or a host that is not Abiozen is a
  // fault in the deployment and must surface on EVERY call, including a malformed probe — otherwise
  // a probe called with no arguments reports "missing query" and the operator concludes the
  // configuration is sound. A missing molecule is a caller bug; a hostile base URL is not.
  const secret = resolveSecret(env);
  const base = resolveBase(env);

  const q = String(molecule || '').trim();
  const c = String(cas || '').trim();
  if (!q && !c) {
    throw new BridgeReadRefused('one of molecule or cas is required',
      'An unfiltered catalogue read is an export, not a feasibility question.');
  }
  const n = Number.isFinite(limit) ? Math.max(1, Math.min(MAX_LIMIT, Math.trunc(limit))) : 50;

  const url = new URL(base + PATH);
  if (q) url.searchParams.set('q', q);
  if (c) url.searchParams.set('cas', c);
  url.searchParams.set('limit', String(n));
  if (commercial) url.searchParams.set('commercial', '1');

  return {
    method: 'GET',
    url: url.toString(),
    // The secret goes in a HEADER. The far side also accepts ?key= for legacy callers, and that
    // form would put the credential into every proxy log and browser history between here and
    // there. Supported there, not used here.
    headers: { 'X-AROS-Secret': secret, Accept: 'application/json' },
    sensitivity: commercial ? 'commercial' : 'catalogue',
  };
}

// ── RESPONSE ────────────────────────────────────────────────────────────────

/** Sufficiency, derived locally. An unknown class is insufficient. */
function isSufficient(evidenceClass) {
  return SUFFICIENT_CLASSES.includes(evidenceClass);
}

/**
 * Validate and normalise one row, re-deriving the properties that matter.
 *
 * A row that is NOT offerable keeps its reason and is returned rather than dropped: "we hold this
 * but may not offer it federally, because the disposition is prescription-gated" is a different
 * answer from "we do not have it", and only the first one tells a human what to do next.
 */
function normaliseRow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const cls = typeof raw.evidence_class === 'string' ? raw.evidence_class : null;
  if (!cls) return null;

  const known = KNOWN_CLASSES.includes(cls);
  return {
    product_id: raw.id == null ? null : String(raw.id),
    name: raw.name || null,
    cas_number: raw.cas_number || null,
    molecular_formula: raw.molecular_formula || null,
    purity: typeof raw.purity === 'number' ? raw.purity : null,
    grade: raw.grade || null,
    is_gmp: raw.is_gmp === true,
    pharmacopoeia: raw.pharmacopoeia || null,
    country_of_origin: raw.country_of_origin || null,
    dmf_number: raw.dmf_number || null,
    sds_status: raw.sds_status || null,
    coa_status: raw.coa_status || null,

    offerable: raw.offerable === true,
    not_offerable_because: raw.not_offerable_because || null,
    requires_manual_handling: raw.requires_manual_handling === true,

    evidence_class: cls,
    // DERIVED, not read. See the header.
    evidence_sufficient: isSufficient(cls),
    evidence_class_recognised: known,
    available_quantity: Number.isFinite(raw.available_quantity) ? raw.available_quantity : 0,
    warehouses: Array.isArray(raw.warehouses) ? raw.warehouses : [],
    prior_deliveries: Number.isFinite(raw.prior_deliveries) ? raw.prior_deliveries : 0,

    commercial: raw.commercial && typeof raw.commercial === 'object' ? raw.commercial : null,
  };
}

/**
 * Read a response body into rows plus a disagreement report.
 *
 * `disagreements` is the point of this function. Where the far side said sufficient and this side
 * derives insufficient, that is recorded by name rather than silently resolved, because a
 * persistent disagreement means the two definitions have drifted and somebody has to decide which
 * is right. Silently taking the stricter one keeps the bid honest AND hides the drift; taking it
 * and SAYING SO keeps the bid honest and surfaces the drift.
 */
function readResponse(body) {
  if (!body || typeof body !== 'object') {
    throw new BridgeReadRefused('the catalogue response was not an object', typeof body);
  }
  if (!Array.isArray(body.results)) {
    throw new BridgeReadRefused('the catalogue response carried no results array',
      Object.keys(body).join(','));
  }

  const rows = [];
  const disagreements = [];
  const unknownClasses = new Set();
  let dropped = 0;

  for (const raw of body.results) {
    const row = normaliseRow(raw);
    if (!row) { dropped += 1; continue; }
    if (!row.evidence_class_recognised) unknownClasses.add(row.evidence_class);
    if (raw.evidence_sufficient === true && row.evidence_sufficient === false) {
      disagreements.push({
        product_id: row.product_id,
        evidence_class: row.evidence_class,
        remote_said: 'sufficient',
        resolved_as: 'insufficient',
        why: row.evidence_class_recognised
          ? 'this class is not in the local sufficient set'
          : 'this class is unrecognised locally, and an unknown class fails closed',
      });
    }
    rows.push(row);
  }

  return {
    rows,
    dropped,
    query: body.query || null,
    truncated: body.truncated === true,
    // Recomputed from the rows, not read from the envelope. The envelope's counts are the far
    // side's arithmetic over the far side's definition of sufficiency.
    count: rows.length,
    offerable_count: rows.filter((r) => r.offerable).length,
    sufficient_count: rows.filter((r) => r.evidence_sufficient).length,
    sensitivity: body.sensitivity === 'commercial' ? 'commercial' : 'catalogue',
    source: 'abiozen.django.products',
    disagreements,
    unknown_classes: [...unknownClasses],
    caveat: typeof body.caveat === 'string' ? body.caveat : null,
  };
}

/**
 * The verification task a read implies, or null when none is needed.
 *
 * Every outcome produces one except the one case that genuinely needs no human: a row backed by
 * stock or a prior delivery. A miss, an indicative-only hit, and a hit we may not offer are all
 * things somebody has to act on, and the whole pipeline runs on the rule that missing evidence
 * generates a task rather than an invented positive result.
 */
function taskFor(read, { molecule, cas } = {}) {
  const subject = molecule || cas || 'the requested item';
  if (!read.rows.length) {
    return {
      kind: 'sourcing_required',
      detail: `${subject} is not in the Abiozen catalogue. A supplier must be approached and a `
        + 'quote recorded before this can back a bid.',
    };
  }
  const sufficient = read.rows.filter((r) => r.evidence_sufficient && r.offerable);
  if (sufficient.length) return null;

  const blockedOnly = read.rows.filter((r) => !r.offerable);
  if (blockedOnly.length === read.rows.length) {
    return {
      kind: 'disposition_blocked',
      detail: `${subject} is in the catalogue but no listing is federally offerable: `
        + `${blockedOnly[0].not_offerable_because}. An owner decision is needed, not a supplier.`,
    };
  }
  return {
    kind: 'evidence_insufficient',
    detail: `${subject} is listed in the catalogue but held only as a catalogue listing — no stock `
      + 'on hand and no prior delivery. A listing justifies asking a supplier and nothing more.',
  };
}

module.exports = {
  BridgeReadRefused,
  SUFFICIENT_CLASSES,
  INDICATIVE_CLASSES,
  KNOWN_CLASSES,
  ALLOWED_HOSTS,
  PRODUCTION_BASE,
  PATH,
  MAX_LIMIT,
  resolveSecret,
  resolveBase,
  planSearch,
  isSufficient,
  normaliseRow,
  readResponse,
  taskFor,
};
