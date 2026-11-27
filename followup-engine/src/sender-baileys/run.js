import { invalidate } from '../lib/cache.js'
import { processBaileysBatch, recoverStaleClaims, invalidateSessionsCache } from './worker.js'
import { processChatAiOutbox } from './chatAiOutbox.js'
import { processEventBatch } from './eventSender.js'
import { processWebhookBatch } from './webhookDispatcher.js'
import { log } from '../lib/log.js'
import { supabase } from '../supabaseClient.js'
import { isAnalysisActive, onAnalysisFinished, deferUntilAnalysisEnds } from '../lib/analysisGate.js'

const RETRY_WHEN_BLOCKED_MS = 60_000
const CHAT_AI_RETRY_MS = 60_000
const HEARTBEAT_MS = 180_000
let senderDrain
let senderWakePending = false
let senderWakeTimer = null
let senderWakeAt = 0
let chatAiRetryTimer = null

function scheduleSenderWake(at) {
  if (!Number.isFinite(at)) return
  if (senderWakeTimer && at >= senderWakeAt) return
  clearTimeout(senderWakeTimer)
  senderWakeAt = at
  senderWakeTimer = setTimeout(() => {
    senderWakeTimer = null
    senderWakeAt = 0
    void wakeSender()
  }, Math.max(0, at - Date.now()))
}

async function scheduleNextDue() {
  const now = new Date().toISOString()
  const { data, error } = await supabase.from('follow_up_queue')
    .select('scheduled_at')
    .eq('status', 'ready_to_send')
    .eq('channel', 'baileys')
    .gt('scheduled_at', now)
    .order('scheduled_at', { ascending: true })
    .limit(1)
  if (error) throw error
  if (data?.[0]?.scheduled_at) scheduleSenderWake(Date.parse(data[0].scheduled_at))
  else if (senderWakeTimer) {
    clearTimeout(senderWakeTimer)
    senderWakeTimer = null
    senderWakeAt = 0
  }
}

// Realtime events wake the sender, but a burst (every send updates follow_up_queue; the analyser rewrites
// contacts in bulk) must not mean a database round-trip per event. Event wake-ups are limited to one per gap with
// one trailing wake so nothing is missed. Timers (scheduled sends, retries) still call wakeSender() directly.
const SENDER_QUEUE_GAP_MS = parseInt(process.env.SENDER_QUEUE_EVENT_GAP_MS ?? '2000')
const SENDER_OTHER_GAP_MS = parseInt(process.env.SENDER_OTHER_EVENT_GAP_MS ?? '10000')
const SENDER_CONTACT_GAP_MS = parseInt(process.env.SENDER_CONTACT_EVENT_GAP_MS ?? '15000')
const lastEventWake = new Map()
const trailingWake = new Map()

function wakeSenderFromEvent(source, gapMs) {
  const wait = (lastEventWake.get(source) ?? 0) + gapMs - Date.now()
  if (wait <= 0 && !trailingWake.has(source)) {
    lastEventWake.set(source, Date.now())
    void wakeSender()
    return
  }
  if (trailingWake.has(source)) return
  trailingWake.set(source, setTimeout(() => {
    trailingWake.delete(source)
    lastEventWake.set(source, Date.now())
    void wakeSender()
  }, Math.max(0, wait)))
}

async function onContactEvent() {
  if (await isAnalysisActive()) {
    deferUntilAnalysisEnds()
    return
  }
  wakeSenderFromEvent('contacts', SENDER_CONTACT_GAP_MS)
}
onAnalysisFinished(() => wakeSender())

function wakeSender() {
  senderWakePending = true
  if (senderDrain) return senderDrain
  senderDrain = (async () => {
    try {
      let result
      do {
        senderWakePending = false
        result = await processBaileysBatch()
      } while (senderWakePending)
      // The batch says when something becomes possible again (antiban gap over, lookup slot, daily cap reset, end of quiet hours).
      if (result.wakeAt) scheduleSenderWake(result.wakeAt)
      if (result.retryNeeded) scheduleSenderWake(Date.now() + RETRY_WHEN_BLOCKED_MS)
      await scheduleNextDue()
    } catch (e) {
      log('error', 'sender', 'sender.tick_error', `Sender event failed: ${e.message}`, { details: { error: { name: e.name, message: e.message } } })
      scheduleSenderWake(Date.now() + RETRY_WHEN_BLOCKED_MS)
    } finally {
      senderDrain = null
      if (senderWakePending) void wakeSender()
    }
  })()
  return senderDrain
}

