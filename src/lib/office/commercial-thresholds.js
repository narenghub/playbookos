// ── THE NUMBERS THAT DECIDE WHEN COMMERCIAL WORK IS LATE OR THIN ────────────
//
// A leaf module with no requires, for one reason: these figures are needed by the autonomous
// employee (src/lib/office/commercial-manager.js, which may not reach a transport or a model
// client) AND by the human worklist (src/lib/office/worklist.js, which is a read surface). Two
// copies of "seven days" are two chances to drift, and the day they drift the employee chases a
// follow-up the founder's worklist does not show, or the reverse.
//
// Keeping them here rather than importing one agent from the other also avoids dragging the
// employee's whole require graph — registry, tracker, autonomy — into a read-only module that
// needs a single integer.
'use strict';

/**
 * Silence, in days, after which an open conversation is a follow-up somebody owes.
 *
 * Seven days is a working week: short enough that a buyer has not gone cold, long enough that it
 * is not chasing somebody who replied on Friday.
 */
const FOLLOW_UP_SILENCE_DAYS = 7;

/**
 * Below this many actionable commercial items, the pipeline is thin enough to request discovery.
 */
const PROSPECT_FLOOR = 5;

/**
 * Days a DISCOVERED prospect may sit with a prepared pitch nobody has approved before it is late.
 *
 * Deliberately shorter than FOLLOW_UP_SILENCE_DAYS, because these are different situations. A quiet
 * conversation has at least had contact and the next move is a judgement call. A prospect with a
 * written, verified-address pitch sitting unapproved is work the machine has already finished and a
 * person has not looked at — the whole point of discovering them was to act while the trial is live.
 */
const PROSPECT_APPROVAL_DAYS = 2;

module.exports = { FOLLOW_UP_SILENCE_DAYS, PROSPECT_FLOOR, PROSPECT_APPROVAL_DAYS };
