// Shared test doubles for inquiry triage: an in-memory ledger with the SQL's rules, a fake Gmail,
// and a fake model. Used by triage-ledger.test.js and triage-anomaly.test.js. Not loaded in production.
'use strict';
const T = require('./inquiry-triage');
const L = require('./triage-ledger');

function memoryLedger() {
  const rows = new Map();
  let lease = null;
  return {
    rows,
    async ensureSchema() {},
    async claim(id, thread) {
      const r = rows.get(id);
      if (!r) { rows.set(id, { status: 'claimed', attempts: 1, thread }); return true; }
      if (r.status === 'retry' && r.attempts < L.MAX_ATTEMPTS) { r.status = 'claimed'; r.attempts += 1; return true; }
      return false;
    },
    async mark(id, status) { rows.get(id).status = status; },
    async acquireLease(holder) {
      if (lease) return null;
      lease = holder;
      return async () => { if (lease === holder) lease = null; };
    },
  };
}

// A fake Gmail mailbox: messages with label ids; drafts created by the job are added as DRAFT messages.
function fakeGmail(initial) {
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
      drafts.push(id);
      msgs.set(id, { id, threadId: 't', labelIds: ['DRAFT'], from: 'sales@abiozen.com', subject: 'Re: x', body: 'Thank you' });
      return json({ id });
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
  return { fetchImpl, drafts, msgs };
}

const model = async (spec) => (spec.workflow === 'classify'
  ? { text: '{"category":"inquiry","why":"asks about a product"}', json: { category: 'inquiry', why: 'asks' } }
  : { text: 'Thank you for your inquiry.\n\nBest regards,\n\nNaren B\nAbiozen LLC' });
const tokenFn = async () => ({ access_token: 'test-token' });

module.exports = { memoryLedger, fakeGmail, model, tokenFn };
