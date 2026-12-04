// ── THREE DEADLINES, AND THEY ARE NOT THE SAME DEADLINE ─────────────────────
//
//   const T = require('./delivery-terms');
//   T.readDeliveryTerms(notice)   // what the CONTRACT requires
//   T.timeline({ responseDeadline, contractDelivery, supplierLeadDays, today })
//
// Pure and deterministic. `today` is passed in; this module has no clock.
//
// ── THE MEASURED DEFECT ─────────────────────────────────────────────────────
//
// On 2026-12-04, fulfillment-feasibility reported of SPE4A627T226M:
//
//   "7 day(s) to respond — too little to establish a supply route from a standing start"
//
// The notice says `By: 0334 DAYS ADO` — three hundred and thirty-four days after date of order.
// That is one of the most comfortable delivery windows in the whole pipeline, and the module
// described it as the reason not to bid, because it was reading the response deadline and calling
// it a lead time.
//
// The direction of the error matters: this one HIDES feasible work. The classification defect
// next door surfaces infeasible work. A pipeline with both is wrong in both directions at once,
// and the two together are why a board of UNKNOWNs is not a ranking.
//
// ── THE THREE CONCEPTS, NAMED SO THEY CANNOT BE CONFLATED ───────────────────
//
//   RESPONSE DEADLINE      when the quote is due to the Government. A date.
//                          Ours to meet with paperwork.
//
//   CONTRACT DELIVERY      how long we have to DELIVER once awarded. A duration, counted from an
//                          event — award, order, or receipt of order — not a date, because the
//                          award date is unknown when the quote is written.
//
//   SUPPLIER LEAD TIME     how long OUR supplier needs. A duration, from our purchase order.
//                          Evidence, not a term of the solicitation.
//
// Feasibility is the comparison `supplierLeadTime <= contractDelivery`, and it has nothing to do
// with the response deadline. The response deadline governs whether we can bid at all; it does not
// govern whether we could deliver if we won. A 3-day response window on a 334-day delivery is a
// paperwork sprint, not a supply-chain problem.
//
// ── "ADO" AND WHY IT IS COUNTED FROM AN EVENT ───────────────────────────────
//
// DLA writes `By: 0334 DAYS ADO` — After Date of Order. SF-1449 solicitations write
// "14 Work Days / From date of lead time event to delivery". Both are durations from an event
// whose date does not exist yet. Converting either into a calendar date at quote time requires
// inventing an award date, so this module does not: it returns `{ days, basis, countedFrom }` and
// lets the caller say what it does not know.
//
// Work days are kept distinct from calendar days rather than multiplied by 5/7. 14 work days is
// about 20 calendar days, but which 20 depends on the award date and the federal holiday calendar,
// and a number produced by multiplying is a number nobody can check.

'use strict';

const COUNTED_FROM = Object.freeze(['award', 'order', 'lead_time_event', 'unspecified']);
const DAY_KINDS = Object.freeze(['calendar', 'work']);

// `0334 DAYS ADO`, `30 DAYS ADO`. The leading zeros are DLA's fixed-width field.
const ADO = /\b(\d{1,4})\s*DAYS?\s+ADO\b/i;

// `14 Work Days`, `30 calendar days`, `within 45 days`
const WORK_DAYS = /\b(\d{1,4})\s*(?:work(?:ing)?)\s*days?\b/i;
const CALENDAR_DAYS = /\b(?:within\s+)?(\d{1,4})\s*calendar\s*days?\b/i;
const BARE_DAYS_AFTER =
  /\b(\d{1,4})\s*days?\s+(?:after|from)\s+(?:the\s+)?(date\s+of\s+)?(award|order|receipt\s+of\s+order|contract\s+award)\b/i;
// `delivery within 30 days`, `deliver in 45 days` — an event is implied but not named.
const DELIVERY_WITHIN = /\bdeliver(?:y|ed)?\s+(?:with)?in\s+(\d{1,4})\s*(business\s+|work(?:ing)?\s+)?days?\b/i;

// "From date of lead time event to delivery" — SF-1449's own phrasing, which names the event
// without dating it.
const LEAD_TIME_EVENT = /from\s+date\s+of\s+lead\s+time\s+event\s+to\s+delivery/i;

/**
 * Read the CONTRACT's delivery requirement out of a notice.
 *
 * Returns null when the notice does not state one — which is the common case and must not be
 * confused with "delivery is immediate". A caller that treats null as urgent has reinvented the
 * defect this file exists for.
 *
 * @param {{title?:string, description?:string}} notice
 * @returns {{days:number, dayKind:string, countedFrom:string, basis:string}|null}
 */
