-- ============================================================================
-- Migration 0006: Least-privilege connector role and grants
-- ============================================================================
-- The Worker connects through Cloudflare Hyperdrive as the connector role.
-- This role can read the business tables and add orders/order_items only.
-- It cannot change the schema, update/delete rows, truncate, or bypass RLS.
--
-- The role is created here in SQL, not in the Neon console or API: roles made
-- through the console/API join neon_superuser and inherit BYPASSRLS, which
-- skips row-level security. Its password is deliberately not set here; set it
-- out of band from a git-ignored value so no secret is committed.
--
-- The owner role keeps schema/migration rights. TRUNCATE is revoked from both
-- the owner and the connector because row-level security does not apply to
-- TRUNCATE.
-- ============================================================================

-- Create the connector role once. On Neon, CREATEROLE can create a role with
-- NOBYPASSRLS, but altering that attribute later requires a superuser, so
-- verify attributes rather than trying to ALTER an existing role.
do $$
declare
  r record;
begin
  if not exists (select 1 from pg_roles where rolname = 'learn_mcp_connector') then
    create role learn_mcp_connector
      login
      nobypassrls
      nosuperuser
      nocreatedb
      nocreaterole
      noreplication
      noinherit;
  end if;

  select rolcanlogin, rolbypassrls, rolsuper, rolcreatedb, rolcreaterole,
         rolreplication, rolinherit
    into r
    from pg_roles
   where rolname = 'learn_mcp_connector';

  if r.rolcanlogin is not true
     or r.rolbypassrls is true
     or r.rolsuper is true
     or r.rolcreatedb is true
     or r.rolcreaterole is true
     or r.rolreplication is true
     or r.rolinherit is true then
    raise exception
      'learn_mcp_connector exists with unexpected attributes; expected LOGIN, NOINHERIT, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION, NOBYPASSRLS';
  end if;
end
$$;

-- Refuse to continue if the connector inherits BYPASSRLS through a role
-- membership. That would make every policy unenforced for the Worker.
do $$
begin
  if exists (
    select 1
    from pg_auth_members m
    join pg_roles member_role on member_role.oid = m.member
    join pg_roles granted_role on granted_role.oid = m.roleid
    where member_role.rolname = 'learn_mcp_connector'
      and granted_role.rolbypassrls
  ) then
    raise exception
      'learn_mcp_connector inherits BYPASSRLS from another role; revoke that membership before applying 0006';
  end if;
end
$$;

-- Schema access: resolve objects, but never create objects.
revoke create on schema public, staging from public, learn_mcp_connector;
revoke all privileges on schema public, staging from learn_mcp_connector;
grant usage on schema public to learn_mcp_connector;
-- compare_designs reads staging.flat_sales, so staging needs USAGE + SELECT.
grant usage on schema staging to learn_mcp_connector;

-- Start from no table, sequence or function access, then grant only what the
-- current tools use.
revoke all privileges on all tables in schema public from public, learn_mcp_connector;
revoke all privileges on all tables in schema staging from public, learn_mcp_connector;
revoke all privileges on all sequences in schema public from public, learn_mcp_connector;
revoke all privileges on all sequences in schema staging from public, learn_mcp_connector;
revoke execute on all functions in schema public from public, learn_mcp_connector;
revoke execute on all functions in schema staging from public, learn_mcp_connector;

-- Read-only tools and input checks.
grant select on table
  public.categories,
  public.customers,
  public.products,
  public.orders,
  public.order_items
to learn_mcp_connector;

-- compare_designs only reads the teaching table.
grant select on table staging.flat_sales to learn_mcp_connector;

-- create_order inserts only these two tables. It copies prices server-side
-- from products; no UPDATE or DELETE is granted to the connector.
grant insert on table public.orders, public.order_items to learn_mcp_connector;

-- schema_migrations stays owner-only (it is covered by the revokes above, but
-- make that explicit).
revoke all privileges on table public.schema_migrations from public, learn_mcp_connector;

-- RLS does not cover TRUNCATE, so remove it from PUBLIC, the connector and
-- the executing owner on every business table.
do $$
declare
  t record;
begin
  for t in
    select * from (values
      ('public', 'categories'),
      ('public', 'customers'),
      ('public', 'products'),
      ('public', 'orders'),
      ('public', 'order_items'),
      ('staging', 'flat_sales')
    ) as business_tables(schema_name, table_name)
  loop
    execute format(
      'revoke truncate on table %I.%I from public, learn_mcp_connector, %I',
      t.schema_name, t.table_name, current_user
    );
  end loop;
end
$$;

-- Future objects created by the owner must be granted explicitly in the
-- migration that adds them, rather than inheriting broad access.
alter default privileges in schema public revoke all on tables from public, learn_mcp_connector;
alter default privileges in schema staging revoke all on tables from public, learn_mcp_connector;
alter default privileges in schema public revoke execute on functions from public, learn_mcp_connector;
alter default privileges in schema staging revoke execute on functions from public, learn_mcp_connector;
