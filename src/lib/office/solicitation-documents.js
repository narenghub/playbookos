// ── SOLICITATION ATTACHMENTS: ROUTES, ORDERING, AND AMENDMENT DATES ─────────
//
// Pure and deterministic. No network, no database, no clock — the job module does the fetching and
// the persisting, and this holds the part that can be tested without either.
//
// Everything here was measured against the live route on 2026-12-01 while reading the two
// sequencing solicitations by hand. That exercise is the specification: it retrieved twelve
// attachments across two notices, and the reason it is worth automating is that one of those
// notices carried FIVE amendments whose combined effect moved its closing date by more than three
// months from what the base document says.
//
// ── WHY THE ATTACHMENTS ARE THE WHOLE GAME ──────────────────────────────────
//
// The harvested notice body is nearly empty. Measured on the live index: "6505--Ramipril Capsules
// RFP" has a FOUR-CHARACTER description; the USGS amplicon notice has 28 characters; the NIEHS one
// has 86. Every requirement that decides a bid — the mandatory AVITI platform, the on-site
// equipment listing, the 2,000–3,000 samples per month, the two past-performance references, the
// real closing date — lives in a .pdf or a .docx hanging off the notice and nowhere else.
//
// So a board built on notice bodies is a board that cannot answer the only question being asked of
// it. It will also, with complete confidence, show a closing date three months stale.

'use strict';

// ── ROUTES ──────────────────────────────────────────────────────────────────
//
// Both undocumented, both measured working on 2026-12-01. See the activation note on the
// `sam_sgs` connector: an undocumented route is a dependency somebody else can withdraw, and the
// job module is required to degrade to "documents not retrieved" rather than to a wrong answer.
const RESOURCE_LIST = 'https://sam.gov/api/prod/opps/v3/opportunities/';
const RESOURCE_FILE = 'https://sam.gov/api/prod/opps/v3/opportunities/resources/files/';

// NO Accept HEADER, for the same reason sam-sgs.js sends none: this family of routes serves
// hal+json and answers 406 to a request asking for application/json specifically.
const HEADERS = Object.freeze({ 'User-Agent': 'PlaybookOS/1.0 (+https://app.playnexa.ai)' });

// A notice id is 32 hex characters. Validated because it goes into a URL path, and because an
// undefined id silently concatenates into a request for a different resource entirely.
const NOTICE_ID = /^[0-9a-f]{32}$/i;

// What is worth downloading and parsing. Measured sizes on the real set: the largest was the USGS
// base solicitation at 378,732 bytes, and the smallest useful one a 21,048-byte evaluation-criteria
// .docx. The ceiling is a guard against a 200 MB drawing package, not a judgement about value.
const MAX_BYTES = 40 * 1024 * 1024;
const READABLE = Object.freeze(['.pdf', '.docx', '.doc', '.xlsx', '.xls', '.txt', '.rtf']);

function resourceListUrl(noticeId) {
  if (!NOTICE_ID.test(String(noticeId || ''))) {
    throw new Error(`resourceListUrl: "${noticeId}" is not a 32-hex SAM.gov notice id — an `
      + 'undefined id would concatenate into a request for a different resource');
  }
  return `${RESOURCE_LIST}${noticeId}/resources`;
}

function resourceFileUrl(resourceId) {
  if (!NOTICE_ID.test(String(resourceId || ''))) {
    throw new Error(`resourceFileUrl: "${resourceId}" is not a 32-hex SAM.gov resource id`);
  }
  // The trailing `?&token=` is what the SAM.gov web UI itself sends. Reproduced exactly: the
  // route was measured working with it, and an undocumented endpoint is not the place to tidy up
  // a querystring on the assumption it is decorative.
  return `${RESOURCE_FILE}${resourceId}/download?&token=`;
}

/**
 * Flatten the resource payload into one attachment list.
 *
 * Shape measured 2026-12-01:
 *   { _embedded: { opportunityAttachmentList: [ { attachments: [ {name, mimeType, size,
 *     resourceId} ] } ] } }
 *
 * Note the double nesting — a LIST of groups, each with its own attachments array. Reading
 * `_embedded.attachments` returns undefined, which produces an empty attachment list, which is
 * indistinguishable from a notice that genuinely has no attachments. That distinction is the
 * difference between "nothing to read" and "we did not read anything", so a renamed wrapper
 * throws here rather than returning [].
 */
