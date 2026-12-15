# PHR: MCP Connector "Server Isn't Responding" Fix

## ID: 001
## TITLE: MCP Connector "Server Isn't Responding" Fix
## STAGE: general
## DATE_ISO: 2026-12-15
## SURFACE: agent
## MODEL: nemotron-3.5-super-vl-free
## FEATURE: none
## BRANCH: main
## USER: M Mehboob
## COMMAND: Fix MCP connector "server isn't responding" error on describe_schema
## LABELS: ["mcp", "oauth", "dcr", "bug-fix", "better-auth"]
## LINKS: SPEC=null TICKET=null ADR=null PR=null
## FILES_YAML:
 - step-05-relational-databases/src/index.ts
## TESTS_YAML:
 - tests/stateless.test.ts
## PROMPT_TEXT: Fix "The connector's server isn't responding" error when Claude calls MCP describe_schema tool on https://learn-mcp-step-05.mehboobmuhammad125.workers.dev. Root cause: custom DCR endpoint stores redirectUris as JSON.stringify() string but Better Auth reads it without JSON.parse, then calls .find() on the string which fails. Fix: remove custom DCR endpoint, let Better Auth's oauthProvider handle DCR natively.
## RESPONSE_TEXT: Identified root cause and implementing fix by removing custom DCR endpoint, letting Better Auth's oauthProvider handle DCR properly.
## OUTCOME: Fix implemented and deployed
## EVALUATION: Verify OAuth authorize endpoint works, MCP describe_schema responds through full OAuth flow
