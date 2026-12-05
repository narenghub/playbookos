'use strict';
// node --test src/lib/agents/draft-cleanup.test.js
//   TRIAGE_TEST_DATABASE_URL=postgres://… adds the real-Postgres upsert test.
const test = require('node:test');
const assert = require('node:assert/strict');
const { classify, byProvenance, record, DDL } = require('./draft-cleanup');

const MB = 'sales@abiozen.com';
const msg = ({ to = MB, subject = 'Re: New Bulk RFQ', snippet = 'Thanks — Naren B Abiozen LLC', at = '2026-12-04T20:48:10Z', id = 'm1' } = {}) => ({
  id, threadId: 't1', internalDate: String(Date.parse(at)), snippet,
  payload: { headers: [{ name: 'To', value: to }, { name: 'Subject', value: subject }] },
});

test('a loop draft is flagged by BOTH classifiers', () => {
  const c = classify(msg(), MB);
  assert.equal(c.verdict, 'loop');
  assert.equal(c.by_recipient, true);
  assert.equal(c.by_provenance, true);
});

test('a human note to self is NOT cleaned: recipient alone is not enough', () => {
  const c = classify(msg({ subject: 'Reminder: call supplier', snippet: 'call them', at: '2026-12-02T14:27:00Z' }), MB);
  assert.equal(c.verdict, 'review');
  assert.match(c.reasons, /not:cron_minute/);
  assert.match(c.reasons, /not:triage_output/);
});

test('a real reply to a customer is kept even at a triage minute', () => {
  const c = classify(msg({ to: 'buyer@pharma.example', subject: 'Quote for API', snippet: 'Best, Naren', at: '2026-12-03T10:03:00Z' }), MB);
  assert.equal(c.verdict, 'keep');
});

test('a triage-signed reply to an external customer is review, never loop', () => {
  const c = classify(msg({ to: 'buyer@pharma.example' }), MB);
  assert.equal(c.verdict, 'review');   // B matches, A does not: a human decides
});

test('nothing after the fix is ever a loop draft', () => {
  const c = classify(msg({ at: '2026-12-04T21:03:00Z' }), MB);
  assert.equal(c.verdict, 'review');
  assert.match(c.reasons, /not:before_fix/);
});

test('the signature is read from the BODY, not the 200-character snippet', () => {
  const body = 'Thank you for your inquiry. '.repeat(20) + 'Best regards,\n\nNaren B\nAbiozen LLC';
  const m = msg({ snippet: 'Thank you for your inquiry. Thank you for your inquiry.' });
  m.payload.mimeType = 'multipart/alternative';
  m.payload.parts = [{ mimeType: 'text/plain', body: { data: Buffer.from(body).toString('base64url') } }];
  assert.equal(classify(m, MB).verdict, 'loop');
  const noBody = msg({ snippet: 'Thank you for your inquiry.' });
  assert.equal(classify(noBody, MB).verdict, 'review', 'snippet alone without signature stays review');
});

test('provenance never reads the recipient', () => {
  const p = byProvenance({ subject: 'Re: x', snippet: 'Naren B Abiozen LLC', internalDate: String(Date.parse('2026-12-04T10:18:00Z')) });
  assert.equal(p.match, true);
});

test('triage minute window is ±3', () => {
  for (const [at, ok] of [['10:00', true], ['10:06', true], ['10:07', false], ['10:10', false], ['10:51', true], ['10:52', false]]) {
    const p = byProvenance({ subject: 'Re: x', snippet: 'Naren B Abiozen LLC', internalDate: String(Date.parse(`2026-12-04T${at}:00Z`)) });
    assert.equal(p.match, ok, at);
  }
});

const DB = process.env.TRIAGE_TEST_DATABASE_URL;
test('POSTGRES: record() upserts by draft id and never touches clean-up columns', { skip: !DB && 'set TRIAGE_TEST_DATABASE_URL' }, async () => {
  const { Client } = require('pg');
  const c = new Client({ connectionString: DB });
  await c.connect();
  const schema = 'dc_t_' + process.pid;
  await c.query(`CREATE SCHEMA ${schema}`);
  await c.query(`SET search_path TO ${schema}`);
  const q = (s, p) => c.query(s, p);
  try {
    await q(DDL); await q(DDL);                          // idempotent
    await record(q, { draftId: 'r-1', message: msg(), mailbox: MB });
    await q(`UPDATE gmail_draft_inventory SET archived_at = NOW(), cleanup_batch = 'b1' WHERE draft_id = 'r-1'`);
    await record(q, { draftId: 'r-1', message: msg(), mailbox: MB });   // re-inventory
    const r = (await q(`SELECT count(*)::int n, max(cleanup_batch) b, bool_and(archived_at IS NOT NULL) a FROM gmail_draft_inventory`)).rows[0];
    assert.deepEqual(r, { n: 1, b: 'b1', a: true });
  } finally {
    await c.query(`DROP SCHEMA ${schema} CASCADE`);
    await c.end();
  }
});

test('POSTGRES: manifests are immutable — no edit, no delete, no truncate; approval recorded once', { skip: !DB && 'set TRIAGE_TEST_DATABASE_URL' }, async () => {
  const { Client } = require('pg');
  const c = new Client({ connectionString: DB });
  await c.connect();
  const schema = 'dcm_t_' + process.pid;
  await c.query(`CREATE SCHEMA ${schema}`);
  await c.query(`SET search_path TO ${schema}`);
  const refused = async (sql) => { try { await c.query(sql); return false; } catch (e) { return /immutable/.test(e.message); } };
  try {
    await c.query(DDL);
    await c.query(`INSERT INTO gmail_cleanup_manifests (manifest_sha256, mailbox, lines, candidates, total_bytes, with_attachments)
                   VALUES ('abc', 'm', 'd1 m1 h 10 0\n', 1, 10, 0)`);
    assert.equal(await refused(`UPDATE gmail_cleanup_manifests SET lines = 'd2 m2 h 10 0\n'`), true, 'lines edit');
    assert.equal(await refused(`UPDATE gmail_cleanup_manifests SET candidates = 2`), true, 'count edit');
    assert.equal(await refused(`DELETE FROM gmail_cleanup_manifests`), true, 'delete');
    assert.equal(await refused(`TRUNCATE gmail_cleanup_manifests`), true, 'truncate');
    await c.query(`UPDATE gmail_cleanup_manifests SET approved_at = NOW(), approved_by = 'owner'`);   // first approval: allowed
    assert.equal(await refused(`UPDATE gmail_cleanup_manifests SET approved_by = 'someone else'`), true, 're-approval');
    assert.equal((await c.query(`SELECT count(*)::int n FROM gmail_cleanup_manifests`)).rows[0].n, 1);
  } finally {
    await c.query(`DROP SCHEMA ${schema} CASCADE`);
    await c.end();
  }
});

test('the production loop body ("No reply is needed.") is recognised as triage output', () => {
  const m = msg({ snippet: 'No reply is needed.', at: '2026-11-29T16:18:30Z' });
  m.payload.mimeType = 'text/plain';
  m.payload.body = { data: Buffer.from('No reply is needed.').toString('base64url') };
  const c = classify(m, MB);
  assert.equal(c.verdict, 'loop');
  assert.equal(c.body_80, 'No reply is needed.');
  assert.match(c.body_sha256, /^[0-9a-f]{64}$/);
});

test('the no-reply sentinel must be the WHOLE body: a human sentence containing it is not triage output', () => {
  const m = msg({ snippet: 'Thanks Raj — no reply is needed. I will call you Monday about the 5 kg order.' });
  assert.equal(classify(m, MB).verdict, 'review');
});
