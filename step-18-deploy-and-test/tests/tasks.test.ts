import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { Pool } from "pg";
import {
  createTenantDb,
  type TenantContext,
  type TenantDb,
} from "../src/tenant";
import { buildMcpHandler } from "../src/index";
import type { ReportWorkflow } from "../src/reports";
import { createMemoryUserState } from "./helpers/memory-user-state";
const hasTestDb = Boolean(process.env.TEST_DATABASE_URL && process.env.TEST_CONNECTOR_DATABASE_URL);


// Step 16 Tasks extension tests: the capability gate (-32021 before any
// task lookup), task projection for every status, tasks/update input
// responses (unknown keys ignored, creator-only, removed creator),
// tasks/cancel authority, and generate_sales_report with and without the
// Tasks capability. Uses the connector role on step-16-test only.

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

const TEST_CONNECTOR_DATABASE_URL = process.env.TEST_CONNECTOR_DATABASE_URL;


let ownerPool: Pool;
let connectorPool: Pool;
let tenantDb: TenantDb;

const ORG_A = "org-task-a";
const ORG_B = "org-task-b";

const USER_ADMIN = "user-task-admin";
const USER_MEMBER = "user-task-member";

const ADMIN_A: TenantContext = {
  orgId: ORG_A,
  userId: USER_ADMIN,
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};
const MEMBER_A: TenantContext = { ...ADMIN_A, userId: USER_MEMBER, role: "member" };

const USER_ADMIN_B = "user-task-admin-b";
const ADMIN_B: TenantContext = {
  orgId: ORG_B,
  userId: USER_ADMIN_B,
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};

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
    [`${ORG_A}:${USER_MEMBER}`]: "member",
  };
  d1State.tenants = {
    [ORG_A]: { tier: "shared", database_binding: "HYPERDRIVE" },
  };
}

async function cleanOrg(orgId: string): Promise<void> {
  await ownerPool.query(`delete from report_pages where org_id = $1`, [orgId]);
  await ownerPool.query(`delete from report_run_orders where org_id = $1`, [orgId]);
  await ownerPool.query(`delete from reports where org_id = $1`, [orgId]);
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

  for (const orgId of [ORG_A, ORG_B]) {
    await cleanOrg(orgId);
  }
});

beforeEach(() => {
  if (!hasTestDb) return;
  resetD1();
});

// ---------------------------------------------------------------------------
// Harness: fake Workflow binding and a stub D1 (used for the creator
// membership re-check in tasks/get and tasks/update).
// ---------------------------------------------------------------------------

interface FakeWorkflowInstance {
  status: string;
  terminated: boolean;
}

// A fake ReportWorkflow: create() records instances by id, get() returns a
// wrapper whose terminate() marks the stored instance terminated.
function createFakeWorkflow() {
  const instances = new Map<string, FakeWorkflowInstance>();
  const terminatedIds: string[] = [];

  const workflow = {
    async create(options?: { id?: string }) {
      const id = options?.id ?? "wf-fake";
      instances.set(id, { status: "queued", terminated: false });
      return { id };
    },
    async get(id: string) {
      const state = instances.get(id);
      return {
        status: async () => ({ status: state?.status ?? "unknown" }),
        sendEvent: async () => {},
        terminate: async () => {
          if (state) {
            state.terminated = true;
            terminatedIds.push(id);
          }
        },
      };
    },
    getTerminatedIds() {
      return terminatedIds;
    },
    hasInstance(id: string) {
      return instances.has(id);
    },
  };
  return workflow;
}

function parseMcpResponse(body: string): any {
  if (body.includes("data: ")) {
    const line = body
      .split("\n")
      .find((l) => l.trim().startsWith("data: "));
    return line ? JSON.parse(line.trim().slice(6)) : { error: { code: -32603 } };
  }
  return JSON.parse(body);
}

// The per-request _meta envelope for a modern (2026-07-28) request, as the
// skills tests use. The Tasks capability is declared in
// clientCapabilities.extensions.
const MODERN_META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {
    extensions: { "io.modelcontextprotocol/tasks": {} },
  },
};

