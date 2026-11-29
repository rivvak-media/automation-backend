/**
 * Rivvak Media — Self-Contained HTTPS Operations Dashboard (GET /ops)
 * Owner-only Bearer authentication (POST /api/admin/verify-passcode).
 * Desktop + Mobile (390px) responsive. Zero embedded secrets.
 */

'use strict';

function renderOpsDashboardHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Rivvak Media — Operations Command Center</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%230b0d12'/%3E%3Ctext x='16' y='22' text-anchor='middle' font-size='18' font-family='sans-serif' font-weight='700' fill='%2338bdf8'%3ER%3C/text%3E%3C/svg%3E">
<style>
  :root {
    --bg: #0b0d12;
    --panel: #131722;
    --panel2: #191f2e;
    --border: rgba(255,255,255,0.09);
    --text: #f3f5f8;
    --muted: #98a2b3;
    --accent: #38bdf8;
    --green: #10b981;
    --amber: #f59e0b;
    --red: #ef4444;
    --purple: #a78bfa;
    --radius: 12px;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; line-height: 1.45; overflow-x: clip; max-width: 100%; }
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.85em; background: rgba(255,255,255,0.06); padding: 2px 5px; border-radius: 5px; overflow-wrap: anywhere; word-break: break-word; }
  .wrap { max-width: 1320px; width: 100%; margin: 0 auto; padding: 14px; overflow-x: clip; }
  .gate { max-width: 440px; margin: 64px auto; background: var(--panel); border: 1px solid var(--border); border-radius: 16px; padding: 28px; }
  .gate h1 { margin: 0 0 8px; font-size: 1.35rem; }
  .gate p { color: var(--muted); font-size: 0.9rem; margin: 0 0 18px; }
  .input, .select { width: 100%; background: #0d1017; color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; font-size: 0.92rem; }
  .btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 8px 13px; border-radius: 8px; border: 1px solid var(--border); background: var(--panel2); color: var(--text); font-size: 0.84rem; font-weight: 600; cursor: pointer; }
  .btn:hover { border-color: rgba(255,255,255,0.22); }
  .btn--primary { background: #0ea5e9; border-color: #0ea5e9; color: #041019; }
  .btn--danger { background: rgba(239,68,68,0.16); border-color: rgba(239,68,68,0.45); color: #fca5a5; }
  .btn--ok { background: rgba(16,185,129,0.16); border-color: rgba(16,185,129,0.45); color: #6ee7b7; }
  .btn--sm { padding: 5px 9px; font-size: 0.78rem; }
  .topbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; padding: 12px 14px; background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius); margin-bottom: 12px; }
  .topbar__brand { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .topbar__brand strong { font-size: 1rem; letter-spacing: 0.02em; }
  .tabs { display: flex; gap: 6px; overflow-x: auto; -webkit-overflow-scrolling: touch; padding-bottom: 6px; margin-bottom: 14px; }
  .tab { flex: 0 0 auto; padding: 8px 12px; border-radius: 999px; border: 1px solid var(--border); background: var(--panel); color: var(--muted); font-size: 0.82rem; font-weight: 600; cursor: pointer; white-space: nowrap; }
  .tab.is-active { background: var(--accent); color: #041019; border-color: var(--accent); }
  .grid { display: grid; gap: 12px; min-width: 0; max-width: 100%; }
  .grid > * { min-width: 0; max-width: 100%; }
  .grid-2 { grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); }
  .grid-3 { grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); }
  .grid-4 { grid-template-columns: repeat(auto-fit, minmax(165px, 1fr)); }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius); padding: 14px; min-width: 0; max-width: 100%; overflow-wrap: break-word; }
  .card h2, .card h3 { margin: 0 0 8px; font-size: 1rem; }
  .muted { color: var(--muted); font-size: 0.85rem; }
  .kpi { cursor: pointer; transition: border-color 0.15s; }
  .kpi:hover { border-color: var(--accent); }
  .kpi__label { font-size: 0.74rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
  .kpi__val { font-size: 1.55rem; font-weight: 700; margin-top: 4px; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.72rem; font-weight: 700; letter-spacing: 0.03em; border: 1px solid transparent; }
  .b-green { background: rgba(16,185,129,0.16); color: #6ee7b7; border-color: rgba(16,185,129,0.35); }
  .b-amber { background: rgba(245,158,11,0.16); color: #fcd34d; border-color: rgba(245,158,11,0.35); }
  .b-red { background: rgba(239,68,68,0.16); color: #fca5a5; border-color: rgba(239,68,68,0.35); }
  .b-blue { background: rgba(56,189,248,0.16); color: #7dd3fc; border-color: rgba(56,189,248,0.35); }
  .b-muted { background: rgba(148,163,184,0.14); color: #cbd5e1; border-color: rgba(148,163,184,0.28); }
  .row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
  .table-wrap { width: 100%; max-width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }
  table { width: 100%; border-collapse: collapse; font-size: 0.83rem; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { color: var(--muted); font-size: 0.74rem; text-transform: uppercase; letter-spacing: 0.05em; }
  .chip-row { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
  .chip { padding: 5px 10px; border-radius: 999px; border: 1px solid var(--border); background: var(--panel2); color: var(--muted); font-size: 0.78rem; cursor: pointer; }
  .chip.is-active { background: rgba(56,189,248,0.18); color: #7dd3fc; border-color: rgba(56,189,248,0.5); }
  .banner { padding: 10px 12px; border-radius: 8px; border: 1px solid rgba(245,158,11,0.38); background: rgba(245,158,11,0.1); color: #fde68a; font-size: 0.84rem; margin-bottom: 10px; }
  .toast { position: fixed; bottom: 16px; right: 16px; max-width: 340px; background: #111827; border: 1px solid var(--accent); color: var(--text); padding: 10px 14px; border-radius: 10px; font-size: 0.84rem; z-index: 9999; box-shadow: 0 12px 32px rgba(0,0,0,0.45); }
  [hidden] { display: none !important; }
  @media (max-width: 640px) {
    .wrap { padding: 10px; }
    .topbar { padding: 10px; }
    .grid-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .grid-2, .grid-3 { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
<div class="wrap">
  <div id="ops-gate" class="gate">
    <h1>Rivvak Operations Command</h1>
    <p>Owner-only authenticated console. Verify your partner passcode via Render backend to load live agency telemetry, communications, reviews, and approvals.</p>
    <form id="ops-login-form" style="display:grid;gap:10px;">
      <input id="ops-passcode" type="password" class="input" placeholder="Enter owner passcode" autocomplete="current-password" required>
      <button type="submit" class="btn btn--primary">Unlock Operations Console</button>
    </form>
    <div id="ops-login-err" class="muted" style="color:#fca5a5;margin-top:10px;" hidden></div>
  </div>

  <div id="ops-app" hidden>
    <header class="topbar">
      <div class="topbar__brand">
        <strong>RIVVAK OPS</strong>
        <span id="ops-queue-badge" class="badge b-green">QUEUE ACTIVE</span>
        <span id="ops-updated-at" class="muted">Loading...</span>
      </div>
      <div class="row">
        <button type="button" class="btn btn--sm" id="ops-refresh-btn">Refresh All</button>
        <a class="btn btn--sm" href="https://rivvak.com/pages/partner-dashboard" target="_blank" rel="noopener">Shopify Partner Suite</a>
        <button type="button" class="btn btn--sm btn--danger" id="ops-logout-btn">Lock</button>
      </div>
    </header>

    <nav class="tabs" role="tablist" aria-label="Operations Tabs">
      <button type="button" class="tab is-active" data-tab="start">START-HERE &amp; Matrix</button>
      <button type="button" class="tab" data-tab="today">A. Today</button>
      <button type="button" class="tab" data-tab="clients">B. Clients</button>
      <button type="button" class="tab" data-tab="leads">C. Leads &amp; Pipeline</button>
      <button type="button" class="tab" data-tab="demos">D. Demo Library</button>
      <button type="button" class="tab" data-tab="comms">E. Vapi &amp; Email</button>
      <button type="button" class="tab" data-tab="jobs">F. Agents, Jobs &amp; PC</button>
      <button type="button" class="tab" data-tab="google">G. Google Performance</button>
      <button type="button" class="tab" data-tab="approvals">H. Approvals &amp; Audit</button>
    </nav>

    <main id="ops-main"></main>
  </div>
</div>
<div id="ops-toast" class="toast" hidden></div>

<script>
(function(){
  const TOKEN_KEY = 'rivvak_ops_bearer';
  let state = { tab: 'start', dashboard: null, google: null, googleProp: 'rivvak.com', googleRange: '30d', leadView: 'all', clientQuery: '', commView: 'all' };

  const $ = (s) => document.querySelector(s);
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const toast = (msg) => {
    const el = $('#ops-toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(window.__opsToastT);
    window.__opsToastT = setTimeout(() => { el.hidden = true; }, 3500);
  };
  const badgeClass = (st) => {
    const s = String(st || '').toUpperCase();
    if (['LIVE AND VERIFIED','CONNECTED','LIVE','PASS','EXECUTED','APPROVED','COMPLETED','PRODUCTION'].includes(s)) return 'b-green';
    if (['PARTIAL','STALE','WARN','PENDING','PRIVATE PREVIEW','STAGING','TESTED LOCALLY','READY IN PRIVATE PREVIEW','QUEUED','PAUSED'].includes(s)) return 'b-amber';
    if (['DISCONNECTED','AUTH REQUIRED','BLOCKED','FAIL','FAILED','BOUNCED','REJECTED','LOCAL'].includes(s)) return 'b-red';
    return 'b-muted';
  };
  const getToken = () => sessionStorage.getItem(TOKEN_KEY) || '';
  async function api(path, opts = {}) {
    const res = await fetch(path, {
      ...opts,
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + getToken(),
        ...(opts.headers || {}),
      },
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      sessionStorage.removeItem(TOKEN_KEY);
      $('#ops-app').hidden = true;
      $('#ops-gate').hidden = false;
      throw new Error('Session expired — please sign in again');
    }
    return { status: res.status, data };
  }

  async function loadAll() {
    const [dashRes, gRes] = await Promise.all([
      api('/api/admin/ops/dashboard'),
      api('/api/admin/google-performance?property=' + encodeURIComponent(state.googleProp) + '&range=' + encodeURIComponent(state.googleRange)),
    ]);
    state.dashboard = dashRes.data;
    state.google = gRes.data;
    const paused = Boolean(state.dashboard?.today?.queuePaused);
    const qb = $('#ops-queue-badge');
    qb.textContent = paused ? 'QUEUE PAUSED' : 'QUEUE ACTIVE';
    qb.className = 'badge ' + (paused ? 'b-amber' : 'b-green');
    $('#ops-updated-at').textContent = 'Synced ' + new Date(state.dashboard.generatedAt).toLocaleTimeString();
    render();
  }

  function switchTab(t) {
    state.tab = t;
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('is-active', b.dataset.tab === t));
    render();
  }

  function render() {
    const d = state.dashboard;
    if (!d) return;
    const root = $('#ops-main');
    if (state.tab === 'start') {
      root.innerHTML = \`
        <div class="grid" style="gap:14px;">
          <div class="card">
            <div class="row"><h2>\${esc(d.startHere.headline)}</h2><span class="badge b-green">OWNER-ONLY AUTH</span></div>
            <p class="muted">Daily automated cycle: <code>\${esc(d.startHere.dailySchedule)}</code></p>
            <div class="chip-row">\${d.startHere.discordCommands.map((c) => '<code>' + esc(c) + '</code>').join(' ')}</div>
            <ul class="muted" style="margin:6px 0 0;padding-left:18px;">\${d.startHere.safetyBoundaries.map((b) => '<li>' + esc(b) + '</li>').join('')}</ul>
          </div>
          <div class="card">
            <h3>Evidence Matrix</h3>
            <div class="table-wrap"><table><thead><tr><th>System Area</th><th>Status</th><th>Verified Evidence</th></tr></thead><tbody>
              \${d.evidenceMatrix.map((e) => '<tr><td><strong>' + esc(e.area) + '</strong></td><td><span class="badge ' + badgeClass(e.status) + '">' + esc(e.status) + '</span></td><td class="muted">' + esc(e.evidence) + '</td></tr>').join('')}
            </tbody></table></div>
          </div>
          <div class="card">
            <h3>Integration Connection Matrix</h3>
            <div class="table-wrap"><table><thead><tr><th>Integration</th><th>Status</th><th>Account / Property</th><th>Freshness</th><th>Scope &amp; Reconnect Action</th></tr></thead><tbody>
              \${d.integrationMatrix.map((m) => '<tr><td><strong>' + esc(m.name) + '</strong></td><td><span class="badge ' + badgeClass(m.status) + '">' + esc(m.status) + '</span></td><td>' + esc(m.accountOrProperty) + '</td><td><span class="badge ' + badgeClass(m.freshness?.label) + '">' + esc(m.freshness?.label || 'UNKNOWN') + '</span></td><td class="muted">' + esc(m.scope) + (m.error ? '<br><span style="color:#fca5a5;">' + esc(m.error) + '</span>' : '') + '<br><small>Action: ' + esc(m.reconnectAction) + '</small></td></tr>').join('')}
            </tbody></table></div>
          </div>
        </div>\`;
    } else if (state.tab === 'today') {
      const c = d.today.counters;
      const chg = d.today.whatChangedSinceYesterday;
      root.innerHTML = \`
        <div class="grid" style="gap:14px;">
          \${d.today.staleSources.length ? '<div class="banner"><strong>Stale / Unconfigured Sources (' + d.today.staleSources.length + '):</strong> ' + d.today.staleSources.map((s) => esc(s.name) + ' (' + esc(s.status) + ')').join(' &bull; ') + '</div>' : ''}
          <div class="grid grid-4">
            <div class="card kpi" data-jump="clients"><div class="kpi__label">Active Clients</div><div class="kpi__val">\${c.activeClients}</div></div>
            <div class="card kpi" data-jump="leads"><div class="kpi__label">Warm Previews</div><div class="kpi__val">\${c.warmLeads}</div></div>
            <div class="card kpi" data-jump="leads"><div class="kpi__label">Public Leads</div><div class="kpi__val">\${c.publicLeads}</div></div>
            <div class="card kpi" data-jump="demos"><div class="kpi__label">Share-Ready Demos</div><div class="kpi__val">\${c.demosShareReady} / \${c.demosTotal}</div></div>
            <div class="card kpi" data-jump="comms"><div class="kpi__label">Active Vapi Calls</div><div class="kpi__val">\${c.activeVapiCalls}</div></div>
            <div class="card kpi" data-jump="comms"><div class="kpi__label">Unmatched Emails</div><div class="kpi__val">\${c.unmatchedEmails}</div></div>
            <div class="card kpi" data-jump="jobs"><div class="kpi__label">Queued Jobs</div><div class="kpi__val">\${c.queuedJobs}</div></div>
            <div class="card kpi" data-jump="approvals"><div class="kpi__label">Pending Approvals</div><div class="kpi__val">\${c.pendingApprovals}</div></div>
          </div>
          <div class="card">
            <h3>What Changed Since Yesterday (24h Window)</h3>
            <div class="grid grid-4" style="margin-bottom:10px;">
              <div><span class="muted">New Public Leads:</span> <strong>\${chg.newPublicLeads}</strong></div>
              <div><span class="muted">Vapi Calls:</span> <strong>\${chg.vapiCalls}</strong></div>
              <div><span class="muted">Email Events:</span> <strong>\${chg.emailEvents}</strong></div>
              <div><span class="muted">Site Reviews:</span> <strong>\${chg.siteReviewsRun}</strong></div>
            </div>
            \${chg.recentEvents.length ? '<ul class="muted" style="padding-left:18px;margin:0;">' + chg.recentEvents.map((e) => '<li><code>' + esc(e.action) + '</code> ' + esc(e.summary) + ' <small>(' + esc(e.at) + ')</small></li>').join('') + '</ul>' : '<p class="muted">No audit mutations recorded in the last 24h.</p>'}
          </div>
        </div>\`;
      root.querySelectorAll('[data-jump]').forEach((el) => el.addEventListener('click', () => switchTab(el.dataset.jump)));
    } else if (state.tab === 'clients') {
      const q = state.clientQuery.toLowerCase();
      const filtered = d.clients.filter((cl) => !q || (cl.business + ' ' + cl.slug + ' ' + cl.owner).toLowerCase().includes(q));
      root.innerHTML = \`
        <div class="card" style="margin-bottom:12px;">
          <input id="ops-client-search" class="input" type="search" placeholder="Search clients by business, slug, or owner..." value="\${esc(state.clientQuery)}">
        </div>
        <div class="grid grid-2">
          \${filtered.map((cl) => \`
            <div class="card">
              <div class="row"><h3>\${esc(cl.business)}</h3><span class="badge b-green">\${esc(cl.status)}</span></div>
              <p class="muted">Slug: <code>\${esc(cl.slug)}</code> &bull; Owner: \${esc(cl.owner || 'n/a')} &bull; Email: \${esc(cl.email || 'Unlinked')}</p>
              <p class="muted">Repo: <code>\${esc(cl.repo || 'n/a')}</code></p>
              \${cl.unlinkedProperties.length ? '<div style="margin:8px 0;"><span class="badge b-amber">UNLINKED: ' + esc(cl.unlinkedProperties.join(', ')) + '</span></div>' : ''}
              <p class="muted">Last Review: \${cl.lastReview ? '<span class="badge ' + badgeClass(cl.lastReview.status) + '">' + esc(cl.lastReview.status.toUpperCase()) + ' (' + cl.lastReview.issueCount + ' issues)</span>' : 'Not reviewed yet'}</p>
              <div class="row" style="justify-content:flex-start;margin-top:10px;">
                \${cl.liveSite ? '<a class="btn btn--sm" href="' + esc(cl.liveSite) + '" target="_blank" rel="noopener">Open Site</a>' : ''}
                \${cl.demoUrl ? '<a class="btn btn--sm btn--primary" href="' + esc(cl.demoUrl) + '" target="_blank" rel="noopener">Open Preview</a>' : ''}
                <button type="button" class="btn btn--sm" data-run-review="\${esc(cl.demoUrl || cl.liveSite)}" data-label="\${esc(cl.business)}">Run Review</button>
                <button type="button" class="btn btn--sm" data-queue-fix="\${esc(cl.slug)}" data-label="\${esc(cl.business)}">Queue Fix</button>
                <button type="button" class="btn btn--sm btn--ok" data-req-release="\${esc(cl.slug)}" data-label="\${esc(cl.business)}">Request Release</button>
              </div>
            </div>\`).join('')}
        </div>\`;
      $('#ops-client-search').addEventListener('input', (e) => { state.clientQuery = e.target.value; render(); });
      root.querySelectorAll('[data-run-review]').forEach((b) => b.addEventListener('click', async () => {
        toast('Running review on ' + b.dataset.label + '...');
        await api('/api/admin/reviews/run', { method: 'POST', body: JSON.stringify({ url: b.dataset.runReview, label: b.dataset.label }) });
        await loadAll();
        toast('Review completed for ' + b.dataset.label);
      }));
      root.querySelectorAll('[data-queue-fix]').forEach((b) => b.addEventListener('click', async () => {
        await api('/api/admin/jobs', { method: 'POST', body: JSON.stringify({ type: 'queue_fix', clientSlug: b.dataset.queueFix, property: b.dataset.label, title: 'Fix review items for ' + b.dataset.label }) });
        await loadAll();
        toast('Queued allowlisted fix job for ' + b.dataset.label);
      }));
      root.querySelectorAll('[data-req-release]').forEach((b) => b.addEventListener('click', async () => {
        await api('/api/admin/approvals', { method: 'POST', body: JSON.stringify({ clientSlug: b.dataset.reqRelease, property: b.dataset.label, title: 'Authorized Production Release — ' + b.dataset.label, changeSummary: 'Promote verified preview changes after QA review', why: 'Owner requested client release approval' }) });
        await loadAll();
        switchTab('approvals');
        toast('Created approval request for ' + b.dataset.label);
      }));
    } else if (state.tab === 'leads') {
      const p = d.pipeline;
      const views = [
        ['all', 'All (' + p.total + ')'],
        ['warm_leads', 'Warm Leads (' + p.savedViewCounts.warm_leads + ')'],
        ['follow_up_due', 'Follow-up Due (' + p.savedViewCounts.follow_up_due + ')'],
        ['preview_requested', 'Preview Requested (' + p.savedViewCounts.preview_requested + ')'],
        ['preview_delivered', 'Preview Delivered (' + p.savedViewCounts.preview_delivered + ')'],
        ['awaiting_owner', 'Awaiting Owner (' + p.savedViewCounts.awaiting_owner + ')'],
      ];
      const rows = p.leads.filter((l) => state.leadView === 'all' || (l.savedViews || []).includes(state.leadView));
      root.innerHTML = \`
        <div class="card">
          <div class="row" style="margin-bottom:10px;">
            <h3>Leads &amp; Warm Pipeline</h3>
            <span class="badge b-muted">DNC Suppressed: \${p.dncCount}</span>
          </div>
          <div class="chip-row">\${views.map(([k, lbl]) => '<button type="button" class="chip ' + (state.leadView === k ? 'is-active' : '') + '" data-lv="' + k + '">' + esc(lbl) + '</button>').join('')}</div>
          <div class="table-wrap"><table><thead><tr><th>Business</th><th>Contact / Email</th><th>Status</th><th>Source</th><th>Demo</th></tr></thead><tbody>
            \${rows.map((r) => '<tr><td><strong>' + esc(r.business) + '</strong>' + (r.dnc ? ' <span class="badge b-red">DNC</span>' : '') + '</td><td class="muted">' + esc(r.email || r.phone || 'n/a') + '</td><td><span class="badge ' + badgeClass(r.status) + '">' + esc(r.status) + '</span></td><td class="muted">' + esc(r.source) + '</td><td>' + (r.demoUrl ? '<a href="' + esc(r.demoUrl) + '" target="_blank" rel="noopener">Open</a>' : '—') + '</td></tr>').join('')}
          </tbody></table></div>
        </div>\`;
      root.querySelectorAll('[data-lv]').forEach((b) => b.addEventListener('click', () => { state.leadView = b.dataset.lv; render(); }));
    } else if (state.tab === 'demos') {
      root.innerHTML = \`
        <div class="card">
          <div class="row" style="margin-bottom:10px;"><h3>Demo &amp; Website Library (\${d.demos.length})</h3><span class="muted">LOCAL previews are never Share-ready</span></div>
          <div class="table-wrap"><table><thead><tr><th>Name</th><th>Environment</th><th>Share-Ready Gate</th><th>Last Review</th><th>Actions</th></tr></thead><tbody>
            \${d.demos.map((dm) => '<tr><td><strong>' + esc(dm.label) + '</strong><br><small class="muted">' + esc(dm.category) + '</small></td><td><span class="badge ' + badgeClass(dm.environment) + '">' + esc(dm.environment) + '</span></td><td>' + (dm.shareReady ? '<span class="badge b-green">SHARE-READY</span>' : '<span class="badge b-amber">UNVERIFIED / BLOCKED</span>') + '<br><small class="muted">' + esc(dm.shareReadyReason) + '</small></td><td class="muted">' + (dm.lastReview ? esc(dm.lastReview.status.toUpperCase() + ' HTTP ' + dm.lastReview.httpStatus) : 'Not run') + '</td><td><a class="btn btn--sm" href="' + esc(dm.url) + '" target="_blank" rel="noopener">Open</a> <button type="button" class="btn btn--sm btn--primary" data-rev-demo="' + esc(dm.url) + '" data-label="' + esc(dm.label) + '">Verify</button></td></tr>').join('')}
          </tbody></table></div>
        </div>\`;
      root.querySelectorAll('[data-rev-demo]').forEach((b) => b.addEventListener('click', async () => {
        toast('Verifying ' + b.dataset.label + '...');
        await api('/api/admin/reviews/run', { method: 'POST', body: JSON.stringify({ url: b.dataset.revDemo, label: b.dataset.label }) });
        await loadAll();
        toast('Verified ' + b.dataset.label);
      }));
    } else if (state.tab === 'comms') {
      const v = d.communications.vapi;
      const e = d.communications.email;
      root.innerHTML = \`
        <div class="grid" style="gap:14px;">
          <div class="card">
            <div class="row"><h3>Vapi Live Call Status</h3><div><span class="badge \${badgeClass(v.status)}">\${esc(v.status)}</span> <span class="badge \${badgeClass(v.freshness?.label)}">\${esc(v.freshness?.label || 'UNKNOWN')}</span> <button type="button" class="btn btn--sm btn--primary" id="ops-sync-vapi">Sync Vapi</button></div></div>
            <div class="banner" style="margin-top:8px;">\${esc(v.audioMonitoringNote)}</div>
            <p class="muted">Active Calls: <strong>\${v.activeCalls.length}</strong> &bull; Total Tracked: <strong>\${v.total}</strong></p>
            <div class="table-wrap"><table><thead><tr><th>Call ID</th><th>Status</th><th>Assistant</th><th>Customer</th><th>Outcome / Reason</th></tr></thead><tbody>
              \${v.calls.length ? v.calls.map((c) => '<tr><td><code>' + esc(c.callId.slice(0,12)) + '</code></td><td><span class="badge ' + badgeClass(c.status) + '">' + esc(c.status) + '</span></td><td>' + esc(c.assistantName || c.assistantId || 'n/a') + '</td><td class="muted">' + esc(c.customerNumber || 'n/a') + '</td><td class="muted">' + esc(c.endedReason || c.outcome || '—') + '</td></tr>').join('') : '<tr><td colspan="5" class="muted">No calls synced yet. Click Sync Vapi or configure VAPI_API_KEY.</td></tr>'}
            </tbody></table></div>
          </div>
          <div class="card">
            <div class="row"><h3>PrivateEmail Communications (INBOX + Sent)</h3><div><span class="badge \${badgeClass(e.status)}">\${esc(e.status)}</span> <span class="badge \${badgeClass(e.freshness?.label)}">\${esc(e.freshness?.label || 'UNKNOWN')}</span> <button type="button" class="btn btn--sm btn--primary" id="ops-sync-email">Sync Email</button></div></div>
            <div class="chip-row" style="margin-top:8px;">
              <span class="badge b-blue">In Sent: \${e.countsByStatus.in_sent}</span>
              <span class="badge b-green">Delivered: \${e.countsByStatus.delivered}</span>
              <span class="badge b-green">Replied: \${e.countsByStatus.replied}</span>
              <span class="badge b-red">Bounced: \${e.countsByStatus.bounced}</span>
              <span class="badge b-amber">Unmatched Bucket: \${e.unmatchedCount}</span>
            </div>
            <div class="table-wrap"><table><thead><tr><th>Folder</th><th>Status</th><th>Match</th><th>Counterparty</th><th>Subject</th></tr></thead><tbody>
              \${e.messages.length ? e.messages.slice(0,25).map((m) => '<tr><td><code>' + esc(m.folder) + '</code></td><td><span class="badge ' + badgeClass(m.status) + '">' + esc(m.status) + '</span></td><td>' + (m.unmatched ? '<span class="badge b-amber">UNMATCHED</span>' : '<span class="badge b-green">' + esc(m.entityName || 'Matched') + '</span>') + '</td><td class="muted">' + esc(m.counterparty || m.from) + '</td><td>' + esc(m.subject) + '</td></tr>').join('') : '<tr><td colspan="5" class="muted">Click Sync Email to load read-only INBOX + Sent history.</td></tr>'}
            </tbody></table></div>
          </div>
        </div>\`;
      $('#ops-sync-vapi').addEventListener('click', async () => { toast('Reconciling Vapi calls...'); await api('/api/admin/vapi/calls?refresh=1'); await loadAll(); toast('Vapi sync complete'); });
      $('#ops-sync-email').addEventListener('click', async () => { toast('Syncing PrivateEmail INBOX + Sent...'); await api('/api/admin/communications?refresh=1'); await loadAll(); toast('Email sync complete'); });
    } else if (state.tab === 'jobs') {
      const aj = d.agentsAndJobs;
      const pc = aj.pcStatus;
      root.innerHTML = \`
        <div class="grid" style="gap:14px;">
          <div class="card">
            <div class="row">
              <h3>Allowlisted Job Queue Controls</h3>
              <div class="row">
                <button type="button" class="btn btn--sm \${aj.queuePaused ? 'btn--ok' : 'btn--danger'}" id="ops-toggle-pause">\${aj.queuePaused ? 'Resume Background Jobs' : 'Pause Background Jobs'}</button>
              </div>
            </div>
            <p class="muted">Safety boundary: Pause suspends background ops jobs only. Live customer overlays, lead intake, and webhooks remain active.</p>
            <div class="grid grid-3" style="margin-top:10px;">
              \${aj.workers.map((w) => '<div class="card" style="background:var(--panel2);"><strong>' + esc(w.name) + '</strong><br><small class="muted">Model: ' + esc(w.model) + '</small><br><span class="badge ' + badgeClass(w.status) + '" style="margin-top:6px;">' + esc(w.status) + '</span></div>').join('')}
            </div>
          </div>
          <div class="card">
            <div class="row"><h3>PC Telemetry (Hardware &amp; Rivvak Jobs Only)</h3><button type="button" class="btn btn--sm" id="ops-refresh-pc">Refresh PC</button></div>
            \${pc ? '<div class="grid grid-4" style="margin-top:8px;"><div><span class="muted">CPU</span><br><strong>' + esc(pc.cpu?.percent ?? 'n/a') + '%</strong></div><div><span class="muted">RAM</span><br><strong>' + esc(pc.ram?.usedGb ?? '?') + ' / ' + esc(pc.ram?.totalGb ?? '?') + ' GB (' + esc(pc.ram?.percent ?? '?') + '%)</strong></div><div><span class="muted">Disk (' + esc(pc.disk?.drive || 'C:') + ')</span><br><strong>' + esc(pc.disk?.percent ?? '?') + '% (' + esc(pc.disk?.freeGb ?? '?') + ' GB free)</strong></div><div><span class="muted">GPU</span><br><strong>' + esc(pc.gpu?.gpus?.[0]?.name || 'None') + '</strong></div></div>' : '<p class="muted">No PC heartbeat yet. Run <code>python scratch/rivvak_pc_agent.py --push-url &lt;backend&gt;</code>.</p>'}
          </div>
          <div class="card">
            <h3>Jobs (\${aj.jobs.length})</h3>
            <div class="table-wrap"><table><thead><tr><th>Job</th><th>Property</th><th>Status</th><th>Retries</th><th>Allowlisted Actions</th></tr></thead><tbody>
              \${aj.jobs.length ? aj.jobs.map((j) => '<tr><td><strong>' + esc(j.title) + '</strong><br><small class="muted">' + esc(j.type) + '</small></td><td>' + esc(j.property) + '</td><td><span class="badge ' + badgeClass(j.status) + '">' + esc(j.status) + '</span></td><td>' + esc(j.retries) + '</td><td><button class="btn btn--sm" data-jact="pause" data-jid="' + esc(j.id) + '">Pause</button> <button class="btn btn--sm" data-jact="resume" data-jid="' + esc(j.id) + '">Resume</button> <button class="btn btn--sm" data-jact="retry" data-jid="' + esc(j.id) + '">Retry</button> <button class="btn btn--sm btn--danger" data-jact="cancel" data-jid="' + esc(j.id) + '">Cancel</button></td></tr>').join('') : '<tr><td colspan="5" class="muted">No background jobs queued yet.</td></tr>'}
            </tbody></table></div>
          </div>
        </div>\`;
      $('#ops-toggle-pause').addEventListener('click', async () => {
        await api('/api/admin/jobs/queue-control', { method: 'POST', body: JSON.stringify({ paused: !aj.queuePaused }) });
        await loadAll();
        toast(!aj.queuePaused ? 'Background queue paused (live customer traffic untouched)' : 'Background queue resumed');
      });
      $('#ops-refresh-pc').addEventListener('click', async () => { await api('/api/admin/pc-status'); await loadAll(); toast('PC status refreshed'); });
      root.querySelectorAll('[data-jact]').forEach((b) => b.addEventListener('click', async () => {
        await api('/api/admin/jobs/' + encodeURIComponent(b.dataset.jid) + '/' + b.dataset.jact, { method: 'POST', body: '{}' });
        await loadAll();
      }));
    } else if (state.tab === 'google') {
      const g = state.google || { availableProperties: [], panels: {}, releaseAnnotations: [] };
      const p = g.panels || {};
      const renderPanel = (panel) => \`
        <div class="card">
          <div class="row"><h3>\${esc(panel.source)}</h3><span class="badge \${badgeClass(panel.status)}">\${esc(panel.status)}</span></div>
          <p class="muted">Property: <code>\${esc(panel.propertyId || panel.locationId || 'Unlinked')}</code></p>
          <p class="muted">Range: \${esc(panel.dateRange?.startDate)} to \${esc(panel.dateRange?.endDate)} &bull; Last Data: \${esc(panel.lastAvailableDate || 'Unavailable')}</p>
          \${panel.metrics ? '<div class="grid grid-2" style="margin:8px 0;">' + Object.entries(panel.metrics).map(([k, v]) => '<div style="background:var(--panel2);padding:8px;border-radius:8px;"><div class="kpi__label">' + esc(k) + '</div><strong>' + esc(v) + '</strong></div>').join('') + '</div>' : '<div class="banner">Not connected for this property — missing connection is NOT reported as 0 clicks/sessions.</div>'}
          <p class="muted"><small>\${esc(panel.delayNotice || '')}</small></p>
        </div>\`;
      root.innerHTML = \`
        <div class="card" style="margin-bottom:12px;">
          <div class="row">
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <select id="ops-g-prop" class="select" style="width:auto;">\${(g.availableProperties || []).map((ap) => '<option value="' + esc(ap.id) + '"' + (ap.id === state.googleProp ? ' selected' : '') + '>' + esc(ap.label) + '</option>').join('')}</select>
              <select id="ops-g-range" class="select" style="width:auto;"><option value="7d" \${state.googleRange==='7d'?'selected':''}>7d</option><option value="30d" \${state.googleRange==='30d'?'selected':''}>30d</option><option value="90d" \${state.googleRange==='90d'?'selected':''}>90d</option></select>
            </div>
            <span class="muted">\${esc(g.mergedScorePolicy || '')}</span>
          </div>
        </div>
        <div class="grid grid-3">
          \${p.gsc ? renderPanel(p.gsc) : ''}
          \${p.ga4 ? renderPanel(p.ga4) : ''}
          \${p.gbp ? renderPanel(p.gbp) : ''}
        </div>
        <div class="card" style="margin-top:12px;">
          <h3>Release Annotations</h3>
          \${(g.releaseAnnotations || []).length ? '<ul class="muted" style="padding-left:18px;margin:0;">' + g.releaseAnnotations.map((a) => '<li><code>' + esc(a.date) + '</code> ' + esc(a.label) + '</li>').join('') + '</ul>' : '<p class="muted">No release annotations for this property.</p>'}
        </div>\`;
      $('#ops-g-prop').addEventListener('change', async (e) => { state.googleProp = e.target.value; await loadAll(); });
      $('#ops-g-range').addEventListener('change', async (e) => { state.googleRange = e.target.value; await loadAll(); });
    } else if (state.tab === 'approvals') {
      root.innerHTML = \`
        <div class="grid" style="gap:14px;">
          <div class="card">
            <h3>Approvals Ledger (Idempotent with Discord <code>APPROVE &lt;id&gt;</code>)</h3>
            <div class="table-wrap"><table><thead><tr><th>Request ID</th><th>Change &amp; Property</th><th>Why / Cost / Rollback</th><th>Status &amp; Actor</th><th>Decision</th></tr></thead><tbody>
              \${d.approvals.length ? d.approvals.map((a) => '<tr><td><code>' + esc(a.requestId) + '</code></td><td><strong>' + esc(a.title) + '</strong><br><small class="muted">' + esc(a.property) + ' — ' + esc(a.changeSummary) + '</small></td><td class="muted">' + esc(a.why) + '<br><small>Cost: ' + esc(a.cost) + ' | Rollback: ' + esc(a.rollback) + '</small></td><td><span class="badge ' + badgeClass(a.status) + '">' + esc(a.status) + '</span><br><small class="muted">Req: ' + esc(a.requestedBy) + (a.approvedBy ? ' | App: ' + esc(a.approvedBy) + ' via ' + esc(a.approvedVia) : '') + '</small></td><td>' + (a.status === 'pending' ? '<button class="btn btn--sm btn--ok" data-dec="approve" data-rid="' + esc(a.requestId) + '">Approve</button> <button class="btn btn--sm btn--danger" data-dec="reject" data-rid="' + esc(a.requestId) + '">Reject</button>' : '<span class="muted">Finalized (x' + esc(a.executionCount) + ')</span>') + '</td></tr>').join('') : '<tr><td colspan="5" class="muted">No approval requests yet. Create one from Tab B (Clients).</td></tr>'}
            </tbody></table></div>
          </div>
          <div class="card">
            <h3>Audit History (\${d.auditLog.length})</h3>
            <div class="table-wrap"><table><thead><tr><th>Time</th><th>Actor / Channel</th><th>Action</th><th>Summary</th></tr></thead><tbody>
              \${d.auditLog.slice(0,30).map((al) => '<tr><td class="muted">' + esc(al.at) + '</td><td>' + esc(al.actor) + ' <small class="muted">(' + esc(al.channel) + ')</small></td><td><code>' + esc(al.action) + '</code></td><td>' + esc(al.summary) + '</td></tr>').join('')}
            </tbody></table></div>
          </div>
        </div>\`;
      root.querySelectorAll('[data-dec]').forEach((b) => b.addEventListener('click', async () => {
        const res = await api('/api/admin/approvals/' + encodeURIComponent(b.dataset.rid) + '/decide', {
          method: 'POST',
          body: JSON.stringify({ decision: b.dataset.dec, channel: 'dashboard', actor: 'owner' }),
        });
        await loadAll();
        toast(res.data?.idempotent ? 'Already finalized (idempotent)' : ('Approval ' + b.dataset.rid + ' ' + b.dataset.dec + 'd'));
      }));
    }
  }

  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
  $('#ops-refresh-btn').addEventListener('click', () => loadAll().then(() => toast('Refreshed live telemetry')));
  $('#ops-logout-btn').addEventListener('click', () => {
    sessionStorage.removeItem(TOKEN_KEY);
    $('#ops-app').hidden = true;
    $('#ops-gate').hidden = false;
  });
  $('#ops-login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pass = $('#ops-passcode').value.trim();
    const errEl = $('#ops-login-err');
    errEl.hidden = true;
    try {
      const res = await fetch('/api/admin/verify-passcode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: pass }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || !j.ok) {
        errEl.textContent = j.error || 'Invalid passcode';
        errEl.hidden = false;
        return;
      }
      sessionStorage.setItem(TOKEN_KEY, pass);
      $('#ops-passcode').value = '';
      $('#ops-gate').hidden = true;
      $('#ops-app').hidden = false;
      await loadAll();
    } catch (err) {
      errEl.textContent = err.message || 'Verification failed';
      errEl.hidden = false;
    }
  });

  if (getToken()) {
    $('#ops-gate').hidden = true;
    $('#ops-app').hidden = false;
    loadAll().catch(() => {});
  }
})();
</script>
</body>
</html>`;
}

module.exports = { renderOpsDashboardHtml };
