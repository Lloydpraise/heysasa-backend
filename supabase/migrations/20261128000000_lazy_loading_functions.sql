-- Lazy loading for the Leads, Lists and Campaigns screens.
--
-- Before: opening Leads downloaded every lead of the business (all ~55 columns, 1000 rows per request) and then filtered,
-- sorted and counted them in the browser, again after every change and every time the browser tab was re-opened.
-- With 10,000 leads that is ~60 MB and ~100 requests per open.
--
-- After: the browser asks for one page (50 leads) at a time. The database does the searching, filtering, sorting and
-- counting, with exactly the rules the Leads screen used in the browser (hot / warm / waiting for a reply / replied to a
-- campaign / not a customer / hidden manual-list contacts), so the lists look the same, only smaller.
--
-- Everything here is SECURITY INVOKER (the default) and reads through v_lead_summary / v_campaign_responders, so the
-- account rules (my_business_ids / my_account_ids / x-account-id) apply exactly as they did for the old direct queries.
-- The app keeps working without this file: when a function is missing it falls back to the previous loading path.

-- ─── The lead list, with the derived facts the screen filters and sorts on ──────────────────────────────────────────
create or replace view public.v_lead_list_calc with (security_invoker = true) as
with resp as (
  -- Newest campaign response per contact in the last 7 days (both the chat contact and the uploaded contact it matched).
  select distinct on (u.cid)
         u.cid, u.last_responded_at, u.campaign_id, u.campaign_name, u.replied, u.reacted, u.last_reaction_emoji, u.last_reply_intent
    from (
      select r.chat_contact_id as cid, r.last_responded_at, r.campaign_id, r.campaign_name, r.replied, r.reacted,
             r.last_reaction_emoji, r.last_reply_intent
        from public.v_campaign_responders r
       where r.last_responded_at >= now() - interval '7 days'
      union all
      select r.enrolled_contact_id, r.last_responded_at, r.campaign_id, r.campaign_name, r.replied, r.reacted,
             r.last_reaction_emoji, r.last_reply_intent
        from public.v_campaign_responders r
       where r.last_responded_at >= now() - interval '7 days'
    ) u
   where u.cid is not null
   order by u.cid, u.last_responded_at desc
),
manual_members as (
  select distinct lm.lead_id
    from public.list_members lm
    join public.lists l on l.id = lm.list_id and l.type = 'manual'
),
chatting as (select distinct cv.contact_id from public.conversations cv),
enrolled as (select distinct e.lead_id from public.campaign_enrollments e where e.status in ('pending', 'active')),
calc as (
  select s.id, s.business_id, s.name, s.phone, s.social_id, s.lead_state, s.lead_type, s.lead_quality, s.is_ad_lead,
         s.last_seen, s.follow_up_count, s.do_not_contact, s.ad_id, s.ad_platform, s.ad_headline, s.ad_thumbnail_url,
         s.original_ad_id, s.unread_count, s.is_business_chat, left(s.context_summary, 240) as context_summary,
         s.customer_intent, s.conv_stage, s.nlp_enriched_at, s.product_sold, s.deal_value, s.purchase_date,
         s.follow_up_opted_in, s.follow_up_opted_in_at, s.follow_up_opted_out_at, s.consent_message_sent_at,
         s.read_receipt, s.last_seen_online, s.sent_voice_note, s.sent_media, s.sent_reaction, s.intent_score,
         s.structural_enriched_at, s.product_interests, s.followup_status, s.followup_current_step,
         s.followup_sent_steps, s.followup_pending_approval, s.followup_draft, s.followup_next_due,
         k.created_at, k.social_username, k.wa_business_profile, k.last_inbound_at, k.last_outbound_at,
         coalesce(k.awaiting_reply, false) as awaiting_reply, k.presence_status, k.presence_updated_at,
         -- same normalisation as the app: an unknown type is a personal chat when the chat is flagged not-business
         case when s.lead_type in ('business', 'personal', 'vendor', 'staff', 'junk', 'unknown') then s.lead_type
              when s.is_business_chat is false then 'personal' else 'business' end as lead_type_norm,
         coalesce(s.lead_state, 'new') as lead_state_norm,
         rs.last_responded_at as resp_at, rs.campaign_id as resp_campaign_id, rs.campaign_name as resp_campaign_name,
         rs.replied as resp_replied, rs.reacted as resp_reacted, rs.last_reaction_emoji as resp_emoji,
         rs.last_reply_intent as resp_intent,
         (mm.lead_id is not null and ch.contact_id is null and en.lead_id is null) as hidden_manual
    from public.v_lead_summary s
    join public.contacts k on k.id = s.id
    left join resp rs on rs.cid = s.id
    left join manual_members mm on mm.lead_id = s.id
    left join chatting ch on ch.contact_id = s.id
    left join enrolled en on en.lead_id = s.id
)
select c.*,
       (c.lead_type_norm in ('personal', 'vendor', 'staff', 'junk') or c.is_business_chat is false) as non_customer,
       -- a real customer chat whose last message is from the customer
       (c.lead_type_norm = 'business' and c.is_business_chat is not false and c.awaiting_reply) as waiting,
       -- hot / warm / cold exactly as getTemperature(): hot needs analysis, score 70+, a message in the last 14 days, not ghosted
       case
         when c.lead_type_norm in ('personal', 'vendor', 'staff', 'junk') or c.is_business_chat is false then 'na'
         when c.lead_state_norm = 'won' then 'won'
         when c.lead_state_norm = 'lost' then 'lost'
         when c.nlp_enriched_at is null or c.intent_score is null then 'unscored'
         when c.intent_score >= 70 then
           case when c.last_inbound_at is not null
                 and floor(extract(epoch from (now() - c.last_inbound_at)) / 86400) <= 14
                 and c.lead_state_norm <> 'ghosted' then 'hot' else 'warm' end
         when c.intent_score >= 40 then 'warm'
         else 'cold'
       end as temperature,
       case when c.nlp_enriched_at is not null then coalesce(c.intent_score, -1) else -1 end as sort_score,
       case c.lead_state_norm when 'engaged' then 0 when 'new' then 1 when 'warm' then 2 when 'stalled' then 3
            when 'ghosted' then 4 when 'won' then 5 when 'lost' then 6 when 'personal' then 7 else 9 end as state_priority,
       coalesce(c.ad_id, c.original_ad_id, c.ad_headline) as ad_key
  from calc c;

