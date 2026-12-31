import { z } from "zod";
import type { TenantTx } from "./tenant";
import { SafeToolError } from "./safety";

// ---------- Ten fixed, parameterized business questions ----------
//
// Each query is pre-written. The model supplies only the question name plus
// optional limit/offset/order_id — never raw SQL. Every query is scoped to the
// signed-in company via WHERE org_id = $1 (bound server-side from the verified
// auth context).
//
// line_total_cents is not stored (derived data breaks 3NF); queries compute
// quantity * unit_price_cents on the fly.

const BusinessQuestionSchema = z.enum([
  "top_customers_by_spend",
  "top_products_by_revenue",
  "monthly_sales_trend",
  "orders_by_status",
  "customers_by_city",
  "order_detail",
  "products_never_ordered",
  "recent_orders",
  "sales_by_category",
  "customer_order_summary",
]);

type BusinessQuestion = z.infer<typeof BusinessQuestionSchema>;

const AnswerBusinessQuestionInput = z
  .object({
    question: BusinessQuestionSchema.describe(
      "Which business question to answer. Pick the named question that matches what the user asked. " +
        "Use order_detail when the user asks about a specific order (supply order_id)."
    ),
    limit: z.number().int().min(1).max(100).default(20).optional().describe("Maximum rows to return (1-100, default 20)."),
    offset: z.number().int().min(0).max(100_000).default(0).optional().describe("Rows to skip (default 0)."),
    order_id: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9][A-Za-z0-9:_-]*$/, "Use a valid order ID.")
      .optional()
      .describe("Required only for question 'order_detail'. The order ID to inspect."),
  })
  .strict();

const DescribeSchemaInput = z
  .object({})
  .strict()
  .describe("No input. Returns the layout of all business tables.");
const CompareDesignsInput = z
  .object({
    question: BusinessQuestionSchema.describe("The named question to run on both the flat and normalized designs."),
  })
  .strict()
  .describe("Runs the same named question on staging.flat_sales and the normalized tables, reporting anomalies.");

