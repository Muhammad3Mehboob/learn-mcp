-- ============================================================================
-- Migration 0014: Sales reports built by a Cloudflare Workflow
-- ============================================================================
-- reports is one row per report run. start_sales_report inserts it as queued;
-- the generate-sales-report Workflow owns its progress and final result.
--
-- report_run_orders is the run's frozen worklist. The freeze step writes one
-- row per matching order, with its page number, in a single transaction.
-- Later new orders are not in this table, so they cannot shift, repeat or
-- skip a page while the Workflow is reading.
--
-- report_pages stores one page's partial totals. A page step upserts its row
-- on (org_id, run_id, page_number), so a retry overwrites the same totals
-- instead of adding to them. The combine step sums these rows.
--
-- All three tables carry org_id and use forced RLS with the transaction-local
-- app.tenant_id, exactly like 0007, 0011 and 0013. The connector gets SELECT,
-- INSERT and UPDATE only: no DELETE and no TRUNCATE.
-- ============================================================================

create table if not exists public.reports (
  org_id text not null,
  run_id text not null
    check (length(run_id) between 1 and 100),
  created_by text not null,
  report_year integer not null
    check (report_year between 2000 and 2100),
  status text not null default 'queued'
    check (status in (
      'queued', 'running', 'awaiting_approval',
      'published', 'refused', 'failed'
    )),
  -- The Workflow status API does not expose the current step, so each step
  -- saves a short marker here as it makes progress.
  current_step text not null default 'queued',
  failed_step text check (failed_step is null or length(failed_step) <= 256),
  reason text check (reason is null or length(reason) <= 500),
  -- Frozen worklist cursor. snapshot_ready flips to true in the same
  -- transaction that writes report_run_orders, so a retry never builds a
  -- second worklist.
  snapshot_ready boolean not null default false,
  snapshot_at timestamptz,
  order_count integer check (order_count is null or order_count >= 0),
  page_count integer
    check (page_count is null or page_count between 0 and 500),
  pages_done integer not null default 0
    check (pages_done >= 0 and (page_count is null or pages_done <= page_count)),
  total_cents bigint check (total_cents is null or total_cents >= 0),
  monthly_totals jsonb,
  product_totals jsonb,
  customer_totals jsonb,
  approved_by text,
  approved_at timestamptz,
  published_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (org_id, run_id),
  check (status <> 'failed' or (failed_step is not null and reason is not null)),
  check (status not in ('refused', 'failed') or reason is not null)
);

create table if not exists public.report_run_orders (
  org_id text not null,
  run_id text not null,
  order_id text not null,
  page_number integer not null check (page_number > 0),
  primary key (org_id, run_id, order_id),
  foreign key (org_id, run_id)
    references public.reports (org_id, run_id)
);

create index if not exists report_run_orders_page_idx
  on public.report_run_orders (org_id, run_id, page_number);

create table if not exists public.report_pages (
  org_id text not null,
  run_id text not null,
  page_number integer not null check (page_number > 0),
  order_count integer not null check (order_count >= 0),
  line_count integer not null check (line_count >= 0),
  total_cents bigint not null check (total_cents >= 0),
  -- Objects keyed by month (YYYY-MM), product_id and customer_id. The values
  -- carry that page's partial totals; combine sums them in SQL.
  monthly jsonb not null,
  products jsonb not null,
  customers jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (org_id, run_id, page_number),
  foreign key (org_id, run_id)
    references public.reports (org_id, run_id)
);

-- Forced row-level security on all three tables, same rule as 0007, 0011
-- and 0013.
alter table public.reports enable row level security;
alter table public.reports force row level security;
drop policy if exists tenant_isolation on public.reports;
create policy tenant_isolation on public.reports
  for all
  to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table public.report_run_orders enable row level security;
alter table public.report_run_orders force row level security;
drop policy if exists tenant_isolation on public.report_run_orders;
create policy tenant_isolation on public.report_run_orders
  for all
  to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table public.report_pages enable row level security;
alter table public.report_pages force row level security;
drop policy if exists tenant_isolation on public.report_pages;
create policy tenant_isolation on public.report_pages
  for all
  to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- New tables are not covered by 0006's grants. Start from no privileges, then
-- grant only what the Workflow and status tools need: read, insert and update
-- (never delete), plus explicit TRUNCATE removal because RLS does not cover it.
revoke all privileges on table
  public.reports, public.report_run_orders, public.report_pages
  from public, learn_mcp_connector;
grant select, insert, update on table
  public.reports, public.report_run_orders, public.report_pages
  to learn_mcp_connector;

do $$
begin
  execute format(
    'revoke truncate on table public.reports, public.report_run_orders, public.report_pages from public, learn_mcp_connector, %I',
    current_user
  );
end
$$;
