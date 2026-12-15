import { createClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
import crypto from 'crypto';
import {
    ANALYSIS_VERSION,
    CLASSIFIER_VERSION,
    decideClassification,
    findOpenerTemplates,
    cleanCorruptedText,
    normalizeText,
    normalizeNlp,
    resolveLeadQuality,
    resolveFollowUpUrgency,
    FatalRunError,
    FailureGuard,
    isHealthyRun,
} from './src/leadClassification.js';
import {
    classifyOpenAIFailure,
    getOpenAIAvailabilityState,
    getOpenAICooldownMs,
    noteOpenAIRateLimited,
    setOpenAIUnavailable,
    shouldPauseOpenAIRequest,
} from './src/services/openAiGate.js';
import { AI_PROMPT_CATALOG } from './src/aiPromptCatalog.js';
import { resolveTextModel, chatCompletionParams } from './followup-engine/src/lib/openaiModels.js';
import { getAiPromptConfig } from './src/services/aiPromptConfig.js';
import { runProductDiscovery, AlreadyRunningError } from './src/services/productDiscoveryRunner.js';
import { formatCatalogForPrompt, groundNlpProducts, imageKeyFor } from './src/productDiscovery.js';
import { billAiUsage } from './src/services/aiBilling.js';
import { createMessageStore, createPatchBuffer, bulkWrite, bulkDelete } from './src/services/batchIo.js';
import { createDbGuard } from './src/services/dbGuard.js';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

dotenv.config();

// ─── Config ───────────────────────────────────────────────────────────────────
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const OPENAI_KEY   = process.env.OPENAI_API_KEY || process.env.OPENAI_KEY;
let requestedAnalysisConfig = {};
try {
    requestedAnalysisConfig = process.env.ANALYSIS_CONFIG
        ? JSON.parse(process.env.ANALYSIS_CONFIG)
        : {};
} catch (error) {
    console.error(`✗ Invalid ANALYSIS_CONFIG: ${error.message}`);
    process.exit(1);
}

const REQUESTED_BUSINESS_ID = requestedAnalysisConfig.businessId || process.env.BUSINESS_ID || null;
const REQUESTED_CONTACT_IDS = Array.isArray(requestedAnalysisConfig.contactIds)
    ? requestedAnalysisConfig.contactIds
    : [];
let BUSINESS_ID = REQUESTED_BUSINESS_ID;
// The WhatsApp account whose chats are analysed (ACCOUNTS.md). A business with several accounts is analysed
// one account at a time: without an accountId, main() runs this script once per account (see runPerAccount).
let ACCOUNT_ID = requestedAnalysisConfig.accountId || process.env.ACCOUNT_ID || null;
// Narrows a query on an account-scoped table to this run's account.
const onAccount = (query) => (ACCOUNT_ID ? query.eq('account_id', ACCOUNT_ID) : query);

const OPENAI_MODEL = resolveTextModel(process.env.OPENAI_MODEL);
// The personal/business decision feeds everything downstream, so it can be
// given a stronger model than the bulk analysis without touching anything else.
const CLASSIFY_MODEL = resolveTextModel(process.env.OPENAI_CLASSIFY_MODEL || OPENAI_MODEL);
// Re-classify and re-analyse everyone, even contacts already done at the current version.
const FORCE = requestedAnalysisConfig.force === true || process.env.FORCE_REANALYZE === '1';

const MAX_TRANSCRIPT_MSGS = 100;
const PAGE_SIZE = 1000;
// Contacts are processed in batches: messages for the whole batch are read together and the
// results are written back together. 500 contacts = a handful of requests instead of thousands.
const BATCH_SIZE = Math.max(50, Number(process.env.ANALYSER_BATCH_SIZE) || 500);
const CONTACT_DELAY_MIN_MS = 200;
const CONTACT_DELAY_MAX_MS = 500;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sleepBetweenContacts = () => sleep(
    CONTACT_DELAY_MIN_MS
    + Math.floor(Math.random() * (CONTACT_DELAY_MAX_MS - CONTACT_DELAY_MIN_MS + 1))
);

// Lead-state activity thresholds (days since last inbound message)
const STALLED_AFTER_DAYS = 3;
const GHOSTED_AFTER_DAYS = 14;

// Terminal or manually-set lead states
const PROTECTED_STATES = new Set(['won', 'lost', 'do_not_contact']);

if (!SUPABASE_URL || !SUPABASE_KEY || !OPENAI_KEY) {
    const missing = [
        !SUPABASE_URL && 'SUPABASE_URL',
        !SUPABASE_KEY && 'SUPABASE_SERVICE_KEY',
        !OPENAI_KEY && 'OPENAI_API_KEY',
    ].filter(Boolean);
    console.error(`✗ Missing required environment variables: ${missing.join(', ')}`);
    process.exit(1);
}

// Every Supabase call goes through the guard: per-minute usage summary, de-duplicated error
// logging (visible in the debug console), a request-rate cap and a circuit breaker.
const dbGuard = createDbGuard({ label: 'analyser', onLog: (level, event, message) => emit(level, event, message) });
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: { persistSession: false },
    global: { fetch: dbGuard.fetch },
});

const log  = (tag, msg) => emit('info', tag, msg);
const warn = (tag, msg) => emit('warn', tag, msg);
const err  = (tag, msg) => emit('error', tag, msg);

// CHANGED: previously these three just console.log/warn/error'd a plain
// text line, so the only place any of this was visible was a raw pm2
// log file. Now each line is a single parseable "@@LOG " line that the
// root process (src/index.js, which spawns this file as a child) picks
// up and feeds into the live/persisted console — same place webhook and
// sender events show up, filterable by area 'analysis' and by business
// (once BUSINESS_ID is resolved). Only one line per call, matching the
// pattern in followup-engine/src/lib/log.js — printing a second, plain
// line here would make the parent double-log everything.
function emit(level, tag, message) {
    console.log(`@@LOG ${JSON.stringify({ level, area: 'analysis', event: tag, message, business_id: BUSINESS_ID || null, details: {} })}`);
}

// ─── Run tracking ─────────────────────────────────────────────────────────────
let RUN_ID = null;
const STALE_RUN_HOURS = 6;

const LIVE_WINDOW_MS = 3 * 60 * 1000;   // a run that reported in within this window is alive
const DEAD_AFTER_MS  = 15 * 60 * 1000;  // a run silent this long has died

async function startRun(runType) {
    const ago = (ms) => new Date(Date.now() - ms).toISOString();

    // Close out runs that died without finishing so they stop showing as "running".
    try {
        const failure = { status: 'failed', finished_at: new Date().toISOString(), fatal_error: 'stale: process ended without finishing' };
        let sweep = onAccount(supabase.from('enrichment_runs').update(failure).eq('status', 'running')
            .in('run_type', ['full_pass', 'contact_pass']))
            .or(`heartbeat_at.lt.${ago(DEAD_AFTER_MS)},and(heartbeat_at.is.null,started_at.lt.${ago(STALE_RUN_HOURS * 3600000)})`);
        if (BUSINESS_ID) sweep = sweep.eq('business_id', BUSINESS_ID);
        const { error } = await sweep;
        if (error) {
            // heartbeat column not migrated yet: fall back to age only
            let fallback = onAccount(supabase.from('enrichment_runs').update(failure).eq('status', 'running').in('run_type', ['full_pass', 'contact_pass']).lt('started_at', ago(STALE_RUN_HOURS * 3600000)));
            if (BUSINESS_ID) fallback = fallback.eq('business_id', BUSINESS_ID);
            await fallback;
        }
    } catch (e) {
        warn('RunLog', `Stale-run sweep failed: ${e.message}`);
    }

    // Only one analysis per account at a time, whoever started it (API, persona pack, CLI).
    if (BUSINESS_ID) {
        try {
            const { data: running } = await onAccount(supabase.from('enrichment_runs')
                .select('id, started_at, heartbeat_at')
                .eq('business_id', BUSINESS_ID)
                .in('run_type', ['full_pass', 'contact_pass'])
                .eq('status', 'running'));
            const live = (running || []).find(r => Date.now() - new Date(r.heartbeat_at || r.started_at).getTime() < LIVE_WINDOW_MS);
            if (live) {
                warn('RunLog', `An analysis is already running for ${BUSINESS_ID} (run ${String(live.id).slice(0, 8)}). Exiting so two runs don't process the same chats.`);
                process.exit(3);
            }
        } catch (e) {
            warn('RunLog', `Concurrent-run check failed, continuing: ${e.message}`);
        }
    }

    RUN_ID = crypto.randomUUID();
    try {
        const { error } = await supabase.from('enrichment_runs').insert({
            id: RUN_ID,
            run_type: runType,
            business_id: BUSINESS_ID || null,
            ...(ACCOUNT_ID ? { account_id: ACCOUNT_ID } : {}),
            started_at: new Date().toISOString(),
            status: 'running'
        });
        if (error) warn('RunLog', `Could not create run record: ${error.message}`);
    } catch (e) {
        warn('RunLog', `Could not create run record: ${e.message}`);
    }
    return RUN_ID;
}

async function logItemError(stage, entityType, entityId, message) {
    err(stage, `${entityType} ${entityId}: ${message}`);
    try {
        await supabase.from('enrichment_errors').insert({
            run_id: RUN_ID,
            stage,
            entity_type: entityType,
            entity_id: entityId,
            message: String(message).slice(0, 2000),
            created_at: new Date().toISOString()
        });
    } catch (e) {
        warn('RunLog', `Could not persist error row: ${e.message}`);
    }
}

