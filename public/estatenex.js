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
// A DATE column arrives as midnight UTC ('2025-12-10' or '2025-12-10T00:00:00.000Z'); showing it in Chicago time
// would print the day before. Calendar dates are shown as the calendar date; real timestamps in Chicago time.
const enDate = (v) => {
  if (!v) return enDash;
  const dateOnly = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}(T00:00:00(\.000)?Z)?$/.test(v);
  return new Date(v).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: dateOnly ? 'UTC' : 'America/Chicago' });
};
const enWhen = (v) => v ? new Date(v).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/Chicago' }) : enDash;
const enLink = (u, label) => u ? '<a href="' + enEsc(u) + '" target="_blank" rel="noopener noreferrer">' + enEsc(label || 'source ↗') + '</a>' : enDash;
async function enSend(method, path, body) {
  // `stale`: the view that sent this request is no longer on screen, so the caller must not redraw it.
  const view0 = window._enActiveView || null;
  const stale = () => !!view0 && !enIsCurrent(view0);
  try {
    const r = await fetch('/api' + path, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}), body: body ? JSON.stringify(body) : undefined });
    const d = await r.json().catch(() => ({}));
    return r.ok ? { ok: true, data: d, stale: stale() } : { ok: false, status: r.status, error: d.error || ('HTTP ' + r.status), detail: d.detail, stale: stale() };
  } catch (e) { return { ok: false, status: 0, error: e.message, stale: stale() }; }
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
// Stale-render guard (the race behind the intermittent founder deal-view → Command Center failure): a late response
// from a view the user has already left must not overwrite the screen they are on now.
// A view token: claimed by every EstateNex page and full-screen view, together with the page that was current.
// A response for a token that is no longer current is stale: its view was left, so it must not redraw.
const enClaim = () => { const t = { page: typeof currentPage !== 'undefined' ? currentPage : null }; window._enActiveView = t; return t; };
const enIsCurrent = (t) => !!t && window._enActiveView === t && (typeof currentPage === 'undefined' || currentPage === t.page);
const enView = () => { const t = enClaim(); const root = enContent(); root._enToken = t; return root; };

/* ── ADMIN: the data plumbing, one screen, for administrators only ─────── */
async function enCommandPage() {
  const c = enView();
  c.innerHTML = '<p style="color:#888;padding:20px">Loading EstateNex…</p>';
  const [got, st] = await Promise.all([apGet('/estatenex/overview'), apGet('/estatenex/stats')]);
  if (!got.ok) { c.innerHTML = apErrorCard('EstateNex', got, "pages['estatenex-command']()"); return; }
  const d = got.data || {}; const s = st.ok ? st.data : null;

  const header = '<div class="sn-head"><div><h2>EstateNex</h2>'
    + '<p class="sn-sub">Real Estate Intelligence, Acquisition &amp; Investment Operating System · <strong>internal use only</strong>. ' + enEsc(d.tagline || '') + '</p></div>'
    + '<div class="sn-head-right"><button class="btn-primary sn-btn-sm" onclick="navigate(\'estatenex-find\')">Find Properties →</button></div></div>';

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
    + '<div id="en-discovery"></div><div id="en-top"></div><div id="en-queue"></div><div id="en-portfolio"></div><div id="en-pipeline"></div>'
    + enPanel('Property intelligence — measured', measured, 'counts of stored records')
    + enPanel('Operating workflow', workflow)
    // Collapsed by default: hover (or click, on touch screens) shows the full lifecycle.
    + '<style>.en-reveal{margin:0 0 14px}.en-reveal>.sn-panel{display:none;margin-top:8px}.en-reveal:hover>.sn-panel,.en-reveal.open>.sn-panel{display:block}</style>'
    + '<div class="en-reveal" onclick="this.classList.toggle(\'open\')"><button class="btn-secondary sn-btn-sm" type="button">Acquisition lifecycle ▸</button>'
    + enPanel('Acquisition lifecycle', lifecycle, 'binding steps are gated') + '</div>'
    + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:14px">'
    +   enPanel('Initial screening criteria', screening, 'planning targets — not results')
    +   '<div>' + enPanel('Never automated', humanOnly) + '</div>'
    + '</div>'
    + enPanel('Roadmap', roadmap, 'timelines are estimates')
    + enPanel('Team', teamBody, team.length + ' with access')
    + '</div>';
  // The top-candidates read is the heaviest; start it only after the other panels have rendered.
  Promise.allSettled([enLoadPipeline(), enLoadQueue(), enLoadPortfolio(), enLoadDiscoveryLine()]).then(() => enLoadTop());
}

/* ── FIND PROPERTIES: search, filters and a sortable table ─────────────── */
const EN_SIMPLE_CSS = '<style>'
  + '.en-simple{max-width:1180px}'
  + '.en-bar{display:flex;gap:8px;align-items:center;margin:4px 0 10px}'
  + '.en-bar input[type=search]{flex:1;min-width:220px;height:40px;padding:0 14px;border:1px solid #d0d5dd;border-radius:8px;font-size:15px}'
  + '.en-chips{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:14px}'
  + '.en-chip{position:relative}.en-chip>summary{list-style:none;cursor:pointer;padding:7px 14px;border:1px solid #d0d5dd;border-radius:999px;font-size:13px;background:#fff;user-select:none}'
  + '.en-chip>summary::-webkit-details-marker{display:none}.en-chip.on>summary{border-color:#1570ef;color:#1570ef;background:#eff8ff}'
  + '.en-chip>div{position:absolute;z-index:20;top:40px;left:0;min-width:220px;background:#fff;border:1px solid #eaecf0;border-radius:10px;padding:12px;box-shadow:0 8px 24px rgba(16,24,40,.12)}'
  + '.en-chip label{display:block;font-size:12px;color:#667085;margin:6px 0 4px}.en-chip select{width:100%}'
  + '.en-count{margin-left:auto;font-size:13px;color:#667085}'
  + '.en-badge{display:inline-block;font-size:12px;padding:2px 8px;border-radius:6px;background:#f2f4f7;color:#344054}'
  + '.en-badge.auction{background:#fef3f2;color:#b42318}.en-badge.filed{background:#fffaeb;color:#b54708}.en-badge.sale{background:#ecfdf3;color:#027a48}'
  + '.en-table th.sortable{cursor:pointer;user-select:none;white-space:nowrap}.en-table th.sortable:hover{color:#1570ef}.en-table th.on{color:#1570ef}'
  + '.en-table td{vertical-align:top}.en-table tr.en-row{cursor:pointer}.en-table tr.en-row:hover td{background:#f9fafb}'
  + '.en-days.soon{color:#b42318;font-weight:600}.en-days.past{color:#98a2b3}'
  + '.en-tabs{display:flex;gap:4px;margin:0 0 10px;border-bottom:1px solid #eaecf0}'
  + '.en-tabs a{padding:8px 14px;font-size:13px;color:#475467;text-decoration:none;border-bottom:2px solid transparent;margin-bottom:-1px}'
  + '.en-tabs a.on{color:#1570ef;border-bottom-color:#1570ef;font-weight:600}'
  + '.en-pager{display:flex;gap:10px;align-items:center;justify-content:center;margin:16px 0}'
  + '.en-prop h2{margin:6px 0 2px}.en-sub{color:#667085;font-size:13px}'
  + '.en-keys{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin:14px 0}'
  + '.en-keys div{background:#f9fafb;border-radius:10px;padding:10px 12px}.en-keys span{display:block;font-size:12px;color:#667085}.en-keys b{font-size:17px}'
  + '.en-facts{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,360px));gap:4px 32px;margin:6px 0 14px}'
  + '.en-facts div{display:flex;justify-content:space-between;gap:12px;border-bottom:1px solid #f2f4f7;padding:7px 0;font-size:14px}.en-facts span{color:#667085}'
  + '.en-sec{font-size:15px;font-weight:600;margin:18px 0 6px}.en-todo{font-size:13px;color:#667085}'
  + '.en-status{display:flex;gap:18px;flex-wrap:wrap;margin:12px 0 4px}.en-status span{display:block;font-size:12px;color:#667085;margin-bottom:3px}.en-status b{font-weight:500}'
  + '.en-keys div>span:last-child:not(:first-child){display:block;font-size:11px;color:#98a2b3;margin-top:2px}'
  + '.en-badge.none{background:#f2f4f7;color:#475467}'
  + '</style>';

window._enF = { q: '', max_price: '', min_beds: '', min_baths: '', home_type: '', acquisition: '', county: '', municipality: '', zip: '', sort: 'newest', listed: 'current', page: 1 };
window.enSet = function enSet(k, v) { if (k === 'acquisition') return window.enStage(v); window._enF[k] = v; window._enF.page = 1; pages['estatenex-find'](); };
window.enPage = function enPage(d) { window._enF.page = Math.max(1, window._enF.page + d); pages['estatenex-find'](); };
window.enReset = function enReset() { window._enF = { q: '', max_price: '', min_beds: '', min_baths: '', home_type: '', acquisition: '', county: '', municipality: '', zip: '', sort: 'newest', listed: 'current', page: 1 }; pages['estatenex-find'](); };

const EN_HOME_TYPE = { house: 'House', multi_unit: '2–6 units', townhouse: 'Townhouse', condo: 'Condo' };
// County class code → home type, the same mapping the search filter uses (HOME_TYPES in estatenex.routes.js).
const EN_CLASS_TYPE = { 202: 'house', 203: 'house', 204: 'house', 205: 'house', 206: 'house', 207: 'house', 208: 'house', 209: 'house',
  210: 'house', 234: 'house', 278: 'house', 211: 'multi_unit', 212: 'multi_unit', 295: 'townhouse', 299: 'condo' };
// Cook gives a class code; Lake gives a class description, which is shown as the county wrote it.
const enHomeType = (cls) => { if (cls == null || cls === '') return null; const s = String(cls).trim();
  if (/^\d+$/.test(s)) return EN_HOME_TYPE[EN_CLASS_TYPE[s]] || ('County class ' + s);
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase(); };
// A county record of 0 for a count, an area or a year means "not recorded" (Lake County stores 0 where a value
// was never captured). Shown as unknown, never as zero.
const enPos = (v) => { if (v == null || v === '') return null; const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
const enBaths = (fb, hb) => { const f = enPos(fb); const h = enPos(hb); return f == null && h == null ? null : (f || 0) + 0.5 * (h || 0); };
const enShortDate = (v) => new Date(v).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/Chicago' });
const EN_AUCTION_WORD = { scheduled: 'Auction', postponed: 'Auction postponed', cancelled: 'Auction cancelled', sold: 'Sold at auction', sold_to_plaintiff: 'Sold to lender at auction' };
const EN_MARKET_WORD = { active: 'Listed for sale', pending: 'Sale pending', sold: 'Sold', withdrawn: 'Listing withdrawn', expired: 'Listing expired' };
const EN_REC_WORD = { research_further: 'Research further', contact_seller: 'Contact seller', negotiate_assignment: 'Negotiate assignment',
  acquire_resale: 'Acquire for resale', acquire_renovation: 'Acquire for renovation', acquire_rental: 'Acquire for rental',
  refer_partner: 'Refer to partner', reject: 'Rejected' };
const enTitle = (s) => String(s).toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());
const enWords = (s) => String(s).replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

// Three separate statuses, never merged into one label. Each says "unknown"/"not screened" when nothing is known.
function enForeclosure(p) {
  if (p.auction_id) {
    const w = EN_AUCTION_WORD[p.auction_status];
    if (p.auction_status === 'scheduled' && p.scheduled_for) return ['auction', 'Auction ' + enShortDate(p.scheduled_for)];
    return ['auction', w || 'Sheriff sale listed'];
  }
  const lp = p.fc_lis_pendens_on || p.lis_pendens_signal_on;
  if (lp) return ['filed', 'Lis pendens recorded ' + enShortDate(lp)];
  if (p.fc_filed_on) return ['filed', 'Foreclosure filed ' + enShortDate(p.fc_filed_on)];
  if (p.fc_case_number) return ['filed', 'Foreclosure case ' + p.fc_case_number];
  return ['none', 'No foreclosure record'];
}
function enMarket(p) {
  if (p.listing_id) {
    const w = EN_MARKET_WORD[p.listing_status] || 'Listing status unknown';
    return p.listing_type === 'reo' && p.listing_status === 'active' ? 'Bank-owned, listed' : w;
  }
  return 'Market status unknown';
}
function enQualification(p) {
  if (p.deal_stage) return 'In acquisition: ' + enWords(p.deal_stage);
  if (p.opp_recommendation) return 'Screened: ' + (EN_REC_WORD[p.opp_recommendation] || enWords(p.opp_recommendation)) + (p.opp_score != null ? ' (' + Math.round(Number(p.opp_score)) + '/100)' : '');
  if (p.opp_status) return 'Screening ' + enWords(p.opp_status).toLowerCase();
  return 'Not screened';
}

async function enFindPage() {
  const c = enView(); const f = window._enF;
  c.innerHTML = '<p style="color:#888;padding:20px">Loading properties…</p>';
  const qs = new URLSearchParams(); Object.entries(f).forEach(([k, v]) => { if (v !== '' && v != null) qs.set(k, v); });
  qs.set('page_size', '50');
  const [got, fac] = await Promise.all([apGet('/estatenex/properties?' + qs.toString()), apGet('/estatenex/filters')]);
  if (!got.ok) { c.innerHTML = apErrorCard('Find properties', got, "pages['estatenex-find']()"); return; }
  const res = got.data || {}; const fa = fac.ok ? fac.data : {};
  const sel = (k, opts) => '<select class="sn-select" onchange="enSet(\'' + k + '\', this.value)">'
    + opts.map(([v, l]) => '<option value="' + enEsc(v) + '"' + (String(f[k]) === String(v) ? ' selected' : '') + '>' + enEsc(l) + '</option>').join('') + '</select>';
  const chip = (label, on, body) => '<details class="en-chip' + (on ? ' on' : '') + '"><summary>' + enEsc(label) + ' ▾</summary><div>' + body + '</div></details>';
  const priceLabel = f.max_price ? 'Under ' + enMoney(f.max_price) : 'Price';
  const bedsLabel = (f.min_beds || f.min_baths) ? [f.min_beds ? f.min_beds + '+ bd' : '', f.min_baths ? f.min_baths + '+ ba' : ''].filter(Boolean).join(', ') : 'Beds & baths';
  const typeLabel = f.home_type ? EN_HOME_TYPE[f.home_type] : 'Home type';
  const moreOn = !!f.acquisition;
  const placeOn = !!(f.county || f.municipality || f.zip);
  const placeLabel = f.zip ? 'ZIP ' + f.zip : f.municipality ? enTitle(f.municipality) : f.county ? f.county + ' County' : 'Location';
  const opt = (list, fmt) => (list || []).map(x => [x.v, fmt(x.v) + ' (' + x.n + ')']);
  const chips = '<div class="en-chips">'
    + chip(placeLabel, placeOn, '<label>County</label>' + sel('county', [['', 'Any county']].concat(opt(fa.counties, v => v + ' County')))
      + '<label>City</label>' + sel('municipality', [['', 'Any city']].concat(opt(fa.municipalities, enTitle)))
      + '<label>ZIP code</label>' + sel('zip', [['', 'Any ZIP']].concat(opt(fa.zips, v => v))))
    + chip(priceLabel, !!f.max_price, '<label>Max price</label>' + sel('max_price', [['', 'Any'], ['60000', '$60K'], ['80000', '$80K'], ['100000', '$100K'], ['120000', '$120K'], ['150000', '$150K'], ['200000', '$200K'], ['300000', '$300K']]))
    + chip(bedsLabel, !!(f.min_beds || f.min_baths), '<label>Bedrooms</label>' + sel('min_beds', [['', 'Any'], ['1', '1+'], ['2', '2+'], ['3', '3+'], ['4', '4+']])
      + '<label>Bathrooms</label>' + sel('min_baths', [['', 'Any'], ['1', '1+'], ['1.5', '1.5+'], ['2', '2+'], ['3', '3+']]))
    + chip(typeLabel, !!f.home_type, '<label>Home type</label>' + sel('home_type', [['', 'Any']].concat(Object.entries(EN_HOME_TYPE))))
    + chip('More', moreOn, '<label>Stage</label>' + sel('acquisition', [['', 'Any'], ['early', 'Early stage (filings)'], ['auction', 'Sheriff auction'], ['listing', 'For sale / bank-owned']]))
    + (f.q || f.max_price || f.min_beds || f.min_baths || f.home_type || moreOn || placeOn ? '<a href="javascript:void(0)" onclick="enReset()" class="en-sub">Clear filters</a>' : '')
    + '<span class="en-count">' + Number(res.total || 0).toLocaleString() + ' propert' + (res.total === 1 ? 'y' : 'ies') + '</span>'
    + sel('sort', [['newest', 'Newest discovery'], ['auction', 'Upcoming auction'], ['opening_bid', 'Lowest opening bid'], ['address', 'Address']])
    + '</div>';
  const now = Date.now();
  const days = (p) => {
    if (!p.scheduled_for) return enDash;
    const d = Math.ceil((new Date(p.scheduled_for).getTime() - now) / 86400000);
    if (d < 0) return '<span class="en-days past">passed</span>';
    return '<span class="en-days' + (d <= 14 ? ' soon' : '') + '">' + (d === 0 ? 'today' : d + ' day' + (d === 1 ? '' : 's')) + '</span>';
  };
  const th = (label, key) => key
    ? '<th class="sortable' + (f.sort === key ? ' on' : '') + '" onclick="enSet(\'sort\', \'' + key + '\')" title="Sort">' + enEsc(label) + (f.sort === key ? ' ▾' : '') + '</th>'
    : '<th>' + enEsc(label) + '</th>';
  const rows = (res.items || []).map(p => {
    const [cls, label] = enForeclosure(p);
    const city = [p.municipality, p.county ? p.county + ' County' : null].filter(Boolean).join(', ');
    return '<tr class="en-row" onclick="enShowProperty(' + Number(p.id) + ')">'
      + '<td><span class="sn-strong">' + enEsc(p.normalized_address || p.parcel_id_display || ('Property #' + p.id)) + '</span><span class="sn-sub2">' + enEsc(city) + '</span></td>'
      + '<td><span class="en-badge ' + cls + '">' + enEsc(label) + '</span></td>'
      + '<td class="nowrap">' + (p.first_seen ? enShortDate(p.first_seen) : enDash) + '</td>'
      + '<td class="nowrap">' + (p.scheduled_for ? enShortDate(p.scheduled_for) : enDash) + '</td>'
      + '<td class="nowrap">' + days(p) + '</td>'
      + '<td>' + (p.plaintiff ? enEsc(p.plaintiff) : enDash) + '</td>'
      + '<td class="num nowrap">' + (p.opening_bid != null ? enMoney(p.opening_bid) : '<span class="sn-fine">not published</span>') + '</td>'
      + '<td class="num nowrap">' + (p.est_value != null ? enMoney(p.est_value) : '<span class="sn-fine">not valued</span>') + '</td>'
      + '<td>' + enEsc(enMarket(p)) + '</td>'
      + '<td>' + enEsc(enQualification(p)) + '</td></tr>';
  }).join('');
  const tab = (v, label) => '<a href="javascript:void(0)" class="' + ((f.acquisition || '') === v ? 'on' : '') + '" onclick="enStage(\'' + v + '\')">' + enEsc(label) + '</a>';
  const pagesN = Math.max(1, Math.ceil((res.total || 0) / (res.page_size || 50)));
  c.innerHTML = '<div class="sn en-simple">' + EN_SIMPLE_CSS
    + '<div class="en-bar"><input type="search" placeholder="Address, city, ZIP or PIN" value="' + enEsc(f.q) + '" onkeydown="if(event.key===\'Enter\'){enSet(\'q\', this.value)}">'
    + '<button class="btn-primary" onclick="enSet(\'q\', this.previousElementSibling.value)">Search</button></div>'
    + chips
    + '<div class="en-tabs">' + tab('', 'All') + tab('early', 'Early stage (filings)') + tab('auction', 'Sheriff auctions') + tab('listing', 'Listings') + '</div>'
    + (rows ? '<div class="sn-table-wrap"><table class="sn-table en-table"><thead><tr>'
        + th('Property', 'address') + th('Foreclosure stage') + th('Discovered', 'newest') + th('Auction date', 'auction') + th('Days left', 'auction')
        + th('Plaintiff') + th('Opening bid', 'opening_bid') + th('Est. value') + th('Market') + th('Qualification')
        + '</tr></thead><tbody>' + rows + '</tbody></table></div>'
      + (pagesN > 1 ? '<div class="en-pager"><button class="btn-secondary sn-btn-sm" onclick="enPage(-1)"' + (f.page <= 1 ? ' disabled' : '') + '>‹ Prev</button><span class="en-sub">Page ' + f.page + ' of ' + pagesN + '</span><button class="btn-secondary sn-btn-sm" onclick="enPage(1)"' + (f.page >= pagesN ? ' disabled' : '') + '>Next ›</button></div>' : '')
      : '<p class="sn-empty">No properties match these filters. <a href="javascript:void(0)" onclick="enReset()">Clear filters</a></p>')
    + '<p class="sn-fine">Figures are what a source published: an opening bid is where bidding starts, not a price; an estimated value appears only once a valuation is prepared. Blank means unknown, never zero.</p>'
    + '</div>';
}
// Early-stage filings are newest-first; sheriff auctions are soonest-sale-first.
window.enStage = function enStage(v) {
  window._enF.acquisition = v; window._enF.page = 1;
  window._enF.sort = v === 'auction' ? 'auction' : 'newest';
  pages['estatenex-find']();
};

