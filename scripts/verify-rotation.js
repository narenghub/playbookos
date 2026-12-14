#!/usr/bin/env node
// ── PROVE THE CREDENTIALS CHANGED, WITHOUT HANDLING EITHER VALUE ─────────────
//
//   BEFORE rotating, on the server:
//     railway ssh --service playbookos 'node /app/scripts/verify-rotation.js --snapshot'
//
//   AFTER rotating and redeploying:
//     railway ssh --service playbookos 'node /app/scripts/verify-rotation.js --compare'
//     railway ssh --service playbookos 'node /app/scripts/verify-rotation.js --health'
//
//   The snapshot is a row in Postgres, because a redeploy — which is REQUIRED for the new values to
//   take effect — replaces the container and would delete a file in /tmp. --snapshot=<path> and
//   --compare=<path> still exist for a local run, where nothing is being redeployed.
//
// Exit 0 = every credential expected to rotate did. Exit 1 = at least one did not.
//
// ── WHY THE SNAPSHOT, AND NOT A FILE OF OLD SECRETS ──────────────────────────
//
// The first version of this script took the leaked values in a JSON file and printed a
// fingerprint column. Two problems, and the second was mine.
//
// It required somebody to assemble the live leaked secrets into a file on disk — the exact
// material we are trying to retire — in order to prove they were retired.
//
// And it PRINTED fingerprints. A 12-hex prefix of SHA-256 is not a secret, but it is an oracle:
// given a candidate, it confirms a guess offline. For a human-chosen admin password against a
// wordlist, that is a real weakening, and the output went into a chat transcript.
//
// So this never takes a secret as input and never emits anything derived from one. It records
// fingerprints into a file the server writes and reads itself, and the only thing printed is
// CHANGED or unchanged per name. The fingerprints exist solely to be compared with each other.
//
// ── WHAT A CHANGED FINGERPRINT PROVES, AND WHAT IT DOES NOT ──────────────────
//
// Proves: this process now holds a different value than it held before.
// Does not prove: the old value was revoked at the provider. A GitHub token replaced here and
// left active at GitHub is still a live credential in whatever document carried it. Revocation
// is checked at the source; --health prints how.
'use strict';

const fs = require('fs');
const crypto = require('crypto');

const argv = process.argv.slice(2);
const has = (n) => argv.includes(`--${n}`);
const arg = (n, d) => {
  const h = argv.find((a) => a.startsWith(`--${n}=`));
  return h ? h.split('=').slice(1).join('=') : d;
};

const SNAPSHOT = arg('snapshot', '');
const COMPARE = arg('compare', '');
const HEALTH = has('health');

// ── WHERE THE SNAPSHOT LIVES, AND WHY NOT A FILE ─────────────────────────────
// The file version was wrong for the one step the whole procedure turns on. `/tmp/fp.json` is
// inside the Railway container; picking up rotated variables requires a redeploy; a redeploy
// replaces the container. So the before-state was guaranteed to be destroyed between taking it and
// needing it, and --compare would have reported "nothing to compare against" at the point where
// there was no longer any before-state left to capture.
//
// Postgres survives the redeploy, and it stays reachable after the DSN password rotates because it
// is the same database. So the default store is a table. The file modes still work for a local run,
// where nothing is being redeployed.
const SNAPSHOT_DB = has('snapshot');   // bare --snapshot, no path
const COMPARE_DB = has('compare');     // bare --compare, no path
const LABEL = arg('label', 'day0');
const FORCE = has('force');

// ── REFUSE WHAT YOU DO NOT UNDERSTAND ────────────────────────────────────────
// On 27 Oct this script's predecessor was asked for --snapshot= twice. It did not have that flag,
// so argv matched nothing, it fell through to its default mode, and printed a confident fifty-line
// report answering a question nobody asked — while writing no snapshot file. The deploy carrying
// this version had not landed, and nothing in the output said so.
//
// Two guards, because the flag guard alone would not have caught it: the OLD binary is the one that
// ran, and no edit here can fix a file that is not deployed. So every mode also announces the commit
// it is running from. A stale deploy is then visible in the first line of output rather than inferred
// afterwards from /health.
const KNOWN = ['snapshot', 'compare', 'health', 'label', 'force'];
const unknown = argv.filter((a) => a.startsWith('--')
  && !KNOWN.includes(a.replace(/^--/, '').split('=')[0]));
