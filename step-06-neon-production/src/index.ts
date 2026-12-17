import {
  createMcpHandler as createAgentMcpHandler,
} from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createAuth, ORG_CLAIM, type JWTPayload } from "./auth";
import { requireMcpAuth } from "@better-auth/mcp";
import { Pool } from "pg";
import { getPool } from "./db";
import { createTenantDb } from "./tenant";
import { toolFailure, toolRejection } from "./safety";
import {
  BusinessQuestionSchema,
  AnswerBusinessQuestionInput,
  DescribeSchemaInput,
  CompareDesignsInput,
  QUESTION_SQL,
  ListOrdersInput,
  ListOrdersOutput,
  GetSalesSummaryInput,
  GetSalesSummaryOutput,
  listOrders,
  getSalesSummary,
  CreateOrderInput,
  CreateOrderOutput,
  createOrder,
  type BusinessQuestion,
} from "./sales";

// ============================================================================
// Types
// ============================================================================

export interface MCPAuthContext {
  userId: string;
  orgId: string;
  role: "member" | "admin";
}

export type AuthResult =
  | { ok: true; context: MCPAuthContext }
  | { ok: false; status: number; body: string };

/**
 * Resolve the authenticated user's organization and role from the verified
 * token claims plus the D1 membership table.
 *
 * - orgId comes ONLY from the verified token claim (never from tool input)
 * - role is looked up in D1 on every call (never trusted from the token)
 * - membership is re-checked: removed/demoted users get a 403
 *
 * Returns an MCPAuthContext on success, or a 403 reason on failure.
 */
export async function resolveAuthContext(
  claims: JWTPayload,
  db: D1Database
): Promise<AuthResult> {
  const orgId = claims[ORG_CLAIM] as string | undefined;
  const userId = claims.sub as string;

  // Token must carry an organization claim; no default company, no fallback.
  if (!orgId) {
    return {
      ok: false,
      status: 403,
      body: JSON.stringify({
        jsonrpc: "2.0",
        error: {
          code: -32003,
          message: "No organization in access token. Sign in and select a company.",
        },
        id: null,
      }),
    };
  }

  // Role and membership re-checked against D1 on every request.
  // Never trust the role captured in the token.
  const membership = await db
    .prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
    .bind(userId, orgId)
    .first<{ role: string }>();

  if (!membership) {
    return {
      ok: false,
      status: 403,
      body: "Forbidden: you are not a member of this organization.",
    };
  }

  return {
    ok: true,
    context: {
      userId,
      orgId,
      role: membership.role as "member" | "admin",
    },
  };
}

// ============================================================================
// MCP Server Factory (called per request)
// ============================================================================

