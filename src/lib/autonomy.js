// ── THE KILL SWITCH ──────────────────────────────────────────────────────────
//
// P0.2. Stops autonomous execution without a deploy. Approved design:
// claude/p0-2-kill-switch-approved-design.md
//
// ── WHY A TABLE AND NOT A FLAG ───────────────────────────────────────────────
//
// `process.env` is captured at launch, so a Railway variable stops nothing until the container
// restarts — on 12 Oct that cost us 52 of 53 messages. And a deploy is not a stop mechanism: on
// 27 Oct a push's webhook was dropped and the commit sat undeployed for twenty minutes while
// /health happily reported the old one. So the switch lives in a row that any connection can write
// and every process re-reads, and the break-glass path is a direct INSERT that does not pass
// through the HTTP control plane it exists to stop.
//
// ── SEMANTICS: ADDITIVE, NEVER OVERRIDABLE ───────────────────────────────────
//
// ANY applicable stop = STOP. There is no "most specific wins", and there is no ALLOW row type at
// all — which is why no narrower configuration can bypass a broader stop. That is a property of the
// schema, not of this code being careful.
//
// ── THINKING vs ACTING ───────────────────────────────────────────────────────
//
// A consequential action (email, WhatsApp, an outbound post, spend) is stopped by a stop at any
// scope. Read-only reasoning is stopped ONLY by a stop on its own capability. So a global stop
// halts every external action while leaving analysis available — "stop all external actions but
// keep analysing what happened" is expressible, which it would not be if fail-closed were applied
// uniformly. Uniform fail-closed would also turn a transient database blip into a total outage,
// including of the analysis needed to diagnose it.
//
// ── FAIL-CLOSED, AND WHAT A STALE CACHE MAY NOT DO ───────────────────────────
//
// When kill-state cannot be determined, a consequential action is refused. A cached verdict is
// honoured only inside its TTL; past that, with the read still failing, consequential actions are
// refused rather than allowed on the strength of an old answer. The moment kill-state is
// unknowable, consequential autonomy halts.
//
// ── LATENCY, WITHOUT NEW INFRASTRUCTURE ──────────────────────────────────────
//
// Postgres LISTEN/NOTIFY — already in the database, no Redis. A trigger NOTIFYs on any change to
// the stop table, including a break-glass INSERT, and the listener invalidates the snapshot, so
// propagation is effectively immediate.
//
// Correctness NEVER depends on that. A dropped listener connection is silent, which is this
// codebase's signature failure mode, so the TTL poll is the floor: 1s for consequential lookups,
// 15s for read-only ones. Worst case with a dead listener is a ~1s window, inside the ≤2s target.
// The listener is an accelerator and nothing more.
'use strict';

const SCOPE_TYPES = ['global', 'company', 'agent', 'workflow', 'capability'];

// Stable capability identifiers, not implementation function names. Reserved but NOT implemented in
// P0.2: deployment.execute, quote.send, payment.execute, external.post. The namespace is preserved
// so adding one later is a row, not a migration.
// `worker.execute` — the capability the macOS worker acts under (M7.1, ported 2026-12-16). It is
// DELIBERATELY separate from the reserved `deployment.execute`: running a bounded worker task must
// never implicitly grant permission to deploy software. The two are never aliased and never
// collapsed for convenience; src/lib/worker/auth.js throws outright if asked to act under the
// latter, rather than absorbing it as a routine denial.
//
// Adding the name HERE is what makes a stop on it expressible. src/lib/worker/auth.js, leases.js and
// identity-schema.js all already pass 'worker.execute', and matchStop() matches a capability stop
// against that string — so before this registration a `capability:worker.execute` stop could not be
// created at all, and the kill switch for the execution node read as protection while halting
// nothing. That is the same defect shape as a guard whose field never existed.
//
// It is NOT added to autonomy-policy's AUTHORIZABLE_CAPABILITIES, and that asymmetry is the point:
// a STOP on worker execution should always be available, while a standing policy granting an agent
// unattended worker execution is a materially larger authorization than one granting an email, and
// belongs to a separate decision rather than arriving as a side effect of making the stop work.
// `prospecting.discover` is registered for the SAME REASON as worker.execute above, and the
// reasoning transfers line for line. src/lib/agents/prospecting/index.js passes that string to
// checkStopped before its first Google Places call, and matchStop() matches a capability stop
// against it — but until the name was registered here, stop() refused to create the stop at all
// ("matches nothing, so this stop would protect nothing"). So the one pipeline in this system that
// spends money on every run could be halted by a company or global stop and by nothing narrower,
// while a `capability:prospecting.discover` hold looked like the available control and was
// unopenable. A guard whose field never existed.
//
// Also NOT added to AUTHORIZABLE_CAPABILITIES, for the same asymmetry: a stop on paid discovery
// should always be available, while a standing policy granting an agent unattended spend on an
// external provider is a materially larger authorization and belongs to its own decision.
const CAPABILITIES = ['email.send', 'whatsapp.send', 'llm.call', 'worker.execute',
  'prospecting.discover'];

