'use strict';

//
// WHAT COUNTS AS WHAT, WHEN FEASIBILITY ASKS THE CAPABILITY REGISTRY
//
// Owner directive 2026-12-06 (15:59) item 4: "Complete the previously authorized
// capability-to-feasibility integration. Verify that supplier quotations cannot substitute for
// required certifications or regulatory authorization."
//
// ── THE DEFECT THIS MODULE EXISTS TO CLOSE ─────────────────────────────────
//
// fulfillment-feasibility.js filtered the registry like this:
//
//     caps.filter((c) => ['accreditation', 'certification', 'regulatory_authorization']
//       .includes(c.kind))
//
// and `verified_capabilities` is constrained `CHECK (kind IN ('capability','accreditation'))`.
// TWO OF THOSE THREE VALUES CANNOT EXIST IN THE TABLE. The filter advertised three kinds of
// evidence and matched one, and nothing anywhere failed — a consumer listing values the producer
// cannot emit. The same shape as the tripwire watching for a condition that was never false, and
// the audit action absent from its allowlist.
//
// Measured before this was written: with zero capabilities a clean in-scope notice returned
// UNPROVEN with seven unknowns and confidence 0.22; with ONE registered capability it returned
// UNPROVEN with the same seven unknowns and the same 0.22. Registering a capability moved nothing.
//
// ── THE TWO-TIER RULE, AND WHY IT IS NOT ONE TIER ──────────────────────────
//
// A CAPABILITY is what we say we can do. An ACCREDITATION is a third party attesting to it. A
// solicitation that references ISO 17025 or a DEA registration is asking for the second, and
// treating a self-declared capability as satisfying it would be exactly the fabrication the owner
// has forbidden on every day of this project.
//
// So:
//   • a certification requirement is met by an ACCREDITATION, with evidence, in date
//   • a capability can make a notice workable — it can never satisfy a certification requirement
//   • a SUPPLIER QUOTATION can satisfy neither
//
// ── WHY A QUOTATION CAN SATISFY NEITHER, STATED AS A RULE RATHER THAN RELIED ON ──
//
// Nothing in the feasibility module reads supplier quotations into the certification check today,
// so the substitution the owner asks me to verify is currently impossible by omission. Omission is
// not a control: the next person to wire quotations more deeply has nothing telling them this
// boundary exists. `satisfiesCertificationRequirement` therefore takes whatever it is given and
// refuses anything that is not an in-date accreditation with evidence, and its test feeds it a
// quotation-shaped object to prove the refusal. That turns an absence into a rule.
//

// The kinds `verified_capabilities` can actually hold. Kept here, beside the consumer, and
// asserted against the schema by capability-kinds.test.js — so a future `ALTER` that adds a kind
// fails a test instead of silently widening or narrowing what feasibility sees.
const REGISTRY_KINDS = Object.freeze(['capability', 'accreditation']);

// Only this status means the evidence was supplied, the verifier named and the approval recorded.
// The table's own CHECK enforces that; this is the reader's half of the same rule.
const VERIFIED_STATUS = 'verified';

const blank = (v) => v === null || v === undefined || String(v).trim() === '';

