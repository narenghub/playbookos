// ── WHAT AN ASSIGNMENT NEEDS NEXT, AND FROM WHOM ────────────────────────────
//
//   const W = require('./assignment-workflow');
//   W.attention(row, { now })      // { state, severity, because, next_action, next_actor }
//   W.canAcknowledge(row, actor)   // the assignee, and nobody else
//   W.escalationDue(row, { now })  // null, or { to, reason }
//
// Owner directive 2026-12-02: "Durable employee assignment, acknowledgment, completion and
// escalation."
//
// ── THE MODELLING DECISION, AND WHY IT IS NOT A STATUS ──────────────────────
//
// Acknowledgment and escalation are FACTS ABOUT an assignment, not states of it. An acknowledged
// assignment is still open. So is an escalated one. Folding either into `status` would make the
// two states that matter most impossible to express — open AND unacknowledged, open AND escalated
// — because a row has exactly one status.
//
// The first of those is the entire reason to track acknowledgment. SILENCE IS THE SIGNAL. An
// assignment nobody has opened is not progressing, and against a board that records only "open" it
// is indistinguishable from one being actively worked.
//
// ── WHY ESCALATION IS COMPUTED AND NOT STORED AS A FLAG ─────────────────────
//
// `escalationDue` derives from the row and the clock. A stored "needs escalation" boolean would be
// a cached judgement that goes stale the moment a deadline moves or somebody acknowledges — and a
// stale escalation is worse than none, because it trains the reader to ignore the column.
//
// What IS stored is the escalation EVENT: who it went to, when, and why. That is a fact and does
// not go stale.
//
// ── THE CLOCK IS AN ARGUMENT ────────────────────────────────────────────────
//
// Every function takes `now`. A module that reads the clock itself cannot be tested across a
// deadline boundary without moving the system clock, and the boundary is the only interesting part.

'use strict';

const DAY_MS = 86_400_000;

// How long an assignee may stay silent before silence is itself the problem. Deliberately short
// relative to a federal response window: the cost of a nudge is small, and the cost of discovering
// on the due date that nobody ever opened it is the bid.
const ACK_GRACE_HOURS = 24;

// Within this many days of the due date, an unacknowledged assignment stops being a nudge and
// becomes an escalation regardless of the grace window.
const URGENT_WITHIN_DAYS = 2;

const LIVE_STATUSES = Object.freeze(['open', 'blocked']);
const TERMINAL_STATUSES = Object.freeze(['done', 'cancelled']);

