import { WorkflowEntrypoint } from "cloudflare:workers";
import type {
  WorkflowEvent,
  WorkflowStep,
  WorkflowStepConfig,
} from "cloudflare:workers";
import { z } from "zod";
import {
  REPORT_APPROVAL_EVENT,
  REPORT_APPROVAL_TIMEOUT,
  REPORT_CONFIRMATION_KEY,
  REPORT_MAX_CONFIRMATION_SPAN_MONTHS,
  REPORT_MAX_ORDERS,
  REPORT_PAGE_SIZE,
  REPORT_RANGE_CONFIRMED_EVENT,
  ReportApprovalPayloadSchema,
  ReportCustomerTotalSchema,
  ReportMonthlyTotalSchema,
  ReportProductTotalSchema,
  ReportWorkflowParamsSchema,
  cancelReport,
  confirmReportRange,
  emptyMonthlyTotals,
  reportDateBounds,
  reportMonthCount,
  reportWorkflowRange,
  safeWorkflowFailureReason,
  trimReportReason,
  type ReportWorkflowParams,
} from "./reports";
import {
  createTenantDbFromClient,
  resolveBackgroundTenant,
  type TenantContext,
  type TenantDb,
} from "./tenant";
import { createTenantDbClient } from "./tenant-router";

// ============================================================================
// Step 18: the generate_sales_report Cloudflare Workflow
// ============================================================================
//
// The MCP tools create a reports row and a Workflow instance with the same
// run ID. The Workflow then owns the job:
//
//   1. freeze order list   - copy the year's order IDs (with page numbers) into
//                            report_run_orders in one transaction, so later
//                            inserts cannot shift or duplicate a page
//   2. read orders page N  - aggregate one frozen page in Neon and upsert it
//                            into report_pages (retry-safe)
//   3. combine page totals - sum the saved pages, store the summary and wait
//   4. wait for approval   - step.waitForEvent(report-approved, 7 days)
//   5. publish report      - re-check the starter and approver in D1, then mark
//                            the report published
//
// Any step that exhausts its retries is caught in run(): a separate durable
// step records status = 'failed', the failed step name and a fixed safe reason.
// Expected business outcomes (over the page cap, approval timeout, lost
// membership or admin rights) are recorded as 'refused', not 'failed'.
//
// Every step opens its own tenant-routed Neon client through the Hyperdrive
// binding resolved from D1, and every query runs inside forTenant so forced
// row-level security applies. The workflow never carries records in step
// results: only small counts and references pass between steps.

const STARTER_NOT_MEMBER_REASON =
  "The report was stopped because the user who started it is no longer a member of the company.";
const APPROVER_NOT_ADMIN_REASON =
  "The report was not published because the approving user is no longer an admin of the company.";
const APPROVAL_TIMEOUT_REASON =
  "No approval was received within 7 days, so the report was not published.";
const INVALID_APPROVAL_REASON =
  "The approval could not be verified, so the report was not published.";
const TOO_MANY_ORDERS_REASON =
  "The report year has more than 50,000 orders, which is the report limit.";
const NO_ORDERS_REASON =
  "The report year has no orders to report, so the report was refused.";

const MAX_TOP_ITEMS = 20;
const MAX_FAILED_STEP_LENGTH = 256;

const ProductTotalsSchema = z.array(ReportProductTotalSchema);
const CustomerTotalsSchema = z.array(ReportCustomerTotalSchema);
const MonthlyTotalsSchema = z.array(ReportMonthlyTotalSchema);

export interface ReportWorkflowDeps {
  db: D1Database;
  openTenantDb: (tenant: TenantContext) => Promise<{
    tenantDb: TenantDb;
    close: () => Promise<void>;
  }>;
}

// The small step surface the core run loop needs. Tests pass a fake step that
// can replay saved results, fail a step or deliver an approval event; the class
// below adapts the real WorkflowStep and adds retry/timeout settings.
export interface ReportWorkflowStep {
  do<T>(name: string, callback: () => Promise<T>): Promise<T>;
  waitForEvent<T>(
    name: string,
    options: { type: string; timeout: typeof REPORT_APPROVAL_TIMEOUT }
  ): Promise<{ payload: T }>;
}

type StepStopped = { outcome: "stopped" };

const RETRY_CONFIG: WorkflowStepConfig = {
  // Five retries after the first attempt, starting at 10 seconds and doubling.
  retries: {
    limit: 5,
    delay: "10 seconds",
    backoff: "exponential",
  },
  // A page aggregation is one short SQL query; a hung attempt should time out
  // well before the Workflow's own overall limit.
  timeout: "2 minutes",
};

