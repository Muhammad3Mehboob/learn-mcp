ID: 2
TITLE: fix sign-up sign-in JSON body encoding
STAGE: green
DATE_ISO: 2026-12-13
SURFACE: agent
MODEL: nemotron-3.5-super-vl-free (provider: opencode)
FEATURE: step-05-relational-databases
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: Fix sign-up page not appearing (redirects to sign-in) and sign-in getting stuck by fixing form request body encoding
LABELS: ["step-05", "auth", "sign-in", "sign-up", "better-auth", "form-encoding"]
LINKS:
  SPEC: Better Auth docs (emailAndPassword plugin endpoints), AGENTS.md "Tech stack" (Better Auth)
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-05-relational-databases/src/index.ts (edited: changed SIGN_IN_HTML and SIGN_UP_HTML forms from application/json to application/x-www-form-urlencoded with URLSearchParams)
TESTS_YAML:
  - curl POST /api/auth/sign-up/email with form data: 200 OK (user created, orgId set)
  - curl POST /api/auth/sign-in/email with form data: 200 OK (token returned)
  - npm run typecheck: PASS
  - npm run deploy: PASS (Version ID: 9548ac66-9148-4083-8e10-109deb7f89a4)
PROMPT_TEXT:
  User reports: (1) sign-up page not appearing, redirects directly to sign-in instead; (2) sign-in does not proceed after submitting. Investigate and fix the sign-in/sign-up HTML form flow.
RESPONSE_TEXT:
  Root cause: SIGN_IN_HTML and SIGN_UP_HTML sent POST bodies as application/json with JSON.stringify(). Better Auth's better-call StrictEndpoint cannot parse non-empty JSON request bodies in this Cloudflare Workers environment - it returns "Invalid JSON in request body" (400) for any non-empty JSON body, but works fine with application/x-www-form-urlencoded. The sign-in/sign-up pages themselves load fine (they're static HTML served by the Worker), but form submission fails, so: sign-up appears to "not work" (submission silently fails, page stays put), and sign-in gets stuck (submission fails, no redirect happens).
  Fix: Changed both forms to use Content-Type: application/x-www-form-urlencoded with new URLSearchParams({...}) instead of JSON.stringify(). Verified both endpoints return 200 OK via curl. Typecheck passes. Worker deployed.
OUTCOME: Sign-up and sign-in form submissions now work. Both endpoints verified with curl. Worker deployed at https://learn-mcp-step-05.mehboobmuhammad125.workers.dev.
