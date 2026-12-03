-- Minimal copy of the HeySasa tables the follow-up path and the campaign launch touch, for the LOCAL load test only.
-- Written from the code (columns the engine and dashboard read/write), not dumped from the live project.
-- Triggers that matter at scale are copied from supabase/migrations (one active campaign per lead, completion).
drop schema if exists public cascade;
create schema public;
create extension if not exists pgcrypto;

create table businesses (
  business_id text primary key,
  name text, timezone text default 'Africa/Nairobi', whatsapp_channel text default 'baileys', evolution_instance_id text,
  followup_ai_enabled boolean default true, business_type text default 'service', currency text default 'KES',
  subscription_active boolean default true, followup_daily_cap int default 40, followup_total_sent int default 0,
  followup_zone_recent int, followup_zone_medium int, followup_max_per_lead int default 12, owner_phone text,
  followup_nudge_enabled boolean, followup_nudge_interval_hrs int, followup_nudge_min_pending int,
  hot_lead_alert_enabled boolean, hot_lead_intent_threshold int, followup_stop_at_stage text, followup_alert_at_stage text,
  waba_phone_number_id text, followup_quiet_start int default 21, followup_quiet_end int default 8,
  followup_active_days int[] default '{0,1,2,3,4,5,6}', followup_zone_recent_mode text, followup_zone_medium_mode text,
  followup_zone_old_mode text, followup_ai_scheduling text, followup_min_gap_hours numeric, followup_silence_hours numeric,
  followup_approval_default text, created_at timestamptz default now()
);

create table accounts (
  id uuid primary key default gen_random_uuid(), business_id text references businesses(business_id),
  status text default 'connected', instance_name text, subscription_status text default 'active',
  billing_mode text default 'same', settings jsonb default '{}', phone_number text, connect_error jsonb,
  created_at timestamptz default now()
);

create table whatsapp_sessions (
  id uuid primary key default gen_random_uuid(), business_id text, account_id uuid, instance_name text,
  status text, phone_number text, session_data jsonb, updated_at timestamptz default now(), created_at timestamptz default now()
);

create table contacts (
  id bigserial primary key, business_id text not null, account_id uuid, name text, phone text, social_id text,
  social_platform text default 'whatsapp', country_code text, do_not_contact boolean default false,
  follow_up_opted_in boolean, lead_state text default 'new', lead_quality text, lead_type text default 'business',
  optimal_contact_hour int, follow_up_sequence_id uuid, current_sequence_step int, follow_up_count int default 0,
  consent_message_sent_at timestamptz, created_at timestamptz default now(), last_seen timestamptz,
  daily_followup_count int default 0, daily_followup_reset_at timestamptz, lifetime_followups_sent int default 0,
  followup_zone text, product_interests jsonb, wa_exists boolean, wa_checked_at timestamptz,
  is_ad_lead boolean default false, ad_id text, original_ad_id text, ad_headline text, ad_body text, ad_platform text,
  ad_source_url text, last_follow_up_at timestamptz, presence_status text,
  phone_key text generated always as (nullif(right(regexp_replace(coalesce(phone, ''), '\D', '', 'g'), 9), '')) stored
);
create index on contacts (business_id);
create index on contacts (business_id, phone_key);
create unique index on contacts (business_id, social_platform, social_id);

create table conversations (
  id uuid primary key default gen_random_uuid(), business_id text, account_id uuid, contact_id bigint, external_id text,
  channel text, type text, status text, unread_count int, ai_enabled boolean, active_agent text,
  lead_quality text, lead_stage_ecom text, lead_stage_service text, last_user_message_at timestamptz,
  customer_intent text, stage_review_requested_at timestamptz, created_at timestamptz default now()
);
create unique index on conversations (business_id, contact_id);
create index on conversations (contact_id);

create table messages (
  id uuid primary key default gen_random_uuid(), business_id text, account_id uuid, contact_id bigint, conversation_id uuid,
  whatsapp_message_id text, direction text, role text, agent_role text, type text, content jsonb, status text,
  is_read boolean, raw_payload jsonb, sentiment_score text, intent_level text, created_at timestamptz default now()
);
create index on messages (contact_id, created_at);
create index on messages (conversation_id, created_at);

