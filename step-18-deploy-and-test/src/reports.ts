import { z } from "zod";
import { SafeToolError } from "./safety";
import type { TenantContext, TenantDb } from "./tenant";
import { withSpan } from "./observability";
import { resourceNamesFor, type DeploymentMode } from "./deployment";

// ============================================================================
// Step 18: sales reports driven by a Cloudflare Workflow
// ============================================================================
//
// This file holds the schemas, constants and per-request tool logic. The
// Workflow itself lives in report-workflow.ts. The report is stored in Neon
// (reports, report_run_orders and report_pages) with forced row-level security,
// so it stays readable after Cloudflare expires the Workflow's instance state.

export const REPORT_PAGE_SIZE = 100;
// 500 pages x 100 orders = 50,000 orders. Five fixed steps plus 500 page steps
// stays well below the Workers Free limit of 1,024 steps per Workflow.
export const REPORT_MAX_PAGES = 500;
export const REPORT_MAX_ORDERS = REPORT_PAGE_SIZE * REPORT_MAX_PAGES;
export const REPORT_APPROVAL_TIMEOUT = "7 days";
export const REPORT_APPROVAL_EVENT = "report-approved";
// Sent by tasks/update when the creator confirms a wide range. The Workflow
// waits for this when the run was created as awaiting_confirmation.
export const REPORT_RANGE_CONFIRMED_EVENT = "report-range-confirmed";
// Workflow names are unique per Cloudflare account. Config and runtime derive
// them from the same deployment-mode table; this constant stays the production
// default for existing callers and tests.
export function reportWorkflowNameFor(mode: DeploymentMode): string {
  return resourceNamesFor(mode).workflowName;
}
export const REPORT_WORKFLOW_NAME = reportWorkflowNameFor("production");
export const REPORT_MAX_REASON = 500;
// A closed month range may span up to 24 months (so an 18-month example
// works); a span over 12 months needs the Tasks input confirmation.
export const REPORT_MAX_RANGE_MONTHS = 24;
export const REPORT_MAX_CONFIRMATION_SPAN_MONTHS = 12;
// InputRequests key of the elicitation/create form that confirms a range
// wider than 12 months.
export const REPORT_CONFIRMATION_KEY = "confirm_report_range";

export const REPORT_STATUSES = [
  "queued",
  "running",
  "awaiting_confirmation",
  "awaiting_approval",
  "published",
  "refused",
  "failed",
  "cancelled",
] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

// ----------------------------------------------------------------------------
// Workflow parameters and approval payload
// ----------------------------------------------------------------------------

const REPORT_MONTH_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/;

export const ReportWorkflowParamsSchema = z
  .object({
    version: z.literal(1),
    // The tenant envelope captured from the verified request. Workflow steps
    // re-check these against D1; they are never taken from model input.
    orgId: z.string().trim().min(1).max(200),
    userId: z.string().trim().min(1).max(200),
    requestId: z.string().trim().min(1).max(200),
    runId: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/),
    year: z.number().int().min(2000).max(2100).optional(),
    from: z.string().regex(REPORT_MONTH_REGEX).optional(),
    to: z.string().regex(REPORT_MONTH_REGEX).optional(),
  })
  .strict()
  .superRefine((params, ctx) => {
    if (params.year !== undefined && (params.from !== undefined || params.to !== undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["year"],
        message: "Provide either year or from/to, not both.",
      });
      return;
    }
    if (params.year === undefined && (params.from === undefined || params.to === undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["from"],
        message: "Provide year, or both from and to.",
      });
      return;
    }
    if (params.from !== undefined && params.to !== undefined) {
      if (params.from > params.to) {
        ctx.addIssue({
          code: "custom",
          path: ["from"],
          message: "The report range from must not be after to.",
        });
        return;
      }
      const count = reportMonthCount(params.from, params.to);
      if (count > REPORT_MAX_RANGE_MONTHS) {
        ctx.addIssue({
          code: "custom",
          path: ["from"],
          message: `The report range may span at most ${REPORT_MAX_RANGE_MONTHS} months.`,
        });
      }
    }
  });

export type ReportWorkflowParams = z.infer<typeof ReportWorkflowParamsSchema>;

