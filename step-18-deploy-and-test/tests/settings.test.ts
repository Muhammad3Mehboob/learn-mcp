import { describe, it, expect } from "vitest";
import type { QueryResult } from "pg";
import { buildMcpHandler, type MCPAuthContext } from "../src/index";
import { SafeToolError } from "../src/safety";
import {
  CompanySettingsSchema,
  DEFAULT_COMPANY_SETTINGS,
  SETTINGS_CACHE_TTL_SECONDS,
  UpdateCompanySettingsInput,
  getCompanySettings,
  updateCompanySettings,
  type SettingsKv,
} from "../src/settings";
import { tenantKey, type TenantContext, type TenantDb, type TenantTx } from "../src/tenant";
import { createMemoryUserState } from "./helpers/memory-user-state";

// Unit tests for the per-company settings module. A fake TenantDb records the
// exact SQL and bound parameters, and a fake KV records keys and TTLs, so we can
// prove the cache key comes from the verified tenant and the write stays inside
// forTenant without needing a deployed Worker.

const ADMIN: TenantContext = {
  orgId: "org-a",
  userId: "user-a",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};

const MEMBER: TenantContext = { ...ADMIN, role: "member" };

interface QueryCall {
  sql: string;
  params: unknown[];
}

function createFakeTenantDb(options: {
  selectRows?: Record<string, unknown>[];
  upsertRows?: Record<string, unknown>[];
} = {}) {
  const calls: QueryCall[] = [];
  const tx: TenantTx = {
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      const isUpsert = /insert\s+into\s+public\.company_settings/i.test(sql);
      const isSelect = /from\s+public\.company_settings/i.test(sql);
      const rows =
        (isUpsert ? options.upsertRows : undefined) ??
        (isSelect ? options.selectRows : undefined) ??
        [];
      return {
        rows,
        rowCount: rows.length,
        fields: [],
      } as unknown as QueryResult;
    },
  };
  const tenantDb = {
    async forTenant<T>(scope: { orgId: string }, fn: (tx: TenantTx) => Promise<T>) {
      // Mirror runTenantTransaction so tests see set_config as a bound value.
      await tx.query("begin", []);
      await tx.query("select set_config('app.tenant_id', $1, true)", [scope.orgId]);
      const result = await fn(tx);
      await tx.query("commit", []);
      return result;
    },
  } as unknown as TenantDb;
  return { tenantDb, calls };
}

function createFakeKv(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  const puts: Array<{ key: string; value: string; ttl?: number }> = [];
  const deletes: string[] = [];
  const fail = { get: false, put: false, delete: false };
  const kv: SettingsKv = {
    async get(key) {
      if (fail.get) throw new Error("kv unavailable");
      return store.get(key) ?? null;
    },
    async put(key, value, options) {
      if (fail.put) throw new Error("kv unavailable");
      puts.push({ key, value, ttl: options?.expirationTtl });
      store.set(key, value);
    },
    async delete(key) {
      if (fail.delete) throw new Error("kv unavailable");
      deletes.push(key);
      store.delete(key);
    },
  };
  return { kv, store, puts, deletes, fail };
}

