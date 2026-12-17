ID: 5
TITLE: add list_orders and get_sales_summary with tests
STAGE: green
DATE_ISO: 2026-12-16
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-06-neon-production
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: stage 3 implementation
LABELS: ["step-06", "list_orders", "get_sales_summary", "cursor-pagination", "rls", "vitest"]
LINKS:
  SPEC: Approved Stage 3 plan for step-06-neon-production
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-06-neon-production/src/sales.ts
  - step-06-neon-production/src/index.ts
  - step-06-neon-production/tests/production-tools.test.ts
  - step-06-neon-production/tests/stateless.test.ts
TESTS_YAML:
  - npm run typecheck: passed
  - npm test (Vitest Workers plugin) on step-06-test: 4 test files, 65 tests passed
PROMPT_TEXT:
Do Stage 3 only: add list_orders (filters and cursor pagination) and get_sales_summary (by month, product or customer), both through forTenant, with tests. Run tests on step-06-test only. Don't touch step-06 and don't deploy. Stop after this stage.
RESPONSE_TEXT:
Added list_orders with date range, customer_id and product_id filters plus keyset cursor pagination over (order_date, order_id), returning small pages and nextCursor. Added get_sales_summary reusing the answer_business_question SQL for month, product and customer totals with a limit. Registered both MCP tools behind tenantDb.forTenant({ orgId }, ...) with Zod schemas and annotations. Added connector-role integration tests for filters, pagination, invalid input, totals and cross-tenant isolation, plus mock tool tests verifying tenant transaction ordering, parameter binding and numeric normalization. Typecheck and all 65 tests pass against step-06-test only; production step-06 and deployment were untouched.
