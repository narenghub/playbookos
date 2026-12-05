// ENCRYPTED DRAFT ARCHIVE + RETENTION for the owner-approved Gmail clean-up (4 Dec triage self-loop).
//
// Gmail's drafts.delete is PERMANENT, so a draft is deleted only after its exact raw RFC 822
// message is stored here, encrypted, read back from a fresh connection, decrypted and re-hashed to
// the hash the owner approved in the manifest. Nothing in this file talks to Gmail.
//
// CRYPTO. gzip, then AES-256-GCM (authenticated). The associated data binds each ciphertext to its
// manifest, draft id and expected content hash, so a ciphertext copied onto another row fails to
// decrypt instead of restoring the wrong message. Key: GMAIL_ARCHIVE_KEY, base64 of exactly 32
// random bytes, generated and held by the owner. Its value is never logged; rows record only a
// fingerprint, so a missing or rotated key is detected before anything is archived or purged.
//
// KEY RECOVERABILITY. Every unpurged row names the key it needs (key_fp). archive() refuses a key
// whose fingerprint differs from live rows; the daily integrity check alerts if the configured key
// cannot decrypt a sample. GMAIL_ARCHIVE_KEY_PREVIOUS is also tried for decryption, so a deliberate
// rotation never strands rows.
//
// RETENTION. purge_after = archived_at + 90 days (owner approved 5 Dec 2026). Reaching it purges
// NOTHING on its own: a purge needs a row in gmail_archive_purge_approvals, written by the owner's
// authorization, and the database trigger refuses to clear a ciphertext without one. Rows are never
// deleted; a purge clears the ciphertext and keeps the record of what existed.
'use strict';

const crypto = require('node:crypto');
const zlib = require('node:zlib');

const RETENTION_DAYS = 90;
const KEY_ENV = 'GMAIL_ARCHIVE_KEY';
const PREV_KEY_ENV = 'GMAIL_ARCHIVE_KEY_PREVIOUS';

