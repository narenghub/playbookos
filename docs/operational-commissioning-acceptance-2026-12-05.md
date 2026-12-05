# Operational commissioning — consolidated acceptance report

**2026-12-05.** Covers the ten authorized items. One report, as directed.
**Candidate:** `0aa8f6124700bf74128afd4b167d8768fd2dfa4e` · **preflight 117/117, 0 failed, 0 did
not execute, exit 0** · **deployed to staging and verified.**
**Production:** `c8b2663e…` — it **moved during this session** (see §3). I never pushed to main.

---

## Status of the ten items

| # | Item | Status |
|---|---|---|
| 1 | Authenticated staging validation | **BLOCKED on access** — exact owner step in §9. Everything reachable without a credential is done |
| 2 | Release ledger · ENG-003 · credentials · backup/recovery · audit privilege | **ENG-003 already done** · **audit privilege DONE today** · **restore procedure VERIFIED** · ledger and credentials need decisions in §9 |
| 3 | Reconcile production and parallel workstreams | **DONE — and the RC is not a mechanical merge.** 8 conflicts, 131 files. See §3 |
| 4 | Raj/Uraj reconciliation without losing history | **DONE and proven.** A delete was the wrong answer; see §4 |
| 5 | Production release and recovery procedure | **DONE — both of your corrections were right.** See §5 |
| 6 | Did 38→37 remove an acceptance requirement? | **YES — two, one a security control. Restored, and the count is now itself asserted.** See §6 |
| 7 | RFQs with verified routes; can ABIOZEN distribute INTEK? | **DONE — and the answer changes the bid.** See §7 |
| 8 | Metered discovery | **Control verified unbypassable.** A live pass needs the production run envelope; see §8 |
| 9 | One owner-action checklist | §9 |
| 10 | Operational launch plan | §10 |

---

## 6 · The assertion count — you were right, and it was worse than one check

Diffing the two runs' assertion labels rather than reasoning about them:

| | |
|---|---|
| **LOST** | *"the audit trail refuses deletion — append-only holds, proven not assumed"* |
| **LOST** | *"N genuine solicitation row(s) RETAINED with their audit trail"* |
| kept | three replacements that were strictly stronger |

Both had the same cause: `if (created.opportunities.length)`. On a **repeat** run the importer is
idempotent and the append-only trail has already retained the notices, so nothing is inserted, the
guard is false, and **the append-only proof did not execute at all.** Nothing failed. The only
evidence that a security control had stopped being verified was a number falling by one — caught by
you reading the number, which is not a control either.

**Fixed:** retention and the append-only proof are keyed on the **notices under test**, not on what
a run happened to insert — append-only is a property of the *table*. If there is nothing to prove it
against, that is now a **precondition failure**, never a silent skip. And `ACCEPTANCE_FLOOR = 38`
means a run where nothing failed but fewer than 38 checks ran **fails**, saying: *"Nothing failed,
which means a check did not RUN. Find the one that was skipped — do not lower the floor."*

**Verified on a rebuilt cluster with the real migration chain:** run 1 (fresh board) **40/40 exit
0**; run 2 (repeat board — the one that used to lose the proof) **40/40 exit 0**; append-only proof
present in **both**; floor negative control (raised to 999 on a throwaway copy) **exit 1**, as it
must. Company isolation, the fixture bar and existing business records all unchanged.

---

## 5 · Release and recovery — both of your corrections were right

### "Pushing an older ancestor is not a valid non-force rollback"

Correct, and I had written the wrong thing. Proven by trying it:

```
! [rejected]  082bfbb… -> feat/federal-intelligence (non-fast-forward)
exit 1
```

**The valid rollback is a revert, and it is verified:** `git revert --no-commit 082bfbb..81479be`
produces a commit whose **tree hash is byte-identical to `082bfbb`'s** (`c2e44385…` both sides) and
which is a **fast-forward from the live staging tip — pushable with no `--force`**.

### "The absence of new migrations does not prove the database is unchanged"

Also correct, and worse than I said. Railway's pre-deploy runs
`provision-if-empty.js && migrate-inquiry-direction-check.js --apply` on **every** deploy.
`provision-if-empty` no-ops on a migrated database, but the second script's own header says it
*"touches exactly one constraint on exactly one table"* — **with `--apply`, on every deploy,
independent of what my package contains.** A code rollback does not undo it.

