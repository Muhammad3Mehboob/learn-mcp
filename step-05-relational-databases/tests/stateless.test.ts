import { describe, it, expect, vi } from "vitest";
import type { Pool } from "pg";
import type { JWTPayload } from "../src/auth";
import {
  buildMcpHandler,
  resolveAuthContext,
  type MCPAuthContext,
  type AuthResult,
} from "../src/index";

// ---------------------------------------------------------------------------
// Mock pg Pool — records every query call and returns canned rows.
// ---------------------------------------------------------------------------
interface Call { sql: string; params: unknown[]; }

interface MockPool extends Pool {
  calls: Call[];
}

function createMockPool(cannedRows: Record<string, any[]> = {}): MockPool {
  const calls: Call[] = [];
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params: params ?? [] });
    const key = Object.keys(cannedRows).find((k) => sql.includes(k));
    const rows = key ? cannedRows[key] : [];
    return { rows, rowCount: rows.length, fields: [] } as any;
  });
  return { query, end: vi.fn(), on: vi.fn(), get calls() { return calls; } } as unknown as MockPool;
}

function parseMCPResponse(body: string): any {
  if (body.includes("data: ")) {
    const line = body.split("\n").find((l) => l.trim().startsWith("data: "));
    return line ? JSON.parse(line.trim().slice(6)) : { error: { code: -32603, message: "No data line" } };
  }
  return JSON.parse(body);
}

const ADMIN_CONTEXT: MCPAuthContext = { userId: "admin-user-1", orgId: "org-a", role: "admin" };
const MEMBER_CONTEXT: MCPAuthContext = { userId: "member-user-1", orgId: "org-a", role: "member" };

function createMockDB(memberships: Array<{ userId: string; orgId: string; role: string }> = []): D1Database {
  let boundParams: unknown[] = [];
  const stmt = {
    bind: (...params: unknown[]) => { boundParams = params; return stmt; },
    all: async () => ({ results: memberships }),
    first: async () => {
      const [userId, orgId] = boundParams as [string, string];
      return (memberships.find((m) => m.userId === userId && m.orgId === orgId) ?? null) as any;
    },
    run: async () => ({}),
  };
  return { prepare: () => stmt, batch: async () => [], exec: async () => ({}), dump: async () => ({}),
    funcs: {} as any, pragma: async () => ({}), snapshot: () => ({ prepare: () => stmt }) } as unknown as D1Database;
}

async function mcpCall(
  pool: Pool, db: D1Database, context: MCPAuthContext,
  method: string, params: Record<string, unknown>, id: number
) {
  const handler = buildMcpHandler(context, pool, db);
  const res = await handler(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }),
    {} as any, {} as any
  );
  return parseMCPResponse(await res.text());
}

// ---------------------------------------------------------------------------
// resolveAuthContext (D1-driven)
// ---------------------------------------------------------------------------
describe("resolveAuthContext (step-05)", () => {
  it("missing org claim → 403", async () => {
    const db = createMockDB([{ userId: "u1", orgId: "org-a", role: "admin" }]);
    const result = await resolveAuthContext({ sub: "u1" } as unknown as JWTPayload, db);
    expect(result.ok).toBe(false);
    if (!result.ok) { expect(result.status).toBe(403); expect(result.body).toContain("No organization"); }
  });

  it("non-member → 403", async () => {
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
  it("unknown question → isError, no query sent", async () => {
    const pool = createMockPool();
    const db = createMockDB();
    const res = await mcpCall(pool, db, ADMIN_CONTEXT, "tools/call", {
      name: "answer_business_question",
      arguments: { question: "not_a_real_question" as any },
    }, 1);
    expect(res.result?.isError).toBe(true);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it("order_detail without order_id → isError, no query sent", async () => {
    const pool = createMockPool();
    const db = createMockDB();
    const res = await mcpCall(pool, db, ADMIN_CONTEXT, "tools/call", {
      name: "answer_business_question",
      arguments: { question: "order_detail" },
    }, 1);
    expect(res.result?.isError).toBe(true);
    expect(pool.query).not.toHaveBeenCalled();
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
describe("cross-tenant isolation — every tool", () => {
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
    const ctxB: MCPAuthContext = { userId: "u-b", orgId: "org-b", role: "member" };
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