-- ─── One page of leads (filters, search and the sort order of the Leads screen) ─────────────────────────────────────
-- p_view: all | unread | replied | hot | warm | <a lead state such as engaged, new, stalled, ghosted, won>
-- p_type: all | business | ad | personal      p_ad_key / p_session_id: optional narrowing
-- p_ids_only: just the ids of everything that matches (for "select all"), capped at 5000
create or replace function public.lead_list_page(
  p_business_id text,
  p_view text default 'all',
  p_type text default 'all',
  p_ad_key text default null,
  p_session_id text default null,
  p_search text default null,
  p_limit integer default 50,
  p_offset integer default 0,
  p_ids_only boolean default false
) returns jsonb
language plpgsql
stable
set search_path = public
as $$
declare
  q text := nullif(btrim(coalesce(p_search, '')), '');
  pat text;
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 200);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
  result jsonb;
begin
  if q is not null then
    pat := '%' || replace(replace(replace(q, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  end if;

  if p_ids_only then
    select jsonb_build_object('ids', coalesce(jsonb_agg(x.id), '[]'::jsonb))
      into result
      from (
        select c.id
          from public.v_lead_list_calc c
         where c.business_id = p_business_id and not c.hidden_manual
           and (case coalesce(p_view, 'all')
                  when 'all' then true when 'unread' then c.waiting when 'replied' then c.resp_at is not null
                  when 'hot' then c.temperature = 'hot' when 'warm' then c.temperature = 'warm'
                  else c.lead_state_norm = p_view end)
           and (case coalesce(p_type, 'all')
                  when 'personal' then c.non_customer
                  when 'all' then not c.non_customer
                  when 'ad' then not c.non_customer and c.is_ad_lead and (p_ad_key is null or p_ad_key = 'all' or c.ad_key = p_ad_key)
                  else c.lead_type_norm = p_type end)
           and (p_session_id is null or p_session_id = 'all' or exists (
                 select 1 from public.contact_whatsapp_sessions w where w.contact_id = c.id and w.whatsapp_session_id::text = p_session_id))
           and (q is null or c.name ilike pat or c.customer_intent ilike pat
                or c.ad_headline ilike pat or position(q in coalesce(c.phone, '')) > 0
                -- a lead with no name is shown (and found) by its username or WhatsApp profile name
                or (nullif(btrim(coalesce(c.name, '')), '') is null and coalesce(nullif(btrim(c.social_username), ''),
                      nullif(c.wa_business_profile ->> 'name', ''), nullif(c.wa_business_profile ->> 'verifiedName', ''),
                      nullif(c.wa_business_profile ->> 'pushName', ''), c.wa_business_profile ->> 'push_name') ilike pat)
                or exists (select 1 from unnest(coalesce(c.product_interests, '{}')) pi where pi ilike pat))
         limit 5000
      ) x;
    return result;
  end if;

  with f as (
    select c.*
      from public.v_lead_list_calc c
     where c.business_id = p_business_id and not c.hidden_manual
       and (case coalesce(p_view, 'all')
              when 'all' then true when 'unread' then c.waiting when 'replied' then c.resp_at is not null
              when 'hot' then c.temperature = 'hot' when 'warm' then c.temperature = 'warm'
              else c.lead_state_norm = p_view end)
       and (case coalesce(p_type, 'all')
              when 'personal' then c.non_customer
              when 'all' then not c.non_customer
              when 'ad' then not c.non_customer and c.is_ad_lead and (p_ad_key is null or p_ad_key = 'all' or c.ad_key = p_ad_key)
              else c.lead_type_norm = p_type end)
       and (p_session_id is null or p_session_id = 'all' or exists (
             select 1 from public.contact_whatsapp_sessions w where w.contact_id = c.id and w.whatsapp_session_id::text = p_session_id))
       and (q is null or c.name ilike pat or c.customer_intent ilike pat
            or c.ad_headline ilike pat or position(q in coalesce(c.phone, '')) > 0
                -- a lead with no name is shown (and found) by its username or WhatsApp profile name
                or (nullif(btrim(coalesce(c.name, '')), '') is null and coalesce(nullif(btrim(c.social_username), ''),
                      nullif(c.wa_business_profile ->> 'name', ''), nullif(c.wa_business_profile ->> 'verifiedName', ''),
                      nullif(c.wa_business_profile ->> 'pushName', ''), c.wa_business_profile ->> 'push_name') ilike pat)
            or exists (select 1 from unnest(coalesce(c.product_interests, '{}')) pi where pi ilike pat))
  ),
  page as (
    -- Campaign repliers first (newest first), then hot, then people waiting on you, then by intent score,
    -- then the lead state, then the most recent message. The id keeps paging stable.
    select f.*, row_number() over (
             order by (f.resp_at is not null) desc, f.resp_at desc nulls last,
                      (f.temperature = 'hot') desc, f.waiting desc, f.sort_score desc,
                      f.state_priority asc, coalesce(f.last_inbound_at, f.last_seen) desc nulls last, f.id asc) as rn
      from f
     order by rn
     limit v_limit offset v_offset
  )
  select jsonb_build_object(
           'total', (select count(*) from f),
           'rows', coalesce((
             select jsonb_agg(jsonb_strip_nulls(
                      (to_jsonb(p)
                        - 'rn' - 'hidden_manual' - 'non_customer' - 'waiting' - 'temperature' - 'sort_score'
                        - 'state_priority' - 'lead_type_norm' - 'lead_state_norm'
                        - 'resp_at' - 'resp_campaign_id' - 'resp_campaign_name' - 'resp_replied' - 'resp_reacted'
                        - 'resp_emoji' - 'resp_intent')
                      || jsonb_build_object(
                           'awaiting_business_reply', p.waiting,
                           'campaign_response', case when p.resp_at is null then null else jsonb_build_object(
                              'at', p.resp_at, 'campaignId', p.resp_campaign_id, 'campaignName', p.resp_campaign_name,
                              'replied', p.resp_replied, 'reacted', p.resp_reacted, 'emoji', p.resp_emoji, 'intent', p.resp_intent) end,
                           'unanswered_count', case when p.waiting then (
                              select count(*) from public.messages m
                               where m.contact_id = p.id and m.direction = 'in'
                                 and (p.last_outbound_at is null or m.created_at > p.last_outbound_at)) else 0 end,
                           'whatsapp_session_ids', coalesce((
                              select jsonb_agg(w.whatsapp_session_id) from public.contact_whatsapp_sessions w where w.contact_id = p.id), '[]'::jsonb),
                           'enrollment', (
                              select jsonb_build_object('campaignId', e.campaign_id, 'campaignName', cp.name, 'status', e.status,
                                                        'currentStep', coalesce(e.current_step, 0))
                                from public.campaign_enrollments e
                                join public.campaigns cp on cp.id = e.campaign_id
                               where e.lead_id = p.id and e.status in ('pending', 'active')
                               order by e.next_send_at nulls last limit 1)
                      )) order by p.rn)
               from page p), '[]'::jsonb))
    into result;
  return result;
end
$$;

-- ─── Numbers for the filter chips, the ad picker and the number tabs, in one query ──────────────────────────────────
create or replace function public.lead_list_counts(p_business_id text)
returns jsonb
language sql
stable
set search_path = public
as $$
  with v as (select * from public.v_lead_list_calc c where c.business_id = p_business_id and not c.hidden_manual),
       cust as (select * from v where not non_customer)
  select jsonb_build_object(
    'total',    (select count(*) from v),
    'all',      (select count(*) from cust),
    'hot',      (select count(*) from cust where temperature = 'hot'),
    'unread',   (select count(*) from cust where waiting),
    'replied',  (select count(*) from cust where resp_at is not null),
    'engaged',  (select count(*) from cust where lead_state_norm = 'engaged'),
    'new',      (select count(*) from cust where lead_state_norm = 'new'),
    'warm',     (select count(*) from cust where temperature = 'warm'),
    'stalled',  (select count(*) from cust where lead_state_norm = 'stalled'),
    'ghosted',  (select count(*) from cust where lead_state_norm = 'ghosted'),
    'won',      (select count(*) from cust where lead_state_norm = 'won'),
    'business', (select count(*) from cust where lead_type_norm = 'business'),
    'ad',       (select count(*) from cust where is_ad_lead),
    'personal', (select count(*) from v where non_customer),
    'pending',  (select count(*) from v where followup_pending_approval is true),
    'sessions', coalesce((select jsonb_object_agg(x.sid, x.n)
                            from (select w.whatsapp_session_id::text as sid, count(*) as n
                                    from v join public.contact_whatsapp_sessions w on w.contact_id = v.id
                                   group by 1) x), '{}'::jsonb),
    'ads',      coalesce((select jsonb_agg(jsonb_build_object('key', a.ad_key, 'label', a.label, 'platform', a.platform,
                                                              'thumbnail', a.thumb, 'count', a.n) order by a.n desc)
                            from (select ad_key, max(ad_headline) as label, max(ad_platform) as platform,
                                         max(ad_thumbnail_url) as thumb, count(*) as n
                                    from cust where is_ad_lead and ad_key is not null group by ad_key) a), '[]'::jsonb)
  )
$$;

-- ─── Campaign delivery counts: a handful of rows instead of every queued message ────────────────────────────────────
create or replace function public.campaign_delivery_counts(p_business_id text)
returns jsonb
language sql
stable
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object('campaign_id', x.campaign_id, 'status', x.status, 'n', x.n)), '[]'::jsonb)
    from (select f.campaign_id, f.status, count(*) as n
            from public.follow_up_queue f
           where f.business_id = p_business_id and f.campaign_id is not null
           group by f.campaign_id, f.status) x
$$;

-- ─── One page of the people in a list (with search) ─────────────────────────────────────────────────────────────────
create or replace function public.list_contacts_page(
  p_business_id text,
  p_list_id text,
  p_search text default null,
  p_limit integer default 50,
  p_offset integer default 0
) returns jsonb
language plpgsql
stable
set search_path = public
as $$
declare
  q text := nullif(btrim(coalesce(p_search, '')), '');
  pat text;
  result jsonb;
begin
  if q is not null then
    pat := '%' || replace(replace(replace(q, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  end if;
  with m as (
    select c.id, c.name, c.phone, c.follow_up_opted_in, c.do_not_contact, c.presence_status
      from public.list_members lm
      join public.lists l on l.id = lm.list_id and l.business_id = p_business_id
      join public.contacts c on c.id = lm.lead_id and c.business_id = p_business_id
     where lm.list_id::text = p_list_id
       and (q is null or c.name ilike pat or position(q in coalesce(c.phone, '')) > 0)
  )
  select jsonb_build_object(
           'total', (select count(*) from m),
           'rows', coalesce((select jsonb_agg(to_jsonb(p) order by p.name nulls last, p.id)
                               from (select * from m order by name nulls last, id
                                      limit least(greatest(coalesce(p_limit, 50), 1), 200) offset greatest(coalesce(p_offset, 0), 0)) p), '[]'::jsonb))
    into result;
  return result;
end
$$;

-- Signed-in users only (the anon role must not be able to call these).
revoke all on function public.lead_list_page(text, text, text, text, text, text, integer, integer, boolean) from public, anon;
revoke all on function public.lead_list_counts(text) from public, anon;
revoke all on function public.campaign_delivery_counts(text) from public, anon;
revoke all on function public.list_contacts_page(text, text, text, integer, integer) from public, anon;
grant execute on function public.lead_list_page(text, text, text, text, text, text, integer, integer, boolean) to authenticated, service_role;
grant execute on function public.lead_list_counts(text) to authenticated, service_role;
grant execute on function public.campaign_delivery_counts(text) to authenticated, service_role;
grant execute on function public.list_contacts_page(text, text, text, integer, integer) to authenticated, service_role;
grant select on public.v_lead_list_calc to authenticated, service_role;
revoke all on public.v_lead_list_calc from anon;

-- Helps the new queries; harmless if they already exist.
create index if not exists idx_list_members_lead on public.list_members (lead_id);
create index if not exists idx_contact_wa_sessions_contact on public.contact_whatsapp_sessions (contact_id);
create index if not exists idx_follow_up_queue_business_campaign on public.follow_up_queue (business_id, campaign_id) where campaign_id is not null;
