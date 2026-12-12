// ── THE DECISION QUEUE — ONE ROUTE, NO WRITES ────────────────────────────────
//
// GET /api/decisions  →  everything in this platform that cannot proceed until a person decides,
//                        from all seven stores that hold such a thing, in one order.
//
// ── THERE IS DELIBERATELY NO SECOND ROUTE ────────────────────────────────────
//
// No POST, no PUT, no `/decisions/:id/approve`. Each item carries `where`, naming the page that
// owns its decision, and the person goes there. This is not an unfinished feature:
//
//   • office_approvals is released ONLY through approval.release(), which refuses a row that is not
//     `approved` and refuses a second release of the same row. That narrowness is the whole
//     mechanism — one human decision authorising one external action. A convenience approve here
//     would be a second door into it.
//   • the global email HOLD and the capability STOPs sit on the execution paths, not on the
//     queue. A route that acted would either have to respect them (and fail in a way nobody
//     expects from a list) or bypass them.
//   • a read-only surface cannot weaken a guard it never touches.
//
// The owner's standing instruction is to preserve every email HOLD, capability STOP and the
// restrictions on autonomous outreach and bidding. The way to aggregate decisions without touching
// any of that is to aggregate only the SIGHT of them.
//
// ── WHY adminOnly ────────────────────────────────────────────────────────────
//
// This surface crosses tiers by construction: a federal notice (procurement), a buyer inquiry
// (sales), a performance escalation (team). Serving it to a lower role would be a new cross-tier
// read path, which is a disclosure change dressed up as a dashboard. Everyone else keeps their own
// scoped pages, which is where their decisions already are.
//
// ── WHY A FAILURE IS IN THE RESPONSE BODY AND NOT A 500 ──────────────────────
//
// Six healthy stores and one unreachable one is not an error; it is a partial answer, and a 500
// would hide the six. So the route answers 200 with `complete: false` and `degraded` naming what
// could not be read. What it must never do is answer 200 with a short list and no flag — an empty
// queue that means "six stores are down" is read as "you are clear", which is the exact silence
// the 1,113 lost emails were made of.

'use strict';

const express = require('express');
const { query } = require('../lib/db');
const { authMiddleware, adminOnly } = require('../lib/core');
const QUEUE = require('../lib/office/decision-queue');
const SOURCES = require('../lib/office/decision-sources');
const BOARD = require('../lib/office/board');
const SCOPE = require('../lib/office/scope');
const WORKLIST = require('../lib/office/worklist');
const crypto = require('crypto');
const { resolveCompanyForReadSession } = require('../lib/office/context');
const { isoDay } = require('../lib/office/iso-day');

const router = express.Router();

// ── COMPANY RESOLUTION: THE KERNEL'S OWN READ-SESSION RESOLVER ───────────────
//
// NOT a slug lookup. The first version of this file resolved the company from PRPA_COMPANY_SLUG,
// copying prpa.routes.js. That is a DEFAULT, and context.js explains at length why a default is the
// wrong answer here: there is no user-to-company mapping anywhere in this system, so "which company
// is this person looking at" has no stored answer, and `resolveCompanyForReadSession` refuses when
// two active companies exist rather than showing a person a tenant that may not be theirs.
//
// A slug default would answer that question by guessing, and would keep guessing quietly on the day
// a second company appears. This surface aggregates held actions, buyer inquiries and performance
// escalations — the guess would be the whole of someone else's operation.
//
// It also returns the FROZEN context that scope.js's accessors require, which is how the approvals
// read reaches a kernel table without this file naming one.
async function resolveCompany(req, res, next) {
  try {
    req.ctx = await resolveCompanyForReadSession({ userId: req.user.id }, { query });
    return next();
  } catch (e) {
    // A refusal here is a configuration fact, reported as one. NOT an empty queue: an empty queue
    // reads as "nothing is waiting on you", which is the single sentence this page must never say
    // when it does not know.
    const missing = /relation "companies" does not exist/i.test(e.message);
    return res.status(503).json({
      error: missing ? 'the office schema is not applied' : 'the company could not be resolved',
      code: missing ? 'schema_missing' : (e.name === 'NoCompanyContext' ? 'company_unresolved' : 'company_lookup_failed'),
      detail: missing ? 'run: node scripts/migrate.js' : e.message,
    });
  }
}

