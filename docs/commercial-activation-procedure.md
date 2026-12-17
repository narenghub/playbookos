# Founder actions — commercial activation

Owner directive 2026-12-13 item 6: "Provide the exact authenticated browser procedure for any
required founder action."

Every action below runs through a route that **already exists** and is behind `authMiddleware` +
`adminOnly`. Nothing here needs a shell, a database client, an SSH key or a token pasted anywhere.
Sign in once at `https://playbookos-staging.up.railway.app` and the session cookie carries through
all of them.

There is no action in this document that sends anything. External commercial communication remains
on HOLD.

---

## Why these are yours and not mine

Three of the five cannot be done from an engineering session, and the reasons differ:

- **The objective** carries an autonomy tier and an approval policy. `src/lib/schema-ready.js` is
  explicit that this is a governance decision and deliberately does NOT block a boot on it, because
  blocking a deploy on a missing objective pushes whoever is on call to seed it blindly to get the
  server up — which manufactures the unconsidered decision the control exists to prevent.
- **The stops** are recorded against an actor. Recording them as you, from here, would mean
  generating an administrator token, which your standing instruction forbids and which would make
  the audit trail say a person decided something a process decided.
- **The production ceiling** is production configuration, which is outside the standing
  authorization for routine work. An automatic safety check already refused the write when I
  attempted it, and I did not route around it.

---

## 1. Create the commercial objective

The discovery worker opens every firing against one objective id, by literal string. Without the
row it refuses to read anything — correctly, but silently.

**Browser:** sign in, open DevTools → Console, paste:

```js
await fetch('/api/office/mandate/objectives', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  credentials: 'include',
  body: JSON.stringify({
    id: 'obj-abiozen-commercial-pipeline',
    objective: 'Discover, qualify and replenish commercial prospects for Abiozen LLC from public '
             + 'sources, read-only, filing every finding for human review, with all external '
             + 'communication held.',
    priority: 'P1',
    autonomyTier: 'supervised',
    approvalPolicy: 'all_consequential',
  }),
}).then(r => r.json())
```

`autonomyTier: 'supervised'` and `approvalPolicy: 'all_consequential'` are the most restrictive
values that still permit read-only discovery, copied from the federal objective rather than
loosened. They are the ones that are safe to relax later; the reverse is not true.

Expect HTTP 201 and `{ ok: true, objective: { id: 'obj-abiozen-commercial-pipeline', status: 'draft', … }, created_by: '<you>' }`. A repeat call answers 409 `objective_exists` rather than creating a second one.

**A draft grants nothing.** `resolveObjectiveContext` refuses any objective that is not active, so
the worker will keep refusing until step 2.

## 2. Activate it

```js
await fetch('/api/office/mandate/objectives/obj-abiozen-commercial-pipeline/activate', {
  method: 'POST', credentials: 'include',
}).then(r => r.json())
```

Expect `{ ok: true, objective: { status: 'active', … }, activated_by: '<you>' }`. A wrong id answers 404 `no_such_objective` rather than succeeding quietly.

What activating grants, in full: read-only reading of PUBLIC pages on a schedule, inside a run that
can be stopped and metered, filing candidates for a person to review. Nothing is sent, submitted or
committed by this.

## 3. Import the first-20 prospects

```js
await fetch('/api/office/commercial/import-first20', {
  method: 'POST', credentials: 'include',
}).then(r => r.json())
```

No body. The dataset is committed code, so there is nothing to paste and nothing to get wrong, and
what gets written is reviewable in git rather than in a payload. With exactly one active objective
the route finds it; with more than one it refuses and names them rather than picking the earliest.

Expect per-table created-vs-existing counts:

```
organizations: { created: 14, existing: 0 }
contacts:      { created: 16, existing: 0 }
drafts:        { created: 10, existing: 0 }
prospects:     { created: 16, existing: 0 }
sent: 0
```

**Run it twice.** The second answer must read `created: 0` with the same totals. That is what makes
idempotency checkable from the response alone — a route answering `{ok: true}` both times is
indistinguishable from one quietly duplicating everything.

