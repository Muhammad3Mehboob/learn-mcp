import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { buildMcpHandler, type MCPAuthContext } from "../../src/index";
import { createMemoryUserState } from "../helpers/memory-user-state";
import type { OrgAdapter } from "../../src/organization";

// Integration tests that call the MCP server over MCP (JSON-RPC over an HTTP
// Request to the real MCP handler) as two different test users, running in the
// Workers runtime with real bindings (D1, KV) from cloudflare:test.
//
// These prove per-tenant isolation end-to-end through the MCP protocol surface:
// one user must never see another company's data.

const ORG_A = "org-int-a";
const ORG_B = "org-int-b";

const USER_A: MCPAuthContext = {
  orgId: ORG_A,
  userId: "user-int-a1",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};
const USER_B: MCPAuthContext = {
  orgId: ORG_B,
  userId: "user-int-b1",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};

function parseMcpBody(body: string): any {
  const line = body.split("\n").find((l) => l.trim().startsWith("data: "));
  if (line) return JSON.parse(line.trim().slice("data: ".length));
  return JSON.parse(body);
}

function orgAdapterFor(context: MCPAuthContext): OrgAdapter {
  const other = context.orgId === ORG_A ? ORG_B : ORG_A;
  const name = context.orgId === ORG_A ? "Acme A" : "Beta B";
  return {
    async findMemberByOrgId({ userId, organizationId }) {
      if (organizationId === context.orgId && userId === context.userId) {
        return { id: "m-1", userId, organizationId, role: context.role };
      }
      return null;
    },
    async findMemberByEmail() { return null; },
    async findPendingInvitation() { return [] as never; },
    async createInvitation({ invitation, user }) {
      return { ...invitation, id: "inv-1", status: "pending", inviterId: user.id, expiresAt: new Date().toISOString() } as never;
    },
    async createMember(data) {
      return { id: "mem-x", userId: data.userId, organizationId: data.organizationId, role: data.role } as never;
    },
    async findInvitationById() { return null; },
    async updateInvitation() { return null; },
    async deleteMember({ memberId }) { return { id: memberId }; },
    async findOrganizationById(id) {
      if (id !== context.orgId) return null as never;
      return { id, name, slug: id } as never;
    },
  };
}

async function mcpCall(
  context: MCPAuthContext,
  name: string,
  args: Record<string, unknown>,
  deps: Record<string, unknown> = {}
) {
  // Stub DB source: fails if a Neon query is attempted (these tests use D1/KV/DO only).
  const dbSource = {
    async forTenant<T>(_scope: { orgId: string }, fn: (tx: any) => Promise<T>) {
      return fn({
        query: async () => {
          throw new Error("unexpected Neon query in D1/KV-only integration test");
        },
      });
    },
  };

  const handler = buildMcpHandler(context, dbSource as never, (env as any).DB, {
    settingsKv: (env as any).SETTINGS_KV,
    orgAdapter: async () => orgAdapterFor(context),
    userState: createMemoryUserState().userState,
    ...deps,
  });

  const res = await handler(
    new Request("https://example.com/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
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

  return { status: res.status, body: parseMcpBody(await res.text()) };
}

async function listTools(context: MCPAuthContext) {
  const dbSource = {
    async forTenant<T>(_scope: { orgId: string }, fn: (tx: any) => Promise<T>) {
      return fn({ query: async () => { throw new Error("unexpected Neon query"); } });
    },
  };
  const handler = buildMcpHandler(context, dbSource as never, (env as any).DB, {
    settingsKv: (env as any).SETTINGS_KV,
    orgAdapter: async () => orgAdapterFor(context),
    userState: createMemoryUserState().userState,
  });
  const res = await handler(
    new Request("https://example.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
    {} as never,
    {} as never
  );
  return parseMcpBody(await res.text());
}

describe("MCP integration: two users (Workers runtime, real bindings)", () => {
  it("lists all 30 tools over MCP for an authenticated tenant context", async () => {
    const body = await listTools(USER_A);
    const names = (body.result?.tools ?? []).map((t: any) => t.name);
    expect(names).toHaveLength(30);
    expect(names).toContain("list_my_companies");
    expect(names).toContain("get_company_settings");
  });

  it("company settings are isolated over MCP: user A cannot see org B's settings", async () => {
    // Seed the real KV binding (Workers runtime) with distinct per-org values.
    const kv = (env as any).SETTINGS_KV as KVNamespace;
    await kv.put(
      `org:${ORG_A}:settings`,
      JSON.stringify({ currency: "USD", fiscal_year_start_month: 1, sales_threshold_cents: 100 })
    );
    await kv.put(
      `org:${ORG_B}:settings`,
      JSON.stringify({ currency: "EUR", fiscal_year_start_month: 7, sales_threshold_cents: 999999 })
    );

    const a = await mcpCall(USER_A, "get_company_settings", {});
    const b = await mcpCall(USER_B, "get_company_settings", {});

    const aText = JSON.stringify(a.body);
    const bText = JSON.stringify(b.body);

    expect(aText).toContain("USD");
    expect(aText).not.toContain("EUR");
    expect(aText).not.toContain("999999");

    expect(bText).toContain("EUR");
    expect(bText).not.toContain("USD");
    expect(bText).not.toContain("\"sales_threshold_cents\":100");
  });

  it("drafts are per-user over MCP: user B cannot see user A's draft (same server, different users)", async () => {
    // Each user gets their own UserState (as the worker names by verified tenant context).
    const stateA = createMemoryUserState().userState;
    const stateB = createMemoryUserState().userState;
    const kv = (env as any).SETTINGS_KV as KVNamespace;
    await kv.put(
      `org:${ORG_A}:settings`,
      JSON.stringify({ currency: "USD", fiscal_year_start_month: 1, sales_threshold_cents: 100 })
    );

    const add = await mcpCall(
      USER_A,
      "add_to_draft",
      { customer_id: "cust-1", items: [{ product_id: "prod-1", quantity: 2 }] },
      { userState: stateA }
    );
    expect(JSON.stringify(add.body)).not.toMatch(/isError|\"error\"/i);

    const viewA = await mcpCall(USER_A, "view_draft", {}, { userState: stateA });
    const viewB = await mcpCall(USER_B, "view_draft", {}, { userState: stateB });

    const aText = JSON.stringify(viewA.body);
    const bText = JSON.stringify(viewB.body);
    expect(aText).toContain("prod-1");
    expect(aText).toContain("cust-1");
    expect(bText).not.toContain("prod-1");
    expect(bText).not.toContain("cust-1");
  });
});
