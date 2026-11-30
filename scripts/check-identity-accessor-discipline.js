#!/usr/bin/env node
// ── ONE MODULE OWNS `user_companies`, AND A CHECK KEEPS IT THAT WAY ─────────
//
//   node scripts/check-membership-accessor-discipline.js
//     exit 0 = no module outside the accessor touches the membership table in SQL
//
// `user_companies` decides who may act for which company. The predicate that makes it safe is six
// conditions long — global account status, scoped revocation, effective dates, company status and
// two separate external-role screens — and the K1 ruling already said what happens to a rule like
// that when it is left to discipline:
//
//   "If the proposed enforcement only works because every developer remembers to write
//    WHERE company_id = ?, K1 is not complete."
//
// So callers never write the predicate, because they are never given the table name. This check is
// the difference between "every developer remembers" and "a check fails if they don't".
//
// The membership table is deliberately NOT in office/schema.js KERNEL_TABLES: that list routes a
// table through src/lib/office/scope.js, whose predicate IS the company scope, and this is the
// table that decides company scope. Reading it through the thing it authorizes is circular. Same
// discipline, separate accessor, separate check.
//
// ── COMMENTS ARE NOT CODE ───────────────────────────────────────────────────
//
// Source is stripped of comments and strings before matching. Five guards in this repository have
// fired on their own documentation — a forbidden verb inside a list of forbidden verbs, an
// identifier inside the comment explaining why it was removed — and each time the fix was to match
// statements rather than words. A file explaining why it must not query `user_companies` must not
// fail for containing that sentence.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { blankNonCode } = require('./js-lex');

const ROOT = path.join(__dirname, '..');
// Each company-scoped table, with the ONE module allowed to touch it. Generalised when
// workflow_companies arrived: a second copy of this check, differing only in a table name, is the
// duplication these single-accessor rules exist to prevent.
//
// `agent_memory` (B3.1) joined on that argument rather than getting a third copy of this file. It
// is not an identity table, but it is governed by the identical rule and fails the identical way:
// it is company-scoped, so a read that forgets `AND company_id = $n` is a cross-tenant disclosure
// with a primary-key index on it. What these tables have in common is not their subject — it is
// that one missing predicate crosses a company boundary.
const TABLES = Object.freeze({
  user_companies: 'src/lib/identity/company-membership.js',
  workflow_companies: 'src/lib/identity/workflow-company.js',
  agent_memory: 'src/lib/office/memory.js',
});

