import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { isAllowedOrigin, normalizeAllowedOrigins } from './cors.js';
import {
    processLiveMessage,
    processHistorySync,
    processMessageStatusUpdate,
    processPresenceUpdate,
    processConnectionUpdate,
    processContactsSync,
    processContactsUpsert,
    processChatsSync,
    processChatsUpsert,
    resolveBusinessId,
    resolveWebhookContext,
} from './services/webhookHandler.js';
import { attachDebugClient, debugLog, logEvent, queryLogs, getStreamClientCount, onEvent } from './services/debugConsole.js';
import { createHealthDigest } from './services/healthDigest.js';
import { buildHealthReport, renderHealthMarkdown } from './services/healthReport.js';
import { requireDebugToken, requireHealthToken } from './middleware/debugAuth.js';
import { createServerStatus } from './services/serverStatus.js';
import { createAdminRouter } from './adminRoutes.js';
import { startAlerts } from './services/alerts.js';
// Disabled: the reconciler needs readEvolutionState/withInstanceLock/handleConfirmedDisconnect({info,...}),
// which were removed from webhookHandler.js in 2e5fc4c. Re-enable only after restoring them.
// import { startConnectionReconciler } from './services/connectionReconciler.js';
import { EVOLUTION_API_KEY, EVOLUTION_URL } from './config/evolution.js';
import {
    createEvolutionInstance,
    deleteEvolutionInstance,
    resyncHistoryForInstance,
} from './services/evolutionConnections.js';
import { supabase } from './config/supabase.js';
import { createWaitlistSignup } from './services/waitlistService.js';
import { getPublicStats } from './services/publicStatsService.js';
import { checkOpenAIAvailability, getOpenAIAvailabilityState } from './services/openAiGate.js';
import personaRoutes from './personaRoutes.js';
import setupRoutes, { resumeSetups } from './setup/setupRoutes.js';
import homeRoutes from './setup/homeRoutes.js';
import { buildReadyNotifier } from './setup/readyNotifierRuntime.js';
import productRoutes from './productRoutes.js';
import followupSettingsRoutes from './followupSettingsRoutes.js';
import { createAssistantRouterForApp } from './businessAi/index.js';
import { createKnowledgeForApp } from './knowledge/index.js';
import { createHandoffForApp } from './handoff/index.js';
import { createWhatsAppProxyRouter } from './whatsapp/proxyRoutes.js';
import { createLeadDraftRouter } from './leads/draftRoute.js';
import { callOpenAI } from '../followup-engine/src/lib/ai.js';
import { checkAiBalance } from '../followup-engine/src/lib/billing.js';
import { checkServiceStandard } from '../followup-engine/src/followupAi/serviceStandard.js';
import { requireBusinessAuth } from './middleware/businessAuth.js';
import { requireScope, requireBusinessAdmin, scopeOrRespond, forAccount } from './middleware/accessScope.js';
import { scopeOrDebug } from './utils/requestScope.js';
import { createAccountsRouter } from './accounts/routes.js';
import { createEventsRouter } from './events/routes.js';
import { getOrCreateContact, getOrCreateConversation } from './services/dbService.js';
import * as accountsService from './services/accounts.js';
import { evolutionRequest } from './services/evolutionConnections.js';

dotenv.config();

if (!process.env.DEBUG_TOKEN) {
    console.error('✗ DEBUG_TOKEN is not set — every /debug route and /instance route will refuse requests until it is set.');
}

const app = express();
const configuredOrigins = normalizeAllowedOrigins(process.env.CORS_ORIGINS || 'https://heysasa.co.ke,https://www.heysasa.co.ke,http://localhost:5173');
app.use(cors({
    origin: (origin, callback) => {
        callback(null, isAllowedOrigin(origin, configuredOrigins));
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    // X-Business-Id is sent by the analyser and persona buttons. Without it here the browser's
    // pre-flight check failed and the call never reached the server (the follow-up API on
    // port 3001 already allowed it, which is why only these buttons broke).
    // X-Account-Id: the selected WhatsApp account (ACCOUNTS.md "Requests").
    allowedHeaders: ['Content-Type', 'Authorization', 'apikey', 'X-Business-Id', 'X-Account-Id'],
}));
app.use(express.json({ limit: '50mb' }));
// CHANGED: 'public' was a path relative to whatever directory the process
// was *started from*. If pm2 (or anything else) launches this with a
// different working directory, express.static silently serves nothing
// and /debug.html 404s with no error anywhere. An absolute path derived
// from this file's own location can never be wrong.
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../public');
// Opening https://api.heysasa.co.ke in a browser lands on the admin page. Only a browser page load (it asks for HTML
// first) is redirected: API clients, health checks and fetch() calls asking for JSON get the same answer as before.
app.get('/', (req, res, next) => {
    if (req.accepts(['json', 'html']) === 'html') return res.redirect(302, '/admin');
    return next();
});
app.use(express.static(PUBLIC_DIR));

// ─── Public landing-page endpoints ─────────────────────────────────────────
// No token, no auth — these are meant to be called from the public
// heysasa.co.ke landing page by anyone. createWaitlistSignup and
// getPublicStats do their own validation/rate-limiting/caching.
app.post('/public/waitlist', async (req, res) => {
    const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';
    const result = await createWaitlistSignup(req.body || {}, ip);
    res.status(result.status).json(result.ok ? { ok: true, ...result.data } : { ok: false, error: result.error });
});

app.get('/public/stats', async (_req, res) => {
    try {
        const stats = await getPublicStats();
        res.json({ ok: true, ...stats });
    } catch (error) {
        logEvent({ level: 'error', area: 'system', event: 'public_stats_failed', message: error.message });
        res.status(500).json({ ok: false, error: 'stats_unavailable' });
    }
});

// Analyses running now, one per business/account: key -> { process, info: { businessId, accountId, contactIds } }.
// It used to be ONE analysis for the whole server, so a business connecting while another one's chats were being
// analysed waited (and its setup failed after 20 minutes). Up to ANALYSIS_CONCURRENCY run side by side (default 2;
// each is a run-local.js child with its own OpenAI and Supabase pacing, so raise it only with OpenAI headroom).
const ANALYSIS_CONCURRENCY = Math.max(1, Number(process.env.ANALYSIS_CONCURRENCY) || 2);
const analysisRuns = new Map();
const analysisKey = (businessId, accountId) => `${businessId}|${accountId || ''}`;
const firstAnalysis = () => analysisRuns.values().next().value || null;
let followupProcess = null;
const engineRuns = { startedAt: null, starts: 0, lastExit: null };
let shuttingDown = false;
const followupPort = process.env.FOLLOWUP_ENGINE_PORT || '3001';

// ─── /admin: campaign defaults, AI prompts, lead preview (gated by DEBUG_TOKEN for now) ───
app.use(createAdminRouter({
    getFollowupPort: () => followupPort,
    isFollowupRunning: () => !!followupProcess && !followupProcess.killed,
}));
app.get('/admin', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'admin.html')));

