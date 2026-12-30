import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import type { QueryResult } from "pg";
import { buildMcpHandler, type MCPAuthContext } from "../src/index";
import { UpdateCompanyPlaybookInput } from "../src/playbook";
import type { SettingsKv } from "../src/settings";
import { type TenantContext, type TenantDb, type TenantTx } from "../src/tenant";
import { createMemoryUserState } from "./helpers/memory-user-state";

// Unit tests for the skills over MCP extension: the shared
// monthly-sales-review skill plus the per-company company-playbook skill.
// A fake TenantDb serves playbook and settings rows per organization, so
// the tests prove the skills/list, skills/get, resources/read behavior,
// cross-tenant isolation and the admin-only update tool without a
// deployed Worker.

const ADMIN: TenantContext = {
  orgId: "org-a",
  userId: "user-a",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};

const MEMBER: TenantContext = { ...ADMIN, role: "member" };

const ADMIN_B: TenantContext = { ...ADMIN, orgId: "org-b" };

const PLAYBOOK_A = {
  monthly_sales_target_cents: 5000000,
  product_terms: "Net 30 days.",
  sign_off_steps: "1. Review the monthly sales target.",
};

const PLAYBOOK_B = {
  monthly_sales_target_cents: 2500000,
  product_terms: "Net 60 days.",
  sign_off_steps: "1. Check the monthly sales target.",
};

const SETTINGS_ROW = {
  currency: "USD",
  fiscal_year_start_month: 1,
  sales_threshold_cents: 0,
};

interface QueryCall {
  sql: string;
  params: unknown[];
}

function createFakeTenantDb(options: {
  playbookRows?: Record<string, Record<string, unknown>>;
  settingsRows?: Record<string, Record<string, unknown>>;
  playbookUpserts?: Array<{ orgId: string; params: unknown[] }>;
} = {}) {
  const calls: QueryCall[] = [];
  const tx: TenantTx = {
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      if (/from\s+public\.company_playbook/i.test(sql)) {
        const orgId = params[0] as string;
        const row = options.playbookRows?.[orgId];
        return {
          rows: row ? [row] : [],
          rowCount: row ? 1 : 0,
          fields: [],
        } as unknown as QueryResult;
      }
      if (/from\s+public\.company_settings/i.test(sql)) {
        const orgId = params[0] as string;
        const row = options.settingsRows?.[orgId];
        return {
          rows: row ? [row] : [],
          rowCount: row ? 1 : 0,
          fields: [],
        } as unknown as QueryResult;
      }
      if (/insert\s+into\s+public\.company_playbook/i.test(sql)) {
        options.playbookUpserts = options.playbookUpserts ?? [];
        options.playbookUpserts.push({
          orgId: params[0] as string,
          params,
        });
        // The update tool parses the returned row back into a playbook.
        const saved = {
          monthly_sales_target_cents: params[1],
          product_terms: params[2],
          sign_off_steps: params[3],
        };
        // Store the saved row so later reads see the update.
        if (!options.playbookRows) {
          options.playbookRows = {};
        }
        options.playbookRows[params[0] as string] = saved;
        return {
          rows: [saved],
          rowCount: 1,
          fields: [],
        } as unknown as QueryResult;
      }
      return { rows: [], rowCount: 0, fields: [] } as unknown as QueryResult;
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
  const kv: SettingsKv = {
    async get(key) {
      return store.get(key) ?? null;
    },
    async put(key, value, options) {
      puts.push({ key, value, ttl: options?.expirationTtl });
      store.set(key, value);
    },
    async delete(key) {
      deletes.push(key);
      store.delete(key);
    },
  };
  return { kv, store, puts, deletes };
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

async function sendMcpRequest(
  context: MCPAuthContext,
  tenantDb: TenantDb,
  deps: { settingsKv?: SettingsKv },
  method: string,
  params: Record<string, unknown>,
  extraHeaders: Record<string, string> = {}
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
        ...extraHeaders,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params,
      }),
    }),
    {} as never,
    {} as never
  );
  return parseMcpResponse(await res.text());
}

// ============================================================================
// Input validation
// ============================================================================

