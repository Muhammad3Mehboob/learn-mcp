import { describe, it, expect } from "vitest";
import {
  MCP_SCOPES,
  SCOPE_READ,
  SCOPE_WRITE,
  SCOPE_ADMIN,
  TOOL_SCOPES,
  RAW_METHOD_SCOPES,
  requiredScopesForRawMethod,
  tokenScopesFromClaims,
  buildAuthInfo,
  enforceRawMethodScopes,
  invalidTokenChallenge,
} from "../src/scopes";

const BASE_URL = "https://learn-mcp-step-17.example.workers.dev";
const RESOURCE_METADATA_URL = `${BASE_URL}/.well-known/oauth-protected-resource/mcp`;

function jsonRpcRequest(
  method: string,
  params: Record<string, unknown> = {}
): Request {
  return new Request(`${BASE_URL}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

describe("OAuth scope taxonomy", () => {
  it("advertises read, write and admin scopes", () => {
    expect([...MCP_SCOPES]).toEqual([SCOPE_READ, SCOPE_WRITE, SCOPE_ADMIN]);
  });

  it("assigns a scope to every tool registered on the server", () => {
    // The exact tool list is asserted so adding a tool without a scope entry
    // is a visible failure rather than an unguarded tool.
    const expectedRead = [
      "describe_schema",
      "search_sales_policy",
      "find_products",
      "answer_business_question",
      "list_orders",
      "get_sales_summary",
      "open_order_form",
      "get_import_status",
      "get_report_status",
      "view_draft",
      "list_recent_events",
      "compare_designs",
      "list_my_companies",
      "get_company_settings",
      "get_company_playbook",
    ];
    const expectedWrite = [
      "create_order",
      "start_sales_report",
      "generate_sales_report",
      "add_to_draft",
      "clear_draft",
      "submit_draft",
    ];
    const expectedAdmin = [
      "add_policy_document",
      "bulk_import_orders",
      "approve_report",
      "subscribe_company_event",
      "list_company_members",
      "update_company_settings",
      "update_company_playbook",
      "invite_member",
      "remove_member",
    ];
    expect(Object.keys(TOOL_SCOPES).sort()).toEqual(
      [...expectedRead, ...expectedWrite, ...expectedAdmin].sort()
    );
    for (const name of expectedRead) {
      expect(TOOL_SCOPES[name]).toEqual([SCOPE_READ]);
    }
    for (const name of expectedWrite) {
      expect(TOOL_SCOPES[name]).toEqual([SCOPE_WRITE]);
    }
    for (const name of expectedAdmin) {
      expect(TOOL_SCOPES[name]).toEqual([SCOPE_ADMIN]);
    }
  });

  it("reads space-delimited and array scope claims", () => {
    expect(
      tokenScopesFromClaims({ scope: "mcp.read mcp.write" } as never)
    ).toEqual(["mcp.read", "mcp.write"]);
    expect(
      tokenScopesFromClaims({ scope: ["mcp.read", "mcp.admin"] } as never)
    ).toEqual(["mcp.read", "mcp.admin"]);
    expect(tokenScopesFromClaims({} as never)).toEqual([]);
  });
});

describe("raw extension method scope checks", () => {
  it("maps tasks, events and skills methods to scopes", () => {
    expect(Object.keys(RAW_METHOD_SCOPES).sort()).toEqual([
      "events/list",
      "events/poll",
      "events/subscribe",
      "events/unsubscribe",
      "skills/get",
      "skills/list",
      "tasks/cancel",
      "tasks/get",
      "tasks/update",
    ]);
    expect(requiredScopesForRawMethod("tasks/get")).toEqual([SCOPE_READ]);
    expect(requiredScopesForRawMethod("tasks/update")).toEqual([SCOPE_WRITE]);
    expect(requiredScopesForRawMethod("events/subscribe")).toEqual([
      SCOPE_ADMIN,
    ]);
    expect(
      requiredScopesForRawMethod("resources/read", { uri: "skill://org/acme" })
    ).toEqual([SCOPE_READ]);
    expect(
      requiredScopesForRawMethod("resources/read", { uri: "ui://widgets/x" })
    ).toEqual([SCOPE_READ]);
    expect(
      requiredScopesForRawMethod("resources/read", { uri: "file:///etc/passwd" })
    ).toBeNull();
  });

  it("returns a 403 insufficient_scope challenge for a raw method lacking its scope", async () => {
    const res = await enforceRawMethodScopes(
      jsonRpcRequest("tasks/update"),
      new Set([SCOPE_READ]),
      RESOURCE_METADATA_URL
    );
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
    const header = res!.headers.get("WWW-Authenticate") ?? "";
    expect(header).toContain('error="insufficient_scope"');
    expect(header).toContain(`scope="${SCOPE_WRITE}"`);
    expect(header).toContain(`resource_metadata="${RESOURCE_METADATA_URL}"`);
  });

  it("allows a raw method when the token has its scope", async () => {
    const res = await enforceRawMethodScopes(
      jsonRpcRequest("tasks/update"),
      new Set([SCOPE_READ, SCOPE_WRITE]),
      RESOURCE_METADATA_URL
    );
    expect(res).toBeNull();
  });

  it("ignores ordinary tools/call requests handled by requireScopes", async () => {
    const res = await enforceRawMethodScopes(
      jsonRpcRequest("tools/call", { name: "create_order", arguments: {} }),
      new Set([SCOPE_READ]),
      RESOURCE_METADATA_URL
    );
    expect(res).toBeNull();
  });
});

describe("AuthInfo and challenges", () => {
  it("builds AuthInfo from a verified token without forwarding it", () => {
    const request = new Request(`${BASE_URL}/mcp`, {
      headers: { Authorization: "Bearer verified-token" },
    });
    const info = buildAuthInfo(
      request,
      {
        azp: "mcp-client-123",
        scope: "mcp.read mcp.write",
        exp: 1900000000,
      } as never,
      BASE_URL
    );
    expect(info.token).toBe("verified-token");
    expect(info.clientId).toBe("mcp-client-123");
    expect(info.scopes).toEqual(["mcp.read", "mcp.write"]);
    expect(info.expiresAt).toBe(1900000000);
    expect(info.resource?.toString()).toBe(`${BASE_URL}/mcp`);
    expect(info.resourceMetadataUrl).toBe(RESOURCE_METADATA_URL);
  });

  it("returns a 401 invalid_token challenge for an unusable exp claim", () => {
    const res = invalidTokenChallenge(
      "Access token has no exp claim or has expired.",
      RESOURCE_METADATA_URL
    );
    expect(res.status).toBe(401);
    const header = res.headers.get("WWW-Authenticate") ?? "";
    expect(header).toContain('error="invalid_token"');
    expect(header).toContain(`resource_metadata="${RESOURCE_METADATA_URL}"`);
  });
});
