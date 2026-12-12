'use strict';
// ── EXISTING-FINANCING ACQUISITION RESEARCH (founder direction, 9 Dec 2026) ───
//
// Three strategies researched separately from the purchase strategies in strategies.js:
//
//   subject_to          buy with the seller's mortgage left in place. Most mortgages carry a due-on-sale
//                       clause, so the lender may call the loan on transfer.
//   assumption          the buyer formally takes over the loan with the LENDER'S APPROVAL. Generally possible
//                       only for loans whose terms permit it (government-backed loans commonly do; most
//                       conventional loans do not).
//   seller_financing    the seller lends part of the price. Practical mainly where the seller owns the property
//                       free and clear or holds substantial equity.
//
// RESEARCH ONLY. Execution is disabled for all three pending Illinois legal review: nothing here drafts,
// proposes or recommends a transaction, and nothing here contacts anyone. Owner circumstances are not inputs.
//
// What public records can and cannot say. A recorded mortgage gives the lender named on it, the original
// amount, the recording date and the document number; a recorded release says it was satisfied. They do NOT
// give the interest rate, the loan programme (so not whether it is assumable), the current balance or whether
// payments are current. So "favourable financing" is never asserted from a recording date or an amount: the
// rate and terms must come from the recorded instrument itself, read by a person, or from the servicer with
// the owner's authorisation.

const EXECUTION = Object.freeze({ enabled: false, reason: 'pending Illinois attorney review (founder direction, 9 Dec 2026)' });

const usd = (n) => `$${Math.round(Number(n)).toLocaleString('en-US')}`;

/**
 * @param {Array<{lien_type, holder_name, recorded_amount, recorded_on, lien_status, document_number}>} liens
 * @param {{ loan_terms?: Array<{document_number, rate_bps, programme, assumable, source}> }} verified
 *        terms a person has read from a recorded instrument or a servicer statement — the only basis on which
 *        a loan is called favourable or assumable.
 */
function financingResearch(liens = [], { loan_terms: terms = [] } = {}) {
  const mortgages = liens.filter((l) => l.lien_type === 'mortgage');
  const open = mortgages.filter((l) => l.lien_status !== 'released');
  const released = mortgages.filter((l) => l.lien_status === 'released');
  const byDoc = Object.fromEntries(terms.filter((t) => t.document_number).map((t) => [t.document_number, t]));

  const loans = open.map((l) => {
    const t = byDoc[l.document_number] || null;
    return {
      holder_as_recorded: l.holder_name || null,
      recorded_on: l.recorded_on || null,
      document_number: l.document_number || null,
      original_amount: l.recorded_amount != null ? { value: usd(l.recorded_amount), basis: 'recorded amount — what the instrument says, not a balance' } : { value: null, basis: 'not recorded in the collected data' },
      status: l.lien_status === 'recorded' ? 'recorded, no release found' : 'release status unknown',
      rate: t && t.rate_bps != null ? { bps: t.rate_bps, source: t.source } : { bps: null, basis: 'unknown — not in public index data; read the recorded instrument or ask the servicer (owner authorisation needed)' },
      programme: t && t.programme ? { value: t.programme, source: t.source } : { value: null, basis: 'unknown — the loan programme is not in public index data' },
      assumable: t && typeof t.assumable === 'boolean' ? { value: t.assumable, source: t.source } : { value: null, basis: 'unknown — depends on the loan terms and the lender\'s approval' },
    };
  });

  const known = mortgages.length > 0 || liens.length > 0;
  const missing = [];
  if (!known) missing.push('recorded mortgages and releases for the parcel (recorder search)');
  if (loans.some((l) => l.rate.bps === null)) missing.push('the interest rate of each open mortgage (from the recorded instrument)');
  if (loans.some((l) => l.assumable.value === null)) missing.push('whether each open mortgage permits assumption (loan programme and terms)');
  if (loans.length) missing.push('current balance and payment status — only from a payoff statement or servicer, with the owner\'s authorisation');

  const verifiedFavourable = loans.filter((l) => l.rate.bps !== null);
  return {
    execution: EXECUTION,
    recorded_mortgages: { open: loans.length, released: released.length, searched: known },
    loans,
    strategies: {
      subject_to: { status: 'research_only', execution: EXECUTION,
        applies: loans.length ? 'an open recorded mortgage exists' : (known ? 'no open recorded mortgage found' : 'unknown — mortgages not yet searched'),
        risks: ['due-on-sale clause: the lender may call the loan when title transfers', 'the loan stays in the seller\'s name; payment status must be verified'] },
      assumption: { status: 'research_only', execution: EXECUTION,
        applies: loans.some((l) => l.assumable.value === true) ? 'a loan verified as assumable exists'
          : loans.length ? 'unknown — no open mortgage has verified assumability' : 'no open recorded mortgage to assume',
        requires: ['lender approval of the assumption', 'buyer qualification by the lender'] },
      seller_financing: { status: 'research_only', execution: EXECUTION,
        applies: !known ? 'unknown — mortgages not yet searched'
          : loans.length ? 'possible only with the existing lender paid off or subordinate financing — equity unverified'
            : 'no open recorded mortgage found — a free-and-clear indication, to be confirmed by a title search',
        requires: ['title search confirming the lien position', 'attorney-drafted note and mortgage'] },
    },
    favourable_financing: verifiedFavourable.length
      ? { identified: true, basis: 'rate verified from the named source', loans: verifiedFavourable.map((l) => ({ document_number: l.document_number, rate_bps: l.rate.bps, source: l.rate.source })) }
      : { identified: false, basis: 'no rate verified — favourable financing is not inferred from a recording date or amount' },
    missing,
  };
}

module.exports = { financingResearch, EXECUTION };
