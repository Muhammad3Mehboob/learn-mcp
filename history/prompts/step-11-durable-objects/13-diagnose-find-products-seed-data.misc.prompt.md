ID: 13
TITLE: diagnose find_products and rewrite step 11 test prompts
STAGE: misc
DATE_ISO: 2026-12-22
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-11-durable-objects
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Prompts 1 to 4 of the step-11 test failed because find_products found no "wireless mouse" or "keyboard". List the 11 seeded products (name, SKU/id, price) from the seed data. Check whether find_products can find each by name, and why not if it can't (for example it needs embeddings). Tell me the names to use for the test and rewrite prompts 1 to 4 with real product names. Read only: don't change data, commit or deploy.
LABELS: ["step-11", "debugging", "find_products", "seed-data"]
LINKS:
  SPEC: null
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - history/prompts/step-11-durable-objects/13-diagnose-find-products-seed-data.misc.prompt.md
TESTS_YAML:
  - Read-only SQL: listed 11 demo-org seed products
  - Read-only SQL: checked description and description_embedding for both seeded companies and demo-org
  - Read-only SQL: checked lexical word matches without null filters (all 11 matched by name)
PROMPT_TEXT:
Prompts 1 to 4 of the step-11 test failed because find_products found no "wireless mouse" or "keyboard". List the 11 seeded products (name, SKU/id, price) from the seed data. Check whether find_products can find each by name, and why not if it can't (for example it needs embeddings). Tell me the names to use for the test and rewrite prompts 1 to 4 with real product names. Read only: don't change data, commit or deploy.
RESPONSE_TEXT:
Listed all 11 seeded products (including the combined staging rows prod-3 and prod-10,prod-11). Diagnosed that seed.ts copies only product_id, category_id, name, sku and price_cents, so both seeded companies have NULL description and NULL description_embedding on every product. find_products requires both columns to be non-null in both its semantic and word SQL paths, so it abstains for every query, including exact names and SKUs; demo-org also has zero embeddings. Without those null filters, all 11 products match their own names lexically. Recommended prod-1 (Wireless Mouse, $25.00) and prod-2 (Mechanical Keyboard, $89.00) and rewrote prompts 1 to 4 to pass product IDs directly to add_to_draft instead of calling find_products. No data changes, commit, push or deploy performed.
