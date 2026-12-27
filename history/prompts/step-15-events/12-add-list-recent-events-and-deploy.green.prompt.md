ID: 12
TITLE: Add list_recent_events and deploy step 15
STAGE: green
DATE_ISO: 2026-12-26
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-15-events
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Add list_recent_events as the fallback, and tests that one company never receives another company's events and that a duplicate delivery is ignored. Then deploy and give me a way to trigger each event and confirm it arrived.
LABELS: ["step-15", "events", "fallback", "tests", "deploy"]
LINKS:
  SPEC: https://modelcontextprotocol.io/extensions/events/overview
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-15-events/src/event-outbox.ts
  - step-15-events/src/index.ts
  - step-15-events/tests/event-outbox-db.test.ts
  - step-15-events/NOTES.md
  - history/prompts/step-15-events/12-add-list-recent-events-and-deploy.green.prompt.md
TESTS_YAML:
  - npx vitest run tests/event-outbox-db.test.ts tests/event-outbox.test.ts tests/events.test.ts (23 passed)
  - npm run typecheck (fails only on pre-existing TS2769 at src/index.ts:2019)
PROMPT_TEXT:
Add list_recent_events as the fallback, and tests that one company never receives another company's events and that a duplicate delivery is ignored. Then deploy and give me a way to trigger each event and confirm it arrived.
RESPONSE_TEXT:
Added listRecentEvents helper and list_recent_events read-only MCP tool (tenant-scoped, newest-first). Added subscribe_company_event admin tool to register poll/webhook subscriptions in CompanyState DO (webhook URL validated server-side). Added DB tests proving duplicate order.created emission is ignored (same deterministic event_id) and one company cannot list another company's events. Applied migration 0016 to tenant DBs via migrate:tenants, created EVENTS/EVENTS DLQ queues, deployed learn-mcp-step-15 (version adef09ec-53b9-443c-bbd6-5b615df94237). Provided trigger/confirmation steps using list_recent_events and optional webhook.site subscription.
