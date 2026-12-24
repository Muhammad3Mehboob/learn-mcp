import { describe, it, expect, vi, afterEach } from "vitest";
import type { Pool } from "pg";
import {
  SafeToolError,
  toolFailure,
  toolRejection,
} from "../src/safety";
import { buildMcpHandler, type MCPAuthContext } from "../src/index";
import { createMemoryUserState } from "./helpers/memory-user-state";

// Stage 5 lesson 19.10: tool errors and logs must never carry rows, SQL,
// bound values or raw database messages. Expected domain rejections keep a
// clear message; internal failures get a generic retry message and a log line
// with only event, org, tool, outcome and time.

afterEach(() => {
  vi.restoreAllMocks();
});

function loggedLines(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((args) =>
    args.map((arg) => String(arg)).join(" ")
  );
}

describe("safe tool errors and structured logs", () => {
  it("toolFailure returns SafeToolError messages but hides internal error text", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const domainMessage =
      "Customer 'missing-customer' was not found for your company.";
    const safe = toolFailure(
      "org-a",
      "create_order",
      new SafeToolError(domainMessage),
      "Could not create order. Please try again."
    );
    expect(safe).toEqual({
      isError: true,
      content: [{ type: "text", text: domainMessage }],
    });

    const rawSecret = "Matrix B row secret postgresql://user:pass@host/db";
    const internal = toolFailure(
      "org-a",
      "create_order",
      new Error(rawSecret),
      "Could not create order. Please try again."
    );
    expect(internal).toEqual({
      isError: true,
      content: [
        { type: "text", text: "Could not create order. Please try again." },
      ],
    });

    const lines = loggedLines(spy);
    expect(lines).toHaveLength(2);
    expect(lines.join("\n")).not.toContain("Matrix B");
    expect(lines.join("\n")).not.toContain("postgresql");
    expect(lines.join("\n")).not.toContain("rawSecret");
    for (const line of lines) {
      const parsed = JSON.parse(line);
      expect(Object.keys(parsed).sort()).toEqual([
        "event",
        "orgId",
        "outcome",
        "time",
        "tool",
      ]);
      expect(parsed.event).toBe("mcp_tool");
      expect(parsed.orgId).toBe("org-a");
      expect(parsed.tool).toBe("create_order");
    }
  });

  it("toolRejection logs only the safe event fields, not the rejected message", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = toolRejection(
      "org-a",
      "list_orders",
      "Invalid cursor for secret-row-value."
    );
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      "Invalid cursor for secret-row-value."
    );
    const log = loggedLines(spy).join("\n");
    expect(log).not.toContain("secret-row-value");
    expect(log).not.toContain("Invalid cursor");
    expect(JSON.parse(loggedLines(spy)[0]!)).toMatchObject({
      event: "mcp_tool",
      orgId: "org-a",
      tool: "list_orders",
      outcome: "rejected",
    });
  });

  it("hides a raw database error from a tool response and from its log", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const rawSecret =
      "duplicate key value violates unique constraint: Matrix B row postgresql://secret";
    const query = vi.fn(async (sql: string) => {
      if (/from orders o/i.test(sql)) {
        throw new Error(rawSecret);
      }
      return { rows: [], rowCount: 0, fields: [] } as never;
    });
    const release = vi.fn();
    const pool = {
      connect: vi.fn(async () => ({ query, release })),
    } as unknown as Pool;

    const res = await mcpCall(pool, "tools/call", {
      name: "list_orders",
      arguments: {},
    });
    expect(res.error).toBeUndefined();
    expect(res.result?.isError).toBe(true);
    expect(res.result?.content[0].text).toBe(
      "Could not list orders. Please try again."
    );
    expect(JSON.stringify(res)).not.toContain("Matrix B");
    expect(JSON.stringify(res)).not.toContain("postgresql");

    const log = loggedLines(spy).join("\n");
    expect(log).not.toContain("Matrix B");
    expect(log).not.toContain("postgresql");
    expect(log).not.toContain("duplicate key");
    expect(JSON.parse(loggedLines(spy)[0]!)).toMatchObject({
      event: "mcp_tool",
      orgId: "org-a",
      tool: "list_orders",
      outcome: "error",
    });
  });

  it("returns the safe invalid-cursor rejection without logging the cursor", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const query = vi.fn(async () => ({
      rows: [],
      rowCount: 0,
      fields: [],
    }));
    const release = vi.fn();
    const pool = {
      connect: vi.fn(async () => ({ query, release })),
    } as unknown as Pool;

    const res = await mcpCall(pool, "tools/call", {
      name: "list_orders",
      arguments: { cursor: "secret-cursor-value" },
    });
    expect(res.result?.isError).toBe(true);
    expect(res.result?.content[0].text).toContain("Invalid cursor");
    expect(res.result?.content[0].text).not.toContain("secret-cursor-value");
    const log = loggedLines(spy).join("\n");
    expect(log).not.toContain("secret-cursor-value");
    expect(log).not.toContain("Invalid cursor");
  });
});

// Minimal MCP call helper for the tool-level log/error checks.
const CONTEXT: MCPAuthContext = {
  userId: "user-1",
  orgId: "org-a",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};

function createMockDB(): D1Database {
  const stmt = {
    bind: () => stmt,
    all: async () => ({ results: [] }),
    first: async () => null,
    run: async () => ({}),
  };
  return {
    prepare: () => stmt,
    batch: async () => [],
    exec: async () => ({}),
    dump: async () => ({}),
    funcs: {} as never,
    pragma: async () => ({}),
    snapshot: () => ({ prepare: () => stmt }),
  } as unknown as D1Database;
}

function parseMcpResponse(body: string): any {
  if (body.includes("data: ")) {
    const line = body.split("\n").find((l) => l.trim().startsWith("data: "));
    return line ? JSON.parse(line.trim().slice(6)) : { error: {} };
  }
  return JSON.parse(body);
}

async function mcpCall(
  pool: Pool,
  method: string,
  params: Record<string, unknown>
): Promise<any> {
  const handler = buildMcpHandler(CONTEXT, pool, createMockDB(), {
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
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    {} as never,
    {} as never
  );
  return parseMcpResponse(await res.text());
}