// ----------------------------------------------------------------------------
// Tenant plumbing
// ----------------------------------------------------------------------------

async function withTenantDb<T>(
  deps: ReportWorkflowDeps,
  tenant: TenantContext,
  fn: (tenantDb: TenantDb) => Promise<T>
): Promise<T> {
  const opened = await deps.openTenantDb(tenant);
  try {
    return await fn(opened.tenantDb);
  } finally {
    await opened.close().catch(() => {});
  }
}

function logWorkflowEvent(fields: Record<string, unknown>): void {
  try {
    console.error(
      JSON.stringify({
        time: new Date().toISOString(),
        ...fields,
      })
    );
  } catch {
    // Logging must never change the Workflow's outcome.
  }
}

/**
 * Re-check the starter's current membership in D1 before a step writes.
 *
 * If the starter has been removed, the run is cancelled in the company's
 * own database (the routing row still resolves) and the step stops. A D1
 * or routing failure throws so the durable step retries.
 */
async function checkStarterMembership(
  params: ReportWorkflowParams,
  deps: ReportWorkflowDeps
): Promise<{ ok: true; tenant: TenantContext } | { ok: false; result: StepStopped }> {
  const authority = await resolveBackgroundTenant(
    { orgId: params.orgId, userId: params.userId },
    deps.db
  );
  if (authority.ok) {
    return { ok: true, tenant: authority.context };
  }
  if (authority.retryable || !authority.tenant) {
    throw new Error("Report tenant authority could not be resolved");
  }
  const cancelledTenant = authority.tenant;
  await withTenantDb(deps, cancelledTenant, (tenantDb) =>
    cancelReport(
      tenantDb,
      cancelledTenant,
      params.runId,
      STARTER_NOT_MEMBER_REASON
    )
  );
  return { ok: false, result: { outcome: "stopped" } };
}

// ----------------------------------------------------------------------------
// Report state transitions (all tenant-scoped and idempotent)
// ----------------------------------------------------------------------------

export async function refuseReport(
  tenantDb: TenantDb,
  tenant: TenantContext,
  runId: string,
  reason: string
): Promise<void> {
  const safeReason = trimReportReason(reason);
  await tenantDb.forTenant(tenant, async (tx) => {
    await tx.query(
      `update reports
       set status = 'refused',
           current_step = 'refused',
           reason = $3,
           updated_at = now()
       where org_id = $1
         and run_id = $2
         and status in ('queued', 'running', 'awaiting_approval')`,
      [tenant.orgId, runId, safeReason]
    );
  });
}

export async function markReportFailed(
  tenantDb: TenantDb,
  tenant: TenantContext,
  runId: string,
  failedStep: string,
  reason: string
): Promise<void> {
  const safeStep = failedStep.slice(0, MAX_FAILED_STEP_LENGTH);
  const safeReason = trimReportReason(reason);
  await tenantDb.forTenant(tenant, async (tx) => {
    await tx.query(
      `update reports
       set status = 'failed',
           current_step = 'failed',
           failed_step = $3,
           reason = $4,
           updated_at = now()
       where org_id = $1
         and run_id = $2
         and status in ('queued', 'running', 'awaiting_approval')`,
      [tenant.orgId, runId, safeStep, safeReason]
    );
  });
}

// ----------------------------------------------------------------------------
// Step 1: freeze the year's orders into pages
// ----------------------------------------------------------------------------

export type FreezeReportResult =
  | { outcome: "ready"; orderCount: number; pageCount: number }
  | { outcome: "waiting_confirmation" }
  | StepStopped;

/**
 * Copy the year's matching order IDs and their page numbers into
 * report_run_orders, and flip snapshot_ready in the same transaction.
 *
 * The single INSERT ... SELECT reads the live orders at one statement snapshot,
 * so orders inserted after this commit are not part of the run. If the step is
 * retried after the transaction commits, snapshot_ready is already true and
 * the saved worklist is reused instead of being built again.
 *
 * Over the cap (500 pages x 100 orders) is a business refusal, not a failure.
 * A year with no orders is also a refusal: there is nothing to report.
 */
