// GMAIL DRAFT CLEAN-UP RUNNER: acts only on an owner-approved, immutable manifest.
//
// Per draft, in this order, each step recorded before the next begins:
//   claimed → re-fetch from Gmail; skip and STOP if its message id or raw hash differs from the
//             manifest (a draft changed after the manifest is never deleted)
//   archived → encrypted copy stored (draft-archive.js)
//   verified → read back on a different connection, decrypted, re-hashed to the manifest value
//   deleting → written BEFORE drafts.delete, so a crash between the call and its record is
//              reconciled by asking Gmail whether the draft still exists
//   deleted  → Gmail now returns 404 for it
//
// Around every batch: a snapshot of every draft in the mailbox before and after, and the content
// hash of every protected (keep/review) draft before and after. Any draft other than the batch's
// that disappears or changes stops everything.
//
// Fencing: one runner at a time, by a lease in job_leases with a monotonic token; every progress
// write presents the token and fails if the lease was lost. This is not exactly-once: Gmail's
// delete is not transactional with our database. What is guaranteed is that nothing is deleted
// without a verified archive, and a crash leaves a state that reconciliation resolves by asking Gmail.
//
// STOP conditions (the run halts and returns stop=…): a candidate missing before deletion, a
// changed candidate, an archive or verification failure, any authorization failure, a draft still
// present after delete, any non-batch draft missing or changed, or a lost lease.
'use strict';

const crypto = require('node:crypto');
const A = require('./draft-archive');
const { bodyText } = require('./draft-cleanup');

const LEASE = 'gmail-draft-cleanup';
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

class Stop extends Error { constructor(reason, detail) { super(`${reason}: ${detail}`); this.reason = reason; this.detail = detail; } }

/** Load and self-check a manifest. Returns { sha, mailbox, entries[], approved }. */
async function loadManifest(q, sha) {
  const r = await q(`SELECT * FROM gmail_cleanup_manifests WHERE manifest_sha256 = $1`, [sha]);
  if (r.rows.length !== 1) throw new Stop('manifest_missing', sha);
  const m = r.rows[0];
  if (sha256(m.lines) !== sha) throw new Stop('manifest_corrupt', 'stored lines do not hash to the manifest id');
  const entries = m.lines.split('\n').filter(Boolean).map((l) => {
    const [draftId, messageId, rawSha, size, att] = l.split(' ');
    return { draftId, messageId, rawSha, size: Number(size), att: Number(att) };
  });
  if (entries.length !== m.candidates) throw new Stop('manifest_corrupt', `${entries.length} lines vs ${m.candidates} candidates`);
  return { sha, mailbox: m.mailbox, entries, approved: !!m.approved_at, approvedBy: m.approved_by, approvedAt: m.approved_at };
}

/** Record the owner's approval once. Refuses if the checksum or count does not match. */
async function recordApproval(q, { sha, candidates, by }) {
  const m = await loadManifest(q, sha);
  if (m.entries.length !== candidates) throw new Stop('approval_mismatch', `approved ${candidates}, manifest has ${m.entries.length}`);
  if (m.approved) return { already: true, by: m.approvedBy, at: m.approvedAt };
  const u = await q(`UPDATE gmail_cleanup_manifests SET approved_at = NOW(), approved_by = $2
                      WHERE manifest_sha256 = $1 AND approved_at IS NULL`, [sha, by]);
  return { already: false, recorded: u.rowCount === 1 };
}

async function acquireLease(q, holder, minutes = 20) {
  const r = await q(`INSERT INTO job_leases (name, holder, expires_at, token)
                       VALUES ($1, $2, NOW() + ($3 || ' minutes')::interval, nextval('job_lease_tokens'))
                     ON CONFLICT (name) DO UPDATE SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at, token = EXCLUDED.token
                       WHERE job_leases.expires_at < NOW()
                     RETURNING token`, [LEASE, holder, String(minutes)]);
  if (r.rows.length !== 1) return null;
  const token = Number(r.rows[0].token);
  return {
    token,
    renew: async () => {
      const u = await q(`UPDATE job_leases SET expires_at = NOW() + ($3 || ' minutes')::interval
                          WHERE name = $1 AND token = $2::bigint AND expires_at > NOW()`, [LEASE, token, String(minutes)]);
      if (u.rowCount !== 1) throw new Stop('fenced_out', 'lease lost');
    },
    release: () => q(`DELETE FROM job_leases WHERE name = $1 AND token = $2::bigint`, [LEASE, token]).catch(() => {}),
  };
}

