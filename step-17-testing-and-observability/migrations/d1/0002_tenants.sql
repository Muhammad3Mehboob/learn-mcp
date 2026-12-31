-- ============================================================================
-- D1 control-plane migration 0002: tenants routing table
-- ============================================================================
-- Lives in the auth/control-plane D1 database, beside organization and member.
-- The router reads it before opening any Neon connection.
--
-- Store only the Hyperdrive binding NAME, never a connection string, password
-- or secret. Shared-tier companies always use HYPERDRIVE; enterprise companies
-- use their own dedicated Hyperdrive binding (for example HYPERDRIVE_ENTERPRISE).
-- A missing row fails closed in resolveTenantContext; there is no fallback.
-- ============================================================================

create table if not exists tenants (
  org_id text not null primary key,
  tier text not null check (tier in ('shared', 'enterprise')),
  database_binding text not null check (length(trim(database_binding)) > 0),
  created_at text not null default (datetime('now')),
  updated_at text not null default (datetime('now')),
  check (
    (tier = 'shared' and database_binding = 'HYPERDRIVE')
    or (tier = 'enterprise' and database_binding <> 'HYPERDRIVE')
  )
);

create index if not exists idx_tenants_database_binding
  on tenants (database_binding);

-- Backfill existing companies as shared-tier. New personal companies get
-- their tenants row in the Better Auth user.create.after hook.
insert or ignore into tenants (org_id, tier, database_binding, created_at, updated_at)
select id, 'shared', 'HYPERDRIVE', coalesce(createdAt, datetime('now')), coalesce(createdAt, datetime('now'))
from organization;
