// ── PROCUREMENT WORK THAT NEEDS NOBODY'S PERMISSION, BECAUSE NOTHING LEAVES ──
//
// Founder, 23 Dec 2026: the hold is on SENDING, not on reading, ranking, monitoring or preparing. Until now
// both procurement jobs mixed the two, so both stayed stopped, and people carried the work between agents.
//
//   supplier_rfq_draft      for every buyer waiting on a cost: a draft request and the suppliers, ranked
//   supplier_options        for every request with replies: the replies side by side, with what is missing
//   supplier_reply_overdue  for every supplier who has not answered: since when, and a draft reminder
//
// Each is one row in the existing approval_queue. IT CANNOT SEND: no mailer, model or network client is
// reachable from this file (scripts/check-procurement-preparation-isolation.js), and nothing acts on these
// three kinds when they are approved. A letter still needs its own frozen approval in office_approvals.
//
// WHAT IS NOT KNOWN IS LISTED AS MISSING, NEVER FILLED IN. No default quantity, purity, price or stock. A GMP
// flag or an address in the suppliers table was typed or seeded, not verified, and is described that way.
'use strict';

const crypto = require('crypto');
const { validCas } = require('../catalogue/cas');
const { safeProduct } = require('../agents/message-templates');
const SE = require('./supplier-evidence');

const AGENT = 'procurement-agent'; const WORKFLOW = 'procurement-preparation-hourly'; const OWNER_SLUG = 'abiozen';
const KINDS = Object.freeze(['supplier_rfq_draft', 'supplier_options', 'supplier_reply_overdue']);
const OVERDUE_WORKING_DAYS = 3; const MAX_PER_KIND = 50; const TOP = 5;
// The founder's team handles this carrier and this shipment by hand; no agent prepares anything about them.
const HANDS_OFF = /\bDHL\b|[@.]dhl\.|CANB44213/i;

const sha = (v) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16);
const q = (deps) => (deps && deps.query) || require('../db').query;

/** Whole working days between two moments, Monday to Friday, by Chicago date. Holidays are not known here. */
function workingDaysSince(then, now = new Date()) {
  const day = (d) => new Date(`${new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(d)}T00:00:00Z`);
  const end = day(now); let n = 0;
  for (const d = day(new Date(then)); d < end;) { d.setUTCDate(d.getUTCDate() + 1); if (d.getUTCDay() % 6) n += 1; }
  return n;
}

// ── WRITING ONE ITEM ─────────────────────────────────────────────────────────
async function note(query, action, text) {
  await query(`INSERT INTO agent_activity_log (id, agent_name, action_type, reasoning, source_kpi, output_summary, requires_approval, created_at)
    VALUES ($1,$2,$3,$4,'kpi-sg-procurement',$5,0,NOW())`, [crypto.randomUUID(), AGENT, action, String(text).slice(0, 500), String(text).slice(0, 300)]);
}

/** One pending item per subject. Unchanged facts write nothing; changed facts replace it and keep the old one. */
async function put(query, kind, subject, payload, priority) {
  const digest = sha(payload);
  const last = (await query(`SELECT id, status, action_payload FROM approval_queue WHERE action_type=$1 AND subject_key=$2
      AND status <> 'superseded' ORDER BY (status='pending') DESC, created_at::timestamptz DESC LIMIT 1`, [kind, subject])).rows[0];
  let was = null; try { was = last ? JSON.parse(last.action_payload).digest : null; } catch { /* replaced below */ }
  if (last && was === digest) return 'unchanged'; // waiting, or a person already decided exactly this
  const id = crypto.randomUUID();
  if (last && last.status === 'pending') {
    // The old row first, or the one-pending-per-subject index refuses the new one. If the run dies between
    // the two, the next run finds nothing pending and writes it.
    await query(`UPDATE approval_queue SET status='superseded', superseded_by=$2, notes='the facts changed; replaced by a newer item'
      WHERE id=$1 AND status='pending'`, [last.id, id]);
  }
  const made = await query(`INSERT INTO approval_queue (id, agent_name, action_type, action_payload, status, priority, subject_key, created_at)
      VALUES ($1,$2,$3,$4,'pending',$5,$6,NOW())
      ON CONFLICT (action_type, subject_key) WHERE status='pending' AND subject_key IS NOT NULL DO NOTHING RETURNING id`,
  [id, AGENT, kind, JSON.stringify({ ...payload, digest }), priority, subject]);
  if (!made.rows.length) return 'unchanged'; // another run wrote it a moment ago
  await note(query, last && last.status === 'pending' ? 'procurement_item_replaced' : 'procurement_item_prepared', `${kind} ${subject}: ${payload.task}`);
  return last && last.status === 'pending' ? 'replaced' : 'prepared';
}

