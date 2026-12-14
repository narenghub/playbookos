'use strict';
// ── ESTATENEX DEAL PIPELINE (Product Completion Directive, 14 Dec 2026 — module B1) ──
//
// The acquisition lifecycle on the tables and triggers that already exist (schema.js): estatenex_deals,
// estatenex_deal_transitions (the permitted graph), estatenex_approval_refs (single-use, version-bound,
// never self-approved) and estatenex_deal_stage_history (append-only). The DATABASE remains the authority
// for the graph, approvals, version bumps and jurisdiction gates; this module adds the EVIDENCE rules that
// a stage needs before the database is even asked, and it never creates a schema object.
//
//   • Diligence and contract milestones are research tasks on the deal (task_type 'milestone_<kind>'),
//     completed only with an evidence document of the right kind for the same property, or waived with a
//     stated reason where waiving is allowed. Research tasks are audited, so completion is attributable.
//   • Our offer lives in the deal's TERMS: every change bumps the version and is audited, and after the
//     offer is approved a change needs an approved amendment (the database enforces that).
//   • An offer may not exceed the recommended ceiling of the latest saved underwriting for the property.
//   • Closing records the holding (property_holdings) in the same transaction as the stage change.
//
// Nothing here contacts anyone, signs, bids, pays or commits money. It records what people did.

const schema = require('./schema');
const compliance = require('./compliance');
const acq = require('./acquisition-schema');

const MILESTONES = Object.freeze({
  inspection: { label: 'Inspection', evidence: ['inspection_report'], waivable: true },
  title_commitment: { label: 'Title commitment', evidence: ['title_commitment'], waivable: false },
  payoff_verification: { label: 'Lien payoff verification', evidence: ['payoff_statement'], waivable: true },
  purchase_agreement: { label: 'Signed purchase agreement', evidence: ['purchase_agreement', 'other'], waivable: false },
  earnest_money: { label: 'Earnest money deposited', evidence: ['escrow_receipt', 'receipt', 'other'], waivable: true },
  financing_commitment: { label: 'Financing commitment', evidence: ['other'], waivable: true },
  closing_statement: { label: 'Closing statement', evidence: ['closing_statement', 'other'], waivable: false },
  deed_recorded: { label: 'Deed recorded to the acquiring entity', evidence: ['recorded_deed'], waivable: false },
});
const MILESTONE_PREFIX = 'milestone_';
const WAIVED = 'WAIVED: ';

// Evidence a stage needs before the move is attempted (in addition to everything the database checks).
const STAGE_REQUIREMENTS = Object.freeze({
  compliance_review: { underwriting: 'saved' },
  offer_prepared: { underwriting: 'saved', offer: 'within_ceiling' },
  under_contract: { milestones: ['purchase_agreement', 'earnest_money'] },
  financing_or_buyer: { milestones: ['title_commitment', 'payoff_verification'] },
  closing_approved: { milestones: ['inspection', 'financing_commitment'], entity: 'active' },
  closed: { milestones: ['closing_statement', 'deed_recorded'] },
});

class DealError extends Error {
  constructor(message, status = 409, details) { super(message); this.status = status; this.details = details; }
}
const OPEN = (stage) => !['closed', 'archived', ...schema.TERMINAL_STAGES].includes(stage);
const UNDERWRITING_ENGINE = 'underwriting.%';

