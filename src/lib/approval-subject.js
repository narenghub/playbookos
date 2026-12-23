// ── WHAT IS THIS PROPOSAL ABOUT? ─────────────────────────────────────────────
//
// approval_queue had no subject, so nothing could tell that 147 pending rows all asked somebody to
// source 2-amino-4-fluoropyridine. On 2026-12-23 it held 4,792 pending items, 2,741 of them repeats, and
// nobody could work it. One definition, used by the writer (one pending item per subject) and by the
// clean-up script (which marks older repeats superseded), so the two cannot disagree.
'use strict';

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

/** A stable key, or null when the subject is unknown. NULL is never treated as a duplicate. */
function subjectKey(actionType, payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  if (p.inquiry_id) return `inquiry:${p.inquiry_id}`;
  if (/^(performance|hr)_/.test(String(actionType))) {
    const who = p.user_id || p.user;
    return who ? `user:${norm(who)}` : null;
  }
  if (/sourc/.test(String(actionType))) {
    const m = norm(p.molecule || p.molecule_name);
    return m ? `molecule:${m}` : null;
  }
  return null;
}

module.exports = { subjectKey };
