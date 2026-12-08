'use strict';
// ── PRELIMINARY RENOVATION ESTIMATING (Founder Directive 006 §9) ───────────────
//
// A scope is a list of categories, each with a STATUS that a person sets from evidence:
//   'to_inspect'  nothing known yet — the default for every category. Age and foreclosure status are
//                 NEVER used to infer a defect (§9), so nothing moves out of 'to_inspect' by itself.
//   'in_scope'    work is needed, with a quantity and unit; priced from a cost book or a quote.
//   'not_needed'  inspected and not needed.
//
// Two bases, never mixed silently:
//   'screening'   unit costs from the company's cost book (company assumptions, labelled as such).
//   'inspected'   every in-scope line carries a contractor quote reference.
// The estimate is 'incomplete' while any category is still 'to_inspect' — its total is a FLOOR, not a cost.

const ENGINE_VERSION = 'renovation.2026-12-07';
const CATEGORIES = Object.freeze(['roofing', 'foundation_structure', 'electrical', 'plumbing', 'hvac', 'kitchen', 'bathrooms',
  'flooring', 'painting', 'windows_doors', 'permits', 'other']);
const STATUSES = ['to_inspect', 'in_scope', 'not_needed'];
const BASES = ['screening', 'inspected'];
const FORBIDDEN = /^(year_built|age|building_age|property_age|foreclosure_status|auction_date|days_to_sale|vacant|vacancy_status|distress)$/i;

class RenovationInputError extends TypeError {}

function blankScope() { return CATEGORIES.map((category) => ({ category, status: 'to_inspect' })); }

/**
 * @param {object} x { basis, items: [{category, status, quantity, unit, unit_cost_cents, labor_cents, materials_cents, quote_ref, note}],
 *                     contingency_bps, cost_book_ref }
 */
function estimateRenovation(x) {
  for (const k of Object.keys(x || {})) if (FORBIDDEN.test(k)) throw new RenovationInputError(`"${k}" is not a renovation input — defects are found by inspection, not inferred`);
  const { basis, items = [], contingency_bps: cbps, cost_book_ref: book } = x || {};
  if (!BASES.includes(basis)) throw new RenovationInputError(`basis must be one of ${BASES.join(', ')}`);
  const seen = new Set(); const lines = []; const problems = [];
  for (const it of items) {
    for (const k of Object.keys(it)) if (FORBIDDEN.test(k)) throw new RenovationInputError(`"${k}" is not a renovation input`);
    if (!CATEGORIES.includes(it.category)) throw new RenovationInputError(`unknown category ${it.category}`);
    if (seen.has(it.category)) throw new RenovationInputError(`category ${it.category} listed twice`);
    seen.add(it.category);
    if (!STATUSES.includes(it.status)) throw new RenovationInputError(`${it.category}: status must be one of ${STATUSES.join(', ')}`);
    const line = { category: it.category, status: it.status, labor_cents: 0, materials_cents: 0, total_cents: 0, note: it.note || null };
    if (it.status === 'in_scope') {
      if (basis === 'inspected' && !it.quote_ref) problems.push(`${it.category}: an inspected estimate needs the contractor quote reference`);
      const labor = Number.isSafeInteger(it.labor_cents) ? it.labor_cents : null;
      const mat = Number.isSafeInteger(it.materials_cents) ? it.materials_cents : null;
      if (labor !== null || mat !== null) { line.labor_cents = labor || 0; line.materials_cents = mat || 0; }
      else if (Number.isFinite(it.quantity) && it.quantity > 0 && Number.isSafeInteger(it.unit_cost_cents)) {
        line.materials_cents = Math.round(it.quantity * it.unit_cost_cents);   // a cost-book unit cost is installed cost
        line.quantity = it.quantity; line.unit = it.unit || null;
      } else problems.push(`${it.category}: in scope but not priced (quantity × unit cost, or labor and materials)`);
      line.total_cents = line.labor_cents + line.materials_cents;
      line.quote_ref = it.quote_ref || null;
    }
    lines.push(line);
  }
  for (const c of CATEGORIES) if (!seen.has(c)) lines.push({ category: c, status: 'to_inspect', labor_cents: 0, materials_cents: 0, total_cents: 0 });
  if (basis === 'screening' && lines.some((l) => l.status === 'in_scope') && !book) problems.push('screening prices need the cost book reference they came from');
  const subtotal = lines.reduce((s, l) => s + l.total_cents, 0);
  const contingencyBps = Number.isSafeInteger(cbps) ? cbps : 1500;
  const contingency = Math.round((subtotal * contingencyBps) / 10000);
  const pending = lines.filter((l) => l.status === 'to_inspect').map((l) => l.category);
  const status = problems.length ? 'invalid' : pending.length ? 'incomplete' : 'complete';
  return { engine_version: ENGINE_VERSION, basis, status, problems, pending_inspection: pending, lines,
    labor_cents: lines.reduce((s, l) => s + l.labor_cents, 0), materials_cents: lines.reduce((s, l) => s + l.materials_cents, 0),
    subtotal_cents: subtotal, contingency_bps: contingencyBps, contingency_cents: contingency, total_cents: subtotal + contingency,
    total_meaning: status === 'complete' ? (basis === 'inspected' ? 'quoted cost plus contingency' : 'screening estimate plus contingency')
      : 'a floor: categories still to inspect are not priced',
    reminder: 'Screening estimates are company assumptions. Only inspected contractor quotes support an approvable offer.' };
}

module.exports = { estimateRenovation, blankScope, CATEGORIES, STATUSES, BASES, RenovationInputError, ENGINE_VERSION };
