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
pf_step "test suite" env JWT_SECRET=preflight node --test $(find src scripts -name '*.test.js')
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
# ── THE CLOUD OFFICE EMPLOYEE ───────────────────────────────────────────────
#
# These four were written with the Commercial Manager and then left OUT of this file, which made
# commercial-manager.js's own header untrue: it says "check-commercial-manager-isolation.js fails
# the build if one appears", and a check nothing invokes fails nothing. They ran only when someone
# remembered to run them by hand — the same shape as the `spa-check.js | tail -1` outage, where the
# checker that would have caught it already existed.
#
# The isolation one is the load-bearing claim of the whole design: the employee's require graph
# contains no transport, no model client and no fetch wrapper, so its consequential work CANNOT
# terminate anywhere but a held approval. That is a property of the graph, and this walks it.
pf_step "the Commercial Manager can reach no transport and no model client" node scripts/check-commercial-manager-isolation.js
# Every enforcement call states its cap, and the aggregate clamp cannot be defaulted away. Written
# because `aggregateCeilingUsd(null)` returned 0 — Number(null) is 0 — so a null cap read as "spend
# nothing" while looking like a ceiling.
pf_step "every AI spend path asks for the aggregate ceiling" node scripts/check-budget-ceiling-wiring.js
# And that the aggregate is an AGGREGATE. capFor resolves a cap PER AGENT and "*" is a per-agent
# DEFAULT, so '{"*": 20}' gives eleven agents twenty dollars each while reading exactly like the
# founder's figure — the misreport the directive forbids. Eleven agents are raced against one pool
# on a real server, because two stubbed callers do not contend for a row lock and a stub test would
# pass whether the SQL arbitrates or not. The decisive assertion is the PAIR: the same eleven
# against a large pool must all be granted, or the small-pool result proves nothing.
pf_step "the \$20 is one allowance, not twenty dollars each" node scripts/check-llm-aggregate-budget-db.js
# ── AND THE ONE GUARD THAT WAS NEVER WIRED IN ───────────────────────────────
#
# This check exists for directive 2026-12-09 §2 — "recheck policy validity and applicable limits
# immediately before consequential execution" — and its own header makes the argument: "a function
# that exists and is not called satisfies nothing." It was itself never called. It passes, and has
# negative controls of its own (a COMMENTED-OUT recheck does not satisfy the pairing; naming the
# authorization without calling it is not a caller), so there was no reason for it to sit outside
# the gate other than nobody adding the line.
#
# NOT added alongside it: check-skipped-inline-constraints.js. That one is informational without
# `--against <db-url>` and its real use is scripts/verify-prod-dump.sh against a production dump;
# the meta-check that its sweep can go red IS already here. Its absence is deliberate, not a gap.
pf_step "policy authorization travels with its pre-release recheck" node scripts/check-autonomy-policy-pairing.js
# The eleven Cloud Office tables, applied against a POPULATED database, with every pre-existing
# table's shape and row count compared before and after, then applied a second time for idempotency.
# "Additive" is otherwise a claim about a migration nobody ran against data.
pf_step "the Cloud Office migration is additive and idempotent" node scripts/check-cloud-office-migration-db.js
# The employee's three commercial reads, run against real Postgres with the column types db.js
# actually declares. The units classify 42703 as "absent", so a MISSPELLED COLUMN would not crash a
# shift — it would report `inq_waiting=absent` and the briefing would read as a schema problem
# rather than a typo. Here Postgres is made to emit 42703 and 42P01 for real.
pf_step "the commercial units' SQL runs on real Postgres" node scripts/check-commercial-units-sql.js
pf_step "the demand pipeline's SQL runs on real Postgres" node scripts/check-demand-pipeline-sql.js
# The founder's worklist reads six stores and reports a STATE per category, which is right for a
# database problem and exactly wrong for a typo: a mistyped column returns 42703, the category
# reads `absent`, and the worklist says "quotations: unreadable" indefinitely while the table sits
# there healthy. Three such mistakes went in at once (total_usd for total_price_usd, an updated_at
# that does not exist, `payment_confirmed IS NOT TRUE` against an INTEGER), plus a timestamp
# normalisation that made every age null so nothing could ever be flagged late, plus a reuse call
# made with the wrong signature. All five ran green in unit tests and failed here.
pf_step "the worklist's SQL runs on real Postgres" node scripts/check-worklist-sql.js
pf_step "research prospect ownership isolates, preserves and rolls back" \
  node scripts/check-research-ownership-db.js
# The aggregate expenditure pool, raced. src/lib/llm-budget.test.js has always held the right
# test — "20 concurrent reservations against a $1 cap never exceed it" — gated on
# TRIAGE_TEST_DATABASE_URL, which nothing sets, so it SKIPPED on every run. Run for the first time
# on 2026-12-12 it failed: 112 of 300 reservations deadlocked. The cap itself never broke, so this
# was an availability defect in a safety control, but a skipped test is indistinguishable from a
# passing one and that is why the gate could not see it. This step can.
pf_step "the aggregate expenditure pool holds under concurrency" \
  node scripts/check-budget-pool-concurrency.js
# The reservation itself, against a real ledger, with NO model call and no mocked meteredCall.
# scripts/acceptance-supervised-pilot.js replaces meteredCall with a spy, so everything that
# happens BEFORE the provider — resolving the model, bounding the worst case, reserving it against
# both the agent cap and the aggregate pool — is absent from that run; an assertion of mine there
# once claimed the worst case was consulted and was in fact asserting my own stub. This step also
# pins the hole it found: reserve(-5) used to CREDIT the day back and reopen the ceiling.
pf_step "a budget reservation cannot be credited, and the aggregate pool binds across agents" \
  node scripts/check-budget-reservation-db.js
