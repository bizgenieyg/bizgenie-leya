-- Persist the outcome of one upload, including uploads that produced no drafts.
alter table public.knowledge_sources add column if not exists duplicate_count integer not null default 0 check (duplicate_count >= 0);
alter table public.knowledge_audit_items add column if not exists source_id uuid references public.knowledge_sources(id) on delete set null;
create index if not exists knowledge_conflict_source on public.knowledge_audit_items(tenant_id,source_id) where check_type='conflict' and status='open';
