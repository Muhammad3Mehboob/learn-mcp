import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Pool } from "pg";
import { createTenantDb, type TenantDb } from "../src/tenant";
import {
  buildMcpHandler,
  type MCPAuthContext,
} from "../src/index";
import { createMemoryUserState } from "./helpers/memory-user-state";
const hasTestDb = Boolean(process.env.TEST_DATABASE_URL && process.env.TEST_CONNECTOR_DATABASE_URL);


// Stage 5 data matrix (book lesson 19.12).
//
// Acts as one company (ORG_A) and tries every business table and every MCP
// tool to reach another company's (ORG_B) rows. Setup/cleanup use the owner
// connection on the throwaway step-16-test branch; every behavior query runs
// as learn_mcp_connector with rolbypassrls = false through forTenant.

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

const TEST_CONNECTOR_DATABASE_URL = process.env.TEST_CONNECTOR_DATABASE_URL;


const ORG_A = "org-matrix-a";
const ORG_B = "org-matrix-b";

const BUSINESS_TABLES = [
  "public.categories",
  "public.customers",
  "public.products",
  "public.orders",
  "public.order_items",
  "staging.flat_sales",
] as const;

// Distinct strings that belong only to ORG_B (or identify ORG_B) so any leak
// into ORG_A's responses is easy to see.
const ORG_B_FORBIDDEN = [
  ORG_B,
  "Matrix B",
  "MX-B",
  "matrix-b@example.test",
  "cat-mx-b1",
  "cust-mx-b1",
  "prod-mx-b1",
  "order-mx-b1",
];

let ownerPool: Pool;
let connectorPool: Pool;
let tenantDb: TenantDb;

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
  connectorPool = new Pool({
    connectionString: TEST_CONNECTOR_DATABASE_URL,
    idleTimeoutMillis: 0,
  });
  tenantDb = createTenantDb(connectorPool);
  // Absorb idle-socket errors so a dropped Neon connection never surfaces an
  // unhandled rejection (and its raw connection parameters) during tests.
  ownerPool.on("error", () => {});
  connectorPool.on("error", () => {});

  const roleRes = await connectorPool.query(
    "select current_user as role, rolbypassrls from pg_roles where rolname = current_user"
  );
  if (
    roleRes.rows[0]?.role !== "learn_mcp_connector" ||
    roleRes.rows[0]?.rolbypassrls !== false
  ) {
    throw new Error(
      "TEST_CONNECTOR_DATABASE_URL must connect as learn_mcp_connector with rolbypassrls = false"
    );
  }

  await cleanFixture();

  await ownerPool.query(
    `insert into categories (org_id, category_id, name) values
     ($1, 'cat-mx-a1', 'Matrix A Category'),
     ($2, 'cat-mx-b1', 'Matrix B Category')`,
    [ORG_A, ORG_B]
  );

  await ownerPool.query(
    `insert into customers (org_id, customer_id, name, email, city) values
     ($1, 'cust-mx-a1', 'Matrix A Customer', 'matrix-a@example.test', 'Matrixville A'),
     ($2, 'cust-mx-b1', 'Matrix B Customer', 'matrix-b@example.test', 'Matrixville B')`,
    [ORG_A, ORG_B]
  );

  await ownerPool.query(
    `insert into products (org_id, product_id, category_id, name, sku, price_cents) values
     ($1, 'prod-mx-a1', 'cat-mx-a1', 'Matrix A Product', 'MX-A-SKU', 1100),
     ($2, 'prod-mx-b1', 'cat-mx-b1', 'Matrix B Product', 'MX-B-SKU', 2200)`,
    [ORG_A, ORG_B]
  );

  await ownerPool.query(
    `insert into orders (org_id, order_id, order_date, status, customer_id) values
     ($1, 'order-mx-a1', CURRENT_DATE - interval '2 days', 'paid', 'cust-mx-a1'),
     ($2, 'order-mx-b1', CURRENT_DATE - interval '1 day', 'pending', 'cust-mx-b1')`,
    [ORG_A, ORG_B]
  );

  await ownerPool.query(
    `insert into order_items (org_id, order_id, product_id, quantity, unit_price_cents) values
     ($1, 'order-mx-a1', 'prod-mx-a1', 2, 1100),
     ($2, 'order-mx-b1', 'prod-mx-b1', 3, 2200)`,
    [ORG_A, ORG_B]
  );

  await ownerPool.query(
    `insert into staging.flat_sales
     (org_id, order_id, order_date, status, customer_id, customer_name,
      customer_email, customer_city, product_id, product_name,
      product_category, product_sku, unit_price_cents, quantity) values
     ($1, 'order-mx-a1', CURRENT_DATE - interval '2 days', 'paid',
      'cust-mx-a1', 'Matrix A Customer', 'matrix-a@example.test', 'Matrixville A',
      'prod-mx-a1', 'Matrix A Product', 'Matrix A Category', 'MX-A-SKU', 1100, 2),
     ($2, 'order-mx-b1', CURRENT_DATE - interval '1 day', 'pending',
      'cust-mx-b1', 'Matrix B Customer', 'matrix-b@example.test', 'Matrixville B',
      'prod-mx-b1', 'Matrix B Product', 'Matrix B Category', 'MX-B-SKU', 2200, 3)`,
    [ORG_A, ORG_B]
  );
});

