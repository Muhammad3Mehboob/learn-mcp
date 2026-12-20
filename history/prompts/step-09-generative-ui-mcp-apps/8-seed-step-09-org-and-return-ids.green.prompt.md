ID: 8
TITLE: find step 09 org, seed demo data and return sample IDs
STAGE: green
DATE_ISO: 2026-12-20
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-09-generative-ui-mcp-apps
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Find my organization ID from step-09 D1, seed demo sales data for that org into the step-09 production branch without printing secrets, and give 2 real customer IDs and 2 real product IDs.
LABELS: ["step-09", "d1", "seed", "neon", "order-form"]
LINKS:
  SPEC: User request after connecting the live URL in Claude and creating a company
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - (no repository files changed; read step-09 D1 organization/member rows and seeded the production Neon branch for org 78f8e867-346a-4a84-8337-b3925b35a318)
TESTS_YAML:
  - cf d1 query on learn-mcp-step-09-auth organization and member tables (found two organizations)
  - npm run seed -- 78f8e867-346a-4a84-8337-b3925b35a318 using .env.production DATABASE_URL without printing it (seeded, dates shifted 12 days)
  - Read-only Postgres query returned two seeded customers and two seeded products for the seeded org
PROMPT_TEXT:
I have connected the live URL in Claude and created my company. Find my organization ID from the step-09 D1 database and seed the demo sales data into the step-09 production branch for that org, without printing any secret. Then give me 2 real customer IDs and 2 real product IDs (they are not secret) so I can test the OrderForm.
RESPONSE_TEXT:
Found two organizations in step-09 D1. Seeded the production branch for the organization belonging to kalifanobor@gmail.com: 78f8e867-346a-4a84-8337-b3925b35a318 (kalifa nobor's Organization); logged the seed success and selected customers cust-1 / cust-2 and products prod-1 / prod-10. Noted the other org d34233ad-59c7-4535-b32f-b2d8f7ca066d (Dings's Organization) was not touched, and offered to seed it too if wanted. No secret printed.