function readDeliveryTerms(notice) {
  const hay = `${(notice && notice.title) || ''}\n${(notice && notice.description) || ''}`;
  if (!hay.trim()) return null;

  const ado = hay.match(ADO);
  if (ado) {
    return {
      days: Number(ado[1]),
      dayKind: 'calendar',
      countedFrom: 'order',
      basis: `notice states "${ado[0].trim()}" — After Date of Order`,
    };
  }

  const after = hay.match(BARE_DAYS_AFTER);
  if (after) {
    const ev = /order/i.test(after[3]) ? 'order' : 'award';
    return {
      days: Number(after[1]),
      dayKind: 'calendar',
      countedFrom: ev,
      basis: `notice states "${after[0].trim()}"`,
    };
  }

  const work = hay.match(WORK_DAYS);
  if (work) {
    return {
      days: Number(work[1]),
      dayKind: 'work',
      countedFrom: LEAD_TIME_EVENT.test(hay) ? 'lead_time_event' : 'award',
      basis: `notice states "${work[0].trim()}"`
        + (LEAD_TIME_EVENT.test(hay) ? ', from date of lead time event to delivery' : ''),
    };
  }

  const cal = hay.match(CALENDAR_DAYS);
  if (cal) {
    return {
      days: Number(cal[1]), dayKind: 'calendar', countedFrom: 'unspecified',
      basis: `notice states "${cal[0].trim()}"`,
    };
  }

  const within = hay.match(DELIVERY_WITHIN);
  if (within) {
    return {
      days: Number(within[1]),
      dayKind: /work|business/i.test(within[2] || '') ? 'work' : 'calendar',
      countedFrom: 'unspecified',
      basis: `notice states "${within[0].trim()}"`,
    };
  }

  return null;
}

/** Days between two ISO days, or null. Deliberately not exported as a date utility. */
function daysBetween(fromIso, toIso) {
  if (!fromIso || !toIso) return null;
  const a = Date.parse(`${String(fromIso).slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${String(toIso).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.round((b - a) / 864e5);
}

/**
 * Hold the three durations apart and say what each one does or does not establish.
 *
 * The verdict is about DELIVERY ONLY. Whether there is time to prepare a quote is a separate
 * question with a separate answer, returned alongside and never merged into it.
 *
 * @param {object} p
 * @param {string} [p.responseDeadline]   ISO date the quote is due
 * @param {object} [p.contractDelivery]   readDeliveryTerms() result
 * @param {number} [p.supplierLeadDays]   our supplier's quoted lead time, in calendar days
 * @param {string} p.today                ISO day
 */
function timeline({ responseDeadline, contractDelivery = null, supplierLeadDays = null, today }) {
  const daysToRespond = responseDeadline ? daysBetween(today, responseDeadline) : null;

  const out = {
    response: {
      deadline: responseDeadline || null,
      daysRemaining: daysToRespond,
      // A separate verdict, about paperwork. It is NOT a feasibility verdict.
      status: daysToRespond === null ? 'unknown'
        : daysToRespond < 0 ? 'closed'
          : daysToRespond <= 2 ? 'very_tight' : 'open',
    },
    delivery: {
      required: contractDelivery,
      supplierLeadDays,
      status: 'unknown',
      because: '',
    },
    // Kept explicit so no caller can read one as the other by accident.
    conflated: false,
  };

  if (!contractDelivery) {
    out.delivery.status = 'unknown';
    out.delivery.because = 'the notice states no delivery requirement, so there is nothing to '
      + 'compare a lead time against. This is NOT urgency — an unstated delivery window is unread, '
      + 'not immediate';
    return out;
  }

  if (supplierLeadDays === null || supplierLeadDays === undefined) {
    out.delivery.status = 'unknown';
    out.delivery.because = `the contract allows ${contractDelivery.days} ${contractDelivery.dayKind} `
      + `day(s) from ${contractDelivery.countedFrom}, but no supplier lead time is on record — `
      + 'one side of the comparison does not exist';
    return out;
  }

  // Work days are compared conservatively: a work-day allowance is at least as many calendar days,
  // so comparing a calendar lead time against the work-day COUNT understates our room rather than
  // overstating it. Understating is the safe direction at a bid boundary.
  const allowance = contractDelivery.days;
  if (supplierLeadDays <= allowance) {
    out.delivery.status = 'ok';
    out.delivery.because = `supplier lead time ${supplierLeadDays} calendar day(s) fits inside the `
      + `contract's ${allowance} ${contractDelivery.dayKind} day(s) from ${contractDelivery.countedFrom}`
      + (contractDelivery.dayKind === 'work' ? ' (compared against the work-day count, which understates our room)' : '');
  } else {
    out.delivery.status = 'blocked';
    out.delivery.because = `supplier lead time ${supplierLeadDays} calendar day(s) exceeds the `
      + `contract's ${allowance} ${contractDelivery.dayKind} day(s) from ${contractDelivery.countedFrom}`;
  }
  return out;
}

module.exports = {
  COUNTED_FROM, DAY_KINDS,
  ADO, WORK_DAYS, BARE_DAYS_AFTER,
  readDeliveryTerms, daysBetween, timeline,
};
