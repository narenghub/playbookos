// THE GMAIL CLEAN-UP CREDENTIAL. The only file that reads GMAIL_CLEANUP_OAUTH_JSON or
// GMAIL_CLEANUP_SA_JSON.
//
// Scope: gmail.compose only — the narrowest scope that can delete a draft (gmail.modify and
// mail.google.com are the alternatives). It also covers drafts.get (re-checking a draft's hash),
// drafts.create (the restore test) and users.getProfile. It cannot read the inbox.
//
// TWO ACCEPTED CREDENTIALS, exactly one of which must be configured (both set → refused):
//   GMAIL_CLEANUP_OAUTH_JSON  PREFERRED. {client_id, client_secret, refresh_token} granted by
//                             sales@abiozen.com itself. The grant covers that ONE mailbox: it cannot
//                             act on any other user, which domain-wide delegation cannot promise.
//   GMAIL_CLEANUP_SA_JSON     a dedicated service account with domain-wide delegation for
//                             gmail.compose. Restricted to the sales mailbox by this code only.
// Either way, every token is verified to belong to sales@abiozen.com (users.getProfile) before use.
//
// Restriction to the clean-up runner:
//   1. a separate credential from the shared service account every other agent uses;
//   2. this file is the only reader of the two variables (draft-cleanup-runner.test.js scans the
//      repository and fails if any other file names them);
//   3. no fallback: missing, ambiguous or refused credentials fail every call. It never borrows the
//      shared service account or the legacy refresh token.
'use strict';

const ENV = 'GMAIL_CLEANUP_SA_JSON';
const OAUTH_ENV = 'GMAIL_CLEANUP_OAUTH_JSON';
const SCOPE = 'https://www.googleapis.com/auth/gmail.compose';
const MAILBOX = 'sales@abiozen.com';
const API = 'https://gmail.googleapis.com/gmail/v1/users';

class CleanupAuthError extends Error {}

function mode(env = process.env) {
  const o = !!env[OAUTH_ENV]; const sa = !!env[ENV];
  if (o && sa) throw new CleanupAuthError(`both ${OAUTH_ENV} and ${ENV} are set; configure exactly one`);
  if (!o && !sa) throw new CleanupAuthError(`neither ${OAUTH_ENV} nor ${ENV} is set`);
  return o ? 'oauth' : 'service_account';
}

function parse(name, raw, fields) {
  let c;
  try { c = JSON.parse(raw); } catch { throw new CleanupAuthError(`${name} is not valid JSON`); }
  for (const f of fields) if (!c || !c[f]) throw new CleanupAuthError(`${name} lacks ${f}`);
  return c;
}

function credentials(env = process.env) {
  return mode(env) === 'oauth'
    ? parse(OAUTH_ENV, env[OAUTH_ENV], ['client_id', 'client_secret', 'refresh_token'])
    : parse(ENV, env[ENV], ['client_email', 'private_key']);
}

/** Public facts about the credential (no secret material). */
function describe(env = process.env) {
  const m = mode(env); const c = credentials(env);
  return m === 'oauth'
    ? { mode: m, client_id: c.client_id, scope: SCOPE, mailbox: MAILBOX }
    : { mode: m, client_email: c.client_email, client_id: c.client_id || null, scope: SCOPE, mailbox: MAILBOX };
}

async function mintToken(env = process.env, fetchImpl = fetch) {
  const m = mode(env); const c = credentials(env);
  let token;
  if (m === 'oauth') {
    const r = await fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: c.client_id, client_secret: c.client_secret, refresh_token: c.refresh_token, grant_type: 'refresh_token', scope: SCOPE }).toString(),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw new CleanupAuthError(`token refused: ${r.status} ${j.error || ''}`.trim());
    token = j.access_token;
  } else {
    const { google } = require('googleapis');
    const jwt = new google.auth.JWT({ email: c.client_email, key: c.private_key, scopes: [SCOPE], subject: MAILBOX });
    let t;
    try { t = await jwt.getAccessToken(); } catch (e) { throw new CleanupAuthError(`token refused: ${String(e.message).slice(0, 120)}`); }
    token = t && (t.token || t.access_token);
    if (!token) throw new CleanupAuthError('token refused: empty');
  }
  // Whatever the credential, the token must act as the sales mailbox and nobody else.
  const p = await fetchImpl(`${API}/me/profile`, { headers: { Authorization: `Bearer ${token}` } });
  const prof = p.ok ? await p.json() : null;
  if (!prof || String(prof.emailAddress).toLowerCase() !== MAILBOX) {
    throw new CleanupAuthError(`credential does not act as ${MAILBOX} (got ${prof ? prof.emailAddress : p.status})`);
  }
  return token;
}

