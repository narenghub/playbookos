# Railway access — exactly what to grant, and what it does not include

Owner directive 2026-12-05 item 1: *"Prepare the exact owner-side Railway access instructions,
including project, environment, service and required permission scope. Do not request credentials
through chat."*

Nothing in this document asks for a secret. **Do not paste a token, password or connection string
into chat, ever — including into a reply to me.** Access is granted inside Railway, by invitation
to an account; the credential never travels through a message.

---

## 1. What is actually blocked without it

These are the only items in the freeze directive that cannot proceed, and the reason in each case
is the same: the value or the row is *in Railway*, and I cannot read it from here.

| Directive item | What it needs | Why it cannot be inferred |
|---|---|---|
| 4 — Uraj's two records | a read of `users` on production | The inventory script is written, gated, and proven against a real Postgres (16 assertions, including that it writes nothing). The **row data** is only in production. |
| 6 — staging commissioning | deploy + variables on `staging` | A procedure can be written blind; an execution cannot. |
| 6 — migration credential not retained | `staging` variable list | The code-side guard is committed and negative-controlled. Whether the **runtime** holds `MIGRATION_DATABASE_URL` is a fact about the environment. |
| 7 — SAM call ceiling | `production` variable value | A finite ceiling is a *value*. I can verify the enforcing code; I cannot verify a number I cannot read. |
| 8 — backup encryption + freshness | backup service config | Same: configuration, not code. |
| 5 — rotation state | variable *fingerprints* | Whether a credential actually changed is observable only against the live variables. |

---

## 2. The grant

Railway's roles are per **project**. There are two projects involved and they are **not the same
database** — item 8 asks for exactly this distinction, so it is stated first:

| Project | Holds | Needed? |
|---|---|---|
| **Playbook OS** | PlayNexa One: the `playbookos` service and its own Postgres | **Yes** |
| the ABIOZEN storefront project | the Django production database that `ABIOZEN_DATABASE_URL` points at | **No — do not grant this** |

### Grant, concretely

- **Project:** `Playbook OS`
- **Role:** **Member**
- **Environments:** `staging` — and `production` **read-only for variables**, if Railway's role model
  in your plan allows that split. If it does not, see §3: production stays ungranted and you run
  four read-only commands yourself.
- **Services within the project:**
  - `playbookos` (the app) — needed for `railway variables`, `railway ssh`, `railway logs`
  - the Postgres service — needed on **staging only**, for the dump rehearsal

Railway sends the invitation to an email address. Use the address you want the audit trail against.

### Why Member and not Admin

Member can read variables, run `railway ssh`, read logs and deploy. It cannot delete the project or
change billing. Nothing in the eight directive items needs Admin, and item 8's backup work is a
read of configuration, not a change to it.

---

## 3. If you would rather grant nothing on production — and the case for that

This is the safer shape and it costs you four commands. **Production access is not required for any
item.** Everything production-side reduces to reads, and reads can be yours.

Run these yourself, paste the **output** (not the variables) back:

```sh
# a. Baseline — is production still on what we think it is?
railway status --service playbookos
curl -s https://one.playnexa.ai/health

# b. Item 7 — the SAM ceiling. NAMES AND LENGTHS ONLY, NEVER VALUES.
railway variables --service playbookos --environment production --kv \
  | grep -E '^SAM_|BUDGET|CEILING|HARVEST' | sed 's/=.*/=<set>/'

# c. Item 6 — does the application runtime hold the migration credential?
railway variables --service playbookos --environment staging --kv \
  | sed 's/=.*/=<set>/' | sort

# d. Item 4 — Uraj's two rows, READ-ONLY. This writes nothing.
#    Note the LOWER(): users.email is uniquely indexed and case-sensitive, so the duplicate is a
#    case variant. `WHERE email = '...'` would find one row and look clean.
railway ssh --service playbookos \
  '/mise/installs/node/22.23.5/bin/node /app/scripts/reconcile-duplicate-employee.js --email <uraj-address>'
```

⚠️ `--service` is **not optional** on `railway ssh`. The linked service in this project is Postgres,
so a bare `railway ssh` opens a shell in the *database* container — no `node`, no `/app`, and the
error reads like a broken deploy. It is not.

⚠️ `node` is not on `PATH` in the `playbookos` container. The absolute path above is why.

⚠️ **Command (d) is not yet deployed.** `scripts/reconcile-duplicate-employee.js` is **absent from
`origin/main` and absent from the deployed commit**. It was introduced on the staging branch. Until
the release lands, run it from a checkout with `DATABASE_URL` set in your own shell instead:

```sh
node scripts/reconcile-duplicate-employee.js --email <uraj-address>
```

I reported this script as "already in production" twice. It is not. That correction is why item 4
says *"Do not confuse the staging branch with production."*

---

## 4. What I will not do with the access

Restating the standing constraints, so the scope of the grant is unambiguous:

- No production migration, no production deploy.
- No credential change, no rotation, no regeneration — including `SAM_API_KEY`, which is already
  configured and is not to be regenerated.
- No modification of any employee record. Item 4 is a **read**; the merge needs separate approval.
- No supplier communication, no government submission, no financial commitment.
- The SAM harvest pause stays in place until activation is authorised, and I will not harvest
  manually around the budget controls.
- The public database proxy stays closed.
- I will not ask for, display or repeat a secret value. Where a variable has to be discussed, it is
  discussed by **name and whether it is set**.

---

## 5. Order to do this in

1. Invite to `Playbook OS` as **Member**, `staging`.
2. Decide production: read-only variables, or §3 and you keep it.
3. Staging commissioning + dump rehearsal proceed without further approval requests (the directive
   authorises this explicitly).
4. Items 4, 7, 8 resolve from the reads — yours or mine.

One operational acceptance report follows, as asked.
