// ── ESTATENEX ASSOCIATE, LIVE: access proved without writing a single record (self-cleaning) ──
//
// Runs INSIDE the playbookos container. Creates ONE fixture account (role estatenex_team, product
// estatenex), mints a token for it, and drives the real server on localhost:
//   reads     the EstateNex pages an associate uses answer 200
//   writes    each of the six approved writes is sent an INCOMPLETE request: passing every permission
//             layer shows as a 400 from input validation, which rejects it before any database write.
//             A 403 would mean a layer refused. Nothing is created either way.
//   refusals  administrative EstateNex routes, founder decisions, the staff directory, role catalogue,
//             targets and other companies' routes refuse the associate. Writes are aimed at id 0 —
//             no such record — so a refusal that failed could still change nothing.
//   revoke    removing the fixture's EstateNex grant closes EstateNex on the same token.
// Cleanup deletes the fixture user BY ID (user_products cascades) and confirms it is gone.
// Exit 0 = every check holds; 1 = one does not.
'use strict';
const jwt = require(require.resolve('jsonwebtoken', { paths: ['/app'] }));
const crypto = require('crypto');
const { query } = require('/app/src/lib/db');

const PORT = process.env.PORT || 3000;
const id = 'verify-assoc-' + crypto.randomUUID();
let fail = 0;
const line = (ok, label, detail) => { if (!ok) fail++; console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`); };

async function hit(method, path, token, body) {
  const r = await fetch(`http://127.0.0.1:${PORT}${path}`, { method,
    headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body) });
  let j = null; const t = await r.text(); try { j = JSON.parse(t); } catch (_) {}
  return { status: r.status, body: j, text: t.slice(0, 140) };
}

(async () => {
  try {
    const roles = String(process.env.PERMISSIONS_ENFORCE_ROLES || '').split(',').map((s) => s.trim());
    line(roles.includes('estatenex_team'), 'permission enforcement is on for estatenex_team');
    line(['shadow', 'enforce', ''].includes(String(process.env.PRODUCT_BOUNDARY_MODE || '')), `product boundary mode is a tested one (${process.env.PRODUCT_BOUNDARY_MODE || 'unset = shadow'})`);

    await query(`INSERT INTO users (id, email, name, role, is_active, joined_at, permissions_version) VALUES ($1, $2, 'Associate Verification Fixture', 'estatenex_team', 1, NOW(), 1)`, [id, `${id}@example.invalid`]);
    await query(`INSERT INTO user_products (user_id, product, granted_by) VALUES ($1, 'estatenex', 'verify-estatenex-associate-live')`, [id]);
    const T = jwt.sign({ id, email: `${id}@example.invalid`, role: 'estatenex_team' }, process.env.JWT_SECRET, { expiresIn: '5m' });
    console.log(`fixture ${id} created`);

    console.log('\nreads the associate needs');
    for (const p of ['/api/estatenex/overview', '/api/estatenex/properties', '/api/estatenex/early-acquisition/briefing', '/api/estatenex/agencies', '/api/estatenex/pilot/queue']) {
      const r = await hit('GET', p, T); line(r.status === 200, `GET ${p} → ${r.status}`, r.status === 200 ? '' : r.text);
    }

    console.log('\nthe six approved writes: admitted by every permission layer (400 = validation, nothing written)');
    const six = [
      ['POST', '/api/estatenex/research-tasks', {}],
      ['PUT', '/api/estatenex/research-tasks/0', { status: 'not-a-status' }],
      ['POST', '/api/estatenex/properties/0/documents', undefined],
      ['POST', '/api/estatenex/properties/0/ownership-verifications', {}],
      ['POST', '/api/estatenex/comp-reviews', {}],
      ['POST', '/api/estatenex/agencies/0/correspondence', {}],
      ['POST', '/api/estatenex/correspondence/0/record-sent', {}],
    ];
    for (const [m, p, b] of six) { const r = await hit(m, p, T, b); line(r.status === 400, `${m} ${p} → ${r.status}`, r.status === 400 ? '' : r.text); }

    console.log('\nrefused: administrative EstateNex routes (id 0 — nothing to change even if one failed)');
    const admin = [
      ['GET', '/api/estatenex/founder-decisions'], ['GET', '/api/estatenex/contact-access'],
      ['POST', '/api/estatenex/founder-decisions/0/decide', {}], ['POST', '/api/estatenex/founder-decisions/0/withdraw', {}],
      ['POST', '/api/estatenex/correspondence/0/approve', {}], ['POST', '/api/estatenex/correspondence/0/withdraw', {}],
      ['POST', '/api/estatenex/contact-access/0/revoke', {}],
    ];
    for (const [m, p, b] of admin) { const r = await hit(m, p, T, b); line([401, 403].includes(r.status), `${m} ${p} → ${r.status}`); }

    console.log('\nrefused: staff, administration and other companies');
    for (const p of ['/api/users', '/api/roles', '/api/targets', '/api/performance/team', '/api/orders', '/api/sitenex/deals', '/api/content', '/api/settings']) {
      const r = await hit('GET', p, T); line(r.status === 401 || r.status === 403 || r.status === 404, `GET ${p} → ${r.status}`);
    }
    const anon = await hit('GET', '/api/estatenex/overview'); line(anon.status === 401, `anonymous GET /api/estatenex/overview → ${anon.status}`);

    console.log('\nrevocation on the same token');
    await query(`DELETE FROM user_products WHERE user_id = $1 AND product = 'estatenex'`, [id]);
    const r1 = await hit('GET', '/api/estatenex/overview', T); line(r1.status === 403, `after the grant is removed: GET overview → ${r1.status}`);
    const r2 = await hit('POST', '/api/estatenex/research-tasks', T, {}); line(r2.status === 403, `after the grant is removed: POST research-tasks → ${r2.status}`);
  } catch (e) {
    fail++; console.log(`  FAIL  harness: ${e.message}`);
  } finally {
    try {
      // Denials and shadow observations are logged fire-and-forget: give the last ones a moment to land,
      // then remove exactly this fixture's rows, as verify-product-revocation-live.js does.
      await new Promise((r) => setTimeout(r, 1500));
      for (const t of ['permission_enforce_denials', 'permission_shadow_log', 'product_shadow_log', 'user_product_grants_log']) {
        await query(`DELETE FROM ${t} WHERE user_id = $1`, [id]).catch((e) => console.log(`  note  ${t}: ${e.message}`));
      }
      await query(`DELETE FROM user_products WHERE user_id = $1`, [id]);
      await query(`DELETE FROM users WHERE id = $1 AND email LIKE 'verify-assoc-%'`, [id]);
      const left = (await query(`SELECT COUNT(*)::int n FROM users WHERE id = $1`, [id])).rows[0].n;
      line(left === 0, 'fixture account deleted by id');
    } catch (e) { fail++; console.log(`  FAIL  cleanup: ${e.message} — remove user ${id} by hand`); }
    console.log(fail ? `\n${fail} check(s) failed` : '\nthe associate workspace holds in production');
    process.exit(fail ? 1 : 0);
  }
})();
