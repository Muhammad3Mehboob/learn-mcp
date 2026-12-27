ID: 8
TITLE: Revise events plan and define event schemas
STAGE: green
DATE_ISO: 2026-12-26
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-15-events
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Approved with two fixes: (1) Lock the company counter with an upsert (INSERT ... ON CONFLICT DO UPDATE ... RETURNING), so a company's first order is locked too. (2) Correct the redirect note: redirect "error" is supported from compatibility date 2026-12-22, but the default is still "follow", so set it explicitly. Update the plan, then do step 3 only: define order.created and sales.threshold_reached with small payloads, documented in code. Stop for my review.
LABELS: ["step-15", "events", "mcp-events", "planning", "schemas", "zod"]
LINKS:
  SPEC: https://modelcontextprotocol.io/extensions/events/overview ; https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-15-events/src/events.ts
  - step-15-events/tests/events.test.ts
  - history/prompts/step-15-events/8-revise-events-plan-and-define-events.green.prompt.md
TESTS_YAML:
  - npx tsc --noEmit (only pre-existing TS2769 at src/index.ts:1968)
  - npx vitest run tests/events.test.ts (9 passed)
PROMPT_TEXT:
Approved with two fixes:
1. Lock the company counter with an upsert (INSERT ... ON CONFLICT DO UPDATE ... RETURNING), so a company's first order is locked too.
2. Correct the redirect note: redirect "error" is supported from compatibility date 2026-12-22, but the default is still "follow", so set it explicitly.
Update the plan, then do step 3 only: define order.created and sales.threshold_reached with small payloads, documented in code. Stop for my review.
RESPONSE_TEXT:
Updated the plan with the company counter upsert lock and the corrected Workers redirect note. Defined order.created and sales.threshold_reached in src/events.ts with strict Zod payload and subscription-argument schemas, deterministic event ID helpers, and events/list descriptors (poll and webhook only). Added tests/events.test.ts covering payload minimality, validation, event IDs and descriptors. Typecheck shows only the pre-existing TS2769; 9 event tests pass. Stopped for review.