// Shared by both child processes we spawn (the follow-up engine and the
// analysis worker): if a stdout/stderr line starts with "@@LOG ", it's a
// structured event from lib/log.js (followup-engine) or the emit()
// helper (run-local.js) — parse and forward it as-is, business/contact
// IDs and all. Anything else is a plain text line from a library or an
// uncaught console.log we haven't converted yet — keep showing it, just
// less richly tagged.
function forwardChildLine(line, fallbackLevel, fallbackArea) {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (trimmed.startsWith('@@LOG ')) {
        try {
            const row = JSON.parse(trimmed.slice(6));
            logEvent({
                level: row.level || fallbackLevel,
                area: row.area || fallbackArea,
                event: row.event || fallbackArea,
                message: row.message || '',
                business_id: row.business_id ?? null,
                contact_id: row.contact_id ?? null,
                entity_id: row.entity_id ?? null,
                duration_ms: row.duration_ms ?? null,
                details: row.details ?? {},
            });
            return;
        } catch {
            // Malformed @@LOG line — fall through and log it as raw text
            // below so nothing is silently dropped.
        }
    }
    logEvent({ level: fallbackLevel, area: fallbackArea, event: 'raw_output', message: trimmed });
}

function pipeFollowupOutput(stream, level) {
    let pending = '';

    stream.on('data', (chunk) => {
        pending += chunk.toString();
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() || '';
        for (const line of lines) forwardChildLine(line, level, 'engine');
    });

    stream.on('end', () => {
        if (pending.trim()) forwardChildLine(pending, level, 'engine');
    });
}

