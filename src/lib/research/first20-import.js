'use strict';

// ── IMPORTING THE FIRST-20 PROSPECTS THROUGH THE APPLICATION ────────────────
//
// Owner directive 2026-12-13: "Persist all fourteen organizations, twenty-three contacts, ten
// campaign recipients and associated outreach drafts in staging. Provide one simple authenticated
// founder action to initiate the import. Verify persistence and idempotency."
//
// One authenticated POST runs this. No request body: the dataset is committed code
// (first20-dataset.js), so the founder action is a single call with nothing to paste and nothing to
// get wrong, and what gets written is reviewable in git rather than in a payload.
//
// ── IDEMPOTENT, AND MEASURED RATHER THAN ASSERTED ───────────────────────────
//
// Every write is an upsert, and the function RETURNS created-vs-existing counts per table instead
// of a success flag. That is what makes idempotency checkable: run it twice and the second run must
// report zero created and the same totals. A function that returned {ok: true} both times would be
// indistinguishable from one that silently duplicated everything.
//
// Idempotence comes from database constraints, not from checking first:
//   research_organizations  ON CONFLICT (id)                         — id derived from domain+name
//   research_contacts       ON CONFLICT (id)                         — id derived from the address
//   research_prospects      the partial unique index, via claimProspect
//   research_outreach       ON CONFLICT (contact_id) WHERE study_id IS NULL
//
// That last target is the partial index added by non-study-outreach.js. It exists because Postgres
// treats NULLs as DISTINCT, so the table's original UNIQUE (study_id, contact_id) constrains
// nothing once study_id may be NULL — without the partial index this import would happily write a
// fresh draft per run, for ever.
//
// ── WHAT IT DELIBERATELY WILL NOT DO ────────────────────────────────────────
//
// It does not send. It writes drafts into research_outreach, which no sender reads — outreach.js
// calls that table "a manual-copy surface by design". The external communication HOLD is untouched
// and nothing here reaches a transport.
//
// It does not seed an address that the institution did not publish. Four organisations have the
// best evidence in the set and no readable address; their rows are written so the research is not
// lost, with no contact and no draft, and the reason travels in the metadata.
//
// It does not invent a clinical study. study_id stays NULL, which is why the schema correction had
// to come first.
//
// ── OWNERSHIP GOES THROUGH THE SCOPED ACCESSOR ──────────────────────────────
//
// research_prospects is a kernel table and check-office-scope-discipline.js refuses SQL against it
// outside src/lib/office/scope.js: "Company scoping lives in one file on purpose: a predicate
// written at the call site is a predicate somebody can forget." claimProspect already does exactly
// this, idempotently, and its id is random by design — a derived id collides with the RELEASED row
// on the primary key the moment a prospect is re-acquired.

const crypto = require('crypto');
// Two committed datasets share this one import (founder directive 2026-12-13 §1): the
// medicinal-chemistry list runs the initial campaign, the metabolomics list is preserved for a later
// one. Selecting by name from a closed map means a caller cannot point the import at anything else.
const DATASETS = Object.freeze({
  metabolomics: { data: require('./first20-dataset'), draftKey: 'first20', version: 'first20-v2' },
  medchem: { data: require('./first20-medchem-dataset'), draftKey: 'first20-medchem', version: 'first20-medchem-v1' },
});
const DATASET_NAMES = Object.freeze(Object.keys(DATASETS));

const ACTOR = 'first20-import';

const derivedId = (kind, key) => `${kind}_${crypto.createHash('sha1').update(key).digest('hex').slice(0, 20)}`;
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// ── COMPANY CONTEXT IS NOT A PARAMETER, AND THAT IS DELIBERATE ──────────────
//
// The first version of this module looked the company up itself and handed claimProspect a plain
// { companyId }. assertContext refused it: "company context must be the frozen object from
// resolveCompanyContext". src/lib/office/context.js explains why, and the reasoning is better than
// my shortcut was — "an agent does not get to choose which company it is acting for", enforced
// structurally rather than defensively: resolveCompanyContext HAS NO COMPANY PARAMETER, so a
// hostile company_id in agent-supplied JSON has nowhere to go. A validation check would have been
// weaker, because it could be relaxed by a later caller with a reason.
//
// So this function takes the frozen ctx and never resolves a company. The caller opens an
// objective run (beginObjectiveRun derives the company from the stored objective and nowhere else)
// and passes what that returns. The company lookup this module used to carry is gone, which is the
// right outcome: there is now exactly one way the kernel learns which company it is acting for.

/**
 * @param {object} args  { ctx, query, scope }. ctx is the FROZEN context from beginObjectiveRun;
 *                       query and scope are injected so the route and the checks share one path.
 * @returns {Promise<object>} per-table created/existing counts, plus the held and rejected rows.
 */
