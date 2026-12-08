'use strict';
// ── RENTAL UNDERWRITING (Founder Directive 005 §9, strategy C; Master Plan §12) ─
//
// Long-term rental ownership, including Housing Choice Voucher tenancies. Deterministic, integer
// cents, every line shown. The same structural rules as the offer engine:
//
//   • The owner's circumstances are not inputs. Unknown keys throw.
//   • A HUD Fair Market Rent or a market estimate is a BENCHMARK, not income: only a rent from an
//     approved HAP contract or a signed lease can make an analysis 'approvable' (Master Plan §20).
//   • A purchase price that is the engine's own output is not accepted as an input here; the caller
//     supplies the price being evaluated.
//   • Stress tests are always run: rent −10%, vacancy +5 points, rate +2 points, insurance +25%.

const ENGINE_VERSION = 'rental.2026-12-07';
const BPS = 10000;
const RENT_BASES = ['approved_contract', 'signed_lease', 'hud_fmr', 'market_estimate'];
const INCOME_BASES = ['approved_contract', 'signed_lease'];
const TOP = new Set(['purchase_cents', 'acquisition_closing_cents', 'renovation', 'rent', 'other_income_monthly_cents',
  'vacancy_bps', 'property_tax_annual_cents', 'insurance_annual_cents', 'maintenance_bps', 'capex_bps', 'management_bps',
  'owner_utilities_monthly_cents', 'hoa_monthly_cents', 'loan', 'min_dscr_bps']);

class RentalInputError extends TypeError {}
const isC = (v) => Number.isSafeInteger(v) && v >= 0;
function c(v, name, missing) { if (v === undefined || v === null) { missing.push(name); return 0; } if (!isC(v)) throw new RentalInputError(`${name}: non-negative integer cents`); return v; }
function b(v, name, missing) { if (v === undefined || v === null) { missing.push(name); return 0; } if (!Number.isSafeInteger(v) || v < 0 || v > BPS) throw new RentalInputError(`${name}: basis points 0–10000`); return v; }
const pct = (amount, bps) => Math.round((amount * bps) / BPS);

// Level monthly payment, cents. rateBps is the annual rate.
function monthlyPayment(principal, rateBps, termYears) {
  if (!principal) return 0;
  const r = rateBps / BPS / 12; const n = termYears * 12;
  if (r === 0) return Math.round(principal / n);
  return Math.round((principal * r) / (1 - (1 + r) ** -n));
}

function compute(x) {
  const grossAnnual = (x.rent + x.other) * 12;
  const vacancy = pct(grossAnnual, x.vacancyBps);
  const egi = grossAnnual - vacancy;
  const rentAnnual = x.rent * 12;
  const opex = {
    property_tax: x.tax, insurance: x.insurance, maintenance: pct(rentAnnual, x.maintBps), capex_reserve: pct(rentAnnual, x.capexBps),
    management: pct(egi, x.mgmtBps), owner_utilities: x.util * 12, hoa: x.hoa * 12,
  };
  const opexTotal = Object.values(opex).reduce((s, v) => s + v, 0);
  const noi = egi - opexTotal;
  const debtAnnual = monthlyPayment(x.loanAmount, x.rateBps, x.termYears) * 12;
  const cashFlowAnnual = noi - debtAnnual;
  const totalInvestment = x.purchase + x.closing + x.reno;
  const cashRequired = totalInvestment - x.loanAmount;
  return { gross_potential_rent_annual_cents: grossAnnual, vacancy_cents: vacancy, effective_gross_income_cents: egi,
    operating_expenses_cents: opex, operating_expenses_total_cents: opexTotal, noi_annual_cents: noi,
    debt_service_annual_cents: debtAnnual, dscr_bps: debtAnnual ? Math.round((noi * BPS) / debtAnnual) : null,
    cash_flow_annual_cents: cashFlowAnnual, cash_flow_monthly_cents: Math.round(cashFlowAnnual / 12),
    total_investment_cents: totalInvestment, cash_required_cents: cashRequired,
    cash_on_cash_bps: cashRequired > 0 ? Math.round((cashFlowAnnual * BPS) / cashRequired) : null,
    cap_rate_on_cost_bps: totalInvestment > 0 ? Math.round((noi * BPS) / totalInvestment) : null };
}

