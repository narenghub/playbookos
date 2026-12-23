// Demand pipeline — the link that was missing between discovery and the workforce.
//
//   clinical_studies / study_molecules   (Clinical Demand Intelligence — already works)
//        │
//        ▼  THIS MODULE
//   research_organizations → research_contacts → research_outreach
//        │
//        ▼  read-only
//   ABIOZEN AI Commercial Manager  (works the board on its own schedule)
//
// WHAT THIS IS NOT. It is not a second discovery engine and it is not a second
// contact-research capability. Every step below is an EXISTING, shipped function:
// riResolve.findOrgCandidates / persistResolvedOrg / findAndEnrichContacts and
// riOutreach.generateOutreach. Those four already ran in production behind the
// /research-intelligence/studies/:id/resolve-org route — one study at a time, each
// one needing a person to click. The only thing absent was something to walk the
// discovered studies and call them without a human in the loop for every row.
//
// So this file is composition, not capability. If it were doing anything cleverer
// than ordering existing calls and deciding when NOT to make them, it would be the
// rebuild the directive rules out.
//
// WHY IT CANNOT LIVE UNDER src/lib/office/. The Commercial Manager's guarantee is
// that no model client and no transport is REACHABLE from it — enforced by a
// transitive require walk in scripts/check-commercial-manager-isolation.js, which
// fails the build on `llm-budget` or an HTTP client appearing anywhere in its graph.
// This module calls Apollo over HTTPS and spends model tokens, so it is deliberately
// a sibling the employee never requires. The employee reads the ROWS this writes.
// That is the same shape as replenishPipeline, which requests discovery rather than
// performing it.
//
// SPEND. Three independent bounds, because one is a single point of failure:
//   1. meteredCall → llm_spend_log → the $20/day aggregate pool, fail-closed
//      (LLM_BUDGET_ON_ERROR=refuse on both environments).
//   2. This run's own cost fuse, checked BEFORE each study, mirroring the discovery
//      orchestrator's. Over-estimates at standard rates so it trips early, not late.
//   3. An Apollo credit fuse, because credits are a separate currency the dollar
//      pool knows nothing about.
//
// THE EXTERNAL-EMAIL HOLD IS UNTOUCHED. This writes drafts into research_outreach and
// stops. Nothing in this file holds a transport, and no sender reads that table — it
// is a manual-copy surface by design (outreach.js: "a human copies it and sends").
'use strict';

const crypto = require('crypto');
const { query } = require('../../db');
const autonomy = require('../../autonomy');
const registry = require('../../office/agent-registry');
const { assertContext } = require('../../office/context');
const riResolve = require('../research-intelligence/resolve');
const riOutreach = require('../research-intelligence/outreach');
const campaign = require('../../office/campaign');
const bridge = require('./campaign-bridge');
const scope = require('../../office/scope');
const { logAgentActivity } = require('../../agent-core');
const { rankStudies, decideOrgMatch } = require('./select');

const AGENT = 'abiozen-demand-pipeline';
const WORKFLOW = 'demand-pipeline';

const DEFAULT_MAX_STUDIES = 5;
const DEFAULT_MAX_CREDITS = 40;   // Apollo: up to ~6 per study (1–2 search + ≤4 enrich)

// Per-RUN model spend, and the number is an allocation decision rather than a round
// figure. A draft costs roughly $0.03 (opus-4-8, ~1.5k in / ~1k out) and a study
// drafts up to four, so $0.25 funds three or four studies per run. At four runs a day
// that is at most $1.00 — which matters because the staging environment's whole
// partition of the founder's $20 is $2, and Clinical Demand Intelligence's own fuse
// already claims up to $2 of it. Leaving the pipeline room for $2 as well would mean
// the two starving each other and the aggregate pool arbitrating by refusing whichever
// ran second. The pool refusing is correct behaviour, but it is not a schedule.
const DEFAULT_MAX_USD = 0.25;

// opus-4-8 standard pricing, matching the resolve-org route's own estimate. This is an
// ESTIMATE for the fuse only. The authoritative number is llm_spend_log, written by
// meteredCall; see reconcile() below for why the two legitimately differ.
const USD_PER_INPUT = 5 / 1e6;
const USD_PER_OUTPUT = 25 / 1e6;