// Safety net: a dropped realtime channel or a missed timer must not leave queued messages stranded.
setInterval(() => {
  void (async () => {
    try { await recoverStaleClaims() } catch { /* logged inside */ }
    void wakeSender()
    void wakeEventSender()
    void wakeWebhooks()
  })()
}, HEARTBEAT_MS).unref()

// Website events (business_events, see eventSender.js). Woken by a realtime INSERT and by one timer for the moment the
// next thing becomes possible (antiban gap over, the next delayed event), never by polling.
let eventDrain
let eventWakePending = false
let eventTimer = null
let eventTimerAt = 0
function scheduleEventWake(at) {
  if (!Number.isFinite(at)) return
  if (eventTimer && at >= eventTimerAt) return
  clearTimeout(eventTimer)
  eventTimerAt = at
  eventTimer = setTimeout(() => {
    eventTimer = null
    eventTimerAt = 0
    void wakeEventSender()
  }, Math.max(0, at - Date.now()))
}
function wakeEventSender() {
  eventWakePending = true
  if (eventDrain) return eventDrain
  eventDrain = (async () => {
    try {
      let result
      do {
        eventWakePending = false
        result = await processEventBatch()
      } while (eventWakePending)
      if (result?.wakeAt) scheduleEventWake(result.wakeAt)
    } catch (e) {
      log('error', 'sender', 'events.tick_error', `Website event sender failed: ${e.message}`, { details: { error: { name: e.name, message: e.message } } })
      scheduleEventWake(Date.now() + RETRY_WHEN_BLOCKED_MS)
    } finally {
      eventDrain = null
      if (eventWakePending) void wakeEventSender()
    }
  })()
  return eventDrain
}

const eventChannel = supabase
  .channel('website-event-sender')
  .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'business_events' }, () => { void wakeEventSender() })
  .subscribe((status, error) => {
    if (status === 'SUBSCRIBED') {
      void wakeEventSender()
      log('info', 'sender', 'events.realtime_connected', 'Website event sender listening for new events')
    } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
      log('error', 'sender', 'events.realtime_disconnected', `Website event notifications unavailable: ${status}`, { details: { error: error?.message ?? null } })
    }
  })

// Messages API callbacks (webhook_deliveries, see webhookDispatcher.js): realtime INSERT + one timer for the next retry.
let hookDrain
let hookWakePending = false
let hookTimer = null
let hookTimerAt = 0
function scheduleHookWake(at) {
  if (!Number.isFinite(at)) return
  if (hookTimer && at >= hookTimerAt) return
  clearTimeout(hookTimer)
  hookTimerAt = at
  hookTimer = setTimeout(() => {
    hookTimer = null
    hookTimerAt = 0
    void wakeWebhooks()
  }, Math.max(0, at - Date.now()))
}
function wakeWebhooks() {
  hookWakePending = true
  if (hookDrain) return hookDrain
  hookDrain = (async () => {
    try {
      let result
      do {
        hookWakePending = false
        result = await processWebhookBatch()
      } while (hookWakePending)
      if (result?.wakeAt) scheduleHookWake(result.wakeAt)
    } catch (e) {
      log('error', 'sender', 'webhooks.tick_error', `Webhook dispatcher failed: ${e.message}`, { details: { error: { name: e.name, message: e.message } } })
      scheduleHookWake(Date.now() + RETRY_WHEN_BLOCKED_MS)
    } finally {
      hookDrain = null
      if (hookWakePending) void wakeWebhooks()
    }
  })()
  return hookDrain
}