router.get('/decisions', authMiddleware, adminOnly, resolveCompany, async (req, res) => {
  try {
    const now = new Date();
    const notes = [];
    const sources = SOURCES.sourcesFor(query, {
      ctx: req.ctx,
      companyId: req.ctx.companyId,
      userId: req.user.id,
      today: isoDay(now),
      now,
      buildBoard: BOARD.buildBoard,
      // The kernel accessor, injected rather than imported inside the source module: every
      // office_approvals predicate lives in scope.js and nowhere else.
      listPendingApprovals: SCOPE.listPendingApprovals,
      notes,
    });

    const result = await QUEUE.collect(sources, { now });

    // One optional filter, and it narrows what is DISPLAYED without changing what was counted:
    // ?kind=approval still reports the full `count` and the full `degraded`, so a filtered view
    // cannot be mistaken for an empty queue.
    const kind = req.query.kind ? String(req.query.kind) : null;
    const items = kind ? result.items.filter((i) => i.kind === kind) : result.items;

    res.json({
      ...result,
      items,
      filtered_to: kind,
      showing: items.length,
      // Capped sources, so a count that is a floor says so rather than reading as a total.
      caps: notes,
      // Stated in the payload rather than only in this file, because the page renders it: a
      // reader should be able to see that the list does not act without reading the source.
      performs_nothing: 'This queue is a view. Every decision is made on the page named in `where`, '
                      + 'behind that page\'s own guards.',
      as_of: now.toISOString(),
    });
  } catch (e) {
    // collect() turns a failing source into a degradation, so reaching here means the aggregation
    // itself broke — a real 500, and not one that can be mistaken for calm.
    res.status(500).json({ error: e.message, code: 'queue_failed' });
  }
});

// ── GET /api/worklist — THE COMMERCIAL WORKLIST (DIRECTIVE §3, P0) ──────────
//
// Why this lives in the decisions router rather than a file of its own: it needs exactly the
// company resolution above — the resolver that REFUSES when two active companies exist instead of
// defaulting to a slug — and it answers the same family of question. A second file would have
// copied that middleware, and a copied resolver is how one surface starts guessing while the other
// refuses.
//
// It is a sibling, not a replacement. /decisions answers "what needs a DECISION from a human".
// /worklist answers "what COMMERCIAL work does a person owe, and on which customer". They overlap
// on buyers-awaiting-reply, which both read through decision-sources.awaitingBuyers — one
// definition, two framings.
//
// NOTHING HERE WRITES. In particular it never writes leads.status, which is already another
// product's outreach lifecycle (new → contacted → qualified → closed) that sales-agent.js groups
// its pipeline by.
router.get('/worklist', authMiddleware, adminOnly, resolveCompany, async (req, res) => {
  try {
    const now = new Date();
    const w = await WORKLIST.buildWorklist(req.ctx, { now, deps: { query } });

    // One optional filter, and like /decisions it narrows what is DISPLAYED without changing what
    // was counted: the per-category states and the total stay whole, so a filtered view can never
    // be mistaken for an empty worklist.
    const category = req.query.category ? String(req.query.category) : null;
    if (category && !WORKLIST.CATEGORIES.includes(category)) {
      return res.status(400).json({
        error: 'unknown category', code: 'bad_category',
        detail: `category must be one of: ${WORKLIST.CATEGORIES.join(', ')}`,
      });
    }
    const items = category ? w.items.filter((i) => i.category === category) : w.items;

    return res.json({
      ...w,
      items,
      filtered_to: category,
      showing: items.length,
      // `total` is null whenever a category could not be read, and `total_state` says so. A number
      // that quietly omitted an unreadable store would be the one figure a person plans their day
      // from, and it would be wrong in the direction of comfort.
      performs_nothing: 'This worklist is a view. Every action is taken on the page named in '
                      + '`where`, behind that page\'s own guards.',
      as_of: now.toISOString(),
    });
  } catch (e) {
    // buildWorklist degrades a failing category rather than throwing, so reaching here means the
    // aggregation itself broke — a real 500, and not one that can be mistaken for "nothing to do".
    return res.status(500).json({ error: e.message, code: 'worklist_failed' });
  }
});


