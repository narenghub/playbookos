'use strict';

// ══ THE RETRIEVAL LAYER THE TASK REGISTRY ALREADY CLAIMED ═══════════════════
//
// `task-types.js` has said since 2026-11-26 that the four read-only capabilities get their input
// from "operational-facts.js, scoped-operations.js and supplier-evidence.js". Only the third ever
// existed. The other two were described in a comment and never written, and on 2026-12-19 that cost
// a production acceptance run:
//
//   worker-cycle.js:127      payload: { objectiveId, day }
//   business-read-only.js:61 if (!Array.isArray(payload.facts)) throw
//
// The handlers are PURE FORMATTERS of facts somebody else measured — correctly so — and nothing
// measured them. So the autonomous cycle enqueued `report.operational_status` with an objective id
// where the handler required facts, the handler threw on its first guard, and it had done so for
// every cycle-initiated task ever queued. It stayed invisible because no worker was connected to
// production: the tasks expired unclaimed instead of failing. The first machine to claim one failed
// it twice in four minutes.
//
// This module is the missing half. It measures, it does not format; the handler formats, it does
// not measure. Neither invents.
//
// ── THE RULE THAT SHAPES EVERY MEASUREMENT HERE ─────────────────────────────
//
// `business-read-only.js` holds `UNMEASURED = {'missing','unavailable'}` and forces such a fact's
// value to NULL, with the reason in its own words: *"'0 open tasks' and 'we could not tell how many
// open tasks there are' are different sentences and only one of them is a measurement."*
//
// So every reader below is wrapped individually, and a reader that fails produces a fact with
// status `unavailable` carrying the error — never a zero, never an omission. A gatherer that
// dropped a failed measurement would report a smaller, cleaner, wrong world; one that substituted 0
// would report a false one. Both are worse than saying so.
//
// Read-only throughout. No INSERT, no UPDATE, no DELETE in this file.

const SCOPE = require('./scope');
const WORKER_LEASES = require('../worker/leases');
const { businessToday } = require('../agent-core');

// The handler's own ceiling (business-read-only.js:37). Kept here so the builder can refuse to
// exceed it rather than hand over a payload the handler will reject on arrival.
const MAX_PAYLOAD_BYTES = 512 * 1024;

const MEASURED = 'measured';
const UNAVAILABLE = 'unavailable';   // one of the handler's UNMEASURED statuses

function ctxFor(companyId) {
  if (!companyId) throw new Error('operational facts require a companyId');
  return Object.freeze({ companyId });
}

/**
 * Run one measurement. A thrown reader becomes an `unavailable` fact, never a zero and never a
 * silently dropped row.
 */
async function measure(kind, key, fn) {
  try {
    const { value, detail = null } = await fn();
    return { kind, key, status: MEASURED, value, detail };
  } catch (e) {
    return {
      kind,
      key,
      status: UNAVAILABLE,
      value: null,
      detail: `could not be measured: ${String(e && e.message).slice(0, 300)}`,
    };
  }
}

/**
 * Company-scoped operational facts for a named day.
 *
 * Every figure comes from a table this company owns rows in. Nothing is estimated, defaulted or
 * carried over from another company.
 */
async function gatherOperationalFacts({ companyId } = {}, { asOf = null } = {}, deps = {}) {
  const ctx = ctxFor(companyId);
  const query = deps.query || require('../db').query;
  const day = asOf || businessToday();

  const facts = await Promise.all([
    measure('worker_tasks', 'by_state', async () => {
      const counts = await WORKER_LEASES.taskStateCounts({ companyId }, { query });
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      return { value: total, detail: JSON.stringify(counts) };
    }),

    measure('worker_queue', 'pending_by_type', async () => {
      const pending = await WORKER_LEASES.pendingTaskTypes({ companyId }, { query });
      return {
        value: pending.reduce((a, r) => a + r.n, 0),
        detail: pending.length
          ? pending.map((r) => `${r.task_type}=${r.n}`).join(', ')
          : 'nothing queued',
      };
    }),

    // The fact that would have made 2026-12-19 self-evident from the report itself.
    measure('worker_tasks', 'failing_task_types', async () => {
      const rows = await WORKER_LEASES.recentTaskOutcomes({ companyId }, { limit: 50 }, { query });
      const failed = rows.filter((r) => r.result_status === 'FAILED');
      const byType = [...new Set(failed.map((r) => r.task_type))].sort();
      return {
        value: byType.length,
        detail: byType.length
          ? byType.map((t) => {
            const worst = failed.find((r) => r.task_type === t);
            return `${t}: ${worst.failure_code || 'failed'} — ${worst.failure_error || 'no reason recorded'}`;
          }).join(' | ')
          : 'no failures in the last 50 outcomes',
      };
    }),

    measure('objectives', 'active', async () => {
      const actives = await SCOPE.activeObjectivesForCompany({ companyId }, { query });
      return {
        value: actives.length,
        detail: actives.map((o) => `${o.id} (${o.autonomy_tier})`).join(', ') || 'none active',
      };
    }),

    measure('workforce', 'active_members', async () => {
      const people = await SCOPE.listWorkforce(ctx, {}, { query });
      return { value: people.length, detail: people.length ? null : 'no workforce directory entries' };
    }),

    measure('assignments', 'open', async () => {
      const open = await SCOPE.workloadByUser(ctx, { query });
      let total = 0;
      for (const n of open.values()) total += n;
      return { value: total, detail: `${open.size} person(s) holding open items` };
    }),
  ]);

  return { as_of: day, facts };
}

/**
 * Employees and their assignment rows, for `report.employee_task_status`.
 *
 * The handler counts `completed` against anything else, so both must be REAL. `listActiveAssignments`
 * alone would not do: it selects live rows without `completed_at`, so every task would arrive
 * statusless and the report would state "0 completed" for a company that had completed work — the
 * precise false measurement the handler's own design refuses. Completion lives on the live row
 * (`completeAssignment` sets `completed_at` and does not release), so it is read here directly.
 */
