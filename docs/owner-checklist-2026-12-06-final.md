# ABIOZEN federal contracting — consolidated owner checklist

**Release candidate:** `79ad59a` on `release/rc-2026-12-06-reconciled`
**Written:** 2026-12-06 · **For:** Naren B, Director, ABIOZEN LLC

Everything below needs you. Nothing below can be done from a sandbox, and I have not attempted
any of it. Ordered so that the first two unblock the rest.

---

## 1. Railway access — exactly where to click

The project is **Playbook OS** (not the Abiozen storefront project).

1. Open Railway → select project **Playbook OS**.
2. Left sidebar → **Settings**.
3. **Members** → **Invite**.
4. Role: **Member**.
5. Environment: **`staging`** only.

**Do not grant production.** Staging is sufficient for commissioning, and a production grant is
not needed for anything on this list.

If your plan does not allow per-environment roles, grant nothing and instead paste the output of
these two commands, which contain no secret values:

```sh
railway status --json
railway variables --service playbookos --environment staging --kv | cut -d= -f1
```

The second prints variable **names only**. Do not paste values into chat.

### Three container traps, each of which has already cost a debugging round

- `railway ssh --service playbookos '<cmd>'` — **`--service` is not optional.** The linked service
  is Postgres, so a bare `railway ssh` opens a shell in the database container where there is no
  `node` and no `/app`. The error reads `node: command not found` and looks like a broken deploy.
- `node` is at `/mise/installs/node/22.23.5/bin/node` and is **not on PATH** in the web console.
- There is **no `pg_dump` or `psql` in the playbookos container.** They are in the Postgres service
  container at `/usr/lib/postgresql/18/bin`.

---

## 2. Activate automated discovery — two values, both yours to set

Discovery does not run on a timer today. The scheduler refuses on purpose, and the server says so
at every boot:

```
[CRON] SAM.gov harvest NOT SCHEDULED — discovery is not activated.
       Set SAM_HARVEST_ACTIVATED=1 to authorize it, and set
       source_connectors.daily_call_ceiling to a finite number first:
       the harvest itself now refuses to run without one.
```

Both are required, and the order matters — the ceiling first, so the harvest can never run
unmetered even for one cycle.

**Step 2a — set a finite daily ceiling.** In the Postgres service container:

```sh
railway ssh --service Postgres \
  '/usr/lib/postgresql/18/bin/psql "$DATABASE_URL" -c \
   "UPDATE source_connectors SET daily_call_ceiling = 200 WHERE key = '"'"'sam_sgs'"'"';"'
```

200 is a suggestion, not a requirement. For scale: today's whole opportunity sweep — nine PSC
codes, seven NAICS codes, 23 solicitations found — cost **22 calls**.

**Step 2b — authorize the harvest.** Railway → `playbookos` → Variables → add
`SAM_HARVEST_ACTIVATED` = `1`, then **redeploy**. A variable only reaches a process started after
the change, so without a redeploy the line above will still say NOT SCHEDULED.

**Grants.gov is unaffected** by both steps and already runs every six hours with full accounting.

---

## 3. Before any production deploy of this commit — the migration step

**This is the one that will bite if it is skipped, and it is not optional for this release.**

Migrations are **not run at boot** (ENG-003): the server refuses to start on an unmigrated
database rather than answering `/health` with 200 while every request fails, which is what the
2026-09-30 outage looked like from outside. And the Railway pre-deploy command —
`provision-if-empty.js && migrate-inquiry-direction-check.js --apply` — **no-ops whenever the
`companies` table already exists**, which production's does. So a push to `main` runs no
migrations at all.

This release adds one table (`federal_supplier_quotations`, schema v6). It reaches production only
by running the release migrator, as the migrator role, for this exact commit:

```sh
RELEASE_COMMIT_SHA=79ad59a node scripts/release-migrate.js --apply
echo $?          # 0 = applied and ledgered
```

Then deploy. If you deploy first, the new endpoints answer 500 until the migration runs.

---

## 4. Staging commissioning — what I need you to run

With the Member grant in place I can do these myself. Until then:

```sh
scripts/preflight.sh ; echo $?            # 0 = safe to push. READ THE EXIT CODE
git push                                  # a separate command, a separate decision
scripts/smoke-staging.sh <sha> ; echo $?  # refuses a production host by name
```

Never chain a verification and a push. Never pipe a verification through `head`, `tail` or `grep`
and treat what you see as the result — the exit status is the verdict.

---

## 5. Credential and backup items still outstanding

Carried from 2026-12-03 and **not** done. I have not attempted any of them and will not without
your instruction.

| Item | Status |
|---|---|
| Revoke the exposed GitHub PAT | outstanding |
| Rotate `TRIGGERS_SECRET`, `PLAYBOOKOS_WEBHOOK_SECRET`, `ENGAGEMENT_SECRET` | outstanding |
| Rotate the production Postgres password | outstanding |
| Staging-specific `ADMIN_PASSWORD` | outstanding — staging currently accepts the production one |
| `${{ secret(32) }}` on production secrets | outstanding — this is why staging inherited real values |
| Restore rehearsal with a measured duration | outstanding — needs the Railway grant |

---

## 6. SAM.gov registration — 24 days

**UEI `GW4MAZJHFV44`, CAGE `0P2Q9`, expires 2026-12-30.**

Everything on this list is worthless if the registration lapses. An expired registration makes
ABIOZEN ineligible for award, and renewal is not instant.

---

## 7. Two things awaiting your word, not your keystrokes

- **The INTEK letter.** Written, contacts verified where verifiable, CAGE corrected, your approved
  recurring-supply framing included. Not sent. The approved signature is
  *Naren B, Director, ABIOZEN LLC, naren@abiozen.com, Chicago, Illinois, United States*.
- **The DoD consent banner on DIBBS.** The authoritative closing time for `SPE4A627T226M` sits
  behind a Warning-and-Consent acceptance at
  `https://www.dibbs.bsm.dla.mil/rfq/rfqrec.aspx?sn=SPE4A627T226M`. I have not clicked it, because
  accepting terms on your behalf is yours to authorize. Opening that link yourself takes seconds.

---

## What I did NOT do, so you are not surprised

- No production deploy, and no deployment authorization requested — see the GO/NO-GO.
- No credential rotation, and no credentials requested or displayed.
- No external communication: nothing was sent to INTEK, Microset, NAVSUP or anyone else.
- No government submission, and no financial commitment.
- The production SAM harvester was not activated and no manual harvesting was done beyond one
  bounded, counted sweep of **22 calls** against the public sam.gov search index, which spends no
  `SAM_API_KEY` budget.
- No live employee records were modified.
