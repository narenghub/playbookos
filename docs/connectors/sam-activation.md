# `sam_sgs` — activation, alternatives, restrictions, failure handling, rollback

**Status:** seeded `activated: false`. Activation is an owner ruling, not a deploy step.
**Last measured:** 2026-12-01.

---

## 1. What is actually running today

Federal opportunity discovery reads **`https://sam.gov/api/prod/sgs/v1/search?index=opp`** — the
JSON backend of the SAM.gov web UI. Attachments come from
**`https://sam.gov/api/prod/opps/v3/opportunities/{noticeId}/resources`** and
**`.../resources/files/{resourceId}/download`**.

All three work. All three are **undocumented**. They are not a published interface, carry no
deprecation policy, and can change a field name or disappear on any morning with no notice.

Measured behaviours that are not guessable and are load-bearing:

| Behaviour | Consequence of not knowing it |
|---|---|
| Serves `application/hal+json`; returns **406** to `Accept: application/json` | The whole harvest fails |
| Closing date is `responseDateActual \|\| responseDate`. **There is no `responseDeadLine`** | Every notice reads as having no deadline → "zero open opportunities", which looks like a quiet week |
| `psc` filters; **`pscCode` is silently ignored** and returns the entire 45,190-record index with HTTP 200 | Tens of thousands of unrelated notices ingested, reported as a record run |
| Attachment list is **double-nested** (`_embedded.opportunityAttachmentList[].attachments[]`) | Reads as undefined → "no attachments", indistinguishable from a notice that has none |
| Download URL needs the trailing `?&token=` the web UI sends | Downloads fail |

Every one of those is encoded with a guard and a test, and three of them were real defects during
this work.

---

## 2. The exact activation requirement

Activating `sam_sgs` means accepting one specific risk, in one sentence:

> **Federal opportunity discovery depends on an interface SAM.gov has not published and owes us
> nothing about.** If it changes, discovery stops until the code is corrected.

What is already true, so that the risk is bounded:

- **It fails loudly, not quietly.** A renamed envelope, a missing deadline field across a whole
  page, a notice with no id, or an implausible record count each **throw and stop the run** rather
  than producing an empty harvest. The failure mode this is designed against is not an outage —
  it is a successful-looking run that found nothing.
- **It is rate-respectful.** One request per filter per page, descriptions fetched only for notices
  we do not already hold one for, a per-notice attachment ceiling of 20 and a 400 ms pause between
  downloads. A first run pays for the backlog; after that a three-hourly harvest fetches a handful.
- **Nothing it returns is trusted as instruction.** Document contents are data.
- **It writes through the existing importer**, so deduplication, amendment detection and rejection
  are the same code the manual CSV path uses.

**To activate:** set `activated: true` on the `sam_sgs` row in `source_connectors`. No code change.
It is a one-line ruling precisely so it can be reversed the same way.

---

## 3. The official alternative, and what it costs

**`https://api.sam.gov/opportunities/v2/search`** — the documented, supported GSA API.
Implemented in `src/lib/connectors/sam-official.js`.

| | Undocumented SGS | Official API |
|---|---|---|
| Support | none | GSA-published and versioned |
| Auth | none | `api_key` **required**; no anonymous mode |
| Date range | not required | **`postedFrom` + `postedTo` mandatory**, `MM/dd/yyyy`, max 1 year |
| NAICS / PSC | `naics` / `psc` | `ncode` / `ccode` |
| Closing date field | `responseDateActual \|\| responseDate` | **`responseDeadLine`** |
| Attachments | `/opps/v3/.../resources` | not covered by this endpoint |
| Rate limit | unstated | daily, by account type — **not published on the GSA page; must be read from the SAM.gov account** |

Three things follow, and they are why the official route is not simply a drop-in:

1. **There is no "everything currently active" query.** The harvest must carry a posting-date
   window and page it. That is a different harvest shape, not a different URL.
