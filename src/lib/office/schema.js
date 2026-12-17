// PlayNexa AI Office — K1 company identity + K2 objective control object (schema).
//
// THE INVARIANT (claude/k1-company-identity-design.md):
//   Every autonomous-office object belongs to exactly one company, and the set of objects
//   reachable from any single autonomous execution is confined to one company — refused by the
//   DATABASE, not by the caller.
//
// WHY COMPOSITE FOREIGN KEYS AND NOT RLS.
// PostgreSQL silently bypasses row-level security for superusers, INCLUDING under FORCE ROW
// LEVEL SECURITY. DATABASE_URL connects as `postgres`. An RLS model installed under that
// connection would evaluate every policy and skip every policy, and every test written through
// the application's own pool would pass while proving nothing. Referential integrity is the only
// enforcement here that a superuser does not bypass, that does not depend on a session variable,
// and that does not depend on the shape of the query. It fires on the write, from inside the
// engine, whoever is connected and whatever they forgot.
//
// So company_id is part of every foreign key in the kernel graph:
//
//     companies(id)
//         ^
//     objectives(id, company_id)                     UNIQUE (id, company_id)
//         ^   FK (objective_id, company_id) MATCH FULL
//     agent_runs(run_id, company_id)                 UNIQUE (run_id, company_id)
//         ^   FK (run_id, company_id) MATCH FULL
//     office_cost_ledger / office_approvals / office_exceptions / office_outcomes
//
// A run carrying company A and objective B's id does not fail a check somebody wrote. The PAIR
// (B's objective, A's company) does not exist in objectives, so the insert is refused.
//
// MATCH FULL IS NOT A DETAIL. A composite FK defaults to MATCH SIMPLE, under which the
// constraint PASSES IF ANY COLUMN IS NULL. On a legacy-nullable company_id that is an evasion:
// point objective_id at another company's objective, leave company_id NULL, and the FK never
// fires. MATCH FULL permits only all-NULL (legacy, enforced on nothing) or all-present (kernel,
// fully enforced). Mutation control M2 flips it back to prove this.
//
// LEGACY ROWS. agent_runs has live rows, so company_id there is physically nullable and NOT ONE
// EXISTING ROW IS REWRITTEN. The FK is added NOT VALID: PostgreSQL still enforces it on every
// new INSERT/UPDATE while declining to re-examine history. That is the ruled behaviour exactly —
// "new kernel writes must provide company identity" without "reclassify what is already there".
//
// WHAT MARKS A WRITE AS KERNEL WORK, AND WHY NO EXISTING WRITER BREAKS. objective_id. An
// objective only exists in the table created below, and agent_runs.objective_id has never been
// populated by any caller — so every pre-existing writer inserts both columns NULL, which
// MATCH FULL permits untouched. The one wired cron keeps running exactly as it does today. There
// is no blanket NOT NULL and no blanket trigger, because either would be enforcement over an
// existing production workflow, which K1 is explicitly not authorized to introduce.

