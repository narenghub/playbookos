// PlaybookOS — PRODUCT BOUNDARY, part 1: the route → product map.
//
// THIS FILE IS THE SECURITY MODEL WRITTEN DOWN. Read it as such.
//
// Every mounted Express route is classified here. Keyed by `METHOD /path` using the same
// METHOD + path convention as the permissions registry (registry.js `ref` fields), so there is
// one convention to learn rather than two. Express params appear as written (`:id`).
//
// VALUES
//   'shared'          genuinely neutral: safe for anyone with a login. Health, auth, own-account
//                     self-service, notifications, the SPA shell. The role/tier gate still runs.
//   'internal'        not about one product, but NOT safe for an outside account: the user list,
//                     role administration, meeting notes, integrations, agent plumbing. 'internal'
//                     is a PSEUDO-PRODUCT in user_products — every internal user is granted it by
//                     the backfill; a partner account simply is not.
//                     Why this is separate from 'shared': "safe because a partner role would carry
//                     no tiers" leans on a role definition nobody has written. Someone grants a
//                     tier for a good reason in four months and the user list becomes reachable,
//                     with no moment where anyone decided that. Two gates that fail INDEPENDENTLY
//                     is the point — a tier mistake must not be sufficient to become an exposure.
//                     Deliberately NOT called 'platform': that is already a nav product key, and
//                     conflating a nav grouping with a security class is how this gets confusing.
//   '<product>'       abiozen | golfnex | favly | linkabl | aros | sitenex | estatenex. The caller must hold
//                     that product in user_products.
//   'param:product'   the product is in the request — query `?product=`, or `body.product`. The
//                     resolver reads it and checks THAT product. A request naming no product
//                     resolves to the route's documented default (see PARAM_DEFAULT below).
//   'param:agent'     `/agent/mission-control/:key/run` runs an agent by key, and agents belong to
//                     different products, so the product comes from AGENT_PRODUCT below. That
//                     lookup can itself yield 'param:product' (the prospecting agent), so
//                     resolution is NESTED and must resolve THROUGH to a real product — never
//                     compare the literal string 'param:product' against user_products.
//   'row:<table>.<col>'  the request carries no product at all; the ROW does. Fetch the row by
//                     :id and read that column. Used by `GET|PUT /api/prospects/:id`, where a
//                     guessed id would otherwise read — or with PUT, MODIFY — another product's
//                     data. Generic on purpose, so sitenex_deals/:id and friends reuse it.
//
// ABSENCE IS NOT NEUTRALITY. A route missing from this map is UNCLASSIFIED, which the
// completeness test fails on. Collapsing "neutral" and "nobody has looked at this yet" into the
// same state is exactly what makes a completeness test rot — so 'shared' is always explicit.
//
// WILDCARDS. `'GET /api/apollo/*': 'abiozen'` covers a whole prefix where every route under it
// has the same product. Where a prefix is MIXED (`/api/events/*`, `/api/prospects/*`) the routes
// are listed individually, because that is where a wildcard would quietly mis-classify a route
// added later. Exact keys always win over wildcards; the longest wildcard wins among wildcards.
//
// A NOTE ON 'shared' AND FUTURE PARTNER ACCOUNTS. Because the role/tier gate still applies,
// marking internal routes 'shared' does not expose them to an outside account TODAY — a partner
// role would carry no tiers and `requireTier` would refuse. It does mean the product boundary is
// not the only thing standing between a partner and, say, `/api/users`. When a partner role is
// created, check BOTH layers, and consider whether the internal 'shared' block below should
// become its own value.

