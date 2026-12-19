ID: 4
TITLE: embed policy documents and product descriptions with bge-m3
STAGE: green
DATE_ISO: 2026-12-18
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-08-semantic-search-pgvector
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: Add Workers AI binding, embed() helper with validation, deterministic test embedder, sales policies for two companies, and npm run embed script
LABELS: ["step-08", "embeddings", "bge-m3", "workers-ai", "pgvector", "retrieval"]
LINKS:
  SPEC: step-08-semantic-search-pgvector/README.md prompt 4 and AGENTS.md Multi-tenancy rules
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-08-semantic-search-pgvector/cloudflare.config.ts (added AI: { type: "ai" } binding)
  - step-08-semantic-search-pgvector/src/env.d.ts (added AI: Ai and optional EMBEDDER var)
  - step-08-semantic-search-pgvector/vitest.config.ts (EMBEDDER=test env and remoteBindings: false)
  - step-08-semantic-search-pgvector/src/embeddings.ts (bge-m3 embed() helper using AI binding, strict 1,024 finite number vector validation, deterministic offline test embedder selected by EMBEDDER=test, clear EmbeddingError failures)
  - step-08-semantic-search-pgvector/src/policy-documents.ts (splits policy text into one passage per numbered rule with 1-based physical source line numbers)
  - step-08-semantic-search-pgvector/src/policy-store.ts (replacePolicyDocument stores document and passages inside a tenant transaction with RLS)
  - step-08-semantic-search-pgvector/data/sales-policies.ts (short discounts/returns/credit terms policies for shared and enterprise companies; shared allows up to 15% off, enterprise up to 10%)
  - step-08-semantic-search-pgvector/scripts/embed.ts (npm run embed: calls Workers AI REST API with WORKERS_AI_API_TOKEN from git-ignored .env, or deterministic test embedder when EMBEDDER=test; loads policies and embeds product descriptions for each company via owner URLs in .env.tenants)
  - step-08-semantic-search-pgvector/package.json (added embed script)
  - step-08-semantic-search-pgvector/.env.example (documented WORKERS_AI_API_TOKEN vs CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID and EMBEDDER=test)
  - step-08-semantic-search-pgvector/migrations/0009_semantic_search.sql (descriptions now populate every company's seeded sample products, not only demo-org; re-applied to shared/enterprise databases on prod, dev and test branches)
  - step-08-semantic-search-pgvector/tests/embeddings.test.ts (unit tests for embed validation, error paths, deterministic test embedder, model selection)
  - step-08-semantic-search-pgvector/tests/policy-documents.test.ts (unit tests for rule splitting, physical line citations, shared vs enterprise policy differences)
  - step-08-semantic-search-pgvector/tests/policy-store.test.ts (integration tests for storing/replacing passages under forced RLS, 1024-dim vectors, cross-company isolation and invalid documents)
TESTS_YAML:
  - npm run typecheck (cf workers types && tsc passed)
  - npm test (21 files, 257 tests passed)
  - targeted npx vitest run tests/embeddings.test.ts tests/policy-documents.test.ts tests/policy-store.test.ts tests/isolation-guards.test.ts (4 files, 39 tests passed)
  - migration 0009 re-applied on production shared/enterprise, step-08-dev shared/enterprise and step-08-test; non-demo product descriptions verified (11 per company database)
  - EMBEDDER=test scripts/embed.ts run against step-08-dev: 6 policy documents, 16 passages, 22 product descriptions loaded and replaced idempotently
PROMPT_TEXT:
Add the AI binding to cloudflare.config.ts and an embed() helper that calls @cf/baai/bge-m3 and fails loudly unless every vector has 1,024 numbers. Add a deterministic test embedder selected by an environment variable, and turn remote bindings off in the test config (remoteBindings: false), so unit tests and CI need no network and no Cloudflare login. Write short sales policies for two companies (discounts, returns, credit terms, as numbered rules, with a lower discount limit for one company), and an npm run embed script that splits them into one passage per rule, embeds them and loads them for each company. The embed script runs on my machine and calls Workers AI with an API token: keep the token in a git-ignored file and name it something cf doesn't read, such as WORKERS_AI_API_TOKEN, because cf uses a CLOUDFLARE_API_TOKEN it finds (in the environment or a .env file) for deploys too. Explain why the question and the passages must use the same model.
RESPONSE_TEXT:
Added the AI binding, env types, vitest remoteBindings: false with EMBEDDER=test, src/embeddings.ts (embed() with strict 1,024 finite-value validation and bge-m3, deterministic offline test embedder, clear errors), policy parsing/storage modules and two-company sales policies, and scripts/embed.ts / npm run embed with WORKERS_AI_API_TOKEN kept separate from CLOUDFLARE_API_TOKEN in git-ignored .env. Extended migration 0009 so seeded companies get sample product descriptions and re-applied it on all branches. Added unit and database tests; typecheck and full test suite pass (257 tests). Verified embed offline with the test embedder against step-08-dev; production loading waits for a real WORKERS_AI_API_TOKEN (and prompt passages/questions must come from the same model because different embedding models define incomparable vector spaces even when both output 1,024 numbers). Nothing committed, pushed or deployed.
