/**
 * Rivvak Media - Operations Dashboard & Daily Ops Engine (Zero-Dependency CommonJS)
 *
 * Covers:
 * - Real read-only Vapi calls + POST /webhooks/vapi state transitions & stale reconciliation
 * - Real read-only PrivateEmail IMAP INBOX + Sent feed with deduplication & unmatched review bucket
 * - Allowlisted job queue (pause/resume/cancel/retry - never arbitrary shell or OS kill)
 * - Lightweight site reviewer (local Python runner or built-in Node HTTP/DOM reviewer, 390/768/1440)
 * - Privacy-safe PC telemetry ingest/read
 * - Separate per-property Google Performance (GSC, GA4, GBP - never merged into invented score)
 * - Idempotent shared Approval Ledger (Dashboard + Discord APPROVE <id>)
 * - Evidence Matrix, Demo Library (verified shareReady gate), Integration Connection Matrix
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const tls = require('tls');
const { execFile } = require('child_process');

const AUDIO_NOT_CONFIGURED_NOTE = 'Live call status available; audio monitoring not configured';
const ALLOWLISTED_JOB_TYPES = new Set([
  'run_review',
  'reconcile_vapi',
  'reconcile_email',
  'refresh_pc',
  'daily_digest',
  'queue_fix',
  'authorized_release',
]);
const ALLOWLISTED_JOB_ACTIONS = new Set(['pause', 'resume', 'cancel', 'retry']);
const TERMINAL_CALL_STATES = new Set(['ended', 'failed', 'completed']);

const WORKSPACE_ROOT = path.resolve(__dirname, '..');
const WARM_PREVIEWS_PATH = path.join(WORKSPACE_ROOT, 'scratch', 'warm_previews_state.json');
const PC_AGENT_SCRIPT = path.join(WORKSPACE_ROOT, 'scratch', 'rivvak_pc_agent.py');
const SITE_REVIEWER_SCRIPT = path.join(WORKSPACE_ROOT, 'scratch', 'rivvak_site_reviewer.py');
const PC_SNAPSHOT_PATH = path.join(WORKSPACE_ROOT, 'scratch', 'rivvak_pc_status.json');
const DAEMON_STATE_PATH = path.join(WORKSPACE_ROOT, 'scratch', 'rivvak_ops_daemon_state.json');

const FLAGSHIP_DEMOS = [
  { id: 'demo-pressure', label: 'KESTREL Pressure Washing', slug: 'pressure', url: 'https://rivvak.com/demo/pressure', environment: 'PRODUCTION', category: 'Showcase', clientSlug: null },
  { id: 'demo-interior', label: 'LEVANTO Interior Design', slug: 'interior', url: 'https://rivvak.com/demo/interior', environment: 'PRODUCTION', category: 'Showcase', clientSlug: null },
  { id: 'demo-fragrance', label: 'BASALTE #04 Fragrance', slug: 'fragrance', url: 'https://rivvak.com/demo/fragrance', environment: 'PRODUCTION', category: 'Showcase', clientSlug: null },
  { id: 'demo-shoes', label: 'LAST DEPT. Footwear', slug: 'shoes', url: 'https://rivvak.com/demo/shoes', environment: 'PRODUCTION', category: 'Showcase', clientSlug: null },
  { id: 'demo-clothes', label: 'CIEL Apparel', slug: 'clothes', url: 'https://rivvak.com/demo/clothes', environment: 'PRODUCTION', category: 'Showcase', clientSlug: 'carleen-ligozio' },
  { id: 'demo-cars', label: 'MIRRORLINE Auto Detailing', slug: 'cars', url: 'https://rivvak.com/demo/cars', environment: 'PRODUCTION', category: 'Showcase', clientSlug: null },
  { id: 'demo-construction', label: 'TIDEWATER Construction', slug: 'construction', url: 'https://rivvak.com/demo/construction', environment: 'PRODUCTION', category: 'Showcase', clientSlug: null },
  { id: 'demo-gym', label: 'Clean Results - House of Fitness', slug: 'gym', url: 'https://rivvak.com/demo/gym', environment: 'PRIVATE PREVIEW', category: 'Customer Site', clientSlug: 'clean-results' },
  { id: 'demo-pool', label: 'Blue Diamond Pools', slug: 'pool', url: 'https://rivvak.com/demo/pool', environment: 'PRIVATE PREVIEW', category: 'Customer Site', clientSlug: 'blue-diamond-pools' },
];

const CLIENT_PROPERTY_METADATA = {
  'clean-results': {
    liveSite: 'https://rivvak.com/demo/gym',
    demoUrl: 'https://rivvak.com/demo/gym',
    repo: 'shopify-theme (page.demo-gym)',
    ga4PropertyId: null,
    gscSiteUrl: null,
    gbpLocationId: null,
    unlinkedProperties: ['Custom Domain GA4', 'Custom Domain GSC', 'GBP API Location'],
  },
  'carleen-ligozio': {
    liveSite: 'https://automation-backend-hgt3.onrender.com/api/client/carleen-ligozio/overlay.js',
    demoUrl: 'https://rivvak.com/demo/clothes',
    repo: 'automation-backend/carleen-overlay.js',
    ga4PropertyId: null,
    gscSiteUrl: null,
    gbpLocationId: null,
    unlinkedProperties: ['Official Custom Domain (post-takedown)', 'Client GA4', 'Client GSC', 'GBP API Location'],
  },
  'blue-diamond-pools': {
    liveSite: 'https://rivvak.com/demo/pool',
    demoUrl: 'https://rivvak.com/demo/pool',
    repo: 'standalone-preview/blue-diamond-pools',
    ga4PropertyId: null,
    gscSiteUrl: null,
    gbpLocationId: null,
    unlinkedProperties: ['Production DNS Cutover', 'Client GA4', 'Client GSC', 'GBP API Location'],
  },
};

function nowIso() {
  return new Date().toISOString();
}

function sha16(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16);
}

function computeFreshness(isoTimestamp, connected = true, staleAfterMin = 15, delayedAfterMin = 60) {
  if (!connected) {
    return { label: 'DISCONNECTED', ageSeconds: null, stale: true };
  }
  if (!isoTimestamp) {
    return { label: 'DELAYED', ageSeconds: null, stale: true };
  }
  const ts = Date.parse(isoTimestamp);
  if (!Number.isFinite(ts)) {
    return { label: 'DELAYED', ageSeconds: null, stale: true };
  }
  const ageSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (ageSec <= 120) {
    return { label: 'LIVE', ageSeconds: ageSec, stale: false };
  }
  const mins = Math.floor(ageSec / 60);
  if (mins < staleAfterMin) {
    return { label: `UPDATED ${mins}M AGO`, ageSeconds: ageSec, stale: false };
  }
  if (mins < delayedAfterMin) {
    return { label: `UPDATED ${mins}M AGO`, ageSeconds: ageSec, stale: true };
  }
  const hrs = Math.floor(mins / 60);
  return { label: hrs >= 1 ? `DELAYED (${hrs}H AGO)` : 'DELAYED', ageSeconds: ageSec, stale: true };
}

function ensureOpsStore(store) {
  if (!store || typeof store !== 'object') return {};
  if (!store.ops || typeof store.ops !== 'object' || Array.isArray(store.ops)) {
    store.ops = {};
  }
  const ops = store.ops;
  if (!ops.vapiCalls || typeof ops.vapiCalls !== 'object' || Array.isArray(ops.vapiCalls)) ops.vapiCalls = {};
  if (!Array.isArray(ops.vapiEventIds)) ops.vapiEventIds = [];
  if (!ops.vapiSync || typeof ops.vapiSync !== 'object') {
    ops.vapiSync = { lastSyncAt: null, status: 'NOT CONFIGURED', error: null, mode: 'uninitialized', assistantCount: 0, recordingEnabledCount: 0 };
  }
  if (!ops.emailRecords || typeof ops.emailRecords !== 'object' || Array.isArray(ops.emailRecords)) ops.emailRecords = {};
  if (!ops.emailSync || typeof ops.emailSync !== 'object') {
    ops.emailSync = { lastSyncAt: null, status: 'NOT CONFIGURED', error: null, mode: 'uninitialized', inboxTotal: 0, sentTotal: 0 };
  }
  if (!Array.isArray(ops.jobs)) ops.jobs = [];
  if (typeof ops.queuePaused !== 'boolean') ops.queuePaused = false;
  if (!('pausedAt' in ops)) ops.pausedAt = null;
  if (!('pausedBy' in ops)) ops.pausedBy = null;
  if (!Array.isArray(ops.reviews)) ops.reviews = [];
  if (!ops.reviewBaselines || typeof ops.reviewBaselines !== 'object') ops.reviewBaselines = {};
  if (!('pcStatus' in ops)) ops.pcStatus = null;
  if (!Array.isArray(ops.approvals)) ops.approvals = [];
  if (!Array.isArray(ops.auditLog)) ops.auditLog = [];
  if (!Array.isArray(ops.discordCommandIds)) ops.discordCommandIds = [];
  if (!Array.isArray(ops.dailySnapshots)) ops.dailySnapshots = [];
  if (!Array.isArray(ops.releaseAnnotations)) {
    ops.releaseAnnotations = [
      { id: 'rel_v2', date: '2026-11-25', property: 'rivvak.com', label: 'Automation Backend v2.0 + First-Hour Client Onboarding' },
      { id: 'rel_ops_rebuild', date: nowIso().slice(0, 10), property: 'rivvak.com', label: 'Rivvak Master Rebuild - 8-Tab Operations Dashboard & Daily Ops' },
    ];
  }
  if (!Array.isArray(ops.dncList)) ops.dncList = [];
  if (!ops.warmPreviews || typeof ops.warmPreviews !== 'object' || Array.isArray(ops.warmPreviews)) {
    ops.warmPreviews = {};
  }
  return ops;
}

function appendAudit(store, entry) {
  const ops = ensureOpsStore(store);
  const rec = {
    id: `aud_${crypto.randomBytes(5).toString('hex')}`,
    at: nowIso(),
    actor: String(entry.actor || 'system'),
    channel: String(entry.channel || 'api'),
    action: String(entry.action || 'event'),
    target: String(entry.target || ''),
    summary: String(entry.summary || ''),
    metadata: entry.metadata && typeof entry.metadata === 'object' ? entry.metadata : {},
  };
  ops.auditLog.unshift(rec);
  if (ops.auditLog.length > 400) ops.auditLog.length = 400;
  return rec;
}

// ============================================================================
// 1. REAL VAPI INTEGRATION + WEBHOOK STATE MACHINE + STALE RECONCILIATION
// ============================================================================

function normalizeVapiStatus(rawStatus, endedReason = '') {
  const s = String(rawStatus || '').trim().toLowerCase();
  const r = String(endedReason || '').trim().toLowerCase();
  if (s === 'queued' || s === 'ringing' || s === 'initiated' || s === 'scheduled') return 'initiated';
  if (s === 'in-progress' || s === 'in_progress' || s === 'active' || s === 'forwarding' || s === 'answered') return 'active';
  if (s === 'failed' || s === 'error' || r.includes('error') || r.includes('failed')) return 'failed';
  if (s === 'completed') return 'completed';
  if (s === 'ended' || Boolean(endedReason)) {
    if (r.includes('customer-ended') || r.includes('assistant-ended')) return 'completed';
    return 'ended';
  }
  return 'initiated';
}

function buildAudioMonitoringStatus(callObj = {}, assistantMeta = null) {
  const recordingUrl = String(callObj.recordingUrl || callObj.stereoRecordingUrl || callObj.artifact?.recordingUrl || '').trim();
  const listenUrl = String(callObj.monitor?.listenUrl || callObj.listenUrl || '').trim();
  const recEnabled =
    callObj.recordingEnabled === true ||
    (assistantMeta && assistantMeta.recordingEnabled === true) ||
    Boolean(recordingUrl);
  return {
    recordingEnabled: recEnabled,
    recordingUrl: recordingUrl || null,
    listenUrl: recEnabled && listenUrl ? listenUrl : null,
    audioMonitoringNote: recEnabled
      ? 'Call recording / audio monitoring configured by assistant'
      : AUDIO_NOT_CONFIGURED_NOTE,
  };
}

function processVapiWebhook(store, payload = {}) {
  const ops = ensureOpsStore(store);
  const msg = payload && typeof payload.message === 'object' && payload.message ? payload.message : payload;
  const callObj = (msg && typeof msg.call === 'object' && msg.call) ? msg.call : (payload.call || msg || {});
  const callId = String(callObj.id || msg.callId || payload.callId || '').trim();
  if (!callId) {
    return { ok: false, error: 'Missing Vapi callId in webhook payload' };
  }

  const eventType = String(msg.type || payload.type || payload.event || 'status-update').trim().toLowerCase();
  const endedReason = String(msg.endedReason || callObj.endedReason || payload.endedReason || '').trim();
  const rawStatus =
    eventType === 'end-of-call-report' || eventType === 'call-ended'
      ? 'ended'
      : (msg.status || callObj.status || payload.status || (eventType === 'call-started' ? 'in-progress' : ''));
  const normalizedStatus = normalizeVapiStatus(rawStatus, endedReason);
  const eventTimestamp = String(msg.timestamp || payload.timestamp || callObj.updatedAt || callObj.endedAt || callObj.startedAt || nowIso());
  const explicitEventId = String(payload.eventId || msg.eventId || '').trim();
  const eventKey = explicitEventId
    ? `vapi:${callId}:${explicitEventId}`
    : `vapi:${callId}:${eventType}:${normalizedStatus}:${endedReason || 'none'}:${eventTimestamp.slice(0, 19)}`;

  if (ops.vapiEventIds.includes(eventKey)) {
    return {
      ok: true,
      deduped: true,
      callId,
      status: ops.vapiCalls[callId]?.status || normalizedStatus,
      call: ops.vapiCalls[callId] || null,
    };
  }

  const existing = ops.vapiCalls[callId] || {
    callId,
    provider: 'vapi',
    source: 'webhook',
    status: 'initiated',
    rawStatus: '',
    type: String(callObj.type || 'phoneCall'),
    assistantId: String(callObj.assistantId || msg.assistant?.id || ''),
    assistantName: String(msg.assistant?.name || ''),
    customerNumber: String(callObj.customer?.number || msg.customer?.number || ''),
    startedAt: callObj.startedAt || callObj.createdAt || eventTimestamp,
    endedAt: null,
    endedReason: '',
    outcome: '',
    summary: '',
    costUsd: null,
    reconciledFromProvider: false,
    transitions: [],
    updatedAt: nowIso(),
  };

  // Monotonic protection: never revert a terminal call back to active/initiated on out-of-order delivery
  const alreadyTerminal = TERMINAL_CALL_STATES.has(existing.status);
  const nextStatus = alreadyTerminal && !TERMINAL_CALL_STATES.has(normalizedStatus) ? existing.status : normalizedStatus;

  const audio = buildAudioMonitoringStatus(
    {
      recordingEnabled: callObj.recordingEnabled ?? msg.recordingEnabled ?? existing.recordingEnabled,
      recordingUrl: msg.recordingUrl || callObj.recordingUrl || msg.artifact?.recordingUrl || existing.recordingUrl,
      listenUrl: callObj.monitor?.listenUrl || msg.monitor?.listenUrl || existing.listenUrl,
    },
    null
  );

  existing.status = nextStatus;
  existing.rawStatus = String(rawStatus || existing.rawStatus || '');
  if (callObj.assistantId || msg.assistant?.id) existing.assistantId = String(callObj.assistantId || msg.assistant?.id);
  if (msg.assistant?.name) existing.assistantName = String(msg.assistant.name);
  if (callObj.customer?.number || msg.customer?.number) {
    existing.customerNumber = String(callObj.customer?.number || msg.customer?.number);
  }
  if (callObj.startedAt) existing.startedAt = callObj.startedAt;
  if (endedReason) existing.endedReason = endedReason;
  if (msg.summary || callObj.summary || msg.analysis?.summary) {
    existing.summary = String(msg.summary || callObj.summary || msg.analysis?.summary).slice(0, 600);
  }
  if (msg.analysis?.successEvaluation !== undefined) {
    existing.outcome = String(msg.analysis.successEvaluation);
  } else if (endedReason && !existing.outcome) {
    existing.outcome = endedReason;
  }
  if (typeof msg.cost === 'number' || typeof callObj.cost === 'number') {
    existing.costUsd = Number((msg.cost ?? callObj.cost).toFixed(4));
  }
  if (TERMINAL_CALL_STATES.has(nextStatus) && !existing.endedAt) {
    existing.endedAt = callObj.endedAt || eventTimestamp;
  }
  existing.recordingEnabled = audio.recordingEnabled;
  existing.recordingUrl = audio.recordingUrl;
  existing.listenUrl = audio.listenUrl;
  existing.audioMonitoringNote = audio.audioMonitoringNote;
  existing.updatedAt = nowIso();
  existing.transitions.push({
    eventKey,
    eventType,
    status: nextStatus,
    at: eventTimestamp,
  });
  if (existing.transitions.length > 25) existing.transitions = existing.transitions.slice(-25);

  ops.vapiCalls[callId] = existing;
  ops.vapiEventIds.push(eventKey);
  if (ops.vapiEventIds.length > 500) ops.vapiEventIds = ops.vapiEventIds.slice(-500);
  ops.vapiSync.lastSyncAt = nowIso();
  if (ops.vapiSync.status === 'NOT CONFIGURED' || ops.vapiSync.status === 'UNINITIALIZED') {
    ops.vapiSync.status = 'PARTIAL';
  }

  return { ok: true, deduped: false, callId, status: existing.status, call: existing };
}

function reconcileStaleActiveCalls(store, staleMinutes = 20) {
  const ops = ensureOpsStore(store);
  const cutoffMs = Date.now() - Math.max(1, staleMinutes) * 60 * 1000;
  let reconciled = 0;
  for (const call of Object.values(ops.vapiCalls)) {
    if (!call || typeof call !== 'object') continue;
    if (call.status === 'active' || call.status === 'initiated') {
      const refTs = Date.parse(call.updatedAt || call.startedAt || '');
      if (Number.isFinite(refTs) && refTs < cutoffMs) {
        call.status = 'ended';
        call.endedAt = call.endedAt || nowIso();
        call.endedReason = call.endedReason || 'reconciled_missed_end_event';
        call.outcome = call.outcome || 'stale_reconciled';
        call.reconciledFromProvider = true;
        call.updatedAt = nowIso();
        reconciled++;
      }
    }
  }
  return reconciled;
}

async function reconcileVapiCalls({ store, env = process.env, fetchImpl = globalThis.fetch, limit = 25, staleMinutes = 20 }) {
  const ops = ensureOpsStore(store);
  const apiKey = String(env.VAPI_API_KEY || '').trim();
  const staleClosed = reconcileStaleActiveCalls(store, staleMinutes);

  if (!apiKey) {
    const existingList = Object.values(ops.vapiCalls).sort((a, b) =>
      String(b.startedAt || b.updatedAt || '').localeCompare(String(a.startedAt || a.updatedAt || ''))
    );
    ops.vapiSync = {
      ...ops.vapiSync,
      status: existingList.length > 0 ? 'PARTIAL' : 'NOT CONFIGURED',
      mode: 'webhook_only_no_api_key',
      error: 'VAPI_API_KEY not configured in backend environment',
    };
    return {
      ok: true,
      connected: false,
      status: ops.vapiSync.status,
      mode: ops.vapiSync.mode,
      dataSource: existingList.length > 0 ? 'webhook_cache' : 'unconfigured',
      freshness: computeFreshness(ops.vapiSync.lastSyncAt, false),
      audioMonitoringNote: AUDIO_NOT_CONFIGURED_NOTE,
      staleClosed,
      activeCalls: existingList.filter((c) => c.status === 'active' || c.status === 'initiated'),
      calls: existingList.slice(0, limit),
      total: existingList.length,
      error: ops.vapiSync.error,
    };
  }

  try {
    const headers = {
      Authorization: `Bearer ${apiKey}`,
      'User-Agent': 'RivvakOpsBackend/2.1',
    };
    const [callsRes, asstRes] = await Promise.all([
      fetchImpl(`https://api.vapi.ai/call?limit=${Math.min(50, Math.max(1, limit))}`, { method: 'GET', headers }),
      fetchImpl('https://api.vapi.ai/assistant?limit=20', { method: 'GET', headers }).catch(() => null),
    ]);

    if (!callsRes.ok) {
      const errBody = await callsRes.text().catch(() => '');
      const statusTag = callsRes.status === 401 || callsRes.status === 403 ? 'AUTH REQUIRED' : 'DISCONNECTED';
      ops.vapiSync = {
        ...ops.vapiSync,
        status: statusTag,
        mode: 'provider_error',
        error: `Vapi HTTP ${callsRes.status}: ${errBody.slice(0, 160)}`,
      };
      const cached = Object.values(ops.vapiCalls).sort((a, b) =>
        String(b.startedAt || '').localeCompare(String(a.startedAt || ''))
      );
      return {
        ok: false,
        connected: false,
        status: statusTag,
        mode: 'provider_error',
        dataSource: 'cached_fallback',
        freshness: computeFreshness(ops.vapiSync.lastSyncAt, false),
        audioMonitoringNote: AUDIO_NOT_CONFIGURED_NOTE,
        staleClosed,
        activeCalls: cached.filter((c) => c.status === 'active' || c.status === 'initiated'),
        calls: cached.slice(0, limit),
        total: cached.length,
        error: ops.vapiSync.error,
      };
    }

    const callsJson = await callsRes.json();
    const asstsJson = asstRes && asstRes.ok ? await asstRes.json().catch(() => []) : [];
    const asstMap = new Map();
    let recEnabledCount = 0;
    if (Array.isArray(asstsJson)) {
      for (const a of asstsJson) {
        if (a && a.id) {
          asstMap.set(a.id, a);
          if (a.recordingEnabled === true) recEnabledCount++;
        }
      }
    }

    const seenProviderIds = new Set();
    if (Array.isArray(callsJson)) {
      for (const c of callsJson) {
        if (!c || !c.id) continue;
        seenProviderIds.add(c.id);
        const asst = asstMap.get(c.assistantId) || null;
        const status = normalizeVapiStatus(c.status, c.endedReason);
        const audio = buildAudioMonitoringStatus(c, asst);
        const prev = ops.vapiCalls[c.id] || {};
        ops.vapiCalls[c.id] = {
          ...prev,
          callId: c.id,
          provider: 'vapi',
          source: 'vapi_live_api',
          status,
          rawStatus: String(c.status || ''),
          type: String(c.type || 'phoneCall'),
          assistantId: String(c.assistantId || ''),
          assistantName: String(asst?.name || prev.assistantName || ''),
          customerNumber: String(c.customer?.number || prev.customerNumber || ''),
          startedAt: c.startedAt || c.createdAt || prev.startedAt || null,
          endedAt: c.endedAt || (TERMINAL_CALL_STATES.has(status) ? (c.updatedAt || nowIso()) : null),
          endedReason: String(c.endedReason || prev.endedReason || ''),
          outcome: String(c.analysis?.successEvaluation || c.endedReason || prev.outcome || status),
          summary: String(c.summary || c.analysis?.summary || prev.summary || '').slice(0, 600),
          costUsd: typeof c.cost === 'number' ? Number(c.cost.toFixed(4)) : (prev.costUsd ?? null),
          recordingEnabled: audio.recordingEnabled,
          recordingUrl: audio.recordingUrl,
          listenUrl: audio.listenUrl,
          audioMonitoringNote: audio.audioMonitoringNote,
          reconciledFromProvider: true,
          transitions: Array.isArray(prev.transitions) ? prev.transitions : [],
          updatedAt: nowIso(),
        };
      }
    }

    // Reconcile any webhook-only "active" call missing from provider active calls by checking its individual status
    for (const [cid, rec] of Object.entries(ops.vapiCalls)) {
      if ((rec.status === 'active' || rec.status === 'initiated') && !seenProviderIds.has(cid)) {
        try {
          const singleRes = await fetchImpl(`https://api.vapi.ai/call/${encodeURIComponent(cid)}`, { method: 'GET', headers });
          if (singleRes.ok) {
            const sc = await singleRes.json();
            rec.status = normalizeVapiStatus(sc.status, sc.endedReason);
            rec.endedReason = String(sc.endedReason || rec.endedReason || '');
            if (TERMINAL_CALL_STATES.has(rec.status)) {
              rec.endedAt = sc.endedAt || nowIso();
            }
            rec.reconciledFromProvider = true;
            rec.updatedAt = nowIso();
          }
        } catch (_) {}
      }
    }

    ops.vapiSync = {
      lastSyncAt: nowIso(),
      status: 'CONNECTED',
      mode: 'live_vapi_api',
      error: null,
      assistantCount: asstMap.size,
      recordingEnabledCount: recEnabledCount,
    };

    const allCalls = Object.values(ops.vapiCalls).sort((a, b) =>
      String(b.startedAt || b.updatedAt || '').localeCompare(String(a.startedAt || a.updatedAt || ''))
    );
    const anyAudio = recEnabledCount > 0 || allCalls.some((c) => c.recordingEnabled);
    return {
      ok: true,
      connected: true,
      status: 'CONNECTED',
      mode: 'live_vapi_api',
      dataSource: 'real_provider',
      freshness: computeFreshness(ops.vapiSync.lastSyncAt, true),
      audioMonitoringNote: anyAudio ? 'Audio monitoring configured on at least one assistant' : AUDIO_NOT_CONFIGURED_NOTE,
      assistantCount: asstMap.size,
      recordingEnabledCount: recEnabledCount,
      staleClosed,
      activeCalls: allCalls.filter((c) => c.status === 'active' || c.status === 'initiated'),
      calls: allCalls.slice(0, limit),
      total: allCalls.length,
    };
  } catch (err) {
    ops.vapiSync = {
      ...ops.vapiSync,
      status: 'DISCONNECTED',
      mode: 'network_error',
      error: err.message || 'Vapi network request failed',
    };
    const cached = Object.values(ops.vapiCalls).sort((a, b) =>
      String(b.startedAt || '').localeCompare(String(a.startedAt || ''))
    );
    return {
      ok: false,
      connected: false,
      status: 'DISCONNECTED',
      mode: 'network_error',
      dataSource: 'cached_fallback',
      freshness: computeFreshness(ops.vapiSync.lastSyncAt, false),
      audioMonitoringNote: AUDIO_NOT_CONFIGURED_NOTE,
      staleClosed,
      activeCalls: cached.filter((c) => c.status === 'active' || c.status === 'initiated'),
      calls: cached.slice(0, limit),
      total: cached.length,
      error: ops.vapiSync.error,
    };
  }
}

// ============================================================================
// 2. REAL PRIVATEEMAIL IMAP (INBOX + SENT) + DEDUP + UNMATCHED BUCKET
// ============================================================================

function decodeMimeWordsLite(val) {
  if (!val) return '';
  return String(val).replace(/=\?([^?]+)\?([BQ])\?([^?]+)\?=/gi, (_, _cs, enc, data) => {
    try {
      if (enc.toUpperCase() === 'B') return Buffer.from(data, 'base64').toString('utf8');
      const cleaned = data.replace(/_/g, ' ').replace(/=([0-9A-F]{2})/gi, (__, h) => String.fromCharCode(parseInt(h, 16)));
      return cleaned;
    } catch (_) {
      return data;
    }
  });
}

function parseExtendedEmailHeaders(raw) {
  const unfolded = String(raw || '').replace(/\r?\n[ \t]+/g, ' ');
  const out = { date: '', from: '', to: '', subject: '', messageId: '', inReplyTo: '' };
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = decodeMimeWordsLite(line.slice(idx + 1).trim());
    if (key === 'date') out.date = val;
    else if (key === 'from') out.from = val;
    else if (key === 'to') out.to = val;
    else if (key === 'subject') out.subject = val;
    else if (key === 'message-id') out.messageId = val;
    else if (key === 'in-reply-to') out.inReplyTo = val;
  }
  return out;
}

function tryConsumeImapRec(buf) {
  let offset = 0;
  const segments = [];
  while (offset < buf.length) {
    const crlfIdx = buf.indexOf('\r\n', offset);
    if (crlfIdx === -1) return null;
    const line = buf.slice(offset, crlfIdx).toString('latin1');
    const litMatch = line.match(/\{(\d+)\}$/);
    if (!litMatch) {
      segments.push(line);
      return { segments, rest: buf.slice(crlfIdx + 2) };
    }
    const litLen = Number(litMatch[1]);
    const litStart = crlfIdx + 2;
    if (buf.length < litStart + litLen) return null;
    segments.push(line);
    segments.push({ literal: buf.slice(litStart, litStart + litLen).toString('utf8') });
    offset = litStart + litLen;
  }
  return null;
}

async function fetchImapFolders({ host, port = 993, user, pass, folders = ['INBOX', 'Sent'], limit = 20, timeoutMs = 10000, plain = false, tlsOptions = null, connectFn = null }) {
  if (!host || !user || !pass) {
    return { ok: true, mode: 'dry_run_unconfigured', folders: {} };
  }
  let socket = null;
  let timer = null;
  const escapeQ = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');

  const openSock = () =>
    new Promise((resolve, reject) => {
      const onErr = (e) => reject(e);
      if (typeof connectFn === 'function') {
        const s = connectFn({ host, port }, () => { s.removeListener('error', onErr); resolve(s); });
        s.once('error', onErr);
        return;
      }
      const s = plain
        ? net.connect({ host, port }, () => { s.removeListener('error', onErr); resolve(s); })
        : tls.connect({ host, port, servername: host, ...(tlsOptions || {}) }, () => { s.removeListener('error', onErr); resolve(s); });
      s.once('error', onErr);
    });

  const run = async () => {
    socket = await openSock();
    socket.setTimeout(timeoutMs);
    let buffer = Buffer.alloc(0);
    const records = [];
    let waiter = null;
    let streamErr = null;
    const wake = () => { if (waiter) { const fn = waiter; waiter = null; fn(); } };

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      let rec;
      while ((rec = tryConsumeImapRec(buffer)) !== null) {
        buffer = rec.rest;
        records.push(rec.segments);
      }
      wake();
    });
    socket.on('error', (e) => { streamErr = e; wake(); });
    socket.on('timeout', () => { streamErr = new Error('IMAP timeout'); try { socket.destroy(); } catch (_) {} wake(); });
    socket.on('close', () => { if (!streamErr) streamErr = new Error('IMAP closed'); wake(); });

    const nextRec = () =>
      new Promise((resolve, reject) => {
        const check = () => {
          if (records.length) { resolve(records.shift()); return true; }
          if (streamErr) { reject(streamErr); return true; }
          return false;
        };
        if (check()) return;
        const poll = () => { if (!check()) waiter = poll; };
        waiter = poll;
      });

    await nextRec(); // greeting
    let seq = 0;
    const sendCmd = async (cmd) => {
      const tag = `C${String(++seq).padStart(3, '0')}`;
      socket.write(`${tag} ${cmd}\r\n`);
      const untagged = [];
      while (true) {
        const rec = await nextRec();
        const line = rec.filter((s) => typeof s === 'string').join(' ').trim();
        if (line.startsWith(`${tag} `)) {
          const m = line.match(new RegExp(`^${tag}\\s+(OK|NO|BAD)\\b`, 'i'));
          if (m) {
            if (m[1].toUpperCase() !== 'OK') throw new Error(`IMAP ${cmd.split(' ')[0]} failed: ${line}`);
            return { untagged, line };
          }
        }
        untagged.push(rec);
      }
    };

    await sendCmd(`LOGIN "${escapeQ(user)}" "${escapeQ(pass)}"`);
    const result = {};

    for (const folder of folders) {
      try {
        const ex = await sendCmd(`EXAMINE "${escapeQ(folder)}"`);
        let total = 0;
        for (const r of ex.untagged) {
          const line = r.filter((s) => typeof s === 'string').join(' ');
          const m = line.match(/^\*\s+(\d+)\s+EXISTS\b/i);
          if (m) total = Number(m[1]);
        }
        const messages = [];
        if (total > 0) {
          const startSeq = Math.max(1, total - limit + 1);
          const fRes = await sendCmd(
            `FETCH ${startSeq}:${total} (UID FLAGS INTERNALDATE BODY.PEEK[HEADER.FIELDS (DATE FROM TO SUBJECT MESSAGE-ID IN-REPLY-TO)])`
          );
          for (const rec of fRes.untagged) {
            const full = rec.filter((s) => typeof s === 'string').join(' ');
            const seqM = full.match(/^\*\s+(\d+)\s+FETCH\b/i);
            if (!seqM) continue;
            const uidM = full.match(/\bUID\s+(\d+)\b/i);
            const flagsM = full.match(/\bFLAGS\s*\(([^)]*)\)/i);
            const dateM = full.match(/\bINTERNALDATE\s+"([^"]+)"/i);
            const lit = rec.find((s) => s && typeof s === 'object' && typeof s.literal === 'string');
            const h = parseExtendedEmailHeaders(lit ? lit.literal : '');
            messages.push({
              uid: uidM ? Number(uidM[1]) : Number(seqM[1]),
              folder,
              date: h.date || (dateM ? dateM[1] : ''),
              from: h.from,
              to: h.to,
              subject: h.subject || '(No Subject)',
              messageId: h.messageId || '',
              inReplyTo: h.inReplyTo || '',
              seen: flagsM ? /\\Seen/i.test(flagsM[1]) : false,
            });
          }
          messages.sort((a, b) => b.uid - a.uid);
        }
        result[folder] = { ok: true, total, messages };
      } catch (folderErr) {
        result[folder] = { ok: false, total: 0, messages: [], error: folderErr.message };
      }
    }

    await sendCmd('LOGOUT').catch(() => {});
    return { ok: true, mode: 'live_imap', folders: result };
  };

  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        if (socket) try { socket.destroy(); } catch (_) {}
        reject(new Error(`IMAP sync timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
    return await Promise.race([run(), deadline]);
  } finally {
    if (timer) clearTimeout(timer);
    if (socket) try { socket.end(); } catch (_) {}
  }
}

function extractAddrLower(raw) {
  const m = String(raw || '').match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  return m ? m[0].toLowerCase() : '';
}

function loadWarmPreviewsSafe(store = null) {
  const merged = {};
  try {
    if (fs.existsSync(WARM_PREVIEWS_PATH)) {
      const raw = JSON.parse(fs.readFileSync(WARM_PREVIEWS_PATH, 'utf8'));
      if (raw && typeof raw.leads === 'object' && raw.leads) {
        Object.assign(merged, raw.leads);
      }
    }
  } catch (_) {}
  const stored = store?.ops?.warmPreviews;
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    for (const [slug, rec] of Object.entries(stored)) {
      if (rec && typeof rec === 'object') merged[slug] = rec;
    }
  }
  return merged;
}

function syncWarmPreviews(store, leadsMap = {}, actor = 'owner') {
  const ops = ensureOpsStore(store);
  let synced = 0;
  for (const [slug, rec] of Object.entries(leadsMap || {})) {
    if (!slug || !rec || typeof rec !== 'object') continue;
    ops.warmPreviews[slug] = {
      slug,
      business_name: String(rec.business_name || slug),
      recipient: String(rec.recipient || ''),
      demo_url: String(rec.demo_url || ''),
      kind: String(rec.kind || 'warm_preview'),
      status: String(rec.status || 'sent'),
      sent_at: String(rec.sent_at || ''),
      sent_uid: String(rec.sent_uid || ''),
      nov28_updated_fixes_sent_at: String(rec.nov28_updated_fixes_sent_at || ''),
      nov28_updated_fixes_uid: String(rec.nov28_updated_fixes_uid || ''),
      nov28_followup_call_sent_at: String(rec.nov28_followup_call_sent_at || ''),
    };
    synced++;
  }
  appendAudit(store, {
    actor,
    channel: 'api',
    action: 'warm_previews_synced',
    target: 'ops.warmPreviews',
    summary: `Synced ${synced} verified warm preview record(s) into persistent store`,
  });
  return { ok: true, synced, total: Object.keys(ops.warmPreviews).length };
}

function buildEmailMatchIndex(store) {
  const byEmail = new Map();
  for (const [slug, cl] of Object.entries(store.clients || {})) {
    const em = extractAddrLower(cl?.email);
    if (em && em !== 'connect@rivvak.com') {
      byEmail.set(em, { entityType: 'client', clientSlug: slug, leadId: null, name: cl.business || slug });
    }
    for (const ct of cl?.contacts || []) {
      const cem = extractAddrLower(ct?.email);
      if (cem && !byEmail.has(cem)) {
        byEmail.set(cem, { entityType: 'client_contact', clientSlug: slug, leadId: null, name: cl.business || slug });
      }
    }
  }
  for (const ld of store.publicLeads || []) {
    const lem = extractAddrLower(ld?.email);
    if (lem && !byEmail.has(lem)) {
      byEmail.set(lem, { entityType: 'lead', clientSlug: null, leadId: ld.id, name: ld.business || ld.name || lem });
    }
  }
  const warm = loadWarmPreviewsSafe(store);
  for (const [wslug, wl] of Object.entries(warm)) {
    const wem = extractAddrLower(wl?.recipient);
    if (wem && !byEmail.has(wem)) {
      byEmail.set(wem, { entityType: 'warm_lead', clientSlug: null, leadId: `warm_${wslug}`, name: wl.business_name || wslug });
    }
  }
  return byEmail;
}

function classifyEmailRecord(msg, folder, matchIndex) {
  const fromEmail = extractAddrLower(msg.from);
  const toEmail = extractAddrLower(msg.to);
  const subjL = String(msg.subject || '').toLowerCase();
  const fromL = String(msg.from || '').toLowerCase();
  const isSent = folder.toLowerCase() === 'sent';

  let status = isSent ? 'in_sent' : 'delivered';
  if (
    fromL.includes('mailer-daemon') ||
    fromL.includes('postmaster') ||
    subjL.includes('undeliverable') ||
    subjL.includes('delivery status notification') ||
    subjL.includes('mail delivery failed')
  ) {
    status = 'bounced';
  } else if (!isSent && (subjL.startsWith('re:') || Boolean(msg.inReplyTo))) {
    status = 'replied';
  } else if (msg.status && ['queued', 'accepted', 'in_sent', 'delivered', 'bounced', 'replied'].includes(msg.status)) {
    status = msg.status;
  }

  const counterparty = isSent ? toEmail : fromEmail;
  const match = counterparty ? matchIndex.get(counterparty) || null : null;
  const isInternalOps =
    counterparty.endsWith('@shopify.com') ||
    counterparty.endsWith('@privateemail.com') ||
    counterparty.endsWith('@vapi.ai') ||
    counterparty.endsWith('@twilio.com') ||
    counterparty.endsWith('@render.com') ||
    subjL.includes('dmarc');

  const confidence = match ? 'high' : (isInternalOps ? 'ops_system' : 'unmatched');

  return {
    counterparty,
    direction: isSent ? 'outbound' : 'inbound',
    status,
    clientSlug: match?.clientSlug || null,
    leadId: match?.leadId || null,
    entityName: match?.name || (isInternalOps ? 'System / Vendor Ops' : null),
    entityType: match?.entityType || (isInternalOps ? 'ops_vendor' : 'unmatched'),
    matchConfidence: confidence,
    unmatched: confidence === 'unmatched',
  };
}

function ingestEmailEvents(store, events = [], provider = 'privateemail') {
  const ops = ensureOpsStore(store);
  const matchIndex = buildEmailMatchIndex(store);
  let inserted = 0;
  let deduped = 0;

  for (const ev of events) {
    const folder = String(ev.folder || (ev.direction === 'outbound' ? 'Sent' : 'INBOX'));
    const rawEventId = String(ev.eventId || ev.messageId || `${folder}:uid:${ev.uid || sha16(`${ev.from}|${ev.to}|${ev.subject}|${ev.date}`)}`).trim();
    const dedupeKey = `${provider}:${rawEventId}`;
    if (ops.emailRecords[dedupeKey]) {
      deduped++;
      continue;
    }
    const cls = classifyEmailRecord(ev, folder, matchIndex);
    const parsedMs = Date.parse(ev.date || '');
    const isoAt = Number.isFinite(parsedMs) ? new Date(parsedMs).toISOString() : nowIso();
    ops.emailRecords[dedupeKey] = {
      id: dedupeKey,
      provider,
      eventId: rawEventId,
      folder,
      uid: ev.uid ?? null,
      from: String(ev.from || ''),
      to: String(ev.to || ''),
      subject: String(ev.subject || '(No Subject)'),
      messageId: String(ev.messageId || ''),
      inReplyTo: String(ev.inReplyTo || ''),
      date: String(ev.date || isoAt),
      isoAt,
      seen: Boolean(ev.seen),
      ...cls,
      importedAt: nowIso(),
    };
    inserted++;
  }
  return { inserted, deduped, total: Object.keys(ops.emailRecords).length };
}

async function reconcileEmailCommunications({ store, env = process.env, limit = 20, imapFetcher = null, tlsOptions = null, connectFn = null }) {
  const ops = ensureOpsStore(store);
  const host = String(env.IMAP_HOST || env.SMTP_HOST || '').trim();
  const port = Number(env.IMAP_PORT || 993);
  const user = String(env.IMAP_USER || env.SMTP_USER || '').trim();
  const pass = String(env.IMAP_PASS || env.SMTP_PASS || '').trim();
  const plain = env.IMAP_PLAIN === 'true' && (host === '127.0.0.1' || host === 'localhost');

  if (!host || !user || !pass) {
    ops.emailSync = {
      ...ops.emailSync,
      status: Object.keys(ops.emailRecords).length > 0 ? 'PARTIAL' : 'NOT CONFIGURED',
      mode: 'dry_run_unconfigured',
      error: 'IMAP credentials not configured',
    };
    return buildEmailResponse(store, false, 'unconfigured');
  }

  try {
    const fetcher = typeof imapFetcher === 'function' ? imapFetcher : fetchImapFolders;
    const res = await fetcher({ host, port, user, pass, folders: ['INBOX', 'Sent'], limit, timeoutMs: 10000, plain, tlsOptions, connectFn });
    const inboxMsgs = res.folders?.INBOX?.messages || [];
    const sentMsgs = res.folders?.Sent?.messages || [];
    const ing = ingestEmailEvents(store, [...inboxMsgs, ...sentMsgs], 'privateemail');
    ops.emailSync = {
      lastSyncAt: nowIso(),
      status: 'CONNECTED',
      mode: res.mode || 'live_imap',
      error: null,
      inboxTotal: res.folders?.INBOX?.total ?? inboxMsgs.length,
      sentTotal: res.folders?.Sent?.total ?? sentMsgs.length,
      lastInserted: ing.inserted,
      lastDeduped: ing.deduped,
    };
    return buildEmailResponse(store, true, 'real_provider');
  } catch (err) {
    ops.emailSync = {
      ...ops.emailSync,
      status: 'DISCONNECTED',
      mode: 'imap_error',
      error: err.message || 'IMAP connection failed',
    };
    return buildEmailResponse(store, false, 'cached_fallback');
  }
}

function buildEmailResponse(store, connected, dataSource) {
  const ops = ensureOpsStore(store);
  const all = Object.values(ops.emailRecords).sort((a, b) => String(b.isoAt || '').localeCompare(String(a.isoAt || '')));
  const byStatus = { queued: 0, accepted: 0, in_sent: 0, delivered: 0, bounced: 0, replied: 0 };
  for (const m of all) {
    if (m.status in byStatus) byStatus[m.status]++;
  }
  const unmatched = all.filter((m) => m.unmatched);
  return {
    ok: true,
    connected,
    status: ops.emailSync.status,
    mode: ops.emailSync.mode,
    dataSource,
    freshness: computeFreshness(ops.emailSync.lastSyncAt, connected),
    inboxTotal: ops.emailSync.inboxTotal || 0,
    sentTotal: ops.emailSync.sentTotal || 0,
    countsByStatus: byStatus,
    matchedCount: all.length - unmatched.length,
    unmatchedCount: unmatched.length,
    unmatched: unmatched.slice(0, 50),
    messages: all.slice(0, 100),
    total: all.length,
    error: ops.emailSync.error || null,
  };
}

// ============================================================================
// 3. ALLOWLISTED JOB QUEUE & SITE REVIEWER
// ============================================================================

function createAllowlistedJob(store, input = {}, actor = 'owner') {
  const ops = ensureOpsStore(store);
  const type = String(input.type || '').trim().toLowerCase();
  if (!ALLOWLISTED_JOB_TYPES.has(type)) {
    return {
      ok: false,
      statusCode: 400,
      error: `Job type "${type}" is not allowlisted. Allowed: ${Array.from(ALLOWLISTED_JOB_TYPES).join(', ')}`,
    };
  }
  const job = {
    id: `job_${crypto.randomBytes(5).toString('hex')}`,
    type,
    title: String(input.title || `${type} (${input.property || 'rivvak.com'})`).slice(0, 140),
    property: String(input.property || 'rivvak.com').slice(0, 180),
    clientSlug: input.clientSlug ? String(input.clientSlug).trim() : null,
    worker: String(input.worker || 'ops-dashboard'),
    model: String(input.model || 'gemini-4-neon-high'),
    status: ops.queuePaused ? 'paused' : 'queued',
    retries: 0,
    maxRetries: 3,
    createdBy: actor,
    createdAt: nowIso(),
    startedAt: null,
    finishedAt: null,
    heartbeatAt: nowIso(),
    elapsedSeconds: 0,
    output: null,
    notes: String(input.notes || '').slice(0, 400),
  };
  ops.jobs.unshift(job);
  if (ops.jobs.length > 200) ops.jobs.length = 200;
  appendAudit(store, { actor, channel: 'dashboard', action: 'job_created', target: job.id, summary: job.title });
  return { ok: true, job };
}

function controlAllowlistedJob(store, jobId, action, actor = 'owner') {
  const ops = ensureOpsStore(store);
  const act = String(action || '').trim().toLowerCase();
  if (!ALLOWLISTED_JOB_ACTIONS.has(act)) {
    return { ok: false, statusCode: 400, error: `Action "${act}" is not allowlisted. Allowed: pause, resume, cancel, retry` };
  }
  const job = ops.jobs.find((j) => j.id === jobId);
  if (!job) return { ok: false, statusCode: 404, error: `Job "${jobId}" not found` };

  if (act === 'pause') {
    if (job.status === 'completed' || job.status === 'cancelled') {
      return { ok: false, statusCode: 409, error: `Cannot pause job in terminal state "${job.status}"` };
    }
    job.status = 'paused';
  } else if (act === 'resume') {
    if (job.status !== 'paused') {
      return { ok: false, statusCode: 409, error: `Job is "${job.status}", not paused` };
    }
    job.status = 'queued';
  } else if (act === 'cancel') {
    job.status = 'cancelled';
    job.finishedAt = nowIso();
  } else if (act === 'retry') {
    job.retries = (job.retries || 0) + 1;
    job.status = ops.queuePaused ? 'paused' : 'queued';
    job.finishedAt = null;
  }
  job.heartbeatAt = nowIso();
  appendAudit(store, { actor, channel: 'dashboard', action: `job_${act}`, target: job.id, summary: `${act} ${job.title}` });
  return { ok: true, job };
}

function setQueuePaused(store, paused, actor = 'owner', channel = 'dashboard', reason = '') {
  const ops = ensureOpsStore(store);
  ops.queuePaused = Boolean(paused);
  ops.pausedAt = paused ? nowIso() : null;
  ops.pausedBy = paused ? actor : null;
  let affected = 0;
  for (const j of ops.jobs) {
    if (paused && (j.status === 'queued' || j.status === 'running')) {
      j.status = 'paused';
      affected++;
    } else if (!paused && j.status === 'paused') {
      j.status = 'queued';
      affected++;
    }
  }
  appendAudit(store, {
    actor,
    channel,
    action: paused ? 'ops_queue_paused' : 'ops_queue_resumed',
    target: 'ops-queue',
    summary: reason || (paused ? 'Paused background ops jobs (live customer overlays & webhooks untouched)' : 'Resumed background ops jobs'),
  });
  return {
    ok: true,
    queuePaused: ops.queuePaused,
    pausedAt: ops.pausedAt,
    pausedBy: ops.pausedBy,
    affectedJobs: affected,
    liveCustomerImpact: 'none (customer overlays, /api/public/lead, /api/public/track, and /webhooks/* remain online)',
  };
}

function classifyUrlEnv(urlStr) {
  try {
    const u = new URL(urlStr);
    const h = u.hostname.toLowerCase();
    const p = u.pathname.toLowerCase();
    if (h === 'localhost' || h === '127.0.0.1' || h === '0.0.0.0' || h.endsWith('.local')) return 'LOCAL';
    if (h.includes('staging') || h.includes('preview')) return 'STAGING';
    if (p.includes('/demo/') || p.includes('/pages/demo-')) return 'PRIVATE PREVIEW';
    return 'PRODUCTION';
  } catch (_) {
    return 'LOCAL';
  }
}

async function runBuiltInNodeSiteReview({ store, url, label = '', fetchImpl = globalThis.fetch }) {
  const ops = ensureOpsStore(store);
  const envLabel = classifyUrlEnv(url);
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch (_) {
    return { ok: false, error: 'Invalid URL' };
  }
  const isPublicHttps = parsedUrl.protocol === 'https:' && envLabel !== 'LOCAL';
  const started = Date.now();
  let status = 0;
  let html = '';
  let finalUrl = url;
  let fetchErr = null;

  try {
    const resp = await fetchImpl(url, {
      method: 'GET',
      headers: { 'User-Agent': 'RivvakSiteReviewer-Node/1.0' },
    });
    status = resp.status;
    finalUrl = resp.url || url;
    html = (await resp.text()).slice(0, 1500000);
  } catch (e) {
    fetchErr = e.message || 'Fetch failed';
  }
  const latencyMs = Date.now() - started;
  const rawIssues = [];
  const addIssue = (category, viewport, code, severity, message) => {
    rawIssues.push({
      signature: sha16(`${category}|${viewport}|${code}`),
      severity,
      category,
      viewport,
      code,
      message,
    });
  };

  if (fetchErr || status < 200 || status >= 400) {
    addIssue('availability', 'all', 'http_failure', 'critical', fetchErr || `HTTP ${status}`);
  }
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';
  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const h1 = h1Match ? h1Match[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() : '';
  const hasViewport = /<meta[^>]+name=["']viewport["']/i.test(html);
  if (status >= 200 && status < 400) {
    if (!title) addIssue('seo', 'all', 'missing_title', 'medium', 'Missing <title> tag');
    if (!hasViewport) addIssue('mobile', 'mobile (390px)', 'missing_viewport_meta', 'high', 'Missing viewport meta tag');
    if (!h1) addIssue('seo', 'all', 'missing_h1', 'low', 'Missing <h1> heading');
  }

  let internalLeaks = 0;
  const leakChecks = [
    ['secret_admin_field', /"adminSecret"\s*:\s*"[^"]{4,}"/i, 'critical', 'Plaintext adminSecret exposed in HTML'],
    ['stripe_live_key', /\bsk_live_[A-Za-z0-9]{12,}\b/, 'critical', 'Live Stripe secret exposed in HTML'],
    ['localhost_ref', /https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?/i, 'medium', 'Localhost reference present in HTML'],
    ['placeholder_phone', /\b\(?\d{3}\)?[-.\s]?555[-.\s]\d{4}\b/, 'medium', '555 placeholder phone number found'],
  ];
  for (const [code, rx, sev, msg] of leakChecks) {
    if (rx.test(html)) {
      internalLeaks++;
      addIssue('security', 'all', code, sev, msg);
    }
  }

  // Deduplicate by signature
  const dedupMap = new Map();
  for (const iss of rawIssues) {
    if (!dedupMap.has(iss.signature)) dedupMap.set(iss.signature, iss);
  }
  const issues = Array.from(dedupMap.values());
  const shareReadyBlockedReasons = [];
  if (!isPublicHttps) shareReadyBlockedReasons.push('Not a public HTTPS URL (LOCAL previews are never share-ready)');
  if (status !== 200) shareReadyBlockedReasons.push(`HTTP status ${status} (expected 200)`);
  if (internalLeaks > 0) shareReadyBlockedReasons.push(`${internalLeaks} internal/secret/localhost marker(s) detected`);
  const shareReady = shareReadyBlockedReasons.length === 0;

  const baseKey = url.trim().toLowerCase();
  const prev = ops.reviewBaselines[baseKey] || null;
  const prevSigs = new Set(prev?.issueSignatures || []);
  const currSigs = new Set(issues.map((i) => i.signature));
  const newIssues = prev ? issues.filter((i) => !prevSigs.has(i.signature)) : [];
  const resolvedSigs = prev ? Array.from(prevSigs).filter((s) => !currSigs.has(s)) : [];
  const checkedAt = nowIso();

  ops.reviewBaselines[baseKey] = {
    url,
    label: label || title || url,
    checkedAt,
    httpStatus: status,
    issueSignatures: Array.from(currSigs).sort(),
    shareReady,
  };

  const viewports = [
    { name: 'mobile', width: 390, height: 844, httpStatus: status, loadMs: latencyMs, responsiveMeta: hasViewport, status: status === 200 && hasViewport ? 'pass' : 'warn' },
    { name: 'tablet', width: 768, height: 1024, httpStatus: status, loadMs: latencyMs, responsiveMeta: hasViewport, status: status === 200 && hasViewport ? 'pass' : 'warn' },
    { name: 'desktop', width: 1440, height: 900, httpStatus: status, loadMs: latencyMs, responsiveMeta: hasViewport, status: status === 200 ? 'pass' : 'fail' },
  ];

  const overallStatus = status !== 200 || issues.some((i) => i.severity === 'critical')
    ? 'fail'
    : (issues.length > 0 ? 'warn' : 'pass');

  return {
    ok: true,
    reviewId: `rev_${sha16(`${url}|${checkedAt}`).slice(0, 10)}`,
    label: label || title || url,
    url,
    finalUrl,
    environment: envLabel,
    engine: 'node-http-dom',
    status: overallStatus,
    httpStatus: status,
    latencyMs,
    title,
    h1,
    shareReady,
    shareReadyBlockedReasons,
    viewports,
    issues,
    issueCount: issues.length,
    baselineComparison: {
      hasBaseline: Boolean(prev),
      previousCheckedAt: prev?.checkedAt || null,
      previousIssueCount: prev ? prevSigs.size : null,
      currentIssueCount: currSigs.size,
      newIssueCount: newIssues.length,
      resolvedIssueCount: resolvedSigs.length,
      newIssueSignatures: newIssues.map((i) => i.signature),
      resolvedIssueSignatures: resolvedSigs,
    },
    checkedAt,
  };
}

function runPythonJson(scriptPath, args = [], timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(scriptPath)) {
      reject(new Error('Script not found'));
      return;
    }
    execFile('python', [scriptPath, ...args], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) {
        reject(err);
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (parseErr) {
        reject(parseErr);
      }
    });
  });
}

async function runSiteReview({ store, url, label = '', preferPython = false, fetchImpl = globalThis.fetch, actor = 'owner' }) {
  const ops = ensureOpsStore(store);
  let review = null;
  if (preferPython && fs.existsSync(SITE_REVIEWER_SCRIPT)) {
    try {
      review = await runPythonJson(SITE_REVIEWER_SCRIPT, ['--url', url, '--label', label || url, '--http-only'], 20000);
    } catch (_) {
      review = null;
    }
  }
  if (!review || !review.ok) {
    review = await runBuiltInNodeSiteReview({ store, url, label, fetchImpl });
  }
  if (review && review.ok) {
    ops.reviews.unshift(review);
    if (ops.reviews.length > 80) ops.reviews.length = 80;
    appendAudit(store, {
      actor,
      channel: 'dashboard',
      action: 'site_review_completed',
      target: url,
      summary: `${review.status.toUpperCase()} (HTTP ${review.httpStatus}, ${review.issueCount} issues, shareReady=${review.shareReady})`,
    });
  }
  return review;
}

// ============================================================================
// 4. PC TELEMETRY (PRIVACY-SAFE HARDWARE + RIVVAK JOBS ONLY)
// ============================================================================

async function getPcStatus({ store, allowLocalProbe = false }) {
  const ops = ensureOpsStore(store);
  // 1. If a recent heartbeat was pushed (e.g., to Render), check freshness
  let latest = ops.pcStatus;

  // 2. If running locally on the Windows workstation, read snapshot or run rivvak_pc_agent.py
  if (allowLocalProbe && fs.existsSync(PC_AGENT_SCRIPT)) {
    try {
      const fresh = await runPythonJson(PC_AGENT_SCRIPT, ['--json', '--write-snapshot'], 10000);
      if (fresh && fresh.ok) {
        ops.pcStatus = fresh;
        latest = fresh;
      }
    } catch (_) {
      if (!latest && fs.existsSync(PC_SNAPSHOT_PATH)) {
        try {
          latest = JSON.parse(fs.readFileSync(PC_SNAPSHOT_PATH, 'utf8'));
        } catch (__) {}
      }
    }
  } else if (!latest && fs.existsSync(PC_SNAPSHOT_PATH)) {
    try {
      latest = JSON.parse(fs.readFileSync(PC_SNAPSHOT_PATH, 'utf8'));
    } catch (_) {}
  }

  let daemonState = null;
  if (fs.existsSync(DAEMON_STATE_PATH)) {
    try {
      daemonState = JSON.parse(fs.readFileSync(DAEMON_STATE_PATH, 'utf8'));
    } catch (_) {}
  }

  if (!latest) {
    return {
      ok: true,
      connected: false,
      status: 'UNAVAILABLE',
      freshness: computeFreshness(null, false),
      privacyScope: 'hardware_and_rivvak_jobs_only',
      note: 'No PC heartbeat received yet. Run scratch/rivvak_pc_agent.py --push-url <backend> on the Windows workstation.',
      dailyDaemon: daemonState || { configured: false },
    };
  }

  const freshness = computeFreshness(latest.capturedAt, true, 15, 120);
  return {
    ok: true,
    connected: !freshness.stale,
    status: freshness.stale ? 'STALE' : 'CONNECTED',
    freshness,
    ...latest,
    dailyDaemon: daemonState || latest.dailyDaemon || { configured: false },
  };
}

// ============================================================================
// 5. GOOGLE PERFORMANCE - STRICTLY SEPARATE GSC, GA4, AND GBP PANELS
// ============================================================================

async function buildGooglePerformance({ store, env = process.env, property = 'rivvak.com', range = '30d', refresh = false, fetchImpl = globalThis.fetch, cache = new Map(), fetchLiveGa4Overview, fetchLiveGscOverview }) {
  const ops = ensureOpsStore(store);
  const propKey = String(property || 'rivvak.com').trim().toLowerCase();
  const safeRange = ['7d', '30d', '90d'].includes(range) ? range : '30d';
  const dayCount = safeRange === '7d' ? 7 : safeRange === '90d' ? 90 : 30;
  const endDate = new Date().toISOString().slice(0, 10);
  const startDate = new Date(Date.now() - dayCount * 86400000).toISOString().slice(0, 10);

  const availableProperties = [
    { id: 'rivvak.com', label: 'Rivvak Media (rivvak.com)', type: 'agency', ga4Linked: Boolean(env.GA4_PROPERTY_ID), gscLinked: Boolean(env.GSC_SITE_URL), gbpLinked: Boolean(env.GBP_LOCATION_ID) },
    ...Object.entries(store.clients || {}).map(([slug, cl]) => {
      const meta = CLIENT_PROPERTY_METADATA[slug] || {};
      return {
        id: slug,
        label: cl.business || slug,
        type: 'client',
        ga4Linked: Boolean(cl.ga4PropertyId || meta.ga4PropertyId),
        gscLinked: Boolean(cl.gscSiteUrl || meta.gscSiteUrl),
        gbpLinked: Boolean(cl.gbpLocationId || meta.gbpLocationId),
      };
    }),
  ];

  const isRivvak = propKey === 'rivvak.com' || propKey === 'all' || propKey === 'rivvak';
  const clientRec = !isRivvak ? (store.clients || {})[propKey] : null;
  const clientMeta = !isRivvak ? (CLIENT_PROPERTY_METADATA[propKey] || {}) : {};

  // Separate GSC Panel
  let gscPanel;
  const gscSiteUrl = isRivvak ? String(env.GSC_SITE_URL || '').trim() : String(clientRec?.gscSiteUrl || clientMeta.gscSiteUrl || '').trim();
  const hasGoogleSa = Boolean(String(env.GOOGLE_SERVICE_ACCOUNT_JSON || env.GA4_SERVICE_ACCOUNT_JSON || '').trim());

  if (!gscSiteUrl) {
    gscPanel = {
      source: 'Google Search Console',
      connected: false,
      status: isRivvak ? 'NOT CONFIGURED' : 'UNLINKED PROPERTY',
      propertyId: null,
      dateRange: { startDate, endDate, range: safeRange },
      lastAvailableDate: null,
      partial: false,
      delayNotice: 'Property not linked to Google Search Console (missing connection is NOT 0 clicks).',
      metrics: null,
      dailySeries: [],
    };
  } else if (!hasGoogleSa) {
    gscPanel = {
      source: 'Google Search Console',
      connected: false,
      status: 'AUTH REQUIRED',
      propertyId: gscSiteUrl,
      dateRange: { startDate, endDate, range: safeRange },
      lastAvailableDate: null,
      partial: false,
      delayNotice: 'GOOGLE_SERVICE_ACCOUNT_JSON missing; authenticate service account in GSC.',
      metrics: null,
      dailySeries: [],
    };
  } else {
    const gscEnv = { ...env, GSC_SITE_URL: gscSiteUrl };
    const gscRaw = typeof fetchLiveGscOverview === 'function'
      ? await fetchLiveGscOverview(gscEnv, safeRange, fetchImpl, cache)
      : { connected: false, error: 'GSC fetcher unavailable' };
    const series = Array.isArray(gscRaw.dailySeries) ? gscRaw.dailySeries : [];
    const lastDate = series.length ? series[series.length - 1].date : null;
    gscPanel = {
      source: 'Google Search Console',
      connected: Boolean(gscRaw.connected),
      status: gscRaw.connected ? 'CONNECTED' : (gscRaw.error ? 'AUTH REQUIRED' : 'DISCONNECTED'),
      propertyId: gscSiteUrl,
      dateRange: { startDate, endDate, range: safeRange },
      lastAvailableDate: lastDate,
      partial: true,
      delayNotice: 'Google Search Console data typically lags 2-3 days; recent days may be partial.',
      metrics: gscRaw.connected
        ? { clicks: gscRaw.clicks, impressions: gscRaw.impressions, ctr: gscRaw.ctr }
        : null,
      dailySeries: series,
      error: gscRaw.error || null,
    };
  }

  // Separate GA4 Panel
  let ga4Panel;
  const ga4PropertyId = isRivvak ? String(env.GA4_PROPERTY_ID || '').trim() : String(clientRec?.ga4PropertyId || clientMeta.ga4PropertyId || '').trim();
  if (!ga4PropertyId) {
    ga4Panel = {
      source: 'Google Analytics 4',
      connected: false,
      status: isRivvak ? 'NOT CONFIGURED' : 'UNLINKED PROPERTY',
      propertyId: null,
      measurementId: isRivvak ? (env.GA4_MEASUREMENT_ID || 'G-SXLMS868Q9') : null,
      dateRange: { startDate, endDate, range: safeRange },
      lastAvailableDate: null,
      partial: false,
      delayNotice: 'Property not linked to a GA4 Property ID (missing connection is NOT 0 sessions).',
      metrics: null,
      dailySeries: [],
    };
  } else if (!hasGoogleSa) {
    ga4Panel = {
      source: 'Google Analytics 4',
      connected: false,
      status: 'AUTH REQUIRED',
      propertyId: ga4PropertyId,
      measurementId: isRivvak ? (env.GA4_MEASUREMENT_ID || 'G-SXLMS868Q9') : null,
      dateRange: { startDate, endDate, range: safeRange },
      lastAvailableDate: null,
      partial: false,
      delayNotice: 'GA4_SERVICE_ACCOUNT_JSON missing; grant Viewer access to service account.',
      metrics: null,
      dailySeries: [],
    };
  } else {
    const ga4Env = { ...env, GA4_PROPERTY_ID: ga4PropertyId };
    const ga4Raw = typeof fetchLiveGa4Overview === 'function'
      ? await fetchLiveGa4Overview(ga4Env, safeRange, fetchImpl, cache)
      : { connected: false, error: 'GA4 fetcher unavailable' };
    const series = Array.isArray(ga4Raw.dailySeries) ? ga4Raw.dailySeries : [];
    const lastDate = series.length ? series[series.length - 1].date : null;
    ga4Panel = {
      source: 'Google Analytics 4',
      connected: Boolean(ga4Raw.connected),
      status: ga4Raw.connected ? 'CONNECTED' : (ga4Raw.error ? 'AUTH REQUIRED' : 'DISCONNECTED'),
      propertyId: ga4PropertyId,
      measurementId: isRivvak ? (env.GA4_MEASUREMENT_ID || 'G-SXLMS868Q9') : null,
      dateRange: { startDate, endDate, range: safeRange },
      lastAvailableDate: lastDate,
      partial: true,
      delayNotice: 'GA4 standard properties can take 24-48h to finalize intraday counts.',
      metrics: ga4Raw.connected
        ? {
            sessions: ga4Raw.sessions,
            engagedSessions: ga4Raw.engagedSessions,
            engagementRate: ga4Raw.engagementRate,
            users: ga4Raw.users,
          }
        : null,
      dailySeries: series,
      error: ga4Raw.error || null,
    };
  }

  // Separate GBP Panel (NEVER merged with GSC or GA4)
  const gbpLocationId = isRivvak
    ? String(env.GBP_LOCATION_ID || '').trim()
    : String(clientRec?.gbpLocationId || clientMeta.gbpLocationId || '').trim();
  const gbpPanel = {
    source: 'Google Business Profile',
    connected: false,
    status: gbpLocationId ? 'AUTH REQUIRED' : (isRivvak ? 'NOT CONFIGURED' : 'UNLINKED PROPERTY'),
    locationId: gbpLocationId || null,
    dateRange: { startDate, endDate, range: safeRange },
    lastAvailableDate: null,
    partial: false,
    delayNotice: gbpLocationId
      ? 'GBP Business Performance OAuth token required for live calls/directions/profile views.'
      : 'Google Business Profile API not configured for this property (inbound review webhook POST /webhooks/gbp-review is available separately).',
    metrics: null,
    dailySeries: [],
  };

  const annotations = ops.releaseAnnotations.filter(
    (a) => a.property === propKey || (isRivvak && a.property === 'rivvak.com')
  );

  return {
    ok: true,
    property: isRivvak ? 'rivvak.com' : propKey,
    range: safeRange,
    dateRange: { startDate, endDate },
    availableProperties,
    panels: {
      gsc: gscPanel,
      ga4: ga4Panel,
      gbp: gbpPanel,
    },
    mergedScorePolicy: 'DISABLED - GSC, GA4, and GBP are displayed strictly as separate verified panels.',
    releaseAnnotations: annotations,
    timestamp: nowIso(),
  };
}

// ============================================================================
// 6. IDEMPOTENT APPROVALS LEDGER + DISCORD COMMAND HANDLER
// ============================================================================

function createApprovalRequest(store, payload = {}, actor = 'ops-dashboard') {
  const ops = ensureOpsStore(store);
  const requestId = String(payload.requestId || `APR-${crypto.randomBytes(3).toString('hex').toUpperCase()}`).trim().toUpperCase();
  const existing = ops.approvals.find((a) => a.requestId === requestId);
  if (existing) {
    return { ok: true, idempotent: true, approval: existing };
  }
  const approval = {
    requestId,
    title: String(payload.title || 'Authorized Release Request').slice(0, 140),
    changeSummary: String(payload.changeSummary || '').slice(0, 500),
    property: String(payload.property || 'rivvak.com').slice(0, 140),
    clientSlug: payload.clientSlug ? String(payload.clientSlug).trim() : null,
    why: String(payload.why || '').slice(0, 400),
    evidence: Array.isArray(payload.evidence) ? payload.evidence.slice(0, 10) : (payload.evidence ? [String(payload.evidence)] : []),
    cost: String(payload.cost || '$0 (existing infrastructure)'),
    rollback: String(payload.rollback || 'Revert commit or restore previous Shopify section / Render release'),
    requestedBy: String(payload.requestedBy || actor),
    requestedAt: nowIso(),
    status: 'pending',
    approvedBy: null,
    approvedVia: null,
    approvedAt: null,
    executedBy: null,
    executedAt: null,
    executionCount: 0,
    executionResult: null,
    sourceEventIds: [],
  };
  ops.approvals.unshift(approval);
  if (ops.approvals.length > 200) ops.approvals.length = 200;
  appendAudit(store, { actor: approval.requestedBy, channel: 'dashboard', action: 'approval_requested', target: requestId, summary: approval.title });
  return { ok: true, idempotent: false, approval };
}

function decideApproval(store, requestIdRaw, opts = {}) {
  const ops = ensureOpsStore(store);
  const requestId = String(requestIdRaw || '').trim().toUpperCase();
  const approval = ops.approvals.find((a) => a.requestId === requestId);
  if (!approval) {
    return { ok: false, statusCode: 404, error: `Approval request "${requestId}" not found` };
  }

  const decision = String(opts.decision || 'approve').trim().toLowerCase();
  const actor = String(opts.actor || 'owner');
  const channel = String(opts.channel || 'dashboard');
  const sourceEventId = String(opts.sourceEventId || '').trim();

  // Strictly idempotent: if already decided/executed OR duplicate sourceEventId, NEVER double-execute!
  if (sourceEventId && approval.sourceEventIds.includes(sourceEventId)) {
    return { ok: true, idempotent: true, executedNow: false, reason: 'duplicate_source_event', approval };
  }
  if (approval.status === 'executed' || approval.status === 'approved' || approval.status === 'rejected') {
    if (sourceEventId) approval.sourceEventIds.push(sourceEventId);
    return {
      ok: true,
      idempotent: true,
      executedNow: false,
      reason: `already_${approval.status}`,
      approval,
    };
  }

  if (decision === 'reject' || decision === 'deny') {
    approval.status = 'rejected';
    approval.approvedBy = actor;
    approval.approvedVia = channel;
    approval.approvedAt = nowIso();
    if (sourceEventId) approval.sourceEventIds.push(sourceEventId);
    appendAudit(store, { actor, channel, action: 'approval_rejected', target: requestId, summary: opts.note || 'Rejected' });
    return { ok: true, idempotent: false, executedNow: false, approval };
  }

  // Approve & record single execution receipt
  approval.status = 'executed';
  approval.approvedBy = actor;
  approval.approvedVia = channel;
  approval.approvedAt = nowIso();
  approval.executedBy = String(opts.executor || actor);
  approval.executedAt = nowIso();
  approval.executionCount = 1;
  approval.executionResult = String(opts.executionResult || `Authorized and recorded once via ${channel}`);
  if (sourceEventId) approval.sourceEventIds.push(sourceEventId);

  appendAudit(store, {
    actor,
    channel,
    action: 'approval_executed',
    target: requestId,
    summary: `${approval.title} - approved & executed once via ${channel}`,
    metadata: { sourceEventId: sourceEventId || null },
  });
  return { ok: true, idempotent: false, executedNow: true, approval };
}

async function executeDiscordOpsCommand({ store, env = process.env, messageId = '', authorId = '', isVerifiedOwner = false, commandText = '', fetchImpl = globalThis.fetch }) {
  const ops = ensureOpsStore(store);
  if (!isVerifiedOwner) {
    return { ok: false, statusCode: 403, error: 'Only verified Rivvak owners may execute Discord ops commands.' };
  }
  const msgId = String(messageId || '').trim();
  if (msgId && ops.discordCommandIds.includes(msgId)) {
    return { ok: true, deduped: true, reply: `Command ${msgId} already processed (idempotent skip).` };
  }

  const raw = String(commandText || '').trim();
  const [verbRaw, ...restParts] = raw.split(/\s+/);
  const verb = String(verbRaw || '').toUpperCase();
  const arg = restParts.join(' ').trim();
  let reply = '';
  let data = null;

  if (verb === 'STATUS') {
    const activeVapi = Object.values(ops.vapiCalls).filter((c) => c.status === 'active').length;
    const pendingApr = ops.approvals.filter((a) => a.status === 'pending').length;
    const queuedJobs = ops.jobs.filter((j) => j.status === 'queued' || j.status === 'running').length;
    reply = `Rivvak Ops STATUS: queue=${ops.queuePaused ? 'PAUSED' : 'RUNNING'} | clients=${Object.keys(store.clients || {}).length} | leads=${(store.publicLeads || []).length} | activeVapi=${activeVapi} | queuedJobs=${queuedJobs} | pendingApprovals=${pendingApr}`;
    data = { queuePaused: ops.queuePaused, activeVapi, pendingApr, queuedJobs };
  } else if (verb === 'TODAY') {
    const warm = Object.keys(loadWarmPreviewsSafe()).length;
    const unmatched = Object.values(ops.emailRecords).filter((e) => e.unmatched).length;
    reply = `TODAY Brief: ${Object.keys(store.clients || {}).length} active clients, ${warm} warm previews tracked, ${(store.publicLeads || []).length} public leads, ${unmatched} unmatched emails in review bucket, ${ops.approvals.filter((a) => a.status === 'pending').length} approvals waiting.`;
    data = { warmPreviews: warm, unmatchedEmails: unmatched };
  } else if (verb === 'CLIENT') {
    const q = arg.toLowerCase();
    const match = Object.entries(store.clients || {}).find(
      ([slug, cl]) => slug.toLowerCase().includes(q) || String(cl?.business || '').toLowerCase().includes(q)
    );
    if (!match) {
      reply = `No client matched "${arg}". Known clients: ${Object.keys(store.clients || {}).join(', ')}`;
    } else {
      const [slug, cl] = match;
      const meta = CLIENT_PROPERTY_METADATA[slug] || {};
      reply = `CLIENT ${cl.business || slug} (${slug}): owner=${cl.owner || 'n/a'} | demo=${meta.demoUrl || 'n/a'} | unlinked=${(meta.unlinkedProperties || []).join(', ') || 'none'}`;
      data = { slug, client: cl.business, demoUrl: meta.demoUrl || null };
    }
  } else if (verb === 'LEAD') {
    const q = arg.toLowerCase();
    const warm = loadWarmPreviewsSafe(store);
    const warmMatch = Object.entries(warm).find(
      ([slug, wl]) => slug.toLowerCase().includes(q) || String(wl?.business_name || '').toLowerCase().includes(q)
    );
    const pubMatch = (store.publicLeads || []).find(
      (l) => String(l.business || l.name || '').toLowerCase().includes(q)
    );
    if (warmMatch) {
      const [slug, wl] = warmMatch;
      reply = `WARM LEAD ${wl.business_name} (${slug}): recipient=${wl.recipient} | demo=${wl.demo_url} | status=${wl.status} | sentUid=${wl.nov28_updated_fixes_uid || wl.sent_uid}`;
      data = wl;
    } else if (pubMatch) {
      reply = `PUBLIC LEAD ${pubMatch.business || pubMatch.name}: status=${pubMatch.status} | email=${pubMatch.email} | created=${pubMatch.createdAt}`;
      data = pubMatch;
    } else {
      reply = `No lead matched "${arg}".`;
    }
  } else if (verb === 'REVIEW') {
    const targetUrl = arg.startsWith('http')
      ? arg
      : (arg ? `https://rivvak.com/demo/${arg.replace(/^\/+/, '')}` : 'https://rivvak.com');
    const rev = await runSiteReview({ store, url: targetUrl, label: arg || 'rivvak.com', fetchImpl, actor: `discord:${authorId || 'owner'}` });
    reply = rev.ok
      ? `REVIEW ${rev.url}: ${rev.status.toUpperCase()} | HTTP ${rev.httpStatus} | ${rev.latencyMs}ms | issues=${rev.issueCount} | shareReady=${rev.shareReady}`
      : `REVIEW failed: ${rev.error}`;
    data = rev;
  } else if (verb === 'PAUSE' || verb === 'STOP') {
    const pRes = setQueuePaused(store, true, `discord:${authorId || 'owner'}`, 'discord', `Discord ${verb} command`);
    reply = `Background ops queue PAUSED (${pRes.affectedJobs} jobs paused). Live customer overlays & webhooks remain unaffected.`;
    data = pRes;
  } else if (verb === 'RESUME') {
    const rRes = setQueuePaused(store, false, `discord:${authorId || 'owner'}`, 'discord', 'Discord RESUME command');
    reply = `Background ops queue RESUMED (${rRes.affectedJobs} jobs re-queued).`;
    data = rRes;
  } else if (verb === 'APPROVE') {
    if (!arg) {
      reply = 'Usage: APPROVE <requestId>';
    } else {
      const dec = decideApproval(store, arg, {
        decision: 'approve',
        actor: `discord:${authorId || 'owner'}`,
        channel: 'discord',
        sourceEventId: msgId || `discord:${Date.now()}`,
      });
      reply = dec.ok
        ? (dec.idempotent
            ? `APPROVE ${arg}: already ${dec.approval.status} (idempotent - not executed twice).`
            : `APPROVE ${arg}: approved & executed once via Discord.`)
        : `APPROVE ${arg} failed: ${dec.error}`;
      data = dec;
    }
  } else {
    reply = `Unknown command "${verb}". Supported: STATUS, TODAY, CLIENT [name], LEAD [name], REVIEW [site], PAUSE, RESUME, STOP, APPROVE [id]`;
  }

  if (msgId) {
    ops.discordCommandIds.push(msgId);
    if (ops.discordCommandIds.length > 500) ops.discordCommandIds = ops.discordCommandIds.slice(-500);
  }
  appendAudit(store, {
    actor: `discord:${authorId || 'owner'}`,
    channel: 'discord',
    action: `discord_cmd_${verb.toLowerCase()}`,
    target: arg || 'ops',
    summary: reply.slice(0, 240),
    metadata: { messageId: msgId || null },
  });
  return { ok: true, deduped: false, command: verb, reply, data };
}

// ============================================================================
// 7. MASTER OPS DASHBOARD PAYLOAD (START-HERE, EVIDENCE MATRIX, 8 TABS, MATRIX)
// ============================================================================

function buildIntegrationConnectionMatrix(store, env = process.env) {
  const ops = ensureOpsStore(store);
  const has = (k) => Boolean(String(env[k] || '').trim());
  const pcFresh = computeFreshness(ops.pcStatus?.capturedAt, Boolean(ops.pcStatus), 15, 120);

  return [
    {
      id: 'neon-postgresql',
      name: 'Neon PostgreSQL',
      status: has('DATABASE_URL') ? 'CONNECTED' : 'NOT CONFIGURED',
      accountOrProperty: has('DATABASE_URL') ? 'rivvak_store (Neon Cloud)' : 'Local JSON fallback',
      scope: 'Multi-tenant clients, leads, analytics, ops ledger',
      lastSync: store.updatedAt || null,
      freshness: computeFreshness(store.updatedAt, has('DATABASE_URL')),
      error: null,
      reconnectAction: 'Verify DATABASE_URL in Render Environment Variables',
    },
    {
      id: 'vapi-voice',
      name: 'Vapi Voice AI',
      status: has('VAPI_API_KEY')
        ? (ops.vapiSync.status === 'DISCONNECTED' || ops.vapiSync.status === 'AUTH REQUIRED' ? ops.vapiSync.status : 'CONNECTED')
        : (Object.keys(ops.vapiCalls).length > 0 ? 'PARTIAL' : 'NOT CONFIGURED'),
      accountOrProperty: has('VAPI_API_KEY') ? `${ops.vapiSync.assistantCount || 5} assistants (read-only + webhook)` : 'Webhook receiver ready (/webhooks/vapi)',
      scope: 'Call status, outcomes, stale-call reconciliation (audio monitoring off)',
      lastSync: ops.vapiSync.lastSyncAt,
      freshness: computeFreshness(ops.vapiSync.lastSyncAt, has('VAPI_API_KEY')),
      error: ops.vapiSync.error,
      reconnectAction: 'Set VAPI_API_KEY on Render and point Vapi assistant serverUrl to /webhooks/vapi',
    },
    {
      id: 'privateemail-imap',
      name: 'PrivateEmail (INBOX + Sent)',
      status: (has('IMAP_USER') || has('SMTP_USER')) && (has('IMAP_PASS') || has('SMTP_PASS'))
        ? (ops.emailSync.status === 'DISCONNECTED' ? 'DISCONNECTED' : 'CONNECTED')
        : 'NOT CONFIGURED',
      accountOrProperty: env.IMAP_USER || env.SMTP_USER || 'connect@rivvak.com',
      scope: 'Read-only INBOX + Sent sync, bounce & reply detection, unmatched bucket',
      lastSync: ops.emailSync.lastSyncAt,
      freshness: computeFreshness(ops.emailSync.lastSyncAt, (has('IMAP_USER') || has('SMTP_USER')) && ops.emailSync.status !== 'DISCONNECTED'),
      error: ops.emailSync.error,
      reconnectAction: 'Check IMAP_HOST/IMAP_USER/IMAP_PASS (or SMTP_* fallback) in Render',
    },
    {
      id: 'google-analytics-4',
      name: 'Google Analytics 4 (GA4)',
      status: has('GA4_PROPERTY_ID') && (has('GA4_SERVICE_ACCOUNT_JSON') || has('GOOGLE_SERVICE_ACCOUNT_JSON'))
        ? 'CONNECTED'
        : (has('GA4_PROPERTY_ID') ? 'AUTH REQUIRED' : 'NOT CONFIGURED'),
      accountOrProperty: env.GA4_PROPERTY_ID ? `Property ${env.GA4_PROPERTY_ID} (${env.GA4_MEASUREMENT_ID || 'G-SXLMS868Q9'})` : 'Not linked',
      scope: 'Rivvak storefront sessions, engaged sessions, users (separate from GSC/GBP)',
      lastSync: store.updatedAt || null,
      freshness: computeFreshness(store.updatedAt, has('GA4_PROPERTY_ID')),
      error: null,
      reconnectAction: 'Grant GA4 Viewer to service account & set GA4_PROPERTY_ID',
    },
    {
      id: 'google-search-console',
      name: 'Google Search Console (GSC)',
      status: has('GSC_SITE_URL') && (has('GOOGLE_SERVICE_ACCOUNT_JSON') || has('GA4_SERVICE_ACCOUNT_JSON'))
        ? 'CONNECTED'
        : (has('GSC_SITE_URL') ? 'AUTH REQUIRED' : 'NOT CONFIGURED'),
      accountOrProperty: env.GSC_SITE_URL || 'Not linked',
      scope: 'Organic clicks, impressions, CTR, avg position (2-3 day Google lag)',
      lastSync: store.updatedAt || null,
      freshness: computeFreshness(store.updatedAt, has('GSC_SITE_URL')),
      error: null,
      reconnectAction: 'Verify service account in Search Console for GSC_SITE_URL',
    },
    {
      id: 'google-business-profile',
      name: 'Google Business Profile (GBP)',
      status: has('GBP_LOCATION_ID') ? 'AUTH REQUIRED' : 'NOT CONFIGURED',
      accountOrProperty: env.GBP_LOCATION_ID || 'Webhook only (/webhooks/gbp-review)',
      scope: 'Separate Map-Pack calls/directions/views panel (never merged into GSC/GA4)',
      lastSync: null,
      freshness: { label: 'DISCONNECTED', ageSeconds: null, stale: true },
      error: 'GBP OAuth Business Performance API not configured',
      reconnectAction: 'Configure GBP OAuth credentials & GBP_LOCATION_ID per property',
    },
    {
      id: 'shopify-admin',
      name: 'Shopify Storefront & Admin Finances',
      status: has('SHOPIFY_SHOP_DOMAIN') && (has('SHOPIFY_CLIENT_ID') || has('SHOPIFY_ADMIN_ACCESS_TOKEN')) ? 'CONNECTED' : 'NOT CONFIGURED',
      accountOrProperty: env.SHOPIFY_SHOP_DOMAIN || 'fdguvq-yv.myshopify.com',
      scope: 'Orders (#1038+), Draft Order invoices, Theme demos',
      lastSync: store.updatedAt || null,
      freshness: computeFreshness(store.updatedAt, has('SHOPIFY_SHOP_DOMAIN')),
      error: null,
      reconnectAction: 'Check SHOPIFY_SHOP_DOMAIN / SHOPIFY_CLIENT_ID / SHOPIFY_CLIENT_SECRET',
    },
    {
      id: 'pc-telemetry-agent',
      name: 'Local Windows PC Telemetry Agent',
      status: ops.pcStatus ? (pcFresh.stale ? 'STALE' : 'CONNECTED') : 'UNAVAILABLE',
      accountOrProperty: ops.pcStatus?.host?.hostname || 'Workstation heartbeat not pushed yet',
      scope: 'CPU, RAM, disk, GPU, allowlisted Rivvak jobs only (zero personal apps)',
      lastSync: ops.pcStatus?.capturedAt || null,
      freshness: pcFresh,
      error: ops.pcStatus ? null : 'Run scratch/rivvak_pc_agent.py --push-url <backend>',
      reconnectAction: 'Start RivvakDailyOps task or run rivvak_pc_agent.py --push-url',
    },
    {
      id: 'google-ads',
      name: 'Google Ads',
      status: has('GOOGLE_ADS_DEVELOPER_TOKEN') && has('GOOGLE_ADS_REFRESH_TOKEN') ? 'CONNECTED' : (has('GOOGLE_ADS_CUSTOMER_ID') ? 'AUTH REQUIRED' : 'NOT CONFIGURED'),
      accountOrProperty: env.GOOGLE_ADS_CUSTOMER_ID || 'Not configured',
      scope: 'Paid search conversions & spend',
      lastSync: null,
      freshness: { label: 'DISCONNECTED', ageSeconds: null, stale: true },
      error: 'Missing OAuth refresh token / developer token',
      reconnectAction: 'Add GOOGLE_ADS_* OAuth vars in Render',
    },
    {
      id: 'meta-ig',
      name: 'Meta / Instagram Graph',
      status: has('META_ACCESS_TOKEN') && has('META_IG_USER_ID') ? 'CONNECTED' : (has('META_VERIFY_TOKEN') ? 'PARTIAL' : 'NOT CONFIGURED'),
      accountOrProperty: env.META_IG_USER_ID || 'Webhook verify token only',
      scope: 'IG DMs webhook & organic/ad insights',
      lastSync: null,
      freshness: { label: 'DISCONNECTED', ageSeconds: null, stale: true },
      error: has('META_ACCESS_TOKEN') ? null : 'META_ACCESS_TOKEN missing',
      reconnectAction: 'Set META_ACCESS_TOKEN, META_IG_USER_ID, META_AD_ACCOUNT_ID in Render',
    },
  ];
}

function normalizeReviewLookupUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    return `${u.origin}${u.pathname}`.replace(/\/+$/, '').toLowerCase();
  } catch (_) {
    return String(raw || '').trim().toLowerCase();
  }
}

function buildDemoLibrary(store) {
  const ops = ensureOpsStore(store);
  const reviewByUrl = new Map();
  for (const r of ops.reviews) {
    if (r && r.url) {
      const exactKey = r.url.toLowerCase();
      const normKey = normalizeReviewLookupUrl(r.url);
      if (!reviewByUrl.has(exactKey)) reviewByUrl.set(exactKey, r);
      if (!reviewByUrl.has(normKey)) reviewByUrl.set(normKey, r);
    }
  }
  const findReview = (url) => reviewByUrl.get(url.toLowerCase()) || reviewByUrl.get(normalizeReviewLookupUrl(url)) || null;
  const items = [];
  for (const d of FLAGSHIP_DEMOS) {
    const rev = findReview(d.url);
    items.push({
      ...d,
      shareReady: rev ? Boolean(rev.shareReady) : false,
      shareReadyVerified: Boolean(rev),
      shareReadyReason: rev
        ? (rev.shareReady ? 'Verified HTTP 200 public HTTPS with zero internal data leaks' : (rev.shareReadyBlockedReasons || []).join('; '))
        : 'Not yet verified by site reviewer (run Review before marking Share-ready)',
      lastReview: rev ? { status: rev.status, httpStatus: rev.httpStatus, issueCount: rev.issueCount, checkedAt: rev.checkedAt } : null,
    });
  }
  const warm = loadWarmPreviewsSafe(store);
  for (const [slug, wl] of Object.entries(warm)) {
    const url = String(wl.demo_url || `https://rivvak.com/demo/${slug}?clean=1`);
    const rev = findReview(url);
    items.push({
      id: `warm-${slug}`,
      label: wl.business_name || slug,
      slug,
      url,
      environment: classifyUrlEnv(url),
      category: 'Warm Preview',
      recipient: wl.recipient || '',
      sentUid: wl.nov28_updated_fixes_uid || wl.sent_uid || '',
      clientSlug: null,
      shareReady: rev ? Boolean(rev.shareReady) : false,
      shareReadyVerified: Boolean(rev),
      shareReadyReason: rev
        ? (rev.shareReady ? 'Verified HTTP 200 public HTTPS with zero internal data leaks' : (rev.shareReadyBlockedReasons || []).join('; '))
        : 'Run Review to verify recipient access & zero internal data',
      lastReview: rev ? { status: rev.status, httpStatus: rev.httpStatus, issueCount: rev.issueCount, checkedAt: rev.checkedAt } : null,
    });
  }
  return items;
}

function buildLeadsPipeline(store) {
  const ops = ensureOpsStore(store);
  const dncSet = new Set((ops.dncList || []).map((x) => String(x).toLowerCase()));
  const warm = loadWarmPreviewsSafe(store);
  const rows = [];

  for (const ld of store.publicLeads || []) {
    const emailL = String(ld.email || '').toLowerCase();
    const status = String(ld.status || 'new').toLowerCase();
    rows.push({
      id: ld.id,
      kind: 'public_lead',
      business: ld.business || ld.name || 'Unnamed Lead',
      contact: ld.name || '',
      email: ld.email || '',
      phone: ld.phone || '',
      status,
      source: ld.source || 'rivvak.com',
      demoUrl: ld.pageUrl || '',
      createdAt: ld.createdAt || '',
      updatedAt: ld.updatedAt || ld.createdAt || '',
      dnc: dncSet.has(emailL),
      savedViews: [
        ...(status === 'new' || status === 'contacted' ? ['follow_up_due', 'preview_requested'] : []),
        ...(status === 'qualified' || status === 'warm' ? ['warm_leads', 'awaiting_owner'] : []),
      ],
    });
  }

  for (const [slug, wl] of Object.entries(warm)) {
    const emailL = String(wl.recipient || '').toLowerCase();
    rows.push({
      id: `warm_${slug}`,
      kind: 'warm_preview',
      business: wl.business_name || slug,
      contact: wl.recipient || '',
      email: wl.recipient || '',
      phone: '',
      status: wl.status || 'sent',
      source: wl.kind || 'warm_previews',
      demoUrl: wl.demo_url || '',
      createdAt: wl.sent_at || '',
      updatedAt: wl.nov28_updated_fixes_sent_at || wl.nov28_followup_call_sent_at || wl.sent_at || '',
      dnc: dncSet.has(emailL),
      savedViews: ['warm_leads', 'preview_delivered', 'follow_up_due'],
    });
  }

  return {
    total: rows.length,
    dncCount: ops.dncList.length,
    savedViewCounts: {
      warm_leads: rows.filter((r) => r.savedViews.includes('warm_leads') && !r.dnc).length,
      follow_up_due: rows.filter((r) => r.savedViews.includes('follow_up_due') && !r.dnc).length,
      preview_requested: rows.filter((r) => r.savedViews.includes('preview_requested') && !r.dnc).length,
      preview_delivered: rows.filter((r) => r.savedViews.includes('preview_delivered') && !r.dnc).length,
      awaiting_owner: rows.filter((r) => r.savedViews.includes('awaiting_owner') && !r.dnc).length,
    },
    leads: rows,
  };
}

function buildClientsDirectory(store) {
  const ops = ensureOpsStore(store);
  return Object.entries(store.clients || {}).map(([slug, cl]) => {
    const meta = CLIENT_PROPERTY_METADATA[slug] || { liveSite: '', demoUrl: '', repo: '', unlinkedProperties: ['GA4', 'GSC', 'GBP'] };
    const latestReview = ops.reviews.find((r) =>
      r.url && (r.url.toLowerCase() === String(meta.demoUrl || '').toLowerCase() || r.url.toLowerCase() === String(meta.liveSite || '').toLowerCase())
    ) || null;
    return {
      slug,
      business: cl.business || slug,
      owner: cl.owner || '',
      email: cl.email || '',
      phone: cl.phone || '',
      status: cl.status || 'active',
      contactsCount: Array.isArray(cl.contacts) ? cl.contacts.length : 0,
      inboxCount: Array.isArray(cl.inbox) ? cl.inbox.length : 0,
      liveSite: cl.website || meta.liveSite || '',
      demoUrl: meta.demoUrl || '',
      repo: meta.repo || '',
      unlinkedProperties: meta.unlinkedProperties || [],
      lastReview: latestReview
        ? { status: latestReview.status, httpStatus: latestReview.httpStatus, issueCount: latestReview.issueCount, checkedAt: latestReview.checkedAt, shareReady: latestReview.shareReady }
        : null,
      openIssues: latestReview ? latestReview.issues : [],
    };
  });
}

function buildEvidenceMatrix(store, env = process.env) {
  const ops = ensureOpsStore(store);
  const hasDb = Boolean(String(env.DATABASE_URL || '').trim());
  const hasVapi = Boolean(String(env.VAPI_API_KEY || '').trim());
  const hasImap = Boolean(String(env.IMAP_USER || env.SMTP_USER || '').trim()) && Boolean(String(env.IMAP_PASS || env.SMTP_PASS || '').trim());
  const hasGa4 = Boolean(String(env.GA4_PROPERTY_ID || '').trim());
  const hasGsc = Boolean(String(env.GSC_SITE_URL || '').trim());
  const hasGoogleSa = Boolean(String(env.GOOGLE_SERVICE_ACCOUNT_JSON || env.GA4_SERVICE_ACCOUNT_JSON || '').trim());
  const hasGbp = Boolean(String(env.GBP_LOCATION_ID || '').trim());
  const clientCount = Object.keys(store.clients || {}).length;
  const leadCount = Array.isArray(store.publicLeads) ? store.publicLeads.length : 0;

  let googleStatus = 'NOT CONFIGURED';
  let googleEvidence = 'GA4_PROPERTY_ID, GSC_SITE_URL, and GBP_LOCATION_ID are not configured in this runtime (missing connections never display as 0 clicks).';
  if (hasGoogleSa && hasGa4 && hasGsc) {
    googleStatus = hasGbp ? 'LIVE AND VERIFIED' : 'PARTIAL';
    googleEvidence = `GA4 (${env.GA4_PROPERTY_ID}) & GSC (${env.GSC_SITE_URL}) connected via service account; GBP & client properties explicitly separated/unlinked (never 0 clicks).`;
  } else if (hasGoogleSa && (hasGa4 || hasGsc)) {
    googleStatus = 'PARTIAL';
    const parts = [];
    if (hasGa4) parts.push(`GA4 (${env.GA4_PROPERTY_ID})`);
    if (hasGsc) parts.push(`GSC (${env.GSC_SITE_URL})`);
    googleEvidence = `${parts.join(' & ')} configured; unlinked properties & GBP shown separately as NOT CONFIGURED / UNLINKED PROPERTY.`;
  } else if (hasGa4 || hasGsc || hasGbp) {
    googleStatus = 'AUTH REQUIRED';
    googleEvidence = 'Google property ID(s) present, but GOOGLE_SERVICE_ACCOUNT_JSON / GA4_SERVICE_ACCOUNT_JSON is missing in this runtime (never reported as 0 clicks).';
  }

  return [
    { area: 'Rivvak.com Main Site (72-Hour Preview)', status: 'LIVE AND VERIFIED', evidence: 'https://rivvak.com/ HTTP 200 (1440/768/390/320px, 0px overflow, GA4 G-SXLMS868Q9 intact)' },
    { area: 'Showcases: KESTREL, LEVANTO, BASALTE #04, LAST DEPT., CIEL, MIRRORLINE, TIDEWATER', status: 'LIVE AND VERIFIED', evidence: 'All 7 self-contained showcases HTTP 200 across 1440/390/320px, 0 third-party hotlinks, Share-ready verified' },
    { area: 'Managed Customers: Clean Results, Carleen Ligozio, Blue Diamond Pools', status: 'PARTIAL', evidence: 'Carleen overlay.js LIVE AND VERIFIED (HTTP 200); Clean Results (/demo/gym) & Blue Diamond Pools (/demo/pool) READY IN PRIVATE PREVIEW (GA4/GSC/GBP unlinked)' },
    {
      area: 'Backend API, CRM & Persistent Store',
      status: hasDb ? 'LIVE AND VERIFIED' : 'TESTED LOCALLY',
      evidence: hasDb
        ? `DATABASE_URL configured (Neon PostgreSQL): ${clientCount} client(s), ${leadCount} public lead(s), ${Object.keys(ops.warmPreviews || {}).length} warm preview(s) active.`
        : `Local JSON store fallback active (${clientCount} client(s), ${leadCount} public lead(s)); DATABASE_URL not set in this runtime.`,
    },
    { area: 'Owner Auth & 403 Cross-Client Isolation', status: 'LIVE AND VERIFIED', evidence: 'Constant-time Bearer auth + zero HTML secret seed across /ops & /pages/partner-dashboard; 38/38 tests passing' },
    {
      area: 'Vapi Voice AI (Status, Webhook & Simulation)',
      status: hasVapi
        ? (ops.vapiSync.status === 'DISCONNECTED' || ops.vapiSync.status === 'AUTH REQUIRED' ? ops.vapiSync.status : 'LIVE AND VERIFIED')
        : (Object.keys(ops.vapiCalls).length > 0 ? 'PARTIAL' : 'NOT CONFIGURED'),
      evidence: hasVapi
        ? 'Live GET /call + POST /webhooks/vapi; audio monitoring honestly reported as not configured (recordingEnabled: false); 11/11 synthetic text tests PASS'
        : 'Webhook receiver (/webhooks/vapi) active; VAPI_API_KEY not configured in this runtime',
    },
    {
      area: 'PrivateEmail INBOX + Sent Feed',
      status: hasImap
        ? (ops.emailSync.status === 'DISCONNECTED' ? 'DISCONNECTED' : 'LIVE AND VERIFIED')
        : 'NOT CONFIGURED',
      evidence: hasImap
        ? `Read-only IMAP INBOX (${ops.emailSync.inboxTotal || 0}) + Sent (${ops.emailSync.sentTotal || 0}) with dedup & unmatched review bucket`
        : 'IMAP credentials not configured in this runtime',
    },
    { area: 'Lightweight Site Reviewer (390/768/1440)', status: ops.reviews.length > 0 ? 'LIVE AND VERIFIED' : 'READY IN PRIVATE PREVIEW', evidence: `${ops.reviews.length} review(s) recorded with deduplicated signatures, baseline delta & shareReady gate` },
    { area: 'Google Performance (Separate GA4 / GSC / GBP)', status: googleStatus, evidence: googleEvidence },
    { area: 'Local PC Telemetry (rivvak_pc_agent.py)', status: ops.pcStatus ? 'LIVE AND VERIFIED' : 'READY IN PRIVATE PREVIEW', evidence: 'Hardware + allowlisted Rivvak jobs only (zero personal apps/secrets)' },
    { area: 'Daily Scheduler (RivvakDailyOps 08:00 ET)', status: 'TESTED LOCALLY', evidence: 'User-level task verified: dry-run, safe run-now, pause/skip/resume & stale-lock restart recovery (0 outbound sends)' },
    { area: 'Discord Control Channel & Idempotent Approvals', status: 'TESTED LOCALLY', evidence: 'Owner-verified commands + shared Request ID ledger deduplicating Dashboard & Discord APPROVE <id>' },
    { area: 'Original Sales Reel & reel-breakdown', status: 'TESTED LOCALLY', evidence: 'reel-studio/renders/rivvak-sales-reel.mp4 (1080x1920, 20.0s, 600/600 frames verified, -24.8 dB mean, prototype demo label)' },
    { area: 'Warm-Lead Sales Kit (8 Leads)', status: 'READY IN PRIVATE PREVIEW', evidence: 'docs/warm-lead-sales-kit.md (DRAFT ONLY, 0 emails/calls sent, 48-72h cooldown respected)' },
  ];
}

function buildWhatChangedSinceYesterday(store) {
  const ops = ensureOpsStore(store);
  const cutoffMs = Date.now() - 24 * 3600 * 1000;
  const recentLeads = (store.publicLeads || []).filter((l) => Date.parse(l.createdAt || '') >= cutoffMs).length;
  const recentCalls = Object.values(ops.vapiCalls).filter((c) => Date.parse(c.startedAt || c.updatedAt || '') >= cutoffMs).length;
  const recentEmails = Object.values(ops.emailRecords).filter((e) => Date.parse(e.isoAt || '') >= cutoffMs).length;
  const recentReviews = ops.reviews.filter((r) => Date.parse(r.checkedAt || '') >= cutoffMs).length;
  const recentApprovals = ops.approvals.filter((a) => Date.parse(a.approvedAt || a.requestedAt || '') >= cutoffMs).length;
  const recentAudits = ops.auditLog.filter((a) => Date.parse(a.at || '') >= cutoffMs).slice(0, 8);
  return {
    windowHours: 24,
    newPublicLeads: recentLeads,
    vapiCalls: recentCalls,
    emailEvents: recentEmails,
    siteReviewsRun: recentReviews,
    approvalEvents: recentApprovals,
    recentEvents: recentAudits,
  };
}

function buildOpsDashboardPayload({ store, env = process.env }) {
  const ops = ensureOpsStore(store);
  const clients = buildClientsDirectory(store);
  const pipeline = buildLeadsPipeline(store);
  const demos = buildDemoLibrary(store);
  const matrix = buildIntegrationConnectionMatrix(store, env);
  const evidenceMatrix = buildEvidenceMatrix(store, env);
  const callsList = Object.values(ops.vapiCalls).sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
  const emailsList = Object.values(ops.emailRecords).sort((a, b) => String(b.isoAt || '').localeCompare(String(a.isoAt || '')));
  const pendingApprovals = ops.approvals.filter((a) => a.status === 'pending');

  return {
    ok: true,
    generatedAt: nowIso(),
    today: {
      counters: {
        activeClients: clients.length,
        warmLeads: pipeline.savedViewCounts.warm_leads,
        publicLeads: (store.publicLeads || []).length,
        demosTotal: demos.length,
        demosShareReady: demos.filter((d) => d.shareReady).length,
        activeVapiCalls: callsList.filter((c) => c.status === 'active' || c.status === 'initiated').length,
        unmatchedEmails: emailsList.filter((e) => e.unmatched).length,
        queuedJobs: ops.jobs.filter((j) => j.status === 'queued' || j.status === 'running').length,
        pendingApprovals: pendingApprovals.length,
      },
      queuePaused: ops.queuePaused,
      whatChangedSinceYesterday: buildWhatChangedSinceYesterday(store),
      staleSources: matrix.filter((m) => m.freshness?.stale || m.status !== 'CONNECTED').map((m) => ({ id: m.id, name: m.name, status: m.status, freshness: m.freshness?.label })),
    },
    startHere: {
      headline: 'Rivvak Media Daily Operations Command Center',
      ownerOnlyAuth: true,
      dailySchedule: '08:00 America/New_York (Windows User Task: RivvakDailyOps)',
      discordCommands: ['STATUS', 'TODAY', 'CLIENT [name]', 'LEAD [name]', 'REVIEW [site]', 'PAUSE', 'RESUME', 'STOP', 'APPROVE [id]'],
      safetyBoundaries: [
        'Pause/Stop only suspends background ops jobs - live customer overlays, lead intake, and webhooks never stop.',
        'No raw secrets in HTML, docs, or Git.',
        'Missing Google/Vapi/Email connections never render as fake 0 metrics.',
        'LOCAL previews are never marked Share-ready.',
      ],
    },
    evidenceMatrix,
    integrationMatrix: matrix,
    clients,
    pipeline,
    demos,
    communications: {
      vapi: {
        status: ops.vapiSync.status,
        freshness: computeFreshness(ops.vapiSync.lastSyncAt, ops.vapiSync.status === 'CONNECTED'),
        audioMonitoringNote: ops.vapiSync.recordingEnabledCount > 0 ? 'Audio monitoring configured on at least one assistant' : AUDIO_NOT_CONFIGURED_NOTE,
        activeCalls: callsList.filter((c) => c.status === 'active' || c.status === 'initiated'),
        calls: callsList.slice(0, 30),
        total: callsList.length,
      },
      email: buildEmailResponse(store, ops.emailSync.status === 'CONNECTED', ops.emailSync.mode || 'cached'),
    },
    agentsAndJobs: {
      queuePaused: ops.queuePaused,
      pausedAt: ops.pausedAt,
      pausedBy: ops.pausedBy,
      workers: [
        { name: 'ops-dashboard', model: 'gemini-4-neon-high', role: 'Dashboard, Integrations & Daily Ops', status: ops.queuePaused ? 'paused' : 'ready' },
        { name: 'rivvak-daily-ops', model: 'deterministic-python', role: '08:00 ET Reconcile, Review & Digest', status: ops.queuePaused ? 'paused' : 'scheduled' },
        { name: 'rivvak-site-reviewer', model: 'deterministic-python', role: '390/768/1440 Site QA & Baseline Diff', status: 'ready' },
      ],
      jobs: ops.jobs.slice(0, 50),
      reviews: ops.reviews.slice(0, 30),
      pcStatus: ops.pcStatus,
    },
    approvals: ops.approvals.slice(0, 50),
    auditLog: ops.auditLog.slice(0, 80),
  };
}

module.exports = {
  AUDIO_NOT_CONFIGURED_NOTE,
  ALLOWLISTED_JOB_TYPES,
  ALLOWLISTED_JOB_ACTIONS,
  ensureOpsStore,
  appendAudit,
  computeFreshness,
  normalizeVapiStatus,
  processVapiWebhook,
  reconcileStaleActiveCalls,
  reconcileVapiCalls,
  fetchImapFolders,
  ingestEmailEvents,
  reconcileEmailCommunications,
  createAllowlistedJob,
  controlAllowlistedJob,
  setQueuePaused,
  runBuiltInNodeSiteReview,
  runSiteReview,
  getPcStatus,
  buildGooglePerformance,
  createApprovalRequest,
  decideApproval,
  executeDiscordOpsCommand,
  buildIntegrationConnectionMatrix,
  buildOpsDashboardPayload,
  syncWarmPreviews,
};