//
// ── AUDIT: WHAT DATA EACH 'shared' ROUTE READS (2026-09-29) ───────────────────
// A 'shared' route means "safe for anyone with a login" — but a ROUTE can be genuinely shared while
// the TABLE behind it is product-bearing. That is not a classification error; it is a second job the
// middleware cannot do, because the boundary decides whether a REQUEST is admitted and never filters
// rows. The notifications leak was exactly this, so every shared route was audited once by hand:
// which tables does its handler read, and does any of them carry a `product` column?
//
// Tables that carry `product`: content_queue, event_sources, ingested_events, notifications,
// outreach, prospects, user_products.
//
//   route                                  tables                              product column?
//   GET  /health                           (none)                              —
//   GET  /sitemap.xml                      (static)                            —
//   GET  *                                 (static SPA)                        —
//   POST /api/auth/login                   users                               no
//   POST /api/auth/accept-invite           users, invites                      no
//   GET  /api/auth/me                      users                               no
//   PUT  /api/auth/password                users                               no
//   PUT  /api/users/profile                users                               no
//   GET  /api/activity/my                  activity_log        (own rows)      no
//   POST /api/activity                     activity_log        (own rows)      no
//   GET  /api/dashboard/my                 tasks, kpis, activity_log (own)     no
//   GET  /api/agent/tasks/my               agent_tasks         (own rows)      no
//   PUT  /api/agent/tasks/:id              agent_tasks                         no
//   GET  /api/goals/my-week                goals, kpis         (own rows)      no
//   GET  /api/performance/my               kpis, activity_log  (own rows)      no
//   PUT  /api/kpis/:id/progress            kpis                                no
//   GET  /api/outreach                     outreach                            YES → scoped
//   PUT  /api/outreach                     outreach + the entity's own table    YES → scoped, row-checked
//   GET  /api/outreach/summary             outreach                            YES → scoped
//   GET  /api/outreach/activity            outreach, outreach_events           YES → scoped
//   GET  /api/outreach/overview            outreach, outreach_events           YES → scoped
//   GET  /api/outreach/history             outreach, outreach_events           YES → scoped
//   GET  /api/outreach/vocabulary          (none — constants)                  —
//   GET  /api/outreach/tasks               outreach, sitenex_deals, sitenex_intake  YES → scoped, partner-scoped
//   GET  /api/notifications                notifications                       YES → scoped
//   PUT  /api/notifications/:id/read       notifications                       YES → scoped
//   POST /api/notifications/read-all       notifications                       YES → scoped
//
// 9 of 26. The other 17 are either user-scoped by `user_id` already or hold no product data at all;
// prospects, content_queue, ingested_events and event_sources appear in no shared handler. The three
// notification routes stay 'shared' — reclassifying them 'internal' would hide a product's own alerts
// from the people running that product — and scope their DATA instead, via
// src/lib/products/held.js (productScopeSql). A NULL product is platform-wide and needs 'internal'.
//
// WHEN ADDING A SHARED ROUTE: if its handler touches a table in the list above, it must scope by
// product in the WHERE clause. The route being shared is not the question; the data is.

// ── genuinely neutral: safe for anyone with a login ───────────────────────────
const SHARED = [
  // app shell + infrastructure
  'GET /health', 'GET /sitemap.xml', 'GET *',
  // THE CLIENT'S INTAKE PAGE, and the one route here that is PUBLIC rather than merely login-safe: a
  // client holding an emailed link has no account at all. Classified explicitly because absence must
  // never mean neutral, and 'shared' for the same reason POST /api/auth/login is — the page itself
  // carries no data, and the token is checked on every API call the page makes.
  //
  // The /api/intake/* routes it calls are deliberately NOT in this map. They are mounted ABOVE this
  // gate in server.js (they have to be — there is no req.user to resolve a product from), so a
  // classification here would be a statement about routes the boundary never sees. What guards them is
  // src/lib/sitenex/intake-mount.test.js, which asserts the mount order and that every path in that
  // router begins with /intake.
  'GET /intake',
  // authentication and own account
  'POST /api/auth/login', 'POST /api/auth/accept-invite', 'GET /api/auth/me', 'PUT /api/auth/password',
  'PUT /api/users/profile',
  // self-service: a user's own tasks, KPIs, performance, activity
  'GET /api/activity/my', 'POST /api/activity', 'GET /api/dashboard/my',
  'GET /api/agent/tasks/my', 'PUT /api/agent/tasks/:id',
  'GET /api/goals/my-week', 'GET /api/performance/my', 'PUT /api/kpis/:id/progress',
  // own notifications
  'GET /api/notifications', 'PUT /api/notifications/:id/read', 'POST /api/notifications/read-all',
  // OUTREACH STATUS. Shared for the same reason as notifications: every list has one of these, the route
  // is safe for anyone with a login, and the `outreach` table carries a product column — so the DATA is
  // scoped (src/lib/outreach uses productScopeSql) and the WRITE additionally checks the product of the
  // ROW it is annotating, which the route's own product cannot express.
  'GET /api/outreach', 'PUT /api/outreach', 'GET /api/outreach/summary',
  'GET /api/outreach/activity', 'GET /api/outreach/overview', 'GET /api/outreach/history',
  'GET /api/outreach/vocabulary',
  // My Tasks, derived from the caller's own outreach rows. 'shared' for the same reason as the rest: the route
  // is safe for anyone with a login and the DATA is scoped by product AND by partner underneath.
  'GET /api/outreach/tasks',
];