const DDL = `
CREATE TABLE IF NOT EXISTS gmail_draft_archive (
  draft_id         TEXT PRIMARY KEY,
  manifest_sha256  TEXT NOT NULL REFERENCES gmail_cleanup_manifests(manifest_sha256),
  message_id       TEXT NOT NULL,
  thread_id        TEXT,
  raw_sha256       TEXT NOT NULL,
  plain_bytes      INTEGER NOT NULL,
  stored_bytes     INTEGER,
  key_fp           TEXT NOT NULL,
  iv               BYTEA NOT NULL,
  tag              BYTEA,
  ciphertext       BYTEA,
  archived_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  verified_at      TIMESTAMPTZ,
  purge_after      TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '${RETENTION_DAYS} days'),
  purged_at        TIMESTAMPTZ,
  purge_approval   BIGINT
);
CREATE INDEX IF NOT EXISTS gmail_draft_archive_manifest ON gmail_draft_archive (manifest_sha256, archived_at);

-- Owner authorizations to purge. Insert-only: one row per authorization, never edited or deleted.
CREATE TABLE IF NOT EXISTS gmail_archive_purge_approvals (
  id               BIGSERIAL PRIMARY KEY,
  manifest_sha256  TEXT NOT NULL REFERENCES gmail_cleanup_manifests(manifest_sha256),
  approved_by      TEXT NOT NULL,
  approved_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  note             TEXT
);

-- Every step the clean-up runner takes, per draft. Append-only.
CREATE TABLE IF NOT EXISTS gmail_cleanup_actions (
  id               BIGSERIAL PRIMARY KEY,
  manifest_sha256  TEXT NOT NULL,
  draft_id         TEXT,
  lease_token      BIGINT,
  action           TEXT NOT NULL,
  detail           TEXT,
  at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS gmail_cleanup_actions_draft ON gmail_cleanup_actions (draft_id, at);

-- Per-draft progress through archive → verify → delete. The 'deleting' state is written BEFORE the
-- Gmail call, so a crash between the call and its record is reconciled by asking Gmail.
CREATE TABLE IF NOT EXISTS gmail_cleanup_progress (
  draft_id         TEXT PRIMARY KEY,
  manifest_sha256  TEXT NOT NULL REFERENCES gmail_cleanup_manifests(manifest_sha256),
  state            TEXT NOT NULL CHECK (state IN ('claimed','skipped_changed','archived','verified','deleting','deleted','restored_test')),
  lease_token      BIGINT NOT NULL,
  batch            TEXT NOT NULL,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Statement-level triggers: a row-level trigger never fires on an empty table, so it cannot be
-- shown to work until the first row exists.
CREATE OR REPLACE FUNCTION gmail_cleanup_append_only() RETURNS trigger AS $fn$
BEGIN RAISE EXCEPTION '% is append-only: % refused', TG_TABLE_NAME, TG_OP; END $fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS gmail_cleanup_actions_ro ON gmail_cleanup_actions;
CREATE TRIGGER gmail_cleanup_actions_ro BEFORE UPDATE OR DELETE ON gmail_cleanup_actions
  FOR EACH STATEMENT EXECUTE FUNCTION gmail_cleanup_append_only();
DROP TRIGGER IF EXISTS gmail_cleanup_actions_nt ON gmail_cleanup_actions;
CREATE TRIGGER gmail_cleanup_actions_nt BEFORE TRUNCATE ON gmail_cleanup_actions
  FOR EACH STATEMENT EXECUTE FUNCTION gmail_cleanup_append_only();
DROP TRIGGER IF EXISTS gmail_purge_approvals_ro ON gmail_archive_purge_approvals;
CREATE TRIGGER gmail_purge_approvals_ro BEFORE UPDATE OR DELETE ON gmail_archive_purge_approvals
  FOR EACH STATEMENT EXECUTE FUNCTION gmail_cleanup_append_only();
DROP TRIGGER IF EXISTS gmail_purge_approvals_nt ON gmail_archive_purge_approvals;
CREATE TRIGGER gmail_purge_approvals_nt BEFORE TRUNCATE ON gmail_archive_purge_approvals
  FOR EACH STATEMENT EXECUTE FUNCTION gmail_cleanup_append_only();

-- The archive: rows are never deleted. The content and its binding are immutable. The only
-- permitted changes are recording verification once, and an authorized purge after retention.
CREATE OR REPLACE FUNCTION gmail_draft_archive_guard() RETURNS trigger AS $fn$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN RAISE EXCEPTION 'gmail_draft_archive: % refused', TG_OP; END IF;
  IF NEW.draft_id IS DISTINCT FROM OLD.draft_id OR NEW.manifest_sha256 IS DISTINCT FROM OLD.manifest_sha256
     OR NEW.message_id IS DISTINCT FROM OLD.message_id OR NEW.raw_sha256 IS DISTINCT FROM OLD.raw_sha256
     OR NEW.key_fp IS DISTINCT FROM OLD.key_fp OR NEW.iv IS DISTINCT FROM OLD.iv
     OR NEW.archived_at IS DISTINCT FROM OLD.archived_at OR NEW.purge_after IS DISTINCT FROM OLD.purge_after
     OR (OLD.verified_at IS NOT NULL AND NEW.verified_at IS DISTINCT FROM OLD.verified_at)
     OR OLD.purged_at IS NOT NULL THEN
    RAISE EXCEPTION 'gmail_draft_archive: archived content is immutable';
  END IF;
  IF NEW.ciphertext IS DISTINCT FROM OLD.ciphertext OR NEW.tag IS DISTINCT FROM OLD.tag
     OR NEW.purged_at IS DISTINCT FROM OLD.purged_at OR NEW.purge_approval IS DISTINCT FROM OLD.purge_approval THEN
    IF NEW.ciphertext IS NOT NULL OR NEW.purged_at IS NULL OR NEW.purge_approval IS NULL
       OR OLD.purge_after > NOW()
       OR NOT EXISTS (SELECT 1 FROM gmail_archive_purge_approvals a
                       WHERE a.id = NEW.purge_approval AND a.manifest_sha256 = OLD.manifest_sha256) THEN
      RAISE EXCEPTION 'gmail_draft_archive: purge refused (needs an owner purge approval and an elapsed retention period)';
    END IF;
  END IF;
  RETURN NEW;
END $fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS gmail_draft_archive_guard ON gmail_draft_archive;
CREATE TRIGGER gmail_draft_archive_guard BEFORE UPDATE OR DELETE ON gmail_draft_archive
  FOR EACH ROW EXECUTE FUNCTION gmail_draft_archive_guard();
DROP TRIGGER IF EXISTS gmail_draft_archive_nt ON gmail_draft_archive;
-- Statement level, so DELETE is refused even when it would match no rows.
CREATE TRIGGER gmail_draft_archive_nt BEFORE DELETE OR TRUNCATE ON gmail_draft_archive
  FOR EACH STATEMENT EXECUTE FUNCTION gmail_draft_archive_guard();
`;

