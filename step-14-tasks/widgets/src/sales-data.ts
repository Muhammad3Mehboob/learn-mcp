// Pure data helpers for the SalesChart widget.
//
// get_sales_summary returns rows whose columns depend on group_by:
//   month:    month, total_cents, order_count
//   product:  product, sku, category, revenue_cents, units_sold
//   customer: customer, city, order_count, total_cents
// The widget reads structuredContent (falling back to JSON text content) and
// normalizes each variant into one chart-row shape. Raw values are only ever
// rendered as React text.
import { formatCents, formatMonthLabel, pluralize } from "./format";
import {
  asFiniteNumber,
  firstText,
  isRecord,
  parseJsonRecord,
} from "./result";

export type SalesGroupBy = "month" | "product" | "customer";

export interface ChartRow {
  key: string;
  label: string;
  detail: string | null;
  valueCents: number;
  meta: string;
}

export interface SalesSummaryData {
  groupBy: SalesGroupBy;
  rows: ChartRow[];
  count: number;
  truncated?: number;
}

export type SalesResult =
  | { kind: "ready"; data: SalesSummaryData }
  | { kind: "error"; message: string };

export const INVALID_SALES_RESULT_MESSAGE =
  "Could not read the sales summary. It may be too large for this chat; " +
  "ask for a smaller summary (for example, a lower limit).";

export const GROUP_BY_LABELS: Record<SalesGroupBy, string> = {
  month: "by month",
  product: "by product",
  customer: "by customer",
};

function isGroupBy(value: unknown): value is SalesGroupBy {
  return value === "month" || value === "product" || value === "customer";
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function parseRow(
  groupBy: SalesGroupBy,
  value: unknown,
  index: number
): ChartRow | null {
  if (!isRecord(value)) return null;

  if (groupBy === "month") {
    const month = optionalString(value.month);
    const total = asFiniteNumber(value.total_cents);
    if (month === null || total === null) return null;
    const orders = asFiniteNumber(value.order_count);
    return {
      key: `${index}-month`,
      label: formatMonthLabel(month),
      detail: month,
      valueCents: total,
      meta: orders === null ? "" : pluralize(Math.trunc(orders), "order"),
    };
  }

  if (groupBy === "product") {
    const product = optionalString(value.product);
    const revenue = asFiniteNumber(value.revenue_cents);
    if (product === null || revenue === null) return null;
    const detailParts = [
      optionalString(value.category),
      optionalString(value.sku),
    ].filter((part): part is string => part !== null);
    const units = asFiniteNumber(value.units_sold);
    return {
      key: `${index}-product`,
      label: product,
      detail: detailParts.length > 0 ? detailParts.join(" · ") : null,
      valueCents: revenue,
      meta: units === null ? "" : pluralize(Math.trunc(units), "unit"),
    };
  }

  const customer = optionalString(value.customer);
  const total = asFiniteNumber(value.total_cents);
  if (customer === null || total === null) return null;
  const orders = asFiniteNumber(value.order_count);
  return {
    key: `${index}-customer`,
    label: customer,
    detail: optionalString(value.city),
    valueCents: total,
    meta: orders === null ? "" : pluralize(Math.trunc(orders), "order"),
  };
}

function parseSalesData(value: unknown): SalesSummaryData | null {
  if (!isRecord(value) || !isGroupBy(value.group_by)) return null;
  if (!Array.isArray(value.rows)) return null;

  const groupBy = value.group_by;
  const rows: ChartRow[] = [];
  for (let index = 0; index < value.rows.length; index += 1) {
    const row = parseRow(groupBy, value.rows[index], index);
    // Skip a malformed row rather than failing the whole chart; if none of the
    // rows parse, the container is not a sales summary we understand.
    if (row) rows.push(row);
  }
  if (value.rows.length > 0 && rows.length === 0) return null;

  const truncated = asFiniteNumber(value.truncated);
  return {
    groupBy,
    rows,
    count: rows.length,
    ...(truncated !== null && truncated > 0
      ? { truncated: Math.trunc(truncated) }
      : {}),
  };
}

export function parseSalesResult(params: unknown): SalesResult {
  const result = isRecord(params) ? params : {};

  if (result.isError === true) {
    return {
      kind: "error",
      message:
        firstText(result.content) ??
        "Could not load the sales summary. Please try again.",
    };
  }

  if (result.structuredContent !== undefined) {
    const parsed = parseSalesData(result.structuredContent);
    if (parsed) return { kind: "ready", data: parsed };
  }

  const text = firstText(result.content);
  const parsed = text !== null ? parseJsonRecord(text) : null;
  if (parsed) {
    const data = parseSalesData(parsed);
    if (data) return { kind: "ready", data };
  }

  return { kind: "error", message: INVALID_SALES_RESULT_MESSAGE };
}

export function formatRowValue(row: ChartRow): string {
  return formatCents(row.valueCents);
}
