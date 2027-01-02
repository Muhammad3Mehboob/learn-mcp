-- 0017_event_subscriber_index.sql
-- Step 15: Neon subscriber index for event fan-out.
--
-- The per-user UserState Durable Object is the source of truth for a user's
-- subscriptions. This table is a company-scoped index so the queue consumer can
-- find candidate subscribers for a company-wide event without scanning DOs.
-- The consumer re-checks the DO subscription and current D1 membership before
-- delivery.

create table if not exists public.event_subscriber_index (
  org_id          text not null,
  event_name      text not null,
  subscription_id text not null,
  user_id         text not null,
  mode            text not null check (mode in ('poll', 'webhook')),
  target_url      text,
  min_total_cents integer,
  month           text,
  updated_at      timestamptz not null default now(),
  primary key (org_id, event_name, subscription_id)
);

create index if not exists event_subscriber_index_org_event_idx
  on public.event_subscriber_index (org_id, event_name);

alter table public.event_subscriber_index enable row level security;
alter table public.event_subscriber_index force row level security;

drop policy if exists event_subscriber_index_select on public.event_subscriber_index;
create policy event_subscriber_index_select on public.event_subscriber_index
  for select
  using (org_id = current_setting('app.tenant_id', true));

drop policy if exists event_subscriber_index_insert on public.event_subscriber_index;
create policy event_subscriber_index_insert on public.event_subscriber_index
  for insert
  with check (org_id = current_setting('app.tenant_id', true));

drop policy if exists event_subscriber_index_update on public.event_subscriber_index;
create policy event_subscriber_index_update on public.event_subscriber_index
  for update
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

drop policy if exists event_subscriber_index_delete on public.event_subscriber_index;
create policy event_subscriber_index_delete on public.event_subscriber_index
  for delete
  using (org_id = current_setting('app.tenant_id', true));

revoke all on table public.event_subscriber_index from public;
revoke all on table public.event_subscriber_index from learn_mcp_connector;
grant select, insert, update, delete on table public.event_subscriber_index to learn_mcp_connector;
revoke truncate on table public.event_subscriber_index from learn_mcp_connector;