create table lists (
  id uuid primary key default gen_random_uuid(), business_id text, account_id uuid, name text, type text default 'manual',
  rule_id text, archived boolean default false, disabled_at timestamptz, created_at timestamptz default now()
);
create table list_members (
  id bigserial primary key, list_id uuid references lists(id) on delete cascade, lead_id bigint references contacts(id),
  created_at timestamptz default now(), unique (list_id, lead_id)
);

create table campaigns (
  id uuid primary key default gen_random_uuid(), business_id text, account_id uuid, list_id uuid, name text,
  whatsapp_instance_name text, whatsapp_instances text[], sequence_mode text, smart_timing boolean, status text default 'active',
  gateway_type text, daily_cap int, ai_rewrite_enabled boolean default false, auto_approve boolean default true,
  ai_managed boolean default false, min_gap_hours numeric, kind text default 'manual', rule_id text,
  failure_reason text, failed_at timestamptz, completed_at timestamptz, created_at timestamptz default now()
);
create table campaign_steps (
  id uuid primary key default gen_random_uuid(), campaign_id uuid references campaigns(id) on delete cascade,
  step_number int, content text, media jsonb, delay_hours numeric default 24, condition jsonb,
  unique (campaign_id, step_number)
);
create table campaign_enrollments (
  id uuid primary key default gen_random_uuid(), campaign_id uuid references campaigns(id) on delete cascade,
  account_id uuid, lead_id bigint, status text default 'pending', current_step int default 0, next_send_at timestamptz,
  step_order jsonb, schedule_reason text, created_at timestamptz default now(), unique (campaign_id, lead_id)
);
create index on campaign_enrollments (status, next_send_at);
create index on campaign_enrollments (lead_id);
create table campaign_step_events (
  id uuid primary key default gen_random_uuid(), enrollment_id uuid, step_id uuid, message_id uuid, sent_at timestamptz,
  unique (enrollment_id, step_id)
);

create table follow_up_queue (
  id uuid primary key default gen_random_uuid(), business_id text, account_id uuid, contact_id bigint, conversation_id uuid,
  campaign_id uuid, campaign_step int, sequence_step int, touchpoint_type text, klt_phase text, final_message text,
  draft_message text, media jsonb, assigned_instance_name text, approval_status text, status text, scheduled_at timestamptz,
  channel text default 'baileys', processed_at timestamptz, next_step_processed boolean default false, claimed_at timestamptz,
  dispatch_attempts int default 0, last_dispatch_error text, failure_class text, skip_reason text, qc_passed boolean,
  qc_notes text, authored_by text, ai_intent text, ai_rewrite_enabled boolean, created_at timestamptz default now()
);
create index on follow_up_queue (status, scheduled_at);
create index on follow_up_queue (business_id, status);
create index on follow_up_queue (contact_id, campaign_id);

create table follow_up_outcomes (id bigserial primary key, follow_up_queue_id uuid, business_id text, account_id uuid,
  contact_id bigint, conversation_id uuid, follow_up_number int, message_sent text, lead_profile_used text, outcome text, created_at timestamptz);
create table follow_up_send_events (id bigserial primary key, business_id text, account_id uuid, follow_up_queue_id uuid,
  contact_id bigint, instance_name text, event_type text, reason text, created_at timestamptz default now());
create table daily_send_counters (business_id text, account_id uuid, send_date date, sent_today int default 0);
create unique index on daily_send_counters (business_id, send_date) where account_id is null;
create unique index daily_send_counters_account on daily_send_counters (account_id, send_date);
alter table daily_send_counters add constraint dsc_biz unique (business_id, send_date);
create table lead_ai_state (business_id text, contact_id bigint, hold_until timestamptz, primary key (business_id, contact_id));
create table business_events (id uuid primary key default gen_random_uuid(), business_id text, account_id uuid, status text, sent_at timestamptz);
create table enrichment_runs (id uuid primary key default gen_random_uuid(), business_id text, account_id uuid, run_type text,
  status text, phase text, progress_done int, progress_total int, summary jsonb, fatal_error text, started_at timestamptz, heartbeat_at timestamptz);