export async function freezeReportOrders(
  tenantDb: TenantDb,
  tenant: TenantContext,
  params: ReportWorkflowParams
): Promise<FreezeReportResult> {
  return tenantDb.forTenant(tenant, async (tx) => {
    const reportRes = await tx.query(
      `select status, snapshot_ready, order_count, page_count
       from reports
       where org_id = $1 and run_id = $2
       for update`,
      [tenant.orgId, params.runId]
    );
    const report = reportRes.rows[0];
    if (!report) {
      throw new Error("Report row was not found");
    }
    const status = String(report.status);
    if (status === "awaiting_confirmation") {
      return { outcome: "waiting_confirmation" as const };
    }
    if (status !== "queued" && status !== "running") {
      return { outcome: "stopped" as const };
    }
    if (report.snapshot_ready === true) {
      return {
        outcome: "ready" as const,
        orderCount: Number(report.order_count ?? 0),
        pageCount: Number(report.page_count ?? 0),
      };
    }

    // limit (max + 1) lets the statement tell "exactly at the cap" apart from
    // "one over"; when over, the inserted CTE contributes no rows.
    // The date bounds come from the params (year or from/to range), so a
    // range run freezes only its own months.
    const bounds = reportDateBounds(params);
    const insertedRes = await tx.query(
      `with selected as (
         select o.order_id, o.order_date
         from orders o
         where o.org_id = $1
           and o.order_date >= $3::date
           and o.order_date < $4::date
         order by o.order_date, o.order_id
         limit $5
       ),
       numbered as (
         select order_id,
                row_number() over (order by order_date, order_id) as rn
         from selected
       ),
       inserted as (
         insert into report_run_orders (org_id, run_id, order_id, page_number)
         select $1, $2, order_id, (((rn - 1) / $6::bigint) + 1)::int
         from numbered
         where (select count(*) from selected) <= $7::int
         returning page_number
       )
       select
         (select count(*)::int from selected) as selected_count,
         (select count(distinct page_number)::int from inserted) as page_count`,
      [
        tenant.orgId,
        params.runId,
        bounds.start,
        bounds.end,
        REPORT_MAX_ORDERS + 1,
        REPORT_PAGE_SIZE,
        REPORT_MAX_ORDERS,
      ]
    );
    const insertedRow = insertedRes.rows[0] ?? {};
    const selectedCount = Number(insertedRow.selected_count ?? 0);
    const pageCount = Number(insertedRow.page_count ?? 0);

    if (selectedCount === 0) {
      await tx.query(
        `update reports
         set status = 'refused',
             current_step = 'refused',
             reason = $3,
             updated_at = now()
         where org_id = $1 and run_id = $2 and status in ('queued', 'running')`,
        [tenant.orgId, params.runId, trimReportReason(NO_ORDERS_REASON)]
      );
      return { outcome: "stopped" as const };
    }

    if (selectedCount > REPORT_MAX_ORDERS) {
      await tx.query(
        `update reports
         set status = 'refused',
             current_step = 'refused',
             reason = $3,
             updated_at = now()
         where org_id = $1 and run_id = $2 and status in ('queued', 'running')`,
        [tenant.orgId, params.runId, trimReportReason(TOO_MANY_ORDERS_REASON)]
      );
      return { outcome: "stopped" as const };
    }

    await tx.query(
      `update reports
       set status = 'running',
           current_step = 'freeze order list',
           snapshot_ready = true,
           snapshot_at = now(),
           order_count = $3,
           page_count = $4,
           pages_done = 0,
           updated_at = now()
       where org_id = $1 and run_id = $2 and status in ('queued', 'running')`,
      [tenant.orgId, params.runId, selectedCount, pageCount]
    );
    return {
      outcome: "ready" as const,
      orderCount: selectedCount,
      pageCount,
    };
  });
}

// ----------------------------------------------------------------------------
// Step 2: aggregate one frozen page
// ----------------------------------------------------------------------------

export type PageReportResult =
  | { outcome: "done"; pageNumber: number; pagesDone: number }
  | StepStopped;

/**
 * Compute one page's totals in SQL and upsert them into report_pages.
 *
 * A retry recomputes the same row and overwrites it on the
 * (org_id, run_id, page_number) primary key, so it can never double-count.
 * pages_done is recounted from saved page rows, never incremented.
 *
 * Only order IDs in report_run_orders for this page are read: live orders are
 * joined by frozen ID, never paginated with OFFSET over the current table.
 */