Four organisations are imported with no address and no draft. Van Andel Institute states outright
that researchers must supply their own neat chemical standards and isotopically labelled internal
standards — the clearest statement of the need in the whole sweep — and its address is obtainable
only by decoding an obfuscated link. A decoded address is a good guess, not something the
institution published.

## 4. Record the three communication stops

Each is a separate call. `reason` must be at least ten characters.

```js
for (const scope_key of ['governed-rfq-release', 'demand-pipeline', 'legacy-commercial-offer-email']) {
  console.log(scope_key, await fetch('/api/autonomy/stops', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({
      scope_type: 'workflow',
      scope_key,
      reason: 'External commercial communication remains on HOLD per founder directive 2026-12-13.',
    }),
  }).then(r => r.json()));
}
```

All three are storable — verified against the real `validate()`, which refuses a scope key outside
the registered vocabulary on the grounds that it "matches nothing, so this stop would protect
nothing". A near-miss typo is refused, so a stop that appears to save has saved.

`demand-pipeline` also covers the new discovery worker, which runs under that workflow
deliberately rather than inventing a fourth scope.

Read them back with `GET /api/autonomy/stops`.

## 5. Two Railway variables

These are the only actions not in the browser application.

**Staging — start the worker.** Railway → Playbook OS → `staging` → playbookos → Variables:

```
COMMERCIAL_DISCOVERY_ACTIVATED = 1
```

`server.js` runs in both environments, so an ungated schedule would have started reading pages in
production the moment it deployed. The flag is how staging gets a worker without production
acquiring one by deployment. Until it is set, the boot log says so and names what to set.

**Production — the authorized ceiling.** Railway → `production` → playbookos → Variables:

```
LLM_AGGREGATE_DAILY_CAP_USD = 18
```

Still unset. Production therefore falls back to the $20 pilot figure against an authorized $18
share, and the staging `2` does not partition anything on its own — the split exists only if the
variable is set in both. `GET /api/office/mandate` reports the figure that actually binds and where
it came from, so this is checkable rather than inferable.

Do not open the **Details** pane or any variable view that renders secret values in plaintext.
Setting these two needs neither.

---

## What happens on its own after step 5

The worker fires once daily at 05:10 UTC. Once a day is forced rather than chosen:
`beginObjectiveRun`'s derived intent key is a UTC **day** slot, so a second firing on the same day
declines as a duplicate. It was first wired twice daily, and the second firing would have declined
every day while logging a line that reads like a normal outcome.

Most firings should do nothing and say why. Replenishment only runs when the number of owned
prospects with no draft yet falls below 25 — a prospect already written to is worked, and counting
it would keep the pipeline looking full while there was nothing left at the top of it.

When it does run it reads at most twelve public pages, one hop from five committed core-facility
index pages, same host only, every request reserved against the day's allowance **before** it is
made. Findings go to `discovery_candidates` with the sentence that caused them, for you to accept or
reject. Nothing crosses into the sendable directory without that.

Check it with:

```sql
SELECT url, basis, status, times_seen, left(evidence, 120) AS evidence
  FROM discovery_candidates ORDER BY last_seen_at DESC;
```

`basis` is one of two strengths, and the distinction matters: `requirement_stated_on_page` means the
page states the customer supplies or pays for standards, and `standards_use_stated_on_page` means it
states only that standards are used in its methods. The second is commercially relevant — a core
consuming labelled standards is buying them from somebody — but it is an inference about
procurement, not a published requirement.

## What is still not done

- **No Apollo credential in staging.** Removed on 2026-12-02 under the isolation policy and not
  reinstated. Apollo keys are endpoint-scoped but credits are account-level and `credits_used` is
  returned on every call and persisted nowhere, so a staging key would spend the same pool with no
  record. Metering first.
- **The 582 LinkedIn-sourced contacts** carry a synthesised `@linkedin.import.invalid` address and
  cannot be written to at all.
- **The public BIO profile** still claims analytical QC testing, which the Buffalo Grove laboratory
  cannot yet support. Outbound drafts no longer claim it; that page is not mine to change.
