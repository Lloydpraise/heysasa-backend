-- Extra pieces so the real chat AI migrations apply to the local test database (load tests only).
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role; end if;
end $$;
-- live conversations.id is text (the chat AI functions compare it with text)
alter table conversations alter column id drop default;
alter table conversations alter column id type text using id::text;
alter table conversations alter column id set default gen_random_uuid()::text;
alter table messages alter column conversation_id type text using conversation_id::text;
alter table conversations add column if not exists handover_flag boolean default false, add column if not exists handover_reason text,
  add column if not exists is_business_chat boolean, add column if not exists stage_review_reason text,
  add column if not exists last_message_at timestamptz;
alter table contacts add column if not exists contact_role text, add column if not exists intent_score numeric;
alter table businesses add column if not exists timezone text default 'Africa/Nairobi';
alter table system_logs add column if not exists ts timestamptz default now();
create or replace function public.attribute_campaign_reply(p_business_id text, p_contact_id bigint, p_at timestamptz, p_window interval default '7 days')
returns bigint language sql as $$ select null::bigint $$;
alter table chat_ai_turns add column if not exists account_id uuid;
