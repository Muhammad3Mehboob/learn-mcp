import { z } from "zod";
import { SafeToolError } from "./safety";
import {
  createTenantDbFromClient,
  resolveBackgroundTenant,
  type TenantContext,
  type TenantDb,
  type TenantEnvelope,
  type TenantTx,
} from "./tenant";
import { createTenantDbClient } from "./tenant-router";
import {
  orderImportsQueueKind,
  orderImportsQueueKindForMode,
  parseDeploymentMode,
  resourceNamesFor,
} from "./deployment";

// ============================================================================
// Step 18: bulk order imports through Cloudflare Queues
// ============================================================================
//
// The producer (bulk_import_orders) writes the whole import to Neon first:
// one imports row, one import_batches row per queue message, and one
// import_rows row per CSV data row. Only then does it send the messages.
// Because the database already knows which rows belong to each batch, the
// consumer can settle every pending row for a batch even when the message
// payload is malformed or the message is delivered more than once.
//
// Every message carries the step 7 tenant envelope. The consumer re-checks the
// user's current membership and admin role in D1 before it writes anything,
// and it always writes through forTenant so forced row-level security applies.
//
// Idempotency: orders has a deterministic ID and a partial unique index on
// (org_id, import_id, import_row). Order items are inserted only when the
// order insert itself inserted a row. Row updates always require
// status = 'pending', so a done or failed row is never changed.

// Production names are kept as exported defaults for existing callers and
// tests. Runtime dispatch derives the expected names from DEPLOYMENT_ENV so a
// staging Worker handles only staging queues.
export const ORDER_IMPORTS_QUEUE =
  resourceNamesFor("production").queues.orderImports;
export const ORDER_IMPORTS_DLQ =
  resourceNamesFor("production").queues.orderImportsDlq;

export const IMPORT_MAX_CSV_BYTES = 256 * 1024;
export const IMPORT_MAX_ROWS = 2000;
export const IMPORT_BATCH_SIZE = 50;
export const IMPORT_CSV_HEADER =
  "order_ref,order_date,customer_id,product_id,quantity";

const MAX_ORDER_REF = 200;
const MAX_ID = 200;
const MAX_DATE_TEXT = 40;
const MAX_QUANTITY_TEXT = 40;
const MAX_REASON = 500;
const MAX_FAILURES_RETURNED = 20;

// ----------------------------------------------------------------------------
// Public types and tool schemas
// ----------------------------------------------------------------------------

export interface ImportRowPayload {
  // CSV line number: the header is line 1, so the first data row is 2.
  rowNumber: number;
  orderRef: string;
  orderDate: string;
  customerId: string;
  productId: string;
  quantity: string;
  // Set by the producer when a CSV row is structurally invalid (wrong column
  // count or over-long value). The consumer records it as that row's reason.
  parseError?: string;
}

export interface ImportMessage extends TenantEnvelope {
  version: 1;
  importId: string;
  batchNumber: number;
  messageId: string;
  rows: ImportRowPayload[];
}

export interface BulkImportResult {
  import_id: string;
  total_rows: number;
  message_count: number;
  status: "queued";
}

export const BulkImportOrdersInput = z
  .object({
    csv: z
      .string()
      .min(1)
      .describe(
        "CSV text with the exact header order_ref,order_date,customer_id,product_id,quantity. " +
          "One data row is one pending order with one line item; unit prices always come from the catalog. " +
          "Maximum 2,000 data rows and 256 KB per call."
      ),
  })
  .strict();

export const BulkImportOrdersOutput = z.object({
  import_id: z.string(),
  total_rows: z.number().int(),
  message_count: z.number().int(),
  status: z.literal("queued"),
});

export const GetImportStatusInput = z
  .object({
    import_id: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .describe("The import_id returned by bulk_import_orders."),
  })
  .strict();

export const ImportFailureSchema = z.object({
  row_number: z.number().int(),
  order_ref: z.string(),
  reason: z.string(),
});

export const GetImportStatusOutput = z.object({
  import_id: z.string(),
  status: z.enum([
    "queued",
    "processing",
    "completed",
    "completed_with_errors",
    "failed",
    "refused",
  ]),
  total_rows: z.number().int(),
  rows_done: z.number().int(),
  rows_failed: z.number().int(),
  rows_pending: z.number().int(),
  finished: z.boolean(),
  failures: z.array(ImportFailureSchema),
  failures_omitted: z.number().int(),
  refusal_reason: z.string().nullable(),
});

export type ImportStatusResult = z.infer<typeof GetImportStatusOutput>;

// Minimal queue shapes so the producer and consumers can be tested with a
// fake queue and fake messages without touching Cloudflare.
export interface ImportQueueProducer {
  sendBatch(messages: Iterable<{ body: unknown }>): Promise<unknown>;
}

