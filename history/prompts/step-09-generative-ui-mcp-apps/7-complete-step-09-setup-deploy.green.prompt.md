ID: 7
TITLE: complete step 09 setup deploy and tests
STAGE: green
DATE_ISO: 2026-12-20
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-09-generative-ui-mcp-apps
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Please complete all the remaining tasks yourself.
LABELS: ["step-09", "neon", "hyperdrive", "deploy", "tests", "mcp-apps"]
LINKS:
  SPEC: step-09 README instructions 3-7 and submission checklist; AGENTS.md "Copying a step"
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-09-generative-ui-mcp-apps/.env.production, .dev.vars, .dev.vars.test, .env.tenants (git-ignored; removed -pooler from hosts and filled connector/local values via existing scripts; no values printed)
  - step-09-generative-ui-mcp-apps/.env (git-ignored; shared dev Hyperdrive URL written by script and enterprise local URL aligned to stockroom_enterprise)
  - step-09-generative-ui-mcp-apps/cloudflare.config.ts (set HYPERDRIVE id 00b5fb1e35944d249e14e0a6738b6f80 and HYPERDRIVE_ENTERPRISE id e191a40d62754da38eaafeb5423d4c94)
  - step-09-generative-ui-mcp-apps/tests/tenancy/cross-tenant-boundaries.test.ts (ignore only the MCP SDK's echo of the caller-supplied URI in the guessed-resource check; still checks no company B data leaks)
  - step-09-generative-ui-mcp-apps/NOTES.md (added live URL, factual step-09 evidence, placeholders for learner's own reflection)
TESTS_YAML:
  - node scripts/set-connector-password.mjs (production connector password set and verified rolbypassrls=false)
  - node scripts/set-dev-hyperdrive-env.mjs (dev connector password set, .env updated, verified rolbypassrls=false)
  - node scripts/set-test-password.mjs (test connector password set, TEST_CONNECTOR_DATABASE_URL saved, verified rolbypassrls=false)
  - npm run migrate:tenants (all Neon migrations already applied on production shared and enterprise databases)
  - npm run migrate with dev DATABASE_URL (all migrations already applied on step-09-dev)
  - npm test (24 files, 295 tests passed)
  - npm run typecheck (passed)
  - npx cf build (passed)
  - cf hyperdrive create + cf hyperdrive get for learn-mcp-step-09-neon and learn-mcp-step-09-enterprise (caching disabled, databases and host verified)
  - npm run deploy (learn-mcp-step-09 deployed; /mcp returns 401 with OAuth metadata; auth metadata and root respond 200)
  - cf workers secrets update BETTER_AUTH_SECRET --type secret_text via local helper (secret set on learn-mcp-step-09 without printing value)
  - npm run check:tenants (production shared and enterprise query checks passed)
PROMPT_TEXT:
Please complete all the remaining tasks yourself.
RESPONSE_TEXT:
Removed -pooler from all five Neon hosts without printing values; ran the three connector setup scripts and aligned the enterprise local URL; verified migrations; fixed one cross-tenant resource test that was tripping on the SDK echoing the caller-supplied URI; passed all 295 tests, typecheck and build; created both step-09 Hyperdrive configs with caching disabled and set their IDs in cloudflare.config.ts; deployed learn-mcp-step-09; set BETTER_AUTH_SECRET without exposing it; verified live OAuth metadata, auth session endpoint and root; created NOTES.md with evidence and reflection placeholders. Remaining learner-only work: connect in Claude web/Desktop and ChatGPT, create the company and seed demo data, run the client checklist, save claude.png/chatgpt.png, write the three reflection lines, then commit/tag/push in GitHub Desktop and update the submission form.
