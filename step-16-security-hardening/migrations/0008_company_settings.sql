-- ============================================================================
-- Migration 0008: Per-company settings with forced row-level security
-- ============================================================================
-- One row per company holds the settings read by the get_company_settings and
-- update_company_settings tools:
--
--   currency                 ISO 4217 three-letter uppercase code (for example USD)
--   fiscal_year_start_month  1..12 (1 = January)
--   sales_threshold_cents    non-negative integer amount in cents
--
-- The Worker connects as learn_mcp_connector: SELECT, INSERT and UPDATE only,
-- with no DELETE and no TRUNCATE. Rows carry org_id and are protected by forced
-- RLS using the transaction-local `app.tenant_id`, exactly like the business
-- tables in 0007. A missing or wrong transaction tenant sees no rows and cannot
-- write.
--
-- sales_threshold_cents is bigint so thresholds above the int4 range remain
-- possible; values are bounded to JavaScript's safe integer range.
-- ============================================================================

create table if not exists public.company_settings (
  org_id text primary key,
  currency text not null default 'USD'
    check (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month integer not null default 1
    check (fiscal_year_start_month between 1 and 12),
  sales_threshold_cents bigint not null default 0
    check (sales_threshold_cents >= 0 and sales_threshold_cents <= 9007199254740991),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.company_settings enable row level security;
alter table public.company_settings force row level security;
drop policy if exists tenant_isolation on public.company_settings;
create policy tenant_isolation on public.company_settings
  for all
  to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- Start from no privileges, then grant only what the settings tools need.
revoke all privileges on table public.company_settings
  from public, learn_mcp_connector;
grant select, insert, update on table public.company_settings
  to learn_mcp_connector;

-- RLS does not cover TRUNCATE, so remove it from PUBLIC, the connector and
-- the owning role on this table too.
do $$
begin
  execute format(
    'revoke truncate on table public.company_settings from public, learn_mcp_connector, %I',
    current_user
  );
end
$$;