# TWO KEYS NAME ONE JOB. autonomy.scopesForCron('commercial-discovery-daily') reports workflow
# 'commercial-discovery-daily'; research/discovery-run.js registers and checks
# 'commercial-discovery'. Each layer honoured only its own, and registerScopes published the SHORT
# one — so an operator would place a hold on the name the module uses and reasonably believe it was
# the brake. Survivable only while the cron wrapper also stops the job, which stops being true the
# moment it joins READ_ONLY_CRONS. Both keys are now checked, and this proves both bind.
pf_step "a hold on EITHER name for commercial-discovery stops it" \
  node scripts/check-discovery-stop-keys-db.js
# WHICH TENANT A PERSON MAY SEE. resolveCompanyForReadSession refused outright above one active
# company, stating that no user-to-company mapping existed anywhere — which was STALE:
# office_workforce is that mapping and scope.js already gates on it. The resolver now consults it,
# and this proves it resolves ONLY from explicit recorded membership: no default, no first row, and
# an AMBIGUOUS answer refused as loudly as no answer.
pf_step "two active companies resolve by membership, never by default" \
  node scripts/check-tenant-membership-db.js
# The bootstrap out of that loop: POST /api/workforce is gated by the resolver it would configure,
# so the first membership rows can only be written from outside the request path. This proves the
# script refuses nine ways, plans by default, writes atomically, is idempotent, and revokes.
pf_step "the workforce bootstrap refuses, plans, applies once and revokes" \
  node scripts/check-workforce-seed-db.js
# ── THE COMMERCIAL LIFECYCLE ────────────────────────────────────────────────
# A supplier saying it CAN make something is not a quotation. Two real replies
# (15 Oct, 13 Oct) name a molecule and a pack size and carry no price, currency,
# incoterm or validity, and before this there was nowhere in the schema to put
# those fields and nothing that drew the line.
pf_step "a capability statement is never priced as a quotation" \
  node scripts/acceptance-commercial-lifecycle.js
# The rules are reachable by an operator, and unreachable without a token. Real
# express app, real login route, Bearer on every request, nothing minted.
pf_step "provenance and quote capture are reachable only when authenticated" \
  node scripts/acceptance-commercial-routes.js
# A fresh-database test proves the DDL parses. Production has 50 supplier rows,
# so this builds the OLD shape by hand, fills it, and runs the chain over it:
# nothing is promoted, no legacy price moves, and the seed cannot relabel a row
# it did not write.
pf_step "the additive columns land on populated tables without touching a row" \
  node scripts/check-commercial-upgrade-db.js
# haltState watched agent:autonomy-policy and global. Production holds NEITHER,
# so the readiness surface reported nothing blocking while company:abiozen was
# refusing work — 413 recorded refusals. Enforcement was always right; the
# REPORT was not, and a reporting defect on a kill switch is the one that matters.
pf_step "the readiness surface cannot read clear while a stop is active" \
  node scripts/check-readiness-hold-reporting-db.js
# Abiozen LLC and Adifice Technologies share this engine. The send boundary decided capability,
# workflow, agent, company, recipient and digest — and nothing about the FROM address, so a Linkabl
# workflow could send as sales@abiozen.com. The founder's own mailbox is a permitted Abiozen sender
# and is never an ingestion source, which no address can imply on its own.
pf_step "a product sends only as its own identity, and no agent reads the private inbox" \
  node scripts/check-product-sender-boundary-db.js
# The one pipeline that spends money on every run. It was capped and metered but had no
# checkStopped at all, so `adminOnly` was its only gate and a hold did not reach it.
pf_step "paid discovery is stop-aware before it spends" \
  node scripts/check-prospecting-stop-aware-db.js
# The commissioned external senders declare their product, so the registry binds them. The gate
# check is OPT-IN by parameter and this does NOT claim global enforcement — it asserts that the two
# paths which speak to buyers and suppliers are bound, and --self-test proves the scan can see a
# violation rather than having stopped matching.
pf_step "the commissioned senders are bound to their product" \
  node scripts/check-commissioned-sender-binding.js
pf_step "  and that scan can see a violation" \
  node scripts/check-commissioned-sender-binding.js --self-test
# authorization_withdrawn: the four branches that fire when authorization changes BETWEEN the claim
# and the report. synthetic_only appears in seven existing worker checks; these branches in none.
pf_step "authorization withdrawn mid-lease refuses the report" \
  node scripts/check-worker-synthetic-withdrawal-db.js
