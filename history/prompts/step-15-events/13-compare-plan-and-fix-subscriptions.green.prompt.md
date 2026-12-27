ID: 13
TITLE: Compare plan and fix subscription architecture
STAGE: green
DATE_ISO: 2026-12-27
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-15-events
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Before I test, compare your code with the approved plan and list every difference. 1. Why are subscriptions in a CompanyState DO instead of UserState plus a Neon index? 2. Are webhooks signed and verified, redirects blocked, and each recipient's membership checked at delivery? 3. Is step 5 (event to report task or widget, with an example flow) done? Fix what's missing, show me the diff and test results, redeploy after my approval, and record the choices in NOTES.md.
LABELS: ["step-15", "events", "plan-review", "subscriptions", "webhooks"]
LINKS:
  SPEC: https://modelcontextprotocol.io/extensions/events/overview
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-15-events/migrations/0017_event_subscriber_index.sql
  - step-15-events/src/user-state.ts
  - step-15-events/src/event-outbox.ts
  - step-15-events/src/index.ts
  - step-15-events/NOTES.md
  - history/prompts/step-15-events/13-compare-plan-and-fix-subscriptions.green.prompt.md
TESTS_YAML:
  - npx vitest run tests/events.test.ts tests/event-outbox.test.ts tests/event-outbox-db.test.ts tests/create-order.test.ts (30 passed)
  - npm run typecheck (fails only on pre-existing TS2769 at src/index.ts:2021)
PROMPT_TEXT:
Before I test, compare your code with the approved plan and list every difference.
1. Why are subscriptions in a CompanyState DO instead of UserState plus a Neon index?
2. Are webhooks signed and verified, redirects blocked, and each recipient's membership checked at delivery?
3. Is step 5 (event to report task or widget, with an example flow) done?
Fix what's missing, show me the diff and test results, redeploy after my approval, and record the choices in NOTES.md.
RESPONSE_TEXT:
Compared implementation to approved plan and listed differences. Fixed subscription architecture to match plan: per-user UserState DO is source of truth for subscriptions; added Neon event_subscriber_index (migration 0017, RLS-forced) for company fan-out; consumer re-checks DO and D1 membership before delivery. Switched publish to enqueue one delivery message per webhook subscription. Confirmed webhooks use HMAC-SHA256 Standard-Webhooks-style headers when secret configured, redirect:error, server-side URL validation, and membership re-check at delivery. Step 5 example flow exists in NOTES.md. Reported remaining gaps (cron sweep not implemented, no full MCP Events protocol handlers, no webhook receiver verification in server). Did not redeploy (awaiting approval).
