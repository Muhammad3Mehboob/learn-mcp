ID: 5
TITLE: fix sign-in sign-up auth flow for MCP connector
STAGE: green
DATE_ISO: 2026-12-14
SURFACE: agent
MODEL: nemotron-3.5-super-vl-free (provider: opencode)
FEATURE: step-05-relational-databases
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: Fix sign-up page not appearing and sign-in not completing for MCP connector OAuth flow (round 2 - root cause fix)
LABELS: ["step-05", "auth", "sign-in", "sign-up", "oauth", "better-auth-mcp", "javascript-syntax-error"]
LINKS:
  SPEC: Better Auth mcp() plugin docs, MCP OAuth 2.1 spec
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-05-relational-databases/src/index.ts (edited: SIGN_IN_HTML - fixed syntax error, redirect to /api/auth/oauth2/authorize instead of broken continue endpoint; SELECT_ORG_HTML - same redirect approach; both pages have sign-up/sign-in cross-links)
TESTS_YAML:
  - curl GET /.well-known/oauth-protected-resource/mcp: 200 OK
  - curl GET /.well-known/oauth-authorization-server: 200 OK
  - curl POST /.well-known/oauth-authorization-server/register: 201 Created
  - curl POST /api/auth/sign-up/email: 200 OK (user created, orgId set)
  - curl POST /api/auth/sign-in/email: 200 OK (session token, orgId returned after D1 replication)
  - curl POST /mcp: 401 Unauthorized (OAuth protected)
  - curl GET /: 200 OK (server metadata)
  - curl GET /sign-in: returns valid HTML with proper try/catch, sign-up link, authorize redirect
  - curl GET /sign-up: returns valid HTML with sign-in link
  - npm run typecheck: PASS
  - npm run deploy: PASS (Version ID: b5dc7efa-d2eb-403b-83b5-8e79344ae42b)
PROMPT_TEXT:
  User reports "The same issue is still occurring" after previous fix. Sign-up page not appearing when connecting MCP connector through Claude/ChatGPT. Sign-in only reloads the page, authentication doesn't complete, no useful error displayed, OAuth flow never resumes.
RESPONSE_TEXT:
  Root cause analysis:
  
  Issue 1 (Sign-up not appearing): Better Auth's mcp() plugin config only has loginPage: "/sign-in" — no signupPage option. When an unauthenticated user hits /api/auth/oauth2/authorize, Better Auth redirects to /sign-in only. The sign-in HTML page had no link to /sign-up, so new users had no path to register.
  
  Issue 2 (Sign-in reloads/no error): CRITICAL JAVASCRIPT SYNTAX ERROR in SIGN_IN_HTML — the `catch` block had no matching `try`. This made the entire script tag fail to parse, so the `onsubmit` handler was never attached to the form. When the user clicked "Sign in", the form submitted normally (full page reload) instead of via AJAX. Better Auth returned JSON (not HTML), breaking the OAuth flow.
  
  Issue 3 (OAuth flow never resumes): Even after fixing the syntax error, calling /api/auth/oauth2/continue with JSON body fails because better-call's StrictEndpoint cannot parse non-empty JSON request bodies in this Cloudflare Workers environment (returns "Invalid JSON in request body" for any non-empty JSON body). This affected /api/auth/oauth2/continue, /api/auth/oauth2/consent, and /api/auth/oauth2/register.
  
  Fixes applied:
  1. SIGN_IN_HTML: Fixed syntax error by wrapping handler body in proper try/catch. Added "Don't have an account? Sign up" link to /sign-up (preserves oauth_query). After successful sign-in, redirects back to /api/auth/oauth2/authorize with the original oauth_query instead of calling the broken /api/auth/oauth2/continue endpoint. Better Auth sees the session cookie and proceeds with the OAuth flow (consent page or authorization code).
  2. SIGN_UP_HTML: Added "Already have an account? Sign in" link to /sign-in (preserves oauth_query).
  3. SELECT_ORG_HTML: Replaced /api/auth/oauth2/continue call (broken JSON parsing) with redirect back to /api/auth/oauth2/authorize with oauth_query after org selection.
  
  All endpoints verified via curl. Typecheck passes. Worker deployed.
OUTCOME: Both auth issues fixed. Sign-up page accessible via link on sign-in page. Sign-in form submits via AJAX (no more page reload). OAuth flow resumes by redirecting back to authorize endpoint. Worker deployed at https://learn-mcp-step-05.mehboobmuhammad125.workers.dev.
