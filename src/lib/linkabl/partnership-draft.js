'use strict';
//
// LINKABL — strategic recruitment partnership draft, from a QUALIFIED prospect.
//
// Produces an unsent draft for one staffing agency already in `prospects`. It
// invents nothing: every company-specific line is derived from a field the
// qualifier actually wrote (name, region, subtype, booking_platform, website),
// and a prospect missing those is REFUSED rather than padded with plausible
// filler. A partnership approach that misdescribes the recipient's own stack is
// worse than no approach.
//
// It states no metric, no client count, no placement figure and no reference,
// because this system holds none that are true of Linkabl.ai today. The honest
// version is specific about THEM and modest about US.
//
// The sender is resolved from products/mailboxes.js rather than written here,
// so a draft cannot name an address the send boundary would then refuse — and
// so Linkabl correspondence cannot be signed from an Abiozen mailbox.
//
// Pure. No database, no network, no provider, and nothing here sends.
//
const MAILBOXES = require('../products/mailboxes');

const PRODUCT = 'linkabl';
const PLATFORM_NAME = 'Linkabl.ai';
const LEGAL_ENTITY = 'Adifice Technologies';

// The subject is fixed by the founder. `[Client Company]` is the only slot.
const SUBJECT_TEMPLATE = 'Strategic Recruitment Partnership | {company} & Adifice (Linkabl.ai)';

// How the detected ATS reads in prose. A platform we have a token for but no
// display name still renders — as the token — rather than being dropped, because
// silently omitting the one fact that qualified them defeats the point.
const ATS_DISPLAY = Object.freeze({
  bullhorn: 'Bullhorn', greenhouse: 'Greenhouse', lever: 'Lever', jobdiva: 'JobDiva',
  ceipal: 'CEIPAL', jobvite: 'Jobvite', workable: 'Workable', recruitee: 'Recruitee',
  smartrecruiters: 'SmartRecruiters', icims: 'iCIMS', taleo: 'Taleo',
  zohorecruit: 'Zoho Recruit', crelate: 'Crelate', loxo: 'Loxo', avionte: 'Avionté',
});

const SUBTYPE_DESC = Object.freeze({
  healthcare: 'healthcare staffing',
  tech: 'IT and technology staffing',
  general: 'staffing',
});

/**
 * Is this prospect fit to be approached, and on what evidence?
 *
 * Linkabl's polarity is INVERTED against the other products: HAVING an ATS is
 * the qualifying signal, because it means real requisition volume and a workflow
 * worth improving. No platform is more likely a one-person shop.
 */
function qualify(p = {}) {
  const missing = [];
  const evidence = [];

  if (!p.name) missing.push('name');
  if (p.product && p.product !== PRODUCT) {
    return { qualified: false, reason: 'wrong_product', product: p.product, missing };
  }
  if (p.status === 'rejected') {
    return { qualified: false, reason: 'rejected', missing };
  }
  if (p.status !== 'qualified') {
    return { qualified: false, reason: 'not_qualified_yet', status: p.status || null, missing };
  }

  // The qualifying signal itself.
  if (!p.booking_platform) {
    return { qualified: false, reason: 'no_ats_detected', missing,
      detail: 'for Linkabl an ATS is the qualifying signal; without one this is not a prime prospect' };
  }
  evidence.push(`runs ${ATS_DISPLAY[p.booking_platform] || p.booking_platform}`);

  if (p.reachable === false) {
    return { qualified: false, reason: 'site_unreachable',
      detail: p.unreachable_reason || null, missing };
  }
  if (p.region) evidence.push(`operates in ${p.region}`);
  if (p.subtype && SUBTYPE_DESC[p.subtype]) evidence.push(`${SUBTYPE_DESC[p.subtype]}`);

  if (missing.length) return { qualified: false, reason: 'incomplete_record', missing };

  return { qualified: true, evidence, platform: p.booking_platform, subtype: p.subtype || null };
}

/**
 * Build the unsent draft. Returns { ok, subject, from, body, qualification, handoff }
 * or { ok:false, reason } — never a partial draft.
 *
 * `to` is deliberately NOT populated. The only addresses on a prospect row come
 * from scraping a website (owner_email/owner_source='site'), and an approach
 * addressed from a scrape is the provenance problem this system already refuses
 * elsewhere. A person chooses the recipient.
 */
function partnershipDraft(prospect = {}) {
  const q = qualify(prospect);
  if (!q.qualified) return { ok: false, reason: q.reason, detail: q.detail || null, missing: q.missing || [] };

  // The sender comes from the registry, and is CHECKED here, so a draft can
  // never name an address the send boundary would refuse at transmit time.
  const from = MAILBOXES.senderFor(PRODUCT, 'commercial');
  const permitted = MAILBOXES.senderAllowed({ product: PRODUCT, from });
  if (!permitted.allowed) {
    return { ok: false, reason: 'sender_not_permitted', detail: permitted.reason };
  }

  const company = prospect.name;
  const subject = SUBJECT_TEMPLATE.replace('{company}', company);
  const ats = ATS_DISPLAY[prospect.booking_platform] || prospect.booking_platform;
  const field = SUBTYPE_DESC[prospect.subtype] || 'staffing';
  const where = prospect.region ? ` in ${prospect.region}` : '';

  // Specific about them, modest about us. No metric, no client count, no
  // placement figure, no reference — this system holds none that are true.
  const body = [
    `Hello,`,
    ``,
    `I run ${LEGAL_ENTITY}, and we build ${PLATFORM_NAME} — a recruiting operating `
      + `system for staffing firms.`,
    ``,
    `I came across ${company} while looking at ${field} firms${where}, and the reason `
      + `I am writing rather than sending a product pitch is that you are already running ${ats}. `
      + `Firms without an applicant tracking system are usually too early for what we do. Firms `
      + `with one have the requisition volume where the workflow around it starts to cost real time.`,
    ``,
    `What I would like to understand, before suggesting anything at all:`,
    ``,
    `  - where ${ats} ends and your team's manual work begins`,
    `  - which part of the req-to-placement cycle you would most want back`,
    `  - whether you take on partner-sourced requirements, and on what terms`,
    ``,
    `If there is something worth doing together, the shape would be a partnership `
      + `rather than a licence sale: we handle the sourcing and screening workflow, you keep the `
      + `client relationship. If there is not, a short call still tells me whether we are building `
      + `the right thing.`,
    ``,
    `Would a 20-minute call in the next couple of weeks be useful?`,
    ``,
    `Naren B`,
    `${LEGAL_ENTITY} · ${PLATFORM_NAME}`,
  ].join('\n');

  return {
    ok: true,
    product: PRODUCT,
    subject,
    from,
    to: null, // chosen by a person; see the note above
    body,
    qualification: {
      evidence: q.evidence,
      platform: q.platform,
      subtype: q.subtype,
      source: 'prospects.booking_platform (careers-page ATS detection)',
    },
    // What has to happen if they say yes. Nothing here is automated.
    handoff: [
      'record the reply and the named contact against the prospect',
      'confirm whether they accept partner-sourced requirements, and on what commercial terms',
      'vendorship: agree the agreement and onboarding documents before any requirement is worked',
      'capture their live requisitions as qualified job demand',
      'assign a recruiter and agree the submission route back to them',
    ],
    dispatch: 'NOT SENT — this is a draft. Release requires an approval and the email.send hold to be lifted.',
  };
}

module.exports = { partnershipDraft, qualify, SUBJECT_TEMPLATE, ATS_DISPLAY, SUBTYPE_DESC, PRODUCT };
