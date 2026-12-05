// ── THE THREE THINGS THAT DECIDE A BID BEFORE ANY EFFORT IS SPENT ──────────
//
// Owner directive 2026-12-02 item 5: "Surface questions deadlines, document-access restrictions
// and approved-source requirements."
//
// These are not scoring factors. Each one can end a pursuit on its own, each is knowable from the
// notice, and on 2026-12-02 all four live assessments turned on one of them:
//
//   · DOE BSA478026   — questions closed 2026-11-30, two weeks before the deadline on the board.
//   · SPE4A627T188G   — three named CAGE codes. An offer from anyone else is ineligible.
//   · W911S227U0219   — every attachment behind PIEE. The requirement was never readable.
//
// A board sorted by closing date shows none of them, and all three look like workable notices
// right up to the moment somebody tries to respond.
//
// ── WHY THESE RETURN EVIDENCE AND NOT VERDICTS ──────────────────────────────
//
// Every function here returns the TEXT IT MATCHED alongside what it concluded. A date with no
// sentence behind it is a number somebody has to take on trust, and the standing instruction is
// that missing evidence generates a verification task rather than an invented positive. A reader
// who disagrees with a derivation can see exactly what produced it and overrule it.
//
// They are also all PURE and text-only: no network, no database, no clock except what the caller
// passes. They run over `description`, which is already stored.
'use strict';

// ── 1. THE QUESTIONS DEADLINE ───────────────────────────────────────────────

// Month names long and short, which is how contracting officers write dates in prose.
const MONTHS = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4, may: 5,
  june: 6, jun: 6, july: 7, jul: 7, august: 8, aug: 8, september: 9, sep: 9, sept: 9,
  october: 10, oct: 10, november: 11, nov: 11, december: 12, dec: 12,
};

