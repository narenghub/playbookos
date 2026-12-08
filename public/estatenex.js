/* ── ESTATENEX UI ──────────────────────────────────────────────────────────────
 *
 * A SEPARATE FILE, loaded by one script-src tag at the end of index.html — the same structure as
 * public/sitenex-phase3.js and public/labconnect.js: a parse error here cannot take the app down, and
 * there is no `const pages = { ... }` literal to be inside.
 *
 * Rules it obeys:
 *   • HANDLERS GO ON window (Annex B does not hoist an async function out of a block).
 *   • THE WRAPPER IS `.sn` — public/console.css scopes its tokens on `.sn, .lc`.
 *   • EVERY VALUE IS LABELLED WITH ITS KIND AND SOURCE. An opening bid is never shown as a price, an
 *     assessed value never as market value, a taxpayer never as an owner, a match never as title.
 *   • PLANNING TARGETS ARE LABELLED AS TARGETS; MEASURED COUNTS AS COUNTS.
 */

const enEsc = (x) => (typeof apEsc === 'function' ? apEsc(x)
  : String(x == null ? '' : x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
const enDash = '<span class="sn-dash">—</span>';
const enMoney = (v) => v == null ? enDash : '$' + Number(v).toLocaleString('en-US', { maximumFractionDigits: 0 });
const enDate = (v) => v ? new Date(v).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/Chicago' }) : enDash;
const enWhen = (v) => v ? new Date(v).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/Chicago' }) : enDash;
const enLink = (u, label) => u ? '<a href="' + enEsc(u) + '" target="_blank" rel="noopener noreferrer">' + enEsc(label || 'source ↗') + '</a>' : enDash;
async function enSend(method, path, body) {
  try {
    const r = await fetch('/api' + path, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}), body: body ? JSON.stringify(body) : undefined });
    const d = await r.json().catch(() => ({}));
    return r.ok ? { ok: true, data: d } : { ok: false, status: r.status, error: d.error || ('HTTP ' + r.status), detail: d.detail };
  } catch (e) { return { ok: false, status: 0, error: e.message }; }
}

const EN_PHASE_PILL = { not_started: 's-new', in_progress: 's-intake', awaiting_approval: 's-proposal_sent', done: 's-signed' };
const EN_PHASE_LABEL = { not_started: 'not started', in_progress: 'in progress', awaiting_approval: 'awaiting approval', done: 'done' };
const EN_IDENTITY = { verified: ['s-signed', 'parcel verified'], provisional: ['s-new', 'provisional'] };
const EN_MATCH = { verified: ['s-signed', 'PIN verified'], candidate: ['s-proposal_sent', 'address candidate'], unresolved: ['s-new', 'unresolved'], conflict: ['s-lost', 'conflict'] };
const EN_AUCTION = { scheduled: 's-intake', postponed: 's-proposal_sent', cancelled: 's-lost', sold: 's-signed', sold_to_plaintiff: 's-signed', unknown: 's-new' };
const pill = (cls, label) => '<span class="sn-pill ' + cls + '">' + enEsc(label) + '</span>';

function enPanel(title, body, sub) {
  return '<div class="sn-panel">'
    + '<div class="sn-panel-head"><strong>' + enEsc(title) + '</strong>'
    + (sub ? ' <span class="sn-fine">' + enEsc(sub) + '</span>' : '') + '</div>'
    + '<div class="sn-panel-body">' + body + '</div></div>';
}
function enStat(label, v, cls, hint) {
  return '<div class="sn-stat' + (cls ? ' ' + cls : '') + '"><div class="sn-stat-v">' + (v == null ? 0 : Number(v).toLocaleString()) + '</div>'
    + '<div class="sn-stat-l">' + enEsc(label) + '</div>' + (hint ? '<div class="sn-stat-h">' + enEsc(hint) + '</div>' : '') + '</div>';
}
const enContent = () => document.getElementById('content');

/* ── COMMAND CENTER: measured counts first, the plan below ───────────────── */
async function enCommandPage() {
  const c = enContent();
  c.innerHTML = '<p style="color:#888;padding:20px">Loading EstateNex…</p>';
  const [got, st] = await Promise.all([apGet('/estatenex/overview'), apGet('/estatenex/stats')]);
  if (!got.ok) { c.innerHTML = apErrorCard('EstateNex', got, "pages['estatenex-command']()"); return; }
  const d = got.data || {}; const s = st.ok ? st.data : null;

  const header = '<div class="sn-head"><div><h2>EstateNex</h2>'
    + '<p class="sn-sub">Real Estate Intelligence, Acquisition &amp; Investment Operating System · <strong>internal use only</strong>. ' + enEsc(d.tagline || '') + '</p></div>'
    + '<div class="sn-head-right"><button class="btn-primary sn-btn-sm" onclick="navigate(\'estatenex-find\')">Find Deals →</button></div></div>';

  const mo = (s && s.match_outcomes) || {};
  const measured = s ? '<div class="sn-stats">'
    + enStat('Properties', s.properties, null, 'unique, after dedup')
    + enStat('Source records', s.source_records, null, 'auction/listing records')
    + enStat('Parcel verified', s.verified_parcels, 'is-good', 'PIN confirmed by county')
    + enStat('Address candidates', mo.candidate, 'is-quiet', 'PIN not yet confirmed')
    + enStat('Unresolved', (mo.unresolved || 0) + (s.never_matched || 0), 'is-quiet', 'no parcel match yet')
    + enStat('Conflicts', mo.conflict, mo.conflict ? 'is-warn' : null, 'several parcels')
    + enStat('Upcoming auctions', s.upcoming_auctions, null, 'still listed at source')
    + enStat('With opening bid', s.with_opening_bid, null, 'published bids only')
    + enStat('Changed / removed', s.changed_or_cancelled, null, 'status history')
    + enStat('Duplicates prevented', s.duplicate_properties_prevented, 'is-quiet', 'records joined to an existing property')
    + enStat('Collection errors', s.collection_errors, s.collection_errors ? 'is-bad' : null)
    + '</div><p class="sn-fine">' + enEsc(s.basis) + '.</p>'
    : '<p class="sn-fine">Measured counts are unavailable right now.</p>';

  const workflow = '<div class="sn-stats">' + (d.workflow || []).map((w, i) =>
    '<div class="sn-stat"><div class="sn-stat-v">' + (i + 1) + '</div><div class="sn-stat-l">' + enEsc(w.label) + '</div></div>').join('') + '</div>';
  const lifecycle = '<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">'
    + (d.lifecycle || []).map(x => pill(x.approval ? 's-proposal_sent' : 's-new', x.label + (x.approval ? ' · human approval' : ''))).join('<span class="sn-fine">→</span>')
    + '</div><p class="sn-fine" style="margin-top:8px">Off-path: ' + enEsc((d.terminal_states || []).join(', ')) + '. Every move is checked against the permitted lifecycle graph; approvals are bound to the deal, the action and the transaction version.</p>';
  const screening = '<table class="sn-table"><tbody>' + (d.screening || []).map(r =>
    '<tr><td>' + enEsc(r.label) + '</td><td class="num nowrap"><span class="sn-strong">' + enEsc(r.value) + '</span></td></tr>').join('') + '</tbody></table>';
  const roadmap = '<table class="sn-table"><thead><tr><th>Phase</th><th>Scope</th><th>Target</th><th>Status</th></tr></thead><tbody>'
    + (d.roadmap || []).map(r => '<tr><td class="num">' + r.phase + '</td><td>' + enEsc(r.label) + '</td><td class="nowrap">' + enEsc(r.target) + '</td><td>'
      + pill(EN_PHASE_PILL[r.status] || 's-new', EN_PHASE_LABEL[r.status] || r.status) + '</td></tr>').join('') + '</tbody></table>';
  const humanOnly = '<ul class="sn-list">' + (d.human_only || []).map(h => '<li>' + enEsc(h) + '</li>').join('') + '</ul>'
    + '<p class="sn-fine">Agents may research, draft and recommend. These actions always need an authorised person.</p>';
  const team = d.team || [];
  const teamBody = team.length
    ? '<table class="sn-table"><tbody>' + team.map(t => '<tr><td><span class="sn-strong">' + enEsc(t.name) + '</span></td><td>' + enEsc(String(t.role || '').replace(/_/g, ' ')) + '</td></tr>').join('') + '</tbody></table>'
    : '<p class="sn-empty">Nobody holds EstateNex yet. A super admin grants it from Team Management.</p>';

  c.innerHTML = '<div class="sn">' + header
    + enPanel('Property intelligence — measured', measured, 'counts of stored records')
    + enPanel('Operating workflow', workflow)
    + enPanel('Acquisition lifecycle', lifecycle, 'binding steps are gated')
    + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:14px">'
    +   enPanel('Initial screening criteria', screening, 'planning targets — not results')
    +   '<div>' + enPanel('Never automated', humanOnly) + '</div>'
    + '</div>'
    + enPanel('Roadmap', roadmap, 'timelines are estimates')
    + enPanel('Team', teamBody, team.length + ' with access')
    + '</div>';
}

/* ── FIND DEALS: the inventory ─────────────────────────────────────────── */
window._enF = { q: '', county: '', municipality: '', zip: '', identity: '', match: '', acquisition: '', auction_status: '', price_type: '',
  min_opening_bid: '', max_opening_bid: '', auction_from: '', auction_to: '', source: '', listed: 'current', sort: 'auction', page: 1 };