/** Items whose reason has gone (a reply came, the enquiry closed) leave the queue, with the reason kept. */
async function settle(query, kind, still, why) {
  const gone = (await query(`UPDATE approval_queue SET status='superseded', notes=$3 WHERE action_type=$1 AND status='pending'
      AND agent_name=$4 AND NOT (subject_key = ANY($2)) RETURNING subject_key`, [kind, still, why, AGENT])).rows;
  for (const g of gone) await note(query, 'procurement_item_settled', `${kind} ${g.subject_key}: ${why}`);
  return gone.length;
}

// ── 1. A DRAFT REQUEST FOR EVERY WAITING BUYER ───────────────────────────────
//
// The draft holds what the buyer asked for and nothing about the buyer: a supplier who learns the customer
// can sell to them directly.
function draftRequest({ product, cas, quantity, unit }) {
  return { subject: `Quotation request: ${product}`,
    body: `Dear Sales Team,\n\nPlease quote for the following product:\n\nProduct: ${product}\n${cas ? `CAS number: ${cas}\n` : ''}Quantity: ${quantity} ${unit}\n\n`
      + 'Please include:\n1. Unit price, currency and how long the price is valid\n2. Specification and typical purity\n'
      + '3. A recent certificate of analysis and the safety data sheet\n4. Manufacturer name and site, and any GMP or DMF documents\n'
      + '5. Lead time and what you have ready to ship\n6. Pack sizes, delivery terms and transport hazard class\n\nKind regards,\nAbiozen Procurement' };
}

async function requestItems(query, deps) {
  const rows = (await query(`SELECT i.id, i.molecule_name, i.cas_number, i.quantity_requested, i.quantity_unit, i.intended_use,
      i.buyer_name, i.buyer_email, i.buyer_company FROM approval_queue a
      JOIN inquiries i ON a.subject_key = 'inquiry:' || i.id
      WHERE a.action_type='source_for_inquiry' AND a.status='pending'
        AND i.status NOT IN ('closed','spam','test_data') AND COALESCE(i.handling,'agent') <> 'stopped'
      ORDER BY a.created_at LIMIT ${MAX_PER_KIND + 1}`)).rows;
  if (!rows.length) return [];
  const suppliers = (await query(SE.SQL.suppliers)).rows; const replies = (await query(SE.SQL.replies)).rows;
  const wrote = new Set((await query(`SELECT DISTINCT LOWER(counterparty) AS a FROM communication_events WHERE kind='supplier_message'
      UNION SELECT LOWER(email_sent_to) FROM supplier_outreach_log WHERE replied_at IS NOT NULL`)).rows.map((r) => r.a));
  const out = [];
  for (const i of rows) {
    const product = safeProduct(i.molecule_name); const known = product !== 'your product';
    const cas = i.cas_number && validCas(i.cas_number) ? i.cas_number : null;
    const missing = [];
    if (!known) missing.push('product name');
    if (!cas) missing.push(i.cas_number ? `CAS number (${i.cas_number} is not a valid number)` : 'CAS number');
    if (!(Number(i.quantity_requested) > 0)) missing.push('quantity');
    missing.push('specification or purity', 'documents the buyer needs', 'delivery country and terms');
    const ready = known && Number(i.quantity_requested) > 0;
    let ranked = []; let filings = 'read';
    if (ready) {
      const terms = SE.dmfTerms(product);
      const dmfRows = (await query(SE.SQL.dmf, terms).catch((e) => { filings = `not readable (${e.code || 'error'})`; return { rows: [] }; })).rows;
      // gmp_required is left at 0 so that an unverified GMP flag neither helps nor hurts a supplier here.
      ranked = SE.rankEvidence(SE.buildEvidence({ rfq: { gmp_required: 0 }, suppliers, replies, dmfRows }))
        .filter((r) => !HANDS_OFF.test(`${r.supplier.name} ${r.supplier.contact_email}`)).slice(0, TOP).map((r) => ({
          supplier_id: r.supplier.id, name: r.supplier.name, evidence: [
            r.dmfSafe.length ? `${r.dmfSafe.length} active US drug master file(s) for this product` : 'no US drug master file found',
            r.sent ? `answered ${r.replied} of ${r.sent} requests` : 'no request on record',
            r.supplier.gmp_certified ? 'GMP is claimed in our list but NOT verified' : 'no GMP claim in our list'],
          address: wrote.has(String(r.supplier.contact_email).toLowerCase()) ? 'has written to us from this address' : 'address NOT verified' }));
    }
    const draft = ready ? draftRequest({ product, cas, quantity: Number(i.quantity_requested), unit: i.quantity_unit || 'g' }) : null;
    const names = [i.buyer_name, i.buyer_email, i.buyer_company].filter((x) => x && String(x).trim().length > 2).map((x) => String(x).toLowerCase());
    if (draft && names.some((x) => `${draft.subject}\n${draft.body}`.toLowerCase().includes(x))) throw new Error(`enquiry ${i.id}: the draft would name the buyer`);
    out.push({ kind: 'supplier_rfq_draft', subject: `inquiry:${i.id}`, priority: 'HIGH', payload: { inquiry_id: i.id, molecule: known ? product : null, cas,
      ready, draft, missing, suppliers: ranked, drug_master_files: filings,
      task: ready ? `Review the draft quotation request for ${product} and choose the suppliers. Nothing has been sent.`
        : `The enquiry does not state enough to ask a supplier: ${missing.slice(0, 3).join(', ')}.` } });
  }
  return out;
}