async function gatherEmployeeTaskStatus({ companyId } = {}, deps = {}) {
  const ctx = ctxFor(companyId);
  const query = deps.query || require('../db').query;

  // Both reads go through the scoped accessor. Kernel tables are reached only through scope.js —
  // `check-scope-discipline` enforces that, and it caught this file reaching office_assignments in
  // raw SQL on its first run. The rule is what keeps company scoping in one reviewable place rather
  // than re-derived, slightly differently, in every module that wants a count.
  const people = await SCOPE.listWorkforce(ctx, {}, { query });
  const rows = await SCOPE.assignmentStatusRows(ctx, { query });

  return {
    employees: people.map((p) => ({
      id: p.user_id,
      name: p.display_name || null,
      role: p.responsibilities || null,
    })),
    tasks: rows.map((r) => ({ user_id: r.owner_user_id, status: r.status })),
  };
}

// ══ PROCUREMENT: RANK THE SUPPLIERS ON AN OPEN RFQ ══════════════════════════
//
// The first capability here that is business work rather than reporting: it orders the suppliers on
// a live RFQ by recorded evidence, which is a step toward a purchase order. `analysis.procurement`
// has had a handler since 2026-11-26 and no retriever, exactly like the two reports did.
//
// ── IT IS RESTRICTED TO ONE COMPANY, AND THAT IS NOT A CONVENIENCE ──────────
//
// `rfq_requests`, `suppliers`, `supplier_outreach_log`, `dmf_holders` and `rfq_responses` carry NO
// company_id. The whole procurement domain predates the multi-company model and is single-tenant.
// So a payload built from it belongs to the one company whose data it is, and handing it to a task
// for any other company would put real supplier records, contact state and DMF evidence in front of
// whichever worker claimed it — including the restricted node, whose entire purpose is that it sees
// only fixture data.
//
// Hence `appliesTo`: this type is not selectable for a company that does not own the rows. The
// owner is resolved BY SLUG rather than by a hardcoded id, because an id differs between dev and
// production and a guard that is wrong in one of them is not a guard.
//
// The real fix is a company_id on those tables plus a backfill; until that exists this boundary is
// the honest one, and it fails closed — an unreadable owner lookup refuses rather than allows.
const PROCUREMENT_OWNER_SLUG = 'abiozen';

/**
 * The company that owns a single-tenant domain's rows.
 *
 * Three domains now need this and every one of them turned out the same way: procurement
 * (`rfq_requests`, `suppliers`, `dmf_holders`, …), commercial inquiries (`inquiries`) and EstateNex
 * (its property table) carry NO company_id. They all predate the multi-company model, so each
 * belongs to the single company that operates it, and a capability built on them may be offered to
 * that company and to nobody else.
 *
 * Resolved by SLUG, not by a hardcoded id: an id differs between dev and production, and a guard
 * that is wrong in one of them is not a guard. It THROWS when the owner cannot be resolved, and
 * every caller turns that into "inapplicable" rather than "allowed".
 */
async function singleTenantOwnerId(slug, { query }) {
  const r = await query(`SELECT id FROM companies WHERE slug = $1`, [slug]);
  if (!r.rows.length) throw new Error(`no company with slug '${slug}' owns this single-tenant domain`);
  return r.rows[0].id;
}

async function procurementOwnerId({ query }) {
  return singleTenantOwnerId(PROCUREMENT_OWNER_SLUG, { query });
}

/** Refuse to assemble another company's single-tenant rows. Shared by every such builder. */
async function assertSingleTenantOwner(companyId, slug, domain, { query }) {
  const owner = await singleTenantOwnerId(slug, { query });
  if (companyId !== owner) {
    throw new Error(`the ${domain} tables carry no company_id and belong to '${slug}'`
      + `; refusing to build a payload from them for ${companyId}`);
  }
  return owner;
}

/** Which RFQ to rank: the one named, else the oldest still awaiting a supplier decision. */
const RFQ_AWAITING_DECISION = ['pending', 'sent', 'responded', 'compared'];

async function gatherProcurementCandidates({ companyId } = {}, { rfqId = null } = {}, deps = {}) {
  ctxFor(companyId);
  const query = deps.query || require('../db').query;
  const SE = deps.supplierEvidence || require('./supplier-evidence');

  const owner = await procurementOwnerId({ query });
  if (companyId !== owner) {
    throw new Error(`the procurement tables carry no company_id and belong to '${PROCUREMENT_OWNER_SLUG}'`
      + `; refusing to build a payload from them for ${companyId}`);
  }

  let rfq;
  if (rfqId) {
    rfq = (await query(SE.SQL.rfq, [rfqId])).rows[0];
    if (!rfq) throw new Error(`no RFQ ${rfqId}`);
  } else {
    const open = await query(
      `SELECT id FROM rfq_requests WHERE status = ANY($1) ORDER BY created_at ASC LIMIT 1`,
      [RFQ_AWAITING_DECISION]);
    // No open RFQ is not an error state and not an empty report: there is nothing to rank, so the
    // cycle must queue NOTHING rather than a task that ranks an empty list and looks like an answer.
    if (!open.rows.length) throw new Error('no RFQ is awaiting a supplier decision');
    rfq = (await query(SE.SQL.rfq, [open.rows[0].id])).rows[0];
  }

  const [suppliers, consumed, replies, approvals] = await Promise.all([
    query(SE.SQL.suppliers, []).then((r) => r.rows),
    query(SE.SQL.consumed, [rfq.id]).then((r) => r.rows),
    query(SE.SQL.replies, []).then((r) => r.rows),
    SE.approvalsForRfq(rfq.id, { query }).then((r) => (r && r.rows) || r || []).catch(() => []),
  ]);
  const terms = SE.dmfTerms(rfq.molecule_name);
  const dmfRows = (await query(SE.SQL.dmf, [terms.exact || [], terms.like || []])
    .catch(() => ({ rows: [] }))).rows;

  const evidence = SE.buildEvidence({ rfq, suppliers, consumed, replies, dmfRows, approvals });

  // Only suppliers that could actually be approached. One already consumed by a live attempt is not
  // a ranking candidate — ranking it would put a supplier we cannot contact at the top of a list
  // whose purpose is to choose who to contact.
  const candidates = evidence.filter((e) => e.eligible).map((e) => ({
    supplier_id: e.supplier.id,
    name: e.supplier.name,
    dmf: e.dmfSafe.length > 0,
    gmp: Number(e.supplier.gmp_certified) === 1,
    responsiveness: responsivenessLabel(e.supplier.avg_response_days, e.sent, e.replied),
    // `approvals` is DELIBERATELY NOT POPULATED. The handler reads `Number(c.approvals) || 0` and
    // caps it at 3, and this schema has no per-supplier approval count to put there. The approval
    // rows it does have are OUR outreach approvals, and a supplier holding one is ineligible above
    // — so mapping them here would reward exactly the suppliers that cannot be approached. Left
    // unset it is 0 for every candidate, a constant that cannot reorder anything.
  }));

  if (!candidates.length) {
    throw new Error(`RFQ ${rfq.id} has no eligible supplier to rank`);
  }
  return { rfq_id: rfq.id, candidates };
}