// The same envelope without the Tasks capability.
const NO_TASKS_META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

// The Mcp-Name header mirrors params.taskId for tasks/* methods and
// params.name for tools/call (SEP-2243 standard request headers).
function mcpNameFor(method: string, params: Record<string, unknown>): string | undefined {
  if (method.startsWith("tasks/")) {
    const taskId = params.taskId;
    return typeof taskId === "string" ? taskId : undefined;
  }
  if (method === "tools/call") {
    const name = params.name;
    return typeof name === "string" ? name : undefined;
  }
  return undefined;
}

async function sendMcpRequest(
  context: TenantContext,
  deps: { reportWorkflow?: ReportWorkflow } = {},
  method: string,
  params: Record<string, unknown>,
  options: { tasksCapable?: boolean } = {}
): Promise<any> {
  const db = fakeD1;
  const handler = buildMcpHandler(context, tenantDb, db, {
    userState: createMemoryUserState().userState,
    // The Tasks handlers are installed only when the sales-report
    // Workflow binding exists.
    reportWorkflow: deps.reportWorkflow ?? createFakeWorkflow(),
  });
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Host: "localhost",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  };
  let requestParams = params;
  if (options.tasksCapable) {
    requestParams = { ...params, _meta: MODERN_META };
  } else {
    requestParams = { ...params, _meta: NO_TASKS_META };
  }
  const mcpName = mcpNameFor(method, params);
  if (mcpName !== undefined) {
    headers["Mcp-Name"] = mcpName;
  }
  const res = await handler(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: requestParams }),
    }),
    {} as never,
    {} as never
  );
  return parseMcpResponse(await res.text());
}

// Insert a report row directly, for task projection tests that do not
// start a Workflow.
async function insertReportRow(
  orgId: string,
  runId: string,
  status: string,
  extra: Record<string, unknown> = {}
): Promise<void> {
  const defaults: Record<string, unknown> = {
    org_id: orgId,
    run_id: runId,
    created_by: USER_ADMIN,
    report_year: 2026,
    status,
    current_step: "queued",
  };
  const merged: Record<string, unknown> = { ...defaults, ...extra };
  // awaiting_confirmation rows must carry the confirmed-range fields (DB
  // constraint added in migration 0015).
  if (status === "awaiting_confirmation") {
    const from = typeof merged.range_from === "string" ? merged.range_from : "2025-01";
    const to = typeof merged.range_to === "string" ? merged.range_to : "2026-12";
    merged.range_from = from;
    merged.range_to = to;
    if (merged.range_start === undefined) merged.range_start = `${from}-01`;
    if (merged.range_end === undefined) {
      const [y, m] = to.split("-").map((n) => Number(n));
      const end = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
      merged.range_end = end;
    }
  }
  const cols = Object.keys(merged);
  const values = Object.values(merged);
  const placeholders = cols.map((_, i) => `$${i + 1}`).join(", ");
  await tenantDb.forTenant(ADMIN_A, async (tx) => {
    await tx.query(
      `insert into reports (${cols.join(", ")}) values (${placeholders})`,
      values
    );
  });
}

// Insert a report row for another company, to prove a taskId from another
// company looks unknown to this company's callers.
async function insertForeignReportRow(runId: string): Promise<void> {
  await tenantDb.forTenant(ADMIN_B, async (tx) => {
    await tx.query(
      `insert into reports (org_id, run_id, created_by, report_year, status, current_step)
       values ($1, $2, $3, $4, $5, $6)`,
      [ORG_B, runId, USER_ADMIN, 2026, "queued", "queued"]
    );
  });
}

async function reportRowStatus(runId: string): Promise<string> {
  const row = await tenantDb.forTenant(ADMIN_A, (tx) =>
    tx.query(
      `select status from reports where org_id = $1 and run_id = $2`,
      [ORG_A, runId]
    )
  );
  return (row.rows[0] as { status: string }).status;
}

// ---------------------------------------------------------------------------
// Capability gate
// ---------------------------------------------------------------------------

