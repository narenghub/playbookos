// ── OPERATING THE OFFICE FROM THE APPLICATION ───────────────────────────────
//
//   POST /api/office/commercial-manager/run   trigger a shift now
//   GET  /api/office/briefing                 what the office actually did
//
// Owner directive 2026-12-09 §3: "Immediately after successful deployment, trigger the first
// ABIOZEN AI Commercial Manager shift. Do not wait for the next scheduled cron execution." And §7:
// the briefing, built from actual claims, findings and commercial records.
//
// ── WHY A TRIGGER ROUTE AND NOT A SHELL COMMAND ─────────────────────────────
//
// There is no shell available to this session inside Railway's network — no SSH client exists in
// the agent container and openssh-client has no installation candidate — and the founder has said
// twice that he should not need to run command-line scripts. The cron fires at 13 past every third
// hour; an on-demand trigger is the difference between demonstrating a shift now and waiting for
// the clock.
//
// ── IT ADDS NO AUTHORITY ────────────────────────────────────────────────────
//
// `runShift` is the same function the cron calls. It reads the kill switch first, claims every item
// before touching it, and has no transport or model client reachable from its module graph —
// scripts/check-commercial-manager-isolation.js walks that graph and fails the build if one
// appears. So this route cannot send anything or spend anything, whoever calls it. The one thing it
// can do that the cron cannot is run at a moment somebody chose.
//
// Both routes are adminOnly. The briefing in particular aggregates the whole company's commercial
// position, which is not a thing to put behind authentication alone.

'use strict';

const express = require('express');
const { query } = require('../lib/db');
const { authMiddleware, adminOnly } = require('../lib/core');
const CM = require('../lib/office/commercial-manager');
const BRIEFING = require('../lib/office/briefing');

const router = express.Router();

// ── WHICH COMPANY THIS EMPLOYEE WORKS ───────────────────────────────────────
//
// Both routes below concern ONE named employee's work — the ABIOZEN AI Commercial Manager — so the
// company is a property of that employee, not something a caller picks. `resolveCompanyForAgent`
// consults `agent_company_assignments` first and falls back to the sole-company rule only when the
// agent has no mapping, so a single-company deployment behaves exactly as before and a mapped agent
// keeps working once a second company is active.
//
// It is deliberately NOT the resolver the admin routes use. An operator choosing which board to act
// on is a different question from an employee knowing which board it works, and answering both with
// one resolver is how an agent ends up working a company nobody assigned it.
const FO = require('../lib/office/financial-ownership');

async function resolveForManager(res) {
  const co = await FO.resolveCompanyForAgent(CM.AGENT, { query });
  if (co.refusal) {
    // 409, not 500: no active company is a configuration gap, an unmapped agent among several is
    // genuinely ambiguous, and an unreadable mapping is an unestablished authority. None of them is
    // the employee malfunctioning, and a 500 would say it was.
    res.status(409).json({ ok: false, refusal: co.refusal, detail: co.detail || null });
    return null;
  }
  return co;
}

// ── TRIGGER A SHIFT ─────────────────────────────────────────────────────────
router.post('/office/commercial-manager/run', authMiddleware, adminOnly, async (req, res) => {
  const co = await resolveForManager(res);
  if (!co) return;

  const maxItems = Number.isFinite(Number((req.body || {}).maxItems))
    ? Math.max(1, Math.min(CM.DEFAULT_MAX_ITEMS, Number((req.body || {}).maxItems)))
    : CM.DEFAULT_MAX_ITEMS;

  try {
    const report = await CM.runShift({
      companyId: co.companyId,
      // The EMPLOYEE authors its own assessments even when a human pressed the button. Attributing
      // them to whoever triggered the shift would put a person's name on 25 assessments they did
      // not make, and an audit reading that would be reading a fabrication.
      assessedBy: CM.AGENT,
      maxItems,
      deps: { query },
    });

    // A refused shift is not a server error. A stop in force is the system working.
    if (report.worked === false) {
      return res.status(report.refusal === 'stopped' ? 423 : 409).json({
        ...report,
        note: report.refusal === 'stopped'
          ? 'A stop applies to this employee, or the kill-switch state could not be read — which is '
            + 'treated as stopped. No work was claimed.'
          : 'The shift did not run.',
      });
    }
    return res.json({ ...report, triggered_by: (req.user && (req.user.email || req.user.id)) || null });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message, code: 'shift_failed' });
  }
});

// ── THE WORKFORCE MONITOR ───────────────────────────────────────────────────
// Agents, tasks, response times, quotations, conversion, cash and profit. Reads only.
router.get('/office/workforce', authMiddleware, adminOnly, async (req, res) => {
  const co = await resolveForManager(res);
  if (!co) return;
  try {
    const M = require('../lib/office/workforce-monitor');
    const w = await M.workforce(Object.freeze({ companyId: co.companyId }), { query });
    if (String(req.query.format || '').toLowerCase() === 'text') return res.type('text/plain').send(M.render(w));
    return res.json(w);
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message, code: 'workforce_failed' });
  }
});

// ── THE BRIEFING ────────────────────────────────────────────────────────────
router.get('/office/briefing', authMiddleware, adminOnly, async (req, res) => {
  const co = await resolveForManager(res);
  if (!co) return;
  try {
    const b = await BRIEFING.buildBriefing(Object.freeze({ companyId: co.companyId }), {
      deps: { query },
    });
    if (String(req.query.format || '').toLowerCase() === 'text') {
      res.type('text/plain');
      return res.send(BRIEFING.renderBriefing(b));
    }
    return res.json(b);
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message, code: 'briefing_failed' });
  }
});

module.exports = router;
