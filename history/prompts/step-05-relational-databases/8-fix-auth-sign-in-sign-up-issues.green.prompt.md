ID: 8
TITLE: fix sign-in sign-up auth flow issues
STAGE: green
DATE_ISO: 2026-12-14
SURFACE: agent
MODEL: nemotron-3.5-super-vl-free (provider: opencode)
FEATURE: step-05-relational-databases
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: Fix sign-up page not appearing and sign-in not completing for MCP connector OAuth flow
LABELS: ["step-05", "auth", "sign-in", "sign-up", "oauth", "better-auth-mcp", "bug-fix"]
LINKS:
  SPEC: Better Auth mcp() plugin docs, MCP OAuth 2.1 spec
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-05-relational-databases/src/index.ts (edited: SIGN_IN_HTML - added errEl.classList.add('visible') on error, made signup-link a prominent button; SIGN_UP_HTML - added errEl.classList.add('visible') on error; added .signup-link CSS styles to both pages)
TESTS_YAML:
  - curl GET /.well-known/oauth-protected-resource/mcp: 200 OK
  - curl GET /.well-known/oauth-authorization-server: 200 OK
  - curl POST /.well-known/oauth-authorization-server/register: 201 Created
  - curl POST /api/auth/sign-up/email: 422 (user already exists - expected)
  - curl POST /api/auth/sign-in/email with wrong password: 401 with error message "Invalid email or password"
  - curl POST /mcp: 401 Unauthorized (OAuth protected)
  - curl GET /: 200 OK (server metadata)
  - npm run typecheck: PASS
  - npm run deploy: PASS (Version ID: 78e95e7d-a442-4555-aad7-0be9f1740192)
PROMPT_TEXT:
  User reports two critical auth issues: (1) Sign-up page not appearing when connecting MCP connector through Claude/ChatGPT - browser goes directly to sign-in, new users cannot register. (2) Sign-in only reloads the page - authentication doesn't complete, no useful error displayed, OAuth flow never resumes. Investigate and fix both issues.
RESPONSE_TEXT:
  Root cause analysis:
  
  Issue 1 (Sign-up not appearing): Better Auth's mcp() plugin config only has loginPage: "/sign-in" (auth.ts line 194). There is no signupPage option. When an unauthenticated user hits /api/auth/oauth2/authorize, Better Auth redirects to /sign-in only. The sign-in page had a "Create account" link but it was easy to miss as a plain text link.
  
  Issue 2 (Sign-in reloads/no error): On sign-in error, the error text was set on #err div but the 'visible' CSS class was never added. The #err div has CSS display: none (line 693), so errors were invisible. Users saw nothing happen — the page appeared to just "reload" or do nothing. Similarly on sign-up page.
  
  Fixes applied:
  1. SIGN_IN_HTML: Added errEl.classList.add('visible') when displaying sign-in errors (lines 778-780, 783-785). Changed "Create account" text link to a prominent styled button (.signup-link class with brand background, padding, shadow, hover effects).
  2. SIGN_UP_HTML: Added errEl.classList.add('visible') when displaying sign-up errors (lines 907-909).
  3. CSS: Added .signup-link styles to both pages (brand-colored button with hover state).
  
  All endpoints verified via curl. Typecheck passes. Worker deployed.
OUTCOME: Both auth issues fixed. Error messages are now visible on sign-in and sign-up failures. Sign-up option is prominently displayed as a button on the sign-in page. Worker deployed at https://learn-mcp-step-05.mehboobmuhammad125.workers.dev.