So the accurate claim is narrow: **my package adds no migration file.** It is not "the database is
unchanged," and I should not have written that.

### The recovery procedure, rehearsed end to end — exit 0

`verify-restore.js` against a dump: creates its own disposable cluster, restores, **boots the real
application on the restored data**, and asserts it is **still running ten seconds later** — because
*"a restore that reports success because pg_restore exited 0 proves the bytes moved,"* not that an
application runs. Result: 162 tables, `/health` answered, still alive, no CRITICAL lines, protected
endpoint refuses anonymously.

⚠️ **Scope, stated plainly:** this rehearsed the **procedure and the tooling** on a local dump. It
has **not** been run against a production dump, which needs production read access.

---

## 3 · Production reconciliation — the RC is not a mechanical merge

Main moved **twice** while I worked, and production deployed:

| | |
|---|---|
| `origin/main` at session start | `a4686b4d` |
| → after PR #7 `fix/migration-ledger-shape` | `d32d8e0` |
| → after PR #8 `feat/draft-cleanup-inventory` | **`c8b2663`** |
| **Production now runs** | **`c8b2663` — in sync with main, 0 ahead** |

So **two parallel workstreams landed during this session** and a production deploy went out.
**Neither was overwritten and I never pushed to main.** Both must be *included* in any RC, not
duplicated — PR #7 in particular is ledger work that overlaps my own unpushed branch (see §2).

**The trial merge fails: 8 conflicts, 131 files, 29,540 insertions** — re-run against the new
`c8b2663` with the identical result. The substantive conflict is a single integer:

```
scripts/expected-schema-steps.txt
<<<<<<< main        56
=======  candidate  55
```

The expected schema-step count. Main says 56 because PR #7 added a ledger-repair step; the candidate
says 55 because RC-A predates it. **That number must be measured by running the merged chain against
a clean database and counting — not chosen.** Guessing it is how a deploy breaks. The other seven
conflicts are deploy/status documents and the ENG-003 ticket, where both branches edited the same
status lines; each needs a decision about which status is current, not a textual merge.

I did not resolve 29,540 insertions and call the result a release candidate. The merge was **aborted
cleanly, nothing retained, nothing pushed.**

---

## 2 · The commissioning items

**ENG-003 role separation — already done, and gated.** Two preflight steps, both green in the
117/117: *"least-privilege DB roles hold as designed (ENG-003)"* and *"the app starts and works with
no superuser and no DDL (ENG-003)."* The boot path confirms it from the other side: *"Migrations are
no longer run at boot (ENG-003). Run them as the migrator role."*

**Audit-table privilege protection — done today.** The role model granted the app
`SELECT, INSERT, UPDATE` (never DELETE) on a `BUSINESS` list, and **`opportunity_audit_events` was
not in it** — the federal audit trail was absent from the ENG-003 model entirely, protected only by
its trigger. Now `SELECT, INSERT` and deliberately **not** UPDATE or DELETE, proven by attempting it:

```
ok  app may INSERT into opportunity_audit_events — recording is allowed
ok  app UPDATE on opportunity_audit_events → PERMISSION DENIED (privilege level)
ok  app DELETE on opportunity_audit_events → PERMISSION DENIED (privilege level)
```

Two independent refusals now stand between an audit event and a rewrite. 42 assertions, exit 0, on a
disposable cluster. If a refusal ever comes from the *trigger* instead of the *grant*, that is
reported as a failure naming which fired — the privilege should not exist in the first place.

⚠️ **Still open, reported not guessed:** the other ten federal tables are also absent from the role
model. Adding them requires confirming whether any route legitimately DELETEs, and I did not make
that change blind.

**Release-ledger integration — needs your decision, because there are now two efforts.** My
`feat/release-ledger` holds **11 unpushed commits**; main independently took `5e78acc`
("repair the old-shaped `schema_migrations` ledger; keep first-applied history"). These overlap and
must be reconciled deliberately. Also relevant: **`releaseIsCleared` and `release_migrations` do not
exist on RC-A** — that work lives only on my branch, so no clearance gate was involved in the
staging deploys.

**Credential remediation — yours alone.** The exposed GitHub PAT, Postgres password, admin password
and three shared secrets are in §9. **Sanitizing a document does not rotate anything.**

---

## 4 · Raj/Uraj — a delete was the wrong answer, and the schema says why