// SQL per question. $1 is always org_id. $2 is order_id for order_detail only.
const QUESTION_SQL: Record<BusinessQuestion, { sql: string; usesOrderId: boolean }> = {
  top_customers_by_spend: {
    sql: `
      select c.name as customer, c.city,
             count(o.order_id) as order_count,
             sum(oi.quantity * oi.unit_price_cents) as total_cents
      from customers c
      join orders o on o.org_id = c.org_id and o.customer_id = c.customer_id
      join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
      where c.org_id = $1
        and o.order_date >= (select max(order_date) from orders where org_id = $1) - interval '12 months'
      group by c.customer_id, c.name, c.city
      order by total_cents desc
      limit $3 offset $4
    `,
    usesOrderId: false,
  },
  top_products_by_revenue: {
    sql: `
      select p.name as product, p.sku, cat.name as category,
             sum(oi.quantity * oi.unit_price_cents) as revenue_cents,
             sum(oi.quantity) as units_sold
      from products p
      join categories cat on cat.org_id = p.org_id and cat.category_id = p.category_id
      join order_items oi on oi.org_id = p.org_id and oi.product_id = p.product_id
      where p.org_id = $1
      group by p.product_id, p.name, p.sku, cat.name
      order by revenue_cents desc
      limit $3 offset $4
    `,
    usesOrderId: false,
  },
  monthly_sales_trend: {
    sql: `
      select to_char(date_trunc('month', o.order_date), 'YYYY-MM') as month,
             sum(oi.quantity * oi.unit_price_cents) as total_cents,
             count(distinct o.order_id) as order_count
      from orders o
      join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
      where o.org_id = $1
        and o.order_date >= (select max(order_date) from orders where org_id = $1) - interval '12 months'
      group by 1
      order by 1
      limit $3 offset $4
    `,
    usesOrderId: false,
  },
  orders_by_status: {
    sql: `
      select status, count(distinct o.order_id) as order_count,
             sum(oi.quantity * oi.unit_price_cents) as total_cents
      from orders o
      left join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
      where o.org_id = $1
      group by o.status
      order by o.status
      limit $3 offset $4
    `,
    usesOrderId: false,
  },
  customers_by_city: {
    sql: `
      select city, count(distinct customer_id) as customer_count
      from customers
      where org_id = $1
      group by city
      order by customer_count desc, city
      limit $3 offset $4
    `,
    usesOrderId: false,
  },
  order_detail: {
    sql: `
      select o.order_id, o.order_date, o.status,
             c.name as customer_name, c.email as customer_email, c.city as customer_city,
             p.name as product_name, p.sku as product_sku, cat.name as category,
             oi.quantity, oi.unit_price_cents,
             (oi.quantity * oi.unit_price_cents) as line_total_cents
      from orders o
      join customers c on c.org_id = o.org_id and c.customer_id = o.customer_id
      join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
      join products p on p.org_id = oi.org_id and p.product_id = oi.product_id
      join categories cat on cat.org_id = p.org_id and cat.category_id = p.category_id
      where o.org_id = $1 and o.order_id = $2
      order by p.name
      limit $4 offset $5
    `,
    usesOrderId: true,
  },
  products_never_ordered: {
    sql: `
      select p.product_id, p.name, p.sku, cat.name as category, p.price_cents
      from products p
      join categories cat on cat.org_id = p.org_id and cat.category_id = p.category_id
      where p.org_id = $1
        and not exists (
          select 1 from order_items oi
          where oi.org_id = p.org_id and oi.product_id = p.product_id
        )
      order by p.name
      limit $3 offset $4
    `,
    usesOrderId: false,
  },
  recent_orders: {
    sql: `
      select o.order_id, o.order_date, o.status,
             c.name as customer_name,
             sum(oi.quantity * oi.unit_price_cents) as total_cents
      from orders o
      join customers c on c.org_id = o.org_id and c.customer_id = o.customer_id
      left join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
      where o.org_id = $1
      group by o.order_id, o.order_date, o.status, c.name
      order by o.order_date desc, o.order_id desc
      limit $3 offset $4
    `,
    usesOrderId: false,
  },
  sales_by_category: {
    sql: `
      select cat.name as category,
             sum(oi.quantity * oi.unit_price_cents) as revenue_cents,
             sum(oi.quantity) as units_sold
      from categories cat
      join products p on p.org_id = cat.org_id and p.category_id = cat.category_id
      join order_items oi on oi.org_id = p.org_id and oi.product_id = p.product_id
      where cat.org_id = $1
      group by cat.category_id, cat.name
      order by revenue_cents desc
      limit $3 offset $4
    `,
    usesOrderId: false,
  },
  customer_order_summary: {
    sql: `
      select c.name as customer, c.city,
             count(distinct o.order_id) as order_count,
             coalesce(sum(oi.quantity * oi.unit_price_cents), 0) as total_cents
      from customers c
      left join orders o on o.org_id = c.org_id and o.customer_id = c.customer_id
      left join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
      where c.org_id = $1
      group by c.customer_id, c.name, c.city
      order by total_cents desc
      limit $3 offset $4
    `,
    usesOrderId: false,
  },
};

export type { BusinessQuestion };
export {
  BusinessQuestionSchema,
  AnswerBusinessQuestionInput,
  DescribeSchemaInput,
  CompareDesignsInput,
  QUESTION_SQL,
  ListOrdersInput,
  ListOrdersOutput,
  GetSalesSummaryInput,
  GetSalesSummaryOutput,
  listOrders,
  getSalesSummary,
  CreateOrderInput,
  CreateOrderOutput,
  createOrder,
  findOrderByDraftId,
  type ListOrdersArgs,
  type GetSalesSummaryArgs,
  type CreateOrderArgs,
  type CreateOrderResult,
};

// ============================================================================
// Production list and summary tools
// ============================================================================
// list_orders returns a small page of orders, newest first, with totals. It
// uses keyset (cursor) pagination on (order_date, order_id) instead of OFFSET,
// so rows never repeat or skip when new orders are inserted between calls.
//
// get_sales_summary reuses the fixed business queries behind
// answer_business_question and groups totals by month, product or customer.
// Both queries explicitly filter org_id and run inside forTenant, so the
// transaction-local company setting and forced RLS enforce the same boundary.

function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

const IsoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.")
  .refine(isValidIsoDate, "Use a real calendar date in YYYY-MM-DD form.");