const LIVE = `EXISTS (SELECT 1 FROM job_leases l WHERE l.name = '${LEASE}' AND l.token = $3::bigint AND l.expires_at > NOW())`;

async function setState(q, manifest, draftId, state, token, batch) {
  const r = await q(`INSERT INTO gmail_cleanup_progress (draft_id, manifest_sha256, state, lease_token, batch)
                       SELECT $1, $2, $4, $3::bigint, $5 WHERE ${LIVE}
                     ON CONFLICT (draft_id) DO UPDATE SET state = EXCLUDED.state, lease_token = EXCLUDED.lease_token,
                       batch = EXCLUDED.batch, updated_at = NOW()
                       WHERE gmail_cleanup_progress.manifest_sha256 = EXCLUDED.manifest_sha256`,
  [draftId, manifest, token, state, batch]);
  if (r.rowCount !== 1) throw new Stop('fenced_out', `write ${state} for ${draftId}`);
}

const log = (q, manifest, draftId, token, action, detail = null) =>
  q(`INSERT INTO gmail_cleanup_actions (manifest_sha256, draft_id, lease_token, action, detail) VALUES ($1,$2,$3,$4,$5)`,
    [manifest, draftId, token, action, detail]);

async function mapLimit(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}

/** Mailbox snapshot: all draft ids, and a content hash of every protected draft. */
async function snapshot(q, gmail, mailbox) {
  const all = await gmail.listAll();
  const prot = (await q(`SELECT draft_id, verdict FROM gmail_draft_inventory WHERE mailbox = $1 AND verdict IN ('keep','review') ORDER BY draft_id`, [mailbox])).rows;
  const hashes = new Map();
  await mapLimit(prot, 8, async (p) => {
    const m = await gmail.getFull(p.draft_id);
    hashes.set(p.draft_id, m ? `${m.id}:${sha256(bodyText(m))}` : null);
  });
  return { all, hashes, protectedCount: prot.length, keep: prot.filter((p) => p.verdict === 'keep').length, review: prot.filter((p) => p.verdict === 'review').length };
}

/** Compare snapshots. Only `removed` may disappear; nothing protected may change. */
function compare(before, after, removed) {
  const rm = new Set(removed);
  const vanished = [...before.all.keys()].filter((id) => !after.all.has(id) && !rm.has(id));
  const changedIds = [...before.all.keys()].filter((id) => after.all.has(id) && after.all.get(id) !== before.all.get(id) && !rm.has(id));
  const protChanged = [...before.hashes.keys()].filter((id) => before.hashes.get(id) !== after.hashes.get(id));
  const stillPresent = removed.filter((id) => after.all.has(id));
  const added = [...after.all.keys()].filter((id) => !before.all.has(id));
  return { vanished, changedIds, protChanged, stillPresent, added, ok: !vanished.length && !changedIds.length && !protChanged.length && !stillPresent.length };
}