export async function computeReportPage(
  tenantDb: TenantDb,
  tenant: TenantContext,
  params: ReportWorkflowParams,
  pageNumber: number
): Promise<PageReportResult> {
  return tenantDb.forTenant(tenant, async (tx) => {
    const reportRes = await tx.query(
      `select status, snapshot_ready, page_count
       from reports
       where org_id = $1 and run_id = $2
       for update`,
      [tenant.orgId, params.runId]
    );
    const report = reportRes.rows[0];
    if (!report) {
      throw new Error("Report row was not found");
    }
    const status = String(report.status);
    if (status !== "queued" && status !== "running") {
      return { outcome: "stopped" as const };
    }
    if (report.snapshot_ready !== true) {
      throw new Error("Report snapshot is not ready");
    }
    const pageCount = Number(report.page_count ?? 0);
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > pageCount) {
      throw new Error("Report page number is out of range");
    }

    const aggregateRes = await tx.query(
      `with page_orders as (
         select o.order_id, o.order_date, o.customer_id
         from report_run_orders r
         join orders o
           on o.org_id = r.org_id and o.order_id = r.order_id
         where r.org_id = $1
           and r.run_id = $2
           and r.page_number = $3
       ),
       lines as (
         select po.order_id,
                po.order_date,
                po.customer_id,
                coalesce(c.name, po.customer_id) as customer_name,
                oi.product_id,
                coalesce(p.name, oi.product_id) as product_name,
                oi.quantity,
                oi.unit_price_cents
         from page_orders po
         left join order_items oi
           on oi.org_id = $1 and oi.order_id = po.order_id
         left join products p
           on p.org_id = $1 and p.product_id = oi.product_id
         left join customers c
           on c.org_id = $1 and c.customer_id = po.customer_id
       ),
       monthly as (
         select to_char(date_trunc('month', order_date), 'YYYY-MM') as month,
                coalesce(sum(quantity * unit_price_cents), 0)::bigint as total_cents,
                count(distinct order_id)::int as order_count
         from lines
         group by 1
       ),
       products as (
         select product_id,
                product_name,
                coalesce(sum(quantity * unit_price_cents), 0)::bigint as revenue_cents,
                coalesce(sum(quantity), 0)::int as units
         from lines
         where product_id is not null
         group by product_id, product_name
       ),
       customers as (
         select customer_id,
                customer_name,
                coalesce(sum(quantity * unit_price_cents), 0)::bigint as revenue_cents,
                count(distinct order_id)::int as order_count
         from lines
         where customer_id is not null
         group by customer_id, customer_name
       )
       select
         (select count(*)::int from page_orders) as order_count,
         (select count(*)::int from lines where product_id is not null) as line_count,
         coalesce((select sum(quantity * unit_price_cents) from lines), 0)::bigint
           as total_cents,
         coalesce(
           (select jsonb_object_agg(month, jsonb_build_object(
              'total_cents', total_cents,
              'order_count', order_count
            )) from monthly),
           '{}'::jsonb
         ) as monthly,
         coalesce(
           (select jsonb_object_agg(product_id, jsonb_build_object(
              'name', product_name,
              'revenue_cents', revenue_cents,
              'units', units
            )) from products),
           '{}'::jsonb
         ) as products,
         coalesce(
           (select jsonb_object_agg(customer_id, jsonb_build_object(
              'name', customer_name,
              'revenue_cents', revenue_cents,
              'order_count', order_count
            )) from customers),
           '{}'::jsonb
         ) as customers`,
      [tenant.orgId, params.runId, pageNumber]
    );
    const aggregate = aggregateRes.rows[0] ?? {};
    const orderCount = Number(aggregate.order_count ?? 0);
    const lineCount = Number(aggregate.line_count ?? 0);
    const totalCents = String(aggregate.total_cents ?? "0");

    await tx.query(
      `insert into report_pages (
         org_id, run_id, page_number, order_count, line_count,
         total_cents, monthly, products, customers
       ) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb)
       on conflict (org_id, run_id, page_number) do update set
         order_count = excluded.order_count,
         line_count = excluded.line_count,
         total_cents = excluded.total_cents,
         monthly = excluded.monthly,
         products = excluded.products,
         customers = excluded.customers,
         updated_at = now()`,
      [
        tenant.orgId,
        params.runId,
        pageNumber,
        orderCount,
        lineCount,
        totalCents,
        JSON.stringify(aggregate.monthly ?? {}),
        JSON.stringify(aggregate.products ?? {}),
        JSON.stringify(aggregate.customers ?? {}),
      ]
    );

    const stepName = `read orders page ${pageNumber}`;
    const progressRes = await tx.query(
      `update reports
       set pages_done = (
             select count(*)::int from report_pages
             where org_id = $1 and run_id = $2
           ),
           status = 'running',
           current_step = $3,
           updated_at = now()
       where org_id = $1 and run_id = $2 and status in ('queued', 'running')
       returning pages_done`,
      [tenant.orgId, params.runId, stepName]
    );
    const progress = progressRes.rows[0];
    if (!progress) {
      throw new Error("Report progress could not be saved");
    }
    return {
      outcome: "done" as const,
      pageNumber,
      pagesDone: Number(progress.pages_done ?? 0),
    };
  });
}

// ----------------------------------------------------------------------------
// Step 3: combine saved pages into the report summary
// ----------------------------------------------------------------------------

