#!/usr/bin/env bash
# ── EVERYTHING THAT MUST PASS BEFORE A PUSH. ONE VERDICT: THE EXIT CODE. ───────
#
#   scripts/preflight.sh   →  exit 0 = safe to push.  Anything else = do not push.
#
# Run this ON ITS OWN. Then read the exit code. Then decide to push, as a separate command.
#
# WHY IT IS ONE SCRIPT: on 2026-09-30 I broke production twice in one session by reading the tail of a
# multi-line report instead of its verdict — once with `spa-check.js | tail -1` (block 1 was broken, block 6
# said OK), and again by putting the test suite and `git push` in a single `&&` chain and reading the last
# line. A run whose result is a number cannot be misread that way.
#
# ── AND WHY THERE ARE NOW THREE VERDICTS, NOT TWO ────────────────────────────
#
# On 2026-11-03 this script printed `ok` for 31 of its 44 steps on the CEO's Mac while those steps
# executed NOTHING. Thirty-three harnesses searched for Postgres in Linux-only directories, found
# none on macOS, returned early and exited 0 — so `kill switch stops, propagates and audits`,
# `a supplier RFQ cannot be sent twice`, `cross-company work is refused by the database` and every
# other containment control reported a pass having run zero assertions.
#
# The aggregator was the defect, not the harnesses. It asked "did anything exit non-zero?", which
# makes "nothing failed" and "everything passed" the same answer. They are not the same answer, and
# the gap between them is where a third of this gate went missing. A step now reports non-execution
# with exit 3, and `pf_verdict` has somewhere to put it: INCOMPLETE, which is not exit 0.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE/.."

# The aggregator lives in its own file so a negative control can drive it with synthetic exit codes
# and prove it reports what it should. See scripts/preflight-verdict.test.js.
. "$HERE/lib/verdict.sh"

echo "── preflight"
# The suite. --test exits non-zero if any test fails, which is the only signal that matters.
# ── INFRASTRUCTURE BEFORE APPLICATION ────────────────────────────────────────
# On 2026-11-24 a 100%-full disk — 688 orphaned cluster dirs, 228 postgres processes from preflight
# runs killed mid-flight — presented as "database TLS verification refuses the wrong certificate".
# Checked FIRST and reported as what it is, so an infrastructure failure never again wears an
# application-security face. Dry run: it reports and refuses, it does not delete.
pf_step "disposable test infrastructure is healthy" node scripts/pg-cleanup.js
pf_step "the disposable cluster lifecycle holds" node --test scripts/pg-disposable.test.js

# B7.20b (owner's requirement 4, 2026-11-26): a SIGTERMed harness must leave no cluster behind.
# `pg-harness-discipline.test.js` asserts on SOURCE; this measures BEHAVIOUR, with the legacy pair
# verbatim as the control — it leaks 38 MiB under the identical signal, so the difference names the
# migration rather than leaving "something tidied up" as the conclusion. It also counts how many
# harnesses are migrated, so the claim cannot go vacuous.
pf_step "a signalled Postgres harness leaves no cluster behind" \
  node scripts/check-pg-harness-lifecycle-db.js
pf_step "test suite" env JWT_SECRET=preflight node --test $(find src scripts -name '*.test.js')
# EVERY .js FILE PARSES. Cheap, and it goes early because a file that does not parse cannot run at
# all. On 2026-11-24 a backtick inside a template literal made validate-k2-deployed.js unloadable;
# it surfaced only because another driver happens to execute that validator. The scripts nothing
# drives are the production-only validators, whose first execution is one run against production
# over SSH, where a SyntaxError reads exactly like a broken deploy.
pf_step "every JavaScript file parses" node scripts/check-scripts-parse.js
pf_step "SPA parses (local file)" node scripts/check-spa-parse.js
pf_step "classic nav parity" node scripts/verify-classic-nav-parity.js
# PARSING IS NOT RENDERING, AND REGISTRATION IS NOT RENDERING.
# The Approvals screen shipped on 2026-11-11 reading `getElementById('page-content')`, an id that
# exists nowhere, and returned on its own null-host guard having painted nothing. The two checks
# directly above were both green: the file parses, and the page is registered in `pages`. The
# screen never worked. This one drives the real dispatcher in a real browser and looks at what the
# user would see. It exits 3 (NOT EXECUTED) without a browser rather than passing quietly.
pf_step "the Approvals screen actually renders" node scripts/check-approvals-page-renders.js
# Executes the shipped molecule-search SQL on a real Postgres. The parsers above cannot tell whether
# a query RUNS — `column "name" does not exist` shipped past all of them once. SKIPs cleanly (exit 0)
# where no server is available, so this never blocks a laptop without Postgres installed.
pf_step "molecule search runs on Postgres" node scripts/check-molecule-search-sql.js
# The SCOPE target list. Four CTEs, a json_agg with an ORDER BY inside it, a SUM(DISTINCT) and a
# numeric cast — every one of those parses and then fails. It also asserts the RANKING, because the
# score decides which booth gets walked to first on a two-day floor.
pf_step "sponsor ranking runs on Postgres" node scripts/check-sponsor-rank-sql.js
# A one-off ops script is where a type mismatch bites hardest: it runs once, under pressure, against
# production. `joined_at = CASE WHEN $2 THEN NOW() ELSE joined_at END` passed node --check and the
# whole unit suite, then failed on the live database because joined_at is TEXT.
pf_step "partner repair SQL runs on Postgres" node scripts/check-partner-repair-sql.js
# The SCOPE QC tab. Twice — in two different scripts, a day apart, on the same table — a lab query
# shipped whose ORDER BY terms were all constant, so it ran ALPHABETICALLY and led with API
# manufacturers. Both versions were valid SQL returning sixty rows; what was wrong was WHICH sixty,
# which only a query running against data can show. This check seeds a population rigged against the
# alphabet, so a third collapse fails here rather than in Barcelona.
pf_step "SCOPE lab delegates run on Postgres" node scripts/check-lab-delegates-sql.js
# The territory grant. Its first live run granted both of the first partner's territories, then died on
# `column "status" does not exist` — I guessed a users column, so the write landed and the
# verification that was the whole point never ran. The test I had written for it PASSED, because it
# grepped the source for the query text: a grep proves the words are there, never that the statement
# runs. This executes every query against the real column sets and asserts the patch scopes.
pf_step "territory grant runs on Postgres" node scripts/check-territory-grant-sql.js
# The supplier cross-check reads three tables it does not own — dmf_holders, suppliers,
# cphi_exhibitor_matches — and its output decides which of three emails a contact receives. It also
# has to distinguish "searched and found nothing" from "could not search": GP-Pharm's brand core is
# "gp", which canAnchor refuses, so a name search returns nothing and reading that as "not a
# supplier" would file a drug-product maker as a buyer on a search that never ran.
pf_step "supplier cross-check runs on Postgres" node scripts/check-supplier-classify-sql.js
# The one-pager is attached to step 1 of all three sequences, so every CPHI contact reads it. It was
# first built by hand with no recorded command, which meant the HTML and the PDF could disagree
# silently — and on 12 Oct the signature title changed to match Naren's business card, which would
# have left the attachment contradicting the email carrying it.
pf_step "one-pager PDF matches its source" node scripts/build-one-pager.js --check
# The institution search is five CTEs with two DISTINCT ON picks, FILTER aggregates and three LEFT
# JOINs on a composite key — and its answer decides what a lead-data prospect is told. The failure
# it guards is not a crash: searching "Oxford" merged the English hospital with Baptist Memorial in
# Oxford, MISSISSIPPI, so 20 of 35 trials and every NCI sponsor belonged to the wrong hemisphere.
# Valid SQL, plausible output, wrong institution. The fixture seeds both Oxfords, so dropping
# country from the group key fails here rather than in front of a vendor.
pf_step "institution search runs on Postgres" node scripts/check-institution-search-sql.js
# The supplier-catalogue chain, on two PDFs committed to test-fixtures/. The unit tests feed the
# extractor hand-written strings, which proves the string logic and nothing about the layer that
# actually broke twice: pdf-parse threw "bad XRef entry" on the first valid PDF it was given, and
# pdfjs fills column gaps with synthetic whitespace ITEMS, so measuring glyph gaps found nothing
# and every row number stayed glued to its product name. Both were invisible to every test that
# did not open a PDF. This opens two, including the awkward layout real brochures use.
pf_step "catalogue extraction works on real PDFs" node scripts/check-catalogue-extract.js
# The demand count, which decides the one number the whole platform is judged by. It read 37 buyers
# when the table held 20 spam, 4 of our own test rows and 3 real people — a twelvefold flattery
# nobody would question in a board update. Worse, the first corrected version compared a nullable
# column directly, so the live Yttrium oxide enquiry (no company filed) evaluated to NULL and
# vanished from every bucket: not a buyer, not spam, not ours, no error. The fixture is the real
# October table, senders and all, and asserts the headline is 3 and that the buckets sum to the row
# count, so a disappearing customer fails here instead of being quietly uncounted.
pf_step "demand count runs on Postgres" node scripts/check-demand-count-sql.js
# Committed credentials. The 27 Oct audit found the repo clean of live third-party keys and two
# hard-coded admin-password fallbacks anyway — one of them the real production password, sitting in
# git history for everyone who has ever cloned. What the repo had was no check that would catch it.
# Deliberately narrow: vendor-prefixed tokens, DSNs carrying a password, and `process.env.X_SECRET
# || 'literal'`. A scanner that fires on anything high-entropy gets muted, and then misses the real
# one — the same alarm fatigue that let a broken cron send 168 false alerts a week unnoticed.
pf_step "no committed credentials" node scripts/check-secrets.js
pf_step "no credentials in git history past their rotation deadline" node scripts/check-secrets.js --history

