ID: 7
TITLE: Explain MCP Events extension and plan step 15 events
STAGE: explainer
DATE_ISO: 2026-12-26
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-15-events
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Read the MCP Events extension docs linked in this step and explain how clients subscribe and how servers emit events (poll, push and webhook). Then plan event support for this server: the event names and payloads, where subscriptions live, how events are delivered through a queue, how duplicates are avoided, and a list_recent_events fallback tool for clients that don't support Events.
LABELS: ["step-15", "events", "mcp-events", "planning", "explainer", "outbox", "queues"]
LINKS:
  SPEC: https://modelcontextprotocol.io/extensions/events/overview ; https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - history/prompts/step-15-events/7-explain-events-extension-and-plan.explainer.prompt.md
TESTS_YAML:
  - Read step-15-events/README.md Learn first and Events docs links
  - Fetched MCP Events overview, client support matrix, and ext-events beta specification
  - Inspected current server code: src/index.ts, src/sales.ts, src/user-state.ts, src/tenant.ts, src/imports.ts, src/settings.ts, src/tasks.ts, migrations/0014_sales_reports.sql
  - Confirmed @modelcontextprotocol/server 2.4.0 has no built-in Events extension handlers
PROMPT_TEXT:
Read the MCP Events extension docs linked in this step and explain how clients subscribe and how servers emit events (poll, push and webhook). Then plan event support for this server: the event names and payloads, where subscriptions live, how events are delivered through a queue, how duplicates are avoided, and a list_recent_events fallback tool for clients that don't support Events.
RESPONSE_TEXT:
Explained MCP Events capability negotiation, events/list discovery, events/poll, events/stream push, events/subscribe webhook with Standard Webhooks signing and TTL refresh, cursors and eventId deduplication, and current client support. Planned Stockroom events order.created and sales.threshold_reached with minimal payloads, per-user UserState Durable Object subscriptions and threshold state, transactional outbox in Neon with a new events queue and DLQ, idempotent queue consumer with tenant re-checks, deterministic event IDs and per-subscription dedup, and a tenant-scoped read-only list_recent_events fallback tool. No code changed.
