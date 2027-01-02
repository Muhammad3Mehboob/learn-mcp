import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Pool } from "pg";
import { buildMcpHandler, type MCPAuthContext } from "../src/index";
import { createMemoryUserState } from "./helpers/memory-user-state";
const hasTestDb = Boolean(process.env.TEST_DATABASE_URL && process.env.TEST_CONNECTOR_DATABASE_URL);


// Stage 5 query audit.
//
// The data matrix runs as learn_mcp_connector, so row-level security hides
// another company's rows even if a tool query forgets its org_id filter. This
// audit runs the same tool queries through the owner role (verified to have
// BYPASSRLS) on the throwaway step-16-test branch. With the policy out of the
// way, only an explicit org_id filter in the SQL keeps Org B's rows out. That
// is what catches a planted query with no org_id in its WHERE clause.

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;


const ORG_A = "org-audit-a";
const ORG_B = "org-audit-b";

const ORG_B_FORBIDDEN = [
  ORG_B,
  "Audit B",
  "AUD-B",
  "audit-b@example.test",
  "Audit City B",
  "cat-audit-b1",
  "cust-audit-b1",
  "prod-audit-b1",
  "prod-audit-b2",
  "order-audit-b1",
];

let ownerPool: Pool;

async function cleanFixture(): Promise<void> {
  for (const [table, col] of [
    ["staging.flat_sales", "org_id"],
    ["order_items", "org_id"],
    ["orders", "org_id"],
    ["products", "org_id"],
    ["customers", "org_id"],
    ["categories", "org_id"],
  ] as const) {
    await ownerPool.query(`delete from ${table} where ${col} in ($1, $2)`, [
      ORG_A,
      ORG_B,
    ]);
  }
}

beforeAll(async () => {
  if (!hasTestDb) return;
  ownerPool = new Pool({
    connectionString: TEST_DATABASE_URL,
    idleTimeoutMillis: 0,
  });
  // Absorb idle-socket errors so a dropped Neon connection never surfaces an
  // unhandled rejection (and its raw connection parameters) during tests.
  ownerPool.on("error", () => {});

  const roleRes = await ownerPool.query(
    "select current_user as role, rolbypassrls from pg_roles where rolname = current_user"
  );
  if (roleRes.rows[0]?.rolbypassrls !== true) {
    throw new Error(
      "TEST_DATABASE_URL must connect as a role with BYPASSRLS for the query audit"
    );
  }

  await cleanFixture();

  await ownerPool.query(
    `insert into categories (org_id, category_id, name) values
     ($1, 'cat-audit-a1', 'Audit A Category'),
     ($2, 'cat-audit-b1', 'Audit B Category')`,
    [ORG_A, ORG_B]
  );

  await ownerPool.query(
    `insert into customers (org_id, customer_id, name, email, city) values
     ($1, 'cust-audit-a1', 'Audit A Customer', 'audit-a@example.test', 'Audit City A'),
     ($2, 'cust-audit-b1', 'Audit B Customer', 'audit-b@example.test', 'Audit City B')`,
    [ORG_A, ORG_B]
  );

  await ownerPool.query(
    `insert into products (org_id, product_id, category_id, name, sku, price_cents) values
     ($1, 'prod-audit-a1', 'cat-audit-a1', 'Audit A Product', 'AUD-A-SKU', 1300),
     ($2, 'prod-audit-b1', 'cat-audit-b1', 'Audit B Product', 'AUD-B-SKU', 2700),
     ($2, 'prod-audit-b2', 'cat-audit-b1', 'Audit B Unordered', 'AUD-B-UNORD', 500)`,
    [ORG_A, ORG_B]
  );

  await ownerPool.query(
    `insert into orders (org_id, order_id, order_date, status, customer_id) values
     ($1, 'order-audit-a1', CURRENT_DATE - interval '3 days', 'paid', 'cust-audit-a1'),
     ($2, 'order-audit-b1', CURRENT_DATE - interval '1 day', 'pending', 'cust-audit-b1')`,
    [ORG_A, ORG_B]
  );

  await ownerPool.query(
    `insert into order_items (org_id, order_id, product_id, quantity, unit_price_cents) values
     ($1, 'order-audit-a1', 'prod-audit-a1', 2, 1300),
     ($2, 'order-audit-b1', 'prod-audit-b1', 4, 2700)`,
    [ORG_A, ORG_B]
  );

  await ownerPool.query(
    `insert into staging.flat_sales
     (org_id, order_id, order_date, status, customer_id, customer_name,
      customer_email, customer_city, product_id, product_name,
      product_category, product_sku, unit_price_cents, quantity) values
     ($1, 'order-audit-a1', CURRENT_DATE - interval '3 days', 'paid',
      'cust-audit-a1', 'Audit A Customer', 'audit-a@example.test', 'Audit City A',
      'prod-audit-a1', 'Audit A Product', 'Audit A Category', 'AUD-A-SKU', 1300, 2),
     ($2, 'order-audit-b1', CURRENT_DATE - interval '1 day', 'pending',
      'cust-audit-b1', 'Audit B Customer', 'audit-b@example.test', 'Audit City B',
      'prod-audit-b1', 'Audit B Product', 'Audit B Category', 'AUD-B-SKU', 2700, 4)`,
    [ORG_A, ORG_B]
  );
});