// ── internal: not one product's, but not for an outside account either ────────
// A pseudo-product in user_products. Granted to every internal user by the backfill; a partner
// account is simply never granted it, so a tier mistake alone cannot expose any of this.
const INTERNAL = [
  // The kill-switch control plane (P0.2). 'internal' and not 'param:product': a stop can name a
  // product in its body, but DECIDING to halt autonomy is platform administration, not work inside
  // the product being halted — the same reasoning as user product assignment below. Routing it
  // through a product boundary would also mean a global stop had no product to be checked against.
  'GET /api/autonomy/stops', 'POST /api/autonomy/stops', 'DELETE /api/autonomy/stops',
  // people, roles, access
  'GET /api/users', 'POST /api/users/invite', 'PUT /api/users/:id', 'DELETE /api/users/:id',
  'PUT /api/users/:id/toggle-status', 'POST /api/users/send-onboarding', 'POST /api/users/send-task-nudge',
  'POST /api/admin/users/:user_id/edit-name', 'POST /api/admin/users/:user_id/reset-password',
  // Product assignment for an existing user. 'internal' rather than anything cleverer: deciding what
  // another account may reach is platform administration, not work on a product.
  'GET /api/users/:id/products', 'PUT /api/users/:id/products',
  // GET /api/roles is the ROLE CATALOG, and it stays internal. It was briefly reclassified 'shared',
  // because buildNav() fetched it on every page load to learn the caller's tiers and a 403 made the nav
  // MORE permissive. The right fix was to stop the nav depending on a separate fetch at all — tiers now
  // arrive on /auth/me — so the only remaining consumer is the team page, which is admin-only.
  'GET /api/admin/adoption', 'GET /api/roles', 'POST /api/roles',
  'GET /api/products/grantable',
  // company targets + milestones
  'GET /api/targets', 'POST /api/targets', 'GET /api/milestones', 'PUT /api/milestones/:id',
  'DELETE /api/milestones/duplicates',
  // team management: performance, goals, activity, task assignment
  'GET /api/activity/team', 'GET /api/performance/team', 'GET /api/performance/scores',
  'GET /api/performance/alerts', 'GET /api/performance/history/:userId', 'POST /api/performance/calculate',
  'GET /api/employee-activity/:user_id', 'GET /api/goals/team-week', 'POST /api/goals/assign-kpis',
  'POST /api/goals/cascade', 'GET /api/agent/tasks/team', 'POST /api/agent/tasks/assign',
  'POST /api/agent/tasks/generate', 'POST /api/agent/tasks/ai-generate', 'POST /api/agent/tasks/ai-commit',
  // ── CROSS-PRODUCT PLATFORM SURFACES ──────────────────────────────────────
  //
  // 'internal' rather than 'shared', and the distinction is the whole reason that value exists.
  //
  // GET /api/decisions aggregates every pending human decision in the platform — a held approval,
  // a federal notice, a buyer inquiry, a performance escalation. It crosses products BY
  // CONSTRUCTION, so there is no single product to classify it under and no reading of it that is
  // safe for an outside account.
  //
  // GET /api/spend reads llm_spend_log, which is PLATFORM spend on one API key. It is not tenant
  // data and no share of it belongs to any one product's holder.
  //
  // Both routes are already adminOnly. That is the role gate; this is the product gate, and the
  // point of having two is that they fail INDEPENDENTLY — a role mistake must not be sufficient
  // to become an exposure.
  // The approval surface is 'internal' for the same reason. office_approvals holds held actions
  // across every product — a supplier RFQ, a buyer quotation, a federal notice — so there is no
  // single product to classify it under, and the detail route serves THE RENDERED MESSAGE, which
  // is the most disclosing payload in this platform. Already adminOnly and company-scoped; this
  // is the product gate, and the point of having both is that they fail independently.
  // GET /api/worklist is 'internal' for exactly the reason /api/decisions is, and more plainly: it
  // aggregates named customers, their email addresses, enquiry values, quotation totals and order
  // amounts across every commercial store the office reads. It crosses products by construction,
  // and it is the single most disclosing READ surface on the platform — a product holder seeing it
  // would be reading another product's customer list. Already adminOnly and company-scoped; this
  // is the product gate, and the two fail independently by design.
  // The two worklist WRITES are internal for the same reason the view is: assigning a customer
  // to a colleague, and recording a meeting with one, are acts on another product's book of
  // business as much as reading it. Already adminOnly and company-scoped; this is the product
  // gate, and the two fail independently.
  'GET /api/decisions', 'GET /api/worklist', 'POST /api/worklist/assign',
  'POST /api/worklist/appointments',
  // The workforce directory — internal: it records which of our own people may be given a
  // company's commercial work, and is never reachable by a customer.
  'GET /api/workforce', 'POST /api/workforce', 'GET /api/workforce/report',
  // The assignment lifecycle. Internal: our own staff ticking our own work.
  'POST /api/worklist/acknowledge', 'POST /api/worklist/complete',
  // The employee surface (§2). Internal for the same reason as the rest of the lifecycle: these
  // are our own people reading and progressing work we gave them. Internal does NOT mean
  // unguarded — each one is narrowed to the caller's own assignments at the database, and the
  // product gate and the authorization gate fail independently.
  'GET /api/my-worklist', 'POST /api/worklist/progress',
  'GET /api/my-appointments', 'POST /api/my-appointments',
  'GET /api/spend',
  'GET /api/approvals', 'GET /api/approvals/:id', 'POST /api/approvals/:id/decide',
  // Release belongs here and not to a product for the same reason as the approval it performs: the
  // held action may be a federal RFQ letter, a supplier inquiry or a commercial quotation, and the
  // executor loads whichever it is from the frozen payload. It is also the single most
  // consequential route on the platform — it is the one that can put something in front of a real
  // supplier — so filing it under one product would narrow who is understood to be answerable for it.
  'POST /api/approvals/:id/release',
  // Operating the office. 'internal' for the same reason as the approval surface: the employee
  // works whatever is on the board — federal opportunities today, private-sector prospects next —
  // so filing its trigger under one product would narrow who is understood to be answerable. The
  // briefing aggregates the whole company's commercial position and belongs to no single product
  // by construction.
  'POST /api/office/commercial-manager/run', 'GET /api/office/briefing',
  // The founder's operating mandate: objectives, campaign policies, communication identities,
  // volume and duration. Internal — it authorizes the workforce, it is not a product surface.
  'POST /api/office/mandate/objectives', 'POST /api/office/mandate/objectives/:id/activate',
  // The status change belongs with them: pausing an objective is a founder control over the
  // workforce, not a product feature. It was added because nothing exposed any CEO status except
  // 'active', so autonomous work could be started through the application and not stopped.
  'POST /api/office/mandate/objectives/:id/status',
  // Decision A — grants or revokes unattended policy-authorized release on one objective.
  'POST /api/office/mandate/objectives/:id/release-mode',
  // Read-only evidence behind the founder's activation decision: recipients, their source URLs,
  // the approved content and what stays held. Writes nothing.
  'GET /api/office/commercial/first20-preview',
  // The execution node. 'internal' and not a product: enrolling a machine and assigning it work is
  // founder authority over the workforce, and a partner account holding any product tier must not
  // reach it. The task surface itself is company-scoped — enqueueTask validates the company and
  // refuses an inactive one — but that is isolation WITHIN the boundary, not the boundary.
  'GET /api/office/worker/status',
  'POST /api/office/worker/enrollment-token',
  'POST /api/office/worker/tasks',
  // Added 2026-12-18. A restricted worker (every freshly enrolled machine) may claim work only for a
  // company marked synthetic, and a company-less diagnostic is excluded by the same predicate — so
  // without this there is nothing a new node may execute and the controlled acceptance cannot run.
  'POST /api/office/worker/synthetic-company',
  // Added 2026-12-19. The retire companion: a fixture that can be created and not put away leaves a
  // second company active, which refuses every admin route still on the sole-company rule. The
  // assignment route creates the agent->company mapping that refusal recommends, which until now
  // had no door at all.
  'GET /api/office/worker/outcomes',
  'POST /api/office/worker/synthetic-company/retire',
  'POST /api/office/mandate/agent-assignment',
  // Added 2026-12-20. Registering a real tenant: until now the only company-creation door forced a
  // `synthetic-` slug, so admitting a real company meant a hand-written INSERT against production.
  'POST /api/office/mandate/company',
  // Added 2026-12-22. Provisions the Railway-side execution identity so cloud-eligible work stops
  // depending on one machine in one office.
  'POST /api/office/worker/cloud-claimer/provision',
  'POST /api/office/commercial/import-first20',
  'POST /api/office/commercial/attest-first20',
  'POST /api/office/commercial/discovery/run',
  'GET /api/office/commercial/discovery/candidates',
  'GET /api/office/commercial/finance',
  'GET /api/office/commercial/commissioning',
  'POST /api/office/mandate/campaigns', 'POST /api/office/mandate/campaigns/:id/activate',
  'POST /api/office/mandate/campaigns/:id/prepare-outreach',
  'POST /api/office/mandate/supplier-letters',
  'GET /api/office/mandate',
  // The operating-policy surface is 'internal' for exactly the reasons above, and one more. An
  // autonomy policy authorizes a CLASS of action across every product — a supplier RFQ, a buyer
  // quotation — so like office_approvals there is no single product to file it under. And the halt
  // routes write the platform kill switch, which is not any tenant's to hold. Already adminOnly
  // and company-scoped; this is the independent product gate, and the point of having both is
  // that they fail separately.
  'GET /api/autonomy/policies', 'GET /api/autonomy/policies/:id',
  'POST /api/autonomy/policies/:id/enact', 'POST /api/autonomy/policies/:id/pause',
  'POST /api/autonomy/policies/:id/resume', 'POST /api/autonomy/policies/:id/revoke',
  'POST /api/autonomy/halt', 'POST /api/autonomy/release-halt',
  // agent plumbing and integrations
  'GET /api/agent/activity', 'GET /api/agent/approvals', 'PUT /api/agent/approvals/:id',
  'GET /api/agent/dependencies', 'GET /api/agent/mission-control', 'GET /api/agent/overview',
  'GET /api/execution-steps', 'PUT /api/execution-steps/:id',
  'GET /api/decision-rules', 'POST /api/decision-rules/evaluate', 'POST /api/triggers/check',
  'POST /api/github/sync', 'GET /api/integrations',
  // the company's own meeting notes and standups
  'GET /api/meetings', 'GET /api/meetings/:id', 'GET /api/meetings/:id/tasks', 'GET /api/meetings/dashboard',
  'GET /api/meetings/workspace-activity', 'POST /api/meetings/:id/transcript', 'POST /api/meetings/poll-gemini',
  'POST /api/meetings/run', 'POST /api/meetings/standup', 'POST /api/meetings/sync-workspace',
  'POST /api/meetings/upload-transcript', 'PUT /api/meetings/tasks/:id',
];