// ── POST /api/worklist/assign — give a piece of commercial work an owner ────
//
// The worklist could name a customer and the next action, and every row read "unassigned", because
// nothing recorded ownership. This is the write that fixes it, and it is the ONLY write on this
// router — which is why the read-only assertion in decisions-routes.test.js is now scoped to the
// GETs rather than to the whole file.
//
// The ASSIGNER is always the authenticated caller. It is not read from the body, for the same
// reason the company is not: an audit trail whose author can be set by the caller is not one. The
// owner IS taken from the body, because assigning work to somebody else is the entire point.
router.post('/worklist/assign', authMiddleware, adminOnly, resolveCompany, async (req, res) => {
  try {
    const body = req.body || {};
    const itemKey = String(body.item_key || body.itemKey || '').trim();
    const ownerUserId = String(body.owner_user_id || body.ownerUserId || '').trim();
    const category = String(body.category || '').trim();
    const dueAt = body.due_at || body.dueAt || null;
    const note = body.note ? String(body.note).slice(0, 2000) : null;

    if (!itemKey) return res.status(400).json({ error: 'item_key is required', code: 'no_item_key' });
    if (!category || !WORKLIST.CATEGORIES.includes(category)) {
      return res.status(400).json({ error: 'a valid category is required', code: 'bad_category',
        detail: `category must be one of: ${WORKLIST.CATEGORIES.join(', ')}` });
    }
    // An empty owner is a RELEASE, not an assignment to nobody — those are different acts and the
    // route says which one it performed.
    if (!ownerUserId) {
      const released = await SCOPE.releaseWorklistItem(req.ctx,
        { itemKey, releasedBy: req.user.email || req.user.id }, { query });
      return res.json({ released: !!released, item_key: itemKey,
        previous_owner: released ? released.owner_user_id : null,
        detail: released ? 'the item has no owner now' : 'the item had no live owner to release' });
    }

    if (dueAt && Number.isNaN(new Date(dueAt).getTime())) {
      return res.status(400).json({ error: 'due_at is not a date', code: 'bad_due_at' });
    }

    const assigned = await SCOPE.assignWorklistItem(req.ctx, {
      id: `asg-${crypto.randomUUID()}`,
      itemKey, category, ownerUserId,
      assignedBy: req.user.email || req.user.id,
      dueAt: dueAt || null, note,
    }, { query });

    return res.json({ assigned, performs_nothing_else: 'Assigning does not notify anyone yet.' });
  } catch (e) {
    return res.status(500).json({ error: e.message, code: 'assign_failed' });
  }
});

// ── POST /api/worklist/appointments — schedule a customer appointment ───────
//
// The worklist listed this category and reported `unavailable` for as long as no store existed. It
// does now, and this is how a row gets into it.
router.post('/worklist/appointments', authMiddleware, adminOnly, resolveCompany, async (req, res) => {
  try {
    const b = req.body || {};
    const subject = String(b.subject || '').trim();
    const scheduledAt = b.scheduled_at || b.scheduledAt;
    if (!subject) return res.status(400).json({ error: 'subject is required', code: 'no_subject' });
    if (!scheduledAt || Number.isNaN(new Date(scheduledAt).getTime())) {
      return res.status(400).json({ error: 'a valid scheduled_at is required', code: 'bad_scheduled_at',
        detail: 'an appointment with no time is not an appointment' });
    }
    const status = String(b.status || 'proposed');
    if (!['proposed', 'confirmed', 'held', 'cancelled', 'no_show'].includes(status)) {
      return res.status(400).json({ error: 'unknown status', code: 'bad_status' });
    }

    const appt = await SCOPE.scheduleAppointment(req.ctx, {
      id: `appt-${crypto.randomUUID()}`,
      subject,
      scheduledAt: new Date(scheduledAt).toISOString(),
      durationMinutes: Number.isFinite(Number(b.duration_minutes)) ? Number(b.duration_minutes) : null,
      customerName: b.customer_name || null,
      customerCompany: b.customer_company || null,
      customerEmail: b.customer_email || null,
      location: b.location || null,
      ownerUserId: b.owner_user_id || null,
      relatedItemKey: b.related_item_key || null,
      status,
      notes: b.notes ? String(b.notes).slice(0, 4000) : null,
      createdBy: req.user.email || req.user.id,
    }, { query });

    return res.json({ appointment: appt,
      performs_nothing_else: 'No invitation is sent and no calendar is written. This records the '
        + 'appointment so it appears on the worklist; inviting the customer is an external '
        + 'communication and stays behind the hold.' });
  } catch (e) {
    return res.status(500).json({ error: e.message, code: 'schedule_failed' });
  }
});

