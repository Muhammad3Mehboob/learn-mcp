ID: 7
TITLE: add RLS data matrix query audit and bug demonstrations
STAGE: green
DATE_ISO: 2026-12-16
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-06-neon-production
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: stage 5 implementation
LABELS: ["step-06", "row-level-security", "data-matrix", "query-audit", "safety", "vitest"]
LINKS:
  SPEC: Step 06 README instruction 6 (row-level security, lesson 19.10 gaps, planted bugs)
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-06-neon-production/src/safety.ts
  - step-06-neon-production/src/index.ts
  - step-06-neon-production/src/sales.ts
  - step-06-neon-production/src/db.ts
  - step-06-neon-production/scripts/migrate.ts
  - step-06-neon-production/scripts/seed.ts
  - step-06-neon-production/tests/data-matrix.test.ts
  - step-06-neon-production/tests/query-audit.test.ts
  - step-06-neon-production/tests/isolation-guards.test.ts
  - step-06-neon-production/tests/safety.test.ts
  - step-06-neon-production/tests/globalSetup.ts
  - step-06-neon-production/tests/sales.test.ts
  - step-06-neon-production/tests/production-tools.test.ts
  - step-06-neon-production/tests/create-order.test.ts
  - step-06-neon-production/vitest.config.ts
  - step-06-neon-production/NOTES.md
TESTS_YAML:
  - npm run typecheck: passed
  - npm test (Vitest Workers plugin) on step-06-test only: 9 test files, 116 tests passed
  - Planted bug 1 (WITH CHECK true on orders): tests/data-matrix.test.ts cross-company connector insert failed as expected, then restored and passed
  - Planted bug 2 (list_orders query outside forTenant): tests/data-matrix.test.ts list_orders matrix test failed as expected, then restored and passed
  - Planted bug 3 (list_orders WHERE without org_id): data matrix still passed under RLS; tests/query-audit.test.ts failed as expected via BYPASSRLS owner audit, then restored and passed
PROMPT_TEXT:
Continue Stage 5 only: add a data matrix test for every business table and tool, close the remaining lesson 19.10 gaps (identical not-found responses, safe errors and logs), add a query audit, plant the three bugs one at a time and show the right check fails for each, then remove them and record in NOTES.md which check catches which bug. Run on step-06-test only. Don't touch step-06 and don't deploy. Stop after Stage 5.
RESPONSE_TEXT:
Added safety helpers (SafeToolError, structured safe logs, safe tool rejections/failures) and wired all seven tool handlers and the /mcp catch to them; business errors now return stable user-facing messages and logs contain no rows or raw database details. Added a two-company data matrix over all six business tables and every MCP tool as learn_mcp_connector, fail-closed checks with no tenant setting, cross-company write refusals, and identical not-found checks. Added isolation guards for role attributes, grants, forced RLS, USING/WITH CHECK policies, SECURITY DEFINER, unsafe views/materialized views and TRUNCATE revocations. Added an owner-role BYPASSRLS query audit proving every business query filters org_id itself. Planted each bug on step-06-test and confirmed the expected failure (matrix for WITH CHECK true and query outside forTenant; query audit for missing org_id in WHERE while the matrix still passed), restored them, and recorded the evidence in NOTES.md. Typecheck and all 116 tests pass against step-06-test; step-06 and deployment were untouched.
