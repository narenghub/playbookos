'use strict';

// ── WHO OWNS THE MONEY, AND WHAT HAPPENS WHEN THE BOOKS FAIL ────────────────
//
// Founder authorization 2026-12-14 item 5: "Implement explicit agent-to-company mapping. Ensure
// financial recording failures create durable reconciliation tasks and prevent inappropriate
// downstream fulfillment. Do not permit silent financial record loss."
//
// Each clause answers a specific defect found on 2026-12-14, and the defect is worth stating because
// it is not obvious from the code:
//
//   MAPPING            The inquiry agent resolved its company through resolveSoleCompanyForAgent,
//                      which REFUSES with `ambiguous_company` the moment a second company is active
//                      — "which board this employee may work is UNKNOWN. Refusing rather than
//                      picking one." Correct, and with no mapping to fall back on it means the
//                      money paths stop working the day a second company exists.
//
//   DURABLE TASK       Those paths are called NON-FATALLY, so the failure was a console line and an
//                      office-activity row. An order was still taken, still shipped, still marked
//                      delivered — and nothing was invoiced. The orders continued; the books
//                      stopped, logged where no founder looks. That is the silent loss.
//
//   BLOCK DOWNSTREAM   And nothing stopped the next stage. A shipment went out against an order
//                      whose payment was never recorded, which is the expensive direction: goods
//                      leave, and the only record that anything is owed is the one that failed.
//
// ── WHY office_exceptions COULD NOT BE REUSED, THOUGH IT IS THE RIGHT SHAPE ──
//
// `office_exceptions` is exactly a durable task for a human and already has accessors. It carries
//   CONSTRAINT fk_office_exceptions_run_company
//     FOREIGN KEY (run_id, company_id) REFERENCES agent_runs (run_id, company_id) MATCH FULL
// so an exception cannot exist without a real agent_run for that company. A Stripe webhook is not
// an objective run, and opening one requires an ACTIVE objective — which before commissioning does
// not exist. Reusing it would mean the reconciliation task fails exactly when the system is least
// commissioned, which is precisely when a money failure is most likely. Hence a runless table.
//
// Neither table is a kernel table, so this module owns its own SQL — see scope.js on that rule.

const { assertContext } = require('./context');

const q = (deps) => (deps && deps.query) || require('../db').query;

const RECONCILIATION_STAGES = Object.freeze(['payment', 'balance', 'shipment', 'delivery', 'invoice']);
const RECONCILIATION_STATUSES = Object.freeze(['open', 'resolved', 'wont_fix']);

