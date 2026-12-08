# Owner actions — one checklist

**For:** Naren B, Director, ABIOZEN LLC · **Date:** 2026-12-06
**Directive:** *"Consolidate genuinely necessary owner actions into one checklist."*

This is the whole list. Each item names what is blocked, what it unblocks, and the procedure that
already exists — **the procedures are not repeated here**, because a second copy of a runbook is
the drift that has already cost this project a wrong answer more than once.

**No credential is requested through chat, and none is needed in chat for any item below.**

---

## A. Railway access — unblocks eight items at once

**Blocked without it:** staging commissioning · the production restore rehearsal · database
security verification · restricted runtime permissions · backup validation · migration credential
isolation · the live SAM ceiling value · the production source-liveness report.

**Procedure:** `docs/railway-access-request.md` — it names the project, the environment, the exact
role (Member, not Admin, and §2 explains why), and how to grant it temporarily.

**If you would rather grant nothing on production,** §3 of that file is a set of read-only commands
you run yourself and paste the output of. They print **names and lengths, never values**. That path
costs a round trip per question but needs no grant at all.

⚠️ One correction worth carrying into every command: **`railway ssh --service <name>` — `--service`
is not optional.** The linked service in this project is Postgres, so a bare `railway ssh` opens a
shell in the database container, where there is no `node` and no `/app`. That reads as a broken
deploy and is nothing of the kind; it cost a round of debugging on 2026-11-10.

## B. Production restore rehearsal

**You share sanitized verification output — never the dump.**

**Procedure:** `docs/staging-commissioning-sequence.md` Stage 2 for taking the dump (and the reason
"it is additive" is not grounds to skip it: additive is a property of the migration, not of the
run — 68 steps against a database nobody has a copy of is a decision with no undo).

What is still missing and only you can produce: **a measured restore duration.** The commissioning
report records that the rehearsal was not performed and no recovery time was measured, which is
why it remains a release precondition rather than a closed item.

## C. Decide: the unmetered SAM harvest

`sam-sgs-job` previously ran in production **every 3 hours with no ceiling and no budget**. The
candidate changes two things:

- a NULL `daily_call_ceiling` now makes the harvest **REFUSE** rather than run unmetered —
  *metering records spend; it does not bound it*
- the schedule is now **explicitly opt-in** via `SAM_HARVEST_ACTIVATED=1`, so the absence of a
  pause variable no longer means "run"

**Your decision:** whether to set `SAM_HARVEST_ACTIVATED=1` on production at all, and what finite
ceiling to configure. Until both are set, the harvest does not run.

## D. Staging-specific `ADMIN_PASSWORD`

Staging currently accepts the same administrator password as production. Set a staging-only value
in Railway → staging → Variables.

While there: Railway's variable **Generator** decides what a new environment inherits, and the
default is to **copy values** — which is how staging came to hold every production credential.
Setting `${{ secret(32) }}` on production's secrets means the next environment gets fresh values
instead of real ones. That is a one-time fix for a recurring class.

## E. Credential rotation — still outstanding

The exposed set is inventoried in `claude/security-remediation-inventory-2026-12-03.md`, ordered,
with the GitHub personal access token first.

⚠️ **Sanitizing a document does not rotate anything.** Until each value is rotated at its source it
remains exposed, regardless of what any handoff now says.

## F. SAM registration verification — needs the key, not a grant

The directive asks to record ABIOZEN's actual SAM registration evidence **after verification**.

Measured today: `https://sam.gov/api/prod/entity-information/v3/entities?ueiSAM=…` is **reachable
from the build sandbox** and returned a structured `API_KEY_MISSING`. So the endpoint works and
only `SAM_API_KEY` — which lives in Railway — is absent.

**Deliberately not done:** the UEI, CAGE and expiry carried in the project notes were **not**
copied into the evidence report. Restating unverified figures under the heading "registration
evidence" would be recording a fabrication, which the directive prohibits. They go in once the
lookup returns them.

⚠️ **Separately and more urgently:** the registration expiry carried in the project notes falls
**24 days from today**. That is worth checking on its own merits whatever happens with the
verification route.

## G. Authorize the briefing email, or just let an instance run past 7am CST

The management-briefing surface renders correctly but is **empty**: the briefing, the metrics
snapshot and the weekly KPIs are each written by a scheduled job, and none has fired in a cluster
seconds old.

It was not forced, because `generateDailyBriefing()` writes its row and **emails the Director** in
the same call — and `dryRun: true` suppresses the email but suppresses the insert too, so it leaves
the surface just as empty. Sending that email is an external communication and is not authorized.
That `RESEND_API_KEY` is absent from the build sandbox is not a safeguard, only a prediction about
one run.

**Either** authorize the briefing email on a named environment, **or** simply let staging run across
one 7am CST boundary — the schedule does the rest and needs no authorization at all. The second is
almost certainly what you want.

## H. Confirm one column exists on production — one read-only query

The candidate adds `users.invited_products` to the migration chain. **Production is believed to
already have it** (added by hand at some point), which would make the change a no-op there. That
belief has not been verified, and the whole reason this bug existed is that nobody compared the
two.

```sql
SELECT column_name FROM information_schema.columns
 WHERE table_schema='public' AND table_name='users' AND column_name='invited_products';
```

One row → the change is a no-op on production, as expected. **No rows → `GET /api/users` is
currently 500ing in production** and the fix is needed there, not merely in new environments.

---

## What is NOT on this list, and why

- **No production deployment.** Not requested, not authorized, not performed.
- **No live employee changes.** The duplicate-employee reconciliation remains read-only; the
  inventory reports and writes nothing, and a gate step proves it writes nothing by comparing a
  before/after snapshot rather than inferring it from the absence of `--apply`.
- **No external communications.** The two supplier letters await your approval in
  `docs/rfq-approval-package-2026-12-06.md`. Nothing has been sent.
- **No financial commitments.**
- **Your password is not needed for any item above.** Where a database is required, the
  verification harness provisions a throwaway cluster and generates its own credentials, which it
  never prints.