function createMcpServer(
  authContext: MCPAuthContext,
  pool: Pool,
  db: D1Database
): McpServer {
  const server = new McpServer(
    { name: "learn-mcp-step-06", version: "0.1.0" },
    {
      instructions:
        "Sales data tools for Stockroom's sales assistant, scoped to your company. " +
        "Use describe_schema to learn the table layout, then answer_business_question " +
        "with a named question to get pre-written answers. All queries are read-only " +
        "and scoped to your company (org_id from your sign-in token). " +
        "You belong to company '" + authContext.orgId + "' as a '" + authContext.role + "'.",
    }
  );

  // Every Neon-backed tool runs inside forTenant so the transaction carries
  // the verified company and row-level security applies on every query.
  const tenantDb = createTenantDb(pool);

  const { orgId } = authContext;

  // ------------------------------------------------------------------
  // Tool: describe_schema
  // ------------------------------------------------------------------
  server.registerTool(
    "describe_schema",
    {
      description:
        "Call this before answer_business_question when you don't know which tables " +
        "or columns exist. Returns the layout of the business tables (customers, " +
        "categories, products, orders, order_items) plus the teaching table " +
        "staging.flat_sales: column names, types, primary/foreign keys, and " +
        "constraints (NOT NULL, CHECK, UNIQUE). Never returns schema_migrations.",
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
      }),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async () => {
      try {
        const data = await tenantDb.forTenant({ orgId }, async (tx) => {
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
                    `• ${t.table}\n` +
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
            structuredContent: { tables: [] },
          };
        }

        return {
          content: [
            {
              type: "text",
              text: data.text,
            },
          ],
          structuredContent: { tables: data.tables },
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
  // Tool: answer_business_question
  // ------------------------------------------------------------------
  server.registerTool(
    "answer_business_question",
    {
      description:
        "Call this to answer a business question from the normalized sales data. " +
        "Pick the named question that matches what the user asked. " +
        "Use order_detail when the user asks about a specific order and supply its order_id. " +
        "All answers are read-only and scoped to your company.",
      inputSchema: AnswerBusinessQuestionInput,
      outputSchema: z.object({
        question: z.string(),
        rows: z.array(z.record(z.string(), z.unknown())),
        columns: z.array(z.string()),
        rowCount: z.number().int(),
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

        const res = await tenantDb.forTenant({ orgId }, (tx) =>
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
                `Question: ${question}\n` +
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
          structuredContent: {
            question,
            rows: res.rows,
            columns,
            rowCount: res.rowCount,
          },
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
  server.registerTool(
    "list_orders",
    {
      description:
        "List your company's orders, newest first, with customer, status, item count and total. " +
        "Optional filters: inclusive date range (from/to as YYYY-MM-DD), customer_id, and product_id " +
        "(orders containing that product). Uses cursor pagination: pass the nextCursor from the " +
        "previous response as cursor to fetch the next page. Returns a small page, not the whole table. " +
        "Read-only and scoped to your company.",
      inputSchema: ListOrdersInput,
      outputSchema: ListOrdersOutput,
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ from, to, customer_id, product_id, limit, cursor }) => {
      try {
        const result = await tenantDb.forTenant({ orgId }, (tx) =>
          listOrders(tx, orgId, {
            from,
            to,
            customer_id,
            product_id,
            limit,
            cursor,
          })
        );

        const text =
          result.count === 0
            ? "No orders matched those filters."
            : `Orders (${result.count}):\n` +
              result.orders
                .map(
                  (o, i) =>
                    `${i + 1}. ${o.order_id} · ${o.order_date} · ${o.status} · ` +
                    `${o.customer_name} (${o.customer_city}) · ${o.item_count} items · ` +
                    `${o.total_cents} cents`
                )
                .join("\n") +
              (result.nextCursor
                ? `\n\nNext page cursor: ${result.nextCursor}`
                : "\n\nNo more pages.");

        return {
          content: [{ type: "text", text }],
          structuredContent: result,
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
  server.registerTool(
    "get_sales_summary",
    {
      description:
        "Get your company's sales totals grouped by month (last 12 months), product or customer. " +
        "Reuses the same definitions as answer_business_question. Use limit to keep the response " +
        "small (1-100, default 20). Read-only and scoped to your company.",
      inputSchema: GetSalesSummaryInput,
      outputSchema: GetSalesSummaryOutput,
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ group_by, limit }) => {
      try {
        const result = await tenantDb.forTenant({ orgId }, (tx) =>
          getSalesSummary(tx, orgId, { group_by, limit })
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

        return {
          content: [
            {
              type: "text",
              text:
                `Sales summary by ${result.group_by} (${result.count} groups):\n\n` +
                rowsText,
            },
          ],
          structuredContent: result,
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
  // Tool: create_order
  // ------------------------------------------------------------------
  server.registerTool(
    "create_order",
    {
      description:
        "Create a new pending order for an existing customer in your company. " +
        "Provide customer_id and one or more items with product_id and positive quantity. " +
        "The server looks up each product's current price and stores it on the order line; " +
        "do not send prices, totals, org_id or an order_id. The order and all lines are " +
        "written in one transaction, so if any line fails nothing is saved. " +
        "Returns the created order with its server-assigned order_id and line totals.",
      inputSchema: CreateOrderInput,
      outputSchema: CreateOrderOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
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
        const result = await tenantDb.forTenant({ orgId }, (tx) =>
          createOrder(tx, orgId, parsed.data)
        );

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
          structuredContent: result,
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
        const result = await tenantDb.forTenant({ orgId }, async (tx) => {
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
          // Remap $3→$2 and $4→$3 so we can pass [orgId, 20, 0] sequentially,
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
      description:
        "List all members of your company with their roles. Admin-only tool: members receive a 403 error. Returns each member's user ID and role.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(
          z.object({
            userId: z.string(),
            role: z.string(),
          })
        ),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async () => {
      if (authContext.role !== "admin") {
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

  return server;
}

// ============================================================================
// MCP Handler (module level; factory called per request by createMcpHandler)
// ============================================================================

function buildMcpHandler(
  authContext: MCPAuthContext,
  pool: Pool,
  db: D1Database
): ReturnType<typeof createAgentMcpHandler> {
  let mcpHandler: ReturnType<typeof createAgentMcpHandler>;
  mcpHandler = createAgentMcpHandler(() =>
    createMcpServer(authContext, pool, db)
  );
  return mcpHandler;
}

export { buildMcpHandler, createMcpServer };

// ============================================================================
// Cloudflare Worker fetch handler
// ============================================================================

// Simple HTML pages served by the Worker for the OAuth sign-in flow.
// Design direction: "Warehouse Manifest" — light, paper-based, industrial but
// competent. Single brand color (warehouse blue #1e3a8a) with amber accent.
// No dark mode, no glassmorphism, no ALL-CAPS labels, no gradient decoration.
// Typography carries hierarchy through weight and size alone.
export const SIGN_IN_HTML = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Sign in · Stockroom MCP</title>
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

    <div class="divider"><span>Or continue with</span></div>

    <button type="button" class="social-btn" onclick="alert('Google sign-in coming soon')">
      <span class="badge" style="background:#ea4335"></span>
      <span class="badge" style="background:#4285f4;position:relative;left:-0.18rem;"></span>
      <span class="badge" style="background:#fbbc05;position:relative;left:-0.24rem;"></span>
      <span class="badge" style="background:#4285f4;position:relative;left:-0.36rem;"></span>
      Google
    </button>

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
  </script>
</body></html>`;

export const SIGN_UP_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Sign up · Stockroom MCP</title>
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
        <input id="password" name="password" type="password" required placeholder="••••••••">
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
    <div id="msg">Account created. Redirecting to sign in…</div>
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
  <title>Select Organization · Stockroom MCP</title>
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
            const redirectUrl = oauthQuery
              ? '/api/auth/oauth2/authorize?' + oauthQuery
              : '/';
            window.location.href = redirectUrl;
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

export const CONSENT_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Authorize MCP Client · Stockroom MCP</title>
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

    button[type="submit"] {
      width: 100%;
      padding: 0.625rem 1rem;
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

    .accept-btn {
      width: 100%;
      padding: 0.75rem 1rem;
      margin-top: 0.25rem;
      background: var(--brand);
      color: #fff;
      border: 1px solid var(--brand);
      border-radius: var(--radius);
      font-size: 1rem;
      font-weight: 600;
      cursor: pointer;
      outline: none;
      transition: background 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease, transform 0.1s ease;
      box-shadow: 0 1px 2px 0 rgb(0 0 0 / 0.05);
    }

    .accept-btn:hover {
      background: var(--brand-hover);
      border-color: var(--brand-hover);
      box-shadow: 0 4px 6px -1px rgb(30 58 138 / 0.15);
    }

    .accept-btn:active {
      transform: translateY(0.5px);
      box-shadow: 0 1px 2px 0 rgb(0 0 0 / 0.05);
    }

    .accept-btn:disabled {
      opacity: 0.55;
      cursor: not-allowed;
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

    @media (max-width: 480px) {
      body { padding: 1rem; }
      .card { padding: 1.5rem 1rem; }
    }
  </style>
</head>
<body class="consent-body">
  <div class="card">
    <div class="brand">
      <div class="brand-mark">S</div>
      <span class="brand-name">Stockroom</span>
    </div>
    <h1>Authorize MCP Client</h1>
    <p class="subtitle">Allow this MCP client to access your account?</p>
    <button id="accept" class="accept-btn">Accept</button>
    <div id="err">This sign-in request expired. Please reconnect from your app.</div>
  </div>
  <script>
    const oauthQuery = location.search.slice(1);

    const acceptBtn = document.getElementById('accept');
    const err = document.getElementById('err');

    if (!oauthQuery) {
      err.classList.add('visible');
      acceptBtn.disabled = true;
      acceptBtn.textContent = 'Expired';
    }

    acceptBtn.addEventListener('click', async () => {
      acceptBtn.disabled = true;
      acceptBtn.textContent = 'Authorizing...';

      try {
        const res = await fetch('/api/auth/oauth2/consent', {
          method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accept: true, oauth_query: oauthQuery }),
        });

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          err.textContent = errData.error_description || 'Authorization failed (HTTP ' + res.status + ').';
          err.classList.add('visible');
          acceptBtn.disabled = false;
          acceptBtn.textContent = 'Accept';
          return;
        }

        const data = await res.json();

        if (data.redirect === true && data.url) {
          window.location.href = data.url;
          return;
        }

        const keys = Object.keys(data).map((k) => k + "=" + (typeof data[k] === "string" ? data[k].slice(0, 20) + "…" : data[k])).join(", ");
        err.textContent = 'Authorization succeeded but no redirect URL was returned. Keys: ' + keys;
        err.classList.add('visible');
        acceptBtn.disabled = false;
        acceptBtn.textContent = 'Accept';
        return;
      } catch (e) {
        err.textContent = 'Unexpected error: ' + (e instanceof Error ? e.message : String(e));
        err.classList.add('visible');
        acceptBtn.disabled = false;
        acceptBtn.textContent = 'Accept';
      }
    });
  </script>
</body></html>`;

function serveHtml(html: string): Response {
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "script-src 'unsafe-inline' 'self';",
    },
  });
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
          description:
            "MCP server for Stockroom's sales assistant. Provides read-only sales data tools scoped to your company.",
          endpoints: {
            "/mcp": "POST - MCP protocol endpoint (OAuth 2.1 protected)",
            "/sign-in": "GET - Sign in page",
            "/sign-up": "GET - Sign up page",
            "/select-organization": "GET/POST - Select organization",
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
    if (url.pathname === "/consent") return serveHtml(CONSENT_HTML);

    // --- OAuth resource server metadata discovery ---
    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      return new Response(
        JSON.stringify({
          authorization_server: baseURL,
          resource: baseURL + "/mcp",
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
          issuer: baseURL,
          authorization_endpoint:
            baseURL + "/api/auth/oauth2/authorize",
          token_endpoint:
            baseURL + "/api/auth/oauth2/token",
          registration_endpoint:
            baseURL +
            "/.well-known/oauth-authorization-server/register",
          scopes_supported: ["mcp.read"],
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
    // RFC 7591 Dynamic Client Registration. Stores the client in Better Auth's
    // oauthClient table so the authorization server can validate it during the
    // OAuth flow. Returns 201 Created.
    //
    // NOTE: redirectUris, grantTypes, responseTypes are stored as JSON strings
    // (JSON.stringify) because D1/SQLite has no native array type. The custom
    // OAuthD1Adapter in src/oauth-d1-adapter.ts parses them back into Arrays
    // on read, so Better Auth's .find() calls on redirectUris work correctly.
    if (
      url.pathname ===
        "/.well-known/oauth-authorization-server/register" &&
      request.method === "POST"
    ) {
      try {
        const body = await request.json().catch(() => ({}));
        const {
          redirect_uris,
          scope,
          client_name,
          grant_types,
          response_types,
          token_endpoint_auth_method,
          application_type,
          jwks,
          jwks_uri,
          software_id,
          software_version,
          software_statement,
          contacts,
          tos_uri,
          policy_uri,
          dpop_bound_access_tokens,
        } = body as any;

        const clientId = "mcp-client-" + crypto.randomUUID();
        const clientSecret = crypto.randomUUID();
        const now = new Date().toISOString();
        const resourceId = baseURL + "/mcp";

        // Insert OAuth client into Better Auth's oauthClient table so the
        // authorization server can validate it during the OAuth flow.
        await workerEnv.DB.prepare(
          `INSERT INTO oauthClient (
            id, clientId, clientSecret, redirectUris, scopes, grantTypes,
            responseTypes, tokenEndpointAuthMethod, applicationType,
            jwks, jwksUri, softwareId, softwareVersion, softwareStatement,
            contacts, tos, policy, createdAt, updatedAt
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          crypto.randomUUID(),
          clientId,
          clientSecret,
          JSON.stringify(redirect_uris || []),
          JSON.stringify(
            typeof scope === "string"
              ? scope.split(/\s+/).filter(Boolean)
              : Array.isArray(scope)
                ? scope
                : ["mcp.read"]
          ),
          JSON.stringify(grant_types || ["authorization_code", "refresh_token"]),
          JSON.stringify(response_types || ["code"]),
          token_endpoint_auth_method || "none",
          application_type || "web",
          jwks ? JSON.stringify(jwks) : null,
          jwks_uri || null,
          software_id || null,
          software_version || null,
          software_statement || null,
          contacts ? JSON.stringify(contacts) : null,
          tos_uri || null,
          policy_uri || null,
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

        // Link the client to the MCP resource.
        await workerEnv.DB.prepare(
          `INSERT INTO oauthClientResource (
            id, clientId, resourceId, createdAt
          ) VALUES (?, ?, ?, ?)`
        ).bind(crypto.randomUUID(), clientId, resourceId, now).run();

        return new Response(
          JSON.stringify({
            client_id: clientId,
            client_secret: clientSecret,
            client_id_issued_at: Math.floor(Date.now() / 1000),
            client_secret_expires_at: 0,
            registration_access_token: crypto.randomUUID(),
            registration_client_uri:
              baseURL +
              "/.well-known/oauth-authorization-server/register/" +
              clientId,
          }),
          {
            status: 201,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          },
        );
      } catch {
        return new Response(
          JSON.stringify({ error: "invalid_request" }),
          {
            status: 400,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          },
        );
      }
    }

    // --- POST /select-organization: server-side org membership validation (D1) ---
    if (url.pathname === "/select-organization" && request.method === "POST") {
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

    // --- /mcp: protected by OAuth (requireMcpAuth) ---
    if (url.pathname === "/mcp") {
      const auth = await createAuth(workerEnv, baseURL);

      // Hyperdrive supplies a pooled connection string for the production Neon
      // branch. Locally, cf dev swaps in the direct step-06-dev connection
      // string from the git-ignored .env file.
      const pool = getPool(workerEnv.HYPERDRIVE.connectionString);

      // Ensure the MCP resource exists in oauthResource table so clients
      // registered via DCR can be linked to it and obtain access tokens for
      // the MCP resource. Better Auth's oauthProvider handles DCR natively
      // (we removed the custom endpoint above), but the resource row must
      // exist in the database for client-resource linking to work.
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
          const result = await resolveAuthContext(claims, workerEnv.DB);

          if (!result.ok) {
            const isJson = result.body.startsWith("{");
            return new Response(result.body, {
              status: result.status,
              headers: isJson
                ? { "Content-Type": "application/json" }
                : { "Content-Type": "text/plain" },
            });
          }

          const mcpHandler = buildMcpHandler(
            result.context,
            pool,
            workerEnv.DB
          );
          return mcpHandler(req, workerEnv, ctx);
        },
        {
          resource: baseURL + "/mcp",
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
} satisfies ExportedHandler<Env>;