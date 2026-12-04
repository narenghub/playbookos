# PLAYNEXA One: AI cost audit and gateway remediation plan (4 December 2026)

**Scope:** a read-only investigation. Nothing in production was changed. The proposed fix in this
branch is **not merged**. It waits for the owner's approval.

## 1. What the provider says

Source: the Anthropic Console. Read on 4 Dec, data as of about 15:00–19:00 UTC.

| | |
|---|---|
| Key | `PlaybookOS1` (Default workspace) |
| 30-day tokens | **185.07 M input, 1.47 M output** (126 : 1) |
| Model mix | **about 95% Claude Haiku 4.5** by cost; small Opus 4.8 and Sonnet 5 |

Daily cost on the key:

| 23 Nov | 24 Nov | 28 Nov | 30 Nov | 1 Dec | 2 Dec | 3 Dec | 4 Dec (to 15:00 UTC) |
|---:|---:|---:|---:|---:|---:|---:|---:|
| $8.04 | $9.36 | $10.83 | $13.44 | $15.28 | $23.02 | $22.33 | $13.68 |

Haiku alone went from $5.51 (23 Nov) to $22.21 (2 Dec).

A 126 : 1 input-to-output ratio means the spend is input. Something sends large prompts often and
gets short answers back.

## 2. What One records

Both of One's own ledgers were read with SELECT-only queries through the Railway database viewer.

| Ledger | Last 3 days | Comment |
|---|---:|---|
| `llm_spend_log` (`meteredCall`) | **$0.97** | research-agent $0.57, meet-agent $0.25, inquiry-agent $0.09, core $0.05, reorder $0.01 |
| `office_cost_ledger` (`governedCall`) | $0.03 (all time) | |
| Anthropic Console, same key | about **$59** | |

**More than 98% of the spend on this key is not recorded anywhere in One.** That is the first
finding, and it is the reason the cause was hard to find.

Ten modules call `llm.callClaude` directly and bypass the meter:
- `agents/inquiry-triage.js`
- `agents/seo-agent.js`
- `agents/content/classify.js` and `agents/content/generate.js`
- `agents/research-intelligence/classify.js`, `infer-molecules.js` and `outreach.js`
- `sitenex/intake-brief.js`
- two routes in `api/routes.js`: `seo-content` and `admin-instruction`

## 3. Confirmed defect: inquiry triage drafts replies to its own drafts

**Evidence:** One's production logs, 08:03–13:48 CST on 4 Dec. Every 15-minute run logged the same
line:

```
[CRON] inquiry triage — checked=25 labelled=24 drafted=24 skipped=1
```

**Cause:**
- The job lists `newer_than:2d -in:chats` with `maxResults=25`. That query does not exclude drafts.
- Each run writes 24 reply drafts. Those drafts are the newest messages in the mailbox, carry no triage label, and are therefore the 24 messages the next run classifies, labels and answers.
- The "already triaged" guard looks for triage labels on the message, so it cannot catch a new draft.

**Effect:**
- Up to 96 runs × 24 messages: about 2,300 classify calls and about 2,300 draft calls a day, all on Haiku and all unmetered.
- Up to about 2,300 new Gmail drafts a day in the sales mailbox.
- Real inquiries compete for the 25-message window with the job's own output.

**Cost attributable:** about **$3–8 a day**, bounded by the job's own caps (body ≤ 4,000 / 6,000
characters, output ≤ 200 / 900 tokens). It is the one confirmed runaway. **It does not explain the
whole $22 a day.** At those caps it cannot produce 20 M input tokens a day.

**Proposed fix (this branch, not merged):**
- Query `newer_than:2d -in:chats -in:drafts -in:sent`.
- Skip any message labelled `DRAFT` or `SENT`, even if the query lets one through.
- Every triage call goes through `meteredCall` (`agent: inquiry-triage`, `workflow: classify | draft`).
- Tests added. One's preflight runs 111 checks, all passing.

**Owner action after merge:** the drafts already created in sales@abiozen.com are not touched by
this fix. Deleting them is the owner's decision.

## 4. What is not yet attributed (about $14–19 a day)

**Ruled out:**
- The two Railway functions in the One project (`cheerful-nature`, `function-bun`): hello-world templates.
- The hourly campaign, recovery and reconciliation crons: no model calls.
- The synthetic-validation services: no Anthropic variable.
- The Mac mini edge node: never built.

**Still open:**
1. **Another service holding the same key.** `AROS` (Abiozen/Aros project) and `pnx-ai-gateway-staging` (playnexa-ai-gateway project) both hold an `ANTHROPIC_API_KEY`. Their values were not viewed, by design. If either holds the PlaybookOS1 key, its use is billed to "PlaybookOS1".
2. **An unmetered One path with large inputs:** for example a user-triggered route, or the research or content pipelines on more items than expected.

**Measurement that settles it (no production behaviour change):**
1. Give every product its own Anthropic key. The Console then attributes cost exactly.
2. Merge the metering change. The triage share then appears in `llm_spend_log` within a day.

## 5. Centralised AI gateway and metering: remediation plan

**Goal:** every model request is attributable to a **product, tenant, agent, workflow and key**
before it is sent, and no product holds a raw provider key.

**Reuse, don't duplicate:**
- `pnx-ai-gateway-staging` already exists (Studio's trusted gateway, its own Postgres and token audience).
- One already has the right chokepoint shape twice: `llm-spend.js` `meteredCall`, and `office/ai.js` `governedCall`.
- PLAYNEXA's engine already reserves the worst case before every call and keeps a per-call ledger.

| Phase | Change | Production impact | Exit criterion |
|---|---|---|---|
| **0. Now (owner)** | One key per product: `one-prod`, `aros-prod`, `studio-gateway`, `playnexa-staging`, `playnexa-ci`, linkabl, favly. Each product in its own workspace with a monthly limit | Key swap per service; no code change | Console cost "by key" equals cost "by product" |
| **1. Triage fix** (this branch) | Self-loop removed; triage metered | One cron's behaviour: **fewer** calls, same labels and drafts for real mail | `drafted` counts drop to real inbound volume; triage appears in `llm_spend_log` |
| **2. One: meter everything** | The remaining 9 direct `callClaude` paths go through `meteredCall` with agent and workflow names; a CI test fails if any module outside `llm.js` / `llm-spend.js` calls the provider | None (same requests) | `llm_spend_log` within ±5% of the Console for 7 days |
| **3. One: budgets** | A per-agent daily cap in `meteredCall` (refuse before sending, like `office/ai.js`); alerts at 50% and 80% | Agents over the cap are refused and logged, never silently degraded | No day over budget without an alert |
| **4. Gateway** | Products call the gateway with a short-lived service token. The gateway holds the provider keys, writes `(product, tenant, agent, workflow, model, tokens, cost, request id)` before and after each call, and enforces per-product and per-tenant caps | Per product, behind a flag, one product at a time (One last) | Every Console dollar maps to a gateway row |
| **5. Caching and context** | Prompt caching for stable system prompts (DRAFTING_RULES, classification rules); caps on body and context size by policy | Lower cost, same output | Cached-input share reported per workflow |

**Hard rules for the gateway:**
- No raw key leaves it.
- Fail closed on accounting: an unrecorded call is not sent.
- Tenant on every row.
- Refuse, never fall back to company funds.
- The kill switch is checked at the gateway as well as in-app.

**Auto-reload:** stays on as instructed. With phase 0 limits in place, the balance top-up continues
to serve One while PLAYNEXA and the others are capped in their own workspaces.
