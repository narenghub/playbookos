# Release baseline coordination — how to stop chasing moving commits

**Owner directive 2026-12-05 item 4.** Prepared, not executed. No production merge or deploy has
been made.

> *"Coordinate with the parallel development session to establish a controlled production release
> window. Do not repeatedly chase moving production commits without coordinating the release
> baseline. Preserve all legitimate parallel work. Do not disable existing deployment mechanisms
> without authorization."*

## ⚠️ I cannot message the parallel session, and I checked rather than assuming

`ListAgents` reports: *"No reachable agents — no other Claude session is running on this machine
right now."* This session is `claude-61 [a68991]`. Peer messaging works, but there is nobody to
message: the other session runs elsewhere, so coordination has to be a protocol **you** hand over,
not a conversation I can have.

That is why this is a document rather than a report of an agreement.

---

## 1. What "chasing moving commits" actually cost

Production moved **six times** while this candidate was being assembled:

| Production HEAD | What landed |
|---|---|
| `696bbcc` | PR #9 |
| `0948bd9` | PR #10 — `feat/triage-anomaly-guard` |
| `46304d8` | PR #11 — lease fencing (C8), crash reconciliation (C9), heartbeats + watchdog (C13) |
| `b2a77c2` | PR #12 — `feat/gmail-cleanup-runner` |
| `35a0039` | PR #13 — `feat/gmail-cleanup-mailbox-credential` (`f71dd89`) |
| **`b0cfb93`** | **PR #14 — `fix/gmail-cleanup-never-sends` (`0f3e49b`), deployed mid-gate-run** |

Each move triggered a merge, and PR #11's merge produced **11 conflicts** and turned the gate red on
a real defect. Nothing was lost — but the work is unbounded: a fourth move means a fourth merge, and
the candidate is never "the thing that was tested" for longer than the interval between pushes.

### ⚠️ AND IT MOVED A SIXTH TIME DURING THE GATE RUN — 19:27Z

