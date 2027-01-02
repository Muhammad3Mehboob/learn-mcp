import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { Pool } from "pg";
import {
  createTenantDb,
  type TenantContext,
  type TenantDb,
} from "../src/tenant";
import { SafeToolError } from "../src/safety";
import {
  REPORT_APPROVAL_EVENT,
  REPORT_APPROVAL_TIMEOUT,
  approveReport,
  getReportStatus,
  safeWorkflowFailureReason,
  startSalesReport,
  type ReportWorkflow,
  type ReportWorkflowParams,
} from "../src/reports";
import {
  combineReportPages,
  computeReportPage,
  freezeReportOrders,
  runSalesReportWorkflow,
  type ReportWorkflowDeps,
  type ReportWorkflowStep,
} from "../src/report-workflow";
import { buildMcpHandler } from "../src/index";
import { createMemoryUserState } from "./helpers/memory-user-state";
const hasTestDb = Boolean(process.env.TEST_DATABASE_URL && process.env.TEST_CONNECTOR_DATABASE_URL);


// Step 16 report tests: the sales-report tools, the Workflow core (frozen
// worklist, idempotent page writes, retry-exhaustion failures, approval and
// authority refusals) and report-table tenant isolation. Uses the connector
// role on step-16-test only; setup/cleanup use the owner connection.

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

const TEST_CONNECTOR_DATABASE_URL = process.env.TEST_CONNECTOR_DATABASE_URL;


let ownerPool: Pool;
let connectorPool: Pool;
let tenantDb: TenantDb;

const ORG_A = "org-report-a";
const ORG_B = "org-report-b";
const ORG_C = "org-report-c";
const ORG_D = "org-report-d";

const USER_ADMIN = "user-report-admin";
const USER_MEMBER = "user-report-member";
const USER_APPROVER = "user-report-approver";
const USER_ADMIN_B = "user-report-admin-b";

const ADMIN_A: TenantContext = {
  orgId: ORG_A,
  userId: USER_ADMIN,
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};
const MEMBER_A: TenantContext = { ...ADMIN_A, userId: USER_MEMBER, role: "member" };
const ADMIN_B: TenantContext = {
  orgId: ORG_B,
  userId: USER_ADMIN_B,
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};
const ADMIN_C: TenantContext = { ...ADMIN_A, orgId: ORG_C };
const ADMIN_D: TenantContext = { ...ADMIN_A, orgId: ORG_D };

interface FakeD1State {
  members: Record<string, string>;
  tenants: Record<string, { tier: string; database_binding: string }>;
}

const d1State: FakeD1State = { members: {}, tenants: {} };

function createFakeD1(state: FakeD1State): D1Database {
  return {
    prepare(sql: string) {
      return {
        bind: (...params: unknown[]) => ({
          first: async () => {
            if (/from\s+member/i.test(sql)) {
              const [userId, orgId] = params as [string, string];
              const role = state.members[`${orgId}:${userId}`];
              return role ? { role } : null;
            }
            if (/from\s+tenants/i.test(sql)) {
              const orgId = params[0] as string;
              return state.tenants[orgId] ?? null;
            }
            return null;
          },
        }),
      };
    },
  } as unknown as D1Database;
}

const fakeD1 = createFakeD1(d1State);

function resetD1() {
  d1State.members = {
    [`${ORG_A}:${USER_ADMIN}`]: "admin",
    [`${ORG_A}:${USER_APPROVER}`]: "admin",
    [`${ORG_A}:${USER_MEMBER}`]: "member",
    [`${ORG_B}:${USER_ADMIN_B}`]: "admin",
    [`${ORG_C}:${USER_ADMIN}`]: "admin",
    [`${ORG_C}:${USER_APPROVER}`]: "admin",
    [`${ORG_C}:${USER_MEMBER}`]: "member",
    [`${ORG_D}:${USER_ADMIN}`]: "admin",
  };
  const shared = { tier: "shared", database_binding: "HYPERDRIVE" };
  d1State.tenants = {
    [ORG_A]: shared,
    [ORG_B]: shared,
    [ORG_C]: shared,
    [ORG_D]: shared,
  };
}

async function cleanOrg(orgId: string): Promise<void> {
  await ownerPool.query(`delete from report_pages where org_id = $1`, [orgId]);
  await ownerPool.query(`delete from report_run_orders where org_id = $1`, [orgId]);
  await ownerPool.query(`delete from reports where org_id = $1`, [orgId]);
  await ownerPool.query(`delete from order_items where org_id = $1`, [orgId]);
  await ownerPool.query(`delete from orders where org_id = $1`, [orgId]);
  await ownerPool.query(`delete from products where org_id = $1`, [orgId]);
  await ownerPool.query(`delete from customers where org_id = $1`, [orgId]);
  await ownerPool.query(`delete from categories where org_id = $1`, [orgId]);
}

