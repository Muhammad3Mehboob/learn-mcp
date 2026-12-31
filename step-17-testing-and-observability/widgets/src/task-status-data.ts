// Pure data helpers for the TaskStatus widget.
//
// generate_sales_report can answer with a task handle (when the client
// declared the MCP Tasks extension): the tool result is the task object
// with resultType "task". While the task runs, the widget asks the server
// for get_report_status with the taskId as the run_id, so it can show
// progress and then the finished report. Tool results are untrusted data:
// every field is checked before it is rendered.
import { firstText, isRecord, parseJsonRecord } from "./result";

export interface TaskView {
  taskId: string;
  status: string;
  statusMessage?: string;
  inputRequests?: Record<string, unknown>;
  result?: unknown;
}

export interface ReportMonthlyTotal {
  month: string;
  total_cents: number;
  order_count: number;
}

export interface ReportNamedTotal {
  name: string;
  total_cents: number;
  order_count?: number;
  units?: number;
}

export interface ReportSummaryData {
  total_cents: number;
  order_count: number;
  monthly: ReportMonthlyTotal[];
  top_products: ReportNamedTotal[];
  top_customers: ReportNamedTotal[];
}

export interface ReportStatusData {
  status: string;
  current_step: string;
  reason: string | null;
  finished: boolean;
  order_count: number | null;
  pages_done: number | null;
  pages_total: number | null;
  summary: ReportSummaryData | null;
  from: string | null;
  to: string | null;
}

export type TaskStatusData =
  | { kind: "task"; task: TaskView }
  | { kind: "report"; report: ReportStatusData }
  | { kind: "error"; message: string };

export const INVALID_TASK_STATUS_MESSAGE =
  "Could not read the sales report task. Please try again.";

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value
    : undefined;
}

function optionalNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseMonthly(value: unknown): ReportMonthlyTotal[] {
  if (!Array.isArray(value)) return [];
  const out: ReportMonthlyTotal[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.month !== "string") continue;
    const total_cents = asNumber(item.total_cents);
    const order_count = asNumber(item.order_count);
    if (total_cents === null || order_count === null) continue;
    out.push({ month: item.month, total_cents, order_count });
  }
  return out;
}

function parseNamedTotals(value: unknown): ReportNamedTotal[] {
  if (!Array.isArray(value)) return [];
  const out: ReportNamedTotal[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.name !== "string") continue;
    const total_cents = asNumber(item.total_cents);
    if (total_cents === null) continue;
    const row: ReportNamedTotal = { name: item.name, total_cents };
    const order_count = asNumber(item.order_count);
    const units = asNumber(item.units);
    if (order_count !== null) row.order_count = order_count;
    if (units !== null) row.units = units;
    out.push(row);
  }
  return out;
}

function parseSummary(value: unknown): ReportSummaryData | null {
  if (!isRecord(value)) return null;
  const total_cents = asNumber(value.total_cents);
  const order_count = asNumber(value.order_count);
  if (total_cents === null || order_count === null) return null;
  return {
    total_cents,
    order_count,
    monthly: parseMonthly(value.monthly),
    top_products: parseNamedTotals(value.top_products),
    top_customers: parseNamedTotals(value.top_customers),
  };
}

const TERMINAL_REPORT_STATUSES = new Set([
  "published",
  "refused",
  "failed",
  "cancelled",
]);

// Read a report status from a GetReportStatusResult-shaped record.
function parseReportStatusValue(value: unknown): ReportStatusData | null {
  if (!isRecord(value) || typeof value.status !== "string") return null;
  const status = value.status;
  const finished =
    value.finished === true || TERMINAL_REPORT_STATUSES.has(status);
  return {
    status,
    current_step:
      typeof value.current_step === "string" ? value.current_step : "",
    reason: optionalNullableString(value.reason),
    finished,
    order_count: asNumber(value.order_count),
    pages_done: asNumber(value.pages_done),
    pages_total: asNumber(value.pages_total),
    summary: parseSummary(value.summary),
    from: optionalNullableString(value.from),
    to: optionalNullableString(value.to),
  };
}

// Read a get_report_status tool result: structuredContent first, then a
// JSON object in the text content.
export function parseReportStatusFromResult(result: unknown): ReportStatusData | null {
  if (!isRecord(result)) return null;
  const structured = result.structuredContent;
  if (isRecord(structured)) {
    const parsed = parseReportStatusValue(structured);
    if (parsed) return parsed;
  }
  const text = firstText(result.content);
  if (text !== null) {
    const parsedJson = parseJsonRecord(text);
    if (parsedJson) {
      const parsed = parseReportStatusValue(parsedJson);
      if (parsed) return parsed;
    }
  }
  return null;
}

// Parse a task-augmented tools/call result ({ resultType: "task", ...task })
// or, failing that, a get_report_status result.
export function parseTaskResult(params: unknown): TaskStatusData {
  const result = isRecord(params) ? params : {};

  if (result.resultType === "task" || typeof result.taskId === "string") {
    const taskId = typeof result.taskId === "string" ? result.taskId : null;
    if (!taskId) {
      return { kind: "error", message: INVALID_TASK_STATUS_MESSAGE };
    }
    const inputRequests =
      isRecord(result.inputRequests) ? result.inputRequests : undefined;
    return {
      kind: "task",
      task: {
        taskId,
        status:
          typeof result.status === "string" ? result.status : "working",
        statusMessage: optionalString(result.statusMessage),
        inputRequests,
        result: result.result,
      },
    };
  }

  const report = parseReportStatusFromResult(result);
  if (report) return { kind: "report", report };
  return { kind: "error", message: INVALID_TASK_STATUS_MESSAGE };
}

// The message of the first input request, when the task is waiting for
// input (for example the range-confirmation elicitation form).
export function taskInputRequestMessage(task: TaskView): string | null {
  if (!task.inputRequests || typeof task.inputRequests !== "object") return null;
  for (const key of Object.keys(task.inputRequests)) {
    const request = (task.inputRequests as Record<string, unknown>)[key];
    if (isRecord(request) && isRecord(request.params)) {
      const message = (request.params as Record<string, unknown>).message;
      if (typeof message === "string" && message.trim() !== "") return message;
    }
  }
  return null;
}
