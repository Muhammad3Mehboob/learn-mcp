-- ============================================================================
-- Migration 0013: Bulk order imports (queue producer and consumer)
-- ============================================================================
-- bulk_import_orders records an import header, one row per CSV data row and
-- one batch row per queue message in a single tenant transaction before it
-- sends any message. The database is the authoritative list of expected rows:
-- the consumer can settle every pending row for a batch even when the message
-- payload is malformed or the message is delivered more than once.
--
-- orders.import_id and orders.import_row give each imported order a natural,
-- deterministic key. The partial unique index on (org_id, import_id,
-- import_row) makes a second order for the same import row impossible at the
-- database too, while ordinary orders created by create_order keep NULL there.
--
-- All three new tables carry org_id and use forced RLS with the
-- transaction-local app.tenant_id, exactly like 0007 and 0011. The connector
-- gets SELECT, INSERT and UPDATE only: no DELETE and no TRUNCATE.
-- ============================================================================

create table if not exists public.imports (
  org_id text not null,
  import_id text not null,
  created_by text not null,
  created_at timestamptz not null default now(),
  total_rows integer not null
    check (total_rows > 0 and total_rows <= 2000),
  -- Terminal states only. While the import is active this stays 'queued';
  -- get_import_status derives queued/processing/completed from import_rows so
  -- retries can never double-count or leave a stale header.
  status text not null default 'queued'
    check (status in ('queued', 'failed', 'refused')),
  refusal_reason text
    check (refusal_reason is null or length(refusal_reason) <= 500),
  primary key (org_id, import_id)
);

create table if not exists public.import_batches (
  org_id text not null,
  import_id text not null,
  batch_number integer not null check (batch_number > 0),
  message_id text not null,
  first_row integer not null check (first_row >= 2),
  row_count integer not null check (row_count > 0 and row_count <= 50),
  status text not null default 'queued'
    check (status in ('queued', 'done', 'failed')),
  reason text check (reason is null or length(reason) <= 500),
  primary key (org_id, import_id, batch_number),
  foreign key (org_id, import_id)
    references public.imports (org_id, import_id),
  unique (org_id, import_id, message_id)
);

create table if not exists public.import_rows (
  org_id text not null,
  import_id text not null,
  -- CSV line number: the header is line 1, so the first data row is 2.
  row_number integer not null check (row_number >= 2),
  batch_number integer not null check (batch_number > 0),
  -- The customer's own reference, for reporting failures back to the admin.
  order_ref text not null check (length(order_ref) <= 200),
  status text not null default 'pending'
    check (status in ('pending', 'done', 'failed')),
  order_id text,
  reason text check (reason is null or length(reason) <= 500),
  updated_at timestamptz not null default now(),
  primary key (org_id, import_id, row_number),
  foreign key (org_id, import_id, batch_number)
    references public.import_batches (org_id, import_id, batch_number),
  foreign key (org_id, import_id)
    references public.imports (org_id, import_id)
);

create index if not exists import_rows_batch_idx
  on public.import_rows (org_id, import_id, batch_number);

alter table public.orders add column if not exists import_id text;
alter table public.orders add column if not exists import_row integer;

create unique index if not exists orders_org_import_row_unique
  on public.orders (org_id, import_id, import_row)
  where import_id is not null;

-- Forced row-level security on all three tables, same rule as 0007 and 0011.
alter table public.imports enable row level security;
alter table public.imports force row level security;
drop policy if exists tenant_isolation on public.imports;
create policy tenant_isolation on public.imports
  for all
  to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table public.import_batches enable row level security;
alter table public.import_batches force row level security;
drop policy if exists tenant_isolation on public.import_batches;
create policy tenant_isolation on public.import_batches
  for all
  to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table public.import_rows enable row level security;
alter table public.import_rows force row level security;
drop policy if exists tenant_isolation on public.import_rows;
create policy tenant_isolation on public.import_rows
  for all
  to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- New tables are not covered by 0006's grants. Start from no privileges, then
-- grant only what the producer and consumer need: read, insert and update
-- (never delete), plus explicit TRUNCATE removal because RLS does not cover it.
revoke all privileges on table
  public.imports, public.import_batches, public.import_rows
  from public, learn_mcp_connector;
grant select, insert, update on table
  public.imports, public.import_batches, public.import_rows
  to learn_mcp_connector;

do $$
begin
  execute format(
    'revoke truncate on table public.imports, public.import_batches, public.import_rows from public, learn_mcp_connector, %I',
    current_user
  );
end
$$;
