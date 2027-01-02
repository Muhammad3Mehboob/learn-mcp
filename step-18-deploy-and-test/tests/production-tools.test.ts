import { describe, it, expect, beforeAll } from "vitest";
import { Pool } from "pg";
import { createTenantDb, type TenantDb, type TenantTx } from "../src/tenant";
import { listOrders, getSalesSummary } from "../src/sales";
const hasTestDb = Boolean(process.env.TEST_DATABASE_URL && process.env.TEST_CONNECTOR_DATABASE_URL);


// Stage 3 integration tests: list_orders (filters + cursor pagination) and
// get_sales_summary (month/product/customer), run through the connector role
// on the throwaway step-16-test branch only. Setup/cleanup use the owner URL.

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

const TEST_CONNECTOR_DATABASE_URL = process.env.TEST_CONNECTOR_DATABASE_URL;


let ownerPool: Pool;
let connectorPool: Pool;
let tenantDb: TenantDb;

const ORG_A = "org-stage3-a";
const ORG_B = "org-stage3-b";

beforeAll(async () => {
  if (!hasTestDb) return;
  ownerPool = new Pool({
    connectionString: TEST_DATABASE_URL,
    idleTimeoutMillis: 0,
  });
  connectorPool = new Pool({
    connectionString: TEST_CONNECTOR_DATABASE_URL,
    idleTimeoutMillis: 0,
  });
  tenantDb = createTenantDb(connectorPool);
  ownerPool.on("error", () => {});
  connectorPool.on("error", () => {});

  const roleRes = await connectorPool.query(
    "select current_user as role, rolbypassrls from pg_roles where rolname = current_user"
  );
  if (
    roleRes.rows[0]?.role !== "learn_mcp_connector" ||
    roleRes.rows[0]?.rolbypassrls !== false
  ) {
    throw new Error(
      "TEST_CONNECTOR_DATABASE_URL must connect as learn_mcp_connector with rolbypassrls = false"
    );
  }

  await ownerPool.query(
    `delete from staging.flat_sales where org_id in ($1, $2)`,
    [ORG_A, ORG_B]
  );
  await ownerPool.query(`delete from order_items where org_id in ($1, $2)`, [ORG_A, ORG_B]);
  await ownerPool.query(`delete from orders where org_id in ($1, $2)`, [ORG_A, ORG_B]);
  await ownerPool.query(`delete from products where org_id in ($1, $2)`, [ORG_A, ORG_B]);
  await ownerPool.query(`delete from customers where org_id in ($1, $2)`, [ORG_A, ORG_B]);
  await ownerPool.query(`delete from categories where org_id in ($1, $2)`, [ORG_A, ORG_B]);

  await ownerPool.query(
    `insert into categories (org_id, category_id, name) values
     ($1, 'cat-s3-light', 'Lighting'),
     ($1, 'cat-s3-office', 'Office'),
     ($1, 'cat-s3-furn', 'Furniture'),
     ($2, 'cat-s3-acc', 'Accessories')`,
    [ORG_A, ORG_B]
  );

  await ownerPool.query(
    `insert into customers (org_id, customer_id, name, email, city) values
     ($1, 'cust-s3-a1', 'Dana Lee', 'dana@example.com', 'Seattle'),
     ($1, 'cust-s3-a2', 'Eli Park', 'eli@example.com', 'Austin'),
     ($2, 'cust-s3-b1', 'Mina Cho', 'mina@example.com', 'Denver')`,
    [ORG_A, ORG_B]
  );

  await ownerPool.query(
    `insert into products (org_id, product_id, category_id, name, sku, price_cents) values
     ($1, 'prod-s3-1', 'cat-s3-light', 'Desk Lamp', 'SKU-S3-LAMP', 1500),
     ($1, 'prod-s3-2', 'cat-s3-office', 'Notebook', 'SKU-S3-NOTE', 800),
     ($1, 'prod-s3-3', 'cat-s3-furn', 'Chair', 'SKU-S3-CHAIR', 4200),
     ($2, 'prod-s3-b1', 'cat-s3-acc', 'Org B Item', 'SKU-S3-B1', 3000)`,
    [ORG_A, ORG_B]
  );

  await ownerPool.query(
    `insert into orders (org_id, order_id, order_date, status, customer_id) values
     ($1, 'order-s3-1', CURRENT_DATE - interval '3 days',  'paid',    'cust-s3-a1'),
     ($1, 'order-s3-2', CURRENT_DATE - interval '10 days', 'shipped', 'cust-s3-a2'),
     ($1, 'order-s3-3', CURRENT_DATE - interval '25 days', 'paid',    'cust-s3-a1'),
     ($2, 'order-s3-b1', CURRENT_DATE - interval '4 days', 'pending', 'cust-s3-b1')`,
    [ORG_A, ORG_B]
  );

  await ownerPool.query(
    `insert into order_items (org_id, order_id, product_id, quantity, unit_price_cents) values
     ($1, 'order-s3-1', 'prod-s3-1', 2, 1500),  -- 3000
     ($1, 'order-s3-1', 'prod-s3-2', 1, 800),   -- 800  => order total 3800
     ($1, 'order-s3-2', 'prod-s3-3', 1, 4200),  -- 4200
     ($1, 'order-s3-3', 'prod-s3-1', 3, 1500),  -- 4500
     ($2, 'order-s3-b1', 'prod-s3-b1', 1, 3000)`,
    [ORG_A, ORG_B]
  );
});

