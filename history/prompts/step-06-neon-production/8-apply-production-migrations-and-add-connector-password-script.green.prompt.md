ID: 8
TITLE: apply step-06 production migrations and add connector password script
STAGE: green
DATE_ISO: 2026-12-16
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-06-neon-production
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: stage 6 production migrations and connector password setup
LABELS: ["step-06", "production", "migrations", "rls", "least-privilege", "password-script"]
LINKS:
  SPEC: Step 06 README instructions 3 and 7 (production migrations and connector role, Hyperdrive deferred)
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-06-neon-production/scripts/migrate.ts
  - step-06-neon-production/scripts/set-connector-password.mjs
TESTS_YAML:
  - Production preflight (read-only, hostnames compared only, no secrets printed): .dev.vars DATABASE_URL is neondb_owner, pooled host differs from step-06-test; schema_migrations had 0002-0005 only; six business tables existed with RLS disabled; no connector role yet
  - npm run migrate against step-06 production: applied 0006_least_privilege_role.sql and 0007_row_level_security.sql (0002-0005 skipped)
  - Post-migration metadata verification: schema_migrations includes 0002-0007; learn_mcp_connector has LOGIN, NOINHERIT, NOBYPASSRLS and no inherited BYPASSRLS; six business tables have RLS enabled and forced; matching USING/WITH CHECK policies to PUBLIC; connector grants minimal (SELECT on all six, INSERT only on orders/order_items); no schema CREATE; no TRUNCATE for connector or owner; no SECURITY DEFINER functions or unsafe views/materialized views
  - node --check scripts/set-connector-password.mjs: passed
  - npm run typecheck: passed
PROMPT_TEXT:
Stage 6 only: do the preflight check, then apply migrations 0006 and 0007 to step-06 (production). Then save a script as a file that sets the connector password on step-06 without printing it, and tell me the one command to run it in CMD. Don't create the Hyperdrive config yet and don't deploy. Stop after this stage.
RESPONSE_TEXT:
Ran a read-only production preflight via .dev.vars DATABASE_URL (neondb_owner, host compared only and different from step-06-test): schema_migrations had 0002-0005, all six business tables existed with RLS off, and learn_mcp_connector did not yet exist. Fixed scripts/migrate.ts path resolution on Windows (fileURLToPath for import.meta.url) and applied migrations 0006 and 0007 to the step-06 production branch; 0002-0005 were skipped. Verified post-migration role attributes, forced RLS and matching policies on all six tables, minimal grants, no SECURITY DEFINER/unsafe views, and revoked TRUNCATE for connector and owner. Added scripts/set-connector-password.mjs to read the owner URL from .dev.vars, refuse test-branch hosts, set a generated password on learn_mcp_connector on step-06 production, save CONNECTOR_DATABASE_URL in .dev.vars using the direct host, and verify the connector connection without printing the password or URL. Did not run the script (user runs it in CMD), and did not create Hyperdrive or deploy.
