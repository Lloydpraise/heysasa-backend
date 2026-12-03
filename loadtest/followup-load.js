// Follow-up / campaign load test. Runs the REAL engine code (campaign scheduler, scheduler worker, Baileys sender)
// against the local Postgres + PostgREST emulator + mock WhatsApp, on a virtual clock, and reports what got through.
//
//   node followup-load.js --businesses 1 --contacts 5000 --days 30 --cap 100 --kind manual
//
// Needs: local Postgres with schema.sql, `node pgrest-emulator.js`, `node mock-evolution.js` running.
import { clock } from './lib/clock.js'
import { logCounts, logSamples, print } from './lib/env.js'
import { db, resetData, seedBusiness, seedCampaign } from './lib/seed.js'
import fs from 'node:fs'

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? fallback : process.argv[i + 1]
}
const BUSINESSES = Number(arg('businesses', 1))
const CONTACTS = Number(arg('contacts', 1000))
const DAYS = Number(arg('days', 14))
const CAP = Number(arg('cap', 100))
const KIND = arg('kind', 'manual')
const STEPS = Number(arg('steps', 2))
const ESTABLISHED = arg('established', 'yes') !== 'no'
// Production cadence: the scheduler re-checks due work every 1-15 min; list/campaign edits (which re-read the whole
// list) are rarer. Here: due work every 5 simulated minutes, a full list re-read every 60.
const DUE_EVERY_MIN = Number(arg('due-every', 5))
const SEED_EVERY_MIN = Number(arg('seed-every', 60))
const LABEL = arg('label', `${BUSINESSES}x${CONTACTS}-${KIND}`)
// --ai-rewrite yes: every message is written by the AI (OpenAI is faked, see below).
// --openai-down-hours H: the fake OpenAI answers 500 for the first H simulated hours, then works.
const AI_REWRITE = arg('ai-rewrite', 'no') === 'yes'
const OPENAI_DOWN_HOURS = Number(arg('openai-down-hours', 0))

const EMU = process.env.SUPABASE_URL
const EVO = process.env.EVOLUTION_URL
const getJson = async (url) => (await fetch(url)).json()

// Start the simulation on a Monday 08:00 Nairobi (05:00 UTC), when businesses are awake.
// --resume: carry on with the data already in the database (after a crash test killed the previous run).
const RESUME = arg('resume', 'no') === 'yes'
const start = Date.UTC(2026, 10, 30, 5, 0, 0)
clock.setTo(start)
if (RESUME) {
  const { rows: [r] } = await db.query(`select max(greatest(processed_at, claimed_at)) t from follow_up_queue`)
  // the crashed process's virtual clock is lost: carry on a little after its last recorded action
  if (r?.t) clock.setTo(new Date(r.t).getTime() + 60_000)
}

// Fake OpenAI: nothing leaves this machine. Counts every call the engine makes, by outcome.
const openai = { calls: 0, failed: 0, ok: 0, byHour: {} }
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  if (!String(url).includes('api.openai.com')) return realFetch(url, init)
  openai.calls++
  const hour = Math.floor((clock.now() - start) / 3_600_000)
  openai.byHour[hour] = (openai.byHour[hour] || 0) + 1
  if (clock.now() < start + OPENAI_DOWN_HOURS * 3_600_000) {
    openai.failed++
    return new Response(JSON.stringify({ error: { message: 'The server had an error', type: 'server_error' } }), { status: 500, headers: { 'content-type': 'application/json' } })
  }
  openai.ok++
  return new Response(JSON.stringify({ choices: [{ message: { content: 'Hi, just checking in about the lash kit you asked about. Still interested?' } }], usage: { prompt_tokens: 900, completion_tokens: 40 } }), { status: 200, headers: { 'content-type': 'application/json' } })
}

if (!RESUME) { await resetData(); await fetch(`${EVO}/__reset`) }
await fetch(`${EMU}/__reset`)
const businesses = []
for (let i = 1; i <= (RESUME ? 0 : BUSINESSES); i++) {
  const b = await seedBusiness(i, { contacts: CONTACTS, dailyCap: CAP, established: ESTABLISHED, now: start })
  b.campaignId = await seedCampaign(b, { kind: KIND, steps: STEPS })
  if (AI_REWRITE) await db.query(`update campaigns set ai_rewrite_enabled = true where id = $1`, [b.campaignId])
  businesses.push(b)
}
print(`[${LABEL}] seeded ${BUSINESSES} business(es) x ${CONTACTS} contacts, ${KIND} campaign, ${STEPS} steps, cap ${CAP}/day`)

const { supabase } = await import('../followup-engine/src/supabaseClient.js')
const { runCampaignScheduler } = await import('../followup-engine/src/scheduler/campaignScheduler.js')
const { runScheduler } = await import('../followup-engine/src/scheduler/scheduler.js')
const { processBaileysBatch, recoverStaleClaims } = await import('../followup-engine/src/sender-baileys/worker.js')

const timings = { campaignScheduler: [], scheduler: [], senderPass: [] }
const time = async (bucket, fn) => { const t = clock.realNow(); const r = await fn(); timings[bucket].push(clock.realNow() - t); return r }
const end = clock.now() + DAYS * 86_400_000
let nextSeedAt = clock.now()
let nextDueAt = clock.now()
let passes = 0
let lastReport = clock.now()
const daily = []

