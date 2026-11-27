// Sends what the chat AI (the sasa-brain edge function) put in chat_ai_outbox.
//
// It shares the Evolution connection, the session lookup, the phone/LID target rules and sendContentViaEvolution
// with follow-ups, but it is a separate lane:
//   - its own pacing (a few seconds between messages, not the 20-65 seconds campaigns use)
//   - its own counter (rows of chat_ai_outbox): nothing here touches follow_up_queue, the follow-up daily limit,
//     the new-number warm-up or the follow-up antiban timers, so the two can never count or hold each other back
//   - a hard hourly ceiling per WhatsApp number (account; per business for rows without one)
//   - rows of an account go out on the account's instance (accounts.instance_name), only while it is connected and
//     allowed to operate (account_can_operate); rows without an account use the business's connected session
// Each message is claimed before it is sent. The AI writes it once (OpenAI is never asked again because WhatsApp
// failed); only the SEND is retried, and only when the message cannot have reached the customer (Evolution answered
// 5xx, or the connection was not there): up to SEND_TRIES in all, a few seconds apart, inside the brain's wait.
// A timeout is never retried (it may have gone out, and a double message is worse), nor is a WhatsApp rate limit
// (retrying that is how numbers get banned). When a number keeps failing, its lane stops knocking for LANE_PAUSE_MS,
// and the owner gets one alert per incident (chatAiAlerts.js), not one per message.
//
// How a pass works: the queued messages are grouped by business, and each business is its own lane. Lanes run side by
// side, so one business sleeping between messages never holds up another. Inside a lane the messages go out in the order
// they were queued, with a gap between them: a short one when the next message is in the same chat as the last (product
// photos, then the written reply), the longer one when it is for a different customer.

import { supabase as defaultSupabase } from '../supabaseClient.js'
import { getContact } from '../lib/db.js'
import { accountSendState } from '../lib/accounts.js'
import { resolveSendTarget } from '../lib/sendTarget.js'
import { sendContentViaEvolution } from './evolutionSender.js'
import { log } from '../lib/log.js'
import { classifyFailure } from '../lib/sendFailures.js'
import { noteChatAiDeliveryFailure } from './chatAiAlerts.js'
import {
  CHAT_AI_MIN_GAP_MS, CHAT_AI_GAP_JITTER_MS, CHAT_AI_SAME_CHAT_GAP_MS, CHAT_AI_SAME_CHAT_JITTER_MS,
  CHAT_AI_HOURLY_CEILING, CHAT_AI_STALE_CLAIM_MS, CHAT_AI_STALE_SWEEP_MS,
} from '../config.js'

const BATCH = 30
const HOUR_MS = 60 * 60_000
export const SEND_TRIES = 5
const SEND_RETRY_GAPS_MS = [2000, 4000, 8000, 15000]
const RETRYABLE = new Set(['server_error', 'instance_down'])
const LANE_PAUSE_MS = 60_000
// Failures about the number or the connection, not about one message: they pause the lane and open an owner incident.
const CONNECTION_TROUBLE = new Set(['instance_down', 'server_error', 'auth_error', 'rate_limited', 'timeout'])
const lanePausedUntil = new Map()   // lane key -> ms; set when a number's sends keep failing

const lastSent = new Map()        // lane key -> { at: ms, conversationId }
const hourCache = new Map()       // lane key -> { count, at }
const activeLanes = new Set()     // lane keys whose lane is running right now
// One lane per WhatsApp number: the account, or the business for rows without an account.
const laneOf = (item) => item.account_id ? `acct:${item.account_id}` : String(item.business_id)
let lastSweepAt = 0

// How long "typing..." shows before a message appears: longer text, longer typing. Short on purpose, because a customer who
// just wrote in should see an answer within a few seconds. Capped at 2 seconds.
export function typingDelayMs(text, rand = Math.random) {
  const length = Math.min(String(text ?? '').length, 120)
  return Math.min(2000, Math.round(400 + length * 10 + rand() * 300))
}

export function messageKind(item) {
  return item.kind === 'image' && item.media?.url ? 'image' : 'text'
}

async function sentInLastHour(s, item, now) {
  const key = laneOf(item)
  const hit = hourCache.get(key)
  if (hit && now - hit.at < 15_000) return hit.count
  let query = s.from('chat_ai_outbox')
    .select('id', { count: 'exact', head: true })
  query = item.account_id ? query.eq('account_id', item.account_id) : query.eq('business_id', item.business_id)
  const { count, error } = await query.eq('status', 'sent')
    .gte('sent_at', new Date(now - HOUR_MS).toISOString())
  if (error) throw error
  hourCache.set(key, { count: count ?? 0, at: now })
  return count ?? 0
}