# An exporter's stdout is a file somebody else opens. `initDB` prints the database banner — with the
# super-admin address in it — and three of the four exporters wrote that into customer-bound CSVs
# because the fix had been made in place in the fourth. The guard is now shared, and this proves the
# banner cannot reach stdout, that an administrative address does not survive even into the diverted
# diagnostic, that `--format=json` yields exactly one parseable document, and that a failure leaves
# stdout EMPTY rather than half a handover file.
pf_step "exporter stdout is uncontaminated" env JWT_SECRET=preflight node --test scripts/exporter-stdout.test.js
# The pre-rotation snapshot is the only record of what a credential was before it was rotated, and
# once rotated the before-state cannot be recreated. The first version kept it in /tmp on the
# Railway container — and the procedure requires a redeploy between writing it and reading it, which
# replaces the container, so the storage was destroyed by the one step it existed to survive. Both
# the file write and the file read worked perfectly, so no unit test could see it. This asserts the
# two things that cost something: a snapshot written by one process is readable by a DIFFERENT one,
# and a second snapshot is REFUSED rather than silently replacing the before-state with the
# after-state — which would report every credential unchanged and read as a clean bill of health on
# a rotation that never happened.
pf_step "rotation snapshot survives a new process" node scripts/check-rotation-snapshot-db.js
# The kill switch (P0.2). The unit tests prove the semantics against a stub; they cannot prove the
# three things it actually has to do, all of which live in the database: a stop written by one
# process is seen by ANOTHER with no restart (which is the whole meaning of "no redeploy to stop
# autonomy"), the STOP/RESUME history is written by a TRIGGER so a break-glass INSERT typed into a
# console is audited exactly like an API call, and deleting the active stop does not erase that
# history. It also MEASURES propagation with the LISTEN accelerator deliberately disabled — a kill
# switch whose latency is asserted in a comment is a kill switch nobody has timed.
pf_step "kill switch stops, propagates and audits" node scripts/check-autonomy-stop-db.js
# K8: a stop must NAME something. matchStop() matches by exact string equality, so a key no caller
# ever passes matches nothing for ever — yet before K8 such a stop was accepted, stored, audited and
# reported as successful. `capability=email_send` and `agent=seo` looked like protection and were
# not, and false safety evidence is worse than none because people stop looking. The dangerous
# direction here is OVER-strictness — refusing a legitimate stop denies an operator a halt — so the
# vocabularies are DERIVED from CRON_SCOPES/CAPABILITIES and every key in them is accepted by
# ENUMERATION, not by sampling two. A refused stop must also leave no row behind.
pf_step "a stop that protects nothing is refused" node scripts/check-autonomy-scope-validation-db.js
# M7.1. A machine identity is not a row in `users` and not a seven-day JWT. The unit tests cover the
# ORDER of the checks against a fake; this covers what only Postgres can arbitrate — the enrollment
# token's single use and the nonce's uniqueness — because a fake that emulates ON CONFLICT emulates
# the thing under test, which is how `priorClaim` came to exist in a fake ledger and not in the real
# one. Both guarantees are proven three ways: sequentially, concurrently, and by CONTROL — the
# mechanism is DROPPED and the same test re-run, so a guarantee that survives the removal of its own
# constraint is reported as a FAILURE rather than a pass. The replay control asks "did the behaviour
# change", not "did the replay get through": ON CONFLICT names a constraint, so a database missing it
# fails closed rather than silently accepting replays. The first version of that control asserted the
# weaker outcome, failed, and was corrected — which is the control doing its job on itself.
pf_step "a worker identity cannot be replayed, reused or revived" node scripts/check-worker-identity-db.js
# M7.2. A lease is an agent_runs row — run identity already separates intent from attempt, and its
# arbiter is a partial unique index rather than code, so a worker_leases table would have been a
# second implementation of the governance layer. This proves the parts only Postgres can decide:
# twelve concurrent claims produce one winner; a result is counted once by a primary key; revoking a
# worker closes the lease it HOLDS rather than waiting out its ceiling; and an expired lease leaves
# the task NEEDS_RESOLUTION, never PENDING — because expiry means the outcome is UNKNOWN, not that
# the work did not happen. The expiry case runs the REAL reaper from office/recovery.js rather than
# setting ABANDONED by hand, so it tests that the reaper and the queue agree. Its control drops
# uq_agent_runs_one_active to establish WHICH control serialises a claim; that control found two
# defects in the claim path — hard-coded attempt numbering that collided with
# uq_agent_runs_intent_attempt, and a catch that named one index and rethrew the other.
pf_step "one worker lease per task, and an expired lease is not a reset" node scripts/check-worker-leasing-db.js
# M7.3. The worker API over a real socket against a real Postgres, because three things only an
# end-to-end run establishes: that the signature the worker computes is the one the server checks
# (express reports the path as originalUrl, and a mismatch would fail every request as
# bad_signature); that a nonce COMMITS even when the operation it authenticated rolls back, which is
# why authentication sits outside the operation's transaction; and that every refusal leaves an
# audit row — an audit sink that can only record successes is silent about every attack. It also
# asserts the API CANNOT be mounted by accident: the module exports a factory rather than a router,
# so the idiom every other router uses fails; the factory refuses unless WORKER_API_ENABLED is
# exactly 'true'; and server.js does not mention the file. This check found two defects — a denial
# that dropped the cancel instruction the worker needed, and a redundant audit field that tripped
# the leak scan.
pf_step "the worker API refuses, cancels, audits, and cannot be mounted by accident" node scripts/check-worker-api-db.js
# The worker RUNS: a real WorkerClient over a real socket against the real API and a real Postgres.
# It enrols, executes synthetic.echo, is cancelled mid-execution, STOPped mid-execution, revoked
# mid-execution, and in every one of those reports NOTHING rather than guessing an outcome. Two of
# its sections carry controls, because "aborted and reported nothing" and "found nothing to do" are
# both satisfied by a worker that does nothing at all — the controls prove it was actually running
# and that its next claim still works. One of them found that the abort path dropped the elapsed
# time, which is the first number anyone asks for about an aborted run.
# macOS installation is syntax-checked ONLY. Nothing here has run on Apple hardware.
pf_step "a real worker executes, is cancellable mid-flight, and never re-executes" node scripts/check-worker-runtime-db.js
# The two M7.5 hardware-acceptance scripts cannot run here — one requires macOS, the other a
# development database — but their REFUSALS can, and those refusals are the only thing standing
# between a hardware test and production: the dev driver cancels tasks, sets a STOP and revokes a
# credential. This executes every guard rather than grepping for the word, and carries controls so
# a guard that refused everything (and so made M7.5 impossible) would fail too. Verified to catch a
# planted TLS bypass, a planted ten-minute DELETE, and a host quietly removed from the list.
pf_step "the M7.5 hardware scripts refuse production and cannot fake evidence" node scripts/check-m7-5-guards.js
# The third hardware acceptance run aborted twenty minutes in, on hardware, with an armed crash
# test, because a statement named a column that does not exist — written from memory and never
# executed. Nothing but running it could have caught that, so the harness's SQL is now resolved
# against the schema the application itself creates, statically, here. --self-test runs first: a
# linter nobody has seen reject anything is decoration, and this one is verified to reject both
# statements that actually failed on hardware and to accept their corrected forms.
pf_step "the acceptance harness's SQL checker discriminates" node scripts/check-driver-sql.js --self-test
pf_step "every table and column the acceptance harness names exists" node scripts/check-driver-sql.js
# The whole operator sequence for the M7 dev environment, executed on a throwaway cluster: the
# dev-only migration, the dev API's refusals, the 42-cron containment, and then THE COMPOSITION —
# the worker must still execute with that containment in force. Each half is proven elsewhere;
# "42 crons are stopped" and "the worker runs" are two true statements that do not imply the third,
# and that composition is the failure that would waste a trip to the hardware. Carries the converse
# control too: stopping worker.execute must actually stop it, or the permission proved nothing.
# Also pins that scripts/worker-liveness.js writes nothing and calls out nowhere.
# Found that scripts/migrate.js creates NONE of the M7 tables — its 54 steps do not include them —
# so a dev database migrated the documented way had no worker tables and enrolment would have
# failed at the hardware.
pf_step "the M7 dev environment stands up, and containment does not stop the worker" node scripts/check-m7-dev-environment-db.js
# The dev API's isolation from the cron server, verified by LOADING it in a child process and
# inspecting the real require cache — not by reading the source for `require('../server')`, because
# the risk is transitive. server.js registers 42 crons at module load, four of which email people or
# connect to the Abiozen production database. Also pins that the production railway.json is
# unchanged and that railway.dev.json (a name Railway does not auto-detect) starts only the dev API
# with no pre-deploy command. It CANNOT prove which config Railway applies to a given service; that
# is confirmed from the first deploy log.
pf_step "the dev API cannot reach server.js, node-cron, or any provider client" node scripts/check-dev-api-isolation.js
# Found on the FIRST run of `workerctl doctor` on real hardware: with no plist present, PlistBuddy
# writes "File Doesn't Exist, Will Create: …" to STDOUT and exits 0, and that sentence was captured
# as both the API base URL and the worker id. Nothing crashed; the diagnostic reported
# baseUrlConfigured: true for a URL that was an error message, and ran a Keychain lookup against an
# account name made of English prose. This drives plist_value directly with a stubbed PlistBuddy
# and is verified to fail when the sanitisation is removed.
pf_step "workerctl doctor cannot report a tool's chatter as a configured value" node scripts/check-workerctl-doctor.js
# Exactly one of the two servers can start. The M7 dev service carries M7_DEV_API=yes;
# dev-worker-api-server.js REQUIRES it and server.js REFUSES it. This exists because Railway's docs
# say config-in-code overrides the dashboard, the repo root holds railway.json with
# `startCommand: node server.js`, and whether a NEW service reads that file is not settled by the
# documentation. Rather than "read the first deploy log and hope someone looks", the wrong process
# refuses to boot. The assertion that matters is not the exit code but WHEN: verified against the
# real require cache that node-cron, the mailer, WhatsApp, the routes and the pg driver are all
# unreached, so no schedule can have registered. Verified to fail if the guard is moved below the
# node-cron require, or removed.
pf_step "only one of server.js and the dev API can start" node scripts/check-dev-marker-mutual-exclusion.js
# The dev scripts used to refuse a production database by HOSTNAME. That was wrong in both
# directions: `postgres.railway.internal` inside the dev Railway project is the DEVELOPMENT database
# (private DNS is project-scoped), and the only workaround was to give that database a public
# internet address — weakening a real system to satisfy a check aimed at the wrong thing. A hostname
# also says nothing about a dev database RESTORED FROM a production dump. The database is now asked
# what it holds. Development is claimed only for an empty or M7-only database; production STOP rows,
# populated business tables, an unfamiliar shape and an unreadable database are all refusals.
# This check caught M7_TABLES being short by seven tables, and now guards that list against drift.
pf_step "a database is positively identified before anything is migrated" node scripts/check-db-identity-db.js
# One RFQ per supplier per request. Until 27 Oct the procurement agent deduplicated with a SELECT
# before the send and wrote its log row AFTER it, with no unique constraint behind the read — so a
# send whose record was lost, or two overlapping runs, both emailed a real supplier twice. Neither
# is a crash and neither is reachable from a unit test, because both live in the window between two
# statements. This races two independent pools for the same claim (and twenty), which is the only
# way to show it.
pf_step "a supplier RFQ cannot be sent twice" node scripts/check-supplier-rfq-claim-db.js
# Run identity: at most one ACTIVE execution per intent, unlimited terminal attempts, immutable
# history. The arbiter is a partial unique index over the active states, not application logic —
# and each of the two unique indexes is exercised with the OTHER REMOVED, because the first version
# of these checks passed with either one weakened: the retry trigger's attempt = predecessor + 1
# rule makes "two active rows with different attempt numbers" unreachable, so neither index was
# independently necessary for any assertion and the arbiter claim was untested.
pf_step "run identity invariants hold in Postgres" node scripts/check-run-identity-db.js
# The canary, under controlled failure. The one that matters most is the first: if the durable run
# identity cannot be created, the body must never be ENTERED — proven with a spy, because "it
# produced no output" is not evidence. Also proves a duplicate scheduled trigger is DECLINED rather
# than reported as a failure (a false "workflow failed" alert is worse than the duplicate), and that
# the three durability classes really do behave differently: CRITICAL throws, OPERATIONAL reports
# loudly without throwing, TELEMETRY degrades silently.
pf_step "canary fails closed and never fakes success" node scripts/check-run-canary-db.js
# K1 company isolation. The entire claim is that isolation is a property of the DATA and not of the
# query — composite foreign keys with MATCH FULL — so none of it can be proven with a stubbed
# query, which would accept all twelve cross-company attacks and report success. Two fixture
# companies in a real server; every kernel record is attempted against the OTHER company's run and
# must be refused by the engine; the legitimate same-company write of each is also exercised,
# because a write that always fails would satisfy every refusal assertion. M2 is the control that
# matters: MATCH SIMPLE is the PostgreSQL DEFAULT for a composite key and passes if ANY column is
# NULL, so on a legacy-nullable company_id it admits the evasion — without that control, a future
# migration omitting two words re-opens the hole and everything else still passes.
pf_step "cross-company work is refused by the database" node scripts/check-office-isolation-db.js
# The read side, which no foreign key can enforce. One accessor owns every kernel table name, so a
# caller cannot forget `WHERE company_id = ?` because a caller never writes it. This check fails if
# a kernel table is reached in SQL anywhere else — the difference between "every developer
# remembers" and "a check fails if they don't". It carries both negative controls: a planted
# violation must be caught, and prose naming the tables must NOT be, because a check that cries
# wolf gets an exemption added to it rather than a fix.
pf_step "kernel tables are reached only through the scoped accessor" node scripts/check-office-scope-discipline.js

# ── COMPANY MEMBERSHIP (B7.8) ────────────────────────────────────────────────
# Who works for which company, and who may change that. The membership table decides company
# scope, so it is deliberately NOT a kernel table — routing it through the scoped accessor whose
# predicate IS the company scope would be circular. It gets the same single-accessor discipline
# from its own module and its own check.
pf_step "the identity tables are reached only through their accessors" node scripts/check-identity-accessor-discipline.js
pf_step "only tests can manufacture a company context" node scripts/check-test-context-usage.js
pf_step "only context.js can mint a company context" node scripts/check-context-brand-usage.js
pf_step "company membership holds its ruled properties" node scripts/check-company-membership-db.js
# B3.1. Persistent agent memory is where company isolation stops being a boundary and becomes a
# body of knowledge: one leaked WHERE clause does not expose a row, it tells one company what
# another decided. Proved against a real server because every property that matters here is a
# predicate, a composite foreign key or a partial unique index.
pf_step "agent memory is isolated per company" node scripts/check-office-memory-db.js
# B3.1a/B3.1b. The memory LOOP inside a real agent run: remember, recall in a later run, use it,
# keep provenance — and a memory that asserts authority changes nothing. None of that is provable
# with a stubbed query, and the adversarial half is the half that matters.
pf_step "an agent's memory informs it without authorizing it" node scripts/check-office-memory-integration-db.js
# A scheduled job that claims a local business hour and passes no timezone fires in whatever
# timezone the container has. Eight did, five to six hours early, with the local time drifting an
# hour at each DST transition — including the one that scores and escalates the whole team.
pf_step "every cron that claims a local hour is pinned to a timezone" node scripts/check-cron-timezone-intent.js
# Owner condition on the workflow mappings: company-scoped queries, not merely recipients that pass
# the gate. A tripwire — green while nothing is mapped, red the moment a company label is applied
# to a workflow whose implementation has no notion of a company.
pf_step "no workflow wears a company label its queries ignore" node scripts/check-workflow-company-scoping-db.js
# B7.21. Thirteen operational tables carried no company ownership at all, so scoping only the
# employee query would have selected the right people and then read every company's tasks, scores
# and revenue. The central property: an UNATTRIBUTED row is visible to NO company, not to all.
pf_step "operational records belong to a company" node scripts/check-record-ownership-db.js
# B2.5a. A missing objective budget used to mean UNMETERED autonomous execution, bounded only by a
# shared enterprise daily cap. And the budget was a caller-supplied parameter, so a delegated child
# agent could pass a bigger number. Both closed; the exception that permits unmetered work must be
# named, time-bounded, audited and revocable.
pf_step "autonomous execution needs a finite authorized budget" node scripts/check-finite-budget-db.js
# B4.1/B4.3. Every capability declares where it may execute, and the filter is in the PICK — so
# hardware-only work a cloud worker cannot do is never selected, and therefore queues with its
# attempts unconsumed rather than being claimed and failed.
pf_step "work executes only where it is eligible to" node scripts/check-execution-eligibility-db.js
# Decision 4 (2026-11-25). A worker's execution capabilities are SERVER-AUTHORIZED: they travel on
# an operator-issued enrollment token, the enrollment path has no parameter a worker could use to
# declare its own, and no module updates the column afterwards — with a planted-write control so
# that last verdict is not vacuous.
pf_step "a worker cannot declare its own capabilities" node scripts/check-worker-capability-authority-db.js
# MIGRATION 62, authorized 2026-11-27. The owner's correction: "cloud eligibility and pure handlers
# alone do not establish synthetic-only authorization" — and they were right, because no synthetic
# marker existed in either schema at all. A restricted worker may now claim work only for a company
# explicitly marked synthetic, enforced in the PICK so a task it may not have keeps its attempts,
# with the restriction travelling on the operator-issued enrolment token exactly as capabilities do.
# The two defaults fail closed in OPPOSITE directions: a company is real unless somebody says
# otherwise, a worker is restricted unless somebody says otherwise. Section 4 is the control — a
# widened worker claims the very same tasks, so every refusal is measuring the gate and not an
# empty queue.
pf_step "a restricted worker claims only synthetic companies' work" \
  node scripts/check-synthetic-isolation-db.js
