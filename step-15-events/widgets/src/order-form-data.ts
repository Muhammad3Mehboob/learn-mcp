// Pure data and validation helpers for the OrderForm widget.
//
// open_order_form hands the widget optional prefill IDs. The user fills in the
// rest and submits; the widget then calls create_order through the host. The
// widget only prepares arguments that match the server's schema. The server
// still validates them, resolves the company from the verified token and
// re-checks the caller's membership and role before writing anything.
import {
  asFiniteNumber,
  firstText,
  isRecord,
  parseJsonRecord,
} from "./result";

export interface OrderFormPrefill {
  customer_id?: string;
  product_id?: string;
}

export type OrderFormResult =
  | { kind: "ready"; prefill: OrderFormPrefill }
  | { kind: "error"; message: string };

export const INVALID_ORDER_FORM_MESSAGE =
  "Could not read the order form setup. Ask to open the order form again.";

function parsePrefill(value: unknown): OrderFormPrefill | null {
  if (!isRecord(value) || !isRecord(value.prefill)) return null;
  const prefill = value.prefill;
  const result: OrderFormPrefill = {};
  if (typeof prefill.customer_id === "string" && prefill.customer_id !== "") {
    result.customer_id = prefill.customer_id;
  }
  if (typeof prefill.product_id === "string" && prefill.product_id !== "") {
    result.product_id = prefill.product_id;
  }
  return result;
}

export function parseOrderFormResult(params: unknown): OrderFormResult {
  const result = isRecord(params) ? params : {};

  if (result.isError === true) {
    return {
      kind: "error",
      message:
        firstText(result.content) ??
        "Could not open the order form. Please try again.",
    };
  }

  if (result.structuredContent !== undefined) {
    const prefill = parsePrefill(result.structuredContent);
    if (prefill) return { kind: "ready", prefill };
  }

  const text = firstText(result.content);
  const parsed = text !== null ? parseJsonRecord(text) : null;
  if (parsed) {
    const prefill = parsePrefill(parsed);
    if (prefill) return { kind: "ready", prefill };
  }

  return { kind: "error", message: INVALID_ORDER_FORM_MESSAGE };
}

export interface CreatedOrderItem {
  product_id: string;
  product_name: string;
  quantity: number;
  unit_price_cents: number;
  line_total_cents: number;
}

export interface CreatedOrder {
  order_id: string;
  order_date: string;
  status: string;
  customer_id: string;
  customer_name: string;
  items: CreatedOrderItem[];
  total_cents: number;
}

export type CreateOrderOutcome =
  | { kind: "created"; order: CreatedOrder }
  | { kind: "message"; message: string }
  | { kind: "error"; message: string };

function parseCreatedOrder(value: unknown): CreatedOrder | null {
  if (!isRecord(value) || !Array.isArray(value.items)) return null;

  const {
    order_id,
    order_date,
    status,
    customer_id,
    customer_name,
  } = value;
  if (
    typeof order_id !== "string" ||
    typeof order_date !== "string" ||
    typeof status !== "string" ||
    typeof customer_id !== "string" ||
    typeof customer_name !== "string"
  ) {
    return null;
  }
  const totalCents = asFiniteNumber(value.total_cents);
  if (totalCents === null) return null;

  const items: CreatedOrderItem[] = [];
  for (const entry of value.items) {
    if (!isRecord(entry)) return null;
    const productId = entry.product_id;
    const productName = entry.product_name;
    const quantity = asFiniteNumber(entry.quantity);
    const unitPrice = asFiniteNumber(entry.unit_price_cents);
    const lineTotal = asFiniteNumber(entry.line_total_cents);
    if (
      typeof productId !== "string" ||
      typeof productName !== "string" ||
      quantity === null ||
      unitPrice === null ||
      lineTotal === null
    ) {
      return null;
    }
    items.push({
      product_id: productId,
      product_name: productName,
      quantity: Math.trunc(quantity),
      unit_price_cents: Math.trunc(unitPrice),
      line_total_cents: Math.trunc(lineTotal),
    });
  }

  return {
    order_id,
    order_date,
    status,
    customer_id,
    customer_name,
    items,
    total_cents: Math.trunc(totalCents),
  };
}

// Read the CallToolResult that app.callServerTool() returns for create_order.
// An MCP error result carries isError: true and a safe text message.
export function parseCreateOrderResponse(
  response: unknown
): CreateOrderOutcome {
  const result = isRecord(response) ? response : {};

  if (result.isError === true) {
    return {
      kind: "error",
      message:
        firstText(result.content) ??
        "The order was not created. Check the details and try again.",
    };
  }

  if (result.structuredContent !== undefined) {
    const order = parseCreatedOrder(result.structuredContent);
    if (order) return { kind: "created", order };
  }

  // A host might strip structuredContent; the text result is still useful.
  const text = firstText(result.content);
  if (text !== null && text.trim() !== "") {
    return { kind: "message", message: text.trim() };
  }

  return {
    kind: "error",
    message:
      "The server returned an unexpected response. Check your orders before trying again.",
  };
}

export interface OrderFormInputLine {
  productId: string;
  quantity: string;
}

export interface OrderPayload {
  customer_id: string;
  items: Array<{ product_id: string; quantity: number }>;
}

export type OrderValidation =
  | { ok: true; payload: OrderPayload }
  | { ok: false; message: string };

// Match the server's create_order input limits before calling the tool, so
// obvious mistakes get an immediate, specific message in the form.
export function validateOrderForm(
  customerId: string,
  lines: OrderFormInputLine[]
): OrderValidation {
  const customer = customerId.trim();
  if (customer.length === 0) {
    return { ok: false, message: "Enter the customer ID for this order." };
  }
  if (customer.length > 200) {
    return {
      ok: false,
      message: "Customer ID must be 200 characters or fewer.",
    };
  }
  if (lines.length === 0) {
    return { ok: false, message: "Add at least one product line." };
  }
  if (lines.length > 50) {
    return {
      ok: false,
      message: "An order can have at most 50 product lines.",
    };
  }

  const items: OrderPayload["items"] = [];
  const seen = new Set<string>();
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const where = lines.length > 1 ? `Line ${index + 1}: ` : "";
    const productId = line.productId.trim();
    if (productId.length === 0) {
      return { ok: false, message: `${where}enter a product ID.` };
    }
    if (productId.length > 200) {
      return {
        ok: false,
        message: `${where}product ID must be 200 characters or fewer.`,
      };
    }
    if (seen.has(productId)) {
      return {
        ok: false,
        message: `${where}product '${productId}' is listed more than once. Combine it into one line.`,
      };
    }
    seen.add(productId);

    const rawQuantity = line.quantity.trim();
    const quantity = Number(rawQuantity);
    if (
      !/^\d+$/.test(rawQuantity) ||
      !Number.isInteger(quantity) ||
      quantity < 1 ||
      quantity > 1000
    ) {
      return {
        ok: false,
        message: `${where}quantity must be a whole number from 1 to 1000.`,
      };
    }
    items.push({ product_id: productId, quantity });
  }

  return { ok: true, payload: { customer_id: customer, items } };
}
