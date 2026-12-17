// ── Classic-nav parity proof (READ-ONLY) ──
//
// PRODUCT_NAV is flag-gated and the contract is that with the flag OFF the classic sidebar is
// BYTE-IDENTICAL to what it was before any pnav work. Every pnav change has to prove that, not
// claim it — the two paths live in the same function (buildNav) and share NAV_SECTIONS,
// navSectionVisible and passesPageReads, so a careless edit reaches both.
//
// This lifts the classic branch's inputs and its exact template out of public/index.html at two
// git revisions, runs them for all 13 roles, and byte-compares the resulting HTML. It parses the
// file rather than importing it because the SPA is one inline <script> that expects a DOM.
//
// Run:  node scripts/verify-classic-nav-parity.js [baseRef]        (default HEAD)

const { execSync } = require('child_process');
const vm = require('vm');
const { BUILT_IN_ROLES } = require('../src/lib/roles');

const BASE_REF = process.argv[2] || 'HEAD';
const FILE = 'public/index.html';

function grab(src, re, what) {
  const m = src.match(re);
  if (!m) throw new Error(`could not locate ${what} — the file shape changed, fix this script`);
  return m[0];
}

/**
 * Rebuild the classic nav for one revision of index.html.
 * Everything below is lifted verbatim from the file; nothing is re-implemented here, so the
 * proof cannot drift from the thing it is proving.
 */
function classicNavFor(src) {
  const navSections   = grab(src, /const NAV_SECTIONS = \[[\s\S]*?\n\];/, 'NAV_SECTIONS');
  const navFamilies   = grab(src, /const NAV_FAMILIES = \{[\s\S]*?\n\};/, 'NAV_FAMILIES');
  const navPageReqs   = grab(src, /const NAV_PAGE_REQS = \{.*?\};/, 'NAV_PAGE_REQS');
  const sectionVisible= grab(src, /function navSectionVisible\([\s\S]*?\n\}/, 'navSectionVisible');
  const pageReads     = grab(src, /function passesPageReads\([\s\S]*?\n\}/, 'passesPageReads');
  const canRead       = grab(src, /function roleCanRead\([\s\S]*?\n\}/, 'roleCanRead');

  // The classic branch of buildNav, verbatim. If this template ever changes the diff shows up
  // as a parity failure, which is exactly the alarm we want.
  const tpl = grab(src,
    /const html = NAV_SECTIONS\.map\(section => \{[\s\S]*?\}\)\.join\(''\);/, 'classic buildNav branch');

  const ctx = { window: {}, console };
  vm.createContext(ctx);
  vm.runInContext(`${navFamilies}\n${navSections}\n${navPageReqs}\n${sectionVisible}\n${pageReads}\n${canRead}
    globalThis.__render = function(role, tiers) { ${tpl} return html; };`, ctx);
  return ctx.__render;
}

function tiersFor(role) {
  const def = BUILT_IN_ROLES[role];
  return (def && def.tiers) || {};
}

