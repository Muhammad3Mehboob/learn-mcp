ID: 1
TITLE: plan copy step-03 to step-04-auth
STAGE: plan
DATE_ISO: 2026-12-10
SURFACE: agent
MODEL: nemotron-3.5-super-vl-free (provider: opencode)
FEATURE: step-04-auth
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: null
LABELS: ["copy-step", "step-04-auth", "agents-md"]
LINKS:
  SPEC: AGENTS.md "Copying a step" section
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - none (plan only; nothing created yet)
TESTS_YAML:
  - none yet
PROMPT_TEXT:
  Copy my step-03 code into step-04-auth/ and set it up as a new step by following "Copying a step" in AGENTS.md, so it deploys as learn-mcp-step-04 with its own resources and my earlier steps keep working while they are graded. Before you create anything, list what you will copy, rename and create, and tell me anything I have to do by hand.
RESPONSE_TEXT:
  Planned the step-04 copy: copy step-03 source/config files (package.json, wrangler.jsonc, tsconfig.json, vitest.config.ts, worker-configuration.d.ts, src/index.ts, src/bad-tool-example.ts, tests/stateless.test.ts, create.json/listen.json/live.json) into step-04-auth/; skip README.md, NOTES.md, node_modules/, .wrangler/, dist/, .dev.vars; rename learn-mcp-step-03 -> learn-mcp-step-04 (package name, wrangler name, McpServer name, test describe block) and compatibility_date to 2026-12-10 (today's UTC date); point the NOTES KV binding at a new namespace learn-mcp-step-04-notes; add a D1 binding for the new auth database learn-mcp-step-04-auth; create .dev.vars.example with placeholders. By-hand items for the user: create the KV namespace and D1 database, wire their IDs into wrangler.jsonc, generate BETTER_AUTH_SECRET and set it + BETTER_AUTH_URL via wrangler secret put / local .dev.vars, then npm install, typecheck and test. Nothing created yet; awaiting confirmation.
OUTCOME: plan delivered, awaiting user confirmation before creating anything
