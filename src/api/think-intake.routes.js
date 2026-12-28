// PlaybookOS (PLAYNEXA One) — PLAYNEXA hand-off intake. Adapter only; the policy is collectHandoff in
// src/lib/handoff/intake-route.js. Both routes answer 404 unless ONE_THINK_INTAKE=1, so mounting this router
// changes nothing on a deployment that has not opted in. Nothing here executes a business action.
'use strict';
const express = require('express');
const { authMiddleware } = require('../lib/core');
const { collectHandoff, processStore, INTAKE_FLAG } = require('../lib/handoff/intake-route');
const { keyFromEnv } = require('../lib/handoff/derived-key');

const router = express.Router();
const enabled = () => process.env[INTAKE_FLAG] === '1';

// The PUBLIC half of One's signing key, so PLAYNEXA can be told to trust it. Never the seed.
router.get('/think/public-key', (req, res) => {
  if (!enabled()) return res.status(404).json({ error: 'not found' });
  const k = keyFromEnv();
  if (!k.ok) return res.status(503).json({ error: k.reason });
  res.set('Cache-Control', 'no-store').json({ kid: k.key.kid, alg: 'ES256', publicJwk: k.key.publicJwk });
});

// 404 BEFORE authentication when the flag is off, so an opted-out deployment reveals nothing.
router.post('/think/intake', (req, res, next) => (enabled() ? next() : res.status(404).json({ error: 'not found' })), authMiddleware, async (req, res) => {
  const out = await collectHandoff(req.body && req.body.handoffId, {
    enabled: true,
    who: req.user ? { id: req.user.id, role: req.user.role } : null,
    env: process.env,
    transport: (r) => fetch(r),
    store: processStore,
    log: async (e) => console.log('[think-intake]', JSON.stringify(e)),
  });
  res.set('Cache-Control', 'no-store').status(out.status).json(out.body);
});

module.exports = router;