// A report run is either year-based (start_sales_report fallback) or
// range-based (generate_sales_report with from/to).
export type ReportWorkflowRange =
  | { kind: "year"; year: number }
  | { kind: "range"; from: string; to: string };

export function reportWorkflowRange(
  params: ReportWorkflowParams
): ReportWorkflowRange {
  if (params.year !== undefined) {
    return { kind: "year", year: params.year };
  }
  return {
    kind: "range",
    from: params.from as string,
    to: params.to as string,
  };
}

// Half-open date bounds for the Workflow's freeze query: the first day of
// `from` (or of the year) up to (but not including) the first day after `to`.
export function reportDateBounds(params: ReportWorkflowParams): {
  start: string;
  end: string;
} {
  if (params.year !== undefined) {
    return { start: `${params.year}-01-01`, end: `${params.year + 1}-01-01` };
  }
  return {
    start: reportRangeStart(params.from as string),
    end: reportRangeEnd(params.to as string),
  };
}

// ----------------------------------------------------------------------------
// Month helpers for the from/to range input
// ----------------------------------------------------------------------------

export function isReportMonth(value: unknown): value is string {
  return typeof value === "string" && REPORT_MONTH_REGEX.test(value);
}

export function parseReportMonth(
  value: string
): { year: number; month: number } | null {
  const match = /^(\d{4})-(\d{2})$/.exec(value);
  if (!match) return null;
  return { year: Number(match[1]), month: Number(match[2]) };
}

export function reportMonthCount(from: string, to: string): number {
  const start = parseReportMonth(from);
  const end = parseReportMonth(to);
  if (!start || !end) {
    throw new Error("invalid report month");
  }
  return (end.year * 12 + end.month) - (start.year * 12 + start.month) + 1;
}

// "YYYY-MM" -> "YYYY-MM-01"
export function reportRangeStart(from: string): string {
  return `${from}-01`;
}

// The first day after the `to` month.
export function reportRangeEnd(to: string): string {
  const parsed = parseReportMonth(to);
  if (!parsed) {
    throw new Error("invalid report month");
  }
  if (parsed.month === 12) {
    return `${parsed.year + 1}-01-01`;
  }
  return `${parsed.year}-${String(parsed.month + 1).padStart(2, "0")}-01`;
}

export const ReportApprovalPayloadSchema = z
  .object({
    approvedBy: z.string().trim().min(1).max(200),
  })
  .strict();

export type ReportApprovalPayload = z.infer<typeof ReportApprovalPayloadSchema>;

// ----------------------------------------------------------------------------
// Tool schemas
// ----------------------------------------------------------------------------

const RunIdInput = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/)
  .describe("The run_id returned by start_sales_report.");

export const StartSalesReportInput = z
  .object({
    year: z
      .number()
      .int()
      .min(2000)
      .max(2100)
      .optional()
      .describe(
        "Calendar year to report, from 2000 to 2100. Defaults to the current UTC year."
      ),
  })
  .strict();

export const StartSalesReportOutput = z.object({
  run_id: z.string(),
  status: z.literal("queued"),
  year: z.number().int(),
});

export const GetReportStatusInput = z
  .object({
    run_id: RunIdInput,
  })
  .strict();

export const ReportMonthlyTotalSchema = z.object({
  month: z.string(),
  total_cents: z.number().int().nonnegative(),
  order_count: z.number().int().nonnegative(),
});

export const ReportProductTotalSchema = z.object({
  product_id: z.string(),
  name: z.string(),
  revenue_cents: z.number().int().nonnegative(),
  units: z.number().int().nonnegative(),
});

export const ReportCustomerTotalSchema = z.object({
  customer_id: z.string(),
  name: z.string(),
  revenue_cents: z.number().int().nonnegative(),
  order_count: z.number().int().nonnegative(),
});

export const ReportSummarySchema = z.object({
  total_cents: z.number().int().nonnegative(),
  order_count: z.number().int().nonnegative(),
  monthly: z.array(ReportMonthlyTotalSchema),
  top_products: z.array(ReportProductTotalSchema),
  top_customers: z.array(ReportCustomerTotalSchema),
});

