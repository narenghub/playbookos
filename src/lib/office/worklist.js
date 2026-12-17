// ── THE HUMAN COMMERCIAL WORKLIST ───────────────────────────────────────────
//
//   const w = await buildWorklist(ctx, { now, deps });
//
// Directive §3 (P0): "Provide a unified worklist for: qualified leads, interested customer
// responses, customer appointments, RFQs and quotations, orders requiring attention, commercial
// exceptions, overdue follow-ups… Each opportunity must have verified customer information,
// qualification evidence, communication history, recommended next action, assigned employee,
// deadline and commercial status."
//
// ── WHAT ALREADY EXISTED, AND WHY THIS IS NOT A SECOND QUEUE ────────────────
//
// src/lib/office/decision-queue.js is already "ONE PLACE FOR EVERYTHING WAITING ON A HUMAN" across
// seven stores, and decision-sources.js holds one read function per store. That queue answers
// "what needs a DECISION" — approvals, agent proposals, review tasks, daily tasks, contracts,
// buyers awaiting a reply, escalations.
//
// §3 asks a different question: "what COMMERCIAL work does a person owe, and on which customer".
// The two overlap on buyers-awaiting-reply and escalations, and they diverge everywhere else: a
// qualified lead needs no decision, it needs calling.
//
// So this composes rather than replaces. `awaitingBuyers` is imported from decision-sources
// because it is already THE definition of "a buyer is waiting", and a second definition here would
// be the thing that makes two surfaces disagree. The follow-up threshold comes from
// commercial-thresholds.js for the same reason.
//
// ── READ-ONLY, AND ONE WRITE IT MUST NEVER MAKE ─────────────────────────────
//
// Nothing here writes. That matters especially for `leads.status`: it is ALREADY another system's
// lifecycle (src/lib/outreach/registry.js: "leads.status ALREADY IS an outreach lifecycle — new →
// contacted → qualified → closed") and sales-agent.js groups the sales pipeline by it. Reading it
// is correct; writing it from the office would silently rewrite another product's pipeline.
//
// ── A CATEGORY WITH NO STORE IS REPORTED, NOT INVENTED ──────────────────────
//
// §3 lists "customer appointments". There is NO appointments table anywhere in this codebase —
// checked, not assumed. A read surface must not invent a store, and filling that category with an
// empty array would report "no appointments" when the truth is "nothing records appointments". It
// is returned as `unavailable` with the reason, which is the one honest answer.
'use strict';

const { awaitingBuyers } = require('./decision-sources');
const { FOLLOW_UP_SILENCE_DAYS, PROSPECT_APPROVAL_DAYS } = require('./commercial-thresholds');
const { assertContext } = require('./context');
// The kernel accessor. office_exceptions is scoped in scope.js and nowhere else — see
// commercialExceptions below for why this module does not write that predicate itself.
const SCOPE = require('./scope');

// Per-category row cap. The worklist is something a person reads top-to-bottom; an uncapped read
// is a page nobody finishes and a query that degrades as the business grows.
const CAP = 50;

const CATEGORIES = Object.freeze([
  'qualified_lead',
  'customer_response',
  'appointment',
  'quotation',
  'order_attention',
  'commercial_exception',
  'overdue_follow_up',
]);

const DAY_MS = 86400000;

// ── PURE HELPERS ────────────────────────────────────────────────────────────

// Read a timestamp that may be a Date, an ISO string, or Postgres's own TEXT rendering
// ('2026-12-01 01:30:00.123456+00' — several of these tables declare created_at as TEXT).
// Returns null rather than an Invalid Date, so a comparison downstream cannot silently be false.
//
// ── ONE NORMALISATION, AND THE TWO BUGS THAT GOT IT DOWN TO ONE ─────────────
//
// FIRST BUG. This read `new Date(String(v).replace(' ', 'T'))`. That looks like making a Postgres
// timestamp more standard and does the opposite: '2026-11-20 10:00:00+00' parses correctly as-is
// through V8's lenient fallback, but rewriting it to '2026-11-20T10:00:00+00' makes it look like
// ISO 8601 carrying a malformed offset — ISO wants '+00:00' — so the strict path rejects it and
// the result came back Invalid.
//
// Postgres writes exactly that form for every row a `NOW()` default touches, so the consequence
// was not an edge case: EVERY age would have been null, severityFor would have answered `unknown`
// for every item, nothing would ever have been flagged urgent or due, and overdueFollowUps would
// have returned zero rows in perpetuity while conversations went cold — a worklist that lists work
// and can never say anything is late. Caught by running the readers against real Postgres
// (scripts/check-worklist-sql.js), not by reading this function.
//
// SECOND BUG, and the more interesting one. The fix was a LADDER of four candidate spellings tried
// in turn. Mutation testing then broke individual rungs and nothing went red — because three of
// the four were dead. Measured against eight real timestamp forms, the single expression below
// returns the same instant the whole ladder did, every time. A redundant rung in a parser is worse
// than no rung: it reads as another case handled, it handles nothing, and the next person to touch
// it believes it. So the ladder is gone and what is left is load-bearing — which is also why any
// mutation of this line is now caught.
function at(v) {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;

  const s = String(v).trim();
  if (!s) return null;

  // ONE normalisation, because exactly one does any work. Padding a bare-hour offset to +HH:MM is
  // the whole of it: measured across eight real timestamp forms — Postgres TEXT with and without
  // fractional seconds, space-separated with no offset, ISO with Z, ISO with a bare offset, ISO
  // with +05:30, and a compact +0530 — this single expression returns the same instant the longer
  // ladder did, for every one of them.
  //
  // AND ONE EXPLICIT ZONE. A timestamp that carries no offset and no Z ('2026-11-20 10:00:00') is
  // read by V8 as the MACHINE's local time — so the same row was 10:00Z on a UTC server and 16:00Z
  // on a laptop in Chicago, and the gate passed or failed by where it ran. These columns are
  // written by Postgres NOW() in a UTC session, so an offset-less value is UTC, and says so here
  // rather than inheriting whatever TZ the process happens to have.
  // The bare-hour offset is padded only AFTER a time of day: a date-only '2026-11-20' also ends in
  // '-NN', and padding it gave '2026-11-20:00', which does not parse (at() returned null).
  let norm = s.replace(/(\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)([+-]\d{2})$/, '$1$2:00');
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(norm)) norm = norm.replace(' ', 'T') + 'Z';
  const d = new Date(norm);
  return Number.isNaN(d.getTime()) ? null : d;
}

