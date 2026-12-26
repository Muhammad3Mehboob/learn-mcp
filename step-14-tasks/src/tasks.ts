// ============================================================================
// Step 14: MCP Tasks extension handlers for the sales report tasks.
//
// The tasks extension is declared per request by the client in the
// per-request _meta envelope (clientCapabilities.extensions), not in the
// initialize handshake. Every tasks/* handler checks that declaration
// before it looks at any task, and answers -32021 when it is missing.
//
// Tasks in this step are the sales report runs: the taskId is the report
// run_id (also the Workflow instance ID once the run starts). Task state
// is the report row in Neon; the handlers project it into the flat 2026-07-28
// task wire shape (taskId, status, createdAt, lastUpdatedAt, ttlMs,
// pollIntervalMs, plus status-specific inputRequests/result/error).
// ============================================================================

import { z } from "zod";
import {
  CLIENT_CAPABILITIES_META_KEY,
  MissingRequiredClientCapabilityError,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import type { McpServer } from "@modelcontextprotocol/server";
import type { TenantContext, TenantDb } from "./tenant";
import { resolveBackgroundTenant } from "./tenant";
import {
  REPORT_CONFIRMATION_KEY,
  REPORT_RANGE_CONFIRMED_EVENT,
  cancelReport,
  confirmReportRange,
  getReportStatus,
  reportMonthCount,
  type GetReportStatusResult,
  type ReportWorkflow,
} from "./reports";

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";

// ----------------------------------------------------------------------------
// Wire schemas for the custom task methods (they are not in the SDK's
// method vocabulary, so they are registered with explicit Zod schemas).
// ----------------------------------------------------------------------------

const TaskIdParamsSchema = z
  .object({
    taskId: z.string().min(1).max(100),
  })
  .strict();

// The SDK lifts `inputResponses` out of the request params into
// ctx.mcpReq.inputResponses before dispatch (it is a reserved retry field),
// so the custom params schema only validates what remains: taskId.
const UpdateTaskParamsSchema = z
  .object({
    taskId: z.string().min(1).max(100),
  })
  .strict();

const CancelTaskParamsSchema = z
  .object({
    taskId: z.string().min(1).max(100),
  })
  .strict();

// ----------------------------------------------------------------------------
// Per-request client capability check
// ----------------------------------------------------------------------------

interface EnvelopeCarrier {
  mcpReq?: {
    // RequestMetaEnvelope is typed as {} in the SDK's public types, so read
    // the reserved capability key by its exported constant name instead.
    envelope?: Record<string, unknown>;
  };
}

/**
 * Whether this request's client declared the Tasks extension capability.
 * The declaration lives in the per-request `_meta` envelope, so it applies
 * to one request and never carries over from an earlier one.
 */
export function clientSupportsTasks(ctx: unknown): boolean {
  const carrier = ctx as EnvelopeCarrier | null | undefined;
  const envelope = carrier?.mcpReq?.envelope;
  const capabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY] as
    | { extensions?: Record<string, unknown> }
    | undefined;
  return capabilities?.extensions?.[TASKS_EXTENSION_ID] !== undefined;
}

function requireTasksCapability(ctx: unknown): void {
  if (!clientSupportsTasks(ctx)) {
    throw new MissingRequiredClientCapabilityError({
      requiredCapabilities: {
        extensions: { [TASKS_EXTENSION_ID]: {} },
      },
    });
  }
}

// ----------------------------------------------------------------------------
// Task state (the report row)
// ----------------------------------------------------------------------------

