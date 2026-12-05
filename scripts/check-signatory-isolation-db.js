#!/usr/bin/env node
// ── THE AUTHORIZED SIGNATORY, AND COMPANY ISOLATION ──────────────────────────
//
//   node scripts/with-app-server.js --db-only node scripts/check-signatory-isolation-db.js
//   echo $?                                      ← THE VERDICT IS THE EXIT CODE
//
// Owner policy, 2026-12-05 (Option B):
//
//   "Resolve the authorized principal dynamically from company-scoped configuration and active
//    identity records. If the authorized principal is missing, inactive, ambiguous or belongs to
//    another company, refuse generation rather than selecting an unauthorized substitute."
//
// ── WHY THESE RUN AGAINST A REAL POSTGRES ───────────────────────────────────
//
// Three of the properties here are DATABASE properties and a fake `query` cannot express them:
//
//   · at most one ACTIVE authorization per company — a partial unique index
//   · a signature address outside the declared domain — a CHECK constraint
//   · a revocation that keeps its history — a CHECK on the (active, revoked_at) pair
//
// And the fourth reason is the one that has caught the most defects in this project: a CHECK whose
// predicate can evaluate to NULL passes. `commercial_approved_hash = commercial_terms_hash` read
// correctly and was wrong for exactly that reason, and nothing short of running it said so.
//
// Every refusal below is exercised. A refusal nobody runs is an assumption about control flow —
// which is how the authorization fail-open in core.js survived 83 passing assertions.
//
// Touches only rows it creates, by explicit id, and asserts "my fixtures are gone".

'use strict';

const { query } = require('../src/lib/db');
const RFQ = require('../src/lib/office/procurement-rfq');

const { resolveAuthorizedPrincipal, resolveSignatoryWhy, SIGNATORY_REFUSALS } = RFQ;

const STAMP = Date.now();
const DOMAIN = 'abiozen.test';
const OTHER_DOMAIN = 'adificetechnologies.test';
const made = { sigs: [], users: [], companies: [] };

// ⚠️ MONOTONIC, and never derived from made.sigs.length. The first version used the array's
// length, and two of the assertions below deliberately provoke a constraint failure and then
// `pop()` the id that was not written — so the length REWOUND and the next fixture reused an id,
// failing on the primary key instead of on the property under test. A counter that only ever
// increases cannot do that.
let seq = 0;

let pass = 0; let fail = 0;
const ok = (m) => { pass += 1; console.log(`  ok    ${m}`); };
const bad = (m, d) => { fail += 1; console.log(`  FAIL  ${m}${d ? `\n          ${d}` : ''}`); };
const h = (t) => console.log(`\n── ${t}`);

async function company(label) {
  const id = `co-${label}-${STAMP}`;
  await query(
    `INSERT INTO companies (id, slug, display_name, status)
     VALUES ($1,$2,$3,'active')`, [id, `${label}-${STAMP}`, `Fixture ${label}`]);
  made.companies.push(id);
  return id;
}

async function user(label, { active = 1, domain = DOMAIN } = {}) {
  const id = `u-${label}-${STAMP}`;
  await query(
    `INSERT INTO users (id, email, name, role, is_active)
     VALUES ($1,$2,$3,'super_admin',$4)`,
    [id, `${label}-${STAMP}@${domain}`, `Fixture ${label}`, active]);
  made.users.push(id);
  return id;
}

async function authorize(companyId, userId, over = {}) {
  seq += 1;
  const id = over.id || `csig-${companyId}-${seq}`;
  const email = over.signature_email || `sig-${seq}-${STAMP}@${DOMAIN}`;
  await query(
    `INSERT INTO company_signatories
       (id, company_id, user_id, signature_name, signature_title, signature_email,
        signature_locality, authorized_email_domain, authorized_by, active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'isolation-check',$9)`,
    [id, companyId, userId,
      over.signature_name || 'Fixture Principal',
      over.signature_title || 'Director',
      email,
      over.signature_locality || 'Chicago, Illinois, United States',
      over.authorized_email_domain || DOMAIN,
      over.active === undefined ? true : over.active]);
  made.sigs.push(id);
  return id;
}