function parseAttachmentList(payload, context = '') {
  if (!payload || typeof payload !== 'object') {
    throw new Error(`parseAttachmentList: no payload${context ? ` for ${context}` : ''}`);
  }
  const emb = payload._embedded;
  if (emb === undefined) {
    // A notice with no attachments at all legitimately omits _embedded. Reported as a genuine
    // empty, distinct from the renamed-wrapper case below.
    return { attachments: [], groups: 0, empty_is_genuine: true };
  }
  const groups = emb.opportunityAttachmentList;
  if (!Array.isArray(groups)) {
    throw new Error('parseAttachmentList: _embedded is present but carries no '
      + `opportunityAttachmentList array${context ? ` for ${context}` : ''} — the wrapper has `
      + 'been renamed, and every notice would silently report zero attachments. Keys seen: '
      + `${Object.keys(emb).join(', ') || '(none)'}`);
  }

  const attachments = [];
  const seen = new Set();
  for (const g of groups) {
    for (const a of (g && g.attachments) || []) {
      const resourceId = a.resourceId || a.attachmentId || null;
      if (!resourceId || seen.has(resourceId)) continue;
      seen.add(resourceId);
      const name = String(a.name || resourceId);
      attachments.push({
        resource_id: resourceId,
        name,
        mime_type: a.mimeType || null,
        bytes: Number.isFinite(a.size) ? a.size : null,
        extension: (name.match(/\.[A-Za-z0-9]{1,5}$/) || [''])[0].toLowerCase(),
        ...classifyAttachment(name),
      });
    }
  }
  return { attachments, groups: groups.length, empty_is_genuine: attachments.length === 0 };
}

// ── WHAT KIND OF DOCUMENT IS THIS ───────────────────────────────────────────
//
// From the filenames on the real set:
//
//   Sol_140G0226Q0047.pdf                      base solicitation
//   Sol_140G0226Q0047_Amd_0005.pdf             amendment, sequence 5
//   B08_Attachment_A__Statement_of_Work.pdf    statement of work
//   B08_Attachment_B_Pricing_Schedule.xlsx     pricing schedule
//   Attachement_1_Questions_and_Answers_0001.pdf   Q&A  (note the misspelling — theirs)
//   Questions_CEG_0003.pdf                     Q&A
//   NIEHS_DNA_Sequencing_Technical_Evaluation_Criteria_2026.docx   evaluation criteria
//   Combined_syn_sol PCA-NIEHS-00080.docx      combined synopsis/solicitation
//
// The amendment SEQUENCE is the part that matters most, because deadline-evidence.js ranks by it
// and an unnumbered amendment cannot be shown to supersede a numbered one. "Amd_0005" is the
// observed form; `_0001` also appears as a plain revision suffix on non-amendment files
// (Attachement_1_..._0001.pdf), so the sequence is read only where an amendment marker is present.
const KINDS = Object.freeze([
  'base_solicitation', 'amendment', 'statement_of_work', 'pricing_schedule',
  'qa_attachment', 'evaluation_criteria', 'wage_determination', 'other',
]);

function classifyAttachment(filename) {
  const n = String(filename || '');
  const amd = /(?:^|[_\-\s])(?:amd|amendment|mod)[_\-\s]*(\d{1,4})\b/i.exec(n);
  if (amd) {
    return { kind: 'amendment', sequence: Number(amd[1]) };
  }
  // An amendment with no number at all. Still an amendment; deadline-evidence treats a missing
  // sequence as the earliest, because it cannot be shown to supersede a numbered one.
  if (/(?:^|[_\-\s])(?:amd|amendment)\b/i.test(n)) {
    return { kind: 'amendment', sequence: null };
  }
  // "Attachement" is the agency's own misspelling on a live file, and matching only the correct
  // spelling would have missed the USGS Q&A attachment.
  if (/question|q\s*&\s*a|q_and_a|attachement_\d+_questions/i.test(n)) {
    return { kind: 'qa_attachment', sequence: null };
  }
  if (/statement[_\-\s]*of[_\-\s]*work|\bsow\b|performance[_\-\s]*work[_\-\s]*statement|\bpws\b/i.test(n)) {
    return { kind: 'statement_of_work', sequence: null };
  }
  if (/pricing|price[_\-\s]*schedule|\bclin\b|bid[_\-\s]*schedule/i.test(n)) {
    return { kind: 'pricing_schedule', sequence: null };
  }
  if (/evaluation[_\-\s]*(criteria|factors)|technical[_\-\s]*evaluation/i.test(n)) {
    return { kind: 'evaluation_criteria', sequence: null };
  }
  if (/wage[_\-\s]*determination|\bwd\b[_\-\s]*\d/i.test(n)) {
    return { kind: 'wage_determination', sequence: null };
  }
  if (/^sol[_\-]|combined[_\-\s]*syn|synopsis|solicitation/i.test(n)) {
    return { kind: 'base_solicitation', sequence: null };
  }
  return { kind: 'other', sequence: null };
}