function startFollowupEngine() {
    const projectRoot = fileURLToPath(new URL('../', import.meta.url));
    const followupRoot = path.join(projectRoot, 'followup-engine');

    followupProcess = spawn(process.execPath, ['src/index.js'], {
        cwd: followupRoot,
        env: {
            ...process.env,
            PORT: followupPort,
            SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY || '',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });

    engineRuns.startedAt = new Date().toISOString();
    engineRuns.starts += 1;
    pipeFollowupOutput(followupProcess.stdout, 'info');
    pipeFollowupOutput(followupProcess.stderr, 'error');
    followupProcess.on('error', (error) => {
        logEvent({ level: 'error', area: 'engine', event: 'engine.spawn_failed', message: 'Could not start follow-up engine', details: { error } });
        followupProcess = null;
    });
    followupProcess.on('close', (code, signal) => {
        logEvent({
            level: code === 0 ? 'ok' : 'error', area: 'engine', event: 'engine.exit',
            message: `Finished with code ${code}${signal ? ` (${signal})` : ''}`,
            details: { code, signal },
        });
        followupProcess = null;
        engineRuns.lastExit = { at: new Date().toISOString(), code, signal };
        // A service meant to run forever that exits on its own is worth
        // restarting rather than leaving the site with no follow-ups —
        // but not while we're intentionally shutting the whole app down.
        if (!shuttingDown) setTimeout(startFollowupEngine, 5000);
    });

    logEvent({ level: 'info', area: 'engine', event: 'engine.start', message: `Starting on port ${followupPort}`, details: { followupRoot } });
}

function stopProcesses() {
    shuttingDown = true;
    if (followupProcess) {
        followupProcess.kill();
        followupProcess = null;
    }
    for (const run of analysisRuns.values()) run.process.kill();
    analysisRuns.clear();
}

// ─── Restart history (debug console "Server" card) ──────────────────────────
// Kept next to the code in .runtime/ (git-ignored) so it survives restarts and deploys.
const serverStatus = createServerStatus({
    file: process.env.SERVER_STATUS_FILE || path.join(fileURLToPath(new URL('../', import.meta.url)), '.runtime', 'server-starts.json'),
    deployStateFile: process.env.DEPLOY_STATE_FILE || '/root/heysasa-deploy-state.json',
    commit: currentGitCommit(),
});
serverStatus.recordStart();

// ─── Health digest (daily health check) ─────────────────────────────────────
// Rolling 7-day counters of errors, Supabase load and server resources, kept in .runtime/ on this server, never in
// Supabase. Read by GET /debug/api/health-report.
const healthDigest = createHealthDigest({
    file: process.env.HEALTH_DIGEST_FILE || path.join(fileURLToPath(new URL('../', import.meta.url)), '.runtime', 'health-digest.json'),
});
healthDigest.start({ onEvent });

// ─── Crash visibility ───────────────────────────────────────────────────────
// Previously nothing caught these — a crash just vanished, pm2 restarted
// the process, and there was no record of what happened. Now it's logged
// (and, once persisted, survives the restart) before the process exits.
process.on('unhandledRejection', (reason) => {
    serverStatus.recordStop('crash');
    logEvent({ level: 'error', area: 'system', event: 'crash.unhandled_rejection', message: reason?.message || String(reason), details: { error: reason } });
    healthDigest.save();
    setTimeout(() => process.exit(1), 500); // give the log writer a moment to flush
});
process.on('uncaughtException', (error) => {
    serverStatus.recordStop('crash');
    logEvent({ level: 'error', area: 'system', event: 'crash.uncaught_exception', message: error?.message || String(error), details: { error } });
    healthDigest.save();
    setTimeout(() => process.exit(1), 500);
});

// ─── Boot event ─────────────────────────────────────────────────────────────
function currentGitCommit() {
    try {
        return execSync('git rev-parse --short HEAD', { cwd: fileURLToPath(new URL('../', import.meta.url)) }).toString().trim();
    } catch {
        return 'unknown';
    }
}
logEvent({
    level: 'info', area: 'system', event: 'system.boot',
    message: `heysasa-backend booting (commit ${currentGitCommit()})`,
    details: {
        commit: currentGitCommit(),
        node: process.version,
        envPresent: {
            SUPABASE_URL: !!process.env.SUPABASE_URL,
            SUPABASE_SERVICE_KEY: !!process.env.SUPABASE_SERVICE_KEY,
            EVOLUTION_URL: !!process.env.EVOLUTION_URL,
            EVOLUTION_API_KEY: !!process.env.EVOLUTION_API_KEY,
            DEBUG_TOKEN: !!process.env.DEBUG_TOKEN,
            LLOYD_PHONE: !!process.env.LLOYD_PHONE,
            PLATFORM_EVOLUTION_INSTANCE: !!process.env.PLATFORM_EVOLUTION_INSTANCE,
            OPENAI_API_KEY: !!process.env.OPENAI_API_KEY,
        },
    },
});

startAlerts();
// startConnectionReconciler();
startFollowupEngine();

// ─── Heartbeat ──────────────────────────────────────────────────────────────
// A once-a-minute "still alive" signal, plus enough state to see at a
// glance whether both child services are up without opening a queue
// query — this is what tells you the difference between "quiet because
// nothing is happening" and "quiet because it's stuck".
setInterval(() => {
    const mem = process.memoryUsage();
    logEvent({
        level: 'debug', area: 'system', event: 'system.heartbeat',
        message: 'heartbeat',
        details: {
            uptimeSec: Math.round(process.uptime()),
            rssMb: Math.round(mem.rss / 1024 / 1024),
            heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
            streamClients: getStreamClientCount(),
            followupEngineAlive: !!followupProcess,
            analysisRunning: analysisRuns.size,
        },
    });
}, 60_000);

function analysisStatus() {
    const first = firstAnalysis();
    return first
    ? { running: true, pid: first.process.pid, ...first.info, runningCount: analysisRuns.size, slots: ANALYSIS_CONCURRENCY,
        runs: [...analysisRuns.values()].map((r) => ({ pid: r.process.pid, businessId: r.info.businessId, accountId: r.info.accountId })) }
    : { running: false, businessId: null, contactIds: [], runningCount: 0, slots: ANALYSIS_CONCURRENCY };
}

// Latest analysis run for one business (or one of its accounts when a scope is given), from the database.
// Survives restarts and carries live progress written by run-local.js.
async function latestAnalysisRun(businessId, scope = null) {
    if (!businessId) return null;
    const query = supabase
        .from('enrichment_runs')
        .select('id, run_type, status, phase, progress_done, progress_total, started_at, finished_at, heartbeat_at, fatal_error, summary, classify_counts, structural_enriched, nlp_enriched, nlp_errored, nlp_skipped, account_id')
        .eq('business_id', businessId);
    const { data } = await forAccount(query, scope)
        .order('started_at', { ascending: false })
        .limit(1)
        .maybeSingle();
    if (!data) return null;
    const heartbeatAgeSec = data.heartbeat_at ? Math.round((Date.now() - new Date(data.heartbeat_at).getTime()) / 1000) : null;
    return {
        ...data,
        percent: data.progress_total ? Math.min(100, Math.round((data.progress_done / data.progress_total) * 100)) : null,
        heartbeatAgeSec,
        // Process says running but nothing has been written for 3+ minutes.
        maybeStuck: data.status === 'running' && heartbeatAgeSec !== null && heartbeatAgeSec > 180,
    };
}

function analysisRunFor(businessId, scope = null) {
    for (const run of analysisRuns.values()) {
        if (run.info.businessId !== businessId) continue;
        if (!scope?.accountId || !run.info.accountId || run.info.accountId === scope.accountId) return run;
    }
    return null;
}

async function analysisStatusFor(businessId, scope = null) {
    const mineRun = analysisRunFor(businessId, scope);
    const mine = !!mineRun;
    const run = await latestAnalysisRun(businessId, scope);
    const state = mine ? 'running' : (run?.status === 'completed' ? 'completed' : run?.status === 'failed' ? 'failed' : 'idle');
    return { state, running: mine, businessId, accountId: scope?.accountId ?? null, run };
}

app.get('/debug/analysis/status', requireDebugToken, async (req, res, next) => {
    try {
        const businessId = req.query.businessId || firstAnalysis()?.info.businessId || null;
        res.json({ running: analysisRuns.size > 0, runningCount: analysisRuns.size, slots: ANALYSIS_CONCURRENCY, ...(businessId ? await analysisStatusFor(businessId) : {}) });
    } catch (error) { next(error); }
});

app.get('/debug/businesses', requireDebugToken, async (_req, res) => {
    const [{ data, error }, { data: runs }] = await Promise.all([
        supabase
            .from('businesses')
            .select('business_id, name, created_at')
            .order('created_at', { ascending: false }),
        supabase
            .from('enrichment_runs')
            .select('business_id, run_type, status, phase, progress_done, progress_total, started_at, finished_at, heartbeat_at')
            .in('run_type', ['full_pass', 'contact_pass', 'persona_pack', 'product_discovery'])
            .order('started_at', { ascending: false }),
    ]);

    if (error) {
        debugLog('error', 'Business lookup', 'Could not load businesses', { error });
        res.status(500).json({ ok: false, error: error.message });
        return;
    }

    const latestByBusiness = new Map();
    for (const run of runs || []) {
        const businessId = run.business_id;
        const bucket = latestByBusiness.get(businessId) || { analysis_run: null, persona_run: null, product_run: null };
        if (run.run_type === 'product_discovery') {
            if (!bucket.product_run || new Date(run.started_at || 0).getTime() > new Date(bucket.product_run.started_at || 0).getTime()) {
                bucket.product_run = run;
            }
        } else if (run.run_type === 'persona_pack') {
            if (!bucket.persona_run || new Date(run.started_at || 0).getTime() > new Date(bucket.persona_run.started_at || 0).getTime()) {
                bucket.persona_run = run;
            }
        } else if (['full_pass', 'contact_pass'].includes(run.run_type)) {
            if (!bucket.analysis_run || new Date(run.started_at || 0).getTime() > new Date(bucket.analysis_run.started_at || 0).getTime()) {
                bucket.analysis_run = run;
            }
        }
        latestByBusiness.set(businessId, bucket);
    }

    const businesses = (data || []).map((business) => {
        const latestRuns = latestByBusiness.get(business.business_id) || { analysis_run: null, persona_run: null, product_run: null };
        const analysisRun = latestRuns.analysis_run || null;
        const personaRun = latestRuns.persona_run || null;
        const productRun = latestRuns.product_run || null;
        const activeRun = [analysisRun, personaRun, productRun].find((run) => run?.status === 'running') || null;
        const percent = activeRun?.progress_total ? Math.min(100, Math.round((Number(activeRun.progress_done || 0) / Number(activeRun.progress_total)) * 100)) : 0;

        return {
            ...business,
            analysis_run: analysisRun,
            persona_run: personaRun,
            product_run: productRun,
            active_run: activeRun,
            progress_percent: percent,
            progress_phase: activeRun?.phase || null,
            progress_label: activeRun?.run_type === 'persona_pack' ? 'Persona pack' : activeRun?.run_type === 'product_discovery' ? 'Product discovery' : activeRun ? 'Analysis' : null,
        };
    });

    res.json({ ok: true, businesses });
});

// Light (no database): the debug console polls it every few seconds to show the last restart and "restarting now".
app.get('/debug/api/server', requireDebugToken, (_req, res) => res.json({
    ...serverStatus.snapshot(),
    engine: {
        running: !!followupProcess && !followupProcess.killed,
        pid: followupProcess?.pid ?? null,
        startedAt: engineRuns.startedAt,
        restarts: Math.max(0, engineRuns.starts - 1),
        lastExit: engineRuns.lastExit,
    },
}));

app.get('/debug/followup/status', requireDebugToken, (_req, res) => res.json({
    running: !!followupProcess && !followupProcess.killed,
    pid: followupProcess?.pid ?? null,
    port: Number(followupPort),
}));

async function getCombinedOpenAIStatus() {
    const localState = getOpenAIAvailabilityState();
    let remoteState = null;

    if (followupProcess && !followupProcess.killed) {
        try {
            const res = await fetch(`http://127.0.0.1:${followupPort}/debug/openai/status`);
            remoteState = (await res.json().catch(() => null)) || null;
        } catch (error) {
            logEvent({ level: 'warn', area: 'system', event: 'openai.healthcheck_followup_failed', message: error.message, details: { port: followupPort } });
        }
    }

    const nextState = {
        available: localState.available && (!remoteState || remoteState.available !== false),
        status: remoteState?.status ?? localState.status,
        reason: remoteState?.reason || localState.reason,
        message: remoteState?.available === false ? (remoteState.message || 'OpenAI Unavailable') : (localState.available === false ? localState.message : 'OpenAI available'),
        lastCheckedAt: remoteState?.lastCheckedAt || localState.lastCheckedAt,
        unavailableSince: remoteState?.unavailableSince || localState.unavailableSince,
        health: (localState.available && (!remoteState || remoteState.available !== false)) ? 'ok' : 'unavailable',
        local: localState,
        remote: remoteState,
    };
    return nextState;
}

app.get('/debug/openai/status', requireDebugToken, async (_req, res) => {
    res.json(await getCombinedOpenAIStatus());
});

app.post('/debug/openai/recheck', requireDebugToken, async (_req, res) => {
    const localStatus = await checkOpenAIAvailability({ force: true });
    let remoteStatus = null;

    if (followupProcess && !followupProcess.killed) {
        try {
            const remoteRes = await fetch(`http://127.0.0.1:${followupPort}/debug/openai/recheck`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ force: true }),
            });
            remoteStatus = await remoteRes.json().catch(() => null);
        } catch (error) {
            logEvent({ level: 'warn', area: 'system', event: 'openai.recheck_followup_failed', message: error.message, details: { port: followupPort } });
        }
    }

    const combined = {
        available: localStatus.available && (!remoteStatus || remoteStatus.available !== false),
        status: remoteStatus?.status ?? localStatus.status,
        reason: remoteStatus?.reason || localStatus.reason,
        message: remoteStatus?.available === false ? (remoteStatus.message || 'OpenAI Unavailable') : (localStatus.available === false ? localStatus.message : 'OpenAI available'),
        lastCheckedAt: remoteStatus?.lastCheckedAt || localStatus.lastCheckedAt,
        unavailableSince: remoteStatus?.unavailableSince || localStatus.unavailableSince,
        health: (localStatus.available && (!remoteStatus || remoteStatus.available !== false)) ? 'ok' : 'unavailable',
        local: localStatus,
        remote: remoteStatus,
    };

    res.json({ ok: combined.available, ...combined });
});

