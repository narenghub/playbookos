#!/usr/bin/env node
// ── THE AUTHORIZATION SEED: WHAT IT WRITES, AND WHAT IT REFUSES TO ───────────
//
//   node scripts/with-app-server.js --db-only node scripts/check-signatory-seed-db.js
//   echo $?                                      ← THE VERDICT IS THE EXIT CODE
//
// `scripts/seed-company-signatory.js` is the script the owner runs against production to authorize
// the company principal. Two of its properties are load-bearing promises rather than conveniences,
// and both are owner instructions:
//
//   "Do not change my employee role or modify any live employee records."
//       → the seed READS `users` and REFUSES when the principal is absent, inactive or duplicated.
//         It must never create or activate a user to make itself succeed.
//
//   "Verify case-insensitive duplicate detection separately, preserving historical records."
//       → `users.email` is uniquely indexed and CASE-SENSITIVE, so one person can exist twice
//         under addresses differing only in case. A case-SENSITIVE lookup here would find one of
//         them, call the other absent, and authorize the row nobody is watching.
//
// Run as a SUBPROCESS, exactly as an operator runs it, so the exit code under test is the real one.
// Touches only rows it creates, by explicit id.

'use strict';

const { execFileSync } = require('child_process');
const path = require('path');
const { query } = require('../src/lib/db');
const { ABIOZEN_PRINCIPAL: A } = require('../src/lib/office/approved-signature');

const SEED = path.join(__dirname, 'seed-company-signatory.js');
const STAMP = Date.now();
const made = { users: [], sigs: [] };

let pass = 0; let fail = 0;
const ok = (m) => { pass += 1; console.log(`  ok    ${m}`); };
const bad = (m, d) => { fail += 1; console.log(`  FAIL  ${m}${d ? `\n          ${d}` : ''}`); };
const h = (t) => console.log(`\n── ${t}`);

/** Run the seed, return { code, out }. Never throws on a non-zero exit — that is the subject. */
function seed(...args) {
  try {
    return { code: 0, out: execFileSync(process.execPath, [SEED, ...args], { encoding: 'utf8', env: process.env }) };
  } catch (e) {
    return { code: e.status === undefined ? 1 : e.status, out: `${e.stdout || ''}${e.stderr || ''}` };
  }
}

const userCount = async () => (await query('SELECT count(*)::int n FROM users')).rows[0].n;
const activeSigs = async (companyId) => (await query(
  'SELECT id, user_id, signature_title, active FROM company_signatories WHERE company_id = $1 AND active',
  [companyId])).rows;

