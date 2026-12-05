// Gmail clean-up runner, archive, retention and credential isolation.
//
//   node --test src/lib/agents/draft-cleanup-runner.test.js
//   CLEANUP_TEST_DATABASE_URL=postgres://… adds the real-Postgres tests (triggers, fencing, runner).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const A = require('./draft-archive');
const R = require('./draft-cleanup-runner');

const KEY = crypto.randomBytes(32).toString('base64');
const KEY2 = crypto.randomBytes(32).toString('base64');
const ENV = { GMAIL_ARCHIVE_KEY: KEY };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

// ── crypto ─────────────────────────────────────────────────────────────────────────────────────
test('key: wrong length / not base64 / unset are refused, and the error never contains the value', () => {
  const short = crypto.randomBytes(16).toString('base64');
  for (const v of [undefined, '', 'not base64!!', short]) {
    try { A.parseKey(v); assert.fail('accepted'); } catch (e) {
      assert.ok(e instanceof A.ArchiveKeyError);
      if (v) assert.ok(!e.message.includes(v), 'value leaked into the error');
    }
  }
  assert.equal(A.parseKey(KEY).length, 32);
  assert.match(A.fingerprint(A.parseKey(KEY)), /^kfp_[0-9a-f]{16}$/);
  assert.notEqual(A.fingerprint(A.parseKey(KEY)), A.fingerprint(A.parseKey(KEY2)));
});

test('seal/open: round-trips; tampering, a wrong key, or a row re-bound to another draft all fail', () => {
  const raw = Buffer.from('Subject: Re: x\r\n\r\nNo reply is needed.\r\n');
  const k = A.loadKeys(ENV);
  const s = A.seal(raw, k.current, { manifest: 'M', draftId: 'd1', rawSha: sha(raw) });
  const row = { key_fp: k.currentFp, iv: s.iv, tag: s.tag, ciphertext: s.ciphertext, manifest_sha256: 'M', draft_id: 'd1', raw_sha256: sha(raw) };
  assert.deepEqual(A.open(row, k.keys), raw);
  const flipped = Buffer.from(s.ciphertext); flipped[0] ^= 1;
  assert.throws(() => A.open({ ...row, ciphertext: flipped }, k.keys));
  assert.throws(() => A.open({ ...row, draft_id: 'd2' }, k.keys), 'AAD binds the draft id');
  assert.throws(() => A.open({ ...row, manifest_sha256: 'N' }, k.keys), 'AAD binds the manifest');
  const other = A.loadKeys({ GMAIL_ARCHIVE_KEY: KEY2 });
  assert.throws(() => A.open(row, other.keys), A.ArchiveKeyError);
  const both = A.loadKeys({ GMAIL_ARCHIVE_KEY: KEY2, GMAIL_ARCHIVE_KEY_PREVIOUS: KEY });
  assert.deepEqual(A.open(row, both.keys), raw, 'a rotated key still opens old rows via _PREVIOUS');
});

// ── credential isolation ───────────────────────────────────────────────────────────────────────
test('CREDENTIAL: only src/lib/gmail/cleanup-client.js reads GMAIL_CLEANUP_SA_JSON / GMAIL_CLEANUP_OAUTH_JSON', () => {
  const root = path.resolve(__dirname, '../../..');
  const hits = [];
  const walk = (d) => {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      if (['node_modules', '.git', 'docs'].includes(f.name)) continue;
      const p = path.join(d, f.name);
      if (f.isDirectory()) walk(p);
      else if (/\.(js|mjs|cjs|ts|sh)$/.test(f.name) && !/\.test\.js$/.test(f.name)
        && /GMAIL_CLEANUP_(SA|OAUTH)_JSON/.test(fs.readFileSync(p, 'utf8'))) hits.push(path.relative(root, p));
    }
  };
  walk(root);
  assert.deepEqual(hits, ['src/lib/gmail/cleanup-client.js']);
});