create table persona_packs (id uuid primary key default gen_random_uuid(), business_id text, account_id uuid, pack jsonb,
  is_active boolean default true, updated_at timestamptz default now());

create table billing_prices (key text primary key, value text);
insert into billing_prices values ('send_price_kes', '0.5'), ('usd_kes_rate', '129.2');
create table business_balances (business_id text primary key, balance_usd numeric default 0);
create table account_balances (account_id uuid primary key, balance_usd numeric default 0);
create table billing_ledger (id bigserial primary key, business_id text, account_id uuid, amount_usd numeric, reason text, created_at timestamptz default now());

-- Same contract as the live bill_send (atomic KES -> USD deduction), simplified.
create or replace function bill_send(p_business_id text, p_reason text default null, p_runner text default null,
  p_count int default 1, p_account_id uuid default null) returns jsonb language plpgsql as $$
declare price numeric; rate numeric; cost numeric;
begin
  select value::numeric into price from billing_prices where key = 'send_price_kes';
  select value::numeric into rate from billing_prices where key = 'usd_kes_rate';
  cost := coalesce(price, 0.5) * p_count / coalesce(rate, 129.2);
  update business_balances set balance_usd = balance_usd - cost where business_id = p_business_id;
  insert into billing_ledger (business_id, account_id, amount_usd, reason) values (p_business_id, p_account_id, -cost, p_reason);
  return jsonb_build_object('ok', true, 'cost_usd', cost);
end $$;

create or replace function account_can_operate(p_account_id uuid) returns boolean language sql as $$
  select coalesce((select status <> 'closed' and subscription_status <> 'suspended' from accounts where id = p_account_id), true)
$$;

create or replace function account_settings(p_account_id uuid) returns jsonb language sql as $$
  select to_jsonb(b) || coalesce(a.settings, '{}'::jsonb) from accounts a join businesses b on b.business_id = a.business_id where a.id = p_account_id
$$;

-- From 20260915000000_add_campaign_completion_lifecycle.sql
create or replace function complete_campaign_if_finished(target_campaign_id uuid) returns boolean language plpgsql as $$
begin
  update campaigns set status = 'completed', completed_at = coalesce(completed_at, now())
   where id = target_campaign_id and status = 'active'
     and not exists (select 1 from campaign_enrollments where campaign_id = target_campaign_id and status in ('pending', 'active', 'awaiting_opt_in'));
  return found;
end $$;

-- From 20260903000000_enforce_one_active_campaign_per_lead.sql (the per-row trigger every enrollment insert pays for)
create or replace function enforce_one_active_campaign_per_lead() returns trigger language plpgsql as $$
declare conflict_campaign_id uuid;
begin
  if new.status not in ('pending', 'active', 'awaiting_opt_in') then return new; end if;
  perform pg_advisory_xact_lock(hashtextextended(new.lead_id::text, 0));
  select ce.campaign_id into conflict_campaign_id from campaign_enrollments ce join campaigns c on c.id = ce.campaign_id
   where ce.lead_id = new.lead_id and ce.status in ('pending', 'active', 'awaiting_opt_in') and c.status = 'active'
     and ce.campaign_id <> new.campaign_id limit 1;
  if conflict_campaign_id is not null then
    raise exception 'lead % is already enrolled in active campaign %', new.lead_id, conflict_campaign_id using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger campaign_enrollments_one_active_campaign before insert or update of lead_id, campaign_id, status
  on campaign_enrollments for each row execute function enforce_one_active_campaign_per_lead();
alter sequence contacts_id_seq restart with 2400000;  -- ids the size of a live project's, so .in('id', [...]) URLs are realistic
-- columns the WhatsApp intake (history sync) reads and writes
alter table contacts add column ad_attribution_id uuid, add column alt_social_ids text[] default '{}';
create table system_logs (id bigserial primary key, created_at timestamptz default now(), level text, area text, event text,
  message text, business_id text, contact_id bigint, entity_id text, duration_ms int, details jsonb);
create unique index on messages (whatsapp_message_id);