/**
 * fast / normal / slow, or absent.
 *
 * The handler scores only those three words and treats anything else as 0, so a supplier with no
 * measured response time must NOT be given one. "Never contacted" and "slow" are different facts.
 */
function responsivenessLabel(avgDays, sent, replied) {
  if (!sent || !replied) return null;          // no reply on record — nothing measured
  const d = Number(avgDays);
  if (!Number.isFinite(d) || d <= 0) return null;
  if (d <= 3) return 'fast';
  if (d <= 10) return 'normal';
  return 'slow';
}

// ══ DAILY OPERATIONS: THE COMMERCIAL PIPELINE ═══════════════════════════════
//
// `report.daily_operations` has had a handler since M7.6 and no retriever. Its contract is
// `{asOf, facts: [{id, kind, molecule, status, units}]}` over a CLOSED set of five kinds:
// assay, batch, qc_check, inquiry, shipment.
//
// FOUR OF THOSE FIVE HAVE NO TABLE IN THIS DATABASE. There is no assays table, no qc_checks, no
// shipments; `opportunity_import_batches` is a federal import batch, not a manufacturing batch. So
// this retriever reports the one kind that exists — `inquiry` — and reports it completely. That is
// not a thin report by choice: it is the whole of what the database can honestly say today, and a
// report that invented the other four sections would be worse than a short one.
//
// Inquiries are also the kind that matters commercially: they are the pipeline from a buyer
// request to a quote to an order.
const INQUIRY_OWNER_SLUG = 'abiozen';

/**
 * Inquiry workflow state -> the handler's three buckets.
 *
 * An interpretation, so it is written down rather than inlined. `order_placed` counts as CLOSED
 * because the inquiry itself is finished — it converted; the order is a different record with its
 * own life. `human_requested` is BLOCKED because it is waiting on a person, which is exactly what
 * that bucket is for in an operations report.
 */
const INQUIRY_STATUS_BUCKET = Object.freeze({
  new: 'open',
  in_conversation: 'open',
  quote_sent: 'open',
  order_placed: 'closed',
  closed: 'closed',
  human_requested: 'blocked',
});

/**
 * Quantities normalised to GRAMS.
 *
 * The handler does `b.units += units`, so it adds them. `quantity_unit` is 'g' or 'kg', and adding
 * kilograms to grams would produce a number that looks like a total and is not one.
 */
function inquiryUnitsInGrams(quantity, unit) {
  const q = Number(quantity);
  if (!Number.isFinite(q) || q < 0) return 0;
  if (unit === 'kg') return q * 1000;
  if (unit === 'g') return q;
  return 0;
}

async function gatherDailyOperations({ companyId } = {}, { asOf = null } = {}, deps = {}) {
  ctxFor(companyId);
  const query = deps.query || require('../db').query;
  await assertSingleTenantOwner(companyId, INQUIRY_OWNER_SLUG, 'inquiry', { query });

  const r = await query(
    `SELECT id, molecule_name, status, quantity_requested, quantity_unit
       FROM inquiries
      ORDER BY created_at DESC NULLS LAST
      LIMIT 500`);

  const facts = [];
  for (const row of r.rows || []) {
    const bucket = INQUIRY_STATUS_BUCKET[row.status];
    // An unmapped status is DROPPED rather than bucketed as 'open'. The CHECK constraint lists six
    // values; if a seventh is added, this retriever must be told what it means, and until then
    // putting it in a bucket would file a state nobody has classified.
    if (!bucket) continue;
    facts.push({
      id: String(row.id),
      kind: 'inquiry',
      molecule: row.molecule_name || null,
      status: bucket,
      // 0 here means "no quantity stated", which the handler cannot distinguish from a measured
      // zero — its schema has no unmeasured value for units. So the units TOTAL in this report is a
      // floor, not a measurement. The COUNTS are complete and are the figure to read.
      units: inquiryUnitsInGrams(row.quantity_requested, row.quantity_unit),
    });
  }

  if (!facts.length) throw new Error('no inquiry has a status this retriever can classify');
  return { asOf: asOf || businessToday(), facts };
}

// ══ ESTATENEX SCREENING: THE SERVER CLASSIFIES, THE WORKER RENDERS ══════════
//
// Founder decision, 2026-12-19, Option 2: *"worker assembles the evidence, server classifies using
// the existing authoritative investment engine. Do not duplicate investment policies."*
//
// So this retriever calls `readiness.dossier()`, which is the path that already ends in
// `classification.classify()` — the one engine, holding the ceilings from policy.js. The stage,
// outcome, reason and evidence-to-advance come OUT of that call and travel to the worker as data.
// Nothing here re-derives any of them, and the handler contains no stage rule either.
//
// ── IT IS INERT UNTIL AN ESTATENEX COMPANY EXISTS, ON PURPOSE ──────────────
//
// The EstateNex property table carries no company_id, exactly like procurement and inquiries.
// But unlike those two there is no company row that owns it: the only real company is 'abiozen',
// and EstateNex is a different business. EstateNex is a PRODUCT in the route-boundary model, which
// is a separate thing from office TENANCY, so "which company owns these properties" has no answer
// in the data today.
//
// Rather than attach real-estate records to the pharmaceutical company because it happens to be
// the only one, the owner is resolved by the slug below. No such company exists, so `appliesTo`
// returns false for every company and the capability is offered to nobody. Creating that company
// activates it; until then it ships tested and inert. That is the fail-closed reading of "restrict
// retrieved records to the authorized company".
const ESTATENEX_OWNER_SLUG = 'estatenex';

