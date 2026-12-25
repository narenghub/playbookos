# Owner checklist — protective release `72093e9f7a9ddc50c34748d28e33a88b1983bf67`

Four items. Three are yours; the fourth is mine once the first three pass.
**Engineering review is complete. Nothing below changes a policy, lifts a hold, or mounts a route.**

---

## 1 — Backup (do this immediately before authorizing the deploy)

`railway.app → project → Postgres → Backups → create → download`

Confirm back: **the snapshot's timestamp, and that the download finished.**

Why it is first and why it is not optional: the deploy runs the 84-step chain as a pre-deploy
command, so migration 84 lands on production before the new code starts. Railway's backup is a
snapshot with **no point-in-time recovery between it and the migration**
(`docs/deploy/migration-risk-report.md:157`).

⚠️ **The rollback I proved today is not a backup.** It is reversible SQL verified on a disposable
database — schema returns to baseline, the canary row in `orders` survives, the chain re-applies.
It protects the *shape*, not your rows. Do not treat 26/26 as data protection.

---

## 2 — The 15 hold scopes and the audit history

### Why the browser returned `Unauthorized`

Not a permission problem, and nothing to bypass. `authMiddleware` reads **only**
`Authorization: Bearer <token>` (`src/lib/core.js:43`) — there is no cookie path. A browser tab
sends cookies, never that header, so typing any `/api/...` URL returns `Unauthorized` however
signed-in you are. The SPA holds the token and sets the header itself.

### First try the UI, because the endpoint itself is tenancy-free

`GET /api/autonomy/stops` calls **no company resolver** — verified in source. The tenant refusal you
hit comes from `resolveCompanyForReadSession()`, which resolves only when *exactly one* active
company exists and refuses otherwise (`src/api/routes.js:6654`); two exist. The stops route never
calls it.

So: open **Operating Policies** (🛡️ in the nav) in the signed-in app and look for the holds /
communication-hold section. ⚠️ **I could not determine whether that section renders while other
widgets on the screen are refusing** — that needs a signed-in session I do not have. If the holds
are listed, item 2 is done and no SQL is needed.

### If they are not listed, the fallback is SQL

```sql
SELECT scope_type, scope_key, reason, set_by, set_at
  FROM autonomy_stops ORDER BY scope_type, scope_key;
```
Expect **15 rows**, including `company:abiozen`, `capability:email.send`, `capability:whatsapp.send`.

```sql
SELECT at, action, scope_type, scope_key, reason, actor
  FROM autonomy_events
 WHERE at > TIMESTAMPTZ '2026-12-24 18:00:00+00' ORDER BY at;
```
Expect **no rows**. `action` is `STOP`/`RESUME`, written by the trigger, so a hold changed in a
database console still appears — attributed `actor = 'sql-break-glass'`. This is the only source
that shows a hold that was *lifted*; the first query cannot, because the row is gone.

---

## 3 — Zero actual sends

### Email, grouped — a count cannot classify a send

```sql
SELECT COALESCE(outcome,'(NULL — pre-ledger, unknown)') AS outcome, COUNT(*) AS rows,
       MIN(sent_at) AS earliest, MAX(sent_at) AS latest,
       COUNT(provider_message_id)   AS with_provider_id,
       COUNT(provider_responded_at) AS with_provider_response
  FROM email_log GROUP BY 1 ORDER BY 1;

SELECT outcome, stop_scope, transport, sent_at
  FROM email_log WHERE sent_at > TIMESTAMPTZ '2026-12-24 18:00:00+00' ORDER BY sent_at;
```

Only **`PROVIDER_ACCEPTED`** and **`OUTCOME_UNKNOWN`** may have left — the ledger names that group
explicitly so "sent" is never computed by excluding whatever somebody remembered to exclude.
`BLOCKED` rows must name a `stop_scope`, and **a `BLOCKED` row is the system working**: a refusal
that was recorded. `outcome IS NULL` means *unknown*, not *nothing* — legacy rows are deliberately
unbackfilled.

### WhatsApp — separate table, separate vocabulary

```sql
SELECT CASE WHEN status LIKE 'stopped_by_policy:%' THEN 'BLOCKED BY POLICY'
            ELSE COALESCE(status,'(null)') END AS kind,
       COUNT(*) AS rows, MAX(sent_at) AS latest
  FROM whatsapp_log GROUP BY 1 ORDER BY 1;
```

A WhatsApp refusal is **a row**, not an absence, so counting rows counts refusals as sends. Anything
reading `queued`, `pending` or carrying a Twilio id in the window is a real attempt.
⚠️ `whatsapp_log.sent_at` is **TEXT** (`src/lib/db.js:714`), so that date filter is a string
comparison — read the dates rather than trusting it.

### Drafted vs delivered

```sql
SELECT direction, COUNT(*) AS rows, MAX(created_at) AS latest
  FROM inquiry_messages GROUP BY direction ORDER BY direction;
```
`outbound_pending` is drafted; `outbound` is delivered. A draft-only path may create the first and
must never create the second.

### Provider dashboards — where the ledger cannot reach

Every query above reads **our own records**. A send that left without a row would not appear in any
of them. Two dashboards close that, and only you can open them:

- **Resend** → Emails/Logs, filtered to **24 Dec 18:00 UTC onward**. Expect none.
- **Twilio** → Monitor → Logs → Messaging, same window. Expect none.

If either shows traffic our ledger does not, **stop** — that is a send outside the recorded path,
and it matters more than anything else on this page.

---

## 4 — Deploy, on your word (mine to run)

Production first, worker API second, same SHA, every exit code read bare and nothing chained.

```sh
git push origin pilot/supervised-inquiry-draft          # the SHA must exist on origin first
# → playbookos          @ 72093e9f7a9ddc50c34748d28e33a88b1983bf67
scripts/wait-for-deploy.sh 72093e9f ; echo $?           # exact, by commit — never uptime
# → playbookos-worker-api @ the identical SHA (parity)
scripts/smoke-deployed.sh 72093e9f ; echo $?            # separate command, separate decision
```

Then, before I report success: `/health` shows that commit with `db: connected` and
`schema: ready`; **the 15 hold scopes re-read and unchanged**; the route still unmounted; no send,
no spend, no transaction. Any non-zero exit or any changed hold and I stop and report rather than
retry.

---

## P5 — separate, and not authorized by this

The supervised path now honours a hold on the grant's own company. `company:abiozen` is held, so a
supervised draft for abiozen is **refused today, correctly**. No lift, exception or policy edit is
authorized by this checklist or by the deployment.

Tomorrow's steps are prepared in `docs/deploy/supervised-acceptance-plan.md` and are **not to be
executed**. They cannot run against abiozen until you choose one of the three options set out there,
and that choice is a separate decision from this release.
