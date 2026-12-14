'use strict';

// ── FOUR STRENGTHS OF COMMERCIAL EVIDENCE, IN ORDER ─────────────────────────
//
// Owner directive 2026-12-13 item 6: "Distinguish published purchasing requirements, scientific
// consumption signals, inferred commercial opportunities and confirmed customer demand. Do not
// represent an inferred prospect as a confirmed buyer."
//
// The codes existed in two places and described three of these four. first20-dataset.js carried
// `requirement_stated_on_page`, `standards_use_stated_on_page`, `inferred_from_published_services`
// and `segment_fit_only`; discovery_candidates carried the first two. Nothing anywhere expressed the
// fourth, and nothing stated the ORDER, so "stronger than" was a judgement a reader had to make from
// the names — which is how five rows came to carry the strongest label on consumption evidence.
//
// This module is the one vocabulary, ordered, with the machine boundary stated as data.
//
// ── THE LINE THAT MATTERS IS BETWEEN 3 AND 4 ────────────────────────────────
//
// Levels 1 to 3 are things WE observed about a published page. Level 4 is a thing THE CUSTOMER said.
// No amount of reading can produce it: a page stating a purchasing requirement is a requirement the
// institution published, not an order anyone placed, and a core consuming labelled standards is
// buying them from SOMEBODY, which is not the same as buying them from us.
//
// So `confirmed_customer_demand` is not machine-assignable, and that is enforced rather than
// documented: the discovery_candidates CHECK constraint permits only the machine levels, so an
// automated path cannot write it even by mistake. It is reserved for a reply from a named person,
// recorded by a person.

const LEVELS = Object.freeze([
  Object.freeze({
    code: 'requirement_stated_on_page',
    rank: 1,
    label: 'Published purchasing requirement',
    machine: true,
    means: 'The organisation\'s own page states that the CUSTOMER must supply or pay for the '
      + 'material. UMass Chan: "require our customers to provide standards."',
    isNot: 'An order. A published requirement is a need the institution has stated, not a purchase '
      + 'it has made from us.',
  }),
  Object.freeze({
    code: 'standards_use_stated_on_page',
    rank: 2,
    label: 'Scientific consumption signal',
    machine: true,
    means: 'The page states the material is USED in its methods and says nothing about who supplies '
      + 'it. UNC: "heavy labeled metabolites/lipids are used as internal standards."',
    isNot: 'A requirement. A core consuming labelled standards is buying them from somebody; that '
      + 'is an inference about procurement, not a published need.',
  }),
  Object.freeze({
    code: 'inferred_from_published_services',
    rank: 3,
    label: 'Inferred commercial opportunity',
    machine: true,
    means: 'No statement about the material at all. The opportunity is inferred from the service '
      + 'list — a targeted-quantitation service implies standards somewhere behind it.',
    isNot: 'Evidence about this organisation. It is a reasonable expectation about organisations '
      + 'of this kind, applied to one of them.',
  }),
  Object.freeze({
    code: 'segment_fit_only',
    rank: 3,
    label: 'Inferred commercial opportunity (segment fit only)',
    machine: true,
    means: 'The organisation is of a kind that buys this material. Nothing more specific is known.',
    isNot: 'A reason to contact anyone first. In the first-20 set this is the row labelled as the '
      + 'first to drop.',
  }),
  Object.freeze({
    code: 'confirmed_customer_demand',
    rank: 4,
    label: 'Confirmed customer demand',
    // ── NOT MACHINE-ASSIGNABLE, AND THIS FLAG IS LOAD-BEARING ──────────────
    //
    // check-discovery-run-db.js asserts that the discovery_candidates CHECK constraint refuses this
    // code, so the database itself will not accept it from an automated path. Flipping this to true
    // without changing that constraint would make the two disagree, and the test fails if the set of
    // machine-assignable codes stops matching what the database permits.
    machine: false,
    means: 'A named person at the organisation has told us what they need. Recorded by a person '
      + 'from a reply, a call or a signed document.',
    isNot: 'Anything a page can produce. No volume of reading promotes a prospect to this level.',
  }),
]);

const BY_CODE = Object.freeze(Object.fromEntries(LEVELS.map((l) => [l.code, l])));

/** The codes an automated path may write. The discovery_candidates CHECK must match this exactly. */
const MACHINE_CODES = Object.freeze(LEVELS.filter((l) => l.machine).map((l) => l.code));

/** The codes only a person may record. */
const HUMAN_ONLY_CODES = Object.freeze(LEVELS.filter((l) => !l.machine).map((l) => l.code));

/** 1–4, or null for an unknown code. Lower is stronger. */
function rankOf(code) {
  const l = BY_CODE[code];
  return l ? l.rank : null;
}

/**
 * Is this code a claim that somebody has agreed to buy from us?
 *
 * The question the directive's last sentence asks — "Do not represent an inferred prospect as a
 * confirmed buyer" — expressed as a function, so any surface about to call a prospect a customer
 * has one place to ask rather than a convention to remember.
 */
function isConfirmedBuyer(code) {
  return code === 'confirmed_customer_demand';
}

/** Plain words for a surface. Never invents a label for a code it does not know. */
function describe(code) {
  const l = BY_CODE[code];
  if (!l) return { code, label: 'unknown evidence strength', rank: null, machine: false };
  return { code: l.code, label: l.label, rank: l.rank, machine: l.machine, means: l.means, isNot: l.isNot };
}

module.exports = {
  LEVELS, BY_CODE, MACHINE_CODES, HUMAN_ONLY_CODES,
  rankOf, isConfirmedBuyer, describe,
};