/** Gmail client for the runner. Every non-OK status other than 404 throws; 401/403 throw CleanupAuthError. */
// gmail.compose ALSO permits sending mail. This client can never send: every request is checked
// against an allowlist of the four draft operations the runner needs, and anything else — including
// drafts.send (POST /drafts/send) and any /messages path — throws before a request is made.
const ALLOWED = [
  ['GET', /^\/drafts\?maxResults=500(&pageToken=[^&]+)?$/],
  ['GET', /^\/drafts\/[A-Za-z0-9_-]+\?format=(raw|full)$/],
  ['DELETE', /^\/drafts\/[A-Za-z0-9_-]+$/],
  ['POST', /^\/drafts$/],
];
function assertAllowed(method, path) {
  if (/\/send\b|\/messages\b|\/import\b|\/insert\b/.test(path) || !ALLOWED.some(([m, re]) => m === method && re.test(path))) {
    throw new CleanupAuthError(`refused: ${method} ${path.split('?')[0]} is not a permitted clean-up operation (this client never sends mail)`);
  }
}

function client({ token, fetchImpl = fetch } = {}) {
  const call = async (method, path, body, tries = 4) => {
    assertAllowed(method, path);
    for (let i = 0; ; i++) {
      const r = await fetchImpl(`${API}/${encodeURIComponent(MAILBOX)}${path}`, {
        method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (r.ok) return r.status === 204 ? {} : (await r.text().then((t) => (t ? JSON.parse(t) : {})));
      if (r.status === 404) return null;
      if (r.status === 401 || r.status === 403) throw new CleanupAuthError(`Gmail ${r.status} on ${method} ${path.split('?')[0]}`);
      if ((r.status === 429 || r.status >= 500) && i < tries) { await new Promise((s) => setTimeout(s, 1000 * 2 ** i)); continue; }
      throw new Error(`Gmail ${r.status} on ${method} ${path.split('?')[0]}`);
    }
  };
  return {
    mailbox: MAILBOX,
    /** { draftId, messageId, threadId, raw: Buffer } or null when the draft does not exist. */
    async getRaw(draftId) {
      const d = await call('GET', `/drafts/${encodeURIComponent(draftId)}?format=raw`);
      if (!d) return null;
      return { draftId: d.id, messageId: d.message.id, threadId: d.message.threadId || null, raw: Buffer.from(d.message.raw, 'base64url') };
    },
    async getFull(draftId) { const d = await call('GET', `/drafts/${encodeURIComponent(draftId)}?format=full`); return d ? d.message : null; },
    async remove(draftId) { const r = await call('DELETE', `/drafts/${encodeURIComponent(draftId)}`); return r !== null; },
    async create({ raw, threadId }) {
      const d = await call('POST', '/drafts', { message: { raw: Buffer.from(raw).toString('base64url'), ...(threadId ? { threadId } : {}) } });
      return { draftId: d.id, messageId: d.message.id, threadId: d.message.threadId || null };
    },
    /** Every draft id → message id in the mailbox. */
    async listAll() {
      const out = new Map(); let page;
      do {
        const r = await call('GET', `/drafts?maxResults=500${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`);
        for (const d of (r && r.drafts) || []) out.set(d.id, d.message.id);
        page = r && r.nextPageToken;
      } while (page);
      return out;
    },
  };
}

module.exports = { assertAllowed, ENV, OAUTH_ENV, mode, SCOPE, MAILBOX, CleanupAuthError, credentials, describe, mintToken, client };