function withTenant<T>(
  orgId: string,
  fn: (tx: TenantTx) => Promise<T>
): Promise<T> {
  return tenantDb.forTenant({ orgId }, fn);
}

describe.skipIf(!hasTestDb)("list_orders â€” filters and cursor pagination", () => {
  it.skipIf(!hasTestDb)("returns a page of orders newest first with totals and customers", async () => {
    const res = await withTenant(ORG_A, (tx) => listOrders(tx, ORG_A, {}));
    expect(res.count).toBe(3);
    expect(res.nextCursor).toBeNull();
    expect(res.orders.map((o) => o.order_id)).toEqual([
      "order-s3-1",
      "order-s3-2",
      "order-s3-3",
    ]);
    expect(res.orders[0]).toMatchObject({
      order_date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      status: "paid",
      customer_id: "cust-s3-a1",
      customer_name: "Dana Lee",
      customer_city: "Seattle",
      item_count: 2,
      total_cents: 3800,
    });
    expect(res.orders[1]).toMatchObject({
      status: "shipped",
      customer_name: "Eli Park",
      item_count: 1,
      total_cents: 4200,
    });
    expect(res.orders[2]).toMatchObject({
      status: "paid",
      item_count: 1,
      total_cents: 4500,
    });
  });

  it.skipIf(!hasTestDb)("filters by inclusive date range", async () => {
    const dates = await ownerPool.query(
      `select to_char(current_date - interval '15 days', 'YYYY-MM-DD') as from_date,
              to_char(current_date - interval '5 days', 'YYYY-MM-DD') as to_date`
    );
    const from = dates.rows[0].from_date as string;
    const to = dates.rows[0].to_date as string;

    // -15 days through -5 days includes only the order from 10 days ago.
    const both = await withTenant(ORG_A, (tx) =>
      listOrders(tx, ORG_A, { from, to })
    );
    expect(both.orders.map((o) => o.order_id)).toEqual(["order-s3-2"]);

    // From -15 days onward includes the 3-day and 10-day orders, not the 25-day one.
    const fromOnly = await withTenant(ORG_A, (tx) =>
      listOrders(tx, ORG_A, { from })
    );
    expect(fromOnly.orders.map((o) => o.order_id)).toEqual([
      "order-s3-1",
      "order-s3-2",
    ]);
  });

  it.skipIf(!hasTestDb)("filters by customer_id", async () => {
    const dana = await withTenant(ORG_A, (tx) =>
      listOrders(tx, ORG_A, { customer_id: "cust-s3-a1" })
    );
    expect(dana.orders.map((o) => o.order_id)).toEqual([
      "order-s3-1",
      "order-s3-3",
    ]);

    const eli = await withTenant(ORG_A, (tx) =>
      listOrders(tx, ORG_A, { customer_id: "cust-s3-a2" })
    );
    expect(eli.orders.map((o) => o.order_id)).toEqual(["order-s3-2"]);
  });

  it.skipIf(!hasTestDb)("filters by product_id and still totals the whole order", async () => {
    const res = await withTenant(ORG_A, (tx) =>
      listOrders(tx, ORG_A, { product_id: "prod-s3-1" })
    );
    expect(res.orders.map((o) => o.order_id)).toEqual([
      "order-s3-1",
      "order-s3-3",
    ]);
    // order-s3-1 also contains prod-s3-2; the row total is the full order.
    expect(res.orders[0]).toMatchObject({ item_count: 2, total_cents: 3800 });
    expect(res.orders[1]).toMatchObject({ item_count: 1, total_cents: 4500 });
  });

  it.skipIf(!hasTestDb)("pages with an opaque cursor without duplicates or gaps", async () => {
    const page1 = await withTenant(ORG_A, (tx) =>
      listOrders(tx, ORG_A, { limit: 2 })
    );
    expect(page1.orders.map((o) => o.order_id)).toEqual([
      "order-s3-1",
      "order-s3-2",
    ]);
    expect(page1.nextCursor).toEqual(expect.any(String));

    const page2 = await withTenant(ORG_A, (tx) =>
      listOrders(tx, ORG_A, { limit: 2, cursor: page1.nextCursor! })
    );
    expect(page2.orders.map((o) => o.order_id)).toEqual(["order-s3-3"]);
    expect(page2.nextCursor).toBeNull();

    // Paging one at a time visits each of the three orders exactly once.
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page++) {
      const res = await withTenant(ORG_A, (tx) =>
        listOrders(tx, ORG_A, { limit: 1, cursor: cursor ?? undefined })
      );
      seen.push(...res.orders.map((o) => o.order_id));
      cursor = res.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(["order-s3-1", "order-s3-2", "order-s3-3"]);
  });

  it.skipIf(!hasTestDb)("rejects an invalid cursor and an inverted date range", async () => {
    await expect(
      withTenant(ORG_A, (tx) =>
        listOrders(tx, ORG_A, { cursor: "not-a-valid-cursor" })
      )
    ).rejects.toThrow(/Invalid cursor/);

    await expect(
      withTenant(ORG_A, (tx) =>
        listOrders(tx, ORG_A, { from: "2026-12-18", to: "2026-12-01" })
      )
    ).rejects.toThrow(/'from' must be on or before 'to'/);
  });

  it.skipIf(!hasTestDb)("returns only the signed-in company's orders", async () => {
    const orgB = await withTenant(ORG_B, (tx) => listOrders(tx, ORG_B, {}));
    expect(orgB.orders.map((o) => o.order_id)).toEqual(["order-s3-b1"]);
    expect(orgB.orders[0]).toMatchObject({
      customer_name: "Mina Cho",
      total_cents: 3000,
    });

    const orgA = await withTenant(ORG_A, (tx) => listOrders(tx, ORG_A, {}));
    expect(orgA.orders.map((o) => o.order_id)).not.toContain("order-s3-b1");
    expect(JSON.stringify(orgA.orders)).not.toContain("Mina Cho");

    // org B passing org A's customer filter gets nothing (bound org_id + RLS).
    const leakAttempt = await withTenant(ORG_B, (tx) =>
      listOrders(tx, ORG_B, { customer_id: "cust-s3-a1" })
    );
    expect(leakAttempt.orders).toEqual([]);
  });
});