async function finishRun(counts) {
    try {
        const finishedAt = new Date().toISOString();
        const { error } = await supabase.from('enrichment_runs').update({
            status: 'completed',
            finished_at: finishedAt,
            ...counts
        }).eq('id', RUN_ID);
        if (!error) return;

        // A missing column must never leave the run stuck on "running".
        warn('RunLog', `Could not save run counts (${error.message}); closing run without them.`);
        const { error: fallbackError } = await supabase.from('enrichment_runs')
            .update({ status: 'completed', finished_at: finishedAt })
            .eq('id', RUN_ID);
        if (fallbackError) warn('RunLog', `Could not finalize run record: ${fallbackError.message}`);
    } catch (e) {
        warn('RunLog', `Could not finalize run record: ${e.message}`);
    }
}

async function markRunFailed(reason) {
    if (!RUN_ID) return;
    try {
        await supabase.from('enrichment_runs').update({
            status: 'failed',
            finished_at: new Date().toISOString(),
            fatal_error: String(reason).slice(0, 1000)
        }).eq('id', RUN_ID);
    } catch {}
}

// ─── Live progress ────────────────────────────────────────────────────────────
// Writes phase + "X of Y" + a heartbeat onto the run row so anything (the API,
// a dashboard, a SQL query) can see the run is alive and how far along it is.
// Also logs a line at every 25% so the debug console tells the same story.
const PHASE_LABELS = {
    classify:   'Separating personal from business chats',
    products:   'Finding products in chats and images',
    ads:        'Extracting ad attribution',
    structural: 'Scoring engagement',
    nlp:        'Analysing conversations',
    rollups:    'Rolling up ad results',
};
let progressWritesEnabled = true;
let lastProgressWrite = 0;
const startedPhases = new Set();
const lastQuartile = {};

async function progress(phase, done, total, { force = false } = {}) {
    const finished = total > 0 && done >= total;
    if (!startedPhases.has(phase)) {
        startedPhases.add(phase);
        log('Progress', `${PHASE_LABELS[phase] || phase}: starting (${total} items)`);
    }
    if (total > 0) {
        const quartile = Math.floor((done / total) * 4);
        if (quartile > (lastQuartile[phase] || 0)) {
            lastQuartile[phase] = quartile;
            log('Progress', `${PHASE_LABELS[phase] || phase}: ${quartile * 25}% (${done}/${total})`);
        }
    }
    if (!progressWritesEnabled || !RUN_ID) return;
    const now = Date.now();
    if (!force && !finished && now - lastProgressWrite < 15000) return;
    lastProgressWrite = now;
    try {
        const { error } = await supabase.from('enrichment_runs').update({
            phase, progress_done: done, progress_total: total,
            heartbeat_at: new Date().toISOString()
        }).eq('id', RUN_ID);
        if (error) {
            progressWritesEnabled = false;
            warn('Progress', `Progress tracking disabled (${error.message}). Run the run-progress migration.`);
        }
    } catch (e) {
        progressWritesEnabled = false;
        warn('Progress', `Progress tracking disabled: ${e.message}`);
    }
}

for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130]]) {
    process.on(signal, async () => {
        await markRunFailed(`terminated (${signal})`);
        process.exit(code);
    });
}

// Anything that escapes the normal flow still ends the run cleanly, instead of
// leaving the run row on "running" until the stale sweep finds it.
let crashing = false;
async function crashExit(kind, error) {
    if (crashing) return;
    crashing = true;
    const message = `${kind}: ${error?.message || error}`;
    err('Main', message);
    err('Summary', `❌ ANALYSIS FAILED for ${BUSINESS_ID || 'unknown business'}: ${message}`);
    await markRunFailed(message);
    process.exit(1);
}
process.on('uncaughtException', (e) => crashExit('Uncaught error', e));
process.on('unhandledRejection', (e) => crashExit('Unhandled rejection', e));

async function resolveActiveInstance() {
    // Analysing stored chats does not need a live WhatsApp connection. When a
    // business is named explicitly (HTTP trigger, persona pack, CLI) just verify
    // it exists, so a disconnected phone can never block analysis.
    if (REQUESTED_BUSINESS_ID) {
        const { data: business, error: businessError } = await supabase
            .from('businesses')
            .select('business_id, name')
            .eq('business_id', REQUESTED_BUSINESS_ID)
            .maybeSingle();
        if (businessError) throw new Error(`Business lookup failed: ${businessError.message}`);
        if (!business) throw new Error(`No business found for business_id ${REQUESTED_BUSINESS_ID}`);
        BUSINESS_ID = business.business_id;
        log('Scope', `Analysing stored chats for business ${BUSINESS_ID} (${business.name}).`);
        return business;
    }

    const { data: session, error } = await supabase
        .from('whatsapp_sessions')
        .select('business_id, instance_name, status, updated_at')
        .eq('status', 'connected')
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle();
    if (error) throw new Error(`Active WhatsApp session lookup failed: ${error.message}`);
    if (!session) throw new Error('No connected WhatsApp session found');

    BUSINESS_ID = session.business_id;
    log('Scope', `Using connected instance ${session.instance_name} for business ${BUSINESS_ID}.`);
    return session;
}

// ─── Direct Database Message Loader ───────────────────────────────────────────
// Full-history hydration: do not cap recent messages. Ad attribution depends on
// the first inbound message in the thread, even when the chat has hundreds of rows.
// Messages are read in bulk: each stage calls messageStore.preload(<batch of contact ids>) and
// this then answers from memory. A contact that was not preloaded is fetched on its own.
const messageStore = createMessageStore({ supabase, businessId: () => BUSINESS_ID });

async function fetchContactMessages(contactId) {
    return messageStore.get(contactId);
}

// ─── Batched writes ───────────────────────────────────────────────────────────
// Stages queue their results here and flushWrites() sends them ~500 rows at a time.
let currentStage = 'Batch';
let writeFailureCount = 0;
const onWriteFailure = (entityType) => async (id, message) => {
    writeFailureCount++;
    await logItemError(currentStage, entityType, id ?? 'batch', `bulk write failed: ${message}`);
};
const contactBuffer = createPatchBuffer({ supabase, table: 'contacts', keyColumn: 'id', chunkSize: BATCH_SIZE, onRowError: onWriteFailure('contact'), onNotice: (m) => warn('Batch', m) });
const conversationByContactBuffer = createPatchBuffer({ supabase, table: 'conversations', keyColumn: 'contact_id', chunkSize: BATCH_SIZE, onRowError: onWriteFailure('conversation'), onNotice: (m) => warn('Batch', m) });
const conversationByIdBuffer = createPatchBuffer({ supabase, table: 'conversations', keyColumn: 'id', chunkSize: BATCH_SIZE, onRowError: onWriteFailure('conversation'), onNotice: (m) => warn('Batch', m) });
const pendingClearContactIds = new Set();
const pendingEnrichmentRows = [];
const pendingSentimentRows = [];
const pendingAdAttributions = [];

function beginStage(name) {
    currentStage = name;
    writeFailureCount = 0;
}

async function flushWrites() {
    if (pendingClearContactIds.size) {
        const ids = [...pendingClearContactIds];
        pendingClearContactIds.clear();
        await bulkDelete({ supabase, table: 'conversation_enrichment', column: 'contact_id', ids, onRowError: onWriteFailure('contact') });
        await bulkDelete({ supabase, table: 'sentiment_snapshots', column: 'contact_id', ids, onRowError: onWriteFailure('contact') });
    }
    if (pendingEnrichmentRows.length) {
        const rows = pendingEnrichmentRows.splice(0);
        await bulkWrite({ supabase, table: 'conversation_enrichment', rows, mode: 'upsert', onConflict: 'conversation_id', dedupeKey: (r) => r.conversation_id, chunkSize: BATCH_SIZE, onRowError: onWriteFailure('conversation'), onNotice: (m) => warn('Batch', m) });
    }
    if (pendingSentimentRows.length) {
        const rows = pendingSentimentRows.splice(0);
        await bulkWrite({ supabase, table: 'sentiment_snapshots', rows, mode: 'insert', chunkSize: BATCH_SIZE, onRowError: onWriteFailure('conversation'), onNotice: (m) => warn('Batch', m) });
    }
    if (pendingAdAttributions.length) {
        const rows = pendingAdAttributions.splice(0);
        await upsertAdAttributions(rows, onWriteFailure('ad'));
    }
    await contactBuffer.flush();
    await conversationByContactBuffer.flush();
    await conversationByIdBuffer.flush();
}

// ad_attributions is keyed per account (account_id, ad_id). Rows of contacts that have no account (a business
// that never connected WhatsApp) keep the old business key. Returns how many rows were written.
async function upsertAdAttributions(rows, onRowError) {
    let written = 0;
    const withAccount = rows.filter((r) => r.account_id);
    const without = rows.filter((r) => !r.account_id).map(({ account_id: _drop, ...r }) => r);
    if (withAccount.length) {
        written += (await bulkWrite({ supabase, table: 'ad_attributions', rows: withAccount, mode: 'upsert', onConflict: 'account_id,ad_id', dedupeKey: (r) => `${r.account_id}|${r.ad_id}`, chunkSize: BATCH_SIZE, onRowError, onNotice: (m) => warn('Batch', m) }))?.written || 0;
    }
    if (without.length) {
        written += (await bulkWrite({ supabase, table: 'ad_attributions', rows: without, mode: 'upsert', onConflict: 'business_id,ad_id', dedupeKey: (r) => `${r.business_id}|${r.ad_id}`, chunkSize: BATCH_SIZE, onRowError, onNotice: (m) => warn('Batch', m) }))?.written || 0;
    }
    return written;
}

// Called at the top of each loop iteration: at every batch boundary, send the previous batch's
// writes and read the next batch's messages in one go.
async function startBatchIfDue(index, items, idOf, needsMessages = () => true) {
    if (index % BATCH_SIZE !== 0) return;
    await flushWrites();
    const slice = items.slice(index, index + BATCH_SIZE).filter(needsMessages).map(idOf);
    await messageStore.preload(slice);
}