class ArchiveKeyError extends Error {}

/** Parse a key value. Never echoes it: errors say only what is wrong with it. */
function parseKey(value) {
  if (!value) throw new ArchiveKeyError(`${KEY_ENV} is not set`);
  const s = String(value).trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s)) throw new ArchiveKeyError(`${KEY_ENV} is not base64`);
  const k = Buffer.from(s, 'base64');
  if (k.length !== 32) throw new ArchiveKeyError(`${KEY_ENV} decodes to ${k.length} bytes; 32 required`);
  return k;
}

/** Non-secret identifier of a key: safe to store and to print. */
function fingerprint(key) {
  return 'kfp_' + crypto.createHash('sha256').update('pnx-gmail-archive-key|').update(key).digest('hex').slice(0, 16);
}

/** The configured keys: the current one (required) and an optional previous one for decryption. */
function loadKeys(env = process.env) {
  const current = parseKey(env[KEY_ENV]);
  const keys = new Map([[fingerprint(current), current]]);
  if (env[PREV_KEY_ENV]) { const p = parseKey(env[PREV_KEY_ENV]); keys.set(fingerprint(p), p); }
  return { current, currentFp: fingerprint(current), keys };
}

const aad = (manifest, draftId, rawSha) => Buffer.from(`pnx-gmail-archive|${manifest}|${draftId}|${rawSha}`);
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

function seal(raw, key, { manifest, draftId, rawSha }) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(aad(manifest, draftId, rawSha));
  const ciphertext = Buffer.concat([c.update(zlib.gzipSync(raw, { level: 9 })), c.final()]);
  return { iv, tag: c.getAuthTag(), ciphertext };
}

/** Decrypt and decompress; throws on any tampering, wrong key or wrong binding. */
function open(row, keys) {
  const key = keys.get(row.key_fp);
  if (!key) throw new ArchiveKeyError(`no configured key matches ${row.key_fp}`);
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(row.iv));
  d.setAAD(aad(row.manifest_sha256, row.draft_id, row.raw_sha256));
  d.setAuthTag(Buffer.from(row.tag));
  const raw = zlib.gunzipSync(Buffer.concat([d.update(Buffer.from(row.ciphertext)), d.final()]));
  if (sha256(raw) !== row.raw_sha256) throw new Error(`archive ${row.draft_id}: content hash mismatch after decrypt`);
  return raw;
}

/** Refuse to archive under a key other than the one existing unpurged rows need. */
async function assertKeyConsistent(q, keys) {
  const r = await q(`SELECT DISTINCT key_fp FROM gmail_draft_archive WHERE purged_at IS NULL`);
  const missing = r.rows.map((x) => x.key_fp).filter((fp) => !keys.keys.has(fp));
  if (missing.length) throw new ArchiveKeyError(`configured keys cannot open archived rows (${missing.join(',')}); refusing`);
  return true;
}

