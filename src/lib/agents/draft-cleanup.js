// GMAIL DRAFT CLEAN-UP — INVENTORY AND CLASSIFICATION (4 Dec 2026 triage self-loop).
//
// The inquiry-triage loop drafted replies to its own drafts in the sales mailbox, ~24 per 15
// minutes, until the fix at ~21:00 UTC on 4 Dec. This module decides which drafts are the loop's
// and records every draft's verdict, by exact id, in gmail_draft_inventory. It deletes nothing:
// deletion is a separate, owner-approved step, and Gmail's drafts.delete is PERMANENT (it does not
// move to Trash), so the inventory and an archive must exist before any batch runs.
//
// TWO INDEPENDENT CLASSIFIERS. A draft is a clean-up candidate only when both agree.
//
//   A  RECIPIENT     addressed to the sales mailbox itself. This is the original inventory rule.
//   B  PROVENANCE    built without looking at the recipient: written at a triage cron minute
//                    (:03/:18/:33/:48 ±3), subject is a reply ("Re:"), carries triage's fixed
//                    signature, and dated before the fix.
//
//   A && B  → 'loop'      clean-up candidate
//   A xor B → 'review'    the classifiers disagree: a human decides, nothing is cleaned
//   neither → 'keep'      legitimate correspondence
'use strict';

const TRIAGE_MINUTES = [3, 18, 33, 48];
/** The model's whole answer when triage asked it to reply to its own draft. Exact, whole body. */
const NO_REPLY = /^\s*no reply is needed\.?\s*$/i;
/** The deploy that stopped the loop. A draft after this cannot be the loop's. */
const FIX_AT_MS = Date.parse('2026-12-04T21:00:00Z');

const DDL = `
CREATE TABLE IF NOT EXISTS gmail_draft_inventory (
  draft_id       TEXT PRIMARY KEY,
  message_id     TEXT NOT NULL,
  thread_id      TEXT,
  mailbox        TEXT NOT NULL,
  internal_at    TIMESTAMPTZ NOT NULL,
  verdict        TEXT NOT NULL CHECK (verdict IN ('loop', 'review', 'keep')),
  by_recipient   BOOLEAN NOT NULL,
  by_provenance  BOOLEAN NOT NULL,
  reasons        TEXT NOT NULL,
  subject_80     TEXT,
  inventoried_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- filled only by the approved clean-up step, never by the inventory
  archived_at    TIMESTAMPTZ,
  cleanup_batch  TEXT,
  deleted_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS gmail_draft_inventory_verdict ON gmail_draft_inventory (verdict, internal_at);
-- What each draft actually says, as classification evidence (v4): a hash of the full body and its
-- first 80 characters. Added in place; nullable, so rows from earlier runs stay valid.
ALTER TABLE gmail_draft_inventory ADD COLUMN IF NOT EXISTS body_sha256 TEXT;
ALTER TABLE gmail_draft_inventory ADD COLUMN IF NOT EXISTS body_80 TEXT;

-- IMMUTABLE MANIFESTS. One row per frozen candidate list; the owner approves a manifest by its
-- sha256. The trigger forbids DELETE and any change except recording the approval once, so the
-- list that was approved is provably the list that is acted on.
CREATE TABLE IF NOT EXISTS gmail_cleanup_manifests (
  manifest_sha256  TEXT PRIMARY KEY,
  mailbox          TEXT NOT NULL,
  lines            TEXT NOT NULL,
  candidates       INTEGER NOT NULL,
  total_bytes      BIGINT NOT NULL,
  with_attachments INTEGER NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_at      TIMESTAMPTZ,
  approved_by      TEXT
);
CREATE OR REPLACE FUNCTION gmail_cleanup_manifests_immutable() RETURNS trigger AS $fn$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN RAISE EXCEPTION 'gmail_cleanup_manifests is immutable: % refused', TG_OP; END IF;
  IF NEW.manifest_sha256 IS DISTINCT FROM OLD.manifest_sha256 OR NEW.lines IS DISTINCT FROM OLD.lines
     OR NEW.mailbox IS DISTINCT FROM OLD.mailbox OR NEW.candidates IS DISTINCT FROM OLD.candidates
     OR NEW.total_bytes IS DISTINCT FROM OLD.total_bytes OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR (OLD.approved_at IS NOT NULL AND (NEW.approved_at IS DISTINCT FROM OLD.approved_at OR NEW.approved_by IS DISTINCT FROM OLD.approved_by)) THEN
    RAISE EXCEPTION 'gmail_cleanup_manifests is immutable: only a first approval may be recorded';
  END IF;
  RETURN NEW;
END $fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS gmail_cleanup_manifests_immutable ON gmail_cleanup_manifests;
CREATE TRIGGER gmail_cleanup_manifests_immutable BEFORE UPDATE OR DELETE ON gmail_cleanup_manifests
  FOR EACH ROW EXECUTE FUNCTION gmail_cleanup_manifests_immutable();
-- Row triggers never fire on TRUNCATE.
DROP TRIGGER IF EXISTS gmail_cleanup_manifests_no_truncate ON gmail_cleanup_manifests;
CREATE TRIGGER gmail_cleanup_manifests_no_truncate BEFORE TRUNCATE ON gmail_cleanup_manifests
  FOR EACH STATEMENT EXECUTE FUNCTION gmail_cleanup_manifests_immutable();
`;

