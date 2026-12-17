// ── THREE KINDS OF "WHAT ARE WE BUYING", AND ONLY ONE OF THEM IS A MOLECULE ─
//
//   const PI = require('./procurement-identity');
//   PI.requiredIdentityType(notice)            // 'molecule' | 'oem' | 'federal' | 'unresolved'
//   PI.decideIdentity({ type, filed, canonical }, deps)
//   PI.authorizationRequirement(notice, signals)
//
// Pure, except `decideIdentity` for type 'molecule', which DELEGATES to the existing CAS guard and
// reimplements none of it.
//
// ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
//
// procurement-rfq.js refuses to generate a supplier letter unless it is handed facts carrying
// `__approvedByDecision` from rfq-identity-guard. That guard answers exactly one question, and it
// is the right question for the business it was built for:
//
//   "Does this CAS belong to the substance and form being requested?"
//
// Measured on 2026-12-04: the two federal opportunities the owner prioritised have no CAS at all.
// SPMYM227Q0262 is Microset 101TH, a proprietary two-part silicone replication compound, bought by
// manufacturer part number MSMC265101TH / MSMC50101THG. SPE4A627T226M is NSN 6850-01-574-8506 to
// MIL-PRF-32217, with award restricted to CAGE 1UHZ1 and 1WAH6.
//
// Neither has a molecule identity to guard, so neither can pass the governed RFQ path — and the
// application therefore could not generate either letter. That is the gap, and it is not a weakness
// in the CAS guard. A guard that refused to let a part-number purchase through was behaving
// correctly; what was missing was any other way to establish identity.
//
// ── THE RULE THAT MUST NOT BEND ─────────────────────────────────────────────
//
//   > A non-molecule identity NEVER acquires a CAS number. Not inferred from the product name, not
//   > looked up, not carried over from a similar item, not left as a placeholder.
//
// The 21 July 2026 incident sent three suppliers an RFQ whose filed CAS named a different FORM of
// the substance than the filed name did. Both numbers passed the checksum. The lesson is that a
// CAS is only meaningful when a canonical identity supports it for the exact substance and form —
// so for a product that has no canonical molecule identity, there is no CAS that could be correct,
// and `casRefusal()` below exists to say so rather than to fill the field.
//
// Microset 101TH is the clear case: a formulated two-part silicone whose composition is the
// manufacturer's. "The CAS for Microset 101TH" is not a hard question, it is a meaningless one.
//
// ── AND THE DISTINCTION THE OWNER ASKED FOR (item 4) ────────────────────────
//
// Two different restrictions, routinely conflated, with different evidence and different remedies:
//
//   APPROVED-SOURCE RESTRICTION   The GOVERNMENT restricts award to named sources — CAGE codes on
//                                 the notice, usually with a part number and a specification. The
//                                 remedy is to BE one of them, or to supply one of their parts with
//                                 traceability. Detected by office/early-signals.js, which returns
//                                 the CAGE codes and the sentence it read them from.
//
//   DISTRIBUTOR AUTHORIZATION     The OEM, or the notice on the OEM's behalf, requires evidence of
//                                 authorised distribution — a letter of authorization, an
//                                 authorised-dealer clause, DFARS 252.246-7008 style anti-gray-market
//                                 language. The remedy is a letter from the manufacturer.
//
// A company can satisfy either without satisfying the other. Being an authorised Microset
// distributor says nothing about CAGE 1UHZ1; holding CAGE 1UHZ1 says nothing about a letter. So
// they are separate checks with separate evidence, and NEITHER is satisfied by absence — an absent
// clause is an unread requirement, not a granted permission.

'use strict';

const IDENTITY_TYPES = Object.freeze(['molecule', 'oem', 'federal']);

const DECISIONS = Object.freeze(['allow', 'refuse']);