/** Only the fields the worklist needs. No owner names, no occupant details, no correspondence. */
function screeningRow(d) {
  const c = d.classification || {};
  return {
    property_id: d.property_id,
    address: d.address || null,
    stage: c.stage,
    outcome: c.outcome || null,
    reason: c.reason || null,
    evidence_to_advance: Array.isArray(c.evidence_to_advance) ? c.evidence_to_advance : [],
    ceiling_cents: c.ceiling_cents === undefined ? null : c.ceiling_cents,
    asking_price_cents: c.asking_price_cents === undefined ? null : c.asking_price_cents,
  };
}

async function gatherPropertyScreening({ companyId } = {}, { asOf = null, limit = 100 } = {}, deps = {}) {
  ctxFor(companyId);
  const query = deps.query || require('../db').query;
  await assertSingleTenantOwner(companyId, ESTATENEX_OWNER_SLUG, 'estatenex property', { query });

  const READINESS = deps.readiness || require('../estatenex/readiness');
  const today = asOf || businessToday();
  const n = Math.min(Math.max(Number(limit) || 100, 1), 250);

  // Enumerated THROUGH the EstateNex module, not by naming its tables. `isolation.test.js` enforces
  // that no file outside EstateNex references an estatenex_ table, and it caught this function
  // reaching into that schema directly on its first run — the same class of catch
  // as check-office-scope-discipline on the assignments query. One module owns the table names.
  const ids = await READINESS.researchedPropertyIds(query, { limit: n });

  const properties = [];
  for (const id of ids) {
    const d = await READINESS.dossier(query, id, { today });
    // A property whose dossier will not build, or which the engine did not classify, is OMITTED
    // rather than given a stage here. Guessing one is the single thing this design exists to avoid.
    if (d && d.classification && d.classification.stage) properties.push(screeningRow(d));
  }

  if (!properties.length) throw new Error('no researched property has a classification to report');
  return { asOf: today, properties };
}