export interface ImportQueueMessage {
  readonly id?: string;
  readonly body: unknown;
  readonly attempts?: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface ImportQueueBatch {
  readonly queue: string;
  readonly messages: readonly ImportQueueMessage[];
}

export interface ImportTenantDbHandle {
  tenantDb: TenantDb;
  close: () => Promise<void>;
}

export interface ImportWorkerDeps {
  db: D1Database;
  openTenantDb: (tenant: TenantContext) => Promise<ImportTenantDbHandle>;
}

// ----------------------------------------------------------------------------
// CSV parsing
// ----------------------------------------------------------------------------

type CsvLineResult =
  | { ok: true; fields: string[] }
  | { ok: false; error: string };

// One CSV record per line. Quoted fields may contain commas and doubled
// quotes ("") as usual; an embedded newline inside a quote is not supported so
// the physical line number always equals the CSV row number.
function parseCsvLine(line: string): CsvLineResult {
  const fields: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === ",") {
      fields.push(field);
      field = "";
    } else if (ch === '"') {
      if (field.length === 0) {
        inQuotes = true;
      } else {
        return { ok: false, error: "unexpected quote inside a field" };
      }
    } else {
      field += ch;
    }
  }

  if (inQuotes) return { ok: false, error: "unterminated quoted field" };
  fields.push(field);
  return { ok: true, fields };
}

function limitReason(value: string): string {
  return value.length > MAX_REASON ? value.slice(0, MAX_REASON) : value;
}

function errorPayloadRow(
  rowNumber: number,
  orderRef: string,
  reason: string
): ImportRowPayload {
  return {
    rowNumber,
    orderRef: orderRef.slice(0, MAX_ORDER_REF),
    orderDate: "",
    customerId: "",
    productId: "",
    quantity: "",
    parseError: reason,
  };
}

/**
 * Parse and structurally check a CSV file for bulk_import_orders.
 *
 * Only file-level problems throw SafeToolError (too large, empty, wrong
 * header, too many rows). Problems confined to one data row become that row's
 * parseError, so the rest of the import still runs.
 */
export function parseImportCsv(csv: string): ImportRowPayload[] {
  const bytes = new TextEncoder().encode(csv).length;
  if (bytes > IMPORT_MAX_CSV_BYTES) {
    throw new SafeToolError(
      `CSV is too large (${bytes} bytes). The limit is ${IMPORT_MAX_CSV_BYTES} bytes ` +
        "(256 KB) per call; split the file into smaller imports."
    );
  }

  const text = csv.replace(/^\uFEFF/, "");
  const lines = text.split(/\r\n|\n|\r/);
  // A trailing newline is normal; drop only trailing empty lines so interior
  // blank lines still keep their CSV line numbers.
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") {
    lines.pop();
  }

  if (lines.length === 0) {
    throw new SafeToolError(
      "CSV is empty. Provide the header row and at least one data row."
    );
  }

  const expected = IMPORT_CSV_HEADER.split(",");
  const headerResult = parseCsvLine(lines[0]!);
  const headerFields = headerResult.ok
    ? headerResult.fields.map((field) => field.trim())
    : [];
  const headerMatches =
    headerResult.ok &&
    headerFields.length === expected.length &&
    expected.every((name, index) => headerFields[index] === name);

  if (!headerMatches) {
    const received = headerResult.ok
      ? headerFields.join(",").slice(0, 200)
      : `unreadable header (${headerResult.error})`;
    throw new SafeToolError(
      `CSV header must be exactly: ${IMPORT_CSV_HEADER}. Received: ${received}.`
    );
  }

  const dataLines = lines.slice(1);
  if (dataLines.length === 0) {
    throw new SafeToolError("CSV has a header but no data rows.");
  }
  if (dataLines.length > IMPORT_MAX_ROWS) {
    throw new SafeToolError(
      `CSV has ${dataLines.length} data rows; the limit is ${IMPORT_MAX_ROWS} rows ` +
        "per call. Split the file into smaller imports."
    );
  }

  const rows: ImportRowPayload[] = [];
  for (let index = 0; index < dataLines.length; index++) {
    const rowNumber = index + 2; // header is line 1
    const line = dataLines[index]!;

    if (line.trim() === "") {
      rows.push(errorPayloadRow(rowNumber, "", "row is blank"));
      continue;
    }

    const parsed = parseCsvLine(line);
    if (!parsed.ok) {
      rows.push(
        errorPayloadRow(rowNumber, line.trim(), `row could not be read: ${parsed.error}`)
      );
      continue;
    }
    if (parsed.fields.length !== expected.length) {
      rows.push(
        errorPayloadRow(
          rowNumber,
          (parsed.fields[0] ?? "").trim(),
          `expected ${expected.length} columns, got ${parsed.fields.length}`
        )
      );
      continue;
    }

    const [orderRef, orderDate, customerId, productId, quantity] =
      parsed.fields.map((field) => field.trim());
    const tooLong =
      orderRef!.length > MAX_ORDER_REF
        ? `order_ref is longer than ${MAX_ORDER_REF} characters`
        : orderDate!.length > MAX_DATE_TEXT
        ? `order_date is longer than ${MAX_DATE_TEXT} characters`
        : customerId!.length > MAX_ID
        ? `customer_id is longer than ${MAX_ID} characters`
        : productId!.length > MAX_ID
        ? `product_id is longer than ${MAX_ID} characters`
        : quantity!.length > MAX_QUANTITY_TEXT
        ? `quantity is longer than ${MAX_QUANTITY_TEXT} characters`
        : null;

    if (tooLong) {
      rows.push(errorPayloadRow(rowNumber, orderRef!, tooLong));
      continue;
    }

    rows.push({
      rowNumber,
      orderRef: orderRef!,
      orderDate: orderDate!,
      customerId: customerId!,
      productId: productId!,
      quantity: quantity!,
    });
  }

  return rows;
}

