# Production hold and send evidence — the read-only procedure

**Written 2026-12-25 for the supervised-draft release. Read-only throughout: every statement
below is a `SELECT`. Nothing here needs a credential handed to anyone, a new route, or a
change to any setting.**

⚠️ **This supersedes an earlier procedure I gave that was wrong in two ways.** It said
`COUNT(*) FROM email_log` would show whether anything was sent, and it said `email_log`
carries `status` and `error_message` as the way to tell a send from a refusal. A count cannot
classify anything, and while those two columns do exist (`src/lib/db.js:401-402` adds them),
they are **not** the column the send semantics live in. The real vocabulary is `outcome`, and
it is constrained in the database. The corrected statements are below.

---

## 1. What the tables actually record

Read from the schema, not from memory.

### `email_log` — the outbound ledger

`src/lib/outbound/ledger-schema.js` defines the vocabulary and enforces it with CHECK
constraints, so these are database facts rather than conventions:

| `outcome` | meaning |
|---|---|
| `PREPARED` | built, never handed to a provider |
| `BLOCKED` | refused by a stop. **Must** name `stop_scope` — `email_log_blocked_needs_scope` rejects a BLOCKED row without one |
| `CLAIMED` | claimed for sending |
| `PROVIDER_ACCEPTED` | the provider accepted it. **Must** carry `provider_responded_at` — `email_log_accepted_needs_time` |
| `PROVIDER_REJECTED` | the provider refused it |
| `OUTCOME_UNKNOWN` | handed over, answer never established |
| `RECONCILED` | settled after the fact |

The module names two groups explicitly, and the comment on the first says why:

- **`MAY_HAVE_LEFT = ['PROVIDER_ACCEPTED', 'OUTCOME_UNKNOWN']`** — *"so 'sent' is never computed
  by excluding the states somebody remembered to exclude."*
- **`DEFINITELY_NOT_SENT = ['PREPARED', 'BLOCKED', 'PROVIDER_REJECTED']`**

⚠️ **`outcome IS NULL` means "we do not know", not "nothing happened".** Legacy rows predate the
ledger and are deliberately left NULL — the module's comment: *"back-filling an outcome onto a
historical row would invent a fact."* A NULL row is neither evidence of a send nor evidence of
none. It must be reported as unknown, and the dates tell you whether it is in the window you
care about.

### `whatsapp_log` — a separate table, a separate vocabulary

WhatsApp does not appear in `email_log` at all. `src/lib/whatsapp.js` writes `whatsapp_log`,
whose `status` is free text, not a constrained enum:

- a blocked attempt is recorded with **`status` beginning `stopped_by_policy: `**, followed by
  the scope and reason that refused it (`whatsapp.js:13`)
- a provider attempt records `pending`, then Twilio's own value (commonly `queued`) or `error`
  with the message

So a WhatsApp refusal **is logged as a row**, not as an absence. Counting rows would count
refusals as sends.

### `autonomy_stops` — the holds, and their audit

`autonomy_stops` holds the live stops. Every INSERT, UPDATE and DELETE also writes the audit
trigger `trg_autonomy_stops_audit` (`src/lib/autonomy.js:118-121`), so a stop added or lifted
by hand in a console is visible after the fact even though it takes no lock.

---

## 2. The statements

Run as yourself, against production, in whatever read-only interface you already use. In order.

### 2a. The exact active hold scopes

```sql
SELECT scope_type, scope_key, reason, set_by, set_at
  FROM autonomy_stops
 ORDER BY scope_type, scope_key;
```

Expected: **15 rows**, and the three that matter for this release present and unchanged —
`company:abiozen`, `capability:email.send`, `capability:whatsapp.send`.

The count is the check: if it is not 15, something was added or lifted since the baseline, and
which one matters more than the number.

### 2b. Whether any hold changed since the protective release

```sql
SELECT at, action, scope_type, scope_key, reason, actor
  FROM autonomy_events
 WHERE at > TIMESTAMPTZ '2026-12-24 18:00:00+00'
 ORDER BY at;
```