export const GetReportStatusOutput = z.object({
  run_id: z.string(),
  status: z.enum(REPORT_STATUSES),
  year: z.number().int(),
  current_step: z.string(),
  pages_done: z.number().int().nonnegative(),
  pages_total: z.number().int().nonnegative(),
  order_count: z.number().int().nonnegative().nullable(),
  finished: z.boolean(),
  failed_step: z.string().nullable(),
  reason: z.string().nullable(),
  summary: ReportSummarySchema.nullable(),
  from: z.string().nullable(),
  to: z.string().nullable(),
});

export type ReportSummary = z.infer<typeof ReportSummarySchema>;
export type GetReportStatusResult = z.infer<typeof GetReportStatusOutput>;

// ----------------------------------------------------------------------------
// generate_sales_report input: an optional closed month range
// ----------------------------------------------------------------------------

export const GenerateSalesReportInput = z
  .object({
    from: z
      .string()
      .regex(REPORT_MONTH_REGEX)
      .optional()
      .describe("First month of the report range, as YYYY-MM."),
    to: z
      .string()
      .regex(REPORT_MONTH_REGEX)
      .optional()
      .describe("Last month of the report range, as YYYY-MM."),
  })
  .strict();

export type GenerateSalesReportInputArgs = z.infer<typeof GenerateSalesReportInput>;

// Resolve the optional from/to into a closed range. With neither, the
// current UTC year is used (a 12-month range).
export function resolveReportRangeInput(
  args: { from?: string; to?: string }
): { from: string; to: string } {
  let from = args.from;
  let to = args.to;
  if (from === undefined && to === undefined) {
    const now = new Date();
    const year = now.getUTCFullYear();
    from = `${year}-01`;
    to = `${year}-12`;
  }
  if (from === undefined || to === undefined) {
    throw new SafeToolError(
      "Provide both from and to (YYYY-MM), or neither."
    );
  }
  if (from > to) {
    throw new SafeToolError("The report range from must not be after to.");
  }
  if (reportMonthCount(from, to) > REPORT_MAX_RANGE_MONTHS) {
    throw new SafeToolError(
      `The report range may span at most ${REPORT_MAX_RANGE_MONTHS} months.`
    );
  }
  return { from, to };
}

export const ApproveReportInput = z
  .object({
    run_id: RunIdInput,
  })
  .strict();

export const ApproveReportOutput = z.object({
  run_id: z.string(),
  approval_sent: z.literal(true),
});

export const ReportMonthlyBucketSchema = z.object({
  total_cents: z.number().int().nonnegative(),
  order_count: z.number().int().nonnegative(),
});

export const ReportProductBucketSchema = z.object({
  name: z.string(),
  revenue_cents: z.number().int().nonnegative(),
  units: z.number().int().nonnegative(),
});

export const ReportCustomerBucketSchema = z.object({
  name: z.string(),
  revenue_cents: z.number().int().nonnegative(),
  order_count: z.number().int().nonnegative(),
});

export type ReportMonthlyBucket = z.infer<typeof ReportMonthlyBucketSchema>;
export type ReportProductBucket = z.infer<typeof ReportProductBucketSchema>;
export type ReportCustomerBucket = z.infer<typeof ReportCustomerBucketSchema>;

// ----------------------------------------------------------------------------
// Workflow binding surface used by the tools (and by tests with a fake)
// ----------------------------------------------------------------------------

export interface ReportWorkflowInstance {
  status(): Promise<{
    status: string;
    error?: { name: string; message: string };
    output?: unknown;
  }>;
  sendEvent(event: { type: string; payload: unknown }): Promise<void>;
  terminate(): Promise<void>;
}

export interface ReportWorkflow {
  create(options?: {
    id?: string;
    params?: ReportWorkflowParams;
  }): Promise<{ id: string }>;
  get(id: string): Promise<ReportWorkflowInstance>;
}

// ----------------------------------------------------------------------------
// Small safe helpers
// ----------------------------------------------------------------------------

function safeReasonText(reason: string): string {
  return reason.length > REPORT_MAX_REASON
    ? reason.slice(0, REPORT_MAX_REASON)
    : reason;
}