function envNum(name, def) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : def;
}
function costOf(usage) {
  if (!usage) return 0;
  return (usage.input_tokens || 0) * USD_PER_INPUT + (usage.output_tokens || 0) * USD_PER_OUTPUT;
}

async function stopAffecting(deps, { consequential = true } = {}) {
  // consequential defaults TRUE here, unlike the read-mostly employee: every path in
  // this module either spends money or writes a real person into the CRM.
  // An OBJECT keyed by scope type. An array never matched an agent or workflow stop (2026-12-23).
  return autonomy.checkStopped({ agent: AGENT, workflow: WORKFLOW }, { consequential, deps });
}

// Discovered studies that are worth contact research and have had none.
//
// `resolved_organization_id IS NULL` is the first of three duplicate guards (the
// registry claim is the second; the ON CONFLICT upserts inside resolve.js are the
// third). Molecules are aggregated into a JSON array so ranking and drafting both see
// the same list, rather than two queries that could disagree.
const CANDIDATES_SQL = `
  SELECT cs.id, cs.nct_id, cs.brief_title, cs.official_title, cs.lead_sponsor_name,
         cs.sponsor_type, cs.phase, cs.overall_status, cs.conditions, cs.interventions,
         cs.therapeutic_area, cs.disease, cs.classification_summary,
         cs.classification_confidence, cs.last_update_post_date, cs.enrollment_count,
         COALESCE(json_agg(json_build_object(
           'molecule_name', sm.molecule_name, 'cas_number', sm.cas_number,
           'molecule_type', sm.molecule_type, 'catalog_match_status', sm.catalog_match_status,
           'inference_confidence', sm.inference_confidence
         )) FILTER (WHERE sm.id IS NOT NULL), '[]') AS molecules
    FROM clinical_studies cs
    JOIN study_molecules sm ON sm.study_id = cs.id
   WHERE cs.resolved_organization_id IS NULL
     AND cs.lead_sponsor_name IS NOT NULL
     AND cs.lead_sponsor_name <> ''
     AND sm.catalog_match_status IN ('catalog_match', 'sourcing_opportunity')
   GROUP BY cs.id
   ORDER BY cs.last_update_post_date DESC NULLS LAST
   LIMIT $1`;

// Load candidates. Returns { state, studies }. An unreadable table yields
// state:'unreadable' and NO studies — never an empty list, which would read as
// "nothing to work" when the truth is "the question could not be asked".
async function loadCandidates({ limit, queryFn }) {
  try {
    const r = await queryFn(CANDIDATES_SQL, [limit]);
    const studies = (r.rows || []).map((row) => ({
      ...row,
      molecules: typeof row.molecules === 'string' ? JSON.parse(row.molecules) : (row.molecules || []),
    }));
    return { state: 'counted', studies };
  } catch (e) {
    const code = e && e.code;
    return {
      state: (code === '42P01' || code === '42703') ? 'absent' : 'unreadable',
      studies: [], error: e.message, code: code || null,
    };
  }
}

