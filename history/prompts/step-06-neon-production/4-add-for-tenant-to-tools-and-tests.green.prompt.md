ID: 4
TITLE: add forTenant to tools and tests
STAGE: green
DATE_ISO: 2026-12-16
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-06-neon-production
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: stage 2 implementation
LABELS: ["step-06", "forTenant", "rls", "tools", "vitest", "neon"]
LINKS:
  SPEC: Approved Stage 2 plan for step-06-neon-production
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-06-neon-production/src/tenant.ts
  - step-06-neon-production/src/index.ts
  - step-06-neon-production/tests/tenant.test.ts
  - step-06-neon-production/tests/stateless.test.ts
  - step-06-neon-production/tests/sales.test.ts
  - step-06-neon-production/vitest.config.ts
TESTS_YAML:
  - npm test (Vitest Workers plugin) on step-06-test: 3 test files, 46 tests passed
  - npm run typecheck: passed
PROMPT_TEXT:
Now do Stage 2 only: add forTenant and make the tools and tests use it, and run the tests on step-06-test only. Don't touch step-06 and don't deploy. Stop after this stage.
RESPONSE_TEXT:
Added createTenantDb/forTenant with transaction-local set_config('app.tenant_id', $1, true), commit/rollback and connection release. Wrapped all Neon-backed tools (describe_schema, answer_business_question, compare_designs) in forTenant while D1-only list_company_members stayed unchanged. Updated tests so behavior queries run through the connector role with forTenant, owner URL is used only for setup/cleanup, and the mock pool supports transactions. Added tenant unit tests and hookTimeout/idle-timeout handling for the Workers test runtime. Verified typecheck and all 46 tests pass against step-06-test only; production and deploy were untouched.
