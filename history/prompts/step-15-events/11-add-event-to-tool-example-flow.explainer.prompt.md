ID: 11
TITLE: Add event-to-tool example flow
STAGE: explainer
DATE_ISO: 2026-12-26
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-15-events
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Show how an event can lead the model to start a report task or show a widget, and add an example flow.
LABELS: ["step-15", "events", "tasks", "widgets", "example-flow"]
LINKS:
  SPEC: https://modelcontextprotocol.io/extensions/events/overview
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-15-events/NOTES.md
  - history/prompts/step-15-events/11-add-event-to-tool-example-flow.explainer.prompt.md
TESTS_YAML:
  - none (documentation-only change)
PROMPT_TEXT:
Show how an event can lead the model to start a report task or show a widget, and add an example flow.
RESPONSE_TEXT:
Added an "Example flow: event -> model -> task/widget" section to step-15-events/NOTES.md showing two concrete flows: (A) sales.threshold_reached delivered to a same-company subscriber leads the model to call generate_sales_report (task-capable) or get_sales_summary (chart widget); (B) order.created leads the model to call list_orders/order_detail to show context. Clarified that events notify the client and the model decides follow-up tool calls under normal auth/tenant/rate-limit checks.