function applyContactScope(query, column = 'id') {
    return REQUESTED_CONTACT_IDS.length > 0
        ? query.in(column, REQUESTED_CONTACT_IDS)
        : query;
}

// ─── Pagination helper ────────────────────────────────────────────────────────
async function fetchAllPages(buildQuery) {
    let allRows = [];
    let from = 0;
    while (true) {
        const { data, error } = await buildQuery(from, from + PAGE_SIZE - 1);
        if (error) throw error;
        if (!data || data.length === 0) break;
        allRows = allRows.concat(data);
        if (data.length < PAGE_SIZE) break;
        from += PAGE_SIZE;
    }
    return allRows;
}

// ─── Structural Signal Helper Functions ────────────────────────────────────────
async function computeReadReceipt(contactId, messages = null) {
    try {
        const msgs = messages || await fetchContactMessages(contactId);
        const lastOut = [...msgs]
            .filter(message => message.direction === 'out' || message.direction === 'outbound')
            .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];
        
        if (!lastOut) return 'sent';

        const replyCount = msgs.filter(message =>
            (message.direction === 'in' || message.direction === 'inbound') && 
            new Date(message.created_at) > new Date(lastOut.created_at)
        ).length;
        if (replyCount > 0) return 'replied';

        const statusMap = {
            'READ': 'read', 'read': 'read',
            'DELIVERY_ACK': 'delivered', 'SERVER_ACK': 'delivered', 'delivered': 'delivered',
            'SENT': 'sent', 'PENDING': 'sent', 'sent': 'sent',
        };
        return statusMap[lastOut.status] || 'sent';
    } catch (e) {
        warn('ReadReceipt', `Failed for contact ${contactId}: ${e.message}`);
        return 'sent';
    }
}

async function computeMediaFlags(contactId, messages = null) {
    const flags = { sent_voice_note: false, sent_media: false, sent_reaction: false };
    try {
        const msgs = messages || await fetchContactMessages(contactId);
        const inboundMsgs = msgs.filter(message => message.direction === 'in' || message.direction === 'inbound');

        for (const msg of inboundMsgs) {
            const type = msg.type || msg.content?.type;
            if (type === 'voice_note' || type === 'audio')                   flags.sent_voice_note = true;
            if (type === 'image' || type === 'video' || type === 'document') flags.sent_media = true;
            if (type === 'reaction')                                         flags.sent_reaction = true;
        }
    } catch (e) {
        warn('MediaFlags', `Failed for contact ${contactId}: ${e.message}`);
    }
    return flags;
}

async function computeAwaitingReply(contactId, messages = null) {
    try {
        const msgs = messages || await fetchContactMessages(contactId);
        const lastMsg = [...msgs].sort(
            (a, b) => new Date(b.created_at) - new Date(a.created_at)
        )[0];

        if (!lastMsg) return { awaiting_reply: false, awaiting_since: null, hours_waiting: 0 };

        const awaiting = lastMsg.direction === 'in' || lastMsg.direction === 'inbound';
        const hoursWaiting = awaiting
            ? (Date.now() - new Date(lastMsg.created_at).getTime()) / 3600000
            : 0;

        return {
            awaiting_reply: awaiting,
            awaiting_since: awaiting ? lastMsg.created_at : null,
            hours_waiting: Math.round(hoursWaiting * 10) / 10
        };
    } catch (e) {
        warn('AwaitingReply', `Failed for contact ${contactId}: ${e.message}`);
        return { awaiting_reply: false, awaiting_since: null, hours_waiting: 0 };
    }
}

function deriveLeadState(currentState, hasAnyInbound, daysSinceLastInbound, awaitingReply = false) {
    if (PROTECTED_STATES.has(currentState)) return currentState;
    if (!hasAnyInbound) return currentState || 'new';

    // The customer's last message is unanswered: they are waiting on US, so
    // they have not "ghosted" anyone. Long waits are stalled, not ghosted.
    if (awaitingReply) {
        if (daysSinceLastInbound >= GHOSTED_AFTER_DAYS) return 'stalled';
        return currentState === 'warm' ? 'warm' : 'engaged';
    }

    if (daysSinceLastInbound >= GHOSTED_AFTER_DAYS) return 'ghosted';
    if (daysSinceLastInbound >= STALLED_AFTER_DAYS) return 'stalled';

    if (currentState === 'new' || !currentState) return 'engaged';
    if (currentState === 'stalled' || currentState === 'ghosted') return 'engaged';
    return currentState;
}

function computeIntentScore(contact, readReceipt, mediaFlags, daysSinceLastInbound, awaitingReply) {
    if (contact.lead_type === 'personal')                                         return null;
    if (contact.lead_state === 'won')                                             return 99;
    if (contact.lead_state === 'lost' || contact.lead_state === 'do_not_contact') return 0;

    let score = 0;
    const stateBase = { engaged: 55, warm: 40, new: 25, stalled: 18, ghosted: 8 };
    score += stateBase[contact.lead_state] || 20;

    if (readReceipt === 'replied')        score += 20;
    else if (readReceipt === 'read')      score += 10;
    else if (readReceipt === 'delivered') score += 5;

    if (mediaFlags.sent_voice_note) score += 10;
    if (mediaFlags.sent_media)      score += 5;
    if (mediaFlags.sent_reaction)   score += 5;
    if (contact.is_ad_lead)         score += 8;

    if (awaitingReply && daysSinceLastInbound < 1) score += 6;

    const decay = Math.min(30, Math.floor((daysSinceLastInbound || 0) * 2));
    score -= decay;

    return Math.max(1, Math.min(99, Math.round(score)));
}

// ─── Step 1: Ad Attribution Backfill ──────────────────────────────────────────
function extractAdReferral(rawPayload) {
    if (!rawPayload) return null;
    const ref = rawPayload?.message?.contextInfo?.externalAdReply
        || rawPayload?.contextInfo?.externalAdReply
        || rawPayload?.referral;
    if (!ref) return null;

    return {
        ad_id: ref.sourceId || ref.source_id || ref.ad_id || null,
        ad_platform: (ref.sourceType || ref.source_type || 'meta').toLowerCase(),
        ad_headline: ref.title || ref.headline || null,
        ad_body: ref.body || ref.description || null,
        ad_thumbnail_url: ref.thumbnailUrl || ref.sourceUrl || null,
        ad_media_url: ref.mediaUrl || ref.sourceUrl || null,
        ad_source_url: ref.sourceUrl || null,
        ad_media_type: ref.mediaType || null,
    };
}

async function runAdAttributionExtraction() {
    log('AdAttribution', 'Running deterministic ad-signal extraction...');
    beginStage('AdAttribution');
    let matched = 0, noMatch = 0, noAdId = 0, sampledShapeLogged = false;

    let contactsQuery = applyContactScope(supabase
        .from('contacts')
        .select('id, business_id, account_id, is_ad_lead')
        .order('id'));
    if (BUSINESS_ID) contactsQuery = contactsQuery.eq('business_id', BUSINESS_ID);
    contactsQuery = onAccount(contactsQuery);

    let contacts;
    try {
        contacts = await fetchAllPages((from, to) => contactsQuery.range(from, to));
    } catch (e) {
        await logItemError('AdAttribution', 'query', 'contacts', e.message);
        throw new FatalRunError(`AdAttribution: could not load contacts (${e.message})`);
    }
    log('AdAttribution', `${contacts.length} contacts to check.`);

    let adDone = 0;
    const guard = new FailureGuard('Ad attribution');
    for (const [adIndex, contact] of contacts.entries()) {
        await startBatchIfDue(adIndex, contacts, (c) => c.id);
        await progress('ads', ++adDone, contacts.length);
        try {
            const messages = await fetchContactMessages(contact.id);
            const firstInbound = messages
                .filter(message => message.direction === 'in' || message.direction === 'inbound')
                .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))[0];

            if (!firstInbound) { guard.ok(); continue; }

            const ad = extractAdReferral(firstInbound.raw_payload);

            if (!ad) {
                noMatch++;
                if (contact.is_ad_lead && !sampledShapeLogged) {
                    warn('AdAttribution', `Contact ${contact.id} is flagged is_ad_lead but no referral shape matched. Sample raw_payload: ${JSON.stringify(firstInbound.raw_payload).slice(0, 1500)}`);
                    sampledShapeLogged = true;
                }
                guard.ok();
                continue;
            }

            contactBuffer.add(contact.id, {
                is_ad_lead: true,
                ad_id: ad.ad_id,
                ad_platform: ad.ad_platform,
                ad_headline: ad.ad_headline,
                ad_body: ad.ad_body,
                ad_thumbnail_url: ad.ad_thumbnail_url,
                ad_attributed_at: new Date().toISOString()
            });

            if (ad.ad_id) {
                pendingAdAttributions.push({
                    business_id: contact.business_id,
                    account_id: contact.account_id ?? null,
                    ad_id: ad.ad_id,
                    ad_platform: ad.ad_platform,
                    ad_headline: ad.ad_headline,
                    ad_body: ad.ad_body,
                    ad_thumbnail_url: ad.ad_thumbnail_url,
                    ad_media_url: ad.ad_media_url,
                    ad_source_url: ad.ad_source_url,
                    ad_media_type: ad.ad_media_type,
                    updated_at: new Date().toISOString()
                });
                matched++;
            } else {
                noAdId++;
            }
            guard.ok();
        } catch (e) {
            if (e instanceof FatalRunError) throw e;
            await logItemError('AdAttribution', 'contact', contact.id, e.message);
            guard.fail(e.message);
        }
    }
    await flushWrites();
    if (writeFailureCount) warn('AdAttribution', `${writeFailureCount} row(s) could not be written; see enrichment_errors.`);
    log('AdAttribution', `✓ ${matched} matched with ad_id, ${noAdId} matched without ad_id, ${noMatch} no referral found.`);
}

