# EstateNex — Phase 0 Architecture Assessment

**Product:** EstateNex, Real Estate Intelligence, Acquisition & Investment Operating System
**Host:** PlayNexa One (`narenghub/playbookos`, one.playnexa.ai)
**Date:** 7 December 2026 · **Status:** for founder approval
**Basis:** EstateNex Master Plan v1.0 (7 Dec 2026), §31 Immediate Engineering Directive

---

## 1. Where EstateNex lives

EstateNex is a **product inside PlayNexa One**, the same way Abiozen, GolfNex, Favly, Linkabl, AROS and SiteNex are. It is not a new repository and not a new deployment. One login, one database, one sidebar. A person sees EstateNex only if a super admin grants it to them.

`narenghub/playnexa` (the multi-model intelligence product) and `playnexa-studio` stay out of it. EstateNex can call PLAYNEXA over its API later for multi-model validation of high-value decisions (§21). It never shares that repo's database.

## 2. What EstateNex reuses (nothing rebuilt)

| Need from the master plan | Existing PlayNexa One capability |
|---|---|
| Individual username + password per person | `users`, bcrypt, JWT login, invite → accept-invite flow, password change |
| "Assign someone to this project" | `user_products` grant on invite or from Team Management (super admin) |
| Product isolation | Product boundary (`route-map.js`): route → product; caller must hold the product |
| Roles and what they may do | `roles.js` tiers + permission registry + role templates |
| Human approval for binding actions (§11, §24) | `office_approvals` queue + `/api/approvals` |
| Agents and the daily cycle (§21, §25) | `agent-core`, run ledger, cron jobs, Mission Control |
| AI gateway + spend control | `llm.js`, `llm-budget`, `llm-spend` |
| Kill switch | `/api/autonomy/stops` |
| Outbound communication gate (§24: no unauthorised outreach) | `email-gate`, `outbound` ledger, approval-held sends |
| Audit | `activity_log`, events, idempotency, run ledger |
| Notifications | `notifications` (product-scoped) |
| PostgreSQL system of record (§22) | Railway Postgres, `migrate-all` runner, TLS-pinned |
| Release safety | `scripts/preflight.sh`, `smoke-deployed.sh` |

## 3. Delivered in this PR: the EstateNex product shell

- **Product key `estatenex`.** Grantable, in the route map (`/api/estatenex/*`), in the sidebar/app switcher.
- **Tier `estatenex`.** Super admin and admin get `rw`. No Abiozen role gets it.
- **Role `estatenex_team`.** Staff (not a partner), tiers `self` + `estatenex:'r'` only. No Abiozen sales, procurement or intelligence access. It is exempt from the Abiozen daily AI task assigner, because those segments would hand real-estate staff pharma tasks. The EstateNex daily cycle (§25) will own their tasks.
- **EstateNex Command Center.** The operating workflow, the 13-stage acquisition lifecycle with its three human-approval gates, screening targets, markets, roadmap, the never-automated list, and the team holding EstateNex. Every figure is labelled as a planning target.
- **`GET /api/estatenex/overview`.** Read-only. The router has no write routes, and a test pins that.
- **Tests.** Each was negative-controlled (broken, seen to fail): classification, mount prefix, read-only router, role tiers, tier holders, template scope, lifecycle gates, target labelling.

### Verified end to end on a fresh local database

| Account | EstateNex | SiteNex | Not signed in |
|---|---|---|---|
| `estatenex_team` + EstateNex granted | 200 | 403 | — |
| `estatenex_team`, product not granted | **403** (enforce mode) | 403 | — |
| Abiozen `sales_team` | 403 | 403 | — |
| anonymous | — | — | 401 |

Preflight (`scripts/preflight.sh`) exit 0, every check executed. Classic-nav parity: 12 roles byte-identical; super admin + admin gained exactly `estatenex-command`.

## 4. How to give someone EstateNex access

1. Team Management → **Invite** → choose role **EstateNex Team** → tick **EstateNex** → send.
2. They open the link, set their name and password, and sign in. They see EstateNex and their own tasks, and nothing else.
3. To add EstateNex to an existing employee: Team Management → their row → Products → add EstateNex. This takes effect on their next request; no re-login is needed.

