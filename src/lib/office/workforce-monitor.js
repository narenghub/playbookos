// ── IS THE COMMERCIAL WORKFORCE WORKING, AND WHAT DID IT EARN? ───────────────
//
//   GET /api/office/workforce            and once a day in the in-app feed (daily-7cst-ceo-briefing)
//
// Founder, 23 Dec 2026: automated monitoring of agent availability, task completion, failures, response
// times, qualified leads, quotations, conversions, cash collected and contribution profit.
//
// READS ONLY, from records that already exist: workflow_health, worker_tasks, inquiries, office_approvals,
// invoices and payments. It starts nothing and sends nothing.
//
// TWO RULES. An agent stopped by a policy is reported as STOPPED with the stop's own words, never as
// healthy because it is quiet: from 18 to 23 December the Commercial Manager did no work and nothing
// said so. And a figure that cannot be measured is 'absent' or 'unreadable', never zero.
'use strict';

const { assertContext } = require('./context');

const AGENT_JOBS = Object.freeze({
  Sales: ['abiozen-commercial-manager-shift', 'hourly-17-sales-replies', 'abiozen-demand-pipeline'],
  Inquiry: ['inquiry-triage-15m', 'hourly-45-inquiry-poll'],
  Procurement: ['procurement-preparation-hourly', 'weekly-tue-9cst-procurement-rfqs', 'weekly-thu-9cst-procurement-followup'],
  Compliance: ['weekly-mon-7cst-data-accuracy'],
  Finance: ['hourly-send-reconciliation'],
  Operations: ['office-worker-cycle', 'cloud-claimer-2m', 'quarter-hourly-office-recovery', 'office-memory-reconcile'],
});

// A customer is somebody outside. Our own staff, our suppliers, test domains and rows marked spam or test are
// excluded here, once, so that no figure below can count one of our own trials as demand.
const GENUINE = `i.status NOT IN ('spam','test_data') AND COALESCE(i.buyer_email,'') <> ''
  AND i.buyer_email !~* '@(abiozen|adificetechnologies|adifice)[.]' AND i.buyer_email !~* '@(ex|example)[.]com$'
  AND NOT EXISTS (SELECT 1 FROM suppliers s WHERE LOWER(s.contact_email) = LOWER(i.buyer_email))`;

const counted = (value) => ({ state: 'counted', value });

async function one(query, sql, params = []) {
  try {
    const n = ((await query(sql, params)).rows[0] || {}).n;
    if (n === null || n === undefined) return { state: 'none', detail: 'nothing to measure yet' };
    return counted(Number(n));
  } catch (e) {
    return { state: ['42P01', '42703'].includes(e.code) ? 'absent' : 'unreadable', detail: e.message };
  }
}

function jobState(row, now, H) {
  if (!row) return 'never ran';
  if (row.last_outcome === 'stopped') return 'stopped';
  if (row.last_outcome === 'failure') return 'failing';
  const every = H.EXPECTED_INTERVAL_MINUTES[row.workflow];
  const since = row.last_success_at ? (now - new Date(row.last_success_at).getTime()) / 60000 : Infinity;
  return every && since > every * 2 ? 'late' : 'working';
}

async function agents(query, now) {
  const H = require('../workflow-health');
  const rows = new Map((await query('SELECT * FROM workflow_health')).rows.map((r) => [r.workflow, r]));
  return Object.entries(AGENT_JOBS).map(([agent, names]) => {
    const jobs = names.map((name) => {
      const r = rows.get(name);
      const state = jobState(r, now, H);
      return { job: name, state, last_success_at: (r && r.last_success_at) || null,
        failures_in_a_row: Number((r && r.consecutive_failures) || 0),
        why: state === 'stopped' ? r.last_detail || r.last_error || null : state === 'failing' ? r.last_error : null };
    });
    const working = jobs.filter((j) => j.state === 'working').length;
    return { agent, state: working === jobs.length ? 'working' : working ? 'partly working' : 'not working', jobs };
  });
}