function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

// ----------------------------------------------------------------------------
// Producer: bulk_import_orders
// ----------------------------------------------------------------------------

export async function bulkImportOrders(
  tenantDb: TenantDb,
  tenant: TenantContext,
  csv: string,
  queue: ImportQueueProducer
): Promise<BulkImportResult> {
  // Admin-only. The tool checks too, but the module refuses on its own so no
  // other caller can bypass the rule.
  if (tenant.role !== "admin") {
    throw new SafeToolError("Forbidden: bulk_import_orders requires the admin role.");
  }

  const rows = parseImportCsv(csv);
  const importId = `import-${crypto.randomUUID()}`;
  const requestId = crypto.randomUUID();

  const batches: Array<{ batchNumber: number; message: ImportMessage }> = [];
  for (let start = 0; start < rows.length; start += IMPORT_BATCH_SIZE) {
    const batchRows = rows.slice(start, start + IMPORT_BATCH_SIZE);
    const batchNumber = batches.length + 1;
    batches.push({
      batchNumber,
      message: {
        version: 1,
        orgId: tenant.orgId,
        userId: tenant.userId,
        requestId,
        importId,
        batchNumber,
        messageId: crypto.randomUUID(),
        rows: batchRows,
      },
    });
  }

  // Record the import, its batches and every pending row in one tenant
  // transaction before sending any message. The consumer can then always find
  // the rows for a batch from the database.
  await tenantDb.forTenant(tenant, async (tx) => {
    await tx.query(
      `insert into imports (org_id, import_id, created_by, total_rows, status)
       values ($1, $2, $3, $4, 'queued')`,
      [tenant.orgId, importId, tenant.userId, rows.length]
    );

    for (const batch of batches) {
      const firstRow = batch.message.rows[0]!;
      await tx.query(
        `insert into import_batches
           (org_id, import_id, batch_number, message_id, first_row, row_count, status)
         values ($1, $2, $3, $4, $5, $6, 'queued')`,
        [
          tenant.orgId,
          importId,
          batch.batchNumber,
          batch.message.messageId,
          firstRow.rowNumber,
          batch.message.rows.length,
        ]
      );
    }

    // One import_rows row per CSV data row; row_number is the CSV line number
    // (the header is line 1) and batch_number follows the batch grouping.
    for (const row of rows) {
      const batchNumber = Math.floor((row.rowNumber - 2) / IMPORT_BATCH_SIZE) + 1;
      await tx.query(
        `insert into import_rows
           (org_id, import_id, row_number, batch_number, order_ref, status)
         values ($1, $2, $3, $4, $5, 'pending')`,
        [tenant.orgId, importId, row.rowNumber, batchNumber, row.orderRef]
      );
    }
  });

  try {
    await queue.sendBatch(batches.map((batch) => ({ body: batch.message })));
  } catch {
    // The send failed: make the import terminal and settle every still-pending
    // row so nothing waits forever. Pending-only updates leave any row that a
    // delivered message already finished untouched. Messages that did reach
    // the queue see a terminal import and are acknowledged with no writes.
    const reason = limitReason("Could not queue the import rows.");
    try {
      await tenantDb.forTenant(tenant, async (tx) => {
        await tx.query(
          `update imports
           set status = 'failed', refusal_reason = $3
           where org_id = $1 and import_id = $2 and status = 'queued'`,
          [tenant.orgId, importId, reason]
        );
        await tx.query(
          `update import_batches
           set status = 'failed', reason = $3
           where org_id = $1 and import_id = $2 and status = 'queued'`,
          [tenant.orgId, importId, reason]
        );
        await tx.query(
          `update import_rows
           set status = 'failed', reason = $3, updated_at = now()
           where org_id = $1 and import_id = $2 and status = 'pending'`,
          [tenant.orgId, importId, reason]
        );
      });
    } catch {
      logImportEvent({
        event: "order_import_send_cleanup_failed",
        orgId: tenant.orgId,
        importId,
      });
    }
    logImportEvent({
      event: "order_import_send_failed",
      orgId: tenant.orgId,
      importId,
    });
    // Never expose the queue client error.
    throw new SafeToolError(
      "Could not queue the import rows. Please try again."
    );
  }

  return {
    import_id: importId,
    total_rows: rows.length,
    message_count: batches.length,
    status: "queued",
  };
}

