import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Pool } from "pg";
import type { QueryResult } from "pg";
import {
  A_MARKERS,
  B_MARKERS,
  CONTEXT_A,
  ORG_A,
  ORG_B,
  USER_A,
  assertNoCompanyB,
  callTool,
  createFakeOrgAdapter,
  createMutableDb,
  createTwoCompanyKv,
} from "./fixtures";
import { createTenantDbFromClient } from "../../src/tenant";
const hasTestDb = Boolean(process.env.TEST_DATABASE_URL && process.env.TEST_CONNECTOR_DATABASE_URL);


// Cross-tenant data-plane tests against the throwaway step-16-test branch.
// Company A is shared-tier and company B is dedicated-tier in D1; the data-plane
// checks run on the one test database with both orgs' rows, so forced RLS is
// exercised for real. The two-binding routing is checked in the companion file.

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const TEST_CONNECTOR_DATABASE_URL = process.env.TEST_CONNECTOR_DATABASE_URL;


let ownerPool: Pool;
let connectorPool: Pool;

const TABLES = [
  ["staging.flat_sales", "org_id"],
  ["order_items", "org_id"],
  ["orders", "org_id"],
  ["products", "org_id"],
  ["customers", "org_id"],
  ["categories", "org_id"],
  ["public.company_settings", "org_id"],
] as const;

beforeAll(async () => {
  if (!hasTestDb) return;
  ownerPool = new Pool({ connectionString: TEST_DATABASE_URL, idleTimeoutMillis: 0 });
  connectorPool = new Pool({
    connectionString: TEST_CONNECTOR_DATABASE_URL,
    idleTimeoutMillis: 0,
  });
  ownerPool.on("error", () => {});
  connectorPool.on("error", () => {});

  const role = await connectorPool.query(
    "select rolbypassrls from pg_roles where rolname = current_user"
  );
  if (role.rows[0]?.rolbypassrls !== false) {
    throw new Error("cross-tenant tests must run as learn_mcp_connector");
  }

  for (const [table, column] of TABLES) {
    await ownerPool.query(`delete from ${table} where ${column} in ($1, $2)`, [ORG_A, ORG_B]);
  }

  await ownerPool.query(
    `insert into categories (org_id, category_id, name) values
       ($1, 'cat-xt-a1', 'Tenant A'), ($2, 'cat-xt-b1', 'Tenant B')`,
    [ORG_A, ORG_B]
  );
  await ownerPool.query(
    `insert into customers (org_id, customer_id, name, email, city) values
       ($1, 'cust-xt-a1', 'Tenant A', 'a@example.test', 'City A'),
       ($2, 'cust-xt-b1', 'Tenant B', 'b@example.test', 'City B')`,
    [ORG_A, ORG_B]
  );
  await ownerPool.query(
    `insert into products (org_id, product_id, category_id, name, sku, price_cents) values
       ($1, 'prod-xt-a1', 'cat-xt-a1', 'TEN-A', 'XT-A-SKU', 1500),
       ($2, 'prod-xt-b1', 'cat-xt-b1', 'TEN-B', 'XT-B-SKU', 2500)`,
    [ORG_A, ORG_B]
  );
  await ownerPool.query(
    `insert into orders (org_id, order_id, order_date, status, customer_id) values
       ($1, 'order-xt-a1', CURRENT_DATE - interval '2 days', 'paid', 'cust-xt-a1'),
       ($2, 'order-xt-b1', CURRENT_DATE - interval '1 day', 'pending', 'cust-xt-b1')`,
    [ORG_A, ORG_B]
  );
  await ownerPool.query(
    `insert into order_items (org_id, order_id, product_id, quantity, unit_price_cents) values
       ($1, 'order-xt-a1', 'prod-xt-a1', 2, 1500),
       ($2, 'order-xt-b1', 'prod-xt-b1', 3, 2500)`,
    [ORG_A, ORG_B]
  );
  await ownerPool.query(
    `insert into staging.flat_sales
       (org_id, order_id, order_date, status, customer_id, customer_name,
        customer_email, customer_city, product_id, product_name,
        product_category, product_sku, unit_price_cents, quantity) values
       ($1, 'order-xt-a1', CURRENT_DATE - interval '2 days', 'paid',
        'cust-xt-a1', 'Tenant A', 'a@example.test', 'City A',
        'prod-xt-a1', 'TEN-A', 'Tenant A', 'XT-A-SKU', 1500, 2),
       ($2, 'order-xt-b1', CURRENT_DATE - interval '1 day', 'pending',
        'cust-xt-b1', 'Tenant B', 'b@example.test', 'City B',
        'prod-xt-b1', 'TEN-B', 'Tenant B', 'XT-B-SKU', 2500, 3)`,
    [ORG_A, ORG_B]
  );
  await ownerPool.query(
    `insert into public.company_settings
       (org_id, currency, fiscal_year_start_month, sales_threshold_cents) values
       ($1, 'USD', 1, 100), ($2, 'EUR', 7, 999999)`,
    [ORG_A, ORG_B]
  );
});