An admin who should run EstateNex keeps role `admin` and is granted the product.

## 5. Findings and blockers

1. **Product boundary mode (confirm in production).** The boundary defaults to `PRODUCT_BOUNDARY_MODE=shadow`, which logs but does not block. In shadow mode, the `requireTier('estatenex')` gate still refuses every Abiozen role. But an `estatenex_team` account *without* the product would get in. Enforce mode closes that gap; verified locally. **Action:** confirm the production value before granting EstateNex to anyone outside the core team.
2. **Fresh-database invites (pre-existing, not EstateNex).** `scripts/migrate-invite-products.js` is not in `migrate-all.js`. On a fresh database, `POST /api/users/invite` fails with `column "invited_products" does not exist`. Production is unaffected (it was run by hand). Worth adding to the chain in a separate PR.
3. **Illinois wholesaling licence (legal gate on §4.1).** Under the Illinois Real Estate License Act (225 ILCS 454/1-10, as amended by P.A. 101-0357), assigning real estate contracts on 2 or more occasions in any rolling 12-month period counts as brokerage and requires a broker licence. Fines run up to $25,000 per violation. The assignment strategy needs a licensed broker in the structure, or must stay at one deal per year, before the CRM allows a second Illinois assignment. This is a compliance gate to build, and a question for counsel. It is not legal advice.
4. **Data access is the critical path.** The MVP needs real records from **at least two authorised Illinois sources** (§30). Candidates for a decision:
   - County public records (assessor, recorder, treasurer, sheriff sales, land bank) for Cook, Lake, DuPage and Will. Mostly public. Some have open-data APIs and some are portal-only. Portal-only sources must not be scraped past their terms (§6).
   - HUD Home Store, HomePath and HomeSteps listings.
   - MLS/IDX: needs a licensed broker relationship.
   - Commercial data providers (comps, owner contact, liens): paid. Needs founder approval and a budget before any trial (§31).
5. **County Property Watch (§25).** It is referenced as a transitional source but was not found in this repo. Please point us to where it lives.

## 6. Proposed build sequence (each step its own PR, each behind founder approval)

| PR | Scope | Writes? |
|---|---|---|
| **#1 (this)** | Product shell, access, role, Command Center | No |
| #2 | Data model migration: `estatenex_sources` (registry: access permission, coverage, refresh, cost, reliability, status), `estatenex_properties` (canonical parcel by state+county+PIN), `estatenex_property_facts` (every field with source, retrieved_at, verification status), `estatenex_deals` (lifecycle; approval stages routed through `office_approvals`) | Schema only |
| #3 | Source Registry screen + first authorised Illinois connector (read-only, idempotent, rate-limited, historical snapshots) + dedup by PIN | Ingest only |
| #4 | Underwriting engine: pure, deterministic functions (flip, wholesale, rental, DSCR, MAO, sensitivity) with acceptance tests from worked examples | No |
| #5 | Opportunity scoring (configurable 100-point, explainable) + strategy routing; a hard gate means a high score can never override legal/title/capital requirements | No |
| #6 | Acquisition CRM: lifecycle transitions; Contact/Offer/Closing approvals; compliance gates (IL licence rule, outreach rules) | Yes, gated |
| #7 | Investor and developer registry + matching (matches never shown as commitments) | Yes |
| #8 | Daily intelligence cycle (§25) as scheduled agents; EstateNex task segment replaces the exemption | Agent runs |

Later phases (construction, procurement, capital, disposition, rental) follow the plan's §26 timeline once #2–#8 have run on real Illinois records.

## 7. Decisions needed from the founder

1. Approve PR #1 for merge (auto-deploys PlayNexa One).
2. Confirm or set `PRODUCT_BOUNDARY_MODE=enforce` in production.
3. Name the first EstateNex team members.
4. Choose the first two authorised Illinois data sources, and whether any paid provider may be trialled (with a budget ceiling).
5. Wholesaling structure in Illinois: licensed broker partner, an in-house licence, or limit to one assignment a year.
6. The legal entity that will hold EstateNex property (§3).
