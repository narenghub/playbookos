// PlaybookOS (PLAYNEXA One) — intake of a PLAYNEXA (Think) hand-off. LOCAL PREPARATION.
//
// NOT WIRED: no route, job or table uses this file, and One holds no signing key. Think does not yet list a
// One consumer in its allow-list (HANDOFF_AUDIENCES), so in the real system no hand-off can be addressed to
// One until that is separately approved. See docs/tenancy/THINK_INTAKE.md.
//
// WHAT INTAKE DOES: for One's ONE pinned organisation only, fetch the hand-off with a request-bound ES256
// assertion, check it strictly, consume it once and record a PROPOSAL. Nothing else.
//
// WHAT IT NEVER DOES: send email, run an agent, write to a CRM table, purchase, or take any business action.
// Its only dependencies are a transport to Think, a signer, a store and a clock. Acting on a proposal goes
// through One's existing approvals and operational holds, as a separate human-approved step.
'use strict';
const crypto = require('crypto');
const { decide } = require('../auth/org-pin');

const ONE_CONSUMER = 'one:operations-intake';
const ONE_PURPOSE = 'operations-intake';
const ENVELOPE_SCHEMA = 'playnexa.handoff-envelope/v1';
const RECORD_SCHEMA = 'playnexa.decision-record/v1';
const ASSERTION_LIFETIME_SEC = 60; // Think accepts exp − nbf ≤ 90
const HEX64 = /^[0-9a-f]{64}$/;

const sha256Hex = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const sha256B64url = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('base64url');
const handoffPath = (id, consume) => `/api/handoffs/${encodeURIComponent(id)}${consume ? '/consume' : ''}`;
const b64 = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');

