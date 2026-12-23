ID: 1
TITLE: plan bulk order import with Cloudflare Queues
STAGE: plan
DATE_ISO: 2026-12-22
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-12-queues
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Read the Cloudflare Queues docs (https://developers.cloudflare.com/queues/) and explain producers, consumers, batching, at-least-once delivery, retries and dead-letter queues in plain words. Then plan a bulk order import for this MCP server: the tools, the queue and its dead-letter queue, the message shape, and how the consumer stays idempotent.
LABELS: ["step-12", "queues", "planning", "bulk-import", "idempotency"]
LINKS:
  SPEC: step-12-queues/README.md "Build it with Claude Code" instruction 2
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - none (plan only, no code changed)
TESTS_YAML:
  - none (plan only)
PROMPT_TEXT:
Read the Cloudflare Queues docs (https://developers.cloudflare.com/queues/) and explain producers, consumers, batching, at-least-once delivery, retries and dead-letter queues in plain words. Then plan a bulk order import for this MCP server: the tools, the queue and its dead-letter queue, the message shape, and how the consumer stays idempotent.
RESPONSE_TEXT:
Read the Cloudflare Queues docs (overview, how-queues-works, delivery-guarantees, batching-retries, dead-letter-queues) and the @cloudflare/config queue typings, grounded the plan in the existing step-12 code (TenantEnvelope, resolveTenantContext, createTenantDbClient/forTenant, create_order, migration 0011 RLS template), then explained producers, consumers, batching, at-least-once delivery, retries and DLQs in plain words and delivered a plan for bulk_import_orders and get_import_status, the two step-named queues with DLQ, the enveloped message shape, and an idempotent consumer keyed by import ID and row number with deterministic order IDs and a partial unique index. No code changed, nothing deployed or committed.