test('CREDENTIAL: requests exactly gmail.compose, never falls back to the shared credential', () => {
  const G = require('../gmail/cleanup-client');
  assert.equal(G.SCOPE, 'https://www.googleapis.com/auth/gmail.compose');
  const src = fs.readFileSync(require.resolve('../gmail/cleanup-client'), 'utf8').replace(/\/\/.*$/gm, '');
  assert.ok(!/google-auth|GOOGLE_SERVICE_ACCOUNT_JSON|GOOGLE_REFRESH_TOKEN|gmail\.modify|mail\.google\.com\//.test(src));
  assert.throws(() => G.credentials({}), G.CleanupAuthError);
  assert.throws(() => G.mode({ GMAIL_CLEANUP_SA_JSON: '{}', GMAIL_CLEANUP_OAUTH_JSON: '{}' }), /exactly one/);
  assert.equal(G.mode({ GMAIL_CLEANUP_OAUTH_JSON: '{}' }), 'oauth');
});

test('NEVER SENDS: gmail.compose permits sending, so the client refuses everything but the four draft operations', async () => {
  const G = require('../gmail/cleanup-client');
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push(`${init.method} ${url}`); return { ok: true, status: 200, text: async () => '{"id":"x","message":{"id":"m","threadId":"t","raw":""},"drafts":[]}' }; };
  const c = G.client({ token: 't', fetchImpl });
  for (const [m, p] of [['POST', '/drafts/send'], ['POST', '/messages/send'], ['POST', '/messages/import'], ['POST', '/messages'],
    ['GET', '/messages/abc?format=raw'], ['PUT', '/drafts/abc'], ['GET', '/drafts/abc/send?format=raw']]) {
    assert.throws(() => G.assertAllowed(m, p), /never sends mail/, `${m} ${p}`);
  }
  await c.getRaw('r123'); await c.remove('r123'); await c.create({ raw: Buffer.from('x') }); await c.listAll();
  assert.equal(seen.length, 4);
  // a crafted id cannot smuggle a send path through the client: refused before any request
  await assert.rejects(c.remove('abc/send'), /never sends mail/);
  await assert.rejects(c.getRaw('../messages/send'), /never sends mail/);
  assert.equal(seen.length, 4, 'no request was made for the refused calls');
  assert.ok(seen.every((x) => !/\/send|\/messages/.test(x)));
  const src = fs.readFileSync(require.resolve('../gmail/cleanup-client'), 'utf8').replace(/\/\/.*$/gm, '');
  assert.ok(!/['"`]\/(drafts\/send|messages)/.test(src.replace(/ALLOWED[\s\S]*?\];/, '')), 'no send/messages path literal outside the guard');
});

test('CREDENTIAL: a token that does not act as sales@abiozen.com is refused', async () => {
  const G = require('../gmail/cleanup-client');
  const env = { GMAIL_CLEANUP_OAUTH_JSON: JSON.stringify({ client_id: 'c', client_secret: 's', refresh_token: 'r' }) };
  const fetchAs = (email) => async (url) => (String(url).includes('oauth2')
    ? { ok: true, status: 200, json: async () => ({ access_token: 'tok' }) }
    : { ok: true, status: 200, json: async () => ({ emailAddress: email }) });
  assert.equal(await G.mintToken(env, fetchAs('sales@abiozen.com')), 'tok');
  await assert.rejects(G.mintToken(env, fetchAs('naren@abiozen.com')), /does not act as sales@abiozen.com/);
  const refused = async () => ({ ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) });
  await assert.rejects(G.mintToken(env, refused), /token refused: 400 invalid_grant/);
});

// ── fake Gmail ─────────────────────────────────────────────────────────────────────────────────
function draftRaw(i, body = 'No reply is needed.') {
  return Buffer.from(`Message-ID: <m${i}@x>\r\nSubject: Re: q${i}\r\nTo: sales@abiozen.com\r\nIn-Reply-To: <in${i}@x>\r\n\r\n${body}\r\n`);
}
function fakeGmail(drafts, opts = {}) {
  const calls = [];
  let n = 1000;
  const g = {
    mailbox: 'sales@abiozen.com', calls, drafts,
    async getRaw(id) { calls.push(['getRaw', id]); if (opts.auth) { const e = new Error('Gmail 403'); e.name = 'CleanupAuthError'; throw e; } const d = drafts.get(id); return d ? { draftId: id, ...d, raw: Buffer.from(d.raw) } : null; },
    async getFull(id) {
      const d = drafts.get(id); if (!d) return null;
      const body = Buffer.from(d.raw).toString('latin1').split('\r\n\r\n')[1] || '';
      return { id: d.messageId, payload: { mimeType: 'text/plain', body: { data: Buffer.from(body).toString('base64url') } } };
    },
    async remove(id) { calls.push(['remove', id]); if (opts.removeIgnored) return true; return drafts.delete(id); },
    async create({ raw, threadId }) { const id = `r${n++}`; drafts.set(id, { messageId: `mm${n}`, threadId, raw: Buffer.from(raw) }); calls.push(['create', id]); return { draftId: id, messageId: `mm${n}`, threadId }; },
    async listAll() { return new Map([...drafts].map(([id, d]) => [id, d.messageId])); },
  };
  return g;
}

// ── real Postgres ──────────────────────────────────────────────────────────────────────────────
const DB = process.env.CLEANUP_TEST_DATABASE_URL;
const pg = { skip: !DB && 'set CLEANUP_TEST_DATABASE_URL' };

async function withDb(fn) {
  const { Pool } = require('pg');
  const admin = new Pool({ connectionString: DB, max: 1 });
  const schema = 'cleanup_t_' + process.pid + '_' + Math.floor(Math.random() * 1e6);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const mk = (max) => { const p = new Pool({ connectionString: DB, max }); p.on('connect', (c) => c.query(`SET search_path TO ${schema}`)); return p; };
  const p1 = mk(3); const p2 = mk(1);
  const q = (s, v) => p1.query(s, v); const readQ = (s, v) => p2.query(s, v);
  try {
    await q(require('./triage-ledger').DDL);
    await q(require('./draft-cleanup').DDL);
    await q(A.DDL); await q(A.DDL);                       // idempotent
    return await fn({ q, readQ });
  } finally {
    await p1.end(); await p2.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
  }
}

/** A mailbox with `loop` candidates and `prot` protected drafts, inventoried and manifested. */
async function seed(q, { loop = 4, prot = 3, approve = true } = {}) {
  const drafts = new Map();
  const lines = [];
  for (let i = 0; i < loop; i++) {
    const id = `d${String(i).padStart(3, '0')}`; const raw = draftRaw(i);
    drafts.set(id, { messageId: `m${i}`, threadId: `t${i}`, raw });
    await q(`INSERT INTO gmail_draft_inventory (draft_id, message_id, thread_id, mailbox, internal_at, verdict, by_recipient, by_provenance, reasons)
             VALUES ($1,$2,$3,'sales@abiozen.com',NOW(),'loop',true,true,'x')`, [id, `m${i}`, `t${i}`]);
    lines.push(`${id} m${i} ${sha(raw)} ${raw.length} 0`);
  }
  for (let i = 0; i < prot; i++) {
    const id = `p${i}`;
    drafts.set(id, { messageId: `pm${i}`, threadId: `pt${i}`, raw: draftRaw(100 + i, `Dear customer ${i}, thank you`) });
    await q(`INSERT INTO gmail_draft_inventory (draft_id, message_id, thread_id, mailbox, internal_at, verdict, by_recipient, by_provenance, reasons)
             VALUES ($1,$2,$3,'sales@abiozen.com',NOW(),$4,false,$5,'x')`, [id, `pm${i}`, `pt${i}`, i % 2 ? 'review' : 'keep', i % 2 === 1]);
  }
  lines.sort();
  const text = lines.join('\n') + '\n';
  const m = sha(text);
  await q(`INSERT INTO gmail_cleanup_manifests (manifest_sha256, mailbox, lines, candidates, total_bytes, with_attachments) VALUES ($1,'sales@abiozen.com',$2,$3,0,0)`, [m, text, lines.length]);
  if (approve) await R.recordApproval(q, { sha: m, candidates: lines.length, by: 'owner test' });
  return { drafts, manifest: m };
}

test('POSTGRES: approval is recorded once and must match the count; the manifest stays immutable', pg, async () => {
  await withDb(async ({ q }) => {
    const { manifest } = await seed(q, { approve: false });
    await assert.rejects(R.recordApproval(q, { sha: manifest, candidates: 5, by: 'x' }), /approval_mismatch/);
    assert.equal((await R.recordApproval(q, { sha: manifest, candidates: 4, by: 'owner' })).recorded, true);
    assert.equal((await R.recordApproval(q, { sha: manifest, candidates: 4, by: 'someone else' })).already, true);
    await assert.rejects(q(`UPDATE gmail_cleanup_manifests SET approved_by = 'other'`), /immutable/);
    await assert.rejects(q(`UPDATE gmail_cleanup_manifests SET lines = 'x'`), /immutable/);
  });
});

test('POSTGRES CANARY: archives, verifies, restores before deleting, deletes only the batch, protected untouched', pg, async () => {
  await withDb(async ({ q, readQ }) => {
    const { drafts, manifest } = await seed(q);
    const g = fakeGmail(drafts);
    const rep = await R.runBatch({ q, readQ, gmail: g, env: ENV, manifestSha: manifest, count: 2, batch: 'canary' });
    assert.equal(rep.stop, null, rep.stop_detail);
    assert.deepEqual(rep.deleted, ['d000', 'd001']);
    assert.ok(!drafts.has('d000') && !drafts.has('d001') && drafts.has('d002') && drafts.has('d003'));
    for (const p of ['p0', 'p1', 'p2']) assert.ok(drafts.has(p));
    assert.equal(rep.comparison.ok, true);
    assert.equal(rep.pre_delete_restore.body_identical, true);
    assert.equal(rep.pre_delete_restore.restored_copy_removed, true);
    // the restore ran BEFORE the first candidate was removed
    const order = g.calls.filter(([c]) => c === 'create' || c === 'remove').map(([c, id]) => `${c}:${id}`);
    assert.match(order[0], /^create:r/); assert.match(order[1], /^remove:r/); assert.equal(order[2], 'remove:d000');
    const arch = (await q(`SELECT draft_id, verified_at FROM gmail_draft_archive ORDER BY draft_id`)).rows;
    assert.deepEqual(arch.map((r) => r.draft_id), ['d000', 'd001']); assert.ok(arch.every((r) => r.verified_at));
    // every archived row decrypts to exactly the manifest content
    const k = A.loadKeys(ENV);
    for (const r of (await q(`SELECT * FROM gmail_draft_archive`)).rows) assert.equal(sha(A.open(r, k.keys)), r.raw_sha256);
    assert.equal((await q(`SELECT COUNT(*)::int n FROM gmail_draft_inventory WHERE deleted_at IS NOT NULL`)).rows[0].n, 2);
    // post-deletion restore of a deleted draft
    const rt = await R.restoreTest({ q, readQ, gmail: g, env: ENV, draftId: 'd000', manifestSha: manifest });
    assert.equal(rt.archived_sha_matches_manifest, true); assert.equal(rt.body_identical, true); assert.equal(rt.restored_copy_removed, true);
    // the next batch continues where the last stopped
    const rep2 = await R.runBatch({ q, readQ, gmail: g, env: ENV, manifestSha: manifest, count: 1, batch: 'b2', restoreFirst: false });
    assert.deepEqual(rep2.deleted, ['d002']);
  });
});

test('POSTGRES: a draft that changed after the manifest is skipped, NOT deleted, and the run stops', pg, async () => {
  await withDb(async ({ q, readQ }) => {
    const { drafts, manifest } = await seed(q);
    drafts.get('d001').raw = draftRaw(1, 'No reply is needed. (edited by a human)');
    const g = fakeGmail(drafts);
    const rep = await R.runBatch({ q, readQ, gmail: g, env: ENV, manifestSha: manifest, count: 3, batch: 'c' });
    assert.equal(rep.stop, 'changed_after_manifest');
    assert.deepEqual(rep.deleted, ['d000']);
    assert.ok(drafts.has('d001') && drafts.has('d002'), 'changed draft and everything after it kept');
    assert.equal((await q(`SELECT state FROM gmail_cleanup_progress WHERE draft_id = 'd001'`)).rows[0].state, 'skipped_changed');
    assert.equal((await q(`SELECT COUNT(*)::int n FROM gmail_draft_archive WHERE draft_id = 'd001'`)).rows[0].n, 0);
  });
});

test('POSTGRES: refuses an unapproved manifest, a wrong key, a held lease; authorization failure deletes nothing', pg, async () => {
  await withDb(async ({ q, readQ }) => {
    const { drafts, manifest } = await seed(q, { approve: false });
    await assert.rejects(R.runBatch({ q, readQ, gmail: fakeGmail(drafts), env: ENV, manifestSha: manifest, count: 1, batch: 'x' }), /not_approved/);
    await R.recordApproval(q, { sha: manifest, candidates: 4, by: 'o' });
    await assert.rejects(R.runBatch({ q, readQ, gmail: fakeGmail(drafts), env: {}, manifestSha: manifest, count: 1, batch: 'x' }), /archive_key/);
    const held = await R.acquireLease(q, 'other');
    await assert.rejects(R.runBatch({ q, readQ, gmail: fakeGmail(drafts), env: ENV, manifestSha: manifest, count: 1, batch: 'x' }), /lease_held/);
    await held.release();
    const g = fakeGmail(drafts, { auth: true });
    const rep = await R.runBatch({ q, readQ, gmail: g, env: ENV, manifestSha: manifest, count: 2, batch: 'x' });
    assert.equal(rep.stop, 'authorization_failed');
    assert.equal(g.calls.filter(([c]) => c === 'remove').length, 0);
    assert.equal(drafts.size, 7);
    // once the archive holds rows under one key, a different key is refused
    const rep2 = await R.runBatch({ q, readQ, gmail: fakeGmail(drafts), env: ENV, manifestSha: manifest, count: 1, batch: 'y', restoreFirst: false });
    assert.equal(rep2.stop, null);
    await assert.rejects(R.runBatch({ q, readQ, gmail: fakeGmail(drafts), env: { GMAIL_ARCHIVE_KEY: KEY2 }, manifestSha: manifest, count: 1, batch: 'z' }), /archive_key/);
  });
});

test('POSTGRES: a delete that does not take effect, or a protected draft that changes, stops the run', pg, async () => {
  await withDb(async ({ q, readQ }) => {
    const { drafts, manifest } = await seed(q);
    const rep = await R.runBatch({ q, readQ, gmail: fakeGmail(drafts, { removeIgnored: true }), env: ENV, manifestSha: manifest, count: 1, batch: 'a', restoreFirst: false });
    assert.equal(rep.stop, 'delete_not_effective');
  });
  await withDb(async ({ q, readQ }) => {
    const { drafts, manifest } = await seed(q);
    const g = fakeGmail(drafts);
    const orig = g.remove;
    g.remove = async (id) => { if (id === 'd000') drafts.get('p0').raw = draftRaw(100, 'changed'); return orig(id); };
    const rep = await R.runBatch({ q, readQ, gmail: g, env: ENV, manifestSha: manifest, count: 1, batch: 'b', restoreFirst: false });
    assert.equal(rep.stop, 'protected_changed');
  });
});

test('POSTGRES FENCING + CRASH RECONCILIATION: a lost lease cannot write; an interrupted delete is resolved by asking Gmail', pg, async () => {
  await withDb(async ({ q, readQ }) => {
    const { drafts, manifest } = await seed(q);
    const a = await R.acquireLease(q, 'A');
    await R.setState(q, manifest, 'd000', 'claimed', a.token, 'x');
    await q(`UPDATE job_leases SET expires_at = NOW() - INTERVAL '1 second'`);
    const b = await R.acquireLease(q, 'B');
    assert.ok(b.token > a.token);
    await assert.rejects(R.setState(q, manifest, 'd000', 'deleting', a.token, 'x'), /fenced_out/);
    await assert.rejects(a.renew(), /fenced_out/);
    // simulate: B archived+verified d000 and d001, wrote 'deleting', called Gmail, crashed.
    const k = A.loadKeys(ENV);
    for (const id of ['d000', 'd001']) {
      const d = drafts.get(id);
      await A.archive(q, k, { manifest, draftId: id, messageId: d.messageId, threadId: d.threadId, raw: d.raw, rawSha: sha(d.raw) });
      await A.verify(q, readQ, k, id);
      await R.setState(q, manifest, id, 'deleting', b.token, 'x');
    }
    drafts.delete('d000');                     // the delete reached Gmail for d000 only
    await b.release();
    const rep = await R.runBatch({ q, readQ, gmail: fakeGmail(drafts), env: ENV, manifestSha: manifest, count: 1, batch: 'resume', restoreFirst: false });
    assert.equal(rep.stop, null, rep.stop_detail);
    assert.deepEqual(rep.deleted, ['d001'], 'the interrupted-but-present draft is resumed first');
    const st = Object.fromEntries((await q(`SELECT draft_id, state FROM gmail_cleanup_progress`)).rows.map((r) => [r.draft_id, r.state]));
    assert.equal(st.d000, 'deleted'); assert.equal(st.d001, 'deleted');
    const acts = (await q(`SELECT action FROM gmail_cleanup_actions WHERE draft_id = 'd000'`)).rows.map((r) => r.action);
    assert.ok(acts.includes('reconciled_deleted'));
  });
});

test('POSTGRES ARCHIVE: rows cannot be deleted or altered; purge needs an owner approval AND elapsed retention', pg, async () => {
  await withDb(async ({ q, readQ }) => {
    const { drafts, manifest } = await seed(q);
    // refused on EMPTY tables too (statement-level triggers)
    await assert.rejects(q(`DELETE FROM gmail_draft_archive`), /refused/);
    await assert.rejects(q(`DELETE FROM gmail_cleanup_actions`), /append-only/);
    await assert.rejects(q(`DELETE FROM gmail_archive_purge_approvals`), /append-only/);
    const k = A.loadKeys(ENV);
    const d = drafts.get('d000');
    await A.archive(q, k, { manifest, draftId: 'd000', messageId: d.messageId, threadId: d.threadId, raw: d.raw, rawSha: sha(d.raw) });
    await A.verify(q, readQ, k, 'd000');
    await assert.rejects(q(`DELETE FROM gmail_draft_archive`), /refused/);
    await assert.rejects(q(`TRUNCATE gmail_draft_archive`), /refused/);
    await assert.rejects(q(`UPDATE gmail_draft_archive SET raw_sha256 = 'x'`), /immutable/);
    await assert.rejects(q(`UPDATE gmail_draft_archive SET purge_after = NOW() - INTERVAL '1 day'`), /immutable/);
    await assert.rejects(q(`UPDATE gmail_draft_archive SET ciphertext = NULL, purged_at = NOW()`), /purge refused/);
    await assert.rejects(q(`UPDATE gmail_draft_archive SET purged_at = NOW()`), /purge refused/);
    await assert.rejects(q(`DELETE FROM gmail_cleanup_actions`), /append-only/);
    // reaching retention without approval purges nothing; an approval before retention purges nothing
    const sw0 = await A.retentionSweep(q, { env: ENV });
    assert.equal(sw0.live, 1); assert.equal(sw0.sampled, 1); assert.equal(sw0.sample_failures, 0); assert.equal(sw0.due, 0);
    const ap = (await q(`INSERT INTO gmail_archive_purge_approvals (manifest_sha256, approved_by) VALUES ($1,'owner') RETURNING id`, [manifest])).rows[0].id;
    await assert.rejects(q(`UPDATE gmail_draft_archive SET ciphertext = NULL, tag = NULL, purged_at = NOW(), purge_approval = $1`, [ap]), /purge refused/);
    await assert.rejects(q(`DELETE FROM gmail_archive_purge_approvals`), /append-only/);
    // a row past retention: no approval → awaiting; approval → purged, record kept
    const e = drafts.get('d001');
    const s = A.seal(e.raw, k.current, { manifest, draftId: 'd001', rawSha: sha(e.raw) });
    await q(`INSERT INTO gmail_draft_archive (draft_id, manifest_sha256, message_id, raw_sha256, plain_bytes, key_fp, iv, tag, ciphertext, archived_at, purge_after)
             VALUES ('d001',$1,'m1',$2,1,$3,$4,$5,$6,NOW() - INTERVAL '91 days', NOW() - INTERVAL '1 day')`, [manifest, sha(e.raw), k.currentFp, s.iv, s.tag, s.ciphertext]);
    const dry = await A.retentionSweep(q, { env: ENV, purge: false });
    assert.equal(dry.due, 1); assert.equal(dry.purged, 0); assert.equal(dry.awaiting_approval, 1); assert.equal(dry.alerts.length, 1);
    const sw = await A.retentionSweep(q, { env: ENV });
    assert.equal(sw.purged, 1);
    const row = (await q(`SELECT ciphertext, purged_at, purge_approval FROM gmail_draft_archive WHERE draft_id = 'd001'`)).rows[0];
    assert.equal(row.ciphertext, null); assert.ok(row.purged_at); assert.equal(Number(row.purge_approval), Number(ap));
    assert.equal((await q(`SELECT COUNT(*)::int n FROM gmail_draft_archive`)).rows[0].n, 2, 'the record survives the purge');
    // a missing key is an alert, never a purge
    const nokey = await A.retentionSweep(q, { env: {} });
    assert.match(nokey.alerts[0], /archive key unusable/);
  });
});

test('POSTGRES: a candidate missing from Gmail before deletion stops the run', pg, async () => {
  await withDb(async ({ q, readQ }) => {
    const { drafts, manifest } = await seed(q);
    drafts.delete('d000');
    const rep = await R.runBatch({ q, readQ, gmail: fakeGmail(drafts), env: ENV, manifestSha: manifest, count: 1, batch: 'm' });
    assert.equal(rep.stop, 'unexpected_missing');
    assert.equal(rep.deleted.length, 0);
  });
});

test('POSTGRES: nothing is deleted without a verified archive; a draft vanishing mid-way (not by us) stops the run', pg, async () => {
  await withDb(async ({ q, readQ }) => {
    const { drafts, manifest } = await seed(q);
    const g = fakeGmail(drafts);
    const lease = await R.acquireLease(q, 'T');
    const m = await R.loadManifest(q, manifest);
    const ctx = { q, readQ, gmail: g, keys: A.loadKeys(ENV), manifest: m, lease, batch: 't' };
    await assert.rejects(R.deleteOne(ctx, m.entries[0]), /archive_not_verified/);
    assert.equal(g.calls.filter(([c]) => c === 'remove').length, 0);
    // a draft we had only CLAIMED disappears from Gmail: that was not our delete, so stop
    await R.setState(q, manifest, 'd001', 'claimed', lease.token, 't');
    await lease.release();
    drafts.delete('d001');
    const rep = await R.runBatch({ q, readQ, gmail: fakeGmail(drafts), env: ENV, manifestSha: manifest, count: 1, batch: 'v' });
    assert.equal(rep.stop, 'unexpected_missing');
    assert.equal(rep.deleted.length, 0);
  });
});
