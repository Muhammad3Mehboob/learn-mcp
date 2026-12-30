import { describe, it, expect, vi } from "vitest";
import type { Pool } from "pg";
import { buildMcpHandler, type MCPAuthContext } from "../src/index";
import {
  fitOrdersPayload,
  fitSalesSummaryPayload,
  MAX_TOOL_RESULT_PAYLOAD_CHARS,
} from "../src/sales";
import { createMemoryUserState } from "./helpers/memory-user-state";

type ListOrdersResult = Parameters<typeof fitOrdersPayload>[0];
type GetSalesSummaryResult = Parameters<typeof fitSalesSummaryPayload>[0];
import {
  formatTotalCents,
  INVALID_RESULT_MESSAGE,
  parseOrdersResult,
} from "../widgets/src/orders-data";
import {
  INVALID_SALES_RESULT_MESSAGE,
  parseSalesResult,
} from "../widgets/src/sales-data";
import {
  INVALID_ORDER_FORM_MESSAGE,
  parseCreateOrderResponse,
  parseOrderFormResult,
  validateOrderForm,
} from "../widgets/src/order-form-data";

const WIDGET_URIS = [
  "ui://widgets/orders-table.html",
  "ui://widgets/sales-chart.html",
  "ui://widgets/order-form.html",
  "ui://widgets/task-status.html",
];

const ADMIN_CONTEXT: MCPAuthContext = {
  userId: "admin-user-1",
  orgId: "org-a",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};

interface Call {
  sql: string;
  params: unknown[];
}

interface MockPool extends Pool {
  calls: Call[];
}

function createMockPool(): MockPool {
  const calls: Call[] = [];
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params: params ?? [] });
    return { rows: [], rowCount: 0, fields: [] } as any;
  });
  const release = vi.fn();
  const connect = vi.fn(async () => ({ query, release }));
  return {
    connect,
    query,
    end: vi.fn(),
    on: vi.fn(),
    get calls() {
      return calls;
    },
  } as unknown as MockPool;
}

function createMockDB(): D1Database {
  const memberships = [
    { userId: "admin-user-1", orgId: "org-a", role: "admin" },
  ];
  return {
    prepare: (sql: string) => {
      let boundParams: unknown[] = [];
      const stmt = {
        bind: (...params: unknown[]) => {
          boundParams = params;
          return stmt;
        },
        all: async () => ({ results: memberships }),
        first: async () => {
          if (/from\s+tenants/i.test(sql)) {
            return { tier: "shared", database_binding: "HYPERDRIVE" };
          }
          const [userId, orgId] = boundParams as [string, string];
          return (
            memberships.find(
              (m) => m.userId === userId && m.orgId === orgId
            ) ?? null
          );
        },
        run: async () => ({}),
      };
      return stmt;
    },
    batch: async () => [],
    exec: async () => ({}),
    dump: async () => ({}),
    funcs: {} as any,
    pragma: async () => ({}),
    snapshot: () => ({
      prepare: () => {
        throw new Error("not used");
      },
    }),
  } as unknown as D1Database;
}

function parseMCPResponse(body: string): any {
  if (body.includes("data: ")) {
    const line = body
      .split("\n")
      .find((l) => l.trim().startsWith("data: "));
    return line
      ? JSON.parse(line.trim().slice(6))
      : { error: { code: -32603, message: "No data line" } };
  }
  return JSON.parse(body);
}

async function mcpCall(
  pool: Pool,
  db: D1Database,
  method: string,
  params: Record<string, unknown>,
  id = 1
) {
  const handler = buildMcpHandler(ADMIN_CONTEXT, pool, db, {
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
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }),
    {} as any,
    {} as any
  );
  return parseMCPResponse(await res.text());
}

