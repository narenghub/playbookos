// ── MIGRATION v4 — THE FEDERAL OPPORTUNITY TRACKER ───────────────────────────
//
//   2026-11-06.opportunities.v4   ·   NOT APPLIED TO PRODUCTION
//
// Ruling 21 priority 1: a centralized opportunity table with the fields a person actually needs to
// decide whether to bid, importable from CSV and from individual solicitation URLs, exportable to
// something Excel opens correctly, filterable, and with duplicates and amendments detected without
// losing history.
//
// ── WHY A NEW TABLE AND NOT `solicitations` ──────────────────────────────────
//
// `solicitations` is live in production, is written by the connector path, and carries a
// seven-kind record_kind with exactly one biddable value. Bolting fourteen federal procurement
// columns onto it would mean an ALTER on a live table for a tracker that has never run, and would
// mix connector-ingested rows with human-imported ones in a table whose generated `response_open`
// column already decides biddability.
//
// So the tracker gets its own table. The cost is that two tables describe solicitations; the
// benefit is that the live one is untouched and this one can be dropped wholesale if the tracker
// turns out to be the wrong shape. When the tracker is proven, the right move is to merge them
// deliberately, not to have pre-merged them on a guess.
//
// ── AMENDMENTS: EVERY VERSION IS A ROW ───────────────────────────────────────
//
// Ruling 21 item 5 — detect amendments "without losing historical versions". A federal
// solicitation gets amended, and the amendment commonly supersedes and removes the prior text. The
// version we assessed a requirement against is the version an audit of that assessment needs.
//
// So every observed version is its own row, `version_seq` ascending, and exactly one row per
// solicitation number may be `is_current` — enforced by a partial unique index, not by convention.
// Re-importing identical content is idempotent (matched on content_hash) and does NOT create a
// version; genuinely changed content does.
'use strict';

// v9 adds the commercial-evidence columns on opportunity_proposals and the two constraints that
// bind an approval to the terms it approved. Additive and nullable; see the block at the end of DDL.
// v10 adds the structured no-bid fields on opportunity_bid_reviews. Additive and nullable.
const VERSION = '2026-12-12.opportunities.v10';

const CREATED_TABLES = Object.freeze([
  'opportunity_import_batches',
  'federal_opportunities',
  'opportunity_assessments',
  'opportunity_bid_reviews',
  'opportunity_duplicate_candidates',
  'opportunity_documents',
  'opportunity_assignments',
  'opportunity_verification_tasks',
  'opportunity_proposals',
  'opportunity_submissions',
]);

// Children first.
const ROLLBACK_ORDER = Object.freeze([
  // Children first. Submissions reference proposals, proposals reference opportunities, and every
  // one of those FKs is ON DELETE RESTRICT by design — so the order here is not cosmetic.
  'opportunity_submissions',
  'opportunity_proposals',
  'opportunity_verification_tasks',
  'opportunity_assignments',
  'opportunity_documents',
  'opportunity_duplicate_candidates',
  'opportunity_bid_reviews',
  'opportunity_assessments',
  'federal_opportunities',
  'opportunity_import_batches',
]);

// How a record reached us. There is no 'api' value: the SAM.gov API is unreachable and ruling 21
// item 1 says not to depend on it. When it works, adding a value is a one-line diff with a visible
// review; having the value now would imply a path that does not exist.
const IMPORT_SOURCES = Object.freeze(['csv', 'url', 'fixture']);

// Notice types as the federal procurement system actually uses them. 'award' and 'sources_sought'
// are NOT opportunities to bid on, and keeping them distinct is the whole reason this is an
// enumeration rather than free text: an award recorded as a solicitation is a closed contract
// presented as an open one.
const NOTICE_TYPES = Object.freeze([
  'solicitation',            // bid on this
  'combined_synopsis',       // bid on this
  'presolicitation',         // not yet biddable; watch
  'sources_sought',          // market research; a reply is not a bid
  'special_notice',          // informational
  'award',                   // already decided
  'justification',           // sole-source justification
  'intent_to_bundle',
  'unknown',                 // the source did not say; NEVER inferred
]);

// Only these two are biddable. Used by the generated column below.
const BIDDABLE_NOTICE_TYPES = Object.freeze(['solicitation', 'combined_synopsis']);

// Abiozen's business lines. DERIVED from v3's list rather than copied, because a second copy of a
// list that must agree is the defect that has already bitten this project twice (the permitted-role
// list that no code read, and the rotation list the test kept its own copy of).
//
// Ruling 15 named the fourth line "scientific intelligence". Ruling 21 priority 2 names it
// "scientific product supply and fulfillment". Those are not the same thing, so rather than pick
// one and silently drop the other, both are representable and the discrepancy is reported for you
// to settle. 'scientific_intelligence' is what v3 already has; 'scientific_fulfillment' is what
// ruling 21 asks the qualification engine to match against.
const V3_BUSINESS_LINES = require('./intake-schema').BUSINESS_LINES;
const BUSINESS_LINES = Object.freeze([...V3_BUSINESS_LINES, 'scientific_fulfillment']);

const VERDICTS = Object.freeze(['QUALIFIED', 'NOT_QUALIFIED', 'NEEDS_REVIEW']);
const EVIDENCE_BASES = Object.freeze(['real_registry', 'fixture']);

const list = (xs) => xs.map((x) => `'${x}'`).join(',');