async function seedOrgSales(
  orgId: string,
  orderCount: number,
  year = 2026,
  withOldOrder = false
): Promise<void> {
  await ownerPool.query(
    `insert into categories (org_id, category_id, name)
     values ($1, 'cat-rpt', 'Report Category')`,
    [orgId]
  );
  await ownerPool.query(
    `insert into customers (org_id, customer_id, name, email, city) values
     ($1, 'cust-1', 'Report Customer One', 'report-c1@example.test', 'City A'),
     ($1, 'cust-2', 'Report Customer Two', 'report-c2@example.test', 'City B')`,
    [orgId]
  );
  await ownerPool.query(
    `insert into products (org_id, product_id, category_id, name, sku, price_cents) values
     ($1, 'prod-1', 'cat-rpt', 'Report Product One', 'SKU-RPT-1', 1000),
     ($1, 'prod-2', 'cat-rpt', 'Report Product Two', 'SKU-RPT-2', 2500)`,
    [orgId]
  );

  if (orderCount > 0) {
    await ownerPool.query(
      `insert into orders (org_id, order_id, order_date, status, customer_id)
       select $1,
              'order-rpt-' || lpad(i::text, 3, '0'),
              make_date($3::int, ((i - 1) % 12) + 1, 15),
              'paid',
              case when i % 2 = 1 then 'cust-1' else 'cust-2' end
       from generate_series(1, $2::int) as i`,
      [orgId, orderCount, year]
    );
    await ownerPool.query(
      `insert into order_items (org_id, order_id, product_id, quantity, unit_price_cents)
       select $1,
              'order-rpt-' || lpad(i::text, 3, '0'),
              case when i % 2 = 1 then 'prod-1' else 'prod-2' end,
              1 + (i % 3),
              case when i % 2 = 1 then 1000 else 2500 end
       from generate_series(1, $2::int) as i`,
      [orgId, orderCount]
    );
  }

  if (withOldOrder) {
    await ownerPool.query(
      `insert into orders (org_id, order_id, order_date, status, customer_id)
       values ($1, 'order-rpt-old', date '2025-06-01', 'paid', 'cust-1')`,
      [orgId]
    );
    await ownerPool.query(
      `insert into order_items (org_id, order_id, product_id, quantity, unit_price_cents)
       values ($1, 'order-rpt-old', 'prod-1', 9, 100)`,
      [orgId]
    );
  }
}

interface ExpectedTotals {
  total_cents: number;
  order_count: number;
  months: Array<{ month: string; total_cents: number; order_count: number }>;
  products: Array<{ product_id: string; revenue_cents: number; units: number }>;
  customers: Array<{ customer_id: string; revenue_cents: number; order_count: number }>;
}

function computeExpected(orderCount: number, year = 2026): ExpectedTotals {
  const months = Array.from({ length: 12 }, (_, index) => ({
    month: `${year}-${String(index + 1).padStart(2, "0")}`,
    total_cents: 0,
    order_count: 0,
  }));
  const products: Record<string, { product_id: string; revenue_cents: number; units: number }> = {
    "prod-1": { product_id: "prod-1", revenue_cents: 0, units: 0 },
    "prod-2": { product_id: "prod-2", revenue_cents: 0, units: 0 },
  };
  const customers: Record<
    string,
    { customer_id: string; revenue_cents: number; order_count: number }
  > = {
    "cust-1": { customer_id: "cust-1", revenue_cents: 0, order_count: 0 },
    "cust-2": { customer_id: "cust-2", revenue_cents: 0, order_count: 0 },
  };
  let total = 0;
  for (let i = 1; i <= orderCount; i++) {
    const quantity = 1 + (i % 3);
    const unitPrice = i % 2 === 1 ? 1000 : 2500;
    const revenue = quantity * unitPrice;
    total += revenue;
    const productId = i % 2 === 1 ? "prod-1" : "prod-2";
    products[productId]!.revenue_cents += revenue;
    products[productId]!.units += quantity;
    const customerId = i % 2 === 1 ? "cust-1" : "cust-2";
    customers[customerId]!.revenue_cents += revenue;
    customers[customerId]!.order_count += 1;
    const month = months[(i - 1) % 12]!;
    month.total_cents += revenue;
    month.order_count += 1;
  }
  return {
    total_cents: total,
    order_count: orderCount,
    months,
    products: Object.values(products).sort(
      (a, b) => b.revenue_cents - a.revenue_cents || a.product_id.localeCompare(b.product_id)
    ),
    customers: Object.values(customers).sort(
      (a, b) => b.revenue_cents - a.revenue_cents || a.customer_id.localeCompare(b.customer_id)
    ),
  };
}