// ─── Shared helpers: transcripts + OpenAI ─────────────────────────────────────
const isInbound = (m) => m.direction === 'in' || m.direction === 'inbound';

function messageText(m) {
    const raw = m.content?.text || (typeof m.content === 'string' ? m.content : '') || '';
    return cleanCorruptedText(String(raw).replace(/\s+/g, ' ').trim());
}

// Day headers give the model a sense of time and gaps; long messages are trimmed.
function buildTranscript(messages, { maxChars = 400 } = {}) {
    const lines = [];
    let lastDay = null;
    for (const m of messages) {
        const day = m.created_at ? String(m.created_at).slice(0, 10) : null;
        if (day && day !== lastDay) {
            lines.push(`--- ${day} ---`);
            lastDay = day;
        }
        const role = isInbound(m) ? 'CUSTOMER' : 'BUSINESS';
        const type = m.type && m.type !== 'text' ? ` [${m.type}]` : '';
        lines.push(`${role}: ${messageText(m).slice(0, maxChars)}${type}`);
    }
    return lines.join('\n');
}

// Everything the customer actually said in the messages the model was shown.
// Quotes the model returns are checked against this.
function customerTextOf(messages) {
    return messages.filter(isInbound).map(messageText).join('\n');
}

function summarizeBusiness(row) {
    const parts = [`Business name: ${row?.name || 'unknown'}`];
    for (const key of ['industry', 'business_type', 'category', 'description', 'about', 'services']) {
        if (row && typeof row[key] === 'string' && row[key].trim()) {
            parts.push(`${key}: ${row[key].trim().slice(0, 300)}`);
        }
    }
    return parts.join('\n');
}

// Running total of prompt tokens vs. tokens served from OpenAI's prompt cache,
// so each pass can report a real hit rate instead of guessing.
const cacheStats = { prompt: 0, cached: 0, calls: 0 };
function logCacheStats(tag) {
    if (!cacheStats.calls) return;
    const pct = cacheStats.prompt ? Math.round((cacheStats.cached / cacheStats.prompt) * 100) : 0;
    log(tag, `Prompt cache: ${cacheStats.cached}/${cacheStats.prompt} input tokens cached (${pct}%) across ${cacheStats.calls} calls.`);
}

// Rate limits (429 rate_limit_exceeded) are waited out and retried. Only quota
// exhaustion or a rejected key is fatal for the run: the old code treated every
// 429 as "out of credits" and killed the whole run on a per-minute limit.
async function callOpenAiJson({ model, system, user, maxTokens, promptId = null, attempts = 4, cacheKey = null, billing = null }) {
    let lastError;
    const promptConfig = promptId ? await getAiPromptConfig(supabase, promptId) : null;
    const resolvedSystem = promptConfig?.prompt ?? system;
    const resolvedModel = resolveTextModel(promptConfig?.model ?? model);
    const resolvedMaxTokens = promptConfig?.max_tokens ?? maxTokens;
    const resolvedTemperature = promptConfig?.temperature ?? 0.1;
    if (shouldPauseOpenAIRequest()) {
        const state = getOpenAIAvailabilityState();
        throw new FatalRunError(state.message || 'OpenAI Unavailable');
    }
    // Retries that OpenAI never charged for (network, 5xx, rate limit) are cheap; an answer that came back but was cut
    // off or was not valid JSON WAS paid for. So: up to `attempts` tries in all, but at most MAX_PAID_TRIES paid ones.
    // At thousands of contacts, 4 paid tries per bad answer would quietly multiply the analysis bill.
    const MAX_PAID_TRIES = 2;
    let paidTries = 0;
    for (let attempt = 1; attempt <= attempts; attempt++) {
        let paid = false;
        try {
            const cooldown = getOpenAICooldownMs();
            if (cooldown > 0) await sleep(Math.min(cooldown, 30000));
            if (shouldPauseOpenAIRequest()) {
                const state = getOpenAIAvailabilityState();
                throw new FatalRunError(state.message || 'OpenAI Unavailable');
            }
            const res = await fetch('https://api.openai.com/v1/chat/completions', {
                method:  'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${OPENAI_KEY}` },
                signal:  AbortSignal.timeout(60000),
                body: JSON.stringify({
                    model: resolvedModel,
                    ...chatCompletionParams(resolvedModel, { temperature: resolvedTemperature, maxTokens: resolvedMaxTokens }),
                    response_format: { type: 'json_object' },
                    ...(cacheKey ? { prompt_cache_key: String(cacheKey).slice(0, 64) } : {}),
                    messages: [
                        { role: 'system', content: resolvedSystem },
                        { role: 'user',   content: user }
                    ]
                })
            });
            if (!res.ok) {
                const errorBody = await res.text();
                const failure = classifyOpenAIFailure({ status: res.status, bodyText: errorBody, headers: res.headers });
                if (failure.kind === 'quota' || failure.kind === 'auth') {
                    setOpenAIUnavailable({
                        status: res.status,
                        reason: errorBody.slice(0, 300) || 'OpenAI rejected the request',
                        message: "cant call ai on debug 'openai 429 or 401 error'",
                    });
                    throw new FatalRunError(`OpenAI rejected the request (${res.status}, ${failure.kind}): ${errorBody.slice(0, 200)}. Check OPENAI_API_KEY, credits and the project's spend limit.`);
                }
                if (failure.kind === 'rate_limit') {
                    noteOpenAIRateLimited(failure.retryAfterMs);
                    throw new Error(`OpenAI rate limited (${res.status}); retrying after cooldown`);
                }
                throw new Error(`OpenAI API returned ${res.status}: ${errorBody.slice(0, 500)}`);
            }
            const body   = await res.json();
            paid = true;
            // Bill the moment OpenAI answers: truncated / unparseable responses and every
            // retry are still charged by OpenAI, so they are billed too.
            if (billing) {
                const u = body.usage || {};
                await billAiUsage(supabase, {
                    businessId: billing.businessId, accountId: ACCOUNT_ID, runner: billing.runner, model: resolvedModel, runId: billing.runId || null,
                    promptTokens: u.prompt_tokens || 0, cachedTokens: u.prompt_tokens_details?.cached_tokens || 0, completionTokens: u.completion_tokens || 0
                });
            }
            const choice = body.choices?.[0];
            if (choice?.finish_reason === 'length') throw new Error('response truncated (finish_reason=length)');
            const raw   = choice?.message?.content?.trim() || '';
            const clean = raw.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
            const usage = body.usage || {};
            cacheStats.calls += 1;
            cacheStats.prompt += usage.prompt_tokens || 0;
            cacheStats.cached += usage.prompt_tokens_details?.cached_tokens || 0;
            return {
                json: JSON.parse(clean),
                promptTokens: usage.prompt_tokens || 0,
                cachedTokens: usage.prompt_tokens_details?.cached_tokens || 0,
                completionTokens: usage.completion_tokens || 0
            };
        } catch (e) {
            if (e instanceof FatalRunError) throw e;
            lastError = e;
            if (paid && ++paidTries >= MAX_PAID_TRIES) break;
            if (attempt < attempts) await sleep(Math.max(1500 * attempt, getOpenAICooldownMs()));
        }
    }
    throw lastError;
}

// The classifier version column must exist before anything else runs, otherwise
// every contact would silently be treated as already classified.
async function assertMigrationApplied() {
    const { error } = await supabase.from('contacts').select('classifier_version').limit(1);
    if (error) {
        throw new FatalRunError(`Database is missing contacts.classifier_version (${error.message}). Run supabase/migrations/20261001000000_analyser_roles.sql first.`);
    }
}

// A contact that is not a customer must leave no analysis behind: not on the
// contact, the conversation, the enrichment rows or the sentiment history.
// Queued, not written: the deletes and the conversation reset go out with the rest of the batch.
function clearAnalysisFor(contactId) {
    pendingClearContactIds.add(contactId);
    conversationByContactBuffer.add(contactId, { is_business_chat: false, lead_quality: null, customer_intent: null, psychology: null, vibe_check: null, context_summary: null });
}

const NON_CUSTOMER_CONTACT_RESET = {
    lead_quality: null, intent_score: null, follow_up_urgency: null,
    intent: null, quality_score: null, intent_evidence: null,
    nlp_enriched_at: null, analysis_version: null,
    lead_summary: null, product_interests: [],
};

// ─── Step 0: Personal / Business Separation ───────────────────────────────────
// Runs BEFORE any scoring. Nothing that is not a confirmed business chat is
// scored, analysed, or used to build persona packs.
function classificationExcerpt(messages) {
    if (messages.length <= 50) return messages;
    return [...messages.slice(0, 10), ...messages.slice(-40)];
}

