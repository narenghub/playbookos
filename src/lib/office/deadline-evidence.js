// ── WHAT A DEADLINE IS BACKED BY ────────────────────────────────────────────
//
// Pure and deterministic: no database, no network, no clock of its own. `now` is passed in.
//
// ── THE PROBLEM THIS SOLVES ─────────────────────────────────────────────────
//
// `is_biddable` is a generated column, and one of its conjuncts is
// `deadline_confirmed_at IS NOT NULL`. On 2026-12-01 that field was null for all 199 current
// opportunities, so the board reported 0 biddable out of 199 — including 149 open solicitations
// with firm future deadlines.
//
// The gate is right. It is there because a bid board is a machine for missing deadlines, and a
// harvested date is a date somebody's scraper believed. What was missing is the other half: a
// person asked to confirm a deadline had NOTHING TO CONFIRM AGAINST. To check one notice they
// would have to find the solicitation, read it, then read every amendment in sequence. For 149
// notices nobody will, which is why the field stayed null and the gate — correctly closed —
// looked like a broken product.
//
// So this module assembles the evidence packet for a human confirmation. It does not perform one.
//
// ── WHAT IT WILL NOT DO ─────────────────────────────────────────────────────
//
// It NEVER writes deadline_confirmed_at or deadline_confirmed_by. Those stay the sole output of
// opportunity-tracker.confirmDeadline(), which requires a named person. Nothing here weakens the
// gate, and `source_verified` is deliberately NOT accepted as confirmation anywhere: a document
// agreeing with a feed means two machines agree, which is worth a great deal and is not a person
// taking responsibility for a date a bid will be filed against.
//
// ── WHY AMENDMENT ORDER IS THE WHOLE DESIGN ─────────────────────────────────
//
// Measured on the real document set for USGS solicitation 140G0226Q0047, 2026-12-01:
//
//   base solicitation   4 September 2026, 2:30 PM ET
//   amendment 0001      extended to 18 September 2026
//   amendment 0002      reopened for full and open competition — 23 October 2026
//   amendment 0003      extended to 5 November 2026
//   amendment 0004      11 December 2026
//   amendment 0005      11 December 2026 (confirms)
//   SAM.gov feed        2026-12-11T19:30:00Z  =  2:30 PM EST
//
// SIX different dates across seven sources. A naive conflict check sees chaos and flags it for
// review; a naive "latest date wins" rule is right here by luck and wrong the moment a closing
// date is pulled EARLIER, which amendments also do.
//
// Neither is the structure. Amendments supersede in sequence: the base document stating 4
// September is not in conflict with anything, it is SUPERSEDED, and reporting it as a conflict
// would bury the one disagreement that actually matters. A conflict is only ever between sources
// of EQUAL STANDING — the latest amendment against the feed, or two amendments bearing the same
// number.
//
// Anyone reading the base document alone would conclude this solicitation closed in September.

'use strict';

// Document kinds, in order of standing. An amendment's sequence number breaks ties within its
// kind; a later amendment supersedes an earlier one and both supersede the base.
const KINDS = Object.freeze(['base_solicitation', 'amendment', 'qa_attachment', 'feed']);

const STATUSES = Object.freeze([
  // The deadline has passed. First and unconditional — an expired deadline is expired whoever
  // confirmed it and however well evidenced it is, and showing it as confirmed-and-biddable is
  // the single most dangerous output this module could produce.
  'expired',
  // A named person confirmed it. The only status that satisfies the is_biddable gate.
  'human_confirmed',
  // Sources of equal standing disagree. Needs a person, and tells them exactly where to look.
  'conflicting',
  // The governing document and the feed agree. Strong, and NOT confirmation.
  'source_verified',
  // Nothing has been read. Not a finding about the notice.
  'unverified',
]);

const MINUTE = 60 * 1000;

// Two timestamps for the same closing moment, recorded by different readers, routinely differ by
// seconds — one source says 19:30:00Z, another 2:30 PM ET rendered without seconds. A tolerance
// avoids reporting a conflict that is a rounding artefact. Deliberately tight: a one-hour
// discrepancy is a real disagreement about a real deadline, usually a time-zone error, and those
// are exactly what must surface rather than be smoothed away.
const AGREEMENT_TOLERANCE_MS = 2 * MINUTE;

const ms = (d) => {
  if (!d) return null;
  const t = d instanceof Date ? d.getTime() : new Date(d).getTime();
  return Number.isNaN(t) ? null : t;
};