/** Resolve drafts a crashed run left mid-way. Asks Gmail; never assumes. */
async function reconcile(ctx) {
  const { q, gmail, manifest, lease, batch } = ctx;
  const open = (await q(`SELECT draft_id, state FROM gmail_cleanup_progress
                          WHERE manifest_sha256 = $1 AND state IN ('claimed','archived','verified','deleting')`, [manifest.sha])).rows;
  const resumed = [];
  for (const p of open) {
    const g = await gmail.getRaw(p.draft_id);
    if (!g) {
      const arch = (await q(`SELECT verified_at FROM gmail_draft_archive WHERE draft_id = $1`, [p.draft_id])).rows[0];
      if (p.state === 'deleting' && arch && arch.verified_at) {
        await setState(q, manifest.sha, p.draft_id, 'deleted', lease.token, batch);
        await q(`UPDATE gmail_draft_inventory SET deleted_at = COALESCE(deleted_at, NOW()), cleanup_batch = COALESCE(cleanup_batch, $2) WHERE draft_id = $1`, [p.draft_id, batch]);
        await log(q, manifest.sha, p.draft_id, lease.token, 'reconciled_deleted', 'absent in Gmail after an interrupted delete');
        continue;
      }
      throw new Stop('unexpected_missing', `${p.draft_id} absent in Gmail while in state ${p.state}`);
    }
    resumed.push(p.draft_id);
    await log(q, manifest.sha, p.draft_id, lease.token, 'reconciled_resume', `state ${p.state}, still in Gmail`);
  }
  return resumed;
}

/** Re-fetch, re-check and archive one draft (claimed → verified). Throws Stop on anything unexpected. */
async function archiveOne(ctx, e) {
  const { q, readQ, gmail, keys, manifest, lease, batch } = ctx;
  await lease.renew();
  await setState(q, manifest.sha, e.draftId, 'claimed', lease.token, batch);
  const g = await gmail.getRaw(e.draftId);
  if (!g) throw new Stop('unexpected_missing', `${e.draftId} not in Gmail before deletion`);
  const gotSha = sha256(g.raw);
  if (g.messageId !== e.messageId || gotSha !== e.rawSha) {
    await setState(q, manifest.sha, e.draftId, 'skipped_changed', lease.token, batch);
    await log(q, manifest.sha, e.draftId, lease.token, 'skipped_changed', `message ${g.messageId} sha ${gotSha.slice(0, 12)} vs manifest ${e.messageId} ${e.rawSha.slice(0, 12)}`);
    throw new Stop('changed_after_manifest', e.draftId);
  }
  await log(q, manifest.sha, e.draftId, lease.token, 'refetched', `sha ${gotSha.slice(0, 12)} matches manifest`);
  try {
    await A.archive(q, keys, { manifest: manifest.sha, draftId: e.draftId, messageId: g.messageId, threadId: g.threadId, raw: g.raw, rawSha: e.rawSha });
  } catch (err) { throw new Stop('archive_failed', `${e.draftId}: ${err.message}`); }
  await setState(q, manifest.sha, e.draftId, 'archived', lease.token, batch);
  try { await A.verify(q, readQ, keys, e.draftId); } catch (err) { throw new Stop('archive_verify_failed', `${e.draftId}: ${err.message}`); }
  await setState(q, manifest.sha, e.draftId, 'verified', lease.token, batch);
  await q(`UPDATE gmail_draft_inventory SET archived_at = COALESCE(archived_at, NOW()) WHERE draft_id = $1`, [e.draftId]);
  await log(q, manifest.sha, e.draftId, lease.token, 'archive_verified');
}

/** Delete one draft whose archive is verified. Throws Stop on anything unexpected. */
async function deleteOne(ctx, e) {
  const { q, gmail, manifest, lease, batch } = ctx;
  await lease.renew();
  const arch = (await q(`SELECT verified_at, raw_sha256 FROM gmail_draft_archive WHERE draft_id = $1 AND manifest_sha256 = $2`, [e.draftId, manifest.sha])).rows[0];
  if (!arch || !arch.verified_at || arch.raw_sha256 !== e.rawSha) throw new Stop('archive_not_verified', e.draftId);
  await setState(q, manifest.sha, e.draftId, 'deleting', lease.token, batch);
  await gmail.remove(e.draftId);
  if (await gmail.getRaw(e.draftId)) throw new Stop('delete_not_effective', `${e.draftId} still present after delete`);
  await setState(q, manifest.sha, e.draftId, 'deleted', lease.token, batch);
  await q(`UPDATE gmail_draft_inventory SET deleted_at = NOW(), cleanup_batch = $2 WHERE draft_id = $1`, [e.draftId, batch]);
  await log(q, manifest.sha, e.draftId, lease.token, 'deleted', 'Gmail returns 404');
}

