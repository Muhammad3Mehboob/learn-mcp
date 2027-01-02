import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Pool } from "pg";
const hasTestDb = Boolean(process.env.TEST_DATABASE_URL && process.env.TEST_CONNECTOR_DATABASE_URL);


// Stage 5 lesson 19.10 guard checks for the checks the data matrix cannot see:
// role attributes, forced RLS policies, SECURITY DEFINER functions, views that
// skip the caller's policies, and TRUNCATE/extra privileges for either role.
// Runs against the throwaway step-16-test branch only.

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;


const BUSINESS_TABLES = [
  ["public", "categories"],
  ["public", "company_settings"],
  ["public", "customers"],
  ["public", "products"],
  ["public", "orders"],
  ["public", "order_items"],
  ["public", "policy_documents"],
  ["public", "policy_passages"],
  ["public", "report_pages"],
  ["public", "report_run_orders"],
  ["public", "reports"],
  ["staging", "flat_sales"],
] as const;

let ownerPool: Pool;

beforeAll(() => {
  if (!hasTestDb) return;
  ownerPool = new Pool({
    connectionString: TEST_DATABASE_URL,
    idleTimeoutMillis: 0,
  });
  ownerPool.on("error", () => {});
});

afterAll(async () => {
  if (!hasTestDb) return;
  // Pool teardown is intentionally skipped in the Workers Vitest runtime; see
  // tests/sales.test.ts. The worker isolate is discarded after the run.
});

describe.skipIf(!hasTestDb)("least-privilege role and schema grants", () => {
  it.skipIf(!hasTestDb)("learn_mcp_connector cannot bypass RLS, inherit it, or create schema objects", async () => {
    const roleRes = await ownerPool.query(
      `select rolname, rolcanlogin, rolbypassrls, rolsuper, rolinherit,
              rolcreatedb, rolcreaterole, rolreplication
       from pg_roles
       where rolname = 'learn_mcp_connector'`
    );
    expect(roleRes.rows).toEqual([
      {
        rolname: "learn_mcp_connector",
        rolcanlogin: true,
        rolbypassrls: false,
        rolsuper: false,
        rolinherit: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolreplication: false,
      },
    ]);

    const inheritedBypass = await ownerPool.query(
      `select g.rolname
       from pg_auth_members am
       join pg_roles m on m.oid = am.member
       join pg_roles g on g.oid = am.roleid
       where m.rolname = 'learn_mcp_connector' and g.rolbypassrls`
    );
    expect(inheritedBypass.rows).toEqual([]);

    const schemaRes = await ownerPool.query(
      `select
         has_schema_privilege('learn_mcp_connector', 'public', 'USAGE') as public_usage,
         has_schema_privilege('learn_mcp_connector', 'public', 'CREATE') as public_create,
         has_schema_privilege('learn_mcp_connector', 'staging', 'USAGE') as staging_usage,
         has_schema_privilege('learn_mcp_connector', 'staging', 'CREATE') as staging_create`
    );
    expect(schemaRes.rows[0]).toEqual({
      public_usage: true,
      public_create: false,
      staging_usage: true,
      staging_create: false,
    });
  });

  it.skipIf(!hasTestDb)("connector has only the grants each tool needs: reads, order inserts, settings upserts and policy writes", async () => {
    const grants = await ownerPool.query(
      `select table_schema, table_name, privilege_type
       from information_schema.role_table_grants
       where grantee = 'learn_mcp_connector'
         and table_schema in ('public', 'staging')
       order by table_schema, table_name, privilege_type`
    );
    expect(
      grants.rows.map(
        (r: { table_schema: string; table_name: string; privilege_type: string }) =>
          `${r.table_schema}.${r.table_name}:${r.privilege_type}`
      )
    ).toEqual([
      "public.categories:SELECT",
      "public.company_event_counters:INSERT",
      "public.company_event_counters:SELECT",
      "public.company_event_counters:UPDATE",
      "public.company_event_thresholds:INSERT",
      "public.company_event_thresholds:SELECT",
      "public.company_event_thresholds:UPDATE",
      "public.company_playbook:INSERT",
      "public.company_playbook:SELECT",
      "public.company_playbook:UPDATE",
      "public.company_settings:INSERT",
      "public.company_settings:SELECT",
      "public.company_settings:UPDATE",
      "public.customers:SELECT",
      "public.event_deliveries:INSERT",
      "public.event_deliveries:SELECT",
      "public.event_deliveries:UPDATE",
      "public.event_outbox:INSERT",
      "public.event_outbox:SELECT",
      "public.event_outbox:UPDATE",
      "public.event_subscriber_index:DELETE",
      "public.event_subscriber_index:INSERT",
      "public.event_subscriber_index:SELECT",
      "public.event_subscriber_index:UPDATE",
      "public.import_batches:INSERT",
      "public.import_batches:SELECT",
      "public.import_batches:UPDATE",
      "public.import_rows:INSERT",
      "public.import_rows:SELECT",
      "public.import_rows:UPDATE",
      "public.imports:INSERT",
      "public.imports:SELECT",
      "public.imports:UPDATE",
      "public.order_items:INSERT",
      "public.order_items:SELECT",
      "public.orders:INSERT",
      "public.orders:SELECT",
      "public.policy_documents:DELETE",
      "public.policy_documents:INSERT",
      "public.policy_documents:SELECT",
      "public.policy_documents:UPDATE",
      "public.policy_passages:DELETE",
      "public.policy_passages:INSERT",
      "public.policy_passages:SELECT",
      "public.policy_passages:UPDATE",
      "public.products:SELECT",
      "public.report_pages:INSERT",
      "public.report_pages:SELECT",
      "public.report_pages:UPDATE",
      "public.report_run_orders:INSERT",
      "public.report_run_orders:SELECT",
      "public.report_run_orders:UPDATE",
      "public.reports:INSERT",
      "public.reports:SELECT",
      "public.reports:UPDATE",
      "staging.flat_sales:SELECT",
    ]);

    const migrations = await ownerPool.query(
      `select
         has_table_privilege('learn_mcp_connector', 'public.schema_migrations', 'SELECT') as s,
         has_table_privilege('learn_mcp_connector', 'public.schema_migrations', 'INSERT') as i,
         has_table_privilege('learn_mcp_connector', 'public.schema_migrations', 'UPDATE') as u,
         has_table_privilege('learn_mcp_connector', 'public.schema_migrations', 'DELETE') as d,
         has_table_privilege('learn_mcp_connector', 'public.schema_migrations', 'TRUNCATE') as t`
    );
    expect(migrations.rows[0]).toEqual({
      s: false,
      i: false,
      u: false,
      d: false,
      t: false,
    });
  });
});