/* ── ONE PROPERTY: what you need to decide, nothing more ──────────────── */
window.enShowProperty = async function enShowProperty(id) {
  const c = enView();
  const tok = window._enActiveView;
  c.innerHTML = '<p style="color:#888;padding:20px">Loading property…</p>';
  window.scrollTo(0, 0);
  const pid = Number(id);
  const [got, rd] = await Promise.all([apGet('/estatenex/properties/' + pid), apGet('/estatenex/properties/' + pid + '/readiness')]);
  if (!enIsCurrent(tok)) return;
  if (!got.ok) { c.innerHTML = apErrorCard('Property', got, 'enShowProperty(' + pid + ')'); return; }
  const d = got.data; const p = d.property; const r = rd.ok ? rd.data : null;
  const fact = (field) => { const x = (d.facts || []).find(f => f.field === field); return x ? (x.value_numeric != null ? Number(x.value_numeric) : x.value_text) : null; };
  const a = (d.auctions || [])[0] || null; const l = (d.listings || [])[0] || null;
  const row = { auction_id: a && a.id, auction_status: a && a.auction_status, scheduled_for: a && a.scheduled_for, listing_id: l && l.id,
    listing_status: l && l.listing_status, listing_type: l && l.listing_type };
  const fcase = r && r.ownership && r.ownership.auction ? r.ownership.auction : null;
  const [stCls, stLabel] = enForeclosure(row);
  const beds = enPos(fact('bedrooms')); const baths = enBaths(fact('full_baths'), fact('half_baths'));
  const sqft = enPos(fact('living_sqft')); const built = enPos(fact('year_built')); const lot = enPos(fact('lot_sqft'));
  const unknown = '<span class="en-sub">Unknown</span>';
  const key = (label, v, note) => '<div><span>' + enEsc(label) + '</span><b>' + v + '</b>' + (note ? '<span>' + enEsc(note) + '</span>' : '') + '</div>';
  const kv = (label, v) => '<div><span>' + enEsc(label) + '</span><b>' + (v == null || v === '' ? unknown : v) + '</b></div>';

  // Price, value and max offer: what the sources published, then what the existing engines computed (labelled preliminary).
  const price = l && l.asking_price != null ? [enMoney(l.asking_price), 'Asking price'] : a && a.opening_bid != null ? [enMoney(a.opening_bid), 'Opening bid'] : [unknown, 'Price'];
  const val = (d.valuations || [])[0] || null;
  const arv = r && r.valuation && r.valuation.after_repair && r.valuation.after_repair.scenarios;
  const value = val ? [enMoney(val.amount), (val.verified ? 'Verified ' : 'Preliminary ') + enWords(val.valuation_type || 'valuation').toLowerCase()]
    : arv && arv.conservative != null ? [enMoney(arv.conservative) + '–' + enMoney(arv.optimistic), 'Preliminary, from comparable sales'] : [unknown, 'Not valued yet'];
  const A = r && r.strategies && r.strategies.A;
  const maoCents = A ? (A.policy_max_offer_cents != null ? A.policy_max_offer_cents : A.max_offer_cents) : null; // the lower of base and downside: what the policy actually allows
  // Two different ceilings, never confused: a SCREENING ceiling (no inspection) and a CONDITION-ADJUSTED one, which exists
  // only when the valuation is reviewed and the renovation scope is complete from an inspection with quotes.
  const reno = r && r.renovation;
  const conditionAdjusted = !!(reno && reno.basis === 'inspected' && reno.status === 'complete' && r.valuation && r.valuation.after_repair && r.valuation.after_repair.status === 'reviewed');
  const mao = A && maoCents != null && A.viable !== false
    ? [enMoney(Math.round(maoCents / 100)), conditionAdjusted ? 'Condition-adjusted: inspected scope, reviewed value' : 'Screening only, not condition-adjusted (no inspection)']
    : [unknown, A && A.viable === false ? 'No viable price at policy rules' : 'Needs a valuation'];
  const adj = conditionAdjusted ? null : [unknown, 'Needs an inspection with quotes and a reviewed value'];

  // Discovery and sources.
  const recs = d.records || [];
  const firstSeen = recs.map(x => x.first_seen_at).filter(Boolean).sort()[0] || null;
  const sources = recs.map(x => '<div><span>' + enEsc(x.source_name) + '</span><b>' + (x.first_seen_at ? 'found ' + enShortDate(x.first_seen_at) : '') + (x.last_seen_at ? ' · seen ' + enShortDate(x.last_seen_at) : '')
    + (x.removed_at_source_at ? ' · <span class="en-sub">no longer listed</span>' : '') + (x.source_url ? ' · ' + enLink(x.source_url, 'original ↗') : '') + '</b></div>').join('');

  // Ownership, mortgages and liens: as recorded or as filed, never as verified unless a person verified them.
  const owners = (d.ownership || []).map(o => kv(o.role === 'recorded_owner' ? 'Recorded owner' : enWords(o.role || 'owner'),
    enEsc(o.owner_name) + (o.verification_status === 'verified' ? '' : ' <span class="en-sub">(' + enEsc(enWords(o.verification_status || 'unverified')).toLowerCase() + ')</span>'))).join('');
  const liens = (d.liens || []).map(x => kv(enWords(x.lien_type || 'lien') + (x.recorded_on ? ' · ' + enShortDate(x.recorded_on) : ''),
    (x.recorded_amount != null ? enMoney(x.recorded_amount) + ' <span class="en-sub">recorded amount, not a balance</span>' : unknown)
    + (x.holder_name ? ' <span class="en-sub">· ' + enEsc(x.holder_name) + '</span>' : ''))).join('');
  const sales = (d.sales_history || []).map(x => kv(x.sale_date ? enShortDate(x.sale_date) : 'Date unknown', enMoney(x.price) + ' <span class="en-sub">' + enEsc(x.source_name) + '</span>')).join('');

  // Research status: the readiness decision and the open blockers, plus the to-do list.
  const READY = { research_required: 'Research required', defer: 'Deferred', research_further: 'Research further', contact_seller: 'Ready for review' };
  const blockers = r && Array.isArray(r.blockers) ? r.blockers : [];
  const open = (d.research_tasks || []).filter(t => t.status !== 'done' && t.status !== 'cancelled');
  const tasks = open.map(t => '<div style="display:flex;justify-content:space-between;gap:8px;padding:6px 0;border-bottom:1px solid #f2f4f7"><span>' + enEsc(t.title) + (t.assigned_name ? ' <span class="en-sub">· ' + enEsc(t.assigned_name) + '</span>' : '') + '</span>'
    + '<button class="btn-secondary sn-btn-xs" onclick="enTask(' + Number(t.id) + ',\'done\',' + pid + ')">Done</button></div>').join('');

  const comps = (d.comparable_sales || []).filter(x => x.included !== false).slice(0, 6);
  const compTable = comps.length ? '<table class="sn-table"><thead><tr><th>Sold</th><th>Address</th><th>Price</th><th>Sq ft</th><th>Distance</th></tr></thead><tbody>'
    + comps.map(x => '<tr><td>' + enDate(x.sale_date) + '</td><td>' + enEsc(x.comp_address || '—') + '</td><td class="num">' + enMoney(x.transaction_price) + '</td><td class="num">' + (enPos(x.living_sqft) ? Number(x.living_sqft).toLocaleString() : enDash) + '</td><td class="num">' + (x.distance_miles != null ? Number(x.distance_miles).toFixed(2) + ' mi' : enDash) + '</td></tr>').join('')
    + '</tbody></table>' : '<p class="en-todo">No comparable sales selected yet.</p>';

  c.innerHTML = '<div class="sn en-simple en-prop">' + EN_SIMPLE_CSS
    + '<a href="javascript:void(0)" onclick="pages[\'estatenex-find\']()" class="en-sub">← Back to results</a>'
    + '<h2>' + enEsc(p.normalized_address || ('Property #' + p.id)) + '</h2>'
    + '<div class="en-sub">' + enEsc([p.municipality, p.county ? p.county + ' County' : null, p.state, p.zip].filter(Boolean).join(', ')) + '</div>'
    + '<div class="en-status">'
    + '<div><span>Foreclosure</span><b class="en-badge ' + stCls + '">' + enEsc(stLabel) + '</b></div>'
    + '<div><span>Market</span><b class="en-badge">' + enEsc(enMarket(row)) + '</b></div>'
    + '<div><span>Qualification</span><b class="en-badge">' + enEsc(r && r.decision ? (READY[r.decision] || enWords(r.decision)) : 'Not screened') + '</b></div></div>'
    + '<div class="en-keys">' + key(price[1], price[0]) + key('Est. value', value[0], value[1]) + key(conditionAdjusted ? 'Acquisition ceiling' : 'Screening ceiling', mao[0], mao[1]) + (adj ? key('Condition-adjusted ceiling', adj[0], adj[1]) : '')
    + key('Beds', beds != null ? beds : unknown) + key('Baths', baths != null ? baths : unknown) + key('Sq ft', sqft != null ? sqft.toLocaleString() : unknown) + key('Built', built != null ? built : unknown) + '</div>'
    + '<div class="en-sec">Facts</div><div class="en-facts">'
    + kv('Home type', fact('property_class') != null ? enEsc(enHomeType(fact('property_class'))) : null)
    + kv('Lot size', lot != null ? lot.toLocaleString() + ' sq ft' : null)
    + kv('Parcel (PIN)', p.parcel_id_display ? enEsc(p.parcel_id_display) + (p.identity_status === 'verified' ? '' : ' <span class="en-sub">(unconfirmed)</span>') : null)
    + kv('Lender / plaintiff', a && a.plaintiff ? enEsc(a.plaintiff) : null)
    + kv('Court case', fcase && fcase.case_number ? enEsc(fcase.case_number) : a && a.case_number ? enEsc(a.case_number) : null)
    + kv('Auction date', a && a.scheduled_for ? enWhen(a.scheduled_for) : null)
    + kv('Judgment', a && a.judgment_amount != null ? enMoney(a.judgment_amount) + ' <span class="en-sub">owed at judgment, not a payoff</span>' : null)
    + kv('First discovered', firstSeen ? enShortDate(firstSeen) : null)
    + '</div>'
    + '<div class="en-sec">Ownership, mortgages and liens</div>'
    + (owners || liens ? '<div class="en-facts">' + owners + liens + '</div>' : '<p class="en-todo">No ownership or lien records collected yet.</p>')
    + '<div class="en-sec">Sales history</div>' + (sales ? '<div class="en-facts">' + sales + '</div>' : '<p class="en-todo">No recorded sales collected yet.</p>')
    + '<div class="en-sec">Comparable sales</div>' + compTable
    + '<div class="en-sec">Research status</div>'
    + (blockers.length ? '<p class="en-todo">' + blockers.length + ' item' + (blockers.length === 1 ? '' : 's') + ' to verify before any offer review. See the full research record.</p>' : '')
    + (tasks || '<p class="en-todo">No open to-dos.</p>')
    + '<div style="display:flex;gap:8px;margin-top:8px"><input id="en-task-title" class="sn-input sn-grow" placeholder="Add a to-do, for example: pull the recorded deed">'
    + '<input id="en-task-type" type="hidden" value="confirm_with_source"><button class="btn-secondary sn-btn-sm" onclick="enAddTask(' + pid + ')">Add</button></div>'
    + '<div class="en-sec">Sources</div>' + (sources ? '<div class="en-facts">' + sources + '</div>' : '<p class="en-todo">No source records.</p>')
    + '<p style="margin-top:22px"><a href="javascript:void(0)" class="en-sub" onclick="enShowPropertyFull(' + pid + ')">Full research record: parcel matching, ownership verification, underwriting, compliance and history ›</a></p>'
    + '</div>';
};

/* ── FULL RESEARCH RECORD (administrators): every source, fact and gate ── */
const EN_FIELD_LABEL = { opening_bid: 'Opening auction bid', judgment_amount: 'Foreclosure judgment amount', asking_price: 'Asking price',
  assessed_value: 'Assessed value', estimated_market_value: 'Estimated market value', transaction_price: 'Actual transaction price',
  parcel_id: 'Parcel ID (verified)', parcel_id_candidate: 'Parcel ID (candidate — not verified)', situs_address: 'Situs address (county)', latitude: 'Latitude', longitude: 'Longitude' };