const REFUSAL_REASONS = Object.freeze([
  // shared
  'identity_type_unresolved',       // the notice does not say what kind of thing this is
  'cas_on_non_molecule',            // a CAS was filed against an OEM or federal identity
  // oem
  'manufacturer_absent',            // no manufacturer named
  'part_number_absent',             // no manufacturer part number
  'part_number_malformed',          // present but not a part number
  'part_number_disputed',           // filed part number disagrees with the canonical record
  // federal
  'nsn_absent',
  'nsn_malformed',                  // not FSC(4) + NIIN(9)
  'nsn_disputed',
  'approved_source_unsatisfied',    // award restricted and we are not a listed source, with no
                                    // traceable supply of a listed source's part
  'specification_unverified',       // a MIL-PRF / MIL-DTL / commercial item description is cited
                                    // and no conformance evidence is on record
]);

// ── NSN ─────────────────────────────────────────────────────────────────────
//
// 13 digits: a 4-digit Federal Supply Class and a 9-digit National Item Identification Number.
// Written `6850-01-574-8506` or bare as `6850015748506`. There is no check digit — so unlike a CAS,
// a well-formed NSN cannot be validated arithmetically, and "it looks like an NSN" is the most that
// can ever be said about the string alone. Saying more would be the checksum mistake again.
const NSN_DASHED = /^(\d{4})-(\d{2})-(\d{3})-(\d{4})$/;
const NSN_BARE = /^(\d{4})(\d{9})$/;

// ── CAGE ────────────────────────────────────────────────────────────────────
//
// Five characters, alphanumeric. The letters I and O are excluded by convention to avoid confusion
// with 1 and 0, so a string containing them is a transcription error rather than a code.
const CAGE = /^[A-HJ-NP-Z0-9]{5}$/;

// ── SPECIFICATIONS ──────────────────────────────────────────────────────────
// Hyphens are optional because the real data renders them both ways. NSN parts catalogues write
// `MILPRF32217` with no separators at all — measured 2026-12-04 on NSN 6850-01-574-8506, where the
// item is listed as "CHTCCA6, CHTC-CA-6, MILPRF32217". A pattern that required hyphens would miss a
// specification that IS cited, and the consequence is `specification_unverified` never firing: a
// false pass, which is the direction this whole package exists to close.
const SPEC_PATTERN =
  /\b(MIL-?(?:PRF|DTL|STD|SPEC)-?\d{1,6}[A-Z]?(?:\/\d+[A-Z]?)?|A-A-\d{3,6}|CID\s+A-A-\d{3,6}|ASTM\s+[A-Z]\d{1,4}|FED-?STD-?\d{1,4})\b/gi;

/**
 * One spec, written one way.
 *
 * `MILPRF32217`, `MIL-PRF-32217` and `mil-prf-32217` are the same specification and must compare
 * equal, or a caller checking "is MIL-PRF-32217 cited" gets a different answer depending on how the
 * contracting officer typed it. The revision letter is PRESERVED — MIL-PRF-32217 and
 * MIL-PRF-32217A are different documents, and collapsing them would quietly accept conformance
 * evidence for the wrong revision.
 */
function canonicaliseSpec(s) {
  const v = String(s == null ? '' : s).toUpperCase().replace(/\s+/g, ' ').trim();
  const mil = v.match(/^MIL-?(PRF|DTL|STD|SPEC)-?(\d{1,6}[A-Z]?(?:\/\d+[A-Z]?)?)$/);
  if (mil) return `MIL-${mil[1]}-${mil[2]}`;
  const fed = v.match(/^FED-?STD-?(\d{1,4})$/);
  if (fed) return `FED-STD-${fed[1]}`;
  return v;
}

// Clause and phrase language that demands authorised distribution. DFARS 252.246-7008 is the
// anti-counterfeit/authorised-source clause; the rest is how contracting officers write it in prose.
const DISTRIBUTOR_AUTH_CUE =
  /\b(letter of authori[sz]ation\b|\bLOA\b|authori[sz]ed (?:dealer|distributor|reseller|supplier)|manufacturer'?s? authori[sz]ation|252\.246-7008|anti-?counterfeit|gray ?market|grey ?market|OEM authori[sz]ation|factory[- ]authori[sz]ed)/i;

const normalise = (s) => String(s == null ? '' : s).trim();
const digitsOnly = (s) => normalise(s).replace(/\D/g, '');

/** A part number, loosely. Letters, digits, hyphens, slashes and dots; at least 3 characters. */
function looksLikePartNumber(s) {
  const v = normalise(s);
  if (v.length < 3 || v.length > 48) return false;
  if (!/[A-Za-z0-9]/.test(v)) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9.\-/ _]*$/.test(v)) return false;
  // A pure sentence is not a part number. Require at least one digit OR an upper-case run,
  // which is what every real part number in the measured set has.
  return /\d/.test(v) || /[A-Z]{3,}/.test(v);
}

