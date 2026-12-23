'use strict';
// ── NIH RePORTER — FUNDED RESEARCH, NOT FUNDING OPPORTUNITIES ───────────────
//
// Grants.gov answers "what does an agency intend to fund". This answers "which institution already
// holds the money". For research-chemical demand that is the whole distinction: a posted
// opportunity means nobody has been awarded anything, while an award means a laboratory has a
// direct-cost line and will buy reagents against it.
//
// Phase 1 scope, authorized 2026-12-22: funded project ingestion, institution-level intelligence,
// award information, dates, scientific classification, provenance. Molecule inference is DEFERRED.
//
// ── WHAT THIS MODULE DELIBERATELY DOES NOT CARRY ───────────────────────────
//
// NO PRINCIPAL INVESTIGATOR, AT ALL — not the name, not the NIH profile id, not an address.
//
// The API returns them and we decline to ingest them. Two reasons, and the second is the one that
// decides it:
//
//   · Phase 1 is institution-level by design. A buyer wants to know which laboratory is funded for
//     what, not whom to email, so the field earns nothing.
//   · NIH states that it will not give, sell or otherwise transfer PI email addresses to anyone to
//     start or enable commercial electronic messages, and does not publish them in bulk. A product
//     built on PI identity would run against NIH's own stated posture even where copyright permits
//     it. Not ingesting is a stronger guarantee than ingesting and filtering, because a filter is
//     one forgotten projection away from failing.
//
// ── WHY THE ABSTRACT IS STORED BUT FLAGGED ─────────────────────────────────
//
// 17 U.S.C. § 105 removes copyright from works OF the US government — works authored by federal
// employees in the course of their duties. An NIH-published record is not automatically such a
// work: the award facts are NIH's own administrative data, but **a project abstract is written by
// the applicant institution's investigator**, not by NIH. Publishing it does not make NIH its
// author.
//
// So the fields are not one rights class, and this module says which is which rather than treating
// "NIH published it" as settling the question:
//
//   FEDERAL_ADMINISTRATIVE  award amounts, dates, identifiers, activity code, agency, organization
//                           — NIH's own administrative record of its own funding decision
//   NIH_DERIVED             the project `terms`, which NIH generates by mining the application text
//   THIRD_PARTY_AUTHORED    the abstract, authored by the grantee
//
// The abstract is ingested because classification needs it. It is marked
// `abstract_rights: 'unestablished'` and MUST NOT reach a customer deliverable until the rights are
// established — founder requirement 4, 2026-12-22.

const API_BASE = 'https://api.reporter.nih.gov/v2';
const SOURCE_KEY = 'nih_reporter';

/** Rights classification for the fields this module emits. Exported so a projection can consult it. */
const FIELD_RIGHTS = Object.freeze({
  FEDERAL_ADMINISTRATIVE: 'federal_administrative',
  NIH_DERIVED: 'nih_derived',
  THIRD_PARTY_AUTHORED: 'third_party_authored',
});

/**
 * What a row of this feed IS, stated on the row.
 *
 * Founder requirement 7: funded research activity must never be represented as confirmed chemical
 * procurement. A grant is evidence that a laboratory has money and a stated scientific direction.
 * It is not a purchase order, and no downstream reader should have to infer that distinction from
 * context — so the row carries it as a value.
 */
const SIGNAL_TYPE = 'funded_research_activity';

/** NIH dates arrive as ISO-ish strings or null. Anything unparseable becomes null, never today. */
function parseNihDate(v) {
  if (v == null || v === '') return null;
  const s = String(v).trim();
  if (!s) return null;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

/** Award amounts arrive as numbers or numeric strings. A non-numeric value is unknown, not zero. */
function parseAward(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/[$,]/g, '').trim());
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