const TTL_CONSEQUENTIAL_MS = 1000;
const TTL_READONLY_MS = 15000;
const QUERY_TIMEOUT_MS = 2000;

const DDL = [
  `CREATE TABLE IF NOT EXISTS autonomy_stops (
     scope_type TEXT NOT NULL,
     scope_key  TEXT NOT NULL DEFAULT '',
     reason     TEXT NOT NULL,
     set_by     TEXT,
     set_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     PRIMARY KEY (scope_type, scope_key)
   )`,
  // Append-only. Nothing in the application UPDATEs or DELETEs from it: deleting the active stop row
  // must not erase the evidence that autonomy was stopped.
  `CREATE TABLE IF NOT EXISTS autonomy_events (
     id         BIGSERIAL PRIMARY KEY,
     at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     action     TEXT NOT NULL,
     scope_type TEXT,
     scope_key  TEXT,
     reason     TEXT NOT NULL,
     actor      TEXT,
     detail     JSONB
   )`,
  `CREATE INDEX IF NOT EXISTS idx_autonomy_events_at ON autonomy_events (at DESC)`,
  // The history and the NOTIFY are written by a TRIGGER rather than by the route handler, so a
  // break-glass `INSERT INTO autonomy_stops ...` typed into a database console gets both for free.
  // If this lived in the HTTP layer, the emergency path would be the one path with no audit trail.
  `CREATE OR REPLACE FUNCTION autonomy_stops_audit() RETURNS trigger AS $fn$
   DECLARE who TEXT;
   BEGIN
     who := COALESCE(NULLIF(current_setting('autonomy.actor', true), ''), 'sql-break-glass');
     IF TG_OP = 'DELETE' THEN
       INSERT INTO autonomy_events (action, scope_type, scope_key, reason, actor)
         VALUES ('RESUME', OLD.scope_type, OLD.scope_key,
                 COALESCE(NULLIF(current_setting('autonomy.resume_reason', true), ''),
                          'resumed (no reason recorded — break-glass path)'), who);
     ELSE
       INSERT INTO autonomy_events (action, scope_type, scope_key, reason, actor)
         VALUES ('STOP', NEW.scope_type, NEW.scope_key, NEW.reason, who);
     END IF;
     PERFORM pg_notify('autonomy_stop', TG_OP);
     RETURN NULL;
   END;
   $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_autonomy_stops_audit ON autonomy_stops`,
  `CREATE TRIGGER trg_autonomy_stops_audit
     AFTER INSERT OR UPDATE OR DELETE ON autonomy_stops
     FOR EACH ROW EXECUTE FUNCTION autonomy_stops_audit()`,
];

async function migrateAutonomy(query) {
  for (const sql of DDL) await query(sql);
}

// ── the cache ────────────────────────────────────────────────────────────────
let snapshot = { at: 0, stops: null };   // stops: array of rows, or null = never loaded
let listener = { alive: false, starting: false, stop: null };

function resetForTests() {
  snapshot = { at: 0, stops: null };
  listener = { alive: false, starting: false, stop: null };
}

function withTimeout(p, ms) {
  let t;
  return Promise.race([
    Promise.resolve(p).finally(() => clearTimeout(t)),
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`autonomy lookup timed out after ${ms}ms`)), ms); }),
  ]);
}

async function refresh(query, now) {
  const r = await withTimeout(query('SELECT scope_type, scope_key, reason FROM autonomy_stops'), QUERY_TIMEOUT_MS);
  snapshot = { at: now, stops: r.rows };
  return snapshot.stops;
}

// Best-effort LISTEN. Never awaited by a caller, never able to fail a check: if it cannot be
// established the TTL floor is what keeps the switch correct.
function ensureListener(deps) {
  if (listener.alive || listener.starting) return;
  let fn = deps.listen;
  if (!fn) { try { fn = require('./db').listen; } catch (_) { return; } }
  if (typeof fn !== 'function') return;
  listener.starting = true;
  Promise.resolve(fn('autonomy_stop', () => { snapshot.at = 0; }))
    .then((stop) => { listener = { alive: true, starting: false, stop }; })
    .catch(() => { listener = { alive: false, starting: false, stop: null }; });
}

