ID: 3
TITLE: add pgvector semantic search migration and apply it
STAGE: green
DATE_ISO: 2026-12-18
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-08-semantic-search-pgvector
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: Write migration enabling pgvector, policy tables, product descriptions and forced RLS, then apply it
LABELS: ["step-08", "pgvector", "rls", "migration", "retrieval"]
LINKS:
  SPEC: step-08-semantic-search-pgvector/README.md build item 1 and AGENTS.md Multi-tenancy rules
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-08-semantic-search-pgvector/migrations/0009_semantic_search.sql (vector extension, policy_documents, policy_passages, products.description with one-sentence demo descriptions and description_embedding vector(1024), forced RLS with USING/WITH CHECK, least-privilege grants, TRUNCATE revoked)
  - step-08-semantic-search-pgvector/tests/isolation-guards.test.ts (added policy_documents and policy_passages to forced-RLS/TRUNCATE matrix and expected connector grants)
TESTS_YAML:
  - npm run migrate:tenants (applied 0009 to HYPERDRIVE and HYPERDRIVE_ENTERPRISE)
  - npm run migrate with dev DATABASE_URL (applied 0009 to step-08-dev)
  - npm test (18 files, 232 tests passed; test branch re-applied corrected 0009)
  - npm run typecheck (passed)
  - production verification script (pgvector 0.8.7, forced RLS on products/policy_documents/policy_passages, tenant_isolation policies, 11 demo-org products described)
PROMPT_TEXT:
Write a migration that enables the vector extension and creates policy_documents and policy_passages (org_id, document_id, line, content, embedding vector(1024)) with the company in every key, and adds a description column to products (one plain sentence per sample product, written in the migration) and a description_embedding column for it. Force row-level security on the new tables with USING and WITH CHECK policies, exactly like step 6. Apply it to every tenant database with the step 7 migration script.
RESPONSE_TEXT:
Added migration 0009_semantic_search.sql with pgvector, policy_documents/policy_passages (org_id in every key, composite FK, forced RLS with tenant_isolation USING/WITH CHECK), products.description populated for the actual demo-org product rows plus description_embedding vector(1024), connector grants limited to SELECT/INSERT/UPDATE/DELETE on the policy tables, and TRUNCATE revoked. Applied it to production shared and enterprise tenant databases with npm run migrate:tenants, to step-08-dev with the dev migration runner, and to step-08-test by re-applying during the test run. Updated isolation-guards tests for the new tables; full suite passes (232 tests) and typecheck passes. Nothing committed, pushed or deployed.
