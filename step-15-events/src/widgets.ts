import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
} from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import ordersTableHtml from "../widgets-dist/widgets/orders-table.html?raw";
import salesChartHtml from "../widgets-dist/widgets/sales-chart.html?raw";
import orderFormHtml from "../widgets-dist/widgets/order-form.html?raw";
import taskStatusHtml from "../widgets-dist/widgets/task-status.html?raw";

// The built widget bundles are single self-contained HTML files (see
// scripts/build-widgets.mjs). They are imported as raw text so the Worker
// ships them in its own bundle and serves each one as a ui:// resource.
export const WIDGET_URIS = {
  ordersTable: "ui://widgets/orders-table.html",
  salesChart: "ui://widgets/sales-chart.html",
  orderForm: "ui://widgets/order-form.html",
  taskStatus: "ui://widgets/task-status.html",
} as const;

export function registerWidgetResources(server: McpServer): void {
  registerAppResource(
    server,
    "OrdersTable",
    WIDGET_URIS.ordersTable,
    {
      description:
        "Interactive table of list_orders results: one row per order with order ID, date, " +
        "status, customer, city, item count and total in USD, plus notes for more pages and " +
        "rows left out. Read-only.",
    },
    async () => ({
      contents: [
        {
          uri: WIDGET_URIS.ordersTable,
          mimeType: RESOURCE_MIME_TYPE,
          text: ordersTableHtml,
        },
      ],
    })
  );

  registerAppResource(
    server,
    "SalesChart",
    WIDGET_URIS.salesChart,
    {
      description:
        "Interactive bar chart of get_sales_summary results: one labelled bar per month, " +
        "product or customer with its total in USD and the order or unit count behind it, " +
        "plus a note when groups were left out. Read-only.",
    },
    async () => ({
      contents: [
        {
          uri: WIDGET_URIS.salesChart,
          mimeType: RESOURCE_MIME_TYPE,
          text: salesChartHtml,
        },
      ],
    })
  );

  registerAppResource(
    server,
    "OrderForm",
    WIDGET_URIS.orderForm,
    {
      description:
        "Interactive order-entry form opened by open_order_form. The user fills in the " +
        "customer ID, product IDs and quantities (up to 50 lines) and submits; the form calls " +
        "create_order through the host and shows the created order or the error to fix.",
    },
    async () => ({
      contents: [
        {
          uri: WIDGET_URIS.orderForm,
          mimeType: RESOURCE_MIME_TYPE,
          text: orderFormHtml,
        },
      ],
    })
  );

  registerAppResource(
    server,
    "TaskStatus",
    WIDGET_URIS.taskStatus,
    {
      description:
        "Sales report task status, opened by generate_sales_report. Shows the task " +
        "progress (status and current step), the input request that confirms a " +
        "range wider than 12 months, and, when the report finishes, the report " +
        "result (summary, refusal or failure).",
    },
    async () => ({
      contents: [
        {
          uri: WIDGET_URIS.taskStatus,
          mimeType: RESOURCE_MIME_TYPE,
          text: taskStatusHtml,
        },
      ],
    })
  );
}
