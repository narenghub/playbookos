# EstateNex — Directive 001 Response: PR #1 Security, PR #2 Data Foundation, Source Feasibility

**Date:** 7 December 2026 · **Responds to:** Founder Directive 001 · **Status:** for founder approval
**PRs:** #16 (product shell + security), PR #2 (data foundation, stacked on #16) · **Issue:** #17

---

## 1. PR #1 (#16) security verification — §2

### What was verified, and how

A new preflight step, `scripts/check-product-isolation-db.js`, runs the **real** `server.js` against a fully migrated database twice: once with the product boundary in **shadow** mode and once in **enforce**. It uses six fixture accounts: super admin, an admin without EstateNex, sales, SEO/GolfNex, EstateNex with the grant, and EstateNex without it. It probes eight routes: EstateNex, SiteNex, Abiozen, GolfNex, Favly, AROS, the staff directory and company targets.

**Enforce mode (all pass):**

| Fixture | EstateNex | SiteNex | Abiozen | GolfNex | Favly | AROS | Staff dir. | Targets |
|---|---|---|---|---|---|---|---|---|
| super_admin | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 |
| admin, no EstateNex | **403** | 200 | 200 | 200 | 200 | 200 | 200 | 200 |
| sales_team | 403 | 403 | 403 | 403 | 403 | 403 | 200 | 200 |
| seo (GolfNex) | 403 | 403 | 403 | 200 | 403 | 403 | 200 | 200 |
| EstateNex, granted | **200** | 403 | 403 | 403 | 403 | 403 | **403** | **403** |
| EstateNex, no grant | **403** | 403 | 403 | 403 | 403 | 403 | 403 | 403 |

Product-scoped data was checked as well. An admin without EstateNex sees Abiozen notifications but **not** EstateNex notifications.

### The change that makes EstateNex independent of the global setting

§2 says not to change a global configuration blindly. So EstateNex no longer depends on it: **every EstateNex route checks the EstateNex grant itself**, in every boundary mode, and fails closed. Verified in **both** modes:

- Users without a grant cannot reach EstateNex. That includes an admin without the grant and an EstateNex-role account without the grant.
- EstateNex staff reach no other product's routes.

Negative control: with the grant check removed, the harness fails on exactly those two cases.

Also in #16:
- The EstateNex Team permission template no longer includes the staff directory, role catalogue or company targets.
- `scripts/check-estatenex-release.js` was added: a read-only production report.

### Not verified: the production value of `PRODUCT_BOUNDARY_MODE`

This session has no Railway access, and the repository's own gap analysis says the value cannot be determined from source. One design doc claims `enforce` since 29 Sep 2026; that is unverified prose. **EstateNex's isolation no longer depends on it**, but the directive asks for it, so **#16 has not been merged.** One command answers it, read-only:

```sh
railway variables --service playbookos --kv | grep -E 'PRODUCT_BOUNDARY_MODE|PERMISSIONS_ENFORCE_ROLES'
```

After merge, `railway ssh --service playbookos 'node /app/scripts/check-estatenex-release.js'` also reports what enforce mode would block, from the last 30 days of real traffic (`product_shadow_log`), and who holds EstateNex.

### Enforce-mode impact on existing products (from the harness)

Switching to enforce changes a request from allowed to refused **only** for callers who do not hold that product. The harness asserts this, and found no case where a holder loses access. Real impact depends on production's actual `user_products` rows, which the release report reads. **No global change is recommended until that report has been read.**

### Pre-existing production security gaps (not caused by EstateNex)

1. **`GET /api/users` and `GET /api/targets` check only that a caller is logged in.** The staff directory includes every account's email, role and product grants. Only the boundary's `internal` gate protects these routes. In shadow mode, any logged-in account can read them, including an outside partner. Recommendation: a separate PR to make `/api/users` admin-only or field-limited.
2. **In shadow mode, product separation between existing products rests on tier gates alone.** Examples from the harness: a sales account without Favly read Favly prospects, and an SEO account without AROS read AROS establishments.
3. **Issue #17:** `migrate-invite-products.js` is outside the migration chain, so a fresh database cannot invite users. It is excluded from the coverage check as a "back-fill", although it adds a column.

---

## 2. Initial team and role definitions — §3