window.enSet = function enSet(k, v) { window._enF[k] = v; window._enF.page = 1; pages['estatenex-find'](); };
window.enPage = function enPage(d) { window._enF.page = Math.max(1, window._enF.page + d); pages['estatenex-find'](); };
window.enReset = function enReset() { Object.keys(window._enF).forEach(k => { window._enF[k] = ''; }); window._enF.listed = 'current'; window._enF.sort = 'auction'; window._enF.page = 1; pages['estatenex-find'](); };

async function enFindPage() {
  const c = enContent(); const f = window._enF;
  c.innerHTML = '<p style="color:#888;padding:20px">Loading the property inventory…</p>';
  const qs = new URLSearchParams(); Object.entries(f).forEach(([k, v]) => { if (v !== '' && v != null) qs.set(k, v); });
  const [got, fac] = await Promise.all([apGet('/estatenex/properties?' + qs.toString()), apGet('/estatenex/filters')]);
  if (!got.ok) { c.innerHTML = apErrorCard('Find Deals', got, "pages['estatenex-find']()"); return; }
  const res = got.data || {}; const fa = fac.ok ? fac.data : {};
  const sel = (k, blank, opts) => '<select class="sn-select" onchange="enSet(\'' + k + '\', this.value)"><option value="">' + enEsc(blank) + '</option>'
    + opts.map(o => '<option value="' + enEsc(o.v) + '"' + (String(f[k]) === String(o.v) ? ' selected' : '') + '>' + enEsc(o.l) + '</option>').join('') + '</select>';
  const facet = (arr, fmt) => (arr || []).map(x => ({ v: x.v, l: (fmt ? fmt(x) : x.v) + ' · ' + x.n }));
  const inp = (k, ph, type, w) => '<input class="sn-input" style="width:' + (w || 120) + 'px" type="' + (type || 'text') + '" placeholder="' + enEsc(ph) + '" value="' + enEsc(f[k]) + '" onchange="enSet(\'' + k + '\', this.value)">';
  const toolbar = '<div class="sn-toolbar">'
    + '<input class="sn-input sn-grow" type="search" placeholder="Address or PIN…" value="' + enEsc(f.q) + '" onkeydown="if(event.key===\'Enter\'){enSet(\'q\', this.value)}">'
    + sel('county', 'county: any', facet(fa.counties)) + sel('municipality', 'municipality: any', facet(fa.municipalities)) + sel('zip', 'ZIP: any', facet(fa.zips))
    + sel('acquisition', 'acquisition: any', [{ v: 'auction', l: 'foreclosure auction' }, { v: 'listing', l: 'listing' }])
    + sel('auction_status', 'auction status: any', facet(fa.auction_statuses))
    + sel('identity', 'identity: any', facet(fa.identity))
    + sel('match', 'parcel match: any', [{ v: 'verified', l: 'PIN verified' }, { v: 'candidate', l: 'address candidate' }, { v: 'unresolved', l: 'unresolved' }, { v: 'conflict', l: 'conflict' }])
    + sel('price_type', 'price published: any', [{ v: 'opening_bid', l: 'has opening bid' }, { v: 'asking_price', l: 'has asking price' }, { v: 'none', l: 'no price published' }])
    + inp('min_opening_bid', 'min opening bid', 'number', 130) + inp('max_opening_bid', 'max opening bid', 'number', 130)
    + '<label class="sn-fine">auction from</label>' + inp('auction_from', '', 'date', 140) + '<label class="sn-fine">to</label>' + inp('auction_to', '', 'date', 140)
    + sel('source', 'source: any', facet(fa.sources, x => x.name))
    + sel('listed', 'listing: any', [{ v: 'current', l: 'still listed at source' }, { v: 'removed', l: 'no longer listed' }])
    + sel('sort', 'sort', [{ v: 'auction', l: 'soonest auction' }, { v: 'opening_bid', l: 'lowest opening bid' }, { v: 'recent', l: 'recently seen' }, { v: 'address', l: 'address' }])
    + '<button onclick="enReset()" class="btn-secondary sn-btn-sm">Reset</button></div>';
  const unavailable = (fa.unavailable || []).length
    ? '<p class="sn-fine">Not yet filterable (no source provides it): ' + fa.unavailable.map(u => '<span title="' + enEsc(u.reason) + '">' + enEsc(u.filter) + '</span>').join(' · ') + '</p>' : '';
  const rows = (res.items || []).map(p => {
    const id = EN_IDENTITY[p.identity_status] || ['s-new', p.identity_status];
    const mt = p.match_outcome ? EN_MATCH[p.match_outcome] : null;
    return '<tr style="cursor:pointer" onclick="enShowProperty(' + Number(p.id) + ')">'
      + '<td><span class="sn-strong">' + enEsc(p.normalized_address || p.parcel_id_display || ('#' + p.id)) + '</span>'
      +   '<span class="sn-sub2">' + enEsc([p.county + ' County', p.state].join(', ')) + (p.parcel_id_display ? ' · PIN ' + enEsc(p.parcel_id_display) : '') + '</span></td>'
      + '<td>' + pill(id[0], id[1]) + (mt ? '<span class="sn-sub2">' + enEsc(mt[1]) + '</span>' : '<span class="sn-sub2">not matched yet</span>') + '</td>'
      + '<td>' + (p.auction_status ? pill(EN_AUCTION[p.auction_status] || 's-new', p.auction_status.replace(/_/g, ' ')) + '<span class="sn-sub2">' + enEsc((p.sale_authority || '').replace(/_/g, ' ')) + '</span>' : enDash) + '</td>'
      + '<td class="nowrap">' + enWhen(p.scheduled_for) + '</td>'
      + '<td class="num nowrap">' + (p.opening_bid != null ? enMoney(p.opening_bid) + '<span class="sn-sub2">opening bid</span>' : '<span class="sn-fine">not published</span>') + '</td>'
      + '<td class="num nowrap">' + (p.judgment_amount != null ? enMoney(p.judgment_amount) + '<span class="sn-sub2">judgment</span>' : enDash) + '</td>'
      + '<td>' + enEsc((p.source_keys || []).join(', ')) + '<span class="sn-sub2">' + (p.removed ? 'no longer listed' : 'seen ' + enWhen(p.last_seen)) + '</span></td>'
      + '</tr>';
  }).join('');
  const max = Math.max(1, Math.ceil((res.total || 0) / (res.page_size || 50)));
  c.innerHTML = '<div class="sn"><div class="sn-head"><div><h2>Find Deals</h2>'
    + '<p class="sn-sub">Properties from authorised sources and controlled imports. <strong>Every figure is what a source published</strong> — an opening bid is where bidding starts, not a price anyone agreed; a judgment is the debt the court found, not a value. Nothing here is an investment recommendation.</p></div>'
    + '<div class="sn-head-right"><span class="sn-count">' + Number(res.total || 0).toLocaleString() + ' propert' + (res.total === 1 ? 'y' : 'ies') + '</span></div></div>'
    + toolbar + unavailable
    + (rows ? '<div class="sn-table-wrap"><table class="sn-table"><thead><tr><th>Property</th><th>Identity</th><th>Auction</th><th>Sale date (Chicago)</th><th>Opening bid</th><th>Judgment</th><th>Source</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
      + '<div class="sn-toolbar"><button class="btn-secondary sn-btn-sm" onclick="enPage(-1)"' + (f.page <= 1 ? ' disabled' : '') + '>‹ Prev</button><span class="sn-fine">page ' + f.page + ' of ' + max + '</span><button class="btn-secondary sn-btn-sm" onclick="enPage(1)"' + (f.page >= max ? ' disabled' : '') + '>Next ›</button></div>'
      : '<p class="sn-empty">No properties match. Properties arrive from authorised collection and from Imports.</p>')
    + '<div id="en-detail"></div></div>';
}

/* ── PROPERTY DETAILS ─────────────────────────────────────────────────── */
const EN_FIELD_LABEL = { opening_bid: 'Opening auction bid', judgment_amount: 'Foreclosure judgment amount', asking_price: 'Asking price',
  assessed_value: 'Assessed value', estimated_market_value: 'Estimated market value', transaction_price: 'Actual transaction price',
  parcel_id: 'Parcel ID (verified)', parcel_id_candidate: 'Parcel ID (candidate — not verified)', situs_address: 'Situs address (county)', latitude: 'Latitude', longitude: 'Longitude' };
