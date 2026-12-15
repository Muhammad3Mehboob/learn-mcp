ID: 1
TITLE: fix OAuth discovery endpoints for Claude MCP connector
STAGE: green
DATE_ISO: 2026-12-13
SURFACE: agent
MODEL: nemotron-3.5-super-vl-free (provider: opencode)
FEATURE: step-05-relational-databases
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: Fix OAuth 2.1 registration failure ("Couldn't register with Mehboobmuhammad125 MCP's sign-in service") by adding missing authorization server metadata and DCR endpoints
LABELS: ["step-05", "oauth", "discovery", "dcr", "claude-mcp-connector"]
LINKS:
  SPEC: AGENTS.md "Tech stack" (MCP transport: Streamable HTTP at /mcp), MCP spec 2026-07-28 (OAuth 2.1 resource server metadata, authorization server metadata, DCR)
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-05-relational-databases/src/index.ts (edited: added /.well-known/oauth-authorization-server and /.well-known/oauth-authorization-server/register handlers before /mcp and auth.fetch routing)
TESTS_YAML:
  - curl GET /.well-known/oauth-protected-resource/mcp: 200 OK
  - curl GET /.well-known/oauth-authorization-server: 200 OK
  - curl POST /.well-known/oauth-authorization-server/register: 201 Created
  - curl POST /mcp: 401 Unauthorized (OAuth protected)
  - npm run typecheck: PASS
  - npm run deploy: PASS (Version ID: fa80f0a6-1012-4838-a194-4de57aa5c357)
PROMPT_TEXT:
  User reports "Couldn't register with Mehboobmuhammad125 MCP's sign-in service" when connecting Claude to https://learn-mcp-step-05.mehboobmuhammad125.workers.dev. Investigate and fix OAuth 2.1 discovery endpoints (authorization server metadata, DCR) so Claude can register as an MCP client.
RESPONSE_TEXT:
  Root cause: /.well-known/oauth-authorization-server returned 404 because Better Auth's mcp() plugin does not serve well-known paths through auth.fetch(request) (only /api/auth/oauth2/* routes). Without this endpoint, Claude cannot discover the authorization server or register. Fix: added back /.well-known/oauth-authorization-server (RFC 8414 metadata pointing to Better Auth's /api/auth/oauth2/authorize, /api/auth/oauth2/token, and our DCR endpoint) and /.well-known/oauth-authorization-server/register (RFC 7591 DCR returning client_id/client_secret with HTTP 201). Kept /.well-known/oauth-protected-resource/mcp resource metadata. All endpoints verified via curl. Typecheck passes. Worker deployed.
OUTCOME: OAuth discovery endpoints restored and verified. Worker deployed at https://learn-mcp-step-05.mehboobmuhammad125.workers.dev. User should remove and re-add the MCP connector in Claude to clear any cached state.