Expected: **no rows.** `action` is `STOP` or `RESUME`, written by the trigger rather than by the
route handler — which is the point: a hold added or lifted straight in a database console still
lands here, and is attributed **`actor = 'sql-break-glass'`** because the trigger falls back to
that when no `autonomy.actor` setting was supplied (`src/lib/autonomy.js:104`). So this statement
distinguishes a change made through the application from one typed by hand, and it is the only
one that shows a hold that was *lifted* — 2a cannot, because the row is gone.

### 2c. Email — grouped by outcome, never counted

```sql
SELECT COALESCE(outcome, '(NULL — pre-ledger, unknown)') AS outcome,
       COUNT(*)                                          AS rows,
       MIN(sent_at)                                      AS earliest,
       MAX(sent_at)                                      AS latest,
       COUNT(provider_message_id)                        AS with_provider_id,
       COUNT(provider_responded_at)                      AS with_provider_response
  FROM email_log
 GROUP BY 1
 ORDER BY 1;
```

Read it as: rows under `PROVIDER_ACCEPTED` or `OUTCOME_UNKNOWN` are the only ones that may have
reached anyone. `with_provider_id` and `with_provider_response` are the corroborating provider
evidence — an accepted row with neither is a row to ask about.

### 2d. Email — anything at all since the baseline, with its scope

```sql
SELECT outcome, stop_scope, transport, to_email, subject, sent_at,
       provider_message_id, provider_responded_at
  FROM email_log
 WHERE sent_at > TIMESTAMPTZ '2026-12-24 18:00:00+00'
 ORDER BY sent_at;
```

Expected: either no rows, or rows whose `outcome` is `BLOCKED` with `stop_scope` naming
`capability:email.send`. **A `BLOCKED` row is the system working** — it is a refusal that was
recorded, which is the distinction a count erases.

### 2e. WhatsApp — its own source, blocked attempts separated

```sql
SELECT CASE WHEN status LIKE 'stopped_by_policy:%' THEN 'BLOCKED BY POLICY'
            ELSE COALESCE(status, '(null)') END AS kind,
       COUNT(*) AS rows,
       MIN(sent_at) AS earliest,
       MAX(sent_at) AS latest
  FROM whatsapp_log
 GROUP BY 1
 ORDER BY 1;
```

and, for the window:

```sql
SELECT to_number, message_type, status, sent_at
  FROM whatsapp_log
 WHERE sent_at > '2026-12-24 18:00:00+00'
 ORDER BY sent_at;
```

Expected: nothing, or rows whose `status` starts `stopped_by_policy:`. Anything with `queued`,
`pending` or a Twilio id in the window is a real attempt and needs explaining.

⚠️ `whatsapp_log.sent_at` is **TEXT**, not `timestamptz` (`src/lib/db.js:714`). The comparison
above works on the default `NOW()` format but is a string comparison, not a date one. If the
window matters precisely, read the rows and judge the dates yourself rather than trusting the
filter.

### 2f. Inquiry messages — drafted vs delivered

```sql
SELECT direction, COUNT(*) AS rows, MAX(created_at) AS latest
  FROM inquiry_messages
 GROUP BY direction
 ORDER BY direction;
```

`outbound_pending` is drafted and not delivered; `outbound` is delivered. The distinction is the
point — a draft-only path can legitimately create the first and must never create the second.

---

## 3. What this procedure cannot tell you

Stated so the evidence is not over-read:

1. **A provider-side send that was never logged.** Every statement above reads our own records.
   If a send left without a row, nothing here would show it. The only authority on that is the
   Resend and Twilio dashboards, which are yours to open, not mine.
2. **`outcome IS NULL` rows stay unknown.** They cannot be resolved from the database, by design.
3. **A hold lifted and re-added between two readings** looks identical to one never touched, in
   2a. 2b is what closes that, and only if the audit table is intact.
4. **`whatsapp_log.status` is free text.** Unlike `email_log.outcome` it has no CHECK constraint,
   so a future writer could record something this grouping does not anticipate. The `LIKE` above
   is the best available classification, not an enforced one.
5. **None of it is live.** It is true as of the moment you run it.

---

## 4. What I have NOT done, and will not

- I have no read-only interface to production from this session, so **I have not run any of
  these.** Every expectation above is written from the schema and the deployed baseline, not
  from a reading.
- I have not asked for a credential, created a route to expose this, or used the admin account.
  A procedure you run yourself is the correct shape for this evidence; one I run with borrowed
  authority is not.
