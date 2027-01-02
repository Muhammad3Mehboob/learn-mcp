import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { Pool } from "pg";
import {
  createTenantDb,
  type TenantContext,
  type TenantDb,
  type TenantTx,
} from "../src/tenant";
import {
  bulkImportOrders,
  getImportStatus,
  handleImportQueueBatchWithDeps,
  parseImportCsv,
  ORDER_IMPORTS_QUEUE,
  type ImportQueueBatch,
  type ImportQueueProducer,
  type ImportWorkerDeps,
} from "../src/imports";
import { SafeToolError } from "../src/safety";
const hasTestDb = Boolean(process.env.TEST_DATABASE_URL && process.env.TEST_CONNECTOR_DATABASE_URL);


// Step 16 import tests: CSV parsing limits, the producer (bulk_import_orders)
// and the queue consumers. Uses the connector role on step-16-test only.

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

const TEST_CONNECTOR_DATABASE_URL = process.env.TEST_CONNECTOR_DATABASE_URL;


let ownerPool: Pool;
let connectorPool: Pool;
let tenantDb: TenantDb;

const ORG_A = "org-imp-a";
const ORG_B = "org-imp-b";
const USER_A = "user-imp-a";
const USER_B = "user-imp-b";

const ADMIN: TenantContext = {
  orgId: ORG_A,
  userId: USER_A,
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};
const MEMBER: TenantContext = { ...ADMIN, role: "member" };

const fakeD1Holder: {
  members: Record<string, string>;
  tenants: Record<string, { tier: string; database_binding: string }>;
} = {
  members: {},
  tenants: {},
};

function createFakeD1(
  holder: typeof fakeD1Holder
): D1Database {
  return {
    prepare(sql: string) {
      return {
        bind: (...params: unknown[]) => ({
          first: async () => {
            if (/from\s+member/i.test(sql)) {
              const [userId, orgId] = params as [string, string];
              const role = holder.members[`${orgId}:${userId}`];
              return role ? { role } : null;
            }
            if (/from\s+tenants/i.test(sql)) {
              const orgId = params[0] as string;
              return holder.tenants[orgId] ?? null;
            }
            return null;
          },
        }),
      };
    },
  } as unknown as D1Database;
}

const fakeD1 = createFakeD1(fakeD1Holder);

async function seedOrg(orgId: string) {
  // Seed as the owner: the connector role may only read catalogs and write imports/orders.
  await ownerPool.query(
    `insert into categories (org_id, category_id, name)
     values ($1, 'cat-imp', 'Office')`,
    [orgId]
  );
  await ownerPool.query(
    `insert into customers (org_id, customer_id, name, email, city)
     values
     ($1, 'cust-imp-1', 'Cust One', 'c1@example.com', 'X'),
     ($1, 'cust-imp-2', 'Cust Two', 'c2@example.com', 'X')`,
    [orgId]
  );
  await ownerPool.query(
    `insert into products (org_id, product_id, category_id, name, sku, price_cents)
     values
     ($1, 'prod-imp-1', 'cat-imp', 'P1', 'S1', 1000),
     ($1, 'prod-imp-2', 'cat-imp', 'P2', 'S2', 2000)`,
    [orgId]
  );
}

async function withTenant<T>(
  orgId: string,
  fn: (tx: TenantTx) => Promise<T>
): Promise<T> {
  return tenantDb.forTenant({ orgId }, fn);
}

async function countOrders(orgId: string): Promise<number> {
  const res = await withTenant(orgId, (tx) =>
    tx.query(
      `select count(*)::int as count from orders where org_id = $1`,
      [orgId]
    )
  );
  return Number(res.rows[0]?.count);
}

async function countOrderItems(orgId: string, importId?: string): Promise<number> {
  if (importId) {
    const res = await withTenant(orgId, (tx) =>
      tx.query(
        `select count(*)::int as count from order_items
         where org_id = $1 and order_id in
           (select order_id from orders where org_id = $1 and import_id = $2)`,
        [orgId, importId]
      )
    );
    return Number(res.rows[0]?.count);
  }
  const res = await withTenant(orgId, (tx) =>
    tx.query(
      `select count(*)::int as count from order_items where org_id = $1`,
      [orgId]
    )
  );
  return Number(res.rows[0]?.count);
}

function csv(rows: string[][]): string {
  return [
    "order_ref,order_date,customer_id,product_id,quantity",
    ...rows.map((row) => row.join(",")),
  ].join("\n");
}

interface FakeQueue {
  sent: unknown[];
  queue: ImportQueueProducer;
}

function createFakeQueue(): FakeQueue {
  const sent: unknown[] = [];
  const queue: ImportQueueProducer = {
    async sendBatch(messages) {
      for (const message of messages) {
        sent.push(message.body);
      }
    },
  };
  return { sent, queue };
}

