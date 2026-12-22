ID: 12
TITLE: seed demo sales data into two production companies
STAGE: misc
DATE_ISO: 2026-12-22
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-11-durable-objects
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Seed the demo sales data into these two companies, in step-11-durable-objects/ against the production database: 1. Claude company cbb0c161-043d-4ee9-8013-8da99cc98e71 2. ChatGPT company bfb81999-e068-4b49-9616-4dcfe22c32c6. Read DATABASE_URL from .env.production without ever printing it, and run npm run seed -- <org-id> once per company, one after the other. Clear the variable when done. Don't seed a company twice. If a company already has data, stop and tell me. Do not commit, push or deploy. Then tell me, for each company, how many customers and products it has, and that cust-1 (Alice Chen) exists.
LABELS: ["step-11", "seed", "production-database"]
LINKS:
  SPEC: null
  TICKET: null
  ADR: null
  PR: null
FILES_YAML: []
TESTS_YAML:
  - Pre-check: all seeded tables empty for both orgs
  - npm run seed -- cbb0c161-043d-4ee9-8013-8da99cc98e71 (success)
  - npm run seed -- bfb81999-e068-4b49-9616-4dcfe22c32c6 (success)
  - Post-check: 5 customers, 11 products, cust-1 (Alice Chen) present in both orgs
PROMPT_TEXT:
Seed the demo sales data into these two companies, in step-11-durable-objects/ against the production database:

1. Claude company: <cbb0c161-043d-4ee9-8013-8da99cc98e71>
2. ChatGPT company: <bfb81999-e068-4b49-9616-4dcfe22c32c6>

Read DATABASE_URL from .env.production without ever printing it, and run `npm run seed -- <org-id>` once per company, one after the other. Clear the variable when done. Don't seed a company twice. If a company already has data, stop and tell me. Do not commit, push or deploy. Then tell me, for each company, how many customers and products it has, and that cust-1 (Alice Chen) exists.
RESPONSE_TEXT:
Verified both companies had zero rows in categories, customers, products, orders, order_items and staging.flat_sales before seeding. Loaded DATABASE_URL from .env.production without printing it, ran npm run seed sequentially once per company, cleared the variable, and verified both companies now have 5 customers and 11 products with cust-1 (Alice Chen) present. No commit, push or deploy.