const DDL = [
  // ── WHICH COMPANY AN AGENT WORKS FOR, STATED RATHER THAN INFERRED ─────────
  //
  // One row per agent. `company_id` is a real FK, so a mapping cannot name a company that does not
  // exist, and `active` lets an agent be stood down without deleting the record of who it worked
  // for — the same reason the stops table is append-only.
  `CREATE TABLE IF NOT EXISTS agent_company_assignments (
     agent_name  TEXT PRIMARY KEY,
     company_id  TEXT NOT NULL REFERENCES companies(id),
     active      BOOLEAN NOT NULL DEFAULT TRUE,
     assigned_by TEXT NOT NULL,
     assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     note        TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS idx_agent_company_active
     ON agent_company_assignments (company_id, active)`,

  // ── A FINANCIAL RECORD THAT DID NOT GET WRITTEN, KEPT UNTIL SOMEBODY ACTS ─
  //
  // `amount_cents` is nullable because the amount is sometimes exactly what could not be
  // determined. `attempts` counts retries so a task that keeps failing is visible as persistent
  // rather than as new each time.
  `CREATE TABLE IF NOT EXISTS financial_reconciliation_tasks (
     id          TEXT PRIMARY KEY,
     company_id  TEXT NOT NULL REFERENCES companies(id),
     order_ref   TEXT NOT NULL,
     inquiry_id  TEXT,
     stage       TEXT NOT NULL,
     amount_cents BIGINT,
     error       TEXT NOT NULL,
     status      TEXT NOT NULL DEFAULT 'open',
     attempts    INTEGER NOT NULL DEFAULT 1,
     created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     resolved_at TIMESTAMPTZ,
     resolved_by TEXT,
     resolution  TEXT,
     CONSTRAINT frt_stage_check CHECK (stage IN ('payment','balance','shipment','delivery','invoice')),
     CONSTRAINT frt_status_check CHECK (status IN ('open','resolved','wont_fix')),
     CONSTRAINT frt_amount_check CHECK (amount_cents IS NULL OR amount_cents >= 0),
     CONSTRAINT frt_resolved_check CHECK (
       (status = 'open' AND resolved_at IS NULL)
       OR (status <> 'open' AND resolved_at IS NOT NULL AND resolved_by IS NOT NULL))
   )`,
  // ONE open task per order and stage. A redelivered webhook that keeps failing must raise the
  // attempt count on the same task, not a queue of identical ones — a hundred copies of the same
  // problem reads as a hundred problems and gets ignored as noise.
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_frt_open_order_stage
     ON financial_reconciliation_tasks (company_id, order_ref, stage) WHERE status = 'open'`,
  `CREATE INDEX IF NOT EXISTS idx_frt_company_status
     ON financial_reconciliation_tasks (company_id, status, created_at DESC)`,
];

async function migrateFinancialOwnership(qq) {
  for (const sql of DDL) {
    try { await qq(sql); } catch (e) { if (e.code !== '42710') throw e; }
  }
  for (const t of ['agent_company_assignments', 'financial_reconciliation_tasks']) {
    const r = await qq(`SELECT to_regclass($1) IS NOT NULL AS present`, [`public.${t}`]);
    if (!r.rows[0] || r.rows[0].present !== true) throw new Error(`${t} was not created`);
  }
  const uq = await qq(
    `SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='uq_frt_open_order_stage'`);
  if (!uq.rows.length) {
    throw new Error('uq_frt_open_order_stage is missing — a repeatedly failing webhook would queue '
      + 'a duplicate reconciliation task per delivery, and a hundred copies of one problem reads as '
      + 'noise rather than as a problem');
  }
  return { ok: true };
}

/**
 * Which company an agent works for.
 *
 * The mapping is consulted FIRST and is authoritative. Only when an agent has no mapping does this
 * fall back to the sole-company rule, so a single-company deployment keeps working untouched while
 * a mapped agent keeps working after a second company is activated.
 *
 * Returns `{ companyId, basis }` or `{ refusal, detail }`. It never picks between companies: an
 * unmapped agent in a multi-company deployment is a configuration gap, and guessing which board an
 * employee may work is worse than refusing.
 */
async function resolveCompanyForAgent(agentName, deps = {}) {
  if (!agentName) return { refusal: 'no_agent_name' };
  const query = q(deps);

  let mapped;
  try {
    mapped = await query(
      `SELECT a.company_id, c.status
         FROM agent_company_assignments a
         JOIN companies c ON c.id = a.company_id
        WHERE a.agent_name = $1 AND a.active = TRUE`, [agentName]);
  } catch (e) {
    // An unreadable mapping is not an absent mapping. Falling through to the sole-company rule here
    // would silently widen authority at the moment the authority table is broken.
    return { refusal: 'mapping_unreadable', detail: e.message };
  }

  if (mapped.rows.length === 1) {
    if (mapped.rows[0].status !== 'active') {
      return { refusal: 'mapped_company_inactive',
        detail: `${agentName} is mapped to a company whose status is ${mapped.rows[0].status}` };
    }
    return { companyId: mapped.rows[0].company_id, basis: 'explicit_mapping' };
  }

  const CM = require('./commercial-manager');
  const sole = await CM.resolveSoleCompanyForAgent({ query });
  if (sole.refusal) {
    return { refusal: sole.refusal,
      detail: (sole.detail ? sole.detail + ' ' : '')
        + `No explicit mapping exists for ${agentName}; add one to agent_company_assignments.` };
  }
  return { companyId: sole.companyId, basis: 'sole_active_company' };
}

/** Record that an agent works a company. Idempotent on the agent. */
async function assignAgentToCompany(ctx, { agentName, assignedBy, note = null }, deps = {}) {
  assertContext(ctx);
  if (!agentName) throw new Error('assignAgentToCompany requires an agentName');
  if (!assignedBy) throw new Error('assignAgentToCompany requires assignedBy — who decided this');
  const res = await q(deps)(
    `INSERT INTO agent_company_assignments (agent_name, company_id, assigned_by, note)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (agent_name) DO UPDATE
       SET company_id = EXCLUDED.company_id, active = TRUE,
           assigned_by = EXCLUDED.assigned_by, assigned_at = NOW(), note = EXCLUDED.note
     RETURNING agent_name, company_id, active, assigned_at`,
    [agentName, ctx.companyId, assignedBy, note]
  );
  return res.rows[0];
}

/**
 * A financial record did not get written. Keep it until somebody acts.
 *
 * Idempotent per order and stage: a repeated failure raises `attempts` on the existing open task.
 * NEVER THROWS — a reconciliation task that fails to record is the silent loss it exists to
 * prevent, so a failure here is returned and the caller still has the error in hand.
 */
async function openReconciliationTask(ctx, {
  orderRef, inquiryId = null, stage, amountCents = null, error,
}, deps = {}) {
  try {
    assertContext(ctx);
    if (!RECONCILIATION_STAGES.includes(stage)) {
      return { ok: false, error: `stage must be one of ${RECONCILIATION_STAGES.join(', ')}` };
    }
    const id = `frt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const res = await q(deps)(
      `INSERT INTO financial_reconciliation_tasks
         (id, company_id, order_ref, inquiry_id, stage, amount_cents, error)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (company_id, order_ref, stage) WHERE status = 'open'
       DO UPDATE SET attempts = financial_reconciliation_tasks.attempts + 1,
                     error = EXCLUDED.error, updated_at = NOW()
       RETURNING id, attempts, created_at`,
      [id, ctx.companyId, String(orderRef), inquiryId, stage, amountCents, String(error)]
    );
    return { ok: true, task: res.rows[0] };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

/** Open reconciliation tasks, newest first. The founder's queue. */
async function openReconciliationTasks(ctx, { limit = 100 } = {}, deps = {}) {
  assertContext(ctx);
  const n = Number.isInteger(limit) && limit > 0 && limit <= 500 ? limit : 100;
  const res = await q(deps)(
    `SELECT id, order_ref, inquiry_id, stage, amount_cents, error, attempts, created_at, updated_at
       FROM financial_reconciliation_tasks
      WHERE company_id = $1 AND status = 'open'
      ORDER BY created_at DESC LIMIT ${n}`, [ctx.companyId]);
  return res.rows;
}

/** Close one. Scoped by company as well as id, so one company cannot close another's task. */
async function resolveReconciliationTask(ctx, { id, resolvedBy, resolution, wontFix = false }, deps = {}) {
  assertContext(ctx);
  if (!resolvedBy) throw new Error('resolveReconciliationTask requires resolvedBy');
  const res = await q(deps)(
    `UPDATE financial_reconciliation_tasks
        SET status = $4, resolved_at = NOW(), resolved_by = $3, resolution = $5, updated_at = NOW()
      WHERE id = $1 AND company_id = $2 AND status = 'open'
      RETURNING id, status, resolved_at`,
    [id, ctx.companyId, resolvedBy, wontFix ? 'wont_fix' : 'resolved', resolution || null]
  );
  return res.rows[0] || null;
}

/**
 * May this order proceed to fulfillment?
 *
 * The expensive direction is goods leaving against an order whose payment was never recorded: the
 * shipment is irreversible and the only record that anything is owed is the one that failed. So
 * this refuses on two conditions, and says which:
 *
 *   - an OPEN reconciliation task for this order, at any stage
 *   - no invoice at all for this order
 *
 * FAILS CLOSED. If the check itself cannot be evaluated the answer is "do not ship", because an
 * unreadable guard treated as permission is how a block stops being a block.
 */
async function fulfillmentAllowed(ctx, { orderRef }, deps = {}) {
  try {
    assertContext(ctx);
    const query = q(deps);

    const tasks = await query(
      `SELECT id, stage, error FROM financial_reconciliation_tasks
        WHERE company_id = $1 AND order_ref = $2 AND status = 'open'`,
      [ctx.companyId, String(orderRef)]);
    if (tasks.rows.length) {
      return { allowed: false, reason: 'open_reconciliation_task',
        detail: `${tasks.rows.length} unresolved financial record(s) for ${orderRef}: `
          + tasks.rows.map((t) => `${t.stage} (${t.error})`).join('; ')
          + '. Shipping now sends goods against an order whose money was never recorded.',
        tasks: tasks.rows };
    }

    const CHAIN = require('./commercial-chain');
    const bal = await CHAIN.orderBalance(ctx, { orderRef }, deps);
    if (!bal) {
      return { allowed: false, reason: 'no_invoice',
        detail: `No invoice exists for ${orderRef}, so nothing records what is owed.` };
    }
    return { allowed: true, balance: bal };
  } catch (e) {
    return { allowed: false, reason: 'check_failed',
      detail: `The fulfillment check could not be evaluated (${e && e.message}), so shipment is `
        + 'refused rather than permitted.' };
  }
}

module.exports = {
  RECONCILIATION_STAGES,
  RECONCILIATION_STATUSES,
  migrateFinancialOwnership,
  resolveCompanyForAgent,
  assignAgentToCompany,
  openReconciliationTask,
  openReconciliationTasks,
  resolveReconciliationTask,
  fulfillmentAllowed,
};
