-- ── RESEARCH OWNERSHIP: THE EVIDENCE, READ ONLY ────────────────────────────
--
-- Directive §2: "Report the proposed ownership assignments, ambiguous records, quarantined records
-- and supporting evidence."
--
-- This answers all four WITHOUT deploying anything. It touches only tables that already exist in
-- production, so it runs against the code that is deployed today rather than waiting for the
-- release gate. It is SELECT-only: no INSERT, UPDATE, DELETE or DDL anywhere in this file.
--
-- Run it in the Postgres service container (psql lives there, not in the app container):
--
--   railway ssh --service Postgres
--   /usr/lib/postgresql/18/bin/psql "$DATABASE_URL" -f research-ownership-evidence.sql
--
-- `research_prospects` does NOT exist yet, so "already owned" is reported as 0 by construction and
-- every contact is a candidate. That is correct for a pre-migration reading and is stated rather
-- than left for the reader to infer.

\echo ''
\echo '=== 1. THE POPULATION ==================================================='
SELECT
  (SELECT COUNT(*) FROM research_contacts)                            AS contacts_total,
  (SELECT COUNT(*) FROM research_contacts WHERE email IS NOT NULL)    AS contacts_with_address,
  (SELECT COUNT(*) FROM research_contacts WHERE email_status = 'verified')
                                                                      AS contacts_verified,
  (SELECT COUNT(*) FROM research_organizations)                       AS organisations,
  (SELECT COUNT(*) FROM research_outreach)                            AS drafts_total,
  (SELECT COUNT(*) FROM research_outreach WHERE copied_at IS NOT NULL)
                                                                      AS drafts_copied_by_hand;

\echo ''
\echo '=== 2. THE EVIDENCE FOR OWNERSHIP BY ELIMINATION ========================'
\echo '--- 2a. active companies (the backfill refuses unless there is exactly one)'
SELECT id, display_name, status, created_at FROM companies ORDER BY status, id;

\echo ''
\echo '--- 2b. companies that have actually run something (must name the same one, or none)'
SELECT company_id, COUNT(*) AS runs, MIN(created_at) AS first_run, MAX(created_at) AS last_run
  FROM agent_runs
 WHERE company_id IS NOT NULL
 GROUP BY company_id
 ORDER BY runs DESC;

\echo ''
\echo '=== 3. PROPOSED ASSIGNMENTS (what --apply would claim) =================='
\echo '--- 3a. the count: every contact whose organisation resolves'
SELECT COUNT(*) AS claimable
  FROM research_contacts rc
  JOIN research_organizations ro ON ro.id = rc.organization_id;

\echo ''
\echo '--- 3b. by organisation, so the book is legible rather than a number'
SELECT ro.display_name AS organisation, ro.primary_domain,
       COUNT(*) AS contacts,
       COUNT(*) FILTER (WHERE rc.email_status = 'verified') AS verified_addresses,
       COUNT(*) FILTER (WHERE rc.email IS NULL)             AS no_address
  FROM research_contacts rc
  JOIN research_organizations ro ON ro.id = rc.organization_id
 GROUP BY ro.display_name, ro.primary_domain
 ORDER BY contacts DESC, organisation;

\echo ''
\echo '=== 4. QUARANTINED — LEFT UNOWNED, FOR RESOLUTION ======================='
\echo '--- 4a. contacts pointing at an organisation that does not exist'
SELECT rc.id, rc.full_name, rc.title, rc.organization_id AS missing_organisation, rc.created_at
  FROM research_contacts rc
 WHERE NOT EXISTS (SELECT 1 FROM research_organizations ro WHERE ro.id = rc.organization_id)
 ORDER BY rc.created_at;

\echo ''
\echo '--- 4b. drafts that would be stamped with an author company'
\echo 'research_outreach.company_id does not exist before the migration, so this counts ALL drafts:'
\echo 'every one of them is unowned pre-migration, by construction.'
SELECT COUNT(*) AS drafts_to_stamp FROM research_outreach;

\echo ''
\echo '=== 5. WHAT IS ALREADY OWNED ============================================'
\echo 'research_prospects does not exist before the migration, so this is 0 by construction.'
SELECT EXISTS (
  SELECT 1 FROM information_schema.tables
   WHERE table_schema = 'public' AND table_name = 'research_prospects'
) AS ownership_table_exists;
\echo ''
