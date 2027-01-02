import {
  createMcpHandler as createAgentMcpHandler,
} from "agents/mcp/server";
import {
  McpServer,
  requireScopes,
  type CallToolResult,
  type InputRequiredResult,
  type ServerContext,
} from "@modelcontextprotocol/server";
import {
  MCP_SCOPES,
  SCOPE_READ,
  TOOL_SCOPES,
  buildAuthInfo,
  enforceRawMethodScopes,
  invalidTokenChallenge,
} from "./scopes";
import { auditOutcomeOf, errorTypeOf, logToolAudit } from "./audit";
import {
  CONFIRMATION_HMAC_SECRET,
  CONFIRMATION_PHRASE_FIELD,
  CONFIRMATION_TOKEN_FIELD,
  coreArgs,
  createConfirmationGate,
  destructiveAction,
  type ConfirmationGate,
} from "./confirmations";
import { SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod/v4";
import { registerWidgetResources, WIDGET_URIS } from "./widgets";
import { createAuth, type JWTPayload } from "./auth";
import { requireMcpAuth } from "@better-auth/mcp";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import type { Pool } from "pg";
import {
  isRegisteredRedirectUri,
  parseClientRegistrationBody,
} from "./dcr";
import {
  createTenantDb,
  createTenantDbFromClient,
  resolveTenantContext,
  tenantObjectName,
  companyObjectName,
  userObjectName,
  isTenantAdminRole,
  eventSubscriptionAdminDeniedMessage,
  type TenantContext,
  type TenantDb,
  type TenantResolution,
} from "./tenant";
import { createTenantDbClient } from "./tenant-router";
import { closeClientWithResponse } from "./db";
import { toolFailure, toolRejection, UNTRUSTED_TEXT_NOTICE, type ToolErrorResult } from "./safety";
import type { EmbeddingEnvironment } from "./embeddings";
import {
  addPolicyDocument,
  findProducts,
  searchSalesPolicy,
} from "./retrieval";
import {
  CompanySettingsSchema,
  UpdateCompanySettingsInput,
  getCompanySettings,
  updateCompanySettings,
  type SettingsKv,
} from "./settings";
import { createSkillsSource } from "./skills";
import {
  CompanyPlaybookSchema,
  UpdateCompanyPlaybookInput,
  getCompanyPlaybook,
  updateCompanyPlaybook,
} from "./playbook";
import {
  InviteMemberInput,
  RemoveMemberInput,
  acceptInvitationForUser,
  escapeHtml,
  inviteMember,
  listCompaniesForUser,
  previewInvitationForUser,
  removeMember,
  renderInvitationAcceptedPage,
  renderInvitationConfirmPage,
  renderInvitationMessagePage,
  resolveOrgAdapter,
  type InvitationUser,
  type OrgAdapter,
} from "./organization";
import {
  LinkSsoProviderInput,
  findAdminOrganization,
  linkSsoProvider,
  renderLinkSsoForm,
  renderLinkSsoMessagePage,
  renderLinkSsoSuccessPage,
} from "./sso";
import {
  BusinessQuestionSchema,
  AnswerBusinessQuestionInput,
  DescribeSchemaInput,
  CompareDesignsInput,
  QUESTION_SQL,
  ListOrdersInput,
  ListOrdersOutput,
  fitOrdersPayload,
  fitSalesSummaryPayload,
  GetSalesSummaryInput,
  GetSalesSummaryOutput,
  listOrders,
  getSalesSummary,
  CreateOrderInput,
  CreateOrderOutput,
  createOrder,
  DraftOrderExistsError,
  findOrderByDraftId,
  type BusinessQuestion,
  type CreateOrderResult,
  type OrderByDraft,
} from "./sales";
import {
  READ_RATE_LIMIT,
  READ_RATE_WINDOW_MS,
  WRITE_RATE_LIMIT,
  WRITE_RATE_WINDOW_MS,
  type DraftRecord,
  type UserStateApi,
} from "./user-state";
import {
  BulkImportOrdersInput,
  BulkImportOrdersOutput,
  GetImportStatusInput,
  GetImportStatusOutput,
  bulkImportOrders,
  getImportStatus,
  handleImportQueueBatch,
  type ImportQueueProducer,
} from "./imports";
import {
  ApproveReportInput,
  ApproveReportOutput,
  GenerateSalesReportInput,
  GetReportStatusInput,
  GetReportStatusOutput,
  REPORT_MAX_CONFIRMATION_SPAN_MONTHS,
  StartSalesReportInput,
  StartSalesReportOutput,
  approveReport,
  getReportStatus,
  resolveReportRangeInput,
  reportMonthCount,
  startReportRun,
  startReportAwaitingConfirmation,
  startSalesReport,
  type ReportWorkflow,
} from "./reports";
import {
  clientSupportsTasks,
  installTasksHandlers,
  projectTaskForRun,
  TASKS_EXTENSION_ID,
} from "./tasks";
import { installEventsHandlers } from "./events-handlers";
import { EVENTS_EXTENSION_ID } from "./events";
import {
  emitOrderCreatedEvents,
  publishOutboxEvents,
  handleEventQueueBatch,
  listRecentEvents,
  validateWebhookUrl,
  verifyWebhookEndpoint,
  isValidWhsecSecret,
  sweepPendingOutbox,
  type EventQueueProducer,
  type OutboxEventRecord,
} from "./event-outbox";
import {
  eventsQueueKindForMode,
  orderImportsQueueKindForMode,
  parseDeploymentMode,
} from "./deployment";
import type { CompanyStateApi } from "./company-state";

// The Durable Object and Workflow classes must be top-level exports so
// Cloudflare creates them from the entries in cloudflare.config.ts.
export { UserState } from "./user-state";
export { CompanyState } from "./company-state";
export { GenerateSalesReport } from "./report-workflow";

// ============================================================================
// Types
// ============================================================================

// Tenant resolution lives in src/tenant.ts. These aliases keep existing imports
// stable while the server uses the complete TenantContext shape.
export type MCPAuthContext = TenantContext;
export type AuthResult = TenantResolution;
export { resolveTenantContext };
export { resolveTenantContext as resolveAuthContext };

// ============================================================================
// MCP Server Factory (called per request)
// ============================================================================

type TenantDbSource = TenantDb | Pool;

function isTenantDb(source: TenantDbSource): source is TenantDb {
  return (
    typeof (source as TenantDb).forTenant === "function"
  );
}

// Request-scoped collaborators that come from the Worker environment rather
// than the tenant context. They are optional so unit tests and older callers
// can build a server with the three core arguments; a tool that needs a
// missing collaborator returns a clear, safe failure instead of guessing.
export interface McpDeps {
  settingsKv?: SettingsKv;
  orgAdapter?: () => Promise<OrgAdapter>;
  baseURL?: string;
  // Workers AI binding plus the optional EMBEDDER switch (EMBEDDER=test uses
  // the deterministic test embedder in tests and CI).
  embedding?: EmbeddingEnvironment;
  // The signed-in user's UserState Durable Object, named from the verified
  // tenant context by the /mcp route. Tools never receive its name or any
  // company/user ID from tool input.
  userState?: UserStateApi;
  // Producer binding for the order-import queue. The /mcp route passes
  // workerEnv.ORDER_IMPORTS; tests pass a fake queue.
  orderImportsQueue?: ImportQueueProducer;
  // Workflow binding for sales reports. The /mcp route passes
  // workerEnv.REPORT_WORKFLOW; tests pass a fake Workflow binding.
  reportWorkflow?: ReportWorkflow;
  // Producer binding for the events outbox queue.
  eventQueue?: EventQueueProducer;
  // Per-company CompanyState Durable Object (org:<orgId>) holding event
  // subscriptions. Named from the verified tenant, never from tool input.
  companyState?: CompanyStateApi;
  // HMAC-sealed confirmation gate for destructive/irreversible tools. Built
  // per authenticated /mcp request from the Worker secret and verified tenant.
  confirmation?: ConfirmationGate;
  // Non-secret deployment environment (dev, staging, production or test) for
  // safe audit lines so post-deploy checks can confirm the right Worker.
  deploymentEnv?: string;
}

// Adds the optional two-call fallback fields to a destructive tool's strict
// input schema. Clients with form elicitation never send them; clients without
// it receive a sealed token and send it back with the confirmation phrase.
const ConfirmationFields = {
  [CONFIRMATION_TOKEN_FIELD]: z.string().min(1).max(1024).optional(),
  [CONFIRMATION_PHRASE_FIELD]: z.string().min(1).max(200).optional(),
};

function withConfirmationFields<T extends z.ZodRawShape>(
  schema: z.ZodObject<T>
) {
  return schema.extend(ConfirmationFields);
}

// Arguments for open_order_form. They come from the model, so treat them as
// untrusted: validate here and only prefill the form with values that pass.
// Nothing is read from or written to the database by this tool.
const OpenOrderFormInput = z
  .object({
    customer_id: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe("Optional existing customer's ID to prefill; the user can change it."),
    product_id: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Optional product ID to prefill as the first order line; the user picks its quantity and can add more lines."
      ),
  })
  .strict();

const OpenOrderFormOutput = z.object({
  prefill: z.object({
    customer_id: z.string().optional(),
    product_id: z.string().optional(),
  }),
  cacheScope: z.literal("private"),
});

// Server instructions shown to the model. They must stay tenant-independent:
// no company ID, role, email or other per-user value is disclosed to the
// client through the instructions (R-12).
export const MCP_SERVER_INSTRUCTIONS =
  "Sales data and company tools for Stockroom's sales assistant, scoped to your company. " +
  "Use describe_schema to learn the table layout, then answer_business_question " +
  "with a named question to get pre-written answers. For policy questions use " +
  "search_sales_policy, which cites the policy document and line or abstains when " +
  "the policies don't cover the question; use find_products to search the catalog by " +
  "meaning from product descriptions or by words for SKUs and product codes. " +
  "Company settings are read with " +
  "get_company_settings; an admin can change them with update_company_settings, " +
  "replace a policy document with add_policy_document, and can " +
  "invite or remove members. The company playbook (monthly sales target, " +
  "product terms and sign-off steps) is read with get_company_playbook; " +
  "an admin updates it with update_company_playbook. Client support for " +
  "the company-playbook skill varies, so use get_company_playbook when the " +
  "skill isn't available. When a client supports MCP Apps, list_orders shows " +
  "an interactive orders table, get_sales_summary shows a sales chart, and " +
  "open_order_form shows an order-entry form: the user fills in and submits " +
  "that form themselves, so never try to create an order in chat. " +
  "You can also build an order over several calls with add_to_draft, review it " +
  "with view_draft, change it with clear_draft, and submit it with submit_draft; " +
  "view_draft is read-only, and write tools share a limit of 20 calls per user " +
  "per minute. Read-only tools share a separate limit of 60 calls per user per " +
  "minute. " +
  "An admin can start a bulk order import from CSV text with bulk_import_orders " +
  "and check its progress, including failed rows and reasons, with get_import_status. " +
  "Sales reports run as background Workflows: start_sales_report starts a year's " +
  "report and returns a run_id at once, get_report_status shows its current step, " +
  "any failure or finished summary, and an admin can publish a report waiting for " +
  "approval with approve_report. generate_sales_report starts a report from an " +
  "optional closed month range (from/to, YYYY-MM) as a task: clients that declare " +
  "the MCP Tasks extension get a task handle, track it with tasks/get and " +
  "tasks/update (for the range-confirmation input request), cancel it with " +
  "tasks/cancel, and see progress in the TaskStatus widget; clients that don't " +
  "declare Tasks get a normal result and track the run with get_report_status, " +
  "and a range wider than 12 months is refused by generate_sales_report. " +
  "All data is scoped to your company (org_id from your sign-in " +
  "token), and no tool can change which company this connection speaks for: to work in " +
  "another company, the user reconnects and chooses it.";