if (unknown.length) {
  console.error(`verify-rotation: unrecognised argument(s): ${unknown.join(' ')}`);
  console.error(`  known flags: ${KNOWN.map((k) => `--${k}`).join('  ')}`);
  console.error('  If you expected one of these to work, the deployed copy of this script is older');
  console.error('  than the one you are reading. Check /health for the commit, then redeploy.');
  process.exit(2);
}

const COMMIT = String(process.env.RAILWAY_GIT_COMMIT_SHA || '').slice(0, 7) || 'unknown';
const modeCount = [SNAPSHOT || SNAPSHOT_DB, COMPARE || COMPARE_DB, HEALTH].filter(Boolean).length;
if (modeCount > 1) {
  console.error('verify-rotation: pick one of --snapshot / --compare / --health, not several.');
  process.exit(2);
}
// --label and --force only mean anything to a snapshot or a comparison. Accepting them with no mode
// would land in the inventory report — a different answer than the one asked for, printed as though
// it were the one asked for, which is the whole reason this file has guards at the top.
if (modeCount === 0 && (FORCE || argv.some((a) => a.startsWith('--label')))) {
  console.error('verify-rotation: --label and --force need --snapshot or --compare.');
  process.exit(2);
}

const say = (s = '') => console.log(s);
const pad = (s, n) => String(s == null ? '' : s).padEnd(n);

// Salted so the stored file is not a rainbow-table oracle on its own. The salt is random per
// snapshot and lives in the same file, which is fine: its only job is to make the digests
// meaningless to anyone who does not also hold the file, and the file is deleted after use.
const fp = (v, salt) => crypto.createHash('sha256').update(`${salt}\u0000${String(v)}`).digest('hex');

// NOT IN THIS LIST, AND NOT AN OVERSIGHT: the GitHub personal access token. It is not an
// environment variable of this process, so this script cannot fingerprint it and must not pretend
// to. It is rotated at github.com/settings/tokens and verified there — a token replaced locally
// and left active at GitHub is still a live credential in whatever document carried it. The same
// applies to any credential held only in the project handoff document.
//
// Names only. Safe to commit, and the point of the list is that it is reviewable.
const CREDENTIALS = [
  // [name, requiredInProduction, expectedToRotateInThisRound]
  ['DATABASE_URL', true, true],
  ['ADMIN_PASSWORD', false, true],
  ['TRIGGERS_SECRET', false, true],
  ['PLAYBOOKOS_WEBHOOK_SECRET', false, true],
  ['ENGAGEMENT_SECRET', false, true],
  // RULING 19 item 4 moved this to expected-to-rotate, and there is a measured reason rather
  // than a tidiness one. src/lib/core.js signs tokens with `expiresIn: '7d'`. Changing the admin
  // password does NOT invalidate a token already minted with it — so anyone who logged in while
  // the password was readable in public git history holds a valid bearer token for up to seven
  // days afterwards. Rotating JWT_SECRET is the only thing that revokes those. It logs everyone
  // out, which is the intended effect and the reason it must come AFTER the password change.
  ['JWT_SECRET', true, true],
  ['ANTHROPIC_API_KEY', true, false],
  ['RESEND_API_KEY', true, false],
  ['STRIPE_SECRET_KEY', false, false],
  ['STRIPE_WEBHOOK_SECRET', false, false],
  ['GOOGLE_CLIENT_SECRET', false, false],
  ['GOOGLE_REFRESH_TOKEN', false, false],
  ['GOOGLE_SERVICE_ACCOUNT_JSON', false, false],
  ['ALGOLIA_API_KEY', false, false],
  ['APOLLO_API_KEY', false, false],
  ['LINKEDIN_ACCESS_TOKEN', false, false],
  ['TWILIO_AUTH_TOKEN', false, false],
  ['OPENAI_API_KEY', false, false],
];

// Fingerprint everything that is set, under a fresh random salt.
function take() {
  const salt = crypto.randomBytes(16).toString('hex');
  const out = { takenAt: new Date().toISOString(), salt, fingerprints: {} };
  for (const [name] of CREDENTIALS) {
    const v = process.env[name];
    if (v && String(v).trim()) out.fingerprints[name] = fp(v, salt);
  }
  return out;
}

const store = require('../src/lib/rotation-snapshot');