/** Normalise an NSN to its dashed form, or null if it is not well-formed. */
function normaliseNsn(s) {
  const v = normalise(s).toUpperCase();
  const dashed = v.match(NSN_DASHED);
  if (dashed) return `${dashed[1]}-${dashed[2]}-${dashed[3]}-${dashed[4]}`;
  const bare = digitsOnly(v).match(NSN_BARE);
  if (bare) {
    const n = bare[2];
    return `${bare[1]}-${n.slice(0, 2)}-${n.slice(2, 5)}-${n.slice(5)}`;
  }
  return null;
}

function isCage(s) {
  return CAGE.test(normalise(s).toUpperCase());
}

/** Every specification cited in the text, de-duplicated and upper-cased. */
function specificationsIn(text) {
  const out = new Set();
  const hay = normalise(text);
  let m;
  SPEC_PATTERN.lastIndex = 0;
  // eslint-disable-next-line no-cond-assign
  while ((m = SPEC_PATTERN.exec(hay)) !== null) out.add(canonicaliseSpec(m[1]));
  return [...out];
}

/**
 * Which kind of identity does this notice require?
 *
 * Decided from STRUCTURED evidence, in order of specificity, because an NSN is a stronger statement
 * about what is being bought than any word in the prose. Never from a single token — that is the
 * classification defect this package also fixes.
 *
 * @param {{title?:string, description?:string, nsn?:string, part_number?:string,
 *          manufacturer?:string, cas_number?:string, molecule_name?:string}} notice
 */
function requiredIdentityType(notice = {}) {
  const hay = `${normalise(notice.title)}\n${normalise(notice.description)}`;

  // 1. FEDERAL. An NSN, or an approved-source list with CAGE codes, is unambiguous.
  const nsnField = notice.nsn ? normaliseNsn(notice.nsn) : null;
  const nsnInText = hay.match(/\bNSN[: ]\s*([\d-]{13,20})\b/i);
  const nsnFromText = nsnInText ? normaliseNsn(nsnInText[1]) : null;
  if (nsnField || nsnFromText) {
    return {
      type: 'federal',
      because: `an NSN is present (${nsnField || nsnFromText})`,
      nsn: nsnField || nsnFromText,
    };
  }
  if (/\bapproved sources? (?:are|is)\b/i.test(hay)) {
    return { type: 'federal', because: 'the notice names approved sources', nsn: null };
  }

  // 2. OEM. A manufacturer part number, named as such.
  if (notice.part_number && looksLikePartNumber(notice.part_number)) {
    return {
      type: 'oem',
      because: `a manufacturer part number is present (${normalise(notice.part_number)})`,
      part_number: normalise(notice.part_number),
    };
  }
  const prn = hay.match(/\bPart (?:Reference )?Number[: ]\s*([A-Za-z0-9.\-/]{3,40})/i);
  if (prn && looksLikePartNumber(prn[1])) {
    return { type: 'oem', because: `the notice states Part Number ${prn[1]}`, part_number: prn[1] };
  }

  // 3. MOLECULE. Only on an explicit molecule signal — never as a fallback, because defaulting to
  //    the CAS path is how a part-number purchase would arrive at a guard that needs a CAS and
  //    tempt somebody to supply one.
  if (notice.cas_number || notice.molecule_name) {
    return { type: 'molecule', because: 'a molecule name or CAS was filed' };
  }

  return {
    type: 'unresolved',
    because: 'no NSN, approved-source list, manufacturer part number, molecule name or CAS was '
      + 'found. The notice does not establish what kind of thing is being bought',
  };
}