// ── the decision ─────────────────────────────────────────────────────────────
// Reported broadest-first, so an operator reading a refusal sees "global" rather than whichever
// narrower scope happened to be checked first.
// ── THE STOP/READ SERIALISATION KEY ─────────────────────────────────────────
//
// One advisory-lock key shared by the stop WRITER and by any reader that must
// not decide against a stale view of the stops table. A phantom row cannot be
// locked — it does not exist yet — so row locks and even SERIALIZABLE cannot
// order an insert against a read that touches a different table. An advisory
// lock exists whether or not the row does, which is exactly what is needed.
//
// EXPORTED so a reader cannot drift onto a different number: both sides import
// this constant rather than writing their own literal.
//
// ⚠️ SCOPE OF THE GUARANTEE: this orders the APPLICATION writer, stop(). A
// break-glass `INSERT INTO autonomy_stops` typed into a database console takes
// no lock and is not ordered by it — deliberately, because the emergency path
// must never be blocked by application code. The audit trigger still records
// it, so such an insert is visible after the fact, just not serialised.
const AUTONOMY_STOP_LOCK_KEY = 8472310145;

const BREADTH = { global: 0, company: 1, agent: 2, workflow: 3, capability: 4 };

function matchStop(stops, scopes, consequential) {
  const hits = [];
  for (const s of stops) {
    const t = s.scope_type;
    // Read-only reasoning is stopped only by a stop on its own capability. Every other scope is an
    // instruction about ACTING, and thinking is not acting.
    if (!consequential && t !== 'capability') continue;
    if (t === 'global') hits.push(s);
    else if (scopes[t] && s.scope_key === scopes[t]) hits.push(s);
  }
  hits.sort((a, b) => BREADTH[a.scope_type] - BREADTH[b.scope_type]);
  return hits[0] || null;
}

/**
 * The only question callers ask. Returns null when the action may proceed, or
 * { scope_type, scope_key, reason, unknown? } when it must not.
 *
 * scopes: { company?, agent?, workflow?, capability? }
 * consequential: true for anything with an effect outside this process (default).
 */
async function checkStopped(scopes = {}, { consequential = true, deps = {} } = {}) {
  const query = deps.query || require('./db').query;
  const now = (deps.now ? deps.now() : Date.now());
  const ttl = consequential ? TTL_CONSEQUENTIAL_MS : TTL_READONLY_MS;

  ensureListener(deps);

  let stops = snapshot.stops;
  const age = now - snapshot.at;
  if (stops === null || age >= ttl) {
    try {
      stops = await refresh(query, now);
    } catch (e) {
      // Kill-state is unknowable. A consequential action is refused; analysis continues.
      // A stale snapshot is NOT honoured here — it is past its TTL, which is the whole point.
      if (consequential) {
        return {
          scope_type: 'global',
          scope_key: '',
          reason: `kill-state could not be determined (${e.message}) — refusing consequential action`,
          unknown: true,
        };
      }
      return null;
    }
  }
  return matchStop(stops, scopes, consequential);
}

// ── writing a stop ───────────────────────────────────────────────────────────
// A reason is mandatory and must be meaningful: "incident reconstruction" is the entire point of
// the field, and "x" reconstructs nothing.
const MIN_REASON = 10;

// ── K8: SCOPE KEYS MUST NAME SOMETHING ──────────────────────────────────────
//
// THE DEFECT. matchStop() matches by EXACT string equality (`s.scope_key === scopes[t]`), so a
// stop whose key no caller ever passes matches nothing — for ever. Before K8 such a stop was
// accepted, stored, audited and reported as successful: `capability='email_send'` (the real key is
// `email.send`) or `agent='seo'` (the real name is `seo-agent`) produced a row that looked like
// protection and was not. A STOP that accepts a nonexistent scope and reports success is false
// safety evidence, which is worse than no stop at all, because the operator stops looking.
//
// WHICH DIRECTION TO FAIL. Rejecting a LEGITIMATE stop is far worse than accepting a useless one:
// it denies an operator the ability to halt something. So validation only ever rejects a key that
// is known to match nothing, and the vocabularies it checks are DERIVED from the authoritative
// registries rather than copied into a second hand-written list (the mistake that put five copies
// of SOURCES in this repo):
//
//   capability  → CAPABILITIES, the closed vocabulary callers actually pass
//   workflow    → the cron names in CRON_SCOPES, plus anything registerScopes() has declared
//   agent       → the agent names in CRON_SCOPES, plus anything registerScopes() has declared
//   company     → NOT checked here. P0.2 made the company key free text on purpose, "so a new
//                 business needs no migration", and K1's companies table is not readable from a
//                 synchronous function. stop() checks it asynchronously against that table
//                 instead, and only when the table exists — see below.
//
// Non-cron owners declare their own names once, where they are defined, via registerScopes().
// That is what "derived from authoritative registered scopes" means here: nobody maintains a
// duplicate, and an owner that forgets to register cannot be stopped by name — which is a loud,
// testable failure rather than a silent one.

