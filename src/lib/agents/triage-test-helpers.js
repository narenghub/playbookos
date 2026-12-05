// Shared test doubles for inquiry triage: an in-memory ledger with the SQL's rules, a fake Gmail,
// and a fake model. Used by triage-ledger.test.js and triage-anomaly.test.js. Not loaded in production.
'use strict';
const T = require('./inquiry-triage');
const L = require('./triage-ledger');

function memoryLedger() {
  // Same rules as the SQL in triage-ledger.js, including fencing: tokens only grow, and a write
  // must present the token of the live, unexpired lease.
  const rows = new Map();
  let lease = null;            // { holder, token, expired }
  let seq = 0;
  const live = (token) => lease && !lease.expired && lease.token === token;
  return {
    rows,
    get lease() { return lease; },
    expireLease() { if (lease) lease.expired = true; },
    ageClaims() { for (const r of rows.values()) r.aged = true; },
    async ensureSchema() {},
    async claim(id, thread, _deps, token) {
      if (!live(token)) return false;
      const r = rows.get(id);
      if (!r) { rows.set(id, { status: 'claimed', attempts: 1, thread, token, claimedAt: Date.now() }); return true; }
      if (r.status === 'retry' && r.attempts < L.MAX_ATTEMPTS) { Object.assign(r, { status: 'claimed', token, aged: false }); r.attempts += 1; return true; }
      return false;
    },
    async reclaimRetry(id, _deps, token) {
      const r = rows.get(id);
      if (!live(token) || !r || r.status !== 'retry' || r.attempts >= L.MAX_ATTEMPTS) return false;
      Object.assign(r, { status: 'claimed', token, aged: false }); r.attempts += 1;
      return true;
    },
    async mark(id, status, extra = {}, _deps, token) {
      const r = rows.get(id);
      if (!r || r.token !== token || !live(token)) throw new L.FencedOut(`mark ${id} ${status}`);
      r.status = status; r.aged = false;
      if (extra.draftId) r.draftId = extra.draftId;
    },
    async acquireLease(holder) {
      if (lease && !lease.expired) return null;
      lease = { holder, token: ++seq, expired: false };
      const mine = lease;
      const release = async () => { if (lease === mine) lease = null; };
      release.token = mine.token;
      return release;
    },
    async reconcileAmbiguous({ findDraftInThread, token }) {
      const out = { checked: 0, drafted: 0, retry: 0, unknown: 0 };
      for (const [, r] of rows) {
        if (!['claimed', 'labelled'].includes(r.status) || !r.aged) continue;
        out.checked += 1;
        let found;
        try { found = await findDraftInThread(r.thread, r.claimedAt); } catch (_) { out.unknown += 1; continue; }
        if (!live(token)) throw new L.FencedOut('reconcile');
        Object.assign(r, { status: found ? 'drafted' : 'retry', reconciled: true, aged: false, token });
        if (found) r.draftId = found;
        out[found ? 'drafted' : 'retry'] += 1;
      }
      return out;
    },
  };
}

// A fake Gmail mailbox: messages with label ids; drafts created by the job are added as DRAFT messages.
function fakeGmail(initial) {
  const hooks = { crashAfterDraft: false, threadsDown: false };
  const msgs = new Map(initial.map((m) => [m.id, { ...m }]));
  const drafts = [];
  let seq = 0;
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname).split('/messages').length > 1 ? u.pathname : u.pathname;
    const json = (o) => ({ ok: true, json: async () => o, text: async () => JSON.stringify(o) });
    if (/\/labels$/.test(path) && (!opts.method || opts.method === 'GET')) return json({ labels: T.CATEGORIES.map((c, i) => ({ name: T.labelFor(c), id: `L${i}` })) });
    if (/\/drafts$/.test(path)) {
      const id = `draft-${++seq}`;
      const threadId = (JSON.parse(opts.body || '{}').message || {}).threadId || 't';
      drafts.push(id);
      msgs.set(id, { id, threadId, labelIds: ['DRAFT'], from: 'sales@abiozen.com', subject: 'Re: x', body: 'Thank you', internalDate: String(Date.now()) });
      // Simulated crash AFTER Gmail accepted the draft: the caller never sees the response.
      if (hooks.crashAfterDraft) { hooks.crashAfterDraft = false; throw new Error('connection reset after draft created'); }
      return json({ id });
    }
    const th = path.match(/\/threads\/([^/?]+)$/);
    if (th) {
      if (hooks.threadsDown) throw new Error('gmail threads unavailable');
      const tid = decodeURIComponent(th[1]);
      return json({ id: tid, messages: [...msgs.values()].filter((m) => m.threadId === tid).map((m) => ({ id: m.id, labelIds: m.labelIds || [], internalDate: m.internalDate || String(Date.now()) })) });
    }
    const mod = path.match(/\/messages\/([^/]+)\/modify$/);
    if (mod) { const m = msgs.get(mod[1]); m.labelIds = [...(m.labelIds || []), ...JSON.parse(opts.body).addLabelIds]; return json({}); }
    const one = path.match(/\/messages\/([^/?]+)$/);
    if (one) {
      const m = msgs.get(one[1]);
      return json({ id: m.id, threadId: m.threadId, labelIds: m.labelIds || [], payload: { headers: [{ name: 'From', value: m.from }, { name: 'Subject', value: m.subject }], mimeType: 'text/plain', body: { data: Buffer.from(m.body).toString('base64url') } } });
    }
    if (/\/messages$/.test(path)) {
      // Like Gmail: newest first. -in:drafts in the query excludes drafts; without it they are listed.
      const q = u.searchParams.get('q') || '';
      const all = [...msgs.values()].reverse().filter((m) => !(q.includes('-in:drafts') && (m.labelIds || []).includes('DRAFT')));
      return json({ messages: all.slice(0, Number(u.searchParams.get('maxResults') || 25)).map((m) => ({ id: m.id })) });
    }
    throw new Error('unexpected ' + path);
  };
  return { fetchImpl, drafts, msgs, hooks };
}

const model = async (spec) => (spec.workflow === 'classify'
  ? { text: '{"category":"inquiry","why":"asks about a product"}', json: { category: 'inquiry', why: 'asks' } }
  : { text: 'Thank you for your inquiry.\n\nBest regards,\n\nNaren B\nAbiozen LLC' });
const tokenFn = async () => ({ access_token: 'test-token' });

module.exports = { memoryLedger, fakeGmail, model, tokenFn };