function createFailingQueue() {
  return {
    queue: {
      sendBatch: async () => {
        throw new Error("queue down");
      },
    },
  };
}

function batchNumberOf(message: unknown): number | null {
  if (!message || typeof message !== "object") return null;
  const record = message as Record<string, unknown>;
  return typeof record.batchNumber === "number" ? record.batchNumber : null;
}

function makeBatch(bodies: unknown[], queueName: string): ImportQueueBatch {
  return {
    queue: queueName,
    messages: bodies.map((body, index) => ({
      id: `msg-${index}`,
      body,
      attempts: 0,
      ack() {},
      retry() {},
    })),
  };
}

function makeDeps(): ImportWorkerDeps {
  return {
    db: fakeD1,
    openTenantDb: async () => ({
      tenantDb,
      close: async () => {},
    }),
  };
}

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

  // The background consumer re-checks the envelope's user against D1's
  // member and tenants tables (auth data lives in D1, not in Neon).
  fakeD1Holder.members[`${ORG_A}:${USER_A}`] = "admin";
  fakeD1Holder.tenants[ORG_A] = { tier: "shared", database_binding: "HYPERDRIVE" };

  // The test branch is shared across runs, so clear any fixtures a previous
  // run left behind before seeding these two companies again.
  await ownerPool.query(`delete from import_rows where org_id in ($1, $2)`, [ORG_A, ORG_B]);
  await ownerPool.query(`delete from import_batches where org_id in ($1, $2)`, [ORG_A, ORG_B]);
  await ownerPool.query(`delete from imports where org_id in ($1, $2)`, [ORG_A, ORG_B]);
  await ownerPool.query(`delete from order_items where org_id in ($1, $2)`, [ORG_A, ORG_B]);
  await ownerPool.query(`delete from orders where org_id in ($1, $2)`, [ORG_A, ORG_B]);
  await ownerPool.query(`delete from products where org_id in ($1, $2)`, [ORG_A, ORG_B]);
  await ownerPool.query(`delete from customers where org_id in ($1, $2)`, [ORG_A, ORG_B]);
  await ownerPool.query(`delete from categories where org_id in ($1, $2)`, [ORG_A, ORG_B]);

  await seedOrg(ORG_A);
  await seedOrg(ORG_B);
});

beforeEach(() => {
  fakeD1Holder.members[`${ORG_A}:${USER_A}`] = "admin";
  fakeD1Holder.tenants[ORG_A] = { tier: "shared", database_binding: "HYPERDRIVE" };
});

describe.skipIf(!hasTestDb)("parseImportCsv", () => {
  it.skipIf(!hasTestDb)("requires the exact header", () => {
    expect(() => parseImportCsv("a,b\n1,2")).toThrow(SafeToolError);
  });

  it.skipIf(!hasTestDb)("keeps a row-level CSV problem on that row only", () => {
    const rows = parseImportCsv(
      csv([["A1", "2026-01-05", "cust-imp-1"], ["A2", "2026-01-05", "cust-imp-1", "prod-imp-1", "1"]])
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]?.parseError).toContain("expected 5 columns, got 3");
    expect(rows[0]?.rowNumber).toBe(2);
    expect(rows[1]?.parseError).toBeUndefined();
  });

  it.skipIf(!hasTestDb)("enforces the row and size limits", () => {
    const tooMany = csv(
      Array.from({ length: 2001 }, (_, i) => [
        `R${i}`,
        "2026-01-05",
        "cust-imp-1",
        "prod-imp-1",
        "1",
      ])
    );
    expect(() => parseImportCsv(tooMany)).toThrow(SafeToolError);

    expect(() => parseImportCsv("x".repeat(256 * 1024 + 1))).toThrow(SafeToolError);
  });
});