- No accounts were created.
- **EstateNex Team** (`estatenex_team`) exists as a read-only staff role.

Proposed future roles (definitions only, not built):

| Role | Purpose | EstateNex access | Gates they may request |
|---|---|---|---|
| Acquisition coordinator | Run the pipeline, research, draft offers | read + research tasks + drafts | contact, offer |
| Research analyst | Ownership, title, comps, verification | read + verify facts | none |
| Construction manager | Scope, budgets, contractors | read + construction module | none |
| Finance | Capital, entities, closings | read + capital + entities | closing |

Approvals are decided by the founder or a named approver, never by the requester; the schema enforces this.

---

## 3. Source-access feasibility — §4 (checked 7 Dec 2026)

| Source | Access | Finding | Proposed status |
|---|---|---|---|
| **Lake County Sheriff — CivilView** | public HTML | No login or CAPTCHA; fetchable by a robots-respecting agent. Disclaimer: the Sheriff does not warrant accuracy, completeness or timeliness. No terms-of-use page found. 80 open sales listed; "last updated" stamp observed 28 Nov and 6 Dec. Detail pages need the session cookie set by the search page. The Sheriff states opening bids appear the day before the sale. | **Authorise automated, conservative** (founder decision) |
| **Lake County GIS — parcels + Data Extract** | bulk download | Official county open-data portal; provided as-is. Parcel PINs, characteristics, tax data. | **Authorise automated** (founder decision) |
| **DuPage County Sheriff** | — | **The site disallows its foreclosure listing pages to automated agents (robots).** Not automatable. | **Manual import only** |
| Cook County Assessor — open data | API (Socrata) | Official open-data portal with a documented API: parcel universe, recorded parcel sales, assessed values. Provided as-is. | Second wave (Cook) |
| Cook Land Bank, Cook Treasurer, Lake Greenbook, Will Sheriff, Intercounty, Judicial Sales Corp., HUD Home Store, HomePath, HomeSteps | — | Terms not yet reviewed. HomeSteps' current status needs confirming. | Pending review |
| County Property Watch | external report | External ChatGPT automation; no API assumed. | Manual import, all facts unverified |

**No source is enabled for collection.** The schema refuses to enable any source that is not `authorized`, is paid, or is manual-only. Enabling one is a recorded access review by a named person.

---

## 4. PR #2 — the data foundation (§6)

`src/lib/estatenex/schema.js` adds 24 tables and one view. It is applied by the migration chain as step 60, *EstateNex data foundation (v1)*. The directive's requirements map to the schema as follows:

| §6 requirement | Where |
|---|---|
| Source registry, access permissions | `estatenex_sources`, `estatenex_source_access_reviews` |
| Collection runs, source health | `estatenex_collection_runs` (counts, missing fields, errors) |
| Canonical identity, county + parcel | `estatenex_properties`: provisional until verified; one **verified** row per state, county and PIN |
| Multiple source records per property | `estatenex_source_records`, unique per source + external id |
| Historical snapshots | `estatenex_source_record_snapshots`: one per distinct payload |
| Facts and provenance | `estatenex_property_facts`: source, record, observed time, verification. Values are immutable; corrections supersede. |
| Ownership history, liens | `estatenex_ownership_records`, `estatenex_liens`. Recorded amount is kept separate from a verified payoff. |
| Property events | `estatenex_property_events` (append-only) |
| Auctions, listings | `estatenex_auctions` (opening bid needs its observation time), `estatenex_listings` (asking price) |
| Comparable sales, valuations | `estatenex_comparable_sales` (actual transaction price), `estatenex_valuations` |
| Opportunities, deal lifecycle | `estatenex_opportunities`, `estatenex_deals` (13 stages + 5 terminal) |
| Approval references | `estatenex_approval_refs` |
| Audit history | `estatenex_audit_log` (append-only, records the actor), `estatenex_deal_stage_history` |
| Legal entities (§12) | `estatenex_legal_entities`, `estatenex_property_holdings`. No hardcoded owner; nothing closes without a named entity. |
| Jurisdiction gates (§11) | `estatenex_jurisdiction_gates`. Illinois seeded: discovery, research, modeling and drafting **allowed**; seller outreach, assignment, purchase contracts and auction bids **disabled**. Enabling a restricted activity requires a counsel reference. |
| External imports (§5) | `estatenex_external_reports`: raw content kept, deduplicated by SHA-256 |

