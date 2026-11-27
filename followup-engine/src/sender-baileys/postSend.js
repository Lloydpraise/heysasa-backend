import { billSend } from '../lib/billing.js'
import { invalidate } from '../lib/cache.js'
import { decideRetry } from '../lib/sendFailures.js'
import { log } from '../lib/log.js'
import { advanceAiEnrollment } from '../followupAi/advance.js'


export async function recordSuccessfulSend(supabase, { item, contact, business, finalMessage, whatsappMessageId }) {
  const now = new Date().toISOString()
  // Everything written here belongs to the row's WhatsApp account, and the send is billed to it
  // (its own wallet on separate billing).
  const accountId = item.account_id ?? contact?.account_id ?? null
  const withAccount = accountId ? { account_id: accountId } : {}
  const messageType = item.media?.type || 'text'
  const messageContent = item.media
    ? { text: finalMessage || item.media.caption || '', type: messageType, media: item.media }
    : { text: finalMessage || '', type: 'text' }

  // Consent messages (touchpoint_type: 'consent', queued by consent.js)
  // get different bookkeeping — they're not a sequence step, so they
  // don't touch follow_up_count/current_sequence_step, and they bill
  // at the consent rate instead of the per-message follow-up rate.
  if (item.touchpoint_type === 'consent') {
    await Promise.all([
      supabase.from('messages').insert({
        business_id: item.business_id,
        ...withAccount,
        contact_id: item.contact_id,
        conversation_id: item.conversation_id,
        whatsapp_message_id: whatsappMessageId,
        direction: 'out', role: 'ai', agent_role: 'follow_up_ai',
        type: messageType, content: messageContent, status: 'sent', created_at: now
      }),
      supabase.from('follow_up_queue').update({ status: 'sent', processed_at: now, next_step_processed: true }).eq('id', item.id),
      supabase.from('contacts').update({ consent_message_sent_at: now }).eq('id', item.contact_id),
      billSend(supabase, item.business_id, { reason: 'consent_message', runner: 'consent_send', accountId })
    ])
    return
  }

  const currentCount = contact.follow_up_count ?? 0
  const sendDate = now.slice(0, 10)

  const [messageInsertResult] = await Promise.all([
    // Log the message — .select('id') so we can link it onto the
    // campaign_step_events row below instead of leaving message_id null.
    supabase.from('messages').insert({
      business_id: item.business_id,
      ...withAccount,
      contact_id: item.contact_id,
      conversation_id: item.conversation_id,
      whatsapp_message_id: whatsappMessageId,
      direction: 'out',
      role: 'ai',
      agent_role: 'follow_up_ai',
      type: messageType,
      content: messageContent,
      status: 'sent',
      created_at: now
    }).select('id').single(),
    // Mark queue item sent
    supabase.from('follow_up_queue').update({
      status: 'sent',
      processed_at: now
    }).eq('id', item.id),
    // Log outcome
    supabase.from('follow_up_outcomes').insert({
      follow_up_queue_id: item.id,
      business_id: item.business_id,
      ...withAccount,
      contact_id: item.contact_id,
      conversation_id: item.conversation_id,
      follow_up_number: item.sequence_step,
      message_sent: finalMessage,
      lead_profile_used: item.touchpoint_type,
      outcome: 'sent',
      created_at: now
    }),
    // Update contact counters
    supabase.from('contacts').update({
      follow_up_count: currentCount + 1,
      current_sequence_step: item.sequence_step,
      last_follow_up_at: now,
      lifetime_followups_sent: (contact.lifetime_followups_sent ?? 0) + 1,
      daily_followup_count: (contact.daily_followup_count ?? 0) + 1
    }).eq('id', item.contact_id),
    // Update business total sent
    // (the cached settings row carries this counter, so it is dropped below and read fresh for the next send)
    supabase.from('businesses').update({
      followup_total_sent: (business.followup_total_sent ?? 0) + 1
    }).eq('business_id', item.business_id).then((r) => { invalidate(supabase, `biz:${item.business_id}`); return r }),
    // Deduct message cost
    billSend(supabase, item.business_id, { reason: `followup_step_${item.sequence_step}`, runner: item.campaign_id ? 'campaign_send' : 'followup_send', accountId }),
    // Daily capacity counter — v_campaign_summary and the dashboard's
    // subscribeToCapacity both read this; nothing wrote to it before.
    // Read-modify-write is fine at this volume; it's a display counter,
    // not something anything else gates on. Counted per WhatsApp number
    // (account_id, send_date); rows without an account keep the old key.
    (accountId
      ? supabase.from('daily_send_counters').select('sent_today').eq('account_id', accountId)
      : supabase.from('daily_send_counters').select('sent_today').eq('business_id', item.business_id))
      .eq('send_date', sendDate).maybeSingle()
      .then(({ data }) => supabase.from('daily_send_counters').upsert({
        business_id: item.business_id, ...withAccount, send_date: sendDate, sent_today: (data?.sent_today ?? 0) + 1
      }, { onConflict: accountId ? 'account_id,send_date' : 'business_id,send_date' }))
  ])

  if (messageInsertResult?.error) {
    log('error', 'sender', 'sender.message_log_failed', `Failed to log outbound message: ${messageInsertResult.error.message}`, {
      business_id: item.business_id, contact_id: item.contact_id, entity_id: item.id
    })
  }
  const insertedMessageId = messageInsertResult?.data?.id ?? null

  // Campaign step tracking — v_campaign_summary/v_campaign_step_summary
  // (sent_count, response_rate, etc.) read from campaign_step_events;
  // nothing wrote to it before, so the dashboard would show zeros even
  // while sends succeeded. message_id links this step event to the actual
  // message row so delivery/read/reply/reaction feedback can be joined
  // back to a specific campaign step (see v_campaign_message_feedback).
  if (item.campaign_id) {
    const { data: enrollment } = await supabase
      .from('campaign_enrollments')
      .select('id')
      .eq('campaign_id', item.campaign_id)
      .eq('lead_id', item.contact_id)
      .maybeSingle()

    const { data: stepRow } = await supabase
      .from('campaign_steps')
      .select('id')
      .eq('campaign_id', item.campaign_id)
      .eq('step_number', item.campaign_step ?? item.sequence_step)
      .maybeSingle()

    if (enrollment && stepRow) {
      const { error: stepEventError } = await supabase.from('campaign_step_events').upsert({
        enrollment_id: enrollment.id,
        step_id: stepRow.id,
        message_id: insertedMessageId,
        sent_at: now
      }, { onConflict: 'enrollment_id,step_id' })
      if (stepEventError) {
        log('error', 'campaign', 'campaign.step_event_write_failed', stepEventError.message, {
          business_id: item.business_id, contact_id: item.contact_id, entity_id: item.id,
          details: { campaignId: item.campaign_id, enrollmentId: enrollment.id, stepId: stepRow.id }
        })
      } else if (!insertedMessageId) {
        // Known gap: reactions are matched back to a campaign step via
        // message_id (see recordCampaignStepReaction in dbService.js), so
        // a null here silently breaks reaction attribution for this step.
        log('warn', 'campaign', 'campaign.step_event_missing_message_id', 'Step event written with no message_id — reaction attribution will not work for this step', {
          business_id: item.business_id, contact_id: item.contact_id, entity_id: item.id,
          details: { campaignId: item.campaign_id, enrollmentId: enrollment.id, stepId: stepRow.id }
        })
      }
    } else {
      log('warn', 'campaign', 'campaign.step_event_unmatched', 'Could not find enrollment/step row to record this send against', {
        business_id: item.business_id, contact_id: item.contact_id, entity_id: item.id,
        details: { campaignId: item.campaign_id, foundEnrollment: !!enrollment, foundStep: !!stepRow }
      })
    }
  }

  // Auto-upgrade daily cap based on lifetime sends — only ever raises,
  // never overwrites a manually-set higher cap down to a tier default.
  const newTotal = (business.followup_total_sent ?? 0) + 1
  const tier2 = 500, tier3 = 2000
  const tierCap = newTotal >= tier3 ? 100 : newTotal >= tier2 ? 80 : null
  if (tierCap !== null && tierCap > business.followup_daily_cap) {
    await supabase.from('businesses').update({ followup_daily_cap: tierCap }).eq('business_id', item.business_id)
    invalidate(supabase, `biz:${item.business_id}`)
    log('info', 'sender', 'sender.daily_cap_upgraded', `Daily cap upgraded to ${tierCap} for ${item.business_id}`, {
      business_id: item.business_id, details: { newCap: tierCap, lifetimeSends: newTotal }
    })
  }

  await advanceCampaignEnrollment(supabase, item, { contact, business })
}

