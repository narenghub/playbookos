'use strict';
// ── PRE-FORECLOSURE TIMELINE ENGINE (Founder Directive 004 §5) ────────────────
//
// Deterministic. Given what a source actually reported about a foreclosure (filing, service, judgment,
// sale date), it derives the Illinois statutory dates that follow from them and places the property in
// an acquisition-time band. Nothing here is a legal determination:
//
//   - Every derived date is labelled a STATUTORY ESTIMATE with the section it comes from. A court can
//     shorten or extend a period, a borrower can waive one, and a judgment can find the property
//     abandoned. The court record governs; the system says so on every derived date.
//   - A date is derived only from the inputs that statute uses. A missing input yields a named gap,
//     never a guess (no "typical" service delay, no assumed judgment date).
//   - The 45–180 day window is an internal operating target (Directive 004 §5), not a statutory period.
//   - Nothing here assumes an offer or a signed contract postpones or cancels a sale. It does not.
//
// Illinois Mortgage Foreclosure Law, residential real estate:
//   15-1602  reinstatement: 90 days after the mortgagor is served or submits to jurisdiction.
//   15-1603(b)(1)  redemption ends at the LATER of 7 months after service and 3 months after judgment.
//   15-1603(b)(4)  if the court finds the property abandoned: 30 days after judgment.
//   15-1603(b)(3)  may end 60 days after judgment on a value finding — flagged, never computed.
//   15-1507(c)     the notice of sale is published between 45 and 7 days before the sale.
//   The judicial sale cannot be held before the redemption period ends.

const ENGINE_VERSION = 'timeline.il.2026-12-07';
const DAY = 86400000;

const BANDS = Object.freeze([
  { key: 'no_auction_scheduled', label: 'No auction scheduled',        priority: 3 },
  { key: 'more_than_90',         label: 'More than 90 days remaining',  priority: 2 },
  { key: '45_to_90',             label: '45–90 days remaining',         priority: 1 },
  { key: 'under_45',             label: 'Under 45 days — expedited review', priority: 0 },
  { key: 'sale_passed',          label: 'Sale date has passed',         priority: 4 },
]);
const TARGET_WINDOW = Object.freeze({ min_days: 45, max_days: 180 });
const CONFIRM = 'Statutory estimate — confirm against the court record. A court can shorten or extend this period and a borrower can waive it.';

function parseDate(v, name) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new TypeError(`${name}: expected YYYY-MM-DD, got ${JSON.stringify(v)}`);
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw new TypeError(`${name}: not a calendar date: ${s}`);
  return d;
}
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => new Date(d.getTime() + n * DAY);
// Calendar months, clamped to the end of a shorter month (Jan 31 + 1 month = Feb 28/29).
function addMonths(d, n) {
  const y = d.getUTCFullYear(); const m = d.getUTCMonth() + n; const day = d.getUTCDate();
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(day, last)));
}
const daysBetween = (a, b) => Math.round((b.getTime() - a.getTime()) / DAY);

const ALLOWED = new Set(['today', 'jurisdiction', 'filed_on', 'served_on', 'lis_pendens_recorded_on',
  'judgment_on', 'abandoned_finding', 'sale_date', 'sale_status', 'residential']);

/**
 * @param {object} c
 *   today (YYYY-MM-DD, required), jurisdiction ('IL' only), filed_on, served_on,
 *   lis_pendens_recorded_on, judgment_on, abandoned_finding (true/false/undefined), sale_date,
 *   sale_status ('scheduled'|'postponed'|'cancelled'|'sold'|…), residential (true unless false)
 */
