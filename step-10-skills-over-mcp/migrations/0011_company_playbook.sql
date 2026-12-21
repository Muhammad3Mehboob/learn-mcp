-- ============================================================================
-- Migration 0011: Per-company playbook with forced row-level security
-- ============================================================================
-- One row per company holds the playbook data that the per-company
-- company-playbook skill renders: the monthly sales target in cents,
-- product terms and sign-off steps.
--
-- The Worker connects as learn_mcp_connector: SELECT, INSERT and UPDATE only,
-- with no DELETE and no TRUNCATE. Rows carry org_id and are protected by forced
-- RLS using the transaction-local `app.tenant_id`, exactly like the business
-- tables in 0007 and the settings table in 0008. A missing or wrong
-- transaction tenant sees no rows and cannot write.
--
-- product_terms and sign_off_steps are text bounded to 1000 characters.
-- monthly_sales_target_cents is bigint so targets above the int4 range remain
-- possible; values are bounded to JavaScript's safe integer range.
-- ============================================================================

create table if not exists public.company_playbook (
  org_id text primary key,
  monthly_sales_target_cents bigint not null default 0
    check (monthly_sales_target_cents >= 0 and monthly_sales_target_cents <= 9007199254740991),
  product_terms text not null default 'not set'
    check (length(product_terms) <= 1000),
  sign_off_steps text not null default 'not set'
    check (length(sign_off_steps) <= 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.company_playbook enable row level security;
alter table public.company_playbook force row level security;
drop policy if exists tenant_isolation on public.company_playbook;
create policy tenant_isolation on public.company_playbook
  for all
  to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- Start from no privileges, then grant only what the playbook tools need.
revoke all privileges on table public.company_playbook
  from public, learn_mcp_connector;
grant select, insert, update on table public.company_playbook
  to learn_mcp_connector;

-- RLS does not cover TRUNCATE, so remove it from PUBLIC, the connector and
-- the owning role on this table too.
do $$
begin
  execute format(
    'revoke truncate on table public.company_playbook from public, learn_mcp_connector, %I',
    current_user
  );
end
$$;