// ── GET /api/workforce — who may be given this company's commercial work ────
//
// The authenticated founder interface for the workforce directory. Read and write, because the
// instruction was for an interface to configure ACTUAL employee responsibilities — and a directory
// nobody can populate is the same gap as no directory at all.
//
// It also returns the live workload per person, because "who is eligible" and "who is already
// carrying nine things" are the two halves of the same decision and reading them from two places
// invites them to disagree.
router.get('/workforce', authMiddleware, adminOnly, resolveCompany, async (req, res) => {
  try {
    const members = await SCOPE.listWorkforce(req.ctx, { includeInactive: true }, { query });
    const workload = await SCOPE.workloadByUser(req.ctx, { query });
    return res.json({
      company_id: req.ctx.companyId,
      categories: WORKLIST.CATEGORIES,
      members: members.map((m) => ({ ...m, open_items: workload.get(m.user_id) || 0 })),
      // Said plainly, because an empty directory is the normal starting state and the automatic
      // assignment's refusal to invent a person is easy to mistake for a fault.
      detail: members.length
        ? null
        : 'The directory is empty, so automatic assignment assigns nothing and opens an '
          + 'unassigned-work exception instead. Nothing here invents an employee.',
    });
  } catch (e) {
    return res.status(500).json({ error: e.message, code: 'workforce_read_failed' });
  }
});

// ── POST /api/workforce — record what one person does for this company ──────
router.post('/workforce', authMiddleware, adminOnly, resolveCompany, async (req, res) => {
  try {
    const body = req.body || {};
    const userId = String(body.user_id || body.userId || '').trim();
    if (!userId) return res.status(400).json({ error: 'user_id is required', code: 'no_user_id' });

    // ── THE PERSON HAS TO EXIST ────────────────────────────────────────────
    //
    // office_workforce.user_id carries no foreign key, deliberately: `users` lives in db.js and the
    // office schema does not own it. The consequence, found by looking at the rendered form, is
    // that a typed user id nobody checks creates a directory entry for a PERSON WHO DOES NOT
    // EXIST — and the AI COO then assigns real customer work to them, where it sits unacknowledged
    // because there is nobody to acknowledge it. That is an invented employee, which is the one
    // thing this directory was told not to do.
    //
    // Checked here rather than with a constraint because the two tables are in different migration
    // steps, and an FK across that boundary is the ordering hazard that already cost a required
    // migration once.
    const known = await query('SELECT id, name, email, is_active FROM users WHERE id = $1', [userId]);
    const person = known.rows[0];
    if (!person) {
      return res.status(400).json({ error: 'no such user', code: 'unknown_user',
        detail: `${userId} is not a user. The directory records what an EXISTING person does; it `
          + 'does not create one. Add the user first, then record their responsibilities here.' });
    }
    // An inactive user is not refused — somebody on long leave may still hold a book — but it is
    // reported, because silently listing a deactivated account as available staff is how work gets
    // assigned to somebody who cannot log in.
    const inactiveWarning = person.is_active === 0 || person.is_active === false
      ? `${person.name || userId} is marked inactive in the user directory. They can still hold `
        + 'assignments, but check this is intended.'
      : null;

    // EVERY CATEGORY IS VALIDATED AGAINST THE REAL LIST, HERE, at the point a typo would enter.
    // The rule itself only compares strings, so an unrecognised category there is silently eligible
    // for nothing — which looks exactly like a staffing gap and would send somebody hunting for the
    // wrong problem.
    const raw = body.eligible_categories ?? body.eligibleCategories ?? null;
    let eligible = null;
    if (raw !== null && raw !== undefined && String(raw).trim() !== '') {
      const list = (Array.isArray(raw) ? raw : String(raw).split(','))
        .map((s) => String(s).trim()).filter(Boolean);
      const unknown = list.filter((c) => !WORKLIST.CATEGORIES.includes(c));
      if (unknown.length) {
        return res.status(400).json({ error: 'unknown worklist category', code: 'bad_category',
          detail: `not recognised: ${unknown.join(', ')}. Valid: ${WORKLIST.CATEGORIES.join(', ')}` });
      }
      eligible = list.join(',');
    }

    const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
    const startHour = num(body.work_start_hour ?? body.workStartHour);
    const endHour = num(body.work_end_hour ?? body.workEndHour);
    if ((startHour === null) !== (endHour === null)) {
      return res.status(400).json({ error: 'working hours need both a start and an end',
        code: 'bad_hours', detail: 'half a window is not a window; omit both to leave hours unrecorded' });
    }
    const maxOpen = num(body.max_open_items ?? body.maxOpenItems);
    if (maxOpen !== null && !(Number.isInteger(maxOpen) && maxOpen > 0)) {
      return res.status(400).json({ error: 'max_open_items must be a positive whole number',
        code: 'bad_cap' });
    }
    const unavailableUntil = body.unavailable_until || body.unavailableUntil || null;
    if (unavailableUntil && Number.isNaN(new Date(unavailableUntil).getTime())) {
      return res.status(400).json({ error: 'unavailable_until is not a date', code: 'bad_date' });
    }
    // A timezone is checked here rather than discovered at assignment time, where an unrecognised
    // one makes availability unknowable and the person silently stops receiving work.
    const timezone = body.timezone ? String(body.timezone).trim() : null;
    if (timezone) {
      try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }); } catch (_) {
        return res.status(400).json({ error: 'unrecognised timezone', code: 'bad_timezone',
          detail: `${timezone} is not an IANA timezone name` });
      }
    }

    const saved = await SCOPE.upsertWorkforceMember(req.ctx, {
      userId,
      displayName: body.display_name || body.displayName || null,
      responsibilities: body.responsibilities ? String(body.responsibilities).slice(0, 2000) : null,
      eligibleCategories: eligible,
      timezone,
      workDays: body.work_days || body.workDays || null,
      workStartHour: startHour, workEndHour: endHour,
      maxOpenItems: maxOpen,
      unavailableUntil, unavailableReason: body.unavailable_reason || body.unavailableReason || null,
      active: body.active === undefined ? true : !!body.active,
      // Never from the body. A record of who may be handed a customer, whose author can be set by
      // the caller, is not a record.
      upsertedBy: req.user.email || req.user.id,
    }, { query });

    return res.json({ member: saved, user_id: userId,
      person: { name: person.name || null, email: person.email || null },
      warning: inactiveWarning,
      performs_nothing_else: 'This records eligibility. It does not create a login, notify the '
        + 'person, or assign them anything — the next AI COO shift assigns within these rules.' });
  } catch (e) {
    return res.status(500).json({ error: e.message, code: 'workforce_write_failed' });
  }
});