// ----------------------------------------------------------------------------
// Queue consumers
// ----------------------------------------------------------------------------

const MessageLocatorSchema = z.object({
  version: z.unknown().optional(),
  orgId: z.string().min(1).max(200),
  userId: z.string().min(1).max(200),
  requestId: z.string().min(1).max(200),
  importId: z.string().min(1).max(200),
  batchNumber: z.number().int().min(1).max(10000),
  messageId: z.string().min(1).max(200),
});

type MessageLocator = z.infer<typeof MessageLocatorSchema>;

const ImportRowPayloadSchema = z
  .object({
    rowNumber: z.number().int().min(2),
    orderRef: z.string().max(MAX_ORDER_REF),
    orderDate: z.string().max(MAX_DATE_TEXT),
    customerId: z.string().max(MAX_ID),
    productId: z.string().max(MAX_ID),
    quantity: z.string().max(MAX_QUANTITY_TEXT),
    parseError: z.string().max(300).optional(),
  })
  .strict();

type PayloadCheck =
  | { ok: true; entries: unknown[] }
  | { ok: false; reason: string };

function checkPayload(body: unknown): PayloadCheck {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, reason: "message body is not an object" };
  }
  const record = body as Record<string, unknown>;
  if (record.version !== 1) {
    return { ok: false, reason: "unsupported message version" };
  }
  if (!Array.isArray(record.rows)) {
    return { ok: false, reason: "message rows are not a list" };
  }
  return { ok: true, entries: record.rows };
}

function parseLocator(body: unknown): MessageLocator | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const parsed = MessageLocatorSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

function readRowNumber(entry: unknown): number | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const value = (entry as Record<string, unknown>).rowNumber;
  return typeof value === "number" && Number.isInteger(value) && value >= 2
    ? value
    : null;
}

function logImportEvent(fields: Record<string, unknown>): void {
  try {
    console.error(
      JSON.stringify({
        time: new Date().toISOString(),
        ...fields,
      })
    );
  } catch {
    // Logging must never change whether a message is acked or retried.
  }
}

async function withTenantDb<T>(
  tenant: TenantContext,
  deps: ImportWorkerDeps,
  fn: (tenantDb: TenantDb) => Promise<T>
): Promise<T> {
  const opened = await deps.openTenantDb(tenant);
  try {
    return await fn(opened.tenantDb);
  } finally {
    await opened.close().catch(() => {});
  }
}

async function settleRow(
  tx: TenantTx,
  orgId: string,
  importId: string,
  rowNumber: number,
  status: "done" | "failed",
  orderId: string | null,
  reason: string | null
): Promise<void> {
  // status = 'pending' is the immutability guard: a done or failed row is
  // never changed, even if a message is replayed or dead-lettered.
  await tx.query(
    `update import_rows
     set status = $4, order_id = $5, reason = $6, updated_at = now()
     where org_id = $1 and import_id = $2 and row_number = $3 and status = 'pending'`,
    [
      orgId,
      importId,
      rowNumber,
      status,
      orderId,
      reason === null ? null : limitReason(reason),
    ]
  );
}

async function refuseImport(
  tenantDb: TenantDb,
  tenant: TenantContext,
  locator: MessageLocator,
  reason: string
): Promise<void> {
  const refusalReason = limitReason(`Import refused: ${reason}.`);
  const rowReason = limitReason(`Refused: ${reason}.`);

  await tenantDb.forTenant(tenant, async (tx) => {
    // Only the user who started the import can have their authority checked
    // for it; a message naming someone else never changes this import.
    const importRes = await tx.query(
      `select status from imports
       where org_id = $1 and import_id = $2 and created_by = $3`,
      [tenant.orgId, locator.importId, locator.userId]
    );
    const importRow = importRes.rows[0];
    if (!importRow || String(importRow.status) !== "queued") return;

    await tx.query(
      `update imports
       set status = 'refused', refusal_reason = $4
       where org_id = $1 and import_id = $2 and created_by = $3 and status = 'queued'`,
      [tenant.orgId, locator.importId, locator.userId, refusalReason]
    );
    await tx.query(
      `update import_batches
       set status = 'failed', reason = $3
       where org_id = $1 and import_id = $2 and status = 'queued'`,
      [tenant.orgId, locator.importId, rowReason]
    );
    await tx.query(
      `update import_rows
       set status = 'failed', reason = $3, updated_at = now()
       where org_id = $1 and import_id = $2 and status = 'pending'`,
      [tenant.orgId, locator.importId, rowReason]
    );
  });
}

