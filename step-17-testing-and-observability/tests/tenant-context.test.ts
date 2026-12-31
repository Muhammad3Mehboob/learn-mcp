import { describe, it, expect, vi } from "vitest";
import type { Pool } from "pg";
import type { JWTPayload } from "../src/auth";
import { ORG_CLAIM } from "../src/auth";
import { buildMcpHandler, type MCPAuthContext } from "../src/index";
import { resolveTenantContext } from "../src/tenant";
import { createMemoryUserState } from "./helpers/memory-user-state";

// Tenant-context negative tests:
// - a token whose member was removed from the company is refused next call
// - a demoted admin loses admin-only tools on the next call
// - no tool accepts an org_id or user_id argument naming another company/user

interface MembershipRow {
  userId: string;
  orgId: string;
  role: string;
}

function createMutableDB(initial: MembershipRow[]) {
  const rows = new Map(
    initial.map((m) => [`${m.orgId}:${m.userId}`, { ...m }])
  );
  const tenantRows = new Map<string, { tier: string; databaseBinding: string }>();
  for (const m of initial) {
    if (!tenantRows.has(m.orgId)) {
      tenantRows.set(m.orgId, { tier: "shared", databaseBinding: "HYPERDRIVE" });
    }
  }
  const queries: Array<{ sql: string; params: unknown[] }> = [];

  function makeStmt(sql: string) {
    let params: unknown[] = [];
    const stmt = {
      bind(...p: unknown[]) {
        params = p;
        return stmt;
      },
      async first<T>() {
        queries.push({ sql, params });
        if (/from\s+member/i.test(sql)) {
          const [userId, organizationId] = params as [string, string];
          const row = rows.get(`${organizationId}:${userId}`);
          return (row ? { role: row.role } : null) as T | null;
        }
        if (/from\s+tenants/i.test(sql)) {
          const [orgId] = params as [string];
          const row = tenantRows.get(orgId);
          return (row
            ? { tier: row.tier, database_binding: row.databaseBinding }
            : null) as T | null;
        }
        return null;
      },
      async all<T>() {
        queries.push({ sql, params });
        if (/from\s+member/i.test(sql)) {
          const [organizationId] = params as [string];
          const results = [...rows.values()]
            .filter((r) => r.orgId === organizationId)
            .map((r) => ({ userId: r.userId, role: r.role })) as T[];
          return { results };
        }
        return { results: [] as T[] };
      },
      async run() {
        queries.push({ sql, params });
        return {};
      },
    };
    return stmt;
  }

  const db = {
    prepare(sql: string) {
      return makeStmt(sql);
    },
    batch: async () => [],
    exec: async () => ({}),
    dump: async () => ({}),
    funcs: {} as any,
    pragma: async () => ({}),
    snapshot: () => ({ prepare: (sql: string) => makeStmt(sql) }),
  } as unknown as D1Database;

  return {
    db,
    queries,
    setRole(userId: string, orgId: string, role: string) {
      const row = rows.get(`${orgId}:${userId}`);
      if (!row) throw new Error("test membership missing");
      row.role = role;
    },
    remove(userId: string, orgId: string) {
      rows.delete(`${orgId}:${userId}`);
    },
    setTenant(orgId: string, tier: string, databaseBinding: string) {
      tenantRows.set(orgId, { tier, databaseBinding });
    },
    removeTenant(orgId: string) {
      tenantRows.delete(orgId);
    },
  };
}

function claimsFor(userId: string, orgId?: string): JWTPayload {
  return {
    sub: userId,
    ...(orgId ? { [ORG_CLAIM]: orgId } : {}),
  } as unknown as JWTPayload;
}

function createMockPool() {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params: params ?? [] });
    return { rows: [], rowCount: 0, fields: [] };
  });
  const release = vi.fn();
  const connect = vi.fn(async () => ({ query, release }));
  return { pool: { connect } as unknown as Pool, calls };
}

function parseMCPResponse(body: string): any {
  if (body.includes("data: ")) {
    const line = body.split("\n").find((l) => l.trim().startsWith("data: "));
    return line
      ? JSON.parse(line.trim().slice(6))
      : { error: { code: -32603, message: "No data line" } };
  }
  return JSON.parse(body);
}

async function mcpCall(
  pool: Pool,
  db: D1Database,
  context: MCPAuthContext,
  name: string,
  args: Record<string, unknown>
): Promise<any> {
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
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    {} as never,
    {} as never
  );
  return parseMCPResponse(await res.text());
}