# And the same migration applied to a database ALREADY IN USE, which is the case that bites: a
# 61-era shape carrying enrolled identities, an open lease and pending tasks. The assertion the
# owner asked for is that nothing is silently widened — both pre-existing identities come out
# RESTRICTED, because the column is added NOT NULL DEFAULT true and the drop discarded their stored
# value. Also carries the read-only inventory, which writes nothing and is what an operator runs
# against the development database BEFORE applying anything.
pf_step "migration 62 upgrades a database in use without widening anything" \
  node scripts/check-migration-62-upgrade-db.js
# Workstream A.3/A.4: administrative enrollment over a REAL HTTP server with real JWTs. An
# --operator email is identification; a verified session is authority. Covers impersonation (a
# valid session whose JWT CLAIMS super_admin), inactive administrators, ordinary employees,
# external partners, a forged signature, no session at all, and a createdBy in the BODY — which is
# refused rather than ignored, because silently dropping it would let a caller believe it took.
pf_step "administrative enrollment derives its operator from an authenticated session" \
  node scripts/check-admin-enrollment-db.js
# Workstream A.5: the M7.6 pilot's tasks used to carry company_id = NULL, which migration 62's
# claim filter correctly excludes. Fixed by ATTRIBUTION from a reviewed workflow-company mapping,
# not by widening the iMac identity — and the hardware identity stays restricted, which is the
# assertion that proves it.
pf_step "the pilot resolves its company from a reviewed mapping, and nothing is inferred" \
  node scripts/check-m76-company-attribution-db.js
# Workstream A.6/A.7/A.8. Migration 62 gated at CLAIM and nowhere else: withdrawing a company's
# authorization mid-lease left renewal ALLOWED, result submission ACCEPTED and the task COMPLETED,
# whether the company was unmarked or outright SUSPENDED. Identity revocation was already sound.
# Now re-read at every boundary, with a result arriving after withdrawal going to NEEDS_RESOLUTION
# and its output NOT ingested — because by then the work may already have happened, and discarding
# the submission would leave an effect in the world with no record of it.
pf_step "a lease loses its authorization the moment the company does" \
  node scripts/check-lease-authorization-db.js
# The worker service's deploy configuration, and the four environment-variable names. railway.json
# is REPO-WIDE and would have run a schema migration from the worker service.
pf_step "the worker service applies no migration and the variable names match the source" \
  env JWT_SECRET=preflight node --test scripts/worker-railway-config.test.js
# ── THE OPERATING LOOP, CONNECTED ───────────────────────────────────────────
#
# One synthetic business workflow through the REAL authorization implementations and real persisted
# rows: executive objective → plan → assignment → authorized notification → captured delivery
# outcome → acknowledgment → completion → evidence validation → scoring → coaching or escalation →
# briefing → memory → next cycle. Nothing is stubbed to say yes; only the provider TRANSPORT is
# captured, and the captured request is then asserted field by field.
#
# §13 is the point: each step's input is asserted to BE the previous step's output. Thirteen
# independently passing steps would say nothing about whether the office can traverse them. It also
# covers the nine negative cases, including that a person is never scored down for the office's own
# failure to deliver their notification.
pf_step "the employee operating loop traverses end to end on real authorization" \
  node scripts/check-employee-operating-loop-db.js
# ── THE UPSERTS B7.21's MIGRATION BROKE ─────────────────────────────────────
#
# identity/schema.js replaces two whole-table unique constraints with PARTIAL unique indexes.
# Postgres will not infer a partial index from a bare ON CONFLICT target, so four writers — the
# 18:00 scoring for every user, the orchestrator's daily row and weekly summary, and the daily
# portfolio snapshot — threw on every execution against a migrated database. Found by the loop
# check above at its performance-evaluation step. §1 establishes the statement was valid BEFORE the
# migration, so this measures the regression rather than the syntax; §4 scans every source file so
# the next constraint replacement cannot repeat it.
pf_step "every upsert still matches an index after the identity migration" \
  node scripts/check-upsert-after-identity-migration-db.js
# ── A.9: MIGRATION 62 ON A DATABASE BUILT BY THE GENUINE HISTORICAL CODE ────
#
# The earlier version reconstructed migration 61 by taking today's schema and dropping the three
# columns migration 62 adds — which measures a belief about migration 61, not migration 61. This one
# creates a git worktree at 6b11bfb^ (a tree that genuinely has no synthetic-isolation.js), runs its
# 64 historical migration steps, and applies today's migration to the database that built.
#
# What it establishes: the two defaults fail closed in OPPOSITE directions; a pre-existing real
# company is not marked synthetic; a pre-existing hardware identity comes out RESTRICTED and with its
# capabilities untouched — not silently widened. And therefore the deployment-ordering fact: applying
# migration 62 to a database with live workers STOPS them claiming real-company work until an
# operator widens each one deliberately, so that operator step is a PREREQUISITE, not a follow-up.
pf_step "migration 62 upgrades a genuine migration-61 database" \
  node scripts/check-migration-62-genuine-upgrade-db.js
# ── NEEDS_RESOLUTION CANNOT RE-EXECUTE POSSIBLY-COMPLETED WORK ──────────────
#
# NEEDS_RESOLUTION means an attempt was made and its outcome is UNKNOWN — one careless predicate
# away from "available". Measured at the three places the system could actually do it: the claim
# predicate (the sink: a fully-capable unrestricted worker is handed nothing, eleven times); the
# 15-minute reaper (it calls recoverRun, and its body cannot reach retryRun on any input); and the
# retry path (refused without a recorded human override). §4 also pins a finding: the type-level
# re-executability gate is called by no product code, so on the retry path the protection is the
# human override rather than the type declaration.
pf_step "NEEDS_RESOLUTION cannot re-execute by itself" \
  node scripts/check-needs-resolution-no-auto-reexec-db.js
# ── DECISION 2: A TYPE'S PROHIBITION OUTRANKS A HUMAN OVERRIDE ──────────────
#
# reattemptEligibility was correct, well tested, and called by NO product code; its docstring
# delegated enforcement to retryRun, which never read worker_tasks or the gate. Now enforced at the
# sink, with the run→task link derived from persisted records (a lease's intent_key, which
# worker_tasks holds a unique index on — so a caller cannot name the classification that permits its
# own retry).
#
# All seven cases the owner named: automatic recovery (creates no attempt), manual retry (a full
# override is refused on a non-re-executable type), unknown outcome (NEEDS_RESOLUTION with no
# recorded resolution refuses until somebody establishes what happened), unknown classification
# (fails closed — and "there are none" is distinguished from "I could not tell"), mixed
# classifications (the schema makes a mixed set unreachable for one run, which is asserted rather
# than fabricated; the decision over a set is verified separately), concurrent retry (one of two
# wins), withdrawal, and duplicate-effect prevention (six retries, six reasons, still one run).
pf_step "a task type's prohibition outranks a human override" \
  node scripts/check-reattempt-authorization-db.js
# ── A.6: THE CLASSIFICATION AT EVERY AUTHORIZATION BOUNDARY ─────────────────
#
# A grep answered what A.6 was asking: `is_synthetic`/`synthetic_only` were consulted in the worker
# layer and NOWHERE in the office layer, and enqueueTask took `companyId` from its caller and
# validated nothing — not existence, not status. worker_tasks.company_id is TEXT with no foreign
# key, so the database did not either, and that column is the isolation boundary the claim filter
# selects on. Worst for an UNRESTRICTED worker, whose claim filter skips the company subquery
# entirely: a task naming a nonexistent company was claimable, refused only later at a heartbeat.
#
# Now verified at the sink: unknown, suspended and unverifiable companies refused at enqueue, a NULL
# company still permitted; the classification unforgeable (six non-boolean attempts refused);
# initiation, planning and delegation resting on a context that cannot be handed in, including a
# COPY of a real one; delegate() having no companyId to cross a boundary with and the database tying
# a delegation to its parent's company under MATCH FULL; withdrawal racing result persistence with
# NO output stored; and the retry of that raced work still refused. §3 records that the FK is absent
# and that zero orphans exist, which is what an operator needs before proposing one.
pf_step "the classification holds at every authorization boundary (A.6)" \
  node scripts/check-a6-authorization-boundaries-db.js
# ── THE OFFICE OPERATING, INTEGRATED, WITH NOBODY DRIVING IT ────────────────
#
# The pieces were each verified alone: the employee loop by calling its modules, the scheduler by
# advancing phases, the sampler by detecting a gap. Three green checks, none of which said the
# office RUNS. This starts FOUR real processes — server.js with its real crons, a worker client
# polling on its own, the independent sampler in its own process, and an in-process worker API
# stated plainly as a fixture — then only watches the database.
#
# One initiation firing (the single weekday 06:00 business schedule a check cannot wait for and must
# not be given a way to move), and after that nothing from the check. §0 asserts that against the
# file's own source with comments AND its own driver list stripped, matching call syntax rather than
# a mention — because the first run reported that the file called all eight, having read its own
# needle out of the array literal two lines below.
#
# Evidence: a validated plan and an enqueued task written by the server's cron; a real worker
# executing it; the employee task assigned to the VERIFIED member at the REPORT phase; memory
# written; the Command Center read model non-empty and company-scoped with a cross-company control;
# 12 independent samples with ZERO gaps from a separate process; and the run reaching SUCCEEDED /
# phase done with the server still up.
pf_step "the office operates end to end with nobody driving it" \
  node scripts/check-integrated-office-operation-db.js
# ── COMMUNICATION PROVENANCE, ACROSS EVERY BUSINESS MESSAGE TYPE ────────────
#
# Four questions of each kind the product actually sends: who is sending (a DECLARED
# sender_identities row for this company and provider account, not an env var and not a
# company-domain address), who is receiving (an active member), for whom (the company, in the ledger
# as well as the gate), and about when (the day derived from a persisted record where the message
# speaks for one). The six kinds are read out of src/ rather than listed here, so a new kind cannot
# slip past the check that is supposed to cover every kind.
#
# FOUND BY WRITING IT: runEscalationCheck takes a `date`, selects WHERE score_date = $1, and sent
# "your performance score TODAY is X/100" while declaring contentDay: businessToday() — the clock.
# Run for a past date it replayed historical figures with a current content day, which is what B7.13
# exists to refuse, declared past it. Its comment claimed "periodic content, so it concerns today by
# construction"; the date is a parameter, so the construction did not hold. The four per-employee
# sends now read the day off the score ROW; the CEO digest declares `today`, the value its own
# subject prints, because it aggregates many rows and no single record can speak for a digest.
pf_step "communication provenance holds for every message type" \
  node scripts/check-communication-provenance-db.js
# Option A, owner directive 2026-11-27. The isolated development database has no `users` table —
# that absence IS its isolation property — so the authenticated enrolment path could not run there
# at all. A `dev_operators` registry supplies the missing authority WITHOUT adding business schema
# and WITHOUT relaxing the operator requirement, both of which were rejected: a populated `users`
# would make db-identity.js classify the development database as `production_fingerprint`.
#
# What this asserts, and why each part needs a real Postgres: the registry's synthetic-only and
# no-privileged-capability rules are CHECK constraints, exercised by RAW INSERTs so the refusal is
# the database's however the write arrives; an authenticated principal is unforgeable, so an object
# carrying every field of a real one — or a spread copy of one — authorizes nothing; a principal
# held from BEFORE revocation cannot mint, which the first version of the sink got wrong and this
# check caught; two concurrent exchanges of one token yield exactly one winner, started before
# either is awaited so the arbitration is Postgres's and not the pool's; and a database that stops
# identifying as isolated development shuts the whole regime down rather than falling through to
# the permissive branch. Section 11 is the control that matters most: with no registry present,
# production's existing authorization is byte-for-byte what it was.
pf_step "the development operator registry authenticates, and cannot be borrowed" \
  node scripts/check-dev-operator-registry-db.js
# Owner directive 2026-11-28 §2. `agent_memory` is now in the DEVELOPMENT migration path so the
# office can create organizational memory on one cycle and recall it on the next. The isolation it
# rests on is enforced twice and only one half is JavaScript: every reader filters
# `WHERE company_id = $1` with the company taken from a resolved context and never from an
# argument, AND `agent_memory_supersedes_same_company` is a COMPOSITE foreign key, so Postgres
# refuses a correction chain that crosses companies however the write arrives. The cross-company
# sections go in as RAW INSERTs for that reason, each with a positive control — a constraint that
# refuses everything would otherwise look like a constraint that refuses the right thing. Both
# companies deliberately use the SAME subject, which is where a missing company filter would hide.
pf_step "organizational memory is isolated per company, and Postgres enforces it" \
  node scripts/check-dev-memory-isolation-db.js
# Owner directive 2026-11-29, Decision 6: the ten safety tests proposed for the synthetic-validation
# environment plus the nine the owner added. The gate it attacks requires SIX independent conditions
# to agree — the pinned Railway project, the environment, the database service, the credential in
# use, an environment nonce held both in the database and on the environment, and the complete
# synthetic-data rules — so a marker row on its own authorizes nothing, and a byte-perfect copy of a
# valid marker in a database reached by a different credential is refused. Production's containment
# rows are probed FIRST and separately, from db-identity's own constant, so a restore can never be
# reclassified; §1 asserts that a production-shaped database with those rows DELETED and the marker
# copied is still caught, independently, by the real addresses and by the order history.
#
# §4 is the positive control the other eighteen sections rest on, and the reason this file can be
# trusted: on its first run §4 FAILED while all eleven of §5's negative cases passed, which is
# precisely what a gate that refuses everything looks like from the outside.
#
# §14 runs the real migration chain once and asserts the migrated-but-unsanitized database is
# REFUSED — the chain inserts a named real employee, the real company, its revenue plan and its
# milestones, from steps that are not called `seed`.
pf_step "the synthetic-validation gate needs six independent facts, and a copied marker is not one" \
  node scripts/check-synthetic-validation-identity-db.js
# Decision 2: *"audit all seed operations before executing them."* RUN, not read — `initDB()` carries
# DML that no step is named for, which is how the named employee and the revenue plan were found. It
# asserts the seeded database is still DETECTABLE as business data, so if somebody later makes the
# seeds synthetic this fails and the `seeds: false` decision is reconsidered deliberately rather
# than quietly inherited.
pf_step "the migration chain's seeds are audited by running them" \
  node scripts/audit-synthetic-validation-seeds-db.js
