import { describe, it, expect, vi } from "vitest";
import type { Pool } from "pg";
import { createTenantDb } from "../src/tenant";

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