function analyzeRental(input) {
  if (!input || typeof input !== 'object') throw new RentalInputError('rental: input object required');
  for (const k of Object.keys(input)) if (!TOP.has(k)) throw new RentalInputError(`rental: "${k}" is not an input — the owner's circumstances cannot affect underwriting`);
  const missing = []; const notApprovable = [];
  const rent = input.rent || {};
  if (!input.rent) missing.push('rent');
  else if (!RENT_BASES.includes(rent.basis)) throw new RentalInputError(`rent.basis must be one of ${RENT_BASES.join(', ')}`);
  if (input.rent && !INCOME_BASES.includes(rent.basis)) notApprovable.push(`rent is a ${rent.basis.replace('_', ' ')} — a benchmark, not approved or contracted income`);
  const reno = input.renovation || {};
  if (input.renovation && reno.basis !== 'contractor_quote') notApprovable.push('renovation is an estimate, not a contractor quote');
  const loan = input.loan || null;
  const x = {
    purchase: c(input.purchase_cents, 'purchase_cents', missing), closing: c(input.acquisition_closing_cents, 'acquisition_closing_cents', missing),
    reno: c(input.renovation ? reno.cents : undefined, 'renovation', missing), rent: c(input.rent ? rent.monthly_cents : undefined, 'rent.monthly_cents', missing),
    other: input.other_income_monthly_cents === undefined ? 0 : c(input.other_income_monthly_cents, 'other_income_monthly_cents', missing),
    vacancyBps: b(input.vacancy_bps, 'vacancy_bps', missing), tax: c(input.property_tax_annual_cents, 'property_tax_annual_cents', missing),
    insurance: c(input.insurance_annual_cents, 'insurance_annual_cents', missing), maintBps: b(input.maintenance_bps, 'maintenance_bps', missing),
    capexBps: b(input.capex_bps, 'capex_bps', missing), mgmtBps: b(input.management_bps, 'management_bps', missing),
    util: input.owner_utilities_monthly_cents === undefined ? 0 : c(input.owner_utilities_monthly_cents, 'owner_utilities_monthly_cents', missing),
    hoa: input.hoa_monthly_cents === undefined ? 0 : c(input.hoa_monthly_cents, 'hoa_monthly_cents', missing),
    loanAmount: loan ? c(loan.amount_cents, 'loan.amount_cents', missing) : 0,
    rateBps: loan ? b(loan.rate_bps, 'loan.rate_bps', missing) : 0,
    termYears: loan ? loan.term_years : 30,
  };
  if (loan && (!Number.isInteger(loan.term_years) || loan.term_years < 1 || loan.term_years > 40)) throw new RentalInputError('loan.term_years: 1–40');
  if (loan && loan.basis !== 'lender_terms') notApprovable.push('loan terms are assumed, not a lender\'s written terms');
  const minDscr = input.min_dscr_bps === undefined ? 12500 : b(input.min_dscr_bps, 'min_dscr_bps', missing);
  const base = { engine_version: ENGINE_VERSION, strategy: 'rental', missing,
    assumptions: ['Vacancy applies to all income; management to effective gross income; maintenance and capital reserves to scheduled rent.',
      'Debt service is a level-payment amortising loan; interest-only and balloon terms are not modelled.',
      'Pre-tax; excludes depreciation, income tax and corporate overhead.'] };
  if (missing.length) return { ...base, status: 'blocked', not_approvable: notApprovable, result: null, stress: null };

  const result = compute(x);
  const stress = {
    rent_minus_10pct: compute({ ...x, rent: Math.round(x.rent * 0.9) }),
    vacancy_plus_5pts: compute({ ...x, vacancyBps: Math.min(BPS, x.vacancyBps + 500) }),
    rate_plus_2pts: compute({ ...x, rateBps: x.rateBps + 200 }),
    insurance_plus_25pct: compute({ ...x, insurance: Math.round(x.insurance * 1.25) }),
  };
  const worst = Object.entries(stress).filter(([, s]) => s.dscr_bps !== null).sort((a2, b2) => a2[1].dscr_bps - b2[1].dscr_bps)[0];
  if (result.cash_flow_annual_cents < 0) notApprovable.push('negative cash flow at the base case');
  if (result.dscr_bps !== null && result.dscr_bps < minDscr) notApprovable.push(`DSCR ${(result.dscr_bps / BPS).toFixed(2)} is below the ${(minDscr / BPS).toFixed(2)} minimum`);
  if (worst && worst[1].dscr_bps < BPS) notApprovable.push(`under stress (${worst[0].replace(/_/g, ' ')}) DSCR falls to ${(worst[1].dscr_bps / BPS).toFixed(2)} — debt not covered`);
  const status = notApprovable.length ? 'preliminary' : 'approvable';
  return { ...base, status, not_approvable: notApprovable, result,
    stress: Object.fromEntries(Object.entries(stress).map(([k, s]) => [k, { noi_annual_cents: s.noi_annual_cents, dscr_bps: s.dscr_bps, cash_flow_annual_cents: s.cash_flow_annual_cents }])),
    summary: status === 'approvable' ? 'Contracted income, quoted costs and lender terms. Approval still requires a person.'
      : `Preliminary: ${notApprovable.length} item${notApprovable.length === 1 ? '' : 's'} prevent approval.` };
}

module.exports = { analyzeRental, monthlyPayment, RentalInputError, ENGINE_VERSION, RENT_BASES };