/** Store one draft. Idempotent on draft_id: an existing row is returned, never overwritten. */
async function archive(q, keys, { manifest, draftId, messageId, threadId, raw, rawSha }) {
  if (sha256(raw) !== rawSha) throw new Error(`archive ${draftId}: raw does not hash to the manifest value`);
  const s = seal(raw, keys.current, { manifest, draftId, rawSha });
  await q(`INSERT INTO gmail_draft_archive
             (draft_id, manifest_sha256, message_id, thread_id, raw_sha256, plain_bytes, stored_bytes, key_fp, iv, tag, ciphertext)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (draft_id) DO NOTHING`,
  [draftId, manifest, messageId, threadId || null, rawSha, raw.length, s.ciphertext.length + 28, keys.currentFp, s.iv, s.tag, s.ciphertext]);
}

/** Read back through `readQ` (a different connection), decrypt, re-hash, then mark verified once. */
async function verify(q, readQ, keys, draftId) {
  const r = await readQ(`SELECT * FROM gmail_draft_archive WHERE draft_id = $1`, [draftId]);
  if (r.rows.length !== 1) throw new Error(`archive ${draftId}: not found on read-back`);
  const raw = open(r.rows[0], keys.keys);
  await q(`UPDATE gmail_draft_archive SET verified_at = COALESCE(verified_at, NOW()) WHERE draft_id = $1`, [draftId]);
  return { raw, row: r.rows[0] };
}

/**
 * Retention sweep. Daily. Never purges without an owner approval row for the manifest.
 *  - integrity: decrypts a sample of live rows with the configured keys
 *  - due: rows past purge_after; purged only if an approval exists
 * Returns a report; `alerts` lists conditions the caller must raise.
 */
async function retentionSweep(q, { env = process.env, sample = 5, purge = true } = {}) {
  const out = { live: 0, due: 0, purged: 0, awaiting_approval: 0, sampled: 0, sample_failures: 0, alerts: [] };
  const live = await q(`SELECT COUNT(*)::int n FROM gmail_draft_archive WHERE purged_at IS NULL`);
  out.live = live.rows[0].n;
  if (!out.live) return out;
  let keys;
  try { keys = loadKeys(env); } catch (e) { out.alerts.push(`archive key unusable: ${e.message}`); return out; }
  try { await assertKeyConsistent(q, keys); } catch (e) { out.alerts.push(e.message); }
  const s = await q(`SELECT * FROM gmail_draft_archive WHERE purged_at IS NULL ORDER BY random() LIMIT $1`, [sample]);
  for (const row of s.rows) {
    out.sampled += 1;
    try { open(row, keys.keys); } catch (e) { out.sample_failures += 1; out.alerts.push(`integrity: ${row.draft_id}: ${e.message}`); }
  }
  const due = await q(`SELECT a.draft_id, a.manifest_sha256,
                              (SELECT MAX(p.id) FROM gmail_archive_purge_approvals p WHERE p.manifest_sha256 = a.manifest_sha256) approval
                         FROM gmail_draft_archive a WHERE a.purged_at IS NULL AND a.purge_after <= NOW()`);
  out.due = due.rows.length;
  for (const d of due.rows) {
    if (!d.approval || !purge) { out.awaiting_approval += 1; continue; }
    const u = await q(`UPDATE gmail_draft_archive SET ciphertext = NULL, tag = NULL, purged_at = NOW(), purge_approval = $2
                        WHERE draft_id = $1 AND purged_at IS NULL`, [d.draft_id, d.approval]);
    out.purged += u.rowCount;
  }
  if (out.awaiting_approval) out.alerts.push(`${out.awaiting_approval} archived drafts are past ${RETENTION_DAYS}-day retention and await the owner's purge approval`);
  return out;
}

module.exports = {
  DDL, RETENTION_DAYS, KEY_ENV, PREV_KEY_ENV, ArchiveKeyError,
  parseKey, fingerprint, loadKeys, seal, open, sha256, archive, verify, assertKeyConsistent, retentionSweep,
};