const ListOrdersInput = z
  .object({
    from: IsoDateSchema.optional().describe(
      "Only orders on or after this date (YYYY-MM-DD, inclusive)."
    ),
    to: IsoDateSchema.optional().describe(
      "Only orders on or before this date (YYYY-MM-DD, inclusive)."
    ),
    customer_id: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9][A-Za-z0-9:_-]*$/, "Use a valid customer ID.")
      .optional()
      .describe("Only orders placed by this customer_id."),
    product_id: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9][A-Za-z0-9:_-]*$/, "Use a valid product ID.")
      .optional()
      .describe("Only orders that include this product_id (the order total still covers all its line items)."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("Maximum orders per page (1-100, default 20)."),
    cursor: z
      .string()
      .min(1)
      .max(500)
      .regex(/^[A-Za-z0-9_-]+$/, "Pass the nextCursor value returned by a previous list_orders call.")
      .optional()
      .describe("Pass the nextCursor from the previous list_orders call to fetch the next page."),
  })
  .strict();

const OrderSummaryRowSchema = z.object({
  order_id: z.string(),
  order_date: z.string(),
  status: z.string(),
  customer_id: z.string(),
  customer_name: z.string(),
  customer_city: z.string(),
  item_count: z.number().int(),
  total_cents: z.number().int(),
});

const ListOrdersOutput = z.object({
  orders: z.array(OrderSummaryRowSchema),
  count: z.number().int(),
  nextCursor: z.string().nullable(),
  // Set when rows were left out to keep the result under the host payload cap.
  truncated: z.number().int().optional(),
});

type ListOrdersArgs = z.infer<typeof ListOrdersInput>;
type ListOrdersResult = z.infer<typeof ListOrdersOutput>;

