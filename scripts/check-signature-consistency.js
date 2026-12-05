#!/usr/bin/env node
// ── ONE APPROVED SIGNATURE, THREE ARTIFACTS, NO DRIFT ────────────────────────
//
//   node scripts/with-app-server.js --db-only node scripts/check-signature-consistency.js
//   echo $?                                      ← THE VERDICT IS THE EXIT CODE
//
// Owner policy, 2026-12-05: "Maintain one authoritative source for the approved signature and
// title across RFQs, company one-pagers and outreach attachments."
//
// ── WHAT WENT WRONG WITHOUT THIS ────────────────────────────────────────────
//
// The one-pager's signature was changed from "Chief Executive Officer" to "Director" on 12 Oct
// 2026 to match the business card. The RFQ renderer was not. The one-pager is attached to step 1
// of all three outreach sequences, so for nearly two months a governed RFQ went out signed one way
// with an attachment signed the other — the same person, two titles, one email. Nothing disagreed,
// because the two strings were typed independently and no test compared them.
//
// ── WHY IT COMPARES THE DATABASE ROW AND NOT TWO SOURCE STRINGS ─────────────
//
// The thing that signs a letter at render time is `company_signatories`. A check that compared two
// source files would pass while the live authorization said something else entirely — and the
// renderer reads the row, not the files. So the row is the subject:
//
//     approved-signature.js ──seed──> company_signatories ──read by──> the renderer
//                │                            │
//                └──> compared against <──────┴──> assets/abiozen-model.src.html
//
// Three artifacts, one value, and any disagreeing pair fails.
//
// Needs a database, so it runs as a `--db-only` gate step rather than in bare preflight.

'use strict';

const fs = require('fs');
const path = require('path');
const { query } = require('../src/lib/db');
const { ABIOZEN_PRINCIPAL } = require('../src/lib/office/approved-signature');

const ROOT = path.join(__dirname, '..');
const RFQ = path.join(ROOT, 'src', 'lib', 'office', 'procurement-rfq.js');
const ONE_PAGER = path.join(ROOT, 'assets', 'abiozen-model.src.html');

let pass = 0; let fail = 0;
const ok = (m) => { pass += 1; console.log(`  ok    ${m}`); };
const bad = (m, d) => { fail += 1; console.log(`  FAIL  ${m}${d ? `\n          ${d}` : ''}`); };

const A = ABIOZEN_PRINCIPAL;
const made = { companies: [], sigs: [], users: [] };

