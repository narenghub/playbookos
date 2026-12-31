'use strict';
// ── ESTATENEX OPERATIONS (Final End-to-End Development Authorization, 14 Dec 2026) ─────────────────
//
// B1.1 judicial-sale acquisition · B2 partner engagement · B3 research submission and review ·
// B5 renovation · B6 investment ledger · B7 resale, closing and profit reconciliation.
//
// The database (operations-schema.js) enforces the graphs, the second-person approvals and append-only
// records. This module adds the evidence and money rules that need context: the right document for the
// right property, a bid within the underwriting, an expense within the approved budget, a sale closed on
// its closing statement. Nothing here bids, pays, signs or sends: it records what authorised people did.

const S = require('./operations-schema');
const deals = require('./deals');
const { underwrite } = require('./underwriting');

class OpError extends Error { constructor(message, status = 409) { super(message); this.status = status; } }
const isCents = (v) => Number.isSafeInteger(v) && v > 0;
const needCents = (v, name) => { if (!isCents(v)) throw new OpError(`${name} must be positive integer cents`, 400); return v; };
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
const needDate = (v, name) => { if (!isDate(v)) throw new OpError(`${name} must be YYYY-MM-DD`, 400); return v; };
const one = async (q, sql, p) => (await q(sql, p)).rows[0];
function refusal(e) {
  if (e && (e.code === '23514' || e.code === 'P0001')) return new OpError(String(e.message), 409);
  if (e && e.code === '23505') return new OpError('a live record of this kind already exists', 409);
  return e;
}
const guard = async (fn) => { try { return await fn(); } catch (e) { throw refusal(e); } };

/** The document must exist, be on this property and be of one of the kinds. */
async function docOn(q, docId, propertyId, kinds, what) {
  if (!Number.isSafeInteger(docId)) throw new OpError(`${what} needs an evidence document (${kinds.join(' or ')})`, 400);
  const d = await one(q, `SELECT id, property_id, kind FROM estatenex_evidence_documents WHERE id = $1`, [docId]);
  if (!d || Number(d.property_id) !== Number(propertyId)) throw new OpError(`the evidence document for ${what} is not on this property`, 409);
  if (!kinds.includes(d.kind)) throw new OpError(`${what} needs a ${kinds.join(' or ')} document, not ${d.kind}`, 409);
  return d;
}

// ══ B1.1 JUDICIAL SALE ═══════════════════════════════════════════════════════
async function planAuction(q, dealId, { maxBidCents, depositRequiredCents, by }) {
  needCents(maxBidCents, 'max_bid_cents');
  const d = await one(q, `SELECT * FROM estatenex_deals WHERE id = $1 FOR UPDATE`, [dealId]);
  if (!d) throw new OpError('deal not found', 404);
  if (d.stage !== 'compliance_review') throw new OpError(`a judicial-sale bid is planned at compliance review, not ${d.stage}`);
  const auction = await one(q, `SELECT id, auction_status, scheduled_for FROM estatenex_auctions WHERE property_id = $1 ORDER BY updated_at DESC LIMIT 1`, [d.property_id]);
  if (!auction) throw new OpError('the property has no judicial sale on record');
  if (!['scheduled', 'postponed'].includes(auction.auction_status)) throw new OpError(`the sale is ${auction.auction_status}; nothing to bid on`);
  const review = await one(q, `SELECT counsel_ref FROM estatenex_compliance_reviews WHERE deal_id = $1 AND deal_version = $2 AND result = 'pass' ORDER BY id DESC LIMIT 1`, [dealId, d.version]);
  if (!review || !review.counsel_ref) throw new OpError('a judicial-sale bid needs a passing compliance review with counsel\'s reference');
  const uw = await deals.latestUnderwriting(q, d.property_id);
  if (!uw || uw.status === 'blocked') throw new OpError('a saved underwriting is required');
  if (!uw.result.inputs || uw.result.inputs.acquisition !== 'judicial') throw new OpError('the latest underwriting is not on the judicial-sale basis; underwrite it as a sheriff sale');
  const ceiling = uw.result.ceilings && uw.result.ceilings.recommended_ceiling_cents;
  if (ceiling == null) throw new OpError('the latest underwriting has no recommended ceiling (policy or capital)');
  if (maxBidCents > ceiling) throw new OpError(`the maximum bid ($${maxBidCents / 100}) is above the recommended ceiling ($${ceiling / 100})`);
  if (depositRequiredCents != null && !(Number.isSafeInteger(depositRequiredCents) && depositRequiredCents >= 0)) throw new OpError('deposit_required_cents must be integer cents', 400);
  return guard(async () => (await q(`INSERT INTO estatenex_auction_acquisitions (deal_id, property_id, auction_id, sale_date, underwriting_id, max_bid_cents, deposit_required_cents, prepared_by)
      VALUES ($1,$2,$3,($4::timestamptz AT TIME ZONE 'America/Chicago')::date,$5,$6,$7,$8) RETURNING *`,
  [dealId, d.property_id, auction.id, auction.scheduled_for, uw.id, maxBidCents, depositRequiredCents ?? null, by])).rows[0]);
}
async function auctionRow(q, id) {
  const a = await one(q, `SELECT * FROM estatenex_auction_acquisitions WHERE id = $1 FOR UPDATE`, [id]);
  if (!a) throw new OpError('auction acquisition not found', 404);
  return a;
}
async function approveBid(q, id, { by }) {
  await auctionRow(q, id);
  return guard(async () => (await q(`UPDATE estatenex_auction_acquisitions SET status = 'bid_approved', bid_approved_by = $2, bid_approved_at = NOW() WHERE id = $1 RETURNING *`, [id, by])).rows[0]);
}
async function recordBidSubmitted(q, id, { bidCents, by }) {
  needCents(bidCents, 'bid_cents');
  await auctionRow(q, id);
  return guard(async () => (await q(`UPDATE estatenex_auction_acquisitions SET status = 'bid_submitted', submitted_bid_cents = $2, submitted_by = $3, submitted_at = NOW() WHERE id = $1 RETURNING *`,
    [id, bidCents, by])).rows[0]);
}
async function recordAuctionOutcome(q, id, { outcome, winningBidCents, note }) {
  if (!['won', 'lost', 'cancelled'].includes(outcome)) throw new OpError('outcome must be won, lost or cancelled', 400);
  if (outcome === 'won') needCents(winningBidCents, 'winning_bid_cents');
  await auctionRow(q, id);
  return guard(async () => (await q(`UPDATE estatenex_auction_acquisitions SET status = $2, winning_bid_cents = COALESCE($3, winning_bid_cents), outcome_note = COALESCE($4, outcome_note) WHERE id = $1 RETURNING *`,
    [id, outcome, outcome === 'won' ? winningBidCents : null, note ? String(note).slice(0, 1000) : null])).rows[0]);
}
async function recordDeposit(q, id, { documentId, amountCents, occurredOn, by }) {
  const a = await auctionRow(q, id);
  needCents(amountCents, 'amount_cents'); needDate(occurredOn, 'occurred_on');
  await docOn(q, documentId, a.property_id, ['receipt', 'escrow_receipt', 'bid_receipt'], 'the auction deposit');
  const row = await guard(async () => (await q(`UPDATE estatenex_auction_acquisitions SET status = 'deposit_paid', deposit_document_id = $2 WHERE id = $1 RETURNING *`, [id, documentId])).rows[0]);
  await recordEntry(q, { propertyId: a.property_id, dealId: a.deal_id, category: 'auction_deposit', amountCents, occurredOn,
    description: `Judicial-sale deposit (auction acquisition #${id})`, evidenceDocumentId: documentId, by });
  return row;
}
async function recordConfirmation(q, id, { documentId, confirmedOn }) {
  const a = await auctionRow(q, id);
  needDate(confirmedOn, 'confirmed_on');
  await docOn(q, documentId, a.property_id, ['court_order', 'sale_certificate'], 'the confirmation of sale');
  return guard(async () => (await q(`UPDATE estatenex_auction_acquisitions SET status = 'confirmed', confirmation_document_id = $2, confirmed_on = $3 WHERE id = $1 RETURNING *`,
    [id, documentId, confirmedOn])).rows[0]);
}
async function recordAuctionDeed(q, id, { documentId }) {
  const a = await auctionRow(q, id);
  await docOn(q, documentId, a.property_id, ['recorded_deed'], 'the sheriff\'s deed');
  return guard(async () => (await q(`UPDATE estatenex_auction_acquisitions SET status = 'deed_received', deed_document_id = $2 WHERE id = $1 RETURNING *`, [id, documentId])).rows[0]);
}

