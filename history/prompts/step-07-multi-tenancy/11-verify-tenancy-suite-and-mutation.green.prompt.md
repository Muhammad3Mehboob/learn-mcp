ID: 11
TITLE: verify tenancy suite folder and failure proof
STAGE: green
DATE_ISO: 2026-12-18
SURFACE: agent
MODEL: hy4-flash-free (provider: opencode)
FEATURE: step-07-multi-tenancy
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: Confirm tests folder, prove the cross-tenant suite fails, restore, document dedicated-DB limit
LABELS: ["step-07", "tests", "mutation", "rls", "multi-tenancy", "verification"]
LINKS:
  SPEC: step-07-multi-tenancy/README.md (cross-tenant suite)
  TICKET: null
  ADR: step-07-multi-tenancy/TENANCY.md
  PR: null
FILES_YAML:
  - step-07-multi-tenancy/TENANCY.md (modified: folder note, single-database limit, mutation proof)
  - step-07-multi-tenancy/NOTES.md (modified: verification notes)
  - step-07-multi-tenancy/src/sales.ts (temporarily modified and restored exactly)
  - step-07-multi-tenancy/temp-mutation.ts (temporary helper, deleted)
TESTS_YAML:
  - npx vitest run tests/tenancy (mutated: 2 failed of 18; restored: 18 passed)
  - npm test (17 files, 226 tests passed after restore)
  - npm run typecheck (passed after restore)
PROMPT_TEXT:
Two checks before I commit:
1. README says test/tenancy/. Confirm whether my existing folder is test/ or tests/, and that the tenancy suite lives inside it and runs with npm test.
2. Prove the suite can fail: temporarily remove the WHERE and the RLS policy for one tool, show me the suite failing, then restore it and show it passing. Also, if I can run the suite against the real dedicated Neon database, tell me how; otherwise write the single-database limit clearly in TENANCY.md.

RESPONSE_TEXT:
Confirmed the only test folder in step 07 is tests/ (no test/), and the tenancy suite is at tests/tenancy/ with fixtures.ts, cross-tenant-data.test.ts and cross-tenant-boundaries.test.ts; npm test ran 17 files including both, so the copied Vitest config includes them. The README's test/tenancy/ wording is bootcamp-owned and was not edited. For the failure proof, recorded the original orders policy (forced RLS, using/check org_id = current_setting('app.tenant_id', true)), removed o.org_id = $1 from order_detail in src/sales.ts, and neutralized the test-branch orders policy to using/check true with a temporary helper that refuses to run if TEST_DATABASE_URL matches production. npx vitest run tests/tenancy failed 2 of 18 tests: the WHERE-free transaction test reported 'company B leaked into a result: org-xt-b', and the tool loop caught the broken query. Restored the SQL line and recreated the original policy with enable/force; show matched the recorded policy exactly. Restored suite: 18/18; npm test: 226/226 across 17 files; typecheck passed. No dedicated test database or Neon API key exists and the only dedicated credentials are production owner URLs, so running against the real dedicated Neon DB would write fixtures to production; documented that limit and the exact steps to add a step-07-test-enterprise branch and TEST_ENTERPRISE_* URLs. Temporary helper deleted; nothing committed, pushed or deployed.