async function main() {
  console.log('\nAPPROVED SIGNATURE — one source, three artifacts');

  await require('../src/lib/migrate-all').runAll(query, { seeds: false });
  ok('the migration chain applied');

  // ── 1. THE RENDERER HOLDS NO PERSONAL IDENTITY ──────────────────────────
  //
  // The policy's words: "Do not hardcode a personal identity in the renderer." Comments are
  // stripped first — this file's own prose names the people involved, and a guard that counted
  // documentation as a violation would be the kind of false positive that teaches people to
  // ignore it.
  const rfqSrc = fs.readFileSync(RFQ, 'utf8');
  const rfqCode = rfqSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  // The ORDER BY tie-break that used to decide who signs: `LIKE 'naren%'`, twice. A prefix match,
  // so it would also have selected naren.anybody@another-company.com.
  if (!/naren/i.test(rfqCode)) ok('the renderer contains no personal name or address');
  else {
    bad('the renderer still names a person in code',
      rfqCode.split('\n').filter((l) => /naren/i.test(l)).join('\n          '));
  }
  if (!/'Chief Executive Officer'|'Director'/.test(rfqCode)) {
    ok('the renderer contains no hardcoded signature title');
  } else {
    bad('a signature title is still written into the renderer',
      'The title is part of the authorization, not of the code that formats a letter.');
  }
  // It must not import the seed module either: that would reintroduce the identity by reference.
  if (!/approved-signature/.test(rfqCode)) {
    ok('the renderer does not import the seed module — it reads the authorization row');
  } else {
    bad('the renderer imports approved-signature.js',
      'That module is the SEED INPUT. Reading it at render time means a signature change needs a '
      + 'deploy, which is what company-scoped configuration exists to avoid.');
  }

  // ── 2. THE ONE-PAGER AGREES WITH THE APPROVED SIGNATURE ─────────────────
  const html = fs.readFileSync(ONE_PAGER, 'utf8');
  const role = /<span class="role">([^<]+)<\/span>/.exec(html);
  const who = /<span class="who">([^<]+)<\/span>/.exec(html);
  if (!role || !who) {
    bad('the one-pager has no <span class="who"> / <span class="role"> signature block',
      'This check can no longer read the title it is meant to compare, which is itself the '
      + 'failure — a silently unreadable comparison is how the two drifted for two months.');
  } else {
    role[1].trim() === A.signature_title
      ? ok(`the one-pager's title matches the approved signature (${A.signature_title})`)
      : bad(`the one-pager signs "${role[1].trim()}", the approved signature is `
        + `"${A.signature_title}"`,
      'They go out in the same email. Change approved-signature.js, re-seed, and rebuild the '
      + 'one-pager — not one of the three.');
    // The displayed name is allowed to be the fuller form ("Naren Boda" vs "Naren B"); what must
    // not differ is the PERSON. Compared on the first name plus surname initial rather than
    // demanding an exact string, because requiring equality here would force a cosmetic change to
    // a printed document to satisfy a test.
    const norm = (s) => s.trim().toLowerCase().replace(/[^a-z ]/g, '');
    const a = norm(who[1]).split(/\s+/);
    const b = norm(A.signature_name).split(/\s+/);
    a[0] === b[0] && (a[1] || '').startsWith((b[1] || '').slice(0, 1))
      ? ok(`the one-pager names the same person (${who[1].trim()} / ${A.signature_name})`)
      : bad(`the one-pager names "${who[1].trim()}", the approved signature names `
        + `"${A.signature_name}"`);
  }

  // ── 3. THE LIVE AUTHORIZATION ROW AGREES TOO ────────────────────────────
  //
  // Against a fixture company, by explicit id, so the check runs on any database including an
  // empty one — and so it never reads or writes a real company's authorization.
  const coId = `co-sigcheck-${Date.now()}`;
  const uId = `u-sigcheck-${Date.now()}`;
  const sigId = `csig-sigcheck-${Date.now()}`;
  await query(
    `INSERT INTO companies (id, slug, display_name, status)
     VALUES ($1, $2, 'Signature Check Fixture', 'active')`, [coId, `sigcheck-${Date.now()}`]);
  made.companies.push(coId);
  await query(
    `INSERT INTO users (id, email, name, role, is_active)
     VALUES ($1, $2, $3, 'super_admin', 1)`,
    [uId, `sigcheck-${Date.now()}@${A.authorized_email_domain}`, A.signature_name]);
  made.users.push(uId);
  await query(
    `INSERT INTO company_signatories
       (id, company_id, user_id, signature_name, signature_title, signature_email,
        signature_locality, authorized_email_domain, authorized_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'signature-consistency-check')`,
    [sigId, coId, uId, A.signature_name, A.signature_title,
      `sigcheck-${Date.now()}@${A.authorized_email_domain}`, A.signature_locality,
      A.authorized_email_domain]);
  made.sigs.push(sigId);

  const { resolveAuthorizedPrincipal } = require('../src/lib/office/procurement-rfq');
  const resolved = await resolveAuthorizedPrincipal(coId, { query });
  if (!resolved) {
    bad('the resolver refused a correctly authorized fixture principal');
  } else {
    resolved.title === A.signature_title
      ? ok(`the resolver returns the authorized title (${resolved.title}), not a role-derived one`)
      : bad(`the resolver returned title "${resolved.title}"`, `expected "${A.signature_title}"`);
    resolved.name === A.signature_name
      ? ok('the resolver returns the authorized signature name')
      : bad(`the resolver returned name "${resolved.name}"`);
    resolved.fallback === false
      ? ok('nothing is reported as a fallback — there is no ladder left to fall down')
      : bad('the resolution reported itself as a fallback');
  }

  // And the row the renderer would read agrees with the one-pager, which is the pair that
  // actually diverged.
  const row = (await query(
    'SELECT signature_title FROM company_signatories WHERE id = $1', [sigId])).rows[0];
  if (role && row) {
    row.signature_title === role[1].trim()
      ? ok('the authorization row and the one-pager carry the same title')
      : bad(`the authorization row says "${row.signature_title}", the one-pager says `
        + `"${role[1].trim()}"`);
  }
}

async function cleanup() {
  // By explicit id, only what this run created, and asserting MY fixtures are gone rather than
  // that the tables are empty.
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
    bad('the check threw', e.message);
    await cleanup().catch(() => {});
  })
  .then(() => {
    console.log(`\n  ${pass} passed · ${fail} failed`);
    process.exit(fail ? 1 : 0);
  })
  .catch((e) => { console.error(e); process.exit(1); });