function encodeCursor(orderDate: string, orderId: string): string {
  const bytes = new TextEncoder().encode(JSON.stringify({ d: orderDate, id: orderId }));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(cursor: string): { orderDate: string; orderId: string } {
  try {
    const base64 = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {
      d?: unknown;
      id?: unknown;
    };
    if (
      typeof parsed.d !== "string" ||
      typeof parsed.id !== "string" ||
      !isValidIsoDate(parsed.d) ||
      parsed.id.length === 0 ||
      parsed.id.length > 200
    ) {
      throw new Error("invalid cursor contents");
    }
    return { orderDate: parsed.d, orderId: parsed.id };
  } catch {
    // SafeToolError is caught here too so a malformed cursor never becomes a
    // generic internal error.
    throw new SafeToolError(
      "Invalid cursor. Pass the nextCursor value returned by a previous list_orders call."
    );
  }
}

// Hosts cap tool results at roughly 150k characters and swap an oversized
// result for a file pointer, which the widget cannot parse. Keep widget
// payloads under ~130k characters and report how many rows were left out.
export const MAX_TOOL_RESULT_PAYLOAD_CHARS = 130_000;

function keepRowsUnderCap<T>(
  rows: T[],
  maxChars: number
): { rows: T[]; truncated: number } {
  if (JSON.stringify(rows).length <= maxChars) {
    return { rows, truncated: 0 };
  }
  const kept: T[] = [];
  let chars = 2; // the "[]" around the array
  for (const row of rows) {
    const size = JSON.stringify(row).length + (kept.length > 0 ? 1 : 0);
    if (chars + size > maxChars) break;
    kept.push(row);
    chars += size;
  }
  return { rows: kept, truncated: rows.length - kept.length };
}

export function fitOrdersPayload(
  result: ListOrdersResult,
  maxChars: number = MAX_TOOL_RESULT_PAYLOAD_CHARS
): ListOrdersResult {
  const fitted = keepRowsUnderCap(result.orders, maxChars);
  if (fitted.truncated === 0) return result;

  const last = fitted.rows[fitted.rows.length - 1];
  return {
    orders: fitted.rows,
    count: fitted.rows.length,
    // The last kept row may be earlier than the last row of the page, so the
    // next cursor points at the last row actually sent.
    nextCursor: last
      ? encodeCursor(last.order_date, last.order_id)
      : null,
    truncated: fitted.truncated,
  };
}

export function fitSalesSummaryPayload(
  result: GetSalesSummaryResult,
  maxChars: number = MAX_TOOL_RESULT_PAYLOAD_CHARS
): GetSalesSummaryResult {
  const fitted = keepRowsUnderCap(result.rows, maxChars);
  if (fitted.truncated === 0) return result;
  return {
    group_by: result.group_by,
    count: fitted.rows.length,
    rows: fitted.rows,
    truncated: fitted.truncated,
  };
}

async function listOrders(
  tx: TenantTx,
  orgId: string,
  input: ListOrdersArgs
): Promise<ListOrdersResult> {
  if (input.from && input.to && input.from > input.to) {
    throw new SafeToolError("'from' must be on or before 'to'.");
  }

  const cursor = input.cursor ? decodeCursor(input.cursor) : null;
  const limit = input.limit ?? 20;

  const conditions = ["o.org_id = $1"];
  const params: unknown[] = [orgId];
  let paramIndex = 2;

  if (input.from) {
    conditions.push(`o.order_date >= $${paramIndex++}::date`);
    params.push(input.from);
  }
  if (input.to) {
    conditions.push(`o.order_date <= $${paramIndex++}::date`);
    params.push(input.to);
  }
  if (input.customer_id) {
    conditions.push(`o.customer_id = $${paramIndex++}`);
    params.push(input.customer_id);
  }
  if (input.product_id) {
    conditions.push(
      `exists (
        select 1 from order_items oi_filter
        where oi_filter.org_id = o.org_id
          and oi_filter.order_id = o.order_id
          and oi_filter.product_id = $${paramIndex++}
      )`
    );
    params.push(input.product_id);
  }
  if (cursor) {
    conditions.push(
      `(o.order_date, o.order_id) < ($${paramIndex++}::date, $${paramIndex++})`
    );
    params.push(cursor.orderDate, cursor.orderId);
  }

  const limitParam = paramIndex++;
  params.push(limit + 1);

  const res = await tx.query(
    `select o.order_id,
            to_char(o.order_date, 'YYYY-MM-DD') as order_date,
            o.status,
            o.customer_id,
            c.name as customer_name,
            c.city as customer_city,
            count(oi.product_id)::int as item_count,
            coalesce(sum(oi.quantity * oi.unit_price_cents), 0) as total_cents
     from orders o
     join customers c
       on c.org_id = o.org_id and c.customer_id = o.customer_id
     left join order_items oi
       on oi.org_id = o.org_id and oi.order_id = o.order_id
     where ${conditions.join("\n       and ")}
     group by o.order_id, o.order_date, o.status, o.customer_id, c.name, c.city
     order by o.order_date desc, o.order_id desc
     limit $${limitParam}`,
    params
  );

  const hasMore = res.rows.length > limit;
  const orders = res.rows.slice(0, limit).map((row) => ({
    order_id: String(row.order_id),
    order_date: String(row.order_date),
    status: String(row.status),
    customer_id: String(row.customer_id),
    customer_name: String(row.customer_name),
    customer_city: String(row.customer_city),
    item_count: Number(row.item_count),
    total_cents: Number(row.total_cents),
  }));
  const last = orders[orders.length - 1];
  const nextCursor =
    hasMore && last ? encodeCursor(last.order_date, last.order_id) : null;

  return { orders, count: orders.length, nextCursor };
}

const GetSalesSummaryInput = z
  .object({
    group_by: z
      .enum(["month", "product", "customer"])
      .describe(
        "Group sales totals by month for the last 12 months, by product for top products by revenue, or by customer for top customers by spend."
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("Maximum summary rows to return (1-100, default 20)."),
  })
  .strict();

const GetSalesSummaryOutput = z.object({
  group_by: z.enum(["month", "product", "customer"]),
  count: z.number().int(),
  rows: z.array(z.record(z.string(), z.unknown())),
  // Set when rows were left out to keep the result under the host payload cap.
  truncated: z.number().int().optional(),
});

type GetSalesSummaryArgs = z.infer<typeof GetSalesSummaryInput>;
type GetSalesSummaryResult = z.infer<typeof GetSalesSummaryOutput>;

// Reuse the fixed questions behind answer_business_question so a summary and
// a named answer always agree on the same totals.
const SUMMARY_QUESTIONS: Record<
  GetSalesSummaryArgs["group_by"],
  BusinessQuestion
> = {
  month: "monthly_sales_trend",
  product: "top_products_by_revenue",
  customer: "customer_order_summary",
};

const SUMMARY_NUMERIC_COLUMNS = new Set([
  "total_cents",
  "revenue_cents",
  "order_count",
  "units_sold",
]);

async function getSalesSummary(
  tx: TenantTx,
  orgId: string,
  input: GetSalesSummaryArgs
): Promise<GetSalesSummaryResult> {
  const rowLimit = input.limit ?? 20;
  const def = QUESTION_SQL[SUMMARY_QUESTIONS[input.group_by]];
  // QUESTION_SQL numbers limit/offset as $3/$4; this helper binds [orgId, limit, 0].
  const sql = def.sql.replace(/\$3/g, "$2").replace(/\$4/g, "$3");
  const res = await tx.query(sql, [orgId, rowLimit, 0]);

  const rows = res.rows.map((row: Record<string, unknown>) => {
    const normalized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) {
      normalized[key] = SUMMARY_NUMERIC_COLUMNS.has(key) ? Number(value) : value;
    }
    return normalized;
  });

  return { group_by: input.group_by, count: rows.length, rows };
}

// ============================================================================
// Production write tool: create_order
// ============================================================================
// Strict input: only customer_id and line items (product_id + quantity). Any
// client-supplied price, total, company or order ID is rejected. The server
// looks up the customer and every product in the signed-in company, copies
// the product's current price into order_items.unit_price_cents, and inserts
// the order header and all lines inside the caller's forTenant transaction.

const CreateOrderItemInput = z
  .object({
    product_id: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9][A-Za-z0-9:_-]*$/, "Use a valid product ID.")
      .describe("ID of a product in your company."),
    quantity: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .describe("Positive integer quantity (1-1000)."),
  })
  .strict();