// ══ BUSINESS DATA RETRIEVAL: AN ALLOWLIST, NOT A QUERY SURFACE ══════════════
//
// `retrieve.business_data` has had a handler since M7 and no retriever. Its handler returns the
// rows AS GIVEN and says why: *"the governance happened at retrieval, where the dataset came off an
// allowlist and the projection off that dataset's declared fields. A handler that reshaped them
// here would be undoing that."* So every control lives here, and there are four of them, matching
// the founder's authorization of 2026-12-20 one for one:
//
//   company-scoped            every dataset declares its owning company and refuses any other
//   objective-authorized      a retrieval with no objective is REFUSED, not run unattributed
//   minimum necessary fields  the dataset declares its columns; nothing else is selected, so a
//                             column added to the table later is not silently exported
//   sensitive records         contact identity is excluded BY OMISSION FROM THE SELECT, not
//                             filtered afterwards — a filter is a thing that can be forgotten,
//                             a column that was never selected cannot leak
//
// There is deliberately NO caller-supplied dataset, table, column, filter or limit. A retriever
// that took any of those would be a query surface with an allowlist bolted on, and the allowlist
// would be the only thing between the office iMac and an arbitrary read of the business.
//
// ── WHY `inquiries` IS THE ONE DATASET HERE ────────────────────────────────
//
// It is the commercial pipeline — buyer request to quote to order — so it is the retrieval that
// supports revenue work. Starting with one fully-decided dataset rather than several half-decided
// ones is the same judgement as reporting one real fact kind in daily operations: each additional
// dataset is a separate decision about which fields are necessary and which are sensitive, and
// those decisions do not generalise.
const BUSINESS_DATASETS = Object.freeze({
  'inquiries.open': Object.freeze({
    ownerSlug: 'abiozen',
    summary: 'commercial inquiries not yet closed',
    // Declared, and the SELECT below lists exactly these. buyer_name, buyer_email and
    // apollo_contact_id are ABSENT: they identify a person, the worklist does not need them to
    // prioritise an inquiry, and the iMac has no business holding them. buyer_company stays — a
    // company is not a person, and which firms are asking is the commercial substance.
    fields: Object.freeze(['id', 'molecule_name', 'cas_number', 'buyer_company', 'buyer_type',
      'quantity_requested', 'quantity_unit', 'status', 'priority', 'created_at']),
    sql: `SELECT id, molecule_name, cas_number, buyer_company, buyer_type,
                 quantity_requested, quantity_unit, status, priority, created_at
            FROM inquiries
           WHERE status <> 'closed'
           ORDER BY created_at DESC NULLS LAST
           LIMIT 200`,
  }),

  // ── DEMAND INTELLIGENCE, AUTHORIZED 2026-12-22 ────────────────────────────
  //
  // Three datasets, each a fixed SELECT over its declared fields, added under the same rules as
  // `inquiries.open`: no caller-supplied table, column, filter or limit, and a declared field list
  // the SELECT matches exactly.
  //
  // WHY THESE READ CLINICALTRIALS.GOV TABLES AND NOT THE CONTACT TABLES.
  // `research_contacts` exists and is NOT exposed here. Apollo's standard terms license its data
  // for internal business use only and forbid distributing or selling business contact information
  // to third parties, so a contact row cannot lawfully reach a customer deliverable. Every field
  // below comes from `clinical_studies` and `study_sites`, which are ClinicalTrials.gov records, or
  // from `study_molecules`, which is Abiozen's own inference. That is the whole reason the offering
  // is sellable, so the exclusion is structural here rather than a filter someone has to remember.

  'demand.metrics': Object.freeze({
    ownerSlug: 'abiozen',
    summary: 'volume, freshness, provenance completeness and incompleteness of demand records',
    // One row. Counts and dates only — no record identifies an institution or a person, because
    // this dataset answers "how much and how fresh", not "who".
    fields: Object.freeze(['studies_total', 'studies_recruiting', 'studies_with_phase',
      'studies_with_registry_id', 'studies_missing_registry_id', 'sites_total',
      'sites_anonymised', 'sites_named', 'molecules_inferred', 'studies_with_molecule',
      'oldest_study_start', 'newest_study_start', 'sites_parsed_last_30d', 'duplicate_registry_ids']),
    sql: `SELECT
             (SELECT count(*)::int FROM clinical_studies)                                    AS studies_total,
             (SELECT count(*)::int FROM clinical_studies WHERE overall_status = 'RECRUITING') AS studies_recruiting,
             (SELECT count(*)::int FROM clinical_studies WHERE phase IS NOT NULL AND phase <> '') AS studies_with_phase,
             (SELECT count(*)::int FROM clinical_studies WHERE nct_id IS NOT NULL AND nct_id <> '') AS studies_with_registry_id,
             (SELECT count(*)::int FROM clinical_studies WHERE nct_id IS NULL OR nct_id = '')   AS studies_missing_registry_id,
             (SELECT count(*)::int FROM study_sites)                                          AS sites_total,
             (SELECT count(*)::int FROM study_sites WHERE anonymised)                         AS sites_anonymised,
             (SELECT count(*)::int FROM study_sites WHERE NOT anonymised AND facility IS NOT NULL
                AND facility <> '')                                                           AS sites_named,
             (SELECT count(*)::int FROM study_molecules)                                      AS molecules_inferred,
             (SELECT count(DISTINCT study_id)::int FROM study_molecules)                      AS studies_with_molecule,
             (SELECT min(start_date) FROM clinical_studies)                                   AS oldest_study_start,
             (SELECT max(start_date) FROM clinical_studies)                                   AS newest_study_start,
             (SELECT count(*)::int FROM study_sites
               WHERE parsed_at > NOW() - INTERVAL '30 days')                                  AS sites_parsed_last_30d,
             (SELECT count(*)::int FROM (
                SELECT nct_id FROM clinical_studies
                 WHERE nct_id IS NOT NULL AND nct_id <> ''
                 GROUP BY nct_id HAVING count(*) > 1) d)                                      AS duplicate_registry_ids`,
  }),

  'demand.economics': Object.freeze({
    ownerSlug: 'abiozen',
    summary: 'attributable AI provider cost and processing volume for this company, by model',
    // Provider cost only. `office_cost_ledger` carries AI PROVIDER cost and nothing else, so this
    // is the MARGINAL cost input and must never be presented as the fully allocated cost of
    // delivering a subscription — infrastructure, human verification, support and onboarding are
    // not in that table and cannot be derived from it.
    //
    // READ THROUGH THE SCOPED ACCESSOR, not inline SQL. The first version of this dataset queried
    // the cost ledger table directly and `check-office-scope-discipline.js` refused it, correctly:
    // kernel tables are reached only through scope.js. (This sentence deliberately does not name
    // that table next to the word that precedes a table name in SQL — the guard reads source as
    // text, and prose carrying the pattern it scans for trips it, which is how the comment
    // explaining this violation became the violation.) That guard also caught a second error the
    // inline SQL carried — it summed `cost_usd` without regard to `cost_known`, where the accessor
    // counts unmeasured calls separately. A cost-per-record figure built on a total that quietly
    // omits unmeasured calls is wrong in the direction that makes a price look safe.
    fields: Object.freeze(['model', 'calls', 'unknown_calls', 'cost_usd', 'tokens_input',
      'tokens_output', 'first_at', 'last_at']),
    accessor: 'costByModel',
  }),

  'demand.signals': Object.freeze({
    ownerSlug: 'abiozen',
    summary: 'commercially permissible demand signals — public registry records plus own inference',
    // The CUSTOMER-FACING record. Every field is either a ClinicalTrials.gov value or Abiozen's own
    // molecule inference. No contact column is selected, and `evidence_basis` states which half of
    // the row is verified and which is inferred, so a customer can tell them apart without being
    // told separately.
    fields: Object.freeze(['registry_id', 'institution', 'study_title', 'stage', 'status',
      'start_date', 'therapeutic_area', 'inferred_molecule', 'inferred_cas', 'evidence_basis',
      'source', 'site_city', 'site_country', 'record_parsed_at']),
    sql: `SELECT cs.nct_id                       AS registry_id,
                 COALESCE(ss.facility, cs.institution) AS institution,
                 cs.brief_title                  AS study_title,
                 cs.phase                        AS stage,
                 cs.overall_status               AS status,
                 cs.start_date                   AS start_date,
                 cs.therapeutic_area             AS therapeutic_area,
                 sm.molecule_name                AS inferred_molecule,
                 sm.cas_number                   AS inferred_cas,
                 CASE WHEN sm.molecule_name IS NULL
                      THEN 'registry record verified; no molecule inferred'
                      ELSE 'registry record verified; molecule inferred by Abiozen from study text'
                 END                             AS evidence_basis,
                 'ClinicalTrials.gov'            AS source,
                 ss.city                         AS site_city,
                 ss.country                      AS site_country,
                 ss.parsed_at                    AS record_parsed_at
            FROM clinical_studies cs
            LEFT JOIN study_sites ss
              ON ss.nct_id = cs.nct_id AND NOT ss.anonymised
            LEFT JOIN study_molecules sm
              ON sm.study_id = cs.nct_id
           WHERE cs.nct_id IS NOT NULL AND cs.nct_id <> ''
             AND cs.overall_status = 'RECRUITING'
           ORDER BY cs.start_date DESC NULLS LAST
           LIMIT 100`,
  }),

  // ── FINANCIAL VISIBILITY, 2026-12-23 ──────────────────────────────────────
  //
  // "Expose existing financial accessors before building replacement capabilities" — founder,
  // 2026-12-23. These two build nothing: `commercial-records.js` already holds invoices, payments
  // and fulfillments with company-scoped accessors, and nothing surfaced them. The revenue and
  // receivables accounting the mandate asks for was implemented and unexposed, not missing.
  //
  // Money is held in CENTS as bigint throughout, and is passed through as cents. A dataset that
  // quietly divided by 100 would be the one place a rounding error could enter a receivables
  // figure, so the conversion belongs where the number is displayed, not where it is read.

  'finance.receivables': Object.freeze({
    ownerSlug: 'abiozen',
    summary: 'outstanding invoices with amount paid, amount outstanding and days overdue',
    // Customer NAME is carried: an invoice is addressed to a company, and a receivable that does
    // not say who owes it cannot be chased. No contact details, no email, no phone.
    fields: Object.freeze(['id', 'invoice_number', 'customer_name', 'currency', 'total_cents',
      'paid_cents', 'outstanding_cents', 'due_at', 'status', 'days_overdue']),
    accessor: 'outstandingInvoices',
    accessorModule: './commercial-records',
    accessorOpts: Object.freeze({ limit: 50 }),
  }),

  'finance.collected': Object.freeze({
    ownerSlug: 'abiozen',
    summary: 'cash actually collected — invoices paid and total received, with first and last dates',
    // ONE ROW. Cash COLLECTED, which is not the same as revenue recognised, not the same as
    // invoiced, and not the same as an opportunity. The mandate requires those kept apart, and this
    // dataset answers only the narrowest of them: money received.
    // ONE ROW PER CURRENCY, never one total across all of them. `revenueRecognised` sums
    // amount_cents with no GROUP BY while payments.currency exists — a figure that is right only
    // while everything is USD and silently wrong after that, because nothing in its shape says a
    // currency was collapsed. Founder requirement, 2026-12-23: do not aggregate currencies without
    // an explicit conversion basis. There is no conversion here, so there is no aggregation.
    fields: Object.freeze(['currency', 'invoices_paid', 'collected_cents', 'first_payment_at',
      'last_payment_at']),
    accessor: 'collectedByCurrency',
    accessorModule: './commercial-records',
  }),
});