describe.skipIf(!hasTestDb)("tasks capability gate", () => {
  it.skipIf(!hasTestDb)("answers -32021 for tasks/get, tasks/update and tasks/cancel without the Tasks capability, even for an unknown taskId", async () => {
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
      const res = await sendMcpRequest(
        ADMIN_A,
        {},
        method,
        { taskId: "no-such-task" }
      );
      expect(res.error).toBeDefined();
      expect(res.error.code).toBe(-32021);
      expect(
        (res.error.data.requiredCapabilities.extensions as Record<string, unknown>)[
          "io.modelcontextprotocol/tasks"
        ]
      ).toBeDefined();
    }
  });

  it.skipIf(!hasTestDb)("answers -32602 for an unknown taskId when the Tasks capability is declared", async () => {
    const res = await sendMcpRequest(
      ADMIN_A,
      {},
      "tasks/get",
      { taskId: "no-such-task" },
      { tasksCapable: true }
    );
    expect(res.error).toBeDefined();
    expect(res.error.code).toBe(-32602);
    expect(res.error.message).toContain("Unknown task");
  });

  it.skipIf(!hasTestDb)("refuses a taskId from another company (looks unknown) for tasks/get, tasks/update and tasks/cancel", async () => {
    await insertForeignReportRow("run-task-foreign");
    for (const method of ["tasks/get", "tasks/cancel"] as const) {
      const res = await sendMcpRequest(
        ADMIN_A,
        {},
        method,
        { taskId: "run-task-foreign" },
        { tasksCapable: true }
      );
      expect(res.error).toBeDefined();
      expect(res.error.code).toBe(-32602);
      expect(res.error.message).toContain("Unknown task");
    }

    // tasks/update must also refuse a foreign taskId (no cross-tenant leak).
    const updateRes = await sendMcpRequest(
      ADMIN_A,
      { reportWorkflow: createFakeWorkflow() },
      "tasks/update",
      {
        taskId: "run-task-foreign",
        inputResponses: {
          confirm_report_range: { action: "accept", content: { confirm: true } },
        },
      },
      { tasksCapable: true }
    );
    expect(updateRes.error).toBeDefined();
    expect(updateRes.error.code).toBe(-32602);
    expect(updateRes.error.message).toContain("Unknown task");
  });
});

// ---------------------------------------------------------------------------
// Task projection
// ---------------------------------------------------------------------------

describe.skipIf(!hasTestDb)("tasks/get projection", () => {
  it.skipIf(!hasTestDb)("projects a terminal published task with its result", async () => {
    await insertReportRow(ORG_A, "run-task-1", "published");
    const res = await sendMcpRequest(
      ADMIN_A,
      {},
      "tasks/get",
      { taskId: "run-task-1" },
      { tasksCapable: true }
    );
    expect(res.error).toBeUndefined();
    expect(res.result.resultType).toBe("complete");
    expect(res.result.taskId).toBe("run-task-1");
    expect(res.result.status).toBe("completed");
    expect(res.result.result).toBeDefined();
  });

  it.skipIf(!hasTestDb)("projects an awaiting_confirmation task as input_required with the range-confirmation input request", async () => {
    await insertReportRow(ORG_A, "run-task-2", "awaiting_confirmation", {
      range_from: "2025-01",
      range_to: "2026-12",
      confirmation_key: "confirm_report_range",
    });
    const res = await sendMcpRequest(
      ADMIN_A,
      {},
      "tasks/get",
      { taskId: "run-task-2" },
      { tasksCapable: true }
    );
    expect(res.error).toBeUndefined();
    expect(res.result.status).toBe("input_required");
    expect(res.result.inputRequests.confirm_report_range.method).toBe("elicitation/create");
  });

  it.skipIf(!hasTestDb)("projects a queued task as working", async () => {
    await insertReportRow(ORG_A, "run-task-3", "queued");
    const res = await sendMcpRequest(
      ADMIN_A,
      {},
      "tasks/get",
      { taskId: "run-task-3" },
      { tasksCapable: true }
    );
    expect(res.result.status).toBe("working");
  });

  it.skipIf(!hasTestDb)("cancels a task whose creator was removed when it is looked up", async () => {
    await insertReportRow(ORG_A, "run-task-9", "awaiting_confirmation", {
      range_from: "2025-01",
      range_to: "2026-12",
      confirmation_key: "confirm_report_range",
    });
    // Remove the creator's membership: the lookup must cancel the task.
    d1State.members = {};
    const res = await sendMcpRequest(
      ADMIN_A,
      {},
      "tasks/get",
      { taskId: "run-task-9" },
      { tasksCapable: true }
    );
    expect(res.error).toBeUndefined();
    expect(res.result.status).toBe("cancelled");
    expect(String(res.result.statusMessage)).toContain(
      "no longer a member"
    );
    expect(await reportRowStatus("run-task-9")).toBe("cancelled");
  });
});