export type CombineReportResult =
  | { outcome: "ready" }
  | StepStopped;

function parseMonthlyMap(
  value: unknown,
  year: number
): z.infer<typeof MonthlyTotalsSchema> {
  const source =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const months = emptyMonthlyTotals(year).map((fallback) => {
    const raw = source[fallback.month];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return fallback;
    }
    const bucket = raw as Record<string, unknown>;
    const total = Number(bucket.total_cents);
    const orders = Number(bucket.order_count);
    return {
      month: fallback.month,
      total_cents:
        Number.isFinite(total) && total >= 0 ? Math.trunc(total) : 0,
      order_count:
        Number.isFinite(orders) && orders >= 0 ? Math.trunc(orders) : 0,
    };
  });
  return MonthlyTotalsSchema.parse(months);
}

/**
 * Sum the page rows in SQL, keep the top products and customers, and save the
 * summary on the reports row. Recomputing from report_pages is idempotent: a
 * retry writes the same summary and changes nothing else.
 */
export async function combineReportPages(
  tenantDb: TenantDb,
  tenant: TenantContext,
  params: ReportWorkflowParams
): Promise<CombineReportResult> {
  return tenantDb.forTenant(tenant, async (tx) => {
    const reportRes = await tx.query(
      `select status, snapshot_ready, page_count
       from reports
       where org_id = $1 and run_id = $2
       for update`,
      [tenant.orgId, params.runId]
    );
    const report = reportRes.rows[0];
    if (!report) {
      throw new Error("Report row was not found");
    }
    const status = String(report.status);
    if (status === "awaiting_approval" || status === "published") {
      // The step committed the summary but its result was not saved before a
      // restart. Re-running it must let the Workflow move on to waiting for
      // approval, not stop as though the report had been refused.
      return { outcome: "ready" as const };
    }
    if (status !== "queued" && status !== "running") {
      return { outcome: "stopped" as const };
    }
    if (report.snapshot_ready !== true) {
      throw new Error("Report snapshot is not ready");
    }
    const pageCount = Number(report.page_count ?? 0);

    const pagesRes = await tx.query(
      `select count(*)::int as pages_saved
       from report_pages
       where org_id = $1 and run_id = $2`,
      [tenant.orgId, params.runId]
    );
    const pagesSaved = Number(pagesRes.rows[0]?.pages_saved ?? 0);
    if (pagesSaved !== pageCount) {
      throw new Error("Report pages are incomplete");
    }

    const combinedRes = await tx.query(
      `with pages as (
         select order_count, total_cents, monthly, products, customers
         from report_pages
         where org_id = $1 and run_id = $2
       ),
       monthly as (
         select e.key as month,
                sum((e.value->>'total_cents')::bigint)::bigint as total_cents,
                sum((e.value->>'order_count')::int)::int as order_count
         from pages p
         cross join lateral jsonb_each(p.monthly) as e(key, value)
         group by e.key
       ),
       products as (
         select e.key as product_id,
                coalesce(max(e.value->>'name'), e.key) as name,
                sum((e.value->>'revenue_cents')::bigint)::bigint as revenue_cents,
                sum((e.value->>'units')::int)::int as units
         from pages p
         cross join lateral jsonb_each(p.products) as e(key, value)
         group by e.key
       ),
       customers as (
         select e.key as customer_id,
                coalesce(max(e.value->>'name'), e.key) as name,
                sum((e.value->>'revenue_cents')::bigint)::bigint as revenue_cents,
                sum((e.value->>'order_count')::int)::int as order_count
         from pages p
         cross join lateral jsonb_each(p.customers) as e(key, value)
         group by e.key
       ),
       top_products as (
         select product_id, name, revenue_cents, units
         from products
         order by revenue_cents desc, product_id
         limit $3
       ),
       top_customers as (
         select customer_id, name, revenue_cents, order_count
         from customers
         order by revenue_cents desc, customer_id
         limit $3
       )
       select
         coalesce(sum(p.total_cents), 0)::bigint as total_cents,
         coalesce(sum(p.order_count), 0)::int as order_count,
         coalesce(
           (select jsonb_object_agg(month, jsonb_build_object(
              'total_cents', total_cents,
              'order_count', order_count
            )) from monthly),
           '{}'::jsonb
         ) as monthly,
         coalesce(
           (select jsonb_agg(jsonb_build_object(
              'product_id', product_id,
              'name', name,
              'revenue_cents', revenue_cents,
              'units', units
            ) order by revenue_cents desc, product_id) from top_products),
           '[]'::jsonb
         ) as products,
         coalesce(
           (select jsonb_agg(jsonb_build_object(
              'customer_id', customer_id,
              'name', name,
              'revenue_cents', revenue_cents,
              'order_count', order_count
            ) order by revenue_cents desc, customer_id) from top_customers),
           '[]'::jsonb
         ) as customers
       from pages p`,
      [tenant.orgId, params.runId, MAX_TOP_ITEMS]
    );
    const combined = combinedRes.rows[0] ?? {};
    const totalCents = Number(combined.total_cents ?? 0);
    const orderCount = Number(combined.order_count ?? 0);
    if (
      !Number.isSafeInteger(totalCents) ||
      totalCents < 0 ||
      !Number.isSafeInteger(orderCount) ||
      orderCount < 0
    ) {
      throw new Error("Report totals are invalid");
    }
    const reportYear = params.year ?? Number((params.from ?? "").slice(0, 4));
    const monthly = parseMonthlyMap(combined.monthly, reportYear);
    const products = ProductTotalsSchema.parse(combined.products ?? []);
    const customers = CustomerTotalsSchema.parse(combined.customers ?? []);

    await tx.query(
      `update reports
       set status = 'awaiting_approval',
           current_step = 'wait for approval',
           total_cents = $3,
           monthly_totals = $4::jsonb,
           product_totals = $5::jsonb,
           customer_totals = $6::jsonb,
           pages_done = (
             select count(*)::int from report_pages
             where org_id = $1 and run_id = $2
           ),
           updated_at = now()
       where org_id = $1 and run_id = $2 and status in ('queued', 'running')`,
      [
        tenant.orgId,
        params.runId,
        String(totalCents),
        JSON.stringify(monthly),
        JSON.stringify(products),
        JSON.stringify(customers),
      ]
    );
    return { outcome: "ready" as const };
  });
}

