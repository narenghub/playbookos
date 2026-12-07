/* ── ESTATENEX UI ──────────────────────────────────────────────────────────────
 *
 * A SEPARATE FILE, loaded by one script-src tag at the end of index.html — the same structure as
 * public/sitenex-phase3.js and public/labconnect.js, for the same reason: a parse error here cannot
 * take the rest of the app down, and there is no `const pages = { ... }` literal to be inside.
 *
 * Rules it obeys:
 *   • HANDLERS GO ON window (Annex B does not hoist an async function out of a block).
 *   • THE WRAPPER IS `.sn` — public/console.css scopes its tokens on `.sn, .lc`.
 *
 * WHAT THIS SCREEN IS. The EstateNex Command Center in its first form: the operating plan (workflow,
 * acquisition lifecycle with its human-approval gates, screening targets, roadmap) and who is on the
 * team. EVERY NUMBER ON IT IS A PLANNING TARGET, and the header says so — the screen must never let a
 * target read as a result. Live opportunity, pipeline and capital figures arrive with Phase 1+ data.
 */

const enEsc = (x) => (typeof apEsc === 'function' ? apEsc(x)
  : String(x == null ? '' : x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));

const EN_PHASE_PILL = { not_started: 's-new', in_progress: 's-intake', awaiting_approval: 's-proposal_sent', done: 's-signed' };
const EN_PHASE_LABEL = { not_started: 'not started', in_progress: 'in progress', awaiting_approval: 'awaiting approval', done: 'done' };

function enPanel(title, body, sub) {
  return '<div class="sn-panel">'
    + '<div class="sn-panel-head"><strong>' + enEsc(title) + '</strong>'
    + (sub ? ' <span class="sn-fine">' + enEsc(sub) + '</span>' : '') + '</div>'
    + '<div class="sn-panel-body">' + body + '</div></div>';
}

async function enCommandPage() {
  const c = document.getElementById('content');
  c.innerHTML = '<p style="color:#888;padding:20px">Loading EstateNex…</p>';
  const got = await apGet('/estatenex/overview');
  if (!got.ok) { c.innerHTML = apErrorCard('EstateNex', got, "pages['estatenex-command']()"); return; }
  const d = got.data || {};

  const header = '<div class="sn-head">'
    + '<div><h2>EstateNex</h2>'
    +   '<p class="sn-sub">Real Estate Intelligence, Acquisition &amp; Investment Operating System · '
    +   '<strong>internal use only</strong>. ' + enEsc(d.tagline || '') + '</p>'
    +   '<p class="sn-sub"><strong>Plan ' + enEsc(d.plan_version || '') + ' — '
    +   enEsc(d.basis || 'planning targets') + '.</strong> No property, pipeline or capital figure is '
    +   'shown until it comes from verified data.</p></div>'
    + '</div>';

  const workflow = '<div class="sn-stats">' + (d.workflow || []).map((w, i) =>
      '<div class="sn-stat"><div class="sn-stat-v">' + (i + 1) + '</div>'
    + '<div class="sn-stat-l">' + enEsc(w.label) + '</div></div>').join('') + '</div>';

  const lifecycle = '<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">'
    + (d.lifecycle || []).map(s =>
        '<span class="sn-pill ' + (s.approval ? 's-proposal_sent' : 's-new') + '">'
        + enEsc(s.label) + (s.approval ? ' · human approval' : '') + '</span>').join('<span class="sn-fine">→</span>')
    + '</div>'
    + '<p class="sn-fine" style="margin-top:8px">Off-path: ' + enEsc((d.terminal_states || []).join(', ')) + '.</p>';

  const screening = '<table class="sn-table"><tbody>' + (d.screening || []).map(r =>
      '<tr><td>' + enEsc(r.label) + '</td><td class="num nowrap"><span class="sn-strong">'
    + enEsc(r.value) + '</span></td></tr>').join('') + '</tbody></table>';

  const m = d.markets || {};
  const markets = '<p class="sn-prose"><strong>Phase 1 — Illinois:</strong> ' + enEsc((m.phase1 || []).join(', '))
    + ' counties; then ' + enEsc((m.phase1_additional || []).join(', ')) + '.</p>'
    + '<p class="sn-prose"><strong>Phase 2 — neighbouring states:</strong> ' + enEsc((m.phase2_states || []).join(', '))
    + '.</p><p class="sn-fine">Candidate markets, not investment approvals.</p>';

  const roadmap = '<table class="sn-table"><thead><tr><th>Phase</th><th>Scope</th><th>Target</th><th>Status</th></tr></thead><tbody>'
    + (d.roadmap || []).map(r => '<tr><td class="num">' + r.phase + '</td><td>' + enEsc(r.label) + '</td>'
      + '<td class="nowrap">' + enEsc(r.target) + '</td>'
      + '<td><span class="sn-pill ' + (EN_PHASE_PILL[r.status] || 's-new') + '">'
      + enEsc(EN_PHASE_LABEL[r.status] || r.status) + '</span></td></tr>').join('')
    + '</tbody></table>';

  const humanOnly = '<ul class="sn-list">' + (d.human_only || []).map(h => '<li>' + enEsc(h) + '</li>').join('') + '</ul>'
    + '<p class="sn-fine">Agents may research, draft and recommend. These actions always need an authorised person.</p>';

  const team = (d.team || []);
  const teamBody = team.length
    ? '<table class="sn-table"><tbody>' + team.map(t => '<tr><td><span class="sn-strong">' + enEsc(t.name)
        + '</span></td><td>' + enEsc(String(t.role || '').replace(/_/g, ' ')) + '</td></tr>').join('') + '</tbody></table>'
    : '<p class="sn-empty">Nobody holds EstateNex yet. A super admin grants it from Team Management — '
      + 'invite a person with the EstateNex Team role and tick EstateNex, or add EstateNex to an existing account.</p>';

  c.innerHTML = '<div class="sn">' + header
    + enPanel('Operating workflow', workflow)
    + enPanel('Acquisition lifecycle', lifecycle, 'binding steps are gated')
    + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:14px">'
    +   enPanel('Initial screening criteria', screening, 'targets')
    +   '<div>' + enPanel('Markets', markets) + enPanel('Never automated', humanOnly) + '</div>'
    + '</div>'
    + enPanel('Roadmap', roadmap, 'timelines are estimates')
    + enPanel('Team', teamBody, team.length + ' with access')
    + '</div>';
}

pages['estatenex-command'] = (typeof apGuard === 'function')
  ? apGuard('estatenex-command', 'EstateNex', enCommandPage)
  : enCommandPage;
