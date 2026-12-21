ID: 8
TITLE: seed both step 10 companies
STAGE: green
DATE_ISO: 2026-12-21
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-10-skills-over-mcp
BRANCH: main
USER: Muhammad Mehboob
COMMAND: seed the two companies after both accounts were created
LABELS: ["step-10", "seed", "d1", "neon", "two-companies"]
LINKS:
  SPEC: step-10 README two-company testing
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - history/prompts/step-10-skills-over-mcp/8-seed-both-step-10-companies.green.prompt.md
TESTS_YAML:
  - cf d1 query learn-mcp-step-10-auth (2 organizations, 2 users, both members are admins)
  - npm run check:tenants -- <org-a> <org-b> (20 orders in each shared-tier company; enterprise database empty)
  - npx tsx --env-file=.dev.vars scripts/seed.ts <org-a> (success, dates shifted by 13 days)
  - npx tsx --env-file=.dev.vars scripts/seed.ts <org-b> (success, dates shifted by 13 days)
PROMPT_TEXT:
Both accounts have been created.
RESPONSE_TEXT:
Confirmed two users and two organizations in the step-10 D1 database, each with one admin member. Seeded the demo sales data into both companies on the shared Neon database; each now has 20 orders. The enterprise database remains empty. No secrets printed, and nothing committed or pushed. Next: connect each client as each user, set distinct playbooks with update_company_playbook, then run the skill trigger prompts.