// CHANGED: these two had no protection at all — anyone who found the URL
// could create or delete a business's WhatsApp connection.
app.post('/instance/create/:instanceName', requireDebugToken, async (req, res) => {
    try {
        const result = await createEvolutionInstance(req.params.instanceName);
        res.status(201).json({ ok: true, result });
    } catch (error) {
        res.status(error.status && error.status < 500 ? error.status : 502).json({ ok: false, error: error.message, details: error.body ?? null });
    }
});

app.delete('/instance/delete/:instanceName', requireDebugToken, async (req, res) => {
    try {
        await deleteEvolutionInstance(req.params.instanceName);
        res.status(204).send();
    } catch (error) {
        res.status(error.status && error.status < 500 ? error.status : 502).json({ ok: false, error: error.message });
    }
});

app.post('/debug/evolution/resync/:instanceName', requireDebugToken, async (req, res) => {
    const { instanceName } = req.params;
    debugLog('info', 'Evolution resync', `Requesting resync for ${instanceName}`, { instanceName });
    try {
        const result = await resyncHistoryForInstance(instanceName);
        debugLog('ok', 'Evolution resync', `Resync requested for ${instanceName}`, { instanceName, result });
        res.json({ ok: true, instanceName, result });
    } catch (error) {
        debugLog('error', 'Evolution resync', error.message, { instanceName, error });
        res.status(502).json({ ok: false, error: error.message });
    }
});