const EXTRA_SCOPES = { workflow: new Set(), agent: new Set() };

// ── THE AI OFFICE'S SCOPES ARE DECLARED, NOT DISCOVERED ─────────────────────
//
// registerScopes() runs as a side effect of REQUIRING the module that owns the scope, so the
// vocabulary an operator sees depended on which modules happened to be loaded in that process.
// `objective-review` was invisible to any process that had not required executive-agent — so a
// legitimate stop could be rejected as an unknown key at exactly the moment somebody needed it,
// and `knownScopeKeys` would under-report what is stoppable.
//
// A kill switch whose vocabulary varies by import graph is not a kill switch you can rely on under
// pressure, so the office's scopes are declared here, statically, the same way CRON_SCOPES are.
// registerScopes() remains for genuinely dynamic owners (a validation workflow that exists only
// while a script runs), and it is still additive-only.
//
// Keys already present in CRON_SCOPES — quarter-hourly-office-recovery, procurement-agent — are
// not repeated; knownScopeKeys unions and de-duplicates.
const OFFICE_SCOPES = Object.freeze({
  workflows: Object.freeze([
    'objective-review',           // office/executive-agent.js
    'governed-rfq-generation',    // office/procurement-rfq.js
    'governed-rfq-release',       // office/execute.js — R1, the only outbound office path
    // ── LEGACY EXTERNAL SENDERS, NAMED SO THEY CAN BE STOPPED INDIVIDUALLY ──
    //
    // These are NOT governed office workflows. They are pre-kernel paths that email people
    // OUTSIDE the company on their own schedule, with no approval boundary — and until they were
    // named here the only scope that reached them was `capability:email.send`, which also silences
    // the 6pm scores, the briefings and the alerts. Containing one ungoverned sender meant
    // stopping all internal mail with it.
    //
    // Naming them buys precise containment with the mechanism that already exists, rather than a
    // second parallel one. Each is retired from this list when its workflow is migrated into the
    // governed architecture — not before.
    'legacy-inquiry-buyer-email',   // agents/inquiry-agent.js — autonomous AI email to BUYERS
    'legacy-supplier-rfq-email',    // agents/procurement-agent.js — weekly supplier RFQs
    // Founder directive 2026-12-13 (Release Freeze) §2: two more commercial senders that reached
    // a provider with no name an operator could stop, so only capability:email.send — which also
    // silences invitations, reminders and every other business — could hold them.
    'cphi-followup',                // campaigns/cphi-runner.js — hourly CPHI Gmail follow-ups
    'legacy-cphi-contact-email',    // api/routes.js — admin "email this CPHI contact" route
  ]),
  agents: Object.freeze([
    'executive-agent',            // office/executive-agent.js
    'release-executor',           // office/execute.js
    'inquiry-agent',              // agents/inquiry-agent.js
  ]),
});

/**
 * Declare scope keys that are not cron names. Called by the module that owns them, at load.
 * Additive only: it can never remove a key, so it cannot narrow what an operator may stop.
 */
function registerScopes({ workflows = [], agents = [] } = {}) {
  for (const w of workflows) if (w) EXTRA_SCOPES.workflow.add(String(w));
  for (const a of agents) if (a) EXTRA_SCOPES.agent.add(String(a));
  return { workflows: EXTRA_SCOPES.workflow.size, agents: EXTRA_SCOPES.agent.size };
}

/** Every key an operator may legitimately stop, for a scope type. Derived, never maintained. */
function knownScopeKeys(scope_type) {
  if (scope_type === 'capability') return [...CAPABILITIES].sort();
  if (scope_type === 'workflow') {
    return [...new Set([...Object.keys(CRON_SCOPES), ...OFFICE_SCOPES.workflows,
      ...EXTRA_SCOPES.workflow])].sort();
  }
  if (scope_type === 'agent') {
    const fromCrons = Object.values(CRON_SCOPES).map((m) => m && m.agent).filter(Boolean);
    return [...new Set([...fromCrons, ...OFFICE_SCOPES.agents, ...EXTRA_SCOPES.agent])].sort();
  }
  return null;   // company: free text by design; global: no key
}