/**
 * Run one batch of at most `count` drafts from an APPROVED manifest.
 * deps: { q, readQ, gmail, env, holder, log }
 */
async function runBatch({ q, readQ, gmail, env = process.env, manifestSha, count, batch, holder = 'cleanup-runner', restoreFirst = true, note = () => {} }) {
  const report = { batch, manifest: manifestSha, requested: count, deleted: [], stop: null, before: null, after: null, comparison: null };
  if (!Number.isInteger(count) || count < 1) throw new Stop('bad_count', String(count));
  const manifest = await loadManifest(q, manifestSha);
  if (!manifest.approved) throw new Stop('not_approved', manifestSha);
  let keys;
  try { keys = A.loadKeys(env); await A.assertKeyConsistent(q, keys); } catch (err) { throw new Stop('archive_key', err.message); }
  report.key_fp = keys.currentFp;
  const lease = await acquireLease(q, holder);
  if (!lease) throw new Stop('lease_held', 'another clean-up run holds the lease');
  report.lease_token = lease.token;
  const ctx = { q, readQ, gmail, keys, manifest, lease, batch };
  try {
    const resumed = await reconcile(ctx);
    note(`reconciled; ${resumed.length} to resume`);
    const done = new Set((await q(`SELECT draft_id FROM gmail_cleanup_progress WHERE manifest_sha256 = $1 AND state IN ('deleted','skipped_changed')`, [manifest.sha])).rows.map((r) => r.draft_id));
    const loop = new Set((await q(`SELECT draft_id FROM gmail_draft_inventory WHERE mailbox = $1 AND verdict = 'loop' AND by_recipient AND by_provenance AND deleted_at IS NULL`, [manifest.mailbox])).rows.map((r) => r.draft_id));
    const pending = manifest.entries.filter((e) => !done.has(e.draftId));
    const disagree = pending.filter((e) => !loop.has(e.draftId));
    if (disagree.length) throw new Stop('inventory_disagrees', `${disagree.length} manifest entries are no longer classified loop by both classifiers`);
    const first = new Set(resumed);
    const targets = [...pending.filter((e) => first.has(e.draftId)), ...pending.filter((e) => !first.has(e.draftId))].slice(0, count);
    note(`snapshot before (${targets.length} targets)`);
    const before = await snapshot(q, gmail, manifest.mailbox);
    report.before = { drafts: before.all.size, protected: before.protectedCount, keep: before.keep, review: before.review,
      protected_missing: [...before.hashes.values()].filter((v) => v === null).length };
    for (const e of targets) {
      if (!before.all.has(e.draftId)) throw new Stop('unexpected_missing', `${e.draftId} not in mailbox listing`);
    }
    await log(q, manifest.sha, null, lease.token, 'batch_start', JSON.stringify({ batch, targets: targets.length, drafts: before.all.size }));
    for (const [i, e] of targets.entries()) {
      await archiveOne(ctx, e);
      if (i === 0 && restoreFirst) {
        // Recovery is proven BEFORE any candidate is deleted: restore the first archived draft
        // into the mailbox, compare it to the original, and remove the restored copy.
        note('pre-deletion restore test');
        const rt = await restoreTest({ q, readQ, gmail, env, draftId: e.draftId, manifestSha: manifest.sha });
        report.pre_delete_restore = rt;
        if (!rt.archived_sha_matches_manifest || !rt.body_identical || !rt.key_headers_identical || !rt.restored_copy_removed) {
          throw new Stop('restore_failed', JSON.stringify({ sha: rt.archived_sha_matches_manifest, body: rt.body_identical, headers: rt.key_headers_identical, removed: rt.restored_copy_removed }));
        }
      }
      await deleteOne(ctx, e);
      report.deleted.push(e.draftId);
      note(`deleted ${report.deleted.length}/${targets.length}`);
    }
    note('snapshot after');
    const after = await snapshot(q, gmail, manifest.mailbox);
    report.after = { drafts: after.all.size };
    report.comparison = compare(before, after, report.deleted);
    if (!report.comparison.ok) throw new Stop('protected_changed', JSON.stringify({ vanished: report.comparison.vanished.length, changed: report.comparison.changedIds.length, protected: report.comparison.protChanged.length, still: report.comparison.stillPresent.length }));
    await log(q, manifest.sha, null, lease.token, 'batch_done', JSON.stringify({ deleted: report.deleted.length }));
  } catch (err) {
    report.stop = err instanceof Stop ? err.reason : 'error';
    report.stop_detail = err instanceof Stop ? err.detail : String(err.message);
    if (err && err.name === 'CleanupAuthError') report.stop = 'authorization_failed';
    await log(q, manifest.sha, null, lease.token, 'STOP', `${report.stop}: ${report.stop_detail}`).catch(() => {});
  } finally {
    await lease.release();
  }
  return report;
}