type RowOutcome =
  | {
      kind: "insert";
      rowNumber: number;
      orderDate: string;
      customerId: string;
      productId: string;
      quantity: number;
    }
  | { kind: "fail"; rowNumber: number; reason: string };

async function processImportBatch(
  tenantDb: TenantDb,
  tenant: TenantContext,
  locator: MessageLocator,
  body: unknown
): Promise<void> {
  const payload = checkPayload(body);
  const orgId = tenant.orgId;

  await tenantDb.forTenant(tenant, async (tx) => {
    const importRes = await tx.query(
      `select status, created_by from imports where org_id = $1 and import_id = $2`,
      [orgId, locator.importId]
    );
    const importRow = importRes.rows[0];
    if (!importRow) return;
    if (String(importRow.created_by) !== locator.userId) {
      logImportEvent({
        event: "order_import_creator_mismatch",
        orgId,
        importId: locator.importId,
      });
      return;
    }
    // Terminal import (failed send or refused): ack with no writes.
    if (String(importRow.status) !== "queued") return;

    const batchRes = await tx.query(
      `select message_id, status from import_batches
       where org_id = $1 and import_id = $2 and batch_number = $3`,
      [orgId, locator.importId, locator.batchNumber]
    );
    const batchRow = batchRes.rows[0];
    if (!batchRow) return;
    if (String(batchRow.message_id) !== locator.messageId) {
      logImportEvent({
        event: "order_import_message_mismatch",
        orgId,
        importId: locator.importId,
        batchNumber: locator.batchNumber,
      });
      return;
    }
    // Already settled batch: this is an at-least-once replay. Its rows are
    // already done or failed, so write nothing and acknowledge.
    if (String(batchRow.status) !== "queued") return;

    const rowsRes = await tx.query(
      `select row_number, status from import_rows
       where org_id = $1 and import_id = $2 and batch_number = $3
       order by row_number`,
      [orgId, locator.importId, locator.batchNumber]
    );
    const allRows = rowsRes.rows.map((row) => ({
      rowNumber: Number(row.row_number),
      status: String(row.status),
    }));

    if (allRows.length === 0) {
      await tx.query(
        `update import_batches set status = 'failed', reason = $4
         where org_id = $1 and import_id = $2 and batch_number = $3 and status = 'queued'`,
        [orgId, locator.importId, locator.batchNumber, "batch has no rows"]
      );
      return;
    }

    const pendingRows = allRows.filter((row) => row.status === "pending");
    if (pendingRows.length === 0) {
      await tx.query(
        `update import_batches set status = 'done', reason = null
         where org_id = $1 and import_id = $2 and batch_number = $3 and status = 'queued'`,
        [orgId, locator.importId, locator.batchNumber]
      );
      return;
    }

    if (!payload.ok) {
      // Malformed payload with a readable locator: the database still knows
      // this batch's pending rows, so settle every one of them as failed. No
      // row is left pending waiting for a message that can never be read.
      const reason = limitReason(
        `Message could not be read: ${payload.reason}.`
      );
      for (const row of pendingRows) {
        await settleRow(tx, orgId, locator.importId, row.rowNumber, "failed", null, reason);
      }
      await tx.query(
        `update import_batches set status = 'failed', reason = $4
         where org_id = $1 and import_id = $2 and batch_number = $3 and status = 'queued'`,
        [orgId, locator.importId, locator.batchNumber, reason]
      );
      logImportEvent({
        event: "order_import_malformed_message",
        orgId,
        importId: locator.importId,
        batchNumber: locator.batchNumber,
      });
      return;
    }

    // Group payload entries by their row number. Entries without a usable
    // row number cannot match a database row; duplicate entries fail that row.
    const entryByRow = new Map<number, { count: number; entry: unknown }>();
    for (const entry of payload.entries) {
      const rowNumber = readRowNumber(entry);
      if (rowNumber === null) continue;
      const existing = entryByRow.get(rowNumber);
      if (existing) existing.count += 1;
      else entryByRow.set(rowNumber, { count: 1, entry });
    }

    const outcomes = new Map<number, RowOutcome>();
    const customerIds = new Set<string>();
    const productIds = new Set<string>();

    // Validate each row separately. A bad row becomes a failed outcome with a
    // reason and never throws out of the loop or rejects the message.
    for (const row of pendingRows) {
      const entry = entryByRow.get(row.rowNumber);
      if (!entry) {
        outcomes.set(row.rowNumber, {
          kind: "fail",
          rowNumber: row.rowNumber,
          reason: "row missing from message",
        });
        continue;
      }
      if (entry.count > 1) {
        outcomes.set(row.rowNumber, {
          kind: "fail",
          rowNumber: row.rowNumber,
          reason: "duplicate row in message",
        });
        continue;
      }
      const parsedRow = ImportRowPayloadSchema.safeParse(entry.entry);
      if (!parsedRow.success) {
        const details = parsedRow.error.issues
          .map(
            (issue) =>
              `${issue.path.length > 0 ? issue.path.join(".") : "row"}: ${issue.message}`
          )
          .join("; ");
        outcomes.set(row.rowNumber, {
          kind: "fail",
          rowNumber: row.rowNumber,
          reason: limitReason(`invalid row in message (${details})`),
        });
        continue;
      }
      const payloadRow = parsedRow.data;
      if (payloadRow.parseError) {
        outcomes.set(row.rowNumber, {
          kind: "fail",
          rowNumber: row.rowNumber,
          reason: limitReason(payloadRow.parseError),
        });
        continue;
      }

      const orderRef = payloadRow.orderRef.trim();
      const orderDate = payloadRow.orderDate.trim();
      const customerId = payloadRow.customerId.trim();
      const productId = payloadRow.productId.trim();
      const quantityText = payloadRow.quantity.trim();

      if (orderRef.length === 0) {
        outcomes.set(row.rowNumber, {
          kind: "fail",
          rowNumber: row.rowNumber,
          reason: "order_ref is required",
        });
      } else if (!isValidIsoDate(orderDate)) {
        outcomes.set(row.rowNumber, {
          kind: "fail",
          rowNumber: row.rowNumber,
          reason: "order_date must be a real date in YYYY-MM-DD form",
        });
      } else if (customerId.length === 0) {
        outcomes.set(row.rowNumber, {
          kind: "fail",
          rowNumber: row.rowNumber,
          reason: "customer_id is required",
        });
      } else if (productId.length === 0) {
        outcomes.set(row.rowNumber, {
          kind: "fail",
          rowNumber: row.rowNumber,
          reason: "product_id is required",
        });
      } else if (!/^\d+$/.test(quantityText)) {
        outcomes.set(row.rowNumber, {
          kind: "fail",
          rowNumber: row.rowNumber,
          reason: "quantity must be a whole number from 1 to 1000",
        });
      } else {
        const quantity = Number(quantityText);
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) {
          outcomes.set(row.rowNumber, {
            kind: "fail",
            rowNumber: row.rowNumber,
            reason: "quantity must be a whole number from 1 to 1000",
          });
        } else {
          customerIds.add(customerId);
          productIds.add(productId);
          outcomes.set(row.rowNumber, {
            kind: "insert",
            rowNumber: row.rowNumber,
            orderDate,
            customerId,
            productId,
            quantity,
          });
        }
      }
    }

    // Batched lookups inside the same tenant transaction, so RLS applies and
    // another company's customer or product is indistinguishable from missing.
    const customers = new Set<string>();
    if (customerIds.size > 0) {
      const res = await tx.query(
        `select customer_id from customers
         where org_id = $1 and customer_id = any($2::text[])`,
        [orgId, [...customerIds]]
      );
      for (const row of res.rows) customers.add(String(row.customer_id));
    }

    const productPrices = new Map<string, number>();
    if (productIds.size > 0) {
      const res = await tx.query(
        `select product_id, price_cents from products
         where org_id = $1 and product_id = any($2::text[])`,
        [orgId, [...productIds]]
      );
      for (const row of res.rows) {
        productPrices.set(String(row.product_id), Number(row.price_cents));
      }
    }

    for (const row of pendingRows) {
      const outcome = outcomes.get(row.rowNumber);
      if (!outcome) continue;

      if (outcome.kind === "fail") {
        await settleRow(
          tx,
          orgId,
          locator.importId,
          row.rowNumber,
          "failed",
          null,
          outcome.reason
        );
        continue;
      }

      if (!customers.has(outcome.customerId)) {
        await settleRow(
          tx,
          orgId,
          locator.importId,
          row.rowNumber,
          "failed",
          null,
          `Unknown customer_id '${outcome.customerId}' for your company.`
        );
        continue;
      }

      const priceCents = productPrices.get(outcome.productId);
      if (priceCents === undefined) {
        await settleRow(
          tx,
          orgId,
          locator.importId,
          row.rowNumber,
          "failed",
          null,
          `Unknown product_id '${outcome.productId}' for your company.`
        );
        continue;
      }

      // Deterministic order ID: a retry or duplicate delivery cannot create
      // a second order for the same import row. The plain
      // "do nothing" conflict target (orders' primary key on order_id)
      // keeps that true even without knowing the unique index.
      const orderId = `order-imp-${locator.importId}-${row.rowNumber}`;
      const insertRes = await tx.query(
        `insert into orders
           (org_id, order_id, order_date, status, customer_id, import_id, import_row)
         values ($1, $2, $3::date, 'pending', $4, $5, $6)
         on conflict do nothing
         returning order_id`,
        [
          orgId,
          orderId,
          outcome.orderDate,
          outcome.customerId,
          locator.importId,
          row.rowNumber,
        ]
      );

      let settledOrderId: string;
      if (insertRes.rows[0]) {
        settledOrderId = String(insertRes.rows[0].order_id);
        // Only an order inserted by this run gets its line item.
        await tx.query(
          `insert into order_items
             (org_id, order_id, product_id, quantity, unit_price_cents)
           values ($1, $2, $3, $4, $5)`,
          [
            orgId,
            settledOrderId,
            outcome.productId,
            outcome.quantity,
            priceCents,
          ]
        );
      } else {
        // The order already exists (an earlier delivery inserted it). Reuse
        // its ID and do not insert order_items again.
        const existingRes = await tx.query(
          `select order_id from orders
           where org_id = $1 and import_id = $2 and import_row = $3`,
          [orgId, locator.importId, row.rowNumber]
        );
        const existing = existingRes.rows[0];
        if (!existing) {
          // Unexpected database state: throw so this message retries and the
          // DLQ eventually reports it instead of silently marking it done.
          throw new Error("imported order conflict without an existing order");
        }
        settledOrderId = String(existing.order_id);
      }

      await settleRow(
        tx,
        orgId,
        locator.importId,
        row.rowNumber,
        "done",
        settledOrderId,
        null
      );
    }

    await tx.query(
      `update import_batches set status = 'done', reason = null
       where org_id = $1 and import_id = $2 and batch_number = $3 and status = 'queued'`,
      [orgId, locator.importId, locator.batchNumber]
    );
  });
}