/** `2026-11-30` from several spellings. Returns null rather than guessing. */
function parseDate(raw) {
  if (!raw) return null;
  const s = String(raw).trim();

  let m = s.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;

  // 30 November 2026 / November 30, 2026
  m = s.match(/\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/);
  if (m && MONTHS[m[1].toLowerCase()]) {
    return `${m[3]}-${String(MONTHS[m[1].toLowerCase()]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
  }
  m = s.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})\b/);
  if (m && MONTHS[m[2].toLowerCase()]) {
    return `${m[3]}-${String(MONTHS[m[2].toLowerCase()]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
  }

  // 11/30/2026 — US order, which is what a US federal notice means. Stated because the ambiguity
  // is real and silently choosing is how a deadline moves by months.
  m = s.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
  if (m) {
    const mo = Number(m[1]); const da = Number(m[2]);
    if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) {
      return `${m[3]}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`;
    }
  }
  return null;
}

// A sentence that is ABOUT asking questions, not one that merely contains the word.
const QUESTION_CUE = /\b(questions?|inquir(?:y|ies)|clarification requests?|RFI responses?)\b/i;
const DUE_CUE = /\b(due|deadline|cut[- ]?off|must be (?:received|submitted)|no later than|by|closes?|shall be submitted)\b/i;

/**
 * The date by which questions must be submitted, with the sentence it came from.
 *
 * @returns {{ date: string|null, evidence: string|null, passed: boolean|null }}
 */
function questionsDeadline(text, { now = new Date() } = {}) {
  const none = { date: null, evidence: null, passed: null };
  if (!text) return none;

  // Split on sentence ends AND newlines: these notices are half prose, half pasted table.
  const sentences = String(text).split(/(?<=[.!?])\s+|\n+/);
  for (const s of sentences) {
    if (!QUESTION_CUE.test(s) || !DUE_CUE.test(s)) continue;
    const date = parseDate(s);
    if (!date) continue;
    const evidence = s.trim().replace(/\s+/g, ' ').slice(0, 240);
    // Compared as dates, not timestamps. A questions window closes at a stated local time this
    // function does not know, so claiming precision to the hour would be invention.
    const today = new Date(now).toISOString().slice(0, 10);
    return { date, evidence, passed: date < today };
  }
  return none;
}

// ── 2. DOCUMENT ACCESS ──────────────────────────────────────────────────────

// Portals that require credentials. A notice whose documents live here is not assessable without
// an account, however complete it looks on the board.
const GATED_HOSTS = [
  [/piee\.eb\.mil|wawf\.eb\.mil/i, 'PIEE', 'DoD Procurement Integrated Enterprise Environment'],
  [/fedconnect\.net/i, 'FedConnect', 'FedConnect portal'],
  [/ebuy\.gsa\.gov/i, 'GSA eBuy', 'GSA eBuy (schedule holders only)'],
  [/sbcx\.hhs\.gov|hhs\.gov\/sbcx/i, 'HHS SBCX', 'HHS Small Business Contracting Exchange'],
  [/sam\.gov\/opp\/.*\/view#?attachments?/i, null, null], // SAM's own viewer is not gated
];

/**
 * Where the documents actually live.
 *
 * @returns {{ posture:'open'|'gated'|'unknown', portal:string|null, why:string|null,
 *             evidence:string|null }}
 */
function accessPosture({ sourceUrl = '', attachments = [] } = {}) {
  const urls = [sourceUrl, ...(attachments || []).map((a) => (typeof a === 'string' ? a : (a && a.url) || ''))]
    .filter(Boolean);
  for (const u of urls) {
    for (const [re, portal, why] of GATED_HOSTS) {
      if (portal && re.test(u)) {
        return { posture: 'gated', portal, why, evidence: String(u).slice(0, 200) };
      }
    }
  }
  if (!attachments || attachments.length === 0) {
    // NOT "open". No attachment index is the absence of a signal, and reporting absence as
    // openness is how W911S227U0219 read as workable.
    return { posture: 'unknown', portal: null, why: 'no attachment index was retrieved', evidence: null };
  }
  return { posture: 'open', portal: null, why: null, evidence: null };
}

// ── 3. APPROVED SOURCES ─────────────────────────────────────────────────────

// A CAGE code is five characters, alphanumeric, and excludes I and O so they cannot be read as 1
// and 0. Anchoring on that is what stops ordinary five-letter words matching.
const CAGE = /\b([0-9A-HJ-NP-Z]{5})\b/g;
const SOURCE_CUE = /\b(approved sources?|qualified sources?|source[- ]controlled|only the following sources?|authori[sz]ed sources?|sources? approved)\b/i;

/**
 * Whether the notice restricts award to named sources, and which.
 *
 * @returns {{ restricted:boolean, cages:string[], evidence:string|null }}
 */
function approvedSources(text) {
  if (!text) return { restricted: false, cages: [], evidence: null };
  const sentences = String(text).split(/(?<=[.!?])\s+|\n+/);
  const cages = new Set();
  let firstCue = null;    // "This item is source controlled." — the restriction exists
  let namingCue = null;   // "Approved sources are 1UHZ1 …"   — and here is who
  for (const s of sentences) {
    if (!SOURCE_CUE.test(s)) continue;
    const clean = s.trim().replace(/\s+/g, ' ').slice(0, 240);
    if (!firstCue) firstCue = clean;
    // Only look for CAGE codes NEAR the cue. A five-character token elsewhere in a long notice is
    // far more likely to be a part number than a CAGE.
    let m; let foundHere = false;
    CAGE.lastIndex = 0;
    while ((m = CAGE.exec(s)) !== null) {
      const tok = m[1];
      // Must contain a digit. Pure-letter five-character tokens are words.
      if (/\d/.test(tok)) { cages.add(tok); foundHere = true; }
    }
    if (foundHere && !namingCue) namingCue = clean;
  }
  // Prefer the sentence that NAMES the sources. A notice commonly says it is source-controlled in
  // one sentence and lists the sources in the next; quoting the first leaves a reader with a
  // restriction and no idea who it admits, which is the half that decides the bid.
  return { restricted: Boolean(firstCue), cages: [...cages].sort(), evidence: namingCue || firstCue };
}

// ── THE WATCH LIST ──────────────────────────────────────────────────────────

/** Notice types that are market entry, not opportunities to bid. */
const WATCH_TYPES = Object.freeze(['presolicitation', 'sources_sought']);

/**
 * Is this a watch-list row rather than a biddable one?
 *
 * Reads notice_type ONLY. is_biddable is a generated column that already excludes these, so the
 * two can never disagree — which is the property that makes ingesting them safe. A view built on
 * this cannot accidentally promote a presolicitation onto the bid board, because promoting it
 * would require writing a column the database computes.
 */
function isWatchList(opp) {
  return WATCH_TYPES.includes(String(opp && opp.notice_type));
}

/**
 * Everything the watch list needs about one notice, derived rather than stored.
 *
 * `whyItMatters` is the honest headline: a presolicitation is the last point at which a
 * qualification gap can still be raised with the contracting officer. That window closed on three
 * of the four notices assessed on 2026-12-02 before any of them reached the board.
 */
function earlySignals(opp, { now = new Date(), attachments = [] } = {}) {
  const text = (opp && opp.description) || '';
  const q = questionsDeadline(text, { now });
  const a = accessPosture({ sourceUrl: (opp && opp.source_url) || '', attachments });
  const s = approvedSources(text);

  const blockers = [];
  if (q.passed === true) blockers.push(`the questions window closed on ${q.date}`);
  if (a.posture === 'gated') blockers.push(`documents are behind ${a.portal} and need credentials`);
  if (s.restricted) {
    blockers.push(s.cages.length
      ? `award is restricted to approved sources (${s.cages.join(', ')})`
      : 'award is restricted to approved sources');
  }

  return {
    noticeType: (opp && opp.notice_type) || null,
    isWatchList: isWatchList(opp),
    questions: q,
    access: a,
    approvedSources: s,
    blockers,
    whyItMatters: isWatchList(opp)
      ? 'A presolicitation or sources-sought notice is not an opportunity to bid. It is the last '
        + 'point at which a qualification gap can still be raised with the contracting officer.'
      : null,
  };
}

module.exports = {
  WATCH_TYPES,
  isWatchList,
  parseDate,
  questionsDeadline,
  accessPosture,
  approvedSources,
  earlySignals,
};
