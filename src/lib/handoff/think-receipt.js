// One tells Think what it recorded for a hand-off (local, not wired). Evidence only: One's reference for the
// proposal and a SHA-256 of it. Never the decision text. Claims no execution. Identical on retry.
'use strict';
const crypto = require('crypto');
const { mintAssertion, handoffPath } = require('./think-intake');

const receiptPath = (id) => `${handoffPath(id, false)}/receipt`;
const proposalRef = (r) => `one.proposal:${r.handoffId}`;
function proposalSha256(r) {
  const canonical = JSON.stringify([r.tenantId, r.consumer, r.purpose, r.handoffId, r.sessionId, r.version, r.textSha256, r.unresolved, r.approvedById, r.status]);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** deps: { thinkBaseUrl, transport, signer, issuer, audience, now? }. Never throws. */
async function sendReceipt(deps, r, decline) {
  if (r.executionAuthorized !== false || !Array.isArray(r.actionsTaken) || r.actionsTaken.length !== 0) return { ok: false, status: 0, reason: 'a receipt never reports execution' };
  const path = receiptPath(r.handoffId);
  const body = JSON.stringify(decline
    ? { status: 'declined', reason: decline, actionsTaken: [], executionAuthorized: false }
    : { status: 'proposal-recorded', proposalRef: proposalRef(r), proposalSha256: proposalSha256(r), actionsTaken: [], executionAuthorized: false });
  try {
    const token = await mintAssertion(deps.signer, { issuer: deps.issuer, audience: deps.audience, tenantId: r.tenantId, method: 'POST', path, body, nowMs: (deps.now || Date.now)() });
    const res = await deps.transport(new Request(deps.thinkBaseUrl + path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body }));
    if (res.status === 201) return { ok: true, repeated: false };
    if (res.status === 200) return { ok: true, repeated: true };
    return { ok: false, status: res.status, reason: `Think answered ${res.status}` };
  } catch {
    return { ok: false, status: 0, reason: 'receipt could not be sent' };
  }
}

module.exports = { sendReceipt, receiptPath, proposalRef, proposalSha256 };
