import { describe, it, expect, vi } from "vitest";
import type { Pool } from "pg";
import type { JWTPayload } from "../src/auth";
import {
  buildMcpHandler,
  resolveAuthContext,
  type MCPAuthContext,
  type AuthResult,
} from "../src/index";
import { createMemoryUserState } from "./helpers/memory-user-state";

// ---------------------------------------------------------------------------
// Mock pg Pool â€” records every query call and returns canned rows.
// ---------------------------------------------------------------------------
interface Call { sql: string; params: unknown[]; }

interface MockPool extends Pool {
  calls: Call[];
}

function createMockPool(cannedRows: Record<string, any[]> = {}): MockPool {
  const calls: Call[] = [];
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params: params ?? [] });
    // Transaction control and tenant setup succeed without canned rows.
    if (/^\s*(begin|commit|rollback)\s*$/i.test(sql)) {
      return { rows: [], rowCount: 0, fields: [] } as any;
    }
    if (sql.includes("set_config('app.tenant_id'")) {
      return { rows: [], rowCount: 1, fields: [] } as any;
    }
    const key = Object.keys(cannedRows).find((k) => sql.includes(k));
    const rows = key ? cannedRows[key] : [];
    return { rows, rowCount: rows.length, fields: [] } as any;
  });
  const release = vi.fn();
  const connect = vi.fn(async () => ({ query, release }));
  return {
    connect,
    query,
    end: vi.fn(),
    on: vi.fn(),
    get calls() { return calls; },
  } as unknown as MockPool;
}

function parseMCPResponse(body: string): any {
  if (body.includes("data: ")) {
    const line = body.split("\n").find((l) => l.trim().startsWith("data: "));
    return line ? JSON.parse(line.trim().slice(6)) : { error: { code: -32603, message: "No data line" } };
  }
  return JSON.parse(body);
}

const ADMIN_CONTEXT: MCPAuthContext = { userId: "admin-user-1", orgId: "org-a", role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" };
const MEMBER_CONTEXT: MCPAuthContext = { userId: "member-user-1", orgId: "org-a", role: "member", tier: "shared", databaseBinding: "HYPERDRIVE" };

function createMockDB(memberships: Array<{ userId: string; orgId: string; role: string }> = []): D1Database {
  return {
    prepare: (sql: string) => {
      let boundParams: unknown[] = [];
      const stmt = {
        bind: (...params: unknown[]) => { boundParams = params; return stmt; },
        all: async () => ({ results: memberships }),
        first: async () => {
          if (/from\s+tenants/i.test(sql)) {
            return { tier: "shared", database_binding: "HYPERDRIVE" };
          }
          const [userId, orgId] = boundParams as [string, string];
          return (memberships.find((m) => m.userId === userId && m.orgId === orgId) ?? null) as any;
        },
        run: async () => ({}),
      };
      return stmt;
    },
    batch: async () => [], exec: async () => ({}), dump: async () => ({}),
    funcs: {} as any, pragma: async () => ({}), snapshot: () => ({ prepare: () => { throw new Error("not used"); } }),
  } as unknown as D1Database;
}

async function mcpCall(
  pool: Pool, db: D1Database, context: MCPAuthContext,
  method: string, params: Record<string, unknown>, id: number
) {
  const handler = buildMcpHandler(context, pool, db, {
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
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }),
    {} as any, {} as any
  );
  return parseMCPResponse(await res.text());
}

// ---------------------------------------------------------------------------
// resolveAuthContext (D1-driven)
// ---------------------------------------------------------------------------
describe("resolveAuthContext (step-11)", () => {
  it("missing org claim â†’ 403", async () => {
    const db = createMockDB([{ userId: "u1", orgId: "org-a", role: "admin" }]);
    const result = await resolveAuthContext({ sub: "u1" } as unknown as JWTPayload, db);
    expect(result.ok).toBe(false);
    if (!result.ok) { expect(result.status).toBe(403); expect(result.body).toContain("No organization"); }
  });

  it("non-member â†’ 403", async () => {
    const db = createMockDB([{ userId: "u1", orgId: "org-a", role: "admin" }]);
    const claims = { sub: "u99", "https://learn-mcp.example.com/org": "org-a" } as unknown as JWTPayload;
    const result = await resolveAuthContext(claims, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.body).toContain("not a member");
  });

  it("role read from D1, not token", async () => {
    const db = createMockDB([{ userId: "u1", orgId: "org-a", role: "admin" }]);
    const claims = { sub: "u1", "https://learn-mcp.example.com/org": "org-a" } as unknown as JWTPayload;
    const result = await resolveAuthContext(claims, db);
    expect(result.ok).toBe(true);
    if (result.ok) { expect(result.context.role).toBe("admin"); expect(result.context.orgId).toBe("org-a"); }
  });
});