/** Everything the founder asked to see. `ctx` carries the company; `now` is injectable for tests. */
async function workforce(ctx, { query = require('../db').query, now = Date.now() } = {}) {
  assertContext(ctx);
  const co = ctx.companyId;
  const n = (sql, params) => one(query, sql, params);
  const out = { ok: true, company_id: co, generated_at: new Date(now).toISOString() };
  try { out.agents = await agents(query, now); } catch (e) { out.agents = { state: 'unreadable', detail: e.message }; }

  const task = (where) => n(`SELECT COUNT(*)::int n FROM worker_tasks WHERE company_id=$1 AND created_at > NOW() - INTERVAL '7 days' AND ${where}`, [co]);
  out.tasks_7_days = { created: await task('TRUE'), completed: await task(`state='COMPLETED'`),
    failed: await task(`state='FAILED'`), needs_a_person: await task(`state='NEEDS_RESOLUTION'`) };

  // Median hours from the enquiry to the first letter PREPARED, and to the first one DELIVERED. They are
  // different facts: the first is the workforce, the second includes how long approval took.
  const hours = (dir) => n(`SELECT ROUND((PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY h))::numeric, 1) n FROM (
      SELECT EXTRACT(EPOCH FROM MIN(m.created_at::timestamptz) - i.created_at::timestamptz) / 3600 h
        FROM inquiries i JOIN inquiry_messages m ON m.inquiry_id = i.id AND m.direction = '${dir}'
       WHERE ${GENUINE} AND i.created_at::timestamptz > NOW() - INTERVAL '30 days'
       GROUP BY i.id, i.created_at) t`);
  // Quotations come from the approval kernel through its accessor, then match against genuine buyers.
  let held; let external;
  try {
    held = await require('./scope').approvalsForReview(ctx, { statuses: ['pending', 'approved', 'rejected', 'expired', 'superseded'] }, { query });
    external = new Set((await query(`SELECT i.id FROM inquiries i WHERE ${GENUINE} AND i.quote_ref IS NOT NULL`)).rows.map((r) => r.id));
  } catch (e) { held = e; }
  const quotes = (test) => (held instanceof Error ? { state: 'unreadable', detail: held.message }
    : counted(new Set(held.filter((a) => a.action_kind === 'buyer_email' && ((a.action_payload || {}).commercial || {}).quote_ref
      && external.has(a.action_payload.inquiry_id) && test(a)).map((a) => a.action_payload.inquiry_id)).size));
  const sent = await n(`SELECT COUNT(*)::int n FROM inquiries i WHERE ${GENUINE} AND i.quote_ref IS NOT NULL
     AND i.status IN ('quote_sent','negotiating','accepted','payment_pending','payment_received','in_production','shipped','completed')`);
  const accepted = await n(`SELECT COUNT(*)::int n FROM inquiries i WHERE ${GENUINE} AND i.accepted_at IS NOT NULL`);
  out.response_hours_30_days = { to_prepared_reply: await hours('outbound_pending'), to_delivered_reply: await hours('outbound') };
  // Through commercial-records, which owns this figure. Cash collected is not recognised revenue, and
  // currencies are never added together.
  const cash = await require('./commercial-records').collectedByCurrency(ctx, {}, { query }).then((rows) => {
    const usd = rows.find((r) => r.currency === 'USD');
    const other = rows.filter((r) => r.currency !== 'USD');
    return { usd: counted(usd ? usd.collected_cents / 100 : 0),
      other: other.length ? counted(other.map((r) => `${r.currency} ${r.collected_cents / 100}`).join(', '))
        : { state: 'none', detail: 'no payment in another currency' } };
  }, (e) => { const bad = { state: 'unreadable', detail: e.message }; return { usd: bad, other: bad }; });
  out.commercial = {
    genuine_inquiries_30_days: await n(`SELECT COUNT(*)::int n FROM inquiries i WHERE ${GENUINE} AND i.created_at::timestamptz > NOW() - INTERVAL '30 days'`),
    // Qualified: a named product and quantity, and the buyer's details given. Not the same as approved.
    qualified_leads: await n(`SELECT COUNT(*)::int n FROM inquiries i WHERE ${GENUINE} AND i.molecule_name IS NOT NULL
       AND i.quantity_requested > 0 AND i.kyb_status IN ('provided','passed') AND i.status <> 'closed'`),
    quotations_prepared: quotes(() => true),
    quotations_awaiting_decision: quotes((a) => a.status === 'pending'),
    quotations_sent: sent,
    quotations_accepted: accepted,
    conversion_pct: sent.value ? counted(Math.round(((accepted.value || 0) / sent.value) * 1000) / 10)
      : { state: 'none', detail: 'no quotation has been sent' },
    cash_collected_usd: cash.usd,
    cash_collected_other_currencies: cash.other,
  };
  // Profit needs the documented cost of what was paid for. Without a paid order there is none to state,
  // and an estimate would be a second, invented answer.
  out.commercial.contribution_profit_usd = out.commercial.cash_collected_usd.value > 0
    ? { state: 'absent', detail: 'money was collected; profit is stated only from the documented cost of each paid order, which is reviewed by a person' }
    : out.commercial.cash_collected_usd.state === 'counted' ? counted(0) : out.commercial.cash_collected_usd;
  out.waiting = {
    supplier_replies_to_read: await n(`SELECT COUNT(*)::int n FROM approval_queue WHERE status='pending' AND action_type='supplier_reply_received'`),
    sourcing_for_buyers: await n(`SELECT COUNT(*)::int n FROM approval_queue WHERE status='pending' AND action_type='source_for_inquiry'`),
    founder_approvals: held instanceof Error ? { state: 'unreadable', detail: held.message } : counted(held.filter((a) => a.status === 'pending').length),
    other_proposals: await n(`SELECT COUNT(*)::int n FROM approval_queue WHERE status='pending' AND action_type NOT IN ('source_for_inquiry','supplier_reply_received')`),
  };
  return out;
}