const BUSINESS_DATASET_KEYS = Object.freeze(Object.keys(BUSINESS_DATASETS));

/**
 * One allowlisted dataset, projected to its declared fields, for the company that owns it.
 *
 * `objectiveId` is required. A retrieval of business records with nothing to attribute it to is
 * precisely the unattributed data access the authorization excludes, and defaulting it to "the
 * company's current objective" would invent the attribution rather than carry it.
 */
async function gatherBusinessData({ companyId } = {}, { dataset = null, objectiveId = null } = {}, deps = {}) {
  const ctx = ctxFor(companyId);
  const query = deps.query || require('../db').query;

  if (!objectiveId) {
    throw new Error('business data retrieval requires an objective to authorize it');
  }
  const key = dataset || BUSINESS_DATASET_KEYS[0];
  const spec = BUSINESS_DATASETS[key];
  if (!spec) throw new Error(`${key} is not an allowlisted dataset`);

  await assertSingleTenantOwner(companyId, spec.ownerSlug, `${key} source`, { query });

  // A dataset is EITHER a fixed SELECT over tables it owns, OR a named accessor in scope.js for a
  // kernel table that may only be reached that way. Neither form takes a caller-supplied table,
  // column, filter or limit, so the allowlist still decides everything.
  // ── CALLING AN ACCESSOR ────────────────────────────────────────────────
  //
  // Three things here were wrong when this branch served only `costByModel`, and each would have
  // failed on the first dataset that used a different accessor:
  //
  //   · MODULE. It hardcoded './scope'. The commercial accessors live in commercial-records.js, so
  //     a spec names its module.
  //   · SIGNATURE. It called (ctx, deps). The accessors in commercial-records.js are
  //     (ctx, opts, deps), so `deps` was being read as the options and the real deps dropped —
  //     silently, because every accessor defaults deps to {} and falls back to the module db.
  //   · SHAPE. It assumed an array. `revenueRecognised` returns ONE OBJECT, a single aggregate, so
  //     `rows` would have been an object where every consumer expects an array.
  //
  // A single-row aggregate is one row, so it is wrapped rather than rejected.
  let r;
  if (spec.accessor) {
    const mod = require(spec.accessorModule || './scope');
    const fn = mod[spec.accessor];
    if (typeof fn !== 'function') {
      throw new Error(`dataset ${dataset}: accessor '${spec.accessor}' is not exported by `
        + `${spec.accessorModule || './scope'}`);
    }
    const got = await fn(ctx, spec.accessorOpts || {}, deps);
    r = { rows: Array.isArray(got) ? got : (got == null ? [] : [got]) };
  } else {
    r = await query(spec.sql);
  }
  const rows = (r.rows || []).map((row) => {
    const out = {};
    for (const f of spec.fields) out[f] = row[f] === undefined ? null : row[f];
    return out;
  });
  if (!rows.length) throw new Error(`${key} has no rows to retrieve`);

  return { dataset: key, fields: spec.fields.slice(), rows, objective_id: objectiveId };
}

// ── WHICH TASK TYPES THE CYCLE MAY CHOOSE ──────────────────────────────────
//
// A type belongs here only if this module can build a payload its handler accepts. That is the
// governance: the cycle cannot select work whose input nobody can produce, which is the entire
// defect of 2026-12-19 expressed as a constraint instead of a constant.
//
// `appliesTo` is the second half of it, added when procurement arrived: a builder may exist and
// still not be usable for a given company, and a type that is selectable but always refuses at
// build time would fill the cycle with refusals every hour. Applicability is asked BEFORE
// selection, so a type that does not apply is simply not a candidate.
const PAYLOAD_BUILDERS = Object.freeze({
  'report.operational_status': {
    build: async (args, opts, deps) => {
      const { as_of, facts } = await gatherOperationalFacts(args, opts, deps);
      return { as_of, facts };
    },
    appliesTo: async () => true,
  },
  'report.employee_task_status': {
    build: async (args, opts, deps) => gatherEmployeeTaskStatus(args, deps),
    appliesTo: async () => true,
  },
  'report.daily_operations': {
    build: async (args, opts, deps) => gatherDailyOperations(args, opts, deps),
    appliesTo: async ({ companyId }, deps) => {
      const query = deps.query || require('../db').query;
      try { return companyId === await singleTenantOwnerId(INQUIRY_OWNER_SLUG, { query }); } catch (_) { return false; }
    },
  },
  'report.property_screening': {
    build: async (args, opts, deps) => gatherPropertyScreening(args, opts, deps),
    appliesTo: async ({ companyId }, deps) => {
      const query = deps.query || require('../db').query;
      try { return companyId === await singleTenantOwnerId(ESTATENEX_OWNER_SLUG, { query }); } catch (_) { return false; }
    },
  },
  'retrieve.business_data': {
    // THE AUTONOMOUS CYCLE COULD NEVER RUN THIS TYPE. `worker-cycle.js` builds with
    // `{ asOf, objectiveId }` and nothing else, so `gatherBusinessData` refused for want of a
    // dataset and every cycle recorded `payload_build_failed`. The datasets were deployed and
    // reachable only by a human choosing one in the dashboard — which is manual operation, not an
    // autonomous office.
    //
    // The dataset now comes from CYCLE_RETRIEVAL_DATASET, following the same governance pattern as
    // the SAM harvest: an environment flag the founder sets, and WITHOUT IT NOTHING CHANGES —
    // `gatherBusinessData` still refuses, exactly as it does today. Setting it to an allowlisted
    // key turns on recurring objective-level retrieval; unsetting it turns it off. An explicit
    // dataset in `opts` (the dashboard path) always wins, so manual assignment is unaffected.
    build: async (args, opts, deps) => gatherBusinessData(args, {
      ...opts,
      dataset: (opts && opts.dataset) || process.env.CYCLE_RETRIEVAL_DATASET || null,
    }, deps),
    appliesTo: async ({ companyId }, deps) => {
      const query = deps.query || require('../db').query;
      const slug = BUSINESS_DATASETS[BUSINESS_DATASET_KEYS[0]].ownerSlug;
      try { return companyId === await singleTenantOwnerId(slug, { query }); } catch (_) { return false; }
    },
  },
  'analysis.procurement': {
    build: async (args, opts, deps) => gatherProcurementCandidates(args, opts, deps),
    // Fails closed: an owner lookup that throws makes the type inapplicable, not available.
    appliesTo: async ({ companyId }, deps) => {
      const query = deps.query || require('../db').query;
      try { return companyId === await procurementOwnerId({ query }); } catch (_) { return false; }
    },
  },
});

