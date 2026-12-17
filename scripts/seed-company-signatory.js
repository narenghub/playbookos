#!/usr/bin/env node
// ── AUTHORIZE THE COMPANY PRINCIPAL AS SIGNATORY ─────────────────────────────
//
//   node scripts/seed-company-signatory.js            # PLAN. Reads only. Writes nothing.
//   node scripts/seed-company-signatory.js --apply    # writes ONE row to company_signatories
//   echo $?
//
// Owner policy, 2026-12-05 (Option B): governed supplier RFQs resolve the explicitly authorized
// company principal. This is how that authorization comes to exist.
//
// ── WHAT IT WRITES, AND WHAT IT WILL NOT TOUCH ──────────────────────────────
//
// It writes ONE row to `company_signatories` and nothing else. In particular:
//
//   · it does NOT create, modify, re-role or activate any row in `users`. The owner's instruction
//     is explicit — "Do not change my employee role or modify any live employee records" — so the
//     principal's user row is READ, and a lookup that does not find exactly one active match is a
//     REFUSAL rather than something this script fixes.
//   · it does NOT delete a prior authorization. Superseding one sets `active = FALSE` with
//     `revoked_at` and `revoked_by`, because "who was authorized in November" has to stay
//     answerable. The partial unique index permits one active row per company, so superseding is
//     part of the same transaction rather than a separate step somebody might forget.
//
// ── PLAN BY DEFAULT ─────────────────────────────────────────────────────────
//
// Without `--apply` it resolves everything, prints exactly what it would write, and exits 0
// without a transaction. That is the mode to run first, and it is the mode that answers "is the
// principal's user row actually active in this database" without changing anything.
//
// Exit: 0 fine · 1 refused · 2 bad usage.

'use strict';

const { query } = require('../src/lib/db');
const { ABIOZEN_PRINCIPAL } = require('../src/lib/office/approved-signature');

const APPLY = process.argv.includes('--apply');
const A = ABIOZEN_PRINCIPAL;

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => { fail += 1; console.log(`  FAIL  ${m}${d ? `\n          ${d}` : ''}`); };
const note = (m) => console.log(`  --    ${m}`);
const h = (t) => console.log(`\n${'─'.repeat(78)}\n${t}\n${'─'.repeat(78)}`);