// ── Abiozen: the pharma business — revenue, buyers, molecules, its own marketing ──
const ABIOZEN = [
  // The supervised single-inquiry READ/PREPARE path, mounted 2026-12-28. Abiozen, because an
  // inquiry IS Abiozen's commercial record — the grant binds one company, one inquiry and one
  // action, and the draft it prepares lands on that company's thread as 'outbound_pending'.
  // Reaching any of these needs two named administrators and an atomically claimed grant; none
  // of them can dispatch, and releasing a draft still requires capability:email.send.
  'POST /api/supervised-inquiry/grants',
  'GET /api/supervised-inquiry/grants/:id',
  'POST /api/supervised-inquiry/grants/:id/approve',
  'POST /api/supervised-inquiry/grants/:id/revoke',
  'POST /api/supervised-inquiry/grants/:id/run',
  // revenue, orders, catalogue, company metrics
  'GET /api/orders', 'POST /api/orders', 'POST /api/orders/webhook',
  // Inbound courier events — shipment, transit and delivery — recorded through the existing
  // transitions. Same product as orders, because that is what they move.
  'POST /api/courier/event',
  'GET /api/skus', 'POST /api/skus', 'GET /api/skus/export', 'POST /api/skus/bulk-upload',
  'GET /api/dashboard/summary', 'GET /api/dashboard/export',
  'GET /api/metrics/today', 'GET /api/metrics/history', 'GET /api/revenue/intelligence',
  'GET /api/briefing/latest', 'GET /api/ai/latest', 'POST /api/ai/analyze',
  // buyers, leads, inquiries, reorders
  'GET /api/customers/warm-leads', 'GET /api/customers/outreach-today', 'POST /api/customers/engagement-event',
  'GET /api/leads/*', 'POST /api/leads/*', 'PUT /api/leads/*', 'GET /api/leads',
  'GET /api/inquiry/*', 'POST /api/inquiry/*', 'PUT /api/inquiry/*', 'GET /api/inquiry',
  'GET /api/reorder/*', 'POST /api/reorder/*', 'PUT /api/reorder/*',
  // outbound: Apollo, the email engine, sequence templates
  'GET /api/apollo/*', 'POST /api/apollo/*', 'GET /api/sequences/templates',
  'GET /api/email-engine/*', 'POST /api/email-engine/*', 'PUT /api/email-engine/*',
  // market + research intelligence, clinical demand, institutions, patents
  'GET /api/market/*', 'POST /api/market/*', 'PUT /api/market/*',
  'GET /api/research/*', 'POST /api/research/*', 'PUT /api/research/*',
  'GET /api/research-intelligence/*', 'POST /api/research-intelligence/*',
  'GET /api/institutions', 'GET /api/institutions/search', 'GET /api/institutions/profile',
  'GET /api/growth/intelligence', 'POST /api/growth/analyze',
  // supply side: procurement, suppliers, CPHI, Algolia sync of the Abiozen catalogue
  'GET /api/procurement/*', 'POST /api/procurement/*', 'PUT /api/procurement/*',
  'GET /api/events/cphi/exhibitors', 'GET /api/events/cphi/thin-supply', 'PUT /api/events/cphi/exhibitors/:id',
  // The floor work: which molecules sit behind a holder's count, who was met, and the follow-up.
  // Abiozen, like the rest of the CPHI surface — the event is an Abiozen sourcing trip.
  'GET /api/events/cphi/exhibitors/:id/molecules', 'GET /api/events/cphi/molecule-search',
  'GET /api/events/cphi/contacts', 'POST /api/events/cphi/contacts',
  'PUT /api/events/cphi/exhibitors/:id/meeting', 'POST /api/events/cphi/contacts/:id/email',
  // The generalised event surface. `GET /api/events` is the registry (which events exist, their
  // roles); `/api/events/:slug/sponsors` is the SCOPE Europe target list, ranked from
  // clinical_studies. Abiozen, like the rest of the event work: the trip is an Abiozen trip, and
  // the AROS and LinkAble tabs are prospect lists held in PlayNexa, not the AROS product itself.
  //
  // These must be listed BEFORE any broader '/api/events/*' pattern would be considered, and they
  // are listed concretely because an unclassified route 403s for every user under enforce — which
  // is exactly what the completeness guard caught when these were first mounted.
  'GET /api/events', 'GET /api/events/:slug/sponsors', 'GET /api/events/:slug/exhibitors',
  // The floor workflow: mark met, connect on LinkedIn, capture the card, follow up next week.
  'GET /api/events/:slug/contacts', 'POST /api/events/:slug/contacts',
  'PUT /api/events/:slug/exhibitors/:id/meeting',
  'POST /api/algolia/sync', 'POST /api/algolia/sync-abiozen',
  // Abiozen's own store SEO and LinkedIn presence
  'GET /api/seo/*', 'POST /api/seo/*',
  'GET /api/linkedin/*', 'POST /api/linkedin/*', 'PUT /api/linkedin/*',
  // LabConnect: the QC testing lab directory and each lab's own price list. Abiozen's product, on
  // the same shelf as market intelligence and research institutions — NOT a SiteNex surface, which
  // is why it is here and not in the sitenex list.
  'GET /api/labconnect/*', 'POST /api/labconnect/*', 'PUT /api/labconnect/*',
];