export function emptyMonthlyTotals(year: number): ReportSummary["monthly"] {
  return Array.from({ length: 12 }, (_, index) => ({
    month: `${year}-${String(index + 1).padStart(2, "0")}`,
    total_cents: 0,
    order_count: 0,
  }));
}

function parseJsonValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function asNumber(value: unknown, fallback = 0): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function asSummaryProducts(value: unknown): z.infer<typeof ReportProductTotalSchema>[] {
  const parsed = z.array(ReportProductTotalSchema).safeParse(parseJsonValue(value));
  return parsed.success ? parsed.data : [];
}

function asSummaryCustomers(value: unknown): z.infer<typeof ReportCustomerTotalSchema>[] {
  const parsed = z.array(ReportCustomerTotalSchema).safeParse(parseJsonValue(value));
  return parsed.success ? parsed.data : [];
}

function asSummaryMonthly(value: unknown, year: number): ReportSummary["monthly"] {
  const parsed = z.array(ReportMonthlyTotalSchema).safeParse(parseJsonValue(value));
  if (!parsed.success) return emptyMonthlyTotals(year);
  // Keep the report's full year even if an older row is missing zero months.
  const byMonth = new Map(parsed.data.map((entry) => [entry.month, entry]));
  return emptyMonthlyTotals(year).map(
    (fallback) => byMonth.get(fallback.month) ?? fallback
  );
}

// A failure reason is selected from this fixed list by error name/code or a
// broad timeout check. Raw database and driver messages are never copied into
// the report row or returned to a client.
export function safeWorkflowFailureReason(err: unknown): string {
  const record =
    err && typeof err === "object" ? (err as Record<string, unknown>) : {};
  const name = typeof record.name === "string" ? record.name.toLowerCase() : "";
  const code = typeof record.code === "string" ? record.code.toUpperCase() : "";
  const message =
    err instanceof Error ? err.message.toLowerCase() : "";

  if (name.includes("timeout") || message.includes("timed out")) {
    return "The report step timed out before it could finish.";
  }

  const databaseCodes = new Set([
    "ECONNREFUSED",
    "ECONNRESET",
    "ENOTFOUND",
    "ETIMEDOUT",
    "08000",
    "08001",
    "08003",
    "08006",
    "57P01",
    "57P02",
    "57P03",
    "53300",
  ]);
  if (databaseCodes.has(code)) {
    return "The report database was unavailable while this step ran.";
  }

  return "The report could not be completed because of a server error.";
}

// ----------------------------------------------------------------------------
// Tools: start_sales_report, get_report_status, approve_report
// ----------------------------------------------------------------------------

type ReportStatusRow = {
  run_id: string;
  status: string;
  report_year: number;
  current_step: string;
  failed_step: string | null;
  reason: string | null;
  pages_done: number;
  page_count: number | null;
  order_count: number | null;
  total_cents: string | number | null;
  monthly_totals: unknown;
  product_totals: unknown;
  customer_totals: unknown;
  range_from: string | null;
  range_to: string | null;
  confirmation_key: string | null;
  cancel_reason: string | null;
};

const REPORT_SELECT_COLUMNS = `
  run_id, status, report_year, current_step, failed_step, reason,
  pages_done, page_count, order_count, total_cents,
  monthly_totals, product_totals, customer_totals,
  range_from, range_to, confirmation_key, cancel_reason
`;

function statusLabel(status: string): ReportStatus {
  return (REPORT_STATUSES as readonly string[]).includes(status)
    ? (status as ReportStatus)
    : "failed";
}

/**
 * Create the report row, then start its Workflow by run ID. The tool returns
 * as soon as Cloudflare accepts the instance; it never waits for the report.
 */