// A near-miss is the likely typo, so it is named in the error. An operator who typed `email_send`
// is not helped by a list of 40 workflows.
function nearest(key, candidates) {
  const k = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
  const hit = candidates.find((c) => c.toLowerCase().replace(/[^a-z0-9]/g, '') === k);
  if (hit) return hit;
  return candidates.find((c) => c.toLowerCase().includes(String(key).toLowerCase())
    || String(key).toLowerCase().includes(c.toLowerCase())) || null;
}

function validate({ scope_type, scope_key, reason }) {
  if (!SCOPE_TYPES.includes(scope_type)) {
    return `scope_type must be one of ${SCOPE_TYPES.join(', ')}`;
  }
  if (scope_type === 'global') {
    if (scope_key) return "global stop takes no scope_key";
  } else if (!scope_key || !String(scope_key).trim()) {
    return `${scope_type} stop requires a scope_key`;
  }
  if (!reason || String(reason).trim().length < MIN_REASON) {
    return `reason is required and must be at least ${MIN_REASON} characters — it is what an incident review reads`;
  }

  // K8. Only for the scope types with a closed, derivable vocabulary.
  const known = knownScopeKeys(scope_type);
  if (known && !known.includes(String(scope_key))) {
    const did = nearest(scope_key, known);
    return `${scope_type} "${scope_key}" matches nothing, so this stop would protect nothing`
      + (did ? ` — did you mean "${did}"?` : ` — valid: ${known.slice(0, 12).join(', ')}${known.length > 12 ? `, … (${known.length} total)` : ''}`);
  }
  return null;
}

// Actor travels to the audit trigger through a transaction-local setting, so the trigger records it
// without the application writing the history row itself (and therefore without being able to
// forget to).
async function stop({ scope_type, scope_key = '', reason, actor }, { deps = {} } = {}) {
  const err = validate({ scope_type, scope_key, reason });
  if (err) return { ok: false, error: err };

  // K8, company scope. Not checked in validate() because that function is synchronous and the
  // authoritative source is K1's companies table. Checked here, and ONLY when that table exists:
  // if it does not (an older deploy, a fixture that applied migrateRuns without migrateOffice) we
  // cannot know, and refusing a stop we merely failed to verify is the dangerous direction. On
  // production the table exists, which K1 validated.
  if (scope_type === 'company') {
    const query = deps.query || require('./db').query;
    try {
      const exists = (await query(`SELECT to_regclass('companies') AS t`)).rows[0].t;
      if (exists) {
        const hit = await query(`SELECT 1 FROM companies WHERE id = $1 OR slug = $1 LIMIT 1`, [scope_key]);
        if (!hit.rows.length) {
          return { ok: false,
            error: `company "${scope_key}" is not a known company, so this stop would protect nothing` };
        }
      }
    } catch (e) {
      // Verification unavailable. Proceed rather than deny a halt on an unverifiable key.
      console.error(`[autonomy] company scope key could not be verified (${e.message}); accepting the stop`);
    }
  }
  const withTransaction = deps.withTransaction || require('./db').withTransaction;
  await withTransaction(async (client) => {
    await client.query('SELECT set_config($1, $2, true)', ['autonomy.actor', String(actor || 'unknown')]);
    // Serialise against readers that are mid-decision. Taken BEFORE the insert
    // and held to commit, so a reader either sees this stop or ran entirely
    // before it existed — both are legal serial orders; a reader deciding from
    // a view this insert has already invalidated is not.
    await client.query('SELECT pg_advisory_xact_lock($1)', [AUTONOMY_STOP_LOCK_KEY]);
    await client.query(
      `INSERT INTO autonomy_stops (scope_type, scope_key, reason, set_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (scope_type, scope_key) DO UPDATE SET reason = $3, set_by = $4, set_at = NOW()`,
      [scope_type, scope_key, String(reason).trim(), String(actor || 'unknown')],
    );
  });
  snapshot.at = 0;   // this process sees it immediately; others via NOTIFY or the TTL floor
  return { ok: true };
}

async function resume({ scope_type, scope_key = '', reason, actor }, { deps = {} } = {}) {
  if (!SCOPE_TYPES.includes(scope_type)) return { ok: false, error: `scope_type must be one of ${SCOPE_TYPES.join(', ')}` };
  if (!reason || String(reason).trim().length < MIN_REASON) {
    return { ok: false, error: `reason is required for a resume too, and must be at least ${MIN_REASON} characters` };
  }
  const withTransaction = deps.withTransaction || require('./db').withTransaction;
  const n = await withTransaction(async (client) => {
    await client.query('SELECT set_config($1, $2, true)', ['autonomy.actor', String(actor || 'unknown')]);
    await client.query('SELECT set_config($1, $2, true)', ['autonomy.resume_reason', String(reason).trim()]);
    const r = await client.query('DELETE FROM autonomy_stops WHERE scope_type = $1 AND scope_key = $2',
      [scope_type, scope_key]);
    return r.rowCount;
  });
  snapshot.at = 0;
  return { ok: true, removed: n };
}