// ── per-product ───────────────────────────────────────────────────────────────
// PRPA — the federal procurement and funding surface. Abiozen, for the same reason the CPHI event
// surface is: the entity that would hold the contract is Abiozen, and the capability registry these
// read is Abiozen's. Listed CONCRETELY rather than as '/api/prpa/*' because an unclassified route
// 403s for every user under enforce, and a wildcard would silently absorb a future route that
// belongs somewhere else.
const PRPA = [
  'GET /api/prpa/review-queue', 'GET /api/prpa/capabilities', 'GET /api/prpa/opportunities',
  'GET /api/prpa/connectors', 'GET /api/prpa/export/opportunities.csv',
  'GET /api/prpa/tasks', 'POST /api/prpa/tasks', 'PATCH /api/prpa/tasks/:id',

  // ── the federal contract tracker (src/api/prpa.routes.js) ──────────────────
  // Every one listed concretely. A 'GET /api/prpa/*' wildcard would have covered these in one line
  // and would also have absorbed, unreviewed, any future /api/prpa route belonging to a different
  // product — and under enforce an unclassified route 403s for everybody, so the map is the thing
  // that must be explicit rather than convenient.
  // Under /prpa/tracker/* because routes.js already owns /prpa/review-queue, /prpa/capabilities and
  // /prpa/opportunities, and the first mount wins — see the header of src/api/prpa.routes.js.
  'GET /api/prpa/tracker/dataset',
  'GET /api/prpa/tracker/opportunities',
  'GET /api/prpa/tracker/opportunities/:id',
  'GET /api/prpa/tracker/opportunities/:id/documents',
  'POST /api/prpa/tracker/opportunities/:id/confirm-deadline',
  'POST /api/prpa/tracker/opportunities/:id/review',
  'POST /api/prpa/tracker/import/csv',
  'POST /api/prpa/tracker/import/url',
  'GET /api/prpa/tracker/review-queue',
  'GET /api/prpa/tracker/duplicates',
  'POST /api/prpa/tracker/duplicates/:id/resolve',
  'POST /api/prpa/tracker/assess',
  // Reads SAM.gov and writes only our own federal tables — the same work the three-hourly cron
  // does, triggered by a person looking at the board.
  'POST /api/prpa/tracker/refresh',
  'GET /api/prpa/tracker/export.csv',
  'GET /api/prpa/tracker/audit',
  'GET /api/prpa/tracker/capabilities',

  // ── the federal WORKFLOW surface (src/api/federal-workflow.routes.js) ──────
  //
  // Abiozen, for the same reason as everything above it, and for one more that is the owner's
  // standing instruction: federal contracting is held exclusively under ABIOZEN LLC. A route here
  // classified as anything else would be a route through which another product could reach the
  // federal pipeline.
  //
  // Listed concretely. A 'POST /api/federal/*' wildcard would have covered all of these in one
  // line — and would have absorbed, unreviewed, the next /api/federal route somebody adds,
  // including one that submits something.
  'GET /api/federal/capabilities',
  'POST /api/federal/capabilities',
  'POST /api/federal/capabilities/:id/activate',
  'GET /api/federal/assignments',
  'POST /api/federal/assignments',
  'POST /api/federal/assignments/:id/acknowledge',
  'POST /api/federal/assignments/:id/resolve',
  'POST /api/federal/assignments/:id/escalate',
  'GET /api/federal/verification-tasks',
  'POST /api/federal/verification-tasks/:id/settle',
  'GET /api/federal/opportunities/:id/pipeline',
  // A recorded no-bid with its evidence (owner directive 2026-12-12 item 5). Same product as the
  // rest of the federal lifecycle; writes only opportunity_bid_reviews and contacts no one.
  'POST /api/federal/opportunities/:id/no-bid',
  'POST /api/federal/opportunities/:id/proposals',
  'POST /api/federal/proposals/:id/ready',
  'POST /api/federal/proposals/:id/approve',
  // The commercial evidence an approval binds to: bid price, landed-cost components, and WHICH
  // supplier quotation they came from. Same product as the rest of the proposal lifecycle — it
  // writes only to opportunity_proposals, makes no outbound call, and contacts no supplier.
  'POST /api/federal/proposals/:id/commercial-terms',
  // Stage 8 of the workflow: the supplier quotation the commercial terms above now have to
  // RESOLVE against rather than merely name. Same product as the rest of the proposal lifecycle.
  // These write only to federal_supplier_quotations, make no outbound call, and contact no
  // supplier — recording what a supplier quoted is not asking them for a quote.
  'POST /api/federal/opportunities/:id/quotations',
  'GET /api/federal/opportunities/:id/quotations',
  'POST /api/federal/quotations/:id/verify',
  // Persistent federal RFQ letters (owner directive 2026-12-06, 15:59, items 1 and 2). Same
  // product as the rest of the federal lifecycle. NONE of these sends anything: that file has no
  // outbound HTTP client, no SES call and no queue a scheduler drains. `record-sent` writes down
  // that a HUMAN sent a letter, and the database refuses the row unless the Director's approval
  // and a verified recipient are both already on it.
  'GET /api/federal/rfq-letters',
  'GET /api/federal/rfq-letters/:id',
  'POST /api/federal/opportunities/:id/rfq-letters',
  'POST /api/federal/rfq-letters/:id/revise',
  'POST /api/federal/rfq-letters/:id/submit',
  'POST /api/federal/rfq-letters/:id/approve',
  'POST /api/federal/rfq-letters/:id/reject',
  'POST /api/federal/rfq-letters/:id/verify-contact',
  'POST /api/federal/rfq-letters/:id/record-sent',
  'POST /api/federal/rfq-letters/:id/record-response',
  'POST /api/federal/proposals/:id/close',
  // RECORDS that a person submitted a bid. It does not submit one, and there is no outbound HTTP
  // client in that file at all.
  'POST /api/federal/opportunities/:id/submissions',
  'POST /api/federal/submissions/:id/outcome',
  'GET /api/federal/pipeline',
  // Presolicitations and sources-sought notices: the stage BEFORE a bid, kept deliberately apart
  // from the biddable board. Read-only, and it cannot return a biddable notice — the query filters
  // on is_biddable, which the database computes rather than the query asserting.
  'GET /api/federal/watch-list',
];