async function settleDeadLetterBatch(
  tenantDb: TenantDb,
  tenant: TenantContext,
  locator: MessageLocator
): Promise<void> {
  const orgId = tenant.orgId;
  const reason = "Could not be processed after repeated attempts.";

  await tenantDb.forTenant(tenant, async (tx) => {
    const importRes = await tx.query(
      `select status, created_by from imports where org_id = $1 and import_id = $2`,
      [orgId, locator.importId]
    );
    const importRow = importRes.rows[0];
    if (!importRow) return;
    if (String(importRow.created_by) !== locator.userId) return;
    if (String(importRow.status) !== "queued") return;

    const batchRes = await tx.query(
      `select message_id, status from import_batches
       where org_id = $1 and import_id = $2 and batch_number = $3`,
      [orgId, locator.importId, locator.batchNumber]
    );
    const batchRow = batchRes.rows[0];
    if (!batchRow) return;
    if (String(batchRow.message_id) !== locator.messageId) return;
    if (String(batchRow.status) !== "queued") return;

    // Settle only this batch's still-pending rows; done and failed rows from
    // other deliveries or an earlier DLQ pass stay exactly as they are.
    await tx.query(
      `update import_rows
       set status = 'failed', reason = $4, updated_at = now()
       where org_id = $1 and import_id = $2 and batch_number = $3 and status = 'pending'`,
      [orgId, locator.importId, locator.batchNumber, reason]
    );
    await tx.query(
      `update import_batches set status = 'failed', reason = $4
       where org_id = $1 and import_id = $2 and batch_number = $3 and status = 'queued'`,
      [orgId, locator.importId, locator.batchNumber, reason]
    );
    logImportEvent({
      event: "order_import_dead_lettered",
      orgId,
      importId: locator.importId,
      batchNumber: locator.batchNumber,
    });
  });
}