const show = (m) => (m && m.state === 'counted' ? String(m.value) : m && m.state === 'none' ? '-' : `UNKNOWN (${(m && m.detail) || 'not read'})`);

/** Plain text, for the feed. */
function render(w) {
  const lines = [];
  for (const a of Array.isArray(w.agents) ? w.agents : []) {
    lines.push(`${a.agent}: ${a.state}`);
    for (const j of a.jobs.filter((x) => x.state !== 'working')) lines.push(`  ${j.job}: ${j.state}${j.why ? ` (${String(j.why).slice(0, 120)})` : ''}`);
  }
  if (!Array.isArray(w.agents)) lines.push(`Agents: ${show(w.agents)}`);
  for (const [title, group] of [['Tasks, 7 days', w.tasks_7_days], ['Hours to reply, 30 days', w.response_hours_30_days],
    ['Commercial', w.commercial], ['Waiting for a person', w.waiting]]) {
    lines.push('', title);
    for (const [k, v] of Object.entries(group)) lines.push(`  ${k.replace(/_/g, ' ')}: ${show(v)}`);
  }
  return lines.join('\n');
}

/** Once a day, workday or not, into the in-app feed, which keeps the history. Never throws. */
async function reportDaily({ query = require('../db').query, notify = require('../notify').notify } = {}) {
  try {
    const co = await require('./financial-ownership').resolveCompanyForAgent(require('./commercial-manager').AGENT, { query });
    if (co.refusal) {
      return await notify({ product: 'playbookos', kind: 'agent_failed', severity: 'warning', link_page: 'operations',
        title: 'Workforce: no company assigned', body: co.detail || co.refusal });
    }
    const w = await workforce(Object.freeze({ companyId: co.companyId }), { query });
    const list = Array.isArray(w.agents) ? w.agents : [];
    const idle = list.filter((a) => a.state !== 'working').length;
    return await notify({ product: 'playbookos', kind: 'run_complete', severity: idle || !list.length ? 'warning' : 'info',
      link_page: 'operations', title: `Workforce: ${list.length - idle} of ${Object.keys(AGENT_JOBS).length} agents fully working`, body: render(w) });
  } catch (e) { console.error(`[workforce] daily report failed: ${e.message}`); return null; }
}

module.exports = { AGENT_JOBS, GENUINE, workforce, render, reportDaily };