describe("UpdateCompanyPlaybookInput", () => {
  it("accepts a partial update and rejects empty, unknown or oversized input", () => {
    expect(UpdateCompanyPlaybookInput.safeParse({}).success).toBe(false);
    expect(
      UpdateCompanyPlaybookInput.safeParse({ product_terms: "x", org_id: "org-b" }).success
    ).toBe(false);
    expect(UpdateCompanyPlaybookInput.safeParse({ product_terms: "x" }).success).toBe(true);
    expect(
      UpdateCompanyPlaybookInput.safeParse({ product_terms: "x".repeat(1001) }).success
    ).toBe(false);
    expect(UpdateCompanyPlaybookInput.safeParse({ monthly_sales_target_cents: -1 }).success).toBe(false);
  });
});

// ============================================================================
// Skills list, get and resources/read
// ============================================================================

describe("skills extension", () => {
  it("skills/list returns the shared skill and the request tenant's company-playbook", async () => {
    const kv = createFakeKv();
    const { tenantDb } = createFakeTenantDb({
      playbookRows: { "org-a": PLAYBOOK_A, "org-b": PLAYBOOK_B },
      settingsRows: { "org-a": SETTINGS_ROW },
    });

    const res = await sendMcpRequest(ADMIN, tenantDb, { settingsKv: kv.kv }, "skills/list", {});
    expect(res.result).toBeDefined();
    const skills = res.result.skills;
    const uris = skills.map((s: any) => s.uri);
    expect(uris).toContain("skill://monthly-sales-review/SKILL.md");
    expect(uris).toContain("skill://company-playbook/SKILL.md");
    for (const skill of skills) {
      expect(skill.uri.endsWith("/SKILL.md")).toBe(true);
      expect(skill.frontmatter.name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(Array.isArray(skill.resources)).toBe(true);
      // The skill lists its files, including SKILL.md itself.
      expect(skill.resources.some((f: any) => f.uri === skill.uri)).toBe(true);
      for (const f of skill.resources) {
        expect(f.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
        expect(typeof f.size).toBe("number");
      }
    }
  });

  it("skills/list and skills/get carry cacheScope private for a modern client", async () => {
    const kv = createFakeKv();
    const { tenantDb } = createFakeTenantDb({
      playbookRows: { "org-a": PLAYBOOK_A, "org-b": PLAYBOOK_B },
      settingsRows: { "org-a": SETTINGS_ROW },
    });
    const modern = {
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "skills/list",
    };
    const meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    };

    const list = await sendMcpRequest(
      ADMIN,
      tenantDb,
      { settingsKv: kv.kv },
      "skills/list",
      { _meta: meta },
      modern
    );
    expect(list.result.cacheScope).toBe("private");
    expect(list.result.ttlMs).toBe(0);

    const get = await sendMcpRequest(
      ADMIN,
      tenantDb,
      { settingsKv: kv.kv },
      "skills/get",
      { uri: "skill://company-playbook/SKILL.md", _meta: meta },
      { ...modern, "Mcp-Method": "skills/get" }
    );
    expect(get.result.cacheScope).toBe("private");

    const read = await sendMcpRequest(
      ADMIN,
      tenantDb,
      { settingsKv: kv.kv },
      "resources/read",
      { uri: "skill://company-playbook/SKILL.md", _meta: meta },
      { ...modern, "Mcp-Method": "resources/read", "Mcp-Name": "skill://company-playbook/SKILL.md" }
    );
    expect(read.result.cacheScope).toBe("private");
    expect(read.result.ttlMs).toBe(0);
  });

  it("skills/get returns the shared skill entry; an unknown uri is a -32602 error", async () => {
    const kv = createFakeKv();
    const { tenantDb } = createFakeTenantDb({
      playbookRows: { "org-a": PLAYBOOK_A, "org-b": PLAYBOOK_B },
      settingsRows: { "org-a": SETTINGS_ROW },
    });

    const res = await sendMcpRequest(
      ADMIN,
      tenantDb,
      { settingsKv: kv.kv },
      "skills/get",
      { uri: "skill://monthly-sales-review/SKILL.md" }
    );
    expect(res.result.skill.uri).toBe("skill://monthly-sales-review/SKILL.md");
    expect(res.result.skill.frontmatter.name).toBe("monthly-sales-review");

    const bad = await sendMcpRequest(
      ADMIN,
      tenantDb,
      {},
      "skills/get",
      { uri: "skill://nope/SKILL.md" }
    );
    expect(bad.error).toBeDefined();
    expect(bad.error.code).toBe(-32602);
  });

  it("resources/read serves the shared SKILL.md and the request tenant's company-playbook SKILL.md", async () => {
    const kv = createFakeKv();
    const { tenantDb } = createFakeTenantDb({
      playbookRows: { "org-a": PLAYBOOK_A, "org-b": PLAYBOOK_B },
      settingsRows: { "org-a": SETTINGS_ROW },
    });

    const shared = await sendMcpRequest(
      ADMIN,
      tenantDb,
      { settingsKv: kv.kv },
      "resources/read",
      { uri: "skill://monthly-sales-review/SKILL.md" }
    );
    const sharedText = shared.result.contents[0].text;
    expect(sharedText).toContain("get_company_settings");
    expect(sharedText).toContain("get_sales_summary");
    expect(sharedText).toContain("list_orders");

    const cp = await sendMcpRequest(
      ADMIN,
      tenantDb,
      { settingsKv: kv.kv },
      "resources/read",
      { uri: "skill://company-playbook/SKILL.md" }
    );
    const cpText = cp.result.contents[0].text;
    expect(cpText).toContain('product_terms: "Net 30 days."');
    expect(cpText).toContain('monthly_sales_target_cents: "5000000"');
    // Cross-tenant isolation: org-b's playbook values never reach org-a.
    expect(cpText).not.toContain("Net 60 days.");
    expect(cpText).not.toContain("Check the monthly sales target.");
  });

  it("the company-playbook skill entry digest matches its SKILL.md content, and org-b's digest differs", async () => {
    const kv = createFakeKv();
    const { tenantDb } = createFakeTenantDb({
      playbookRows: { "org-a": PLAYBOOK_A, "org-b": PLAYBOOK_B },
      settingsRows: { "org-a": SETTINGS_ROW },
    });

    const res = await sendMcpRequest(
      ADMIN,
      tenantDb,
      { settingsKv: kv.kv },
      "skills/get",
      { uri: "skill://company-playbook/SKILL.md" }
    );
    expect(res.result.skill.frontmatter.name).toBe("company-playbook");

    const read = await sendMcpRequest(
      ADMIN,
      tenantDb,
      { settingsKv: kv.kv },
      "resources/read",
      { uri: "skill://company-playbook/SKILL.md" }
    );
    const text = read.result.contents[0].text;
    expect(text).toContain('product_terms: "Net 30 days."');
    expect(text).not.toContain("Net 60 days.");

    const digest = "sha256:" + createHash("sha256").update(text, "utf8").digest("hex");
    expect(
      (res.result.skill.resources as any[]).some(
        (f) => f.uri === "skill://company-playbook/SKILL.md" && f.digest === digest
      )
    ).toBe(true);

    // Company B's own playbook yields a different skill.
    const resB = await sendMcpRequest(
      ADMIN_B,
      tenantDb,
      { settingsKv: kv.kv },
      "skills/get",
      { uri: "skill://company-playbook/SKILL.md" }
    );
    const digestB = (resB.result.skill.resources as any[]).find(
      (f) => f.uri === "skill://company-playbook/SKILL.md"
    )!.digest;
    expect(digestB).not.toBe(digest);
  });

  it("org-b's company-playbook skill shows org-b's data only", async () => {
    const kv = createFakeKv();
    const { tenantDb } = createFakeTenantDb({
      playbookRows: { "org-a": PLAYBOOK_A, "org-b": PLAYBOOK_B },
      settingsRows: { "org-a": SETTINGS_ROW },
    });

    const res = await sendMcpRequest(
      ADMIN_B,
      tenantDb,
      { settingsKv: kv.kv },
      "skills/get",
      { uri: "skill://company-playbook/SKILL.md" }
    );
    expect(res.result.skill.frontmatter.name).toBe("company-playbook");

    const read = await sendMcpRequest(
      ADMIN_B,
      tenantDb,
      { settingsKv: kv.kv },
      "resources/read",
      { uri: "skill://company-playbook/SKILL.md" }
    );
    const text = read.result.contents[0].text;
    expect(text).toContain('product_terms: "Net 60 days."');
    expect(text).toContain('monthly_sales_target_cents: "2500000"');
    expect(text).not.toContain('product_terms: "Net 30 days."');
    expect(text).not.toContain("1. Review the monthly sales target.");
  });

  it("org-a's skills/list, skills/get and resources/read never show org-b's playbook values", async () => {
    const kv = createFakeKv();
    const { tenantDb } = createFakeTenantDb({
      playbookRows: { "org-a": PLAYBOOK_A, "org-b": PLAYBOOK_B },
      settingsRows: { "org-a": SETTINGS_ROW },
    });

    const list = await sendMcpRequest(
      ADMIN,
      tenantDb,
      { settingsKv: kv.kv },
      "skills/list",
      {}
    );
    const get = await sendMcpRequest(
      ADMIN,
      tenantDb,
      { settingsKv: kv.kv },
      "skills/get",
      { uri: "skill://company-playbook/SKILL.md" }
    );
    const read = await sendMcpRequest(
      ADMIN,
      tenantDb,
      { settingsKv: kv.kv },
      "resources/read",
      { uri: "skill://company-playbook/SKILL.md" }
    );

    // None of the three responses may contain org-b's playbook values.
    for (const [label, res] of [
      ["skills/list", list],
      ["skills/get", get],
      ["resources/read", read],
    ] as const) {
      const body = JSON.stringify(res);
      expect(body, label).not.toContain(PLAYBOOK_B.product_terms);
      expect(body, label).not.toContain(String(PLAYBOOK_B.monthly_sales_target_cents));
      expect(body, label).not.toContain(PLAYBOOK_B.sign_off_steps);
    }

    // The read result still serves org-a's own playbook.
    expect(read.result.contents[0].text).toContain(PLAYBOOK_A.product_terms);
  });

  it("the tools the shared skill tells the model to call all exist", async () => {
    const kv = createFakeKv();
    const { tenantDb } = createFakeTenantDb({
      playbookRows: { "org-a": PLAYBOOK_A, "org-b": PLAYBOOK_B },
      settingsRows: { "org-a": SETTINGS_ROW },
    });

    const res = await sendMcpRequest(ADMIN, tenantDb, {}, "tools/list", {});
    const names = (res.result.tools as any[]).map((t: any) => t.name);
    for (const tool of [
      "get_company_settings",
      "get_company_playbook",
      "get_sales_summary",
      "list_orders",
      "answer_business_question",
      "find_products",
      "describe_schema",
      "open_order_form",
      "create_order",
    ]) {
      expect(names).toContain(tool);
    }
  });
});

// ============================================================================
// get_company_playbook
// ============================================================================

// Clients that don't load skills (or skip the company-playbook skill) can
// still read the playbook through this read-only tool. Its values must match
// the skill and stay scoped to the caller's company.
describe("get_company_playbook", () => {
  it("returns the request tenant's playbook values for a member too", async () => {
    const { tenantDb } = createFakeTenantDb({
      playbookRows: { "org-a": PLAYBOOK_A, "org-b": PLAYBOOK_B },
      settingsRows: { "org-a": SETTINGS_ROW },
    });

    const res = await sendMcpRequest(
      MEMBER,
      tenantDb,
      {},
      "tools/call",
      { name: "get_company_playbook", arguments: {} }
    );
    expect(res.result.isError).toBeFalsy();
    expect(res.result.structuredContent.playbook).toEqual(PLAYBOOK_A);
    expect(res.result.structuredContent.cacheScope).toBe("private");
    expect(res.result.content[0].text).toContain("Net 30 days.");
    expect(res.result.content[0].text).not.toContain("Net 60 days.");
  });

  it("returns org-b's own playbook for org-b and never org-a's values", async () => {
    const { tenantDb } = createFakeTenantDb({
      playbookRows: { "org-a": PLAYBOOK_A, "org-b": PLAYBOOK_B },
      settingsRows: { "org-a": SETTINGS_ROW },
    });

    const resB = await sendMcpRequest(
      ADMIN_B,
      tenantDb,
      {},
      "tools/call",
      { name: "get_company_playbook", arguments: {} }
    );
    expect(resB.result.structuredContent.playbook).toEqual(PLAYBOOK_B);
    expect(resB.result.content[0].text).toContain(PLAYBOOK_B.product_terms);
    expect(resB.result.content[0].text).not.toContain(PLAYBOOK_A.product_terms);

    const resA = await sendMcpRequest(
      ADMIN,
      tenantDb,
      {},
      "tools/call",
      { name: "get_company_playbook", arguments: {} }
    );
    expect(JSON.stringify(resA)).not.toContain(PLAYBOOK_B.product_terms);
    expect(JSON.stringify(resA)).not.toContain(String(PLAYBOOK_B.monthly_sales_target_cents));
    expect(JSON.stringify(resA)).not.toContain(PLAYBOOK_B.sign_off_steps);
  });

  it("defaults when the company has no playbook row yet", async () => {
    const { tenantDb } = createFakeTenantDb();

    const res = await sendMcpRequest(
      ADMIN,
      tenantDb,
      {},
      "tools/call",
      { name: "get_company_playbook", arguments: {} }
    );
    expect(res.result.structuredContent.playbook).toEqual({
      monthly_sales_target_cents: 0,
      product_terms: "not set",
      sign_off_steps: "not set",
    });
  });
});

// ============================================================================
// update_company_playbook
// ============================================================================

describe("update_company_playbook", () => {
  it("denies a member and never writes", async () => {
    const { tenantDb, calls } = createFakeTenantDb({
      playbookRows: { "org-a": PLAYBOOK_A },
      settingsRows: { "org-a": SETTINGS_ROW },
    });

    const res = await sendMcpRequest(
      MEMBER,
      tenantDb,
      {},
      "tools/call",
      { name: "update_company_playbook", arguments: { product_terms: "Hack" } }
    );
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toContain("requires the admin role");
    expect(calls.filter((c) => /insert\s+into\s+public\.company_playbook/i.test(c.sql))).toHaveLength(0);
  });

  it("lets an admin update the playbook and the company-playbook skill follows", async () => {
    const kv = createFakeKv();
    const { tenantDb, calls } = createFakeTenantDb({
      playbookRows: { "org-a": PLAYBOOK_A },
      settingsRows: { "org-a": SETTINGS_ROW },
      playbookUpserts: [],
    });

    // The digest of the company-playbook skill before the update.
    const before = await sendMcpRequest(
      ADMIN,
      tenantDb,
      { settingsKv: kv.kv },
      "skills/get",
      { uri: "skill://company-playbook/SKILL.md" }
    );
    const beforeDigest = (before.result.skill.resources as any[]).find(
      (f) => f.uri === "skill://company-playbook/SKILL.md"
    )!.digest;

    const update = await sendMcpRequest(
      ADMIN,
      tenantDb,
      { settingsKv: kv.kv },
      "tools/call",
      { name: "update_company_playbook", arguments: { product_terms: "Net 60 days." } }
    );
    expect(update.result.isError).toBeFalsy();
    expect(update.result.structuredContent.updated).toBe(true);
    expect(update.result.structuredContent.playbook.product_terms).toBe("Net 60 days.");
    // Omitted fields keep their current values.
    expect(update.result.structuredContent.playbook.monthly_sales_target_cents).toBe(
      PLAYBOOK_A.monthly_sales_target_cents
    );
    expect(update.result.structuredContent.cacheScope).toBe("private");

    // The write merged over the current row, with the tenant's org_id.
    const insert = calls.find((c) =>
      /insert\s+into\s+public\.company_playbook/i.test(c.sql)
    );
    expect(insert).toBeDefined();
    expect(insert!.params).toEqual([
      "org-a",
      PLAYBOOK_A.monthly_sales_target_cents,
      "Net 60 days.",
      PLAYBOOK_A.sign_off_steps,
    ]);

    // A later request sees the new playbook value, and the digest changed.
    const after = await sendMcpRequest(
      ADMIN,
      tenantDb,
      { settingsKv: kv.kv },
      "skills/get",
      { uri: "skill://company-playbook/SKILL.md" }
    );
    const afterDigest = (after.result.skill.resources as any[]).find(
      (f) => f.uri === "skill://company-playbook/SKILL.md"
    )!.digest;
    expect(afterDigest).not.toBe(beforeDigest);

    const read = await sendMcpRequest(
      ADMIN,
      tenantDb,
      { settingsKv: kv.kv },
      "resources/read",
      { uri: "skill://company-playbook/SKILL.md" }
    );
    expect(read.result.contents[0].text).toContain('product_terms: "Net 60 days."');
  });
});