/** The refusal that keeps a CAS off a non-molecule identity. */
function casRefusal(type, filedCas) {
  return {
    decision: 'refuse',
    reason: 'cas_on_non_molecule',
    identity_type: type,
    because: `a CAS number (${normalise(filedCas)}) was filed against a ${type} identity. A `
      + `${type} purchase is identified by `
      + (type === 'oem' ? 'manufacturer and part number' : 'NSN, CAGE, part number and specification')
      + ', and has no canonical molecule identity that could support a CAS. No CAS will be '
      + 'inferred, looked up or carried over — see the 21 July 2026 incident in rfq-identity-guard.js',
  };
}

/**
 * OEM identity: a manufacturer and an exact part number, both evidenced.
 *
 * @param {object} filed      { manufacturer, part_number, cas_number? }
 * @param {object} [canonical] { manufacturer, part_number } from our own record, when one exists
 */
function decideOemIdentity(filed = {}, canonical = null) {
  if (filed.cas_number) return casRefusal('oem', filed.cas_number);

  const manufacturer = normalise(filed.manufacturer);
  const partNumber = normalise(filed.part_number);

  if (!manufacturer) {
    return {
      decision: 'refuse', reason: 'manufacturer_absent', identity_type: 'oem',
      because: 'no manufacturer is named. An OEM purchase without a manufacturer is not an '
        + 'identity — it is a description',
    };
  }
  if (!partNumber) {
    return {
      decision: 'refuse', reason: 'part_number_absent', identity_type: 'oem',
      because: `${manufacturer} is named but no part number is filed. "The equivalent part" is not `
        + 'an identity a supplier can quote against',
    };
  }
  if (!looksLikePartNumber(partNumber)) {
    return {
      decision: 'refuse', reason: 'part_number_malformed', identity_type: 'oem',
      because: `"${partNumber.slice(0, 40)}" does not have the shape of a part number`,
    };
  }
  if (canonical && normalise(canonical.part_number)
      && normalise(canonical.part_number).toUpperCase() !== partNumber.toUpperCase()) {
    return {
      decision: 'refuse', reason: 'part_number_disputed', identity_type: 'oem',
      because: `filed part number ${partNumber} disagrees with the canonical record `
        + `${normalise(canonical.part_number)}. Same disposition as a disputed CAS: the `
        + 'disagreement is resolved before anything is sent, never inside the letter',
    };
  }

  return {
    decision: 'allow', identity_type: 'oem',
    identity: { manufacturer, part_number: partNumber, cas_number: null },
    because: `manufacturer ${manufacturer} with exact part number ${partNumber}`
      + (canonical ? ', agreeing with the canonical record' : ', with no canonical record to disagree with'),
  };
}

/**
 * Federal identity: NSN, approved sources, manufacturer part number, specification.
 *
 * @param {object} filed  { nsn, cages, part_number, specifications, cas_number?,
 *                          we_are_approved_source?, traceable_supply_of?, spec_conformance_evidence? }
 */
