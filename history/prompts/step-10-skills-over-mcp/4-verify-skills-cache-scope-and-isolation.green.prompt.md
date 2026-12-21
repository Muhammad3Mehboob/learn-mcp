ID: 4
TITLE: verify skills cache scope and isolation tests
STAGE: green
DATE_ISO: 2026-12-21
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-10-skills-over-mcp
BRANCH: main
USER: Muhammad Mehboob
COMMAND: continue
LABELS: ["step-10", "skills-extension", "cache-scope", "tenant-isolation", "verification"]
LINKS:
  SPEC: AGENTS.md multi-tenancy and step-10 skills requirements
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-10-skills-over-mcp/src/skills.ts (render monthly_sales_target_cents as a quoted string)
  - step-10-skills-over-mcp/tests/skills.test.ts (added org-b content isolation test, modern-protocol cacheScope assertions, header parameter on sendMcpRequest)
TESTS_YAML:
  - Vitest tests/skills.test.ts run via a temporary config without DB globalSetup: 10 passed
  - node_modules/.bin/tsc --noEmit (passed)
  - node /tmp/opencode/check-playbook-skill.mjs (skillEntry accepted quoted target, digest updated)
PROMPT_TEXT:
Continue the step-10 skills verification: confirm the SDK's cacheScope/cacheHint behavior on skills/list, skills/get and resources/read, add an explicit org-b content isolation test, re-run the skill renderer and typecheck, and report remaining verification limits.
RESPONSE_TEXT:
Confirmed the SkillsExtension contract: cacheHint { ttlMs: 0, cacheScope: "private" } is stamped on skills/list, skills/get and resources/read results for protocol revision 2026-07-28, while legacy responses omit cache fields. Updated the target rendering to a quoted JSON string and verified the company-playbook digest. Added tests for org-b's own playbook content and for cacheScope "private"/ttlMs 0 on modern skills/list, skills/get and resources/read requests. Ran tests/skills.test.ts in the Workers Vitest runtime with a temporary config that skips the Postgres globalSetup: 10/10 passed. Typecheck passes. Full npm test still needs TEST_DATABASE_URL for the database-backed suites. Nothing committed or pushed.