window.enShowProperty = async function enShowProperty(id) {
  const host = document.getElementById('en-detail') || enContent();
  host.innerHTML = '<p style="color:#888;padding:20px">Loading property…</p>';
  host.scrollIntoView({ behavior: 'smooth' });
  const got = await apGet('/estatenex/properties/' + Number(id));
  if (!got.ok) { host.innerHTML = apErrorCard('Property', got, 'enShowProperty(' + Number(id) + ')'); return; }
  const d = got.data; const p = d.property;
  const idp = EN_IDENTITY[p.identity_status] || ['s-new', p.identity_status];
  const identity = '<table class="sn-table"><tbody>'
    + '<tr><td>Address</td><td><span class="sn-strong">' + enEsc(p.normalized_address || '—') + '</span></td></tr>'
    + '<tr><td>County / state</td><td>' + enEsc(p.county + ' County, ' + p.state) + (p.municipality ? ' · ' + enEsc(p.municipality) : '') + (p.zip ? ' ' + enEsc(p.zip) : '') + '</td></tr>'
    + '<tr><td>Parcel (PIN)</td><td>' + (p.parcel_id_display ? enEsc(p.parcel_id_display) : enDash) + ' ' + pill(idp[0], idp[1])
    +   (p.identity_status === 'verified' ? '<span class="sn-sub2">Confirmed against ' + enEsc(p.identity_source_name || '') + ' on ' + enDate(p.identity_verified_at) + '. This confirms the parcel — not ownership, title or investment readiness.</span>' : '') + '</td></tr>'
    + (p.latitude ? '<tr><td>Location</td><td>' + Number(p.latitude).toFixed(5) + ', ' + Number(p.longitude).toFixed(5) + '</td></tr>' : '')
    + '</tbody></table>';
  const auctions = (d.auctions || []).map(a => '<table class="sn-table"><tbody>'
    + '<tr><td>Status</td><td>' + pill(EN_AUCTION[a.auction_status] || 's-new', a.auction_status.replace(/_/g, ' ')) + ' · ' + enEsc((a.sale_authority || '').replace(/_/g, ' ')) + '</td></tr>'
    + '<tr><td>Sale date</td><td>' + enWhen(a.scheduled_for) + ' (Chicago)</td></tr>'
    + '<tr><td>Opening auction bid</td><td>' + (a.opening_bid != null ? enMoney(a.opening_bid) + '<span class="sn-sub2">observed ' + enWhen(a.opening_bid_observed_at) + ' · where bidding starts, not a price</span>' : '<span class="sn-fine">not published yet (the Sheriff posts it about the day before sale)</span>') + '</td></tr>'
    + '<tr><td>Foreclosure judgment</td><td>' + (a.judgment_amount != null ? enMoney(a.judgment_amount) + '<span class="sn-sub2">amount the court found owed — not a value</span>' : enDash) + '</td></tr>'
    + '<tr><td>Case / sale ref.</td><td>' + enEsc([a.case_number, a.sale_reference].filter(Boolean).join(' · ') || '—') + '</td></tr>'
    + '<tr><td>Plaintiff</td><td>' + enEsc(a.plaintiff || '—') + (a.plaintiff_attorney ? '<span class="sn-sub2">attorney: ' + enEsc(a.plaintiff_attorney) + (a.attorney_phone ? ' ' + enEsc(a.attorney_phone) : '') + '</span>' : '') + '</td></tr>'
    + '<tr><td>Sale location</td><td>' + enEsc(a.sale_location || '—') + '</td></tr>'
    + '</tbody></table>').join('') || '<p class="sn-fine">No auction record.</p>';
  const authority = (d.acquisition_authority || []).map(a => '<p class="sn-prose"><strong>' + enEsc((a.type || '').replace(/_/g, ' ')) + '</strong> — ' + enEsc(a.agency || '') + '<br>'
    + '<span class="sn-fine">Official contact: ' + enEsc(a.contact || 'not recorded') + '</span><br><span class="sn-fine">' + enEsc(a.note) + '</span></p>').join('') || '<p class="sn-fine">Not determined.</p>';
  const records = '<table class="sn-table"><thead><tr><th>Source</th><th>Record</th><th>First / last seen</th><th>Snapshots</th><th>Original</th></tr></thead><tbody>'
    + (d.records || []).map(r => '<tr><td>' + enEsc(r.source_name) + '<span class="sn-sub2">' + enEsc(r.access_status.replace(/_/g, ' ')) + '</span></td>'
      + '<td>' + enEsc(r.record_kind) + ' · ' + enEsc(r.external_id) + (r.removed_at_source_at ? '<span class="sn-sub2 sn-fine is-bad">no longer listed since ' + enWhen(r.removed_at_source_at) + '</span>' : '') + '</td>'
      + '<td class="nowrap">' + enWhen(r.first_seen_at) + '<span class="sn-sub2">' + enWhen(r.last_seen_at) + '</span></td><td class="num">' + r.snapshots + '</td>'
      + '<td>' + enLink(r.source_url, 'open ↗') + '</td></tr>').join('') + '</tbody></table>';
  const conflicts = new Set((d.conflicts || []).map(x => x.field));
  const facts = (d.facts || []).length ? '<table class="sn-table"><thead><tr><th>Fact</th><th>Value</th><th>Source</th><th>Status</th></tr></thead><tbody>'
    + d.facts.map(f => '<tr><td>' + enEsc(EN_FIELD_LABEL[f.field] || f.field.replace(/_/g, ' ')) + (conflicts.has(f.field) ? '<span class="sn-sub2 sn-fine is-bad">sources disagree</span>' : '') + '</td>'
      + '<td>' + (f.fact_class === 'monetary' ? enMoney(f.value_numeric) : enEsc(f.value_text ?? f.value_numeric ?? f.value_date)) + (f.as_of ? '<span class="sn-sub2">as of ' + enEsc(String(f.as_of).slice(0, 10)) + '</span>' : '') + '</td>'
      + '<td>' + enEsc(f.source_name) + '</td><td>' + pill(f.verification_status === 'verified' ? 's-signed' : 's-new', f.verification_status) + '</td></tr>').join('') + '</tbody></table>'
    : '<p class="sn-fine">No property characteristics collected yet.</p>';
  const ownership = (d.ownership || []).length ? '<table class="sn-table"><tbody>' + d.ownership.map(o => '<tr><td>' + enEsc(o.role.replace(/_/g, ' ')) + '</td><td><span class="sn-strong">' + enEsc(o.owner_name) + '</span>'
      + (o.mailing_address ? '<span class="sn-sub2">mailing: ' + enEsc(o.mailing_address) + '</span>' : '') + '<span class="sn-sub2">' + enEsc(o.source_name) + ' · ' + enEsc(o.verification_status) + '</span></td></tr>').join('')
    + '</tbody></table><p class="sn-fine">A taxpayer of record is who receives the tax bill. It is not proof of ownership and is not the party authorised to sell at a sheriff sale.</p>'
    : '<p class="sn-fine">No ownership information collected.</p>';
  const liens = (d.liens || []).length ? '<table class="sn-table"><tbody>' + d.liens.map(l => '<tr><td>' + enEsc(l.lien_type) + '</td><td>' + enEsc(l.holder_name || '—') + '</td><td class="num">' + enMoney(l.recorded_amount) + '<span class="sn-sub2">recorded amount — not a balance</span></td></tr>').join('') + '</tbody></table>'
    : '<p class="sn-fine">No lien records — no recorder source is integrated yet.</p>';
  const matches = (d.parcel_matches || []).map(m => '<tr><td>' + pill((EN_MATCH[m.outcome] || ['s-new'])[0], (EN_MATCH[m.outcome] || [0, m.outcome])[1]) + '</td><td>' + enEsc(m.method) + ': ' + enEsc(m.queried_value) + '</td><td>' + enEsc((m.candidate_pins || []).join(', ') || '—') + '</td><td class="nowrap">' + enWhen(m.matched_at) + '<span class="sn-sub2">dataset ' + enDate(m.dataset_published_at) + '</span></td></tr>').join('');
  const events = (d.events || []).map(e => '<tr><td class="nowrap">' + enWhen(e.observed_at) + '</td><td>' + enEsc(e.event_type.replace(/_/g, ' ')) + '</td><td class="sn-fine">' + enEsc(Object.keys(e.detail || {}).length ? JSON.stringify(e.detail) : '') + '</td><td>' + enEsc(e.source_key || '') + '</td></tr>').join('');
  const tasks = (d.research_tasks || []).map(t => '<tr><td>' + enEsc(t.title) + '<span class="sn-sub2">' + enEsc(t.task_type.replace(/_/g, ' ')) + '</span></td><td>' + pill(t.status === 'done' ? 's-signed' : 's-new', t.status) + '</td>'
    + '<td>' + (t.status !== 'done' ? '<button class="btn-secondary sn-btn-xs" onclick="enTask(' + Number(t.id) + ',\'done\',' + Number(p.id) + ')">Mark done</button>' : enEsc(t.outcome_note || '')) + '</td></tr>').join('');
  const missing = (d.missing || []).map(m => '<li><strong>' + enEsc(m.item) + '</strong> — <span class="sn-fine">' + enEsc(m.why) + '</span></li>').join('');
  host.innerHTML = '<div class="sn-head" style="margin-top:18px"><div><h2>' + enEsc(p.normalized_address || ('Property #' + p.id)) + '</h2><p class="sn-sub">Property #' + p.id + ' · updated ' + enWhen(p.updated_at) + '</p></div>'
    + '<div class="sn-head-right"><button class="btn-secondary sn-btn-sm" onclick="enMatchOne(' + Number(p.id) + ')">Match parcel</button></div></div>'
    + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(360px,1fr));gap:14px">'
    + enPanel('Property identity', identity) + enPanel('Auction', auctions, 'as published')
    + enPanel('Acquisition authority', authority) + enPanel('Missing information', missing ? '<ul class="sn-list">' + missing + '</ul>' : '<p class="sn-fine">Nothing flagged.</p>')
    + '</div>'
    + enPanel('Original sources and freshness', records)
    + enPanel('Property facts', facts, (d.conflicts || []).length ? (d.conflicts.length + ' conflicting field(s)') : 'by source')
    + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(360px,1fr));gap:14px">'
    + enPanel('Ownership', ownership) + enPanel('Recorded liens', liens) + '</div>'
    + enPanel('Parcel matching', matches ? '<table class="sn-table"><thead><tr><th>Outcome</th><th>Queried</th><th>Candidate PINs</th><th>When</th></tr></thead><tbody>' + matches + '</tbody></table>' : '<p class="sn-fine">Not matched yet.</p>')
    + enPanel('Research', (tasks ? '<table class="sn-table"><tbody>' + tasks + '</tbody></table>' : '<p class="sn-fine">No research tasks.</p>')
      + '<div class="sn-toolbar"><input id="en-task-title" class="sn-input sn-grow" placeholder="New research task, e.g. Pull title commitment"><select id="en-task-type" class="sn-select">'
      + ['title_search', 'lien_search', 'site_visit', 'confirm_with_source', 'comparable_sales', 'occupancy_check'].map(t => '<option value="' + t + '">' + t.replace(/_/g, ' ') + '</option>').join('')
      + '</select><button class="btn-primary sn-btn-sm" onclick="enAddTask(' + Number(p.id) + ')">Add task</button></div>')
    + enPanel('History', events ? '<table class="sn-table"><tbody>' + events + '</tbody></table>' : '<p class="sn-fine">No events.</p>', 'append-only')
    + '<div id="en-acq-' + Number(p.id) + '"></div>' + '<div id="en-360-' + Number(p.id) + '"></div>' + '<div id="en-ready-' + Number(p.id) + '"></div>';
  enLoadAcquisition(Number(p.id));
  enLoad360(Number(p.id));
  enLoadReadiness(Number(p.id));
};

