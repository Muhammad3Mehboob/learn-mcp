import { beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { createTenantDb, type TenantDb, type TenantTx } from "../src/tenant";
import { createOrder } from "../src/sales";
import { emitOrderCreatedEvents, listRecentEvents, type OutboxEventRecord } from "../src/event-outbox";
const hasTestDb = Boolean(process.env.TEST_DATABASE_URL && process.env.TEST_CONNECTOR_DATABASE_URL);


const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const TEST_CONNECTOR_DATABASE_URL = process.env.TEST_CONNECTOR_DATABASE_URL;



let ownerPool: Pool;
let tenantDb: TenantDb;

const ORG = "org-evt-a";
const OTHER = "org-evt-b";

beforeAll(async () => {
  if (!hasTestDb) return;
  ownerPool = new Pool({ connectionString: TEST_DATABASE_URL, idleTimeoutMillis: 0 });
  const connectorPool = new Pool({ connectionString: TEST_CONNECTOR_DATABASE_URL, idleTimeoutMillis: 0 });
  tenantDb = createTenantDb(connectorPool);
  ownerPool.on("error", () => {});
  connectorPool.on("error", () => {});

  // Clean tenant rows (owner) for deterministic tests.
  await ownerPool.query(`delete from event_deliveries where org_id in ($1,$2)`, [ORG, OTHER]);
  await ownerPool.query(`delete from event_outbox where org_id in ($1,$2)`, [ORG, OTHER]);
  await ownerPool.query(`delete from company_event_thresholds where org_id in ($1,$2)`, [ORG, OTHER]);
  await ownerPool.query(`delete from company_event_counters where org_id in ($1,$2)`, [ORG, OTHER]);
  await ownerPool.query(`delete from order_items where org_id in ($1,$2)`, [ORG, OTHER]);
  await ownerPool.query(`delete from orders where org_id in ($1,$2)`, [ORG, OTHER]);
  await ownerPool.query(`delete from products where org_id in ($1,$2)`, [ORG, OTHER]);
  await ownerPool.query(`delete from customers where org_id in ($1,$2)`, [ORG, OTHER]);
  await ownerPool.query(`delete from categories where org_id in ($1,$2)`, [ORG, OTHER]);
  await ownerPool.query(`delete from company_settings where org_id in ($1,$2)`, [ORG, OTHER]);

  await ownerPool.query(
    `insert into categories (org_id, category_id, name) values ($1,'cat-e1','Office'), ($2,'cat-e2','Office')`,
    [ORG, OTHER]
  );
  await ownerPool.query(
    `insert into customers (org_id, customer_id, name, email, city) values
     ($1,'cust-e1','Acme Buyer','acme@example.com','Seattle'),
     ($2,'cust-e2','Other Buyer','other@example.com','Denver')`,
    [ORG, OTHER]
  );
  await ownerPool.query(
    `insert into products (org_id, product_id, category_id, name, sku, price_cents) values
     ($1,'prod-e1','cat-e1','Widget','SKU-E1',5000),
     ($2,'prod-e2','cat-e2','Other Widget','SKU-E2',1000)`,
    [ORG, OTHER]
  );
  // Threshold 8000 cents so first 5000 order does not cross, second does.
  await ownerPool.query(
    `insert into company_settings (org_id, currency, fiscal_year_start_month, sales_threshold_cents)
     values ($1,'USD',1,8000)`,
    [ORG]
  );
});

function withTenant<T>(orgId: string, fn: (tx: TenantTx) => Promise<T>): Promise<T> {
  return tenantDb.forTenant({ orgId }, fn);
}

describe.skipIf(!hasTestDb)("transactional outbox events", () => {
  it.skipIf(!hasTestDb)("writes order.created to outbox in the same transaction as create_order", async () => {
    const outbox: OutboxEventRecord[] = [];
    const envelope = { orgId: ORG, userId: "user-1", requestId: "req-1" };
    const order = await withTenant(ORG, async (tx) => {
      const created = await createOrder(tx, ORG, {
        customer_id: "cust-e1",
        items: [{ product_id: "prod-e1", quantity: 1 }],
      });
      await emitOrderCreatedEvents(tx, { orgId: ORG, userId: "user-1", role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" }, envelope, {
        order_id: created.order_id,
        order_date: created.order_date,
        customer_name: created.customer_name,
        total_cents: created.total_cents,
        item_count: created.items.length,
      }, outbox);
      return created;
    });

    expect(outbox.some((e) => e.eventName === "order.created" && e.eventId === `order.created:${order.order_id}`)).toBe(true);

    const rows = await ownerPool.query(
      `select event_name, payload from event_outbox where org_id=$1 and event_id=$2`,
      [ORG, `order.created:${order.order_id}`]
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].event_name).toBe("order.created");
    expect(rows.rows[0].payload.orderId).toBe(order.order_id);
    expect(rows.rows[0].payload.totalCents).toBe(5000);
    expect(rows.rows[0].payload.currency).toBe("USD");
  });

  it.skipIf(!hasTestDb)("emits sales.threshold_reached once when monthly sales cross the threshold", async () => {
    const outbox: OutboxEventRecord[] = [];
    const envelope = { orgId: ORG, userId: "user-1", requestId: "req-2" };
    const order = await withTenant(ORG, async (tx) => {
      const created = await createOrder(tx, ORG, {
        customer_id: "cust-e1",
        items: [{ product_id: "prod-e1", quantity: 1 }],
      });
      await emitOrderCreatedEvents(tx, { orgId: ORG, userId: "user-1", role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" }, envelope, {
        order_id: created.order_id,
        order_date: created.order_date,
        customer_name: created.customer_name,
        total_cents: created.total_cents,
        item_count: created.items.length,
      }, outbox);
      return created;
    });

    expect(outbox.some((e) => e.eventName === "sales.threshold_reached")).toBe(true);
    const month = order.order_date.slice(0, 7);
    const thresholdRows = await ownerPool.query(
      `select * from company_event_thresholds where org_id=$1 and event_name='sales.threshold_reached' and period_key=$2`,
      [ORG, month]
    );
    expect(thresholdRows.rows).toHaveLength(1);
    expect(Number(thresholdRows.rows[0].threshold_cents)).toBe(8000);

    // A third order should NOT emit another threshold_reached for same month.
    const outbox2: OutboxEventRecord[] = [];
    await withTenant(ORG, async (tx) => {
      const created = await createOrder(tx, ORG, {
        customer_id: "cust-e1",
        items: [{ product_id: "prod-e1", quantity: 1 }],
      });
      await emitOrderCreatedEvents(tx, { orgId: ORG, userId: "user-1", role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" }, { orgId: ORG, userId: "user-1", requestId: "req-3" }, {
        order_id: created.order_id,
        order_date: created.order_date,
        customer_name: created.customer_name,
        total_cents: created.total_cents,
        item_count: created.items.length,
      }, outbox2);
      return created;
    });
    expect(outbox2.some((e) => e.eventName === "sales.threshold_reached")).toBe(false);
  });

  it.skipIf(!hasTestDb)("does not write outbox row when the transaction rolls back", async () => {
    const envelope = { orgId: ORG, userId: "user-1", requestId: "req-rollback" };
    const doomedOrderId = "order-doomed-" + crypto.randomUUID();
    await expect(
      withTenant(ORG, async (tx) => {
        // Insert an outbox row directly inside tx, then throw.
        await tx.query(
          `insert into company_event_counters(org_id,next_sequence) values ($1,2) on conflict (org_id) do update set next_sequence=company_event_counters.next_sequence+1 returning next_sequence-1 as seq`,
          [ORG]
        );
        await tx.query(
          `insert into event_outbox (org_id,event_id,event_name,sequence,payload,tenant_envelope,status)
           values ($1,$2,'order.created',999,'{"x":1}'::jsonb,$3::jsonb,'pending')`,
          [ORG, `order.created:${doomedOrderId}`, JSON.stringify(envelope)]
        );
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");

    const rows = await ownerPool.query(
      `select 1 from event_outbox where org_id=$1 and event_id=$2`,
      [ORG, `order.created:${doomedOrderId}`]
    );
    expect(rows.rows).toHaveLength(0);
  });

  it.skipIf(!hasTestDb)("keeps outbox rows scoped by org_id (no cross-tenant read)", async () => {
    // ORG has outbox rows, OTHER does not see them through RLS.
    const otherRows = await withTenant(OTHER, (tx) =>
      tx.query(`select event_id from event_outbox where org_id=$1`, [ORG])
    );
    expect(otherRows.rows).toHaveLength(0);
  });
});
  it.skipIf(!hasTestDb)("ignores a duplicate order.created delivery/emission (same event_id)", async () => {
    // Create a fresh order, then emit twice for the same order in separate transactions.
    const envelope = { orgId: ORG, userId: "user-1", requestId: "req-dup" };
    const order = await withTenant(ORG, async (tx) => {
      return createOrder(tx, ORG, {
        customer_id: "cust-e1",
        items: [{ product_id: "prod-e1", quantity: 1 }],
      });
    });

    const out1: OutboxEventRecord[] = [];
    await withTenant(ORG, async (tx) => {
      await emitOrderCreatedEvents(
        tx,
        { orgId: ORG, userId: "user-1", role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" },
        envelope,
        {
          order_id: order.order_id,
          order_date: order.order_date,
          customer_name: order.customer_name,
          total_cents: order.total_cents,
          item_count: order.items.length,
        },
        out1
      );
    });
    const out2: OutboxEventRecord[] = [];
    await withTenant(ORG, async (tx) => {
      await emitOrderCreatedEvents(
        tx,
        { orgId: ORG, userId: "user-1", role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" },
        { ...envelope, requestId: "req-dup-2" },
        {
          order_id: order.order_id,
          order_date: order.order_date,
          customer_name: order.customer_name,
          total_cents: order.total_cents,
          item_count: order.items.length,
        },
        out2
      );
    });

    expect(out1.filter((e) => e.eventId === `order.created:${order.order_id}`)).toHaveLength(1);
    expect(out2.filter((e) => e.eventId === `order.created:${order.order_id}`)).toHaveLength(0);

    const rows = await ownerPool.query(
      `select event_id from event_outbox where org_id=$1 and event_id=$2`,
      [ORG, `order.created:${order.order_id}`]
    );
    expect(rows.rows).toHaveLength(1);
  });

  it.skipIf(!hasTestDb)("one company never receives another company's events (listRecentEvents scoped by tenant)", async () => {
    // ORG has events; OTHER has none. Listing as OTHER must not return ORG events.
    const otherEvents = await listRecentEvents(
      tenantDb,
      { orgId: OTHER, userId: "user-x", role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" },
      50
    );
    expect(otherEvents.some((e) => e.event_id.startsWith(`sales.threshold_reached:${ORG}:`))).toBe(false);
    // And specifically none of ORG's event IDs appear for OTHER.
    const orgEvents = await listRecentEvents(
      tenantDb,
      { orgId: ORG, userId: "user-1", role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" },
      50
    );
    expect(orgEvents.length).toBeGreaterThan(0);
    const orgIds = new Set(orgEvents.map((e) => e.event_id));
    expect(otherEvents.some((e) => orgIds.has(e.event_id))).toBe(false);
  });