(async () => {
  h(`AUTHORIZE COMPANY PRINCIPAL${APPLY ? '  (--apply: WILL WRITE)' : '  (plan only — writes nothing)'}`);

  // ── 1. the table ────────────────────────────────────────────────────────
  const present = (await query(
    "SELECT to_regclass('public.company_signatories') IS NOT NULL AS p")).rows[0].p;
  if (!present) {
    bad('company_signatories does not exist in this database',
      'Apply the migration chain first: node scripts/migrate.js  (step "company authorized '
      + 'signatory (v1)"). This script does not create tables.');
    return;
  }
  ok('company_signatories exists');

  // ── 2. the company ──────────────────────────────────────────────────────
  const co = (await query(
    'SELECT id, slug, display_name, status FROM companies WHERE slug = $1', [A.company_slug])).rows[0];
  if (!co) {
    bad(`no company with slug ${JSON.stringify(A.company_slug)}`,
      'An authorization is granted BY a company. Seed the company row first.');
    return;
  }
  if (co.status !== 'active') {
    bad(`company ${co.slug} is ${co.status}, not active`,
      'A suspended or archived company does not authorize supplier correspondence.');
    return;
  }
  ok(`company ${co.slug} → ${co.id} (${co.display_name})`);

  // ── 3. the principal's user row — READ, never written ───────────────────
  //
  // Looked up case-INSENSITIVELY on purpose. `users.email` is uniquely indexed and case-sensitive,
  // so `naren@abiozen.com` and `Naren@abiozen.com` are two different rows that are the same person
  // — which is exactly how the duplicate this project is already reconciling came to exist. A
  // case-sensitive lookup here would find one of them and call the other absent.
  const candidates = (await query(
    `SELECT id, name, email, role, is_active FROM users WHERE LOWER(email) = LOWER($1)
      ORDER BY is_active DESC, created_at`, [A.signature_email])).rows;

  if (!candidates.length) {
    bad(`no user row with email ${A.signature_email} (case-insensitive)`,
      'The authorization names a user id so the renderer can confirm the principal is ACTIVE. '
      + 'This script will not create the user — that is an employee record.');
    return;
  }
  if (candidates.length > 1) {
    bad(`${candidates.length} user rows share ${A.signature_email} up to case`,
      `ids: ${candidates.map((c) => `${c.id} (active=${c.is_active})`).join(', ')}\n`
      + '          Reconcile the duplicate first — authorizing one of two rows that are the same '
      + 'person is how work routes to the row nobody is watching.');
    return;
  }
  const u = candidates[0];
  if (Number(u.is_active) !== 1) {
    bad(`user ${u.id} (${u.email}) is not active`,
      'An inactive row must never be an authorized signatory. Activating it is an employee record '
      + 'change and is not this script\'s to make.');
    return;
  }
  ok(`principal ${u.id} — ${JSON.stringify(u.name)} <${u.email}>, role ${u.role}, active`);

  // Domain agreement, checked here as well as in the resolver and the CHECK constraint. Three
  // places because this is the cross-company control, and the cheapest moment to catch a mismatch
  // is before the row exists.
  const suffix = `@${A.authorized_email_domain.toLowerCase()}`;
  if (!String(u.email).toLowerCase().endsWith(suffix)
      || !A.signature_email.toLowerCase().endsWith(suffix)) {
    bad('the principal\'s address is outside the company\'s declared domain',
      `declared ${A.authorized_email_domain} · user ${u.email} · signature ${A.signature_email}`);
    return;
  }
  ok(`both addresses sit inside ${A.authorized_email_domain}`);

  // ── 4. what exists now ──────────────────────────────────────────────────
  const existing = (await query(
    `SELECT id, user_id, signature_name, signature_title, signature_email, active
       FROM company_signatories WHERE company_id = $1 ORDER BY authorized_at DESC`, [co.id])).rows;
  const live = existing.filter((r) => r.active);
  note(`${existing.length} authorization row(s) for this company, ${live.length} active`);
  for (const r of live) {
    note(`  active: ${r.id} → user ${r.user_id}, "${r.signature_name}, ${r.signature_title}" `
      + `<${r.signature_email}>`);
  }

  const alreadyCorrect = live.length === 1
    && live[0].user_id === u.id
    && live[0].signature_name === A.signature_name
    && live[0].signature_title === A.signature_title
    && live[0].signature_email === A.signature_email;
  if (alreadyCorrect) {
    ok('the authorization already matches the approved signature — nothing to do');
    return;
  }

  const id = `csig-${co.slug}-${Date.now()}`;
  h('WOULD WRITE');
  console.log(JSON.stringify({
    id,
    company_id: co.id,
    user_id: u.id,
    signature_name: A.signature_name,
    signature_title: A.signature_title,
    signature_email: A.signature_email,
    signature_locality: A.signature_locality,
    authorized_email_domain: A.authorized_email_domain,
    authorized_by: A.authorized_by,
    supersedes: live.map((r) => r.id),
  }, null, 2));

  if (!APPLY) {
    note('PLAN ONLY — nothing was written. Re-run with --apply to write it.');
    return;
  }

  // ── 5. one transaction: supersede, then authorize ───────────────────────
  //
  // One transaction because the partial unique index permits a single active row per company: a
  // revocation committed without its replacement leaves the company with NO authorized signatory,
  // and the renderer then refuses every RFQ. Both or neither.
  await query('BEGIN');
  try {
    for (const r of live) {
      await query(
        `UPDATE company_signatories
            SET active = FALSE, revoked_at = NOW(), revoked_by = $2
          WHERE id = $1 AND active`, [r.id, A.authorized_by]);
    }
    await query(
      `INSERT INTO company_signatories
         (id, company_id, user_id, signature_name, signature_title, signature_email,
          signature_locality, authorized_email_domain, authorized_by, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [id, co.id, u.id, A.signature_name, A.signature_title, A.signature_email,
        A.signature_locality, A.authorized_email_domain, A.authorized_by, A.note]);

    // Assert INSIDE the transaction, so a wrong result rolls back rather than being reported.
    const after = (await query(
      'SELECT count(*)::int n FROM company_signatories WHERE company_id = $1 AND active',
      [co.id])).rows[0].n;
    if (after !== 1) throw new Error(`expected exactly 1 active authorization, found ${after}`);
    const mine = (await query(
      'SELECT user_id, signature_title FROM company_signatories WHERE id = $1', [id])).rows[0];
    if (!mine || mine.user_id !== u.id || mine.signature_title !== A.signature_title) {
      throw new Error('the written row does not match the approved signature');
    }
    await query('COMMIT');
    ok(`authorization ${id} written; ${live.length} prior authorization(s) superseded, none deleted`);
  } catch (e) {
    await query('ROLLBACK').catch(() => {});
    bad('rolled back — nothing was written', e.message);
  }
})()
  .catch((e) => { fail += 1; console.log(`  FAIL  ${e.message}`); })
  .then(() => {
    console.log(fail ? `\n  ${fail} failure(s) — nothing authorized.`
      : `\n  ok${APPLY ? '' : ' (plan)'}.`);
    process.exit(fail ? 1 : 0);
  });
