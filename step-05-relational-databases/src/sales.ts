import { z } from "zod";
import { Pool } from "pg";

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

const AnswerBusinessQuestionInput = z.object({
  question: BusinessQuestionSchema.describe(
    "Which business question to answer. Pick the named question that matches what the user asked. " +
    "Use order_detail when the user asks about a specific order (supply order_id)."
  ),
  limit: z.number().int().min(1).max(100).default(20).optional().describe("Maximum rows to return (1-100, default 20)."),
  offset: z.number().int().min(0).default(0).optional().describe("Rows to skip (default 0)."),
  order_id: z.string().optional().describe("Required only for question 'order_detail'. The order ID to inspect."),
});

const DescribeSchemaInput = z.object({}).describe("No input. Returns the layout of all business tables.");
const CompareDesignsInput = z.object({
  question: BusinessQuestionSchema.describe("The named question to run on both the flat and normalized designs."),
}).describe("Runs the same named question on staging.flat_sales and the normalized tables, reporting anomalies.");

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
      select status, count(*) as order_count,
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
};