export async function startSalesReport(
  tenantDb: TenantDb,
  tenant: TenantContext,
  workflow: ReportWorkflow,
  year?: number
): Promise<{ run_id: string; status: "queued"; year: number }> {
  const reportYear = year ?? new Date().getUTCFullYear();
  if (
    !Number.isInteger(reportYear) ||
    reportYear < 2000 ||
    reportYear > 2100
  ) {
    throw new SafeToolError("The report year must be between 2000 and 2100.");
  }

  const runId = crypto.randomUUID();
  const requestId = crypto.randomUUID();

  await tenantDb.forTenant(tenant, async (tx) => {
    await tx.query(
      `insert into reports (
         org_id, run_id, created_by, report_year, status, current_step
       ) values ($1, $2, $3, $4, 'queued', 'queued')`,
      [tenant.orgId, runId, tenant.userId, reportYear]
    );
  });

  try {
    await withSpan("workflow.create", { workflow: "sales-report", runId }, () =>
      workflow.create({
        id: runId,
        params: {
          version: 1,
          orgId: tenant.orgId,
          userId: tenant.userId,
          requestId,
          runId,
          year: reportYear,
        },
      })
    );
  } catch {
    // The instance did not start, so the row would otherwise stay queued
    // forever. Record a safe failure, then tell the caller to try again.
    await tenantDb
      .forTenant(tenant, async (tx) => {
        await tx.query(
          `update reports
           set status = 'failed',
               current_step = 'failed',
               failed_step = 'start workflow',
               reason = $3,
               updated_at = now()
           where org_id = $1 and run_id = $2 and status = 'queued'`,
          [
            tenant.orgId,
            runId,
            "The report workflow could not be started. Start a new report.",
          ]
        );
      })
      .catch(() => {
        // Preserve the start failure. The status tool will still show queued
        // until a retry of the start call creates a new run.
      });
    throw new SafeToolError(
      "Could not start the report workflow. Please try again."
    );
  }

  return { run_id: runId, status: "queued", year: reportYear };
}

/**
 * Create the report row for a range-based run (generate_sales_report with
 * from/to), then start its Workflow by run ID. The row stores the range, so
 * the status tools can show it and the task layer can confirm the range
 * before the Workflow starts.
 */
export async function startReportRun(
  tenantDb: TenantDb,
  tenant: TenantContext,
  workflow: ReportWorkflow,
  range: { from: string; to: string }
): Promise<{
  run_id: string;
  status: "queued";
  from: string;
  to: string;
}> {
  const runId = crypto.randomUUID();
  const requestId = crypto.randomUUID();
  const reportYear = Number(range.from.slice(0, 4));

  await tenantDb.forTenant(tenant, async (tx) => {
    await tx.query(
      `insert into reports (
         org_id, run_id, created_by, report_year, status, current_step,
         range_from, range_to, range_start, range_end
       ) values ($1, $2, $3, $4, 'queued', 'queued', $5, $6, $7, $8)`,
      [
        tenant.orgId,
        runId,
        tenant.userId,
        reportYear,
        range.from,
        range.to,
        reportRangeStart(range.from),
        reportRangeEnd(range.to),
      ]
    );
  });

  try {
    await withSpan("workflow.create", { workflow: "sales-report", runId }, () =>
      workflow.create({
        id: runId,
        params: {
          version: 1,
          orgId: tenant.orgId,
          userId: tenant.userId,
          requestId,
          runId,
          from: range.from,
          to: range.to,
        },
      })
    );
  } catch {
    await tenantDb
      .forTenant(tenant, async (tx) => {
        await tx.query(
          `update reports
           set status = 'failed',
               current_step = 'failed',
               failed_step = 'start workflow',
               reason = $3,
               updated_at = now()
           where org_id = $1 and run_id = $2 and status = 'queued'`,
          [
            tenant.orgId,
            runId,
            "The report workflow could not be started. Start a new report.",
          ]
        );
      })
      .catch(() => {});
    throw new SafeToolError(
      "Could not start the report workflow. Please try again."
    );
  }

  return { run_id: runId, status: "queued", from: range.from, to: range.to };
}

/**
 * Create a range run that is waiting for the client to confirm the range:
 * the row is stored as awaiting_confirmation with the confirmation input
 * request key set, and no Workflow is started until the range is confirmed.
 */