describe.skipIf(!hasTestDb)("forced row-level security on every business table", () => {
  it.each(BUSINESS_TABLES)(
    "%s.%s has RLS enabled, forced, and an org_id policy with USING and WITH CHECK",
    async (schema, table) => {
      const tableRes = await ownerPool.query(
        `select c.relrowsecurity, c.relforcerowsecurity,
                pg_get_userbyid(c.relowner) as owner
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = $1 and c.relname = $2 and c.relkind = 'r'`,
        [schema, table]
      );
      expect(tableRes.rows).toHaveLength(1);
      expect(tableRes.rows[0].relrowsecurity).toBe(true);
      expect(tableRes.rows[0].relforcerowsecurity).toBe(true);
      expect(tableRes.rows[0].owner).toBe("neondb_owner");

      const policies = await ownerPool.query(
        `select policyname, roles::text as roles, cmd, qual, with_check
         from pg_policies
         where schemaname = $1 and tablename = $2
         order by policyname`,
        [schema, table]
      );
      expect(policies.rows).toHaveLength(1);
      const policy = policies.rows[0];
      expect(policy.policyname).toBe("tenant_isolation");
      expect(policy.roles).toBe("{public}");
      expect(policy.cmd).toBe("ALL");
      expect(policy.qual).toContain("org_id");
      expect(policy.qual).toContain("current_setting");
      expect(policy.qual).toContain("app.tenant_id");
      expect(policy.with_check).toContain("org_id");
      expect(policy.with_check).toContain("current_setting");
      expect(policy.with_check).toContain("app.tenant_id");
      // A WITH CHECK of literal true lets a tool write another company's row.
      expect(String(policy.with_check).trim()).not.toBe("true");
      expect(String(policy.with_check).trim()).not.toBe("(true)");
    }
  );
});

describe.skipIf(!hasTestDb)("gaps row-level security does not cover", () => {
  it.skipIf(!hasTestDb)("has no SECURITY DEFINER function outside system schemas", async () => {
    const res = await ownerPool.query(
      `select n.nspname, p.proname
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
       where n.nspname not like 'pg_%'
         and n.nspname <> 'information_schema'
         and p.prosecdef
       order by n.nspname, p.proname`
    );
    expect(res.rows).toEqual([]);
  });

  it.skipIf(!hasTestDb)("has no materialized views and no public/staging view without security_invoker", async () => {
    const res = await ownerPool.query(
      `select n.nspname, c.relname, c.relkind,
              coalesce(array_to_string(c.reloptions, ','), '') as options
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       where n.nspname in ('public', 'staging')
         and c.relkind in ('v', 'm')
       order by n.nspname, c.relname`
    );
    for (const row of res.rows) {
      expect(row.relkind).not.toBe("m");
      expect(String(row.options)).toMatch(/security_invoker=(true|on)/);
    }
  });

  it.skipIf(!hasTestDb)("revokes TRUNCATE on every business table from PUBLIC, the connector and the owner", async () => {
    for (const [schema, table] of BUSINESS_TABLES) {
      const res = await ownerPool.query(
        `select
           has_table_privilege(current_user, quote_ident($1) || '.' || quote_ident($2), 'TRUNCATE') as owner_truncate,
           has_table_privilege('learn_mcp_connector', quote_ident($1) || '.' || quote_ident($2), 'TRUNCATE') as connector_truncate,
           has_table_privilege('public', quote_ident($1) || '.' || quote_ident($2), 'TRUNCATE') as public_truncate`,
        [schema, table]
      );
      expect(res.rows[0]).toEqual({
        owner_truncate: false,
        connector_truncate: false,
        public_truncate: false,
      });
    }
  });
});
