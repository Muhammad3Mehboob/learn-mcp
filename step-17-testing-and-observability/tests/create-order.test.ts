import { describe, it, expect, beforeAll } from "vitest";
import { Pool } from "pg";
import { createTenantDb, type TenantDb, type TenantTx } from "../src/tenant";
import {
  createOrder,
  CreateOrderInput,
  DraftOrderExistsError,
  findOrderByDraftId,
} from "../src/sales";
const hasTestDb = Boolean(process.env.TEST_DATABASE_URL && process.env.TEST_CONNECTOR_DATABASE_URL);


// Stage 4 integration tests: create_order strict validation, server-side price
// copying, one transactional write through forTenant, atomic rollback and
// tenant isolation. Uses the connector role on step-16-test only; the owner URL
// is used only for setup, cleanup and a price-change fixture.

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

const TEST_CONNECTOR_DATABASE_URL = process.env.TEST_CONNECTOR_DATABASE_URL;


let ownerPool: Pool;
let connectorPool: Pool;
let tenantDb: TenantDb;

const ORG_A = "org-stage4-a";
const ORG_B = "org-stage4-b";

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
    `delete from order_items where org_id in ($1, $2)`,
    [ORG_A, ORG_B]
  );
  await ownerPool.query(`delete from orders where org_id in ($1, $2)`, [
    ORG_A,
    ORG_B,
  ]);
  await ownerPool.query(`delete from products where org_id in ($1, $2)`, [
    ORG_A,
    ORG_B,
  ]);
  await ownerPool.query(`delete from customers where org_id in ($1, $2)`, [
    ORG_A,
    ORG_B,
  ]);
  await ownerPool.query(`delete from categories where org_id in ($1, $2)`, [
    ORG_A,
    ORG_B,
  ]);

  await ownerPool.query(
    `insert into categories (org_id, category_id, name) values
     ($1, 'cat-s4-office', 'Office'),
     ($2, 'cat-s4-other', 'Other')`,
    [ORG_A, ORG_B]
  );

  await ownerPool.query(
    `insert into customers (org_id, customer_id, name, email, city) values
     ($1, 'cust-s4-a1', 'Dana Create', 'dana.create@example.com', 'Seattle'),
     ($1, 'cust-s4-a2', 'Eli Create', 'eli.create@example.com', 'Austin'),
     ($2, 'cust-s4-b1', 'Mina Foreign', 'mina.foreign@example.com', 'Denver')`,
    [ORG_A, ORG_B]
  );

  await ownerPool.query(
    `insert into products (org_id, product_id, category_id, name, sku, price_cents) values
     ($1, 'prod-s4-1', 'cat-s4-office', 'Stapler', 'SKU-S4-STA', 1800),
     ($1, 'prod-s4-2', 'cat-s4-office', 'Paper Pack', 'SKU-S4-PAP', 650),
     ($1, 'prod-s4-price', 'cat-s4-office', 'Price Test Item', 'SKU-S4-PRI', 1000),
     ($2, 'prod-s4-b1', 'cat-s4-other', 'Foreign Widget', 'SKU-S4-B1', 5000)`,
    [ORG_A, ORG_B]
  );
});

function withTenant<T>(
  orgId: string,
  fn: (tx: TenantTx) => Promise<T>
): Promise<T> {
  return tenantDb.forTenant({ orgId }, fn);
}

async function countOrders(orgId: string): Promise<number> {
  const res = await withTenant(orgId, (tx) =>
    tx.query("select count(*)::int as count from orders where org_id = $1", [
      orgId,
    ])
  );
  return Number(res.rows[0]?.count ?? 0);
}