async function snapshot() {
  const { rows } = await db.query(`select
      (select count(*) from campaign_enrollments) enrolled,
      (select count(*) from campaign_enrollments where status = 'completed') completed,
      (select count(*) from campaign_enrollments where status = 'exited') exited,
      (select count(*) from follow_up_queue where status = 'sent' and campaign_id is not null) sent,
      (select count(*) from follow_up_queue where status = 'ready_to_send') ready,
      (select count(*) from follow_up_queue where status = 'pending') pending,
      (select count(*) from follow_up_queue where status in ('skipped', 'failed') and campaign_id is not null) dropped`)
  return Object.fromEntries(Object.entries(rows[0]).map(([k, v]) => [k, Number(v)]))
}

const wallStart = clock.realNow()
while (clock.now() < end) {
  if (clock.now() >= nextDueAt) {
    const seed = clock.now() >= nextSeedAt
    await time('campaignScheduler', () => runCampaignScheduler(supabase, { seed }))
    if (seed) nextSeedAt = clock.now() + SEED_EVERY_MIN * 60_000
    for (let k = 0; k < 400; k++) {
      const r = await time('scheduler', () => runScheduler(supabase))
      if (!r?.processed) break
    }
    await recoverStaleClaims()
    nextDueAt = clock.now() + DUE_EVERY_MIN * 60_000
  }
  const r = await time('senderPass', () => processBaileysBatch())
  passes++
  const wake = Number.isFinite(r?.wakeAt) ? r.wakeAt : clock.now() + 60_000
  clock.advanceTo(Math.max(clock.now() + 1000, Math.min(wake, nextDueAt)))

  if (clock.now() - lastReport >= 86_400_000) {
    lastReport += 86_400_000
    const s = await snapshot()
    daily.push({ day: daily.length + 1, ...s })
    print(`[${LABEL}] day ${daily.length}: enrolled ${s.enrolled}, sent ${s.sent}, waiting ${s.ready + s.pending}, completed ${s.completed}, exited ${s.exited}  (wall ${Math.round((clock.realNow() - wallStart) / 1000)}s)`)
    if (s.enrolled > 0 && s.completed + s.exited >= s.enrolled && s.ready + s.pending === 0) break
  }
}

const final = await snapshot()
const evo = await getJson(`${EVO}/__stats`)
const emu = await getJson(`${EMU}/__stats`)
const { rows: perDay } = await db.query(`select business_id, (processed_at at time zone 'Africa/Nairobi')::date d, count(*) n
  from follow_up_queue where status = 'sent' and campaign_id is not null group by 1, 2 order by 1, 2`)
const pct = (list, p) => { const s = [...list].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : 0 }
const summary = {
  label: LABEL, businesses: BUSINESSES, contactsEach: CONTACTS, listTotal: BUSINESSES * CONTACTS, kind: KIND, steps: STEPS, cap: CAP,
  simulatedDays: Math.round((clock.now() - start) / 86_400_000 * 10) / 10,
  wallSeconds: Math.round((clock.realNow() - wallStart) / 1000),
  final, whatsapp: evo, openai: { ...openai, downHours: OPENAI_DOWN_HOURS, aiRewrite: AI_REWRITE },
  skipReasons: Object.fromEntries((await db.query(`select coalesce(skip_reason, status) r, count(*) n from follow_up_queue where status in ('skipped','failed','pending') group by 1`)).rows.map(r => [r.r, Number(r.n)])), senderPasses: passes,
  restRequests: emu.requests, requestsPerSend: final.sent ? Math.round(emu.requests / final.sent * 10) / 10 : null,
  egressMB: emu.egressBytes != null ? Math.round(emu.egressBytes / 1e5) / 10 : null,
  egressKBPerSend: emu.egressBytes != null && final.sent ? Math.round(emu.egressBytes / final.sent / 100) / 10 : null,
  egressTop: emu.egressByKey ? Object.fromEntries(Object.entries(emu.egressByKey).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => [k, Math.round(v / 1e4) / 100 + ' MB'])) : null,
  rowsCapped: emu.capped, urlRefused: emu.urlRefused, restErrors: emu.errors, maxUrl: emu.maxUrl,
  timingsMs: Object.fromEntries(Object.entries(timings).map(([k, v]) => [k, { runs: v.length, p50: pct(v, 0.5), p95: pct(v, 0.95), max: pct(v, 1) }])),
  sendsPerDay: perDay.map(r => ({ business: r.business_id, date: r.d.toISOString?.().slice(0, 10) ?? r.d, sent: Number(r.n) })),
  engineErrors: Object.fromEntries(Object.entries(logCounts).filter(([k]) => /^(error|warn)/.test(k))),
  errorSamples: [...new Set(logSamples.filter(l => !/not_on_whatsapp|exists\\":false|exists":false/.test(l)))].slice(0, 25),
  restByKey: Object.fromEntries(Object.entries(emu.byKey).sort((a, b) => b[1] - a[1]).slice(0, 20)),
  daily,
}
fs.mkdirSync(new URL('./results/', import.meta.url), { recursive: true })
fs.writeFileSync(new URL(`./results/${LABEL}.json`, import.meta.url), JSON.stringify(summary, null, 2))
print(JSON.stringify({ ...summary, daily: undefined, sendsPerDay: summary.sendsPerDay.slice(0, 6) }, null, 2))
await db.end()
process.exit(0)