// ---------------------------------------------------------------------------
// describe_schema
// ---------------------------------------------------------------------------
describe("describe_schema", () => {
  it("excludes schema_migrations and binds nothing", async () => {
    const pool = createMockPool({ information_schema: [{ table_name: "customers" }] });
    const db = createMockDB();
    const res = await mcpCall(pool, db, ADMIN_CONTEXT, "tools/call", { name: "describe_schema", arguments: {} }, 1);
    expect(res.error).toBeUndefined();
    const schemaSql = pool.calls.find(
      (c: { sql: string; params: unknown[] }) =>
        c.sql.includes("information_schema.tables")
    )!;
    expect(schemaSql.sql).toContain("table_name <> 'schema_migrations'");
    expect(schemaSql.params).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// answer_business_question
// ---------------------------------------------------------------------------
describe("answer_business_question", () => {
  it("unknown question â†’ isError, no query sent", async () => {
    const pool = createMockPool();
    const db = createMockDB();
    const res = await mcpCall(pool, db, ADMIN_CONTEXT, "tools/call", {
      name: "answer_business_question",
      arguments: { question: "not_a_real_question" as any },
    }, 1);
    expect(res.result?.isError).toBe(true);
    expect(pool.calls).toHaveLength(0);
  });

  it("order_detail without order_id â†’ isError, no query sent", async () => {
    const pool = createMockPool();
    const db = createMockDB();
    const res = await mcpCall(pool, db, ADMIN_CONTEXT, "tools/call", {
      name: "answer_business_question",
      arguments: { question: "order_detail" },
    }, 1);
    expect(res.result?.isError).toBe(true);
    expect(pool.calls).toHaveLength(0);
  });

  it("runs inside a tenant transaction with transaction-local app.tenant_id", async () => {
    const pool = createMockPool({ orders: [] });
    const db = createMockDB();
    await mcpCall(pool, db, ADMIN_CONTEXT, "tools/call", {
      name: "answer_business_question",
      arguments: { question: "recent_orders" },
    }, 1);
    const setConfigIndex = pool.calls.findIndex((c) =>
      c.sql.includes("set_config('app.tenant_id', $1, true)")
    );
    expect(setConfigIndex).toBeGreaterThan(-1);
    expect(pool.calls[setConfigIndex]!.params).toEqual(["org-a"]);
    expect(pool.calls[0]!.sql.trim().toLowerCase()).toBe("begin");
    expect(pool.calls[pool.calls.length - 1]!.sql.trim().toLowerCase()).toBe("commit");
  });

  it("binds orgId as $1; no raw SQL or orgId interpolated into SQL text", async () => {
    const pool = createMockPool({ orders: [{ order_id: "order-1" }] });
    const db = createMockDB();
    await mcpCall(pool, db, ADMIN_CONTEXT, "tools/call", {
      name: "answer_business_question",
      arguments: { question: "recent_orders", limit: 5, offset: 0 },
    }, 1);
    const call = pool.calls.find(
      (c: { sql: string; params: unknown[] }) => c.sql.includes("orders")
    );
    expect(call).toBeDefined();
    expect(call!.params[0]).toBe("org-a");
    expect(call!.sql).not.toContain("org-a");
    expect(call!.sql).not.toMatch(/--/);
    expect(call!.sql).not.toMatch(/;/);
  });

  it("order_detail binds order_id as a parameter too", async () => {
    const pool = createMockPool({ orders: [] });
    const db = createMockDB();
    await mcpCall(pool, db, ADMIN_CONTEXT, "tools/call", {
      name: "answer_business_question",
      arguments: { question: "order_detail", order_id: "order-42" },
    }, 1);
    const call = pool.calls.find(
      (c: { sql: string; params: unknown[] }) => c.sql.includes("order_id = $")
    );
    expect(call).toBeDefined();
    expect(call!.params).toContain("org-a");
    expect(call!.params).toContain("order-42");
    expect(call!.sql).not.toContain("order-42");
  });
});

// ---------------------------------------------------------------------------
// compare_designs
// ---------------------------------------------------------------------------
describe("compare_designs", () => {
  it("runs flat + normalized queries both scoped to orgId; reports anomaly when totals differ", async () => {
    const pool = createMockPool({
      staging: [{ product: "Wireless Mouse", revenue_cents: 15000 }],
      products: [{ product: "Wireless Mouse", revenue_cents: 13700 }],
    });
    const db = createMockDB();
    const res = await mcpCall(pool, db, ADMIN_CONTEXT, "tools/call", {
      name: "compare_designs",
      arguments: { question: "top_products_by_revenue" },
    }, 1);
    expect(res.error).toBeUndefined();
    expect(res.result?.structuredContent?.anomaly).toBeDefined();
    // Both flat and normalized queries scoped to org-a.
    const orgCalls = pool.calls.filter(
      (c: { sql: string; params: unknown[] }) => c.params[0] === "org-a"
    );
    expect(orgCalls.length).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// list_orders
// ---------------------------------------------------------------------------
describe("list_orders", () => {
  it("runs inside a tenant transaction and binds orgId and filters as parameters", async () => {
    const pool = createMockPool({ "from orders o": [] });
    const db = createMockDB();
    const res = await mcpCall(pool, db, ADMIN_CONTEXT, "tools/call", {
      name: "list_orders",
      arguments: {
        from: "2026-12-01",
        to: "2026-12-31",
        customer_id: "cust-1",
        product_id: "prod-1",
        limit: 10,
      },
    }, 1);
    expect(res.error).toBeUndefined();
    expect(res.result?.isError).toBeFalsy();
    expect(pool.calls[0]?.sql.trim().toLowerCase()).toBe("begin");
    const setConfigIndex = pool.calls.findIndex((c) =>
      c.sql.includes("set_config('app.tenant_id', $1, true)")
    );
    expect(setConfigIndex).toBeGreaterThan(-1);
    expect(pool.calls[setConfigIndex]?.params).toEqual(["org-a"]);

    const query = pool.calls.find((c) => c.sql.includes("from orders o"));
    expect(query).toBeDefined();
    expect(query!.params[0]).toBe("org-a");
    expect(query!.params).toContain("2026-12-01");
    expect(query!.params).toContain("2026-12-31");
    expect(query!.params).toContain("cust-1");
    expect(query!.params).toContain("prod-1");
    expect(query!.params).toContain(11); // limit + 1 to detect a next page
    expect(query!.sql).toContain("o.org_id = $1");
    expect(query!.sql).not.toContain("org-a");
    expect(query!.sql).not.toContain("cust-1");
    expect(query!.sql).not.toContain("prod-1");
    expect(pool.calls[pool.calls.length - 1]?.sql.trim().toLowerCase()).toBe("commit");
  });

  it("returns nextCursor from the last row and binds cursor values as parameters", async () => {
    const rows = [
      { order_id: "o-1", order_date: "2026-12-10", status: "paid", customer_id: "c1", customer_name: "A", customer_city: "X", item_count: 1, total_cents: "100" },
      { order_id: "o-2", order_date: "2026-12-09", status: "paid", customer_id: "c1", customer_name: "A", customer_city: "X", item_count: 2, total_cents: "200" },
      { order_id: "o-3", order_date: "2026-12-08", status: "paid", customer_id: "c1", customer_name: "A", customer_city: "X", item_count: 1, total_cents: "300" },
    ];
    const pool = createMockPool({ "from orders o": rows });
    const db = createMockDB();
    const res = await mcpCall(pool, db, ADMIN_CONTEXT, "tools/call", {
      name: "list_orders",
      arguments: { limit: 2 },
    }, 1);
    expect(res.result?.isError).toBeFalsy();
    const sc = res.result?.structuredContent;
    expect(sc.orders.map((o: { order_id: string }) => o.order_id)).toEqual([
      "o-1",
      "o-2",
    ]);
    expect(sc.orders[0].total_cents).toBe(100);
    expect(sc.nextCursor).toEqual(expect.any(String));
    expect(res.result?.content[0].text).toContain(sc.nextCursor);

    const nextPool = createMockPool({ "from orders o": [rows[2]] });
    const res2 = await mcpCall(nextPool, db, ADMIN_CONTEXT, "tools/call", {
      name: "list_orders",
      arguments: { limit: 2, cursor: sc.nextCursor },
    }, 2);
    expect(res2.result?.isError).toBeFalsy();
    const query = nextPool.calls.find((c) => c.sql.includes("from orders o"));
    expect(query).toBeDefined();
    expect(query!.params).toContain("2026-12-09");
    expect(query!.params).toContain("o-2");
    expect(query!.sql).not.toContain("o-2");
  });

  it("rejects an invalid cursor without running a business query", async () => {
    const pool = createMockPool();
    const db = createMockDB();
    const res = await mcpCall(pool, db, ADMIN_CONTEXT, "tools/call", {
      name: "list_orders",
      arguments: { cursor: "bad-cursor" },
    }, 1);
    expect(res.result?.isError).toBe(true);
    expect(res.result?.content[0].text).toContain("Invalid cursor");
    expect(pool.calls.some((c) => c.sql.includes("from orders o"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// get_sales_summary
// ---------------------------------------------------------------------------
describe("get_sales_summary", () => {
  const CASES: Array<{
    groupBy: "month" | "product" | "customer";
    key: string;
    row: Record<string, string>;
    expected: Record<string, unknown>;
  }> = [
    {
      groupBy: "month",
      key: "from orders o",
      row: { month: "2026-12", total_cents: "12500", order_count: "3" },
      expected: { month: "2026-12", total_cents: 12500, order_count: 3 },
    },
    {
      groupBy: "product",
      key: "from products p",
      row: {
        product: "Desk Lamp",
        sku: "SKU-1",
        category: "Lighting",
        revenue_cents: "7500",
        units_sold: "5",
      },
      expected: {
        product: "Desk Lamp",
        sku: "SKU-1",
        category: "Lighting",
        revenue_cents: 7500,
        units_sold: 5,
      },
    },
    {
      groupBy: "customer",
      key: "from customers c",
      row: {
        customer: "Dana Lee",
        city: "Seattle",
        order_count: "2",
        total_cents: "8300",
      },
      expected: {
        customer: "Dana Lee",
        city: "Seattle",
        order_count: 2,
        total_cents: 8300,
      },
    },
  ];

  it.each(CASES)(
    "$groupBy runs inside a tenant transaction and normalizes numbers",
    async ({ groupBy, key, row, expected }) => {
      const pool = createMockPool({ [key]: [row] });
      const db = createMockDB();
      const res = await mcpCall(pool, db, ADMIN_CONTEXT, "tools/call", {
        name: "get_sales_summary",
        arguments: { group_by: groupBy, limit: 5 },
      }, 1);
      expect(res.error).toBeUndefined();
      expect(res.result?.isError).toBeFalsy();
      expect(pool.calls[0]?.sql.trim().toLowerCase()).toBe("begin");
      const setConfigIndex = pool.calls.findIndex((c) =>
        c.sql.includes("set_config('app.tenant_id', $1, true)")
      );
      expect(setConfigIndex).toBeGreaterThan(-1);
      expect(pool.calls[setConfigIndex]?.params).toEqual(["org-a"]);

      const query = pool.calls.find((c) => c.sql.includes(key));
      expect(query).toBeDefined();
      expect(query!.params).toEqual(["org-a", 5, 0]);
      expect(query!.sql).toContain("org_id = $1");
      expect(query!.sql).not.toContain("org-a");
      expect(pool.calls[pool.calls.length - 1]?.sql.trim().toLowerCase()).toBe("commit");

      const sc = res.result?.structuredContent;
      expect(sc.group_by).toBe(groupBy);
      expect(sc.count).toBe(1);
      expect(sc.rows).toEqual([expected]);
    }
  );

  it("binds org-b from the auth context, never org-a", async () => {
    const pool = createMockPool({
      "from orders o": [
        { month: "2026-12", total_cents: "3000", order_count: "1" },
      ],
    });
    const db = createMockDB([{ userId: "u-b", orgId: "org-b", role: "member" }]);
    const ctxB: MCPAuthContext = { userId: "u-b", orgId: "org-b", role: "member", tier: "shared", databaseBinding: "HYPERDRIVE" };
    const res = await mcpCall(pool, db, ctxB, "tools/call", {
      name: "get_sales_summary",
      arguments: { group_by: "month" },
    }, 1);
    expect(res.result?.isError).toBeFalsy();
    const query = pool.calls.find((c) => c.sql.includes("from orders o"));
    expect(query).toBeDefined();
    expect(query!.params[0]).toBe("org-b");
    expect(query!.params).toEqual(["org-b", 20, 0]);
    expect(
      pool.calls.find((c) => c.sql.includes("set_config('app.tenant_id'"))?.params
    ).toEqual(["org-b"]);
  });
});

// ---------------------------------------------------------------------------
// create_order
// ---------------------------------------------------------------------------
describe("create_order", () => {
  it("creates order and items in one tenant transaction with server prices", async () => {
    const pool = createMockPool({
      "from customers": [{ customer_id: "cust-1", name: "Dana Lee" }],
      "from products": [
        { product_id: "prod-1", name: "Wireless Mouse", price_cents: 2500 },
      ],
      "insert into orders": [
        { order_date: "2026-12-16", status: "pending" },
      ],
      "insert into order_items": [],
    });
    const db = createMockDB();
    const res = await mcpCall(pool, db, ADMIN_CONTEXT, "tools/call", {
      name: "create_order",
      arguments: {
        customer_id: "cust-1",
        items: [{ product_id: "prod-1", quantity: 2 }],
      },
    }, 1);

    expect(res.error).toBeUndefined();
    expect(res.result?.isError).toBeFalsy();
    expect(pool.calls[0]?.sql.trim().toLowerCase()).toBe("begin");
    const setConfigIndex = pool.calls.findIndex((c) =>
      c.sql.includes("set_config('app.tenant_id', $1, true)")
    );
    expect(setConfigIndex).toBeGreaterThan(-1);
    expect(pool.calls[setConfigIndex]?.params).toEqual(["org-a"]);

    const customerQuery = pool.calls.find((c) => c.sql.includes("from customers"));
    expect(customerQuery).toBeDefined();
    expect(customerQuery!.params).toEqual(["org-a", "cust-1"]);

    const productQuery = pool.calls.find((c) => c.sql.includes("from products"));
    expect(productQuery).toBeDefined();
    expect(productQuery!.params).toEqual(["org-a", ["prod-1"]]);
    expect(productQuery!.sql).toContain("org_id = $1");
    expect(productQuery!.sql).not.toContain("org-a");

    const orderInsertIndex = pool.calls.findIndex((c) =>
      c.sql.includes("insert into orders")
    );
    const itemInsertIndex = pool.calls.findIndex((c) =>
      c.sql.includes("insert into order_items")
    );
    expect(orderInsertIndex).toBeGreaterThan(-1);
    expect(itemInsertIndex).toBeGreaterThan(orderInsertIndex);

    const sc = res.result?.structuredContent;
    expect(sc.order_id).toMatch(/^order-/);
    expect(sc.status).toBe("pending");
    expect(sc.customer_name).toBe("Dana Lee");
    expect(sc.items).toEqual([
      {
        product_id: "prod-1",
        product_name: "Wireless Mouse",
        quantity: 2,
        unit_price_cents: 2500,
        line_total_cents: 5000,
      },
    ]);
    expect(sc.total_cents).toBe(5000);

    const orderInsert = pool.calls[orderInsertIndex]!;
    expect(orderInsert.params).toEqual([
      "org-a",
      sc.order_id,
      "cust-1",
      null,
    ]);
    expect(orderInsert.sql).toContain("draft_id");
    expect(orderInsert.sql).not.toContain("org-a");
    expect(orderInsert.sql).not.toContain("cust-1");

    const itemInsert = pool.calls[itemInsertIndex]!;
    expect(itemInsert.params).toEqual([
      "org-a",
      sc.order_id,
      "prod-1",
      2,
      2500,
    ]);
    expect(itemInsert.sql).not.toContain("org-a");
    expect(itemInsert.sql).not.toContain("prod-1");

    expect(pool.calls[pool.calls.length - 1]?.sql.trim().toLowerCase()).toBe(
      "commit"
    );
    expect(pool.calls.some((c) => c.sql.trim().toLowerCase() === "rollback")).toBe(
      false
    );
  });

  it("returns a clear error and rolls back when the customer is missing", async () => {
    const pool = createMockPool({ "from customers": [] });
    const db = createMockDB();
    const res = await mcpCall(pool, db, ADMIN_CONTEXT, "tools/call", {
      name: "create_order",
      arguments: {
        customer_id: "missing-customer",
        items: [{ product_id: "prod-1", quantity: 1 }],
      },
    }, 1);

    expect(res.result?.isError).toBe(true);
    expect(res.result?.content[0].text).toContain(
      "Customer 'missing-customer' was not found for your company."
    );
    expect(pool.calls.some((c) => c.sql.includes("insert into"))).toBe(false);
    expect(pool.calls[pool.calls.length - 1]?.sql.trim().toLowerCase()).toBe(
      "rollback"
    );
  });

  it("rejects client price fields without touching the database", async () => {
    const pool = createMockPool();
    const db = createMockDB();
    const res = await mcpCall(pool, db, ADMIN_CONTEXT, "tools/call", {
      name: "create_order",
      arguments: {
        customer_id: "cust-1",
        items: [
          { product_id: "prod-1", quantity: 1, unit_price_cents: 1 },
        ],
      },
    }, 1);

    const rejected = res.result?.isError === true || res.error !== undefined;
    expect(rejected).toBe(true);
    expect(pool.calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// list_company_members (D1-driven admin tool)
// ---------------------------------------------------------------------------
describe("list_company_members", () => {
  it("admin succeeds; member gets 403", async () => {
    const db = createMockDB([{ userId: "u1", orgId: "org-a", role: "admin" }]);
    const pool = createMockPool();
    const adminRes = await mcpCall(pool, db, ADMIN_CONTEXT, "tools/call", { name: "list_company_members", arguments: {} }, 1);
    expect(adminRes.error).toBeUndefined();

    const memberRes = await mcpCall(pool, db, MEMBER_CONTEXT, "tools/call", { name: "list_company_members", arguments: {} }, 2);
    expect(memberRes.result?.isError).toBe(true);
    expect(memberRes.result?.content[0].text).toContain("admin role");
  });
});

// ---------------------------------------------------------------------------
// Cross-tenant at tool level: every question scoped to signed-in org
// ---------------------------------------------------------------------------
describe("cross-tenant isolation â€” every tool", () => {
  const QUESTIONS: Array<[string, Record<string, unknown>?]> = [
    ["top_customers_by_spend", {}],
    ["top_products_by_revenue", {}],
    ["monthly_sales_trend", {}],
    ["orders_by_status", {}],
    ["customers_by_city", {}],
    ["order_detail", { order_id: "order-a-1" }],
    ["products_never_ordered", {}],
    ["recent_orders", {}],
    ["sales_by_category", {}],
    ["customer_order_summary", {}],
  ];

  it.each(QUESTIONS)("%s returns no org-a data when called as org-b", async (question, args) => {
    const pool = createMockPool({ orders: [{ order_id: "order-b-1" }] });
    const db = createMockDB([{ userId: "u-b", orgId: "org-b", role: "member" }]);
    const ctxB: MCPAuthContext = { userId: "u-b", orgId: "org-b", role: "member", tier: "shared", databaseBinding: "HYPERDRIVE" };
    const res = await mcpCall(pool, db, ctxB, "tools/call", {
      name: "answer_business_question",
      arguments: { question, ...args },
    }, 1);
    expect(res.error).toBeUndefined();
    const call = pool.calls.find(
      (c: { sql: string; params: unknown[] }) =>
        c.sql.includes("orders") ||
        c.sql.includes("customers") ||
        c.sql.includes("products")
    );
    expect(call).toBeDefined();
    // orgId bound as $1 must be org-b, never org-a.
    expect(call!.params[0]).toBe("org-b");
    expect(call!.sql).not.toContain("org-a");
  });
});