describe.skipIf(!hasTestDb)("bulk import with queue", () => {
  it.skipIf(!hasTestDb)("a member cannot start an import", async () => {
    const { queue } = createFakeQueue();
    await expect(
      bulkImportOrders(
        tenantDb,
        MEMBER,
        csv([["A1", "2026-01-05", "cust-imp-1", "prod-imp-1", "1"]]),
        queue
      )
    ).rejects.toBeInstanceOf(SafeToolError);
  });

  it.skipIf(!hasTestDb)("the happy path: CSV rows become batched messages, then orders, items and done rows", async () => {
    const ordersBefore = await countOrders(ORG_A);
    const { sent, queue } = createFakeQueue();
    const result = await bulkImportOrders(
      tenantDb,
      ADMIN,
      csv([
        ["A1", "2026-01-05", "cust-imp-1", "prod-imp-1", "2"],
        ["A2", "2026-01-06", "cust-imp-1", "prod-imp-2", "1"],
      ]),
      queue
    );
    expect(result).toMatchObject({
      total_rows: 2,
      message_count: 1,
      status: "queued",
    });

    await handleImportQueueBatchWithDeps(makeBatch(sent, ORDER_IMPORTS_QUEUE), makeDeps());

    const status = await getImportStatus(tenantDb, ADMIN, result.import_id);
    expect(status.status).toBe("completed");
    expect(status.rows_done).toBe(2);
    expect(status.rows_failed).toBe(0);
    expect(status.rows_pending).toBe(0);
    expect(status.finished).toBe(true);

    const orders = await withTenant(ORG_A, (tx) =>
      tx.query(
        `select order_id, import_id, import_row from orders
         where org_id = $1 and import_id = $2
         order by import_row`,
        [ORG_A, result.import_id]
      )
    );
    expect(orders.rows).toHaveLength(2);
    for (const row of orders.rows) {
      expect(String(row.order_id)).toContain(`order-imp-${result.import_id}-`);
    }
    expect(await countOrders(ORG_A)).toBe(ordersBefore + 2);

    expect(await countOrderItems(ORG_A, result.import_id)).toBe(2);
  });

  it.skipIf(!hasTestDb)("one bad row does not reject the whole message", async () => {
    const ordersBefore = await countOrders(ORG_A);
    const { sent, queue } = createFakeQueue();
    const result = await bulkImportOrders(
      tenantDb,
      ADMIN,
      csv([
        ["B1", "2026-01-05", "cust-imp-1", "prod-imp-1", "1"],
        ["B2", "2026-01-05", "cust-imp-missing", "prod-imp-1", "1"],
        ["B3", "not-a-date", "cust-imp-1", "prod-imp-1", "1"],
        ["B4", "2026-01-05", "cust-imp-1", "prod-missing", "1"],
        ["B5", "2026-01-05", "cust-imp-1", "prod-imp-1", "abc"],
      ]),
      queue
    );

    await handleImportQueueBatchWithDeps(makeBatch(sent, ORDER_IMPORTS_QUEUE), makeDeps());

    const status = await getImportStatus(tenantDb, ADMIN, result.import_id);
    expect(status.status).toBe("completed_with_errors");
    expect(status.rows_done).toBe(1);
    expect(status.rows_failed).toBe(4);
    expect(status.rows_pending).toBe(0);
    expect(status.failures.map((failure) => failure.row_number)).toEqual([3, 4, 5, 6]);

    // Only the first row got an order.
    expect(await countOrders(ORG_A)).toBe(ordersBefore + 1);
  });

  it.skipIf(!hasTestDb)("a redelivered message does not create duplicate orders or change settled rows", async () => {
    const ordersBefore = await countOrders(ORG_A);
    const itemsBefore = await countOrderItems(ORG_A);
    const { sent, queue } = createFakeQueue();
    const result = await bulkImportOrders(
      tenantDb,
      ADMIN,
      csv([
        ["D1", "2026-01-05", "cust-imp-1", "prod-imp-1", "1"],
        ["D2", "2026-01-06", "cust-imp-1", "prod-imp-1", "2"],
      ]),
      queue
    );

    await handleImportQueueBatchWithDeps(makeBatch(sent, ORDER_IMPORTS_QUEUE), makeDeps());

    // Redeliver the same batch: at-least-once delivery.
    await handleImportQueueBatchWithDeps(makeBatch(sent, ORDER_IMPORTS_QUEUE), makeDeps());

    expect(await countOrders(ORG_A)).toBe(ordersBefore + 2);
    expect(await countOrderItems(ORG_A)).toBe(itemsBefore + 2);

    const status = await getImportStatus(tenantDb, ADMIN, result.import_id);
    expect(status.rows_done).toBe(2);
    expect(status.rows_failed).toBe(0);
  });

  it.skipIf(!hasTestDb)("a malformed message with a locator fails its pending rows", async () => {
    const ordersBefore = await countOrders(ORG_A);
    const { sent, queue } = createFakeQueue();
    const result = await bulkImportOrders(
      tenantDb,
      ADMIN,
      csv([["M1", "2026-01-05", "cust-imp-1", "prod-imp-1", "1"]]),
      queue
    );

    const message = sent[0] as Record<string, unknown>;
    message.rows = "not-a-list";
    await handleImportQueueBatchWithDeps(makeBatch([message], ORDER_IMPORTS_QUEUE), makeDeps());

    const status = await getImportStatus(tenantDb, ADMIN, result.import_id);
    expect(status.status).toBe("completed_with_errors");
    expect(status.rows_done).toBe(0);
    expect(status.rows_failed).toBe(1);
    expect(status.failures[0]?.reason).toContain("Message could not be read");

    // No order for the row of the malformed message.
    expect(await countOrders(ORG_A)).toBe(ordersBefore);
  });

  it.skipIf(!hasTestDb)("a failed queue send fails the import and its rows", async () => {
    const { queue } = createFailingQueue();
    await expect(
      bulkImportOrders(
        tenantDb,
        ADMIN,
        csv([["S1", "2026-01-05", "cust-imp-1", "prod-imp-1", "1"]]),
        queue
      )
    ).rejects.toBeInstanceOf(SafeToolError);

    const importIdRows = await withTenant(ORG_A, (tx) =>
      tx.query(`select import_id from imports where status = 'failed' limit 1`)
    );
    const importId = String(importIdRows.rows[0]?.import_id);
    const status = await getImportStatus(tenantDb, ADMIN, importId);
    expect(status.status).toBe("failed");
    expect(status.rows_failed).toBe(status.total_rows);
    expect(status.refusal_reason).toContain("Could not queue");
  });

  it.skipIf(!hasTestDb)("removing the user between two batches refuses the remaining batches", async () => {
    const rows: string[][] = [];
    for (let i = 1; i <= 120; i++) {
      rows.push([`R${i}`, "2026-01-05", "cust-imp-1", "prod-imp-1", "1"]);
    }
    const { sent, queue } = createFakeQueue();
    const result = await bulkImportOrders(tenantDb, ADMIN, csv(rows), queue);
    expect(result.message_count).toBe(3);

    // Process only the first batch while the user is still an admin.
    const firstOnly = makeBatch(
      sent.filter((message) => batchNumberOf(message) === 1),
      ORDER_IMPORTS_QUEUE
    );
    await handleImportQueueBatchWithDeps(firstOnly, makeDeps());

    // Remove the user: the remaining messages must be refused.
    delete fakeD1Holder.members[`${ORG_A}:${USER_A}`];

    await handleImportQueueBatchWithDeps(makeBatch(sent, ORDER_IMPORTS_QUEUE), makeDeps());

    const status = await getImportStatus(tenantDb, ADMIN, result.import_id);
    expect(status.status).toBe("refused");
    expect(status.rows_done).toBe(50);
    expect(status.rows_failed).toBe(70);
    expect(status.refusal_reason).toContain("Import refused");
  });

  it.skipIf(!hasTestDb)("demoting the admin between two batches refuses the remaining batches", async () => {
    const rows: string[][] = [];
    for (let i = 1; i <= 120; i++) {
      rows.push([`D${i}`, "2026-01-05", "cust-imp-1", "prod-imp-1", "1"]);
    }
    const { sent, queue } = createFakeQueue();
    const result = await bulkImportOrders(tenantDb, ADMIN, csv(rows), queue);
    expect(result.message_count).toBe(3);

    const firstOnly = makeBatch(
      sent.filter((message) => batchNumberOf(message) === 1),
      ORDER_IMPORTS_QUEUE
    );
    await handleImportQueueBatchWithDeps(firstOnly, makeDeps());

    // Demote the admin to member mid-run: remaining messages must be refused.
    fakeD1Holder.members[`${ORG_A}:${USER_A}`] = "member";

    await handleImportQueueBatchWithDeps(makeBatch(sent, ORDER_IMPORTS_QUEUE), makeDeps());

    const status = await getImportStatus(tenantDb, ADMIN, result.import_id);
    expect(status.status).toBe("refused");
    expect(status.rows_done).toBe(50);
    expect(status.rows_failed).toBe(70);
    expect(status.refusal_reason).toMatch(/no longer an admin|refused/i);

    // No rows from the refused batches were written as orders.
    const orderCount = await withTenant(ORG_A, (tx) =>
      tx.query(
        `select count(*)::int as count from orders where org_id = $1 and import_id = $2`,
        [ORG_A, result.import_id]
      )
    );
    expect(Number(orderCount.rows[0]?.count)).toBe(50);
  });

  it.skipIf(!hasTestDb)("a message for another company's import is ignored", async () => {
    fakeD1Holder.members[`${ORG_B}:${USER_B}`] = "admin";
    fakeD1Holder.tenants[ORG_B] = { tier: "shared", database_binding: "HYPERDRIVE" };

    const { sent, queue } = createFakeQueue();
    await bulkImportOrders(
      tenantDb,
      ADMIN,
      csv([["X1", "2026-01-05", "cust-imp-1", "prod-imp-1", "1"]]),
      queue
    );

    const message = sent[0] as Record<string, unknown>;
    message.orgId = ORG_B;
    message.userId = USER_B;
    await handleImportQueueBatchWithDeps(makeBatch([message], ORDER_IMPORTS_QUEUE), makeDeps());

    const bRows = await withTenant(ORG_B, (tx) =>
      tx.query(`select count(*)::int as count from import_rows where org_id = $1`, [ORG_B])
    );
    expect(Number(bRows.rows[0]?.count)).toBe(0);
  });
});