const CYCLE_TASK_TYPES = Object.freeze(Object.keys(PAYLOAD_BUILDERS));

/**
 * The handler's guards, applied BEFORE the task is queued.
 *
 * A mirror, and mirrors drift — so this is not the only protection; it is the one that turns a
 * failure discovered on a remote machine after a claim into a refusal at the moment of enqueue.
 * Where it disagrees with the handler, the handler still wins and the task still fails: that is why
 * the builders and these checks live in the same file as each other and are tested together.
 */
function validateCyclePayload(taskType, payload) {
  const problems = [];
  if (!payload || typeof payload !== 'object') return ['the payload is not an object'];

  const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (bytes > MAX_PAYLOAD_BYTES) {
    problems.push(`the payload is ${bytes} bytes; the handler accepts at most ${MAX_PAYLOAD_BYTES}`);
  }

  if (taskType === 'report.operational_status') {
    if (!Array.isArray(payload.facts)) problems.push('facts must be an array');
    else if (payload.facts.some((f) => !f || typeof f !== 'object' || !f.kind)) {
      problems.push('every fact must be an object carrying a kind');
    }
    if (typeof payload.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(payload.as_of)) {
      problems.push('as_of must be YYYY-MM-DD');
    }
  } else if (taskType === 'report.employee_task_status') {
    if (!Array.isArray(payload.employees)) problems.push('employees must be an array');
    if (!Array.isArray(payload.tasks)) problems.push('tasks must be an array');
  } else if (taskType === 'report.daily_operations') {
    if (!Array.isArray(payload.facts)) problems.push('facts must be an array');
    else if (!payload.facts.length) problems.push('facts is empty — there is nothing to report');
    else if (payload.facts.some((f) => !f || !f.id || !f.kind || !f.status)) {
      problems.push('every fact must carry an id, a kind and a status');
    }
    if (typeof payload.asOf !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(payload.asOf)) {
      problems.push('asOf must be YYYY-MM-DD');
    }
  } else if (taskType === 'report.property_screening') {
    if (!Array.isArray(payload.properties)) problems.push('properties must be an array');
    else if (!payload.properties.length) problems.push('properties is empty — there is nothing to screen');
    else if (payload.properties.some((p) => !p || !p.property_id || !p.stage)) {
      problems.push('every property must carry a property_id and a stage');
    }
    if (typeof payload.asOf !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(payload.asOf)) {
      problems.push('asOf must be YYYY-MM-DD');
    }
  } else if (taskType === 'retrieve.business_data') {
    if (!Array.isArray(payload.rows)) problems.push('rows must be an array');
    else if (!payload.rows.length) problems.push('rows is empty — there is nothing to retrieve');
    if (!Array.isArray(payload.fields) || !payload.fields.length) {
      problems.push('fields must be a non-empty array');
    }
    if (!BUSINESS_DATASETS[payload.dataset]) {
      problems.push(`dataset '${payload.dataset}' is not allowlisted`);
    } else if (Array.isArray(payload.fields)) {
      // The projection must be the DECLARED set, not a superset of it: a row carrying a column the
      // dataset never declared is the leak this whole design is built to prevent.
      const declared = new Set(BUSINESS_DATASETS[payload.dataset].fields);
      const extra = payload.fields.filter((f) => !declared.has(f));
      if (extra.length) problems.push(`fields not declared by ${payload.dataset}: ${extra.join(', ')}`);
      for (const row of payload.rows || []) {
        const leaked = Object.keys(row || {}).filter((k) => !declared.has(k));
        if (leaked.length) { problems.push(`a row carries undeclared columns: ${leaked.join(', ')}`); break; }
      }
    }
    if (!payload.objective_id) problems.push('objective_id is required to authorize a retrieval');
  } else if (taskType === 'analysis.procurement') {
    if (!Array.isArray(payload.candidates)) problems.push('candidates must be an array');
    else if (!payload.candidates.length) problems.push('candidates is empty — there is nothing to rank');
    else if (payload.candidates.some((c) => !c || !c.supplier_id)) {
      problems.push('every candidate must carry a supplier_id');
    }
  } else {
    problems.push(`${taskType} has no payload builder, so the cycle may not select it`);
  }
  return problems;
}

/** Build the payload for a cycle-selected type, or throw naming the type. */
async function buildCyclePayload(taskType, { companyId } = {}, opts = {}, deps = {}) {
  const entry = PAYLOAD_BUILDERS[taskType];
  if (!entry) throw new Error(`no payload builder for ${taskType}`);
  return entry.build({ companyId }, opts, deps);
}