function isoDay(v) {
  if (blank(v)) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  const m = String(v).match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

const kindOf = (c) => (c && !blank(c.kind) ? String(c.kind) : null);

/** An accreditation row — a third party attesting, whatever its verification status. */
function isAccreditation(c) {
  return kindOf(c) === 'accreditation';
}

/** A capability row — competence we assert about ourselves. */
function isCapability(c) {
  return kindOf(c) === 'capability';
}

/**
 * Is this row in date on the given day?
 *
 * An absent `valid_to` is treated as open-ended, which is how the column is used: most
 * capabilities carry no expiry. An absent day cannot judge expiry, so it does not pretend to.
 */
function inDate(c, today) {
  const to = isoDay(c && c.valid_to);
  const t = isoDay(today);
  if (!to || !t) return true;
  return to >= t;
}

/**
 * THE CONTROL. Does this row satisfy a certification or regulatory-authorization requirement?
 *
 * Deliberately takes `unknown` rather than a typed argument, because the thing it most needs to
 * refuse — a supplier quotation — is not a capability row at all, and a signature that only
 * accepted capability rows would make the refusal untestable.
 *
 * Returns { ok, because } rather than a boolean: a refusal that cannot say why gets reported to a
 * person as a blank.
 */
function satisfiesCertificationRequirement(row, { today } = {}) {
  if (!row || typeof row !== 'object') {
    return { ok: false, because: 'nothing was supplied, so nothing is satisfied.' };
  }

  // A quotation, a price list, an award record — anything carrying quotation shape — is refused
  // before kind is even considered, so the refusal names what it saw.
  const quotationShaped = ['unit_price', 'evidence_kind', 'quoted_at', 'supplier_name', 'unit_of_issue']
    .some((k) => Object.prototype.hasOwnProperty.call(row, k));
  if (quotationShaped) {
    return {
      ok: false,
      because: 'this is a supplier quotation, not an accreditation. A price from a supplier says '
        + 'what we can buy at; it says nothing about what this company is certified or authorized '
        + 'to do, and it can never satisfy a certification requirement.',
    };
  }

  const kind = kindOf(row);
  if (kind === null) {
    return { ok: false, because: 'the row states no kind, so it establishes nothing.' };
  }
  if (!REGISTRY_KINDS.includes(kind)) {
    return {
      ok: false,
      because: `"${kind}" is not a kind the capability registry can hold. The registry permits `
        + `${REGISTRY_KINDS.join(' and ')}, so this row did not come from it.`,
    };
  }
  if (kind === 'capability') {
    return {
      ok: false,
      because: 'this is a capability — what the company says it can do. A certification '
        + 'requirement asks for a third party attesting to it, which is an accreditation.',
    };
  }
  if (String(row.verification_status || '') !== VERIFIED_STATUS) {
    return {
      ok: false,
      because: `this accreditation is "${row.verification_status || '(no status)'}", not verified. `
        + 'A planned or pending accreditation is an intention.',
    };
  }
  if (blank(row.evidence_source)) {
    return {
      ok: false,
      because: 'the accreditation is marked verified and names no evidence source. The database '
        + 'constraint verified_capabilities_verified_requires_evidence should have prevented this.',
    };
  }
  if (!inDate(row, today)) {
    return {
      ok: false,
      because: `the accreditation expired on ${isoDay(row.valid_to)}. An expired certificate is `
        + 'not a current one.',
    };
  }
  return {
    ok: true,
    because: `verified accreditation ${row.code || row.name || row.id} from `
      + `${row.evidence_source}${row.valid_to ? `, in date to ${isoDay(row.valid_to)}` : ''}.`,
  };
}

/**
 * Which of a company's registry rows satisfy a certification requirement, and why the rest do not.
 *
 * The rejections are returned, not discarded: "no certification is on record" and "the
 * accreditation on record expired last month" are different facts needing different work, and a
 * filter that returns only the survivors makes them look identical.
 */
function certificationEvidence(caps, { today } = {}) {
  const rows = Array.isArray(caps) ? caps : [];
  const satisfying = [];
  const rejected = [];
  for (const c of rows) {
    const v = satisfiesCertificationRequirement(c, { today });
    (v.ok ? satisfying : rejected).push({ row: c, because: v.because });
  }
  return {
    satisfying,
    rejected,
    // Separated so a caller can say "nothing is on record" distinctly from "something is and it
    // does not qualify".
    registry_empty: rows.length === 0,
  };
}

module.exports = {
  REGISTRY_KINDS,
  VERIFIED_STATUS,
  isAccreditation,
  isCapability,
  inDate,
  satisfiesCertificationRequirement,
  certificationEvidence,
};