// Built once per request with the resolved TenantContext. Every tool,
// resource and prompt handler registered here receives that context from this
// closure; handlers never read a company or user ID from tool input, and they
// never branch on the company's tier: the tenant router already chose the
// database client behind TenantDb.
function createMcpServer(
  tenant: TenantContext,
  dbSource: TenantDbSource,
  db: D1Database,
  deps: McpDeps = {}
): McpServer {
  const server = new McpServer(
    { name: "learn-mcp-step-18", version: "0.1.0" },
    {
      instructions: MCP_SERVER_INSTRUCTIONS,
      // Verify every echoed requestState before the handler runs. The codec's
      // HMAC, expiry and bind check protect all multi-round-trip flows.
      ...(deps.confirmation
        ? { requestState: { verify: deps.confirmation.verifyEchoedState } }
        : {}),
    }
  );

  // Every Neon-backed tool runs inside forTenant so the transaction carries
  // the verified company and row-level security applies on every query.
  // The router selected the shared or dedicated database client before this
  // handler was built; the tools cannot tell which one it is.
  const tenantDb = isTenantDb(dbSource) ? dbSource : createTenantDb(dbSource);

  const orgId = tenant.orgId;
  const embeddingEnv: EmbeddingEnvironment = deps.embedding ?? {};

  // ------------------------------------------------------------------
  // Write-tool rate limit and per-user state helpers
  // ------------------------------------------------------------------
  // Every write tool calls this first, before validating input or checking
  // roles, so one shared exact budget covers all write tools for this user.
  // The count lives in the user's UserState Durable Object, named from the
  // verified tenant context, never from a tool argument.
  async function enforceWriteRateLimit(tool: string): Promise<ToolErrorResult | null> {
    if (!deps.userState) {
      return toolFailure(
        orgId,
        tool,
        new Error("UserState binding is not configured"),
        "Write tools are not available right now. Please try again later."
      );
    }
    try {
      const result = await deps.userState.checkWriteRateLimit();
      if (result.allowed) return null;
      return toolRejection(
        orgId,
        tool,
        `Write limit reached: at most ${WRITE_RATE_LIMIT} write-tool calls per user every ` +
          `${Math.round(WRITE_RATE_WINDOW_MS / 1000)} seconds. ` +
          `Try again in ${result.retry_after_seconds} second` +
          `${result.retry_after_seconds === 1 ? "" : "s"}; retrying sooner will not work.`
      );
    } catch (err) {
      return toolFailure(
        orgId,
        tool,
        err,
        "Could not check the write limit right now. Please try again."
      );
    }
  }

  function missingUserState(tool: string): ToolErrorResult {
    return toolFailure(
      orgId,
      tool,
      new Error("UserState binding is not configured"),
      "Per-user state is not available right now. Please try again later."
    );
  }

  // Every read-only tool calls this first, before validating input or checking
  // roles, so one shared exact budget covers all read tools for this user. It
  // is separate from the write budget and lives in the same per-user
  // UserState object, named from the verified tenant context. If the binding
  // is missing, read tools fail closed with a clear error instead of running
  // without a limit.
  async function enforceReadRateLimit(tool: string): Promise<ToolErrorResult | null> {
    if (!deps.userState) {
      return toolFailure(
        orgId,
        tool,
        new Error("UserState binding is not configured"),
        "Read tools are not available right now. Please try again later."
      );
    }
    try {
      const result = await deps.userState.checkReadRateLimit();
      if (result.allowed) return null;
      return toolRejection(
        orgId,
        tool,
        `Read limit reached: at most ${READ_RATE_LIMIT} read-tool calls per user every ` +
          `${Math.round(READ_RATE_WINDOW_MS / 1000)} seconds. ` +
          `Try again in ${result.retry_after_seconds} second` +
          `${result.retry_after_seconds === 1 ? "" : "s"}; retrying sooner will not work.`
      );
    } catch (err) {
      return toolFailure(
        orgId,
        tool,
        err,
        "Could not check the read limit right now. Please try again."
      );
    }
  }

  // ------------------------------------------------------------------
  // Tool-call audit log and read-tool rate limit wrapper
  // ------------------------------------------------------------------
  // Every tool registered on this server (including the widget app tools)
  // goes through registerTool, so wrapping it here gives one audit line per
  // tool call and applies the read budget to read-only tools. The audit line
  // carries only the verified company and user, the tool name, time, duration
  // and result; tokens, arguments, results and personal data are never logged.
  const readOnlyTools: ReadonlySet<string> = new Set<string>([
    ...Object.entries(TOOL_SCOPES)
      .filter(([, scopes]) => scopes.length === 1 && scopes[0] === SCOPE_READ)
      .map(([name]) => name),
    // Admin-scoped tool that only reads the company's membership.
    "list_company_members",
  ]);
  type ToolHandler = (args: unknown, extra: unknown) => Promise<unknown>;
  type RawRegisterTool = (
    name: string,
    config: unknown,
    handler: ToolHandler
  ) => unknown;
  const serverWithRegister = server as unknown as {
    registerTool: RawRegisterTool;
  };
  const registerToolBeforeWrap = serverWithRegister.registerTool.bind(server);
  serverWithRegister.registerTool = (name, config, handler) => {
    return registerToolBeforeWrap(name, config, async (args, extra) => {
      const startedAt = Date.now();
      if (readOnlyTools.has(name)) {
        const limited = await enforceReadRateLimit(name);
        if (limited) {
          logToolAudit(
            orgId,
            tenant.userId,
            name,
            Date.now() - startedAt,
            auditOutcomeOf(limited),
            undefined,
            deps.deploymentEnv
          );
          return limited;
        }
      }
      try {
        const result = await handler(args, extra);
        logToolAudit(
          orgId,
          tenant.userId,
          name,
          Date.now() - startedAt,
          auditOutcomeOf(result),
          undefined,
          deps.deploymentEnv
        );
        return result;
      } catch (err) {
        logToolAudit(
          orgId,
          tenant.userId,
          name,
          Date.now() - startedAt,
          "error",
          errorTypeOf(err),
          deps.deploymentEnv
        );
        throw err;
      }
    });
  };

  // Confirm every destructive/irreversible tool before it executes. In the
  // authenticated /mcp path deps.confirmation is always present; direct
  // in-process calls (unit tests of domain logic) omit it.
  async function confirmDestructive(
    tool: string,
    args: Record<string, unknown>,
    ctx: ServerContext
  ): Promise<CallToolResult | InputRequiredResult | null> {
    const gate = deps.confirmation;
    if (!gate) return null;
    const action = destructiveAction(tool, args);
    if (!action) return null;
    const raw = args as Record<string, unknown>;
    return gate.challenge({
      tool,
      args,
      ctx,
      summary: action.summary,
      expectedPhrase: action.expectedPhrase,
      confirmationToken:
        typeof raw[CONFIRMATION_TOKEN_FIELD] === "string"
          ? raw[CONFIRMATION_TOKEN_FIELD]
          : undefined,
      confirmationPhrase:
        typeof raw[CONFIRMATION_PHRASE_FIELD] === "string"
          ? raw[CONFIRMATION_PHRASE_FIELD]
          : undefined,
    });
  }

  const DraftItemSchema = z
    .object({
      product_id: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .describe("Product ID to add to the draft order."),
      quantity: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .describe("Quantity from 1 to 1000; adding the same product again merges quantities."),
    })
    .strict();

  const AddToDraftInput = z
    .object({
      customer_id: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .optional()
        .describe("Existing customer's ID for the draft. Omit to keep the current customer."),
      items: z
        .array(DraftItemSchema)
        .min(1)
        .max(50)
        .optional()
        .describe(
          "Product lines to add or merge into the draft. Omit to change only the customer."
        ),
    })
    .strict()
    .refine(
      (value) =>
        value.customer_id !== undefined || (value.items?.length ?? 0) > 0,
      { message: "Provide customer_id, items, or both.", path: ["customer_id"] }
    );

  const DraftViewSchema = z.object({
    draft_id: z.string(),
    customer_id: z.string().nullable(),
    items: z.array(
      z.object({
        product_id: z.string(),
        quantity: z.number().int(),
      })
    ),
    status: z.enum(["draft", "submitting"]),
    created_at: z.string(),
    updated_at: z.string(),
    claimed_at: z.string().optional(),
  });

  const AddToDraftOutput = z.object({
    draft: DraftViewSchema,
    cacheScope: z.literal("private"),
  });

  const ViewDraftOutput = z.object({
    draft: DraftViewSchema.nullable(),
    cacheScope: z.literal("private"),
  });

  const ClearDraftOutput = z.object({
    cleared: z.boolean(),
    cacheScope: z.literal("private"),
  });

  const EmptyDraftInput = z.object({}).strict();

  const SubmitDraftOutput = CreateOrderOutput.extend({
    draft_id: z.string(),
    cacheScope: z.literal("private"),
  });

  function toDraftView(draft: DraftRecord) {
    return {
      draft_id: draft.id,
      customer_id: draft.customer_id,
      items: draft.items.map((item) => ({
        product_id: item.product_id,
        quantity: item.quantity,
      })),
      status: draft.status,
      created_at: new Date(draft.created_at).toISOString(),
      updated_at: new Date(draft.updated_at).toISOString(),
      ...(draft.claimed_at !== undefined
        ? { claimed_at: new Date(draft.claimed_at).toISOString() }
        : {}),
    };
  }

  function describeDraft(draft: DraftRecord): string {
    const lines =
      draft.items.length === 0
        ? "no product lines yet"
        : draft.items
            .map((item) => `${item.quantity} x ${item.product_id}`)
            .join("; ");
    return (
      `Draft ${draft.id} (${draft.status}): customer ` +
      `${draft.customer_id ?? "(not set)"}; items: ${lines}.`
    );
  }

  function submitDraftResponse(
    order: OrderByDraft | CreateOrderResult,
    draftId: string,
    existingOrder: boolean
  ) {
    const lines = order.items
      .map(
        (item) =>
          `${item.quantity} x ${item.product_name} (${item.product_id}) @ ${item.unit_price_cents} cents = ${item.line_total_cents} cents`
      )
      .join("; ");
    const text = existingOrder
      ? `Order ${order.order_id} was already created for draft ${draftId}; ` +
        `returning it instead of creating a second order.\n` +
        `Customer: ${order.customer_name} (${order.customer_id}); status ` +
        `${order.status}; order date ${order.order_date}.\n` +
        `Lines: ${lines}\nTotal: ${order.total_cents} cents.`
      : `Submitted draft ${draftId} and created order ${order.order_id} for ` +
        `${order.customer_name} (${order.customer_id}) on ${order.order_date}, ` +
        `status ${order.status}.\nLines: ${lines}\nTotal: ${order.total_cents} cents.`;
    return {
      content: [{ type: "text" as const, text }],
      structuredContent: {
        order_id: order.order_id,
        order_date: order.order_date,
        status: order.status as "pending",
        customer_id: order.customer_id,
        customer_name: order.customer_name,
        items: order.items.map((item) => ({
          product_id: item.product_id,
          product_name: item.product_name,
          quantity: item.quantity,
          unit_price_cents: item.unit_price_cents,
          line_total_cents: item.line_total_cents,
        })),
        total_cents: order.total_cents,
        draft_id: draftId,
        cacheScope: "private" as const,
      },
    };
  }

  async function findDraftOrder(draftId: string): Promise<OrderByDraft | null> {
    return tenantDb.forTenant(tenant, (tx) =>
      findOrderByDraftId(tx, orgId, draftId)
    );
  }

  // Serve the built React widgets as ui:// resources (text/html;profile=mcp-app).
  registerWidgetResources(server);

  // Serve skills through the SDK's SkillsExtension: the shared
  // monthly-sales-review skill plus the per-company company-playbook
  // skill. The source is built from this request's tenant, so each
  // company only ever sees its own company-playbook.
  const skillsExtension = new SkillsExtension({
    source: createSkillsSource(tenant, tenantDb, deps.settingsKv),
    cacheHint: { ttlMs: 0, cacheScope: "private" },
  });
  skillsExtension.attach(server);

  // The Tasks extension methods (tasks/get, tasks/update, tasks/cancel) are
  // registered on the underlying protocol when the sales-report Workflow
  // binding exists. Each request must declare the Tasks capability in its
  // per-request _meta envelope; without it, the request is answered -32021
  // before any task is looked up.
  const tasksDeps = deps.reportWorkflow
    ? { tenantDb, tenant, db, workflow: deps.reportWorkflow }
    : undefined;
  if (tasksDeps) {
    installTasksHandlers(server, tasksDeps);
  }

  // Events extension (events/list, poll, subscribe, unsubscribe). Advertised
  // as poll+webhook only (no push). Source of truth for subscriptions is the
  // per-user UserState DO; Neon event_subscriber_index is the fan-out index.
  if (deps.userState) {
    installEventsHandlers(server, {
      tenantDb,
      tenant,
      userState: deps.userState,
      enforceWriteRateLimit,
    });
  }

  // Advertise supported extensions (merged).
  const extensions: { [key: string]: Record<string, never> } = {};
  if (tasksDeps) extensions[TASKS_EXTENSION_ID] = {};
  if (deps.userState) extensions[EVENTS_EXTENSION_ID] = {};
  if (Object.keys(extensions).length > 0) {
    server.server.registerCapabilities({ extensions } as Parameters<typeof server.server.registerCapabilities>[0]);
  }

  // ------------------------------------------------------------------
  // Tool: describe_schema
  // ------------------------------------------------------------------
  server.registerTool(
    "describe_schema",
    {
      scopeChallenge: requireScopes("mcp.read"),
      description:
        "Returns the layout of the business tables (customers, categories, products, " +
        "orders, order_items) plus the teaching table staging.flat_sales: column names, " +
        "types, primary/foreign keys, and constraints (NOT NULL, CHECK, UNIQUE). Never " +
        "returns schema_migrations.",
      inputSchema: DescribeSchemaInput,
      outputSchema: z.object({
        tables: z.array(
          z.object({
            table: z.string(),
            columns: z.array(
              z.object({
                name: z.string(),
                type: z.string(),
                nullable: z.boolean(),
              })
            ),
            keys: z.array(z.string()),
          })
        ),
        cacheScope: z.literal("private"),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async () => {
      try {
        const data = await tenantDb.forTenant(tenant, async (tx) => {
          // Tables (exclude the migrations tracking table).
          const tablesRes = await tx.query(
            `select table_name
             from information_schema.tables
             where table_schema = 'public'
               and table_name <> 'schema_migrations'
             order by table_name`
          );

          const tableNames = tablesRes.rows.map((r) => r.table_name as string);

          if (tableNames.length === 0) return null;

          // Fetch all columns for all tables in a single query.
          const colsRes = await tx.query(
            `select table_name, column_name, data_type, is_nullable
             from information_schema.columns
             where table_schema = 'public'
               and table_name = any($1::text[])
             order by table_name, ordinal_position`,
            [tableNames]
          );

          // Fetch all constraints for all tables in a single query.
          const keysRes = await tx.query(
            `select kcu.table_name, kcu.column_name
             from information_schema.table_constraints tc
             join information_schema.key_column_usage kcu
               on tc.constraint_name = kcu.constraint_name
              and tc.table_schema = kcu.table_schema
             where tc.table_schema = 'public'
               and tc.table_name = any($1::text[])
               and tc.constraint_type in ('PRIMARY KEY', 'FOREIGN KEY')
             order by kcu.table_name, kcu.ordinal_position`,
            [tableNames]
          );

          // Group columns and constraints by table name.
          const columnsByTable = new Map<
            string,
            { name: string; type: string; nullable: boolean }[]
          >();
          const keysByTable = new Map<string, string[]>();
          for (const row of colsRes.rows) {
            const tname = row.table_name as string;
            const list = columnsByTable.get(tname) ?? [];
            list.push({
              name: row.column_name as string,
              type: row.data_type as string,
              nullable: row.is_nullable === "YES",
            });
            columnsByTable.set(tname, list);
          }
          for (const row of keysRes.rows) {
            const tname = row.table_name as string;
            const list = keysByTable.get(tname) ?? [];
            list.push(row.column_name as string);
            keysByTable.set(tname, list);
          }

          const tables = tableNames.map((tableName) => ({
            table: tableName,
            columns: columnsByTable.get(tableName) ?? [],
            keys: keysByTable.get(tableName) ?? [],
          }));

          return {
            tables,
            text:
              `Business schema (company-scoped, org_id on every table):\n\n` +
              tables
                .map(
                  (t) =>
                    `â€¢ ${t.table}\n` +
                    `  columns: ${t.columns.map((c) => `${c.name}${c.nullable ? "?" : ""}: ${c.type}`).join(", ")}\n` +
                    `  keys: ${t.keys.join(", ") || "none"}`
                )
                .join("\n"),
          };
        });

        if (!data) {
          return {
            content: [
              {
                type: "text",
                text: "No tables found in the public schema.",
              },
            ],
            structuredContent: { tables: [], cacheScope: "private" },
          };
        }

        return {
          content: [
            {
              type: "text",
              text: data.text,
            },
          ],
          structuredContent: { tables: data.tables, cacheScope: "private" },
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "describe_schema",
          err,
          "Could not describe the schema. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: search_sales_policy (read-only, pgvector under forced RLS)
  // ------------------------------------------------------------------
  const SearchSalesPolicyInput = z
    .object({
      question: z
        .string()
        .min(1)
        .max(1000)
        .describe(
          "The user's policy question in their own words, for example 'Can I give a customer 15% off?' or 'How long do returns take?'"
        ),
    })
    .strict();

  server.registerTool(
    "search_sales_policy",
    {
      scopeChallenge: requireScopes("mcp.read"),
      description:
        "Search your company's sales policies (discounts, returns, credit terms) " +
        "by meaning. Ask the question in the user's own words. Returns up to three " +
        "matching policy rules, each citing its document, title, line number and " +
        "similarity, or abstained: true when nothing is close enough. When a passage " +
        "is returned, cite its document and line in your answer. When abstained is " +
        "true, say plainly that the company's policies don't cover this; do not guess " +
        "or answer from general knowledge. Read-only and scoped to your company.",
      inputSchema: SearchSalesPolicyInput,
      outputSchema: z.object({
        question: z.string(),
        passages: z.array(
          z.object({
            document_id: z.string(),
            title: z.string(),
            line: z.number().int(),
            content: z.string(),
            similarity: z.number(),
          })
        ),
        abstained: z.boolean(),
        threshold: z.number(),
        cacheScope: z.literal("private"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question }) => {
      try {
        const result = await searchSalesPolicy(
          embeddingEnv,
          tenantDb,
          tenant,
          question
        );
        if (result.abstained) {
          return {
            content: [
              {
                type: "text",
                text:
                  "No policy passage is close enough to answer this question. " +
                  "Tell the user the company's policies don't cover it; do not answer " +
                  "from general knowledge or guess.",
              },
            ],
            structuredContent: ({
              question: question.trim(),
              passages: [],
              abstained: true,
              threshold: result.threshold,
              cacheScope: "private" as const,
            }),
          };
        }
        return {
          content: [
            {
              type: "text",
              text:
                UNTRUSTED_TEXT_NOTICE +
                "\n\nMatching policy passages (cite document and line in your answer):\n" +
                result.passages
                  .map(
                    (p, i) =>
                      `${i + 1}. ${p.document_id} (${p.title}) line ${p.line} ` +
                      `[similarity ${p.similarity.toFixed(3)}]: ${p.content}`
                  )
                  .join("\n"),
            },
          ],
          structuredContent: ({
            question: question.trim(),
            passages: result.passages,
            abstained: false,
            threshold: result.threshold,
            cacheScope: "private" as const,
          }),
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "search_sales_policy",
          err,
          "Could not search the company's policies right now. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: find_products (read-only, product description embeddings under RLS)
  // ------------------------------------------------------------------
  const FindProductsInput = z
    .object({
      query: z
        .string()
        .min(1)
        .max(1000)
        .describe(
          "What the user is looking for in their own words, for example 'something for video calls' or 'a comfortable chair'"
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(10)
        .optional()
        .describe("Maximum number of products to return (1 to 10, default 5)"),
    })
    .strict();

  server.registerTool(
    "find_products",
    {
      scopeChallenge: requireScopes("mcp.read"),
      description:
        "Find products in your company's catalog by meaning from their descriptions, " +
        "for example 'something for keeping vaccines cold' or 'a webcam for video calls', " +
        "and by words for product codes, SKUs and names such as 'SKU-HUB-07'. " +
        "To list the company's products (for example when the user says 'show me my products' " +
        "or 'all products'), pass a catalog browse query such as 'all products'. " +
        "Returns matching products with product_id, name, sku, category, price_cents, " +
        "description, similarity and match ('words', 'meaning', 'both' or 'browse'), or " +
        "abstained: true when nothing is close enough. Cite the products you use in " +
        "your answer; when abstained is true, say the catalog has nothing close " +
        "instead of inventing a product. Read-only and scoped to your company.",
      inputSchema: FindProductsInput,
      outputSchema: z.object({
        query: z.string(),
        products: z.array(
          z.object({
            product_id: z.string(),
            name: z.string(),
            sku: z.string(),
            category: z.string(),
            price_cents: z.number().int(),
            description: z.string(),
            similarity: z.number(),
            match: z.enum(["words", "meaning", "both", "browse"]),
          })
        ),
        abstained: z.boolean(),
        threshold: z.number(),
        cacheScope: z.literal("private"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, limit }) => {
      try {
        const result = await findProducts(
          embeddingEnv,
          tenantDb,
          tenant,
          query,
          limit ?? 5
        );
        if (result.abstained) {
          return {
            content: [
              {
                type: "text",
                text:
                  "No product description is close enough to this search. " +
                  "Tell the user their catalog has nothing close; do not invent a product.",
              },
            ],
            structuredContent: ({
              query: query.trim(),
              products: [],
              abstained: true,
              threshold: result.threshold,
              cacheScope: "private" as const,
            }),
          };
        }
        return {
          content: [
            {
              type: "text",
              text:
                UNTRUSTED_TEXT_NOTICE +
                "\n\nMatching products (cite the product name or product_id in your answer):\n" +
                result.products
                  .map(
                    (p, i) =>
                      `${i + 1}. ${p.name} (${p.product_id}, ${p.sku}, category ${p.category}, ` +
                      `${p.price_cents} cents) [match ${p.match}, similarity ${p.similarity.toFixed(3)}]: ${p.description}`
                  )
                  .join("\n"),
            },
          ],
          structuredContent: ({
            query: query.trim(),
            products: result.products,
            abstained: false,
            threshold: result.threshold,
            cacheScope: "private" as const,
          }),
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "find_products",
          err,
          "Could not search the product catalog right now. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: add_policy_document (admin only, replaces one document)
  // ------------------------------------------------------------------
  const AddPolicyDocumentInput = z
    .object({
      document_id: z
        .string()
        .trim()
        .min(1)
        .max(64)
        .regex(/^[a-z0-9][a-z0-9_-]*$/, "Use lowercase letters, numbers, hyphens or underscores.")
        .describe(
          "Stable ID for the policy document, lowercase letters, numbers, hyphens or underscores, for example 'returns' or 'warranty_policy'"
        ),
      title: z
        .string()
        .min(1)
        .max(120)
        .optional()
        .describe(
          "Document title. Optional if the text starts with a markdown heading such as '# Returns Policy'"
        ),
      text: z
        .string()
        .min(1)
        .max(50_000)
        .describe(
          "The policy document text. Start with a markdown heading and put one numbered rule per line; each rule becomes one searchable, citable passage"
        ),
    })
    .strict();

  server.registerTool(
    "add_policy_document",
    {
      scopeChallenge: requireScopes("mcp.admin"),
      description:
        "Add or replace one of your company's policy documents (admin only; members " +
        "receive a 403-style error). Splits the document into one passage per numbered " +
        "rule, embeds each rule with the same model used for search, and replaces the " +
        "previous version of that document_id in one transaction so search never mixes " +
        "old and new rules. Keep each rule on its own numbered line and the document " +
        "under 20,000 characters and 200 rules. If the new document fails to embed or " +
        "save, the previous version stays in place.",
      inputSchema: withConfirmationFields(AddPolicyDocumentInput),
      outputSchema: z.object({
        document_id: z.string(),
        title: z.string(),
        passages: z.number().int(),
        replaced: z.literal(true),
        cacheScope: z.literal("private"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, ctx) => {
      const limited = await enforceWriteRateLimit("add_policy_document");
      if (limited) return limited;
      if (tenant.role !== "admin") {
        return toolRejection(
          orgId,
          "add_policy_document",
          "Forbidden: add_policy_document requires the admin role."
        );
      }
      const confirmation = await confirmDestructive(
        "add_policy_document",
        args,
        ctx
      );
      if (confirmation) return confirmation;

      const parsed = AddPolicyDocumentInput.safeParse(coreArgs(args));
      if (!parsed.success) {
        const details = parsed.error.issues
          .map(
            (issue) =>
              `${issue.path.length > 0 ? issue.path.join(".") : "input"}: ${issue.message}`
          )
          .join("; ");
        return toolRejection(
          orgId,
          "add_policy_document",
          `Invalid policy document input: ${details}.`
        );
      }

      try {
        const result = await addPolicyDocument(
          embeddingEnv,
          tenantDb,
          tenant,
          {
            documentId: parsed.data.document_id,
            title: parsed.data.title,
            text: parsed.data.text,
          }
        );
        return {
          content: [
            {
              type: "text",
              text:
                `Saved policy document '${result.document_id}' (${result.title}) ` +
                `with ${result.passages} rule passage${result.passages === 1 ? "" : "s"}. ` +
                "The previous version was replaced; search will now cite these rules.",
            },
          ],
          structuredContent: {
            ...result,
            replaced: true as const,
            cacheScope: "private" as const,
          },
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "add_policy_document",
          err,
          "Could not save the policy document. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: answer_business_question
  // ------------------------------------------------------------------
  server.registerTool(
    "answer_business_question",
    {
      scopeChallenge: requireScopes("mcp.read"),
      description:
        "Answers one named business question from the normalized sales data. " +
        "Pick the named question that matches what the user asked. " +
        "Use order_detail for a specific order and supply its order_id. " +
        "All answers are read-only and scoped to your company.",
      inputSchema: AnswerBusinessQuestionInput,
      outputSchema: z.object({
        question: z.string(),
        rows: z.array(z.record(z.string(), z.unknown())),
        columns: z.array(z.string()),
        rowCount: z.number().int(),
        cacheScope: z.literal("private"),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ question, limit, offset, order_id }) => {
      const def = QUESTION_SQL[question];
      if (!def) {
        return toolRejection(
          orgId,
          "answer_business_question",
          `Unknown question: '${question}'.`
        );
      }

      // order_detail needs an order_id; the other nine questions ignore it.
      if (def.usesOrderId && !order_id) {
        return toolRejection(
          orgId,
          "answer_business_question",
          "Question 'order_detail' requires an order_id parameter."
        );
      }

      try {
        // Build parameter list: $1 = org_id, then $2 = order_id when the
        // question uses it, then limit, offset. The stored SQL in sales.ts
        // leaves a gap at $3 for non-order questions ($3/$4) and at $3 for
        // order_detail ($4/$5), so remap to a contiguous parameter list.
        const params: unknown[] = [orgId];
        let sql = def.sql;
        let paramIndex = 2;
        if (def.usesOrderId) {
          params.push(order_id);
          paramIndex++;
          // order_detail's SQL uses $1, $2, $4, $5.
          sql = sql.replace(/\$4/g, `$${paramIndex++}`);
          params.push(limit ?? 20);
          sql = sql.replace(/\$5/g, `$${paramIndex++}`);
          params.push(offset ?? 0);
        } else {
          // The other questions use $1, $3, $4.
          sql = sql.replace(/\$3/g, `$${paramIndex++}`);
          params.push(limit ?? 20);
          sql = sql.replace(/\$4/g, `$${paramIndex++}`);
          params.push(offset ?? 0);
        }

        const res = await tenantDb.forTenant(tenant, (tx) =>
          tx.query(sql, params)
        );

        // Column names from the query result.
        const columns: string[] = [];
        for (const field of res.fields) {
          columns.push(field.name);
        }

        return {
          content: [
            {
              type: "text",
              text:
                UNTRUSTED_TEXT_NOTICE +
                `\n\nQuestion: ${question}\n` +
                `Rows returned: ${res.rowCount}\n\n` +
                res.rows
                  .map(
                    (row: Record<string, unknown>, i: number) => {
                      const cells = columns.map((c) => `${c}=${row[c]}`).join(", ");
                      return `${i + 1}. ${cells}`;
                    }
                  )
                  .join("\n") || "(no rows)",
            },
          ],
          structuredContent: ({
            question,
            rows: res.rows,
            columns,
            rowCount: res.rowCount,
            cacheScope: "private",
          }),
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "answer_business_question",
          err,
          "Could not answer the question. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: list_orders
  // ------------------------------------------------------------------
  registerAppTool(
    server,
    "list_orders",
    {
      scopeChallenge: requireScopes("mcp.read"),
      description:
        "Browse your company's individual orders, newest first, one row per order with " +
        "customer, city, status, item count and total. Use it when the user asks to see, list, " +
        "find or check orders: recent orders, one customer's orders, orders in a date range, or " +
        "orders that include a product. Optional filters: inclusive date range (from/to as " +
        "YYYY-MM-DD), customer_id, product_id; uses cursor pagination through nextCursor. " +
        "Returns one small page, not the whole table, and is capped to stay under chat size " +
        "limits; if rows were left out, truncated says how many. Read-only and scoped to your " +
        "company. In clients that support MCP Apps the result opens the interactive orders " +
        "table; every client still gets the text list.",
      // @ts-expect-error Zod 4 ZodObject vs MCP/ext-apps registerAppTool overload; runtime-validated.
      inputSchema: ListOrdersInput,
      outputSchema: ListOrdersOutput.extend({
        cacheScope: z.literal("private"),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true },
      _meta: { ui: { resourceUri: WIDGET_URIS.ordersTable } },
    },
    async ({ from, to, customer_id, product_id, limit, cursor }) => {
      try {
        const result = fitOrdersPayload(
          await tenantDb.forTenant(tenant, (tx) =>
            listOrders(tx, orgId, {
              from,
              to,
              customer_id,
              product_id,
              limit,
              cursor,
            })
          )
        );

        const truncatedNote =
          result.truncated && result.truncated > 0
            ? `\n\n${result.truncated} more rows were left out to keep the response ` +
              "under the chat's size limit. Narrow the filters or fetch the next page."
            : "";
        const text =
          result.count === 0
            ? "No orders matched those filters." + truncatedNote
            : `Orders (${result.count}):\n` +
              result.orders
                .map(
                  (o, i) =>
                    `${i + 1}. ${o.order_id} Â· ${o.order_date} Â· ${o.status} Â· ` +
                    `${o.customer_name} (${o.customer_city}) Â· ${o.item_count} items Â· ` +
                    `${o.total_cents} cents`
                )
                .join("\n") +
              (result.nextCursor
                ? `\n\nNext page cursor: ${result.nextCursor}`
                : "\n\nNo more pages.") +
              truncatedNote + "\n\n" + UNTRUSTED_TEXT_NOTICE;

        return {
          content: [{ type: "text", text }],
          structuredContent: ({ ...result, cacheScope: "private" as const }),
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "list_orders",
          err,
          "Could not list orders. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: get_sales_summary
  // ------------------------------------------------------------------
  registerAppTool(
    server,
    "get_sales_summary",
    {
      scopeChallenge: requireScopes("mcp.read"),
      description:
        "Summarize your company's sales totals grouped by month (last 12 months), product or " +
        "customer. Use it when the user wants a summary, trend or comparison rather than " +
        "individual orders: sales by month, best-selling products by revenue, or top customers " +
        "by spend. Set group_by to match the ask (month for a trend, product for what sells, " +
        "customer for who spends) and use limit to keep the response small (1-100, default 20). " +
        "The result is capped to stay under chat size limits; if rows were left out, truncated " +
        "says how many. Read-only and scoped to your company. In clients that support MCP " +
        "Apps the result opens the interactive sales chart; every client still gets the text " +
        "summary.",
      // @ts-expect-error Zod 4 ZodObject vs MCP/ext-apps registerAppTool overload; runtime-validated.
      inputSchema: GetSalesSummaryInput,
      outputSchema: GetSalesSummaryOutput.extend({
        cacheScope: z.literal("private"),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true },
      _meta: { ui: { resourceUri: WIDGET_URIS.salesChart } },
    },
    async ({ group_by, limit }) => {
      try {
        const result = fitSalesSummaryPayload(
          await tenantDb.forTenant(tenant, (tx) =>
            getSalesSummary(tx, orgId, { group_by, limit })
          )
        );

        const columns =
          result.rows.length > 0 ? Object.keys(result.rows[0]!) : [];
        const rowsText =
          result.rows.length === 0
            ? "(no rows)"
            : result.rows
                .map(
                  (row, i) =>
                    `${i + 1}. ` +
                    columns.map((c) => `${c}=${String(row[c])}`).join(", ")
                )
                .join("\n");
        const truncatedNote =
          result.truncated && result.truncated > 0
            ? `\n\n${result.truncated} more groups were left out to keep the response ` +
              "under the chat's size limit. Lower the limit or use a narrower summary."
            : "";

        return {
          content: [
            {
              type: "text",
              text:
                `Sales summary by ${result.group_by} (${result.count} groups):\n\n` +
                rowsText +
                truncatedNote,
            },
          ],
          structuredContent: ({ ...result, cacheScope: "private" as const }),
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "get_sales_summary",
          err,
          "Could not get the sales summary. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: open_order_form (model-facing; opens the OrderForm widget)
  // ------------------------------------------------------------------
  // The model can only *open* the form. It creates nothing: the user fills
  // in and submits the form, and the OrderForm widget calls create_order
  // with the user's input.
  registerAppTool(
    server,
    "open_order_form",
    {
      scopeChallenge: requireScopes("mcp.read"),
      description:
        "Opens the order-entry form so the user can place a new order for an existing customer. " +
        "Use it when the user wants to enter, place or create an order. It creates nothing " +
        "itself: the user picks the customer, products and quantities in the form and submits " +
        "it, and the form then calls create_order. Optional customer_id and product_id only " +
        "prefill the form. In clients that support MCP Apps the result opens the order form; " +
        "other clients get the prefill values as text.",
      // @ts-expect-error Zod 4 ZodObject vs MCP/ext-apps registerAppTool overload; runtime-validated.
      inputSchema: OpenOrderFormInput,
      outputSchema: OpenOrderFormOutput,
      annotations: { readOnlyHint: true, idempotentHint: true },
      _meta: { ui: { resourceUri: WIDGET_URIS.orderForm } },
    },
    async (args) => {
      // Re-validate the model's arguments; they are untrusted input.
      const parsed = OpenOrderFormInput.safeParse(args);
      if (!parsed.success) {
        const details = parsed.error.issues
          .map(
            (issue) =>
              `${issue.path.length > 0 ? issue.path.join(".") : "input"}: ${issue.message}`
          )
          .join("; ");
        return toolRejection(
          orgId,
          "open_order_form",
          `Invalid prefill input: ${details}.`
        );
      }

      const prefill: { customer_id?: string; product_id?: string } = {};
      if (parsed.data.customer_id !== undefined) {
        prefill.customer_id = parsed.data.customer_id;
      }
      if (parsed.data.product_id !== undefined) {
        prefill.product_id = parsed.data.product_id;
      }

      const hints = [
        prefill.customer_id ? `customer ${prefill.customer_id}` : null,
        prefill.product_id ? `product ${prefill.product_id}` : null,
      ].filter((hint): hint is string => hint !== null);

      return {
        content: [
          {
            type: "text",
            text:
              "Order form ready. Fill in the customer, products and quantities, then " +
              "submit the form to create the order." +
              (hints.length > 0 ? ` Prefilled: ${hints.join(", ")}.` : ""),
          },
        ],
        structuredContent: { prefill, cacheScope: "private" },
      };
    }
  );

  // ------------------------------------------------------------------
  // Tool: create_order (app-only; called by the OrderForm widget)
  // ------------------------------------------------------------------
  // Hidden from the model with visibility ["app"], so an order is created
  // only when the user submits the OrderForm widget. Visibility is not
  // access control: the server still resolves the company from the verified
  // token, re-checks membership and role per request, and checks product
  // ownership inside the tenant transaction on every call.
  registerAppTool(
    server,
    "create_order",
    {
      scopeChallenge: requireScopes("mcp.write"),
      description:
        "Create one pending order for an existing customer in your company, with one or more " +
        "product lines (customer_id plus items with product_id and quantity from 1 to 1000; " +
        "each product_id once). Called only by the OrderForm widget; hidden from the model, so " +
        "an order is created only when a user submits the form. The server looks up each " +
        "product's current price and stores it on the line; do not send prices, totals, org_id " +
        "or an order_id. The order and all lines are written in one transaction, so if any line " +
        "fails nothing is saved. Returns the created order with its server-assigned order_id, " +
        "status and line totals.",
      // @ts-expect-error Zod 4 ZodObject vs MCP/ext-apps registerAppTool overload; runtime-validated.
      inputSchema: CreateOrderInput,
      outputSchema: CreateOrderOutput.extend({
        cacheScope: z.literal("private"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      // Called only by the OrderForm widget, never by the model.
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      const limited = await enforceWriteRateLimit("create_order");
      if (limited) return limited;
      const parsed = CreateOrderInput.safeParse(args);
      if (!parsed.success) {
        const details = parsed.error.issues
          .map(
            (issue) =>
              `${issue.path.length > 0 ? issue.path.join(".") : "input"}: ${issue.message}`
          )
          .join("; ");
        return toolRejection(
          orgId,
          "create_order",
          `Invalid order input: ${details}.`
        );
      }

      try {
        const outbox: OutboxEventRecord[] = [];
        const requestId = crypto.randomUUID();
        const envelope = { orgId: tenant.orgId, userId: tenant.userId, requestId };
        const result = await tenantDb.forTenant(tenant, async (tx) => {
          const created = await createOrder(tx, orgId, parsed.data);
          if (deps.eventQueue) {
            await emitOrderCreatedEvents(
              tx,
              tenant,
              envelope,
              {
                order_id: created.order_id,
                order_date: created.order_date,
                customer_name: created.customer_name,
                total_cents: created.total_cents,
                item_count: created.items.length,
              },
              outbox
            );
          }
          return created;
        });

        // Publish after commit. A failed send leaves the outbox row pending;
        // the row is the source of truth and can be re-published.
        if (deps.eventQueue && outbox.length > 0) {
          try {
            await publishOutboxEvents(deps.eventQueue, envelope, outbox);
          } catch {
            console.error(
              JSON.stringify({
                event: "event_publish_failed",
                orgId,
                requestId,
                count: outbox.length,
              })
            );
          }
        }

        const lines = result.items
          .map(
            (item) =>
              `${item.quantity} x ${item.product_name} (${item.product_id}) @ ${item.unit_price_cents} cents = ${item.line_total_cents} cents`
          )
          .join("; ");

        return {
          content: [
            {
              type: "text",
              text:
                `Created order ${result.order_id} for ${result.customer_name} ` +
                `(${result.order_date}, status ${result.status}).\n` +
                `Lines: ${lines}\nTotal: ${result.total_cents} cents.`,
            },
          ],
          structuredContent: ({ ...result, cacheScope: "private" as const }),
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "create_order",
          err,
          "Could not create the order. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: bulk_import_orders (admin only; queue producer)
  // ------------------------------------------------------------------
  // The tool records the import and its pending rows in Neon, sends one queue
  // message per batch of 50 rows (each wrapped in the tenant envelope), and
  // returns at once. The Worker's queue() handler processes the rows later.
  server.registerTool(
    "bulk_import_orders",
    {
      scopeChallenge: requireScopes("mcp.admin"),
      description:
        "Start a bulk order import from CSV text (admin only; members receive a " +
        "403-style error). The CSV must have the exact header " +
        "order_ref,order_date,customer_id,product_id,quantity. Each data row becomes " +
        "one pending order with one line item; unit prices always come from the " +
        "catalog, never from the file. Accepts up to 2,000 data rows and 256 KB per " +
        "call. Returns an import_id immediately and processes the rows in the " +
        "background, so check progress with get_import_status instead of waiting.",
      inputSchema: withConfirmationFields(BulkImportOrdersInput),
      outputSchema: BulkImportOrdersOutput.extend({
        cacheScope: z.literal("private"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, ctx) => {
      const limited = await enforceWriteRateLimit("bulk_import_orders");
      if (limited) return limited;
      if (tenant.role !== "admin") {
        return toolRejection(
          orgId,
          "bulk_import_orders",
          "Forbidden: bulk_import_orders requires the admin role."
        );
      }
      const confirmation = await confirmDestructive(
        "bulk_import_orders",
        args,
        ctx
      );
      if (confirmation) return confirmation;

      const parsed = BulkImportOrdersInput.safeParse(coreArgs(args));
      if (!parsed.success) {
        const details = parsed.error.issues
          .map(
            (issue) =>
              `${issue.path.length > 0 ? issue.path.join(".") : "input"}: ${issue.message}`
          )
          .join("; ");
        return toolRejection(
          orgId,
          "bulk_import_orders",
          `Invalid import input: ${details}.`
        );
      }

      if (!deps.orderImportsQueue) {
        return toolFailure(
          orgId,
          "bulk_import_orders",
          new Error("ORDER_IMPORTS queue binding is not configured"),
          "Order imports are not available right now. Please try again later."
        );
      }

      try {
        const result = await bulkImportOrders(
          tenantDb,
          tenant,
          parsed.data.csv,
          deps.orderImportsQueue
        );
        return {
          content: [
            {
              type: "text",
              text:
                `Started import ${result.import_id}: ${result.total_rows} row` +
                `${result.total_rows === 1 ? "" : "s"} queued in ${result.message_count} ` +
                `message${result.message_count === 1 ? "" : "s"}. Check progress, ` +
                `including failed rows and reasons, with get_import_status and ` +
                `import_id '${result.import_id}'.`,
            },
          ],
          structuredContent: { ...result, cacheScope: "private" as const },
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "bulk_import_orders",
          err,
          "Could not start the import. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: get_import_status (own imports only)
  // ------------------------------------------------------------------
  // Read-only: any current member can check an import they started, so a
  // demoted admin can still see why their import was refused. Another user's
  // or company's import ID returns the same "not found" message.
  server.registerTool(
    "get_import_status",
    {
      scopeChallenge: requireScopes("mcp.read"),
      description:
        "Check a bulk order import you started: rows done, rows failed with row " +
        "numbers and reasons (summarized if there are many), rows pending, whether " +
        "the import is finished, and the refusal reason if it was stopped. Read-only; " +
        "returns your own imports only.",
      inputSchema: GetImportStatusInput,
      outputSchema: GetImportStatusOutput.extend({
        cacheScope: z.literal("private"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const parsed = GetImportStatusInput.safeParse(args);
      if (!parsed.success) {
        const details = parsed.error.issues
          .map(
            (issue) =>
              `${issue.path.length > 0 ? issue.path.join(".") : "input"}: ${issue.message}`
          )
          .join("; ");
        return toolRejection(
          orgId,
          "get_import_status",
          `Invalid import status input: ${details}.`
        );
      }

      try {
        const result = await getImportStatus(
          tenantDb,
          tenant,
          parsed.data.import_id
        );
        const lines = [
          `Import ${result.import_id}: ${result.status}: ${result.rows_done} done, ` +
            `${result.rows_failed} failed, ${result.rows_pending} pending of ` +
            `${result.total_rows} rows.`,
        ];
        if (result.refusal_reason) {
          lines.push(`Refused: ${result.refusal_reason}`);
        }
        if (result.failures.length > 0) {
          lines.push("Failed rows:");
          for (const failure of result.failures) {
            lines.push(
              `- row ${failure.row_number}` +
                `${failure.order_ref ? ` (order ${failure.order_ref})` : ""}: ${failure.reason}`
            );
          }
          if (result.failures_omitted > 0) {
            lines.push(
              `... and ${result.failures_omitted} more failed row` +
                `${result.failures_omitted === 1 ? "" : "s"}.`
            );
          }
        }
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: { ...result, cacheScope: "private" as const },
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "get_import_status",
          err,
          "Could not read the import status. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: start_sales_report (any member; starts a Workflow)
  // ------------------------------------------------------------------
  // The tool records a queued reports row and starts the Workflow with the
  // run ID and the step 7 tenant envelope as its params, then returns at once.
  // The Workflow freezes a snapshot of the year's orders and computes the
  // report in durable steps; get_report_status checks it and an admin's
  // approve_report releases the publish step.
  server.registerTool(
    "start_sales_report",
    {
      scopeChallenge: requireScopes("mcp.write"),
      description:
        "Start a background sales report for one calendar year of your company's " +
        "orders (default: the current UTC year). Returns a run_id immediately; the " +
        "Workflow freezes a snapshot of the year's orders, computes monthly, product " +
        "and customer totals in durable pages, then waits for an admin's approval " +
        "before publishing. Check progress with get_report_status; an admin publishes " +
        "an awaiting report with approve_report. Orders added after the run starts are " +
        "not included. Any member can start a report; each call starts a new run.",
      inputSchema: StartSalesReportInput,
      outputSchema: StartSalesReportOutput.extend({
        cacheScope: z.literal("private"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      const limited = await enforceWriteRateLimit("start_sales_report");
      if (limited) return limited;

      const parsed = StartSalesReportInput.safeParse(args);
      if (!parsed.success) {
        const details = parsed.error.issues
          .map(
            (issue) =>
              `${issue.path.length > 0 ? issue.path.join(".") : "input"}: ${issue.message}`
          )
          .join("; ");
        return toolRejection(
          orgId,
          "start_sales_report",
          `Invalid report input: ${details}.`
        );
      }

      if (!deps.reportWorkflow) {
        return toolFailure(
          orgId,
          "start_sales_report",
          new Error("REPORT_WORKFLOW binding is not configured"),
          "Sales reports are not available right now. Please try again later."
        );
      }

      try {
        const result = await startSalesReport(
          tenantDb,
          tenant,
          deps.reportWorkflow,
          parsed.data.year
        );
        return {
          content: [
            {
              type: "text",
              text:
                `Started sales report run '${result.run_id}' for ${result.year}. ` +
                `It is queued now; check progress with get_report_status and run_id ` +
                `'${result.run_id}'. An admin can publish it with approve_report once ` +
                `it is awaiting approval.`,
            },
          ],
          structuredContent: { ...result, cacheScope: "private" as const },
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "start_sales_report",
          err,
          "Could not start the sales report. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: get_report_status (any member; own company's runs only)
  // ------------------------------------------------------------------
  // Read-only. The report row carries company-scoped status, current step,
  // progress and saved summary; while active, the Workflow binding's status is
  // also read so a crashed instance is reported as failed. Another company's
  // run ID returns the same "not found" message.
  server.registerTool(
    "get_report_status",
    {
      scopeChallenge: requireScopes("mcp.read"),
      description:
        "Check a sales report run: its status (including awaiting_confirmation, " +
        "which is waiting for the client to confirm the range, and cancelled, " +
        "which records its cancel reason), current step, pages done, order " +
        "count, any failure reason, and, when the report is awaiting approval or " +
        "published, a short summary (total cents, monthly totals, top products and " +
        "top customers). Use it after start_sales_report and to see whether an admin " +
        "still needs to approve_report. Read-only and scoped to your company.",
      inputSchema: GetReportStatusInput,
      outputSchema: GetReportStatusOutput.extend({
        cacheScope: z.literal("private"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const parsed = GetReportStatusInput.safeParse(args);
      if (!parsed.success) {
        const details = parsed.error.issues
          .map(
            (issue) =>
              `${issue.path.length > 0 ? issue.path.join(".") : "input"}: ${issue.message}`
          )
          .join("; ");
        return toolRejection(
          orgId,
          "get_report_status",
          `Invalid report status input: ${details}.`
        );
      }

      if (!deps.reportWorkflow) {
        return toolFailure(
          orgId,
          "get_report_status",
          new Error("REPORT_WORKFLOW binding is not configured"),
          "Sales reports are not available right now. Please try again later."
        );
      }

      try {
        const result = await getReportStatus(
          tenantDb,
          tenant,
          deps.reportWorkflow,
          parsed.data.run_id
        );
        const lines = [
          `Sales report ${result.run_id} (${result.year}): ${result.status}.`,
        ];
        if (result.from && result.to) {
          lines.push(`Range: ${result.from} to ${result.to}.`);
        }
        if (result.status === "published") {
          lines.push("The report is published.");
        } else if (result.status === "refused") {
          lines.push("The report was refused and was not published.");
        } else if (result.status === "failed") {
          lines.push(
            `The report failed at step '${result.failed_step ?? result.current_step}'.`
          );
        } else if (result.status === "cancelled") {
          lines.push("The report was cancelled.");
        } else if (result.status === "awaiting_confirmation") {
          lines.push(
            "The report is waiting for the client to confirm the range " +
              "before the Workflow starts."
          );
        } else {
          lines.push(`Current step: ${result.current_step}.`);
        }
        lines.push(
          `Pages done: ${result.pages_done} of ${result.pages_total}. ` +
            `Orders: ${result.order_count === null ? "not counted yet" : result.order_count}.`
        );
        if (result.reason) {
          lines.push(`Reason: ${result.reason}`);
        }
        if (result.summary) {
          lines.push(
            `Summary: ${result.summary.order_count} orders, total ` +
              `${result.summary.total_cents} cents.`
          );
          const activeMonths = result.summary.monthly.filter(
            (month) => month.order_count > 0 || month.total_cents > 0
          );
          if (activeMonths.length > 0) {
            lines.push(
              "Monthly: " +
                activeMonths
                  .map(
                    (month) =>
                      `${month.month}=${month.total_cents} cents (${month.order_count} orders)`
                  )
                  .join(", ")
            );
          }
          if (result.summary.top_products.length > 0) {
            lines.push(
              "Top products: " +
                result.summary.top_products
                  .map(
                    (product) =>
                      `${product.name} (${product.revenue_cents} cents, ${product.units} units)`
                  )
                  .join(", ")
            );
          }
          if (result.summary.top_customers.length > 0) {
            lines.push(
              "Top customers: " +
                result.summary.top_customers
                  .map(
                    (customer) =>
                      `${customer.name} (${customer.revenue_cents} cents, ${customer.order_count} orders)`
                  )
                  .join(", ")
            );
          }
        }
        if (result.status === "awaiting_approval") {
          lines.push("An admin can publish it with approve_report.");
        } else if (result.status === "queued" || result.status === "running") {
          lines.push("The report is still running; check again with get_report_status.");
        } else if (result.status === "awaiting_confirmation") {
          lines.push(
            "Confirm the range with the task input request (tasks/update) " +
              "or, without the Tasks extension, choose a range of at most " +
              REPORT_MAX_CONFIRMATION_SPAN_MONTHS +
              " months with generate_sales_report."
          );
        }
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: { ...result, cacheScope: "private" as const },
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "get_report_status",
          err,
          "Could not read the report status. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: approve_report (admin only; sends the Workflow's approval event)
  // ------------------------------------------------------------------
  // Only an admin can approve, and only a report awaiting approval. The
  // publish step re-checks the approver's current role and the starter's
  // membership in D1 right before publishing, so a demotion after this call
  // still stops publication and marks the report refused.
  server.registerTool(
    "approve_report",
    {
      scopeChallenge: requireScopes("mcp.admin"),
      description:
        "Approve a sales report that is awaiting approval so its Workflow " +
        "publishes it (admin only; members receive a 403-style error). Sends the " +
        "approval event to the run; the publish step re-checks that the approving " +
        "user is still an admin and that the user who started the run is still a " +
        "member before publishing. Only works while the run is awaiting approval; " +
        "check get_report_status first.",
      inputSchema: withConfirmationFields(ApproveReportInput),
      outputSchema: ApproveReportOutput.extend({
        cacheScope: z.literal("private"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, ctx) => {
      const limited = await enforceWriteRateLimit("approve_report");
      if (limited) return limited;
      if (tenant.role !== "admin") {
        return toolRejection(
          orgId,
          "approve_report",
          "Forbidden: approve_report requires the admin role."
        );
      }
      const confirmation = await confirmDestructive(
        "approve_report",
        args,
        ctx
      );
      if (confirmation) return confirmation;

      const parsed = ApproveReportInput.safeParse(coreArgs(args));
      if (!parsed.success) {
        const details = parsed.error.issues
          .map(
            (issue) =>
              `${issue.path.length > 0 ? issue.path.join(".") : "input"}: ${issue.message}`
          )
          .join("; ");
        return toolRejection(
          orgId,
          "approve_report",
          `Invalid approval input: ${details}.`
        );
      }

      if (!deps.reportWorkflow) {
        return toolFailure(
          orgId,
          "approve_report",
          new Error("REPORT_WORKFLOW binding is not configured"),
          "Sales reports are not available right now. Please try again later."
        );
      }

      try {
        const result = await approveReport(
          tenantDb,
          tenant,
          deps.reportWorkflow,
          parsed.data.run_id
        );
        return {
          content: [
            {
              type: "text",
              text:
                `Approval sent for sales report ${result.run_id}. The publish step ` +
                `re-checks your admin role and the starter's membership before ` +
                `publishing; check the result with get_report_status.`,
            },
          ],
          structuredContent: { ...result, cacheScope: "private" as const },
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "approve_report",
          err,
          "Could not approve the sales report. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: generate_sales_report (task-aware; opens the TaskStatus widget)
  // ------------------------------------------------------------------
  // With the Tasks capability the tool returns a task handle: the taskId is
  // the run_id. Clients that declared Tasks track the task with tasks/get,
  // answer the range-confirmation input request with tasks/update, and cancel
  // it with tasks/cancel. Without the capability the tool returns a normal
  // result and the run is tracked with get_report_status.
  registerAppTool(
    server,
    "generate_sales_report",
    {
      scopeChallenge: requireScopes("mcp.write"),
      description:
        "Start a background sales report for one optional closed month range " +
        "(from/to as YYYY-MM; omit both to report the current UTC year). " +
        "Clients that declare the MCP Tasks extension get a task handle " +
        "(taskId is the run_id) instead of a normal result: track the task " +
        "with tasks/get, cancel it with tasks/cancel, and use tasks/update to " +
        "answer the input request that confirms a range wider than 12 " +
        "months. The TaskStatus widget shows the task's progress and, when " +
        "the report is finished, its result. Clients that don't declare " +
        "Tasks get a normal result; ranges over 12 months are then refused " +
        "up front, so use start_sales_report for a single-year report or a " +
        "range of at most 12 months. Input is untrusted and validated, and " +
        "the run is scoped to your company.",
      // @ts-expect-error Zod 4 ZodObject vs MCP/ext-apps registerAppTool overload; runtime-validated.
      inputSchema: GenerateSalesReportInput,
      execution: { taskSupport: "optional" },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: WIDGET_URIS.taskStatus } },
    },
    async (args, ctx) => {
      const limited = await enforceWriteRateLimit("generate_sales_report");
      if (limited) return limited;

      const parsed = GenerateSalesReportInput.safeParse(args);
      if (!parsed.success) {
        const details = parsed.error.issues
          .map(
            (issue) =>
              `${issue.path.length > 0 ? issue.path.join(".") : "input"}: ${issue.message}`
          )
          .join("; ");
        return toolRejection(
          orgId,
          "generate_sales_report",
          `Invalid report input: ${details}.`
        );
      }

      let range: { from: string; to: string };
      try {
        range = resolveReportRangeInput(parsed.data);
      } catch (err) {
        return toolFailure(
          orgId,
          "generate_sales_report",
          err,
          "Could not start the sales report. Please try again."
        );
      }

      if (!deps.reportWorkflow || !tasksDeps) {
        return toolFailure(
          orgId,
          "generate_sales_report",
          new Error("REPORT_WORKFLOW binding is not configured"),
          "Sales reports are not available right now. Please try again later."
        );
      }

      const monthCount = reportMonthCount(range.from, range.to);
      const tasksCapable = clientSupportsTasks(ctx);

      // Without the Tasks capability, a range wider than the
      // confirmation span cannot be asked for, so refuse it up front.
      if (!tasksCapable && monthCount > REPORT_MAX_CONFIRMATION_SPAN_MONTHS) {
        return toolRejection(
          orgId,
          "generate_sales_report",
          `This client does not support the MCP Tasks extension, so a report ` +
            `range may not span more than ${REPORT_MAX_CONFIRMATION_SPAN_MONTHS} ` +
            `months. Use a range of at most ${REPORT_MAX_CONFIRMATION_SPAN_MONTHS} ` +
            `months, or start a single-year report with start_sales_report.`
        );
      }

      try {
        if (tasksCapable) {
          if (monthCount > REPORT_MAX_CONFIRMATION_SPAN_MONTHS) {
            // The range is wider than the confirmation span: store the run
            // as awaiting_confirmation with an input request, start the
            // Workflow instance right away, and return the task handle. The
            // Workflow waits for the range confirmation before freezing
            // orders.
            const { run_id } = await startReportAwaitingConfirmation(
              tenantDb,
              tenant,
              range
            );
            try {
              await deps.reportWorkflow.create({
                id: run_id,
                params: {
                  version: 1,
                  orgId: tenant.orgId,
                  userId: tenant.userId,
                  requestId: crypto.randomUUID(),
                  runId: run_id,
                  from: range.from,
                  to: range.to,
                },
              });
            } catch (err) {
              // The instance did not start. Record a safe failure so the row
              // does not stay awaiting_confirmation forever.
              await tenantDb
                .forTenant(tenant, async (tx) => {
                  await tx.query(
                    `update reports
                     set status = 'failed',
                         current_step = 'failed',
                         failed_step = 'start workflow',
                         reason = $3,
                         updated_at = now()
                     where org_id = $1 and run_id = $2 and status = 'awaiting_confirmation'`,
                    [
                      tenant.orgId,
                      run_id,
                      "The report workflow could not be started. Start a new report.",
                    ]
                  );
                })
                .catch(() => {});
              return toolFailure(
                orgId,
                "generate_sales_report",
                err,
                "Could not start the report workflow. Please try again."
              );
            }
            const task = await projectTaskForRun(tasksDeps, run_id);
            return {
              content: [
                {
                  type: "text",
                  text: `Sales report task ${task.taskId} started (${task.status}).`,
                },
              ],
              resultType: "task",
              ...task,
            } as unknown as CallToolResult;
          }
          const result = await startReportRun(
            tenantDb,
            tenant,
            deps.reportWorkflow,
            range
          );
          const task = await projectTaskForRun(tasksDeps, result.run_id);
          return {
            content: [
              {
                type: "text",
                text: `Sales report task ${task.taskId} started (${task.status}).`,
              },
            ],
            resultType: "task",
            ...task,
          } as unknown as CallToolResult;
        }

        // Without the Tasks capability: a normal tool result. The caller
        // tracks the run with get_report_status.
        const result = await startReportRun(
          tenantDb,
          tenant,
          deps.reportWorkflow,
          range
        );
        return {
          content: [
            {
              type: "text",
              text:
                `Started sales report run '${result.run_id}' for ` +
                `${result.from} to ${result.to}. It is queued; check progress ` +
                `with get_report_status and run_id '${result.run_id}'.`,
            },
          ],
          structuredContent: {
            run_id: result.run_id,
            status: "queued",
            from: result.from,
            to: result.to,
            cacheScope: "private",
          },
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "generate_sales_report",
          err,
          "Could not start the sales report. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: add_to_draft (per-user draft in the UserState Durable Object)
  // ------------------------------------------------------------------
  // The draft is per signed-in user. Its state lives in that user's UserState
  // Durable Object, which the /mcp route looks up by tenantObjectName(tenant);
  // the tool never accepts a company or user ID. A submit_draft claim blocks
  // edits until it finishes so a write cannot race with the draft contents.
  server.registerTool(
    "add_to_draft",
    {
      scopeChallenge: requireScopes("mcp.write"),
      description:
        "Add to or update the signed-in user's single draft order. Provide a customer_id, " +
        "one or more items, or both. Adding a product already in the draft merges its " +
        "quantity, up to 1000 per line; a draft holds at most 50 product lines. Starts " +
        "a new draft if none exists, and clears the last submitted draft record so " +
        "submit_draft will submit this new draft. Refuses while a submit_draft call is " +
        "already writing the draft. Counts toward the per-user write-tool rate limit.",
      inputSchema: AddToDraftInput,
      outputSchema: AddToDraftOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      const limited = await enforceWriteRateLimit("add_to_draft");
      if (limited) return limited;
      const state = deps.userState;
      if (!state) return missingUserState("add_to_draft");

      const parsed = AddToDraftInput.safeParse(args);
      if (!parsed.success) {
        const details = parsed.error.issues
          .map(
            (issue) =>
              `${issue.path.length > 0 ? issue.path.join(".") : "input"}: ${issue.message}`
          )
          .join("; ");
        return toolRejection(
          orgId,
          "add_to_draft",
          `Invalid draft input: ${details}.`
        );
      }

      try {
        const result = await state.addToDraft(parsed.data);
        if (!result.ok) {
          return toolRejection(orgId, "add_to_draft", result.message);
        }
        return {
          content: [
            {
              type: "text",
              text:
                `Saved to ${describeDraft(result.draft)} ` +
                "Review it with view_draft, change it with add_to_draft, clear it with " +
                "clear_draft, or submit it with submit_draft.",
            },
          ],
          structuredContent: {
            draft: toDraftView(result.draft),
            cacheScope: "private",
          },
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "add_to_draft",
          err,
          "Could not update the draft order. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: view_draft (read-only; not rate-limited)
  // ------------------------------------------------------------------
  server.registerTool(
    "view_draft",
    {
      scopeChallenge: requireScopes("mcp.read"),
      description:
        "Read the signed-in user's current draft order: its draft_id, customer, product " +
        "lines, quantity total and status. Read-only and strongly consistent: it does " +
        "not count toward the write-tool rate limit. Returns draft: null when no draft " +
        "is in progress.",
      inputSchema: EmptyDraftInput,
      outputSchema: ViewDraftOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const parsed = EmptyDraftInput.safeParse(coreArgs(args ?? {}));
      if (!parsed.success) {
        return toolRejection(
          orgId,
          "view_draft",
          "view_draft takes no arguments."
        );
      }
      const state = deps.userState;
      if (!state) return missingUserState("view_draft");

      try {
        const draft = await state.getDraft();
        if (!draft) {
          return {
            content: [
              {
                type: "text",
                text: "No draft order is in progress for this user.",
              },
            ],
            structuredContent: { draft: null, cacheScope: "private" },
          };
        }
        return {
          content: [
            {
              type: "text",
              text: `Current ${describeDraft(draft)}`,
            },
          ],
          structuredContent: {
            draft: toDraftView(draft),
            cacheScope: "private",
          },
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "view_draft",
          err,
          "Could not read the draft order. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: clear_draft (write tool; keeps last submitted record)
  // ------------------------------------------------------------------
  server.registerTool(
    "clear_draft",
    {
      scopeChallenge: requireScopes("mcp.write"),
      description:
        "Clear the signed-in user's current draft order. It does not delete any submitted " +
        "order, and it keeps the last submitted draft record so an accidental retry of a " +
        "successful submit_draft still returns that order until a new draft starts. " +
        "Refuses while a submit_draft call is already writing the draft. Counts toward " +
        "the per-user write-tool rate limit.",
      inputSchema: withConfirmationFields(EmptyDraftInput),
      outputSchema: ClearDraftOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, ctx) => {
      const limited = await enforceWriteRateLimit("clear_draft");
      if (limited) return limited;
      const confirmation = await confirmDestructive("clear_draft", args, ctx);
      if (confirmation) return confirmation;
      const state = deps.userState;
      if (!state) return missingUserState("clear_draft");
      const parsed = EmptyDraftInput.safeParse(coreArgs(args ?? {}));
      if (!parsed.success) {
        return toolRejection(
          orgId,
          "clear_draft",
          "clear_draft takes no arguments."
        );
      }

      try {
        const result = await state.clearDraft();
        if (!result.ok) {
          return toolRejection(orgId, "clear_draft", result.message);
        }
        return {
          content: [
            {
              type: "text",
              text: result.cleared
                ? "Cleared the draft order. No order was submitted."
                : "There was no draft order to clear.",
            },
          ],
          structuredContent: {
            cleared: result.cleared,
            cacheScope: "private",
          },
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "clear_draft",
          err,
          "Could not clear the draft order. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: submit_draft (write tool; idempotent per draft)
  // ------------------------------------------------------------------
  // The Durable Object claim makes two submits race safely: one claims the
  // draft and writes to Neon, while the other gets an in-progress message. The
  // order stores the draft ID in the same transaction (orders.draft_id), so a
  // retry after a failed response, a stale claim, or a successful submit still
  // returns the same order instead of creating a second one.
  server.registerTool(
    "submit_draft",
    {
      scopeChallenge: requireScopes("mcp.write"),
      description:
        "Submit the signed-in user's current draft order as one pending order in the " +
        "company's database. Validates the draft, copies current server-side prices, " +
        "creates the order and its lines in one transaction, and clears the draft only " +
        "after the order is saved. Idempotent for the same draft: a retry returns the " +
        "already created order, including after the draft was cleared, until the user " +
        "starts a new draft. Refuses while another submit_draft call is writing the " +
        "draft; a claim two minutes old is checked against the database first. Counts " +
        "as one write-tool call.",
      inputSchema: EmptyDraftInput,
      outputSchema: SubmitDraftOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const limited = await enforceWriteRateLimit("submit_draft");
      if (limited) return limited;
      const state = deps.userState;
      if (!state) return missingUserState("submit_draft");
      const parsed = EmptyDraftInput.safeParse(coreArgs(args ?? {}));
      if (!parsed.success) {
        return toolRejection(
          orgId,
          "submit_draft",
          "submit_draft takes no arguments."
        );
      }

      try {
        let claim = await state.claimSubmit();

        if (claim.status === "stale_claim") {
          // A claim at least two minutes old may have died before recording its
          // result. Check Neon for the draft's order before changing anything:
          // if the lookup itself fails, leave the draft "submitting" so a later
          // stale-claim retry can recover it.
          let existing: OrderByDraft | null;
          try {
            existing = await findDraftOrder(claim.draft_id);
          } catch (lookupErr) {
            return toolFailure(
              orgId,
              "submit_draft",
              lookupErr,
              "Could not check whether this draft's order was saved. The draft remains marked submitting; try again later."
            );
          }
          if (existing) {
            try {
              await state.completeSubmit(claim.draft_id, existing.order_id);
            } catch {
              // A retry will find the same order by draft ID and finish cleanup.
            }
            return submitDraftResponse(existing, claim.draft_id, true);
          }
          const released = await state.releaseClaim(
            claim.draft_id,
            claim.claimed_at
          );
          if (!released) {
            return toolRejection(
              orgId,
              "submit_draft",
              "Another submit_draft call changed this draft. Wait for it to finish, then try again."
            );
          }
          claim = await state.claimSubmit();
        }

        if (claim.status === "no_draft") {
          return toolRejection(
            orgId,
            "submit_draft",
            "No draft order to submit. Add a customer and items with add_to_draft first."
          );
        }
        if (claim.status === "in_progress" || claim.status === "stale_claim") {
          return toolRejection(
            orgId,
            "submit_draft",
            "A submit_draft call is already submitting this draft. Wait for it to finish, then try again."
          );
        }
        if (claim.status === "submitted") {
          // The draft was already submitted and cleared, but the last
          // submission is remembered so a retry returns the same order.
          let existing: OrderByDraft | null;
          try {
            existing = await findDraftOrder(claim.draft_id);
          } catch (err) {
            return toolFailure(
              orgId,
              "submit_draft",
              err,
              "Could not load the submitted order for this draft. Please try again."
            );
          }
          if (!existing) {
            return toolFailure(
              orgId,
              "submit_draft",
              new Error("Last submission has no order row"),
              "The submitted order for this draft could not be loaded. Please try again."
            );
          }
          return submitDraftResponse(existing, claim.draft_id, true);
        }

        // claim.status === "claimed": this call holds the draft's submit claim.
        const draft = claim.draft;
        if (!draft.customer_id || draft.items.length === 0) {
          try {
            await state.releaseClaim(draft.id, draft.claimed_at);
          } catch (err) {
            return toolFailure(
              orgId,
              "submit_draft",
              err,
              "Could not release the draft after validation failed. Please try again."
            );
          }
          return toolRejection(
            orgId,
            "submit_draft",
            "The draft is incomplete: choose a customer and add at least one product line before submitting."
          );
        }
        const customerId = draft.customer_id;

        let created: CreateOrderResult;
        const outbox: OutboxEventRecord[] = [];
        const requestId = crypto.randomUUID();
        const envelope = { orgId: tenant.orgId, userId: tenant.userId, requestId };
        try {
          created = await tenantDb.forTenant(tenant, async (tx) => {
            const result = await createOrder(
              tx,
              orgId,
              { customer_id: customerId, items: draft.items },
              { draftId: draft.id }
            );
            if (deps.eventQueue) {
              await emitOrderCreatedEvents(
                tx,
                tenant,
                envelope,
                {
                  order_id: result.order_id,
                  order_date: result.order_date,
                  customer_name: result.customer_name,
                  total_cents: result.total_cents,
                  item_count: result.items.length,
                },
                outbox
              );
            }
            return result;
          });
        } catch (err) {
          // The failed createOrder may have committed (for example a dropped
          // response or an error after commit). Check Neon by draft ID before
          // releasing the claim. If the lookup itself fails, leave the draft
          // "submitting" for stale recovery.
          let existing: OrderByDraft | null;
          try {
            existing = await findDraftOrder(draft.id);
          } catch (lookupErr) {
            return toolFailure(
              orgId,
              "submit_draft",
              lookupErr,
              "Could not confirm whether this draft's order was saved. The draft remains marked submitting; try again later."
            );
          }
          if (existing) {
            try {
              await state.completeSubmit(draft.id, existing.order_id);
            } catch {
              // A retry will find the same order by draft ID and finish cleanup.
            }
            return submitDraftResponse(existing, draft.id, true);
          }
          if (err instanceof DraftOrderExistsError) {
            // The unique index says an order exists for this draft, but the
            // lookup did not return it. Leave the claim for stale recovery
            // instead of risking a second order.
            return toolFailure(
              orgId,
              "submit_draft",
              err,
              "Could not load the existing order for this draft. The draft remains marked submitting; try again later."
            );
          }
          try {
            await state.releaseClaim(draft.id, draft.claimed_at);
          } catch {
            // Leave the claim if releasing fails; stale recovery handles it.
          }
          return toolFailure(
            orgId,
            "submit_draft",
            err,
            "Could not submit the draft. Please try again."
          );
        }

        try {
          await state.completeSubmit(draft.id, created.order_id);
        } catch {
          // The order is saved; a retry finds it by draft ID and finishes cleanup.
        }
        // Publish after commit. Outbox rows are the durable source of truth.
        if (deps.eventQueue && outbox.length > 0) {
          try {
            await publishOutboxEvents(deps.eventQueue, envelope, outbox);
          } catch {
            console.error(
              JSON.stringify({
                event: "event_publish_failed",
                orgId,
                requestId,
                count: outbox.length,
              })
            );
          }
        }
        return submitDraftResponse(created, draft.id, false);
      } catch (err) {
        return toolFailure(
          orgId,
          "submit_draft",
          err,
          "Could not submit the draft. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: subscribe_company_event (admin only)
  // Source of truth: per-user UserState DO. Neon event_subscriber_index is the
  // company-scoped fan-out index (plan: UserState source of truth + Neon index).
  // ------------------------------------------------------------------
  server.registerTool(
    "subscribe_company_event",
    {
      scopeChallenge: requireScopes("mcp.admin"),
      description:
        "Create an event subscription for the signed-in user in this company (admin only). " +
        "Stores the subscription in the user's UserState Durable Object (source of truth) and upserts a company-scoped Neon index row for fan-out. " +
        "Supported events: order.created, sales.threshold_reached. Modes: poll, webhook. " +
        "For webhook mode, target_url must be https and a public (non-local/private) host; redirects are not followed on delivery.",
      inputSchema: z
        .object({
          event_name: z.enum(["order.created", "sales.threshold_reached"]),
          mode: z.enum(["poll", "webhook"]).default("webhook"),
          target_url: z.string().url().optional().describe("Required for webhook mode. Must be https and public."),
          webhook_secret: z.string().min(1).optional().describe("Required for webhook mode. Per-subscription Standard Webhooks secret starting with whsec_."),
          min_total_cents: z.number().int().min(0).optional().describe("order.created only: minimum total cents."),
          month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional().describe("sales.threshold_reached only: YYYY-MM filter."),
        })
        .strict(),
      outputSchema: z.object({
        subscription: z.object({
          subscriptionId: z.string(),
          eventName: z.string(),
          mode: z.string(),
          targetUrl: z.string().optional(),
        }),
        cacheScope: z.literal("private"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args) => {
      const limited = await enforceWriteRateLimit("subscribe_company_event");
      if (limited) return limited;
      if (!isTenantAdminRole(tenant.role)) {
        return toolRejection(orgId, "subscribe_company_event", eventSubscriptionAdminDeniedMessage());
      }
      const parsed = z.object({
        event_name: z.enum(["order.created", "sales.threshold_reached"]),
        mode: z.enum(["poll", "webhook"]).default("webhook"),
        target_url: z.string().url().optional(),
        webhook_secret: z.string().min(1).optional(),
        min_total_cents: z.number().int().min(0).optional(),
        month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
      }).strict().safeParse(args);
      if (!parsed.success) {
        return toolRejection(orgId, "subscribe_company_event", "Invalid subscription input.");
      }
      if (!deps.userState) {
        return toolFailure(orgId, "subscribe_company_event", new Error("UserState not configured"), "Event subscriptions are not available right now.");
      }
      const { event_name, mode, target_url, webhook_secret, min_total_cents, month } = parsed.data;
      if (mode === "webhook") {
        if (!target_url) {
          return toolRejection(orgId, "subscribe_company_event", "target_url is required for webhook subscriptions.");
        }
        if (!webhook_secret || !isValidWhsecSecret(webhook_secret)) {
          return toolRejection(orgId, "subscribe_company_event", "webhook_secret is required for webhook subscriptions and must be a valid whsec_ secret.");
        }
        // Verify URL before activating (server-side check + signed verification POST).
        const verified = await verifyWebhookEndpoint(target_url, webhook_secret);
        if (!verified.ok) {
          return toolRejection(orgId, "subscribe_company_event", `Webhook URL verification failed: ${verified.error ?? "unknown error"}`);
        }
      }
      const subscription = {
        subscriptionId: `sub-${crypto.randomUUID()}`,
        orgId: tenant.orgId,
        userId: tenant.userId,
        eventName: event_name as "order.created" | "sales.threshold_reached",
        mode,
        ...(target_url ? { targetUrl: target_url } : {}),
        ...(webhook_secret ? { webhookSecret: webhook_secret } : {}),
        ...(mode === "webhook" ? { active: true } : { active: true }),
        ...(min_total_cents !== undefined ? { minTotalCents: min_total_cents } : {}),
        ...(month ? { month } : {}),
        createdAt: new Date().toISOString(),
      };
      try {
        // Source of truth: per-user UserState DO.
        const saved = await deps.userState.addEventSubscription(subscription);
        // Fan-out index in Neon (company-scoped, RLS-protected). No secret stored here.
        await tenantDb.forTenant(tenant, async (tx) => {
          await tx.query(
            `insert into event_subscriber_index
               (org_id, event_name, subscription_id, user_id, mode, target_url, min_total_cents, month, updated_at)
             values ($1,$2,$3,$4,$5,$6,$7,$8, now())
             on conflict (org_id, event_name, subscription_id) do update
               set user_id=excluded.user_id, mode=excluded.mode, target_url=excluded.target_url,
                   min_total_cents=excluded.min_total_cents, month=excluded.month, updated_at=now()`,
            [tenant.orgId, saved.eventName, saved.subscriptionId, tenant.userId, saved.mode, saved.targetUrl ?? null, saved.minTotalCents ?? null, saved.month ?? null]
          );
        });
        return {
          content: [{ type: "text", text: `Subscription ${saved.subscriptionId} created for ${saved.eventName} (${saved.mode}).` }],
          structuredContent: { subscription: { subscriptionId: saved.subscriptionId, eventName: saved.eventName, mode: saved.mode, targetUrl: saved.targetUrl }, cacheScope: "private" as const },
        };
      } catch (err) {
        return toolFailure(orgId, "subscribe_company_event", err, "Could not create the subscription. Please try again.");
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: list_recent_events (read-only fallback for clients without Events)
  // ------------------------------------------------------------------
  server.registerTool(
    "list_recent_events",
    {
      scopeChallenge: requireScopes("mcp.read"),
      description:
        "List recent domain events for your company (fallback for clients that do not support the MCP Events extension). " +
        "Returns recent outbox events such as order.created and sales.threshold_reached, newest first, with eventId, name, " +
        "timestamp, sequence and payload. Read-only and scoped to your company.",
      inputSchema: z
        .object({
          limit: z.number().int().min(1).max(100).optional().describe("Max events to return (1-100, default 20)."),
        })
        .strict(),
      outputSchema: z.object({
        events: z.array(
          z.object({
            eventId: z.string(),
            name: z.string(),
            timestamp: z.string(),
            sequence: z.number().int(),
            data: z.record(z.string(), z.unknown()),
          })
        ),
        count: z.number().int(),
        cacheScope: z.literal("private"),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args) => {
      const parsed = z.object({ limit: z.number().int().min(1).max(100).optional() }).strict().safeParse(args ?? {});
      if (!parsed.success) {
        return toolRejection(orgId, "list_recent_events", "Invalid input.");
      }
      try {
        const rows = await listRecentEvents(tenantDb, tenant, parsed.data.limit ?? 20);
        const events = rows.map((r) => ({
          eventId: r.event_id,
          name: r.event_name,
          timestamp: r.occurred_at,
          sequence: r.sequence,
          data: r.payload,
        }));
        const text =
          events.length === 0
            ? "No recent events for this company."
            : `Recent events (${events.length}):\n` +
              events
                .map((e) => `${e.sequence}. ${e.name} ${e.eventId} @ ${e.timestamp}`)
                .join("\n");
        return {
          content: [{ type: "text", text }],
          structuredContent: { events, count: events.length, cacheScope: "private" as const },
        };
      } catch (err) {
        return toolFailure(orgId, "list_recent_events", err, "Could not list recent events. Please try again.");
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: compare_designs
  // ------------------------------------------------------------------
  // Flat-sales equivalents of the normalized queries, for side-by-side comparison.
  const FLAT_SQL: Record<Exclude<BusinessQuestion, "order_detail">, string> = {
    top_customers_by_spend: `
      select customer_name as customer, customer_city as city,
             count(distinct order_id) as order_count,
             sum(quantity * unit_price_cents) as total_cents
      from staging.flat_sales
      where org_id = $1
        and order_date >= (select max(order_date) from staging.flat_sales where org_id = $1) - interval '12 months'
      group by customer_name, customer_city
      order by total_cents desc
      limit $2 offset $3
    `,
    top_products_by_revenue: `
      select product_name as product, product_sku as sku, product_category as category,
             sum(quantity * unit_price_cents) as revenue_cents,
             sum(quantity) as units_sold
      from staging.flat_sales
      where org_id = $1
      group by product_name, product_sku, product_category
      order by revenue_cents desc
      limit $2 offset $3
    `,
    monthly_sales_trend: `
      select to_char(date_trunc('month', order_date), 'YYYY-MM') as month,
             sum(quantity * unit_price_cents) as total_cents,
             count(distinct order_id) as order_count
      from staging.flat_sales
      where org_id = $1
        and order_date >= (select max(order_date) from staging.flat_sales where org_id = $1) - interval '12 months'
      group by 1
      order by 1
      limit $2 offset $3
    `,
    orders_by_status: `
      select status, count(distinct order_id) as order_count,
             sum(quantity * unit_price_cents) as total_cents
      from staging.flat_sales
      where org_id = $1
      group by status
      order by status
      limit $2 offset $3
    `,
    customers_by_city: `
      select customer_city as city, count(distinct customer_id) as customer_count
      from staging.flat_sales
      where org_id = $1
      group by customer_city
      order by customer_count desc, city
      limit $2 offset $3
    `,
    products_never_ordered: `
      -- In flat_sales every row is an order line, so there are no unordered products.
      select product_id, product_name as name, product_sku as sku, product_category as category, unit_price_cents as price_cents
      from staging.flat_sales
      where org_id = $1
      group by product_id, product_name, product_sku, product_category, unit_price_cents
      order by product_name
      limit $2 offset $3
    `,
    recent_orders: `
      select order_id, order_date, status, customer_name as customer_name,
             sum(quantity * unit_price_cents) as total_cents
      from staging.flat_sales
      where org_id = $1
      group by order_id, order_date, status, customer_name
      order by order_date desc, order_id desc
      limit $2 offset $3
    `,
    sales_by_category: `
      select product_category as category,
             sum(quantity * unit_price_cents) as revenue_cents,
             sum(quantity) as units_sold
      from staging.flat_sales
      where org_id = $1
      group by product_category
      order by revenue_cents desc
      limit $2 offset $3
    `,
    customer_order_summary: `
      select customer_name as customer, customer_city as city,
             count(distinct order_id) as order_count,
             sum(quantity * unit_price_cents) as total_cents
      from staging.flat_sales
      where org_id = $1
      group by customer_name, customer_city
      order by total_cents desc
      limit $2 offset $3
    `,
  };

  server.registerTool(
    "compare_designs",
    {
      scopeChallenge: requireScopes("mcp.read"),
      description:
        "Call this to show how flat (denormalized) storage answers a question " +
        "compared with normalized tables. Runs the same named question on " +
        "staging.flat_sales and on the normalized tables, then reports any " +
        "differences (anomalies) between the two. All queries are read-only and " +
        "scoped to your company.",
      inputSchema: CompareDesignsInput,
      outputSchema: z.object({
        question: z.string(),
        flatRows: z.number().int(),
        normalizedRows: z.number().int(),
        anomaly: z.string().optional(),
        flatResult: z.string(),
        normalizedResult: z.string(),
        cacheScope: z.literal("private"),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ question }) => {
      const flatSql = FLAT_SQL[question as keyof typeof FLAT_SQL];
      if (!flatSql) {
        return toolRejection(
          orgId,
          "compare_designs",
          `Question '${question}' is not available for compare_designs.`
        );
      }

      // Validate the normalized query before opening a transaction.
      const def = QUESTION_SQL[question as keyof typeof QUESTION_SQL];
      if (!def || def.usesOrderId) {
        return toolRejection(
          orgId,
          "compare_designs",
          `compare_designs does not support '${question}' (order-specific question).`
        );
      }

      try {
        const result = await tenantDb.forTenant(tenant, async (tx) => {
          // Run on staging.flat_sales.
          const flatRes = await tx.query(flatSql, [orgId, 20, 0]);
          const flatText = flatRes.rows
            .map(
              (r: Record<string, unknown>, i: number) =>
                `${i + 1}. ` +
                Object.entries(r)
                  .map(([k, v]) => `${k}=${v}`)
                  .join(", ")
            )
            .join("\n") || "(no rows)";

          // QUESTION_SQL uses $1 (org_id), $3 (limit), $4 (offset).
          // FLAT_SQL uses $1, $2, $3 (limit=$2, offset=$3).
          // Remap $3â†’$2 and $4â†’$3 so we can pass [orgId, 20, 0] sequentially,
          // matching the same placeholder numbering as FLAT_SQL.
          const normSql = def.sql.replace(/\$3/g, '$2').replace(/\$4/g, '$3');
          const normRes = await tx.query(normSql, [orgId, 20, 0]);
          const normText = normRes.rows
            .map(
              (r: Record<string, unknown>, i: number) =>
                `${i + 1}. ` +
                Object.entries(r)
                  .map(([k, v]) => `${k}=${v}`)
                  .join(", ")
            )
            .join("\n") || "(no rows)";

          // Simple anomaly detection: different row counts or different totals.
          let anomaly: string | undefined;
          if (flatRes.rowCount !== normRes.rowCount) {
            anomaly = `Row count differs: flat=${flatRes.rowCount}, normalized=${normRes.rowCount}.`;
          } else {
            const flatTotal = flatRes.rows.reduce(
              (sum: number, r: Record<string, unknown>) =>
                sum + Number(r.total_cents ?? r.revenue_cents ?? 0),
              0
            );
            const normTotal = normRes.rows.reduce(
              (sum: number, r: Record<string, unknown>) =>
                sum + Number(r.total_cents ?? r.revenue_cents ?? 0),
              0
            );
            if (Math.abs(flatTotal - normTotal) > 0.01) {
              anomaly = `Total differs: flat=${flatTotal}, normalized=${normTotal}. This is an update/insert/delete anomaly in the denormalized table.`;
            }
          }

          return { flatRes, normRes, flatText, normText, anomaly };
        });

        const { flatRes, normRes, flatText, normText, anomaly } = result;

        return {
          content: [
            {
              type: "text",
              text:
                `compare_designs: ${question}\n\n` +
                `-- Flat (staging.flat_sales) --\n${flatText}\n\n` +
                `-- Normalized --\n${normText}\n\n` +
                (anomaly ? `ANOMALY: ${anomaly}` : "No anomaly detected between the two designs."),
            },
          ],
          structuredContent: {
            question,
            flatRows: flatRes.rowCount,
            normalizedRows: normRes.rowCount,
            anomaly,
            flatResult: flatText,
            normalizedResult: normText,
            cacheScope: "private",
          },
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "compare_designs",
          err,
          "Could not compare the designs. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: list_company_members (admin only, D1)
  // ------------------------------------------------------------------
  server.registerTool(
    "list_company_members",
    {
      scopeChallenge: requireScopes("mcp.admin"),
      description:
        "List all members of your company with their roles. Admin-only tool: members receive a 403 error. Returns each member's user ID and role.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        members: z.array(
          z.object({
            userId: z.string(),
            role: z.string(),
          })
        ),
        cacheScope: z.literal("private"),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async () => {
      if (tenant.role !== "admin") {
        return toolRejection(
          orgId,
          "list_company_members",
          "Forbidden: list_company_members requires the admin role."
        );
      }

      try {
        const members = await db
          .prepare("SELECT userId, role FROM member WHERE organizationId = ?")
          .bind(orgId)
          .all<{ userId: string; role: string }>();

        return {
          content: [
            {
              type: "text",
              text:
                `Company members (${orgId}):\n\n` +
                (members.results.length === 0
                  ? "No members found."
                  : members.results
                      .map((m) => `- ${m.userId} (${m.role})`)
                      .join("\n")),
            },
          ],
          structuredContent: {
            members: members.results.map((m) => ({
              userId: m.userId,
              role: m.role,
            })),
            cacheScope: "private",
          },
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "list_company_members",
          err,
          "Could not list company members. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: list_my_companies (read-only, D1)
  // ------------------------------------------------------------------
  server.registerTool(
    "list_my_companies",
    {
      scopeChallenge: requireScopes("mcp.read"),
      description:
        "List every company you belong to and your role in each. Use this when the user " +
        "asks which companies they can work in. This tool does NOT change the company " +
        "this connection speaks for: to work in another company, the user disconnects " +
        "and reconnects the server and chooses that company. Read-only and scoped to the " +
        "signed-in user.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        companies: z.array(
          z.object({
            company_id: z.string(),
            name: z.string(),
            role: z.string(),
          })
        ),
        current_company_id: z.string(),
        reconnect_required: z.boolean(),
        message: z.string(),
        cacheScope: z.literal("private"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const companies = await listCompaniesForUser(db, tenant.userId);
        const message =
          "No tool can change which company this connection speaks for. " +
          "To work in another company, disconnect and reconnect this server and choose that company.";
        const listText =
          companies.length === 0
            ? "You are not a member of any company."
            : companies
                .map(
                  (company) =>
                    `- ${company.name} (${company.organizationId}) â€” ${company.role}` +
                    (company.organizationId === tenant.orgId ? " â€” current" : "")
                )
                .join("\n");

        return {
          content: [
            {
              type: "text",
              text: `Your companies:\n\n${listText}\n\n${message}`,
            },
          ],
          structuredContent: {
            companies: companies.map((company) => ({
              company_id: company.organizationId,
              name: company.name,
              role: company.role,
            })),
            current_company_id: tenant.orgId,
            reconnect_required: companies.length > 1,
            message,
            cacheScope: "private",
          },
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "list_my_companies",
          err,
          "Could not list your companies. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: get_company_settings (read-only, KV cache + Neon)
  // ------------------------------------------------------------------
  server.registerTool(
    "get_company_settings",
    {
      scopeChallenge: requireScopes("mcp.read"),
      description:
        "Get your company's settings: currency, the month its fiscal year starts, and " +
        "its sales threshold in cents. Settings are read from a company-scoped cache " +
        "(org:<orgId>:settings) and then the company's database with row-level security. " +
        "Read-only and scoped to your company.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        settings: CompanySettingsSchema,
        source: z.enum(["kv", "database", "defaults"]),
        cacheScope: z.literal("private"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (!deps.settingsKv) {
        return toolFailure(
          orgId,
          "get_company_settings",
          new Error("SETTINGS_KV binding is not configured"),
          "Company settings are not available right now. Please try again later."
        );
      }

      try {
        const result = await getCompanySettings(
          tenant,
          tenantDb,
          deps.settingsKv
        );

        return {
          content: [
            {
              type: "text",
              text:
                `Company settings (${orgId}):\n` +
                `- Currency: ${result.settings.currency}\n` +
                `- Fiscal year starts: month ${result.settings.fiscal_year_start_month}\n` +
                `- Sales threshold: ${result.settings.sales_threshold_cents} cents\n` +
                `Source: ${result.source}.`,
            },
          ],
          structuredContent: { ...result, cacheScope: "private" },
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "get_company_settings",
          err,
          "Could not read company settings. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: update_company_settings (admin only, Neon + KV invalidation)
  // ------------------------------------------------------------------
  server.registerTool(
    "update_company_settings",
    {
      scopeChallenge: requireScopes("mcp.admin"),
      description:
        "Update your company's settings. Admin-only tool: members receive a 403-style " +
        "error. Provide at least one of currency (three uppercase letters), " +
        "fiscal_year_start_month (1-12), or sales_threshold_cents (zero or more). " +
        "Writes only your company's row with row-level security and clears its cache entry.",
      inputSchema: withConfirmationFields(UpdateCompanySettingsInput),
      outputSchema: z.object({
        updated: z.literal(true),
        settings: CompanySettingsSchema,
        cacheScope: z.literal("private"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, ctx) => {
      const limited = await enforceWriteRateLimit("update_company_settings");
      if (limited) return limited;
      if (tenant.role !== "admin") {
        return toolRejection(
          orgId,
          "update_company_settings",
          "Forbidden: update_company_settings requires the admin role."
        );
      }
      const confirmation = await confirmDestructive(
        "update_company_settings",
        args,
        ctx
      );
      if (confirmation) return confirmation;
      if (!deps.settingsKv) {
        return toolFailure(
          orgId,
          "update_company_settings",
          new Error("SETTINGS_KV binding is not configured"),
          "Company settings are not available right now. Please try again later."
        );
      }

      try {
        const settings = await updateCompanySettings(
          tenant,
          tenantDb,
          deps.settingsKv,
          args
        );

        return {
          content: [
            {
              type: "text",
              text:
                `Updated company settings (${orgId}): currency ${settings.currency}, ` +
                `fiscal year starts month ${settings.fiscal_year_start_month}, ` +
                `sales threshold ${settings.sales_threshold_cents} cents. ` +
                "The company's settings cache entry was cleared.",
            },
          ],
          structuredContent: {
            updated: true,
            settings,
            cacheScope: "private",
          },
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "update_company_settings",
          err,
          "Could not update company settings. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: get_company_playbook (read-only, Neon)
  // ------------------------------------------------------------------
  // Claude and ChatGPT don't always load skills from an MCP server (Claude
  // gates them by model/plan/connector, and ChatGPT's support is partial).
  // Keep the playbook readable as a tool too, so those clients can still
  // answer with the exact values. The company-playbook skill carries the
  // same data for clients that do load skills.
  server.registerTool(
    "get_company_playbook",
    {
      scopeChallenge: requireScopes("mcp.read"),
      description:
        "Read your company's playbook: the monthly sales target in cents, product " +
        "terms and sign-off steps. Same values the company-playbook skill carries; " +
        "use this tool when the user asks for the company's playbook values and the " +
        "skill isn't loaded. Read-only and scoped to your company.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        playbook: CompanyPlaybookSchema,
        cacheScope: z.literal("private"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const playbook = await getCompanyPlaybook(tenant, tenantDb);
        return {
          content: [
            {
              type: "text",
              text:
                UNTRUSTED_TEXT_NOTICE +
                `\n\nCompany playbook (${orgId}):\n` +
                `- Monthly sales target: ${playbook.monthly_sales_target_cents} cents\n` +
                `- Product terms: ${playbook.product_terms}\n` +
                `- Sign-off steps: ${playbook.sign_off_steps}`,
            },
          ],
          structuredContent: ({ playbook, cacheScope: "private" as const }),
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "get_company_playbook",
          err,
          "Could not read the company playbook. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: update_company_playbook (admin only, Neon)
  // ------------------------------------------------------------------
  server.registerTool(
    "update_company_playbook",
    {
      scopeChallenge: requireScopes("mcp.admin"),
      description:
        "Update your company's playbook: the monthly sales target in cents, " +
        "product terms and sign-off steps. Admin-only tool: members receive " +
        "a 403-style error. Provide at least one field; omitted fields keep " +
        "their current value. The changes are stored in the company's " +
        "database and the per-company company-playbook skill is regenerated from them. " +
        "Read the current values with get_company_playbook.",
      inputSchema: withConfirmationFields(UpdateCompanyPlaybookInput),
      outputSchema: z.object({
        updated: z.literal(true),
        playbook: CompanyPlaybookSchema,
        cacheScope: z.literal("private"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, ctx) => {
      const limited = await enforceWriteRateLimit("update_company_playbook");
      if (limited) return limited;
      if (tenant.role !== "admin") {
        return toolRejection(
          orgId,
          "update_company_playbook",
          "Forbidden: update_company_playbook requires the admin role."
        );
      }
      const confirmation = await confirmDestructive(
        "update_company_playbook",
        args,
        ctx
      );
      if (confirmation) return confirmation;

      const parsed = UpdateCompanyPlaybookInput.safeParse(coreArgs(args));
      if (!parsed.success) {
        const details = parsed.error.issues
          .map(
            (issue) =>
              `${issue.path.length > 0 ? issue.path.join(".") : "input"}: ${issue.message}`
          )
          .join("; ");
        return toolRejection(
          orgId,
          "update_company_playbook",
          `Invalid playbook input: ${details}.`
        );
      }

      try {
        const playbook = await updateCompanyPlaybook(
          tenant,
          tenantDb,
          parsed.data
        );
        return {
          content: [
            {
              type: "text",
              text:
                `Updated company playbook (${orgId}): monthly sales target ` +
                `${playbook.monthly_sales_target_cents} cents, product terms ` +
                "and sign-off steps saved. The company-playbook skill " +
                "reflects these values.",
            },
          ],
          structuredContent: {
            updated: true,
            playbook,
            cacheScope: "private",
          },
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "update_company_playbook",
          err,
          "Could not update the company playbook. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: invite_member (admin only, Better Auth organization adapter)
  // ------------------------------------------------------------------
  server.registerTool(
    "invite_member",
    {
      scopeChallenge: requireScopes("mcp.admin"),
      description:
        "Invite a person to your company by email, with the member or admin role. " +
        "Admin-only tool: members receive a 403-style error. The server sends no email. " +
        "The response includes an accept link to share with the invitee; they must sign in " +
        "on this server with a verified account whose email matches the invitation.",
      inputSchema: InviteMemberInput,
      outputSchema: z.object({
        invitation_id: z.string(),
        email: z.string(),
        role: z.string(),
        status: z.string(),
        expires_at: z.string(),
        accept_url: z.string(),
        email_sent: z.literal(false),
        cacheScope: z.literal("private"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      const limited = await enforceWriteRateLimit("invite_member");
      if (limited) return limited;
      if (tenant.role !== "admin") {
        return toolRejection(
          orgId,
          "invite_member",
          "Forbidden: invite_member requires the admin role."
        );
      }
      if (!deps.orgAdapter || !deps.baseURL) {
        return toolFailure(
          orgId,
          "invite_member",
          new Error("Organization adapter or server URL is not configured"),
          "Invitations are not available right now. Please try again later."
        );
      }

      try {
        const adapter = await deps.orgAdapter();
        const invitation = await inviteMember(
          tenant,
          adapter,
          args,
          deps.baseURL
        );

        return {
          content: [
            {
              type: "text",
              text:
                `Invitation created for ${invitation.email} as ${invitation.role}. ` +
                `It expires at ${invitation.expiresAt}. ` +
                "The server sends no email: share this accept link with the invitee.\n" +
                invitation.acceptUrl,
            },
          ],
          structuredContent: {
            invitation_id: invitation.invitationId,
            email: invitation.email,
            role: invitation.role,
            status: invitation.status,
            expires_at: invitation.expiresAt,
            accept_url: invitation.acceptUrl,
            email_sent: false,
            cacheScope: "private",
          },
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "invite_member",
          err,
          "Could not create the invitation. Please try again."
        );
      }
    }
  );

  // ------------------------------------------------------------------
  // Tool: remove_member (admin only, Better Auth organization adapter)
  // ------------------------------------------------------------------
  server.registerTool(
    "remove_member",
    {
      scopeChallenge: requireScopes("mcp.admin"),
      description:
        "Remove a member from your company by their user ID. Admin-only tool: members " +
        "receive a 403-style error. Removal is scoped to your company, cannot remove your " +
        "own membership, and refuses to remove the last admin. The removed member loses " +
        "access on their next call because membership is re-checked every request.",
      inputSchema: withConfirmationFields(RemoveMemberInput),
      outputSchema: z.object({
        removed: z.literal(true),
        user_id: z.string(),
        role: z.string(),
        cacheScope: z.literal("private"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, ctx) => {
      const limited = await enforceWriteRateLimit("remove_member");
      if (limited) return limited;
      if (tenant.role !== "admin") {
        return toolRejection(
          orgId,
          "remove_member",
          "Forbidden: remove_member requires the admin role."
        );
      }
      const confirmation = await confirmDestructive(
        "remove_member",
        args,
        ctx
      );
      if (confirmation) return confirmation;
      if (!deps.orgAdapter) {
        return toolFailure(
          orgId,
          "remove_member",
          new Error("Organization adapter is not configured"),
          "Membership changes are not available right now. Please try again later."
        );
      }

      try {
        const adapter = await deps.orgAdapter();
        const removed = await removeMember(
          tenant,
          adapter,
          db,
          args.target_user_id
        );

        return {
          content: [
            {
              type: "text",
              text:
                `Removed user ${removed.userId} (${removed.role}) from ${orgId}. ` +
                "They lose access on their next call.",
            },
          ],
          structuredContent: {
            removed: true,
            user_id: removed.userId,
            role: removed.role,
            cacheScope: "private",
          },
        };
      } catch (err) {
        return toolFailure(
          orgId,
          "remove_member",
          err,
          "Could not remove the member. Please try again."
        );
      }
    }
  );

  return server;
}

// ============================================================================
// MCP Handler (module level; factory called per request by createMcpHandler)
// ============================================================================

function buildMcpHandler(
  tenant: TenantContext,
  dbSource: TenantDbSource,
  db: D1Database,
  deps: McpDeps = {}
): ReturnType<typeof createAgentMcpHandler> {
  let mcpHandler: ReturnType<typeof createAgentMcpHandler>;
  mcpHandler = createAgentMcpHandler(() =>
    createMcpServer(tenant, dbSource, db, deps)
  );
  return mcpHandler;
}

export { buildMcpHandler, createMcpServer };

// ============================================================================
// Cloudflare Worker fetch handler
// ============================================================================

// Simple HTML pages served by the Worker for the OAuth sign-in flow.
// Design direction: "Warehouse Manifest" â€” light, paper-based, industrial but
// competent. Single brand color (warehouse blue #1e3a8a) with amber accent.
// No dark mode, no glassmorphism, no ALL-CAPS labels, no gradient decoration.
// Typography carries hierarchy through weight and size alone.
export const SIGN_IN_HTML = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Sign in Â· Stockroom MCP</title>
  <style>
    :root {
      --paper: #fafaf9;
      --surface: #ffffff;
      --ink: #0f172a;
      --muted: #64748b;
      --brand: #1e3a8a;
      --brand-hover: #1e40af;
      --accent: #d97706;
      --border: #e2e8f0;
      --input-bg: #ffffff;
      --error: #dc2626;
      --error-bg: #fef2f2;
      --radius: 0.5rem;
      --shadow: 0 1px 2px 0 rgb(0 0 0 / 0.05);
    }

    * { box-sizing: border-box; margin: 0; padding: 0; }

    html, body {
      height: 100%;
      background: var(--paper);
      color: var(--ink);
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }

    body {
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 1.5rem;
      min-height: 100vh;
    }

    .card {
      width: 100%;
      max-width: 400px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow);
      padding: 2rem 1.5rem;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 0.625rem;
      margin-bottom: 0.25rem;
    }

    .brand-mark {
      width: 2rem;
      height: 2rem;
      border-radius: 0.375rem;
      background: var(--brand);
      color: #fff;
      display: flex;
      align-items: center;
      justify-content: center;
      font-weight: 700;
      font-size: 1rem;
    }

    .brand-name {
      font-size: 1rem;
      font-weight: 700;
      color: var(--ink);
      letter-spacing: -0.01em;
    }

    h1 {
      font-size: 1.5rem;
      font-weight: 600;
      color: var(--ink);
      margin: 0.75rem 0 0.25rem 0;
      letter-spacing: -0.02em;
    }

    .subtitle {
      color: var(--muted);
      font-size: 0.875rem;
      margin-bottom: 1.5rem;
    }

    form {
      display: flex;
      flex-direction: column;
      gap: 0.875rem;
    }

    .field {
      display: flex;
      flex-direction: column;
      gap: 0.375rem;
    }

    label {
      font-size: 0.75rem;
      font-weight: 500;
      color: var(--muted);
    }

    input {
      width: 100%;
      padding: 0.625rem 0.875rem;
      font-size: 0.9375rem;
      color: var(--ink);
      background: var(--input-bg);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      outline: none;
      transition: border-color 0.15s ease, box-shadow 0.15s ease;
    }

    input:focus {
      border-color: var(--brand);
      box-shadow: 0 0 0 3px rgb(30 58 138 / 0.1);
    }

    input::placeholder {
      color: #94a3b8;
    }

    button[type="submit"] {
      width: 100%;
      padding: 0.625rem 1rem;
      margin-top: 0.25rem;
      background: var(--brand);
      color: #fff;
      border: 1px solid var(--brand);
      border-radius: var(--radius);
      font-size: 0.9375rem;
      font-weight: 500;
      cursor: pointer;
      outline: none;
      transition: background 0.15s ease, border-color 0.15s ease;
    }

    button[type="submit"]:hover {
      background: var(--brand-hover);
      border-color: var(--brand-hover);
    }

    button[type="submit"]:active {
      transform: translateY(0.5px);
    }

    button[type="submit"]:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }

    .divider {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      margin: 1.25rem 0;
      color: var(--muted);
      font-size: 0.75rem;
      font-weight: 500;
    }

    .divider span {
      flex: 1;
      height: 1px;
      background: var(--border);
    }

    .social-btn {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 0.5rem;
      width: 100%;
      padding: 0.625rem 1rem;
      background: var(--input-bg);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      color: var(--muted);
      font-size: 0.875rem;
      font-weight: 500;
      cursor: pointer;
      outline: none;
      transition: border-color 0.15s ease, color 0.15s ease;
    }

    .social-btn:hover {
      border-color: var(--muted);
      color: var(--ink);
    }

    .social-btn .badge {
      width: 1rem;
      height: 1rem;
      border-radius: 0.25rem;
      display: inline-block;
    }

    .links {
      margin-top: 1.25rem;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      align-items: center;
      text-align: center;
    }

    .links p {
      font-size: 0.875rem;
      color: var(--muted);
      margin: 0;
    }

    .links a {
      color: var(--brand);
      text-decoration: none;
      font-weight: 500;
    }

    .links a:hover {
      text-decoration: underline;
    }

    #err {
      margin-bottom: 1rem;
      padding: 0.625rem 0.875rem;
      border-radius: var(--radius);
      background: var(--error-bg);
      color: var(--error);
      font-size: 0.875rem;
      border: 1px solid #fecaca;
      display: none;
    }

    #err.visible { display: block; }

    @media (max-width: 480px) {
      body { padding: 1rem; }
      .card { padding: 1.5rem 1rem; }
    }
  </style>
</head>
<body class="sign-in-body">
  <div class="card">
    <div class="brand">
      <div class="brand-mark">S</div>
      <span class="brand-name">Stockroom</span>
    </div>
    <h1>Sign in</h1>
    <p class="subtitle">Connect your MCP client to your company's sales data.</p>

    <form id="form" novalidate>
      <div class="field">
        <label for="email">Email</label>
        <input id="email" name="email" type="email" required placeholder="you@company.com" autocomplete="email">
      </div>
      <div class="field">
        <label for="password">Password</label>
        <input id="password" name="password" type="password" required autocomplete="current-password">
      </div>
      <button type="submit" id="submit-btn">Sign in</button>
    </form>

    <div class="divider"><span>Or sign in with your company</span></div>

    <form id="sso-form" novalidate>
      <div class="field">
        <label for="sso-email">Work email</label>
        <input id="sso-email" name="email" type="email" required placeholder="you@company.com" autocomplete="email">
      </div>
      <button type="submit" id="sso-btn">Sign in with company SSO</button>
    </form>

    <div class="links">
      <p>Don't have an account?</p>
      <a id="signup-link" href="/sign-up">Create account</a>
    </div>

    <div id="err">Invalid email or password. Please try again.</div>
  </div>
  <script>
    const oauthQuery = location.search.slice(1);
    document.getElementById('signup-link').href = '/sign-up' + (oauthQuery ? '?' + oauthQuery : '');

    document.getElementById('form').onsubmit = async (e) => {
      e.preventDefault();
      try {
        const fd = new FormData(e.target);
        const res = await fetch('/api/auth/sign-in/email', {
          method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            email: String(fd.get('email') ?? ''),
            password: String(fd.get('password') ?? ''),
          }),
        });
        if (res.ok) {
          const redirectUrl = oauthQuery
            ? '/api/auth/oauth2/authorize?' + oauthQuery
            : '/select-organization';
          window.location.href = redirectUrl;
        } else {
          const errData = await res.json().catch(() => ({}));
          const errEl = document.getElementById('err');
          errEl.textContent = errData.message || errData.error || 'Sign in failed';
          errEl.classList.add('visible');
        }
      } catch (err) {
        const errEl = document.getElementById('err');
        errEl.textContent = 'Sign in failed: ' + (err.message || 'Network error');
        errEl.classList.add('visible');
      }
    };

    document.getElementById('sso-form').onsubmit = async (e) => {
      e.preventDefault();
      try {
        const email = String(new FormData(e.target).get('email') ?? '');
        const res = await fetch('/api/auth/sign-in/sso', {
          method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email,
            callbackURL: oauthQuery
              ? '/api/auth/oauth2/authorize?' + oauthQuery
              : '/select-organization',
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.url) {
          window.location.href = data.url;
        } else {
          const errEl = document.getElementById('err');
          errEl.textContent = data.message || 'No SSO provider is configured for this email domain.';
          errEl.classList.add('visible');
        }
      } catch (err) {
        const errEl = document.getElementById('err');
        errEl.textContent = 'SSO sign-in failed: ' + (err.message || 'Network error');
        errEl.classList.add('visible');
      }
    };
  </script>
</body></html>`;

export const SIGN_UP_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Sign up Â· Stockroom MCP</title>
  <style>
    :root {
      --paper: #fafaf9;
      --surface: #ffffff;
      --ink: #0f172a;
      --muted: #64748b;
      --brand: #1e3a8a;
      --brand-hover: #1e40af;
      --accent: #d97706;
      --border: #e2e8f0;
      --input-bg: #ffffff;
      --success: #15803d;
      --success-bg: #f0fdf4;
      --error: #dc2626;
      --error-bg: #fef2f2;
      --radius: 0.5rem;
      --shadow: 0 1px 2px 0 rgb(0 0 0 / 0.05);
    }

    * { box-sizing: border-box; margin: 0; padding: 0; }

    html, body {
      height: 100%;
      background: var(--paper);
      color: var(--ink);
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }

    body {
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 1.5rem;
      min-height: 100vh;
    }

    .card {
      width: 100%;
      max-width: 400px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow);
      padding: 2rem 1.5rem;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 0.625rem;
      margin-bottom: 0.25rem;
    }

    .brand-mark {
      width: 2rem;
      height: 2rem;
      border-radius: 0.375rem;
      background: var(--brand);
      color: #fff;
      display: flex;
      align-items: center;
      justify-content: center;
      font-weight: 700;
      font-size: 1rem;
    }

    .brand-name {
      font-size: 1rem;
      font-weight: 700;
      color: var(--ink);
      letter-spacing: -0.01em;
    }

    h1 {
      font-size: 1.5rem;
      font-weight: 600;
      color: var(--ink);
      margin: 0.75rem 0 0.25rem 0;
      letter-spacing: -0.02em;
    }

    .subtitle {
      color: var(--muted);
      font-size: 0.875rem;
      margin-bottom: 1.5rem;
    }

    form {
      display: flex;
      flex-direction: column;
      gap: 0.875rem;
    }

    .field {
      display: flex;
      flex-direction: column;
      gap: 0.375rem;
    }

    label {
      font-size: 0.75rem;
      font-weight: 500;
      color: var(--muted);
    }

    input {
      width: 100%;
      padding: 0.625rem 0.875rem;
      font-size: 0.9375rem;
      color: var(--ink);
      background: var(--input-bg);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      outline: none;
      transition: border-color 0.15s ease, box-shadow 0.15s ease;
    }

    input:focus {
      border-color: var(--brand);
      box-shadow: 0 0 0 3px rgb(30 58 138 / 0.1);
    }

    input::placeholder {
      color: #94a3b8;
    }

    button[type="submit"] {
      width: 100%;
      padding: 0.625rem 1rem;
      margin-top: 0.25rem;
      background: var(--brand);
      color: #fff;
      border: 1px solid var(--brand);
      border-radius: var(--radius);
      font-size: 0.9375rem;
      font-weight: 500;
      cursor: pointer;
      outline: none;
      transition: background 0.15s ease, border-color 0.15s ease;
    }

    button[type="submit"]:hover {
      background: var(--brand-hover);
      border-color: var(--brand-hover);
    }

    button[type="submit"]:active {
      transform: translateY(0.5px);
    }

    button[type="submit"]:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }

    .links {
      margin-top: 1.25rem;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      align-items: center;
      text-align: center;
    }

    .links p {
      font-size: 0.875rem;
      color: var(--muted);
      margin: 0;
    }

    .links a {
      color: var(--brand);
      text-decoration: none;
      font-weight: 500;
    }

    .links a:hover {
      text-decoration: underline;
    }

    .terms {
      font-size: 0.75rem;
      color: var(--muted);
      margin-top: 0.75rem;
      text-align: center;
    }

    .terms a {
      color: var(--brand);
      text-decoration: none;
    }

    .terms a:hover {
      text-decoration: underline;
    }

    #err {
      margin-bottom: 1rem;
      padding: 0.625rem 0.875rem;
      border-radius: var(--radius);
      background: var(--error-bg);
      color: var(--error);
      font-size: 0.875rem;
      border: 1px solid #fecaca;
      display: none;
    }

    #err.visible { display: block; }

    #msg {
      margin-bottom: 1rem;
      padding: 0.625rem 0.875rem;
      border-radius: var(--radius);
      background: var(--success-bg);
      color: var(--success);
      font-size: 0.875rem;
      border: 1px solid #bbf7d0;
      display: none;
    }

    #msg.visible { display: block; }

    @media (max-width: 480px) {
      body { padding: 1rem; }
      .card { padding: 1.5rem 1rem; }
    }
  </style>
</head>
<body class="sign-up-body">
  <div class="card">
    <div class="brand">
      <div class="brand-mark">S</div>
      <span class="brand-name">Stockroom</span>
    </div>
    <h1>Create account</h1>
    <p class="subtitle">Join Stockroom and connect your MCP client.</p>

    <form id="form" novalidate>
      <div class="field">
        <label for="name">Full name</label>
        <input id="name" name="name" type="text" required placeholder="Jane Doe">
      </div>
      <div class="field">
        <label for="email">Email</label>
        <input id="email" name="email" type="email" required placeholder="jane@example.com">
      </div>
      <div class="field">
        <label for="password">Password</label>
        <input id="password" name="password" type="password" required placeholder="â€¢â€¢â€¢â€¢â€¢â€¢â€¢â€¢">
      </div>
      <button type="submit" id="submit-btn">Create account</button>
    </form>

    <div class="terms">
      By creating an account, you agree to our <a href="/terms" target="_blank">Terms of Service</a> and <a href="/privacy" target="_blank">Privacy Policy</a>.
    </div>

    <div class="links">
      <p>Already have an account?</p>
      <a id="signin-link" href="/sign-in">Sign in</a>
    </div>

    <div id="err">Sign up failed. Please try again.</div>
    <div id="msg">Account created. Redirecting to sign inâ€¦</div>
  </div>
  <script>
    const oauthQuery = location.search.slice(1);
    document.getElementById('signin-link').href = '/sign-in' + (oauthQuery ? '?' + oauthQuery : '');

    document.getElementById('form').onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const res = await fetch('/api/auth/sign-up/email', {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          email: String(fd.get('email') ?? ''),
          password: String(fd.get('password') ?? ''),
          name: String(fd.get('name') ?? ''),
        }),
      });
      if (res.ok) {
        document.getElementById('msg').textContent = 'Account created.';
        document.getElementById('form').reset();
        const redirectUrl = oauthQuery ? '/sign-in?' + oauthQuery : '/sign-in';
        window.location.href = redirectUrl;
      } else {
        const err = await res.json().catch(() => ({}));
        const errEl = document.getElementById('err');
        errEl.textContent = err.message ?? 'Sign up failed';
        errEl.classList.add('visible');
      }
    };
  </script>
</body></html>`;

export const SELECT_ORG_HTML = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Select Organization Â· Stockroom MCP</title>
  <style>
    :root {
      --paper: #fafaf9;
      --surface: #ffffff;
      --ink: #0f172a;
      --muted: #64748b;
      --brand: #1e3a8a;
      --brand-hover: #1e40af;
      --border: #e2e8f0;
      --input-bg: #ffffff;
      --radius: 0.5rem;
      --shadow: 0 1px 2px 0 rgb(0 0 0 / 0.05);
    }

    * { box-sizing: border-box; margin: 0; padding: 0; }

    html, body {
      height: 100%;
      background: var(--paper);
      color: var(--ink);
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }

    body {
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 1.5rem;
      min-height: 100vh;
    }

    .card {
      width: 100%;
      max-width: 400px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow);
      padding: 2rem 1.5rem;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 0.625rem;
      margin-bottom: 1rem;
    }

    .brand-mark {
      width: 2rem;
      height: 2rem;
      border-radius: 0.375rem;
      background: var(--brand);
      color: #fff;
      display: flex;
      align-items: center;
      justify-content: center;
      font-weight: 700;
      font-size: 1rem;
    }

    .brand-name {
      font-size: 1rem;
      font-weight: 700;
      color: var(--ink);
      letter-spacing: -0.01em;
    }

    h1 {
      font-size: 1.5rem;
      font-weight: 600;
      color: var(--ink);
      margin: 0.75rem 0 0.5rem 0;
      letter-spacing: -0.02em;
    }

    .subtitle {
      color: var(--muted);
      font-size: 0.875rem;
      margin-bottom: 1.5rem;
    }

    .org-list {
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }

    .org-btn {
      width: 100%;
      padding: 0.75rem 1rem;
      background: var(--input-bg);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      color: var(--ink);
      font-size: 0.9375rem;
      text-align: left;
      cursor: pointer;
      outline: none;
      transition: border-color 0.15s ease, background 0.15s ease;
    }

    .org-btn:hover {
      border-color: var(--brand);
      background: #f8fafc;
    }

    .org-btn:active {
      background: #eff6ff;
    }

    #err {
      margin-top: 1rem;
      padding: 0.625rem 0.875rem;
      border-radius: var(--radius);
      background: var(--error-bg);
      color: var(--error);
      font-size: 0.875rem;
      border: 1px solid #fecaca;
      display: none;
    }

    #err.visible { display: block; }

    #msg {
      color: var(--muted);
      font-size: 0.875rem;
      margin-bottom: 1rem;
    }

    @media (max-width: 480px) {
      body { padding: 1rem; }
      .card { padding: 1.5rem 1rem; }
    }
  </style>
</head>
<body class="select-org-body">
  <div class="card">
    <div class="brand">
      <div class="brand-mark">S</div>
      <span class="brand-name">Stockroom</span>
    </div>
    <h1>Select organization</h1>
    <p class="subtitle">Choose which company you're acting in.</p>
    <div id="msg"></div>
    <div id="orgs" class="org-list"></div>
    <div id="err">Unexpected error loading organizations.</div>
    <p style="margin-top:1rem;font-size:0.8125rem;">
      Company admin? <a href="/link-sso-provider" style="color:var(--brand);">Link an OIDC identity provider</a>
    </p>
  </div>
  <script>
    const oauthQuery = location.search.slice(1);

    async function load() {
      const box = document.getElementById('orgs');
      const msg = document.getElementById('msg');
      const err = document.getElementById('err');
      try {
        const res = await fetch('/api/auth/organization/list', {
          credentials: 'include',
        });
        if (!res.ok) {
          err.textContent = 'Failed to load organizations (HTTP ' + res.status + ').';
          err.classList.add('visible');
          return;
        }
        const orgs = await res.json();
        if (!Array.isArray(orgs) || orgs.length === 0) {
          msg.textContent = 'No organizations found. Sign in again or contact your administrator.';
          return;
        }
        for (const org of orgs) {
          const b = document.createElement('button');
          b.textContent = org.name;
          b.className = 'org-btn';
          b.onclick = async () => {
            const selRes = await fetch('/select-organization', {
              method: 'POST', credentials: 'include',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ organizationId: org.id }),
            });
            if (!selRes.ok) {
              if (selRes.status === 403) {
                alert('You are not a member of this organization.');
              } else {
                alert('Failed to select organization (HTTP ' + selRes.status + ').');
              }
              return;
            }
            // Resume through the OAuth provider's continuation endpoint. Going
            // back to /authorize re-runs postLogin.shouldRedirect, which sends
            // a two-company user straight back to this page. postLogin:true
            // marks the continuation so the chosen, verified membership is used.
            if (!oauthQuery) {
              err.textContent = 'The sign-in request expired. Reconnect from your app.';
              err.classList.add('visible');
              return;
            }
            try {
              const contRes = await fetch('/api/auth/oauth2/continue', {
                method: 'POST', credentials: 'include',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ postLogin: true, oauth_query: oauthQuery }),
              });
              const contData = await contRes.json().catch(() => ({}));
              if (!contRes.ok || contData.redirect !== true || !contData.url) {
                err.textContent = 'Could not continue: ' +
                  (contData.error_description || 'HTTP ' + contRes.status);
                err.classList.add('visible');
                return;
              }
              window.location.href = contData.url;
            } catch (e) {
              err.textContent = 'Could not continue: ' +
                (e instanceof Error ? e.message : 'Network error');
              err.classList.add('visible');
            }
          };
          box.appendChild(b);
        }
      } catch (e) {
        err.textContent = 'Unexpected error: ' + (e instanceof Error ? e.message : String(e));
        err.classList.add('visible');
      }
    }
    load();
  </script>
</body></html>`;

// Escape a JSON string for safe embedding inside a <script> element.
function escapeJsonForScript(value: string): string {
  return value
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

interface ConsentPageView {
  clientName: string;
  scopes: string[];
  redirectUri: string;
  allowedOrigins: string[];
  /** When set, the page shows only this error and no consent buttons. */
  fatalError?: string;
}

const SCOPE_DESCRIPTIONS: Record<string, string> = {
  "mcp.read": "Read company sales data, policies, reports, settings and skills",
  "mcp.write": "Create orders, drafts, imports and sales reports",
  "mcp.admin":
    "Manage company settings, members, policies, playbooks and webhooks",
};

function renderConsentPageView(view: ConsentPageView): string {
  const scopesHtml = view.scopes
    .map((scope) => {
      const description = SCOPE_DESCRIPTIONS[scope] ?? "Access this scope";
      return (
        "<li><code>" +
        escapeHtml(scope) +
        "</code> - " +
        escapeHtml(description) +
        "</li>"
      );
    })
    .join("");
  const allowedOriginsJson = escapeJsonForScript(
    JSON.stringify(view.allowedOrigins)
  );
  const redirectOrigin = (() => {
    try {
      return new URL(view.redirectUri).origin;
    } catch {
      return "";
    }
  })();
  const fatal = view.fatalError
    ? `<div id="err" class="visible">${escapeHtml(view.fatalError)}</div>`
    : `<div id="err"></div>`;
  const actions = view.fatalError
    ? ""
    : `<div class="actions">
        <button id="deny" class="deny-btn" type="button">Deny</button>
        <button id="accept" class="accept-btn" type="button">Allow access</button>
      </div>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Authorize MCP Client - Stockroom MCP</title>
  <style>
    :root {
      --paper: #fafaf9;
      --surface: #ffffff;
      --ink: #0f172a;
      --muted: #64748b;
      --brand: #1e3a8a;
      --brand-hover: #1e40af;
      --border: #e2e8f0;
      --error: #b91c1c;
      --error-bg: #fef2f2;
      --radius: 0.5rem;
      --shadow: 0 1px 2px 0 rgb(0 0 0 / 0.05);
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { height: 100%; background: var(--paper); color: var(--ink); font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; line-height: 1.5; -webkit-font-smoothing: antialiased; }
    body { display: flex; align-items: center; justify-content: center; padding: 1.5rem; min-height: 100vh; }
    .card { width: 100%; max-width: 440px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow); padding: 2rem 1.5rem; }
    .brand { display: flex; align-items: center; gap: 0.625rem; margin-bottom: 0.25rem; }
    .brand-mark { width: 2rem; height: 2rem; border-radius: 0.375rem; background: var(--brand); color: #fff; display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 1rem; }
    .brand-name { font-size: 1rem; font-weight: 700; color: var(--ink); letter-spacing: -0.01em; }
    h1 { font-size: 1.5rem; font-weight: 600; color: var(--ink); margin: 0.75rem 0 0.25rem 0; letter-spacing: -0.02em; }
    .subtitle { color: var(--muted); font-size: 0.875rem; margin-bottom: 1rem; }
    .details { margin: 1rem 0; padding: 0.875rem; background: #f8fafc; border: 1px solid var(--border); border-radius: var(--radius); font-size: 0.875rem; }
    .details dt { color: var(--muted); font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.03em; margin-top: 0.5rem; }
    .details dt:first-child { margin-top: 0; }
    .details dd { color: var(--ink); margin-top: 0.125rem; word-break: break-word; }
    .scopes { margin: 0.25rem 0 0 1rem; }
    .scopes li { margin: 0.25rem 0; }
    code { font-size: 0.8em; background: #eef2ff; padding: 0.05rem 0.3rem; border-radius: 0.25rem; }
    .actions { display: flex; gap: 0.75rem; margin-top: 1.25rem; }
    .accept-btn, .deny-btn { flex: 1; padding: 0.75rem 1rem; border-radius: var(--radius); font-size: 0.9375rem; font-weight: 600; cursor: pointer; outline: none; transition: background 0.15s ease, border-color 0.15s ease; }
    .accept-btn { background: var(--brand); color: #fff; border: 1px solid var(--brand); }
    .accept-btn:hover { background: var(--brand-hover); border-color: var(--brand-hover); }
    .deny-btn { background: #fff; color: var(--ink); border: 1px solid var(--border); }
    .deny-btn:hover { background: #f8fafc; }
    .accept-btn:disabled, .deny-btn:disabled { opacity: 0.55; cursor: not-allowed; }
    #err { margin-top: 1rem; padding: 0.625rem 0.875rem; border-radius: var(--radius); background: var(--error-bg); color: var(--error); font-size: 0.875rem; border: 1px solid #fecaca; display: none; word-break: break-word; }
    #err.visible { display: block; }
    @media (max-width: 480px) { body { padding: 1rem; } .card { padding: 1.5rem 1rem; } .actions { flex-direction: column-reverse; } }
  </style>
</head>
<body>
  <div class="card">
    <div class="brand">
      <div class="brand-mark">S</div>
      <span class="brand-name">Stockroom</span>
    </div>
    <h1>Authorize MCP client</h1>
    <p class="subtitle">Review this request before allowing access to your Stockroom account.</p>
    <dl class="details">
      <dt>Client</dt>
      <dd>${escapeHtml(view.clientName)}</dd>
      <dt>Requested access</dt>
      <dd><ul class="scopes">${scopesHtml || "<li><code>mcp.read</code> - Read company data</li>"}</ul></dd>
      <dt>After approval, you will return to</dt>
      <dd>${escapeHtml(view.redirectUri)}</dd>
    </dl>
    ${actions}
    ${fatal}
  </div>
  <script>
    const oauthQuery = location.search.slice(1);
    const allowedOrigins = ${allowedOriginsJson};
    const registeredRedirectOrigin = ${JSON.stringify(redirectOrigin)};
    const acceptBtn = document.getElementById('accept');
    const denyBtn = document.getElementById('deny');
    const err = document.getElementById('err');

    function showError(message) {
      err.textContent = message;
      err.classList.add('visible');
    }
    function setBusy(busy, label) {
      if (acceptBtn) { acceptBtn.disabled = busy; acceptBtn.textContent = label || 'Allow access'; }
      if (denyBtn) { denyBtn.disabled = busy; }
    }
    function isAllowedRedirect(urlString) {
      try {
        const target = new URL(urlString);
        if (target.origin === location.origin) return true;
        if (registeredRedirectOrigin && target.origin === registeredRedirectOrigin) return true;
        return allowedOrigins.includes(target.origin);
      } catch {
        return false;
      }
    }

    async function submitConsent(accept) {
      if (!oauthQuery) {
        showError('This sign-in request is missing or expired. Please reconnect from your app.');
        setBusy(true, 'Expired');
        return;
      }
      setBusy(true, accept ? 'Authorizing...' : 'Denying...');
      try {
        const res = await fetch('/api/auth/oauth2/consent', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accept: accept, oauth_query: oauthQuery }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          showError(data.error_description || 'Authorization failed (HTTP ' + res.status + ').');
          setBusy(false);
          return;
        }
        if (data.redirect === true && typeof data.url === 'string') {
          if (!isAllowedRedirect(data.url)) {
            showError('The server returned an unexpected redirect. Please reconnect from your app.');
            setBusy(false);
            return;
          }
          window.location.href = data.url;
          return;
        }
        showError('Authorization did not return a redirect. Please reconnect from your app.');
        setBusy(false);
      } catch (e) {
        showError('Unexpected error: ' + (e instanceof Error ? e.message : 'Network error'));
        setBusy(false);
      }
    }

    if (!oauthQuery && acceptBtn) {
      showError('This sign-in request is missing or expired. Please reconnect from your app.');
      setBusy(true, 'Expired');
    }
    if (acceptBtn) acceptBtn.addEventListener('click', () => submitConsent(true));
    if (denyBtn) denyBtn.addEventListener('click', () => submitConsent(false));
  </script>
</body></html>`;
}

async function handleConsentPage(
  request: Request,
  env: Env,
  baseURL: string
): Promise<Response> {
  const url = new URL(request.url);
  const oauthQuery = url.search.slice(1);
  if (!oauthQuery) {
    return serveHtml(
      renderConsentPageView({
        clientName: "Unknown client",
        scopes: [SCOPE_READ],
        redirectUri: "(missing request)",
        allowedOrigins: [new URL(baseURL).origin],
        fatalError:
          "This sign-in request is missing or expired. Please reconnect from your app.",
      }),
      400
    );
  }

  let isValid = false;
  try {
    isValid = await verifyOAuthQueryParams(oauthQuery, env.BETTER_AUTH_SECRET);
  } catch {
    isValid = false;
  }
  if (!isValid) {
    return serveHtml(
      renderConsentPageView({
        clientName: "Unknown client",
        scopes: [SCOPE_READ],
        redirectUri: "(invalid request)",
        allowedOrigins: [new URL(baseURL).origin],
        fatalError:
          "This sign-in request is invalid or expired. Please reconnect from your app.",
      }),
      400
    );
  }

  const verifiedParams = new URLSearchParams(oauthQuery);
  const clientId = verifiedParams.get("client_id") ?? "";
  const redirectUri = verifiedParams.get("redirect_uri") ?? "";
  const scopeValue = verifiedParams.get("scope") ?? SCOPE_READ;
  const scopes = scopeValue.split(/\s+/).filter(Boolean);
  const allowedOrigins = [new URL(baseURL).origin];

  if (!clientId || !redirectUri) {
    return serveHtml(
      renderConsentPageView({
        clientName: "Unknown client",
        scopes: scopes.length ? scopes : [SCOPE_READ],
        redirectUri: redirectUri || "(missing redirect URI)",
        allowedOrigins,
        fatalError: "This sign-in request is missing required information.",
      }),
      400
    );
  }

  const row = await env.DB.prepare(
    "SELECT name, redirectUris, disabled FROM oauthClient WHERE clientId = ?"
  )
    .bind(clientId)
    .first<{ name: string | null; redirectUris: string | null; disabled: number | null }>();

  let registeredRedirectUris: string[] = [];
  if (row?.redirectUris) {
    try {
      const parsed = JSON.parse(row.redirectUris) as unknown;
      if (Array.isArray(parsed)) {
        registeredRedirectUris = parsed.filter((v): v is string => typeof v === "string");
      }
    } catch {
      registeredRedirectUris = [];
    }
  }

  if (!row || row.disabled) {
    return serveHtml(
      renderConsentPageView({
        clientName: "Unknown client",
        scopes: scopes.length ? scopes : [SCOPE_READ],
        redirectUri,
        allowedOrigins,
        fatalError: "This client is not registered.",
      }),
      400
    );
  }

  if (!isRegisteredRedirectUri(redirectUri, registeredRedirectUris)) {
    return serveHtml(
      renderConsentPageView({
        clientName: row.name?.trim() || clientId,
        scopes: scopes.length ? scopes : [SCOPE_READ],
        redirectUri,
        allowedOrigins,
        fatalError: "The redirect URI in this request does not match the registered client.",
      }),
      400
    );
  }

  try {
    allowedOrigins.push(new URL(redirectUri).origin);
  } catch {
    // Keep baseURL origin only.
  }

  return serveHtml(
    renderConsentPageView({
      clientName: row.name?.trim() || clientId,
      scopes: scopes.length ? scopes : [SCOPE_READ],
      redirectUri,
      allowedOrigins: [...new Set(allowedOrigins)],
    })
  );
}

function requireSameOrigin(request: Request, baseURL: string): Response | null {
  const expected = new URL(request.url).origin;
  const allowed = new Set<string>([expected]);
  try {
    allowed.add(new URL(baseURL).origin);
  } catch {
    // Keep request origin only.
  }
  const origin = request.headers.get("Origin");
  if (origin) {
    return allowed.has(origin)
      ? null
      : new Response("Forbidden: invalid Origin", { status: 403 });
  }
  const referer = request.headers.get("Referer");
  if (referer) {
    try {
      const refOrigin = new URL(referer).origin;
      return allowed.has(refOrigin)
        ? null
        : new Response("Forbidden: invalid Origin", { status: 403 });
    } catch {
      return new Response("Forbidden: invalid Origin", { status: 403 });
    }
  }
  return new Response("Forbidden: missing Origin", { status: 403 });
}

function serveHtml(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      // The auth pages use inline scripts/styles and same-origin fetch/XHR only.
      // Framing is disallowed to reduce clickjacking risk on consent.
      "Content-Security-Policy":
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      // OAuth pages carry signed query strings and must never be served from
      // a stale edge copy after a fix is deployed.
      "Cache-Control": "no-store",
    },
  });
}

// D1 stores emailVerified as 0/1 while Better Auth normally returns a boolean.
// Accept both, plus the string forms a driver might return, and treat anything
// else as unverified so the invitation page fails closed.
function invitationUserFromSession(user: {
  id: string;
  email: string;
  emailVerified?: unknown;
}): InvitationUser {
  const raw = user.emailVerified;
  const emailVerified =
    raw === true ||
    raw === 1 ||
    (typeof raw === "string" &&
      (raw === "1" || raw.toLowerCase() === "true"));
  return { id: user.id, email: user.email, emailVerified };
}

async function readInvitationId(request: Request): Promise<string | null> {
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("application/json")) {
    const body = (await request.json().catch(() => null)) as {
      invitationId?: unknown;
      invitation_id?: unknown;
    } | null;
    const id = body?.invitationId ?? body?.invitation_id;
    return typeof id === "string" ? id : null;
  }
  const text = await request.text().catch(() => "");
  const params = new URLSearchParams(text);
  return params.get("invitationId") ?? params.get("invitation_id");
}

export default {
  async fetch(request: Request, workerEnv: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    // Local dev must advertise localhost in OAuth metadata/resource URLs,
    // otherwise MCP Inspector follows the deployed URL and auth fails.
    const requestOrigin = url.origin;
    const isLocalDev =
      requestOrigin.startsWith("http://localhost:") ||
      requestOrigin.startsWith("http://127.0.0.1:");
    const baseURL = isLocalDev ? requestOrigin : workerEnv.BETTER_AUTH_URL;

    // --- GET /: API root - returns server metadata ---
    if (url.pathname === "/" && request.method === "GET") {
      return new Response(
        JSON.stringify({
          name: "Stockroom MCP Server",
          version: "0.1.0",
          environment: workerEnv.DEPLOYMENT_ENV ?? "unknown",
          description:
            "MCP server for Stockroom's sales assistant. Provides read-only sales data tools scoped to your company.",
          endpoints: {
            "/mcp": "POST - MCP protocol endpoint (OAuth 2.1 protected)",
            "/sign-in": "GET - Sign in page",
            "/sign-up": "GET - Sign up page",
            "/select-organization": "GET/POST - Select organization",
            "/accept-invitation": "GET/POST - Accept a company invitation (signed-in page)",
            "/link-sso-provider": "GET/POST - Link a company's OIDC provider (admin, signed-in page)",
            "/consent": "GET - OAuth consent page",
            "/api/auth/*": "Better Auth OAuth endpoints",
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        },
      );
    }

    // --- Auth HTML pages ---
    if (url.pathname === "/sign-in") return serveHtml(SIGN_IN_HTML);
    if (url.pathname === "/sign-up") return serveHtml(SIGN_UP_HTML);
    if (url.pathname === "/select-organization" && request.method === "GET") {
      return serveHtml(SELECT_ORG_HTML);
    }
    if (url.pathname === "/consent" && request.method === "GET") {
      return handleConsentPage(request, workerEnv, baseURL);
    }

    // --- OAuth resource server metadata discovery ---
    // RFC 9728: authorization_servers is an array of issuer identifiers. Better
    // Auth is mounted under /api/auth, and its metadata (and the `iss` on OAuth
    // responses) uses baseURL + "/api/auth" as the issuer, so point clients
    // there; otherwise they discover the root metadata with a mismatched issuer.
    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      const authorizationServer = baseURL + "/api/auth";
      return new Response(
        JSON.stringify({
          resource: baseURL + "/mcp",
          authorization_servers: [authorizationServer],
          // Legacy singular field kept for older clients; same issuer.
          authorization_server: authorizationServer,
          bearer_methods_supported: ["header"],
          scopes_supported: [...MCP_SCOPES],
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        },
      );
    }

    // --- OAuth authorization server metadata discovery ---
    // Serves RFC 8414 Authorization Server Metadata. Endpoints point to Better
    // Auth's mcp() plugin OAuth2 routes (/api/auth/oauth2/*), which handle
    // authorization, token exchange, and JWKS. DCR is handled by our own
    // endpoint below so any MCP client (Claude, ChatGPT) can register without
    // depending on Better Auth's DCR body-parsing behaviour.
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return new Response(
        JSON.stringify({
          issuer: baseURL + "/api/auth",
          authorization_endpoint:
            baseURL + "/api/auth/oauth2/authorize",
          token_endpoint:
            baseURL + "/api/auth/oauth2/token",
          registration_endpoint:
            baseURL +
            "/.well-known/oauth-authorization-server/register",
          scopes_supported: [...MCP_SCOPES],
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        },
      );
    }

    // --- Dynamic Client Registration (DCR) endpoint ---
    // RFC 7591 Dynamic Client Registration for public MCP clients only.
    // The request is validated (redirect URIs, scopes, grant/response types,
    // auth method) before anything is stored. We do not issue a registration
    // management URI/token because this endpoint does not implement RFC 7592.
    if (
      url.pathname ===
        "/.well-known/oauth-authorization-server/register" &&
      request.method === "POST"
    ) {
      try {
        const rawBody = await request.text();
        const parsed = parseClientRegistrationBody(rawBody);
        if (!parsed.ok) {
          return new Response(
            JSON.stringify({
              error: parsed.error,
              error_description: parsed.error_description,
            }),
            {
              status: parsed.status,
              headers: { "Content-Type": "application/json; charset=utf-8" },
            }
          );
        }

        // Best-effort registration throttle: reject bursts that look abusive.
        // This is not a substitute for network-layer rate limiting, but it
        // bounds anonymous DB growth from a single hot window.
        const oneMinuteAgo = new Date(Date.now() - 60_000).toISOString();
        const recent = await workerEnv.DB.prepare(
          "SELECT COUNT(*) as c FROM oauthClient WHERE createdAt > ?"
        )
          .bind(oneMinuteAgo)
          .first<{ c: number }>();
        if ((recent?.c ?? 0) >= 30) {
          return new Response(
            JSON.stringify({
              error: "temporarily_unavailable",
              error_description:
                "Too many client registrations. Please try again later.",
            }),
            {
              status: 429,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Retry-After": "60",
              },
            }
          );
        }

        const meta = parsed.data;
        const clientId = "mcp-client-" + crypto.randomUUID();
        const now = new Date().toISOString();
        const resourceId = baseURL + "/mcp";

        await workerEnv.DB.prepare(
          `INSERT INTO oauthClient (
            id, clientId, clientSecret, name, redirectUris, scopes, grantTypes,
            responseTypes, tokenEndpointAuthMethod, applicationType,
            softwareId, softwareVersion, contacts, tos, policy, createdAt, updatedAt
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          crypto.randomUUID(),
          clientId,
          null,
          meta.clientName,
          JSON.stringify(meta.redirectUris),
          JSON.stringify(meta.scopes),
          JSON.stringify(meta.grantTypes),
          JSON.stringify(meta.responseTypes),
          meta.tokenEndpointAuthMethod,
          meta.applicationType,
          meta.softwareId,
          meta.softwareVersion,
          meta.contacts.length > 0 ? JSON.stringify(meta.contacts) : null,
          meta.tosUri,
          meta.policyUri,
          now,
          now
        ).run();

        // Ensure the MCP resource exists in oauthResource table.
        const existingResource = await workerEnv.DB.prepare(
          "SELECT id FROM oauthResource WHERE identifier = ?"
        ).bind(resourceId).first();
        if (!existingResource) {
          await workerEnv.DB.prepare(
            `INSERT INTO oauthResource (
              id, identifier, name, createdAt, updatedAt
            ) VALUES (?, ?, ?, ?, ?)`
          ).bind(crypto.randomUUID(), resourceId, "Stockroom MCP Resource", now, now).run();
        }

        await workerEnv.DB.prepare(
          `INSERT INTO oauthClientResource (
            id, clientId, resourceId, createdAt
          ) VALUES (?, ?, ?, ?)`
        ).bind(crypto.randomUUID(), clientId, resourceId, now).run();

        // RFC 7591 response: return only registered metadata. No
        // registration_client_uri/token is returned because client
        // configuration management (RFC 7592) is not implemented.
        const responseBody: Record<string, unknown> = {
          client_id: clientId,
          client_id_issued_at: Math.floor(Date.now() / 1000),
          redirect_uris: meta.redirectUris,
          grant_types: meta.grantTypes,
          response_types: meta.responseTypes,
          token_endpoint_auth_method: meta.tokenEndpointAuthMethod,
          scope: meta.scopes.join(" "),
          application_type: meta.applicationType,
        };
        if (meta.clientName) responseBody.client_name = meta.clientName;

        return new Response(JSON.stringify(responseBody), {
          status: 201,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        });
      } catch {
        return new Response(
          JSON.stringify({
            error: "invalid_client_metadata",
            error_description: "Invalid registration request.",
          }),
          {
            status: 400,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          }
        );
      }
    }

    // --- POST /select-organization: server-side org membership validation (D1) ---
    if (url.pathname === "/select-organization" && request.method === "POST") {
      const originError = requireSameOrigin(request, baseURL);
      if (originError) return originError;
      const auth = await createAuth(workerEnv, baseURL);
      const session = await auth.api.getSession({
        headers: request.headers,
      });
      const userId = session?.session?.userId;
      if (!userId) {
        return new Response("Not signed in", { status: 401 });
      }
      let body: { organizationId?: string };
      try {
        body = await request.json();
      } catch {
        return new Response("Invalid JSON", { status: 400 });
      }
      const requestedOrgId = body.organizationId;
      if (!requestedOrgId) {
        return new Response("Missing organizationId", { status: 400 });
      }
      const membership = await workerEnv.DB
        .prepare(
          "SELECT role FROM member WHERE userId = ? AND organizationId = ?"
        )
        .bind(userId, requestedOrgId)
        .first<{ role: string }>();
      if (!membership) {
        return new Response(
          "Forbidden: you are not a member of this organization.",
          { status: 403 }
        );
      }
      // The auth config is cast to generic BetterAuthOptions, so TypeScript
      // cannot infer endpoints added by the organization plugin. The plugin
      // provides this endpoint at runtime; use a narrow shape for the call.
      const organizationApi = auth.api as unknown as {
        setActiveOrganization: (input: {
          body: { organizationId: string };
          headers: Headers;
        }) => Promise<unknown>;
      };
      await organizationApi.setActiveOrganization({
        body: { organizationId: requestedOrgId },
        headers: request.headers,
      });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    // --- /accept-invitation: signed-in invitation acceptance page ---
    // The server sends no email. An invitation is accepted only by a signed-in
    // user whose verified email matches the invitation, so a forwarded link
    // cannot be used by anyone else.
    if (url.pathname === "/accept-invitation") {
      if (request.method === "POST") {
        const originError = requireSameOrigin(request, baseURL);
        if (originError) return originError;
      }
      const auth = await createAuth(workerEnv, baseURL);
      const session = await auth.api.getSession({
        headers: request.headers,
      });

      if (!session?.user) {
        return serveHtml(
          renderInvitationMessagePage({
            title: "Sign in required",
            heading: "Sign in required",
            message:
              "Sign in to this server first, then open the invitation link again.",
            linkHref: "/sign-in",
            linkLabel: "Sign in",
          }),
          401
        );
      }

      const invitationUser = invitationUserFromSession(session.user);
      const adapter = await resolveOrgAdapter(auth);

      if (request.method === "GET") {
        const invitationId = url.searchParams.get("id") ?? "";
        const preview = await previewInvitationForUser(
          adapter,
          invitationUser,
          invitationId
        );

        if (!preview.ok) {
          return serveHtml(
            renderInvitationMessagePage({
              title: "Invitation",
              heading: "Invitation not accepted",
              message: preview.message,
            }),
            preview.status
          );
        }

        return serveHtml(
          renderInvitationConfirmPage({
            invitationId: preview.invitation.id,
            organizationName: preview.organizationName,
            role: preview.invitation.role ?? "member",
            email: preview.invitation.email,
            signedInEmail: invitationUser.email,
          })
        );
      }

      if (request.method === "POST") {
        const invitationId = await readInvitationId(request);
        if (!invitationId) {
          return serveHtml(
            renderInvitationMessagePage({
              title: "Invitation",
              heading: "Invitation not accepted",
              message: "Missing invitation ID.",
            }),
            400
          );
        }

        const outcome = await acceptInvitationForUser(
          adapter,
          invitationUser,
          invitationId
        );

        if (!outcome.ok) {
          return serveHtml(
            renderInvitationMessagePage({
              title: "Invitation",
              heading: "Invitation not accepted",
              message: outcome.message,
            }),
            outcome.status
          );
        }

        return serveHtml(
          renderInvitationAcceptedPage({
            organizationName: outcome.accepted.organizationName,
            role: outcome.accepted.role,
          })
        );
      }

      return new Response("Method not allowed", {
        status: 405,
        headers: { Allow: "GET, POST" },
      });
    }

    // --- /link-sso-provider: admin links this company's OIDC provider ---
    // Better Auth's /sso/register endpoint requires a signed-in browser session,
    // so this page is the signed-in way to link a provider. The organization
    // comes from the session and is checked against D1 membership, never from
    // the form. The plugin also checks admin rights for the organizationId.
    if (url.pathname === "/link-sso-provider") {
      if (request.method === "POST") {
        const originError = requireSameOrigin(request, baseURL);
        if (originError) return originError;
      }
      const auth = await createAuth(workerEnv, baseURL);
      const session = await auth.api.getSession({ headers: request.headers });
      const signedIn = session?.user as
        | { id: string; email?: string }
        | undefined;

      if (!session?.user || !signedIn) {
        return serveHtml(
          renderLinkSsoMessagePage({
            title: "Link company SSO",
            heading: "Sign in required",
            message: "Sign in as a company admin first, then link the identity provider.",
            linkHref: "/sign-in",
            linkLabel: "Sign in",
          }),
          401
        );
      }

      const activeOrgId = (
        session.session as { activeOrganizationId?: string | null } | undefined
      )?.activeOrganizationId;
      const adminOrg = await findAdminOrganization(
        workerEnv.DB,
        signedIn.id,
        activeOrgId
      );
      if (!adminOrg) {
        return serveHtml(
          renderLinkSsoMessagePage({
            title: "Link company SSO",
            heading: "Admin access required",
            message:
              "Only an admin of the current company can link its identity provider. " +
              "If you admin more than one company, select one first.",
          }),
          403
        );
      }

      if (request.method === "GET") {
        return serveHtml(
          renderLinkSsoForm({
            organizationName: adminOrg.name,
            organizationId: adminOrg.organizationId,
            signedInEmail: String(signedIn.email ?? ""),
          })
        );
      }

      if (request.method === "POST") {
        const params = new URLSearchParams(
          await request.text().catch(() => "")
        );
        const parsed = LinkSsoProviderInput.safeParse({
          providerId: params.get("providerId") ?? "",
          issuer: params.get("issuer") ?? "",
          domain: params.get("domain") ?? "",
          clientId: params.get("clientId") ?? "",
          clientSecret: params.get("clientSecret") ?? "",
          ...(params.has("scopes") ? { scopes: params.get("scopes") ?? "" } : {}),
        });

        if (!parsed.success) {
          return serveHtml(
            renderLinkSsoMessagePage({
              title: "Link company SSO",
              heading: "Provider not linked",
              message: `Check the provider details: ${
                parsed.error.issues[0]?.message ?? "invalid input"
              }`,
            }),
            400
          );
        }

        try {
          const result = await linkSsoProvider(
            auth as unknown as Parameters<typeof linkSsoProvider>[0],
            request.headers,
            adminOrg.organizationId,
            parsed.data,
            baseURL
          );
          return serveHtml(
            renderLinkSsoSuccessPage({
              providerId: result.providerId,
              redirectUri: result.redirectUri,
              domain: parsed.data.domain,
            })
          );
        } catch {
          // Never echo provider credentials or raw plugin errors back to the page.
          return serveHtml(
            renderLinkSsoMessagePage({
              title: "Link company SSO",
              heading: "Provider not linked",
              message:
                "The identity provider could not be linked. Check the issuer, " +
                "client credentials and redirect URI, then try again.",
            }),
            400
          );
        }
      }

      return new Response("Method not allowed", {
        status: 405,
        headers: { Allow: "GET, POST" },
      });
    }

    // --- /mcp: protected by OAuth (requireMcpAuth) ---
    if (url.pathname === "/mcp") {
      const auth = await createAuth(workerEnv, baseURL);

      // Each request gets one pg.Client from the Hyperdrive binding the
      // tenant router chose for the verified company. Shared-tier companies
      // use HYPERDRIVE; enterprise companies use their own binding and Neon
      // database. No pool or client is kept in module scope.
      //
      // Ensure the MCP resource row exists for the configured base URL.
      // The custom DCR endpoint also creates this row, but creating it here
      // keeps local/dev and pre-existing clients working when the row is missing.
      const resourceId = baseURL + "/mcp";
      const existingResource = await workerEnv.DB.prepare(
        "SELECT id FROM oauthResource WHERE identifier = ?"
      ).bind(resourceId).first();
      if (!existingResource) {
        const now = new Date().toISOString();
        await workerEnv.DB.prepare(
          `INSERT INTO oauthResource (
            id, identifier, name, createdAt, updatedAt
          ) VALUES (?, ?, ?, ?, ?)`
        ).bind(crypto.randomUUID(), resourceId, "Stockroom MCP Resource", now, now).run();
      }

      const protectedHandler = requireMcpAuth(
        auth,
        async (req: Request, claims: JWTPayload) => {
          // requireMcpAuth/jose already verified signature, issuer, audience
          // and exp when the token carries exp. Check the exp claim
          // explicitly so a token without exp cannot pass.
          const exp = (claims as { exp?: unknown }).exp;
          if (typeof exp !== "number" || exp * 1000 <= Date.now()) {
            return invalidTokenChallenge(
              "Access token has no exp claim or has expired.",
              `${baseURL}/.well-known/oauth-protected-resource/mcp`
            );
          }

          const result = await resolveTenantContext(claims, workerEnv.DB);

          if (!result.ok) {
            const isJson = result.body.startsWith("{");
            return new Response(result.body, {
              status: result.status,
              headers: isJson
                ? { "Content-Type": "application/json" }
                : { "Content-Type": "text/plain" },
            });
          }

          // Build the SDK AuthInfo from the verified token and the D1-verified
          // tenant so scope challenges, authInfo propagation and the
          // confirmation bind callback all see this request's real caller.
          const authInfo = buildAuthInfo(req, claims, baseURL, result.context);
          // Enforce scopes for the raw extension methods and skill resource
          // reads, which requireScopes does not cover.
          const scopeResponse = await enforceRawMethodScopes(
            req,
            new Set(authInfo.scopes),
            authInfo.resourceMetadataUrl!
          );
          if (scopeResponse) return scopeResponse;

          // Fail closed if the confirmation HMAC secret is missing.
          const confirmationKey = workerEnv[CONFIRMATION_HMAC_SECRET];
          if (!confirmationKey || confirmationKey.length < 32) {
            return new Response(
              "Server not configured: missing confirmation key",
              { status: 503 }
            );
          }
          const confirmation = createConfirmationGate({
            key: confirmationKey,
            tenant: result.context,
          });

          // The tenant router picks the shared or dedicated Hyperdrive
          // binding from the resolved tenant context. Tools stay tier-unaware.
          const { client } = await createTenantDbClient(
            result.context,
            workerEnv
          );
          const tenantDb = createTenantDbFromClient(client);
          const mcpHandler = buildMcpHandler(
            result.context,
            tenantDb,
            workerEnv.DB,
            {
              confirmation,
              settingsKv: workerEnv.SETTINGS_KV,
              orgAdapter: () => resolveOrgAdapter(auth),
              baseURL,
              embedding: {
                AI: workerEnv.AI,
                EMBEDDER: workerEnv.EMBEDDER,
              },
              // One UserState Durable Object per company and user, named from
              // the verified token's tenant context (never from tool input).
              // Narrow cast: cf config type inference loses the DO namespace type
              // for this mode-function config (exports resolve to a class union, not a namespace).
              userState: (
                ctx.exports.UserState as unknown as {
                  getByName(name: string): UserStateApi;
                }
              ).getByName(tenantObjectName(result.context)),
              // Producer binding for bulk_import_orders. The queue consumer
              // runs in this same Worker's queue() handler below.
              orderImportsQueue: workerEnv.ORDER_IMPORTS,
              // Binding for the sales-report Workflow. start_sales_report,
              // get_report_status and approve_report use it by run ID.
              reportWorkflow: workerEnv.REPORT_WORKFLOW,
              // Events outbox queue producer. Outbox rows are written in the
              // same transaction as the change and published after commit.
              eventQueue: workerEnv.EVENTS,
              // One CompanyState Durable Object per company (org:<orgId>) holding
              // event subscriptions for fan-out. Named from verified tenant only.
              // Narrow cast: same cf config type-inference limitation as UserState above.
              companyState: (
                ctx.exports.CompanyState as unknown as {
                  getByName(name: string): CompanyStateApi;
                }
              ).getByName(companyObjectName(result.context.orgId)), // tenantObjectName (Rule 2)
              deploymentEnv: workerEnv.DEPLOYMENT_ENV,
            }
          );

          try {
            const response = await mcpHandler.fetch(req, { authInfo });
            const closeClient = () =>
              client.end().catch(() => {
                console.error(
                  JSON.stringify({
                    event: "pg_client_close_error",
                    time: new Date().toISOString(),
                  })
                );
              });
            // Close the client only after the response body is done: a
            // streaming response can still be running the tool call.
            return await closeClientWithResponse(response, closeClient);
          } catch (err) {
            await client.end().catch(() => {});
            throw err;
          }
        },
        {
          issuer: baseURL + "/api/auth",
          resource: baseURL + "/mcp",
          // Every tool needs at least mcp.read; write/admin scopes are
          // enforced per tool through requireScopes.
          requiredScopes: [SCOPE_READ],
          challengeScopes: [SCOPE_READ],
        }
      );
      try {
        return await protectedHandler(request);
      } catch {
        // Never return or log the raw error: it can contain SQL, rows or
        // connection details. Keep the log to a safe event and return a
        // generic retryable JSON-RPC error.
        console.error(
          JSON.stringify({
            event: "mcp_request_error",
            time: new Date().toISOString(),
          })
        );
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            error: {
              code: -32603,
              message: "Internal server error. Please try again.",
            },
            id: null,
          }),
          {
            status: 500,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          }
        );
      }
    }

    // --- Auth routes: Better Auth owns OAuth discovery, /oauth2/*, etc. ---
    const auth = await createAuth(workerEnv, baseURL);
    return auth.fetch(request);
  },

  // Queue consumer for bulk order imports. The same Worker consumes both the
  // order-imports queue and its dead-letter queue; the handler tells them
  // apart with batch.queue. Each message is re-checked against D1, written
  // through the tenant router inside forTenant, and acked or retried on its
  // own so one failing message never forces the rest of the batch to repeat.
  async queue(batch: MessageBatch<unknown>, workerEnv: Env, ctx: ExecutionContext) {
    const deploymentMode = parseDeploymentMode(workerEnv.DEPLOYMENT_ENV);
    if (eventsQueueKindForMode(batch.queue, deploymentMode)) {
      await handleEventQueueBatch(batch, workerEnv, {
        db: workerEnv.DB,
        getUserSubscription: async (orgId, userId, subscriptionId) => {
          // Source of truth is the per-user UserState DO (plan).
          const stub = (ctx as unknown as { exports: { UserState: { getByName(name: string): { getEventSubscription(id: string): Promise<any> } } } }).exports.UserState.getByName(
            userObjectName(orgId, userId) // tenantObjectName/tenantKey helper (Rule 2)
          );
          const sub = await stub.getEventSubscription(subscriptionId);
          if (!sub) return null;
          return sub as any;
        },
        webhookSecret: (workerEnv as unknown as { EVENTS_WEBHOOK_SECRET?: string }).EVENTS_WEBHOOK_SECRET,
      });
      return;
    }
    if (orderImportsQueueKindForMode(batch.queue, deploymentMode)) {
      await handleImportQueueBatch(batch, workerEnv);
      return;
    }
    // Fail closed: a batch from another environment must never be processed
    // with this Worker's bindings and tenant data.
    console.error(
      JSON.stringify({
        event: "queue_batch_environment_mismatch",
        environment: deploymentMode,
        queue: batch.queue,
        time: new Date().toISOString(),
      })
    );
    throw new Error("Queue batch does not match this deployment environment");
  },

  // Cron sweep (service identity): publish pending outbox rows per tenant under
  // forced RLS. No end-user authority.
  async scheduled(_controller: ScheduledController, workerEnv: Env, _ctx: ExecutionContext) {
    await sweepPendingOutbox({
      db: workerEnv.DB,
      eventsQueue: workerEnv.EVENTS,
      openTenantDb: async (tenant) => {
        const { client } = await createTenantDbClient(tenant, workerEnv);
        return {
          tenantDb: createTenantDbFromClient(client),
          close: async () => {
            await client.end().catch(() => {});
          },
        };
      },
    });
  },
} satisfies ExportedHandler<Env>;