interface FakeWorkflowInstance {
  status: string;
  error?: string;
  events: Array<{ type: string; payload: unknown }>;
  failSendEvent?: boolean;
}

function createFakeWorkflow() {
  const calls: Array<{ id?: string; params?: ReportWorkflowParams }> = [];
  const instances = new Map<string, FakeWorkflowInstance>();
  let nextCreateError: Error | null = null;

  const workflow: ReportWorkflow = {
    async create(options) {
      calls.push({ id: options?.id, params: options?.params });
      if (nextCreateError) {
        const error = nextCreateError;
        nextCreateError = null;
        throw error;
      }
      const id = options?.id ?? `run-fake-${calls.length}`;
      instances.set(id, { status: "queued", events: [] });
      return { id };
    },
    async get(id) {
      const state = instances.get(id);
      return {
        async status() {
          if (!state) return { status: "unknown" };
          return state.error
            ? { status: state.status, error: { name: "Error", message: state.error } }
            : { status: state.status };
        },
        async sendEvent(event) {
          if (!state) throw new Error("instance not found");
          if (state.failSendEvent) throw new Error("send failed");
          state.events.push({ type: event.type, payload: event.payload });
        },
        async terminate() {
          // Termination is cooperative in the fake; the row stays the
          // source of truth.
        },
      };
    },
  };

  return {
    workflow,
    calls,
    instances,
    failNextCreate() {
      nextCreateError = new Error("workflow service unavailable");
    },
    setStatus(id: string, status: string, error?: string) {
      const state = instances.get(id);
      if (!state) throw new Error("fake instance missing");
      state.status = status;
      if (error !== undefined) state.error = error;
    },
    setSendEventFailure(id: string) {
      const state = instances.get(id);
      if (!state) throw new Error("fake instance missing");
      state.failSendEvent = true;
    },
  };
}

async function beginRun(
  ctx: TenantContext,
  year: number
): Promise<{ runId: string; params: ReportWorkflowParams; fake: ReturnType<typeof createFakeWorkflow> }> {
  const fake = createFakeWorkflow();
  const result = await startSalesReport(tenantDb, ctx, fake.workflow, year);
  const call = fake.calls[fake.calls.length - 1];
  if (!call?.params) throw new Error("fake workflow did not receive params");
  return { runId: result.run_id, params: call.params, fake };
}

interface FakeStepOptions {
  failOn?: string;
  failError?: Error;
  afterDo?: (name: string, result: unknown) => Promise<void> | void;
  beforeWaitForEvent?: () => Promise<void> | void;
  waitError?: Error;
  eventPayload?: Record<string, unknown>;
}

function createFakeStep(options: FakeStepOptions = {}) {
  const steps: string[] = [];
  const step: ReportWorkflowStep = {
    async do<T>(name: string, callback: () => Promise<T>): Promise<T> {
      steps.push(name);
      if (options.failOn === name) {
        throw options.failError ?? new Error("step failed");
      }
      const result = await callback();
      if (options.afterDo) await options.afterDo(name, result);
      return result;
    },
    async waitForEvent<T>(name: string): Promise<{ payload: T }> {
      steps.push(`wait:${name}`);
      if (options.beforeWaitForEvent) await options.beforeWaitForEvent();
      if (options.waitError) throw options.waitError;
      return {
        payload: (options.eventPayload ?? {
          approvedBy: USER_APPROVER,
        }) as unknown as T,
      };
    },
  };
  return { step, steps };
}

function makeWorkflowDeps(): ReportWorkflowDeps {
  return {
    db: fakeD1,
    openTenantDb: async () => ({ tenantDb, close: async () => {} }),
  };
}

async function reportRow(orgId: string, runId: string): Promise<Record<string, unknown>> {
  const res = await ownerPool.query(
    `select * from reports where org_id = $1 and run_id = $2`,
    [orgId, runId]
  );
  const row = res.rows[0];
  if (!row) throw new Error(`report row missing for ${runId}`);
  return row as Record<string, unknown>;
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

  for (const orgId of [ORG_A, ORG_B, ORG_C, ORG_D]) {
    await cleanOrg(orgId);
  }
  await seedOrgSales(ORG_A, 105, 2026, true);
  await seedOrgSales(ORG_B, 1, 2026);
  await seedOrgSales(ORG_C, 3, 2026);
  await seedOrgSales(ORG_D, 101, 2026);
});

beforeEach(() => {
  if (!hasTestDb) return;
  resetD1();
});