describe.skipIf(!hasTestDb)("get_sales_summary â€” totals by month, product or customer", () => {
  it.skipIf(!hasTestDb)("groups totals by month for the signed-in company", async () => {
    const res = await withTenant(ORG_A, (tx) =>
      getSalesSummary(tx, ORG_A, { group_by: "month" })
    );
    expect(res.group_by).toBe("month");
    expect(res.count).toBeGreaterThan(0);
    for (const row of res.rows) {
      expect(row.month).toMatch(/^\d{4}-\d{2}$/);
      expect(typeof row.total_cents).toBe("number");
      expect(typeof row.order_count).toBe("number");
    }
    const total = res.rows.reduce((sum, r) => sum + Number(r.total_cents), 0);
    const orders = res.rows.reduce((sum, r) => sum + Number(r.order_count), 0);
    expect(total).toBe(12500); // 3800 + 4200 + 4500
    expect(orders).toBe(3);
    expect(JSON.stringify(res.rows)).not.toContain("3000"); // org B's order total
  });

  it.skipIf(!hasTestDb)("groups totals by product, highest revenue first", async () => {
    const res = await withTenant(ORG_A, (tx) =>
      getSalesSummary(tx, ORG_A, { group_by: "product" })
    );
    expect(res.count).toBe(3);
    expect(res.rows).toEqual([
      {
        product: "Desk Lamp",
        sku: "SKU-S3-LAMP",
        category: "Lighting",
        revenue_cents: 7500,
        units_sold: 5,
      },
      {
        product: "Chair",
        sku: "SKU-S3-CHAIR",
        category: "Furniture",
        revenue_cents: 4200,
        units_sold: 1,
      },
      {
        product: "Notebook",
        sku: "SKU-S3-NOTE",
        category: "Office",
        revenue_cents: 800,
        units_sold: 1,
      },
    ]);
  });

  it.skipIf(!hasTestDb)("groups totals by customer, highest spend first", async () => {
    const res = await withTenant(ORG_A, (tx) =>
      getSalesSummary(tx, ORG_A, { group_by: "customer" })
    );
    expect(res.count).toBe(2);
    expect(res.rows).toEqual([
      {
        customer: "Dana Lee",
        city: "Seattle",
        order_count: 2,
        total_cents: 8300,
      },
      {
        customer: "Eli Park",
        city: "Austin",
        order_count: 1,
        total_cents: 4200,
      },
    ]);
  });

  it.skipIf(!hasTestDb)("respects limit to keep responses small", async () => {
    const res = await withTenant(ORG_A, (tx) =>
      getSalesSummary(tx, ORG_A, { group_by: "product", limit: 1 })
    );
    expect(res.count).toBe(1);
    expect(res.rows[0]?.product).toBe("Desk Lamp");
  });

  it.skipIf(!hasTestDb)("returns only the signed-in company's summary", async () => {
    const byProduct = await withTenant(ORG_B, (tx) =>
      getSalesSummary(tx, ORG_B, { group_by: "product" })
    );
    expect(byProduct.rows).toEqual([
      {
        product: "Org B Item",
        sku: "SKU-S3-B1",
        category: "Accessories",
        revenue_cents: 3000,
        units_sold: 1,
      },
    ]);

    const byCustomer = await withTenant(ORG_B, (tx) =>
      getSalesSummary(tx, ORG_B, { group_by: "customer" })
    );
    expect(byCustomer.rows).toEqual([
      {
        customer: "Mina Cho",
        city: "Denver",
        order_count: 1,
        total_cents: 3000,
      },
    ]);

    const byMonth = await withTenant(ORG_B, (tx) =>
      getSalesSummary(tx, ORG_B, { group_by: "month" })
    );
    const total = byMonth.rows.reduce(
      (sum, r) => sum + Number(r.total_cents),
      0
    );
    expect(total).toBe(3000);
    expect(JSON.stringify(byMonth.rows)).not.toContain("12500");
  });
});
