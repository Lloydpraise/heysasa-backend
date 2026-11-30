-- Database-side summaries for Home and Analytics.
--
-- Before: Home and Analytics downloaded every lead (many columns), every contact, every message of the last 130 days
-- (1000 rows per request) and every conversion, then counted them in the browser. At 10,000 leads that is about
-- 10 MB and 110 requests, and Home repeated it on every browser-tab return.
--
-- After: the database does the counting and the browser receives only the numbers (or, for the Overview, a compact
-- list of leads, because the funnel rules are the owner's own and run in the browser):
--   overview_inputs(business, days)                    leads (compact), wins, products, currency      -> 1 request
--   overview_message_metrics(business, from, to, days) active / contacted / replied for one period    -> 1 request per period
--   analytics_dashboard(business, timezone)            every figure the Analytics page shows          -> 1 request
-- The maths is the same as the browser used (same filters, same windows), so the numbers on screen do not change.
--
-- SECURITY INVOKER: reads go through the same tables and views as before, so the account rules apply as before.
-- The app keeps working without this file (it falls back to the previous loading path).
-- Rollback:
--   drop function public.overview_inputs(text, integer);
--   drop function public.overview_message_metrics(text, timestamptz, timestamptz, integer);
--   drop function public.analytics_dashboard(text, text);

-- A value that may be a text[] or a jsonb array, as a list of text (empty when it is neither).
create or replace function public.jsonb_text_items(p_value anyelement)
returns setof text
language sql
immutable
as $$
  select jsonb_array_elements_text(case when jsonb_typeof(to_jsonb(p_value)) = 'array' then to_jsonb(p_value) else '[]'::jsonb end);
$$;

-- ─── Home and Analytics Overview ────────────────────────────────────────────────────────────────────────────────────
create or replace function public.overview_inputs(p_business_id text, p_days integer default 130)
returns jsonb
language plpgsql
stable
set search_path = public
as $$
declare
  since timestamptz := now() - make_interval(days => greatest(coalesce(p_days, 130), 0));
  result jsonb;
begin
  with biz as (
    select s.id, s.lead_quality, s.lead_state, s.intent_score, s.product_interests, s.deal_value, s.purchase_date,
           coalesce(c.created_at, c.added_date::timestamptz) as created
      from public.v_lead_summary s
      left join public.contacts c on c.id = s.id
     where s.business_id = p_business_id and s.lead_type = 'business'
  ),
  first_msg as (
    select m.contact_id, min(m.created_at) as first_at
      from public.messages m
     where m.business_id = p_business_id and m.created_at >= since and p_days > 0
     group by m.contact_id
  ),
  leads as (
    select b.*, case when b.created is not null and f.first_at is not null then least(b.created, f.first_at)
                     else coalesce(b.created, f.first_at) end as came_in_at
      from biz b left join first_msg f on f.contact_id = b.id
  ),
  conv as (
    select contact_id, deal_value, converted_at from public.conversions where business_id = p_business_id
  ),
  wins as (
    select cv.contact_id, cv.converted_at as at, coalesce(cv.deal_value, 0) as value from conv cv where cv.converted_at is not null
    union all
    select l.id, l.purchase_date::timestamptz, coalesce(l.deal_value, 0)
      from leads l
     where l.lead_state = 'won' and l.purchase_date is not null
       and not exists (select 1 from conv cv where cv.contact_id = l.id)
  )
  select jsonb_build_object(
    'leads', coalesce((select jsonb_agg(jsonb_build_object(
               'id', l.id, 'lead_quality', l.lead_quality, 'lead_state', l.lead_state, 'intent_score', l.intent_score,
               'product_interests', case when jsonb_typeof(to_jsonb(l.product_interests)) = 'array' then to_jsonb(l.product_interests) else '[]'::jsonb end,
               'came_in_at', l.came_in_at) order by l.id) from leads l), '[]'::jsonb),
    'wins', coalesce((select jsonb_agg(jsonb_build_object('contact_id', w.contact_id, 'at', w.at, 'value', w.value)) from wins w), '[]'::jsonb),
    'products', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'title', p.title, 'price', p.price, 'status', p.status, 'aliases', p.aliases) order by p.id)
                            from public.products p where p.business_id = p_business_id), '[]'::jsonb),
    'currency', (select b.currency from public.businesses b where b.business_id = p_business_id limit 1)
  ) into result;
  return result;
end;
$$;