// ── Early acquisition: timeline, distress evidence and compliance for one property ──
const EN_BAND = { under_45: ['s-lost', 'under 45 days — expedited review'], '45_to_90': ['s-proposal_sent', '45–90 days'],
  more_than_90: ['s-intake', 'more than 90 days'], no_auction_scheduled: ['s-new', 'no auction scheduled'], sale_passed: ['s-new', 'sale date passed'] };
const EN_SEVERITY = { block: 's-lost', requires_counsel: 's-proposal_sent', info: 's-new' };
async function enLoadAcquisition(id) {
  const host = document.getElementById('en-acq-' + id);
  if (!host) return;
  const got = await apGet('/estatenex/properties/' + id + '/acquisition');
  if (!got.ok) { host.innerHTML = apErrorCard('Timeline and compliance', got, 'enLoadAcquisition(' + id + ')'); return; }
  const d = got.data; const t = d.timeline;
  const band = t ? (EN_BAND[t.band] || ['s-new', t.band]) : null;
  const dates = t && t.dates.length ? '<table class="sn-table"><thead><tr><th>Date</th><th>Event</th><th>Kind</th></tr></thead><tbody>'
    + t.dates.map(x => '<tr><td class="nowrap">' + enEsc(x.date) + (x.date_end ? ' – ' + enEsc(x.date_end) : '') + '</td><td>' + enEsc(x.label)
      + (x.basis ? '<span class="sn-sub2">' + enEsc(x.basis) + '</span>' : '') + '</td><td>'
      + pill(x.kind === 'source_reported' ? 's-signed' : 's-new', x.kind === 'source_reported' ? 'from source' : 'statutory estimate') + '</td></tr>').join('')
    + '</tbody></table>' : '<p class="sn-fine">No foreclosure dates recorded for this property.</p>';
  const gaps = t && t.gaps.length ? '<ul class="sn-list">' + t.gaps.map(g => '<li class="sn-fine">' + enEsc(g) + '</li>').join('') + '</ul>' : '';
  const notes = t ? (t.notes.concat(t.reminders)).map(n => '<p class="sn-fine">' + enEsc(n) + '</p>').join('') : '';
  const findings = (d.compliance.findings || []).map(f => '<tr><td>' + pill(EN_SEVERITY[f.severity] || 's-new', f.severity.replace(/_/g, ' ')) + '</td><td>' + enEsc(f.message)
    + '<span class="sn-sub2">' + enEsc(f.basis) + '</span></td></tr>').join('');
  host.innerHTML = '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(360px,1fr));gap:14px">'
    + enPanel('Foreclosure timeline', (band ? '<p>' + pill(band[0], band[1]) + (t.days_to_sale != null ? ' <span class="sn-fine">' + t.days_to_sale + ' days to the scheduled sale</span>' : '') + '</p>' : '')
      + dates + (gaps ? '<p class="sn-strong" style="margin-top:8px">Missing for a full timeline</p>' + gaps : '') + notes, t ? t.engine_version : '')
    + enPanel('Compliance gates', '<p>' + pill(d.compliance.result === 'clear' ? 's-signed' : d.compliance.result === 'blocked' ? 's-lost' : 's-proposal_sent', d.compliance.result.replace(/_/g, ' ')) + '</p>'
      + (findings ? '<table class="sn-table"><tbody>' + findings + '</tbody></table>' : '') + '<p class="sn-fine">' + enEsc(d.compliance.note) + '</p>', d.compliance.rules_version)
    + '</div>';
}
window.enLoadAcquisition = enLoadAcquisition;

// ── PROPERTY INTELLIGENCE 360 (Directive 005 §6): every domain, present-with-source or explicitly unavailable ──
const EN_360_LABEL = { identity: 'Canonical identity', characteristics: 'Characteristics', legal_ownership: 'Legal ownership', ownership_roles: 'Ownership roles',
  recorded_deed_references: 'Recorded deed references', authorized_contacts: 'Authorised contact records', mortgage_lender_servicer: 'Mortgage lender / servicer',
  foreclosure_attorney: 'Foreclosure attorney', recorded_liens: 'Recorded liens', tax_obligations: 'Tax obligations', foreclosure_timeline: 'Foreclosure timeline',
  comparable_sales: 'Comparable sales', as_is_valuation: 'As-is valuation', after_repair_valuation: 'After-repair valuation', preliminary_indication: 'Preliminary indication (comps)',
  renovation_estimate: 'Renovation estimate', maximum_allowable_offer: 'Maximum allowable offer', estimated_seller_proceeds: 'Estimated seller proceeds',
  projected_profitability: 'Projected profitability', evidence_and_freshness: 'Original evidence and freshness' };
const EN_STATE = { done: ['s-signed', 'done'], partial: ['s-proposal_sent', 'partial'], missing: ['s-lost', 'missing'] };
function en360Value(k, v) {
  if (v && v.status === 'unavailable') return pill('s-new', 'unavailable') + ' <span class="sn-fine">' + enEsc(v.why) + '</span>';
  if (k === 'characteristics') return '<table class="sn-table"><tbody>' + Object.entries(v).map(([f, x]) => '<tr><td>' + enEsc(f.replace(/_/g, ' ')) + '</td><td>'
    + (x && x.status === 'unavailable' ? pill('s-new', 'unavailable') : enEsc(x.value) + '<span class="sn-sub2">' + enEsc(x.source) + ' · ' + enEsc(x.verification) + '</span>') + '</td></tr>').join('') + '</tbody></table>';
  if (k === 'comparable_sales') return '<p class="sn-fine">' + enEsc(v.note) + '</p><table class="sn-table"><thead><tr><th>Address</th><th>Closed</th><th>Price</th><th>Sq ft</th><th>Bd/Ba</th><th>Miles</th><th>Document</th></tr></thead><tbody>'
    + v.comps.map(c => '<tr><td>' + enEsc(c.comp_address) + '</td><td class="nowrap">' + enEsc(String(c.sale_date).slice(0, 10)) + '</td><td class="num">' + enMoney(c.transaction_price) + '</td><td class="num">' + enEsc(c.living_sqft || '—') + '</td><td>' + enEsc((c.bedrooms ?? '—') + '/' + (c.bathrooms ?? '—')) + '</td><td class="num">' + enEsc(c.distance_miles) + '</td><td>' + enEsc(c.document || '') + '</td></tr>').join('') + '</tbody></table>';
  if (k === 'maximum_allowable_offer') return enMoney(v.cents / 100) + ' ' + pill('s-proposal_sent', v.status) + '<span class="sn-sub2">' + enEsc(v.basis) + '</span>';
  if (k === 'projected_profitability') return enMoney(v.projected_profit_cents / 100) + ' projected profit · ROI ' + (v.roi_bps == null ? '—' : (v.roi_bps / 100).toFixed(1) + '%') + ' ' + pill('s-proposal_sent', v.status);
  if (k === 'preliminary_indication') return enMoney(v.amount) + ' <span class="sn-fine">' + enEsc(v.method) + '</span>';
  if (k === 'foreclosure_timeline') return pill((EN_BAND[v.band] || ['s-new'])[0], (EN_BAND[v.band] || [0, v.band])[1]) + ' <span class="sn-fine">' + (v.days_to_sale != null ? v.days_to_sale + ' days to sale; ' : '') + v.gaps.length + ' gap(s)</span>';
  if (k === 'evidence_and_freshness') return (v || []).map(r => '<div class="sn-fine">' + enEsc(r.source) + ' · ' + enEsc(r.record_kind) + ' ' + enEsc(r.external_id) + ' · last seen ' + enWhen(r.last_seen_at) + ' ' + enLink(r.source_url, 'original ↗') + '</div>').join('');
  if (k === 'tax_obligations') return 'Assessed value: ' + (v.assessed_value.status === 'unavailable' ? pill('s-new', 'unavailable') : enMoney(v.assessed_value.value) + ' <span class="sn-fine">' + enEsc(v.assessed_value.note || '') + '</span>') + '<br>Delinquent taxes: ' + en360Value('x', v.delinquent_taxes);
  if (k === 'authorized_contacts') return enEsc(v.count) + ' <span class="sn-fine">' + enEsc(v.note) + '</span>';
  if (k === 'foreclosure_attorney') return enEsc(v.name) + ' <span class="sn-fine">' + enEsc(v.phone || '') + ' · ' + enEsc(v.source) + '</span>';
  if (k === 'recorded_deed_references') return v.map(x => '<div>Document ' + enEsc(x.value) + ' <span class="sn-fine">recorded ' + enEsc(String(x.as_of || '').slice(0, 10)) + ' · ' + enEsc(x.note || '') + '</span></div>').join('');
  if (k === 'ownership_roles') return v.length ? v.map(o => '<div>' + enEsc(o.role.replace(/_/g, ' ')) + ': ' + enEsc(o.name) + ' <span class="sn-fine">' + enEsc(o.verification) + '</span></div>').join('') : '<span class="sn-fine">none recorded</span>';
  return '<span class="sn-fine">' + enEsc(JSON.stringify(v)) + '</span>';
}
async function enLoad360(id) {
  const host = document.getElementById('en-360-' + id);
  if (!host) return;
  const got = await apGet('/estatenex/properties/' + id + '/intelligence-360');
  if (!got.ok) { host.innerHTML = apErrorCard('Property Intelligence 360', got, 'enLoad360(' + id + ')'); return; }
  const d = got.data; const rd = d.readiness;
  const checks = rd.checks.map(c => '<tr><td>' + enEsc(c.item) + '</td><td>' + pill((EN_STATE[c.state] || ['s-new'])[0], (EN_STATE[c.state] || [0, c.state])[1]) + '</td><td class="sn-fine">' + enEsc(c.needs) + '</td></tr>').join('');
  const rows = Object.entries(d.sections).filter(([k]) => k !== 'identity').map(([k, v]) => '<tr><td class="nowrap"><strong>' + enEsc(EN_360_LABEL[k] || k) + '</strong></td><td>' + en360Value(k, v) + '</td></tr>').join('');
  host.innerHTML = enPanel('Acquisition readiness', '<p>' + pill(rd.status === 'ready_for_offer_review' ? 's-signed' : 's-lost', rd.status.replace(/_/g, ' ')) + ' <span class="sn-fine">' + enEsc(rd.note) + '</span></p>'
      + '<table class="sn-table"><tbody>' + checks + '</tbody></table>')
    + enPanel('Property Intelligence 360', '<table class="sn-table"><tbody>' + rows + '</tbody></table>', 'as of ' + d.as_of + ' · missing items stay unavailable');
}
window.enLoad360 = enLoad360;