describe("MCP Apps widgets", () => {
  it("links widget tools to their ui:// resources and keeps create_order app-only", async () => {
    const pool = createMockPool();
    const res = await mcpCall(pool, createMockDB(), "tools/list", {});
    expect(res.error).toBeUndefined();
    const tools = new Map<string, any>(
      (res.result.tools as any[]).map((tool) => [tool.name, tool])
    );

    expect(tools.get("list_orders")._meta.ui.resourceUri).toBe(
      "ui://widgets/orders-table.html"
    );
    expect(tools.get("get_sales_summary")._meta.ui.resourceUri).toBe(
      "ui://widgets/sales-chart.html"
    );
    expect(tools.get("open_order_form")._meta.ui.resourceUri).toBe(
      "ui://widgets/order-form.html"
    );
    expect(tools.get("open_order_form").annotations).toMatchObject({
      readOnlyHint: true,
    });

    // create_order is callable only from the widget (app), never by the model.
    expect(tools.get("create_order")._meta.ui.visibility).toEqual(["app"]);
    expect(tools.get("create_order")._meta.ui.resourceUri).toBeUndefined();
    // generate_sales_report is an app tool that opens the TaskStatus widget.
    expect(tools.get("generate_sales_report")._meta.ui.resourceUri).toBe(
      "ui://widgets/task-status.html"
    );
    expect(pool.calls).toHaveLength(0);
  });

  it("serves each built widget as a self-contained ui:// resource", async () => {
    const pool = createMockPool();
    const list = await mcpCall(pool, createMockDB(), "resources/list", {});
    expect(list.error).toBeUndefined();
    const resources = list.result.resources as any[];

    for (const uri of WIDGET_URIS) {
      const entry = resources.find((r) => r.uri === uri);
      expect(entry, `${uri} should be listed`).toBeDefined();
      expect(entry.mimeType).toBe("text/html;profile=mcp-app");

      const read = await mcpCall(pool, createMockDB(), "resources/read", {
        uri,
      });
      expect(read.error).toBeUndefined();
      expect(read.result.contents).toHaveLength(1);
      const content = read.result.contents[0];
      expect(content.uri).toBe(uri);
      expect(content.mimeType).toBe("text/html;profile=mcp-app");

      const html = content.text as string;
      expect(html).toContain('<div id="root"></div>');
      // Self-contained: no external script or stylesheet references.
      expect(html).not.toMatch(/<script[^>]*\bsrc\s*=/i);
      expect(html).not.toMatch(/<link[^>]*\bhref\s*=/i);
      // The ext-apps runtime is inlined in the bundle.
      expect(html).toContain("ui/initialize");

      // Every widget's CSS is inlined and uses host theme variables with
      // light/dark fallbacks.
      expect(html).toMatch(/<style[^>]*>/i);
      expect(html).toContain("--color-text-primary");
      expect(html).toContain("color-scheme");

      if (uri === "ui://widgets/orders-table.html") {
        expect(html).toContain("Orders");
      } else if (uri === "ui://widgets/sales-chart.html") {
        expect(html).toContain("by month");
        expect(html).toContain("Amounts are shown in USD");
      } else if (uri === "ui://widgets/task-status.html") {
        expect(html).toContain("Sales report");
      } else {
        expect(html).toContain("New order");
        expect(html).toContain("Create order");
      }
    }
  });

  it("open_order_form only returns validated prefill and never touches the database", async () => {
    const pool = createMockPool();
    const res = await mcpCall(pool, createMockDB(), "tools/call", {
      name: "open_order_form",
      arguments: { customer_id: "  cust-1  ", product_id: "prod-1" },
    });
    expect(res.error).toBeUndefined();
    expect(res.result.isError).toBeFalsy();
    expect(res.result.structuredContent).toEqual({
      prefill: { customer_id: "cust-1", product_id: "prod-1" },
      cacheScope: "private",
    });
    expect(res.result.content[0].text).toContain("Order form ready");
    // Opening the form creates nothing and reads nothing.
    expect(pool.calls).toHaveLength(0);
  });

  it("open_order_form rejects invalid prefill arguments without touching the database", async () => {
    const pool = createMockPool();
    const res = await mcpCall(pool, createMockDB(), "tools/call", {
      name: "open_order_form",
      arguments: { customer_id: "cust-1", org_id: "org-b" },
    });
    const failed =
      res.error !== undefined || res.result?.isError === true;
    expect(failed).toBe(true);
    expect(pool.calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// OrdersTable payload budget and data parsing
// ---------------------------------------------------------------------------
describe("OrdersTable widget payload", () => {
  it("leaves a small list_orders result unchanged", () => {
    const result: ListOrdersResult = {
      orders: [
        {
          order_id: "o-1",
          order_date: "2026-12-10",
          status: "paid",
          customer_id: "c-1",
          customer_name: "Ayesha Traders",
          customer_city: "Lahore",
          item_count: 2,
          total_cents: 12500,
        },
      ],
      count: 1,
      nextCursor: "cursor-1",
    };
    expect(fitOrdersPayload(result)).toBe(result);
  });

  it("caps oversized widget rows and reports how many were left out", () => {
    const huge = "x".repeat(60_000);
    const result: ListOrdersResult = {
      orders: [1, 2, 3].map((n) => ({
        order_id: `o-${n}`,
        order_date: "2026-12-10",
        status: "paid",
        customer_id: "c-1",
        customer_name: huge,
        customer_city: huge,
        item_count: 1,
        total_cents: 100,
      })),
      count: 3,
      nextCursor: "original-cursor",
    };

    const capped = fitOrdersPayload(result);
    expect(capped.truncated).toBeGreaterThan(0);
    expect(capped.orders.length).toBeLessThan(3);
    expect(capped.count).toBe(capped.orders.length);
    expect(JSON.stringify(capped.orders).length).toBeLessThanOrEqual(
      MAX_TOOL_RESULT_PAYLOAD_CHARS
    );
    // The next cursor points at the last row actually sent, not past the
    // rows that were dropped.
    expect(capped.nextCursor).toEqual(expect.any(String));
    expect(capped.nextCursor).not.toBe("original-cursor");
  });

  it("reads list_orders structuredContent into typed rows", () => {
    const data = {
      orders: [
        {
          order_id: "o-1",
          order_date: "2026-12-10",
          status: "pending",
          customer_id: "c-1",
          customer_name: "Ayesha Traders",
          customer_city: "Lahore",
          item_count: 3,
          total_cents: 123456,
        },
      ],
      count: 1,
      nextCursor: null,
      truncated: 2,
    };
    expect(
      parseOrdersResult({ structuredContent: data, content: [] })
    ).toEqual({ kind: "ready", data });
  });

  it("falls back to JSON text content when structuredContent is absent", () => {
    const data = { orders: [], count: 0, nextCursor: null };
    const parsed = parseOrdersResult({
      content: [{ type: "text", text: JSON.stringify(data) }],
    });
    expect(parsed).toEqual({ kind: "ready", data });
  });

  it("shows the server's message when the tool reports an error", () => {
    expect(
      parseOrdersResult({
        isError: true,
        content: [{ type: "text", text: "Invalid cursor. Pass the nextCursor." }],
      })
    ).toEqual({
      kind: "error",
      message: "Invalid cursor. Pass the nextCursor.",
    });
  });

  it("returns a friendly message for malformed or oversized results instead of throwing", () => {
    // A host may replace an over-limit result with a file-pointer string.
    expect(
      parseOrdersResult({
        content: [{ type: "text", text: "Error: result too large (file: abc.txt)" }],
      })
    ).toEqual({ kind: "error", message: INVALID_RESULT_MESSAGE });

    expect(
      parseOrdersResult({ structuredContent: { orders: [{ order_id: 1 }] } })
    ).toEqual({ kind: "error", message: INVALID_RESULT_MESSAGE });

    expect(parseOrdersResult(null)).toEqual({
      kind: "error",
      message: INVALID_RESULT_MESSAGE,
    });
  });

  it("formats cents as dollars for the table", () => {
    expect(formatTotalCents(123456)).toBe("$1,234.56");
  });
});

// ---------------------------------------------------------------------------
// SalesChart payload budget and data parsing
// ---------------------------------------------------------------------------
describe("SalesChart widget payload and data", () => {
  it("leaves a small get_sales_summary result unchanged", () => {
    const result: GetSalesSummaryResult = {
      group_by: "month",
      count: 1,
      rows: [{ month: "2026-12", total_cents: 12500, order_count: 3 }],
    };
    expect(fitSalesSummaryPayload(result)).toBe(result);
  });

  it("caps oversized summary rows and reports how many were left out", () => {
    const huge = "x".repeat(60_000);
    const result: GetSalesSummaryResult = {
      group_by: "product",
      count: 3,
      rows: [1, 2, 3].map((n) => ({
        product: `Product ${n} ${huge}`,
        revenue_cents: 100,
        units_sold: 1,
      })),
    };
    const capped = fitSalesSummaryPayload(result);
    expect(capped.truncated).toBeGreaterThan(0);
    expect(capped.rows.length).toBeLessThan(3);
    expect(capped.count).toBe(capped.rows.length);
    expect(JSON.stringify(capped.rows).length).toBeLessThanOrEqual(
      MAX_TOOL_RESULT_PAYLOAD_CHARS
    );
  });

  it("normalizes month, product and customer rows for the chart", () => {
    expect(
      parseSalesResult({
        structuredContent: {
          group_by: "month",
          count: 1,
          rows: [
            { month: "2026-12", total_cents: 12500, order_count: 3 },
          ],
        },
        content: [],
      })
    ).toEqual({
      kind: "ready",
      data: {
        groupBy: "month",
        count: 1,
        rows: [
          {
            key: "0-month",
            label: "Dec 2026",
            detail: "2026-12",
            valueCents: 12500,
            meta: "3 orders",
          },
        ],
      },
    });

    expect(
      parseSalesResult({
        structuredContent: {
          group_by: "product",
          count: 1,
          rows: [
            {
              product: "Hub",
              sku: "SKU-HUB-07",
              category: "Networking",
              revenue_cents: 50000,
              units_sold: 2,
            },
          ],
        },
      })
    ).toEqual({
      kind: "ready",
      data: {
        groupBy: "product",
        count: 1,
        rows: [
          {
            key: "0-product",
            label: "Hub",
            detail: "Networking · SKU-HUB-07",
            valueCents: 50000,
            meta: "2 units",
          },
        ],
      },
    });

    expect(
      parseSalesResult({
        structuredContent: {
          group_by: "customer",
          count: 1,
          truncated: 4,
          rows: [
            {
              customer: "Ayesha Traders",
              city: "Lahore",
              order_count: 4,
              total_cents: "9900",
            },
          ],
        },
      })
    ).toEqual({
      kind: "ready",
      data: {
        groupBy: "customer",
        count: 1,
        truncated: 4,
        rows: [
          {
            key: "0-customer",
            label: "Ayesha Traders",
            detail: "Lahore",
            valueCents: 9900,
            meta: "4 orders",
          },
        ],
      },
    });
  });

  it("falls back to JSON text content for the chart", () => {
    const data = { group_by: "month", count: 0, rows: [] };
    expect(
      parseSalesResult({
        content: [{ type: "text", text: JSON.stringify(data) }],
      })
    ).toEqual({
      kind: "ready",
      data: { groupBy: "month", count: 0, rows: [] },
    });
  });

  it("shows server errors and a friendly message for malformed or oversized results", () => {
    expect(
      parseSalesResult({
        isError: true,
        content: [{ type: "text", text: "Could not get the sales summary." }],
      })
    ).toEqual({ kind: "error", message: "Could not get the sales summary." });

    expect(
      parseSalesResult({
        content: [{ type: "text", text: "Error: result too large (file: a.txt)" }],
      })
    ).toEqual({ kind: "error", message: INVALID_SALES_RESULT_MESSAGE });

    expect(
      parseSalesResult({ structuredContent: { group_by: "region", rows: [] } })
    ).toEqual({ kind: "error", message: INVALID_SALES_RESULT_MESSAGE });
    expect(parseSalesResult(null)).toEqual({
      kind: "error",
      message: INVALID_SALES_RESULT_MESSAGE,
    });
  });
});

// ---------------------------------------------------------------------------
// OrderForm data, validation and create_order callback parsing
// ---------------------------------------------------------------------------
describe("OrderForm widget data", () => {
  it("reads open_order_form prefill from structuredContent or JSON text", () => {
    expect(
      parseOrderFormResult({
        structuredContent: {
          prefill: { customer_id: "c-1", product_id: "p-1" },
          cacheScope: "private",
        },
        content: [],
      })
    ).toEqual({
      kind: "ready",
      prefill: { customer_id: "c-1", product_id: "p-1" },
    });

    expect(
      parseOrderFormResult({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              prefill: { customer_id: "c-2" },
              cacheScope: "private",
            }),
          },
        ],
      })
    ).toEqual({ kind: "ready", prefill: { customer_id: "c-2" } });
  });

  it("shows open_order_form errors and rejects malformed results", () => {
    expect(
      parseOrderFormResult({
        isError: true,
        content: [{ type: "text", text: "Invalid prefill input." }],
      })
    ).toEqual({ kind: "error", message: "Invalid prefill input." });

    expect(parseOrderFormResult(null)).toEqual({
      kind: "error",
      message: INVALID_ORDER_FORM_MESSAGE,
    });
    expect(
      parseOrderFormResult({ structuredContent: { prefill: "c-1" } })
    ).toEqual({ kind: "error", message: INVALID_ORDER_FORM_MESSAGE });
  });

  it("validates and trims form values into create_order arguments", () => {
    const valid = validateOrderForm("  c-1  ", [
      { productId: " p-1 ", quantity: " 2 " },
      { productId: "p-2", quantity: "10" },
    ]);
    expect(valid).toEqual({
      ok: true,
      payload: {
        customer_id: "c-1",
        items: [
          { product_id: "p-1", quantity: 2 },
          { product_id: "p-2", quantity: 10 },
        ],
      },
    });

    expect(validateOrderForm("", [{ productId: "p-1", quantity: "1" }])).toEqual(
      {
        ok: false,
        message: "Enter the customer ID for this order.",
      }
    );
    expect(validateOrderForm("c-1", [])).toEqual({
      ok: false,
      message: "Add at least one product line.",
    });
    const badQuantity = validateOrderForm("c-1", [
      { productId: "p-1", quantity: "0" },
    ]);
    expect(badQuantity.ok).toBe(false);
    const duplicate = validateOrderForm("c-1", [
      { productId: "p-1", quantity: "1" },
      { productId: "p-1", quantity: "2" },
    ]);
    expect(duplicate).toEqual({
      ok: false,
      message:
        "Line 2: product 'p-1' is listed more than once. Combine it into one line.",
    });
  });

  it("reads the create_order success payload returned through the host", () => {
    const order = {
      order_id: "order-1",
      order_date: "2026-12-20",
      status: "pending",
      customer_id: "c-1",
      customer_name: "Ayesha Traders",
      items: [
        {
          product_id: "p-1",
          product_name: "Hub",
          quantity: 2,
          unit_price_cents: 5000,
          line_total_cents: 10000,
        },
      ],
      total_cents: 10000,
    };
    expect(
      parseCreateOrderResponse({
        content: [{ type: "text", text: "Created order order-1" }],
        structuredContent: { ...order, cacheScope: "private" },
      })
    ).toEqual({ kind: "created", order });

    expect(
      parseCreateOrderResponse({
        content: [{ type: "text", text: "Created order order-1" }],
      })
    ).toEqual({ kind: "message", message: "Created order order-1" });
  });

  it("surfaces create_order errors from the server without throwing", () => {
    expect(
      parseCreateOrderResponse({
        isError: true,
        content: [
          {
            type: "text",
            text: "Unknown product_id for your company: 'p-9'.",
          },
        ],
      })
    ).toEqual({
      kind: "error",
      message: "Unknown product_id for your company: 'p-9'.",
    });

    expect(parseCreateOrderResponse(null)).toEqual({
      kind: "error",
      message:
        "The server returned an unexpected response. Check your orders before trying again.",
    });
  });
});