export async function startReportAwaitingConfirmation(
  tenantDb: TenantDb,
  tenant: TenantContext,
  range: { from: string; to: string }
): Promise<{ run_id: string }> {
  const runId = crypto.randomUUID();
  const reportYear = Number(range.from.slice(0, 4));
  await tenantDb.forTenant(tenant, async (tx) => {
    await tx.query(
      `insert into reports (
         org_id, run_id, created_by, report_year, status, current_step,
         range_from, range_to, range_start, range_end,
         confirmation_key
       ) values ($1, $2, $3, $4, 'awaiting_confirmation',
             'awaiting range confirmation', $5, $6, $7, $8, $9)`,
      [
        tenant.orgId,
        runId,
        tenant.userId,
        reportYear,
        range.from,
        range.to,
        reportRangeStart(range.from),
        reportRangeEnd(range.to),
        REPORT_CONFIRMATION_KEY,
      ]
    );
  });
  return { run_id: runId };
}

/**
 * Move a queued range run into awaiting_confirmation: the client is asked
 * (form elicitation, surfaced as a task input request) to confirm the range
 * before the Workflow starts.
 */
export async function setReportAwaitingConfirmation(
  tenantDb: TenantDb,
  tenant: TenantContext,
  runId: string
): Promise<void> {
  await tenantDb.forTenant(tenant, async (tx) => {
    await tx.query(
      `update reports
       set status = 'awaiting_confirmation',
           current_step = 'awaiting range confirmation',
           confirmation_key = $3,
           updated_at = now()
       where org_id = $1 and run_id = $2 and status = 'queued'`,
      [tenant.orgId, runId, REPORT_CONFIRMATION_KEY]
    );
  });
}

/**
 * Confirm the range of an awaiting_confirmation run and let the Workflow
 * start. Returns false when the row is no longer awaiting_confirmation
 * (for example it was cancelled in the meantime).
 */
export async function confirmReportRange(
  tenantDb: TenantDb,
  tenant: TenantContext,
  runId: string
): Promise<boolean> {
  let confirmed = false;
  await tenantDb.forTenant(tenant, async (tx) => {
    const res = await tx.query(
      `update reports
       set status = 'queued',
           current_step = 'queued',
           confirmation_key = null,
           updated_at = now()
       where org_id = $1 and run_id = $2 and status = 'awaiting_confirmation'
       returning run_id`,
      [tenant.orgId, runId]
    );
    confirmed = (res.rows[0] as { run_id: string } | undefined) !== undefined;
  });
  return confirmed;
}

/**
 * Cancel a run that is still queued or running (or waiting for input) and
 * record why. Business outcomes keep their own terminal status
 * (refused/failed); cancellation is only for explicit cancels and lost
 * authority.
 */
export async function cancelReport(
  tenantDb: TenantDb,
  tenant: TenantContext,
  runId: string,
  reason: string
): Promise<void> {
  const safeReason = trimReportReason(reason);
  await tenantDb.forTenant(tenant, async (tx) => {
    await tx.query(
      `update reports
       set status = 'cancelled',
           current_step = 'cancelled',
           reason = $3,
           cancel_reason = $3,
           confirmation_key = null,
           updated_at = now()
       where org_id = $1
         and run_id = $2
         and status in ('queued', 'running', 'awaiting_confirmation', 'awaiting_approval')`,
      [tenant.orgId, runId, safeReason]
    );
  });
}

/**
 * Read a run's saved status. Any member of the company can check a run in
 * their own company; a run ID from another company looks like a missing one.
 *
 * While the run is active, the Workflow binding's status is also read. The
 * Workflow API does not say which step is current, so that comes from the
 * report row, which each step updates. Terminal statuses live in Neon and
 * survive Cloudflare's instance-state retention window.
 */
