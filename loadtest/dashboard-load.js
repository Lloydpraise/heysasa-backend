// Dashboard load test: the owner uploads a list and launches a campaign to it, with the REAL dashboard code
// (heysasareact/src/services/listsCampaignsService.js), against the local emulator (browser key: 1,000-row cap,
// 8,000-char URLs, 8 s statement timeout).
//
//   node --import ./lib/register-dashboard.js dashboard-load.js --sizes 900,1000,1500,5000,20000
import { print } from './lib/env.js'
import { db, resetData } from './lib/seed.js'
import fs from 'node:fs'

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i === -1 ? fallback : process.argv[i + 1] }
const SIZES = String(arg('sizes', '900,1000,1500,5000')).split(',').map(Number)
const LABEL = arg('label', 'dashboard')
const FRONTEND = arg('frontend', '../../heysasareact')

const svc = await import(new URL(`${FRONTEND}/src/services/listsCampaignsService.js`, import.meta.url).href)
await resetData()
const results = []
for (const [i, size] of SIZES.entries()) {
  const businessId = `sim_dash_${i + 1}`
  await db.query(`insert into businesses (business_id, name) values ($1, 'Dashboard test')`, [businessId])
  await db.query(`insert into whatsapp_sessions (business_id, instance_name, status) values ($1, $2, 'connected')`, [businessId, `sim_dash_inst_${i + 1}`])
  const row = { size }
  const upload = Array.from({ length: size }, (_, k) => ({ name: `Upload ${k}`, phone: `07${String(i + 1).padStart(2, '0')}${String(k).padStart(6, '0')}` }))

  let t = Date.now()
  let list = null
  try { list = await svc.createManualListWithContacts(businessId, `Upload ${size}`, upload); row.upload = { ok: true, ms: Date.now() - t } }
  catch (e) { row.upload = { ok: false, ms: Date.now() - t, error: String(e.message ?? e).slice(0, 160) } }
  const { rows: [m] } = await db.query(`select (select count(*) from contacts where business_id = $1) contacts,
    (select count(*) from list_members lm join lists l on l.id = lm.list_id where l.business_id = $1) members`, [businessId])
  row.upload.contactsSaved = Number(m.contacts); row.upload.listMembers = Number(m.members)
  if (!list) {
    const { rows } = await db.query(`select id from lists where business_id = $1 limit 1`, [businessId])
    list = rows[0] ?? null
  }

  if (list) {
    t = Date.now()
    try { const shown = await svc.fetchListContacts(businessId, list.id); row.listScreen = { ok: true, shown: shown.length, ms: Date.now() - t } }
    catch (e) { row.listScreen = { ok: false, error: String(e.message ?? e).slice(0, 160), ms: Date.now() - t } }

    t = Date.now()
    try {
      await svc.launchCampaign(businessId, {
        listIds: [list.id], name: `Launch ${size}`, sequenceMode: 'linear', steps: [{ content: 'Hi {{name}}' }, { content: 'Following up', delayHours: 24 }],
        smartTiming: false, gatewayType: 'Baileys', dailyCap: 100, autoApprove: true, whatsappInstanceName: `sim_dash_inst_${i + 1}`,
      })
      row.launch = { ok: true, ms: Date.now() - t }
    } catch (e) { row.launch = { ok: false, ms: Date.now() - t, error: String(e.message ?? e).slice(0, 160) } }
    const { rows: [e] } = await db.query(`select count(*) n from campaign_enrollments ce join campaigns c on c.id = ce.campaign_id where c.business_id = $1`, [businessId])
    row.launch.enrolled = Number(e.n)
  }
  print(JSON.stringify(row))
  results.push(row)
}
const emu = await (await fetch(`${process.env.SUPABASE_URL}/__stats`)).json()
const out = { label: LABEL, results, rowsCapped: emu.capped, urlRefused: emu.urlRefused, maxUrl: emu.maxUrl, restErrors: emu.errors }
fs.mkdirSync(new URL('./results/', import.meta.url), { recursive: true })
fs.writeFileSync(new URL(`./results/${LABEL}.json`, import.meta.url), JSON.stringify(out, null, 2))
print(JSON.stringify({ rowsCapped: out.rowsCapped, urlRefused: out.urlRefused, restErrors: out.restErrors }, null, 2))
await db.end()
process.exit(0)