// ── A DAY IS NOT AN INSTANT ─────────────────────────────────────────────────
//
// Added after the first wiring of document extraction to this module produced a conflict on the
// real USGS chain where there is none.
//
// Amendment 0005 says "Solicitation closes December 11, 2026" — a DAY, with no time of day in the
// sentence. The feed says 2026-12-11T19:30:00Z — an INSTANT. Parsed as instants, the amendment
// becomes midnight and the two appear to disagree by 19.5 hours, so the governing amendment and
// the system of record are reported in conflict. They agree completely.
//
// Widening the tolerance to 24 hours would have hidden it, and would also have hidden a genuine
// one-day discrepancy, which is the thing most worth catching. The actual error is comparing a day
// against an instant as though both were instants: a date-only source asserts a day and says
// nothing whatever about the time of day, so agreement between a day and an instant can only be
// judged at day granularity.
//
// Hence every source carries a precision, and two sources are compared at the COARSER of the two.
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);

/** 'day' when the source states a calendar date only, 'minute' when it carries a time. */
function precisionOf(raw) {
  if (raw instanceof Date) return 'minute';
  const s = String(raw || '');
  // 2026-12-11 or 12/11/2026 with nothing after it. A time, a 'T', or a zone makes it an instant.
  return /^\s*\d{4}-\d{2}-\d{2}\s*$/.test(s) ? 'day' : 'minute';
}

/**
 * Do two sources agree?
 *
 * At day granularity when either states only a day; otherwise within the tight tolerance, so a
 * one-hour time-zone error still surfaces between two timestamped sources.
 */
function agree(a, b) {
  if (a.precision === 'day' || b.precision === 'day') return dayOf(a.at) === dayOf(b.at);
  return Math.abs(a.at - b.at) <= AGREEMENT_TOLERANCE_MS;
}

/**
 * Rank one source's standing. Higher supersedes lower.
 *
 * The feed is given the same standing as the latest amendment rather than a lower one, on purpose:
 * SAM.gov's own index is where the closing date is administratively published, so a disagreement
 * between it and the governing amendment is a genuine conflict needing a person — not a document
 * quietly overruling the system of record, or the reverse.
 */
function standing(src) {
  const kind = src && src.kind;
  switch (kind) {
    case 'amendment':
      // Amendment 10 must outrank amendment 9, so the sequence contributes. An amendment with no
      // number is treated as the earliest, because an unnumbered amendment cannot be shown to
      // supersede a numbered one.
      return 1000 + (Number.isFinite(src.sequence) ? src.sequence : -1);
    case 'feed':
      // Resolved against the amendment chain by rankAll(), which ties it to the GOVERNING
      // amendment rather than placing it above or below every one. A fixed number cannot express
      // "equal standing with whichever amendment is latest", and the first version of this
      // function returned 1000 + MAX_SAFE_INTEGER, which made the feed outrank every amendment —
      // so nothing was ever its peer and no conflict could be detected at all.
      return null;
    case 'base_solicitation':
      return 100;
    case 'qa_attachment':
      // A Q&A answer may mention a date, but it is commentary, not the instrument that sets one.
      return 50;
    default:
      return 0;
  }
}

/**
 * Assemble the deadline evidence for one opportunity.
 *
 * @param {object} input
 * @param {string|Date|null} input.feedDeadline     what the harvest recorded
 * @param {object[]} input.sources                  [{kind, sequence?, date, label?}]
 * @param {string|Date|null} input.confirmedAt      deadline_confirmed_at, as stored. READ ONLY.
 * @param {string|null} input.confirmedBy           deadline_confirmed_by, as stored. READ ONLY.
 * @param {Date} input.now
 * @returns {object} status, governing date, the chain, conflicts, and what to do next
 */
