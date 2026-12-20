// Pure data helpers for the OrdersTable widget.
//
// The widget reads list_orders' structuredContent (falling back to JSON text
// content when a host forwards only that). Everything in the result is data
// the server read from the database, so it is only ever rendered as React
// text, never as HTML.
import { formatCents } from "./format";
import { firstText, isRecord, parseJsonRecord } from "./result";

export interface OrderRow {
  order_id: string;
  order_date: string;
  status: string;
  customer_id: string;
  customer_name: string;
  customer_city: string;
  item_count: number;
  total_cents: number;
}

export interface OrdersData {
  orders: OrderRow[];
  count: number;
  nextCursor: string | null;
  truncated?: number;
}

export type OrdersResult =
  | { kind: "ready"; data: OrdersData }
  | { kind: "error"; message: string };

export const INVALID_RESULT_MESSAGE =
  "Could not read the orders result. It may be too large for this chat; " +
  "ask for fewer orders (for example, a shorter date range or a lower limit).";

function parseOrderRow(value: unknown): OrderRow | null {
  if (!isRecord(value)) return null;
  const {
    order_id,
    order_date,
    status,
    customer_id,
    customer_name,
    customer_city,
    item_count,
    total_cents,
  } = value;
  if (
    typeof order_id !== "string" ||
    typeof order_date !== "string" ||
    typeof status !== "string" ||
    typeof customer_id !== "string" ||
    typeof customer_name !== "string" ||
    typeof customer_city !== "string"
  ) {
    return null;
  }
  if (
    typeof item_count !== "number" ||
    !Number.isFinite(item_count) ||
    typeof total_cents !== "number" ||
    !Number.isFinite(total_cents)
  ) {
    return null;
  }
  return {
    order_id,
    order_date,
    status,
    customer_id,
    customer_name,
    customer_city,
    item_count,
    total_cents,
  };
}

function parseOrdersData(value: unknown): OrdersData | null {
  if (!isRecord(value) || !Array.isArray(value.orders)) return null;

  const orders: OrderRow[] = [];
  for (const entry of value.orders) {
    const row = parseOrderRow(entry);
    if (!row) return null;
    orders.push(row);
  }

  const nextCursor =
    typeof value.nextCursor === "string" && value.nextCursor.length > 0
      ? value.nextCursor
      : null;
  const count =
    typeof value.count === "number" && Number.isFinite(value.count)
      ? value.count
      : orders.length;
  const truncated =
    typeof value.truncated === "number" &&
    Number.isFinite(value.truncated) &&
    value.truncated > 0
      ? value.truncated
      : undefined;

  return {
    orders,
    count,
    nextCursor,
    ...(truncated !== undefined ? { truncated } : {}),
  };
}

export function parseOrdersResult(params: unknown): OrdersResult {
  const result = isRecord(params) ? params : {};

  if (result.isError === true) {
    return {
      kind: "error",
      message:
        firstText(result.content) ??
        "Could not load orders. Please try again.",
    };
  }

  if (result.structuredContent !== undefined) {
    const parsed = parseOrdersData(result.structuredContent);
    if (parsed) return { kind: "ready", data: parsed };
  }

  // Some hosts forward only the text content. Accept JSON that matches the
  // list_orders result shape, but never treat the human summary as data.
  // A JSON.parse error (including a host file-pointer string) becomes the
  // friendly invalid-result message instead of a crash.
  const text = firstText(result.content);
  const parsed = text !== null ? parseJsonRecord(text) : null;
  if (parsed) {
    const data = parseOrdersData(parsed);
    if (data) return { kind: "ready", data };
  }

  return { kind: "error", message: INVALID_RESULT_MESSAGE };
}

// Order totals are stored in whole cents and shown as USD for the demo company.
export { formatCents as formatTotalCents };