function stubD1(): D1Database {
  return {
    prepare: () => ({
      bind: () => ({ all: async () => ({ results: [] }), first: async () => null }),
    }),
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

async function callTool(
  context: MCPAuthContext,
  name: string,
  args: Record<string, unknown>,
  deps: { settingsKv?: SettingsKv },
  tenantDb: TenantDb = createFakeTenantDb().tenantDb
): Promise<any> {
  const handler = buildMcpHandler(context, tenantDb, stubD1(), {
    ...deps,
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
  return parseMcpResponse(await res.text());
}

describe("company settings validation", () => {
  it("rejects tenant or user identifiers and malformed values in the update input", () => {
    expect(
      UpdateCompanySettingsInput.safeParse({ currency: "USD", org_id: "org-b" }).success
    ).toBe(false);
    expect(
      UpdateCompanySettingsInput.safeParse({ currency: "USD", user_id: "user-b" }).success
    ).toBe(false);
    expect(UpdateCompanySettingsInput.safeParse({ currency: "usd" }).success).toBe(false);
    expect(
      UpdateCompanySettingsInput.safeParse({ fiscal_year_start_month: 13 }).success
    ).toBe(false);
    expect(
      UpdateCompanySettingsInput.safeParse({ sales_threshold_cents: -1 }).success
    ).toBe(false);
    expect(UpdateCompanySettingsInput.safeParse({}).success).toBe(false);
    expect(UpdateCompanySettingsInput.safeParse({ currency: "EUR" }).success).toBe(true);
  });

  it("uses tenantKey(ctx, 'settings') for the cache key", () => {
    expect(tenantKey(ADMIN, "settings")).toBe("org:org-a:settings");
    expect(tenantKey(MEMBER, "settings")).toBe("org:org-a:settings");
  });
});

describe("getCompanySettings", () => {
  it("returns the cached settings without touching the database", async () => {
    const settings = { currency: "EUR", fiscal_year_start_month: 7, sales_threshold_cents: 5000 };
    const kv = createFakeKv({ "org:org-a:settings": JSON.stringify(settings) });
    const { tenantDb, calls } = createFakeTenantDb();

    const result = await getCompanySettings(ADMIN, tenantDb, kv.kv);

    expect(result).toEqual({ settings, source: "kv" });
    expect(calls).toHaveLength(0);
  });

  it("reads Neon inside forTenant with app.tenant_id bound, then caches by tenant key", async () => {
    const row = { currency: "GBP", fiscal_year_start_month: 4, sales_threshold_cents: 900 };
    const kv = createFakeKv();
    const { tenantDb, calls } = createFakeTenantDb({ selectRows: [row] });

    const result = await getCompanySettings(ADMIN, tenantDb, kv.kv);

    expect(result).toEqual({
      settings: { currency: "GBP", fiscal_year_start_month: 4, sales_threshold_cents: 900 },
      source: "database",
    });
    expect(calls.map((c) => c.sql)).toEqual([
      "begin",
      "select set_config('app.tenant_id', $1, true)",
      expect.stringContaining("from public.company_settings"),
      "commit",
    ]);
    expect(calls[1]!.params).toEqual(["org-a"]);
    expect(calls[2]!.params).toEqual(["org-a"]);
    expect(calls[2]!.sql).toContain("org_id = $1");
    expect(kv.puts).toEqual([
      {
        key: "org:org-a:settings",
        value: JSON.stringify(result.settings),
        ttl: SETTINGS_CACHE_TTL_SECONDS,
      },
    ]);
  });

  it("returns defaults when the company has no row and caches nothing", async () => {
    const kv = createFakeKv();
    const { tenantDb } = createFakeTenantDb({ selectRows: [] });

    const result = await getCompanySettings(ADMIN, tenantDb, kv.kv);

    expect(result).toEqual({ settings: DEFAULT_COMPANY_SETTINGS, source: "defaults" });
    expect(CompanySettingsSchema.safeParse(result.settings).success).toBe(true);
    expect(kv.puts).toHaveLength(0);
  });

  it("discards a corrupt cache entry and falls back to Neon", async () => {
    const kv = createFakeKv({ "org:org-a:settings": "not-json" });
    const { tenantDb, calls } = createFakeTenantDb({
      selectRows: [{ currency: "USD", fiscal_year_start_month: 1, sales_threshold_cents: 100 }],
    });

    const result = await getCompanySettings(ADMIN, tenantDb, kv.kv);

    expect(result.source).toBe("database");
    expect(kv.deletes).toEqual(["org:org-a:settings"]);
    expect(calls.some((c) => c.sql.includes("from public.company_settings"))).toBe(true);
  });

  it("falls back to Neon when KV is unavailable", async () => {
    const kv = createFakeKv();
    kv.fail.get = true;
    const { tenantDb } = createFakeTenantDb({
      selectRows: [{ currency: "CAD", fiscal_year_start_month: 2, sales_threshold_cents: 250 }],
    });

    const result = await getCompanySettings(ADMIN, tenantDb, kv.kv);

    expect(result.source).toBe("database");
    expect(result.settings.currency).toBe("CAD");
  });
});

describe("updateCompanySettings", () => {
  it("merges a partial update, upserts by org_id inside forTenant, and clears the cache", async () => {
    const current = { currency: "USD", fiscal_year_start_month: 1, sales_threshold_cents: 0 };
    const saved = { currency: "EUR", fiscal_year_start_month: 1, sales_threshold_cents: 0 };
    const kv = createFakeKv({ "org:org-a:settings": JSON.stringify(current) });
    const { tenantDb, calls } = createFakeTenantDb({
      selectRows: [current],
      upsertRows: [saved],
    });

    const result = await updateCompanySettings(ADMIN, tenantDb, kv.kv, { currency: "EUR" });

    expect(result).toEqual(saved);
    const upsert = calls.find((c) => c.sql.includes("insert into public.company_settings"))!;
    expect(upsert.params).toEqual(["org-a", "EUR", 1, 0]);
    expect(upsert.sql).toContain("where public.company_settings.org_id = $1");
    expect(calls[1]!.params).toEqual(["org-a"]);
    expect(kv.deletes).toEqual(["org:org-a:settings"]);
  });

  it("refuses to leave a stale cache: saves the new settings and asks the caller to retry", async () => {
    const saved = { currency: "JPY", fiscal_year_start_month: 3, sales_threshold_cents: 10 };
    const kv = createFakeKv();
    kv.fail.delete = true;
    const { tenantDb } = createFakeTenantDb({ upsertRows: [saved] });

    await expect(
      updateCompanySettings(ADMIN, tenantDb, kv.kv, { currency: "JPY" })
    ).rejects.toBeInstanceOf(SafeToolError);
    expect(kv.puts).toEqual([
      {
        key: "org:org-a:settings",
        value: JSON.stringify(saved),
        ttl: SETTINGS_CACHE_TTL_SECONDS,
      },
    ]);
  });
});

describe("settings tools", () => {
  it("get_company_settings marks its result private and returns the settings", async () => {
    const settings = { currency: "USD", fiscal_year_start_month: 1, sales_threshold_cents: 0 };
    const kv = createFakeKv();
    const res = await callTool(ADMIN, "get_company_settings", {}, { settingsKv: kv.kv });

    expect(res.error).toBeUndefined();
    expect(res.result.isError).toBeFalsy();
    expect(res.result.structuredContent).toEqual({
      settings,
      source: "defaults",
      cacheScope: "private",
    });
  });

  it("update_company_settings denies a member with a 403-style error and never writes", async () => {
    const kv = createFakeKv();
    const res = await callTool(MEMBER, "update_company_settings", { currency: "EUR" }, {
      settingsKv: kv.kv,
    });

    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toContain("requires the admin role");
    expect(kv.deletes).toHaveLength(0);
  });

  it("update_company_settings lets an admin change settings and clears the cache", async () => {
    const kv = createFakeKv();
    const saved = { currency: "EUR", fiscal_year_start_month: 1, sales_threshold_cents: 0 };
    const { tenantDb } = createFakeTenantDb({ upsertRows: [saved] });
    const res = await callTool(
      ADMIN,
      "update_company_settings",
      { currency: "EUR" },
      { settingsKv: kv.kv },
      tenantDb
    );

    expect(res.result.isError).toBeFalsy();
    expect(res.result.structuredContent.updated).toBe(true);
    expect(res.result.structuredContent.settings.currency).toBe("EUR");
    expect(res.result.structuredContent.cacheScope).toBe("private");
  });
});
