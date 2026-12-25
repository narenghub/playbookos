# Supervised operational acceptance — the plan for the day after release

**Draft 2026-12-25. Nothing in here is authorized by this document.** It is the sequence to follow
*if* each prerequisite is met, written now so that tomorrow is execution rather than design.

**No policy is lifted here.** `company:abiozen`, `capability:email.send` and
`capability:whatsapp.send` stay exactly as they are through every step below.

---

## Prerequisites — all five, before step 1

| # | Prerequisite | Who | Why it gates |
|---|---|---|---|
| P1 | The release SHA is deployed to **both** services and smoke exits 0 | release | The grant table does not exist on production until the chain runs. Without it every step below 500s |
| P2 | **A fresh Railway backup is taken and downloaded**, immediately before the deploy | Naren | Railway's backup is a snapshot with no point-in-time recovery between it and the migration. The disposable rollback test proves the SQL is reversible; it protects no data |
| P3 | Hold and send evidence read and clear | Naren | Below |
| P4 | The route is **mounted**, as its own reviewed change | release | It is unmounted today. Mounting is a separate act, and it is the only step that makes any of this reachable |
| P5 | A decision on the company hold | Naren | **This is the blocker nothing else removes.** See below |

### P5 — the company hold, stated plainly

The supervised path now honours a hold on the grant's own company. `company:abiozen` is held.
**So a supervised draft for abiozen is refused today, correctly, and the pilot cannot run.**

Three ways forward, and the choice is yours, not mine:

- **(a) Pilot a company that is not held.** Nothing changes, nothing is lifted. The pilot proves the
  machinery, not the abiozen workflow.
- **(b) Decide that a draft-only path may proceed under a company hold.** This is defensible — it is
  what `matchStop` already does for non-consequential work — but it is a policy change to a control
  you set, and it widens what runs under every future company hold, not just this one.
- **(c) Lift `company:abiozen`.** The broadest option and the one I would not recommend first: it
  re-enables every scheduled job for that company, 37 of the 52, not only the draft path.

Until one is chosen, steps 1–6 below can only be run against a non-held company.

---

## The sequence

Each step ends in a decision point. Nothing proceeds on a partial result.

**1 — Confirm the table exists and is empty.**
`SELECT COUNT(*) FROM inquiry_supervised_grants;` → expect 0. A non-zero count before anyone has
used it means the deploy ran something unexpected.

**2 — One proposal, by you, on one real inquiry.**
`POST /api/supervised-inquiry/grants` with `objectiveId`, `inquiryId`, `action: 'prepare_draft'`.
The response carries the nonce **once**. Expect: a row with `approved_by` NULL.

**3 — Prove it cannot run yet.**
`POST /grants/:id/run` with that nonce → expect `409 grant_not_claimable`, grant unconsumed. This is
the two-party rule on production rather than in a test.

**4 — A second admin approves.**
`POST /grants/:id/approve`, signed in as someone who is not you. Expect 200, **no nonce in the
response**, and both humans on the record. Your own attempt → `403 self_approval`.

**5 — Run it once.**
`POST /grants/:id/run`. Expect a draft, `consumed_at` set, and — the thing to actually check —
`SELECT direction, COUNT(*) FROM inquiry_messages GROUP BY direction`: `outbound_pending` may
increase, `outbound` **must not**. Plus `email_log` and `whatsapp_log` unchanged.

**6 — Replay.**
The same nonce again → `409`. Then read the draft and decide whether it is worth sending. **Sending
it is not part of this plan** and is not authorized by it.

---

## Stop conditions

Stop and report, do not work around:

- any `outbound` row, `email_log` row with outcome `PROVIDER_ACCEPTED`/`OUTCOME_UNKNOWN`, or
  `whatsapp_log` row without `stopped_by_policy:` appearing at any point
- any hold scope changing (`GET /api/autonomy/stops`, compare to the pre-deploy reading)
- a grant consumed by a refusal
- a 500 from any endpoint — that is the table or the mount, and guessing wastes the window

## What this plan does not include

Sending anything. Releasing a quotation. Creating an order or recording a payment. Spending on a
model. Lifting a hold. Enabling the scheduler for a held company. Any of those is a separate
decision with its own authorization.