# Working the existing prime pool needs no Places call. Linkabl's polarity is inverted, and getting
# it backwards would produce a worklist of precisely the wrong firms.
pf_step "the prime pool selects read-only, with no discovery" \
  node scripts/check-prime-prospect-selection-db.js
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
# ── THE WHOLE PIPELINE, END TO END, AGAINST THE LIVE INDEX ───────────────────
#
# Discovery -> relevance -> eligibility -> attachments -> requirements -> matching -> deadline
# evidence -> bid decision, run against real SAM.gov notices and real attachments. It exits
# non-zero when a stage breaks its own invariants, so it is a check and not a thing somebody
# remembers to look at.
#
# It runs --offline here. The live path reaches an undocumented route and a preflight that fails
# because somebody else's service is down is a preflight people learn to ignore; the live run is
# `node scripts/federal-pipeline-demo.js`, deliberately a separate decision.
pf_step "the federal pipeline reaches a reasoned verdict and cannot open the human gate" node scripts/federal-pipeline-demo.js --offline
# Production runs opportunity-schema v4 and this release is v5. Every other schema harness applies
# the DDL to an EMPTY database — the one state production will never be in — so none of them
# exercised the upgrade. Skips with exit 0 where no Postgres is configured, and SAYS it skipped.
pf_step "the schema upgrade over a populated previous version is additive and reversible" node scripts/check-opportunity-schema-upgrade.js
# v6: who owns a bid task and by when, and the rule that missing evidence must stay missing. Starts
# its own disposable cluster, so unlike the step above it cannot silently skip: it exits with the
# not-executed code rather than 0 when no server binaries are found.
pf_step "assignments and verification tasks hold in Postgres, every guard load-bearing" node scripts/check-opportunity-assignments-db.js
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
# A daily ceiling enforced by SUMming rows cannot be enforced at all: two harvests read the same
# total, both find room, both proceed. Only real Postgres shows the row lock arbitrating — a stub
# test of the same function passes against the broken version, so this has to be a cluster check.
pf_step "the daily call ceiling holds across concurrent harvests" node scripts/check-call-budget-concurrency.js
# A run that fetched 191 notices reported records_seen=0 for as long as this path has existed, and
# the figure was confidently wrong rather than absent. Closing an abandoned run is easy; doing it
# without discarding calls_made, the row, or the watermark rule is the part worth a check.
pf_step "a run records what it saw, and an abandoned run closes without losing accounting" node scripts/check-stale-sync-recovery-db.js
# Every other federal check proves the engine REFUSES. A constraint written a shade too wide
# refuses the legitimate case just as firmly, and a suite made only of refusal tests passes while
# the product cannot do its job. This is the only one that proves it ever says yes.
pf_step "the engine APPROVES a real package and still refuses a fixture one" node scripts/check-approval-positive-path-db.js
# ENG-003: boot no longer applies DDL, so the app must start and work as a restricted role.
pf_step "the app starts and works with no superuser and no DDL (ENG-003)" node scripts/check-startup-without-ddl.js
# The boot readiness list is only ever as good as its enumeration — twice now a migrated table was
# missing from it and /health called that database ready. A new office table must now be a decision.
pf_step "boot readiness names every office table it was given, or says why not" node scripts/check-schema-ready-enumeration.js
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

# ── A COMMAND THAT LANDS IN THE WRONG CONTAINER ─────────────────────────────
#
# `--service` is not optional: the CLI's linked service here is POSTGRES, so a bare `railway ssh`
# opens a shell in the DATABASE container, where there is no `node` and no `/app`. The error reads
# as a broken deploy and is nothing of the kind; it cost a round of debugging on 2026-11-10.
#
# That trap was written down in EIGHT documents as prose, and was still present in 254
# copy-pasteable commands across 152 files on 2026-12-14 — including RELEASE.md's own migration
# step and three commands in the credential-rotation procedure. A warning next to a wrong command
# loses to the command, because the command is what gets pasted. So it is a check now.
#
# It flags STEPS, not sentences: the two places that record the 2026-11-06 incident in prose stay
# unflagged, because a checker that trades an incident record for a green tick is worse than none.
pf_step "every railway-ssh command names its service and uses an absolute path" \
  node scripts/check-railway-ssh-commands.js

# ── THE MOST DANGEROUS CODE IN THE REPO, IN ITS OWN WORDS ───────────────────
#
# CLAUDE.md calls the cleanup in the live verification scripts "the most dangerous code in the repo,
# because it is the part nobody reads." They run against PRODUCTION.
#
# On 2026-09-30 verify-outreach-ui-live.js cleaned up with
# `DELETE FROM sitenex_deals WHERE created_at > NOW() - INTERVAL '10 minutes'` — which deletes a deal
# somebody just closed. Nothing was lost only because no real deals existed yet, and it silently
# swept a leak in a sibling script, so one bug hid the other.
#
# Every script currently OBEYS the rule that came out of that. This makes obedience checkable rather
# than habitual: a DELETE must be scoped by an explicit identifier, and a time window or pattern may
# narrow it but never select on its own. It deliberately does not claim the id was one the script
# created — that is not decidable from the text, and claiming it would be a guard that reads as
# protection and delivers nothing.
pf_step "no production-reaching verification can delete a row it did not name" \
  node scripts/check-verification-cleanup-safety.js
pf_step "the migration runs in the release path, not on deploy and not at startup" node scripts/check-deploy-ordering.js
pf_step "the production reconciliation gate cannot be talked past" node scripts/check-cphi-production-path.js
pf_step "database TLS verification refuses the wrong certificate" node scripts/check-db-tls-verification.js
pf_step "the migration connects as the migrator, not as DATABASE_URL" node scripts/check-migrate-connection-ordering.js

# ── THE RELEASE CONTROLS, NOW MANDATORY RATHER THAN OPTIONAL ──────────────────
#
# Owner directive 2026-12-04 item 2: *"Authorize integration of the ledger gate suite, independent
# clearance verification and migration delta checks into the mandatory release workflow and
# appropriate CI checks. Execution time is not a reason to leave critical security and release
# controls optional."*
#
# These three were written and run by hand, which is the same as not having them: a control that is
# only exercised when somebody remembers it is a control whose absence nothing reports. They belong
# here specifically because scripts/release.sh step 1 runs this script and refuses on any exit
# other than 0 — so preflight is the single place that makes them mandatory for a release without
# adding a second gate that could drift from this one.
#
# Exit status is preserved by pf_step, which captures $? directly from the command with no pipe
# between them, and by the three-verdict aggregator in scripts/lib/verdict.sh: exit 3 is INCOMPLETE,
# not a pass. scripts/preflight-verdict.test.js drives that aggregator with synthetic codes.
#
# The clearance verification (scripts/check-release-cleared.js) is deliberately NOT here: it asks a
# live database whether a specific commit was cleared, so it belongs where the commit and the
# database exist — release.sh step 3, which already runs it as its own command.

