ID: 14
TITLE: fix deployed company picker loop
STAGE: green
DATE_ISO: 2026-12-18
SURFACE: agent
MODEL: hy4-flash-free (provider: opencode)
FEATURE: step-07-multi-tenancy
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: Diagnose and fix the deployed post-login company picker loop
LABELS: ["step-07", "deploy", "oauth", "company-picker", "bugfix", "multi-tenancy"]
LINKS:
  SPEC: step-07-multi-tenancy/README.md (instruction 8)
  TICKET: null
  ADR: step-07-multi-tenancy/TENANCY.md
  PR: null
FILES_YAML:
  - step-07-multi-tenancy/src/index.ts (modified: picker uses oauth2/continue; HTML no-store)
  - step-07-multi-tenancy/tests/select-organization.test.ts (created: continuation and no-store tests)
  - step-07-multi-tenancy/TENANCY.md (modified: deployed picker note)
  - step-07-multi-tenancy/NOTES.md (modified: fix record)
TESTS_YAML:
  - npx vitest run tests/select-organization.test.ts (3 failed before fix; 4 passed after)
  - npm test (18 files, 230 tests passed)
  - npm run typecheck (passed)
  - GET /select-organization on deployed Worker (200, Cache-Control no-store, continue endpoint present)
PROMPT_TEXT:
The company picker (/select-organization) does not continue after I choose a company when I connect from ChatGPT as ben@stockroom.test, who belongs to two companies. Do not print any secret. Please:
1. Read the README's note about the picker looping once deployed, and check the code for /select-organization.
2. Check the usual causes: the OAuth query string is lost after the redirect, the POST /select-organization response, the better-auth.session_token cookie (SameSite, Secure, domain on workers.dev), and whether the redirect goes back to the authorize URL.
3. Use npx cf tail --worker learn-mcp-step-07 to see what happens when I try, and tell me what you find.
4. Fix the cause with the smallest safe change, keep the rule that the company comes only from a verified membership, add a test for it, run npm test and typecheck, and redeploy.
Tell me exactly what I should do by hand. Do not commit or push.

RESPONSE_TEXT:
Read the README warning and traced the picker: POST /select-organization verifies membership against D1 and returns 200, better-auth keeps session cookies HttpOnly, Secure on HTTPS, SameSite=Lax, host-only and path /, and the signed query is retained from location.search. The bug was the next step: the page redirected to /api/auth/oauth2/authorize?<signed query>, which re-runs postLogin.shouldRedirect and sends a two-company user back to the picker. npx cf tail was invalid in this CLI; the equivalent is npx cf observability tail --worker learn-mcp-step-07, which connected twice during retries but reported no matching events because live tail is sampled, so the root cause was confirmed in the OAuth provider code. Wrote a failing test first, then changed the picker to POST /api/auth/oauth2/continue with postLogin:true and oauth_query=<signed query>, following the returned URL; the verified-membership POST is unchanged. Added Cache-Control: no-store to HTML after finding a stale edge copy of the old picker served immediately after the first deploy. Full suite 230 tests and typecheck pass; redeployed version e9de6283-d849-448b-a6c3-4bb9fe678b35 and verified the live picker returns no-store with the continue endpoint and no old authorize redirect. Nothing committed or pushed.
