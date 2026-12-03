// Seeds fake businesses, WhatsApp numbers, contacts, lists and campaigns straight into the LOCAL Postgres.
import pg from 'pg'

export const PGURL = process.env.PGURL || 'postgres://postgres:sim@127.0.0.1:5432/sim'
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(PGURL)) throw new Error('seed refuses a non-local database')
export const db = new pg.Pool({ connectionString: PGURL, max: 4 })

export async function resetData() {
  await db.query(`truncate businesses, accounts, whatsapp_sessions, contacts, conversations, messages, lists, list_members,
    campaigns, campaign_steps, campaign_enrollments, campaign_step_events, follow_up_queue, follow_up_outcomes,
    follow_up_send_events, daily_send_counters, lead_ai_state, business_events, enrichment_runs, persona_packs,
    business_balances, account_balances, billing_ledger restart identity cascade`)
  await db.query(`alter sequence contacts_id_seq restart with 2400000`)
}

// One business with one connected number and `contacts` people on one list.
// established=true: the number has been sending for a month (no slow start) and its cap has grown to `dailyCap`.
export async function seedBusiness(i, { contacts, dailyCap = 40, established = true, balanceUsd = 500, now = Date.now(), withChats = false }) {
  const businessId = `sim_biz_${i}`
  const instance = `sim_inst_${i}`
  await db.query(`insert into businesses (business_id, name, followup_daily_cap, followup_total_sent, followup_quiet_start, followup_quiet_end)
    values ($1, $2, $3, $4, 21, 8)`, [businessId, `Sim Business ${i}`, dailyCap, established ? 2500 : 0])
  await db.query(`insert into whatsapp_sessions (business_id, instance_name, status) values ($1, $2, 'connected')`, [businessId, instance])
  await db.query(`insert into business_balances (business_id, balance_usd) values ($1, $2)`, [businessId, balanceUsd])
  if (established) {
    await db.query(`insert into follow_up_queue (business_id, contact_id, status, processed_at, final_message, channel)
      values ($1, 0, 'sent', $2, 'old', 'baileys')`, [businessId, new Date(now - 30 * 86_400_000).toISOString()])
  }
  // contacts: unique Kenyan-looking numbers; a last digit of 0 is "not on WhatsApp" in the mock (about 10%)
  await db.query(`insert into contacts (business_id, name, phone, social_id, lead_type, lead_state, created_at, last_seen)
    select $1, 'Sim Lead ' || g, '2547' || lpad($2::text, 2, '0') || lpad(g::text, 6, '0'),
           '2547' || lpad($2::text, 2, '0') || lpad(g::text, 6, '0') || '@s.whatsapp.net', 'business', 'new',
           now() - (g || ' minutes')::interval, now() - interval '1 day'
      from generate_series(1, $3) g`, [businessId, i, contacts])
  if (withChats) {
    await db.query(`insert into conversations (business_id, contact_id, external_id, channel, type, status)
      select business_id, id, social_id, 'whatsapp', 'dm', 'closed' from contacts where business_id = $1`, [businessId])
  }
  const { rows: [list] } = await db.query(`insert into lists (business_id, name, type) values ($1, 'Uploaded list', 'manual') returning id`, [businessId])
  await db.query(`insert into list_members (list_id, lead_id) select $1, id from contacts where business_id = $2`, [list.id, businessId])
  return { businessId, instance, listId: list.id }
}

export async function seedCampaign({ businessId, instance, listId }, { kind = 'manual', steps = 2, gapHours = 24 } = {}) {
  const { rows: [c] } = await db.query(`insert into campaigns (business_id, list_id, name, whatsapp_instance_name, whatsapp_instances, status, kind, daily_cap)
    values ($1, $2, 'Load test campaign', $3, array[$3], 'active', $4, 40) returning id`, [businessId, listId, instance, kind])
  for (let s = 1; s <= steps; s++) {
    await db.query(`insert into campaign_steps (campaign_id, step_number, content, delay_hours) values ($1, $2, $3, $4)`,
      [c.id, s, `Hi {{first_name}}, this is step ${s} of the load test`, s === 1 ? 0 : gapHours])
  }
  return c.id
}