# The whole release sequence, driven against a fake `railway` on PATH that records its arguments, in
# a throwaway git repository. 19 cases, each asserting a REFUSAL: a bad sha, a wrong HEAD, a dirty
# tree, preflight exiting 1 and exiting 3, a failed migration, an uncleared ledger, an UNREADABLE
# ledger, and the two steps after the deploy refusing rather than printing RELEASED. The positive
# control runs FIRST, because a suite where every case expects a refusal passes completely if the
# script is simply broken. It also asserts the deploy's ARGUMENTS, which is how the missing
# `--commit` was found: `railway redeploy` without it redeploys the LATEST image, so every gate
# could pass for the commit the operator verified and a different artifact could ship.
pf_step "the release sequence refuses at every gate, and deploys the exact commit" node scripts/check-release-sequence-gating.js

# The application must not be able to reach the migrator's credential. Scans src/ and server.js
# with comments stripped, asserts src/lib/db.js builds its pool from DATABASE_URL, asserts
# the Railway configuration (.railway/railway.ts, or a railway.json if one returns) declares no
# privileged pre-deploy, and PLANTS a violation in a copy of the tree —
# because a clean sweep and a broken sweep look identical from the outside. It states in its own
# output the half it cannot prove: whether the variable is PRESENT in the application service's
# environment is a Railway placement fact, not a repository fact, and remains an owner action.
pf_step "the application cannot reach the migrator credential from code" node scripts/check-migration-credential-isolation.js

# Item 1's premise, measured rather than read. Builds a database holding production's NARROW
# constraint with representative rows, runs the chain, and checks the widening — with the negative
# control that makes the result mean something, since an INSERT succeeding afterwards is equally
# true of a CHECK that was dropped rather than widened. Also: data preserved, idempotent on a third
# run, invalid values still rejected. Exits 3 without a Postgres rather than passing quietly.
pf_step "the migration chain widens the inquiry constraint, and did not drop it" node scripts/check-inquiry-constraint-in-chain.js

# Owner directive 2026-12-04 item 4: "Demonstrate the exact failed-startup scenario introduced by
# the protected ledger and confirm the existing compatible application remains operational."
#
# Boots the REAL server.js seven times against a disposable cluster, once per ledger state, and
# watches two things at once: whether the process exited, and whether /health was ever answered.
# The second is why this is not a unit test — src/lib/schema-ready.test.js already proves the
# predicate decides correctly, which is a different claim from "the process does not serve".
#
# It found a real defect on its first honest run. The gate was installed as a fire-and-forget call,
# so app.listen() ran while the ledger query was still in flight: /health answered 200 at 681ms and
# the gate killed the process at 723ms — a 42ms window in which a build whose migration never ran
# served traffic, over a unix socket, wider on Railway where the query crosses a network, and
# reopened by every ON_FAILURE restart. server.js now awaits the gate before binding, and CASE B
# asserts /health is never answered.
pf_step "an uncleared release never serves, and a cleared one stays up" node scripts/check-release-boot-gate-db.js

pf_step "the release posture is still inert where it must be" node scripts/check-release-safety-posture.js
# Founder Directive 001 §2. Drives the real server against a migrated database in shadow AND enforce mode
# with fixture accounts: nobody reaches a product they do not hold, EstateNex is closed to everyone not
# granted it in BOTH modes, and enforce only ever refuses callers who lack the product. Exits 3 without
# a Postgres server rather than passing quietly.
pf_step "products stay isolated in shadow and enforce mode" node scripts/check-product-isolation-db.js
# Founder Directive 001 §6. Attacks every rule the EstateNex schema claims to enforce, on a real migrated
# server, each in its own savepoint with its SQLSTATE checked; then idempotency, seed preservation and an
# acknowledged rollback that must leave every non-EstateNex table untouched.
pf_step "the EstateNex schema enforces what it claims" node scripts/check-estatenex-schema-db.js
# Founder Directive 002 §11. The real import and connector code on a migrated database, synthetic data and
# fake HTTP only: no duplicate properties on repeated ingestion, history when an auction moves, is cancelled
# or disappears, connectors refused until authorised, the four parcel-match outcomes, AI claims never
# becoming properties.
pf_step "EstateNex ingestion is idempotent and keeps history" node scripts/check-estatenex-ingest-db.js
# Founder Directive 004. Contacts need provenance, a verified owner needs a deed, outbound contact is refused
# unless the deal is at Outreach Approved or later with every gate open, opt-outs suppress permanently,
# Outreach Approved needs a passing compliance review (with counsel's reference on any foreclosure signal),
# and Illinois lease-back / repurchase structures are refused.
pf_step "EstateNex early acquisition rules hold in the database" node scripts/check-estatenex-acquisition-db.js
# Founder Directive 005 §8. Contact access is a named, scoped, compliance-approved, expiring grant that can only
# be revoked (never widened, extended or deleted), and every contact access is logged append-only.
pf_step "EstateNex delegated contact access is scoped, approved, revocable and logged" node scripts/check-estatenex-pilot-db.js
pf_step "EstateNex ownership is verified only from reviewed documents; reviews and weights hold" node scripts/check-estatenex-readiness-db.js
pf_step "EstateNex associate: six scoped writes, no admin, no other company, revocable, audited" node scripts/check-estatenex-associate-db.js
pf_step "EstateNex search: price, beds, baths and home type filters return exactly what they should" node scripts/check-estatenex-search-db.js
# Product Completion Directive (14 Dec 2026): the acquisition lifecycle end to end through the API — underwriting,
# deal stages, founder approvals, evidence-backed milestones, closing and the holding — and every refusal on the way.
pf_step "EstateNex acquisition lifecycle: discovery to closing, with every refusal" node scripts/check-estatenex-lifecycle-db.js
# Parsing is not rendering: every EstateNex screen in a real browser, as administrator, associate and founder.
pf_step "EstateNex screens render and their controls work, by role" node scripts/check-estatenex-pages-render-db.js
# Final End-to-End Development Authorization (14 Dec 2026): acquisition → renovation → resale → actual profit, the judicial-sale
# route, research review, partners, the ledger and every refusal on the way.
pf_step "EstateNex operations: renovation, ledger, resale, judicial sale and profit reconciliation" node scripts/check-estatenex-operations-db.js
# Founder P0 (30 Dec 2026): discovery is not enrichment; only fresh, credible work is active; nothing parked is deleted.
pf_step "EstateNex discovery: per-source status, fresh-import tasks, honest active queue, revalidation" node scripts/check-estatenex-discovery-db.js
# Founder directive 31 Dec 2026: a verified inquiry reaches the PlayNexa One approval queue as a draft; approval sends nothing.
pf_step "EstateNex handoff: verified inquiry to an approval-gated draft, idempotent, nothing sent" node scripts/check-estatenex-handoff-db.js

