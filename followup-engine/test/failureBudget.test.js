// Every failure path has a fixed budget: how many OpenAI calls, sends and owner alerts one fault can cause.
import test from 'node:test'
import assert from 'node:assert/strict'

process.env.SUPABASE_URL ??= 'http://localhost'
process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'test'
const gate = await import('../src/lib/openAiGate.js')
const { decideAiRetry, aiTriesSoFar, MAX_AI_TRIES } = await import('../src/lib/aiRetry.js')
const { noteChatAiDeliveryFailure, resetChatAiAlerts } = await import('../src/sender-baileys/chatAiAlerts.js')

test('a follow-up gets at most 3 paid AI tries, spaced 10 then 30 minutes, then is skipped', () => {
  let reason = null
  const seen = []
  for (let i = 0; i < 10; i++) {
    const d = decideAiRetry(reason, { paused: false })
    seen.push(d.action)
    if (d.action === 'give_up') break
    reason = d.reason
  }
  assert.deepEqual(seen, ['retry', 'retry', 'give_up'])
  assert.equal(MAX_AI_TRIES, 3)
  assert.equal(aiTriesSoFar('ai_unavailable'), 1, 'rows stalled by the old code count as one try')
  assert.equal(decideAiRetry(null, { paused: false }).retryInMs, 10 * 60_000)
  assert.equal(decideAiRetry('ai_unavailable#1', { paused: false }).retryInMs, 30 * 60_000)
})

test('during an OpenAI outage a follow-up waits without using up a try', () => {
  const d = decideAiRetry('ai_unavailable#2', { paused: true })
  assert.equal(d.action, 'pause')
  assert.equal(d.reason, 'ai_paused')
  assert.equal(aiTriesSoFar('ai_paused'), 0)
})

test('outage breaker: 5 failures in a row stop every OpenAI call; one probe per pause; a success clears it', () => {
  gate.noteOpenAISuccess()
  for (let i = 0; i < 4; i++) gate.noteOpenAITransientFailure()
  assert.equal(gate.isOpenAIPaused(), false)
  gate.noteOpenAITransientFailure()
  assert.equal(gate.isOpenAIPaused(), true)
  assert.ok(gate.openAIPausedForMs() > 50_000 && gate.openAIPausedForMs() <= 60_000)
  // calls already in flight when it tripped do not stretch the pause
  for (let i = 0; i < 50; i++) gate.noteOpenAITransientFailure()
  assert.ok(gate.openAIPausedForMs() <= 60_000)
  gate.noteOpenAISuccess()
  assert.equal(gate.isOpenAIPaused(), false)
})

function fakeDb({ connected = true } = {}) {
  return {
    from(table) {
      const api = {
        select: () => api, eq: () => api, limit: () => api,
        maybeSingle: () => Promise.resolve({ data: { name: 'Shop', owner_phone: '254700000001' } }),
        then: (resolve) => resolve({ data: table === 'whatsapp_sessions' && connected ? [{ id: 1 }] : [] }),
      }
      return api
    },
  }
}

test('owner alerts: 1,000 failed replies on one number -> one message to the owner per 6 hours', async () => {
  resetChatAiAlerts()
  const sent = []
  let now = Date.UTC(2026, 10, 30, 9)
  const deps = { supabase: fakeDb(), sendPlatformMessage: async (to, text) => { sent.push({ to, text }); return { ok: true } }, now: () => now }
  const item = { id: 'x', business_id: 'b1', account_id: 'a1' }
  // the first failure opens the incident; the digest fires (immediately here) and counts what came before it
  await noteChatAiDeliveryFailure(item, '503: Service Unavailable', { ...deps, immediate: true })
  for (let i = 0; i < 999; i++) { now += 1000; noteChatAiDeliveryFailure(item, '503: Service Unavailable', deps) }
  assert.equal(sent.length, 1)
  now += 6 * 60 * 60_000 + 1
  await noteChatAiDeliveryFailure(item, '503: Service Unavailable', { ...deps, immediate: true })
  assert.equal(sent.length, 2, 'a new incident after the quiet period')
  // another number of the same business has its own incident
  await noteChatAiDeliveryFailure({ ...item, account_id: 'a2' }, '503', { ...deps, immediate: true })
  assert.equal(sent.length, 3)
})

test('owner alerts: a disconnected number gets no extra message (the disconnect notice already told them)', async () => {
  resetChatAiAlerts()
  const sent = []
  const r = await noteChatAiDeliveryFailure({ id: 'x', business_id: 'b1', account_id: 'a1' }, 'whatsapp_not_connected',
    { supabase: fakeDb({ connected: false }), sendPlatformMessage: async (...a) => { sent.push(a); return { ok: true } }, immediate: true })
  assert.equal(sent.length, 0)
  assert.equal(r.why, 'disconnected_notice_covers_it')
})