const CreateOrderInput = z
  .object({
    customer_id: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9][A-Za-z0-9:_-]*$/, "Use a valid customer ID.")
      .describe("ID of an existing customer in your company."),
    items: z
      .array(CreateOrderItemInput)
      .min(1)
      .max(50)
      .describe("One to 50 line items; each product_id appears once."),
  })
  .strict()
  .refine(
    (value) =>
      new Set(value.items.map((item) => item.product_id)).size ===
      value.items.length,
    {
      message:
        "Duplicate product_id in items; combine quantities into one line per product.",
      path: ["items"],
    }
  );

const CreateOrderItemOutput = z.object({
  product_id: z.string(),
  product_name: z.string(),
  quantity: z.number().int(),
  unit_price_cents: z.number().int(),
  line_total_cents: z.number().int(),
});

const CreateOrderOutput = z.object({
  order_id: z.string(),
  order_date: z.string(),
  status: z.literal("pending"),
  customer_id: z.string(),
  customer_name: z.string(),
  items: z.array(CreateOrderItemOutput),
  total_cents: z.number().int(),
});

type CreateOrderArgs = z.infer<typeof CreateOrderInput>;
type CreateOrderResult = z.infer<typeof CreateOrderOutput>;

// Thrown inside the tenant transaction when the unique index on
// (org_id, draft_id) says this draft already produced an order in a racing
// request. The caller looks the existing order up by draft ID and returns it.
export class DraftOrderExistsError extends Error {
  constructor() {
    super("This draft already has an order.");
    this.name = "DraftOrderExistsError";
  }
}

