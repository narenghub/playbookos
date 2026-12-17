// node --test scripts/reprepare-buyer-replies.test.js
// The renewal script must never send, decide or release: it only reports, or (with apply)
// prepares a NEW pending approval carrying the same frozen letter.
const test = require('node:test');
const assert = require('node:assert');
const { run } = require('./reprepare-buyer-replies');

const NOW = new Date('2026-12-17T20:00:00Z');
const payload = (over = {}) => ({
  inquiry_id: 'inq-1', to: 'buyer@example.invalid', cc: null, from: 'Abiozen Sales <sales@abiozen.com>',
  reply_to: 'sales@abiozen.com', subject: 'Your enquiry', body_text: 'b', html: '<p>b</p>',
  commercial: { total: 10 }, display_name: 'Abiozen Sales', signed_by_user_id: 'u1',
  signed_by_email: 'vinitha@abiozen.com', signed_by_name: 'Vinitha', transport_digest: 'D1',
  buyer_company: 'Kvips', ...over,
});

function harness(rows, { digest = 'D1', ctxOk = true } = {}) {
  const calls = { prepare: [], sql: [] };
  const query = async (sql, params) => {
    calls.sql.push(sql);
    if (/^\s*(INSERT|UPDATE|DELETE)/i.test(sql)) throw new Error('script must not write directly');
    if (/action_payload->>'inquiry_id' LIKE/.test(sql)) return { rows: rows.filter(r => (r.action_payload.inquiry_id || '').startsWith(params[0])).slice(0, 1) };
    if (/FROM office_approvals/.test(sql)) return { rows: rows.filter(r => r.id === params[0]) };
    if (/FROM inquiries/.test(sql)) return { rows: [{ id: 'inq-1', status: 'kyb_pending', buyer_email: 'buyer@example.invalid' }] };
    return { rows: [] };
  };
  const APPROVAL = {
    APPROVAL_TTL_MINUTES: 1440,
    prepareBuyerEmail: async (ctx, args) => { calls.prepare.push(args); return { prepared: true, approvalId: 'ap-new', transportDigest: digest }; },
    releaseBuyerEmail: () => { throw new Error('must never release'); },
  };
  const AGENT = { buyerEmailContext: async () => (ctxOk ? { ok: true, ctx: { runId: 'r' } } : { ok: false, reason: 'x' }) };
  const out = [];
  return { calls, deps: { query, APPROVAL, AGENT, log: (m) => out.push(m), now: NOW }, out };
}

test('report mode changes nothing and flags a stale approval', async () => {
  const h = harness([{ id: 'a1', action_kind: 'buyer_email', status: 'approved',
    resolved_at: '2026-12-16T18:12:00Z', released_at: null, action_payload: payload() }]);
  const failed = await run(['a1'], { apply: false, ...h.deps });
  assert.strictEqual(failed, 0);
  assert.strictEqual(h.calls.prepare.length, 0);
  assert.match(h.out.join('\n'), /NEEDS-RENEWAL a1/);
});

test('a still-valid approval is left alone even with apply', async () => {
  const h = harness([{ id: 'a1', action_kind: 'buyer_email', status: 'approved',
    resolved_at: '2026-12-17T10:00:00Z', released_at: null, action_payload: payload() }]);
  await run(['a1'], { apply: true, ...h.deps });
  assert.strictEqual(h.calls.prepare.length, 0);
  assert.match(h.out.join('\n'), /VALID a1/);
});

test('apply re-prepares a spent approval with the identical frozen letter, pending only', async () => {
  const h = harness([{ id: 'a1', action_kind: 'buyer_email', status: 'approved',
    resolved_at: '2026-12-16T22:00:00Z', released_at: '2026-12-16T22:05:00Z', action_payload: payload() }]);
  const failed = await run(['a1'], { apply: true, ...h.deps });
  assert.strictEqual(failed, 0);
  assert.strictEqual(h.calls.prepare.length, 1);
  const a = h.calls.prepare[0];
  assert.deepStrictEqual([a.to, a.subject, a.html, a.from, a.signatory.email],
    ['buyer@example.invalid', 'Your enquiry', '<p>b</p>', 'Abiozen Sales <sales@abiozen.com>', 'vinitha@abiozen.com']);
  assert.deepStrictEqual(a.commercial, { total: 10 });
  assert.match(h.out.join('\n'), /PREPARED a1 → .*: new approval ap-new \(pending\)\. Same letter bytes: yes/);
});

test('a rejected approval is never re-prepared', async () => {
  const h = harness([{ id: 'a1', action_kind: 'buyer_email', status: 'rejected', action_payload: payload() }]);
  await run(['a1'], { apply: true, ...h.deps });
  assert.strictEqual(h.calls.prepare.length, 0);
});

test('different letter bytes, missing approval or no context fail loudly', async () => {
  const stale = { id: 'a1', action_kind: 'buyer_email', status: 'expired', action_payload: payload() };
  let h = harness([stale], { digest: 'OTHER' });
  assert.strictEqual(await run(['a1'], { apply: true, ...h.deps }), 1);
  h = harness([]);
  assert.strictEqual(await run(['nope'], { apply: true, ...h.deps }), 1);
  h = harness([stale], { ctxOk: false });
  assert.strictEqual(await run(['a1'], { apply: true, ...h.deps }), 1);
});

test('an inquiry id resolves to its latest buyer reply', async () => {
  const h = harness([{ id: 'a9', action_kind: 'buyer_email', status: 'expired',
    action_payload: payload({ inquiry_id: '035959c4-aaaa-bbbb' }) }]);
  await run(['035959c4'], { apply: false, ...h.deps });
  assert.match(h.out.join('\n'), /RESOLVED inquiry 035959c4 → latest buyer reply a9/);
  assert.match(h.out.join('\n'), /NEEDS-RENEWAL a9/);
});