// Moves a campaign enrolment past the step that was just sent (or completes it). Also used by the campaign scheduler to
// repair an enrolment whose send went out but whose bookkeeping was cut off by a crash (it would otherwise stay on that
// step forever: never sent again, but never finished either).
export async function advanceCampaignEnrollment(supabase, item, { contact = null, business = null } = {}) {
  // Campaign step advancement — separate from follow_up_count/sequence_step
  // above, and deliberately lives here rather than in reconciliation.js:
  // only the sender knows the send genuinely happened, and campaigns track
  // their own step via campaign_enrollments, not contact.follow_up_sequence_id.
  if (item.campaign_id) {
    // Follow-up AI campaigns keep a per-lead step order and pick the next send time from the lead's active hours.
    const { data: aiCampaign } = await supabase.from('campaigns').select('ai_managed, min_gap_hours').eq('id', item.campaign_id).maybeSingle()
    if (aiCampaign?.ai_managed) {
      await advanceAiEnrollment(supabase, { campaignId: item.campaign_id, contact, business, campaign: aiCampaign, sentStep: item.campaign_step ?? item.sequence_step })
      return
    }
  }
  if (item.campaign_id) {
    const { data: nextStep } = await supabase
      .from('campaign_steps')
      .select('step_number, delay_hours')
      .eq('campaign_id', item.campaign_id)
      .gt('step_number', item.campaign_step ?? 0)
      .order('step_number', { ascending: true })
      .limit(1)
      .maybeSingle()

    if (nextStep) {
      const nextSendAt = new Date(Date.now() + (nextStep.delay_hours ?? 24) * 3_600_000).toISOString()
      await supabase.from('campaign_enrollments')
        .update({ current_step: item.campaign_step, next_send_at: nextSendAt })
        .eq('campaign_id', item.campaign_id)
        .eq('lead_id', item.contact_id)
    } else {
      await supabase.from('campaign_enrollments')
        .update({ current_step: item.campaign_step, status: 'completed' })
        .eq('campaign_id', item.campaign_id)
        .eq('lead_id', item.contact_id)

      const { error: completionError } = await supabase.rpc('complete_campaign_if_finished', {
        target_campaign_id: item.campaign_id
      })
      if (completionError) {
        log('error', 'sender', 'sender.completion_check_failed', `Campaign completion check failed for ${item.campaign_id}: ${completionError.message}`, {
          business_id: item.business_id, entity_id: item.campaign_id, details: { error: completionError.message }
        })
      }
    }
  }
}

