// Demand pipeline — selection and the org-match decision (PURE, never-throws).
//
// This module decides two things and writes nothing:
//
//   1. rankStudies      — which discovered study the workforce works first.
//   2. decideOrgMatch   — whether a sponsor name resolves to an Apollo organization
//                         WELL ENOUGH to act on without a human looking at it.
//
// WHY (2) EXISTS AT ALL, AND WHY IT IS CONSERVATIVE.
//
// The contact-research capability (research-intelligence/resolve.js) was deliberately
// built human-in-the-loop. Its own header says so: "auto-guess deferred to a later
// phase — not enough signal". That was the right call and this module does not
// overturn it. Picking the wrong Apollo organization does not merely waste 4
// enrichment credits — it writes real people at the WRONG COMPANY into
// research_contacts and then drafts a personalised email to them. The external-email
// HOLD stops that draft being sent today. It does not stop the CRM being wrong.
//
// So this does not replace the human pick with a guess. It splits the population:
// the cases where the name agreement is unambiguous are worked automatically, and
// everything else is QUEUED for the founder's one click. Autonomy on the clear
// majority, an auditable exception queue on the rest. A rule that auto-accepted
// "the first candidate" would be a guess wearing a decision's clothes.
//
// ONE CAREFUL DISTINCTION. normalize.js states that its output is "ONLY for building
// the Apollo query — the canonical dedup key is Apollo's resolved org_id /
// primary_domain, never this string". That still holds: identity here is
// apollo_org_id, and that is what gets persisted and deduped on. The normalized
// string is used for something different — as EVIDENCE that a candidate is the right
// one. Comparing two names to judge agreement is not the same act as keying a record
// on a name, and this module never does the latter.
'use strict';

const { normalize } = require('../research-intelligence/normalize');

// A study is worth working when we can actually pitch something. 'unknown' is not a
// pitch (same definition outreach.js uses for isActionable — kept in step with it
// deliberately: if one drifts, the pipeline would queue work the drafter then skips).
const PITCHABLE = new Set(['catalog_match', 'sourcing_opportunity']);

// A catalog match is a stronger commercial position than a sourcing opportunity: we
// supply it today rather than offering to find it. Weighted, not just counted, so one
// in-catalog molecule outranks a pile of speculative sourcing.
const CATALOG_WEIGHT = 3;
const SOURCING_WEIGHT = 1;

// Read a confidence that may arrive as a number, as a STRING, or as nothing.
//
// Three traps in one small function:
//   - Number(null) === 0 and Number('') === 0, so a missing confidence would become a
//     real zero and be indistinguishable from a study the classifier scored 0.
//   - node-postgres hands some numeric column types back as strings, so rejecting
//     every string would silently discard real signal and flatten the ranking.
//   - Number('abc') is NaN, and NaN is NOT caught by `?? 0` at the call site — a NaN
//     in a comparator makes the sort order implementation-defined.
// So: accept numbers and numeric strings, reject everything else as null.
function num(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// Commercial weight of a study's molecule list. Returns 0 when nothing is pitchable.
function pitchScore(molecules) {
  let score = 0;
  for (const m of molecules || []) {
    if (!m || !PITCHABLE.has(m.catalog_match_status)) continue;
    score += m.catalog_match_status === 'catalog_match' ? CATALOG_WEIGHT : SOURCING_WEIGHT;
  }
  return score;
}

// Rank discovered studies for the workforce. Highest commercial weight first, then
// the better-understood study (classification confidence), then the most recently
// updated — a trial that moved last week is a live buying signal; one that last moved
// two years ago is history. Studies with nothing pitchable are DROPPED, not ranked
// last: spending Apollo credits to find contacts for an unpitchable study buys
// nothing. Pure: returns a new array, never mutates the input.
function rankStudies(studies) {
  return (studies || [])
    .filter((s) => s && s.id)
    .map((s) => ({ study: s, score: pitchScore(s.molecules) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const ca = num(a.study.classification_confidence) ?? 0;
      const cb = num(b.study.classification_confidence) ?? 0;
      if (cb !== ca) return cb - ca;
      // TEXT dates in YYYY-MM-DD, so a string compare is chronological. Missing
      // dates sort last rather than becoming '' and winning a descending compare.
      const da = a.study.last_update_post_date || '';
      const db = b.study.last_update_post_date || '';
      if (da !== db) return db.localeCompare(da);
      return String(a.study.id).localeCompare(String(b.study.id)); // stable, deterministic
    })
    .map((x) => x.study);
}

// Decide whether `candidates` identify the sponsor unambiguously.
//
// Returns { decision: 'auto' | 'queue', org, reason, exact_matches, candidates }.
// 'queue' is never a failure — it is the founder's one-click pick, and `reason` says
// which shape produced it so the queue is explainable rather than a pile of maybes.
//
// AUTO requires ALL of:
//   - exactly ONE candidate whose normalized name equals the normalized SPONSOR name
//     (compared against the sponsor, NOT the query that was sent — the Tier-A
//     fallback truncates "alnylam pharmaceuticals" to "alnylam", and the candidate
//     that comes back is still "Alnylam Pharmaceuticals", which agrees with the
//     sponsor. Comparing to the query would reject exactly the case the fallback
//     exists to rescue.)
//   - that candidate has a primary_domain. No domain means no way to corroborate the
//     match and, in practice, a thin Apollo record whose contacts are not worth four
//     credits.
//   - that candidate has an apollo_org_id (identity; persistResolvedOrg requires it).
function decideOrgMatch(sponsorName, candidates) {
  const list = Array.isArray(candidates) ? candidates.filter((c) => c && c.apollo_org_id) : [];
  const target = normalize(sponsorName);

  if (!target) return { decision: 'queue', org: null, reason: 'no_sponsor_name', exact_matches: 0, candidates: list.length };
  if (!list.length) return { decision: 'queue', org: null, reason: 'no_candidates', exact_matches: 0, candidates: 0 };

  const exact = list.filter((c) => normalize(c.name) === target);
  if (exact.length === 0) {
    return { decision: 'queue', org: null, reason: 'no_exact_name_match', exact_matches: 0, candidates: list.length };
  }
  if (exact.length > 1) {
    // Two Apollo records whose names both agree with the sponsor is genuine
    // ambiguity — a subsidiary and its parent, or a duplicate record. A person
    // decides which one we are actually selling to.
    return { decision: 'queue', org: null, reason: 'ambiguous_exact_matches', exact_matches: exact.length, candidates: list.length };
  }
  const org = exact[0];
  if (!org.primary_domain) {
    return { decision: 'queue', org: null, reason: 'exact_match_without_domain', exact_matches: 1, candidates: list.length };
  }
  // Pass the normalized name through so research_organizations.normalized_name is
  // populated. Search candidates carry no such field, so today that column is always
  // written null even though persistResolvedOrg reads it.
  return {
    decision: 'auto',
    org: { ...org, normalized_name: normalize(org.name) },
    reason: 'unique_exact_name_match_with_domain',
    exact_matches: 1,
    candidates: list.length,
  };
}

module.exports = {
  rankStudies, decideOrgMatch, pitchScore,
  PITCHABLE, CATALOG_WEIGHT, SOURCING_WEIGHT,
};