// Each exemption carries the reason it is one. A list of bare paths becomes a place to add a file
// rather than a decision somebody made.
const EXEMPT = new Map([
  ['scripts/sv-operational-window.js',
    'the read-only operating-window reader. It COUNTS agent_memory rows written inside a time '
    + "window, which is the one form that question takes: the accessor's live predicate is several "
    + 'conditions long and written to hide rows a reader should not see — superseded, expired — and '
    + '"how many rows were written between 06:00 and now" is a claim about rows that EXIST, not '
    + 'about what one company may see. It also holds no company context and must not resolve one, '
    + 'because choosing a company IS the isolation boundary, and this reader reports platform-wide '
    + 'counts as commissioning evidence. It writes nothing: sv-operational-evidence.test.js asserts '
    + 'the absence of every write form against its source AND that it cannot resolve a context, so '
    + 'this exemption stops being true the moment the reader grows a write — rather than staying a '
    + 'justification that used to be accurate.'],
  ['scripts/check-dev-memory-isolation-db.js',
    'the development memory-isolation check (owner directive 2026-11-28 §2). Its WRITES go through '
    + 'office/memory.remember; the direct SQL is the MEASUREMENT, and it has to be direct for two '
    + 'reasons. The cross-company assertions go in as RAW INSERTs because the claim is that '
    + 'POSTGRES refuses them — agent_memory_supersedes_same_company is a composite foreign key, and '
    + 'a write that went through the accessor would be testing the accessor instead of the '
    + 'constraint. And it reads company_id back off a row to prove that a companyId in the INPUT '
    + 'does not override the context, which the accessor cannot answer because the accessor is the '
    + 'thing under test. Disposable cluster; every fixture created and removed by id.'],
  ['scripts/membership-proposal-is-readonly.test.js',
    'it names user_companies inside ASSERTIONS that the proposal must not write to it. Prose about '
    + 'SQL, not SQL — the scanner cannot tell them apart, and the alternative is a test that '
    + 'cannot say which table it is protecting.'],
  ['scripts/check-membership-proposal-db.js',
    'the B7.18 dry-run check. It uses grantMembership for the one membership it creates, and reads '
    + 'user_companies directly ONLY to count rows before and after — the assertion that the '
    + 'proposal wrote nothing. Counting through the accessor would ask the tool to confirm itself.'],
  ['scripts/propose-company-memberships.js',
    'the B7.18 proposal. It reads memberships through membersOfCompany and never writes; its own '
    + 'read-only test forbids every INSERT, UPDATE and DELETE, and forbids deriving a membership '
    + 'from a domain, a title or a workflow mapping.'],
  ['scripts/check-autonomous-office-cycle-db.js',
    'the B3.10 cycle driver. It uses the real accessors everywhere it acts — grantMembership for '
    + 'the membership, office/memory for recall, scoped-operations for the task — and reaches the '
    + 'tables directly in exactly two places: its CLEANUP, and the briefing recount in step 13, '
    + 'which must come from an INDEPENDENT path or the briefing would be checked against itself. '
    + 'Its own disposable cluster; no URL override.'],
  ['scripts/check-unattended-cycle-db.js',
    'Priority 2\'s unattended-cycle check. It reads agent_memory directly in ONE place: the '
    + 'assertion that the REPORT phase wrote its memory rows under the subject prefix the planner '
    + 'reads back. Recalling them through office/memory would ask the writer to confirm its own '
    + 'write, and the subject prefix is the whole claim — a recall helper that filtered on it '
    + 'would make the assertion unfalsifiable. Its own disposable cluster; fixtures by recorded '
    + 'id; the CYCLE itself writes only through office/memory.remember.'],
  ['scripts/check-running-scheduler-db.js',
    'B3.16\'s running-scheduler check. It reads agent_memory in two places, both assertions about '
    + 'what the REAL server.js process wrote while unattended: that the subjects carry the prefix '
    + 'the planner reads back, and that a repeated REPORT phase did not multiply them. The writer '
    + 'is another process; recalling through office/memory here would put the observer and the '
    + 'observed in one module. Its own disposable cluster; fixtures by recorded id.'],
  ['scripts/check-phase-idempotency-db.js',
    'B3.17\'s phase-idempotency check, whose subject is the CONSTRAINT rather than the data. It '
    + 'counts agent_memory rows for one run and subject after five concurrent writes, and its '
    + 'control DROPS uq_agent_memory_run_subject and counts the duplicates that then appear — rows '
    + 'the accessor\'s live predicate exists to hide, which is exactly why recall cannot answer '
    + 'the question. It writes memory only through office/memory.remember; the direct reads are '
    + 'the measurement. Disposable cluster; fixtures created and removed by id; it restores the '
    + 'index and asserts the restoration.'],
  ['scripts/check-negative-paths-db.js',
    'B3.18\'s negative-path check. It counts agent_memory rows for one run to assert that a FAILED '
    + 'memory write left NOTHING — a question the accessor cannot answer, because its live '
    + 'predicate is written to hide rows a reader should not see and the claim here is that there '
    + 'are no rows at all. The cycle itself writes only through office/memory.remember, which is '
    + 'what the section breaks on purpose. The user_companies statement is fixture cleanup by id.'],
  ['scripts/check-whatsapp-boundary-db.js',
    'The WhatsApp transmission-boundary check. Its fixture membership is granted through '
    + 'grantMembership, and the one user_companies statement is CLEANUP BY RECORDED ID: '
    + 'revokeMembership deliberately writes a revocation rather than deleting the row, which is '
    + 'right for the product and wrong for a fixture, because user_companies references users and '
    + 'the user cleanup fails while the row survives. Deleted by the ids this run inserted — never '
    + 'by timestamp, never by pattern — and the check asserts afterwards that none of its fixture '
    + 'users remain. It reads nothing from the table.'],
  ['scripts/check-business-capabilities-db.js',
    'B3.5\'s read-only capability check. Its fixture memberships are granted through '
    + 'grantMembership — the first version INSERTed into user_companies directly and this scanner '
    + 'refused it, correctly, so the fixture is now built by the same road the product uses and '
    + 'traverses assertActorMayManage on the way in. The remaining user_companies statement is '
    + 'cleanup by recorded id: revokeMembership is deliberately not a delete, which is right for '
    + 'production and wrong for a disposable fixture that must leave the cluster as it found it. '
    + 'Every employee the check READS comes back through employeesOf, which delegates to this '
    + 'accessor, and section 3 proves two companies cannot see each other\'s rows through it.'],
  ['scripts/check-operational-facts-db.js',
    'B3.19\'s operational-facts check. It grants its fixture membership through grantMembership and '
    + 'reads every figure through the facts source; the direct statements are the INDEPENDENT '
    + 'recount that the owner\'s Priority 4 requires ("verify every briefing figure against '
    + 'independent evidence") plus fixture cleanup by id. A recount routed through the accessor '
    + 'under test is not a recount.'],
  ['scripts/check-reliability-sampler-db.js',
    'B4.7\'s harness check. It COUNTS rows in six tables, agent_memory among them, before and '
    + 'after running the sampler — the assertion being that the sampler wrote NONE. A count is the '
    + 'only form that question takes, and routing it through the accessor would apply a live '
    + 'predicate that hides rows, which is the opposite of what "nothing was written" needs. It '
    + 'writes nothing to the table itself.'],
  ['src/lib/identity/company-membership.js',
    'THE accessor for user_companies. Its whole purpose is to own that table.'],
  ['src/lib/identity/workflow-company.js',
    'THE accessor for workflow_companies — which company a scheduled workflow acts for.'],
  ['src/lib/identity/schema.js',
    'the DDL that creates the table and its indexes.'],
  ['scripts/check-company-membership-db.js',
    'asserts the DATABASE constraints directly — a CHECK constraint cannot be proved through an '
    + 'accessor that is written to satisfy it, and its fixtures are removed by id.'],
  ['scripts/check-identity-accessor-discipline.js',
    'this file.'],
  ['src/lib/identity/company-membership.test.js',
    'unit tests for the accessor itself.'],
  ['src/lib/identity/workflow-company.test.js',
    'unit tests for the accessor itself.'],
  ['scripts/propose-workflow-company-mappings.js',
    'NAMES the table in its report text and recommendation; reads live mappings only through '
    + 'workflow-company.js allMappings(). scripts/proposal-is-readonly.test.js asserts it cannot '
    + 'INSERT, UPDATE, DELETE or call the accessor\'s writers.'],
  ['scripts/check-workflow-company-scoping-db.js',
    'inserts the four approved mappings as FIXTURES to prove its tripwire fires, then removes them '
    + 'BY ID. It reads live mappings only through workflow-company.js allMappings(); the direct SQL '
    + 'is the fixture cleanup, which must not depend on the accessor it is testing around.'],
  ['scripts/check-office-memory-integration-db.js',
    'drives the REAL Executive Agent against a disposable cluster, so its raw SQL is fixture setup and cleanup for rows this run created: it counts memories and outcomes by the fixture COMPANY IDS it inserted, and forces failures by intercepting specific statements to prove a failed review writes nothing. The agent itself reaches the tables only through the accessors — that is what is being verified.'],
  ['scripts/check-office-k2-db.js',
    'deletes the agent_memory rows ITS OWN agent run produced, scoped to the fixture company ids '
    + 'it created, because agent_memory references companies ON DELETE RESTRICT and the company '
    + 'cleanup fails without it. Still by an id this run made: never by timestamp, never by '
    + 'pattern. It reads nothing from the table.'],
  ['scripts/validate-k1-deployed.js',
    'NAMES the three company-scoped tables in AUTHORIZED_COMPANY_ID_TABLES, which is a list of '
    + 'table names compared against information_schema — it is the authoritative record of which '
    + 'tables may carry company_id, not a query against any of them. A validator whose whole job '
    + 'is to notice an unauthorized company_id column must be allowed to name the authorized ones.'],
  ['scripts/validate-k2-deployed.js',
    'COUNTS leftover agent_memory rows for the fixture companies it created, as part of proving '
    + 'that nothing survived its rollback. The accessor cannot serve that: the question is whether '
    + 'ANY row remains, including one the live predicate would filter out as superseded or expired '
    + '— a leak the accessor would politely hide. It reads only a COUNT, writes nothing, and '
    + 'guards the table name with to_regclass so an unmigrated production database reads as zero.'],
  ['src/lib/identity/scoped-operations.js',
    'THE accessor for the company_id columns B7.21 added to the operational tables, and it reads '
    + 'the roster through company-membership.js rather than writing a second predicate. Every '
    + 'function takes a resolved context and none takes a company id.'],
  ['scripts/check-record-ownership-db.js',
    'asserts the DATABASE constraints directly and goes around the accessor on purpose: two '
    + 'partial unique indexes and the NULL-is-invisible property cannot be proved through code '
    + 'written to satisfy them, and the central assertion is that an UNATTRIBUTED row is returned '
    + 'to nobody — which requires inserting one. Disposable cluster; fixtures removed by id.'],
  ['src/lib/office/memory.js',
    'THE accessor for agent_memory, and its DDL. Its whole purpose is to own that table — and it '
    + 'is the only module that may, because every function it exports takes a resolved company '
    + 'context and reads the company off it rather than accepting one.'],
  ['scripts/check-office-memory-db.js',
    'asserts the DATABASE constraints directly, going around the accessor on purpose: a composite '
    + 'foreign key and a partial unique index cannot be proved through code written to satisfy '
    + 'them. Its fixtures are recorded and removed by id, and it reports leaks.'],
  ['scripts/proposal-is-readonly.test.js',
    'the table name appears inside the REGEXES that assert the proposal tool cannot write to it — '
    + 'a test whose whole subject is "no SQL against this table" must be allowed to quote the SQL '
    + 'it forbids.'],
]);

