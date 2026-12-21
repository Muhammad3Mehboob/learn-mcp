ID: 9
TITLE: fix oauth protected resource metadata and playbook read tool
STAGE: green
DATE_ISO: 2026-12-21
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-10-skills-over-mcp
BRANCH: main
USER: Muhammad Mehboob
COMMAND: After the Company B Inspector run, fix the /.well-known/oauth-protected-resource/mcp handler to return RFC 9728 authorization_servers: ["<origin>/api/auth"] (array, with /api/auth). Keep authorization_server only if needed for older clients. Update tests, run typecheck and tests, redeploy, and do not commit.
LABELS: ["step-10", "oauth", "rfc-9728", "metadata", "inspector", "tests"]
LINKS:
  SPEC: step-10 README Skills over MCP
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-10-skills-over-mcp/src/index.ts
  - step-10-skills-over-mcp/tests/oauth-metadata.test.ts
  - history/prompts/step-10-skills-over-mcp/9-fix-oauth-protected-resource-metadata-and-playbook-read-tool.green.prompt.md
TESTS_YAML:
  - npm run typecheck (passed)
  - npm test (26 files, 313 tests passed)
  - GET /.well-known/oauth-protected-resource/mcp (authorization_servers contains /api/auth)
PROMPT_TEXT:
After the Company B Inspector run, fix the /.well-known/oauth-protected-resource/mcp handler in src/index.ts to return RFC 9728 authorization_servers: ["<origin>/api/auth"] (array, with /api/auth). Keep authorization_server only if needed for older clients. Update tests, run typecheck and tests, redeploy, and do not commit.
RESPONSE_TEXT:
Updated /.well-known/oauth-protected-resource/mcp to return authorization_servers: ["<origin>/api/auth"] plus the legacy authorization_server field, bearer_methods_supported and scopes_supported. Added tests/oauth-metadata.test.ts. Company B Inspector login callbacks timed out, so the Company B Inspector run remains pending user sign-in. Typecheck and full test suite passed, and the Worker was redeployed without committing.
