ID: 5
TITLE: add tenant module and tenant helpers
STAGE: green
DATE_ISO: 2026-12-17
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-07-multi-tenancy
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: Add a tenant module that resolves { orgId, userId, role, tier } once per request
LABELS: ["step-07", "multi-tenancy", "tenant-context", "tests", "zod-strict"]
LINKS:
  SPEC: step-07-multi-tenancy/README.md (instruction 3) and AGENTS.md multi-tenancy rules
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-07-multi-tenancy/src/tenant.ts (modified)
  - step-07-multi-tenancy/src/index.ts (modified)
  - step-07-multi-tenancy/src/sales.ts (modified)
  - step-07-multi-tenancy/tests/tenant.test.ts (modified)
  - step-07-multi-tenancy/tests/tenant-context.test.ts (created)
  - step-07-multi-tenancy/tests/stateless.test.ts (modified)
  - step-07-multi-tenancy/tests/data-matrix.test.ts (modified)
  - step-07-multi-tenancy/tests/query-audit.test.ts (modified)
  - step-07-multi-tenancy/tests/safety.test.ts (modified)
TESTS_YAML:
  - npm run typecheck (passed)
  - npm test (10 files, 143 tests passed)
PROMPT_TEXT:
Add a tenant module that resolves { orgId, userId, role, tier } once per request and passes it to every tool, resource and prompt handler. The company comes only from the verified token: the user picks it when they connect, and a token speaks for one company for its whole life. On every request, check that the user is still a member of that company and read their current role from the membership table, so a removed member or a demoted admin loses access on the next call. Membership decides which company's data a call may touch; the role decides what the call may do there. Add negative tests: a removed member's token, a demoted admin calling an admin tool, and a tool argument that names another company. No tool may accept an org_id or user_id as input. Add helpers tenantKey(ctx, ...parts) for KV keys, tenantObjectName(ctx) for Durable Object names, and a TenantEnvelope type ({ orgId, userId, requestId }) for later queue messages, Workflow params, tasks and events, with unit tests.
RESPONSE_TEXT:
Implemented the tenant module in src/tenant.ts: resolveTenantContext reads orgId only from the verified ORG_CLAIM and userId from the verified subject (403 on either missing), re-checks D1 member membership and current role on every request (only an explicit admin row grants admin; others resolve as member), and returns TenantContext { orgId, userId, role, tier } (tier "shared" until the D1 tenants router lands). Added tenantKey(ctx, ...parts) producing org:<orgId>:<parts>, tenantObjectName(ctx) producing org:<orgId>:user:<userId>, and TenantEnvelope { orgId, userId, requestId }. Wired the resolved TenantContext through createMcpServer/buildMcpHandler and all seven tools, passing tenant into forTenant, and made every tool input schema strict so org_id/user_id are rejected. Added negative tests (removed member token, demoted admin on list_company_members, org_id/user_id on every tool) and unit tests for the helpers; typecheck and all 143 tests pass. Nothing committed, pushed or deployed.
