-- One call for "open a lead".
--
-- Clicking a lead used to fire about 20 separate requests: the long AI notes (2-3), then lists, campaign
-- enrolments, follow-up queue, calls, tasks, meetings, timeline, chat AI turns, first message, campaigns, campaign
-- steps, step events and meeting reminders (13). This returns all of it in one round trip.
--
-- SECURITY INVOKER: every table is read as the signed-in user, so the account rules apply as before.
-- The app keeps working without this file (it falls back to the separate requests).
-- Rollback:  drop function public.lead_open_bundle(text, bigint);

create or replace function public.lead_open_bundle(p_business_id text, p_lead_id bigint)
returns jsonb
language plpgsql
stable
set search_path = public
as $$
declare
  result jsonb;
  enrol jsonb;
  members jsonb;
  campaign_ids uuid[];
  list_ids uuid[];
  meeting_ids uuid[];
  enrol_ids bigint[];
begin
  select coalesce(jsonb_agg(jsonb_build_object(
           'added_at', lm.added_at,
           'lists', jsonb_build_object('id', l.id, 'name', l.name, 'type', l.type, 'rule_id', l.rule_id, 'archived', l.archived))), '[]'::jsonb),
         coalesce(array_agg(l.id), '{}')
    into members, list_ids
    from public.list_members lm
    join public.lists l on l.id = lm.list_id
   where lm.lead_id = p_lead_id;

  select coalesce(jsonb_agg(to_jsonb(e)), '[]'::jsonb),
         coalesce(array_agg(distinct e.campaign_id), '{}'),
         coalesce(array_agg(e.id), '{}')
    into enrol, campaign_ids, enrol_ids
    from (select id, campaign_id, status, current_step, next_send_at, enrolled_at
            from public.campaign_enrollments where lead_id = p_lead_id) e;

  select coalesce(array_agg(m.id), '{}') into meeting_ids
    from public.lead_meetings m where m.business_id = p_business_id and m.contact_id = p_lead_id;

  select jsonb_build_object(
    'summary', (select to_jsonb(s) from (
        select id, context_summary, ad_body, psychology, vibe_check, next_action_plan, cart_state, trust_markers,
               competitor_mentions, objection_tags, pre_purchase_questions
          from public.v_lead_summary where id = p_lead_id) s),
    'contact', (select to_jsonb(c) from (
        select id, added_date, intent_evidence, lead_summary from public.contacts where id = p_lead_id) c),
    'memberships', members,
    'enrollments', enrol,
    'campaigns', coalesce((select jsonb_agg(to_jsonb(cs)) from (
        select campaign_id, name, status, list_id, list_name, sequence_mode
          from public.v_campaign_summary
         where business_id = p_business_id and (campaign_id = any(campaign_ids) or list_id = any(list_ids))) cs), '[]'::jsonb),
    'step_totals', coalesce((select jsonb_agg(jsonb_build_object('campaign_id', t.campaign_id, 'step_number', t.max_step)) from (
        select campaign_id, max(step_number) as max_step
          from public.v_campaign_step_summary
         where campaign_id = any(campaign_ids) group by campaign_id) t), '[]'::jsonb),
    'step_events', coalesce((select jsonb_agg(to_jsonb(se)) from (
        select id, enrollment_id, sent_at, replied_at, reacted_at, reaction_emoji, reply_intent, opted_out_at
          from public.campaign_step_events where enrollment_id = any(enrol_ids)) se), '[]'::jsonb),
    'queue', coalesce((select jsonb_agg(to_jsonb(q)) from (
        select id, campaign_id, campaign_step, sequence_step, touchpoint_type, status, final_message, draft_message,
               processed_at, scheduled_at, skip_reason
          from public.follow_up_queue
         where business_id = p_business_id and contact_id = p_lead_id
         order by created_at desc limit 80) q), '[]'::jsonb),
    'calls', coalesce((select jsonb_agg(to_jsonb(x)) from (
        select * from public.lead_calls where business_id = p_business_id and contact_id = p_lead_id
         order by called_at desc limit 100) x), '[]'::jsonb),
    'tasks', coalesce((select jsonb_agg(to_jsonb(x)) from (
        select * from public.lead_tasks where business_id = p_business_id and contact_id = p_lead_id
         order by created_at desc limit 100) x), '[]'::jsonb),
    'meetings', coalesce((select jsonb_agg(to_jsonb(x)) from (
        select * from public.lead_meetings where business_id = p_business_id and contact_id = p_lead_id
         order by starts_at desc limit 100) x), '[]'::jsonb),
    'timeline', coalesce((select jsonb_agg(to_jsonb(x)) from (
        select * from public.lead_timeline where business_id = p_business_id and contact_id = p_lead_id
         order by occurred_at desc limit 200) x), '[]'::jsonb),
    'reminders', coalesce((select jsonb_agg(to_jsonb(r)) from (
        select id, meeting_id, key, message, send_at, status, sent_at, error
          from public.lead_meeting_reminders where meeting_id = any(meeting_ids)) r), '[]'::jsonb),
    'ai_turns', coalesce((select jsonb_agg(to_jsonb(a)) from (
        select id, status, reply, skip_reason, mode, created_at
          from public.chat_ai_turns
         where business_id = p_business_id and contact_id = p_lead_id and mode = 'live'
         order by created_at desc limit 40) a), '[]'::jsonb),
    'first_inbound', (select to_jsonb(m) from (
        select created_at, content from public.messages
         where contact_id = p_lead_id and direction = 'in' order by created_at asc limit 1) m),
    'last_sent', (select to_jsonb(q) from (
        select campaign_id, final_message, processed_at from public.follow_up_queue
         where business_id = p_business_id and contact_id = p_lead_id and status = 'sent'
           and campaign_id = (select e.campaign_id from public.campaign_enrollments e
                               where e.lead_id = p_lead_id and e.status in ('pending', 'active') limit 1)
         order by processed_at desc nulls last limit 1) q)
  ) into result;

  return result;
end;
$$;

revoke all on function public.lead_open_bundle(text, bigint) from public, anon;
grant execute on function public.lead_open_bundle(text, bigint) to authenticated, service_role;
