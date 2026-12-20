ID: 3
TITLE: add SalesChart and OrderForm widgets
STAGE: green
DATE_ISO: 2026-12-20
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-09-generative-ui-mcp-apps
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Add a SalesChart widget for get_sales_summary and an OrderForm widget that calls create_order from inside the widget. Show how the widget calls the tool back through the host.
LABELS: ["step-09", "mcp-apps", "sales-chart", "order-form", "create-order", "callServerTool"]
LINKS:
  SPEC: .claude/skills/build-mcp-app/ (SKILL.md, references/payload-budgeting.md, references/iframe-sandbox.md)
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-09-generative-ui-mcp-apps/src/sales.ts (fitSalesSummaryPayload and optional truncated on GetSalesSummaryOutput; shared keepRowsUnderCap)
  - step-09-generative-ui-mcp-apps/src/index.ts (get_sales_summary applies cap and text truncation note; description updated)
  - step-09-generative-ui-mcp-apps/widgets/src/host.ts (shared applyHostContext for theme, host CSS variables, fonts and safe-area insets)
  - step-09-generative-ui-mcp-apps/widgets/src/format.ts (shared USD formatting, pluralize, month labels)
  - step-09-generative-ui-mcp-apps/widgets/src/result.ts (shared safe result helpers: isRecord, firstText, parseJsonRecord, asFiniteNumber)
  - step-09-generative-ui-mcp-apps/widgets/src/base.css (shared theme tokens/fallbacks, reset, status badges, buttons, inputs)
  - step-09-generative-ui-mcp-apps/widgets/src/orders-data.ts and orders-table.tsx/css (refactored to shared helpers/CSS)
  - step-09-generative-ui-mcp-apps/widgets/src/sales-data.ts (normalizes month/product/customer summary rows, safe parsing)
  - step-09-generative-ui-mcp-apps/widgets/src/sales-chart.tsx/css and widgets/sales-chart.html (accessible labelled bar chart for get_sales_summary)
  - step-09-generative-ui-mcp-apps/widgets/src/order-form-data.ts (prefill parsing, client validation matching server limits, create_order response parsing)
  - step-09-generative-ui-mcp-apps/widgets/src/order-form.tsx/css and widgets/order-form.html (form calling create_order via app.callServerTool through the host, success summary and retry/error states)
  - step-09-generative-ui-mcp-apps/tests/widgets.test.ts (added payload cap, SalesChart parsing, OrderForm validation/callback tests and per-widget resource checks)
TESTS_YAML:
  - npm run build:widgets (passed; orders-table 480.02 kB, sales-chart 479.68 kB, order-form 486.66 kB; all self-contained, no external src/href)
  - npm run typecheck (passed; Worker and widgets)
  - npx cf build (passed)
  - npx vitest run --config <temp config without Neon globalSetup> tests/widgets.test.ts (21 passed)
  - full npm test still blocked on real step-09-test Neon connection strings in .dev.vars.test
PROMPT_TEXT:
Add a SalesChart widget for get_sales_summary and an OrderForm widget that calls create_order from inside the widget. Show how the widget calls the tool back through the host.
RESPONSE_TEXT:
Built SalesChart and OrderForm widgets plus a 130k-character server payload cap for get_sales_summary rows with truncation count and text note. SalesChart renders month/product/customer summaries as labelled accessible bars with host theming, light/dark fallbacks, safe-area padding and friendly malformed/error handling. OrderForm parses open_order_form prefill, validates inputs to match create_order limits, and on submit calls app.callServerTool({ name: "create_order", arguments }) so the host forwards tools/call through the signed-in connection; it shows pending state, server validation errors, or the created order summary from structuredContent, and notes the server still enforces tenancy and role on every call. Shared widget helpers cover host theming, formatting, safe parsing and base CSS. Typecheck, widget/Worker builds and 21 widget tests pass; nothing committed or pushed.
