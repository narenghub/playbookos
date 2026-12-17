#!/usr/bin/env node
// ── ESTATENEX RELEASE CHECK — READ-ONLY, AGAINST PRODUCTION ───────────────────
//
//   railway ssh --service playbookos 'node /app/scripts/check-estatenex-release.js'
//
// Founder Directive 001 §2 asks, before and after EstateNex ships, for the production
// product-boundary configuration and the impact enforce mode would have on the products already
// running. Neither can be read from the repository; both can be read from inside the container.
//
// IT WRITES NOTHING. Every statement is a SELECT. It reads:
//   1. PRODUCT_BOUNDARY_MODE and PERMISSIONS_ENFORCE_ROLES from this process's environment
//   2. product_shadow_log for the last 30 days: what the boundary refused, or WOULD have refused,
//      by role and product — the measured impact of enforce on real traffic
//   3. who holds 'estatenex' (role and name) — Directive §3 restricts it to the founder and
//      explicitly authorised people
//   4. how many estatenex_team accounts exist — none are authorised yet
//
// Exit 0 = report produced. Exit 1 = it could not read what it needed (the report is then incomplete
// and must not be read as clean). The DECISION is a human's; this only makes the facts visible.
'use strict';

const { query } = require('../src/lib/db');

const WINDOW_DAYS = 30;

(async () => {
  let incomplete = 0;
  const raw = process.env.PRODUCT_BOUNDARY_MODE;
  const mode = String(raw || 'shadow').toLowerCase().trim();
  console.log('── configuration');
  console.log(`  PRODUCT_BOUNDARY_MODE     = ${raw === undefined ? '<UNSET> (defaults to shadow)' : JSON.stringify(raw)}`);
  console.log(`  effective mode            = ${['off', 'shadow', 'enforce'].includes(mode) ? mode : 'shadow (unrecognised value)'}`);
  const per = process.env.PERMISSIONS_ENFORCE_ROLES;
  console.log(`  PERMISSIONS_ENFORCE_ROLES = ${per === undefined ? '<UNSET>' : JSON.stringify(per)}`);

  try {
    console.log(`\n── boundary decisions, last ${WINDOW_DAYS} days (would_block = refused in enforce, logged in shadow)`);
    const rows = (await query(
      `SELECT COALESCE(role,'?') role, COALESCE(resolved_product,'<unresolved>') product,
              COUNT(*)::int requests, COUNT(DISTINCT user_id)::int users,
              MIN(created_at) first_seen, MAX(created_at) last_seen
         FROM product_shadow_log
        WHERE would_block AND created_at > NOW() - ($1 || ' days')::interval
        GROUP BY 1,2 ORDER BY requests DESC LIMIT 60`, [String(WINDOW_DAYS)])).rows;
    if (!rows.length) console.log('  none — no request in the window lacked its product');
    for (const r of rows) {
      console.log(`  ${r.role.padEnd(22)} ${r.product.padEnd(14)} ${String(r.requests).padStart(7)} req  ${String(r.users).padStart(3)} user(s)  last ${new Date(r.last_seen).toISOString().slice(0, 10)}`);
    }
    const paths = (await query(
      `SELECT method || ' ' || path p, COUNT(*)::int n FROM product_shadow_log
        WHERE would_block AND created_at > NOW() - ($1 || ' days')::interval
        GROUP BY 1 ORDER BY n DESC LIMIT 15`, [String(WINDOW_DAYS)])).rows;
    if (paths.length) {
      console.log('  top refused paths:');
      for (const r of paths) console.log(`    ${String(r.n).padStart(7)}  ${r.p}`);
    }
  } catch (e) { incomplete++; console.log(`  COULD NOT READ product_shadow_log: ${e.message}`); }

  try {
    console.log('\n── who holds EstateNex');
    const holders = (await query(
      `SELECT u.name, u.role, COALESCE(u.is_active,1) active, p.granted_at
         FROM user_products p JOIN users u ON u.id = p.user_id
        WHERE p.product = 'estatenex' ORDER BY p.granted_at`)).rows;
    if (!holders.length) console.log('  no explicit grants (super_admin reaches it by role)');
    for (const h of holders) console.log(`  ${h.name}  · ${h.role}${h.active ? '' : ' (inactive)'}  · granted ${new Date(h.granted_at).toISOString().slice(0, 10)}`);
    const supers = (await query(`SELECT name FROM users WHERE role='super_admin' AND COALESCE(is_active,1)=1 ORDER BY name`)).rows;
    console.log(`  super_admin by role: ${supers.map((s) => s.name).join(', ') || 'none'}`);
    const team = (await query(`SELECT COUNT(*)::int n FROM users WHERE role='estatenex_team'`)).rows[0].n;
    console.log(`  estatenex_team accounts: ${team}${team ? '  ← Directive 001 §3 authorises none yet' : ''}`);
  } catch (e) { incomplete++; console.log(`  COULD NOT READ grants: ${e.message}`); }

  console.log(incomplete ? `\nINCOMPLETE — ${incomplete} section(s) could not be read` : '\nREPORT COMPLETE (read-only; nothing was written)');
  process.exit(incomplete ? 1 : 0);
})().catch((e) => { console.log(`INCOMPLETE — ${e.message}`); process.exit(1); });