// ── 2. REPLIES SIDE BY SIDE ──────────────────────────────────────────────────
//
// Ordered by how much of the evidence is there, then by price per kg within one currency. No winner is
// named: these are prices for goods, and freight, duty and handling are not in them.
async function optionItems(query) {
  const rows = (await query(`SELECT r.*, q.molecule_name FROM rfq_responses r JOIN rfq_requests q ON q.id=r.rfq_id
      WHERE q.status IN ('sent','responded','compared') ORDER BY q.created_at, r.id`)).rows;
  const by = new Map(); for (const r of rows) by.set(r.rfq_id, [...(by.get(r.rfq_id) || []), r]);
  return [...by].slice(0, MAX_PER_KIND + 1).map(([rfqId, list]) => {
    const options = list.map((r) => {
      const missing = [];
      if (!(Number(r.price_per_kg) > 0)) missing.push('price');
      if (!(Number(r.lead_time_days) > 0)) missing.push('lead time');
      if (!r.purity_offered) missing.push('purity');
      if (!r.coa_available) missing.push('certificate of analysis');
      if (!r.raw_response) missing.push('the supplier\'s own message');
      return { supplier: r.supplier_name, goods_price_per_kg: Number(r.price_per_kg) > 0 ? Number(r.price_per_kg) : null, currency: r.currency || null,
        lead_time_days: Number(r.lead_time_days) > 0 ? Number(r.lead_time_days) : null, purity: r.purity_offered || null, gmp_stated: r.gmp_status || null, missing };
    }).sort((a, b) => a.missing.length - b.missing.length || String(a.currency).localeCompare(String(b.currency))
      || (a.goods_price_per_kg ?? Infinity) - (b.goods_price_per_kg ?? Infinity) || String(a.supplier).localeCompare(String(b.supplier)));
    return { kind: 'supplier_options', subject: `rfq:${rfqId}`, priority: 'HIGH', payload: { rfq_id: rfqId, molecule: list[0].molecule_name, options,
      not_included: ['freight', 'duty', 'handling', 'fees'],
      task: `Compare ${options.length} supplier repl${options.length === 1 ? 'y' : 'ies'} for ${list[0].molecule_name}. Goods prices only; add documented freight and duty before any margin.` } };
  });
}