// ── Acquisition readiness (Directive 006): ownership evidence, valuation scenarios, renovation, score, strategies ──
const enUsd = (cents) => cents == null ? enDash : '$' + Math.round(cents / 100).toLocaleString();
const enUsdD = (d) => d == null ? enDash : '$' + Math.round(d).toLocaleString();
async function enLoadReadiness(id) {
  const host = document.getElementById('en-ready-' + id);
  if (!host) return;
  const got = await apGet('/estatenex/properties/' + id + '/readiness');
  if (!got.ok) { host.innerHTML = apErrorCard('Acquisition readiness', got, 'enLoadReadiness(' + id + ')'); return; }
  const d = got.data;
  const own = d.ownership.verified_owner
    ? '<p>' + pill('s-signed', 'verified') + ' <strong>' + enEsc(d.ownership.verified_owner.owner_name) + '</strong> <span class="sn-fine">deed ' + enEsc(d.ownership.verified_owner.instrument_ref) + ', recorded ' + enEsc(d.ownership.verified_owner.interest_from) + '</span></p>'
    : '<p>' + pill('s-lost', 'not verified') + ' <span class="sn-fine">Upload the recorded deed; a second person verifies it. A transfer number alone verifies nothing.</span></p>';
  const docs = d.ownership.documents.map(x => '<tr><td>' + enEsc(x.kind.replace(/_/g, ' ')) + '</td><td>' + enEsc(x.document_ref || '') + '</td><td class="nowrap">' + enEsc(x.recording_date || '') + '</td><td class="sn-fine">' + enEsc(x.filename) + ' · ' + enEsc(x.sha256) + '…</td></tr>').join('');
  const v = d.valuation.after_repair;
  const sc = v.scenarios ? ['conservative', 'base', 'optimistic'].map(k => enStat(k, enUsdD(v.scenarios[k]))).join('') : '<p class="sn-fine">Fewer than one included comparable.</p>';
  const why = (v.not_reviewed_because || []).map(w => '<li>' + enEsc(w) + '</li>').join('');
  const r = d.renovation;
  const A = d.strategies.A;
  const strat = '<table class="sn-table"><tbody>'
    + '<tr><td><strong>A — local fix-and-flip</strong></td><td>' + (A ? 'maximum offer ' + enUsd(A.max_offer_cents) + ' (' + enEsc(A.status) + '); downside ' + enUsd(A.downside.max_offer_cents) : enDash) + '</td></tr>'
    + '<tr><td><strong>B — regional investor</strong></td><td>' + enEsc(d.strategies.B ? (d.strategies.B.reason || d.strategies.B.status) : '—') + '</td></tr>'
    + '<tr><td><strong>C — long-term rental</strong></td><td>' + enEsc(d.strategies.C ? (d.strategies.C.reason || d.strategies.C.status) : '—') + '</td></tr>'
    + '<tr><td><strong>D — reject or defer</strong></td><td>' + enEsc(d.strategies.D.verdict) + (d.strategies.D.reasons.length ? ': ' + enEsc(d.strategies.D.reasons.join('; ')) : '') + '</td></tr></tbody></table>';
  const gates = Object.entries(d.gates).filter(([k]) => k !== 'why').map(([k, s]) => '<tr><td>' + enEsc(k) + '</td><td>' + pill(s === 'pass' ? 's-signed' : s === 'fail' ? 's-lost' : 's-new', s) + '</td><td class="sn-fine">' + enEsc(d.gates.why[k]) + '</td></tr>').join('');
  const blockers = d.blockers.map(b => '<li><strong>' + enEsc(b.item) + '</strong> — ' + enEsc(b.need) + '</li>').join('');
  host.innerHTML = enPanel('Readiness decision', '<p>' + pill(d.decision === 'proceed_to_offer_review' ? 's-signed' : 's-lost', d.decision.replace(/_/g, ' ')) + '</p>' + (blockers ? '<ul>' + blockers + '</ul>' : ''), 'no outreach, offer or transaction is authorised')
    + enPanel('Recorded ownership', own + (docs ? '<table class="sn-table"><tbody>' + docs + '</tbody></table>' : '<p class="sn-fine">No evidence documents uploaded.</p>'))
    + enPanel('After-repair value — comparable review', '<p>' + pill(v.status === 'reviewed' ? 's-signed' : 's-new', v.status) + ' <span class="sn-fine">' + enEsc(v.included + ' included comparables') + '</span></p><div class="sn-stats">' + sc + '</div>' + (why ? '<ul class="sn-fine">' + why + '</ul>' : ''), v.stored ? 'review #' + v.review_id : 'preview — not reviewed')
    + enPanel('Renovation', '<p>' + pill(r.status === 'complete' ? 's-signed' : 's-new', r.basis + ' · ' + r.status) + ' ' + enUsd(r.total_cents) + ' <span class="sn-fine">' + enEsc(r.total_meaning) + '</span></p>')
    + enPanel('Score and gates', '<p><strong>' + d.score.score + '</strong> / 100 · confidence ' + d.score.confidence_pct + '% · ' + enEsc(d.score.recommendation.replace(/_/g, ' ')) + '</p><table class="sn-table"><tbody>' + gates + '</tbody></table>', d.score.note)
    + enPanel('Strategies (conservative valuation)', strat);
}
window.enLoadReadiness = enLoadReadiness;