window.enShowPropertyFull = async function enShowPropertyFull(id) {
  const host = enView();
  const tok = window._enActiveView;
  host.innerHTML = '<p style="color:#888;padding:20px">Loading property…</p>';
  host.scrollIntoView({ behavior: 'smooth' });
  const got = await apGet('/estatenex/properties/' + Number(id));
  if (!enIsCurrent(tok)) return;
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
    + '<td>' + (t.task_type.startsWith('milestone_') || t.task_type === 'negotiation_seller_response' ? (t.deal_id ? '<a href="javascript:void(0)" onclick="enShowDeal(' + Number(t.deal_id) + ')">on the deal →</a>' : '') : t.status !== 'done' ? '<button class="btn-secondary sn-btn-xs" onclick="enTask(' + Number(t.id) + ',\'done\',' + Number(p.id) + ')">Mark done</button>' : enEsc(t.outcome_note || '')) + '</td></tr>').join('');
  const missing = (d.missing || []).map(m => '<li><strong>' + enEsc(m.item) + '</strong> — <span class="sn-fine">' + enEsc(m.why) + '</span></li>').join('');
  host.innerHTML = '<div class="sn"><a href="javascript:void(0)" onclick="enShowProperty(' + Number(p.id) + ')">← Back to property</a>'
    + '<div class="sn-head is-record" style="margin-top:18px"><div><h2>' + enEsc(p.normalized_address || ('Property #' + p.id)) + '</h2><p class="sn-sub">Property #' + p.id + ' · updated ' + enWhen(p.updated_at) + '</p></div>'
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
    + '<div id="en-deal-' + Number(p.id) + '"></div>' + '<div id="en-uw-' + Number(p.id) + '"></div>'
    + '<div id="en-acq-' + Number(p.id) + '"></div>' + '<div id="en-360-' + Number(p.id) + '"></div>' + '<div id="en-ready-' + Number(p.id) + '"></div></div>';
  enLoadDealPanel(Number(p.id));
  enLoadUnderwriting(Number(p.id));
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
  const c = enView();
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
  if (r.stale) return;
  enShowProperty(pid);
};
window.enTask = async function enTask(id, status, pid) { const r = await enSend('PUT', '/estatenex/research-tasks/' + id, { status }); if (!r.ok) { alertBox(r.error); return; } if (r.stale) return; enShowProperty(pid); };
window.enMatchOne = async function enMatchOne(pid) {
  const r = await enSend('POST', '/estatenex/parcel-matches', { property_ids: [pid], limit: 1 });
  if (!r.ok) { alertBox(r.error); return; }
  if (r.stale) return;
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
  const c = enView();
  c.innerHTML = '<p style="color:#888;padding:20px">Loading sources…</p>';
  const got = await apGet('/estatenex/sources');
  if (!got.ok) { c.innerHTML = apErrorCard('Source Registry', got, "pages['estatenex-sources']()"); return; }
  const ACC = { authorized: 's-signed', pending_review: 's-new', manual_only: 's-proposal_sent', prohibited: 's-lost', suspended: 's-lost' };
  const rows = (got.data.sources || []).map(s => '<tr>'
    + '<td><span class="sn-strong">' + enEsc(s.name) + '</span><span class="sn-sub2">' + enEsc(s.agency || '') + '</span><span class="sn-sub2">' + enEsc(s.coverage || '') + '</span></td>'
    + '<td class="nowrap">' + enEsc([s.jurisdiction_level, s.county, s.state].filter(Boolean).join(' · ')) + (s.fips ? '<span class="sn-sub2">FIPS ' + enEsc(s.fips) + '</span>' : '') + '</td>'
    + '<td>' + pill(ACC[s.access_status] || 's-new', s.access_status.replace(/_/g, ' ')) + '<span class="sn-sub2">' + enEsc(s.access_method) + (s.collection_enabled ? ' · collection ON' : ' · collection off') + '</span>'
    +   (s.access_reviews && s.access_reviews.length ? '<span class="sn-sub2">reviewed ' + enDate(s.access_reviews[0].reviewed_at) + ' by ' + enEsc(s.access_reviews[0].reviewer || '—') + '</span>' : '<span class="sn-sub2">no access review recorded</span>') + '<div style="margin-top:6px;min-width:190px">' + enSourceControls(s) + '</div></td>'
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
    + '<td>' + pill(p.status === 'approved' || p.status === 'engaged' ? 's-signed' : p.status === 'rejected' ? 's-lost' : 's-new', p.status.replace(/_/g, ' ')) + '</td>'
    + '<td>' + (enIsAdmin() && ['identified', 'under_evaluation'].includes(p.status) ? '<input id="en-pl-type-' + p.id + '" class="sn-input" placeholder="Licence type"><input id="en-pl-num-' + p.id + '" class="sn-input" placeholder="Licence no."><input id="en-pl-src-' + p.id + '" class="sn-input" placeholder="Verified at (e.g. IDFPR lookup URL)"><input id="en-pl-eval-' + p.id + '" class="sn-input" placeholder="Evaluation: experience, references">'
      + '<button class="btn-secondary sn-btn-xs" onclick="enPartnerStatus(' + p.id + ',\'approved\')">Approve partner</button> <button class="btn-secondary sn-btn-xs" onclick="enPartnerStatus(' + p.id + ',\'rejected\')">Reject</button>' : '') + '</td></tr>').join('');
  ph.innerHTML = enPanel('Professional partners', (prow ? '<table class="sn-table"><tbody>' + prow + '</tbody></table>' : '<p class="sn-fine">No partners recorded yet. Nobody is engaged without founder approval.</p>')
    + (enIsAdmin() ? '<div id="en-partner-form"></div>' : ''), 'approval here vets a partner; engaging one on a deal is the founder\'s decision');
  enPartnerForm();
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

/* ── DISCOVERY STATUS (30 Dec 2026): discovery is not enrichment ──────── */
// A run that enriches known parcels is not discovery. This panel says, per source, whether it can find
// NEW opportunities, how it runs, why it does not run on the schedule, and how stale its last live
// observation is. Read-only: nothing here starts a run or enables a source.
const EN_MODE = { scheduled: ['s-signed', 'scheduled'], manual_import: ['s-proposal_sent', 'manual import'], blocked: ['s-lost', 'blocked'], not_running: ['s-new', 'not running'] };
function enDiscoveryPanel(d) {
  const roleRank = { discovery: 0, enrichment: 1, context: 2 };
  const rows = (d.sources || []).slice().sort((a, b) => (roleRank[a.role] - roleRank[b.role]) || a.key.localeCompare(b.key)).map(s => {
    const m = EN_MODE[s.mode] || ['s-new', s.mode];
    const lr = s.last_run;
    return '<tr><td>' + enEsc(s.name || s.key) + '<span class="sn-sub2">' + enEsc(s.key) + '</span></td>'
      + '<td>' + enEsc(s.role) + '</td><td>' + pill(m[0], m[1]) + (s.next_run ? '<span class="sn-sub2">next ' + enWhen(s.next_run) + '</span>' : '') + '</td>'
      + '<td class="nowrap">' + (s.role === 'discovery' ? (s.last_successful_discovery_on ? enEsc(s.last_successful_discovery_on) + '<span class="sn-sub2">' + s.stale_days + ' day(s) ago</span>' : 'never') : enDash) + '</td>'
      + '<td class="num">' + (s.role === 'discovery' ? s.fresh_live_records + ' / ' + s.live_records : enDash) + '</td>'
      + '<td class="sn-fine">' + (lr ? enWhen(lr.started_at) + ' · ' + enEsc(lr.trigger) + ' · ' + enEsc(lr.status) + ' · seen ' + lr.seen + ', new ' + lr.new + ', changed ' + lr.changed + (lr.errors ? ', errors ' + lr.errors : '') : 'no run yet') + '</td>'
      + '<td class="sn-fine" style="max-width:340px">' + enEsc((s.not_scheduled_because || []).join('; ')) + (s.manual_route ? '<br>manual route: ' + enEsc(s.manual_route.import) : '') + '</td></tr>';
  }).join('');
  return enPanel('Discovery status', '<p class="' + (d.discovery_operational ? 'sn-fine' : 'sn-fine is-bad') + '"><strong>' + enEsc(d.headline) + '</strong></p>'
    + '<p class="sn-fine">Schedule: ' + enEsc(d.schedule ? d.schedule.label : '') + (d.next_scheduled_run ? ' · next ' + enWhen(d.next_scheduled_run) : '')
    + ' · discovery sources: ' + d.counts.discovery_scheduled + ' scheduled, ' + d.counts.discovery_manual + ' manual import, ' + d.counts.discovery_blocked + ' blocked · enrichment scheduled: ' + d.counts.enrichment_scheduled + '</p>'
    + enMore('Per-source detail (' + (d.sources || []).length + ')', '<div class="sn-table-wrap"><table class="sn-table"><thead><tr><th>Source</th><th>Role</th><th>How it runs</th><th>Last live observation</th><th>Live: fresh / all</th><th>Last run</th><th>Why not scheduled</th></tr></thead><tbody>' + rows + '</tbody></table></div>'),
    'discovery finds new opportunities; enrichment describes known parcels');
}

// Version check: the page is served no-store, but a tab opened before a deploy keeps running the code it
// loaded. The first Command Center visit in this tab records the deployed commit; a later visit that finds
// another one says so. Nothing is fetched at script load (other products load this file too).
window._enBootCommit = window._enBootCommit || null;
async function enVersionNotice() {
  try {
    const h = await (await fetch('/health', { cache: 'no-store' })).json();
    if (!h || !h.commit) return '';
    if (!window._enBootCommit) { window._enBootCommit = h.commit; return ''; }
    if (h.commit === window._enBootCommit) return '';
    return '<p class="sn-fine is-bad" style="margin:0 0 10px"><strong>A newer version is deployed</strong> (' + enEsc(h.commit.slice(0, 7)) + '; this tab is running '
      + enEsc(window._enBootCommit.slice(0, 7)) + '). <a href="javascript:location.reload()">Reload</a> to use it.</p>';
  } catch (_) { return ''; }
}

// One line on the Command Center: is discovery actually running? Administrators only (the endpoint is
// full-scope); anyone else simply does not see the line.
async function enLoadDiscoveryLine() {
  const host = document.getElementById('en-discovery'); if (!host) return;
  const tok = window._enActiveView;
  const [got, ver] = await Promise.all([apGet('/estatenex/discovery-status'), enVersionNotice()]);
  if (!enIsCurrent(tok)) return;
  if (!got.ok) { host.innerHTML = ver; return; }
  const d = got.data;
  host.innerHTML = ver + '<p class="sn-fine' + (d.discovery_operational ? '' : ' is-bad') + '" style="margin:0 0 10px"><strong>Discovery:</strong> ' + enEsc(d.headline)
    + ' · <a href="javascript:void(0)" onclick="navigate(\'estatenex-runs\')">per-source status →</a></p>';
}
window.enLoadDiscoveryLine = enLoadDiscoveryLine;

/* ── COLLECTION HISTORY ───────────────────────────────────────────────── */
async function enRunsPage() {
  const c = enView();
  c.innerHTML = '<p style="color:#888;padding:20px">Loading collection history…</p>';
  const tok = c._enToken;
  const [got, ds] = await Promise.all([apGet('/estatenex/runs'), apGet('/estatenex/discovery-status')]);
  if (!enIsCurrent(tok)) return;
  if (!got.ok) { c.innerHTML = apErrorCard('Collection History', got, "pages['estatenex-runs']()"); return; }
  const RUN = { succeeded: 's-signed', partial: 's-proposal_sent', failed: 's-lost', running: 's-intake', skipped: 's-new' };
  const rows = (got.data.runs || []).map(r => '<tr><td class="nowrap">' + enWhen(r.started_at) + '<span class="sn-sub2">' + enEsc(r.trigger) + (r.started_by_name ? ' · ' + enEsc(r.started_by_name) : '') + '</span></td>'
    + '<td>' + enEsc(r.source_name) + '</td><td>' + pill(RUN[r.status] || 's-new', r.status) + '</td>'
    + '<td class="num">' + r.records_seen + '</td><td class="num">' + r.records_new + '</td><td class="num">' + r.records_changed + '</td><td class="num">' + r.records_removed + '</td>'
    + '<td class="num">' + r.http_requests + '</td><td class="num">' + (r.error_count ? '<span class="sn-fine is-bad">' + r.error_count + '</span>' : '0') + '</td>'
    + '<td class="sn-fine" style="max-width:360px">' + enEsc(r.error_summary || '') + (Object.keys(r.missing_fields || {}).length ? '<br>missing: ' + enEsc(JSON.stringify(r.missing_fields)) : '') + '</td></tr>').join('');
  c.innerHTML = '<div class="sn"><div class="sn-head"><div><h2>Collection History</h2><p class="sn-sub">Every collection run and import, with what it found, what changed, what is missing and what failed.</p></div></div>'
    + (ds.ok ? enDiscoveryPanel(ds.data) : '')
    + (rows ? '<div class="sn-table-wrap"><table class="sn-table"><thead><tr><th>Started</th><th>Source</th><th>Status</th><th>Seen</th><th>New</th><th>Changed</th><th>Removed</th><th>Requests</th><th>Errors</th><th>Notes</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
      : '<p class="sn-empty">No runs yet.</p>') + '</div>';
}

/* ── IMPORTS ──────────────────────────────────────────────────────────── */
async function enImportPage() {
  const c = enView();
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

/* ══ PRODUCT COMPLETION (14 Dec 2026): source controls (B0), underwriting (B4), deal pipeline (B1) ══════
   Every button calls a server route that re-checks the role, the grant and the database rules; the client
   only shows what the server will accept. Nothing here sends, signs, bids, pays or commits money. */
const enIsAdmin = () => typeof currentUser !== 'undefined' && currentUser && ['admin', 'super_admin'].includes(currentUser.role);
const enIsFounder = () => typeof currentUser !== 'undefined' && currentUser && currentUser.role === 'super_admin';
const enCents = (id) => { const el = document.getElementById(id); if (!el || el.value === '') return null; const n = Number(String(el.value).replace(/[$,\s]/g, '')); return Number.isFinite(n) ? Math.round(n * 100) : NaN; };
const enVal = (id) => { const el = document.getElementById(id); return el ? el.value : ''; };
function enNotice(host, r, okMsg) {
  if (!host) return;
  host.innerHTML = r.ok ? '<p class="sn-fine" style="color:#1a7f37">' + enEsc(okMsg) + '</p>'
    : '<p class="sn-fine is-bad" style="color:#b42318">' + enEsc(r.error) + (r.detail ? ' — ' + enEsc(r.detail) : '') + '</p>';
}

// ── B0. Source administration: record an access review; switch collection on or off (two clicks) ──
function enSourceControls(s) {
  if (!enIsAdmin()) return '<span class="sn-fine">administrators only</span>';
  const k = enEsc(s.key);
  const toggle = s.collection_enabled
    ? '<button class="btn-secondary sn-btn-xs" id="en-col-' + k + '" onclick="enCollection(\'' + k + '\', false)">Turn collection off</button>'
    : '<button class="btn-secondary sn-btn-xs" id="en-col-' + k + '" onclick="enCollection(\'' + k + '\', true)"' + (s.access_status !== 'authorized' ? ' disabled title="needs an authorised access review first"' : '') + '>Turn collection on</button>';
  return toggle + ' <button class="btn-secondary sn-btn-xs" onclick="enReviewForm(\'' + k + '\')">Record access review</button><div id="en-srcmsg-' + k + '"></div>';
}
window.enCollection = async function enCollection(key, enabled) {
  const btn = document.getElementById('en-col-' + key);
  if (btn && !btn.dataset.armed) {   // first click arms; the second click acts — no browser dialog
    btn.dataset.armed = '1'; btn.textContent = enabled ? 'Confirm: turn collection ON' : 'Confirm: turn collection OFF';
    btn.classList.add('btn-primary'); setTimeout(() => { if (btn.dataset.armed) { delete btn.dataset.armed; btn.textContent = enabled ? 'Turn collection on' : 'Turn collection off'; btn.classList.remove('btn-primary'); } }, 8000);
    return;
  }
  const r = await enSend('POST', '/estatenex/sources/' + encodeURIComponent(key) + '/collection', { enabled });
  if (!r.ok) { enNotice(document.getElementById('en-srcmsg-' + key), r); return; }
  if (r.stale) return;
  pages['estatenex-sources']();
};
window.enReviewForm = function enReviewForm(key) {
  const host = document.getElementById('en-srcmsg-' + key); if (!host) return;
  host.innerHTML = '<div class="sn-panel" style="margin-top:8px;min-width:320px"><div class="sn-panel-body">'
    + '<label class="sn-fine">Decision</label><select id="en-rv-dec-' + key + '" class="sn-select"><option value="pending_review">pending review</option><option value="authorized">authorized</option><option value="manual_only">manual only</option><option value="prohibited">prohibited</option><option value="suspended">suspended</option></select>'
    + '<label class="sn-fine">Basis (who said what, where — at least 20 characters)</label><textarea id="en-rv-basis-' + key + '" class="sn-input" rows="3" style="width:100%"></textarea>'
    + '<label class="sn-fine">Evidence URL (the terms)</label><input id="en-rv-url-' + key + '" class="sn-input" style="width:100%">'
    + '<label class="sn-fine">Permitted usage</label><input id="en-rv-use-' + key + '" class="sn-input" style="width:100%">'
    + '<p class="sn-fine">Anything but "authorized" switches collection off. Public availability is not permission.</p>'
    + '<button class="btn-primary sn-btn-xs" onclick="enSaveReview(\'' + key + '\')">Save review</button> <span id="en-rv-msg-' + key + '"></span></div></div>';
};
window.enSaveReview = async function enSaveReview(key) {
  const body = { decision: enVal('en-rv-dec-' + key), basis: enVal('en-rv-basis-' + key), evidence_url: enVal('en-rv-url-' + key) || undefined, permitted_usage: enVal('en-rv-use-' + key) || undefined };
  const r = await enSend('POST', '/estatenex/sources/' + encodeURIComponent(key) + '/access-review', body);
  if (!r.ok) { enNotice(document.getElementById('en-rv-msg-' + key), r); return; }
  if (r.stale) return;
  pages['estatenex-sources']();
};

// ── B4. Underwriting on the property record ──
const EN_TIER = { cosmetic: 'Cosmetic $10–20K', light: 'Light $20–35K', medium: 'Medium $35–50K', heavy: 'Heavy $50K+ (enter amount)' };
async function enLoadUnderwriting(id) {
  const host = document.getElementById('en-uw-' + id); if (!host) return;
  const [saved, ready] = await Promise.all([apGet('/estatenex/properties/' + id + '/underwriting'), apGet('/estatenex/properties/' + id + '/readiness')]);
  if (!saved.ok) { host.innerHTML = apErrorCard('Underwriting', saved, 'enLoadUnderwriting(' + id + ')'); return; }
  const last = saved.data.latest; const prev = last ? last.inputs : null;
  const rd = ready.ok ? ready.data : null;
  const sc = rd && rd.valuation && rd.valuation.after_repair && rd.valuation.after_repair.scenarios;
  const auction = rd && rd.ownership && rd.ownership.auction;
  const listing = rd && rd.listing;
  const dflt = {
    c: prev && prev.arv ? (prev.arv.conservative_cents ?? '') : sc ? sc.conservative * 100 : '',
    b: prev && prev.arv ? (prev.arv.base_cents ?? '') : sc ? sc.base * 100 : '',
    o: prev && prev.arv ? (prev.arv.optimistic_cents ?? '') : sc ? sc.optimistic * 100 : '',
    verified: prev && prev.arv ? prev.arv.basis === 'verified' : !!(rd && rd.valuation.after_repair.status === 'reviewed'),
    tier: prev && prev.renovation ? (prev.renovation.tier || '') : 'light', reno: prev && prev.renovation && prev.renovation.cents != null && !prev.renovation.tier ? prev.renovation.cents : '',
    quote: prev && prev.renovation ? prev.renovation.basis === 'contractor_quote' : false,
    acq: prev ? (prev.acquisition || 'listed') : auction && ['scheduled', 'postponed'].includes(auction.status) && !listing ? 'judicial' : 'listed',
    price: prev && prev.price ? prev.price.cents : listing && listing.asking_price_cents != null ? listing.asking_price_cents : auction && auction.opening_bid_cents != null ? auction.opening_bid_cents : '',
    pbasis: prev && prev.price ? prev.price.basis : listing && listing.asking_price_cents != null ? 'asking' : 'opening_bid',
    fin: prev && prev.financing ? 'assumed' : '',
    cap: prev && prev.capital && prev.capital.available_cents != null ? prev.capital.available_cents : '', res: prev && prev.capital && prev.capital.protected_reserve_cents != null ? prev.capital.protected_reserve_cents : '',
    capok: prev && prev.capital ? prev.capital.confirmed === true : false, months: prev && prev.holding_months ? prev.holding_months : 4,
  };
  const d$ = (c) => c === '' || c == null ? '' : String(Math.round(Number(c) / 100));
  const f = (label, html) => '<div><label class="sn-fine">' + label + '</label><br>' + html + '</div>';
  const inp = (key, v, ph) => '<input id="en-uw-' + key + '-' + id + '" class="sn-input" style="width:120px" value="' + enEsc(v) + '" placeholder="' + enEsc(ph || '') + '">';
  const form = '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px">'
    + f('Resale — conservative ($)', inp('c', d$(dflt.c))) + f('Resale — base ($)', inp('b', d$(dflt.b))) + f('Resale — optimistic ($)', inp('o', d$(dflt.o)))
    + f('Resale basis', '<label><input type="checkbox" id="en-uw-ver-' + id + '"' + (dflt.verified ? ' checked' : '') + '> reviewed comparables</label>')
    + f('Renovation tier', '<select id="en-uw-tier-' + id + '" class="sn-select"><option value="">amount below</option>' + Object.entries(EN_TIER).map(([k, l]) => '<option value="' + k + '"' + (dflt.tier === k ? ' selected' : '') + '>' + l + '</option>').join('') + '</select>')
    + f('Renovation amount ($)', inp('reno', d$(dflt.reno), 'optional'))
    + f('Renovation basis', '<label><input type="checkbox" id="en-uw-quote-' + id + '"' + (dflt.quote ? ' checked' : '') + '> contractor quote</label>')
    + f('Acquisition route', '<select id="en-uw-acq-' + id + '" class="sn-select"><option value="listed"' + (dflt.acq === 'listed' ? ' selected' : '') + '>listed / negotiated</option><option value="judicial"' + (dflt.acq === 'judicial' ? ' selected' : '') + '>sheriff / judicial sale</option></select>')
    + f('Price basis ($)', inp('price', d$(dflt.price), 'optional'))
    + f('Price is', '<select id="en-uw-pb-' + id + '" class="sn-select">' + ['asking', 'opening_bid', 'negotiated', 'proposed'].map(b => '<option value="' + b + '"' + (dflt.pbasis === b ? ' selected' : '') + '>' + b.replace('_', ' ') + '</option>').join('') + '</select>')
    + f('Financing', '<select id="en-uw-fin-' + id + '" class="sn-select"><option value="">cash</option><option value="assumed"' + (dflt.fin ? ' selected' : '') + '>assumed terms (no quote)</option></select>')
    + f('Holding months', inp('months', dflt.months))
    + f('Capital available ($)', inp('cap', d$(dflt.cap))) + f('Protected reserve ($)', inp('res', d$(dflt.res)))
    + f('Capital', '<label><input type="checkbox" id="en-uw-capok-' + id + '"' + (dflt.capok ? ' checked' : '') + '> confirmed by founder</label>')
    + '</div><div class="sn-toolbar" style="margin-top:10px"><button class="btn-secondary sn-btn-sm" onclick="enUnderwrite(' + id + ', false)">Preview</button>'
    + (enIsAdmin() ? ' <button class="btn-primary sn-btn-sm" onclick="enUnderwrite(' + id + ', true)">Save underwriting</button>' : '') + '</div>'
    + '<div id="en-uw-out-' + id + '">' + (last ? enUnderwritingView(last.result, 'Saved ' + enWhen(last.created_at) + ' · #' + last.id) : '<p class="sn-fine">No underwriting saved for this property.</p>') + '</div>';
  host.innerHTML = enPanel('Underwriting', form, 'policy: profit ≥ $30K · downside ≥ $10K · return ≥ 25% · contingency 15%');
}
window.enLoadUnderwriting = enLoadUnderwriting;
function enUnderwritingInputs(id) {
  const n = (k) => enCents('en-uw-' + k + '-' + id);
  const tier = enVal('en-uw-tier-' + id);
  const inputs = { arv: { conservative_cents: n('c'), base_cents: n('b'), optimistic_cents: n('o'), basis: document.getElementById('en-uw-ver-' + id).checked ? 'verified' : 'preliminary' },
    renovation: { basis: document.getElementById('en-uw-quote-' + id).checked ? 'contractor_quote' : 'estimate' },
    acquisition: enVal('en-uw-acq-' + id), holding_months: Number(enVal('en-uw-months-' + id)) || 4,
    capital: { available_cents: n('cap'), protected_reserve_cents: n('res'), confirmed: document.getElementById('en-uw-capok-' + id).checked } };
  if (tier) inputs.renovation.tier = tier;
  if (n('reno') != null) inputs.renovation.cents = n('reno');
  if (enVal('en-uw-fin-' + id) === 'assumed') inputs.financing = 'assumed';
  if (n('price') != null) inputs.price = { cents: n('price'), basis: enVal('en-uw-pb-' + id) };
  for (const k of ['conservative_cents', 'base_cents', 'optimistic_cents']) if (inputs.arv[k] == null) delete inputs.arv[k];
  for (const k of ['available_cents', 'protected_reserve_cents']) if (inputs.capital[k] == null) delete inputs.capital[k];
  return inputs;
}
window.enUnderwrite = async function enUnderwrite(id, save) {
  const out = document.getElementById('en-uw-out-' + id);
  const inputs = enUnderwritingInputs(id);
  const r = save ? await enSend('POST', '/estatenex/properties/' + id + '/underwriting', { inputs }) : await enSend('POST', '/estatenex/underwriting/preview', { inputs });
  if (!r.ok) { enNotice(out, r); return; }
  out.innerHTML = enUnderwritingView(r.data, save ? 'Saved · #' + r.data.id : 'Preview — not saved');
};
function enUnderwritingView(u, label) {
  const st = { blocked: 's-lost', preliminary: 's-proposal_sent', approvable: 's-signed' }[u.status] || 's-new';
  let h = '<p style="margin-top:12px">' + pill(st, u.status) + ' <span class="sn-fine">' + enEsc(label) + '</span></p>';
  if (u.missing && u.missing.length) h += '<p class="sn-fine is-bad">Missing: ' + enEsc(u.missing.join(', ')) + '</p>';
  if (u.status === 'blocked') return h;
  const C = u.ceilings;
  h += '<div class="sn-stats">'
    + '<div class="sn-stat"><div class="sn-stat-v">' + enUsd(C.recommended_ceiling_cents) + '</div><div class="sn-stat-l">Recommended ceiling</div><div class="sn-stat-h">' + enEsc(C.ceiling_limited_by) + '</div></div>'
    + '<div class="sn-stat"><div class="sn-stat-v">' + enUsd(C.max_profitable_offer_cents) + '</div><div class="sn-stat-l">Max profitable offer</div><div class="sn-stat-h">' + enEsc(C.max_profitable_offer_basis) + ', conservative resale</div></div>'
    + '<div class="sn-stat"><div class="sn-stat-v">' + enUsd(C.capital_affordable_offer_cents) + '</div><div class="sn-stat-l">Capital-affordable offer</div><div class="sn-stat-h">after protected reserve</div></div>'
    + '<div class="sn-stat"><div class="sn-stat-v">' + enUsd(C.max_offer_at_20pct_contingency_cents) + '</div><div class="sn-stat-l">At 20% contingency</div></div></div>';
  if (u.at_ceiling) {
    const a = u.at_ceiling;
    h += '<table class="sn-table"><tbody><tr><td>At the ceiling — projected profit</td><td class="num">' + enUsd(a.profit_cents) + '</td></tr>'
      + '<tr><td>Combined downside profit (' + enEsc(u.assumptions.downside_case) + ')</td><td class="num">' + enUsd(a.downside_profit_cents) + '</td></tr>'
      + '<tr><td>Cash invested · return on invested cash</td><td class="num">' + enUsd(a.invested_cents) + ' · ' + (a.roic_bps == null ? '—' : (a.roic_bps / 100).toFixed(1) + '%') + '</td></tr>'
      + '<tr><td>Total project cost (incl. selling)</td><td class="num">' + enUsd(a.total_cost_cents) + '</td></tr></tbody></table>';
  }
  if (u.cases && u.cases.conservative) {
    h += '<table class="sn-table"><thead><tr><th>At the price basis ' + enUsd(u.price_check.price_cents) + '</th><th>Conservative</th><th>Base</th><th>Optimistic</th></tr></thead><tbody>'
      + [['Profit', 'profit_cents'], ['Downside profit', 'downside_profit_cents'], ['Cash invested', 'invested_cents']].map(([l, k]) => '<tr><td>' + l + '</td>' + ['conservative', 'base', 'optimistic'].map(c => '<td class="num">' + enUsd(u.cases[c][k]) + '</td>').join('') + '</tr>').join('')
      + '<tr><td>Return</td>' + ['conservative', 'base', 'optimistic'].map(c => '<td class="num">' + (u.cases[c].roic_bps == null ? '—' : (u.cases[c].roic_bps / 100).toFixed(1) + '%') + '</td>').join('') + '</tr>'
      + '<tr><td>Meets policy</td>' + ['conservative', 'base', 'optimistic'].map(c => '<td>' + pill(u.cases[c].passes_policy ? 's-signed' : 's-lost', u.cases[c].passes_policy ? 'yes' : 'no') + '</td>').join('') + '</tr></tbody></table>';
  }
  if (u.findings && u.findings.length) h += '<ul class="sn-list">' + u.findings.map(x => '<li><strong>' + enEsc(x) + '</strong></li>').join('') + '</ul>';
  if (u.notes && u.notes.length) h += '<p class="sn-fine">' + enEsc(u.notes.join(' · ')) + '</p>';
  return h;
}

// ── B1. Deal pipeline ──
const EN_STAGE_CLS = (s) => ['closed'].includes(s) ? 's-signed' : ['rejected', 'declined', 'expired', 'cancelled', 'withdrawn', 'archived'].includes(s) ? 's-lost' : ['outreach_approved', 'offer_approved', 'closing_approved'].includes(s) ? 's-proposal_sent' : 's-intake';
async function enLoadDealPanel(pid) {
  const host = document.getElementById('en-deal-' + pid); if (!host) return;
  const got = await apGet('/estatenex/deals');
  if (!got.ok) { host.innerHTML = apErrorCard('Deal', got, 'enLoadDealPanel(' + pid + ')'); return; }
  const mine = got.data.deals.filter(d => Number(d.property_id) === Number(pid));
  const list = mine.map(d => '<p>' + pill(EN_STAGE_CLS(d.stage), d.stage.replace(/_/g, ' ')) + ' <a href="javascript:void(0)" onclick="enShowDeal(' + Number(d.id) + ')">Deal #' + Number(d.id) + ' · ' + enEsc(d.strategy.replace(/_/g, ' ')) + ' →</a></p>').join('');
  const open = mine.some(d => !['closed', 'archived', 'rejected', 'declined', 'expired', 'cancelled', 'withdrawn', 'postponed'].includes(d.stage));
  const create = enIsAdmin() && !open ? '<div class="sn-toolbar"><select id="en-newdeal-' + pid + '" class="sn-select">' + ['fix_and_flip', 'direct_resale', 'wholesale', 'rental', 'brrrr', 'joint_venture'].map(s => '<option value="' + s + '">' + s.replace(/_/g, ' ') + '</option>').join('')
    + '</select><button class="btn-primary sn-btn-sm" onclick="enCreateDeal(' + pid + ')">Open a deal</button><span id="en-newdeal-msg-' + pid + '"></span></div>' : '';
  host.innerHTML = enPanel('Deal', (list || '<p class="sn-fine">No deal for this property.</p>') + create, 'acquisition lifecycle');
}
window.enLoadDealPanel = enLoadDealPanel;
window.enCreateDeal = async function enCreateDeal(pid) {
  const r = await enSend('POST', '/estatenex/deals', { property_id: pid, strategy: enVal('en-newdeal-' + pid) });
  if (!r.ok) { enNotice(document.getElementById('en-newdeal-msg-' + pid), r); return; }
  if (r.stale) return;
  enShowDeal(r.data.id);
};

async function enLoadPipeline() {
  const host = document.getElementById('en-pipeline'); if (!host) return;
  const got = await apGet('/estatenex/deals');
  if (!got.ok) { host.innerHTML = apErrorCard('Deal pipeline', got, 'enLoadPipeline()'); return; }
  const rows = got.data.deals.map(d => '<tr><td><a href="javascript:void(0)" onclick="enShowDeal(' + Number(d.id) + ')">#' + Number(d.id) + '</a></td><td>' + enEsc(d.normalized_address) + '<span class="sn-sub2">' + enEsc(d.county) + '</span></td>'
    + '<td>' + enEsc(d.strategy.replace(/_/g, ' ')) + '</td><td>' + pill(EN_STAGE_CLS(d.stage), d.stage.replace(/_/g, ' ')) + '<span class="sn-sub2">since ' + enDate(d.stage_changed_at) + '</span></td>'
    + '<td class="num">' + (d.offer_cents ? enUsd(Number(d.offer_cents)) : enDash) + '</td><td class="num">' + (d.approvals_waiting || 0) + '</td><td class="num">' + (d.open_milestones || 0) + '</td></tr>').join('');
  host.innerHTML = enPanel('Deal pipeline', rows ? '<div class="sn-table-wrap"><table class="sn-table"><thead><tr><th>Deal</th><th>Property</th><th>Strategy</th><th>Stage</th><th>Our offer</th><th>Approvals waiting</th><th>Open milestones</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
    : '<p class="sn-fine">No deals yet. Open one from a property record (Find Properties → property → full record → Deal).</p>', got.data.deals.length + ' deal(s)');
}
window.enLoadPipeline = enLoadPipeline;

window.enShowDeal = async function enShowDeal(id) {
  const c = enView();
  const tok = window._enActiveView;
  c.innerHTML = '<p style="color:#888;padding:20px">Loading deal…</p>';
  const got = await apGet('/estatenex/deals/' + Number(id));
  if (!enIsCurrent(tok)) return;
  if (!got.ok) { c.innerHTML = apErrorCard('Deal', got, 'enShowDeal(' + Number(id) + ')'); return; }
  const g = got.data; const d = g.deal; const pid = Number(d.property_id);
  const docs = await apGet('/estatenex/properties/' + pid + '/documents');
  if (!enIsCurrent(tok)) return;
  const docList = docs.ok ? (docs.data.documents || docs.data || []) : [];
  const admin = enIsAdmin(); const founder = enIsFounder();
  const offer = d.terms && d.terms.offer;
  const uw = g.underwriting; const ceiling = uw && uw.result && uw.result.ceilings ? uw.result.ceilings.recommended_ceiling_cents : null;

  const head = '<a href="javascript:void(0)" onclick="navigate(\'estatenex-command\')">← Command Center</a> · <a href="javascript:void(0)" onclick="enShowPropertyFull(' + pid + ')">Property record</a>'
    + '<div class="sn-head is-record" style="margin-top:14px"><div><h2>Deal #' + Number(d.id) + ' — ' + enEsc(d.normalized_address) + '</h2><p class="sn-sub">' + pill(EN_STAGE_CLS(d.stage), d.stage.replace(/_/g, ' '))
    + ' · ' + enEsc(d.strategy.replace(/_/g, ' ')) + ' · version ' + Number(d.version) + ' · ' + enEsc(d.jurisdiction) + ' · acquiring entity: ' + (d.entity_name ? enEsc(d.entity_name) + ' (' + enEsc(d.entity_status) + ')' : 'not set') + '</p></div></div>';

  const terminal = g.next.filter(n => n.kind === 'terminal');
  const moves = g.next.filter(n => n.kind === 'normal').map(n => {
    const blocked = n.unmet && n.unmet.length;
    return '<tr><td>' + pill(n.kind === 'terminal' ? 's-lost' : 's-intake', n.to.replace(/_/g, ' ')) + (n.needs_approval ? ' <span class="sn-fine">needs founder approval</span>' : '') + '</td>'
      + '<td class="sn-fine">' + (blocked ? enEsc(n.unmet.join('; ')) : 'ready') + '</td>'
      + '<td>' + (admin ? '<button class="btn-' + (n.kind === 'terminal' ? 'secondary' : 'primary') + ' sn-btn-xs"' + (blocked ? ' disabled' : '') + ' onclick="enMoveDeal(' + Number(d.id) + ',\'' + enEsc(n.to) + '\',' + (n.needs_reason ? 'true' : 'false') + ')">Move</button>' : '') + '</td></tr>';
  }).join('');
  const movePanel = enPanel('Next step', (moves ? '<table class="sn-table"><tbody>' + moves + '</tbody></table>' : '<p class="sn-fine">No forward step from here.</p>')
    + (admin && terminal.length ? '<div class="sn-toolbar" style="margin-top:8px"><select id="en-deal-term" class="sn-select">' + terminal.map(n => '<option value="' + enEsc(n.to) + '">' + enEsc(n.to.replace(/_/g, ' ')) + '</option>').join('') + '</select>'
      + '<input id="en-deal-reason" class="sn-input sn-grow" placeholder="Reason (required)"><button class="btn-secondary sn-btn-xs" onclick="enMoveDeal(' + Number(d.id) + ', document.getElementById(\'en-deal-term\').value, true)">Close the deal as…</button></div>' : '')
    + '<div id="en-deal-msg"></div>',
  'the database refuses any move outside the lifecycle graph');

  const offerPanel = enPanel('Our offer (deal terms)', (offer ? '<p><strong>' + enUsd(offer.amount_cents) + '</strong> · earnest ' + enUsd(offer.earnest_money_cents) + ' · close in ' + (offer.closing_days || '—') + ' days · ' + (offer.financed ? 'financed' : 'cash')
      + (offer.contingencies && offer.contingencies.length ? '<br><span class="sn-fine">contingencies: ' + enEsc(offer.contingencies.join(', ')) + '</span>' : '') + '</p>' : '<p class="sn-fine">No offer recorded.</p>')
    + '<p class="sn-fine">Recommended ceiling from the latest saved underwriting: <strong>' + enUsd(ceiling) + '</strong>' + (uw ? ' (#' + uw.id + ', ' + enEsc(uw.status) + ')' : ' — none saved') + '. An offer above it cannot be prepared. After the offer is approved, any change needs an approved amendment.</p>'
    + (admin ? '<div class="sn-toolbar"><input id="en-of-amt" class="sn-input" placeholder="Offer $"><input id="en-of-em" class="sn-input" placeholder="Earnest $"><input id="en-of-days" class="sn-input" style="width:80px" placeholder="Days"><input id="en-of-cont" class="sn-input" placeholder="Contingencies, comma separated"><label class="sn-fine"><input type="checkbox" id="en-of-fin"> financed</label><button class="btn-primary sn-btn-xs" onclick="enSetOffer(' + Number(d.id) + ')">Record offer terms</button></div>'
      + '<div class="sn-toolbar"><select id="en-entity" class="sn-select"><option value="">acquiring entity…</option></select><button class="btn-secondary sn-btn-xs" onclick="enSetEntity(' + Number(d.id) + ')">Set entity</button></div>' : '')
    + '<div id="en-offer-msg"></div>' + (g.terms_history.length ? '<details><summary class="sn-fine">Terms history (' + g.terms_history.length + ' versions, from the audit log)</summary><table class="sn-table"><tbody>'
      + g.terms_history.map(t => '<tr><td class="nowrap">' + enWhen(t.at) + '</td><td>v' + enEsc(t.from_version) + '→v' + enEsc(t.to_version) + '</td><td>' + (t.offer ? enUsd(t.offer.amount_cents) : enDash) + '</td><td class="sn-fine">' + enEsc(t.actor || '') + '</td></tr>').join('') + '</tbody></table></details>' : ''));

  const apRows = g.approvals.map(a => '<tr><td>#' + a.id + '</td><td>' + enEsc(a.action) + ' · v' + a.deal_version + '</td><td>' + pill(a.status === 'approved' ? 's-signed' : a.status === 'requested' ? 's-proposal_sent' : 's-lost', a.status + (a.consumed_at ? ' · used' : '')) + '</td>'
    + '<td class="sn-fine">requested ' + enWhen(a.requested_at) + (a.decided_at ? '<br>decided ' + enWhen(a.decided_at) : '') + (a.decision_note ? '<br>' + enEsc(a.decision_note) : '') + '</td>'
    + '<td>' + (founder && a.status === 'requested' ? '<button class="btn-primary sn-btn-xs" onclick="enDecideApproval(' + a.id + ',\'approved\',' + Number(d.id) + ')">Approve</button> <button class="btn-secondary sn-btn-xs" onclick="enDecideApproval(' + a.id + ',\'rejected\',' + Number(d.id) + ')">Reject</button>' : '') + '</td></tr>').join('');
  const gated = ['outreach_approved', 'offer_approved', 'closing_approved'];
  const apPanel = enPanel('Approvals', (apRows ? '<table class="sn-table"><tbody>' + apRows + '</tbody></table>' : '<p class="sn-fine">None requested.</p>')
    + (admin ? '<div class="sn-toolbar"><select id="en-ap-act" class="sn-select">' + gated.map(s => '<option value="enter:' + s + '">enter ' + s.replace(/_/g, ' ') + '</option>').join('') + '<option value="amend">amend terms</option></select><input id="en-ap-note" class="sn-input sn-grow" placeholder="Note for the founder"><button class="btn-secondary sn-btn-xs" onclick="enRequestApproval(' + Number(d.id) + ')">Request approval</button></div>' : '')
    + '<div id="en-ap-msg"></div>', 'single use · bound to this version · never self-approved');

  const msRows = g.milestones.map(m => '<tr><td>' + enEsc(m.title) + '</td><td>' + pill(m.state === 'done' ? 's-signed' : m.state === 'waived' ? 's-proposal_sent' : 's-new', m.state) + (m.due_on ? '<span class="sn-sub2">due ' + enEsc(String(m.due_on).slice(0, 10)) + '</span>' : '') + '</td>'
    + '<td class="sn-fine">' + enEsc(m.outcome_note || '') + '</td>'
    + '<td>' + (['open', 'in_progress', 'blocked'].includes(m.state) ? '<select id="en-ms-doc-' + m.id + '" class="sn-select"><option value="">evidence document…</option>' + docList.map(x => '<option value="' + Number(x.id) + '">#' + Number(x.id) + ' ' + enEsc(x.kind) + ' ' + enEsc(x.filename || x.document_ref || '') + '</option>').join('') + '</select>'
      + ' <button class="btn-primary sn-btn-xs" onclick="enCompleteMilestone(' + Number(d.id) + ',' + m.id + ')">Complete</button>'
      + (admin ? ' <button class="btn-secondary sn-btn-xs" onclick="enWaiveMilestone(' + Number(d.id) + ',' + m.id + ')">Waive…</button>' : '') : '') + '</td></tr>').join('');
  const msPanel = enPanel('Diligence and contract milestones', (msRows ? '<table class="sn-table"><tbody>' + msRows + '</tbody></table>' : '<p class="sn-fine">No milestones yet.</p>')
    + (admin ? '<div class="sn-toolbar"><select id="en-ms-kind" class="sn-select">' + Object.entries((await apGet('/estatenex/deals')).data.milestones || {}).map(([k, v]) => '<option value="' + k + '">' + enEsc(v.label) + '</option>').join('') + '</select><input id="en-ms-due" type="date" class="sn-input"><button class="btn-secondary sn-btn-xs" onclick="enAddMilestone(' + Number(d.id) + ')">Add milestone</button></div>'
      + '<input id="en-ms-waive" class="sn-input" style="width:100%" placeholder="Waiver reason (at least 20 characters) — only inspection, payoff, earnest money and financing can be waived">' : '')
    + '<div id="en-ms-msg"></div><p class="sn-fine">Evidence documents are uploaded on the property record (inspection report, title commitment, payoff statement, recorded deed…).</p>', 'evidence required');

  const resp = enPanel('Seller responses', (g.seller_responses.length ? '<table class="sn-table"><tbody>' + g.seller_responses.map(r => '<tr><td class="nowrap">' + enWhen(r.completed_at) + '</td><td>' + enEsc(r.title) + '</td><td class="sn-fine">' + enEsc(r.outcome_note) + '</td></tr>').join('') + '</tbody></table>' : '<p class="sn-fine">None recorded.</p>')
    + (admin ? '<div class="sn-toolbar"><input id="en-sr-amt" class="sn-input" placeholder="Amount $ (optional)"><input id="en-sr-sum" class="sn-input sn-grow" placeholder="What the seller said, and how we heard it"><button class="btn-secondary sn-btn-xs" onclick="enSellerResponse(' + Number(d.id) + ')">Record</button></div>' : '') + '<div id="en-sr-msg"></div>', 'information, not our terms');

  const crRows = (g.compliance_reviews || []).map(r => '<tr><td>v' + r.deal_version + '</td><td>' + pill(r.result === 'pass' ? 's-signed' : 's-lost', r.result) + '</td><td class="sn-fine">' + enEsc((r.findings || []).map(f => f.code + ' (' + f.severity + ')').join(', ') || 'no findings') + '</td><td class="sn-fine">' + enEsc(r.counsel_ref || 'no counsel reference') + ' · ' + enWhen(r.reviewed_at) + '</td></tr>').join('');
  const legal = enPanel('Legal gate — compliance review', (crRows ? '<table class="sn-table"><tbody>' + crRows + '</tbody></table>' : '<p class="sn-fine">No review recorded. Outreach Approved needs a passing review of the current version; with any foreclosure signal it needs counsel\'s reference.</p>')
    + (founder ? '<div class="sn-toolbar"><input id="en-cr-ref" class="sn-input sn-grow" placeholder="Counsel\'s reference (matter number, letter date)"><button class="btn-secondary sn-btn-xs" onclick="enComplianceReview(' + Number(d.id) + ')">Record review</button></div>' : '') + '<div id="en-cr-msg"></div>',
  'findings are computed from the statutes, not typed in');
  const hist = enPanel('Stage history', '<table class="sn-table"><tbody>' + g.history.map(h => '<tr><td class="nowrap">' + enWhen(h.changed_at) + '</td><td>' + enEsc((h.from_stage || '—').replace(/_/g, ' ')) + ' → <strong>' + enEsc(h.to_stage.replace(/_/g, ' ')) + '</strong></td><td>' + enEsc(h.kind) + ' · v' + h.deal_version + (h.approval_ref_id ? ' · approval #' + h.approval_ref_id : '') + '</td><td class="sn-fine">' + enEsc(h.reason || '') + '</td></tr>').join('') + '</tbody></table>', 'append-only');
  const holding = g.holding ? enPanel('Holding', '<p>Acquired ' + enEsc(String(g.holding.acquired_on).slice(0, 10)) + ' for ' + enMoney(g.holding.acquisition_price) + ' · <a href="javascript:void(0)" onclick="enShowHolding(' + Number(g.holding.id) + ')">Renovation, ledger and resale →</a></p>') : '';

  window._enDealId = Number(d.id); window._enHoldingId = null;
  c.innerHTML = '<div class="sn">' + head + movePanel + '<div id="en-deal-ops"></div>' + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(420px,1fr));gap:14px">' + offerPanel + apPanel + '</div>' + legal + msPanel + resp + holding + hist + '</div>';
  enLoadDealOps(d, g);
  if (admin) {
    const ents = await apGet('/estatenex/legal-entities');
    const sel = document.getElementById('en-entity');
    if (ents.ok && sel) sel.insertAdjacentHTML('beforeend', ents.data.map(e => '<option value="' + Number(e.id) + '"' + (Number(e.id) === Number(d.acquiring_entity_id) ? ' selected' : '') + '>' + enEsc(e.legal_name) + ' (' + enEsc(e.status) + ')</option>').join(''));
  }
};
window.enMoveDeal = async function enMoveDeal(id, to, needsReason) {
  const reason = enVal('en-deal-reason');
  if (needsReason && reason.trim().length < 5) { enNotice(document.getElementById('en-deal-msg'), { ok: false, error: 'state the reason first' }); return; }
  const r = await enSend('POST', '/estatenex/deals/' + id + '/transition', { to, reason: reason || undefined });
  if (!r.ok) { enNotice(document.getElementById('en-deal-msg'), r); return; }
  if (r.stale) return;
  enShowDeal(id);
};
window.enSetOffer = async function enSetOffer(id) {
  const cont = enVal('en-of-cont').split(',').map(s => s.trim()).filter(Boolean);
  const offer = { amount_cents: enCents('en-of-amt'), financed: document.getElementById('en-of-fin').checked };
  if (enCents('en-of-em') != null) offer.earnest_money_cents = enCents('en-of-em');
  if (enVal('en-of-days')) offer.closing_days = Number(enVal('en-of-days'));
  if (cont.length) offer.contingencies = cont;
  const r = await enSend('PUT', '/estatenex/deals/' + id + '/terms', { offer });
  if (!r.ok) { enNotice(document.getElementById('en-offer-msg'), r); return; }
  if (r.stale) return;
  enShowDeal(id);
};
window.enSetEntity = async function enSetEntity(id) {
  const v = enVal('en-entity'); if (!v) return;
  const r = await enSend('PUT', '/estatenex/deals/' + id + '/terms', { acquiring_entity_id: Number(v) });
  if (!r.ok) { enNotice(document.getElementById('en-offer-msg'), r); return; }
  if (r.stale) return;
  enShowDeal(id);
};
window.enRequestApproval = async function enRequestApproval(id) {
  const r = await enSend('POST', '/estatenex/deals/' + id + '/approvals', { action: enVal('en-ap-act'), note: enVal('en-ap-note') || undefined });
  if (!r.ok) { enNotice(document.getElementById('en-ap-msg'), r); return; }
  if (r.stale) return;
  enShowDeal(id);
};
window.enDecideApproval = async function enDecideApproval(aid, decision, id) {
  const r = await enSend('POST', '/estatenex/approvals/' + aid + '/decide', { decision });
  if (!r.ok) { enNotice(document.getElementById('en-ap-msg'), r); return; }
  if (r.stale) return;
  enShowDeal(id);
};
window.enAddMilestone = async function enAddMilestone(id) {
  const r = await enSend('POST', '/estatenex/deals/' + id + '/milestones', { kind: enVal('en-ms-kind'), due_on: enVal('en-ms-due') || undefined });
  if (!r.ok) { enNotice(document.getElementById('en-ms-msg'), r); return; }
  if (r.stale) return;
  enShowDeal(id);
};
window.enCompleteMilestone = async function enCompleteMilestone(id, tid) {
  const doc = enVal('en-ms-doc-' + tid);
  const r = await enSend('POST', '/estatenex/deals/' + id + '/milestones/' + tid + '/complete', { evidence_document_id: doc ? Number(doc) : undefined });
  if (!r.ok) { enNotice(document.getElementById('en-ms-msg'), r); return; }
  if (r.stale) return;
  enShowDeal(id);
};
window.enWaiveMilestone = async function enWaiveMilestone(id, tid) {
  const r = await enSend('POST', '/estatenex/deals/' + id + '/milestones/' + tid + '/complete', { waive_reason: enVal('en-ms-waive') });
  if (!r.ok) { enNotice(document.getElementById('en-ms-msg'), r); return; }
  if (r.stale) return;
  enShowDeal(id);
};
window.enComplianceReview = async function enComplianceReview(id) {
  const r = await enSend('POST', '/estatenex/deals/' + id + '/compliance-reviews', { counsel_ref: enVal('en-cr-ref') || undefined });
  if (!r.ok) { enNotice(document.getElementById('en-cr-msg'), r); return; }
  if (r.stale) return;
  enShowDeal(id);
};
window.enSellerResponse = async function enSellerResponse(id) {
  const r = await enSend('POST', '/estatenex/deals/' + id + '/seller-responses', { amount_cents: enCents('en-sr-amt') ?? undefined, summary: enVal('en-sr-sum') });
  if (!r.ok) { enNotice(document.getElementById('en-sr-msg'), r); return; }
  if (r.stale) return;
  enShowDeal(id);
};

/* ══ OPERATIONS (14 Dec 2026): evidence upload, work queue (B3), judicial sale (B1.1), partners (B2), holding view —
   renovation (B5), ledger (B6), resale and reconciliation (B7). Every approval button is the founder's only. ══ */
const EN_DOC_KINDS = ['recorded_deed', 'title_commitment', 'payoff_statement', 'court_record', 'inspection_report', 'contractor_quote', 'broker_opinion', 'appraisal', 'tax_bill',
  'purchase_agreement', 'closing_statement', 'invoice', 'receipt', 'photo', 'permit', 'lien_waiver', 'listing_agreement', 'court_order', 'bid_receipt', 'sale_certificate', 'escrow_receipt', 'other'];
const enW = (s) => enEsc(String(s || '').replace(/_/g, ' '));
const enOptions = (list, sel) => list.map(v => '<option value="' + enEsc(v) + '"' + (v === sel ? ' selected' : '') + '>' + enW(v) + '</option>').join('');
function enDocUploader(pid, after) {
  const k = 'en-up-' + pid;
  return '<div class="sn-toolbar" style="margin-top:8px"><select id="' + k + '-kind" class="sn-select">' + enOptions(EN_DOC_KINDS, 'other') + '</select>'
    + '<input id="' + k + '-file" type="file" accept=".pdf,.png,.jpg,.jpeg,.tif,.tiff" class="sn-input"><input id="' + k + '-ref" class="sn-input" placeholder="Reference (document no.)">'
    + '<input id="' + k + '-date" type="date" class="sn-input" title="recording date (deeds)"><button class="btn-secondary sn-btn-xs" onclick="enUploadDoc(' + Number(pid) + ', ' + enEsc(JSON.stringify(after || '')) + ')">Upload evidence</button><span id="' + k + '-msg"></span></div>';
}
window.enUploadDoc = async function enUploadDoc(pid, after) {
  const k = 'en-up-' + pid; const f = document.getElementById(k + '-file').files[0]; const msg = document.getElementById(k + '-msg');
  if (!f) { enNotice(msg, { ok: false, error: 'choose a file' }); return; }
  const mime = f.type || (/\.pdf$/i.test(f.name) ? 'application/pdf' : 'application/octet-stream');
  const qs = new URLSearchParams({ kind: enVal(k + '-kind'), mime_type: mime, source_key: 'company_transaction_records', obtained_via: 'received_from_counterparty', filename: f.name });
  if (enVal(k + '-ref')) qs.set('document_ref', enVal(k + '-ref'));
  if (enVal(k + '-date')) qs.set('recording_date', enVal(k + '-date'));
  try {
    const r = await fetch('/api/estatenex/properties/' + pid + '/documents?' + qs, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/octet-stream' }, token ? { Authorization: 'Bearer ' + token } : {}), body: f });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { enNotice(msg, { ok: false, error: d.error || ('HTTP ' + r.status) }); return; }
    enNotice(msg, { ok: true }, 'uploaded as document #' + d.id);
    if (after) setTimeout(() => { try { (new Function(after))(); } catch (_) {} }, 400);
  } catch (e) { enNotice(msg, { ok: false, error: e.message }); }
};
async function enDocsOf(pid) { const r = await apGet('/estatenex/properties/' + pid + '/documents'); return r.ok ? (r.data.documents || r.data || []) : []; }
const enDocSelect = (id, docs, kinds) => '<select id="' + id + '" class="sn-select"><option value="">evidence document…</option>'
  + docs.filter(x => !kinds || kinds.includes(x.kind)).map(x => '<option value="' + Number(x.id) + '">#' + Number(x.id) + ' ' + enW(x.kind) + ' ' + enEsc(x.filename || x.document_ref || '') + '</option>').join('') + '</select>';
const enToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
async function enAct(method, path, body, msgId, then) {
  const r = await enSend(method, path, body);
  if (!r.ok) { if (!r.stale) enNotice(document.getElementById(msgId), r); return null; }
  if (then && !r.stale) then(r.data);
  return r.data;
}

// ── Today's top inquiry candidates (Directive 015) ──
const enUsdU = (c) => (c == null ? 'unknown' : '$' + Math.round(c / 100).toLocaleString('en-US'));
function enTopQuery() {
  const v = (id) => { const el = document.getElementById(id); return el && el.value ? el.value.trim() : ''; };
  const qs = [['state', v('en-top-state')], ['county', v('en-top-county')], ['city', v('en-top-city')], ['channel', v('en-top-channel')], ['source', v('en-top-source')], ['fresh_days', v('en-top-fresh')]]
    .filter(([, x]) => x).map(([k, x]) => k + '=' + encodeURIComponent(x)).join('&');
  return qs ? '?' + qs : '';
}
// Accessible detail: a native <details> opens with Enter/Space or a tap; nothing material is hidden in it.
const enMore = (label, html) => '<details class="sn-fine"><summary>' + enEsc(label) + '</summary>' + html + '</details>';
async function enLoadTop() {
  const host = document.getElementById('en-top'); if (!host) return;
  const val = (id, dflt) => ((document.getElementById(id) || {}).value || dflt);
  const prev = { state: val('en-top-state', 'IL'), county: val('en-top-county', ''), city: val('en-top-city', ''), channel: val('en-top-channel', ''), source: val('en-top-source', ''), fresh: val('en-top-fresh', '7') };
  const got = await apGet('/estatenex/inquiry-candidates' + enTopQuery());
  if (!got.ok) { host.innerHTML = apErrorCard('Today\'s top inquiry candidates', got, 'enLoadTop()'); return; }
  const d = got.data;
  const rows = d.top.map(t => {
    const ex = t.exit_decision || {};
    const route = t.broker ? enEsc((t.broker.role || 'listing broker') + ': ' + t.broker.name) + (t.broker.phone ? ' · ' + enEsc(t.broker.phone) : '') : 'no contact route';
    const facts = enEsc(t.county) + ' · ' + enW(t.listing_type) + (t.listing_type === 'judicial_sale' ? ' · sale ' + enEsc(t.sale_date || 'unknown') + ' · opening bid ' : ' · asking ') + enUsdU(t.asking_price_cents)
      + (t.advertised_terms.length ? ' · advertises ' + enEsc(t.advertised_terms.join(', ').replace(/_/g, ' ')) : '');
    const detail = enMore('Evidence and calculation', '<p>Source ' + enEsc(t.source_key || 'unknown') + ' · last checked ' + enEsc(t.last_observed_at || 'unknown') + ' · listed ' + enEsc(t.listed_on || 'unknown') + ' · source updated ' + enEsc(t.source_updated_on || 'unknown')
      + (t.listing_url ? ' · <a href="' + enEsc(t.listing_url) + '" target="_blank" rel="noopener">source record</a>' : '') + '</p>'
      + '<p>Conservative ARV ' + enUsdU(t.conservative_arv_cents) + ' (' + enEsc(t.arv_status) + ') · downside profit ' + enUsdU(t.downside_profit_at_asking_cents) + ' · ranked because: ' + enEsc((t.reasons || []).join('; ')) + '</p>'
      + (ex.own_flip ? '<p>Own flip: ' + enEsc(ex.own_flip.status) + (ex.own_flip.blockers.length ? ' — ' + enEsc(ex.own_flip.blockers.join('; ')) : '') + '</p>' : '')
      + (ex.disposition ? '<p>Investor disposition: ' + enEsc(ex.disposition.status) + (ex.disposition.blockers ? ' — ' + enEsc(ex.disposition.blockers.join('; ')) : '') + '</p>' : '')
      + (ex.rental ? '<p>Rental hold: ' + enEsc(ex.rental.status) + (ex.rental.missing.length ? ' — missing ' + enEsc(ex.rental.missing.join(', ')) : '') + '</p>' : ''));
    return '<tr><td><a href="javascript:void(0)" onclick="enShowPropertyFull(' + Number(t.property_id) + ')">' + enEsc(t.address) + '</a><span class="sn-sub2">' + facts + '</span>'
      + '<span class="sn-sub2">checked ' + enEsc(t.last_observed_at || 'unknown') + ' · ' + route + '</span></td>'
      + '<td class="sn-fine">ceiling ' + enUsdU(t.price_ceiling_cents) + '<br>cash needed ' + enUsdU(t.cash_required_at_asking_cents) + '<br>expected profit ' + enUsdU(t.profit_at_asking_cents) + '</td>'
      + '<td class="sn-fine"><strong>' + enEsc(t.next_action) + '</strong><br><em>' + enEsc(t.readiness) + '</em>'
      + (t.unknown.length ? '<br><span class="is-bad">Material risks / unknown: ' + enEsc(t.unknown.join('; ')) + '</span>' : '')
      + (ex.route ? '<br>Exit: ' + enEsc(ex.route.replace(/_/g, ' ')) + ' — ' + enEsc(ex.reason || '') : '') + detail + '</td></tr>';
  }).join('');
  const opt = (vals, cur) => vals.map(([v, l]) => '<option value="' + enEsc(v) + '"' + (v === cur ? ' selected' : '') + '>' + enEsc(l) + '</option>').join('');
  const srcOpts = [['', 'All sources']].concat((d.coverage.source_options || []).map(o => [o.key, o.key.replace(/^il_/, '').replace(/_/g, ' ') + ' (' + o.access_status.replace(/_/g, ' ') + (o.last_success_on ? ', ' + o.last_success_on : '') + ')']));
  const filters = '<div class="sn-fine" style="margin-bottom:6px" role="group" aria-label="Filter opportunities">'
    + '<select id="en-top-state" aria-label="State">' + opt([['IL', 'Illinois']], prev.state) + '</select> '
    + '<select id="en-top-county" aria-label="County">' + opt([['', 'All counties'], ['Cook', 'Cook'], ['Lake', 'Lake'], ['DuPage', 'DuPage'], ['Will', 'Will']], prev.county) + '</select> '
    + '<input id="en-top-city" aria-label="City" placeholder="City" size="10" value="' + enEsc(prev.city) + '"> '
    + '<select id="en-top-channel" aria-label="Channel">' + opt([['', 'All channels'], ['listing', 'Listings / REO / land bank'], ['judicial_sale', 'Sheriff / judicial sales'], ['pre_foreclosure', 'Pre-foreclosure']], prev.channel) + '</select> '
    + '<select id="en-top-source" aria-label="Source">' + opt(srcOpts, prev.source) + '</select> '
    + '<select id="en-top-fresh" aria-label="Last checked">' + opt([['7', 'Checked ≤ 7 days'], ['3', '≤ 3 days'], ['14', '≤ 14 days']], prev.fresh) + '</select> '
    + '<button onclick="enLoadTop()">Apply</button></div>';
  const cap = d.portfolio.computed ? 'free ' + enUsdU(d.portfolio.free_cash_cents) + ' after reserve and ' + enUsdU(d.portfolio.committed.total_cents) + ' committed · ' + Number(d.portfolio.funded) + ' of ' + d.portfolio.projects.length + ' fundable together' : d.portfolio.reason;
  const status = '<p class="sn-fine">' + enEsc(d.coverage.state) + ': ' + enEsc(d.coverage.verdict) + ' · capital: ' + enEsc(cap) + '</p>';
  const archive = d.watchlist_total ? enMore('Research and archive — ' + Number(d.watchlist_total) + ' not actionable (stale, pending, sold, unknown, deferred or no contact route)',
    '<table class="sn-table"><tbody>' + d.watchlist.map(w => '<tr><td><a href="javascript:void(0)" onclick="enShowPropertyFull(' + Number(w.property_id) + ')">' + enEsc(w.address) + '</a></td><td>' + enW(w.listing_type || '') + '</td><td>' + enEsc((w.excluded_because || []).join('; ')) + '</td></tr>').join('') + '</tbody></table>') : '';
  host.innerHTML = enPanel('Today\'s top inquiry candidates', filters + status + (rows ? '<table class="sn-table"><tbody>' + rows + '</tbody></table>'
    : '<p class="sn-fine">No verified live inquiry candidates today. A candidate needs an active listing or scheduled sale checked in the last ' + Number(d.fresh_days) + ' days, a broker or sale officer to ask, no deferral and economics that pass.</p>') + archive,
  d.top.length + ' of up to 5 · as of ' + enEsc(d.as_of));
}
window.enLoadTop = enLoadTop;

// ── B3 work queue (Command Center) ──
async function enLoadQueue() {
  const host = document.getElementById('en-queue'); if (!host) return;
  const got = await apGet('/estatenex/work-queue');
  if (!got.ok) { host.innerHTML = apErrorCard('Work queue', got, 'enLoadQueue()'); return; }
  const { mine, review } = got.data; const parked = got.data.parked || [];
  const mineRows = mine.map(t => '<tr><td>' + enEsc(t.title) + '<span class="sn-sub2">' + enW(t.task_type) + ' · ' + enEsc(t.normalized_address) + '</span>'
    + (t.review_status === 'returned' ? '<span class="sn-sub2 is-bad">returned: ' + enEsc(t.review_note || '') + '</span>' : '') + '</td>'
    + '<td>' + pill(t.review_status === 'submitted' ? 's-proposal_sent' : t.review_status === 'returned' ? 's-lost' : 's-new', t.review_status || t.status) + (t.due_on ? '<span class="sn-sub2">due ' + enEsc(String(t.due_on).slice(0, 10)) + '</span>' : '') + '</td>'
    + '<td>' + (t.review_status === 'submitted' ? '<span class="sn-fine">waiting for review</span>' : '<span id="en-q-docs-' + t.id + '"></span><input id="en-q-note-' + t.id + '" class="sn-input" placeholder="Finding / note"><button class="btn-primary sn-btn-xs" onclick="enSubmitTask(' + t.id + ')">Submit for review</button>'
      + ' <a href="javascript:void(0)" onclick="enShowPropertyFull(' + Number(t.property_id) + ')">property →</a>') + '<div id="en-q-msg-' + t.id + '"></div></td></tr>').join('');
  const reviewRows = review.map(t => '<tr><td>' + enEsc(t.title) + '<span class="sn-sub2">' + enW(t.task_type) + ' · ' + enEsc(t.normalized_address) + '</span></td>'
    + '<td class="sn-fine">by ' + enEsc(t.submitted_name || t.submitted_by) + ' · ' + enWhen(t.submitted_at) + '<br>' + (t.evidence_document_id ? 'document #' + Number(t.evidence_document_id) + ' ' : '') + enEsc(t.submission_note || '') + '</td>'
    + '<td><input id="en-r-note-' + t.id + '" class="sn-input" placeholder="Review note (required to return)"><button class="btn-primary sn-btn-xs" onclick="enReviewTask(' + t.id + ',\'approve\')">Approve</button> <button class="btn-secondary sn-btn-xs" onclick="enReviewTask(' + t.id + ',\'return\')">Return</button><div id="en-r-msg-' + t.id + '"></div></td></tr>').join('');
  // Parked work: overdue, blocked, or the property is no longer a credible live opportunity. Kept, not deleted,
  // not marked done; it returns to the queue only after its property is revalidated against a fresh observation.
  const PARK_GROUP = (w) => /blocked/.test(w) ? 'Blocked' : /overdue/.test(w) ? 'Overdue' : 'Property not currently live or not recently observed';
  const groups = {}; parked.forEach(t => { const g = PARK_GROUP((t.parked_because || []).join(' ')); (groups[g] = groups[g] || []).push(t); });
  const parkedHtml = parked.length ? enMore('Needs revalidation (' + parked.length + ') — not shown in the active queue, nothing deleted',
    Object.keys(groups).map(g => '<p class="sn-strong" style="margin:8px 0 4px">' + enEsc(g) + ' (' + groups[g].length + ')</p><table class="sn-table"><tbody>'
      + groups[g].map(t => '<tr><td>' + enEsc(t.title) + '<span class="sn-sub2">' + enW(t.task_type) + ' · ' + enEsc(t.normalized_address) + (t.due_on ? ' · due ' + enEsc(String(t.due_on).slice(0, 10)) : '') + '</span>'
        + '<span class="sn-sub2">' + enEsc((t.parked_because || []).join('; ')) + '</span></td>'
        + '<td>' + (enIsAdmin() ? '<button class="btn-secondary sn-btn-xs" onclick="enRevalidateTask(' + Number(t.id) + ')">Revalidate</button> ' : '') + '<a href="javascript:void(0)" onclick="enShowPropertyFull(' + Number(t.property_id) + ')">property →</a><div id="en-v-msg-' + Number(t.id) + '"></div></td></tr>').join('')
      + '</tbody></table>').join('')
    + '<p class="sn-fine">Revalidate checks the property against its latest source observation. It returns the task only if there is an active listing or a scheduled sale observed within 7 days, with a contact route.</p>') : '';
  host.innerHTML = enPanel('My work queue', (mineRows ? '<table class="sn-table"><tbody>' + mineRows + '</tbody></table>' : '<p class="sn-fine">No currently actionable work assigned to you.</p>') + parkedHtml,
    mine.length + ' active' + (parked.length ? ' · ' + parked.length + ' need revalidation' : ''))
    + (enIsAdmin() ? enPanel('Waiting for review', reviewRows ? '<table class="sn-table"><tbody>' + reviewRows + '</tbody></table>' : '<p class="sn-fine">No submissions waiting.</p>', 'nobody reviews their own submission') : '');
  for (const t of mine.filter(x => x.review_status !== 'submitted')) {
    const docs = await enDocsOf(t.property_id); const el = document.getElementById('en-q-docs-' + t.id);
    if (el) el.innerHTML = enDocSelect('en-q-doc-' + t.id, docs);
  }
}
window.enLoadQueue = enLoadQueue;
window.enSubmitTask = (id) => enAct('POST', '/estatenex/research-tasks/' + id + '/submit', { evidence_document_id: enVal('en-q-doc-' + id) ? Number(enVal('en-q-doc-' + id)) : undefined, note: enVal('en-q-note-' + id) || undefined }, 'en-q-msg-' + id, () => enLoadQueue());
window.enRevalidateTask = async (id) => {
  const r = await enSend('POST', '/estatenex/research-tasks/' + id + '/revalidate', {});
  if (r.stale) return;
  const el = document.getElementById('en-v-msg-' + id);
  if (r.ok && r.data && r.data.restored) { enLoadQueue(); return; }
  const reasons = (r.data && r.data.reasons) || (r.error ? [r.error] : ['not restored']);
  if (el) el.innerHTML = '<span class="sn-fine is-bad">Still parked: ' + enEsc(reasons.join('; ')) + '</span>';
};
window.enReviewTask = (id, decision) => enAct('POST', '/estatenex/research-tasks/' + id + '/review', { decision, note: enVal('en-r-note-' + id) || undefined }, 'en-r-msg-' + id, () => enLoadQueue());

// ── B6 portfolio (Command Center, administrators) ──
async function enLoadPortfolio() {
  const host = document.getElementById('en-portfolio'); if (!host || !enIsAdmin()) return;
  const got = await apGet('/estatenex/portfolio');
  if (!got.ok) { host.innerHTML = apErrorCard('Portfolio', got, 'enLoadPortfolio()'); return; }
  const t = got.data.totals;
  const rows = got.data.holdings.map(h => '<tr><td><a href="javascript:void(0)" onclick="enShowHolding(' + Number(h.id) + ')">' + enEsc(h.address) + '</a><span class="sn-sub2">acquired ' + enEsc(String(h.acquired_on).slice(0, 10)) + (h.disposed_on ? ' · sold ' + enEsc(String(h.disposed_on).slice(0, 10)) : '') + '</span></td>'
    + '<td>' + enW(h.renovation_status || '—') + '</td><td>' + enW(h.disposition_status || '—') + '</td>'
    + '<td class="num">' + enUsd(h.total_cost_cents) + '</td><td class="num">' + enUsd(h.peak_capital_cents) + '</td>'
    + '<td class="num">' + (h.actual_profit_cents == null ? enDash : enUsd(h.actual_profit_cents)) + '</td><td class="num">' + enUsd(h.projected_base_profit_cents) + '</td>'
    + '<td class="sn-fine">' + enEsc((h.checks || []).join('; ')) + '</td></tr>').join('');
  host.innerHTML = enPanel('Portfolio and capital', '<div class="sn-stats">' + enStat('Holdings', t.holdings) + enStat('Active', t.active)
    + '<div class="sn-stat"><div class="sn-stat-v">' + enUsd(t.capital_deployed_cents) + '</div><div class="sn-stat-l">Capital deployed</div><div class="sn-stat-h">active holdings, from the ledger</div></div>'
    + '<div class="sn-stat"><div class="sn-stat-v">' + enUsd(t.realized_profit_cents) + '</div><div class="sn-stat-l">Realized profit</div><div class="sn-stat-h">sold holdings only</div></div></div>'
    + (rows ? '<div class="sn-table-wrap"><table class="sn-table"><thead><tr><th>Property</th><th>Renovation</th><th>Sale</th><th>Cost to date</th><th>Peak capital</th><th>Actual profit</th><th>Projected (base)</th><th>Checks</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
      : '<p class="sn-fine">No properties owned yet. A holding appears when a deal closes.</p>'), 'actual figures come only from the ledger');
}
window.enLoadPortfolio = enLoadPortfolio;

// ── B1.1 judicial sale and B2 engagements on the deal view ──
async function enLoadDealOps(d, g) {
  const host = document.getElementById('en-deal-ops'); if (!host) return;
  const admin = enIsAdmin(); const founder = enIsFounder(); const pid = Number(d.property_id);
  const docs = await enDocsOf(pid);
  const auctions = g.auction_acquisitions || [];
  const live = auctions.find(a => !['lost', 'cancelled'].includes(a.status));
  let a = '';
  if (live) {
    const st = live.status; const id = live.id;
    a += '<p>' + pill(st === 'deed_received' ? 's-signed' : 's-proposal_sent', st) + ' maximum bid <strong>' + enUsd(Number(live.max_bid_cents)) + '</strong>'
      + (live.winning_bid_cents ? ' · won at ' + enUsd(Number(live.winning_bid_cents)) : '') + (live.sale_date ? ' · sale ' + enEsc(String(live.sale_date).slice(0, 10)) : '') + '</p>';
    if (st === 'planned') a += founder ? '<button class="btn-primary sn-btn-xs" onclick="enAuction(' + id + ',\'approve\',{})">Approve the maximum bid</button>' : '<p class="sn-fine">Waiting for the founder to approve the maximum bid.</p>';
    if (st === 'bid_approved' && admin) a += '<div class="sn-toolbar"><input id="en-au-bid" class="sn-input" placeholder="Bid placed $"><button class="btn-secondary sn-btn-xs" onclick="enAuction(' + id + ',\'submitted\',{bid_cents:enCents(\'en-au-bid\')})">Record the bid placed</button></div><p class="sn-fine">Refused while the Illinois auction-bid gate is disabled (counsel).</p>';
    if (st === 'bid_submitted' && admin) a += '<div class="sn-toolbar"><input id="en-au-win" class="sn-input" placeholder="Winning bid $"><button class="btn-primary sn-btn-xs" onclick="enAuction(' + id + ',\'outcome\',{outcome:\'won\',winning_bid_cents:enCents(\'en-au-win\')})">Won</button> <button class="btn-secondary sn-btn-xs" onclick="enAuction(' + id + ',\'outcome\',{outcome:\'lost\'})">Lost</button></div>';
    if (st === 'won' && admin) a += '<div class="sn-toolbar">' + enDocSelect('en-au-dep-doc', docs, ['receipt', 'escrow_receipt', 'bid_receipt']) + '<input id="en-au-dep" class="sn-input" placeholder="Deposit $"><button class="btn-secondary sn-btn-xs" onclick="enAuction(' + id + ',\'deposit\',{evidence_document_id:Number(enVal(\'en-au-dep-doc\')),amount_cents:enCents(\'en-au-dep\'),occurred_on:enToday()})">Record deposit</button></div>';
    if (st === 'deposit_paid' && admin) a += '<div class="sn-toolbar">' + enDocSelect('en-au-conf-doc', docs, ['court_order', 'sale_certificate']) + '<input id="en-au-conf-date" type="date" class="sn-input"><button class="btn-secondary sn-btn-xs" onclick="enAuction(' + id + ',\'confirmation\',{evidence_document_id:Number(enVal(\'en-au-conf-doc\')),confirmed_on:enVal(\'en-au-conf-date\')})">Record court confirmation</button></div>';
    if (st === 'confirmed' && admin) a += '<div class="sn-toolbar">' + enDocSelect('en-au-deed-doc', docs, ['recorded_deed']) + '<button class="btn-secondary sn-btn-xs" onclick="enAuction(' + id + ',\'deed\',{evidence_document_id:Number(enVal(\'en-au-deed-doc\'))})">Record sheriff\'s deed</button></div>';
    if (st === 'deed_received') a += '<p class="sn-fine">Deed received. Close the deal from "Next step" (needs an active acquiring entity).</p>';
  } else if (d.stage === 'compliance_review' && admin) {
    a += '<p class="sn-fine">For a property sold at a sheriff\'s sale: plan a maximum bid within the latest sheriff-sale underwriting. The founder approves it; nothing can be bid while the Illinois auction-bid gate is disabled.</p>'
      + '<div class="sn-toolbar"><input id="en-au-max" class="sn-input" placeholder="Maximum bid $"><input id="en-au-depreq" class="sn-input" placeholder="Deposit required $ (optional)"><button class="btn-primary sn-btn-xs" onclick="enPlanAuction(' + Number(d.id) + ')">Plan judicial-sale bid</button></div>';
  }
  if (auctions.filter(x => x !== live).length) a += '<p class="sn-fine">Earlier: ' + auctions.filter(x => x !== live).map(x => '#' + x.id + ' ' + enW(x.status)).join(', ') + '</p>';
  const assign = enAssignmentsBlock(g.partner_assignments || [], { dealId: d.id });
  host.innerHTML = (a ? enPanel('Judicial-sale acquisition', a + '<div id="en-au-msg"></div>', 'a separate route from a negotiated purchase') : '')
    + enPanel('Professionals on this deal', assign + '<div id="en-pa-msg"></div>', 'engagement is a founder decision')
    + enPanel('Evidence documents', '<p class="sn-fine">' + docs.length + ' document(s) on this property.</p>' + (enIsAdmin() ? enDocUploader(pid, 'enShowDeal(' + Number(d.id) + ')') : ''));
  enFillPartnerSelect();
}
window.enPlanAuction = (dealId) => enAct('POST', '/estatenex/deals/' + dealId + '/auction', { max_bid_cents: enCents('en-au-max'), deposit_required_cents: enCents('en-au-depreq') ?? undefined }, 'en-au-msg', () => enShowDeal(dealId));
window.enAuction = (id, step, body) => enAct('POST', '/estatenex/auction-acquisitions/' + id + '/' + step, body, 'en-au-msg', () => enShowDeal(window._enDealId));
function enAssignmentsBlock(list, where) {
  const admin = enIsAdmin(); const founder = enIsFounder();
  const rows = list.map(x => '<tr><td>' + enEsc(x.partner_name) + '<span class="sn-sub2">' + enW(x.category) + ' · ' + enEsc(x.role) + '</span></td><td class="sn-fine">' + enEsc(x.scope) + (x.fee_terms ? '<br>' + enEsc(x.fee_terms) : '') + '</td>'
    + '<td>' + pill(['approved', 'engaged'].includes(x.status) ? 's-signed' : x.status === 'proposed' ? 's-proposal_sent' : 's-lost', x.status) + '</td><td>'
    + (x.status === 'proposed' && founder ? '<button class="btn-primary sn-btn-xs" onclick="enAssign(' + x.id + ',\'decide\',{decision:\'approved\'})">Approve</button> <button class="btn-secondary sn-btn-xs" onclick="enAssign(' + x.id + ',\'decide\',{decision:\'rejected\'})">Reject</button>' : '')
    + (x.status === 'approved' && admin ? '<button class="btn-secondary sn-btn-xs" onclick="enAssign(' + x.id + ',\'status\',{status:\'engaged\'})">Mark engaged</button>' : '')
    + (['approved', 'engaged'].includes(x.status) && admin ? ' <button class="btn-secondary sn-btn-xs" onclick="enAssign(' + x.id + ',\'status\',{status:\'released\'})">Release</button>' : '') + '</td></tr>').join('');
  const form = admin ? '<div class="sn-toolbar"><select id="en-pa-partner" class="sn-select en-partner-select"><option value="">approved partner…</option></select><input id="en-pa-role" class="sn-input" placeholder="Role (e.g. title, inspector, broker)">'
    + '<input id="en-pa-scope" class="sn-input sn-grow" placeholder="Scope of work"><input id="en-pa-fee" class="sn-input" placeholder="Fee terms"><button class="btn-secondary sn-btn-xs" onclick=\'enProposeAssignment(' + JSON.stringify(where) + ')\'>Propose</button></div>' : '';
  return (rows ? '<table class="sn-table"><tbody>' + rows + '</tbody></table>' : '<p class="sn-fine">Nobody engaged.</p>') + form;
}
async function enFillPartnerSelect() {
  const els = document.querySelectorAll('.en-partner-select'); if (!els.length) return;
  const r = await apGet('/estatenex/partners'); if (!r.ok) return;
  const opts = r.data.filter(p => ['approved', 'engaged'].includes(p.status)).map(p => '<option value="' + Number(p.id) + '">' + enEsc(p.name) + ' — ' + enW(p.category) + '</option>').join('');
  els.forEach(el => el.insertAdjacentHTML('beforeend', opts));
}
window.enProposeAssignment = (where) => enAct('POST', '/estatenex/partner-assignments', { partner_id: Number(enVal('en-pa-partner')), deal_id: where.dealId, holding_id: where.holdingId, role: enVal('en-pa-role'), scope: enVal('en-pa-scope'), fee_terms: enVal('en-pa-fee') || undefined }, 'en-pa-msg', () => enRefresh());
window.enAssign = (id, step, body) => enAct('POST', '/estatenex/partner-assignments/' + id + '/' + step, body, 'en-pa-msg', () => enRefresh());
window.enRefresh = () => { if (window._enHoldingId) enShowHolding(window._enHoldingId); else if (window._enDealId) enShowDeal(window._enDealId); };

// ── B2 partner registry controls (Sources page) ──
window.enPartnerForm = function enPartnerForm() {
  const host = document.getElementById('en-partner-form'); if (!host) return;
  host.innerHTML = '<div class="sn-toolbar"><select id="en-pf-cat" class="sn-select">' + enOptions(['attorney', 'title_escrow', 'broker', 'appraiser', 'general_contractor', 'inspector', 'lender', 'property_manager', 'investor_buyer']) + '</select>'
    + '<input id="en-pf-name" class="sn-input" placeholder="Name"><input id="en-pf-org" class="sn-input" placeholder="Organization"><input id="en-pf-contact" class="sn-input" placeholder="Business contact"><input id="en-pf-area" class="sn-input" placeholder="Service area">'
    + '<button class="btn-primary sn-btn-xs" onclick="enCreatePartner()">Add partner</button></div><div id="en-pf-msg"></div>';
};
window.enCreatePartner = () => enAct('POST', '/estatenex/partners', { category: enVal('en-pf-cat'), name: enVal('en-pf-name'), organization: enVal('en-pf-org') || undefined, business_contact: enVal('en-pf-contact') || undefined, service_area: enVal('en-pf-area') || undefined }, 'en-pf-msg', () => enLoadRegistries());
window.enPartnerStatus = function enPartnerStatus(id, status) {
  const body = { status };
  if (status === 'approved') {
    const ev = enVal('en-pl-eval-' + id);
    if (!ev || ev.trim().length < 10) { enNotice(document.getElementById('en-pf-msg'), { ok: false, error: 'record the evaluation (experience, references) before approving' }); return; }
    body.evaluation = { notes: ev.trim() };
    const lt = enVal('en-pl-type-' + id); const ln = enVal('en-pl-num-' + id); const lv = enVal('en-pl-src-' + id);
    if (lt) body.license_type = lt; if (ln) body.license_number = ln; if (lv) { body.license_verified_on = enToday(); body.license_verification_source = lv; }
  }
  return enAct('POST', '/estatenex/partners/' + id + '/status', body, 'en-pf-msg', () => enLoadRegistries());
};

// ── the holding: renovation (B5), ledger (B6), resale and reconciliation (B7) ──
window.enShowHolding = async function enShowHolding(id) {
  window._enHoldingId = id; window._enDealId = null;
  const c = enView();
  const tok = window._enActiveView;
  c.innerHTML = '<p style="color:#888;padding:20px">Loading holding…</p>';
  const got = await apGet('/estatenex/holdings/' + Number(id));
  if (!enIsCurrent(tok)) return;
  if (!got.ok) { c.innerHTML = apErrorCard('Holding', got, 'enShowHolding(' + Number(id) + ')'); return; }
  const g = got.data; const h = g.holding; const pid = Number(h.property_id); const f = g.financials;
  const docs = await enDocsOf(pid); const admin = enIsAdmin(); const founder = enIsFounder();
  const head = '<a href="javascript:void(0)" onclick="navigate(\'estatenex-command\')">← Command Center</a> · <a href="javascript:void(0)" onclick="enShowPropertyFull(' + pid + ')">Property record</a>'
    + (h.deal_id ? ' · <a href="javascript:void(0)" onclick="enShowDeal(' + Number(h.deal_id) + ')">Deal #' + Number(h.deal_id) + '</a>' : '')
    + '<div class="sn-head is-record" style="margin-top:14px"><div><h2>' + enEsc(g.property ? g.property.normalized_address : 'Holding #' + id) + '</h2><p class="sn-sub">Owned since ' + enEsc(String(h.acquired_on).slice(0, 10))
    + ' · approved price ' + enMoney(h.acquisition_price) + (h.disposed_on ? ' · sold ' + enEsc(String(h.disposed_on).slice(0, 10)) : '') + '</p></div></div>';

  // reconciliation
  const P = g.projection && g.projection.projected;
  const rec = '<div class="sn-stats">'
    + '<div class="sn-stat"><div class="sn-stat-v">' + enUsd(f.total_cost_cents) + '</div><div class="sn-stat-l">Total cost to date</div><div class="sn-stat-h">acquisition ' + enUsd(f.acquisition_cents) + ' · renovation ' + enUsd(f.renovation_cents) + '</div></div>'
    + '<div class="sn-stat"><div class="sn-stat-v">' + enUsd(f.peak_capital_cents) + '</div><div class="sn-stat-l">Peak capital</div><div class="sn-stat-h">loan outstanding ' + enUsd(f.loan_outstanding_cents) + '</div></div>'
    + '<div class="sn-stat"><div class="sn-stat-v">' + (f.actual_profit_cents == null ? '—' : enUsd(f.actual_profit_cents)) + '</div><div class="sn-stat-l">Actual profit</div><div class="sn-stat-h">' + (f.roic_bps == null ? 'not sold' : (f.roic_bps / 100).toFixed(1) + '% on peak capital') + '</div></div>'
    + '<div class="sn-stat"><div class="sn-stat-v">' + (P ? enUsd(P.base_profit_cents) : '—') + '</div><div class="sn-stat-l">Projected (base)</div><div class="sn-stat-h">' + (P ? 'conservative ' + enUsd(P.conservative_profit_cents) : 'no underwriting') + '</div></div></div>'
    + (g.variance ? '<p>Actual vs projected (base): <strong>' + enUsd(g.variance.vs_base_cents) + '</strong> · vs conservative ' + enUsd(g.variance.vs_conservative_cents) + ' · renovation vs plan ' + enUsd(g.variance.renovation_vs_plan_cents) + '</p>' : '')
    + (g.reconciliation_checks.length ? '<ul class="sn-list">' + g.reconciliation_checks.map(x => '<li class="is-bad"><strong>' + enEsc(x) + '</strong></li>').join('') + '</ul>' : '<p class="sn-fine">Reconciliation checks pass.</p>');

  // renovation
  const R = g.renovation; let reno = '';
  if (!R) {
    reno = admin && !h.disposed_on ? '<p class="sn-fine">No renovation project. Budget lines are approved by the founder; afterwards money moves only by approved change orders.</p>'
      + '<textarea id="en-rn-lines" class="sn-input" rows="4" style="width:100%" placeholder="One line per budget item: category, description, amount — e.g. kitchen, cabinets and counters, 12000"></textarea><button class="btn-primary sn-btn-xs" onclick="enCreateProject(' + id + ')">Create renovation project</button>' : '<p class="sn-fine">No renovation project.</p>';
  } else {
    const p = R.project; const pidp = p.id;
    reno += '<p>' + pill(p.status === 'complete' ? 's-signed' : p.status === 'planning' ? 's-new' : 's-intake', p.status) + ' budget ' + enUsd(R.totals.current_budget_cents) + ' (original ' + enUsd(R.totals.original_budget_cents) + ') · spent ' + enUsd(R.totals.actual_cents) + ' · remaining ' + enUsd(R.totals.remaining_cents) + '</p>';
    reno += '<table class="sn-table"><thead><tr><th>Line</th><th>Contractor</th><th>Budget</th><th>Change orders</th><th>Actual</th><th>Remaining</th></tr></thead><tbody>' + R.lines.map(l => '<tr><td>' + enW(l.category) + '<span class="sn-sub2">' + enEsc(l.description) + '</span></td><td>' + enEsc(l.contractor_name || '—') + '</td><td class="num">' + enUsd(l.budget_cents) + '</td><td class="num">' + enUsd(l.change_orders_cents) + '</td><td class="num">' + enUsd(l.actual_cents) + '</td><td class="num' + (l.variance_cents < 0 ? ' is-bad' : '') + '">' + enUsd(l.variance_cents) + '</td></tr>').join('') + '</tbody></table>';
    if (p.status === 'planning') reno += founder ? '<button class="btn-primary sn-btn-xs" onclick="enReno(' + pidp + ',\'approve-budget\',{})">Approve the budget</button>' : '<p class="sn-fine">Waiting for the founder to approve the budget.</p>';
    if (p.status === 'budget_approved' && admin) reno += '<button class="btn-secondary sn-btn-xs" onclick="enReno(' + pidp + ',\'status\',{status:\'active\'})">Start work</button>';
    if (p.status === 'active' && admin) reno += '<button class="btn-secondary sn-btn-xs" onclick="enReno(' + pidp + ',\'status\',{status:\'complete\'})">Mark complete</button> <span class="sn-fine">needs a passed final inspection, after photos and no pending change orders</span>';
    const cos = R.change_orders.map(co => '<tr><td>#' + co.id + ' ' + enEsc(co.description) + '<span class="sn-sub2">' + enEsc(co.reason) + '</span></td><td class="num">' + enUsd(Number(co.amount_cents)) + '</td><td>' + pill(co.status === 'approved' ? 's-signed' : co.status === 'rejected' ? 's-lost' : 's-proposal_sent', co.status) + '</td><td>'
      + (co.status === 'requested' && founder ? '<button class="btn-primary sn-btn-xs" onclick="enCO(' + co.id + ',\'approved\')">Approve</button> <button class="btn-secondary sn-btn-xs" onclick="enCO(' + co.id + ',\'rejected\')">Reject</button>' : '') + '</td></tr>').join('');
    reno += '<h4 style="margin:14px 0 6px">Change orders</h4>' + (cos ? '<table class="sn-table"><tbody>' + cos + '</tbody></table>' : '<p class="sn-fine">None.</p>');
    if (admin && ['budget_approved', 'active'].includes(p.status)) reno += '<div class="sn-toolbar"><select id="en-co-line" class="sn-select"><option value="">new line…</option>' + R.lines.map(l => '<option value="' + l.id + '">' + enW(l.category) + '</option>').join('') + '</select>'
      + '<input id="en-co-cat" class="sn-input" placeholder="new line category"><input id="en-co-amt" class="sn-input" placeholder="Amount $ (negative to reduce)"><input id="en-co-desc" class="sn-input" placeholder="What"><input id="en-co-reason" class="sn-input sn-grow" placeholder="Why (at least 10 characters)">'
      + '<button class="btn-secondary sn-btn-xs" onclick="enRequestCO(' + pidp + ')">Request change order</button></div>';
    const ev = R.events.map(e => '<tr><td class="nowrap">' + enWhen(e.recorded_at) + '</td><td>' + enW(e.kind) + (e.result ? ' ' + pill(e.result === 'pass' ? 's-signed' : 's-lost', e.result) : '') + '</td><td>' + enEsc(e.title) + (e.evidence_document_id ? ' <span class="sn-fine">doc #' + e.evidence_document_id + '</span>' : '') + '</td></tr>').join('');
    reno += '<h4 style="margin:14px 0 6px">Progress, inspections and photographs</h4>' + (ev ? '<table class="sn-table"><tbody>' + ev + '</tbody></table>' : '<p class="sn-fine">Nothing recorded.</p>');
    if (admin && !['complete', 'cancelled'].includes(p.status)) reno += '<div class="sn-toolbar"><select id="en-ev-kind" class="sn-select">' + enOptions(['milestone', 'inspection', 'progress', 'before_photo', 'after_photo', 'material', 'note'], 'progress') + '</select>'
      + '<input id="en-ev-title" class="sn-input sn-grow" placeholder="What happened"><select id="en-ev-result" class="sn-select"><option value="">result (inspections)</option><option value="pass">pass</option><option value="fail">fail</option></select>' + enDocSelect('en-ev-doc', docs)
      + '<button class="btn-secondary sn-btn-xs" onclick="enRecordEvent(' + pidp + ')">Record</button></div>';
  }

  // ledger
  const lines = R ? R.lines : [];
  const led = g.entries.map(e => '<tr><td class="nowrap">' + enEsc(String(e.occurred_on).slice(0, 10)) + '</td><td>' + enW(e.category) + (e.reverses_id ? ' <span class="sn-fine">reversal of #' + e.reverses_id + '</span>' : '') + '</td><td class="sn-fine">' + enEsc(e.description) + '</td>'
    + '<td class="num">' + (e.direction === 'outflow' ? '−' : '+') + enUsd(Number(e.amount_cents)) + '</td><td class="sn-fine">doc #' + Number(e.evidence_document_id) + '</td><td>'
    + (admin && !e.reverses_id && !g.entries.some(x => Number(x.reverses_id) === Number(e.id)) ? '<button class="btn-secondary sn-btn-xs" onclick="enReverse(' + e.id + ')">Reverse…</button>' : '') + '</td></tr>').join('');
  const ledger = (led ? '<table class="sn-table"><thead><tr><th>Date</th><th>Category</th><th>Description</th><th>Amount</th><th>Evidence</th><th></th></tr></thead><tbody>' + led + '</tbody></table>' : '<p class="sn-fine">No entries.</p>')
    + (admin ? '<div class="sn-toolbar"><select id="en-le-cat" class="sn-select">' + enOptions(['acquisition_price', 'acquisition_cost', 'renovation', 'financing_proceeds', 'financing_cost', 'loan_repayment', 'holding_cost', 'selling_cost', 'refund'], 'holding_cost') + '</select>'
      + '<select id="en-le-line" class="sn-select"><option value="">budget line (renovation)</option>' + lines.map(l => '<option value="' + l.id + '">' + enW(l.category) + '</option>').join('') + '</select>'
      + '<input id="en-le-amt" class="sn-input" placeholder="Amount $"><input id="en-le-date" type="date" class="sn-input" value="' + enToday() + '"><input id="en-le-desc" class="sn-input sn-grow" placeholder="Description">' + enDocSelect('en-le-doc', docs)
      + '<button class="btn-primary sn-btn-xs" onclick="enRecordEntry(' + pid + ',' + id + ')">Record</button></div><input id="en-le-why" class="sn-input" style="width:100%" placeholder="Reason for a reversal (at least 10 characters)">' : '')
    + '<p class="sn-fine">Append-only. Every entry carries its evidence; a mistake is corrected by a reversal, never an edit. Renovation spending above a line\'s approved budget is refused until a change order is approved.</p>';

  // resale
  const D = g.disposition; let sale = '';
  if (!D) sale = admin && !h.disposed_on ? '<button class="btn-secondary sn-btn-xs" onclick="enHoldingAct(\'/estatenex/holdings/' + id + '/disposition\',{})">Prepare the sale</button> <span class="sn-fine">after the renovation is complete</span>' : '<p class="sn-fine">No sale in preparation.</p>';
  else {
    const did = D.id;
    sale += '<p>' + pill(D.status === 'closed' ? 's-signed' : 's-intake', D.status) + (D.list_price_cents ? ' list price ' + enUsd(Number(D.list_price_cents)) + (D.list_price_approved_by ? ' (approved)' : ' (proposed)') : '') + (D.listed_on ? ' · listed ' + enEsc(String(D.listed_on).slice(0, 10)) : '') + (D.gross_sale_cents ? ' · sold for ' + enUsd(Number(D.gross_sale_cents)) : '') + '</p>';
    if (D.status === 'preparing') sale += (admin ? '<div class="sn-toolbar"><input id="en-ds-lp" class="sn-input" placeholder="List price $"><button class="btn-secondary sn-btn-xs" onclick="enHoldingAct(\'/estatenex/dispositions/' + did + '/list-price\',{list_price_cents:enCents(\'en-ds-lp\')})">Propose list price</button></div>' : '')
      + (founder && D.list_price_cents ? '<button class="btn-primary sn-btn-xs" onclick="enHoldingAct(\'/estatenex/dispositions/' + did + '/approve-list-price\',{})">Approve the list price</button>' : '');
    if (D.status === 'list_price_approved' && admin) sale += '<div class="sn-toolbar"><select id="en-ds-broker" class="sn-select en-partner-select"><option value="">broker (approved engagement on this property)…</option></select>' + enDocSelect('en-ds-ldoc', docs, ['listing_agreement']) + '<input id="en-ds-ldate" type="date" class="sn-input" value="' + enToday() + '"><button class="btn-secondary sn-btn-xs" onclick="enHoldingAct(\'/estatenex/dispositions/' + did + '/listed\',{broker_partner_id:Number(enVal(\'en-ds-broker\')),listing_document_id:Number(enVal(\'en-ds-ldoc\')),listed_on:enVal(\'en-ds-ldate\')})">Record the listing</button></div>';
    const offers = g.buyer_offers.map(o => '<tr><td>' + enEsc(o.buyer_label) + '<span class="sn-sub2">' + enW(o.financing) + ' · received ' + enEsc(String(o.received_on).slice(0, 10)) + '</span></td><td class="num">' + enUsd(Number(o.amount_cents)) + '</td><td>' + pill(o.status === 'accepted' ? 's-signed' : ['rejected', 'fell_through', 'withdrawn'].includes(o.status) ? 's-lost' : 's-proposal_sent', o.status) + '</td><td>'
      + (['received', 'countered'].includes(o.status) && founder ? '<button class="btn-primary sn-btn-xs" onclick="enHoldingAct(\'/estatenex/buyer-offers/' + o.id + '/decide\',{decision:\'accepted\'})">Accept</button> <button class="btn-secondary sn-btn-xs" onclick="enHoldingAct(\'/estatenex/buyer-offers/' + o.id + '/decide\',{decision:\'rejected\'})">Reject</button>' : '')
      + (o.status === 'accepted' && admin && D.status === 'under_contract' ? '<button class="btn-secondary sn-btn-xs" onclick="enHoldingAct(\'/estatenex/buyer-offers/' + o.id + '/fell-through\',{note:enVal(\'en-ds-why\')})">Contract fell through</button>' : '') + '</td></tr>').join('');
    if (['listed', 'under_contract', 'closed'].includes(D.status)) sale += '<h4 style="margin:14px 0 6px">Buyer offers</h4>' + (offers ? '<table class="sn-table"><tbody>' + offers + '</tbody></table>' : '<p class="sn-fine">None yet.</p>');
    if (['listed', 'under_contract'].includes(D.status) && admin) sale += '<div class="sn-toolbar"><input id="en-bo-who" class="sn-input" placeholder="Buyer / agent"><input id="en-bo-amt" class="sn-input" placeholder="Offer $"><select id="en-bo-fin" class="sn-select">' + enOptions(['cash', 'conventional', 'fha', 'va', 'other'], 'conventional') + '</select><input id="en-bo-date" type="date" class="sn-input" value="' + enToday() + '">'
      + '<button class="btn-secondary sn-btn-xs" onclick="enHoldingAct(\'/estatenex/dispositions/' + did + '/offers\',{buyer_label:enVal(\'en-bo-who\'),amount_cents:enCents(\'en-bo-amt\'),financing:enVal(\'en-bo-fin\'),received_on:enVal(\'en-bo-date\')})">Record offer</button></div><input id="en-ds-why" class="sn-input" style="width:100%" placeholder="Why a contract fell through (if it does)">';
    if (D.status === 'under_contract' && admin) sale += '<div class="sn-toolbar">' + enDocSelect('en-cl-doc', docs, ['closing_statement']) + '<input id="en-cl-date" type="date" class="sn-input" value="' + enToday() + '"><input id="en-cl-gross" class="sn-input" placeholder="Gross price $"><input id="en-cl-sell" class="sn-input" placeholder="Selling costs $"><input id="en-cl-loan" class="sn-input" placeholder="Loan payoff $"><button class="btn-primary sn-btn-xs" onclick="enHoldingAct(\'/estatenex/dispositions/' + did + '/close\',{closing_document_id:Number(enVal(\'en-cl-doc\')),closed_on:enVal(\'en-cl-date\'),gross_sale_cents:enCents(\'en-cl-gross\'),selling_costs_cents:enCents(\'en-cl-sell\')??0,loan_payoff_cents:enCents(\'en-cl-loan\')??undefined})">Close the sale</button></div>';
  }
  c.innerHTML = '<div class="sn">' + head
    + enPanel('Profit reconciliation', rec, 'actual from the ledger · projected from the underwriting at the price paid')
    + enPanel('Renovation', reno + '<div id="en-rn-msg"></div>', 'founder approves the budget and every change order')
    + enPanel('Investment ledger', ledger + '<div id="en-le-msg"></div>', g.entries.length + ' entries')
    + enPanel('Resale and closing', sale + '<div id="en-hs-msg"></div>', 'founder approves the list price and the accepted offer')
    + enPanel('Professionals on this property', enAssignmentsBlock(g.assignments, { holdingId: id }) + '<div id="en-pa-msg"></div>')
    + enPanel('Evidence documents', '<p class="sn-fine">' + docs.length + ' document(s).</p>' + (admin ? enDocUploader(pid, 'enShowHolding(' + id + ')') : '')) + '</div>';
  enFillPartnerSelect();
};
window.enCreateProject = (hid) => {
  const lines = enVal('en-rn-lines').split('\n').map(s => s.trim()).filter(Boolean).map(s => { const [cat, desc, amt] = s.split(',').map(x => x.trim()); return { category: (cat || '').toLowerCase().replace(/\s+/g, '_'), description: desc, budget_cents: Math.round(Number(String(amt || '').replace(/[$,]/g, '')) * 100) }; });
  return enAct('POST', '/estatenex/holdings/' + hid + '/renovation', { lines }, 'en-rn-msg', () => enShowHolding(hid));
};
window.enReno = (pidp, step, body) => enAct('POST', '/estatenex/renovation/' + pidp + '/' + step, body, 'en-rn-msg', () => enShowHolding(window._enHoldingId));
window.enCO = (id, decision) => enAct('POST', '/estatenex/change-orders/' + id + '/decide', { decision }, 'en-rn-msg', () => enShowHolding(window._enHoldingId));
window.enRequestCO = (pidp) => enAct('POST', '/estatenex/renovation/' + pidp + '/change-orders', { line_id: enVal('en-co-line') ? Number(enVal('en-co-line')) : undefined, new_line_category: enVal('en-co-cat') || undefined, amount_cents: enCents('en-co-amt'), description: enVal('en-co-desc'), reason: enVal('en-co-reason') }, 'en-rn-msg', () => enShowHolding(window._enHoldingId));
window.enRecordEvent = (pidp) => enAct('POST', '/estatenex/renovation/' + pidp + '/events', { kind: enVal('en-ev-kind'), title: enVal('en-ev-title'), result: enVal('en-ev-result') || undefined, evidence_document_id: enVal('en-ev-doc') ? Number(enVal('en-ev-doc')) : undefined }, 'en-rn-msg', () => enShowHolding(window._enHoldingId));
window.enRecordEntry = (pid, hid) => enAct('POST', '/estatenex/ledger', { property_id: pid, holding_id: hid, category: enVal('en-le-cat'), renovation_line_id: enVal('en-le-line') ? Number(enVal('en-le-line')) : undefined, amount_cents: enCents('en-le-amt'), occurred_on: enVal('en-le-date'), description: enVal('en-le-desc'), evidence_document_id: enVal('en-le-doc') ? Number(enVal('en-le-doc')) : undefined }, 'en-le-msg', () => enShowHolding(hid));
window.enReverse = (eid) => enAct('POST', '/estatenex/ledger/' + eid + '/reverse', { reason: enVal('en-le-why') }, 'en-le-msg', () => enShowHolding(window._enHoldingId));
window.enHoldingAct = (path, body) => enAct('POST', path, body, 'en-hs-msg', () => enShowHolding(window._enHoldingId));

const enGuard = (id, title, fn) => (typeof apGuard === 'function' ? apGuard(id, title, fn) : fn);
pages['estatenex-command'] = enGuard('estatenex-command', 'EstateNex', enCommandPage);
pages['estatenex-find'] = enGuard('estatenex-find', 'Find Deals', enFindPage);
pages['estatenex-early'] = enGuard('estatenex-early', 'Early Acquisition', enEarlyPage);
pages['estatenex-sources'] = enGuard('estatenex-sources', 'Source Registry', enSourcesPage);
pages['estatenex-runs'] = enGuard('estatenex-runs', 'Collection History', enRunsPage);
pages['estatenex-import'] = enGuard('estatenex-import', 'Imports', enImportPage);