/** Dates from Postgres arrive as Date; from JSON as string. Both, or null — never a guess. */
function asDate(v) {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Whole days from now until `due_on`, counted on the DATE, not the instant.
 *
 * due_on is a DATE column. Comparing it as an instant makes everything due today look overdue
 * from 00:00 UTC onward, which in Chicago is the previous evening. The repository has already
 * paid for this once: five defects from String(x).slice(0,10) on a Date.
 */
function daysUntilDue(dueOn, now) {
  const d = asDate(dueOn);
  if (!d) return null;
  const dueUtcMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const nowUtcMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.round((dueUtcMidnight - nowUtcMidnight) / DAY_MS);
}

function isAcknowledged(row) {
  return !!(row && row.acknowledged_at);
}

function isEscalated(row) {
  return !!(row && row.escalated_at);
}

function isLive(row) {
  return LIVE_STATUSES.includes(row && row.status);
}

/**
 * Only the assignee acknowledges, and acknowledgment happens once.
 *
 * Not the assigner, and not an admin "on their behalf" — the point of the record is that a named
 * person said they have it. An acknowledgment somebody else entered answers a different question
 * from the one the escalation rule asks.
 */
function canAcknowledge(row, actor) {
  if (!row) return { ok: false, because: 'no assignment' };
  if (!actor) return { ok: false, because: 'acknowledgment requires a named actor' };
  if (!isLive(row)) return { ok: false, because: `this assignment is ${row.status}; there is nothing to acknowledge` };
  if (isAcknowledged(row)) {
    return { ok: false, because: `already acknowledged by ${row.acknowledged_by}`, already: true };
  }
  if (String(row.assigned_to) !== String(actor)) {
    return {
      ok: false,
      because: `only ${row.assigned_to} can acknowledge this. An acknowledgment entered by someone `
        + 'else answers a different question from the one escalation asks.',
    };
  }
  return { ok: true };
}

/**
 * Closing is an account of what happened, mirroring the database constraint.
 *
 * The length floor is checked here as well as in Postgres so the caller gets a usable message
 * instead of a constraint violation — and in Postgres as well as here, because a check that only
 * exists in the application is one a second writer skips.
 */
function canResolve(row, actor, { status, resolution } = {}) {
  if (!row) return { ok: false, because: 'no assignment' };
  if (!TERMINAL_STATUSES.includes(status)) {
    return { ok: false, because: `resolution status must be one of ${TERMINAL_STATUSES.join(', ')}` };
  }
  if (!isLive(row)) return { ok: false, because: `this assignment is already ${row.status}` };
  if (!actor) return { ok: false, because: 'closing an assignment requires a named actor' };
  const text = String(resolution || '').trim();
  if (text.length < 10) {
    return {
      ok: false,
      because: 'a terminal status carries an account of what happened. "done" with no resolution is '
        + 'the status flip this is built to prevent.',
    };
  }
  return { ok: true };
}

/**
 * Whether this assignment should be escalated NOW, and why. Null when it should not.
 *
 * Three reasons, in descending order of how bad they are, and the FIRST match wins so the message
 * names the worst thing rather than the first thing noticed:
 *
 *   overdue        — the due date has passed and the work is not closed
 *   due_unack      — due within URGENT_WITHIN_DAYS and still nobody has said they have it
 *   silent         — unacknowledged past the grace window
 *
 * Already-escalated rows return null: escalation is an event, and raising it twice for the same
 * cause turns the signal into noise. A SECOND escalation for a WORSE cause is allowed, which is
 * why the stored reason is compared rather than the mere presence of a timestamp.
 */
function escalationDue(row, { now = new Date(), ackGraceHours = ACK_GRACE_HOURS } = {}) {
  if (!row || !isLive(row)) return null;

  const days = daysUntilDue(row.due_on, now);
  const assignedAt = asDate(row.assigned_at);
  const silentHours = assignedAt ? (now.getTime() - assignedAt.getTime()) / 3_600_000 : 0;
  const ack = isAcknowledged(row);

  let candidate = null;
  if (days !== null && days < 0) {
    candidate = {
      cause: 'overdue',
      reason: `Overdue by ${Math.abs(days)} day(s) and still ${row.status}. `
        + `Assigned to ${row.assigned_to} for ${row.responsibility}.`,
    };
  } else if (!ack && days !== null && days <= URGENT_WITHIN_DAYS) {
    candidate = {
      cause: 'due_unack',
      reason: `Due in ${days} day(s) and ${row.assigned_to} has not acknowledged it. `
        + 'Nobody has confirmed they are working on this.',
    };
  } else if (!ack && silentHours >= ackGraceHours) {
    candidate = {
      cause: 'silent',
      reason: `Unacknowledged for ${Math.floor(silentHours)}h since assignment. `
        + `${row.assigned_to} has not confirmed receipt of ${row.responsibility}.`,
    };
  }
  if (!candidate) return null;

  if (isEscalated(row)) {
    // Re-escalate only for a strictly worse cause. Comparing the stored reason text rather than a
    // cause column because the column does not exist and inventing one would be a migration for a
    // comparison that the reason already supports.
    const already = String(row.escalation_reason || '');
    const wasOverdue = /^Overdue by/.test(already);
    if (candidate.cause !== 'overdue' || wasOverdue) return null;
  }

  return { to: row.assigned_by, ...candidate };
}

/**
 * One line a board can render, and one action a person can take.
 *
 * severity orders the board. The ordering is the product decision: an overdue item outranks an
 * unacknowledged one, and both outrank work that is simply in progress.
 */
function attention(row, { now = new Date() } = {}) {
  if (!row) return null;
  if (TERMINAL_STATUSES.includes(row.status)) {
    return {
      state: row.status,
      severity: 0,
      because: row.resolution || `${row.status} with no recorded account`,
      next_action: null,
      next_actor: null,
    };
  }

  const days = daysUntilDue(row.due_on, now);
  const esc = escalationDue(row, { now });

  if (esc) {
    return {
      state: esc.cause,
      severity: esc.cause === 'overdue' ? 4 : 3,
      because: esc.reason,
      next_action: 'escalate',
      next_actor: esc.to,
    };
  }
  if (!isAcknowledged(row)) {
    return {
      state: 'awaiting_acknowledgment',
      severity: 2,
      because: `${row.assigned_to} has not yet confirmed they have this.`,
      next_action: 'acknowledge',
      next_actor: row.assigned_to,
    };
  }
  if (row.status === 'blocked') {
    return {
      state: 'blocked',
      severity: 3,
      because: `Acknowledged by ${row.acknowledged_by} and reported blocked.`,
      next_action: 'unblock',
      next_actor: row.assigned_by,
    };
  }
  return {
    state: 'in_progress',
    severity: 1,
    because: `Acknowledged by ${row.acknowledged_by}; due in ${days} day(s).`,
    next_action: 'complete',
    next_actor: row.assigned_to,
  };
}

/** The board order: worst first, then soonest due, then oldest. Total and deterministic. */
function boardOrder(rows, { now = new Date() } = {}) {
  return [...rows].sort((a, b) => {
    const sa = attention(a, { now });
    const sb = attention(b, { now });
    if (sb.severity !== sa.severity) return sb.severity - sa.severity;
    const da = daysUntilDue(a.due_on, now);
    const db = daysUntilDue(b.due_on, now);
    if (da !== db) return (da ?? 1e9) - (db ?? 1e9);
    // A deterministic tiebreak, so two renders of the same board are the same board.
    return String(a.id).localeCompare(String(b.id));
  });
}

module.exports = {
  ACK_GRACE_HOURS,
  URGENT_WITHIN_DAYS,
  LIVE_STATUSES,
  TERMINAL_STATUSES,
  daysUntilDue,
  isAcknowledged,
  isEscalated,
  isLive,
  canAcknowledge,
  canResolve,
  escalationDue,
  attention,
  boardOrder,
};