// Roles that did not exist at the base ref cannot have a parity contract — there is nothing to be
// identical TO. They are reported as NEW with their nav printed in full, so a deliberately-added role
// shows what it added instead of failing as a regression, and a role added by accident is still loud.
const baseRoles = new Set(Object.keys(
  (() => { try { return require('vm').runInNewContext(
      execSync(`git show ${BASE_REF}:src/lib/roles.js`, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
        .match(/const BUILT_IN_ROLES = \{[\s\S]*?\n\};/)[0] + '\nBUILT_IN_ROLES;'); }
    catch (e) { console.warn(`(could not read roles.js at ${BASE_REF}: ${e.message}) — treating every role as pre-existing`); return null; }
  })() || BUILT_IN_ROLES));

const roles = Object.keys(BUILT_IN_ROLES);
const before = classicNavFor(execSync(`git show ${BASE_REF}:${FILE}`, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
const after = classicNavFor(require('fs').readFileSync(FILE, 'utf8'));

console.log(`Classic nav (PRODUCT_NAV OFF) — ${BASE_REF} vs working tree`);
console.log(`${roles.length} roles\n`);

// DECLARED, INTENDED CHANGES. A parity script that can only say "different" is a script somebody turns
// off the first time they change the nav on purpose. Each entry names a role and the exact pages it should
// gain or lose; the run passes if the real diff matches, and FAILS if it differs even slightly — so an
// intended change does not become cover for an unintended one.
// It compares against a REF (HEAD by default), so these describe the diff versus THAT — not a running
// history. Once a change is committed it becomes the baseline and its entry has to come out, or the script
// expects a diff that is no longer there. That caught me: the Platform entries below were left in after
// they had already landed, and every role failed.
//
// Previously declared and now part of the baseline, kept only as a record of what changed when:
//   2026-09-29  super_admin +decision-engine +data-pipeline +execution-graph   (Platform got its
//               three unreachable pages), admin −sku-economics −settings        (Platform → super-admin only)
//   2026-09-30  EVERY role +outreach  (the Outreach page went into OPERATIONS, access:'*')
//   2026-09-30  super_admin / admin / partner +sitenex-contracts  (SiteNex Phase 3)
//   2026-10-01  partner +sitenex-prospects (NAV_PAGE_REQS moved it to [["sitenex"]]),
//               super_admin / admin +sitenex-partners (the territory admin, gated on 'intelligence',
//               which the partner role does not hold — the two moved in OPPOSITE directions in one
//               commit, which is the whole argument for declaring them)
//   2026-10-01  super_admin / admin / procurement_director / business_dev / seo_specialist
//               +lab-connect  (the LabConnect directory, INTELLIGENCE section, [["intelligence"]])
//
//   2026-10-01  super_admin / admin / procurement_director / business_dev / seo_specialist
//               +lab-connect-agent  (same five as lab-connect, same INTELLIGENCE shelf — now baseline)
//
// The LabConnect Agent note that used to sit here, kept because it is the clearest statement of why
// a declared set is a rule and not a list:
//
// 2026-10-01, LabConnect Agent: the same FIVE roles gain `lab-connect-agent` — super_admin, admin,
// procurement_director, business_dev and seo_specialist. That set is not a choice made page by page;
// it is exactly the set that already sees Research Institutions and Clinical Demand Intelligence,
// because the page sits in the INTELLIGENCE section (access: admin, procurement, seo, business_dev)
// on [["intelligence"]]. Any other shelf on that tier produces the same five.
//
// `lab-connect` IS NOT LISTED HERE ANY MORE. It landed in the previous commit, so it is the baseline
// now, and leaving it in made this script expect a diff that is no longer there — all five roles
// failed. That is the exact drift the note above describes, and it is recorded in the history block
// rather than left in EXPECTED.
//
// WHAT MATTERS IS WHO IS ABSENT. `partner` does NOT gain either page, and must not: a SiteNex web
// partner has no business holding a directory of pharmaceutical testing laboratories, still less a
// list of their prospective clients. If `partner` ever appears here, a page has been moved to a tier
// the partner role holds and that is a cross-product leak, not a nav tweak.
// 2026-10-09, SCOPE Europe 2026: SEVEN roles gain `scope-europe`. That set is not a choice either —
// it is EXACTLY the set that already sees `cphi-milan`, because the page sits in the same EVENT
// AGENT section on the same gate, [["intelligence","procurement"]], matching the route's
// requireAnyTier('intelligence','procurement'). Verified role by role rather than assumed.
//
// The first version of this page had NO NAV_PAGE_REQS entry at all, which fails OPEN: it showed to
// anyone holding the section, gated by nothing. It happened to produce the same seven, but by
// accident rather than by rule, and the next page added that way would not be so lucky.
//
// WHO IS ABSENT still matters most. `partner` does not gain it and must not — a SiteNex web partner
// has no business holding a pharmaceutical event's target list. `sales_team` and `support_team` are
// also correctly out.
// 2026-11-06, Federal Contracts (the PRPA tracker): TWO roles gain `prpa-tracker` — super_admin and
// admin, and only those two. That is not a page-by-page choice either: the page sits in the FEDERAL
// section, whose access list is ['admin'], so it reaches exactly the roles that already see
// `prpa-command`. Any third role appearing here means the section's access list was widened, which
// is a different decision from adding a page to it.
//
// WORTH KNOWING, because it is a deliberate asymmetry rather than an oversight: the API behind this
// page is gated on the `procurement` TIER (requireTier('procurement') in src/api/prpa.routes.js),
// which is wider than the nav. So a procurement director holds the data but is not shown the page.
// The nav is the narrower of the two on purpose — ruling 1 made the federal surface owner-first —
// and widening it is a one-line change to the section's access list when that is wanted.
//
// `scope-europe` IS NO LONGER LISTED. It landed in an earlier commit, so it is the baseline now,
// and the seven entries that still expected it were the exact drift the note above describes:
// an expectation of a diff that no longer exists. Recorded here rather than left in EXPECTED.
// `prpa-tracker` IS NO LONGER LISTED. It landed, so it is the baseline now, and the two entries that
// still expected it were the same stale-expectation drift this file keeps recording: both admin roles
// failed against a diff that no longer exists.
//
// 2026-11-10, Decision Queue: TWO roles gain `decisions` — super_admin and admin, and only those two.
// The page sits in the EXECUTIVE section, whose access list is ['admin','director'], so the section
// alone would have drawn it for three directors as well. It does not, because `decisions` is listed in
// NAV_ADMIN_ONLY, which narrows passesPageReads for pages no section's `access` can express — every
// family list containing an admin also contains directors, and there is no admin-only section but
// Platform, which is super_admin.
//
// THAT NARROWING IS THE POINT, AND THIS RUN IS THE PROOF OF IT. The route is adminOnly because the
// queue crosses tiers by construction: a federal notice (procurement), a buyer inquiry (sales), a
// performance escalation (team). A director drawn this page would get a 403 — and the alternative,
// widening the route to match the section, would be a new cross-tier read path dressed up as a
// dashboard. The twelve other roles are byte-identical, which is what says the gate works rather
// than that it was intended.
//
// WHO IS ABSENT matters most here of all. If `sales_director`, `procurement_director` or
// `recruitment_director` ever appears in this diff, the admin-only gate has been removed or moved
// after the admin short-circuit in passesPageReads — where it narrows nothing — and this screen is
// showing one tier's work to another.
// 2026-11-10, AI Spend: the same TWO roles, for the same reason and through the same mechanism —
// `spend` sits beside `decisions` in the admin-only list inside passesPageReads. llm_spend_log is
// PLATFORM spend on one API key, not tenant data, so serving it to a director would not merely be
// a 403 waiting to happen; it would be one tenant shown a figure that is not theirs to see.
// `decisions` IS NO LONGER LISTED — it landed in 73e80be, so it is the baseline. Leaving it in
// expected a diff that no longer exists and failed both admin roles, which is the third time this
// file has recorded exactly that. The history block above is where a landed entry goes.
// 2026-11-11, Approvals: the same TWO roles again, through the same mechanism — 'approvals' sits
// beside 'decisions' and 'spend' in the admin-only list inside passesPageReads. The reason is
// stronger here than for either of those: the detail view renders the FROZEN MESSAGE of a held
// commercial action, so a nav rule that let a director through would be a disclosure change
// dressed as a sidebar entry, and one that merely showed them the link would offer a door that
// 403s. If any director role ever appears in this diff, that gate has been removed or moved after
// the admin short-circuit, where it narrows nothing.
//
// `spend` IS NO LONGER LISTED — it landed, so it is the baseline. Leaving it in expected a diff
// that no longer exists, which is the fourth time this file has recorded exactly that drift. The
// history block above is where a landed entry goes.
// 2026-12-07, EstateNex: the same TWO roles gain `estatenex-command`, through the ESTATENEX section
// (access: admin + the estatenex family) on [["estatenex"]] — a tier no Abiozen role holds, so no
// director or team role can appear in this diff. The new estatenex_team role reports as NEW.
// `approvals` IS NO LONGER LISTED — it landed, so it is the baseline.
// 2026-12-07, EstateNex Property Intelligence (PR #3): the same TWO roles gain the four EstateNex
// workspace pages, all on [["estatenex"]]. `estatenex-command` landed in the previous PR and is baseline.
// ── TWO SETS OF GAINS AGAINST ONE BASELINE, SO THE RESOLUTION IS THE UNION ──
//
// 2026-12-11, EstateNex menu restored (founder, option 2): every EstateNex page is back in the
// section, on the tiers it had at 18ab30c. Against d4cf89d the administrators regain the four
// plumbing pages and the associate regains those four plus the Command Center.
//
// 2026-12-12, the Cloud Office work adds `workforce` and `my-work`. `workforce` goes to
// super_admin and admin and ONLY those two: it sits in EXECUTIVE (access: admin + director), so a
// director would see the section — but the page is named in the admin-only list inside
// passesPageReads(), for the same reason 'decisions' is, because /api/workforce and
// /api/workforce/report are adminOnly server-side and drawing the link for a director would offer
// a door that 403s. If a director ever appears in this diff, the gate and the nav have drifted.
//
// `my-work` is listed here only for the roles that have an EXPECTED override; every other role
// picks it up from defaultExpectedFor() below. An override must state EVERYTHING its role gains,
// because it replaces the default rather than adding to it.
//
// Both changes are gains against the SAME baseline, so neither reduces the other: the EstateNex
// pages and the two Cloud Office pages are simply both expected. Resolving this by picking one
// side would have reported the other as an undeclared nav change.
// ── AND THE ESTATENEX EXPECTATIONS ARE GONE, BECAUSE THE BASELINE MOVED ─────
//
// They were correct when written: at d4cf89d those pages were missing and the restoration added
// them back, so each role GAINED them. The comparison baseline is now fc85574, which contains the
// restoration — so they are BASELINE, not gains, and expecting them made every listed role expect
// pages it already has. The checker said so precisely: super_admin and admin gain
// "workforce, my-work", nothing else.
//
// This is the trap this file's own comment names, met for the second time in two days: a stale
// expectation is harmless only while no role's nav differs, and becomes a wrong expectation the
// moment one does. The rule it implies is worth stating — an EXPECTED entry describes a DIFFERENCE
// from a baseline, so it has to be re-derived whenever the baseline advances, and it cannot be
// carried forward across a reconciliation on the assumption that it still holds.
//
// estatenex_team has no entry at all now: its only gain is `my-work`, which defaultExpectedFor()
// already gives every non-partner role. An override that merely restates the default is one more
// place for the two to drift apart.
//
// 2026-12-13 adds `commercial-workforce`, the founder commissioning surface, and it goes to
// super_admin and admin and ONLY those two for exactly the reason `workforce` does: it sits in
// EXECUTIVE (access: admin + director), so a director would see the SECTION — but the page is named
// in the admin-only list inside passesPageReads(), because every route it calls is adminOnly server
// side (the mandate surface, the import, Run Now, the stop routes). Drawing the link for a director
// would offer a door whose only outcome is a 403. If a director ever appears in this diff, the gate
// and the nav have drifted apart.
//
// ── AND `workforce` AND `my-work` ARE GONE FROM HERE, FOR THE THIRD TIME ────
//
// I first added commercial-workforce ALONGSIDE them, reasoning that an override replaces the
// default so the entry must list everything. The rule is right; the list was wrong. The comparison
// baseline has advanced past the commits that introduced those two pages, so they are BASELINE now,
// not gains — and the checker said so precisely: the only gain is commercial-workforce.
//
// That is this file's own warning met a third time in as many days, and I walked into it while
// quoting it. An EXPECTED entry describes a DIFFERENCE FROM A BASELINE, so it must be RE-DERIVED
// whenever the baseline moves, never carried forward on the assumption that it still holds. The
// reliable way to write one is to read what the checker reports and declare that, rather than to
// reason about what the change ought to have produced.
const EXPECTED = {
  super_admin:          { gained: ['commercial-workforce'], lost: [] },
  admin:                { gained: ['commercial-workforce'], lost: [] },
};
// 'my-work' is §2's employee surface and it lives in OPERATIONS, whose access is '*' — so EVERY
// role gains it, and that is the point: an employee who cannot reach the page cannot see the work
// they were given. Declared as the default rather than listed fifteen times, because the next role
// added should inherit it without anybody remembering to.
//
// It is NOT a widening: every read behind it is scoped to the caller's own assignments at the
// database, and a non-member is refused with a reason rather than shown an empty list.
const DEFAULT_GAINED = ['my-work'];
// The one role that does NOT gain it: a partner is an external party, not an employee, and the
// server would refuse them. Declared so the exclusion is visible here rather than only in the SPA.
const NO_MY_WORK = new Set(['partner']);
// Retired to empty, because 'outreach' is now in the BASELINE. Left as-is it expected every unchanged
// role to gain a page it already has — which is harmless only while no role's nav differs at all, and
// becomes a wrong expectation the moment one does. EXPECTED[role] REPLACES this rather than merging, so
// the entries above must each list their full gained set.
const defaultExpectedFor = (role) => ({ gained: NO_MY_WORK.has(role) ? [] : DEFAULT_GAINED, lost: [] });
const linksOf = (html) => [...html.matchAll(/navigate\('([^']+)'\)/g)].map(m => m[1]);

let mismatched = 0, added = 0, accepted = 0;
for (const role of roles) {
  const t = tiersFor(role);
  const b = after(role, t);
  if (!baseRoles.has(role)) {
    added++;
    const links = [...b.matchAll(/navigate\('([^']+)'\)/g)].map(m => m[1]);
    console.log(`  NEW        ${role.padEnd(22)} ${b.length} bytes — ${links.length} page(s): ${links.join(', ')}`);
    continue;
  }
  const a = before(role, t);
  const same = a === b;
  if (same) { console.log(`  IDENTICAL  ${role.padEnd(22)} ${b.length} bytes`); continue; }

  // Report the diff as PAGES, not as truncated HTML — 200 characters of identical markup told nobody
  // anything about what actually changed.
  const gained = linksOf(b).filter(x => !linksOf(a).includes(x));
  const lost = linksOf(a).filter(x => !linksOf(b).includes(x));
  const exp = EXPECTED[role] || defaultExpectedFor(role);
  const matches = exp && String(exp.gained.slice().sort()) === String(gained.slice().sort())
                      && String(exp.lost.slice().sort()) === String(lost.slice().sort());
  if (matches) {
    accepted++;
    console.log(`  EXPECTED   ${role.padEnd(22)} ${b.length} bytes` +
      (gained.length ? `  +${gained.join(', ')}` : '') + (lost.length ? `  −${lost.join(', ')}` : ''));
  } else {
    mismatched++;
    console.log(`  DIFFERENT  ${role.padEnd(22)} ${b.length} bytes`);
    console.log(`    gained : ${gained.join(', ') || '(none)'}`);
    console.log(`    lost   : ${lost.join(', ') || '(none)'}`);
    if (exp) console.log(`    EXPECTED gained ${exp.gained.join(', ') || '(none)'} / lost ${exp.lost.join(', ') || '(none)'}`);
    else console.log(`    no entry in EXPECTED — if this change is intended, declare it there`);
  }
}

console.log();
if (mismatched) { console.error(`FAIL — ${mismatched}/${roles.length} role(s) differ in a way nobody declared`); process.exit(1); }
console.log(`PASS — ${roles.length - added - accepted} role(s) byte-identical` +
  (accepted ? `, ${accepted} changed exactly as declared in EXPECTED` : '') +
  (added ? `, ${added} new role(s) listed above` : ''));
