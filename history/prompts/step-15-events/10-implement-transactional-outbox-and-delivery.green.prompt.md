ID: 10
TITLE: Implement transactional outbox and event delivery
STAGE: green
DATE_ISO: 2026-12-26
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-15-events
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Emit order.created whenever create_order succeeds, and sales.threshold_reached when monthly sales cross a configurable threshold. Write each event to an outbox table in the same transaction as the change that caused it (the transactional outbox pattern), then publish from the outbox through a queue like the one from step 12, so a slow client never blocks a tool call, a failed send after the commit never loses an event, and a rolled-back order never sends one. Decide where subscriptions and threshold state live, and explain the trade-off in NOTES.md: per user in their UserState Durable Object from step 11 (simple, but a company-wide event such as sales.threshold_reached must then find every subscribed user), or one Durable Object per company named from the company ID (one place to fan out, but it holds every member's subscriptions). Carry the step 7 tenant envelope on every event, and deliver it only to subscribers in the same company. If you deliver by webhook, check each URL yourself (https only, a host that isn't a private or local address, and no redirects followed) rather than relying on the platform to block internal addresses.
LABELS: ["step-15", "events", "outbox", "queue", "webhook", "tenant-isolation"]
LINKS:
  SPEC: https://modelcontextprotocol.io/extensions/events/overview
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-15-events/migrations/0016_events.sql
  - step-15-events/src/event-outbox.ts
  - step-15-events/src/company-state.ts
  - step-15-events/src/events.ts
  - step-15-events/src/index.ts
  - step-15-events/src/env.d.ts
  - step-15-events/cloudflare.config.ts
  - step-15-events/tests/event-outbox.test.ts
  - step-15-events/tests/event-outbox-db.test.ts
  - step-15-events/NOTES.md
  - history/prompts/step-15-events/10-implement-transactional-outbox-and-delivery.green.prompt.md
TESTS_YAML:
  - npx vitest run tests/events.test.ts tests/event-outbox.test.ts tests/event-outbox-db.test.ts (21 passed)
  - npx vitest run tests/events.test.ts tests/event-outbox.test.ts tests/event-outbox-db.test.ts tests/create-order.test.ts (28 passed)
  - npm run typecheck (fails only on pre-existing TS2769 at src/index.ts:2019)
  - npx tsc -p tsconfig.widgets.json (passes)
PROMPT_TEXT:
Emit order.created whenever create_order succeeds, and sales.threshold_reached when monthly sales cross a configurable threshold. Write each event to an outbox table in the same transaction as the change that caused it (the transactional outbox pattern), then publish from the outbox through a queue like the one from step 12, so a slow client never blocks a tool call, a failed send after the commit never loses an event, and a rolled-back order never sends one. Decide where subscriptions and threshold state live, and explain the trade-off in NOTES.md: per user in their UserState Durable Object from step 11 (simple, but a company-wide event such as sales.threshold_reached must then find every subscribed user), or one Durable Object per company named from the company ID (one place to fan out, but it holds every member's subscriptions). Carry the step 7 tenant envelope on every event, and deliver it only to subscribers in the same company. If you deliver by webhook, check each URL yourself (https only, a host that isn't a private or local address, and no redirects followed) rather than relying on the platform to block internal addresses.
RESPONSE_TEXT:
Added migration 0016_events.sql (event_outbox, company_event_counters, company_event_thresholds, event_deliveries) with forced RLS and connector SELECT/INSERT/UPDATE only. Implemented transactional outbox emission in src/event-outbox.ts: order.created emitted in the same tx as create_order/submit_draft with deterministic event IDs and ON CONFLICT DO NOTHING; sales.threshold_reached emitted once per company/month when month-to-date sales cross company_settings.sales_threshold_cents using a per-company counter row lock and company_event_thresholds uniqueness. Outbox rows carry the step 7 tenant envelope and are published after commit via a new EVENTS queue; publish failures are logged and do not lose committed outbox rows. Added CompanyState DO (org:<orgId>) for subscriptions (one place to fan out company-wide events) and explained the hybrid trade-off in NOTES.md (threshold state in Neon for atomicity, subscriptions in company DO). Queue consumer re-checks tenant/membership, delivers only to same-company subscribers, validates webhook URLs (https, no userinfo/local/private/link-local/metadata IPs, DoH private-address check, redirect:error, timeout) before POST. Wired config/env/index queue routing and DO exports. Targeted tests pass; typecheck shows only pre-existing TS2769 at src/index.ts:2019.