/**
 * Build the POST body for /v2/projects/search.
 *
 * BOUNDED BY DEFAULT. Founder requirement 6 asks for a bounded cohort relevant to research
 * chemicals, reagents and custom synthesis — so `terms` is required and there is no "fetch
 * everything" path. An unbounded harvest of a $40B portfolio is the large-dataset collection the
 * directive explicitly said is not the objective.
 */
function buildSearchRequest({
  terms, fiscalYears = null, limit = 25, offset = 0, includeAbstract = true,
} = {}) {
  const list = Array.isArray(terms) ? terms.map((t) => String(t).trim()).filter(Boolean) : [];
  if (!list.length) {
    throw new Error('buildSearchRequest: terms are required — this feed is harvested as a bounded '
      + 'cohort, never as the whole portfolio');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw new Error(`buildSearchRequest: limit must be 1..500, got ${limit}`);
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new Error(`buildSearchRequest: offset must be >= 0, got ${offset}`);
  }
  const criteria = {
    advanced_text_search: {
      operator: 'or',
      search_field: 'projecttitle,terms,abstracttext',
      search_text: list.join(' '),
    },
  };
  if (Array.isArray(fiscalYears) && fiscalYears.length) {
    criteria.fiscal_years = fiscalYears.map((y) => Number(y)).filter(Number.isInteger);
  }
  return {
    criteria,
    include_fields: [
      'ProjectNum', 'CoreProjectNum', 'ApplId', 'ProjectTitle', 'FiscalYear',
      'AwardAmount', 'DirectCostAmt', 'IndirectCostAmt', 'ActivityCode',
      'ProjectStartDate', 'ProjectEndDate', 'AwardNoticeDate',
      'Organization', 'AgencyIcAdmin', 'Terms', 'ProjectDetailUrl',
      ...(includeAbstract ? ['AbstractText'] : []),
      // PrincipalInvestigators and ContactPiName are deliberately NOT requested. See the header.
    ],
    offset,
    limit,
    sort_field: 'award_notice_date',
    sort_order: 'desc',
  };
}

/**
 * Normalise one project record.
 *
 * Tenant-scoped like every other connector row: `companyId` is required, because a row with no
 * company cannot be isolated and company isolation is the control these datasets rest on.
 */
