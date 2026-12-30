ID: 5
TITLE: Harden step 16 token verification and per-tool scopes
STAGE: green
DATE_ISO: 2026-12-28
SURFACE: agent
MODEL: hy4-flash-free (provider: opencode)
FEATURE: step-16-security-hardening
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Make sure every request's token is checked for issuer, audience (this server only) and expiry, and that no user token is ever passed on to another service. Add scopes per tool, and return clear 401 and 403 responses. MCP SDK v2 ships requireScopes for the per-tool check; use it if it fits, and explain to me what it checks and what it leaves to us (the role check in the database).
LABELS: ["step-16", "security", "oauth", "scopes", "requireScopes", "401", "403", "multi-tenancy"]
LINKS:
  SPEC: AGENTS.md "Multi-tenancy" and step-16-security-hardening/README.md
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-16-security-hardening/src/scopes.ts
  - step-16-security-hardening/src/auth.ts
  - step-16-security-hardening/src/index.ts
  - step-16-security-hardening/SECURITY.md
  - step-16-security-hardening/tests/scope-taxonomy.test.ts
  - step-16-security-hardening/tests/oauth-metadata.test.ts
  - history/prompts/step-16-security-hardening/5-harden-step-16-token-verification-and-scopes.green.prompt.md
TESTS_YAML:
  - npx vitest run tests/scope-taxonomy.test.ts tests/oauth-metadata.test.ts (2 files, 15 tests passed)
  - npm test (36 files, 430 tests passed)
  - npx cf build (Vite worker build complete)
  - npx tsc -p tsconfig.json --noEmit (pre-existing SDK/Zod overload and extension type errors in step-15-copied code remain; no new errors in src/scopes.ts)
PROMPT_TEXT:
Make sure every request's token is checked for issuer, audience (this server only) and expiry, and that no user token is ever passed on to another service. Add scopes per tool, and return clear 401 and 403 responses. MCP SDK v2 ships requireScopes for the per-tool check; use it if it fits, and explain to me what it checks and what it leaves to us (the role check in the database).

RESPONSE_TEXT:
Hardened step-16-security-hardening. Added src/scopes.ts with three OAuth scopes (mcp.read, mcp.write, mcp.admin), a complete mapping for all 30 tools and raw tasks/events/skills methods, AuthInfo construction, raw-method scope challenge enforcement, and 401 invalid_token challenges. Configured requireMcpAuth with explicit issuer (baseURL + "/api/auth"), audience/resource (baseURL + "/mcp"), requiredScopes/challengeScopes ["mcp.read"], reconciled AS metadata issuer and advertised scopes in PRM/AS metadata, added an explicit exp backstop, validated DCR scopes against MCP_SCOPES (400 invalid_scope), and passed verified AuthInfo to mcpHandler.fetch so SDK v2 requireScopes enforces per-tool scopeChallenge on all 30 tools (raw extension methods checked explicitly). Verified zero token passthrough to DoH, webhook and Workers AI calls. Added tests/scope-taxonomy.test.ts, expanded tests/oauth-metadata.test.ts, and appended section 1.1 to SECURITY.md. Explained that requireScopes checks exact scope membership in the verified token's AuthInfo only; D1 membership/role checks and Neon RLS remain the app's authority. All 430 tests pass and npx cf build succeeds; no commit or deploy performed.
