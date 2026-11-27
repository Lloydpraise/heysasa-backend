// Chat burst: many customers write at once. Runs the REAL webhook intake (processLiveMessage) against the local
// database through the PostgREST emulator and counts what one incoming message costs in Supabase requests,
// egress and time, and how many times the chat AI (sasa-brain) would be woken.
//
//   SIM_SUPABASE_URL=http://127.0.0.1:54341 PGURL=.../sim2 node chat-burst-load.js --businesses 20 --customers 50 --messages 3
import { print, logCounts, logSamples } from './lib/env.js'
import { db, resetData } from './lib/seed.js'
import fs from 'node:fs'

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i === -1 ? fallback : process.argv[i + 1] }
const N = Number(arg('businesses', 20))
const CUSTOMERS = Number(arg('customers', 50))
const MSGS = Number(arg('messages', 3))      // each customer sends this many messages back to back (a burst)
const LABEL = arg('label', `chat-burst-${N}x${CUSTOMERS}x${MSGS}`)
const GAP_MS = Number(arg('gap-ms', 1500))      // a customer's messages arrive this far apart
const BRAIN_MS = Number(arg('brain-ms', 6000))  // how long one brain turn takes (OpenAI + sending)
const brainByConv = new Map()

// The brain and the follow-up engine are not running: count the calls the intake makes to them instead.
const calls = { brain: 0, engine: 0, inflight: 0 }
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  const u = String(url)
  if (u.includes('/functions/v1/sasa-brain')) {
    const callNo = ++calls.brain
    calls.inflight++
    const body = JSON.parse(init.body)
    brainByConv.set(body.conversation_id, (brainByConv.get(body.conversation_id) ?? 0) + 1)
    await new Promise(r => setTimeout(r, BRAIN_MS))
    // what the real brain leaves behind: one AI reply in the chat
    await db.query(`insert into messages (business_id, conversation_id, contact_id, whatsapp_message_id, direction, role, agent_role, type, content, status)
      values ($1, $2, $3, $4, 'out', 'ai', 'chat_ai', 'text', '{"text":"Yes we have it"}', 'sent')`, [body.business_id, body.conversation_id, body.contact_id, `AI${callNo}`])
    calls.inflight--
    return new Response(JSON.stringify({ status: 'replied' }), { status: 200 })
  }
  if (u.includes('/admin/engine/')) { calls.engine++; return new Response('{}', { status: 200 }) }
  return realFetch(url, init)
}

await resetData()
await realFetch(`${process.env.SUPABASE_URL}/__reset`)
for (let i = 1; i <= N; i++) {
  await db.query(`insert into businesses (business_id, name, chat_ai_enabled, chat_ai_daily_cap, subscription_active) values ($1, $2, true, 100000, true)`, [`sim_chat_${i}`, `Chat test ${i}`])
  await db.query(`insert into business_balances (business_id, balance_usd) values ($1, 1000) on conflict do nothing`, [`sim_chat_${i}`])
}
const { processLiveMessage } = await import('../src/services/webhookHandler.js')
const before = await (await realFetch(`${process.env.SUPABASE_URL}/__stats`)).json()
const t0 = Date.now()
let failed = 0
const latencies = []
// Every customer of every business writes at about the same time, each sending MSGS messages GAP_MS apart.
await Promise.all(Array.from({ length: N * CUSTOMERS }, async (_, k) => {
  const b = Math.floor(k / CUSTOMERS), c = k % CUSTOMERS
  const businessId = `sim_chat_${b + 1}`
  const jid = `2547${String(b + 1).padStart(2, '0')}${String(c).padStart(6, '0')}@s.whatsapp.net`
  await new Promise(r => setTimeout(r, Math.random() * 2000))
  for (let m = 0; m < MSGS; m++) {
    const msg = { key: { id: `B${b}C${c}M${m}`, remoteJid: jid, fromMe: false }, pushName: `Customer ${c}`,
      messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: m === 0 ? 'Hi, do you have the lash kit?' : 'How much is it?' } }
    const s = Date.now()
    try { await processLiveMessage({ ...msg }, businessId, null) } catch (e) { failed++; if (failed < 5) print('failed:', e.message) }
    latencies.push(Date.now() - s)
    if (m < MSGS - 1) await new Promise(r => setTimeout(r, GAP_MS))
  }
}))
const wall = Date.now() - t0
// fire-and-forget chat AI work settles (brain turns, extra runs)
let quiet = 0
for (let i = 0; i < 300 && quiet < 3; i++) { await new Promise(r => setTimeout(r, 1000)); quiet = calls.inflight === 0 ? quiet + 1 : 0 }
const after = await (await realFetch(`${process.env.SUPABASE_URL}/__stats`)).json()
const total = N * CUSTOMERS * MSGS
const { rows: [landed] } = await db.query(`select (select count(*) from contacts) contacts, (select count(*) from conversations) convs, (select count(*) from messages) msgs`)
const pct = (p) => { const s = [...latencies].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))] }
const report = {
  label: LABEL, businesses: N, customersEach: CUSTOMERS, messagesEach: MSGS, totalMessages: total, failed,
  wallSeconds: Math.round(wall / 100) / 10, messagesPerSecond: Math.round(total / (wall / 1000)),
  perMessageMs: { p50: pct(0.5), p95: pct(0.95), max: pct(1) },
  requests: after.requests - before.requests, requestsPerMessage: Math.round((after.requests - before.requests) / total * 10) / 10,
  egressKBPerMessage: after.egressBytes != null ? Math.round((after.egressBytes - before.egressBytes) / total / 100) / 10 : null,
  landed: Object.fromEntries(Object.entries(landed).map(([k, v]) => [k, Number(v)])),
  brainCalls: calls.brain, engineNotifications: calls.engine,
  brainCallsPerChat: Object.entries([...brainByConv.values()].reduce((m, n) => (m[n] = (m[n] ?? 0) + 1, m), {})).map(([calls, chats]) => `${chats} chats x ${calls} call(s)`),
  chatsNeverAnswered: N * CUSTOMERS - brainByConv.size,
  turns: Object.fromEntries((await db.query(`select coalesce(skip_reason, status) r, count(*) n from chat_ai_turns group by 1`).catch(() => ({ rows: [] }))).rows.map(r => [r.r, Number(r.n)])),
  restErrors: after.errors, topRequests: Object.fromEntries(Object.entries(after.byKey).sort((a, b) => b[1] - a[1]).slice(0, 12)),
  logErrors: Object.fromEntries(Object.entries(logCounts).filter(([k]) => /^(error|warn)/.test(k))), errorSamples: [...new Set(logSamples)].slice(0, 10),
}
print(JSON.stringify(report, null, 2))
fs.mkdirSync(new URL('./results/', import.meta.url), { recursive: true })
fs.writeFileSync(new URL(`./results/${LABEL}.json`, import.meta.url), JSON.stringify(report, null, 2))
await db.end()
process.exit(0)