### Enforced by the database, and tested

`scripts/check-estatenex-schema-db.js` (in preflight) runs **54 checks** against a real migrated server. Each attack runs in its own savepoint, and each refusal is checked for its specific SQLSTATE. Examples:

- A verified property must have a PIN.
- A second verified row for the same PIN is refused.
- A monetary fact must use one of the named money kinds: opening bid, asking price, judgment amount, assessed value, estimated market value or transaction price.
- Fact values cannot be edited or deleted.
- An automated valuation can never be marked verified.
- A verified ARV needs at least three comparables.
- A deal cannot enter a gated stage without an approval from someone other than the requester.
- An Illinois deal cannot reach `contacted` or a wholesale `under_contract` while those gates are disabled.
- Stage history and the audit log cannot be rewritten.

The harness also checks that:

- re-applying the schema leaves the catalogue identical;
- a gate decision made after migration survives a re-run;
- rollback refuses without acknowledgement, and refuses while collected data exists;
- an acknowledged rollback removes only `estatenex_` objects, with 166 other tables and all users untouched;
- re-applying after rollback restores the full schema.

**Negative controls:** removing the automated-valuation check, and then the outreach gate, each turned the harness red.

**Access isolation:** a repository sweep (`isolation.test.js`) fails if any file outside EstateNex names an EstateNex table. A planted control proves it would catch one.

**Rollback:**
```sh
node scripts/migrate-estatenex.js --rollback --i-understand-this-deletes-estatenex-data [--even-with-data]
```

**Preflight:** 113 checks executed, 113 passed.

**Docs:** adding a migration step required updating the step count in nine release documents and `scripts/expected-schema-steps.txt` from 59 to 60. `scripts/doc-step-counts.test.js` enforces this, following the repository's existing practice.

**Lifecycle:** the deal stages follow the seller acquisition workflow of Founder Directive 004 §10 (Discovered → Ownership Research → … → Compliance Review → Outreach Approved → … → Title and Payoff Verification → … → Closed), and the full order is enforced by the transition graph. `declined` (the seller said no) is distinct from `rejected` (our decision). `postponed` is the one resumable exit: it resumes, as an approved exception with a reason, at the stage it left or earlier — never further on.

---

## 5. Proposed connector implementation (PR #3) — for approval

Lake County first: two official sources covering the **same** properties, so deduplication and identity verification can be demonstrated on real records.

**Connector A — Lake County Sheriff sales (CivilView), read-only**
- One list request, then one detail request per listing, **at least 3 seconds apart**, with an identifying User-Agent. Robots is re-checked every run.
- Runs daily, plus once on the day before each sale, which is when opening bids are posted. About 80 listings takes about 5 minutes.
- Idempotent by source and Sheriff number. A content hash means a snapshot is stored only when something changes.
- A listing that disappears is marked as removed at source and checked against the Sold/Cancelled view. It is never deleted.
- An opening bid is recorded only when the page shows one, with its observation time. A missing field is recorded as missing, never filled in.

**Connector B — Lake County parcel open data, read-only**
- Weekly bulk download.
- Each Sheriff listing is matched to a parcel by PIN. A match verifies identity, using this source as the verifier.
- Characteristics and assessed values are stored as facts from this source.

**Manual import workflow**
- **DuPage** listings: CSV with a required source URL per row.
- **County Property Watch** reports: pasted or uploaded.
- Every imported fact starts unverified.

**Then, immediately:** the Property Intelligence workspace (§8). Filters will appear only where collected data supports them; for example, DuPage shows "manual coverage".

---

## 6. Decisions needed from the founder

1. **Run the one Railway command above** and send the result. If it is `enforce`, #16 can merge. If it is `shadow`, #16 can still merge safely for EstateNex, but the platform-wide gaps in §1 remain until the mode changes; that would be a separate, assessed decision.
2. **Approve PR #2** (schema only; no collection is enabled).
3. **Authorise Lake County Sheriff and Lake County GIS for automated collection.** If you want added certainty, call the Sheriff's Judicial Sales Division (847-377-4401) first. We will not contact them.
4. Confirm **DuPage as manual import only.**
5. Approve the **PR #3 connector plan** in §5.