// ── POST /api/worklist/acknowledge · /api/worklist/complete ─────────────────
//
// THE ONE PLACE ON THIS ROUTER A NON-ADMIN MAY ACT, AND WHY THAT IS NOT A WIDENING.
//
// Every read here is adminOnly because the surface crosses tiers by construction (see the header).
// These two are WRITES, and they are scoped to rows that already name the caller: a non-admin gets
// `ownerUserId` passed into the accessor, so the UPDATE's own WHERE clause can only match their own
// assignment. A mismatch updates zero rows, which is the refusal — the authorization is in the
// statement rather than in a check somebody can forget.
//
// An admin passes no constraint and may tick on behalf of somebody, which is what makes a stuck
// queue recoverable without impersonating anybody.
//
// THE DISCLOSURE DECISION HAS SINCE BEEN MADE. This note used to say an employee-facing worklist
// was deliberately absent because serving an assignment's DETAIL — the customer, the evidence, the
// next action — to a lower role was the founder's call and not an engineering one. §2 made that
// call: authorized, with the detail limited to "appropriate customer information and communication
// history" and the authorization validated at the database and API boundaries rather than through
// UI visibility. The employee routes below are that, and they are narrowed four ways:
//
//   authenticated identity   authMiddleware, as everywhere else
//   company membership       an ACTIVE office_workforce row, read per request — so revocation
//                            takes effect on the next call rather than at the next deploy
//   assignment ownership     the owner predicate lives in the UPDATE's WHERE clause; zero rows
//                            updated is the refusal
//   item scope               the response is built from the caller's own assignment keys. Nothing
//                            unassigned, nobody else's assignment, no supplier record, no
//                            administrative control, and no organization-wide total.
function actorOf(req) { return req.user.email || req.user.id; }
function isAdmin(req) { return req.user.role === 'admin' || req.user.role === 'super_admin'; }

// ── MEMBERSHIP, CHECKED PER REQUEST ─────────────────────────────────────────
//
// Returns the member row, or writes the refusal and returns null. Read on EVERY request rather
// than trusted from the token, because the point of a revocation is that it applies now: a
// membership cached in a session would keep a removed employee working until they signed out.
//
// An admin is let through without a directory row. They already bypass the owner predicate so a
// stuck queue can be recovered, and requiring the founder to enrol himself in his own workforce
// directory to unstick it would be ceremony, not control. The distinction is recorded in the
// response so nobody reads an admin's action as an employee's.
async function memberOr403(req, res) {
  if (isAdmin(req)) return { admin: true, user_id: req.user.id };
  let m;
  try {
    m = await SCOPE.activeWorkforceMember(req.ctx, req.user.id, { query });
  } catch (e) {
    // An unreadable directory is not permission. Denying a working employee for a minute is
    // recoverable; admitting a revoked one is not.
    res.status(503).json({ error: 'the workforce directory could not be read', code: 'membership_unreadable',
      detail: e.message, note: 'Access is refused while membership cannot be established.' });
    return null;
  }
  if (!m) {
    res.status(403).json({ error: 'you are not a member of this company\'s workforce',
      code: 'not_a_member',
      detail: 'An administrator adds people to the workforce directory before they can hold or act '
        + 'on commercial work.' });
    return null;
  }
  if (m.revoked) {
    res.status(403).json({ error: 'your workforce membership is inactive', code: 'membership_revoked',
      detail: 'Assignments you hold are unchanged, but you cannot act on them until an '
        + 'administrator reactivates you.' });
    return null;
  }
  return m;
}

