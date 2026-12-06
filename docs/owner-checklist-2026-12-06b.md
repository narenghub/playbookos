# Owner checklist — 2026-12-06

Precise steps, in order. **No credential is requested through chat, and none is needed in chat for
any item here.** Where a value has to be discussed it is discussed by name and whether it is set.

---

## 1. Railway access — unblocks items 3, 4, 9, 10 and 11 at once

There are **two Railway projects** and they are not the same database. Grant one, not both:

| Project | Holds | Grant? |
|---|---|---|
| **Playbook OS** | PlayNexa One: the `playbookos` service and its own Postgres | **YES** |
| the ABIOZEN storefront project | the Django production DB that `ABIOZEN_DATABASE_URL` points at | **NO** |

**The grant:**

1. Railway → project **Playbook OS** → **Settings → Members → Invite**
2. Role: **Member** (not Admin — Member can read variables, `railway ssh`, read logs and deploy;
   it cannot delete the project or change billing, and nothing here needs that)
3. Environment: **`staging`**
4. For **`production`**: grant *read-only variables* if your plan supports that split. **If it does
   not, grant nothing on production** and use §2 instead — production access is not required for
   any item.

Services needed inside the project: `playbookos` (variables, ssh, logs) and the Postgres service on
**staging only**, for the dump rehearsal.

---

## 2. If you would rather grant nothing on production — four commands, you keep the access

Run these yourself and paste the **output**. They print names and lengths, never values.

```sh
# a. Baseline
railway status --service playbookos
curl -s https://one.playnexa.ai/health

# b. The SAM call ceiling (item 7). NAMES ONLY — the sed strips every value.
railway variables --service playbookos --environment production --kv \
  | grep -E '^SAM_|BUDGET|CEILING|HARVEST' | sed 's/=.*/=<set>/'

# c. Does the application runtime still hold the migration credential? (item 3)
railway variables --service playbookos --environment staging --kv \
  | sed 's/=.*/=<set>/' | sort

# d. Does production already have the column the candidate adds? (one row = the change is a no-op)
railway ssh --service playbookos \
  '/mise/installs/node/22.23.5/bin/node -e "require(\"/app/src/lib/db\").query(\"SELECT column_name FROM information_schema.columns WHERE table_name=\\\"users\\\" AND column_name=\\\"invited_products\\\"\").then(r=>{console.log(r.rows);process.exit(0)})"'
```

⚠️ **`--service` is not optional on `railway ssh`.** The linked service in this project is
**Postgres**, so a bare `railway ssh` opens a shell in the *database* container — no `node`, no
`/app` — and the error reads like a broken deploy. It is not. This cost a debugging round on
2026-11-10.

⚠️ **`node` is not on `PATH`** in the `playbookos` container. Hence the absolute path above.

⚠️ There is **no `pg_dump`/`psql` in the `playbookos` container** — they are in the Postgres
service container, at `/usr/lib/postgresql/18/bin`.

---

## 3. Restore rehearsal — you share sanitized output, never the dump

Still missing and only you can produce it: **a measured restore duration.** Take the dump from the
Postgres service container (not `playbookos`), restore into a scratch database, and report the
elapsed time and the row counts of three tables. Nothing else needs to leave your machine.

"It is additive, so a dump is unnecessary" is not grounds to skip it: additive is a property of the
migration, not of the run, and 62 schema steps against a database nobody has a copy of is a
decision with no undo.

---

## 4. Decide: the unmetered SAM harvest

The candidate changes two things, and both wait on you:

- a **NULL** `daily_call_ceiling` now makes the harvest **refuse** rather than run unmetered
- the schedule is **opt-in** via `SAM_HARVEST_ACTIVATED=1`, so the absence of a pause variable no
  longer means "run"

**Your decision:** whether to set `SAM_HARVEST_ACTIVATED=1` on production at all, and what finite
ceiling to configure. Until both are set, the harvest does not run.

**Separately — one for you to settle:** manual Refresh Now is deliberately *not* gated by that
flag (it is budget-bounded and stop-honouring, but an operator can press it whenever). Tell me if
you want it gated too.

---

## 5. Staging-specific `ADMIN_PASSWORD`

Staging currently accepts the same administrator password as production. Set a staging-only value:
Railway → Playbook OS → **staging** → Variables → `ADMIN_PASSWORD`.

While you are there: Railway's variable **Generator** decides what a new environment inherits, and
the default is to **copy values** — which is how staging came to hold every production credential.
Setting `${{ secret(32) }}` on production's secrets means the next environment gets fresh values
instead of real ones. One-time fix for a recurring class.

---

## 6. Credential rotation — still outstanding

The exposed set is inventoried and ordered, GitHub personal access token first.

⚠️ **Sanitizing a document does not rotate anything.** Until each value is rotated at its source it
remains exposed, whatever any handoff now says.

---

## 7. SAM registration — needs the key, not a grant

`https://sam.gov/api/prod/entity-information/v3/entities?ueiSAM=…` is **reachable** from the build
sandbox and returns a structured `API_KEY_MISSING`. The endpoint works; only `SAM_API_KEY` — which
lives in Railway — is absent.

**Deliberately not done:** the UEI, CAGE and expiry in the project notes were **not** copied into
the evidence report. Restating unverified figures under the heading "registration evidence" would
be recording a fabrication. They go in once the lookup returns them.

⚠️ **Separately and more urgently:** the registration expiry in the project notes falls **24 days
from today**. Worth checking on its own merits whatever happens with verification.

---

## 8. The briefing — the cheap option is almost certainly the one you want

The Command Center renders but is empty: briefing, metrics snapshot and weekly KPIs are each
written by a scheduled job, and none has fired in a cluster seconds old.

I did not force it, because `generateDailyBriefing()` writes its row and **emails you** in the same
call — and `dryRun: true` suppresses the email but suppresses the insert too, so it leaves the
surface just as empty. That `RESEND_API_KEY` is absent from the sandbox is not a safeguard, only a
prediction about one run.

**Either** authorize the briefing email on a named environment, **or** simply let staging run
across one 7am CST boundary — the schedule does the rest and needs no authorization at all.

You asked for a safe briefing preview or an isolated notification sink. The sink is the better
build and it is a small one: a `NOTIFICATION_SINK=capture` mode that persists the rendered email to
a table instead of handing it to Resend, so generation and persistence are exercised end to end
with nothing leaving the building. Say the word and it goes in before staging deploys.

---

## 9. Authorized test identities for staging (item 10)

To demonstrate real employee interaction without fabricating it, staging needs identities that are
*yours to speak for*. Tell me which: a named test account per role (`ops-test@abiozen.com` and so
on), or real team accounts on staging only. Acknowledgment and completion are real employee
actions; the lifecycle demo already refuses to perform them on anyone's behalf, and that refusal
stays until you say whose account may act.

---

## What is NOT on this list, and why

- **No production deployment.** Not requested, not authorized, not performed.
- **No live employee changes.** The duplicate-employee reconciliation stays read-only.
- **No external communications.** The two supplier letters still await your approval; nothing sent.
- **No financial commitments, no government submissions.**
- **Your password is not needed for anything above.** Where a database is required, the harness
  provisions a throwaway cluster and generates its own credentials, which it never prints.