**Measured, not assumed:** the federal tables record *who did something* as **plain text with no
foreign key to `users`** — sixteen columns across nine tables (`assigned_by`, `assigned_to`,
`assessed_by`, `assembled_by`, `approved_by`, `submitted_by`, `settled_by`, `decided_by`,
`imported_by`, …). Two consequences decide everything:

1. **Deleting the duplicate row raises no error and cascades nothing.** Every one of those columns
   keeps the old id and silently stops resolving. The history is not deleted — it becomes
   **unreadable**, which is worse, because nothing reports it.
2. **`opportunity_audit_events` is append-only by trigger.** Its actor strings cannot be rewritten
   by anyone, ever. A merge **physically cannot** repoint audit history.

So the old id must stay resolvable forever, which means **the row stays**:

- **Keep both.** The superseded row is deactivated so no new work routes to it, and annotated so a
  human reading an old record understands immediately.
- **Repoint only live, mutable state** — assignments with status `open|blocked`, scoped **by status**
  so a settled one is out of reach by construction rather than by care.
- **Touch nothing settled.**

**Proven on a disposable cluster with seeded history, then cleaned up by explicit id:**

| Record | Before | After |
|---|---|---|
| open assignment | `u-raj-2` | **`u-raj-1`** — live work moves |
| settled assignment | `u-raj-2` | **`u-raj-2`** — untouched |
| assessment `assessed_by` | `u-raj-2` | **`u-raj-2`** — untouched |
| the superseded row | active | **retained**, `active=0`, *"(duplicate of u-raj-1 — retained so historical records stay readable)"* |

**ABIOZEN exclusivity asserted in the same tool:** every federal opportunity belongs to an ABIOZEN
company scope, and **no Adifice scope holds federal work.**

**A limit stated rather than hidden:** this finds one person entered twice under the **same** email.
The same person under two different addresses is not detectable from the `users` table and needs a
human to name the pair — so the tool says so instead of reporting a clean result.

*Found while testing:* `prpa_assignment_guard()` refuses an assignment due **after** the bid closes
— *"due_on 2026-12-20 is after the response deadline 2026-12-07."* A good guard I had not previously
exercised.

---

## 7 · The INTEK determination — this changes the bid

You asked me to determine this rather than assume it. **The Government's own words, verbatim from
the notice:**

> *"Approved sources are 1UHZ1 CHTC-CA-6; 1UHZ1 INTEK CHTC (CHEMICAL); 1WAH6 CHTC-CA-6.*
> ***All responsible sources may submit a quote which, if timely received, shall be considered.***"

**The approved-source list constrains the item's manufacturer, not the offeror's identity.**
ABIOZEN does **not** need to become an approved manufacturer. It needs to be a responsible source
and supply product actually made by CAGE **1UHZ1** or **1WAH6**, with traceability.

**The engine already models this correctly** — verified by running it three ways:

| Context | `approved_source_restriction` | Verdict |
|---|---|---|
| no supply evidence | `blocked` | `NOT_FEASIBLE` |
| **traceable supply of 1UHZ1's part on record** | **`ok`** | **`UNPROVEN`** |
| ABIOZEN is itself an approved source | `ok` | `UNPROVEN` |

So the blocker was never eligibility — it is **missing supply evidence**, which is a procurement
task. **My earlier framing was wrong** and read as "ABIOZEN is barred." INTEK is **biddable as a
distributor**, pending one supply answer — the same shape as Microset.

### The two RFQs, and their verified official routes

Both drafts are committed and **NOT SENT**, with all seven of your 16:23 corrections applied —
including **December 6, which is a Sunday**, removed rather than corrected since no supplier should
be asked to respond on a weekend day.

| | Verified official route |
|---|---|
| **Microset / Socomore** | **Socomore's own website contact form at socomore.com** — the domain is verified from Socomore's own acquisition announcement. **No published email address could be verified**; lead-broker aggregators (ZoomInfo, LeadIQ, Prospeo) sell *inferred* patterns and an inferred address is a fabricated contact |
| **INTEK Marine Technology LLC** | **Its SAM.gov entity registration.** No public company website exists — every search result is an unrelated water-treatment firm. Every registered federal contractor publishes a point of contact in SAM.gov's entity record, readable from SAM.gov's **public entity search** with no API key: search **CAGE 1UHZ1**. `api.sam.gov/entity-information` is not usable from here — the project's own record shows it returning zero-byte 404s from three independent networks |

