import { advanceCampaignEnrollment } from '../sender-baileys/postSend.js'
import { getBusinessForAccount, getContactsByIds, getConversationsByContactIds, selectAllPages } from '../lib/db.js'
import { loadAccounts, accountCanOperate, accountOverrides, withAccountSettings } from '../lib/accounts.js'
import { resolveMediaMergeFields, resolveMergeFields } from '../lib/mergeFields.js'
import { isBusinessAwake } from '../lib/timing.js'
import { log } from '../lib/log.js'
import { checkSendBalance } from '../lib/billing.js'
import { NON_CUSTOMER_TYPES } from '../lib/leadTypes.js'
import { planAiEnrollment } from '../followupAi/campaignPlanner.js'

// Due enrollments handled per cycle. Everything a cycle needs is read in a handful of requests and the queue
// rows are written together, so this can be large without the request count growing with it.
const BATCH_SIZE = parseInt(process.env.CAMPAIGN_BATCH_SIZE ?? '500')
const IN_CHUNK = 100          // ids per .in() filter (keeps the request URL short)
const INSERT_CHUNK = 200
const MEMBER_PAGE = 1000      // Supabase's max rows per request
// Campaign messages one WhatsApp number may have waiting in the queue (see campaignRoom). Above the highest daily cap
// (100, or what the owner set) so a full day's sending is always ready, far below a whole list.
const LANE_BACKLOG = Math.max(10, parseInt(process.env.CAMPAIGN_LANE_BACKLOG ?? '150'))
const LANE_REFILL = Math.max(1, parseInt(process.env.CAMPAIGN_LANE_REFILL ?? '25'))
let rotation = 0
// campaign id -> { members, at }: the list size at the last full seed of that campaign
const seedMemo = new Map()
const SEED_FULL_EVERY_MS = 6 * 3_600_000