// Work ONE ranked study end to end. Never throws; every failure is a recorded outcome.
// Mutates `report`. Returns the Apollo credits and model dollars it consumed so the
// caller's fuses see the true running total even when the study failed part-way.
async function workStudy(ctx, study, { sessionId, report, queryFn, deps }) {
  const spent = { credits: 0, usd: 0 };

  const claim = await registry.claimWork(ctx, {
    subjectType: 'opportunity', subjectId: study.id, purpose: 'enrich',
    window: registry.ONCE, sessionId, agent: AGENT,
  }, deps);

  if (!claim.claimed) {
    // A refused claim is a SKIP, not a failure. `already_done` means another session
    // resolved this study; the rest mean someone else holds it right now.
    report.skipped.push({ nct_id: study.nct_id, reason: claim.reason });
    return spent;
  }

  let state = 'done';
  let finding = '';
  const evidence = { nct_id: study.nct_id, sponsor: study.lead_sponsor_name };

  try {
    // ── Lead generation: sponsor name → Apollo organization candidates ──────────
    const found = await riResolve.findOrgCandidates(study.lead_sponsor_name);
    spent.credits += found.credits_used || 0;
    if (found.error) {
      report.failed.push({ nct_id: study.nct_id, stage: 'find_candidates', error: found.error });
      // The lookup itself broke, so whether this study is workable is UNKNOWN. An
      // 'unknown' settlement is re-attemptable; 'done' would retire it permanently
      // on the strength of an Apollo outage.
      state = 'unknown';
      finding = `Apollo organization lookup failed for "${study.lead_sponsor_name}": ${found.error}`;
      evidence.stage = 'find_candidates';
      return spent;
    }

    const decision = decideOrgMatch(study.lead_sponsor_name, found.candidates);
    evidence.decision = decision.reason;
    evidence.candidates = decision.candidates;

    if (decision.decision === 'queue') {
      // NOT a failure. The name does not identify one company well enough to spend
      // four enrichment credits and draft a personalised email on it. It goes to the
      // founder's one-click pick with the candidates already fetched.
      report.queued.push({
        nct_id: study.nct_id, study_id: study.id, sponsor: study.lead_sponsor_name,
        reason: decision.reason, candidates: decision.candidates,
        exact_matches: decision.exact_matches,
      });
      // 'released' — the claim is given back so the founder's pick can resolve it
      // through the existing route without colliding with a held claim.
      state = 'released';
      finding = '';
      return spent;
    }

    // ── Contact research: persist the org, then enrich ≤2 procurement + ≤2 R&D ──
    const pr = await riResolve.persistResolvedOrg({
      studyId: study.id, org: decision.org,
      resolution: { ...found.resolution, auto_resolved: true, auto_reason: decision.reason, decided_by: AGENT },
      userSelectedIndex: null, // nobody picked — the rule did, and says so above
    }, { queryFn });
    if (pr.error) {
      report.failed.push({ nct_id: study.nct_id, stage: 'persist_org', error: pr.error });
      state = 'unknown';
      finding = `Resolved ${decision.org.name} but could not persist it: ${pr.error}`;
      evidence.stage = 'persist_org';
      return spent;
    }
    evidence.organization_id = pr.organization_id;
    evidence.organization = decision.org.name;
    report.organizations_resolved++;

    const fe = await riResolve.findAndEnrichContacts({
      organizationId: pr.organization_id, apolloOrgId: decision.org.apollo_org_id,
    }, { queryFn });
    spent.credits += fe.credits_used || 0;
    for (const err of fe.errors || []) report.failed.push({ nct_id: study.nct_id, stage: 'enrich', error: err });
    report.contacts_found += fe.contacts.length;

    if (!fe.contacts.length) {
      // The organization is real and now in the CRM; Apollo simply has nobody for it
      // under the two role filters. That is a finished, correct outcome.
      state = 'done';
      finding = `Resolved ${decision.org.name} (${decision.org.primary_domain}); Apollo returned no `
        + 'procurement or R&D/CMC contacts, so no outreach was drafted.';
      evidence.contacts = 0;
      return spent;
    }

    // ── Ownership: claim each enriched contact as THIS company's prospect ──────
    //
    // This is what makes a discovered contact visible to a human. The directory rows
    // (research_organizations, research_contacts) are global by design — the Apollo keys are
    // UNIQUE on the real-world identity and re-enriching one person per company would spend a
    // credit to store a fact we already hold — so a company-scoped read has nothing to filter on
    // until the RELATIONSHIP is recorded. Before this existed the worklist withheld discovered
    // prospects entirely rather than risk showing another company's.
    //
    // Claimed for every enriched contact, not only the ones that get a draft: a verified contact
    // with no pitch yet is a real state with a real next action ("draft outreach"), and dropping it
    // here would mean enrichment we paid for never reaching anybody.
    //
    // Never fatal. A failed claim costs visibility, not the work: the draft below still lands, and
    // the contact shows up in the founder's unowned-contact queue instead of silently vanishing.
    let claimed = 0;
    for (const c of fe.contacts) {
      try {
        const row = (await queryFn(
          'SELECT id FROM research_contacts WHERE apollo_contact_id=$1', [c.apollo_contact_id]
        )).rows[0];
        if (!row) continue;
        const res = await scope.claimProspect(ctx, {
          contactId: row.id, organizationId: pr.organization_id, studyId: study.id,
          ownershipBasis: 'discovery_run', establishedBy: AGENT,
        }, deps);
        if (res.claimed) claimed++;
      } catch (e) {
        report.failed.push({ nct_id: study.nct_id, stage: 'claim_prospect', error: e.message });
      }
    }
    evidence.prospects_claimed = claimed;

    // ── Campaign preparation: one draft per contact. Drafted, never sent ────────
    const molecules = study.molecules || [];
    let drafted = 0;
    for (const c of fe.contacts) {
      const gen = await riOutreach.generateOutreach(
        study, { ...c, organization_name: decision.org.name }, molecules
      );
      spent.usd += costOf(gen.usage);
      if (gen.error) { report.failed.push({ nct_id: study.nct_id, stage: 'draft', error: gen.error }); continue; }
      if (gen.skipped) continue; // nothing actionable to pitch this contact

      const row = (await queryFn('SELECT id FROM research_contacts WHERE apollo_contact_id=$1', [c.apollo_contact_id])).rows[0];
      if (!row) { report.failed.push({ nct_id: study.nct_id, stage: 'draft', error: `contact row missing for ${c.apollo_contact_id}` }); continue; }

      await queryFn(
        // company_id records the AUTHOR of the pitch on the row itself rather than leaving it to be
        // inferred through the prospect, so releasing a prospect later cannot move authorship of a
        // commercial act that already happened. It is set in the DO UPDATE too, which adopts a
        // pre-ownership NULL row the first time this company re-drafts it.
        `INSERT INTO research_outreach
           (id, study_id, contact_id, subject, body, referenced_molecules, generation_prompt_version, model, generated_at, company_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW(),$9)
         ON CONFLICT (study_id, contact_id) DO UPDATE SET
           subject=EXCLUDED.subject, body=EXCLUDED.body, referenced_molecules=EXCLUDED.referenced_molecules,
           generation_prompt_version=EXCLUDED.generation_prompt_version, model=EXCLUDED.model,
           generated_at=NOW(), company_id=EXCLUDED.company_id`,
        [crypto.randomUUID(), study.id, row.id, gen.subject, gen.body,
         JSON.stringify(gen.referenced_molecules || []), gen.prompt_version, gen.model, ctx.companyId]
      );
      drafted++;
    }
    report.drafts_prepared += drafted;
    evidence.contacts = fe.contacts.length;
    evidence.drafts = drafted;
    finding = `Resolved ${decision.org.name} (${decision.org.primary_domain}) from sponsor `
      + `"${study.lead_sponsor_name}" by ${decision.reason}; enriched ${fe.contacts.length} contact(s); `
      + `prepared ${drafted} draft(s). HELD — nothing sent.`;
    return spent;
  } catch (e) {
    report.failed.push({ nct_id: study.nct_id, stage: 'study', error: e.message });
    state = 'unknown';
    finding = `Faulted while working ${study.nct_id}: ${e.message}`;
    return spent;
  } finally {
    // Settled on every path, including the throw. An unsettled held claim blocks the
    // study until its lease expires, which would look like "the pipeline ignores it".
    try {
      await registry.settleWork(ctx, {
        subjectType: 'opportunity', subjectId: study.id, purpose: 'enrich',
        window: registry.ONCE, sessionId, state,
        finding: state === 'released' ? undefined : (finding || `Worked ${study.nct_id}`),
        evidence,
      }, deps);
    } catch (_) { /* settling must never mask the outcome above */ }
  }
}