/** Resolve, and report WHICH refusal fired — an opaque null is not an answer. */
async function expectRefusal(companyId, reason, what) {
  const r = await resolveAuthorizedPrincipal(companyId, { query });
  const why = resolveSignatoryWhy();
  if (r) { bad(`${what} — resolved instead of refusing`, JSON.stringify({ name: r.name, id: r.id })); return; }
  if (!why || why.reason !== reason) {
    bad(`${what} — refused with ${why ? why.reason : 'no reason at all'}, expected ${reason}`,
      why && why.detail);
    return;
  }
  ok(`${what} → ${reason}`);
}

async function main() {
  console.log(`\nAUTHORIZED SIGNATORY + COMPANY ISOLATION\n  fixture stamp: ${STAMP}`);
  await require('../src/lib/migrate-all').runAll(query, { seeds: false });
  ok('the migration chain applied');

  const abio = await company('abio');
  const other = await company('other');
  const principal = await user('principal');

  // ── THE FIVE REFUSALS ───────────────────────────────────────────────────
  h('every refusal condition the policy names');

  await expectRefusal(abio, SIGNATORY_REFUSALS.NOT_CONFIGURED,
    'no authorization row at all');

  // Missing company is its own case: resolving a signatory with no company is the cross-company
  // hole with a convenient signature.
  await expectRefusal(null, SIGNATORY_REFUSALS.NOT_CONFIGURED,
    'no company supplied');
  await expectRefusal(undefined, SIGNATORY_REFUSALS.NOT_CONFIGURED,
    'undefined company supplied');

  const ghostSig = await authorize(abio, `u-ghost-${STAMP}`);
  await expectRefusal(abio, SIGNATORY_REFUSALS.USER_MISSING,
    'the authorized user id resolves to no users row');
  await query('UPDATE company_signatories SET active = FALSE, revoked_at = NOW(), revoked_by = $2 WHERE id = $1',
    [ghostSig, 'isolation-check']);

  const departed = await user('departed', { active: 0 });
  const departedSig = await authorize(abio, departed);
  await expectRefusal(abio, SIGNATORY_REFUSALS.USER_INACTIVE,
    'the authorized principal is deactivated (the Palash Das case)');
  await query('UPDATE company_signatories SET active = FALSE, revoked_at = NOW(), revoked_by = $2 WHERE id = $1',
    [departedSig, 'isolation-check']);

  // ── CROSS-COMPANY ───────────────────────────────────────────────────────
  //
  // The real incident this models: an `adificetechnologies.com` address reached an Abiozen
  // procurement letter because that user held a platform admin role.
  const outsider = await user('outsider', { domain: OTHER_DOMAIN });
  const outsiderSig = await authorize(abio, outsider);
  await expectRefusal(abio, SIGNATORY_REFUSALS.DOMAIN_MISMATCH,
    "the principal's identity is in ANOTHER company's domain");
  await query('UPDATE company_signatories SET active = FALSE, revoked_at = NOW(), revoked_by = $2 WHERE id = $1',
    [outsiderSig, 'isolation-check']);

  // And the signature address itself outside the domain, with the user inside it.
  // The CHECK constraint should refuse the WRITE, which is stronger than refusing the read.
  let constraintHeld = false;
  try {
    await authorize(abio, principal, { signature_email: `someone@${OTHER_DOMAIN}` });
  } catch (e) {
    // ⚠️ NO made.sigs.pop() HERE. `authorize()` pushes the id AFTER the insert, so a throw pushes
    // nothing — and popping then removed a PREVIOUS, legitimate fixture's id, which leaked that row
    // and silently lowered the revocation count below. Cleanup bookkeeping that "undoes" on failure
    // has to match where the recording happens.
    constraintHeld = /company_signatories_email_in_domain/.test(e.message);
  }
  constraintHeld
    ? ok('a signature address outside the declared domain is refused BY THE DATABASE, on write')
    : bad('a signature address outside the declared domain was accepted');

  // ── AMBIGUITY: prevented by the index, AND refused by the resolver ──────
  h('ambiguity');

  const goodSig = await authorize(abio, principal);
  let indexHeld = false;
  try {
    await authorize(abio, principal, { id: `csig-dup-${STAMP}` });
  } catch (e) {
    indexHeld = /company_signatories_one_active_per_company/.test(e.message);   // no pop — see above
  }
  indexHeld
    ? ok('a second ACTIVE authorization for one company is refused by the unique index')
    : bad('two active authorizations were accepted for one company');

  // The resolver refuses ambiguity independently, for the database that has lost the index or
  // never had it. Exercised through an injected query because the index makes the state
  // unreachable in a healthy database — and that is the point of having both.
  const twoRows = async (sql, params) => {
    if (/FROM company_signatories/.test(sql)) {
      return { rows: [
        { id: 'a', user_id: principal, signature_name: 'A', signature_title: 'Director',
          signature_email: `a@${DOMAIN}`, authorized_email_domain: DOMAIN },
        { id: 'b', user_id: principal, signature_name: 'B', signature_title: 'Director',
          signature_email: `b@${DOMAIN}`, authorized_email_domain: DOMAIN },
      ] };
    }
    return query(sql, params);
  };
  const amb = await resolveAuthorizedPrincipal(abio, { query: twoRows });
  const ambWhy = resolveSignatoryWhy();
  !amb && ambWhy && ambWhy.reason === SIGNATORY_REFUSALS.AMBIGUOUS
    ? ok('two active rows → the resolver refuses rather than taking the first')
    : bad('the resolver picked a signatory from an ambiguous authorization',
      JSON.stringify(amb || ambWhy));

  // ── THE HAPPY PATH, AND WHAT IT RETURNS ─────────────────────────────────
  h('the authorized principal');

  const r = await resolveAuthorizedPrincipal(abio, { query });
  if (!r) {
    bad('a correctly authorized principal was refused', JSON.stringify(resolveSignatoryWhy()));
  } else {
    r.authorization_id === goodSig
      ? ok('resolves the active authorization, naming which one')
      : bad(`resolved authorization ${r.authorization_id}, expected ${goodSig}`);
    r.title === 'Director'
      ? ok('the title comes from the AUTHORIZATION, not from the user row\'s role')
      : bad(`title was ${JSON.stringify(r.title)}`);
    r.company_id === abio ? ok('the result carries the company it was authorized by')
      : bad('the result does not name its company');
    r.fallback === false ? ok('not a fallback — there is no ladder left')
      : bad('reported as a fallback');
  }

  // ── COMPANY ISOLATION: the other company is NOT covered ─────────────────
  h('company isolation');

  await expectRefusal(other, SIGNATORY_REFUSALS.NOT_CONFIGURED,
    "company B is refused while company A's principal is authorized and active");

  // Authorize B with its own principal and confirm the two never cross.
  const bPrincipal = await user('bprincipal');
  const bSig = await authorize(other, bPrincipal, { signature_name: 'B Principal' });
  const ra = await resolveAuthorizedPrincipal(abio, { query });
  const rb = await resolveAuthorizedPrincipal(other, { query });
  ra && rb && ra.authorization_id === goodSig && rb.authorization_id === bSig
      && ra.id !== rb.id
    ? ok('each company resolves ITS OWN principal — no bleed in either direction')
    : bad('company-scoped resolution crossed', JSON.stringify({ a: ra && ra.id, b: rb && rb.id }));

  // ── A PROCUREMENT EMPLOYEE IS NOT A SIGNATORY ───────────────────────────
  //
  // The arrangement the owner reversed: Uraj is procurement team, and the old ladder resolved him
  // FIRST. With the ladder gone, an active procurement employee at the same company with no
  // authorization row must be invisible to the resolver.
  h('a procurement employee is not a signatory');

  const procId = `u-proc-${STAMP}`;
  await query(
    `INSERT INTO users (id, email, name, role, is_active)
     VALUES ($1,$2,'Fixture Procurement','procurement_team',1)`,
    [procId, `proc-${STAMP}@${DOMAIN}`]);
  made.users.push(procId);
  const stillPrincipal = await resolveAuthorizedPrincipal(abio, { query });
  stillPrincipal && stillPrincipal.id === principal
    ? ok('an active procurement_team user does not displace the authorized principal')
    : bad('adding a procurement employee changed who signs',
      JSON.stringify(stillPrincipal && { id: stillPrincipal.id, name: stillPrincipal.name }));

  // And with NO authorization at all, a procurement employee does not become the signatory —
  // the whole point of removing the ladder.
  const bare = await company('bare');
  const bareProc = `u-bareproc-${STAMP}`;
  await query(
    `INSERT INTO users (id, email, name, role, is_active)
     VALUES ($1,$2,'Bare Procurement','procurement_director',1)`,
    [bareProc, `bareproc-${STAMP}@${DOMAIN}`]);
  made.users.push(bareProc);
  await expectRefusal(bare, SIGNATORY_REFUSALS.NOT_CONFIGURED,
    'an active procurement_director with no authorization row is NOT selected');

  // ── REVOCATION KEEPS ITS HISTORY ────────────────────────────────────────
  h('revocation');

  const revoked = (await query(
    'SELECT count(*)::int n FROM company_signatories WHERE id = ANY($1) AND active = FALSE',
    [made.sigs])).rows[0].n;
  revoked >= 3
    ? ok(`${revoked} superseded authorization(s) still on record — deactivated, not deleted`)
    : bad(`only ${revoked} superseded rows retained`);

  let revokeCheckHeld = false;
  try {
    await query('UPDATE company_signatories SET active = FALSE WHERE id = $1', [bSig]);
  } catch (e) {
    revokeCheckHeld = /company_signatories_revocation_consistent/.test(e.message);
  }
  revokeCheckHeld
    ? ok('deactivating without recording WHEN and BY WHOM is refused by the database')
    : bad('an authorization was deactivated with no revocation record');

  // ── NO AUTOMATIC CC ─────────────────────────────────────────────────────
  h('no automatic copy contact');

  const cc = await RFQ.resolveCopyContacts({ query }, r);
  Array.isArray(cc) && cc.length === 0
    ? ok('resolveCopyContacts returns an empty list — nobody is copied automatically')
    : bad(`a copy contact was inferred: ${JSON.stringify(cc)}`);

  // Even with several active super_admins on the roster — the population the old query read.
  const extra = `u-extra-${STAMP}`;
  await query(
    `INSERT INTO users (id, email, name, role, is_active)
     VALUES ($1,$2,'Naren Lookalike','super_admin',1)`, [extra, `naren.other-${STAMP}@${OTHER_DOMAIN}`]);
  made.users.push(extra);
  const cc2 = await RFQ.resolveCopyContacts({ query }, r);
  cc2.length === 0
    ? ok("an active super_admin whose address starts with 'naren' at ANOTHER domain is still not copied")
    : bad(`the roster was read and somebody was copied: ${JSON.stringify(cc2)}`);
}

async function cleanup() {
  for (const id of made.sigs) await query('DELETE FROM company_signatories WHERE id = $1', [id]).catch(() => {});
  for (const id of made.users) await query('DELETE FROM users WHERE id = $1', [id]).catch(() => {});
  for (const id of made.companies) await query('DELETE FROM companies WHERE id = $1', [id]).catch(() => {});
  const left = (await query(
    `SELECT (SELECT count(*) FROM company_signatories WHERE id = ANY($1))::int
          + (SELECT count(*) FROM users WHERE id = ANY($2))::int
          + (SELECT count(*) FROM companies WHERE id = ANY($3))::int AS n`,
    [made.sigs, made.users, made.companies])).rows[0].n;
  if (left) bad(`${left} fixture row(s) leaked`);
  else ok('every fixture this run created is gone');
}

main()
  .then(cleanup, async (e) => {
    bad('the check threw', e.stack || e.message);
    await cleanup().catch(() => {});
  })
  .then(() => {
    console.log(`\n  ${pass} passed · ${fail} failed`);
    process.exit(fail ? 1 : 0);
  })
  .catch((e) => { console.error(e); process.exit(1); });
