ID: 7
TITLE: verify deployed auth secret is set
STAGE: green
DATE_ISO: 2026-12-21
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-10-skills-over-mcp
BRANCH: main
USER: Muhammad Mehboob
COMMAND: confirm the deployed Worker can authenticate after setting BETTER_AUTH_SECRET
LABELS: ["step-10", "deploy", "auth", "secrets", "verification"]
LINKS:
  SPEC: step-10 README testing targets; AGENTS.md secrets and deployment rules
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - history/prompts/step-10-skills-over-mcp/7-verify-deployed-auth-secret.green.prompt.md
TESTS_YAML:
  - cf workers secrets list --worker learn-mcp-step-10 (BETTER_AUTH_SECRET present, value not read)
  - live GET /, /sign-in, /sign-up, /.well-known/oauth-protected-resource, /.well-known/oauth-authorization-server (all 200)
  - live GET /mcp without a token (401, OAuth challenge)
  - D1 count of organization and user rows in learn-mcp-step-10-auth (both 0, so no test accounts exist yet)
PROMPT_TEXT:
I have set the secret.
RESPONSE_TEXT:
Confirmed BETTER_AUTH_SECRET is present on learn-mcp-step-10 without reading its value. The auth pages and OAuth discovery endpoints return 200, and /mcp correctly returns 401 without a token. The step-10 D1 database has no users or organizations yet, so the next action is to create two accounts and then seed both companies. Nothing committed or pushed.
