'use strict';
// ── ESTATENEX FOUNDER ACTION CENTER (Founder Directive 010 §8) ────────────────
//
// One prioritised list of everything waiting on the founder, built from the approval stores EstateNex
// already has plus one register for decisions that had no store:
//
//   estatenex_correspondence   county letters in draft            → information_request
//   estatenex_partners         approved, not yet engaged          → professional_engagement
//   estatenex_approval_refs    deal approvals requested           → property_acquisition
//   estatenex_founder_decisions everything else (production, accounts, subscriptions, financing, capital)
//
// It stays inside EstateNex on purpose: the office decision queue reads company-scoped kernel tables,
// and EstateNex is a product-isolated domain, so its rows are not pulled into that queue.
//
// IT PERFORMS NOTHING. Approving a register row records the founder's decision; it sends no letter,
// opens no account, signs nothing and moves no money. Each item names where its action is taken.
//
// NOT ASKING TWICE is enforced by the database (one live row per category + action + scope) and
// surfaced here: request() returns the recorded row, with `already_recorded: true`, instead of a copy.

const { DECISION_CATEGORIES } = require('./readiness-schema');

const CATEGORY_LABELS = Object.freeze({
  information_request: 'Information request',
  account_registration: 'Account registration',
  paid_subscription: 'Paid subscription',
  professional_engagement: 'Professional engagement',
  production_deployment: 'Production deployment',
  financial_commitment: 'Financial commitment',
  property_acquisition: 'Property acquisition',
});

// Directive 010 §3: the order the county letters are to go out in. Unlisted agencies follow.
const LETTER_ORDER = ['il_lake_clerk_recording', 'il_lake_gis', 'il_lake_sheriff_judicial_sales', 'il_cook_assessor_data',
  'il_cook_clerk_recordings', 'il_dupage_recorder', 'il_will_recorder',
  // Directive 012 §3: treasurers and land banks follow the recorders
  'il_cook_treasurer', 'il_south_suburban_land_bank', 'il_cook_land_bank', 'il_lake_treasurer', 'il_will_treasurer', 'il_dupage_treasurer',
  'il_lake_circuit_clerk', 'il_cook_court_bulk_data', 'il_will_circuit_clerk', 'il_dupage_circuit_clerk'];

async function request(q, { category, action_key, scope, title, detail = null, priority = 5, by }) {
  if (!DECISION_CATEGORIES.includes(category)) {
    throw Object.assign(new Error(`unknown decision category "${category}" — one of ${DECISION_CATEGORIES.join(', ')}`), { status: 400 });
  }
  if (!by) throw Object.assign(new Error('a decision request needs a requester'), { status: 400 });
  const ins = await q(`INSERT INTO estatenex_founder_decisions (category, action_key, scope, title, detail, priority, requested_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (category, action_key, scope) WHERE status <> 'withdrawn' DO NOTHING
      RETURNING *`, [category, action_key, scope, title, detail, priority, by]);
  if (ins.rows[0]) return { decision: ins.rows[0], already_recorded: false };
  const cur = await q(`SELECT * FROM estatenex_founder_decisions WHERE category=$1 AND action_key=$2 AND scope=$3 AND status <> 'withdrawn'`,
    [category, action_key, scope]);
  return { decision: cur.rows[0], already_recorded: true };
}

async function decide(q, id, { decision, by, note = null }) {
  if (!['approved', 'declined'].includes(decision)) throw Object.assign(new Error('decision must be approved or declined'), { status: 400 });
  const r = await q(`UPDATE estatenex_founder_decisions SET status=$2, decided_by=$3, decided_at=NOW(), decision_note=$4
      WHERE id=$1 RETURNING *`, [id, decision, by, note]);
  return r.rows[0] || null;
}

async function withdraw(q, id) {
  const r = await q(`UPDATE estatenex_founder_decisions SET status='withdrawn' WHERE id=$1 RETURNING *`, [id]);
  return r.rows[0] || null;
}

// The queue: pending items, ordered by priority then age. `recorded` lists what has been decided, so a
// reader (or an agent) can see an approval already exists before asking for it.
async function actionCenter(q) {
  const rows = async (sql, p = []) => (await q(sql, p)).rows;
  const pending = [];
  for (const d of await rows(`SELECT * FROM estatenex_founder_decisions WHERE status='requested'`)) {
    pending.push({ id: `decision:${d.id}`, category: d.category, priority: d.priority, title: d.title, detail: d.detail, scope: d.scope,
      requested_at: d.requested_at, where: { page: 'estatenex', label: 'Approve or decline', route: `/estatenex/founder-decisions/${d.id}/decide` } });
  }
  for (const c of await rows(`SELECT c.id, c.subject, c.created_at, a.key, a.county, a.department FROM estatenex_correspondence c
      JOIN estatenex_agency_relationships a ON a.id = c.relationship_id WHERE c.direction='outbound' AND c.status='draft'`)) {
    pending.push({ id: `letter:${c.id}`, category: 'information_request', priority: 3, title: `Approve county letter: ${c.county} ${c.department}`,
      detail: c.subject, scope: `correspondence ${c.id}`, requested_at: c.created_at,
      order: LETTER_ORDER.includes(c.key) ? LETTER_ORDER.indexOf(c.key) : LETTER_ORDER.length,
      where: { page: 'estatenex', label: 'Approve with sender and investment entity', route: `/estatenex/correspondence/${c.id}/approve` } });
  }
  for (const p of await rows(`SELECT id, category, name, organization, updated_at FROM estatenex_partners WHERE status='approved'`)) {
    pending.push({ id: `partner:${p.id}`, category: 'professional_engagement', priority: 3, title: `Engage ${p.category.replace(/_/g, ' ')}: ${p.organization || p.name}`,
      detail: 'Evaluated and licence-checked; engagement needs the founder and a written scope.', scope: `partner ${p.id}`, requested_at: p.updated_at,
      where: { page: 'estatenex', label: 'Engage with scope and approval reference', route: `/estatenex/partners/${p.id}/status` } });
  }
  for (const a of await rows(`SELECT id, deal_id, action, deal_version, requested_at FROM estatenex_approval_refs WHERE status='requested'`)) {
    pending.push({ id: `deal-approval:${a.id}`, category: 'property_acquisition', priority: 1, title: `Deal ${a.deal_id}: approve ${a.action.replace('enter:', '')}`,
      detail: `Against deal version ${a.deal_version}.`, scope: `deal ${a.deal_id} v${a.deal_version}`, requested_at: a.requested_at,
      where: { page: 'estatenex', label: 'No deal screen yet — decided by a super admin in the database with a reason', route: null } });
  }
  pending.sort((x, y) => x.priority - y.priority || (x.order ?? 99) - (y.order ?? 99) || new Date(x.requested_at) - new Date(y.requested_at) || x.id.localeCompare(y.id));
  pending.forEach((p, i) => { delete p.order; p.rank = i + 1; p.category_label = CATEGORY_LABELS[p.category]; });
  const recorded = await rows(`SELECT id, category, action_key, scope, title, status, decided_by, decided_at FROM estatenex_founder_decisions
      WHERE status IN ('approved','declined') ORDER BY decided_at DESC`);
  const by_category = Object.fromEntries(DECISION_CATEGORIES.map((c) => [c, pending.filter((p) => p.category === c).length]));
  return { pending, count: pending.length, by_category, recorded };
}

module.exports = { request, decide, withdraw, actionCenter, CATEGORY_LABELS };