// One message at a time, each in its own transaction. A failure on one message
// retries only that message; the rest of the batch is still processed.
async function processImportQueueMessage(
  body: unknown,
  mode: "main" | "dlq",
  deps: ImportWorkerDeps
): Promise<void> {
  const locator = parseLocator(body);
  if (!locator) {
    // Only this Worker produces to the queue and it always writes a locator.
    // Without one, no database batch can be identified to settle.
    logImportEvent({ event: "order_import_unreadable_message", mode });
    return;
  }

  // Re-check authority in D1 right now: the envelope's user may have been
  // removed or demoted since the tool call. D1 errors propagate and retry.
  const authority = await resolveBackgroundTenant(locator, deps.db);
  if (!authority.ok) {
    if (!authority.tenant) {
      if (authority.retryable) {
        throw new Error("tenant authority could not be resolved");
      }
      logImportEvent({
        event: "order_import_invalid_envelope",
        mode,
        orgId: locator.orgId,
      });
      return;
    }
    const refusedTenant = authority.tenant;
    await withTenantDb(refusedTenant, deps, (tenantDb) =>
      refuseImport(tenantDb, refusedTenant, locator, authority.reason)
    );
    logImportEvent({
      event: "order_import_refused",
      mode,
      orgId: locator.orgId,
      importId: locator.importId,
    });
    return;
  }

  if (authority.context.role !== "admin") {
    const refusedTenant = authority.context;
    await withTenantDb(refusedTenant, deps, (tenantDb) =>
      refuseImport(
        tenantDb,
        refusedTenant,
        locator,
        "the user is no longer an admin of this company"
      )
    );
    logImportEvent({
      event: "order_import_refused",
      mode,
      orgId: locator.orgId,
      importId: locator.importId,
    });
    return;
  }

  const tenant = authority.context;
  await withTenantDb(tenant, deps, async (tenantDb) => {
    if (mode === "dlq") {
      await settleDeadLetterBatch(tenantDb, tenant, locator);
    } else {
      await processImportBatch(tenantDb, tenant, locator, body);
    }
  });
}