const DDL = [
  // ── where a batch of records came from ──────────────────────────────────
  // Provenance is per batch as well as per record, so "where did these twelve rows come from"
  // has an answer that survives the file being deleted.
  `CREATE TABLE IF NOT EXISTS opportunity_import_batches (
     id              TEXT PRIMARY KEY,
     company_id      TEXT NOT NULL REFERENCES companies(id),
     source          TEXT NOT NULL,
     imported_by     TEXT NOT NULL,
     imported_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     -- For csv: the filename and the sha256 of the bytes, so the exact input is identifiable.
     -- For url: the URL fetched. For fixture: what the fixture represents and why it is not real.
     source_detail   TEXT NOT NULL,
     source_sha256   TEXT,
     row_count       INTEGER NOT NULL DEFAULT 0,
     accepted_count  INTEGER NOT NULL DEFAULT 0,
     rejected_count  INTEGER NOT NULL DEFAULT 0,
     notes           TEXT,
     CONSTRAINT opportunity_import_batches_source CHECK (source IN (${list(IMPORT_SOURCES)})),
     CONSTRAINT opportunity_import_batches_sha CHECK (source_sha256 IS NULL OR source_sha256 ~ '^[0-9a-f]{64}$'),
     -- A fixture must say so in its own detail text. Ruling 21 priority 3: fixtures must be
     -- clearly labelled, and the label belongs on the data, not only in a report somebody reads once.
     CONSTRAINT opportunity_import_batches_fixture_is_labelled
       CHECK (source <> 'fixture' OR source_detail LIKE 'FIXTURE:%'),
     UNIQUE (id, company_id)
   )`,

  // ── the tracker itself ──────────────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS federal_opportunities (
     id                   TEXT PRIMARY KEY,
     company_id           TEXT NOT NULL REFERENCES companies(id),
     import_batch_id      TEXT NOT NULL,

     -- IDENTITY. solicitation_number is the federal identifier a human will search for and the
     -- key amendments arrive under. notice_id is SAM.gov's own per-notice id when the source
     -- gives one; it differs per amendment, which is why it cannot be the identity.
     solicitation_number  TEXT NOT NULL,
     notice_id            TEXT,

     -- VERSIONING. Every observed version is a row.
     version_seq          INTEGER NOT NULL DEFAULT 1,
     is_current           BOOLEAN NOT NULL DEFAULT true,
     superseded_by        TEXT,
     content_hash         TEXT NOT NULL,

     -- THE FIELDS RULING 21 ITEM 2 ASKS FOR.
     title                TEXT NOT NULL,
     agency               TEXT,
     sub_agency           TEXT,
     office               TEXT,
     naics_code           TEXT,
     psc_code             TEXT,
     set_aside            TEXT,
     contract_type        TEXT,
     -- Estimated value is usually absent. NULL means the source did not say; it never means zero,
     -- which is why there is no DEFAULT 0 here.
     estimated_value_usd  NUMERIC(14,2),
     posted_date          DATE,
     response_deadline    TIMESTAMPTZ,
     -- Whether the source gave a time of day. A deadline rendered as midnight when the source said
     -- "2:00 PM Eastern" is a fourteen-hour lie, so the two cases are distinguishable.
     deadline_has_time    BOOLEAN NOT NULL DEFAULT false,
     deadline_source_text TEXT,
     notice_type          TEXT NOT NULL DEFAULT 'unknown',
     status               TEXT NOT NULL DEFAULT 'open',
     source_url           TEXT,
     description          TEXT,
     place_of_performance TEXT,

     -- DEADLINE CONFIRMATION. A deadline that a person has not confirmed is not one we act on.
     deadline_confirmed_by TEXT,
     deadline_confirmed_at TIMESTAMPTZ,

     first_seen_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     observed_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),

     -- Biddable is DERIVED and STORED, mirroring solicitations.response_open: a NULL anywhere
     -- yields false, so the safe answer is the default rather than something to maintain. An award
     -- can never be biddable however the rest of the row reads, and an unconfirmed deadline cannot
     -- make something biddable either.
     is_biddable          BOOLEAN GENERATED ALWAYS AS (
       COALESCE(is_current
                AND status = 'open'
                AND notice_type IN (${list(BIDDABLE_NOTICE_TYPES)})
                AND response_deadline IS NOT NULL
                AND deadline_confirmed_at IS NOT NULL, false)) STORED,

     CONSTRAINT federal_opportunities_batch_fk
       FOREIGN KEY (import_batch_id, company_id)
       REFERENCES opportunity_import_batches(id, company_id) MATCH FULL,
     CONSTRAINT federal_opportunities_notice_type CHECK (notice_type IN (${list(NOTICE_TYPES)})),
     CONSTRAINT federal_opportunities_status
       CHECK (status IN ('open','closed','awarded','cancelled','archived','unknown')),
     CONSTRAINT federal_opportunities_hash CHECK (content_hash ~ '^[0-9a-f]{64}$'),
     CONSTRAINT federal_opportunities_version CHECK (version_seq >= 1),
     -- NAICS is six digits, PSC is four characters. A malformed code is worse than an absent one,
     -- because it will be filtered on.
     CONSTRAINT federal_opportunities_naics CHECK (naics_code IS NULL OR naics_code ~ '^[0-9]{6}$'),
     CONSTRAINT federal_opportunities_psc CHECK (psc_code IS NULL OR psc_code ~ '^[0-9A-Z]{4}$'),
     CONSTRAINT federal_opportunities_value CHECK (estimated_value_usd IS NULL OR estimated_value_usd >= 0),
     CONSTRAINT federal_opportunities_title_present CHECK (length(btrim(title)) > 0),
     CONSTRAINT federal_opportunities_solnum_present CHECK (length(btrim(solicitation_number)) > 0),
     -- A person and a time, or neither.
     CONSTRAINT federal_opportunities_deadline_confirmation
       CHECK ((deadline_confirmed_by IS NULL) = (deadline_confirmed_at IS NULL)),
     -- You cannot confirm a deadline that is not recorded.
     CONSTRAINT federal_opportunities_cannot_confirm_absent_deadline
       CHECK (deadline_confirmed_at IS NULL OR response_deadline IS NOT NULL),
     -- A superseded row is not current, and a current row supersedes nothing.
     CONSTRAINT federal_opportunities_supersession
       CHECK ((superseded_by IS NULL) = is_current),
     UNIQUE (company_id, solicitation_number, version_seq),
     -- Re-importing identical bytes must be idempotent, so the same content cannot land twice.
     UNIQUE (company_id, solicitation_number, content_hash),
     UNIQUE (id, company_id)
   )`,

  // Exactly one current version per solicitation, enforced by the database rather than by whichever
  // code path happens to do the demotion.
  `CREATE UNIQUE INDEX IF NOT EXISTS federal_opportunities_one_current
     ON federal_opportunities (company_id, solicitation_number) WHERE is_current`,

  // The filters ruling 21 item 4 asks for, indexed so the tracker stays usable as rows accumulate.
  `CREATE INDEX IF NOT EXISTS federal_opportunities_by_deadline
     ON federal_opportunities (company_id, response_deadline) WHERE is_current`,
  `CREATE INDEX IF NOT EXISTS federal_opportunities_by_agency
     ON federal_opportunities (company_id, agency) WHERE is_current`,
  `CREATE INDEX IF NOT EXISTS federal_opportunities_by_naics
     ON federal_opportunities (company_id, naics_code) WHERE is_current`,

  // ── the qualification verdict ───────────────────────────────────────────
  // Ruling 21 priority 2. Separate table, because an assessment is a dated opinion about a version
  // of an opportunity and the opportunity is a fact about the world. Keeping them in one row would
  // make re-assessing an amendment overwrite the assessment of the version it superseded.
  `CREATE TABLE IF NOT EXISTS opportunity_assessments (
     id                   TEXT PRIMARY KEY,
     company_id           TEXT NOT NULL REFERENCES companies(id),
     opportunity_id       TEXT NOT NULL,
     assessed_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     assessed_by          TEXT NOT NULL,
     verdict              TEXT NOT NULL,
     -- Which of Abiozen's four lines the opportunity would be served by, if any.
     business_lines       TEXT[] NOT NULL DEFAULT '{}',
     -- Why, and what is missing. Both are arrays because a verdict with one reason is usually a
     -- verdict that stopped looking.
     reasons              TEXT[] NOT NULL DEFAULT '{}',
     missing_requirements TEXT[] NOT NULL DEFAULT '{}',
     -- Evidence actually relied on, by id in verified_capabilities. An empty array with a
     -- QUALIFIED verdict is refused below: that is the failure mode this whole project guards.
     evidence_capability_ids TEXT[] NOT NULL DEFAULT '{}',
     -- RULING 22 ITEM 1. Which registry the verdict was computed against. A demonstration run uses
     -- fixture evidence, and a fixture verdict must never be able to masquerade as the company's
     -- position. Labelling it in the UI is not enough: the label is the first thing lost when a
     -- row is copied into a spreadsheet, a screenshot or a board pack.
     --
     -- So the database refuses. A QUALIFIED verdict may only exist on the real registry, and the
     -- caller must declare the basis — there is no default, because a default is what a
     -- demonstration script would silently inherit.
     evidence_basis       TEXT NOT NULL,
     notes                TEXT,
     CONSTRAINT opportunity_assessments_opp_fk
       FOREIGN KEY (opportunity_id, company_id)
       REFERENCES federal_opportunities(id, company_id) MATCH FULL ON DELETE RESTRICT,
     CONSTRAINT opportunity_assessments_verdict CHECK (verdict IN (${list(VERDICTS)})),
     CONSTRAINT opportunity_assessments_basis CHECK (evidence_basis IN ('real_registry','fixture')),
     -- THE CONTROL: a fixture pass cannot produce a QUALIFIED row at all.
     CONSTRAINT opportunity_assessments_fixture_can_never_qualify
       CHECK (verdict <> 'QUALIFIED' OR evidence_basis = 'real_registry'),
     -- RULING 21 PRIORITY 2, ENFORCED: no QUALIFIED without evidence and without a reason.
     -- "Do not mark Abiozen qualified without sufficient supporting evidence" is a constraint here
     -- and not a convention, because a convention is what the next deadline overrides.
     CONSTRAINT opportunity_assessments_qualified_needs_evidence CHECK (
       verdict <> 'QUALIFIED'
       OR (array_length(evidence_capability_ids, 1) >= 1
           AND array_length(reasons, 1) >= 1
           AND array_length(business_lines, 1) >= 1)),
     -- A NOT_QUALIFIED or NEEDS_REVIEW verdict must say why. An unexplained refusal is as useless
     -- to a human reviewer as an unevidenced approval.
     CONSTRAINT opportunity_assessments_negative_needs_reason CHECK (
       verdict = 'QUALIFIED' OR array_length(reasons, 1) >= 1),
     -- An assessment is never an authorization. fulfillment_authorizations (v3) is the only place
     -- a human commits the company, and it has its own trigger-enforced guard. There is
     -- deliberately no column here that could be mistaken for one.
     UNIQUE (id, company_id)
   )`,

  `CREATE INDEX IF NOT EXISTS opportunity_assessments_latest
     ON opportunity_assessments (company_id, opportunity_id, assessed_at DESC)`,

  // ── possible duplicates across sources, for a human to decide ───────────
  // Ruling 21 item 5. Tier 3 of duplicate detection does NOT merge anything: two different
  // solicitation numbers that look alike may be a genuine reissue or two genuinely different
  // procurements, and the system is not entitled to that judgement. It records the suspicion.
  // ── RULING 22 ITEM 2 — THE EVIDENCE CLASS THE REGISTRY WAS MISSING ────────
  // v3 introduced evidence classes (indicative vs sufficient) on requirement_matches, and the
  // qualification engine was written against them. verified_capabilities — the live table — has
  // no such column: it has `kind` ('capability', 'accreditation', …), which says what a record IS,
  // not how strongly it is evidenced. The demo caught this by failing, which is better than the
  // engine quietly treating every live capability as sufficient.
  //
  // Added nullable and additive. NULL means the class has not been assessed, and the engine treats
  // an unclassified capability as NOT sufficient — absence must never qualify.
  `ALTER TABLE verified_capabilities ADD COLUMN IF NOT EXISTS evidence_class TEXT`,
  `ALTER TABLE verified_capabilities DROP CONSTRAINT IF EXISTS verified_capabilities_evidence_class_check`,
  `ALTER TABLE verified_capabilities ADD CONSTRAINT verified_capabilities_evidence_class_check
     CHECK (evidence_class IS NULL OR evidence_class IN (${list(require('./intake-schema').EVIDENCE_CLASSES)}))`,
  // The business line a capability serves, so the engine can look under the right one.
  `ALTER TABLE verified_capabilities ADD COLUMN IF NOT EXISTS business_line TEXT`,
  `ALTER TABLE verified_capabilities DROP CONSTRAINT IF EXISTS verified_capabilities_business_line_check`,
  `ALTER TABLE verified_capabilities ADD CONSTRAINT verified_capabilities_business_line_check
     CHECK (business_line IS NULL OR business_line IN (${list(BUSINESS_LINES)}))`,

  // ── RULING 22 ITEM 3 — THE HUMAN BID / NO-BID REVIEW ──────────────────────
  // Distinct from an assessment (what the engine concluded) and distinct from an authorization
  // (committing the company, which lives in fulfillment_authorizations with its own trigger).
  // This is the middle step the dashboard needs: a person's decision to pursue or drop, with a
  // reason, which is reversible and carries no commitment.
  `CREATE TABLE IF NOT EXISTS opportunity_bid_reviews (
     id              TEXT PRIMARY KEY,
     company_id      TEXT NOT NULL REFERENCES companies(id),
     opportunity_id  TEXT NOT NULL,
     decision        TEXT NOT NULL,
     decided_by      TEXT NOT NULL,
     decided_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     rationale       TEXT NOT NULL,
     -- v10: the evidence behind a no-bid. Also added by ALTER below, for databases that predate it.
     source_url              TEXT,
     eligibility_restriction TEXT,
     assessed_on             DATE,
     CONSTRAINT opportunity_bid_reviews_opp_fk
       FOREIGN KEY (opportunity_id, company_id)
       REFERENCES federal_opportunities(id, company_id) MATCH FULL ON DELETE RESTRICT,
     CONSTRAINT opportunity_bid_reviews_decision CHECK (decision IN ('bid','no_bid','undecided')),
     -- A decision with no reason is not reviewable, and 'no_bid' is the one most worth explaining.
     CONSTRAINT opportunity_bid_reviews_rationale CHECK (length(btrim(rationale)) >= 10),
     UNIQUE (id, company_id)
   )`,
  `CREATE INDEX IF NOT EXISTS opportunity_bid_reviews_latest
     ON opportunity_bid_reviews (company_id, opportunity_id, decided_at DESC)`,

  // ── RULING 22 ITEM 2 — A CAPABILITY CANNOT ACTIVATE ITSELF ────────────────
  // verified_capabilities already refuses a 'verified' row without evidence_source, verified_at,
  // verified_by, approval_id and valid_from. What it does not do is check that verified_by is a
  // REAL, ACTIVE, admin-tier person — the same gap the bid-authorization guard closed in v3.
  // A superuser connection bypasses GRANT, so a BEFORE trigger is the mechanism that works.
  `CREATE OR REPLACE FUNCTION prpa_capability_activation_guard() RETURNS TRIGGER AS $fn$
     DECLARE
       actor_role   TEXT;
       actor_active INTEGER;
     BEGIN
       IF NEW.verification_status IS DISTINCT FROM 'verified' THEN RETURN NEW; END IF;
       IF NEW.verified_by IS NULL OR NEW.approval_id IS NULL OR NEW.evidence_source IS NULL THEN
         RAISE EXCEPTION 'verified_capabilities: a verified capability needs evidence_source, verified_by and approval_id'
           USING ERRCODE = 'check_violation';
       END IF;
       SELECT role, is_active INTO actor_role, actor_active
         FROM users WHERE email = NEW.verified_by OR id = NEW.verified_by;
       IF actor_role IS NULL THEN
         RAISE EXCEPTION 'verified_capabilities: verified_by % is not a known user', NEW.verified_by
           USING ERRCODE = 'check_violation';
       END IF;
       IF actor_active IS DISTINCT FROM 1 THEN
         RAISE EXCEPTION 'verified_capabilities: % is not an active user', NEW.verified_by
           USING ERRCODE = 'check_violation';
       END IF;
       IF actor_role NOT IN (${list(['super_admin','admin'])}) THEN
         RAISE EXCEPTION 'verified_capabilities: role % may not activate a capability', actor_role
           USING ERRCODE = 'insufficient_privilege';
       END IF;
       RETURN NEW;
     END;
   $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_prpa_capability_activation_guard ON verified_capabilities`,
  `CREATE TRIGGER trg_prpa_capability_activation_guard
     BEFORE INSERT OR UPDATE ON verified_capabilities
     FOR EACH ROW EXECUTE FUNCTION prpa_capability_activation_guard()`,

  `CREATE TABLE IF NOT EXISTS opportunity_duplicate_candidates (
     id             TEXT PRIMARY KEY,
     company_id     TEXT NOT NULL REFERENCES companies(id),
     opportunity_id TEXT NOT NULL,
     other_id       TEXT NOT NULL,
     similarity     NUMERIC(4,3) NOT NULL,
     basis          TEXT NOT NULL,
     detected_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     resolved_by    TEXT,
     resolved_at    TIMESTAMPTZ,
     resolution     TEXT,
     CONSTRAINT opportunity_duplicate_candidates_a_fk
       FOREIGN KEY (opportunity_id, company_id)
       REFERENCES federal_opportunities(id, company_id) MATCH FULL ON DELETE RESTRICT,
     CONSTRAINT opportunity_duplicate_candidates_b_fk
       FOREIGN KEY (other_id, company_id)
       REFERENCES federal_opportunities(id, company_id) MATCH FULL ON DELETE RESTRICT,
     CONSTRAINT opportunity_duplicate_candidates_similarity
       CHECK (similarity > 0 AND similarity <= 1),
     CONSTRAINT opportunity_duplicate_candidates_not_self CHECK (opportunity_id <> other_id),
     CONSTRAINT opportunity_duplicate_candidates_resolution
       CHECK ((resolved_by IS NULL) = (resolved_at IS NULL)),
     CONSTRAINT opportunity_duplicate_candidates_resolution_value
       CHECK (resolution IS NULL OR resolution IN ('same_procurement','different_procurement','unclear')),
     UNIQUE (company_id, opportunity_id, other_id)
   )`,

  // ── THE ATTACHMENTS, AND THE TEXT THAT WAS ACTUALLY READ ────────────────
  //
  // Added v5, 2026-12-01. The notice body does not contain the solicitation. Measured on the live
  // index: "6505--Ramipril Capsules RFP" carries a FOUR-CHARACTER description. Every fact that
  // decides a bid lives in an attachment, including the real closing date — USGS 140G0226Q0047
  // states 4 September in its base document and closes 11 December after five amendments.
  //
  // `extracted_text` is stored rather than re-derived on demand, for three reasons: the route is
  // undocumented and may be withdrawn, so the text we have read is the text we keep; requirement
  // extraction and deadline evidence both read it and must read the SAME bytes; and an audit of a
  // bid decision needs the document as it was when the decision was taken, not as it is now.
  //
  // NOT NULL on sha256 is the amendment detector. The same resource re-fetched with a different
  // digest is a changed document, which is a thing agencies do without issuing an amendment.
  `CREATE TABLE IF NOT EXISTS opportunity_documents (
     id                 TEXT PRIMARY KEY,
     company_id         TEXT NOT NULL REFERENCES companies(id),
     opportunity_id     TEXT NOT NULL,
     notice_id          TEXT NOT NULL,
     resource_id        TEXT NOT NULL,
     filename           TEXT NOT NULL,
     -- From the FILENAME, not the text: 'amendment', 'statement_of_work', 'qa_attachment', etc.
     document_kind      TEXT NOT NULL,
     -- Amendment sequence, where the filename carries one. NULL is meaningful: deadline-evidence
     -- treats an unnumbered amendment as the earliest, because it cannot be shown to supersede a
     -- numbered one. A default of 0 or 1 here would silently promote it.
     amendment_sequence INTEGER,
     mime_type          TEXT,
     byte_size          BIGINT,
     sha256             TEXT NOT NULL,
     -- NULL text with a retrieved_at set means retrieval worked and extraction did not — a scanned
     -- PDF with no text layer, most often. Distinct from never having fetched it, which is the
     -- absence of the row. "Nothing to read" and "we did not read it" must stay distinguishable.
     extracted_text     TEXT,
     extraction_method  TEXT,
     extraction_error   TEXT,
     retrieved_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     superseded_at      TIMESTAMPTZ,
     CONSTRAINT opportunity_documents_kind_check
       CHECK (document_kind IN ('base_solicitation','amendment','statement_of_work',
                                'pricing_schedule','qa_attachment','evaluation_criteria',
                                'wage_determination','other')),
     -- An amendment sequence belongs only to an amendment. A sequence on a Q&A attachment is the
     -- '_0001' revision-suffix misread, which would inject a Q&A date into the amendment chain at
     -- governing standing.
     CONSTRAINT opportunity_documents_sequence_only_on_amendments
       CHECK (amendment_sequence IS NULL OR document_kind = 'amendment'),
     CONSTRAINT opportunity_documents_sequence_positive
       CHECK (amendment_sequence IS NULL OR amendment_sequence >= 0),
     -- Extraction either produced text or recorded why it did not. A row with neither is a silent
     -- gap, and a silent gap in document coverage is what makes a thin board look complete.
     CONSTRAINT opportunity_documents_extraction_accounted
       CHECK (extracted_text IS NOT NULL OR extraction_error IS NOT NULL),
     -- One current row per (company, resource). A re-fetch with a new digest supersedes rather
     -- than overwriting, so the version a decision was taken against survives.
     CONSTRAINT opportunity_documents_unique_current
       UNIQUE (company_id, resource_id, sha256)
   )`,

  `CREATE INDEX IF NOT EXISTS opportunity_documents_by_opportunity
     ON opportunity_documents (company_id, opportunity_id, document_kind)
   WHERE superseded_at IS NULL`,

  // ── v6 — WHO IS DOING THIS, AND BY WHEN ───────────────────────────────────
  //
  // Until now the pipeline could say an opportunity was relevant, what its deadline was, and what
  // was unproven about Abiozen's ability to perform it — and then nothing. The verification tasks
  // it produced existed only as the RETURN VALUE of opportunity-relevance.js and
  // requirement-matching.js: computed on every read, owned by nobody, due never, and gone the
  // moment the response was rendered.
  //
  // That is the same defect class as the rest of this file, in its purest form: a MEASUREMENT
  // standing in for the PROPERTY. "The system identifies what needs verifying" was true. "Anyone is
  // going to verify it" was never established, and the board gave no way to tell the two apart.
  //
  // The owner's standing rule is that missing evidence must generate a verification task rather
  // than an invented positive result. A task that is recomputed and discarded does not satisfy that
  // rule; it only satisfies the half of it that is easy to demonstrate.
  `CREATE TABLE IF NOT EXISTS opportunity_assignments (
     id              TEXT PRIMARY KEY,
     company_id      TEXT NOT NULL REFERENCES companies(id),
     opportunity_id  TEXT NOT NULL,
     -- What this person is on the hook for. Not a free-text job title: the board groups by it and a
     -- typo would silently create a second, empty column.
     responsibility  TEXT NOT NULL,
     assigned_to     TEXT NOT NULL,
     assigned_by     TEXT NOT NULL,
     assigned_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     -- A DATE, deliberately, and compared as a DATE everywhere. Five separate defects in this
     -- repository came from String(x).slice(0,10) on a value Postgres returns as a Date, which
     -- yields "Mon Mar 01" and then sorts by weekday name.
     due_on          DATE NOT NULL,
     status          TEXT NOT NULL DEFAULT 'open',
     -- Closing is an account of what happened, not a status flip. Enforced below.
     resolution      TEXT,
     resolved_at     TIMESTAMPTZ,
     CONSTRAINT opportunity_assignments_opp_fk
       FOREIGN KEY (opportunity_id, company_id)
       REFERENCES federal_opportunities(id, company_id) MATCH FULL ON DELETE RESTRICT,
     CONSTRAINT opportunity_assignments_responsibility CHECK (responsibility IN (
       'confirm_deadline','verify_capability','source_supplier','price_quote',
       'assemble_proposal','obtain_approval','submit_response'
     )),
     -- ── v7: ACKNOWLEDGMENT AND ESCALATION ARE FACTS, NOT STATUSES ──────────────
     --
     -- The temptation was to add 'acknowledged' and 'escalated' to the status CHECK. Both are
     -- wrong, and for the same reason: an assignment that has been acknowledged is still OPEN,
     -- and so is one that has been escalated. Folding them into status would make it impossible
     -- to express the two states that matter most — open and unacknowledged, and open and
     -- escalated — because a row has one status and these are independent of it.
     --
     -- The first is the whole point of tracking acknowledgment at all. SILENCE IS THE SIGNAL.
     -- An assignment nobody has opened is not progressing, and it looks identical to one being
     -- worked on if the only thing recorded is "open".
     acknowledged_at   TIMESTAMPTZ,
     acknowledged_by   TEXT,
     escalated_at      TIMESTAMPTZ,
     escalated_to      TEXT,
     escalation_reason TEXT,
     -- Acknowledgment is a person saying "I have this". A timestamp with no name is an event with
     -- no author, which is exactly what an escalation later has to argue about.
     CONSTRAINT opportunity_assignments_ack_has_author CHECK (
       (acknowledged_at IS NULL AND acknowledged_by IS NULL)
       OR (acknowledged_at IS NOT NULL AND acknowledged_by IS NOT NULL
           AND length(btrim(acknowledged_by)) > 0)),
     -- An escalation must name who it went to AND why. An escalation with no reason is a
     -- notification, and the person receiving it cannot act on it.
     CONSTRAINT opportunity_assignments_escalation_accounted CHECK (
       (escalated_at IS NULL AND escalated_to IS NULL AND escalation_reason IS NULL)
       OR (escalated_at IS NOT NULL AND escalated_to IS NOT NULL
           AND escalation_reason IS NOT NULL AND length(btrim(escalation_reason)) >= 10)),
     -- Acknowledgment cannot precede the assignment it acknowledges.
     CONSTRAINT opportunity_assignments_ack_after_assigned CHECK (
       acknowledged_at IS NULL OR acknowledged_at >= assigned_at),
     CONSTRAINT opportunity_assignments_status CHECK (status IN ('open','blocked','done','cancelled')),
     -- A terminal state carries its account and its timestamp; a live one carries neither. Both
     -- halves matter: "done" with no resolution is the status flip this is meant to prevent, and a
     -- resolution sitting on an "open" row is a closure somebody forgot to record.
     CONSTRAINT opportunity_assignments_terminal_accounted CHECK (
       (status IN ('done','cancelled')
         AND resolution IS NOT NULL AND length(btrim(resolution)) >= 10
         AND resolved_at IS NOT NULL)
       OR
       (status IN ('open','blocked') AND resolution IS NULL AND resolved_at IS NULL)
     ),
     UNIQUE (id, company_id)
   )`,

  // One LIVE assignment per responsibility per opportunity. Closed ones accumulate as history — a
  // reassignment after someone leaves must not be blocked by the row that records the departure.
  `CREATE UNIQUE INDEX IF NOT EXISTS opportunity_assignments_one_live
     ON opportunity_assignments (company_id, opportunity_id, responsibility)
   WHERE status IN ('open','blocked')`,

  `CREATE INDEX IF NOT EXISTS opportunity_assignments_by_person
     ON opportunity_assignments (company_id, assigned_to, due_on)
   WHERE status IN ('open','blocked')`,

  // ── THE ASSIGNEE HAS TO BE A REAL, ACTIVE PERSON ──────────────────────────
  //
  // Same mechanism and same reason as prpa_capability_activation_guard above: a superuser
  // connection bypasses GRANT, so a BEFORE trigger is the thing that actually holds. A foreign key
  // to users(email) would check existence and say nothing about is_active, and an assignment to
  // somebody who has left is indistinguishable on the board from work in progress — which is how
  // an unstaffed bid looks staffed right up until the deadline.
  //
  // AND THE DUE DATE CANNOT FALL AFTER THE DEADLINE IT SERVES. A CHECK cannot reference another
  // table, so this is the only place that comparison can live. A task due after the solicitation
  // closes is not a task; it is a record that nobody looked at the date.
  `CREATE OR REPLACE FUNCTION prpa_assignment_guard() RETURNS TRIGGER AS $fn$
     DECLARE
       actor_active INTEGER;
       closes       DATE;
     BEGIN
       SELECT is_active INTO actor_active
         FROM users WHERE email = NEW.assigned_to OR id = NEW.assigned_to;
       IF actor_active IS NULL THEN
         RAISE EXCEPTION 'opportunity_assignments: assigned_to % is not a known user', NEW.assigned_to
           USING ERRCODE = 'check_violation';
       END IF;
       IF actor_active IS DISTINCT FROM 1 THEN
         RAISE EXCEPTION 'opportunity_assignments: % is not an active user', NEW.assigned_to
           USING ERRCODE = 'check_violation';
       END IF;

       SELECT response_deadline::date INTO closes
         FROM federal_opportunities
        WHERE id = NEW.opportunity_id AND company_id = NEW.company_id;
       -- A NULL deadline is NOT a licence to pick any date. It means the deadline is unconfirmed,
       -- which is itself the first assignment, so there is nothing to compare against and the row
       -- stands. Silence here is deliberate and narrow.
       IF closes IS NOT NULL AND NEW.due_on > closes THEN
         RAISE EXCEPTION 'opportunity_assignments: due_on % is after the response deadline %',
           NEW.due_on, closes USING ERRCODE = 'check_violation';
       END IF;
       RETURN NEW;
     END;
   $fn$ LANGUAGE plpgsql`,

  `DROP TRIGGER IF EXISTS prpa_assignment_guard_trg ON opportunity_assignments`,
  `CREATE TRIGGER prpa_assignment_guard_trg
     BEFORE INSERT OR UPDATE ON opportunity_assignments
     FOR EACH ROW EXECUTE FUNCTION prpa_assignment_guard()`,

  // ── v7 — ACKNOWLEDGMENT AND ESCALATION, APPLIED TO AN EXISTING TABLE ──────
  //
  // These columns are declared in the CREATE TABLE above, which is where a reader looks for the
  // shape. On a database that ALREADY HAS the table — staging does, as of this morning — that
  // CREATE is a silent no-op and the columns never arrive.
  //
  // That is the defect of the day, in its fourth costume: the migration looks applied, nothing
  // errors, and the first symptom is a column-does-not-exist at the moment a feature first writes
  // to it. v6's tables never reached staging; the boot check's list omitted them; the objective row
  // was never seeded anywhere. Each one was a thing declared and not actually applied.
  //
  // So the columns and their constraints are ALSO stated as idempotent ALTERs, following the
  // verified_capabilities pattern above: ADD COLUMN IF NOT EXISTS, then DROP CONSTRAINT IF EXISTS
  // before ADD CONSTRAINT, because Postgres has no ADD CONSTRAINT IF NOT EXISTS and a re-run must
  // not fail on a constraint that is already correct.
  `ALTER TABLE opportunity_assignments ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMPTZ`,
  `ALTER TABLE opportunity_assignments ADD COLUMN IF NOT EXISTS acknowledged_by TEXT`,
  `ALTER TABLE opportunity_assignments ADD COLUMN IF NOT EXISTS escalated_at TIMESTAMPTZ`,
  `ALTER TABLE opportunity_assignments ADD COLUMN IF NOT EXISTS escalated_to TEXT`,
  `ALTER TABLE opportunity_assignments ADD COLUMN IF NOT EXISTS escalation_reason TEXT`,
  `ALTER TABLE opportunity_assignments
     DROP CONSTRAINT IF EXISTS opportunity_assignments_ack_has_author`,
  `ALTER TABLE opportunity_assignments
     ADD CONSTRAINT opportunity_assignments_ack_has_author CHECK (
       (acknowledged_at IS NULL AND acknowledged_by IS NULL)
       OR (acknowledged_at IS NOT NULL AND acknowledged_by IS NOT NULL
           AND length(btrim(acknowledged_by)) > 0))`,
  `ALTER TABLE opportunity_assignments
     DROP CONSTRAINT IF EXISTS opportunity_assignments_escalation_accounted`,
  `ALTER TABLE opportunity_assignments
     ADD CONSTRAINT opportunity_assignments_escalation_accounted CHECK (
       (escalated_at IS NULL AND escalated_to IS NULL AND escalation_reason IS NULL)
       OR (escalated_at IS NOT NULL AND escalated_to IS NOT NULL
           AND escalation_reason IS NOT NULL AND length(btrim(escalation_reason)) >= 10))`,
  `ALTER TABLE opportunity_assignments
     DROP CONSTRAINT IF EXISTS opportunity_assignments_ack_after_assigned`,
  `ALTER TABLE opportunity_assignments
     ADD CONSTRAINT opportunity_assignments_ack_after_assigned CHECK (
       acknowledged_at IS NULL OR acknowledged_at >= assigned_at)`,
  // The board's hottest read: what is open, unacknowledged, and running out of time.
  `CREATE INDEX IF NOT EXISTS opportunity_assignments_attention_idx
     ON opportunity_assignments (company_id, status, due_on)
     WHERE status IN ('open','blocked')`,

  // ── v8 — PROPOSAL ASSEMBLY, OWNER APPROVAL, SUBMISSION AND OUTCOME ────────
  //
  // The last stretch of the workflow, and the one where a mistake costs the most: everything
  // before this is internal, and everything from here is a representation to the government.
  //
  // ── WHAT A PROPOSAL IS, AND WHAT IT IS NOT ───────────────────────────────
  //
  // It is the ASSEMBLED PACKAGE plus a snapshot of what was unproven at assembly time. It is not
  // an authorization and it is not a submission. Three states, and the gate between them is the
  // point:
  //
  //   draft              being written
  //   ready_for_approval assembled, handed to the owner
  //   approved           the owner said yes, naming an office_approval
  //   rejected/withdrawn ended, with a reason
  //
  // THE CONTROL: a proposal carrying UNMET REQUIREMENTS cannot be approved. Not "should not" —
  // the CHECK refuses it. That is the owner's rule as a constraint rather than a convention:
  // "missing evidence must generate a verification task, not an invented positive result."
  // The snapshot is taken at assembly, so closing a gap afterwards means re-assembling, which is
  // the honest sequence: the package a person approves is the package that was checked.
  `CREATE TABLE IF NOT EXISTS opportunity_proposals (
     id               TEXT PRIMARY KEY,
     company_id       TEXT NOT NULL REFERENCES companies(id),
     opportunity_id   TEXT NOT NULL,
     state            TEXT NOT NULL DEFAULT 'draft',
     assembled_by     TEXT NOT NULL,
     assembled_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     -- What the package actually says. A proposal with no content is a status row.
     content_summary  TEXT NOT NULL,
     -- Snapshot at assembly. Empty means nothing was outstanding WHEN IT WAS ASSEMBLED.
     unmet_requirements TEXT[] NOT NULL DEFAULT '{}',
     evidence_capability_ids TEXT[] NOT NULL DEFAULT '{}',
     -- Same basis discriminator as an assessment, for the same reason, with the same consequence.
     evidence_basis   TEXT NOT NULL,
     approval_id      TEXT,
     approved_by      TEXT,
     approved_at      TIMESTAMPTZ,
     closed_reason    TEXT,
     CONSTRAINT opportunity_proposals_opp_fk
       FOREIGN KEY (opportunity_id, company_id)
       REFERENCES federal_opportunities(id, company_id) MATCH FULL ON DELETE RESTRICT,
     CONSTRAINT opportunity_proposals_state
       CHECK (state IN ('draft','ready_for_approval','approved','rejected','withdrawn')),
     CONSTRAINT opportunity_proposals_basis CHECK (evidence_basis IN ('real_registry','fixture')),
     CONSTRAINT opportunity_proposals_content CHECK (length(btrim(content_summary)) >= 20),
     -- THE GATE. An approved proposal names the approval it rests on, the person, and the moment.
     CONSTRAINT opportunity_proposals_approval_accounted CHECK (
       (state = 'approved'
         AND approval_id IS NOT NULL AND approved_by IS NOT NULL AND approved_at IS NOT NULL)
       OR (state <> 'approved'
         AND approval_id IS NULL AND approved_by IS NULL AND approved_at IS NULL)),
     -- THE CONTROL. A package with a known hole cannot be approved, whatever anyone types.
     CONSTRAINT opportunity_proposals_no_approval_over_gaps CHECK (
       state <> 'approved' OR COALESCE(array_length(unmet_requirements, 1), 0) = 0),
     -- A FIXTURE PROPOSAL CAN NEVER BE APPROVED. The same bar as
     -- opportunity_assessments_fixture_can_never_qualify, extended to the step that authorizes a
     -- representation to a contracting officer. A demonstration must be able to run the whole
     -- workflow and must not be able to produce an approval.
     CONSTRAINT opportunity_proposals_fixture_can_never_be_approved CHECK (
       state <> 'approved' OR evidence_basis = 'real_registry'),
     CONSTRAINT opportunity_proposals_closed_has_reason CHECK (
       state NOT IN ('rejected','withdrawn')
       OR (closed_reason IS NOT NULL AND length(btrim(closed_reason)) >= 10)),
     UNIQUE (id, company_id)
   )`,
  `CREATE INDEX IF NOT EXISTS opportunity_proposals_by_opp_idx
     ON opportunity_proposals (company_id, opportunity_id, assembled_at DESC)`,

  // ── SUBMISSION IS RECORDED, NEVER PERFORMED ──────────────────────────────
  //
  // Standing owner instruction, every day of this project: no bid submission. So this table does
  // not submit anything and nothing in this repository can. It RECORDS that a named human
  // submitted, by what method, with what confirmation — which is the thing a federal file needs
  // and the thing nobody can reconstruct six months later.
  //
  // submitted_by is a person. The column is NOT NULL and the trigger below rejects a value that
  // is not an active user, because "the system submitted it" is exactly the sentence this design
  // exists to make impossible to write.
  `CREATE TABLE IF NOT EXISTS opportunity_submissions (
     id               TEXT PRIMARY KEY,
     company_id       TEXT NOT NULL REFERENCES companies(id),
     opportunity_id   TEXT NOT NULL,
     proposal_id      TEXT NOT NULL,
     submitted_by     TEXT NOT NULL,
     submitted_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     method           TEXT NOT NULL,
     confirmation_reference TEXT,
     outcome          TEXT NOT NULL DEFAULT 'pending',
     outcome_recorded_by TEXT,
     outcome_recorded_at TIMESTAMPTZ,
     award_amount_usd NUMERIC(14,2),
     outcome_notes    TEXT,
     CONSTRAINT opportunity_submissions_opp_fk
       FOREIGN KEY (opportunity_id, company_id)
       REFERENCES federal_opportunities(id, company_id) MATCH FULL ON DELETE RESTRICT,
     CONSTRAINT opportunity_submissions_proposal_fk
       FOREIGN KEY (proposal_id, company_id)
       REFERENCES opportunity_proposals(id, company_id) MATCH FULL ON DELETE RESTRICT,
     CONSTRAINT opportunity_submissions_method
       CHECK (method IN ('sam_gov_portal','piee','email','mail','agency_portal','other')),
     CONSTRAINT opportunity_submissions_outcome
       CHECK (outcome IN ('pending','won','lost','no_award','withdrawn')),
     -- An outcome other than pending is an account, with a person and a time behind it.
     CONSTRAINT opportunity_submissions_outcome_accounted CHECK (
       (outcome = 'pending' AND outcome_recorded_by IS NULL AND outcome_recorded_at IS NULL)
       OR (outcome <> 'pending' AND outcome_recorded_by IS NOT NULL AND outcome_recorded_at IS NOT NULL)),
     -- An award amount belongs only to a win. A number on a loss is a typo somebody will later
     -- read as revenue.
     CONSTRAINT opportunity_submissions_award_only_on_win CHECK (
       award_amount_usd IS NULL OR (outcome = 'won' AND award_amount_usd >= 0)),
     UNIQUE (id, company_id)
   )`,
  `CREATE INDEX IF NOT EXISTS opportunity_submissions_by_opp_idx
     ON opportunity_submissions (company_id, opportunity_id, submitted_at DESC)`,

  // ── THE CROSS-TABLE GATES, WHICH A CHECK CANNOT EXPRESS ──────────────────
  //
  // A CHECK sees one row. These three questions each span tables, so they live in a trigger:
  //
  //  1. Does this submission rest on an APPROVED proposal? An unapproved package reaching a
  //     contracting officer is the failure this whole pipeline exists to prevent.
  //  2. Is the submitter a real, active person? See the note on submitted_by.
  //  3. Is the proposal a FIXTURE? A fixture cannot be approved, so rule 1 already stops it —
  //     but it is checked again, by name, because defence in depth is cheap here and because the
  //     error message should say "this is a fixture" rather than "not approved", which sends the
  //     reader somewhere useless.
  `CREATE OR REPLACE FUNCTION prpa_submission_guard() RETURNS TRIGGER AS $fn$
     DECLARE
       p_state  TEXT;
       p_basis  TEXT;
       actor_ok INTEGER;
     BEGIN
       SELECT state, evidence_basis INTO p_state, p_basis
         FROM opportunity_proposals
        WHERE id = NEW.proposal_id AND company_id = NEW.company_id;
       IF p_state IS NULL THEN
         RAISE EXCEPTION 'opportunity_submissions: proposal % does not exist for this company',
           NEW.proposal_id USING ERRCODE = 'check_violation';
       END IF;
       IF p_basis = 'fixture' THEN
         RAISE EXCEPTION 'opportunity_submissions: proposal % is a FIXTURE and can never be submitted',
           NEW.proposal_id USING ERRCODE = 'check_violation';
       END IF;
       IF p_state <> 'approved' THEN
         RAISE EXCEPTION 'opportunity_submissions: proposal % is %, not approved. A submission records an authorized package only',
           NEW.proposal_id, p_state USING ERRCODE = 'check_violation';
       END IF;

       SELECT is_active INTO actor_ok
         FROM users WHERE email = NEW.submitted_by OR id = NEW.submitted_by;
       IF actor_ok IS DISTINCT FROM 1 THEN
         RAISE EXCEPTION 'opportunity_submissions: submitted_by % is not an active user. A submission is made by a person',
           NEW.submitted_by USING ERRCODE = 'check_violation';
       END IF;
       RETURN NEW;
     END;
   $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS prpa_submission_guard_trg ON opportunity_submissions`,
  `CREATE TRIGGER prpa_submission_guard_trg
     BEFORE INSERT OR UPDATE ON opportunity_submissions
     FOR EACH ROW EXECUTE FUNCTION prpa_submission_guard()`,

  // ── THE VERIFICATION TASKS THEMSELVES, MADE DURABLE ───────────────────────
  //
  // One row per thing that is unproven. The important constraint is the last one: a task cannot be
  // marked SATISFIED without naming the evidence that satisfied it. That is the owner's rule
  // — "missing evidence must generate a verification task, not an invented positive result" —
  // expressed as something the database refuses rather than something the code remembers.
  //
  // `not_satisfiable` exists so that a real answer of "we cannot do this" is recordable without
  // evidence, because the honest negative is not a positive and must not have to dress as one to be
  // written down. It is the verdict that keeps PARTNER_REQUIRED and INELIGIBLE truthful.
  `CREATE TABLE IF NOT EXISTS opportunity_verification_tasks (
     id              TEXT PRIMARY KEY,
     company_id      TEXT NOT NULL REFERENCES companies(id),
     opportunity_id  TEXT NOT NULL,
     assignment_id   TEXT,
     -- What is unproven, in the solicitation's own terms, and which class of gap it is.
     requirement     TEXT NOT NULL,
     gap_kind        TEXT NOT NULL,
     raised_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     state           TEXT NOT NULL DEFAULT 'open',
     evidence_source TEXT,
     evidence_class  TEXT,
     settled_by      TEXT,
     settled_at      TIMESTAMPTZ,
     CONSTRAINT opportunity_verification_tasks_opp_fk
       FOREIGN KEY (opportunity_id, company_id)
       REFERENCES federal_opportunities(id, company_id) MATCH FULL ON DELETE RESTRICT,
     -- MATCH SIMPLE, deliberately, and it is the ONE reference in this file that is not MATCH FULL.
     --
     -- MATCH FULL was written here first, by habit, copied from the mandatory references above. It
     -- cannot work: MATCH FULL demands that every referencing column be NULL or every one be
     -- non-NULL, company_id is NOT NULL, so assignment_id could never be NULL either. The reference
     -- is OPTIONAL — a verification task is raised by the assessment and is the thing that PROMPTS
     -- an assignment, so requiring one to exist first inverts the order of the work. The guard check
     -- found it by trying to record a truthful "we do not hold a DEA registration", which needs no
     -- assignee at all.
     --
     -- MATCH SIMPLE gives exactly the intended semantics and gives up nothing here: when
     -- assignment_id IS NOT NULL the full pair must still match a real row, so the company welding
     -- holds wherever there is anything to weld; when it IS NULL there is no reference to check. The
     -- smuggling MATCH FULL exists to prevent — one column NULL to slip past the pair — needs
     -- company_id to be nullable, and it is not.
     --
     -- ON DELETE RESTRICT rather than SET NULL: a composite SET NULL would try to NULL company_id
     -- too and break its NOT NULL. Assignments are closed by status ('cancelled'), never deleted,
     -- so RESTRICT describes what is actually true instead of handling a case that does not occur.
     CONSTRAINT opportunity_verification_tasks_assignment_fk
       FOREIGN KEY (assignment_id, company_id)
       REFERENCES opportunity_assignments(id, company_id) MATCH SIMPLE ON DELETE RESTRICT,
     CONSTRAINT opportunity_verification_tasks_gap_kind CHECK (gap_kind IN (
       'licence','accreditation','capability','product_availability','supplier','deadline','document'
     )),
     CONSTRAINT opportunity_verification_tasks_state CHECK (state IN (
       'open','satisfied','not_satisfiable'
     )),
     CONSTRAINT opportunity_verification_tasks_requirement CHECK (length(btrim(requirement)) >= 10),
     -- The INDICATIVE classes are the ones that cannot establish a capability on their own. They
     -- are the same set intake-schema.js already refuses to call evidence_sufficient, and naming
     -- them here keeps one definition of "this does not settle it" rather than two.
     CONSTRAINT opportunity_verification_tasks_evidence_class CHECK (
       evidence_class IS NULL OR evidence_class IN (
         'stock_on_hand','prior_delivery','method_validated','supplier_quote','accreditation'
       )
     ),
     -- SATISFIED requires sufficient evidence, named, with who settled it and when.
     -- NOT_SATISFIABLE requires the account but no evidence, because a truthful no needs none.
     -- OPEN requires that none of it is filled in, so a half-settled task cannot read as settled.
     CONSTRAINT opportunity_verification_tasks_settlement CHECK (
       (state = 'satisfied'
         AND evidence_source IS NOT NULL AND length(btrim(evidence_source)) >= 3
         AND evidence_class IS NOT NULL
         AND settled_by IS NOT NULL AND settled_at IS NOT NULL)
       OR
       (state = 'not_satisfiable'
         AND evidence_class IS NULL
         AND settled_by IS NOT NULL AND settled_at IS NOT NULL)
       OR
       (state = 'open'
         AND evidence_source IS NULL AND evidence_class IS NULL
         AND settled_by IS NULL AND settled_at IS NULL)
     ),
     UNIQUE (id, company_id)
   )`,

  `CREATE INDEX IF NOT EXISTS opportunity_verification_tasks_open
     ON opportunity_verification_tasks (company_id, opportunity_id, gap_kind)
   WHERE state = 'open'`,

  // ── COMMERCIAL EVIDENCE, BOUND TO THE APPROVED VERSION ────────────────────
  //
  // Added 2026-12-05. Until now this table carried NO price and NO cost, and the submission route
  // said so in its own comment: "opportunity_proposals carries no cost or price column, so the
  // landed-cost components and the proposed bid price arrive in the request".
  //
  // Which meant the approval and the submission could be about different commercial deals. The
  // approval would truthfully say "approved", the submission would truthfully say "submitted", and
  // no column anywhere held a price for the two to disagree about.
  //
  // The terms now live here. `commercial_terms_hash` is sha256 over their canonical form
  // (src/lib/office/commercial-terms.js); `commercial_approved_hash` is that hash AS CAPTURED AT
  // APPROVAL. Equal means the approval covers what is about to be submitted.
  //
  // Additive and nullable, following the verified_capabilities / opportunity_assignments pattern
  // above: ADD COLUMN IF NOT EXISTS, then DROP CONSTRAINT IF EXISTS before ADD CONSTRAINT, because
  // Postgres has no ADD CONSTRAINT IF NOT EXISTS and a re-run must not fail on a constraint that is
  // already correct.
  `ALTER TABLE opportunity_proposals ADD COLUMN IF NOT EXISTS currency TEXT`,
  `ALTER TABLE opportunity_proposals ADD COLUMN IF NOT EXISTS bid_price NUMERIC(14,2)`,
  `ALTER TABLE opportunity_proposals ADD COLUMN IF NOT EXISTS landed_cost JSONB`,
  `ALTER TABLE opportunity_proposals ADD COLUMN IF NOT EXISTS supplier_quote_ref TEXT`,
  `ALTER TABLE opportunity_proposals ADD COLUMN IF NOT EXISTS supplier_quote_verified_at TIMESTAMPTZ`,
  `ALTER TABLE opportunity_proposals ADD COLUMN IF NOT EXISTS commercial_terms_hash TEXT`,
  `ALTER TABLE opportunity_proposals ADD COLUMN IF NOT EXISTS commercial_approved_hash TEXT`,

  // THE BINDING. An approved proposal whose commercial terms have moved since approval is refused
  // at the DATABASE, not only by the route — the same reason
  // opportunity_proposals_no_approval_over_gaps is a constraint rather than a check in a handler.
  //
  // ⚠️ NOTE THE `commercial_terms_hash IS NULL` ESCAPE, AND WHY IT IS NOT A HOLE. Every proposal
  // that existed before this migration has no commercial terms, so both hashes are NULL. Without
  // that clause this constraint would be FALSE for every already-approved row and the migration
  // would fail on real data. The escape says "a proposal with no commercial evidence has nothing to
  // bind" — and such a proposal still cannot be SUBMITTED, because canSubmit refuses without a
  // positive projected profitability, which requires a price and a complete cost. So the gap is
  // closed by a different control rather than left open.
  //
  // ⚠️ AND NOTE `commercial_approved_hash IS NOT NULL AND` — IT IS NOT REDUNDANT. The first version
  // of this constraint read `OR commercial_approved_hash = commercial_terms_hash`, which LOOKED
  // total and was not: with terms present and no approved hash, `NULL = 'aaa'` evaluates to NULL,
  // and a CHECK constraint only fails on FALSE. So `false OR false OR NULL` PASSED, and a proposal
  // could be approved with commercial terms and no binding recorded — exactly the case this
  // constraint exists to stop. Found by scripts/check-commercial-terms-binding-db.js against a real
  // Postgres, which is why that check exists: the predicate reads correctly and is wrong, and only
  // running it says so.
  `ALTER TABLE opportunity_proposals
     DROP CONSTRAINT IF EXISTS opportunity_proposals_commercial_terms_bound`,
  `ALTER TABLE opportunity_proposals
     ADD CONSTRAINT opportunity_proposals_commercial_terms_bound CHECK (
       state <> 'approved'
       OR commercial_terms_hash IS NULL
       OR (commercial_approved_hash IS NOT NULL
           AND commercial_approved_hash = commercial_terms_hash))`,

  // An approved hash may only exist on a proposal that is approved, so a stale binding cannot
  // survive a withdrawal and silently re-authorize a later re-approval it never saw.
  `ALTER TABLE opportunity_proposals
     DROP CONSTRAINT IF EXISTS opportunity_proposals_approved_hash_only_when_approved`,
  `ALTER TABLE opportunity_proposals
     ADD CONSTRAINT opportunity_proposals_approved_hash_only_when_approved CHECK (
       state = 'approved' OR commercial_approved_hash IS NULL)`,

  // ── v10 — A NO-BID THAT CAN BE AUDITED (owner directive 2026-12-12 item 5) ──
  // A no-bid recorded as one free-text sentence could not be checked later: which notice text
  // was it read against, on what day, and was it an eligibility bar (8(a), Buy Indian, a named
  // source) or a judgement? These three columns make that explicit. They describe the decision on
  // THIS version row only; an amended notice is a new row with no review, so it comes back for
  // assessment by construction rather than by a rule somebody has to remember.
  `ALTER TABLE opportunity_bid_reviews ADD COLUMN IF NOT EXISTS source_url TEXT`,
  `ALTER TABLE opportunity_bid_reviews ADD COLUMN IF NOT EXISTS eligibility_restriction TEXT`,
  `ALTER TABLE opportunity_bid_reviews ADD COLUMN IF NOT EXISTS assessed_on DATE`,
  `ALTER TABLE opportunity_bid_reviews DROP CONSTRAINT IF EXISTS opportunity_bid_reviews_source_url_http`,
  `ALTER TABLE opportunity_bid_reviews ADD CONSTRAINT opportunity_bid_reviews_source_url_http
     CHECK (source_url IS NULL OR source_url ~* '^https?://')`,
];

const ROLLBACK_EXTRA_DDL = [
  `DROP FUNCTION IF EXISTS prpa_capability_activation_guard()`,
  `DROP FUNCTION IF EXISTS prpa_assignment_guard()`,
  `DROP FUNCTION IF EXISTS prpa_submission_guard()`,
];

const PRECONDITIONS = Object.freeze([
  { name: 'P1', what: 'companies exists (migrateOffice has run)', table: 'companies' },
  { name: 'P2', what: 'verified_capabilities exists (connectors.v1 has run)', table: 'verified_capabilities' },
  { name: 'P3', what: 'users exists (the capability activation guard reads roles from it)', table: 'users' },
]);

module.exports = {
  VERSION,
  DDL,
  CREATED_TABLES,
  ROLLBACK_ORDER,
  ROLLBACK_EXTRA_DDL,
  PRECONDITIONS,
  IMPORT_SOURCES,
  NOTICE_TYPES,
  BIDDABLE_NOTICE_TYPES,
  BUSINESS_LINES,
  VERDICTS,
  EVIDENCE_BASES,
};