async function snapshotDb() {
  const { query } = require('../src/lib/db');
  const res = await store.save(query, { label: LABEL, commit: COMMIT, snap: take(), force: FORCE });

  if (res.refused) {
    const when = res.takenAt instanceof Date ? res.takenAt.toISOString() : String(res.takenAt);
    if (res.verifiedAt) {
      const v = res.verifiedAt instanceof Date ? res.verifiedAt.toISOString() : String(res.verifiedAt);
      say(`\n   ✗ label "${LABEL}" is a COMPLETED rotation, taken ${when}, verified ${v}.`);
      say('     Keeping it as the evidence of that round. For a new rotation use a new label,');
      say('     so the record of the last one is not overwritten:');
      say(`\n       --snapshot --label=rotation-${new Date().toISOString().slice(0, 10)}\n`);
      process.exit(2);
    }
    say(`\n   ✗ a snapshot labelled "${LABEL}" already exists, taken ${when}, not yet verified.`);
    say('     Refusing to overwrite it: if you have since rotated, replacing it would make --compare');
    say('     report everything unchanged, which reads as "rotation failed" or, worse, as a pass.');
    say(`\n     To compare against it:   --compare --label=${LABEL}`);
    say(`     To deliberately restart:  --snapshot --label=${LABEL} --force\n`);
    process.exit(2);
  }

  say(`\n   ✓ recorded ${res.count} credential fingerprint(s) in the database, label "${LABEL}"`);
  say('     Stored in Postgres, not /tmp — a redeploy replaces the container and would have');
  say('     destroyed a file-based snapshot at exactly the wrong moment.');
  say('     No secret and no fingerprint is printed, and the row holds salted digests only.');
  say('\n   Now rotate, redeploy, then:');
  say(`     railway ssh --service playbookos 'node /app/scripts/verify-rotation.js --compare'`);
  say('\n   The row is deleted automatically once the comparison passes.\n');
}

async function compareDb() {
  const { query } = require('../src/lib/db');
  const before = await store.load(query, LABEL);
  if (!before) {
    say(`\n   ✗ no snapshot labelled "${LABEL}".`);
    say('     Take one BEFORE rotating — there is nothing to compare against otherwise:');
    say(`       railway ssh --service playbookos 'node /app/scripts/verify-rotation.js --snapshot'\n`);
    process.exit(2);
  }
  const fail = report(before, `label "${LABEL}", taken ${before.takenAt} on commit ${before.commit || '?'}`);
  if (fail) {
    say(`✗ FAIL — ${fail} credential(s) did not rotate or are missing.`);
    say('  If you rotated in Railway but this still says UNCHANGED: the running process captured');
    say('  its environment at launch. Redeploy, then run this again.');
    say('  The snapshot is kept so you can retry.\n');
    process.exit(1);
  }
  const at = await store.markVerified(query, LABEL, COMMIT);
  say('✓ PASS — every credential marked for rotation now holds a different value.');
  say(`  Recorded as verified at ${at ? at.toISOString() : 'now'}; the digests have been blanked, so`);
  say('  nothing derived from a secret remains stored. --health will now answer.\n');
}

function snapshot() {
  const out = take();
  const set = Object.keys(out.fingerprints).length;
  fs.writeFileSync(SNAPSHOT, JSON.stringify(out), { mode: 0o600 });
  say(`\n   ✓ recorded ${set} credential fingerprint(s) → ${SNAPSHOT}`);
  say('     No secret and no fingerprint is printed. The file is readable only by this user.');
  say('\n   Now rotate, redeploy, then:');
  say(`     railway ssh --service playbookos 'node /app/scripts/verify-rotation.js --compare=${SNAPSHOT}'`);
  say(`\n   Delete the snapshot when you are done:  rm -P ${SNAPSHOT}\n`);
}

function compare() {
  let before;
  try { before = JSON.parse(fs.readFileSync(COMPARE, 'utf8')); } catch (e) {
    say(`   ✗ could not read ${COMPARE}: ${e.message}`);
    say('     Take a snapshot BEFORE rotating — there is nothing to compare against otherwise.');
    process.exit(2);
  }
  if (!before.salt || !before.fingerprints) {
    say(`   ✗ ${COMPARE} is not a snapshot from this script.`);
    process.exit(2);
  }

  const fail = report(before, `a snapshot taken ${before.takenAt}`);
  if (fail) {
    say(`✗ FAIL — ${fail} credential(s) did not rotate or are missing.`);
    say('  If you rotated in Railway but this still says UNCHANGED: the running process captured');
    say('  its environment at launch. Redeploy, then run this again.\n');
    process.exit(1);
  }
  say('✓ PASS — every credential marked for rotation now holds a different value.');
  say(`  Delete the snapshot: rm -P ${COMPARE}\n`);
}

