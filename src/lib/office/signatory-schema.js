// ── COMPANY-SCOPED AUTHORIZED SIGNATORY ──────────────────────────────────────
//
// Owner policy, 2026-12-05:
//
//   "Official governed supplier RFQs must resolve the explicitly authorized ABIOZEN company
//    principal as the signatory. Do not automatically select a procurement employee or generic
//    super_admin as the official signatory. Resolve the authorized principal dynamically from
//    company-scoped configuration and active identity records. Do not hardcode a personal identity
//    in the renderer. If the authorized principal is missing, inactive, ambiguous or belongs to
//    another company, refuse generation rather than selecting an unauthorized substitute."
//
// ── WHAT THIS REPLACES, AND WHY A TABLE RATHER THAN A ROLE LADDER ────────────
//
// `resolveSignatory` read the `users` table by ROLE: procurement_director, then procurement_team,
// then any admin/super_admin, then refuse. Three things were wrong with that under this policy and
// only the first is obvious.
//
//   1. It selects an EMPLOYEE. Uraj is procurement team, so a governed RFQ resolved to him and
//      copied the owner — the arrangement the owner has now reversed.
//
//   2. "Any active admin or super_admin" is not an authorization. It is a PLATFORM role. The
//      renderer's own copy-contact comment records what that costs: the first real preparation
//      copied an `adificetechnologies.com` address onto an Abiozen procurement letter purely
//      because that user is a platform admin. Administrative authority over software is not
//      authority to sign a commercial letter on a company's behalf.
//
//   3. It already contained a hardcoded personal identity — TWICE:
//
//          ORDER BY is_active DESC, CASE WHEN LOWER(email) LIKE 'naren%' THEN 0 ELSE 1 END, …
//
//      A prefix match, so it would also have selected `naren.somebodyelse@another-company.com`,
//      and it decided WHO SIGNS inside an ORDER BY where nobody would look for that decision.
//
// So authorization is now a RECORDED FACT with a company on it, not a property inferred from a
// role. The row says: for this company, this user id is the authorized principal, and this is the
// signature they are authorized under.
//
// ── WHY THE USER ROW IS STILL REQUIRED ──────────────────────────────────────
//
// The config names the principal; the `users` row proves they are currently active. Both, because
// either alone fails: config alone would keep signing for a departed principal (the Palash Das
// defect, which is what the active-row check was introduced for), and a users row alone is what
// produced an employee signing a letter the owner meant to sign himself.
//
// ── "BELONGS TO ANOTHER COMPANY": HOW THAT IS ACTUALLY ESTABLISHED ──────────
//
// ⚠️ MEASURED, because it changes what this can honestly claim: `users` HAS NO company_id. There
// is no column on that table from which a user's company can be read. Company separation for users
// today is by ROLE (`partner` is external), not by company identity.
//
// So the cross-company check is made on the one piece of company evidence a user row does carry:
// the EMAIL DOMAIN, declared per company in `authorized_email_domain`. That is not a weaker
// substitute chosen for convenience — it is precisely the signal that would have caught the real
// incident recorded above, where an `adificetechnologies.com` address reached an Abiozen letter.
//
// What it does NOT do, stated so nobody later assumes otherwise: it cannot detect a person at
// another company who holds an address in this company's domain. Establishing that would need
// company identity on `users`, which is a change to the authentication table and is not in scope
// under the freeze.
//
// ── AMBIGUITY IS BOTH PREVENTED AND REFUSED ─────────────────────────────────
//
// A partial unique index permits at most one ACTIVE principal per company, so ambiguity cannot
// normally arise. The resolver ALSO refuses when it sees more than one, because a constraint that
// is dropped, or a resolver reused against a database that never had it, must not quietly pick the
// first row. The constraint is the mechanism; the refusal is the property.

'use strict';

const VERSION = '2026-12-05.company-signatory.v1';

const CREATED_TABLES = Object.freeze(['company_signatories']);
const ROLLBACK_ORDER = Object.freeze(['company_signatories']);

const PRECONDITIONS = Object.freeze([
  { name: 'companies', table: 'companies',
    what: 'the company identity table must exist — a signatory is authorized BY a company' },
  { name: 'users', table: 'users',
    what: 'the identity table must exist — the config names a principal, the users row proves '
      + 'they are active' },
]);

const DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS company_signatories (
     id                      TEXT PRIMARY KEY,
     company_id              TEXT NOT NULL REFERENCES companies(id),

     -- WHO. A reference to users.id, deliberately WITHOUT a foreign key: sixteen actor columns
     -- across nine federal tables already store user ids as plain text with no FK, and adding one
     -- here alone would make this table the only place a user row cannot be reorganised from. The
     -- resolver's job is to look the id up and refuse when it does not resolve to an active user,
     -- which is the check that matters and is not something an FK can perform.
     user_id                 TEXT NOT NULL,

     -- WHAT THEY ARE AUTHORIZED TO SIGN AS. Held here rather than derived from the users row
     -- because a signature is an authorization, not a profile field: changing somebody's display
     -- name must not silently change how a supplier letter is signed.
     signature_name          TEXT NOT NULL,
     signature_title         TEXT NOT NULL,
     signature_email         TEXT NOT NULL,
     signature_locality      TEXT,

     -- The company's own email domain. See the cross-company note in this file's header for what
     -- this does and does not establish.
     authorized_email_domain TEXT NOT NULL,

     -- Authorization is an act by a person at a time, so it is recorded as one.
     authorized_by           TEXT NOT NULL,
     authorized_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     active                  BOOLEAN NOT NULL DEFAULT TRUE,
     revoked_at              TIMESTAMPTZ,
     revoked_by              TEXT,
     note                    TEXT,

     -- A revoked row keeps its history: it is how "who was authorized in November" stays
     -- answerable. Deactivating must therefore be consistent rather than merely possible.
     CONSTRAINT company_signatories_revocation_consistent CHECK (
       (active = TRUE  AND revoked_at IS NULL AND revoked_by IS NULL) OR
       (active = FALSE AND revoked_at IS NOT NULL)),

     -- An email that is not an email cannot be a verified route.
     CONSTRAINT company_signatories_email_shape CHECK (POSITION('@' IN signature_email) > 1),

     -- The signature address must sit inside the company's own domain. Stated as a constraint and
     -- not only as a resolver check, because a row that violates it should never have been written.
     CONSTRAINT company_signatories_email_in_domain CHECK (
       LOWER(signature_email) LIKE '%@' || LOWER(authorized_email_domain))
   )`,

  // At most ONE active principal per company. See the ambiguity note in the header: this prevents
  // it, and the resolver independently refuses it.
  `CREATE UNIQUE INDEX IF NOT EXISTS company_signatories_one_active_per_company
     ON company_signatories (company_id) WHERE active`,

  `CREATE INDEX IF NOT EXISTS company_signatories_by_user
     ON company_signatories (user_id)`,
]);

module.exports = { VERSION, CREATED_TABLES, ROLLBACK_ORDER, PRECONDITIONS, DDL };