// ----------------------------------------------------------------------------
// Step 5: publish after approval, re-checking current authority
// ----------------------------------------------------------------------------

export async function publishReport(
  tenantDb: TenantDb,
  tenant: TenantContext,
  params: ReportWorkflowParams,
  approvedBy: string
): Promise<{ outcome: "ready" } | StepStopped> {
  return tenantDb.forTenant(tenant, async (tx) => {
    const reportRes = await tx.query(
      `select status
       from reports
       where org_id = $1 and run_id = $2
       for update`,
      [tenant.orgId, params.runId]
    );
    const report = reportRes.rows[0];
    if (!report) {
      throw new Error("Report row was not found");
    }
    const status = String(report.status);
    if (status === "published") {
      // A retry after the commit sees the published row and succeeds.
      return { outcome: "ready" as const };
    }
    if (status !== "awaiting_approval") {
      return { outcome: "stopped" as const };
    }
    await tx.query(
      `update reports
       set status = 'published',
           current_step = 'published',
           approved_by = $3,
           approved_at = now(),
           published_at = now(),
           updated_at = now()
       where org_id = $1 and run_id = $2 and status = 'awaiting_approval'`,
      [tenant.orgId, params.runId, approvedBy]
    );
    return { outcome: "ready" as const };
  });
}

async function isCurrentAdmin(
  db: D1Database,
  orgId: string,
  userId: string
): Promise<boolean> {
  const row = await db
    .prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
    .bind(userId, orgId)
    .first<{ role: string }>();
  return row?.role === "admin";
}

// ----------------------------------------------------------------------------
// Main run loop (core, testable with a fake step)
// ----------------------------------------------------------------------------

