ID: 6
TITLE: tenant router and dedicated enterprise database
STAGE: green
DATE_ISO: 2026-12-17
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-07-multi-tenancy
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: Add a tenants table and a tenant router that returns the right database client
LABELS: ["step-07", "multi-tenancy", "tenant-router", "hyperdrive", "migrations"]
LINKS:
  SPEC: step-07-multi-tenancy/README.md (instruction 4) and step-07-multi-tenancy/TENANCY.md
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-07-multi-tenancy/src/tenant.ts (modified)
  - step-07-multi-tenancy/src/tenant-router.ts (created)
  - step-07-multi-tenancy/src/db.ts (modified)
  - step-07-multi-tenancy/src/index.ts (modified)
  - step-07-multi-tenancy/src/auth.ts (modified)
  - step-07-multi-tenancy/src/env.d.ts (modified)
  - step-07-multi-tenancy/cloudflare.config.ts (modified)
  - step-07-multi-tenancy/migrations/d1/0002_tenants.sql (created)
  - step-07-multi-tenancy/scripts/migrations.ts (created)
  - step-07-multi-tenancy/scripts/migrate.ts (modified)
  - step-07-multi-tenancy/scripts/migrate-tenants.ts (created)
  - step-07-multi-tenancy/scripts/seed.ts (modified)
  - step-07-multi-tenancy/package.json (modified)
  - step-07-multi-tenancy/vitest.config.ts (modified)
  - step-07-multi-tenancy/.env.example (modified)
  - step-07-multi-tenancy/TENANCY.md (modified)
  - step-07-multi-tenancy/tests/tenant-router.test.ts (created)
  - step-07-multi-tenancy/tests/tenant-context.test.ts (modified)
  - step-07-multi-tenancy/tests/tenant.test.ts (modified)
  - step-07-multi-tenancy/tests/stateless.test.ts (modified)
  - step-07-multi-tenancy/tests/data-matrix.test.ts (modified)
  - step-07-multi-tenancy/tests/query-audit.test.ts (modified)
  - step-07-multi-tenancy/tests/safety.test.ts (modified)
TESTS_YAML:
  - npm run typecheck (passed)
  - npm test (11 files, 152 tests passed)
  - npm run migrate:tenants (production, dev and test branches; shared skipped and dedicated stockroom_enterprise migrated 0002-0007)
PROMPT_TEXT:
Add a tenants table (org_id, tier, database binding name) and a tenant router that returns the right database client: shared-tier companies use the shared Hyperdrive config with the company set for one transaction (as in step 6), and an enterprise company uses its own Hyperdrive config pointing at its own Neon database. Create that dedicated database and its own Hyperdrive config the same way as in step 6 (you write hyperdrive.json without the password, I run npx cf hyperdrive create and give you the ID), apply the same numbered migrations to both, and add an npm script that runs migrations across every tenant database. Make sure no tool code knows which tier it is using.
RESPONSE_TEXT:
Added D1 migration 0002_tenants.sql with org_id, tier, database_binding and CHECK constraints (shared -> HYPERDRIVE, enterprise -> a dedicated binding), backfilling existing organizations as shared. resolveTenantContext now reads the tenants row per request and fails closed if missing/invalid; new companies insert a shared tenants row in src/auth.ts. Added src/tenant-router.ts to validate tier/binding and open one request-scoped pg.Client from the selected Hyperdrive binding; /mcp uses forTenant from that client and all tool handlers stay tier-unaware. Removed the module-level pool; added createPgClient with safe error logging. Created dedicated Neon database stockroom_enterprise and applied migrations 0002-0007 to shared and dedicated databases (production, dev and test branches), verified forced RLS and learn_mcp_connector access. Added npm run migrate:tenants (scripts/migrate-tenants.ts) driven by git-ignored .env.tenants, with TENANT_DATABASE_URLS override. Created enterprise Hyperdrive config (name learn-mcp-step-07-enterprise, id e0f0ed33fa5e4fdfb0a1b13889078aed, caching disabled) and added HYPERDRIVE_ENTERPRISE to cloudflare.config.ts. Updated .env.example and vitest local placeholder envs for the new binding. Typecheck and all 152 tests pass. Nothing committed, pushed or deployed.