describe.skipIf(!hasTestDb)("safeWorkflowFailureReason", () => {
  it.skipIf(!hasTestDb)("maps raw errors to fixed safe messages without echoing the raw text", () => {
    const timeout = safeWorkflowFailureReason(new Error("timed out waiting for database"));
    expect(timeout).toBe("The report step timed out before it could finish.");

    const refused = Object.assign(new Error("connect ECONNREFUSED secret-host.internal"), {
      code: "ECONNREFUSED",
    });
    expect(safeWorkflowFailureReason(refused)).toBe(
      "The report database was unavailable while this step ran."
    );

    const raw = new Error(
      "password authentication failed for user learn_mcp_connector at ep-secret.neon.tech"
    );
    const reason = safeWorkflowFailureReason(raw);
    expect(reason).toBe("The report could not be completed because of a server error.");
    expect(reason).not.toContain("password");
    expect(reason).not.toContain("learn_mcp_connector");
    expect(reason).not.toContain("secret");
  });
});

describe.skipIf(!hasTestDb)("start_sales_report", () => {
  it.skipIf(!hasTestDb)("creates a queued row, starts the Workflow with the tenant envelope and defaults to the UTC year", async () => {
    const fake = createFakeWorkflow();
    const before = new Date();
    const result = await startSalesReport(tenantDb, ADMIN_A, fake.workflow);
    const expectedYear = before.getUTCFullYear();

    expect(result.status).toBe("queued");
    expect(result.year).toBe(expectedYear);
    expect(result.run_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatchObject({
      id: result.run_id,
      params: {
        version: 1,
        orgId: ORG_A,
        userId: USER_ADMIN,
        runId: result.run_id,
        year: expectedYear,
      },
    });
    expect(fake.calls[0]?.params?.requestId).toBeTruthy();

    const row = await reportRow(ORG_A, result.run_id);
    expect(row.status).toBe("queued");
    expect(row.current_step).toBe("queued");
    expect(row.report_year).toBe(expectedYear);
    expect(row.created_by).toBe(USER_ADMIN);
  });

  it.skipIf(!hasTestDb)("marks the run failed safely when the Workflow cannot be started", async () => {
    const fake = createFakeWorkflow();
    fake.failNextCreate();

    await expect(
      startSalesReport(tenantDb, ADMIN_A, fake.workflow, 2026)
    ).rejects.toBeInstanceOf(SafeToolError);

    const attemptedId = fake.calls[fake.calls.length - 1]?.id;
    expect(attemptedId).toBeTruthy();
    const row = await reportRow(ORG_A, attemptedId!);
    expect(row.status).toBe("failed");
    expect(row.current_step).toBe("failed");
    expect(row.failed_step).toBe("start workflow");
    expect(String(row.reason)).not.toContain("workflow service unavailable");
    expect(String(row.reason)).toMatch(/could not be started/i);
  });
});

describe.skipIf(!hasTestDb)("get_report_status and approve_report", () => {
  it.skipIf(!hasTestDb)("hides another company's run and reports a crashed live run as a safe failure", async () => {
    const fake = createFakeWorkflow();
    const started = await startSalesReport(tenantDb, ADMIN_A, fake.workflow, 2026);

    const own = await getReportStatus(tenantDb, ADMIN_A, fake.workflow, started.run_id);
    expect(own.status).toBe("queued");
    expect(own.finished).toBe(false);

    await expect(
      getReportStatus(tenantDb, ADMIN_B, fake.workflow, started.run_id)
    ).rejects.toBeInstanceOf(SafeToolError);

    fake.setStatus(
      started.run_id,
      "errored",
      "password authentication failed for user learn_mcp_connector at ep-secret.neon.tech"
    );
    const crashed = await getReportStatus(tenantDb, ADMIN_A, fake.workflow, started.run_id);
    expect(crashed.status).toBe("failed");
    expect(crashed.finished).toBe(true);
    expect(crashed.failed_step).toBe("workflow");
    expect(crashed.reason).toBe(
      "The report workflow stopped unexpectedly. Start a new report."
    );
    expect(JSON.stringify(crashed)).not.toContain("learn_mcp_connector");
    expect(JSON.stringify(crashed)).not.toContain("ep-secret");
  });

  it.skipIf(!hasTestDb)("only lets an admin approve an own-company report that is awaiting approval", async () => {
    const fake = createFakeWorkflow();
    const started = await startSalesReport(tenantDb, ADMIN_A, fake.workflow, 2026);

    await expect(
      approveReport(tenantDb, MEMBER_A, fake.workflow, started.run_id)
    ).rejects.toBeInstanceOf(SafeToolError);
    await expect(
      approveReport(tenantDb, ADMIN_A, fake.workflow, started.run_id)
    ).rejects.toMatchObject({
      message: expect.stringMatching(/not ready for approval/i),
    });
    await expect(
      approveReport(tenantDb, ADMIN_B, fake.workflow, started.run_id)
    ).rejects.toMatchObject({
      message: expect.stringMatching(/not found/i),
    });

    await tenantDb.forTenant(ADMIN_A, (tx) =>
      tx.query(
        `update reports
         set status = 'awaiting_approval', current_step = 'wait for approval'
         where org_id = $1 and run_id = $2`,
        [ORG_A, started.run_id]
      )
    );

    const approved = await approveReport(tenantDb, ADMIN_A, fake.workflow, started.run_id);
    expect(approved).toEqual({ run_id: started.run_id, approval_sent: true });
    expect(fake.instances.get(started.run_id)?.events).toEqual([
      { type: REPORT_APPROVAL_EVENT, payload: { approvedBy: USER_ADMIN } },
    ]);

    fake.setSendEventFailure(started.run_id);
    await expect(
      approveReport(tenantDb, ADMIN_A, fake.workflow, started.run_id)
    ).rejects.toBeInstanceOf(SafeToolError);
  });
});

describe.skipIf(!hasTestDb)("generate_sales_report workflow core", () => {
  it.skipIf(!hasTestDb)("publishes a complete report with monthly, product and customer totals", async () => {
    const { runId, params, fake } = await beginRun(ADMIN_C, 2026);
    const { step, steps } = createFakeStep({
      eventPayload: { approvedBy: USER_APPROVER },
    });

    await runSalesReportWorkflow(params, step, makeWorkflowDeps());

    expect(steps).toEqual([
      "freeze order list",
      "read orders page 1",
      "combine page totals",
      "wait:wait for approval",
      "publish report",
    ]);

    const row = await reportRow(ORG_C, runId);
    expect(row.status).toBe("published");
    expect(row.approved_by).toBe(USER_APPROVER);
    expect(row.approved_at).toBeTruthy();
    expect(row.published_at).toBeTruthy();

    const status = await getReportStatus(tenantDb, ADMIN_C, fake.workflow, runId);
    expect(status.status).toBe("published");
    expect(status.finished).toBe(true);
    expect(status.order_count).toBe(3);
    expect(status.pages_total).toBe(1);
    expect(status.pages_done).toBe(1);
    expect(status.summary).not.toBeNull();

    const expected = computeExpected(3);
    expect(status.summary?.total_cents).toBe(expected.total_cents);
    expect(status.summary?.order_count).toBe(expected.order_count);
    expect(status.summary?.monthly).toEqual(expected.months);
    expect(status.summary?.top_products).toEqual([
      {
        product_id: "prod-2",
        name: "Report Product Two",
        revenue_cents: 7500,
        units: 3,
      },
      {
        product_id: "prod-1",
        name: "Report Product One",
        revenue_cents: 3000,
        units: 3,
      },
    ]);
    expect(status.summary?.top_customers).toEqual([
      {
        customer_id: "cust-2",
        name: "Report Customer Two",
        revenue_cents: 7500,
        order_count: 1,
      },
      {
        customer_id: "cust-1",
        name: "Report Customer One",
        revenue_cents: 3000,
        order_count: 2,
      },
    ]);
  });

  it.skipIf(!hasTestDb)("refuses a zero-order year before waiting for approval", async () => {
    const { runId, params, fake } = await beginRun(ADMIN_C, 2024);
    const { step, steps } = createFakeStep({
      eventPayload: { approvedBy: USER_APPROVER },
    });

    await runSalesReportWorkflow(params, step, makeWorkflowDeps());

    expect(steps).toEqual(["freeze order list"]);
    expect(steps).not.toContain("wait:wait for approval");
    expect(steps).not.toContain("publish report");
    const row = await reportRow(ORG_C, runId);
    expect(row.status).toBe("refused");
    expect(row.current_step).toBe("refused");
    expect(String(row.reason)).toMatch(/has no orders/i);
    expect(row.failed_step).toBeNull();
    expect(row.approved_by).toBeNull();
    expect(row.published_at).toBeNull();

    const status = await getReportStatus(tenantDb, ADMIN_C, fake.workflow, runId);
    expect(status.status).toBe("refused");
    expect(status.finished).toBe(true);
    expect(status.summary).toBeNull();
  });

  it.skipIf(!hasTestDb)("counts only the frozen snapshot when a new order is added during a run", async () => {
    const { runId, params, fake } = await beginRun(ADMIN_A, 2026);
    const { step } = createFakeStep({
      eventPayload: { approvedBy: USER_APPROVER },
      afterDo: async (name) => {
        if (name === "freeze order list") {
          await ownerPool.query(
            `insert into orders (org_id, order_id, order_date, status, customer_id)
             values ($1, 'order-rpt-late', make_date(2026, 6, 15), 'paid', 'cust-1')`,
            [ORG_A]
          );
          await ownerPool.query(
            `insert into order_items (org_id, order_id, product_id, quantity, unit_price_cents)
             values ($1, 'order-rpt-late', 'prod-1', 100, 9999)`,
            [ORG_A]
          );
        }
      },
    });

    await runSalesReportWorkflow(params, step, makeWorkflowDeps());

    // The new order is in the year, but not in the frozen worklist.
    const liveCount = await ownerPool.query(
      `select count(*)::int as count from orders
       where org_id = $1 and order_date >= date '2026-01-01' and order_date < date '2027-01-01'`,
      [ORG_A]
    );
    expect(Number(liveCount.rows[0]?.count)).toBe(106);

    const status = await getReportStatus(tenantDb, ADMIN_A, fake.workflow, runId);
    expect(status.status).toBe("published");
    expect(status.order_count).toBe(105);
    expect(status.pages_total).toBe(2);
    expect(status.pages_done).toBe(2);

    const expected = computeExpected(105);
    expect(status.summary?.total_cents).toBe(expected.total_cents);
    expect(status.summary?.order_count).toBe(105);

    const worklist = await tenantDb.forTenant(ADMIN_A, (tx) =>
      tx.query(
        `select count(*)::int as count from report_run_orders
         where org_id = $1 and run_id = $2`,
        [ORG_A, runId]
      )
    );
    expect(Number(worklist.rows[0]?.count)).toBe(105);

    const pages = await tenantDb.forTenant(ADMIN_A, (tx) =>
      tx.query(
        `select count(*)::int as count from report_pages
         where org_id = $1 and run_id = $2`,
        [ORG_A, runId]
      )
    );
    expect(Number(pages.rows[0]?.count)).toBe(2);
  });

  it.skipIf(!hasTestDb)("is retry-safe for freeze, page writes and combine", async () => {
    const { runId, params } = await beginRun(ADMIN_D, 2026);

    const firstFreeze = await freezeReportOrders(tenantDb, ADMIN_D, params);
    expect(firstFreeze).toEqual({ outcome: "ready", orderCount: 101, pageCount: 2 });
    const secondFreeze = await freezeReportOrders(tenantDb, ADMIN_D, params);
    expect(secondFreeze).toEqual({ outcome: "ready", orderCount: 101, pageCount: 2 });

    const worklist = await tenantDb.forTenant(ADMIN_D, (tx) =>
      tx.query(
        `select count(*)::int as count from report_run_orders
         where org_id = $1 and run_id = $2`,
        [ORG_D, runId]
      )
    );
    expect(Number(worklist.rows[0]?.count)).toBe(101);

    const pageOne = await computeReportPage(tenantDb, ADMIN_D, params, 1);
    expect(pageOne).toEqual({ outcome: "done", pageNumber: 1, pagesDone: 1 });
    const pageOneRetry = await computeReportPage(tenantDb, ADMIN_D, params, 1);
    expect(pageOneRetry).toEqual({ outcome: "done", pageNumber: 1, pagesDone: 1 });

    const pageRows = await tenantDb.forTenant(ADMIN_D, (tx) =>
      tx.query(
        `select page_number, order_count, total_cents from report_pages
         where org_id = $1 and run_id = $2 order by page_number`,
        [ORG_D, runId]
      )
    );
    expect(pageRows.rows).toHaveLength(1);
    // Pages hold whole orders in order_date, order_id order, so compute the
    // first 100 the same way from the seeded sequence.
    const seededOrderIds = Array.from({ length: 101 }, (_, index) => index + 1).sort(
      (a, b) => ((a - 1) % 12) - ((b - 1) % 12) || a - b
    );
    let expectedPageOneTotal = 0;
    for (const i of seededOrderIds.slice(0, 100)) {
      expectedPageOneTotal += (1 + (i % 3)) * (i % 2 === 1 ? 1000 : 2500);
    }
    expect(pageRows.rows[0]).toMatchObject({
      page_number: 1,
      order_count: 100,
      total_cents: String(expectedPageOneTotal),
    });

    const pageTwo = await computeReportPage(tenantDb, ADMIN_D, params, 2);
    expect(pageTwo).toEqual({ outcome: "done", pageNumber: 2, pagesDone: 2 });

    expect(await combineReportPages(tenantDb, ADMIN_D, params)).toEqual({ outcome: "ready" });
    // A retry after the commit (say the saved step result was lost) must still
    // move the workflow on to waiting for approval, not report stopped.
    expect(await combineReportPages(tenantDb, ADMIN_D, params)).toEqual({ outcome: "ready" });

    const row = await reportRow(ORG_D, runId);
    expect(row.status).toBe("awaiting_approval");
    expect(Number(row.pages_done)).toBe(2);
    expect(Number(row.order_count)).toBe(101);
    expect(String(row.total_cents)).toBe(String(computeExpected(101).total_cents));
  });

  it.skipIf(!hasTestDb)("saves an exhausted retry as failed with the failed step and a safe reason", async () => {
    const { runId, params, fake } = await beginRun(ADMIN_C, 2026);
    const { step, steps } = createFakeStep({
      failOn: "read orders page 1",
      failError: new Error(
        "password authentication failed for user learn_mcp_connector at ep-secret.neon.tech"
      ),
    });

    await runSalesReportWorkflow(params, step, makeWorkflowDeps());

    expect(steps).toEqual([
      "freeze order list",
      "read orders page 1",
      "mark report failed",
    ]);
    const row = await reportRow(ORG_C, runId);
    expect(row.status).toBe("failed");
    expect(row.current_step).toBe("failed");
    expect(row.failed_step).toBe("read orders page 1");
    expect(row.reason).toBe(
      "The report could not be completed because of a server error."
    );
    expect(row.approved_by).toBeNull();
    expect(String(row.reason)).not.toContain("password");
    expect(String(row.reason)).not.toContain("ep-secret");

    const status = await getReportStatus(tenantDb, ADMIN_C, fake.workflow, runId);
    expect(status.status).toBe("failed");
    expect(status.finished).toBe(true);
    expect(status.failed_step).toBe("read orders page 1");
    expect(status.summary).toBeNull();
  });

  it.skipIf(!hasTestDb)("marks a timed-out approval as refused, not failed", async () => {
    const { runId, params, fake } = await beginRun(ADMIN_C, 2026);
    const { step, steps } = createFakeStep({
      waitError: new Error(`timed out after ${REPORT_APPROVAL_TIMEOUT}`),
    });

    await runSalesReportWorkflow(params, step, makeWorkflowDeps());

    expect(steps).toEqual([
      "freeze order list",
      "read orders page 1",
      "combine page totals",
      "wait:wait for approval",
      "mark report expired",
    ]);
    expect(steps).not.toContain("publish report");

    const row = await reportRow(ORG_C, runId);
    expect(row.status).toBe("refused");
    expect(row.reason).toMatch(/7 days/);
    expect(row.failed_step).toBeNull();
    expect(row.published_at).toBeNull();

    const status = await getReportStatus(tenantDb, ADMIN_C, fake.workflow, runId);
    expect(status.status).toBe("refused");
    expect(status.finished).toBe(true);
  });

  it.skipIf(!hasTestDb)("refuses to publish when the approver was demoted after approving", async () => {
    const { runId, params } = await beginRun(ADMIN_C, 2026);
    const { step } = createFakeStep({
      eventPayload: { approvedBy: USER_APPROVER },
      beforeWaitForEvent: () => {
        d1State.members[`${ORG_C}:${USER_APPROVER}`] = "member";
      },
    });

    await runSalesReportWorkflow(params, step, makeWorkflowDeps());

    const row = await reportRow(ORG_C, runId);
    expect(row.status).toBe("refused");
    expect(row.approved_by).toBeNull();
    expect(row.published_at).toBeNull();
    expect(String(row.reason)).toMatch(/approving user is no longer an admin/i);
  });

  it.skipIf(!hasTestDb)("cancels (does not publish) when the starter was removed after the run began", async () => {
    const { runId, params } = await beginRun(ADMIN_C, 2026);
    const { step } = createFakeStep({
      eventPayload: { approvedBy: USER_APPROVER },
      beforeWaitForEvent: () => {
        delete d1State.members[`${ORG_C}:${USER_ADMIN}`];
      },
    });

    await runSalesReportWorkflow(params, step, makeWorkflowDeps());

    const row = await reportRow(ORG_C, runId);
    expect(row.status).toBe("cancelled");
    expect(row.approved_by).toBeNull();
    expect(row.published_at).toBeNull();
    expect(String(row.cancel_reason ?? row.reason)).toMatch(/no longer a member of the company/i);
  });
});

describe.skipIf(!hasTestDb)("report table tenant isolation and least privilege", () => {
  it.skipIf(!hasTestDb)("enforces forced row-level security and never grants DELETE or TRUNCATE", async () => {
    const { runId: runA } = await beginRun(ADMIN_A, 2026);
    const { runId: runB } = await beginRun(ADMIN_B, 2026);

    // No tenant set: forced RLS shows no report rows.
    const bare = await connectorPool.query(
      `select run_id from reports where run_id in ($1, $2)`,
      [runA, runB]
    );
    expect(bare.rows).toEqual([]);

    // Org A sees only its own run.
    const orgA = await tenantDb.forTenant(ADMIN_A, (tx) =>
      tx.query(`select run_id from reports where run_id in ($1, $2)`, [runA, runB])
    );
    expect(orgA.rows.map((r) => r.run_id)).toEqual([runA]);

    // Org A cannot insert a report row for Org B (WITH CHECK).
    const client = await connectorPool.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('app.tenant_id', $1, true)", [ORG_A]);
      await expect(
        client.query(
          `insert into reports (
             org_id, run_id, created_by, report_year, status, current_step
           ) values ($1, $2, $3, 2026, 'queued', 'queued')`,
          [ORG_B, "run-forged-cross-tenant", USER_ADMIN]
        )
      ).rejects.toBeInstanceOf(Error);
      await client.query("rollback").catch(() => {});
    } finally {
      client.release();
    }

    const grants = await ownerPool.query(
      `select
         has_table_privilege('learn_mcp_connector', 'public.reports', 'DELETE') as reports_delete,
         has_table_privilege('learn_mcp_connector', 'public.report_run_orders', 'DELETE') as run_orders_delete,
         has_table_privilege('learn_mcp_connector', 'public.report_pages', 'DELETE') as pages_delete,
         has_table_privilege('learn_mcp_connector', 'public.reports', 'TRUNCATE') as reports_truncate,
         has_table_privilege('learn_mcp_connector', 'public.report_run_orders', 'TRUNCATE') as run_orders_truncate,
         has_table_privilege('learn_mcp_connector', 'public.report_pages', 'TRUNCATE') as pages_truncate`
    );
    expect(grants.rows[0]).toEqual({
      reports_delete: false,
      run_orders_delete: false,
      pages_delete: false,
      reports_truncate: false,
      run_orders_truncate: false,
      pages_truncate: false,
    });
  });
});