describe("resolveTenantContext", () => {
  it("resolves { orgId, userId, role, tier } from the verified token and D1 membership", async () => {
    const mock = createMutableDB([
      { userId: "u1", orgId: "org-a", role: "admin" },
    ]);
    const result = await resolveTenantContext(
      claimsFor("u1", "org-a"),
      mock.db
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.context).toEqual({
        orgId: "org-a",
        userId: "u1",
        role: "admin",
        tier: "shared",
        databaseBinding: "HYPERDRIVE",
      });
    }
    expect(mock.queries).toHaveLength(2);
    expect(mock.queries[0]!.sql).toMatch(/from\s+member/i);
    expect(mock.queries[0]!.params).toEqual(["u1", "org-a"]);
    expect(mock.queries[1]!.sql).toMatch(/from\s+tenants/i);
    expect(mock.queries[1]!.params).toEqual(["org-a"]);
  });

  it("reads an enterprise tenant's dedicated binding from D1", async () => {
    const mock = createMutableDB([
      { userId: "u1", orgId: "org-enterprise", role: "admin" },
    ]);
    mock.setTenant("org-enterprise", "enterprise", "HYPERDRIVE_ENTERPRISE");
    const result = await resolveTenantContext(
      claimsFor("u1", "org-enterprise"),
      mock.db
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.context.tier).toBe("enterprise");
      expect(result.context.databaseBinding).toBe("HYPERDRIVE_ENTERPRISE");
    }
  });

  it("fails closed when the tenants mapping row is missing", async () => {
    const mock = createMutableDB([
      { userId: "u1", orgId: "org-a", role: "admin" },
    ]);
    mock.removeTenant("org-a");
    const result = await resolveTenantContext(
      claimsFor("u1", "org-a"),
      mock.db
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.body).toContain("not configured");
    }
  });

  it("fails closed when shared tier points at a dedicated binding", async () => {
    const mock = createMutableDB([
      { userId: "u1", orgId: "org-a", role: "admin" },
    ]);
    mock.setTenant("org-a", "shared", "HYPERDRIVE_ENTERPRISE");
    const result = await resolveTenantContext(
      claimsFor("u1", "org-a"),
      mock.db
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(500);
  });

  it("refuses a missing organization claim or subject", async () => {
    const mock = createMutableDB([
      { userId: "u1", orgId: "org-a", role: "admin" },
    ]);
    const noOrg = await resolveTenantContext(claimsFor("u1"), mock.db);
    expect(noOrg.ok).toBe(false);
    if (!noOrg.ok) {
      expect(noOrg.status).toBe(403);
      expect(noOrg.body).toContain("No organization");
    }

    const noSub = await resolveTenantContext(
      { [ORG_CLAIM]: "org-a" } as unknown as JWTPayload,
      mock.db
    );
    expect(noSub.ok).toBe(false);
    if (!noSub.ok) {
      expect(noSub.status).toBe(403);
      expect(noSub.body).toContain("No subject");
    }
  });

  it("refuses a token that names a company the user does not belong to", async () => {
    const mock = createMutableDB([
      { userId: "u1", orgId: "org-a", role: "admin" },
    ]);
    const result = await resolveTenantContext(
      claimsFor("u1", "org-b"),
      mock.db
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.body).toContain("not a member");
    }
  });

  it("removed member's still-valid token is refused on the next request", async () => {
    const mock = createMutableDB([
      { userId: "u1", orgId: "org-a", role: "member" },
    ]);
    const claims = claimsFor("u1", "org-a");

    const before = await resolveTenantContext(claims, mock.db);
    expect(before.ok).toBe(true);

    mock.remove("u1", "org-a");

    // Same token, same company claim; only the membership row changed.
    const after = await resolveTenantContext(claims, mock.db);
    expect(after.ok).toBe(false);
    if (!after.ok) {
      expect(after.status).toBe(403);
      expect(after.body).toContain("not a member");
    }
  });

  it("only an explicit admin membership grants admin; other roles resolve as member", async () => {
    const mock = createMutableDB([
      { userId: "u1", orgId: "org-a", role: "admin" },
      { userId: "u2", orgId: "org-a", role: "owner" },
    ]);
    const admin = await resolveTenantContext(
      claimsFor("u1", "org-a"),
      mock.db
    );
    expect(admin.ok && admin.context.role).toBe("admin");

    const other = await resolveTenantContext(
      claimsFor("u2", "org-a"),
      mock.db
    );
    expect(other.ok && other.context.role).toBe("member");
  });

  it("demoted admin loses admin-only tools on the next request with the same token", async () => {
    const mock = createMutableDB([
      { userId: "u1", orgId: "org-a", role: "admin" },
    ]);
    const claims = claimsFor("u1", "org-a");
    const pool = createMockPool();

    const asAdmin = await resolveTenantContext(claims, mock.db);
    expect(asAdmin.ok).toBe(true);
    if (!asAdmin.ok) return;
    expect(asAdmin.context.role).toBe("admin");

    const adminCall = await mcpCall(
      pool.pool,
      mock.db,
      asAdmin.context,
      "list_company_members",
      {}
    );
    expect(adminCall.result?.isError).toBeFalsy();

    mock.setRole("u1", "org-a", "member");

    const asMember = await resolveTenantContext(claims, mock.db);
    expect(asMember.ok).toBe(true);
    if (!asMember.ok) return;
    expect(asMember.context.role).toBe("member");

    const listQueriesBefore = mock.queries.filter((q) =>
      /select\s+userId,\s*role\s+from\s+member/i.test(q.sql)
    ).length;

    const denied = await mcpCall(
      pool.pool,
      mock.db,
      asMember.context,
      "list_company_members",
      {}
    );
    expect(denied.result?.isError).toBe(true);
    expect(denied.result?.content?.[0]?.text).toContain(
      "requires the admin role"
    );

    const listQueriesAfter = mock.queries.filter((q) =>
      /select\s+userId,\s*role\s+from\s+member/i.test(q.sql)
    ).length;
    expect(listQueriesAfter).toBe(listQueriesBefore);
  });
});