function decideFederalIdentity(filed = {}) {
  if (filed.cas_number) return casRefusal('federal', filed.cas_number);

  const nsn = filed.nsn ? normaliseNsn(filed.nsn) : null;
  if (!filed.nsn) {
    return {
      decision: 'refuse', reason: 'nsn_absent', identity_type: 'federal',
      because: 'no NSN is filed. A federal stock purchase is identified by its NSN',
    };
  }
  if (!nsn) {
    return {
      decision: 'refuse', reason: 'nsn_malformed', identity_type: 'federal',
      because: `"${normalise(filed.nsn).slice(0, 24)}" is not a 13-digit NSN `
        + '(4-digit FSC plus 9-digit NIIN). Note there is no check digit, so a well-formed NSN is '
        + 'only well-formed — it is not verified',
    };
  }

  const cages = (Array.isArray(filed.cages) ? filed.cages : [])
    .map((c) => normalise(c).toUpperCase()).filter(Boolean);
  const badCages = cages.filter((c) => !isCage(c));
  const restricted = cages.length > 0;

  // The approved-source question, and it is NOT satisfied by silence.
  if (restricted) {
    const weAreListed = filed.we_are_approved_source === true;
    const traceable = normalise(filed.traceable_supply_of);
    const traceableIsListed = traceable && cages.includes(traceable.toUpperCase());
    if (!weAreListed && !traceableIsListed) {
      return {
        decision: 'refuse', reason: 'approved_source_unsatisfied', identity_type: 'federal',
        nsn,
        cages,
        because: `award is restricted to approved sources ${cages.join(', ')}. Abiozen is not `
          + 'recorded as one of them, and no traceable supply of a listed source\'s part is on '
          + 'record. Either is sufficient; neither is assumed. An absent clause would not help '
          + 'here — the restriction is stated',
      };
    }
  }

  const specs = Array.isArray(filed.specifications) && filed.specifications.length
    ? filed.specifications.map((s) => canonicaliseSpec(normalise(s)))
    : specificationsIn(`${normalise(filed.specification)} ${normalise(filed.text)}`);
  if (specs.length && filed.spec_conformance_evidence !== true) {
    return {
      decision: 'refuse', reason: 'specification_unverified', identity_type: 'federal',
      nsn, cages, specifications: specs,
      because: `the requirement cites ${specs.join(', ')} and no conformance evidence is on `
        + 'record. A specification is a performance requirement, not a label: quoting against it '
        + 'without evidence is a claim we cannot support',
    };
  }

  const partNumber = normalise(filed.part_number);
  return {
    decision: 'allow', identity_type: 'federal',
    identity: {
      nsn,
      cages,
      part_number: partNumber || null,
      specifications: specs,
      cas_number: null,
    },
    warnings: badCages.length
      ? [`${badCages.join(', ')} ${badCages.length === 1 ? 'is' : 'are'} not a valid CAGE shape `
        + '(5 alphanumeric, no I or O)']
      : [],
    because: `NSN ${nsn}`
      + (restricted ? `, award restricted to ${cages.join(', ')} and that restriction is satisfied` : '')
      + (specs.length ? `, conformance to ${specs.join(', ')} evidenced` : '')
      + (partNumber ? `, part ${partNumber}` : ''),
  };
}

/**
 * The dispatcher. Molecule DELEGATES to the existing guard; nothing about it is reimplemented here.
 *
 * @param {object} p        { type, filed, canonical }
 * @param {object} [deps]   { guard, query } — injectable for isolated testing, defaulting to the
 *                          same guard the live send path uses, so this cannot drift to a softer
 *                          notion of "approved".
 */
async function decideIdentity({ type, filed = {}, canonical = null }, deps = {}) {
  if (!IDENTITY_TYPES.includes(type)) {
    return {
      decision: 'refuse', reason: 'identity_type_unresolved', identity_type: type || null,
      because: `"${type}" is not one of ${IDENTITY_TYPES.join(', ')}`,
    };
  }

  if (type === 'molecule') {
    // eslint-disable-next-line global-require
    const guard = deps.guard || require('./rfq-identity-guard');
    // eslint-disable-next-line global-require
    const query = deps.query || require('../db').query;
    const decided = await guard.guardSend(query, filed);
    return {
      decision: decided.allow ? 'allow' : 'refuse',
      identity_type: 'molecule',
      reason: decided.allow ? undefined : (decided.reason || 'identity_unresolved'),
      delegated_to: 'rfq-identity-guard',
      guard: decided,
      because: decided.allow
        ? 'the CAS identity guard allowed this send'
        : `the CAS identity guard refused: ${decided.reason || 'unspecified'}`,
    };
  }

  return type === 'oem'
    ? decideOemIdentity(filed, canonical)
    : decideFederalIdentity(filed);
}

/**
 * Item 4: approved-source restriction and distributor authorization, held apart.
 *
 * @param {{title?:string, description?:string}} notice
 * @param {object} [signals]  office/early-signals.earlySignals() output, when the caller has it
 * @param {object} [evidence] { we_are_approved_source, traceable_supply_of, oem_authorization_on_record }
 */
