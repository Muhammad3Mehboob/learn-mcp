import { describe, it, expect, vi } from "vitest";

// The sign-in page needs a browser session; mock only that part of auth so the
// organization-selection boundary can be tested with a fake D1 database.
vi.mock("../../src/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/auth")>();
  return {
    ...actual,
    createAuth: vi.fn(async () => ({
      api: {
        getSession: vi.fn(async () => ({
          user: { id: "user-xt-a", email: "a@example.test" },
          session: { userId: "user-xt-a", activeOrganizationId: null },
        })),
        setActiveOrganization: vi.fn(async () => ({})),
      },
    })),
  };
});

import { ORG_CLAIM } from "../../src/auth";
import { resolveTenantContext, tenantKey, type TenantContext } from "../../src/tenant";
import { createTenantDbClient, resolveTenantBinding } from "../../src/tenant-router";
import worker from "../../src/index";
import {
  CONTEXT_A,
  CONTEXT_B,
  ORG_A,
  ORG_B,
  USER_A,
  assertNoCompanyB,
  callTool,
  createMutableDb,
  createTwoCompanyKv,
  mcpRequest,
  parseMcpResponse,
} from "./fixtures";
import type { JWTPayload } from "../../src/auth";

function claims(orgId?: string): JWTPayload {
  return {
    sub: USER_A,
    ...(orgId ? { [ORG_CLAIM]: orgId } : {}),
  } as unknown as JWTPayload;
}

const TWO_BINDINGS = {
  HYPERDRIVE: { connectionString: "postgresql://shared.example/db" },
  HYPERDRIVE_ENTERPRISE: { connectionString: "postgresql://dedicated.example/db" },
};

describe("shared tier and dedicated tier are different boundaries", () => {
  it("routes A and B to different Hyperdrive bindings", async () => {
    const a = resolveTenantBinding(CONTEXT_A, TWO_BINDINGS as never);
    const b = resolveTenantBinding(CONTEXT_B, TWO_BINDINGS as never);
    expect(a.name).toBe("HYPERDRIVE");
    expect(b.name).toBe("HYPERDRIVE_ENTERPRISE");
    expect(a.binding.connectionString).not.toBe(b.binding.connectionString);
  });

  it("fails closed if company A tries to use the dedicated binding", () => {
    expect(() =>
      resolveTenantBinding(
        { ...CONTEXT_A, databaseBinding: "HYPERDRIVE_ENTERPRISE" },
        TWO_BINDINGS as never
      )
    ).toThrow("Shared tier must use the shared database binding");
  });

  it("opens a request-scoped client with the selected company's connection string", async () => {
    const connect = vi.fn(async () => {});
    const end = vi.fn(async () => {});
    const client = { query: vi.fn(async () => ({ rows: [] })), connect, end };
    const createClient = vi.fn(() => client as never);

    const a = await createTenantDbClient(CONTEXT_A, TWO_BINDINGS as never, createClient);
    const b = await createTenantDbClient(CONTEXT_B, TWO_BINDINGS as never, createClient);

    expect(a.bindingName).toBe("HYPERDRIVE");
    expect(b.bindingName).toBe("HYPERDRIVE_ENTERPRISE");
    expect(createClient).toHaveBeenNthCalledWith(1, TWO_BINDINGS.HYPERDRIVE.connectionString);
    expect(createClient).toHaveBeenNthCalledWith(
      2,
      TWO_BINDINGS.HYPERDRIVE_ENTERPRISE.connectionString
    );
    expect(connect).toHaveBeenCalledTimes(2);
  });
});

describe("no tool or page can switch the company", () => {
  it("has no switch_company tool", async () => {
    const db = createMutableDb([
      { userId: USER_A, organizationId: ORG_A, role: "admin" },
    ]);
    const res = await mcpRequest(CONTEXT_A, "tools/list", {}, { db: db.db });
    const names = (res.result?.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names).not.toContain("switch_company");
    expect(names).not.toContain("set_organization");
  });

  it("a token naming a company the user does not belong to is refused", async () => {
    const db = createMutableDb([
      { userId: USER_A, organizationId: ORG_A, role: "admin" },
    ]);
    const own = await resolveTenantContext(claims(ORG_A), db.db);
    expect(own.ok).toBe(true);

    const other = await resolveTenantContext(claims(ORG_B), db.db);
    expect(other.ok).toBe(false);
    if (!other.ok) {
      expect(other.status).toBe(403);
      expect(other.body).toContain("not a member");
    }
  });

  it("the organization-selection page refuses a company the user does not belong to", async () => {
    const db = createMutableDb([
      { userId: USER_A, organizationId: ORG_A, role: "admin", name: "Tenant A" },
    ]);
    const env = { DB: db.db } as never;
    const ctx = {} as ExecutionContext;

    const denied = await worker.fetch(
      new Request("http://localhost/select-organization", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost",
        },
        body: JSON.stringify({ organizationId: ORG_B }),
      }),
      env,
      ctx
    );
    expect(denied.status).toBe(403);

    const allowed = await worker.fetch(
      new Request("http://localhost/select-organization", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost",
        },
        body: JSON.stringify({ organizationId: ORG_A }),
      }),
      env,
      ctx
    );
    expect(allowed.status).toBe(200);
  });

  it("every tool rejects org_id and user_id arguments", async () => {
    const db = createMutableDb([
      { userId: USER_A, organizationId: ORG_A, role: "admin" },
    ]);
    const { kv } = createTwoCompanyKv();
    const deps = { settingsKv: kv, baseURL: "https://example.test" };
    const calls: Array<[string, Record<string, unknown>]> = [
      ["describe_schema", {}],
      ["answer_business_question", { question: "recent_orders" }],
      ["list_orders", {}],
      ["get_sales_summary", { group_by: "month" }],
      ["create_order", { customer_id: "cust-xt-a1", items: [{ product_id: "prod-xt-a1", quantity: 1 }] }],
      ["compare_designs", { question: "orders_by_status" }],
      ["list_company_members", {}],
      ["list_my_companies", {}],
      ["get_company_settings", {}],
      ["update_company_settings", { currency: "USD" }],
      ["invite_member", { email: "new@example.test", role: "member" }],
      ["remove_member", { target_user_id: "user-xt-b" }],
    ];
    for (const [name, args] of calls) {
      for (const field of ["org_id", "user_id"]) {
        const res = await callTool(CONTEXT_A, name, { ...args, [field]: ORG_B }, { db: db.db, deps });
        const rejected = res.error !== undefined || res.result?.isError === true;
        expect(rejected, `${name} accepted ${field}`).toBe(true);
      }
    }
    expect(db.queries).toHaveLength(0);
  });
});

