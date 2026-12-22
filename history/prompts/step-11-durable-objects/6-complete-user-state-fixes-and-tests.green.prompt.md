ID: 6
TITLE: align UserState fixes, add tests, show diff
STAGE: green
DATE_ISO: 2026-12-22
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-11-durable-objects
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Finish step 11's UserState draft-order work with fixes 1-3, add tests for fixes 1 and 2, and show the diff without running migrations, deploying or committing.
LABELS: ["step-11", "durable-objects", "user-state", "tests"]
LINKS:
  SPEC: step-11-durable-objects/README.md "Build it with Claude Code"
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-11-durable-objects/migrations/0012_order_draft_idempotency.sql
  - step-11-durable-objects/cloudflare.config.ts
  - step-11-durable-objects/src/sales.ts
  - step-11-durable-objects/src/user-state.ts
  - step-11-durable-objects/src/index.ts
  - step-11-durable-objects/tests/helpers/memory-user-state.ts
  - step-11-durable-objects/tests/user-state.test.ts
  - step-11-durable-objects/tests/create-order.test.ts
  - step-11-durable-objects/tests/stateless.test.ts
  - step-11-durable-objects/tests/tenancy/fixtures.ts
TESTS_YAML:
  - npx vitest run tests/user-state.test.ts tests/tenant.test.ts --config .vitest-nomigrate.config.ts (23 passed)
  - npx vitest run tests/stateless.test.ts tests/settings.test.ts tests/skills.test.ts tests/organization.test.ts tests/safety.test.ts tests/tenant-context.test.ts tests/widgets.test.ts tests/tenancy/cross-tenant-boundaries.test.ts --config .vitest-nomigrate.config.ts (146 passed)
  - npm run typecheck (passed)
PROMPT_TEXT:
Finish step 11's per-user state work aligned with fixes 1-3, add tests for fixes 1 and 2, then show the diff without running migrations, deploying or committing.
1. Failed createOrder may have committed: before releasing a claim, call findOrderByDraftId; if an order exists record it as submitted; if the lookup itself fails leave the draft "submitting" for stale recovery. A unique violation on draft_id returns the existing order.
2. Deleting the draft after success makes retry return "No draft": keep the last submitted draft_id and order_id so a retry returns that order until a new draft starts.
3. State the exact stale-claim timeout.
Write tools share 20 calls per user per minute; read tools including view_draft are not rate-limited. Stop before running migrations, deploying or committing.
RESPONSE_TEXT:
Aligned step 11's UserState draft tools and sales helpers with fixes 1-3: orders.draft_id with unique partial index, createOrder DraftOrderExistsError on unique violation, findOrderByDraftId recovery on create failure, persisted last-submission so retries after success return the same order until a new draft starts, exact 120,000 ms stale-claim timeout (2 minutes), in-memory UserStateCore fake and tests for fixes 1 and 2, stale boundary, concurrency, alarm and rate limit. Typecheck and 169 non-database tests passed; no migrations run, no deploy, no commit. Diff saved against step-10 baseline because step-11 is untracked.