# Owner directive 2026-11-29 (second): *"Do not execute the migration chain followed by sanitization
# directly against the persistent Railway database. Use the verified clean schema and reviewed
# configuration artifact prepared from disposable infrastructure."* That is the sharper call, and my
# migrate-then-delete design was the weaker property: the real records would exist in persistent
# storage briefly but really, as dead tuples until VACUUM, in the write-ahead log, and in any backup
# that ran in between. So the chain runs on a cluster that is destroyed, and only the schema and a
# reviewed configuration set cross over.
#
# This builds that artifact and proves it carries no data by APPLYING it to a second disposable
# database and counting rows — not by grepping for INSERT, which reported two false positives from
# `INSERT INTO` statements inside a plpgsql trigger body and would have blocked every artifact this
# script can build.
pf_step "the schema artifact carries schema and no data, measured by applying it" \
  node scripts/sv-build-schema-artifact.js --out "${PF_TMP:-/tmp}/sv-artifact-preflight"
# And the package the owner installs on the office iMac: no sudo, no npm install, no credential, one
# LaunchAgent of its own, and an installer that waits for a real sample rather than reporting
# launchctl's exit status — a load that "succeeded" and a process that is running are different
# claims. verify.sh states in its own output what a gap-free window does NOT prove, so a reading of
# it cannot be quoted as cycle evidence.
pf_step "the iMac monitoring package is installable and holds no credential" \
  node scripts/build-imac-monitor-package.js --out "${PF_TMP:-/tmp}/imac-pkg-preflight"
# E. The independent iMac monitor holds NO credential — no pg client, no transport, no DATABASE_URL
# in executable code — because the owner forbade distributing DATABASE_URL to another machine and
# the development database has no public address anyway. Asserted as a property of the file's SHAPE,
# so acquiring one is an ADDITION somebody has to write. It also asserts the monitor's path cannot
# match the substring the worker's own liveness check greps for, which would make the worker count
# the monitor as a worker on the one machine where both run.
pf_step "the iMac monitor cannot acquire a credential" \
  node --test scripts/imac-sampler-is-credential-free.test.js
# B3.2. An objective decomposes into a bounded plan, and the plan is a PROPOSAL: every step is
# independently validated against company scope, capability permission, execution eligibility, STOP
# controls, approval requirement and budget. A proposal that states any of those — a model's
# included — is refused by name rather than sanitised.
pf_step "a plan is a proposal, not an authorization" node scripts/check-office-decomposition-db.js
# Decision 1 (2026-11-25). ONE authorization boundary for human-initiated product operations and
# autonomous runs. A product is resolved to a company only through an explicit authorized mapping
# — gate.js used to pass a product id into the kill switch's company slot — and every non-answer
# refuses by name. Legacy decisions are unchanged and existing product-keyed stops still halt.
pf_step "one authorization boundary, and a product is not a company" node scripts/check-authz-boundary-db.js
# B7.11 (release blocker). A shared mailbox is a reviewed declaration naming a COMPANY, a PURPOSE
# and who authorized it — INTERNAL_MAILBOXES was a flat env string that was internal for every
# company and every message class, and that could readmit a DEACTIVATED human account.
pf_step "a shared mailbox cannot readmit a departed person" node scripts/check-shared-mailboxes-db.js
# B3.3. One agent delegates to another by handing over a DERIVED context and never a company id.
# The target agent, parent liveness, chain depth, autonomy tier, kill switch and objective budget
# are all checked before a child run exists, and the dispatch record names all ten fields Gate 3
# requires. The child spends against the PARENT objective, so a child budget is impossible
# rather than merely forbidden.
pf_step "delegation is governed, and the child gets a context" node scripts/check-office-delegation-db.js
# B3.4 + B3.10 (Decision 2, 2026-11-25). The fifteen-step operating cycle EXECUTED on the real
# modules — real lease path, real handler — with capability discovery, a memory-informed plan whose
# second run DIFFERS because of the first, an accurate briefing recounted by an independent path,
# and all nine negative cases. No provider call: actual governed model execution is not claimed.
pf_step "the autonomous-office cycle executes end to end" node scripts/check-autonomous-office-cycle-db.js
pf_step "the workflow-company proposal cannot assign anything" node --test scripts/proposal-is-readonly.test.js
# B7.18 dry run (Decision 5). The membership backfill PROPOSAL, which grants nothing. It derives a
# membership only from a reviewed assignment record naming both a user and a company — never from a
# domain, a title or a workflow mapping. The owner's measured example is the decisive fixture:
# prasanthi@adificetechnologies.* administers ABIOZEN, and a domain-derived backfill would have
# said Adifice.
pf_step "the membership proposal cannot grant anything" node --test scripts/membership-proposal-is-readonly.test.js
pf_step "the membership proposal is right, and writes nothing" node scripts/check-membership-proposal-db.js
# B7.6. Six producers in four modules and two processes bind approvals. They agree or every
# approved external send refuses, and each local expression of "the message" is locally correct —
# which is why a reviewer cannot catch a second one and a scanner can.
# B7.5. This scanner was written because "a test could not have caught them" and then was
# never wired in — so it ran only when somebody remembered. The checker existed, the tracker said
# DONE, and the gate never asked: the same shape as every other measurement that stood in for a
# property. It is a gate step now.
pf_step "every recipient field that reaches a provider is passed to the gate" \
  node scripts/check-email-gate-recipient-coverage.js
# B7.7. The recipients and sender named INSIDE a raw MIME blob, which decide who actually
# receives the message on the Gmail road.
pf_step "the bytes name the recipients, and the bytes are judged" \
  env JWT_SECRET=preflight node --test src/lib/outbound/mime-authorization.test.js
pf_step "one definition of the message a human approved" node scripts/check-approval-digest-discipline.js
# B7.9. Whether this platform may send AS an identity — not whether a provider will carry it.
# mailer.js:116 authorized a sender by its DOMAIN, which let any caller send as the CEO or as a
# departed director.
pf_step "a sender is an authorized identity, not a familiar domain" \
  node scripts/check-sender-identity-db.js
# Owner's §4 of 2026-11-25: the spend ceiling must be computed over the real request, not from a
# chars/3 heuristic. The STEP NAME said "a proven bound", which the code itself does not claim —
# ai.js and llm.js both record that serialized byte length is not a proven billing bound, and
# requirement 5 of 2026-11-26 is explicit that an estimated reservation must not be called a proven
# worst-case charge. What this test establishes is that the estimate covers the WHOLE serialized
# request, envelope and system instructions included, and is measured rather than assumed.
pf_step "the spend ceiling is computed over the whole serialized request, by bytes" \
  env JWT_SECRET=preflight node --test src/lib/office/spend-ceiling.test.js
# Owner's §5: what actually traverses the unified boundary, measured rather than claimed. It also
# guards the finding itself — a new gate.js caller turns this red.
pf_step "the authorization adoption inventory holds" \
  node scripts/check-authz-adoption-inventory.js
# Owner's requirement 2 (2026-11-26): "Complete B3.11a authorization adoption through an actual
# execution-path audit. Do not treat the heuristic list of 37 operations as a complete inventory or
# import counts as enforcement evidence." The inventory above is a WORKLIST of 37 heuristic hits;
# this walks fourteen named consequential operations and reports, for each gate, whether it is in
# the function, one unconditional call below it, or absent. Its section 6 plants a removal in a copy
# of each real file and requires the audit to go red, so a widened pattern cannot pass for a fix.
pf_step "every consequential operation gates itself on its own execution path" \
  node scripts/check-authz-execution-paths.js
# Owner's requirement 3 (2026-11-26): "Complete B3.5 with practical read-only business capabilities
# and independent validation criteria. Synthetic echo alone is insufficient for a useful autonomous
# office." Four capabilities, each RETRIEVED from a real database through an existing module,
# EXECUTED through the real executor, and VALIDATED by a criterion that recomputes the answer from
# the payload the plan minted — so a handler cannot pass by being well-formed. Section 2 cross-pairs
# every criterion against every other capability's output and requires all 12 to be refused.
pf_step "the four read-only business capabilities retrieve, execute and independently validate" \
  node scripts/check-business-capabilities-db.js
# §6 (2026-11-25): a run starts because a schedule fired, not because a checker was invoked.
pf_step "a scheduled run starts with nobody naming the objective" \
  node scripts/check-office-initiator-db.js
pf_step "the initiator creates no authority" \
  env JWT_SECRET=preflight node --test src/lib/office/initiator-is-read-only.test.js
# Owner's Priority 2 (2026-11-25): "a scheduled objective must proceed without the acceptance
# driver manually advancing it". Every phase here is performed by a SEPARATE PROCESS that exits, so
# the restart requirement is not simulated — it is the only way the check can pass at all.
pf_step "the unattended cycle advances itself across processes, twice, and survives a kill" \
  node scripts/check-unattended-cycle-db.js
# Owner's Priority 5 of the second directive (2026-11-25): the --business-day seam must not let a
# production caller bypass objective scheduling, replay a closed business day, or future-date a run.
# The production refusal is asserted through the REAL tick script's exit code inside
# check-unattended-cycle-db.js; these are the four conditions, unit-tested.
pf_step "the business-day override refuses production, replay and future-dating" \
  env JWT_SECRET=preflight node --test src/lib/office/business-day-override.test.js
# Owner's Priority 1 of the second directive (2026-11-25): the ACTUAL running scheduler, with no
# driver invoking successive ticks. It spawns the real server.js and then only watches the database.
# This is the step that found the indefinite REPORT loop: a run that never became terminal stayed in
# the live set for ever, which nothing that stops ticking can see.
pf_step "the real running scheduler carries a cycle to a terminal state unattended" \
  node scripts/check-running-scheduler-db.js
# And the property the planner's own load-time check could not see: a step's payload must be one
# its real handler accepts. The registry check confirmed a NAME resolved; the first plan to reach a
# worker failed on `payload.facts must be an array`.
pf_step "every plan step's payload is executable by its handler" \
  env JWT_SECRET=preflight node --test src/lib/office/step-payload-contract.test.js
# Owner's Priority 2 of the second directive (2026-11-25): "exactly one task per intent key does not
# prove exactly-once execution across every phase". One section per boundary the owner named, each
# racing five concurrent attempts at the SAME derived id and counting the rows that resulted — plus
# controls that drop each new constraint and show the duplicate appear, so the guarantee is named
# rather than assumed. This is the step that found the employee-assignment phase refusing on EVERY
# run because the cycle never passed the NOT NULL business day.
pf_step "no phase of the cycle can duplicate its effect under concurrency or restart" \
  node scripts/check-phase-idempotency-db.js
# Owner's Priority 3 of the second directive (2026-11-25): the ten negative paths. Each one asserts
# three things, not one — the EFFECT did not happen, the STATE is truthful, and it is bounded or
# visible. This step found four correct refusals that had no durable consequence and repeated for
# ever, and a fifth defect that is worse: VALIDATE's "independent" comparison was
# `anything.includes('')`, which is always true, so every result the handler called SUCCEEDED
# passed. Three pieces of acceptance evidence rested on that line.
pf_step "every negative path produces a truthful durable state, bounded recovery or an escalation" \
  node scripts/check-negative-paths-db.js
# Owner's Priority 1 of the third directive (2026-11-26): the remaining execution-consistency
# properties, each at the boundary where it actually lives rather than at the one that is easiest to
# assert. This step found that the terminal state was immutable while the completion TIME was not —
# a repeated `finish` moved `ended_at` with every tick and appended a second RUN_ENDED, so any
# duration or "completed runs" figure taken over the ledger was wrong, the 72-hour run's wall-clock
# progress among them — and that `finish` returned the state it COMPUTED rather than the one that
# holds, so a late failure reported PARTIAL into the briefing while the row said SUCCEEDED.
pf_step "execution consistency holds at the real write boundaries, and claims no more than it holds" \
  node scripts/check-execution-consistency-db.js
# B3.14 (owner's Priority 5, 2026-11-26): aggregate financial concurrency ACROSS objectives and
# ACROSS companies. This step found that the limit budget.js calls "the $100/day enterprise cap" is
# a PER-COMPANY cap — `spendToday` filters on company_id — so the cross-company total was computed
# by no code and bounded by no limit, and the per-company cap itself was a check-then-act outside
# the hold transaction. Both are now enforced inside it under one fixed lock order, with a
# destructive control that raises the cap and shows the identical hold granted.
pf_step "spend is bounded in aggregate across objectives and across companies, under concurrency" \
  node scripts/check-aggregate-spend-concurrency-db.js
# The provider freeze (owner's Priority 5, 2026-11-26). The spend ceiling is a function of the
# request's TEXT LENGTH, so every billed feature that is not a text input token — tools, prompt
# caching, extended thinking, images, streaming, the batches endpoint — is a hole in it. This
# asserts the request body has exactly four fields, that one function builds it, that the fetch
# sends that object, and that none of those features appears in executable code, each with a
# planted control so a pattern that never matches cannot look like a pass. Costs nothing and
# reaches no provider.
pf_step "the provider surface is frozen and no unaccounted billing feature is reachable" \
  env JWT_SECRET=preflight node --test scripts/provider-surface-is-frozen.test.js
# Owner's Priority 5 (2026-11-26): a model-generated proposal cannot expand permissions, company
# access, capabilities or financial authority. Each of the four is attacked separately through the
# one surface a model controls — the JSON it returns — with the strongest finding being that a
# context cannot be FABRICATED or copied-and-edited at all, so "whose data does this plan touch" is
# settled by the database before a proposal is read.
pf_step "a model-generated proposal cannot widen permissions, company, capabilities or budget" \
  node scripts/check-proposal-authority-db.js