const chunked = (items, size) => {
  const out = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

async function pauseCampaign(supabase, campaignId, reason) {
  await supabase.from('campaigns')
    .update({ status: 'paused', failure_reason: reason, failed_at: null })
    .eq('id', campaignId)
    .in('status', ['active', 'paused'])
}

// Nothing here fails a campaign anymore — an instance/session problem
// just means its items wait (see the whatsapp_sessions check inline
// below and in worker.js). The only thing that actively pauses a
// campaign now is the follow-up toggle, see
// syncCampaignsWithFollowupToggle. The toggle is the business default
// (businesses.followup_ai_enabled) unless an account overrides it in
// accounts.settings.
async function syncCampaignsWithFollowupToggle(supabase) {
  const { data: businesses, error } = await selectAllPages(() => supabase
    .from('businesses')
    .select('business_id, followup_ai_enabled')
    .order('business_id', { ascending: true }))
  if (error) {
    log('error', 'engine', 'campaign_scheduler.toggle_lookup_failed', `followup_ai_enabled lookup failed: ${error.message}`, { details: { error: error.message } })
    return
  }

  const disabledIds = (businesses ?? []).filter(b => !b.followup_ai_enabled).map(b => b.business_id)
  const enabledIds = (businesses ?? []).filter(b => b.followup_ai_enabled).map(b => b.business_id)
  const overrides = await accountOverrides(supabase, 'followup_ai_enabled')
  // Campaigns of these accounts follow the account's own switch, not the business default.
  const notOverridden = (ids) => ids.size ? `account_id.is.null,account_id.not.in.(${[...ids].join(',')})` : null
  const exceptAccounts = (query, ids) => { const f = notOverridden(ids); return f ? query.or(f) : query }

  const pauseCampaigns = async (scope) => {
    const { data: paused } = await scope(supabase
      .from('campaigns')
      .update({ status: 'paused', failure_reason: 'followup_ai_disabled', failed_at: null }))
      .eq('status', 'active')
      .select('id')
    if (paused?.length) log('info', 'engine', 'campaign_scheduler.paused', `Paused ${paused.length} campaign(s) — follow-ups disabled`, { details: { count: paused.length, campaignIds: paused.map(p => p.id) } })
  }
  const resumeCampaigns = async (scope) => {
    const { data: resumed } = await scope(supabase
      .from('campaigns')
      .update({ status: 'active', failure_reason: null, failed_at: null }))
      .eq('status', 'paused')
      .eq('failure_reason', 'followup_ai_disabled')
      .select('id')
    if (resumed?.length) log('info', 'engine', 'campaign_scheduler.resumed', `Resumed ${resumed.length} campaign(s) — follow-ups re-enabled`, { details: { count: resumed.length, campaignIds: resumed.map(r => r.id) } })
  }

  if (disabledIds.length) await pauseCampaigns(q => exceptAccounts(q.in('business_id', disabledIds), overrides.on))
  if (overrides.off.size) await pauseCampaigns(q => q.in('account_id', [...overrides.off]))
  if (enabledIds.length) await resumeCampaigns(q => exceptAccounts(q.in('business_id', enabledIds), overrides.off))
  if (overrides.on.size) await resumeCampaigns(q => q.in('account_id', [...overrides.on]))

  if (enabledIds.length || overrides.on.size) {
    // Campaigns the sender paused because the wallet ran out come back by themselves once there is money for a send
    // (the account's own wallet on separate billing).
    const { data: lowFunds } = await supabase.from('campaigns').select('id, business_id, account_id')
      .eq('status', 'paused').eq('failure_reason', 'insufficient_balance')
    const enabled = new Set(enabledIds)
    for (const row of lowFunds ?? []) {
      const on = row.account_id && overrides.on.has(row.account_id) ? true
        : row.account_id && overrides.off.has(row.account_id) ? false
          : enabled.has(row.business_id)
      if (!on) continue
      if (!(await checkSendBalance(supabase, row.business_id, row.account_id ?? null))) continue
      await supabase.from('campaigns').update({ status: 'active', failure_reason: null, failed_at: null })
        .eq('id', row.id).eq('status', 'paused').eq('failure_reason', 'insufficient_balance')
      log('info', 'engine', 'campaign_scheduler.resumed_funds', `Resumed campaign ${row.id}: balance topped up`, { business_id: row.business_id, entity_id: row.id })
    }
  }
}

// Retryable send failures (anything except "not on WhatsApp") are handled
// directly by postSend.js's recordFailedDispatch now — they stay
// ready_to_send with scheduled_at pushed ~1h out, so this scheduler
// doesn't need a separate sweep to bring them back.

async function seedCampaignEnrollments(supabase) {
  const { data: campaigns, error: campaignError } = await supabase
    .from('campaigns')
    .select('id, business_id, account_id, list_id, whatsapp_instance_name, status')
    .in('status', ['active', 'paused'])
    .not('list_id', 'is', null)
    .order('created_at', { ascending: true })

  if (campaignError) throw new Error(`Active campaign lookup failed: ${campaignError.message}`)

  const seedAccounts = await loadAccounts(supabase, (campaigns ?? []).map(c => c.account_id))
  let enrolled = 0
  for (const campaign of campaigns ?? []) {
    if (campaign.status === 'paused') {
      continue
    }
    // A campaign of an account waits while the account is not connected or may not operate (access fee unpaid).
    if (campaign.account_id) {
      const account = seedAccounts.get(campaign.account_id)
      if (!account || account.status !== 'connected' || !account.instance_name) continue
      if (!(await accountCanOperate(supabase, campaign.account_id))) continue
    } else if (campaign.whatsapp_instance_name) {
      // whatsapp_sessions is the source of truth — no live Evolution ping.
      // No connected session yet just means wait, nothing pauses or fails
      // the campaign over it.
      const { data: connectedSession } = await supabase
        .from('whatsapp_sessions')
        .select('instance_name')
        .eq('business_id', campaign.business_id)
        .eq('instance_name', campaign.whatsapp_instance_name)
        .eq('status', 'connected')
        .maybeSingle()
      if (!connectedSession) continue
    }
    // Nothing new on the list since the last full seed? Then skip re-reading the whole list, its contacts and its
    // enrolments (at 50 lists of 2,000 that re-read was ~600 MB of Supabase egress a day, to find nothing).
    // One HEAD count tells us; a full seed still runs every SEED_FULL_EVERY_MS to pick up contacts that became eligible.
    const { count: memberCount, error: countError } = await supabase.from('list_members')
      .select('lead_id', { count: 'exact', head: true }).eq('list_id', campaign.list_id)
    const memo = seedMemo.get(campaign.id)
    if (!countError && memo && memo.members === memberCount && Date.now() - memo.at < SEED_FULL_EVERY_MS) continue

    // Paged: Supabase returns at most 1,000 rows per request, so one plain select only ever enrolled the first 1,000
    // people of a list and the rest silently never got the campaign (loadtest/followup-load.js, 1,500-person list).
    const members = []
    let memberError = null
    for (let from = 0; ; from += MEMBER_PAGE) {
      const { data, error } = await supabase
        .from('list_members')
        .select('lead_id')
        .eq('list_id', campaign.list_id)
        .order('lead_id', { ascending: true })
        .range(from, from + MEMBER_PAGE - 1)
      if (error) { memberError = error; break }
      members.push(...(data ?? []))
      if (!data || data.length < MEMBER_PAGE) break
    }

    if (memberError) {
      log('error', 'engine', 'campaign_scheduler.list_lookup_failed', `List lookup failed for campaign ${campaign.id}: ${memberError.message}`, {
        entity_id: campaign.id, details: { error: memberError.message }
      })
      continue
    }

    const leadIds = [...new Set((members ?? []).map(member => member.lead_id))]
    if (!leadIds.length) continue

    // Lookups are chunked: a 900-lead list as one .in() filter makes a request URL too long for the API gateway.
    const contacts = []
    const existingOpen = []
    const existingHere = []
    let contactsError = null
    let existingError = null
    let hereError = null
    for (const ids of chunked(leadIds, IN_CHUNK)) {
      const [c, o, h] = await Promise.all([
        supabase.from('contacts').select('id, business_id, account_id, do_not_contact, wa_exists, lead_type').in('id', ids),
        supabase.from('campaign_enrollments').select('lead_id, campaign_id')
          .in('lead_id', ids).in('status', ['pending', 'active', 'awaiting_opt_in']),
        // Any status, this campaign only: a completed/exited enrollment still
        // occupies UNIQUE(campaign_id, lead_id) and would fail the whole batch insert.
        supabase.from('campaign_enrollments').select('lead_id').eq('campaign_id', campaign.id).in('lead_id', ids)
      ])
      contactsError = contactsError ?? c.error
      existingError = existingError ?? o.error
      hereError = hereError ?? h.error
      contacts.push(...(c.data ?? [])); existingOpen.push(...(o.data ?? [])); existingHere.push(...(h.data ?? []))
    }
    const existing = [...existingOpen, ...existingHere]

    if (contactsError) {
      log('error', 'engine', 'campaign_scheduler.contact_lookup_failed', `Contact lookup failed for campaign ${campaign.id}: ${contactsError.message}`, {
        entity_id: campaign.id, details: { error: contactsError.message }
      })
      continue
    }
    if (existingError || hereError) {
      log('error', 'engine', 'campaign_scheduler.enrollment_lookup_failed', `Enrollment lookup failed for campaign ${campaign.id}: ${(existingError || hereError).message}`, {
        entity_id: campaign.id, details: { error: (existingError || hereError).message }
      })
      continue
    }

    // A full, successful look at the list: remember its size, so the next cycles skip it until it changes.
    if (!countError) seedMemo.set(campaign.id, { members: memberCount, at: Date.now() })

    const contactsById = new Map((contacts ?? []).map(contact => [contact.id, contact]))
    const existingByLead = new Map((existing ?? []).map(enrollment => [enrollment.lead_id, enrollment]))
    const rows = []
    for (const leadId of leadIds) {
      const contact = contactsById.get(leadId)
      // Personal chats, suppliers, staff and spam are never enrolled, even if they ended up on a list.
      // A campaign only reaches the people of its own WhatsApp number.
      if (campaign.account_id && contact?.account_id && contact.account_id !== campaign.account_id) continue
      if (!contact || contact.business_id !== campaign.business_id || contact.do_not_contact || contact.wa_exists === false || NON_CUSTOMER_TYPES.has(contact.lead_type) || existingByLead.has(leadId)) continue
      rows.push({
        campaign_id: campaign.id,
        ...(campaign.account_id ? { account_id: campaign.account_id } : {}),
        lead_id: leadId,
        status: 'pending',
        current_step: 0,
        next_send_at: null
      })
    }

    if (!rows.length) continue
    // Chunked insert; if a chunk is rejected (one row hit a unique/trigger conflict) it is retried row by row, so one bad
    // row no longer blocks the whole list on every cycle.
    let insertedHere = 0
    for (const part of chunked(rows, INSERT_CHUNK)) {
      const { error: enrollmentError } = await supabase.from('campaign_enrollments').insert(part)
      if (!enrollmentError) { insertedHere += part.length; continue }
      log('warn', 'engine', 'campaign_scheduler.enrollment_batch_retry', `Enrollment batch of ${part.length} rejected for campaign ${campaign.id} (${enrollmentError.message}); retrying row by row`, {
        entity_id: campaign.id, details: { code: enrollmentError.code, error: enrollmentError.message }
      })
      for (const row of part) {
        const { error: rowError } = await supabase.from('campaign_enrollments').insert(row)
        if (!rowError) { insertedHere++; continue }
        if (rowError.code === '23505' || rowError.code === 'P0001') continue   // already enrolled / blocked by rule: expected
        seedMemo.delete(campaign.id)   // try this list again next cycle
        log('error', 'engine', 'campaign_scheduler.enrollment_insert_failed', `Enrollment insert failed for campaign ${campaign.id}: ${rowError.message}`, {
          entity_id: campaign.id, details: { error: rowError.message, leadId: row.lead_id }
        })
      }
    }
    if (!insertedHere) continue

    enrolled += insertedHere
    log('info', 'engine', 'campaign_scheduler.enrolled', `Enrolled ${insertedHere} contacts in campaign ${campaign.id}`, {
      entity_id: campaign.id, details: { count: insertedHere }
    })
  }

  return enrolled
}

// campaigns/campaign_steps/campaign_enrollments are the live, populated
// system (confirmed via Supabase — follow_up_sequences/follow_up_steps,
// which generateDraft.js and reconciliation.js already reference, are
// empty). Nothing anywhere turns a due campaign_enrollments row into an
// actual follow_up_queue item — this is that piece.
//
// Queues the next due step as a 'pending' row with final_message
// pre-filled from campaign_steps.content, so worker.js (01) skips AI
// drafting/QC for it but still applies its real eligibility, quiet-hours,
// and antiban gating before handing off to the sender (02). NOTE: this
// also means campaign sends currently go through worker.js's zone-based
// approval routing same as AI-drafted follow-ups — flag if campaigns
// should instead always auto-send regardless of zone.
// How many more campaign messages each active campaign may put in the queue now: its number's LANE_BACKLOG minus
// what that number already has waiting (pending, ready or sending), shared out oldest campaign first. A number is only
// topped up once at least LANE_REFILL rows have drained, so a busy number does not cost a set of reads every cycle.
// Returns { campaigns, byCampaign: Map(campaignId -> room), error }.
export async function campaignRoom(supabase, { backlog = LANE_BACKLOG, refill = LANE_REFILL } = {}) {
  const { data: campaigns, error } = await selectAllPages(() => supabase.from('campaigns')
    .select('id, business_id, account_id, whatsapp_instance_name, created_at')
    .eq('status', 'active')
    .order('created_at', { ascending: true })
    .order('id', { ascending: true }))
  if (error) return { campaigns: [], byCampaign: new Map(), error }
  const byCampaign = new Map()
  if (!campaigns.length) return { campaigns, byCampaign, error: null }
  const laneOf = (c) => c.account_id ? `a:${c.account_id}` : `b:${c.business_id}|${c.whatsapp_instance_name ?? ''}`
  const laneOfCampaign = new Map(campaigns.map(c => [c.id, laneOf(c)]))
  // Waiting rows of these campaigns, counted per lane. With the backlog in place this is at most a few hundred rows
  // per number, read in pages.
  const waiting = new Map()
  for (const ids of chunked(campaigns.map(c => c.id), IN_CHUNK)) {
    const { data: rows, error: queueError } = await selectAllPages(() => supabase.from('follow_up_queue')
      .select('id, campaign_id')
      .in('campaign_id', ids)
      .in('status', ['pending', 'ready_to_send', 'sending'])
      .order('id', { ascending: true }))
    if (queueError) return { campaigns, byCampaign, error: queueError }
    for (const row of rows) {
      const lane = laneOfCampaign.get(row.campaign_id)
      waiting.set(lane, (waiting.get(lane) ?? 0) + 1)
    }
  }
  const left = new Map()
  for (const c of campaigns) {
    const lane = laneOf(c)
    if (!left.has(lane)) {
      const free = backlog - (waiting.get(lane) ?? 0)
      left.set(lane, free >= Math.min(refill, backlog) ? free : 0)
    }
    const give = left.get(lane)
    byCampaign.set(c.id, give)
    // Oldest campaign first; a younger campaign of the same number gets what the older one cannot use this cycle.
    // (Unused room is handed on by the caller fetching fewer rows than offered; the next cycle evens it out.)
  }
  return { campaigns, byCampaign, error: null }
}

export async function runCampaignScheduler(supabase, { seed = true } = {}) {
  const now = new Date().toISOString()

  // followup_ai_enabled is now an active blocker for campaigns: off
  // pauses them, back on resumes them (and their stalled items pick
  // right back up, since nothing marked them permanently dead).
  await syncCampaignsWithFollowupToggle(supabase)

  const seeded = seed ? await seedCampaignEnrollments(supabase) : 0
  if (seeded) log('info', 'engine', 'campaign_scheduler.seeded', `Seeded ${seeded} campaign enrollments`, { details: { seeded } })

  // Which enrollments to look at this cycle. Each WhatsApp number (lane) keeps at most LANE_BACKLOG campaign messages
  // in the queue. It used to queue the WHOLE list at once: a 5,000-person campaign became 5,000 queue rows on day one
  // (about 60,000 database requests in a burst while each row was checked) for a number that sends 100 a day, and
  // the burst slowed every other business sharing the engine's request budget. Now a number's queue is topped up as
  // it drains, so the work is spread over the days the sending takes anyway.
  // Fetched per campaign (rotating start, so one big campaign cannot fill the batch and starve the rest); for each
  // campaign new (pending) enrollments go first, then active ones whose next step is due, then active ones with no time.
  const dueCols = 'id, campaign_id, lead_id, current_step, status, step_order, schedule_reason'
  const due = []
  let error = null
  const room = await campaignRoom(supabase)
  if (room.error) {
    log('error', 'engine', 'campaign_scheduler.backlog_lookup_failed', `Queue backlog lookup failed: ${room.error.message}`, { details: { error: room.error.message } })
    return { queued: 0, error: room.error.message }
  }
  const open = room.campaigns.filter(c => (room.byCampaign.get(c.id) ?? 0) > 0)
  const start = open.length ? rotation++ % open.length : 0
  const ordered = [...open.slice(start), ...open.slice(0, start)]
  for (const campaign of ordered) {
    if (due.length >= BATCH_SIZE) break
    let want = Math.min(room.byCampaign.get(campaign.id), BATCH_SIZE - due.length)
    const pages = [
      () => supabase.from('campaign_enrollments').select(dueCols).eq('campaign_id', campaign.id).eq('status', 'pending').or(`next_send_at.is.null,next_send_at.lte.${now}`),
      () => supabase.from('campaign_enrollments').select(dueCols).eq('campaign_id', campaign.id).eq('status', 'active').lte('next_send_at', now),
      () => supabase.from('campaign_enrollments').select(dueCols).eq('campaign_id', campaign.id).eq('status', 'active').is('next_send_at', null),
    ]
    for (const page of pages) {
      if (want <= 0) break
      const res = await page().order('id', { ascending: true }).limit(want)
      if (res.error) { error = res.error; break }
      due.push(...(res.data ?? []))
      want -= res.data?.length ?? 0
    }
    if (error) break
  }

  if (error) {
    log('error', 'engine', 'campaign_scheduler.enrollment_fetch_failed', `Enrollment fetch failed: ${error.message}`, { details: { error: error.message } })
    return { queued: 0, error: error.message }
  }
  if (!due?.length) return { queued: 0 }

  // ── Read everything this cycle needs, once ────────────────────────────────────────
  // (previously ~6 requests per enrollment: campaign, business, session, step, contact, dedupe, conversation)
  const campaignIds = [...new Set(due.map(e => e.campaign_id))]
  const campaignsById = new Map()
  for (const ids of chunked(campaignIds, IN_CHUNK)) {
    const { data, error: campaignError } = await supabase
      .from('campaigns')
      .select('id, business_id, account_id, status, whatsapp_instance_name, ai_managed, min_gap_hours')
      .in('id', ids)
    if (campaignError) {
      log('error', 'engine', 'campaign_scheduler.campaign_lookup_failed', `Campaign lookup failed: ${campaignError.message}`, { details: { error: campaignError.message } })
      return { queued: 0, error: campaignError.message }
    }
    for (const row of data ?? []) campaignsById.set(row.id, row)
  }
  for (const id of campaignIds) {
    if (!campaignsById.has(id)) {
      log('warn', 'engine', 'campaign_scheduler.campaign_not_found', `Skipped enrollments: campaign ${id} not found`, { details: { campaignId: id } })
    }
  }

  const activeCampaigns = [...campaignsById.values()].filter(c => c.status === 'active')
  if (!activeCampaigns.length) return { queued: 0 }
  const businessIds = [...new Set(activeCampaigns.map(c => c.business_id))]

  // Accounts of these campaigns: their instance, state and settings overrides (quiet hours are per account).
  const accountsById = await loadAccounts(supabase, activeCampaigns.map(c => c.account_id))
  const canOperate = new Map()
  for (const id of accountsById.keys()) canOperate.set(id, await accountCanOperate(supabase, id))

  // Sleep mode — a business (or account) in quiet hours, or on an inactive day, just has its due items left alone this cycle.
  const businessRows = new Map()
  for (const ids of chunked(businessIds, IN_CHUNK)) {
    const { data } = await supabase
      .from('businesses')
      .select('business_id, timezone, followup_quiet_start, followup_quiet_end, followup_active_days')
      .in('business_id', ids)
    for (const business of data ?? []) businessRows.set(business.business_id, business)
  }
  const isAwake = (campaign) => {
    const business = businessRows.get(campaign.business_id)
    if (!business) return true
    return isBusinessAwake(campaign.account_id ? withAccountSettings(business, accountsById.get(campaign.account_id)) : business)
  }

  // The instance of an account campaign is the account's; the stored name only counts for campaigns without one.
  const instanceOf = (campaign) => campaign.account_id
    ? accountsById.get(campaign.account_id)?.instance_name ?? null
    : campaign.whatsapp_instance_name

  // whatsapp_sessions is the source of truth — no live Evolution ping, nothing pauses or fails the campaign over it.
  const connected = new Set()
  if (activeCampaigns.some(c => instanceOf(c))) {
    for (const ids of chunked(businessIds, IN_CHUNK)) {
      const { data } = await supabase
        .from('whatsapp_sessions')
        .select('business_id, instance_name')
        .in('business_id', ids)
        .eq('status', 'connected')
      for (const row of data ?? []) connected.add(`${row.business_id}|${row.instance_name}`)
    }
  }

  const eligible = due.filter((enrollment) => {
    const campaign = campaignsById.get(enrollment.campaign_id)
    if (!campaign || campaign.status !== 'active') return false
    if (!isAwake(campaign)) return false
    if (campaign.account_id) {
      // Same as a disconnected instance: wait while the account is not connected or is suspended.
      const account = accountsById.get(campaign.account_id)
      if (!account || account.status !== 'connected' || !account.instance_name) return false
      if (canOperate.get(campaign.account_id) === false) return false
    }
    const instance = instanceOf(campaign)
    if (instance && !connected.has(`${campaign.business_id}|${instance}`)) return false
    return true
  })
  if (!eligible.length) return { queued: 0 }

  const stepsByKey = new Map()
  for (const ids of chunked([...new Set(eligible.map(e => e.campaign_id))], IN_CHUNK)) {
    const { data, error: stepError } = await supabase
      .from('campaign_steps')
      .select('campaign_id, step_number, content, media, delay_hours')
      .in('campaign_id', ids)
    if (stepError) {
      log('error', 'engine', 'campaign_scheduler.step_lookup_failed', `Step lookup failed: ${stepError.message}`, { details: { error: stepError.message } })
      return { queued: 0, error: stepError.message }
    }
    for (const step of data ?? []) stepsByKey.set(`${step.campaign_id}|${step.step_number}`, step)
  }

  // Which enrollments have no further step (finished) and which still have one to send.
  // Follow-up AI campaigns keep their own per-lead step order and send time, so the planner decides for them.
  const finishedEnrollments = []
  const withStep = []
  const businessCache = new Map()
  for (const enrollment of eligible) {
    const campaign = campaignsById.get(enrollment.campaign_id)
    let step
    let nextStepNumber = (enrollment.current_step ?? 0) + 1
    if (campaign.ai_managed) {
      const cacheKey = `${campaign.business_id}|${campaign.account_id ?? ''}`
      let business = businessCache.get(cacheKey)
      if (!business) { business = await getBusinessForAccount(supabase, campaign.business_id, campaign.account_id ?? null); businessCache.set(cacheKey, business) }
      if (!business) continue
      const planned = await planAiEnrollment(supabase, { enrollment, campaign, business })
      if (planned.action === 'wait') continue
      step = planned.action === 'queue' ? planned.step : null
      if (step) nextStepNumber = step.step_number
    } else {
      step = stepsByKey.get(`${enrollment.campaign_id}|${nextStepNumber}`)
    }
    if (!step) finishedEnrollments.push({ enrollment, nextStepNumber })
    else withStep.push({ enrollment, step })
  }

  if (finishedEnrollments.length) {
    const finishedCampaigns = new Map()
    for (const { enrollment, nextStepNumber } of finishedEnrollments) {
      finishedCampaigns.set(enrollment.campaign_id, nextStepNumber - 1)
    }
    for (const ids of chunked(finishedEnrollments.map(f => f.enrollment.id), IN_CHUNK)) {
      await supabase.from('campaign_enrollments').update({ status: 'completed' }).in('id', ids)
    }
    for (const [campaignId, finalStep] of finishedCampaigns) {
      log('info', 'engine', 'campaign_scheduler.enrollment_completed', `Completed enrollments for campaign ${campaignId}: no step after ${finalStep}`, {
        entity_id: campaignId, details: { campaignId, finalStep, enrollments: finishedEnrollments.filter(f => f.enrollment.campaign_id === campaignId).length }
      })
      const { error: completionError } = await supabase.rpc('complete_campaign_if_finished', { target_campaign_id: campaignId })
      if (completionError) {
        log('error', 'engine', 'campaign_scheduler.completion_check_failed', `Campaign completion check failed for ${campaignId}: ${completionError.message}`, {
          entity_id: campaignId, details: { error: completionError.message }
        })
      }
    }
  }
  if (!withStep.length) return { queued: 0 }

  const leadIds = [...new Set(withStep.map(({ enrollment }) => enrollment.lead_id))]
  const contactsById = await getContactsByIds(supabase, leadIds)

  // Dedupe — guards against a slow cycle overlapping the next one and double-queuing the same step.
  const existingQueue = new Set()
  const sentQueue = new Set()   // the step already went out: an enrolment still waiting on it missed its bookkeeping
  const repairs = []
  const stepCampaignIds = [...new Set(withStep.map(({ enrollment }) => enrollment.campaign_id))]
  for (const ids of chunked(leadIds, IN_CHUNK)) {
    for (const campaignChunk of chunked(stepCampaignIds, IN_CHUNK)) {
      const { data, error: existingError } = await supabase
        .from('follow_up_queue')
        .select('campaign_id, contact_id, campaign_step, status')
        .in('contact_id', ids)
        .in('campaign_id', campaignChunk)
        .in('status', ['pending', 'ready_to_send', 'sending', 'sent', 'failed'])
      if (existingError) {
        log('error', 'engine', 'campaign_scheduler.dedupe_lookup_failed', `Queue dedupe lookup failed: ${existingError.message}`, { details: { error: existingError.message } })
        return { queued: 0, error: existingError.message }
      }
      for (const row of data ?? []) {
        const k = `${row.campaign_id}|${row.contact_id}|${row.campaign_step}`
        existingQueue.add(k)
        if (row.status === 'sent') sentQueue.add(k)
      }
    }
  }

  const conversations = await getConversationsByContactIds(supabase, leadIds)

  // ── Decide per enrollment (in memory) ──────────────────────────────────────────
  const exitedIds = []
  const toQueue = []   // { enrollment, row }
  for (const { enrollment, step } of withStep) {
    const campaign = campaignsById.get(enrollment.campaign_id)
    const contact = contactsById.get(enrollment.lead_id)
    if (!contact) {
      log('warn', 'engine', 'campaign_scheduler.contact_not_found', `Skipped enrollment ${enrollment.id}: contact ${enrollment.lead_id} not found`, {
        entity_id: enrollment.id, details: { leadId: enrollment.lead_id }
      })
      continue
    }
    // Known not to be on WhatsApp: nothing will ever go, so close their spot instead of leaving it stuck.
    if (contact.wa_exists === false) { exitedIds.push(enrollment.id); continue }
    if (sentQueue.has(`${enrollment.campaign_id}|${enrollment.lead_id}|${step.step_number}`) && !campaign?.ai_managed && repairs.length < 100) {
      repairs.push({ enrollment, step, campaign })
      continue
    }
    if (existingQueue.has(`${enrollment.campaign_id}|${enrollment.lead_id}|${step.step_number}`)) {
      log('debug', 'engine', 'campaign_scheduler.dedupe_skip', `Skipped enrollment ${enrollment.id}: queue item already exists for step ${step.step_number}`, {
        entity_id: enrollment.id, details: { step: step.step_number }
      })
      continue
    }
    try {
      const conv = conversations.get(`${campaign.business_id}|${enrollment.lead_id}`)
      toQueue.push({
        enrollment,
        row: {
          business_id: campaign.business_id,
          ...((campaign.account_id ?? contact.account_id) ? { account_id: campaign.account_id ?? contact.account_id } : {}),
          contact_id: enrollment.lead_id,
          conversation_id: conv?.id ?? null,
          campaign_id: enrollment.campaign_id,
          campaign_step: step.step_number,
          sequence_step: step.step_number,
          touchpoint_type: 'campaign',
          klt_phase: campaign.ai_managed ? (step.klt_phase ?? 'know') : 'know',
          final_message: resolveMergeFields(step.content, contact),
          media: resolveMediaMergeFields(step.media, contact),
          assigned_instance_name: instanceOf(campaign),
          approval_status: 'approved',
          status: 'pending',
          scheduled_at: now
        }
      })
    } catch (e) {
      log('error', 'engine', 'campaign_scheduler.error', `Error for enrollment ${enrollment.id}: ${e.message}`, {
        entity_id: enrollment.id, details: { error: { name: e.name, message: e.message } }
      })
    }
  }

  for (const ids of chunked(exitedIds, IN_CHUNK)) {
    await supabase.from('campaign_enrollments').update({ status: 'exited' }).in('id', ids)
  }

  // Enrolments whose step already went out (a crash cut off the sender's bookkeeping): move them on. Nothing is sent.
  for (const { enrollment, step, campaign } of repairs) {
    try {
      await advanceCampaignEnrollment(supabase, { campaign_id: enrollment.campaign_id, contact_id: enrollment.lead_id, campaign_step: step.step_number, business_id: campaign?.business_id })
      log('warn', 'engine', 'campaign_scheduler.enrollment_repaired', `Enrollment ${enrollment.id} was still waiting on step ${step.step_number}, which was already sent; moved on`, {
        entity_id: enrollment.id, details: { step: step.step_number, campaignId: enrollment.campaign_id }
      })
    } catch (e) {
      log('error', 'engine', 'campaign_scheduler.repair_failed', `Could not move enrollment ${enrollment.id} on: ${e.message}`, { entity_id: enrollment.id })
    }
  }

  // ── Write: all queue rows together; a rejected batch is retried row by row so one bad row cannot block the rest ──
  let queued = 0
  const activated = []
  for (const part of chunked(toQueue, INSERT_CHUNK)) {
    const { error: bulkError } = await supabase.from('follow_up_queue').insert(part.map(p => p.row))
    if (!bulkError) {
      queued += part.length
      for (const { enrollment } of part) if (enrollment.status === 'pending') activated.push(enrollment.id)
      continue
    }
    log('warn', 'engine', 'campaign_scheduler.bulk_insert_retry', `Bulk queue insert of ${part.length} rows failed (${bulkError.message}); retrying row by row`, {
      details: { error: bulkError.message, code: bulkError.code, rows: part.length }
    })
    for (const { enrollment, row } of part) {
      const { error: queueError } = await supabase.from('follow_up_queue').insert(row)
      if (queueError) {
        log('error', 'engine', 'campaign_scheduler.queue_insert_failed', `Queue insert failed for enrollment ${enrollment.id}: ${queueError.message}`, {
          entity_id: enrollment.id, details: { error: queueError.message }
        })
        continue
      }
      queued++
      if (enrollment.status === 'pending') activated.push(enrollment.id)
    }
  }
  for (const ids of chunked(activated, IN_CHUNK)) {
    await supabase.from('campaign_enrollments').update({ status: 'active' }).in('id', ids)
  }

  if (queued) log('info', 'engine', 'campaign_scheduler.cycle_completed', `Cycle completed: queued ${queued}/${due.length}`, { details: { queued, total: due.length } })
  return { queued }
}
