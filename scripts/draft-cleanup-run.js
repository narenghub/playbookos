#!/usr/bin/env node
// GMAIL DRAFT CLEAN-UP: readiness, approval record, canary/batch, restore test, retention, status.
//
//   railway ssh --service playbookos 'node /app/scripts/draft-cleanup-run.js <command> …'
//
//   check    --manifest SHA [--sample N]       read-only readiness: schema, approval, archive key,
//                                              credential scope, Gmail re-fetch hashes of the next N
//   approve  --manifest SHA --candidates N --by "who, when, where"
//                                              record the owner's approval (once; immutable)
//   batch    --manifest SHA --count N --batch NAME [--confirm-delete]
//                                              without --confirm-delete: refuses. N ≤ 10 until the
//                                              owner approves the canary report (BULK_APPROVED=1)
//   restore  --manifest SHA --draft ID         restore test from the archive (copy removed after)
//   retention [--no-purge]                     the daily sweep, run by hand
//   status   --manifest SHA                     progress, archive size, recent actions
//
// Exit 0 ok · 1 stop/error · 2 not ready. Read $?; never pipe this to head/tail.
'use strict';

const { Pool } = require('pg');
const R = require('../src/lib/agents/draft-cleanup-runner');
const A = require('../src/lib/agents/draft-archive');
const G = require('../src/lib/gmail/cleanup-client');

const CANARY_MAX = 10;

function args() {
  const a = process.argv.slice(2); const o = { _: a[0] };
  for (let i = 1; i < a.length; i++) {
    if (!a[i].startsWith('--')) continue;
    const k = a[i].slice(2); const v = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true;
    o[k] = v;
  }
  return o;
}

async function main() {
  const o = args();
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: false, max: 3 });
  const readPool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: false, max: 1 });
  const q = (s, p) => pool.query(s, p);
  const readQ = (s, p) => readPool.query(s, p);
  const out = (x) => console.log(JSON.stringify(x, null, 2));
  let code = 0;
  try {
    if (o._ === 'approve') {
      out(await R.recordApproval(q, { sha: o.manifest, candidates: Number(o.candidates), by: String(o.by) }));
    } else if (o._ === 'check') {
      const r = { ready: true, problems: [] };
      const bad = (s) => { r.ready = false; r.problems.push(s); };
      for (const t of ['gmail_cleanup_manifests', 'gmail_draft_archive', 'gmail_cleanup_progress', 'gmail_cleanup_actions', 'gmail_archive_purge_approvals', 'job_leases']) {
        if (!(await q(`SELECT to_regclass($1) t`, [`public.${t}`])).rows[0].t) bad(`table ${t} missing`);
      }
      const m = await R.loadManifest(q, o.manifest);
      r.manifest = { candidates: m.entries.length, approved: m.approved, approved_by: m.approvedBy };
      if (!m.approved) bad('manifest not approved');
      try {
        const k = A.loadKeys(); await A.assertKeyConsistent(q, k);
        const probe = Buffer.from('roundtrip'); const s = A.seal(probe, k.current, { manifest: 'm', draftId: 'd', rawSha: A.sha256(probe) });
        A.open({ key_fp: k.currentFp, iv: s.iv, tag: s.tag, ciphertext: s.ciphertext, manifest_sha256: 'm', draft_id: 'd', raw_sha256: A.sha256(probe) }, k.keys);
        r.archive_key = { fingerprint: k.currentFp, previous_configured: k.keys.size > 1, roundtrip: true };
      } catch (e) { bad(`archive key: ${e.message}`); }
      try {
        r.credential = G.describe();
        const token = await G.mintToken();
        const ti = await fetch('https://oauth2.googleapis.com/tokeninfo', { method: 'POST', body: new URLSearchParams({ access_token: token }) }).then((x) => x.json());
        r.credential.granted_scope = ti.scope;
        if (ti.scope !== G.SCOPE) bad(`credential scope is "${ti.scope}", expected exactly ${G.SCOPE}`);
        const gm = G.client({ token });
        const done = new Set((await q(`SELECT draft_id FROM gmail_cleanup_progress WHERE manifest_sha256 = $1 AND state IN ('deleted','skipped_changed')`, [o.manifest])).rows.map((x) => x.draft_id));
        const next = m.entries.filter((e) => !done.has(e.draftId)).slice(0, Number(o.sample || CANARY_MAX));
        r.refetch = { checked: 0, matching: 0, mismatched: [], missing: [] };
        for (const e of next) {
          const g = await gm.getRaw(e.draftId); r.refetch.checked += 1;
          if (!g) { r.refetch.missing.push(e.draftId); continue; }
          if (g.messageId === e.messageId && A.sha256(g.raw) === e.rawSha) r.refetch.matching += 1; else r.refetch.mismatched.push(e.draftId);
        }
        if (r.refetch.missing.length || r.refetch.mismatched.length) bad('re-fetch did not match the manifest');
      } catch (e) { bad(`credential/Gmail: ${e.message}`); }
      out(r); if (!r.ready) code = 2;
    } else if (o._ === 'batch') {
      const count = Number(o.count);
      if (o['confirm-delete'] !== true) { console.error('refused: pass --confirm-delete to delete'); code = 2; }
      else if (count > CANARY_MAX && process.env.BULK_APPROVED !== '1') { console.error(`refused: ${count} > ${CANARY_MAX} needs the owner's canary approval (BULK_APPROVED=1)`); code = 2; }
      else {
        const token = await G.mintToken();
        const rep = await R.runBatch({ q, readQ, gmail: G.client({ token }), manifestSha: o.manifest, count, batch: String(o.batch), holder: `cli:${process.pid}`, note: (s) => console.error(`  ${s}`) });
        out(rep); if (rep.stop) code = 1;
      }
    } else if (o._ === 'restore') {
      const token = await G.mintToken();
      out(await R.restoreTest({ q, readQ, gmail: G.client({ token }), draftId: o.draft, manifestSha: o.manifest }));
    } else if (o._ === 'retention') {
      const r = await A.retentionSweep(q, { purge: o['no-purge'] !== true }); out(r); if (r.alerts.length && r.sample_failures) code = 1;
    } else if (o._ === 'status') {
      const p = (await q(`SELECT state, COUNT(*)::int n FROM gmail_cleanup_progress WHERE manifest_sha256 = $1 GROUP BY state`, [o.manifest])).rows;
      const a = (await q(`SELECT COUNT(*)::int n, COALESCE(SUM(plain_bytes),0)::bigint plain, COALESCE(SUM(stored_bytes),0)::bigint stored,
                                 pg_size_pretty(pg_total_relation_size('gmail_draft_archive')) table_size,
                                 COUNT(*) FILTER (WHERE verified_at IS NOT NULL)::int verified
                            FROM gmail_draft_archive WHERE manifest_sha256 = $1`, [o.manifest])).rows[0];
      const acts = (await q(`SELECT at, draft_id, action, detail FROM gmail_cleanup_actions WHERE manifest_sha256 = $1 ORDER BY id DESC LIMIT 12`, [o.manifest])).rows;
      out({ progress: p, archive: a, recent_actions: acts });
    } else { console.error('usage: check|approve|batch|restore|retention|status'); code = 2; }
  } catch (e) {
    console.error(`${e.reason || 'error'}: ${e.detail || e.message}`); code = 1;
  } finally { await pool.end(); await readPool.end(); }
  process.exit(code);
}

main();
