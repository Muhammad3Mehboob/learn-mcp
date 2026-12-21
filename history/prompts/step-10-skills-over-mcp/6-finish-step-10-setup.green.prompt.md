ID: 6
TITLE: finish step 10 Hyperdrive, env, migrations and tests
STAGE: green
DATE_ISO: 2026-12-21
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-10-skills-over-mcp
BRANCH: main
USER: Muhammad Mehboob
COMMAND: complete the remaining step 10 setup end to end
LABELS: ["step-10", "hyperdrive", "neon", "migrations", "tests", "tenant-isolation"]
LINKS:
  SPEC: step-10 README instructions 1-7 and submission checklist; AGENTS.md "Copying a step"
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-10-skills-over-mcp/.env (git-ignored local; local Hyperdrive connector URLs for the step-10 branch, no values printed)
  - step-10-skills-over-mcp/.env.tenants (git-ignored local; owner URLs for shared neondb and stockroom_enterprise)
  - step-10-skills-over-mcp/.dev.vars (git-ignored local; added CONNECTOR_DATABASE_URL after setting the connector role password, no values printed)
  - step-10-skills-over-mcp/cloudflare.config.ts (set HYPERDRIVE id 023a0595f4cf4e92a8e69323f488d78b and HYPERDRIVE_ENTERPRISE id 5a5448192fd64aeca03e8266cc793705)
  - step-10-skills-over-mcp/tests/isolation-guards.test.ts (expected connector grants now include company_playbook SELECT/INSERT/UPDATE)
  - step-10-skills-over-mcp/tests/skills.test.ts (added explicit org-a isolation test across skills/list, skills/get and resources/read)
TESTS_YAML:
  - node scripts/set-test-password.mjs (test connector password set and verified with rolbypassrls=false)
  - connector verification on step-10 shared neondb and stockroom_enterprise (role learn_mcp_connector, rolbypassrls=false)
  - npm run migrate (applied 0011_company_playbook.sql to step-10 neondb)
  - npm run migrate:tenants (applied 0011_company_playbook.sql to step-10 stockroom_enterprise)
  - company_playbook check (present, RLS enabled and forced, tenant_isolation policy, connector SELECT/INSERT/UPDATE)
  - npm test (25 files, 306 tests passed)
  - npm run typecheck (passed)
  - npx cf build (passed)
  - cf hyperdrive list (both step-10 configs exist, correct databases, caching disabled)
PROMPT_TEXT:
My Neon branches (step-10 and step-10-test) are created, and .dev.vars and .dev.vars.test are already updated. Please do all the remaining setup yourself, end to end, and only stop when something truly needs me.

Do these in order:
1. Read my existing .dev.vars and .dev.vars.test locally (never print their values) and use them to create or fill .env with the local Hyperdrive connection strings used by `cf dev`, following the step 9 format.
2. Create the two Cloudflare Hyperdrive configs (learn-mcp-step-10-neon and learn-mcp-step-10-enterprise) using the connection strings from my local files, then put the two resulting IDs into the REPLACE_WITH_LEARN_MCP_STEP_10_* placeholders in cloudflare.config.ts. Confirm no REPLACE_WITH_LEARN_MCP_STEP_10 text is left.
3. Run `npm run migrate` and `npm run migrate:tenants`, and check that the company_playbook table exists.
4. Run `npm test`. Fix any failing tests or code problems yourself, and re-add the missing cross-tenant isolation test (org-a's skills/list, skills/get and resources/read must never show org-b's playbook values).
5. Run typecheck and build.
6. Finish with a short report: what you did, what passed, what failed, and what is left of the step (steps 6 and 7 of the README: tool vs skill refinement, deploy, and two-company testing).

Only stop and ask me if you need a login (for example wrangler/Cloudflare auth) or a command that must be run by me. In that case tell me exactly what to do, then continue after I say "done".

Rules:
- Never print, log, or write secret values (connection strings, passwords, tokens) in the chat, in code, or in committed files.
- Do not commit or push anything.
- Keep your final report short and in very simple language.
RESPONSE_TEXT:
Created local Hyperdrive connection strings in .env and owner URLs in .env.tenants from the existing local files without printing values; set the step-10 connector role password and verified both shared and enterprise connectors. Created learn-mcp-step-10-neon and learn-mcp-step-10-enterprise with caching disabled and wrote their IDs into cloudflare.config.ts. Applied migration 0011 to step-10 neondb and stockroom_enterprise, confirmed company_playbook exists with forced RLS and connector grants. Fixed the grants expectation and added an explicit cross-tenant skills test; all 306 tests, typecheck and cf build pass. Nothing committed or pushed. Remaining: deploy, two-company testing in Claude and ChatGPT, screenshots, NOTES.md, defence video, tag and submission form.