function computeTimeline(c) {
  for (const k of Object.keys(c)) if (!ALLOWED.has(k)) throw new TypeError(`timeline: unknown input "${k}"`);
  const today = parseDate(c.today, 'today');
  if (!today) throw new TypeError('timeline: today is required (the engine never reads the clock)');
  const out = { engine_version: ENGINE_VERSION, jurisdiction: c.jurisdiction || null, dates: [], gaps: [], notes: [] };
  if (c.jurisdiction !== 'IL') {
    out.gaps.push(`no timeline rules are encoded for jurisdiction ${c.jurisdiction || '(none)'}`);
    out.band = bandFor(null, today, c.sale_status);
    return finish(out, null, today);
  }
  const filed = parseDate(c.filed_on, 'filed_on');
  const served = parseDate(c.served_on, 'served_on');
  const lis = parseDate(c.lis_pendens_recorded_on, 'lis_pendens_recorded_on');
  const judgment = parseDate(c.judgment_on, 'judgment_on');
  const sale = parseDate(c.sale_date, 'sale_date');

  const order = [['filed_on', filed], ['served_on', served], ['judgment_on', judgment], ['sale_date', sale]].filter(([, d]) => d);
  for (let i = 1; i < order.length; i++) {
    if (order[i][1] < order[i - 1][1]) out.notes.push(`source dates out of order: ${order[i][0]} ${iso(order[i][1])} precedes ${order[i - 1][0]} ${iso(order[i - 1][1])} — check the record`);
  }
  const reported = (key, label, d) => d && out.dates.push({ key, label, date: iso(d), kind: 'source_reported' });
  reported('filed_on', 'Foreclosure complaint filed', filed);
  reported('lis_pendens_recorded_on', 'Lis pendens recorded', lis);
  reported('served_on', 'Borrower served', served);
  reported('judgment_on', 'Judgment of foreclosure entered', judgment);
  reported('sale_date', 'Scheduled judicial sale', sale);

  if (c.residential === false) {
    out.notes.push('not residential real estate: the residential reinstatement and redemption periods are not derived');
  } else {
    const derived = (key, label, d, basis) => out.dates.push({ key, label, date: iso(d), kind: 'statutory_estimate', basis, confirm: CONFIRM });
    if (served) derived('reinstatement_ends', 'Reinstatement period ends (estimate)', addDays(served, 90), '735 ILCS 5/15-1602');
    else out.gaps.push('service date — needed for the reinstatement and redemption periods');

    let redemption = null;
    if (judgment && c.abandoned_finding === true) {
      redemption = addDays(judgment, 30);
      derived('redemption_ends', 'Redemption period ends — abandonment finding (estimate)', redemption, '735 ILCS 5/15-1603(b)(4)');
    } else if (served && judgment) {
      const a = addMonths(served, 7); const b = addMonths(judgment, 3);
      redemption = a > b ? a : b;
      derived('redemption_ends', 'Redemption period ends (estimate)', redemption, '735 ILCS 5/15-1603(b)(1)');
      out.notes.push('the redemption period can end 60 days after judgment on a value finding (735 ILCS 5/15-1603(b)(3)); not computed');
    } else if (judgment) {
      out.gaps.push('service date — the redemption period is the later of 7 months after service and 3 months after judgment');
    } else if (served) {
      // Without a judgment the end of redemption is not known; its earliest possible date is.
      derived('redemption_ends_no_earlier_than', 'Redemption cannot end before (estimate)', addMonths(served, 7), '735 ILCS 5/15-1603(b)(1)');
      out.gaps.push('judgment date — the redemption end depends on it');
    }
    if (judgment && c.abandoned_finding === undefined) out.notes.push('whether the court found the property abandoned is unknown; that finding shortens redemption to 30 days after judgment');
    if (redemption) derived('earliest_sale', 'Earliest permitted judicial sale (estimate)', redemption, '735 ILCS 5/15-1603');
    if (sale && redemption && sale < redemption) out.notes.push(`the reported sale date ${iso(sale)} precedes the estimated end of redemption ${iso(redemption)} — the record likely holds a fact this estimate lacks (waiver, abandonment or value finding)`);
    if (sale) {
      out.dates.push({ key: 'sale_notice_window', label: 'Notice of sale published (window)', date: iso(addDays(sale, -45)), date_end: iso(addDays(sale, -7)), kind: 'statutory_estimate', basis: '735 ILCS 5/15-1507(c)', confirm: CONFIRM });
    }
  }
  if (!filed && !lis) out.gaps.push('filing or lis pendens date — the earliest documented distress event');
  out.dates.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
  out.band = bandFor(sale, today, c.sale_status);
  return finish(out, sale, today);
}

function bandFor(sale, today, status) {
  if (!sale || status === 'cancelled') return 'no_auction_scheduled';
  const d = daysBetween(today, sale);
  if (d < 0) return 'sale_passed';
  if (d < 45) return 'under_45';
  if (d <= 90) return '45_to_90';
  return 'more_than_90';
}

function finish(out, sale, today) {
  const first = out.dates.find((d) => d.kind === 'source_reported');
  out.first_documented_event = first ? { key: first.key, date: first.date } : null;
  out.days_to_sale = sale && out.band !== 'no_auction_scheduled' ? daysBetween(today, sale) : null;
  out.in_target_window = out.days_to_sale !== null
    && out.days_to_sale >= TARGET_WINDOW.min_days && out.days_to_sale <= TARGET_WINDOW.max_days;
  out.expedited_review = out.band === 'under_45';
  out.reminders = [
    'An offer or a signed purchase agreement does not postpone or cancel a scheduled sale.',
    'The 45–180 day window is an internal target, not a statutory notice period.',
  ];
  return out;
}

module.exports = { computeTimeline, addMonths, BANDS, TARGET_WINDOW, ENGINE_VERSION };