interface TaskRow {
  org_id: string;
  run_id: string;
  status: string;
  created_by: string;
  current_step: string;
  reason: string | null;
  range_from: string | null;
  range_to: string | null;
  confirmation_key: string | null;
  cancel_reason: string | null;
  pages_done: number | null;
  page_count: number | null;
  order_count: number | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface TasksDeps {
  tenantDb: TenantDb;
  tenant: TenantContext;
  db: D1Database;
  workflow: ReportWorkflow;
}

const TERMINAL_STATUSES = new Set([
  "published",
  "refused",
  "failed",
  "cancelled",
]);

async function loadTaskRow(
  deps: TasksDeps,
  taskId: string
): Promise<TaskRow | null> {
  return deps.tenantDb.forTenant(deps.tenant, async (tx) => {
    const res = await tx.query(
      `select org_id, run_id, status, created_by, current_step, reason,
              range_from, range_to, confirmation_key, cancel_reason,
              pages_done, page_count, order_count,
              created_at, updated_at
       from reports
       where org_id = $1 and run_id = $2`,
      [deps.tenant.orgId, taskId]
    );
    return (res.rows[0] as TaskRow | undefined) ?? null;
  });
}

/**
 * Load a task row for a caller in their own company. A taskId from another
 * company looks like a missing one.
 *
 * For a non-terminal task, the creator's current membership is re-checked.
 * A definitive removal cancels the task.
 */
async function ensureTaskVisible(
  deps: TasksDeps,
  taskId: string
): Promise<TaskRow> {
  const row = await loadTaskRow(deps, taskId);
  if (!row) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Unknown task '${taskId}'.`
    );
  }
  if (!TERMINAL_STATUSES.has(row.status)) {
    const authority = await resolveBackgroundTenant(
      { orgId: row.org_id, userId: row.created_by },
      deps.db
    );
    if (!authority.ok && !authority.retryable && authority.tenant) {
      // The creator was removed: cancel the run in the company's database.
      await cancelReport(
        deps.tenantDb,
        authority.tenant,
        taskId,
        "The task was cancelled because the user who started it is no longer a member of the company."
      );
      return ensureTaskVisible(deps, taskId);
    }
    if (!authority.ok) {
      // D1 or routing is temporarily unavailable: let the call fail so the
      // client retries, rather than guessing that authority still stands.
      throw new ProtocolError(
        ProtocolErrorCode.InternalError,
        "The task's membership could not be checked. Please try again."
      );
    }
  }
  return row;
}

// ----------------------------------------------------------------------------
// Task projection (flat 2026-07-28 DetailedTask shape)
// ----------------------------------------------------------------------------

type TaskWireStatus =
  | "working"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

interface TaskView {
  taskId: string;
  status: TaskWireStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  inputRequests?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

function confirmationInputRequest(row: TaskRow): Record<string, unknown> {
  let size = "";
  if (row.range_from && row.range_to) {
    try {
      const months = reportMonthCount(row.range_from, row.range_to);
      size = ` (${months} months, more than a year of orders)`;
    } catch {
      size = "";
    }
  }
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message:
        `This sales report covers ${row.range_from} to ${row.range_to}${size}. ` +
        `Confirm you want to run this report before it starts.`,
      requestedSchema: {
        type: "object",
        properties: {
          confirm: {
            type: "boolean",
            title: "Confirm and start this report",
            description: `Covers ${row.range_from} to ${row.range_to}${size}.`,
          },
        },
        required: ["confirm"],
      },
    },
  };
}

function publishedReportText(status: GetReportStatusResult): string {
  const lines = [
    `Sales report ${status.run_id} is published` +
      `${status.from && status.to ? ` (${status.from} to ${status.to})` : ` (${status.year})`}.`,
  ];
  const summary = status.summary;
  if (!summary) {
    lines.push("The report is published; its summary is not available.");
    return lines.join("\n");
  }
  lines.push(
    `Orders: ${summary.order_count}; total: ${summary.total_cents} cents.`
  );
  if (summary.top_products.length > 0) {
    lines.push(
      "Top products: " +
        summary.top_products
          .map(
            (product) =>
              `${product.name} (${product.revenue_cents} cents, ${product.units} units)`
          )
          .join(", ")
    );
  }
  if (summary.top_customers.length > 0) {
    lines.push(
      "Top customers: " +
        summary.top_customers
          .map(
            (customer) =>
              `${customer.name} (${customer.revenue_cents} cents, ${customer.order_count} orders)`
          )
          .join(", ")
    );
  }
  return lines.join("\n");
}

async function projectTask(
  deps: TasksDeps,
  taskId: string,
  row: TaskRow
): Promise<TaskView> {
  const createdAt = row.created_at ?? new Date(0).toISOString();
  const lastUpdatedAt = row.updated_at ?? createdAt;
  const base = {
    taskId,
    createdAt,
    lastUpdatedAt,
    ttlMs: null as number | null,
    pollIntervalMs: 2000,
  };

  // Read the live Workflow instance status for active tasks so tasks/get
  // reflects the real instance (taskId is the Workflow instance ID). The DB
  // row remains the source of truth for business meaning.
  let workflowInstanceStatus: string | null = null;
  if (!TERMINAL_STATUSES.has(row.status)) {
    try {
      const instance = await deps.workflow.get(taskId);
      const live = await instance.status();
      workflowInstanceStatus =
        typeof live.status === "string" ? live.status : null;
      if (live.status === "errored" || live.status === "terminated") {
        return {
          ...base,
          status: "failed",
          statusMessage:
            row.reason ??
            "The report workflow stopped unexpectedly. Start a new report.",
          error: {
            code: -32603,
            message:
              "The report workflow stopped unexpectedly. Start a new report.",
          },
        };
      }
    } catch {
      // No instance status available; fall back to the row.
    }
  }

  switch (row.status) {
    case "queued":
    case "running": {
      const total = Number(row.page_count ?? 0);
      const done = Number(row.pages_done ?? 0);
      const progress =
        total > 0 ? ` (${done}/${total} pages)` : "";
      const step = row.current_step || "The report is running.";
      return {
        ...base,
        status: "working",
        statusMessage: `${step}${progress}`,
      };
    }
    case "awaiting_approval": {
      const total = Number(row.page_count ?? 0);
      const done = Number(row.pages_done ?? 0);
      const progress = total > 0 ? ` (${done}/${total} pages done)` : "";
      return {
        ...base,
        status: "working",
        statusMessage:
          `Waiting for an admin to approve the report.${progress}`,
      };
    }
    case "awaiting_confirmation":
      return {
        ...base,
        status: "input_required",
        statusMessage:
          workflowInstanceStatus === "waiting"
            ? "Confirm the report range (workflow waiting)."
            : "Confirm the report range.",
        inputRequests: {
          [REPORT_CONFIRMATION_KEY]: confirmationInputRequest(row),
        },
      };
    case "published": {
      const reportStatus = await getReportStatus(
        deps.tenantDb,
        deps.tenant,
        deps.workflow,
        taskId
      );
      return {
        ...base,
        status: "completed",
        statusMessage: "The report is published.",
        result: {
          content: [{ type: "text", text: publishedReportText(reportStatus) }],
          structuredContent: {
            ...reportStatus,
            isError: false,
            cacheScope: "private",
          },
          isError: false,
        },
      };
    }
    case "refused": {
      const reason = row.reason ?? "The report was refused.";
      return {
        ...base,
        status: "completed",
        statusMessage: "The report was refused.",
        // Business refusals (no orders, page cap, approval timeout, lost
        // approval authority) are tool results with isError: true, not
        // JSON-RPC failures.
        result: {
          content: [{ type: "text", text: `The sales report was refused: ${reason}` }],
          structuredContent: {
            run_id: taskId,
            status: "refused",
            reason,
            isError: true,
          },
          isError: true,
        },
      };
    }
    case "failed": {
      const message = row.reason ?? "The report failed.";
      return {
        ...base,
        status: "failed",
        statusMessage: message,
        error: {
          code: -32603,
          message,
        },
      };
    }
    case "cancelled":
      return {
        ...base,
        status: "cancelled",
        statusMessage:
          row.cancel_reason ?? row.reason ?? "The task was cancelled.",
      };
    default:
      return {
        ...base,
        status: "working",
        statusMessage: "The task is working.",
      };
  }
}

/**
 * Project a just-created report run into a task view for the tool result.
 * Throws a protocol error if the run row is missing.
 */
export async function projectTaskForRun(
  deps: TasksDeps,
  taskId: string
): Promise<TaskView> {
  const row = await loadTaskRow(deps, taskId);
  if (!row) {
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      `Report run '${taskId}' was not created.`
    );
  }
  return projectTask(deps, taskId, row);
}

// ----------------------------------------------------------------------------
// tasks/update handling for the confirmation input request
// ----------------------------------------------------------------------------

interface ConfirmationResponse {
  action: "accept" | "decline" | "cancel";
  content?: unknown;
}

function parseConfirmationResponse(value: unknown): ConfirmationResponse | null {
  if (
    typeof value !== "object" ||
    value === null ||
    !("action" in value)
  ) {
    return null;
  }
  const action = (value as { action: unknown }).action;
  if (action !== "accept" && action !== "decline" && action !== "cancel") {
    return null;
  }
  return {
    action,
    content: (value as { content?: unknown }).content,
  };
}

// After the range is confirmed, start the Workflow instance for the run.
async function startReportWorkflow(
  deps: TasksDeps,
  taskId: string
): Promise<void> {
  const row = await loadTaskRow(deps, taskId);
  if (!row || row.status !== "queued" || !row.range_from || !row.range_to) {
    return;
  }
  const requestId = crypto.randomUUID();
  await deps.workflow.create({
    id: taskId,
    params: {
      version: 1,
      orgId: row.org_id,
      userId: row.created_by,
      requestId,
      runId: taskId,
      from: row.range_from,
      to: row.range_to,
    },
  });
}

// ----------------------------------------------------------------------------
// Handlers
// ----------------------------------------------------------------------------

async function handleGetTask(
  params: { taskId: string },
  deps: TasksDeps
): Promise<TaskView> {
  const row = await ensureTaskVisible(deps, params.taskId);
  return projectTask(deps, params.taskId, row);
}

async function handleUpdateTask(
  params: { taskId: string },
  inputResponses: Record<string, unknown>,
  deps: TasksDeps
): Promise<void> {
  const row = await ensureTaskVisible(deps, params.taskId);

  // Only the task creator can answer input requests. A removed creator was
  // already handled by ensureTaskVisible (the task is cancelled, so the
  // response is ignored and never continues the task).
  if (row.created_by !== deps.tenant.userId) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "Only the task creator can update a task."
    );
  }

  // The confirmation input request is only outstanding while the row is
  // awaiting_confirmation. For unknown, stale or already-answered keys the
  // spec says to ignore the response and still acknowledge.
  if (row.status !== "awaiting_confirmation") {
    return;
  }

  let action: "accept" | "decline" | "cancel" | null = null;
  for (const [key, value] of Object.entries(inputResponses)) {
    if (key !== REPORT_CONFIRMATION_KEY) continue; // ignore unknown keys
    const response = parseConfirmationResponse(value);
    if (!response) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Invalid input response for '${key}'.`
      );
    }
    const content = response.content as { confirm?: unknown } | undefined;
    if (response.action === "accept" && content?.confirm === false) {
      action = "decline";
    } else {
      action = response.action;
    }
  }

  if (action === null) {
    // No response for the outstanding key: ignore and acknowledge.
    return;
  }

  if (action === "accept") {
    // Confirm the range and let the Workflow continue. The Workflow
    // instance was created when the task was started (task-based path), so
    // signal it; fall back to creating the instance for older rows that
    // have no running instance yet.
    const confirmed = await confirmReportRange(
      deps.tenantDb,
      deps.tenant,
      params.taskId
    );
    if (confirmed) {
      try {
        const instance = await deps.workflow.get(params.taskId);
        await instance.sendEvent({
          type: REPORT_RANGE_CONFIRMED_EVENT,
          payload: { confirmed: true },
        });
      } catch {
        // No live instance to signal (legacy row or instance already gone):
        // start the Workflow now that the row is queued.
        await startReportWorkflow(deps, params.taskId);
      }
    }
    return;
  }

  // decline or cancel: the task is cancelled.
  await cancelReport(
    deps.tenantDb,
    deps.tenant,
    params.taskId,
    "The report range was not confirmed, so the task was cancelled."
  );
  // Stop the waiting Workflow instance too; the DB row is the source of truth.
  try {
    const instance = await deps.workflow.get(params.taskId);
    await instance.terminate();
  } catch {
    // Best-effort cleanup only: the row is already cancelled.
  }
}