const DDL = [
  // ---------------------------------------------------------------------------------------
  // The canonical company. A stable immutable identifier; display metadata may change, the id
  // may not. Product names, tenant strings, agent names and route labels are NOT company
  // identity and must never substitute for it.
  // ---------------------------------------------------------------------------------------
  `CREATE TABLE IF NOT EXISTS companies (
     id            TEXT PRIMARY KEY,
     slug          TEXT NOT NULL UNIQUE,
     display_name  TEXT NOT NULL,
     status        TEXT NOT NULL DEFAULT 'active',
     created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CONSTRAINT companies_status_check CHECK (status IN ('active','suspended','archived'))
   )`,

  // ---------------------------------------------------------------------------------------
  // K2 — the CEO control object. Carries exactly the ruled identity and nothing invented.
  // UNIQUE (id, company_id) exists to be a composite FK target; it is not a second key.
  // ---------------------------------------------------------------------------------------
  `CREATE TABLE IF NOT EXISTS objectives (
     id              TEXT PRIMARY KEY,
     company_id      TEXT NOT NULL REFERENCES companies(id),
     objective       TEXT NOT NULL,
     priority        TEXT NOT NULL,
     kpi_metric      TEXT,
     kpi_target      NUMERIC(18,4),
     deadline        DATE,
     budget_usd      NUMERIC(12,2),
     autonomy_tier   TEXT NOT NULL,
     approval_policy TEXT NOT NULL,
     status          TEXT NOT NULL DEFAULT 'draft',
     created_by      TEXT NOT NULL,
     created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CONSTRAINT objectives_priority_check CHECK (priority IN ('P0','P1','P2','P3')),
     CONSTRAINT objectives_status_check CHECK (status IN ('draft','active','paused','met','missed','cancelled')),
     -- autonomy tier is the CEO's dial. 'none' means a human does the work; 'supervised' means
     -- every consequential action is approved first; 'bounded' means within budget and policy.
     CONSTRAINT objectives_tier_check CHECK (autonomy_tier IN ('none','supervised','bounded')),
     CONSTRAINT objectives_approval_policy_check CHECK (approval_policy IN ('all_consequential','budget_threshold','none')),
     CONSTRAINT objectives_budget_check CHECK (budget_usd IS NULL OR budget_usd >= 0)
   )`,
  // ── THE COMPANY IDENTIFIER IS IMMUTABLE, AND IT WAS NOT ───────────────────
  //
  // K1's design says "use a stable immutable company identifier" and the K1 record claimed the id
  // could not be changed. NEITHER WAS ENFORCED. The foreign keys default to NO ACTION, so an id
  // change is refused only ONCE SOMETHING REFERENCES IT — an unreferenced company's id was freely
  // mutable, and a company that has just been created is exactly the unreferenced case.
  //
  // Found on 1 Nov 2026 by a probe in office-create-first-objective.js that attempted the change
  // on PRODUCTION expecting a refusal. The refusal did not come, the write landed, and only a
  // restore line undid it. That probe has been removed and replaced with a structural check: a
  // verification must not perform the mutation it predicts will fail.
  //
  // The SLUG stays mutable on purpose: renaming "Abiozen LLC" is a display change. The id is the
  // isolation boundary that every composite foreign key depends on, and re-pointing it would
  // silently re-attribute every row that referenced it.
  `CREATE OR REPLACE FUNCTION office_companies_id_immutable() RETURNS TRIGGER AS $fn$
   BEGIN
     IF NEW.id IS DISTINCT FROM OLD.id THEN
       RAISE EXCEPTION 'a company identifier is immutable: % may not become % — it is the isolation boundary every composite foreign key depends on (rename display_name or slug instead)', OLD.id, NEW.id;
     END IF;
     RETURN NEW;
   END;
   $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_office_companies_id_immutable ON companies`,
  `CREATE TRIGGER trg_office_companies_id_immutable
     BEFORE UPDATE ON companies
     FOR EACH ROW EXECUTE FUNCTION office_companies_id_immutable()`,

  `ALTER TABLE objectives ADD CONSTRAINT uq_objectives_id_company UNIQUE (id, company_id)`,
  `CREATE INDEX IF NOT EXISTS idx_objectives_company_status ON objectives (company_id, status)`,

  // ---------------------------------------------------------------------------------------
  // agent_runs — ADDITIVE ONLY. Nullable for history; welded for kernel work.
  // ---------------------------------------------------------------------------------------
  `ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS company_id TEXT REFERENCES companies(id)`,
  `ALTER TABLE agent_runs ADD CONSTRAINT uq_agent_runs_run_company UNIQUE (run_id, company_id)`,

  // The weld. NOT VALID: enforced on every new write, history never re-examined.
  `ALTER TABLE agent_runs
     ADD CONSTRAINT fk_agent_runs_objective_company
     FOREIGN KEY (objective_id, company_id) REFERENCES objectives (id, company_id)
     MATCH FULL NOT VALID`,

  // THERE IS DELIBERATELY NO COMPANY-REQUIRED TRIGGER HERE, AND THAT IS A MEASURED DECISION.
  //
  // The first version of this file added a BEFORE INSERT trigger raising a named exception when
  // objective_id and company_id disagreed about being present, on the belief that it contributed
  // the symmetric "new kernel writes must provide company identity" requirement.
  //
  // Mutation control M3 disproved that. With the trigger dropped, MATCH FULL still refused
  // company-without-objective — because MATCH FULL rejects ANY mixed-NULL state, in BOTH
  // directions. The trigger's condition was exactly MATCH FULL's condition, so it enforced
  // nothing the foreign key did not already enforce, and it could not be shown to be
  // load-bearing by any control.
  //
  // It was removed rather than relabelled. A redundant guard carrying a comment that claims an
  // invariant is worse than no guard: the next reader believes two things protect this, weakens
  // one, and the controls still pass. The cost of removal is honest and small — a mixed-NULL
  // insert now fails with a bare foreign-key violation (SQLSTATE 23503) instead of a sentence.
  //
  // So the FULL enforcement story for agent_runs is one clause: MATCH FULL on the composite FK.
  //   objective set, company NULL  → refused (mixed)
  //   company set, objective NULL  → refused (mixed)
  //   both set, wrong pair         → refused (no such pair in objectives)
  //   both NULL                    → permitted, and INERT: such a run grants no context
  //                                  (context.js) and no kernel record can attach to it, since
  //                                  every kernel FK is itself (run_id, company_id) MATCH FULL.

  // K2 — COMPANY AND OBJECTIVE ARE IDENTITY, NOT STATE.
  //
  // MATCH FULL governs what may be INSERTED. It does not stop an UPDATE from re-pointing a run at
  // another company's objective afterwards, and it does not stop a legacy both-NULL run being
  // PROMOTED into the kernel by a later UPDATE. Either would make "this run executed for exactly
  // this company against exactly this objective" defeasible after the fact — which is the entire
  // evidentiary value of the pair.
  //
  // IS DISTINCT FROM is deliberate: it refuses NULL -> value as well as value -> other value, so
  // the INSERT is the only moment company identity can be established, and a legacy run stays
  // legacy forever.
  //
  // THIS LIVES HERE, NOT IN runs.js, AND THAT IS A MEASURED DECISION. It was first written into
  // agent_runs_transition_guard() in src/lib/runs.js, where it broke three preflight checks: those
  // checks apply migrateRuns WITHOUT migrateOffice, so agent_runs has no company_id column there
  // and the trigger body referenced a column that did not exist — every UPDATE failed. The column
  // is created by this file, so its guard belongs in this file. A second BEFORE UPDATE trigger on
  // the same table is fine; both fire.
  `CREATE OR REPLACE FUNCTION office_runs_company_immutable() RETURNS TRIGGER AS $fn$
   BEGIN
     IF NEW.company_id IS DISTINCT FROM OLD.company_id
        OR NEW.objective_id IS DISTINCT FROM OLD.objective_id THEN
       RAISE EXCEPTION 'company identity is immutable: company_id (% -> %) and objective_id (% -> %) are fixed at INSERT and may never be changed',
         OLD.company_id, NEW.company_id, OLD.objective_id, NEW.objective_id;
     END IF;
     RETURN NEW;
   END;
   $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_office_runs_company_immutable ON agent_runs`,
  `CREATE TRIGGER trg_office_runs_company_immutable
     BEFORE UPDATE ON agent_runs
     FOR EACH ROW EXECUTE FUNCTION office_runs_company_immutable()`,

  // ---------------------------------------------------------------------------------------
  // Kernel records. company_id NOT NULL from creation — no "null today, populate later". The
  // tool_call_audit.tenant_id precedent produced a column that is still null and still unread.
  // Every one of these is welded to its run by (run_id, company_id) MATCH FULL, so a row cannot
  // be filed against another company's execution.
  // ---------------------------------------------------------------------------------------
  // Owner instruction: "A missing budget must refuse autonomous execution unless a separately
  // authorized, named, time-bounded and audited exception exists."
  //
  // Every word of that is a column. `granted_by` and `reason` make it named and accountable;
  // `effective_to` is NOT NULL so it cannot be open-ended — an exception that never expires is a
  // policy change wearing an exception's clothes; `revoked_at`/`revoked_by` let it be withdrawn
  // before expiry; and the partial unique index allows exactly one ACTIVE exception per objective
  // while keeping every expired and revoked row, so the history of who permitted unmetered
  // execution and why survives.
  //
  // The composite foreign key is the same device agent_memory uses: the exception must point at an
  // objective OF THE SAME COMPANY, enforced by the database rather than by the accessor, so an
  // exception granted for one company's objective can never authorize another's.
  `CREATE TABLE IF NOT EXISTS office_budget_exceptions (
     id              TEXT PRIMARY KEY,
     company_id      TEXT NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
     objective_id    TEXT NOT NULL,
     granted_by      TEXT NOT NULL,
     reason          TEXT NOT NULL,
     effective_from  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     effective_to    TIMESTAMPTZ NOT NULL,
     revoked_at      TIMESTAMPTZ,
     revoked_by      TEXT,
     revoked_reason  TEXT,
     created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CONSTRAINT office_budget_exceptions_window CHECK (effective_to > effective_from),
     CONSTRAINT office_budget_exceptions_revocation_recorded CHECK (
       (revoked_at IS NULL AND revoked_by IS NULL)
       OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL)
     ),
     CONSTRAINT office_budget_exceptions_reason_not_blank CHECK (length(btrim(reason)) > 0),
     CONSTRAINT office_budget_exceptions_same_company
       FOREIGN KEY (objective_id, company_id) REFERENCES objectives (id, company_id)
       ON DELETE RESTRICT
   )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS office_budget_exceptions_one_active
     ON office_budget_exceptions (objective_id) WHERE revoked_at IS NULL`,

  `CREATE TABLE IF NOT EXISTS office_cost_ledger (
     id           BIGSERIAL PRIMARY KEY,
     company_id   TEXT NOT NULL REFERENCES companies(id),
     run_id       UUID NOT NULL,
     objective_id TEXT,
     provider     TEXT NOT NULL,
     model        TEXT NOT NULL,
     tokens_input  INTEGER,
     tokens_output INTEGER,
     cost_usd     NUMERIC(12,6) NOT NULL,
     at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CONSTRAINT office_cost_cost_check CHECK (cost_usd >= 0),
     CONSTRAINT fk_office_cost_run_company
       FOREIGN KEY (run_id, company_id) REFERENCES agent_runs (run_id, company_id) MATCH FULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_office_cost_company_at ON office_cost_ledger (company_id, at DESC)`,

  // ── C1 AT THE STORAGE LAYER: UNKNOWN COST MUST BE STORABLE ────────────────
  //
  // cost_usd was NOT NULL, so an unmeasurable call could not be recorded as unknown AT ALL — the
  // only way to file it was as 0, which is precisely what the ruling forbids. Fixing costOf() in
  // llm.js without this would have pushed the lie one layer down.
  //
  // The CHECK makes the two states mutually exclusive in the database, the same shape as
  // rfq_identity_decisions' refusal constraint: a row cannot claim to know a cost it does not
  // have, and cannot carry a cost while claiming not to know it.
  `ALTER TABLE office_cost_ledger ALTER COLUMN cost_usd DROP NOT NULL`,
  `ALTER TABLE office_cost_ledger ADD COLUMN IF NOT EXISTS cost_known BOOLEAN NOT NULL DEFAULT TRUE`,
  `ALTER TABLE office_cost_ledger ADD CONSTRAINT office_cost_known_shape CHECK (
     (cost_known AND cost_usd IS NOT NULL) OR (NOT cost_known AND cost_usd IS NULL))`,
  // Attribution the ruling requires alongside provider/model: which agent and workflow spent it.
  `ALTER TABLE office_cost_ledger ADD COLUMN IF NOT EXISTS agent TEXT`,
  `ALTER TABLE office_cost_ledger ADD COLUMN IF NOT EXISTS workflow TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_office_cost_unknown ON office_cost_ledger (company_id, at DESC)
     WHERE NOT cost_known`,

  `CREATE TABLE IF NOT EXISTS office_approvals (
     id            TEXT PRIMARY KEY,
     company_id    TEXT NOT NULL REFERENCES companies(id),
     run_id        UUID NOT NULL,
     objective_id  TEXT,
     action_kind   TEXT NOT NULL,
     action_payload JSONB NOT NULL,
     status        TEXT NOT NULL DEFAULT 'pending',
     owner_user_id TEXT,
     reason        TEXT NOT NULL,
     created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     acknowledged_at TIMESTAMPTZ,
     acknowledged_by TEXT,
     resolved_at   TIMESTAMPTZ,
     resolved_by   TEXT,
     resolution    TEXT,
     CONSTRAINT office_approvals_status_check CHECK (status IN ('pending','approved','rejected','expired')),
     CONSTRAINT fk_office_approvals_run_company
       FOREIGN KEY (run_id, company_id) REFERENCES agent_runs (run_id, company_id) MATCH FULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_office_approvals_company_status ON office_approvals (company_id, status, created_at)`,
  // ── A DECISION WITHOUT A RECORDED REASON IS NOT AN AUDIT TRAIL ────────────
  //
  // office_approvals carried `reason` — why the action NEEDS a human — but nothing recorded why
  // the human decided as they did. An incident review asking "why was this supplier contacted" or
  // "why was this rejected" found a status and a name and no answer, which is the same gap
  // autonomy.stop's mandatory reason exists to close.
  `ALTER TABLE office_approvals ADD COLUMN IF NOT EXISTS resolution TEXT`,

  // ── AUTHORIZATION, EXECUTION ATTEMPT AND PROVIDER ACK ARE THREE FACTS ─────
  //
  // Ruling §2. `released_at` was written by the arbitrated release claim BEFORE the supplier claim
  // and before the mailer, so a crash after it left a row saying "released" when the supplier had
  // received nothing. One timestamp cannot honestly mean human authorization, executor
  // responsibility and provider acceptance at once.
  //
  // The three facts now live in three places, and none of them is inferred from another:
  //
  //   authorization        office_approvals.status='approved' + resolved_at / resolved_by
  //   execution claimed    office_approvals.release_claimed_at / release_claimed_by  (below)
  //   attempt evidence     agent_run_events ACTION_ATTEMPTED (throws if it cannot persist)
  //   provider accepted    supplier_outreach_log.provider_accepted_at / provider_message_id
  //
  // `released_at` is RETAINED and kept in step with release_claimed_at, because existing checks and
  // the arbitration predicate reference it, but it means ONLY "the executor claimed the right to
  // attempt this" — never "the supplier received it".
  `ALTER TABLE office_approvals ADD COLUMN IF NOT EXISTS release_claimed_at TIMESTAMPTZ`,
  `ALTER TABLE office_approvals ADD COLUMN IF NOT EXISTS release_claimed_by TEXT`,

  // ── 'superseded' IS A DIFFERENT FACT FROM 'rejected' ──────────────────────
  //
  //   rejected    the proposed action reached the human decision boundary and the decision-maker
  //               declined it.
  //   superseded  the action WAS approved, and before external execution a later governance,
  //               identity, policy, configuration or factual correction made that approved action
  //               no longer executable as prepared.
  //
  // Reusing 'rejected' for the second would rewrite the first fact to represent the second. Both
  // are true of the Hetero approval and they are not the same sentence: the CEO did approve that
  // exact payload at that time, AND a newly enforced sender-provenance invariant later made it
  // ineligible. An evidence trail that cannot say both says the wrong one.
  //
  // THE SUPERSESSION IS RECORDED BESIDE THE ORIGINAL DECISION, NOT OVER IT. `resolution` holds the
  // approver's own words and is never touched here — overwriting it to add a terminal status would
  // trade the original decision evidence for the correction, which is exactly backwards.
  `ALTER TABLE office_approvals DROP CONSTRAINT IF EXISTS office_approvals_status_check`,
  `ALTER TABLE office_approvals ADD CONSTRAINT office_approvals_status_check
     CHECK (status IN ('pending','approved','rejected','expired','superseded'))`,
  `ALTER TABLE office_approvals ADD COLUMN IF NOT EXISTS superseded_at TIMESTAMPTZ`,
  `ALTER TABLE office_approvals ADD COLUMN IF NOT EXISTS superseded_by TEXT`,
  `ALTER TABLE office_approvals ADD COLUMN IF NOT EXISTS superseded_reason TEXT`,
  // What it was before, so the transition is legible without reconstructing it from timestamps.
  `ALTER TABLE office_approvals ADD COLUMN IF NOT EXISTS previous_status TEXT`,

  // ── §16: FIRST-SEND BEHAVIOUR IS DURABLE POLICY, NOT A MISSING CALLER ─────
  //
  // "Do not implement the first-send two-act policy as 'we just won't call it automatically yet.'"
  // So it is stored per objective and the executor reads it. 'explicit' means approval authorizes
  // but a separate human RELEASE is required; 'on_approval' means the executor may release once a
  // human has approved. Promotion is a deliberate, visible configuration change.
  `ALTER TABLE objectives ADD COLUMN IF NOT EXISTS release_mode TEXT NOT NULL DEFAULT 'explicit'`,
  `ALTER TABLE objectives ADD CONSTRAINT objectives_release_mode_check
     CHECK (release_mode IN ('explicit','on_approval'))`,

  // ── K7: THE THING APPROVED IS THE THING SENT ──────────────────────────────
  //
  // release() returns the STORED payload, so by construction the sent artefact is the approved
  // one — provided the stored payload cannot change after a human looked at it. Without this an
  // operator could approve email text A and email text B could be released, and every row would
  // still read "approved".
  //
  // action_kind is frozen too: approving "draft_rfq_email" must not become permission to
  // "send_payment". run_id and objective_id are frozen for the same reason company identity is.
  `CREATE OR REPLACE FUNCTION office_approvals_payload_immutable() RETURNS TRIGGER AS $fn$
   BEGIN
     IF NEW.action_payload::text IS DISTINCT FROM OLD.action_payload::text
        OR NEW.action_kind IS DISTINCT FROM OLD.action_kind
        OR NEW.run_id IS DISTINCT FROM OLD.run_id
        OR NEW.objective_id IS DISTINCT FROM OLD.objective_id
        OR NEW.company_id IS DISTINCT FROM OLD.company_id THEN
       RAISE EXCEPTION 'an approval request is immutable: action_kind, action_payload, run_id, objective_id and company_id are fixed at creation so that what was approved is what is released';
     END IF;
     RETURN NEW;
   END;
   $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_office_approvals_payload_immutable ON office_approvals`,
  `CREATE TRIGGER trg_office_approvals_payload_immutable
     BEFORE UPDATE ON office_approvals
     FOR EACH ROW EXECUTE FUNCTION office_approvals_payload_immutable()`,
  // Released-at records that the approved action was actually carried out, so an approval that was
  // granted and never used is distinguishable from one that was acted on.
  `ALTER TABLE office_approvals ADD COLUMN IF NOT EXISTS released_at TIMESTAMPTZ`,
  `ALTER TABLE office_approvals ADD COLUMN IF NOT EXISTS released_by TEXT`,

  // The exception queue. "A counter on a dashboard is not a work queue" — so every ruled field is
  // here, and an email is NOT the record: notifications point to this row, they are not it.
  `CREATE TABLE IF NOT EXISTS office_exceptions (
     id            TEXT PRIMARY KEY,
     company_id    TEXT NOT NULL REFERENCES companies(id),
     run_id        UUID NOT NULL,
     objective_id  TEXT,
     source        TEXT NOT NULL,
     reason        TEXT NOT NULL,
     severity      TEXT NOT NULL,
     status        TEXT NOT NULL DEFAULT 'open',
     owner_user_id TEXT,
     sla_hours     INTEGER,
     created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     acknowledged_at TIMESTAMPTZ,
     acknowledged_by TEXT,
     resolved_at   TIMESTAMPTZ,
     resolved_by   TEXT,
     resolution    TEXT,
     CONSTRAINT office_exceptions_severity_check CHECK (severity IN ('low','medium','high','critical')),
     CONSTRAINT office_exceptions_status_check CHECK (status IN ('open','acknowledged','resolved','wont_fix')),
     CONSTRAINT fk_office_exceptions_run_company
       FOREIGN KEY (run_id, company_id) REFERENCES agent_runs (run_id, company_id) MATCH FULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_office_exceptions_company_status ON office_exceptions (company_id, status, created_at)`,

  // Workflow outcome, kept separate from execution state on purpose:
  // execution state != workflow outcome != business effect.
  `CREATE TABLE IF NOT EXISTS office_outcomes (
     id            TEXT PRIMARY KEY,
     company_id    TEXT NOT NULL REFERENCES companies(id),
     run_id        UUID NOT NULL,
     objective_id  TEXT,
     outcome       TEXT NOT NULL,
     business_effect TEXT,
     effect_ref    TEXT,
     at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CONSTRAINT office_outcomes_outcome_check CHECK (outcome IN ('achieved','partial','no_effect','refused','failed')),
     CONSTRAINT fk_office_outcomes_run_company
       FOREIGN KEY (run_id, company_id) REFERENCES agent_runs (run_id, company_id) MATCH FULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_office_outcomes_company_at ON office_outcomes (company_id, at DESC)`,

  // ── WHO OWNS A PIECE OF COMMERCIAL WORK ──────────────────────────────────
  //
  // The worklist could name a customer and the next action, and every row read "unassigned",
  // because nothing recorded ownership. A worklist nobody owns is a list, not a workflow.
  //
  // It is keyed on the worklist item's own id (`lead-L1`, `prospect-rc-2`, `quote-Q7`) rather than
  // on a foreign key per source table. Those rows live in six different stores — two of them with
  // no company column at all — so six nullable FKs would be six chances to assign a row to the
  // wrong tenant. The item key is what a person actually points at, and the company column is what
  // scopes it.
  //
  // RELEASE IS SOFT. An assignment that ends keeps its row with `released_at` set, because who used
  // to own a piece of work is part of how it went. The partial unique index below is what makes
  // that safe: at most one LIVE owner per item per company, with history underneath it.
  `CREATE TABLE IF NOT EXISTS office_assignments (
     id            TEXT PRIMARY KEY,
     company_id    TEXT NOT NULL REFERENCES companies(id),
     item_key      TEXT NOT NULL,
     category      TEXT NOT NULL,
     owner_user_id TEXT NOT NULL,
     assigned_by   TEXT NOT NULL,
     assigned_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     due_at        TIMESTAMPTZ,
     released_at   TIMESTAMPTZ,
     released_by   TEXT,
     note          TEXT,
     CONSTRAINT office_assignments_category_check CHECK (category IN
       ('qualified_lead','customer_response','appointment','quotation',
        'order_attention','commercial_exception','overdue_follow_up'))
   )`,
  // One live owner per item. Partial, so released history does not collide with a reassignment —
  // a plain unique index would make it impossible to ever assign the same item twice.
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_office_assignments_live
     ON office_assignments (company_id, item_key) WHERE released_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_office_assignments_owner
     ON office_assignments (company_id, owner_user_id, released_at)`,
  // ── ACKNOWLEDGEMENT AND COMPLETION ───────────────────────────────────────
  //
  // Three states a person actually moves through, kept as three timestamps rather than one status
  // column: assigned (the row exists), acknowledged (they have seen it), completed (they have done
  // it). A status enum would have to be kept in step with the timestamps anyway, and the timestamps
  // are what a performance reading and an overdue reading both need.
  //
  // ACKNOWLEDGEMENT IS NOT COMPLETION AND THE DISTINCTION IS THE POINT. "Nobody has looked at this"
  // and "somebody is working on it" are different problems: the first is an escalation, the second
  // is just work in progress. Collapsing them would make a silent queue look busy.
  //
  // Additive and nullable throughout, so the rollback is dropping five columns and every existing
  // assignment reads as un-acknowledged rather than as anything invented.
  `ALTER TABLE office_assignments ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMPTZ`,
  `ALTER TABLE office_assignments ADD COLUMN IF NOT EXISTS acknowledged_by TEXT`,
  `ALTER TABLE office_assignments ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ`,
  `ALTER TABLE office_assignments ADD COLUMN IF NOT EXISTS completed_by TEXT`,
  `ALTER TABLE office_assignments ADD COLUMN IF NOT EXISTS completion_note TEXT`,
  // ── PROGRESS, WHICH IS NEITHER OF THE OTHER TWO ──────────────────────────
  //
  // Acknowledged says "I have seen this" and completed says "I have done it". Between them sits
  // the state an employee is actually in for most of the life of a commercial item: working on it,
  // with something worth telling the person who assigned it. Without a place to put that, a
  // half-finished piece of work is indistinguishable from an untouched one for as long as it takes,
  // and the only way to report anything is to complete it — which is how a queue starts lying.
  //
  // One note, overwritten, not an append-only log: the question this answers is "where is this
  // now", and a log would answer "what has happened to this", which the three timestamps plus the
  // run ledger already do. Additive and nullable, so the rollback is dropping three columns.
  `ALTER TABLE office_assignments ADD COLUMN IF NOT EXISTS progress_note TEXT`,
  `ALTER TABLE office_assignments ADD COLUMN IF NOT EXISTS progress_at TIMESTAMPTZ`,
  `ALTER TABLE office_assignments ADD COLUMN IF NOT EXISTS progress_by TEXT`,
  // The two reads this exists for: an employee's own live list, and what is overdue.
  `CREATE INDEX IF NOT EXISTS idx_office_assignments_live_owner
     ON office_assignments (company_id, owner_user_id, completed_at, due_at)`,

  // ── CUSTOMER APPOINTMENTS ────────────────────────────────────────────────
  //
  // The worklist listed this category and reported `unavailable`, because no appointments table
  // existed anywhere in the codebase and inventing one inside a read would have been worse than
  // saying so. This is that store.
  //
  // `scheduled_at` is TIMESTAMPTZ and NOT NULL: an appointment with no time is not an appointment,
  // and a timestamp without a zone is how a meeting ends up an hour out for whoever reads it.
  `CREATE TABLE IF NOT EXISTS office_appointments (
     id               TEXT PRIMARY KEY,
     company_id       TEXT NOT NULL REFERENCES companies(id),
     subject          TEXT NOT NULL,
     scheduled_at     TIMESTAMPTZ NOT NULL,
     duration_minutes INTEGER,
     customer_name    TEXT,
     customer_company TEXT,
     customer_email   TEXT,
     location         TEXT,
     owner_user_id    TEXT,
     related_item_key TEXT,
     status           TEXT NOT NULL DEFAULT 'proposed',
     outcome          TEXT,
     notes            TEXT,
     created_by       TEXT NOT NULL,
     created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CONSTRAINT office_appointments_status_check CHECK (status IN
       ('proposed','confirmed','held','cancelled','no_show'))
   )`,
  `CREATE INDEX IF NOT EXISTS idx_office_appointments_company_when
     ON office_appointments (company_id, scheduled_at)`,

  // ── RESEARCH PROSPECT OWNERSHIP ──────────────────────────────────────────
  //
  // THE SPLIT, AND WHY IT IS WHERE IT IS.
  //
  // `clinical_studies` is keyed `nct_id UNIQUE` — public ClinicalTrials.gov registry data.
  // `research_organizations` is keyed `apollo_org_id UNIQUE` — Apollo firmographics about a real
  // company. Neither is anybody's commercial secret, and both stay GLOBAL: duplicating Pfizer's
  // founding year per tenant buys nothing.
  //
  // `research_contacts` is also `apollo_contact_id UNIQUE`, and that key is load-bearing rather
  // than incidental: enrichment is hard-capped at 4 Apollo credits per Find-Contacts click
  // (resolve.js, locked Decision B). Putting company_id on the contact row would force the key to
  // become composite, so the same purchasing manager is re-enriched once per company — paid spend
  // duplicated to store a fact we already hold, against a standing instruction not to increase
  // authorized expenditure. So the DIRECTORY stays global and the RELATIONSHIP is owned.
  //
  // That relationship is this table. It is what says "this company is working this person", which
  // is the thing a company-scoped read has to filter on. A contact with NO row here is owned by
  // nobody and is therefore invisible to every company — quarantine by construction, with no
  // status column to get out of step with reality and no second table to hold it.
  //
  // `ownership_basis` is NOT NULL and CHECKed because ownership established by elimination during a
  // backfill must stay distinguishable from ownership established by a discovery run, for ever.
  // `backfill_sole_company` is the weakest basis and says so on every row that carries it.
  `CREATE TABLE IF NOT EXISTS research_prospects (
     id               TEXT PRIMARY KEY,
     company_id       TEXT NOT NULL REFERENCES companies(id),
     contact_id       TEXT NOT NULL,
     organization_id  TEXT NOT NULL,
     study_id         TEXT,
     ownership_basis  TEXT NOT NULL,
     established_by   TEXT NOT NULL,
     created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     released_at      TIMESTAMPTZ,
     released_by      TEXT,
     note             TEXT,
     CONSTRAINT research_prospects_basis_check CHECK (ownership_basis IN
       ('discovery_run','founder_assigned','backfill_sole_company'))
   )`,
  // One live owner per contact per company. Partial on released_at for the same reason as
  // office_assignments: a plain unique index would make releasing and re-acquiring a prospect
  // impossible, and the history of who worked a contact before is part of how it went.
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_research_prospects_live
     ON research_prospects (company_id, contact_id) WHERE released_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_research_prospects_company
     ON research_prospects (company_id, released_at)`,
  `CREATE INDEX IF NOT EXISTS idx_research_prospects_contact
     ON research_prospects (contact_id)`,

  // ── THE WORKFORCE DIRECTORY ──────────────────────────────────────────────
  //
  // WHAT ALREADY EXISTED, AND WHAT DID NOT. `users` (src/lib/db.js) holds id, email, name, role and
  // is_active — and nothing else. There is no employee table, no membership table and no skills
  // record anywhere in this repository; that was checked rather than assumed. So this is the
  // directory, and it REFERENCES users rather than duplicating a person: a human being is one row
  // in `users`, and this says what they do for one company.
  //
  // IT IS EMPTY UNTIL A PERSON PUTS SOMEBODY IN IT, AND THAT IS THE POINT. The instruction was not
  // to invent employee identities or availability. A member with no eligible categories is eligible
  // for nothing, a member with no working hours is treated as unknown rather than as always
  // available, and an empty directory means automatic assignment assigns nothing and raises an
  // exception — which is the honest behaviour for "we do not know who should do this".
  //
  // Workload is NOT a column. It is counted from live office_assignments, because a stored counter
  // and the assignments it describes drift the first time anything writes one without the other.
  `CREATE TABLE IF NOT EXISTS office_workforce (
     id                  TEXT PRIMARY KEY,
     company_id          TEXT NOT NULL REFERENCES companies(id),
     user_id             TEXT NOT NULL,
     display_name        TEXT,
     responsibilities    TEXT,
     eligible_categories TEXT,
     timezone            TEXT,
     work_days           TEXT,
     work_start_hour     INTEGER,
     work_end_hour       INTEGER,
     max_open_items      INTEGER,
     unavailable_until   TIMESTAMPTZ,
     unavailable_reason  TEXT,
     active              BOOLEAN NOT NULL DEFAULT TRUE,
     added_by            TEXT NOT NULL,
     added_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_by          TEXT,
     updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CONSTRAINT office_workforce_hours_check CHECK (
       (work_start_hour IS NULL AND work_end_hour IS NULL)
       OR (work_start_hour BETWEEN 0 AND 23 AND work_end_hour BETWEEN 1 AND 24
           AND work_end_hour > work_start_hour)),
     CONSTRAINT office_workforce_cap_check CHECK (max_open_items IS NULL OR max_open_items > 0)
   )`,
  // One directory entry per person per company. Not partial: a person's membership is edited, not
  // re-created, and `active` is what retires them — so unlike an assignment there is no history of
  // repeated acquisition to preserve.
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_office_workforce_member
     ON office_workforce (company_id, user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_office_workforce_company
     ON office_workforce (company_id, active)`,

  //
  // ⚠️ research_outreach.company_id IS NOT ADDED HERE, AND THE REASON IS MIGRATION ORDER.
  //
  // src/lib/migrate-all.js runs this schema (step "office schema") BEFORE "research intelligence
  // phase 3", which is what CREATEs research_outreach. An `ALTER TABLE research_outreach` in this
  // array therefore raises 42P01 on a fresh database — and 42P01 is deliberately NOT in IGNORABLE,
  // because an office migration that swallows "table does not exist" hides every real missing
  // dependency it has. It would also break the ~20 validator scripts that call migrateOffice
  // standalone against a cluster with no research tables at all.
  //
  // So that column lives in db.js beside the table it extends, in the step that owns it. This
  // table has no such problem: it only needs `companies`, which is created above.
];

// Statements that are idempotent only by swallowing "already exists" — ALTER TABLE ADD CONSTRAINT
// has no IF NOT EXISTS form. 42710 = duplicate_object, 42P07 = duplicate_table, 42701 =
// duplicate_column. Anything else propagates: a migration that hides a real error is worse than
// one that fails.
const IGNORABLE = new Set(['42710', '42P07', '42701']);

async function migrateOffice(query) {
  for (const stmt of DDL) {
    try {
      await query(stmt);
    } catch (e) {
      if (!IGNORABLE.has(e.code)) {
        throw new Error(`office schema failed on [${stmt.slice(0, 72).replace(/\s+/g, ' ')}…]: ${e.message}`);
      }
    }
  }
  return { ok: true };
}

// The kernel tables. The read-side architectural check (scripts/check-office-scope-discipline.js)
// reads this list, so adding a kernel table automatically brings it under that check rather than
// requiring somebody to remember to list it twice.
const KERNEL_TABLES = Object.freeze([
  'objectives',
  'office_cost_ledger',
  'office_approvals',
  'office_exceptions',
  'office_outcomes',
  // Both carry company_id and are read by the worklist, so their predicates belong in scope.js
  // like every other kernel table. Listing them here is what brings them under
  // check-office-scope-discipline.js automatically, rather than relying on someone remembering.
  'office_assignments',
  'office_appointments',
  // research_prospects IS the ownership record for discovered commercial relationships, so the
  // predicate that decides which company may see a prospect belongs in scope.js under the same
  // rule as every other company-scoped table.
  //
  // ⚠️ research_outreach IS DELIBERATELY NOT LISTED, and the omission is a limit rather than an
  // oversight. It now carries company_id, so by the rule above it ought to be here — but its DDL
  // lives in src/lib/db.js (migrateResearchIntelligencePhase3), and db.js is product code, which
  // this check never exempts. Listing it would fail the check on the schema file itself, and the
  // only honest fixes are to move that DDL into this file or to exempt db.js. Exempting product
  // code is exactly what the check's own exemption rule forbids.
  //
  // What holds in the meantime: every company-scoped READ of a company's drafts goes through
  // scope.js because the join to research_prospects does, and that IS scanner-enforced. What does
  // not hold: a raw `SELECT ... FROM research_outreach` elsewhere in product code is not caught.
  // Closing it means moving the research-intel Phase 3 DDL out of db.js into this file, which is
  // a migration-ownership change and not part of this one.
  'research_prospects',
  // The workforce directory decides WHO may be given a company's customer, so the predicate that
  // scopes a member to a tenant belongs in scope.js with the rest.
  'office_workforce',
]);

module.exports = { migrateOffice, KERNEL_TABLES, DDL };
