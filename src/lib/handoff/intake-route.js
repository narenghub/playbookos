// PlaybookOS (PLAYNEXA One) — "collect a PLAYNEXA hand-off": a signed-in One admin pastes a hand-off id, One
// fetches and consumes it with its own request-bound key, records a PROPOSAL, dry-runs it against One's
// blocked actions, and reports a receipt back to PLAYNEXA. NOTHING EXECUTES. Policy lives here as a pure
// function over injected dependencies; the Express router is an adapter.
//
//  - Flag-gated (ONE_THINK_INTAKE=1); off → 404.
//  - Identity from One's session only; admins and super admins may collect.
//  - The PLAYNEXA organisation is One's org pin (ONE_AUTH0_ORG_ID), never the request body.
//  - Log before execute: the request is logged before PLAYNEXA is contacted.
//  - Never throws.
'use strict';
const { intakeFromThink, MemoryIntakeStore } = require('./think-intake');
const { sendReceipt } = require('./think-receipt');
const { dryRun } = require('./think-dryrun');
const { keyFromEnv } = require('./derived-key');
const { loadOrgPin } = require('../auth/org-pin');

const INTAKE_FLAG = 'ONE_THINK_INTAKE';
const MAY_COLLECT = new Set(['admin', 'super_admin']);
const HANDOFF_ID = /^ho_[0-9a-f-]{36}$/;

function configFromEnv(env = process.env) {
  const thinkBaseUrl = env.THINK_BASE_URL;
  if (!thinkBaseUrl || !/^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(thinkBaseUrl)) return { ok: false, reason: 'THINK_BASE_URL must be an https origin with no path' };
  const pin = loadOrgPin(env);
  if (!pin.ok) return { ok: false, reason: 'the organisation pin (ONE_AUTH0_ORG_ID) is not configured' };
  return { ok: true, config: { thinkBaseUrl, pin, audience: env.THINK_AUDIENCE || 'playnexa-staging', issuer: env.ONE_THINK_ISSUER || 'one-staging' } };
}

const no = (status, error) => ({ status, body: { error, executionAuthorized: false } });

/** deps: { enabled, who: {id, role, isActive}|null, env, transport, store, log(event) } */
async function collectHandoff(handoffId, d) {
  try {
    if (!d.enabled) return no(404, 'not found');
    if (!d.who) return no(401, 'Sign in to One first.');
    if (!MAY_COLLECT.has(d.who.role)) return no(403, 'Only One admins may collect PLAYNEXA hand-offs.');
    if (typeof handoffId !== 'string' || !HANDOFF_ID.test(handoffId)) return no(400, 'That is not a PLAYNEXA hand-off id.');
    const cfg = configFromEnv(d.env);
    if (!cfg.ok) return no(503, `One is not configured to collect hand-offs: ${cfg.reason}`);
    const key = keyFromEnv(d.env);
    if (!key.ok) return no(503, `One has no signing key: ${key.reason}`);
    const c = cfg.config;
    const tenantId = c.pin.orgId;
    await d.log({ action: 'think.handoff_collect_requested', actor: d.who.id, handoffId, tenantId, kid: key.key.kid });
    const base = { thinkBaseUrl: c.thinkBaseUrl, transport: d.transport, signer: key.key.signer, issuer: c.issuer, audience: c.audience };
    const r = await intakeFromThink({ ...base, pin: c.pin, store: d.store }, tenantId, handoffId);
    if (!r.ok) {
      await d.log({ action: 'think.handoff_collect_refused', actor: d.who.id, handoffId, reason: r.reason });
      return no(409, r.reason);
    }
    const plan = dryRun(c.pin, r.record);
    const receipt = await sendReceipt(base, r.record);
    await d.log({ action: 'think.handoff_collected', actor: d.who.id, handoffId, textSha256: r.record.textSha256, receipt: receipt.ok ? (receipt.repeated ? 'acknowledged-repeat' : 'recorded') : `failed:${receipt.status}` });
    return { status: 200, body: { proposal: r.record, cached: r.cached, dryRun: plan, receipt, executionAuthorized: false } };
  } catch {
    return no(500, 'One could not complete the collection; nothing was executed.');
  }
}

/** One store per process. PLAYNEXA stays the source of truth: a restart recovers from its record. */
const processStore = new MemoryIntakeStore();

module.exports = { INTAKE_FLAG, MAY_COLLECT, configFromEnv, collectHandoff, processStore };