function normalizeProject(project, { companyId, sourceKey = SOURCE_KEY, retrievedAt = null } = {}) {
  if (!project || typeof project !== 'object') {
    throw new Error('normalizeProject: project must be an object');
  }
  if (!companyId) {
    throw new Error('normalizeProject: companyId is required — these rows are tenant-scoped');
  }

  const projectNum = project.project_num == null ? null : String(project.project_num).trim();
  if (!projectNum) {
    return { skip: true, reason: 'missing project_num — no natural key, cannot dedupe' };
  }

  const org = project.organization && typeof project.organization === 'object'
    ? project.organization : {};
  const ic = project.agency_ic_admin && typeof project.agency_ic_admin === 'object'
    ? project.agency_ic_admin : {};

  // Terms arrive as a semicolon-delimited string in some responses and an array in others.
  const rawTerms = project.terms;
  const terms = Array.isArray(rawTerms)
    ? rawTerms.map((t) => String(t).trim()).filter(Boolean)
    : String(rawTerms || '').split(';').map((t) => t.trim()).filter(Boolean);

  const abstract = project.abstract_text == null ? null : String(project.abstract_text).trim();

  return {
    skip: false,
    companyId,
    sourceKey,
    signalType: SIGNAL_TYPE,

    // ── Federal administrative facts ──
    projectNum,
    coreProjectNum: project.core_project_num ? String(project.core_project_num).trim() : null,
    applId: project.appl_id == null ? null : String(project.appl_id).trim(),
    title: project.project_title ? String(project.project_title).trim() : null,
    fiscalYear: Number.isInteger(project.fiscal_year) ? project.fiscal_year : null,
    awardAmount: parseAward(project.award_amount),
    directCost: parseAward(project.direct_cost_amt),
    indirectCost: parseAward(project.indirect_cost_amt),
    activityCode: project.activity_code ? String(project.activity_code).trim() : null,
    agencyIc: ic.abbreviation ? String(ic.abbreviation).trim() : null,
    agencyIcName: ic.name ? String(ic.name).trim() : null,
    projectStartDate: parseNihDate(project.project_start_date),
    projectEndDate: parseNihDate(project.project_end_date),
    awardNoticeDate: parseNihDate(project.award_notice_date),

    // ── Institution: the buyer, and the level this offering sells at ──
    orgName: org.org_name ? String(org.org_name).trim() : null,
    orgCity: org.org_city ? String(org.org_city).trim() : null,
    orgState: org.org_state ? String(org.org_state).trim() : null,
    orgCountry: org.org_country ? String(org.org_country).trim() : null,
    orgDeptType: org.dept_type ? String(org.dept_type).trim() : null,

    // ── NIH-derived scientific classification ──
    terms,

    // ── Third-party authored, stored for classification, NOT for redistribution ──
    abstractText: abstract || null,
    abstractRights: 'unestablished',

    // ── Provenance: requirement 3 ──
    sourceUrl: project.project_detail_url
      ? String(project.project_detail_url).trim()
      : `https://reporter.nih.gov/project-details/${encodeURIComponent(projectNum)}`,
    retrievedAt: retrievedAt || new Date().toISOString(),
    fieldRights: {
      award: FIELD_RIGHTS.FEDERAL_ADMINISTRATIVE,
      identifiers: FIELD_RIGHTS.FEDERAL_ADMINISTRATIVE,
      dates: FIELD_RIGHTS.FEDERAL_ADMINISTRATIVE,
      organization: FIELD_RIGHTS.FEDERAL_ADMINISTRATIVE,
      terms: FIELD_RIGHTS.NIH_DERIVED,
      abstract: FIELD_RIGHTS.THIRD_PARTY_AUTHORED,
    },

    rawJson: project,
  };
}

/**
 * The fields a CUSTOMER-FACING projection may carry.
 *
 * Stated here, beside the normaliser, rather than left to each consumer to remember. `abstractText`
 * is absent because its rights are unestablished; there is no PI field to omit because none is
 * ingested.
 */
const CUSTOMER_SAFE_FIELDS = Object.freeze([
  'projectNum', 'coreProjectNum', 'title', 'fiscalYear',
  'awardAmount', 'directCost', 'indirectCost', 'activityCode',
  'agencyIc', 'projectStartDate', 'projectEndDate', 'awardNoticeDate',
  'orgName', 'orgCity', 'orgState', 'orgCountry', 'orgDeptType',
  'terms', 'sourceUrl', 'retrievedAt', 'signalType',
]);

/** Project a normalised row down to what may leave the building. Never throws on an extra field. */
function toCustomerSafe(row) {
  if (!row || typeof row !== 'object') throw new Error('toCustomerSafe: row must be an object');
  const out = {};
  for (const f of CUSTOMER_SAFE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(row, f)) out[f] = row[f];
  }
  return out;
}

async function post(path, body, { fetchImpl = fetch, timeoutMs = 45000 } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${API_BASE}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      signal: ctl.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
    if (!res.ok) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}`, body: json };
    }
    if (!json) return { ok: false, status: res.status, error: 'response was not JSON' };
    return { ok: true, status: res.status, body: json };
  } catch (e) {
    return { ok: false, status: 0, error: String((e && e.message) || e) };
  } finally {
    clearTimeout(timer);
  }
}

/** One page of the search. Never throws; a failure is reported as data. */
async function fetchProjects(request, opts = {}) {
  return post('/projects/search', request, opts);
}

module.exports = {
  API_BASE,
  SOURCE_KEY,
  SIGNAL_TYPE,
  FIELD_RIGHTS,
  CUSTOMER_SAFE_FIELDS,
  parseNihDate,
  parseAward,
  buildSearchRequest,
  normalizeProject,
  toCustomerSafe,
  fetchProjects,
};