const GOLFNEX = [
  // Content Studio is GolfNex's content pipeline.
  'GET /api/content', 'GET /api/content/:id', 'PUT /api/content/:id', 'POST /api/content/run',
];
const AROS = ['GET /api/aros/establishments'];
const SITENEX = [
  // The SiteNex screens. Wildcarded deliberately: everything under /api/sitenex is SiteNex by
  // construction, and a new route there needs no map edit to be correctly classified.
  'GET /api/sitenex/*', 'POST /api/sitenex/*', 'PUT /api/sitenex/*', 'DELETE /api/sitenex/*',
];

// ESTATENEX — the real estate investment operating system (internal use only; never sold as SaaS).
// Wildcarded for the same reason as SiteNex: everything under /api/estatenex is EstateNex by
// construction, and the router mounts nothing outside that prefix. A caller must hold 'estatenex' in
// user_products AND pass requireTier('estatenex'): two gates that fail independently.
const ESTATENEX = [
  'GET /api/estatenex/*', 'POST /api/estatenex/*', 'PUT /api/estatenex/*', 'DELETE /api/estatenex/*',
];

// ── the product is in the request ─────────────────────────────────────────────
// /api/prospects serves golfnex, favly, linkabl AND sitenex off one table, selected by `product`.
const PARAM_PRODUCT = [
  'GET /api/prospects', 'POST /api/prospects/run', 'POST /api/prospects/qualify',
  // Per-product event ingestion: the product comes from the Bearer secret in event_sources, which
  // the resolver reads from the body's product field (ingest.js validates the pair).
  'POST /api/events/ingest',
];
// What a `param:product` route means when the request names no product. These mirror the
// handlers' own defaults so the boundary agrees with the code rather than guessing: routes.js
// defaults `product` to 'golfnex' in all five prospects handlers.
const PARAM_DEFAULT = {
  'GET /api/prospects': 'golfnex',
  'POST /api/prospects/run': 'golfnex', 'POST /api/prospects/qualify': 'golfnex',
  'POST /api/events/ingest': null,
};

