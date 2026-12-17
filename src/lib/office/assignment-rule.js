// ── WHO GETS THIS PIECE OF WORK ─────────────────────────────────────────────
//
// Pure. No database, no clock of its own, no network — it takes the directory, the current live
// workload and a time, and returns a decision with a reason. That shape is deliberate: the rule is
// the part most likely to be argued about, and an argument about who got assigned what should be
// settleable by reading one function and its tests rather than by replaying a shift.
//
// ── WHAT IT REFUSES TO DO ───────────────────────────────────────────────────
//
// It never invents a person, a skill or an availability window. Every input comes from the
// founder-populated directory (office_workforce), and where the directory is silent the rule treats
// the answer as UNKNOWN rather than as permission:
//
//   • no eligible categories recorded → eligible for nothing. An employee is not implicitly
//     qualified for every kind of customer work because nobody has said otherwise.
//   • no working hours recorded → hours are not a reason to exclude, and the decision says so. The
//     alternative (assume 9–5) would silently route a customer to somebody who is not there.
//   • no capacity cap recorded → capacity is not a reason to exclude, and the decision says so.
//
// So an empty directory produces `no_eligible_employee`, which the caller turns into an exception
// for a person to resolve. "We do not know who should do this" is a real answer and the only honest
// one when nobody has been entered.

'use strict';

// NO CATEGORY LIST IS IMPORTED HERE, DELIBERATELY. The canonical list is CATEGORIES in
// worklist.js, and that module reads the database — importing it would make this one impure for a
// constant it does not need, since the rule only ever compares the item's category against what the
// directory recorded. The API route that WRITES eligible_categories validates against the real list;
// that is the right place for it, because that is where a typo would enter.

/** Parses a comma-separated directory field into a trimmed, lowercased set. Empty → empty set. */
function parseList(v) {
  if (v === null || v === undefined) return [];
  return String(v).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/**
 * Is this member within their recorded working hours at `now`?
 *
 * Returns true / false / null, and NULL IS NOT FALSE: it means the directory does not say, which
 * the caller must not read as "unavailable" (that would empty a directory nobody has finished
 * filling in) nor as "available" without recording that it was a guess.
 *
 * The timezone is applied with Intl rather than arithmetic on the offset, because an hour offset
 * stored as a number is wrong twice a year in every zone that observes DST.
 */
function withinWorkingHours(member, now) {
  const days = parseList(member.work_days);
  const hasHours = member.work_start_hour !== null && member.work_start_hour !== undefined
    && member.work_end_hour !== null && member.work_end_hour !== undefined;
  if (!days.length && !hasHours) return null;

  let hour = null;
  let day = null;
  try {
    const tz = member.timezone || 'UTC';
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hour: 'numeric', hour12: false, weekday: 'short',
    }).formatToParts(now);
    const h = parts.find((p) => p.type === 'hour');
    const w = parts.find((p) => p.type === 'weekday');
    hour = h ? Number(h.value) : null;
    day = w ? String(w.value).slice(0, 3).toLowerCase() : null;
  } catch (_) {
    // An unrecognised timezone is a directory error, not grounds to route work to somebody whose
    // local time cannot be established.
    return null;
  }
  if (hour === null || Number.isNaN(hour)) return null;
  // Intl renders midnight as 24 in some locales; normalise so 0 and 24 do not disagree.
  if (hour === 24) hour = 0;

  if (days.length && day && !days.includes(day)) return false;
  if (hasHours && !(hour >= member.work_start_hour && hour < member.work_end_hour)) return false;
  return true;
}

/**
 * Decide an owner for one item.
 *
 * @param {object}   item     { id, category }
 * @param {object[]} members  office_workforce rows for this company
 * @param {Map}      workload user_id → number of live assignments
 * @param {Date}     now
 * @returns {{ assign: string|null, reason: string, detail: string, considered: object[] }}
 */
function decideOwner({ item, members = [], workload = new Map(), now = new Date() } = {}) {
  const category = item && item.category ? String(item.category) : null;
  const considered = [];

  if (!category) {
    return { assign: null, reason: 'no_category', considered,
      detail: 'the item has no category, so eligibility cannot be established' };
  }

  for (const m of members) {
    const why = [];
    let ok = true;

    if (m.active === false) { ok = false; why.push('inactive'); }

    const eligible = parseList(m.eligible_categories);
    if (!eligible.length) { ok = false; why.push('no eligible categories recorded'); }
    else if (!eligible.includes(category.toLowerCase())) { ok = false; why.push(`not eligible for ${category}`); }

    if (m.unavailable_until && new Date(m.unavailable_until) > now) {
      ok = false;
      why.push(`unavailable until ${new Date(m.unavailable_until).toISOString()}`
        + (m.unavailable_reason ? ` (${m.unavailable_reason})` : ''));
    }

    const hours = withinWorkingHours(m, now);
    if (hours === false) { ok = false; why.push('outside recorded working hours'); }

    const load = workload.get(m.user_id) || 0;
    const cap = (m.max_open_items === null || m.max_open_items === undefined) ? null : m.max_open_items;
    if (cap !== null && load >= cap) { ok = false; why.push(`at capacity (${load}/${cap})`); }

    considered.push({
      user_id: m.user_id, eligible: ok, load, cap,
      hours_known: hours !== null,
      reasons: why,
    });
  }

  const candidates = considered.filter((c) => c.eligible);
  if (!candidates.length) {
    return { assign: null, reason: 'no_eligible_employee', considered,
      detail: members.length
        ? `${members.length} member(s) in the directory, none eligible for ${category}`
        : 'the workforce directory is empty for this company' };
  }

  // LOWEST LIVE WORKLOAD WINS, THEN THE LOWEST USER ID.
  //
  // The tie-break is not cosmetic. Without a deterministic one, two shifts a minute apart could
  // route the same kind of work to different people for no reason anybody could reconstruct, and
  // "why did Raj get this one" would have no answer. Sorting by id is arbitrary but STABLE, which
  // is the property that matters for an audit trail.
  candidates.sort((a, b) => (a.load - b.load) || String(a.user_id).localeCompare(String(b.user_id)));
  const pick = candidates[0];

  const caveats = [];
  if (!pick.hours_known) caveats.push('working hours are not recorded, so availability was not checked');
  if (pick.cap === null) caveats.push('no capacity cap is recorded, so load was not bounded');

  return {
    assign: pick.user_id,
    reason: 'lowest_workload',
    considered,
    detail: `${pick.user_id} has ${pick.load} open item(s), the fewest of ${candidates.length} `
      + `eligible for ${category}`
      + (caveats.length ? `. Caveats: ${caveats.join('; ')}` : ''),
  };
}

module.exports = { decideOwner, withinWorkingHours, parseList };