# B2.10's commercial value distinctions (owner's Priority 7, 2026-11-26). Seven kinds of money
# kept apart, with NO total across them — because a sum over estimate, quotation, order, invoiced,
# received and cost counts one deal five times, which is exactly what `metrics-snapshot` does today
# when it sums orders into the figure the CEO briefing calls revenue. Margin is derived, named
# (invoiced minus cost, NOT money received) and refuses when either side is unmeasured.
pf_step "the seven commercial value kinds cannot be conflated, and there is no total" \
  env JWT_SECRET=preflight node --test src/lib/office/commercial-ledger.test.js
# B2.10 (owner's Priority 7, 2026-11-26): the synthetic end-to-end commercial workflow. Eleven
# stages on the real modules, with a deliberately unequal fixture so each judgement has something
# to refuse — the CHEAPEST quote fails the declared criteria, so the comparison is a qualification
# rather than a sort. It runs with NO provider key and asserts the one stage it cannot complete:
# `renderGovernedRFQ` reaches `governedCall` and `office/ai.js` requires the provider at load, so
# the letter cannot be produced without a paid call; the governed path refuses, files no exception
# (an unavailable provider is ordinary) and makes zero outward calls, with the spy proved able to
# fire first. No supplier contacted, no order, no payment, no commitment.
pf_step "the synthetic commercial workflow holds, and names the stage it cannot complete" \
  node scripts/check-synthetic-commercial-workflow-db.js
# Owner's Priority 4 of the second directive (2026-11-25): a governed, company-scoped, read-only
# operational facts source, with measured zero, missing, stale and unavailable told APART — each
# arranged as a real database state with a control that turns it back into the previous reading —
# and every figure recounted by an independent SQL path, which is B3.10's step-13 pattern.
pf_step "operational facts are measured, company-scoped, and every figure survives a recount" \
  node scripts/check-operational-facts-db.js
pf_step "the facts source writes nothing and no model can reach it" \
  env JWT_SECRET=preflight node --test src/lib/office/operational-facts-is-read-only.test.js
# B2.9 (owner's Priority 3 of 2026-11-25, and Priority 6 of the second directive): the Command
# Center read model. Every section ARRANGES both members of a pair that looks alike and asserts the
# snapshot reports them differently — unknown vs offline, declared vs actually available, a blocked
# backlog vs an empty queue, a stale hold vs an unresolved charge, an unreadable section vs a zero.
pf_step "the command centre tells apart what an operator must not confuse" \
  node scripts/check-command-center-db.js
# Owner's Priority 2 (2026-11-26): the SPA page itself. A check that proves the code is well-formed
# is not a check that proves the screen works — the Approvals screen shipped to production and never
# rendered while 105 checks stayed green. This drives the REAL dispatcher in a REAL browser against
# a fixture that is deliberately not all-healthy, and asserts what the page must never say: an
# unsupportable zero drawn as a figure, a granted-but-unverified capability shown as capacity, an
# unreadable section drawn as empty, or a refusal drawn as an idle office.
pf_step "the Autonomous Office page renders, and tells the truth about what it was given" \
  node scripts/check-office-page-renders.js
# B4.5 (owner's Priority 3 of 2026-11-25): deduplicated monitoring with NO external notifications.
# Twenty sweeps of one unchanged condition produce ONE row, with the destructive control that drops
# the key and shows the duplicates appear; silence is noticed only when the scheduler is SUPPOSED to
# be running; an alert is resolved by the condition going away and the row stays; and the outward
# spy is fired deliberately before its silence is used as evidence.
pf_step "monitoring deduplicates, notices silence, and sends nothing" \
  node scripts/check-monitor-db.js
pf_step "the monitor has no transport at all" \
  env JWT_SECRET=preflight node --test scripts/monitor-has-no-transport.test.js
# B4.7 preparation (owner's Priority 6 of the second directive, 2026-11-25): the 72-hour run's
# evidence will be a file written by office-reliability-sampler.js over three days, so the HARNESS
# is verified before three days are spent on it. It already paid: the summary line — the one line
# that reconciles samples against expectations — was being lost to process.exit truncating a
# buffered write, and every sample survived, so the file looked complete up to the part a reader
# would use.
pf_step "the 72-hour evidence harness samples, detects gaps, writes nothing and refuses production" \
  node scripts/check-reliability-sampler-db.js
pf_step "the plan can actually check the result, and an undeclared type is not validated" \
  env JWT_SECRET=preflight node --test src/lib/office/independent-criterion.test.js
# B4.2 (owner's Priority 1, 2026-11-25): the worker PROCESS, started as a container starts it, with
# its credential from the environment. The existing runtime check injects the secret into the
# client library and never runs run.js — which is where the Linux blocker lived unseen.
pf_step "the worker process runs in a container and is governed there" \
  node scripts/check-cloud-worker-process-db.js
pf_step "a weaker credential path is not reachable where the stronger one is" \
  env JWT_SECRET=preflight node --test src/worker-client/secret-source.test.js
# Is the K1 PRODUCTION validator trustworthy? It runs once against production and its verdict is
# what decides PRODUCTION VALIDATED, so three things need proving first: it writes nothing durable
# (a fixture left on production could not be removed — agent_run_events is append-only); it goes red
# for each distinct reason (five independent sabotages); and every refusal was INDEPENDENTLY
# evaluated. That last one is the trap: a failed statement aborts a Postgres transaction, so without
# a SAVEPOINT per attempt the first refusal makes every later statement fail 25P02 "transaction is
# aborted" — nine attacks would report success with only the first ever tested.
pf_step "the K1 production validator can go red and writes nothing" node scripts/check-k1-validator-runs.js
# K2 — the CEO control object and the Executive Agent. The ruled chain: CEO creates objective ->
# company identity fixed -> objective durable -> Executive Agent consumes it -> the run references
# the EXACT objective and company -> cross-company substitution refused. Every guarantee in it is a
# server-side object, so a stubbed query would accept the substitution and report success. The
# non-consequential boundary is proven twice over, because "it produced no output" is not evidence
# that nothing was attempted: the module's require graph must contain no mailer/WhatsApp/LLM/
# outbound module AT ALL, and a network spy must record zero calls while being shown able to fire.
pf_step "the CEO control object governs a non-consequential agent" node scripts/check-office-k2-db.js
# K4 recovery. 33 adversarial cases against a real server, because every mechanism is server-side:
# a partial unique index, two BEFORE triggers and row-level arbitration. The three that matter most:
# 20 concurrent reapers must yield exactly ONE transition, ONE durable record and ONE exception —
# counted, not eyeballed; retry must create a NEW run with the SAME intent, never reopen the prior
# one, or the attempt history of both is a lie; and a known-unknown (ACTION_ATTEMPTED with no
# terminal event) must never be auto-retried while still being retryable WITH a recorded human
# override, because a guard that refuses everything is not a guard. M1 removes the arbitrating
# state predicate and proves 20 of 20 reapers then all "recover" the same run.
pf_step "stale runs recover under arbitration, retries are new runs" node scripts/check-office-recovery-db.js
# The governed vertical slice (K5/K6 + G + H + I + J). Four claims worth disbelieving: unknown cost
# is not zero AT EVERY LAYER (fixing costOf alone would have moved the lie into a NOT NULL column);
# the model CANNOT change chemical identity, with the stale filed CAS refused by name because an
# instruction in a prompt is not a control and a wrong CAS in prose is the 21 July failure; approval
# BLOCKS before the action, with an immutable payload so what a human read is what executes; and an
# AI call whose cost cannot be persisted WITHHOLDS ITS TEXT, because an unaccounted call with usable
# output is a budget bypass. The provider is stubbed so the never-responds case is reachable at all.
pf_step "AI is bounded, metered, and cannot overrule identity" node scripts/check-office-governed-ai-db.js
pf_step "the governed-AI production validator stops before spending" node scripts/check-governed-ai-validator-runs.js
pf_step "R1: nothing sends without a claim, and no retry ever happens" node scripts/check-office-release-db.js
# The recipient set of a supplier letter. The first real preparation copied an address at ANOTHER
# COMPANY'S DOMAIN onto an Abiozen RFQ because its holder had a platform admin role — platform
# administrative authority is not communication-recipient authority. This executes the ordering and
# the DMF tier acceptance against a real Postgres, on a population rigged against the alphabet AND
# against the platform's own reliability_score, because a ranking that quietly falls back to either
# one still returns plausible rows.
pf_step "supplier evidence runs on Postgres and ranks by evidence" node scripts/check-supplier-evidence-sql.js
# The LAST script a human reads before a first production send. Its worst failure is not a crash —
# it is reporting PASS when a release precondition would refuse. Rehearsed on a throwaway cluster:
# green on a clean approval, RED for each precondition independently AND for the right reason, and
# writing nothing on any path including the red ones.
pf_step "the pre-release report can go red and writes nothing" node scripts/check-pre-release-report-runs.js
# Supersession: approved + never externally claimed → superseded, and NOTHING wider. The risk is
# not that it fails, it is that a decided approval quietly becomes re-decidable — so most of that
# harness asserts what must remain impossible, including claimed → superseded, which is the one
# ordering that must never happen.
pf_step "supersession is one transition and no wider" node scripts/check-office-supersede-db.js
# The LEGACY weekly RFQ cron — the one that sends real supplier email with no approval boundary.
# It resolved its sender with `... AND is_active=1` and a hardcoded fallback to a named human, so
# DEACTIVATING a departed director SELECTED him. The mailer is a spy here, so "never called" is
# counted; M1 restores the fallback and proves a letter then goes out over his name.
pf_step "the legacy RFQ cron cannot send as a departed employee" node scripts/check-legacy-procurement-sender-db.js
# The two PRE-KERNEL paths that email people outside the company on their own schedule. Until they
# declared a kill-switch identity the only scope reaching them was capability:email.send — every
# email in the platform — so containing one ungoverned sender silenced the 6pm scores and the
# briefings too. Every case asserts WHICH scope refused, because `ok === false` would pass when an
# unrelated gate refused first.
pf_step "each legacy external sender stops on its own, by name" node scripts/check-legacy-email-containment-db.js

# WhatsApp is the second road out of the platform and it had none of the first one's gates. The kill
# switch sat BEHIND the Twilio credential check, so in development — where the credentials are never
# set — that branch was unreachable and every test of it returned before arriving; and
# `check-authz-execution-paths.js` section 3 reported this operation as covered by no database check
# at all. Recipients are now derived from persisted rows rather than accepted from the caller, the
# stop carries the company scope, and the boundary is exercised through a reviewed in-repo responder
# that contains no transport — so nothing is transmitted to verify it.
pf_step "the WhatsApp boundary refuses an unauthorized recipient and halts on a STOP" \
  node scripts/check-whatsapp-boundary-db.js

# ── S1: THE GATE MUST BE THE ONLY ROAD TO A MAIL PROVIDER ───────────────────
#
# The check above proves that two NAMED senders stop. It is good evidence and it is not coverage:
# its names were `inquiry-agent` and `procurement-agent`, both Resend, while two Gmail transports
# sent with no kill-switch check at all. A hand-written list is a claim about the code that was
# true when it was written — the same defect that let 57 routes go unclassified and eight agents
# call the model API outside the kill switch, both found on 2026-11-10.
#
# This one DISCOVERS the call sites instead, and its own negative controls plant a bypass and
# require it to be caught. A green scanner proves nothing until it has been shown to go red.
pf_step "every outbound email transport is behind the kill switch" node scripts/check-email-transport-coverage.js

# ── THE SCANNER'S OWN FOUNDATIONS ───────────────────────────────────────────
#
# The check above is only as good as its idea of which characters are code. Its pre-pass did not
# understand regex literals, so a quote inside one swallowed the rest of the file up to the next
# quote — and on 2026-11-12 that hid a whole function declaration, after which the ordering check
# reported "all 1 caller(s) gate first" about a function with two. A planted ungated Gmail sender
# placed after such a regex produced ZERO discovered call sites and the scanner printed PASS.
#
# Two steps, because they fail for different reasons and a reader should be told which:
#   · the lexer is correct and finishes, and hides no declaration anywhere in the tree;
#   · both original defects still go red against the original implementations, kept verbatim.
pf_step "the scanner's lexer reads code as code, and refuses what it cannot classify" \
  node --test scripts/js-lex.test.js
pf_step "both original scanner defects go red against the original scanner" \
  node --test scripts/m1-scanner-corrective.test.js

# ── AND THE SAME QUESTIONS, ASKED OF A PARSE TREE ───────────────────────────
#
# The lexer above is no longer what decides whether an outbound path is governed: discovery and the
# authorization-ordering analysis are AST-based (acorn, dev dependency, exact-pinned). This step
# holds the controls for that layer — the regex-literal defect, postfix division, hidden provider
# calls, the C-4 caller-skippable gate, transport-coverage parity with the old regex list, and the
# cases that must come back INCOMPLETE rather than clean.
#
# It includes the control that caught a real regression during the migration: the first draft
# carried four of the scanner's five transports across and silently dropped nodemailer.
pf_step "the AST scanner catches every historical defect, and nothing it cannot prove" \
  node --test scripts/ast-scanner-controls.test.js
# THE SECOND LEG. The scanner above discovers transports by the shapes it knows; it cannot see one
# nobody anticipated. This asks a different question — what has the code gained the ABILITY to
# call — and a mail SDK cannot be used before it is installed. Neither check is offered as proof
# on its own, and both say so in their own output.
pf_step "no unreviewed dependency has been added" node scripts/check-dependency-additions.js
# ── SPEC A MILESTONE 5: THE GOVERNED OUTBOUND CHOKEPOINT ────────────────────
#
# The first of these PAYS FOR an exception. check-email-transport-coverage.js excepts
# src/lib/outbound/transports/gmail.js, because that file names a provider and deliberately does
# not consult the kill switch — dispatch() holds every authorization decision. That exception is a
# real loss of coverage on the one file that touches the provider, and this control is what makes
# it acceptable: it proves the transport is unreachable except through dispatch, whose gate call is
# unconditional and whose denial provably ends the path. Delete this control and the exception must
# go with it.
# ── SPEC A MILESTONE 6: THE OUT-OF-PROCESS SENDER ───────────────────────────
#
# The service holds the only send-capable email credential and re-checks every invariant for
# itself — STOPs, approval, digest, idempotency, ledger — because the threat model is that the
# caller is NOT dispatch(). Includes the structural control that exactly ONE module in the tree
# imports the send-capable transport, and an end-to-end exchange over a real socket.
pf_step "the sender service refuses nine ways and holds the only credential" env JWT_SECRET=preflight node --test src/services/sender/server.test.js