2. **The field names differ.** `responseDeadLine` is the documented spelling and returns nothing on
   the SGS route — a probe written that way during this work reported zero open opportunities, and
   nothing threw. Each route now has its own `deadlineOf`, and a test asserts each spelling fails
   on the other route.
3. **Attachments still come from the undocumented route.** The official opportunities endpoint does
   not serve them, so document acquisition cannot be moved off SGS by obtaining a key. That
   dependency remains either way, and this document should not be read as saying otherwise.

Notice-type codes: GSA documents `a` (Award Notice) and `o` (Solicitation). The others — `k`
Combined Synopsis/Solicitation, `p`, `r`, `s` — are conventional and **unverified here**, because
verifying them needs a key. `buildSearch` refuses an unconfirmed code unless the caller passes
`allowUnconfirmedPtype: true`, because a wrong `ptype` does not error: it returns fewer records,
which looks exactly like a quiet week.

**The key is a secret in a query string.** Every URL built for this route contains it, so an error
message quoting the failing URL would put it in logs. `redact()` exists for that and the builder
never reads `process.env`.

---

## 4. Failure handling, as built

| Failure | What happens | What it is NOT allowed to do |
|---|---|---|
| HTTP error or timeout on search | run throws, `source_sync_runs` records the failure | report a successful empty harvest |
| Envelope renamed | throws, naming the keys actually seen | ingest zero rows silently |
| Whole page missing the deadline field | throws — one record missing it is ordinary, a page is a rename | mark every notice non-biddable |
| Filter ignored (`≥5,000` records for one code) | throws, refusing to ingest the index | report a record-breaking run |
| Record with no notice id | throws — the dedupe key is absent | insert a perpetual duplicate |
| Attachment list renamed | throws | report "no attachments" |
| One attachment 404s or times out | that attachment recorded as failed, **run continues** | lose the nine that worked |
| PDF has no text layer | recorded with the reason, counted as unread in coverage | count as "no requirements found" |
| Amendment gap in the chain | coverage reports it loudly | show a superseded closing date as current |
| Route withdrawn entirely | discovery stops, workflow watchdog raises a stale-workflow alert within 2× cadence | leave the board looking current |

The last row is the one that matters most, and it is why `src/lib/workflow-health.js` exists: the
original incident in this project was not a crash, it was **green monitors over a dead workflow**.
`/health` proving the server is alive is not evidence that discovery is running.

---

## 5. Rollback

| Scenario | Action | Effect |
|---|---|---|
| Discovery misbehaving | set `activated: false` on `sam_sgs` | harvest stops; stored opportunities, documents and assessments are untouched |
| Schema rollback needed | `opportunity_schema.ROLLBACK_ORDER` drops `opportunity_documents` first | no orphan rows; `federal_opportunities` survives |
| A bad harvest ingested wrong rows | rows carry `source` and a batch id | the batch is identifiable and reversible without touching manual imports |
| A document was replaced upstream | re-fetch **supersedes**, never overwrites | the version a bid decision was taken against survives for audit |
| Code rollback | revert the branch; the connector row stays inactive | nothing re-enables itself on deploy |

Deliberately **not** reversible by rollback: a human deadline confirmation and an activated
capability. Both are records of a person's judgement, and a deploy must not be able to erase or
re-assert one.

---

## 6. What the owner has to decide

1. **Activate `sam_sgs`, accepting the dependency in §2?** It is what works today, and attachment
   retrieval depends on it regardless of a key.
2. **Obtain a SAM.gov API key** (Account Details page in SAM.gov). It moves *discovery* to a
   supported interface and leaves *attachments* where they are. Also needed: the daily rate limit
   for the account type, which GSA does not publish and which decides whether a three-hourly
   windowed harvest fits inside it.
3. **Confirm the `ptype` codes** on the first run against a key, by comparing a filtered count to
   an unfiltered one on the same window.

None of the three is a code change. All three are recorded here so the next person inherits the
reasoning rather than the conclusion.