/** Request-bound assertion for Think's Gate 2 verifier. The signer returns a raw 64-byte P-256 signature. */
async function mintAssertion(signer, { issuer, audience, tenantId, method, path, body, nowMs }) {
  if (method === 'GET' && body !== undefined) throw new Error('a GET assertion carries no body hash');
  if (method === 'POST' && body === undefined) throw new Error('a POST assertion must bind the exact body');
  const t = Math.floor(nowMs / 1000);
  const header = { alg: 'ES256', typ: 'pnx-consumer+jwt', kid: signer.kid };
  const claims = {
    iss: issuer, aud: audience, sub: ONE_CONSUMER, purpose: ONE_PURPOSE, tenant: tenantId,
    iat: t, nbf: t, exp: t + ASSERTION_LIFETIME_SEC, jti: crypto.randomBytes(24).toString('base64url'),
    htm: method, htu: path, ...(body !== undefined ? { bsha: sha256B64url(body) } : {}),
  };
  const input = `${b64(header)}.${b64(claims)}`;
  const sig = await signer.sign(Buffer.from(input, 'utf8'));
  if (!Buffer.isBuffer(sig) || sig.length !== 64) throw new Error('signer must return a raw 64-byte P-256 signature');
  return `${input}.${sig.toString('base64url')}`;
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const exactKeys = (o, keys) => isObj(o) && Object.keys(o).length === keys.length && keys.every((k) => k in o);
const str = (v) => typeof v === 'string' && v.length > 0;

/** Strict shape of Think's GET /api/handoffs/:id reply. Returns a reason or null. */
function shapeOfFetch(f) {
  if (!exactKeys(f, ['envelope', 'handoff', 'consumption', 'executionAuthorized'])) return 'Think response does not match the contract';
  if (f.executionAuthorized !== false) return 'Think response does not match the contract';
  const e = f.envelope;
  if (!exactKeys(e, ['schema', 'handoffId', 'tenantId', 'sessionId', 'version', 'textSha256', 'audience', 'issuedAt', 'expiresAt', 'record'])) return 'envelope does not match the contract';
  if (e.schema !== ENVELOPE_SCHEMA || !str(e.handoffId) || !str(e.tenantId) || !str(e.sessionId) || !Number.isInteger(e.version) || !HEX64.test(e.textSha256) || !str(e.issuedAt) || !str(e.expiresAt)) return 'envelope does not match the contract';
  if (!exactKeys(e.audience, ['consumer', 'purpose'])) return 'envelope does not match the contract';
  const r = e.record;
  if (!isObj(r) || r.schema !== RECORD_SCHEMA || !isObj(r.decision) || typeof r.decision.text !== 'string' || !Array.isArray(r.approvals) || !Array.isArray(r.unresolved) || !isObj(r.permissions) || r.permissions.executionAuthorized !== false) return 'decision record does not match the contract';
  if (!exactKeys(f.handoff, ['tenantId', 'sessionId', 'version', 'textSha256', 'consumer', 'purpose', 'issuedAt', 'expiresAt'])) return 'Think record does not match the contract';
  if (f.consumption !== null && !exactKeys(f.consumption, ['at', 'by'])) return 'Think record does not match the contract';
  return null;
}

/** Every check One makes before consuming. The tenant and id are the ones One asked for. */
function checkFetched(f, tenantId, handoffId) {
  const e = f.envelope;
  if (e.handoffId !== handoffId) return 'envelope is for another hand-off';
  if (e.tenantId !== tenantId || f.handoff.tenantId !== tenantId || e.record.tenantId !== tenantId) return 'envelope is for another organisation';
  if (e.audience.consumer !== ONE_CONSUMER || f.handoff.consumer !== ONE_CONSUMER) return 'hand-off is for another consumer';
  if (e.audience.purpose !== ONE_PURPOSE || f.handoff.purpose !== ONE_PURPOSE) return 'hand-off is for another purpose';
  for (const k of ['sessionId', 'version', 'textSha256', 'issuedAt', 'expiresAt']) if (e[k] !== f.handoff[k]) return `envelope ${k} disagrees with Think's record`;
  if (e.record.sessionId !== e.sessionId || e.record.version !== e.version) return 'decision record is for another version';
  if (sha256Hex(e.record.decision.text) !== e.textSha256 || e.record.decision.textSha256 !== e.textSha256) return 'decision text does not match its digest';
  if (!e.record.approvals.some((a) => isObj(a) && a.textSha256 === e.textSha256)) return 'no approval for exactly this text';
  if (Date.parse(e.expiresAt) <= Date.now()) return 'hand-off has expired';
  return null;
}

class MemoryIntakeStore {
  constructor() { this.rows = new Map(); }
  key(t, c, p, h) { return JSON.stringify([t, c, p, h]); }
  async get(t, c, p, h) { return this.rows.get(this.key(t, c, p, h)) || null; }
  async putIfAbsent(r) {
    const k = this.key(r.tenantId, r.consumer, r.purpose, r.handoffId);
    if (!this.rows.has(k)) this.rows.set(k, r);
    return this.rows.get(k);
  }
  get size() { return this.rows.size; }
}

const refuse = (reason) => ({ ok: false, reason, executionAuthorized: false });

/**
 * deps: { pin, thinkBaseUrl, transport(Request) → Response, signer, issuer, audience, store, now? }
 * Never throws.
 */
async function intakeFromThink(deps, tenantId, handoffId) {
  try {
    // One serves exactly one organisation. Anything else is refused before Think is even asked.
    const pinned = decide(deps.pin, { org_id: tenantId });
    if (!pinned.allow) return refuse(pinned.status === 503 ? 'organisation pin not configured' : 'not this workspace\'s organisation');
    const now = deps.now || Date.now;
    const cached = await deps.store.get(tenantId, ONE_CONSUMER, ONE_PURPOSE, handoffId);
    if (cached) {
      if (cached.tenantId !== tenantId || cached.handoffId !== handoffId || cached.consumer !== ONE_CONSUMER || cached.purpose !== ONE_PURPOSE) return refuse('stored record does not match its key');
      return { ok: true, record: cached, cached: true };
    }
    const fetchState = async () => {
      const path = handoffPath(handoffId, false);
      const token = await mintAssertion(deps.signer, { issuer: deps.issuer, audience: deps.audience, tenantId, method: 'GET', path, nowMs: now() });
      const r = await deps.transport(new Request(deps.thinkBaseUrl + path, { headers: { authorization: `Bearer ${token}` } }));
      if (r.status !== 200) return `Think answered ${r.status}`;
      const f = await r.json().catch(() => null);
      return shapeOfFetch(f) || checkFetched(f, tenantId, handoffId) || f;
    };
    const first = await fetchState();
    if (typeof first === 'string') return refuse(first);
    if (first.consumption) {
      if (first.consumption.by !== ONE_CONSUMER) return refuse('hand-off was consumed by someone else');
      return save(deps, tenantId, first.envelope, first.consumption.at, true);
    }
    const e = first.envelope;
    const approval = [...e.record.approvals].reverse().find((a) => a.textSha256 === e.textSha256) || null;
    const body = JSON.stringify({
      sessionId: e.sessionId, version: e.version, textSha256: e.textSha256, purpose: ONE_PURPOSE, issuedAt: e.issuedAt, expiresAt: e.expiresAt,
      claimedApproval: approval ? { byId: approval.byId, at: approval.at, textSha256: approval.textSha256 } : null,
    });
    const path = handoffPath(handoffId, true);
    let consumedAt = null;
    try {
      const token = await mintAssertion(deps.signer, { issuer: deps.issuer, audience: deps.audience, tenantId, method: 'POST', path, body, nowMs: now() });
      const r = await deps.transport(new Request(deps.thinkBaseUrl + path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body }));
      if (r.status === 200) {
        const c = await r.json().catch(() => null);
        if (exactKeys(c, ['consumed', 'handoff', 'approval', 'executionAuthorized']) && c.consumed === true && c.executionAuthorized === false && isObj(c.handoff)
          && c.handoff.consumedBy === ONE_CONSUMER && c.handoff.tenantId === tenantId && c.handoff.handoffId === handoffId && str(c.handoff.consumedAt)) consumedAt = c.handoff.consumedAt;
      }
    } catch { /* lost reply: recover below */ }
    if (consumedAt) return save(deps, tenantId, e, consumedAt, false);
    const again = await fetchState();
    if (typeof again === 'string') return refuse(`could not confirm consumption: ${again}`);
    if (!again.consumption || again.consumption.by !== ONE_CONSUMER) return refuse('Think does not confirm that One consumed this hand-off');
    if (again.envelope.textSha256 !== e.textSha256 || again.envelope.version !== e.version) return refuse('hand-off changed during intake');
    return save(deps, tenantId, again.envelope, again.consumption.at, true);
  } catch {
    return refuse('intake failed; nothing was recorded');
  }
}

async function save(deps, tenantId, e, consumedAt, recovered) {
  const approval = [...e.record.approvals].reverse().find((a) => a.textSha256 === e.textSha256) || null;
  const rec = Object.freeze({
    tenantId, consumer: ONE_CONSUMER, purpose: ONE_PURPOSE, handoffId: e.handoffId, sessionId: e.sessionId, version: e.version,
    textSha256: e.textSha256, decisionText: e.record.decision.text, unresolved: [...e.record.unresolved],
    approvedById: approval ? approval.byId : null, thinkConsumedAt: consumedAt, recovered,
    status: 'proposal-awaiting-approval', actionsTaken: [], executionAuthorized: false,
  });
  const stored = await deps.store.putIfAbsent(rec);
  return { ok: true, record: stored, cached: stored !== rec };
}

module.exports = { ONE_CONSUMER, ONE_PURPOSE, ASSERTION_LIFETIME_SEC, mintAssertion, intakeFromThink, MemoryIntakeStore, checkFetched, shapeOfFetch, handoffPath, sha256Hex };