// ── the ROW carries the product ───────────────────────────────────────────────
// These take no product in the request: the :id identifies the row and the row knows its product.
// PUT is the worse of the two — a guessed id would not merely read another product's prospect, it
// would MODIFY it — so both are resolved by looking the row up. Neither may reach enforce mode
// without this lookup working.
const ROW_PRODUCT = {
  'GET /api/prospects/:id': 'row:prospects.product',
  'PUT /api/prospects/:id': 'row:prospects.product',
};
const ROUTE_PRODUCT = {};
for (const r of SHARED) ROUTE_PRODUCT[r] = 'shared';
for (const r of INTERNAL) ROUTE_PRODUCT[r] = 'internal';
for (const r of ABIOZEN) ROUTE_PRODUCT[r] = 'abiozen';
for (const r of PRPA) ROUTE_PRODUCT[r] = 'abiozen';
for (const r of GOLFNEX) ROUTE_PRODUCT[r] = 'golfnex';
for (const r of AROS) ROUTE_PRODUCT[r] = 'aros';
for (const r of SITENEX) ROUTE_PRODUCT[r] = 'sitenex';
for (const r of ESTATENEX) ROUTE_PRODUCT[r] = 'estatenex';
for (const r of PARAM_PRODUCT) ROUTE_PRODUCT[r] = 'param:product';
for (const [r, v] of Object.entries(ROW_PRODUCT)) ROUTE_PRODUCT[r] = v;
// Running an agent by key: the agent decides the product.
ROUTE_PRODUCT['POST /api/agent/mission-control/:key/run'] = 'param:agent';