// ---------------------------------------------------------------------------
// tasks/update
// ---------------------------------------------------------------------------

describe.skipIf(!hasTestDb)("tasks/update", () => {
  it.skipIf(!hasTestDb)("ignores unknown input response keys and still acknowledges", async () => {
    await insertReportRow(ORG_A, "run-task-4", "awaiting_confirmation", {
      range_from: "2025-01",
      range_to: "2026-12",
      confirmation_key: "confirm_report_range",
    });
    const res = await sendMcpRequest(
      ADMIN_A,
      {},
      "tasks/update",
      { taskId: "run-task-4", inputResponses: { "some_other_key": { action: "accept" } } },
      { tasksCapable: true }
    );
    expect(res.error).toBeUndefined();
    expect(res.result.resultType).toBe("complete");
    // The range was not confirmed, so the task stays awaiting_confirmation.
    expect(await reportRowStatus("run-task-4")).toBe("awaiting_confirmation");
  });

  it.skipIf(!hasTestDb)("accepts the range confirmation and signals the Workflow to continue", async () => {
    const fake = createFakeWorkflow();
    await insertReportRow(ORG_A, "run-task-5", "awaiting_confirmation", {
      range_from: "2025-01",
      range_to: "2026-12",
      confirmation_key: "confirm_report_range",
    });
    // The Workflow instance was created when the task started.
    await fake.create({ id: "run-task-5" });
    const res = await sendMcpRequest(
      ADMIN_A,
      { reportWorkflow: fake },
      "tasks/update",
      {
        taskId: "run-task-5",
        inputResponses: { confirm_report_range: { action: "accept", content: { confirm: true } } },
      },
      { tasksCapable: true }
    );
    expect(res.error).toBeUndefined();
    expect(res.result.resultType).toBe("complete");
    expect(await reportRowStatus("run-task-5")).toBe("queued");
    // The confirmation was recorded; the live Workflow instance was signalled.
    expect(fake.hasInstance("run-task-5")).toBe(true);
  });

  it.skipIf(!hasTestDb)("refuses tasks/update from anyone but the task creator", async () => {
    await insertReportRow(ORG_A, "run-task-6", "awaiting_confirmation", {
      range_from: "2025-01",
      range_to: "2026-12",
      confirmation_key: "confirm_report_range",
    });
    const res = await sendMcpRequest(
      MEMBER_A,
      {},
      "tasks/update",
      { taskId: "run-task-6", inputResponses: {} },
      { tasksCapable: true }
    );
    expect(res.error).toBeDefined();
    expect(res.error.code).toBe(-32602);
    expect(res.error.message).toContain("Only the task creator");
  });

  it.skipIf(!hasTestDb)("a removed creator's tasks/update is acknowledged and does not continue the task", async () => {
    await insertReportRow(ORG_A, "run-task-10", "awaiting_confirmation", {
      range_from: "2025-01",
      range_to: "2026-12",
      confirmation_key: "confirm_report_range",
    });
    // Remove the creator's membership: the lookup cancels the task, so
    // the confirmation response is ignored and the task never starts.
    d1State.members = {};
    const res = await sendMcpRequest(
      ADMIN_A,
      {},
      "tasks/update",
      {
        taskId: "run-task-10",
        inputResponses: {
          confirm_report_range: { action: "accept", content: { confirm: true } },
        },
      },
      { tasksCapable: true }
    );
    expect(res.error).toBeUndefined();
    expect(res.result.resultType).toBe("complete");
    expect(await reportRowStatus("run-task-10")).toBe("cancelled");
  });

  it.skipIf(!hasTestDb)("a waiting input_required task is cancelled when another member looks it up after the creator was removed", async () => {
    await insertReportRow(ORG_A, "run-task-removed-waiting", "awaiting_confirmation", {
      range_from: "2025-01",
      range_to: "2026-12",
      confirmation_key: "confirm_report_range",
    });
    // The creator (ADMIN_A) was removed and never calls again. Another
    // member of the same company looks the task up.
    delete d1State.members[`${ORG_A}:${USER_ADMIN}`];

    const res = await sendMcpRequest(
      MEMBER_A,
      {},
      "tasks/get",
      { taskId: "run-task-removed-waiting" },
      { tasksCapable: true }
    );
    expect(res.error).toBeUndefined();
    expect(res.result.status).toBe("cancelled");
    expect(String(res.result.statusMessage)).toContain("no longer a member");
    expect(await reportRowStatus("run-task-removed-waiting")).toBe("cancelled");
  });
});