async function runClassificationPass() {
    log('Classify', 'Starting personal/business separation pass...');
    beginStage('Classify');
    const counts = { business: 0, personal: 0, junk: 0, vendor: 0, staff: 0, unknown: 0, skipped: 0, errored: 0 };

    let bizRow = null;
    try {
        const { data, error } = await supabase.from('businesses').select('*').eq('business_id', BUSINESS_ID).maybeSingle();
        if (error) throw new Error(error.message);
        bizRow = data;
        if (!bizRow) warn('Classify', `No businesses row found for business_id ${BUSINESS_ID}; the classifier will not know what the business sells.`);
    } catch (e) {
        warn('Classify', `Business lookup failed, continuing with limited context: ${e.message}`);
    }
    const businessContext = summarizeBusiness(bizRow);

    let contactsQuery = applyContactScope(supabase
        .from('contacts')
        .select('id, business_id, name, lead_type, lead_state, is_ad_lead, lead_type_source, lead_type_classified_at, classifier_version')
        .order('id'));
    if (BUSINESS_ID) contactsQuery = contactsQuery.eq('business_id', BUSINESS_ID);
    contactsQuery = onAccount(contactsQuery);

    let contacts;
    try {
        contacts = await fetchAllPages((from, to) => contactsQuery.range(from, to));
    } catch (e) {
        await logItemError('Classify', 'query', 'contacts', e.message);
        throw new FatalRunError(`Classify: could not load contacts (${e.message})`);
    }
    log('Classify', `${contacts.length} contacts to consider.`);

    // Contacts that will be skipped without reading their chat are not worth loading messages for.
    const classifyNeedsMessages = (c) => {
        const protectedManual = c.lead_type_source === 'manual' || (c.lead_type === 'personal' && !c.lead_type_source);
        if (protectedManual) return false;
        const done = !!c.lead_type_classified_at && c.classifier_version === CLASSIFIER_VERSION;
        return !(done && !FORCE && c.lead_type !== 'unknown');
    };
    let reviewLogged = 0, classifyDone = 0;
    const guard = new FailureGuard('Classify');
    for (const [classifyIndex, contact] of contacts.entries()) {
        await startBatchIfDue(classifyIndex, contacts, (c) => c.id, classifyNeedsMessages);
        await progress('classify', ++classifyDone, contacts.length);
        try {
            // A person's manual choice, or a personal label set before source tracking existed, is never overridden.
            const protectedManual = contact.lead_type_source === 'manual'
                || (contact.lead_type === 'personal' && !contact.lead_type_source);
            if (protectedManual) { counts.skipped++; continue; }

            // Only a classification made under the current classifier rules counts as done.
            const alreadyDone = !!contact.lead_type_classified_at && contact.classifier_version === CLASSIFIER_VERSION;
            if (alreadyDone && !FORCE && contact.lead_type !== 'unknown') { counts.skipped++; continue; }

            const messages = await fetchContactMessages(contact.id);
            if (!messages.length) { counts.skipped++; continue; }

            // Contacts left 'unknown' are only retried once there is something new to read.
            if (alreadyDone && !FORCE && contact.lead_type === 'unknown') {
                const last = messages[messages.length - 1];
                if (new Date(last.created_at) <= new Date(contact.lead_type_classified_at)) { counts.skipped++; continue; }
            }

            const firstInbound = messages.find(isInbound);
            const ad = firstInbound ? extractAdReferral(firstInbound.raw_payload) : null;
            const deterministic = !!ad || contact.is_ad_lead || contact.lead_state === 'won' || contact.lead_state === 'lost';

            let llm = null;
            if (!deterministic) {
                const excerpt = classificationExcerpt(messages);
                const result = await callOpenAiJson({
                    model: CLASSIFY_MODEL,
                    system: AI_PROMPT_CATALOG.lead_classifier.prompt,
                    user: `BUSINESS\n${businessContext}\n\nCHAT (BUSINESS = lines sent from the owner's number; CUSTOMER = the other person, whoever they turn out to be)\n${buildTranscript(excerpt, { maxChars: 300 })}`,
                    maxTokens: 300,
                    promptId: 'lead_classifier',
                    cacheKey: `classify:${BUSINESS_ID || contact.business_id}`,
                    billing: { businessId: BUSINESS_ID || contact.business_id, runner: 'classifier_local', runId: crypto.randomUUID() }
                });
                llm = result.json;
            }

            const decision = decideClassification({
                isAdLead: contact.is_ad_lead,
                hasAdReferral: !!ad,
                leadState: contact.lead_state,
                llm,
                transcriptText: messages.map(messageText).join('\n'),
                otherPersonSilent: !messages.some((m) => isInbound(m) && messageText(m))
            });

            const update = {
                lead_type: decision.leadType,
                lead_type_source: decision.source,
                lead_type_reason: decision.reason.slice(0, 300),
                lead_type_confidence: decision.confidence,
                lead_type_classified_at: new Date().toISOString(),
                classifier_version: CLASSIFIER_VERSION
            };
            // Anything that is not a confirmed customer chat carries no lead scores.
            if (decision.leadType !== 'business') Object.assign(update, NON_CUSTOMER_CONTACT_RESET);

            contactBuffer.add(contact.id, update);

            if (decision.leadType === 'business') {
                conversationByContactBuffer.add(contact.id, { is_business_chat: true });
            } else {
                // Old analysis of a chat now known not to be a customer chat must not leak into anything downstream.
                // 'unknown' keeps its flag as null so nothing treats it as confirmed either way.
                clearAnalysisFor(contact.id);
                if (decision.leadType === 'unknown') {
                    conversationByContactBuffer.add(contact.id, { is_business_chat: null });
                }
            }

            counts[decision.leadType] = (counts[decision.leadType] || 0) + 1;
            guard.ok();
            if (decision.leadType !== 'business' && reviewLogged < 60) {
                reviewLogged++;
                log('Classify', `${decision.leadType} (${decision.confidence}) ${contact.name || contact.id}: ${decision.reason}`);
            }
        } catch (e) {
            if (e instanceof FatalRunError) throw e;
            counts.errored++;
            await logItemError('Classify', 'contact', contact.id, e.message);
            guard.fail(e.message);
        }
        await sleepBetweenContacts();
    }
    await flushWrites();
    counts.errored += writeFailureCount;
    logCacheStats('Classify');
    log('Classify', `✓ customers ${counts.business}, vendors ${counts.vendor}, staff ${counts.staff}, personal ${counts.personal}, junk ${counts.junk}, unknown ${counts.unknown} (needs review), skipped ${counts.skipped}, errored ${counts.errored}.`);
    return counts;
}

// ─── Step 2: Structural Enrichment Pass ───────────────────────────────────────
async function runStructuralEnrichment() {
    log('Structural', 'Starting structural calculation pass...');
    beginStage('Structural');
    let enriched = 0, errored = 0;

    // Confirmed business contacts only. Personal, junk and unknown are never scored.
    let contactsQuery = applyContactScope(supabase
        .from('contacts')
        .select('id, business_id, lead_state, lead_type, is_ad_lead, quality_score, intent, follow_up_urgency, nlp_enriched_at, analysis_version')
        .eq('lead_type', 'business')
        .order('id'));
    if (BUSINESS_ID) contactsQuery = contactsQuery.eq('business_id', BUSINESS_ID);
    contactsQuery = onAccount(contactsQuery);

    let contacts;
    try {
        contacts = await fetchAllPages((from, to) => contactsQuery.range(from, to));
    } catch (e) {
        await logItemError('Structural', 'query', 'contacts', e.message);
        throw new FatalRunError(`Structural: could not load contacts (${e.message})`);
    }

    if (!contacts.length) {
        warn('Structural', 'No confirmed business contacts found.');
        return { enriched, errored };
    }
    log('Structural', `${contacts.length} business contacts found.`);

    let structuralDone = 0;
    const guard = new FailureGuard('Structural');
    for (const [structuralIndex, contact] of contacts.entries()) {
        await startBatchIfDue(structuralIndex, contacts, (c) => c.id);
        await progress('structural', ++structuralDone, contacts.length);
        try {
            const messages = await fetchContactMessages(contact.id);
            const [readReceipt, mediaFlags, awaiting] = await Promise.all([
                computeReadReceipt(contact.id, messages),
                computeMediaFlags(contact.id, messages),
                computeAwaitingReply(contact.id, messages)
            ]);

            const inboundMessages = messages.filter(isInbound);
            const lastInbound = [...inboundMessages]
                .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];

            const daysSince = lastInbound
                ? (Date.now() - new Date(lastInbound.created_at).getTime()) / 86400000
                : 90;

            const newLeadState = deriveLeadState(contact.lead_state, inboundMessages.length > 0, daysSince, awaiting.awaiting_reply);
            const intentScore = computeIntentScore(
                { ...contact, lead_state: newLeadState },
                readReceipt, mediaFlags, daysSince, awaiting.awaiting_reply
            );

            // Content analysis only counts when it was produced by the current rules.
            const analysed = contact.analysis_version === ANALYSIS_VERSION && !!contact.nlp_enriched_at;
            const aiQuality = analysed ? contact.quality_score : null;
            const aiIntent  = analysed ? contact.intent : null;

            const leadQuality = resolveLeadQuality({
                leadType: 'business', leadState: newLeadState, intentScore, aiQuality, aiIntent
            });
            const followUpUrgency = resolveFollowUpUrgency({
                leadType: 'business', leadState: newLeadState,
                aiUrgency: analysed ? contact.follow_up_urgency : null,
                aiQuality, aiIntent,
                awaiting: awaiting.awaiting_reply,
                daysSinceLastInbound: lastInbound ? daysSince : null
            });

            contactBuffer.add(contact.id, {
                lead_state:              newLeadState,
                read_receipt:            readReceipt,
                sent_voice_note:         mediaFlags.sent_voice_note,
                sent_media:              mediaFlags.sent_media,
                sent_reaction:           mediaFlags.sent_reaction,
                awaiting_reply:          awaiting.awaiting_reply,
                awaiting_since:          awaiting.awaiting_since,
                hours_awaiting_reply:    awaiting.hours_waiting,
                intent_score:            intentScore,
                lead_quality:            leadQuality,
                follow_up_urgency:       followUpUrgency,
                structural_enriched_at:  new Date().toISOString()
            });
            enriched++;
            guard.ok();
        } catch (e) {
            if (e instanceof FatalRunError) throw e;
            errored++;
            await logItemError('Structural', 'contact', contact.id, e.message);
            guard.fail(e.message);
        }
    }
    await flushWrites();
    errored += writeFailureCount;
    enriched = Math.max(0, enriched - writeFailureCount);
    log('Structural', `✓ ${enriched} contacts updated, ${errored} errored.`);
    return { enriched, errored };
}