afterAll(async () => {
  if (!hasTestDb) return;
  if (ownerPool) await cleanFixture();
});

function createMockDB(): D1Database {
  const memberships = [
    { userId: "user-audit-a", orgId: ORG_A, role: "admin" },
    { userId: "user-audit-b", orgId: ORG_B, role: "admin" },
  ];
  let boundParams: unknown[] = [];
  const stmt = {
    bind: (...params: unknown[]) => {
      boundParams = params;
      return stmt;
    },
    all: async () => {
      const [orgId] = boundParams as [string];
      return {
        results: memberships
          .filter((m) => m.orgId === orgId)
          .map((m) => ({ userId: m.userId, role: m.role })),
      };
    },
    first: async () => {
      const [userId, orgId] = boundParams as [string, string];
      return (
        memberships.find((m) => m.userId === userId && m.orgId === orgId) ?? null
      );
    },
    run: async () => ({}),
  };
  return {
    prepare: () => stmt,
    batch: async () => [],
    exec: async () => ({}),
    dump: async () => ({}),
    funcs: {} as never,
    pragma: async () => ({}),
    snapshot: () => ({ prepare: () => stmt }),
  } as unknown as D1Database;
}

function parseMcpResponse(body: string): any {
  if (body.includes("data: ")) {
    const line = body.split("\n").find((l) => l.trim().startsWith("data: "));
    return line
      ? JSON.parse(line.trim().slice(6))
      : { error: { code: -32603, message: "No data line" } };
  }
  return JSON.parse(body);
}

const CONTEXT_A: MCPAuthContext = {
  userId: "user-audit-a",
  orgId: ORG_A,
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};

let nextRequestId = 1;

async function callTool(name: string, args: Record<string, unknown> = {}): Promise<any> {
  // The owner Pool has BYPASSRLS, so every SQL query must carry its own
  // org_id filter to keep ORG_B's rows out of ORG_A's answer.
  const handler = buildMcpHandler(CONTEXT_A, ownerPool, createMockDB(), {
    userState: createMemoryUserState().userState,
  });
  const res = await handler(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Host: "localhost",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextRequestId++,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    {} as never,
    {} as never
  );
  const body = parseMcpResponse(await res.text());
  expect(body.error).toBeUndefined();
  expect(body.result).toBeDefined();
  return body.result;
}

function expectNoOrgB(data: unknown): void {
  const text = JSON.stringify(data);
  for (const forbidden of ORG_B_FORBIDDEN) {
    expect(text).not.toContain(forbidden);
  }
}

