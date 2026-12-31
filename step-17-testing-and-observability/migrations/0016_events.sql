-- 0016_events.sql
-- Step 15: transactional outbox, threshold state, and delivery tracking for
-- MCP Events (order.created, sales.threshold_reached).
--
-- Every table carries org_id and is protected by forced row-level security.
-- The connector role (used by the server) gets SELECT/INSERT/UPDATE only.
-- DELETE and TRUNCATE are revoked. The server never deletes rows and never
-- disables RLS.

-- ---------------------------------------------------------------------------
-- company_event_counters: per-company monotonic sequence / advisory lock anchor
-- ---------------------------------------------------------------------------
-- One row per company. The outbox publisher takes a row lock on this row
-- (INSERT ... ON CONFLICT DO UPDATE ... RETURNING) inside the same
-- transaction as the business change, so sequence assignment and threshold
-- checks serialize per company without blocking other companies.
create table if not exists public.company_event_counters (
  org_id        text not null primary key,
  next_sequence bigint not null default 1,
  updated_at    timestamptz not null default now()
);

alter table public.company_event_counters enable row level security;
alter table public.company_event_counters force row level security;

drop policy if exists company_event_counters_select on public.company_event_counters;
create policy company_event_counters_select on public.company_event_counters
  for select
  using (org_id = current_setting('app.tenant_id', true));

drop policy if exists company_event_counters_insert on public.company_event_counters;
create policy company_event_counters_insert on public.company_event_counters
  for insert
  with check (org_id = current_setting('app.tenant_id', true));

drop policy if exists company_event_counters_update on public.company_event_counters;
create policy company_event_counters_update on public.company_event_counters
  for update
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

revoke all on table public.company_event_counters from public;
revoke all on table public.company_event_counters from learn_mcp_connector;
grant select, insert, update on table public.company_event_counters to learn_mcp_connector;
revoke delete, truncate on table public.company_event_counters from learn_mcp_connector;

-- ---------------------------------------------------------------------------
-- event_outbox: transactional outbox (written in the same tx as the change)
-- ---------------------------------------------------------------------------
-- event_id is deterministic per upstream change (e.g. order.created:<orderId>)
-- so a retry produces the same ID and ON CONFLICT DO NOTHING drops the
-- duplicate instead of publishing it twice. The outbox row is the source of
-- truth for what happened; delivery is best-effort and driven by the queue.
create table if not exists public.event_outbox (
  org_id           text not null,
  event_id         text not null,
  event_name       text not null,
  sequence         bigint not null,
  occurred_at      timestamptz not null default now(),
  payload          jsonb not null,
  -- The step 7 tenant envelope captured at emit time (orgId, userId, requestId).
  -- Delivery re-checks current membership/role from D1; this is for audit.
  tenant_envelope  jsonb not null,
  status           text not null default 'pending'
                   check (status in ('pending', 'published', 'dead')),
  attempts         integer not null default 0 check (attempts >= 0),
  published_at     timestamptz,
  last_error       text,
  primary key (org_id, event_id)
);

create index if not exists event_outbox_org_status_seq_idx
  on public.event_outbox (org_id, status, sequence);

alter table public.event_outbox enable row level security;
alter table public.event_outbox force row level security;

drop policy if exists event_outbox_select on public.event_outbox;
create policy event_outbox_select on public.event_outbox
  for select
  using (org_id = current_setting('app.tenant_id', true));

drop policy if exists event_outbox_insert on public.event_outbox;
create policy event_outbox_insert on public.event_outbox
  for insert
  with check (org_id = current_setting('app.tenant_id', true));

drop policy if exists event_outbox_update on public.event_outbox;
create policy event_outbox_update on public.event_outbox
  for update
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

revoke all on table public.event_outbox from public;
revoke all on table public.event_outbox from learn_mcp_connector;
grant select, insert, update on table public.event_outbox to learn_mcp_connector;
revoke delete, truncate on table public.event_outbox from learn_mcp_connector;

-- ---------------------------------------------------------------------------
-- company_event_thresholds: once-per-company-per-month threshold emission
-- ---------------------------------------------------------------------------
-- Written in the same transaction as the order and the outbox row. The unique
-- key makes the "first time this month crosses the threshold" decision atomic:
-- only the first transaction that crosses inserts the row and emits the event.
create table if not exists public.company_event_thresholds (
  org_id        text not null,
  event_name    text not null,
  period_key    text not null, -- YYYY-MM
  threshold_cents integer not null check (threshold_cents >= 0),
  total_cents   integer not null check (total_cents >= 0),
  event_id      text not null,
  emitted_at    timestamptz not null default now(),
  primary key (org_id, event_name, period_key)
);

alter table public.company_event_thresholds enable row level security;
alter table public.company_event_thresholds force row level security;

drop policy if exists company_event_thresholds_select on public.company_event_thresholds;
create policy company_event_thresholds_select on public.company_event_thresholds
  for select
  using (org_id = current_setting('app.tenant_id', true));

drop policy if exists company_event_thresholds_insert on public.company_event_thresholds;
create policy company_event_thresholds_insert on public.company_event_thresholds
  for insert
  with check (org_id = current_setting('app.tenant_id', true));

drop policy if exists company_event_thresholds_update on public.company_event_thresholds;
create policy company_event_thresholds_update on public.company_event_thresholds
  for update
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

revoke all on table public.company_event_thresholds from public;
revoke all on table public.company_event_thresholds from learn_mcp_connector;
grant select, insert, update on table public.company_event_thresholds to learn_mcp_connector;
revoke delete, truncate on table public.company_event_thresholds from learn_mcp_connector;

-- ---------------------------------------------------------------------------
-- event_deliveries: per-subscription delivery tracking
-- ---------------------------------------------------------------------------
-- One row per (org, event, subscription). The queue consumer inserts/updates
-- this row; it marks delivered only after a successful 2xx webhook response or
-- a successful in-process poll handoff record. Retries are driven by the queue.
create table if not exists public.event_deliveries (
  org_id          text not null,
  event_id        text not null,
  subscription_id text not null,
  event_name      text not null,
  user_id         text not null,
  mode            text not null check (mode in ('poll', 'webhook')),
  status          text not null default 'pending'
                  check (status in ('pending', 'delivered', 'failed')),
  attempts        integer not null default 0 check (attempts >= 0),
  last_error      text,
  delivered_at    timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  primary key (org_id, event_id, subscription_id)
);

create index if not exists event_deliveries_org_sub_status_idx
  on public.event_deliveries (org_id, subscription_id, status);

alter table public.event_deliveries enable row level security;
alter table public.event_deliveries force row level security;

drop policy if exists event_deliveries_select on public.event_deliveries;
create policy event_deliveries_select on public.event_deliveries
  for select
  using (org_id = current_setting('app.tenant_id', true));

drop policy if exists event_deliveries_insert on public.event_deliveries;
create policy event_deliveries_insert on public.event_deliveries
  for insert
  with check (org_id = current_setting('app.tenant_id', true));

drop policy if exists event_deliveries_update on public.event_deliveries;
create policy event_deliveries_update on public.event_deliveries
  for update
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

revoke all on table public.event_deliveries from public;
revoke all on table public.event_deliveries from learn_mcp_connector;
grant select, insert, update on table public.event_deliveries to learn_mcp_connector;
revoke delete, truncate on table public.event_deliveries from learn_mcp_connector;