/**
 * Walk the discovered demand and work it into the commercial chain.
 *
 * Never throws. Returns a report; `worked:false` with a `refusal` is a legitimate and
 * expected outcome (a stop in force, no company context, an unreadable table).
 */
async function runDemandPipeline({
  companyId, sessionId = null, maxStudies = DEFAULT_MAX_STUDIES,
  maxCredits = envNum('DEMAND_PIPELINE_MAX_CREDITS', DEFAULT_MAX_CREDITS),
  maxUsd = envNum('DEMAND_PIPELINE_MAX_USD', DEFAULT_MAX_USD),
  now = Date.now(), deps = {},
} = {}) {
  const queryFn = deps.query || query;
  if (!companyId) return { worked: false, refusal: 'no_company_id' };

  const ctx = Object.freeze({ companyId });
  try { assertContext(ctx); } catch (e) { return { worked: false, refusal: 'bad_context', detail: e.message }; }

  // Kill switch first. checkStopped manufactures a synthetic global stop when the stop
  // table is unreadable, so "I do not know whether I am stopped" refuses — which
  // matters more here than anywhere, because the next step spends money.
  const stop = await stopAffecting(deps);
  if (stop) {
    autonomy.recordRefusal({
      stop, what: `${AGENT}: run refused`,
      detail: `a stop applies to ${stop.scope_type || 'global'}:${stop.scope_key || '*'}`
        + (stop.unknown ? ' (kill state unreadable — treated as stopped)' : ''),
      deps,
    });
    return { worked: false, refusal: 'stopped', stop_unknown: stop.unknown === true,
      scope: `${stop.scope_type || 'global'}:${stop.scope_key || '*'}` };
  }

  const sid = sessionId || `dp-${companyId}-${new Date(now).toISOString().slice(0, 10)}`;
  const report = {
    worked: true, agent: AGENT, session_id: sid, company_id: companyId,
    day: new Date(now).toISOString().slice(0, 10),
    candidates_state: 'counted', candidates: 0, considered: 0,
    organizations_resolved: 0, contacts_found: 0, drafts_prepared: 0, approvals: null,
    queued: [], skipped: [], failed: [],
    credits_used: 0, est_cost_usd: 0,
    max_studies: maxStudies, max_credits: maxCredits, max_usd: maxUsd,
    fuse: null, stopped_midrun: false,
    outbound_actions: 0,
    note: 'Drafts are prepared and HELD. Nothing in this module can send: it holds no '
      + 'transport, and no sender reads research_outreach.',
  };

  try {
    await registry.registerSession(ctx, {
      sessionId: sid, kind: 'cron', label: 'ABIOZEN Demand Pipeline', agent: AGENT,
    }, deps);

    // Over-fetch so ranking has something to choose between. Working the top 5 of 5 is
    // not prioritisation; working the top 5 of 40 is.
    const loaded = await loadCandidates({ limit: Math.max(maxStudies * 8, 40), queryFn });
    report.candidates_state = loaded.state;
    if (loaded.state !== 'counted') {
      report.failed.push({ stage: 'load', error: loaded.error, code: loaded.code });
      return report;
    }
    report.candidates = loaded.studies.length;

    const ranked = rankStudies(loaded.studies);
    report.considered = ranked.length;

    for (const study of ranked.slice(0, maxStudies)) {
      // Re-check between studies: a stop issued mid-run must stop the NEXT spend, not
      // merely be noticed afterwards.
      const midStop = await stopAffecting(deps);
      if (midStop) { report.stopped_midrun = true; break; }

      if (report.credits_used >= maxCredits) { report.fuse = 'apollo_credits'; break; }
      // Checked BEFORE the study, against the worst case it could add, so the fuse
      // trips before the overspend rather than reporting it.
      if (report.est_cost_usd >= maxUsd) { report.fuse = 'model_cost'; break; }

      const spent = await workStudy(ctx, study, { sessionId: sid, report, queryFn, deps });
      report.credits_used += spent.credits;
      report.est_cost_usd += spent.usd;
    }

    report.est_cost_usd = Number(report.est_cost_usd.toFixed(4));

    // ── THE NEXT TASK, INITIATED BY THIS ONE (DIRECTIVE §4) ──────────────────
    //
    // Up to here the run writes HELD drafts into research_outreach. Something has to turn a held
    // draft into an approval item a human can act on, and until now NOTHING DID: grep found
    // prepareOutreachApprovals with zero callers anywhere. The cron would have written drafts four
    // times a day, for ever, and they would have accumulated unprepared while the pipeline
    // reported success — precisely the "disconnected automations" and "manual transfer between
    // agents" §4 forbids, and invisible because every individual piece worked.
    //
    // ── WHERE THE AUTHORITY AND THE RUN COME FROM ─────────────────────────────
    //
    // An approval attaches to a RUN (office_approvals.run_id is NOT NULL with a composite FK), an
    // office run attaches to an OBJECTIVE, and run-ledger.js says why in as many words: company_id
    // and objective_id "must arrive together or MATCH FULL refuses the row… an agent does not get
    // to choose which company it acts for".
    //
    // So this does not invent either. The CAMPAIGN is the founder's authorization to send, and it
    // names the objective it serves — so the campaign supplies both the authority and the
    // objective, and beginObjectiveRun derives the company from that objective. Nothing here
    // chooses a tenant, an objective or an authorization.
    //
    // The first draft of this wiring passed `ctx.runId`, which the pipeline's context does not
    // have — it is `Object.freeze({ companyId })`. Every run would have refused `no_run_id` while
    // looking wired. Caught by reading the context, not by a test.
    //
    // THE HOLD IS UNAFFECTED. Preparation creates an approval row and freezes a payload; it holds
    // no transport, and the executor that could transmit still has no caller. What changes is that
    // the work arrives in front of a person instead of stopping in a table.
    //
    // Deliberately LAST and deliberately NON-FATAL: a run that discovered and drafted successfully
    // must not report failure because preparation declined, and declining is the COMMON case until
    // the founder creates and activates an objective and a campaign.
    try {
      const camp = deps.campaign || campaign;
      const sole = await camp.resolveSoleActiveCampaign(ctx, deps);
      if (sole.refusal) {
        // Not an error. "No campaign is active" is the correct state before the founder authorizes
        // one, reported BY NAME so a reader sees why nothing was prepared rather than inferring it
        // from a zero.
        report.approvals = { prepared: 0, refusal: sole.refusal, detail: sole.detail };
      } else if (!sole.campaign.objective_id) {
        report.approvals = { prepared: 0, refusal: 'campaign_without_objective',
          campaign_id: sole.campaign.id,
          detail: 'an approval must attach to a run, and an office run must attach to an objective. '
            + 'This campaign names none, so there is no run to hang the approval on.' };
      } else {
        const { beginObjectiveRun } = deps.run || require('../../office/run');
        const { objectiveIntentKey } = require('../../runs');
        // The default key is one run per workflow per objective per DAY, which would let only the
        // first of the four scheduled pipeline runs prepare anything — runs 2, 3 and 4 would come
        // back `duplicate_intent` and prepare nothing, including for drafts run 1 never saw.
        //
        // The session id does NOT fix that: `sid` is `dp-<company>-<date>`, which is day-scoped
        // too, so keying on it collapses the four runs exactly as the default does. A test caught
        // that after the comment here had already claimed otherwise.
        //
        // The minute of this invocation is the discriminator. The four cron slots (03:37, 09:37,
        // 15:37, 21:37 CST) are distinct, and two runs inside the same minute DO collapse — which
        // is right, because they would be sweeping the same held drafts. Preparation is idempotent
        // per draft anyway (`ap-outreach-<id>`, unique-violation → already_prepared), so a
        // collapsed duplicate costs nothing but a named refusal.
        const minuteSlot = new Date(now).toISOString().slice(11, 16).replace(':', '');
        const intentKey = `${objectiveIntentKey(WORKFLOW, sole.campaign.objective_id)}:${minuteSlot}`;

        const begun = await beginObjectiveRun({
          objectiveId: sole.campaign.objective_id,
          trigger: 'cron', triggerDetail: AGENT, workflow: WORKFLOW, agent: AGENT,
          maxRuntimeMinutes: 10, intentKey,
        }, deps);

        if (begun.duplicate) {
          report.approvals = { prepared: 0, refusal: 'duplicate_intent', intentKey: begun.intentKey,
            detail: 'a preparation run for this session already exists' };
        } else {
          // ── THE RUN MUST BE CLOSED, ON BOTH PATHS ──────────────────────────
          //
          // beginObjectiveRun leaves the run in a non-terminal state. Opening one and walking away
          // leaks it: `uq_agent_runs_one_active` is there to stop a second live run of the same
          // workflow against the same objective, and the recovery sweep treats a non-terminal run
          // past its runtime declaration as hung. So an unclosed run here would not be cosmetic —
          // from the SECOND pipeline run onward, preparation could be refused or recovered as
          // stale, and the chain would look like it was working.
          //
          // procurement-rfq.js, the only other caller of beginObjectiveRun in this codebase,
          // finishes on both paths for exactly this reason. This mirrors it.
          const L = (deps && deps.ledger)
            || require('../../run-ledger').ledger({ query: (deps && deps.query) || undefined });
          try {
            const prep = await (deps.bridge || bridge).prepareOutreachApprovals({
              companyId: begun.context.companyId,
              objectiveId: begun.context.objectiveId,
              runId: begun.context.runId,
              campaignId: sole.campaign.id,
              ownerUserId: sole.campaign.sender_user_id || null,
              deps,
            });
            report.approvals = { ...prep, run_id: begun.context.runId };
            // A governed REFUSAL is the system working, not the run failing — a refused
            // preparation filed its reason and the run completed normally.
            try { await L.finish(begun.context.runId, {}); } catch (_) { /* never fatal */ }
          } catch (e) {
            try { await L.finish(begun.context.runId, { error: e.message }); } catch (_) { /* never fatal */ }
            throw e;
          }
        }
      }
    } catch (e) {
      report.approvals = { prepared: 0, refusal: 'preparation_faulted', detail: e.message };
      report.failed.push({ stage: 'approvals', error: e.message });
    }
  } catch (e) {
    report.failed.push({ stage: 'run', error: e.message });
  } finally {
    try { await registry.endSession(ctx, { sessionId: sid }, deps); } catch (_) { /* never fatal */ }
    try {
      await logAgentActivity({
        agent_name: AGENT, action_type: 'pipeline',
        reasoning: `Worked ${report.organizations_resolved} discovered studies into the commercial chain`,
        output_summary: `considered=${report.considered} resolved=${report.organizations_resolved} `
          + `contacts=${report.contacts_found} drafts=${report.drafts_prepared} `
          + `queued=${report.queued.length} skipped=${report.skipped.length} failed=${report.failed.length} `
          + `credits=${report.credits_used} est=$${report.est_cost_usd} `
          + `approvals=${report.approvals ? (report.approvals.refusal || report.approvals.prepared) : 'not_reached'}`,
      });
    } catch (_) { /* logging must never break the run */ }
  }
  return report;
}

