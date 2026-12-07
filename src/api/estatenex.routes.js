// ── ESTATENEX — the product shell's API ──────────────────────────────────────
//
// EstateNex is the real estate investment operating system: INTERNAL ONLY, never a SaaS product.
// Mounted in server.js after the permissions enforce layer and the product boundary, so every route
// here passes three independent checks:
//   1. authMiddleware          a valid session
//   2. productBoundary          'estatenex' held in user_products (route-map.js wildcard)
//   3. requireTier('estatenex') the role carries the tier — estatenex_team 'r', admin/super_admin 'rw'
//   4. requireEstateNexGrant   the grant itself, enforced HERE in every boundary mode (see below)
//
// THIS FILE IS READ-ONLY TODAY. The first write route (the property source registry, the acquisition
// CRM) arrives with its own migration and its own review. Any route that commits money, signs, bids or
// contacts an owner is adminOnly AND goes through the approvals queue; no agent may take those actions.
//
// Every path below MUST begin with /estatenex — route-map.js classifies by that prefix, and a path
// outside it would be unclassified, which the route-sweep test fails on.

'use strict';

const express = require('express');
const { query } = require('../lib/db');
const { authMiddleware, requireTier } = require('../lib/core');
const { overview } = require('../lib/estatenex/plan');
const { effectiveProducts } = require('../lib/products/held');

const router = express.Router();

// ── THE GRANT IS CHECKED HERE TOO, WHATEVER PRODUCT_BOUNDARY_MODE SAYS ─────────
//
// Founder Directive 001 §3: EstateNex is restricted to the founder and explicitly authorised people.
// The global product boundary defaults to SHADOW (log, never block), and in shadow every admin — and an
// estatenex_team account that was never granted the product — would pass requireTier and get in.
// Changing the global mode is a platform decision with effects on every product (§2), so EstateNex
// does not depend on it: this router refuses any caller who does not HOLD 'estatenex', in every mode.
// super_admin holds every product by role (effectiveProducts), the same rule the boundary applies.
//
// Fails CLOSED: an error reading the grant is a 403, not a pass.
async function requireEstateNexGrant(req, res, next) {
  try {
    const held = await effectiveProducts(req.user);
    if (held.includes('estatenex')) return next();
    return res.status(403).json({ error: 'EstateNex access has not been granted to this account', reason: 'not_held' });
  } catch (e) {
    console.error('[estatenex] grant check failed:', e.message);
    return res.status(403).json({ error: 'EstateNex access could not be verified', reason: 'grant_check_error' });
  }
}
const gate = [authMiddleware, requireTier('estatenex'), requireEstateNexGrant];

// The operating plan plus WHO WORKS ON ESTATENEX: the accounts holding the product. Names and roles
// only — no emails, no other products — because the team panel answers "who is on this project", not
// "how do I reach everybody in the company".
router.get('/estatenex/overview', ...gate, async (req, res) => {
  try {
    const team = (await query(
      `SELECT u.name, u.role, p.granted_at
         FROM user_products p JOIN users u ON u.id = p.user_id
        WHERE p.product = 'estatenex' AND COALESCE(u.is_active, 1) = 1
        ORDER BY u.name`)).rows;
    res.json({ ...overview(), team });
  } catch (e) {
    console.error('[estatenex] overview failed:', e.message);
    res.status(500).json({ error: 'could not build the EstateNex overview' });
  }
});

module.exports = router;
