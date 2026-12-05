#!/usr/bin/env node
// FREEZE an immutable clean-up manifest from the current inventory. Gmail: READ-ONLY.
//
//   railway ssh --service playbookos 'node /app/scripts/draft-cleanup-manifest.js'
//
// For every draft whose inventory verdict is 'loop', fetches the full raw RFC 822 message
// (format=raw) and records: draft id, message id, sha256 of the raw bytes, size, attachment count.
// The sorted lines are the manifest; its sha256 is the checksum the owner approves. The manifest
// is stored once in gmail_cleanup_manifests (INSERT only; the table has no UPDATE path) and the
// deletion step will act ONLY on manifest lines whose re-fetched content still has the same hash.
//
// Nothing is deleted or modified in Gmail. Exit 0 manifest written · 1 error · 2 auth.
'use strict';

const crypto = require('node:crypto');
const { getGoogleAccessToken, SCOPES } = require('../src/lib/google-auth');
const { SALES_MAILBOX } = require('../src/lib/agents/inquiry-triage');

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users';
async function main() {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: false, max: 4 });
  const q = (s, p) => pool.query(s, p);
  if (!(await q(`SELECT to_regclass('public.gmail_cleanup_manifests') t`)).rows[0].t) {
    console.error('gmail_cleanup_manifests missing: run scripts/migrate.js first'); process.exit(1);
  }
  const mailbox = SALES_MAILBOX();
  const rows = (await q(`SELECT draft_id, message_id FROM gmail_draft_inventory
                          WHERE mailbox = $1 AND verdict = 'loop' AND deleted_at IS NULL ORDER BY draft_id`, [mailbox])).rows;
  const tok = await getGoogleAccessToken({ subject: mailbox, scopes: [SCOPES.gmailReadonly] });
  if (!tok || !tok.access_token) { console.error('cannot authenticate'); process.exit(2); }
  const get = async (path, tries = 4) => {
    for (let i = 0; ; i++) {
      const r = await fetch(`${GMAIL}/${encodeURIComponent(mailbox)}${path}`, { headers: { Authorization: `Bearer ${tok.access_token}` } });
      if (r.ok) return r.json();
      if (r.status === 404) return null;
      if ((r.status === 429 || r.status >= 500) && i < tries) { await new Promise((s) => setTimeout(s, 1000 * 2 ** i)); continue; }
      throw new Error(`Gmail ${r.status}`);
    }
  };
  const lines = [];
  let bytes = 0, withAtt = 0, missing = 0, done = 0;
  const CONC = 8;
  for (let i = 0; i < rows.length; i += CONC) {
    await Promise.all(rows.slice(i, i + CONC).map(async (r) => {
      const m = await get(`/messages/${r.message_id}?format=raw`);
      if (!m) { missing += 1; return; }
      const raw = Buffer.from(m.raw, 'base64url');
      const att = (raw.toString('latin1').match(/^Content-Disposition:\s*attachment/gim) || []).length;
      if (att) withAtt += 1;
      bytes += raw.length;
      lines.push(`${r.draft_id} ${r.message_id} ${crypto.createHash('sha256').update(raw).digest('hex')} ${raw.length} ${att}`);
      done += 1;
    }));
    if (done % 2000 < CONC) console.error(`  ${done}/${rows.length}`);
  }
  lines.sort();
  const text = lines.join('\n') + '\n';
  const sha = crypto.createHash('sha256').update(text).digest('hex');
  await q(`INSERT INTO gmail_cleanup_manifests (manifest_sha256, mailbox, lines, candidates, total_bytes, with_attachments)
           VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (manifest_sha256) DO NOTHING`,
  [sha, mailbox, text, lines.length, bytes, withAtt]);
  console.log(JSON.stringify({ mailbox, manifest_sha256: sha, candidates: lines.length, missing_since_inventory: missing,
    total_raw_bytes: bytes, total_raw_mb: +(bytes / 1048576).toFixed(1), with_attachments: withAtt,
    note: 'Gmail read-only. Nothing deleted. Approve by checksum.' }, null, 2));
  await pool.end();
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