// What happens to a message that did not go through (see lib/sendFailures.js for the rules):
//   - number not on WhatsApp / invalid number: given up at once, never retried
//   - connection down (instance_down): put back a few minutes later, never counted against the lead,
//     never given up (the lead is not the problem)
//   - anything else: retried a few times, spaced out, then given up and reported
// When a message is given up on, the person's campaign enrolment is closed too, so they do not
// sit in the campaign forever waiting for a message that will never go.
// Returns the decision so the sender can pace itself (see antiban.recordFailedAttempt).
export async function recordFailedDispatch(supabase, item, errorMessage) {
  const prior = item.dispatch_attempts ?? 0
  const preview = decideRetry(errorMessage, prior + 1)
  const attempts = preview.countsAttempt === false ? prior : prior + 1
  const decision = preview

  await supabase.from('follow_up_queue').update(decision.giveUp
    ? { status: 'failed', dispatch_attempts: attempts, last_dispatch_error: errorMessage, failure_class: decision.failureClass, processed_at: new Date().toISOString() }
    : { status: 'ready_to_send', scheduled_at: new Date(Date.now() + decision.retryInMs).toISOString(), dispatch_attempts: attempts, last_dispatch_error: errorMessage, failure_class: decision.failureClass }
  ).eq('id', item.id)

  if (decision.giveUp && item.campaign_id) {
    await supabase.from('campaign_enrollments').update({ status: 'exited' })
      .eq('campaign_id', item.campaign_id).eq('lead_id', item.contact_id).in('status', ['pending', 'active'])
  }

  const what = decision.giveUp
    ? `giving up (${decision.failureClass})`
    : `${decision.failureClass}, retrying in ${Math.round(decision.retryInMs / 60_000)} min`
  log(decision.reportAs, 'sender', decision.giveUp ? 'sender.dispatch_failed' : 'sender.dispatch_retry',
    `Dispatch failed for ${item.id} (attempt ${attempts}, ${what}): ${String(errorMessage).slice(0, 200)}`, {
    business_id: item.business_id, contact_id: item.contact_id, entity_id: item.id,
    details: { attempts, failureClass: decision.failureClass, permanent: decision.permanent, giveUp: decision.giveUp, error: errorMessage }
  })
  return decision
}