async function listStops({ deps = {} } = {}) {
  const query = deps.query || require('./db').query;
  const r = await query('SELECT scope_type, scope_key, reason, set_by, set_at FROM autonomy_stops ORDER BY set_at DESC');
  return r.rows;
}

async function history({ limit = 50, deps = {} } = {}) {
  const query = deps.query || require('./db').query;
  const r = await query(
    'SELECT id, at, action, scope_type, scope_key, reason, actor, detail FROM autonomy_events ORDER BY at DESC, id DESC LIMIT $1',
    [Math.min(Math.max(1, Number(limit) || 50), 500)],
  );
  return r.rows;
}

// Every refusal is recorded. A silently suppressed email is indistinguishable from the failure that
// lost 1,113 of them over eight weeks, so a stop that cannot be seen afterwards is not a safety
// control — it is a second outage wearing the first one's clothes.
//
// Fire-and-forget: a refusal must never throw into the caller it is protecting. When the database is
// the thing that is down, the console line is the last channel there is, and it is tagged so it can
// be found.
// ── A GOVERNED CHANGE THAT IS NOT A STOP ────────────────────────────────────
//
// autonomy_stops gets its audit from a TRIGGER, so even break-glass SQL is recorded. Decision A
// changes objectives.release_mode instead, which that trigger cannot see — so an authorization to
// release without a human would otherwise leave no trace of who granted it or what it was before.
//
// Awaited, unlike recordRefusal. A refusal has already happened and its audit is best-effort; this
// records an authorization being GRANTED, and the caller needs to know whether the record landed
// before reporting success.
async function recordAutonomyDecision({
  action, scopeType, scopeKey, reason, actor, detail = {}, deps = {},
}) {
  const query = deps.query || require('./db').query;
  if (!actor) throw new Error('an autonomy decision needs an actor');
  if (!reason || String(reason).trim().length < MIN_REASON) {
    throw new Error(`an autonomy decision needs a reason of at least ${MIN_REASON} characters`);
  }
  await query(
    `INSERT INTO autonomy_events (action, scope_type, scope_key, reason, actor, detail)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [action, scopeType, scopeKey || '', reason, actor, JSON.stringify(detail)],
  );
}

function recordRefusal({ stop: s, what, detail = {}, deps = {} }) {
  const query = deps.query || require('./db').query;
  try {
    const p = query(
      `INSERT INTO autonomy_events (action, scope_type, scope_key, reason, actor, detail)
       VALUES ('REFUSED', $1, $2, $3, $4, $5::jsonb)`,
      [s.scope_type, s.scope_key || '', s.reason, 'policy',
        JSON.stringify({ what, ...detail, unknown_kill_state: !!s.unknown })],
    );
    if (p && typeof p.catch === 'function') {
      p.catch((e) => console.error(`[STOPPED_BY_POLICY] could not record refusal of ${what}: ${e.message}`));
    }
  } catch (e) {
    console.error(`[STOPPED_BY_POLICY] could not record refusal of ${what}: ${e.message}`);
  }
}

// ── cron name → scope, so a company or agent stop reaches scheduled work ─────
//
// withAlerts only knows the workflow name. Without this map a company-scope stop would silently
// cover nothing scheduled — it would appear to work, which is the failure mode this whole week has
// been about. A test asserts that every withAlerts(...) name in server.js appears here, so a new
// cron cannot quietly escape company and agent stops: it fails preflight instead.
//
// company is null where the job is platform-level rather than one business's: halting all of
// Abiozen should not stop a data-accuracy audit that exists to tell you what the halt did.
const CRON_SCOPES = {
  // K4 activation. Platform-level: recovery belongs to no one business, so company/agent are null
  // and only a global or workflow stop halts it. Registered here so scopesForCron() returns real
  // scopes AND so K8 accepts `workflow=quarter-hourly-office-recovery` as a stoppable target.
  'quarter-hourly-office-recovery':          { company: null,      agent: null },
  // The autonomous worker cycle and its memory reconciliation (2026-12-16). company is null and the
  // agent is 'office-initiator' for the reason the initiator itself gives: it checks each company's
  // stop before opening a run, so a stop on Abiozen halts Abiozen's initiations and leaves the
  // others running, while one agent stop reaches the whole sweep at once.
  'office-worker-cycle':                     { company: null,      agent: 'office-initiator' },
  // The Railway-side claimer (2026-12-22). company and agent are BOTH null, deliberately, and this
  // is the declaration rather than an omission — the gate requires every withAlerts name to appear
  // here, and it is right to: a cron absent from this map silently escapes company and agent stops.
  //
  // Null company is the correct value, not a convenience. This cron claims work for whichever
  // company queued it, and every per-task control already runs inside claimTask: the kill switch,
  // the worker authorization, the company scope and the synthetic predicate. Those are the SAME
  // gates the office iMac passes. Giving the cloud an extra company-level gate the iMac does not
  // have would mean two execution environments governed differently for identical work, when the
  // operating model is that PlayNexa One governs both centrally. A global or workflow stop still
  // halts it, which is the level this process actually operates at.
  'cloud-claimer-2m':                        { company: null,      agent: null },
  // Reconciliation is a SEPARATE agent on purpose, not tidiness. It repairs the record of work that
  // has already finished, so halting new initiation must not also halt the thing that keeps the
  // ledger honest — and the reverse. It is also deliberately NOT gated on capability:worker.execute
  // for the same reason: after a halt is exactly when you want the outcome record correct, and a
  // stop that froze repair would leave a known-wrong ledger with no way to fix it.
  'office-memory-reconcile':                 { company: null,      agent: 'office-reconciler' },
  // R1 reconciliation. Platform-level like the reaper: reporting unresolved external attempts
  // belongs to no one business, and an operator halting Abiozen should not blind the channel that
  // says which supplier correspondence is in an unknown state.
  'hourly-send-reconciliation':              { company: null,      agent: null },
  // The ABIOZEN AI Commercial Manager's shift. Scoped to the agent, not platform-level: halting the
  // employee must not also halt the platform jobs, and halting the platform must still halt it —
  // which is what an agent scope beneath the global one already gives. The module also declares
  // this key through registerScopes at load, so the stop is nameable before the cron first fires;
  // both are listed because an operator reaching for a halt should find it whether the process has
  // loaded the module yet or not.
  'abiozen-commercial-manager-shift':        { company: 'abiozen', agent: 'abiozen-commercial-manager' },
  'abiozen-demand-pipeline':                 { company: 'abiozen', agent: 'abiozen-demand-pipeline' },
  // TWO watchdogs, both registered. They read different channels — the first `workflow_health`, the
  // second the C13 heartbeat ledger — so an unregistered one is not a tidier list, it is a cron the
  // kill switch cannot name and scopesForCron() cannot scope.
  //
  // Platform-level for the same reason as the two above, plus one of their own: an operator stopping
  // a single company must not blind the channel that reports whether the platform's own scheduled
  // work is running at all. Stopping either deliberately is still possible — `workflow=<name>` —
  // which is right, because choosing to stop being told is a decision, and it is recorded as
  // `stopped` rather than passing for health.
  'hourly-50-workflow-watchdog':             { company: null,      agent: null },
  // C13: platform watchdog for missed runs and alert-channel health.
  'heartbeat-watchdog':                      { company: null,      agent: null },
  'daily-gmail-archive-retention':           { company: 'abiozen', agent: null },
  // EstateNex morning briefing (Directive 007 §10). Not an Abiozen job; writes only its own run log.
  'estatenex-daily-briefing':                { company: null,      agent: null },
  'daily-0utc-metrics-snapshot':             { company: null,      agent: null },
  // SAM.gov harvest. company-scoped: it writes federal_opportunities rows for ONE company, so
  // halting Abiozen must halt it. agent null — it reads a public index and files what it finds;
  // no agent decides anything, and nothing leaves the system as a result of it running.
  'sam-gov-harvest-3h':                      { company: 'abiozen', agent: null },
  // grants.gov harvest. Same reasoning as the SAM.gov harvest above: it writes
  // funding_opportunities rows for ONE company, so halting Abiozen must halt it. agent null —
  // it reads a public API and files what it finds, decides nothing, and sends nothing.
  'grants-gov-harvest-6h':                   { company: 'abiozen', agent: null },
  // Commercial prospect discovery. Company-scoped, so halting Abiozen halts it; and agent-scoped,
  // UNLIKE the two harvests above, because this one acts for a named employee rather than filing
  // public records — an operator stopping that employee must stop its discovery too, and the module
  // declares the same agent key through registerScopes at load so the stop is nameable before the
  // cron first fires.
  //
  // Registered here because an unregistered name is not a smaller stop, it is NO stop:
  // validate()/K8 refuses a scope_key outside this vocabulary on the grounds that it "matches
  // nothing, so this stop would protect nothing". The cron-alerts test is what caught the omission.
  'commercial-discovery-daily':              { company: 'abiozen', agent: 'abiozen-commercial-discovery' },
  // Inquiry triage. company-scoped so halting Abiozen halts it; agent 'inquiry-agent' so the
  // existing per-agent stop reaches it too. It drafts and never sends, but a stop on the inquiry
  // agent should still silence everything that writes into that mailbox.
  'inquiry-triage-15m':                      { company: 'abiozen', agent: 'inquiry-agent' },
  'daily-7cst-command-center-briefing':      { company: 'abiozen', agent: null },
  'weekly-mon-8utc-goal-engine':             { company: 'abiozen', agent: null },
  'weekly-mon-8utc-growth-agent':            { company: 'abiozen', agent: 'market-intelligence' },
  'weekly-mon-8utc-seo-agent':               { company: 'abiozen', agent: 'seo-agent' },
  'daily-8utc-github-sync':                  { company: null,      agent: null },
  'weekly-mon-9utc-weekly-analysis':         { company: 'abiozen', agent: null },
  'weekly-mon-9utc-revenue-intel':           { company: 'abiozen', agent: null },
  'weekly-mon-9cst-market-intelligence':     { company: 'abiozen', agent: 'market-intelligence' },
  'weekly-mon-930cst-email-engine':          { company: 'abiozen', agent: 'email-engine' },
  'hourly-17-sales-replies':                 { company: 'abiozen', agent: 'sales-agent' },
  'daily-18utc-milestone-triggers':          { company: 'abiozen', agent: null },
  'daily-18utc-performance-scoring':         { company: null,      agent: null },
  'daily-18utc-goal-divergence':             { company: 'abiozen', agent: null },
  'weekly-tue-9cst-procurement-rfqs':        { company: 'abiozen', agent: 'procurement-agent' },
  'daily-9cst-inquiry-agent':                { company: 'abiozen', agent: 'inquiry-agent' },
  'hourly-45-inquiry-poll':                  { company: 'abiozen', agent: 'inquiry-agent' },
  'daily-12cst-product-shadow-read':         { company: null,      agent: null },
  'weekly-wed-10cst-reorder-agent':          { company: 'abiozen', agent: 'reorder-agent' },
  'weekly-sun-20cst-reorder-agent':          { company: 'abiozen', agent: 'reorder-agent' },
  'nightly-23cst-research-agent':            { company: 'abiozen', agent: 'research-agent' },
  'weekly-mon-8cst-research-digest':         { company: 'abiozen', agent: 'research-agent' },
  'daily-2cst-research-intel':               { company: 'abiozen', agent: 'research-agent' },
  'weekly-mon-11cst-meet-agent':             { company: 'abiozen', agent: 'meet-agent' },
  'weekly-fri-16cst-meet-agent':             { company: 'abiozen', agent: 'meet-agent' },
  'biz-hours-2h-gemini-notes':               { company: 'abiozen', agent: 'meet-agent' },
  'weekly-thu-9cst-procurement-followup':    { company: 'abiozen', agent: 'procurement-agent' },
  'daily-2230cst-procurement-ist-briefing':  { company: 'abiozen', agent: 'procurement-agent' },
  'daily-130cst-dev-seo-ist-briefing':       { company: 'abiozen', agent: 'seo-agent' },
  'daily-7cst-ceo-briefing':                 { company: null,      agent: 'ceo-agent' },
  'weekly-mon-10cst-linkedin-content':       { company: 'abiozen', agent: 'linkedin-agent' },
  'weekdays-8cst-us-team-briefing':          { company: null,      agent: null },
  'hourly-05-cphi-followup':                 { company: 'abiozen', agent: 'cphi-followup' },
  'hourly-25-cphi-reply-sync':               { company: 'abiozen', agent: 'cphi-followup' },
  'weekly-mon-7cst-data-accuracy':           { company: null,      agent: null },
  'weekly-mon-620cst-research-ingest':       { company: 'abiozen', agent: 'research-agent' },
  'weekday-910cst-outreach-agent':           { company: 'abiozen', agent: 'outreach-agent' },
};

function scopesForCron(name) {
  const m = CRON_SCOPES[name] || {};
  return { workflow: name, company: m.company || undefined, agent: m.agent || undefined };
}

module.exports = {
  AUTONOMY_STOP_LOCK_KEY,
  SCOPE_TYPES, CAPABILITIES, CRON_SCOPES,
  TTL_CONSEQUENTIAL_MS, TTL_READONLY_MS, QUERY_TIMEOUT_MS, MIN_REASON,
  migrateAutonomy, checkStopped, stop, resume, listStops, history,
  recordRefusal, recordAutonomyDecision, scopesForCron, validate, matchStop,
  registerScopes, knownScopeKeys,
  resetForTests,
};