// ---------------------------------------------------------------------------
// tasks/cancel
// ---------------------------------------------------------------------------

describe.skipIf(!hasTestDb)("tasks/cancel", () => {
  it.skipIf(!hasTestDb)("lets the creator cancel a queued task and terminates its Workflow instance", async () => {
    const fake = createFakeWorkflow();
    await insertReportRow(ORG_A, "run-task-7", "queued");
    // Create the Workflow instance for the run so cancel has one to
    // terminate.
    await fake.create({ id: "run-task-7" });
    const res = await sendMcpRequest(
      ADMIN_A,
      { reportWorkflow: fake },
      "tasks/cancel",
      { taskId: "run-task-7" },
      { tasksCapable: true }
    );
    expect(res.error).toBeUndefined();
    expect(res.result.resultType).toBe("complete");
    expect(await reportRowStatus("run-task-7")).toBe("cancelled");
    expect(fake.getTerminatedIds()).toContain("run-task-7");
  });

  it.skipIf(!hasTestDb)("refuses tasks/cancel from a non-admin member who is not the creator", async () => {
    await insertReportRow(ORG_A, "run-task-8", "queued");
    const res = await sendMcpRequest(
      MEMBER_A,
      {},
      "tasks/cancel",
      { taskId: "run-task-8" },
      { tasksCapable: true }
    );
    expect(res.error).toBeDefined();
    expect(res.error.message).toContain(
      "Only the task creator or a company admin"
    );
  });
});

// ---------------------------------------------------------------------------
// generate_sales_report with and without the Tasks capability
// ---------------------------------------------------------------------------