// ── GET /api/my-worklist — one employee's own work, and nothing else ─────────
//
// Built from the caller's own live assignment keys. The full worklist IS constructed, because that
// is where an item's customer and evidence come from and rebuilding a second, thinner version of
// it would be a second place for the two to disagree — but only the owner's keys are serialized,
// and a test asserts that an unassigned item never appears in the response.
//
// WHAT IS WITHHELD, and it is withheld by construction rather than by omission: every item not
// assigned to the caller, every other employee's assignment, the organization-wide counts and
// totals the Command Center shows, the supplier side of the book entirely, and every
// administrative control. The caller cannot widen any of it by asking — there is no scope,
// owner or company parameter on this route.
router.get('/my-worklist', authMiddleware, resolveCompany, async (req, res) => {
  const member = await memberOr403(req, res);
  if (!member) return undefined;
  try {
    const mine = await SCOPE.listAssignmentsForOwner(req.ctx, { ownerUserId: req.user.id }, { query });
    const byKey = new Map(mine.map((a) => [a.item_key, a]));
    if (!byKey.size) {
      return res.json({ items: [], count: 0,
        detail: 'You hold no live commercial assignments. This is not an empty company — it is an '
          + 'empty list of YOUR work.' });
    }
    const wl = await WORKLIST.buildWorklist(req.ctx, { deps: { query } });
    // `it.id` IS the assignment's item_key. buildWorklist itself joins ownership with
    // `ownerByItem.get(it.id)`, and a worklist item has no `key` field at all — filtering on
    // `it.key` matched nothing, so every assignment reported as orphaned and the employee's page
    // was empty. Every unit test and the whole release gate stayed green; the browser run is what
    // found it. Matching the field buildWorklist matches on keeps the two from drifting again.
    const items = (wl.items || [])
      .filter((it) => byKey.has(it.id))
      .map((it) => {
        const a = byKey.get(it.id);
        return {
          ...it,
          assignment: {
            id: a.id, category: a.category, assigned_by: a.assigned_by, assigned_at: a.assigned_at,
            due_at: a.due_at, note: a.note,
            acknowledged_at: a.acknowledged_at,
            progress_note: a.progress_note, progress_at: a.progress_at,
          },
        };
      });
    // An assignment whose item is no longer in the worklist is reported as such rather than
    // dropped: the work was given to this person and silently losing it is worse than saying the
    // underlying record has moved.
    const orphaned = mine
      .filter((a) => !items.some((it) => it.id === a.item_key))
      .map((a) => ({ assignment_id: a.id, item_key: a.item_key, category: a.category,
        detail: 'assigned to you, but the underlying record is no longer on the worklist' }));
    return res.json({ items, count: items.length, orphaned,
      acting_as: member.admin ? 'administrator' : 'employee',
      scope: 'Only commercial items assigned to you. Organization-wide figures, other people\'s '
        + 'assignments and supplier records are not in this response and cannot be requested here.' });
  } catch (e) {
    return res.status(500).json({ error: e.message, code: 'my_worklist_failed' });
  }
});