describe.skipIf(!hasTestDb)("query audit: business queries filter org_id without help from RLS", () => {
  it.skipIf(!hasTestDb)("confirms this connection bypasses RLS and can see both companies directly", async () => {
    const res = await ownerPool.query(
      `select distinct org_id from orders
       where org_id = any($1::text[])
       order by org_id`,
      [[ORG_A, ORG_B]]
    );
    expect(res.rows.map((r: { org_id: string }) => r.org_id)).toEqual([
      ORG_A,
      ORG_B,
    ]);
  });

  it.skipIf(!hasTestDb)("answer_business_question filters org_id in every one of its ten queries", async () => {
    const questions: Array<[string, Record<string, unknown>?]> = [
      ["top_customers_by_spend", {}],
      ["top_products_by_revenue", {}],
      ["monthly_sales_trend", {}],
      ["orders_by_status", {}],
      ["customers_by_city", {}],
      ["order_detail", { order_id: "order-audit-a1" }],
      ["products_never_ordered", {}],
      ["recent_orders", {}],
      ["sales_by_category", {}],
      ["customer_order_summary", {}],
    ];

    for (const [question, extra] of questions) {
      const result = await callTool("answer_business_question", {
        question,
        ...extra,
      });
      expect(result.isError).toBeFalsy();
      expectNoOrgB(result);
    }

    const ownDetail = await callTool("answer_business_question", {
      question: "order_detail",
      order_id: "order-audit-a1",
    });
    expect(ownDetail.structuredContent.rowCount).toBe(1);

    // Without RLS, the WHERE clause itself must hide Org B's order id.
    const foreignDetail = await callTool("answer_business_question", {
      question: "order_detail",
      order_id: "order-audit-b1",
    });
    expect(foreignDetail.isError).toBeFalsy();
    expect(foreignDetail.structuredContent.rowCount).toBe(0);
    expectNoOrgB(foreignDetail);

    const neverOrdered = await callTool("answer_business_question", {
      question: "products_never_ordered",
    });
    expect(neverOrdered.isError).toBeFalsy();
    expectNoOrgB(neverOrdered); // Org B's unordered product must not appear.
  });

  it.skipIf(!hasTestDb)("compare_designs filters org_id in every flat and normalized query", async () => {
    const questions = [
      "top_customers_by_spend",
      "top_products_by_revenue",
      "monthly_sales_trend",
      "orders_by_status",
      "customers_by_city",
      "products_never_ordered",
      "recent_orders",
      "sales_by_category",
      "customer_order_summary",
    ];
    for (const question of questions) {
      const result = await callTool("compare_designs", { question });
      expect(result.isError).toBeFalsy();
      expectNoOrgB(result);
    }
  });

  it.skipIf(!hasTestDb)("list_orders filters org_id in its own query", async () => {
    const result = await callTool("list_orders", { limit: 10 });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.count).toBe(1);
    expect(result.structuredContent.orders[0].order_id).toBe("order-audit-a1");
    expectNoOrgB(result);

    const foreignCustomer = await callTool("list_orders", {
      customer_id: "cust-audit-b1",
    });
    expect(foreignCustomer.isError).toBeFalsy();
    expect(foreignCustomer.structuredContent.orders).toEqual([]);

    const foreignProduct = await callTool("list_orders", {
      product_id: "prod-audit-b1",
    });
    expect(foreignProduct.isError).toBeFalsy();
    expect(foreignProduct.structuredContent.orders).toEqual([]);
  });

  it.skipIf(!hasTestDb)("get_sales_summary filters org_id for month, product and customer", async () => {
    const month = await callTool("get_sales_summary", { group_by: "month" });
    expect(month.isError).toBeFalsy();
    expect(month.structuredContent.rows).toEqual([
      expect.objectContaining({ total_cents: 2600, order_count: 1 }),
    ]);
    expectNoOrgB(month);

    const product = await callTool("get_sales_summary", {
      group_by: "product",
    });
    expect(product.isError).toBeFalsy();
    expect(product.structuredContent.rows).toEqual([
      {
        product: "Audit A Product",
        sku: "AUD-A-SKU",
        category: "Audit A Category",
        revenue_cents: 2600,
        units_sold: 2,
      },
    ]);
    expectNoOrgB(product);

    const customer = await callTool("get_sales_summary", {
      group_by: "customer",
    });
    expect(customer.isError).toBeFalsy();
    expect(customer.structuredContent.rows).toEqual([
      {
        customer: "Audit A Customer",
        city: "Audit City A",
        order_count: 1,
        total_cents: 2600,
      },
    ]);
    expectNoOrgB(customer);
  });

  it.skipIf(!hasTestDb)("create_order filters org_id in its customer and product lookups", async () => {
    const foreignCustomer = await callTool("create_order", {
      customer_id: "cust-audit-b1",
      items: [{ product_id: "prod-audit-a1", quantity: 1 }],
    });
    expect(foreignCustomer.isError).toBe(true);
    expect(foreignCustomer.content[0].text).toContain(
      "Customer 'cust-audit-b1' was not found for your company."
    );
    expect(JSON.stringify(foreignCustomer)).not.toContain("Audit B Customer");

    const foreignProduct = await callTool("create_order", {
      customer_id: "cust-audit-a1",
      items: [{ product_id: "prod-audit-b1", quantity: 1 }],
    });
    expect(foreignProduct.isError).toBe(true);
    expect(foreignProduct.content[0].text).toContain(
      "Unknown product_id for your company: 'prod-audit-b1'."
    );
    expect(JSON.stringify(foreignProduct)).not.toContain("Audit B Product");

    const created = await callTool("create_order", {
      customer_id: "cust-audit-a1",
      items: [{ product_id: "prod-audit-a1", quantity: 1 }],
    });
    expect(created.isError).toBeFalsy();
    expect(created.structuredContent).toMatchObject({
      customer_name: "Audit A Customer",
      total_cents: 1300,
      items: [
        {
          product_id: "prod-audit-a1",
          product_name: "Audit A Product",
          quantity: 1,
          unit_price_cents: 1300,
          line_total_cents: 1300,
        },
      ],
    });
    expectNoOrgB(created);

    const persisted = await ownerPool.query(
      `select count(*)::int as n from orders
       where org_id = $1 and customer_id = 'cust-audit-a1'`,
      [ORG_A]
    );
    expect(Number(persisted.rows[0]?.n)).toBe(2); // seed + created
  });
});