// ══ B2 PARTNER ENGAGEMENT ════════════════════════════════════════════════════
async function proposeAssignment(q, { partnerId, dealId, holdingId, role, scope, feeTerms, by }) {
  const p = await one(q, `SELECT id, status, category FROM estatenex_partners WHERE id = $1`, [partnerId]);
  if (!p) throw new OpError('partner not found', 404);
  if (!['approved', 'engaged'].includes(p.status)) throw new OpError(`the partner is ${p.status}; only an approved partner is proposed for work`);
  if (!role || !scope) throw new OpError('role and scope are required', 400);
  return guard(async () => (await q(`INSERT INTO estatenex_deal_partner_assignments (partner_id, deal_id, holding_id, role, scope, fee_terms, proposed_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [partnerId, dealId || null, holdingId || null, String(role).slice(0, 200), String(scope).slice(0, 2000), feeTerms || null, by])).rows[0]);
}
async function decideAssignment(q, id, { decision, by, note }) {
  if (!['approved', 'rejected'].includes(decision)) throw new OpError('decision must be approved or rejected', 400);
  const a = await one(q, `SELECT * FROM estatenex_deal_partner_assignments WHERE id = $1 FOR UPDATE`, [id]);
  if (!a) throw new OpError('assignment not found', 404);
  if (a.status !== 'proposed') throw new OpError(`assignment is ${a.status}`);
  return guard(async () => (await q(`UPDATE estatenex_deal_partner_assignments SET status = $2, approved_by = CASE WHEN $2 = 'approved' THEN $3 ELSE NULL END,
      approved_at = CASE WHEN $2 = 'approved' THEN NOW() ELSE NULL END, note = COALESCE($4, note), updated_at = NOW() WHERE id = $1 RETURNING *`,
  [id, decision, by, note || null])).rows[0]);
}
async function setAssignmentStatus(q, id, { status }) {
  const order = { approved: ['engaged', 'released'], engaged: ['released'] };
  const a = await one(q, `SELECT * FROM estatenex_deal_partner_assignments WHERE id = $1 FOR UPDATE`, [id]);
  if (!a) throw new OpError('assignment not found', 404);
  if (!(order[a.status] || []).includes(status)) throw new OpError(`${a.status} → ${status} is not permitted`);
  return (await q(`UPDATE estatenex_deal_partner_assignments SET status = $2, updated_at = NOW() WHERE id = $1 RETURNING *`, [id, status])).rows[0];
}

// ══ B3 RESEARCH SUBMISSION AND INDEPENDENT REVIEW ═════════════════════════════
async function submitTask(q, taskId, { evidenceDocumentId, note, by, assignedOnly }) {
  const t = await one(q, `SELECT * FROM estatenex_research_tasks WHERE id = $1 FOR UPDATE`, [taskId]);
  if (!t || (assignedOnly && String(t.assigned_to) !== String(by))) throw new OpError('task not found', 404);
  if (['done', 'cancelled'].includes(t.status)) throw new OpError(`task is ${t.status}`);
  if (t.review_status === 'submitted') throw new OpError('already submitted and waiting for review');
  if (t.task_type === 'negotiation_seller_response') throw new OpError('a seller response is a record, not a task');
  if (t.task_type.startsWith(deals.MILESTONE_PREFIX)) {
    const kind = t.task_type.slice(deals.MILESTONE_PREFIX.length);
    await docOn(q, evidenceDocumentId, t.property_id, deals.MILESTONES[kind].evidence, deals.MILESTONES[kind].label);
  } else if (evidenceDocumentId != null) {
    await docOn(q, evidenceDocumentId, t.property_id, S.DOC_KINDS, 'the submission');
  } else if (!note || String(note).trim().length < 10) {
    throw new OpError('a submission needs an evidence document or a finding of at least 10 characters', 400);
  }
  return guard(async () => (await q(`UPDATE estatenex_research_tasks SET status = 'in_progress', review_status = 'submitted', submitted_by = $2, submitted_at = NOW(),
      submission_note = $3, evidence_document_id = $4, reviewed_by = NULL, reviewed_at = NULL, review_note = NULL WHERE id = $1 RETURNING *`,
  [taskId, by, note ? String(note).slice(0, 2000) : null, evidenceDocumentId ?? null])).rows[0]);
}
async function reviewTask(q, taskId, { decision, note, by }) {
  if (!['approve', 'return'].includes(decision)) throw new OpError('decision must be approve or return', 400);
  const t = await one(q, `SELECT * FROM estatenex_research_tasks WHERE id = $1 FOR UPDATE`, [taskId]);
  if (!t) throw new OpError('task not found', 404);
  if (t.review_status !== 'submitted') throw new OpError('nothing is waiting for review on this task');
  if (String(t.submitted_by) === String(by)) throw new OpError('nobody reviews their own submission', 403);
  if (decision === 'return' && (!note || String(note).trim().length < 5)) throw new OpError('say what to fix when returning a submission', 400);
  const done = decision === 'approve';
  const outcome = done ? (t.evidence_document_id ? `evidence document #${t.evidence_document_id}` : '') + (t.submission_note ? (t.evidence_document_id ? ' — ' : '') + t.submission_note : '') : null;
  return guard(async () => (await q(`UPDATE estatenex_research_tasks SET review_status = $2, reviewed_by = $3, reviewed_at = NOW(), review_note = $4,
      status = CASE WHEN $5 THEN 'done' ELSE 'open' END, completed_at = CASE WHEN $5 THEN NOW() ELSE NULL END,
      outcome_note = CASE WHEN $5 THEN $6 ELSE outcome_note END WHERE id = $1 RETURNING *`,
  [taskId, done ? 'approved' : 'returned', by, note ? String(note).slice(0, 1000) : null, done, outcome ? outcome.slice(0, 2000) : null])).rows[0]);
}
// `mine` is the ACTIVE queue: open tasks whose property is still a credible live opportunity, not overdue
// and not blocked (discovery.partitionQueue). Everything else is in `parked`, grouped with its reasons.
// Nothing is deleted or marked done; a parked task returns only through discovery.revalidateTask.
async function workQueue(q, { userId, admin, today = null }) {
  const discovery = require('./discovery');
  const day = today || new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const open = (await q(`SELECT t.id, t.property_id, t.deal_id, t.task_type, t.title, t.status, t.due_on, t.review_status, t.review_note, p.normalized_address
                           FROM estatenex_research_tasks t JOIN estatenex_properties p ON p.id = t.property_id
                          WHERE t.assigned_to = $1 AND t.status IN ('open','in_progress','blocked') ORDER BY t.due_on NULLS LAST, t.id`, [userId])).rows;
  const live = await discovery.liveStatus(q, open.map((t) => t.property_id), { today: day });
  const { active: mine, parked } = discovery.partitionQueue(open, live, { today: day });
  const review = admin ? (await q(`SELECT t.id, t.property_id, t.deal_id, t.task_type, t.title, t.submitted_by, t.submitted_at, t.submission_note, t.evidence_document_id,
                                          u.name AS submitted_name, p.normalized_address
                                     FROM estatenex_research_tasks t JOIN estatenex_properties p ON p.id = t.property_id LEFT JOIN users u ON u.id = t.submitted_by
                                    WHERE t.review_status = 'submitted' ORDER BY t.submitted_at`)).rows : [];
  return { as_of: day, mine, parked, open_total: open.length, review };
}
async function researchMetrics(q) {
  const people = (await q(`SELECT t.assigned_to AS user_id, u.name,
        COUNT(*) FILTER (WHERE t.status IN ('open','in_progress','blocked'))::int AS open,
        COUNT(*) FILTER (WHERE t.review_status = 'submitted')::int AS awaiting_review,
        COUNT(*) FILTER (WHERE t.status = 'done' AND t.completed_at > NOW() - INTERVAL '1 day')::int AS done_today,
        COUNT(*) FILTER (WHERE t.status = 'done' AND t.completed_at > NOW() - INTERVAL '7 days')::int AS done_7d,
        COUNT(*) FILTER (WHERE t.review_status = 'returned')::int AS returned,
        COUNT(*) FILTER (WHERE t.status IN ('open','in_progress') AND t.due_on < (NOW() AT TIME ZONE 'America/Chicago')::date)::int AS overdue
      FROM estatenex_research_tasks t LEFT JOIN users u ON u.id = t.assigned_to GROUP BY t.assigned_to, u.name ORDER BY u.name`)).rows;
  const qualification = (await q(`SELECT
        (SELECT COUNT(DISTINCT property_id)::int FROM estatenex_offer_analyses WHERE engine_version LIKE 'underwriting.%') AS underwritten,
        (SELECT COUNT(DISTINCT property_id)::int FROM estatenex_offer_analyses WHERE engine_version LIKE 'underwriting.%' AND (result->'ceilings'->>'recommended_ceiling_cents') IS NOT NULL) AS with_ceiling,
        (SELECT COUNT(*)::int FROM estatenex_deals WHERE stage NOT IN ('closed','archived','rejected','declined','expired','cancelled','withdrawn')) AS open_deals,
        (SELECT COUNT(*)::int FROM estatenex_ownership_verifications WHERE result = 'verified') AS owners_verified`)).rows[0];
  return { people, qualification };
}

// ══ B5 RENOVATION ════════════════════════════════════════════════════════════
async function holdingRow(q, id) {
  const h = await one(q, `SELECT * FROM estatenex_property_holdings WHERE id = $1`, [id]);
  if (!h) throw new OpError('holding not found', 404);
  return h;
}
const LINE_RE = /^[a-z][a-z0-9_]*$/;
function checkLine(l) {
  if (!l || !LINE_RE.test(String(l.category || ''))) throw new OpError('each line needs a category like kitchen or roof', 400);
  if (!l.description) throw new OpError('each line needs a description', 400);
  if (!(Number.isSafeInteger(l.budget_cents) && l.budget_cents >= 0)) throw new OpError('each line needs budget_cents', 400);
}
async function createProject(q, { holdingId, scopeId, lines, by }) {
  const h = await holdingRow(q, holdingId);
  if (h.disposed_on) throw new OpError('the property has been sold');
  if (!Array.isArray(lines) || !lines.length) throw new OpError('a project needs at least one budget line', 400);
  lines.forEach(checkLine);
  const p = await guard(async () => (await q(`INSERT INTO estatenex_renovation_projects (holding_id, property_id, scope_id, prepared_by) VALUES ($1,$2,$3,$4) RETURNING *`,
    [holdingId, h.property_id, scopeId || null, by])).rows[0]);
  for (const l of lines) await addLine(q, p.id, { ...l, by });
  return p;
}
async function addLine(q, projectId, { category, description, budget_cents: budget, partner_id: partnerId, by }) {
  checkLine({ category, description, budget_cents: budget });
  return guard(async () => (await q(`INSERT INTO estatenex_renovation_lines (project_id, category, description, budget_cents, partner_id, created_by)
      VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`, [projectId, category, String(description).slice(0, 500), budget, partnerId || null, by])).rows[0]);
}
async function projectRow(q, id) {
  const p = await one(q, `SELECT * FROM estatenex_renovation_projects WHERE id = $1 FOR UPDATE`, [id]);
  if (!p) throw new OpError('renovation project not found', 404);
  return p;
}
async function approveBudget(q, projectId, { by }) {
  const p = await projectRow(q, projectId);
  if (p.status !== 'planning') throw new OpError(`the project is ${p.status}`);
  const total = Number((await one(q, `SELECT COALESCE(SUM(budget_cents),0)::bigint AS t FROM estatenex_renovation_lines WHERE project_id = $1 AND status <> 'cancelled'`, [projectId])).t);
  return guard(async () => (await q(`UPDATE estatenex_renovation_projects SET status = 'budget_approved', approved_budget_cents = $2, budget_approved_by = $3, budget_approved_at = NOW(), updated_at = NOW()
      WHERE id = $1 RETURNING *`, [projectId, total, by])).rows[0]);
}
async function setProjectStatus(q, projectId, { status, date }) {
  const p = await projectRow(q, projectId);
  const allowed = { budget_approved: ['active', 'cancelled'], active: ['complete'], planning: ['cancelled'] };
  if (!(allowed[p.status] || []).includes(status)) throw new OpError(`${p.status} → ${status} is not permitted`);
  if (status === 'complete') {
    const ev = (await q(`SELECT kind, result FROM estatenex_renovation_events WHERE project_id = $1`, [projectId])).rows;
    const missing = [];
    if (!ev.some((e) => e.kind === 'inspection' && e.result === 'pass')) missing.push('a passed final inspection with its report');
    if (!ev.some((e) => e.kind === 'after_photo')) missing.push('after photographs');
    const pending = Number((await one(q, `SELECT COUNT(*)::int n FROM estatenex_change_orders WHERE project_id = $1 AND status = 'requested'`, [projectId])).n);
    if (pending) missing.push(`${pending} change order(s) still waiting for a decision`);
    if (missing.length) throw new OpError(`cannot complete the renovation: ${missing.join('; ')}`);
  }
  const d = date ? needDate(date, 'date') : null;
  return (await q(`UPDATE estatenex_renovation_projects SET status = $2, started_on = CASE WHEN $2 = 'active' THEN COALESCE($3::date, (NOW() AT TIME ZONE 'America/Chicago')::date) ELSE started_on END,
      completed_on = CASE WHEN $2 = 'complete' THEN COALESCE($3::date, (NOW() AT TIME ZONE 'America/Chicago')::date) ELSE completed_on END, updated_at = NOW() WHERE id = $1 RETURNING *`,
  [projectId, status, d])).rows[0];
}
const EVENT_DOCS = { inspection: ['inspection_report'], before_photo: ['photo'], after_photo: ['photo'], progress: ['photo', 'other', 'invoice'],
  material: ['invoice', 'receipt'], milestone: S.DOC_KINDS, note: S.DOC_KINDS };
async function recordRenovationEvent(q, projectId, { kind, title, result, evidenceDocumentId, lineId, by }) {
  if (!S.RENOVATION_EVENT_KINDS.includes(kind)) throw new OpError(`kind must be one of ${S.RENOVATION_EVENT_KINDS.join(', ')}`, 400);
  const p = await projectRow(q, projectId);
  if (['cancelled', 'complete'].includes(p.status)) throw new OpError(`the project is ${p.status}`);
  if (evidenceDocumentId != null || ['inspection', 'before_photo', 'after_photo'].includes(kind)) await docOn(q, evidenceDocumentId, p.property_id, EVENT_DOCS[kind], `a ${kind.replace('_', ' ')}`);
  return guard(async () => (await q(`INSERT INTO estatenex_renovation_events (project_id, line_id, kind, title, result, evidence_document_id, recorded_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [projectId, lineId || null, kind, String(title || '').slice(0, 300), kind === 'inspection' ? result : null, evidenceDocumentId ?? null, by])).rows[0]);
}
async function requestChangeOrder(q, projectId, { lineId, newLineCategory, description, reason, amountCents, evidenceDocumentId, by }) {
  const p = await projectRow(q, projectId);
  if (!['budget_approved', 'active'].includes(p.status)) throw new OpError(`change orders apply after budget approval; the project is ${p.status}`);
  if (!Number.isSafeInteger(amountCents) || amountCents === 0) throw new OpError('amount_cents must be a non-zero integer', 400);
  if (lineId) {
    const l = await one(q, `SELECT budget_cents FROM estatenex_renovation_lines WHERE id = $1 AND project_id = $2`, [lineId, projectId]);
    if (!l) throw new OpError('that line is not in this project', 404);
    const spent = Number((await one(q, `SELECT COALESCE(SUM(CASE WHEN reverses_id IS NULL THEN amount_cents ELSE -amount_cents END),0)::bigint s FROM estatenex_ledger_entries WHERE renovation_line_id = $1`, [lineId])).s);
    if (Number(l.budget_cents) + amountCents < spent) throw new OpError(`a reduction cannot take the line below what has already been spent ($${(spent / 100).toFixed(2)})`, 409);
  } else if (!newLineCategory || !LINE_RE.test(newLineCategory)) throw new OpError('name the line, or a category for a new line', 400);
  if (evidenceDocumentId != null) await docOn(q, evidenceDocumentId, p.property_id, ['invoice', 'contractor_quote', 'inspection_report', 'photo', 'other'], 'the change order');
  return guard(async () => (await q(`INSERT INTO estatenex_change_orders (project_id, line_id, new_line_category, description, reason, amount_cents, requested_by, evidence_document_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`, [projectId, lineId || null, lineId ? null : newLineCategory, String(description || '').slice(0, 500), String(reason || ''), amountCents, by, evidenceDocumentId ?? null])).rows[0]);
}
async function decideChangeOrder(q, id, { decision, note, by }) {
  if (!['approved', 'rejected'].includes(decision)) throw new OpError('decision must be approved or rejected', 400);
  const co = await one(q, `SELECT * FROM estatenex_change_orders WHERE id = $1 FOR UPDATE`, [id]);
  if (!co) throw new OpError('change order not found', 404);
  const decided = await guard(async () => (await q(`UPDATE estatenex_change_orders SET status = $2, decided_by = $3, decided_at = NOW(), decision_note = $4 WHERE id = $1 RETURNING *`,
    [id, decision, by, note || null])).rows[0]);
  if (decision === 'approved' && co.line_id && co.amount_cents < 0) {
    const l = await one(q, `SELECT budget_cents FROM estatenex_renovation_lines WHERE id = $1 FOR UPDATE`, [co.line_id]);
    const spent = Number((await one(q, `SELECT COALESCE(SUM(CASE WHEN reverses_id IS NULL THEN amount_cents ELSE -amount_cents END),0)::bigint s FROM estatenex_ledger_entries WHERE renovation_line_id = $1`, [co.line_id])).s);
    if (Number(l.budget_cents) + Number(co.amount_cents) < spent) throw new OpError('this reduction would take the line below what has since been spent; reject it instead');
  }
  if (decision === 'approved') {
    await q(`SELECT set_config('estatenex.change_order', 'on', true)`);
    if (co.line_id) await q(`UPDATE estatenex_renovation_lines SET budget_cents = budget_cents + $2 WHERE id = $1`, [co.line_id, co.amount_cents]);
    else await q(`INSERT INTO estatenex_renovation_lines (project_id, category, description, budget_cents, created_by) VALUES ($1,$2,$3,$4,$5)`,
      [co.project_id, co.new_line_category, `Change order #${co.id}: ${co.description}`, co.amount_cents, co.requested_by]);
    await q(`SELECT set_config('estatenex.change_order', 'off', true)`);
    await q(`UPDATE estatenex_renovation_projects SET approved_budget_cents = approved_budget_cents + $2, updated_at = NOW() WHERE id = $1`, [co.project_id, co.amount_cents]);
  }
  return decided;
}
async function projectView(q, projectId) {
  const p = await one(q, `SELECT * FROM estatenex_renovation_projects WHERE id = $1`, [projectId]);
  if (!p) throw new OpError('renovation project not found', 404);
  const lines = (await q(`SELECT l.*, pa.name AS contractor_name,
        COALESCE((SELECT SUM(CASE WHEN e.reverses_id IS NULL THEN e.amount_cents ELSE -e.amount_cents END) FROM estatenex_ledger_entries e WHERE e.renovation_line_id = l.id), 0)::bigint AS actual_cents,
        COALESCE((SELECT SUM(c.amount_cents) FROM estatenex_change_orders c WHERE c.line_id = l.id AND c.status = 'approved'), 0)::bigint AS change_orders_cents
      FROM estatenex_renovation_lines l LEFT JOIN estatenex_partners pa ON pa.id = l.partner_id WHERE l.project_id = $1 ORDER BY l.id`, [projectId])).rows
    .map((l) => ({ ...l, budget_cents: Number(l.budget_cents), actual_cents: Number(l.actual_cents), change_orders_cents: Number(l.change_orders_cents),
      variance_cents: Number(l.budget_cents) - Number(l.actual_cents) }));
  const changeOrders = (await q(`SELECT * FROM estatenex_change_orders WHERE project_id = $1 ORDER BY id`, [projectId])).rows;
  const events = (await q(`SELECT * FROM estatenex_renovation_events WHERE project_id = $1 ORDER BY id`, [projectId])).rows;
  const budget = lines.filter((l) => l.status !== 'cancelled').reduce((s, l) => s + l.budget_cents, 0);
  const actual = lines.reduce((s, l) => s + l.actual_cents, 0);
  return { project: p, lines, change_orders: changeOrders, events,
    totals: { original_budget_cents: p.approved_budget_cents == null ? budget : Number(p.approved_budget_cents) - changeOrders.filter((c) => c.status === 'approved').reduce((s, c) => s + Number(c.amount_cents), 0),
      current_budget_cents: budget, actual_cents: actual, remaining_cents: budget - actual } };
}

// ══ B6 LEDGER ════════════════════════════════════════════════════════════════
const LEDGER_DOCS = ['invoice', 'receipt', 'closing_statement', 'escrow_receipt', 'bid_receipt', 'purchase_agreement', 'tax_bill', 'other'];
async function recordEntry(q, { propertyId, dealId, holdingId, category, amountCents, occurredOn, description, renovationLineId, evidenceDocumentId, by }) {
  const direction = S.LEDGER_CATEGORIES[category];
  if (!direction) throw new OpError(`category must be one of ${Object.keys(S.LEDGER_CATEGORIES).join(', ')}`, 400);
  needCents(amountCents, 'amount_cents'); needDate(occurredOn, 'occurred_on');
  if (!description || String(description).trim().length < 3) throw new OpError('description is required', 400);
  if (!dealId && !holdingId) throw new OpError('an entry belongs to a deal or a holding', 400);
  if (holdingId) { const h = await holdingRow(q, holdingId); if (Number(h.property_id) !== Number(propertyId)) throw new OpError('the holding is not this property'); }
  if (dealId) { const d = await one(q, `SELECT property_id FROM estatenex_deals WHERE id = $1`, [dealId]); if (!d || Number(d.property_id) !== Number(propertyId)) throw new OpError('the deal is not this property'); }
  await docOn(q, evidenceDocumentId, propertyId, LEDGER_DOCS, `a ${category.replace(/_/g, ' ')} entry`);
  if (category === 'renovation') {
    // BUDGET CONTROL: an expense lands on an approved line and may not take it over budget — that needs an approved change order first.
    if (!Number.isSafeInteger(renovationLineId)) throw new OpError('a renovation expense names its budget line', 400);
    const l = await one(q, `SELECT l.budget_cents, l.status AS line_status, p.status, p.holding_id FROM estatenex_renovation_lines l JOIN estatenex_renovation_projects p ON p.id = l.project_id WHERE l.id = $1 FOR UPDATE OF l`, [renovationLineId]);
    if (!l || Number(l.holding_id) !== Number(holdingId)) throw new OpError('that budget line is not on this holding\'s renovation');
    if (!['budget_approved', 'active'].includes(l.status)) throw new OpError(`renovation spending needs an approved budget; the project is ${l.status}`);
    const spent = Number((await one(q, `SELECT COALESCE(SUM(CASE WHEN reverses_id IS NULL THEN amount_cents ELSE -amount_cents END),0)::bigint s FROM estatenex_ledger_entries WHERE renovation_line_id = $1`, [renovationLineId])).s);
    if (spent + amountCents > Number(l.budget_cents)) {
      throw new OpError(`over budget: this line has $${((Number(l.budget_cents) - spent) / 100).toFixed(2)} left; an approved change order must raise it first`);
    }
  } else if (renovationLineId != null) throw new OpError('only a renovation expense names a budget line', 400);
  return guard(async () => (await q(`INSERT INTO estatenex_ledger_entries (property_id, deal_id, holding_id, category, direction, amount_cents, occurred_on, description, renovation_line_id, evidence_document_id, recorded_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
  [propertyId, dealId || null, holdingId || null, category, direction, amountCents, occurredOn, String(description).slice(0, 500), renovationLineId ?? null, evidenceDocumentId, by])).rows[0]);
}
async function reverseEntry(q, entryId, { reason, by }) {
  if (!reason || String(reason).trim().length < 10) throw new OpError('state why the entry is reversed (at least 10 characters)', 400);
  const e = await one(q, `SELECT * FROM estatenex_ledger_entries WHERE id = $1`, [entryId]);
  if (!e) throw new OpError('entry not found', 404);
  return guard(async () => (await q(`INSERT INTO estatenex_ledger_entries (property_id, deal_id, holding_id, category, direction, amount_cents, occurred_on, description, renovation_line_id, evidence_document_id, reverses_id, recorded_by)
      VALUES ($1,$2,$3,$4,$5,$6,(NOW() AT TIME ZONE 'America/Chicago')::date,$7,$8,$9,$10,$11) RETURNING *`,
  [e.property_id, e.deal_id, e.holding_id, e.category, e.direction === 'outflow' ? 'inflow' : 'outflow', e.amount_cents, `Reversal of #${e.id}: ${String(reason).slice(0, 400)}`,
    e.renovation_line_id, e.evidence_document_id, e.id, by])).rows[0]);
}

/**
 * Pure: the financial position from ledger entries. Every number is integer cents.
 *   cost        acquisition price + acquisition costs + auction deposit + renovation + financing cost + holding + selling − refunds
 *   profit      resale proceeds − cost (only meaningful once sold)
 *   loans       financing proceeds and repayments move cash but are not profit or cost
 *   peak capital the most company cash ever outstanding (outflows − inflows, running, by date)
 *   recovered   every inflow; net cash = inflows − outflows (equals profit once loans are repaid)
 */
const f0 = (x) => x;
// node-postgres returns a DATE as a Date at local midnight; text dates pass through. Either way: YYYY-MM-DD.
const isoDay = (v) => (v instanceof Date
  ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}` : String(v).slice(0, 10));
const COST = ['acquisition_price', 'acquisition_cost', 'auction_deposit', 'renovation', 'financing_cost', 'holding_cost', 'selling_cost'];
function computeFinancials(entries) {
  const by = Object.fromEntries(Object.keys(S.LEDGER_CATEGORIES).map((k) => [k, 0]));
  const signed = entries.map((e) => {
    const base = e.direction === 'outflow' ? -Number(e.amount_cents) : Number(e.amount_cents);
    const natural = S.LEDGER_CATEGORIES[e.category] === 'outflow' ? -1 : 1;
    by[e.category] += (base * natural);     // net amount in the category's own direction (a reversal subtracts)
    return { date: isoDay(e.occurred_on), id: Number(e.id), cash: base };
  });
  const cost = COST.reduce((s, k) => s + by[k], 0) - by.refund;
  // Peak capital by the END of each day: a loan funded at the closing table offsets the price paid that day.
  const days = new Map();
  for (const s of signed) days.set(s.date, (days.get(s.date) || 0) + s.cash);
  let running = 0; let peak = 0;
  for (const d of [...days.keys()].sort()) { running += days.get(d); peak = Math.max(peak, -running); }
  const inflows = signed.filter((s) => s.cash > 0).reduce((t, s) => t + s.cash, 0);
  const outflows = -signed.filter((s) => s.cash < 0).reduce((t, s) => t + s.cash, 0);
  const sold = by.resale_proceeds > 0;
  const profit = sold ? by.resale_proceeds - cost : null;
  return {
    by_category_cents: by, acquisition_cents: by.acquisition_price + by.acquisition_cost + by.auction_deposit, renovation_cents: by.renovation,
    financing_cost_cents: by.financing_cost, holding_cents: by.holding_cost, selling_cents: by.selling_cost,
    total_cost_cents: cost, loan_outstanding_cents: by.financing_proceeds - by.loan_repayment,
    peak_capital_cents: peak, cash_out_cents: outflows, cash_in_cents: inflows, net_cash_cents: inflows - outflows,
    sold, actual_profit_cents: profit, roic_bps: sold && peak > 0 ? Math.floor((profit * 10000) / peak) : null,
    capital_recovered: sold && f0(inflows - outflows) >= 0,
  };
}

/** The underwriting that justified the deal, re-run at the actual purchase price for a like-for-like projection. */
async function projectionFor(q, holding) {
  const uw = await one(q, `SELECT id, inputs, result FROM estatenex_offer_analyses WHERE property_id = $1 AND engine_version LIKE 'underwriting.%'
                           AND created_at <= COALESCE(((SELECT acquired_on FROM estatenex_property_holdings WHERE id = $2) + 1)::timestamp AT TIME ZONE 'America/Chicago', NOW())
                           ORDER BY id DESC LIMIT 1`, [holding.property_id, holding.id]);
  if (!uw) return null;
  const price = holding.acquisition_price != null ? Math.round(Number(holding.acquisition_price) * 100) : null;
  let atPrice = null;
  if (price) { try { atPrice = underwrite({ ...uw.inputs, price: { cents: price, basis: 'negotiated' } }); } catch (_) { atPrice = null; } }
  return { underwriting_id: uw.id, ceiling_cents: uw.result.ceilings ? uw.result.ceilings.recommended_ceiling_cents : null,
    projected: atPrice && atPrice.cases && atPrice.cases.base ? { conservative_profit_cents: atPrice.cases.conservative.profit_cents, base_profit_cents: atPrice.cases.base.profit_cents,
      optimistic_profit_cents: atPrice.cases.optimistic.profit_cents, renovation_cents: atPrice.assumptions.renovation_cents, resale_base_cents: uw.result.inputs.arv.base_cents } : null };
}
async function holdingFinancials(q, holdingId) {
  const h = await holdingRow(q, holdingId);
  const entries = (await q(`SELECT * FROM estatenex_ledger_entries WHERE holding_id = $1 OR (deal_id = $2 AND $2::bigint IS NOT NULL) ORDER BY occurred_on, id`, [holdingId, h.deal_id])).rows;
  const f = computeFinancials(entries);
  const proj = await projectionFor(q, h);
  const disp = await one(q, `SELECT * FROM estatenex_dispositions WHERE holding_id = $1 AND status <> 'withdrawn' ORDER BY id DESC LIMIT 1`, [holdingId]);
  const checks = [];
  if (!entries.some((e) => e.category === 'acquisition_price' && !e.reverses_id) && !entries.some((e) => e.category === 'auction_deposit')) checks.push('no acquisition price recorded in the ledger');
  if (h.acquisition_price != null) {
    const recordedPrice = f.by_category_cents.acquisition_price + f.by_category_cents.auction_deposit;
    if (recordedPrice && recordedPrice !== Math.round(Number(h.acquisition_price) * 100)) checks.push(`ledger acquisition price ($${(recordedPrice / 100).toLocaleString('en-US')}) differs from the approved price ($${Number(h.acquisition_price).toLocaleString('en-US')})`);
  }
  if (f.sold && f.loan_outstanding_cents > 0) checks.push('a loan balance is still outstanding after the sale');
  const variance = f.sold && proj && proj.projected ? { vs_base_cents: f.actual_profit_cents - proj.projected.base_profit_cents,
    vs_conservative_cents: f.actual_profit_cents - proj.projected.conservative_profit_cents,
    renovation_vs_plan_cents: f.renovation_cents - proj.projected.renovation_cents } : null;
  return { holding: h, financials: f, projection: proj, variance, disposition: disp || null, entries, reconciliation_checks: checks };
}
async function portfolio(q) {
  const hs = (await q(`SELECT h.*, p.normalized_address, e.legal_name AS entity_name FROM estatenex_property_holdings h JOIN estatenex_properties p ON p.id = h.property_id
                         LEFT JOIN estatenex_legal_entities e ON e.id = h.entity_id ORDER BY h.acquired_on DESC, h.id DESC`)).rows;
  const out = [];
  for (const h of hs) {
    const f = await holdingFinancials(q, h.id);
    const proj = await one(q, `SELECT status FROM estatenex_renovation_projects WHERE holding_id = $1 AND status <> 'cancelled'`, [h.id]);
    out.push({ id: h.id, property_id: h.property_id, address: h.normalized_address, entity: h.entity_name, acquired_on: h.acquired_on, disposed_on: h.disposed_on,
      renovation_status: proj ? proj.status : null, disposition_status: f.disposition ? f.disposition.status : null, ...f.financials,
      projected_base_profit_cents: f.projection && f.projection.projected ? f.projection.projected.base_profit_cents : null, checks: f.reconciliation_checks });
  }
  const totals = out.reduce((t, x) => ({ holdings: t.holdings + 1, active: t.active + (x.disposed_on ? 0 : 1), cash_out_cents: t.cash_out_cents + x.cash_out_cents,
    cash_in_cents: t.cash_in_cents + x.cash_in_cents, capital_deployed_cents: t.capital_deployed_cents + (x.disposed_on ? 0 : Math.max(0, -x.net_cash_cents)),
    realized_profit_cents: t.realized_profit_cents + (x.actual_profit_cents || 0) }),
  { holdings: 0, active: 0, cash_out_cents: 0, cash_in_cents: 0, capital_deployed_cents: 0, realized_profit_cents: 0 });
  return { totals, holdings: out };
}

// ══ B7 RESALE AND CLOSING ════════════════════════════════════════════════════
async function dispositionRow(q, id) {
  const d = await one(q, `SELECT * FROM estatenex_dispositions WHERE id = $1 FOR UPDATE`, [id]);
  if (!d) throw new OpError('disposition not found', 404);
  return d;
}
async function createDisposition(q, holdingId, { by }) {
  const h = await holdingRow(q, holdingId);
  if (h.disposed_on) throw new OpError('already sold');
  const reno = await one(q, `SELECT status FROM estatenex_renovation_projects WHERE holding_id = $1 AND status <> 'cancelled'`, [holdingId]);
  if (reno && reno.status !== 'complete') throw new OpError(`the renovation is ${reno.status}; complete it (final inspection, after photos) before preparing the sale`);
  return guard(async () => (await q(`INSERT INTO estatenex_dispositions (holding_id, property_id, created_by) VALUES ($1,$2,$3) RETURNING *`, [holdingId, h.property_id, by])).rows[0]);
}
async function proposeListPrice(q, id, { listPriceCents, by }) {
  needCents(listPriceCents, 'list_price_cents');
  const d = await dispositionRow(q, id);
  if (d.status !== 'preparing') throw new OpError(`the list price is set while preparing; the sale is ${d.status}`);
  return (await q(`UPDATE estatenex_dispositions SET list_price_cents = $2, list_price_prepared_by = $3, list_price_approved_by = NULL, list_price_approved_at = NULL, updated_at = NOW()
      WHERE id = $1 RETURNING *`, [id, listPriceCents, by])).rows[0];
}
async function approveListPrice(q, id, { by }) {
  const d = await dispositionRow(q, id);
  if (d.status !== 'preparing' || d.list_price_cents == null) throw new OpError('no proposed list price to approve');
  return guard(async () => (await q(`UPDATE estatenex_dispositions SET status = 'list_price_approved', list_price_approved_by = $2, list_price_approved_at = NOW(), updated_at = NOW()
      WHERE id = $1 RETURNING *`, [id, by])).rows[0]);
}
async function markListed(q, id, { brokerPartnerId, listedOn, listingDocumentId }) {
  const d = await dispositionRow(q, id);
  if (d.status !== 'list_price_approved') throw new OpError(`listing follows an approved list price; the sale is ${d.status}`);
  needDate(listedOn, 'listed_on');
  const engaged = await one(q, `SELECT 1 FROM estatenex_deal_partner_assignments a JOIN estatenex_partners p ON p.id = a.partner_id
                                 WHERE a.partner_id = $1 AND a.holding_id = $2 AND a.status IN ('approved','engaged') AND p.category = 'broker'`, [brokerPartnerId, d.holding_id]);
  if (!engaged) throw new OpError('the listing broker must be a broker with an approved engagement on this property');
  await docOn(q, listingDocumentId, d.property_id, ['listing_agreement'], 'the listing');
  return guard(async () => (await q(`UPDATE estatenex_dispositions SET status = 'listed', broker_partner_id = $2, listed_on = $3, listing_document_id = $4, updated_at = NOW() WHERE id = $1 RETURNING *`,
    [id, brokerPartnerId, listedOn, listingDocumentId])).rows[0]);
}
async function recordBuyerOffer(q, id, { buyerLabel, amountCents, earnestMoneyCents, financing, contingencies, receivedOn, by }) {
  const d = await dispositionRow(q, id);
  if (!['listed', 'under_contract'].includes(d.status)) throw new OpError(`offers are recorded on a listed property; the sale is ${d.status}`);
  needCents(amountCents, 'amount_cents'); needDate(receivedOn, 'received_on');
  if (!S.BUYER_FINANCING.includes(financing)) throw new OpError(`financing must be one of ${S.BUYER_FINANCING.join(', ')}`, 400);
  if (!buyerLabel) throw new OpError('identify the buyer (name or agent)', 400);
  return guard(async () => (await q(`INSERT INTO estatenex_buyer_offers (disposition_id, buyer_label, amount_cents, earnest_money_cents, financing, contingencies, received_on, recorded_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`, [id, String(buyerLabel).slice(0, 200), amountCents, earnestMoneyCents ?? null, financing, contingencies || null, receivedOn, by])).rows[0]);
}
async function decideBuyerOffer(q, offerId, { decision, note, by }) {
  if (!['accepted', 'rejected', 'countered'].includes(decision)) throw new OpError('decision must be accepted, rejected or countered', 400);
  const o = await one(q, `SELECT * FROM estatenex_buyer_offers WHERE id = $1 FOR UPDATE`, [offerId]);
  if (!o) throw new OpError('offer not found', 404);
  if (!['received', 'countered'].includes(o.status)) throw new OpError(`the offer is ${o.status}`);
  const d = await dispositionRow(q, o.disposition_id);
  if (decision === 'accepted' && d.status !== 'listed') throw new OpError(`another offer is already accepted (the sale is ${d.status})`);
  const row = await guard(async () => (await q(`UPDATE estatenex_buyer_offers SET status = $2, accepted_by = CASE WHEN $2 = 'accepted' THEN $3 ELSE accepted_by END,
      accepted_at = CASE WHEN $2 = 'accepted' THEN NOW() ELSE accepted_at END, note = COALESCE($4, note) WHERE id = $1 RETURNING *`, [offerId, decision, by, note || null])).rows[0]);
  if (decision === 'accepted') await q(`UPDATE estatenex_dispositions SET status = 'under_contract', updated_at = NOW() WHERE id = $1`, [d.id]);
  return row;
}
async function buyerOfferFellThrough(q, offerId, { note }) {
  const o = await one(q, `SELECT * FROM estatenex_buyer_offers WHERE id = $1 FOR UPDATE`, [offerId]);
  if (!o || o.status !== 'accepted') throw new OpError('only an accepted offer can fall through');
  if (!note || String(note).trim().length < 10) throw new OpError('say why the contract fell through', 400);
  await q(`UPDATE estatenex_buyer_offers SET status = 'fell_through', note = $2 WHERE id = $1`, [offerId, String(note).slice(0, 1000)]);
  return (await q(`UPDATE estatenex_dispositions SET status = 'listed', updated_at = NOW() WHERE id = $1 RETURNING *`, [o.disposition_id])).rows[0];
}
async function closeSale(q, id, { closingDocumentId, closedOn, grossSaleCents, sellingCostsCents, loanPayoffCents, by }) {
  const d = await dispositionRow(q, id);
  if (d.status !== 'under_contract') throw new OpError(`a sale closes from under contract; it is ${d.status}`);
  needDate(closedOn, 'closed_on'); needCents(grossSaleCents, 'gross_sale_cents');
  if (!(Number.isSafeInteger(sellingCostsCents) && sellingCostsCents >= 0)) throw new OpError('selling_costs_cents must be integer cents (0 if none)', 400);
  if (loanPayoffCents != null && !(Number.isSafeInteger(loanPayoffCents) && loanPayoffCents >= 0)) throw new OpError('loan_payoff_cents must be integer cents', 400);
  const accepted = await one(q, `SELECT amount_cents FROM estatenex_buyer_offers WHERE disposition_id = $1 AND status = 'accepted'`, [id]);
  if (!accepted) throw new OpError('no accepted offer');
  await docOn(q, closingDocumentId, d.property_id, ['closing_statement'], 'the sale closing');
  const base = { propertyId: d.property_id, holdingId: d.holding_id, occurredOn: closedOn, evidenceDocumentId: closingDocumentId, by };
  await recordEntry(q, { ...base, category: 'resale_proceeds', amountCents: grossSaleCents, description: `Resale, gross contract price (disposition #${id})` });
  if (sellingCostsCents > 0) await recordEntry(q, { ...base, category: 'selling_cost', amountCents: sellingCostsCents, description: 'Selling costs per the closing statement' });
  if (loanPayoffCents) await recordEntry(q, { ...base, category: 'loan_repayment', amountCents: loanPayoffCents, description: 'Loan payoff at closing' });
  const out = await guard(async () => (await q(`UPDATE estatenex_dispositions SET status = 'closed', closed_on = $2, closing_document_id = $3, gross_sale_cents = $4, updated_at = NOW() WHERE id = $1 RETURNING *`,
    [id, closedOn, closingDocumentId, grossSaleCents])).rows[0]);
  await q(`UPDATE estatenex_property_holdings SET disposed_on = $2, disposition_id = $3 WHERE id = $1`, [d.holding_id, closedOn, id]);
  return { disposition: out, accepted_offer_cents: Number(accepted.amount_cents), gross_differs_from_offer: Number(accepted.amount_cents) !== grossSaleCents };
}
async function holdingView(q, holdingId) {
  const f = await holdingFinancials(q, holdingId);
  const project = await one(q, `SELECT id FROM estatenex_renovation_projects WHERE holding_id = $1 AND status <> 'cancelled' ORDER BY id DESC LIMIT 1`, [holdingId]);
  const offers = f.disposition ? (await q(`SELECT * FROM estatenex_buyer_offers WHERE disposition_id = $1 ORDER BY id`, [f.disposition.id])).rows : [];
  const assignments = (await q(`SELECT a.*, p.name AS partner_name, p.category FROM estatenex_deal_partner_assignments a JOIN estatenex_partners p ON p.id = a.partner_id
                                 WHERE a.holding_id = $1 OR (a.deal_id = $2 AND $2::bigint IS NOT NULL) ORDER BY a.id`, [holdingId, f.holding.deal_id])).rows;
  const prop = await one(q, `SELECT id, normalized_address FROM estatenex_properties WHERE id = $1`, [f.holding.property_id]);
  return { ...f, property: prop, renovation: project ? await projectView(q, project.id) : null, buyer_offers: offers, assignments };
}

module.exports = {
  OpError, computeFinancials, COST,
  planAuction, approveBid, recordBidSubmitted, recordAuctionOutcome, recordDeposit, recordConfirmation, recordAuctionDeed,
  proposeAssignment, decideAssignment, setAssignmentStatus,
  submitTask, reviewTask, workQueue, researchMetrics,
  createProject, addLine, approveBudget, setProjectStatus, recordRenovationEvent, requestChangeOrder, decideChangeOrder, projectView,
  recordEntry, reverseEntry, holdingFinancials, portfolio, holdingView,
  createDisposition, proposeListPrice, approveListPrice, markListed, recordBuyerOffer, decideBuyerOffer, buyerOfferFellThrough, closeSale,
};
