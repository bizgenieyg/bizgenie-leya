-- Z22: sector maps (one per sector, shared by all its businesses) and one follow-up touch.
begin;

-- 1. The sector key of a business (the free-text business_sector is matched to it by a background job).
alter table public.tenants add column if not exists sector_key text
  check (sector_key is null or sector_key ~ '^[a-z][a-z0-9-]{1,59}$');

-- 2. Sector maps: names and the support-group notice live here; the text and its versions in assistant_instructions.
create table if not exists public.sector_maps (
  sector_key text primary key check (sector_key ~ '^[a-z][a-z0-9-]{1,59}$'),
  names jsonb not null default '{}'::jsonb,           -- {"he": "...", "ru": "...", "en": "..."}
  description text check (description is null or length(description) <= 300),
  template_key text check (template_key is null or template_key ~ '^[a-z][a-z0-9_]{1,39}$'),
  notice_message_ids text[] not null default '{}',     -- outbound ids of the notice in «BizGenie · Поддержка»
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.sector_maps enable row level security;
revoke all on public.sector_maps from anon, authenticated;
grant select, insert, update, delete on public.sector_maps to service_role;

alter table public.assistant_instructions add column if not exists sector_key text
  check (sector_key is null or sector_key ~ '^[a-z][a-z0-9-]{1,59}$');
alter table public.assistant_instructions drop constraint if exists assistant_instructions_kind_check;
alter table public.assistant_instructions add constraint assistant_instructions_kind_check
  check (kind in ('business', 'demo', 'template', 'sector'));
alter table public.assistant_instructions drop constraint if exists assistant_instructions_check;
alter table public.assistant_instructions add constraint assistant_instructions_check check (
  kind = 'business' and tenant_id is not null and demo_key is null and template_key is null and sector_key is null
  or kind = 'demo' and tenant_id is null and demo_key is not null and template_key is null and sector_key is null
  or kind = 'template' and tenant_id is null and demo_key is null and template_key is not null and sector_key is null
  or kind = 'sector' and tenant_id is null and demo_key is null and template_key is null and sector_key is not null
);
create unique index if not exists assistant_instructions_sector_version on public.assistant_instructions(sector_key, version) where kind = 'sector';
create unique index if not exists assistant_instructions_one_active_sector on public.assistant_instructions(sector_key) where kind = 'sector' and status = 'active';

-- 3. Seven sector questions to the owner go through the existing interview.
alter table public.owner_questions drop constraint if exists owner_questions_source_check;
alter table public.owner_questions add constraint owner_questions_source_check check (source in ('operator', 'gap', 'sector_voice'));

-- 4. Follow-up: the client's refusal (forever, for this business) and the record of every touch.
alter table public.clients add column if not exists no_followup_at timestamptz;

create table if not exists public.followups (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  client_id uuid not null references public.clients(id) on delete cascade,
  topic text not null check (length(btrim(topic)) between 1 and 80),
  -- the last message of the episode the touch belongs to: one touch per episode
  episode_last_message_at timestamptz not null,
  scheduled_for timestamptz not null,
  -- queued: in the outbox, not delivered yet; sent: the provider confirmed the send (sent_at = that moment)
  status text not null default 'planned' check (status in ('planned', 'queued', 'sent', 'skipped')),
  skip_reason text check (skip_reason is null or length(skip_reason) <= 60),
  sent_at timestamptz,
  outbound_message_id uuid,
  outcome text check (outcome is null or outcome in ('replied', 'declined', 'request', 'no_reply')),
  created_at timestamptz not null default now(),
  unique (conversation_id, episode_last_message_at)
);
create index if not exists followups_due_idx on public.followups(scheduled_for) where status = 'planned';
create index if not exists followups_tenant_sent_idx on public.followups(tenant_id, sent_at) where status = 'sent';
create index if not exists followups_client_idx on public.followups(tenant_id, client_id, sent_at);

alter table public.followups enable row level security;
drop policy if exists followups_select_members on public.followups;
create policy followups_select_members on public.followups for select to authenticated using (
  exists(select 1 from public.tenant_users tu where tu.tenant_id = followups.tenant_id and tu.user_id = (select auth.uid())));
drop policy if exists followups_write_admins on public.followups;
create policy followups_write_admins on public.followups for all to authenticated
  using (exists(select 1 from public.tenant_users tu where tu.tenant_id = followups.tenant_id and tu.user_id = (select auth.uid()) and tu.role in ('owner','admin')))
  with check (exists(select 1 from public.tenant_users tu where tu.tenant_id = followups.tenant_id and tu.user_id = (select auth.uid()) and tu.role in ('owner','admin')));
grant select, insert, update, delete on public.followups to authenticated;
grant select, insert, update, delete on public.followups to service_role;

alter table public.outbound_messages drop constraint if exists outbound_messages_kind_check;
alter table public.outbound_messages add constraint outbound_messages_kind_check
  check (kind in ('reply', 'owner_notice', 'owner_answer_delivery', 'summary', 'reminder', 'broadcast', 'followup'));

-- 5. 'booking_holds' (calendar, 072) stays in both lists whatever order the two migrations are applied in. Jobs: sector_map (per business, retried by event-jobs), sector_weekly and followups (one system-wide each).
alter table public.scheduled_jobs drop constraint if exists scheduled_jobs_job_type_check;
alter table public.scheduled_jobs add constraint scheduled_jobs_job_type_check
  check (job_type in (
    'owner_escalation', 'escalation_timeout', 'owner_summary',
    'usage_limit_notice', 'weekly_report', 'retention_sweep', 'owner_interview', 'daily_report', 'booking_holds',
    'sector_map', 'sector_weekly', 'followups'
  ));
drop index if exists public.scheduled_jobs_next_pending_idx;
create index scheduled_jobs_next_pending_idx
  on public.scheduled_jobs (scheduled_at, id)
  where status in ('pending', 'sending')
    and job_type in ('owner_escalation', 'escalation_timeout', 'owner_summary', 'retention_sweep', 'owner_interview', 'daily_report', 'booking_holds',
      'sector_map', 'sector_weekly', 'followups');
create unique index if not exists scheduled_jobs_one_sector_weekly_idx on public.scheduled_jobs (job_type) where job_type = 'sector_weekly' and status in ('pending', 'sending');
create unique index if not exists scheduled_jobs_one_followups_idx on public.scheduled_jobs (job_type) where job_type = 'followups' and status in ('pending', 'sending');
create unique index if not exists scheduled_jobs_one_sector_map_idx on public.scheduled_jobs (tenant_id) where job_type = 'sector_map' and status in ('pending', 'sending');

-- 6. «Текст напоминания: … Да или свой вариант?» — the owner approves the follow-up text in «Нужен ответ».
alter table public.owner_rule_proposals drop constraint if exists owner_rule_proposals_action_check;
alter table public.owner_rule_proposals add constraint owner_rule_proposals_action_check
  check (action in ('add','edit','remove','fact','fact_rule','setting','support','choice','followup_text'));

-- 7. The nightly review keeps its per-dialog result (outcome, reason, follow-up topic; no names or phones) for the
--    weekly «Поняла так…» and the follow-up plan; a new finding kind: the sector map disagrees with facts or rules.
alter table public.owner_daily_reports add column if not exists dialogs jsonb not null default '[]'::jsonb;
alter table public.quality_findings drop constraint if exists quality_findings_kind_check;
alter table public.quality_findings add constraint quality_findings_kind_check
  check (kind in ('price_not_in_facts','term_not_in_facts','promise_for_owner','contradicts_facts','sector_map_conflict','other'));

-- 8. A sector map version is saved in one transaction: (with p_create) the map row, the old version archived, the new one
--    active. Null: p_create and the map already exists (another job made it) — nothing saved. Service role only.
create or replace function public.save_sector_map_version(p_sector_key text, p_content text, p_created_by text, p_create boolean,
  p_names jsonb, p_description text, p_template_key text)
returns integer language plpgsql security invoker set search_path = public as $$
declare v_version integer;
begin
  if p_create then
    insert into public.sector_maps(sector_key, names, description, template_key)
      values (p_sector_key, coalesce(p_names, '{}'::jsonb), p_description, p_template_key)
      on conflict (sector_key) do nothing;
    if not found then return null; end if;
  else
    perform 1 from public.sector_maps where sector_key = p_sector_key for update;
  end if;
  select coalesce(max(version), 0) + 1 into v_version from public.assistant_instructions where kind = 'sector' and sector_key = p_sector_key;
  update public.assistant_instructions set status = 'archived' where kind = 'sector' and sector_key = p_sector_key and status = 'active';
  insert into public.assistant_instructions(kind, sector_key, version, content, status, created_by)
    values ('sector', p_sector_key, v_version, p_content, 'active', p_created_by);
  return v_version;
end $$;
revoke all on function public.save_sector_map_version(text, text, text, boolean, jsonb, text, text) from public, anon, authenticated;
grant execute on function public.save_sector_map_version(text, text, text, boolean, jsonb, text, text) to service_role;

commit;
