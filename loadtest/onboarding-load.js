// Onboarding load test: many businesses connect WhatsApp at about the same time.
//
// Part A runs the REAL history-sync code (src/services/webhookHandler.js processHistorySync) against the local
// database through the PostgREST emulator, to measure how long a business's chats take to land.
// Part B runs the REAL setup runner (src/setup/setupOrchestrator.js) for N businesses on a virtual clock, with the
// analyser replaced by a stand-in that behaves like the real one: ONE analysis at a time for the whole server
// (src/index.js answers 409 while analysisProcess is set), taking PER_CONTACT_MS per contact.
//
//   node onboarding-load.js --businesses 10 --contacts 2000 --spread-min 30 --per-contact-ms 1500 --history-chats 2000
import { clock } from './lib/clock.js'
import { print } from './lib/env.js'
import { db, resetData } from './lib/seed.js'
import fs from 'node:fs'

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i === -1 ? fallback : process.argv[i + 1] }
const N = Number(arg('businesses', 10))
const CONTACTS = Number(arg('contacts', 2000))
const SPREAD_MIN = Number(arg('spread-min', 30))
const PER_CONTACT_MS = Number(arg('per-contact-ms', 1500))
const HISTORY_CHATS = Number(arg('history-chats', 0))
const HISTORY_MSGS = Number(arg('history-msgs', 10))
const PARALLEL = Number(arg('parallel-analyses', 1))
const LABEL = arg('label', `onboard-${N}x${CONTACTS}`)
const report = { label: LABEL }

// ── Part A: history sync, real code, real (local) database ─────────────────────────────────
if (HISTORY_CHATS > 0) {
  await resetData()
  await db.query(`insert into businesses (business_id, name) values ('sim_onboard', 'Onboarding test')`)
  const { processHistorySync } = await import('../src/services/webhookHandler.js')
  const messages = []
  for (let c = 0; c < HISTORY_CHATS; c++) {
    const jid = `2547${String(90000000 + c).padStart(8, '0')}@s.whatsapp.net`
    for (let m = 0; m < HISTORY_MSGS; m++) {
      messages.push({
        key: { id: `H${c}_${m}`, remoteJid: jid, fromMe: m % 2 === 1 },
        pushName: `Customer ${c}`, messageTimestamp: Math.floor(Date.UTC(2026, 9, 1) / 1000) + c * 60 + m,
        message: { conversation: m % 2 ? 'Thanks, we have it in stock' : 'Hi, how much is the lash kit?' },
      })
    }
  }
  // Evolution delivers history in chunks of a few hundred messages; they arrive back to back.
  const CHUNK = 500
  const before = await (await fetch(`${process.env.SUPABASE_URL}/__stats`)).json()
  const t0 = clock.realNow()
  let failedChunks = 0
  for (let i = 0; i < messages.length; i += CHUNK) {
    try { await processHistorySync({ event: 'messages.set', data: messages.slice(i, i + CHUNK) }, 'sim_onboard', null) }
    catch (e) { failedChunks++; print('history chunk failed:', e.message) }
  }
  const ms = clock.realNow() - t0
  const after = await (await fetch(`${process.env.SUPABASE_URL}/__stats`)).json()
  const { rows: [counts] } = await db.query(`select (select count(*) from contacts) contacts, (select count(*) from conversations) convs, (select count(*) from messages) msgs`)
  report.historySync = {
    chats: HISTORY_CHATS, messagesPerChat: HISTORY_MSGS, totalMessages: messages.length, failedChunks,
    wallSeconds: Math.round(ms / 100) / 10, requests: after.requests - before.requests,
    requestsPerChat: Math.round((after.requests - before.requests) / HISTORY_CHATS * 10) / 10,
    landed: Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, Number(v)])),
    emulatorLatencyMs: Number(process.env.SIM_DB_LATENCY_MS || 0),
  }
  print(`[${LABEL}] history sync:`, JSON.stringify(report.historySync))
}

// ── Part B: setup runner for N businesses, virtual time ────────────────────────────────────
// --orchestrator lets the same test run an older copy of the setup runner, for before/after numbers
const { createOrchestrator } = await import(new URL(arg('orchestrator', '../src/setup/setupOrchestrator.js'), import.meta.url).href)

// discrete-event clock: deps.sleep() parks a promise until the virtual clock reaches it
let vnow = Date.UTC(2026, 10, 30, 6, 0, 0)
const timers = []
const sleep = (ms) => new Promise(resolve => { timers.push({ at: vnow + ms, resolve }); timers.sort((a, b) => a.at - b.at) })
const settle = () => new Promise(r => setImmediate(r))

// the analyser stand-in: one (or PARALLEL) runs at a time across ALL businesses, like src/index.js
const runningAnalyses = new Set()
const analysed = new Map()   // businessId -> Set of contact ids sent to the analyser
const runs = new Map()   // businessId -> [{ status, started_at, finishAt }]
const setupRows = new Map()
const businesses = Array.from({ length: N }, (_, i) => ({
  id: `sim_onb_${i + 1}`,
  connectAt: vnow + Math.round((SPREAD_MIN * 60_000) * (N === 1 ? 0 : i / (N - 1))),
  contacts: CONTACTS,
}))
const byId = new Map(businesses.map(b => [b.id, b]))

