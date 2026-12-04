# Least-privilege staging identity — prepared, NOT created

Owner directive 2026-12-04 16:23: *"Prepare a temporary, least-privilege staging identity for
authorized workflow validation, with explicit company scope, expiry and revocation. Do not request
my personal administrator password or copy production credentials."*

**Status: PREPARED ONLY. Nothing has been created on staging.** Creating it is a separate
authorization.

---

## ⚠ Two of the four requested properties cannot be expressed in the current schema

Measured against the live schema, not assumed:

| Requested | Available? | Evidence |
|---|---|---|
| Least privilege | **Yes** — via `users.role` | role is the permission scope |
| Revocation | **Yes** — `is_active = 0`, one UPDATE | the auth path checks it |
| **Explicit company scope** | **NO** | `users` has **no `company_id` column** |
| **Expiry** | **NO** | `users` has **no expiry column** |

**Why company scope is absent, and what currently stands in for it.** The federal routes resolve a
tenant by requiring that **exactly one company is active**. Their refusal says so directly:

> *"2 active companies exist and this system has no user-to-company mapping, so which one this
> person may see is UNKNOWN. Refusing rather than showing a tenant that may not be theirs."*

So scope today is a property of the **database**, not of the user. A second active company does not
narrow a user's view — it makes every federal route refuse for everyone. That is safe, and it is
also not what "explicit company scope" means.

I am not going to describe an identity as company-scoped when nothing on it carries a company, or
as expiring when nothing expires it. Either would be a label standing in for a property — the exact
defect class this week's work has been closing.

---

## What can be created today, honestly described

A **role-scoped, manually revocable** staging identity, with expiry enforced by a calendar
commitment rather than by the system:

1. **A `users` row** on staging: a distinct email (for example `staging-validation@abiozen.test`),
   `is_active = 1`, and the **narrowest role that can exercise the workflow**. From the route
   middleware, `write` suffices for assignments, proposals and verification tasks; `owner` is
   required only for approval and submission — **which is precisely what a validation identity
   should not be able to do**, so `write` is the correct choice and the approval path stays with
   the owner.
2. **No password set by me.** The row is created with `password_hash` NULL and an `invite_token`,
   so whoever uses it sets their own password through the existing invite flow. **I will not
   generate, receive, transmit or display a password**, and the owner's administrator password is
   not involved.
3. **Revocation** is one statement, by explicit id:
   `UPDATE users SET is_active = 0 WHERE id = '<the id>';`
4. **Expiry** must be a diary commitment — a date on which step 3 is run — until a column exists.

## To make the requested properties real

Two additive, nullable columns on `users`, and the checks that read them:

- `company_id text REFERENCES companies(id)` — and `req.ctx.companyId` resolved from it when
  present, falling back to the current single-company rule. **This also removes the standing
  single-tenant constraint**, which is worth more than the staging identity itself.
- `access_expires_at timestamptz` — checked in the same place as `is_active`, so an expired
  identity fails the same way a revoked one does.

Both are schema changes to RC-A and need their own authorization and migration. Recorded as a
recommendation, not done.

---

## What was NOT done

- No identity created on staging or anywhere else.
- No password requested, generated, handled or displayed.
- **No production credential copied.** Staging isolation is untouched.
- No schema change made.