// ── 3. WHO HAS NOT ANSWERED ──────────────────────────────────────────────────
//
// From both records: requests PlayNexa sent, and letters a colleague sent from the sales mailbox.
async function overdueItems(query, now) {
  const rows = (await query(`SELECT s.id, s.name, s.contact_email, o.at, o.subject FROM suppliers s
      JOIN LATERAL (SELECT at, subject FROM (
          SELECT e.at, e.subject FROM communication_events e WHERE e.direction='out' AND e.kind IN ('sent','sent_by_person') AND e.inquiry_id IS NULL
            AND LOWER(s.contact_email) = ANY(string_to_array(LOWER(e.counterparty), ', '))
          UNION ALL SELECT l.sent_at::timestamptz, l.email_subject FROM supplier_outreach_log l
            WHERE l.supplier_id = s.id AND l.sent_at IS NOT NULL AND l.replied_at IS NULL AND l.status IN ('sent','no_response')) x
        ORDER BY at DESC LIMIT 1) o ON TRUE
      WHERE s.contact_email IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM communication_events r WHERE r.kind='supplier_message' AND LOWER(r.counterparty)=LOWER(s.contact_email) AND r.at > o.at)
        AND NOT EXISTS (SELECT 1 FROM supplier_outreach_log r WHERE r.supplier_id=s.id AND r.replied_at IS NOT NULL AND r.replied_at::timestamptz > o.at)
      ORDER BY o.at`)).rows;
  return rows.filter((r) => workingDaysSince(r.at, now) > OVERDUE_WORKING_DAYS && !HANDS_OFF.test(`${r.name} ${r.contact_email} ${r.subject}`))
    .slice(0, MAX_PER_KIND + 1).map((r) => {
      const day = new Date(r.at).toISOString().slice(0, 10);
      return { kind: 'supplier_reply_overdue', subject: `supplier:${r.id}`, priority: 'MEDIUM', payload: { supplier_id: r.id, supplier: r.name, last_written: day, about: r.subject || null,
        draft: { subject: r.subject ? `Re: ${String(r.subject).replace(/^(?:re:\s*)+/i, '')}` : 'Our quotation request',
          body: 'Dear Sales Team,\n\nCould you please let us know when we can expect your answer to our request below? If you cannot supply this product, a short reply is enough.\n\nKind regards,\nAbiozen Procurement' },
        task: `${r.name} has not answered our message of ${day}. Review the reminder. Nothing has been sent.` } };
    });
}

// ── THE RUN ──────────────────────────────────────────────────────────────────
async function runPreparation({ now = new Date() } = {}, deps = {}) {
  const query = q(deps);
  const out = { worked: false, prepared: 0, replaced: 0, unchanged: 0, settled: 0, truncated: [], failed: [], sent: 0 };
  // These tables carry no company, and belong to one. An agent assigned elsewhere, or to nobody, reads nothing.
  const co = await require('./financial-ownership').resolveCompanyForAgent(AGENT, { query });
  const owner = (await query('SELECT id FROM companies WHERE slug=$1', [OWNER_SLUG])).rows[0];
  if (!co.companyId || !owner || co.companyId !== owner.id) {
    out.refusal = co.refusal || 'not_the_owning_company';
    await note(query, 'procurement_preparation_refused', `${out.refusal}: ${co.detail || `${AGENT} is not assigned to ${OWNER_SLUG}`}`);
    return out;
  }
  const autonomy = deps.autonomy || require('../autonomy');
  const stopped = async () => {
    const s = await autonomy.checkStopped({ agent: AGENT, workflow: WORKFLOW }, { consequential: true });
    if (s) out.stopped = `${s.scope_type}:${s.scope_key || ''} ${s.reason || ''}`.trim();
    return !!s;
  };
  out.worked = true;
  for (const [kind, gather, why] of [
    ['supplier_rfq_draft', () => requestItems(query, deps), 'the buyer is no longer waiting for a cost'],
    ['supplier_options', () => optionItems(query), 'the request is closed'],
    ['supplier_reply_overdue', () => overdueItems(query, now), 'the supplier answered or was written to again']]) {
    if (await stopped()) break;
    let items;
    try { items = await gather(); } catch (e) { out.failed.push(`${kind}: ${e.message}`); continue; } // and nothing is settled on a failed read
    const cut = items.length > MAX_PER_KIND; if (cut) { out.truncated.push(kind); items = items.slice(0, MAX_PER_KIND); }
    for (const it of items) {
      if (await stopped()) break;
      try { out[await put(query, it.kind, it.subject, it.payload, it.priority)] += 1; } catch (e) { out.failed.push(`${kind} ${it.subject}: ${e.message}`); }
    }
    if (!out.stopped && !cut) {
      try { out.settled += await settle(query, kind, items.map((i) => i.subject), why); } catch (e) { out.failed.push(`${kind} settling: ${e.message}`); }
    }
    if (out.stopped) break;
  }
  await note(query, 'procurement_preparation_run', `prepared=${out.prepared} replaced=${out.replaced} unchanged=${out.unchanged} settled=${out.settled} `
    + `failed=${out.failed.length} sent=0${out.stopped ? ` STOPPED ${out.stopped}` : ''}${out.truncated.length ? ` more than ${MAX_PER_KIND}: ${out.truncated.join(', ')}` : ''}`);
  return out;
}

module.exports = { AGENT, WORKFLOW, KINDS, OVERDUE_WORKING_DAYS, MAX_PER_KIND, workingDaysSince, draftRequest, runPreparation };