# ── FOUR GATES THAT PASSED BY HAND AND RAN IN NOTHING ────────────────────────
#
# Owner directive 2026-12-05 item 2. Each of the four below was written, tested, and left wired into
# no automation: they passed whenever somebody remembered to type them, which is not a gate. Found
# while VERIFYING the claim "three gates run in no CI" rather than repeating it — there were four,
# and the fourth is the one carrying the lifecycle's own acceptance floor. A checker nothing runs is
# the same defect as a checker that cannot fail: a correct signal with no consumer.
#
# They go LAST, after the suite and every DB check, because three of them boot a server or apply a
# migration chain and are the slowest things here. A failure in any one still fails the whole gate.

pf_step "the release clearance gate cannot be talked past" \
  node scripts/with-app-server.js --db-only node scripts/check-release-gate.js

# verify-release-delta-on-restore.js is deliberately NOT here, and I had it wrong.
#
# I listed it as a gate that "ran in nothing" and wired it in. It then exited 3 — NOT EXECUTED —
# because it needs a dump of the database being released TO, and there is none on a build machine.
# release.sh:144 already says why, in writing: "The delta rehearsal cannot live there: it needs a
# dump of the database being released to, and preflight has to pass on a laptop with no production
# data on it. So it lives here, and for PRODUCTION it is required rather than suggested."
#
# It was never unwired. It runs in the RELEASE path, where a dump exists and where release.sh dies
# if it exits non-zero. Leaving it in preflight would make the gate permanently unable to reach
# exit 0 — a check that can never pass is worse than one nothing runs, because it trains people to
# ignore the verdict.

# ⚠️ This step's assertion was INVERTED on 2026-12-05, not removed. It read "the SAM pause removes
# exactly one schedule", which encoded an OPT-IN pause as the desired property — and owner directive
# item 7 requires the opposite: "preserve the harvest pause until activation is authorized". It now
# boots three times (nothing set / activated / activated+paused) and keeps the thing it was always
# for: a change to one schedule moves EXACTLY one schedule. It caught my own server.js change on the
# first gate run after that change, which is the guard working.
pf_step "the SAM harvest schedules only on explicit activation, and moves exactly one cron" \
  node scripts/with-app-server.js --db-only node scripts/check-sam-pause-guard.js

# An approval is bound to the commercial terms it approved, and that is enforced by two CHECK
# constraints — so this runs them against a REAL Postgres. The first version of one of them read
# correctly and was wrong: `NULL = 'aaa'` evaluates to NULL, a CHECK only fails on FALSE, so a
# proposal could be approved with commercial terms and no binding recorded. Nothing short of
# running it said so.
#
# It also proves the migration survives a PRE-EXISTING APPROVED ROW — the shape of every proposal
# approved before 2026-12-05, and the way this change could have passed on an empty database and
# broken production on contact.
pf_step "an approval is bound to the commercial terms it approved, at the database" \
  node scripts/with-app-server.js --db-only node scripts/check-commercial-terms-binding-db.js

# A DEMO'S NUMBERS MUST NOT REACH A SUPPLIER.
#
# `federal-lifecycle-demo.js` used "4 x 265mL / 2 x 50mL" as a synthetic fixture. The real
# solicitation schedule says 32 Each and 250 Each. The demo's figures were copied into a letter
# addressed to a manufacturer, carried forward into a second package, and survived TWO reviews —
# because a number in a sentence looks the same whatever its provenance. The owner caught them.
#
# So this compares the blockquoted LETTER BODIES against the captured solicitation text, and reports
# a failure to verify rather than a pass when there is no captured text to compare against.
#
# ⚠️ Its first version had a FALSE NEGATIVE that its own negative control caught: an exemption for
# documents explaining the error also exempted the corrected letter's live quantities, so restoring
# "4" left the check green. The exemption is gone; only letter bodies are read.
pf_step "no demo figure or unverified quantity appears in a supplier letter" \
  node scripts/check-no-demo-figures.js

# The authorized signatory is company-scoped, and every refusal the policy names is EXERCISED.
# Owner policy 2026-12-05 (Option B): governed RFQs resolve the explicitly authorized company
# principal, never a procurement employee and never a generic super_admin.
#
# Against a real Postgres because three of the properties are DATABASE properties a fake `query`
# cannot express: one active authorization per company (a partial unique index), a signature address
# outside the declared domain (a CHECK), and a revocation that keeps its history (a CHECK on the
# pair). And because a CHECK whose predicate evaluates to NULL passes — the defect that got through
# on the commercial-terms binding, which only running it exposed.
pf_step "the authorized signatory is company-scoped and every refusal is exercised" \
  node scripts/with-app-server.js --db-only node scripts/check-signatory-isolation-db.js

