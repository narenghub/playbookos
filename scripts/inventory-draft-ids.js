#!/usr/bin/env node
// EXACT inventory of every draft in the sales mailbox, by id, into gmail_draft_inventory.
//
//   railway ssh --service playbookos 'node /app/scripts/inventory-draft-ids.js'
//
// Gmail access is gmail.readonly: the token cannot modify, delete or send anything. The only write
// is the inventory table (verdict per draft; see src/lib/agents/draft-cleanup.js). Safe to re-run:
// verdicts refresh, clean-up columns are never touched.
//
// Prints counts by verdict, the classifier-agreement matrix, and the drafts the classifiers
// disagree on (subject truncated), which are the ones a human must look at.
// Exit 0 done · 1 Gmail or database error · 2 cannot authenticate.
'use strict';

const { getGoogleAccessToken, SCOPES } = require('../src/lib/google-auth');
const { SALES_MAILBOX } = require('../src/lib/agents/inquiry-triage');
const { record } = require('../src/lib/agents/draft-cleanup');

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users';

async function main() {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: false, max: 4 });
  const q = (sql, p) => pool.query(sql, p);
  const exists = (await q(`SELECT to_regclass('public.gmail_draft_inventory') t`)).rows[0].t;
  if (!exists) { console.error('gmail_draft_inventory missing: run scripts/migrate.js first'); process.exit(1); }

  const mailbox = SALES_MAILBOX();
  const tok = await getGoogleAccessToken({ subject: mailbox, scopes: [SCOPES.gmailReadonly] });
  if (!tok || !tok.access_token) { console.error(`cannot read ${mailbox}: ${(tok && tok.error) || 'no token'}`); process.exit(2); }
  const get = async (path, tries = 4) => {
    for (let i = 0; ; i++) {
      const r = await fetch(`${GMAIL}/${encodeURIComponent(mailbox)}${path}`, { headers: { Authorization: `Bearer ${tok.access_token}` } });
      if (r.ok) return r.json();
      if ((r.status === 429 || r.status >= 500) && i < tries) { await new Promise((s) => setTimeout(s, 1000 * 2 ** i)); continue; }
      throw new Error(`Gmail GET ${path.split('?')[0]} → ${r.status}`);
    }
  };

  const drafts = [];
  let pageToken = '';
  do {
    const page = await get(`/drafts?maxResults=500${pageToken ? `&pageToken=${pageToken}` : ''}`);
    for (const d of page.drafts || []) drafts.push({ draftId: d.id, messageId: d.message.id });
    pageToken = page.nextPageToken || '';
  } while (pageToken);

  const counts = { loop: 0, review: 0, keep: 0 };
  const matrix = { 'A+B': 0, 'A only': 0, 'B only': 0, neither: 0 };
  const disagreements = [];
  let done = 0;
  const CONC = 8;
  for (let i = 0; i < drafts.length; i += CONC) {
    await Promise.all(drafts.slice(i, i + CONC).map(async (d) => {
      const m = await get(`/messages/${d.messageId}?format=metadata&metadataHeaders=To&metadataHeaders=Subject`);
      const c = await record(q, { draftId: d.draftId, message: m, mailbox });
      counts[c.verdict] += 1;
      matrix[c.by_recipient && c.by_provenance ? 'A+B' : c.by_recipient ? 'A only' : c.by_provenance ? 'B only' : 'neither'] += 1;
      if (c.verdict === 'review' && disagreements.length < 40) disagreements.push(`${d.draftId}  ${c.reasons}  ${c.subject_80.slice(0, 50)}`);
      done += 1;
    }));
    if (done % 2000 < CONC) console.error(`  ${done}/${drafts.length}`);
  }
  const db = (await q(`SELECT verdict, count(*)::int n FROM gmail_draft_inventory WHERE mailbox = $1 GROUP BY 1 ORDER BY 1`, [mailbox])).rows;
  console.log(JSON.stringify({ mailbox, drafts: drafts.length, counts, matrix, in_table: db, disagreements, note: 'Gmail read-only; nothing was modified or deleted' }, null, 2));
  await pool.end();
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
