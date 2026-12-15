import { EVOLUTION_URL, EVOLUTION_KEY } from '../config.js'
import { log } from './log.js'

// whatsapp_sessions is the source of truth for "is this number connected", kept live by Evolution's
// connection.update webhook. The one weakness is a LOST webhook (a restart or a slow moment while a
// close arrives): the row then says 'connected' for a number that is gone, and every queued message
// knocks on a dead connection. The connection reconciler that used to catch this is switched off.
//
// This is the narrow replacement. It is NOT a ping before every send. It runs only after a real send
// failed with a connection-type error, asks Evolution once (at most once every 2 minutes per number)
// and only when Evolution itself says the number is not open does it mark the row 'pending', so the
// sender and scheduler stop using it. When Evolution later reports 'open', the row is put back.
const CHECK_EVERY_MS = 2 * 60_000
const lastCheck = new Map()       // instance -> { at, state }
const demoted = new Map()         // instance -> business_id (rows this process marked 'pending')

export async function readInstanceState(instanceName) {
  try {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 8_000)
    const res = await fetch(`${EVOLUTION_URL}/instance/connectionState/${encodeURIComponent(instanceName)}`, {
      headers: { apikey: EVOLUTION_KEY },
      signal: controller.signal
    })
    clearTimeout(timeout)
    if (res.status === 404) return 'missing'
    if (!res.ok) return 'unknown'
    const body = await res.json().catch(() => null)
    const state = String(body?.instance?.state ?? body?.state ?? '').toLowerCase()
    if (state === 'open' || state === 'connecting' || state === 'close') return state
    if (state === 'closed') return 'close'
    return 'unknown'
  } catch {
    return 'unknown'
  }
}

// After a connection-type send failure: if Evolution says the number is not open, stop using the session row.
// Returns the state it found ('open' | 'connecting' | 'close' | 'missing' | 'unknown' | 'skipped').
export async function confirmInstanceAfterFailure(supabase, { instanceName, businessId }) {
  const prev = lastCheck.get(instanceName)
  if (prev && Date.now() - prev.at < CHECK_EVERY_MS) return 'skipped'
  const state = await readInstanceState(instanceName)
  lastCheck.set(instanceName, { at: Date.now(), state })
  if (state === 'close' || state === 'missing' || state === 'connecting') {
    const { data, error } = await supabase.from('whatsapp_sessions')
      .update({ status: 'pending', updated_at: new Date().toISOString() })
      .eq('business_id', businessId).eq('instance_name', instanceName).eq('status', 'connected')
      .select('id')
    if (!error && data?.length) {
      demoted.set(instanceName, businessId)
      log('warn', 'sender', 'sender.session_demoted',
        `Evolution says ${instanceName} is ${state}; marked the session pending so nothing is sent until it reconnects`,
        { business_id: businessId, details: { instance: instanceName, evolutionState: state } })
    }
  }
  return state
}

// Puts back any session this process demoted once Evolution reports it open again (covers a lost "open" webhook).
export async function healDemotedSessions(supabase) {
  for (const [instanceName, businessId] of [...demoted]) {
    const prev = lastCheck.get(instanceName)
    if (prev && Date.now() - prev.at < 60_000) continue
    const state = await readInstanceState(instanceName)
    lastCheck.set(instanceName, { at: Date.now(), state })
    if (state !== 'open') continue
    const { error } = await supabase.from('whatsapp_sessions')
      .update({ status: 'connected', updated_at: new Date().toISOString() })
      .eq('business_id', businessId).eq('instance_name', instanceName).eq('status', 'pending')
    demoted.delete(instanceName)
    if (!error) log('info', 'sender', 'sender.session_restored', `${instanceName} is open again; session restored`, { business_id: businessId, details: { instance: instanceName } })
  }
}

// Sweep for rows that say 'connected' while the number is really gone, without waiting for a send to fail.
// This is what bit us after the December 2026 server move: Evolution was rebuilt empty, but whatsapp_sessions
// (and through its trigger, accounts) still said 'connected', so the app showed live numbers that could not send.
// Cheap: one connectionState call per connected number every RECONCILE_EVERY_MS. Careful, because the server's own
// internet has dropped before and a blip must never disconnect numbers:
//   - 'unknown' (Evolution unreachable, slow, wrong key) never changes anything.
//   - 'missing' or 'close' only makes the number a suspect. It is asked again RECHECK_AFTER_MS (1 minute) later, once,
//     and only if it is still 'missing'/'close' then is the row marked disconnected. Any other answer clears it.
// The row goes to 'disconnected', which the whatsapp_sessions_sync_account trigger carries to accounts.status,
// and the owner reconnects with a QR as usual. Returns the number of rows changed.
const RECONCILE_EVERY_MS = 10 * 60_000
const RECHECK_AFTER_MS = 60_000
let lastReconcileAt = 0
const suspects = new Map()     // instance -> { id, business_id, since }

const looksGone = (state) => state === 'missing' || state === 'close'

async function markDisconnected(supabase, row, state, now) {
  const { data: updated, error } = await supabase.from('whatsapp_sessions')
    .update({ status: 'disconnected', updated_at: new Date(now).toISOString() })
    .eq('id', row.id).eq('status', 'connected').select('id')
  if (error || !updated?.length) return false
  demoted.delete(row.instance_name)
  log('warn', 'connection', 'connection.session_reconciled',
    `Evolution says ${row.instance_name} is ${state === 'missing' ? 'gone' : 'closed'} (checked twice, 1 minute apart); marked it disconnected so the owner reconnects`,
    { business_id: row.business_id, details: { instance: row.instance_name, evolutionState: state } })
  return true
}

export async function reconcileConnectedSessions(supabase, { now = Date.now(), readState = readInstanceState } = {}) {
  let changed = 0

  // 1. Second look at suspects whose minute is up.
  for (const [instance, s] of [...suspects]) {
    if (now - s.since < RECHECK_AFTER_MS) continue
    suspects.delete(instance)
    const state = await readState(instance)
    lastCheck.set(instance, { at: now, state })
    if (looksGone(state) && await markDisconnected(supabase, { id: s.id, business_id: s.business_id, instance_name: instance }, state, now)) changed += 1
  }

  // 2. The 10-minute sweep: anything that looks gone becomes a suspect, nothing is changed yet.
  if (now - lastReconcileAt < RECONCILE_EVERY_MS) return changed
  lastReconcileAt = now
  const { data: rows, error } = await supabase.from('whatsapp_sessions')
    .select('id, business_id, instance_name').eq('status', 'connected').limit(1000)
  if (error || !rows?.length) return changed
  for (const row of rows) {
    if (!row.instance_name || suspects.has(row.instance_name)) continue
    const state = await readState(row.instance_name)
    lastCheck.set(row.instance_name, { at: now, state })
    if (looksGone(state)) suspects.set(row.instance_name, { id: row.id, business_id: row.business_id, since: now })
  }
  return changed
}

export function _resetInstanceHealthForTests() {
  lastCheck.clear(); demoted.clear(); suspects.clear(); lastReconcileAt = 0
}