/**
 * Reconcile this module's own estimate against the ledger meteredCall writes.
 *
 * These two numbers SHOULD differ, and a reader who does not know why will read the
 * gap as a leak. The estimate above prices every call at STANDARD rates on purpose,
 * so the fuse over-states spend and trips early. llm_spend_log records what the
 * provider actually reported. Estimate ≥ ledger is the healthy direction.
 *
 * Ledger ABOVE estimate is the finding worth acting on: it means tokens were spent
 * that this run did not attribute to itself.
 *
 * `unknown_cost` is reported alongside the total and is NOT optional detail. A call
 * the provider returned no usage for writes cost_known=FALSE and a NULL cost_usd,
 * which SUM() skips — so a ledger total with unknown_cost > 0 UNDERSTATES real spend,
 * and reading it as the truth is how a budget drifts while its dashboard looks calm.
 * cost_estimated_usd carries the worst case for exactly those rows.
 *
 * The timestamp column is `at`, not created_at. Getting that wrong does not fail
 * loudly: Postgres raises 42703, this returns state:'absent', and reconciliation
 * reads as "the table isn't there" forever. Worth the sentence.
 */
async function reconcile({ day, agent = 'research-intelligence', queryFn = query } = {}) {
  const d = day || new Date().toISOString().slice(0, 10);
  try {
    const r = await queryFn(
      `SELECT workflow,
              COUNT(*)::int                                      AS calls,
              COUNT(*) FILTER (WHERE ok)::int                    AS ok_calls,
              COUNT(*) FILTER (WHERE NOT cost_known)::int        AS unknown_cost,
              COALESCE(SUM(cost_usd), 0)                         AS ledger_usd,
              COALESCE(SUM(cost_estimated_usd), 0)               AS estimated_usd
         FROM llm_spend_log
        WHERE agent = $2
          -- A UTC day, explicitly: d is a UTC date, and a bare $1::date boundary is midnight in the
          -- SESSION's timezone, so on a session that is not UTC the evening's rows fell outside the day.
          AND at >= ($1::date::timestamp AT TIME ZONE 'UTC') AND at < (($1::date + 1)::timestamp AT TIME ZONE 'UTC')
        GROUP BY workflow ORDER BY workflow`,
      [d, agent]
    );
    return { state: 'counted', day: d, agent, rows: r.rows || [] };
  } catch (e) {
    const code = e && e.code;
    return { state: (code === '42P01' || code === '42703') ? 'absent' : 'unreadable', day: d, agent, error: e.message, code: code || null };
  }
}

module.exports = { runDemandPipeline, reconcile, loadCandidates, workStudy, AGENT, WORKFLOW,
  DEFAULT_MAX_STUDIES, DEFAULT_MAX_CREDITS, DEFAULT_MAX_USD };