# EVERY `users` COLUMN THE API SELECTS MUST EXIST ON THE TABLE THE CHAIN BUILDS.
#
# Found by capturing operational evidence, not by a test: GET /api/users returned
#   500 {"error":"column u.invited_products does not exist"}
# against a database built from empty. The column is read at routes.js:401 and written by the
# invite path, and no DDL anywhere in src/lib/ created it — production had it because somebody
# added it by hand, and this repo has no numbered migration scheme to notice.
#
# So production worked and every NEW environment was broken, which makes it a blocker for staging
# commissioning specifically: staging is the one place a database gets built from empty.
#
# This asserts the whole set rather than the one column that happened to 500, because a column the
# application reads and the schema never creates is a class, not an incident. It reads the built
# schema from information_schema — a parse of the DDL would agree with the DDL by construction.
pf_step "every users column the API selects is created by the migration chain" \
  node scripts/with-app-server.js --db-only node scripts/check-users-column-drift-db.js

# IS EACH CAPABILITY WIRED, OR DOES IT MERELY EXIST?
#
# Twice in two days a module was found that was correct, tested, and called by nothing in the
# product: `office/requirement-extraction.js`, whose only non-test caller was a demo script while
# the board reported "no quantities stated in the notice" with the quantities on screen above it;
# and `connectors/source-state.js`, written and honestly labelled unwired.
#
# A prose audit finds those by accident. This finds them on purpose, and keeps finding them — a
# capability that becomes orphaned again fails the build rather than waiting to be noticed in a
# screenshot.
pf_step "every essential capability has a real application caller, not a demo one" \
  node scripts/check-integration-inventory.js

# ── THE CONNECTED CHAIN, THROUGH THE REAL APPLICATION ────────────────────────
#
# The inventory above proves each capability HAS A CALLER. That is not the same claim as "stage N's
# output reaches stage N+1", and the difference is the defect class this project keeps finding — a
# measurement standing in for the property. acceptance-e2e.js covers discovery through the
# dashboard and then kills the server; everything from supplier quotation onward had never run
# over HTTP at all.
#
# This drives all fifteen stages against a real server on a real database with two REAL sam.gov
# solicitations, and asserts the handoff at each boundary. It also carries a genuine 8(a)
# sole-source notice that must be refused, so the chain is proven to stop as well as to run.
pf_step "the federal chain connects end to end through the real application" \
  node scripts/acceptance-federal-chain.js

# ── CLOUD OFFICE OPERATIONAL ACCEPTANCE ──────────────────────────────────────
#
# Founder directive 2026-12-12 §6: "Do not report written acceptance tests as executed acceptance
# tests." Registering it here is what keeps it EXECUTED rather than merely present — and on its
# first run it found a defect nothing else could: the mandate route sent a NUMBER as an objective
# priority while the column accepts 'P0'-'P3', so creating an objective through the application was
# impossible. Every unit test passed, because scope.createObjective is stubbed in them.
#
# The provider is scripts/lib/capture-transport.js, preloaded with -r into the spawned server, and
# every prohibited step is paired with a reading of that capture log: the count must be unchanged
# across the refusal. A route returning 409 proves the route refused; the log is what proves
# nothing was sent.
pf_step "the Cloud Office refuses every prohibited send at the real boundary" \
  node scripts/acceptance-cloud-office.js

# Making research_outreach.study_id nullable silently destroys the deduplication it appears to
# preserve: Postgres treats NULLs as DISTINCT in a unique index, so UNIQUE (study_id, contact_id)
# constrains nothing once study_id may be NULL. Source review cannot see that — the constraint is
# still listed and still checked. Only an insert proves it, so this runs the real migration on a
# real cluster, tries the duplicate, and inverts the assertion with the index dropped.
pf_step "non-study drafts persist, deduplicate, and the clinical-study path is untouched" \
  node scripts/check-non-study-outreach-db.js

# Idempotency cannot be asserted from source. An upsert LOOKS idempotent; whether it is depends on
# whether a unique constraint actually covers the rows written — and for the drafts that is a
# PARTIAL index, because the table's own UNIQUE (study_id, contact_id) stops constraining anything
# once study_id may be NULL. So the real import runs twice on a real database and the row counts are
# compared. It also proves the import refuses a hand-built company context BEFORE writing anything:
# the first version wrote one organisation and one contact before the kernel's own guard fired.
pf_step "the first-20 import persists, is idempotent, invents no study and sends nothing" \
  node scripts/check-first20-import-db.js

# ── THE WHOLE LIFECYCLE, ONE THREAD, REAL POSTGRES ──────────────────────────
#
# The founder's master directive says: "Do not declare the end-to-end system complete while any
# required stage remains disconnected." commercial-lifecycle.js declared twelve stages and four of
# them unbacked IN ITS OWN WORDS, so the claim was checkable and it failed. Three records were built
# and the fourth turned out to exist already.
#
# This runs the stages that used to be refused against a real database: an invoice whose total must
# reconcile, a payment that must carry an amount and a method, an invoice that becomes paid ONLY
# when its payments reach the total because the status is DERIVED, a shipment that cannot be marked
# shipped without a date, collections that reads arrears, revenue that counts money COLLECTED rather
# than orders entered, and one thread followed order -> invoice -> payment -> fulfillment ->
# retention.
#
# The most valuable assertions in it are the refusals. `orders.payment_confirmed` is a boolean
# somebody writes; a paid flag with no money behind it is the exact defect this work removes, so
# every constraint that stops one is asserted rather than assumed.
pf_step "every lifecycle stage has a record, money is cents, and paid is derived from payments" \
  node scripts/check-commercial-lifecycle-e2e-db.js

