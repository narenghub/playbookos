// ── PROCUREMENT WORK THAT NEEDS NOBODY'S PERMISSION, BECAUSE NOTHING LEAVES ──
//
// Founder, 23 Dec 2026: the hold is on SENDING, not on reading, ranking, monitoring or preparing. Until now
// both procurement jobs mixed the two, so both stayed stopped, and people carried the work between agents.
//
//   supplier_rfq_draft      for every buyer waiting on a cost: a draft request and the suppliers, ranked
//   supplier_options        for every request with replies: the replies side by side, with what is missing
//   supplier_reply_overdue  for every single request a supplier has not answered: since when, and a draft reminder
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
const { statedQuantity } = require('../quantity-unit');
const SE = require('./supplier-evidence');

const AGENT = 'procurement-agent'; const WORKFLOW = 'procurement-preparation-hourly'; const OWNER_SLUG = 'abiozen';
const KINDS = Object.freeze(['supplier_rfq_draft', 'supplier_options', 'supplier_reply_overdue']);
const OVERDUE_WORKING_DAYS = 3; const TOP = 5;
// Each run prepares up to 50 of a kind and continues where the last one stopped. Pages are read from the
// database in one fixed order, so there is no list to outgrow; these only bound the work of one run.
const PAGE = 50; const MAX_PER_KIND = 50; const MAX_LOOKED_AT = 1000; const MAX_SETTLE_CHECKS = 1000;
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
  const id = crypto.randomUUID(); const waiting = last && last.status === 'pending' ? last.id : null;
  // One statement: the old item is replaced and the new one written, or neither. When two runs do this at once,
  // the second finds nothing left to replace and writes nothing, so no old item can point at a new one that
  // was never written.
  const made = await query(`WITH gone AS (UPDATE approval_queue SET status='superseded', superseded_by=$1, notes='the facts changed; replaced by a newer item'
        WHERE id=$7::text AND status='pending' RETURNING id)
      INSERT INTO approval_queue (id, agent_name, action_type, action_payload, status, priority, subject_key, created_at)
      SELECT $1,$2,$3,$4,'pending',$5,$6,NOW() WHERE $7::text IS NULL OR EXISTS (SELECT 1 FROM gone)
      ON CONFLICT (action_type, subject_key) WHERE status='pending' AND subject_key IS NOT NULL DO NOTHING RETURNING id`,
  [id, AGENT, kind, JSON.stringify({ ...payload, digest }), priority, subject, waiting]);
  if (!made.rows.length) return 'unchanged'; // another run wrote it a moment ago
  await note(query, waiting ? 'procurement_item_replaced' : 'procurement_item_prepared', `${kind} ${subject}: ${payload.task}`);
  return waiting ? 'replaced' : 'prepared';
}

/** Items whose reason has gone leave the queue, with the reason kept. Each waiting item is asked about by
 * itself: is THIS request still open? No list is compared, so nothing can be settled because a list was short.
 * An item changed since it was read is left alone, and so is one whose question could not be answered. */
async function settle(query, kind, source, why, stopped, out) {
  const cursor = `${kind}/settle`; let looked = 0; let at = await placeOf(query, cursor); const start = at; let wrapped = false;
  while (looked < MAX_SETTLE_CHECKS) {
    if (await stopped()) return;
    const items = (await query(`SELECT id, subject_key FROM approval_queue WHERE action_type=$1 AND status='pending' AND agent_name=$2
        AND subject_key COLLATE "C" > $3 AND ($4::text IS NULL OR subject_key COLLATE "C" <= $4)
        ORDER BY subject_key COLLATE "C" LIMIT ${PAGE}`, [kind, AGENT, at, wrapped ? start : null])).rows;
    if (!items.length) {
      if (!await movePlace(query, cursor, at, '') || wrapped || !start) return;
      at = ''; wrapped = true; continue;
    }
    const open = await source.still(items.map((x) => x.subject_key));
    for (const x of items.filter((y) => !open.has(y.subject_key))) {
      const gone = (await query(`UPDATE approval_queue SET status='superseded', notes=$2 WHERE id=$1 AND status='pending' RETURNING subject_key`, [x.id, why])).rows[0];
      if (gone) { out.settled += 1; await note(query, 'procurement_item_settled', `${kind} ${gone.subject_key}: ${why}`); }
    }
    looked += items.length; const next = items[items.length - 1].subject_key;
    if (!await movePlace(query, cursor, at, next)) return; // another run is doing this
    at = next;
  }
}