/** Whether this attachment can be text-extracted at all. */
function isReadable(att) {
  if (!att) return false;
  if (att.bytes !== null && att.bytes > MAX_BYTES) return false;
  return READABLE.includes(att.extension);
}

/**
 * The order to read a notice's attachments in.
 *
 * Amendments LAST and in ascending sequence, so the most recent statement of a closing date is
 * read after the ones it supersedes. The base solicitation and the statement of work come first
 * because they carry the requirements; the Q&A comes between, because on the real set it was the
 * Q&A that contained the single most decisive fact in either notice — "We have to have a
 * contractor that offers AVITI sequencing services" — which appears in no other document.
 */
function readingOrder(attachments = []) {
  const rank = {
    base_solicitation: 0, statement_of_work: 1, evaluation_criteria: 2,
    pricing_schedule: 3, qa_attachment: 4, wage_determination: 5, other: 6, amendment: 7,
  };
  return [...attachments].sort((a, b) => {
    const ra = rank[a.kind] ?? 6;
    const rb = rank[b.kind] ?? 6;
    if (ra !== rb) return ra - rb;
    if (a.kind === 'amendment') {
      // Unnumbered first, then ascending. Reading 0005 before 0004 would make the superseded
      // date the last one seen.
      const sa = Number.isFinite(a.sequence) ? a.sequence : -1;
      const sb = Number.isFinite(b.sequence) ? b.sequence : -1;
      if (sa !== sb) return sa - sb;
    }
    return String(a.name).localeCompare(String(b.name));
  });
}

// ── CLOSING DATES, AS AGENCIES ACTUALLY WRITE THEM ──────────────────────────
//
// Three phrasings, all from the five real USGS amendments, all different:
//
//   Amd 0001  "Closing date will be extended to 9/18/2026."
//   Amd 0002  "The new closing date and time for receipt of quotations is October 23, 2026, at
//              2:30 PM Eastern Time."
//   Amd 0004  "Solicitation closes December 11, 2026"
//
// Plus the base document's own:
//   "Quotations are due no later than 2:30P.M. Eastern time, Sept 4, 2026"   ← note "2:30P.M."
//                                                                             with no space
// And NIEHS:
//   "All responses must be received by December 07, 2026 at 8:00 A.M. EST"
//
// A single regex for this would be a liability. Each pattern is anchored on the PHRASE that makes
// the date a closing date, because a solicitation is full of other dates — effective dates, period
// of performance, wage determination dates, the question cutoff — and picking up the wrong one
// produces a confident, specific, wrong deadline. The question cutoff is the dangerous neighbour:
// it is also a date, also a deadline, and three months earlier.
const CLOSE_PHRASES = Object.freeze([
  /\bsolicitation\s+closes?\b[^.\n]{0,40}/i,
  /\b(?:new\s+)?closing\s+date(?:\s+and\s+time)?[^.\n]{0,80}/i,
  /\bquotations?\s+(?:are\s+)?due\b[^.\n]{0,80}/i,
  /\b(?:all\s+)?(?:responses?|offers?|proposals?)\s+must\s+be\s+received\b[^.\n]{0,80}/i,
  /\bresponse\s+date\b[^.\n]{0,60}/i,
  /\bdate\s+offers?\s+due\b[^.\n]{0,60}/i,
]);

// Phrases whose dates must NEVER be read as a closing date, however close by they sit. The
// question cutoff is the one that would actually be picked up: USGS set it at 27 August 2026 and
// the close at 4 September, and reading the first as the second loses eight days of a bid window
// — or, with the amendments applied, reports a deadline that passed three months ago.
const NOT_A_CLOSE = Object.freeze([
  /\bquestions?\b[^.\n]{0,30}\b(?:due|cutoff|closing|shall be presented)\b/i,
  /\beffective\s+date\b/i,
  /\bperiod\s+of\s+performance\b/i,
  /\bwage\s+determination\b/i,
  /\bdate\s+signed\b/i,
]);

const MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

/** Parse a date out of a fragment. Returns YYYY-MM-DD or null. Never guesses a year. */
function parseDateFragment(fragment) {
  const s = String(fragment || '');

  // "December 11, 2026" / "Sept 4, 2026" / "December 07, 2026"
  const named = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/i.exec(s);
  if (named) {
    const m = MONTHS[named[1].toLowerCase()];
    const d = Number(named[2]);
    if (m && d >= 1 && d <= 31) {
      return `${named[3]}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  // "9/18/2026" — US order, which is what a US federal form means by it.
  const slash = /\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/.exec(s);
  if (slash) {
    const m = Number(slash[1]);
    const d = Number(slash[2]);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${slash[3]}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  // ISO, if an agency ever writes one.
  const iso = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(s);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;

  // A two-digit year is NOT expanded. "12/11/26" could be 1926 or 2026, and a deadline is not a
  // place to apply a century heuristic.
  return null;
}

/**
 * Closing-date statements found in one document's text.
 *
 * Returns candidates with the span they came from, never a single answer: a base solicitation can
 * state its closing date twice, and an amendment can restate the previous one while changing
 * something else (USGS 0005 restated 11 December while clarifying the BPA structure). Choosing
 * between them is deadline-evidence.js's job, which has the amendment ranking to do it with.
 */
function findClosingDates(text, { source = null } = {}) {
  const s = String(text || '');
  const found = [];
  const seen = new Set();

  for (const phrase of CLOSE_PHRASES) {
    const re = new RegExp(phrase.source, 'gi');
    let m = re.exec(s);
    while (m) {
      const fragment = m[0];

      // THE DATE IS LABELLED BY WHAT PRECEDES IT, NOT BY WHAT FOLLOWS.
      //
      // The first version checked the excluded phrases against a window reaching 40 characters
      // PAST the match, and it silently lost three of the five real amendments. "Solicitation
      // closes December 11, 2026." is followed in every one of them by "The period of performance
      // will be updated at the time of award" — boilerplate, unrelated to the closing date, and
      // close enough to trip the period-of-performance exclusion. Amendments 0003, 0004 and 0005
      // produced no date at all, so the chain terminated at 0002 and the governing date came out
      // as 23 October: a date already superseded, reported with every appearance of being
      // evidenced.
      //
      // Looking backwards is what the real cases need. Every disqualifying label precedes its
      // date — "Questions ... shall be presented ... not later 5:00 P.M. Eastern time, on August
      // 27, 2026", "3. EFFECTIVE DATE 11/14/2026", "PERIOD OF PERFORMANCE: Base 01/04/2027" —
      // and nothing in the observed set is disqualified by text that comes after.
      //
      // Measured AFTER this change against the real documents: all five amendments, the base
      // solicitation and the NIEHS notice yield their dates, and the question cutoff still does
      // not.
      const searchEnd = m.index + fragment.length + 60;
      const forward = s.slice(m.index, searchEnd);
      const date = parseDateFragment(fragment) || parseDateFragment(forward);
      if (date) {
        // Where the date actually sits, so the exclusion window precedes THE DATE rather than the
        // phrase. With a date in the forward extension those are different places, and it is the
        // date whose label decides what it is.
        const rel = forward.search(/\d/);
        const dateAt = rel >= 0 ? m.index + rel : m.index;

        // AND IT MUST NOT CROSS A SENTENCE BOUNDARY EITHER.
        //
        // A fixed 140-character lookback reaches into the previous sentence, and on the real NIEHS
        // notice that sentence is: "Questions must be in writing and are due by Tuesday, November
        // 24, 2026 at 8:00 A.M. EST." immediately before "All responses must be received by
        // December 07, 2026". So the question-cutoff exclusion fired on a neighbouring sentence
        // and the notice's own closing date — the one that governs the bid — was dropped.
        //
        // A label governs the date in ITS OWN sentence. Looking further back is not more careful,
        // it is wrong in both directions at once: it over-excludes real closing dates while
        // adding nothing, because a cutoff two sentences away was never going to be the date that
        // was matched.
        //
        // The boundary is a terminator followed by whitespace. "8:00 A.M. EST" also breaks there,
        // which only ever SHRINKS the window — and a smaller window means fewer false exclusions,
        // which is the direction the errors have actually come from.
        const lookback = s.slice(Math.max(0, dateAt - 200), dateAt);
        const boundary = Math.max(
          lookback.lastIndexOf('. '), lookback.lastIndexOf('.\n'),
          lookback.lastIndexOf('\n\n'), lookback.lastIndexOf('; '),
        );
        const preceding = (boundary >= 0 ? lookback.slice(boundary + 1) : lookback)
          + s.slice(dateAt, dateAt + 1);
        if (!NOT_A_CLOSE.some((bad) => bad.test(preceding)) && !seen.has(date)) {
          seen.add(date);
          found.push({
            date,
            phrase: fragment.replace(/\s+/g, ' ').trim().slice(0, 120),
            source: source || null,
            // A date read by a machine from a document, and nothing more than that.
            confirmed_by: null,
          });
        }
      }
      m = re.exec(s);
    }
  }
  return found;
}

/**
 * Turn extracted documents into the `sources` array deadline-evidence.js consumes.
 *
 * The bridge between the two modules, and where the amendment sequence from the FILENAME meets the
 * date from the TEXT. Both halves are needed: the text says 11 December and the filename says
 * which amendment said it, and without the second there is no way to tell a superseded date from a
 * current one.
 */
function deadlineSources(documents = []) {
  const sources = [];
  for (const doc of documents) {
    if (!doc || !doc.text) continue;
    const kind = doc.kind === 'amendment' ? 'amendment'
      : (doc.kind === 'qa_attachment' ? 'qa_attachment' : 'base_solicitation');
    for (const hit of findClosingDates(doc.text, { source: doc.name })) {
      sources.push({
        kind,
        sequence: Number.isFinite(doc.sequence) ? doc.sequence : undefined,
        date: hit.date,
        label: `${doc.name}: "${hit.phrase}"`,
      });
    }
  }
  return sources;
}

/**
 * Coverage: what was retrieved, what was read, and what was not.
 *
 * Reported rather than summed into a score, because "no requirements found" has two completely
 * different causes — the notice asks for little, or nothing has been read — and a single number
 * cannot distinguish them. On the live board every notice was in the second state.
 */
function documentCoverage(attachments = [], extracted = []) {
  const readable = attachments.filter(isReadable);
  const byId = new Map(extracted.filter((e) => e && e.resource_id).map((e) => [e.resource_id, e]));
  const read = readable.filter((a) => byId.has(a.resource_id) && byId.get(a.resource_id).text);
  const failed = readable
    .filter((a) => byId.has(a.resource_id) && !byId.get(a.resource_id).text)
    .map((a) => ({ name: a.name, reason: byId.get(a.resource_id).error || 'extraction produced no text' }));

  const amendments = attachments.filter((a) => a.kind === 'amendment');
  const numbered = amendments.filter((a) => Number.isFinite(a.sequence)).map((a) => a.sequence);
  const highest = numbered.length ? Math.max(...numbered) : 0;
  // A GAP IN THE AMENDMENT CHAIN. If 0005 is present but 0003 is missing, a superseded date may be
  // the latest one actually read, and the deadline shown would be wrong while looking fully
  // evidenced. Worth reporting loudly and separately from an extraction failure.
  const missingSequence = [];
  for (let i = 1; i <= highest; i += 1) {
    if (!numbered.includes(i)) missingSequence.push(i);
  }

  return {
    attachments: attachments.length,
    readable: readable.length,
    unreadable: attachments.length - readable.length,
    read: read.length,
    failed,
    amendments: amendments.length,
    highest_amendment: highest || null,
    missing_amendments: missingSequence,
    complete: read.length === readable.length && readable.length > 0 && !missingSequence.length,
    note: !attachments.length
      ? 'no attachments were retrieved — this is not evidence that the notice has none'
      : (missingSequence.length
        ? `amendment ${missingSequence.join(', ')} not retrieved while ${highest} is present — a `
          + 'superseded closing date may be the most recent one read'
        : null),
  };
}

module.exports = {
  RESOURCE_LIST, RESOURCE_FILE, HEADERS, MAX_BYTES, READABLE, KINDS,
  CLOSE_PHRASES, NOT_A_CLOSE,
  resourceListUrl, resourceFileUrl, parseAttachmentList, classifyAttachment, isReadable,
  readingOrder, parseDateFragment, findClosingDates, deadlineSources, documentCoverage,
};
