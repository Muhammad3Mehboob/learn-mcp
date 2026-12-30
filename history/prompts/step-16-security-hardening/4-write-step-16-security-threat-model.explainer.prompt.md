ID: 4
TITLE: Write step 16 security threat model
STAGE: explainer
DATE_ISO: 2026-12-28
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-16-security-hardening
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Yes proceed
LABELS: ["step-16", "security", "threat-model", "oauth", "multi-tenancy", "documentation"]
LINKS:
  SPEC: AGENTS.md "Multi-tenancy" and step-16-security-hardening/README.md
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-16-security-hardening/SECURITY.md
  - history/prompts/step-16-security-hardening/4-write-step-16-security-threat-model.explainer.prompt.md
TESTS_YAML:
  - No server code changes and no new tests; threat model relies on static review of src and installed Better Auth/MCP dependency code
  - Existing step-16 suite remains 35 files, 419 tests passing (from previous verification)
PROMPT_TEXT:
Yes proceed

(Continuation from prior conversation: the user approved the proposed threat-model structure and asked for step-16-security-hardening/SECURITY.md to be written as a complete threat model covering assets, attackers, entry points, ranked top risks, verified controls, token passthrough, state-handle hijacking, OAuth controls, consent page, confused deputy and local stdio risks, with file:line citations and unverified markers; no server code changes; step-16 README.md untouched.)
RESPONSE_TEXT:
Wrote step-16-security-hardening/SECURITY.md as an evidence-backed threat model of the step-16 Stockroom MCP server. It covers assets, attackers, trust boundaries, every MCP surface (30 tools, resources/widgets, prompts, skills, confirmations, Durable Objects, queues/DLQ, Workflows, Tasks, Events/webhooks), 13 ranked risks, and required deep dives on token passthrough, state-handle hijacking, OAuth (PKCE S256, token lifetimes, refresh rotation, redirect matching), the consent page, confused deputy and local stdio risks. Key findings: unauthenticated custom DCR with no validation or rate limit (and an apparently reachable library DCR route), opaque and frameable consent page, global trustedOrigins expanded from all tenants' SSO issuers, a single mcp.read scope covering write/admin tools, no per-action confirmations, open self-service sign-up auto-creating tenant admins, 30-second refresh-token reuse window, root AS metadata issuer mismatch, webhook DNS-rebinding residual, custom-route CSRF gaps mitigated by SameSite=Lax, shared-role RLS dependency, and stored-content prompt injection. No server code changed; README.md untouched.
