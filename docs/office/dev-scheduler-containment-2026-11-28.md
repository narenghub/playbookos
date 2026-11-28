# Development containment change record — the office scheduler scopes

Owner directive 2026-11-28: *"I approve resuming only the explicitly reviewed development scheduler
scopes necessary for this demonstration. Record every containment change, its reason, affected scope
and rollback procedure. Do not remove global safeguards or resume unrelated workflows."*

**Database:** the isolated development Postgres in Railway project `playnexa-m7-dev`
(`a3d1f2d7-cf15-4feb-a079-e1539eaad77f`), private host `postgres-pq2k.railway.internal`, identified
as DEVELOPMENT by content through `scripts/lib/db-identity.js`. **This record applies to that
database only.** Production's three STOP rows are not present there, which is part of how it is
identified.

## Why anything has to change

`scripts/m7-dev-seed-containment.js` writes one `workflow` STOP per cron — 45 of them — and verified
that all 45 are halted while the worker is not. That is the right default, and it has one
consequence that is easy to miss: **the office initiator is itself one of those 45.** A scheduler
started under full containment fires and refuses, forever, and "the office did nothing" would look
like a bug in the office rather than the control working exactly as configured.

So the four reviewed office scopes are resumed, and the other 41 are left stopped.

## The change

Four rows removed from `autonomy_stops`, all of `scope_type = 'workflow'`:

| scope_key | what it does | why it is needed |
|---|---|---|
| `office-scheduled-initiation` | weekdays 06:00 America/Chicago; starts a run per due objective | autonomous objective initiation — the demonstration's first requirement |
| `office-cycle-advance` | every `OFFICE_CYCLE_TICK_SECONDS` (45s default) | advancement; a cycle needs many phases, and one phase per weekday would take six weekdays |
| `quarter-hourly-office-recovery` | `7,22,37,52 * * * *`; reaps stale runs | recovery and duplicate prevention |
| `office-monitor` | every 5 minutes; writes `office_monitor_alerts`, sends nothing | monitoring; `office/monitor.js` holds no transport at all |

**Nothing else is touched.** Specifically preserved:

- the other 41 `workflow` stops, which halt every provider-calling cron (CEO briefing, LinkedIn,
  Apollo, procurement, SEO, growth, email engine, WhatsApp and the rest) at the `withAlerts`
  chokepoint before any body runs;
- every `global` and `capability` stop, none of which is altered — a global stop would halt the
  worker too, and `m7-dev-seed-containment.js` asserts none exists;
- the `capability` scope `office.advance`, which the advancement tick checks as its own second line
  in addition to the static cron scopes.

## Second line of defence, independent of these stops

The scheduler service carries **no provider credentials at all**, and
`scripts/dev-office-scheduler.js` refuses to start if any of `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
`RESEND_API_KEY`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `APOLLO_API_KEY`,
`LINKEDIN_ACCESS_TOKEN`, `GOOGLE_REFRESH_TOKEN` or `STRIPE_SECRET_KEY` is set. A credential that is
not in the environment cannot be spent by a path nobody reviewed, which is a stronger statement than
a STOP that a future change could lift.

It also refuses to start if any active objective belongs to a company that is not marked
`is_synthetic`, checked against the database rather than against how the fixture was created.

## Rollback

Restoring full containment is one command against the development database, and it is the same
script that established it:

```sh
M7_5_DEV_CONFIRM=yes DATABASE_URL=<isolated dev> node scripts/m7-dev-seed-containment.js
```

It is idempotent and writes one stop per cron in `autonomy.CRON_SCOPES`, so it re-halts the four
resumed scopes and leaves the other 41 as they are. Its own verification then re-asserts that all 45
are stopped, that the worker is not, and that no global stop exists — so the rollback is confirmed
by asking `checkStopped()` the same question the runtime asks, not by counting rows.

To halt only the office while leaving the rest alone, stop the four scopes by name; each is in
`CRON_SCOPES`, which is what makes them individually stoppable.

Stopping the scheduler service itself is not a rollback of this change: the STOPs are database state
and survive it. Both are needed to return to the seeded posture, and the script above is the one
that does it.

## Applied

| when | action | by |
|---|---|---|
| 2026-11-28 — see `autonomy_events` | four scopes resumed | development session, under the directive quoted above |

`autonomy.resume()` writes to `autonomy_events`, so the change has a durable record in the database
independent of this document. That record, not this file, is the evidence.