describe.skipIf(!hasTestDb)("MCP registration of the report tools", () => {
  function parseMcpResponse(body: string): Record<string, unknown> {
    if (body.includes("data: ")) {
      const line = body.split("\n").find((l) => l.trim().startsWith("data: "));
      return JSON.parse(line ? line.trim().slice(6) : body) as Record<string, unknown>;
    }
    return JSON.parse(body) as Record<string, unknown>;
  }

  async function mcpRequest(
    handler: ReturnType<typeof buildMcpHandler>,
    id: number,
    method: string,
    params: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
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
      {} as never,
      {} as never
    );
    const body = parseMcpResponse(await res.text());
    expect(body.error).toBeUndefined();
    return body.result as Record<string, unknown>;
  }

  it.skipIf(!hasTestDb)("lists the four report tools with correct annotations and rejects a non-admin approval", async () => {
    const fake = createFakeWorkflow();
    const adminHandler = buildMcpHandler(ADMIN_A, connectorPool, {} as D1Database, {
      userState: createMemoryUserState().userState,
      reportWorkflow: fake.workflow,
    });

    const listed = await mcpRequest(adminHandler, 1, "tools/list", {});
    const tools = listed.tools as Array<{
      name: string;
      annotations?: Record<string, unknown>;
      _meta?: Record<string, unknown>;
    }>;
    const start = tools.find((tool) => tool.name === "start_sales_report");
    const status = tools.find((tool) => tool.name === "get_report_status");
    const approve = tools.find((tool) => tool.name === "approve_report");
    const generate = tools.find((tool) => tool.name === "generate_sales_report");

    expect(start?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    });
    expect(status?.annotations).toMatchObject({
      readOnlyHint: true,
      idempotentHint: true,
    });
    expect(approve?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });
    // generate_sales_report is an app tool that opens the TaskStatus widget.
    expect(generate?._meta?.ui).toMatchObject({
      resourceUri: "ui://widgets/task-status.html",
    });

    const started = await mcpRequest(adminHandler, 2, "tools/call", {
      name: "start_sales_report",
      arguments: { year: 2026 },
    });
    expect(started.isError).toBeFalsy();
    const runId = (started.structuredContent as { run_id: string }).run_id;

    await tenantDb.forTenant(ADMIN_A, (tx) =>
      tx.query(
        `update reports
         set status = 'awaiting_approval', current_step = 'wait for approval'
         where org_id = $1 and run_id = $2`,
        [ORG_A, runId]
      )
    );

    const memberHandler = buildMcpHandler(MEMBER_A, connectorPool, {} as D1Database, {
      userState: createMemoryUserState().userState,
      reportWorkflow: fake.workflow,
    });
    const memberApproval = await mcpRequest(memberHandler, 3, "tools/call", {
      name: "approve_report",
      arguments: { run_id: runId },
    });
    expect(memberApproval.isError).toBe(true);
    const content = memberApproval.content as Array<{ text?: string }>;
    expect(content[0]?.text).toMatch(/Forbidden: approve_report requires the admin role/);
  });
});