// ─── Prefilled openers ────────────────────────────────────────────────────────
// A click-to-chat button or ad pre-types the same first message for everyone who
// taps it. Find those so every such chat is scored the same way.
async function loadOpenerTemplates() {
    const firstByContact = new Map();
    let from = 0;
    while (true) {
        let query = onAccount(supabase.from('messages')
            .select('id, contact_id, content, created_at')
            .eq('business_id', BUSINESS_ID))
            .in('direction', ['in', 'inbound'])
            .eq('type', 'text')
            .order('created_at', { ascending: true })
            .order('id', { ascending: true })
            .range(from, from + PAGE_SIZE - 1);
        const { data, error } = await query;
        if (error) throw new Error(`opener scan failed: ${error.message}`);
        if (!data || !data.length) break;
        for (const row of data) {
            if (!firstByContact.has(row.contact_id)) firstByContact.set(row.contact_id, messageText(row));
        }
        if (data.length < PAGE_SIZE) break;
        from += PAGE_SIZE;
    }
    const templates = findOpenerTemplates([...firstByContact.values()]);
    if (templates.size) {
        for (const text of templates.values()) log('NLP', `Prefilled opener detected (scored consistently): "${text.slice(0, 90)}"`);
    }
    return templates;
}

// ─── Step 3: NLP AI Extraction ────────────────────────────────────────────────
async function runNLPExtraction(transcript, businessContext, productsCatalog, structuralSignals, cacheKey = null, conversationImageProducts = [], billing = null) {
    const imageProductsText = conversationImageProducts.length
        ? `\n\nPRODUCTS IDENTIFIED BY DISCOVERY IN OWNER-SENT IMAGES IN THIS CONVERSATION:\n${conversationImageProducts.map(p => `- ID: ${p.id} | Name: ${p.title}${p.aliases.length ? ` | Also called: ${p.aliases.join(', ')}` : ''}`).join('\n')}`
        : '';
    const user = `BUSINESS CONTEXT:\n${businessContext}\n\nAVAILABLE BUSINESS PRODUCTS CATALOG (includes discovered, unreviewed products):\n${productsCatalog || 'No products registered.'}${imageProductsText}\n\nPRODUCT INTEREST MATCHING RULES:\n- Record each catalog item the customer showed interest in, even if they did not choose, order, or buy it.\n- When a customer asks about a category and the owner responds with several matching catalog options, match all relevant options, not just a final selection.\n- Treat discovered products identified in the owner-sent image section as available matching targets when they were sent in response to this customer's product interest.\n- Do not infer interest from an unrelated promotion or an owner's offer that does not answer a customer product enquiry.\n\nSTRUCTURAL SIGNALS (ground truth):\n${JSON.stringify(structuralSignals, null, 2)}\n\nCONVERSATION:\n${transcript}`;
    try {
        const result = await callOpenAiJson({ model: OPENAI_MODEL, system: AI_PROMPT_CATALOG.lead_nlp_extractor.prompt, user, maxTokens: 1300, promptId: 'lead_nlp_extractor', cacheKey, billing });
        return { nlp: result.json, promptTokens: result.promptTokens, completionTokens: result.completionTokens };
    } catch (e) {
        throw new Error(`NLP extraction failed: ${e.message}`);
    }
}

// One read per business (instead of one per conversation): source_ref -> [product_id].
const imageMentionIndexes = new Map();
async function getImageMentionIndex(businessId) {
    if (!imageMentionIndexes.has(businessId)) {
        imageMentionIndexes.set(businessId, (async () => {
            const rows = await fetchAllPages((from, to) => onAccount(supabase.from('product_mentions')
                .select('source_ref, product_id')
                .eq('business_id', businessId)
                .eq('kind', 'image'))
                .order('source_ref', { ascending: true })
                .order('product_id', { ascending: true })
                .range(from, to));
            const index = new Map();
            for (const row of rows) {
                if (!index.has(row.source_ref)) index.set(row.source_ref, []);
                index.get(row.source_ref).push(row.product_id);
            }
            return index;
        })());
    }
    return imageMentionIndexes.get(businessId);
}

async function loadConversationImageProducts(businessId, messages, catalog) {
    const imageKeys = [...new Set(messages
        .filter(m => !isInbound(m) && m.type === 'image')
        .map(imageKeyFor)
        .filter(Boolean))];
    if (!imageKeys.length) return [];

    let index;
    try {
        index = await getImageMentionIndex(businessId);
    } catch (error) {
        throw new Error(`Image product lookup failed: ${error.message}`);
    }

    const seen = new Set();
    return imageKeys
        .flatMap(key => index.get(key) || [])
        .map(productId => String(productId))
        .filter(id => {
            if (!catalog.has(id) || seen.has(id)) return false;
            seen.add(id);
            return true;
        })
        .map(id => ({ id, ...catalog.get(id) }));
}

async function applyNLPResults(businessId, contactId, conversationId, rawNlp, callRunId, promptTokens, completionTokens, signals, text, catalog = new Map(), conversationImageProductIds = new Set(), contactRow = null) {
    if (!rawNlp) return { flags: [] };

    // The conversations query already carried these columns for the whole batch; only fall back to a
    // single-row lookup if they are missing.
    let existingContact = contactRow;
    if (!existingContact || existingContact.lead_state === undefined || existingContact.intent_score === undefined || existingContact.product_interests === undefined) {
        const { data, error: existingError } = await supabase
            .from('contacts')
            .select('product_interests, lead_type, lead_state, intent_score')
            .eq('id', contactId)
            .single();
        if (existingError) throw new Error(`contact lookup failed: ${existingError.message}`);
        existingContact = data;
    }

    // The separation step owns this decision; analysis never writes to non-business contacts.
    if (existingContact.lead_type !== 'business') {
        warn('NLP', `Not writing analysis for contact ${contactId}: lead_type is ${existingContact.lead_type}.`);
        return { flags: ['skipped_not_business'] };
    }

    const { nlp, flags } = normalizeNlp(rawNlp, {
        customerText: text.customerText,
        fullText: text.fullText,
        customerMessages: text.customerMessages,
        openerTemplates: text.openerTemplates,
    });

    // Canonicalize NLP product names against the approved/discovered catalog;
    // owner-sent image matches are valid only when discovery linked them to this conversation.
    const groundedProducts = groundNlpProducts(nlp, { catalog, fullText: text.fullText, conversationImageProductIds });
    nlp.matched_products = groundedProducts.matched_products;
    nlp.product_tags = groundedProducts.product_tags;
    flags.push(...groundedProducts.flags);

    // Second gate: the analysis can see the whole chat and the product catalog.
    // If it quotes a line proving the owner is the buyer (or the other person is
    // staff / personal), the contact leaves the pipeline instead of being scored.
    if (nlp.relationship_check !== 'customer') {
        const demotedTo = nlp.relationship_check;
        contactBuffer.add(contactId, {
            lead_type: demotedTo,
            lead_type_source: 'nlp',
            lead_type_reason: `Analysis found the other person is ${demotedTo}: "${nlp.relationship_evidence}"`.slice(0, 300),
            lead_type_confidence: 0.75,
            lead_type_classified_at: new Date().toISOString(),
            classifier_version: CLASSIFIER_VERSION,
            ...NON_CUSTOMER_CONTACT_RESET,
        });
        clearAnalysisFor(contactId);
        warn('NLP', `Contact ${contactId} moved out of the pipeline as ${demotedTo}: ${nlp.relationship_evidence}`);
        return { flags: [...flags, 'reclassified_out_of_pipeline'] };
    }

    const leadQuality = resolveLeadQuality({
        leadType: 'business',
        leadState: existingContact.lead_state,
        intentScore: existingContact.intent_score,
        aiQuality: nlp.quality_score,
        aiIntent: nlp.intent
    });
    const followUpUrgency = resolveFollowUpUrgency({
        leadType: 'business',
        leadState: existingContact.lead_state,
        aiUrgency: nlp.follow_up_urgency,
        aiQuality: nlp.quality_score,
        aiIntent: nlp.intent,
        awaiting: signals.awaiting_reply,
        daysSinceLastInbound: signals.days_since_last_inbound
    });

    pendingEnrichmentRows.push({
        conversation_id:        conversationId,
        contact_id:             contactId,
        conv_stage:             nlp.conv_stage             || null,
        next_action_plan:       nlp.next_action_plan       || null,
        competitor_mentions:    nlp.competitor_mentions    || [],
        objection_tags:         nlp.objection_tags         || [],
        pre_purchase_questions: nlp.pre_purchase_questions || [],
        sentiment_score:        nlp.sentiment_score        ?? null,
        price_objection:        nlp.price_objection        || false,
        product_tags:           nlp.product_tags           || [],
        matched_products:       nlp.matched_products       || [],
        last_enriched_at:       new Date().toISOString(),
    });

    if (nlp.sentiment_score !== null && nlp.sentiment_score !== undefined) {
        pendingSentimentRows.push({
            business_id: businessId,
            contact_id: contactId,
            conversation_id: conversationId,
            sentiment_score: nlp.sentiment_score,
        });
    }

    const convUpdate = { lead_quality: leadQuality };
    if (nlp.lead_summary)    convUpdate.context_summary = nlp.lead_summary;
    if (nlp.customer_intent) convUpdate.customer_intent = nlp.customer_intent;
    if (nlp.psychology)      convUpdate.psychology      = nlp.psychology;
    if (nlp.vibe_check)      convUpdate.vibe_check      = nlp.vibe_check;
    conversationByIdBuffer.add(conversationId, convUpdate);

    const matchedNames = (nlp.matched_products || []).map(p => p?.product_name).filter(Boolean);
    const mergedInterests = [...new Set([
        ...(existingContact.product_interests || []),
        ...(nlp.product_tags || []),
        ...matchedNames
    ])];

    const contactUpdate = {
        nlp_enriched_at:   new Date().toISOString(),
        analysis_version:  ANALYSIS_VERSION,
        intent:            nlp.intent,
        intent_evidence:   nlp.intent_evidence,   // null clears stale evidence
        follow_up_urgency: followUpUrgency,
        quality_score:     nlp.quality_score,
        lead_quality:      leadQuality,
    };
    if (nlp.lead_summary) contactUpdate.lead_summary = nlp.lead_summary;
    if (mergedInterests.length > 0) contactUpdate.product_interests = mergedInterests;

    contactBuffer.add(contactId, contactUpdate);

    return { flags };
}

