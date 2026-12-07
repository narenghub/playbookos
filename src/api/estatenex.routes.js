// ── ESTATENEX — the product shell's API ──────────────────────────────────────
//
// EstateNex is the real estate investment operating system: INTERNAL ONLY, never a SaaS product.
// Mounted in server.js after the permissions enforce layer and the product boundary, so every route
// here passes three independent checks:
//   1. authMiddleware          a valid session
//   2. productBoundary          'estatenex' held in user_products (route-map.js wildcard)
//   3. requireTier('estatenex') the role carries the tier — estatenex_team 'r', admin/super_admin 'rw'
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

const router = express.Router();

// The operating plan plus WHO WORKS ON ESTATENEX: the accounts holding the product. Names and roles
// only — no emails, no other products — because the team panel answers "who is on this project", not
// "how do I reach everybody in the company".
router.get('/estatenex/overview', authMiddleware, requireTier('estatenex'), async (req, res) => {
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