describe.skipIf(!hasTestDb)("create_order â€” validation and server-side pricing", () => {
  it.skipIf(!hasTestDb)("creates a pending order with product prices copied on the server", async () => {
    const result = await withTenant(ORG_A, (tx) =>
      createOrder(tx, ORG_A, {
        customer_id: "cust-s4-a1",
        items: [
          { product_id: "prod-s4-1", quantity: 2 },
          { product_id: "prod-s4-2", quantity: 3 },
        ],
      })
    );

    expect(result.order_id).toMatch(/^order-/);
    expect(result.order_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(result.status).toBe("pending");
    expect(result.customer_id).toBe("cust-s4-a1");
    expect(result.customer_name).toBe("Dana Create");
    expect(result.items).toEqual([
      {
        product_id: "prod-s4-1",
        product_name: "Stapler",
        quantity: 2,
        unit_price_cents: 1800,
        line_total_cents: 3600,
      },
      {
        product_id: "prod-s4-2",
        product_name: "Paper Pack",
        quantity: 3,
        unit_price_cents: 650,
        line_total_cents: 1950,
      },
    ]);
    expect(result.total_cents).toBe(5550);

    const orderRes = await withTenant(ORG_A, (tx) =>
      tx.query(
        `select order_id, to_char(order_date, 'YYYY-MM-DD') as order_date,
                status, customer_id
         from orders
         where org_id = $1 and order_id = $2`,
        [ORG_A, result.order_id]
      )
    );
    expect(orderRes.rows).toEqual([
      {
        order_id: result.order_id,
        order_date: result.order_date,
        status: "pending",
        customer_id: "cust-s4-a1",
      },
    ]);

    const itemRes = await withTenant(ORG_A, (tx) =>
      tx.query(
        `select product_id, quantity, unit_price_cents
         from order_items
         where org_id = $1 and order_id = $2
         order by product_id`,
        [ORG_A, result.order_id]
      )
    );
    expect(itemRes.rows).toEqual([
      { product_id: "prod-s4-1", quantity: 2, unit_price_cents: 1800 },
      { product_id: "prod-s4-2", quantity: 3, unit_price_cents: 650 },
    ]);
  });

  it.skipIf(!hasTestDb)("copies the current product price and keeps earlier order lines unchanged", async () => {
    const first = await withTenant(ORG_A, (tx) =>
      createOrder(tx, ORG_A, {
        customer_id: "cust-s4-a1",
        items: [{ product_id: "prod-s4-price", quantity: 1 }],
      })
    );
    expect(first.items[0]?.unit_price_cents).toBe(1000);

    await ownerPool.query(
      `update products set price_cents = 1250
       where org_id = $1 and product_id = 'prod-s4-price'`,
      [ORG_A]
    );

    const second = await withTenant(ORG_A, (tx) =>
      createOrder(tx, ORG_A, {
        customer_id: "cust-s4-a2",
        items: [{ product_id: "prod-s4-price", quantity: 2 }],
      })
    );
    expect(second.items[0]).toMatchObject({
      unit_price_cents: 1250,
      line_total_cents: 2500,
    });
    expect(second.total_cents).toBe(2500);

    const persisted = await withTenant(ORG_A, (tx) =>
      tx.query(
        `select order_id, unit_price_cents
         from order_items
         where org_id = $1 and product_id = 'prod-s4-price'
           and order_id = any($2::text[])
         order by order_id`,
        [ORG_A, [first.order_id, second.order_id]]
      )
    );
    const priceByOrder = new Map(
      persisted.rows.map((row) => [
        String(row.order_id),
        Number(row.unit_price_cents),
      ])
    );
    expect(priceByOrder.get(first.order_id)).toBe(1000);
    expect(priceByOrder.get(second.order_id)).toBe(1250);
  });

  it.skipIf(!hasTestDb)("strict validation rejects client prices, totals, company and order IDs", () => {
    expect(
      CreateOrderInput.safeParse({
        customer_id: "cust-s4-a1",
        items: [{ product_id: "prod-s4-1", quantity: 1 }],
      }).success
    ).toBe(true);

    const invalidInputs: unknown[] = [
      // Client-supplied price on a line item.
      {
        customer_id: "cust-s4-a1",
        items: [{ product_id: "prod-s4-1", quantity: 1, unit_price_cents: 1 }],
      },
      // Client-supplied company, order ID, date, status or total.
      {
        org_id: ORG_B,
        customer_id: "cust-s4-a1",
        items: [{ product_id: "prod-s4-1", quantity: 1 }],
      },
      {
        order_id: "chosen-by-client",
        customer_id: "cust-s4-a1",
        items: [{ product_id: "prod-s4-1", quantity: 1 }],
      },
      {
        customer_id: "cust-s4-a1",
        items: [{ product_id: "prod-s4-1", quantity: 1 }],
        total_cents: 0,
      },
      // Empty items, bad quantities and duplicate products.
      { customer_id: "cust-s4-a1", items: [] },
      {
        customer_id: "cust-s4-a1",
        items: [{ product_id: "prod-s4-1", quantity: 0 }],
      },
      {
        customer_id: "cust-s4-a1",
        items: [{ product_id: "prod-s4-1", quantity: 1.5 }],
      },
      {
        customer_id: "cust-s4-a1",
        items: [
          { product_id: "prod-s4-1", quantity: 1 },
          { product_id: "prod-s4-1", quantity: 2 },
        ],
      },
    ];

    for (const input of invalidInputs) {
      expect(CreateOrderInput.safeParse(input).success).toBe(false);
    }
  });

  it.skipIf(!hasTestDb)("rejects missing or foreign customers and unknown products without writing an order", async () => {
    const beforeA = await countOrders(ORG_A);
    const beforeB = await countOrders(ORG_B);

    await expect(
      withTenant(ORG_A, (tx) =>
        createOrder(tx, ORG_A, {
          customer_id: "missing-customer",
          items: [{ product_id: "prod-s4-1", quantity: 1 }],
        })
      )
    ).rejects.toThrow(
      /Customer 'missing-customer' was not found for your company\./
    );

    // org B's customer looks exactly like a missing customer to org A.
    await expect(
      withTenant(ORG_A, (tx) =>
        createOrder(tx, ORG_A, {
          customer_id: "cust-s4-b1",
          items: [{ product_id: "prod-s4-1", quantity: 1 }],
        })
      )
    ).rejects.toThrow(
      /Customer 'cust-s4-b1' was not found for your company\./
    );

    await expect(
      withTenant(ORG_A, (tx) =>
        createOrder(tx, ORG_A, {
          customer_id: "cust-s4-a1",
          items: [
            { product_id: "prod-s4-1", quantity: 1 },
            { product_id: "prod-missing", quantity: 1 },
          ],
        })
      )
    ).rejects.toThrow(/Unknown product_id for your company: 'prod-missing'\./);

    // Another company's product is reported the same way as a missing product.
    await expect(
      withTenant(ORG_A, (tx) =>
        createOrder(tx, ORG_A, {
          customer_id: "cust-s4-a1",
          items: [{ product_id: "prod-s4-b1", quantity: 1 }],
        })
      )
    ).rejects.toThrow(/Unknown product_id for your company: 'prod-s4-b1'\./);

    // Duplicate product lines are rejected inside the tool logic too.
    await expect(
      withTenant(ORG_A, (tx) =>
        createOrder(tx, ORG_A, {
          customer_id: "cust-s4-a1",
          items: [
            { product_id: "prod-s4-1", quantity: 1 },
            { product_id: "prod-s4-1", quantity: 2 },
          ],
        })
      )
    ).rejects.toThrow(/Duplicate product_id in items/);

    expect(await countOrders(ORG_A)).toBe(beforeA);
    expect(await countOrders(ORG_B)).toBe(beforeB);
  });

  it.skipIf(!hasTestDb)("rolls back the whole order when an item insert fails", async () => {
    const before = await countOrders(ORG_A);
    let capturedOrderId: string | null = null;
    let itemInserts = 0;
    let orderInsertSeen = false;

    await expect(
      withTenant(ORG_A, (tx) => {
        const rawQuery = tx.query.bind(tx) as unknown as (
          sql: string,
          params?: unknown[]
        ) => Promise<{ rows: Record<string, unknown>[] }>;

        const faultTx = {
          query: async (sql: string, params?: unknown[]) => {
            if (sql.includes("insert into orders")) {
              orderInsertSeen = true;
              capturedOrderId = String(params?.[1]);
            }
            if (sql.includes("insert into order_items")) {
              itemInserts += 1;
              if (itemInserts === 2) {
                throw new Error("simulated item insert failure");
              }
            }
            return rawQuery(sql, params);
          },
        } as unknown as TenantTx;

        return createOrder(faultTx, ORG_A, {
          customer_id: "cust-s4-a1",
          items: [
            { product_id: "prod-s4-1", quantity: 1 },
            { product_id: "prod-s4-2", quantity: 1 },
          ],
        });
      })
    ).rejects.toThrow(/simulated item insert failure/);

    expect(orderInsertSeen).toBe(true);
    expect(itemInserts).toBe(2);
    expect(capturedOrderId).toEqual(expect.any(String));
    const failedOrderId = capturedOrderId as unknown as string;

    // The order header and the first item were written before the second item
    // failed; the transaction rollback must remove both.
    const check = await withTenant(ORG_A, (tx) =>
      tx.query(
        `select
           (select count(*)::int from orders
             where org_id = $1 and order_id = $2) as orders,
           (select count(*)::int from order_items
             where org_id = $1 and order_id = $2) as items`,
        [ORG_A, failedOrderId]
      )
    );
    expect(Number(check.rows[0]?.orders)).toBe(0);
    expect(Number(check.rows[0]?.items)).toBe(0);
    expect(await countOrders(ORG_A)).toBe(before);
  });

  it.skipIf(!hasTestDb)("keeps another company's customer and product data unreachable", async () => {
    const beforeB = await countOrders(ORG_B);

    await expect(
      withTenant(ORG_B, (tx) =>
        createOrder(tx, ORG_B, {
          customer_id: "cust-s4-a1",
          items: [{ product_id: "prod-s4-b1", quantity: 1 }],
        })
      )
    ).rejects.toThrow(/Customer 'cust-s4-a1' was not found for your company\./);

    await expect(
      withTenant(ORG_B, (tx) =>
        createOrder(tx, ORG_B, {
          customer_id: "cust-s4-b1",
          items: [{ product_id: "prod-s4-1", quantity: 1 }],
        })
      )
    ).rejects.toThrow(/Unknown product_id for your company: 'prod-s4-1'\./);

    expect(await countOrders(ORG_B)).toBe(beforeB);
  });

  it.skipIf(!hasTestDb)("stores the draft id on the order, finds it by draft id, and enforces one order per draft", async () => {
    const draftId = `draft-s4-${crypto.randomUUID()}`;
    const created = await withTenant(ORG_A, (tx) =>
      createOrder(
        tx,
        ORG_A,
        {
          customer_id: "cust-s4-a1",
          items: [{ product_id: "prod-s4-1", quantity: 2 }],
        },
        { draftId }
      )
    );

    const found = await withTenant(ORG_A, (tx) =>
      findOrderByDraftId(tx, ORG_A, draftId)
    );
    expect(found).toMatchObject({
      order_id: created.order_id,
      order_date: created.order_date,
      status: "pending",
      customer_id: "cust-s4-a1",
      customer_name: "Dana Create",
      total_cents: 3600,
    });
    expect(found?.items).toEqual([
      {
        product_id: "prod-s4-1",
        product_name: "Stapler",
        quantity: 2,
        unit_price_cents: 1800,
        line_total_cents: 3600,
      },
    ]);

    // The unique index on (org_id, draft_id) catches a racing duplicate, and
    // createOrder turns it into DraftOrderExistsError so submit_draft can
    // return the existing order instead of creating a second one.
    await expect(
      withTenant(ORG_A, (tx) =>
        createOrder(
          tx,
          ORG_A,
          {
            customer_id: "cust-s4-a1",
            items: [{ product_id: "prod-s4-1", quantity: 2 }],
          },
          { draftId }
        )
      )
    ).rejects.toBeInstanceOf(DraftOrderExistsError);

    const countRes = await withTenant(ORG_A, (tx) =>
      tx.query(
        "select count(*)::int as count from orders where org_id = $1 and draft_id = $2",
        [ORG_A, draftId]
      )
    );
    expect(Number(countRes.rows[0]?.count)).toBe(1);

    // Another company cannot look the order up by the draft id.
    const foreign = await withTenant(ORG_B, (tx) =>
      findOrderByDraftId(tx, ORG_B, draftId)
    );
    expect(foreign).toBeNull();

    // Orders without a draft id keep NULL, and multiple NULLs are allowed.
    const plain = await withTenant(ORG_A, (tx) =>
      createOrder(tx, ORG_A, {
        customer_id: "cust-s4-a1",
        items: [{ product_id: "prod-s4-2", quantity: 1 }],
      })
    );
    const draftRes = await withTenant(ORG_A, (tx) =>
      tx.query(
        "select order_id, draft_id from orders where org_id = $1 and order_id = any($2::text[]) order by order_id",
        [ORG_A, [created.order_id, plain.order_id]]
      )
    );
    const byId = new Map(
      draftRes.rows.map((row: { order_id: string; draft_id: string | null }) => [
        String(row.order_id),
        row.draft_id,
      ])
    );
    expect(byId.get(created.order_id)).toBe(draftId);
    expect(byId.get(plain.order_id)).toBeNull();
  });
});