describe("no tool accepts an org_id or user_id argument", () => {
  const TOOL_CALLS: Array<[string, Record<string, unknown>]> = [
    ["describe_schema", {}],
    ["answer_business_question", { question: "recent_orders" }],
    ["list_orders", {}],
    ["get_sales_summary", { group_by: "month" }],
    [
      "create_order",
      {
        customer_id: "cust-1",
        items: [{ product_id: "prod-1", quantity: 1 }],
      },
    ],
    ["compare_designs", { question: "orders_by_status" }],
    ["list_company_members", {}],
    ["list_my_companies", {}],
    ["get_company_settings", {}],
    ["update_company_settings", { currency: "USD" }],
    ["invite_member", { email: "invitee@example.com", role: "member" }],
    ["remove_member", { target_user_id: "u-other" }],
  ];

  const CONTEXT: MCPAuthContext = {
    userId: "admin-user-1",
    orgId: "org-a",
    role: "admin",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
  };

  it.each(TOOL_CALLS)(
    "%s rejects an org_id argument naming another company",
    async (name, args) => {
      const mock = createMutableDB([
        { userId: "admin-user-1", orgId: "org-a", role: "admin" },
      ]);
      const pool = createMockPool();
      const res = await mcpCall(pool.pool, mock.db, CONTEXT, name, {
        ...args,
        org_id: "org-b",
      });
      const rejected = res.error !== undefined || res.result?.isError === true;
      expect(rejected).toBe(true);
      // The rejection must be the unknown argument, not some earlier error.
      const message =
        (res.error?.message ?? "") +
        (res.result?.content?.[0]?.text ?? "");
      expect(message.toLowerCase()).toContain("org_id");
      expect(pool.calls).toHaveLength(0);
      expect(mock.queries).toHaveLength(0);
    }
  );

  it.each(TOOL_CALLS)(
    "%s rejects a user_id argument naming another user",
    async (name, args) => {
      const mock = createMutableDB([
        { userId: "admin-user-1", orgId: "org-a", role: "admin" },
      ]);
      const pool = createMockPool();
      const res = await mcpCall(pool.pool, mock.db, CONTEXT, name, {
        ...args,
        user_id: "another-user",
      });
      const rejected = res.error !== undefined || res.result?.isError === true;
      expect(rejected).toBe(true);
      const message =
        (res.error?.message ?? "") +
        (res.result?.content?.[0]?.text ?? "");
      expect(message.toLowerCase()).toContain("user_id");
      expect(pool.calls).toHaveLength(0);
      expect(mock.queries).toHaveLength(0);
    }
  );
});
