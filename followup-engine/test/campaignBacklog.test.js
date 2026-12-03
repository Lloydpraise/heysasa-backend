import test from 'node:test'
import assert from 'node:assert/strict'
import { fakeDb } from './fakeCampaignDb.js'

process.env.CAMPAIGN_LANE_BACKLOG = '150'
process.env.CAMPAIGN_LANE_REFILL = '25'
const { runCampaignScheduler } = await import('../src/scheduler/campaignScheduler.js')

function business(tables, biz, campaign, contacts, firstId) {
  tables.businesses.push({ business_id: biz, followup_ai_enabled: true, timezone: 'Africa/Nairobi', followup_quiet_start: 0, followup_quiet_end: 0, followup_active_days: null })
  tables.campaigns.push({ id: campaign, business_id: biz, status: 'active', whatsapp_instance_name: `${biz}-inst`, created_at: `2026-11-0${tables.campaigns.length + 1}` })
  tables.whatsapp_sessions.push({ business_id: biz, instance_name: `${biz}-inst`, status: 'connected' })
  tables.campaign_steps.push({ campaign_id: campaign, step_number: 1, content: 'Hi', media: null, delay_hours: 0 })
  for (let i = 0; i < contacts; i++) {
    const id = firstId + i
    tables.contacts.push({ id, business_id: biz, name: `C${id}`, phone: `+2547${String(id).padStart(8, '0')}`, wa_exists: true, lead_type: 'business' })
    tables.campaign_enrollments.push({ id: `e${id}`, campaign_id: campaign, lead_id: id, current_step: 0, status: 'pending' })
  }
}
const empty = () => ({ businesses: [], campaigns: [], whatsapp_sessions: [], campaign_steps: [], campaign_enrollments: [], contacts: [], conversations: [], follow_up_queue: [] })

test('a big list is queued a backlog at a time, topped up as the number drains', async () => {
  const tables = empty()
  business(tables, 'biz', 'camp', 2000, 1)
  const db = fakeDb(tables)
  assert.equal((await runCampaignScheduler(db, { seed: false })).queued, 150)
  assert.equal((await runCampaignScheduler(db, { seed: false })).queued, 0, 'full: nothing more until it drains')
  tables.follow_up_queue.slice(0, 10).forEach(r => { r.status = 'sent' })
  assert.equal((await runCampaignScheduler(db, { seed: false })).queued, 0, '10 drained is below the refill step')
  tables.follow_up_queue.slice(0, 40).forEach(r => { r.status = 'sent' })
  assert.equal((await runCampaignScheduler(db, { seed: false })).queued, 40, 'topped back up to 150 waiting')
  assert.equal(tables.campaign_enrollments.filter(e => e.status === 'pending').length, 2000 - 190, 'the rest wait as enrollments')
})

test('one huge campaign does not starve a small one on another number', async () => {
  const tables = empty()
  business(tables, 'big', 'camp-big', 5000, 1)
  business(tables, 'small', 'camp-small', 40, 100000)
  const db = fakeDb(tables)
  await runCampaignScheduler(db, { seed: false })
  const queued = (c) => tables.follow_up_queue.filter(r => r.campaign_id === c).length
  assert.equal(queued('camp-big'), 150)
  assert.equal(queued('camp-small'), 40)
})