async function loadDeal(q, id, { lock = false } = {}) {
  const d = (await q(`SELECT * FROM estatenex_deals WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id])).rows[0];
  if (!d) throw new DealError('deal not found', 404);
  return d;
}

async function latestUnderwriting(q, propertyId) {
  return (await q(`SELECT id, status, result, created_at, created_by FROM estatenex_offer_analyses
                    WHERE property_id = $1 AND engine_version LIKE $2 ORDER BY id DESC LIMIT 1`, [propertyId, UNDERWRITING_ENGINE])).rows[0] || null;
}

async function milestones(q, dealId) {
  return (await q(`SELECT id, task_type, title, status, assigned_to, due_on, created_at, completed_at, outcome_note
                     FROM estatenex_research_tasks WHERE deal_id = $1 AND task_type LIKE 'milestone\\_%' ORDER BY id`, [dealId])).rows
    .map((t) => ({ ...t, kind: t.task_type.slice(MILESTONE_PREFIX.length),
      state: t.status === 'done' ? 'done' : t.status === 'cancelled' && String(t.outcome_note || '').startsWith(WAIVED) ? 'waived' : t.status }));
}

/** What still stands between the deal and `to`. An empty list means the evidence rules are met. */
async function unmet(q, deal, to) {
  const out = [];
  // What the database will also refuse, said in advance so the screen can show it (the database stays the authority).
  if (schema.APPROVAL_GATED_STAGES.includes(to)) {
    const a = (await q(`SELECT 1 FROM estatenex_approval_refs WHERE deal_id = $1 AND action = $2 AND deal_version = $3 AND status = 'approved'
                          AND consumed_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())`, [deal.id, `enter:${to}`, deal.version])).rows.length;
    if (!a) out.push(`a founder approval of "enter:${to}" for version ${deal.version}`);
  }
  if (to === 'outreach_approved') {
    const r = (await q(`SELECT 1 FROM estatenex_compliance_reviews WHERE deal_id = $1 AND deal_version = $2 AND result = 'pass'`, [deal.id, deal.version])).rows.length;
    if (!r) out.push(`a passing compliance review of version ${deal.version}`);
  }
  if (to === 'contacted' || to === 'under_contract') {
    const activity = to === 'contacted' ? 'seller_outreach' : deal.strategy === 'wholesale' ? 'assignment' : 'purchase_contract';
    const g = (await q(`SELECT status FROM estatenex_jurisdiction_gates WHERE jurisdiction = $1 AND activity = $2`, [deal.jurisdiction, activity])).rows[0];
    if (!g || g.status !== 'allowed') out.push(`${activity.replace(/_/g, ' ')} is disabled in ${deal.jurisdiction} until counsel approves`);
  }
  // The judicial route: compliance review → closed, on a sheriff's deed received (the database checks it too).
  if (deal.stage === 'compliance_review' && to === 'closed') {
    const a = (await q(`SELECT status FROM estatenex_auction_acquisitions WHERE deal_id = $1 AND status NOT IN ('lost','cancelled') ORDER BY id DESC LIMIT 1`, [deal.id])).rows[0];
    if (!a || a.status !== 'deed_received') out.push(`a judicial-sale acquisition with the deed received${a ? ` (it is ${a.status.replace(/_/g, ' ')})` : ''}`);
    if (!deal.acquiring_entity_id) out.push('an acquiring legal entity');
    else {
      const e = (await q(`SELECT status FROM estatenex_legal_entities WHERE id = $1`, [deal.acquiring_entity_id])).rows[0];
      if (!e || e.status !== 'active') out.push('the acquiring legal entity must be active');
    }
    return out;
  }
  const req = STAGE_REQUIREMENTS[to];
  if (!req) return out;
  if (req.underwriting) {
    const u = await latestUnderwriting(q, deal.property_id);
    if (!u) out.push('a saved underwriting for this property');
    else if (u.status === 'blocked') out.push(`the latest underwriting is blocked (${(u.result.missing || []).join(', ')})`);
    if (req.offer && u && u.status !== 'blocked') {
      const offer = deal.terms && deal.terms.offer;
      const ceiling = u.result.ceilings && u.result.ceilings.recommended_ceiling_cents;
      if (!offer || !Number.isSafeInteger(offer.amount_cents)) out.push('an offer amount in the deal terms');
      else if (ceiling == null) out.push('a recommended ceiling — the latest underwriting has none (policy or capital)');
      else if (offer.amount_cents > ceiling) out.push(`the offer ($${(offer.amount_cents / 100).toLocaleString('en-US')}) is above the recommended ceiling ($${(ceiling / 100).toLocaleString('en-US')})`);
    }
  }
  if (req.milestones) {
    const ms = await milestones(q, deal.id);
    for (const k of req.milestones) {
      const m = ms.filter((x) => x.kind === k);
      if (!m.some((x) => x.state === 'done' || x.state === 'waived')) out.push(`milestone: ${MILESTONES[k].label}`);
    }
  }
  if (req.entity) {
    if (!deal.acquiring_entity_id) out.push('an acquiring legal entity');
    else {
      const e = (await q(`SELECT status FROM estatenex_legal_entities WHERE id = $1`, [deal.acquiring_entity_id])).rows[0];
      if (!e || e.status !== 'active') out.push('the acquiring legal entity must be active');
    }
  }
  return out;
}

async function createDeal(q, { propertyId, strategy, jurisdiction = 'IL', by }) {
  if (!schema.STRATEGIES.includes(strategy)) throw new DealError(`strategy must be one of ${schema.STRATEGIES.join(', ')}`, 400);
  const p = (await q(`SELECT id, state FROM estatenex_properties WHERE id = $1`, [propertyId])).rows[0];
  if (!p) throw new DealError('property not found', 404);
  // One live deal per property: a second would split the approvals and history between two records.
  const open = (await q(`SELECT id, stage FROM estatenex_deals WHERE property_id = $1 FOR UPDATE`, [propertyId])).rows.filter((d) => OPEN(d.stage));
  if (open.length) throw new DealError(`property already has an open deal (#${open[0].id}, ${open[0].stage})`, 409);
  return (await q(`INSERT INTO estatenex_deals (property_id, strategy, jurisdiction, created_by, responsible_user_id)
                   VALUES ($1,$2,$3,$4,$4) RETURNING *`, [propertyId, strategy, jurisdiction, by])).rows[0];
}

const OFFER_KEYS = new Set(['amount_cents', 'earnest_money_cents', 'closing_days', 'contingencies', 'financed', 'note']);
/** Change the material terms (our offer, financing, the acquiring entity). The database bumps the version. */
async function setTerms(q, dealId, { offer, acquiringEntityId, by }) {
  const d = await loadDeal(q, dealId, { lock: true });
  if (!OPEN(d.stage)) throw new DealError(`deal is ${d.stage}`, 409);
  const terms = { ...(d.terms || {}) };
  if (offer !== undefined) {
    if (!offer || typeof offer !== 'object') throw new DealError('offer must be an object', 400);
    for (const k of Object.keys(offer)) if (!OFFER_KEYS.has(k)) throw new DealError(`"${k}" is not an offer term`, 400);
    if (!Number.isSafeInteger(offer.amount_cents) || offer.amount_cents <= 0) throw new DealError('offer.amount_cents must be positive integer cents', 400);
    if (offer.earnest_money_cents != null && (!Number.isSafeInteger(offer.earnest_money_cents) || offer.earnest_money_cents < 0)) throw new DealError('earnest_money_cents must be integer cents', 400);
    if (offer.closing_days != null && (!Number.isSafeInteger(offer.closing_days) || offer.closing_days < 1 || offer.closing_days > 365)) throw new DealError('closing_days must be 1–365', 400);
    if (offer.contingencies != null && (!Array.isArray(offer.contingencies) || offer.contingencies.some((c) => typeof c !== 'string'))) throw new DealError('contingencies must be a list of text', 400);
    const history = Array.isArray(terms.offer_history) ? terms.offer_history.slice() : [];
    if (terms.offer) history.push({ ...terms.offer });
    terms.offer = { ...offer, financed: offer.financed === true, recorded_by: String(by), recorded_at: new Date().toISOString() };
    terms.offer_history = history;
  }
  let entity = d.acquiring_entity_id;
  if (acquiringEntityId !== undefined) {
    if (acquiringEntityId !== null) {
      const e = (await q(`SELECT id FROM estatenex_legal_entities WHERE id = $1`, [acquiringEntityId])).rows[0];
      if (!e) throw new DealError('legal entity not found', 404);
    }
    entity = acquiringEntityId;
  }
  try {
    return (await q(`UPDATE estatenex_deals SET terms = $2, acquiring_entity_id = $3 WHERE id = $1 RETURNING *`, [dealId, JSON.stringify(terms), entity])).rows[0];
  } catch (e) { throw dbRefusal(e); }
}

function dbRefusal(e) {
  if (e && (e.code === '23514' || e.code === 'P0001')) return new DealError(String(e.message).replace(/^estatenex deal \d+: /, ''), 409);
  return e;
}

async function transition(q, dealId, { to, reason, by }) {
  if (![...schema.DEAL_STAGES].includes(to)) throw new DealError(`unknown stage ${to}`, 400);
  const d = await loadDeal(q, dealId, { lock: true });
  const edge = (await q(`SELECT kind FROM estatenex_deal_transitions WHERE from_stage = $1 AND to_stage = $2`, [d.stage, to])).rows[0];
  if (!edge) throw new DealError(`${d.stage} → ${to} is not a permitted transition`, 409);
  if (edge.kind === 'normal') {
    const missing = await unmet(q, d, to);
    if (missing.length) throw new DealError(`cannot move to ${to}: ${missing.join('; ')}`, 409, { missing });
  }
  let updated;
  try {
    updated = (await q(`UPDATE estatenex_deals SET stage = $2, transition_reason = $3 WHERE id = $1 RETURNING *`,
      [dealId, to, reason ? String(reason).slice(0, 1000) : d.transition_reason])).rows[0];
  } catch (e) { throw dbRefusal(e); }
  if (to === 'closed') {
    const judicial = d.stage === 'compliance_review'
      ? (await q(`SELECT winning_bid_cents FROM estatenex_auction_acquisitions WHERE deal_id = $1 AND status = 'deed_received'`, [d.id])).rows[0] : null;
    const price = judicial ? Number(judicial.winning_bid_cents) : d.terms && d.terms.offer && d.terms.offer.amount_cents;
    await q(`INSERT INTO estatenex_property_holdings (property_id, entity_id, deal_id, acquired_on, acquisition_price, deed_document)
             VALUES ($1,$2,$3,(NOW() AT TIME ZONE 'America/Chicago')::date,$4,$5)`,
    [d.property_id, d.acquiring_entity_id, d.id, price != null ? (price / 100).toFixed(2) : null, judicial ? `deal ${d.id} judicial-sale deed` : `deal ${d.id} deed_recorded milestone`]);
  }
  return updated;
}

const ACTION_RE = new RegExp(`^(enter:(${schema.APPROVAL_GATED_STAGES.join('|')})|exception:[a-z_]+>[a-z_]+|amend)$`);
async function requestApproval(q, dealId, { action, note, by }) {
  if (!ACTION_RE.test(String(action || ''))) throw new DealError(`action must be enter:<${schema.APPROVAL_GATED_STAGES.join('|')}>, exception:<from>><to> or amend`, 400);
  const d = await loadDeal(q, dealId, { lock: true });
  const dup = (await q(`SELECT id FROM estatenex_approval_refs WHERE deal_id = $1 AND action = $2 AND deal_version = $3 AND status = 'requested'`,
    [dealId, action, d.version])).rows[0];
  if (dup) throw new DealError(`an approval of ${action} for version ${d.version} is already waiting (#${dup.id})`, 409);
  return (await q(`INSERT INTO estatenex_approval_refs (deal_id, action, deal_version, requested_by, decision_note)
                   VALUES ($1,$2,$3,$4,$5) RETURNING *`, [dealId, action, d.version, by, note ? String(note).slice(0, 1000) : null])).rows[0];
}

async function decideApproval(q, approvalId, { decision, note, by }) {
  if (!['approved', 'rejected'].includes(decision)) throw new DealError('decision must be approved or rejected', 400);
  const a = (await q(`SELECT * FROM estatenex_approval_refs WHERE id = $1 FOR UPDATE`, [approvalId])).rows[0];
  if (!a) throw new DealError('approval not found', 404);
  if (a.status !== 'requested') throw new DealError(`approval is already ${a.status}`, 409);
  if (String(a.requested_by) === String(by)) throw new DealError('nobody approves their own request', 403);
  const d = await loadDeal(q, a.deal_id);
  if (d.version !== a.deal_version) throw new DealError(`the deal changed since this was requested (version ${a.deal_version} → ${d.version}); request it again`, 409);
  try {
    return (await q(`UPDATE estatenex_approval_refs SET status = $2, decided_by = $3, decided_at = NOW(),
                       decision_note = COALESCE($4, decision_note) WHERE id = $1 RETURNING *`, [approvalId, decision, by, note ? String(note).slice(0, 1000) : null])).rows[0];
  } catch (e) { throw dbRefusal(e); }
}

async function addMilestone(q, dealId, { kind, dueOn, assignedTo, by }) {
  if (!MILESTONES[kind]) throw new DealError(`milestone must be one of ${Object.keys(MILESTONES).join(', ')}`, 400);
  const d = await loadDeal(q, dealId);
  if (!OPEN(d.stage)) throw new DealError(`deal is ${d.stage}`, 409);
  const live = (await q(`SELECT id FROM estatenex_research_tasks WHERE deal_id = $1 AND task_type = $2 AND status IN ('open','in_progress','blocked')`,
    [dealId, MILESTONE_PREFIX + kind])).rows[0];
  if (live) throw new DealError(`milestone ${kind} is already open (#${live.id})`, 409);
  return (await q(`INSERT INTO estatenex_research_tasks (property_id, deal_id, task_type, title, due_on, assigned_to, created_by)
                   VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
  [d.property_id, dealId, MILESTONE_PREFIX + kind, MILESTONES[kind].label, dueOn || null, assignedTo || by, by])).rows[0];
}

async function completeMilestone(q, dealId, taskId, { evidenceDocumentId, waiveReason, note, by }) {
  const t = (await q(`SELECT * FROM estatenex_research_tasks WHERE id = $1 AND deal_id = $2 FOR UPDATE`, [taskId, dealId])).rows[0];
  if (!t || !t.task_type.startsWith(MILESTONE_PREFIX)) throw new DealError('milestone not found', 404);
  if (!['open', 'in_progress', 'blocked'].includes(t.status)) throw new DealError(`milestone is already ${t.status}`, 409);
  const kind = t.task_type.slice(MILESTONE_PREFIX.length); const M = MILESTONES[kind];
  if (waiveReason !== undefined && waiveReason !== null) {
    if (!M.waivable) throw new DealError(`${M.label} cannot be waived`, 409);
    if (String(waiveReason).trim().length < 20) throw new DealError('a waiver needs a stated reason (at least 20 characters)', 400);
    return (await q(`UPDATE estatenex_research_tasks SET status = 'cancelled', outcome_note = $2 WHERE id = $1 RETURNING *`,
      [taskId, WAIVED + String(waiveReason).trim().slice(0, 1000)])).rows[0];
  }
  if (!Number.isSafeInteger(evidenceDocumentId)) throw new DealError(`${M.label} needs an evidence document (${M.evidence.join(' or ')})`, 400);
  const doc = (await q(`SELECT id, property_id, kind FROM estatenex_evidence_documents WHERE id = $1`, [evidenceDocumentId])).rows[0];
  if (!doc || Number(doc.property_id) !== Number(t.property_id)) throw new DealError('the evidence document is not on this property', 409);
  if (!M.evidence.includes(doc.kind)) throw new DealError(`${M.label} needs a ${M.evidence.join(' or ')} document, not ${doc.kind}`, 409);
  return (await q(`UPDATE estatenex_research_tasks SET status = 'done', completed_at = NOW(), outcome_note = $2 WHERE id = $1 RETURNING *`,
    [taskId, `evidence document #${doc.id} (${doc.kind})${note ? ' — ' + String(note).slice(0, 800) : ''}`])).rows[0];
}

/** An inbound seller response: information, not our terms — logged as a completed record on the deal. */
async function logSellerResponse(q, dealId, { amountCents, summary, by }) {
  const d = await loadDeal(q, dealId);
  if (!summary || String(summary).trim().length < 5) throw new DealError('summary is required', 400);
  if (amountCents != null && (!Number.isSafeInteger(amountCents) || amountCents < 0)) throw new DealError('amount must be integer cents', 400);
  const title = amountCents != null ? `Seller response: $${(amountCents / 100).toLocaleString('en-US')}` : 'Seller response';
  return (await q(`INSERT INTO estatenex_research_tasks (property_id, deal_id, task_type, title, status, completed_at, outcome_note, assigned_to, created_by)
                   VALUES ($1,$2,'negotiation_seller_response',$3,'done',NOW(),$4,$5,$5) RETURNING *`,
  [d.property_id, dealId, title, String(summary).trim().slice(0, 1000), by])).rows[0];
}

/**
 * Record the compliance review the database requires before Outreach Approved. The findings are computed
 * here from the statutory rules (compliance.js), never typed in. It passes only with no blocking finding and,
 * where counsel is required (any foreclosure or tax-sale signal, or unknown distress), counsel's reference.
 * The founder records it; it is bound to the deal's current version and is append-only.
 */
async function recordComplianceReview(q, dealId, { counselRef, channels = ['mail'], by }) {
  const d = await loadDeal(q, dealId, { lock: true });
  if (!OPEN(d.stage)) throw new DealError(`deal is ${d.stage}`, 409);
  const p = (await q(`SELECT state FROM estatenex_properties WHERE id = $1`, [d.property_id])).rows[0];
  const signals = (await q(`SELECT signal FROM estatenex_distress_signals WHERE property_id = $1`, [d.property_id])).rows.map((r) => r.signal);
  const cases = (await q(`SELECT 1 FROM estatenex_foreclosure_cases WHERE property_id = $1 AND status NOT IN ('dismissed','reinstated','redeemed') LIMIT 1`, [d.property_id])).rows.length;
  const auction = (await q(`SELECT 1 FROM estatenex_auctions WHERE property_id = $1 LIMIT 1`, [d.property_id])).rows.length;
  const inForeclosure = auction > 0 || cases > 0 || signals.some((x) => acq.FORECLOSURE_SIGNALS.includes(x));
  const ev = compliance.evaluate({ jurisdiction: p.state, units: null,
    distress: { in_foreclosure: inForeclosure || null, tax_sale_risk: signals.includes('tax_sale') || null, loan_30_days_delinquent: null },
    strategy: d.strategy, structure: (d.terms && d.terms.structure) || 'purchase', channels: Array.isArray(channels) ? channels.map(String) : ['mail'] });
  const ref = counselRef ? String(counselRef).trim() : '';
  const needsCounsel = ev.findings.some((f) => f.severity === 'requires_counsel') || inForeclosure;
  const result = ev.result !== 'blocked' && (!needsCounsel || ref.length >= 5) ? 'pass' : 'fail';
  const row = (await q(`INSERT INTO estatenex_compliance_reviews (deal_id, deal_version, rules_version, findings, result, counsel_ref, reviewed_by)
                        VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [dealId, d.version, ev.rules_version, JSON.stringify(ev.findings), result, ref || null, by])).rows[0];
  return { ...row, why: result === 'pass' ? 'no blocking finding' + (needsCounsel ? '; counsel reference recorded' : '')
    : ev.result === 'blocked' ? 'a blocking finding: ' + ev.findings.filter((f) => f.severity === 'block').map((f) => f.code).join(', ')
      : 'counsel must review this transaction: record counsel\'s reference' };
}

async function listDeals(q) {
  return (await q(`SELECT d.id, d.property_id, p.normalized_address, p.county, d.strategy, d.stage, d.version, d.stage_changed_at, d.terms->'offer'->>'amount_cents' AS offer_cents,
                          (SELECT COUNT(*)::int FROM estatenex_approval_refs a WHERE a.deal_id = d.id AND a.status = 'requested') AS approvals_waiting,
                          (SELECT COUNT(*)::int FROM estatenex_research_tasks t WHERE t.deal_id = d.id AND t.task_type LIKE 'milestone\\_%' AND t.status IN ('open','in_progress','blocked')) AS open_milestones
                     FROM estatenex_deals d JOIN estatenex_properties p ON p.id = d.property_id
                    ORDER BY (d.stage IN ('closed','archived','rejected','declined','expired','cancelled','withdrawn')), d.stage_changed_at DESC`)).rows;
}

async function getDeal(q, id) {
  const d = (await q(`SELECT d.*, p.normalized_address, p.county, p.parcel_id_display, e.legal_name AS entity_name, e.status AS entity_status
                        FROM estatenex_deals d JOIN estatenex_properties p ON p.id = d.property_id
                        LEFT JOIN estatenex_legal_entities e ON e.id = d.acquiring_entity_id WHERE d.id = $1`, [id])).rows[0];
  if (!d) throw new DealError('deal not found', 404);
  const history = (await q(`SELECT id, from_stage, to_stage, kind, reason, deal_version, changed_at, changed_by, approval_ref_id
                              FROM estatenex_deal_stage_history WHERE deal_id = $1 ORDER BY id`, [id])).rows;
  const approvals = (await q(`SELECT id, action, deal_version, status, requested_by, requested_at, decided_by, decided_at, decision_note, consumed_at
                                FROM estatenex_approval_refs WHERE deal_id = $1 ORDER BY id`, [id])).rows;
  const ms = await milestones(q, id);
  const responses = (await q(`SELECT id, title, outcome_note, created_by, completed_at FROM estatenex_research_tasks
                                WHERE deal_id = $1 AND task_type = 'negotiation_seller_response' ORDER BY id`, [id])).rows;
  const termsHistory = (await q(`SELECT at, actor, old_row->'version' AS from_version, new_row->'version' AS to_version, new_row->'terms'->'offer' AS offer
                                   FROM estatenex_audit_log WHERE table_name = 'estatenex_deals' AND row_id = $1 AND action = 'UPDATE'
                                    AND old_row->'version' IS DISTINCT FROM new_row->'version' ORDER BY id`, [id])).rows;
  const underwriting = await latestUnderwriting(q, d.property_id);
  const edges = (await q(`SELECT to_stage, kind FROM estatenex_deal_transitions WHERE from_stage = $1 ORDER BY kind, to_stage`, [d.stage])).rows;
  const next = [];
  for (const e of edges) {
    next.push({ to: e.kind === 'normal' ? e.to_stage : e.to_stage, kind: e.kind,
      needs_approval: e.kind === 'exception' || schema.APPROVAL_GATED_STAGES.includes(e.to_stage),
      needs_reason: e.kind === 'terminal' || e.kind === 'exception',
      unmet: e.kind === 'normal' ? await unmet(q, d, e.to_stage) : [] });
  }
  const holding = (await q(`SELECT * FROM estatenex_property_holdings WHERE deal_id = $1`, [id])).rows[0] || null;
  const auction = (await q(`SELECT * FROM estatenex_auction_acquisitions WHERE deal_id = $1 ORDER BY id DESC`, [id])).rows;
  const assignments = (await q(`SELECT a.*, p.name AS partner_name, p.category FROM estatenex_deal_partner_assignments a JOIN estatenex_partners p ON p.id = a.partner_id WHERE a.deal_id = $1 ORDER BY a.id`, [id])).rows;
  const reviews = (await q(`SELECT id, deal_version, rules_version, findings, result, counsel_ref, reviewed_by, reviewed_at FROM estatenex_compliance_reviews WHERE deal_id = $1 ORDER BY id`, [id])).rows;
  return { compliance_reviews: reviews, auction_acquisitions: auction, partner_assignments: assignments, deal: d, history, approvals, milestones: ms, seller_responses: responses, terms_history: termsHistory, underwriting, next, holding };
}

module.exports = { MILESTONES, MILESTONE_PREFIX, STAGE_REQUIREMENTS, DealError, createDeal, setTerms, transition, requestApproval, decideApproval,
  addMilestone, completeMilestone, logSellerResponse, recordComplianceReview, listDeals, getDeal, unmet, latestUnderwriting };
