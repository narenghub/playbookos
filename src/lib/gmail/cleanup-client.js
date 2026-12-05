// THE GMAIL CLEAN-UP CREDENTIAL. The only file that reads GMAIL_CLEANUP_SA_JSON.
//
// A dedicated Google service account, separate from the one every other agent uses, authorized by
// domain-wide delegation for ONE scope: gmail.compose — the narrowest scope that can delete a draft
// (gmail.modify and mail.google.com are the alternatives). It also covers drafts.get (re-fetching a
// draft to re-check its hash) and drafts.create (the restore test). It cannot read the inbox.
//
// Restriction to the clean-up runner is enforced three ways:
//   1. a separate credential: the shared service account's delegation does not include this one's;
//   2. this file is the only reader of GMAIL_CLEANUP_SA_JSON (cleanup-credential.test.js scans the
//      repository and fails if any other file names it);
//   3. no fallback: if the dedicated credential is missing or refused, every call fails. It never
//      borrows the shared service account or the legacy refresh token.
//
// The mailbox is fixed: this client acts on sales@abiozen.com and nothing else.
'use strict';

const ENV = 'GMAIL_CLEANUP_SA_JSON';
const SCOPE = 'https://www.googleapis.com/auth/gmail.compose';
const MAILBOX = 'sales@abiozen.com';
const API = 'https://gmail.googleapis.com/gmail/v1/users';

class CleanupAuthError extends Error {}

function credentials(env = process.env) {
  const raw = env[ENV];
  if (!raw) throw new CleanupAuthError(`${ENV} is not set`);
  let c;
  try { c = JSON.parse(raw); } catch { throw new CleanupAuthError(`${ENV} is not valid JSON`); }
  if (!c || !c.client_email || !c.private_key) throw new CleanupAuthError(`${ENV} lacks client_email/private_key`);
  return c;
}

/** Public facts about the credential (no secret material). */
function describe(env = process.env) {
  const c = credentials(env);
  return { client_email: c.client_email, client_id: c.client_id || null, scope: SCOPE, mailbox: MAILBOX };
}

async function mintToken(env = process.env) {
  const c = credentials(env);
  const { google } = require('googleapis');
  const jwt = new google.auth.JWT({ email: c.client_email, key: c.private_key, scopes: [SCOPE], subject: MAILBOX });
  let t;
  try { t = await jwt.getAccessToken(); } catch (e) { throw new CleanupAuthError(`token refused: ${String(e.message).slice(0, 120)}`); }
  const token = t && (t.token || t.access_token);
  if (!token) throw new CleanupAuthError('token refused: empty');
  return token;
}

/** Gmail client for the runner. Every non-OK status other than 404 throws; 401/403 throw CleanupAuthError. */
function client({ token, fetchImpl = fetch } = {}) {
  const call = async (method, path, body, tries = 4) => {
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

module.exports = { ENV, SCOPE, MAILBOX, CleanupAuthError, credentials, describe, mintToken, client };