// ── EARLY ACQUISITION page: the daily briefing (Directive 004 §12) ──
async function enEarlyPage() {
  const c = enContent();
  c.innerHTML = '<div class="sn"><p style="color:#888;padding:20px">Building the briefing…</p></div>';
  const got = await apGet('/estatenex/early-acquisition/briefing');
  if (!got.ok) { c.innerHTML = '<div class="sn">' + apErrorCard('Early acquisition briefing', got, "pages['estatenex-early']()") + '</div>'; return; }
  const b = got.data;
  const rows = b.properties.map(p => {
    const band = EN_BAND[p.band] || ['s-new', p.band];
    return '<tr style="cursor:pointer" onclick="enOpenProperty(' + Number(p.property_id) + ')">'
      + '<td><span class="sn-strong">' + enEsc(p.address || ('Property #' + p.property_id)) + '</span><span class="sn-sub2">' + enEsc(p.county) + ' County</span></td>'
      + '<td>' + pill(band[0], band[1]) + '</td><td class="num">' + (p.days_to_sale != null ? p.days_to_sale : enDash) + '</td>'
      + '<td class="nowrap">' + (p.sale_date ? enEsc(p.sale_date) : enDash) + '</td>'
      + '<td>' + (p.owner_verified ? pill('s-signed', 'verified') : pill('s-new', 'not verified')) + '</td>'
      + '<td>' + (p.case_known ? pill('s-signed', 'recorded') : pill('s-new', 'unknown')) + '</td></tr>';
  }).join('');
  const bandStats = [['under_45', 'Under 45 days'], ['45_to_90', '45–90 days'], ['more_than_90', 'More than 90 days'], ['no_auction_scheduled', 'No auction scheduled']]
    .map(([k, l]) => enStat(l, b.bands[k] || 0)).join('');
  const sources = (b.unavailable_sources || []).map(s => '<li><strong>' + enEsc(s.name) + '</strong> — <span class="sn-fine">' + enEsc(s.access_status.replace(/_/g, ' ')) + '</span></li>').join('');
  const tasks = (b.outstanding_research_tasks || []).map(t => '<li>' + enEsc(t.task_type.replace(/_/g, ' ')) + ': <strong>' + t.n + '</strong></li>').join('');
  const deals = (b.deals_by_stage || []).map(t => '<li>' + enEsc(t.stage.replace(/_/g, ' ')) + ': <strong>' + t.n + '</strong></li>').join('');
  c.innerHTML = '<div class="sn"><div class="sn-head"><div><h2>Early Acquisition</h2><p class="sn-sub">Briefing for ' + enEsc(b.today)
    + ' · ' + enEsc(b.basis) + '</p></div><div class="sn-head-right"><button class="btn-primary sn-btn-sm" onclick="enRunEarly()">Run research</button></div></div>'
    + '<div class="sn-stats">' + enStat('New foreclosure filings', b.new_foreclosure_filings) + enStat('New distress signals', b.new_distress_signals)
    + enStat('Verified owners', b.verified_ownership_properties) + enStat('Approved contact records', b.approved_contact_records) + '</div>'
    + '<div class="sn-stats">' + bandStats + '</div>'
    + enPanel('Properties by time remaining', rows ? '<table class="sn-table"><thead><tr><th>Property</th><th>Band</th><th>Days to sale</th><th>Sale date</th><th>Legal owner</th><th>Court case</th></tr></thead><tbody>' + rows + '</tbody></table>'
      : '<p class="sn-fine">No property has foreclosure timeline evidence yet.</p>', b.in_target_window + ' in the 45–180 day target window (internal target)')
    + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px">'
    + enPanel('Outstanding research', tasks ? '<ul class="sn-list">' + tasks + '</ul>' : '<p class="sn-fine">None.</p>')
    + enPanel('Deals by stage', deals ? '<ul class="sn-list">' + deals + '</ul>' : '<p class="sn-fine">No deals yet.</p>')
    + enPanel('Early-distress sources not available', sources ? '<ul class="sn-list">' + sources + '</ul>' : '<p class="sn-fine">All available.</p>', 'none enabled until reviewed')
    + '</div>'
    + '<div id="en-pilot"></div>'
    + enPanel('Check a draft before anyone sends it', '<textarea id="en-draft" class="sn-input" rows="5" style="width:100%" placeholder="Paste a drafted letter or proposal"></textarea>'
      + '<div class="sn-toolbar"><button class="btn-secondary sn-btn-sm" onclick="enLintDraft()">Check wording</button></div><div id="en-draft-out"></div>', 'stores nothing')
    + (b.reminders || []).map(r => '<p class="sn-fine">' + enEsc(r) + '</p>').join('')
    + '</div>';
  enLoadPilot();
}
async function enLoadPilot() {
  const host = document.getElementById('en-pilot');
  if (!host) return;
  const got = await apGet('/estatenex/pilot/queue');
  if (!got.ok) { host.innerHTML = apErrorCard('Pilot queue', got, 'enLoadPilot()'); return; }
  const d = got.data;
  const rows = d.queue.map((r, i) => '<tr style="cursor:pointer" onclick="enOpenProperty(' + Number(r.property_id) + ')"><td class="num">' + (i + 1) + '</td><td><span class="sn-strong">' + enEsc(r.address) + '</span></td>'
    + '<td>' + (r.pilot ? pill('s-signed', 'pilot') : '') + '</td><td>' + enEsc(r.match_outcome) + (r.candidate_pin ? '<span class="sn-sub2">PIN ' + enEsc(r.candidate_pin) + '</span>' : '') + '</td>'
    + '<td class="num">' + (r.miles_from_base ?? '—') + '</td><td class="num">' + r.days_to_sale + '</td></tr>').join('');
  host.innerHTML = enPanel('Research queue — ' + d.in_window + ' properties in the target window', '<ul class="sn-list">' + d.rules.map(x => '<li class="sn-fine">' + enEsc(x) + '</li>').join('') + '</ul>'
    + '<div class="sn-toolbar"><button class="btn-primary sn-btn-sm" onclick="enRunPilot()">Research the pilot properties</button><span class="sn-fine">Read-only queries to the Lake County tax-parcel record; contacts no one.</span></div>'
    + '<table class="sn-table"><thead><tr><th>#</th><th>Property</th><th></th><th>Parcel match</th><th>Miles from base</th><th>Days to sale</th></tr></thead><tbody>' + rows + '</tbody></table>', d.pilot_ids.length + ' selected for the pilot');
}
window.enLoadPilot = enLoadPilot;
window.enRunPilot = async function enRunPilot() {
  const r = await enSend('POST', '/estatenex/pilot/research', {});
  if (!r.ok) { alertBox(r.error); return; }
  alertBox('Researched ' + r.data.researched.length + ' properties with ' + r.data.http_requests + ' county requests. Open each property for its Intelligence 360.');
  enLoadPilot();
};
// Open a property's detail from the briefing: go to Find Deals, then show it once the page has drawn.
window.enOpenProperty = async function enOpenProperty(id) {
  await pages['estatenex-find']();
  enShowProperty(id);
};
window.enRunEarly = async function enRunEarly() {
  const r = await enSend('POST', '/estatenex/early-acquisition/run', {});
  if (!r.ok) { alertBox(r.error); return; }
  alertBox('Research run: ' + r.data.properties_with_timeline + ' properties; tasks opened — ownership ' + r.data.tasks_opened.ownership_research + ', court case ' + r.data.tasks_opened.foreclosure_case_lookup + '. ' + r.data.note);
  pages['estatenex-early']();
};
window.enLintDraft = async function enLintDraft() {
  const r = await enSend('POST', '/estatenex/drafts/lint', { text: document.getElementById('en-draft').value });
  const out = document.getElementById('en-draft-out');
  if (!r.ok) { out.innerHTML = '<p class="sn-fine is-bad">' + enEsc(r.error) + '</p>'; return; }
  out.innerHTML = r.data.ok ? '<p>' + pill('s-signed', 'no issues found') + '</p>'
    : '<ul class="sn-list">' + r.data.issues.map(i => '<li>' + pill('s-lost', i.code.replace(/_/g, ' ').toLowerCase()) + ' ' + enEsc(i.match ? '“' + i.match + '” — ' : '') + '<span class="sn-fine">' + enEsc(i.why) + '</span></li>').join('') + '</ul>'
      + '<p class="sn-fine">Required notice: ' + enEsc(r.data.alternatives_notice) + '</p>';
};
window.enAddTask = async function enAddTask(pid) {
  const title = (document.getElementById('en-task-title') || {}).value; const type = (document.getElementById('en-task-type') || {}).value;
  if (!title) return;
  const r = await enSend('POST', '/estatenex/research-tasks', { property_id: pid, task_type: type, title });
  if (!r.ok) { alertBox(r.error); return; }
  enShowProperty(pid);
};
window.enTask = async function enTask(id, status, pid) { const r = await enSend('PUT', '/estatenex/research-tasks/' + id, { status }); if (!r.ok) { alertBox(r.error); return; } enShowProperty(pid); };
window.enMatchOne = async function enMatchOne(pid) {
  const r = await enSend('POST', '/estatenex/parcel-matches', { property_ids: [pid], limit: 1 });
  if (!r.ok) { alertBox(r.error); return; }
  enShowProperty(pid);
};
function alertBox(msg) {
  const host = document.getElementById('en-flash');
  if (host) { host.innerHTML = '<p class="sn-fine is-bad">' + enEsc(msg) + '</p>'; return; }
  const d = document.createElement('div'); d.className = 'sn'; d.id = 'en-flash';
  d.innerHTML = '<p class="sn-fine is-bad" style="padding:8px 12px">' + enEsc(msg) + '</p>';
  enContent().prepend(d);
}