afterAll(async () => {
  if (!hasTestDb) return;
  for (const [table, column] of TABLES) {
    await ownerPool.query(`delete from ${table} where ${column} in ($1, $2)`, [ORG_A, ORG_B]);
  }
  // Pool teardown is skipped for the same reason as the other DB suites: the
  // Workers Vitest isolate is discarded after the run.
});

describe.skipIf(!hasTestDb)("company A cannot reach company B through any tool", () => {
  it.skipIf(!hasTestDb)("read tools with B's guessed IDs return no B data", async () => {
    const mockDb = createMutableDb([
      { userId: USER_A, organizationId: ORG_A, role: "admin" },
    ]);
    const { kv } = createTwoCompanyKv();
    const opts = { pool: connectorPool, db: mockDb.db, deps: { settingsKv: kv } };

    const cases: Array<[string, Record<string, unknown>]> = [
      ["describe_schema", {}],
      ["answer_business_question", { question: "recent_orders" }],
      ["answer_business_question", { question: "order_detail", order_id: "order-xt-b1" }],
      ["list_orders", {}],
      ["list_orders", { customer_id: "cust-xt-b1" }],
      ["list_orders", { product_id: "prod-xt-b1" }],
      ["get_sales_summary", { group_by: "product" }],
      ["compare_designs", { question: "orders_by_status" }],
      ["list_company_members", {}],
      ["list_my_companies", {}],
      ["get_company_settings", {}],
    ];

    for (const [name, args] of cases) {
      const res = await callTool(CONTEXT_A, name, args, opts);
      expect(res.error).toBeUndefined();
      expect(res.result?.isError).toBeFalsy();
      assertNoCompanyB(res.result);
      assertNoCompanyB(res.result?.structuredContent);
    }

    // A's own data is still visible, so the absence of B is not an empty server.
    const own = await callTool(CONTEXT_A, "answer_business_question", {
      question: "order_detail",
      order_id: "order-xt-a1",
    }, opts);
    expect(serializedText(own)).toContain("order-xt-a1");
    expect(A_MARKERS.some((m) => serializedText(own).includes(m))).toBe(true);
  });

  it.skipIf(!hasTestDb)("create_order refuses B's customer and product and writes nothing for B", async () => {
    const before = await ownerPool.query(
      "select count(*)::int as n from orders where org_id = $1",
      [ORG_B]
    );
    const res = await callTool(
      CONTEXT_A,
      "create_order",
      {
        customer_id: "cust-xt-b1",
        items: [{ product_id: "prod-xt-b1", quantity: 1 }],
      },
      { pool: connectorPool, db: createMutableDb([]).db }
    );
    expect(res.result?.isError).toBe(true);
    const after = await ownerPool.query(
      "select count(*)::int as n from orders where org_id = $1",
      [ORG_B]
    );
    expect(after.rows[0]!.n).toBe(before.rows[0]!.n);
  });

  it.skipIf(!hasTestDb)("update_company_settings for A cannot change B's row or key", async () => {
    const { kv, reads, deletes } = createTwoCompanyKv();
    const res = await callTool(
      CONTEXT_A,
      "update_company_settings",
      { currency: "CAD", sales_threshold_cents: 42 },
      { pool: connectorPool, db: createMutableDb([]).db, deps: { settingsKv: kv } }
    );
    expect(res.result?.isError).toBeFalsy();
    // An update reads the current row from Neon, not from KV; it only clears
    // the company's own cache key.
    expect(reads).toEqual([]);
    expect(deletes).toEqual([`org:${ORG_A}:settings`]);

    const bRow = await ownerPool.query(
      "select currency, sales_threshold_cents from public.company_settings where org_id = $1",
      [ORG_B]
    );
    expect(bRow.rows[0]).toEqual({ currency: "EUR", sales_threshold_cents: "999999" });
  });

  it.skipIf(!hasTestDb)("invite_member and remove_member cannot target company B", async () => {
    const { adapter, calls } = createFakeOrgAdapter();
    const db = createMutableDb([
      { userId: USER_A, organizationId: ORG_A, role: "admin" },
    ]);
    const deps = { orgAdapter: () => Promise.resolve(adapter), baseURL: "https://example.test" };

    const removal = await callTool(
      CONTEXT_A,
      "remove_member",
      { target_user_id: "user-xt-b" },
      { db: db.db, deps }
    );
    expect(removal.result?.isError).toBe(true);
    expect(removal.result?.content[0].text).toContain("not a member");
    expect(calls.some((c) => c.method === "deleteMember")).toBe(false);
    expect(
      calls.find((c) => c.method === "findMemberByOrgId")?.data
    ).toEqual({ userId: "user-xt-b", organizationId: ORG_A });

    const invite = await callTool(
      CONTEXT_A,
      "invite_member",
      { email: "b@example.test", role: "member" },
      { db: db.db, deps }
    );
    expect(invite.result?.isError).toBeFalsy();
    const created = calls.find((c) => c.method === "createInvitation")?.data as {
      invitation: { organizationId: string; email: string };
    };
    expect(created.invitation.organizationId).toBe(ORG_A);
    expect(B_MARKERS).toContain(created.invitation.email);
  });
});