// Signed-in users go through the shared scope (owner, admin, or a team member on their account; ACCOUNTS.md);
// the debug console uses DEBUG_TOKEN. The analysis runs on the selected account, or on every account of the
// business one after the other for the business-wide view (run-local.js does that loop).
async function startAnalysis(req, res) {
    const scope = await scopeOrDebug(req, res);
    if (!scope) return;

    if (analysisRunFor(scope.businessId, scope.accountId ? { accountId: scope.accountId } : null)) {
        res.status(409).json({ ok: false, message: 'Analysis is already running for this business', ...analysisStatus() });
        return;
    }
    if (analysisRuns.size >= ANALYSIS_CONCURRENCY) {
        res.status(409).json({ ok: false, message: 'The analyser is busy with other businesses; try again shortly', ...analysisStatus() });
        return;
    }

    const projectRoot = fileURLToPath(new URL('../', import.meta.url));
    const businessId = scope.businessId;
    const accountId = scope.accountId;
    if (!scope.isAdmin && !accountId) {
        res.status(400).json({ ok: false, error: 'account_required' });
        return;
    }

    const rawContactIds = req.body?.contactIds ?? [];
    if (!Array.isArray(rawContactIds)) {
        res.status(400).json({ ok: false, error: 'contactIds_must_be_array' });
        return;
    }
    const contactIds = [...new Set(rawContactIds.map((value) => {
        const normalized = typeof value === 'number' ? value : Number(value);
        return Number.isSafeInteger(normalized) && normalized > 0 ? normalized : null;
    }))].filter(Boolean);
    if (contactIds.length !== rawContactIds.length) {
        res.status(400).json({ ok: false, error: 'contactIds_must_contain_positive_integers' });
        return;
    }

    if (contactIds.length > 0) {
        const { data: contacts, error: contactsError } = await forAccount(supabase
            .from('contacts')
            .select('id')
            .eq('business_id', businessId)
            .in('id', contactIds), scope);
        if (contactsError) {
            res.status(500).json({ ok: false, error: contactsError.message });
            return;
        }
        const ownedContactIds = new Set((contacts || []).map((contact) => Number(contact.id)));
        if (ownedContactIds.size !== contactIds.length || contactIds.some((id) => !ownedContactIds.has(id))) {
            res.status(400).json({ ok: false, error: 'one_or_more_contacts_not_in_business' });
            return;
        }
    }

    // Checked again after the awaits above, so two requests for the same business cannot both start one.
    const key = analysisKey(businessId, accountId);
    if (analysisRuns.has(key) || analysisRunFor(businessId, accountId ? { accountId } : null) || analysisRuns.size >= ANALYSIS_CONCURRENCY) {
        res.status(409).json({ ok: false, message: 'Analysis is already running', ...analysisStatus() });
        return;
    }
    const info = { businessId, accountId, contactIds };
    debugLog('info', 'Analysis worker', 'Starting run-local.js', { projectRoot, businessId, accountId, contactIds, running: analysisRuns.size + 1, slots: ANALYSIS_CONCURRENCY });
    const child = spawn(process.execPath, ['run-local.js'], {
        cwd: projectRoot,
        env: {
            ...process.env,
            ANALYSIS_CONFIG: JSON.stringify({
                businessId, contactIds,
                ...(accountId ? { accountId } : {}),
                // Setup bundles only (booleans, nothing else is forwarded).
                ...(req.body?.discoverProducts === true ? { discoverProducts: true } : {}),
                ...(req.body?.productsTextOnly === true ? { productsTextOnly: true } : {}),
            }),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    analysisRuns.set(key, { process: child, info });
    const finish = () => { if (analysisRuns.get(key)?.process === child) analysisRuns.delete(key); };

    let analysisStdoutPending = '';
    let analysisStderrPending = '';
    child.stdout.on('data', (chunk) => {
        analysisStdoutPending += chunk.toString();
        const lines = analysisStdoutPending.split(/\r?\n/);
        analysisStdoutPending = lines.pop() || '';
        for (const line of lines) forwardChildLine(line, 'info', 'analysis');
    });
    child.stderr.on('data', (chunk) => {
        analysisStderrPending += chunk.toString();
        const lines = analysisStderrPending.split(/\r?\n/);
        analysisStderrPending = lines.pop() || '';
        for (const line of lines) forwardChildLine(line, 'error', 'analysis');
    });
    child.on('error', (error) => {
        logEvent({ level: 'error', area: 'analysis', event: 'analysis.spawn_failed', message: 'Could not start run-local.js', business_id: businessId, details: { error } });
        finish();
    });
    child.on('close', (code, signal) => {
        if (analysisStdoutPending.trim()) forwardChildLine(analysisStdoutPending, 'info', 'analysis');
        if (analysisStderrPending.trim()) forwardChildLine(analysisStderrPending, 'error', 'analysis');
        logEvent({
            level: code === 0 ? 'ok' : 'error', area: 'analysis', event: 'analysis.finished',
            message: `Finished with code ${code}${signal ? ` (${signal})` : ''}`,
            business_id: businessId,
            details: { code, signal, accountId },
        });
        finish();
    });

    res.status(202).json({ ok: true, message: 'Analysis started', ...analysisStatus() });
}

app.post('/debug/analysis/start', requireDebugToken, (req, res, next) => {
    startAnalysis(req, res).catch(next);
});

app.post('/analysis/start', (req, res, next) => {
    startAnalysis(req, res).catch(next);
});

app.get('/analysis/status', async (req, res, next) => {
    try {
        const scope = await scopeOrRespond(req, res);
        if (!scope) return undefined;

        // Only ever this user's business (and the selected account), never another's run.
        const status = await analysisStatusFor(scope.businessId, scope);
        return res.json({ ...status, contactIds: status.running ? (analysisRunFor(scope.businessId, scope)?.info.contactIds ?? []) : [] });
    } catch (error) {
        return next(error);
    }
});

app.use(personaRoutes);
app.use(setupRoutes);
app.use(homeRoutes);
app.use(productRoutes);
app.use(followupSettingsRoutes);
// Ask HeySasa, the business assistant (conversations, notes, preferences). Streams over Server-Sent Events.
app.use('/assistant', createAssistantRouterForApp());
// Knowledge: files the owner uploads for the chat AI and the follow-up AI to search (analysed and stored as vectors).
const knowledge = createKnowledgeForApp();
app.use('/knowledge', knowledge.router);
// Handoffs: who is told when the chat AI hands a customer over, and the WhatsApp alert itself.
const handoff = createHandoffForApp();
app.use('/handoff', handoff.router);
// "Let HeySasa do it" on a lead: the next message for that lead, written for the owner to review. Billed like a follow-up.
app.use(createLeadDraftRouter({
    auth: requireBusinessAuth,
    supabase,
    callModel: ({ systemPrompt, userContent, businessId, accountId }) => callOpenAI({ systemPrompt, userContent, businessId, accountId, purpose: 'follow_up_generator', maxTokens: 300, cacheKey: `lead-draft:${businessId}` }),
    canAfford: (businessId, accountId) => checkAiBalance(supabase, businessId, accountId),
    check: (text, ctx) => checkServiceStandard(text, ctx),
    log: (level, event, details = {}) => logEvent({ level, area: 'leads', event, message: event, business_id: details.businessId ?? null, contact_id: details.leadId ?? null, details }),
}));
// Accounts (one per WhatsApp number) and the team: who may open which account. See ACCOUNTS.md.
app.use(createAccountsRouter({
    scope: requireScope,
    admin: requireBusinessAdmin,
    db: supabase,
    accounts: accountsService,
    appUrl: process.env.APP_URL || '',
    log: (level, event, details = {}) => logEvent({ level, area: 'accounts', event, message: event, business_id: details.businessId ?? null, entity_id: details.accountId ?? null, details }),
}));
// Events API: client websites send events (abandoned cart, paid order) and HeySasa sends the WhatsApp message.
// /v1/* uses the website's API key; /integrations/* is the dashboard's Website card. See EVENTS_API.md.
app.use(createEventsRouter({
    db: supabase,
    scope: requireScope,
    admin: requireBusinessAdmin,
    contacts: { getOrCreateContact, getOrCreateConversation },
    apiBaseUrl: process.env.PUBLIC_API_URL || 'https://api.heysasa.co.ke',
    log: (level, event, details = {}) => logEvent({ level, area: 'events', event, message: event, business_id: details.businessId ?? null, entity_id: details.eventId ?? details.keyId ?? null, details }),
}));
// WhatsApp (Evolution) calls from the dashboard. The Evolution key stays on the server; owners only reach their own instances.
app.use('/wa', createWhatsAppProxyRouter({
    auth: requireBusinessAuth,
    supabase,
    evolution: evolutionRequest,
    log: (level, event, details = {}) => logEvent({ level, area: 'connection', event, message: event, business_id: details.businessId ?? null, entity_id: details.instance ?? null, details }),
}));

app.get('/debug/events', requireDebugToken, (req, res) => {
    // CHANGED: added no-transform (some proxies still buffer without it),
    // X-Accel-Buffering: no (nginx-specific, otherwise it buffers SSE by
    // default), and a 15s keepalive comment so proxies/Cloudflare don't
    // drop the connection as idle (~100s is a common default timeout).
    res.set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    const filters = {
        level: typeof req.query.level === 'string' ? req.query.level : null,
        area: typeof req.query.area === 'string' ? req.query.area : null,
        business: typeof req.query.business === 'string' ? req.query.business : null,
    };
    attachDebugClient(res, filters);
    const keepalive = setInterval(() => {
        try { res.write(': ping\n\n'); } catch { clearInterval(keepalive); }
    }, 15000);
    res.on('close', () => clearInterval(keepalive));
});

// ─── New debug API: summary, log history search, queue, sessions ──────────
app.get('/debug/api/summary', requireDebugToken, async (_req, res) => {
    const [{ data: businesses }, { data: sessions }, { count: pendingCount }, { count: failedCount }] = await Promise.all([
        supabase.from('businesses').select('business_id, name, subscription_active').then(r => ({ data: r.data })).catch(() => ({ data: [] })),
        supabase.from('whatsapp_sessions').select('business_id, instance_name, status, updated_at').then(r => ({ data: r.data })).catch(() => ({ data: [] })),
        supabase.from('follow_up_queue').select('id', { count: 'exact', head: true }).eq('status', 'pending').then(r => ({ count: r.count })).catch(() => ({ count: null })),
        supabase.from('follow_up_queue').select('id', { count: 'exact', head: true }).eq('status', 'failed').then(r => ({ count: r.count })).catch(() => ({ count: null })),
    ]);

    let evolutionOk = null;
    try {
        const started = Date.now();
        const r = await fetch(EVOLUTION_URL, { headers: EVOLUTION_API_KEY ? { apikey: EVOLUTION_API_KEY } : {} });
        evolutionOk = { ok: r.ok, status: r.status, durationMs: Date.now() - started };
    } catch (error) {
        evolutionOk = { ok: false, error: error.message };
    }

    const openAiState = await getCombinedOpenAIStatus();

    res.json({
        ok: true,
        evolution: evolutionOk,
        followupEngine: { running: !!followupProcess && !followupProcess.killed, pid: followupProcess?.pid ?? null },
        analysis: { running: analysisRuns.size > 0, runningCount: analysisRuns.size, slots: ANALYSIS_CONCURRENCY },
        openai: openAiState,
        openaiKeyPresent: !!process.env.OPENAI_API_KEY,
        streamClients: getStreamClientCount(),
        queue: { pending: pendingCount, failed: failedCount },
        businesses: businesses || [],
        sessions: sessions || [],
    });
});

// ─── Daily health report ────────────────────────────────────────────────────
// One small answer to "what broke, and is the database under strain?" for the daily Claude check.
// ?hours=24 (1-168), ?format=md for Markdown. Auth: x-health-token (HEALTH_REPORT_TOKEN, read-only) or DEBUG_TOKEN.
app.get('/debug/api/health-report', requireHealthToken, async (req, res) => {
    const hours = Math.max(1, Math.min(168, Number(req.query.hours) || 24));
    const report = await buildHealthReport({
        digest: healthDigest,
        hours,
        checks: {
            server: () => serverStatus.snapshot(),
            engine: () => ({
                running: !!followupProcess && !followupProcess.killed,
                restarts: Math.max(0, engineRuns.starts - 1),
                startedAt: engineRuns.startedAt,
                lastExit: engineRuns.lastExit,
            }),
            openai: () => getCombinedOpenAIStatus(),
            evolution: async () => {
                const started = Date.now();
                const r = await fetch(EVOLUTION_URL, { headers: EVOLUTION_API_KEY ? { apikey: EVOLUTION_API_KEY } : {} });
                return { ok: r.ok, status: r.status, durationMs: Date.now() - started };
            },
            queue: async () => {
                const hourAgo = new Date(Date.now() - 3600_000).toISOString();
                const count = (q) => q.then((r) => { if (r.error) throw new Error(r.error.message); return r.count ?? 0; });
                const [pending, failed, overdueReady] = await Promise.all([
                    count(supabase.from('follow_up_queue').select('id', { count: 'exact', head: true }).eq('status', 'pending')),
                    count(supabase.from('follow_up_queue').select('id', { count: 'exact', head: true }).eq('status', 'failed')),
                    count(supabase.from('follow_up_queue').select('id', { count: 'exact', head: true }).eq('status', 'ready_to_send').lt('scheduled_at', hourAgo)),
                ]);
                return { pending, failed, overdueReady };
            },
            sessions: async () => {
                const { data, error } = await supabase.from('whatsapp_sessions').select('instance_name, status');
                if (error) throw new Error(error.message);
                const byStatus = {};
                for (const s of data || []) byStatus[s.status || 'unknown'] = (byStatus[s.status || 'unknown'] || 0) + 1;
                return { byStatus, notConnected: (data || []).filter((s) => s.status !== 'connected') };
            },
            dbSnapshot: async () => {
                const { data, error } = await supabase.rpc('health_db_snapshot');
                if (error) {
                    if (error.code === 'PGRST202' || /could not find the function/i.test(error.message)) return { missingFunction: true };
                    throw new Error(error.message);
                }
                return data;
            },
        },
    });
    if (req.query.format === 'md' || req.query.format === 'markdown') {
        return res.type('text/markdown; charset=utf-8').send(renderHealthMarkdown(report));
    }
    res.json(report);
});

app.get('/debug/api/logs', requireDebugToken, async (req, res) => {
    const { from, to, area, level, business, q, limit } = req.query;
    const result = await queryLogs({ from, to, area, level, business, q, limit: limit ? Number(limit) : undefined });
    res.json({ ok: !result.error, ...result });
});

app.get('/debug/api/queue', requireDebugToken, async (req, res) => {
    const { data: statusCounts, error: statusError } = await supabase
        .from('follow_up_queue')
        .select('status')
        .gte('created_at', new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString());
    if (statusError) return res.status(500).json({ ok: false, error: statusError.message });

    const byStatus = {};
    for (const row of statusCounts || []) byStatus[row.status] = (byStatus[row.status] || 0) + 1;

    const { data: skipReasons } = await supabase
        .from('follow_up_queue')
        .select('skip_reason')
        .eq('status', 'skipped')
        .not('skip_reason', 'is', null)
        .order('created_at', { ascending: false })
        .limit(500);
    const bySkipReason = {};
    for (const row of skipReasons || []) bySkipReason[row.skip_reason] = (bySkipReason[row.skip_reason] || 0) + 1;

    const { data: failedRows, error: failedError } = await supabase
        .from('follow_up_queue')
        .select('id, business_id, contact_id, campaign_id, scheduled_at, last_dispatch_error')
        .eq('status', 'failed')
        .order('scheduled_at', { ascending: false })
        .limit(25);
    if (failedError) return res.status(500).json({ ok: false, error: failedError.message });

    res.json({ ok: true, byStatus, bySkipReason, recentFailed: failedRows || [] });
});

app.post('/debug/api/queue/:id/retry', requireDebugToken, async (req, res) => {
    const { data, error } = await supabase
        .from('follow_up_queue')
        .update({ status: 'ready_to_send', last_dispatch_error: null })
        .eq('id', req.params.id)
        .in('status', ['failed', 'skipped'])
        .select('id')
        .maybeSingle();
    if (error) return res.status(500).json({ ok: false, error: error.message });
    if (!data) return res.status(404).json({ ok: false, error: 'not_found_or_not_retryable' });
    logEvent({ level: 'info', area: 'sender', event: 'queue.manual_retry', message: `Manually retried queue item ${req.params.id}`, entity_id: req.params.id });
    res.json({ ok: true });
});

app.post('/debug/api/queue/retry-transient', requireDebugToken, async (_req, res) => {
    const { data, error } = await supabase
        .from('follow_up_queue')
        .update({ status: 'ready_to_send', last_dispatch_error: null })
        .eq('status', 'failed')
        .not('last_dispatch_error', 'ilike', '%not on whatsapp%')
        .not('last_dispatch_error', 'ilike', '%not registered%')
        .select('id');
    if (error) return res.status(500).json({ ok: false, error: error.message });
    logEvent({ level: 'info', area: 'sender', event: 'queue.bulk_retry', message: `Retried ${data?.length ?? 0} transient failure(s)`, details: { count: data?.length ?? 0 } });
    res.json({ ok: true, retried: data?.length ?? 0 });
});

app.get('/debug/evolution', requireDebugToken, async (_req, res) => {
    const started = Date.now();
    debugLog('info', 'Evolution connect', `Checking ${EVOLUTION_URL}`, { url: EVOLUTION_URL });
    try {
        const response = await fetch(EVOLUTION_URL, { headers: EVOLUTION_API_KEY ? { apikey: EVOLUTION_API_KEY } : {} });
        const body = await response.text();
        const result = { ok: response.ok, status: response.status, durationMs: Date.now() - started, response: body.slice(0, 5000) };
        debugLog(response.ok ? 'ok' : 'error', 'Evolution response', `Evolution returned ${response.status}`, result);
        res.status(response.ok ? 200 : 502).json(result);
    } catch (error) {
        debugLog('error', 'Evolution error', 'Evolution connection failed', { url: EVOLUTION_URL, durationMs: Date.now() - started, error });
        res.status(502).json({ ok: false, error: error.message });
    }
});

app.post('/webhook/evolution', async (req, res) => {
    // Shared secret for the webhook. Evolution does not send our API key on webhooks, so a missing key used to be let
    // through and anyone could post fake customer messages. Set EVOLUTION_WEBHOOK_SECRET and add it to the webhook URL
    // registered in Evolution (…/webhook/evolution?token=SECRET); from then on calls without it are refused.
    const webhookSecret = process.env.EVOLUTION_WEBHOOK_SECRET;
    if (webhookSecret) {
        const given = req.query?.token || req.headers['x-webhook-token'];
        if (given !== webhookSecret) {
            res.status(401).json({ ok: false, error: 'Unauthorized webhook payload' });
            return;
        }
    }
    // A wrong API key is always refused.
    if (EVOLUTION_API_KEY) {
        const reqApiKey = req.headers['apikey'] || req.headers['authorization'];
        if (reqApiKey && reqApiKey !== EVOLUTION_API_KEY && reqApiKey !== `Bearer ${EVOLUTION_API_KEY}`) {
            res.status(401).json({ ok: false, error: 'Unauthorized webhook payload' });
            return;
        }
    }

    const eventType = req.body?.event;
    const normalizedEventType = String(eventType || '').toLowerCase().replaceAll('_', '.');
    const requestMeta = {
        eventType,
        hasBody: !!req.body,
        bodyKeys: req.body ? Object.keys(req.body) : [],
        contentLength: req.headers['content-length'] || null,
        sourceIp: req.ip || req.socket?.remoteAddress || null,
        hasAuthHeader: !!req.headers.authorization,
    };

    logEvent({ level: 'info', area: 'webhook', event: 'webhook.received', message: `Evolution event: ${eventType || 'unknown'}`, details: requestMeta });

    let businessId;
    let accountId = null;
    try {
        ({ businessId, accountId } = await resolveWebhookContext(req.body));
    } catch (error) {
        logEvent({ level: 'error', area: 'webhook', event: 'webhook.unknown_instance', message: error.message, details: requestMeta });
        res.status(400).json({ ok: false, error: error.message });
        return;
    }
    requestMeta.businessId = businessId;
    requestMeta.accountId = accountId;
    if (normalizedEventType === 'connection.update') {
        // So a failed connection update can be diagnosed from processing_failed alone.
        requestMeta.connectionState = req.body?.data?.state ?? null;
        requestMeta.statusReason = req.body?.data?.statusReason ?? req.body?.data?.statusCode ?? null;
        requestMeta.instance = req.body?.instance ?? null;
    }
    res.status(200).send('OK');

    // CHANGED: every branch below used to log to two places (a raw
    // console.log at the start, and a debugLog 'ok' at the end, neither
    // carrying business_id as a first-class field). Now it's one
    // structured 'ingest' event per branch with business_id attached, so
    // the console can filter "everything for business X" directly.
    const startedAt = Date.now();
    try {
        switch (normalizedEventType) {
            case 'messaging-history.set':
            case 'messaging.history.set':
            case 'messages.set':
                await processHistorySync(req.body, businessId, accountId);
                logEvent({ level: 'ok', area: 'ingest', event: 'webhook.history_sync', message: 'History sync completed', business_id: businessId, duration_ms: Date.now() - startedAt });
                break;
            case 'messages.upsert':
                // Evolution sends a single message object as `data` for this
                // event (confirmed via a live payload) — processLiveMessage
                // normalizes single-object vs array internally.
                await processLiveMessage(req.body?.data, businessId, accountId);
                logEvent({ level: 'ok', area: 'ingest', event: 'webhook.live_message', message: 'Live message processed', business_id: businessId, duration_ms: Date.now() - startedAt });
                break;
            case 'messages.update':
                await processMessageStatusUpdate(req.body, businessId, accountId);
                logEvent({ level: 'ok', area: 'ingest', event: 'webhook.message_status', message: 'Message status processed', business_id: businessId, duration_ms: Date.now() - startedAt });
                break;
            case 'presence.update':
                await processPresenceUpdate(req.body, businessId, accountId);
                logEvent({ level: 'debug', area: 'ingest', event: 'webhook.presence', message: 'Presence processed', business_id: businessId, duration_ms: Date.now() - startedAt });
                break;
            case 'connection.update':
                {
                    const connectionInfo = await processConnectionUpdate(req.body, businessId, accountId);
                    // A confirmed disconnect is logged (warn, with the reason) inside
                    // processConnectionUpdate, so this ok line is for everything else.
                    if (connectionInfo?.outcome !== 'disconnect') {
                        const note = connectionInfo?.outcome ? `${connectionInfo.outcome}; Evolution: ${connectionInfo.evolution ?? 'unreachable'}` : 'persisted';
                        logEvent({ level: 'ok', area: 'connection', event: 'webhook.connection_update', message: `Connection update ${note} (${connectionInfo?.state || 'unknown'})`, business_id: businessId, entity_id: connectionInfo?.instance || null, duration_ms: Date.now() - startedAt, details: { state: connectionInfo?.state, status_code: connectionInfo?.statusCode, outcome: connectionInfo?.outcome, evolution_state: connectionInfo?.evolution } });
                    }
                }
                break;
            case 'contacts.set':
                await processContactsSync(req.body, businessId, accountId);
                logEvent({ level: 'ok', area: 'ingest', event: 'webhook.contacts_sync', message: 'Contacts sync completed', business_id: businessId, duration_ms: Date.now() - startedAt });
                break;
            case 'contacts.upsert':
                await processContactsUpsert(req.body, businessId, accountId);
                logEvent({ level: 'ok', area: 'ingest', event: 'webhook.contact_upsert', message: 'Contact upsert completed', business_id: businessId, duration_ms: Date.now() - startedAt });
                break;
            case 'chats.set':
                await processChatsSync(req.body, businessId, accountId);
                logEvent({ level: 'ok', area: 'ingest', event: 'webhook.chats_sync', message: 'Chats sync completed', business_id: businessId, duration_ms: Date.now() - startedAt });
                break;
            case 'chats.upsert':
                await processChatsUpsert(req.body, businessId, accountId);
                logEvent({ level: 'ok', area: 'ingest', event: 'webhook.chat_upsert', message: 'Chat upsert completed', business_id: businessId, duration_ms: Date.now() - startedAt });
                break;
            default:
                logEvent({ level: 'debug', area: 'webhook', event: 'webhook.unhandled_type', message: `Event '${eventType}' received`, business_id: businessId, details: requestMeta });
        }
    } catch (err) {
        logEvent({ level: 'error', area: 'webhook', event: 'webhook.processing_failed', message: err?.message || 'Webhook processing failed', business_id: businessId, details: { ...requestMeta, error: err } });
        console.error('[Webhook Error]', {
            ...requestMeta,
            message: err?.message,
            stack: err?.stack,
            name: err?.name,
        });
    }
});

app.use((err, _req, res, _next) => {
    console.error('[Unhandled Express Error]', {
        message: err?.message,
        stack: err?.stack,
        name: err?.name,
    });
    res.status(500).json({ ok: false, error: 'internal_server_error' });
});

app.get('/health', (_req, res) => res.json({ status: 'ok', mode: 'single-tenant' }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`heysasa backend listening on port ${PORT}`);
    // A restart kills any setup that was running: pick those back up.
    resumeSetups().catch((error) => console.error('resumeSetups failed:', error.message));
    buildReadyNotifier().start();   // sends the one-time "set up is done" WhatsApp when first approvals exist
    knowledge.start();              // picks up any file analysis a restart interrupted
    handoff.start();                // sends the WhatsApp alert for each new handoff
});

// Stop the children, then exit. Without the exit the HTTP server kept running until pm2 gave up and sent SIGKILL.
function shutdown(signal) {
    serverStatus.recordStop(`stopped (${signal})`);
    healthDigest.stop();
    stopProcesses();
    setTimeout(() => process.exit(0), 300).unref();
}
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