# ── A REDELIVERED PAYMENT WEBHOOK MUST NOT DOUBLE A RECEIVABLE ──────────────
#
# markPaymentReceived is documented as "safe to call more than once (Stripe may deliver a webhook
# multiple times)". Before commercial-chain.js it recorded a customer's payment as a BOOLEAN plus
# the sentence "advance $12,500 paid" in a notes column, and told the buyer a balance was due that
# nothing in the system knew existed.
#
# Now it raises an invoice and records a payment — so the redelivery property is load-bearing. A
# second invoice doubles the receivable; a second payment over-settles it, over-reports revenue and
# chases a customer for money they already paid. The guard is a partial unique index, because a
# check-before-insert is a prediction.
pf_step "a confirmed order raises one invoice and one payment however often the webhook arrives" \
  node scripts/check-commercial-chain-db.js
pf_step "a storefront enquiry arrives exactly once" node scripts/check-inquiry-external-ref-db.js
pf_step "a quotation is released only if its live terms still match what was approved" node scripts/check-quote-release-recheck-db.js

# ── THE COMMERCIAL DISCOVERY WORKER ─────────────────────────────────────────
#
# Every claim worth making about this worker is a claim about what it does NOT do, and this
# repository has already shipped one harvest whose refusal read correctly in source and was caught
# and ignored at runtime — five unattended SAM.gov runs, zero accounting rows, one log line per run
# saying "sync record: NOT OPENED". So the checker's fetcher is instrumented, and every refusal is
# asserted together with a page counter that must still be zero: "it refused" and "it refused and
# then read the internet anyway" are otherwise indistinguishable.
#
# It also pins the honesty boundary — a regex match on a public page must not become an
# organisation, a contact or an owned prospect — and the accounting the federal failure lacked.
pf_step "discovery is metered, bounded to one hop, files for review only, and reads nothing when it cannot be recorded" \
  node scripts/check-discovery-run-db.js

# ── THE DISCOVERY WORKER REACHES PAGES, NEVER PEOPLE ────────────────────────
#
# cron-alerts.js DISCOVERY_JOBS lists the jobs that claim they cannot reach anyone, and its own rule
# is that adding a name there "is a claim that the job cannot reach anyone, and is reviewable as
# one". This makes the claim CHECKABLE for the discovery worker across its transitive require graph,
# the standard check-commercial-manager-isolation.js already set.
#
# Its forbidden list is that one MINUS the HTTP rules, and the difference is the point: this worker
# is an HTTP client by design, so borrowing the stricter checker would have meant either a false pass
# or deleting the fetch rule for everybody. The claim it proves is narrower and true — no mailer, no
# SES, no Resend, no Twilio, no WhatsApp, no email gate, no model client.
pf_step "the discovery worker cannot reach a person — no transport, no model client, 11 files walked" \
  node scripts/check-discovery-isolation.js

# One approved signature across the renderer, the authorization row and the one-pager. The
# one-pager's title was changed to "Director" on 12 Oct 2026 and the renderer went on signing
# "Chief Executive Officer" for nearly two months — two independently typed strings in one email,
# with nothing comparing them. This compares the DATABASE ROW the renderer reads against the
# one-pager, so a check that passes means the artifacts actually agree.
pf_step "one approved signature across the renderer, the authorization row and the one-pager" \
  node scripts/with-app-server.js --db-only node scripts/check-signature-consistency.js

# The seed is what the owner runs against PRODUCTION to authorize the principal, and two of its
# promises are owner instructions rather than conveniences: it never creates or activates a user to
# make itself succeed ("do not modify any live employee records"), and it detects a case-variant
# duplicate of the principal and refuses rather than authorizing the row nobody is watching.
# Superseding deactivates with a revocation record; nothing is deleted.
pf_step "the authorization seed refuses rather than creating an employee record, and keeps history" \
  node scripts/with-app-server.js --db-only node scripts/check-signatory-seed-db.js

# The duplicate-employee inventory REPORTS and WRITES NOTHING. Owner directive 2026-12-05 item 4
# asks for a read-only inventory of two records so the surviving identity can be chosen, and this
# is the script that will be run against the production database by hand.
#
# Running it found two defects that reading it could not. It queried `users.last_login_at`, a column
# that does not exist (db.js adds `last_login`), so the first row threw. And the fixture could not
# even be built: `users_email_key` is a CASE-SENSITIVE unique index, so two rows can never share a
# byte-identical address — a duplicate is necessarily a case or whitespace variant, which is why the
# detector groups by `lower(email)` and why a `WHERE email = '…'` lookup would miss it.
#
# "Read-only" is MEASURED here, not inferred from the absence of --apply: both rows are snapshotted
# before and after and compared.
pf_step "the duplicate-employee inventory reports roles, activity and assignments, and writes nothing" \
  node scripts/with-app-server.js --db-only node scripts/check-duplicate-inventory-db.js

pf_step "the federal lifecycle reaches approval readiness and stops, with every named control exercised" \
  node scripts/with-app-server.js node scripts/federal-lifecycle-demo.js

# Owner directive 2026-12-05 item 6: "Do not treat a temporary write-role user as proof of tenant
# isolation." Creating one restricted user and watching a page render proves that ONE identity can
# read ONE thing; it says nothing about whether a DIFFERENT identity is refused, which is the
# property. So every assertion in here is a refusal or a transition, made with a real token against
# a listening server.
#
# Cross-company refusal is NOT re-proved there — check-office-isolation-db.js already does it
# properly, by removing each mechanism, showing the leak, and restoring it by content hash. This
# covers what nothing covered: revocation biting per request, the role being read from the database
# rather than the JWT (asserted in BOTH directions, because a route that refuses everyone looks
# identical to one that enforces roles), and session expiry.
pf_step "revocation bites per request, and permissions come from the database not the token" \
  node scripts/with-app-server.js node scripts/check-auth-boundary-db.js