function assembleDeadlineEvidence({
  feedDeadline = null,
  sources = [],
  confirmedAt = null,
  confirmedBy = null,
  now = new Date(),
} = {}) {
  // The feed is one source among several, held in the same shape so the ranking applies to it too
  // rather than being special-cased into a privileged position.
  const all = [
    ...(feedDeadline ? [{ kind: 'feed', date: feedDeadline, label: 'SAM.gov feed' }] : []),
    ...sources.filter((s) => s && s.date),
  ]
    .map((s) => ({ ...s, at: ms(s.date), rank: standing(s), precision: precisionOf(s.date) }))
    .filter((s) => s.at !== null);

  // Tie the feed to the governing amendment, so the two are peers and a disagreement between them
  // is detectable as a conflict. With no amendments on record the feed sits at the amendment
  // floor, which still puts it above the base solicitation and the Q&A.
  const topAmendment = all
    .filter((s) => s.kind === 'amendment')
    .reduce((max, s) => Math.max(max, s.rank), 0);
  for (const s of all) {
    if (s.rank === null) s.rank = Math.max(topAmendment, 1000);
  }
  all.sort((a, b) => b.rank - a.rank);

  if (!all.length) {
    return {
      status: 'unverified',
      governing: null,
      governing_source: null,
      chain: [],
      conflicts: [],
      superseded: [],
      // NOT "no deadline" — a notice with nothing read is a notice with nothing read.
      note: 'no deadline is recorded from any source — the notice and its attachments have not '
        + 'been read, which says nothing about whether the notice has a deadline',
      human_confirmed: false,
      satisfies_biddable_gate: false,
      next_action: { kind: 'retrieve_solicitation_documents' },
    };
  }

  const governing = all[0];
  const peers = all.filter((s) => s.rank === governing.rank);
  const superseded = all.filter((s) => s.rank < governing.rank);

  // CONFLICT: equal standing, different date. The feed against the governing amendment, or two
  // amendments bearing the same number. Anything of lower standing is superseded, not conflicting.
  const conflicts = [];
  for (const p of peers) {
    for (const q of peers) {
      if (p === q) continue;
      if (!agree(p, q)
        && !conflicts.some((c) => c.b.at === p.at && c.a.at === q.at)) {
        conflicts.push({ a: p, b: q });
      }
    }
  }

  // Which equal-standing sources corroborate the governing date.
  const agreeing = peers.filter((p) => agree(p, governing));

  // WHICH INSTANT TO REPORT. Among peers that agree, the most precise one wins: the amendment is
  // the instrument that fixes the DAY, and the feed is where the TIME OF DAY is administratively
  // published. Reporting the amendment's midnight would move a 2:30 PM deadline fourteen and a
  // half hours earlier and show a bid as late that was filed on time.
  const reported = agreeing.find((p) => p.precision === 'minute') || governing;

  // ── CORROBORATION DOES NOT REQUIRE EQUAL STANDING ─────────────────────────
  //
  // Only conflict detection does. The two questions are different and were wrongly answered by the
  // same set: on the real NIEHS notice the solicitation text states 7 December and the feed states
  // the same moment, which is exactly a document independently confirming the system of record —
  // and it came out as `unverified`, because a base solicitation is lower standing than the feed
  // and so was not counted as a peer.
  //
  // It still must not count a date the chain has MOVED. If the base document says 4 September and
  // the feed says 11 December with no amendment read, the base does not agree with the reported
  // date and corroborates nothing — which is the honest `unverified`, and the case that the
  // equal-standing rule got right by accident.
  //
  // So: any source of any standing that agrees with the reported instant corroborates it, the
  // feed excepted, since the feed cannot corroborate itself.
  const corroborating = all.filter((x) => x !== reported && x.kind !== 'feed' && agree(x, reported));

  const chain = all.map((s) => ({
    kind: s.kind,
    sequence: Number.isFinite(s.sequence) ? s.sequence : null,
    label: s.label || null,
    date: new Date(s.at).toISOString(),
    standing: s.rank === governing.rank ? 'governing' : 'superseded',
  }));

  const confirmed = Boolean(confirmedAt && confirmedBy);
  // Expiry is judged on the reported instant. For a day-only governing source with no timestamped
  // peer, that instant is midnight, which is the conservative reading — it can call a notice
  // expired on its own closing day, and treating a closing day as still open all day is the error
  // that loses a bid rather than merely flagging one for review.
  const expired = reported.at < ms(now);

  const base = {
    governing: new Date(reported.at).toISOString(),
    governing_precision: reported.precision,
    governing_source: {
      kind: governing.kind,
      sequence: Number.isFinite(governing.sequence) ? governing.sequence : null,
      label: governing.label || null,
    },
    chain,
    conflicts: conflicts.map((c) => ({
      between: [
        { kind: c.a.kind, label: c.a.label || null, date: new Date(c.a.at).toISOString() },
        { kind: c.b.kind, label: c.b.label || null, date: new Date(c.b.at).toISOString() },
      ],
      // The practical consequence, which is what a person needs to decide whether to care.
      differs_by_hours: Math.round(Math.abs(c.a.at - c.b.at) / (36e5) * 10) / 10,
    })),
    superseded: superseded.map((s) => ({
      kind: s.kind,
      sequence: Number.isFinite(s.sequence) ? s.sequence : null,
      label: s.label || null,
      date: new Date(s.at).toISOString(),
    })),
    human_confirmed: confirmed,
    confirmed_by: confirmed ? confirmedBy : null,
    corroborating_sources: corroborating.length,
    corroborated_by: corroborating.map((c) => ({ kind: c.kind, label: c.label || null })),
  };

  // 1. EXPIRED, unconditionally and before everything else.
  if (expired) {
    return {
      ...base,
      status: 'expired',
      satisfies_biddable_gate: false,
      note: confirmed
        ? 'the deadline has passed — a prior human confirmation does not keep an expired '
          + 'solicitation biddable'
        : 'the governing deadline has passed',
      next_action: { kind: 'archive_expired' },
    };
  }

  // 2. A PERSON CONFIRMED IT. The only status that opens the gate — and the conflicts still
  //    travel with it, because a confirmation made before an amendment landed is worth knowing
  //    about rather than silently trusted.
  if (confirmed) {
    return {
      ...base,
      status: 'human_confirmed',
      satisfies_biddable_gate: true,
      note: conflicts.length
        ? `confirmed by ${confirmedBy}, but ${conflicts.length} source conflict(s) remain on `
          + 'record — re-confirm if the confirmation predates the latest amendment'
        : null,
      next_action: conflicts.length ? { kind: 'reconfirm_deadline' } : null,
    };
  }

  // 3. EQUAL-STANDING DISAGREEMENT.
  if (conflicts.length) {
    return {
      ...base,
      status: 'conflicting',
      satisfies_biddable_gate: false,
      note: 'sources of equal standing disagree — a person must resolve this against the '
        + 'solicitation before any bid work. The governing date shown is the highest-standing '
        + 'source and is NOT a resolution.',
      next_action: { kind: 'resolve_deadline_conflict' },
    };
  }

  // 4. DOCUMENT AND FEED AGREE. Everything a machine can establish, and not confirmation.
  if (corroborating.length) {
    return {
      ...base,
      status: 'source_verified',
      // Deliberately false. This is the line the whole module exists to hold.
      satisfies_biddable_gate: false,
      note: `${corroborating.length} solicitation document(s) independently state this date`
        + (superseded.length ? `, superseding ${superseded.length} earlier date(s)` : '')
        + ' — ready for a person to confirm, which is still required',
      next_action: { kind: 'confirm_deadline' },
    };
  }

  // 5. ONE SOURCE ONLY. Usually the feed alone, which is the state every notice starts in.
  return {
    ...base,
    status: 'unverified',
    satisfies_biddable_gate: false,
    note: governing.kind === 'feed'
      ? 'only the harvested feed date is on record — no solicitation document has been read '
        + 'against it'
      : 'only one source is on record',
    next_action: { kind: 'retrieve_solicitation_documents' },
  };
}

/**
 * Summarise a set, so the board can say why it is short rather than only how short.
 *
 * `biddable` is reported beside the reasons it is not larger. One number cannot carry both, and
 * reporting it alone is what made "0 of 199" look like an outage.
 */
function summariseDeadlines(packets = []) {
  const byStatus = {};
  for (const s of STATUSES) byStatus[s] = 0;
  for (const p of packets) byStatus[p.status] = (byStatus[p.status] || 0) + 1;
  return {
    total: packets.length,
    by_status: byStatus,
    satisfies_gate: packets.filter((p) => p.satisfies_biddable_gate).length,
    // The queue a person can actually work through, and the reason the gate is closed on the rest.
    awaiting_human_confirmation: byStatus.source_verified,
    awaiting_documents: byStatus.unverified,
    needs_resolution: byStatus.conflicting,
    note: byStatus.source_verified
      ? `${byStatus.source_verified} deadline(s) are document-verified and waiting on a person; `
        + 'the gate is closed because confirmation is a human act, not because anything failed'
      : null,
  };
}

module.exports = {
  KINDS, STATUSES, AGREEMENT_TOLERANCE_MS, standing, precisionOf, agree,
  assembleDeadlineEvidence, summariseDeadlines,
};