/* ── SOURCE REGISTRY ──────────────────────────────────────────────────── */
async function enSourcesPage() {
  const c = enContent();
  c.innerHTML = '<p style="color:#888;padding:20px">Loading sources…</p>';
  const got = await apGet('/estatenex/sources');
  if (!got.ok) { c.innerHTML = apErrorCard('Source Registry', got, "pages['estatenex-sources']()"); return; }
  const ACC = { authorized: 's-signed', pending_review: 's-new', manual_only: 's-proposal_sent', prohibited: 's-lost', suspended: 's-lost' };
  const rows = (got.data.sources || []).map(s => '<tr>'
    + '<td><span class="sn-strong">' + enEsc(s.name) + '</span><span class="sn-sub2">' + enEsc(s.agency || '') + '</span><span class="sn-sub2">' + enEsc(s.coverage || '') + '</span></td>'
    + '<td class="nowrap">' + enEsc([s.jurisdiction_level, s.county, s.state].filter(Boolean).join(' · ')) + (s.fips ? '<span class="sn-sub2">FIPS ' + enEsc(s.fips) + '</span>' : '') + '</td>'
    + '<td>' + pill(ACC[s.access_status] || 's-new', s.access_status.replace(/_/g, ' ')) + '<span class="sn-sub2">' + enEsc(s.access_method) + (s.collection_enabled ? ' · collection ON' : ' · collection off') + '</span>'
    +   (s.access_reviews && s.access_reviews.length ? '<span class="sn-sub2">reviewed ' + enDate(s.access_reviews[0].reviewed_at) + ' by ' + enEsc(s.access_reviews[0].reviewer || '—') + '</span>' : '<span class="sn-sub2">no access review recorded</span>') + '</td>'
    + '<td class="sn-fine" style="max-width:340px">' + enEsc(s.permitted_usage || s.terms_summary || '') + (s.terms_url ? '<br>' + enLink(s.terms_url, 'terms ↗') : '') + '</td>'
    + '<td>' + enEsc(s.collection_schedule || '—') + '<span class="sn-sub2">' + enEsc(s.operational_status.replace(/_/g, ' ')) + '</span></td>'
    + '<td class="nowrap">' + (s.last_success_at ? enWhen(s.last_success_at) : enDash) + (s.last_run ? '<span class="sn-sub2">last run: ' + enEsc(s.last_run.status) + (s.last_run.error_count ? ' · ' + s.last_run.error_count + ' error(s)' : '') + '</span>' : '') + '</td>'
    + '<td class="num">' + Number(s.records || 0).toLocaleString() + '</td>'
    + '<td class="sn-fine">' + enEsc(s.cost_class) + (s.cost_note ? ' · ' + enEsc(s.cost_note) : '') + '<br>' + enEsc(s.reliability) + '<br>' + enEsc(s.official_contact || '') + '</td>'
    + '<td>' + (s.base_url ? enLink(s.base_url, 'official ↗') : enDash) + '</td></tr>').join('');
  c.innerHTML = '<div class="sn"><div class="sn-head"><div><h2>Source Registry</h2><p class="sn-sub">Every data source, its access basis and its health. <strong>A source is collected automatically only after a person records an authorised access review</strong> with the permitted usage and the terms; the database refuses anything else. Public accessibility is not permission.</p></div></div>'
    + '<div class="sn-table-wrap"><table class="sn-table"><thead><tr><th>Source</th><th>Jurisdiction</th><th>Access</th><th>Permitted usage / terms</th><th>Schedule / status</th><th>Last success</th><th>Records</th><th>Cost · reliability · contact</th><th></th></tr></thead><tbody>' + rows + '</tbody></table></div></div>';
  c.querySelector('.sn').insertAdjacentHTML('beforeend', '<div id="en-founder"></div><div id="en-agencies"></div><div id="en-partners"></div>');
  enLoadFounderQueue();
  enLoadRegistries();
}

// ── County relationships, correspondence approval queue, partners (Directive 007 §3, §9) ──
// Nothing here sends anything: a letter is approved with a confirmed sender and entity, sent by a person, then recorded.
async function enLoadRegistries() {
  const host = document.getElementById('en-agencies'); const ph = document.getElementById('en-partners');
  if (!host) return;
  const [ag, pa] = await Promise.all([apGet('/estatenex/agencies'), apGet('/estatenex/partners')]);
  if (!ag.ok) { host.innerHTML = apErrorCard('County relationships', ag, 'enLoadRegistries()'); return; }
  const ST = { not_contacted: 's-new', draft_ready: 's-proposal_sent', approved_to_send: 's-proposal_sent', sent: 's-proposal_sent', responded: 's-signed', terms_confirmed: 's-signed', declined: 's-lost', on_hold: 's-new' };
  const rows = ag.data.map(a => {
    const letters = (a.correspondence || []).map(l => pill(l.status === 'draft' ? 's-new' : l.status === 'approved' ? 's-proposal_sent' : 's-signed', l.direction + ' · ' + l.status) + ' <span class="sn-fine">' + enEsc(l.subject) + '</span>').join('<br>');
    return '<tr><td><span class="sn-strong">' + enEsc(a.county + ' — ' + a.department) + '</span><span class="sn-sub2">' + enEsc(a.official_contact || '') + (a.contact_basis !== 'official_site' ? ' (confirm)' : '') + '</span></td>'
      + '<td class="sn-fine">' + enEsc(a.data_available || '') + '</td><td class="sn-fine">' + enEsc(a.permitted_usage || '') + '</td>'
      + '<td class="sn-fine">' + enEsc(a.subscription_options || '') + '<br>' + enEsc(a.api_bulk || '') + '</td><td class="sn-fine">' + enEsc(a.freshness || '') + '</td>'
      + '<td>' + pill(ST[a.approval_status] || 's-new', a.approval_status.replace(/_/g, ' ')) + (a.next_follow_up ? '<span class="sn-sub2">follow up ' + enEsc(String(a.next_follow_up).slice(0, 10)) + '</span>' : '') + '</td>'
      + '<td>' + (letters || '<span class="sn-fine">none</span>') + '</td></tr>';
  }).join('');
  host.innerHTML = enPanel('County relationships', '<div class="sn-table-wrap"><table class="sn-table"><thead><tr><th>Agency</th><th>Data</th><th>Permitted use</th><th>Subscription / API</th><th>Freshness</th><th>Status</th><th>Correspondence</th></tr></thead><tbody>' + rows + '</tbody></table></div>',
    'EstateNex never sends letters. Approval requires a confirmed sender and investment entity.');
  if (!ph) return;
  if (!pa.ok) { ph.innerHTML = apErrorCard('Professional partners', pa, 'enLoadRegistries()'); return; }
  const prow = pa.data.map(p => '<tr><td>' + enEsc(p.category.replace(/_/g, ' ')) + '</td><td><span class="sn-strong">' + enEsc(p.name) + '</span><span class="sn-sub2">' + enEsc(p.organization || '') + '</span></td>'
    + '<td class="sn-fine">' + enEsc([p.license_type, p.license_number].filter(Boolean).join(' · ')) + (p.license_verified_on ? '<br>verified ' + enEsc(String(p.license_verified_on).slice(0, 10)) : '') + '</td>'
    + '<td>' + pill(p.status === 'approved' || p.status === 'engaged' ? 's-signed' : p.status === 'rejected' ? 's-lost' : 's-new', p.status.replace(/_/g, ' ')) + '</td></tr>').join('');
  ph.innerHTML = enPanel('Professional partners', prow ? '<table class="sn-table"><tbody>' + prow + '</tbody></table>' : '<p class="sn-fine">No partners recorded yet. Nobody is engaged without founder approval.</p>');
}
window.enLoadRegistries = enLoadRegistries;

// ── Founder action center (Directive 010 §8). Deciding records a decision; it sends, opens, signs and pays nothing. ──
async function enLoadFounderQueue() {
  const host = document.getElementById('en-founder');
  if (!host) return;
  const got = await apGet('/estatenex/founder-decisions');
  if (!got.ok) { host.innerHTML = apErrorCard('Founder action center', got, 'enLoadFounderQueue()'); return; }
  const d = got.data;
  const rows = d.pending.map(p => {
    const own = p.id.indexOf('decision:') === 0;
    const id = own ? p.id.slice('decision:'.length) : null;
    return '<tr><td class="num">' + p.rank + '</td><td>' + pill('s-new', p.category_label) + '</td>'
      + '<td><span class="sn-strong">' + enEsc(p.title) + '</span><span class="sn-sub2">' + enEsc(p.detail || '') + '</span></td>'
      + '<td class="sn-fine">' + enEsc(p.scope) + '</td>'
      + '<td>' + (own ? '<button class="sn-btn" onclick="enDecide(' + id + ',\'approved\')">Approve</button> <button class="sn-btn" onclick="enDecide(' + id + ',\'declined\')">Decline</button>'
        : '<span class="sn-fine">' + enEsc(p.where.label) + '</span>') + '</td></tr>';
  }).join('');
  const rec = d.recorded.slice(0, 10).map(r => '<tr><td>' + pill(r.status === 'approved' ? 's-signed' : 's-lost', r.status) + '</td><td>' + enEsc(r.title) + '</td><td class="sn-fine">' + enEsc(r.scope) + '</td></tr>').join('');
  host.innerHTML = enPanel('Founder action center — ' + d.count + ' waiting',
    (rows ? '<div class="sn-table-wrap"><table class="sn-table"><thead><tr><th>#</th><th>Kind</th><th>Decision</th><th>Scope</th><th></th></tr></thead><tbody>' + rows + '</tbody></table></div>' : '<p class="sn-fine">Nothing is waiting on the founder.</p>')
      + (rec ? '<p class="sn-fine" style="margin-top:12px">Already decided (not asked again)</p><table class="sn-table"><tbody>' + rec + '</tbody></table>' : ''),
    'Approving records the decision only. Letters are still sent by a person; accounts, engagements, financing and purchases still happen outside EstateNex.');
}
window.enLoadFounderQueue = enLoadFounderQueue;
window.enDecide = async function enDecide(id, decision) {
  const note = prompt(decision === 'approved' ? 'Approval note (optional)' : 'Reason for declining');
  if (note === null) return;
  const r = await enSend('POST', '/estatenex/founder-decisions/' + id + '/decide', { decision, note: note || null });
  if (!r.ok) { alertBox(r.error); return; }
  enLoadFounderQueue();
};