const deps = {
  now: () => vnow,
  sleep,
  log: () => {},
  store: {
    get: async (bid) => setupRows.get(bid) ?? null,
    upsert: async (bid, patch) => { setupRows.set(bid, { ...(setupRows.get(bid) ?? {}), ...patch }); return setupRows.get(bid) },
  },
  // history "lands" over HISTORY_LAND_MIN after connecting; contacts rise linearly, then stay flat
  countContacts: async (bid) => {
    const b = byId.get(bid)
    const landMs = Number(arg('history-land-min', 3)) * 60_000
    return Math.min(b.contacts, Math.floor(b.contacts * Math.max(0, vnow - b.connectAt) / landMs))
  },
  newestContactCreatedAt: async () => null,
  listContactIdsNewestFirst: async (bid) => {
    const n = await deps.countContacts(bid)
    const base = Number(bid.split('_').pop()) * 1_000_000
    return Array.from({ length: n }, (_, k) => base + n - k)
  },
  launch: async (_path, body) => {
    // finish runs that are due
    for (const r of [...runningAnalyses]) if (r.finishAt <= vnow) { r.status = 'completed'; runningAnalyses.delete(r) }
    if (runningAnalyses.size >= PARALLEL) return { status: 409 }
    const run = { status: 'running', started_at: new Date(vnow).toISOString(), finishAt: vnow + body.contactIds.length * PER_CONTACT_MS }
    runningAnalyses.add(run)
    runs.set(body.businessId, [...(runs.get(body.businessId) ?? []), run])
    const seen = analysed.get(body.businessId) ?? new Set(); for (const id of body.contactIds) seen.add(id); analysed.set(body.businessId, seen)
    return { status: 202 }
  },
  latestRun: async (bid, sinceIso) => {
    for (const r of [...runningAnalyses]) if (r.finishAt <= vnow) { r.status = 'completed'; runningAnalyses.delete(r) }
    const list = (runs.get(bid) ?? []).filter(r => r.started_at >= sinceIso)
    return list.at(-1) ?? null
  },
  kickPersona: async () => {}, kickProductImages: async () => {}, seedChatAiSkills: async () => ({ added: 0 }), grantStarterCredit: async () => null,
}

const orchestrator = createOrchestrator(deps)
const done = []
const started = new Set()
const horizon = vnow + 7 * 86_400_000
while (vnow < horizon) {
  for (const b of businesses) {
    if (!started.has(b.id) && b.connectAt <= vnow) {
      started.add(b.id)
      const r = await orchestrator.start(b.id)
      if (r.done) done.push(r.done)
    }
  }
  await settle(); await settle()
  const nextConnect = businesses.filter(b => !started.has(b.id)).map(b => b.connectAt).sort((a, b) => a - b)[0] ?? Infinity
  const nextTimer = timers[0]?.at ?? Infinity
  const next = Math.min(nextConnect, nextTimer)
  if (!Number.isFinite(next)) break
  vnow = Math.max(vnow, next)
  while (timers.length && timers[0].at <= vnow) timers.shift().resolve()
  await settle(); await settle()
}
await Promise.allSettled(done)

const minutes = (ms) => ms == null ? null : Math.round(ms / 6000) / 10
const rows = businesses.map(b => {
  const s = setupRows.get(b.id) ?? {}
  return {
    business: b.id, connectedAtMin: minutes(b.connectAt - businesses[0].connectAt), status: s.status, error: s.error ?? null,
    homeReadyAfterMin: s.home_ready_at ? minutes(Date.parse(s.home_ready_at) - b.connectAt) : null,
    fullyDoneAfterMin: s.finished_at ? minutes(Date.parse(s.finished_at) - b.connectAt) : null,
    bundlesDone: s.bundles_done ?? 0, bundlesTotal: s.bundles_total ?? 0,
    contactsAnalysed: analysed.get(b.id)?.size ?? 0, contactsTotal: b.contacts,
  }
})
report.setup = {
  businesses: N, contactsEach: CONTACTS, connectSpreadMin: SPREAD_MIN, perContactMs: PER_CONTACT_MS, parallelAnalyses: PARALLEL,
  failed: rows.filter(r => r.status === 'failed').length,
  contactsNeverAnalysed: rows.reduce((n, r) => n + (r.contactsTotal - r.contactsAnalysed), 0),
  historyLandMin: Number(arg('history-land-min', 3)),
  homeReadyMin: { best: Math.min(...rows.map(r => r.homeReadyAfterMin ?? Infinity)), worst: Math.max(...rows.map(r => r.homeReadyAfterMin ?? -1)) },
  rows,
}
print(JSON.stringify(report, null, 2))
fs.mkdirSync(new URL('./results/', import.meta.url), { recursive: true })
fs.writeFileSync(new URL(`./results/${LABEL}.json`, import.meta.url), JSON.stringify(report, null, 2))
await db.end()
process.exit(0)
