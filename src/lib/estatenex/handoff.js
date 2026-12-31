// ── ESTATENEX → PLAYNEXA ONE HANDOFF: VERIFIED INQUIRY → APPROVAL-GATED DRAFT ──
//
// Founder directive, 31 Dec 2026. When an approved manual import produces a credible live
// opportunity, EstateNex has already opened one assigned `confirm_live_opportunity` task
// (discovery.openObservationTasks). This module hands that task to the PlayNexa One operating
// workflow through infrastructure that already exists, and nothing new:
//
//   approval_queue (agent-core.js)   one PENDING item per task: the evidence, the approved contact
//                                    channel, and an information-request DRAFT. Its id is derived
//                                    from the task id, so a replayed import cannot queue it twice.
//   POST /api/agent/approvals/:id/decide   an administrator approves or rejects. Approval creates
//                                    a daily_tasks row for the assignee and SENDS NOTHING; that
//                                    route has no transport. The person sends by hand and records
//                                    it in the EstateNex outreach log, under the contact-access gate.
//
// What this never does: send, offer, bid, sign, pay or close. Those stay behind the EstateNex deal
// approvals (founder-only) and the shared email gate. The draft asks for information only, is checked
// by the EstateNex wording rules (compliance.lintDraft), and goes only to the role the public source
// record names: the listing broker / asset manager, or the sale officer and the plaintiff's attorney.
// No homeowner or defendant is ever an addressee.
'use strict';

const compliance = require('./compliance');
const discovery = require('./discovery');

const AGENT = 'estatenex-acquisition';
const ACTION = 'estatenex_inquiry_draft';
const GATES = [
  'draft only: nothing is sent by the system; approval creates a task for a person',
  'the person records the contact in the EstateNex outreach log (contact-access gate applies)',
  'no offer, bid, contract, deposit, payment or closing without the EstateNex deal approvals (founder)',
  'judicial sales are cash only; no bid without title review, occupancy check and founder approval',
  'no homeowner or defendant contact',
];
const handoffId = (taskId) => `estatenex-inquiry-${Number(taskId)}`;

// The evidence and the contact channel come from the SAME live record liveStatus judged credible.
async function evidenceFor(q, propertyId, channel) {
  if (channel === 'judicial_sale') {
    const a = (await q(`SELECT a.scheduled_for::date::text AS sale_date, a.auction_status, a.sale_authority, a.case_number, a.sale_reference AS sheriff_number,
                               a.opening_bid, a.plaintiff_attorney, a.attorney_phone, a.sale_location, r.id AS record_id, r.last_seen_run_id AS run_id,
                               r.source_url,
                               COALESCE((r.current_payload->>'observed_on')::date, r.last_seen_at::date)::text AS observed_on, p.normalized_address
                          FROM estatenex_auctions a JOIN estatenex_source_records r ON r.id = a.source_record_id JOIN estatenex_properties p ON p.id = a.property_id
                         WHERE a.property_id = $1 ORDER BY a.updated_at DESC, a.id DESC LIMIT 1`, [propertyId])).rows[0];
    if (!a) return null;
    return {
      address: a.normalized_address,
      evidence: { channel, source_url: a.source_url, observed_on: a.observed_on, source_record_id: Number(a.record_id), run_id: a.run_id == null ? null : Number(a.run_id),
        sale_date: a.sale_date, sale_status: a.auction_status, case_number: a.case_number, sheriff_number: a.sheriff_number,
        opening_bid: a.opening_bid == null ? null : Number(a.opening_bid), opening_bid_note: a.opening_bid == null ? 'not posted' : 'as posted; unverified' },
      contact: { role: 'sale officer / plaintiff attorney', sale_authority: a.sale_authority, name: a.plaintiff_attorney || null, phone: a.attorney_phone || null, location: a.sale_location || null },
    };
  }
  if (channel === 'listing') {
    const l = (await q(`SELECT l.listing_status, l.asking_price, l.contact_name, l.contact_phone, l.listing_url, l.listing_type, r.id AS record_id, r.last_seen_run_id AS run_id,
                               COALESCE((r.current_payload->>'observed_on')::date, r.last_seen_at::date)::text AS observed_on, p.normalized_address
                          FROM estatenex_listings l JOIN estatenex_source_records r ON r.id = l.source_record_id JOIN estatenex_properties p ON p.id = l.property_id
                         WHERE l.property_id = $1 ORDER BY l.updated_at DESC, l.id DESC LIMIT 1`, [propertyId])).rows[0];
    if (!l) return null;
    return {
      address: l.normalized_address,
      evidence: { channel, source_url: l.listing_url, observed_on: l.observed_on, source_record_id: Number(l.record_id), run_id: l.run_id == null ? null : Number(l.run_id),
        listing_status: l.listing_status, listing_type: l.listing_type, asking_price: l.asking_price == null ? null : Number(l.asking_price) },
      contact: { role: 'listing broker / asset manager', name: l.contact_name || null, phone: l.contact_phone || null },
    };
  }
  return null;
}