function authorizationRequirement(notice = {}, signals = null, evidence = {}) {
  const hay = `${normalise(notice.title)}\n${normalise(notice.description)}`;

  // ── 1. APPROVED-SOURCE RESTRICTION — the Government's restriction ──────────
  //
  // early-signals already reads this correctly and returns the CAGE codes with the sentence they
  // came from. Its answer is preferred over anything re-derived here; re-deriving it would create a
  // second source of truth for the same fact, and the two would drift.
  const sig = signals && signals.approvedSources ? signals.approvedSources : null;
  const restricted = sig ? sig.restricted === true : /\bapproved sources? (?:are|is)\b/i.test(hay);
  const cages = sig && Array.isArray(sig.cages) ? sig.cages.map((c) => normalise(c).toUpperCase()) : [];

  let approvedSource;
  if (!restricted) {
    approvedSource = {
      required: false, status: 'not_required', cages: [],
      because: 'the notice states no approved-source restriction',
      evidence: sig ? sig.evidence || null : null,
    };
  } else if (evidence.we_are_approved_source === true) {
    approvedSource = {
      required: true, status: 'satisfied', cages,
      because: `award is restricted to ${cages.length ? cages.join(', ') : 'named sources'} and `
        + 'Abiozen is recorded as one of them',
      evidence: sig ? sig.evidence || null : null,
    };
  } else if (normalise(evidence.traceable_supply_of)
      && (!cages.length || cages.includes(normalise(evidence.traceable_supply_of).toUpperCase()))) {
    approvedSource = {
      required: true, status: 'satisfied_by_traceability', cages,
      because: `award is restricted to ${cages.length ? cages.join(', ') : 'named sources'} and a `
        + `traceable supply of ${normalise(evidence.traceable_supply_of)}'s part is on record`,
      evidence: sig ? sig.evidence || null : null,
    };
  } else {
    approvedSource = {
      required: true, status: 'unsatisfied', cages,
      because: `award is restricted to approved sources${cages.length ? ` (${cages.join(', ')})` : ''}`
        + '. Abiozen is not a listed source and no traceable supply of a listed source\'s part is '
        + 'on record',
      evidence: sig ? sig.evidence || null : null,
    };
  }

  // ── 2. DISTRIBUTOR AUTHORIZATION — the manufacturer's requirement ──────────
  //
  // A DIFFERENT question with DIFFERENT evidence. Satisfying one does not satisfy the other, and
  // an absent clause is an unread requirement rather than a granted permission.
  const cue = hay.match(DISTRIBUTOR_AUTH_CUE);
  let distributorAuth;
  if (cue) {
    distributorAuth = evidence.oem_authorization_on_record === true
      ? {
        required: true, status: 'satisfied',
        because: `the notice requires authorised distribution ("${cue[0]}") and an OEM `
          + 'authorization is on record',
        evidence: cue[0],
      }
      : {
        required: true, status: 'unsatisfied',
        because: `the notice requires authorised distribution ("${cue[0]}") and no OEM `
          + 'authorization is on record',
        evidence: cue[0],
      };
  } else {
    distributorAuth = {
      required: 'unknown', status: 'unread',
      because: 'no authorised-distribution clause was found in the notice text. That is the '
        + 'absence of a clause, not permission — for a proprietary product the manufacturer may '
        + 'require authorisation regardless of what the notice says',
      evidence: null,
    };
  }

  return {
    approved_source: approvedSource,
    distributor_authorization: distributorAuth,
    // Stated so no reader can collapse them. They are independent.
    independent: true,
    note: 'Approved-source restriction is the Government restricting award to named CAGE codes. '
      + 'Distributor authorization is the manufacturer requiring evidence of authorised supply. '
      + 'Either can be satisfied without the other, and neither is satisfied by silence.',
  };
}

module.exports = {
  IDENTITY_TYPES, DECISIONS, REFUSAL_REASONS,
  NSN_DASHED, NSN_BARE, CAGE, SPEC_PATTERN, DISTRIBUTOR_AUTH_CUE,
  looksLikePartNumber, normaliseNsn, isCage, specificationsIn, canonicaliseSpec,
  requiredIdentityType, decideOemIdentity, decideFederalIdentity, decideIdentity,
  authorizationRequirement, casRefusal,
};
