import { describe, it, expect, vi } from "vitest";
import type { Pool } from "pg";
import {
  createTenantDb,
  tenantKey,
  tenantObjectName,
  type TenantContext,
  type TenantEnvelope,
} from "../src/tenant";

interface QueryCall {
  sql: string;
  params: unknown[];
}

function createMockPool() {
  const calls: QueryCall[] = [];
  const release = vi.fn();
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params: params ?? [] });
    return { rows: [], rowCount: 0, fields: [] };
  });
  const connect = vi.fn(async () => ({ query, release }));
  return {
    pool: { connect } as unknown as Pool,
    calls,
    connect,
    query,
    release,
  };
}

describe("forTenant", () => {
  it("opens a transaction, sets app.tenant_id as a bound parameter, runs the callback and commits", async () => {
    const mock = createMockPool();
    const tenantDb = createTenantDb(mock.pool);

    const result = await tenantDb.forTenant({ orgId: "org-a" }, async (tx) => {
      await tx.query("select * from orders where org_id = $1", ["org-a"]);
      return "ok";
    });

    expect(result).toBe("ok");
    expect(mock.calls.map((c) => c.sql)).toEqual([
      "begin",
      "select set_config('app.tenant_id', $1, true)",
      "select * from orders where org_id = $1",
      "commit",
    ]);
    expect(mock.calls[1]?.params).toEqual(["org-a"]);
    expect(mock.calls.every((c) => !c.sql.includes("org-a"))).toBe(true);
    expect(mock.release).toHaveBeenCalledTimes(1);
  });

  it("rolls back, preserves the error and releases the connection when the callback throws", async () => {
    const mock = createMockPool();
    const tenantDb = createTenantDb(mock.pool);
    const failure = new Error("boom");

    await expect(
      tenantDb.forTenant({ orgId: "org-b" }, async (tx) => {
        await tx.query("select 1");
        throw failure;
      })
    ).rejects.toBe(failure);

    expect(mock.calls.map((c) => c.sql)).toEqual([
      "begin",
      "select set_config('app.tenant_id', $1, true)",
      "select 1",
      "rollback",
    ]);
    expect(mock.calls[1]?.params).toEqual(["org-b"]);
    expect(mock.release).toHaveBeenCalledTimes(1);
  });

  it("rejects a missing orgId before connecting", async () => {
    const mock = createMockPool();
    const tenantDb = createTenantDb(mock.pool);

    await expect(
      tenantDb.forTenant({ orgId: "" }, async () => "never")
    ).rejects.toThrow("non-empty orgId");
    expect(mock.connect).not.toHaveBeenCalled();
  });
});

const CTX_A: TenantContext = {
  orgId: "org-a",
  userId: "user-1",
  role: "member",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};

const CTX_A_OTHER_USER: TenantContext = {
  ...CTX_A,
  userId: "user-2",
};

const CTX_B: TenantContext = {
  ...CTX_A,
  orgId: "org-b",
};

describe("tenantKey", () => {
  it("builds a KV key that starts with the verified company", () => {
    expect(tenantKey(CTX_A, "settings")).toBe("org:org-a:settings");
    expect(tenantKey(CTX_A, "user", "user-1", "note", "n1")).toBe(
      "org:org-a:user:user-1:note:n1"
    );
  });

  it("keeps two companies apart even when they use the same local parts", () => {
    expect(tenantKey(CTX_A, "settings")).not.toBe(
      tenantKey(CTX_B, "settings")
    );
    expect(tenantKey(CTX_A, "settings")).toMatch(/^org:org-a:/);
    expect(tenantKey(CTX_B, "settings")).toMatch(/^org:org-b:/);
  });

  it("rejects a missing context, missing parts and empty segments", () => {
    expect(() => tenantKey(CTX_A)).toThrow("at least one key part");
    expect(() => tenantKey(CTX_A, "")).toThrow("non-empty string");
    expect(() => tenantKey(CTX_A, "settings", "")).toThrow("non-empty string");
    expect(() =>
      tenantKey({ ...CTX_A, orgId: "" }, "settings")
    ).toThrow("TenantContext.orgId");
    expect(() =>
      tenantKey(undefined as unknown as TenantContext, "settings")
    ).toThrow("tenant context");
  });
});

describe("tenantObjectName", () => {
  it("builds a Durable Object name from the company and user", () => {
    expect(tenantObjectName(CTX_A)).toBe("org:org-a:user:user-1");
  });

  it("separates the same user ID in different companies and different users in one company", () => {
    expect(tenantObjectName(CTX_A)).not.toBe(
      tenantObjectName({ ...CTX_A, orgId: "org-b" })
    );
    expect(tenantObjectName(CTX_A)).not.toBe(tenantObjectName(CTX_A_OTHER_USER));
  });

  it("rejects a missing context and empty org or user IDs", () => {
    expect(() =>
      tenantObjectName({ ...CTX_A, orgId: "" })
    ).toThrow("TenantContext.orgId");
    expect(() =>
      tenantObjectName({ ...CTX_A, userId: "" })
    ).toThrow("TenantContext.userId");
    expect(() =>
      tenantObjectName(undefined as unknown as TenantContext)
    ).toThrow("tenant context");
  });
});

describe("TenantEnvelope", () => {
  it("carries the company, user and request ID for background work", () => {
    const envelope: TenantEnvelope = {
      orgId: CTX_A.orgId,
      userId: CTX_A.userId,
      requestId: "req-1",
    };
    expect(envelope).toEqual({
      orgId: "org-a",
      userId: "user-1",
      requestId: "req-1",
    });
  });
});