/** A plain query as a source: pages after a subject, and which of these subjects are still in it. */
const sqlSource = (query, sql) => ({
  page: async (after, upTo) => (await query(`SELECT * FROM (${sql}) x WHERE subject COLLATE "C" > $1 AND ($2::text IS NULL OR subject COLLATE "C" <= $2)
      ORDER BY subject COLLATE "C" LIMIT ${PAGE}`, [after, upTo])).rows,
  still: async (subjects) => new Set((await query(`SELECT subject FROM (${sql}) x WHERE subject = ANY($1)`, [subjects])).rows.map((x) => x.subject)),
  count: async () => (await query(`SELECT COUNT(*)::int AS n FROM (${sql}) x`)).rows[0].n,
});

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

// Not while its two deliveries contradict each other: the draft would repeat one of the two amounts.
const OPEN_REQUESTS = `SELECT 'inquiry:' || i.id AS subject, i.id, i.molecule_name, i.cas_number, i.quantity_requested,
      i.quantity_unit, i.buyer_name, i.buyer_email, i.buyer_company FROM inquiries i
      WHERE i.status NOT IN ('closed','spam','test_data') AND COALESCE(i.handling,'agent') <> 'stopped'
        AND EXISTS (SELECT 1 FROM approval_queue a WHERE a.action_type='source_for_inquiry' AND a.status='pending' AND a.subject_key='inquiry:' || i.id)
        AND NOT EXISTS (SELECT 1 FROM approval_queue d WHERE d.action_type='enquiry_details_differ' AND d.status='pending' AND d.subject_key='inquiry:' || i.id)`;

/** Prepares one enquiry. What every item needs is read once per run. */
async function requestBuilder(query) {
  const suppliers = (await query(SE.SQL.suppliers)).rows; const replies = (await query(SE.SQL.replies)).rows;
  const wrote = new Set((await query(`SELECT DISTINCT LOWER(counterparty) AS a FROM communication_events WHERE kind='supplier_message'
      UNION SELECT LOWER(email_sent_to) FROM supplier_outreach_log WHERE replied_at IS NOT NULL`)).rows.map((r) => r.a));
  return async (i) => {
    const product = safeProduct(i.molecule_name); const known = product !== 'your product';
    const cas = i.cas_number && validCas(i.cas_number) ? i.cas_number : null;
    const missing = [];
    if (!known) missing.push('product name');
    if (!cas) missing.push(i.cas_number ? `CAS number (${i.cas_number} is not a valid number)` : 'CAS number');
    // A quantity without a unit is not a quantity: grams and kilograms are a thousandfold apart.
    const { quantity, unit } = statedQuantity(i.quantity_requested, i.quantity_unit);
    if (quantity === null) missing.push('quantity');
    if (unit === null) missing.push('unit of the quantity');
    missing.push('specification or purity', 'documents the buyer needs', 'delivery country and terms');
    const ready = known && quantity !== null && unit !== null;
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
    const draft = ready ? draftRequest({ product, cas, quantity, unit }) : null;
    const names = [i.buyer_name, i.buyer_email, i.buyer_company].filter((x) => x && String(x).trim().length > 2).map((x) => String(x).toLowerCase());
    if (draft && names.some((x) => `${draft.subject}\n${draft.body}`.toLowerCase().includes(x))) throw new Error(`enquiry ${i.id}: the draft would name the buyer`);
    return { kind: 'supplier_rfq_draft', subject: i.subject, priority: 'HIGH', payload: { inquiry_id: i.id, molecule: known ? product : null, cas,
      ready, draft, missing, suppliers: ranked, drug_master_files: filings,
      task: ready ? `Review the draft quotation request for ${product} and choose the suppliers. Nothing has been sent.`
        : `The enquiry does not state enough to ask a supplier: ${missing.slice(0, 4).join(', ')}.` } };
  };
}

// ── 2. REPLIES SIDE BY SIDE ──────────────────────────────────────────────────
//
// Ordered by how much of the evidence is there, then by price per kg within one currency. No winner is
// named: these are prices for goods, and freight, duty and handling are not in them.
const OPEN_OPTIONS = `SELECT 'rfq:' || q.id AS subject, q.id, q.molecule_name FROM rfq_requests q
      WHERE q.status IN ('sent','responded','compared') AND EXISTS (SELECT 1 FROM rfq_responses r WHERE r.rfq_id=q.id)`;