export async function getReportStatus(
  tenantDb: TenantDb,
  tenant: TenantContext,
  workflow: ReportWorkflow,
  runId: string
): Promise<GetReportStatusResult> {
  const row = await tenantDb.forTenant(tenant, async (tx) => {
    const res = await tx.query(
      `select ${REPORT_SELECT_COLUMNS}
       from reports
       where org_id = $1 and run_id = $2`,
      [tenant.orgId, runId]
    );
    return (res.rows[0] as ReportStatusRow | undefined) ?? null;
  });

  if (!row) {
    throw new SafeToolError(
      `Report '${runId}' was not found for your company.`
    );
  }

  let status = statusLabel(String(row.status));
  let failedStep = row.failed_step ? String(row.failed_step) : null;
  let reason = row.reason ? String(row.reason).slice(0, REPORT_MAX_REASON) : null;

  const storedActive =
    status === "queued" ||
    status === "running" ||
    status === "awaiting_approval";

  if (storedActive) {
    try {
      const instance = await workflow.get(runId);
      const live = await instance.status();
      if (live.status === "errored" || live.status === "terminated") {
        // The final "mark report failed" step also needs Neon. If Neon was
        // unreachable for that save too, the instance is errored while the row
        // is still active. Report a safe failure from the last saved step.
        status = "failed";
        failedStep =
          row.current_step && row.current_step !== "queued"
            ? String(row.current_step)
            : "workflow";
        reason =
          "The report workflow stopped unexpectedly. Start a new report.";
      }
    } catch {
      // No instance state (for example after Cloudflare's retention period)
      // is not an error: the row above remains the source of truth.
    }
  }

  const finished =
    status === "published" ||
    status === "refused" ||
    status === "failed" ||
    status === "cancelled";

  let summary: ReportSummary | null = null;
  if (
    (status === "awaiting_approval" || status === "published") &&
    row.total_cents !== null &&
    row.order_count !== null
  ) {
    summary = {
      total_cents: asNumber(row.total_cents),
      order_count: asNumber(row.order_count),
      monthly: asSummaryMonthly(row.monthly_totals, Number(row.report_year)),
      top_products: asSummaryProducts(row.product_totals).slice(0, 5),
      top_customers: asSummaryCustomers(row.customer_totals).slice(0, 5),
    };
  }

  // A cancelled run records its reason in cancel_reason.
  if (status === "cancelled" && reason === null && row.cancel_reason) {
    reason = String(row.cancel_reason).slice(0, REPORT_MAX_REASON);
  }

  return {
    run_id: String(row.run_id),
    status,
    year: Number(row.report_year),
    current_step:
      status === "failed" && row.current_step !== "failed"
        ? String(row.current_step)
        : String(row.current_step),
    pages_done: asNumber(row.pages_done),
    pages_total: asNumber(row.page_count),
    order_count:
      row.order_count === null ? null : asNumber(row.order_count),
    finished,
    failed_step: failedStep,
    reason,
    summary,
    from: row.range_from ?? null,
    to: row.range_to ?? null,
  };
}

/**
 * Send the approval event to one run. Only an admin of the run's company can
 * do this, and only while the report is waiting for approval. The event is
 * not trusted by the publish step: it re-checks this approver's D1 role just
 * before publishing.
 */
export async function approveReport(
  tenantDb: TenantDb,
  tenant: TenantContext,
  workflow: ReportWorkflow,
  runId: string
): Promise<{ run_id: string; approval_sent: true }> {
  if (tenant.role !== "admin") {
    throw new SafeToolError(
      "Forbidden: approve_report requires the admin role."
    );
  }

  const row = await tenantDb.forTenant(tenant, async (tx) => {
    const res = await tx.query(
      `select status from reports where org_id = $1 and run_id = $2`,
      [tenant.orgId, runId]
    );
    return (res.rows[0] as { status?: string } | undefined) ?? null;
  });

  if (!row) {
    throw new SafeToolError(
      `Report '${runId}' was not found for your company.`
    );
  }

  const reportStatus = String(row.status);
  if (reportStatus !== "awaiting_approval") {
    if (reportStatus === "published") {
      throw new SafeToolError("That report is already published.");
    }
    if (reportStatus === "refused" || reportStatus === "failed") {
      throw new SafeToolError(
        `That report is already finished as ${reportStatus}; only a report waiting for approval can be approved.`
      );
    }
    throw new SafeToolError(
      "That report is not ready for approval yet. Check get_report_status and try again when it is awaiting approval."
    );
  }

  try {
    const instance = await workflow.get(runId);
    await instance.sendEvent({
      type: REPORT_APPROVAL_EVENT,
      payload: { approvedBy: tenant.userId },
    });
  } catch {
    throw new SafeToolError(
      "Could not send the approval. Check the report status and try again."
    );
  }

  return { run_id: runId, approval_sent: true };
}

// Kept here so the Workflow can truncate any future refusal text the same way.
export function trimReportReason(reason: string): string {
  return safeReasonText(reason);
}
