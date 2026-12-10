-- Z23: the two replies of a weak/bad dialog (the client's first message and the assistant's reply it stopped at), kept
-- for the operator's review for quality_samples_retention_days (operator setting, default 90). Personal data is replaced
-- by the model in the nightly review call ([имя] / [телефон] / [адрес] / [здоровье]). Operator data: no access for
-- cabinet users (service_role only), like sector_maps.
create table if not exists public.dialog_quality_samples (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  report_date date not null,
  language text check (language is null or language in ('he', 'ru', 'en')),
  quality text not null check (quality in ('weak', 'bad')),
  issue text not null check (issue in ('dead_end_after_reply', 'not_answered', 'repeated', 'bureaucratic', 'own_opinion', 'other')),
  client_text text check (client_text is null or length(client_text) <= 1000),
  reply_text text check (reply_text is null or length(reply_text) <= 1000),
  created_at timestamptz not null default now(),
  unique (conversation_id, report_date)
);
create index if not exists dialog_quality_samples_tenant_created_idx on public.dialog_quality_samples(tenant_id, created_at);
alter table public.dialog_quality_samples enable row level security;
revoke all on public.dialog_quality_samples from anon, authenticated;
grant select, insert, update, delete on public.dialog_quality_samples to service_role;