/* ── COLLECTION HISTORY ───────────────────────────────────────────────── */
async function enRunsPage() {
  const c = enContent();
  c.innerHTML = '<p style="color:#888;padding:20px">Loading collection history…</p>';
  const got = await apGet('/estatenex/runs');
  if (!got.ok) { c.innerHTML = apErrorCard('Collection History', got, "pages['estatenex-runs']()"); return; }
  const RUN = { succeeded: 's-signed', partial: 's-proposal_sent', failed: 's-lost', running: 's-intake', skipped: 's-new' };
  const rows = (got.data.runs || []).map(r => '<tr><td class="nowrap">' + enWhen(r.started_at) + '<span class="sn-sub2">' + enEsc(r.trigger) + (r.started_by_name ? ' · ' + enEsc(r.started_by_name) : '') + '</span></td>'
    + '<td>' + enEsc(r.source_name) + '</td><td>' + pill(RUN[r.status] || 's-new', r.status) + '</td>'
    + '<td class="num">' + r.records_seen + '</td><td class="num">' + r.records_new + '</td><td class="num">' + r.records_changed + '</td><td class="num">' + r.records_removed + '</td>'
    + '<td class="num">' + r.http_requests + '</td><td class="num">' + (r.error_count ? '<span class="sn-fine is-bad">' + r.error_count + '</span>' : '0') + '</td>'
    + '<td class="sn-fine" style="max-width:360px">' + enEsc(r.error_summary || '') + (Object.keys(r.missing_fields || {}).length ? '<br>missing: ' + enEsc(JSON.stringify(r.missing_fields)) : '') + '</td></tr>').join('');
  c.innerHTML = '<div class="sn"><div class="sn-head"><div><h2>Collection History</h2><p class="sn-sub">Every collection run and import, with what it found, what changed, what is missing and what failed.</p></div></div>'
    + (rows ? '<div class="sn-table-wrap"><table class="sn-table"><thead><tr><th>Started</th><th>Source</th><th>Status</th><th>Seen</th><th>New</th><th>Changed</th><th>Removed</th><th>Requests</th><th>Errors</th><th>Notes</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
      : '<p class="sn-empty">No runs yet.</p>') + '</div>';
}

/* ── IMPORTS ──────────────────────────────────────────────────────────── */
async function enImportPage() {
  const c = enContent();
  c.innerHTML = '<p style="color:#888;padding:20px">Loading imports…</p>';
  const [got, src] = await Promise.all([apGet('/estatenex/imports'), apGet('/estatenex/sources')]);
  if (!got.ok) { c.innerHTML = apErrorCard('Imports', got, "pages['estatenex-import']()"); return; }
  const importable = ((src.ok && src.data.sources) || []).filter(s => s.kind === 'court_officer' && ['manual_only', 'pending_review'].includes(s.access_status) && s.base_url);
  const list = (got.data.imports || []).map(i => '<tr><td class="nowrap">' + enWhen(i.imported_at) + '<span class="sn-sub2">' + enEsc(i.imported_by_name || '') + '</span></td>'
    + '<td>' + enEsc(i.source_name) + '</td><td>' + enEsc(i.original_filename || '—') + (i.report_date ? '<span class="sn-sub2">report date ' + enEsc(String(i.report_date).slice(0, 10)) + '</span>' : '') + '</td>'
    + '<td>' + pill(i.status === 'parsed' ? 's-signed' : i.status === 'rejected' ? 's-lost' : 's-new', i.status) + '</td><td class="num">' + (i.row_count == null ? '—' : i.row_count) + '</td>'
    + '<td class="num">' + Number(i.bytes || 0).toLocaleString() + ' B<span class="sn-sub2">original kept</span></td></tr>').join('');
  c.innerHTML = '<div class="sn"><div class="sn-head"><div><h2>Imports</h2><p class="sn-sub">Controlled manual imports for sources that may not be collected automatically. The original file is kept verbatim, the importing user is recorded, and <strong>every imported fact is unverified</strong> until confirmed against its source.</p></div></div><div id="en-flash"></div>'
    + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(420px,1fr));gap:14px">'
    + enPanel('Foreclosure listings (CSV)', '<p class="sn-fine">Required columns: <code>source_url, observed_on, address, city</code>. Optional: <code>zip, pin, case_number, sheriff_number, sale_date, sale_time, opening_bid, judgment_amount, plaintiff, defendant, plaintiff_attorney, attorney_phone, status, sale_location, notes</code>. Dates as YYYY-MM-DD; sale_time HH:MM Chicago. Each source_url must be on the source\'s own site.</p>'
      + '<div class="sn-toolbar"><select id="en-imp-src" class="sn-select">' + importable.map(s => '<option value="' + enEsc(s.key) + '">' + enEsc(s.name) + ' (' + enEsc(s.access_status.replace(/_/g, ' ')) + ')</option>').join('') + '</select>'
      + '<input id="en-imp-file" type="file" accept=".csv,text/csv" class="sn-input"></div>'
      + '<div class="sn-toolbar"><button class="btn-primary sn-btn-sm" onclick="enImportCsv()">Import</button></div><div id="en-imp-result"></div>', 'DuPage · Lake (until authorised)')
    + enPanel('County Property Watch report', '<p class="sn-fine">Paste or upload a daily report. It is kept verbatim; lines naming an Illinois address become <strong>unverified claims</strong>. AI-generated reports are never treated as property records — each claim must be confirmed against the source it cites.</p>'
      + '<div class="sn-toolbar"><input id="en-rep-date" type="date" class="sn-input"><input id="en-rep-file" type="file" accept=".txt,.md,text/plain" class="sn-input"></div>'
      + '<textarea id="en-rep-text" class="sn-input" style="width:100%;min-height:120px" placeholder="…or paste the report here"></textarea>'
      + '<div class="sn-toolbar"><button class="btn-primary sn-btn-sm" onclick="enImportReport()">Import report</button></div><div id="en-rep-result"></div>', 'optional')
    + '</div>'
    + enPanel('Import history', list ? '<table class="sn-table"><thead><tr><th>Imported</th><th>Source</th><th>File</th><th>Status</th><th>Rows / claims</th><th>Size</th></tr></thead><tbody>' + list + '</tbody></table>' : '<p class="sn-empty">No imports yet.</p>')
    + '</div>';
}
const enReadFile = (input) => new Promise((resolve) => { const f = input && input.files && input.files[0]; if (!f) return resolve(null);
  const r = new FileReader(); r.onload = () => resolve({ name: f.name, text: String(r.result) }); r.onerror = () => resolve(null); r.readAsText(f); });
window.enImportCsv = async function enImportCsv() {
  const out = document.getElementById('en-imp-result');
  const f = await enReadFile(document.getElementById('en-imp-file'));
  if (!f) { out.innerHTML = '<p class="sn-fine is-bad">Choose a CSV file.</p>'; return; }
  out.innerHTML = '<p class="sn-fine">Importing…</p>';
  const r = await enSend('POST', '/estatenex/imports/auctions', { source_key: document.getElementById('en-imp-src').value, csv: f.text, filename: f.name });
  if (!r.ok) { out.innerHTML = '<p class="sn-fine is-bad">' + enEsc(r.error) + '</p>'; return; }
  const d = r.data;
  out.innerHTML = d.duplicate ? '<p class="sn-fine">This exact file was already imported — nothing changed.</p>'
    : '<p class="sn-prose">Imported <strong>' + d.imported + '</strong> row(s): ' + d.records_new + ' new, ' + d.records_changed + ' changed, ' + d.properties_created + ' new propert' + (d.properties_created === 1 ? 'y' : 'ies') + ', ' + d.duplicates_prevented + ' joined to existing properties.</p>'
      + (d.errors && d.errors.length ? '<ul class="sn-list">' + d.errors.map(e => '<li class="sn-fine' + (e.warning ? '' : ' is-bad') + '">line ' + e.line + ': ' + enEsc(e.error) + '</li>').join('') + '</ul>' : '');
};
window.enImportReport = async function enImportReport() {
  const out = document.getElementById('en-rep-result');
  const f = await enReadFile(document.getElementById('en-rep-file'));
  const text = f ? f.text : document.getElementById('en-rep-text').value;
  if (!text || !text.trim()) { out.innerHTML = '<p class="sn-fine is-bad">Paste or choose a report.</p>'; return; }
  const r = await enSend('POST', '/estatenex/imports/report', { text, filename: f ? f.name : null, report_date: document.getElementById('en-rep-date').value || null });
  if (!r.ok) { out.innerHTML = '<p class="sn-fine is-bad">' + enEsc(r.error) + '</p>'; return; }
  out.innerHTML = r.data.duplicate ? '<p class="sn-fine">This exact report was already imported.</p>' : '<p class="sn-prose">Report kept. <strong>' + r.data.claims + '</strong> address claim(s) recorded as unverified.</p>';
};

const enGuard = (id, title, fn) => (typeof apGuard === 'function' ? apGuard(id, title, fn) : fn);
pages['estatenex-command'] = enGuard('estatenex-command', 'EstateNex', enCommandPage);
pages['estatenex-find'] = enGuard('estatenex-find', 'Find Deals', enFindPage);
pages['estatenex-early'] = enGuard('estatenex-early', 'Early Acquisition', enEarlyPage);
pages['estatenex-sources'] = enGuard('estatenex-sources', 'Source Registry', enSourcesPage);
pages['estatenex-runs'] = enGuard('estatenex-runs', 'Collection History', enRunsPage);
pages['estatenex-import'] = enGuard('estatenex-import', 'Imports', enImportPage);