// ─── Products: find what the business sells, before anything is analysed ──────
// Runs after chats are separated (so vendors, staff and personal chats never feed it) and
// before the NLP pass (so the analyser sees real, owner-approved products instead of guessing).
// New finds land as 'discovered' for the owner to approve; only approved products reach the analyser.
// A failure here never stops the analysis, except an OpenAI key/credit problem, which would stop it anyway.
async function runProductDiscoveryPhase() {
    const skipped = (reason) => ({ skipped: true, reason });
    if (requestedAnalysisConfig.skipProducts === true || process.env.SKIP_PRODUCT_DISCOVERY === '1') return skipped('disabled');
    // A single-contact run skips discovery. A setup bundle asks for it (discoverProducts), so the first bundle finds products too.
    if (REQUESTED_CONTACT_IDS.length > 0 && requestedAnalysisConfig.discoverProducts !== true) return skipped('single_contact_run');
    if (!BUSINESS_ID) return skipped('no_business');
    try {
        const result = await runProductDiscovery({
            supabase, businessId: BUSINESS_ID, accountId: ACCOUNT_ID, openaiKey: OPENAI_KEY,
            textModel: OPENAI_MODEL, visionModel: process.env.OPENAI_VISION_MODEL || OPENAI_MODEL,
            // Re-analysing everyone must not re-read every image: discovery has its own force switch.
            force: requestedAnalysisConfig.forceProducts === true || process.env.FORCE_PRODUCT_DISCOVERY === '1',
            // Setup bundle 1: text only (fast). A normal discovery run adds the images afterwards.
            textOnly: requestedAnalysisConfig.productsTextOnly === true,
            log, warn, err, progress,
            recordUsage: ({ businessId, accountId, model, promptTokens, cachedTokens, completionTokens }) =>
                billAiUsage(supabase, { businessId, accountId, runner: 'product_discovery', model, promptTokens, cachedTokens, completionTokens, runId: crypto.randomUUID() }),
        });
        return {
            skipped: false,
            new_discovered: result.new_discovered, matched_approved: result.matched_approved,
            matched_discovered: result.matched_discovered, images_read: result.images_read,
            images_unreachable: result.images_unreachable, reason: result.reason || null,
        };
    } catch (e) {
        if (e instanceof FatalRunError) throw e;
        if (e instanceof AlreadyRunningError) {
            warn('Products', `${e.message} Continuing with the products already on file.`);
            return skipped('already_running');
        }
        warn('Products', `Product discovery failed, continuing the analysis without new product suggestions: ${e.message}`);
        return { skipped: true, reason: 'failed', error: String(e.message).slice(0, 300) };
    }
}

async function runNLPPass() {
    log('NLP', 'Starting AI extraction pass...');
    beginStage('NLP');
    let enrichedCount = 0, errored = 0, skipped = 0;
    const flagCounts = {};

    // Only conversations whose contact is a confirmed business contact.
    let conversationsQuery = applyContactScope(supabase
        .from('conversations')
        .select(`
            id, business_id, contact_id,
            contacts!inner ( id, lead_type, lead_state, intent_score, product_interests, nlp_enriched_at, analysis_version )
        `), 'contact_id')
        .eq('contacts.lead_type', 'business')
        .order('id');
    if (BUSINESS_ID) conversationsQuery = conversationsQuery.eq('business_id', BUSINESS_ID);
    conversationsQuery = onAccount(conversationsQuery);

    let conversations;
    try {
        conversations = await fetchAllPages((from, to) => conversationsQuery.range(from, to));
    } catch (e) {
        await logItemError('NLP', 'query', 'conversations', e.message);
        throw new FatalRunError(`NLP: could not load conversations (${e.message})`);
    }

    if (!conversations.length) {
        warn('NLP', 'No business conversations found.');
        return { enrichedCount, errored, skipped, flagCounts };
    }
    log('NLP', `${conversations.length} business conversations found.`);

    let openerTemplates = new Map();
    try {
        openerTemplates = await loadOpenerTemplates();
    } catch (e) {
        warn('NLP', `Opener scan skipped, prefilled openers will not be normalised this run: ${e.message}`);
    }

    const businessCache = new Map();
    const currencyCache = new Map();
    const productsCache = new Map();
    let imageProductLookupWarningLogged = false;

    let nlpDone = 0;
    const guard = new FailureGuard('NLP');
    for (const [nlpIndex, conv] of conversations.entries()) {
        await startBatchIfDue(nlpIndex, conversations, (c) => c.contact_id, (c) => !!c.business_id && !!c.contact_id);
        await progress('nlp', ++nlpDone, conversations.length);
        try {
            if (!conv.business_id || !conv.contact_id) {
                warn('NLP', `Skipping conversation ${conv.id}: missing business_id or contact_id.`);
                skipped++;
                continue;
            }

            const businessId = conv.business_id;
            if (!businessCache.has(businessId)) {
                const { data: business, error: businessError } = await supabase
                    .from('businesses')
                    .select('*')
                    .eq('business_id', businessId)
                    .maybeSingle();
                if (businessError) throw new Error(`Business lookup failed: ${businessError.message}`);
                businessCache.set(businessId, summarizeBusiness(business || { name: 'unknown' }));
                currencyCache.set(businessId, business?.currency || 'KES');
            }

            // Discovered products are valid demand-matching targets; dismissed
            // products are excluded and approved products still respect ai_visible.
            if (!productsCache.has(businessId)) {
                let products;
                // The account's own products plus the business catalog (account_id null).
                let approvedQuery = supabase
                    .from('products')
                    .select('id, title, price, type, aliases, category, status, ai_visible, mention_count')
                    .eq('business_id', businessId)
                    .in('status', ['approved', 'discovered']);
                if (ACCOUNT_ID) approvedQuery = approvedQuery.or(`account_id.eq.${ACCOUNT_ID},account_id.is.null`);
                const approved = await approvedQuery.order('mention_count', { ascending: false });
                if (approved.error) {
                    // The products migration has not been run yet: behave as before rather than fail the analysis.
                    if (!/column .* does not exist|42703/i.test(`${approved.error.code} ${approved.error.message}`)) {
                        throw new Error(`Product lookup failed: ${approved.error.message}`);
                    }
                    warn('NLP', 'products.status / ai_visible not found. Run migration 20261003000000_products_discovery.sql. Using all products for now.');
                    const legacy = await supabase.from('products').select('id, title').eq('business_id', businessId);
                    if (legacy.error) throw new Error(`Product lookup failed: ${legacy.error.message}`);
                    products = legacy.data || [];
                } else {
                    products = (approved.data || []).filter(p => p.status === 'discovered' || p.ai_visible === true);
                }
                const discoveredCount = products.filter(p => p.status === 'discovered').length;
                productsCache.set(businessId, {
                    text: formatCatalogForPrompt(products, { currency: currencyCache.get(businessId) }),
                    map: new Map(products.map((p) => [String(p.id), {
                        title: p.title, aliases: Array.isArray(p.aliases) ? p.aliases : [], status: p.status,
                    }])),
                });
                log('NLP', `${products.length} approved/discovered products loaded for ${businessId} (${discoveredCount} discovered).`);
            }

            const messages = await fetchContactMessages(conv.contact_id);
            if (!messages?.length) { skipped++; continue; }

            // Skip contacts already analysed under the current rules with nothing new said since.
            const contact = Array.isArray(conv.contacts) ? conv.contacts[0] : conv.contacts;
            const lastMsg = messages[messages.length - 1];
            const upToDate = contact?.analysis_version === ANALYSIS_VERSION
                && contact?.nlp_enriched_at
                && new Date(lastMsg.created_at) <= new Date(contact.nlp_enriched_at);
            if (upToDate && !FORCE) { skipped++; continue; }

            const lastInbound = [...messages].reverse().find(isInbound);
            const daysSinceLastInbound = lastInbound
                ? Math.round(((Date.now() - new Date(lastInbound.created_at).getTime()) / 86400000) * 10) / 10
                : null;
            const isLastMsgInbound = isInbound(lastMsg);
            const structuralSignals = {
                awaiting_reply: isLastMsgInbound,
                hours_awaiting_reply: isLastMsgInbound
                    ? Math.round(((Date.now() - new Date(lastMsg.created_at).getTime()) / 3600000) * 10) / 10
                    : 0,
                days_since_last_inbound: daysSinceLastInbound,
                last_message_from: isLastMsgInbound ? 'customer' : 'business',
                customer_message_count: messages.filter(isInbound).length,
                total_messages: messages.length
            };

            const window = messages.slice(-MAX_TRANSCRIPT_MSGS);
            const transcript = buildTranscript(window);
            const customerMessages = window.filter(isInbound).map(messageText).filter(Boolean);
            const text = {
                customerText: customerTextOf(window),
                fullText: window.map(messageText).filter(Boolean).join('\n'),
                customerMessages,
                openerTemplates,
            };
            const productCatalog = productsCache.get(businessId);
            let conversationImageProducts = [];
            try {
                conversationImageProducts = await loadConversationImageProducts(businessId, window, productCatalog.map);
                if (conversationImageProducts.length) {
                    log('NLP', `${conversationImageProducts.length} catalog product(s) identified by discovery in owner-sent images for conversation ${conv.id}.`);
                }
            } catch (error) {
                if (!imageProductLookupWarningLogged) {
                    warn('NLP', `Could not associate discovered image products with conversations: ${error.message}`);
                    imageProductLookupWarningLogged = true;
                }
            }
            const openersSeen = [...new Set(customerMessages.filter(t => openerTemplates.has(normalizeText(t))))];
            if (openersSeen.length) structuralSignals.prefilled_opener_texts = openersSeen;
            const callRunId = crypto.randomUUID();
            log('NLP', `Analyzing business ${businessId} -> contact ${conv.contact_id} -> conversation ${conv.id} (${messages.length} messages)...`);

            const result = await runNLPExtraction(
                transcript,
                businessCache.get(businessId),
                productCatalog.text,
                structuralSignals,
                `nlp:${businessId}`,
                conversationImageProducts,
                { businessId, runner: 'enrichment_worker_local', runId: callRunId }
            );

            const applied = await applyNLPResults(
                businessId, conv.contact_id, conv.id, result.nlp,
                callRunId, result.promptTokens, result.completionTokens,
                structuralSignals, text, productCatalog.map,
                new Set(conversationImageProducts.map(p => p.id)),
                contact
            );
            for (const f of applied.flags) flagCounts[f] = (flagCounts[f] || 0) + 1;
            enrichedCount++;
            guard.ok();

        } catch (e) {
            if (e instanceof FatalRunError) throw e;
            errored++;
            await logItemError('NLP', 'conversation', conv.id, e.message);
            guard.fail(e.message);
        }
        await sleepBetweenContacts();
    }
    await flushWrites();
    errored += writeFailureCount;
    enrichedCount = Math.max(0, enrichedCount - writeFailureCount);
    const flagSummary = Object.entries(flagCounts).map(([k, v]) => `${k}=${v}`).join(', ') || 'none';
    logCacheStats('NLP');
    log('NLP', `✓ ${enrichedCount} enriched, ${errored} errored, ${skipped} skipped. Guard flags: ${flagSummary}.`);
    return { enrichedCount, errored, skipped, flagCounts };
}

