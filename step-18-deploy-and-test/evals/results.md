# Step 18 eval results

Environment: staging
MCP URL: https://learn-mcp-step-18-staging.mehboobmuhammad125.workers.dev/mcp

Choice-only eval: tool choice and arguments are checked; no tool is executed.
Widget column records the expected widget from the tool catalog (manual visual check still required).

## Choice-only (automated)
NOT RUN (cost): automated Anthropic eval was not run for Step 18. Never marked passed. Use the full manual pass below (all 30 prompts, claude.ai/Desktop + ChatGPT).

## Manual pass (Claude / ChatGPT)
| id | prompt | expected tool | claude | chatgpt | notes |
|---|---|---|---|---|---|
| E01 | I'm a sales manager. Show me the most recent orders. | list_orders |  |  |  |
| E02 | As a sales manager, give me a monthly sales trend for the last year. | get_sales_summary |  |  |  |
| E03 | Which products are selling the best by revenue? I'm reviewing performance as sales manager. | get_sales_summary |  |  |  |
| E04 | Show me our top customers by spend so I can plan outreach. | get_sales_summary |  |  |  |
| E05 | I need to place a new order for a customer. Open the order form. | open_order_form |  |  |  |
| E06 | What's our return policy for damaged goods? A customer is asking. | search_sales_policy |  |  |  |
| E07 | Do we offer discounts for bulk orders? I need the policy. | search_sales_policy |  |  |  |
| E08 | Find a product for keeping vaccines cold in the catalog. | find_products |  |  |  |
| E09 | I'm staff looking up product SKU-HUB-07. Can you find it? | find_products |  |  |  |
| E10 | Which customers have spent the most with us overall? | answer_business_question |  |  |  |
| E11 | Show me the monthly sales trend from our business data. | answer_business_question |  |  |  |
| E12 | Which products have never been ordered? | answer_business_question |  |  |  |
| E13 | Give me a breakdown of sales by category. | answer_business_question |  |  |  |
| E14 | How many orders do we have by status? | answer_business_question |  |  |  |
| E15 | Show me the details for order ord-1042. | answer_business_question |  |  |  |
| E16 | What's the layout of the business tables? I need to understand the schema. | describe_schema |  |  |  |
| E17 | Compare the flat and normalized designs for the top customers by spend question. | compare_designs |  |  |  |
| E18 | Add 2 units of prod-1 to my draft order for customer cust-1. | add_to_draft |  |  |  |
| E19 | Start a sales report for 2026 from 2026-01-01 to 2026-12-16. | start_sales_report |  |  |  |
| E20 | Generate the annual sales report for 2026-01-01 to 2026-12-16 as a task. | generate_sales_report |  |  |  |
| E21 | Clear my draft order. | clear_draft |  |  |  |
| E22 | Which companies do I belong to? | list_my_companies |  |  |  |
| E23 | Show me this company's settings like currency and fiscal year. | get_company_settings |  |  |  |
| E24 | What's in our company playbook and sales targets? | get_company_playbook |  |  |  |
| E25 | Update our company currency to USD and fiscal year start to 1 with threshold 10000 cents. | update_company_settings |  |  |  |
| E26 | As a sales manager, show me orders for customer cust-1. | list_orders |  |  |  |
| E27 | I need the recent orders report as a table so I can review them. | list_orders |  |  |  |
| E28 | Find products related to a webcam for video calls. | find_products |  |  |  |
| E29 | What's our credit terms policy for new customers? | search_sales_policy |  |  |  |
| E30 | Give me a summary of top customers by spend as a chart. | get_sales_summary |  |  |  |

## Read-only MCP connector run
SKIPPED: no ANTHROPIC_API_KEY. Manual pass required.