describe.skipIf(!hasTestDb)("forced RLS blocks B even with the WHERE clause removed", () => {
  it.skipIf(!hasTestDb)("a transaction set to A sees only A rows when the SQL has no org_id filter", async () => {
    const client = await connectorPool.connect();
    const tenantDb = createTenantDbFromClient(client);
    try {
      const result = await tenantDb.forTenant({ orgId: ORG_A }, async (tx) => {
        const orders = (await tx.query(
          "select order_id, org_id from orders"
        )) as QueryResult;
        const customers = (await tx.query(
          "select customer_id, email from customers"
        )) as QueryResult;
        const settings = (await tx.query(
          "select org_id, currency from public.company_settings"
        )) as QueryResult;
        return { orders: orders.rows, customers: customers.rows, settings: settings.rows };
      });

      assertNoCompanyB(result);
      expect(result.orders.map((r: { order_id: string }) => r.order_id)).toEqual(["order-xt-a1"]);
      expect(result.customers.map((r: { email: string }) => r.email)).toEqual(["a@example.test"]);
      expect(result.settings.map((r: { org_id: string }) => r.org_id)).toEqual([ORG_A]);
    } finally {
      client.release();
    }
  });

  it.skipIf(!hasTestDb)("proves the fixture really contains both companies' rows", async () => {
    const res = await ownerPool.query(
      "select org_id, order_id from orders where org_id in ($1, $2) order by org_id",
      [ORG_A, ORG_B]
    );
    expect(res.rows.map((r: { org_id: string }) => r.org_id)).toEqual([ORG_A, ORG_B]);
  });
});

function serializedText(value: unknown): string {
  return JSON.stringify(value ?? null);
}
