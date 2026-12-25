// PlaybookOS (PLAYNEXA One) — SINGLE-ORGANISATION PIN for the shared-Auth0 migration.
//
// NOT WIRED. Nothing in server.js imports this file yet. It is the local, synthetic first step of
// docs/SHARED_AUTH.md, built and tested in isolation so that the non-production environment can adopt
// it once that environment exists.
//
// WHAT IT IS — AND WHAT IT IS NOT
// One is single-tenant (see docs/tenancy/table-ownership.json: 1 of 212 tables carries tenant_id, and
// that column is unread). So this module does NOT make One multi-tenant. It does the opposite: it pins
// the whole application to exactly ONE Auth0 organisation, and refuses everything else, so that a second
// Auth0 organisation can never reach One's single, unscoped dataset. General multi-tenancy is a
// separate project and nothing here should be described as providing it.
//
// THE RULES (each has a test in org-pin.test.js)
//   1. Fail closed on configuration. If ONE_AUTH0_ORG_ID is missing or malformed, every request and
//      every job is refused. There is no "unpinned" mode.
//   2. A request is admitted only if its verified identity carries an org claim EQUAL to the pin.
//      Missing org → 401. Any other org → 403, before any route handler runs, with the same body for
//      every path, so a foreign org learns nothing about which ids exist.
//   3. Only the routes in PRE_AUTH_ROUTES skip the check, and that list is closed and explicit.
//   4. A scheduled job runs only when the pin is valid AND the job's org equals it.
//   5. A consumer key (for example Think's hand-off signer) lists exactly one org, and it must be the pin.
//   6. Idempotency/replay keys are namespaced by org, so a key replayed by another org is a different
//      key: it can never return the first org's stored result.
'use strict';

const ORG = /^org_[A-Za-z0-9]{6,40}$/;

// Routes reachable without an organisation. Everything else in ROUTE_PRODUCT requires the pin.
// The SPA shell and health must load before sign-in; login/accept-invite are the legacy password
// flow that Auth0 replaces in step 5 of the migration, and are removed from this list then.
const PRE_AUTH_ROUTES = Object.freeze(new Set([
  'GET /health',
  'GET /sitemap.xml',
  'GET *',
  'GET /intake',
  'POST /api/auth/login',
  'POST /api/auth/accept-invite',
]));

const REFUSED_BODY = Object.freeze({ error: 'This workspace is not available to your organisation.' });
const MISSING_BODY = Object.freeze({ error: 'Sign in with your organisation to continue.' });

/** Reads the pin. Never throws. A missing or malformed pin yields { ok: false } — refuse everything. */
function loadOrgPin(env = process.env) {
  const v = env.ONE_AUTH0_ORG_ID;
  if (typeof v !== 'string' || !ORG.test(v)) return { ok: false, reason: 'ONE_AUTH0_ORG_ID is not set to a valid organisation id' };
  return { ok: true, orgId: v };
}

/** The org claim from an already-verified identity. Auth0 puts it in org_id. Never trusts the body or query. */
function orgOf(identity) {
  if (!identity || typeof identity !== 'object') return null;
  const o = identity.org_id;
  return typeof o === 'string' && o.length > 0 ? o : null;
}

/** Pure decision, used by the middleware, the job guard and the tests. */
function decide(pin, identity) {
  if (!pin || !pin.ok) return { allow: false, status: 503, body: { error: 'Organisation pin is not configured; nothing is served.' } };
  const org = orgOf(identity);
  if (!org) return { allow: false, status: 401, body: MISSING_BODY };
  if (org !== pin.orgId) return { allow: false, status: 403, body: REFUSED_BODY };
  return { allow: true };
}

/**
 * Express middleware. `routeKeyOf(req)` must return the ROUTE_PRODUCT key (`METHOD /path`) for the
 * request, or null if the route is unknown. Unknown routes are refused, not skipped.
 * `identityOf(req)` returns the VERIFIED identity (set by the Auth0 session layer), never raw input.
 */
function orgPinMiddleware({ pin, routeKeyOf, identityOf }) {
  return function orgPin(req, res, next) {
    let key = null;
    try { key = routeKeyOf(req); } catch { key = null; }
    if (key && PRE_AUTH_ROUTES.has(key)) return next();
    let d;
    try { d = decide(pin, identityOf(req)); } catch { d = { allow: false, status: 503, body: { error: 'Organisation check failed; nothing is served.' } }; }
    if (!d.allow) return res.status(d.status).json(d.body);
    return next();
  };
}

/**
 * Wraps a scheduled job. The job runs only if the pin is valid and the job's org equals it.
 * Never throws: returns { ran: false, reason } when refused.
 */
function orgPinnedJob(pin, jobOrgId, name, fn) {
  return async function pinned(...args) {
    if (!pin || !pin.ok) return { ran: false, reason: `${name}: organisation pin not configured` };
    if (typeof jobOrgId !== 'string' || jobOrgId !== pin.orgId) return { ran: false, reason: `${name}: job organisation does not match the pin` };
    return { ran: true, result: await fn(...args) };
  };
}

/**
 * Consumer keys (service identities such as Think's hand-off signer). Each entry must list exactly
 * one org, equal to the pin. Any violation refuses the WHOLE registry, so a mistake cannot leave one
 * key quietly over-privileged.
 */
function parseConsumerOrgs(raw, pin) {
  if (!pin || !pin.ok) return { ok: false, reason: 'organisation pin not configured' };
  let obj;
  try { obj = JSON.parse(raw); } catch { return { ok: false, reason: 'consumer keys are not valid JSON' }; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, reason: 'consumer keys must be an object keyed by key id' };
  const out = new Map();
  for (const [kid, e] of Object.entries(obj)) {
    if (!e || typeof e !== 'object' || !Array.isArray(e.orgs)) return { ok: false, reason: `${kid}: orgs must be a list` };
    if (e.orgs.length !== 1) return { ok: false, reason: `${kid}: a key must list exactly one organisation` };
    if (e.orgs[0] !== pin.orgId) return { ok: false, reason: `${kid}: organisation is not this workspace's` };
    out.set(kid, { orgId: e.orgs[0] });
  }
  if (out.size === 0) return { ok: false, reason: 'no consumer keys' };
  return { ok: true, keys: out };
}

/** Idempotency keys are namespaced by org: the same client key under another org is a different key. */
function replayKey(orgId, clientKey) {
  if (typeof orgId !== 'string' || !ORG.test(orgId)) throw new Error('replayKey needs a verified org');
  if (typeof clientKey !== 'string' || clientKey.length === 0 || clientKey.length > 200) throw new Error('invalid idempotency key');
  return `${orgId}\u0000${clientKey}`;
}

module.exports = { PRE_AUTH_ROUTES, loadOrgPin, decide, orgPinMiddleware, orgPinnedJob, parseConsumerOrgs, replayKey, REFUSED_BODY, MISSING_BODY };