// ─── Step 4: Recompute Ad Attribution Rollups ──────────────────────────────────
async function recomputeAdAttributionRollups() {
    log('AdAttribution', 'Recomputing per-ad lead/reply/conversion counts...');
    await progress('rollups', 0, 1, { force: true });

    let contactsQuery = applyContactScope(supabase
        .from('contacts')
        .select('id, business_id, account_id, ad_id, read_receipt, lead_state, product_interests')
        .not('ad_id', 'is', null)
        .order('id'));
    if (BUSINESS_ID) contactsQuery = contactsQuery.eq('business_id', BUSINESS_ID);
    contactsQuery = onAccount(contactsQuery);

    let attributedContacts;
    try {
        attributedContacts = await fetchAllPages((from, to) => contactsQuery.range(from, to));
    } catch (e) {
        await logItemError('AdAttribution', 'query', 'attributed-contacts', e.message);
        return;
    }
    if (!attributedContacts.length) {
        log('AdAttribution', 'No ad-attributed contacts to roll up yet.');
        return;
    }

    const groups = new Map();
    for (const c of attributedContacts) {
        const key = `${c.business_id}|${c.account_id ?? ''}|${c.ad_id}`;
        if (!groups.has(key)) {
            groups.set(key, {
                business_id: c.business_id, account_id: c.account_id ?? null, ad_id: c.ad_id,
                lead_count: 0, reply_count: 0, product_interest_count: 0, conversion_count: 0
            });
        }
        const g = groups.get(key);
        g.lead_count++;
        if (c.read_receipt === 'replied') g.reply_count++;
        if ((c.product_interests || []).length > 0) g.product_interest_count++;
        if (c.lead_state === 'won') g.conversion_count++;
    }

    beginStage('AdAttribution');
    const rollupRows = [...groups.values()].map(rollup => ({ ...rollup, updated_at: new Date().toISOString() }));
    const updated = await upsertAdAttributions(rollupRows, onWriteFailure('ad_rollup'));
    log('AdAttribution', `✓ Rolled up counts for ${updated} ads.`);
}

// ─── Main Runner ───────────────────────────────────────────────────────────────
async function main() {
    console.log('--------------------------------------------------');
    console.log('🚀 Executing Local Database Enrichment Run');
    console.log('--------------------------------------------------');

    await resolveActiveInstance();
    if (await runPerAccount()) return;
    await assertMigrationApplied();
    await startRun(REQUESTED_CONTACT_IDS.length ? 'contact_pass' : 'full_pass');

    // Order matters: separate personal from business FIRST so nothing that is
    // not a business chat is ever scored or analysed.
    const classifyResult = await runClassificationPass();
    const productsResult = await runProductDiscoveryPhase();
    await runAdAttributionExtraction();
    const structuralResult = await runStructuralEnrichment();
    const nlpResult = await runNLPPass();
    await recomputeAdAttributionRollups();

    const totalErrors = nlpResult.errored + classifyResult.errored + structuralResult.errored;
    const attempted = classifyResult.business + classifyResult.personal + classifyResult.junk
        + classifyResult.vendor + classifyResult.staff + classifyResult.unknown
        + classifyResult.errored + structuralResult.enriched + structuralResult.errored
        + nlpResult.enrichedCount + nlpResult.errored;
    const summary = {
        business: classifyResult.business, vendor: classifyResult.vendor, staff: classifyResult.staff,
        personal: classifyResult.personal, junk: classifyResult.junk, needs_review: classifyResult.unknown,
        analysis_flags: nlpResult.flagCounts,
        products: productsResult,
        analysed: nlpResult.enrichedCount, analysis_errors: nlpResult.errored,
        classify_errors: classifyResult.errored, structural_errors: structuralResult.errored,
        total_errors: totalErrors,
        // Downstream work (the persona pack) only trusts a run with almost no item errors.
        healthy: isHealthyRun(totalErrors, attempted),
    };
    await finishRun({
        phase: 'done',
        progress_done: 1,
        progress_total: 1,
        heartbeat_at: new Date().toISOString(),
        summary,
        structural_enriched: structuralResult.enriched,
        structural_errored: structuralResult.errored,
        nlp_enriched: nlpResult.enrichedCount,
        nlp_errored: nlpResult.errored,
        nlp_skipped: nlpResult.skipped,
        classify_counts: classifyResult,
    });

    if (summary.healthy) {
        log('Summary', `✅ ANALYSIS COMPLETE for ${BUSINESS_ID}: ${summary.business} customers, ${summary.vendor} vendors, ${summary.staff} staff, ${summary.personal} personal, ${summary.junk} junk, ${summary.needs_review} need review; ${summary.analysed} analysed; ${totalErrors} errors.`);
    } else {
        warn('Summary', `⚠️ ANALYSIS FINISHED WITH TOO MANY ERRORS for ${BUSINESS_ID}: ${totalErrors} item errors (${summary.business} customers, ${summary.vendor} vendors, ${summary.staff} staff, ${summary.personal} personal, ${summary.analysed} analysed). Not treated as complete by the persona pack. See enrichment_errors, then re-run to retry the failed chats.`);
    }
    console.log('--------------------------------------------------');
    console.log('✅ Done! Check enrichment_errors table for any per-item failures.');
    console.log('--------------------------------------------------');
    process.exit(0);
}

// A business with several WhatsApp accounts is analysed one account at a time: this script runs itself once per
// account (only accounts that own one of the requested contacts, for a contact pass) and exits with the combined
// result. Returns false when this process should do the work itself (one account, or ACCOUNT_ID already set).
async function runPerAccount() {
    if (ACCOUNT_ID || !BUSINESS_ID) return false;
    const { data: accounts, error } = await supabase.from('accounts').select('id').eq('business_id', BUSINESS_ID).neq('status', 'closed').order('created_at');
    if (error) throw new Error(`Account lookup failed: ${error.message}`);
    if ((accounts || []).length <= 1) {
        ACCOUNT_ID = accounts?.[0]?.id ?? null;
        return false;
    }

    let plan = accounts.map((a) => ({ accountId: a.id, contactIds: [] }));
    if (REQUESTED_CONTACT_IDS.length) {
        const { data: rows, error: contactError } = await supabase.from('contacts').select('id, account_id').eq('business_id', BUSINESS_ID).in('id', REQUESTED_CONTACT_IDS);
        if (contactError) throw new Error(`Contact lookup failed: ${contactError.message}`);
        plan = plan.map((p) => ({ ...p, contactIds: (rows || []).filter((r) => r.account_id === p.accountId).map((r) => r.id) })).filter((p) => p.contactIds.length);
    }
    log('Scope', `Business ${BUSINESS_ID} has ${accounts.length} WhatsApp accounts; analysing ${plan.length} of them one at a time.`);

    const script = fileURLToPath(import.meta.url);
    const codes = [];
    for (const step of plan) {
        const config = { ...requestedAnalysisConfig, businessId: BUSINESS_ID, accountId: step.accountId, contactIds: step.contactIds };
        const code = await new Promise((resolve) => {
            const child = spawn(process.execPath, [script], { env: { ...process.env, ANALYSIS_CONFIG: JSON.stringify(config) }, stdio: ['ignore', 'inherit', 'inherit'] });
            child.on('error', () => resolve(1));
            child.on('close', (c) => resolve(c ?? 1));
        });
        codes.push(code);
    }
    const failed = codes.filter((c) => c !== 0 && c !== 3).length;
    const busy = codes.filter((c) => c === 3).length;
    process.exit(failed ? 1 : (busy && busy === codes.length ? 3 : 0));
}

main().catch(async (e) => {
    err('Main', `Execution failed: ${e.message}`);
    err('Summary', `❌ ANALYSIS FAILED for ${BUSINESS_ID || 'unknown business'}: ${e.message}`);
    await markRunFailed(e.message);
    process.exit(1);
});