function optionBuilder(query) {
  return async (rfq) => {
    const list = (await query('SELECT * FROM rfq_responses WHERE rfq_id=$1 ORDER BY id', [rfq.id])).rows;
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
    return { kind: 'supplier_options', subject: rfq.subject, priority: 'HIGH', payload: { rfq_id: rfq.id, molecule: rfq.molecule_name, options,
      not_included: ['freight', 'duty', 'handling', 'fees'],
      task: `Compare ${options.length} supplier repl${options.length === 1 ? 'y' : 'ies'} for ${rfq.molecule_name}. Goods prices only; add documented freight and duty before any margin.` } };
  };
}

// ── 3. WHO HAS NOT ANSWERED ──────────────────────────────────────────────────
//
// ONE ITEM PER REQUEST, not per supplier. Two open requests to one supplier are two questions, and an answer to
// one says nothing about the other. A request counts as answered only by something tied to that request:
//
//   sent by PlayNexa for an RFQ    a reply recorded against that RFQ and that supplier
//   written from the mailbox       a verified message in the same mail thread, from that supplier
//
// Anything else the supplier wrote since is shown beside the request as possibly related, for a person to
// judge. It never closes one. A letter with no thread on record cannot be matched at all, and says so.
const SHARED_MAIL = /^(?:gmail|googlemail|yahoo|outlook|hotmail|live|icloud|aol|proton|protonmail|gmx|163|126|qq|rediffmail)\./;
const domainOf = (a) => String(a || '').toLowerCase().split('@')[1] || '';
/** The same sender, or a colleague at the same company. A shared mail provider is not a company. */
const sameSide = (from, addresses) => addresses.some((a) => a === String(from).toLowerCase()
  || (domainOf(a) && domainOf(a) === domainOf(from) && !SHARED_MAIL.test(domainOf(a))));

// Our own letters to a supplier that no RFQ record already covers.
const LETTERS = `SELECT e.id, e.at, e.subject AS about, LOWER(e.counterparty) AS who, e.thread_ref,
        CASE WHEN e.thread_ref IS NOT NULL THEN 'thread:' || e.thread_ref ELSE 'letter:' || e.id END AS subject
      FROM communication_events e WHERE e.inquiry_id IS NULL AND e.direction='out'
        AND (e.kind='sent_by_person' OR (e.kind='sent' AND NOT EXISTS (SELECT 1 FROM supplier_outreach_log l WHERE l.approval_id=e.approval_id)))
        AND EXISTS (SELECT 1 FROM suppliers s WHERE LOWER(s.contact_email) = ANY(string_to_array(LOWER(e.counterparty), ', ')))`;
const RFQS_ASKED = `SELECT 'rfq:' || l.rfq_id || ':' || l.supplier_id AS subject, l.rfq_id, l.supplier_id, s.name, l.sent_at::timestamptz AS at, l.email_subject AS about,
        LOWER(COALESCE(l.email_sent_to, s.contact_email)) AS address
      FROM supplier_outreach_log l JOIN suppliers s ON s.id=l.supplier_id LEFT JOIN rfq_requests q ON q.id=l.rfq_id
      WHERE l.sent_at IS NOT NULL AND l.replied_at IS NULL AND l.status IN ('sent','no_response') AND l.rfq_id IS NOT NULL
        AND COALESCE(q.status,'sent') NOT IN ('approved','ordered')
        AND NOT EXISTS (SELECT 1 FROM rfq_responses r WHERE r.rfq_id=l.rfq_id
          AND (r.supplier_id=l.supplier_id OR (r.supplier_id IS NULL AND LOWER(r.supplier_name)=LOWER(s.name))))`;
// Old enough that it could be overdue. Whether it is, and whether it was answered, is decided one by one below.
const ASKED = `SELECT subject FROM (SELECT subject, MAX(at) AS at FROM (${RFQS_ASKED}) r GROUP BY subject
      UNION ALL SELECT subject, MAX(at) AS at FROM (${LETTERS}) m GROUP BY subject) a WHERE at < $AT::timestamptz - INTERVAL '3 days'`;

