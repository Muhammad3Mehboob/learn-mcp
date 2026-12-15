ID: 4
TITLE: fix sign-up sign-in auth flow for MCP connector
STAGE: green
DATE_ISO: 2026-12-14
SURFACE: agent
MODEL: nemotron-3.5-super-vl-free (provider: opencode)
FEATURE: step-05-relational-databases
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: Fix sign-up page not appearing and sign-in not completing for MCP connector OAuth flow
LABELS: ["step-05", "auth", "sign-in", "sign-up", "oauth", "better-auth-mcp"]
LINKS:
  SPEC: Better Auth mcp() plugin docs (loginPage, consentPage, postLogin), MCP OAuth 2.1 spec
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-05-relational-databases/src/index.ts (edited: SIGN_IN_HTML - added sign-up link, post-sign-in calls /api/auth/oauth2/continue; SIGN_UP_HTML - added sign-in link)
TESTS_YAML:
  - curl GET /.well-known/oauth-protected-resource/mcp: 200 OK
  - curl GET /.well-known/oauth-authorization-server: 200 OK
  - curl POST /.well-known/oauth-authorization-server/register: 201 Created
  - curl POST /api/auth/sign-up/email: 200 OK (user created, orgId set)
  - curl POST /api/auth/sign-in/email: 200 OK (session token, orgId returned)
  - curl POST /mcp: 401 Unauthorized (OAuth protected)
  - curl GET /: 200 OK (server metadata)
  - npm run typecheck: PASS
  - npm run deploy: PASS (Version ID: 36c021db-1a02-43c3-868e-0304e83f5a31)
PROMPT_TEXT:
  User reports two critical auth issues: (1) Sign-up page not appearing when connecting MCP connector - browser goes directly to sign-in; new users cannot register. (2) Sign-in only reloads page - authentication doesn't complete, no error, OAuth flow never resumes. Investigate and fix both issues.
RESPONSE_TEXT:
  Root cause analysis:
  
  Issue 1 (Sign-up not appearing): Better Auth's mcp() plugin config only has loginPage: "/sign-in" and consentPage: "/consent". There is no signupPage option. When an unauthenticated user hits /api/auth/oauth2/authorize, Better Auth redirects to /sign-in only. The sign-in HTML page had no link to /sign-up, so new users had no path to register.
  
  Issue 2 (Sign-in reloads/no error): After successful sign-in, the SIGN_IN_HTML always redirected to /select-organization. This bypassed Better Auth's postLogin flow and never called /api/auth/oauth2/continue (the endpoint that actually resumes the interrupted OAuth authorize request). The /api/auth/oauth2/continue endpoint was only called from SELECT_ORG_HTML after org selection, creating a broken flow where sign-in → org selection → continue was required even when Better Auth could handle it directly.
  
  Fixes applied:
  1. SIGN_IN_HTML: Added "Don't have an account? Sign up" link linking to /sign-up with oauth_query preserved. After successful sign-in, calls /api/auth/oauth2/continue with { postLogin: true, oauth_query } to resume the OAuth flow. If continue returns a redirect URL, follows it. If continue fails (org selection needed), falls back to /select-organization.
  2. SIGN_UP_HTML: Added "Already have an account? Sign in" link linking to /sign-in with oauth_query preserved.
  
  All endpoints verified via curl. Typecheck passes. Worker deployed.
OUTCOME: Both auth issues fixed. Sign-up page accessible via link on sign-in page. Sign-in now properly resumes OAuth flow via /api/auth/oauth2/continue. Worker deployed at https://learn-mcp-step-05.mehboobmuhammad125.workers.dev.