async function handleCancelTask(
  params: { taskId: string },
  deps: TasksDeps
): Promise<void> {
  const row = await ensureTaskVisible(deps, params.taskId);

  // The creator or a current company admin may cancel.
  if (row.created_by !== deps.tenant.userId && deps.tenant.role !== "admin") {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "Only the task creator or a company admin can cancel a task."
    );
  }

  await cancelReport(
    deps.tenantDb,
    deps.tenant,
    params.taskId,
    "The task was cancelled."
  );

  // Cancellation is cooperative: terminate the Workflow instance if the
  // run has one. The report row is the source of truth.
  try {
    const instance = await deps.workflow.get(params.taskId);
    await instance.terminate();
  } catch {
    // Best-effort cleanup only: the row is already cancelled.
  }
}

// ----------------------------------------------------------------------------
// Installation
// ----------------------------------------------------------------------------

export function installTasksHandlers(
  server: McpServer,
  deps: TasksDeps
): void {
  // Advertise the extension in server capabilities (server/discover).
  server.server.registerCapabilities({
    extensions: { [TASKS_EXTENSION_ID]: {} },
  });

  // Method-level registration lives on the underlying Protocol (Server).
  // The three-argument form registers the custom method names; the SDK's
  // tasks-extension gate lets them through on the 2026-07-28 era.
  const protocol = server.server;

  protocol.assertCanSetRequestHandler("tasks/get");
  protocol.setRequestHandler(
    "tasks/get",
    { params: TaskIdParamsSchema },
    async (params: z.infer<typeof TaskIdParamsSchema>, ctx) => {
      requireTasksCapability(ctx);
      const task = await handleGetTask(params, deps);
      return { resultType: "complete", ...task };
    }
  );

  protocol.assertCanSetRequestHandler("tasks/update");
  protocol.setRequestHandler(
    "tasks/update",
    { params: UpdateTaskParamsSchema },
    async (params: z.infer<typeof UpdateTaskParamsSchema>, ctx) => {
      requireTasksCapability(ctx);
      // The SDK lifted the reserved retry field `inputResponses` onto the
      // request context before validation. Entries it dropped were not bare
      // response objects, so they are ignored along with unknown keys.
      const inputResponses = (ctx.mcpReq.inputResponses ?? {}) as Record<
        string,
        unknown
      >;
      await handleUpdateTask(params, inputResponses, deps);
      return { resultType: "complete" };
    }
  );

  protocol.assertCanSetRequestHandler("tasks/cancel");
  protocol.setRequestHandler(
    "tasks/cancel",
    { params: CancelTaskParamsSchema },
    async (params: z.infer<typeof CancelTaskParamsSchema>, ctx) => {
      requireTasksCapability(ctx);
      await handleCancelTask(params, deps);
      return { resultType: "complete" };
    }
  );
}