/** This one request, if the supplier still owes an answer to it; otherwise null. */
async function overdueRequest(query, subject, now) {
  let t;
  if (subject.startsWith('rfq:')) {
    const asked = (await query(`SELECT * FROM (${RFQS_ASKED}) r WHERE subject=$1 ORDER BY at`, [subject])).rows; const r = asked[asked.length - 1];
    if (!r) return null;
    t = { subject, supplier_id: r.supplier_id, supplier: r.name, at: r.at, about: r.about, addresses: [...new Set(asked.map((x) => x.address))], matched_by: 'the RFQ', rfq_id: r.rfq_id };
  } else {
    const sent = (await query(`SELECT * FROM (${LETTERS}) m WHERE subject=$1 ORDER BY at, id`, [subject])).rows; const m = sent[sent.length - 1];
    if (!m) return null;
    const list = String(m.who).split(', ');
    const s = (await query(`SELECT id, name FROM suppliers WHERE LOWER(contact_email) = ANY($1) ORDER BY array_position($1, LOWER(contact_email)), id LIMIT 1`, [list])).rows[0];
    if (!s) return null;
    t = { subject, thread: m.thread_ref, supplier_id: s.id, supplier: s.name, at: m.at, about: (sent.find((x) => x.about) || {}).about,
      addresses: [...new Set(sent.flatMap((x) => String(x.who).split(', ')))], matched_by: m.thread_ref ? 'the mail thread' : null };
  }
  if (!(workingDaysSince(t.at, now) > OVERDUE_WORKING_DAYS) || HANDS_OFF.test(`${t.supplier} ${t.addresses.join(' ')} ${t.about}`)) return null;
  if (t.thread) {
    const answers = (await query(`SELECT DISTINCT LOWER(counterparty) AS who FROM communication_events WHERE inquiry_id IS NULL AND direction='in'
        AND kind='supplier_message' AND thread_ref=$1 AND at > $2`, [t.thread, t.at])).rows;
    if (answers.some((m) => sameSide(m.who, t.addresses))) return null;
  }
  // What else this supplier wrote since. In another thread of ours it answers that one, unless nobody could verify who wrote it.
  const companies = [...new Set(t.addresses.map(domainOf))].filter((d) => d && !SHARED_MAIL.test(d));
  const related = (await query(`SELECT at, kind, LOWER(counterparty) AS who, subject FROM communication_events e WHERE inquiry_id IS NULL AND direction='in'
      AND kind IN ('supplier_message','supplier_unverified') AND at > $1
      AND (LOWER(counterparty) = ANY($2) OR SPLIT_PART(LOWER(counterparty), '@', 2) = ANY($3))
      AND (thread_ref IS NULL OR (thread_ref=$4 AND kind='supplier_unverified') OR NOT EXISTS (SELECT 1 FROM (${LETTERS}) o WHERE o.thread_ref=e.thread_ref))
      ORDER BY at DESC, id DESC LIMIT 3`, [t.at, t.addresses, companies, t.thread || null])).rows.reverse();
  t.related = related.map((m) => ({ received: new Date(m.at).toISOString().slice(0, 10), from: m.who, subject: m.subject, sender_verified: m.kind === 'supplier_message' }));
  return t;
}
function overdueSource(query, now) {
  const sql = ASKED.replace('$AT', `'${now.toISOString()}'`); const all = sqlSource(query, sql);
  return { ...all, // the page holds candidates; the builder answers null for one that is not overdue
    still: async (subjects) => { const open = new Set(); for (const x of subjects) if (await overdueRequest(query, x, now)) open.add(x); return open; } };
}
const overdueBuilder = (query, now) => async ({ subject }) => {
  const r = await overdueRequest(query, subject, now); if (!r) return null;
  const day = new Date(r.at).toISOString().slice(0, 10);
  return { kind: 'supplier_reply_overdue', subject: r.subject, priority: 'MEDIUM', payload: { supplier_id: r.supplier_id, supplier: r.supplier, rfq_id: r.rfq_id || null,
    last_written: day, about: r.about || null, answered_only_by: r.matched_by ? `a reply matched by ${r.matched_by}` : 'nothing: this letter has no mail thread on record, so a person must check',
    possibly_related: r.related,
    draft: { subject: r.about ? `Re: ${String(r.about).replace(/^(?:re:\s*)+/i, '')}` : 'Our quotation request',
      body: 'Dear Sales Team,\n\nCould you please let us know when we can expect your answer to our request below? If you cannot supply this product, a short reply is enough.\n\nKind regards,\nAbiozen Procurement' },
    task: `${r.supplier} has not answered our message of ${day}${r.about ? ` (${r.about})` : ''}. ${r.related.length ? 'They wrote about something since; check whether it answers this. ' : ''}Review the reminder. Nothing has been sent.` } };
};