// ── POST /api/worklist/progress — where something has got to ─────────────────
//
// The third state, between acknowledged and completed. Owner-constrained in the UPDATE like the
// other two, and refused on a completed assignment: progress on finished work would let a
// completion be quietly reinterpreted after the fact.
router.post('/worklist/progress', authMiddleware, resolveCompany, async (req, res) => {
  const member = await memberOr403(req, res);
  if (!member) return undefined;
  try {
    const body = req.body || {};
    const assignmentId = String(body.assignment_id || body.assignmentId || '').trim();
    const note = String(body.note || '').trim();
    if (!assignmentId) return res.status(400).json({ error: 'assignment_id is required', code: 'no_assignment_id' });
    if (!note) return res.status(400).json({ error: 'a note is required: an empty progress update reports nothing', code: 'no_note' });
    const row = await SCOPE.recordAssignmentProgress(req.ctx, {
      assignmentId, note, by: actorOf(req),
      ownerUserId: isAdmin(req) ? null : req.user.id,
    }, { query });
    if (!row) {
      return res.status(404).json({ recorded: false, assignment_id: assignmentId,
        detail: 'no live, incomplete assignment with that id that you may act on' });
    }
    return res.json({ recorded: true, assignment: row,
      performs_nothing_else: 'This records where the work has got to. It does not complete it, '
        + 'contacts nobody, and notifies nobody.' });
  } catch (e) {
    return res.status(500).json({ error: e.message, code: 'progress_failed' });
  }
});

// ── GET /api/my-appointments · POST /api/my-appointments ─────────────────────
//
// Scoped by owner in SQL, not by filtering the company's book afterwards: listOpenAppointments
// returns every appointment in the company, which is the organization-wide commercial information
// §2 says an employee must not see.
//
// Creating one requires a live assignment for the item it relates to, so an employee can arrange a
// follow-up for work they hold and nothing else. `owner_user_id` and `status` are set from the
// session and a constant — not from the body — so this cannot be used to put an appointment on
// somebody else's calendar or to mark one confirmed without the customer.
router.get('/my-appointments', authMiddleware, resolveCompany, async (req, res) => {
  const member = await memberOr403(req, res);
  if (!member) return undefined;
  try {
    const rows = await SCOPE.listAppointmentsForOwner(req.ctx, { ownerUserId: req.user.id }, { query });
    return res.json({ appointments: rows, count: rows.length,
      scope: 'Only appointments where you are the owner.' });
  } catch (e) {
    return res.status(500).json({ error: e.message, code: 'my_appointments_failed' });
  }
});

router.post('/my-appointments', authMiddleware, resolveCompany, async (req, res) => {
  const member = await memberOr403(req, res);
  if (!member) return undefined;
  try {
    const body = req.body || {};
    const itemKey = String(body.related_item_key || body.relatedItemKey || '').trim();
    const subject = String(body.subject || '').trim();
    const scheduledAt = body.scheduled_at || body.scheduledAt || null;
    if (!itemKey) return res.status(400).json({ error: 'related_item_key is required: an appointment belongs to a piece of assigned work', code: 'no_item_key' });
    if (!subject) return res.status(400).json({ error: 'subject is required', code: 'no_subject' });
    if (!scheduledAt) return res.status(400).json({ error: 'scheduled_at is required: an appointment with no time is not one', code: 'no_time' });
    const when = new Date(scheduledAt);
    if (Number.isNaN(when.getTime())) {
      return res.status(400).json({ error: 'scheduled_at is not a date', code: 'bad_time' });
    }
    const owns = await SCOPE.ownsLiveAssignment(req.ctx, { ownerUserId: req.user.id, itemKey }, { query });
    if (!owns && !isAdmin(req)) {
      // Same 404 as an item that does not exist. Telling an employee that an item exists but is
      // somebody else's is itself a disclosure about the company's book.
      return res.status(404).json({ created: false, item_key: itemKey,
        detail: 'no live assignment for this item that you may act on' });
    }
    const row = await SCOPE.scheduleAppointment(req.ctx, {
      id: `apt-${require('crypto').randomUUID()}`,
      subject,
      scheduledAt: when.toISOString(),
      durationMinutes: Number.isFinite(Number(body.duration_minutes)) ? Math.max(1, Math.floor(Number(body.duration_minutes))) : null,
      customerName: body.customer_name ? String(body.customer_name).slice(0, 200) : null,
      customerCompany: body.customer_company ? String(body.customer_company).slice(0, 200) : null,
      customerEmail: body.customer_email ? String(body.customer_email).slice(0, 320) : null,
      location: body.location ? String(body.location).slice(0, 300) : null,
      // From the session and a constant, never the body.
      ownerUserId: req.user.id,
      relatedItemKey: itemKey,
      status: 'proposed',
      notes: body.notes ? String(body.notes).slice(0, 2000) : null,
      createdBy: actorOf(req),
    }, { query });
    return res.status(201).json({ created: true, appointment: row,
      performs_nothing_else: 'This records a proposed time against work you hold. It sends no '
        + 'invitation, emails nobody, and confirms nothing with the customer.' });
  } catch (e) {
    return res.status(500).json({ error: e.message, code: 'create_appointment_failed' });
  }
});