async function main() {
  console.log(`\nAUTHORIZATION SEED\n  fixture stamp: ${STAMP}`);
  await require('../src/lib/migrate-all').runAll(query, { seeds: false });
  ok('the migration chain applied');

  const co = (await query('SELECT id FROM companies WHERE slug = $1', [A.company_slug])).rows[0];
  if (!co) { bad(`the ${A.company_slug} company row is absent from this database`); return; }
  const companyId = co.id;

  // ── 1. NO PRINCIPAL → REFUSE, AND CREATE NOTHING ────────────────────────
  h('the principal has no user row');
  const before = await userCount();
  const r1 = seed('--apply');
  r1.code === 1
    ? ok('--apply refuses when the principal has no user row')
    : bad(`--apply exited ${r1.code}, expected 1`, r1.out.slice(-400));
  (await userCount()) === before
    ? ok('and it created NO user — an employee record is not the seed\'s to write')
    : bad('the seed created a user row to make itself succeed');
  (await activeSigs(companyId)).length === 0
    ? ok('and no authorization was written')
    : bad('an authorization was written with no valid principal');

  // ── 2. CASE-VARIANT DUPLICATE → REFUSE ──────────────────────────────────
  //
  // Two rows for one person, differing only in the case of the address: the only shape a duplicate
  // can take, because the unique index is case-sensitive.
  h('two user rows differing only in case');
  const lower = `u-lower-${STAMP}`;
  const upper = `u-upper-${STAMP}`;
  await query(
    `INSERT INTO users (id, email, name, role, is_active) VALUES ($1,$2,$3,'super_admin',1)`,
    [lower, A.signature_email, A.signature_name]);
  made.users.push(lower);
  await query(
    `INSERT INTO users (id, email, name, role, is_active) VALUES ($1,$2,$3,'super_admin',1)`,
    [upper, A.signature_email.toUpperCase(), A.signature_name]);
  made.users.push(upper);

  const r2 = seed('--apply');
  r2.code === 1
    ? ok('--apply refuses while the principal is two rows')
    : bad(`--apply exited ${r2.code} with a duplicate present`, r2.out.slice(-500));
  /share .* up to case|user rows share/i.test(r2.out)
    ? ok('the refusal names the duplicate as the reason, case-insensitively detected')
    : bad('the refusal does not say the duplicate is why', r2.out.slice(-400));
  (await activeSigs(companyId)).length === 0
    ? ok('and still no authorization — it did not pick one of the two')
    : bad('the seed authorized one of two rows that are the same person');

  // ── 3. ONE ACTIVE PRINCIPAL → AUTHORIZE ─────────────────────────────────
  h('one active principal');
  await query('DELETE FROM users WHERE id = $1', [upper]);
  made.users = made.users.filter((x) => x !== upper);

  const plan = seed();
  plan.code === 0 ? ok('plan mode exits 0') : bad(`plan mode exited ${plan.code}`, plan.out.slice(-400));
  /PLAN ONLY — nothing was written/.test(plan.out)
    ? ok('plan mode says it wrote nothing')
    : bad('plan mode did not announce itself as a plan');
  (await activeSigs(companyId)).length === 0
    ? ok('and plan mode genuinely wrote nothing')
    : bad('plan mode wrote an authorization');

  const r3 = seed('--apply');
  r3.code === 0 ? ok('--apply authorizes the principal') : bad(`--apply exited ${r3.code}`, r3.out.slice(-500));
  const live = await activeSigs(companyId);
  if (live.length !== 1) {
    bad(`${live.length} active authorizations after --apply, expected 1`);
  } else {
    made.sigs.push(live[0].id);
    live[0].user_id === lower
      ? ok('the authorization names the active principal, looked up by email not typed in')
      : bad(`the authorization names ${live[0].user_id}, expected ${lower}`);
    live[0].signature_title === A.signature_title
      ? ok(`the authorized title is the approved one (${A.signature_title})`)
      : bad(`the authorized title is ${JSON.stringify(live[0].signature_title)}`);
  }

  // ── 4. IDEMPOTENT ───────────────────────────────────────────────────────
  h('re-running');
  const r4 = seed('--apply');
  r4.code === 0 ? ok('a second --apply exits 0') : bad(`second --apply exited ${r4.code}`, r4.out.slice(-400));
  /already matches/.test(r4.out)
    ? ok('and says the authorization already matches rather than writing a duplicate')
    : bad('the second run did not recognise the existing authorization', r4.out.slice(-300));
  const after = await activeSigs(companyId);
  after.length === 1 && after[0].id === live[0].id
    ? ok('still exactly one active authorization, the same one')
    : bad(`${after.length} active authorizations after re-running`);

  // ── 5. SUPERSEDING PRESERVES HISTORY ────────────────────────────────────
  //
  // "Preserving historical records": a replaced authorization is DEACTIVATED, never deleted, so
  // "who was authorized in November" stays answerable.
  h('superseding');
  await query(
    `UPDATE company_signatories SET signature_title = 'Stale Title' WHERE id = $1`, [live[0].id]);
  const r5 = seed('--apply');
  r5.code === 0 ? ok('--apply supersedes a stale authorization') : bad(`exited ${r5.code}`, r5.out.slice(-400));

  const all = (await query(
    `SELECT id, signature_title, active, revoked_at, revoked_by FROM company_signatories
      WHERE company_id = $1 ORDER BY authorized_at`, [companyId])).rows;
  for (const row of all) if (!made.sigs.includes(row.id)) made.sigs.push(row.id);

  all.length === 2
    ? ok('two rows on record — the superseded one was kept, not deleted')
    : bad(`${all.length} authorization rows, expected 2`);
  const old = all.find((x) => x.id === live[0].id);
  old && old.active === false && old.revoked_at && old.revoked_by
    ? ok('the superseded row is deactivated WITH when and by whom')
    : bad('the superseded row lost its revocation record', JSON.stringify(old));
  const now = all.filter((x) => x.active);
  now.length === 1 && now[0].signature_title === A.signature_title
    ? ok('exactly one active authorization, carrying the approved title')
    : bad('the active authorization is wrong', JSON.stringify(now));
}

async function cleanup() {
  for (const id of made.sigs) await query('DELETE FROM company_signatories WHERE id = $1', [id]).catch(() => {});
  for (const id of made.users) await query('DELETE FROM users WHERE id = $1', [id]).catch(() => {});
  const left = (await query(
    `SELECT (SELECT count(*) FROM company_signatories WHERE id = ANY($1))::int
          + (SELECT count(*) FROM users WHERE id = ANY($2))::int AS n`,
    [made.sigs, made.users])).rows[0].n;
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