/** Minimal RFC 822 split: header map (lowercased, unfolded) and body bytes. */
function parseRaw(raw) {
  const s = Buffer.from(raw).toString('latin1');
  const cut = s.search(/\r?\n\r?\n/);
  const head = cut < 0 ? s : s.slice(0, cut);
  const body = cut < 0 ? '' : s.slice(cut).replace(/^\r?\n\r?\n/, '');
  const headers = new Map();
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const i = line.indexOf(':'); if (i < 1) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    headers.set(k, [...(headers.get(k) || []), line.slice(i + 1).trim()]);
  }
  return { headers, body };
}

/**
 * Restore test: recreate a deleted draft from its archive, compare it to the original, then remove
 * the restored copy (it holds content the owner approved for removal). Reports every difference.
 */
async function restoreTest({ q, readQ, gmail, env = process.env, draftId, manifestSha }) {
  const keys = A.loadKeys(env);
  const row = (await readQ(`SELECT * FROM gmail_draft_archive WHERE draft_id = $1 AND manifest_sha256 = $2`, [draftId, manifestSha])).rows[0];
  if (!row) throw new Stop('restore_missing', draftId);
  const orig = A.open(row, keys.keys);
  const created = await gmail.create({ raw: orig, threadId: row.thread_id });
  const back = await gmail.getRaw(created.draftId);
  if (!back) throw new Stop('restore_failed', 'restored draft not readable');
  const o = parseRaw(orig); const b = parseRaw(back.raw);
  const names = new Set([...o.headers.keys(), ...b.headers.keys()]);
  const headerDiffs = [...names].filter((k) => JSON.stringify(o.headers.get(k) || null) !== JSON.stringify(b.headers.get(k) || null))
    .map((k) => ({ header: k, original: o.headers.has(k), restored: b.headers.has(k) }));
  const res = {
    archived_sha_matches_manifest: sha256(orig) === row.raw_sha256,
    restored_raw_identical: sha256(back.raw) === row.raw_sha256,
    body_identical: o.body.replace(/\r\n/g, '\n').trimEnd() === b.body.replace(/\r\n/g, '\n').trimEnd(),
    key_headers_identical: ['subject', 'from', 'to', 'in-reply-to', 'references', 'message-id', 'content-type']
      .every((k) => JSON.stringify(o.headers.get(k) || null) === JSON.stringify(b.headers.get(k) || null)),
    header_diffs: headerDiffs,
    original: { draft_id: draftId, message_id: row.message_id, thread_id: row.thread_id },
    restored: { draft_id: created.draftId, message_id: created.messageId, thread_id: created.threadId },
    same_thread: !!row.thread_id && created.threadId === row.thread_id,
  };
  await log(q, manifestSha, draftId, null, 'restore_test', JSON.stringify({ restored: created.draftId, same_thread: res.same_thread, body_identical: res.body_identical }));
  await gmail.remove(created.draftId);
  res.restored_copy_removed = !(await gmail.getRaw(created.draftId));
  await log(q, manifestSha, draftId, null, 'restore_test_copy_removed', `${created.draftId} removed=${res.restored_copy_removed}`);
  return res;
}

module.exports = { LEASE, Stop, loadManifest, recordApproval, acquireLease, setState, snapshot, compare, reconcile, archiveOne, deleteOne, runBatch, restoreTest, parseRaw };