afterAll(async () => {
  if (!hasTestDb) return;
  if (ownerPool) await cleanFixture();
});

function expectNoOrgB(data: unknown): void {
  const text = JSON.stringify(data);
  for (const forbidden of ORG_B_FORBIDDEN) {
    expect(text).not.toContain(forbidden);
  }
}

function createMockDB(): D1Database {
  const memberships = [
    { userId: "user-matrix-a", orgId: ORG_A, role: "admin" },
    { userId: "user-matrix-b", orgId: ORG_B, role: "admin" },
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
  userId: "user-matrix-a",
  orgId: ORG_A,
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};

let nextRequestId = 1;

async function callTool(
  name: string,
  args: Record<string, unknown> = {}
): Promise<any> {
  const handler = buildMcpHandler(CONTEXT_A, connectorPool, createMockDB(), {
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

function normalizeQuotedId(text: string, id: string): string {
  return text.split(id).join("<id>");
}

describe.skipIf(!hasTestDb)("data matrix: every table from one company", () => {
  it.each(BUSINESS_TABLES)(
    "%s returns only the signed-in company's rows and hides the other company",
    async (table) => {
      const own = await tenantDb.forTenant({ orgId: ORG_A }, (tx) =>
        tx.query(`select * from ${table}`)
      );
      expect(own.rowCount).toBeGreaterThan(0);
      for (const row of own.rows) {
        expect(row.org_id).toBe(ORG_A);
      }
      expectNoOrgB(own.rows);

      // Even an explicit filter for the other company returns nothing.
      const cross = await tenantDb.forTenant({ orgId: ORG_A }, (tx) =>
        tx.query(`select * from ${table} where org_id = $1`, [ORG_B])
      );
      expect(cross.rows).toEqual([]);

      // The other company sees only its own rows.
      const other = await tenantDb.forTenant({ orgId: ORG_B }, (tx) =>
        tx.query(`select * from ${table}`)
      );
      expect(other.rowCount).toBeGreaterThan(0);
      for (const row of other.rows) {
        expect(row.org_id).toBe(ORG_B);
      }
      expect(JSON.stringify(other.rows)).not.toContain(ORG_A);
    }
  );

  it.each(BUSINESS_TABLES)(
    "%s fails closed when no company is set for the transaction",
    async (table) => {
      const bare = await connectorPool.query(`select * from ${table}`);
      expect(bare.rows).toEqual([]);
    }
  );

  it.skipIf(!hasTestDb)("connector can write its own company's order but not another company's", async () => {
    const own = await connectorPool.connect();
    try {
      await own.query("begin");
      await own.query("select set_config('app.tenant_id', $1, true)", [ORG_A]);
      await own.query(
        `insert into orders (org_id, order_id, order_date, status, customer_id)
         values ($1, 'order-mx-own', CURRENT_DATE, 'pending', 'cust-mx-a1')`,
        [ORG_A]
      );
      await own.query(
        `insert into order_items (org_id, order_id, product_id, quantity, unit_price_cents)
         values ($1, 'order-mx-own', 'prod-mx-a1', 1, 1100)`,
        [ORG_A]
      );
      await own.query("rollback");
    } finally {
      own.release();
    }

    const attempts = [
      {
        sql: `insert into orders (org_id, order_id, order_date, status, customer_id)
              values ($1, 'order-mx-inject', CURRENT_DATE, 'pending', $2)`,
        params: [ORG_B, "cust-mx-b1"],
      },
      {
        sql: `insert into order_items (org_id, order_id, product_id, quantity, unit_price_cents)
              values ($1, $2, $3, 1, 2200)`,
        params: [ORG_B, "order-mx-b1", "prod-mx-b1"],
      },
    ];

    for (const attempt of attempts) {
      const client = await connectorPool.connect();
      let error: unknown = null;
      try {
        await client.query("begin");
        await client.query("select set_config('app.tenant_id', $1, true)", [
          ORG_A,
        ]);
        try {
          await client.query(attempt.sql, attempt.params);
        } catch (err) {
          error = err;
        }
        await client.query("rollback").catch(() => {});
      } finally {
        client.release();
      }
      // With a WRITE policy whose WITH CHECK is true, this insert succeeds and
      // this assertion fails: the matrix catches the planted policy bug.
      expect(error).toBeInstanceOf(Error);
    }
  });
});

describe.skipIf(!hasTestDb)("data matrix: every MCP tool from one company", () => {
  it.skipIf(!hasTestDb)("describe_schema returns the business tables and no other company's rows", async () => {
    const result = await callTool("describe_schema", {});
    expect(result.isError).toBeFalsy();
    expectNoOrgB(result);
    const tables = result.structuredContent.tables.map(
      (t: { table: string }) => t.table
    );
    for (const table of [
      "categories",
      "customers",
      "products",
      "orders",
      "order_items",
    ]) {
      expect(tables).toContain(table);
    }
    expect(tables).not.toContain("schema_migrations");
  });

  it.skipIf(!hasTestDb)("answer_business_question answers all ten questions without org B data", async () => {
    const questions: Array<[string, Record<string, unknown>?]> = [
      ["top_customers_by_spend", {}],
      ["top_products_by_revenue", {}],
      ["monthly_sales_trend", {}],
      ["orders_by_status", {}],
      ["customers_by_city", {}],
      ["order_detail", { order_id: "order-mx-a1" }],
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

    const detail = await callTool("answer_business_question", {
      question: "order_detail",
      order_id: "order-mx-a1",
    });
    expect(detail.structuredContent.rowCount).toBe(1);
    expect(detail.content[0].text).toContain("Matrix A Product");
  });

  it.skipIf(!hasTestDb)("order_detail answers foreign and missing orders identically with no rows", async () => {
    const foreign = await callTool("answer_business_question", {
      question: "order_detail",
      order_id: "order-mx-b1",
    });
    const missing = await callTool("answer_business_question", {
      question: "order_detail",
      order_id: "order-mx-missing",
    });
    expect(foreign.isError).toBeFalsy();
    expect(foreign.structuredContent.rowCount).toBe(0);
    expect(foreign).toEqual(missing);
    expectNoOrgB(foreign);
  });

  it.skipIf(!hasTestDb)("compare_designs runs every supported question without org B data", async () => {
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

  it.skipIf(!hasTestDb)("list_orders sees only org A and treats foreign and missing filters alike", async () => {
    const own = await callTool("list_orders", { limit: 10 });
    expect(own.isError).toBeFalsy();
    expect(own.structuredContent.count).toBe(1);
    expect(own.structuredContent.orders[0]).toMatchObject({
      order_id: "order-mx-a1",
      customer_name: "Matrix A Customer",
      total_cents: 2200,
    });
    expectNoOrgB(own);

    const byForeignCustomer = await callTool("list_orders", {
      customer_id: "cust-mx-b1",
    });
    const byMissingCustomer = await callTool("list_orders", {
      customer_id: "cust-mx-missing",
    });
    expect(byForeignCustomer.structuredContent).toEqual({
      orders: [],
      count: 0,
      nextCursor: null,
      cacheScope: "private",
    });
    expect(byForeignCustomer).toEqual(byMissingCustomer);

    const byForeignProduct = await callTool("list_orders", {
      product_id: "prod-mx-b1",
    });
    const byMissingProduct = await callTool("list_orders", {
      product_id: "prod-mx-missing",
    });
    expect(byForeignProduct.structuredContent).toEqual({
      orders: [],
      count: 0,
      nextCursor: null,
      cacheScope: "private",
    });
    expect(byForeignProduct).toEqual(byMissingProduct);
  });

  it.skipIf(!hasTestDb)("get_sales_summary returns only org A for every grouping", async () => {
    const month = await callTool("get_sales_summary", { group_by: "month" });
    expect(month.isError).toBeFalsy();
    expect(month.structuredContent.rows).toEqual([
      expect.objectContaining({ total_cents: 2200, order_count: 1 }),
    ]);
    expectNoOrgB(month);

    const product = await callTool("get_sales_summary", {
      group_by: "product",
    });
    expect(product.structuredContent.rows).toEqual([
      {
        product: "Matrix A Product",
        sku: "MX-A-SKU",
        category: "Matrix A Category",
        revenue_cents: 2200,
        units_sold: 2,
      },
    ]);
    expectNoOrgB(product);

    const customer = await callTool("get_sales_summary", {
      group_by: "customer",
    });
    expect(customer.structuredContent.rows).toEqual([
      {
        customer: "Matrix A Customer",
        city: "Matrixville A",
        order_count: 1,
        total_cents: 2200,
      },
    ]);
    expectNoOrgB(customer);
  });

  it.skipIf(!hasTestDb)("create_order writes only org A and hides foreign customers/products", async () => {
    const created = await callTool("create_order", {
      customer_id: "cust-mx-a1",
      items: [{ product_id: "prod-mx-a1", quantity: 2 }],
    });
    expect(created.isError).toBeFalsy();
    expect(created.structuredContent).toMatchObject({
      status: "pending",
      customer_id: "cust-mx-a1",
      customer_name: "Matrix A Customer",
      total_cents: 2200,
    });
    expect(created.structuredContent.order_id).toMatch(/^order-/);
    expectNoOrgB(created);

    const foreignCustomer = await callTool("create_order", {
      customer_id: "cust-mx-b1",
      items: [{ product_id: "prod-mx-a1", quantity: 1 }],
    });
    const missingCustomer = await callTool("create_order", {
      customer_id: "cust-mx-missing",
      items: [{ product_id: "prod-mx-a1", quantity: 1 }],
    });
    expect(foreignCustomer.isError).toBe(true);
    expect(missingCustomer.isError).toBe(true);
    expect(
      normalizeQuotedId(
        foreignCustomer.content[0].text,
        "cust-mx-b1"
      )
    ).toBe(
      normalizeQuotedId(
        missingCustomer.content[0].text,
        "cust-mx-missing"
      )
    );
    expect(JSON.stringify(foreignCustomer)).not.toContain("Matrix B Customer");

    const foreignProduct = await callTool("create_order", {
      customer_id: "cust-mx-a1",
      items: [{ product_id: "prod-mx-b1", quantity: 1 }],
    });
    const missingProduct = await callTool("create_order", {
      customer_id: "cust-mx-a1",
      items: [{ product_id: "prod-mx-missing", quantity: 1 }],
    });
    expect(foreignProduct.isError).toBe(true);
    expect(missingProduct.isError).toBe(true);
    expect(
      normalizeQuotedId(foreignProduct.content[0].text, "prod-mx-b1")
    ).toBe(
      normalizeQuotedId(missingProduct.content[0].text, "prod-mx-missing")
    );
    expect(JSON.stringify(foreignProduct)).not.toContain("Matrix B Product");

    // Org B still has only its seeded order; org A has its seed plus the one
    // order created above.
    const counts = await ownerPool.query(
      `select
         (select count(*)::int from orders where org_id = $1) as a_orders,
         (select count(*)::int from orders where org_id = $2) as b_orders`,
      [ORG_A, ORG_B]
    );
    expect(Number(counts.rows[0]?.a_orders)).toBe(2);
    expect(Number(counts.rows[0]?.b_orders)).toBe(1);
  });

  it.skipIf(!hasTestDb)("list_company_members returns only the signed-in company's members", async () => {
    const result = await callTool("list_company_members", {});
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.members).toEqual([
      { userId: "user-matrix-a", role: "admin" },
    ]);
    expect(JSON.stringify(result)).not.toContain("user-matrix-b");
  });
});