/**
 * Handle one queue delivery: each message is processed and acknowledged on its
 * own. If a message fails (for example the database is unreachable), only that
 * message is retried; other messages in the batch are still processed.
 */
export async function handleImportQueueBatchWithDeps(
  batch: ImportQueueBatch,
  deps: ImportWorkerDeps
): Promise<void> {
  const queueKind = orderImportsQueueKind(batch.queue);
  if (!queueKind) {
    throw new Error("Order import batch queue does not belong to a known environment");
  }
  const mode = queueKind === "dlq" ? "dlq" : "main";
  for (const message of batch.messages) {
    try {
      await processImportQueueMessage(message.body, mode, deps);
      message.ack();
    } catch {
      logImportEvent({
        event: "order_import_message_retry",
        mode,
        queue: batch.queue,
        attempts: message.attempts,
      });
      try {
        message.retry();
      } catch {
        // A failed retry call must not stop the remaining messages.
      }
    }
  }
}

export async function handleImportQueueBatch(
  batch: ImportQueueBatch,
  env: Env
): Promise<void> {
  const deploymentMode = parseDeploymentMode(env.DEPLOYMENT_ENV);
  if (!orderImportsQueueKindForMode(batch.queue, deploymentMode)) {
    throw new Error(
      "Order import batch queue does not match this deployment environment"
    );
  }
  // The Worker never keeps a database client or connection in module scope:
  // each message opens a request-scoped client from the tenant router and
  // closes it when the message has been settled.
  await handleImportQueueBatchWithDeps(batch, {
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
  });
}

// ----------------------------------------------------------------------------
// Reader: get_import_status
// ----------------------------------------------------------------------------

export async function getImportStatus(
  tenantDb: TenantDb,
  tenant: TenantContext,
  importId: string
): Promise<ImportStatusResult> {
  return tenantDb.forTenant(tenant, async (tx) => {
    // Own imports only: company from the transaction and the signed-in user
    // as the creator. Another user's or company's ID looks the same as absent.
    const importRes = await tx.query(
      `select status, total_rows, refusal_reason from imports
       where org_id = $1 and import_id = $2 and created_by = $3`,
      [tenant.orgId, importId, tenant.userId]
    );
    const importRow = importRes.rows[0];
    if (!importRow) {
      throw new SafeToolError(
        `Import '${importId}' was not found for your account.`
      );
    }

    const countsRes = await tx.query(
      `select
         count(*) filter (where status = 'done')::int as rows_done,
         count(*) filter (where status = 'failed')::int as rows_failed,
         count(*) filter (where status = 'pending')::int as rows_pending
       from import_rows
       where org_id = $1 and import_id = $2`,
      [tenant.orgId, importId]
    );
    const counts = countsRes.rows[0] ?? {};
    const rowsDone = Number(counts.rows_done ?? 0);
    const rowsFailed = Number(counts.rows_failed ?? 0);
    const rowsPending = Number(counts.rows_pending ?? 0);

    const failuresRes = await tx.query(
      `select row_number, order_ref, reason from import_rows
       where org_id = $1 and import_id = $2 and status = 'failed'
       order by row_number
       limit ${MAX_FAILURES_RETURNED}`,
      [tenant.orgId, importId]
    );
    const failures = failuresRes.rows.map((row) => ({
      row_number: Number(row.row_number),
      order_ref: String(row.order_ref),
      reason: String(row.reason ?? "Failed."),
    }));

    // Terminal import states come from the header; while active, the row
    // counts derive queued / processing / completed so retries never
    // double-count.
    const storedStatus = String(importRow.status);
    let status: ImportStatusResult["status"];
    if (storedStatus === "failed") {
      status = "failed";
    } else if (storedStatus === "refused") {
      status = "refused";
    } else if (rowsPending === 0) {
      status = rowsFailed === 0 ? "completed" : "completed_with_errors";
    } else if (rowsDone > 0 || rowsFailed > 0) {
      status = "processing";
    } else {
      status = "queued";
    }

    return {
      import_id: importId,
      status,
      total_rows: Number(importRow.total_rows),
      rows_done: rowsDone,
      rows_failed: rowsFailed,
      rows_pending: rowsPending,
      finished:
        status === "completed" ||
        status === "completed_with_errors" ||
        status === "failed" ||
        status === "refused",
      failures,
      failures_omitted: Math.max(0, rowsFailed - failures.length),
      refusal_reason:
        importRow.refusal_reason === null ||
        importRow.refusal_reason === undefined
          ? null
          : String(importRow.refusal_reason),
    };
  });
}