-- Who was active, who was contacted and who replied, in one period [p_from, p_to). Business leads only, messages from
-- the last p_days only: the same rules the Overview used in the browser.
create or replace function public.overview_message_metrics(
  p_business_id text, p_from timestamptz, p_to timestamptz, p_days integer default 130
) returns jsonb
language sql
stable
set search_path = public
as $$
  with since as (select now() - make_interval(days => greatest(coalesce(p_days, 130), 0)) as t),
  msgs as (
    select m.contact_id, m.created_at, (m.direction is not distinct from 'in') as inbound
      from public.messages m, since
     where m.business_id = p_business_id and m.created_at >= since.t and m.created_at < p_to
       and m.contact_id in (select s.id from public.v_lead_summary s where s.business_id = p_business_id and s.lead_type = 'business')
  ),
  first_out as (
    select contact_id, min(created_at) as at from msgs where not inbound and created_at >= p_from group by contact_id
  )
  select jsonb_build_object(
    'active', (select count(distinct contact_id) from msgs where inbound and created_at >= p_from),
    'contacted', (select count(*) from first_out),
    'replied', (select count(*) from first_out f where exists (
                  select 1 from msgs i where i.contact_id = f.contact_id and i.inbound and i.created_at > f.at))
  );
$$;

-- ─── The Analytics page ─────────────────────────────────────────────────────────────────────────────────────────────
-- Returns the same figures getDashboardMetrics computed in the browser. p_tz is the viewer's time zone (the hour and
-- weekday grid is in their local time).
create or replace function public.analytics_dashboard(p_business_id text, p_tz text default 'UTC')
returns jsonb
language plpgsql
stable
set search_path = public
as $$
declare
  tz text := coalesce(nullif(p_tz, ''), 'UTC');
  weeks_since timestamptz := now() - interval '56 days';
  result jsonb;
