# Plan: add MCP Apps widgets to the step-09 server

Base on the previous plan (widget set: OrdersTable for `list_orders`, SalesChart for `get_sales_summary`, OrderForm for order entry) plus these updates.

## 1. Widget set and mapping (unchanged)

- **OrdersTable** → tool `list_orders` (display widget: orders table).
- **SalesChart** → tool `get_sales_summary` (display widget: chart).
- **OrderForm** → new tool `open_order_form` (opens the form) + internal `create_order` (submit path).

## 2. Tenant isolation

- Every widget shows only the signed-in company's data: each widget receives only the tool's result, which is already scoped to the caller's company (the tenant module resolves `orgId` from the verified token; RLS enforces it). Widgets must not accept any company/user ID as input.
- Every tool a widget calls (for example `create_order` from the OrderForm) runs under the caller's tenant context (the widget's `callServerTool` goes through the host's tool-call path with the authenticated conversation context) and re-checks membership/role before any write. This check applies to `create_order` on every call, whoever sends it — the model cannot call it (it is not exposed to the model), but the server still re-checks the caller's company and role before creating an order.

## 3. OrderForm design

- Add a model-facing tool, `open_order_form`: it returns the form's input arguments (empty defaults) as JSON and declares the OrderForm UI resource via `_meta.ui.resourceUri`. It creates nothing.
- `create_order` is not exposed to the model (removed from the model's tool list). It remains a server-side tool used only by the OrderForm widget via `app.callServerTool`. So an order is created only when the user submits the form.
- `open_order_form`'s args come from the model's tool call: validate them with the tool's Zod input schema (as for every tool input). They may prefill the form, but treat them as untrusted when prefilling: only values that pass validation may prefill, and the form's submission (the user's input) is what creates the order.

## 4. Bundling (chosen: Vite bundle + vite-plugin-singlefile)

- Add `vite-plugin-singlefile` (devDependency) to the widget build.
- One Vite build per widget (three separate entry points), HTML mode (rollup input = a `.html` file).
- vite-plugin-singlefile's recommended config inlines every asset (JS, CSS) into the single HTML file: it sets `assetsInlineLimit` to a predicate returning true for all assets, `cssCodeSplit: false`, `base: "./"`, and `assetsDir: ""`. (Note: `build.assetsInlineLimit: Infinity` alone does not inline JS into the HTML; JS chunks would still be emitted as separate files.)
- Import the App class from `@modelcontextprotocol/ext-apps/app-with-deps` (self-contained ESM variant) in each widget's script, so the ext-apps runtime is part of the JS bundle.
- Each widget's HTML file is registered as a `ui://` resource (mimeType `RESOURCE_MIME_TYPE`) and linked from the tool's `_meta.ui.resourceUri`.
- Check: the built HTML must contain no external `<script src>` (or any reference to another file); all scripts must be inlined.

## 5. Widget content rules

- Render untrusted text as text: no `innerHTML`; use `textContent`/safe templating for all dynamic data.
- A text answer behind every widget: each widget-enabled tool's result must also include a short text/JSON summary, so hosts without the apps surface still show a text answer.

## 6. Widget routing: example prompts

Each tool description names what it does, what it returns and which sibling tool to use instead (and the resource descriptions say what each widget shows). Prompts that should pick each widget:

- **OrdersTable** (`list_orders`): "Show me our 10 most recent orders." / "List the orders from the last 14 days." / "Show orders that include product <product ID from find_products>."
- **SalesChart** (`get_sales_summary`): "How did our sales trend over the last 12 months?" / "What have we been selling the most?" / "Who are our top customers by spend?"
- **OrderForm** (`open_order_form` then `create_order`): "I need to enter a new order." / "Open the order form for customer <customer ID>." / "Start a new order with product <product ID> on the first line."
- **No widget** (should not be routed to a widget tool): "What's the status of order <order ID> and its line items?" (`answer_business_question` with `order_detail`).
