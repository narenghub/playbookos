#!/usr/bin/env node
// Re-prepare buyer replies whose approval can no longer be released.
//
//   node /app/scripts/reprepare-buyer-replies.js <approvalId|inquiryId>...          # report only
//   node /app/scripts/reprepare-buyer-replies.js <approvalId|inquiryId>... --apply  # create new PENDING approvals
//
// Founder directive 16 Dec 2026: "Preserve the three customer replies. If approvals expire,
// prepare them for renewed approval without automatically sending anything."
//
// What it does, per approval id:
//   * still releasable (pending, or approved within the TTL, never released) → nothing; reported.
//   * otherwise (stale, expired, released but not transmitted, superseded) → with --apply, prepares
//     a NEW buyer_email approval carrying the SAME frozen letter (recipient, subject, html,
//     commercial terms, signatory) through prepareBuyerEmail(), the one governed path. The new
//     approval is PENDING: a human must decide it in the Approvals page, and releasing it is a
//     separate, explicit step. This script never decides, releases or sends.
//   * rejected → never re-prepared (a rejection is a human "no").
//
// Exit status: 0 = every id handled as reported; 1 = any id failed or was not found.

function releasable(row, ttlMinutes, now = new Date()) {
  if (row.released_at) return { ok: false, why: 'already released (one approval authorises one send)' };
  if (row.status === 'pending') return { ok: true, why: 'pending a decision' };
  if (row.status === 'approved') {
    const age = (now - new Date(row.resolved_at)) / 60000;
    if (age <= ttlMinutes) {
      const left = Math.round(ttlMinutes - age);
      return { ok: true, why: `approved, releasable for ${left} more minutes` };
    }
    return { ok: false, why: `approved ${Math.round(age)} min ago, past the ${ttlMinutes}-min limit` };
  }
  return { ok: false, why: `status ${row.status}` };
}

async function run(ids, { apply, query, APPROVAL, AGENT, log = console.log, now = new Date() }) {
  log(apply ? 'MODE apply (creates PENDING approvals only; nothing is sent)' : 'MODE report (no changes)');
  let failed = 0;
  for (const id of ids) {
    let row = (await query(
      `SELECT id, action_kind, status, resolved_at, released_at, action_payload FROM office_approvals WHERE id = $1`,
      [id])).rows[0];
    if (!row && /^[0-9a-f-]{8,}$/i.test(id)) {
      // An inquiry id (or its first 8+ characters): use that inquiry's latest buyer reply.
      row = (await query(
        `SELECT id, action_kind, status, resolved_at, released_at, action_payload FROM office_approvals
          WHERE action_kind = 'buyer_email' AND action_payload->>'inquiry_id' LIKE $1 || '%'
          ORDER BY created_at DESC LIMIT 1`, [id])).rows[0];
      if (row) log(`RESOLVED inquiry ${id} → latest buyer reply ${row.id}`);
    }
    if (!row) { log(`MISSING ${id}`); failed++; continue; }
    if (row.action_kind !== 'buyer_email') { log(`SKIP ${id}: not a buyer_email (${row.action_kind})`); failed++; continue; }
    const p = row.action_payload || {};
    const label = `${row.id} → ${p.to} (${p.buyer_company || 'no company'})`;
    if (row.status === 'rejected') { log(`KEEP-REJECTED ${label}`); continue; }
    const v = releasable(row, APPROVAL.APPROVAL_TTL_MINUTES, now);
    if (v.ok) { log(`VALID ${label}: ${v.why}`); continue; }
    if (!apply) { log(`NEEDS-RENEWAL ${label}: ${v.why}`); continue; }

    const inq = (await query(`SELECT id, status, buyer_email, buyer_company FROM inquiries WHERE id = $1`, [p.inquiry_id])).rows[0];
    if (!inq) { log(`FAIL ${label}: inquiry ${p.inquiry_id} no longer exists`); failed++; continue; }
    const c = await AGENT.buyerEmailContext();
    if (!c.ok) { log(`FAIL ${label}: no governed context (${c.reason})`); failed++; continue; }
    const prep = await APPROVAL.prepareBuyerEmail(c.ctx, {
      inquiry: inq, to: p.to, cc: p.cc, from: p.from, replyTo: p.reply_to,
      subject: p.subject, body: p.body_text, html: p.html, commercial: p.commercial,
      displayName: p.display_name,
      signatory: { id: p.signed_by_user_id, email: p.signed_by_email, name: p.signed_by_name },
      reason: `renewal of ${row.id} (${v.why}); same letter, needs a new decision`,
    });
    if (!prep.prepared) { log(`FAIL ${label}: ${prep.reason} ${prep.detail || ''}`); failed++; continue; }
    const same = prep.transportDigest === p.transport_digest;
    log(`PREPARED ${label}: new approval ${prep.approvalId} (pending). Same letter bytes: ${same ? 'yes' : 'NO — review'}`);
    if (!same) failed++;
  }
  return failed;
}

module.exports = { run, releasable };

if (require.main === module) {
  const args = process.argv.slice(2);
  const ids = args.filter(a => !a.startsWith('--'));
  if (!ids.length) { console.error('usage: reprepare-buyer-replies.js <approvalId>... [--apply]'); process.exit(1); }
  run(ids, {
    apply: args.includes('--apply'),
    query: require('../src/lib/db').query,
    APPROVAL: require('../src/lib/agents/buyer-email-approval'),
    AGENT: require('../src/lib/agents/inquiry-agent'),
  }).then(f => process.exit(f ? 1 : 0))
    .catch(e => { console.error('FAIL', e.message); process.exit(1); });
}