export async function runSalesReportWorkflow(
  params: ReportWorkflowParams,
  step: ReportWorkflowStep,
  deps: ReportWorkflowDeps
): Promise<void> {
  let currentStep = "queued";

  try {
    currentStep = "freeze order list";
    let frozen = await step.do(currentStep, async () => {
      const authority = await checkStarterMembership(params, deps);
      if (!authority.ok) return authority.result;
      return withTenantDb(deps, authority.tenant, (tenantDb) =>
        freezeReportOrders(tenantDb, authority.tenant, params)
      );
    });
    if (frozen.outcome === "stopped") return;
    if (frozen.outcome === "waiting_confirmation") {
      // Task-based wide ranges start the Workflow immediately but hold the
      // row in awaiting_confirmation until the creator confirms the range.
      let confirmationTimedOut = false;
      try {
        await step.waitForEvent("wait for range confirmation", {
          type: REPORT_RANGE_CONFIRMED_EVENT,
          timeout: REPORT_APPROVAL_TIMEOUT,
        });
      } catch {
        confirmationTimedOut = true;
      }
      if (confirmationTimedOut) {
        currentStep = "mark report cancelled";
        await step.do(currentStep, async () => {
          const authority = await checkStarterMembership(params, deps);
          if (!authority.ok) return authority.result;
          return withTenantDb(deps, authority.tenant, async (tenantDb) => {
            await cancelReport(
              tenantDb,
              authority.tenant,
              params.runId,
              "The report range confirmation expired before the report started."
            );
            return { outcome: "stopped" as const };
          });
        });
        return;
      }
      currentStep = "record range confirmation";
      const confirmed = await step.do(currentStep, async () => {
        const authority = await checkStarterMembership(params, deps);
        if (!authority.ok) return authority.result;
        return withTenantDb(deps, authority.tenant, async (tenantDb) => {
          const ok = await confirmReportRange(
            tenantDb,
            authority.tenant,
            params.runId
          );
          if (!ok) {
            const row = await tenantDb.forTenant(authority.tenant, (tx) =>
              tx.query(
                `select status from reports where org_id = $1 and run_id = $2 limit 1`,
                [authority.tenant.orgId, params.runId]
              )
            );
            const status = String(
              (row.rows[0] as { status?: string } | undefined)?.status ?? ""
            );
            if (status === "queued" || status === "running") {
              return { outcome: "ready" as const };
            }
            return { outcome: "stopped" as const };
          }
          return { outcome: "ready" as const };
        });
      });
      if (confirmed.outcome !== "ready") return;

      currentStep = "freeze order list";
      frozen = await step.do(currentStep, async () => {
        const authority = await checkStarterMembership(params, deps);
        if (!authority.ok) return authority.result;
        return withTenantDb(deps, authority.tenant, (tenantDb) =>
          freezeReportOrders(tenantDb, authority.tenant, params)
        );
      });
      if (frozen.outcome !== "ready") return;
    } else if (frozen.outcome !== "ready") {
      return;
    }

    for (let page = 1; page <= frozen.pageCount; page++) {
      currentStep = `read orders page ${page}`;
      const pageResult = await step.do(currentStep, async () => {
        const authority = await checkStarterMembership(params, deps);
        if (!authority.ok) return authority.result;
        return withTenantDb(deps, authority.tenant, (tenantDb) =>
          computeReportPage(tenantDb, authority.tenant, params, page)
        );
      });
      if (pageResult.outcome !== "done") return;
    }

    currentStep = "combine page totals";
    const combined = await step.do(currentStep, async () => {
      const authority = await checkStarterMembership(params, deps);
      if (!authority.ok) return authority.result;
      return withTenantDb(deps, authority.tenant, (tenantDb) =>
        combineReportPages(tenantDb, authority.tenant, params)
      );
    });
    if (combined.outcome !== "ready") return;

    currentStep = "wait for approval";
    let approvalPayload: unknown = null;
    let approvalTimedOut = false;
    try {
      const event = await step.waitForEvent<unknown>(currentStep, {
        type: REPORT_APPROVAL_EVENT,
        timeout: REPORT_APPROVAL_TIMEOUT,
      });
      approvalPayload = event.payload;
    } catch {
      // waitForEvent throws when its timeout elapses with no matching event.
      approvalTimedOut = true;
    }

    if (approvalTimedOut) {
      currentStep = "mark report expired";
      await step.do(currentStep, async () => {
        const authority = await checkStarterMembership(params, deps);
        if (!authority.ok) return authority.result;
        return withTenantDb(deps, authority.tenant, async (tenantDb) => {
          await refuseReport(
            tenantDb,
            authority.tenant,
            params.runId,
            APPROVAL_TIMEOUT_REASON
          );
          return { outcome: "stopped" as const };
        });
      });
      return;
    }

    const parsedApproval = ReportApprovalPayloadSchema.safeParse(approvalPayload);
    if (!parsedApproval.success) {
      currentStep = "mark report refused";
      await step.do(currentStep, async () => {
        const authority = await checkStarterMembership(params, deps);
        if (!authority.ok) return authority.result;
        return withTenantDb(deps, authority.tenant, async (tenantDb) => {
          await refuseReport(
            tenantDb,
            authority.tenant,
            params.runId,
            INVALID_APPROVAL_REASON
          );
          return { outcome: "stopped" as const };
        });
      });
      return;
    }

    const approvedBy = parsedApproval.data.approvedBy;

    currentStep = "publish report";
    await step.do(currentStep, async () => {
      // Authority is checked at the moment of the consequential action, not
      // trusted from when the run started or when the approval was sent.
      const starter = await resolveBackgroundTenant(
        { orgId: params.orgId, userId: params.userId },
        deps.db
      );
      if (!starter.ok) {
        if (starter.retryable || !starter.tenant) {
          throw new Error("Report tenant authority could not be resolved");
        }
        await withTenantDb(deps, starter.tenant, (tenantDb) =>
          cancelReport(
            tenantDb,
            starter.tenant!,
            params.runId,
            STARTER_NOT_MEMBER_REASON
          )
        );
        return { outcome: "stopped" as const };
      }

      const approverIsAdmin = await isCurrentAdmin(
        deps.db,
        params.orgId,
        approvedBy
      );
      if (!approverIsAdmin) {
        await withTenantDb(deps, starter.context, (tenantDb) =>
          refuseReport(
            tenantDb,
            starter.context,
            params.runId,
            APPROVER_NOT_ADMIN_REASON
          )
        );
        return { outcome: "stopped" as const };
      }

      return withTenantDb(deps, starter.context, (tenantDb) =>
        publishReport(tenantDb, starter.context, params, approvedBy)
      );
    });
  } catch (err) {
    const reason = safeWorkflowFailureReason(err);
    const failedStep = currentStep.slice(0, MAX_FAILED_STEP_LENGTH);
    try {
      await step.do("mark report failed", async () => {
        const authority = await resolveBackgroundTenant(
          { orgId: params.orgId, userId: params.userId },
          deps.db
        );
        let failedTenant: TenantContext;
        if (authority.ok) {
          failedTenant = authority.context;
        } else {
          if (authority.retryable || !authority.tenant) {
            throw new Error("Report tenant authority could not be resolved");
          }
          // The starter was removed, but the routing row still resolves, so
          // the failure can still be recorded in the company's own database.
          failedTenant = authority.tenant;
        }
        await withTenantDb(deps, failedTenant, (tenantDb) =>
          markReportFailed(
            tenantDb,
            failedTenant,
            params.runId,
            failedStep,
            reason
          )
        );
      });
    } catch (markErr) {
      logWorkflowEvent({
        event: "sales_report_failure_save_failed",
        orgId: params.orgId,
        runId: params.runId,
        step: failedStep,
      });
      // The report row could not be updated. Let the instance end errored so
      // get_report_status sees the Workflow failure at the last saved step.
      throw markErr;
    }
    logWorkflowEvent({
      event: "sales_report_failed",
      orgId: params.orgId,
      runId: params.runId,
      step: failedStep,
    });
  }
}

