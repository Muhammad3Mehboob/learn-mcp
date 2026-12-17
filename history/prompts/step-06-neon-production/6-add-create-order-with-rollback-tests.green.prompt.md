ID: 6
TITLE: add create_order write tool with rollback tests
STAGE: green
DATE_ISO: 2026-12-16
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-06-neon-production
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: stage 4 implementation
LABELS: ["step-06", "create_order", "transactions", "strict-validation", "rls", "vitest"]
LINKS:
  SPEC: Approved Stage 4 plan for step-06-neon-production
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-06-neon-production/src/sales.ts
  - step-06-neon-production/src/index.ts
  - step-06-neon-production/tests/create-order.test.ts
  - step-06-neon-production/tests/stateless.test.ts
TESTS_YAML:
  - npm run typecheck: passed
  - npm test (Vitest Workers plugin) on step-06-test: 5 test files, 74 tests passed
PROMPT_TEXT:
Do Stage 4 only: add create_order as in the approved plan (strict validation, one transaction through forTenant, price copied from the product on the server, correct annotations, clear errors). Add tests, including that a failed item rolls back the whole order. Run tests on step-06-test only. Don't touch step-06 and don't deploy. Stop after this stage.
RESPONSE_TEXT:
Added strict Zod create_order input accepting only customer_id and items with product_id and quantity, rejecting client prices, totals, org/order IDs and duplicates. Implemented createOrder inside the forTenant transaction: validates customer and products for the signed-in org with identical not-found errors, copies current products.price_cents into order_items.unit_price_cents, inserts one pending order and all lines, and returns structured totals. Registered create_order with write annotations (readOnly false, destructive false, idempotent false, openWorld false) and clear recoverable handler errors. Added integration tests for server-side prices, price snapshots, strict validation, missing/foreign customer and product errors, cross-tenant isolation, and a fault-injected item insert proving the order header and first line roll back via real transaction rollback. Added mock tool tests for transaction ordering, parameter binding, server price persistence, rollback on validation failure and strict rejection. Typecheck and all 74 tests pass on step-06-test only; production step-06 and deployment were untouched.