const hookChannel = supabase
  .channel('webhook-dispatcher')
  .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'webhook_deliveries' }, () => { void wakeWebhooks() })
  .subscribe((status, error) => {
    if (status === 'SUBSCRIBED') {
      void wakeWebhooks()
      log('info', 'sender', 'webhooks.realtime_connected', 'Webhook dispatcher listening for new callbacks')
    } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
      log('error', 'sender', 'webhooks.realtime_disconnected', `Webhook notifications unavailable: ${status}`, { details: { error: error?.message ?? null } })
    }
  })

log('info', 'sender', 'sender.started', 'Follow-up sender listening for queue and eligibility changes')

// Outbox inserts wake the Chat AI sender. A drain on (re)connection recovers rows
// queued while this process was offline, without polling Supabase while idle.
let chatAiDrain
let chatAiWakePending = false
function wakeChatAiSender() {
  if (chatAiRetryTimer) {
    clearTimeout(chatAiRetryTimer)
    chatAiRetryTimer = null
  }
  chatAiWakePending = true
  if (chatAiDrain) return chatAiDrain
  chatAiDrain = (async () => {
    try {
      let result
      do {
        chatAiWakePending = false
        result = await processChatAiOutbox()
      } while (chatAiWakePending || result.sent + result.failed >= 30)
    } catch (e) {
      log('error', 'sender', 'chat_ai.tick_error', `Chat AI sender failed: ${e.message}`, { details: { error: { name: e.name, message: e.message } } })
      if (!chatAiRetryTimer) {
        chatAiRetryTimer = setTimeout(() => {
          chatAiRetryTimer = null
          void wakeChatAiSender()
        }, CHAT_AI_RETRY_MS)
      }
    } finally {
      chatAiDrain = null
      if (chatAiWakePending) void wakeChatAiSender()
    }
  })()
  return chatAiDrain
}

const chatAiChannel = supabase
  .channel('chat-ai-outbox-sender')
  .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'chat_ai_outbox' }, wakeChatAiSender)
  .subscribe((status, error) => {
    if (status === 'SUBSCRIBED') {
      void wakeChatAiSender()
      log('info', 'sender', 'chat_ai.realtime_connected', 'Chat AI sender listening for queued messages')
    } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
      log('error', 'sender', 'chat_ai.realtime_disconnected', `Chat AI outbox notifications unavailable: ${status}`, { details: { error: error?.message ?? null } })
    }
  })

const senderChannel = supabase
  .channel('follow-up-sender-events')
  .on('postgres_changes', { event: '*', schema: 'public', table: 'follow_up_queue' }, () => wakeSenderFromEvent('queue', SENDER_QUEUE_GAP_MS))
  .on('postgres_changes', { event: '*', schema: 'public', table: 'whatsapp_sessions' }, () => { invalidateSessionsCache(); wakeSenderFromEvent('sessions', SENDER_OTHER_GAP_MS) })
  .on('postgres_changes', { event: '*', schema: 'public', table: 'campaigns' }, () => wakeSenderFromEvent('campaigns', SENDER_OTHER_GAP_MS))
  .on('postgres_changes', { event: '*', schema: 'public', table: 'businesses' }, (payload) => {
    // A settings change (cap, hours, switches) is seen at once, not after the 30 s settings cache.
    const id = payload?.new?.business_id ?? payload?.old?.business_id
    invalidate(supabase, id ? `biz:${id}` : 'biz:')
    wakeSenderFromEvent('businesses', SENDER_OTHER_GAP_MS)
  })
  .on('postgres_changes', { event: '*', schema: 'public', table: 'contacts' }, () => { void onContactEvent() })
  .subscribe((status, error) => {
    if (status === 'SUBSCRIBED') {
      void (async () => {
        try {
          await recoverStaleClaims()
          await wakeSender()
        } catch (e) {
          log('error', 'sender', 'sender.startup_recovery_failed', `Could not recover sender work: ${e.message}`, { details: { error: { name: e.name, message: e.message } } })
          scheduleSenderWake(Date.now() + RETRY_WHEN_BLOCKED_MS)
        }
      })()
      log('info', 'sender', 'sender.realtime_connected', 'Follow-up sender listening for database changes')
    } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
      log('error', 'sender', 'sender.realtime_disconnected', `Follow-up sender notifications unavailable: ${status}`, { details: { error: error?.message ?? null } })
    }
  })