pf_step "nothing reaches a provider except through dispatch" env JWT_SECRET=preflight node --test scripts/dispatch-chokepoint.test.js

# Mocked transport, no database, no network, no credential. Exits non-zero if any scenario does not
# behave as it claims — including every expected ZERO provider call.
pf_step "the governed boundary refuses five ways and permits one" node scripts/demo-governed-dispatch.js

# The approval lifecycle the two legacy senders never had (milestone 6, item 2). The control that
# matters most is that an approved payload altered IN THE STORE is refused at release — dispatch and
# the sender service both recompute the digest, but they compare it against the digest travelling
# WITH the payload, so an edited row would carry its own consistent digest and satisfy them both.
pf_step "an approved outreach message cannot become a different message" env JWT_SECRET=preflight node --test src/lib/agents/outreach-approval.test.js

# One supplier workflow end to end (milestone 6, item 3): discovery, draft, refusal, approval,
# delivery, ledger, follow-up. Real campaign copy, real MIME builder, real approval lifecycle, real
# dispatch; mocked store, ledger and transport. Exits non-zero if any stage check fails.
pf_step "one supplier workflow runs end to end in dry run" node scripts/demo-autonomous-workflow.js

# ── THE LAST MILE: THE APPROVALS DISPATCH ACTION ────────────────────────────
#
# Item 4 of the last mile: denial, tampering, duplicate clicks and STOP activation must each
# produce ZERO provider invocations. Driven over real HTTP against the real router, including TEN
# SIMULTANEOUS dispatch requests — nothing here depends on the browser disabling a button, which is
# a courtesy to the operator and not a control.
pf_step "a click on Approvals cannot send what it should not" env JWT_SECRET=preflight node --test src/api/approvals-dispatch.test.js

# Item 6: the whole thing, two processes and one socket, with the provider as a counter. This is
# the run that found both cross-layer defects — the missing idempotency key in the transport
# envelope, and the service refusing every send as a duplicate of dispatch's own claim. Neither
# layer's own suite could see either, because each layer was correct about itself.
pf_step "approve, release and dispatch end to end over HTTP" node scripts/demo-approval-dispatch-e2e.js

pf_step "containment holds under stop, scope, failure and relabelling" env JWT_SECRET=preflight node --test scripts/email-containment.test.js

# ── C-4: THE GATE CANNOT BE SKIPPED BY ASKING ───────────────────────────────
#
# `sendEmailDetailed` took a second positional argument, `{ alertAlreadyAuthorized: true }`, which
# replaced the gate result with `{ allowed: true }` — no kill switch, no approval, no recipient
# restriction, and a ledger row marked non-consequential. It is exported, and 22 modules import it.
# Removing it had to leave operator alerts working under a hold, so the suite asserts both
# directions with PROVIDER INVOCATION COUNTS, and carries a structural ratchet: the gate call must
# not sit inside a conditional on any parameter, and the private provider half must stay unexported.
pf_step "the send gate cannot be skipped by a caller, and alerts still reach the operator" \
  env JWT_SECRET=preflight node --test scripts/mailer-authorization-bypass.test.js

# ── S1.1: EVERY TRANSPORT IS OBSERVABLE, NOT JUST GOVERNED ──────────────────
#
# S1 proved every outbound path is behind the kill switch. It did not make them visible: the
# production checker's "0 external recipients" reads email_log, which only the Resend path wrote,
# so the two Gmail senders were structurally invisible to the strongest line of evidence in the
# report. Coverage and execution are different questions and this is the second one.
pf_step "every transport records its outcome, and a missing ledger fails closed" node scripts/check-outbound-ledger-db.js

# ── DOES THE REPORT COUNT WHAT ACTUALLY LEFT? ───────────────────────────────
#
# CEO decision 2026-11-12. Against REAL Postgres in a disposable cluster, because the de-duplication
# is a SQL expression and a JavaScript double would prove nothing about it. Every scenario asserts
# reported transmissions === actual provider invocations, across one send, a duplicate, a timeout,
# a retry after an unknown outcome, a crash mid-send, three kinds of refusal, and 24 concurrent
# sends. Section 10 asserts the claim arbitration DETERMINISTICALLY, because the concurrency
# scenario passed even with the unique index removed.
pf_step "reported transmissions equal actual provider invocations" node scripts/check-ledger-accounting-db.js

# ── CAN THE CLAIM-UNIQUENESS MIGRATION BE APPLIED? ──────────────────────────
#
# scripts/check-claim-uniqueness-live.js is the READ-ONLY production query that decides whether
# CREATE UNIQUE INDEX may be attempted. This is its control: it drives that check through six
# database states in a disposable cluster and then asks POSTGRES whether it agrees with each
# verdict — a check that says CLEAR where the index would fail is worse than no check, because a
# migration gets attempted on its word. It also asserts the recipient inside a claim_ref is masked
# and that the read-only wrapper refuses every write shape, including a writing CTE.
pf_step "the pre-migration claim check is right in every state" node scripts/check-claim-uniqueness-control-db.js

# ── CREDENTIAL ISOLATION, MEASURED IN WHICHEVER PROCESS IT RUNS IN ──────────
#
# Run with --expect app in the application and --expect sender in the service; the two answers must
# differ. Here it asserts the NEGATIVE case is reachable: an environment with no send-capable
# credential reports isolation complete, so the check is not hard-wired to pass. Milestone 6 proved
# the structural half (exactly one module imports the transport); this measures the credential half,
# which is NOT closed today — the application still holds the Google identity it reads inboxes with,
# and that identity can mint a send scope.
pf_step "the credential-isolation check can report both states" sh -c '
  set -e
  env -u GOOGLE_SERVICE_ACCOUNT_JSON -u GOOGLE_CLIENT_ID -u GOOGLE_CLIENT_SECRET \
      -u GOOGLE_REFRESH_TOKEN -u RESEND_API_KEY \
      SENDER_SERVICE_URL=http://sender.invalid SENDER_SERVICE_SECRET=PLACEHOLDER-not-a-secret \
      node scripts/check-credential-isolation.js --expect app >/dev/null
  if env GOOGLE_SERVICE_ACCOUNT_JSON={} SENDER_SERVICE_URL=http://sender.invalid \
      SENDER_SERVICE_SECRET=PLACEHOLDER-not-a-secret \
      node scripts/check-credential-isolation.js --expect app >/dev/null 2>&1; then
    echo "  FAIL  an application holding a send-capable credential was reported as isolated"
    exit 1
  fi
  if node scripts/check-credential-isolation.js >/dev/null 2>&1; then
    echo "  FAIL  no expectation was stated and it still returned a pass"
    exit 1
  fi
  echo "  ok    isolated reports pass, credential-holding reports fail, unstated is not judged"
'  

