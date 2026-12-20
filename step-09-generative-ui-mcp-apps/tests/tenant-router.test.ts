import { describe, it, expect, vi } from "vitest";
import type { Client } from "pg";
import {
  createTenantDbClient,
  resolveTenantBinding,
} from "../src/tenant-router";
import { createTenantDbFromClient, type TenantContext } from "../src/tenant";

const env = {
  HYPERDRIVE: { connectionString: "postgresql://shared.example/db" },
  HYPERDRIVE_ENTERPRISE: {
    connectionString: "postgresql://enterprise.example/db",
  },
};

function tenant(overrides: Partial<TenantContext> = {}): TenantContext {
  return {
    orgId: "org-a",
    userId: "user-1",
    role: "member",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
    ...overrides,
  };
}

describe("tenant router", () => {
  it("routes a shared-tier company to the shared HYPERDRIVE binding", () => {
    const selected = resolveTenantBinding(tenant(), env);
    expect(selected.name).toBe("HYPERDRIVE");
    expect(selected.binding.connectionString).toBe(
      "postgresql://shared.example/db"
    );
  });

  it("routes an enterprise company to its dedicated Hyperdrive binding", () => {
    const selected = resolveTenantBinding(
      tenant({
        orgId: "org-enterprise",
        tier: "enterprise",
        databaseBinding: "HYPERDRIVE_ENTERPRISE",
      }),
      env
    );
    expect(selected.name).toBe("HYPERDRIVE_ENTERPRISE");
    expect(selected.binding.connectionString).toBe(
      "postgresql://enterprise.example/db"
    );
  });

  it("rejects a shared tenant using a dedicated binding", () => {
    expect(() =>
      resolveTenantBinding(
        tenant({ tier: "shared", databaseBinding: "HYPERDRIVE_ENTERPRISE" }),
        env
      )
    ).toThrow("Shared tier must use the shared database binding");
  });

  it("rejects an enterprise tenant pointing back at the shared binding", () => {
    expect(() =>
      resolveTenantBinding(
        tenant({ tier: "enterprise", databaseBinding: "HYPERDRIVE" }),
        env
      )
    ).toThrow("Enterprise tier must use a dedicated database binding");
  });

  it("fails closed for an unknown binding name or unconfigured binding", () => {
    expect(() =>
      resolveTenantBinding(
        tenant({ tier: "enterprise", databaseBinding: "NOT_A_BINDING" }),
        env
      )
    ).toThrow("Invalid tenant database binding");
    expect(() =>
      resolveTenantBinding(
        tenant({ tier: "enterprise", databaseBinding: "HYPERDRIVE_MISSING" }),
        env
      )
    ).toThrow("not configured");
  });

  it("returns a request-scoped client connected with the selected binding", async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params: params ?? [] });
      return { rows: [], rowCount: 0, fields: [] };
    });
    const connect = vi.fn(async () => {});
    const end = vi.fn(async () => {});
    const fakeClient = { query, connect, end } as unknown as Client;
    const createClient = vi.fn(() => fakeClient);

    const { client, bindingName } = await createTenantDbClient(
      tenant({
        orgId: "org-enterprise",
        tier: "enterprise",
        databaseBinding: "HYPERDRIVE_ENTERPRISE",
      }),
      env,
      createClient
    );

    expect(bindingName).toBe("HYPERDRIVE_ENTERPRISE");
    expect(createClient).toHaveBeenCalledWith(
      "postgresql://enterprise.example/db"
    );
    expect(connect).toHaveBeenCalledTimes(1);
    expect(client).toBe(fakeClient);

    // The shared forTenant wrapper works with the request's Client and sets
    // the company only for the transaction.
    const tenantDb = createTenantDbFromClient(client);
    await tenantDb.forTenant({ orgId: "org-enterprise" }, async (tx) => {
      await tx.query("select 1");
    });
    expect(queries.map((q) => q.sql)).toEqual([
      "begin",
      "select set_config('app.tenant_id', $1, true)",
      "select 1",
      "commit",
    ]);
    expect(queries[1]!.params).toEqual(["org-enterprise"]);
  });
});