// The verdict table. Shared by both stores so a file run and a database run cannot disagree about
// what counts as rotated — the same mistake that let route-outreach keep its own copy of the
// "is this one of ours" filter and queue five of Naren's own test records for cold outreach.
function report(before, sourceLabel) {
  say(`\n── rotation check · against ${sourceLabel}\n`);
  say(`   ${pad('credential', 32)}${pad('expected', 12)}result`);
  say(`   ${'─'.repeat(70)}`);

  let fail = 0;
  for (const [name, required, shouldRotate] of CREDENTIALS) {
    const now = process.env[name];
    const was = before.fingerprints[name];
    let result;

    if (!now || !String(now).trim()) {
      result = required ? '✗ REQUIRED AND NOW UNSET' : 'not set';
      if (required) fail += 1;
    } else if (!was) {
      result = 'newly set (not in snapshot)';
    } else if (fp(now, before.salt) === was) {
      result = shouldRotate ? '✗ UNCHANGED — not rotated' : 'unchanged';
      if (shouldRotate) fail += 1;
    } else {
      result = shouldRotate ? '✓ CHANGED' : '✓ changed (not required, fine)';
    }
    say(`   ${pad(name, 32)}${pad(shouldRotate ? 'rotate' : '—', 12)}${result}`);
  }

  say('\n   Nothing above is derived from a secret value. "CHANGED" means the digest differs');
  say('   from the one in the snapshot; neither digest is printed.\n');
  return fail;
}

async function health() {
  const base = process.env.APP_URL || 'https://app.playnexa.ai';
  say('\n── production health\n');
  let fail = 0;
  const ok = (m) => say(`  ok    ${m}`);
  const bad = (m) => { fail += 1; say(`  FAIL  ${m}`); };

  // ── THE GATE THIS FUNCTION WAS MISSING ──────────────────────────────────────
  // On its first live run this printed "post-rotation health … all healthy after rotation", with
  // "database connects and answers with the rotated credential" among the ok lines, while all five
  // credentials were still the leaked values. Nothing was false about the connectivity checks; what
  // was false was every word implying rotation had happened. A green verdict that reads as
  // "rotation verified" is worse than no check, because it is the output somebody will screenshot.
  //
  // So the rotation state is consulted first, and an unverified snapshot ends the run before any
  // health claim is printed.
  let rotationNote = null;
  try {
    const { query } = require('../src/lib/db');
    const snap = await store.load(query, LABEL);
    if (snap && !snap.verifiedAt) {
      say(`  STOP  a snapshot labelled "${LABEL}" is outstanding, taken ${snap.takenAt}.`);
      say('        The rotation has NOT been proven, so nothing here may be called post-rotation');
      say('        health. Run --compare first; it exits non-zero until every credential marked for');
      say('        rotation holds a different value.');
      say('\n✗ FAIL — rotation unverified. Refusing to report health as though rotation were done.\n');
      process.exit(1);
    }
    rotationNote = snap && snap.verifiedAt
      ? `rotation of label "${LABEL}" verified at ${snap.verifiedAt} on commit ${snap.verifiedCommit || '?'}`
      : `no rotation record for label "${LABEL}" — the checks below say nothing about rotation`;
  } catch (e) {
    // If the database is unreachable the checks below will say so properly. Do not let an inability
    // to read the rotation state masquerade as a verified rotation.
    rotationNote = `could not read the rotation record (${e.message}) — treat rotation as unproven`;
  }
  say(`  note  ${rotationNote}\n`);

  // 1. The database. A rotated DSN that does not connect is the failure mode that matters most,
  //    and it shows up here rather than at 09:10 tomorrow.
  try {
    const { query } = require('../src/lib/db');
    const r = await query('SELECT 1 AS n');
    if (r.rows[0].n === 1) ok('database connects and answers with the credential now in the environment');
    else bad('database returned something unexpected');
  } catch (e) { bad(`database did not connect: ${e.message}`); }

  // 2. The application, not just the server.
  try {
    const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(15000) });
    const j = await res.json();
    if (res.status === 200 && j.db === 'connected') ok(`/health 200, db connected, commit ${String(j.commit).slice(0, 7)}`);
    else bad(`/health returned ${res.status} db=${j && j.db}`);
  } catch (e) { bad(`/health unreachable: ${e.message}`); }

  try {
    const res = await fetch(`${base}/api/auth/me`, { signal: AbortSignal.timeout(15000) });
    if (res.status === 401) ok('/api/auth/me refuses anonymous access');
    else bad(`/api/auth/me returned ${res.status}, expected 401`);
  } catch (e) { bad(`/api/auth/me unreachable: ${e.message}`); }

  // 3. Webhook authentication is still ENFORCED.
  //    Deliberately tested with a WRONG secret, never a right one: /api/triggers/check EXECUTES
  //    the milestone triggers when the secret is accepted, so a "does the new secret work" test
  //    would fire real side effects to prove a configuration detail. A rejection proves the guard
  //    is active; the --compare run above proves the value changed. Together that is sufficient.
  for (const [path, label] of [['/api/triggers/check', 'TRIGGERS_SECRET'],
    ['/api/customers/engagement-event', 'ENGAGEMENT_SECRET']]) {
    try {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': 'deliberately-wrong' },
        body: JSON.stringify({ probe: true }),
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 401 || res.status === 403) ok(`${label}: a wrong secret is refused (${res.status})`);
      else if (res.status === 503) bad(`${label}: endpoint reports the secret is UNSET (503)`);
      else bad(`${label}: a wrong secret returned ${res.status} — expected 401/403`);
    } catch (e) { bad(`${label}: ${path} unreachable: ${e.message}`); }
  }

  say('\n   ══ STILL YOURS TO CHECK AT THE SOURCE ═════════════════════════════');
  say('   Nothing here can prove the OLD GitHub token was revoked — only that this server no');
  say('   longer uses it. Run this on your own machine, then clear it from history:');
  say('');
  say('      curl -s -o /dev/null -w \'%{http_code}\\n\' \\');
  say('        -H "Authorization: token $OLD_PAT" https://api.github.com/user     # expect 401');
  say('      unset OLD_PAT');
  say('');
  say('   And confirm the old admin password no longer authenticates:');
  say(`      curl -s -o /dev/null -w '%{http_code}\\n' -X POST ${base}/api/auth/login \\`);
  say('        -H "Content-Type: application/json" -d \'{"email":"…","password":"<old>"}\'  # not 200');
  say('');

  if (fail) { say(`✗ FAIL — ${fail} check(s) failed. Production is not verified healthy.\n`); process.exit(1); }
  say('✓ PASS — database, application and webhook authentication are healthy.');
  say(`  ${rotationNote}\n`);
}