# The repository-artifact check. On 2026-12-05 a node_modules SYMLINK pointing at a build-host path
# was committed to a release candidate and ALL 121 checks passed over it — on the machine that built
# it, the target resolved. Every other gate here asks whether the CODE is correct; none asked what
# the repository CONTAINS. It reads the git INDEX, not the working tree, because the original defect
# survived its own fix in exactly that gap: the symlink was replaced on disk while the index held it.
pf_step "the tracked tree holds nothing vendored, machine-specific or credential-shaped" node scripts/check-repo-artifacts.js

# …and the checker is itself checked. A validator nobody has watched fail is an assumption.
pf_step "the artifact checker refuses every violation it claims to" node scripts/check-repo-artifacts.js --self-test

# ── THE iMac EXECUTION NODE (M7, ported onto this release 2026-12-16) ───────
#
# Each of these brings its OWN disposable Postgres cluster — none reads DATABASE_URL, and none
# touches staging or production. They exit 3 (NOT EXECUTED) where no Postgres binary is available,
# so the aggregator reports INCOMPLETE rather than a pass on a machine that proved nothing.
#
# macOS is SYNTAX-VERIFIED ONLY here. This container is Linux: launchctl, security and the Keychain
# do not exist, and keychain.js refuses off-darwin rather than offering a file fallback — precisely
# so these checks cannot pass through a code path that then exists on the iMac.

# M7.1. The unit tests drive a fake database, which is right for the ORDER of the checks and wrong
# for everything Postgres arbitrates: the nonce's uniqueness and the enrollment token's single use.
# Both are proven three ways — sequentially, concurrently, and by CONTROL, where the constraint is
# DROPPED and the test re-run, so a guarantee that survives the removal of its own mechanism is
# reported as a FAILURE rather than a pass.
pf_step "a worker identity cannot be replayed, reused or revived" node scripts/check-worker-identity-db.js

# M7.2. A lease is an agent_runs row, so its arbiter is a partial unique index rather than code.
# Twelve concurrent claims produce one winner; a result is counted once; revoking a worker closes
# the lease it HOLDS; and an expired lease leaves the task NEEDS_RESOLUTION, never PENDING — expiry
# means the outcome is UNKNOWN, not that the work did not happen. The expiry case runs the REAL
# reaper from office/recovery.js rather than setting ABANDONED by hand.
pf_step "one worker lease per task, and an expired lease is not a reset" node scripts/check-worker-leasing-db.js

# M7.3. The API over a real socket: that the signature the worker computes is the one the server
# checks (express reports the path as originalUrl, and a mismatch fails every request as
# bad_signature); that a nonce COMMITS even when the operation it authenticated rolls back, which is
# the whole argument for authenticating outside the transaction; and that every refusal leaves an
# audit row — an audit sink that can only record successes is silent about every attack. It also
# asserts the API CANNOT be mounted by accident: the module exports a factory rather than a router,
# the factory refuses unless WORKER_API_ENABLED is exactly 'true', and server.js does not mention
# the file. THAT LAST ASSERTION IS LOAD-BEARING FOR THIS RELEASE: mounting the worker API inside
# server.js fails this step by design. The worker API belongs to its own service.
pf_step "the worker API refuses, cancels, audits, and cannot be mounted by accident" node scripts/check-worker-api-db.js

# The worker RUNS: a real WorkerClient over a real socket against the real API. It enrols, executes
# synthetic.echo, is cancelled mid-execution, STOPped mid-execution, revoked mid-execution, and in
# every one of those reports NOTHING rather than guessing an outcome. Two sections carry controls,
# because "aborted and reported nothing" and "found nothing to do" are both satisfied by a worker
# that does nothing at all.
pf_step "a real worker executes, is cancellable mid-flight, and never re-executes" node scripts/check-worker-runtime-db.js

# Decision 4 (2026-11-25). A worker's execution capabilities are SERVER-AUTHORIZED: they travel on
# an operator-issued enrollment token, the enrollment path has no parameter a worker could use to
# declare its own, and no module updates the column afterwards — with a planted-write control so
# that last verdict is not vacuous.
pf_step "a worker cannot declare its own capabilities" node scripts/check-worker-capability-authority-db.js

# The worker PROCESS, started as a container starts it, with its credential from the environment.
# The runtime check above injects the secret into the client library and never runs run.js, which is
# where the Linux blocker lived unseen. Its §6 is also the only step that exercises a
# `capability:worker.execute` STOP end to end — it failed on this branch until that capability was
# registered in the kill switch's vocabulary, which is exactly the failure it exists to catch.
pf_step "the worker process runs in a container and is governed there" node scripts/check-cloud-worker-process-db.js

# Found on the FIRST run of `workerctl doctor` on real hardware: with no plist present, PlistBuddy
# writes "File Doesn't Exist, Will Create: …" to STDOUT and exits 0, and that sentence was captured
# as both the API base URL and the worker id. Nothing crashed; the diagnostic reported
# baseUrlConfigured: true for a URL that was an error message. This drives plist_value directly with
# a stubbed PlistBuddy, so it verifies the shell logic rather than inspecting it.
pf_step "workerctl doctor cannot report a tool's chatter as a configured value" node scripts/check-workerctl-doctor.js

# NOT HERE, DELIBERATELY: scripts/check-worker-availability.js. It reads DATABASE_URL and refuses
# (exit 2) without one — it is an operational liveness probe against a real environment, not a gate
# on the code, and wiring it here would make the gate depend on a worker being switched on.

pf_verdict
exit $?
