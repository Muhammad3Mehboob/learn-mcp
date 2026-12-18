ID: 8
TITLE: add company settings and member tools
STAGE: green
DATE_ISO: 2026-12-18
SURFACE: agent
MODEL: hy4-flash-free (provider: opencode)
FEATURE: step-07-multi-tenancy
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: Continue step 07 by adding company/settings/member tools and the signed-in invitation page
LABELS: ["step-07", "multi-tenancy", "settings", "kv", "better-auth", "organization", "invitations"]
LINKS:
  SPEC: step-07-multi-tenancy/README.md (practice instruction)
  TICKET: null
  ADR: step-07-multi-tenancy/TENANCY.md
  PR: null
FILES_YAML:
  - step-07-multi-tenancy/src/index.ts (modified: new tools, deps wiring, /accept-invitation routes, metadata)
  - step-07-multi-tenancy/src/settings.ts (created: schemas, KV cache, Neon RLS read/upsert)
  - step-07-multi-tenancy/src/organization.ts (created: adapter helpers, invite/remove, preview/accept, HTML pages)
  - step-07-multi-tenancy/src/sales.ts (modified: output schemas extended with cacheScope at registration)
  - step-07-multi-tenancy/migrations/0008_company_settings.sql (created and applied)
  - step-07-multi-tenancy/cloudflare.config.ts (modified: SETTINGS_KV binding)
  - step-07-multi-tenancy/src/env.d.ts (modified: SETTINGS_KV type)
  - step-07-multi-tenancy/TENANCY.md (rewritten to current state)
  - step-07-multi-tenancy/tests/settings.test.ts (created)
  - step-07-multi-tenancy/tests/organization.test.ts (created)
  - step-07-multi-tenancy/tests/accept-invitation-route.test.ts (created)
  - step-07-multi-tenancy/tests/tenant-context.test.ts (modified)
  - step-07-multi-tenancy/tests/data-matrix.test.ts (modified)
  - step-07-multi-tenancy/tests/isolation-guards.test.ts (modified)
TESTS_YAML:
  - npm run typecheck (passed)
  - npm test (14 files, 196 tests passed)
  - npm run migrate:tenants (0008 applied to HYPERDRIVE and HYPERDRIVE_ENTERPRISE)
PROMPT_TEXT:
Add list_my_companies (which tells the user to reconnect to work in another company; no tool changes the company a token speaks for), get_company_settings and an admin-only update_company_settings (currency, fiscal year start, sales threshold), stored in Neon with RLS and cached in Workers KV under tenantKey(ctx, "settings"), with the cache cleared on update. Add admin-only invite_member and remove_member using Better Auth's organization plugin, and make a removed member lose access on their next call. The plugin's endpoints expect a signed-in browser session, not the connector's OAuth token, so the tools write through Better Auth's database adapter inside the tenant context, checking the caller's admin role themselves, and the invitee accepts on a signed-in page of the server. The server sends no email, so accept an invitation only for a signed-in user whose verified email matches it, and write that limit down in TENANCY.md. Set the right annotations and return clear 403-style errors for members.

continue

continue

Add list_my_companies (which tells the user to reconnect to work in another company; no tool changes the company a token speaks for), get_company_settings and an admin-only update_company_settings (currency, fiscal year start, sales threshold), stored in Neon with RLS and cached in Workers KV under tenantKey(ctx, "settings"), with the cache cleared on update. Add admin-only invite_member and remove_member using Better Auth's organization plugin, and make a removed member lose access on their next call. The plugin's endpoints expect a signed-in browser session, not the connector's OAuth token, so the tools write through Better Auth's database adapter inside the tenant context, checking the caller's admin role themselves, and the invitee accepts on a signed-in page of the server. The server sends no email, so accept an invitation only for a signed-in user whose verified email matches it, and write that limit down in TENANCY.md. Set the right annotations and return clear 403-style errors for members.

RESPONSE_TEXT:
Wired five new tools into createMcpServer with an optional McpDeps object (settingsKv, orgAdapter, baseURL) so existing three-argument callers keep compiling. list_my_companies reads D1 by verified userId and tells the user to reconnect; get_company_settings reads the KV key org:<orgId>:settings then Neon inside forTenant; update_company_settings is admin-only, merges partial values, upserts under RLS and clears KV; invite_member and remove_member are admin-only and write through resolveOrgAdapter(auth) using Better Auth's organization adapter, with 403-style rejections for members. Added GET/POST /accept-invitation with a signed-in session check, verified-email and email-match enforcement, pending/unexpired checks, a compare-and-set transition and membership creation with rollback, plus escaped HTML pages. Added cacheScope: "private" to caller-dependent tool outputs and updated exact-equality assertions. Created migrations/0008_company_settings.sql (forced RLS, connector SELECT/INSERT/UPDATE only), applied it to shared and dedicated production databases via npm run migrate:tenants and to the test branch via globalSetup. Rewrote TENANCY.md to current facts including the no-email, verified-matching-email acceptance limit. Added 33 tests across settings, organization and route files; typecheck passes and the full suite passes with 196 tests in 14 files. Nothing committed, pushed or deployed.