function draftFor(e) {
  const greet = e.contact.name ? `Hello ${e.contact.name},` : 'Hello,';
  if (e.evidence.channel === 'judicial_sale') {
    return `${greet}\n\nWe are reviewing the sheriff's sale scheduled for ${e.evidence.sale_date} for ${e.address}`
      + `${e.evidence.sheriff_number ? ` (Sheriff # ${e.evidence.sheriff_number})` : ''}. Could you confirm whether the sale is still scheduled, `
      + 'and the opening bid and terms of sale once they are set?\n\nThis is a request for information only.\n\nThank you.';
  }
  return `${greet}\n\nWe are reviewing the listing for ${e.address}. Could you confirm that it is still available, `
    + 'and the current price, terms and any investor eligibility date?\n\nThis is a request for information only.\n\nThank you.';
}

// Queue one approval item per task. Re-checks credibility at hand-off time; idempotent by id.
async function queueInquiryHandoffs(q, { tasks, today, priority = 'MEDIUM', draftFn = draftFor }) {
  const queued = []; const already = []; const skipped = [];
  const live = await discovery.liveStatus(q, tasks.map((t) => t.property_id), { today });
  for (const t of tasks) {
    const s = live.get(Number(t.property_id));
    if (!s || !s.credible) { skipped.push({ task_id: t.task_id, reasons: (s && s.reasons) || ['not checked'] }); continue; }
    const e = await evidenceFor(q, t.property_id, s.channel);
    if (!e) { skipped.push({ task_id: t.task_id, reasons: ['no live record to cite'] }); continue; }
    if (!e.contact.name && !e.contact.phone && !e.contact.sale_authority) { skipped.push({ task_id: t.task_id, reasons: ['no approved contact channel on the record'] }); continue; }
    const draft = draftFn(e);
    const lint = compliance.lintDraft(draft, { kind: 'other' });
    if (!lint.ok) { skipped.push({ task_id: t.task_id, reasons: lint.issues.map((i) => `${i.code}: ${i.match || i.why}`) }); continue; }
    const payload = {
      task: `EstateNex: confirm ${s.channel === 'judicial_sale' ? `the ${e.evidence.sale_date} sale` : 'the listing'} at ${e.address} (information only)`,
      rationale: `Credible live ${s.channel.replace('_', ' ')} observed ${e.evidence.observed_on} (${e.evidence.source_url}). Approve to assign a person to send the draft below by hand; nothing is sent automatically.`,
      estatenex_task_id: Number(t.task_id), property_id: Number(t.property_id), evidence: e.evidence, contact: e.contact,
      draft, draft_lint: { ok: true, rules_version: compliance.RULES_VERSION }, gates: GATES, never_auto_send: true,
    };
    const row = (await q(`INSERT INTO approval_queue (id, agent_name, action_type, action_payload, requested_for_user_id, status, priority, created_at)
                          VALUES ($1,$2,$3,$4,$5,'pending',$6,NOW()) ON CONFLICT (id) DO NOTHING RETURNING id`,
    [handoffId(t.task_id), AGENT, ACTION, JSON.stringify(payload), t.assigned_to || null, priority])).rows[0];
    if (row) queued.push({ approval_id: row.id, task_id: Number(t.task_id), channel: s.channel }); else already.push(handoffId(t.task_id));
  }
  return { queued, already_queued: already, skipped };
}

module.exports = { AGENT, ACTION, GATES, handoffId, evidenceFor, draftFor, queueInquiryHandoffs };
