// Tells a business owner, ONCE per incident, that the chat AI could not deliver replies on their number.
//
// At scale the same fault (a number dropping, Evolution down) fails many replies at once, so one alert per failed
// reply would spam the owner from our platform number (and get THAT number banned). Instead the first failure on a
// number opens an incident: failures are counted for DIGEST_MS, then one message goes out with the count. After that
// the number is quiet for QUIET_MS no matter how many more replies fail. If the number is simply disconnected, the
// disconnect notice (src/services/disconnectNotice.js) already tells the owner, so this stays silent.
import { supabase as defaultSupabase } from '../supabaseClient.js'
import { sendPlatformMessage } from './evolutionSender.js'
import { log } from '../lib/log.js'

const DIGEST_MS = 3 * 60_000
const QUIET_MS = 6 * 60 * 60_000
const incidents = new Map()   // lane -> { count, firstReason, openedAt, timer, alertedAt }

// Failures the owner can do nothing about, or that are not delivery problems: never alerted.
const NOT_ALERTED = new Set(['do_not_contact', 'contact_not_found', 'no_send_target', 'not_on_whatsapp', 'invalid_number'])

export function resetChatAiAlerts() {
  for (const i of incidents.values()) if (i.timer) clearTimeout(i.timer)
  incidents.clear()
}

export function noteChatAiDeliveryFailure(item, reason, deps = {}) {
  if (NOT_ALERTED.has(reason)) return { alerted: false, why: 'not_alerted_reason' }
  const now = (deps.now ?? Date.now)()
  const lane = item.account_id ? `acct:${item.account_id}` : `biz:${item.business_id}`
  const incident = incidents.get(lane)
  if (incident?.alertedAt && now - incident.alertedAt < QUIET_MS) { incident.suppressed = (incident.suppressed ?? 0) + 1; return { alerted: false, why: 'quiet_period' } }
  if (incident?.timer) { incident.count += 1; return { alerted: false, why: 'digesting' } }
  const fresh = { count: 1, firstReason: reason, openedAt: now, timer: null, alertedAt: null }
  incidents.set(lane, fresh)
  const fire = () => sendDigest(lane, item, fresh, deps).catch((e) => log('warn', 'sender', 'chat_ai.alert_error', e.message, { business_id: item.business_id }))
  if (deps.immediate) return fire()
  fresh.timer = setTimeout(fire, DIGEST_MS)
  if (typeof fresh.timer.unref === 'function') fresh.timer.unref()
  return { alerted: false, why: 'incident_opened' }
}

async function sendDigest(lane, item, incident, deps) {
  const s = deps.supabase ?? defaultSupabase
  const send = deps.sendPlatformMessage ?? sendPlatformMessage
  incident.timer = null
  incident.alertedAt = (deps.now ?? Date.now)()

  // Disconnected? The disconnect notice covers it: one message, not two.
  const { data: business } = await s.from('businesses').select('name, owner_phone, phone, business_type').eq('business_id', item.business_id).maybeSingle()
  const { data: live } = await s.from('whatsapp_sessions').select('id').eq('business_id', item.business_id).eq('status', 'connected').limit(1)
  const n = incident.count
  // Lloyd hears about it through the normal error alerts (rate limited per event in src/services/alerts.js).
  log('error', 'sender', 'chat_ai.delivery_incident', `Chat AI could not deliver ${n} repl${n === 1 ? 'y' : 'ies'} for ${business?.name ?? item.business_id}: ${incident.firstReason}`, {
    business_id: item.business_id, details: { lane, count: n, reason: incident.firstReason, connected: Boolean(live?.length) },
  })
  if (!live?.length) return { alerted: false, why: 'disconnected_notice_covers_it' }
  if (!business || business.business_type === 'heysasa') return { alerted: false, why: 'no_business' }
  const to = business.owner_phone || business.phone
  if (!to) return { alerted: false, why: 'no_owner_phone' }
  const text = `Hi, HeySasa could not send ${n} AI repl${n === 1 ? 'y' : 'ies'} to your customers on WhatsApp just now (${incident.firstReason}). ` +
    `Those customers are still waiting: please open HeySasa Chats and answer them yourself. We will not message you about this again for 6 hours.`
  const result = await send(to, text)
  return { alerted: Boolean(result?.ok), why: result?.ok ? 'sent' : (result?.error ?? 'send_failed') }
}