⚠️ **An entity-identification gap on Microset that bears on correction 7.** The UK register shows
**MICROSET PRODUCTS LIMITED (03261557)** as active, but with a registered office in **Dorchester,
Dorset** — ~200 km from the **Hinckley** site Socomore named — and SIC **46180, "Agents specialised
in the sale of other particular products"**: a sales agency, not a manufacturer. Not proof of a
mismatch (registered offices are often accountants' addresses, SIC codes are self-declared), **but
not confirmation either**, and there are four further similarly-named registrations. Since
correction 7 asks about country of manufacture and nonmanufacturer rules, those answers are only
worth having **from the entity that actually manufactures** — so the enquiry goes to **Socomore**,
the confirmed parent.

**And a new route worth having:** the authoritative approved-source data for MIL-PRF-32217 is
**QPL-32217** in DLA's **Qualified Products Database**, which needs a **DLA ASSIST registration** —
a registration, not a purchase.

---

## 8 · Metered discovery — the control is real and unbypassable

I could not complete a live discovery pass, and the reason is the control working. It refused
**three independent ways**, each failing closed:

1. **No `reserve`** → `QuotaRefused: "harvest refuses to run without request accounting."`
2. **No connector accounting row** → `"no connector row for sam_sgs … request accounting is
   unavailable."`
3. **No run envelope** → `"REFUSING TO HARVEST — the agent_run could not be opened."`

And `--dry-run` **cannot work by design**: `const rec = dryRun ? null : await openSyncRecord(…)`, so
a dry run has no accounting context — and since a dry run still makes network requests, metering
refuses it. There is no "look but don't pay" mode. That is exactly the bypass you forbade, and it is
structurally impossible rather than discouraged. *(Minor: the flag's own help text promises
"harvest, report, write NOTHING", which can never succeed for a network harvest. Worth a one-line
correction.)*

sam.gov **is** reachable from here (HTTP 200), so the limit is the accounting envelope, not the
network.

⚠️ **The real item here is production, not the sandbox.** Your own record states the **legacy SAM
harvest runs in production every 3 hours, UNMETERED** — no `source_sync_runs`, no ceiling, no
budget — and does **not** read `source_connectors.activated`, so that flag does not control it.
**`feat/sam-harvest-pause` ("give the SAM.gov harvest a pause that actually stops it") is built and
unpushed**, one commit on top of RC-A. That is the fix, and landing it is a decision in §9.

**The two live candidates remain under review**, and no supplier evidence or commercial
qualification has been fabricated for either.

---

## 9 · One owner-action checklist

Ordered by what unblocks the most.

| # | Action | Why it matters | Who |
|---|---|---|---|
| 1 | **Revoke the exposed GitHub PAT**, then rotate the Postgres password, admin password, and `TRIGGERS_SECRET` / `PLAYBOOKOS_WEBHOOK_SECRET` / `ENGAGEMENT_SECRET` | They are still live. Sanitizing a document rotated nothing | You |
| 2 | **Paste the sanitized handoff over the Project description** | Until then the old text loads the secrets into every new chat | You |
| 3 | **Railway access** — `railway login`, or set a Railway **project token** | Unblocks item 1 entirely: the in-container validator mints its own token and handles no password | You |
| 4 | **Or** authorize a restricted staging identity. Minimal shape: a `users` row, distinct email, `password_hash` NULL + an `invite_token` so **whoever uses it sets their own password**, role **`write`** — *not* `owner`, because approval and submission are precisely what a validation identity must not do. Revoke with `UPDATE users SET is_active = 0 WHERE id = '<id>'` | ⚠️ **Company scope and expiry cannot be expressed** — `users` has no `company_id` and no expiry column. I will not call an identity scoped or expiring when nothing scopes or expires it | You |
| 5 | **SAM.gov registration renewal — expires 2026-12-30** | Gates any award. Nothing else on this list matters if this lapses | You |
| 6 | **Decide the SAM harvest pause** — land `feat/sam-harvest-pause`? | An unmetered 3-hourly production harvest with no ceiling or budget | You |
| 7 | **Decide the release-ledger reconciliation** — my 11 unpushed commits vs main's `5e78acc` | Two overlapping efforts; must be merged deliberately, not mechanically | You |
| 8 | **Produce a production dump** so restore acceptance runs against real data | The procedure is verified; it has never seen a production dump | You, then me |
| 9 | **Approve sending the two RFQs** | Nothing has been sent. This is the only thing standing between us and the first real supplier answer | You |
| 10 | **DLA ASSIST registration** (QPD / QPL-32217) and **DIBBS access** | Approved-source data, and the INTEK solicitation that SAM cannot serve | You |
| 11 | **Look up CAGE 1UHZ1 in SAM.gov entity search** for INTEK's published POC | The one verified official contact route for INTEK | You |

**Not asked for and not needed:** your production administrator password. It was neither requested
nor used at any point.

---

## 10 · Operational launch plan for the ABIOZEN procurement team

Designed around what the platform now refuses to fake, so the metrics mean something.

### Daily, ~30 minutes

| Step | Where | Owner |
|---|---|---|
| Review the bid board; anything closing inside 10 days first | `/api/federal/pipeline` | Procurement lead |
| For each new notice: confirm the response deadline, record the identity type (molecule / OEM / federal) | opportunity detail | Procurement lead |
| Triage each to **BID / NO-BID / NEEDS EVIDENCE** — never leave a notice unassessed, because an unassessed opportunity cannot reach a proposal (`409 NOT_ASSESSED`) | assessment | Procurement lead |
| Open an assignment for every missing piece of evidence, with a due date **before the bid closes** (the database enforces this) | assignments | Admin |

### Per requirement — the sequence that produces a qualified proposal

1. **Identity.** OEM + exact part number, or NSN + CAGE + specification. **No CAS is ever invented
   for a non-molecule item.**
2. **Authorization.** Two independent questions: is award restricted to approved *sources*, and is
   distributor authorization required? **Neither is satisfied by silence** — and per §7, an
   approved-source restriction does **not** bar ABIOZEN from quoting.
3. **Supply.** A written supplier answer: can they supply, at what unit of issue, with what
   traceability.
4. **Time.** Three separate numbers — the response deadline, the contract delivery duration, and the
   supplier's lead time. Never one.
5. **Landed cost.** Unit cost, quantity, **freight**, plus duties and packaging where applicable.
   Margin stays `unknown` until every component is present, and **list pricing is never an award
   value**.
6. **Decision**, recorded with its reasons.
7. **Proposal**, assembled with unmet requirements listed.
8. **Approval** — yours, naming the approval record it rests on.

### Weekly

- Every open assignment: acknowledged? overdue? escalate.
- Every supplier enquiry sent more than 3 working days ago: chase through the **official route**.
- Any requirement where evidence will not arrive before the deadline: record **NO-BID** and move on.
  A deliberate NO-BID is a result; a lapsed deadline is not.

### Measurable outcomes — the numbers to hold the team to

| Metric | Why this one |
|---|---|
| Notices triaged / notices posted | Coverage. The only input you control |
| Supplier enquiries **sent** | Nothing qualifies without one. Today: **0** |
| Written supplier answers **received** | The actual bottleneck |
| Requirements reaching **qualified** | The milestone |
| Proposals **submitted** | Needs your approval each time |
| **Award rate**, and gross margin on awards | The business |
| NO-BIDs **with a recorded reason** | A healthy number here means the team is deciding, not drifting |

### The two live candidates

| | Status | The one thing it turns on |
|---|---|---|
| **Microset** SPMYM227Q0262, closes **7 Dec** | Biddable | Written OEM confirmation of **15 months shelf life at destination**. Published shelf life is exactly 15 months, so stock cannot satisfy it — only manufacture to order. **If they cannot demonstrate it: NO-BID**, per your direction |
| **INTEK** SPE4A627T226M, closes **11 Dec** | **Biddable as a distributor** (§7) | Traceable supply of CAGE **1UHZ1** or **1WAH6** product. Final qualification also needs the complete solicitation, which requires DIBBS |

**Both deadlines are inside a week, and the only thing standing between us and a real supplier
answer is approval to send two emails.** That is the critical path to the first qualified federal
proposal — not more software.

---

## Security posture

No production deployment · no production migration · no external communication · no government
submission · no financial commitment · DIBBS consent not bypassed · SAM budget controls not
bypassed (and structurally unbypassable) · no destructive validation against live business data —
every write in this report was to a disposable local cluster, with fixtures removed by explicit id ·
no company-membership schema change · your administrator password neither requested nor used · no
fabricated supplier evidence, contact, capability or qualification.