export function resetChatAiLaneState() {
  lastSent.clear()
  hourCache.clear()
  lanePausedUntil.clear()
  activeLanes.clear()
  lastSweepAt = 0
}

export async function processChatAiOutbox(deps = {}) {
  const s = deps.supabase ?? defaultSupabase
  const send = deps.send ?? sendContentViaEvolution
  const loadContact = deps.getContact ?? getContact
  const clock = deps.now ?? Date.now
  const rand = deps.rand ?? Math.random
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const result = { sent: 0, failed: 0, sendCalls: 0 }
  const alert = deps.alert ?? noteChatAiDeliveryFailure

  // A message stuck in "sending" (the process died mid-send) is failed, not re-sent: we cannot know whether the
  // customer got it, and the AI has stopped waiting. The sweep runs only on startup/reconnect or an outbox insert.
  if (clock() - lastSweepAt >= CHAT_AI_STALE_SWEEP_MS) {
    lastSweepAt = clock()
    const { error: sweepError } = await s.from('chat_ai_outbox')
      .update({ status: 'failed', error: 'stale_sending_claim' })
      .eq('status', 'sending')
      .lte('claimed_at', new Date(clock() - CHAT_AI_STALE_CLAIM_MS).toISOString())
    if (sweepError) throw sweepError
  }

  const { data: queued, error } = await s.from('chat_ai_outbox')
    .select('*').eq('status', 'queued')
    .order('created_at', { ascending: true }).order('seq', { ascending: true }).limit(BATCH)
  if (error) {
    log('error', 'sender', 'chat_ai.fetch_failed', `Could not read the chat AI outbox: ${error.message}`, { details: { error: error.message } })
    throw error
  }

  const fail = async (item, reason, extra = {}) => {
    await s.from('chat_ai_outbox').update({ status: 'failed', error: reason, attempts: extra.tries ?? (item.attempts ?? 0) + 1 }).eq('id', item.id).in('status', ['queued', 'sending'])
    result.failed++
    // Only delivery trouble the owner should hear about (connection, WhatsApp limits) opens an incident.
    if (extra.alert) { try { alert(item, reason) } catch { /* an alert must never break the lane */ } }
    log('warn', 'sender', 'chat_ai.send_failed', `Chat AI message not sent: ${reason}`, { business_id: item.business_id, contact_id: item.contact_id, entity_id: item.id, details: { reason, ...extra } })
  }

  async function runLane(items) {
    for (const item of items) {
      try {
        // Pacing for this business's chat AI lane.
        const last = lastSent.get(laneOf(item))
        if (last) {
          const sameChat = last.conversationId === item.conversation_id
          const gap = sameChat
            ? CHAT_AI_SAME_CHAT_GAP_MS + Math.floor(rand() * CHAT_AI_SAME_CHAT_JITTER_MS)
            : CHAT_AI_MIN_GAP_MS + Math.floor(rand() * CHAT_AI_GAP_JITTER_MS)
          const wait = gap - (clock() - last.at)
          if (wait > 0) await sleep(wait)
        }
        const now = clock()

        // This number just failed several sends in a row: fail fast instead of knocking on it again for every reply.
        if ((lanePausedUntil.get(laneOf(item)) ?? 0) > now) { await fail(item, 'whatsapp_unavailable'); continue }

        if ((await sentInLastHour(s, item, now)) >= CHAT_AI_HOURLY_CEILING) {
          await fail(item, 'chat_ai_hourly_limit', { alert: true })
          continue
        }

        const contact = await loadContact(s, item.contact_id)
        if (!contact || String(contact.business_id) !== String(item.business_id)) { await fail(item, 'contact_not_found'); continue }
        if (contact.do_not_contact === true) { await fail(item, 'do_not_contact'); continue }
        const target = resolveSendTarget(contact, contact.country_code)
        if (!target) { await fail(item, 'no_send_target'); continue }

        let instance = null
        if (item.account_id) {
          const route = await accountSendState(s, item.account_id)
          if (!route.ok) { await fail(item, route.reason === 'account_suspended' ? 'account_suspended' : 'whatsapp_not_connected', { alert: route.reason !== 'account_suspended' }); continue }
          instance = route.instance
        } else {
          const { data: sessions } = await s.from('whatsapp_sessions')
            .select('instance_name').eq('business_id', item.business_id).eq('status', 'connected')
            .order('updated_at', { ascending: false }).limit(1)
          instance = sessions?.[0]?.instance_name
        }
        if (!instance) { await fail(item, 'whatsapp_not_connected', { alert: true }); continue }

        const { data: claimed } = await s.from('chat_ai_outbox')
          .update({ status: 'sending', claimed_at: new Date(clock()).toISOString() })
          .eq('id', item.id).eq('status', 'queued').select('id').maybeSingle()
        if (!claimed) continue   // the brain cancelled it (timed out) or another sender took it

        const kind = messageKind(item)
        const text = kind === 'image' ? (item.media?.caption ?? '') : (item.text ?? '')
        const content = kind === 'image'
          ? { text, media: { type: 'image', url: item.media.url, caption: text, mime_type: item.media.mime_type, file_name: item.media.file_name } }
          : { text }
        content.delay = typingDelayMs(text, rand)

        const startedAt = clock()
        let sent = null
        let tries = 0
        for (;;) {
          tries++
          result.sendCalls++
          sent = await send(instance, target.number, content, contact.country_code)
          if (sent?.ok || tries >= SEND_TRIES) break
          if (!RETRYABLE.has(classifyFailure(sent?.error))) break
          await sleep(SEND_RETRY_GAPS_MS[tries - 1] ?? 15000)
        }
        if (!sent?.ok) {
          const error = String(sent?.error ?? 'send_failed').slice(0, 300)
          const failureClass = classifyFailure(error)
          const connection = CONNECTION_TROUBLE.has(failureClass)
          if (connection) lanePausedUntil.set(laneOf(item), clock() + LANE_PAUSE_MS)
          await fail(item, error, { instance, tries: (item.attempts ?? 0) + tries, failureClass, alert: connection })
          continue
        }

        const sentAt = new Date(clock()).toISOString()
        lastSent.set(laneOf(item), { at: clock(), conversationId: item.conversation_id })
        const cached = hourCache.get(laneOf(item))
        if (cached) cached.count += 1

        // Both writes happen together: the brain is waiting on the first one, and the second does not depend on it.
        // The message is saved under its own agent_role so the owner-took-over check and the dashboards can tell it apart
        // from the owner's own messages and from follow-ups. The webhook echo of this message keeps that label.
        const markSent = s.from('chat_ai_outbox').update({ status: 'sent', sent_at: sentAt, whatsapp_message_id: sent.messageId ?? null, attempts: (item.attempts ?? 0) + tries }).eq('id', item.id)
        const saveMessage = sent.messageId
          ? (async () => {
              const { error: messageError } = await s.from('messages').upsert({
                business_id: item.business_id, ...(item.account_id ? { account_id: item.account_id } : {}), conversation_id: item.conversation_id, contact_id: item.contact_id,
                whatsapp_message_id: sent.messageId, direction: 'out', role: 'ai', agent_role: 'chat_ai',
                type: kind, content: kind === 'image' ? { text, type: 'image', url: item.media.url } : { text, type: 'text' },
                status: 'sent', created_at: sentAt,
              }, { onConflict: 'whatsapp_message_id', ignoreDuplicates: false })
              if (messageError) log('error', 'sender', 'chat_ai.message_save_failed', `Sent, but could not save the message: ${messageError.message}`, { business_id: item.business_id, entity_id: item.id, details: { error: messageError.message } })
            })()
          : null
        await Promise.all([markSent, saveMessage])

        result.sent++
        log('ok', 'sender', 'chat_ai.sent', `Chat AI ${kind} sent to ${target.label}`, {
          business_id: item.business_id, contact_id: item.contact_id, entity_id: item.id,
          duration_ms: clock() - startedAt, details: { instance, targetKind: target.kind, whatsappMessageId: sent.messageId ?? null },
        })
      } catch (e) {
        await fail(item, String(e.message ?? e).slice(0, 300)).catch(() => {})
      }
    }
  }

  // One lane per WhatsApp number, started side by side. A lane still running from an earlier pass is left alone:
  // its waiting messages are picked up by the next pass once the lane is done.
  const lanes = new Map()
  for (const item of queued ?? []) {
    const key = laneOf(item)
    if (!lanes.has(key)) lanes.set(key, [])
    lanes.get(key).push(item)
  }
  const runs = []
  for (const [key, items] of lanes) {
    if (activeLanes.has(key)) continue
    activeLanes.add(key)
    runs.push(
      runLane(items)
        .catch((e) => log('error', 'sender', 'chat_ai.lane_error', `Chat AI lane failed: ${e.message}`, { business_id: items[0]?.business_id ?? null, details: { lane: key, error: e.message } }))
        .finally(() => activeLanes.delete(key)),
    )
  }
  await Promise.all(runs)
  return result
}
