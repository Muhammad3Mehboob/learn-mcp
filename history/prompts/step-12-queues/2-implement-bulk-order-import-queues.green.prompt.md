ID: 2
TITLE: implement bulk order import with Cloudflare Queues
STAGE: green
DATE_ISO: 2026-12-22
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-12-queues
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Implement the approved step-12 plan: queue triggers and ORDER_IMPORTS binding in cloudflare.config.ts, migration 0013 for imports/import_batches/import_rows, src/imports.ts (CSV parsing with per-row isolation, producer, main and DLQ consumers with authority re-check, get_import_status), the bulk_import_orders and get_import_status tools and the queue() handler in src/index.ts, background authority re-check in src/tenant.ts, tests/imports.test.ts and the NOTES.md file-uploads note.
LABELS: ["step-12", "queues", "bulk-import", "implementation", "idempotency"]
LINKS:
  SPEC: step-12-queues/README.md "Build it with Claude Code" instructions 4-6
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-12-queues/cloudflare.config.ts
  - step-12-queues/migrations/0013_order_imports.sql
  - step-12-queues/src/imports.ts
  - step-12-queues/src/tenant.ts
  - step-12-queues/src/index.ts
  - step-12-queues/src/env.d.ts
  - step-12-queues/tests/imports.test.ts
  - step-12-queues/tests/globalSetup.ts
  - step-12-queues/NOTES.md
TESTS_YAML:
  - npx tsc --noEmit (passes), npm run typecheck (passes, includes cf workers types and widgets typecheck)
  - parseImportCsv spot check via tsx (valid rows, wrong column count, blank line, wrong header, >2000 rows, >256 KB)
  - npm test not run: needs TEST_DATABASE_URL/TEST_CONNECTOR_DATABASE_URL on the step-12-test branch
PROMPT_TEXT:
Implement the approved step-12 plan: queue triggers and ORDER_IMPORTS binding in cloudflare.config.ts, migration 0013 for imports/import_batches/import_rows, src/imports.ts (CSV parsing with per-row isolation, producer, main and DLQ consumers with authority re-check, get_import_status), the bulk_import_orders and get_import_status tools and the queue() handler in src/index.ts, background authority re-check in src/tenant.ts, tests/imports.test.ts and the NOTES.md file-uploads note.
RESPONSE_TEXT:
Added queue triggers (order-imports with DLQ, batch size 10, timeout 5s, maxRetries 3, retryDelay 30; DLQ with maxRetries 5, retryDelay 60) and the ORDER_IMPORTS producer binding; created migration 0013 (imports, import_batches, import_rows with forced RLS, orders.import_id/import_row plus partial unique index, connector grants); wrote src/imports.ts with CSV limits (2,000 rows/256 KB), exact header check, per-row parseError isolation, a producer that records imports/batches/rows in one transaction before sendBatch, a per-message consumer that re-checks authority from D1, validates each row independently, inserts orders with deterministic IDs order-imp-<importId>-<rowNumber> and order_items only for newly inserted orders, settles malformed-message rows as failed, a DLQ consumer that fails still-pending rows, and get_import_status; wired bulk_import_orders (admin only, write rate limit, annotations) and get_import_status tools and the queue() handler in src/index.ts; added resolveBackgroundTenant and loadTenantRouting to src/tenant.ts; added tests/imports.test.ts (parseImportCsv limits, member refusal, happy path, one bad row, redelivery idempotency, malformed message, failed send, user removal between batches, cross-company message) and a NOTES.md file-uploads note.
