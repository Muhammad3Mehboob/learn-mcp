ID: 4
TITLE: sharpen tool and widget routing descriptions
STAGE: green
DATE_ISO: 2026-12-20
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-09-generative-ui-mcp-apps
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Improve the tool and widget descriptions so the model picks the table, chart or form based on what the user asks. Give me prompts that should each produce a different widget.
LABELS: ["step-09", "mcp-apps", "tool-design", "routing", "descriptions"]
LINKS:
  SPEC: .claude/skills/build-mcp-server/references/tool-design.md (what it does, returns, doesn't do; disambiguate siblings)
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-09-generative-ui-mcp-apps/src/index.ts (rewrote list_orders, get_sales_summary, open_order_form descriptions; added create_order widget-only note; pointed answer_business_question at get_sales_summary for visual summaries; clarified open_order_form prefill params)
  - step-09-generative-ui-mcp-apps/src/sales.ts (clarified get_sales_summary group_by param values)
  - step-09-generative-ui-mcp-apps/src/widgets.ts (rewrote OrdersTable, SalesChart and OrderForm resource descriptions)
  - step-09-generative-ui-mcp-apps/PLAN.md (added section 6: routing example prompts per widget and a no-widget control)
TESTS_YAML:
  - npm run typecheck (passed)
  - npx vitest run --config <temp config without Neon globalSetup> tests/widgets.test.ts (21 passed)
PROMPT_TEXT:
Improve the tool and widget descriptions so the model picks the table, chart or form based on what the user asks. Give me prompts that should each produce a different widget.
RESPONSE_TEXT:
Rewrote the four widget-related tool descriptions so each says what it does, what it returns and which sibling to use instead: list_orders for individual orders (not totals), get_sales_summary for totals/trends/rankings (choosing group_by by ask, not individual orders), open_order_form for entering an order (creates nothing; not for viewing existing orders or sales). create_order now states it is called only by OrderForm and hidden from the model. answer_business_question points visual summaries to get_sales_summary, and open_order_form's prefill params and get_sales_summary's group_by say how the values are used. Resource descriptions now say what each widget shows. Added routing example prompts to PLAN.md and listed sample prompts per widget in the reply. Typecheck and 21 widget tests pass; nothing committed or pushed.