`35a0039` → **`b0cfb93`** (PR #14, `0f3e49b` — *"the clean-up client can never send mail"*),
deployed about ten minutes before this was written, i.e. while the 129-check gate was running. The
figures below were measured at 19:03Z and were stale within 24 minutes.

Current, 19:27Z: **4 commits in `main` are not in the candidate; 104 the other way.** The conclusion
is unchanged and strengthened — the two have diverged, and **the release must be a merge.** Three
production-side commits now at stake instead of one, all three in the Gmail-cleanup credential and
send-safety area.

**This is the sixth move, and it is the argument for §2b rather than a complaint.** No amount of
re-merging converges while `main` is open; the baseline has to be frozen by agreement, not chased.
Measure it at the moment of use.

### ⚠️ VERIFIED 2026-12-05 19:03Z — production is NOT on the stated baseline, and the gap matters

The freeze directive names `b2a77c2` as *"the last reported production baseline"*. Measured:

```
origin/main                      35a0039
GET one.playnexa.ai/health       commit 35a0039f6df60d85980a0f09468e6f292b79727b
```

So **`main` and the deployed commit agree with each other** — there is no deploy drift — but both
are **one merge ahead of the stated baseline**.

| Question | Measured answer |
|---|---|
| Did production move forward or sideways? | **Forward.** `b2a77c2` is an ancestor of `35a0039`. No rollback happened. |
| In `main`, not in the candidate | **2 commits** — `f71dd89` and its merge `35a0039` |
| In the candidate, not in `main` | **103 commits** |
| Does the candidate contain `f71dd89`? | **NO.** |

**THE RELEASE MUST THEREFORE BE A MERGE, NEVER A PUSH.** `a8d0f67` does not contain PR #13's
mailbox-scoped OAuth credential work — the change requiring every Gmail token to act as
`sales@abiozen.com`. Fast-forwarding, resetting or force-pushing the candidate onto `main` would
**silently revert a credential-scoping control that is live in production right now**, and it would
look like a successful release while doing it.

This is the standing warning in its exact form: *do not assume that pushing an older ancestor is a
valid non-force rollback.* The candidate is not an ancestor of production and production is not an
ancestor of the candidate — they have diverged, so only a merge preserves both.

No merge has been made. The candidate branch is untouched at `a8d0f67` + today's commissioning work;
`main` and the deploy branches have not been written to.

**The merges were worth doing.** That is the part worth being precise about: merging found a defect
that neither side could have found alone (a scheduled watchdog with no declared cadence, so the one
absence it could never report was its own). The problem is not the merging, it is that there is no
agreed point at which it stops.

---

## 2. The protocol

### 2a. Name the baseline, in writing, before the window opens

A release baseline is a **commit id**, not "current main". Right now:

| | |
|---|---|
| Baseline, verified 2026-12-05 **19:27Z** | `origin/main` = deployed = **`b0cfb93`** (re-verify before relying on it — it was `35a0039` 24 minutes earlier) |
| Candidate | `release/rc-2026-12-05` = `a8d0f67` + today's commissioning commits |
| Relationship | **diverged** — **4** commits in `main` not in the candidate, **104** the other way |

⚠️ The earlier versions of this table named `46304d8`, then `35a0039`. Each was correct when written
and wrong within hours — the second within **24 minutes**. That is the argument for measuring the
baseline at the moment of use rather than reading it from a document — **including this one.**

Both sessions should state, in a message you relay, that the baseline is that id.

### 2b. During the window, production does not move

The window is the interval between "the gate passed on the exact candidate" and "the candidate is
deployed and smoke-tested". **During it, nothing merges to `main`.** A push to `main` inside the
window invalidates the gate result, because the gate ran on a tree that is no longer what would
deploy.

This is the whole point. Without it, the only honest statement after any gate run is "this passed on
a commit that may already be superseded".

### 2c. Parallel work is not blocked — it is queued

The other session keeps working on its own branches throughout. What it does not do is merge to
`main` during the window. The window is short by design: gate (~12 minutes), migration, clearance,
deploy, smoke.

**Preserving parallel work is not a promise, it is the record.** Every merge so far kept BOTH sides
of every conflict:

| File | Both sides kept because |
|---|---|
| `src/lib/migrate-all.js` | dropping either would lose the heartbeats table or the clearance gate |
| `src/lib/autonomy.js` | both watchdogs are scheduled in `server.js`; an unregistered one is a cron the kill switch cannot name — proven by `autonomy.test.js:237` |
| `src/lib/cron-alerts.js` | the two calls feed different watchdogs; keeping one blinds the other |

### 2d. If production moves anyway

Do not deploy. Re-merge, re-run the gate, read the bare exit code, and re-open the window. The
candidate's base is a measurable fact (`git merge-base --is-ancestor origin/main HEAD`) and should
never be inherited from a document — including this one.

---

## 3. Deployment mechanisms: nothing has been disabled without authorization

Checked, because the instruction is explicit and because the candidate *does* differ from production
here.

**`railway.json` differs.** Production carries a `preDeployCommand`; the candidate does not:

```
production  "preDeployCommand": ["node scripts/migrate-inquiry-direction-check.js --apply"]
candidate   (absent)
```

**That removal was authorized by name.** Commit `2db7182` quotes your 2026-12-04 directive item 1:

> *"move the inquiry constraint into the migration chain, remove the privileged application
> pre-deploy command, and remove `MIGRATION_DATABASE_URL` from the normal application environment."*

The guard that asserted a migration pre-deploy command must exist (`check-deploy-ordering.js`) went
red on the removal and was **inverted rather than deleted**, with the property it protected asserted
directly instead.

**Its consequence is a precondition, not a defect.** With no pre-deploy command, **a deploy runs no
migration** — so the schema-v9 commercial-evidence columns added today would not exist on a deployed
candidate unless the migration runs first. `src/lib/schema-ready.js` fails closed on exactly that
state, measured:

```
[boot] SCHEMA NOT READY — refusing to start.
[boot]   release UNVERIFIABLE: relation "release_migrations" does not exist
exit 1
```

It does not degrade; it does not serve at all. Which is correct, and is why
`docs/production-release-sequence.md` runs the migration at stage 2 and the deploy at stage 4.

⚠️ **One stale note, worth correcting in the handoff:** the project description says the pre-deploy
runs `provision-if-empty.js && migrate-inquiry-direction-check.js --apply`. Production's
`railway.json` names only the second. Nothing depends on the difference, but a runbook that lists a
command the config does not contain is the kind of thing somebody later reasons from.

**Nothing else was touched:** `startCommand`, `healthcheckPath`, `healthcheckTimeout` and
`restartPolicyType` are identical in both.

---

## 4. The window, when you choose to open it

Stages are in `docs/production-release-sequence.md`. The coordination requirements are only these:

1. Both sessions acknowledge the baseline commit id.
2. `main` is frozen from the gate run until the post-deploy smoke test passes.
3. The gate runs on the **exact** candidate, and its **bare exit code** is read — not its summary
   line, which reports three numbers precisely so a check that quietly stopped running is visible.
4. The migration is a separate authorized step, before the deploy, because the pre-deploy command is
   gone by your instruction.
5. **Five of the six preconditions in the release sequence are still unmet**, the production-dump
   rehearsal among them. A passing gate says the candidate is internally sound; it says nothing
   about those.