// ── WHERE THE LAST RUN STOPPED ───────────────────────────────────────────────
//
// Subjects are taken in one fixed order, starting after the last one handled and beginning again at the end, so
// every item is reached however many there are and however long the first ones stay open. The place is moved
// after each item, and only by the run that still holds it: when two runs meet, the second stops, so the place
// never goes backwards. A crash repeats at most one item, and repeating is harmless. A failing item is passed,
// reported, and met again on the next round, so it cannot hold up the others.
async function placeOf(query, kind) {
  await query(`INSERT INTO procurement_preparation_state (kind, last_subject) VALUES ($1,'') ON CONFLICT (kind) DO NOTHING`, [kind]);
  return (await query('SELECT last_subject FROM procurement_preparation_state WHERE kind=$1', [kind])).rows[0].last_subject;
}
const movePlace = async (query, kind, from, to) => (await query(`UPDATE procurement_preparation_state SET last_subject=$3, updated_at=NOW()
    WHERE kind=$1 AND last_subject=$2 RETURNING kind`, [kind, from, to])).rows.length > 0;

/** Take the next items of one kind. Ends after 50 prepared or looked over, one full round, a stop, or another run. */
async function takeTurn(query, kind, source, build, stopped, out) {
  let at = await placeOf(query, kind); const start = at; let wrapped = false; let looked = 0; let built = 0;
  while (built < MAX_PER_KIND && looked < MAX_LOOKED_AT) {
    const rows = await source.page(at, wrapped ? start : null);
    if (!rows.length) { if (wrapped || !start) break; if (!await movePlace(query, kind, at, '')) { out.yielded.push(kind); break; } at = ''; wrapped = true; continue; }
    for (const row of rows) {
      if (built >= MAX_PER_KIND || await stopped()) return looked;
      try { const it = await build(row); if (it) { built += 1; out[await put(query, it.kind, it.subject, it.payload, it.priority)] += 1; } } catch (e) { built += 1; out.failed.push(`${kind} ${row.subject}: ${e.message}`); }
      if (!await movePlace(query, kind, at, row.subject)) { out.yielded.push(kind); return looked; }
      at = row.subject; looked += 1;
    }
  }
  return looked;
}

// ── THE RUN ──────────────────────────────────────────────────────────────────
async function runPreparation({ now = new Date() } = {}, deps = {}) {
  const query = q(deps);
  const out = { worked: false, prepared: 0, replaced: 0, unchanged: 0, settled: 0, visited: {}, yielded: [], failed: [], sent: 0 };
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
  for (const [kind, source, builder, why] of [
    ['supplier_rfq_draft', sqlSource(query, OPEN_REQUESTS), requestBuilder, 'the buyer is no longer waiting for a cost, or a person must first compare the details'],
    ['supplier_options', sqlSource(query, OPEN_OPTIONS), optionBuilder, 'the request is closed'],
    ['supplier_reply_overdue', overdueSource(query, now), overdueBuilder, 'this request was answered, or written to again']]) {
    if (await stopped()) break;
    try {
      const total = await source.count();
      const looked = total ? await takeTurn(query, kind, source, await builder(query, now), stopped, out) : 0;
      out.visited[kind] = `${looked} of ${total}`;
    } catch (e) { out.failed.push(`${kind}: ${e.message}`); continue; }
    if (out.stopped) break;
    try { await settle(query, kind, source, why, stopped, out); } catch (e) { out.failed.push(`${kind} settling: ${e.message}`); }
  }
  await note(query, 'procurement_preparation_run', `prepared=${out.prepared} replaced=${out.replaced} unchanged=${out.unchanged} settled=${out.settled} `
    + `failed=${out.failed.length} sent=0 looked at ${Object.entries(out.visited).map(([k, v]) => `${k} ${v}`).join(', ')}${out.stopped ? ` STOPPED ${out.stopped}` : ''}`);
  return out;
}

module.exports = { AGENT, WORKFLOW, KINDS, OVERDUE_WORKING_DAYS, MAX_PER_KIND, workingDaysSince, draftRequest, runPreparation };