begin
  begin
    perform now() at time zone tz;
  exception when others then
    tz := 'UTC';
  end;

  with leads as (
    select s.id, s.lead_state, s.lead_type, s.unread_count, s.product_interests, s.sent_voice_note, s.sent_media,
           s.sent_reaction, s.intent_score, s.objection_tags, s.competitor_mentions, s.pre_purchase_questions,
           s.read_receipt, s.follow_up_opted_in, s.consent_message_sent_at
      from public.v_lead_summary s
     where s.business_id = p_business_id
  ),
  biz as (select * from leads where lead_type = 'business'),
  interests as (
    select b.id, i.item from biz b, lateral (select distinct x as item from public.jsonb_text_items(b.product_interests) x) i
  ),
  demand as (select item, count(*) c from interests group by item order by c desc, item limit 8),
  combos as (
    select least(a.item, b.item) as a, greatest(a.item, b.item) as b, count(*) c
      from interests a join interests b on a.id = b.id and a.item < b.item
     group by 1, 2 order by c desc, 1, 2 limit 5
  ),
  objections as (
    select t as label, count(*) c from biz, lateral public.jsonb_text_items(biz.objection_tags) t group by t order by c desc
  ),
  competitors as (
    select t as name, count(*) c from biz, lateral public.jsonb_text_items(biz.competitor_mentions) t group by t order by c desc, t limit 10
  ),
  questions as (
    select lower(btrim(q)) as k, min(btrim(q)) as question, count(*) c
      from biz, lateral public.jsonb_text_items(biz.pre_purchase_questions) q
     where btrim(q) <> '' group by 1 order by c desc, 1 limit 8
  ),
  replied as (
    select count(distinct m.contact_id) n from public.messages m
     where m.business_id = p_business_id and m.direction = 'in' and m.contact_id in (select id from biz)
  ),
  converted as (select count(distinct contact_id) n from public.conversions where business_id = p_business_id),
  first_touch as (
    select m.contact_id, min(m.created_at) at from public.messages m
     where m.business_id = p_business_id and m.created_at >= weeks_since group by m.contact_id
  ),
  trend as (
    select w.i, count(ft.contact_id) n
      from generate_series(0, 7) w(i)
      left join first_touch ft on floor(extract(epoch from (ft.at - weeks_since)) / (7 * 86400)) = w.i
     group by w.i
  ),
  grid as (
    select ((extract(isodow from (m.created_at at time zone tz))::int) - 1) as row_idx,
           extract(hour from (m.created_at at time zone tz))::int as hr, count(*) n,
           count(*) filter (where b.intent_score >= 70) as hot
      from public.messages m left join biz b on b.id = m.contact_id
     where m.business_id = p_business_id and m.direction = 'in'
     group by 1, 2
  ),
  hour_w as (select hr, sum(hot) n from grid group by hr),
  day_w as (select row_idx, sum(hot) n from grid group by row_idx),
  sentiment as (
    select floor(extract(epoch from (created_at - weeks_since)) / (7 * 86400))::int as idx, avg(sentiment_score) avg_score
      from public.sentiment_snapshots where business_id = p_business_id and created_at >= weeks_since group by 1
  ),
  steps as (
    select follow_up_number::int as step, min(touchpoint_type) as touchpoint_type, count(*) queued
      from public.follow_up_queue where business_id = p_business_id and follow_up_number >= 1 group by 1
  )
  select jsonb_build_object(
    'total', (select count(*) from leads),
    'business', (select count(*) from biz),
    'showedInterest', (select count(*) from biz b where exists (select 1 from public.jsonb_text_items(b.product_interests))),
    'replied', (select n from replied),
    'converted', (select n from converted),
    'states', coalesce((select jsonb_agg(jsonb_build_object('state', lead_state, 'count', c)) from (select lead_state, count(*) c from biz group by lead_state) x), '[]'::jsonb),
    'demand', coalesce((select jsonb_agg(jsonb_build_object('label', item, 'count', c) order by c desc, item) from demand), '[]'::jsonb),
    'combos', coalesce((select jsonb_agg(jsonb_build_object('a', a, 'b', b, 'count', c) order by c desc, a, b) from combos), '[]'::jsonb),
    'objections', coalesce((select jsonb_agg(jsonb_build_object('label', label, 'count', c) order by c desc, label) from objections), '[]'::jsonb),
    'competitors', coalesce((select jsonb_agg(jsonb_build_object('name', name, 'count', c) order by c desc, name) from competitors), '[]'::jsonb),
    'questions', coalesce((select jsonb_agg(jsonb_build_object('question', question, 'count', c) order by c desc, k) from questions), '[]'::jsonb),
    'readReceipts', jsonb_build_object(
      'sent', (select count(*) from biz where read_receipt = 'sent'), 'delivered', (select count(*) from biz where read_receipt = 'delivered'),
      'read', (select count(*) from biz where read_receipt = 'read'), 'replied', (select count(*) from biz where read_receipt = 'replied')),
    'voiceNoteLeads', (select count(*) from biz where sent_voice_note),
    'mediaLeads', (select count(*) from biz where sent_media),
    'reactionCount', (select count(*) from biz where sent_reaction),
    'askedConsent', (select count(*) from biz where consent_message_sent_at is not null),
    'optedIn', (select count(*) from biz where consent_message_sent_at is not null and follow_up_opted_in),
    'optOut', (select count(*) from biz where follow_up_opted_in = false and consent_message_sent_at is not null),
    'openUnread', (select count(*) from biz where unread_count > 0),
    'goneCold', (select count(*) from biz where lead_state in ('stalled', 'ghosted')),
    'weeklyTrend', (select jsonb_agg(jsonb_build_object('week', 'W' || (i + 1), 'new', n) order by i) from trend),
    'grid', coalesce((select jsonb_agg(jsonb_build_object('row', row_idx, 'hour', hr, 'count', n)) from grid), '[]'::jsonb),
    'peakHour', (select hr from hour_w where n > 0 order by n desc, hr limit 1),
    -- weekday as JavaScript numbers it (0 = Sunday), ties go to the earlier JavaScript day like the old code
    'peakDay', (select (row_idx + 1) % 7 from day_w where n > 0 order by n desc, (row_idx + 1) % 7 limit 1),
    'sentiment', coalesce((select jsonb_agg(jsonb_build_object('score', (avg_score + 1) / 2) order by idx) from sentiment), '[]'::jsonb),
    'deliveryFailures', (select count(*) from public.messages where business_id = p_business_id and direction = 'out' and status = 'ERROR'),
    'closes', jsonb_build_object(
      'ai', (select count(*) from public.conversions where business_id = p_business_id and closed_by = 'ai'),
      'human', (select count(*) from public.conversions where business_id = p_business_id and closed_by = 'human')),
    'steps', coalesce((select jsonb_agg(jsonb_build_object('step', step, 'touchpoint_type', touchpoint_type, 'queued', queued) order by step) from steps), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;

revoke all on function public.jsonb_text_items(anyelement) from public, anon;
grant execute on function public.jsonb_text_items(anyelement) to authenticated, service_role;
revoke all on function public.overview_inputs(text, integer) from public, anon;
grant execute on function public.overview_inputs(text, integer) to authenticated, service_role;
revoke all on function public.overview_message_metrics(text, timestamptz, timestamptz, integer) from public, anon;
grant execute on function public.overview_message_metrics(text, timestamptz, timestamptz, integer) to authenticated, service_role;
revoke all on function public.analytics_dashboard(text, text) from public, anon;
grant execute on function public.analytics_dashboard(text, text) to authenticated, service_role;
