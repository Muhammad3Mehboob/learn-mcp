ID: 5
TITLE: move cross-tool procedures into the shared skill
STAGE: green
DATE_ISO: 2026-12-21
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-10-skills-over-mcp
BRANCH: main
USER: Muhammad Mehboob
COMMAND: review descriptions and skill
LABELS: ["step-10", "skills-extension", "tool-descriptions", "skill-instructions"]
LINKS:
  SPEC: step-10 skills over MCP, tool description guidance
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-10-skills-over-mcp/skills/monthly-sales-review/SKILL.md (moved cross-tool tool-choice, schema-before-question, summary-vs-orders-vs-question and order-form procedures into the skill; broadened description)
  - step-10-skills-over-mcp/src/index.ts (trimmed cross-tool routing/sequencing from describe_schema, answer_business_question, list_orders, get_sales_summary and open_order_form descriptions; kept per-tool facts and per-call rules)
  - step-10-skills-over-mcp/tests/skills.test.ts (added describe_schema, open_order_form and create_order to the referenced-tool-exists check)
TESTS_YAML:
  - Vitest tests/skills.test.ts with temporary config skipping DB globalSetup: 10 passed
  - node_modules/.bin/tsc --noEmit (passed)
  - node /tmp/opencode/check-skill.mjs (skillEntry accepted the updated shared SKILL.md)
PROMPT_TEXT:
Review the tool descriptions and the skill together. Move procedures that span several tools into the skill. Keep in each tool description what the tool does and any rule that must hold on every call (limits, units, when to confirm), because a client that doesn't load the skill still sees the descriptions. Explain each move.
RESPONSE_TEXT:
Moved cross-tool workflow guidance into skills/monthly-sales-review/SKILL.md: choosing between list_orders, get_sales_summary, answer_business_question and open_order_form; calling describe_schema before answer_business_question when schema is unknown; using get_sales_summary for visual summaries; and placing orders through open_order_form (with the form calling create_order). Trimmed those cross-tool sentences from five tool descriptions while keeping each tool's purpose, outputs, limits, units, admin checks, confirmation/visibility rules and MCP Apps behavior. All 10 isolated skills tests pass and typecheck passes.
