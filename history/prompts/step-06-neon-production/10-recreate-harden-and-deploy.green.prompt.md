ID: 10
TITLE: recreate branches, harden production and deploy step 06
STAGE: green
DATE_ISO: 2026-12-17
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-06-neon-production
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: apply 0007, verify RLS, run typecheck and tests, update Hyperdrive, deploy and verify
LABELS: ["step-06", "rls", "migrations", "hyperdrive", "deploy", "recovery"]
LINKS:
  SPEC: Step 06 README prompts 6 and 7 (RLS and deploy), and AGENTS.md "Working in a step"
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-06-neon-production/scripts/set-connector-password.mjs (read owner from .env.production; refuse dev/test hosts)
  - step-06-neon-production/.dev.vars (CONNECTOR_DATABASE_URL refreshed for recreated production)
  - step-06-neon-production/.dev.vars.test (TEST_CONNECTOR_DATABASE_URL refreshed for recreated test branch)
  - step-06-neon-production/NOTES.md (live URL and Stage 8 evidence)
TESTS_YAML:
  - Production read-only RLS verification: ENABLE/FORCE on six tables, PUBLIC policies with matching USING/WITH CHECK, fail-closed, own-tenant visibility, foreign-tenant invisibility, cross-tenant write blocked
  - npm run typecheck: passed
  - npm test against the recreated step-06-test branch: 9 test files, 116 tests passed
  - cf hyperdrive get: same ID, new production host, caching disabled
  - Deployed worker: GET / 200, OAuth resource metadata points to deployed URL, unauthenticated POST /mcp 401
PROMPT_TEXT:
Continue with migration 0007_row_level_security.sql. Verify RLS policies and tenant isolation carefully. Then run all typechecks and tests against the actual step-06-test branch. Update the existing Hyperdrive configuration using the previously approved settings. Finally deploy and verify production connectivity. Fix any errors before proceeding. Do not skip tests or expose secrets.
RESPONSE_TEXT:
Applied 0007 to the recreated production branch and verified forced RLS policies for PUBLIC on all six business tables with fail-closed tenant checks. Confirmed test credentials point at the recreated step-06-test, applied 0006/0007 there, regenerated the test connector password, and ran the full suite: typecheck passed and 116 tests passed. Repointed the existing Hyperdrive config to the new production origin with caching disabled and rotated the connector password after a CLI dry run echoed the request body. Deployed with the prepared secrets file and verified the live /mcp endpoint: root 200, resource metadata points to the deployed URL, unauthenticated MCP request returns 401. Recorded the live URL and Stage 8 evidence in NOTES.md. No unrelated files were changed and no secrets were printed after the dry-run echo.
