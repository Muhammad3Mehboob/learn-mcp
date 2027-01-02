import { describe, it, expect, vi, afterEach } from "vitest";
import type { Pool } from "pg";
import { SafeToolError, toolFailure } from "../src/safety";
import { buildMcpHandler, type MCPAuthContext } from "../src/index";
import { createMemoryUserState } from "./helpers/memory-user-state";

// Stage 5 lesson 19.10 and step 18: tool errors and logs must never carry rows,
// SQL, bound values or raw database messages. Expected domain rejections keep
// a clear message; internal failures get a generic retry message. The tool
// action wrapper emits one structured audit line per call with only event,
// orgId, userId, tool, time, duration_ms and result (ok/rejected/error).

afterEach(() => {
  vi.restoreAllMocks();
});

function loggedLines(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((args) =>
    args.map((arg) => String(arg)).join(" ")
  );
}

function auditLines(spy: { mock: { calls: unknown[][] } }): Record<string, unknown>[] {
  // The audit log is the mcp_tool line; span logs (db/queue/workflow) may also appear.
  return loggedLines(spy)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.event === "mcp_tool");
}

function expectAuditFields(
  line: Record<string, unknown>,
  expected: { orgId: string; userId: string; tool: string; result: string }
): void {
  const keys = Object.keys(line).sort();
  const allowed = ["duration_ms", "error_type", "event", "orgId", "result", "time", "tool", "userId"];
  // Required audit fields present; only the optional error_type may be extra.
  for (const k of keys) expect(allowed).toContain(k);
  for (const k of ["duration_ms", "event", "orgId", "result", "time", "tool", "userId"]) {
    expect(keys).toContain(k);
  }
  expect(line.event).toBe("mcp_tool");
  expect(line.orgId).toBe(expected.orgId);
  expect(line.userId).toBe(expected.userId);
  expect(line.tool).toBe(expected.tool);
  expect(line.result).toBe(expected.result);
  if (line.error_type !== undefined) expect(typeof line.error_type).toBe("string");
  expect(typeof line.duration_ms).toBe("number");
  expect(Number.isInteger(line.duration_ms)).toBe(true);
  expect(line.duration_ms as number).toBeGreaterThanOrEqual(0);
  expect(typeof line.time).toBe("string");
  expect(Number.isNaN(Date.parse(line.time as string))).toBe(false);
}

describe("safe tool errors and structured audit logs", () => {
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
    expect(JSON.stringify(internal)).not.toContain("Matrix B");
    expect(JSON.stringify(internal)).not.toContain("postgresql");
    // The action wrapper logs once per call; helpers must not log duplicates.
    expect(spy).not.toHaveBeenCalled();
  });

  it("hides a raw database error from a tool response and logs safe audit fields", async () => {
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

    const lines = auditLines(spy);
    expect(lines).toHaveLength(1);
    expectAuditFields(lines[0]!, {
      orgId: "org-a",
      userId: "user-1",
      tool: "list_orders",
      result: "error",
    });
    const log = loggedLines(spy).join("\n");
    expect(log).not.toContain("Matrix B");
    expect(log).not.toContain("postgresql");
    expect(log).not.toContain("duplicate key");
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

    const lines = auditLines(spy);
    expect(lines).toHaveLength(1);
    expectAuditFields(lines[0]!, {
      orgId: "org-a",
      userId: "user-1",
      tool: "list_orders",
      result: "rejected",
    });
    const log = loggedLines(spy).join("\n");
    expect(log).not.toContain("secret-cursor-value");
    expect(log).not.toContain("Invalid cursor");
  });

  it("logs an ok result without tool arguments, tokens or personal data", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const pool = {
      connect: vi.fn(async () => ({
        query: vi.fn(async () => ({ rows: [], rowCount: 0, fields: [] })),
        release: vi.fn(),
      })),
    } as unknown as Pool;

    const res = await mcpCall(pool, "tools/call", {
      name: "open_order_form",
      arguments: {
        customer_id: "CUST-SECRET-123",
        product_id: "PROD-SECRET-456",
      },
    });
    expect(res.result?.isError).toBeFalsy();
    expect(JSON.stringify(res.result?.structuredContent)).toContain(
      "CUST-SECRET-123"
    );

    const lines = auditLines(spy);
    expect(lines).toHaveLength(1);
    expectAuditFields(lines[0]!, {
      orgId: "org-a",
      userId: "user-1",
      tool: "open_order_form",
      result: "ok",
    });
    const log = loggedLines(spy).join("\n");
    expect(log).not.toContain("CUST-SECRET-123");
    expect(log).not.toContain("PROD-SECRET-456");
    expect(log).not.toContain("customer_id");
    expect(log).not.toContain("Bearer");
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