describe.skipIf(!hasTestDb)("generate_sales_report", () => {
  it.skipIf(!hasTestDb)("with the Tasks capability and a range over 12 months, returns a task with an input request", async () => {
    const fake = createFakeWorkflow();
    const res = await sendMcpRequest(
      ADMIN_A,
      { reportWorkflow: fake },
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: { from: "2025-01", to: "2026-12" },
      },
      { tasksCapable: true }
    );
    expect(res.error).toBeUndefined();
    expect(res.result.resultType).toBe("task");
    expect(res.result.taskId).toBeDefined();
    expect(res.result.status).toBe("input_required");
    expect(res.result.inputRequests.confirm_report_range.method).toBe("elicitation/create");
    // The Workflow instance is created right away (taskId = run_id = instance id).
    expect(fake.hasInstance(String(res.result.taskId))).toBe(true);
  });

  it.skipIf(!hasTestDb)("without the Tasks capability and a range over 12 months, refuses the range", async () => {
    const res = await sendMcpRequest(
      ADMIN_A,
      { reportWorkflow: createFakeWorkflow() },
      "tools/call",
      { name: "generate_sales_report", arguments: { from: "2025-01", to: "2026-12" } }
    );
    expect(res.result?.isError).toBe(true);
    expect(res.result.content[0].text).toContain(
      "does not support the MCP Tasks extension"
    );
  });

  it.skipIf(!hasTestDb)("with the Tasks capability and a range of at most 12 months, returns a working task", async () => {
    const res = await sendMcpRequest(
      ADMIN_A,
      { reportWorkflow: createFakeWorkflow() },
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: { from: "2026-01", to: "2026-12" },
      },
      { tasksCapable: true }
    );
    expect(res.error).toBeUndefined();
    expect(res.result.resultType).toBe("task");
    expect(res.result.status).toBe("working");
  });

  it.skipIf(!hasTestDb)("without the Tasks capability and a range of at most 12 months, returns a normal result", async () => {
    const res = await sendMcpRequest(
      ADMIN_A,
      { reportWorkflow: createFakeWorkflow() },
      "tools/call",
      { name: "generate_sales_report", arguments: { from: "2026-01", to: "2026-12" } }
    );
    expect(res.error).toBeUndefined();
    expect(res.result.isError).toBeFalsy();
    expect(res.result.structuredContent.status).toBe("queued");
    expect(res.result.structuredContent.from).toBe("2026-01");
    expect(res.result.structuredContent.to).toBe("2026-12");
  });
});

// ---------------------------------------------------------------------------
// get_report_status new statuses and range validation
// ---------------------------------------------------------------------------

describe.skipIf(!hasTestDb)("get_report_status and range validation", () => {
  it.skipIf(!hasTestDb)("shows awaiting_confirmation as not finished", async () => {
    await insertReportRow(ORG_A, "run-task-11", "awaiting_confirmation", {
      range_from: "2025-01",
      range_to: "2026-12",
      confirmation_key: "confirm_report_range",
    });
    const res = await sendMcpRequest(
      ADMIN_A,
      { reportWorkflow: createFakeWorkflow() },
      "tools/call",
      { name: "get_report_status", arguments: { run_id: "run-task-11" } }
    );
    expect(res.error).toBeUndefined();
    expect(res.result.structuredContent.status).toBe("awaiting_confirmation");
    expect(res.result.structuredContent.finished).toBe(false);
  });

  it.skipIf(!hasTestDb)("shows cancelled as finished with the cancel reason", async () => {
    await insertReportRow(ORG_A, "run-task-12", "cancelled", {
      reason: "The task was cancelled.",
      cancel_reason: "The task was cancelled.",
    });
    const res = await sendMcpRequest(
      ADMIN_A,
      { reportWorkflow: createFakeWorkflow() },
      "tools/call",
      { name: "get_report_status", arguments: { run_id: "run-task-12" } }
    );
    expect(res.error).toBeUndefined();
    expect(res.result.structuredContent.status).toBe("cancelled");
    expect(res.result.structuredContent.finished).toBe(true);
    expect(res.result.structuredContent.reason).toContain("cancelled");
  });

  it.skipIf(!hasTestDb)("refuses a range whose from is after to", async () => {
    const res = await sendMcpRequest(
      ADMIN_A,
      { reportWorkflow: createFakeWorkflow() },
      "tools/call",
      { name: "generate_sales_report", arguments: { from: "2026-05", to: "2026-01" } }
    );
    expect(res.result?.isError).toBe(true);
    expect(res.result.content[0].text).toContain("from must not be after to");
  });

  it.skipIf(!hasTestDb)("refuses a range that spans more than 24 months", async () => {
    const res = await sendMcpRequest(
      ADMIN_A,
      { reportWorkflow: createFakeWorkflow() },
      "tools/call",
      { name: "generate_sales_report", arguments: { from: "2024-01", to: "2026-12" } }
    );
    expect(res.result?.isError).toBe(true);
    expect(res.result.content[0].text).toContain("at most 24 months");
  });
});