router.post('/worklist/acknowledge', authMiddleware, resolveCompany, async (req, res) => {
  const member = await memberOr403(req, res);
  if (!member) return undefined;
  try {
    const itemKey = String((req.body || {}).item_key || (req.body || {}).itemKey || '').trim();
    if (!itemKey) return res.status(400).json({ error: 'item_key is required', code: 'no_item_key' });
    const r = await SCOPE.acknowledgeAssignment(req.ctx, {
      itemKey,
      acknowledgedBy: actorOf(req),
      ownerUserId: isAdmin(req) ? null : req.user.id,
    }, { query });
    if (!r.acknowledged) {
      // One status for two causes on purpose: "no such live assignment" and "not yours" are the
      // same 404 to a non-admin, because distinguishing them tells them an item exists.
      return res.status(404).json({ acknowledged: false, item_key: itemKey,
        detail: 'no live unacknowledged assignment for this item that you may act on' });
    }
    return res.json({ acknowledged: true, assignment: r.row,
      performs_nothing_else: 'This records that it has been seen. It does not complete it and '
        + 'notifies nobody.' });
  } catch (e) {
    return res.status(500).json({ error: e.message, code: 'acknowledge_failed' });
  }
});

router.post('/worklist/complete', authMiddleware, resolveCompany, async (req, res) => {
  const member = await memberOr403(req, res);
  if (!member) return undefined;
  try {
    const body = req.body || {};
    const itemKey = String(body.item_key || body.itemKey || '').trim();
    if (!itemKey) return res.status(400).json({ error: 'item_key is required', code: 'no_item_key' });
    const r = await SCOPE.completeAssignment(req.ctx, {
      itemKey,
      completedBy: actorOf(req),
      note: body.note ? String(body.note).slice(0, 2000) : null,
      ownerUserId: isAdmin(req) ? null : req.user.id,
    }, { query });
    if (!r.completed) {
      return res.status(404).json({ completed: false, item_key: itemKey,
        detail: 'no live incomplete assignment for this item that you may act on' });
    }
    return res.json({ completed: true, assignment: r.row,
      performs_nothing_else: 'Ownership is kept, so the next AI COO shift does not hand the '
        + 'finished work to somebody else. The underlying customer record is not changed.' });
  } catch (e) {
    return res.status(500).json({ error: e.message, code: 'complete_failed' });
  }
});

// ── GET /api/workforce/report — one person's book, and how the team is doing ─
//
// This is the "employee-specific worklist" and the "per-employee commercial performance" in one
// read, because they are the same question asked two ways and splitting them would let the two
// disagree about the same moment.
//
// `owner` narrows to one person. Admin-gated: it is a view OF employees, not a view FOR them.
router.get('/workforce/report', authMiddleware, adminOnly, resolveCompany, async (req, res) => {
  try {
    const owner = req.query.owner ? String(req.query.owner).trim() : null;
    const sinceDays = Number(req.query.since_days) > 0 ? Math.floor(Number(req.query.since_days)) : 30;
    const staleHours = Number(req.query.stale_hours) > 0 ? Math.floor(Number(req.query.stale_hours)) : 24;

    const [performance, attention] = await Promise.all([
      SCOPE.assignmentPerformance(req.ctx, { sinceDays }, { query }),
      SCOPE.listAssignmentAttention(req.ctx, { staleHours }, { query }),
    ]);
    const assignments = owner
      ? await SCOPE.listAssignmentsForOwner(req.ctx, { ownerUserId: owner, includeCompleted: true }, { query })
      : null;

    return res.json({
      company_id: req.ctx.companyId,
      window_days: sinceDays,
      stale_hours: staleHours,
      owner: owner || null,
      // Two separate conditions, never merged: "nobody has looked at this" is an escalation,
      // "somebody is working on it and it is late" is a different conversation.
      attention: {
        overdue: attention.filter((a) => a.overdue),
        unacknowledged: attention.filter((a) => a.unacknowledged),
      },
      performance,
      assignments,
      // Said plainly, because a performance table with no revenue in it invites the assumption that
      // revenue was measured and came out at zero.
      detail: 'Performance counts work handled and how promptly. It does NOT include revenue or '
        + 'conversion: no table in this schema attributes an order to an assignee, so any such '
        + 'number here would be invented.',
    });
  } catch (e) {
    return res.status(500).json({ error: e.message, code: 'workforce_report_failed' });
  }
});

module.exports = router;