function header(m, name) {
  const h = ((m.payload || {}).headers || []).find((x) => String(x.name).toLowerCase() === name.toLowerCase());
  return h ? h.value : '';
}

function byRecipient(to, mailbox) {
  return String(to).toLowerCase().includes(String(mailbox).toLowerCase());
}

/** Decoded text of a format=full message: every text/plain part, else the snippet. */
function bodyText(m) {
  const out = [];
  const walk = (part) => {
    if (!part) return;
    if (/^text\/plain/i.test(part.mimeType || '') && part.body && part.body.data) {
      out.push(Buffer.from(String(part.body.data).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    }
    (part.parts || []).forEach(walk);
  };
  walk(m.payload);
  return out.length ? out.join('\n') : String(m.snippet || '');
}

/** Classifier B. Never reads the recipient. Returns { match, reasons[] } for the record.
 *  The signature is the END of a triage draft, so it must be read from the body: Gmail's snippet
 *  is only the first ~200 characters. (The first production run read the snippet and matched
 *  nothing, which sent every draft to 'review' instead of cleaning anything.) */
function byProvenance({ subject, snippet, internalDate }) {
  const at = Number(internalDate);
  const min = new Date(at).getUTCMinutes();
  const checks = {
    cron_minute: TRIAGE_MINUTES.some((t) => Math.abs(min - t) <= 3),
    reply_subject: /^\s*re:/i.test(String(subject)),
    // Triage produced exactly two kinds of body: a signed reply, or, when asked to reply to its own
    // draft, the model's one-line "No reply is needed." (found by reading the loop drafts, 5 Dec).
    triage_output: /naren b\s*\/?\s*abiozen llc/i.test(String(snippet).replace(/\s+/g, ' '))
      || NO_REPLY.test(String(snippet)),
    before_fix: at < FIX_AT_MS,
  };
  const failed = Object.keys(checks).filter((k) => !checks[k]);
  return { match: failed.length === 0, reasons: failed.length ? failed.map((k) => `not:${k}`) : ['all_provenance_checks'] };
}

function classify(m, mailbox) {
  const to = header(m, 'To');
  const subject = header(m, 'Subject');
  const a = byRecipient(to, mailbox);
  const body = bodyText(m);
  const b = byProvenance({ subject, snippet: body, internalDate: m.internalDate });
  const verdict = a && b.match ? 'loop' : (a || b.match ? 'review' : 'keep');
  return {
    verdict, by_recipient: a, by_provenance: b.match,
    reasons: [a ? 'to:self' : 'to:other', ...b.reasons].join(','),
    subject_80: subject.slice(0, 80),
    body_80: body.replace(/\s+/g, ' ').trim().slice(0, 80),
    body_sha256: require('node:crypto').createHash('sha256').update(body).digest('hex'),
  };
}

/** Upsert one draft's verdict. Re-running the inventory refreshes verdicts but never touches the
 *  clean-up columns, so a re-run cannot erase what a batch did. */
async function record(q, { draftId, message, mailbox }) {
  const c = classify(message, mailbox);
  await q(
    `INSERT INTO gmail_draft_inventory
       (draft_id, message_id, thread_id, mailbox, internal_at, verdict, by_recipient, by_provenance, reasons, subject_80, body_80, body_sha256)
     VALUES ($1, $2, $3, $4, to_timestamp($5 / 1000.0), $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (draft_id) DO UPDATE SET
       verdict = EXCLUDED.verdict, by_recipient = EXCLUDED.by_recipient,
       by_provenance = EXCLUDED.by_provenance, reasons = EXCLUDED.reasons,
       subject_80 = EXCLUDED.subject_80, body_80 = EXCLUDED.body_80,
       body_sha256 = EXCLUDED.body_sha256, inventoried_at = NOW()`,
    [draftId, message.id, message.threadId || null, mailbox, Number(message.internalDate),
      c.verdict, c.by_recipient, c.by_provenance, c.reasons, c.subject_80, c.body_80, c.body_sha256]);
  return c;
}

module.exports = { DDL, NO_REPLY, classify, bodyText, byRecipient, byProvenance, record, FIX_AT_MS, TRIAGE_MINUTES };
