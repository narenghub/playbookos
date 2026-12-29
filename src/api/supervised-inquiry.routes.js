/**
 * Mounts the supervised single-inquiry READ/PREPARE route.
 *
 * The router itself is a factory that REFUSES to build without an auth
 * middleware and an admin gate — see src/api/supervised-inquiry-routes.js. This
 * module is the only place that supplies them, so "mounted" and "gated" cannot
 * come apart: there is no code path that mounts it ungated.
 *
 * What mounting changes, and nothing else: the endpoints go 404 -> 401. No hold
 * moves. No scheduled job starts. The company hold stays absolute on every
 * other path, and capability:email.send and capability:whatsapp.send stay in
 * force — this path cannot reach either, and a draft it prepares is persisted
 * as 'outbound_pending', which is not a send.
 *
 * The generator is injected rather than imported by the path itself, so the
 * dependency is visible here: a draft costs ONE metered model call, attributed
 * to inquiry-agent. A stop on capability:llm.call refuses the run before that
 * call is made.
 */
'use strict';

// ⚠️ NOTHING HERE RUNS AT BOOT.
//
// Requiring this module used to pull in core, db, express, autonomy and scope,
// and db.js opens a connection Pool as a side effect of being imported
// (db.js:85). server.js requires this file, so every script that loads
// server.js inherited all of that — scripts/acceptance-cloud-office.js went
// from exiting cleanly to hanging, and FOUR preflight runs stalled there rather
// than failing, which made it look like a slow gate instead of a defect I had
// introduced.
//
// So the router is built on the FIRST REQUEST and cached. Boot touches nothing;
// a deployment that never receives a supervised request never loads any of it.
// The gates are unchanged by this: the factory still refuses to build without
// both real gates, and this is still the only place that supplies them.
let built = null;

function router(req, res, next) {
  if (!built) {
    const { authMiddleware, adminOnly } = require('../lib/core');
    const { query, connect } = require('../lib/db');
    const pool = { connect };
    const { buildSupervisedInquiryRouter } = require('./supervised-inquiry-routes');

    // ⚠️ DELIBERATELY NOT THE MODEL PATH.
    //
    // This injected the real agent in dryRun mode. It cannot produce a
    // KYB-request-only draft: the model picks its own intent, for 'needs_kyb'
    // the prompt tells it NOT to write a body (inquiry-agent.js:1089) so the
    // hardcoded fallback at :1092 persists a draft that requests nothing, and
    // for 'ready_for_quote' the prompt carries pricing into context. Neither is
    // "KYB request, no pricing, no commitment".
    //
    // So the first supervised action uses a FIXED TEMPLATE with no model call:
    // deterministic, four named fields, no access to pricing, and a test that
    // fails if the body ever contains commercial language. The molecule name is
    // read back and echoed as the buyer's own words — the only variable part.
    //
    // The agent path returns here once a draft it produces can be constrained;
    // that is a separate, reviewed change.
    const generateDraft = async ({ inquiryId }) => {
      const { generateKybRequestDraft } = require('../lib/office/kyb-request-draft');
      const r = await query('SELECT molecule_name FROM inquiries WHERE id = $1', [inquiryId]);
      return generateKybRequestDraft({ moleculeName: r.rows[0] && r.rows[0].molecule_name });
    };

    built = buildSupervisedInquiryRouter({ query, pool, authMiddleware, adminOnly, generateDraft });
  }
  return built(req, res, next);
}

module.exports = router;