# ── THE DEPLOYMENT SMOKE TEST, PROVEN TO BITE ───────────────────────────────
#
# scripts/smoke-sender-service.sh is what gets run against the deployed service. It is only worth
# its exit code if it FAILS on a service that is wrong, so this boots a real service with ONE
# transport and asserts the smoke test rejects it — the check used to pass there, because /health
# reported the module constant rather than the handlers the process was running with.
pf_step "the sender smoke test fails a service that is wrong" sh -c '
  set -u
  PORT=8096
  SENDER_SERVICE_SECRET=PLACEHOLDER-not-a-secret node -e "
    const S = require(\"./src/services/sender/server\");
    const ledger = { beginAttempt: async () => ({ ok: true, id: \"a\", blocked: async () => {},
      claim: async () => ({ ok: true }), accepted: async () => {}, rejected: async () => {},
      unknown: async () => {} }), priorClaim: async () => null };
    S.createServer({ env: { SENDER_SERVICE_SECRET: \"PLACEHOLDER-not-a-secret\" },
      gate: { assertSendAllowed: async () => ({ allowed: true }) }, ledger,
      handlers: { gmail_cphi: async () => ({ ok: true }) } })
      .listen($PORT, \"127.0.0.1\", () => setTimeout(() => process.exit(0), 20000));
  " >/dev/null 2>&1 &
  BOOT=$!
  sleep 2
  scripts/smoke-sender-service.sh "http://127.0.0.1:$PORT" >/dev/null 2>&1
  INCOMPLETE_ON_ONE=$?
  scripts/smoke-sender-service.sh "http://127.0.0.1:1" >/dev/null 2>&1
  UNREACHABLE=$?
  kill $BOOT 2>/dev/null
  if [ "$INCOMPLETE_ON_ONE" != "1" ]; then
    echo "  FAIL  a service serving ONE transport was not rejected (exit $INCOMPLETE_ON_ONE)"
    exit 1
  fi
  if [ "$UNREACHABLE" != "3" ]; then
    echo "  FAIL  an unreachable service did not report INCOMPLETE (exit $UNREACHABLE)"
    exit 1
  fi
  echo "  ok    wrong service rejected (1), unreachable reported INCOMPLETE (3)"
'

# ── CAN THE SENDER SERVICE BE DEPLOYED ON ITS OWN? ──────────────────────────
#
# Boots the REAL entry point as a separate process with NO provider credential, and asks what a
# deployment has to answer first: does it start, does it refuse to start unauthenticated, is it
# loopback-only so exposing it is an explicit act, does it refuse unsigned callers. A service that
# answers /health is not the same as a service that is safe to expose.
pf_step "the sender service is deployable standalone and private by default" node scripts/check-sender-deployability.js

# The production duplicate-claim audit is RENDERED from the committed payload, never transcribed.
# The generator refuses a payload containing an apostrophe, which would break the shell quoting of
# the command it produces — and it refused the first version of that file.
pf_step "the production claim audit renders from its committed payload" sh -c '
  set -e
  node scripts/make-claim-audit-command.js > /tmp/claim-cmd.txt
  tail -1 /tmp/claim-cmd.txt | sed -E "s/^.*echo ([A-Za-z0-9+\/=]+) \| base64.*$/\1/" \
    | base64 -d > /tmp/claim-rendered.js
  if ! cmp -s scripts/inline/claim-audit-payload.js /tmp/claim-rendered.js; then
    echo "  FAIL  the rendered command does not carry the committed payload"
    exit 1
  fi
  printf "x = 1; // it\047s here\n" > /tmp/claim-bad.js
  if node -e "
    const fs = require(\"fs\");
    const p = \"scripts/inline/claim-audit-payload.js\";
    const keep = fs.readFileSync(p);
    fs.copyFileSync(\"/tmp/claim-bad.js\", p);
    const r = require(\"child_process\").spawnSync(process.execPath, [\"scripts/make-claim-audit-command.js\"]);
    fs.writeFileSync(p, keep);
    process.exit(r.status === 1 ? 0 : 1);
  "; then
    echo "  ok    rendered command matches the payload, and an apostrophe is refused"
  else
    echo "  FAIL  a payload containing an apostrophe was rendered into a command anyway"
    exit 1
  fi
'

# The ledger migration must STAY additive, idempotent and reversible. Those are properties of the
# DDL, not of the day it was written, and the only way they stay true is if an edit that breaks one
# goes red here rather than halfway through a production run.
pf_step "the ledger migration is additive, idempotent and reversible" node scripts/verify-ledger-migration-safety.js

# ── THE REPORT MUST NOT BE ABLE TO LIE AGAIN ────────────────────────────────
#
# On 2026-11-10 the containment report printed "NO email reached an address outside the company
# during remediation" while 25 messages had. The sentence was true of email_log and false of
# reality. A gate that works and a report that cannot see it are two different kinds of safe, and
# only one of them is.
pf_step "the containment report reads every transport, and UNKNOWN blocks an all-clear" env JWT_SECRET=preflight node --test scripts/containment-reporting.test.js

# S2 (CEO authorization 2026-11-11). `needsApproval` in generateQuote gated NOTHING: it chose the
# wording of a WhatsApp notice sent AFTER a priced commercial offer had already reached the buyer.
# Buyer email now prepares a digest-bound approval and only a released, digest-matched payload can
# reach a provider. Named as its own steps rather than left inside the 2,295-subtest suite, so a
# regression here is reported as the approval boundary breaking and not as "a test failed".
pf_step "a buyer quotation cannot be released without a fresh, unchanged, digest-matched approval" env JWT_SECRET=preflight node --test src/lib/agents/buyer-email-approval.test.js
# Priority 3, 2026-11-11. An approval must not substitute for identity: a human approving a
# quotation reads a greeting, a table and a total, and cannot see that the price in that table came
# from a different substance. The shared-CAS defect is fixed in findPricing; what remained was the
# quotation printing the BUYER'S well-formed CAS beside OUR price with nothing comparing the two.
pf_step "a quotation with unresolved identity or price is blocked before any approval exists" env JWT_SECRET=preflight node --test src/lib/agents/quote-identity.test.js
# Priority 2, 2026-11-11. The review surface. The failure this guards is not "approval is missing"
# but a surface that LOOKS like it sent something: the notice this workstream came from read
# "Large quote sent" about mail nobody had approved, and a screen saying "Sent!" after setting a
# status would be the same lie with a better interface.
pf_step "the approval surface cannot send, and cannot say it did" env JWT_SECRET=preflight node --test src/api/approvals-routes.test.js
# Priority 4, 2026-11-11. The whole path, and — the half that found real defects — every OLD reader
# of `direction` and of an inquiry status, written when 'outbound' was the only outbound value.
# Three were wrong: the model's own prompt read a draft as delivered mail, the daily summary
# dropped every held deal from its active count, and the pipeline displayed a finished priced
# quotation as an unqualified lead.
pf_step "a draft cannot be mistaken for a sent message by any downstream reader" env JWT_SECRET=preflight node --test scripts/inquiry-approval-e2e.test.js
# Priority 5, 2026-11-11. The breach reconciliation script is PREPARED, NOT EXECUTED. Its read-only
# claim must be a property of the grant and of a self-scan that can be shown to fail — not of the
# author's intention. No mailbox is contacted by these controls or by the script without --execute.
pf_step "the Gmail reconciliation script is read-only by contract, and its scan can go red" node --test scripts/reconcile-breach-gmail.test.js
# The refusal branches of the boot readiness check. check-previous-release-compat.js runs it
# against a REAL migrated Postgres and proves it passes; a correctly migrated database has nothing
# missing, so the refusals can only be driven with the query stubbed. The CHECK-constraint branch
# matters most: deploying S2 against an unwidened constraint gives a server that answers /health
# 200 and silently fails to record the draft an operator is being asked to approve.
pf_step "boot refuses a schema that is only partly migrated, constraints included" node --test src/lib/schema-ready.test.js
# CEO decision 2026-11-11 task 2. The single-purpose migration, against a disposable cluster built
# with the PREVIOUS-RELEASE schema and representative records. It drives read-only, apply, repeat,
# the incompatible-row refusal, the rollback refusal that must never relabel a draft as sent, and a
# real held ACCESS EXCLUSIVE lock. That lock case found the migration stalling in its own read-only
# survey, which no amount of reading the file would have shown.
pf_step "the single-purpose constraint migration is safe, bounded and idempotent" node scripts/check-inquiry-direction-migration-db.js
pf_step "every recipient is classified inside or outside the company, both directions" node --test src/lib/outbound/recipients.test.js
pf_step "the approval boundary is the ONLY road from the inquiry agent to a buyer" env JWT_SECRET=preflight node --test scripts/buyer-email-boundary.test.js
# Molecule identity (E1). The unit tests prove the naming rules against strings and cannot prove the
# four things that keep two substances apart once rows exist: that a name cannot be one molecule's
# identity and another's alias FROM EITHER INSERTION ORDER (two triggers — a test that inserts one
# way passes with half of it missing), that the real backfill REFUSES a CAS disagreement instead of
# taking the commoner value, that a second pass writes nothing, and that inchikey is still entirely
# NULL so the day a fuzzy resolver starts filling it a check fails loudly. The fixture is the 9 Oct
# case with real registry numbers — Leuprolide 53714-56-0 against Leuprolide Acetate 74381-53-6 —
# because collapsing those inflates a holder count into false scarcity and splitting the INN/USAN
# pair answers "we have no supplier" about a substance three companies hold. Each guard is also
# exercised with itself DISABLED, so a passing refusal is shown to come from the guard and not from
# a NOT NULL nobody noticed.
pf_step "molecule identity holds in Postgres" node scripts/check-molecule-identity-db.js

# A customer quote must not take its price from a pricing row matched only on a shared CAS.
# molecule_pricing is unique on LOWER(molecule_name) and unconstrained on cas_number, so the old
# `OR cas_number=$2` let a buyer who named the right molecule AND gave the right CAS be priced from
# another substance at 2.4x, decided by physical row order through a LIMIT 1 with no ORDER BY — and
# the quote auto-sends. This exercises the SHIPPED findPricing, reverses the row order to prove
# order no longer decides, and includes the negative control: it reproduces the defect with the
# original SQL and proves the reconciliation goes red, because a green check that cannot be shown to
# fail is not safety evidence.
pf_step "a shared CAS cannot price a customer quote" node scripts/check-inquiry-pricing-identity.js

# Does the reconciliation RUN? On 31 Oct it printed every proof and then died on `after is not
# defined` — a variable left dangling when proof 10's migration pass was removed. node --check
# parses a file and cannot see an undefined reference, this project has no linter, and nothing here
# executed main(), so the only thing that could find it was a production run over an SSH connection
# that had already failed twice that morning. This runs main() against a local database built from
# the real DDL. It asserts that every line EXECUTES, not what the verdict was — against fixtures the
# verdict is meaningless.
pf_step "the reconciliation runs end to end" node scripts/check-reconcile-runs.js

# The Gate 2 identity measurement is a READ-ONLY script that gets exactly one chance to be right:
# it runs once against production, over an SSH connection that failed three distinct ways on 31 Oct,
# and its numbers decide the backfill strategy. So every outcome class is exercised here, and above
# all that a CAS can VETO a name match but never make one — a shared registry number resolving a
# name is the defect that priced a quote 2.4x out, and as a design input it would be worse. Also
# asserts the "READS ONLY" claim on the tin by measuring row counts either side of a run.
pf_step "gate 2 identity measurement runs and writes nothing" node scripts/check-gate2-measure-runs.js

# The identity-evidence script answers one question with a commercial consequence -- did an RFQ
# whose CAS contradicts the canonical identity actually reach a supplier -- in one run against
# production, over an SSH connection that failed three ways on 31 Oct. The assertion that matters
# most is that a CLAIM is not a SEND: supplier_outreach_log writes 'pending' BEFORE the email, so
# reading that row as a send would manufacture a commercial-safety finding out of an attempt. All
# five verdict classes are exercised, and the "READS ONLY" claim is measured across six tables.
pf_step "identity evidence tells a send from a claim" node scripts/check-identity-evidence-runs.js

# A checksum-invalid CAS must never be printed as authoritative on a customer quotation. Measured,
# not hypothetical: the active molecule_pricing row for Semaglutide holds 910463-68-5, which FAILS
# this repo's own CAS checksum, and createInquiry lets a buyer who gives no CAS inherit the pricing
# row's -- so a number the buyer never wrote reaches them in the quotation's "CAS Number" row. The
# control DISABLES the real guard in the shipped file and proves the malformed number gets through,
# then restores the file and verifies the restoration by content hash. The guard SUPPRESSES and
# never substitutes the canonical value: printing a well-formed CAS from elsewhere would assert an
# identity relationship this fix has no authority to invent.
pf_step "a malformed CAS cannot reach a customer quote" node scripts/check-quote-cas-authority.js

# The supplier-overlap measurement decides whether canonical capability matching is worth building.
# Coverage of 321 molecules is not value; coverage of molecules somebody has asked to source is.
# The three resolved-RFQ cases must not collapse into each other -- resolved with a multi-supplier
# comparison, resolved with one, and resolved with NONE are different facts, and an unresolved RFQ
# is a fourth. It calls the SHIPPED matchSuppliers rather than reimplementing its scoring.
pf_step "supplier overlap keeps its cases apart" node scripts/check-supplier-overlap-runs.js

# ONE definition of what E1 reads identity from (P1). `SOURCES` was duplicated across five scripts
# -- I believed three until the extraction found two more -- and identical copies are correct right
# up until somebody edits one. The very next change to that list is Commercial Canonical Intake
# ADDING to it, which is exactly the edit that would have diverged: a source added to the backfill
# but not the reconciliation creates molecules the reconciliation cannot see; added to the
# reconciliation but not the backfill, every row of an unread table is reported missing. Both look
# like a reconciliation problem and neither is, and the 29 Oct 38-molecule incident was this same
# defect in a different place. Asserts object IDENTITY, not equality -- equality would still pass if
# the duplication came back with the same contents. Includes a mutation control that removes a
# source at runtime and proves every consumer observes it, and one that plants a reintroduced copy
# and proves the scan catches it. It runs the reconciliation check as a child, so this step is slow
# and deliberately self-contained.
pf_step "one shared SOURCES definition, provably load-bearing" node scripts/check-sources-centralized.js

# Where a CAS entered the workflow that emailed three suppliers. Its answer decides whether the
# defect is a row or a producer, so what matters most is the line between what it can establish and
# what it must call UNKNOWN -- an inferred provenance would be used to decide whether to change a
# producer. Asserts that a structured payload field and a regex scraped out of a sentence are told
# apart (they point at different culprits), that a CAS found elsewhere is reported WITHOUT claiming
# direction of travel, and that the SHIPPED parseApproval reproduces the historical extraction: the
# salt's name and the base's registry number, pulled from one sentence by two regexes that never
# meet.
pf_step "approval provenance distinguishes its cases" node scripts/check-approval-provenance-runs.js

# The supplier RFQ send boundary. On 21 July 2026 an RFQ reached Laurus Labs, Divi's and Dr Reddy's
# titled "Tramadol Hydrochloride (27203-92-5)" against a canonical 36282-47-0 -- and BOTH numbers
# pass the CAS checksum, which is exactly why the quote guard's checksum test is insufficient here.
# A checksum answers "could this be a CAS"; it cannot answer "does this CAS belong to the substance
# and FORM being requested". The guard runs before rfqClaim.claim, so a refusal leaves no pending
# supplier_outreach_log row -- the row the evidence tooling reads to decide whether a supplier was
# contacted. Every refusal asserts zero claims and zero sends, measured with a mail spy rather than
# inferred from silence. Seven mutations, each proving it changed its target before claiming a
# failure, and both source files restored by content hash.
pf_step "no RFQ sends an unsupported CAS" node scripts/check-rfq-identity-guard-db.js

# The deployment validator, whose verdict is what closes the interim RFQ guard. Two things about it
# have to be proven before it is believed. First, IT WRITES NOTHING DURABLE: proving the append-only
# trigger behaviourally needs a real row (the trigger is FOR EACH ROW, so a zero-row UPDATE succeeds
# trivially and would be a check passing for an unrelated reason), so it inserts one inside a
# transaction it deliberately rolls back -- and if that rollback ever failed the row could NOT be
# removed, because the table is append-only. The rollback is therefore asserted, not assumed.
# Second, IT CAN GO RED: drop the trigger, drop the table, or "correct" the historical Tramadol CAS,
# and it fails for that reason. Dropping the trigger must also break the UPDATE/DELETE proofs,
# otherwise those were never testing the trigger.
pf_step "the deployment validator can go red and writes nothing" node scripts/check-rfq-guard-validation-runs.js

# R2. src/lib/molecules/synonyms.js de-salts names on purpose, for SEARCH, and documents the limit
# itself: stripping `testosterone enanthate` to `testosterone` is "correct for FINDING a supplier and
# wrong for ordering one". Until this check existed that scoping rule was enforced only by whoever
# read the file. DEFAULT DENY: every file is forbidden from importing the search-only functions
# unless src/lib/molecules/search-scope.js lists it with a reason, so a new matcher is forbidden the
# moment somebody creates it, by doing nothing.
#
# It plants a real import in a non-allowlisted path, asserts it is caught by name, and removes it --
# because a check whose detector never matched anything would pass with a clean report, which is the
# false green this repo has already shipped twice. It did exactly that on its first run: a regex
# comment-stripper had eaten the region of routes.js holding the real import, so the check found
# ZERO callers and reported success.
#
# Weaker than the engine-side guards, and says so: it is static, it can be defeated by a dynamic
# require or a wrapper, and routes.js is allowlisted because it hosts the search endpoints -- so a
# pricing handler added inline there sits inside the exemption. That residual risk is recorded in
# search-scope.js with its remedy rather than left implied.
pf_step "the search rule cannot reach a commercial path" node scripts/check-search-rule-scope.js

# The PRPA connector schema, against a real server. src/lib/connectors/schema.test.js reads the DDL
# TEXT and so proves the migration SAYS the right thing; it cannot prove a server accepts it or that
# a constraint fires. Every guard here is exercised twice -- intact the violation is refused BY NAME
# (Rule 8: a refusal test must prove which control refused), then with the guard dropped the same
# violation must SUCCEED, so nothing passes unproven.
#
# It found one of my own claims to be wrong. PR-2 said MATCH FULL on (run_id, company_id) closes the
# evasion where a row points at another company's run with a NULL company_id. On a NULLABLE column
# it does. But both columns are NOT NULL here, so the half-NULL row cannot be written at all and
# MATCH FULL is defence-in-depth rather than the operative control -- exactly the "a NOT NULL nobody
# noticed" case the molecule identity step above was written to catch. It stays, because it becomes
# load-bearing the moment company_id is relaxed; it must not be removed on the grounds that it never
# fires. The check now records that attribution rather than letting the pass imply the wrong cause.
#
# Isolated and disposable only: it starts its own cluster in /var/tmp and REFUSES a CONN_PG_URL that
# looks like a hosted or production database. Fixtures are deleted by recorded id and leaks are
# reported; it never asserts a table is empty.
pf_step "the connector schema holds in Postgres, every guard load-bearing" node scripts/check-connector-schema-db.js

# The census produced the number a ruling was asked to act on, and that number was then reported
# wrongly -- as a defect in the canonical molecule layer rather than as a measurement of what a
# candidate merge rule WOULD collapse. The reporting error is corrected; this answers the next
# question, which is whether the arithmetic itself is right.
#
# It runs the SHIPPED script as a child process against a disposable cluster seeded with a fixture
# set whose answer is computable by hand, rather than reimplementing the grouping -- a second copy
# would prove only that two copies of the same reasoning agree. It then perturbs the data by exactly
# one conflict and requires the count to move by exactly one, so a script printing hard-coded
# numbers would fail.
#
# It also asserts the report STATES ITS SCOPE (study_molecules only, source data, prospective).
# That sentence is what stops the number being misread again, so its absence is a failure.
pf_step "the census counts what it says it counts" node scripts/check-census-arithmetic-db.js

# PR-6. views.test.js asserts every builder MENTIONS company_id, which is a text check and would
# pass on `WHERE company_id = company_id` or on a join that scopes one table and not the other. The
# only way to know a view does not leak is to put a SECOND company's rows in the database and look.
#
# Both tenants are seeded with structurally identical rows on purpose: data that looked different
# would make a leak obvious, data that looks the same makes it invisible unless the test checks ids.
# Then the predicate is removed and the same query must return the other tenant — without that, a
# view returning nothing for an unrelated reason would pass the leak test while proving nothing.
#
# It also refuses to count a 0-row result as isolation coverage, and records moleculeDemandCandidates
# as single-tenant BY NECESSITY rather than disguising the gap as a pass: study_molecules has no
# company_id, so that view cannot isolate and a green tick beside it would be a lie.
pf_step "dashboard views are tenant-scoped in Postgres" node scripts/check-dashboard-views-db.js

# Ruling 6 item 5. The classifier is unit-tested, but the thing that will be run against production
# is the SCRIPT, so this seeds a disposable cluster and checks the script's own output against an
# answer computed by hand in its header.
#
# The ordering is the part worth protecting. form_pair and grade_duplicate are the two classes that
# answer "no action", and checked first they bury a real signal: the gemcitabine group is a
# de-salted form pair AND shares 95058-81-4 with a different substance, so form_pair-first would
# have reported "nothing wrong" and the shared number would never have been seen. The harness pins
# that case specifically, in both directions — a sharing form pair must escalate, and a
# non-sharing one must still be dismissed, or the backlog inflates by every legitimate salt pair.
#
# It also proves the script is read-only two ways (the fixture rows survive it, and no SQL literal
# in it contains a mutating verb) and that two runs over identical data print an identical report.
pf_step "the CAS conflict triage classifies what it says it classifies" node scripts/check-cas-triage-db.js

# Ruling 6 items 1-2. The inventory's job is to say what we have evidence FOR, and its failure mode
# is a boolean: labs.research_capable is BOOLEAN NOT NULL DEFAULT FALSE with no evidence column, no
# source, no date and no approver behind it. Read as a capability it says "this firm can do research
# work"; read honestly it says "a row was set to true, by someone, for a reason nobody recorded".
# So this asserts the bare flag classifies as a CLAIM and never enters the verification queue.
#
# The control that matters most is the other one. matchTier('CRO360','CRO 360 Inc') is null — one
# space defeats it — so a search keyed on the normalized name would report CRO360 as holding no
# laboratory, registration or accreditation records while a real row sat in the table. "Zero records
# found" and "the name did not match" are different findings, and an inventory that reports the
# second as the first looks like a completed search. The harness seeds exactly that row and requires
# it to surface under NEAR MISSES with IDENTITY UNCONFIRMED.
#
# It also requires every entity to report VERIFIED capabilities: 0 — nothing this path produces can
# satisfy the verified_capabilities CHECK constraint, and saying so out loud is the point.
pf_step "the evidence inventory never invents a capability" node scripts/check-evidence-inventory-db.js

# Ruling 7 item 6 says to run the production-bound read-only scripts "only after confirming the
# scripts". This confirms them. The Railway environment and the permissions are not confirmable
# from here and stay with whoever runs them.
#
# Reading a file and seeing no INSERT is a statement about my attention, so each script is RUN
# against a real server holding real rows, and a full table-by-table row census is compared before
# and after. Both halves of the detection are controlled: a planted mutating literal must still be
# caught after comments are stripped, and a mutating verb inside a comment must be ignored — the
# first version of that scanner paired backticks across the whole file and missed a planted
# `DELETE ... SELECT` entirely, which would have made every clean result below vacuous.
pf_step "the production-bound read-only scripts change nothing" node scripts/check-readonly-prod-scripts-db.js

# Ruling 9 item 3. The connector migration is run by a dedicated versioned command, NOT by the boot
# chain — a migration in server.js runs on every restart including a crash loop, welds the migrate
# and deploy decisions together, and has no operator when it needs reversing.
#
# A runner is exactly the kind of script whose claims nobody tests, because running it is scary. So
# all four claimed properties are exercised against a real server: it refuses on a clean database
# naming the composite-FK constraint that is easiest to miss (and creates NOTHING when it refuses),
# --check never writes even when preconditions pass, a second apply is idempotent down to the
# version row, re-applying REPAIRS a partially-applied schema, rollback refuses without an explicit
# acknowledgement, and a real rollback drops all twelve while leaving companies and agent_runs
# untouched.
pf_step "the migration runner refuses, applies, repeats and rolls back" node scripts/check-migration-runner-db.js
pf_step "migration v2 guards fire: registrations, brands, capability kinds" node scripts/check-migration-v2-db.js
pf_step "migration v3 guards fire: evidence sufficiency never authorizes a bid" node scripts/check-migration-v3-db.js
pf_step "document storage: dev cannot reach production, keys cannot be steered" node scripts/check-storage-isolation.js
pf_step "a failing verifier exits non-zero, and a skip still exits 3" node scripts/check-verifier-exit-codes.js

# Ruling 10 item 5. SAM.gov inactive, no supplier communication, no bidding — three claims I have
# made in prose several times, which is not evidence. The risk is drift: a seed value edited for a
# test, an env default flipped, a send added next to routes that already exist, or migrateConnectors
# quietly wired into startup. Each is re-asserted against the code as it stands, every run.
pf_step "the SSRF guard refuses metadata, private ranges and redirects into them" node scripts/check-url-guard.js
pf_step "the opportunity tracker cannot hand Excel a formula or invent a value" node scripts/check-opportunity-tracker.js
# The date bug has shipped four times (qualification engine, deadline check, gap report, CSV export)
# and was found a fifth time in contract-render.js, writing "Sat Nov 21" into a contract's payment
# schedule. Fixing instances one at a time is what produced the fifth, so it is swept every run.
pf_step "no raw date coercion anywhere — dates go through isoDay()" node scripts/check-date-formatting.js
pf_step "a capability cannot activate without evidence, authorization or review" node scripts/check-capability-registry.js
pf_step "the tracker runs end to end on real SAM.gov data" node scripts/prpa-tracker-demo.js
pf_step "the exported CSV validates against an independent parser" node scripts/validate-export-csv.js
pf_step "least-privilege DB roles hold as designed (ENG-003)" node scripts/check-db-role-separation.js
pf_step "open production release blockers are reported" node scripts/check-release-blockers.js
# ── PRPA MVP (ruling 27) ─────────────────────────────────────────────────────
# No path may be declared in two routers: the first mount wins and the second's handlers are dead
# code. src/api/prpa.routes.js was written declaring three paths routes.js already owns.
pf_step "no route path is declared in two routers" node scripts/check-prpa-route-collisions.js
# 43 migrate-*.js scripts were only ever run by hand, so a fresh database was missing 57 tables and
# the app 500'd on its own page load. The migrator must create everything any of them creates.
pf_step "the migrator creates every table a migration script creates" node scripts/check-migration-coverage.js
# ENG-003: boot no longer applies DDL, so the app must start and work as a restricted role.
pf_step "the app starts and works with no superuser and no DDL (ENG-003)" node scripts/check-startup-without-ddl.js
# The product, end to end over HTTP: import, documents, feasibility, deadline, decision, export.
pf_step "PRPA runs end to end over HTTP on real SAM.gov records" node scripts/prpa-e2e-demo.js
# A page that throws on load still photographs; this asserts what rendered.
pf_step "the Federal Contracts page renders real data" node scripts/screenshot-prpa-tracker.js
# Ruling 32 gate 3. Every deployment document says rollback is "redeploy the previous image" because
# the migration is additive. That sentence was written three times and tested nowhere. This boots
# the ACTUAL deployed release against a database the new migrator has migrated.
pf_step "the deployed release still runs on the migrated schema" node scripts/check-previous-release-compat.js
# The first run against the real production dump halted on `outreach`, and the schema was correct: the
# check demanded a constraint that migrate-outreach-partner-scope.js drops on purpose. Behind that sat
# the real defect — that script was not in the chain, so a migrator-built database had no
# outreach.partner_id and the app's own setStatus upsert failed on it (ENG-004).
# This asserts the BEHAVIOUR, not the schema shape: the query copied from src/lib/outreach/index.js,
# run against three real database shapes. A shape assertion is what went stale; this cannot, without
# the application changing with it.
pf_step "the application's own outreach upsert works on every real DB shape" node scripts/check-outreach-unique-repair.js
# The same run reported five columns as "GONE" that had never existed. A backward-compatibility check
# that cannot tell a dropped column from one never created will cry wolf until nobody believes it.
pf_step "dropped and never-created columns are told apart" node --test scripts/readiness-column-classification.test.js
# outreach was one instance of a class: 63 constraints are declared inside CREATE TABLE IF NOT EXISTS
# across 57 tables, and every one of them is skipped on a database where the table already exists.
# Finding them one per production dump means the CEO takes a new 25MB backup for each. The sweep lists
# them all; this proves the sweep can go red, and does not cry wolf on a unique index.
pf_step "the skipped-constraint sweep can go red and does not cry wolf" node scripts/check-inline-constraint-sweep.js
# Validating against production's schema needs a dump only the CEO can take. This reconstructs the
# shape his 2026-11-06 run reported and runs the whole gate-2 harness against it, so a second defect
# is found here rather than by asking for another 25MB backup.
pf_step "the gate-2 harness passes against a production-shaped dump" node scripts/check-production-shape-readiness.js
# Ruling 33 item 2. The dump test's isolation is an ORDERING — DATABASE_URL is overwritten before
# src/lib/db binds its Pool — and an invisible load-bearing ordering is one commit from being wrong.
# This poisons DATABASE_URL, MIGRATION_DATABASE_URL and the PG* vars to point at a live decoy and
# asserts the decoy is untouched afterwards.
pf_step "the dump test cannot write to an inherited DATABASE_URL" node scripts/check-dump-test-isolation.js
# Ruling 33 item 5. Boots the real server against a freshly migrated database and exercises
# authentication, role freshness, product permissions, outreach and integration gating over HTTP.
# It found two defects no schema check could: outreach.channel missing (the route 500'd) and
# migrate-sitenex-stage-clock.js failing its own verification because it never set the DEFAULT its
# own comment promised. Behaviour catches what shape assertions cannot.
pf_step "existing functionality still works on a migrated database" node scripts/check-behavioral-regression.js
# The chain was 47, 48, 49 then 53 steps in two days, and each change left a different subset of eight
# documents quoting the old number. Corrected by hand three times; the hand-correction was the defect.
# RELEASE.md is what the CEO follows at the keyboard, and a migration printing a count he was not
# expecting is where a release stops and a person starts guessing.
pf_step "no document quotes a stale migration step count" node --test scripts/doc-step-counts.test.js

# THE GATE THAT GUARDS THE GATE. .github/workflows/preflight.yml is what makes this script
# mandatory rather than a convention, and it is defeated by one careless character — a `|| true`,
# a `| tee`, a `continue-on-error: true` added to turn a red build green. Ten such mutations were
# driven against this check before it was committed; all ten are caught.
pf_step "the CI gate cannot be quietly disabled" node --test scripts/ci-gate.test.js

# 1,113 emails were lost over eight weeks because every layer did the right local thing and the
# aggregate was silence. sendEmail returns false and does not throw; a caller that drops the
# boolean cannot tell a delivered message from a refused one. Seventeen did.
pf_step "no send drops its result" node --test scripts/email-result-handled.test.js

# ── THE DECISION QUEUE IS A VIEW ────────────────────────────────────────────
#
# It aggregates decisions that sit behind the approval gate, the global email HOLD and three
# capability STOPs. Those guards are on the execution paths; the queue reaches none of them and
# must keep reaching none of them. Named here, rather than left to the suite's own discovery,
# because this is a safety invariant and the verdict list is where somebody looks for those.
pf_step "the decision queue cannot act" env JWT_SECRET=preflight node --test src/api/decisions-routes.test.js src/lib/office/decision-queue.test.js src/lib/office/decision-sources.test.js

# ── NO MODEL CALL GOES UNMETERED ────────────────────────────────────────────
#
# Eight agents each carried their own fetch to api.anthropic.com. Every one was outside the
# `llm.call` kill switch and outside the request timeout, as well as invisible to spend — so this
# is a safety check before it is an accounting one. Named in the verdict list for that reason.
pf_step "no model call escapes the meter" env JWT_SECRET=preflight node --test src/lib/llm-spend.test.js src/lib/spend-report.test.js
# The production dump halted on `could not create unique index "idx_cem_unique"` — the table already
# held duplicate (event_slug, holder_normalized) pairs. A standalone CREATE UNIQUE INDEX on a
# populated table FAILS where an inline constraint would have been silently skipped, and the sweep
# built for the second class reported "nothing missing" on the same run that hit the first. Nine such
# indexes exist on tables holding production rows. review_status and entity_note carry human work, so
# the migration refuses by default and refuses a genuine conflict even when asked.
pf_step "a unique index on duplicated data refuses rather than guessing" node scripts/check-cphi-duplicate-guard.js
# Ruling 35 item 5. The reconciliation is the only destructive path for cphi_exhibitor_matches, so its
# three guarantees are demonstrated rather than claimed: a note on a row that does NOT survive ends up
# on the row that does; a deleted row is rebuilt from the audit table field for field; a second apply
# changes nothing; and a plan whose rows have moved since it was written is refused per group.
pf_step "CPHI reconciliation is auditable, repeatable and recoverable" node scripts/check-cphi-reconcile.js
# On 2026-11-06 three full production dumps sat untracked in the CEO's checkout of this PUBLIC repo
# with no *.gitignore pattern to catch them -- one `git add -A` from publishing the users table and
# its password hashes. Nothing had been committed, so it stayed a near miss, and it was found because
# `git status` was run for an unrelated reason. .gitignore stops only the `git add -A` accident; this
# is the half that holds against `git add -f` and cannot be forgotten.
pf_step "no database dump is sitting in the working tree" node scripts/check-no-database-dumps.js
pf_step "the migration is a pre-deploy step, not part of starting the server" node scripts/check-deploy-ordering.js
pf_step "the production reconciliation gate cannot be talked past" node scripts/check-cphi-production-path.js
pf_step "database TLS verification refuses the wrong certificate" node scripts/check-db-tls-verification.js
pf_step "the migration connects as the migrator, not as DATABASE_URL" node scripts/check-migrate-connection-ordering.js

pf_step "the release posture is still inert where it must be" node scripts/check-release-safety-posture.js

pf_verdict
exit $?
