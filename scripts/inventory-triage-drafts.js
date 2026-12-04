#!/usr/bin/env node
// READ-ONLY inventory of Gmail drafts in the sales mailbox (4 Dec 2026 triage self-loop).
//
//   railway ssh --service playbookos 'node /app/scripts/inventory-triage-drafts.js'
//
// Requests ONLY the gmail.readonly scope, so the token it holds cannot modify, delete or send
// anything — the guarantee is in the credential, not in this code choosing not to. It deletes
// nothing and writes nothing; it prints counts and a small sample (subjects truncated, no bodies).
//
// Categories:
//   self-loop        a draft addressed TO the sales mailbox itself: a reply to one of triage's own
//                    drafts. Only the 4 Dec defect produces these.
//   triage-reply     a draft to an external address carrying triage's fixed signature, written at a
//                    triage minute (:03/:18/:33/:48 ± 3). Automation, but possibly a useful first
//                    draft for a real inquiry — a human should look before any clean-up.
//   other            everything else: treated as legitimate correspondence.
//
// Exit 0 with the report; non-zero only if Gmail could not be read.

'use strict';

const { getGoogleAccessToken, SCOPES } = require('../src/lib/google-auth');
const { SALES_MAILBOX } = require('../src/lib/agents/inquiry-triage');

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users';
const TRIAGE_MINUTES = [3, 18, 33, 48];

function header(m, name) {
  const h = ((m.payload || {}).headers || []).find((x) => String(x.name).toLowerCase() === name.toLowerCase());
  return h ? h.value : '';
}

/** Pure, tested classification. */
function categorise({ to, snippet, internalDate }, mailbox) {
  const addr = String(mailbox).toLowerCase();
  if (String(to).toLowerCase().includes(addr)) return 'self-loop';
  const min = new Date(Number(internalDate)).getUTCMinutes();
  const atTriageMinute = TRIAGE_MINUTES.some((t) => Math.abs(min - t) <= 3);
  const signed = /naren b\s*abiozen llc/i.test(String(snippet).replace(/\s+/g, ' '));
  return atTriageMinute && signed ? 'triage-reply' : 'other';
}

async function main() {
  const mailbox = SALES_MAILBOX();
  const tok = await getGoogleAccessToken({ subject: mailbox, scopes: [SCOPES.gmailReadonly] });
  if (!tok || !tok.access_token) { console.error(`cannot read ${mailbox}: ${(tok && tok.error) || 'no token'}`); process.exit(2); }
  const get = async (path) => {
    const r = await fetch(`${GMAIL}/${encodeURIComponent(mailbox)}${path}`, { headers: { Authorization: `Bearer ${tok.access_token}` } });
    if (!r.ok) throw new Error(`Gmail GET ${path.split('?')[0]} → ${r.status}`);
    return r.json();
  };
  const ids = [];
  let pageToken = '';
  do {
    const page = await get(`/drafts?maxResults=500${pageToken ? `&pageToken=${pageToken}` : ''}`);
    for (const d of page.drafts || []) ids.push(d.message.id);
    pageToken = page.nextPageToken || '';
  } while (pageToken);

  const counts = { 'self-loop': 0, 'triage-reply': 0, other: 0 };
  const byDay = {};
  const samples = { 'self-loop': [], 'triage-reply': [], other: [] };
  for (const id of ids) {
    const m = await get(`/messages/${id}?format=metadata&metadataHeaders=To&metadataHeaders=Subject`);
    const c = categorise({ to: header(m, 'To'), snippet: m.snippet || '', internalDate: m.internalDate }, mailbox);
    counts[c] += 1;
    const day = new Date(Number(m.internalDate)).toISOString().slice(0, 10);
    byDay[day] = byDay[day] || { 'self-loop': 0, 'triage-reply': 0, other: 0 };
    byDay[day][c] += 1;
    if (samples[c].length < 5) samples[c].push(`${new Date(Number(m.internalDate)).toISOString().slice(0, 16)}Z  ${header(m, 'Subject').slice(0, 60)}`);
  }
  console.log(JSON.stringify({ mailbox, drafts: ids.length, counts, byDay, samples, note: 'read-only; nothing was modified' }, null, 2));
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { categorise };
