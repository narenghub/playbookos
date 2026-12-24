// ── A UNIT IS STATED OR IT IS UNKNOWN ────────────────────────────────────────
//
// The database holds g and kg. Everything that was not "kg" used to be stored as g, so 500 mg became
// 500 g and an enquiry that named no unit looked as if it had. A wrong unit is a wrong order by a factor
// of a thousand, so an unreadable one is null here and somebody asks the buyer.
'use strict';

const UNITS = new Map([...['g', 'gm', 'gram', 'grams', 'gramme', 'grammes'].map((u) => [u, ['g', 1]]),
  ...['kg', 'kgs', 'kilo', 'kilos', 'kilogram', 'kilograms'].map((u) => [u, ['kg', 1]]),
  ...['mg', 'mgs', 'milligram', 'milligrams'].map((u) => [u, ['g', 0.001]])]);

/** { quantity, unit } in g or kg. Either is null when it was not stated or cannot be read. */
function statedQuantity(quantity, unit) {
  const n = typeof quantity === 'number' || typeof quantity === 'string' ? Number(quantity) : NaN;
  const hit = UNITS.get(String(unit == null ? '' : unit).trim().toLowerCase()) || null;
  const q = Number.isFinite(n) && n > 0 && String(quantity).trim() !== '' ? n : null;
  return { quantity: q === null ? null : hit ? Number((q * hit[1]).toPrecision(12)) : q, unit: hit ? hit[0] : null };
}
/** Kilograms, or null when the quantity or its unit is not known. */
function inKg(quantity, unit) {
  const s = statedQuantity(quantity, unit);
  return s.quantity === null || s.unit === null ? null : s.unit === 'kg' ? s.quantity : s.quantity / 1000;
}
module.exports = { statedQuantity, inKg };