/**
 * The types this company may actually be given work of.
 *
 * Asked before selection rather than after, so a type that cannot apply never becomes a candidate
 * and never turns into an hourly refusal. Applicability failing closed is deliberate: a company
 * that cannot be confirmed as the owner of single-tenant data does not get that data.
 */
// WHY A TYPE WAS LEFT OUT, NOT JUST THAT IT WAS.
//
// This swallowed every throw into `catch (_)`, so a type vanished from the applicable set with no
// trace and no way to tell "this does not apply here" from "the check errored". On 2026-12-21 the
// cycle chose report.daily_operations for Abiozen when analysis.procurement should have sorted
// ahead of it — both never-run, and `analysis` precedes `report` alphabetically — and production
// could not say which of the two had happened to it.
//
// Failing closed is still right: a builder whose applicability cannot be established must not be
// handed a company's data. What was wrong was failing closed SILENTLY. The reason is recorded and
// logged; nothing about the decision changes.
async function applicableTaskTypesWithReasons({ companyId } = {}, deps = {}) {
  const applicable = [];
  const excluded = [];
  for (const type of CYCLE_TASK_TYPES) {
    try {
      if (await PAYLOAD_BUILDERS[type].appliesTo({ companyId }, deps)) applicable.push(type);
      else excluded.push({ type, reason: 'does_not_apply' });
    } catch (e) {
      excluded.push({ type, reason: 'applies_to_threw', detail: String(e && e.message).slice(0, 200) });
    }
  }
  return { applicable, excluded };
}

async function applicableTaskTypes({ companyId } = {}, deps = {}) {
  return (await applicableTaskTypesWithReasons({ companyId }, deps)).applicable;
}

/**
 * Choose the next task type for a company, FROM ITS OWN RECENT OUTCOMES.
 *
 * This replaces a module-level constant. What makes it a selection rather than a dressed-up
 * constant is that the previous results change the answer:
 *
 *   · a type whose most recent terminal outcome was FAILED is NOT selected again. Tonight's defect
 *     would otherwise repeat once per business day for ever, each run failing exactly as the last
 *     one did, which is the loop the stale-task sweep was built to clean up after rather than to
 *     licence;
 *   · among what is left, the one that succeeded LONGEST ago is chosen, so the office reports on
 *     different things over a week instead of re-reporting one;
 *   · when every candidate has failed, it DECLINES. Enqueueing nothing is a decision and it is
 *     recorded as one. An office that keeps queueing work it has just watched fail is not
 *     autonomous, it is stuck with a scheduler.
 *
 * Returns `{taskType, basis, detail}` or `{decline: true, reason, detail}`. It never throws for an
 * unreadable history: that becomes a decline, because choosing while blind to outcomes is the thing
 * this function exists to stop.
 */
async function selectNextTaskType({ companyId } = {}, deps = {}) {
  ctxFor(companyId);
  const query = deps.query || require('../db').query;

  let outcomes;
  try {
    outcomes = await WORKER_LEASES.recentTaskOutcomes({ companyId }, { limit: 50 }, { query });
  } catch (e) {
    return {
      decline: true,
      reason: 'outcomes_unreadable',
      detail: `the outcome history could not be read (${String(e && e.message).slice(0, 200)}), and `
        + 'selecting without it would be guessing',
    };
  }

  const lastTerminal = new Map();     // task_type -> first (newest) terminal result seen
  for (const row of outcomes) {
    if (!row.result_status) continue;
    if (!lastTerminal.has(row.task_type)) lastTerminal.set(row.task_type, row);
  }

  const { applicable, excluded } = await applicableTaskTypesWithReasons({ companyId }, deps);
  if (!applicable.length) {
    return {
      decline: true,
      reason: 'no_applicable_task_type',
      detail: 'no cycle task type applies to this company — every builder either has no payload for '
        + 'it or refuses to hand it data it does not own',
      excluded,
    };
  }

  const blocked = [];
  const open = [];
  for (const type of applicable) {
    const last = lastTerminal.get(type);
    if (last && last.result_status === 'FAILED') {
      blocked.push({
        type,
        code: last.failure_code || 'failed',
        error: last.failure_error || 'no reason recorded',
      });
      continue;
    }
    open.push({ type, lastSucceededAt: last ? last.submitted_at : null });
  }

  if (!open.length) {
    return {
      decline: true,
      reason: 'every_candidate_failing',
      detail: blocked.map((b) => `${b.type}: ${b.code} — ${b.error}`).join(' | '),
      blocked,
    };
  }

  // Never-run first (null sorts ahead), then least-recently-succeeded.
  open.sort((a, b) => {
    if (a.lastSucceededAt === b.lastSucceededAt) return a.type < b.type ? -1 : 1;
    if (!a.lastSucceededAt) return -1;
    if (!b.lastSucceededAt) return 1;
    return new Date(a.lastSucceededAt) - new Date(b.lastSucceededAt);
  });

  const chosen = open[0];
  return {
    taskType: chosen.type,
    basis: chosen.lastSucceededAt ? 'least_recently_succeeded' : 'never_run',
    detail: chosen.lastSucceededAt
      ? `last succeeded ${chosen.lastSucceededAt}`
      : 'has not run for this company',
    blocked,
    excluded,
  };
}

module.exports = {
  applicableTaskTypesWithReasons,
  gatherOperationalFacts,
  gatherEmployeeTaskStatus,
  gatherProcurementCandidates,
  gatherDailyOperations,
  gatherPropertyScreening,
  gatherBusinessData,
  BUSINESS_DATASETS,
  BUSINESS_DATASET_KEYS,
  screeningRow,
  ESTATENEX_OWNER_SLUG,
  inquiryUnitsInGrams,
  INQUIRY_STATUS_BUCKET,
  applicableTaskTypes,
  responsivenessLabel,
  PROCUREMENT_OWNER_SLUG,
  buildCyclePayload,
  validateCyclePayload,
  selectNextTaskType,
  PAYLOAD_BUILDERS,
  CYCLE_TASK_TYPES,
  MAX_PAYLOAD_BYTES,
  MEASURED,
  UNAVAILABLE,
};