const violations = [];
const checked = [];

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) { yield* walk(abs); continue; }
    if (e.name.endsWith('.js')) yield abs;
  }
}

for (const dir of ['src', 'scripts']) {
  const base = path.join(ROOT, dir);
  if (!fs.existsSync(base)) continue;
  for (const abs of walk(base)) {
    const rel = path.relative(ROOT, abs);
    if (EXEMPT.has(rel)) { checked.push(`exempt  ${rel} — ${EXEMPT.get(rel)}`); continue; }
    const raw = fs.readFileSync(abs, 'utf8');
    const present = Object.keys(TABLES).filter((t) => raw.includes(t));
    if (!present.length) continue;                 // cheap path: most files never mention it
    // Comments AND string literals blanked: a SQL string is where the table name would actually
    // appear, so this would hide the violation — hence the second pass below on raw lines that
    // survive comment-stripping only.
    const codeOnly = blankNonCode(raw);
    const commentsStripped = require('./js-lex').blankCommentsOnly(raw);
    for (const table of present) {
      if (codeOnly.includes(table) || commentsStripped.includes(table)) {
        const lines = commentsStripped.split('\n')
          .map((l, i) => (l.includes(table) ? `${rel}:${i + 1}` : null))
          .filter(Boolean);
        violations.push(`${rel} queries ${table} outside its accessor (${lines.join(', ') || 'in code'}). `
          + `Use ${TABLES[table]}: the live predicate is several conditions long and a second copy `
          + 'of it will drift from this one.');
      } else {
        checked.push(`ok      ${rel} mentions ${table} only in comments`);
      }
    }
  }
}

for (const line of checked) console.log(`  ${line}`);
if (violations.length) {
  console.error(`\nFAIL — ${violations.length} module(s) reach past the membership accessor:\n`);
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}
console.log(`\nOK: ${Object.keys(TABLES).join(' and ')} are reached only through their accessors.`);
process.exit(0);