describe("KV keys, resource URIs and prompt names cannot cross companies", () => {
  it("company A only ever reads its own settings key", async () => {
    const { kv, reads } = createTwoCompanyKv();
    const db = createMutableDb([]);
    const res = await callTool(CONTEXT_A, "get_company_settings", {}, { db: db.db, deps: { settingsKv: kv } });
    expect(res.result?.isError).toBeFalsy();
    expect(reads).toEqual([`org:${ORG_A}:settings`]);
    expect(reads).not.toContain(`org:${ORG_B}:settings`);
    expect(tenantKey(CONTEXT_A, "settings")).not.toBe(
      tenantKey(CONTEXT_B as TenantContext, "settings")
    );
    assertNoCompanyB(res.result);
  });

  it("guessed note and resource URIs are refused", async () => {
    const db = createMutableDb([
      { userId: USER_A, organizationId: ORG_A, role: "admin" },
    ]);
    const uris = [
      `org:${ORG_B}:note:secret`,
      `mcp://${ORG_B}/notes/secret`,
      `mcp://${ORG_B}/orders/order-xt-b1`,
      `ui://${ORG_B}/settings`,
      "https://example.test/org-xt-b/notes/secret",
    ];
    for (const uri of uris) {
      const res = await mcpRequest(CONTEXT_A, "resources/read", { uri }, { db: db.db });
      const failed =
        res.error !== undefined ||
        res.result?.isError === true ||
        (Array.isArray(res.result?.contents) && res.result.contents.length === 0);
      expect(failed, `${uri} was readable`).toBe(true);
      // With resource handlers registered, the MCP SDK's not-found error quotes
      // the URI the caller sent. That echo is the request itself, not company B
      // data, so remove only that exact string before checking for leaks.
      const withoutRequestEcho = JSON.stringify(res).replaceAll(uri, "<requested-uri>");
      assertNoCompanyB(withoutRequestEcho);
    }
  });

  it("the server registers no resources or prompts that could select a company", async () => {
    const db = createMutableDb([
      { userId: USER_A, organizationId: ORG_A, role: "admin" },
    ]);
    const resources = await mcpRequest(CONTEXT_A, "resources/list", {}, { db: db.db });
    const prompts = await mcpRequest(CONTEXT_A, "prompts/list", {}, { db: db.db });
    const resourceList = resources.result?.resources ?? [];
    const promptList = prompts.result?.prompts ?? [];
    expect(Array.isArray(resourceList)).toBe(true);
    expect(Array.isArray(promptList)).toBe(true);
    assertNoCompanyB(resourceList);
    assertNoCompanyB(promptList);

    const guessedPrompt = await mcpRequest(
      CONTEXT_A,
      "prompts/get",
      { name: "company_b_notes", arguments: { org_id: ORG_B } },
      { db: db.db }
    );
    expect(
      guessedPrompt.error !== undefined || guessedPrompt.result?.isError === true
    ).toBe(true);
    assertNoCompanyB(guessedPrompt);
  });
});

describe("removal and demotion take effect on the next call", () => {
  it("a removed member's still-valid token is refused on the next request", async () => {
    const db = createMutableDb([
      { userId: USER_A, organizationId: ORG_A, role: "admin" },
    ]);
    const token = claims(ORG_A);
    expect((await resolveTenantContext(token, db.db)).ok).toBe(true);

    db.remove(USER_A, ORG_A);

    const after = await resolveTenantContext(token, db.db);
    expect(after.ok).toBe(false);
    if (!after.ok) {
      expect(after.status).toBe(403);
      expect(after.body).toContain("not a member");
    }
  });

  it("a demoted admin loses admin-only tools with the same token", async () => {
    const db = createMutableDb([
      { userId: USER_A, organizationId: ORG_A, role: "admin" },
    ]);
    const token = claims(ORG_A);
    const before = await resolveTenantContext(token, db.db);
    expect(before.ok && before.context.role).toBe("admin");
    if (!before.ok) return;

    const asAdmin = await callTool(before.context, "list_company_members", {}, { db: db.db });
    expect(asAdmin.result?.isError).toBeFalsy();

    db.setRole(USER_A, ORG_A, "member");
    const after = await resolveTenantContext(token, db.db);
    expect(after.ok && after.context.role).toBe("member");
    if (!after.ok) return;

    const adminTools: Array<[string, Record<string, unknown>]> = [
      ["list_company_members", {}],
      ["update_company_settings", { currency: "USD" }],
      ["invite_member", { email: "new@example.test", role: "member" }],
      ["remove_member", { target_user_id: "user-xt-b" }],
    ];
    for (const [name, args] of adminTools) {
      const denied = await callTool(after.context, name, args, { db: db.db });
      expect(denied.result?.isError).toBe(true);
      expect(denied.result?.content[0].text).toContain("requires the admin role");
    }
  });
});
