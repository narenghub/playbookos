// node --test src/lib/office/signatory-title.test.js
//
// ── THE OUTREACH TITLE IS ONE FACT HELD IN TWO PLACES ───────────────────────
//
// On 12 Oct 2026 the one-pager's signature changed from "Chief Executive Officer" to "Director", to
// match Naren's business card. `scripts/build-one-pager.js` records that change in writing. The
// governed-RFQ renderer was NOT updated with it, and nothing noticed for nearly two months —
// because no test asserted the title anywhere.
//
// The one-pager is attached to step 1 of all three outreach sequences, so a governed RFQ signed
// "Chief Executive Officer" went out with an attachment signed "Director": the same person, two
// titles, in one email.
//
// ⚠️ SO THESE TESTS COMPARE THE TWO SOURCES AGAINST EACH OTHER, not against a string I typed here.
// A test asserting `=== 'Director'` in both files would pass today and drift again the moment
// somebody changes one of them to something else — which is exactly the failure being fixed. What
// must hold is AGREEMENT; the value itself is the owner's to change, in one place, and have the
// other follow.
'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..', '..');
const RFQ_SRC = fs.readFileSync(path.join(__dirname, 'procurement-rfq.js'), 'utf8');
const ONE_PAGER = fs.readFileSync(
  path.join(ROOT, 'assets', 'abiozen-model.src.html'), 'utf8');

/** The title the one-pager signs him with — the artifact that follows the business card. */
function onePagerTitle() {
  const m = /<span class="role">([^<]+)<\/span>/.exec(ONE_PAGER);
  assert.ok(m, 'the one-pager has no <span class="role"> signature line any more — '
    + 'this test can no longer read the title it is meant to compare against');
  return m[1].trim();
}

/** The title the governed RFQ signs the principal with. */
function rfqPrincipalTitle() {
  const block = /const SIGNATORY_TITLES = Object\.freeze\(\{([\s\S]*?)\}\);/.exec(RFQ_SRC);
  assert.ok(block, 'SIGNATORY_TITLES is gone or no longer a frozen literal');
  const m = /super_admin:\s*'([^']+)'/.exec(block[1]);
  assert.ok(m, 'SIGNATORY_TITLES has no super_admin entry');
  return m[1].trim();
}

test('the governed RFQ signs the principal with the SAME title as the one-pager', () => {
  const paper = onePagerTitle();
  const rfq = rfqPrincipalTitle();
  assert.equal(rfq, paper,
    `the one-pager signs him "${paper}" and the governed RFQ signs him "${rfq}". `
    + 'They go out in the same email. Change both, or neither.');
});

test('admin and super_admin carry the same title — one person, one card', () => {
  const block = /const SIGNATORY_TITLES = Object\.freeze\(\{([\s\S]*?)\}\);/.exec(RFQ_SRC)[1];
  const admin = /\badmin:\s*'([^']+)'/.exec(block);
  const superAdmin = /super_admin:\s*'([^']+)'/.exec(block);
  assert.ok(admin && superAdmin);
  assert.equal(admin[1], superAdmin[1],
    'the principal is signed differently depending on which administrative role his row happens '
    + 'to hold, which is a platform detail no supplier should be able to infer');
});

test('the fallback title in resolveSignatory agrees with the table', () => {
  // `SIGNATORY_TITLES[role] || '<fallback>'` — the fallback fires only if the map ever loses the
  // role, and a fallback that disagrees with the map is a second source of truth waiting to drift.
  const m = /title:\s*SIGNATORY_TITLES\[ceo\.role\]\s*\|\|\s*'([^']+)'/.exec(RFQ_SRC);
  assert.ok(m, 'the admin/super_admin fallback title is gone or reshaped');
  assert.equal(m[1], rfqPrincipalTitle(),
    'the fallback would sign him with a different title than the map does');
});

test('the procurement roles keep their own titles — this is not a blanket rename', () => {
  // The fix was about the PRINCIPAL's title. A procurement signatory is still signed as
  // procurement; conflating the two would misrepresent who wrote the letter.
  const block = /const SIGNATORY_TITLES = Object\.freeze\(\{([\s\S]*?)\}\);/.exec(RFQ_SRC)[1];
  assert.match(block, /procurement_director:\s*'Procurement Director'/);
  assert.match(block, /procurement_team:\s*'Procurement'/);
});

test('no title is hardcoded as a bare literal in the rendered letter', () => {
  // The whole design refuses a literal-person fallback, because two governed RFQs were once
  // prepared signed by a departed Procurement Director. A hardcoded TITLE is the same defect one
  // field over: it survives the person it described.
  const code = RFQ_SRC
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const titles = (code.match(/'Chief Executive Officer'/g) || []).length;
  assert.equal(titles, 0,
    'the CEO title is still written into the code somewhere — it contradicts the business card '
    + 'and the one-pager');
});
