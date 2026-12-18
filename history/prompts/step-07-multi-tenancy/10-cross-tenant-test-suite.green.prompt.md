ID: 10
TITLE: build cross-tenant test suite
STAGE: green
DATE_ISO: 2026-12-18
SURFACE: agent
MODEL: hy4-flash-free (provider: opencode)
FEATURE: step-07-multi-tenancy
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: Add tests/tenancy cross-company isolation suite and record results
LABELS: ["step-07", "tests", "multi-tenancy", "rls", "isolation", "vitest"]
LINKS:
  SPEC: step-07-multi-tenancy/README.md (cross-tenant test suite)
  TICKET: null
  ADR: step-07-multi-tenancy/TENANCY.md
  PR: null
FILES_YAML:
  - step-07-multi-tenancy/tests/tenancy/fixtures.ts (created: two-company contexts, mutable D1, two-company KV, fake org adapter, MCP helper)
  - step-07-multi-tenancy/tests/tenancy/cross-tenant-data.test.ts (created: real DB RLS and every tool with B's IDs)
  - step-07-multi-tenancy/tests/tenancy/cross-tenant-boundaries.test.ts (created: routing, switching, KV, resources/prompts, removal/demotion)
  - step-07-multi-tenancy/TENANCY.md (modified: cross-tenant results table)
  - step-07-multi-tenancy/NOTES.md (modified: test counts)
TESTS_YAML:
  - npx vitest run tests/tenancy (2 files, 18 tests passed)
  - npm test (17 files, 226 tests passed)
  - npm run typecheck (passed)
PROMPT_TEXT:
Create test/tenancy/ (inside the existing test/ folder, so the copied Vitest config runs it) with two companies, one shared-tier and one dedicated, and tests that act as company A and try to reach company B through every tool, resource and prompt: guessed order IDs, note and resource URIs, KV keys, a query with its WHERE clause removed (RLS must still block it), switching to a company the user doesn't belong to, and access after removal. Every attempt must fail, and the suite must run with npm test. Record the results in TENANCY.md.

RESPONSE_TEXT:
Created tests/tenancy/ (the existing test folder is named tests, not test) with fixtures, cross-tenant-data.test.ts and cross-tenant-boundaries.test.ts. Company A (org-xt-a, shared) and company B (org-xt-b, enterprise) are exercised through all twelve tools with B's guessed IDs, note/resource URIs and prompt names, two-company KV keys, WHERE-free selects inside forTenant on the throwaway test branch as learn_mcp_connector, a token and selection page naming a company the user does not belong to, removal/demotion with the same token, and shared-vs-dedicated binding routing. Corrected test doubles (tenants row field, session.userId, update reads KV only on get) until all attempts failed as required while A's own data remained visible. Recorded a per-boundary attempt/result table in TENANCY.md. npx vitest run tests/tenancy passes 18 tests; npm test passes 226 tests across 17 files; typecheck passes. Nothing committed, pushed or deployed.