async function main() {
  // First line of every run. If this is not the commit you just pushed, nothing below is the code
  // you think you are running, and the rest of the output is about a different program.
  say(`\n   [verify-rotation · running from commit ${COMMIT}]`);

  if (SNAPSHOT_DB) return snapshotDb();
  if (COMPARE_DB) return compareDb();
  if (SNAPSHOT) return snapshot();
  if (COMPARE) return compare();
  if (HEALTH) return health();

  // Default: an inventory of what is SET. No fingerprints, because the first version printed them
  // and that output is now in a chat transcript.
  say('\n── credential inventory · names and set/unset only\n');
  let missing = 0;
  for (const [name, required, shouldRotate] of CREDENTIALS) {
    const isSet = !!(process.env[name] && String(process.env[name]).trim());
    if (required && !isSet) missing += 1;
    say(`   ${pad(name, 32)}${pad(isSet ? 'set' : 'NOT SET', 10)}${shouldRotate ? 'to rotate' : ''}`);
  }
  say('\n   No fingerprints are printed here. To prove rotation:');
  say('     1. before:  --snapshot          (stored in Postgres, survives the redeploy)');
  say('     2. rotate in Railway, then redeploy so the process re-reads its environment');
  say('     3. after:   --compare           then   --health');
  say('     The snapshot row is deleted automatically when the comparison passes.\n');
  if (missing) { say(`✗ ${missing} required credential(s) unset.\n`); process.exit(1); }
}

// Exported so the test derives the rotation round from THIS list instead of keeping its own copy.
// It kept one, and the moment ruling 19 item 4 moved JWT_SECRET to expected-to-rotate the test
// failed — not because the script was wrong, but because a second copy of the list had drifted.
// Two lists that must agree and nothing forcing them to is the same defect as the permitted-role
// list that a mutation test caught earlier in this project.
module.exports = { CREDENTIALS };

if (require.main === module) {
  main().then(() => process.exit(0)).catch((e) => {
    console.error('verify-rotation failed:', e && e.message ? e.message : e);
    process.exit(1);
  });
}