// ----------------------------------------------------------------------------
// Worker entrypoint and binding adapter
// ----------------------------------------------------------------------------

export function createReportWorkflowDeps(env: Env): ReportWorkflowDeps {
  return {
    db: env.DB,
    openTenantDb: async (tenant) => {
      const { client } = await createTenantDbClient(tenant, env);
      return {
        tenantDb: createTenantDbFromClient(client),
        close: async () => {
          await client.end().catch(() => {});
        },
      };
    },
  };
}

/**
 * The Workflow class exported from the Worker as GenerateSalesReport.
 *
 * Code outside step callbacks must stay small and deterministic: only the
 * fixed step names and results decide control flow when an instance resumes.
 * The real WorkflowStep is adapted with the retry and timeout config above.
 */
export class GenerateSalesReport extends WorkflowEntrypoint<
  Env,
  ReportWorkflowParams
> {
  async run(
    event: Readonly<WorkflowEvent<ReportWorkflowParams>>,
    step: WorkflowStep
  ): Promise<void> {
    const parsed = ReportWorkflowParamsSchema.safeParse(event.payload);
    if (!parsed.success) {
      // Parameters are written only by start_sales_report; an invalid payload
      // cannot be tied to a company, so fail the instance without leaking it.
      throw new Error("Invalid sales report workflow parameters");
    }

    // The runtime step constrains results to its Serializable mapped type,
    // which TypeScript cannot prove for an unbounded generic T. The values
    // this Workflow returns are small JSON objects validated by the schemas in
    // reports.ts, so adapt the surface once here and keep the config applied.
    const rawStep = step as unknown as {
      do<T>(
        name: string,
        config: WorkflowStepConfig,
        callback: () => Promise<T>
      ): Promise<T>;
      waitForEvent<T>(
        name: string,
        options: { type: string; timeout: typeof REPORT_APPROVAL_TIMEOUT }
      ): Promise<{ payload: T }>;
    };
    const adaptedStep: ReportWorkflowStep = {
      do: (name, callback) => rawStep.do(name, RETRY_CONFIG, callback),
      waitForEvent: (name, options) => rawStep.waitForEvent(name, options),
    };
    await runSalesReportWorkflow(
      parsed.data,
      adaptedStep,
      createReportWorkflowDeps(this.env)
    );
  }
}