// Agent key → product, for 'param:agent'. Keys are the REAL MC_RUNNERS keys from
// routes.js:3717 — note the '-agent' suffixes; an earlier draft of this map invented shorter
// names and the test that should have caught it was reading the wrong block of the file.
// An unlisted key is UNRESOLVABLE, which fails closed.
const AGENT_PRODUCT = {
  'ceo-agent':           'internal',   // the CEO briefing is company-wide, not one product's
  'meet-agent':          'internal',   // internal meeting notes
  'market-intelligence': 'abiozen',
  'email-engine':        'abiozen',
  'sales-agent':         'abiozen',
  'procurement-agent':   'abiozen',
  'research-agent':      'abiozen',
  'reorder-agent':       'abiozen',
  'inquiry-agent':       'abiozen',
};

const PRODUCTS = ['abiozen', 'golfnex', 'favly', 'linkabl', 'aros', 'sitenex', 'estatenex'];
// 'internal' is a pseudo-product: it lives in user_products alongside the real ones, so the
// backfill and any future grant/revoke work identically for it.
const PSEUDO_PRODUCTS = ['internal'];
// Everything the backfill must grant. Derived from the map itself, not a second hand-kept list.
const GRANTABLE = [...PRODUCTS, ...PSEUDO_PRODUCTS];
const ROW_FORM = /^row:([a-z_]+)\.([a-z_]+)$/;
const VALUES = new Set(['shared', 'internal', 'param:product', 'param:agent', ...PRODUCTS,
  ...Object.values(ROW_PRODUCT)]);

// Resolve `METHOD /path` against the map. Exact key first, then the LONGEST matching wildcard, so
// an exact entry can always override a prefix. Returns null when unclassified — never 'shared'.
function classifyRoute(method, path) {
  const key = `${String(method).toUpperCase()} ${path}`;
  if (ROUTE_PRODUCT[key]) return ROUTE_PRODUCT[key];
  let best = null, bestLen = -1;
  for (const [pattern, value] of Object.entries(ROUTE_PRODUCT)) {
    if (!pattern.endsWith('/*')) continue;
    const [pm, ppath] = pattern.split(' ');
    if (pm !== String(method).toUpperCase()) continue;
    const prefix = ppath.slice(0, -1);              // keep the trailing slash
    if (key.endsWith(' ' + ppath.slice(0, -2))) { if (prefix.length > bestLen) { best = value; bestLen = prefix.length; } continue; }
    if (path.startsWith(prefix) && prefix.length > bestLen) { best = value; bestLen = prefix.length; }
  }
  return best;
}

module.exports = { ROUTE_PRODUCT, AGENT_PRODUCT, PARAM_DEFAULT, ROW_PRODUCT, ROW_FORM,
  PRODUCTS, PSEUDO_PRODUCTS, GRANTABLE, VALUES, classifyRoute,
  SHARED, INTERNAL, ABIOZEN, PRPA, GOLFNEX, AROS, SITENEX, PARAM_PRODUCT };
