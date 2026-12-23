-- ============================================================================
-- Migration 0007: Forced row-level security on every business table
-- ============================================================================
-- Every business row carries org_id. These policies compare org_id with the
-- company set for the current transaction:
--
--   select set_config('app.tenant_id', $1, true)
--
-- The true argument makes the setting transaction-local, so a pooled
-- connection never carries one company's value into the next request.
--
-- current_setting('app.tenant_id', true) returns null when no company is set.
-- The comparison is then null (not true), so reads see no rows and writes are
-- refused: the policy fails closed.
--
-- FORCE makes the policy apply to the table owner too. On Neon the owner role
-- may still hold BYPASSRLS through neon_superuser; the Worker uses the
-- separately created connector role, which has no BYPASSRLS.
--
-- Policies target PUBLIC so they apply to every role, not just the connector.
-- A policy without WITH CHECK would still use USING for new rows, but both
-- clauses are written explicitly so reads and writes share one rule.
-- ============================================================================

alter table public.categories enable row level security;
alter table public.categories force row level security;
drop policy if exists tenant_isolation on public.categories;
create policy tenant_isolation on public.categories
  for all
  to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table public.customers enable row level security;
alter table public.customers force row level security;
drop policy if exists tenant_isolation on public.customers;
create policy tenant_isolation on public.customers
  for all
  to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table public.products enable row level security;
alter table public.products force row level security;
drop policy if exists tenant_isolation on public.products;
create policy tenant_isolation on public.products
  for all
  to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table public.orders enable row level security;
alter table public.orders force row level security;
drop policy if exists tenant_isolation on public.orders;
create policy tenant_isolation on public.orders
  for all
  to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table public.order_items enable row level security;
alter table public.order_items force row level security;
drop policy if exists tenant_isolation on public.order_items;
create policy tenant_isolation on public.order_items
  for all
  to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table staging.flat_sales enable row level security;
alter table staging.flat_sales force row level security;
drop policy if exists tenant_isolation on staging.flat_sales;
create policy tenant_isolation on staging.flat_sales
  for all
  to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));
