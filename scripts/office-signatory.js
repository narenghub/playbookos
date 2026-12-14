#!/usr/bin/env node
// ── WHO WOULD SIGN A GOVERNED RFQ RIGHT NOW ─────────────────────────────────
//
//   railway ssh --service playbookos 'node /app/scripts/office-signatory.js'
//
// READ-ONLY. No INSERT, UPDATE or DELETE, no AI call.
//
// This exists because on 2 Nov 2026 two real supplier RFQs were prepared signed by a Procurement
// Director who had left the organisation, with his address as the reply-to. The signature block
// was three hardcoded lines inside an AI prompt, so nothing failed and nothing warned.
//
// Owner policy 2026-12-05 (Option B) replaced the role ladder — procurement_director ->
// procurement_team -> any active admin/super_admin -> refuse — with a RECORDED AUTHORIZATION that
// carries a company on it. A procurement role is no longer a signatory, and a platform admin role
// is not an authorization. So this now reports the AUTHORIZATION, the identity record behind it,
// and, when nothing resolves, WHICH of the policy's refusal conditions fired — because
// "nobody is authorized" and "the authorized person has left" need different people to act.
'use strict';

const { query } = require('../src/lib/db');

const pad = (s, n) => String(s === null || s === undefined ? '' : s).padEnd(n);

(async () => {
  try {
    console.log('\n══ WHO WOULD SIGN A GOVERNED SUPPLIER RFQ (READ-ONLY) ══\n');
    console.log(`  deployed SHA ${process.env.RAILWAY_GIT_COMMIT_SHA || '(unset)'}\n`);

    const RFQ = require('../src/lib/office/procurement-rfq');
    const slug = process.env.PRPA_COMPANY_SLUG || 'abiozen';
    const co = (await query(
      'SELECT id, display_name, status FROM companies WHERE slug = $1', [slug])).rows[0];
    if (!co) {
      console.log(`  NOBODY — there is no company row for slug "${slug}".\n`);
      console.log('  An authorization is granted BY a company, so without the company row there is');
      console.log('  nothing to resolve and renderGovernedRFQ refuses.\n');
      process.exit(0);
    }
    console.log(`  company ${slug} → ${co.id} (${co.display_name}, ${co.status})\n`);

    const who = await RFQ.resolveSignatory(co.id, {});

    if (!who) {
      const why = RFQ.resolveSignatoryWhy();
      console.log('  NOBODY.\n');
      console.log(`  refusal: ${why ? why.reason : '(not stated)'}`);
      if (why && why.detail) console.log(`  ${why.detail}`);
      if (why && why.candidates) {
        for (const c of why.candidates) console.log(`    candidate: ${c.id} → user ${c.user_id}`);
      }
      console.log('');
      console.log('  renderGovernedRFQ REFUSES with no_authorized_signatory rather than selecting');
      console.log('  an unauthorized substitute. A procurement role does NOT make somebody a');
      console.log('  signatory, and neither does a platform admin role.\n');
      console.log('    node scripts/seed-company-signatory.js          — plan the authorization');
      console.log('    node scripts/seed-company-signatory.js --apply  — write it\n');
    } else {
      console.log('  THE SIGNATURE BLOCK A SUPPLIER WOULD SEE\n');
      console.log(`    ${who.name}`);
      console.log(`    ${who.title}`);
      console.log('    Abiozen LLC');
      console.log(`    ${who.email}\n`);
      if (who.locality) console.log(`    ${who.locality}\n`);
      console.log(`  authorization ${who.authorization_id}`);
      console.log(`  authorized by ${who.authorized_by} at ${who.authorized_at}`);
      console.log(`  identity record: user ${who.id} (platform role "${who.role}", active)`);
      console.log(`  why: ${who.why || '(not stated)'}`);
      console.log('  the TITLE comes from the authorization, not from the platform role — renaming');
      console.log('  a user cannot change how a supplier letter is signed.');
      console.log('  no copy contact is added automatically.');
      console.log('  replies from the supplier would go to that address.\n');
    }

    // EVERY AUTHORIZATION ON RECORD, including revoked ones. Revoked rows are kept precisely so
    // "who was authorized in November" stays answerable, and showing them is how a reader can tell
    // a company that has never authorized anybody from one whose authorization was withdrawn.
    const sigs = (await query(
      `SELECT s.id, s.user_id, s.signature_name, s.signature_title, s.signature_email,
              s.active, s.authorized_at, s.revoked_at, u.is_active AS user_active
         FROM company_signatories s
         LEFT JOIN users u ON u.id = s.user_id
        WHERE s.company_id = $1
        ORDER BY s.active DESC, s.authorized_at DESC`, [co.id])).rows;

    console.log('  EVERY AUTHORIZATION ON RECORD FOR THIS COMPANY\n');
    if (!sigs.length) {
      console.log('    none — nobody has ever been authorized to sign for this company\n');
    } else {
      console.log(`    ${pad('state', 10)}${pad('name', 20)}${pad('title', 14)}`
        + `${pad('email', 30)}user`);
      console.log(`    ${'-'.repeat(9)} ${'-'.repeat(19)} ${'-'.repeat(13)} ${'-'.repeat(29)} ----`);
      for (const r of sigs) {
        const state = r.active ? 'ACTIVE' : 'revoked';
        const mark = who && r.id === who.authorization_id ? ' ← SIGNS'
          : (r.active && Number(r.user_active) !== 1 ? ' (user INACTIVE)' : '');
        console.log(`    ${pad(state, 10)}${pad(r.signature_name, 20)}`
          + `${pad(r.signature_title, 14)}${pad(r.signature_email, 30)}`
          + `${pad(Number(r.user_active) === 1 ? 'yes' : 'NO', 5)}${mark}`);
      }
      console.log('');
    }

    console.log('  --    a procurement role is NOT a signatory, and neither is a platform admin');
    console.log('  --    role. Authorization is a recorded act, scoped to a company.');
    console.log('  --    the authorized principal must also be ACTIVE in `users` — is_active=0 is');
    console.log('  --    what keeps a departed person off a supplier letter, so somebody who has');
    console.log('  --    left must be deactivated in Team Management.');
    console.log('  --    this script issued no INSERT, UPDATE or DELETE\n');
    process.exit(0);
  } catch (e) {
    console.error('\nFAIL  signatory lookup error:', e.stack || e.message);
    process.exit(1);
  }
})();