// A money or quantity column, or null when there is no number to report.
//
// node-postgres hands REAL and NUMERIC columns back as STRINGS, so `typeof v === 'number'` alone
// silently drops every value this reads. And `Number(v) || null` — the shorter form — turns a
// genuine 0 into null and NaN into null without distinguishing them. This accepts numeric strings,
// keeps 0 as 0, and refuses anything that is not a finite number.
function num(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// The row cap, as ONE definition. It is interpolated directly into SQL (a LIMIT cannot be a bound
// parameter in these statements), so a value that is not a plain integer is not merely a bug — it is
// the shape of an injection. Five hand-written copies of the same clamp are five chances for the
// sixth to be written without it.
function safeLimit(limit) {
  // null and undefined mean "no limit was given", which must fall back to the default — NOT to one
  // row. `Number(null) === 0` is the trap: without this line a null limit floors to 0, clamps up to
  // 1, and a caller who passed nothing gets a single-row category that looks like a near-empty
  // business. This codebase has been bitten by that coercion repeatedly, so it is named here.
  if (limit === null || limit === undefined || limit === '') return CAP;
  const n = Math.floor(Number(limit));
  return Number.isFinite(n) ? Math.max(1, Math.min(200, n)) : CAP;
}

function ageDays(from, now) {
  const a = at(from);
  const b = at(now);
  if (!a || !b) return null;          // unparseable is UNKNOWN, never 0 days old
  return Math.floor((b - a) / DAY_MS);
}

function state(e) {
  const code = e && e.code;
  if (code === '42P01' || code === '42703') {
    return { state: 'absent', detail: code === '42P01'
      ? 'the table does not exist in this database'
      : 'a column this read needs does not exist' };
  }
  return { state: 'unreadable', detail: (e && e.message) || 'the read failed' };
}

/**
 * Severity for an item, from its own age against the category's expectation.
 *
 * `unknown` is a real answer and is NOT folded into `ok`: an item whose age cannot be established
 * is one nobody can say is on time, and sorting it as fine is how it stays unworked.
 */
function severityFor({ ageDays: age, overdueAfterDays }) {
  if (age === null || age === undefined) return 'unknown';
  if (typeof overdueAfterDays !== 'number') return 'ok';
  if (age >= overdueAfterDays * 2) return 'urgent';
  if (age >= overdueAfterDays) return 'due';
  return 'ok';
}

// Order: urgent first, then due, then unknown, then ok — and WITHIN a band, oldest first.
// `unknown` sits above `ok` deliberately: an item nobody can age is more likely to be forgotten
// than one that is demonstrably fine.
const SEVERITY_RANK = Object.freeze({ urgent: 0, due: 1, unknown: 2, ok: 3 });

function compareItems(a, b) {
  const s = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
  if (s) return s;
  const aa = typeof a.age_days === 'number' ? a.age_days : -1;
  const ba = typeof b.age_days === 'number' ? b.age_days : -1;
  if (ba !== aa) return ba - aa;
  return String(a.id).localeCompare(String(b.id));  // stable, so two reads agree
}

/**
 * Normalise one record into the shape §3 requires.
 *
 * Every field §3 names is present, and a field we cannot establish is `null` with the reason
 * carried in `missing` — rather than an empty string, which reads as "nobody has a name".
 */
function makeItem(raw, now) {
  if (!raw || !raw.id) throw new Error('a worklist item needs an id: without one a page cannot key it');
  if (!CATEGORIES.includes(raw.category)) {
    throw new Error(`unknown worklist category "${raw.category}" — add it to CATEGORIES deliberately`);
  }
  const age = ageDays(raw.since, now);
  // A source may hand over a verdict the DATABASE already reached — office_exceptions carries
  // its own sla_hours and scope.js evaluates `sla_breached` in SQL against it. Where that exists
  // it wins, because recomputing it from a timestamp in JS is how the two answers come to differ.
  // It can only ESCALATE: an override is honoured when the age-derived verdict is softer, never
  // to talk an item down from urgent.
  const derived = severityFor({ ageDays: age, overdueAfterDays: raw.overdueAfterDays });
  const override = raw.severityOverride || null;
  const severity = (override && SEVERITY_RANK[override] !== undefined
    && SEVERITY_RANK[override] < (SEVERITY_RANK[derived] ?? 9)) ? override : derived;
  const missing = [];
  if (!raw.customer || !(raw.customer.company || raw.customer.name)) missing.push('customer_identity');
  if (!raw.customer || !raw.customer.email) missing.push('customer_email');
  if (!raw.qualification_evidence) missing.push('qualification_evidence');
  if (!raw.assigned_to) missing.push('assigned_employee');

  return {
    id: String(raw.id),
    category: raw.category,
    title: String(raw.title || '').trim() || `${raw.category} ${raw.id}`,
    customer: {
      name: (raw.customer && raw.customer.name) || null,
      company: (raw.customer && raw.customer.company) || null,
      email: (raw.customer && raw.customer.email) || null,
    },
    // What makes this worth a person's time, taken from the record rather than asserted.
    qualification_evidence: raw.qualification_evidence || null,
    // The communication trail we actually hold. `last_contact_at` is null when unknown, which is
    // different from "never contacted" — stated in `missing` rather than implied by a null.
    communication: {
      last_contact_at: at(raw.since) ? at(raw.since).toISOString() : null,
      excerpt: raw.excerpt || null,
      source: raw.source || null,
    },
    // NEVER invented. Each source derives this from the record's own state by an explicit rule,
    // and a record whose state implies nothing gets null rather than a guess.
    next_action: raw.next_action || null,
    assigned_to: raw.assigned_to || null,
    deadline: at(raw.deadline) ? at(raw.deadline).toISOString() : null,
    commercial_status: raw.commercial_status || null,
    value_usd: num(raw.value_usd),
    age_days: age,
    severity,
    where: raw.where || null,
    missing,
  };
}

// ── THE SOURCES ─────────────────────────────────────────────────────────────
//
// One function per store, each never throwing: a category that cannot be read returns its STATE,
// so the worklist can say "I could not look" instead of showing an empty list.

const q = (deps) => (deps && deps.query) || require('../db').query;

// 1. QUALIFIED LEADS — leads the outreach system has classified and nobody has closed.
// `classification` (HOT/WARM/COLD) is the qualification evidence; `status` is another system's
// lifecycle and is READ ONLY here.
async function qualifiedLeads(ctx, { now, limit = CAP, deps = {} } = {}) {
  try {
    const r = await q(deps)(
      `SELECT id, contact_name, company, email, classification, reply_text, assigned_to,
              status, estimated_value, updated_at, created_at
         FROM leads
        WHERE status IN ('new', 'contacted', 'qualified')
        ORDER BY CASE classification WHEN 'HOT' THEN 0 WHEN 'WARM' THEN 1 ELSE 2 END,
                 created_at DESC
        LIMIT ${safeLimit(limit)}`);
    const items = (r.rows || []).map((row) => makeItem({
      id: `lead-${row.id}`,
      category: 'qualified_lead',
      title: `${row.company || row.contact_name || 'Unnamed lead'}`
        + (row.classification ? ` — ${row.classification}` : ''),
      customer: { name: row.contact_name, company: row.company, email: row.email },
      qualification_evidence: row.classification
        ? `classified ${row.classification} by the outreach reply classifier`
        : null,
      excerpt: row.reply_text ? String(row.reply_text).slice(0, 300) : null,
      source: 'leads',
      // Derived from the record's own status, not invented.
      next_action: row.status === 'qualified' ? 'Call to scope the requirement'
        : row.status === 'contacted' ? 'Follow up on the reply'
        : 'Make first contact',
      assigned_to: row.assigned_to || null,
      commercial_status: row.status || null,
      value_usd: num(row.estimated_value),
      since: row.updated_at || row.created_at,
      overdueAfterDays: FOLLOW_UP_SILENCE_DAYS,
      where: { page: 'leads', id: row.id },
    }, now));
    return { state: 'counted', items };
  } catch (e) { return Object.assign({ items: [] }, state(e)); }
}

// 1b. DISCOVERED PROSPECTS — the output of the discovery pipeline, made visible to a person.
//
// ── WHY THIS EXISTS: 100 PROSPECTS THAT NOBODY COULD SEE ────────────────────
//
// The discovery pipeline writes research_organizations → research_contacts → research_outreach.
// The ONLY producer of a `leads` row in this codebase is sales-agent.js, and it creates one from an
// Apollo REPLY — so a lead exists only after a prospect has already written back.
//
// The consequence was that discovery and the human worklist never met. A run could identify a
// hundred sponsors, enrich twenty-five verified purchasing contacts and write twenty-five pitches,
// and the "qualified leads" a person opens would still read zero. The seven-day objective's three
// numbers would all have been satisfied in tables no human surface reads.
//
// So they are surfaced here, in the category a person already looks in, labelled by source so the
// two kinds are never confused: `leads` means somebody replied to us; `research_contacts` means we
// found them and have not spoken yet.
//
// ── HOW IT IS SCOPED, AND WHAT IT USED TO DO INSTEAD ────────────────────────
//
// This read used to refuse. research_organizations, research_contacts and research_outreach carried
// no company_id, so rather than scope by a column that was not there it asked whether more than one
// company was active and returned `unavailable` when the answer was yes — going dark on the day the
// risk appeared instead of quietly widening.
//
// That refusal is now unnecessary, and it is removed rather than left standing as decoration.
// research_prospects records which company owns which discovered contact, and
// scope.listOwnedProspects owns the predicate — so the boundary is a real join rather than a
// head-count of tenants. The directory itself stays global on purpose (the Apollo keys are UNIQUE
// on the real-world identity, and re-enriching one purchasing manager per company would spend a
// credit to store a fact we already hold); what is owned is the RELATIONSHIP.
//
// A contact with no live ownership row is owned by nobody and reaches no company's worklist. That
// is the quarantine, and it is the absence of a row rather than a status column that could drift
// out of step with one.
async function discoveredProspects(ctx, { now, limit = CAP, deps = {} } = {}) {
  try {
    const rows = await SCOPE.listOwnedProspects(ctx, { limit: safeLimit(limit) }, deps);
    // Shaped to the names the mapping below already uses, so the ownership change is a change of
    // SOURCE rather than a rewrite of the states a person reads.
    const r = { rows: (rows || []).map((p) => ({
      id: p.contact_id,
      full_name: p.full_name,
      title: p.title,
      email: p.email,
      email_status: p.email_status,
      role_category: p.role_category,
      enriched_at: p.owned_since,
      contact_created_at: p.owned_since,
      company_name: p.organization_name,
      primary_domain: p.primary_domain,
      outreach_id: p.outreach_id,
      subject: p.outreach_subject,
      generated_at: p.outreach_generated_at,
      referenced_molecules: p.molecules_mentioned,
      brief_title: p.brief_title,
      nct_id: p.nct_id,
      therapeutic_area: null,
      ownership_basis: p.ownership_basis,
    })) };

    // Whether a draft has already become an approval is a KERNEL question — office_approvals'
    // company predicate lives in scope.js, so this reads the set through the accessor rather than
    // joining the table here. Unreadable is not fatal: the prospect still shows, one state less
    // precise, which is better than losing the whole category over it.
    let preparedByOutreach = new Map();
    let approvalsReadable = true;
    try {
      const keys = await SCOPE.listPreparedOutreachKeys(ctx, deps);
      preparedByOutreach = new Map(keys.map((k) => [k.outreach_id, k.status]));
    } catch (_) { approvalsReadable = false; }

    const items = (r.rows || []).map((row) => {
      const approvalStatus = row.outreach_id ? preparedByOutreach.get(row.outreach_id) : undefined;
      // The next action is derived from how far this prospect has actually got. Each state is a
      // different thing for a person to do, and none of them is invented.
      let next = 'Review this prospect';
      let status = 'discovered';
      if (approvalStatus) {
        next = 'Approve or reject the prepared outreach';
        status = `outreach_${approvalStatus}`;
      } else if (row.outreach_id && !approvalsReadable) {
        // The draft exists but whether it has been prepared could not be established. Saying
        // "awaiting preparation" would be a guess in the direction of there being less to do.
        next = 'Outreach is drafted; its approval state could not be read';
        status = 'outreach_drafted_approval_unknown';
      } else if (row.outreach_id) {
        next = 'Outreach is drafted and awaiting campaign preparation';
        status = 'outreach_drafted';
      } else if (!row.email) {
        // Apollo found the person and returned no address. The previous read filtered these out
        // entirely, so enrichment we paid for that half-worked was invisible. The send gate refuses
        // it regardless; somebody still has to decide between re-enriching and a different contact.
        next = 'Contact found with no address — re-enrich, or find another contact at this company';
        status = 'contact_no_address';
      } else if (row.email_status === 'verified') {
        next = 'Verified contact with no pitch yet — draft outreach';
        status = 'contact_verified';
      } else {
        next = 'Contact found but the address is unverified — verify before any outreach';
        status = 'contact_unverified';
      }

      let molecules = null;
      try {
        const parsed = JSON.parse(row.referenced_molecules || 'null');
        if (Array.isArray(parsed) && parsed.length) molecules = parsed.join(', ');
      } catch (_) { /* a malformed blob is not evidence; it is simply absent */ }

      const evidence = [
        row.brief_title ? `matched on "${row.brief_title}"` : null,
        row.nct_id || null,
        molecules ? `molecules: ${molecules}` : null,
        row.therapeutic_area || null,
        row.role_category === 'procurement' ? 'procurement role' : null,
        // Ownership established by elimination during the backfill is weaker than ownership
        // established by a discovery run, and it says so where a person will read it rather than
        // only in a column. The other two bases are the normal case and are not announced.
        row.ownership_basis === 'backfill_sole_company'
          ? 'ownership inferred during backfill — confirm this is ours' : null,
      ].filter(Boolean).join(' · ') || 'discovered by the pipeline; no study detail recorded';

      const item = makeItem({
        id: `prospect-${row.id}`,
        category: 'qualified_lead',
        title: `${row.company_name || 'Unknown company'} — ${row.full_name || 'a contact'}`,
        customer: { name: row.full_name, company: row.company_name, email: row.email },
        qualification_evidence: evidence,
        excerpt: row.subject || null,
        source: 'research_contacts',
        next_action: next,
        // No assignment model reaches these yet, so this is null rather than a guess. `missing`
        // reports it, which is what makes the gap countable instead of invisible.
        assigned_to: null,
        commercial_status: status,
        // Unknown, and left unknown: a discovered prospect has no quoted value, and inventing one
        // would put a fabricated number in front of a person planning their day.
        value_usd: null,
        since: row.generated_at || row.enriched_at || row.contact_created_at,
        overdueAfterDays: row.outreach_id ? PROSPECT_APPROVAL_DAYS : FOLLOW_UP_SILENCE_DAYS,
        where: { page: 'research-intelligence', id: row.id },
      }, now);

      // THE ONE PLACE IN THIS WORKLIST WHERE VERIFICATION IS REAL. leads/inquiries/orders hold no
      // verification column at all; research_contacts.email_status does, and the send gate refuses
      // anything that is not `verified`. So an unverified address is reported as a gap here rather
      // than looking like a contactable one.
      if (row.email_status !== 'verified') item.missing.push('verified_email');
      // Reported separately from verification: "we have no address" and "we have one we do not
      // trust" are different problems with different fixes.
      if (!row.email) item.missing.push('email_address');
      return item;
    });

    return { state: 'counted', items };
  } catch (e) { return Object.assign({ items: [] }, state(e)); }
}

/**
 * The qualified-lead category: replied leads AND discovered prospects, in one list.
 *
 * Two reads rather than one because they come from genuinely different places — `leads` is somebody
 * who wrote back, `research_contacts` is somebody the pipeline found — and each can fail on its own.
 * Merging them here rather than adding an eighth category keeps the directive's seven, and keeps a
 * person looking in one place for "who should I be working".
 *
 * ── THE STATE IS THE WORSE OF THE TWO, NEVER THE BETTER ─────────────────────
 *
 * If `leads` reads and the prospect read does not, this category is NOT `counted`: it would be a
 * list that looks complete and silently omits every discovered prospect. It reports `partial` with
 * both sub-states named, so the omission is visible. `unavailable` from the prospect read (more than
 * one company, so the unscoped tables are withheld) is a KNOWN exclusion rather than an unknown one,
 * and does not make the category partial — the same distinction the appointments gap gets.
 */
async function qualifiedLeadCategory(ctx, { now, limit = CAP, deps = {} } = {}) {
  const [replied, discovered] = await Promise.all([
    qualifiedLeads(ctx, { now, limit, deps }),
    discoveredProspects(ctx, { now, limit, deps }),
  ]);

  const items = [...(replied.items || []), ...(discovered.items || [])].sort(compareItems);
  const sub = { leads: replied.state, discovered_prospects: discovered.state };

  const broken = [replied, discovered].filter((r) => r.state === 'absent' || r.state === 'unreadable');
  if (!broken.length) return { state: 'counted', items, sources: sub };

  const bothBroken = broken.length === 2;
  return {
    state: bothBroken ? broken[0].state : 'partial',
    items,
    sources: sub,
    detail: bothBroken
      ? `neither source could be read: ${replied.detail || replied.state}; ${discovered.detail || discovered.state}`
      : `one source could not be read, so this list is incomplete: ${broken[0].detail || broken[0].state}`,
  };
}

// 2. INTERESTED CUSTOMER RESPONSES
//
// ── WHICH BUYERS COUNT IS decision-sources' ANSWER, NOT A SECOND ONE ────────
//
// `awaitingBuyers` is ALREADY the definition of "a buyer is waiting" (status IN ('new',
// 'human_requested')). Re-asking that question here is how two surfaces come to disagree about
// whether somebody is owed a reply, so this calls it rather than writing the predicate again.
//
// Two things about that call were wrong on the first attempt, both found by running it:
//
//   1. Its signature is awaitingBuyers(queryFn) — ONE argument, the query function. Calling it
//      awaitingBuyers(ctx, deps) passed a context object where a function belongs, so it threw on
//      every single read and this category reported `unreadable` in production forever. The header
//      above claimed reuse; the call never reached it.
//
//   2. It returns a DECISION-QUEUE projection — id, kind, title, detail, created_at, where — and
//      not the raw inquiry. §3 requires verified customer information per item, and that
//      projection has no buyer email, company or value. Mapping it directly produced items whose
//      customer fields were all undefined.
//
// So: take the authoritative SET from awaitingBuyers, then read the customer fields for exactly
// those ids. One definition of "waiting", and the fields the directive asks for. If the
// enrichment read fails the items still stand on the projection, because losing a buyer's name is
// a worse failure than losing the whole category.
async function customerResponses(ctx, { now, deps = {} } = {}) {
  const q = deps.query;
  try {
    const raw = await awaitingBuyers(q);
    const rows = Array.isArray(raw) ? raw : (raw && raw.items) || [];
    const capped = rows.slice(0, CAP);

    // 'inquiry:<uuid>' is the projection's id; the bare uuid is what the table is keyed on.
    const ids = capped.map((r) => String(r.id || '').replace(/^inquiry:/, '')).filter(Boolean);
    const byId = new Map();
    if (ids.length) {
      try {
        const e = await q(
          `SELECT id, buyer_name, buyer_company, buyer_email, molecule_name,
                  quantity_requested, quantity_unit, order_value_usd, status, last_email_at, created_at
             FROM inquiries WHERE id = ANY($1)`, [ids]);
        for (const row of e.rows) byId.set(String(row.id), row);
      } catch (_) { /* the set is still authoritative; the fields are a best effort */ }
    }

    const items = capped.map((proj) => {
      const id = String(proj.id || '').replace(/^inquiry:/, '');
      const row = byId.get(id) || {};
      const qty = row.quantity_requested
        ? `${row.quantity_requested}${row.quantity_unit || ''}` : null;
      return makeItem({
        id: `inquiry-${id}`,
        category: 'customer_response',
        title: row.buyer_company || row.buyer_name
          ? `${row.buyer_company || row.buyer_name} is awaiting a reply`
          : (proj.title || 'A buyer is awaiting a reply'),
        customer: { name: row.buyer_name, company: row.buyer_company, email: row.buyer_email },
        qualification_evidence: row.molecule_name
          ? `enquired about ${row.molecule_name}${qty ? ` (${qty})` : ''}`
          : (proj.detail || 'wrote to us directly'),
        source: 'inquiries',
        next_action: row.status === 'human_requested'
          ? 'Reply to the buyer — the agent handed this back for a person'
          : 'Reply to the buyer',
        assigned_to: null,                  // inquiries carry no assignee column
        commercial_status: row.status || null,
        value_usd: num(row.order_value_usd),
        since: row.last_email_at || row.created_at || proj.created_at,
        overdueAfterDays: 1,                // a buyer who wrote to us is owed a reply the next day
        where: { page: 'inquiries', id },
      }, now);
    });
    return { state: 'counted', items };
  } catch (e) { return Object.assign({ items: [] }, state(e)); }
}

// 3. CUSTOMER APPOINTMENTS — now a real store.
//
// This category reported `unavailable` for as long as no appointments table existed anywhere, and
// said so in those words rather than rendering an empty list, because "no appointments" and
// "nothing records appointments" are different facts. office_appointments is that store, and the
// read goes through scope.js like every other kernel table.
//
// A PAST appointment that was never closed out still appears. Dropping it on time alone would hide
// precisely the thing a person needs reminding of — a meeting that happened and was never recorded
// as held, cancelled or missed.
async function appointments(ctx, { now, limit = CAP, deps = {} } = {}) {
  try {
    const rows = await SCOPE.listOpenAppointments(ctx, { limit }, deps);
    const items = (rows || []).map((row) => {
      const when = at(row.scheduled_at);
      const past = when && at(now) && when < at(now);
      const next = row.status === 'proposed'
        ? 'Confirm the time with the customer'
        : past ? 'Record what happened — held, cancelled or missed'
          : 'Prepare for the meeting';
      return makeItem({
        id: `appointment-${row.id}`,
        category: 'appointment',
        title: `${row.subject}${row.customer_company ? ` — ${row.customer_company}` : ''}`,
        customer: { name: row.customer_name, company: row.customer_company, email: row.customer_email },
        qualification_evidence: [row.location, row.duration_minutes ? `${row.duration_minutes} min` : null]
          .filter(Boolean).join(' · ') || 'scheduled with a customer',
        excerpt: row.notes || null,
        source: 'office_appointments',
        next_action: next,
        assigned_to: row.owner_user_id || null,
        commercial_status: row.status,
        // The deadline IS the appointment. Unlike every other category, this one has a real one.
        deadline: row.scheduled_at,
        // The scheduled time, ALWAYS — not only once it has passed.
        //
        // Passing null for a future meeting looked harmless and was not: no timestamp means no age,
        // no age means severity `unknown`, and `unknown` deliberately sorts ABOVE `ok` because an
        // item nobody can age is the one that gets forgotten. Every future appointment would have
        // sat near the top of the worklist claiming to be ambiguous — when its status is the one
        // thing here that is never in doubt. Caught by looking at the rendered page.
        //
        // Measured from the scheduled time the arithmetic says it for us: a meeting two days gone
        // and unclosed ages to +2 and reads urgent; one next week ages to -9 and reads ok.
        since: row.scheduled_at,
        overdueAfterDays: 1,
        where: { page: 'command-center', id: row.id },
      }, now);
    });
    return { state: 'counted', items };
  } catch (e) { return Object.assign({ items: [] }, state(e)); }
}

async function quotations(ctx, { now, limit = CAP, deps = {} } = {}) {
  try {
    const r = await q(deps)(
      // The columns are the ones db.js declares: total_price_usd (not total_usd), and created_at
      // with NO updated_at. The status vocabulary is its own CHECK — draft|sent|accepted|expired —
      // so a NOT IN listing 'rejected' or 'cancelled' would be filtering for values the column
      // can never hold, which reads as thoroughness and filters nothing.
      `SELECT iq.id, iq.inquiry_id, iq.status, iq.total_price_usd, iq.created_at, iq.molecule_name,
              iq.quantity_kg, iq.valid_until_date,
              i.buyer_name, i.buyer_company, i.buyer_email
         FROM inquiry_quotes iq
         LEFT JOIN inquiries i ON i.id = iq.inquiry_id
        WHERE iq.status IS NULL OR iq.status IN ('draft', 'sent')
        ORDER BY iq.created_at DESC
        LIMIT ${safeLimit(limit)}`);
    const items = (r.rows || []).map((row) => makeItem({
      id: `quote-${row.id}`,
      category: 'quotation',
      title: `Quotation ${row.id}`
        + (row.buyer_company ? ` — ${row.buyer_company}` : '')
        + (row.molecule_name ? ` (${row.molecule_name})` : ''),
      customer: { name: row.buyer_name, company: row.buyer_company, email: row.buyer_email },
      qualification_evidence: 'a quotation was issued against this enquiry',
      source: 'inquiry_quotes',
      // Derived from the record: a draft has not gone out, so chasing a decision would be wrong.
      next_action: row.status === 'draft'
        ? 'Finish and send the quotation' : 'Chase the quotation decision',
      commercial_status: row.status || 'open',
      value_usd: num(row.total_price_usd),
      since: row.created_at,
      deadline: row.valid_until_date || null,
      overdueAfterDays: FOLLOW_UP_SILENCE_DAYS,
      where: { page: 'inquiries', id: row.inquiry_id },
    }, now));
    return { state: 'counted', items };
  } catch (e) { return Object.assign({ items: [] }, state(e)); }
}

// 5. ORDERS REQUIRING ATTENTION — an order that is not finished, or whose payment is unconfirmed.
async function ordersNeedingAttention(ctx, { now, limit = CAP, deps = {} } = {}) {
  try {
    const r = await q(deps)(
      `SELECT id, order_date, amount, buyer_type, product_category, status, payment_confirmed, notes
         FROM orders
        -- payment_confirmed is INTEGER DEFAULT 0 here, not boolean. An IS NOT TRUE against an
        -- integer is a type error (42804), which this module would have reported as unreadable:
        -- a column mistake presenting as a database problem.
        WHERE (status IS NULL OR status NOT IN ('delivered', 'cancelled', 'closed'))
           OR COALESCE(payment_confirmed, 0) = 0
        ORDER BY order_date DESC NULLS LAST
        LIMIT ${safeLimit(limit)}`);
    const items = (r.rows || []).map((row) => makeItem({
      id: `order-${row.id}`,
      category: 'order_attention',
      title: `Order ${row.id}`
        + (row.product_category ? ` — ${row.product_category}` : '')
        + (!row.payment_confirmed ? ' (payment unconfirmed)' : ''),
      // orders carries no customer email or FK — recipient-verification.js documents the same gap
      // ("orders carry no address, so this is a join and not a lookup"). Left null so `missing`
      // reports it rather than a blank reading as an anonymous customer.
      customer: { name: null, company: null, email: null },
      qualification_evidence: `an order exists${row.amount ? ` for ${row.amount}` : ''}`,
      source: 'orders',
      // 0 and null both mean unconfirmed for an INTEGER flag; 1 means confirmed.
      next_action: !row.payment_confirmed ? 'Confirm payment' : 'Progress the order',
      commercial_status: row.status || null,
      value_usd: num(row.amount),
      since: row.order_date,
      overdueAfterDays: FOLLOW_UP_SILENCE_DAYS,
      where: { page: 'orders', id: row.id },
    }, now));
    return { state: 'counted', items };
  } catch (e) { return Object.assign({ items: [] }, state(e)); }
}

// 6. COMMERCIAL EXCEPTIONS
//
// ── THIS READS THROUGH scope.js, AND THE FIRST VERSION DID NOT ──────────────
//
// office_exceptions is a KERNEL table: its company predicate lives in src/lib/office/scope.js and
// nowhere else, so that nobody can forget it at a call site. This function originally wrote its
// own `WHERE company_id = $1 AND status <> 'resolved'`, which check-office-scope-discipline.js
// caught — correctly. The hand-written predicate happened to be right; the point of the rule is
// that the next one will not be, and a worklist leaking another company's exceptions is precisely
// the failure the rule exists to make impossible.
//
// scope.listOpenExceptions already existed and is strictly better than what I wrote: it scopes by
// company, filters to open/acknowledged, orders by severity then age, and computes `age_hours` and
// `sla_breached` IN SQL against the row's own sla_hours. My version also named a column that does
// not exist — `opened_at`; the table has `created_at` — so it would have returned 42703 and
// reported this category `absent` forever.
async function commercialExceptions(ctx, { now, limit = CAP, deps = {} } = {}) {
  try {
    const rows = await SCOPE.listOpenExceptions(ctx, deps);
    const items = (rows || []).slice(0, safeLimit(limit)).map((row) => makeItem({
      id: `exception-${row.id}`,
      category: 'commercial_exception',
      title: `${row.severity || 'exception'} — ${String(row.reason || '').slice(0, 120)}`,
      customer: { name: null, company: null, email: null },
      qualification_evidence: row.source ? `raised by ${row.source}` : null,
      excerpt: row.reason ? String(row.reason).slice(0, 300) : null,
      source: 'office_exceptions',
      next_action: 'Resolve the exception',
      commercial_status: row.status || 'open',
      since: row.created_at,
      // The SLA is the record's own, in hours, and the accessor has ALREADY evaluated it in SQL as
      // `sla_breached`. A critical exception with a 4-hour SLA is late the same day, so it is not
      // folded into the seven-day default — and where Postgres has already answered the question,
      // that answer is used rather than recomputed from a timestamp in JS.
      severityOverride: row.sla_breached === true ? 'urgent' : null,
      overdueAfterDays: num(row.sla_hours) !== null ? Math.max(1, Math.ceil(num(row.sla_hours) / 24)) : 1,
      where: { page: 'office', id: row.id },
    }, now));
    return { state: 'counted', items };
  } catch (e) { return Object.assign({ items: [] }, state(e)); }
}

// 7. OVERDUE FOLLOW-UPS — open conversations that have gone quiet past the shared threshold.
// The threshold is commercial-thresholds.FOLLOW_UP_SILENCE_DAYS, the same figure the autonomous
// employee uses, so the worklist and the employee cannot disagree about what is late.
async function overdueFollowUps(ctx, { now, limit = CAP, deps = {} } = {}) {
  try {
    const r = await q(deps)(
      `SELECT id, buyer_name, buyer_company, buyer_email, molecule_name, status,
              last_email_at, created_at, order_value_usd
         FROM inquiries
        WHERE status NOT IN ('closed', 'order_placed')
        ORDER BY COALESCE(last_email_at, created_at)
        LIMIT ${safeLimit(limit)}`);
    // Aged in JavaScript because these columns are TEXT in this schema — the same decision the
    // employee's follow-up unit makes, and for the same reason: an unparseable timestamp must be
    // UNKNOWN rather than silently comparing false in SQL.
    const items = [];
    for (const row of r.rows || []) {
      const age = ageDays(row.last_email_at || row.created_at, now);
      if (age === null || age < FOLLOW_UP_SILENCE_DAYS) continue;
      items.push(makeItem({
        id: `followup-${row.id}`,
        category: 'overdue_follow_up',
        title: `${row.buyer_company || row.buyer_name || 'A conversation'} has been quiet ${age} days`,
        customer: { name: row.buyer_name, company: row.buyer_company, email: row.buyer_email },
        qualification_evidence: row.molecule_name ? `open enquiry about ${row.molecule_name}` : 'an open conversation',
        source: 'inquiries',
        next_action: 'Send a follow-up',
        commercial_status: row.status || null,
        value_usd: num(row.order_value_usd),
        since: row.last_email_at || row.created_at,
        overdueAfterDays: FOLLOW_UP_SILENCE_DAYS,
        where: { page: 'inquiries', id: row.id },
      }, now));
    }
    return { state: 'counted', items };
  } catch (e) { return Object.assign({ items: [] }, state(e)); }
}

/**
 * The unified worklist. Never throws.
 *
 * Every category reports its own state, so a reader can tell "nothing is waiting" from "this could
 * not be read" from "this has no store" — three different answers that a single empty array would
 * make indistinguishable.
 */
async function buildWorklist(ctx, { now = new Date(), deps = {} } = {}) {
  assertContext(ctx);
  const sources = [
    ['qualified_lead', () => qualifiedLeadCategory(ctx, { now, deps })],
    ['customer_response', () => customerResponses(ctx, { now, deps })],
    ['appointment', () => appointments(ctx, { now, deps })],
    ['quotation', () => quotations(ctx, { now, deps })],
    ['order_attention', () => ordersNeedingAttention(ctx, { now, deps })],
    ['commercial_exception', () => commercialExceptions(ctx, { now, deps })],
    ['overdue_follow_up', () => overdueFollowUps(ctx, { now, deps })],
  ];

  // ── WHO OWNS WHAT ────────────────────────────────────────────────────────
  //
  // Read ONCE for the whole worklist rather than per category, and applied to every item by its own
  // id. Before office_assignments existed, every row rendered "unassigned" — which makes a list,
  // not a workflow.
  //
  // An unreadable assignment table must NOT quietly turn a staffed book of work into an unowned
  // one: that would read as "nobody is on any of this", which is both alarming and false. So the
  // failure is reported as its own state and the items say their owner is unknown.
  let ownerByItem = new Map();
  let assignmentState = 'counted';
  let assignmentDetail = null;
  try {
    const rows = await SCOPE.listActiveAssignments(ctx, deps);
    ownerByItem = new Map((rows || []).map((a) => [a.item_key, a]));
  } catch (e) {
    const st = state(e);
    assignmentState = st.state;
    assignmentDetail = st.detail;
  }

  const categories = {};
  const all = [];
  for (const [name, read] of sources) {
    let res;
    try { res = await read(); } catch (e) { res = Object.assign({ items: [] }, state(e)); }
    categories[name] = { state: res.state, detail: res.detail || null, count: res.items.length };
    for (const it of res.items) all.push(it);
  }

  // Ownership is applied here rather than inside each source, so one definition covers all seven
  // and a new category cannot be added that forgets it.
  for (const it of all) {
    const a = ownerByItem.get(it.id);
    if (a) {
      it.assigned_to = a.owner_user_id;
      it.assigned_by = a.assigned_by || null;
      // An explicit due date beats the category's age rule, because a person committed to it.
      if (a.due_at) {
        it.deadline = at(a.due_at) ? at(a.due_at).toISOString() : it.deadline;
        const daysLeft = ageDays(now, a.due_at);
        if (daysLeft !== null && daysLeft <= 0) it.severity = 'urgent';
        else if (daysLeft !== null && daysLeft <= 1 && it.severity === 'ok') it.severity = 'due';
      }
      it.missing = it.missing.filter((m) => m !== 'assigned_employee');
    } else if (assignmentState !== 'counted') {
      // Not "unassigned" — unknown. The difference matters to whoever is deciding what to pick up.
      it.assigned_to = null;
      if (!it.missing.includes('owner_unknown')) it.missing.push('owner_unknown');
      it.missing = it.missing.filter((m) => m !== 'assigned_employee');
    }
  }

  all.sort(compareItems);

  // A total is only honest if every category was counted. Said as a state rather than a number
  // that silently omits whatever could not be read.
  const unreadable = Object.entries(categories)
    .filter(([, c]) => c.state !== 'counted' && c.state !== 'unavailable')
    .map(([k]) => k);

  return {
    company_id: ctx.companyId,
    generated_at: at(now) ? at(now).toISOString() : null,
    total: unreadable.length ? null : all.length,
    total_state: unreadable.length ? 'partial' : 'counted',
    unreadable_categories: unreadable,
    // Published rather than kept private, because the page renders "late" and a reader is entitled
    // to know against what. It is commercial-thresholds.FOLLOW_UP_SILENCE_DAYS — the SAME figure
    // the autonomous employee chases on — so the worklist and the agent cannot come to disagree
    // about what late means and then both be defensible.
    follow_up_silence_days: FOLLOW_UP_SILENCE_DAYS,
    // Stated so a reader can tell "nobody is assigned" from "ownership could not be read".
    assignments_state: assignmentState,
    assignments_detail: assignmentDetail,
    by_severity: {
      urgent: all.filter((i) => i.severity === 'urgent').length,
      due: all.filter((i) => i.severity === 'due').length,
      unknown: all.filter((i) => i.severity === 'unknown').length,
      ok: all.filter((i) => i.severity === 'ok').length,
    },
    unassigned: all.filter((i) => !i.assigned_to).length,
    categories,
    items: all,
    note: 'Read-only. Nothing here writes, and leads.status in particular belongs to the outreach '
      + 'lifecycle rather than to the office.',
  };
}

module.exports = {
  buildWorklist, makeItem, severityFor, compareItems, ageDays, at, num, safeLimit,
  qualifiedLeads, discoveredProspects, qualifiedLeadCategory, customerResponses, appointments, quotations,
  ordersNeedingAttention, commercialExceptions, overdueFollowUps,
  CATEGORIES, CAP, SEVERITY_RANK,
};