async function importFirst20({ ctx, query, scope, dataset = 'metabolomics' } = {}) {
  const chosen = DATASETS[dataset];
  if (!chosen) throw new Error(`unknown_dataset: ${dataset} (expected one of ${DATASET_NAMES.join(', ')})`);
  const DATASET = chosen.data;
  const q = query || require('../db').query;
  const SCOPE = scope || require('../office/scope');
  // VALIDATE BEFORE WRITING ANYTHING. A truthy ctx.companyId is not the same as a valid context,
  // and the difference was not theoretical: the first version of this function checked only that
  // the field existed, so a hand-built { companyId } passed, the first organisation and contact
  // were written, and the refusal came later from claimProspect's assertContext — leaving a partial
  // import behind a guard that looked like it had refused. The count caught it: 13 created of 14,
  // with 14 in the table. assertContext is the same check the kernel applies, run here first so
  // nothing is written on a context the kernel will reject.
  require('../office/context').assertContext(ctx);

  const counts = {
    dataset,
    companyId: ctx.companyId,
    objectiveId: ctx.objectiveId || null,
    runId: ctx.runId || null,
    organizations: { created: 0, existing: 0 },
    contacts: { created: 0, existing: 0 },
    prospects: { claimed: 0, alreadyOwned: 0 },
    drafts: { created: 0, existing: 0 },
    held: DATASET.heldOrgs().length,
    rejected: DATASET.REJECTED.length,
    sent: 0,                 // always zero: this path has no transport
  };

  for (const org of DATASET.ORGS) {
    const orgId = derivedId('ro', `${org.domain}|${org.name}`);

    // Provenance lives in resolution_metadata, already a JSON column meant for "how this org was
    // resolved". research_contacts has no equivalent, so each contact's own provenance nests here.
    const metadata = JSON.stringify({
      discovered_by: ACTOR,
      source_url: org.source,
      read_on: DATASET.READ_ON,
      requirement_basis: org.basis,
      commercial_relevance: org.relevance,
      campaign_tier: org.tier,
      contacts: org.contacts.map((c) => ({
        name: c.name, email: c.email, address_obtained: c.how, sendable: !!c.sendable,
        read_on: DATASET.READ_ON, source_url: org.source,
      })),
    });

    const o = await q(
      `INSERT INTO research_organizations
         (id, normalized_name, display_name, primary_domain, website_url, resolution_metadata, created_at, last_enriched_at)
       VALUES ($1,$2,$3,$4,$5,$6,NOW(),NOW())
       ON CONFLICT (id) DO UPDATE SET resolution_metadata = EXCLUDED.resolution_metadata, last_enriched_at = NOW()
       RETURNING (xmax = 0) AS inserted`,
      [orgId, slug(org.name), org.name, org.domain, `https://${org.domain}`, metadata],
    );
    // xmax = 0 distinguishes an INSERT from an ON CONFLICT UPDATE. Without it a re-run would report
    // everything as created and idempotency would be unverifiable.
    if ((o.rows[0] || {}).inserted) counts.organizations.created += 1; else counts.organizations.existing += 1;

    for (const contact of org.contacts) {
      if (!contact.email) continue;   // held: no address the institution published
      const contactId = derivedId('rc', contact.email.toLowerCase());
      const [first, ...rest] = contact.name.split(' ');

      const c = await q(
        `INSERT INTO research_contacts
           (id, organization_id, full_name, first_name, last_name, title, email, email_status, role_category, enriched_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'unverified',$8,NOW(),NOW())
         ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, organization_id = EXCLUDED.organization_id, enriched_at = NOW()
         RETURNING (xmax = 0) AS inserted`,
        [contactId, orgId, contact.name, first, rest.join(' ') || null, contact.title, contact.email, contact.role],
      );
      if ((c.rows[0] || {}).inserted) counts.contacts.created += 1; else counts.contacts.existing += 1;

      // email_status is 'unverified' on every row. Published by the institution beats a broker's
      // guess, but it is not a deliverability check and 'verified' here means a provider verified
      // it. Writing 'verified' because we trust the source would make one column mean two things.

      const claim = await SCOPE.claimProspect(ctx, {
        contactId,
        organizationId: orgId,
        studyId: null,
        ownershipBasis: 'discovery_run',
        establishedBy: ACTOR,
        note: `First-20 institutional pilot. ${org.relevance}`,
      });
      if (claim && claim.claimed) counts.prospects.claimed += 1; else counts.prospects.alreadyOwned += 1;
    }

    // The draft, for the one sendable contact on this organisation.
    //
    // THE SENDABILITY CONDITION IS PART OF THE TEST, not just `org.draft`. It used to read
    // `if (org.draft)`, which drafts to an address even after that address has been withheld —
    // on 2026-12-15 two were withheld because their provenance could not support the
    // institution-published attestation, and this still produced drafts addressed to them.
    //
    // Those drafts were inert: the send gate reads the contact's LIVE email_status and an
    // unattested row is refused. But a draft addressed to an address we have decided not to
    // write to should not exist, and `dataset.sendable()` already encodes exactly this
    // condition — `o.draft && o.contacts.some((c) => c.sendable)` — so the import now matches it
    // rather than approximating it.
    if (org.draft && (org.contacts || []).some((c) => c.sendable)) {
      const draftContactId = derivedId('rc', org.draft.to.toLowerCase());
      const d = await q(
        `INSERT INTO research_outreach
           (id, study_id, contact_id, subject, body, generation_prompt_version, model, company_id, generated_at)
         VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, NOW())
         ON CONFLICT (contact_id) WHERE study_id IS NULL
         DO UPDATE SET subject = EXCLUDED.subject, body = EXCLUDED.body, generated_at = NOW()
         RETURNING (xmax = 0) AS inserted`,
        [derivedId('rout', `${chosen.draftKey}|${org.draft.to.toLowerCase()}`), draftContactId,
          org.draft.subject, `${org.draft.body}\n\n${DATASET.FOOTER}`,
          chosen.version, 'human-authored', ctx.companyId],
      );
      if ((d.rows[0] || {}).inserted) counts.drafts.created += 1; else counts.drafts.existing += 1;
    }
  }

  return counts;
}

module.exports = { importFirst20, DATASET_NAMES };