async function createOrder(
  tx: TenantTx,
  orgId: string,
  input: CreateOrderArgs,
  options: { draftId?: string } = {}
): Promise<CreateOrderResult> {
  if (input.items.length === 0) {
    throw new SafeToolError("Order must include at least one item.");
  }
  const productIds = input.items.map((item) => item.product_id);
  if (new Set(productIds).size !== productIds.length) {
    throw new SafeToolError(
      "Duplicate product_id in items; combine quantities into one line per product."
    );
  }

  // Look up the customer inside the tenant transaction. Another company's
  // customer is indistinguishable from a missing one.
  const customerRes = await tx.query(
    `select customer_id, name
     from customers
     where org_id = $1 and customer_id = $2`,
    [orgId, input.customer_id]
  );
  const customer = customerRes.rows[0];
  if (!customer) {
    throw new SafeToolError(
      `Customer '${input.customer_id}' was not found for your company.`
    );
  }

  // Fetch current server-side prices. Missing and other-company products share
  // the same error.
  const productsRes = await tx.query(
    `select product_id, name, price_cents
     from products
     where org_id = $1 and product_id = any($2::text[])`,
    [orgId, productIds]
  );
  const products = new Map<string, { name: string; price_cents: number }>();
  for (const row of productsRes.rows) {
    products.set(String(row.product_id), {
      name: String(row.name),
      price_cents: Number(row.price_cents),
    });
  }
  const missing = productIds.filter((id) => !products.has(id));
  if (missing.length > 0) {
    throw new SafeToolError(
      `Unknown product_id for your company: ${missing
        .map((id) => `'${id}'`)
        .join(", ")}.`
    );
  }

  const orderId = `order-${crypto.randomUUID()}`;
  // The order and its draft ID are inserted together, in the caller's tenant
  // transaction. submit_draft passes the draft's ID so a retry can find this
  // order even if the Durable Object never recorded the result; the unique
  // index on (org_id, draft_id) makes a second order for one draft impossible
  // at the database too. create_order passes no draftId, so the column is NULL.
  let orderRes;
  try {
    orderRes = await tx.query(
      `insert into orders (org_id, order_id, order_date, status, customer_id, draft_id)
       values ($1, $2, current_date, 'pending', $3, $4)
       returning to_char(order_date, 'YYYY-MM-DD') as order_date, status`,
      [orgId, orderId, input.customer_id, options.draftId ?? null]
    );
  } catch (err) {
    const dbErr = err as { code?: string; constraint?: string };
    if (dbErr.code === "23505" && dbErr.constraint === "orders_org_draft_id_unique") {
      throw new DraftOrderExistsError();
    }
    throw err;
  }
  const orderRow = orderRes.rows[0];
  if (!orderRow) {
    throw new SafeToolError("Order could not be created.");
  }

  const items: CreateOrderResult["items"] = [];
  for (const item of input.items) {
    const product = products.get(item.product_id)!;
    await tx.query(
      `insert into order_items (org_id, order_id, product_id, quantity, unit_price_cents)
       values ($1, $2, $3, $4, $5)`,
      [
        orgId,
        orderId,
        item.product_id,
        item.quantity,
        product.price_cents,
      ]
    );
    const lineTotal = item.quantity * product.price_cents;
    items.push({
      product_id: item.product_id,
      product_name: product.name,
      quantity: item.quantity,
      unit_price_cents: product.price_cents,
      line_total_cents: lineTotal,
    });
  }

  return {
    order_id: orderId,
    order_date: String(orderRow.order_date),
    status: "pending",
    customer_id: String(customer.customer_id),
    customer_name: String(customer.name),
    items,
    total_cents: items.reduce((sum, item) => sum + item.line_total_cents, 0),
  };
}

// ----------------------------------------------------------------------------
// Idempotent lookup for submit_draft
// ----------------------------------------------------------------------------
// A draft's order is found by the draft ID stored on the order row in the same
// transaction. submit_draft uses this before creating anything and after a
// failed create, so a retry after "order saved but the result never reached the
// UserState object" returns the existing order instead of ordering twice.
export interface OrderByDraft {
  order_id: string;
  order_date: string;
  status: string;
  customer_id: string;
  customer_name: string;
  items: Array<{
    product_id: string;
    product_name: string;
    quantity: number;
    unit_price_cents: number;
    line_total_cents: number;
  }>;
  total_cents: number;
}

async function findOrderByDraftId(
  tx: TenantTx,
  orgId: string,
  draftId: string
): Promise<OrderByDraft | null> {
  const orderRes = await tx.query(
    `select o.order_id, to_char(o.order_date, 'YYYY-MM-DD') as order_date,
            o.status, o.customer_id, c.name as customer_name
     from orders o
     join customers c on c.org_id = o.org_id and c.customer_id = o.customer_id
     where o.org_id = $1 and o.draft_id = $2`,
    [orgId, draftId]
  );
  const row = orderRes.rows[0];
  if (!row) return null;

  const itemsRes = await tx.query(
    `select oi.product_id, p.name as product_name, oi.quantity,
            oi.unit_price_cents
     from order_items oi
     join products p on p.org_id = oi.org_id and p.product_id = oi.product_id
     where oi.org_id = $1 and oi.order_id = $2
     order by oi.product_id`,
    [orgId, String(row.order_id)]
  );
  const items = itemsRes.rows.map((item) => {
    const quantity = Number(item.quantity);
    const unitPrice = Number(item.unit_price_cents);
    return {
      product_id: String(item.product_id),
      product_name: String(item.product_name),
      quantity,
      unit_price_cents: unitPrice,
      line_total_cents: quantity * unitPrice,
    };
  });

  return {
    order_id: String(row.order_id),
    order_date: String(row.order_date),
    status: String(row.status),
    customer_id: String(row.customer_id),
    customer_name: String(row.customer_name),
    items,
    total_cents: items.reduce((sum, item) => sum + item.line_total_cents, 0),
  };
}
